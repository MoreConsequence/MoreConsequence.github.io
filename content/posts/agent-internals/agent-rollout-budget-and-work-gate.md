---
title: "Agent 树级预算账本与单向工作闸门"
description: "从 Codex 的 RolloutBudget、ThreadBudgetAccount 与 RolloutWorkGate 出发，拆解多 Agent 树级预算的记账面与准入面分离、checked_add 暂存提交、溢出与越限两条停机路径，以及按 ThreadId 记录 window_id 与 reminder_index 的提醒确认顺序。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "预算控制", "Rust", "并发", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 树级预算账本与单向工作闸门

**TL;DR：** 多 Agent 树里，预算控制同时要满足两个相反的时间要求：立刻停止新工作，又必须让已经在途的请求把账单报完。Codex 的 `RolloutBudget` 把这两件事拆成记账面与准入面：`OnceLock<Mutex<RolloutBudgetState>>` 保存余额，`Arc<RolloutWorkGate>` 只负责单向停机；`record_usage` 用两次 `checked_add` 先暂存再提交，算术溢出与策略越限分别走 `reject_overflow` 与 `enforce_posted_limit`；提醒则按 `ThreadId` 记录 `window_id` 与 `reminder_index`，并且只在 history 插入成功后才确认投递。

---

## 前言

多 Agent 树一旦开始并行派生线程，预算就不再是一个可以随手加减的计数器。停止新工作、结算在途请求、把同一条阈值提醒送到正确的线程，这三件事发生在不同时间点，却共享同一份余额与同一套失败语义。把它们压成一个 `posted` 变量，任何一个失败分支都会污染其他分支的判断。

本文只使用 `openai/codex @ 702e20e7` 中 `codex-rs/core/src/rollout_budget.rs` 与 `codex-rs/core/src/rollout_budget/work_gate.rs` 的登记证据。代码块均为机制提炼模型，保留证据清单里的状态转移与不变量，省略未登记的错误类型和配置结构；文中不给出压测数字，也不推断清单之外的默认值。

> **核心命题卡**
> - **核心问题**：多 Agent 树如何在允许在途请求结算的同时，单向停止新工作，并把阈值提醒按线程、按窗口确认一次？
> - **核心判断**：`RolloutBudget` 把记账面与准入面拆开：`Mutex` 状态负责余额，`Arc<RolloutWorkGate>` 负责单向停机；`record_usage` 用两次 `checked_add` 暂存后再提交；提醒只在 history 插入成功后确认。
> - **适用边界**：结论来自登记的类型合同与调用顺序，不覆盖权重取值、`next_up()` 的舍入实现、锁争用和崩溃恢复。
> - **跳读索引**：两面拆分 → §1；单向闸门 → §2；用量折算 → §3；暂存提交 → §4；两条停机路径 → §5；提醒投递 → §6；确认顺序 → §7；最小合同 → §8；总结反查 → §末。

---

## §1 预算控制先要拆开记账面与准入面

![图 1](/images/codex-rollout-budget-gate.svg)

> **图 1**：`RolloutBudget` 把余额状态与工作闸门放在同一个对象里，却让两者沿不同路径生效；闸门关闭后，在途账单仍能写入 `state`。

`RolloutBudget` 把两个长期成员放在同一个对象里：`state: OnceLock<Mutex<RolloutBudgetState>>` 与 `gate: Arc<RolloutWorkGate>`。前者保存余额与配置，后者只回答“还能不能开始新工作”。证据清单特别标注了一句容易被忽略的合同：闸门停止新工作之后，在途工作仍然可以上报账单。

这解释了为什么两个成员不能合并。余额必须允许在停机后继续变化，否则已经发出的模型调用会变成无法结算的坏账；闸门必须保持单向，否则一次并发复位就可能让已经拒绝的工作重新进入。把两者塞进同一个布尔值，等于要求“停机”和“记账”同时原子发生，而在途请求的存在让这个要求无法成立。

把两个面压成一个可复位的停机布尔，竞态立刻显形：结算路径若复位它以便给在途请求记账，闸门就被在途账单重新打开；若不复位而是见到停机标记就返回，在途账单又丢失。单计数器 `posted` 可以继续累加，却无法回答“这次累加是否还允许开始新工作”。

| 账户形态 | 持有的 `Arc` | 账单归属 | 闸门语义 |
| --- | --- | --- | --- |
| `ThreadBudgetAccount::Native` | `Arc<RolloutBudget>` | 本线程 | 本线程的 `RolloutBudget` |
| `ThreadBudgetAccount::Shared` | `Arc<RolloutBudget>` | 清单未单独登记 | 共享宿主线程的工作闸门 |

> **表 1**：`Native` 明确账单归本线程；`Shared` 登记的是跨宿主线程共享闸门，账单归属没有单独展开。

`ThreadBudgetAccount` 的两种形态把所有权差异放到了类型上。`Native` 的账单归本线程，`Shared` 把工作闸门共享给宿主拥有的线程。两者都持有 `Arc<RolloutBudget>`，但读者不能从“共享同一个 `Arc`”推出“账单也共享”；证据清单只登记了 `Native` 的账单归属与 `Shared` 的闸门共享范围。

---

## §2 单向闩锁让停机成为不可逆事实

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 节选：只保留闸门的状态迁移，省略错误类型与配置结构的定义。
pub struct RolloutWorkGate(OnceLock<()>);

impl RolloutWorkGate {
    // 不变量 1：OnceLock 只能从未停止写为已停止，不存在反向写入。
    pub fn stop_budget(&self) {
        let _ = self.0.set(());
    }

    pub fn check_start(&self) -> CodexResult<()> {
        if self.0.get().is_some() {
            return Err(CodexErr::SessionBudgetExceeded);
        }
        Ok(())
    }

    pub fn can_receive_turn_input(&self) -> bool {
        self.0.get().is_none()
    }
}
```

`RolloutWorkGate` 的内部只有一个 `OnceLock<()>`。`stop_budget()` 写入它，`check_start()` 在已写入时返回 `Err(CodexErr::SessionBudgetExceeded)`，`can_receive_turn_input()` 返回 `!self.is_stopped()`。这三个接口把“停机”从一次布尔赋值变成了类型层面的单向状态迁移。

`TurnWork::accept_response` 在返回 `Ok(WorkCheckpoint)` 之前调用 `self.policy.check_start()?`。因此拒绝发生在返回检查点之前，也就是在这项工作被确认受理之前。

- `stop_budget()`：唯一写入闩锁的入口。
- `check_start()`：新工作受理前的拒绝点。
- `can_receive_turn_input()`：调用方读取准入谓词，不改变状态。

| 当前状态 | `stop_budget()` | `check_start()` | `can_receive_turn_input()` |
| --- | --- | --- | --- |
| 未停止 | 变为已停止 | `Ok(())` | `true` |
| 已停止 | 保持已停止，`OnceLock` 不再写入 | `Err(CodexErr::SessionBudgetExceeded)` | `false` |

> **表 2**：闸门只有两个状态，且不存在从“已停止”回到“未停止”的迁移。

登记到的接口里没有复位路径。这个缺失不是疏忽，而是把“停机后又被重新打开”从状态空间里删掉：没有反向写入，就不需要处理停止与恢复交错时的 ABA 问题。代价是闸门状态与预算实例绑定，且已登记接口没有复位路径；想继续工作只能离开这个实例，而不是在实例内部把它清零。

---

## §3 用量折算必须先通过有限性与非负校验

![图 2](/images/codex-rollout-budget-usage-staging.svg)

> **图 2**：两条用量来源先折算为 `provider_units`，再与 `hook_units` 一起进入两次 `checked_add` 暂存；溢出与越限分别落到不同停机入口。

`record_usage(&self, usage: Option<&TokenUsage>, hook_units: f64)` 接受两条用量来源。第一条是 `usage.codex_rollout_budget_units`，它被优先采用，但必须先通过有限且非负的校验。第二条是回退折算：`usage.output_tokens.max(0) as f64 * sampling_token_weight + usage.non_cached_input() as f64 * prefill_token_weight`。

`hook_units` 也要先满足 `hook_units.is_finite() && hook_units >= 0.0`。这一步的意义不是防御恶意输入，而是保证后续的 `checked_add` 只处理可表示的有限值；NaN 和负值一旦进入累加，溢出的判据就失去意义。

| 输入 | 证据清单登记的校验或处理 | 失败时的去向 |
| --- | --- | --- |
| `codex_rollout_budget_units` | 有限且非负才采用 | 回退到 token 加权折算 |
| `output_tokens` | `max(0)` 夹住负值 | 负值按 0 计入 |
| `non_cached_input()` | 转为 `f64` 后乘以 `prefill_token_weight` | 清单未登记额外夹取 |
| `hook_units` | `hook_units.is_finite() && hook_units >= 0.0` | 不进入暂存 |

> **表 3**：不同输入的保护强度并不相同；`output_tokens` 有显式夹取，`non_cached_input()` 只登记了折算用法。

两个权重 `sampling_token_weight` 与 `prefill_token_weight` 把输出 token 与非缓存输入 token 折算到同一个预算单位。证据清单没有登记权重默认值，也没有登记它们的标定方法，所以本文只讨论折算方向，不给出任何量化结论。

---

## §4 checked_add 暂存把失败路径挡在已提交余额之外

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 节选：省略错误类型、锁获取与配置字段的完整定义。
// provider_units 已按登记顺序算出：优先采用通过有限/非负校验的
// codex_rollout_budget_units；否则用 output_tokens 与 non_cached_input()
// 分别乘以 sampling_token_weight 与 prefill_token_weight。

// 不变量 2：两次 checked_add 都成功，才允许改写 posted。
let staged = state
    .posted
    .checked_add(provider_units)
    .and_then(|sum| sum.checked_add(hook_units));

match staged {
    Some(sum) => {
        state.posted = sum;
        self.enforce_posted_limit();
        Ok(())
    }
    None => self.reject_overflow(),
}
```

暂存表达式是 `state.posted.checked_add(provider_units).and_then(|sum| sum.checked_add(hook_units))`。只有两次加法都返回 `Some`，结果才会写回 `posted`。任何一步返回 `None`，之前的 `posted` 都保持原值，失败路径没有机会留下一个“加了一半”的余额。顺序也有意义：`provider_units` 先加，`hook_units` 后加；第一步失败时第二步根本不执行，第一步成功但第二步失败时两步都不提交。

这里的互斥锁已经排除了数据竞争，暂存解决的不是并发写冲突，而是逻辑更新的原子性：余额更新要么完整发生，要么完全不发生。把 `posted` 先加上 `provider_units`、再检查 `hook_units` 的写法，即使全程持锁，也会在第二次加法失败时留下一个需要回滚的中间状态。

| 写法 | 写入时机 | 第二次加法失败后的状态 | 失败出口 |
| --- | --- | --- | --- |
| 原地累加 | 第一次加法后立即写 `posted` | 留下部分和，需要回滚或补偿 | 分散在多个分支 |
| 先暂存后提交 | 两次 `checked_add` 都成功后写 | `posted` 保持旧值 | 单一 `reject_overflow` |

> **表 4**：暂存不是性能优化，而是把“失败”从多个可能被写了一半的状态收敛为一个不写状态。

溢出时调用 `reject_overflow`。证据清单登记了一个条件分支：如果 `state.config.enforce_limit` 为真，`reject_overflow` 会触发 `stop_on_overflow()`。也就是说，算术上不可表示的余额不一定导致停机；是否停机由 `enforce_limit` 这个策略开关决定。

---

## §5 越限停机与算术溢出是两条不同的失败路径

`enforce_posted_limit` 的判据是 `state.config.enforce_limit && posted > state.config.limit_budget.next_up()`，命中后调用 `self.stop_new_work()`。它发生在余额已经提交之后，处理的是“数值可表示，但已经越过策略上限”的情况。

两条路径的余额状态不同：`reject_overflow` 走的是暂存失败分支，`posted` 保持旧值；`enforce_posted_limit` 走的是提交成功分支，`posted` 已经包含本次用量。把两者都写成“停机”会掩盖这个差异，也会让审计者无法判断停机时账本到底记到了哪里。

| 路径 | 判据 | 触发前提 | 停机时 `posted` | 停机入口 |
| --- | --- | --- | --- | --- |
| `reject_overflow` | 两次 `checked_add` 任一步为 `None` | `enforce_limit` 为真才停机 | 保持旧值 | `stop_on_overflow()` |
| `enforce_posted_limit` | `posted > limit_budget.next_up()` | `enforce_limit` 为真 | 已包含本次用量 | `stop_new_work()` |

> **表 5**：两条路径都通向停机，但一条停在旧余额，一条停在新余额；审计必须区分。

比较符是严格大于，因此 `posted == limit_budget.next_up()` 不会触发停机，边界值本身仍被视为可继续。`next_up()` 的内部舍入策略不在证据清单里，本文不推断它为什么被用作边界；可验证的合同只有一条：触发点是比较该返回值，而不是直接比较 `limit_budget`。

`enforce_limit` 为假时，溢出边界更隐蔽：`reject_overflow` 返回错误，却不调用 `stop_on_overflow()`；而 `enforce_posted_limit` 的判据也以 `enforce_limit` 为前提，所以越限同样不停机。结果是 `RolloutWorkGate` 始终开放，`posted` 停在溢出前的旧值，后续轮次仍能通过 `check_start()`；审计只能看到记账错误，看不到任何准入拒绝。

---

## §6 提醒投递按线程记录窗口与序号

![图 3](/images/codex-rollout-budget-reminder-ack.svg)

> **图 3**：提醒先按 `ThreadId` 查出 `ThreadBudgetDelivery`，再写入 history，最后才确认投递；插入前取消会让同一条提醒在下一轮重新出现。

`pending_reminder` 与 `mark_reminder_delivered` 共享 `deliveries: HashMap<ThreadId, ThreadBudgetDelivery>`。每个 `ThreadBudgetDelivery` 登记到的字段是 `window_id` 与 `reminder_index`，它们共同定义“这一条提醒”。两个阈值来源是 `reminder_at_remaining_tokens` 与 `reminder_at_context_start`，每个线程都要独立观察自己跨过了哪一个。

按 `ThreadId` 分表的原因很直接：如果所有线程共享一个“已提醒”布尔值，第一个跨过阈值的线程会把其他线程的提醒一起吞掉。分表之后，确认动作只影响当前线程的当前窗口与序号，其他线程的投递进度不受影响。

| 字段 | 作用 | 不保存什么 |
| --- | --- | --- |
| `ThreadId`（map key） | 隔离每个线程的投递进度 | 不承载预算余额 |
| `window_id` | 标识提醒所属窗口 | 不替代阈值判断 |
| `reminder_index` | 标识窗口内的第几条提醒 | 不记录提醒正文 |

> **表 6**：提醒身份由线程、窗口与序号三者共同确定，缺一维都会把不同提醒误判为同一条。

这也解释了为什么只有 `window_id` 不够，只有 `reminder_index` 也不够。窗口切换后，同一个序号可能再次出现；同一窗口内，不同序号又代表不同提醒。两个字段必须一起参与判重。

---

## §7 确认晚于插入才能把取消变成可重试

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 前置条件：提醒项已经写入 history。
// 不变量 3：确认晚于插入；插入前取消时本段不会执行。
state.deliveries.insert(
    thread_id,
    ThreadBudgetDelivery {
        window_id,
        reminder_index,
    },
);
```

证据清单对顺序的表述是：投递只有在 history 插入之后才被标记，因此在插入之前取消，会让这条提醒在下一轮重试。history 插入是用户可见性的提交点，`mark_reminder_delivered` 是投递记账的提交点；两者的顺序不能交换。这个顺序把提醒语义推向至少一次，而不是恰好一次。

history 插入成功、但 `mark_reminder_delivered` 尚未执行时，投递表里没有确认记录，下一轮可能再次插入同一条提醒。证据清单没有登记确认前失败的去重路径，所以本文不宣称端到端去重；可验证的合同只覆盖“插入前取消会重试”与“确认后不再重复”。

| 事件顺序 | 投递表状态 | 下一轮 `pending_reminder` | 语义 |
| --- | --- | --- | --- |
| history 插入前取消 | 未写入 | 仍返回该提醒 | 重试 |
| history 插入成功，mark 未执行 | 未写入 | 可能再次返回并插入 | 至少一次，清单未登记确认前失败的去重 |
| history 插入成功，mark 完成 | 已写入 | 同窗口同序号返回 `None` | 不重复 |

> **表 7**：确认时机决定了失败发生在插入前还是插入后，也决定了下一轮看到的是重试还是重复。

这个顺序还有一层工程含义：确认动作必须是插入的后续，而不是插入的前置。把 `mark_reminder_delivered` 提前到插入之前，会让“插入未完成”变成“提醒已确认但用户没看到”，取消和失败都不再可重试。

---

## §8 最小合同由四条不变量构成

把前面的机制压缩成可审查的合同，得到四条不变量。它们不是实现细节，而是任何替代实现都必须保留的失败边界。

| 不变量 | 机制承诺 | 违反后的典型失效 | 证据位置 |
| --- | --- | --- | --- |
| 1 记账面与准入面分离 | 停机后仍可结算在途账单 | 在途调用变成坏账，或停机被账单重新打开 | 图 1 / `rollout_budget.rs` L25-31 |
| 2 余额只由完整暂存提交 | 任一步 `checked_add` 失败都不写 `posted` | 留下部分和，需要回滚 | 图 2 / L135-143 |
| 3 溢出与越限分开处理 | 算术失败与策略越限各有停机入口 | 审计无法判断停机时余额记到哪里 | 图 2 / L160-166 |
| 4 提醒确认晚于插入 | 插入前取消仍可重试 | 提醒被确认但从未展示 | 图 3 / L168-211 |

> **表 8**：四条不变量分别约束准入、余额、停机入口与提醒确认，任何一条被合并都会把独立失败面重新耦合。

审查一个新实现时，可以先问三个位置：`posted` 在哪个分支被写入；`stop_on_overflow` 与 `stop_new_work` 在哪个条件下被调用；`mark_reminder_delivered` 相对于 history 插入在什么位置。三个位置一旦确定，余额是否会留下部分和、停机是否会误伤在途账单、提醒是否会在取消后丢失，基本就能判断。

---

## §9 证据边界只覆盖类型合同与调用顺序

证据清单登记的是文件、行号与状态转移，不是运行时表现。它没有给出权重取值、`next_up()` 的舍入策略、`Mutex` 的争用成本，也没有给出多线程下的提醒重复率。任何把这些数字写进结论的段落，都超出了当前证据。

- 构造一次暂存失败，断言 `posted` 与失败前相等。
- 在 history 插入前取消，断言下一轮 `pending_reminder` 仍返回同一 `(window_id, reminder_index)`。
- 两个线程各自跨过阈值，断言一个线程的 `mark_reminder_delivered` 不会吞掉另一个线程的提醒。
- 停机后继续调用 `record_usage`，断言账单仍能入账而新工作被 `check_start` 拒绝。

这四项检查都只依赖登记过的接口与状态，不需要引入新的生产假设。它们能证明合同是否被保留，但不能证明权重选择是否合理，也不能证明提醒在崩溃恢复下不会重复。

反过来，如果业务允许停机时直接丢弃在途账单，记账面与准入面可以合并；如果提醒允许丢失，确认顺序也可以放宽。本文的结论只对“在途必须结算、提醒必须可重试”这两个前提成立。

---

## 总结与重点回溯

`RolloutBudget` 值得学习的地方不是某一个类型，而是它把三个容易互相污染的失败面拆开了：余额更新用暂存保证完整，停机用单向闩锁保证不可逆，提醒用插入后确认保证可重试。拆开之后，每个失败分支都只有一个责任主体。

这套拆分也有明确的代价：已登记接口不能复位，提醒只承诺至少一次，权重与边界值仍需外部标定。读者若要把这套模型迁移到自己的 Agent 运行时，先确定这三项约束，再决定是否接受这些代价。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 停机后仍要结算在途账单 | 在途工作已经通过 `check_start` | §1、§2 | 图 1 / `rollout_budget.rs` L25-31 |
| 闸门只能单向关闭 | 接口内没有复位路径 | §2 | 表 2 / `work_gate.rs` L12-34 |
| 用量先校验再折算 | 优先字段有限且非负；否则回退加权和 | §3 | 图 2 / L114-130 |
| 余额更新必须完整提交 | 两次 `checked_add` 都成功 | §4 | 图 2 / L135-143 |
| 溢出与越限分别停机 | `enforce_limit` 为真才停机 | §5 | 表 5 / L160-166 |
| 提醒按线程、窗口、序号判重 | `deliveries` 以 `ThreadId` 为键 | §6 | 图 3 / L168-211 |
| 确认必须晚于 history 插入 | 插入前取消仍可重试 | §7 | 表 7 / L200 |
| 证据只覆盖合同与顺序 | 不覆盖权重、舍入、争用与崩溃恢复 | §9 | 表 8 |

> **表 9**：全文判断与证据位置的回溯索引；表内不引入正文之外的新结论。

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/rollout_budget.rs`（全文 237 行）——`RolloutBudget` 记账、溢出拒绝、上限执行与跨线程提醒投递。
- `openai/codex` @ `702e20e7`，`codex-rs/core/src/rollout_budget/work_gate.rs`（全文 118 行）——`RolloutWorkGate` 单向闩锁与 `TurnWork::accept_response` 准入。
