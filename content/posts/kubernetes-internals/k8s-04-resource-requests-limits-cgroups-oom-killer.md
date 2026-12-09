---
title: "Kubernetes CPU Limits 的 CFS 限流、cpu.cfs_quota 与 OOM 驱逐状态机"
description: "为什么在生产环境中给应用配了 CPU Limits 反而频繁遭遇 P99 延迟暴涨与莫名超时？深度拆解 Kubernetes 资源管理的第一性原理：CPU Requests 如何对应 Linux CFS 调度器的 cpu.shares/cpu.weight，而 Limits 如何触发 100ms 周期内的 cpu.cfs_quota_us 强制造停（CPU Throttling）；剖析 Memory Limits 如何在内核层触发 Page Cache 回收与 OOM Killer 物理诛杀；推导 Guaranteed、Burstable、BestEffort 三大 QoS 等级与 oom_score_adj 的数学计算公式；彻底搞懂 Kubelet 节点软硬驱逐（Eviction Manager）的淘汰状态机。"
publishedAt: "2026-06-15"
updatedAt: "2026-12-06"
tags: ["Kubernetes", "cgroups", "CFS调度器", "CPU Throttling", "OOM Killer", "QoS", "资源隔离", "面试题", "系统设计"]
category: "系统架构设计与资深实战"
draft: false
featured: false
series: "Kubernetes 架构内核与生产实战"
---

## 前言

CPU 利用率只有 30%，P99 却出现数十毫秒尖刺；加了 CPU limits 本意是防止抢占，结果延迟更差。问题不在监控口径，而在 CFS 的 100ms 记账周期：配额一旦耗尽，容器内所有线程会被整体挂起，直到下个周期。

内存走的是另一条路径：它不可压缩，触顶后内核先回收 Page Cache，回收失败就发 SIGKILL。本文用可压缩/不可压缩、CFS 周期、QoS 与 oom_score_adj、Kubelet 驱逐五条边界，解释这些现象何时成立、何时不该归因于 Kubernetes。

> **核心命题卡**
> - **核心问题**：为什么容器 CPU 利用率只有 30% 却频繁出现 P99 尖刺，而内存触顶时内核与 Kubelet 又依据什么决定先杀哪个 Pod？
> - **核心机制**：CPU 是可压缩资源，`requests` 映射 CFS 相对权重（`cpu.shares` / `cpu.weight`），`limits` 映射 100ms 周期的 `cpu.cfs_quota_us` 硬配额，配额耗尽即触发 Throttling；内存不可压缩，`memory.max` 触顶先直接回收，回收失败即由 OOM Killer 发送 `SIGKILL`（退出码 137），QoS 通过 `oom_score_adj`（Guaranteed `-997`、BestEffort `1000`、Burstable 按 requests 占比反比例计算）决定诛杀顺序。
> - **适用边界**：结论基于 Linux cgroups v1/v2 与 Kubelet 默认资源模型，覆盖 CPU/内存的限额、QoS 与节点驱逐；不展开 Windows 容器、GPU 等扩展资源及自定义调度器的完整归因。
> - **关键证据**：`cpu.stat` 的 `nr_throttled` / `throttled_time`、`memory.max` 与 `/proc/<pid>/oom_score_adj` 内核接口，Kubernetes `pkg/kubelet/qos/` 与 `pkg/kubelet/eviction/` 源码，以及官方 QoS 与 Node-pressure Eviction 文档。

**TL;DR：** 在许多团队将微服务迁移到 Kubernetes 的初期，常常遭遇一个反直觉的诡异故障：**应用分配了充足的 CPU Limits（如 2 核），CPU 整体利用率才 30%，但接口的 P99 延迟却莫名飙升至数秒，甚至频繁发生 RPC 调用超时**。一旦将 `resources.limits.cpu` 彻底移除，延迟立刻恢复丝滑。这背后的物理根源在于**Kubernetes 的 CPU 与 Memory 在 Linux 内核层有着截然不同的资源映射本质**：CPU 是“可压缩资源（Compressible）”，`requests` 对应 CFS 完全公平调度器的相对权重分配（`cpu.shares` / `cpu.weight`），而 `limits` 对应 CFS 硬配额限制（`cpu.cfs_quota_us`）。在默认 100ms 的配额周期内，多线程突发流量会瞬间耗尽配额，导致容器被内核**强制冰冻暂停数十毫秒（CPU Throttling）**。相反，Memory 是“不可压缩资源（Incompressible）”，一旦触顶 `memory.max` 无法回收，内核将立即激活 **OOM Killer** 强杀进程。为了在资源紧缺时维持集群秩序，Kubernetes 划分了 **Guaranteed、Burstable、BestEffort** 三大 QoS 等级，并通过精密计算宿主机 `/proc/<pid>/oom_score_adj` 分数（-997 到 1000），决定了节点内存枯竭时的物理诛杀与 Kubelet 驱逐顺序。

---

## §1 CPU Limits 的 100ms 硬配额会把多线程突发冻成 P99 尖刺

```text
# 不变量：三个问题分别指向 CPU 节流、内存 OOM 与驱逐顺序。
核心架构挑战：
  "你们线上服务如果配置了 CPU Requests 和 Limits，为什么有时应用 CPU 利用率才 30%，P99 延迟却莫名暴涨数秒甚至超时？
   CPU 和 Memory 在 Linux 内核底层是如何被限额的？
   如果宿主机节点内存快用光了，Kubernetes 究竟根据什么决定先杀哪个 Pod？底层 oom_score_adj 是怎么算出来的？"
```

### 1.1 初级候选人的典型翻车点

在这道结合了内核调度、微服务延迟调优与故障排查的深水区面试题中，初级候选人极易暴露短板：
- **无法区分可压缩与不可压缩资源**：简单认为 CPU 和内存是一样的资源，以为配了 Limits 就是“设了个最大上限”，不知道 CPU 会 Throttling 而内存会直接触发 OOM 退出码 137；
- **误将整体利用率当成瞬时负载**：只看 Prometheus 上的 1 分钟平均 CPU 使用率（30%），完全不知道 CFS 是以 100ms 为微周期记账的，多线程突发在 20ms 内耗尽配额导致剩下 80ms 被内核强制定格挂起；
- **答不全 QoS 等级与 oom_score_adj 映射**：只记得 Guaranteed、Burstable、BestEffort 的名字，但说不清谁先被杀、为什么系统级守护进程有 `-997` 的免死金牌，以及 Burstable 的分数是如何根据 Request 占比动态推导的；
- **混淆 Linux 内核 OOM Killer 与 Kubelet Eviction**：分不清谁是容器内部超出内存限制的物理处决者，谁是宿主机节点承压保护全局的控制器。

### 1.2 资深工程师的破局切入点

资深架构师面对此类追问，会以**“物理内核资源记账模型与微周期调度抖动”**为脉络层层递进：
1. **解构 CFS 周期带宽控制（CFS Bandwidth Control）**：从 `cpu.cfs_period_us`（100ms）和 `cpu.cfs_quota_us` 入手，揭示多线程瞬时打爆配额引发 **CPU Throttling（强制造停）** 的物理全景，给出生产“No CPU Limits”或放大倍数的调优标准；
2. **对比内存层级与 OOM 诛杀**：拆解 RSS 常驻内存 vs Page Cache 缓存，说明 `memory.max` 触顶时内核先同步回收缓存，失败后进入 OOM Killer 杀死进程序列；
3. **推导 QoS 与 oom_score_adj 严密数学公式**：
   - Guaranteed: $req = lim \implies \text{oom\_score\_adj} = -997$（除系统核心守护进程外最安全）；
   - BestEffort: 无配额 $\implies \text{oom\_score\_adj} = 1000$（最高优先级诛杀）；
   - Burstable: 依据公式动态打分，超用比例越大越先被淘汰；
4. **对比内核级 cgroup OOM 与 Kubelet Eviction Manager 的防御纵深**。

### 1.3 生产谜案：配了 Limits 反而延迟雪崩的物理真相

在云原生微服务中，工程师习惯按照物理思维配置资源：
```yaml
resources:
  requests:
    cpu: "500m"          # 不变量：requests 决定争用时的 CFS 相对权重，空闲算力仍可向上借用
    memory: "1Gi"        # 不变量：memory requests 参与 Burstable 的 oom_score_adj 反比例计算
  limits:
    cpu: "2000m"         # 不变量：limits 是 100ms 周期内的 cfs_quota 硬上限，触顶即被 Throttling
    memory: "2Gi"        # 不变量：memory limits 即 memory.max，回收失败后触发 cgroup OOM Killer
```
研发往往预期：该容器平时保底 0.5 核，突发峰值最高允许跑到 2 个整核。

然而，一旦应用是基于多线程模型（如 Java Web 服务启动了 64 个 Worker 线程，或 Go 启动了成百上千个 Goroutine），在遇到高并发瞬时打压时，监控指标中的 CPU 利用率可能显示仅为 40%，但请求却出现了数十毫秒的悬停停顿。查看内核指标发现，容器的 `nr_throttled`（节流周期数）高达 30%~50%！

```mermaid
%% 不变量：配额按周期重置；周期内耗尽后只能等待下一次重置，不能跨周期借额。
flowchart LR
    subgraph PeriodicWindow["Linux CFS 100ms 时间窗口 (Period = 100,000 us)"]
        direction TB
        Quota["分配配额: Limits = 2000m = 2 核<br/>每 100ms 允许消耗 200,000 us CPU 时间"]

        subgraph ThreadBurst["前 30ms: 10 个线程并发执行"]
            T1["Thread 1: 运行 20ms"]
            T2["Thread 2: 运行 20ms"]
            T3["... Thread 10: 各运行 20ms"]
            Sum["累计耗时: 10 * 20ms = 200ms CPU 时间!"]
        end

        subgraph Freeze["后 70ms: 配额耗尽，陷入强制造停 (Throttled)"]
            Frozen["整个容器内所有线程被内核 CFS 调度器挂起!<br/>无法处理任何进来的网络包与 RPC<br/>直至下一个 100ms 周期开始重新充值配额!"]
        end

        Quota --> ThreadBurst
        ThreadBurst --> Freeze
    end
```

> **图 1**：CFS 以 100ms 为周期记账；多线程在前 30ms 耗尽 200ms 配额，剩余 70ms 整个容器被强制挂起。

这就是 **CFS 周期性限额算法（Completely Fair Scheduler Quota）** 的物理惩罚：
- 内核默认以 `100ms`（`100,000 微秒`）作为一个记账周期（Period）；
- `limits: 2000m` 意味着在每个 100ms 周期内，该容器内**所有线程在宿主机所有 CPU 核心上累加运行的时间上限是 200ms**；
- 若容器内有 10 个并发线程同时处理请求，仅需短短 `20ms` 的真实时间，累积 CPU 耗时就会打满这 200ms 配额；
- **在当前 100ms 窗口剩下的整整 80ms 内，内核将把该容器移出可运行队列，所有线程被硬生生冻结！直到下一个周期开启！** 在用户看来，这 80ms 表现为绝对的请求停顿与 P99 尖刺。

---

## §2 requests 是争用权重，limits 是周期硬上限

```mermaid
%% 不变量：requests 不设上限，limits 不保底；两者语义不可互换。
flowchart LR
    subgraph K8sSpec["Kubernetes 资源声明"]
        direction TB
        Req["resources.requests.cpu = 1000m (1 核)"]
        Lim["resources.limits.cpu = 2000m (2 核)"]
    end

    subgraph CgroupsV1["Linux cgroups v1 对应"]
        direction TB
        Shares["cpu.shares = 1024<br/>(按比例权重分配，无硬天花板)"]
        QuotaV1["cpu.cfs_period_us = 100000<br/>cpu.cfs_quota_us = 200000"]
    end

    subgraph CgroupsV2["Linux cgroups v2 统一层级"]
        direction TB
        Weight["cpu.weight = 100<br/>(1~10000 相对公平份额)"]
        MaxV2["cpu.max = '200000 100000'<br/>(quota period 复合参数)"]
    end

    Req --> Shares
    Req --> Weight
    Lim --> QuotaV1
    Lim --> MaxV2
```

> **图 2**：requests 映射 cgroups 的相对权重，limits 映射周期配额；v1 与 v2 只是接口名不同。

### 2.1 Requests 的底层本质：`cpu.shares` 与 `cpu.weight`

`requests.cpu` 在操作系统层面的作用是：**当物理宿主机 CPU 处于资源争用（Contention）饱和状态时，当前进程组能够分到的 CPU 时间片相对权重。**
- 在 cgroups v1 中，`1000m`（1 核）对应 `cpu.shares = 1024`；
- 如果宿主机上运行着两个容器：
  - 容器 A: `requests: 1000m` $\to$ `cpu.shares = 1024`
  - 容器 B: `requests: 3000m` $\to$ `cpu.shares = 3072`
- 当宿主机 CPU 100% 满载争抢时，CFS 调度器会保证容器 A 获得 $1024 / (1024 + 3072) = 25\%$ 的 CPU 算力，而容器 B 获得 $75\%$；
- **最关键的是：如果宿主机 CPU 空闲，`requests` 绝不限制容器向上借用多余的空闲 CPU 算力！**

### 2.2 Limits 的底层本质：`cpu.cfs_quota_us`

与 Requests 截然相反，`limits.cpu` 是一道**绝对的物理天花板**：
- 它根本不管宿主机当前是否还有 90% 的 CPU 闲置在空转，只要当前容器在 100ms 周期内消耗完自身的 Quota，立刻被内核切断调度；
- 内核统计指标位于 `/sys/fs/cgroup/cpu/cpu.stat`（或 v2 的 `cpu.stat`）：
  - `nr_periods`：经历的总 CFS 周期数；
  - `nr_throttled`：被节流强制造停的周期数；
  - `throttled_time`：累积被冰冻的总纳秒数。

#### 多线程突发下的配额耗尽数学推导：

假设容器配置 `limits.cpu = 2000m`（即配额为 2 个整核，$\text{cfs\_quota\_us} = 200,000\,\mu\text{s}$，周期 $\text{period} = 100,000\,\mu\text{s}$）。
如果应用是高并发 Web 服务，启动了 $N = 16$ 个并发工作线程。当流量突发时，所有 16 个线程在宿主机不同 CPU 核心上同时运行：

$$T_{\text{exhaust}} = \frac{\text{cfs\_quota\_us}}{N_{\text{active\_threads}}} = \frac{200,000\,\mu\text{s}}{16} = 12,500\,\mu\text{s} = 12.5\,\text{ms}$$

```mermaid
%% 不变量：线程数越多，耗尽配额所需的物理时间越短，节流窗口越长。
flowchart LR
    subgraph Period100ms["单周期 100ms 物理时间轴"]
        direction LR
        Run["前 12.5ms:<br/>16 线程全力狂飙<br/>耗尽全部 200ms CPU 配额"]
        Throttled["后 87.5ms:<br/>陷入内核强制节流 (CPU Throttling)<br/>所有线程被 CFS 移出运行队列, 无法处理请求!"]
        Run --- Throttled
    end
```

> **图 3**：16 个线程只需 12.5ms 物理时间就耗尽 2 核配额，随后 87.5ms 处于节流状态。

**结论**：在整整 100ms 的窗口里，容器**只跑了 12.5ms 就把配额透支殆尽，剩下的 87.5ms 处于绝对的冰冻挂起状态！** 这就是为什么微服务 CPU 利用率仅显示 20%~30%，但 RPC 接口 P99 却经常出现 80ms~90ms 恐怖尖刺的微观物理真相！

### 2.3 cgroups v1 与 v2 内核接口对照速查

| 控制器功能 | cgroups v1 接口文件路径 | cgroups v2 统一文件路径 | 核心物理语义 |
| --- | --- | --- | --- |
| **CPU 相对权重** | `cpu/cpu.shares` (默认 1024) | `cpu.weight` (范围 1~10000) | 争用时的 CPU 时间片分配比率 |
| **CPU 周期上限** | `cpu/cpu.cfs_quota_us` / `cpu.cfs_period_us` | `cpu.max` (格式: `quota period`) | 绝对物理限额，触顶强制造停 |
| **内存软限制/节流** | `memory/memory.soft_limit_in_bytes` | `memory.high` | 跨过即触发渐进式回收与轻微 Sleep 惩罚 |
| **内存硬天花板** | `memory/memory.limit_in_bytes` | `memory.max` | 绝对物理内存上限，无法回收即触发 OOM Killer |
| **I/O 带宽限制** | `blkio/blkio.throttle.read_bps_device` | `io.max` (rbps/wbps/riops/wiops) | 单个控制组的块设备磁盘吞吐天花板 |

> **表 1**：cgroups v1 与 v2 的资源控制接口对照：语义相同，文件路径与复合参数不同。

---

## §3 内存不可压缩，触顶后先回收再 OOM 强杀

与 CPU 这种可压缩资源不同，**物理内存是不可压缩的（Incompressible）**。CPU 超配只会带来排队和变慢，而内存超配一旦无法回收，系统将面临无法分配新内存页的死地。

```mermaid
%% 不变量：匿名页不可回收；Page Cache 可回收，两者在 OOM 判定中的角色不同。
flowchart LR
    subgraph MemoryPressure["容器内存逼近极限 (cgroups v2 视角)"]
        direction TB
        Used["物理内存使用量持续上涨"]
        HighLine["触及 memory.high (节流警戒线)"]
        KernelReclaim["内核发起同步页面回收 (Direct Page Reclaim)<br/>尝试释放非活跃文件缓存 (Inactive File Page Cache)"]
        MaxLine["触及 memory.max (绝对硬限制)"]
        OOMK["触发 Linux 内核 OOM Killer!<br/>挑选牺牲者进程 (Victim Task) 发送 SIGKILL (9)"]
    end

    Used --> HighLine
    HighLine --> KernelReclaim
    KernelReclaim -- "成功回收足够内存" --> Safe["回归正常运行"]
    KernelReclaim -- "无法回收 (全为匿名页 Anonymous Memory)" --> MaxLine
    MaxLine --> OOMK
```

> **图 4**：内存触顶先触发同步回收；可回收的 Page Cache 耗尽后，才进入 cgroup OOM Killer。

### 3.1 内存的真实构成：Anonymous Memory vs Page Cache

很多工程师排查 Pod 内存时会问：“为什么 Java 堆内存配置了 `-Xmx1g`，但 Pod 内存监控显示占用了 1.8G，导致被 K8s 判定 OOM 强杀？”

容器所消耗的内存（`memory.usage_in_bytes` / `memory.current`）由两大板块构成：
1. **匿名内存（Anonymous Memory, RSS）**：
   - 包含进程代码执行的堆、栈、JVM 元空间（Metaspace）、线程栈、直接内存（DirectByteBuffer）；
   - **这部分内存无法直接丢弃**，除非系统配置了 Swap 交换分区并将其换出到磁盘（生产 K8s 绝大多数默认禁用 Swap）；
2. **页面缓存（Page Cache / File Cache）**：
   - 应用读取磁盘文件、写日志时，Linux 内核为了加速 I/O 自动在内存中建立的缓存映射；
   - 这部分属于“可回收内存”，当系统紧缺时内核可以丢弃。

### 3.2 OOM 发生的物理瞬间

当应用尝试通过 `brk(2)` 或 `mmap(2)` 分配新内存，导致内存总量跨过 `memory.max` 边界时：
1. 内核首先挂起申请内存的线程，执行**同步直接回收（Direct Page Reclaim）**，试图把所有的 Clean Page Cache 强行释放；
2. 如果应用大部分是常驻堆内存（RSS），回收后可用空间依然为 0；
3. 内核确认物理无解，激活 `mem_cgroup_out_of_memory()`；
4. 内核日志打印：`Memory cgroup out of memory: Kill process 29104 (java) score 950 and children`；
5. 内核向该容器内的目标进程无条件发送不可捕获的 **`SIGKILL` (信号 9)**，容器退出码为 **137**（$128 + 9$）。

### 3.3 2024~2026 前沿演化：Node Memory Swap GA 与单进程 OOM 精确诛杀

在近年的 Kubernetes 官方演进中，内存管理迎来了两大颠覆历史认知的重大突破：

#### 1. 终结 `swapoff -a` 教条：Node Memory Swap 正式 GA（K8s 1.31）
过去十年来，几乎所有 K8s 安装文档的第一步都是执行 `swapoff -a`，如果节点开启了 Swap，Kubelet 会直接拒绝启动（`failSwapOn: true`）。其历史原因在于：旧版 cgroups v1 无法将 Swap 交换分区精准计入单容器的配额，容易引发不可预测的性能退化。
而在 **Kubernetes 1.31** 中，基于 cgroups v2 的 **Node Memory Swap Support 正式宣告 GA**：
- 通过 Kubelet 配置 `memorySwap: { swapBehavior: "LimitedSwap" }`，集群管理员可以允许普通 Pod 在遭遇瞬时内存脉冲时，受控使用不超过其 `memory.limit` 比例的 Swap 空间；
- 避免了仅仅因为几 MB 的短暂毛刺就被 OOM Killer 瞬间诛杀，极大提升了批处理与 AI 预处理任务的存活率。

#### 2. 精确制导：`singleProcessOOMKill` 单进程处决模式（K8s 1.32）
在传统的 cgroups v2 架构下，一旦容器内部内存超标，内核默认会将整个 cgroup 的所有进程一锅端（Killing the whole container，退出码 137）。
**Kubernetes 1.32（KEP-4888）** 引入了革命性的 **`singleProcessOOMKill`** 门控：
- 启用后，Kubelet 会将 cgroups v2 的 `memory.oom.group` 标志位置为 0；
- 当容器内的某一个失控子进程（例如后台异步分析任务或泄漏的 Python 脚本）超出内存边界时，内核**仅精准处决该特定子进程，而容器的主进程（PID 1）与核心服务（如 Nginx/Go API）依然安然无恙地继续对外提供服务**！彻底终结了“一人犯错、全家陪葬”的历史困局。

---

## §4 QoS 由 requests 与 limits 的相等关系唯一决定

Kubernetes 根据 Pod 内所有容器对 CPU 和内存的 `requests` 与 `limits` 的配置关系，在 Pod 准入时自动为其打上三个互斥的 **QoS 等级（Quality of Service）**。

```mermaid
%% 不变量：QoS 在 Pod 准入时确定；运行期修改 requests/limits 会改变等级。
flowchart LR
    subgraph QoSClassification["Kubernetes 三大 QoS 判定决策树"]
        direction TB
        Q1{"是否所有容器的 CPU 与 Memory<br/>都显式配置了 requests 与 limits，<br/>且 requests == limits？"}
        Guaranteed["Guaranteed (最高优先级)<br/>享有最低被杀风险"]

        Q2{"是否没有任何容器配置<br/>任何 requests 或 limits？"}
        BestEffort["BestEffort (尽力而为)<br/>底层贱民，最先被处决"]

        Burstable["Burstable (弹性爆发)<br/>中等优先级，弹性借用"]

        Q1 -- "是" --> Guaranteed
        Q1 -- "否" --> Q2
        Q2 -- "是" --> BestEffort
        Q2 -- "否" --> Burstable
    end
```

> **图 5**：QoS 判定只看 requests 与 limits 的配置关系，不看实际使用量。

| QoS 等级 | 判定严格条件 | 典型业务场景 | 内核保护力度 |
| --- | --- | --- | --- |
| **Guaranteed** | 1. 每一个容器（包括 Init 容器）都设置了 CPU 和 Memory 的 limits 和 requests<br/>2. 且对应值的数值**绝对相等** | 核心数据库、核心金融交易路由、毫秒级敏感服务 | **最高**（只有在整机内核濒临崩溃时才会考虑） |
| **Burstable** | 1. 不满足 Guaranteed<br/>2. 且至少有一个容器配置了 CPU 或 Memory 的 requests | 大多数常规 Web 微服务、API 服务 | **中等**（依据实际内存超配比例动态计算护身符） |
| **BestEffort** | 所有容器都**完全没有配置**任何 requests 和 limits | 离线计算批处理、低优先级日志转储、测试验证任务 | **最低**（宿主机一旦缺内存，第一时间处决） |

> **表 2**：三大 QoS 的判定条件、典型场景与内核保护力度。

---

## §5 oom_score_adj 按 QoS 与内存承诺反比例决定诛杀顺序

当整台宿主机发生严重内存枯竭时，Linux 内核的 OOM Killer 会扫描全局所有进程，并计算每个进程的综合死亡得分（`oom_score`）：

$$\text{oom\_score} = \text{BadnessScore}(\text{MemoryUsage}) + \text{oom\_score\_adj}$$

得分最高者（最高 1000 分）将被优先处决。
Kubernetes 的核心把控点，就在于利用 `/proc/<pid>/oom_score_adj`（取值范围：`-1000` 到 `1000`）强行干预内核的屠杀次序！

```mermaid
%% 不变量：只有 Guaranteed 写死 -997；Burstable 的分数随 requests 占节点容量变化。
flowchart LR
    subgraph ScoreScale["oom_score_adj 物理分布轴 (-1000 到 1000)"]
        direction LR
        Immune["-1000<br/>系统守护进程<br/>(kubelet, systemd)"]
        GScore["-997<br/>Guaranteed 容器<br/>(物理金钟罩)"]
        BScore["2 ~ 999<br/>Burstable 容器<br/>(公式动态计算)"]
        BEScore["1000<br/>BestEffort 容器<br/>(必死靶子)"]

        Immune --- GScore --- BScore --- BEScore
    end
```

> **图 6**：oom_score_adj 从 -1000 的系统进程到 1000 的 BestEffort，Guaranteed 固定在 -997。

### 5.1 各 QoS 等级的计算公式

#### 1. Guaranteed Pod
Kubelet 直接将该 Pod 内所有进程的 `oom_score_adj` 硬编码写死为：
$$\text{oom\_score\_adj} = -997$$
为什么不是 `-1000`？因为 `-1000` 代表绝对免疫，是留给操作系统核心进程（如 `systemd`、`sshd`、`dockerd`、`kubelet`）专用的。`-997` 确保在任何普通应用死亡前，Guaranteed 应用享有最高特权。

#### 2. BestEffort Pod
Kubelet 将其直接写死为最大可能值：
$$\text{oom\_score\_adj} = 1000$$
当内存不足时，无需任何计算，BestEffort 容器瞬间被内核作为第一批牺牲品处死。

#### 3. Burstable Pod
Burstable Pod 的计算采用了极其精密的**反比例惩罚算法**：

$$\text{oom\_score\_adj} = \max\left(2, \; 1000 - \frac{1000 \times \text{requests.memory}}{\text{NodeAllocatable.memory}}\right)$$

**数学本质分析**：
- 如果一个 Burstable 容器在 64GB 内存的节点上，声明了高达 32GB 的 `requests.memory`（占节点容量 50%）：
  $$\text{oom\_score\_adj} = 1000 - (1000 \times 0.5) = 500$$
- 如果另一个 Burstable 容器只声明了 3.2GB 的 `requests.memory`（占节点容量 5%）：
  $$\text{oom\_score\_adj} = 1000 - (1000 \times 0.05) = 950$$
- **结论**：**声明的 Requests 越多，代表向平台承诺的底线越高，其 `oom_score_adj` 分数越低，在发生 OOM 时越安全！**

---

## §6 Kubelet 驱逐在内核 OOM 之前按节点水位主动止损

除了内核被动的 OOM Killer 强杀之外，Kubelet 内部还运行着一个主动防范灾难的守护者——**Eviction Manager（驱逐管理器）**。

```mermaid
%% 不变量：驱逐先于内核 OOM；硬驱逐不给宽限期，软驱逐保留优雅终止时间。
sequenceDiagram
    autonumber
    participant Node as 物理宿主机 (Node)
    participant Kubelet as Kubelet Eviction Manager
    participant BestEffort as BestEffort Pod
    participant Burstable as Burstable Pod (超限)
    participant Guaranteed as Guaranteed Pod

    Note over Node: 节点物理内存可用量跌破阈值 (memory.available < 500Mi)
    Kubelet->>Node: 1. 周期性轮询节点资源水位 (每 10s 一次)
    Note over Kubelet: 触发 Hard Eviction (硬驱逐条件达成)

    Kubelet->>BestEffort: 2. 第一顺位: 驱逐并删除 BestEffort Pod
    BestEffort-->>Kubelet: Pod 优雅终止 (Status: Evicted)

    Note over Kubelet: 检查节点内存是否回退到安全线以上？
    Note over Node: 内存依旧危险 (< 500Mi)

    Kubelet->>Burstable: 3. 第二顺位: 驱逐实际内存超出 requests 比例最大的 Burstable Pod
    Burstable-->>Kubelet: Pod 被驱逐 (Status: Evicted)

    Note over Node: 节点内存恢复至安全水位 (> 1Gi)
    Note over Guaranteed: 4. Guaranteed Pod 全程得到保护，不受任何驱逐影响!
```

> **图 7**：节点内存跌破硬阈值后，Kubelet 按 QoS 与超限比例依次驱逐，Guaranteed 最后受影响。

### 6.1 硬驱逐（Hard Eviction）与软驱逐（Soft Eviction）
Kubelet 支持配置保护阈值（如 `--eviction-hard=memory.available<500Mi,nodefs.available<10%`）：
- **硬驱逐（Hard Eviction）**：一旦触发，Kubelet 不给任何缓冲宽限期，直接将 Pod 的 `status.phase` 改为 `Failed`，并立即强制杀掉容器，防止宿主机陷入死机；
- **软驱逐（Soft Eviction）**：允许配置宽限观察期（如持续 90 秒低于阈值才触发），并为应用保留正常的 `terminationGracePeriodSeconds` 优雅下线时间。

---

## 总结与重点回溯

回到开头的矛盾：CPU 利用率 30% 与 P99 尖刺并不冲突。利用率是周期平均值，节流看的是 100ms 预算；多线程在周期前段打满配额，后段就会被整体挂起。limits 不是“最多用多少”的软目标，而是每个周期必须重新充值的硬预算。

内存的路径完全不同：它不可压缩，先回收缓存，再 OOM 强杀；Kubelet 的驱逐则发生在节点水位跌破阈值时，比内核 OOM 更早、更可控。排障时先分清资源类型与记账周期，再谈 QoS 和 oom_score_adj，才不会把节流误判成内存泄漏。

```mermaid
%% 不变量：回顾图只收敛结论，不引入新机制
mindmap
  root((Kubernetes 资源模型与内核隔离))
    CPU 可压缩
      requests 对应 CFS 权重
      limits 对应周期配额
      多线程突发触发 Throttling
      在线服务慎配 limits
    Memory 不可压缩
      RSS 与 Page Cache
      触顶先同步回收
      回收失败触发 OOM Killer
    QoS 与护身符
      Guaranteed -997
      Burstable 按 requests 比例
      BestEffort 1000
    Kubelet 驱逐
      硬驱逐立即止损
      软驱逐保留宽限期
```

> **图 8**：资源模型与内核隔离的判据回顾。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| CPU 节流由 100ms 周期配额触发，不由平均利用率决定 | 配额在周期内耗尽；线程数少或请求稀疏时可能不触发 | §1 / §2 | 图 1、图 3 |
| requests 只提供争用权重，limits 才是硬上限 | 节点有空闲算力时 requests 不限制借用 | §2 | 图 2、表 1 |
| 内存触顶先回收 Page Cache，失败才 OOM | 匿名页占比高时回收无法释放足够内存 | §3 | 图 4 |
| QoS 由 requests 与 limits 的配置关系决定 | 运行期修改资源声明会改变 QoS | §4 | 图 5、表 2 |
| Guaranteed 固定 -997，Burstable 按承诺反比例打分 | -1000 留给系统核心进程，普通 Pod 不可达 | §5 | 图 6 |
| Kubelet 驱逐早于内核 OOM，按 QoS 与超限比例排序 | 节点水位阈值与驱逐策略需显式配置 | §6 | 图 7 |

> **表 3**：六条判据把“资源限制”拆成可压缩性、记账周期、QoS 与驱逐四层约束。

## 参考资料与权威规范

1. **Linux Kernel Documentation**: *CFS Bandwidth Control & Memory Resource Controller* (`Documentation/scheduler/sched-bwc.rst`, `cgroup-v2.rst`).
2. **Kubernetes Official Documentation**: *Configure Quality of Service for Pods & Node-pressure Eviction* (kubernetes.io/docs/tasks/configure-pod-container/quality-service-pod/).
3. **Kubernetes Source Code**: *Kubelet Eviction Manager and oom_score_adj calculation* (`k8s.io/kubernetes/pkg/kubelet/eviction/`, `k8s.io/kubernetes/pkg/kubelet/qos/`).
4. **Linux Manual Pages**: `oom-killer(2)`, `proc(5)` (/proc/[pid]/oom_score_adj).
5. **ACM Queue**: *CPU Throttling in Containerized Environments* (B. Gregg, 2021).
