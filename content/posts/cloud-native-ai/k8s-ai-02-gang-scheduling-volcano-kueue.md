---
title: "Volcano 与 Kueue 的 Gang 调度、PodGroup 状态机与分布式训练防死锁实践"
description: "云原生 AI 算力与大规模大模型调度架构第 2 篇：深入分析原生 kube-scheduler 在大模型分布式训练场景下的 All-or-Nothing 资源死锁缺陷，拆解 Volcano PodGroup 状态机与 DRF 主资源公平算法，对比云原生原生队列组件 Kueue 的 ClusterQueue、Cohort 借用配额与挂起抢占机制。"
publishedAt: "2026-11-18"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "调度器"
  - "Volcano"
  - "Kueue"
  - "Gang调度"
  - "分布式训练"
  - "AI算力"
series: "云原生 AI 与 K8s 大模型调度内核"
featured: false
draft: false
---

**TL;DR：** 默认 `kube-scheduler` 以单个 Pod 为原子单位调度，而分布式训练要求全部 Pod 同时就位才能初始化 NCCL 通信环。并发提交时，单 Pod 调度极易让两个作业各占部分算力、永久互锁。本文拆解 Volcano 的 PodGroup 状态机与 DRF 公平算法，以及 Kueue 的 ClusterQueue、Cohort 借用配额与挂起抢占，给出两代 Gang 调度引擎的选型边界。

## 前言

微服务里一个 Pod 起不来，最多损失一份副本；分布式训练里一个 Worker 起不来，其余已经握手的 GPU 会在空转中耗尽显存与电力，最终集体抛错退出。

原生 `kube-scheduler` 逐 Pod 打分绑定，无法表达「整组一起上」的约束，于是并发作业互相占住半截资源形成死锁。Volcano 与 Kueue 代表了两种解法：替换调度内核，或在标准调度器之上做准入排队。

> **核心命题卡**
> - **核心问题**：如何在 Kubernetes 中表达并保证「All-or-Nothing」的整组调度，避免多个作业互相占住资源形成死锁？
> - **核心判断**：Volcano 把 Gang 约束下沉到调度内核，用 PodGroup + Session 原子绑定；Kueue 把准入与放置分离，用 Workload 挂起 + 配额借用复用标准调度器。代价分别是对调度器的侵入性，与对原生拓扑能力的依赖。
> - **适用边界**：面向多节点分布式训练与批处理；单 Pod 无状态服务无需 Gang 语义。
> - **跳读索引**：单 Pod 死锁成因 → §1；Volcano 内核 → §2；Kueue 内核 → §3；选型矩阵 → §4；生产清单 → §5；总结反查 → §末。

---

## §1 单 Pod 调度为何在分布式训练中必然诱发资源死锁

Kubernetes 原生调度器的设计初衷是服务于长期运行的无状态微服务（Microservices）。在微服务世界中，ReplicaSet 里的 Pod 是互相独立、随时可替代的“牲畜”（Cattle）。

```mermaid
flowchart LR
    subgraph DeadlockScenario["分布式训练死锁困境 (All-or-Nothing 破裂)"]
        J1["训练任务 A (需 8 张 GPU)"] -->|"已绑定 5 张 GPU"| R1["GPU 集群 (总量 8 张)"]
        J2["训练任务 B (需 4 张 GPU)"] -->|"已绑定 3 张 GPU"| R1
        R1 -.->|"无多余 GPU，A 等待 3 张"| J1
        R1 -.->|"无多余 GPU，B 等待 1 张"| J2
    end
```

> **图 1**：死锁的根因是单 Pod 调度缺少整组原子性，两个作业各占部分资源后都无法前进。

### 1.1 All-or-Nothing 断裂：碎片如何把两个作业锁死

分布式深度学习依赖集合通信库（如 NVIDIA NCCL）。无论采用数据并行（DP）、流水线并行（PP）还是张量并行（TP），所有参与节点在启动时必须握手完成通信拓扑构建：
$$\text{Status} = \text{Init}(\text{Rank}_0, \text{Rank}_1, \dots, \text{Rank}_{N-1})$$
如果在超时阈值（NCCL 默认通信握手超时约为 30 分钟，可通过 `NCCL_TIMEOUT` 调整）内有任意一个 Worker 处于 `Pending` 状态，其余已就位的 Worker 会在空转消耗巨额 GPU 显存与电力后全部抛出 `NCCL WARN: Call to connect returned Connection refused` 异常崩溃。

默认 `kube-scheduler` 逐个遍历 Pod 队列并进行 Predicate/Priority 决策：
1. 调度器看到任务 A 的 Pod 0~4 满足资源，直接执行 `Bind` 绑定到节点；
2. 随后调度器看到任务 B 的 Pod 0~2 满足资源，同样绑定到节点；
3. 此时集群 GPU 全部售罄。任务 A 的 Pod 5~7 与任务 B 的 Pod 3 均无法调度；
4. 两个任务同时空转，谁也不主动释放已占用的资源，形成**完全死锁**。

---

## §2 Volcano 把 Gang 约束下沉到调度内核，用 PodGroup 状态机保证原子绑定

作为 CNCF 毕业的首个专为高性能批处理而生的调度系统，**Volcano** 彻底打破了“单 Pod 调度”的边界，引入了**作业（Job）与 PodGroup** 概念。

```mermaid
flowchart LR
    subgraph VolcanoArchitecture["Volcano 调度引擎流水线"]
        PG["PodGroup CRD<br/>(minAvailable: 8)"] --> E["Enqueuing 阶段"]
        E --> O["OpenSession (快照当前集群资源)"]
        O --> Actions["调度 Actions 循环<br/>(enqueue -> allocate -> preempt -> backfill)"]
        Actions --> Plugins["插件管道<br/>(gang, drf, priority, binpack)"]
        Plugins --> B["CommitSession (批量原子绑定)"]
    end
```

> **图 2**：Volcano 把调度拆成 OpenSession 快照、Actions 循环与 CommitSession 批量绑定，原子性落在提交阶段。

### 2.1 PodGroup 的 minAvailable 把资源不足挡在绑定之前

Volcano 定义了 `scheduling.volcano.sh/v1beta1` 的 `PodGroup` 资源对象，用于表征一组具有强协同关系的 Pod：

```yaml
apiVersion: scheduling.volcano.sh/v1beta1
kind: PodGroup
metadata:
  name: llama3-70b-pretrain-pg
  namespace: ai-training
spec:
  # 不变量 1：minAvailable 是 Gang 的原子门槛，达不到则整组不绑定
  minAvailable: 8
  minResources:
    # 不变量 2：minResources 声明整组最小资源，避免只按 Pod 数量放行
    nvidia.com/gpu: "64"
    cpu: "256"
    memory: "1024Gi"
  queue: high-priority-training
```

PodGroup 的状态机流转实现了严格的数学闭环：

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Pending: 创建并加入队列
    Pending --> Inqueue: 满足队列最小容量
    Inqueue --> Running: 集群资源充足<br/>(Ready Pods >= minAvailable)
    Inqueue --> Inqueue: 资源不足暂不绑定 (无资源占用)
    Running --> Completed: 全部 Pod 执行结束
    Running --> Failed: 任意关键 Pod 异常退出
```

> **图 3**：PodGroup 状态机用 minAvailable 把「资源不足」挡在绑定之前，Pending 阶段不占用任何节点。

- **Pending / Inqueue**：当集群可用 GPU 小于 `minAvailable` 时，Volcano 的 `gang` 插件会在内存中直接拒绝进入分配状态，**不会对任何一个 Pod 执行 Kubelet 绑定**；
- **原子提交（Atomic Commit）**：只有当调度器在一个调度周期（Session）内确认整组 8 个 Pod 均能找到合法的安置节点时，才统一调用 API Server 批量写入节点的 `binding`，彻底粉碎死锁条件。

### 2.2 DRF 用主导资源份额修正异构资源的公平性

在传统单一资源调度中，最大最小公平（Max-Min Fairness）行之有效。但在 AI 集群中，不同作业的资源配比极度异构（例如：数据预处理作业极度消耗 CPU/内存，模型训练作业极度消耗 GPU）。

Volcano 内置了经典的 **DRF 插件**，其核心逻辑如下：
1. 计算每个租户/作业对其主导资源（Dominant Resource）的占有比例：
   $$s_i = \max_{r \in R} \left( \frac{U_{i,r}}{C_r} \right)$$
   其中 $U_{i,r}$ 为第 $i$ 个作业分配的资源 $r$ 数量，$C_r$ 为集群资源 $r$ 的总容量；
2. 调度器优先满足**主导资源份额（Dominant Share）最小**的作业，从而保证多维度资源异构环境下的数学级公平性，杜绝算力垄断。

---

## §3 Kueue 把准入与放置分离，在标准调度器之上复用配额与借用

虽然 Volcano 功能强大，但它必须替换或重度定制 Kubernetes 的核心调度器，维护成本高且难以与公有云托管集群（如 EKS、GKE、ACK）的标准调度插件生态完全相融。

为此，Kubernetes SIG-Scheduling 推出了全新的上层排队协调器——**Kueue**。

```mermaid
flowchart LR
    subgraph KueueModel["Kueue 声明式资源模型"]
        Job["Job / PyTorchJob"] --> LQ["LocalQueue (命名空间作用域)"]
        LQ --> CQ["ClusterQueue (集群作用域配额)"]
        CQ --> Cohort["Cohort (多租户共享资源池)"]
        Cohort -->|"借用闲置配额 (Borrowing)"| StandardSched["标准 kube-scheduler / DRA"]
    end
```

> **图 4**：Kueue 把准入与放置分离，LocalQueue → ClusterQueue → Cohort 逐层表达配额与借用关系。

### 3.1 suspend 让准入前移，未就绪的作业不产生任何 Pod

Kueue 的设计理念是**关注点分离（Separation of Concerns）**：
- **Kueue 负责“何时准入（When to admit）”**：管理作业的优先级、排队、抢占与配额校验；
- **kube-scheduler 负责“放置何处（Where to place）”**：原生的拓扑感知、节点亲和性打分与容器设备绑定。

当用户提交一个批处理作业时，Kueue 的 Mutating Webhook 会先将其挂起（`suspend: true`）。此时该作业的所有 Pod 甚至**不会被实际创建出来**，API Server 负载为零。只有当 Kueue 计算出集群配额就绪后，才将作业解挂（`suspend: false`），由调度器立即执行就绪 Pod 的安置。

### 3.2 Cohort 借用需要 borrowing 与 lending 双向限额

Kueue 最受企业欢迎的核心特性是**多租户弹性借用（Cohort）**。在传统方案中，为团队 A 划分 100 张卡，为团队 B 划分 100 张卡，一旦团队 A 闲置，团队 B 即使排长队也无法使用。

而在 Kueue 中，多个 `ClusterQueue` 可以加入同一个 `Cohort`，支持精细化的配额借用：

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: algorithm-team-cq
spec:
  cohort: ai-engineering-cohort # 共享算力池名称
  resourceGroups:
    - coveredResources: ["nvidia.com/gpu"]
      flavors:
        - name: "h100-flavor"
          resources:
            - name: "nvidia.com/gpu"
              # 不变量 1：nominalQuota 是保底配额，borrowingLimit 决定可借上限
              nominalQuota: 32
              borrowingLimit: 64
              # 不变量 2：lendingLimit 限制借出量，防止他租户挤压本队 SLA
              lendingLimit: 16
```

### 3.3 超配额作业通过抢占归还借出的算力

当借用发生后，如果团队 A 突然提交了关键的高优先级任务，Kueue 会触发**按配额回收抢占（Preemption）**：
1. 识别出当前正运行在超出其 `nominalQuota` 配额的作业；
2. 发送优雅终止信号或挂起标记，将借出的算力快速归还，既实现了利用率最大化（压榨闲置资源），又确保了租户 SLA。

---

## §4 选型矩阵：侵入性与云兼容度决定 Volcano 与 Kueue 的边界

| 评估维度 | Volcano | Kueue |
| :--- | :--- | :--- |
| **接入模式** | **侵入式**：替换或并行运行整套定制 Scheduler | **非侵入式**：基于标准 Controller/Webhook，复用标准 Scheduler |
| **Gang 粒度** | **Pod 级强约束**：通过 PodGroup 控制到底层 Bind | **Workload 级准入**：在 Job 创建层面控制 `suspend` |
| **公有云兼容度**| 较低（在托管 K8s 服务中配置自定义调度器难度高）| **极高（开箱即用，原生支持各大公有云托管集群）** |
| **网络拓扑调度**| 支持内置的跨交换机与机架感知插件 | 依赖原生 `kube-scheduler` 的拓扑管理器插件 |
| **生态集成** | 自带 VolcanoJob，也可支持 MPI/PyTorchJob | **原生深度集成 Kubeflow、Ray、Batch/Job、KubeRay** |
| **选型建议** | **自建 IDC、深度定制的高性能超算与 HPC 裸金属集群** | **现代化云原生平台、混合多租户、公有云 AI 训练/推理中台** |

> **表 1**：两者的分野是侵入性：Volcano 替换调度内核，Kueue 在标准调度器之上做准入。

---

## §5 用 Kueue 把 PyTorchJob 整体作为单一 Workload 准入，从源头杜绝抢跑

以下为生产环境中利用 Kueue 对 Kubeflow `PyTorchJob` 进行 Gang 调度与弹性配额管理的完整定义：

```yaml
apiVersion: kubeflow.org/v1
kind: PyTorchJob
metadata:
  name: llama-3-8b-finetune
  namespace: ai-training
  labels:
    # 不变量 1：queue-name 把整个 Job 交给 Kueue 准入，而非逐 Pod 调度
    kueue.x-k8s.io/queue-name: algorithm-team-lq
spec:
  pytorchReplicaSpecs:
    Master:
      replicas: 1
      restartPolicy: OnFailure
      template:
        spec:
          containers:
            - name: pytorch
              image: registry.example.com/ai/torch-train:v2.4
              resources:
                limits:
                  nvidia.com/gpu: 8
    Worker:
      # 不变量 2：Replicas 总数决定 Workload 的最小配额，Kueue 按整组校验
      replicas: 3
      restartPolicy: OnFailure
      template:
        spec:
          containers:
            - name: pytorch
              image: registry.example.com/ai/torch-train:v2.4
              resources:
                limits:
                  nvidia.com/gpu: 8
```

Kueue 在准入该 `PyTorchJob` 时，会将其整体作为一个 Workload 校验配额。如果当前 `algorithm-team-lq` 对应的集群可用卡数不足 32 张，整个任务保持 `suspend: true` 状态，不会有任何一个 Worker 提前霸占 GPU，从根源上杜绝了训练任务死锁与算力浪费。

---

## 总结与重点回溯

Gang 调度的核心不是「调度得更快」，而是让资源分配具备原子性：要么整组就位，要么一个都不占。Volcano 用 PodGroup 状态机与 Session 原子绑定把这条约束锁进调度内核；Kueue 用 Workload 挂起把准入前移，在不替换调度器的前提下复用原生放置能力。

两条路线的取舍可以用一张判据表快速定位：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 分布式训练必须使用 Gang 调度 | 单 Pod 无状态服务无此约束 | §1 | 图 1 |
| PodGroup 的 minAvailable 表达原子性 | 需 Volcano 调度器接管绑定；设错门槛仍会死锁 | §2.1 | 图 2、图 3 |
| DRF 修正异构资源的公平性 | 仅当作业主导资源不同才有意义 | §2.2 | 公式 |
| Kueue 以 suspend 前移准入 | 依赖标准调度器；拓扑能力受原生插件限制 | §3.1 | 图 4 |
| Cohort 借用必须配 borrowing / lending 限额 | 无上限借用会挤压其他租户 SLA | §3.2 | — |
| 选型取决于侵入性与云兼容度 | 自建 HPC 选 Volcano，托管云多租户选 Kueue | §4 | 表 1 |

## 参考资料

- Cloud Native Computing Foundation: Volcano Architecture & Gang Scheduling: <https://volcano.sh/en/docs/>
- Kubernetes SIGs: Kueue Job Queueing Controller Specification: <https://kueue.sigs.k8s.io/>
- Kubernetes Coscheduling Plugins: <https://github.com/kubernetes-sigs/scheduler-plugins>
- 站内关联：[K8s 1.37：DRA 转正与 gang 调度的 Beta 入场券](/writing/k8s-137-dra-gang-scheduling)
