---
title: "事件视图不变量与上下文压缩的原子边界"
description: "长程 Agent 压缩上下文时，真正危险的不是摘要质量，而是压缩器原地改写被缓存的 View、把工具环切成孤儿事件、以及把摘要插到移除前的旧偏移。本文基于 OpenHands software-agent-sdk 固定 commit 的源码，拆解只读视图契约、ToolLoopAtomicityProperty 的原子删除、三路后缀约束与安全边界吸附，以及 NoCondensationAvailableException 的回退路径。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "上下文压缩", "事件溯源", "OpenHands", "不变量"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 事件视图不变量与上下文压缩的原子边界

**TL;DR：** 长程 Agent 的上下文压缩不是“把旧文本变短”的摘要函数，而是一组围绕事件不可变性的契约。`CondenserBase.condense` 只允许返回新 `View` 或 `Condensation` 事件，禁止原地改写 `ConversationState` 缓存的投影；`ToolLoopAtomicityProperty` 把带 `thinking_blocks` 的工具环当作不可分割的删除单元；`_get_forgotten_events` 取三路后缀约束的最小值，再用 `find_next` 把边界吸附到 `ALL_PROPERTIES` 的交集索引上。任何一步退化成按位置切分，都会得到结构合法但语义错位的事件序列。

## 前言

长程 Agent 的事实源通常是一条只追加的事件日志，而模型每一步读到的是由日志投影出的上下文视图。为了省掉重复投影的开销，运行时会缓存这份视图；于是压缩器拿到的 `view` 不是一份可以随意涂改的草稿，而是别的组件仍在持有的共享对象。

一旦压缩器在这个对象上直接删除事件，缓存与日志就会分叉：日志仍然完整，缓存却少了一段，后续读取者无法判断哪一份才是真相。更隐蔽的故障发生在工具环与摘要偏移上——删除线落进一个 thinking 工具环，或把摘要插到移除前的旧下标，都会生成结构合法但语义错位的事件序列。

![图 1 · 事件存储、只读视图与 Condensation 事件](/images/openhands-condensation-event-view.svg)

> **图 1**：只追加日志投影出只读缓存视图，压缩器只能返回新视图或压缩事件，摘要事件由压缩事件按需派生并在移除之后插入。

> **核心命题卡**
> - **核心问题**：长程 Agent 在压缩历史事件时，如何同时守住缓存视图不被污染、工具环保持原子、遗忘边界落在安全索引上这三条约束？
> - **核心判断**：压缩的返回值必须是新 `View` 或 `Condensation` 事件；摘要事件由 `Condensation.summary_event` 按需派生，不写入主日志；遗忘边界由 `ALL_PROPERTIES` 的交集索引与 `find_next` 吸附共同决定。
> - **适用边界**：适用于以事件日志为事实源、并把投影缓存在内存中的长程 Agent；单轮问答或无工具调用的轻量对话不需要这套原子边界。
> - **跳读索引**：只读返回契约 → §1；工具环原子索引 → §2；三路约束与边界吸附 → §3；代价与回退 → §4；总结反查 → §末。

## §1 压缩器只能返回新视图或压缩事件

`CondenserBase.condense` 的返回类型已经把答案写死：要么返回新的 `View`，要么返回一条 `Condensation` 事件。前者用于替换缓存投影，后者追加到事件日志，两条路径都不允许修改传入的 `view`。这个签名不是风格偏好，而是把“谁拥有缓存”这件事从实现细节提升成了类型约束。

原地修改之所以危险，是因为 `View` 是 `ConversationState` 缓存的投影，调用方可能仍持有同一个对象。压缩器删掉几个事件后，缓存对象看起来“更新”了，但持有者手里的引用也一起变了；日志没有对应记录，回放时也无法重建这次删除。返回新对象则把变更变成一次显式的所有权转移，旧引用保持不可变。

`Condensation` 把“删了什么”与“摘要落在哪”拆成独立字段，三个细节决定它能否被回放。

- **遗忘按身份而非区间**：`forgotten_event_ids` 记录被遗忘事件的 id。下标会随后续插入或删除漂移，id 不会；把“遗忘了谁”与“遗忘发生在哪个下标”分开表达，回放时才有稳定依据。`llm_response_id` 另外把摘要绑定到产生它的模型响应。
- **偏移的语义是移除之后的下标**：`apply` 先按 `forgotten_event_ids` 过滤，再把摘要事件插入 `summary_offset`。如果先插入再删除，偏移对应的列表仍包含即将被移除的元素，摘要会落在错误位置，而事件序列本身依然能通过类型检查。
- **摘要是派生事件而非原始事件**：`Condensation.summary_event` 用 `f"{self.id}-summary"` 生成 `CondensationSummaryEvent`，主日志里只保留一条 `Condensation`。这让日志保持单一事实源，摘要可以随时重建。

代价是任何只读原始日志的消费者都必须知道这条派生规则，否则会看到“压缩发生了，但摘要不见了”。

```python
class Condensation:
    id: EventID
    forgotten_event_ids: set[EventID]
    summary: str | None
    summary_offset: int | None
    llm_response_id: EventID

    # 不变量 1：摘要事件按需派生，不写入主事件日志
    # 其 id 恒为 f"{self.id}-summary"
    summary_event: CondensationSummaryEvent

    def apply(self, events: list[LLMConvertibleEvent]) -> list[LLMConvertibleEvent]:
        # 不变量 2：先按事件 id 过滤被遗忘事件，不依赖位置区间
        events = [event for event in events if event.id not in self.forgotten_event_ids]
        # 不变量 3：再插入摘要，summary_offset 是移除之后的下标
        events.insert(self.summary_offset, self.summary_event)
        return events
```

## §2 工具环的原子性把安全索引切成稀疏集合

只读契约回答“不能改谁”，原子性回答“能删哪一段”。`ManipulationIndices` 把事件序列中可插入、可删除的位置表示成整数集合，`View.manipulation_indices` 则把基础全集与 `ALL_PROPERTIES` 中每个 Property 的允许集合逐项求交。交集的含义很直接：只要有一个 Property 认为某个下标不安全，这个下标就不能出现在最终结果里。

![图 2 · ManipulationIndices 的交集与工具环原子性](/images/openhands-manipulation-indices-atomicity.svg)

> **图 2**：基础索引全集与 `ALL_PROPERTIES` 逐项求交得到安全索引，工具环内部任一元素被删都会触发整环删除，最终由 `enforce_properties` 反复遍历到不动点。

工具环是最典型的约束来源。`ToolLoopAtomicityProperty` 保护开启 thinking 的 Anthropic 模型：这类模型期望工具环的第一个元素携带 `thinking_blocks`，并会沿整个序列校验这些块的校验和。删除环中间的某条观测，剩下的 `ActionEvent` 仍然“长得像”合法事件，但它携带的 thinking 块已经无法与后续序列对齐，请求会在模型侧失败。

`_tool_loops` 的扫描规则因此不是按消息角色切分，而是按结构切分：遇到带 `thinking_blocks` 的 `ActionEvent` 时开环，遇到 `ActionEvent` 或 `ObservationBaseEvent` 时继续延伸，遇到任何其它事件时关闭当前环。`enforce()` 只在整环层面做删除决策——环内任意一个元素被移除，整个环一起消失，绝不留下半截。

```python
class ManipulationIndices(set[int]):
    def find_next(self, threshold: int) -> int:
        # 不变量 4：只接受不小于 threshold 的安全索引
        candidates = {index for index in self if index >= threshold}
        if not candidates:
            raise ValueError("no manipulation index at or after threshold")
        return min(candidates)


class View:
    @property
    def manipulation_indices(self) -> ManipulationIndices:
        # 不变量 5：基础全集与所有 Property 的允许集合逐项求交
        indices = ManipulationIndices.complete(self.events)
        for prop in ALL_PROPERTIES:
            indices = ManipulationIndices(indices & prop.manipulation_indices(self.events))
        return indices
```

```python
def _tool_loops(events):
    loop = []
    for event in events:
        # 不变量 6：工具环从带 thinking_blocks 的 ActionEvent 开始
        if not loop and isinstance(event, ActionEvent) and event.thinking_blocks:
            loop = [event]
        # 不变量 7：ActionEvent 与 ObservationBaseEvent 只负责延伸环
        elif loop and isinstance(event, (ActionEvent, ObservationBaseEvent)):
            loop.append(event)
        # 不变量 8：任何其它事件关闭当前环
        elif loop:
            yield loop
            loop = []
    if loop:
        yield loop
```

求交之后，安全索引通常不是一个连续区间。一个 240 条事件的视图，可能在大量位置上都不可切；把 `len(events) - keep` 直接当作删除起点，等于假设每个下标都安全，而这个假设正是工具环与其它 Property 要推翻的。压缩器必须把“想保留多少”翻译成“实际能切在哪”，这也是下一节边界吸附存在的原因。

`View.enforce_properties` 进一步说明交集不是一次静态计算。它会遍历 `ALL_PROPERTIES`；只要某个 Property 丢弃了事件，就重新开始整轮遍历，直到没有任何属性再触发。原因是删除会改变视图长度与相邻关系，前一轮已经通过的属性可能因为新的边界而重新判定；只有跑到不动点，交集才对应一个真正稳定的视图。

## §3 三路约束取最小后缀并对齐安全边界

边界吸附分两步：先决定想保留多少，再把“想保留多少”翻译成“实际能切在哪”。`_get_forgotten_events` 把这两步都压进了安全索引的约束里。

1. **三路目标取最小**：分别计算 `Reason.REQUEST`、`Reason.EVENTS`、`Reason.TOKENS` 的后缀长度，取 `min(suffix_events_to_keep)` 作为唯一保留量。这是上限关系而非投票：任意一路要求少留，另外两路保留更多都没有意义。
2. **头部锚点先固定**：`_leading_system_prompt_index(events)` 把 `SystemPromptEvent` 排除在遗忘区之外，即使 `keep_first=0` 系统提示词也不会被摘要吞掉，守住“system 在首个 user 之前”的顺序不变量；锚点一旦进入遗忘区，后续所有轮次都在缺少角色约束的序列上运行。
3. **边界吸附到安全索引**：`view.manipulation_indices.find_next(threshold)` 把 `forgetting_start` 与 `forgetting_end` 分别吸到不小于阈值的最近安全位置。两个边界都取自上一节的交集，删除区间才可能完整落在合法位置上；`find_next` 只向后找，所以吸附后的遗忘区通常比目标更小，压缩效果天然偏保守。

`Reason.TOKENS` 这一路的度量藏在 `utils.py` 里。`get_total_token_count` 在计数时把 `tools` 一并算入，并用 `add_security_risk_prediction=bool(tools)` 决定是否附加安全风险字段；`get_shortest_prefix_above_token_count` 对事件前缀做二分搜索，定位首个超过 token 阈值的位置。漏算工具载荷，会让 TOKENS 这一路上限偏松，最终保留量超出真实窗口。

如果阈值之后根本没有安全索引，`find_next` 会抛出 `ValueError`。滚动压缩器无法给出可用的删除区间，最终以 `NoCondensationAvailableException` 结束；上层 Agent 不会拿到损坏的视图，而是回退到未压缩的视图继续下一步。回退路径不是异常处理的边角料，而是系统在“无安全边界”时仍能继续运行的必要出口。

![图 3 · 三路后缀约束、头部锚点与安全边界吸附](/images/openhands-rolling-condenser-constraints.svg)

> **图 3**：三路原因各自给出保留目标，最小值决定保留量，头部锚点与 `find_next` 把删除边界吸附到安全索引，无可用边界时回退到未压缩视图。

```python
# 三路原因各自给出目标保留后缀长度
events_from_tail = min(suffix_events_to_keep)

# 不变量 9：最严格目标只决定“想保留多少”，
# 真正边界还要吸附到 manipulation_indices 上
forgetting_start = view.manipulation_indices.find_next(forgetting_start)
forgetting_end = view.manipulation_indices.find_next(forgetting_end)
```

`LLMSummarizingCondenser` 的默认参数决定了这套机制的松紧：`max_size=240` 控制事件条数触发，`keep_first=2` 保留开头两条事件，`minimum_progress=0.1` 约束单次压缩的最小进展。

其余默认值包括 `hard_context_reset_max_retries=5` 与 `hard_context_reset_context_scaling=0.8`。这些是默认值，不是普适推荐值；改变其中任何一个，都会同时改变触发频率与边界吸附的成功率。

## §4 只读投影与摘要事件的代价边界

把三条路线放在一起，取舍就很清楚。原地改写缓存省掉了对象复制，但破坏缓存一致性；每次从事件全量重建不会产生共享对象，却放弃缓存带来的收益；返回新视图加压缩事件则把一致性放在性能之前，用一次显式替换换来可回放的删除记录。目标方案不是风格选择，而是把不可逆的删除变成日志里可追溯的事件。

| 对比维度 | 原地改写缓存 View | 每次全量重建 View | 返回新 View 或 Condensation 事件 |
| --- | --- | --- | --- |
| 缓存一致性 | 旧引用被一并改写，缓存与日志分叉 | 无共享对象，但投影成本每次重付 | 旧对象不可变，新对象显式替换 |
| 摘要存储 | 摘要混入原始事件流，难以区分来源 | 摘要不落盘，回放需重算 | 摘要由 `Condensation` 按需派生 |
| 删除边界 | 位置切分容易劈开工具环 | 全量重算仍可能劈开工具环 | `find_next` 吸附到交集索引 |
| 回退能力 | 无事件记录，无法判断删了什么 | 无删除记录，只能整体重来 | `forgotten_event_ids` 可审计、可回放 |

> **表 1**：三条路线在缓存一致性、摘要来源、删除边界与回退能力上的取舍，目标方案用事件记录换取了可回放性。

目标方案真正落地时，代价集中在四个方向。

- **固定点重算的算力开销**：`View.manipulation_indices` 每次都要遍历 `ALL_PROPERTIES` 求交，`enforce_properties` 还可能在删除后重启整轮遍历；视图越长、Property 越多，不动点循环的往返次数越难预估。这套设计没有描述缓存失效标记，边界结果不能跨轮次无条件复用。
- **删除粒度被原子环放大**：工具环是原子单元，为了删掉环内少量事件，必须把整个环交给摘要；一个长工具环可能包含大量仍然有用的观测。原子性守住了协议合法性，却直接降低了单次压缩能腾出的空间，压缩频率因此可能上升。
- **日志不再自含**：主日志只存 `Condensation`，摘要要靠 `summary_event` 派生；离线回放、审计工具或第三方消费者如果只读原始事件，就会得到与在线视图不同的序列。采用这套模型，必须把 `summary_event` 的派生规则和 `apply` 的先删后插顺序写进所有读取路径。
- **回退路径不腾空间**：`NoCondensationAvailableException` 让 Agent 用未压缩视图继续，避免了一次损坏的压缩，但它没有腾出任何空间；如果下一步仍然超限，问题只会以另一种形式返回。它是一条正确的降级路径，不是容量问题的解决方案。

`minimum_progress` 与 `find_next` 的耦合最容易被忽略。`minimum_progress=0.1` 要求单次压缩至少淘汰视图一成事件，而 `find_next` 只向后吸附，实际遗忘区往往小于目标；当吸附把可删区间压到一成以下，压缩就被进度门禁拒绝，上层控制流可以转入硬重置路径。

这条硬重置路径由 `hard_context_reset_max_retries=5` 给出重试预算，`hard_context_reset_context_scaling=0.8` 给出每次重置的缩放比例，直到腾出足够空间或预算耗尽。调高 `minimum_progress` 会更早触发硬重置，调低它则允许更碎的压缩，但换来更频繁的摘要与吸附开销。

## 总结与重点回溯

本文的核心判断可以压成一句话：上下文压缩的安全性来自事件身份与所有权，而不是摘要文本的质量。只读返回契约保证缓存不被偷改，工具环原子性保证删除不会劈开 thinking 序列，三路最小值与 `find_next` 保证“想删的区间”确实落在“能删的位置”上。

这三层约束都不便宜：交集要反复求，原子环会放大删除粒度，动态摘要要求所有消费者理解派生规则，回退路径也没有腾出任何空间。它们适合那些把事件日志当事实源、且愿意为可回放性付出计算与实现复杂度的长程 Agent；如果系统只是一次性问答，或者压缩后从不回放，这些约束就是不必要的负担。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据编号 |
| --- | --- | --- | --- |
| 压缩器只能返回新 `View` 或 `Condensation` 事件 | 缓存投影被多方持有；原地修改会让日志无法解释缓存差异 | §1 | 图 1、`E-01`、`E-02` |
| 摘要事件按需派生且先移除后插入 | 消费者理解 `summary_event` 规则；否则离线回放与在线视图不一致 | §1 | 图 1、`E-02` |
| 安全索引由 `ALL_PROPERTIES` 交集决定 | Property 集合完整；遗漏一个属性就会放出非法切分点 | §2 | 图 2、`E-03`、`E-04` |
| 工具环是原子删除单元 | 模型侧确实校验 `thinking_blocks` 序列；无 thinking 的普通工具环不受此约束 | §2 | 图 2、`E-04` |
| 三路目标取最小值并由 `find_next` 吸附 | 交集在阈值之后仍有索引；否则只能回退未压缩视图 | §3 | 图 3、`E-05`、`E-06` |

## 参考文献

- **[E-01]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/context/condenser/base.py:L16-103`（`CondenserBase.condense` 返回类型、只读 View 契约与 `NoCondensationAvailableException`）。
- **[E-02]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/event/condenser.py:L1-97`（`Condensation` 字段、`summary_event` 动态派生与 `apply` 的先移除后插入）。
- **[E-03]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/context/view/manipulation_indices.py:L6-38` 与 `openhands-sdk/openhands/sdk/context/view/view.py:L40-51,L90-110`（`find_next`、`View.manipulation_indices` 交集与 `enforce_properties` 不动点）。
- **[E-04]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/context/view/properties/tool_loop_atomicity.py:L14-80`（`ToolLoopAtomicityProperty`、`_tool_loops` 与整环删除）。
- **[E-05]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py:L31-43,L54-85,L282-350`（`_leading_system_prompt_index`、默认参数与 `_get_forgotten_events` 的三路最小值与边界吸附）。
- **[E-06]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/context/condenser/utils.py:L8-119`（`get_total_token_count` 计入 `tools` 与安全风险字段、`get_shortest_prefix_above_token_count` 的前缀搜索）。
