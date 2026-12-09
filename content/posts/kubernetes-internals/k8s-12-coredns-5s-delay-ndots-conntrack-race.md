---
title: "线上 5 秒 DNS 延迟尖刺背后的 ndots 搜索域放大与 conntrack 插入竞态"
description: "为什么在线服务请求外部第三方 API 或跨命名空间 Service 时，监控上会偶发出现恰好 5000ms（5秒）的恐怖延迟尖刺？深度拆解 Linux glibc 解析器在 Kubernetes 下的物理隐患：解密 /etc/resolv.conf 中 ndots:5 如何导致单个外网域名查询被放大为 4 次无效的集群内网后缀广播；深入 Linux 内核 Netfilter 揭秘 A 记录与 AAAA 记录并发 UDP 请求触发 __nf_conntrack_confirm 连接跟踪表插入竞态导致单包静默丢弃的微观机理；倾囊相授生产治本四部曲与 NodeLocal DNSCache 旁路劫持高可用架构。"
publishedAt: "2026-06-23"
updatedAt: "2026-12-06"
tags: ["Kubernetes", "CoreDNS", "DNS", "5秒延迟", "ndots", "conntrack", "NodeLocal DNSCache", "Linux网络", "面试题", "系统设计"]
category: "系统架构设计与资深实战"
draft: false
featured: false
series: "Kubernetes 架构内核与生产实战"
---

## 前言

线上偶发整整 5000ms 的 DNS 延迟，第一反应通常是 CoreDNS 扛不住。但把 CoreDNS 扩到几十个副本，尖刺仍然按整数秒出现，说明瓶颈不在查询总量，而在一个包被丢了以后没有人告诉客户端。

根因有两条：Pod 默认的 `ndots:5` 会把一次公网查询放大成多次内网拼接；glibc 并发发出的 A 与 AAAA 报文五元组相同，后到者在 Netfilter 的 conntrack 插入处被静默丢弃。客户端只能等 glibc 的 5 秒超时重传。本文沿解析器、内核与本地缓存三层划边界。

> **核心命题卡**
> - **核心问题**：为什么 Pod 访问公网域名会偶发整整 5000ms 的 DNS 延迟尖刺，而不是单纯因为 CoreDNS 容量不足？
> - **核心机制**：`ndots:5` 先把短域名拼接进多个 `search` 域放大查询；同一 Socket 并发的 A/AAAA 报文五元组相同，在 `__nf_conntrack_confirm` 插入时后到包被 `NF_DROP`，glibc 只能等 `RES_TIMEOUT=5` 秒重传。
> - **适用边界**：默认 Kubelet 注入的 `ndots:5`、glibc 双栈并发解析、且 UDP DNS 路径经过 Netfilter conntrack 时才成立；已使用 FQDN、`single-request-reopen` 或 NodeLocal DNSCache 的路径不成立。
> - **关键证据**：glibc `res_send.c` 的 `RES_TIMEOUT=5`、内核 `nf_conntrack_core.c` 的 `insert_failed` 分支、Weaveworks 的 racy conntrack 分析，以及 Kubernetes NodeLocal DNSCache 官方文档。

**TL;DR：** 在微服务全面上云后，许多团队在 Prometheus 延迟监控中会捕捉到一个幽灵般的现象：**原本耗时仅几毫秒的 HTTP/RPC 调用，会在长尾（P99/P999）指标中极具规律性地偶发飙升至整整 5 秒（5000ms）或 10 秒**。这绝非偶然，而是 **Kubernetes 的默认 DNS 配置与 Linux 内核网络协议栈在超高并发下遭遇的经典“双重暗礁”**。一方面，Pod 默认的 `/etc/resolv.conf` 配置了 `ndots:5`，导致只要请求的域名点号少于 5 个（如 `api.stripe.com` 仅 2 个点），glibc 解析器会强制先在 `default.svc.cluster.local` 等 4 个集群内部 search 域逐一尝试拼接并向 CoreDNS 狂发无效查询；另一方面，glibc 默认同时以 UDP 并发发起 IPv4（A 记录）与 IPv6（AAAA 记录）查询，这两个报文穿越内核 Netfilter 模块时，在 **`__nf_conntrack_confirm`** 阶段极易发生连接跟踪元组（Tuple）插入竞态，导致后到的数据包被内核**静默丢弃（Drop）**。由于 glibc 的 UDP 超时重传时间写死为 **5 秒**，直接导致了 5000ms 的长尾停顿。彻底根治该问题必须推行：应用末尾加点（FQDN）、Pod 调整 `ndots:2`、并部署 **NodeLocal DNSCache** 以本地 TCP 链路彻底终结内核竞态。

---

## §1 5000ms 尖刺来自 glibc 的 5 秒重传窗口

```text
# 不变量：三个问题分别指向 5 秒常数、查询放大与内核丢包。
核心架构挑战：
  "线上 Java/Go 服务在调用第三方微信支付或阿里云接口时，P99 耗时偶尔会出现刚好 5000ms（或者 10000ms）的诡异尖刺，
   但抓包看应用本身处理只需 10ms，网络链路也是通的。
   为什么延迟刚好是 5 秒整数倍？这背后的底层物理根因到底在 glibc、CoreDNS 还是 Linux 内核？
   你在生产架构上是如何排查并彻底根治这一经典灾难的？"
```

### 1.1 初级候选人的典型翻车点

面对这一大厂 SRE 与高并发云原生架构师面试的“试金石”考题，初级候选人往往陷入以下误区：
- **只会甩锅给第三方接口或 CoreDNS“性能差”**：简单回答“CoreDNS 扛不住了，应该给 CoreDNS 扩容加副本”，但压测发现即便把 CoreDNS 扩到 100 核，5 秒毛刺依然顽固存在；
- **不知道“5 秒”这个神奇数字的操作系统出处**：误以为 5 秒是 Spring Cloud 或 Go http.Client 的默认超时，完全不知道这是 Linux glibc 解析器（`resolv.conf`）内置的 UDP 超时重传时间窗口；
- **看不懂 `ndots:5` 的放大灾难**：不知道为什么访问一个普通公网域名会在 CoreDNS 上产生 4~8 次无效解析，以为 Kubernetes 的 DNS 和普通物理机一模一样；
- **对内核 conntrack 竞态一无所知**：不知道 Linux 内核在处理同一 Socket 并发发送的 A 与 AAAA 报文时，Netfilter 会因为源端口和目的端口完全相同而引发冲突丢包。

### 1.2 资深工程师的破局切入点

资深架构师面对此类问题，能够从**“操作系统用户态解析器行为 $\to$ 内核连接跟踪协议栈 $\to$ 集群本地旁路架构”**三层递进深度破局：
1. **点明 5000ms 的物理溯源**：直接指出 Linux glibc 的 `res_send.c` 源码中默认宏定义 `RES_TIMEOUT = 5`（5 秒）。一旦首发 UDP 报文丢弃，客户端必须干等 5000ms 才会触发第一次重传；
2. **推导 `ndots:5` 的流量放大模型**：分析 Pod 内 `/etc/resolv.conf` 的拼接逻辑，解释为什么访问 `api.github.com` 会先疯狂查询 `api.github.com.default.svc.cluster.local` 等内网后缀，将集群 DNS 负载放大 500%；
3. **深入内核 Netfilter 连接跟踪竞态（The conntrack Race）**：
   - 拆解 A 记录与 AAAA 记录并发飞出；
   - 解释内核为两个包计算出相同的 conntrack tuple；
   - 揭秘首个包成功确认后，第二个包在 `__nf_conntrack_confirm()` 触发 `NF_CT_STAT_INC(net, insert_failed)` 并被内核静默物理丢弃；
4. **输出工业级生产治本方案**：不仅说明如何在应用层配置 FQDN 绝对域名，更系统讲解在每台 Node 节点以 DaemonSet 运行 **NodeLocal DNSCache**，利用虚 IP 169.254.20.10 本地就近解析、并将外部转发转为可靠 TCP 协议的终极架构。

---

## §2 ndots:5 把一次公网查询放大成多次内网搜索

每个进入 Kubernetes 的 Pod，Kubelet 都会自动在其容器内挂载一份 `/etc/resolv.conf`：

```text
# 集群 DNS Service 的 ClusterIP
# 不变量：所有 Pod 默认共用该入口，单点拥塞会放大为全集群解析延迟
nameserver 10.96.0.10
# 短域名依次尝试的搜索域列表
# 不变量：拼接顺序固定，点号不足的域名会逐个落入这些后缀
search default.svc.cluster.local svc.cluster.local cluster.local
# 少于 5 个点的域名先走 search 补全
# 不变量：点号数 < ndots 时必须先遍历 search，全部 NXDOMAIN 后才查原名
options ndots:5
```

```mermaid
%% 不变量：search 顺序固定；只有全部拼接都 NXDOMAIN 后才查询原名。
flowchart LR
    subgraph ClientSpace["Pod 容器内应用 (发起解析: api.stripe.com)"]
        direction TB
        AppReq["应用调用 getaddrinfo('api.stripe.com')"]
        CheckNdots{"计算域名中的点号数 (dots)<br/>'api.stripe.com' 包含 2 个点号 (.)<br/>比对配置: ndots:5 (阈值为 5)"}
        AppReq --> CheckNdots
    end

    subgraph SearchPath["ndots:5 触发优先搜索域拼接 (全部以 UDP 发向 CoreDNS)"]
        direction TB
        Q1["第 1 次查询: api.stripe.com.default.svc.cluster.local (NXDOMAIN)"]
        Q2["第 2 次查询: api.stripe.com.svc.cluster.local (NXDOMAIN)"]
        Q3["第 3 次查询: api.stripe.com.cluster.local (NXDOMAIN)"]
        Q4["第 4 次兜底: api.stripe.com (真实查询，成功返回 A 记录!)"]

        Q1 --> Q2 --> Q3 --> Q4
    end

    CheckNdots -- "点号数 (2) < 5: 必须先遍历 search 列表!" --> Q1
```

> **图 1**：api.stripe.com 只有 2 个点，ndots:5 先拼 3 个内网后缀，全部 NXDOMAIN 后才查原名。

### 2.1 为什么 Kubernetes 默认将 `ndots` 设为 5？

`ndots` 的定义是：**当一个待解析域名中的点号（Dot）数量小于设定阈值时，解析器必须优先将其与 `search` 列表中的各个后缀拼接进行内网解析；只有当拼接全部返回 `NXDOMAIN`（域名不存在）或点号数量 $\ge ndots$ 时，才会直接按原样向外部 DNS 查询**。

Kubernetes 设立 `ndots:5` 的初衷是为了支持同集群内微服务的跨跨命名空间极简调用：
- 比如在 `default` 命名空间下调用 `orders.prod.svc.cluster.local`，由于包含 4 个点，需要 `ndots:5` 才能让开发人员简写为 `orders.prod`！
- **但付出的惨烈代价是**：公网上绝大多数 API 域名（如 `m.jd.com` 2 个点，`api.wechat.com` 2 个点，`gateway.alipay.com` 2 个点），全部由于点号数 $< 5$，在向外查询前必须在集群内部遭遇整整 3~4 次完全无意义的内网查询轮询！

如果再加上大多数现代应用运行时（Java、Node.js、cURL）会**并发查询 A 记录（IPv4）和 AAAA 记录（IPv6）**，一次普通的外网请求瞬间膨胀为 **$4 \times 2 = 8$ 次 UDP 数据包往返**，直接造成网络与 CoreDNS 的 8 倍洪峰放大！

---

## §3 A 与 AAAA 并发在 conntrack 插入处触发静默丢包

如果仅仅是 8 次查询，在千兆局域网内虽然浪费 CPU，但耗时最多也只有几毫秒，断然不至于引起 5 秒停顿。
真正将请求拖入 5000ms 深渊的，是 **Linux 内核网络底层的连接跟踪表（conntrack）锁竞争机制**。

```mermaid
%% 不变量：同一 Socket 的 A/AAAA 五元组相同；冲突包被 NF_DROP 且没有 ICMP 回执。
sequenceDiagram
    autonumber
    participant App as 客户端应用 (glibc getaddrinfo)
    participant Kernel as Linux 内核 (Netfilter conntrack)
    participant Net as 宿主机物理网络 / CoreDNS

    App->>Kernel: 1. 同时发出两个 UDP 数据包:<br/>Packet A (查询 A 记录: 目的 10.96.0.10:53, 源端口 54321)<br/>Packet B (查询 AAAA 记录: 目的 10.96.0.10:53, 源端口 54321)
    Note over Kernel: 致命冲突: 两个包来自同一 Socket, 具有完全相同的五元组 (Tuple)!

    Kernel->>Kernel: 2. Packet A 途径 Netfilter PREROUTING 链
    Kernel->>Kernel: 调用 __nf_conntrack_confirm() 成功将 Tuple 插入全局哈希表!
    Kernel->>Net: 3. Packet A 顺利发出飞向 CoreDNS

    Kernel->>Kernel: 4. Packet B 几乎同一纳秒到达 __nf_conntrack_confirm()
    Note over Kernel: 内核检查发现: 相同的 Tuple 刚刚已经被 Packet A 插入表了!<br/>触发 NF_CT_STAT_INC(net, insert_failed) 判定为插入冲突!
    Kernel--xKernel: 5. 内核由于安全机制, 直接将 Packet B 静默物理丢弃 (Drop)! 零通知!

    Net-->>App: 6. Packet A 的响应几毫秒内返回给客户端
    Note over App: 客户端进入死锁死等:<br/>glibc 必须等到 AAAA 记录返回才合并结果<br/>但 Packet B 早已被内核丢弃，对端根本没收到!

    Note over App: 持续阻塞等待 glibc 内置超时: RES_TIMEOUT = 5000ms...
    Note over App: 7. 整整 5 秒过后! glibc 超时触发, 重新重传 Packet B!
    App->>Kernel: 8. 重传 UDP 报文，这一次成功命中并返回
    Note over App: 客户端调用耗时最终显示: 5008ms!
```

> **图 2**：A 与 AAAA 来自同一 Socket、五元组相同，后确认的包在 conntrack 插入冲突处被丢弃。

### 3.1 内核源码级根因剖析

在 Linux 内核 `net/netfilter/nf_conntrack_core.c` 中，当一个 UDP 数据包经过 SNAT/DNAT 并准备离开内核时，会调用 `__nf_conntrack_confirm` 函数：

```c
/* Linux 内核源码简化伪代码 */
int __nf_conntrack_confirm(struct sk_buff *skb) {
    // 1. 获取当前数据包的原始元组与响应元组
    struct nf_conntrack_tuple hash;
    // ...
    // 不变量：同一 Socket 的 A/AAAA 报文五元组完全相同，会命中同一哈希桶
    // 2. 加自旋锁检查全局连接跟踪表
    spin_lock_bh(&nf_conntrack_locks[hash]);
    if (!nf_ct_is_confirmed(ct)) {
        // 检查表中是否已经存在相同 tuple 的连接
        if (__nf_conntrack_find_get(net, zone, &tuple, hash)) {
            // 发生插入冲突！
            // 不变量：冲突包必被 NF_DROP，UDP 无 ICMP 回执，只能等上层超时
            NF_CT_STAT_INC(net, insert_failed);
            spin_unlock_bh(&nf_conntrack_locks[hash]);
            return NF_DROP; // 直接丢弃数据包！
        }
        // 正常插入表
        // 不变量：确认成功后 tuple 才进入全局表，后续同 tuple 包视为冲突
        __nf_conntrack_hash_insert(ct, hash, repl_hash);
    }
    spin_unlock_bh(&nf_conntrack_locks[hash]);
    return NF_ACCEPT;
}
```

- 由于应用层的多线程或 glibc 异步设计，A 记录和 AAAA 记录使用同一个 UDP Socket 在极短时间间隔（微秒级）内连续发出；
- 它们的五元组（源 IP、源 Port、目的 IP、目的 Port、协议 UDP）完全相同；
- 当内核处理 SNAT 或 DNAT 转换时，两个报文并发进入确认流程，后确认的报文因为检测到元组冲突，直接被内核执行 `NF_DROP` 丢弃；
- **UDP 是不可靠协议，内核不会返回任何 ICMP 差错报文；glibc 只能依靠自己的重传计时器硬等 5 秒，从而在监控曲线上划出一道道精准的 5000ms 尖刺！**

---

## §4 治本要同时改客户端、Pod 配置与节点本地缓存

要彻底消灭这令人窒息的 5 秒延迟，企业生产环境必须构筑分层防御体系。

```mermaid
%% 不变量：FQDN 末尾加点可跳过全部 search；这是客户端侧最轻的修复。
flowchart LR
    subgraph Defenses["防范 5 秒 DNS 延迟的工业级防御四部曲"]
        direction TB
        L1["第一道防线: 应用端规范 —— 明确使用 FQDN 绝对域名 (结尾加点)<br/>例如请求 'api.stripe.com.' 绕过 ndots 判断直接向公网发起一次查询"]
        L2["第二道防线: Pod 配置优化 —— 显式调低 ndots 并启用单端口复用<br/>options ndots:2 single-request-reopen"]
        L3["第三道防线: 核心底座革命 —— 全节点部署 NodeLocal DNSCache<br/>本地 169.254.20.10 拦截 UDP，向上游 CoreDNS 建立持久长连接 TCP"]
        L4["第四道防线: CoreDNS 拓扑优化 —— 开启 autopath 插件智能合并检索"]

        L1 --> L2 --> L3 --> L4
    end
```

> **图 3**：四道防线依次减少 search 放大、规避五元组冲突、用本地缓存与 TCP 转发兜底。

### 4.1 方案 1：应用层使用 FQDN 绝对域名（最轻量零成本）
在微服务代码、配置文件或数据库连接串中，将所有外部依赖域名末尾显式追加一个英文句点 `.`：
```text
# 改造前 (触发 ndots 补全):
# 不变量：末尾无根点时，点号数 < ndots，必然先落入 search 拼接
https://api.stripe.com/v1/charges

# 改造后 (FQDN 绝对域名，直接查公网，零内网无效查询):
# 不变量：末尾根点声明域名已完整，解析器跳过全部 search 拼接
https://api.stripe.com./v1/charges
```
解析器识别到末尾的 `.`，会判定该域名已经是绝对完整的全局域名，立即跳过所有 `search` 列表的拼接，一次命中！

### 4.2 方案 2：在 Pod Spec 中显式重写 DNS 配置
如果业务代码无法随意修改，可以在 Deployment YAML 中覆盖默认的 DNS 参数：
```yaml
spec:
  template:
    spec:
      dnsConfig:
        options:
        # 将阈值降为 2: 绝大多数常规域名直接访问公网，同 namespace 服务不受影响
        # 不变量：ndots 越小，search 拼接次数越少，公网查询放大随之收敛
        - name: ndots
          value: "2"
        # 强制 glibc 为 A 与 AAAA 记录使用不同的套接字端口，物理避开内核 conntrack 竞态
        # 不变量：A/AAAA 使用不同源端口后，五元组不再相同，插入冲突不成立
        - name: single-request-reopen
```
- `single-request-reopen`：告诉 glibc 在发送完 A 记录查询后，先关闭 Socket 重新打开一个分配了新源端口的 Socket 再发 AAAA 查询，彻底消除五元组相同导致的内核冲突；
- `ndots: 2`：只要域名包含 2 个以上的点（如 `api.wechat.com`），直接原样发起查询，消除了前 3 次内网无用查询。

### 4.3 方案 3：生产终极底座 —— 部署 NodeLocal DNSCache

上述客户端方案需要每个业务方配合改造，容易遗漏。**平台工程的最强终极解法，是在每台 Kubernetes 工作节点上部署 NodeLocal DNSCache**！

```mermaid
%% 不变量：NodeLocal 未命中时必须用 TCP 转发，否则仍可能重演 UDP 丢包。
flowchart LR
    subgraph WorkerNode["Kubernetes 物理工作节点 (Worker Node)"]
        direction TB

        subgraph PodSandbox["业务容器 Pod"]
            App["业务微服务"]
        end

        subgraph LocalDNS["NodeLocal DNSCache (DaemonSet)"]
            NodeCache["node-local-dns (轻量级 CoreDNS 实例)<br/>监听本地虚拟网卡 IP: 169.254.20.10"]
            MemCache[("本地高频热点内存缓存")]
        end

        App -->|"1. 局域网 UDP 极速查询 (延迟 < 0.1ms / 永远不走宿主机物理网卡)"| NodeCache
        NodeCache <--> MemCache
    end

    subgraph ClusterPlane["集群核心控制面"]
        MasterCoreDNS["集群中心 CoreDNS 集群 (2~5 副本)"]
    end

    subgraph InternetDNS["公网递归 DNS (如 8.8.8.8 / 114.114.114.114)"]
        PublicDNS["公网 DNS 解析服务"]
    end

    NodeCache == "2. 缓存未命中时: 强制采用可靠 TCP 协议复用长连接 (零丢包 / 彻底根绝 conntrack 竞态)" ==> MasterCoreDNS
    MasterCoreDNS === InternetDNS
```

> **图 4**：Pod 查询先到本机 169.254.20.10，命中缓存直接返回，未命中再用 TCP 长连接转发到中心 CoreDNS。

**NodeLocal DNSCache 的物理工作机制**：
1. 它以 DaemonSet 形式运行在每个节点上，在宿主机上创建一个特殊的虚拟哑接口（Dummy Interface），绑定高可用本地链路 IP：`169.254.20.10`；
2. Kubelet 将 Pod 的 DNS 地址自动指向本机的 `169.254.20.10`；
3. **消除本地丢包**：Pod 发给本机的 DNS 查询不跨物理网络，延迟低于 100 微秒，且 80% 以上的高频解析直接命中本机内存；
4. **终结 conntrack 竞态**：当本机缓存未命中时，`node-local-dns` 会与集群中心 CoreDNS 之间建立**长连接 TCP 通道**转发查询。**TCP 拥有内核 ACK 确认与可靠重传，且协议状态机完全避开了 UDP 的无状态 conntrack 插入冲突**，从根源上将 5 秒延迟彻底归零！

---

## §5 CoreDNS 容量监控只能解释总量，解释不了单包竞态

除了协议层面的竞态之外，在大规模集群中，还必须防范 CoreDNS 自身被瞬间打爆引发的超时。

### 5.1 生产级 Prometheus 监控签名
当线上出现疑似 DNS 延迟与故障时，必须在 Grafana 中直接观察以下关键指标：

```promql
# 1. 监控 DNS 请求延迟分布 (重点排查 > 4s 的长尾毛刺)
# 不变量：P99 若贴近 5s，优先怀疑单包丢弃后触发了 glibc 超时重传
histogram_quantile(0.99, sum(rate(coredns_dns_request_duration_seconds_bucket[5m])) by (le))

# 2. 监控各类型错误码占比 (关注 SERVFAIL 与 NXDOMAIN 激增)
# 不变量：NXDOMAIN 激增指向 search 放大，SERVFAIL 激增指向上游解析失败
sum(rate(coredns_dns_responses_total{rcode=~"SERVFAIL|NXDOMAIN"}[5m])) by (rcode)

# 3. 监控 Linux 宿主机内核因为连接跟踪表满而丢弃数据包的计数
# 不变量：drop 计数与 DNS 尖刺同窗口上升，才把根因指向内核丢包
rate(node_netfilter_conntrack_events_total{type="drop"}[5m])
```

---

## §6 工程落地先封住不可逆操作

### 6.1 生产级架构关键避坑守则

1. **绝对不要只回答“CoreDNS 性能不足需要扩容”**：5 秒毛刺是内核级丢包与 glibc 超时机制导致的，盲目给 CoreDNS 加 CPU 副本无法解决单机内的 conntrack 竞态；
2. **切记区分 A 记录与 AAAA 记录**：很多候选人不知道为什么会发出两条请求，必须点出多数现代语言（Java/Go/Node）默认双栈解析，并发发包是触发内核 tuple 冲突的直接诱因；
3. **解释清楚 NodeLocal DNSCache 为什么必须用 TCP**：如果 NodeLocal DNSCache 向上游依旧用 UDP 转发，跨节点的链路依然有微小的丢包可能；只有配置 `forward . /etc/resolv.conf { force_tcp }` 强制走 TCP，才能做到 100% 免疫；
4. **警惕 `options single-request-reopen` 在不同发行版中的支持度**：Alpine Linux（基于 musl libc）在早期版本并不支持该参数，在基于 Alpine 构建的基础镜像中需优先依赖 NodeLocal DNSCache。

## 总结与重点回溯

回到开头的问题：为什么延迟刚好是 5000ms？因为 glibc 的 `RES_TIMEOUT` 就是 5 秒。包在到达 CoreDNS 之前就被内核丢了，客户端收不到任何差错通知，只能等满一个重传周期。

丢包之前还有一层放大：`ndots:5` 让短域名先拼多个 `search` 后缀，一次公网查询变成多次内网查询；A 与 AAAA 并发又让同一 Socket 的两个报文在 conntrack 插入时撞上同一个五元组。治理顺序应从最轻的 FQDN 加点开始，再到 Pod 的 `ndots:2` 与 `single-request-reopen`，最后由 NodeLocal DNSCache 用本地缓存与 TCP 转发兜底。扩容 CoreDNS 只能解决总量，解决不了单包竞态。

```mermaid
%% 不变量：回顾图只收敛结论，不引入新机制
mindmap
  root((线上偶发 5 秒 DNS 延迟))
    现象
      5000ms 整数倍
      glibc RES_TIMEOUT=5
      丢包后干等重传
    根因
      ndots:5 放大查询
      A/AAAA 五元组冲突
      conntrack 静默丢弃
    治理
      FQDN 加点
      ndots:2 + single-request-reopen
      NodeLocal DNSCache
      TCP 长连接转发
```

> **图 5**：5 秒 DNS 延迟的根因与治理判据回顾。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 5000ms 来自 glibc 的 5 秒重传窗口 | 首发包被丢弃且没有 ICMP 回执 | §1 / §3 | 图 2 |
| ndots:5 会把短域名放大成多次 search 查询 | 域名点号数小于 5 且未使用 FQDN | §2 | 图 1 |
| A/AAAA 并发会在 conntrack 插入处冲突 | 同一 Socket、同一五元组、UDP 路径经过 Netfilter | §3 | 图 2 |
| FQDN 末尾加点可跳过全部 search | 应用或配置允许修改域名写法 | §4 | 图 3 |
| ndots:2 与 single-request-reopen 可同时降放大与避冲突 | 依赖 glibc；musl 等实现支持度不同 | §4 | 图 3 |
| NodeLocal DNSCache 必须用 TCP 向上游转发 | 仅本地缓存命中可完全避免网络丢包 | §4 | 图 4 |

> **表 1**：六条判据把 5 秒延迟拆成解析器超时、查询放大、内核丢包与本地缓存四层约束。

## 参考资料与权威规范

1. **Linux Glibc Resolver Source Code**: *res_send.c RES_TIMEOUT specification* (sourceware.org/git/glibc.git).
2. **Weaveworks Engineering Blog**: *Racy conntrack and DNS lookup timeouts* (weave.works/blog/racy-conntrack-and-dns-lookup-timeouts).
3. **Kubernetes Official Guidance**: *Using NodeLocal DNSCache in Kubernetes Clusters* (kubernetes.io/docs/tasks/administer-cluster/nodelocaldns/).
4. **Linux Kernel Documentation**: *Netfilter Connection Tracking Architecture* (`Documentation/networking/nf_conntrack-sysctl.rst`).
5. **RFC 1035**: *Domain Names - Implementation and Specification* (datatracker.ietf.org/doc/html/rfc1035).
