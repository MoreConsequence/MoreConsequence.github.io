---
title: "Code Mode 的 wait 为何不是轮询：LiveCell 变体门禁与 MissingCell 的失败输出"
description: "基于 openai/codex @ 702e20e7f41fbea80d9619ebb2144e6a95b709b8 的 wait_handler.rs 实读源码，拆解 wait 的 yield、WaitOutcome::LiveCell 变体门禁、WaitOutcome::MissingCell 的失败输出、终态结算与 elicitation 屏障，说明请求 cell_id 为何只是路由句柄，以及 Yielded 为何不能触发 CellClosed。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "Code Mode", "并发控制", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Code Mode 的 wait 为何不是轮询：LiveCell 变体门禁与 MissingCell 的失败输出

**TL;DR：** `wait` 不是带超时的 sleep，而是“让出执行权、宿主用 `WaitOutcome::LiveCell` 变体确认、按 `RuntimeResponse` 三态结算”的契约。`cell_id` 只是路由句柄，关闭门禁是 `LiveCell` 变体。只有非 `Yielded` 终态才关闭；`MissingCell` 不是 service error，但 in-process 合成 failed `Result`，`success_for_logging=false`，模型看到 `Script failed`。

## 前言

Code Mode 让模型生成代码，代码在 Cell 中执行。模型需要等待时调用 `wait`，传入一个 `cell_id`、一个 `yield_time_ms`、一个可选的 `max_tokens`，以及一个 `terminate` 布尔值。表面看，这是一次带超时的睡眠；实际难点不在等待时长，而在“宿主如何确认这次等待到达了一个可关闭的 Cell”。

`WaitOutcome` 只有两个变体：`LiveCell(RuntimeResponse)` 与 `MissingCell(RuntimeResponse)`。只有 `LiveCell` 分支会被 handler 当作关闭门禁；`MissingCell` 也包裹一个 `RuntimeResponse`，但它的 id 是请求 id 的合成/校验结果，handler 不在该分支关闭。请求里的 `cell_id` 是 lookup key，不是第二套身份。

本文以 `wait_handler.rs:25-230` 为主切片，并交叉核验 `runtime.rs`、`service.rs`、`code_mode/mod.rs`、`telemetry.rs`、`context.rs`、`tool_lifecycle.rs` 与 gRPC 路径；切片边界在文末标注。

> **核心命题卡**
> - **核心问题**：当模型通过 `wait` 让出执行权时，宿主如何确认这次等待到达了一个可关闭的 Cell，并保证关闭、输出与取消不会作用在错误的变体或身份上？
> - **核心判断**：`wait` 的正确性来自三个分离：请求参数与**变体门禁**分离（只有 `WaitOutcome::LiveCell` 进入关闭路径），`Yielded` 与终态分离（`!matches!(Yielded)`），关闭记账与输出发布分离（barrier 必须在返回前完成）。请求 id 不是第二套身份：in-process 回显、gRPC 校验；`MissingCell` 不是 service error，但 in-process 合成的 failed `Result` 会让 `success_for_logging=false`。
> - **适用边界**：适用于 Cell 可被重放、可被终止、且 wait 返回需要归属到外层模型调用的 Agent 运行时；`MissingCell` 的 failed output 语义依赖 `handle_runtime_response`；单次同步调用、无 Cell 生命周期或不需要关闭记账的系统不必引入。
> - **跳读索引**：第一性模型 → §1；两条入口 → §2；变体门禁 → §3；`MissingCell` 与终态 → §4；elicitation 屏障 → §5；审计默认值 → §6；选型对比 → §7；失效边界 → §8；决策清单 → §9；回溯 → §末。

## §1 wait 的第一性职责是把执行权交还宿主

`wait` 的四个参数分别回答四个问题。`cell_id` 回答“调用方想等谁”，`yield_time_ms` 回答“这次让出多久”，`max_tokens` 回答“Server mode 下这次 observation 最多带多少”（terminate 请求把它称为 final observation），`terminate` 回答“这次是等待还是请求终止”。四个问题里，只有第一个涉及身份，而它最容易被误读：调用方给出的 `cell_id` 是 lookup key，不是宿主运行时的第二套身份。

如果 handler 只做一次 sleep 然后返回，模型会得到一个新的工具结果，却无法区分三种情况：Cell 仍在运行、Cell 已被宿主终止、runtime 报告 Cell 缺失或已关闭。轮询把这种不确定性推给模型，而模型没有宿主状态，只能根据上一次返回的文本猜测。

因此 `wait` 的第一性职责不是“替模型睡眠”，而是“把执行权交还宿主，并要求宿主给出一个可结算的答复”。这个答复至少包含三样东西：`WaitOutcome` 的变体（`LiveCell` 还是 `MissingCell`）、`RuntimeResponse` 的终态（`Yielded`/`Terminated`/`Result`），以及关闭时由谁记账。后文的四条主线，都是这三样东西的展开。

`wait_handler.rs:25-27` 只是 `CodeModeWaitHandler` 的结构体声明；`impl ToolExecutor<ToolInvocation> for CodeModeWaitHandler` 在 53-65 行，`tool_name()` 返回 `ToolName::plain(WAIT_TOOL_NAME)` 在 54-56 行。真正决定结算语义的是 `handle_call` 的分支与返回处理，而不是 struct 的形状。

1. **变体**：这次 wait 的 `WaitOutcome` 是 `LiveCell` 还是 `MissingCell`；只有前者进入关闭路径。
2. **终态**：`LiveCell` 里的 `RuntimeResponse` 是 `Yielded`、`Terminated` 还是 `Result`；`Result` 还可能带 `error_text`。
3. **记账**：什么时候记录 `WaitFinished`、完成派发侧收尾、发出 `CodeModeToolCallFact::CellClosed`。
4. **屏障**：返回结果之前，宿主是否还有未清空的 elicitation。

## §2 terminate 与 wait 共用参数面，在入口分叉、在 WaitOutcome 汇合

`handle_call` 先解析 `ExecWaitArgs`（`wait_handler.rs:30-38`），把请求 `cell_id` 包成 `CellId::new(args.cell_id)`（125 行），再按 `terminate` 分叉。

`terminate` 为真时调用 `code_mode_service.terminate(TerminateRequest { cell_id, max_output_tokens })`；否则调用 `code_mode_service.wait(WaitRequest { cell_id, yield_time_ms, max_output_tokens }, step_context.preempt.clone())`。

两条路径共享 `cell_id` 与 `max_output_tokens`，但语义不同：前者是请求终止，后者是请求让出。

`preempt` 是 `step_context` 里的抢占信号，`wait` 路径把它克隆进请求；`terminate` 路径不传它。从调用面看，`wait` 可以挂一个可被外层提前结束 observation 的信号，`terminate` 只带请求体。

![图 1 · wait 工具的两条入口与统一结算面](/images/fig-1-wait-dispatch.svg)

> **图 1**：两条入口只决定请求类型；汇合后的 `WaitOutcome` 才决定结算：`LiveCell` 进入响应 id 读取与 `Yielded` 分叉，`MissingCell` 只记 `CodeModeCellTiming::CellUnavailable` 并继续公共结算。

分叉与结算不是同一件事。`terminate` 与 `wait` 只决定发哪一种请求；如果两条入口各自维护关闭记账，`CodeModeToolCallFact::CellClosed` 就可能重复发出，或者在一条路径上被遗漏。把两条入口收敛到同一个 `WaitOutcome`，变体门禁、终态判断与关闭记账才能只写一次。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
let cell_id = CellId::new(args.cell_id);
match args.terminate {
    true => {
        code_mode_service.terminate(TerminateRequest {
            cell_id,
            // terminate：Server mode 下限制 final observation；Client mode 忽略
            max_output_tokens: args.max_tokens,
        }).await
    }
    false => {
        code_mode_service.wait(
            WaitRequest {
                cell_id,
                // 缺省时由 DEFAULT_WAIT_YIELD_TIME_MS 填充
                yield_time_ms: args.yield_time_ms,
                // wait：Server mode 下限制本次 observation；Client mode 忽略
                max_output_tokens: args.max_tokens,
            },
            // wait 路径额外携带可被外层提前结束 observation 的信号
            step_context.preempt.clone(),
        ).await
    }
}
.map_err(|error| {
    // 服务错误先记失败遥测，再转成模型可读的 RespondToModel
    telemetry.finish(false);
    FunctionCallError::RespondToModel(error)
})
```

代码里有两条约束值得单独指出。`yield_time_ms` 在缺省时落到 `DEFAULT_WAIT_YIELD_TIME_MS`；它表达的是请求侧的让出预算，不是宿主承诺的完成期限。`max_output_tokens` 只在 Server mode 下限制 observation：wait 请求是本次 observation，terminate 请求是 final observation；Client mode 会忽略它；把它当成两种模式通用的输出上限，会误判 Client mode 的行为。

错误处理也被收口到同一个出口：服务错误先 `telemetry.finish(false)`，再映射为 `FunctionCallError::RespondToModel`。这意味着 `wait` 失败是模型可见的对话事件，不是宿主进程的内部异常。模型可以据此决定重试、终止或换一个 Cell，而不是让一次服务错误升级为整个调用的崩溃。

## §3 关闭门禁是 LiveCell 变体，不是请求里的字符串

`WaitOutcome::LiveCell(response)` 是唯一能进入身份绑定与关闭路径的分支。源码注释写得很直接：`Only the host can confirm which cell this wait reached`。这句话确认的是“这次 wait 到达了一个存活 Cell”这个事实，而不是“响应里有一个与请求不同的 id”。`WaitOutcome::MissingCell(response)` 同样包裹一个 `RuntimeResponse`，但 handler 不在该分支关闭。

先把响应 id 的来源说清楚。in-process 路径里，`begin_wait` 与 `terminate` 把各自请求里的 `cell_id` 解构后交给 `runtime_response(&cell_id, ...)`；该函数把 `cell_id.clone()` 写进 `RuntimeResponse::{Yielded, Terminated, Result}`（`service.rs:252-269`、`287-298`、`500-527`）。

`runtime_cell_id()` 只是用同一个字符串构造 `runtime::CellId`（`service.rs:468-470`）。所以在 in-process 路径里，响应 id 就是请求 id 的回显。

gRPC 路径看起来不同：`runtime_response` 使用 host 返回的 `outcome.cell_id`（`grpc_session/conversion.rs:109-140`），但 `validate_wait_cell` 会在响应 id 与 `expected_cell_id` 不一致时直接报错（`grpc_session/operations.rs:421-438`；wait 在 371 行、terminate 在 418 行调用它）。

`validate_wait_cell` 同时匹配 `LiveCell` 与 `MissingCell`（426-428 行），所以 gRPC 路径的 id 校验不依赖变体。

因此 handler 也不可能收到一个“不同的运行时 id”。handler 里的 `runtime_cell_id`（157-161 行）是响应对象里的 `cell_id`；它不是一个独立的身份，而是 handler 对“已被服务层回显或校验过的请求 id”的本地命名。真正的门禁是变体：`LiveCell` 表示 host 确认这次 wait 到达了一个可关闭的 Cell；`MissingCell` 表示 runtime 报告 Cell 缺失或已关闭，handler 只记 timing，不关闭。

提取 id 之后，动作顺序是固定的：

1. `cell_trace.record_wait_target(&call_id)`：记录这次 wait 的目标（调用点，内部实现不在本次切片）。
2. `span.record("cell.id", ...)`：把响应 id 写进追踪面（171 行）。
3. `telemetry.cell_id = Some(...)`：用同一个 id 覆盖此前写入的请求 id（172 行）。
4. `executed_tool_calls.register_cell(runtime_cell_id, &call_id)`：注册到调用账本（173-176 行）。

这四个调用都没有 `Result` 或错误分支；这里的约束是顺序，不是失败处理：关闭动作发生在身份登记之后。把“顺序”写成“任何一步失败就不得关闭”，会让读者以为存在一套并不存在的错误传播。

为什么不能直接用请求里的 `cell_id` 关闭？因为关闭权威不在字符串里，而在变体里。请求 id 是一个可能指向已关闭 Cell 的 lookup key；源码注释同时记录了两件不同的事：重放期间重新解析旧式整数 `{"cell_id": 5}` 曾导致整个 trace 中止；即使是合法字符串，也可能指向一个已关闭的 Cell。前者是历史解析问题，后者才是 `MissingCell` 分支要处理的当前状态。把两者合并成“关闭错 Cell 会触发重放中止”，是因果误归因。

`CodeModeToolCallFact::CellClosed` 首次出现时写全名，是为了与 `DispatchInterruption::CellClosed` 区分：前者是发给分析管道的工具调用事实，后者是派发中断的枚举；两者不在同一层。

## §4 Yielded 只让出；MissingCell 不是 service error，但仍是 failed tool output

拿到 `runtime_cell_id` 之后，`LiveCell` 分支的核心判断只有一件事：`response` 是不是 `Yielded`。条件写成 `!matches!(response, RuntimeResponse::Yielded { .. })`（177 行），只有非 `Yielded` 才进入关闭分支。

这个否定条件很容易被读成“不是 Yielded 就是失败”，实际不是；`Terminated` 与 `Result` 都是正常终态，但 `Result` 仍可能是 failed script（`error_text=Some`）。

表 1 先把三层拆开：`WaitOutcome` 的变体、`RuntimeResponse` 的终态、`CodeModeCellTiming` 的 timing 记录。`WaitOutcome::LiveCell` 包装 `RuntimeResponse` 三态；前四行是 `LiveCell` 内部的 `RuntimeResponse`，最后一行是 `MissingCell` 变体，它携带的是 `RuntimeResponse::Result`（in-process 由服务层合成，gRPC 由 host 返回并校验）。

| 返回形态 | 宿主语义 | 结算动作 | 输出与边界 |
| --- | --- | --- | --- |
| `RuntimeResponse::Yielded`（在 `LiveCell` 内） | 让出执行权，Cell 仍存活 | 记录 wait 目标与响应 id，注册调用账本 | 不 `record_ended`、不 `finish_cell_dispatch`、不发 `CellClosed` |
| `RuntimeResponse::Terminated`（在 `LiveCell` 内） | 宿主主动终止 Cell | `WaitFinished`（`result_buffered_for=0`）、`record_ended`、`finish_cell_dispatch`、`CellClosed` | 不能当成 `Yielded` 继续等待 |
| `RuntimeResponse::Result { error_text: None }`（在 `LiveCell` 内） | Cell 产出成功结果 | 同上；`WaitFinished` 携带实际缓冲时长 | 不重复关闭 |
| `RuntimeResponse::Result { error_text: Some }`（在 `LiveCell` 内） | Cell 产出失败脚本 | 同上；`success_for_logging=false` | 模型看到 `Script failed`；不是 service error |
| `WaitOutcome::MissingCell` | runtime 报告 Cell 缺失或已关闭 | 只记 `CodeModeCellTiming::CellUnavailable`；不关闭 | 不早退；in-process 合成 `Result { error_text }`（gRPC host 返回并校验）继续进入输出 |

> **表 1**：`LiveCell` 是结算信封，`RuntimeResponse` 是其中三态；`Terminated` 与 `Result` 都关闭，但触发源不同；`MissingCell` 不关闭，却仍以 failed `Result` 进入输出层。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
let buffered_for = wait_outcome.result_buffered_for().unwrap_or_default();

if let WaitOutcome::LiveCell(response) = &wait_outcome {
    // 只有 LiveCell 分支读取响应 id 并登记关闭权威
    let runtime_cell_id = extract_response_cell_id(response);

    cell_trace.record_wait_target(&call_id);
    span.record("cell.id", &runtime_cell_id);
    telemetry.cell_id = Some(runtime_cell_id.clone());
    executed_tool_calls.register_cell(runtime_cell_id.clone(), &call_id);

    if !matches!(response, RuntimeResponse::Yielded { .. }) {
        record_timing(CodeModeCellTiming::WaitFinished {
            result_buffered_for: buffered_for,
        });
        cell_trace.record_ended(response);
        code_mode_service.finish_cell_dispatch(runtime_cell_id);
        emit_fact(CodeModeToolCallFact::CellClosed);
    }
} else {
    // MissingCell：只记 timing，不关闭，也不提前返回
    record_timing(CodeModeCellTiming::CellUnavailable);
}

// 两条分支都继续：host duration -> elicitation barrier -> wall_time
// -> handle_runtime_response -> telemetry.finish
```

这段控制流里最容易被写错的是 `else`。`MissingCell` 只记录 `CodeModeCellTiming::CellUnavailable`，然后继续走到 host duration、elicitation barrier、`wall_time`、`handle_runtime_response` 与 `telemetry.finish`（`wait_handler.rs:202-229`）。

它没有 early return：`MissingCell` 必须继续走到 host duration、barrier、`handle_runtime_response` 与 `telemetry.finish`。把它画成早退，会同时丢掉 barrier 与 “Script failed” 输出，正好违背源码。

`MissingCell` 的失败语义来自一条跨层链路。in-process 路径中，`begin_wait`/`terminate` 在 `runtime::Error::MissingCell | ClosedCell` 时返回 `WaitOutcome::MissingCell(missing_cell_response(...))`（`service.rs:270-275`、`299-304`）。

in-process 的 `missing_cell_response` 通过 `take_completed_event(&mut output, Some(error_text))` 构造 `CellEvent::Completed { error_text: Some("exec cell {cell_id} not found"), result_buffered_for: ZERO }`（`service.rs:546-555`；`cell_actor/mod.rs:477-486`）。

gRPC 路径不合成这个响应：host 返回 `MissingCell`，`conversion.rs:167-169` 映射它，`validate_wait_cell` 仍会校验 id（`operations.rs:426-428`）。

`handle_runtime_response` 对 `Result` 取 `error_text`，执行 `let success = error_text.is_none();`，所以 `MissingCell` 的 `success=false`。

`format_script_status` 返回 `"Script failed"`（`code_mode/mod.rs:326-340`）；`telemetry.finish` 用 `success_for_logging` 收尾（`wait_handler.rs:225-229`）。

因此，“`MissingCell` 不是失败”只在“不是 service error、不是 `Err(FunctionCallError)` 早退”这一层成立；在工具输出与遥测层，它是 failed script。

把这两层分开，才能同时解释为什么 handler 不关闭、为什么模型会看到 `Script failed`。

代码里的顺序也值得单独看。`WaitFinished` 只对 `LiveCell(Result)` 携带实际缓冲时长；`Terminated` 走 `unwrap_or_default()`，得到 `Duration::ZERO`（`runtime.rs:68-76`；`wait_handler.rs:178-185`）。

`record_ended` 把终态写进 trace（调用点，内部实现不在本次切片）；`finish_cell_dispatch` 完成派发侧收尾（它直接委托 `dispatch_broker.close_cell(cell_id)`，`code_mode/mod.rs:228-230`）；`CellClosed` 是发给分析管道的事实。四步的顺序如果颠倒，监控可能先看到关闭事实、后看到结束原因，归因链就断了。

`Yielded` 分支不执行这四步。它只完成身份登记，然后让 Cell 继续运行。把 `Yielded` 当成完成，会提前完成派发侧收尾，但 Cell 仍在运行；把 `Terminated` 当成 `Yielded`，则会继续等待一个已经结束的 Cell。两种误读的代价不对称，但都来自同一个错误：用“wait 返回了”代替“Cell 处于什么状态”。

![图 2 · wait 视角下的 LiveCell 状态与 MissingCell 分支](/images/fig-2-cell-lifecycle.svg)

> **图 2**：`WaitOutcome::LiveCell` 进入运行态；`Yielded` 回到运行态，`Terminated`/`Result` 进入关闭结算；`WaitOutcome::MissingCell` 只记 timing，不关闭、不早退；两条分支都在返回前穿过公共结算（barrier/格式化）。

`MissingCell` 那条不关闭的支路才是关键。它不经过 `finish_cell_dispatch`，却仍然经过 §5 的 barrier 与 `handle_runtime_response`；这正是“不是 service error”与“仍是 failed output”可以同时成立的原因。`Yielded` 的回环则是另一条分界：只有它能让 Cell 回到运行态。

## §5 wait 返回前必须先完成 elicitation 屏障

`wait` 返回之前还有一段结算。handler 先读取 `code_mode_host_duration`（如果宿主提供），再 `await exec.session.services.elicitations.wait_until_clear()`，然后计算 `wall_time`：优先用宿主上报的耗时，缺失时才退回 `started_at.elapsed()`。

最后统一走 `handle_runtime_response` 格式化输出，并用 `ToolOutput::success_for_logging` 作为 `telemetry.finish` 的成功判据（`wait_handler.rs:205-229`）。

elicitation 是宿主发起、等待调用方回应的交互；`wait_until_clear` 等待这些交互全部结束。它不是 Cell 的生命周期状态，而是宿主与调用方之间的待办队列。把它放在返回路径上，意味着一次 wait 的完成不能只看 Cell 的终态，还要看宿主是否还有未收尾的交互。

屏障的位置比它的实现更重要。当前代码把 `wait_until_clear` 放在格式化之前；真正的保证是 barrier 必须在 handler 返回前 await 完成。`handle_runtime_response` 只构造内存对象，模型看到结果的时点是 handler 返回，而不是格式化调用本身。把“格式化顺序”当成发布时点，会得出一个源码并不支持的因果结论。

`wall_time` 的选择也有边界。宿主耗时来自 `code_mode_host_duration`，本地 `elapsed` 只是兜底；如果总是用本地时间覆盖宿主时间，跨进程或跨机器的等待会被记成 handler 的本地耗时，延迟归因就会失真。

`telemetry.finish` 的成功判据是 `ToolOutput::success_for_logging`，不是“Cell 是否关闭”；`MissingCell` 与带 `error_text` 的 `Result` 会把它压成 false，`Yielded`/`Terminated` 不会因为“没有关闭”而被记失败。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
if let Some(host_duration) = wait_response.code_mode_host_duration() {
    record_host_duration(host_duration);
}

// 返回前必须完成：不是“格式化之前”，而是“handler 返回之前”
exec.session.services.elicitations.wait_until_clear().await;

let wall_time = wait_response
    .code_mode_host_duration()
    .unwrap_or_else(|| started_at.elapsed());

let result = handle_runtime_response(/* 参数由调用点提供 */);
telemetry.finish(result.as_ref().is_ok_and(ToolOutput::success_for_logging));
```

## §6 被丢弃的 future 默认记为 interrupted，且仍留下 Completed 事实

`handle_call` 的 tracing span 在进入时就把 `outcome` 初始化为 `interrupted`，`cell.id` 初始化为 `tracing::field::Empty`（`wait_handler.rs:77-90`）。这个默认值不是占位符，而是审计契约：如果 future 在 `await` 中途被丢弃，`CodeModeToolCallGuard::finish` 不会执行，span 就保留 `interrupted`，而不是被误读成成功。

`finish` 与 `Drop` 的分工需要分开说。`CodeModeToolCallGuard::finish` 设置 `status` 并记录 span outcome（`telemetry.rs:51-60`）；guard 的初始 status 是 `Interrupted`（45 行）；`CodeModeToolCallFact::Completed` 是在 guard 的 `Drop` 中发出的（`telemetry.rs:108-123`）。

所以 future 被丢弃时不是“完全没有记录”：`finish` 不执行，span 保留 `interrupted`，但 `Drop` 仍会发出一条 `status=Interrupted` 的 Completed 事实。

这里的 `guard.finish` 就是 §5 的 `telemetry.finish`：`telemetry` 是 `CodeModeToolCallGuard` 的变量名。显式失败（参数解析错误、服务错误）会提前调用 `finish(false)`；正常返回在末尾按 `success_for_logging` 调用；只有 future 在 `await` 中途被丢弃时，`finish` 不会执行。`cell.id` 则在 `LiveCell` 分支由宿主确认响应 id 后写入。

这个设计的价值在于把“没有收尾证据”映射成“中断”，而不是“成功”。对于 `wait` 这种可能长时间挂起的调用，异常收尾往往表现为 future 在 `await` 中途被丢弃，而不是返回一个错误码；如果默认值是 success，监控会把这些调用统计成正常完成。

代价是 `interrupted` 不是精确的失败分类。它只说明收尾没有发生，不区分 future 被丢弃的具体原因。需要更细的归因时，必须在 guard 之外补充取消来源；但默认值本身不应该被改成 success，否则连“这里可能有问题”的信号都会消失。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
let span = tracing::info_span!(
    "code_mode.handler.wait",
    outcome = "interrupted",
    cell.id = tracing::field::Empty,
);
let mut telemetry = CodeModeToolCallGuard::new(span, /* ... */);

// 显式成功/失败：telemetry.finish(...) 更新 status 与 span outcome
// future 被丢弃：finish 不执行；Drop 仍发出 status=Interrupted 的 Completed 事实
```

## §7 三种等待策略的对照：谁有权回答 Cell 状态

把这条路线放回选型空间，会看到三种常见做法。下面的对照是本文的分析框架，不是 Codex 的历史决策记录；“长阻塞”指一次调用内不返回中间信号的长轮询，也通常带超时。三者不是同一层的替代品，而是把不确定性放在不同位置：轮询把不确定性推给模型，长阻塞把它压在宿主，目标方案把它收口到一次可结算的 `WaitOutcome`。

| 对比维度 | 客户端轮询与 sleep | 长阻塞/长轮询（无中间信号） | yield 与宿主确认后再结算 |
| --- | --- | --- | --- |
| 身份权威 | 调用侧 `cell_id`，重放后可能失效 | 调用侧 `cell_id`，缺少运行时确认 | 宿主返回的 `WaitOutcome::LiveCell` 变体；响应 id 被回显/校验 |
| 执行权 | 模型侧反复发起工具调用 | 宿主侧长期占用一次调用 | 请求 `yield_time_ms`；宿主可加宽限期并受上限约束，`Yielded` 显式返回 |
| 关闭时机 | 由调用方猜测“应该结束了” | 完成或超时才返回，缺少让出信号 | 只有 `LiveCell` 且非 `Yielded` 终态才关闭；`MissingCell` 不关闭 |
| 关闭竞态 | 无统一记账，容易重复或遗漏 | 关闭与输出同路径，边界较粗 | `finish_cell_dispatch` 与 `CodeModeToolCallFact::CellClosed` 收口 |
| 审计信息 | 多轮轮询日志，身份链分散 | 成功与失败二元，缺少让出信号 | `interrupted` 默认值、`cell.id`、`CellClosed`、`MissingCell` timing、Drop 的 Completed 事实 |
| 模型上下文成本 | 每次轮询都产生一条工具结果 | 单次长等待，结果一次性返回 | 单次 wait 调用；`Yielded` 后可再次 wait；Server mode 下受 `max_tokens` 限制 |
| 适用边界 | 短任务、无宿主事件 | 不可取消的批处理 | 可让出、可终止、需要归因的 Code Mode |

> **表 2**：三种做法的差异不在速度快慢，而在“谁有权回答 Cell 状态”；目标列是本文的分析框架，不是 Codex 的历史选型记录。

轮询方案把等待拆成多次模型调用，每次返回都要重新解释 Cell 状态；它的成本不在 sleep，而在模型上下文里反复出现“还没好”的工具结果。长阻塞方案把等待压在宿主侧，模型只看到最终结果；它省掉了轮询，但丢掉了 `Yielded` 这个中间信号，也让让出期间的终止与归因缺少可观察的落点。目标方案把一次 wait 拆成“请求让出、宿主确认、终态结算”三段，代价是 handler 必须维护变体门禁、账本与屏障三套状态。

选型的关键不是“哪种等待更快”，而是“谁有权回答 Cell 现在是什么状态”。轮询让调用方猜，长阻塞让宿主替调用方决定，目标方案让宿主用 `LiveCell` 变体确认后再由 handler 结算。只有第三种能在 `Yielded` 与终态之间保持可归因的分界。

## §8 失效边界与反例

这套结构的成立依赖若干没有被类型系统表达的契约。把它们写成反例，比写成注意事项更有用。

| 失效模式 | 触发条件 | 代码锚点 | 后果 | 防线 |
| --- | --- | --- | --- | --- |
| 把 `Yielded` 当完成 | 只检查 `WaitOutcome` 是否为 `LiveCell` | `wait_handler.rs:177-200` | 提前 `finish_cell_dispatch`，Cell 仍在运行 | 以 `!matches!(Yielded)` 作为关闭条件 |
| 跳过变体门禁，直接用请求 id 关闭 | 不做 `LiveCell` 匹配，直接拿 `args.cell_id` 关闭 | `wait_handler.rs:153-204` | 关闭动作落在 host 未确认的 Cell 上 | 只在 `LiveCell` 分支使用响应 id 关闭 |
| 把旧式整数重放解析失败当成关闭后果 | 把 `{"cell_id": 5}` 的 replay abort 与“关闭错 Cell”合并 | `wait_handler.rs:154-156` | 误归因；源码只记录了历史解析中止 | 拆开历史解析、合法字符串指向 closed cell、关闭门禁三件事 |
| 把 `MissingCell` 当 service error 并早退 | 在 `CellUnavailable` 分支 `return Err`/提前返回 | `wait_handler.rs:202-229` | 跳过 barrier 与 `Script failed` 输出，模型看不到真实 failed script | 记录 timing 后 fall through，让 `success_for_logging` 决定输出 |
| 在 Client mode 依赖 `max_tokens` | 把 `max_output_tokens` 当成两种模式通用的上限 | `runtime.rs:28-43` | Client mode 忽略该字段，输出不受它约束 | 只在 Server mode 依赖 `max_output_tokens` |
| 跳过 elicitation 屏障 | 在 `wait_until_clear` 完成前让 handler 返回 | `wait_handler.rs:205-230` | 模型在宿主仍有挂起交互时看到结果 | barrier 必须在 handler 返回前 await 完成 |
| 用本地 elapsed 覆盖宿主耗时 | 不读 `code_mode_host_duration` | `wait_handler.rs:205-230` | `wall_time` 与宿主耗时不一致，归因失真 | 宿主耗时优先 |
| future 丢弃后宣称成功 | 只看 `Completed` 是否存在，忽略 span 的 `interrupted` 与 fact 的 status | `wait_handler.rs:77-90`；`telemetry.rs:45, 108-123` | 监控把中断统计成正常完成 | 以 `finish` 覆盖 status/span，并区分 `Interrupted` 的 Completed 事实 |
| wait 长期不返回 | 宿主侧等待不返回，或 elicitation 不清空 | `wait_handler.rs:139-147`、`205-230` | 调用被单个 wait 拖住 | 外层超时与 wait 取消；`preempt` 只结束本次 observation，不取消 Cell；`yield_time_ms` 不是完成期限 |

> **表 3**：这些边界不是实现瑕疵，而是“变体门禁 + 终态分叉 + 屏障”在特定契约下必然暴露的代价。

最危险的是把 `Yielded` 当完成。条件分支写错一个感叹号，就会在 Cell 仍存活时执行 `finish_cell_dispatch`；派发侧被提前收尾，但调用方看到的是“wait 成功”，而不是“Cell 被提前关闭”。这类错误不会在单次 wait 的返回值里暴露，只会在下一次回调失败时出现。

第二个是跳过变体门禁。源码注释里的重放中止是另一件事：它说的是重放期间重新解析旧式整数 `{"cell_id": 5}` 曾导致整个 trace 中止；即使合法字符串也可能指向已关闭 Cell。把这三件事拆开后，边界才成立：变体门禁防的是“host 没有确认这个 Cell 可关闭”，不是“字符串一定是错的”。

第三个是把 `MissingCell` 当 service error。它不是 service error，也不走 `?` 早退；它是一个 `Ok` 路径携带的合成 `Result { error_text }`，所以 `success_for_logging=false`，模型看到 `Script failed`。

如果把它映射成 `Err` 并让模型重试，模型会跳过公共结算，也看不到真实的 failed script；正确做法是让它 fall through，记录 `CodeModeCellTiming::CellUnavailable`，让输出层决定成功/失败。

还有一个边界是 `yield_time_ms`。它进入 `WaitRequest`，缺省时落到 `DEFAULT_WAIT_YIELD_TIME_MS`；`resolve_yield_timeout` 会对达到 `MIN_YIELD_TIME_FOR_GRACE`（10 秒）的请求加 `YIELD_GRACE_PERIOD`（1 秒），并受 `max_yield_time_ms` 上限约束（`service.rs:38-39`、`347-360`）。

本文不推断宿主内部如何计时，也不把它当成完成期限。把让出预算误读成超时，会让调用方在 Cell 仍正常运行时提前取消。

## §9 可直接落地的决策清单

1. **先定义关闭门禁**：请求 `cell_id` 只是 lookup key；只有 `WaitOutcome::LiveCell` 分支才允许关闭；`MissingCell` 只记 timing 并继续公共结算。响应 id 被 in-process 回显、gRPC 校验，`runtime_cell_id` 只是 handler 的本地命名。
2. **把 `Yielded` 建成显式存活信号**：它只登记身份，不触发 `record_ended`、`finish_cell_dispatch` 或 `CellClosed`；只有非 `Yielded` 的终态才按四步顺序结算。
3. **`MissingCell` 不是 service error，但仍是 failed output**：不要提前返回，不要映射成 `Err`；让它穿过 barrier 与 `handle_runtime_response`，由 `success_for_logging` 决定输出，模型会看到 `Script failed`。
4. **返回前完成 elicitation 屏障**：`wait_until_clear` 必须在 handler 返回前 await 完成；`wall_time` 优先宿主耗时，本地 `elapsed` 只做兜底。
5. **成功判据与关闭判据分离**：`telemetry.finish` 看 `ToolOutput::success_for_logging`；`MissingCell` 与带 `error_text` 的 `Result` 会失败，`CellClosed` 不是成功信号。
6. **span 初始值保守**：`outcome = "interrupted"`、`cell.id = Empty`；`finish` 更新 status 与 span，`Drop` 仍发出 `Interrupted` 的 Completed 事实。
7. **外层设置超时与 wait 取消**：`yield_time_ms` 是让出预算，不是完成期限；`preempt` 是提前结束本次 wait observation 的抢占信号，不取消 Cell；测试覆盖 `Yielded`、`Terminated`、`Result` 成功、`Result` 失败、`MissingCell` 与 future 中途丢弃六条路径。

## 总结与重点回溯

`wait` 的难点不在“等多久”，而在“等的是哪个变体、哪种终态、谁来收尾”。请求里的 `cell_id` 只负责路由，宿主用 `WaitOutcome::LiveCell` 变体确认 Cell 可关闭；响应 id 被回显或校验，`runtime_cell_id` 不是第二套身份。`Yielded` 只表示让出执行权，`Terminated`/`Result` 才触发关闭记账；`MissingCell` 不关闭，却会以 failed `Result` 进入输出层。返回结果之前，宿主挂起的 elicitation 必须先清空。

`wait_handler.rs` 的答案不是增加一个超时参数，而是把一次等待拆成变体门禁、终态判断、关闭记账、elicitation 屏障与审计收尾五个可分别验证的步骤。它没有消除等待本身的不确定性，而是把不确定性收敛成几个有名字的结果：`Yielded`、`Terminated`、`Result`、`MissingCell`，以及 future 被丢弃时的 `interrupted`。三个分离是判断，五个步骤是结算顺序，七条判据是落地检查；三者不是同一层计数。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表或证据 |
| --- | --- | --- | --- |
| 请求 `cell_id` 只做路由；关闭只在 `WaitOutcome::LiveCell` 分支 | 响应 id 被 in-process 回显 / gRPC 校验；`MissingCell` 不关闭 | §3 | 图 1、图 2、`wait_handler.rs:153-204`、`service.rs:252-269`、`grpc_session/operations.rs:421-438` |
| `Yielded` 只登记身份，不触发关闭 | 只有非 `Yielded` 终态才允许 `finish_cell_dispatch` | §4 | 表 1、图 2、`wait_handler.rs:177-200` |
| `MissingCell` 不是 service error，但 `success_for_logging=false` | in-process 合成 `Result { error_text }`；gRPC 由 host 返回并校验；模型看到 `Script failed` | §4、§8 | 表 1、表 3、`service.rs:546-555`、`code_mode/mod.rs:284-324, 326-340` |
| 返回前完成 elicitation 屏障 | barrier 必须在 handler 返回前 await；格式化顺序本身不是发布时点 | §5 | 表 3、`wait_handler.rs:205-230` |
| `wall_time` 优先宿主耗时 | 宿主未上报时才退回本地 elapsed | §5 | §5 代码块、表 3、`wait_handler.rs:209-211` |
| future 丢弃保留 `interrupted` | `finish` 不执行；`Drop` 仍发 `Interrupted` 的 Completed 事实 | §6 | 表 3、`telemetry.rs:45, 108-123` |
| 取消由外层超时与 wait 取消承担 | `yield_time_ms` 是让出预算，不是完成期限；`preempt` 只结束 observation | §8、§9 | 表 3、`service.rs:347-360`、`wait_handler.rs:139-147` |

> **表 4**：七条判据覆盖变体门禁、终态、失败输出、屏障、耗时、审计与取消，每条都带明确的失效前提。

> **证据边界**：本文只逐行实读 `wait_handler.rs:25-230`；`record_wait_target` / `record_ended` 的内部实现、`resolve_yield_timeout` 的完整计时，以及 gRPC host 生成 `MissingCell` 的过程不在本次切片内，正文只使用调用点与跨文件锚点。

## 参考资料

- `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`，`codex-rs/core/src/tools/code_mode/wait_handler.rs:L25-L230`（全文 252 行）——`CodeModeWaitHandler` 的 `yield_time_ms` / `max_tokens` / `terminate` 处理、`LiveCell` / `MissingCell` 分支与遥测。
- 同 commit 交叉核对：`codex-rs/code-mode-protocol/src/runtime.rs`、`codex-rs/code-mode-runtime/src/service.rs`、`codex-rs/code-mode-runtime/src/cell_actor/mod.rs`、`codex-rs/core/src/tools/code_mode/mod.rs`、`codex-rs/core/src/tools/code_mode/telemetry.rs`、`codex-rs/core/src/tools/context.rs`、`codex-rs/ext/extension-api/src/contributors/tool_lifecycle.rs`、`codex-rs/code-mode/src/grpc_session/operations.rs`、`codex-rs/code-mode/src/grpc_session/conversion.rs`——`WaitOutcome` 变体、in-process 与 gRPC 路径映射、关闭门禁与遥测。
