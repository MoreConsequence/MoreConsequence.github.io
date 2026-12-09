---
title: "K8s 调度器如何用 filter 与 score 两轮筛选决定 Pod 落点"
description: "调度器不'选最优'，它只做两件事：先用 filter 把不合格的节点拒掉，再对剩下的打分——而且打分阶段可能根本不全量。以 Kubernetes v1.33 为版本边界复查 LeastAllocated/MostAllocated/BalancedAllocation，并用固定输入模型解释四个节点、三种策略为何会选出不同赢家。"
publishedAt: "2026-08-10"
updatedAt: "2026-08-17"
tags: ["Kubernetes", "调度", "kube-scheduler", "性能"]
draft: false
featured: false
series: "系统设计手记"
---

## 前言

> **核心命题卡**
> - **核心问题**：调度器凭什么把 Pod 放进某台节点，以及它给出的“最优”为何只是抽样范围内的相对最优？
> - **核心机制**：filter 按 requests 账一票否决硬约束，score 对可行节点按插件权重打分；大集群只抽样打分，同分节点用 reservoir sampling 抽签。
> - **适用边界**：机制与默认值以 Kubernetes v1.33 为版本边界；SchedulerConfiguration、发行版或版本变化后必须重新核对，且结论不对应真实用量或生产容量。
> - **关键证据**：v1.33 源码中的 NodeResourcesFit 公式与 `numFeasibleNodesToFind`，以及四节点 8C/16GiB 固定输入教学模型输出 `least:n1 most:n3 balanced:n4`。

**TL;DR：** 调度器不是"找最合适的节点"，而是两轮筛选：**filter 先砍掉不合格的（硬约束），score 再给剩下的按加权算分（软偏好）**。三个反直觉点：**filter 阶段只按 requests 记账，不看真实用量**（"requests 是调度账、limits 是运行时账"）；**score 阶段不是必须全量打分**——以 Kubernetes v1.33 源码公式为例，大集群按 `50 - n/125`（最低 5%）抽样；**同分节点之间用抽签（reservoir sampling）**，没有任何"就近"或稳定性保证。版本或 SchedulerConfiguration 改变后，这些默认值必须重新核对。


---

![Kubernetes 调度器核心两轮筛选：Filter 过滤硬约束 vs Score 评分软偏好算法拓扑](../../../public/images/k8s-scheduler-filter-scoring-resource-ledger.svg)

> **图 1**：两轮筛选：filter 先砍掉不合格节点，score 再给可行节点排偏好。

## §1 调度没有“最优”，只有抽样范围内的相对最优

几乎所有 K8s 入门文章都会把调度形容成"给 Pod 找一台合适的机器"。正确的心智模型是三步的：

```text
// 不变量：filter 只做否决，score 只做排序，两步都不读取容器真实用量
排队（PrioritySort）→ 找合格节点（filter）→ 给合格节点打分（score）→ 挑分数最高的（同分抽签）
```

关键在一个词：**合格（feasible）**。调度器根本不管"这台机器真实负载是多少"，它只知道"账面上还有多少 requests 可分配"。所以调度质量问题要分两层看：**能不能放得下（硬约束，filter）**和**放哪里更好（软偏好，score）**。前者错就是排不进去（`Insufficient cpu`），后者错只是选得不漂亮——且没人定义过什么叫"漂亮"。



![Kubernetes kube-scheduler 两阶段调度流水线：PreFilter -> Filter -> Score -> Reserve -> Bind](../../../public/images/k8s-scheduler-filtering-scoring-pipeline.svg)

> **图 2**：调度流水线是 PreFilter→Filter→Score→Reserve→Bind，任一阶段失败都会回到队列。

## §2 filter 用 requests 账一票否决硬约束

得分前先过 filter。以 Kubernetes v1.33 的默认插件配置为例，负责资源的 filter 是 `NodeResourcesFit`，规则简单到可以直接贴出核心公式：

```go
// fit.go — 每个资源维度的硬检查
// 不变量：只比较 allocatable - requested，容器真实用量不参与准入
if podRequest.MilliCPU > (nodeInfo.Allocatable.MilliCPU - nodeInfo.Requested.MilliCPU) {
    return Unschedulable // "Insufficient cpu"
}
if podRequest.Memory > (nodeInfo.Allocatable.Memory - nodeInfo.Requested.Memory) {
    // 不变量：任一资源维度越界即整节点出局，没有部分放行的余地
    return Unschedulable // "Insufficient memory"
}
```

两个细节值得注意：

1. **对比的是 allocatable 减去 already-requested，不是减去实际用量**。节点上跑的容器真实吃了 70% CPU，只要账面上只剩 100m 空闲，500m 的 pod 就进不去——这条账保护的是"承诺"不是"现实"。
2. **没写 requests 的容器会给默认值**：CPU 按 `DefaultMilliCPURequest = 100`（0.1 核）、内存按 `DefaultMemoryRequest = 200 × 1024 × 1024` 计——因为如果不计，调度器会无差别堆 pod，堆到 kubelet 端再靠 cgroup 打架。这是默认值替你买的"保险"。

filter 是多插件并行跑的（`parallelize.Until`），一个节点只要有一个 filter 说不，就出局，**不出局的节点才进入打分**。这个检查列表还包括 `NodePorts`（hostPort 冲突）、`VolumeBinding`（PVC 可否绑定）、`TaintToleration` 的硬版（required 污点必须有 toleration）——这些全是"一票否决"。

## §3 score 按插件权重打分，默认公式偏向均衡

分是**多把尺子加权**。下面是 Kubernetes v1.33 源码快照中的默认权重示例，不是所有发行版或自定义 SchedulerConfiguration 的合同：

| 插件 | 默认权重 | 它偏好的"好" |
| --- | --- | --- |
| TaintToleration | 3 | 容忍该节点污点的得高分 |
| PodTopologySpread | 2 | 同类 pod 尽量摊开 |
| InterPodAffinity | 2 | 亲和/反亲和软规则 |
| NodeAffinity | 2 | preferred 亲和 |
| NodeResourcesFit | 1 | 资源余量（默认 LeastAllocated） |
| NodeResourcesBalancedAllocation | 1 | CPU 与内存占用比例均衡 |
| ImageLocality | 1 | 节点上已有镜像 |

> **表 1**：插件权重表说明“好”的定义由插件与权重共同决定，默认权重不是唯一配置。

其中跟资源相关的是 `NodeResourcesFit`（默认 LeastAllocated：**越空越好**）和 BalancedAllocation（**CPU 和内存占用率别一边倒**）。公式在 `pkg/scheduler/framework/plugins/noderesources/` 下；本文另写了一个固定输入的 Python 教学模型，只复现这三条资源计分公式，不模拟完整 scheduler framework、插件权重合并或真实节点状态（四个 8C/16GiB 节点，新 Pod 请求 1C/2GiB）：

```go
// 不变量：三条公式都只依赖 capacity 与 requested，输入相同则输出确定
// least:       ((capacity-requested)*100)/capacity，CPU/内存加权平均
// most:        (requested*100)/capacity              （装箱策略）
// balanced:    (1 - |cpu占比-内存占比|/2) * 100      （均衡策略）
```

四个节点"已占用 requests / 容量"（核 / GiB）：

- `n1`：4核/4G —— CPU 吃一半，内存松
- `n2`：2核/12G —— CPU 松，内存被吃满
- `n3`：7核/6G —— CPU 接近满，内存中等
- `n4`：3核/8G —— 两项都中等

实测打分（Go 实现，本机运行）：

```text
# 不变量：同一份余量与同一份请求下，只改打分策略才可比较选点结果
node least   most    balanced  说明
n1   50      50      87         CPU 松、内存松 → least 爱它
n2   37      62      75         若塞得进，most 认为它"划算"
n3   25      75      75         装箱（最接近满）的最佳选择
n4   43      56      93         CPU/内存平衡得最好
```

三种策略选出的赢家分别是 **n1（least）/ n3（most）/ n4（balanced）**——同一个集群同一种负载，只改打分策略，Pod 掉到三台不同的机器上。**这不是"哪个对"，而是"你偏好哪种形态"**：

| 策略 | 它保证什么 | 代价 |
| --- | --- | --- |
| LeastAllocated（默认） | 负载摊得比较开 | 集群整体利用率低、碎片多 |
| MostAllocated（装箱） | 高利用率、节点少 | 单点过载风险、互相挤兑 |
| BalancedAllocation | CPU 与内存比例匀称 | 单一维度负载场景收益有限 |

> **表 2**：三种抽样策略在保证与代价之间取舍；同分抽签不提供稳定性。

`NodeResourcesFit` 默认 LeastAllocated，MostAllocated 需要 SchedulerConfiguration 显式配置（参考[资源装箱官方文档](https://kubernetes.io/docs/concepts/scheduling-eviction/resource-bin-packing/)）。成本敏感的集群才值得切。



![调度器乐观并发与冲突自愈：SchedulerCache 预扣、假设失败 (AssumePod) 与回滚](../../../public/images/scheduler-optimistic-cache-etcd-reconciliation.svg)

> **图 3**：乐观并发靠 SchedulerCache 预扣，Assume 失败要回滚，最终仍由 etcd 对齐。

## §4 大集群只抽样打分，同分节点靠抽签

**反直觉 1：score 阶段未必给所有可行节点打分。** Kubernetes v1.33 的 `schedule_one.go` 里的 `numFeasibleNodesToFind`：

```go
// 不变量：可行节点数 n 越大，抽样比例越低，下限 5%
// 节点总数 < 100：全打
// 否则：percentage = 50 - n/125，最低 5%
// 打分台数 = n * percentage / 100，且不低于 100 台
```

于是：200 台集群 → 约 49%（98 台，不足 100 补到 100）进打分；1000 台 → 42% 进；5000 台 → 10%（500 台）进。**剩下的可行节点连分数都没有。**"分数最高"其实只是"抽到的那些节点里的最高分"——cluster 越大，这个"最优"越名不副实。

**反直觉 2：同分靠 reservoir sampling。** 选完最高分组后，若有多个节点并列，用 reservoir：**每个同分节点按 1/k 概率替换当前选中者**。所以集群状态完全一样，连续两次调度同一个 pod，落点可能不同——**这是设计好的，不是随机 bug**。它让"最高分组"里每一台都有被选到的可能，避免永远押在同一台上（尤其当你有 3 台都想装的节点时）。

两个设计加在一起，调度链路其实是：

```text
// 不变量：reservoir 只在最高分组内抽签，不改变最高分本身
队列 → filter（只剩可行节点）→ score 只看抽样组 → reservoir 抽签选 host → 异步 bind
```

## §5 对照实验用来分别量 filter、score 与抽签

回到第四节那份 Python 教学模型：给定任意节点起点与新请求，三把尺子会给不同赢家，这就是集群形态的杠杆。它的输出是 `least:n1 most:n3 balanced:n4`；实操上你改的是 weights/strategy，而不是"调随机数"：

```bash
cd experiments
# 不变量：模型只复现三条资源计分公式，不模拟完整 scheduler framework
python3 k8s-scheduler-boundary/schedule_model.py

# 不变量：先核对当前集群实际权重，再解释调度结果
kubectl -n kube-system get cm kube-scheduler -o yaml   # 看当前权重
kubectl describe pod mypod                              # 看被拒原因
kubectl logs -n kube-system kube-scheduler-xxx --v=5     # 调度日志明细
```

改前问自己三问：

1. **是 filter 挡还是 score 输？** `describe` 里写 `Insufficient cpu` 是 filter；`FitError` 但没明细 → 看 `--v=5` 日志中的插件拒绝原因。
2. **想达成什么形态？** 论分布（least）、论装箱（most）、论匀称（balanced）。默认 least。
3. **同分抽签你介意吗？** 介意就加 `PodTopologySpread` 权重或 `nodeAffinity` 硬约束，把"唯一峰值"变成明确偏好，而不是赌随机。

## §6 filter 决定能不能调，score 决定偏好

调度器把"一人一台"改成"两轮筛选 + 加权偏好"后，行为就可预测了：**filter 决定能不能调，score 决定调在哪**。摸清三件事就够用：

1. **filter 只认 requests**，别拿真实负载指责调度器；
2. **默认 least，大集群打分不同量**，别指望"最高分"是全局最优；
3. **抽签是特性不是 bug**，要确定性就上偏好约束，别赌随机。

下一步（2 分钟）：`kubectl describe pod` 找出你排不进去的 pod，看是哪个 filter 报的 `Insufficient`；如果卡在资源上，重点看那台节点的 requests 账是不是被占满。

## 总结与重点回溯

回到开头：调度器做的不是“找最合适的节点”，而是在可行集合里按插件偏好挑一个。filter 用 requests 账一票否决硬约束，score 给剩下的节点加权，大集群再抽样以控制开销，同分则抽签。理解这三层，才能解释为什么同一个 Pod 在不同时间会落到不同节点，以及为什么“最优”只是抽样范围内的相对最优。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 调度只有相对最优 | 可行集合由 filter 决定，score 只在其中排序 | §1 / §6 | 图 1 |
| filter 只按 requests 记账 | 不看节点真实用量 | §2 | 图 2 |
| 大集群只抽样打分 | 抽样比例随节点数下降，最低约 5% | §4 | 正文 |
| 同分节点用抽签决定 | 没有就近或稳定性保证 | §4 | 表 2 |
| 版本与 SchedulerConfiguration 会改变默认值 | 结论以 v1.33 为边界 | §3 / §6 | 表 1 |

> **表 3**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

1. Scheduler Configuration（默认插件与权重）—— https://kubernetes.io/docs/reference/scheduling/config/
2. Kubernetes v1.33 kube-scheduler 源码（filter/score 插件，含 `numFeasibleNodesToFind`、reservoir）—— https://github.com/kubernetes/kubernetes/tree/release-1.33/pkg/scheduler/
3. Resource Bin Packing（MostAllocated 官方文档）—— https://kubernetes.io/docs/concepts/scheduling-eviction/resource-bin-packing/

实验入口：`experiments/k8s-scheduler-boundary/schedule_model.py`；固定输入、环境和原始输出：`evidence/k8s-scheduler-resource-ledger/2026-08-17-local/`。模型只证明教学公式和 v1.33 取样算术，不证明目标集群的调度结果、插件权重或生产容量。

> 延伸：调度是控制面 watch 循环的一环（[控制器与 watch 的增量账](/writing/k8s-controller-watch-etcd)）；调度结果落到节点后怎么优雅退（[Kubernetes 优雅终止](/writing/kubernetes-graceful-termination)）。
