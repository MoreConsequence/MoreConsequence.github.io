---
title: "Coding Agent 投机式后台上下文压缩的门禁、锁交接与代际栅栏"
description: "基于 openai/codex @ 702e20e7 的 async_compaction.rs 与 compact_remote_v2.rs，拆解投机式后台上下文压缩如何在阈值到达前预启动，并用五重门禁、锁内令牌登记、代际栅栏与模型回退预算守住并发正确性。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "上下文压缩", "异步并发", "Codex", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Coding Agent 投机式后台上下文压缩的门禁、锁交接与代际栅栏

**TL;DR：** 上下文压缩不必等到窗口真正耗尽才在关键路径上执行。Codex 的投机式后台压缩在阈值附近提前生成候选，前台回合继续推进；代价是三个并发正确性条件必须同时成立：哪些会话有资格投机、锁在何处释放、候选跨代后还能否采纳。源码用五重 `enabled()` 门禁、锁内 `capture_background_input` 与 `tasks.token()` 登记、以及 `generation == history_version()` 的栅栏逐层收口，并接受被丢弃候选已经计费的现实。

## 前言

长程 Coding Agent 的上下文窗口不是一次性预算，而是随工具调用持续增长的账本。压缩发生得越晚，前台回合越容易在真正需要推理时撞上长度上限；压缩发生得越早，又会在还没必要时消耗一次昂贵的摘要请求。投机式后台压缩把这件事从关键路径挪到阈值附近：先把候选算出来，等前台真的需要时直接取用。

难点不在发起请求，而在并发正确性。后台任务与前台回合共享会话状态，候选又可能跨越若干轮历史变更才被消费；门禁、锁顺序或代际校验只要有一处松动，就会出现重复压缩、shutdown 漏等任务，或把过期候选写回历史。Codex 把这三类风险分别交给启用门禁、锁交接协议和代际栅栏处理。本文的源码锚点固定为 `openai/codex @ 702e20e7`，行号均以 evidence-manifest 登记为准。

> **核心命题卡**
> - **核心问题**：如何在不阻塞前台回合的前提下提前生成上下文压缩候选，并保证候选在跨轮消费时仍然属于当前历史？
> - **核心判断**：投机压缩的正确性不取决于摘要模型，而取决于三个并发边界：启动前用 `enabled()` 过滤不适用场景，锁内先登记 `tasks.token()` 再释放锁，消费时用 `generation == history_version()` 拒绝过期候选。
> - **适用边界**：仅适用于启用 `RemoteCompactionSupport::V2`、允许自动压缩且未启用 `Feature::TokenBudget` 的会话；`PreTurn` 阶段必须等前台建立 Model Pin；被丢弃的候选不会退还已计费 usage。
> - **跳读索引**：成本转移 → §1；启用门禁 → §2；锁交接 → §3；代际栅栏 → §4；远程保留预算与模型回退 → §5；失效边界 → §6；重点回溯 → 文末。

---

## §1 投机压缩把摘要请求前移到阈值附近而不阻塞前台

上下文压缩本质上是一次远程摘要调用：读取当前历史、生成摘要、再决定保留哪些消息。若等到窗口耗尽才同步执行，前台回合会被网络往返和摘要生成阻塞；若每轮都执行，又会把大量尚未达到阈值的会话拖入无谓开销。投机式后台压缩选择在两者之间插入一个提前量。

| 方案 | 触发时机 | 前台阻塞 | 无效请求 | 并发复杂度 |
| --- | --- | --- | --- | --- |
| 同步压缩 | 窗口耗尽或压缩到期 | 是，等待摘要完成 | 低 | 低 |
| 每轮压缩 | 每个回合结束 | 否，但请求量大 | 高 | 中 |
| 投机压缩 | 阈值附近预启动 | 否，候选可撤销 | 中，丢弃候选仍计费 | 高，需要门禁、锁交接与代际栅栏 |

> **表 1**：投机压缩用并发复杂度换取前台不阻塞，并用可撤销候选把无效请求限制在阈值附近。

触发条件由两组信号构成。`PostTurn` 阶段要求 `turn_end_compaction_threshold_reached` 为真；同时还要满足 `active_context_tokens * 100 >= limit * async_compaction_threshold_percent`。把百分比写成整数乘法，而不是先做除法，是为了让边界比较只依赖整数运算，避免浮点舍入把临界值推向错误的一侧。

此外，`sess.work_budget().is_exhausted()` 与 `token_limit_reached` 会先行短路：预算已经耗尽或 Token 上限已经触达时，继续发起后台压缩只会增加一次注定被丢弃的远程请求。

这套触发逻辑的关键不是“更早”，而是“可撤销”。候选在后台生成后并不立即改写历史；它先进入 `AsyncCompactionState.result` 的 oneshot 通道，等前台在 `take_ready` 轮询或 `wait_for_pending` 等待时才决定是否采纳。提前量因此不会直接改变会话语义，只会改变候选可用的时间。

`AsyncCompactionState` 把四个协作对象放在同一状态里，便于把生命周期约束集中审计：

- `last_attempt`：最近一次 `CompactionAttempt`，用于去重。
- `result`：`Option<oneshot::Receiver<Box<BackgroundCompactionCandidate>>>`，候选的接收端。
- `tasks`：`TaskTracker`，跟踪后台任务。
- `shutdown_cancellation`：关闭取消令牌（`CancellationToken`）。

---

## §2 enabled() 用五重门禁把不适用场景挡在启动之前

![图 1 · 投机压缩启动前的五重门禁与阈值判定](/images/codex-async-compaction-gates.svg)

> **图 1**：五重 `enabled()` 门禁先过滤不适用会话，`PreTurn` 再等待前台完成 Model Pin，随后才进入百分比阈值与 `CompactionAttempt` 去重。

门禁的第一层是特性与权限，而不是阈值。`enabled(sess, turn_context)` 要求 `Feature::AsyncCompaction` 已启用、`sess.allows_auto_compaction()` 为真、不是（`Feature::AsyncCompactionRootOnly` 且 `is_non_root_agent()`）、`Feature::TokenBudget` 未启用，并且 `RemoteCompactionSupport::V2` 可用。五条条件之间是与关系，任何一条为假都不会创建投机尝试。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 1：五重门禁全部为真，才允许创建投机尝试。
fn enabled(sess, turn_context) -> bool {
    Feature::AsyncCompaction
        && sess.allows_auto_compaction()
        && !(Feature::AsyncCompactionRootOnly && is_non_root_agent())
        && !Feature::TokenBudget
        && RemoteCompactionSupport::V2
}
```

把 RootOnly 与 TokenBudget 放在启动前过滤，而不是在后台任务里再判断，有一个直接收益：不适用场景不会先占用 `TaskTracker`、oneshot 通道和一次远程请求，再在更深层被丢弃。门禁越靠前，浪费的路径越短。

第二层是阶段门禁。`maybe_start` 在 `CompactionPhase::PreTurn` 下遇到 `turn_state.is_none()` 会直接返回，让前台先建立后端的 Model Pin。manifest 把这一等待解释为让前台先钉住后端模型；因此 `PreTurn` 在 `turn_state.is_none()` 时不会进入 `CompactionAttempt` 的构造。

第三层才是阈值与去重。阈值通过后，`maybe_start` 在 `sess.state.lock().await` 内构造 `CompactionAttempt`，把 `history_version`、`model_slug`、`compaction_hash` 与 `auth_owner` 四个字段写入 `last_attempt`。四元组一致时，这次启动被视为同一次尝试，不重复发起。

---

## §3 锁内只做捕获与令牌登记而把异步等待留在锁外

![图 2 · 锁内捕获与令牌登记如何安全交接给后台任务](/images/codex-async-compaction-lock-handoff.svg)

> **图 2**：临界区先完成 `capture_background_input` 与 `tasks.token()` 登记，解锁后才 `await prepared_input` 并 spawn 后台任务；shutdown 通过 `close` 与 `wait` 收敛已登记任务。

锁的持有时间决定了这段代码的并发形状。`maybe_start` 在 `sess.state.lock().await` 内做两件事：调用 `capture_background_input` 捕获后台压缩所需输入；执行 `launch = tasks.token()` 把即将派生的后台任务登记到 `TaskTracker`。随后写入 `last_attempt` 并创建 `oneshot::channel()`，再释放锁。

`prepared_input.await` 被刻意留在锁外。预处理是异步等待；把它放在锁外，会话状态锁就不会跨越这个等待点，其他需要读写会话状态的路径也不必排队等一次后台压缩的准备工作完成。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 2：tasks.token() 必须在 state 锁释放之前登记。
let mut state = sess.state.lock().await;
capture_background_input(/* 捕获后台压缩所需输入 */);
let launch = tasks.token();
// launch 令牌保持存活，直到后台任务派生完成。
state.last_attempt = Some(CompactionAttempt {
    history_version,
    model_slug,
    compaction_hash,
    auth_owner,
});
let (tx, rx) = oneshot::channel();
state.result = Some(rx);
drop(state);

// 不变量 3：prepared_input 的等待留在锁外，前台继续推进。
let prepared_input = prepared_input.await;
tasks.spawn(run_background_compaction(prepared_input, tx));
```

### 令牌登记是 shutdown 与 spawn 之间的顺序栅栏

任务令牌的登记顺序是这段代码最容易被忽略的细节。manifest 明确记录：`tasks.token()` 必须在解锁之前完成，否则 shutdown 可能在 `capture_background_input` 与 `tasks.spawn` 之间完成 `close` 与 `wait`，导致刚派生的后台任务没有被等待。令牌不是资源计数器的装饰，而是 shutdown 与 spawn 之间的顺序栅栏。

`AsyncCompactionState` 把 `tasks` 与 `shutdown_cancellation` 放在同一状态对象里，使这条顺序关系可以被集中审计。关闭路径执行 `tasks.close(); tasks.wait().await`，先停止接收新任务，再等待已经登记的任务收敛；只要 token 的获取发生在解锁前，`close` 就不会漏掉随后 spawn 的任务。

---

## §4 代际栅栏决定候选能否成为新历史

![图 3 · 候选采纳与丢弃的 oneshot 三态与代际栅栏](/images/codex-async-compaction-adopt-discard.svg)

> **图 3**：`take_ready` 对 oneshot 执行 `try_recv`，`Empty` 回填等待下一轮，`Closed` 直接返回，`Ok` 候选只有在 `generation` 等于 `history_version()` 时才被采纳。

后台候选生成时，前台可能已经推进了若干轮。候选携带的是发起时刻的 `prefix.generation`；采纳时必须与 `state.history.history_version()` 比较。两者相等，说明候选基于当前历史，可以通过 `then_some(candidate)` 进入采纳路径；不相等，说明历史已经变化，候选只能被静默丢弃。

`take_ready` 的三态处理同样是为了避免运行时错误。`result.try_recv()` 返回 `Empty` 时，接收端被放回 `result`，等下一次轮询；返回 `Closed` 时，直接返回 `None`，因为 `try_recv` 已经消费了关闭态，再 await 同一个 receiver 会 panic；只有 `Ok(candidate)` 才进入代际比较。这个分支不是防御式冗余，而是 oneshot 语义决定的必要区分。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 4：只有代际相等的候选才能被采纳。
let adopted = match result.try_recv() {
    Empty => None,   // receiver 放回 result，下一轮再试
    Closed => None,  // try_recv 已消费关闭态，不能再 await
    Ok(candidate) => (candidate.prefix.generation == state.history.history_version())
        .then_some(candidate),
};
```

### 被丢弃的候选不会退还已经计费的 usage

代际栅栏解决的是“候选是否属于当前历史”，但不解决“候选为什么被丢弃”。如果代际不一致，后台摘要请求已经完成，usage 也已经计入；丢弃只放弃候选，不退还额度。因此投机压缩的收益必须扣除这部分注定浪费的请求，不能把采纳率当成零成本指标。

把三种结果放在一起看，取舍会更清楚：

- `Empty`：没有结果，保留接收端，等待下一次轮询。
- `Closed`：通道关闭，返回 `None`，不能再次 await。
- `Ok` 且代际相等：采纳候选，写回历史。
- `Ok` 且代际不等：静默丢弃，usage 已经计费。

---

## §5 远程压缩 V2 用保留预算与模型回退划定重试边界

投机候选并不是一段自由生成的摘要。`compact_remote_v2.rs` 把保留预算、保留对象和模型回退纳入同一条远程压缩链路。`RETAINED_MESSAGE_TOKEN_BUDGET` 被固定为 `64_000`；`is_retained_tool_output` 与 `compact_retained_tool_outputs` 处理仍需保留的工具输出；`is_retained_pending_mail`、`MAX_RETAINED_AGENT_MESSAGE_TOKENS` 与 `compact_pending_input` 处理待处理输入。

模型回退是另一条与代际栅栏正交的边界。`compact_remote_v2.rs` 把 `record_model_fallback` 与 `should_retry_with_current_model` 接入 `compact_model_fallback`，构成模型回退链路。manifest 只登记了这条接入关系，没有展开具体的比较条件；因此这里只把它视为与代际栅栏并列的另一道约束，而不推断其内部判定。

| 机制 | 符号 / 常量 | 约束 |
| --- | --- | --- |
| 保留消息预算 | `RETAINED_MESSAGE_TOKEN_BUDGET = 64_000` | 压缩后保留消息的 Token 上限 |
| 保留工具输出 | `is_retained_tool_output` / `compact_retained_tool_outputs` | 工具输出的保留判定与压缩处理 |
| 保留待处理输入 | `is_retained_pending_mail` / `MAX_RETAINED_AGENT_MESSAGE_TOKENS` / `compact_pending_input` | 待处理消息的保留判定与 Token 上限 |
| 模型回退 | `record_model_fallback` / `should_retry_with_current_model` / `compact_model_fallback` | 模型归属变化时决定是否用当前模型重试 |
| 压缩钩子 | `run_pre_compact_hooks` / `run_post_compact_hooks` / `hook_runtime` | 压缩前后执行受控钩子 |

> **表 2**：远程压缩 V2 把保留预算、保留对象与模型回退接入同一链路，使候选不仅要“代际正确”，还要“模型归属正确”。

`run_pre_compact_hooks` 与 `run_post_compact_hooks` 通过 `hook_runtime` 接入压缩前后。manifest 只登记了这些接入点，没有给出钩子对候选代际的影响；因此在依赖钩子改写历史时，仍需把代际校验放在钩子之后，而不能假设摘要请求返回即等于候选可采纳。

---

## §6 投机压缩的代价集中在被丢弃候选与 shutdown 顺序上

投机压缩不是无限可用的优化。它要求 `RemoteCompactionSupport::V2`，要求会话允许自动压缩，排除 RootOnly 的非根 Agent，并在 `Feature::TokenBudget` 开启时关闭。任何一条不满足，`maybe_start` 就不会创建后台候选；前台回合继续，但投机收益不存在。

代价主要有三类：被丢弃候选已经计费的 usage、锁内捕获与令牌登记的短临界区、以及 shutdown 与 spawn 之间的顺序约束。前两类是性能与成本，第三类是正确性；三者不能用同一个“加速比”指标衡量。

| 并发边界 | 关键符号 | 失守后的失败模式 | 代价归属 |
| --- | --- | --- | --- |
| 启动门禁 | `enabled()` 五条件 | 不适用会话发起远程压缩 | 浪费一次摘要请求 |
| 锁交接 | `tasks.token()` 先于 unlock | shutdown 漏等刚派生的任务 | 关闭不收敛 |
| 代际栅栏 | `generation == history_version()` | 过期候选写回历史 | 历史语义回退 |

> **表 3**：三道边界分别消除浪费、漏等与写回三类失败，而被丢弃候选的已计费成本无法回收。

还有一个容易被忽略的边界：候选被丢弃时，usage 已经计费。这意味着“降低压缩频率”与“降低压缩成本”不是同一件事；真正的成本模型要同时计入被采纳的候选和被丢弃的候选。

---

## 总结与重点回溯

投机式后台压缩把上下文压缩从“窗口耗尽后的同步动作”改造成“阈值附近的候选生成”。它带来的不是单点加速，而是一组并发契约：门禁决定谁可以投机，锁交接决定任务能否被 shutdown 看见，代际栅栏决定候选能否写回历史。

这三道边界也解释了为什么不能只盯着摘要质量。摘要再好，如果候选基于旧历史，仍然要被丢弃；任务派生再快，如果令牌登记晚于解锁，shutdown 仍可能漏等；阈值再准，如果不适用会话没有被 `enabled()` 过滤，远程请求仍然会被浪费。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 五重门禁全部为真才启动 | 需要 V2、允许自动压缩、非 RootOnly 非根、未启用 TokenBudget | §2 | 图 1；`async_compaction.rs:L42-53` |
| PreTurn 必须等前台 Model Pin | `turn_state.is_none()` 时直接返回 | §2 | 图 1；`async_compaction.rs:L65-68` |
| 阈值用整数乘法比较 | `active_context_tokens * 100 >= limit * async_compaction_threshold_percent` | §2 | 图 1；`async_compaction.rs:L69-85` |
| `tasks.token()` 先于解锁 | 否则 shutdown 可能漏等任务 | §3 | 图 2；`async_compaction.rs:L119-120` |
| `prepared_input.await` 在锁外 | 异步等待不得持有会话状态锁 | §3 | 图 2；`async_compaction.rs:L127-154` |
| 只有代际相等才采纳 | `generation == history_version()` | §4 | 图 3；`async_compaction.rs:L157-176` |
| 丢弃候选不退还 usage | 后台请求已完成并计费 | §4 | 图 3；`async_compaction.rs:L1-3` |
| 保留预算 `64_000` | `RETAINED_MESSAGE_TOKEN_BUDGET` | §5 | 表 2；`compact_remote_v2.rs:L99` |

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/async_compaction.rs`（全文 235 行）——投机压缩启用门禁、`CompactionAttempt` 去重、锁交接与代际校验。
- `openai/codex` @ `702e20e7`，`codex-rs/core/src/compact_remote_v2.rs:L99`（全文 1934 行）——`RETAINED_MESSAGE_TOKEN_BUDGET = 64_000` 与保留工具输出/待处理输入/模型回退处理。
