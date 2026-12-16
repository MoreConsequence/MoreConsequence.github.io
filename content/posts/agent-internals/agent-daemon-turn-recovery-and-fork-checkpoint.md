---
title: "守护进程只恢复已记录输入的回合，评审分叉只打包可追溯的窗口"
description: "基于 openai/codex @ 702e20e7 的 daemon_recovery.rs 与 guardian_checkpoint.rs，拆解守护进程重启后如何用 RecordedTurnInput、单个本地 FromThread 环境与未取消任务三道证据决定是否恢复回合，以及 guardian 分叉如何用 Compacted 窗口链、递归终止条件与 V2 根历史版本构造可评审检查点。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "OpenAI Codex", "守护进程", "崩溃恢复", "检查点", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 守护进程只恢复已记录输入的回合，评审分叉只打包可追溯的窗口

**TL;DR：** 守护进程重启后的恢复不是复活旧任务，而是用持久记录重新准入一个新回合。`interrupted_turn` 依次要求 `active_turn` 中仍有 task、任务为 `TaskKind::Regular` 且取消令牌未触发、`RecordedTurnInput` 已进入 rollout writer、环境快照恰好是一个可解析的本地 `FromThread` 环境，任一条件缺失就返回 `None`。评审分叉也不是复制转录，而是先让私有受信评审者终止递归，再用一个 `Compacted` 项携带替换历史、窗口链、资源来源与 token 计量，并按存在性追加 `WorldState`、`TurnContext` 与 `TokenCount`。两条路径共享同一条纪律：只从已记录证据重建，证据缺口处不动作。

## 前言

一个 Agent 守护进程在第四十轮工具调用中途被杀掉。重启脚本看到 rollout 里有这个会话，最直觉的恢复方式是“把最后一条用户消息再跑一遍”。这个动作在三种情况下会把系统带进更坏的状态：输入还没写进 rollout，重跑会造出第二条事实；回合已经被用户取消，重跑等于复活一个被放弃的动作；环境是远程的或多环境的，重启后的进程根本拿不回同一套身份与配置。

`openai/codex` 在 `daemon_recovery.rs` 与 `guardian_checkpoint.rs` 里给出的答案不是“更聪明的重放”，而是一组拒绝条件。恢复函数先证明输入已经进入 rollout writer、任务仍是常规任务且未被取消、环境仍能被快照成唯一的本地 `FromThread` 环境，然后才返回一组重新开始回合的参数。评审分叉则先证明“这个评审者不需要再被评审”，再把压缩窗口链、资源来源与 token 计量打包成一个检查点。两段代码解决的不是同一个业务问题，却共享同一条纪律：只从已记录的证据重建，证据缺口处返回 `None`。

> **核心命题卡**
> - **核心问题**：守护进程重启后，哪些回合可以被恢复，哪些必须放弃；评审者需要分叉会话历史时，哪些状态必须进入检查点，哪些必须被递归终止？
> - **核心判断**：可恢复性与可评审性都不是运行时属性，而是记录完备性的函数。恢复用 `RecordedTurnInput`、任务准入与单本地 `FromThread` 环境做 fail-closed 判定；分叉用 `trusted_guardian_reviewer` 终止递归，再用 `Compacted` 项携带窗口链与资源来源。两者的正确行为都不是“尽量恢复”，而是“证据不足就不动作”。
> - **适用边界**：适用于有持久 rollout、需要在进程重启后重新准入回合、且评审历史本身可能被压缩的 Agent 守护进程。若会话完全无持久化，或评审者永远只面对原始未压缩转录，这些门禁的大部分条件没有落点。
> - **跳读索引**：恢复的第一性模型 → §1；输入证据与 flush 义务 → §2；环境与返回形状 → §3；评审递归终止与检查点打包 → §4；选型对比 → §5；失效反例 → §6；决策清单 → §7；总结反查 → §末。

---

## §1 重启后的恢复不是复活旧任务，而是用记录重新准入一个新回合

进程重启时，内存里的任务对象、取消令牌、在途工具调用一起消失；rollout 记录留下的是输入、归属与已经发生的写入。恢复函数能做的只有一件事：判断“用这些记录重新开始这个回合”是否仍然安全。它不能把旧任务对象从磁盘里变回来，也不应该假装在途的副作用从未发生。

把这个问题拆成三类证据，恢复的判定顺序就出来了。第一类是任务准入：`active_turn` 里还有没有 task，task 是不是 `TaskKind::Regular`，取消令牌有没有触发。第二类是输入证据：`RecordedTurnInput` 标记是否已经进入 rollout writer。第三类是环境可重建性：`snapshot_now()` 能否给出恰好一个本地环境，且其配置来源是 `FromThread`。三类证据分别回答“这个回合还该不该继续”“它的输入是否已经留下事实”“它原来所在的环境能否被重建”。

三类证据在实现里拆成四道闸门：任务存在性与任务准入各占一道，输入与环境各占一道。

![图 1 · 恢复闸门的五级证据链](/images/fig-1-recovery-gates.svg)

> **图 1**：恢复沿任务存在性、任务准入、输入落盘、环境可重建、参数返回五级推进；任一级缺失都进入同一条 fail-closed 出口，而不是用默认值补齐。

`interrupted_turn` 的返回类型是 `Option<...>`，内部用一串 `?` 把缺失证据转成 `None`。这不是 Rust 的语法习惯，而是策略声明：恢复是一个可以被拒绝的动作，拒绝不需要异常，也不需要半成品状态。函数没有先构造一个“待恢复回合”再逐项校验；它先读证据，任何一项不成立就退出。于是调用方拿到的要么是一组完整参数，要么是明确的“没有可恢复回合”，不存在“恢复了一半”的中间态。

这也解释了为什么恢复产物是参数而不是任务。返回元组里的 `sub_id` 标识这次提交，`TurnStartOptions` 携带重新开始所需的归属与策略字段，环境选择说明新回合该落在哪里。旧任务的在途执行不在返回值里，恢复因此不是时间旅行，而是带着旧归属重新准入。

这条纪律在评审分叉里会以另一种形式出现：不是恢复一个回合，而是决定哪些历史证据可以进入检查点。

## §2 RecordedTurnInput 用类型存在性证明写入次序，而不是用布尔位声明状态

`RecordedTurnInput` 是一个零大小的标记类型，放在回合上下文的 `extension_data` 里。它的语义只有一句：回合输入与回合启动注入已经进入 rollout writer。读取侧只做一件事——`extension_data.get::<RecordedTurnInput>()?`。标记存在，前置条件成立；标记缺失，恢复直接返回 `None`。

用类型存在性而不是布尔字段，差别在写入次序。布尔位可以被提前置真：代码先写 `recorded = true`，再去做真正的写入，中间崩溃就会留下“声称已记录、实际没记录”的状态。标记类型只能在写入路径走完之后插入；读取侧把“类型存在”当作“写入路径已经走过”的证明，不需要再信任一个可能被错序设置的标志位。它把一条时序契约编码进了类型系统，而不是编码进注释。

标记只证明输入进入 writer，不证明它已经落盘。这是本节最容易被忽略的一层：从“调用方仍须 flush”这条义务反推，writer 不是最终落盘；真正的持久化还要靠调用方在捕获之后 flush rollout。`interrupted_turn` 把这条义务留给调用方，函数本身不替调用方落盘。于是恢复需要两把钥匙同时转动——标记证明次序，flush 证明耐久；缺任何一把，重启后的记录都可能不完整。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn interrupted_turn(&self)
    -> Option<(String, TurnStartOptions, TurnEnvironmentSelection)> {
    let active = self.active_turn.lock().await;
    // 不变量 1：拿不到 task 就没有恢复对象，直接返回 None。
    let task = active.as_ref()?.task.as_ref()?;
    // 不变量 2：只有常规任务且取消未触发才可恢复；取消中的回合不得复活。
    if task.kind != TaskKind::Regular || task.cancellation_token.is_cancelled() {
        return None;
    }
    let context = &task.context;
    // 不变量 3：输入与启动注入必须已进入 rollout writer，标记缺失即拒绝。
    context.extension_data.get::<RecordedTurnInput>()?;
    // 不变量 4：标记不证明落盘；调用方仍须在捕获后 flush rollout。
    // 这项义务在调用侧完成，本函数不替调用方持久化。

    // 不变量 5：快照必须恰好包含一个环境，多环境无法无歧义恢复。
    let environments = self.services.turn_environments.snapshot_now();
    if environments.environments.len() != 1 { return None; }
    // 不变量 6：该环境必须能解析为本地单环境。
    let environment = environments.single_local_environment()?.selection();
    // 不变量 7：配置必须来自线程；远程身份与配置不跨守护进程重启。
    if environment.config != EnvironmentConfigState::FromThread { return None; }

    // 不变量 8：只返回重新开始回合所需的归属、选项与环境。
    let options = self.recovered_turn_start_options(&context.sub_id);
    Some((context.sub_id.clone(), options, environment))
}
```

读这段模型要抓住 `?` 的位置。`active.as_ref()?.task.as_ref()?` 在同一个表达式里做了两次拒绝：没有活动回合，或者活动回合没有 task，都直接退出。`get::<RecordedTurnInput>()?` 又是一次拒绝，它把“输入尚未进入 writer”与“输入已经进入 writer”分开。`single_local_environment()?` 把“存在环境”与“存在一个可被选中的本地环境”分开。每一次 `?` 都是一条负向证据，而不是一个默认分支。

`recovered_turn_start_options` 从 `self.state` 锁中读取持久化的回合归属，再据此构造 `TurnStartOptions`。清单没有展开该函数的字段映射，因此本文不虚构它如何逐字段还原；能确认的是它读取的来源是持久化归属，而不是内存里的临时参数。恢复选项因此与旧回合保持同一套归属，而不是凭调用方重新猜一遍。

## §3 环境快照必须恰好是一个可重建的本地环境

恢复除了输入，还需要一个可落地的环境。`snapshot_now()` 在恢复时重新取一份当前进程看到的环境快照，随后连续做三次拒绝：环境数量必须恰好为一；这个环境必须能被 `single_local_environment()` 选中；它的配置必须是 `EnvironmentConfigState::FromThread`。三次拒绝分别对应三种不同的不确定性——不知道是哪一个、不是本地可重建的、配置来源不在持久化范围内。

“恰好一个”不是保守，而是消歧义的最低条件。快照里出现多个环境时，恢复函数没有额外证据判断旧回合属于哪一个；随便取第一个，等于把一次恢复变成一次猜测。`single_local_environment()` 则要求快照里存在一个可被解析为本地单环境的选项，远程环境即使数量为一，也无法在重启后重新证明自己仍是同一个远程身份。最后一道 `FromThread` 把配置来源限定在线程本身，而不是远程身份；清单明确说明远程身份与配置不跨守护进程重启持久化，因此恢复只接受这一类来源。

这三道条件也说明恢复不是“从磁盘读回一切”。持久记录提供输入与归属，`snapshot_now()` 提供的是重启后这一刻的环境事实；恢复把两类来源拼在一起，任何一半不成立都拒绝。把环境快照误当成持久状态，或者把持久记录误当成当前环境，都会让恢复在一个看似完整、实际错位的世界上继续。

返回元组把恢复的产物限定为三样东西：`sub_id`、`TurnStartOptions` 与环境选择。`TurnStartOptions` 里带着 `client_turn_id`、`final_output_json_schema`、`service_tier`、`prompt_cache_ttl` 与 `cyber_access_program` 等字段。它们共同说明恢复保留的是客户端可见的回合身份与策略上下文，而不是旧任务的执行栈。旧任务里正在进行的工具调用、已验证到一半的输出、尚未提交的写入，都不在这组参数里；恢复只能以重新准入的方式继续，而不是沿着旧执行栈往下跑。

## §4 评审分叉先终止递归，再谈打包

评审场景比回合恢复多一层自指：评审者本身也是一个会话，如果每个会话都需要评审历史，那么评审者也需要一个评审者。`guardian_history_checkpoint` 用一条显式的负条件终止这条链——当 `state.session_configuration.trusted_guardian_reviewer` 为真时直接返回 `None`。源码注释给出的理由很直接：私有评审者没有属于它自己的评审者，它的模型窗口已经保存在 `replacement_history` 中。

这个终止条件不是“递归深度到一就停”，而是“这个评审者的窗口已经在被评审的历史里”。换言之，检查点的存在前提是“还有一份未被包含的评审历史需要交接”；私有评审者的窗口已经被打包进替换历史，再为它生成一份检查点只会重复表达同一段内容。其余会话则委托 `state.history.guardian_history_checkpoint()`，由历史模块决定检查点的具体形状。

![图 2 · 评审分叉的递归终止、检查点打包与版本锚点](/images/fig-2-guardian-fork.svg)

> **图 2**：私有受信评审者在门禁处返回 `None`，其余会话进入历史模块；检查点用一个 `Compacted` 项承载窗口链与资源来源，可选证据按存在性追加，根历史版本只为 V2 worker 返回。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn guardian_history_checkpoint(state: &SessionState)
    -> Option<GuardianHistoryCheckpoint> {
    // 不变量 9：私有受信评审者没有评审者；其模型窗口已在 replacement_history 中。
    if state.session_configuration.trusted_guardian_reviewer {
        return None;
    }
    // 不变量 10：其余会话委托历史模块产出检查点。
    state.history.guardian_history_checkpoint()
}

fn guardian_root_history_version(&self) -> Option<(ThreadId, u64)> {
    // 不变量 11：只有多智能体 V2 worker 使用独立根历史版本。
    if !MultiAgentVersion::uses_v2_runtime(<worker_version>) {
        return None;
    }
    // reset_version 标识评审应锚定的根历史版本。
    Some((<root_thread_id>, self.state.lock().await.history.reset_version))
}
```

`guardian_root_history_version` 是另一个方向的证据：它不复制历史，只返回一个 `(ThreadId, u64)` 版本锚点。只有使用 V2 运行时的多智能体 worker 才使用独立的根历史，版本来自 `state.history.reset_version`；非 V2 worker 返回 `None`。评审者据此知道自己在评审哪一版根历史，而不是拿到一份没有版本标识的转录。版本锚点与检查点分离，避免了把“评审对象”和“评审对象的版本”混成同一个结构。

真正进入分叉的是 `guardian_fork_history`。它没有逐条复制原始转录，而是先构造一个 `Compacted` 项，把替换历史、评审历史、保留上下文、MCP 资源来源、窗口编号、窗口 id 链与最新 token 计量一起放进同一个检查点。窗口字段不是装饰：`window_number` 说明这是第几个压缩窗口，`first_window_id`、`previous_window_id` 与 `window_id` 把窗口的起点、前驱与自身串成一条可追溯的链。缺少这条链，评审者看到的是一段被压缩过的文本，却不知道它从哪个窗口来、与哪个窗口相邻。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn guardian_fork_history(&self) -> Vec<RolloutItem> {
    let mut items = Vec::new();
    // 不变量 12：用单个 Compacted 项承载替换历史、评审历史与窗口链。
    items.push(RolloutItem::Compacted(CompactedItem {
        replacement_history: <替换历史>,
        guardian_history: <评审历史>,
        retained_context: <保留上下文>,
        mcp_resource_origins: <资源来源>,
        window_number: <窗口编号>,
        first_window_id: <窗口起点>,
        previous_window_id: <前驱窗口>,
        window_id: <当前窗口>,
        // 不变量 13：分叉保留最新 token 计量，评审不丢账。
        latest_token_usage_record: <最新计量>,
        /* 其余字段 */
    }));
    // 不变量 14：可选证据按存在性追加，缺省不伪造。
    if let Some(world_state) = <世界状态> {
        items.push(RolloutItem::WorldState(world_state));
    }
    if let Some(turn_context) = <回合上下文> {
        items.push(RolloutItem::TurnContext(turn_context));
    }
    items.push(RolloutItem::EventMsg(EventMsg::TokenCount(<计数>)));
    items
}
```

`mcp_resource_origins` 与 `latest_token_usage_record` 分别补上两类容易被压缩丢掉的证据：资源来自哪里，以及这段历史花了多少 token。前者决定评审者能否追溯工具结果的来源，后者决定分叉后的计量是否连续。它们和窗口链一起，把“检查点”从一份文本快照变成一份带出处的记录。

可选证据的处理同样遵循负向原则。`WorldState` 与 `TurnContext` 只在存在时追加，`EventMsg::TokenCount` 则作为固定的计量事件进入向量。缺省不补默认值，是因为默认值会伪造一个从未存在过的世界状态或回合上下文；评审者读到它，会把“没有记录”误当成“记录为某个默认值”。这与恢复侧拒绝猜测环境是同一个纪律，只是表现形式从 `Option` 返回变成了“按存在性追加”。

## §5 工程选型对比揭示两条路径分别在复制什么与何时拒绝

把恢复与分叉放在同一张拓扑里，会发现它们消费的是同一条记录边界。左侧的进程内运行时在重启后只剩 `active_turn` 与取消令牌，环境需要重新取证，旧任务对象不在记录内；中间的 rollout 记录保存 `RecordedTurnInput` 与 `Compacted` 检查点；右侧两条消费者路径分别读取这两类记录，并在证据缺口处返回 `None`。运行时不是事实来源，它只提供“当前环境是否还能重建”的即时证据。

![图 3 · 运行时、持久记录与两条消费者路径的证据边界](/images/fig-3-evidence-topology.svg)

> **图 3**：恢复与分叉都只从持久记录重新取证；运行时快照只用于校验环境能否重建，旧任务对象与在途执行不进入恢复产物。

| 对比维度 | 直接重放最后一条输入 | 反序列化旧任务继续执行 | 证据门禁重新准入（样本） | 纯事件溯源重放 |
| --- | --- | --- | --- | --- |
| 回合身份 | 只剩文本，`sub_id` 与客户端归属丢失 | 依赖任务对象可序列化，运行期句柄不可复制 | 保留 `sub_id` 与 `TurnStartOptions` 归属 | 可按事件重建，但需要完整事件模式 |
| 重复副作用 | 输入未落盘时会造出第二条事实 | 在途工具调用可能被执行两次 | 输入未记录即拒绝，不产生新事实 | 重放边界取决于事件粒度 |
| 环境一致性 | 重启后随意选环境 | 旧环境句柄通常不可恢复 | 快照必须唯一且为本地 `FromThread` | 需额外记录环境身份 |
| 证据缺口行为 | 默认继续 | 反序列化失败才报错 | 返回 `None`，fail-closed | 缺事件则重放中断 |
| 主要代价 | 语义最轻，正确性最差 | 序列化边界外的状态静默丢失 | 可恢复回合会被保守拒绝 | 实现与存储成本最高 |

> **表 1**：四种恢复策略的差异不在“能否重跑”，而在重跑时复制什么、证据缺口处是否敢停，以及环境身份能否在重启后重新证明。

表 1 里最值得对照的是“保守拒绝”这一项。证据门禁会放弃一部分本来也许能恢复的回合，因为它不愿意用默认环境或猜测的任务状态去填补缺口。这并不表示恢复能力退步；它把“恢复成功”的定义从“进程继续跑”改成“进程在正确的世界上继续跑”。代价是可恢复率下降，收益是不会产生第二条事实。

| 对比维度 | 直接复制原始转录 | 新建独立评审会话 | 私有评审者跳过（样本终止条件） | Compacted 检查点分叉（样本） |
| --- | --- | --- | --- | --- |
| 递归风险 | 评审者仍可被再评审 | 需要额外终止策略 | 显式终止，无评审者自身 | 依赖 `trusted_guardian_reviewer` 终止 |
| 窗口溯源 | 压缩边界丢失 | 新会话与旧窗口脱节 | 不适用，窗口已在 `replacement_history` | `window_number` 与窗口 id 链保留 |
| 资源来源 | 需另行拼接 | 可能丢失 `mcp_resource_origins` | 不适用 | `mcp_resource_origins` 随检查点进入 |
| token 计量 | 容易丢失 | 需重新统计 | 不适用 | `latest_token_usage_record` 随包返回 |
| 主要代价 | 评审对象与工作历史不一致 | 两套历史漂移 | 仅适用于私有受信评审者 | 依赖压缩项字段完整 |

> **表 2**：分叉策略的关键分歧不在复制多少文本，而在递归由谁终止、窗口链是否保留，以及可选证据缺失时是否敢留空。

## §6 边界与反例多半不是异常，而是证据被误读成默认值

| 失效条件 | 触发机制 | 可观测信号 | 缓解 |
| --- | --- | --- | --- |
| 标记存在但未 flush | writer 缓冲尚未持久化，进程随后崩溃 | 重启后记录缺失或只剩半截 | 调用方在捕获后 flush rollout |
| 任务已取消 | 恢复没有检查 `cancellation_token` | 用户已放弃的回合重新开始 | 以 `TaskKind::Regular` 与取消令牌共同准入 |
| 多环境快照 | 只取第一个环境，没有消歧义证据 | 恢复落到错误环境 | 要求 `environments.len() == 1` |
| 远程环境 | 重启后无法重新证明同一远程身份 | 环境选择不可重建 | 只接受可被选中的本地单环境 |
| 非 `FromThread` 配置 | 配置来源不在持久化范围 | 重启后配置与旧回合不一致 | 要求 `EnvironmentConfigState::FromThread` |
| 私有评审者被再次评审 | 没有递归终止条件 | 检查点层层嵌套 | `trusted_guardian_reviewer` 为真时返回 `None` |
| 非 V2 worker 取根历史版本 | 对所有会话都调用版本接口 | 拿到 `None` 或错误锚点 | 只对 V2 worker 使用独立根历史版本 |
| 分叉丢失窗口链 | 只打包文本，不带窗口 id | 评审无法定位压缩窗口 | 在 `Compacted` 项中保留窗口链与资源来源 |
| 可选证据被补默认值 | 缺失时填入默认 `WorldState` 或 `TurnContext` | 评审读到不存在的世界状态 | 只在存在时追加，缺省留空 |

> **表 3**：九类失效里只有少量会在调用点直接报错，多数会把“没有证据”伪装成“证据为默认值”，直到重启、评审或审计时才暴露。

第一个常见反例是“恢复等于重跑”。从返回形状看，恢复给出的是 `sub_id`、`TurnStartOptions` 与环境选择，而不是旧任务对象；它重新准入一个回合，但不承诺在途工具调用与未提交写入会继续。把恢复当重跑，等于假设旧任务的执行栈可以凭空重建，而这个假设在返回类型里已经被否掉。

第二个反例是“标记等于落盘”。`RecordedTurnInput` 只证明输入进入 writer，flush 是调用方的义务；把标记当成耐久证明，会在重启后读到不完整记录。第三个反例是“所有评审者都需要检查点”。私有受信评审者的窗口已经在 `replacement_history` 里，再生成检查点会让递归没有终点。第四个反例是“V2 根历史版本适用于所有会话”。只有使用 V2 运行时的多智能体 worker 才有独立根历史，非 V2 返回 `None` 不是缺陷，而是边界。

还有两个容易被忽略的边界。其一，`snapshot_now()` 是恢复时的新快照，不是持久化的旧环境；把两者混为一谈，会让恢复以为环境已经被记录。其二，`WorldState` 与 `TurnContext` 是可选证据，缺省留空是正确行为；为了“结构完整”补一个默认值，反而制造了评审者无法分辨的伪事实。

本文的断言止于实读范围。rollout 的具体落盘格式、`RecordedTurnInput` 的插入点、`recovered_turn_start_options` 的字段映射，以及 `guardian_history_checkpoint()` 内部如何构造检查点，均未在本次一手阅读中展开；文中不对这些内部实现、性能数字或线上行为下结论。

## §7 可直接落地的决策清单

1. **先定义“已记录”再定义“可恢复”**：把输入进入 writer、flush 落盘、可被重启后重读分成三个状态，不要把三者压成一个布尔位。
2. **用类型存在性表达写入次序**：标记类型只在写入路径走完后插入，读取侧以存在性作为前置证据，避免布尔位被提前置真。
3. **把 flush 写成调用方契约**：恢复函数只检查标记，持久化义务必须在捕获之后显式执行，并在测试里覆盖“标记存在但未 flush”的崩溃点。
4. **恢复前重取环境快照**：不要复用内存里的旧环境选择；`snapshot_now()` 的职责是证明重启后的进程仍能重建环境。
5. **对多环境直接拒绝**：没有消歧义证据时不要取第一个；恢复的正确行为是返回“没有可恢复回合”。
6. **只接受本地 `FromThread` 环境**：远程身份与配置不跨重启持久化，不能把不可重建的环境写进恢复路径。
7. **恢复产物只包含重新准入所需参数**：`sub_id`、`TurnStartOptions` 与环境选择足够；不要把旧任务对象或未提交写入塞进返回值。
8. **为评审递归写显式终止条件**：私有受信评审者返回 `None`，并在注释里写明“其窗口已在 `replacement_history`”，避免后续维护者把它当成遗漏分支。
9. **检查点必须携带窗口链与资源来源**：`window_number`、`first_window_id`、`previous_window_id`、`window_id` 与 `mcp_resource_origins` 是评审可追溯性的最小集合。
10. **可选证据缺省留空**：`WorldState` 与 `TurnContext` 只在存在时追加；默认值会把“没有记录”伪装成“记录为默认值”。

## 总结与重点回溯

回到前言的问题：守护进程重启后，恢复的边界不是“还能不能跑”，而是“记录是否足以重新准入”。`interrupted_turn` 用任务准入、`RecordedTurnInput` 与单本地 `FromThread` 环境把这条边界画成一组拒绝条件；评审分叉用 `trusted_guardian_reviewer` 终止递归，再用 `Compacted` 项把窗口链、资源来源与 token 计量带进检查点。两者的共同点不是代码相似，而是都把“证据不足”当成一等结果。

代价同样清楚：保守拒绝会降低可恢复率，检查点依赖压缩项字段完整，私有评审者的终止条件只适用于受信场景。这些不是实现瑕疵，而是“只从已记录证据重建”的必然账单。接受账单，才能换来一个在重启与评审时不靠默认值猜的守护进程。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 恢复是重新准入而不是复活旧任务 | 返回值只含 `sub_id`、`TurnStartOptions` 与环境 | §1、§3 | 图 1、图 3、E-01 |
| 任务必须是 Regular 且未取消 | 取消中的回合不得复活 | §1、§6 | 图 1、表 3、E-01 |
| 输入必须已进入 rollout writer | 标记缺失即拒绝 | §2、§6 | 图 1、表 3、E-01 |
| 标记不证明落盘，flush 是调用方义务 | 崩溃可能发生在 writer 与磁盘之间 | §2、§6 | 表 3、E-01 |
| 环境快照必须恰好一个 | 多环境无法消歧义 | §3、§6 | 图 1、表 1、E-01 |
| 环境必须可解析为本地单环境 | 远程身份无法跨重启重新证明 | §3、§6 | 图 1、表 1、E-01 |
| 配置来源必须是 `FromThread` | 远程配置不在持久化范围 | §3、§6 | 图 1、表 1、E-01 |
| 私有受信评审者返回 `None` | 其窗口已在 `replacement_history` | §4、§6 | 图 2、表 2、E-02 |
| 只有 V2 worker 使用独立根历史版本 | 非 V2 没有独立根历史 | §4、§6 | 图 2、表 2、E-02 |
| 检查点携带窗口链与 token 计量 | 压缩项字段必须完整 | §4、§6 | 图 2、表 2、E-02 |
| 可选证据只在存在时追加 | 缺省不补默认值 | §4、§6 | 图 2、表 3、E-02 |

*(注：文中源码符号、参数名与状态字段均锚定至文末参考文献对应 Commit。rollout 落盘格式、`RecordedTurnInput` 插入点、`recovered_turn_start_options` 字段映射与 `guardian_history_checkpoint()` 内部构造不在本次一手阅读范围内，本文只依据已实读的函数签名、字段与控制流断言，不展开其内部实现。)*

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/daemon_recovery.rs:L1-L59`（`RecordedTurnInput` 标记类型位于 L9；`Session::recovered_turn_start_options` 位于 L12-L20，从 `self.state` 锁读取持久化回合归属；`Session::interrupted_turn` 位于 L23-L58，依次检查 `active_turn` 中的 task、`TaskKind::Regular`、取消令牌、`RecordedTurnInput`、`snapshot_now()` 的单环境、`single_local_environment()` 与 `EnvironmentConfigState::FromThread`，最后返回 `(context.sub_id, TurnStartOptions, environment)`）。
- **[E-02]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/guardian_checkpoint.rs:L1-L70`（`guardian_history_checkpoint` 位于 L14-L23，`trusted_guardian_reviewer` 为真时返回 `None`，否则委托 `state.history.guardian_history_checkpoint()`；`Session::guardian_root_history_version` 位于 L27-L36，仅 `MultiAgentVersion::uses_v2_runtime` 的 worker 使用 `state.history.reset_version` 并返回 `(ThreadId, u64)`；`Session::guardian_fork_history` 位于 L38-L69，构造 `RolloutItem::Compacted` 并可选追加 `WorldState`、`TurnContext` 与 `EventMsg::TokenCount`）。
