---
title: "Coding Agent 回合任务生命周期与准入控制原理解析"
description: "以 openai/codex 的 tasks 模块为样本，拆解回合从提交、注册、准入到收尾的状态机，解释宿主准入许可、输入所有权归还、生命周期事件分相与中止宽限窗口如何共同保证并发回合的可撤销性。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "并发控制", "生命周期", "系统架构"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 回合任务生命周期与准入控制原理解析

**TL;DR：** 提交一个回合并不等于获得执行权。本文以 `openai/codex` 的 `tasks` 模块为样本，拆解提交、注册、准入、运行、收尾五段状态机，说明宿主准入如何用后台许可避免阻塞调度器，以及输入归还、邮件重排与终态发布顺序为何决定取消是否可恢复。

## 前言

把 Agent 回合当成一次同步函数调用，是并发控制失效的起点。提交之后，系统要同时占用执行容量、输入所有权与终态发布权；三者任一失控，都会留下幽灵任务或丢失用户输入。

`openai/codex` 把这段过程拆成显式任务骨架。提交只负责占位，宿主准入可以异步返回许可，输入先停在 `TurnContext`，收尾阶段再统一归还。本文按状态机顺序拆解这条链路。

> **核心命题卡**
> - **核心问题**：Coding Agent 如何在单个会话内同时管理执行容量、用户输入与唯一终态，使回合在并发、取消和恢复下仍然可撤销？
> - **核心判断**：关键不在把模型调用包进异步函数，而在把准入许可、输入所有权和终态发布拆成三个有明确归属的状态，并用同一把 `active_turn` 锁约束它们的转移顺序。
> - **适用边界**：面向单进程会话内的回合调度；跨进程或多机并发需要外部租约与 fencing token，本文不把宿主准入视为分布式锁。
> - **跳读索引**：状态机与所有权 → §1；准入许可与 fencing → §2；生命周期分相 → §3；任务分叉 → §4；中止收尾顺序 → §5；失效边界 → §6；总结反查 → §末。

---

## §1 提交即执行为什么在并发回合下失效

回合不是纯计算。它会消耗宿主执行配额、接收后续 steer、写入 rollout，并最终发布唯一终态。把提交与执行绑在同一个调用里，调用方就必须等待全部资源就绪。

`start_task` 的做法相反。它先占住 `ActiveTurn` 槽位，再注册 `RunningTask`，把准入与执行拆成两个可分别失败的阶段。槽位被占用时直接返回 `Superseded`，服务排空时返回 `ServerDraining`。

![图 1 · 回合从提交到终态的所有权状态机](/images/agent-turn-lifecycle-state-machine.svg)

> **图 1**：回合生命周期由三张所有权票驱动——槽位、执行许可与终态发布权；中止不是异常分支，而是与正常收尾共享同一终态入口。

图 1 的关键不是状态数量，而是每个状态都对应一个可撤销的所有权。只有 `admitted` 之后，任务才真正持有执行许可；只有 `finishing` 出现后，输入准入才关闭。

| 状态 | 持有者 | 核心不变量 | 失败出口 |
| --- | --- | --- | --- |
| 提交与占位 | `ActiveTurn` 的 `turn_id` | 同一时刻只允许一个回合占位 | `Superseded` |
| 已注册待准入 | `RunningTask` 与 `TurnContext` | 输入留在 `TurnContext`，许可尚未安装 | `TurnAborted` |
| 已准入运行 | `_agent_execution_guard` | 许可与任务实例一一绑定 | 取消或任务错误 |
| 收尾中 | `finishing` token | 输入准入关闭，任务已 detach | 终态唯一发布 |
| 终态 | `TurnComplete` 或 `TurnAborted` | 终态之后才能重启 pending work | 清理槽位 |

> **表 1**：五个生命周期状态的所有权归属与失败出口；`admitted` 与 `finishing` 是两个最容易混淆的门闩。

`start_task` 会两次获取 `active_turn` 锁。第一次写入 `turn_id`、`admitted = false` 与 `finishing = None`；在 `BeforeTaskRegistration` 这个 await 点之后，第二次取锁并校验 `Arc::ptr_eq(&turn.turn_state, &turn_state)`，不一致就返回 `Superseded`。

这不是把锁跨 await 持有，而是 CAS 式重校验。占位与注册之间若发生并发替换，`turn_state` 指针会变，旧任务就无法把新回合当成自己的实例。代价是注册路径多一次取锁与比较。

---

## §2 准入控制如何把执行容量变成可撤销租约

准入的本质是把执行容量变成一张有归属的租约。`admission.rs` 的模块注释写明两个设计目标：不阻塞提交调度器，以及让 abort 负责清理仍停在 `TurnContext` 上的输入。

![图 2 · 宿主准入与控制器准入的双通道及三重 fencing](/images/agent-turn-admission-fencing.svg)

> **图 2**：宿主运行时把输入停在 `TurnContext` 并在任务 future 内异步取许可；控制器运行时同步准入；两条路径最终都受同一组身份、实例与取消校验约束。

宿主运行时下，`host_turn_admission()` 返回 `Some`，`start_task` 立即把输入 `park_initial_input(input)`，任务 future 先跑 `admission::admit`，拿到许可后才调用 `SessionTask` 的 `run`。控制器运行时返回 `None`，准入同步完成。

```rust
// 机制提炼模型（基于 evidence-manifest.md E-01 L58-L74）：admit 的许可回收段
let mut active = session.active_turn.lock().await;
// 不变量 1：许可只能装回发起申请的那一个 turn，不能用恢复复用的 ID 冒充
let turn = active.as_mut()
    .filter(|turn| turn.turn_id == Some(context.sub_id.clone()))
    .ok_or_else(|| CodexErr::new(CodexErrorDetails::TurnAborted))?;
// 不变量 2：任务实例必须是同一个 Arc，且申请之后没有被取消
let task = turn.task.as_mut()
    .filter(|task| Arc::ptr_eq(&task.turn_context, context))
    .filter(|_| !cancellation.is_cancelled())
    .ok_or_else(|| CodexErr::new(CodexErrorDetails::TurnAborted))?;
// 不变量 3：输入只在许可落地时取出，abort 仍能接管尚未取走的输入
let input = context.take_initial_input().ok_or_else(|| {
    CodexErr::Fatal("initial input missing from the task awaiting host admission".into())
})?;
task._agent_execution_guard = Some(guard);
turn.admitted = true;
Ok(input)
```

三重校验的顺序值得注意。`turn_id` 过滤解决身份，`Arc::ptr_eq` 解决实例，取消检查解决时序。恢复流程即使复用了同一个 turn ID，也无法把旧许可装进新任务。

代价是把输入所有权推迟了。宿主准入尚未返回时，输入停在 `TurnContext`，`RunningTask` 已经出现在槽位里，但 `_agent_execution_guard` 仍为空。此时 abort 必须走 `record_pending_initial_input`，否则输入会随任务析构消失。

许可的释放顺序同样是并发契约。`RunningTask` 同时持有 `_agent_execution_guard` 与 `slot_released`，源码把 slot 排在 guard 之后释放，让 worker slot 一直保留到 finalizer 清除回合。顺序反了，slot 会在执行许可之前归还，容量计数与回合清除脱钩。

另一条代价是生命周期事件早于许可。Review 之外的任务在 `admit` 里先 `emit_turn_started`，再等待宿主回调。界面因此能看到一个已开始、但尚未获准执行的回合。源码的取舍是让未决准入保持可见且可中断，而不是让提交线程阻塞。

---

## §3 生命周期事件为什么必须与任务注册分相

`emit_turn_start_lifecycle` 不是协议事件，而是扩展回调。它按 `TurnStartPhase` 过滤贡献者，`BeforeTaskRegistration` 与 `RegularTaskStart` 因此落在不同可见性窗口。

| 阶段 | 发射位置 | 已成立的事实 | 尚不成立的事实 |
| --- | --- | --- | --- |
| `BeforeTaskRegistration` | 占位后、注册前 | 回合 ID 已写入槽位 | 任务还不可运行 |
| `RegularTaskStart` | `RegularTask` 的 `run` 内 | 任务已可见且可中断 | 预热会话可能未就绪 |
| 正常收尾 | 正常终态前 | 本轮采样已结束 | rollout 可能仍在刷盘 |
| 中止收尾 | 中止终态前 | 取消与输入归还已完成 | pending work 尚未重启 |

> **表 2**：四个生命周期阶段各自能看到的事实边界；分相的目的不是增加事件，而是让钩子只在事实成立时运行。

Regular 任务把 `emit_turn_started` 放在 `RegularTask` 的 `run` 内联执行。这样首轮 TurnStarted 不必等待 startup prewarm 完成，`RegularTaskStart` 也能在任务已可见后被取消令牌打断。

`CompactTask` 与 `UserShellCommandTask` 各自在 run 里补发 TurnStarted。Review 是例外，`admit` 明确跳过它，因为子会话会转发自己的 start 事件。重复发射会让客户端看到两组同 ID 生命周期。

分相带来一个约束。扩展贡献者在循环里逐个 await，任何一个慢钩子都会推迟该相的完成。Codex 用 phase 过滤减少无关回调，但没有把贡献者放到独立任务里并发执行。

---

## §4 多种任务如何在同一条生命周期骨架上分叉

`TaskKind` 只有三个值，`Regular`、`Review`、`Compact`。UserShell 复用 `Regular`，靠 `UserShellCommandMode` 区分是否独立发射生命周期。任务类型决定语义，生命周期骨架保持共用。

把 UserShell 放回 `Regular`，而不是新增第四个 `TaskKind`，是因为它的执行语义仍落在常规回合的生命周期骨架上。真正分叉的是是否再发一组 TurnStarted 与 TurnComplete，由 `UserShellCommandMode` 的 `StandaloneTurn` 与 `ActiveTurnAuxiliary` 承担。任务类型决定走哪套骨架，运行模式决定发射次数。

| 任务形态 | `TaskKind` | TurnStarted 发射点 | 准入路径 | 特殊收尾 |
| --- | --- | --- | --- | --- |
| 常规对话 | `Regular` | `RegularTask` 的 `run` | 宿主或控制器 | steer 后可继续 `run_turns` |
| 代码审查 | `Review` | 子会话转发 | 宿主准入跳过本地发射 | 取消时 `exit_review_mode` |
| 上下文压缩 | `Compact` | `CompactTask` 的 `run` | 宿主或控制器 | remote v2 或本地摘要 |
| 独立 Shell | `Regular` | `execute_user_shell_command` | 宿主或控制器 | full-access 逃逸通道 |
| 活跃回合辅助 Shell | `Regular` | 不发射 | 复用当前回合 | 只追加输出项 |

> **表 3**：五种任务形态共用一套状态机，但在启动事件、准入和收尾上各有明确分叉。

Review 把权限收得很紧。子会话强制关闭 web search、Collab 与 MultiAgentV2，审批策略固定为 `AskForApproval::Never`，输出通过最后的 agent message 解析。解析失败时，纯文本会落进 `overall_explanation`，不会让整轮直接崩溃。

Compact 的差异在资源边界。它先 `check_rollout_budget`，再按 provider 能力选择 remote v2 或本地摘要；usage limit 错误只发给扩展，避免客户端收到两次错误。

UserShell 的差异在权限边界。它以 `SandboxType::None` 和 `PermissionProfile::Disabled` 执行，源码注释直接称其为 full-access escape hatch。独立回合与活跃回合辅助模式必须严格分开，否则会制造第二组 TurnStarted/TurnComplete。

---

## §5 中止收尾如何让输入归还先于终态发布

中止路径的目标不是尽快杀进程，而是让取消、输入归还、邮件重排与终态发布保持顺序。顺序一旦颠倒，客户端就可能先看到 `TurnAborted`，再看到本该属于该回合的工具结果。

![图 3 · 中止收尾的顺序约束与宽限分支](/images/agent-turn-abort-teardown-order.svg)

> **图 3**：取消令牌先触发，宽限窗口有界；输入归还与邮件重排必须早于 `TurnAborted`，最后才允许重启 pending work。

`handle_task_abort` 先取消 token，再 `tokio::join!(interrupt, publication)`，随后最多等待 `GRACEFULL_INTERRUPTION_TIMEOUT_MS`。常量值是 100，单位毫秒。超时后 `handle.abort()`，并把 `IncompleteReason::ForcedTeardown` 记入 critical path。

宽限窗口的意义是给任务机会把已完成的工具结果写回。它不是延迟 SLA，也不保证任务一定优雅退出。源码在超时后仍然强制中止，代价是可能丢失未落盘的部分结果。

输入归还在终态之前。`record_pending_initial_input` 会重跑提交钩子，仍需要 `UserPromptSubmit` 的 `UserInput` 不会被记录，用户必须重新提交。这个选择避免把未通过钩子的输入写进历史。

邮件重排也在终态之前。`Interrupted` 分支保留已接收的 `ResponseItem::AgentMessage`，其余输入重新入队；随后 `run_turn_interrupt_hooks`、`emit_turn_abort_lifecycle`、`TurnAborted` 依次执行。

清理 pending approvals 被放在取消之后。源码注释给出的理由是，在途 approval wait 可能以模型可见拒绝的形式抢先出现，破坏 `TurnAborted` 的因果顺序。

```rust
// 机制提炼模型（基于 evidence-manifest.md E-03 L1257-L1419）：handle_task_abort 的顺序约束
task.cancellation_token.cancel();
// 不变量 1：先让任务观察取消，再释放 publication 持有的写入者
tokio::join!(interrupt, publication);
// 不变量 2：宽限窗口有界，上限为 GRACEFULL_INTERRUPTION_TIMEOUT_MS；超时则 handle.abort() 后再 handle.await
// 不变量 3：输入归还与邮件重排必须先于终态事件
self.record_pending_initial_input(&task.turn_context, turn_state, Some(&reason)).await;
// 失败时发 EventMsg::Error，收尾继续，不提前返回
session_task.abort(Arc::clone(self), Arc::clone(&task.turn_context)).await;
self.emit_turn_abort_lifecycle(reason.clone(), task.turn_context.extension_data.as_ref()).await;
self.send_event(task.turn_context.as_ref(), event).await;
```

---

## §6 这条链路在哪些边界上会失效

这套机制的边界首先在进程内。`ActiveTurn`、`RunningTask` 与 `CancellationToken` 都是会话内对象，宿主准入只是把容量判断委托出去，并不提供跨进程租约。

先判断单进程锁是否足够。只有一个写者、准入与执行都在同一进程内、进程崩溃就整体丢弃回合时，`active_turn` 锁足以覆盖提交、准入与收尾的竞争。

出现以下任一信号，进程内锁就不再足够：

- 同一 thread 可能被多个进程驱动；
- 许可发放方位于进程外；
- 回合 ID 会在重启后被复用。

此时许可应携带单调递增的 fencing token，写入端拒绝旧 token。否则两个进程可以各自通过本地校验，再同时写入同一回合。

第二个边界在终态与持久化之间。收尾路径会调用 `flush_rollout`，但可见证据只有调用位置：没有证据表明落盘失败会阻止终态事件发布。客户端可能在 rollout 尚未落盘时读到终态，flush 收窄了这个窗口，却没有把它变成事务。

第三个边界在钩子延迟。生命周期贡献者串行 await，慢钩子会推迟 start 或 stop。把贡献者并发化能降低尾延迟，但会破坏同一 phase 内的顺序假设。

| 失效边界 | 可观察症状 | 现有防线 | 剩余代价 |
| --- | --- | --- | --- |
| 进程内租约 | 多进程重复执行同一回合 | 宿主准入加执行 guard | 需要外部 lease 与 fencing token |
| 终态先于落盘 | 客户端读到不完整历史 | 收尾路径调用 `flush_rollout` | flush 不是事务，失败语义未验证 |
| 生命周期钩子串行 | 启动或收尾尾延迟 | phase 过滤 | 慢钩子阻塞该相 |
| Review 输出解析 | 非 JSON 输出 | 回退到 `overall_explanation` | 结构化程度下降 |
| UserShell full access | 沙箱被绕过 | 显式用户命令入口 | 仅适用于可信操作 |

> **表 4**：五条失效边界及其防线；每条防线都保留了一个无法在单进程内彻底消除的剩余代价。

---

## 总结与重点回溯

回到开头的问题。回合生命周期不是把一次模型调用包进 async 函数，而是给执行容量、输入与终态分别建立所有权，并规定所有权转移的顺序。

Codex 的答案是把准入做成可取消的许可，把输入留在 `TurnContext` 直到许可落地，把终态发布放在输入归还与邮件重排之后。代价是更多状态、更长的收尾路径，以及一个固定宽限窗口。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 提交与执行必须拆成两个阶段 | 单进程会话内；跨进程需外部租约 | §1 | 图 1、表 1、E-03 |
| 许可只装回同一 turn 与同一任务实例 | `turn_id`、`Arc::ptr_eq` 与取消检查同时成立 | §2 | 图 2、E-01 |
| 输入所有权在准入前留在 `TurnContext` | 宿主准入路径；控制器路径同步准入 | §2、§5 | 图 2、E-01、E-03 |
| 生命周期钩子按 phase 分相 | 慢钩子仍会阻塞该相 | §3 | 表 2、E-02 |
| 任务类型决定启动与收尾语义 | Review 转发、Compact 分支、UserShell 复用 Regular | §4 | 表 3、E-04、E-05、E-06、E-07 |
| 中止先归还输入再发布终态 | 宽限窗口超时后强制中止 | §5 | 图 3、E-03 |
| 终态发布与落盘未绑定为事务 | flush 只收窄窗口 | §6 | 表 4、E-03 |

> **表 5**：全文七条工程判据的反查索引；每条都标注了成立前提与对应的源码证据。

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tasks/admission.rs`（`HostTurnStarted`、`admit`、`host_turn_admission`、`record_pending_initial_input`、`AgentTurnAdmissionRequest`）。
- **[E-02]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tasks/lifecycle.rs`（`emit_turn_start_lifecycle`、`emit_turn_stop_lifecycle`、`emit_turn_abort_lifecycle`、`emit_thread_idle_lifecycle_if_idle`、`TurnStartPhase`）。
- **[E-03]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tasks/mod.rs`（`SessionTask`、`start_task`、`on_task_finished`、`handle_task_abort`、`GRACEFULL_INTERRUPTION_TIMEOUT_MS`、`TurnAborted`）。
- **[E-04]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tasks/regular.rs`（`RegularTask`、`RegularTaskOutput`、`run_turns`、`run_turn`、`McpStartupRequirements`）。
- **[E-05]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tasks/compact.rs`（`CompactTask`、`RemoteCompactionSupport::V2`、`RemoteCompactionSupport::Unsupported`、`Feature::TokenBudget`）。
- **[E-06]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tasks/review.rs`（`ReviewTask`、`start_review_conversation`、`process_review_events`、`parse_review_output_event`、`exit_review_mode`、`ReviewOutputEvent`）。
- **[E-07]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tasks/user_shell.rs`（`UserShellCommandTask`、`UserShellCommandMode`、`execute_user_shell_command`、`USER_SHELL_TIMEOUT_MS`、`SandboxType::None`）。
- **[E-08]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/state/turn.rs`（`TaskKind`、`ActiveTurn`、`RunningTask`、`admitted`、`finishing`、`_agent_execution_guard`、`slot_released`）。
