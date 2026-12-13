---
title: "Agent 并行工具调用的读写锁屏障与有界调用账本"
description: "基于 openai/codex @ 702e20e7 的 parallel.rs 与 executed_tool_calls.rs，拆解并行工具调用的三层边界：读写锁把工具声明翻译成共享或独占的执行形状，取消分支用终态归属决定 await 还是 abort，结果账本用 Weak 引用与 256 槽位、1 MiB 元数据、1 MiB 单 Turn 结果体三道上限把审计证据与 Turn 生命周期解耦。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "并发控制", "Rust", "工具调用", "可观测性"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 并行工具调用的读写锁屏障与有界调用账本

**TL;DR：** 一轮 Agent 同时发起多个工具调用时，真正的并发单位不是“工具调用”，而是工具允许共享的观察窗口。`openai/codex @ 702e20e7` 的 `ToolCallRuntime` 用一把零尺寸 `RwLock<()>` 把只读工具放进共享读锁、把非并行工具压进独占写锁；guard 覆盖工具执行，工具返回后才释放并记账，持锁后还要复查预算，因为等待期间账户可能已被同伴耗尽。取消路径的判断标准也不是“用户是否取消”，而是“终态是否已有写者”：只有 `finishes_on_cancellation` 为假、`terminal_outcome` 为空且 handle 未完成时才允许 `abort()`。结果账本则用 `Weak<ResultBodyTurn>` 与 256 槽位、1 MiB 元数据、1 MiB 单 Turn 结果体三道上限，把审计证据与 Turn 生命周期解耦。

## 前言

Agent 一轮里并行发几个工具调用，看起来只是把 `await` 换成 `join`。但工具并不对等：读文件的调用可以彼此重叠，改工作区的调用必须互斥；有的工具收到取消就停，有的必须把清理动作做完。更麻烦的是，从“决定准入”到“真正派发”之间隔着预算检查、就绪等待与锁竞争，每一次等待都可能让先前的事实过期。

`codex-rs/core/src/tools/parallel.rs` 没有把这些问题压成一个布尔判断。它用 `RwLock<()>` 表达共享与独占两种执行形状，用外层 `select!` 仲裁取消，再把调用证据交给一个有界账本。本文沿着这条真实控制流，回答三个问题：锁到底保护什么、取消在什么条件下才允许抛弃执行、审计为什么必须用弱引用。

> **核心命题卡**
> - **核心问题**：当多个工具调用共享同一会话、工作区与预算时，如何在等待与取消交错的前提下，保证准入判断、终态归属与审计证据三者不互相污染？
> - **核心判断**：并行度由工具声明的执行窗口兼容性决定，不由调用方并发意愿决定；`abort` 的合法性来自“终态没有第二个写者”，不来自“用户取消了”；审计账本必须用弱引用与固定上限把证据和 Turn 生命周期解耦。
> - **适用边界**：适用于工具语义可声明、调用跨多个 `await`、且需要同时处理取消与结果回传的 Agent 运行时；工具全部无副作用且瞬时完成的场景，引入读写屏障只会增加调度开销。
> - **跳读索引**：第一性模型 → §1；真实准入路径 → §2；取消竞态 → §3；有界账本 → §4；选型对比 → §5；失效反例 → §6；决策清单 → §7；总结反查 → §末。

---

## §1 锁保护的不是数据，而是“谁能同时执行”

`RwLock<()>` 的负载是空元组，它不包裹工作区，也不包裹会话状态。这个细节决定了它的角色：它不是数据互斥锁，而是一张执行协议表。读锁表示“这次调用可以在其它读调用的陪伴下执行”，写锁表示“这次调用必须独占执行窗口，直到工具返回”。

把一次工具调用拆成四个阶段，就能看清为什么协议必须落在锁上：

- **准入前**：预算、就绪状态、取消信号都可能变化，任一检查都可能过期。
- **准入中**：调用尚未真正执行，但已经获得“可以开始”的资格；此时必须阻止不兼容的调用进入。
- **执行中**：工具开始产生副作用，锁必须继续覆盖这段执行；否则非并行工具会与并行工具重叠，声明本身失去意义。
- **落账前**：工具返回后释放 guard，再写结果账本；账本写入不属于执行窗口。

因此，锁的临界区边界应停在“工具返回”而不是“结果落账”。这也解释了 §2 中 `guard` 为什么必须在 `record_result_ready` 之前显式释放：结果记录属于证据链路，不应继续占用执行屏障。把两者混在同一个临界区里，账本写入的抖动会直接变成执行屏障的抖动。

## §2 读锁快路径与写锁屏障如何串起一次调用

![图 1 · 读写锁屏障下的准入与执行路径](/images/rwlock-barrier-flow.svg)

> **图 1**：`supports_parallel` 只决定取读锁还是写锁；真正的正确性来自锁前的预算检查、锁后的二次否决，以及工具返回后、记账前释放执行屏障。

调用进入时先执行 `recorder.prepare_direct_call` 与 `record_tool_call`，把“将要发生什么”写进账本，再进入 `AbortOnDropHandle::new(tokio::spawn(...))`。这个顺序意味着账本记录的是意图，不是结果；即使随后取消，入口记录仍然存在。

Spawn 之后先查 `session.work_budget().is_exhausted()`，再 `wait_until_ready(&session)`。预算检查放在取锁之前，避免一个注定被拒绝的调用占住锁；就绪等待也放在锁之前，避免“等工具就绪”被误当成“等锁”。这两步都不在临界区内，因此不会阻塞其它调用。

真正的分叉只有一处：`supports_parallel = router.tool_supports_parallel(&call)` 为真时取 `lock.read().await`，否则取 `lock.write().await`，两处等待都由 `.or_cancel_tool(&invocation_cancellation_token)` 包裹。读写锁在这里不是数据保护器，而是把“工具声明”翻译成“执行形状”的编译器：声明只读的工具可以同时执行，声明非并行的工具与所有调用互斥。

取到锁不等于准入仍然成立。等待锁的这段时间里，同伴可能已经耗尽账户，`session.tool_start_denial()` 可能从空变成有值。所以持锁后必须再查一次。这个二次检查是整条链路里最容易被省略、也最容易在并发下暴露的一步。

`router.dispatch_tool_call_with_state(...)` 返回后，代码先显式 `drop(_admitted_timing)` 结束准入计时，再 `drop(guard)` 释放执行屏障，然后才调用 `record_result_ready`。按记录下来的控制流，guard 从取锁后一直持有到 dispatch 返回，随后才被释放；工具返回后先释放屏障，再把结果写进账本。反过来，如果账本写入仍占着 guard，一个慢账本就会把读锁的共享窗口拖长。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 伪代码省略错误终态的具体构造，重点在 guard 的作用域与释放顺序。
// 不变量：并行能力由 router 根据工具声明判定，不由调用方猜测。
let supports_parallel = router.tool_supports_parallel(&call);
// 不变量：取消语义与并行语义分开建模，互不替代。
let finishes_on_cancellation = tool_runtime.finishes_on_cancellation();

// 不变量：同一把零尺寸锁同时表达共享与独占两种执行。
// parallel_execution 是 Arc<RwLock<()>>，克隆 Arc 后移入任务。
let lock = tool_runtime.parallel_execution.clone();
// 两处 lock.read() / lock.write() 的实际等待都由
// .or_cancel_tool(&invocation_cancellation_token) 包裹。
let dispatch_handle = AbortOnDropHandle::new(tokio::spawn(async move {
    // 不变量：预算检查发生在取锁之前，注定失败的调用不占锁。
    if session.work_budget().is_exhausted() {
        return /* 预算耗尽，直接结束 */;
    }
    // 不变量：就绪等待也发生在锁外，锁内不做工具级等待。
    tool_runtime.wait_until_ready(&session).await;

    let _admitted_timing = /* 准入计时 */;
    // 读锁与写锁是两种 guard 类型；这里按分支展开同一条执行边界。
    let outcome = if supports_parallel {
        // 不变量：只读工具共享执行窗口。
        let guard = lock.read().await;
        // 不变量：持锁后必须复查，等待期间预算或拒绝状态可能已经变化。
        if session.tool_start_denial().is_some() {
            return /* 二次否决，放弃派发 */;
        }
        // 不变量：dispatch 在 guard 内 await，读锁覆盖整个执行窗口。
        let outcome = router.dispatch_tool_call_with_state(...).await;
        // 不变量：工具返回后先结束计时，再释放读锁，最后进入结果记录。
        drop(_admitted_timing);
        drop(guard);
        outcome
    } else {
        // 不变量：非并行工具独占执行窗口。
        let guard = lock.write().await;
        if session.tool_start_denial().is_some() {
            return /* 二次否决，放弃派发 */;
        }
        // 不变量：dispatch 在 guard 内 await，写锁覆盖整个执行窗口。
        let outcome = router.dispatch_tool_call_with_state(...).await;
        // 不变量：工具返回后先结束计时，再释放写锁，最后进入结果记录。
        drop(_admitted_timing);
        drop(guard);
        outcome
    };

    // 不变量：计时与 guard 均已释放；账本写入不占执行锁。
    recorder.record_result_ready(...);
    outcome
}));
```

这段模型里有两条不变量值得单独记住：预算检查在锁前，拒绝检查在锁后；锁覆盖执行，不覆盖结果记录。前者减少无效竞争，后者防止账本写入延长执行屏障。把任意一条反过来，读写锁都会退化成昂贵且语义不清的全局互斥。

## §3 abort 的合法性来自终态归属而非取消信号

![图 2 · 取消分支的终态归属判定](/images/cancellation-race-state.svg)

> **图 2**：取消到达时先判断是否已有终态写者；`finishes_on_cancellation` 为真、终态已存在或 handle 已完成，都必须等待自然结束，只有三者皆假才允许 abort。

外层 `tokio::select!` 同时等待 `dispatch_handle` 与 `cancellation_token.cancelled()`。取消分支先看三个条件：`finishes_on_cancellation`、`terminal_outcome.get().is_some()`、`dispatch_handle.is_finished()`。

任一成立，就 `await dispatch_handle` 让它自然结束；三者都不成立，才 `abort()`，然后写入 `ToolCallOutcome::Aborted`、`notify_tool_aborted(...)`，返回 `Self::stopped_response`。

`finishes_on_cancellation` 放在最前，是因为它描述的是工具自身的收尾承诺。一个承诺“取消后仍会完成清理”的工具，如果被 `abort()`，清理可能只做了一半，而账本已经写了 Aborted；后续再写 Completed 就出现两个终态写者。此时错误不在取消本身，而在取消路径把“可抛弃”误判成了“应该抛弃”。

`terminal_outcome.get().is_some()` 检查的是“是否已经有别的路径写了终态”。即使当前分支是取消，也不能假设终态为空；同伴路径、工具回调或更早的完成通知都可能已经落值。`dispatch_handle.is_finished()` 检查的是“是否刚好在取消到达前完成”。此时 `abort()` 可能作用在一个已经完成的 future 上，结果要么被丢弃，要么与完成路径竞争。

把取消当成无条件 abort 的实现，常见症状是“取消后账本出现两条终态”或“工具清理了一半，下一次调用读到脏工作区”。这两种症状都不会在单线程测试里出现，只会在取消与完成真正交错时暴露。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 伪代码省略 select! 各分支的返回值包装，重点在终态判定与 abort 后的三步。
// 不变量：一次调用只能有一个终态写者。
tokio::select! {
    _ = cancellation_token.cancelled() => {
        if finishes_on_cancellation
            || call_state.terminal_outcome.get().is_some()
            || dispatch_handle.is_finished()
        {
            // 不变量：工具自行收尾或终态已定，abort 会制造第二个写者。
            let outcome = dispatch_handle.await;
            /* 沿用工具或既有终态 */
            outcome
        } else {
            // 不变量：仅在无人持有终态时才允许抛弃执行。
            dispatch_handle.abort();
            call_state.terminal_outcome.set(ToolCallOutcome::Aborted);
            notify_tool_aborted(...);
            Self::stopped_response
        }
    }
    _ = &mut dispatch_handle => {
        // 不变量：正常完成路径只写一次终态。
    }
}
```

注意 abort 之后的三步不是可选的收尾：写 `Aborted` 是终态归属，`notify_tool_aborted` 是账本通知，`stopped_response` 是调用方可见的返回。少任何一步，调用方都会看到“已取消但无终态”的悬空记录。

从 Rust 的析构语义看，guard 跨越 dispatch 的 await 之所以安全，是因为任务被 abort 时，栈上的 guard 会随 future 一起析构；锁不会永久留在已取消的调用上。取消路径真正需要小心的是终态归属，而不是锁的释放。

## §4 Weak 引用与三道上限把审计变成有界证据

![图 3 · 结果体账本的三道上限与捕获门禁](/images/result-body-ledger-bounds.svg)

> **图 3**：256 个待执行槽位、1 MiB 直接元数据与 1 MiB 单 Turn 结果体分别封顶；`ResultBodyCapture` 通过 Weak 升级依次检查 Turn 存活、鉴权代际与剩余额度，任一失败即丢弃。

`ExecutedToolCalls` 是 session 与 Code Mode broker 共享的 best-effort recorder。它从不对工具执行路径发起派发，也不 `await` 工具；它只记录“已经发生了什么”。这个定位决定了它不能成为主路径的背压源：记录失败可以丢证据，但不能拖慢或阻塞工具。

`ResultBodyTurn` 持有 `origin: Weak<TurnMetadataState>`、`owner: AuthOwner`、`auth_mode: AuthMode` 与 `retained: Mutex<RetainedResultBodies>`。`ResultBodyCapture` 则只持有 `Weak<ResultBodyTurn>`。弱引用的意义不是省内存，而是切断生命周期耦合：账本持有 capture 时，不会让一个已经结束的 Turn 继续留在内存里。

Capture 落账前要过三道门：

- `turn.owner.is_current()`：旧鉴权代际的结果不得写进当前账本。
- `MAX_PENDING_EXECUTED_TOOL_CALLS`：待执行槽位封顶 256。
- `MAX_TURN_RESULT_BODY_BYTES - retained.bytes`：单 Turn 结果体剩余额度。

三道门任一失败就丢弃。这不是“记录失败”，而是“有界账本的正常淘汰”。把 256 或 1 MiB 当成完整审计承诺，会在最需要证据的长 Turn 里先丢掉尾部记录。

同一文件还定义了 `MAX_RETAINED_DIRECT_METADATA_BYTES = 1 MiB`，约束直接调用元数据。它与结果体预算分开计量：把两者合并成一个池，会让元数据丰富的调用挤掉真正需要保留的结果体；反过来，把结果体算进元数据预算，又会让大结果提前触发元数据淘汰。

从字段组合看，账本不只按 Turn 分桶，还把鉴权代际纳入落账条件。日志可以晚到，证据必须归属正确；一个已经切换权限代际的迟到结果，即使内容真实，也不能写进新代际的证据链。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 伪代码省略互斥错误处理与返回类型细节，重点在三道门禁的顺序、数据来源与丢弃语义。
// 不变量：账本容量有界，捕获不延长 Turn 生命周期。
const MAX_PENDING_EXECUTED_TOOL_CALLS: usize = 256;
const MAX_RETAINED_DIRECT_METADATA_BYTES: usize = 1024 * 1024;
const MAX_TURN_RESULT_BODY_BYTES: usize = 1024 * 1024;

struct ResultBodyTurn {
    // 不变量：Turn 元数据只被弱持有，账本不是生命周期所有者。
    origin: Weak<TurnMetadataState>,
    owner: AuthOwner,
    auth_mode: AuthMode,
    // 不变量：结果体额度按 Turn 累计，而不是按单次调用重置。
    retained: Mutex<RetainedResultBodies>,
}

struct ResultBodyCapture {
    // 不变量：捕获不等于持有；Turn 释放后 capture 自然失效。
    turn: Weak<ResultBodyTurn>,
}

impl ResultBodyCapture {
    fn retain(&self, body_bytes: usize) -> Option<()> {
        // 不变量：升级失败说明 Turn 已释放，静默丢弃而不是复活它。
        let turn = self.turn.upgrade()?;
        // 不变量：旧鉴权代际的结果不得污染当前账本。
        if !turn.owner.is_current() {
            return None;
        }
        // 槽位与字节额度均读取自 turn.retained（Mutex<RetainedResultBodies>）：
        // 已保留条目数取 retained.by_id.len()，已用字节数取 retained.bytes。
        let retained = turn.retained.lock().await; // 省略互斥细节
        let pending_count = retained.by_id.len();
        let retained_bytes = retained.bytes;
        // 不变量：待执行槽位封顶 256，触顶即淘汰。
        if pending_count >= MAX_PENDING_EXECUTED_TOOL_CALLS {
            return None;
        }
        // 不变量：单 Turn 结果体不得超过 1 MiB，retained.bytes 逐次累计。
        if retained_bytes + body_bytes > MAX_TURN_RESULT_BODY_BYTES {
            return None;
        }
        // 落账：ToolResultBody 存入 retained.by_id，并累加 retained.bytes
        Some(())
    }
}

// 不变量：MAX_RETAINED_DIRECT_METADATA_BYTES 是独立预算，不与结果体互相挪用。
```

这三道门的顺序也有含义：先升级 Weak，再查 `owner.is_current()`，最后看槽位与字节。Turn 已经释放时，后面的鉴权与额度检查都不必做；鉴权代际不对时，也不应该占用槽位。把顺序倒过来，丢弃路径反而会付出一次无意义的额度计算。

## §5 四种并发形状的隔离与代价对照

| 方案 | 并发与隔离 | 取消与终态 | 审计与可观测性 | 主要代价 |
| --- | --- | --- | --- | --- |
| 全局 Mutex 串行 | 所有工具调用串行；隔离性最强 | 取消简单，但长工具会阻塞整个会话 | 账本天然全序，归属清晰 | 读并发为零；尾延迟被最长工具放大 |
| 无锁全并行 | 所有调用同时进入，依赖工具声明准确 | 取消无屏障，完成与取消竞争终态 | 账本需要额外归属字段，否则无法判重 | 正确性证据最弱；一次误声明即可脏读 |
| RwLock 读写屏障（Codex 样本） | 读读共享执行、读写互斥执行；按工具声明分流 | abort 前判 `finishes_on_cancellation` 与既有终态 | 有界 best-effort 账本，证据可淘汰 | 写者公平性依赖运行时；长读锁会拖慢写者 |
| 分区 Actor 队列 | 按工具或资源分区，分区内串行、跨区并发 | 取消需跨队列传播，终态仲裁点分散 | 可分区聚合，但跨区因果链更难还原 | 全局预算与跨工具顺序需要额外协调层 |

> **表 1**：四种并发形状在隔离、取消、审计与代价上的机制差异；读写锁不是吞吐最优解，而是“工具语义只有共享与独占两档”时的最小表达。

全局 Mutex 最容易证明正确：任何时刻只有一个工具在跑。代价是只读工具也被串行，长工具会阻塞整个会话。无锁全并行则把正确性押在工具声明永远准确上，一旦某个“只读”工具偷偷写缓存，读调用就会看到中间态。

分区 Actor 队列把不同工具分到独立执行者，隔离性好，但跨工具的全局顺序与共享预算更难表达；当多个分区同时申请同一账户预算时，仍需要一个全局仲裁点。它适合工具边界清晰、资源可静态分区的运行时，不适合“所有工具共享一个工作区”的场景。

RwLock 屏障处在两者之间：它不试图消灭竞争，而是把竞争压缩成“读读共享执行、读写互斥执行”两种形状，让并行工具在共享读锁下重叠执行，让非并行工具在写锁下独占执行。从机制反推，它优化的不是吞吐上限，而是“在工具语义只有只读与非并行两档时，用最小机制表达互斥”。代价是写者可能被持续的读者拖慢，且公平性依赖运行时实现；本文没有对具体调度器的公平性做实测，不能把“写者不会饥饿”当成默认事实。

## §6 读写锁与有界账本的六类失效边界

| 失效条件 | 触发机制 | 可观测信号 | 缓解 |
| --- | --- | --- | --- |
| 只读工具实际有副作用 | `supports_parallel` 误声明，读锁放行并发写 | 读调用返回中间态或脏读 | 把声明当契约测试；默认非并行，审查后才放行 |
| guard 持有到结果记录之后 | 临界区越过工具返回，账本写入仍占执行锁 | 写者等待随账本或序列化耗时增长 | 工具返回后立即 drop guard，再记录结果 |
| 持续读流量 | 读者不断进入，写者排队 | 非并行工具启动延迟上升 | 限制读并发或改用公平调度；监控写等待 |
| 取消时 abort 了自行收尾工具 | `finishes_on_cancellation` 为真仍执行 abort | 清理半完成或账本出现双终态 | 取消分支先判三条件，再决定 await 或 abort |
| 账本触顶 | 256 槽位或 1 MiB 额度用尽 | 尾部调用记录缺失 | 把账本当 best-effort；另建持久审计链路 |
| capture 强持有 Turn | 用 `Arc` 替代 `Weak`，账本成为生命周期所有者 | 会话内存随 Turn 数增长 | Weak + upgrade 检查 + 失败即丢弃 |

> **表 2**：读写锁与有界账本的六类失效条件；最危险的误用不是忘记加锁，而是把执行锁缩成派发锁、把 best-effort 账本当成完整审计。

最危险的误用不是“忘了加锁”，而是把执行锁缩成派发锁。一旦 `guard` 在 `dispatch_tool_call_with_state` 返回前就被释放，非并行工具就会与并行工具重叠执行，`supports_parallel` 的声明随之失效。第二危险的是把账本写入留在 guard 内：账本抖动会直接变成执行屏障的抖动。还有一种误用是把 `supports_parallel` 当成性能开关；它描述的是语义，不是优化等级，一个会写共享缓存的工具被标成并行，读写锁不会救它。

账本的失效更隐蔽。`best-effort` 意味着丢弃是设计内行为，不是异常；如果下游把它当合规审计，缺失记录会被误读成“没有发生”。需要完整证据时，应在账本之外增加持久化审计，并明确两者的保留策略与丢失语义。

## §7 可直接落地的决策清单

1. **先标注执行窗口，再谈并发**：每个工具默认独占，只有通过副作用审查后才允许共享。声明是契约，不是性能旋钮。
2. **把并行声明与取消语义分开建模**：`supports_parallel` 回答“能否共享执行窗口”，`finishes_on_cancellation` 回答“取消后谁收尾”。
3. **锁前做预算与就绪检查，锁后复查拒绝状态**：等待会改变事实，二次检查不是冗余。
4. **锁覆盖工具执行，但不覆盖结果记录**：guard 持有到工具返回，结果序列化与账本写入在释放之后。
5. **取消分支先判三条件，再决定 await 还是 abort**：不要用“用户取消”直接推导 abort。
6. **abort 后立即写 Aborted 终态并通知账本**：悬空的“已取消但无终态”比慢一点更糟。
7. **账本用 Weak 捕获，并用槽位与字节双预算封顶**：任何一道触顶都只丢证据，不阻塞执行。
8. **明确账本的丢失语义**：best-effort 账本不能替代合规审计；需要完整证据时另建持久链路。

## 总结与重点回溯

回到前言的问题：并行工具调用的难点不在“并发”，而在“并发前后的事实归属”。准入判断会过期，所以锁后要复查；取消会与完成竞争，所以 abort 前要确认终态没有第二个写者；审计会延长生命周期，所以 capture 必须是弱引用。三者合起来，才构成一个可取消、可归因、不会把会话钉在内存里的工具运行时。

`RwLock<()>` 在这套结构里只是一个很小的部件。它之所以有效，是因为外围的预算检查、二次否决、终态仲裁与有界账本各自守住了边界。把这些边界拆掉，单独留下读写锁，得到的不是并发，而是更难复现的竞态。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 并行度按执行窗口而非调用意愿分配 | 工具声明必须准确；误声明只读会脏读 | §1、§2 | 图 1、E-01 |
| 预算检查在锁前，拒绝检查在锁后 | 等待期间账户与预算可能变化 | §2 | 图 1、E-02 |
| 锁覆盖工具执行，不覆盖结果记录 | 工具返回后立即释放，账本写入不得延长执行屏障 | §1、§2、§6 | 图 1、表 2、E-02 |
| 取消分支先判终态归属 | `finishes_on_cancellation` 或既有终态为真时必须等待 | §3 | 图 2、E-03 |
| abort 后必须写 Aborted 并通知账本 | 否则出现“已取消但无终态”的悬空记录 | §3、§7 | 图 2、E-03 |
| 账本用 Weak 捕获，不延长 Turn 生命周期 | Turn 释放后 capture 必须静默失效 | §4、§6 | 图 3、表 2、E-04 |
| 槽位 256、元数据 1 MiB、结果体 1 MiB 分别封顶 | 触顶只丢证据，不改变工具执行结果 | §4、§6 | 图 3、表 2、E-04 |
| best-effort 账本不等于完整审计 | 需要完整证据时必须另建持久链路 | §4、§6 | 表 2、E-04 |

*(注：文中源码符号与常量均锚定至文末参考文献对应 Commit；`wait_until_ready` 的内部等待策略、RwLock 调度器公平性与 `ToolResultBody` 的序列化细节不在本次一手阅读范围内，本文不展开。)*

---

## 参考文献

- **[E-01]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/tools/parallel.rs:L44-L80`（`ToolCallRuntime` 字段：`parallel_execution: Arc<RwLock<()>>`、`step_context: Arc<StepContext>`、`tracker: SharedTurnDiffTracker`、`timing: Option<DirectToolTiming>`）。
- **[E-02]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/tools/parallel.rs:L117-L180`（`handle_tool_call` / `handle_tool_call_with_source`：前置 `prepare_direct_call` / `record_tool_call`、`tool_supports_parallel` 与 `finishes_on_cancellation` 判定）。
- **[E-03]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/tools/parallel.rs:L220-L487`（`AbortOnDropHandle` 内的预算检查、`wait_until_ready`、`lock.read()` / `lock.write()`、`.or_cancel_tool(...)`、锁后 `tool_start_denial()` 复查、dispatch 返回后释放 `_admitted_timing` 与 `guard`，以及外层 `select!` 的取消仲裁）。
- **[E-04]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/tools/executed_tool_calls.rs:L55-L120`（`MAX_PENDING_EXECUTED_TOOL_CALLS = 256`、`MAX_RETAINED_DIRECT_METADATA_BYTES = 1024 * 1024`、`MAX_TURN_RESULT_BODY_BYTES = 1024 * 1024`、`ExecutedToolCalls`、`ResultBodyTurn` 与 `ResultBodyCapture` 的 `Weak` 捕获与落账门禁）。
