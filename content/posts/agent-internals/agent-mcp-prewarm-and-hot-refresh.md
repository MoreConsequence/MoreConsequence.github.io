---
title: "Coding Agent 的 MCP 预热合并、热刷新单闸与调用前准入栅栏"
description: "基于 openai/codex @ 702e20e7 的 mcp_prewarm.rs、mcp_refresh.rs 与 mcp_runtime.rs，拆解 MCP 预热的有界合并与偏置轮询、BTreeSet 刷新原因的单闸发布，以及 prepare_mcp_call 的调用前准入栅栏。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "MCP", "Concurrency"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Coding Agent 的 MCP 预热合并、热刷新单闸与调用前准入栅栏

**TL;DR：** MCP 运行时的刷新不是“重连一次”这么简单：插件变更可以复用连接，却会改变技能资源；刷新原因会并发堆积；精确工具调用又不能与失效过程赛跑。Codex 用三层边界拆开这组矛盾：有界通道上的尽力预热、`BTreeSet` 原因合并与 `Semaphore` 单闸发布、以及 `prepare_mcp_call` 的调用前准入栅栏。

## 前言

MCP 服务器一旦挂上插件、认证与工具资源，刷新就会同时牵动三件事：连接是否可复用、技能资源是否仍有效、正在准备的工具调用会看到哪个版本。把三者都塞进一次“重建连接”里，代价高，而且无法表达“连接没变、资源变了”的中间状态。

`openai/codex` 在 `mcp_prewarm.rs`、`mcp_refresh.rs` 与 `mcp_runtime.rs` 中把刷新拆成预热、失效发布与调用准入三条链路。本文只讨论这三条链路的结构性取舍，不引入压测数字，也不把源码阅读当成线上验证。

> **核心命题卡**
> - **核心问题**：MCP 刷新请求并发到达时，如何既允许预热被合并或丢弃，又保证精确工具调用不读到过期资源？
> - **核心判断**：把预热降级为 best-effort 信号，把失效原因收敛到 `BTreeSet` 并通过同一道 `Semaphore` 闸门发布，最后用 `prepare_mcp_call` 在调用前强制收敛脏状态。
> - **适用边界**：适用于连接可复用、资源缓存会独立失效的 MCP 运行时；若每次变更都必须重建全部连接，本文的合并与单闸模型并不成立。
> - **跳读索引**：失效语义 → §1；预热合并与偏置轮询 → §2；原因去重与单闸发布 → §3；调用前栅栏 → §4；被放弃的捷径 → §5；代价与失效条件 → §6；总结反查 → §末。

---

## §1 MCP 刷新的成本主要落在失效语义而不是重连

把刷新理解成“断开再连”会掩盖真正的状态边界。`request_mcp_runtime_refresh` 的实现先调用 `invalidate_resource_caches()`，再委托 `request_mcp_runtime_reprojection(reason)`；这条顺序说明插件变更可以保留连接，但技能资源缓存必须失效。

更基础的边界写在 `mcp_runtime.rs` 的 L1-5 与 L78-90：`SessionConfiguration`、`TurnEnvironmentSnapshot` 与 `disabled_plugin_ids` 是不可变会话输入，`codex_mcp::McpRuntime` 是它们投影出的可变视图。输入只读、视图可换，刷新才有“重投影”这一形态。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：mcp_runtime.rs L1-5 / L78-90
// 不变量 0：会话输入只读，只有投影出的 McpRuntime 可变
// SessionConfiguration / TurnEnvironmentSnapshot / disabled_plugin_ids
//     -> codex_mcp::McpRuntime
```

输入不可变带来一个直接约束：插件或认证变化不能写回会话，只能生成一版新的运行视图。旧视图里的技能资源缓存若不显式失效，调用方就会读到上一版投影；失效语义的成本因此落在视图边界上，重连只是可选的实现细节。

| 方案 | 刷新动作 | 连接处理 | 主要失效模式 |
| --- | --- | --- | --- |
| 每次变更全量重连 | 关闭并重建所有 MCP 连接 | 丢弃可复用连接 | 无关变更也付出重连代价，连接状态被反复扰动 |
| 复用连接但不失效资源 | 保留连接，跳过资源缓存 | 复用连接 | 技能资源仍是旧视图，调用读到过期工具 |
| 失效缓存并重投影 | `invalidate_resource_caches()` 后 `request_mcp_runtime_reprojection(reason)` | 连接可复用 | 需要 `pending` 去重与单闸发布约束并发 |

> **表 1**：三种刷新策略的关键差异不在“连不连”，而在是否承认资源缓存可以独立于连接失效。

这也解释了为什么刷新链路要同时存在“预热”和“精确调用”两个消费者。预热追求的是把最新线程状态提前准备好，允许被合并、延后甚至丢弃；精确调用则必须在真正准备工具前确认脏状态已经收敛。两者的正确性责任不同，不能共用同一条阻塞路径。

---

## §2 预热通道用有界合并把刷新风暴压成最新状态

![图 1 · MCP 预热的有界合并与偏置轮询优先级](/images/codex-mcp-prewarm-coalescing.svg)

> **图 1**：`mcp_prewarm_tx.try_send` 把刷新请求压入有界通道，工作循环用 `biased` 的 `tokio::select!` 固定关闭、请求、认证变更的轮询顺序，关闭分支可以立即取消在途刷新。

`mcp_prewarm_tx.try_send(current_span_w3c_trace_context())` 的关键在 `try_send`：它不等待通道腾出容量。通道满时发送失败，刷新信号不会进入队列；这不是缺陷，而是预热被明确定位为 best-effort 的前提。工作循环只准备最新的线程状态，精确模型步骤仍然是正确性路径。

`start_mcp_prewarm_worker` 持有 `Weak<Self>`，由 `Arc::downgrade(self)` 得到，因此工作循环不拥有会话的强引用。循环内部使用 `tokio::select! { biased; }`，把 `shutdown.cancelled()` 放在 `requests.recv()` 与 `auth_changes.changed()` 之前。偏置轮询让关闭语义确定，不依赖各分支谁先就绪。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：mcp_prewarm.rs L36-82
loop {
    tokio::select! {
        // 不变量 1：biased 让关闭分支永远先于请求与认证变更被轮询
        biased;
        _ = shutdown.cancelled() => break,
        Some(_trace) = requests.recv() => {
            // 不变量 2：请求携带 W3cTraceContext，刷新只准备最新线程状态
            refresh_mcp_if_dirty().await;
        },
        _ = auth_changes.changed() => {
            // 不变量 3：认证变更写入 mcp.runtime.prewarm span，再走同一脏刷新
            refresh_mcp_if_dirty().await;
        }
    }
}
```

认证变更分支还有一个容易忽略的细节：它把 `auth_changed` 写进 `tracing::info_span!("mcp.runtime.prewarm", auth_changed)`，使同一条预热链路能够区分“普通刷新”与“认证触发的刷新”。这让日志和追踪保留因果，而不是把两类刷新压成同一个无字段事件。

---

## §3 刷新原因先去重再经同一道闸门发布

![图 2 · 刷新原因合并、失效窗口与单闸发布](/images/codex-mcp-refresh-single-gate.svg)

> **图 2**：`request_mcp_runtime_refresh` 先失效资源缓存、置 dirty，把原因写入 `pending`；工作循环的 `claim` 用 `std::mem::take` 取走全部原因，空集返回 `None`，非空才返回 `McpRefreshInvalidationGuard`；`claim_forced` 插入原因后恒返回守卫，runtime 更新最终经同一道 `Semaphore` 闸门发布。

`pending` 的类型是 `Mutex<BTreeSet<McpRefreshReason>>`：`BTreeSet` 负责有序去重，`Mutex` 保护取走与插入的临界区。`claim(thread_id)` 用 `std::mem::take` 一次性取走全部待处理原因，避免了“读取后清空”之间被新原因插入的窗口；如果取到空集，它返回 `None`，表示当前没有待处理的失效原因。

`thread_id` 在 `claim` 与 `claim_forced` 的签名里都是入参，但返回值 `Option<McpRefreshInvalidationGuard<'_>>` 的 `'_` 绑定刷新器借用，而不是 `thread_id`；因此守卫只能在发起借用的作用域内使用，跨不过 `claim` 的调用边界。

| 入口 | 对 `pending` 的动作 | 空集行为 | 返回 |
| --- | --- | --- | --- |
| `claim(thread_id)` | `std::mem::take` 取走全部原因 | 直接短路，无失效窗口 | `Option<McpRefreshInvalidationGuard<'_>>`，空集为 `None` |
| `claim_forced(thread_id, reason)` | `insert(reason)` | 不短路 | 恒返回 `McpRefreshInvalidationGuard<'_>` |

> **表 2**：`claim` 与 `claim_forced` 的差异集中在“空集是否允许短路”，这也是普通刷新与强制刷新在调用方语义上的分界。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：mcp_refresh.rs L65-78
let reasons = std::mem::take(&mut *self.pending.lock());
// 不变量 4：一次取走全部待处理原因，避免同一批原因被重复发布
// 不变量 5：reasons 为空时 claim 返回 None，非空才返回失效窗口守卫
```

`std::mem::take` 与 `clear` 的差别不只是写法：take 会把原因集合交还给调用方，clear 只会原地丢弃内容。`claim` 选择 take，才能让取出的原因继续参与后续的失效处理，而不是在锁内被无声清空。

原因不是 `claim` 自己制造的，而是上游触发路径写入的：`request_mcp_runtime_refresh` 先 `invalidate_resource_caches()`，再经 `request_mcp_runtime_reprojection(reason)` 置 dirty 并写入 `pending`。`claim` 只取走已排队的原因，守卫覆盖的处理窗口再经同一道 `Semaphore` 单闸发布 runtime 更新。触发与发布压成一步，失效与提交的先后就失去顺序。

`McpRefreshInvalidationGuard<'_>` 在这里承担的是作用域约束：调用方拿到守卫，就意味着这批失效原因进入了一个明确的处理窗口；空集不返回守卫，本次调用也就没有需要处理的失效原因。守卫不是“刷新成功”的证明，它只是把失效窗口限制在调用方的作用域内。

---

## §4 调用前栅栏必须先收敛脏状态再进入 runtime

![图 3 · 调用前准入栅栏与 Apps 工具的旁路刷新](/images/codex-mcp-call-admission-fence.svg)

> **图 3**：`prepare_mcp_call` 先 `await refresh_mcp_if_dirty()`；命中 `CODEX_APPS_MCP_SERVER_NAME` 时再 `await wait_for_apps_tool_refresh()`，最后统一进入 `mcp_runtime.prepare_call(advertised_tool)`。

预热可以被丢弃，但精确调用不能。`prepare_mcp_call` 的第一条语句就是 `self.refresh_mcp_if_dirty().await`，它把“调用准备”与“脏状态收敛”绑定在同一个 future 里。只要还有未发布的失效，调用就不会越过这道栅栏进入 runtime。

Apps 工具是第二条栅栏。Apps 的刷新会在 MCP runtime 锁之外获取工具，因此普通的 runtime 启动等待覆盖不到它；当 `advertised_tool.server_name() == CODEX_APPS_MCP_SERVER_NAME` 时，`prepare_mcp_call` 必须额外等待 `wait_for_apps_tool_refresh()`。这不是重复等待，而是补上一条锁外刷新路径。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：mcp_runtime.rs L61-76
async fn prepare_mcp_call(
    self: &Arc<Self>,
    advertised_tool: &ToolInfo,
) -> anyhow::Result<PreparedMcpCall> {
    // 不变量 6：任何工具调用先穿过 dirty 刷新栅栏
    self.refresh_mcp_if_dirty().await;

    if advertised_tool.server_name() == CODEX_APPS_MCP_SERVER_NAME {
        // 不变量 7：Apps 工具在 runtime 锁外刷新，必须单独等待
        self.wait_for_apps_tool_refresh().await;
    }

    // 不变量 8：统一进入 runtime 的 prepare_call，成功与失败共享同一出口
    self.services.mcp_runtime.prepare_call(advertised_tool).await
}
```

同一条 `refresh_mcp_if_dirty()` 栅栏也被 `wait_for_mcp_server` 复用：后者先收敛脏状态，再调用 `wait_for_server_startup(server)`。两条路径的差别在等待目标，而不在“是否检查脏状态”。把栅栏放在调用之前，而不是散落在各个 server 分支里，才能避免某条新分支忘记刷新。

---

## §5 三条被放弃的捷径各自崩在不同约束上

把三层压成更短的实现并不难，难的是压掉之后还能不能保住同一个正确性边界。下面三种写法都能通过“看起来能跑”的检查，却分别在诊断能力、生命周期与锁持有时间上失守。

| 被放弃的写法 | 表面省下的成本 | 在什么约束下失守 |
| --- | --- | --- |
| 用单一 `bool` 表示 dirty | 省掉原因集合的排序、去重与取走 | 并发触发被压成一个比特，丢失“因为什么脏”的诊断原因 |
| 预热工作循环持有 `Arc<Self>` | 省掉 `Weak` 升级与判空 | 会话多出一条由后台任务控制的强引用，析构被反向钉住 |
| 在 runtime 锁内刷新 Apps 工具 | 省掉 `wait_for_apps_tool_refresh()` 的额外等待 | 一次远程取工具把锁内时间拉长，阻塞其他调用准备 |

> **表 3**：三条捷径都只省掉了局部代码，代价却落在无法局部恢复的边界上。

`BTreeSet<McpRefreshReason>` 的价值不只是“能装多个原因”。`claim` 用 `std::mem::take` 把集合原样交给下游，调用方因此知道这次失效由哪些原因触发；换成单一 `bool`，写入时就把并发原因压成一个比特，`claim` 只能回答“脏过没有”。

诊断能力一旦丢失，下游只能把所有失效当成同一种处理；去重还在，因果却没了。单比特标记适合只需要“是否重算”的缓存，不适合需要按原因分别决策的运行时刷新。

工作循环持有 `Weak<Self>` 而不是 `Arc<Self>`，是为了不把会话生命周期交给后台任务。后台任务若持有 `Arc<Self>`，就等于给会话加了一条由任务控制的强引用；任务不结束，会话的析构计数就无法归零。`Arc::downgrade(self)` 把这条引用改成可失败的升级：会话先被释放时，升级返回 `None`，循环退出而不是把会话钉住。

Apps 工具的刷新在 MCP runtime 锁之外获取工具，因此 `prepare_mcp_call` 必须额外 `wait_for_apps_tool_refresh()`。若把取工具塞进 runtime 锁内，一次远程往返会把所有需要该锁的调用准备串行化；放在锁外，锁只负责发布 runtime 视图，代价是准入路径要显式补上一次锁外等待。

## §6 三层边界各自允许一种不完美

三层边界并没有消除复杂度，只是把复杂度放到了可命名的位置。预热的代价是“允许丢弃”：通道满时 `try_send` 失败，刷新信号不会排队等待；如果调用方把预热信号当成“刷新一定发生”的承诺，就会误判最新状态已经就绪。精确调用仍然必须自己穿过 `refresh_mcp_if_dirty()`。

偏置轮询的代价是“优先级不等于公平”。`biased` 让 `shutdown.cancelled()` 永远先被检查，其次是 `requests.recv()`，最后是 `auth_changes.changed()`；当请求分支持续就绪时，认证变更只能排在其后。这是用确定性关闭语义换取的顺序保证，不应被解读为三条分支获得同等调度机会。

另一条看似更简单的路是每次调用都同步刷新，或者完全依赖后台预热。前者把刷新成本压到每个调用上，后者在预热被丢弃时失去正确性保障。三层边界把这两种极端拆成可以分别承担的失败模式。

| 边界 | 入口 | 允许的失败 | 不允许的失败 |
| --- | --- | --- | --- |
| 预热合并 | `mcp_prewarm_tx.try_send` | 通道满时刷新信号不进入队列 | 把预热当作正确性保证 |
| 失效发布 | `claim` / `claim_forced` + `Semaphore` | `claim` 空集返回 `None` | 并发发布绕过单闸 |
| 调用准入 | `prepare_mcp_call` | Apps 调用多一次锁外等待 | 跳过 `refresh_mcp_if_dirty()` |

> **表 4**：三层边界各自允许一种“不完美”，但都不允许把该层的不完美外溢成正确性缺陷。

单闸的代价是等待。`Semaphore` 让 runtime 更新经过同一道闸门，能阻止并发发布同时进入提交点，却不会让失效本身变快；它的价值在于给发布一个确定的提交点。`claim` 的代价是每次取走全部原因，后到的 `claim` 可能看到空集并返回 `None`，调用方不能把 `None` 误读为“从未发生过失效”。

---

## 总结与重点回溯

MCP 热刷新的难点不在“连不上”，而在“连接还在、资源已经变了”时如何让不同消费者看到一致的边界。Codex 的答案是三层拆分：预热允许被合并或丢弃，失效原因在 `BTreeSet` 中去重后经单闸发布，精确调用则在进入 runtime 前强制穿过 `refresh_mcp_if_dirty()`。

这三层不是互相替代的保险，而是各自承担不同失败模式的边界。预热层吸收刷新风暴，失效层收敛并发发布，调用层兜住漏网的脏状态。理解它们的责任划分，比记住某个函数名更重要。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 会话输入不可变，只有投影视图可变 | 插件或认证变化不写回输入，只生成新视图 | §1 | `mcp_runtime.rs` L1-5 / L78-90 |
| 预热是 best-effort，不承担正确性 | 通道满时允许丢弃；精确调用仍需刷新 | §2 / §6 | 图 1；`mcp_prewarm.rs` L1-4 / L84-88 |
| `biased` 让关闭优先于请求与认证变更 | 认证变更可能被持续就绪的请求延后 | §2 / §6 | 图 1；`mcp_prewarm.rs` L36-82 |
| `pending` 用 `BTreeSet` 有序去重 | `claim` 空集返回 `None`，不能当成“从未失效” | §3 / §6 | 图 2；`mcp_refresh.rs` L65-78 / L80-87 |
| 失效与重投影分开执行 | 连接可复用，但技能资源缓存必须失效 | §1 / §3 | 表 1；图 2；`mcp_prewarm.rs` L24-28 |
| runtime 更新经同一道 `Semaphore` 发布 | 单闸约束发布，但不缩短失效本身 | §3 / §6 | 图 2；`mcp_refresh.rs` L16 |
| 调用前先收敛脏状态 | Apps 工具额外等待锁外刷新 | §4 | 图 3；`mcp_runtime.rs` L61-76 |

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/mcp_prewarm.rs`（全文 103 行）——best-effort 预热请求合并、worker 优先级与关闭取消。
- `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/mcp_refresh.rs`（全文 170 行）——刷新原因集合、`claim` / `claim_forced` 与单闸 `Semaphore` 发布。
- `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/mcp_runtime.rs`（全文 438 行）——`wait_for_mcp_server`、`prepare_mcp_call` 与调用前刷新/Apps 等待栅栏。
