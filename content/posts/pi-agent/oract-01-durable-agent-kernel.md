---
title: "ORACT 架构解密（一）大模型不确定，但执行系统必须可靠——Go 原生 Durable Agent 内核"
description: "深度剖析 Go 语言编写的高可靠智能体运行时 ORACT：核心原则“模型可以是不确定的，但执行其决策的系统必须是确定可靠的”、确定性 Run 状态机、不可变 Event Journal 与崩溃幂等恢复。"
publishedAt: "2026-08-24"
tags: ["Go", "Agent", "ORACT", "分布式系统", "状态机"]
draft: false
featured: true
series: "ORACT 架构全解"
---

**TL;DR：** 主流 Agent 框架多诞生于 Python / TypeScript 生态，擅长快速对接模型与交互原型，但在崩溃、网络分区和长任务超时面前缺少可恢复语义。**ORACT（Observe → Reason → Act）** 用 Go 构建内核，把设计公理写成一条可检验的约束：**模型可以是不确定的，但执行其决策的系统必须确定可靠**。它用不可变 Event Journal、纯函数 Reducer 与崩溃恢复，把 Agent 执行路径变成可重放的状态机。

## 前言

Agent 的决策来自概率模型，执行却落在有副作用的真实系统上。把两者混在同一个可变内存对象里，崩溃、超时和重试就会把一次不确定的推理放大成不可审计的资金或数据事故。

ORACT 的选择是把不确定性关进模型边界，把执行侧写成可重放的状态机。本文沿着 Run、Event Journal 与 Reducer 三个抽象，说明这条边界如何在 Go 内核里落地，以及它在哪些条件下仍然会失效。

> **核心命题卡**
> - **核心问题**：当模型输出不确定、进程随时可能崩溃时，Agent 的执行系统如何保证副作用不重复、状态可审计、恢复可重放。
> - **核心判断**：把状态变更收敛为不可变事件追加与纯函数 Reducer，副作用经 Outbox 隔离；可靠性来自可重放的事件流，而不是模型本身。
> - **适用边界**：事件日志完整、Reducer 无外部 I/O、工具副作用具备幂等键或可对账回执；跨节点并发还需要额外的租约与纪元保护。
> - **跳读索引**：失败模式 → §1；状态机与源码 → §2；崩溃恢复 → §3；Go 选型 → §4；判据与反查 → §5、总结。

![ORACT 架构解密 大模型不确定，但执行系统必须可靠——Go 原生 Durable Agent 内核](../../../public/images/oract-durable-agent-kernel-go-runtime.svg)

> **图 1**：ORACT 把模型的不确定输出与执行系统的确定性状态机分开，崩溃恢复只依赖事件日志。

## §1 为什么内存态 Agent 在崩溃与重试面前先失效

把 Agent 投入金融风控、自动化运维或数据库迁移时，基于内存易变状态的运行时首先暴露的不是模型能力，而是执行语义的缺口。

```mermaid
flowchart LR
    %% 不变量：状态只能由 Journal 追加与 Reducer 转移，副作用不得直接改写 RunState
    subgraph FragileAgent["脆弱的传统 Agent 架构"]
        MemState["内存变量维护全部状态 (dict / object)"] --> Crash["进程遭遇 SIGKILL / OOM / 服务器断电"]
        Crash --> Lost["会话进度全量丢失 / 工具执行了一半无法确认"]
        Lost --> Duplicate["盲目重试导致重复扣款、重复发信或重复删除数据"]
    end

    subgraph ORACTKernel["ORACT 高可靠 Go 原生内核"]
        EJ[(不可变 Event Journal 日志流)] ==> Reducer["确定性 Reducer<br/>(Pure State Transition Function)"]
        Reducer ==> RunState["权威不可变 RunState 快照"]
        RunState --> Effect["副作用执行器 (事务性发件箱 Outbox 边界)"]
        Crash2["进程瞬时崩溃宕机"] -.->|"重启后单调扫描 Journal"| Replay["确定性重放自愈 (Crash Recovery)"]
    end
```

> **图 2**：传统架构把状态和副作用混在进程内，ORACT 则把状态重建与副作用执行拆到 Journal 和 Outbox 两侧。

### 四类失败模式指向同一个根因

1. **状态易变与不可审计**：上下文全部以普通变量保存在内存堆中，进程重启后任务进度全部丢失；
2. **副作用重试灾难**：当模型提议发起“给用户退款 ¥10,000”或“DROP TABLE”的工具调用时，若网络中途超时，盲目重试会引发重复扣款与数据污染；
3. **隐式竞态与脑裂**：多节点并发执行同一任务时，缺乏分布式租约与纪元保护，后到的延迟写入会覆盖先到的正确状态；
4. **测试无法确定性回归**：测试用例直接依赖外部模型 API，网络抖动或提示词微小变动导致 CI 频繁 Flaky 误报。

ORACT 的设计目标不是让模型更聪明，而是让这四类失败在运行时层有一个统一的收口。

![ORACT 耐久执行代理内核：确定性重放、检查点 (Checkpoint) 与断点续跑](../../../public/images/oract-durable-agent-execution-kernel.svg)

> **图 3**：ORACT 内核把确定性重放、检查点与断点续跑组织在同一条执行路径上。

## §2 Run 状态机把执行历史压缩成确定性 Reducer

ORACT 把一次 Agent 任务抽象为 **Run**。Run 的状态演进遵循 **Event Sourcing + Reducer**：事件只追加，状态由纯函数计算。

### 状态转移只允许一个纯函数公理

$$S_{t+1} = \text{Reduce}(S_t, E)$$

- $S_t$：当前时刻的权威状态（`RunState`）；
- $E$：不可变事件（`Event`，如 `EventTurnStarted`, `EventToolProposed`, `EventToolFinished`）；
- $\text{Reduce}$：**纯函数（Pure Function）**，禁止包含任何网络 I/O、磁盘写或系统时钟调用。

### Go 内核用类型与分支约束状态转移

```go
// runtime/core/reducer.go
package core

import "errors"

var (
    ErrInvalidStateTransition = errors.New("invalid state transition")
    ErrDuplicateToolInvocation = errors.New("duplicate tool invocation in turn")
)

type RunStatus string

const (
    StatusCreated    RunStatus = "CREATED"
    StatusReasoning  RunStatus = "REASONING"
    StatusExecuting  RunStatus = "EXECUTING"
    StatusSuspended  RunStatus = "SUSPENDED"
    StatusCompleted  RunStatus = "COMPLETED"
    StatusFailed     RunStatus = "FAILED"
)

type ToolInvocation struct {
    ID         string         `json:"id"`
    ToolName   string         `json:"tool_name"`
    Arguments  map[string]any `json:"arguments"`
    ProposedAt int64          `json:"proposed_at"`
}

type RunState struct {
    RunID        string                    `json:"run_id"`
    Version      int64                     `json:"version"`
    Status       RunStatus                 `json:"status"`
    TurnIndex    int                       `json:"turn_index"`
    PendingTools map[string]ToolInvocation `json:"pending_tools"`
    Variables    map[string]any            `json:"variables"`
}

// 不变量：Reduce 只依赖 (state, event)，相同输入必得相同输出；禁止网络、磁盘或时钟 I/O。
func Reduce(state RunState, event Event) (RunState, error) {
    next := state.clone()
    next.Version++

    switch e := event.(type) {
    case *EventTurnStarted:
        if state.Status != StatusCreated && state.Status != StatusSuspended {
            return state, ErrInvalidStateTransition
        }
        next.Status = StatusReasoning
        next.TurnIndex++

    case *EventToolProposed:
        if state.Status != StatusReasoning {
            return state, ErrInvalidStateTransition
        }
        // 不变量：同一 turn 内工具 ID 唯一，重复提议必须拒绝。
        if _, exists := next.PendingTools[e.Invocation.ID]; exists {
            return state, ErrDuplicateToolInvocation
        }
        next.Status = StatusExecuting
        next.PendingTools[e.Invocation.ID] = e.Invocation

    case *EventToolFinished:
        if _, exists := next.PendingTools[e.InvocationID]; !exists {
            return state, ErrInvalidStateTransition
        }
        delete(next.PendingTools, e.InvocationID)
        // 只有本轮所有并行工具都返回后，状态机才切回推理态
        if len(next.PendingTools) == 0 {
            next.Status = StatusReasoning
        }

    case *EventRunCompleted:
        next.Status = StatusCompleted

    case *EventRunFailed:
        next.Status = StatusFailed
    }

    return next, nil
}
```

这段内核把合法性检查放在状态转移内部：非法状态直接返回错误，重复工具 ID 被拒绝，待决工具清空后才回到推理态。重放时不需要再次调用模型，也不需要猜测上次执行到哪里。

## §3 不可变 Event Journal 是崩溃自愈的唯一事实源

ORACT 不使用可被原地覆盖的 CRUD 状态表，而是把**不可变事件日志（Append-Only Journal）**作为唯一事实源。

### 崩溃恢复只需重放事件流

当 ORACT 运行节点遭遇断电或被系统 OOM 重启时，恢复引擎只需要两步就能重建权威状态：

```mermaid
sequenceDiagram
    %% 不变量：恢复只读取历史事件；未决工具经 Outbox 对账，不盲目重试
    participant OS as 操作系统启动 / 守护进程
    participant Engine as ORACT 引擎内核
    participant Store as Journal 存储 (Postgres/SQLite)
    participant Outbox as Outbox 对账引擎

    OS->>Engine: 启动 RunID = "run-1024"
    Engine->>Store: 读取该 Run 的所有不可变历史事件流 (Version 1..N)
    Store-->>Engine: 返回事件序列 []Event
    Note over Engine: 纯内存循环执行 Reduce(S, E)<br/>重建崩溃前的权威 RunState
    Engine->>Engine: 检查 RunState 内部是否有未决的 PendingTools
    alt 存在未决的工具调用
        Engine->>Outbox: 移交 Outbox 对账引擎 (基于 Receipt 进行远端探查)
    else 处于推理中或空闲
        Engine->>Engine: 恢复调度循环，继续拉取后续输入
    end
```

> **图 4**：恢复路径只做两件事，先重放事件重建 RunState，再把未决工具交给 Outbox 对账。

这种架构带来两个可验证的性质：

1. **已提交事件不会被原地覆盖**：日志只追加，恢复路径不需要并发更新同一行状态，锁竞争因此收敛到追加写与分区边界；
2. **可复现性**：排查事故时，可以把该 Run 的 Journal 导出到测试环境重放；只要 Reducer 保持纯函数，就能还原同一状态序列。

## §4 Go 的调度与取消语义更适合常驻执行内核

与 Python 和 Node.js 相比，Go 的优势集中在常驻进程的调度、内存占用与取消语义，而不是模型能力：

| 架构维度 | Python (LangChain / AutoGen) | Node.js (Pi Agent / DSH) | Go (ORACT) |
|---|---|---|---|
| **并发调度内核** | 依赖 `asyncio` 单事件循环，受 GIL 限制，CPU 计算易阻塞 | 单主线程 Event Loop + libuv，依赖 Promise 微任务 | **GMP M:N 原生协程调度**，I/O 与计算可以共用同一运行时 |
| **内存与启动开销** | 解释器与依赖栈带来较高基础内存占用 | V8 堆与依赖模块带来中等基础占用 | **单静态二进制**，部署产物与运行时依赖更少；具体内存取决于负载 |
| **系统调用与沙箱** | 依赖第三方 C 动态库，跨平台胶水繁琐 | 依赖 node-gyp 原生模块编译 | **标准库提供 `syscall`、`os/exec`**，可直接使用 Linux Namespaces |
| **链路取消与超时** | `asyncio.Task.cancel` 易抛出未捕获异常 | `AbortController` 需显式成对注销监听 | **`context.Context` 树状级联传递**，取消语义随调用链传播 |

> **表 1**：Go 的取舍集中在常驻进程的调度与部署面；它减少运行时依赖，但不自动带来更好的 Agent 编排能力。

这张表不是语言优劣排名。Go 的静态二进制与 `context` 树降低了运维面，但生态里缺少 Python 侧成熟的 Agent 编排库；选型时应把团队现有工具链与可观测性成本一起计入。

## §5 三条可迁移的可靠性工程判据

1. **把状态更新降解为事件追加**：并发冲突从“覆盖同一行”变成“追加不同事件”；代价是日志增长与重放成本，需要检查点或快照来控制恢复时间。
2. **状态转移与副作用物理隔离**：Reducer 只做纯计算，网络请求与文件写入放到 Outbox 或执行器；混杂两者会让重放结果依赖外部副作用。
3. **把恢复当作启动路径的一部分**：设计时要能在任意事件边界重启，并让未决工具经回执对账；不要假设进程永远不会在两次写入之间崩溃。

## 总结与重点回溯

ORACT 的可靠性不来自更强的模型，而来自一条可检查的边界：模型输出只作为事件进入系统，状态由纯函数重放，副作用经 Outbox 与幂等键隔离。这样，崩溃恢复退化为读取日志与重算状态，而不是猜测上一次执行到了哪里。

这条边界也有代价。事件日志会持续增长，Reducer 的纯函数约束需要代码审查与测试守护，跨节点并发仍需租约与纪元保护；当工具副作用无法对账时，系统只能做到“不重复提交”，不能凭空保证业务结果唯一。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 状态由不可变事件与纯函数 Reducer 决定 | 事件日志完整且 Reducer 无外部 I/O | §2 | 图 3、代码块 |
| 崩溃恢复通过重放历史事件完成 | 未决工具具备回执或幂等键 | §3 | 图 4 |
| 副作用与状态转移物理隔离 | Outbox 投递语义与业务幂等边界明确 | §1、§5 | 图 2 |
| Go 适合常驻执行内核 | 团队接受静态二进制与较少的 Agent 编排生态 | §4 | 表 1 |

## 参考资料与延伸阅读

1. [ORACT: Observable, Recoverable, and Model-Agnostic Agent Runtime (GitHub)](https://github.com/MoreConsequence/oract)
2. [Event Sourcing Pattern (Martin Fowler)](https://martinfowler.com/eaaDev/EventSourcing.html)
3. [Go Concurrency Patterns: Context and Cancellation](https://go.dev/blog/context)
