---
title: "高可用选主、协调循环幂等性与 Finalizer 级联安全清理"
description: "Kubernetes Operator 与 Controller-Runtime 内核第 5 篇：深度拆解生产级控制器必须直面的三大分布式系统核心难题：基于 coordination.k8s.io/Lease 的无锁分布式选主与租约续约状态机；Reconcile 协调循环的“基于状态（Level-Triggered）”幂等性收敛原则；以及 Finalizer 机制在处理外部物理资源（云盘、DNS、负载均衡）异步安全清理时的死锁防御与优雅注销。"
publishedAt: "2026-11-27"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "Operator"
  - "Leader Election"
  - "Finalizer"
  - "幂等性"
  - "状态机"
series: "Kubernetes Operator 与 Controller-Runtime 内核"
featured: false
draft: false
---

**TL;DR：** 让控制器“跑起来”只需要 CRUD；让 Operator 在节点宕机、网络抖动与频繁发布下“不坏数据、不漏资源、不脑裂”，则必须同时解决三件事：用 Lease 把唯一写权限约束在一个会过期的租约里；用面向终态的幂等协调替代过程式状态迁移；用 Finalizer 把外部资源清理纳入同一条可重试的删除链。

## 前言

单副本 Operator 在滚动升级时会留下空窗，多副本又可能同时写入同一个 CR，形成脑裂。Lease 选主解决的正是这个矛盾：把“谁可以写”收敛为一个带过期时间、可被原子接管的对象。

但选主只解决“谁来写”。真正决定 Operator 能否从任意中断点自愈的，是 Reconcile 的幂等收敛；而决定删除操作会不会泄漏云盘、DNS 与负载均衡的，是 Finalizer 的删除阻断链。三者共同构成零故障状态机的边界条件。

> **核心命题卡**
> - **核心问题**：多副本 Operator 如何在节点宕机、网络分区与删除请求交错时，保证同一时刻只有一个写者、任意中断后都能收敛、且外部资源不被泄漏？
> - **核心判断**：Lease 选主提供唯一的写权限租约；Level-Triggered 幂等协调把“重试”变成安全操作；Finalizer 把删除变成一条可失败、可重入、可观测的清理事务。
> - **适用边界**：适用于需要管理外部有状态资源的控制器；无外部副作用的纯声明式控制器不必引入 Finalizer 复杂度，单副本且可容忍中断的场景也无需选主。
> - **跳读索引**：Lease 选主与时间参数 → §1；幂等收敛守则 → §2；Finalizer 生命周期与死锁防御 → §3；判据总表 → 总结。

---

## §1 为什么 Lease 选主能把唯一写权限压缩进一个会过期的对象

在生产高可用集群中，Operator 通常不会以单副本（`replicas: 1`）裸奔，而是部署 2 到 3 个副本以应对节点滚动升级。然而，如果两个副本同时对同一个 `Reconcile` 事件进行消费和写入，就会产生脑裂与状态冲突。

现代 Kubernetes 已基本废弃早期基于 ConfigMap / Endpoint 的粗放选主，转而采用专门的 **`coordination.k8s.io/v1 Lease` 资源**。

```mermaid
flowchart TD
    subgraph LeaseContention["基于 Lease 的分布式无锁竞争状态机"]
        Pod1["Operator Pod 1<br/>(Leader 主节点)"]
        Pod2["Operator Pod 2<br/>(Standby 备用节点)"]
        LeaseObj[("etcd: coordination.k8s.io/Lease<br/>holderIdentity: pod-1<br/>leaseDurationSeconds: 15<br/>renewTime: 10:00:00")]

        Pod1 -->|"1. 周期性心跳续约 (RenewDeadline: 10s)"| LeaseObj
        Pod2 -->|"2. 周期性探测租约 (RetryPeriod: 2s)"| LeaseObj
        
        Pod1 -.->|"网络中断 / OOM 宕机"| Lost["停止发送续约请求"]
        Lost -->|"经过 15s (leaseDuration 过期)"| Expired["租约失效"]
        Pod2 ==>|"CAS 乐观锁原子接管: holderIdentity -> pod-2"| LeaseObj
        Pod2 -->|"成功升主，启动本地 Controller Workers"| Active["进入 Active 工作状态"]
    end
```

> **图 1**：Lease 把“谁是 Leader”建模为一个可过期、可 CAS 接管的对象，从而把多副本写冲突收敛为单点写权限问题。

### §1.1 为什么三个时间参数必须严格递增

在 Controller-Runtime 中配置选主时，必须深刻理解三个时间窗口的制约关系：

```go
// 不变量：RetryPeriod < RenewDeadline < LeaseDuration；任一关系被破坏都会放大抖动或脑裂窗口
mgr, err := ctrl.NewManager(cfg, ctrl.Options{
    LeaderElection:          true,
    LeaderElectionID:        "redis-operator-leader-lock",
    LeaseDuration:           ptr.To(15 * time.Second), // 租约绝对有效期
    RenewDeadline:           ptr.To(10 * time.Second), // Leader 刷新租约的超时上限
    RetryPeriod:             ptr.To(2 * time.Second),  // 候选者重试轮询间隔
})
```

| 参数 | controller-runtime 默认值 | 约束作用 | 失衡代价 |
| --- | --- | --- | --- |
| `LeaseDuration` | 15s | 租约绝对有效期，也是 Leader 宕机后的最大接管盲区 | 过大延长故障切换；过小放大网络抖动导致的误过期 |
| `RenewDeadline` | 10s | Leader 续约的超时上限，超时必须主动 Step Down | 接近 `LeaseDuration` 会触发 Flapping；过小对短暂抖动过敏 |
| `RetryPeriod` | 2s | 候选者轮询租约的间隔 | 过大延迟接管；过小增加 API Server 读压力 |

> **表 1**：三个时间参数共同定义续约、接管与重试的节奏，任何一项破坏递增关系都会把网络抖动放大成选主抖动。

数学不等式是这套状态机的硬约束：

$$\text{RetryPeriod} < \text{RenewDeadline} < \text{LeaseDuration}$$

如果 `RenewDeadline` 过于接近 `LeaseDuration`，一次轻微的网络时延抖动就会让候选者误判租约即将过期并提前接管，随后旧 Leader 又恢复心跳，形成主备反复切换（Flapping）。

---

## §2 为什么面向终态的幂等收敛能让 Reconcile 从任意中断点自愈

分布式系统中最昂贵的教训，莫过于试图把 `Reconcile` 写成过程式的“状态机迁移脚本”。

```mermaid
flowchart LR
    subgraph EdgeTriggered["错误思维：面向过程 (Edge-Triggered)"]
        A1["收到 Create 事件"] --> B1["执行创建 Pod 逻辑"]
        A2["收到 Update 事件"] --> B2["执行修改逻辑"]
        B1 -.->|"中间断网中断，重试再次进入"| Bug["重复创建或报 AlreadyExists 异常!"]
    end

    subgraph LevelTriggered["正确思维：面向终态 (Level-Triggered 幂等收敛)"]
        Req["收到 Reconcile(Request)"] --> ReadCurrent["1. 读取当前真实状态 (Current State)"]
        ReadCurrent --> CalcDesired["2. 计算业务期望状态 (Desired State)"]
        CalcDesired --> Diff{"3. Diff 状态对比"}
        Diff -- "无差异" --> Done["直接退出，无需操作"]
        Diff -- "有差异" --> Apply["4. 仅执行补齐差异的原子操作 (Create/Patch/Delete)"]
    end
```

> **图 2**：过程式脚本把“事件”当归宿，重试会重复执行副作用；面向终态则每次从真实状态重新计算差异，使重试天然安全。

### §2.1 幂等性设计的四条守则

1. **绝对不要假设前序操作已成功**：协调循环随时可能在任意一行代码后被 `OOMKilled` 或驱逐。当它再次苏醒并进入 `Reconcile` 时，必须能从半完成的残存状态中无缝自愈；
2. **读写分离与乐观并发控制（ResourceVersion）**：写操作始终可能撞上 `409 Conflict`。遇到冲突时，不应在本地循环自旋，而应直接将 `err` 抛给 WorkQueue，利用退避队列重新拉取最新全局快照；
3. **拥抱 Server-Side Apply（SSA）**：逐步替代全量 `client.Update()`。通过声明对象的字段管理权（Field Manager），实现只对特定字段进行原子 Patch，从协议层面杜绝不同控制器之间的字段覆盖打架；
4. **禁止在 Reconcile 内部维持无保护的内存状态**：所有的业务权威状态必须持久化在 K8s API 或外部数据库中。控制器内部的内存结构只能用作缓存，随时可以被清空重建。

---

## §3 为什么 Finalizer 能把外部资源清理纳入同一条可重试的删除链

在 Kubernetes 中，当用户执行 `kubectl delete rediscluster my-redis` 时，默认情况下 API Server 会直接从 etcd 中抹去该记录，其下属的子资源可能随之被垃圾回收（GC）。

然而，**如果该自定义资源在云厂商申请了昂贵的云硬盘（EBS/云盘）、在云负载均衡器创建了公网 VIP、或者在 DNS 服务商注册了解析记录**，直接删除元数据会让外部物理资源沦为永久游离的“孤儿资源”，持续产生账单扣费。

**Finalizer（终结器）** 是 Kubernetes 提供的资源删除阻断拦截器。它的核心机制不是“阻止删除”，而是“把删除拆成两个阶段”：先标记删除意图，等控制器确认外部清理完成后再真正移除对象。

```mermaid
flowchart TD
    DeleteCmd["用户发起: kubectl delete rediscluster my-redis"] --> APIServer["kube-apiserver"]
    APIServer --> CheckFinalizer{"metadata.finalizers 是否为空?"}
    
    CheckFinalizer -- "为空" --> InstantDelete["立即从 etcd 永久抹去对象"]
    CheckFinalizer -- "包含 finalizer 键" --> MarkDelete["打上 metadata.deletionTimestamp<br/>(进入 Terminating 状态，阻断物理删除)"]
    
    MarkDelete --> Watcher["Operator 监听到变更事件"]
    Watcher --> CheckDelTime{"检查 deletionTimestamp 是否非空?"}
    
    CheckDelTime -- "是" --> CleanExt["执行外部清理逻辑<br/>(调用云厂商 API 释放云盘、注销 DNS、刷新连接池)"]
    CleanExt --> Success{"外部清理是否全部成功?"}
    
    Success -- "失败" --> Requeue["抛出 error，进入指数退避排队重试<br/>(对象保持 Terminating，绝不丢失)"]
    Success -- "成功" --> RemoveFin["从 metadata.finalizers 中剔除该键"]
    RemoveFin --> WriteBack["写回 API Server"]
    WriteBack --> FinalCheck{"所有 Finalizers 是否已清空?"}
    FinalCheck -- "是" --> Purge[("etcd 彻底清除该物理数据")]
```

> **图 3**：Finalizer 把一次删除拆成“标记—清理—移除”两阶段事务，清理失败时对象停留在 Terminating，删除请求本身成为可重试的持久化队列。

### §3.1 注册与清理必须围绕 deletionTimestamp 分支

```go
// 不变量：外部清理未成功时不得移除 finalizer；删除请求会一直保留并可重试
const redisFinalizerName = "cache.example.com/finalizer"

func (r *RedisClusterReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    var cluster cachev1alpha1.RedisCluster
    if err := r.Get(ctx, req.NamespacedName, &cluster); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }

    // 第一阶段：检查对象是否正在被删除
    if cluster.ObjectMeta.DeletionTimestamp.IsZero() {
        // 对象尚未被删除，确保注册了专属 Finalizer
        if !controllerutil.ContainsFinalizer(&cluster, redisFinalizerName) {
            controllerutil.AddFinalizer(&cluster, redisFinalizerName)
            if err := r.Update(ctx, &cluster); err != nil {
                return ctrl.Result{}, err
            }
        }
    } else {
        // 第二阶段：对象已被标记删除 (进入 Terminating 流程)
        if controllerutil.ContainsFinalizer(&cluster, redisFinalizerName) {
            // 执行外部资源的异步幂等清理
            if err := r.cleanExternalResources(ctx, &cluster); err != nil {
                // 如果清理外部依赖失败，直接返回 error
                // 此时 Finalizer 依然存在，阻止对象被从 etcd 中抹去，保证有重试机会
                return ctrl.Result{}, fmt.Errorf("清理外部云资源失败: %w", err)
            }

            // 外部资源清理完毕，安全移除 Finalizer
            controllerutil.RemoveFinalizer(&cluster, redisFinalizerName)
            if err := r.Update(ctx, &cluster); err != nil {
                return ctrl.Result{}, err
            }
        }
        // 移除后直接返回，等待 API Server 完成物理清理
        return ctrl.Result{}, nil
    }

    // 第三阶段：常规的业务状态协调收敛
    return r.reconcileActiveCluster(ctx, &cluster)
}

func (r *RedisClusterReconciler) cleanExternalResources(ctx context.Context, c *cachev1alpha1.RedisCluster) error {
    // 幂等调用外部云 API：解绑弹性公网 IP、释放云原生存储块卷、下线监控报警规则
    return nil
}
```

### §3.2 清理永久失败时如何避免 Namespace 被卡死

在不可抗力的极端情况下（例如云厂商对应 API 永久下线、认证凭据已被注销），`cleanExternalResources` 可能会永久返回失败，导致该资源永远卡在 `Terminating` 状态无法删除，进而阻断 Namespace 的销毁。

生产级 Operator 应当提供**强制兜底注解（Force Delete Annotation）**机制：

- 当识别到对象被打上 `cache.example.com/force-delete: "true"` 注解时；
- 记录致命审计日志，跳过外部清理步骤，强行剥离 Finalizer，给予运维人员在极端灾难场景下的“最后一把钥匙”。

---

## 总结与重点回溯

选主、幂等与 Finalizer 并不是三个孤立技巧，而是同一套故障模型下的三道防线：Lease 约束写权限，幂等约束重试语义，Finalizer 约束删除边界。

它们共同回答同一个问题：当进程、网络与外部 API 都不可靠时，控制器如何仍然收敛到期望状态，并且不留下无法回收的残留。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 代码 |
| --- | --- | --- | --- |
| 多副本必须选主，且时间参数严格递增 | 仅在存在并发写入时必要；单副本可容忍中断的场景可省 | §1 | 图 1、表 1、选主配置 |
| 冲突写应回退到 WorkQueue，而非本地自旋 | 依赖 API Server 的 ResourceVersion 乐观锁 | §2 | 图 2、幂等守则 |
| 外部资源清理必须由 Finalizer 阻断删除 | 仅对存在外部副作用的对象必要；纯声明式资源无需引入 | §3 | 图 3、Finalizer 代码 |
| 清理失败必须保留 Finalizer 并重试 | 永久失败会卡住 Namespace，需要显式兜底注解 | §3.2 | 图 3、强制删除说明 |

> **表 2**：四条判据分别对应写权限、重试语义、删除边界与兜底通道，缺任何一条都会在特定故障下退化为脑裂、重复副作用或资源泄漏。

---

## 参考资料

- Kubernetes Documentation: Coordinated Leader Election (`coordination.k8s.io/v1` Lease): <https://kubernetes.io/docs/concepts/architecture/leases/>
- Kubernetes Finalizers Specification: Handling Asynchronous Deletion Gracefully: <https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/>
- Kleppmann, M. (2016). How to do distributed locking. Martin Kleppmann blog.
- 站内关联：[etcd 3.7 升级核对清单：RangeStream 分块、仅键索引与降级红线](/writing/etcd-37-upgrade-checklist)
