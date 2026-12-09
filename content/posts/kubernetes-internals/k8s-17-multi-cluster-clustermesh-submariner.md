---
title: "多集群网络互联、Cilium ClusterMesh、Submariner 与 MCS-API"
description: "深度拆解大厂跨地域混合云与容灾多集群网络互联架构。传统单集群跨可用区无法抵御爆炸半径，多集群成为百亿级业务标配。为什么打通跨集群 Pod-to-Pod 通信不能简单靠 NodePort/Ingress 反向代理？深度剖析两代跨集群互联技术：Submariner 基于 IPsec/WireGuard 的跨云加密隧道方案，与 Cilium ClusterMesh 基于 eBPF 全局服务路由拓扑；解析 Kubernetes SIG 官方多集群服务规范（MCS-API，ServiceExport / ServiceImport）与 CoreDNS 跨集群服务发现（clusterset.local）的端到端解析链。"
publishedAt: "2026-06-28"
updatedAt: '2026-12-06'
tags: ["Kubernetes", "面试题", "多集群", "ClusterMesh", "Submariner", "网络协议", "系统设计"]
category: "系统架构设计与资深实战"
draft: false
featured: false
series: "Kubernetes 架构内核与生产实战"
---

## 前言

单集群做到上万节点，etcd 的写入压力与一次区域故障的爆炸半径会同时逼近上限，多集群于是成为控制故障域的常规手段。但集群一旦拆开，原本免费的 Pod-to-Pod 通信就要重新设计：跨云私网不可路由，两个集群的 Pod CIDR 还常常都是 `10.244.0.0/16`。

绕开这个问题的办法有三种抽象层次：L7 网关中继、L3 加密隧道、eBPF 原生直通，跳数与性能依次改善，代价是对 CNI 与网段规划的要求依次收紧。本文沿连通范式、地址冲突消解与服务发现三条线，划出 Submariner、ClusterMesh 与 MCS-API 各自的边界。

> **核心命题卡**
> - **核心问题**：跨机房、多公有云的独立 K8s 集群之间，如何在 Pod CIDR 冲突、异构 CNI 与私网不可路由的现实下，实现低延迟的 Pod-to-Pod 通信与统一服务发现？
> - **核心机制**：Submariner 以 Broker + Gateway 建立 IPsec/WireGuard 隧道，并用 Globalnet 双向 NAT 消解网段冲突；Cilium ClusterMesh 通过共享控制面把远端 Endpoint 注入本地 eBPF LB Map，在 `sockops` 阶段改写目的地址，实现零额外跳；MCS-API 以 `ServiceExport` / `ServiceImport` 与 `*.clusterset.local` 统一跨集群发现语义。
> - **适用边界**：ClusterMesh 要求全集群统一 Cilium 且 Pod/Node CIDR 完全不重叠；Submariner 兼容任意 CNI，但需接受 1 跳 Gateway 转发与封装后的 MTU 下调；L7 Ingress 反向代理仅适合非性能敏感的跨域入口流量。
> - **关键证据**：三大连通范式对比表（§2.1）、Globalnet 双向 NAT 时序（§3.2）、ClusterMesh eBPF 查找伪代码（§4.2）、MCS-API `ServiceExport` 清单与 `clusterset.local` 解析链（§5）。

**TL;DR：** 随着业务规模跨越单数据中心与多公有云边界，依赖单一 Kubernetes 超大集群不仅会使控制面 etcd 承受巨大的并发写入压力，而且无法防范区域级故障引发的“全网雪崩”。**多集群架构（Multi-Cluster Architecture）** 因而成为现代大厂控制爆炸半径、实现两地三中心容灾的必经之路。然而，跨越异构网络隔离的数十个独立 K8s 集群，其底层 Pod IP 与 Service CIDR 通常互相冲突或不可路由。依赖传统的“L7 Ingress / Gateway 反向代理”会带来双倍跳数与序列化性能损耗；而基于底层打通的方案则分裂为两大派系：以 **Submariner** 为代表的“Overlay 隧道加密派”（基于 IPsec/WireGuard 与 Globalnet 虚拟 NAT 映射），与以 **Cilium ClusterMesh** 为代表的“eBPF 纯直通路由派”（跨集群共享控制平面与 eBPF 内核级短路转发表）。同时，Kubernetes SIG 推出的官方多集群服务规范 **MCS-API（`ServiceExport` / `ServiceImport`）** 通过统一的 `*.clusterset.local` 命名空间，从控制面上彻底终结了服务发现标准撕裂。

---

## §1 单集群的爆炸半径无法靠多可用区消掉

```text
# 不变量：三个问题分别指向跳数代价、地址冲突与方案选型。
核心架构挑战：
  "你们团队目前拥有跨越阿里云、腾讯云和自建机房的 20 多个 K8s 集群。业务提出了一个刚需：
   北京机房的订单服务 Pod，需要以毫秒级延迟直接调用上海机房的风控服务 Pod。
   请问：
   1. 为什么不能简单地在上海机房给风控暴露一个 Ingress 或 NodePort，然后让北京的 Pod 走公网/专线 HTTP 域名调用？
   2. 如果要实现底层 Pod-to-Pod 的透明直通互联，不同集群之间的 Pod IP 网段如果发生重叠冲突，网络包如何路由？
   3. 对比业界主流方案（Submariner vs Cilium ClusterMesh），底层网络拓扑与转发性能有何本质差异？官方 MCS-API 规范是如何解决服务发现的？"
```

### 1.1 初级候选人的典型翻车点

许多初级或未经历过大规模混合云改造的候选人，往往会给出以下典型“降级”回答：
- **方案一（暴露出公网 Ingress）**：“直接在被调用集群部署 Ingress Controller，解析为公开或内网域名，调用方直接用 HTTP Client 请求域名。”
  - **翻车点**：这种方案将内部微服务调用强制转化为外部入口流量。一次简单的内部 RPC 调用经过了“业务 Pod $\to$ 本地 CoreDNS $\to$ 跨机房专线 $\to$ 对端 Ingress Nginx / ALB $\to$ 对端 iptables/IPVS $\to$ 最终 Pod”，经历了 **4 次 L4/L7 协议栈封装与加解密**，不仅 P99 延迟飙升 300% 以上，而且丢失了源 Pod 的真实 IP（Client IP Passthrough 失效），导致审计与精细化 mTLS 双向认证体系彻底瓦解。
- **方案二（以为只要打通物理专线就行）**：“各个公有云之间拉一条高速专线，配一下交换机 BGP 路由，Pod 之间就能 ping 通。”
  - **翻车点**：完全忽视了 **Pod CIDR 地址重叠（IP Collision）** 的残酷现实。绝大多数企业的集群在初始化时，CNI 默认都是 `10.244.0.0/16`。当集群 A 的 Pod（`10.244.1.5`）试图向集群 B 的 Pod（`10.244.1.5`）发包时，Linux 内核网络栈会直接判定为本地回环或同网段广播，数据包根本走不出本机网卡！

### 1.2 资深工程师的破局切入点

系统级架构师在被问及该场景时，必须能够从**控制面抽象解耦**、**数据面网络拓扑演进**与**地址冲突消解算法**三个维度自顶向下剖析：

```mermaid
%% 不变量：跳数差异来自代理层级，不是配置调优能消除的。
flowchart LR
    subgraph MultiClusterMatrix["跨集群网络三大技术流派"]
        direction TB
        NodeL7["1. L7 边界网关代理 (Ingress/API GW)"]
        TunnelL3["2. L3 Overlay 加密隧道 (Submariner)"]
        MeshL3eBPF["3. L3/L4 eBPF 直连 (ClusterMesh)"]
    end

    subgraph Metrics["评估与选型维度"]
        direction TB
        Perf["时延吞吐: eBPF 直连 > L3 隧道 > L7 代理"]
        IPConflict["网段冲突: Globalnet NAT vs 统一规划"]
        ServiceDisc["服务发现: MCS-API (clusterset.local)"]
    end

    MultiClusterMatrix --> Metrics
```

> **图 1**：三种连通范式按 L7 代理、L3 隧道、eBPF 直连排列，跳数与性能依次改善。

---

## §2 跨集群连通只有三种抽象层次

为了让数十个独立集群的 Pod 能够互相通信，架构设计上存在三种完全不同的抽象层次：

```mermaid
%% 不变量：L7 中继会丢失源 IP；隧道与直连保留源地址语义。
flowchart LR
    subgraph ClusterA["集群 A (北京 / 阿里云)"]
        PodA["业务客户端 Pod<br>10.244.1.10"]
    end

    subgraph ClusterB["集群 B (上海 / 腾讯云)"]
        PodB["后端服务 Pod<br>10.244.2.20"]
    end

    subgraph Mode1["范式 1: L7 边缘网关中继"]
        PodA -->|"1. HTTP 请求"| LocalGW["集群 A 出口网关"]
        LocalGW -->|"2. 专线传输"| RemoteIngress["集群 B Ingress Controller"]
        RemoteIngress -->|"3. 反向代理转发"| PodB
    end

    subgraph Mode2["范式 2: L3 Submariner 加密隧道"]
        PodA -->|"1. 原始套接字发包"| SubGW_A["Submariner Gateway A"]
        SubGW_A -.->|"2. IPsec / WireGuard 封装"| SubGW_B["Submariner Gateway B"]
        SubGW_B -->|"3. 解包解密注入"| PodB
    end

    subgraph Mode3["范式 3: Cilium eBPF 原生直通"]
        PodA ==>|"eBPF sockops 内核直接改写目的地址并跨集群直通"| PodB
    end
```

> **图 2**：L7 中继经两次代理，Submariner 经 Gateway 一跳，ClusterMesh 从源节点直发对端。

### 2.1 三大连通范式的架构权衡

| 维度 | L7 边缘网关中继 (Ingress / Envoy) | L3 加密隧道 (Submariner) | L3/L4 eBPF 原生直通 (Cilium ClusterMesh) |
| --- | --- | --- | --- |
| **通信层次** | 仅支持 HTTP/gRPC / L7 协议 | 纯 L3/L4，全协议透明（TCP/UDP/SCTP） | 纯 L3/L4，全协议透明 + L7 深度观测 |
| **额外跳数** | 至少增加 2 跳应用层反向代理 | 增加 1 跳（经过各集群的 Gateway 节点） | **0 额外跳数**（源节点直发对端节点） |
| **网络吞吐与 CPU** | CPU 消耗极大（用户态上下文切换 + TLS 编解码） | 中等（内核态 IPsec/WireGuard 硬件加速） | **极限性能**（eBPF sockops 绕过协议栈） |
| **底座要求** | 零要求（有公网/内网 HTTP 连通性即可） | 任意 CNI 兼容（Flannel/Calico/Weave） | 必须全集群统一采用 Cilium CNI |
| **CIDR 冲突防御** | 天然规避（跨越 L7，无视底层 IP） | 支持 **Globalnet** 虚拟 NAT 映射 | 要求集群间 Pod/Node CIDR **完全无重叠** |

> **表 1**：三种连通范式在通信层次、额外跳数、CPU 开销、底座要求与 CIDR 冲突防御上的对照。

---

## §3 Submariner 用隧道与 Globalnet 同时解决连通和冲突

Submariner 是 CNCF 旗下专门解决跨 Kubernetes 集群网络互联与服务发现的项目。它最大的设计哲学是**对底层 CNI 无侵入**（Non-intrusive），无论集群 A 跑 Flannel、集群 B 跑 Calico，Submariner 均能建立安全隧道。

### 3.1 核心组件与数据面流向

```mermaid
%% 不变量：跨集群流量必须经过 Gateway，Gateway 因此是带宽与可用性瓶颈。
flowchart LR
    subgraph Cluster1["集群 1 (10.244.0.0/16)"]
        direction TB
        App1["Pod A"] --> Agent1["Route Agent"]
        Agent1 --> GW1["Gateway Node (Leader)"]
    end

    subgraph BrokerCluster["Central Broker"]
        CRDStore["etcd 拓扑注册表"]
    end

    subgraph Cluster2["集群 2 (10.245.0.0/16)"]
        direction TB
        GW2["Gateway Node (Leader)"] --> Agent2["Route Agent"]
        Agent2 --> App2["Pod B"]
    end

    GW1 <-.->|"IPsec / WireGuard 隧道"| GW2
    GW1 ---|"Watch"| CRDStore
    GW2 ---|"Watch"| CRDStore
```

> **图 3**：Submariner 由 Broker 下发拓扑，Gateway 建隧道，Route Agent 把流量导向本集群 Gateway。

1. **Central Broker**：依托于某一个集群的 API Server，存放各集群导出的 `Cluster` 和 `Endpoint` 自定义资源（CRD）；
2. **Gateway Engine**：集群内部选出的一台或多台高可用节点，负责维护与外部集群的 **IPsec（强加密，政企金融首选）** 或 **WireGuard（高性能轻量级，Linux 5.6+ 内核集成）** 隧道；
3. **Route Agent**：以 DaemonSet 形式运行在每个非 Gateway 节点上。它拦截发往远程集群的 Pod 流量，通过内核路由规则将其导向本集群的 Gateway 节点。

### 3.2 破解网段冲突：Globalnet 虚拟 IP 映射机制

如果集群 A 和集群 B 的 Pod CIDR 均为 `10.244.0.0/16`，Submariner 会激活 **Globalnet Controller**：

```mermaid
%% 不变量：Globalnet 只在传输段改写地址，Pod 内看到的仍是本地私网 IP。
sequenceDiagram
    autonumber
    participant PodA as 集群 A: Pod (10.244.1.5)
    participant NatA as 集群 A: Gateway (Globalnet NAT)
    participant NatB as 集群 B: Gateway (Globalnet NAT)
    participant PodB as 集群 B: Pod (10.244.1.5 真实IP)

    Note over NatA,NatB: Globalnet 为集群 A 分配全局段 242.254.1.0/24<br>为集群 B 分配全局段 242.254.2.0/24
    PodA->>NatA: 目标地址填入 Pod B 的全局虚拟 IP: 242.254.2.8
    NatA->>NatA: SNAT 源地址改写为 Pod A 全局虚拟 IP: 242.254.1.5
    NatA->>NatB: IPsec 隧道封装传输 (242.254.1.5 -> 242.254.2.8)
    NatB->>NatB: DNAT 目的地址还原为 Pod B 真实私有 IP: 10.244.1.5
    NatB->>PodB: 投递数据包至本地 Pod 网络栈
```

> **图 4**：Globalnet 在传输段使用全局虚拟 IP，两端真实私网地址重合也能互通。

通过这套双向 NAT 映射，在跨集群传输时使用完全不重叠的 **GlobalIP**，成功在两端真实私网 IP 100% 撞车的情况下完成了跨集群通信。

---

## §4 ClusterMesh 把远端后端注入本地 eBPF Map

如果企业在建设多云集群之初就进行了严密的网络网段规划，保证了所有集群的 **Node CIDR 与 Pod CIDR 绝不重叠**，并且全量统一采用了 Cilium CNI，那么 **Cilium ClusterMesh** 则是无可匹敌的终极性能方案。

### 4.1 架构拓扑：消除 Gateway 单点瓶颈

Submariner 的架构中，所有跨集群流量必须经过 Gateway 节点做集中汇聚与路由转发，容易形成单点带宽瓶颈与多跳抖动。而 Cilium ClusterMesh 彻底消除了“专用 Gateway 节点”：

```mermaid
%% 不变量：ClusterMesh 要求 Pod/Node CIDR 完全不重叠，冲突时没有 NAT 兜底。
flowchart LR
    subgraph ClusterWest["集群 West (10.200.0.0/16)"]
        direction TB
        NodeW1["Node W1 (eBPF)"]
        NodeW2["Node W2 (eBPF)"]
    end

    subgraph ControlPlane["ClusterMesh 控制面"]
        etcdMesh["Cilium etcd mTLS 双向同步"]
    end

    subgraph ClusterEast["集群 East (10.201.0.0/16)"]
        direction TB
        NodeE1["Node E1 (eBPF)"]
        NodeE2["Node E2 (eBPF)"]
    end

    ControlPlane -.->|"同步拓扑"| NodeW1
    ControlPlane -.->|"同步拓扑"| NodeE1
    NodeW1 == "底层专线 eBPF 直连 (Pod-to-Pod 纯直连)" === NodeE1
```

> **图 5**：ClusterMesh 共享控制面拓扑，两集群节点经专线直接转发，不设专用 Gateway。

### 4.2 eBPF 内核级短路：跨集群负载均衡实现

在 Cilium ClusterMesh 中，跨集群服务并不是通过传统的 kube-proxy 维护 iptables 规则，而是直接将远程集群的后端 Endpoint 注入到本地节点的 eBPF BPF Map 中（如 `cilium_lb4_services_v2` 与 `cilium_lb4_backends_v2`）。

当本地 Pod 发起连接时，eBPF `sockops` 程序在系统调用 `connect(2)` 阶段直接将目的 IP 重写为对端集群的真实 Pod IP：

```c
// 伪代码：Cilium 跨集群 eBPF 查找逻辑
// 不变量：Service VIP + port 是查表的唯一键，跨集群后端与本地后端同挂在同一张 LB Map 中
struct lb4_key key = { .address = vip, .port = vport };
struct lb4_service *svc = map_lookup_elem(&cilium_lb4_services, &key);
if (svc && svc->flags & CLUSTER_MESH_SHARED) {
    // 不变量：只有显式标记为跨集群共享的服务，才允许选中远端集群后端
    // 根据负载均衡权重算法，命中本地后端或跨集群远程后端
    __u32 backend_id = select_backend(svc, ctx);
    struct lb4_backend *backend = map_lookup_elem(&cilium_lb4_backends, &backend_id);

    // 不变量：改写发生在 connect(2) 阶段，改写后的目的地址必须落在无重叠的远端 Pod CIDR 内
    // 直接改写内核 socket 的目的地址为远端 Pod IP (如 10.201.3.15)
    ctx->user_ip4 = backend->address;
    ctx->user_port = backend->port;
}
```

**物理零额外跳数**：跨集群的网络包从宿主机物理网卡发出后，直达对端物理主机，不经过任何隧道解包中继节点！

---

## §5 MCS-API 用 clusterset.local 统一跨集群发现

解决了网络打通，紧接着是服务治理问题：客户端 Pod 如何发现远程集群的服务？
以往方案中，CoreDNS 插件百花齐放，配置极其晦涩。Kubernetes 官方 SIG-Multicluster 制定了 **KEP-1645: Multi-Cluster Services API (MCS-API)**，正式将跨集群服务纳入原生声明式规范。

### 5.1 MCS-API 双核心 CRD：ServiceExport 与 ServiceImport

```mermaid
%% 不变量：只有被 ServiceExport 导出的服务才会出现在 clusterset.local 下。
flowchart LR
    subgraph ClusterProvider["服务提供方 (集群 A)"]
        Svc["原生 Service: payment-svc"]
        Export["ServiceExport 资源 (明确声明向外导出)"]
        Svc --> Export
    end

    subgraph MCSController["MCS Controller (跨集群同步中枢)"]
        Export -.->|"Watch 并转换同步"| Import["ServiceImport 资源 (导入到消费方集群)"]
    end

    subgraph ClusterConsumer["服务消费方 (集群 B)"]
        Import --> EndpointsDerived["生成本地衍生 Service<br>与 EndpointSlice (自动聚合跨集群 Pod IP)"]
        App["客户端 Pod"] -->|"DNS 解析"| CoreDNS
        CoreDNS -->|"返回跨集群 VIP"| EndpointsDerived
    end
```

> **图 6**：ServiceExport 经 MCS Controller 转成对端 ServiceImport，CoreDNS 据此解析 clusterset.local。

#### 1. 导出服务 (`ServiceExport`)
在集群 A 中，若希望将 `payment-svc` 共享给其他集群，仅需提交一个极简的 CRD：

```yaml
apiVersion: multicluster.x-k8s.io/v1alpha1
kind: ServiceExport
metadata:
  name: payment-svc
  # 不变量：name + namespace 必须精确对应一个已存在的原生 Service，导出本身不创建后端
  namespace: finance
```

#### 2. 跨集群 DNS 解析规范：`*.clusterset.local`
消费方集群中的 Pod 调用该服务时，DNS 查询格式统一为：
```text
<service-name>.<namespace>.svc.clusterset.local
# 不变量：只有被 ServiceExport 导出的服务，才会在 clusterset.local 下解析出跨集群后端
# 例如：
payment-svc.finance.svc.clusterset.local
```
CoreDNS 会自动拦截 `clusterset.local` 顶级域，并返回跨集群聚合后的虚拟 IP 或对端集群 Pod IP 列表，完美兼顾了跨可用区就近访问（Topology Aware Hints）。

---

## §6 选型先看网段规划与 CNI 统一程度

### 6.1 现场 2 分钟极速电梯演讲

> “面试官，在面对跨机房、多公有云的 K8s 多集群互联时，我们坚决反对将内部微服务通过公网 Ingress 反向代理暴露，因为这不仅引入了 4 次冗余的协议栈与加解密损耗，而且丢弃了真实源 IP。
>
> 在架构落地时，我们严格区分两类场景：
> 1. **在存在历史网段冲突、异构混合 CNI 的过渡场景**，选用 **Submariner**。它通过中心 Broker 协同，在各集群选出 Gateway 节点搭建 IPsec/WireGuard 加密隧道，并借助 **Globalnet** 虚拟双向 NAT 映射，彻底化解 Pod CIDR 重合困境；
> 2. **在统一规划了非冲突 IP、追求极致低延迟的高并发生产底座**，选用 **Cilium ClusterMesh**。各集群 Cilium 节点共享控制面拓扑，利用 eBPF `sockops` 在内核层直接改写服务路由，实现真正的跨集群 Pod-to-Pod 纯物理直通，达到零跳数转发与内核级观测；
>
> 在服务发现层，全面对齐 Kubernetes SIG 官方的 **MCS-API** 标准，通过声明式 `ServiceExport` 和统一的 `clusterset.local` 域名解析，终结私有化跨集群 DNS 混乱，真正实现业务代码对跨云物理拓扑的无感访问。”

### 6.2 生产级架构关键避坑守则

1. **死守网络规划第一防线**：在搭建企业第一个 K8s 集群时，就必须强制划分全局不冲突的 `/16` 预留网段（如 Cluster-1 占 `10.200.0.0/16`，Cluster-2 占 `10.201.0.0/16`）。依赖 NAT（如 Globalnet）虽然能救命，但会带来额外的 NAT 映射状态开销与排障黑盒；
2. **警惕隧道 MTU 导致的静默丢包**：启用 Submariner IPsec 隧道时，由于外层封装增加了 50~80 字节的包头，必须严格将 Pod 虚拟网卡的 MTU 调小（例如从 1500 调为 1420），否则会引发大包分片甚至因为 TCP握手正常但传输大包时静默卡死（Black Hole）；
3. **Gateway 单点带宽与灾备演练**：使用隧道网关方案时，跨集群的大吞吐流量会全部汇聚到 Gateway 机器。必须配置双 Gateway Active-Passive 故障秒级漂移，或结合 ECMP 实现跨节点的隧道负载均衡；
4. **跨集群服务跨域拓扑感知（Topology Aware）**：跨机房跨地域调用延迟物理上不可跨越（北京到上海约 25ms）。必须在 MCS-API 中配置本地集群优先路由策略，仅在本地实例全部宕机时才触发跨机房灾备容灾。

## 总结与重点回溯

回到开头的问题：北京 Pod 调上海 Pod，为什么不能给对端挂一个 Ingress？因为那会把内部 RPC 变成入口流量，经两次反向代理、四次协议栈封装，延迟抬升，源 IP 也丢了。要让 Pod 直接对话，就得在 L3/L4 层打通，而打通的第一道坎不是隧道技术，是地址规划。

三种范式的边界很清楚：L7 中继零底座要求但性能最差；Submariner 兼容任意 CNI，用 Gateway 隧道与 Globalnet NAT 兜住网段冲突，代价是一跳转发与 MTU 下调；ClusterMesh 把远端后端注入本地 eBPF Map，零额外跳，但要求全集群统一 Cilium 且 CIDR 完全不重叠。网络打通之后，服务发现统一收敛到 MCS-API 的 `clusterset.local`。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| L7 中继会放大跳数并丢失源 IP | 内部 RPC 被当成入口流量处理 | §2 | 图 1、图 2 |
| 连通范式决定跳数与性能上限 | 代理层级越高，协议栈穿越越多 | §2 | 表 1 |
| Submariner 兼容任意 CNI | 依赖 Gateway 节点与隧道封装 | §3 | 图 3 |
| Globalnet 用全局段消解 CIDR 冲突 | 需要额外的 NAT 映射与排障成本 | §3 | 图 4 |
| ClusterMesh 要求 CIDR 完全不重叠 | 统一 Cilium 是前置条件 | §4 | 图 5 |
| MCS-API 用 clusterset.local 统一发现 | 服务必须显式 ServiceExport | §5 | 图 6 |

> **表 2**：六条判据把多集群互联拆成连通层次、地址规划、网关拓扑与服务发现四类约束。

## 参考资料与权威规范

1. Kubernetes SIG-Multicluster. *KEP-1645: Multi-Cluster Services API (MCS-API) Specification*.
2. Submariner.io. *Architecture & Globalnet IP Address Conflict Resolution*. CNCF Sandbox Project Documentation.
3. Cilium Authors. *Cilium ClusterMesh: Multi-Cluster eBPF Routing and Service Discovery*.
4. IETF RFC 4301. *Security Architecture for the Internet Protocol (IPsec ESP & AH)*.
5. Jason A. Donenfeld. *WireGuard: Fast, Modern, Secure VPN Tunnel*. ACM CCS 2017.
