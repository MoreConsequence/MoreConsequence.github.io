---
title: "Task 原语的执行边界、资源配额与状态机控制回路"
description: "深度拆解 Google AX 最核心的声明式实体 Task 原语：从 ax.io/v1alpha1 规范定义、生命周期钩子（preRun/postRun），到 cgroups v2 配额换算与 ax-controller-manager 调和循环（Reconcile Loop）底层闭环。"
publishedAt: "2026-09-30"
updatedAt: "2026-12-07"
tags: ["Google AX", "Kubernetes", "CRD", "Controller", "cgroups v2", "状态机"]
series: "Google AX 架构解密与云原生 Agent 编排"
category: "大模型与智能体系统"
draft: false
featured: false
---

# Task 原语的执行边界、资源配额与状态机控制回路

**TL;DR：** `Pod` 没有“挂起休眠”的合法状态，`Job` 假设任务一次跑完；自主 Agent 却会在多回合、异步等待与工具调用之间反复进出。Google AX 用 `Task` CRD 把指令、沙箱、工作区、网关、模型与生命周期钩子收进同一份声明，再由 `ax-controller-manager` 以水平触发调和循环把期望状态与节点上的 Actor 实际状态对齐。

## 前言

Kubernetes 的原生计算抽象覆盖了长期服务与一次性批处理，却没有覆盖“运行—等待—再运行”的状态化智能体。把 Agent 塞进 `Pod` 或 `Job`，故障语义会在第一次长时间等待时暴露。

`Task` 的设计重点不是多一个 CRD，而是把执行边界、资源配额、生命周期钩子与故障分流写成可调和的声明式合同。控制面据此判断该创建、挂起、恢复还是终止一个 Actor。

> **核心命题卡**
> - **核心问题**：为什么 `Pod`/`Job` 无法表达多回合 Agent 的生命周期，`Task` 又如何用 CRD 字段与调和循环把执行边界、配额和故障恢复收敛成可观测状态？
> - **核心判断**：`Task` 补上了第三种生命周期语义——可挂起、可恢复、可被外部事件推进；控制面必须用水平触发调和而不是事件驱动脚本，才能在节点宕机与重复事件下保持收敛。
> - **适用边界**：适用于需要多回合工具调用、挂起等待与资源隔离的 Agent；一次性脚本或纯无状态推理服务用 `Job`/`Deployment` 更简单。
> - **跳读索引**：为何需要 Task → §1；CRD 字段与 cgroups 映射 → §2；调和循环 → §3；故障分流 → §4；状态字段 → §5；总结反查 → §末。

---

## §1 Pod 与 Job 的生命周期语义装不下多回合 Agent

在 Kubernetes 原生生态中，我们已经拥有管理长期服务的 `Deployment/Pod`，以及管理一次性计算的 `Job`。Google AX 仍然要在 `ax.io/v1alpha1` API 组中定义 `Task`，原因在于三者的生命周期假设不同。

```text
                         Kubernetes 三大计算实体模型对比

  [ Deployment / Pod ]       [ K8s Job / Batch ]         [ Google AX Task ]
  ┌──────────────────┐       ┌──────────────────┐        ┌──────────────────┐
  │ 长期运行微服务   │       │ 一次性批处理任务 │        │ 自主 AI 智能体   │
  │ • 无状态或外挂盘 │       │ • 跑满算力算完即死│       │ • 多回合复杂交互 │
  │ • 毫秒级请求响应 │       │ • 无中间挂起休眠 │        │ • 大部分时间空等 │
  │ • 被杀直接重新拉 │       │ • 失败全量重算   │        │ • 亚秒级挂起换出 │
  └──────────────────┘       └──────────────────┘        │ • 伴随工作区状态 │
                                                         └──────────────────┘
```

> **图 1**：`Pod`、`Job` 与 `Task` 的核心差异不在资源字段，而在生命周期假设：前者假设持续运行或一次跑完，后者允许在回合之间挂起并等待外部事件。

1. **`Pod` 无法表达“挂起休眠（Suspension）”**：
   - K8s Pod 的生命周期状态（`Pending` -> `Running` -> `Succeeded` / `Failed`）是单向向前的；
   - Pod 没有“进程暂停、交出 CPU 调度权、原地等待外部 Token 唤醒”的合法状态。如果强行把 Pod 停止，其网络端点会被摘除，内存会被清空。
2. **`Job` 无法容纳“多回合交互（Multi-turn Interaction）”**：
   - K8s Job 假设任务是确定性的批处理流水线（Batch Pipeline）；
   - Agent 的行为高度非确定：它可能思考 5 步、调用 3 次工具、挂起等待人类审批 10 分钟，然后再继续执行。如果把 Agent 当成 Job，一旦发生阶段性阻断，整个 Job 就会陷入超时失败。
3. **`Task` 的定位**：
   - `Task` 把“指令（Instructions）”、“环境挂载（Workspace）”、“网络门禁（Gateway）”和“模型算力（Model）”作为一等公民装配在一起，原生支持多回合状态机的持久化与恢复。

---

## §2 Task 规范：每个字段都对应一条可执行的物理约束

一个定义严密的 `Task` 清单如下所示。代码块中的注释标注字段必须维持的不变量，字段值本身保持原样：

```yaml
apiVersion: ax.io/v1alpha1
kind: Task
metadata:
  name: security-audit-agent-409
  namespace: security-team
  labels:
    tier: production
    agent-type: code-vulnerability-scanner
spec:
  # 不变量 1：三个 ref 必须在进入 Running 前全部 Ready
  workspaceRef:
    name: main-repo-cache
  gatewayRef:
    name: zero-trust-internal-gw
  modelRef:
    name: gemini-2-5-pro

  # 不变量 2：securityContext 定义隔离边界，Agent 不能自行提升
  securityContext:
    sandbox: gVisor
    runAsUser: 10001
    readOnlyRootFilesystem: false # 根文件系统是否只读 (工作区挂载在 /workspace)

  # 不变量 3：requests 映射 cpu.weight，limits 映射 cpu.max/memory.max
  resources:
    requests:
      cpu: "500m"
      memory: "1Gi"
    limits:
      cpu: "4"
      memory: "8Gi"

  # 不变量 4：preRun 失败即终止，postRun 只在正常结束后执行
  lifecycle:
    preRun:
      - name: verify-git-integrity
        command: ["git", "status", "--porcelain"]
    postRun:
      - name: generate-sarif-report
        command: ["python", "/tools/export_sarif.py", "--output", "/workspace/report.sarif"]

  # 不变量 5：timeoutSeconds 与 maxTurnCount 是两道独立熔断
  instructions: |
    全面扫描 /workspace 目录下的 Go 源码：
    1. 检测是否存在 SQL 拼接注入和未经过滤的外部反序列化路径；
    2. 生成符合 SARIF 规范的漏洞审计清单；
    3. 如果发现高危漏洞，在本地生成修复补丁分支。

  # 不变量 6：restartPolicy 只覆盖基础设施故障，逻辑错误不重试
  timeoutSeconds: 7200           # 单任务最大挂钟时间上限 (2小时)
  maxTurnCount: 50               # 限制最大工具交互回合数，防止死循环刷爆账单
  restartPolicy: OnInfraFailure  # 仅在基础设施故障(节点宕机/沙箱崩溃)时重试，逻辑错误不重试
```

### 2.1 资源字段到 cgroups v2 的映射

| 声明字段 | cgroups v2 落点 | 语义 |
| :--- | :--- | :--- |
| `requests.cpu: "500m"` | `cpu.weight` | 相对权重，保障基础份额 |
| `limits.cpu: "4"` | `cpu.max = 400000 100000` | 每 100ms 周期最多使用 400ms CPU 时间，允许瞬时突发 |
| `limits.memory: "8Gi"` | `memory.max = 8589934592` | 硬性上限，防止打爆物理机 |
| 自动注入的 `memory.high` | 常见启发式约为 limits 的 85% | 逼近阈值时先抑制分配并触发回收，而不是直接 SIGKILL |

> **表 1**：`Task` 资源字段到 cgroups v2 控制文件的映射；`memory.high` 的具体比例以运行时配置为准，不应把 85% 当成固定合同。

### 2.2 生命周期钩子与防死循环阀

- `preRun`：在 Agent 主思维循环启动前执行，常用于校验依赖完整性、解密轻量凭证。**如果 `preRun` 失败，`Task` 直接置为 `Failed`，不消耗大模型 Token**；
- `postRun`：当 Agent 宣布工作结束或输出最终答案后执行，用于归档产物（Artifacts）、生成日志摘要或清理临时缓存；
- `maxTurnCount`：许多自主 Agent 会陷入“执行报错 -> 尝试修改 -> 依然报错”的震荡循环，`maxTurnCount` 从调度器层级强制切断失控 Agent，保障集群财务安全。

---

## §3 调和循环：水平触发把期望状态收敛到 Actor 实际状态

`Task` 从提交到运行，背后的 `ax-controller-manager` 遵循与 Kubernetes 标准 Controller 一致的水平触发（Level-Triggered）调和哲学，但其状态机流转比普通控制器更复杂。

```mermaid
%% 不变量 1：同一 Task 的 Phase 只允许沿状态图单向推进或回到 Running
%% 不变量 2：删除路径优先于状态推进，Finalizer 未完成前不得释放依赖
%% 不变量 3：依赖未 Ready 时只 Requeue，不创建 Actor
flowchart TD
    A[收到 Task 事件: Event/Timer] --> B{Task 是否处于删除状态?}
    B -- 是 --> C[执行 Finalizer: 释放节点资源/清理快照]
    B -- 否 --> D{当前 Phase 状态}
    
    D -- Pending --> E[验证 Workspace/Gateway/Model 是否全部 Ready]
    E -- 依赖未就绪 --> F[RequeueAfter 2s 等待依赖]
    E -- 依赖已就绪 --> G[筛选最佳 Substrate Worker 节点]
    G --> H[向 Worker 下发 gRPC 创建 Actor 指令]
    H --> I[更新 Phase 为 Starting]
    
    D -- Starting --> J[等待 Worker 上报沙箱与环境初始化成功]
    J --> K[更新 Phase 为 Running]
    
    D -- Running --> L{检查运行状态}
    L -- 收到挂起上报 --> M[更新 Phase 为 Suspended, 记录 suspendedAt]
    L -- 发生 OOM / 超时 --> N[更新 Phase 为 Failed, 触发清理]
    L -- 执行完毕 --> O[更新 Phase 为 Completed]
    
    D -- Suspended --> P{监听唤醒信号}
    P -- 模型流到达/API调用 --> Q[通知 Worker 执行 Resume]
    Q --> K
```

> **图 2**：调和循环按当前 `Phase` 分派，而不是重放事件历史；删除分支先走 Finalizer，Pending 分支只在依赖全部 Ready 后才创建 Actor，Running 与 Suspended 则分别处理挂起上报、故障与唤醒。

控制器核心调和逻辑如下。代码块只补充不变量注释，控制流与字段赋值保持原样：

```go
func (r *TaskReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    task := &axv1alpha1.Task{}
    if err := r.Get(ctx, req.NamespacedName, task); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }

    // 不变量 1：删除请求必须先走 Finalizer，确保节点资源与快照被回收
    if !task.DeletionTimestamp.IsZero() {
        return r.finalizeTask(ctx, task)
    }

    // 不变量 2：调和只读取当前 Phase，不依赖事件顺序，重复执行必须收敛
    switch task.Status.Phase {
    case "":
        task.Status.Phase = axv1alpha1.TaskPhasePending
        return ctrl.Result{Requeue: true}, r.Status().Update(ctx, task)

    case axv1alpha1.TaskPhasePending:
        // 不变量 3：依赖未 Ready 时不得调度，避免 Actor 起来后才发现缺 Workspace/Gateway/Model
        if err := r.validateDependencies(ctx, task); err != nil {
            r.Recorder.Event(task, "Warning", "DependencyNotReady", err.Error())
            return ctrl.Result{RequeueAfter: 2 * time.Second}, nil
        }

        // 不变量 4：调度结果必须显式写回 status，供下一次调和复用
        targetNode, err := r.selectBestWorkerNode(ctx, task)
        if err != nil {
            return ctrl.Result{RequeueAfter: 5 * time.Second}, err
        }

        // 不变量 5：DispatchActor 成功后才允许把 Phase 推进到 Starting
        if err := r.substrateClient.DispatchActor(ctx, targetNode, task); err != nil {
            return ctrl.Result{}, err
        }

        task.Status.Phase = axv1alpha1.TaskPhaseStarting
        task.Status.AssignedNode = targetNode
        return ctrl.Result{}, r.Status().Update(ctx, task)

    case axv1alpha1.TaskPhaseRunning, axv1alpha1.TaskPhaseSuspended:
        // 不变量 6：挂钟超时对 Running 与 Suspended 一视同仁，防止悬挂任务永久占位
        if time.Since(task.CreationTimestamp.Time) > time.Duration(task.Spec.TimeoutSeconds)*time.Second {
            return r.terminateTaskWithTimeout(ctx, task)
        }
        // 周期性轮询与健康检查由底层 Worker 的长连接流回传状态触发
    }

    return ctrl.Result{}, nil
}
```

---

## §4 故障分流：OOM、死循环与节点宕机走三条恢复路径

在真实分布式集群中，Agent 会遇到各种非正常死亡。AX 的 `Task` 控制器按故障类型分流，而不是把所有异常都归为一次重试。

```text
                              Task 异常故障分流决策树

                                [ 监测到 Actor 异常 ]
                                          │
                  ┌───────────────────────┼───────────────────────┐
                  ▼                       ▼                       ▼
            【内存 OOM 杀戮】        【工具无限死循环】       【底层物理节点宕机】
                  │                       │                       │
      检测 cgroups memory.events   检测超过 maxTurnCount     Worker 心跳超时丢帧
                  │                       │                       │
                  ▼                       ▼                       ▼
      区分是沙箱内还是宿主 OOM    控制器强制置为 Failed    触发 OnInfraFailure 策略
      • 记录退出码 137            • 拒绝扣费或重试          • 在其他节点无损复苏快照
      • 打印沙箱内存爆破栈        • 打印死循环工具轨迹      • 从云盘/缓存重载 Upperdir
```

> **图 3**：三类故障的判定信号与恢复动作不同：OOM 需要区分沙箱内与宿主侧，死循环由 `maxTurnCount` 截断，节点宕机则依赖心跳与快照在其他节点复苏。

### 4.1 内存 OOM 的归因

传统 K8s 中，容器被 OOM 杀死后往往只显示 `OOMKilled: true`，研发无法分清是宿主机被打满还是内部进程超限。

- AX 的 Substrate 持续读取 `/sys/fs/cgroup/ax/actors/{id}/memory.events`；
- 捕获到 `oom_kill` 事件时，Sentry 会在销毁前记录崩溃进程上下文，并写入 `Task.status.conditions`：

```yaml
# 不变量：OOM 归因必须同时记录 reason 与峰值，不能只留一个布尔标记
conditions:
  - type: Evicted
    status: "True"
    reason: ActorOOMKilled
    message: "Agent bash process (python) exceeded limit (8GiB). RSS peaked at 8.12GiB."
```

### 4.2 状态机死锁与僵尸驱逐

如果 Agent 因网络震荡、对端没有返回流式 Token，且自身代码没有设置客户端超时，它可能在 `Suspended` 状态中长时间挂起。

- `Task` 控制器启动时会在调度轮询队列中插入带有**全局绝对超时时间（`ActiveDeadlineSeconds`）**的时间轮定时器；
- 挂钟时间触顶后，控制器越过当前 Actor，向宿主 Worker 发送 `SIGKILL_FORCE`，回收本地 SSD 上的 OverlayFS 差分层与临时快照，防止磁盘泄漏。

---

## §5 状态字段：Task.status 把执行、挂起与成本暴露给控制面

通过 `kubectl get task <id> -o yaml`，一个运行中的 `Task` 会呈现如下状态记录。下面的数值是示例，用于说明字段语义，不代表生产基准：

```yaml
# 不变量：status 只由 runtime 上报，控制面不得回填执行时间或挂起时间
status:
  phase: Running
  assignedNode: node-us-central1-09
  turnCount: 14                  # 已推进 14 个回合
  metrics:
    totalExecutionTimeMs: 18450  # 示例：真实消耗 CPU 计算时间
    totalSuspendedTimeMs: 245000 # 示例：挂起休眠时间
    totalTokensConsumed: 38400
    estimatedCostUsd: 0.115
  lastSuspendedTime: "2026-09-30T10:14:22Z"
  lastResumedTime: "2026-09-30T10:14:48Z"
  conditions:
    - type: Ready
      status: "True"
      lastTransitionTime: "2026-09-30T10:10:00Z"
    - type: WorkspaceMounted
      status: "True"
      lastTransitionTime: "2026-09-30T10:10:02Z"
    - type: GatewayEgressEnforced
      status: "True"
      lastTransitionTime: "2026-09-30T10:10:03Z"
```

示例中的对比说明了 `Task` 的计费视角：

- `totalExecutionTimeMs` 与 `totalSuspendedTimeMs` 分开统计，**真正的物理计算只发生在执行时间**；
- 在传统 K8s 体系下，你通常要为整段生命周期保留资源；在 AX 体系下，挂起时段的算力可以释放给其他并发 Actor；
- 这两个字段必须由 runtime 上报，不能由控制器估算，否则成本与调度会同时失真。

---

## 总结与重点回溯

`Task` 原语的价值不在于增加一个 CRD，而在于把多回合 Agent 的执行边界、资源配额、生命周期钩子与故障分流写成可调和的合同。控制面因此可以在节点宕机、OOM、死循环与长时间等待之间做确定性判断。

代价也清晰：它要求节点 runtime 支持 cgroups v2 与挂起/恢复，要求 Worker 持续上报真实状态，并要求钩子本身幂等、快速。缺少这些前提，`Task` 只会退化成另一层包装。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 多回合、可挂起负载用 `Task` 而非 `Pod`/`Job` | 仅当需要跨回合保留状态与等待外部事件 | §1 | 图 1 |
| `requests`/`limits` 必须分别映射到 cgroups v2 的两套机制 | 需节点 runtime 支持 cgroups v2；cgroups v1 语义不同 | §2 | 表 1 |
| `preRun` 失败不得消耗模型 Token | 钩子必须幂等且快速，不能依赖外部长耗时服务 | §2 | `Task` 清单 |
| 调和循环必须水平触发 | 依赖 etcd 中的期望状态与 Worker 上报的真实状态 | §3 | 图 2 |
| OOM、死循环与节点宕机分流处理 | 需 `memory.events`、`maxTurnCount` 与心跳三类信号 | §4 | 图 3 |
| `status` 必须区分执行时间与挂起时间 | 指标由 runtime 上报，不能由控制器估算 | §5 | `status` 示例 |
| 示例数值只用于说明字段语义 | 不代表生产基准，也不应作为容量规划依据 | §5 | `status` 示例 |

---

## 参考资料与权威出处

1. **Google AX Task 原语设计规范**：[agentexecutor.io/docs/reference/task-spec](https://agentexecutor.io/docs/reference/task-spec)
2. **Kubernetes API Machinery 与 Controller-Runtime 核心机制**：[github.com/kubernetes-sigs/controller-runtime](https://github.com/kubernetes-sigs/controller-runtime)
3. **Linux Kernel cgroups v2 memory.events 详解**：[kernel.org/doc/Documentation/cgroup-v2.txt](https://www.kernel.org/doc/Documentation/cgroup-v2.txt)
4. **Google gVisor 安全隔离模型与 OCI 运行时规范**：[gvisor.dev/docs/user_guide/compatibility/](https://gvisor.dev/docs/user_guide/compatibility/)
5. **Level-Triggered vs. Edge-Triggered Controllers in Cloud Native Systems**：[kubernetes.io/docs/concepts/architecture/controller/](https://kubernetes.io/docs/concepts/architecture/controller/)
