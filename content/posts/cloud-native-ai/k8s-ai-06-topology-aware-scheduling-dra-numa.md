---
title: "NUMA 亲和性、PCIe 树与 NVSwitch 硬件拓扑级联合决策"
description: "云原生 AI 算力与大规模大模型调度架构第 6 篇（完结篇）：为什么同样是申请 4 张 H100 GPU，不同 Pod 的大模型训练与推理吞吐可能出现可观测差距？深度拆解多卡服务器微观物理架构——从双路 CPU NUMA 架构、PCIe Switch 树状拓扑、NVSwitch 全互联到 RDMA 网卡亲和性，系统解析 Kubernetes 从粗放的 Device Plugin 整数计数器，演进到 Topology Manager 与全新的动态资源分配（DRA）结构化参数规范。"
publishedAt: "2026-11-22"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "DRA"
  - "NUMA"
  - "NVLink"
  - "NVSwitch"
  - "硬件拓扑"
  - "调度器"
  - "AI算力"
series: "云原生 AI 与 K8s 大模型调度内核"
featured: false
draft: false
---

**TL;DR：** 在标准的 8 卡 GPU 服务器（如 NVIDIA DGX/HGX H100）中，硬件并非对称均匀分布。双路 CPU 构成两个独立 NUMA 节点，8 张 GPU 分挂在不同 PCIe Switch 下，配套的 400G RoCE/InfiniBand 网卡也绑定在特定 CPU Socket 上。

传统 Kubernetes Device Plugin 只把 GPU 抽象为整数计数器（`nvidia.com/gpu: 4`）。调度器随意分配的 4 张卡可能横跨两个 CPU Socket，迫使 GPU 间数据交换穿越带宽更窄的跨 CPU UPI/QPI 总线，吞吐随拓扑错配程度出现可观测下滑。本文拆解多卡服务器的三级通信带宽阶梯，说明 Kubelet Topology Manager 的 NUMA 对齐边界，并解读 DRA 如何把拓扑约束前移到调度器。

## 前言

同一份模型、同一份张量并行配置，换一台机器跑出的吞吐可能明显不同。差异往往不在 GPU 型号，而在 Pod 拿到的 4 张卡分别挂在哪颗 CPU、哪个 PCIe Switch、哪张网卡旁边。

Kubernetes 默认的资源模型看不到这层物理距离：Device Plugin 只上报剩余卡数，调度器只比较整数大小。于是“申请到 4 张 H100”与“申请到一组拓扑相邻的 4 张 H100”在 API 层完全相同，在硬件层却可能相差一个通信台阶。

> **核心命题卡**
> - **核心问题**：当 GPU 之间、GPU 与网卡之间存在稳定的物理距离差异时，Kubernetes 如何从“数卡”演进到“按拓扑分配”？
> - **核心判断**：Device Plugin 的标量抽象注定丢失拓扑；Topology Manager 只能在单节点内补救，无法阻止调度器把 Pod 送到错误节点；DRA 把设备属性与约束前移到调度阶段，才让跨节点决策具备拓扑感知。
> - **适用边界**：适用于多卡训练、张量并行推理、GPUDirect RDMA 等对 P2P 带宽敏感的负载；单卡推理或对跨 Socket 通信不敏感的服务无需引入拓扑约束。
> - **跳读索引**：三级带宽阶梯 → §1；Device Plugin 困境 → §2；Topology Manager 边界 → §3；DRA 结构化约束 → §4；系列全景与判据 → §末。

---

## §1 三级通信带宽阶梯如何把随意分配变成隐形性能税

在深度学习模型中，张量并行（Tensor Parallelism）与流水线并行（Pipeline Parallelism）对 GPU 点对点（P2P）通信带宽的要求可达每秒数百 GB 甚至数 TB。以下是典型 8 卡 AI 服务器（如 HGX A100/H100）的微观硬件拓扑剖面：

```mermaid
flowchart TD
    subgraph ServerChassis["8 卡 GPU 服务器硬件微观拓扑"]
        direction TB
        
        subgraph NUMA0["NUMA Node 0 (CPU Socket 0)"]
            CPU0["Intel Xeon / AMD EPYC CPU 0"]
            RAM0["DDR5 本地内存 1TB"]
            CPU0 --- RAM0
            
            subgraph PCIeSw0["PCIe Gen5 Switch 0"]
                GPU0["GPU 0"]
                GPU1["GPU 1"]
                NIC0["400G CX7 NIC 0"]
            end
            CPU0 === PCIeSw0
            
            subgraph PCIeSw1["PCIe Gen5 Switch 1"]
                GPU2["GPU 2"]
                GPU3["GPU 3"]
                NIC1["400G CX7 NIC 1"]
            end
            CPU0 === PCIeSw1
        end

        subgraph Interconnect["跨 CPU 互联总线 (UPI / Infinity Fabric) - 仅 ~64GB/s 瓶颈"]
            CPU0 <=====> CPU1
        end

        subgraph NUMA1["NUMA Node 1 (CPU Socket 1)"]
            CPU1["Intel Xeon / AMD EPYC CPU 1"]
            RAM1["DDR5 本地内存 1TB"]
            CPU1 --- RAM1
            
            subgraph PCIeSw2["PCIe Gen5 Switch 2"]
                GPU4["GPU 4"]
                GPU5["GPU 5"]
                NIC2["400G CX7 NIC 2"]
            end
            CPU1 === PCIeSw2
            
            subgraph PCIeSw3["PCIe Gen5 Switch 3"]
                GPU6["GPU 6"]
                GPU7["GPU 7"]
                NIC3["400G CX7 NIC 3"]
            end
            CPU1 === PCIeSw3
        end

        subgraph NVSwitchFabric["NVSwitch 芯片矩阵 (NVLink 900GB/s 全互联)"]
            GPU0 -.- NVSwitchFabric
            GPU1 -.- NVSwitchFabric
            GPU2 -.- NVSwitchFabric
            GPU3 -.- NVSwitchFabric
            GPU4 -.- NVSwitchFabric
            GPU5 -.- NVSwitchFabric
            GPU6 -.- NVSwitchFabric
            GPU7 -.- NVSwitchFabric
        end
    end
```

> **图 1**：8 卡服务器的通信能力并非平面——同 PCIe Switch、NVSwitch 全互联与跨 NUMA 三条路径分处不同带宽台阶。

### 1.1 同 PCIe Switch：最短路径

同一 PCIe Switch 下的两张 GPU（如 GPU 0 与 GPU 1）可以通过 PCIe P2P 直通交换数据，无需经过 CPU 与主存。其可用带宽由 PCIe 代际与链路宽度决定，延迟处于微秒级，是普通非 NVLink 服务器中最理想的一组配对。

### 1.2 NVSwitch：绕过 PCIe 树的 GPU 专用网络

配置 NVSwitch 的服务器（如 HGX H100）为 8 张 GPU 提供 NVLink 全互联。GPU 间通信不再经过 CPU 与 PCIe 树，带宽由 NVLink 代际决定，明显高于 PCIe P2P。此时“任意两张卡”的差距被压缩，但 GPU 与网卡、GPU 与 CPU 的 NUMA 距离仍然存在。

### 1.3 跨 NUMA：数据被迫穿越窄总线

在没有 NVLink 的普通服务器上，跨 CPU Socket 的两张 GPU 需要走完整路径：`GPU 0 -> PCIe Switch 0 -> CPU 0 -> UPI/QPI -> CPU 1 -> PCIe Switch 2 -> GPU 4`。

跨 CPU 总线的带宽远低于 PCIe P2P，且与内存一致性、缓存窥探流量共享。结果是吞吐下降、延迟上升，同时额外消耗 CPU 资源。具体跌幅取决于并行策略、消息大小与总线代际，不能用单一百分比外推。

### 1.4 网卡错位：GPUDirect RDMA 也会被拓扑拖慢

如果 Pod 拿到 `GPU 0`（挂在 Socket 0）与 `NIC 2`（挂在 Socket 1），GPUDirect RDMA 的数据路径就必须跨 Socket。原本可按线速运行的 400Gbps 网络通信，会被 UPI 瓶颈压回更低的有效带宽。

---

## §2 Device Plugin 的整数计数器为何无法表达拓扑

### 2.1 粗放的整数标量抽象

Kubernetes 原生 Device Plugin 规范只要求节点上报一个剩余数量：

```yaml
status:
  allocatable:
    # 不变量：API 只暴露标量计数，设备间距离在调度层不可见
    nvidia.com/gpu: "8"
```

当一个 Pod 声明 `limits: { nvidia.com/gpu: "2" }` 时，Kubelet 从 Device Plugin 返回的设备列表中挑选两张可用卡。这个选择不保证两张卡位于同一 NUMA 节点或同一 PCIe Switch；开发者在没有任何代码变更的情况下，就可能拿到一组通信路径更远的配对。

### 2.2 Kubelet Topology Manager 的局部救赎

为缓解这一矛盾，Kubelet 引入 Topology Manager（拓扑管理器）。它作为协调中枢，协同三类 Hint Provider：

- **CPU Manager**：分配并绑定特定物理 CPU Core；
- **Memory Manager**：绑定特定 NUMA 节点的物理内存与 Hugepages；
- **Device Manager**：分配 GPU 与 SR-IOV 网卡等设备。

```mermaid
flowchart LR
    Pod["Pod 调度请求"] --> TM["Kubelet Topology Manager"]
    TM <-->|"获取可用 CPU 掩码"| CM["CPU Manager"]
    TM <-->|"获取可用内存 NUMA 掩码"| MM["Memory Manager"]
    TM <-->|"获取 GPU/NIC 拓扑亲和"| DM["Device Manager"]
    TM -->|"综合位与计算 (Bitwise AND)"| Policy{"对齐策略评估<br/>(single-numa-node / restricted)"}
    Policy -->|"最佳亲和对齐"| PodAlloc["分配在同一 NUMA Node 0 内"]
```

> **图 2**：Topology Manager 在节点内汇总 CPU、内存与设备 Hint，用位与（Bitwise AND）判断能否收敛到同一 NUMA 节点。

#### 四类对齐策略

1. `none`（默认）：不做任何对齐校验；
2. `best-effort`：尽量把 CPU、内存与设备放到同一 NUMA，无法对齐时仍允许 Pod 启动；
3. `restricted`：若请求资源无法在合法 NUMA 集合内严格满足，拒绝准入并抛出 `TopologyAffinityError`；
4. `single-numa-node`：要求 CPU、内存、GPU 与网卡全部落在单一 NUMA 节点内，否则拒绝启动。

策略越严格，可调度空间越小。`single-numa-node` 能最大化局部性，但在设备碎片化的节点上会提高准入失败率，甚至让部分节点长期无法满足请求。这是结构性取舍，不是某个固定百分比。

---

## §3 为什么 DRA 必须把拓扑约束前移到调度器

Topology Manager 在单机 Kubelet 层解决了“节点内是否对齐”，但留下一个结构性问题：中心调度器 kube-scheduler 在做节点决策时看不到设备拓扑。

- kube-scheduler 看到节点 A 还有 4 个 CPU 与 2 张卡，于是把 Pod 调度上去；
- Pod 到达节点 A 后，Kubelet Topology Manager 发现这 2 张卡分属不同 NUMA，直接拒绝；
- Pod 只能在节点间反复漂移，形成调度震荡。

为把结构化硬件拓扑引入集群调度层，Kubernetes 推进 DRA（Dynamic Resource Allocation，KEP-3063）。

```mermaid
flowchart LR
    subgraph DRAModel["DRA (动态资源分配) 架构模型"]
        Claim["ResourceClaim / Template<br/>(声明拓扑约束：如要求相同 NVLink 域)"] --> Sched["kube-scheduler (DRA Plugin)"]
        Slice["ResourceSlice (各节点结构化上报硬件图谱)"] --> Sched
        Sched -->|"执行图论匹配与全局最优解决策"| Bind["原子绑定 ResourceClaim 与 Pod"]
        Bind --> Driver["DRA 节点驱动调用 CDI 挂载"]
    end
```

> **图 3**：DRA 让 ResourceSlice 上报设备属性，ResourceClaim 声明拓扑谓词，调度器在绑定前完成图匹配。

### 3.1 ResourceSlice：节点上报结构化硬件图谱

DRA 不再只上报标量计数器。节点通过 `ResourceSlice` CRD 描述每张设备的属性与相互关系：

```yaml
apiVersion: resource.k8s.io/v1alpha3
kind: ResourceSlice
metadata:
  name: node-ai-worker-01-gpus
spec:
  # 不变量：ResourceSlice 归属单一节点，属性用于调度期匹配而非运行时发现
  nodeName: node-ai-worker-01
  driver: gpu.nvidia.com
  devices:
    - name: gpu-0
      basic:
        attributes:
          # 不变量：属性键必须带驱动域名前缀，避免跨驱动冲突
          model: { string: "H100-SXM5-80GB" }
          numaNode: { int: 0 }
          pcieSwitch: { string: "pcie-sw-0" }
          nvlinkMeshId: { string: "mesh-alpha" }
    - name: gpu-1
      basic:
        attributes:
          model: { string: "H100-SXM5-80GB" }
          numaNode: { int: 0 }
          pcieSwitch: { string: "pcie-sw-0" }
          nvlinkMeshId: { string: "mesh-alpha" }
    - name: gpu-4
      basic:
        attributes:
          model: { string: "H100-SXM5-80GB" }
          numaNode: { int: 1 }
          pcieSwitch: { string: "pcie-sw-2" }
          nvlinkMeshId: { string: "mesh-alpha" }
```

### 3.2 ResourceClaim：用结构化谓词声明拓扑要求

Pod 通过 `ResourceClaimTemplate`，以 CEL 表达式声明设备亲和性与拓扑要求：

```yaml
apiVersion: resource.k8s.io/v1alpha3
kind: ResourceClaimTemplate
metadata:
  name: paired-nvlink-gpus-claim
spec:
  spec:
    devices:
      requests:
        - name: high-speed-pair
          deviceClassName: gpu.nvidia.com
          selectors:
            # 不变量：两张 GPU 必须共享同一 PCIe Switch，保证 P2P 路径最短
            - cel:
                expression: 'device.attributes["gpu.nvidia.com"].pcieSwitch == "pcie-sw-0"'
          count: 2
```

中心调度器在内存中持有全集群的硬件拓扑图，通过图匹配选出满足谓词的节点与设备子集。拓扑约束因此从“节点内事后校验”变成“调度前显式条件”。

---

## §4 六层能力如何拼成云原生 AI 算力底座

把本系列六篇的机制收敛到一张演进图，可以看到一条从单机硬件切分到集群拓扑决策的连续链路：

```mermaid
flowchart LR
    S1["1. GPU 虚拟化与 CDI<br/>(从 Hook 黑盒到 MIG 硬件电路物理切分)"] --> S2["2. 批处理与 Gang 调度<br/>(Volcano/Kueue 消除 All-or-Nothing 死锁)"]
    S2 --> S3["3. 分布式训练编排<br/>(Kubeflow、动态 Rendezvous 与 GPUDirect RDMA)"]
    S3 --> S4["4. 海量镜像极速分发<br/>(Nydus 块级按需读 + Dragonfly P2P 破除冷启动)"]
    S4 --> S5["5. 在线推理智能伸缩<br/>(摒弃 CPU 监控，基于 KV Cache 与排队深度驱动 KEDA)"]
    S5 --> S6["6. 拓扑感知调度与 DRA<br/>(NUMA、PCIe 树与 NVSwitch 硬件级联合决策)"]
```

> **图 4**：从 GPU 虚拟化到拓扑感知调度，六层能力分别解决设备抽象、作业准入、分布式通信、镜像分发、推理弹性与硬件亲和问题。

| 架构分层 | 核心技术方案 | 攻克的工程约束 |
| :--- | :--- | :--- |
| **设备抽象层** | CDI + MIG | 用静态设备描述替代动态 Hook 注入，并提供硬件级隔离边界 |
| **队列准入层** | Kueue / Volcano | 以 PodGroup 与 Cohort 表达组调度，降低 All-or-Nothing 死锁概率 |
| **分布式通信层** | PyTorch Elastic + Multus RDMA | 节点掉线时弹性重建，跨节点数据面绕过 CPU 拷贝 |
| **镜像存储层** | Nydus (RAFSI) + Dragonfly P2P | 元数据与数据块分离、按需加载，降低大镜像冷启动与 Registry 峰值压力 |
| **服务弹性层** | KEDA + vLLM 指标 | 不用 CPU/QPS 代理，改以排队深度与 KV Cache 占用率驱动伸缩 |
| **微观拓扑层** | Topology Manager + DRA | 按 NUMA、PCIe Switch 与网卡亲和分配设备，减少跨 Socket 通信损失 |

> **表 1**：六层能力各自消除的约束不同，但共同目标是把调度决策从“数量匹配”推进到“拓扑匹配”。

---

## 总结与重点回溯

多卡服务器的性能差异，本质上是物理距离差异。Device Plugin 把设备压成整数，调度器就只能做数量匹配；Topology Manager 把校验放回节点内，却无法阻止调度器先把 Pod 送到错误的节点；DRA 把设备属性、约束与绑定前移到调度阶段，才让“按拓扑分配”成为集群级能力。

这条演进线也划出了清晰的边界：没有拓扑敏感的负载，引入 DRA 只会增加声明复杂度；设备碎片化严重时，严格的 `single-numa-node` 策略会降低准入成功率。下表把关键判据压缩成可回溯索引：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| GPU 间通信能力由物理路径决定 | 同 PCIe Switch、NVSwitch、跨 NUMA 三档路径带宽不同；具体数值随平台代际变化 | §1 | 图 1 |
| Device Plugin 标量抽象必然丢失拓扑 | 只上报剩余数量；设备属性与距离在调度层不可见 | §2.1 | 图 2 |
| Topology Manager 只能做节点内对齐 | 无法影响 kube-scheduler 的节点选择；严格策略受设备碎片影响 | §2.2、§3 | 图 2 |
| DRA 把拓扑约束前移到调度器 | 需驱动上报 ResourceSlice 并支持 CEL 谓词；旧版集群需启用对应 API | §3 | 图 3 |
| 拓扑约束应按负载引入 | 单卡推理或无跨 Socket 通信的服务收益有限，声明复杂度反而上升 | §1、§末 | 表 1 |

## 参考资料

- Kubernetes Topology Manager Guide: <https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/>
- Dynamic Resource Allocation (DRA) upstream KEP-3063: <https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/3063-dynamic-resource-allocation>
- Linux Kernel NUMA Memory Policy: <https://www.kernel.org/doc/html/latest/admin-guide/mm/numa_memory_policy.html>
- 站内关联：[K8s 1.37：DRA 转正与 gang 调度的 Beta 入场券](/writing/k8s-137-dra-gang-scheduling)
