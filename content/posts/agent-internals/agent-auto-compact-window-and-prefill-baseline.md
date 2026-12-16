---
title: "Coding Agent 自动压缩窗口的预填基线锁存与跨窗口推进"
description: "基于 openai/codex @ 702e20e7 的 auto_compact_window.rs 与 session.rs，拆解自动压缩为何不能按绝对占用判断预算：预填基线必须携带来源标签、只在首次服务器采样时锁存，窗口推进只更换身份并复位一次性状态，而体量增长始终是同一窗口内的差值。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "上下文压缩", "Token 预算", "Codex", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Coding Agent 自动压缩窗口的预填基线锁存与跨窗口推进

**TL;DR：** 自动压缩要压缩的不是"上下文占了多少"，而是"这个窗口自建立起长大了多少"。Codex 的 `AutoCompactWindow` 把预填基线存成带来源标签的值：首次服务器 usage 的 `input_tokens` 向零截断后锁存为 `ServerObserved`，后续采样不再改写，估算也不能把它降级，`body_after_prefix` 只做一次减法。窗口推进则只递增序号、把当前身份挪进 `previous_window_id`、保留 `first_window_id`，并复位三枚一次性标志。代价是基线的首次定标一旦偏差，窗口内没有自救路径。

## 前言

长程 Coding Agent 的上下文里，有一段内容每一轮都原样重发：系统提示、工具 Schema、缓存前缀。它们占据大量 Token，却不随对话增长；自动压缩真正要处理的是剩下那部分增量。两者混在一起判断，压缩要么被固定开销提前触发，要么在真正需要时迟迟不动。

本文只讨论承载这件事的那个账本对象：它如何锁存预填基线、如何在窗口推进时保持身份链、如何把用户可见提示限制为每窗口一次。源码锚点固定为 `openai/codex @ 702e20e7` 的 `codex-rs/core/src/state/auto_compact_window.rs` 与 `state/session.rs`，行号以 evidence-manifest 登记为准，正文不越出该切片。

> **核心命题卡**
> - **核心问题**：上下文窗口的占用是一个混合量，自动压缩如何只对其中"随对话增长"的部分记账，并在跨窗口、跨采样的过程中保持读数一致？
> - **核心判断**：预算必须表达为「当前活跃上下文 − 锁存的绝对预填基线」，且基线要携带来源标签：服务器观测一旦确立即为权威事实，后续采样只作为体量证据，估算不得将其降级。
> - **适用边界**：适用于以 usage 采样驱动自动压缩阈值的会话；基线只在窗口内单向锁存，首次定标偏差无法在窗口内修正；窗口推进不承担基线重新定标的职责。
> - **跳读索引**：预算口径与三种误读 → §1；为何不能每轮重估基线 → §2；基线锁存 → §3；窗口推进 → §4；一次性提示 → §5；会话状态与快照 → §6；失效边界 → §7；决策清单 → §8。

---

## §1 自动压缩的预算口径必须是窗口内的差值

一次 usage 采样返回的是绝对占用：预填、已经发生的对话、本轮输出，全部折算成一个数。压缩决策关心的却是另一个量——相对本窗口建立时刻，对话体量增长了多少。两者之间差着一个在窗口生命周期内近似不变的固定基线。

![图 1 · 同一段上下文的三种预算口径](/images/body-growth-accounting.svg)

> **图 1**：同一段上下文，绝对采样高估、逐轮差分低估，只有减去锁存基线才读出真实的体量增长。

把同一段上下文按三种口径各读一遍，差异立刻显形。窗口上限是 640，其中预填 300、体量增长 120、剩余余量 220。绝对采样只报活跃占用 420，把其中 300 的预填一并算进待压缩体量；逐轮差分只看见最后一轮的增量 40，此前累积的增长被整体抹掉；减去锁存基线后读出 420 − 300 = 120，与真实增长一致。

两种误读方向相反，后果也不同。高估让压缩提前发生，多付一次远程摘要成本；低估让压缩错过时机，窗口可能在真正需要推理时撞上硬上限。前者浪费预算，后者损失能力，不能用同一个容忍度处理。

正确口径只有一个减法：体量等于当前活跃上下文减去锁存基线。它同时要求三件事——基线是绝对量而非上一轮采样，减法在同一窗口作用域内完成，基线本身不被后续观测改写。第三件事最容易被忽略，也最难在类型层面表达：一个裸 `i64` 无法说明自己是否还应该被更新。

---

## §2 为什么不能在每次采样时重新估计基线

被放弃的不是某个具体 API，而是"每轮重新估计基线"这一整类设计。它在实现上最省事：不需要窗口状态，也不需要来源标记，读一次 usage 就能得出判断。问题在于，每次采样都被允许改写结论，测量与事实之间的界限随之消失。

| 对比维度 | 方案 A 绝对采样 | 方案 B 逐轮差分 | 方案 C 带来源标签的绝对基线 |
| --- | --- | --- | --- |
| 度量对象 | 每次 usage 的全量占用 | 本次采样减上次采样 | 活跃上下文减锁存基线 |
| 预填开销 | 计入体量，成为噪音 | 被差分抵消 | 单独存放，作为减法项 |
| 首个响应的输出 | 与预填混在一起，无法区分 | 计入首个差分，依赖采样时序 | 计入体量增长 |
| 缓存口径或采样噪声 | 直接改写预算判断 | 被放大成体量伪增长 | 只影响差值，不改写基线 |
| 窗口切换 | 无需处理 | 跨窗口差值为负 | 由窗口身份限定作用域 |
| 失败模式 | 提前压缩或永不到阈值 | 读数抖动、出现负增长 | 首次定标偏差后整窗无法自救 |
| 实现成本 | 最低 | 低 | 需要枚举类型与窗口状态 |

> **表 1**：三种口径的差异不在减法本身，而在基线是否被当作不可变事实。

方案 A 与 B 的共同缺陷是把测量结果直接当成事实。方案 C 把第一次权威观测提升为事实，后续采样降级为证据。这个区分无法靠注释维持：代码里只要还能给基线赋新值，某个分支迟早会这么做。`AutoCompactWindowPrefill` 的 `ServerObserved(i64)` 与 `Estimated(i64)` 把这个区别做成类型信息，写入路径才有被收紧的地方。

代价也随之而来。方案 C 需要维护窗口身份、需要处理跨窗口作用域、还要接受"基线一旦定错就无法在窗口内纠正"。它换来的是一整窗读数的一致性——对自动压缩这种一旦触发就要支付远程摘要成本的决策，一致性比即时精度更值钱。

---

## §3 预填基线携带来源，服务器观测一旦确立即不可覆盖

锁存发生在第一次服务器 usage 到达时。`ensure_server_observed_prefill_from_usage` 取 `usage.input_tokens.max(0)`，向零截断后写入 `ServerObserved`。截断保证基线非负：基线一旦为负，`body_after_prefix` 的减法会变成加法，整段占用都被算成增长。

![图 2 · 预填基线的锁存路径与两条被拒绝的写入](/images/prefill-baseline-latch.svg)

> **图 2**：首次采样确立权威基线；后续采样与估算写入都被挡在基线之外，减法只发生在同一窗口内。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量：基线只接受首次服务器采样，已有的 ServerObserved 不被任何后续采样改写。
// 注：若当前已是 Estimated，本模型按"首次 ServerObserved 覆盖"处理；切片未登记该分支，正文 §3 已声明此边界。
fn ensure_server_observed_prefill_from_usage(&mut self, usage: &TokenUsage) {
    if let Some(AutoCompactWindowPrefill::ServerObserved(_)) = self.prefill_input_tokens {
        return;
    }
    // 不变量：input_tokens 先向零截断，负值不得进入基线。
    let baseline = usage.input_tokens.max(0);
    self.prefill_input_tokens = Some(AutoCompactWindowPrefill::ServerObserved(baseline));
}

// 不变量：估算值不得把权威基线降级为 Estimated。
fn set_estimated_prefill(&mut self, tokens: i64) {
    if let Some(AutoCompactWindowPrefill::ServerObserved(_)) = self.prefill_input_tokens {
        return;
    }
    self.prefill_input_tokens = Some(AutoCompactWindowPrefill::Estimated(tokens));
}

// 不变量：体量 = 当前活跃上下文 − 锁存的绝对基线，减数不是上一轮采样。
fn body_after_prefix(&self, active_context_tokens: i64) -> i64 {
    let baseline = match self.prefill_input_tokens {
        Some(AutoCompactWindowPrefill::ServerObserved(v)) => v,
        Some(AutoCompactWindowPrefill::Estimated(v)) => v,
        // 未定标分支不在 manifest 切片登记范围内，此处不做减法。
        None => 0,
    };
    active_context_tokens - baseline
}
```

两处守卫各自封住一条漂移路径。已有的 `ServerObserved` 不被后续采样覆盖，避免基线随采样环境的变化而漂移；`set_estimated_prefill` 不能把 `ServerObserved` 降级，避免一个更"新"但更弱的来源顶替权威值。若允许后者，基线会在估算与实测之间来回跳，体量读数随之抖动，阈值判断也就失去意义。

`body_after_prefix` 因此只做一次减法，而且减的是绝对基线，不是上一轮 active 值。第一次响应采样到的输出不在基线内，却在后续 active 占用中，于是自然落入差值，被计为体量增长。这一条决定了首轮不会被重复扣除：基线只描述"进入对话之前就存在的东西"。

切片没有覆盖 `Estimated` 已经存在时 `ensure_server_observed_prefill_from_usage` 走哪个分支。上面的提炼模型按"首次服务器采样覆盖估算值"处理，但那是我标注出的建模选择，不是源码事实。如果其他调用路径依赖"估算值会被首次服务器采样替换"，需要先在源码中确认，不能从函数名推断。本文只按 manifest 登记的两种保证陈述：首次采样确立权威值，已有权威值不被覆盖或降级。

---

## §4 窗口推进只移动身份并复位一次性状态

`advance` 的职责被限制在身份与状态位：`window_number` 用 `saturating_add(1)` 递增，当前 `window_id` 移入 `previous_window_id`，新的 `window_id` 写入，`first_window_id` 保持不动。三枚一次性标志在同一个函数里复位。

![图 3 · 窗口推进时的身份链与一次性状态复位](/images/window-advance-chain.svg)

> **图 3**：推进只改写当前与上一窗口身份，首窗口锚点跨三窗恒定，三枚一次性标志在每个边界复位。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量：初始窗口的首窗口锚点与当前窗口是同一个 id。
fn new_initial() -> AutoCompactWindowIds {
    let id = ContextWindowId::new_uuid_v7();
    AutoCompactWindowIds { first_window_id: id, previous_window_id: None, window_id: id }
}

// 不变量：first_window_id 全程不变；previous_window_id 只承接刚离开的窗口。
fn advance(&mut self, window_id: ContextWindowId) -> (u64, AutoCompactWindowIds) {
    // 不变量：序号单调递增，溢出处饱和而非回绕。
    self.window_number = self.window_number.saturating_add(1);
    self.ids.previous_window_id = Some(self.ids.window_id);
    self.ids.window_id = window_id;
    // 不变量：三枚一次性标志在窗口边界无条件复位。
    self.new_context_window_requested = false;
    self.token_budget_reminder_delivered = false;
    self.auto_compact_fallback_delivered = false;
    (self.window_number, self.ids)
}
```

首窗口锚点不动，是为了让整条窗口链有一个不随推进改变的起点。恢复路径拿到的 id 链仍然指向同一会话起点，配合 `previous_window_id` 就能同时确认"当前在哪个窗口"与"从哪个窗口离开"，而不必只依赖一个数字序号。

饱和自增是另一处小但明确的选择。窗口序号是审计字段，回绕会让"第 0 个窗口"重新出现，与初始窗口混淆；饱和到上限后停住，至少保持单调。`first_window_id` 用 `new_uuid_v7` 生成，同一会话内按生成顺序可排序，这为 id 链提供了一层与序号无关的时间线索。

`previous_window_id` 与 `window_id` 并存，让"刚离开的窗口"和"当前窗口"在同一次读取中同时可见。跨推进边界处理的采样或提示，因此不必默认归属于最新窗口；调用方可以在不额外保存历史的情况下判断它落在哪一侧。

---

## §5 一次性提示用取旧值置位实现每窗口一次

预算提示与压缩回退提示都是用户可见的：它们作为消息进入对话，占用 Token，也改变模型看到的上下文。重复投递既浪费预算，又让同一件事在历史里出现多次，后续摘要还要为这些重复内容再付一次成本。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量：同一窗口内每类提示最多投递一次；取旧值与置位是同一次写。
fn claim_token_budget_reminder(&mut self) -> bool {
    !std::mem::replace(&mut self.token_budget_reminder_delivered, true)
}

fn claim_auto_compact_fallback(&mut self) -> bool {
    // 不变量：回退提示与预算提示各用一枚独立标志，互不影响。
    !std::mem::replace(&mut self.auto_compact_fallback_delivered, true)
}
```

`!std::mem::replace(&mut flag, true)` 把"读取是否已投递"与"置为已投递"合并成一次成员更新：返回旧值，同时把标志置真。这里的不可分割性来自 `&mut self` 的独占借用——借用检查在编译期就排除了同一时刻的第二个写入者，函数体内不存在检查与置位之间可被插入的间隙。它解决的是函数内部的早返回与重入分支：先判断后赋值一旦在中间多出一条 `return`，就会出现"检查过但没置位"的路径；取旧值置位把两步收束成一个表达式。这与跨线程无锁同步不是一回事——`AtomicBool::swap` 面对的是多个线程并发写同一地址，而 `&mut self` 面对的是同一时刻只有一个调用者。

复位点在 `advance`。一次性语义因此是"每窗口一次"，而不是"每会话一次"：新窗口意味着新的预算与新的回退判断，旧窗口已经投递过的提示不应压制新窗口的提示。

| 字段 | 语义 | 复位时机 | 失守后的表现 |
| --- | --- | --- | --- |
| `new_context_window_requested` | 已请求切换上下文窗口 | `advance` | 同一窗口内重复请求新窗口 |
| `token_budget_reminder_delivered` | 预算提示已投递 | `advance` | 同一窗口内重复提示预算 |
| `auto_compact_fallback_delivered` | 压缩回退提示已投递 | `advance` | 同一窗口内重复提示回退 |

> **表 2**：三枚标志共享同一生命周期，复位点统一放在窗口边界，避免状态在窗口之间泄漏。

---

## §6 会话状态承载窗口账本，快照只保留数值

`SessionState` 把 `auto_compact_window: AutoCompactWindow` 作为运行时账本字段，初始化入口是 `SessionState::new_with_auto_compact_window_ids`。把窗口身份作为构造参数注入，而不是在构造内部现生成，意味着调用方可以在恢复时传入已有的 id 链。

| 类型 | 关键字段 | 职责 |
| --- | --- | --- |
| `AutoCompactWindowIds` | `first_window_id`、`previous_window_id`、`window_id` | 窗口身份链与谱系锚点 |
| `AutoCompactWindowPrefill` | `ServerObserved(i64)`、`Estimated(i64)` | 基线数值与来源权威 |
| `AutoCompactWindow` | `window_number`、`ids`、三枚一次性标志、`prefill_input_tokens` | 单窗口运行时账本 |
| `AutoCompactWindowSnapshot` | `prefill_input_tokens: Option<i64>` | 持久化视图，只保留数值 |

> **表 3**：运行时账本保留来源与身份，持久化视图只保留可序列化的数值。

`AutoCompactWindowSnapshot` 只保留 `prefill_input_tokens: Option<i64>`，是一次有意的扁平化：持久化层不需要理解 `ServerObserved` 与 `Estimated` 的区别，只需要一个数值。代价是来源信息在快照边界丢失，恢复后无法仅凭快照判断这条基线有多可信。

恢复后基线如何重新确立，切片没有展开。可以确定的是 `ensure_server_observed_prefill_from_usage` 的语义仍然要求"首次服务器采样确立权威值"；至于快照里的数值是直接充当基线，还是等第一次采样重新定标，需要读恢复路径才能判断。本文只把类型形状作为证据，不推断实现细节；在依赖跨重启预算连续性之前，这一条应当先被验证。

---

## §7 单向锁存在首次定标偏差后无法自救

锁存是单向的，这既是它的价值，也是它的代价。窗口内一旦定标，就没有第二条路径改写基线；首次采样若是异常值，整窗的体量读数都会偏移，而且不会自行恢复。

| 触发场景 | 机制后果 | 偏差方向 | 能否在窗口内自救 |
| --- | --- | --- | --- |
| 首次采样值异常偏大 | 基线偏大，体量被低估 | 压缩偏晚 | 否，需等新窗口或恢复路径 |
| 首次采样值异常偏小 | 基线偏小，体量被高估 | 压缩偏早 | 否，但方向安全 |
| 把 `advance` 当成基线清零 | 若基线未重新定标，跨窗口差值可能为负 | 压缩永不触发 | 取决于推进后的定标路径，切片未覆盖 |
| 用先判断后赋值替代 `claim_*` | 早返回路径漏置位，同一窗口重复投递 | 提示重复、Token 浪费 | 改回取旧值置位即可 |
| 跨窗口继续做逐轮差分 | 体量为负或剧烈抖动 | 阈值判断失真 | 把差分改为窗口内绝对值相减 |

> **表 4**：所有失败都指向同一件事——基线的权威性与作用域必须同时成立，缺一个就会把测量误差放大成决策误差。

还有一类误用：把 `body_after_prefix` 的返回值当成"当前剩余空间"。它不是剩余量，而是已经增长的体量；剩余量要用窗口上限再减一次。拿体量增长直接与上限比较，等于把预填从预算里抹掉，压缩会比预期更晚触发，而读数看起来一切正常。

反向的误用同样存在：用绝对占用与上限比较，等于要求预填也参与压缩预算。预填无法被压缩，任何针对它的压缩动作都只会消耗一次摘要请求，然后回到原状。

---

## §8 先定口径再定事实最后定边界

| 决策点 | 落地做法 | 依据 |
| --- | --- | --- |
| 预算口径 | 用窗口内差值，不用绝对占用，也不跨窗口做差分 | §1、图 1 |
| 基线表示 | 用带来源标签的枚举，不用裸整数 | §2、表 1 |
| 首次定标 | 取首次权威采样的 `input_tokens`，并做 `max(0)` 截断 | §3 |
| 后续采样 | 只更新体量证据，不改写基线 | §3、图 2 |
| 估算降级 | 禁止 `Estimated` 覆盖 `ServerObserved` | §3 |
| 窗口推进 | 序号饱和自增，当前身份移入 `previous`，保留 `first` | §4、图 3 |
| 一次性提示 | 取旧值置位，复位统一放在窗口推进里 | §5、表 2 |
| 持久化 | 快照可以只存数值，但恢复后必须重新确立来源 | §6、表 3 |
| 观测 | 记录基线与活跃上下文的比值，异常时先怀疑首次定标 | §7、表 4 |

> **表 5**：清单按"先定口径、再定事实、最后定边界"排列，前四项决定读数是否正确，后五项决定账本能否跨窗口与跨重启维持。

---

## 总结与重点回溯

自动压缩的难点不在摘要模型，而在预算口径。窗口占用是一个混合量：固定预填加增长体量。只有把预填提升为带来源的锁存事实，减法才有稳定含义；否则每次采样都会重新定义"基线是多少"，压缩阈值随之漂移。

窗口推进与一次性提示是同一套思路的延伸：身份链保证每次测量有明确作用域，取旧值置位保证每个作用域内的提示只发生一次。三者合起来，才让"这个窗口该不该压缩"成为一个可以被审计的判断，而不是一次即时估算。

这套设计的代价同样清楚：基线锁存是单向的，首次定标错误无法在窗口内修正。它换来的是一整窗读数的一致性——对自动压缩这种一旦触发就要支付远程摘要成本的决策，一致性比即时精度更值钱。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 预算用窗口内差值 | 基线为绝对量且未被后续采样改写 | §1、§3 | 图 1；`auto_compact_window.rs:L1-243` |
| 基线携带来源标签 | `ServerObserved` 与 `Estimated` 分属不同权威 | §2、§3 | 表 1、图 2 |
| 首次采样向零截断 | 负值不得进入基线 | §3 | `auto_compact_window.rs:L1-243` |
| 已有权威基线不覆盖 | 后续采样与估算写入均被拒绝 | §3 | 图 2 |
| 体量减法只减绝对基线 | 首个响应输出仍计入增长 | §3 | 图 1、图 2 |
| 推进保留首窗口锚点 | `first_window_id` 跨窗口不变 | §4 | 图 3 |
| 序号饱和自增 | 溢出时单调而不回绕 | §4 | 图 3 |
| 一次性标志在推进时复位 | 每窗口一次而非每会话一次 | §5 | 表 2 |
| 会话状态承载窗口账本 | 通过 `new_with_auto_compact_window_ids` 注入身份 | §6 | `session.rs:L14-16`、`session.rs:L111-146` |
| 快照只保留数值 | 来源在持久化边界丢失，恢复需重新确立 | §6 | 表 3 |

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/state/auto_compact_window.rs:L1-L243`——`AutoCompactWindow` 的 `ServerObserved` / `Estimated` prefill 基线、窗口推进 `advance` 与每窗口一次性 latch 复位。
- `openai/codex` @ `702e20e7`，`codex-rs/core/src/state/session.rs:L14-L16,L111-L146`——`SessionState` 内嵌 `auto_compact_window` 并经受控构造注入窗口身份。
