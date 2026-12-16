---
title: "Code Mode 嵌套工具派发为何要把 Cell 就绪门闩与提交关闭合并进同一临界区"
description: "基于 openai/codex @ 702e20e7 的 delegate.rs 实读源码，拆解 Code Mode 嵌套工具派发的准入模型，包括无界入队、单一 Turn Worker、按 Cell 的 watch 就绪门闩、提交与关闭共享锁、Weak 上下文与取消归因。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "Code Mode", "并发控制", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Code Mode 嵌套工具派发为何要把 Cell 就绪门闩与提交关闭合并进同一临界区

**TL;DR：** Code Mode 的嵌套工具派发不是“回调里直接调用工具”，而是一次需要等待 Cell 就绪、并在关闭与提交之间做互斥裁决的准入。`openai/codex` 在 `delegate.rs` 中用无界通道接住回调、用单一 Turn Worker 串行准入、用按 Cell 的 `watch` 布尔门闩表达就绪、再让提交与关闭共享同一把 `dispatch_gates` 锁，从而把归因、就绪、关闭与取消四类竞态收敛成可归因的终态。

## 前言

Code Mode 让模型生成代码，代码在 Cell 中执行；Cell 内的回调再调用宿主工具。表面是一次函数调用，实际跨了两条没有天然顺序的生命周期：Cell 的执行由模型生成的代码决定，工具的运行由宿主运行时决定。前者可能在任意 `await` 点被取消或关闭，后者可能持续数秒并持有会话状态。

把两者直接用一个 `async` 调用连起来，等于假设两条生命周期同步推进。这个假设在并发回调、超时和关闭下不成立，会暴露四个竞态：回调早于外层 `exec` 绑定归因、调用早于 Cell 就绪、关闭与提交交错、取消发生在不同阶段。本文只拆 `openai/codex @ 702e20e7` 的 `codex-rs/core/src/tools/code_mode/delegate.rs` 这一层如何把它们收敛，不展开 Cell 内部的代码执行语义。

> **核心命题卡**
> - **核心问题**：当嵌套工具调用由 Cell 内回调异步产生时，宿主如何判定“此刻允许派发”，并保证关闭、提交与取消三者不产生悬挂记录或错误归因？
> - **核心判断**：把“就绪”建成按 Cell 的单调门闩，把“准入”收口到单一 Worker，把“提交”与“关闭”放进同一把锁的临界区；生产者只负责入队与标记，不负责判定。
> - **适用边界**：适用于执行体可产生嵌套工具调用、且工具输出需要归属到外层模型调用的 Agent 运行时；纯同步函数调用、无 Cell 生命周期或工具调用不需要归因的系统不必引入这套结构。
> - **跳读索引**：派发拓扑 → 第 1 节；Worker 串行化 → 第 2 节；门闩生命周期 → 第 3 节；提交关闭互斥 → 第 4 节；取消归因 → 第 5 节；选型与反例 → 第 6、7 节；决策清单 → 第 8 节；回溯 → 第 9 节。

## §1 派发难点不在调用工具而在判定此刻是否允许调用

Cell 的生命周期与工具的生命周期不在同一个所有权域。`CodeModeCellDelegate` 保留 `Arc<StepContext>`，注释说明它覆盖一次执行的 step，甚至包括 yield 之后的回调；但 `InvokeTool` 消息里携带的是 `Weak<StepContext>`，而不是强引用。这个不对称是整篇文章的起点：回调可以晚于执行结束到达，队列里的工作不能延长执行的寿命。

另一个不对称是归因。`CellDispatchGate` 的 `originating_call` 是 `Option<ToolCallOrigin>`，注释明确说回调可能在 `exec` 附加来源之前创建门闩；`None` 表示还没有来源，`Some` 则在等待期间保留原始 item 与 window。也就是说，最先到达的消息不一定是信息最完整的消息，派发必须允许“先占位、后补来源”。

四个竞态共享同一个根因——生产者在信息不完整时就可能要求执行。

1. **归因竞态**：回调先到，外层 `exec` 还没有把 `ToolCallOrigin` 附加到 Cell，工具结果无法归属到正确的模型调用与历史窗口。
2. **就绪竞态**：调用已入队，但 Cell 还没有进入可派发状态；此时直接执行工具，等于在 Cell 的上下文尚未建立时产生副作用。
3. **关闭竞态**：`close_cell` 移除跟踪与 `host.submit_tool` 提交可能交错；关闭先完成而提交后到，就会留下不属于任何活 Cell 的工具调用。
4. **取消竞态**：取消可以发生在入队前、出队后、门闩等待中、提交临界区内或工具执行期；任何单独一次布尔检查都无法覆盖全部窗口。

![图 1 · Code Mode 嵌套工具派发的控制面与数据面拓扑](/images/fig-1-dispatch-topology.svg)

> **图 1**：生产者只入队与标记，单一 Worker 在门闩就绪后准入，提交再与关闭共享同一临界区。

图中最容易被误读的是无界通道。它不是为了吞吐，而是为了把阻塞点从生产者移走。回调由 Cell 执行触发，而就绪标记也在同一条执行生命周期上。只要两者共享同一个执行上下文，入队因为队列满而阻塞，就可能出现“回调等队列、Worker 等 Cell 就绪、Cell 等回调返回”的环形等待。`async_channel` 的无界通道消除了这条边，代价是队列本身不设上限。

无界不等于无代价。门闩只让消费者等待，不会阻止生产者继续入队；如果 Cell 在一个 step 内产生大量嵌套调用，队列仍会增长。这个边界在第 7 节展开。当前设计选择的是“先保证不环形等待，再把预算压力留给 Cell 级治理”，而不是“用有界队列在生产者侧背压”。

## §2 单一 Turn Worker 把并发准入收敛成可判定的顺序

`start_turn_worker` 在每个 Turn 启动一个 tokio 任务，循环在 `shutdown_rx` 与 `dispatch_rx.recv()` 之间选择。所有 `InvokeTool` 与 `Notify` 消息都从同一个无界通道出队，因此同一个 Turn 内的准入判定有一个全序。全序不是目的，目的是让“谁先看到关闭”有一个可裁决的答案。

Worker 不执行工具。`InvokeTool` 分支在完成门闩等待与 `Weak` 升级后，把真正的提交与执行 `tokio::spawn` 到独立任务；Worker 继续取下一条消息。这个切分让 Worker 只承担准入与归因，不被工具的执行时长拖住。`Notify` 没有派生任务：门闩就绪后通知在 Worker 内完成，因此一条慢通知会挡住后续消息。这是顺序换来的队头阻塞，第 7 节把它列为边界。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
tokio::spawn(async move {
    loop {
        // 不变量 1：入队端无界，Worker 端串行出队；背压由门闩承担
        let message = tokio::select! {
            _ = &mut shutdown_rx => break,
            message = dispatch_rx.recv() => message.ok(),
        };
        let Some(message) = message else { break };
        match message {
            DispatchMessage::Notify { cell_id, .. } => {
                // 不变量 2：Notify 在 Worker 内等待门闩，顺序稳定但会阻塞后续派发
                if !wait_until_cell_ready_for_dispatch(
                    &dispatch_gates, &cell_id, &cancellation_token,
                ).await {
                    // 不变量 3：门闩等待失败即移除条目并按错误返回
                    dispatch_gates.lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .remove(&cell_id);
                    return;
                }
                host.notify(cell_id).await;
            }
            DispatchMessage::InvokeTool { .. } => {
                // 不变量 4：准入后派生独立任务，Worker 不等待执行；准入见第 5 节，提交见第 4 节
            }
        }
    }
});
```

代码里有两个容易被忽略的细节。第一，`shutdown_rx` 与 `dispatch_rx.recv()` 在同一个 `select!` 中竞争，Turn 的关闭信号一到，Worker 就退出循环，不会继续取走队列里的消息。第二，`Notify` 没有派生任务，通知在 Worker 内完成；通知路径一旦变慢，后续派发延迟会跟着变长。

单一 Worker 的选择也有代价。所有消息串行出队，意味着一个阻塞的 `Notify` 会推迟后续 `InvokeTool` 的准入；如果未来把 `Notify` 也改成派生任务，就必须额外维护通知与工具调用之间的顺序，否则通知可能先于工具结果到达。当前实现用简单的时间线换取了顺序确定性。

## §3 Cell 就绪门闩用单调 watch 布尔值取代轮询

门闩的状态只有两种：未就绪与就绪。`CellDispatchGate` 用 `watch::Sender<bool>` 保存这个布尔值，`watch::channel(false)` 创建时未就绪；`mark_cell_ready_for_dispatch` 在锁内插入或更新条目、附加 `originating_call`、克隆 `ready`，然后在锁外 `send_replace(true)`。

两个动作的顺序值得注意。来源附加在锁内完成，就绪发布在锁外完成，因此就绪可见时来源已经写入。若反过来先发布就绪再附加来源，等待方就可能在来源仍为 `None` 时通过门闩，归因落空。`originating_call` 存放在 `dispatch_gates` 锁保护的条目里，读取与写入之间有明确的同步关系。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
struct CellDispatchGate {
    ready: watch::Sender<bool>,
    // 不变量 5：回调先于 exec 到达时先占位，来源在等待期间保持可读
    originating_call: Option<ToolCallOrigin>,
}

fn mark_cell_ready_for_dispatch(&self, cell_id: &CellId, origin: Option<ToolCallOrigin>) {
    let ready = {
        let mut gates = self.dispatch_gates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner); // 不变量 6：中毒时恢复内部值继续使用
        let gate = gates.entry(cell_id.clone()).or_insert_with(|| CellDispatchGate {
            ready: watch::channel(false).0, // 不变量 7：首次出现即未就绪
            originating_call: None,
        });
        gate.originating_call = origin;     // 不变量 8：来源先写入，就绪后发布
        gate.ready.clone()
    };
    ready.send_replace(true);               // 不变量 9：只置真，从不置回假
}
```

`watch` 不是计数器，也不是事件队列。它只保留最新值，`send_replace(true)` 不会因为没人接收而失败；所有当前和后来的订阅者都看到 `true`。这正好匹配“就绪是单调的”这一语义：门闩一旦置真，不需要回滚，关闭通过 `remove` 把条目拿掉，而不是把值改回 `false`。

本文把 `wait_until_cell_ready_for_dispatch` 视为黑盒门控边界：它接收门闩表、`CellId` 与取消令牌，返回 `bool` 表示是否已经就绪；返回 `false` 对应取消已触发或门闩已被移除。等待策略的内部实现不在证据清单内，正文不展开。门控的写端只有两个已读点：`mark_cell_ready_for_dispatch` 在锁内写入来源、在锁外发布就绪，`close_cell` 在锁内移除条目。

因此这套门控的可判定性来自两端：写端单调置真或用移除表达关闭，读端只拿到一个布尔结论。Worker 在拿到 `false` 之后才做归因，把取消令牌已触发的记为 `Cancelled`，把门闩条目已被移除的记为 `CellClosed`，这正是第 5 节的归因逻辑。

![图 2 · Cell 就绪门闩的生命周期与等待失败归因](/images/fig-2-cell-gate-lifecycle.svg)

> **图 2**：门闩从占位、就绪到移除是单调的；等待失败只有取消与关闭两种归因，关闭可以发生在等待途中。

图 2 的虚线标出的是等待与关闭的交错。`close_cell` 用 `remove` 表达关闭；如果关闭发生在某个等待尚未返回时，这个等待会以 `false` 结束，Worker 必须据此归因为 `CellClosed` 并拒绝提交。代码没有额外的“已关闭”标志，正确性依赖 `close_cell` 的移除与 `finish_cell_recording` 在同一临界区，以及一个调用方契约：取消令牌随关闭一起触发。

另一个细节是 `originating_call` 的生命周期。来源保存在门闩条目内，`close_cell` 移除条目后它也随之消失；需要跨关闭保留归因的调用方，必须在关闭前把来源复制到自己的记录里。门闩条目本身不跨越关闭边界。

## §4 提交与关闭共享同一把锁才能封死关闭穿透提交

`close_cell` 在锁内做两件事：`remove(cell_id)` 和 `executed_tool_calls.finish_cell_recording(cell_id)`。后者仍在 guard 的作用域内，因此“移除门闩”和“完成记录”是一个临界区。

提交侧在 `track_completeness` 开启时，拿同一把锁，先检查 `contains_key(&cell_id)`，再调用 `host.submit_tool(...)` 构造调用 future。源码注释把这层意图写得很直接——Submission and cell closure share this gate。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn close_cell(&self, cell_id: &CellId) {
    let mut gates = self.dispatch_gates
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    gates.remove(cell_id); // 不变量 10：关闭用移除表达，不把 ready 改回 false
    self.executed_tool_calls.finish_cell_recording(cell_id);
    // 不变量 11：移除与完成记录同处一个临界区，提交方看不到半个状态
}
```

这段代码的正确性来自两个“同一”。第一，检查与提交在同一个临界区：如果 `contains_key` 为真，关闭不可能在 `submit_tool` 构造完成之前把条目移除；如果为假，提交根本不会发生。

第二，关闭与记账在同一个临界区：提交方看到的“仍存在”与记录方看到的“已完成”不会交错成半个状态。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
let track_completeness =
    ExecutedToolCalls::is_enabled(&step_context.turn.config.features);
let invocation = {
    let gate = track_completeness.then(|| {
        // 不变量 12：中毒恢复后继续使用同一张门闩表
        dispatch_gates.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    });
    if gate.as_ref().is_some_and(|g| {
        cancel.is_cancelled() || !g.contains_key(&cell_id) // 不变量 13：关闭后不得提交
    }) {
        let _interruption = if cancel.is_cancelled() {
            DispatchInterruption::Cancelled // 不变量 14：取消优先归因
        } else {
            DispatchInterruption::CellClosed // 不变量 15：门闩移除即关闭
        };
        return;
    }
    // 不变量 16：提交与关闭共享同一把锁，关闭不能穿透提交
    host.submit_tool(...) // 构造调用 future，参数不在证据清单内展开
    // 不变量 17：锁在 submit_tool 返回 future 后释放，不跨 await
};
tokio::pin!(invocation);
let response = tokio::select! {
    biased;
    _ = cancel.cancelled() => invocation.await, // 不变量 18：取消优先但不丢弃在途 future
    response = &mut invocation => response,
};
let _ = response_tx.send(response);
```

代价是临界区变长。`close_cell` 在 guard 内调用 `finish_cell_recording`，提交侧在 guard 内构造 `host.submit_tool` 的 future；只要这两条路径保持短小，锁的持有时间就可控。若未来把 I/O、日志刷盘或会话锁引入这段临界区，提交与关闭都会被拖慢，甚至把 `std::sync::Mutex` 变成事实上的全局串行点。

锁只覆盖 future 的构造，不覆盖 `await`。`host.submit_tool(...)` 返回一个 future，`invocation` 构造完成后 guard 释放，随后才 `tokio::pin!` 与 `select!`。这不是风格问题：在 `std::sync::Mutex` 的 guard 上跨 `await` 既可能破坏 `Send`，也可能让关闭路径长时间拿不到锁。代码把“判定”和“执行”切成两段，正好对应两个不同的锁域。

`track_completeness` 是这套保证的开关。`ExecutedToolCalls::is_enabled(&step_context.turn.config.features)` 为假时，`track_completeness.then(...)` 得到 `None`，提交侧不会检查 `contains_key`，也不会与关闭共享临界区。此时关闭与提交仍可能交错。把这一点写清楚很重要：不是所有运行配置都自动获得“关闭不能穿透提交”的保证。

![图 3 · 提交与关闭共享同一临界区的三种交错](/images/fig-3-submit-close-interleaving.svg)

> **图 3**：关闭先到与提交先到都能收敛成单一终态，检查与提交分离才会留下关闭后的悬挂提交。

交错 A 与 B 都只有一个赢家。A 中关闭先拿锁，移除条目；Worker 随后看到 `contains_key=false`，把中断归因为 `CellClosed`，不提交。B 中 Worker 先拿锁，检查通过并构造提交 future；关闭在锁外等待，等 Worker 释放后再移除与记账。两条路径的终态都可以被记录。

交错 C 是反例。检查与提交之间释放了锁，关闭在空隙里完成移除与记账，Worker 随后仍然提交。此时工具调用已经不属于任何活着的 Cell，完成记录却已经结束，形成悬挂。把检查与提交放进同一临界区，排除的正是这个空隙，而不是“关闭”或“提交”本身。

## §5 取消与关闭必须在 Worker 侧归因而不是在生产者侧猜测

取消在这套结构里不是一次布尔判断，而是一条分层的检查链：取消令牌随调用进入 Worker；Worker 在门闩等待返回 `false` 时归因一次；`Weak<StepContext>` 升级时用 `filter(|_| !cancellation_token.is_cancelled())` 再检查一次；派生任务在提交临界区内检查一次；执行期的 `select!` 再处理一次。每一次检查覆盖的是不同的窗口，任何一层都不能假设上一层的结论仍然成立。

| 检查点 | 代码位置 | 失败时的语义 | 处理 |
| --- | --- | --- | --- |
| 门闩等待 | `wait_until_cell_ready_for_dispatch` 返回 `false` | 取消已触发，或门闩条目已被移除 | 记录 `Cancelled` 或 `CellClosed`，移除门闩 |
| 上下文升级 | `Weak<StepContext>::upgrade()` 后加取消过滤 | 执行已结束或已取消 | 回送错误，不提交 |
| 提交临界区 | 派生任务持锁检查 `contains_key` | 条目已移除或取消已触发 | 记录中断归因，不提交 |
| 执行期选择 | `tokio::select! { biased; ... }` | 取消与完成竞争 | 取消优先，但仍等待本体收敛 |
| Notify 门闩失败 | Worker 的 Notify 分支 | 门闩等待返回 `false` | 移除门闩并按错误返回 |

> **表 1**：取消与关闭在门闩等待、上下文升级、提交临界区、执行期选择与 Notify 分支五个窗口分别判定，任一层都不能把上一层的结论当成永久事实。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
DispatchMessage::InvokeTool {
    invocation, step_context, cancel, response_tx,
} => {
    let cell_id = invocation.cell_id.clone();
    if !wait_until_cell_ready_for_dispatch(&dispatch_gates, &cell_id, &cancel).await {
        let _interruption = if cancel.is_cancelled() {
            DispatchInterruption::Cancelled      // 不变量 19：取消优先归因
        } else {
            DispatchInterruption::CellClosed     // 不变量 20：门闩移除即关闭
        };
        dispatch_gates.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&cell_id);
        continue;
    }
    let Some(step_context) = step_context.upgrade()
        .filter(|_| !cancel.is_cancelled()) else {
        // 不变量 21：升级失败说明执行已结束，陈旧调用不得复活
        let _ = response_tx.send(Err(..)); // 错误载荷不在证据清单内
        continue;
    };
    // 不变量 22：Worker 只做准入，提交与执行交给派生任务
    tokio::spawn(async move {
        // 提交与关闭互斥见第 4 节代码块
    });
}
```

`Weak<StepContext>` 是这条链上的所有权闸门。`CodeModeCellDelegate` 持有 `Arc<StepContext>`，但消息里携带的是由它降级得到的 `Weak<StepContext>`；Worker 在派发时 `upgrade()`，失败就说明 delegate 已经释放，执行结束。

注释写得很清楚：delegate 在回调存活期间拥有 step，陈旧的队列工作不应该拥有它。这个设计把“队列长度”与“执行寿命”解耦：队列可以比执行活得久，但队列里的工作不能延长执行。

取消的归因发生在 Worker，而不是入队端。门闩等待返回 `false` 时，Worker 依据取消令牌的状态记录 `Cancelled` 或 `CellClosed`，再移除门闩条目。归因因此只有一个写入点，不会出现同一调用被两侧分别解读的情况。

归因的另一半藏在门闩里。`mark_cell_ready_for_dispatch` 在锁内先写入 `originating_call`、再在锁外发布就绪，所以一个已经通过门闩的调用必然能看到来源。在条目被移除之前，来源一直保存在那里，调用链仍能回答“它属于哪个 Cell、对应哪次模型调用”。

最后一个细节是 `tokio::select!` 的 `biased` 分支。取消先被检查，但取消分支并不丢弃 `invocation`，而是 `invocation.await`，让工具层在收到取消令牌后自行收敛。于是 Worker 早已继续处理下一条消息，执行侧仍要为一个可能被取消的 future 收尾。代价是取消是协作式的——如果下游工具不响应取消令牌，派生任务会一直等到工具自己结束。

## §6 工程选型对比矩阵揭示无界队列不是吞吐优化而是环形等待规避

把这条路线放回选型空间，会看到三种常见替代方案。它们各自解决了一部分问题，但都在某个约束下留下缺口。

| 对比维度 | 回调直调 | 有界队列与信号量 | 全局互斥与逐调用状态 | Broker 与 Cell 门闩 |
| --- | --- | --- | --- | --- |
| 归因正确性 | 依赖回调顺序，`exec` 未附加来源时丢失 | 可等待，但不解决来源后补 | 可保存来源，锁粒度偏粗 | 门闩等待，来源在就绪前写入 |
| 生产者阻塞 | 无 | 有，可能与就绪信号形成环 | 有，锁竞争会传导到回调 | 入队不阻塞 |
| 关闭与提交竞态 | 无保护 | 需要额外锁，容易漏掉记账 | 可保护，但锁常跨 `await` | 同一临界区 |
| 取消归因 | 分散在回调与工具 | 分散，队列中的消息难归因 | 依赖全局状态，写入点不唯一 | Worker 统一分类 |
| 内存与背压 | 无队列 | 有界，但存在环形等待风险 | 无队列，锁等待替代背压 | 无界，需要 Cell 级预算 |
| 适用边界 | 单步同步调用 | 生产者不参与就绪信号 | 低并发、可接受粗锁 | 多 Cell 异步回调与可取消执行 |

> **表 2**：无界队列与门闩的组合不是吞吐优化，而是在“生产者同时是就绪信号发出者”这一约束下避免环形等待的准入结构。

有界队列的方案在普通生产者-消费者里更常见，但它在这里有一个结构性风险：生产者同时是就绪信号的发出者。只要回调与 `exec` 共享同一个执行上下文，队列满就可能让 Cell 停在 `send` 上，而 Worker 正等这个 Cell 发出 `mark_cell_ready_for_dispatch`。这不是说所有有界队列都会死锁，而是说引入有界队列前必须证明不存在这条环。

回调直调的方案省掉了队列与门闩，但它把归因和关闭的判断留给了回调自身。回调不知道外层 `exec` 是否已经附加 `ToolCallOrigin`，也不知道 Cell 是否已经被关闭；它只能假设两者已经就绪。这个假设在单步同步调用里成立，在长程、可取消的 Code Mode 里不成立。

全局互斥加逐调用状态的方案能保护关闭与提交，但很容易把锁跨过 `await`。一旦锁覆盖工具执行，关闭就要等工具跑完，Worker 也会被拖住；如果不覆盖执行，只在检查与提交之间持锁，又必须保证检查与提交在同一临界区，否则就回到交错 C。Broker 方案把锁的范围压到“构造提交 future”这一小段，用门闩承担等待，用 Worker 承担顺序。

## §7 失效边界与反例揭示这套机制不该被照搬的场景

这套结构的成立依赖若干没有被类型系统表达的契约。把它们写成反例，比写成“注意事项”更有用。

| 失效模式 | 触发条件 | 代码依据 | 后果 | 防线 |
| --- | --- | --- | --- | --- |
| 无界队列增长 | Cell 在单步内产生大量嵌套调用 | `async_channel::Sender` 无界通道与门闩只阻塞消费者 | 队列积压，内存上升 | Cell 级调用预算或取消阈值 |
| 等待期间关闭 | `close_cell` 在等待返回前移除条目 | 等待返回 `false`，归因为 `CellClosed` | 若归因落到 `Cancelled`，监控会误报失败原因 | 关闭与取消令牌同步触发，并按归还因 |
| 最终裁决被关闭 | `track_completeness=false` | `track_completeness.then(...)` 得到 `None` | 提交侧不检查 `contains_key`，可能与关闭交错 | 需要完成记录时保持该功能开启，或把锁移出条件分支 |
| 门闩通过不等于可提交 | `mark_cell_ready_for_dispatch` 在锁外发布 `true`，关闭并发移除条目 | `send_replace(true)` 在 guard 释放之后 | 等待方可能通过，但提交临界区仍应拒绝 | `track_completeness` 开启时以提交临界区的 `contains_key` 为最终裁决 |
| 临界区膨胀 | `finish_cell_recording` 或 `host.submit_tool` 构造变慢 | 两者都在 guard 作用域内 | 关闭与提交互相拖慢 | 保持记账与提交构造短小，不引入 I/O |
| 协作式取消不生效 | 下游工具忽略取消令牌 | `biased` 取消分支仍 `await` 本体 | 派生任务长期不收敛 | 工具实现取消响应，外层设置超时 |
| Notify 队头阻塞 | 通知路径变慢 | Worker 内联 `host.notify(...).await` | 后续 `InvokeTool` 准入延迟 | 限制通知耗时，或改造为有序派生任务 |
| 锁中毒恢复掩盖半状态 | 持锁期间 panic | `PoisonError::into_inner` 继续使用 map | 记账可能只完成一半 | 保持锁内操作简单，记录 panic 并审计记录 |

> **表 3**：这些边界不是实现瑕疵，而是“门闩 + 无界队列 + 条件互斥”在特定契约下必然暴露的代价。

最危险的边界是等待期间的关闭。`close_cell` 移除条目后，尚未返回的等待应当得到 `false`；但 `false` 同时覆盖了“取消已触发”，Worker 只能靠取消令牌区分两者。如果取消没有随关闭一起触发，归因就会落在 `Cancelled` 一侧，监控看到的是失败原因错误，而不是漏提交。代码没有额外的“已关闭”标志，这个区分必须由调用方的生命周期契约保证。

第二个是 `track_completeness`。它把“提交与关闭共享锁”变成条件保证。功能开关关闭时，`then(...)` 返回 `None`，提交侧不检查 `contains_key`；如果此时仍有人依赖完成记录的原子性，就会看到交错 C。要么在关闭该功能时明确放弃这项保证，要么把锁从条件分支里拿出来，让关闭与提交始终互斥。

第三个是门闩通过不等于提交被允许。`mark_cell_ready_for_dispatch` 在 guard 释放之后才 `send_replace(true)`，关闭可以在这之间移除条目。等待方可能因为一个已经关闭的 Cell 的就绪信号而通过门闩，但提交临界区里的 `contains_key` 仍会拒绝。把最终裁决放在提交临界区，而不是放在门闩上，是这套结构能同时允许“先占位、后补来源”和“关闭不穿透提交”的关键。

第四个是取消的协作性。`biased` 让取消优先，但取消分支仍然 `await` 同一个 future；如果下游工具忽略取消令牌，派生任务不会自行结束。Worker 已经继续处理下一条消息，队列看起来在流动，但执行侧仍有一个任务在跑。需要在外层设置超时，或者要求所有工具实现取消响应。

本文的源码断言限定在 `delegate.rs:37-279`；`host.submit_tool`、`host.notify` 与 `wait_until_cell_ready_for_dispatch` 都只按调用点与返回的布尔结论描述，其内部实现不在证据清单内。

## §8 可直接落地的决策清单

1. **先确认是否存在归因窗口**。如果回调可能早于外层执行上下文附加来源，引入按执行 ID 的就绪门闩，不要靠回调顺序。
2. **把就绪做成单调门闩**。只允许 `false` 到 `true`，关闭用移除表达，不用 `false` 回滚。
3. **生产者路径不阻塞**。当生产者同时是就绪信号发出者时，优先无界入队，把阻塞放到消费者；若必须有界，先证明不存在环形等待。
4. **准入收口到单一 Worker**。同一 Turn 的准入判定需要全序；工具执行另派任务，Worker 只做判定。
5. **提交与关闭同临界区**。存在性检查与提交构造必须在同一把锁内，关闭与记账也在同一把锁内。
6. **临界区不放 `await` 与慢 I/O**。锁只覆盖 future 构造，不覆盖执行；记账路径保持短小。
7. **执行上下文用 `Weak` 入队**。派发时升级，失败即拒绝；队列不能延长执行寿命。
8. **取消失败要分类**。把等待失败拆成 `Cancelled` 与 `CellClosed`，并记录中断归因，不要合并成一个布尔值。
9. **取消后等待本体收敛**。`biased` 选择取消，但仍 `await` 在途 future；Worker 继续取下一条消息，执行侧负责收尾。
10. **给无界队列加预算**。门闩不限制生产者；在 Cell 级设置嵌套调用预算或取消阈值。
11. **测试三种交错**。关闭先到、提交先到、取消在等待中；断言只有一个终态，且没有孤儿完成记录。
12. **功能开关关闭时不要宣称保证**。`track_completeness=false` 时提交与关闭不共享锁；文档与测试都要标出这个边界。

## 总结与重点回溯

Code Mode 的派发难点不在“怎么调用工具”，而在“此刻是否允许调用”。Cell 的执行、工具的运行、关闭的记账与取消的传播是四条独立时间线；把回调直接接到工具上，等于让最不了解全局状态的一方做裁决。

`delegate.rs` 的答案是收口：无界通道接住回调，单一 Worker 串行准入，按 Cell 的 `watch` 门闩表达单调就绪，提交与关闭共享同一把锁，`Weak` 与取消分类负责清理。它没有消除所有竞态，而是把竞态变成可判定、可归因、可测试的少数几个终态。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表或证据 |
| --- | --- | --- | --- |
| 生产者只入队与标记，不判定准入 | 回调可能早于 `exec` 附加来源 | 第 1、2 节 | 图 1、`delegate.rs:37-49`、`delegate.rs:119-249` |
| 就绪是单调门闩，关闭用移除表达 | 等待期间的关闭必须同时触发取消令牌才能正确归因 | 第 3 节 | 图 2、`delegate.rs:51-57`、`delegate.rs:71-91`、`delegate.rs:101-108` |
| 提交与关闭共享同一临界区 | `track_completeness` 关闭时保证不成立 | 第 4 节 | 图 3、`delegate.rs:119-249` |
| 执行上下文以 `Weak` 入队 | 队列工作不能延长执行寿命 | 第 5 节 | `delegate.rs:46-49`、`delegate.rs:119-249` |
| 等待失败按 `Cancelled` 与 `CellClosed` 归因 | 取消令牌必须与关闭绑定 | 第 5 节 | 表 1、`delegate.rs:119-249` |
| 取消是协作式的，执行侧负责收敛 | 下游工具不响应取消时会长期挂起 | 第 5、7 节 | 表 3、`delegate.rs:119-249` |

> **表 4**：六条判据覆盖准入、就绪、提交、取消与清理，每条都带明确的失效前提。

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/tools/code_mode/delegate.rs:L37-L279`——`CodeModeDispatchBroker`、`CellDispatchGate`、`mark_cell_ready_for_dispatch`、`close_cell` 与 `start_turn_worker` 的取消/关闭收敛。
