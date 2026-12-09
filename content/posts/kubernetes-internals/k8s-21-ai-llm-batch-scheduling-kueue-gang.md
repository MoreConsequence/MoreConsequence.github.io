---
title: "大模型训练批量调度、Kueue 与 Gang Scheduling 公平借还"
description: "深度拆解 2025/2026 云原生 AI 与大模型训练集群最核心的批调度架构。传统 Kubernetes 默认调度器是‘单 Pod 独立逐个决策’的，在大规模分布式训练（PyTorch DDP/FSDP、Megatron-LM、Ray）场景下，极易引发致命的‘哲学家就餐式’抢卡死锁（Deadlock）。深度剖析 CNCF 顶级项目 Kueue：作业级配额管理（Job-level Quotas）、全有或全无调度（Gang Scheduling / All-or-Nothing）、层级队列（LocalQueue 与 ClusterQueue）与队列群组（Cohort）动态借用归还机制；逆向分析抢占优先级与容灾撤销状态机，彻底释放万卡算力吞吐。"
publishedAt: "2026-07-02"
updatedAt: '2026-12-06'
tags: ["Kubernetes", "面试题", "Kueue", "AI训练", "GangScheduling", "批调度", "系统设计"]
category: "系统架构设计与资深实战"
draft: false
featured: false
series: "Kubernetes 架构内核与生产实战"
---

## 前言

两个团队各提交 512 卡训练作业，集群只有 800 卡。kube-scheduler 逐个 Pod 贪心绑定，两个作业各拿到 400 卡，谁都不肯让，NCCL 通信环闭合不了，一千多张卡空转一整夜。

根因不是调度器慢，而是它的决策粒度是单 Pod，而分布式训练的可用性是 0 或 1：少一个 Rank，整个作业都跑不出一步梯度。Kueue 不改 kube-scheduler，而是在它上面用 Workload 做作业级准入，凑齐全量才解开 SchedulingGates。本文沿死锁成因、门控机制、Cohort 借还与拓扑约束四条线划边界。

> **核心命题卡**
> - **核心问题**：kube-scheduler 以单 Pod 独立贪心决策，无法满足分布式训练对资源“全有或全无”的离散需求，多个作业各自抢到部分 GPU 后会长久卡在 `init_process_group` 握手阶段，形成持卡互不相让的死锁空转。
> - **核心机制**：Kueue 在 kube-scheduler 之上以 Workload 为粒度做作业级准入；先用原生 SchedulingGates 挂起全部 Pod，待 ClusterQueue 与 Cohort 配额凑齐全量后原子解开，再由 kube-scheduler 完成物理绑定；Cohort 负责闲时借用与忙时抢占回收。
> - **适用边界**：仅对能准确声明 Pod 总数的批式训练作业（PyTorchJob、RayCluster 等）成立；有 SLA 的在线推理必须隔离到独立队列，不与可抢占的 Batch 作业混排。
> - **关键证据**：Kubernetes KEP-3521 定义的 Pod Scheduling Readiness 与 SchedulingGates；Kueue `ClusterQueue` 中的 `nominalQuota`、`borrowingLimit` 与 `preemption` 字段；NCCL 通信环要求全部 Rank 到齐才能闭合。

**TL;DR：** 标准 Kubernetes 调度器（kube-scheduler）从第一天起就是为了**微服务无状态应用**设计的——其核心假设是“每个 Pod 都是独立的，先来先调度，能起几个算几个”。然而，在进入 2024~2026 年大模型百亿/千亿参数分布式训练时代后，这一假设引发了灾难性的**调度死锁（Deadlock）**：分布式训练作业（如 64 个 Worker、共需 512 张 GPU 卡）必须**全部同时就位**才能建立 NCCL AllReduce 通信环；如果作业 A 抢到了 300 张卡，作业 B 抢到了 250 张卡，两者各执一半且互不相让，集群便彻底陷入“零产出、空烧钱”的资源冻结状态。为了终结这一乱象，Kubernetes 官方联合 CNCF 推出了新一代批调度中枢——**Kueue（k8s.io/kueue）**。Kueue 在不侵入替换底层 kube-scheduler 的前提下，从更上层的**作业控制平面（Job-level Orchestration）** 引入了 **Gang Scheduling（全有或全无调度）**、**层级队列（LocalQueue / ClusterQueue）** 与 **Cohort 跨团队算力借用/抢占（Borrowing & Preemption）状态机**，成为现代万卡 AI 智算中心最核心的算力中枢。

---

## §1 单 Pod 贪心调度在多作业争卡时必然互锁

```text
# 不变量：三个问题分别指向决策粒度、作业原子性与跨队列借还。
核心架构挑战：
  "我们在千卡 H100 集群上同时运行算法团队的多个分布式大模型预训练作业（如 PyTorchJob 和 Ray 集群）。
   上周五晚上两个团队同时提交了 512 卡训练作业，结果到了周六早晨一看：
   两个作业一个都没跑起来，各自卡死在 init_process_group 握手阶段，1000 多张卡空转烧了整整一晚上！
   请问：
   1. 原生 Kubernetes 为什么会在这种批处理场景下发生经典的‘哲学家就餐式死锁’？
   2. 业界有 Volcano、YuniKorn 和官方推进的 Kueue，为什么现代大厂越来越倾向于在 kube-scheduler 之上外挂 Kueue 架构？
   3. 深入拆解 Kueue 的核心调度机制：它是如何实现全有或全无（Gang Scheduling）的？队列群组（Cohort）是如何实现跨部门算力‘闲时借用、忙时归还/抢占’的？"
```

### 1.1 初级候选人的典型翻车点

初中级候选人往往停留在“增加资源配额（ResourceQuota）”或“手工排期”的浅层经验：
- **方案一（以为设 ResourceQuota 就能防死锁）**：“在每个团队的 Namespace 上配置 `ResourceQuota: 512 GPUs`，卡住总量。”
  - **翻车点**：完全不懂 ResourceQuota 的物理执行逻辑。ResourceQuota 是静态累加硬拦截；如果团队 A 提交了 400 卡作业，团队 B 提交了 400 卡作业，集群总共有 512 卡，两个作业的 Pod 都能通过 API Server 校验成功创建。接下来 kube-scheduler 开始逐个节点调度，最终导致两个作业分别有部分 Pod 调度成功绑卡、另一部分 Pod 处于 Pending——**死锁依旧 100% 发生！**
- **方案二（推倒原生调度器换 Volcano）**：“原生调度器不行，必须全盘废弃 kube-scheduler，换成第三方专用的 Volcano 或 YuniKorn 替换调度器。”
  - **翻车点**：这种侵入式替换带来了极大的架构迁移风险。替换调度器会导致原生生态（如 Karpenter 自动扩容、Cluster Autoscaler、Topology Manager 亲和性插件、DRA 动态资源分配）全部失效或严重割裂，版本升级困难重重。

### 1.2 资深工程师的破局切入点

资深平台架构师在被问及该场景时，必须能够清晰解构**作业级编排与单 Pod 绑定的分层模型**，推导 Kueue 的优雅解耦范式：

```mermaid
%% 不变量：单个作业要么拿到全量配额，要么一个 Pod 都不放行。
flowchart LR
    subgraph Problem["分布式训练死锁困境 (Deadlock)"]
        direction TB
        Job1["作业 A (需 512 卡)"] -->|"占 400 卡"| Cluster["集群总量: 800 卡"]
        Job2["作业 B (需 512 卡)"] -->|"占 400 卡"| Cluster
        Cluster --> Result["NCCL 环路无法闭合<br/>双双死锁挂起!"]
    end

    subgraph Solution["Kueue 批调度声明式防线"]
        direction TB
        KueueQueue["Kueue 作业级门控 (Workload Gating)"]
        GangCheck["Gang 校验: 512 卡全量齐套才放行"]
        Scheduler["kube-scheduler: 原子绑定已就位 Pod"]
        KueueQueue --> GangCheck --> Scheduler
    end

    Problem ==>|"架构解法"| Solution
```

> **图 1**：两个 512 卡作业各抢到 400 卡，NCCL 环闭合不了，Kueue 在作业维度做全量门控。

---

## §2 分布式训练的可用性只有 0 和 1

在大模型分布式训练中（如基于 NVIDIA Megatron-LM 或 DeepSeek-V3），进程之间并非各自独立处理业务，而是通过 **NCCL（NVIDIA Collective Communications Library）** 组织成跨节点的物理通信环路（Ring AllReduce / Tree AllReduce）。

```mermaid
%% 不变量：通信环要求全部 Rank 到齐；任一个 Pending 都会让整组卡在握手阶段。
sequenceDiagram
    autonumber
    participant Worker0 as Node 1: Worker 0 (GPU 0..7)
    participant Worker1 as Node 2: Worker 1 (GPU 0..7)
    participant WorkerN as Node N: Worker N (GPU 0..7 - Pending!)

    Note over Worker0,Worker1: 启动阶段：调用 torch.distributed.init_process_group()
    Worker0->>Worker1: 建立 Socket 连接，交换通信 Rank
    Worker1->>WorkerN: 尝试连接 Worker N (但 Worker N 还卡在 Pending 没卡起不来！)
    Note over Worker0,Worker1: 遭遇 TCP 超时 (默认 1800 秒)，超时后全量进程崩溃报 RuntimeError！
    Note over Worker0,Worker1: Kubelet 检测到退出码 1，重新拉起，陷入无限重启与死锁空耗！
```

> **图 2**：任一 Rank 未就位，其余 Worker 在 init_process_group 处等到超时并崩溃重启。

**物理铁律**：对于分布式训练作业，**可用性是离散布尔值（0 或 1）**。拿到 99% 的资源等于 0，少跑一个 Pod，整个千卡作业都无法产生任何梯度迭代！因此，必须在**作业（Job / Workload）维度**实现原子准入控制——即 **Gang Scheduling（成组调度）**。

---

## §3 Kueue 用 SchedulingGates 把准入与绑定拆开

与直接替换 `kube-scheduler` 的传统批调度器不同，**Kueue（k8s.io/kueue）** 的设计哲学是**“正交解耦（Orthogonal & Non-Intrusive）”**：
- **上层 Kueue 负责“何时放行作业（When to admit a Job）”**；
- **底层 kube-scheduler 负责“把具体 Pod 放置在哪台宿主机（Where to bind a Pod）”**。

```mermaid
%% 不变量：Kueue 不修改 kube-scheduler；门控解除前调度器完全忽略该 Pod。
flowchart LR
    subgraph UserSpace["算法作业提交"]
        direction TB
        PyTorchJob["PyTorchJob / RayCluster"]
    end

    subgraph KueueControlPlane["Kueue 批调度中枢 (CRDs)"]
        direction TB
        WorkloadCRD["Workload 统一抽象"]
        LocalQueue["LocalQueue (团队队列)"]
        ClusterQueue["ClusterQueue (算力池)"]
        Cohort["Cohort (配额借还)"]
        WorkloadCRD --> LocalQueue --> ClusterQueue --> Cohort
    end

    subgraph NativeKube["原生 Kubernetes 体系"]
        direction TB
        GateWait["SchedulingGate 门控拦截"]
        KubeSched["kube-scheduler 调度器"]
        PhysicalNodes["GPU 节点池 (H100/A100)"]
        GateWait --> KubeSched --> PhysicalNodes
    end

    UserSpace --> WorkloadCRD
    ClusterQueue -.->|"满足 Gang 准入移除 Gate"| GateWait
```

> **图 3**：Kueue 管何时放行，kube-scheduler 管绑到哪台机器，两者通过 SchedulingGate 衔接。

### 3.1 核心原语：SchedulingGates 巧妙化解抢跑

Kueue 之所以能够不修改 kube-scheduler 源码就实现防死锁，核心在于利用了 Kubernetes 原生特性——**SchedulingGates（调度门控）**。
1. 当研发提交一个 `PyTorchJob` 时，Kueue 的 Webhook 会在所有的 Pod Spec 中注入一个门控：
   ```yaml
   spec:
     # 不变量：门控未解开前，kube-scheduler 不会为该 Pod 寻找节点或抢占任何资源
     schedulingGates:
     - name: kueue.x-k8s.io/admission
   ```
2. 原生的 `kube-scheduler` 看到这个 Pod 带有未解开的 SchedulingGate，会**完全忽略该 Pod，根本不会尝试为其寻找节点或抢占资源**；
3. Kueue 内部的控制器开始在 `ClusterQueue` 中排队计算：只有当集群中有足够的空闲配额满足整个作业全部 512 张卡时，Kueue 才会发出原子指令，批量解开该作业所有 Pod 的门控；
4. `kube-scheduler` 瞬间接管这批完全就绪的 Pod，并在几秒钟内完成物理节点的绑定！

---

## §4 Cohort 让闲时借用与忙时回收同时成立

在真实企业中，最昂贵的莫过于算力闲置。比如：自动驾驶部门分配了 400 张卡，大语言模型部门分配了 600 张卡。周日白天自动驾驶部门没有任何训练任务，这 400 张卡能否借给大模型部门跑紧急任务？周一自动驾驶团队上班提交任务时，又如何平滑收回？

Kueue 引入了 **Cohort（队列群组）** 模型，定义了严密的**算力借用与抢占（Borrowing & Preemption）状态机**：

```mermaid
%% 不变量：抢占只针对可驱逐的低优先级 Workload，且必须先完成 Checkpoint 再释放配额。
stateDiagram-v2
    [*] --> Idle: 部门 A (自动驾驶) 暂无作业，400卡空闲
    Idle --> Borrowed: 部门 B (LLM) 提交 800卡超额作业，借用部门 A 闲置算力

    state Borrowed {
        [*] --> RunningShared: 部门 B 跨配额全速训练中 (借用 200卡)
    }

    Borrowed --> Reclaiming: 周一早晨，部门 A 提交 400卡任务！

    state Reclaiming {
        DetectDeficit: Kueue 探测到部门 A 处于配额亏损 (Deficit) 状态
        SelectVictim: 在部门 B 中挑选超额借用的低优先级 Workload 作为受害者
        EvictWorkload: 调用 Eviction API 优雅中断受害者作业并保存 Checkpoint
    }

    Reclaiming --> Restored: 借用算力全额收回，部门 A 任务秒级入场
    Restored --> [*]
```

> **图 4**：配额空闲时可被借用，所有者出现赤字时触发驱逐，Checkpoint 落盘后归还算力。

### 4.1 借用机制（Borrowing）的数学表达

在 `ClusterQueue` 配置中，可以定义基础名义配额（`nominalQuota`）与借用上限（`borrowingLimit`）：

$$\text{Max Capacity} = \text{nominalQuota} + \text{borrowingLimit}$$

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: llm-team-cq
spec:
  # 不变量：借用只在同一 Cohort 内生效，Cohort 之外的配额既不可见也不可借
  cohort: ai-super-cohort # 加入统一的算力联邦
  resourceGroups:
  - coveredResources: ["nvidia.com/gpu"]
    flavors:
    - name: "h100-flavor"
      resources:
      - name: "nvidia.com/gpu"
        # 不变量：实际可用上限 = nominalQuota + borrowingLimit，超出后占用部分记为借用态
        nominalQuota: 600       # 基础保底卡数
        borrowingLimit: 400     # 允许最多向兄弟部门借 400 卡
  preemption:
    # 不变量：抢占只在配额所有者出现亏损时触发，且受害者必须是允许被驱逐的低优先级 Workload
    reclaimWithinCohort: Any    # 当本部门缺卡时，允许从 Cohort 中回收算力
    withinClusterQueue: LowerPriority # 允许本队列内高优先级抢占低优先级
```

---

## §5 拓扑感知与断点续训补上准入之后的约束

在 2025 年的生产实践中，Kueue 不仅管“数量”，更进一步与 **Topology-Aware Scheduling（拓扑感知调度）** 和 **DRA（动态资源分配）** 深度融合：
1. **多层机架拓扑绑定（Multi-Rack Topology）**：大模型训练不仅要 512 张卡，更要求这 512 张卡必须收敛在**同一个 NVLink 交换机（NVLink Switch）域或同一组 Spine 交换机下**，否则跨机房网络延迟会拖垮全局速度。Kueue 能够感知拓扑结构，直接在 Workload 准入阶段确保整机分配；
2. **容灾断点续训（Checkpoint-Aware Eviction）**：当发生借用抢占（Preemption）时，Kueue 会向受害者容器发送 `SIGTERM`，并预留充足的 `terminationGracePeriodSeconds: 180`，确保受侵害的 PyTorch 任务将最新的权重权重写入分布式存储，实现 100% 无损断点续训。

---

## §6 选型先看作业声明精度与在线推理隔离

### 6.1 现场 2 分钟极速电梯演讲

> “面试官，大模型分布式训练场景下发生‘哲学家就餐式死锁’，本质是因为**Kubernetes 原生调度器基于单 Pod 独立贪心决策，无法满足分布式训练对资源‘全有或全无（All-or-Nothing）’的硬性离散要求**。
>
> 在千卡集群的生产治理中，我们坚决反对推倒原生调度器的重型方案，而是采用 CNCF 官方推崇的新一代批调度中枢 **Kueue** 构建两层解耦架构：
> 1. **在调度准入层引入 Gang Scheduling**：利用原生 `SchedulingGates` 将所有 Pod 挂起，由 Kueue 在上层统一管理作业级生命周期。只有当全量 512 张 GPU 物理配额全部满足时，才原子化解开门控放行给 `kube-scheduler`，从数学上 100% 根除局部死锁；
> 2. **在团队资源层构建 Cohort 弹性借还体系**：通过将多部门的 `ClusterQueue` 编入同一个 Cohort，在业务低谷期自动允许兄弟团队借用闲置算力，将集群整体 GPU 利用率拉升至 85% 以上；
> 3. **在抢占收回层配套无损降级**：当原属部门提交任务时，触发确定性抢占状态机，精准剔除借用配额的低优先级任务，并预留 3 分钟优雅停机窗口让训练框架完成 Checkpoint 刷盘，实现企业级算力利用率与研发体验的完美共赢。”

### 6.2 生产级架构关键避坑守则

1. **绝对禁止作业中不同 Pod 填错数量申明**：Gang 调度依赖 Workload 准确声明预期 Pod 数量。如果在 PyTorchJob 中期望 64 个节点，但配置失误写成了 65，Kueue 会永远等待第 65 个节点而导致整个作业无限期挂起（Hang）；
2. **严防抢占抖动（Preemption Churn）**：配置借用策略时，必须配置 `reclaimWithinCohort` 的冷却防抖窗口（Cooldown），避免两个作业在临界点反复互相杀死对方的 Pod，造成网络流量暴增与算力归零；
3. **区分训练任务与推理任务的队列隔离**：推理服务（Serving）具有严格的 SLA 与实时性，必须绑定在专有独立队列，严禁与支持抢占的 Batch 训练任务混排在同一个无优先级的 Cohort 中；
4. **底层与 DRA 动态资源协同**：在启用 Kubernetes 1.31+ 的 DRA（动态资源分配）场景下，确保 Kueue 的版本升级至 v0.8+，使其原生理解 ResourceClaimTemplate，避免由于底层驱动资源未申报导致上层队列虚假放行。

## 总结与重点回溯

回到开头的问题：为什么两个作业会把集群锁死？因为 kube-scheduler 的决策单位是 Pod，它只保证每个 Pod 有地方放，不保证一个作业能凑齐。两个作业各拿一部分卡，NCCL 环永远闭合不了，资源既被占住又不产出。

Kueue 的做法是把决策粒度抬到 Workload：先用 SchedulingGates 把 Pod 挂起，调度器完全忽略它们；等 ClusterQueue 与 Cohort 凑齐全量配额，再原子解开，交给 kube-scheduler 绑定。Cohort 负责让闲置配额可借、所有者出现赤字时再收回。边界也很明确：作业必须准确声明 Pod 总数，在线推理要与可抢占的 Batch 队列隔离。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 单 Pod 贪心调度无法保证作业凑齐 | 多作业并发争抢同一资源池 | §1 | 图 1 |
| 分布式训练可用性是 0 或 1 | 任一 Rank 缺失则通信环无法闭合 | §2 | 图 2 |
| SchedulingGates 让调度器忽略未准入 Pod | 门控名由 Kueue 注入并负责解除 | §3 | 图 3 |
| Kueue 与 kube-scheduler 正交解耦 | 不替换调度器，保留原生生态 | §3 | 图 3 |
| Cohort 支持闲时借用与忙时回收 | 借用上限与抢占策略需显式配置 | §4 | 图 4 |
| 抢占前必须留出 Checkpoint 窗口 | 依赖 terminationGracePeriodSeconds 与存储 | §5 | 图 4 |
| 在线推理必须与 Batch 队列隔离 | 有 SLA 的负载不能被抢占 | §6 | 图 4 |

> **表 1**：七条判据把批调度拆成决策粒度、原子准入、配额借还与抢占安全四层。

## 参考资料与权威规范

1. Kubernetes SIG-Scheduling. *Kueue: Kubernetes-native Job Queueing Controller Documentation*. k8s.io/kueue.
2. Kubernetes Enhancement Proposal. *KEP-3521: Pod Scheduling Readiness and Scheduling Gates*.
3. NVIDIA Corporation. *PyTorch Distributed Training & NCCL Architecture Reference*.
4. CNCF Batch Working Group. *Cloud Native Batch & Distributed AI Scheduling Whitepaper*.
5. Kuadrant & Kueue Authors. *Multi-Cluster Quota and Resource Borrowing in Modern AI Clusters*.
