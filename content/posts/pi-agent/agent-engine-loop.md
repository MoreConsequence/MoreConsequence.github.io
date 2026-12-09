---
title: "Agent 不会自己停，805 行循环里的三个终止闸门"
description: "读 Pi 的 agent-loop.ts（805 行）回答 Agent 的核心工程问题：循环如何收敛、模型喋喋不休时谁叫停、输出截断和工具失败怎么处理、为什么「全部工具都要求停」才停。"
publishedAt: "2026-08-20"
updatedAt: '2026-12-07'
tags: ["Agent", "架构", "开源"]
draft: false
featured: false
series: "Agent 的方方面面"
---

**TL;DR：** 把 Agent 想成「会思考的对话」会漏掉最关键的工程面：它其实是一个循环，且**这个循环没有天然的终点**——模型每轮都能要求再调用一次工具，谁是闸门？

Pi 的答案在 [`packages/agent/src/agent-loop.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts)（805 行，@b23741269 复测；08-20 首测为 796 行）里：外层 turn 循环 + 内层工具执行循环，三个终止闸门把它收敛。

三个闸门分别是：**错误/中止立即终止**、**输出被截断则整批工具调用作废重发**、**只有一批工具结果全部声明 `terminate: true` 才提前停**。本文把三个闸门和一个关键细节（并行工具批如何保持结果顺序）逐行讲透。

## 前言

在终端里跑一次问答很容易：用户发一句话，模型回一句话，会话就结束。但 Claude Code、Codex、Pi 这类 Coding Agent 的真正形态不是「会思考的对话」，而是一条消息流水线外再套一层循环——模型每轮都可以要求调用工具，工具结果回填后模型继续回复，直到它「决定」不再调用。

问题在于，这个「决定」没有任何机制保证一定会发生。模型可以在收尾前无限次要求工具调用，也可能返回一个被 token 上限截断、参数静默不全的调用。于是每个 Agent harness 的第一工程问题不是提示词怎么写，而是：**这个循环靠什么条件收敛，失败时由谁叫停？**

> **核心命题卡**
> - **核心问题**：当模型本身不保证停止时，Agent 的 turn/工具循环靠哪些结构化闸门收敛，失败与截断又如何不把可疑状态写回上下文？
> - **核心判断**：Pi 把收敛职责从模型手里收回 harness：错误与中止立即终止，输出截断则整批工具调用作废重发，只有一批工具结果全部声明 `terminate: true` 才提前收工；并行工具批仍按调用顺序回填，保证上下文可复现。
> - **适用边界**：适用于由 harness 控制循环、工具结果会回填上下文的 Agent 运行时；纯单轮问答或不带工具调用的推理服务不涉及这套闸门。
> - **跳读索引**：循环为何没有天然终点 → §1；双层收敛域 → §2；三个终止闸门 → §3；并行批的顺序保真 → §4；事件流与四种前端 → §5；判据总表 → 总结。

---

## §1 对话只是表象，Agent 的核心是没有天然终点的循环

![图 1 · Agent 不会自己停：805 行 Harness 循环里的三个终止闸门与防死循环机制](../../../public/images/pi-agent-loop-three-termination-gates.svg)

> **图 1**：Agent 的 turn 数由模型自己决定，harness 必须在循环内部用错误、截断与 terminate 三道闸门接管收敛权。

这一层循环就是 harness 与「聊天机器人」的分界线。聊天机器人只有一个 turn；Agent 的 turn 数由模型自己决定，**模型在收尾前没有任何机制保证它一定会停**。所以每个 Agent harness 的第一工程问题不是「提示词怎么写」，而是：**这个循环靠什么条件收敛？**

Pi 把答案收进一个文件：`agent-loop.ts` 共 805 行（2026-08-23 复测 @b23741269；首篇基线 796 行 @5cd93f6），注释第一行就标明了设计定位——「循环内部统一用 AgentMessage，只在 LLM 调用边界转换为 Message」。

## §2 双层循环把「干活」与「换话题」拆成两个收敛域

`runLoop`（行 155-275）是唯一的主函数，结构是嵌套的两个 `while`。外层循环只做一件事：当内层收敛后，检查有没有排队中的后续消息（用户趁 Agent 干活时追加的指令），有就继续下一轮，没有就发出 `agent_end`。

```ts
// agent-loop.ts 骨架（节选，行 155-275 的逻辑主干）
while (true) {                                    // 外层收敛域：一个 turn 只处理一个话题
  let hasMoreToolCalls = true;
  while (hasMoreToolCalls || pendingMessages.length > 0) {   // 内层收敛域：工具批不收敛就不退出
    // 不变量：每轮先注入排队消息（steering messages），用户追加指令不会被丢弃
    // 步骤：streamAssistantResponse 把上下文与工具定义交给模型，流式收回复
    // 不变量：回复含 toolCall 时，length 截断整批作废；否则 executeToolCalls 并行执行并回填
    // 不变量：hasMoreToolCalls 只由 executedToolBatch.terminate 的全体一致性决定
    // 钩子：turn_end 后 prepareNextTurn 可换模型，shouldStopAfterTurn 可在 turn 边界优雅停止
  }
  // 内层收敛后才允许换话题：检查 follow-up 消息，没有就 break 到 agent_end
}
```

这个双层结构本身就是设计声明：**「干活」（工具调用循环）和「换一次话题」（turn）是两个不同的收敛域**。一个 turn 内模型可以连续调用十次工具而不算「间断」；只有工具不再被要求，话题才真正结束。

## §3 三个终止闸门：错误立即退场、截断整批作废、全体确认才收工

内层循环的每一次迭代都由模型回复的 `stopReason` 和工具结果共同决定走向。三个闸门分别对付三种停不下来的方式。

**闸门一：error / aborted，立即终止，不补救。** 行 196-200：只要模型回复的 `stopReason` 是错误或被 AbortSignal 中止，立刻发 `turn_end` + `agent_end` 并 `return`。没有重试、没有降级——循环是「检查点之后可重跑」的设计，状态全部在 context 里，所以失败时优雅退场比重试更省事（这正是本系列 04 篇会话持久化的前提）。

**闸门二：length 截断，整批工具调用作废重发。** 行 212-214 是最容易被忽略、也最值得抄回自己项目的一处：如果 `stopReason === "length"`（输出撞上 token 上限被截断），模型这条消息里的**所有**工具调用不会被执行，而是全部返回一个错误结果：「响应撞到输出上限，参数可能不完整，请重新发出完整的工具调用」（`failToolCallsFromTruncatedMessage`，行 390 起）。

为什么这么狠？源码注释给出了原因：流式工具调用的参数在结束时经过 JSON 修复解析，**截断的消息可能产生「能解析、能通过 schema 校验、但内容静默不全」的参数**。执行这种调用比拒绝它还危险——`edit` 的位置参数截断一半，可能改错文件而不是报错。宁可让模型重来，也不执行可疑参数。

这是「fail-safe」优于「fail-fast」的实例：对不完整输入，整批作废比最准的猜测更安全。

**闸门三：terminate，只有「全部」都要停才停。** 这是收敛规则里反直觉的一条（`shouldTerminateToolBatch`，行 591 起）：

```ts
function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
  // 不变量：空批不算收敛；只有本批每个结果都声明 terminate 才允许提前停止
  return finalizedCalls.length > 0 && finalizedCalls.every((f) => f.result.terminate === true);
}
```

单个工具可以在结果里声明 `terminate: true`，但它只对「本批全部结果都声明 terminate」生效。为什么不是「任一工具想停就停」？因为工具并行执行（见 §4），若某两个工具成功、第三个工具返回 `terminate`，任一即停会让前两个的结果白跑；而「全部都要停」意味着模型这轮要求的所有事都办完了，停得干净。

这条规则也和闸门一形成对照：**错误会立即终止（状态可能没办完），成功则要全体确认才收工。** 再加上 `config.shouldStopAfterTurn` 钩子（行 247-257）允许 harness 在某个完整 turn 结束后优雅停止，终止语义其实有四层。

但核心判断记住一个就够：**让模型决定「还要不要再做」，让 harness 决定「能不能信任这次尝试」。**

![图 2 · Agent 级联取消与 AbortSignal 传播机制：用户主动打断与子任务清理](../../../public/images/agent-loop-cancellation-abort-signal-flow.svg)

> **图 2**：用户的一次中止如何沿父子任务级联，把正在执行的工具与退避等待一并解锁。

## §4 工具批默认并行，但结果必须按调用顺序回填

一个消息里可以带多个工具调用。执行策略（`executeToolCalls`，行 420 起）默认并行，唯一例外是全局 `toolExecution: "sequential"`，或某个工具声明了 `executionMode: "sequential"`（比如 `git` 系列命令之间有依赖）。

并行路径（`executeToolCallsParallel`，行 498 起）有个容易做错的细节：**结果回填必须保持调用顺序**。实现方式是先把所有调用「准备」好（`prepareToolCall`：查工具定义 → schema 校验参数 → 跑 `beforeToolCall` 钩子），把真正要执行的项包装成 thunk，`Promise.all` 并发跑完，再按原数组顺序逐个把结果写入上下文。

模型侧看到的工具结果永远和它发出的调用顺序一致，即使某个工具实际先返回。顺序一致性是上下文可复现的基础——模型依赖「第 N 个结果对应第 N 个调用」来推理下一步。

每个工具执行还带两个钩子：`beforeToolCall` 可以 `block`（携带 reason，甚至 `terminate`），是权限门禁/路径保护的挂点（0.84 系列扩展示例里的 permission-gate、protected-paths 就是用它实现的）；`afterToolCall` 可以改写结果内容、用量和 terminate 标记（行 724-751）。

**权限策略不是散落在工具代码里，而是统一钩在循环上**——这是「刻意不做权限弹窗」却能由扩展补上的关键（08 篇展开）。

## §5 事件流既是循环的观测面，也是所有前端的唯一事实源

循环每一次「心跳」都通过 `emit` 发出事件，覆盖 agent、turn、message、tool_execution 四个生命周期。interactive 模式、`--mode json`、RPC、SDK 四种运行方式全部是「订阅这个事件流」的不同客户端（行 25 的 `AgentEventSink`）。

| 生命周期 | 事件 | 观测内容 |
| --- | --- | --- |
| Agent | `agent_start` / `agent_end` | 整个运行开始与结束；`agent_end` 同时关闭 EventStream |
| Turn | `turn_start` / `turn_end` | 一次用户可见的对话轮次 |
| Message | `message_start` / `message_update` / `message_end` | 模型输出的流式增量与最终消息 |
| Tool execution | `tool_execution_start` / `tool_execution_update` / `tool_execution_end` | 每个工具调用的开始、增量与结果 |

> **表 1**：事件流按四个生命周期分层；所有前端与扩展消费的是同一份事件序列。

这个设计让「Agent 在干什么」成为一等公民而不是日志：TUI 每次重绘、脚本每次 `jq` 过滤、扩展每次注入，读的都是同一份事件流。`agentLoop` 返回的 `EventStream` 以 `agent_end` 事件作为流结束标志（行 145-150）——**循环的终点就是事件流的终点**，两个概念在边界上重合。

## 总结与重点回溯

回到开头的命题。这个 805 行的文件回答了「Agent 怎么停下来」的完整答案，而答案不是「模型说停就停」：错误要立刻停，截断要作废重来，成功要全体确认；工具并行跑但结果必须按序；循环的每一步都有钩子可以让外部策略介入。

**stopReason 是模型的，闸门是 harness 的。** 下表把全文判据收敛成可复查的锚点，方便从结论反查正文与源码。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码文件 |
| --- | --- | --- | --- |
| 循环必须有独立于模型的终止闸门 | 只要模型能在收尾前要求工具调用，就不能假设它会自行停止 | §1、§3 | 图 1、`agent-loop.ts` |
| 外层 turn 与内层工具批是两个收敛域 | 内层只判断「活干完没有」，外层才判断「话题是否继续」 | §2 | `agent-loop.ts:170/174` |
| 错误与中止必须立即终止，不重试 | 状态全在 context，检查点后可整轮重跑；重试会延长不可控状态 | §3 | `agent-loop.ts:196-200` |
| 输出截断时整批工具调用作废 | 半截参数可能「能解析但不完整」，schema 校验无法兜底 | §3 | `agent-loop.ts:212-214`、`failToolCallsFromTruncatedMessage` |
| 只有本批全部 terminate 才提前停 | 并行批中存在成功与 terminate 混合时，任一即停会丢结果 | §3 | `shouldTerminateToolBatch` |
| 并行工具结果必须按调用顺序回填 | 模型依赖「第 N 个结果对应第 N 个调用」；乱序会破坏可复现性 | §4 | `executeToolCallsParallel` |
| 事件流是循环与所有前端的唯一事实源 | 四种运行方式都只订阅事件；`agent_end` 同时是循环终点 | §5 | 表 1、`AgentEventSink` |

想亲手验证，可以在 clone 里做三件事：把 `executeToolCallsParallel` 中按序回填的那段（行 540-548）改成乱序，跑测试看哪条断言失败；给 `beforeToolCall` 加一个永远 `block` 的钩子，观察 `terminate` 如何让循环收工；数一遍 `emit` 的调用点，核对事件类型没有遗漏。

## 参考资料

- `packages/agent/src/agent-loop.ts`（805 行 @ b23741269，2026-08-23 复测；796 行 @ 5cd93f6 基线）。
- 全系列实测数字存档于本仓库 `evidence/agent-engine-series/2026-08-23-local/`。
- `AgentTool.execute` 的抛错约定与 `AgentToolResult.terminate` 语义：`types.ts` 行 66-68 注释。
- Pi 扩展示例中的权限门禁挂点：`packages/coding-agent/examples/extensions/permission-gate.ts`（07 篇展开）。
