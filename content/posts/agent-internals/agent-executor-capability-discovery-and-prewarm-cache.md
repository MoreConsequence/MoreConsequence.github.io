---
title: "Agent 执行器能力发现用可丢弃预热与迟绑定清单换取启动确定性"
description: "基于 openai/codex @ 702e20e7 的 executor_discovery.rs，拆解 5 秒有界预热、只对下一次查找生效的失效语义与步骤级权威发现，说明远端执行器的慢、不可用与不兼容如何被隔离在启动路径之外。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "Capability Discovery", "Caching"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 执行器能力发现用可丢弃预热与迟绑定清单换取启动确定性

**TL;DR：** 执行器能力发现是一次可能变慢、可能失败、还可能是空集的远端读取。Codex 不把它塞进启动关键路径，而是用 5 秒上限的可丢弃预热提前填充缓存，用只对下一次查找生效的失效语义切断在途读者，再把权威判定留给步骤级发现。清单是否变化由 `same_discovery` 逐元素比较决定，技能回合只能读，只有会话回合能发布 MCP 失效依据。

## 前言

启动一个 Agent 环境时，最容易被误判为本地操作的步骤是能力发现。执行器是否支持 V2、能提供哪些能力清单，这些信息归远端执行器所有；Core 只能发起一次读取，等待它返回。读取可能超过启动可接受的时间，可能返回不支持，也可能在远端集合为空时根本没有可问的对象。

如果把这几种情况压成一个布尔值或一次同步等待，启动路径就会继承远端的所有不确定性。`executor_discovery.rs` 的做法不是让发现变快，而是把它拆成三种不同强度的承诺：预热可以超时丢弃，失效只约束下一次查找，步骤级发现才承担权威清单与变更信号。

> **核心命题卡**
> - **核心问题**：远端执行器能力发现又慢又可能失败，启动路径如何在不牺牲清单正确性的前提下不继承这些不确定性？
> - **核心判断**：把预热降级为有 5 秒上限的可丢弃信号；失效只对下一次查找生效；权威快照、兼容性判定与清单变更信号统一放在步骤级发现，并由会话回合独占发布权。
> - **适用边界**：适用于能力清单可按环境缓存、发现请求允许复用缓存结果（`force_reload: false`）、且 MCP 失效可由显式信号驱动的运行时；若清单必须每次强一致读取，或启动必须拿到完整清单，本文模型不成立。
> - **跳读索引**：问题模型 → §1；预热与重试 → §2；失效可见性 → §3；步骤发现 → §4；回合所有权 → §5；边界与反例 → §6；落地清单 → §7；总结反查 → §末。

---

## §1 能力发现的成本来自远端所有权而不是缓存未命中

`openai/codex` @ `702e20e7` 的 `codex-rs/core/src/session/executor_discovery.rs` 模块注释先把边界写在最前面：Core 持有一个跨回合共享的线程发现缓存；显式刷新会逐出条目；在途读者可以保留自己的清单，失效对下一次查找生效；预热在环境就绪之前限制发现时间，但不发布 MCP 状态，也不让启动失败。这些不是实现细节，而是不同强度的承诺。

把能力发现当成一次缓存查询，会漏掉它的远端所有权。`ExecutorDiscovery` 只是把 `ExecutorCapabilityDiscoveryV2Cache` 作为字段，连同实例一起存进 `self.services.thread_extension_data`，缓存的生命周期因此跨回合；但缓存里的每一条清单都来自某个执行器环境的 `info()` 与 `discover()`。Core 不拥有这些能力，只拥有最近一次观察的副本。

远端观察会带来四种不确定性，而它们不能共用同一个空值。读取可能超时；环境可能直接报错；执行器可能不支持 V2；远端集合本身可能为空。源码用四套不同的表示处理它们：预热路径的截止时间、info 失败后的告警继续、不支持时的 `skipped_incompatible_executor` 标记、以及空快照与跳过标记的合取。截止时间只属于预热；步骤级发现没有在这份文件里设置超时，它用等待换权威性。把它们压成一个 `Option` 或一个 `bool`，后面的语义就会塌缩。

缓存容量的下限按远端环境数确定，本地环境在发现循环里被直接跳过。这个选择不只是省一次调用：缓存条目、快照顺序和清单比较都只描述远端执行器。把本地环境混进来，同一份清单就会同时承载两种状态所有权，后续的失效边界也无法说清。

把四种策略放在同一张工程选型对比表里，差异会更清楚。

| 策略 | 启动等待 | 清单权威来源 | 失效方式 | 主要失效模式 |
| --- | --- | --- | --- | --- |
| 每次步骤同步直连 | 无 | 每次远端读取 | 无缓存 | 步骤延迟叠加，远端故障直接暴露给每一步 |
| 启动期全量阻塞发现 | 等到全部完成 | 启动时快照 | 启动后固定 | 任一慢或不可用执行器都推迟启动 |
| 只预热并直接信缓存 | 有上限 | 预热视图 | 隐式过期 | 超时或空集被误当成已就绪清单 |
| 有界预热加步骤级权威 | 单次预热最多 5 秒 | 步骤时确认 | 显式失效加变更比较 | 首次步骤可能补付一次发现成本 |

> **表 1**：目标模型没有消除远端成本，只是把它从启动路径移到可重试的步骤路径，并把清单权威性绑定到步骤时刻。

---

## §2 预热用 5 秒上限把慢执行器挡在启动路径之外

![图 1 · 有界预热与超时后的可重试状态迁移](/images/executor-prewarm-timeout-retry.svg)

> **图 1**：预热把 info 读取与 discover 一起包进 5 秒预算，超时后丢弃 future 释放缓存 `OnceCell`，启动继续且后续步骤仍可重试；成功路径只填充缓存，不发布 MCP 状态。

预热入口 `ExecutorDiscovery::prewarm` 的内层闭包先读取 `selected.environment().info().await`。info 失败时告警并返回；不支持 V2 时直接返回；只有支持 V2 才会调用 `cache.discover`，并把 `force_reload` 固定为 `false`。预热因此不是一次强制刷新，它接受缓存里已有的结果，把真正的远端读取留给需要的时刻。

外层 `tokio::time::timeout(DISCOVERY_PREWARM_TIMEOUT, prewarm)` 把 info 读取与 discover 一起包进 5 秒预算。这个预算的边界是整段预热，而不是单个 RPC：info 读取慢，也会消耗同一个截止时间；它不延伸到步骤级发现。

超时分支只记录告警并继续启动。真正决定可恢复性的是 future 被丢弃时发生的事：源码注释写明 “dropping the load releases the cache's OnceCell for a later step to retry”。超时没有被写成缓存里的永久失败，也没有把环境标记为不可用；它只是放弃这一次装载，让后续步骤可以重新发起。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：executor_discovery.rs L37-74
async fn prewarm(&self, selected: &TurnEnvironment) {
    let prewarm = async {
        // 不变量 1：info 读取失败时告警返回，不进入发现
        let Ok(info) = selected.environment().info().await else {
            // 记录告警（字段与文案从略），不进入发现
            return;
        };
        // 不变量 2：不支持 V2 的执行器不发起发现
        if !supports_capability_discovery_v2(&info) { return; }
        // 不变量 3：预热固定 force_reload=false，复用已有缓存
        let _ = self.cache.discover(
            &selected.selection.environment_id,
            selected.environment(),
            DiscoverV2CapabilitiesRequest {
                force_reload: false,
                cwd: selected.cwd().clone(),
                sandbox: Some(selected.sandbox_context(None)),
            },
        ).await;
    };
    // 不变量 4：info 读取与 discover 共用 5 秒总预算
    if tokio::time::timeout(DISCOVERY_PREWARM_TIMEOUT, prewarm).await.is_err() {
        // 不变量 5：丢弃 future 释放 OnceCell，启动继续且后续可重试
        // 记录超时告警（文案从略），环境启动继续
    }
}
```

`let _ =` 接住 `cache.discover` 的返回值，把发现错误交给缓存自己的日志与重试策略。预热不把发现失败升级为启动失败，也不发布 MCP 状态。它成功时只填充缓存，失败时不改变启动结果。

代价直接落在首次步骤上：预热超时后，步骤级发现要重新支付一次远端读取。预热没有消除成本，只是把成本从启动路径挪到一个可以失败、可以重试的步骤路径。把它当成“清单已就绪”的承诺，就会在第一次步骤上误判。

---

## §3 失效只对下一次查找生效并把在途读取留在旧视图

![图 2 · 失效、在途读取与下一次查找的可见性边界](/images/executor-invalidation-visibility.svg)

> **图 2**：`invalidate()` 清除缓存条目并把 MCP 运行时标记为脏；失效前已经开始的读取继续持有旧清单直到完成，失效后的下一次查找才重建缓存并看到新清单。

失效入口 `Session::invalidate_executor_discovery` 的顺序是先用 `invalidate()` 清缓存，再 `mark_mcp_runtime_dirty(McpRefreshReason::ExplicitInvalidation)` 把 MCP 运行时标记为脏。两个动作缺一不可：只清缓存，MCP 运行时不知道该重新读取清单；只置脏而不清缓存，下一次读取仍可能命中旧条目。

失效接口不依赖调用方先预热：线程缓存不存在时先建立一个默认实例，再把它清空。失效不检查缓存是否存在，也不要求调用方先建立缓存。

模块注释对可见性的表述很克制：“in-flight readers may keep their inventories; invalidation applies to the next lookup”。失效不是读屏障。失效前已经拿到清单的读者继续持有旧清单，下一次新的查找才会看到重建后的结果。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：executor_discovery.rs L78-85
fn invalidate_executor_discovery(&self) {
    // 不变量 6：失效不等待在途读者，只约束下一次查找
    // 取出线程发现缓存（不存在时先建立默认实例），再清空
    self.services
        .thread_extension_data
        .cache
        .invalidate();
    // 不变量 7：同时以 ExplicitInvalidation 把 MCP 运行时置脏
    self.mark_mcp_runtime_dirty(McpRefreshReason::ExplicitInvalidation);
}
```

为什么可以接受：能力清单是一次观察，不是一笔事务。旧观察不会因为失效而变成错误，它只是过期；下一次查找才是重新同步点。把失效做成同步屏障，会让清缓存等待所有在途读取，代价落在失效路径上，而收益只是把过期窗口缩短到零。对于一份用于能力路由的清单，这个交换通常不划算。

代价是失效与读取之间没有全局顺序。调用方如果要求“失效返回后所有读者立刻看到新清单”，这套语义不满足；它只承诺“后续新查找看到新清单”。

还要区分缓存失效与上次清单。`thread_extension_data` 里存储的 `Vec<ExecutorCapabilityDiscoveryV2Snapshot>` 不会被 `invalidate()` 清掉；它仍是会话回合比较清单变化的基准。缓存负责下一次读取，存储负责变化判定，两者职责不同。

---

## §4 步骤级发现把兼容性与清单变更收敛成两个独立信号

![图 3 · 步骤发现的收集、兼容性判定与发布出口](/images/executor-step-discovery-publication.svg)

> **图 3**：只有远端环境参与发现，不兼容必须同时满足空快照与曾跳过不兼容执行器；技能回合只读不发布，会话回合才插入快照并用 `same_discovery` 逐元素比较产生变更信号。

步骤级发现入口 `Session::executor_capability_discovery_for_step_v2` 先过特性门禁，再按远端环境数扩容。循环里只处理远端环境：本地环境 `continue`；`info()` 失败时告警并 `continue`；不支持 V2 时置 `skipped_incompatible_executor = true` 并 `continue`；支持 V2 时才调用 `discover`，并把结果压入快照。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：executor_discovery.rs L93-175
// 不变量 8：特性开关关闭时整条发现链路返回 (None, false)
if !config.features.enabled(Feature::ExecutorCapabilityDiscoveryV2) {
    return (None, false);
}
// 不变量 9：容量只按远端环境数量扩容，本地环境不计入
let cache = &self.services.thread_extension_data.cache;
// remote_count 只统计 selected.environment().is_remote() 为真的环境
cache.ensure_capacity(remote_count);
// 后续只向远端环境收集快照
let mut snapshots = Vec::new();
let mut skipped_incompatible_executor = false;
```

这里有一个容易被忽略的语义：快照非空不等于发现成功。`discover` 返回 `Err` 时，代码仍然压入一个错误快照，把失败保留在清单集合里。`snapshots` 只表示“至少有一个兼容的远端执行器”，不表示“能力清单已经拿到”。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：executor_discovery.rs L93-175；cache 来自 thread_extension_data
for selected in environments {
    // 不变量 10：本地环境直接跳过，只发现远端执行器
    if !selected.environment().is_remote() { continue; }
    let info = match selected.environment().info().await {
        Ok(info) => info,
        // 不变量 11：info 失败只告警，不阻断其余环境
        Err(_) => { continue; }
    };
    if !supports_capability_discovery_v2(&info) {
        // 不变量 12：不支持 V2 只留下跳过标记
        skipped_incompatible_executor = true; continue;
    }
    // 同不变量 3：步骤发现同样固定 force_reload=false（其余请求字段从略）
    let result = cache.discover(
        &selected.selection.environment_id,
        selected.environment(),
        DiscoverV2CapabilitiesRequest {
            force_reload: false,
            cwd: selected.cwd().clone(),
        },
    ).await;
    // 不变量 13：发现失败也压入一个错误快照，失败随快照保留
    snapshots.push(/* ExecutorCapabilityDiscoveryV2Snapshot 快照，字段从略 */);
}
```

`incompatible` 的判定因此必须是合取：`snapshots.is_empty() && skipped_incompatible_executor`。三种空集被分开处理：没有远端环境时 `skipped` 为假，结果是兼容的空清单；有远端但全部不支持时 `skipped` 为真，结果是不兼容；有兼容远端但发现失败时快照非空，结果仍算兼容，错误留在快照里。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：executor_discovery.rs L93-175
// 不变量 14：不兼容必须同时满足空快照与曾跳过不兼容执行器
let incompatible = snapshots.is_empty() && skipped_incompatible_executor;
if skill_turn.is_some() {
    // 不变量 15：技能回合只读返回，changed 恒为 false
    return ((!incompatible).then_some(snapshots), false);
}
if incompatible {
    // 不变量 16：会话回合移除已存快照，changed 表示是否真的移除过
    let changed = self.services.thread_extension_data
        .remove::<Vec<ExecutorCapabilityDiscoveryV2Snapshot>>()
        .is_some();
    return (None, changed);
}
// 不变量 17：会话回合插入快照，并逐元素比较 same_discovery
let previous = self
    .services
    .thread_extension_data
    .insert(snapshots.clone());
let inventory_changed = previous.as_ref().map_or(!snapshots.is_empty(), |previous| {
    previous.len() != snapshots.len()
        || previous.iter().zip(&snapshots)
            .any(|(previous, current)| !previous.same_discovery(current))
});
// 不变量 18：只有清单真的变化才返回 true
(Some(snapshots), inventory_changed)
```

技能回合在 `incompatible` 计算之后立即返回，`changed` 恒为 `false`。会话回合才进入存储写入：不兼容时移除已存快照，`changed` 表示是否真的移除过；兼容时插入新快照，并用 `same_discovery` 逐元素比较。

比较逻辑有两个分支：此前没有清单时，`inventory_changed` 等于“新快照非空”；此前有清单时，长度不同或任一位置 `same_discovery` 为假即为变化。这个布尔值不直接触发刷新，它只是告诉上层清单是否发生变化。

---

## §5 技能回合只读而会话回合独占清单发布权

技能回合的返回值是 `((!incompatible).then_some(snapshots), false)`：兼容时给出快照，不兼容时给出 `None`，但 `changed` 恒为 `false`。源码注释只有一句：“Only session discovery updates the inventory used to invalidate MCP”。技能回合可以取得快照，不能发布会话清单，也不能清理已存快照。

这个所有权划分有明确的必要性。步骤发现的签名携带 `skill_turn`，而技能回合的观察如果也写回会话存储，一个技能作用域的结果就会覆盖会话级权威，后续 MCP 失效的依据随之失真。

技能回合不兼容时返回 `(None, false)`，也不会移除已存快照。它没有发布权，也没有清理权。把清理权一并开放，会让技能回合在一次不兼容观察中擦掉会话清单，而技能回合本身并不负责 MCP 失效。

| 维度 | 技能回合 | 会话回合 |
| --- | --- | --- |
| 返回值 | 兼容时 `Some(snapshots)`，不兼容时 `None` | 同左 |
| `changed` | 恒为 `false` | 不兼容时为“是否移除过”；兼容时为 `same_discovery` 比较结果 |
| 存储写入 | 无 | `insert` 新快照或 `remove` 已存快照 |
| MCP 失效依据 | 不更新 | 更新存储，并把变更信号交给上层 |
| 不兼容时的清理 | 不清理已存快照 | 移除已存快照 |

> **表 2**：技能回合与会话回合的差异不在能不能读，而在谁有权把一次观察变成会话级清单并产生失效依据。

---

## §6 边界与反例在空集、顺序与瞬时不可读处暴露

| 被放弃的写法 | 表面省下的成本 | 在什么约束下失守 |
| --- | --- | --- |
| 启动期同步等待全部发现 | 省掉超时分支与重试路径 | 任一远端慢或不可用就推迟启动，5 秒上限失效 |
| 把空快照一律判为不兼容 | 省掉 `skipped` 标记 | 没有远端环境时也误判为不兼容，丢掉有效的空清单 |
| 技能回合也写回清单 | 省掉回合所有权分支 | 技能作用域的观察覆盖会话清单，失效依据失真 |
| 每步都发布清单变更 | 省掉 `same_discovery` 比较 | 等价清单或顺序抖动反复触发 MCP 刷新 |
| 每步强制 `force_reload: true` | 省掉失效判断与缓存命中路径 | 每个步骤都付远端读取，预热与失效都失去意义 |

> **表 3**：五种更省事的写法都能通过“看起来能跑”的检查，却分别在启动、空集、所有权、刷新频率与读取成本上失守。

启动期同步等待的失守点最直接：它把远端集合的最坏延迟纳入启动预算，5 秒上限不再存在。每步都发布清单变更的失守点则在抖动：它放弃了 `same_discovery` 这层过滤，等价清单也会被当成变化；若再叠加顺序不稳定，刷新频率会随步骤数上升。每步强制 `force_reload: true` 的失守点不在正确性，而在成本：它把缓存退化成每次读取都要穿透的旁路，预热与失效都失去意义。

先看空集。`info()` 失败在循环里只是 `continue`，不会置 `skipped_incompatible_executor`。如果所有远端环境都读取失败，`snapshots` 为空且 `skipped` 为假，`incompatible` 为假；会话回合会把空清单插入存储，并在此前有非空清单时报告 `inventory_changed = true`。调用方若把空清单解释为“执行器没有能力”，就把一次瞬时不可读当成了能力消失。

再看顺序。`same_discovery` 的比较按位置配对；本文件没有按 `environment_id` 排序。若上游环境集合的迭代顺序变化，同一组能力可能被判定为变化。调用方若对刷新频率敏感，应在比较前按环境标识排序，或让上游提供稳定顺序。

从这份文件的调用关系看，步骤级收集没有携带代际号；一次收集如果在失效前开始、失效后完成，文件里没有显式的代际校验阻止它把快照写入存储，成为下一次变更比较的基线。模块注释允许在途读者保留旧清单，这条边界是同一语义的延伸。要求失效即屏障的场景，需要在调用边界串行化或引入代际校验。

预热超时的代价则更直接：首次步骤重新发现。这不是正确性缺陷，但会把启动预算变成首步预算。若首步对延迟敏感，预热超时率就是需要观测的指标；只看启动是否成功，会漏掉这条被推迟的成本。

关闭特性也不会清理已存快照。门禁分支直接返回 `(None, false)`，`thread_extension_data` 里的旧清单仍在。如果调用方把“关闭特性”理解为“清空能力清单”，需要在关闭路径显式失效；否则重新启用后，旧清单仍会作为下一次比较的基准。

---

## §7 可落地决策清单从三个边界开始

下面是可以直接落地的决策清单，按预热、失效与步骤发布三个边界依次排列。

- [ ] 把预热放在启动关键路径之外，并为单次预热的 `info()` 与 `discover()` 整段设置总预算；本实现的预算是 5 秒。
- [ ] 预热超时只告警并继续启动，不把超时写成缓存中的永久失败；确认装载 future 被丢弃后底层 `OnceCell` 可以重新发起。
- [ ] 不要把预热的 5 秒预算误当成步骤发现的超时；权威路径若也要限时，需要在调用方另设预算并定义超时后的语义。
- [ ] 预热与步骤发现共用同一环境缓存，并固定 `force_reload: false`；不要每步强制穿透，让显式失效负责清空缓存，下一次查找自然重建。
- [ ] 失效接口同时完成两件事：清缓存，置脏 MCP 运行时；不要只做其中一件。
- [ ] 明确失效不是读屏障。若业务要求所有读者立刻看到新清单，增加代际号或在调用边界串行化。
- [ ] 缓存容量与发现循环都只统计远端环境；本地环境不要混入同一份清单。
- [ ] 用“空快照且曾跳过不兼容执行器”判定不兼容，不要把空集一律当成不兼容。
- [ ] 把发现失败与“没有兼容执行器”分开表示；失败也要保留快照条目与错误字符串。
- [ ] 技能回合只读，禁止写回会话存储；只有会话回合拥有清单发布权与不兼容清理权。
- [ ] 发布前用 `same_discovery` 比较；若上游顺序不稳定，先按 `environment_id` 排序再比较。
- [ ] 为 `info()` 读取失败定义策略；本实现按跳过处理，若不可接受，需要把“未知”编码进不兼容判定。
- [ ] 观测四类信号：预热超时、info 读取失败、发现失败、`inventory_changed` 的频率。

---

## 总结与重点回溯

执行器能力发现的难点不是缓存命中率，而是承诺强度。Codex 用三种强度拆开：预热是最弱承诺，5 秒内尽力填充，超时即放弃；失效是中等承诺，清缓存并把 MCP 置脏，但只约束下一次查找；步骤级发现是最强承诺，按远端集合与兼容性产生权威快照，并用 `same_discovery` 决定是否报告变化。

这套拆分的价值在于把远端的不确定性放到可命名的位置：启动只承担单次预热的 5 秒上限，读取只承担旧视图窗口，发布只由会话回合承担。代价也同样明确：首次步骤可能补付发现成本，空集与读取失败需要调用方自己区分，顺序不稳定会让变更信号抖动。真正的复用点不是函数名，而是这三种承诺强度的分层方式：哪些失败可以丢弃，哪些失败只影响下一次查找，哪些失败必须由权威步骤收敛。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 单次预热有 5 秒总预算，超时不阻断启动 | 单次预热的 info 与 discover 都在预算内；超时后首次步骤补付成本 | §2 | 图 1；`executor_discovery.rs` L20 / L37-74 |
| 超时丢弃 future 释放缓存 `OnceCell` | 缓存以 `OnceCell` 承载装载；否则需自行保证可重试 | §2 | 图 1；`executor_discovery.rs` L37-74 |
| 预热固定 `force_reload: false` | 缓存条目可信，显式失效负责清除 | §2 | 代码块；`executor_discovery.rs` L37-74 |
| 失效只约束下一次查找 | 在途读者接受旧视图；强一致需求需额外屏障 | §3 | 图 2；`executor_discovery.rs` L78-85 |
| 失效同时置脏 MCP | 下游刷新由 `ExplicitInvalidation` 驱动 | §3 | 图 2；`executor_discovery.rs` L78-85 |
| 只有远端环境参与发现与容量 | 本地环境能力不由此缓存表达 | §4 | 图 3；`executor_discovery.rs` L93-175 |
| 不兼容需空快照且曾跳过 | 无远端环境时不算不兼容 | §4 | 图 3；`executor_discovery.rs` L93-175 |
| 发现失败仍保留快照条目 | 失败与“无兼容执行器”语义不同 | §4 / §6 | 图 3；`executor_discovery.rs` L93-175 |
| 技能回合只读，会话回合发布 | 会话回合拥有 MCP 失效依据 | §5 | 表 2；`executor_discovery.rs` L93-175 |
| 变更按 `same_discovery` 逐元素比较 | 位置顺序稳定；否则需先排序 | §4 / §6 | 图 3；`executor_discovery.rs` L93-175 |
| 空清单可能来自瞬时不可读 | `info` 失败按跳过处理，不编码为未知 | §6 | 表 3；`executor_discovery.rs` L93-175 |

> **表 4**：三种承诺强度分别落在启动、读取与发布路径上，各自的成立前提、失效边界与证据位置在此收束。

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/executor_discovery.rs:L1-L176`——`DISCOVERY_PREWARM_TIMEOUT`、`ExecutorDiscovery::prewarm`、`Session::invalidate_executor_discovery` 与 `executor_capability_discovery_for_step_v2` 的能力发现与预热缓存。
