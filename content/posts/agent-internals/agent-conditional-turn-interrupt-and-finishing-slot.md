---
title: "条件式中断必须先裁决后拆除 —— Codex 会话 turn 抢占的原子门禁与 finishing 槽位"
description: "扩展要求中断 Agent 的 turn 时，最危险的不是取消本身，而是三条路径互相等待。本文以 openai/codex @ 702e20e7 的 extension_interruption.rs 为唯一一手锚点，拆解条件式中断的四道顺序约束，身份匹配、双源 pending 原子检查、决策先于拆除、finishing 槽位占位，并给出可落地的中断协议决策清单。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "并发控制", "取消语义", "Rust", "系统架构"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 条件式中断必须先裁决后拆除 —— Codex 会话 turn 抢占的原子门禁与 finishing 槽位

**TL;DR：** 中断一个正在执行的 Agent turn，不是发一个 abort 信号就结束。`openai/codex` 把这件事做成带返回值的条件决策：调用方问“现在能不能中断”，会话侧在 `active_turn` 锁内同时完成身份比对、两条 pending 输入来源检查与 task 取走，回答 true 或 false；只有 true 才进入拆除，而且决策回复必须早于 `finish_turn_abort`。受理后槽位不立即释放，而是留下 `task: None, sampling_interrupt: None` 的 finishing 墓碑，让注入邮件一直排到 `TurnAborted` 之后。这四道顺序约束分别防住丢输入、误杀新 turn、回调自锁与邮件早唤醒。

## 前言

一个扩展想在 turn 执行到一半时把它停下来，最直觉的做法是发一个 abort 信号。但只要这条 turn 里还有用户刚键入、尚未消费的输入，或者正有一个工具回调卡在等待里，abort 就不再是一个安全的单向动作。

`openai/codex` 在 `extension_interruption.rs` 里把这件事建模成一个带返回值的条件决策：调用方问“现在能不能中断”，会话侧在锁内回答 true 或 false，只有 true 才进入拆除。本文只以该文件 L1-L145 为证据，拆解这个决策为什么必须由四道顺序约束共同成立，以及它们各自防住哪一种失败。

> **核心命题卡**
> - **核心问题**：扩展或工具回调请求中断一个 turn 时，如何在不丢待处理输入、不误杀新 turn、不把取消流程锁死的前提下，给出一个可等待的布尔决策？
> - **核心判断**：正确性不来自“发了取消信号”，而来自四个顺序约束。身份先于动作，判定与取 task 同临界区，回复先于拆除，槽位在 `TurnAborted` 前保持占位。另有两项配套约束，取消竞态复用已发决策并在空通道时返回 false，扩展旁路中止补发 idle 生命周期。任何一条顺序被调换，都会退化为丢输入、误中断或自锁。
> - **适用边界**：只覆盖 `interrupt_if_no_pending_input` 语义的条件式中断。无条件 abort、用户中断与扩展 warning 旁路是不同入口。`finish_turn_abort` 与 `abort_turn_if_active` 的内部实现不在本文证据范围。
> - **跳读索引**：两段式决策全貌 → §1；原子门禁与双源检查 → §2；回复先于拆除 → §3；finishing 槽位 → §4；旁路收尾差异 → §5；选型、边界与清单 → §6、§7。

---

## §1 条件式中断的难点不是取消，而是先回答该不该取消

一个看似完整的 abort 实现，至少要同时面对三种失败。

- **待处理输入被吞掉**：turn 内部已有 `pending_input`，或者全局 mailbox 里已有待取邮件。此时强行中断，用户刚表达的新意图会与 turn 一起作废。
- **过期身份误杀新 turn**：扩展手里拿的 `turn_id` 可能属于上一轮。若实现只认“当前 active turn”而不比对身份，一个迟到的中断请求就会终止一条全新的 turn。
- **等待成环**：调用中断的往往就是工具回调。turn 的取消路径要等回调结束，回调又要等中断决策。决策若晚于拆除，双方永远等不到对方。

把这三件事放在一起，中断的产物就不再是“一个副作用”，而是“一个判断”。`CodexThread::interrupt_if_no_pending_input` 返回 `CodexResult<bool>`，这个签名本身就在说明：调用方需要知道受理还是拒绝，而不是发完信号就各自猜结果 [E-02]。

![图 1 · 条件式中断的两段式决策](/images/fig-1-conditional-interrupt-decision.svg)

> **图 1**：条件式中断把“能不能中断”压缩成锁内的布尔裁决，并把“回复决策”与“拆除 turn”拆成两个先后有序的动作；拒绝不是异常，而是保住待处理输入的一等结果。

图 1 的核心不是四个条件本身，而是两个时间点。第一个时间点在锁内，身份、两条 pending 来源与 reply 接收端同时成立，才允许取走 task。第二个时间点在锁外，先回复调用方，再执行 `finish_turn_abort`。把这两个时间点分开，才能让“是否受理”与“如何拆除”各自拥有清晰的失败边界。

拒绝路径同样重要。返回 false 之后，turn 保持活跃，邮件与输入都还在。对一个可能仍在生成副作用的中断请求来说，拒绝比“先杀了再说”更接近正确语义。

---

## §2 两条 pending 输入来源为何必须与身份校验在同一把锁内裁决

先看一个常见的错误顺序。实现先读 `pending_input`，判断为空，释放锁；随后重新拿锁，把 task 取走并开始拆除。两次加锁之间，一条新输入完全可能进入队列。检查结果在取 task 的那一刻已经过期，这就是典型的 TOCTOU。

`Session::interrupt_turn_if_no_pending_input` 没有绕开这个矛盾，而是把代价写进了代码。它带有显式的 lint 豁免 `#[expect(clippy::await_holding_invalid_type, reason = "the turn identity and pending input check must be atomic with taking the task")]` [E-03]。

`await_holding_invalid_type` 通常用于阻止跨 `await` 持锁。这里的作者没有换一种写法躲开检查，而是用 `#[expect]` 把这个例外固定在源码里，并在 reason 中写明：身份与 pending 检查必须与取走 task 原子完成。对读者而言，这条豁免比任何注释都更像一条不变量声明。

原子检查覆盖三个拒绝条件。`turn_state.pending_input` 代表 turn 内部待处理输入，`input_queue.has_pending_mailbox_items()` 代表全局 mailbox 的待取邮件，`reply.is_closed()` 代表调用方已不再等待。前两条是双源检查，只覆盖一条，另一条入口的竞态就会原样保留；第三条是“没有听众就不做不可逆动作”的工程选择 [E-03]。三者合起来构成不变量 2。

身份校验也必须落在同一临界区。源码先比对 `task.turn_context.sub_id == turn_id`，再检查 pending。若把身份校验留在锁外，一个迟到的旧请求可能在锁内命中新 turn，形成 ABA 式的误中断。身份比对与双源检查的分工，正是不变量 1 与不变量 2 的边界。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 受理路径的语句顺序就是协议本身
let mut active = self.active_turn.lock().await;          // 不变量 2：判定与取 task 同临界区
if task.turn_context.sub_id != turn_id {                 // 不变量 1：过期 turn_id 不得误杀
    let _ = reply.send(false);                           // 不变量 1：失配即拒绝
    return;
}
let blocked = !turn.turn_state.lock().await.pending_input.is_empty() // 不变量 2：turn 内输入
    || self.input_queue.has_pending_mailbox_items().await             // 不变量 2：mailbox 输入
    || reply.is_closed();                                             // 不变量 2：调用方仍在等
if blocked {
    let _ = reply.send(false);                           // 不变量 2：拒绝，不做任何拆除
    return;
}
self.mark_interrupted();                                 // 不变量 4：先标记会话状态
turn.finishing = Some(CancellationToken::new());         // 不变量 4：留下 finishing 令牌
let active_turn = active.replace(/* 墓碑槽位 */);        // 不变量 4：task 与 sampling_interrupt 置 None，槽位仍占
drop(active);                                            // 不变量 3：先释放锁
let _ = reply.send(active_turn.is_some());               // 不变量 3：先发布决策
self.finish_turn_abort(active_turn, TurnAbortReason::Interrupted, None, false, std::future::ready(())).await; // 不变量 3：之后才拆除
```

代码块里的墓碑构造省略了实现细节，但三处顺序与源码一致。拒绝分支在锁内完成，不触碰 task；受理分支先替换槽位，再释放锁；`reply.send` 位于 `finish_turn_abort` 之前。每一步都在回答同一个问题：这次中断到底有没有被承诺。

---

## §3 决策必须先于拆除，否则工具回调会把取消流程锁死

把 §1 的第三种失败展开，会得到一个很短的循环：工具回调在等中断决策，取消路径在等工具回调返回，而决策被安排在拆除之后。三个等待首尾相接，没有任何一方能推进。源码注释给出的触发条件很具体：更早的一次中断可能已经在等这个工具回调结束，或者取消恰好与本次请求的决策发生竞态 [E-02]。

因此调用方不能只发请求，还要在“等决策”和“取消已经发生”之间做选择。`tokio::select! { biased; ... }` 正好表达这个结构：正常路径提交 `Op::InterruptIfNoPendingInput { turn_id, reply }` 并等待回复；取消分支只负责竞态兜底 [E-02]。

![图 2 · 决策回复为何必须先于拆除](/images/fig-2-reply-before-teardown.svg)

> **图 2**：当工具回调等待决策、拆除流程等待回调返回、而决策又被排在拆除之后，三者构成循环等待；把回复点前移到拆除之前，才能打断这个闭环。

`biased` 让请求提交分支优先被轮询，正常路径因此保持直接。取消分支触发时，代码先 `try_recv()` 看决策是否已经发出。若已经发出，直接复用该决策；若返回 `TryRecvError::Empty | TryRecvError::Closed`，则回复 false [E-02]。从控制流语义看，这个 false 是让调用方立即脱身的兜底值，而不是对 turn 状态的第二次判定；真正的拆除由取消路径继续推进。这一段对应不变量 5，而“决策先发布、拆除后执行”对应不变量 3。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 调用方视角：等待决策，并在取消竞态中兜底
let (reply_tx, mut reply_rx) = oneshot::channel();      // 不变量 3：决策用 oneshot 回传
tokio::select! {
    biased;                                             // 不变量 5：取消分支只作兜底
    result = async {
        submit(Op::InterruptIfNoPendingInput { turn_id, reply: reply_tx }).await?; // 不变量 3：提交后只等决策
        (&mut reply_rx).await                           // 不变量 3：等的是决策，不是拆除完成
    } => Ok(result?),
    _ = cancellation_token.cancelled() => {             // 不变量 5：取消竞态进入兜底
        match reply_rx.try_recv() {                     // 不变量 5：先查是否已发
            Ok(decision) => Ok(decision),               // 不变量 5：已发决策优先复用
            Err(TryRecvError::Empty | TryRecvError::Closed) => Ok(false), // 不变量 5：不让调用方悬挂
        }
    }
}
```

`interrupt_if_no_pending_input` 在拿到决策后就返回，不再继续等待取消完成。这一点是整套机制能成立的关键：工具回调拿到答案后可以结束，拆除路径才有机会继续。若把“回复”与“等待取消”绑在一起，即使决策已经做出，调用方仍然会被扣在方法里。第二个代码块里的 `submit` 代表向会话提交 Op 的通道，提交与取消竞态的顺序与源码一致。

---

## §4 finishing 槽位用墓碑占位换来 TurnAborted 之前的注入隔离

受理之后还有一个容易被忽略的窗口：决策已经承诺，但 turn 还没有真正走到 `TurnAborted`。如果此时把 `active_turn` 直接清空，新到的注入邮件会看到一个“没有活跃 turn”的槽位，从而被路由到别处或提前唤醒。源码用一行注释点明了设计意图 [E-03]：

> `Keep the slot occupied so injected mail can wake only after TurnAborted`

具体做法是保留槽位，但把 turn 变成墓碑。`mark_interrupted()` 之后，`turn.finishing = Some(CancellationToken::new())` 留下 finishing 令牌；`active.replace(finishing_turn)` 用 `task: None, sampling_interrupt: None` 的替身占住原位 [E-03]。任务已被取走，采样中断句柄也被清空，但“这里仍有一条 turn 正在收尾”的事实没有消失。

这样，注入邮件在整个 finishing 区间只能排队。它不会落入一个 task 已经为空的 turn，也不会被当作新 turn 的输入提前唤醒。只有拆除走到 `TurnAborted`，槽位释放，邮件才被允许继续。槽位在整个区间保持占位，这就是不变量 4。

![图 3 · finishing 槽位的生命周期](/images/fig-3-finishing-slot-lifecycle.svg)

> **图 3**：受理后 `active_turn` 槽位不释放，task 与 `sampling_interrupt` 清空但 finishing 令牌留下；注入邮件在整个占位区间只能排队，`TurnAborted` 之后才被允许唤醒。

| 阶段 | 槽位是否占用 | task 与 sampling_interrupt | finishing 令牌 | 注入邮件的处置 |
| --- | --- | --- | --- | --- |
| 受理前 | 被原 turn 占用 | 由原 turn 持有 | 尚未进入 finishing | 按 pending 规则参与裁决 |
| 受理后至 TurnAborted 前 | 仍被墓碑占用 | 均为 None | 存在 | 只能排队，不得落入该 turn |
| TurnAborted 之后 | 释放或可复用 | 不再属于该 turn | 结束 | 允许唤醒 |

> **表 1**：finishing 墓碑把“已经承诺中断”和“已经完成拆除”之间的空窗期变成一个有明确边界的隔离区，注入邮件只能等到 `TurnAborted` 才被放行。

受理路径上的 `reply.send(active_turn.is_some())` 也在这个顺序里。替换槽位后，取出的旧 `active_turn` 是 `Some(...)`，所以回复 true；而槽位里留下的是墓碑。这条回复发生在 `finish_turn_abort` 之前，调用方得到的是“请求已受理、槽位已预定”，不是“拆除已完成”。把这两件事混为一谈，就会重新引入 §3 的等待环。

另一个容易忽略的选型是：既然受理需要原子性，为什么不把 `active_turn` 锁一直持有到拆除结束？源码的顺序给出了答案。锁的范围只覆盖身份、pending 检查与槽位替换；决策一旦作出，继续持锁只会让新请求在锁外排队，而拆除又可能等待工具回调返回。把临界区缩短到必要范围，既保留原子性，也避免会话锁变成拆除流程的等待点。

---

## §5 扩展中止为何要补发 idle 生命周期而用户中断不需要

条件式中断不是唯一的入口。`Session::interrupt_turn_with_warning` 走的是一条旁路：它先发送 warning 事件，再在 `self.services.runtime_handle` 上 spawn 一个任务，调用 `abort_turn_if_active`，随后执行 `emit_thread_idle_lifecycle_if_idle(ThreadIdleCause::Interrupted)` [E-04]。

补发 idle 的原因在证据里写得很直接：扩展中止绕过了正常的任务完成路径，不像用户中断那样自然触发收尾。正常完成会发出 idle 生命周期事件；旁路中止如果只调用 abort，订阅方可能一直看到 turn 处于忙碌状态。对 UI、调度器或上层编排而言，这会变成一次永不结束的等待。把这条补发动作记为不变量 6，意思是旁路中止必须自己补齐正常完成路径本应发出的生命周期事件。

这条旁路与条件式入口的差异需要分清。条件式入口返回布尔决策，强调“该不该中断”；warning 旁路先告知再中止，强调“已经决定中止之后如何补齐收尾”。把 warning 路径的 abort 直接拿来替代条件式入口，会同时失去 pending 检查、身份门禁与决策回复。

---

## §6 三类中断策略的选型对比与失效边界

| 判据 | 无条件 abort | 推迟到下一 turn 边界 | 条件式原子裁决 + finishing 槽位 |
| --- | --- | --- | --- |
| 待处理输入 | 直接丢弃或与 turn 一起作废 | 保留，但“立即停止”的意图被延迟 | 双源任一非空即拒绝，输入与 turn 都保留 |
| 过期 turn_id | 若按当前 active 执行会误杀新 turn | 仍需额外身份校验 | 锁内比对 `sub_id`，失配直接 false |
| 调用方决策 | 无返回值，只能猜测结果 | 只能知道“稍后处理” | `CodexResult<bool>` 明确回答受理或拒绝 |
| 拆除与回调 | 容易在回调未返回时强行推进 | 等到边界，延迟不可控 | 先回复决策，再 `finish_turn_abort`，回调可退出 |
| TurnAborted 前注入邮件 | 可能落入已拆除的 turn | 取决于队列实现，通常缺少槽位围栏 | finishing 墓碑占位，邮件排队到 `TurnAborted` 后 |
| 主要代价 | 丢输入、误杀、竞态面大 | 停止延迟，长工具调用无法及时止损 | 持锁跨 `await` 的复杂度，调用方必须处理 false |

> **表 2**：无条件 abort 省掉了裁决成本，却把丢输入与自锁风险留给运行时；条件式原子裁决把“拒绝”做成显式返回值，代价是一把必须跨 `await` 持有的会话锁和一套槽位占位协议。

### 6.1 三类策略的代价转移

无条件 abort 的代价最高，因为它把三个判断都推给了调用时机。调用方越晚发信号，越可能丢掉更多输入；越早发信号，越可能杀掉一个本来会自行结束的 turn。它唯一的优势是实现短，适合没有待处理输入、也没有工具回调等待的封闭场景。

推迟到下一 turn 边界的策略保住了输入，但把停止延迟变成了不可控变量。一个长时间运行的工具调用可能跨越远长于一次用户操作的区间，用户要求停止的意图在这段时间里无法生效。对于会产生外部副作用的 Agent，这种延迟本身就是风险。

条件式原子裁决把风险前移到一次锁内判断。它换来了明确的 false 分支、可等待的布尔结果和可验证的顺序，但要求实现者接受两件事：会话锁需要跨 `await` 持有，调用方必须正确处理拒绝。这两件事都不是免费的，却都可以被测试覆盖。

### 6.2 边界与反例

1. **只覆盖条件式入口**。这套机制回答的是“有 pending 输入时该不该中断”。用户主动中断、扩展 warning 旁路、超时终止是不同语义，不能直接复用同一个判断。
2. **双源只查一处**。若只检查 `turn_state.pending_input` 而漏掉 `input_queue` 的 mailbox，邮件可能在检查与拆除之间进入，随后被一起作废。这是最隐蔽的 false negative。
3. **回复晚于拆除**。把 `reply.send` 放在 `finish_turn_abort` 之后，等待决策的工具回调与等待回调的取消路径会形成图 2 的闭环。即使最终能靠超时脱身，也把确定性协议退化成了超时赌博。
4. **槽位提前释放**。受理后直接把 `active_turn` 清空，`TurnAborted` 之前到达的注入邮件会看到一个空槽位，可能被误路由或提前唤醒。finishing 墓碑的存在就是为了封住这个窗口。
5. **调用方没有存活接收端**。`reply.is_closed()` 为真时请求会被拒绝。若调用方使用一个发完就关闭的 fire-and-forget 通道，所有条件式中断都会得到 false；这不是机制失效，而是协议要求调用方保持等待。
6. **证据边界**。本文只读了 `extension_interruption.rs` 的三个方法。`finish_turn_abort` 如何完成拆除、`abort_turn_if_active` 如何选择目标、以及这些路径的延迟与吞吐，都不在已核验范围内，不能从本文推断。

---

## §7 可直接落地的中断协议决策清单

1. **先给 turn 一个单调身份**。中断入口第一件事是比对 `task.turn_context.sub_id == turn_id`，失配直接返回 false，避免迟到请求误杀新 turn。
2. **把判定与取 task 放进同一临界区**。不要在“检查 pending”和“取走 task”之间释放锁；若必须跨 `await` 持锁，用显式的 lint 豁免与 reason 把原因固定在代码里。
3. **同时检查两条输入来源**。turn 内的 `pending_input` 与全局 mailbox 的待取邮件都要查；只查一条，另一条就是竞态入口。
4. **检查调用方是否还在等**。`reply.is_closed()` 为真时拒绝请求；没有听众的中断不值得执行不可逆动作。
5. **受理后先占位再回复**。把槽位替换成 `task: None, sampling_interrupt: None` 的墓碑，留下 finishing 令牌，然后才发送 true。
6. **把回复点严格放在拆除点之前**。`reply.send` 与 `finish_turn_abort` 应是两条独立语句，并用顺序测试锁住；任何“先拆后回”的写法都要视为回归。
7. **调用方为取消竞态准备兜底**。用 `try_recv` 复用已经发出的决策；遇到 `Empty | Closed` 返回 false，保证等待者不会悬挂。
8. **旁路中止补发 idle 生命周期**。扩展 warning 路径绕过正常任务完成，必须显式发出 `ThreadIdleCause::Interrupted`，否则订阅方会长期看到忙碌状态。
9. **回归测试覆盖五个场景**。过期 `turn_id`、turn 内 pending 输入、mailbox 待取邮件、reply 接收端已关闭、注入邮件在 `TurnAborted` 前后各到达一次。

---

## 总结与重点回溯

条件式中断的本质，是把“停止”从一个信号改造成一份有承诺、有拒绝、有收尾边界的协议。身份匹配决定这次请求是否属于当前 turn，双源原子检查决定现在是否适合停下，先回复后拆除决定调用方能否安全退出，finishing 墓碑决定收尾期间的邮件会不会被误唤醒。四者缺一，失败不会以“中断没生效”这种温和方式出现，而会以丢输入、误杀或自锁的形式暴露。

这套顺序并不限于 Codex。任何“外部请求终止一个正在执行的会话，同时还要处理排队输入与回调等待”的系统，都可以用同一组判据去检查自己的中断入口。先问身份，再问输入，再问听众，最后才问怎么拆。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 身份先于动作（不变量 1） | 需要稳定的 turn 身份；跨轮复用 id 时必须重新比对 | §2 | 图 1、代码块 1、[E-02] |
| 判定与取 task 同临界区（不变量 2） | 只有会话锁能同时覆盖两条输入来源；漏源即失效 | §2 | 图 1、代码块 1、[E-03] |
| 回复先于拆除（不变量 3） | 调用方可能阻塞等待决策时必需；否则形成循环等待 | §3 | 图 2、代码块 2、[E-02] |
| finishing 槽位占位（不变量 4） | 需要 `TurnAborted` 作为邮件唤醒边界 | §4 | 图 3、表 1、[E-03] |
| 取消竞态返回 false（不变量 5） | 已发决策复用；`Empty` 与 `Closed` 兜底 | §3 | 代码块 2、[E-02] |
| 扩展中止补发 idle（不变量 6） | 旁路不经过正常任务完成路径 | §5 | [E-04] |
| 条件式选型 | 适用于有 pending 输入与回调等待的场景 | §6 | 表 2 |

---

## 参考文献

- **[E-01]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/extension_interruption.rs:L1-L145`（扩展中断模块整体范围，Retrieved: `2026-12-08`）。
- **[E-02]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/extension_interruption.rs:L30-L58`（`CodexThread::interrupt_if_no_pending_input`、`oneshot::channel`、`tokio::select! { biased; ... }`、取消竞态下的 `try_recv` 与 `Ok(false)` 兜底）。
- **[E-03]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/extension_interruption.rs:L62-L113`（`Session::interrupt_turn_if_no_pending_input`、`#[expect(clippy::await_holding_invalid_type, ...)]`、双源 pending 检查、`mark_interrupted`、`turn.finishing`、槽位替换、先回复后 `finish_turn_abort`）。
- **[E-04]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/extension_interruption.rs:L115-L144`（`Session::interrupt_turn_with_warning`、warning 事件、`abort_turn_if_active`、`emit_thread_idle_lifecycle_if_idle(ThreadIdleCause::Interrupted)`）。
