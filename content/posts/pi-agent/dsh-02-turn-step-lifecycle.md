---
title: "DeepSeek Harness 架构解密（二）为何把 Turn 与 Step 拆成两个收敛域"
description: "深入拆解 DeepSeek Harness (dsh) 的执行引擎调度内核：Turn 与 Step 双层状态机循环、瀑布流 (Waterfall) 中间件拦截机制、agent/pre-step 动态提示词重写与工具并发执行流水线。"
publishedAt: "2026-08-24"
tags: ["DeepSeek", "Agent", "状态机", "生命周期", "系统设计"]
draft: false
featured: false
series: "DeepSeek DSH 架构全解"
---

**TL;DR：** 在自主 Agent 的运行时里，「单次大模型问答」与「一个任务目标的执行闭环」是两件事。DeepSeek Harness（`dsh`）在调度器内核 `packages/core/agent-loop` 中把二者拆成 **Turn** 与 **Step** 两层状态机。

**Step** 是一次原子操作，包含模型请求、工具并发执行与结果收集；**Turn** 则从接收外部输入开始，经历 0 到 $N$ 次 Step，直到 Agent 解决问题或无待办工作。

支撑这层拆分的是三样东西：洋葱模型式的**瀑布流（Waterfall）**中间件、区分抢占与暂存的**双级收件箱（Two-Tier Inbox）**，以及以独占屏障分段的工具并发流水线。它们让插件在不改核心循环的前提下接管提示词装配、预算熔断、并发调度与级联取消。

## 前言

讨论 Agent 调度时最常见的混淆，是把「模型又调了一次工具」和「这一轮任务结束了」当成同一层事件。前者是 Step，后者是 Turn。二者混写，日志里就看不出一次失败究竟发生在「模型拒绝继续」还是「任务尚未收敛」。

`dsh` 的处理是把两层显式建模，并在每个状态转移点留出中间件切口。本文按状态拓扑、收件箱、中间件契约、并发调度、工具管道五个断面拆开，回答每层各自保证什么、又把复杂度推给了谁。

> **核心命题卡**
> - **核心问题**：Agent 的执行闭环如何在不把插件逻辑写进核心循环的前提下，同时做到可打断、可收敛、可重放？
> - **核心判断**：`dsh` 用 Turn 与 Step 双层状态机分离「话题收敛」与「原子推进」，用 Waterfall 中间件把每次转移变成可拒绝的契约，用双级收件箱区分抢占与暂存，用独占屏障加保序回填让并发不牺牲可重放性。
> - **适用边界**：适用于由 harness 控制循环、工具结果会回填上下文的 Agent 运行时；单轮问答服务与不带工具调用的推理接口不涉及这套结构。
> - **跳读索引**：状态拓扑 → §1；收件箱语义 → §2；中间件契约 → §3；并发调度 → §4；工具管道 → §5；判据总表 → 总结。

---

## §1 Turn 与 Step 是两个收敛域，不是一个循环的两种叫法

在 `dsh` 中，调度驱动器 `ReactLoopAgent` 的状态流转如下图所示。

![DeepSeek Harness (DSH) 生命周期解密：Turn 与 Step 双层状态机与确定性收敛](../../../public/images/dsh-turn-step-lifecycle-state-machine.svg)

> **图 1**：实例生命周期只有三种 Phase，Turn 与 Step 的推进全部发生在 `running` 内部。

把生命周期压成一个判别联合字段，收益不在类型好看，而在于插件不必猜 Agent 当前在做什么：读到 `kind` 就能决定该抢占、该排队，还是该直接返回。

Turn 与 Step 的计数只在 `running` 内有效，这一点常被忽略。`idle` 与 `maintenance` 不持有 `step`，因此任何「当前第几步」的观测都必须先确认 `kind === 'running'`，否则读到的是上一个 Turn 的残留值。

### §1.1 Phase 用判别联合把生命周期压成三种可穷举状态

```ts
// packages/core/agent-loop/src/agent.ts
// 不变量：任一时刻只处于一种 Phase，不存在「正在运行又正在维护」的中间态
// 不变量：turn 与 step 计数只在 running 内有效，其余状态读到的是上一个 Turn 的残留
type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
      kind: 'maintenance';
      abort: AbortController;
      lastTurn: number;
      wakeRequested: boolean;
    }
  | {
      kind: 'running';
      abort: AbortController;
      turn: number;
      step: number;
      wakeRequested: boolean;
    };
```

- **`idle`**：无活动任务，挂起等待 Inbox 唤醒；
- **`maintenance`**：执行会话整理（快照压缩、数据迁移），仍接受 Wake 信号并平滑打断；
- **`running`**：推进具体的 Turn 与 Step 循环，持有当前 Turn 级别的 `AbortController`。

把可打断能力放进状态，而不是留在循环外，意味着会话维护期也不是一个不可打断的黑洞。

![DSH Turn 与 Step 生命周期时序：流式解析、Tool 派发与事件原子落盘](../../../public/images/dsh-turn-step-state-transition-timing.svg)

> **图 2**：一次 Step 内的流式增量、工具派发与事件落盘共享同一条取消信号。

## §2 双级收件箱把打断与补充拆成两条互不阻塞的入口

用户经常在 Agent 流式打字或执行长工具时追加一句话，后台任务（如构建完成）也可能需要注入上下文。

把两者塞进同一个队列会得到两种失败：新输入被长工具堵住，或者碎片信息打断模型正在进行的推理。`dsh` 的解法是按「是否值得打断」把入口一分为二。

```mermaid
flowchart LR
    UserInput["用户新发送的紧急消息"] -->|"inbox.wake(msg)"| WakeQueue["1. Wake 队列（立即抢占）"]
    BgNotification["后台异步通知 / 临时环境切片"] -->|"inbox.inject(ctx)"| InjectQueue["2. Injected 上下文队列（暂存）"]

    WakeQueue -->|"触发 AbortSignal / 唤醒 IDLE Agent"| ReactLoop["ReactLoopAgent 核心调度器"]
    InjectQueue -->|"静默等待下一个 Step Boundary"| StepBoundary["Step 边界顺带装配"]
```

> **图 3**：两个队列的差别不在优先级，而在是否被允许作用于当前正在执行的 Step。

### §2.1 Wake 抢占当前 Step，Injected 只等下一个边界

| 消息类型 | 入口方法 | 对当前 Step 的影响 | 生效时机 |
| --- | --- | --- | --- |
| Wake | `inbox.wake(msg)` | 向 `stepSignal` 发出取消，截断当前输出 | 立即，或唤醒 `idle` 状态的 Agent |
| Injected | `inbox.inject(ctx)` | 不打断流式输出 | 下一个 `agent/pre-step` 阶段 |

> **表 1**：分界判据不是消息重不重要，而是它是否必须立刻影响模型的下一次思考。

用户在等待时补充的约束属于前者；后台日志、环境切片属于后者。`wake` 的代价是当前 Step 的输出被截断，已消耗的 token 不会退回；`inject` 的代价是信息延迟一个 Step 才进入上下文。两种代价都不免费，区别只在由谁承担。

## §3 Waterfall 中间件在每次状态转移前留出可拒绝的切口

生命周期钩子有两种常见形态。发布/订阅注册监听器，注册方拦不住后续；Waterfall 让每个中间件拿到 `next`，可以在调用下游之前改写参数或直接短路。

`dsh` 在 `agent/pre-step` 上选择了后者。Step 真正发起前，所有挂载插件按注册顺序组成一条洋葱链，每一层都必须返回一个 `PreStepDecision`。

```ts
// packages/core/agent/src/types.ts
// 不变量：裁决只有 reject 与 enter 两种结果，不存在「部分放行」的灰色地带
export type PreStepDecision =
  | { kind: 'reject'; reason: string }
  | { kind: 'enter'; messages: UserMessage[]; assembly: PromptAssembly };
```

```ts
// 插件拦截示例：Token 配额保护插件
ctx.on('agent/pre-step', async (args, next) => {
  const currentCost = await ctx.telemetry.getSessionCost(args.agent.sessionId);
  if (currentCost > MAX_BUDGET_LIMIT) {
    // 不变量：超预算时必须短路，不进入模型，也不产生空白 Step
    return { kind: 'reject', reason: 'Session budget exceeded.' };
  }

  // 不变量：放行必须调用 next，否则下游中间件与真正的模型请求都不会执行
  return next(args);
});
```

| 维度 | Pub/Sub 事件 | Waterfall 中间件 |
| --- | --- | --- |
| 控制权 | 监听者无法阻止后续处理 | 每层可在调用 `next` 前短路 |
| 返回契约 | 无统一结构 | 必须返回决策对象 |
| 执行顺序 | 通常不保证 | 注册顺序固定为洋葱链 |

> **表 2**：把钩子从「通知」改成「契约」，代价是每层都要返回合法决策，收益是拒绝行为可被调度器理解。

### §3.1 agent/pre-step 的裁决只有拒绝与放行两种结果

`reject` 的语义是「这一步不进入模型」，调度器随后关闭当前 Turn。它不会留下一个空 Step，日志里也就没有需要解释的空白。

`enter` 的语义更宽松：中间件可以替换 `messages`，也可以补一段 `PromptAssembly`。提示词装配、预算熔断、权限审查因此都能挂在这一层，而核心循环只认决策对象。

## §4 工具并发以独占屏障分段，结果按模型顺序回填

模型一次回复可能同时给出多个工具调用：两个读文件、一次 Git 提交、再读一个文件。全并行会让提交与读取竞争，全串行又浪费 I/O 重叠窗口。

`packages/core/agent-loop/src/tool-calls.ts` 用一张工具声明表把这两端接起来，形成混合并发调度器。

```mermaid
flowchart LR
    Calls["模型输出 [read_file(a), read_file(b), git_commit(), read_file(c)]"] --> Classifier["1. 并发模式动态判定"]
    Classifier --> G1["Group 1 并行 read_file(a) / read_file(b)"]
    G1 --> Barrier["2. 遇到独占工具，排空前序并发"]
    Barrier --> G2["3. 串行执行 git_commit()"]
    G2 --> G3["4. 放行后续并行组 read_file(c)"]
```

> **图 4**：独占工具把一次批量调用切成若干并发段，段与段之间强制排空。

### §4.1 三条调度规则共同保证吞吐与可重放

| 规则 | 约束对象 | 保证 |
| --- | --- | --- |
| Exclusive 独占屏障 | 状态突变、Git 提交、Shell 执行类工具 | 前序并行任务全部收敛后才串行执行 |
| Model-Ordered 结果保序 | Session Log 的 `tool/result` 写入顺序 | 乱序到达的结果按模型原始顺序回填 |
| 合成取消回执 | 收到取消信号时尚未派发的工具 | 写入 `TOOL_ABORTED_BEFORE_DISPATCH`，日志拓扑完整 |

> **表 3**：三条规则分别约束派发、落盘与取消，缺任一条都会破坏重放时的确定性。

最容易抄错的是第二条。回填顺序由模型原始调用序号决定，而不是由完成时间决定。一旦按完成顺序写日志，同一段会话重放时工具结果与调用的对应关系就会错位。

合成回执则是取消路径的兜底。已派发的工具等待排空，未派发的工具不再启动，但日志里仍要为它们留下位置。没有这一步，Session 日志中的调用数与结果数会对不上。

## §5 三段式工具管道把权限、执行与脱敏切成三个阶段

工具执行不是一个函数调用。它至少要过三道关：权限与审批、实际执行、输出治理。把三者写进同一个函数，任何一道关卡的策略变化都会改到执行语义。

```ts
// packages/core/tools/src/pipeline.ts 核心执行流
export async function runToolPipeline(
  ctx: Context,
  input: ToolExecutionInput,
  signal: AbortSignal
): Promise<ToolExecutionResult> {
  // 不变量：pre-execute 返回 blocked 时流程立即结束，绝不进入 execute
  // 1. tools/pre-execute: 权限校验、HITL 人工审批、参数防注入过滤
  const preResult = await ctx.waterfall('tools/pre-execute', { input, signal });
  if (preResult.blocked) {
    return { isError: true, output: `Tool call blocked: ${preResult.reason}` };
  }

  // 2. tools/execute: 派发给具体的 Provider (本地系统 / Linux 沙箱 / 远程 RPC)
  const execResult = await ctx.waterfall('tools/execute', { input: preResult.input, signal });

  // 不变量：post-execute 只治理已拿到的结果，不改变执行是否发生
  // 3. tools/post-execute: 超大输出截断 (Spill 转移)、敏感凭据脱敏清洗
  const postResult = await ctx.waterfall('tools/post-execute', { result: execResult, signal });

  return postResult.result;
}
```

三段之间的边界是决策点，不是日志点。`pre-execute` 返回 `blocked` 时流程直接结束；`execute` 决定请求发往本地系统、Linux 沙箱还是远程 RPC；`post-execute` 只处理已经拿到的结果，负责截断与脱敏。

这样拆开之后，新增一个审批策略只需注册一个 `tools/pre-execute` 中间件，不必改 `runToolPipeline` 本身。

## 总结与重点回溯

回到开头的问题：一次 Agent 运行里，「又调了一次工具」和「这一轮结束了」必须由不同层判定。`dsh` 把前者交给 Step，把后者交给 Turn，再用 Waterfall 把每个转移点开放给插件。

这套结构的代价是状态与契约变多：每个中间件都要返回合法决策对象，每个工具都要声明并发模式，取消路径必须补齐合成回执。换来的收益是核心循环不再需要为具体策略开洞。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 源码锚点 |
| --- | --- | --- | --- |
| Turn 与 Step 必须分层判定 | 只要模型能连续要求工具调用，单层循环就无法区分「继续干活」与「话题结束」 | §1 | 图 1、`agent.ts` 的 `Phase` |
| 中断能力应建模为状态 | 维护期同样需要可打断，否则 Wake 在 `maintenance` 期间会丢失 | §1 | 图 2 |
| 抢占与暂存必须分队列 | 同一队列会让长工具阻塞新输入，或让碎片信息打断推理 | §2 | 图 3、表 1 |
| 状态转移点应是可拒绝的契约 | 纯 Pub/Sub 无法表达「这一步不进入模型」 | §3 | 表 2、`PreStepDecision` |
| 并发调度以独占工具分段 | 状态突变类工具与前序并行任务竞争时，结果不可重放 | §4 | 图 4、表 3 |
| 结果回填按模型原始顺序 | 按完成顺序落盘会让重放时的调用与结果错位 | §4 | `tool-calls.ts` |
| 取消必须补齐合成回执 | 未派发工具若不留记录，日志中的调用数与结果数不相等 | §4 | `TOOL_ABORTED_BEFORE_DISPATCH` |
| 工具管道按阶段拆分 | 权限、执行、治理混写会让策略变化污染执行语义 | §5 | `runToolPipeline` |

> **表 4**：八条判据与各自的成立前提，可按正文位置反查对应图表与源码锚点。

想验证这套结构，可以从三处入手：给 `agent/pre-step` 挂一个永远返回 `reject` 的插件，看 Turn 是否干净收敛；把一个只读工具误声明为 `exclusive`，观察吞吐如何退化；在工具执行中途触发取消，核对日志中调用与结果的数量是否相等。

## 参考资料与延伸阅读

1. [DeepSeek Harness Agent Loop 源码实现](https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/core/agent-loop)
2. [Reactive State Machine Patterns for Autonomous Agents](https://martinfowler.com/articles/patterns-of-distributed-systems/)
3. [Concurrency in TypeScript: Promises, Cancellation, and Task Draining](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)
