---
title: "ORACT 架构解密（四）无副作用 Playback 回放、会话投影与 Fork 分叉"
description: "深入剖析 ORACT 如何基于不可变 Journal 实现确定性状态重构：只读无副作用 Playback 回放引擎、Conversation Snapshot 会话投影、时间旅行调试与会话分叉机制。"
publishedAt: "2026-08-24"
tags: ["Go", "Agent", "ORACT", "时间旅行", "状态投影"]
draft: false
featured: false
series: "ORACT 架构全解"
---

**TL;DR：** 线上 Agent 最难排查的往往不是崩溃，而是偶发行为——大模型在第 15 步给出反常回答，或在第 20 步发起错误的工具调用。传统系统只留下零散日志，缺少完整的全状态历史切片，难以还原当时的上下文与决策条件。

ORACT 基于不可变 Event Journal 构建**无副作用 Playback 回放引擎（Effect-Free Playback）**。历史事件流被输入纯函数投影器，任意时刻的模型 Context 与内部状态都可被确定性重建，并支持单步时间旅行调试（Time-Travel Debugging）与在任意节点创建**会话分叉（Fork）**探索替代路径。

## 前言

Agent 的推理来自概率模型，执行却落在有副作用的真实系统上。线上事故的复现难点通常不在模型本身，而在于事故时刻的 System Prompt、上下文窗口、工具输入与状态机变量没有被完整保存。

ORACT 用不可变 Event Journal 保存全部状态变更，再用纯函数 Reducer 把事件流投影成任意时刻的快照。本文沿着回放引擎、会话投影与 Fork 三条链路，说明确定性重建成立的条件，以及它在哪些边界上会失效。

> **核心命题卡**
> - **核心问题**：线上 Agent 的偶发错误发生后，如何在不重放真实副作用的前提下，还原事故时刻的完整上下文与内部状态。
> - **核心判断**：把状态变更收敛为不可变事件追加，再用纯函数 Reducer 投影；回放只读 Journal、不触碰真实 I/O，Fork 只复制边界历史。
> - **适用边界**：事件日志完整且不可变、Reducer 无外部状态依赖、工具副作用已隔离或可对账；依赖未登记外部状态的路径无法确定性回放。
> - **跳读索引**：回放模型 → §1；接口与源码 → §2；会话投影 → §3；Fork 边界 → §4；判据反查 → 总结。

![ORACT 架构解密：无副作用 Playback 回放、会话投影与 Fork 分叉](../../../public/images/oract-journal-projection-playback-fork.svg)

> **图 1**：ORACT 以不可变 Journal 为唯一事实源，把回放、会话投影与 Fork 统一到同一条事件链上。

## §1 为什么零散日志无法支撑事故现场复现

传统排障通常是在日志平台翻看零散字符串。非结构化日志无法回答三个关键问题：事故时刻的 System Prompt 是什么、上下文窗口里有哪些变量、模型为何在那个节点做出该选择。

```mermaid
flowchart LR
    %% 不变量：回放只读 Journal 并执行纯函数 Reducer，禁止触发任何真实工具副作用
    subgraph Traditional["传统排障"]
        Log1["[INFO] User said deploy service"]
        Log2["[ERROR] Tool failed invalid syntax"]
        Lost["无法 1:1 复现事故现场"]
        Log1 -.->|"缺少完整 System Prompt"| Lost
        Log2 -.->|"缺少上下文窗口与变量"| Lost
    end

    subgraph ORACTPlayback["ORACT 纯函数回放"]
        EJ[(不可变 Event Journal)] --> Player["Playback 虚拟播放器"]
        Player -->|"逐事件喂入 Reducer"| Timeline["时间轴切片 Event 1..N"]
        Timeline --> View1["T1 完整 System Prompt 与状态机变量"]
        Timeline --> View2["T2 流式思考链与 Token 消耗"]
        Timeline --> View3["T3 工具输入与脱敏 Receipt"]
        Timeline --> Fork["从 T2 分叉出子 Run"]
    end
```

> **图 2**：传统日志缺少完整输入切片，ORACT 用事件流把任意时刻还原为可检验的快照。

两者的差别不在日志量，而在事实源。日志是副产物，可能丢字段、改格式或被采样；事件流是权威事实源，每个状态都能由前序事件重新推导。因此回放结果不依赖当时的进程内存，也不依赖事后补录的字符串。

## §2 无副作用回放引擎如何切断真实 I/O

复现线上 Run 时，绝不能把历史上的工具调用（如发送邮件、重启 Pod）在物理世界再执行一遍。ORACT 的 Playback 引擎因此把“状态推进”和“副作用执行”拆成两条路径。

![Oract 确定性事件日志重放与时光机分支构建流水线](../../../public/images/oract-journal-deterministic-replay-pipeline.svg)

> **图 3**：回放流水线只消费 Journal，真实副作用被留在执行侧。

```mermaid
sequenceDiagram
    %% 不变量：回放阶段只读取 Journal 并执行纯函数 Reducer，任何工具副作用都被禁止
    participant Dev as 开发者 / 自动化评测 CI
    participant PB as Playback 引擎
    participant Store as Journal 存储库
    participant Reducer as 确定性 Reducer

    activate Dev
    Dev->>+PB: 加载历史任务 RunID = "run-9988"
    PB->>+Store: 读取完整不可变事件流 []Event
    Store-->>-PB: 返回 N 个事件
    loop 单步推进 (Step by Step)
        PB->>+Reducer: Reduce(CurrentState, Event[i])
        Note over Reducer: 纯内存状态转移<br/>物理切断所有真实 I/O 与网络
        Reducer-->>-PB: 输出 SnapshotState[i]
        PB-->>Dev: 呈现该步骤的精确模型上下文与变量视图
    end
    deactivate PB
    deactivate Dev
```

> **图 4**：Playback 每一步只调用确定性 Reducer，网络与工具 I/O 在回放路径上被显式切断。

### 回放器接口与状态切片

```go
// observe/playback/verifier.go
package playback

import (
    "fmt"
    "github.com/MoreConsequence/oract/runtime/core"
)

type PlaybackSession struct {
    RunID     string
    Events    []core.Event
    Snapshots []core.RunState
    cursor    int
}

// 不变量：Snapshots 只由纯函数 Reduce 生成，构造函数不产生任何外部副作用
func NewPlaybackSession(events []core.Event) (*PlaybackSession, error) {
    session := &PlaybackSession{
        Events: events,
        cursor: 0,
    }

    // 初始化时预计算全量确定性状态切片
    var current core.RunState
    for _, event := range events {
        next, err := core.Reduce(current, event)
        if err != nil {
            return nil, fmt.Errorf("reducer integrity check failed at event %s: %w", event.ID(), err)
        }
        session.Snapshots = append(session.Snapshots, next)
        current = next
    }

    return session, nil
}

// 不变量：游标只读快照，越界时保持当前视图，绝不回写 Journal
func (p *PlaybackSession) StepTo(eventIndex int) core.RunState {
    if eventIndex < 0 || eventIndex >= len(p.Snapshots) {
        return p.Snapshots[p.cursor]
    }
    p.cursor = eventIndex
    return p.Snapshots[p.cursor]
}
```

构造函数一次性把全部事件折叠成快照切片，`StepTo` 只移动游标。这样单步调试的复杂度是 O(1)，代价是内存中保留全量快照；对长 Run 需要按事件容量做分页或惰性重算。

## §3 会话投影如何把事件流还原为标准消息

大模型需要的不是系统底层的状态机数据，而是符合 OpenAI / Anthropic 规范的标准 `[]Message` 结构。`agent/harness` 模块负责从 Journal 事件流中投影会话快照。

```go
// agent/harness/projection.go
package harness

import "github.com/MoreConsequence/oract/runtime/core"

type ConversationMessage struct {
    Role       string            `json:"role"`
    Content    string            `json:"content"`
    ToolCalls  []core.ToolCall   `json:"tool_calls,omitempty"`
    ToolCallID string            `json:"tool_call_id,omitempty"`
}

// 不变量：投影只做事件到消息的纯映射，顺序由事件流决定，结果可重复
func ProjectConversation(events []core.Event) []ConversationMessage {
    var messages []ConversationMessage

    for _, e := range events {
        switch evt := e.(type) {
        case *core.EventUserMessageAdded:
            messages = append(messages, ConversationMessage{
                Role:    "user",
                Content: evt.Content,
            })
        case *core.EventAssistantReplied:
            messages = append(messages, ConversationMessage{
                Role:      "assistant",
                Content:   evt.Text,
                ToolCalls: evt.ToolCalls,
            })
        case *core.EventToolFinished:
            messages = append(messages, ConversationMessage{
                Role:       "tool",
                ToolCallID: evt.InvocationID,
                Content:    string(evt.Receipt.RawOutput),
            })
        }
    }
    return messages
}
```

该函数没有外部状态依赖，相同的 `[]Event` 必然得到相同的 `[]ConversationMessage`。回放与线上执行因此可以共用同一套投影逻辑，测试无需拉起真实模型或外部集群。

## §4 时间旅行与会话分叉的边界

开发者在 Playback 中发现第 5 步的模型理解有偏差时，可以触发 **Session Fork**，从该边界复制历史并探索替代路径。

```go
// runtime/fork/service.go
package fork

import (
    "context"
    "time"
    "github.com/MoreConsequence/oract/runtime/core"
)

// 不变量：子 Run 只复制边界事件之前的不可变历史，父 Run 不被改写
func (s *ForkService) ForkRunAtEvent(ctx context.Context, sourceRunID string, boundaryEventID string) (string, error) {
    // 1. 截取父 Run 在该边界事件之前的所有不可变 Events
    events, err := s.journalStore.ReadUntil(ctx, sourceRunID, boundaryEventID)
    if err != nil {
        return "", err
    }

    // 2. 生成全新子 RunID 并克隆历史事件切片
    newRunID := core.GenerateRunID()
    if err := s.journalStore.AppendBatch(ctx, newRunID, events); err != nil {
        return "", err
    }

    // 3. 在子 Run 中追加 Fork 溯源元数据事件
    forkEvent := &core.EventForkCreated{
        ParentRunID:     sourceRunID,
        BoundaryEventID: boundaryEventID,
        ForkedAt:        time.Now(),
    }
    // 不变量：Fork 溯源事件只追加，不修改父 Run 的事件序列
    return newRunID, s.journalStore.Append(ctx, newRunID, forkEvent)
}
```

子 Run 继承父 Run 在分叉点之前的完整工作区上下文，并可在分叉点输入新提示词验证替代策略。父子 Run 各自追加事件，互不影响；代价是历史事件被复制，存储成本随分叉数量线性增长。

## §5 可迁移判据与复杂度债务

1. **不可变数据是可回放的前提**：只要存储层没有 `UPDATE` 和 `DELETE`，任意历史时刻都能由前序事件重建；一旦允许原地修改，回放就失去事实源。
2. **纯函数 Reducer 把测试压到内存**：回放不需要真实模型或外部集群，单元测试可以在纯内存中跑完数万步状态转移。
3. **分叉让策略对比建立在真实历史上**：从真实用户历史切片分叉出多条策略分支并行评测，比合成用例更接近线上分布，但会增加存储与评测调度成本。

## 总结与重点回溯

Playback 的价值不在于“看历史”，而在于把执行系统的每个状态都变成可重建、可比较、可分叉的纯函数结果。只要事件日志不可变、Reducer 不触碰外部 I/O，任意历史时刻都能被还原；一旦某条路径依赖未登记的外部状态，确定性回放立即失效。

Fork 则把“事后分析”推进到“事后实验”：同一条真实历史可以在不同策略下并行重跑，而父 Run 不被污染。但历史的不可变性、投影的纯度与副作用的隔离三者缺一不可。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 状态可由事件流重建 | Journal 完整追加且不可变；存在 UPDATE / DELETE 即失效 | §1、§2 | 图 1、图 2 |
| 回放不产生副作用 | Reducer 为纯函数，所有工具 I/O 被隔离 | §2、§3 | 图 4 |
| Fork 可独立演进 | 子 Run 只复制边界历史并追加溯源事件 | §4 | §4 代码切片 |

> **表 1**：三条工程判据及其成立前提与失效边界。

## 参考资料与延伸阅读

1. [Redux & Time-Travel Debugging 原理](https://redux.js.org/understanding/thinking-in-redux/glossary#time-travel)
2. [ORACT Observe & Playback 子系统源码](https://github.com/MoreConsequence/oract/tree/main/observe)
3. [Go Performance Optimization: Zero-Allocation Slice Projections](https://go.dev/blog/slices)
