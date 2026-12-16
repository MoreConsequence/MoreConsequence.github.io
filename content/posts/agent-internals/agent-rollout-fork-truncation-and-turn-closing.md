---
title: "Coding Agent 分叉裁剪的边界折叠与回合收口"
description: "Rollout 事件流一旦允许回滚，用户消息的位置表就不再等于原始流的条数。本文基于 openai/codex @ 702e20e7 的 thread_rollout_truncation.rs，拆解 ThreadRolledBack 如何折叠有效历史、未完成回合如何在显式状态与 legacy 回退两条路径上被识别并由 close 收口，以及 truncate_rollout_after/before_turn_id 为何只接受持久化的规范 turn id。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "Rollout", "会话分叉", "状态机", "Codex"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Coding Agent 分叉裁剪的边界折叠与回合收口

**TL;DR：** Rollout 是只追加的事件流，回滚以 `ThreadRolledBack` 事件叠加，因此“第 n 条用户消息”必须按折叠后的有效历史计数，而不是按原始条目数。未完成回合的识别分为显式 `TurnStatus::InProgress` 与 legacy 末条用户消息回退两条路径，收口动作固定为可选历史标记加一条 `TurnAborted`。分叉裁剪只接受持久化的规范 `TurnStarted` 边界，合成 turn id 与进行中的回合都被拒绝。

## 前言

分叉一个 Coding Agent 会话，表面动作只是把历史截到某个回合之前。真正的难点在于历史本身允许回滚：事件流只追加，回滚不会删除旧条目，而是再追加一条声明。于是同一个下标在不同计数口径下指向不同回合。

若裁剪逻辑用原始流条数去数用户消息，回滚过的会话就会在新分支里复活已撤销的回合；若把未完成回合直接截掉而不写中断事件，新分支又会继承一个悬空状态。这两类错误都不会在编译期暴露，只会在分叉后的下一轮对话里以错位的历史出现。

本文引用的源码符号与行号均来自 `openai/codex @ 702e20e7` 的 `codex-rs/core/src/thread_rollout_truncation.rs`；代码块是按机制提炼的模型，不是逐行复制。

> **核心命题卡**
> - **核心问题**：当 Rollout 支持回滚、且历史可能缺少持久化 turn id 时，分叉裁剪应如何确定“第 n 条用户消息”与“未完成回合”的边界？
> - **核心判断**：边界必须来自折叠后的位置表与持久化的规范 `TurnStarted`；未完成回合必须显式 close 成事件，而不是靠截断隐式丢弃。
> - **适用边界**：面向可回滚、可 fork 的 Coding Agent 会话存储；一次性会话或不允许回滚的追加日志不需要位置折叠。
> - **跳读索引**：位置折叠 → §1；未完成回合识别 → §2；close 收口 → §3；规范 turn id 门禁 → §4；代价与反例 → §5；判据反查 → 总结。

---

## §1 回滚以事件叠加，位置表必须跟着折叠

`user_message_positions_in_rollout` 做的是两件事，而不是一次简单过滤。面对 `RolloutItem::ResponseItem` 时，它用 `event_mapping::parse_turn_item(&item.item)` 判断该条目是否解析为 `TurnItem::UserMessage`；命中后还要排除 `metadata.realtime_session_end_input`，因为实时会话的结束输入虽然长得像用户消息，却不代表一个用户回合的边界。

面对 `RolloutItem::EventMsg` 时，函数关注 `EventMsg::ThreadRolledBack(rollback)`。它并不回头删除已记录的位置，而是对 `user_positions` 做 `len().saturating_sub(num_turns)` 截断。`saturating_sub` 保证回滚次数超过已记录槽位时长度停在零，不会下溢；位置表折空后，任何按位置取第 n 条用户消息的查询都会落到越界回退。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn user_message_positions_in_rollout(items: &[RolloutItem]) -> Vec<usize> {
    let mut user_positions = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        match item {
            RolloutItem::ResponseItem(item) => {
                // 不变量 1：只有解析为 UserMessage 的 ResponseItem 才占一个位置槽
                if let Some(TurnItem::UserMessage(_)) =
                    event_mapping::parse_turn_item(&item.item)
                {
                    // 不变量 2：实时会话的结束输入不是用户回合边界
                    if !item.metadata.realtime_session_end_input {
                        user_positions.push(idx);
                    }
                }
            }
            RolloutItem::EventMsg {
                event: EventMsg::ThreadRolledBack(rollback),
                ..
            } => {
                // 不变量 3：回滚折叠已有槽位，不回写原始 items
                user_positions.truncate(
                    user_positions.len().saturating_sub(rollback.num_turns),
                );
            }
            _ => {}
        }
    }
    user_positions
}
```

![图 1 · 回滚折叠后的有效用户消息索引](/images/codex-rollout-rollback-folding.svg)

> **图 1**：`ThreadRolledBack` 只截断位置向量的长度，原始 `RolloutItem` 流保持不变；下游的 n 因此按折叠后的有效历史计数。

关键分歧在于“折叠谁”。重写原始流需要删除或标记旧条目，会让持久化格式承担可变历史的语义；折叠位置表只改变派生索引，原始日志仍是完整审计记录。代价是每次读取都要完整重放一遍事件，扫描成本随事件数按 O(N) 线性增长，长会话中这条路径会成为分叉与读取的固定开销。

| 计数口径 | 回滚后的表现 | 典型后果 |
| --- | --- | --- |
| 原始 `RolloutItem` 条数 | 不感知 `ThreadRolledBack` | 已撤销回合仍被计入 |
| 所有 `UserMessage` 位置 | 包含 `realtime_session_end_input` | 实时结束输入被当成回合边界 |
| 折叠后的 `user_positions` | 按 `num_turns` 截断槽位 | 与有效历史一致 |

> **表 1**：前两种口径都把“事件条数”误当成“回合数”，只有折叠后的位置表同时处理了排除项与回滚。

设计空间里还有两条更直接的路。它们都能让回滚立刻可见，却把复杂度转移到了日志本身。

| 回滚实现 | 机制 | 代价 |
| --- | --- | --- |
| 重写历史 | 删除被回滚条目并重排下标 | 日志不再只追加，审计与并发读都要额外协调 |
| 快照覆盖 | 用新快照替换旧视图 | 回滚前后的完整轨迹不再保留 |
| 事件折叠 | 追加 `ThreadRolledBack`，读时截断位置表 | 每次读取都要重放事件 |

> **表 2**：重写与快照把成本放在写入侧，事件折叠把成本放在读取侧；后者换来了不可变日志。

## §2 未完成回合的判定分成显式状态与 legacy 回退

`unfinished_turn` 面对的是两种历史格式。新格式在事件流里持久化了 turn id，函数可以用 `ThreadHistoryBuilder::active_turn_id_if_explicit()` 取到当前回合，再检查其状态是否为 `TurnStatus::InProgress`。这条路径的判据是显式的：回合已经开始、尚未结束。

legacy 历史没有持久化 turn id，函数只能回退到位置推断：找到最后一条用户消息的位置，若它之后既没有 `TurnComplete` 也没有 `TurnAborted`，就认为该回合仍未完成。这里的关键不是“最后一条消息是什么”，而是“最后一条用户消息之后有没有终止事件”。

![图 2 · 未完成回合的两条识别路径与 close 收口顺序](/images/codex-unfinished-turn-closing.svg)

> **图 2**：显式路径依赖持久化 turn id 与 `InProgress` 状态，legacy 路径依赖末条用户消息之后的终止事件缺失；两条路径都归约为带 `start_index` 的 `UnfinishedTurn`。

两条路径的判据可以并置如下。

| 识别路径 | 依赖 | 成立条件 |
| --- | --- | --- |
| 显式状态 | 持久化 turn id | `active_turn_id_if_explicit()` 命中且状态为 `TurnStatus::InProgress` |
| legacy 回退 | 用户消息位置 | 末条用户消息之后无 `TurnComplete` 或 `TurnAborted` |
| 均未命中 | — | 返回 `None`，视为没有未完成回合 |

> **表 3**：两条识别路径都只回答“当前是否存在未完成回合”，产物是带 `start_index` 的 `UnfinishedTurn`，不涉及越界裁剪。

`fork_prefix_len` 属于另一个层次。它不判断回合是否完成，只决定裁剪点落在哪里；正常路径是 `user_message_positions_in_rollout(items).get(n)` 命中第 n 条用户消息。n 越界时——包括回滚把位置表折空——`get(n)` 返回 `None`，才进入下面的回退链。

| 回退层级 | 取值来源 | 触发条件 |
| --- | --- | --- |
| 正常命中 | `user_message_positions_in_rollout(items).get(n)` | n 落在折叠后的有效位置表内 |
| 未完成回合起点 | `unfinished_turn(items)` 返回的 `start_index` | n 越界且存在未完成回合 |
| 流末尾 | `items.len()` | n 越界且无未完成回合 |

> **表 4**：越界回退会复用 `unfinished_turn` 的结果，但它是裁剪位置的兜底，不是回合完成度的判定。

## §3 close 把中断写成事件，分叉才不会继承悬空回合

识别出未完成回合后，`UnfinishedTurn::close` 做两步写入。第一步是按需追加 `interrupted_turn_history_marker(marker, None)`，把“这里发生过一次中断”记录成历史项；第二步追加 `EventMsg::TurnAborted`，并把 `reason` 固定为 `TurnAbortReason::Interrupted`。

顺序不能反过来。若先写 `TurnAborted` 再补标记，后续按事件顺序重放的历史构建器会先看到回合终止，标记就落在终止之后，语义上变成了另一个回合的事件。先标记后终止，才能让“标记属于被中断的回合”这件事由事件顺序本身表达。

| 收口方式 | 新分支看到的历史 | 残留风险 |
| --- | --- | --- |
| 直接截断 | 以用户消息结尾，无终止事件 | 回合看似仍在进行 |
| 只写 marker | 有中断痕迹，无终止状态 | 重放无法闭合回合 |
| marker + `TurnAborted` | 中断有记录，终止有事件 | 需要额外一条事件 |

> **表 5**：只有同时写入标记与终止事件，重放才能还原“这个回合被中断过，并且已经结束”。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
impl UnfinishedTurn {
    fn close(self, items: &mut Vec<RolloutItem>, marker: InterruptedTurnHistoryMarker) {
        // 不变量 4：历史标记可选写入，且必须先于 TurnAborted
        if let Some(marker_item) = interrupted_turn_history_marker(marker, None) {
            items.push(marker_item);
        }
        items.push(RolloutItem::EventMsg {
            event: EventMsg::TurnAborted(TurnAbortedEvent {
                // 不变量 5：中断以事件收口，未完成回合不会被静默丢弃
                reason: TurnAbortReason::Interrupted,
                ..
            }),
            ..
        });
    }
}
```

close 的价值在分叉场景里才完全显现。如果只是截断，新分支会带着一个“已经开始但没有结束”的回合继续跑；重放方看到的历史以用户消息结尾，却没有对应的终止事件。写一条 `TurnAborted` 把状态显式闭合，新分支才有一个干净的起点。

## §4 规范 turn id 把两条裁剪路径锁在同一前提上

`truncate_rollout_after_turn_id` 与 `truncate_rollout_before_turn_id` 共享同一道门禁：传入的 turn id 必须对应持久化的 `EventMsg::TurnStarted`。

在把 legacy rollout 投影成回合视图时临时合成的 turn id 不算数，函数会返回 `CodexErr::InvalidRequest`，错误信息明确指出它“is not a persisted canonical turn in the source thread”。

两道入口的差异在门禁之后。after 路径还要拒绝 `TurnStatus::InProgress`，因为进行中的回合没有稳定的“之后”边界；通过检查后，它截断到下一个 `TurnStarted` 的下标。before 路径则要检查后续的 `EventMsg::ThreadRolledBack` 是否已经把 `before_turn_id` 从 `build_turns_from_rollout_items(&items)` 的结果里移除。

![图 3 · 规范 turn id 门禁与两条裁剪路径](/images/codex-canonical-turn-id-fork.svg)

> **图 3**：合成 turn id 在共用门禁处被拒绝；after 路径额外拒绝 `InProgress` 并截断于下一个 `TurnStarted`，before 路径则验证该 id 是否仍存在于回合视图。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 6：边界必须来自持久化的 EventMsg::TurnStarted；
//            合成 turn id 对应下面这条错误
let rejection = CodexErr::InvalidRequest(
    "is not a persisted canonical turn in the source thread",
);
// 不变量 7：after 路径拒绝 TurnStatus::InProgress
// 不变量 8：after 路径截断于下一个 TurnStarted 的下标
// 不变量 9：before 路径检查后续 ThreadRolledBack
//            是否已从 build_turns_from_rollout_items(&items) 移除该 id
```

这里的严格性是刻意付出的成本。允许合成 id 通过，裁剪就会依赖投影阶段的临时编号，而不是源线程里可持久化、可复核的边界。要求持久化边界，等于把可复现性写进了前置条件。

## §5 守卫的代价是拒绝模糊历史

这三层守卫都不提高吞吐，它们只做一件事：把模糊历史挡在分叉之外。位置表折叠挡的是“回滚后仍按原始条数计数”；未完成回合收口挡的是“截断即丢弃”；规范 turn id 门禁挡的是“投影期临时编号被当成持久边界”。

代价同样明确。legacy 会话若没有持久化 turn id，就不能按任意 turn id 裁剪，只能回退到用户消息位置；进行中的回合不能作为 after 边界，必须先 close 或等待终止；已被回滚的 before 边界不再有效，调用方需要重新选择起点。这些限制会让某些分叉请求直接失败。

| 守卫 | 拒绝对象 | 保护的不变量 |
| --- | --- | --- |
| 位置表折叠 | 原始流条数口径 | 第 n 条用户消息指向有效历史 |
| 未完成回合 close | 静默截断 | 中断以事件形式可重放 |
| 规范 turn id 门禁 | 合成 id 与 `InProgress` | 裁剪边界可复现 |

> **表 6**：守卫的收益是边界可复现，代价是模糊历史必须由调用方补齐信息后重试。

这些检查只覆盖 Rollout 边界，不覆盖工作区状态。分叉后的文件系统、Git 分支与工具副作用是否一致，不在本文的证据范围内；把 rollout 裁剪通过当成分叉安全的同义词，是另一类误用。

## 总结与重点回溯

回滚让 Rollout 的历史长度与有效回合数分离，位置表折叠把这两者重新对齐；未完成回合的显式收口则让“中断”成为可重放的事件，而不是截断留下的空洞。分叉裁剪的规范 turn id 门禁，把这两件事固定在同一套可复现的边界上。

这三层机制共同回答前言里的问题：第 n 条用户消息不是原始流的第 n 个用户条目，未完成回合也不是可以静默丢弃的尾巴。边界必须先被定义，裁剪才有意义。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 用户消息位置按折叠后的有效历史计数 | 依赖 `ThreadRolledBack` 事件存在；原始流条数不可直接用 | §1 | 图 1 / 表 1 / L48-77 |
| 实时会话结束输入不计入回合边界 | 仅排除 `realtime_session_end_input`；其他用户消息仍计入 | §1 | 图 1 / L52-64 |
| 未完成回合优先用显式 turn id 判定 | 无持久化 id 时回退到末条用户消息之后无终止事件 | §2 | 图 2 / 表 3 / L117-153 |
| close 先写可选标记再写 `TurnAborted` | 顺序反转会让标记落到终止之后 | §3 | 图 2 / 表 5 / L96-115 |
| 裁剪只接受持久化规范 `TurnStarted` | 合成 id、`InProgress`、已被回滚的 before 边界均被拒绝 | §4 | 图 3 / L161-264 |

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/thread_rollout_truncation.rs`（全文 268 行）——回滚折叠下的用户消息定位、fork 前缀裁剪、未完成回合收口与按 turn id 截断。
