---
title: "Hook 触发 MCP 调用的 TOCTOU 准入闭包与线程路由守卫"
description: "基于 openai/codex @ 702e20e7 的 hook_mcp_executor.rs，拆解 Hook 触发 Bundled App MCP 调用时的三层防线：异步刷新前的准入令牌捕获、调用边界内的 admit 重跑与连接器恒等校验，以及 threadId 注入与 Web 运行守卫。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "MCP", "TOCTOU", "Hooks", "Security"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Hook 触发 MCP 调用的 TOCTOU 准入闭包与线程路由守卫

**TL;DR：** Hook 触发的 MCP 调用横跨两个异步窗口：工具集刷新与 `prepare` 解析。Codex 在 `hook_mcp_executor.rs` 中把准入做成三段式结构：刷新前捕获 `admit` 令牌，每次发布后重放检查，最后在 `call_with_admission` 的派发边界同时重跑授权与连接器恒等校验。线程侧的 `threadId` 注入与 `Weak<Session>` 即时升级，则把会话作用域与 Web 运行检查补进同一条调用链。

## 前言

Hook 让外部策略脚本可以改写或拦截 Coding Agent 的工具调用。直觉做法是在入口查一次权限，随后刷新工具集、解析目标、派发调用，把准入当成一个布尔开关。问题在于这三步之间隔着多个 await。工具注册表可以在刷新时发布新版本，Bundled App 的连接器可以在解析后重绑；一次检查通过对的可能是旧对象，真正派发的却是新对象。这类 check 与 use 之间的窗口，就是本文要拆的 TOCTOU 边界。

`openai/codex @ 702e20e7` 的 `codex-rs/core/src/hook_mcp_executor.rs` 没有把准入压成一次判断。它把授权令牌、刷新循环、调用边界闭包、线程元数据与 Web 路由守卫串成一条可重试链路。本文沿着这条链路的真实控制流，解释每个检查点为什么必须放在那个位置。

> **核心命题卡**
> - **核心问题**：Hook 触发的 Bundled App MCP 调用，如何在异步工具刷新与会话生命周期分离的前提下，保证派发瞬间的授权和目标身份仍然一致？
> - **核心判断**：准入不是一次布尔检查，而是“刷新前捕获令牌、每次发布后重放、派发边界内同时校验授权与连接器身份”的闭包；线程上下文（`threadId` 与 `Weak<Session>`）是会话作用域路由的前置条件。
> - **适用边界**：适用于工具集可热刷新、连接器可重绑、Hook 执行器不拥有 Session 强引用的宿主侧 MCP 网关；工具集静态且派发路径无 await 的实现不必引入世代令牌与重试循环。
> - **跳读索引**：失效窗口 → §1；循环与双闸 → §2；调用边界闭包 → §3；线程与 Web 守卫 → §4；代价与失效边界 → §5；总结反查 → §末。

---

## §1 为什么一次准入检查无法覆盖异步刷新窗口

把工具调用想成一次文件读写，TOCTOU 的经典条件是检查与使用之间对象可变。Hook MCP 调用把这个问题放大：检查阶段面对的是请求里的 `server` 与 `tool`，使用阶段面对的是刷新后的注册表与解析后的连接器。控制流里有三个会让对象变化的点：`refresh_mcp_if_dirty().await` 可能发布新工具集，`wait_for_apps_tool_refresh().await` 等待 Apps 工具落地，`prepare_app_hook_call(&call.tool).await` 则把请求名解析成可调用的 `prepared`。任何一个点之后，之前检查过的对象都可能不是即将派发的对象。

这三个点不是同一类操作。前两个属于注册表可见性，改变的是“有哪些工具可用”；第三个属于目标解析，改变的是“这个请求名最终指向哪个连接器”。把它们混成一次检查，等于用一个布尔值同时回答两个问题。

| 方案 | 检查时点 | 失效根因 | 典型失败 |
| --- | --- | --- | --- |
| 入口单检 | 刷新与 prepare 之前 | 两个 await 之间工具集或连接器可被重新发布 | 旧授权放行新目标 |
| 刷新后单检 | refresh 与 wait 之后 | prepare 本身也是 await，期间仍可发布 | 检查后目标被重绑 |
| 跨 await 持锁 | 整个刷新与派发期间 | 阻塞发布路径，刷新无法推进或相互等待 | 吞吐塌陷或死锁 |
| 世代令牌加重试 | 每次发布后与派发边界 | 仍需覆盖 prepare 与最终派发两个窗口 | 令牌失效即重来，代价是重试 |

> **表 1**：一次性检查的三种朴素变体都在某个 await 窗口失效，世代令牌把“是否有效”变成可在多点重放的判断。

表 1 的前两种方案都在某个 await 之后失去对象同一性；跨 await 持锁则用阻塞换取同一性，代价是把刷新路径挡在锁外：刷新无法推进，等待刷新的调用也无法拿到锁，系统在准入点上互相等待。另一条路是把 `prepare` 与派发整个包进一把读锁，让刷新无法插入。它把正确性交给互斥，却让读路径承担写路径的阻塞；刷新一旦需要等待正在进行的调用，而调用又在等待刷新完成，就会形成环路。乐观令牌把冲突变成重试，让读路径不必持有跨 await 的锁。

Codex 选择的路线是乐观捕获加失败重试，而不是锁住整条链路。这里有一个容易被忽略的时序前提：运行时失效发生在异步发布之前。也就是说，刷新任务会先让旧的准入令牌失效，再把新工具集异步发布出来。这个顺序决定了令牌必须在刷新之前捕获。若先刷新再拿令牌，拿到的可能是新世代的授权，而运行时仍在发布旧快照；检查会通过，`prepare` 却作用在旧运行时上。先捕获则让令牌成为“我检查时用的是哪一代运行时”的见证，发布一旦发生，令牌随之失效。

这也解释了为什么令牌不能是一个简单的 `bool`。布尔值只记录“当时通过”，不记录“通过的是哪一代”。闭包可以在任意点重新求值，才能把“当时”与“现在”做比较。

## §2 捕获令牌先于异步发布如何把准入变成可重试的世代校验

图 1 把循环展开成一条可读的控制流。循环头先调用 `capture_app_hook_admission()`，拿到一个可重复求值的 `admit` 闭包；它以 `Result` 表示“这枚令牌是否仍然有效”，而不是一个一次性布尔值。随后才进入两次异步等待。

![图 1 · Bundled App Hook 准入循环的令牌捕获与双次 admit 校验](/images/codex-hook-mcp-toctou-loop.svg)

> **图 1**：令牌在循环头捕获，两个检查点分别覆盖刷新窗口与 prepare 窗口，任一 Err 都折返重新捕获而不是继续使用旧句柄。

第一个 `admit()` 位于两次等待之后、`prepare` 之前。它的职责不是最终裁决，而是快速失败：如果刷新已经发布了新工具集，就没有必要再准备一个注定要丢弃的 `prepared`。这把重试成本压在循环头，而不是压在下游解析。`prepare_app_hook_call` 会解析目标工具并产出 `prepared` 对象，状态比一次令牌重放更多。把检查放在解析之前，避免在失效世代上继续做后续工作；把第二次检查放在解析之后，避免解析期间的新发布被漏掉。

两次等待覆盖了两个不同的刷新阶段：MCP 脏标记刷新与 Apps 工具刷新。循环在同一轮里依次等待两者，再统一用 `admit()` 判断这一轮是否仍然有效。

第二个 `admit()` 位于 `prepare_app_hook_call(&call.tool).await` 之后。`prepare` 自己也是 await，期间同样可能发生发布。若只在第一个检查点放行，`prepare` 完成后就不再复查，旧令牌会带着一个刚被刷新过的目标进入派发。两个检查点不是重复劳动，而是各自覆盖一个 await 窗口。任何一个返回 `Err` 都走 `continue`，丢弃当前的 `prepared`，回到循环头重新捕获令牌、重新刷新、重新解析。这里没有“修补旧句柄”的分支，失败路径只有重来。

重试的语义也要说清：`continue` 不是“拿同一个 `prepared` 再试一次”，而是把它整个丢弃。旧令牌已经失效，继续持有旧句柄只会把失效世代的对象带进下一轮；重新捕获让新令牌与新一次刷新、解析绑定在同一世代上。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 前置：session 已由 OnceLock<Weak<Session>> 升级为可调用句柄
// 不变量 1：准入令牌必须在任何异步刷新之前捕获
loop {
    let admit = self.runtime.capture_app_hook_admission();
    session.refresh_mcp_if_dirty().await;
    session.wait_for_apps_tool_refresh().await;
    // 不变量 2：刷新发布后旧令牌失效，必须回到循环头重新捕获
    if admit().is_err() {
        continue;
    }
    let prepared = self.runtime.prepare_app_hook_call(&call.tool).await;
    // 不变量 3：prepare 也是异步窗口，失败同样重试而不是继续使用旧句柄
    if admit().is_err() {
        continue;
    }
    // 调用边界闭包见图 2，授权与连接器身份在那里再次收口
    prepared.call_with_admission(Some(call.timeout), closure)?;
    break;
}
```

这段模型对应 `hook_mcp_executor.rs` 的 L70-85，调用边界闭包对应 L90-95。循环之前还有一道边界：`call.server == CODEX_APPS_MCP_SERVER_NAME && call.environment_id.is_none()`，错误信息是 `bundled App hook must use the host Apps server`。它把 Bundled App 的调用钉在宿主 Apps 服务器上，避免 Hook 借环境 ID 把请求引到别的执行域。

把这两件事放在一起看，准入的第一层不是“你有没有权限”，而是“你检查的是不是即将使用的那个对象”。令牌负责世代，循环负责重放，边界条件负责执行域。三者缺一，后面的闭包都只是在为一个错误的候选对象做最后确认。

## §3 调用边界闭包为什么必须同时重跑授权与连接器恒等

循环结束时，`prepared` 已经过了两次 `admit()`。直觉上可以直接派发，但带闭包的 `prepared.call_with_admission(Some(call.timeout), closure)` 仍然在调用边界内再跑一次检查。原因在于，前两次检查发生在调用之外，而调用边界是最后一个可以插入检查的位置。

![图 2 · 调用边界闭包内的授权重验与连接器恒等校验](/images/codex-hook-mcp-admission-closure.svg)

> **图 2**：闭包把 admit 重跑与连接器恒等压进同一次调用边界，任一谓词失败都不会让 prepared 进入派发。

闭包里有两个谓词。第一个是 `admit()?`：它重跑同一枚令牌，是成功路径上这枚令牌的第三次求值，确认授权世代在 `prepare` 之后到派发之前没有被撤销。第二个是 `bundled_app_hook_connector(&prepared) == Some(expected_connector)`：它确认 `prepared` 解析出的连接器仍然等于期望连接器，且连接器必须存在。

| 闭包策略 | 能拦截的失效 | 漏掉的缺口 |
| --- | --- | --- |
| 只重跑 admit | 授权在 prepare 后被撤销 | 授权仍有效但连接器被重绑 |
| 只比较连接器 | 目标在 prepare 后被替换 | 目标未变但授权已失效 |
| 两者同时执行 | 授权与目标身份都在派发瞬间成立 | 任一条件失败即中止调用 |

> **表 2**：授权与目标身份是两个正交维度，单独校验任何一个都会留下另一维的 TOCTOU 缺口。

这两个谓词检查的是不同维度。`admit` 回答“授权是否仍然有效”，连接器恒等回答“目标是否仍然是同一个”。授权有效并不自动说明目标身份未变，目标一致也不自动说明授权仍有效；只做其中一个，都会留下另一维的缺口。把两个维度交叉，会得到四种组合：世代相同且目标相同，调用可以继续；世代相同但目标不同，连接器恒等拦下；世代不同但目标相同，`admit` 拦下；两者都变，任一谓词都能拦下。真正危险的是第二种，因为它看起来像“授权仍然有效”，却已经把调用指向了另一个连接器。

连接器比较的是 `prepared` 解析出的对象，而不是请求里的 `server` 与 `tool` 名称。名称相等不代表解析结果相等：刷新后的注册表可能让同一个名字指向不同连接器。用解析后的对象做比较，才把“请求指向”升级为“实际目标”。

`Some(expected_connector)` 的写法也值得注意。它没有把缺失连接器当成默认通过，而是要求 `bundled_app_hook_connector(&prepared)` 返回 `Some` 且值相等。连接器解析不出来时，比较直接失败，而不是默认放行。本文的证据切片只覆盖这个比较动作，不覆盖 `expected_connector` 的捕获位置；能确认的是它在调用边界被用作比较基准，而不是它的来源。

更关键的是闭包执行的位置。它不是“先检查、再调用”的两个独立步骤，而是作为 `call_with_admission` 的参数，在调用边界内执行。检查与派发被收进同一个受控调用，超时也通过 `Some(call.timeout)` 一起传入，等待因此有界。超时本身不参与授权判断，但它给整个调用设定了最晚返回点；没有这个边界，派发阶段的等待可能无限延长，授权窗口也就失去了时间上限。把两个谓词都放进闭包，是为了让失败发生在派发之前。闭包返回 `Err` 时，`prepared` 不会进入运行时；闭包能控制的也正是派发之前这一段，派发之后的补救不在它的能力范围内。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 4：闭包在派发边界重跑 admit，不把检查留在边界之外
admit()?;
// 不变量 5：连接器必须存在且与 expected_connector 完全相等
anyhow::ensure!(
    bundled_app_hook_connector(&prepared) == Some(expected_connector),
    "connector changed at dispatch"
);
Ok(())
```

这段结构把“检查后使用”改成了“检查即使用”：闭包返回 `Ok` 才继续派发，返回 `Err` 则整个调用中止。它不能消除所有并发，但把最后一个可被刷新插入的窗口压到了闭包内部；闭包本身是同步的，不再给异步发布留出 await 点。

## §4 Hook 执行器如何用线程注入与 Web 路由守卫补齐会话上下文

Hook 执行器并不是 Session 的拥有者。`CoreHookMcpExecutor` 持有 `runtime: Arc<McpRuntime>`、`thread_id: ThreadId`，以及 `session: OnceLock<Weak<Session>>`。`runtime` 提供 `capture_app_hook_admission` 与 `prepare_app_hook_call` 等准入操作，`session` 提供刷新与 Web 检查所需的会话上下文。`OnceLock` 把弱引用的写入限制为一次，后续请求不能替换已经绑定的会话；Weak 则让执行器不延长 Session 的生命周期，真正需要校验时才在使用点升级。

![图 3 · Hook MCP 执行器的线程注入与 Web 运行守卫](/images/codex-hook-mcp-thread-web-guard.svg)

> **图 3**：threadId 把请求绑定到所属线程，两个 Web 路由谓词分别读取请求与已解析工具，命中后都必须先升级 Weak Session 再执行原始运行检查。

请求元数据里的 `threadId` 是会话作用域工具的路由前提。执行器把 `self.thread_id.to_string()` 以 `Value::String` 写进 `"threadId"`，因为会话作用域 MCP 工具需要所属线程 ID 才能找到正确的工具上下文。没有这个字段，工具名即使匹配，也可能落到错误的线程作用域。这个值来自执行器持有的 `thread_id`，而不是请求参数里的线程声明。路由因此收敛到执行器自身的状态上：调用方可以决定调用哪个工具，但不能通过请求元数据覆盖这次调用所属的线程。

Web 运行守卫出现在两个粒度上。请求级谓词 `can_route_to_web_run(&call.server, &call.tool, request_resource_uri(&metadata))` 用服务器、工具名和资源 URI 判断是否命中；解析级谓词 `registered_route_can_run_web_search(prepared.tool_info())` 则读取 `prepared` 解析出的 `tool_info`，再判一次。两个谓词的输入不同，覆盖的失效模式也不同。请求级谓词覆盖的是“这个 server 与 tool 组合本来就属于 Web 路由”；解析级谓词覆盖的是“请求名看起来普通，但解析后的 `tool_info` 具备 Web 能力”。前者能在 prepare 之前触发检查，后者必须等 prepare 之后才能判断。

第二次判定不是重复。请求名可能被刷新后的注册表映射到另一个工具；只看请求级谓词，分类依据仍是调用方声明的名字。读取 `tool_info` 则把判定落在实际解析出的工具上，和 §3 用连接器恒等校验目标身份是同一个思路：不要相信请求里的名字，要校验解析后的对象。只保留请求级谓词，会漏掉解析阶段才暴露的 Web 能力；只保留解析级谓词，则要在 `prepare` 之后才能拒绝，前面的请求级快速失败就失效了。两个谓词放在不同位置，分别承担“早拒绝”和“按实际对象复查”的职责。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 6：会话作用域 MCP 工具需要所属线程 ID 才能路由
metadata.insert(
    "threadId".to_owned(),
    Value::String(self.thread_id.to_string()),
);

// 不变量 7：Weak<Session> 必须在使用点升级，失败即中止而不是跳过检查
if can_route_to_web_run(
    &call.server,
    &call.tool,
    request_resource_uri(&metadata),
) {
    let session = self
        .session
        .get()
        .and_then(Weak::upgrade)
        .ok_or_else(|| anyhow::anyhow!("no live session"))?;
    check_raw_web_run(&session).await?;
}

// 不变量 8：prepare 之后按已解析的 tool_info 再判定一次 Web 路由
if registered_route_can_run_web_search(prepared.tool_info()) {
    let session = self
        .session
        .get()
        .and_then(Weak::upgrade)
        .ok_or_else(|| anyhow::anyhow!("no live session"))?;
    check_raw_web_run(&session).await?;
}
```

两个谓词命中后都走 `check_raw_web_run(&session).await?`。这里必须先把 `Weak<Session>` 升级成可用的会话句柄；升级失败时正确行为是中止，而不是跳过检查继续派发。Web 运行检查依赖活会话，没有会话就没有检查的前提。

## §5 失效边界集中在失效顺序与谓词覆盖度

- **失效顺序是承重假设**：令牌只在“先失效、后发布”的顺序下可靠。任何一条发布路径若先把新状态变得可见、再补失效，循环就可能带着旧授权通过。
- **持续刷新会放大重试**：模型里的循环没有退避，刷新风暴会让令牌反复失效，每次重试都要重做 refresh 与 prepare。正确性不受影响，活性取决于刷新最终能否收敛。
- **expected_connector 的可信度与时序**：恒等比较确认的是“与期望一致”，不是“期望本身可信”；它覆盖的也只是从期望值捕获到派发之间的窗口。如果期望值本身过期或来自被污染的来源，比较只会确认同一个有问题的值。
- **路由谓词的覆盖度**：Web 守卫只覆盖两个谓词能识别的路由。新增的 Web 能力路由若没有同步进谓词，就会绕过 `check_raw_web_run`。
- **闭包的同步性依赖实现**：闭包内部没有 await，才让检查与派发之间不出现新的异步窗口。若后续在闭包里加入异步操作，这条保证就不再成立。
- **每次派发的固定开销**：成功路径上三次 `admit()` 求值与一次连接器比较；每次失效还要重做刷新和解析。本文没有生产压测数字，这里的代价是结构性的，不是实测结论。

## 总结与重点回溯

本文拆解的是一条从“检查”走向“闭包”的准入链。Codex 没有试图在一次判断里解决所有并发，而是把对象世代、发布时点、授权身份、目标身份和会话上下文拆成可分别重放的检查点。真正可迁移的模式是：凡是检查与使用之间隔着 await，就不要把检查结果缓存成布尔值；捕获一个能见证世代的令牌，在每个发布点重放，并把最终的身份校验放进调用边界。代价是重试与重复校验，收益是失败时不会把旧授权和新目标拼在一起。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 源码锚点 |
| --- | --- | --- | --- |
| 令牌必须在异步发布前捕获 | 发布路径先失效、后可见 | §2 | 图 1 / `hook_mcp_executor.rs` L70-73 |
| 每个发布点后都要重放 admit | 检查点覆盖刷新与 prepare 两个窗口 | §2 | 图 1 / 同文件 L74-85 |
| 授权与连接器身份正交 | 两个谓词在派发边界同时成立 | §3 | 图 2 / 同文件 L90-95 |
| threadId 注入是会话作用域路由前提 | 工具确实按所属线程寻址 | §4 | 图 3 / 同文件 L41-45 |
| Weak 升级失败必须中止 | 无活会话时不得降级放行 | §4 | 图 3 / 同文件 L47-54 |
| Web 路由在 prepare 后复查已解析 tool_info | 谓词覆盖所有 Web 能力路由 | §4 | 图 3 / 同文件 L87-89 |

> **表 3**：全文核心判据、成立前提与证据锚点的反向索引，供从结论回溯正文与图表。

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/hook_mcp_executor.rs:L1-L95`（全文 136 行）——`CoreHookMcpExecutor` 的线程注入、Web 路由校验与 Bundled App 准入循环。
