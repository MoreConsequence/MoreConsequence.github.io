---
title: "长程 Agent 上下文压缩状态机原理解析"
description: "朴素截断旧消息会劈断 tool_use 与 tool_result 配对并丢掉系统提示词，直接触发 API 400 报错。本文基于 badlogic/pi-mono 与 OpenHands/software-agent-sdk 一手源码，拆解长程 Agent 上下文压缩状态机的四大核心机制：失效重算与三路触发、安全切分点搜索、跨轮文件操作连续性，以及反微压缩震荡门禁。"
publishedAt: "2026-12-06"
tags: ["Coding Agent", "上下文压缩", "状态机", "Pi", "OpenHands"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 长程 Agent 上下文压缩状态机原理解析

**TL;DR：** 长程 Agent 的上下文压缩不是“省 Token 的摘要文本”，而是**在有损摘要之上守住协议不变量的状态机**。朴素滑窗若把 `tool_use` 切掉而留下孤儿 `tool_result`，或裁掉 `SystemPrompt`，会直接触发 API `400` 报错。对照 `pi-mono` 与 `OpenHands` 源码可以看到，前者靠投影失效重算、Turn 分裂与文件轨迹累积守住局部连贯，后者靠全量工具计数、二分前缀搜索与 `10%` 进展门禁抵御微压缩空转。

## 前言

让一个 Coding Agent 连续排查复杂故障半小时，对话历史很快就会撞上模型的上下文窗口上限。很多初级实现会直接套用聊天机器人的“滑动窗口”做法：从头删掉最老的几条消息，再塞一段总结进去。

在单轮纯文本问答里，这种截断最多只是让模型忘掉前情；但在高频调用工具的 Agent 循环里，它会立刻引爆协议级故障——一旦截断线正好落在 `assistant` 发起的 `tool_use` 与外部返回的 `toolResult` 之间，残留的孤儿 `toolResult` 会破坏消息序列的配对契约，导致整条会话被 Provider API 直接拒收。

![图 1 · 朴素滑动窗口截断与上下文压缩状态机对比](/images/agent-context-compaction-state-machine-fig-1.svg)

> **图 1**：朴素截断只关注长度而破坏结构化配对与头部锚点，上下文压缩状态机则在有损摘要之上强制守住四条协议不变量。

> **核心命题卡**
> - **核心问题**：长程 Agent 如何在持续压缩历史对话的同时，守住 `tool_use`/`tool_result` 配对、System-first 顺序、文件操作连续性与反微压缩震荡四条不变量？
> - **核心判断**：上下文压缩不是无状态的文本摘要函数，而是由「可信 Token 计数 → 安全切分点搜索 → 连续性/进展门禁」构成的确定性状态机；`pi-mono` 与 `OpenHands` 分别代表“基于会话树投影的 Turn 级向后扫描”与“基于事件视图的二分前缀压降”两种实现范式。
> - **适用边界**：面向多轮工具调用、需长期保持上下文合法性的长程 Agent；单轮问答或无工具调用的轻量对话流无需引入切分点状态机与进展熔断。
> - **跳读索引**：协议断裂根因 → 前言（图 1）；触发阈值与计数陷阱 → §1；安全切分点搜索 → §2；连续性与反震荡防线 → §3；双路线对比与选型 → §4。

---

## §1 触发阈值与计数陷阱：为何不能轻信上一轮 `usage`

可信的 Token 计数是守住前述四条协议不变量的前置条件。压缩状态机的第一道关卡，就是回答“什么时候必须触发压缩”：触发过晚会让下一次请求直接超长失败；计数失真则会导致提前损耗语义，或在压缩后误判容量而陷入死循环。

许多实现习惯直接读取上一条 `assistant` 消息自带的 `usage.input_tokens` 来估算当前占用，但这在支持编辑历史或已发生过压缩的会话里是危险的。只要消息流中间插入过一次 `context_edit` 或 `compaction`，旧节点上记录的 `usage` 反映的就是修改前的历史投影，继续沿用会导致严重低估或高估。

![图 2 · 触发阈值与 Token 计数防线：Pi 失效重算 vs OpenHands 三路触发](/images/agent-context-compaction-state-machine-fig-2.svg)

> **图 2**：`pi-mono` 通过比对失效事件索引拒绝陈旧 `usage`，而 `OpenHands` 则把工具 Schema 与安全风险字段计入真实 Token 后再走三路触发仲裁。

### 1.1 `pi-mono` 路线：历史修改后使旧 `usage` 失效并重算

在 `badlogic/pi-mono` 的 `estimateProjectedContextTokens` 中，状态机不会无条件信任缓存的 `usageTokens`。它会沿分支条目逆向扫描最近一次 `context_edit` 或 `compaction` 事件的位置，只有当 `usageEntryIndex` 严格晚于该失效事件时才允许复用旧统计；否则直接丢弃历史 `usage`，按当前投影重新遍历系统消息与正文消息估算总 Token：

```ts
// E-01: packages/coding-agent/src/core/compaction/compaction.ts:L244-270 (trimmed)
const usageEntryIndex = usageEntryId ? branchEntries.findIndex((entry) => entry.id === usageEntryId) : -1;
let latestInvalidatingEntryIndex = -1;
for (let i = branchEntries.length - 1; i >= 0; i--) {
	const entry = branchEntries[i];
	// 1. 只要发生过上下文编辑或压缩，其之前的历史 usage 全部失效
	if (entry.type === "context_edit" || entry.type === "compaction") {
		latestInvalidatingEntryIndex = i;
		break;
	}
}
if (usageEntryIndex > latestInvalidatingEntryIndex) return estimate;

// 2. 失效路径：丢弃旧 usage，基于当前投影重算系统提示与全量消息
const currentSystem = getCurrentSystemMessage(projection.messages);
let tokens = currentSystem ? estimateTokens(currentSystem) : 0;
for (const message of projection.messages) {
	if (message.role !== "system") tokens += estimateTokens(message);
}
return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
```

完成重算后，`shouldCompact` 的判定保持单阈值极简：`contextTokens > contextWindow - settings.reserveTokens`。

不过这条回退路径也有明确代价：它在无缓存 `usage` 时会线性重扫整条投影消息，且底层的 `estimateTokens` 采用 `Math.ceil(chars / 4)` 字符启发式估算（图片按 `ESTIMATED_IMAGE_CHARS = 4800` 折算，对应 `4800 / 4 = 1200` 视觉 Token 的保守上界）。这能在脱离分词器时防住 `400` 溢出，但在代码或非 ASCII 文本占比高时容易偏早触发压缩。

此外，`pi-mono` 仅依赖单一 Token 上限而缺少事件条数（`EVENTS`）防线，遇到高频极短工具调用流时，仍可能因消息条数膨胀带来额外的投影与序列化开销。

### 1.2 `OpenHands` 路线：三路触发器与隐藏开销全量计入

与 `pi-mono` 的单阈值不同，`OpenHands/software-agent-sdk` 将触发器拆分为显式请求、Token 上限与事件数量三路并行判断（`get_condensation_reasons`），以同时应对模型上下文压力和过长事件流的序列化开销：

```python
# E-05: openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py:L154-177 (trimmed)
# 1. 外部或 Agent 主动发起的硬压缩请求
if view.unhandled_condensation_request:
    reasons.add(Reason.REQUEST)

# 2. Token 硬上限：取 condenser 配置与模型有效输入上限的更严格值
max_tokens = self._effective_max_tokens(agent_llm)
if max_tokens is not None and agent_llm is not None:
    total_tokens = get_total_token_count(view.events, agent_llm)
    if total_tokens > max_tokens:
        reasons.add(Reason.TOKENS)

# 3. 事件条数软上限（默认 max_size=240），控制单次上下文视图膨胀
if len(view) > self.max_size:
    reasons.add(Reason.EVENTS)
```

计算 `total_tokens` 时，很多框架容易漏掉正文之外的固定载荷。`OpenHands` 的 `get_total_token_count`（`utils.py:L40-50`）先通过 `events_to_messages` 将事件流转为标准消息，再明确把 `SystemPromptEvent.tools` 与 `add_security_risk_prediction=bool(tools)` 一并传给 `llm.get_token_count`。

当 Agent 挂载几十个工具时，这部分 Schema 与安全风险字段往往占据数千 Token；若不计入预算，压缩器会在真实请求发出前夕才发现窗口溢出。

而在触发仲裁上，`condensation_requirement`（`L179-207`）将 `Reason.REQUEST` 与 `Reason.TOKENS` 判为 `HARD` 级硬要求（必须立即压缩，否则下一轮必败或违背显式指令）；仅由 `Reason.EVENTS` 触发时则判为 `SOFT` 级软提示（上下文尚有余量，属于历史整理启发式）。

---

## §2 安全切分点搜索：如何守住 `tool_use` 配对与 System-first 不变量

确定需要压缩后，状态机必须找到一条合法的切分边界：边界之前的内容交给摘要模型浓缩，边界之后的内容原封不动保留给当前工作记忆。这一步的核心难点在于，合法边界在消息流里是稀疏且不均匀的。

![图 3 · 安全切分点搜索与 System-first 保护边界](/images/agent-context-compaction-state-machine-fig-3.svg)

> **图 3**：`pi-mono` 从尾向头累加 Token 并用 `isSplitTurn` 处理 Turn 内部分裂；`OpenHands` 则先锁死头部 `SystemPromptEvent`，再用二分搜索与原子索引对齐裁出中间遗忘区。

### 2.1 `pi-mono` 路线：永不在 `toolResult` 处切分与 `isSplitTurn` 语义修复

`pi-mono` 在 `isCutPointMessage` 中用白名单划定合法切分点：允许落在 `user`、`assistant`、`bashExecution`、`custom`、`branchSummary` 与 `compactionSummary` 上，遇到 `toolResult` 一律返回 `false`。按协议顺序，工具结果紧跟 `toolCall`；不从 `toolResult` 下刀，就不会切出孤儿结果。

在此基础上，`findCutPoint` 从最新条目逆向累加估算 Token，直到达到 `keepRecentTokens`。但一个完整的交互 Turn 可能包含几十轮工具调用，如果刚好切在某条中间的 `assistant` 消息上，前半个 Turn 就会被摘要吃掉：

```ts
// E-02: packages/coding-agent/src/core/compaction/compaction.ts:L394-428 (trimmed)
function findValidCutPoints(entries: SessionEntry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.type === "compaction") continue;
		// 1. 仅收录安全角色索引；toolResult 返回 false，彻底杜绝孤儿工具结果
		if (sessionEntryToContextMessages(entry).some(isCutPointMessage)) {
			cutPoints.push(i);
		}
	}
	return cutPoints;
}

export interface CutPointResult {
	firstKeptEntryIndex: number; // 2. 尾窗保留起点
	turnStartIndex: number;      // 3. 若发生 Turn 内分裂，记录该 Turn 起始 user 消息索引
	isSplitTurn: boolean;        // 4. 标记是否切在了 Turn 中段，供摘要器单独补全前半段语义
}
```

通过 `isSplitTurn` 与 `turnStartIndex`，`pi-mono` 既不必为了保完整 Turn 而被迫放弃压缩超长单轮对话，又能让摘要生成器明确知道“当前保留尾窗是从某个 Turn 的半截开始的”，从而把该 Turn 前半段的用户原始意图与上下文一并压进摘要。

### 2.2 `OpenHands` 路线：头部 `SystemPromptEvent` 锁定与二分前缀搜索

`OpenHands` 面对的是事件流（`View`），需同时守住两条头部约束：所有主流 LLM API 都要求 `SystemPromptEvent` 位于首条 `user` 消息之前，且开头的任务指令需要常驻。

为此，`LLMSummarizingCondenser` 默认设 `keep_first=2`，并用 `_leading_system_prompt_index` 定位系统提示词，将保护前缀钳制在 `max(keep_first, system_idx + 1)`——即便配置了 `keep_first=0`，系统提示词也绝不会被遗忘。

```python
# E-04 / E-06: openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py:L311-356 (trimmed)
if Reason.TOKENS in reasons:
    total_tokens = get_total_token_count(view.events, agent_llm)
    # 1. 目标是把总 Token 压到有效上限的一半以下，拉长下次压缩间隔
    tokens_to_reduce = total_tokens - (max_tokens // 2)
    suffix_events_to_keep.add(
        get_suffix_length_for_token_reduction(
            events=view.events[self.keep_first :],
            llm=agent_llm,
            token_reduction=tokens_to_reduce,
            base_events=view.events[: self.keep_first],
        )
    )

# 2. 多路触发条件取最严格值（保留最少尾事件），并钳制头部保护边界
events_from_tail = min(suffix_events_to_keep)
protected_prefix = self.keep_first
system_idx = _leading_system_prompt_index(view.events)
if system_idx is not None:
    protected_prefix = max(protected_prefix, system_idx + 1)

# 3. 起点与终点均对齐到原子操作边界，summary_offset 即摘要在视图中的插入偏移量
forgetting_start = view.manipulation_indices.find_next(protected_prefix)
forgetting_end = view.manipulation_indices.find_next(len(view) - events_from_tail)
return view[forgetting_start:forgetting_end], forgetting_start
```

之所以采用“二分查找 + 半窗目标（`max_tokens // 2`）”而非像 `pi-mono` 那样线性扫尾，是因为 `OpenHands` 的计数函数会序列化整套工具 Schema，单次分词开销较高，二分查找能把分词调用从线性降到对数级；而每次直接压降半窗虽然会多浓缩一部分中间记忆，却能显著拉长两次独立摘要 LLM 调用之间的间隔。

最后，起止下标都通过 `manipulation_indices` 对齐到原子操作边界，确保连续工具调用与结果成对淘汰，并把新摘要插入 `summary_offset`（即 `forgetting_start`）位置。若嵌套或连续工具循环跨度过大，两端对齐后可能使可淘汰区间退化为空。

---

## §3 摘要连续性与反微压缩震荡防线

即便切分点完全合法，长程任务在连续触发三次、五次压缩之后，仍然会撞上两类退化故障：**记忆漂移**（Agent 忘了二十分钟前已经读过或改过哪些文件，开始反复重读同一批源码）与**微压缩震荡**（每次只挤出两三个事件，刚恢复运行两步又撞上限，反复花钱调摘要模型却没有推进任务）。

![图 4 · 跨轮次摘要连续性与反微压缩震荡门禁](/images/agent-context-compaction-state-machine-fig-4.svg)

> **图 4**：`pi-mono` 通过 `CompactionEntry.details` 跨轮累积文件读写清单，`OpenHands` 则用 `minimum_progress=0.1` 熔断低收益微压缩死循环。

### 3.1 `pi-mono` 路线：跨 Compaction 持续累积 `FileOperations`

在 `pi-mono` 中，摘要不仅是一段自然语言，还附带结构化的 `CompactionDetails`（`readFiles` 与 `modifiedFiles`）。每次压缩时，`extractFileOperations`（`compaction.ts:L60-88`）会先继承上一次 `CompactionEntry`（排除 `fromHook` 条目）的文件集合，再扫描本轮待压缩消息中的工具调用增量合并。

这套单调递增状态能避免 Agent 在三轮压缩后忘记早期读过或改过的文件，但也引入了新的复杂度债务：由于集合只增不减，超长会话中已删除或重命名的陈旧路径会长期滞留并撑大元数据；此外，§2.1 的 `isSplitTurn` 在切中 Turn 时还需额外执行一次前缀摘要，既增加摘要 Token 消耗，也可能稀释原 Turn 的完整意图。

### 3.2 `OpenHands` 路线：`minimum_progress=0.1` 反微压缩熔断

当单次工具循环极其庞大、几乎占满整个上下文视图时，受原子边界对齐与 `keep_first` 保护的双重挤压，`_get_forgotten_events` 算出来的可淘汰区间可能只剩寥寥几个事件甚至为空。如果放任状态机照常调用摘要 LLM，系统就会陷入“高频空转调摘要、Token 却丝毫未减”的微压缩死循环。

`OpenHands` 在 `get_condensation` 中设置了一道硬性进展门禁：默认要求 `minimum_progress = 0.1`，即单次压缩必须至少淘汰当前视图 `10%` 的事件：

```python
# E-04: openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py:L72-76,L427-443 (trimmed)
minimum_progress: float = Field(default=0.1, gt=0.0, lt=1.0)

def get_condensation(self, view: View, agent_llm: LLM | None = None) -> Condensation:
    forgotten_events, summary_offset = self._get_forgotten_events(view, agent_llm=agent_llm)

    if not forgotten_events:
        # 1. 可淘汰范围为空（如单个工具循环撑满窗口），直接拒绝压缩
        raise NoCondensationAvailableException("Cannot condense 0 events...")

    # 2. 淘汰比例低于 10% 时熔断抛出异常，防止低收益微压缩空转
    if len(forgotten_events) < len(view) * self.minimum_progress:
        raise NoCondensationAvailableException(
            "Cannot apply condensation: events forgotten below minimum progress threshold."
        )

    return self._generate_condensation(forgotten_events=forgotten_events, summary_offset=summary_offset)
```

当常规增量压缩被 `NoCondensationAvailableException` 熔断（或独立摘要 LLM 调用本身报错）时，上层控制流可以感知“增量淘汰已无法腾出空间”，进而切换至 `hard_context_reset`（`L359-409`）。但这种兜底机制代价极高：它会保留首条 `SystemPromptEvent` 后重置其余全部工作记忆；若一次性摘要仍超长，还会最多重试 `5` 次，每次按 `0.8` 比例截断超长事件字符串，造成严重的工作上下文失真。

---

## §4 双路线机制对比矩阵与选型边界

把计数校验、触发策略、切分点搜索与长程防线放在同一张矩阵里，两条路线的工程取舍边界十分清晰：

| 机制维度 | `pi-mono` 路线（会话树投影 + Turn 边界） | `OpenHands` 路线（事件视图 + 二分前缀） | 核心取舍与适用边界 |
| --- | --- | --- | --- |
| **Token 计数校验** | 仅当 `usageEntryIndex` 晚于最近 `context_edit`/`compaction` 时复用，否则全量重算 | `get_total_token_count` 每次把 `SystemPromptEvent.tools` 与 `security_risk_prediction` 一并计入 | `pi-mono` 节省重复分词开销；`OpenHands` 防工具 Schema 漏算更彻底 |
| **触发仲裁方式** | 单阈值：`contextTokens > contextWindow - reserveTokens` | 三路并行：`REQUEST` / `TOKENS`（取更严上限）/ `EVENTS`（默认 240），区分 HARD 与 SOFT | 多路触发适合需兼顾事件序列化膨胀的重型 SDK |
| **切分点搜索** | 逆向累加至 `keepRecentTokens`，白名单排除 `toolResult`；切在 Turn 中段时标 `isSplitTurn` | 锁定 `max(keep_first, system_idx + 1)`，二分查找压至半窗以下，再对齐 `manipulation_indices` | `pi-mono` 允许拆开超长单 Turn；`OpenHands` 强制压降半窗以拉长压缩间隔 |
| **跨轮状态防线** | `extractFileOperations` 跨 `CompactionEntry` 持续累积 `readFiles` / `modifiedFiles` | `minimum_progress=0.1` 拦截 `<10%` 微压缩空转，必要时退避至 `hard_context_reset` | 长程改码优先补文件轨迹记忆；高并发工具流必须设最小淘汰进度门禁 |

> **表 1**：`pi-mono` 与 `OpenHands` 在上下文压缩状态机四大核心环节上的机制分歧与工程取舍矩阵。

在落地自己的 Agent 运行时时，两条路线并非互斥，可以按三条边界直接组装：

1. **允许编辑或分支回溯的会话树架构**：必须效仿 `pi-mono` 建立“失效事件索引校验”，绝不能把编辑前的 `usage` 当作当前窗口占用。
2. **工具数量庞大（如挂载数十个 MCP 工具）的运行时**：必须效仿 `OpenHands` 将工具定义与安全风险预测字段计入总 Token，否则会在阈值临界点频发 400 超长报错。
3. **长耗时自主编程任务**：同时吸收两家的长程防线——用结构化 `FileOperations` 防止压缩后失忆重读，用 `minimum_progress` 门禁防止单次巨型工具循环引发微压缩震荡。但需注意，若把 `pi-mono` 的 `isSplitTurn` 与 `OpenHands` 的原子事件边界混用，Turn 起点可能与原子块发生重叠：若 `turnStartIndex` 落在原子块内部，应吸附对齐到该原子块起点再触发摘要，且提示词需显式区分“被截断的当前意图”与“已完结的工具配对”。

---

## 总结与重点回溯

**核心设计法则：长程 Agent 的上下文压缩不是“把旧文本变短”，而是在有损摘要的每一步迁移中，用确定性状态机守住协议配对、头部锚点、记忆连续性与最小进展四条硬不变量。**

只要对照下表核对这四道防线，就能在任何 Agent 框架里快速定位上下文压缩的实现漏洞与退化风险：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 编辑或压缩后的会话必须使历史 `usage` 失效并重算 | 仅在只追加不编辑的纯线性流中可复用旧 `usage`；分支/编辑流必踩低估坑 | §1.1 | 图 2、`E-01`（`compaction.ts`） |
| 窗口计数必须包含 `tools` Schema 与风险预测字段 | 挂载大量 MCP 工具时决定性生效；漏算会导致实际请求在触发阈值前超长 | §1.2 | 图 2、`E-05`、`E-06`（`utils.py`） |
| 切分点白名单排除 `toolResult`，支持 `isSplitTurn` 语义补全 | 防止孤儿工具结果触发 API 400；超长单 Turn 下需靠 `turnStartIndex` 保留意图 | §2.1 | 图 1、图 3、`E-02`（`compaction.ts`） |
| 头部锁定 `SystemPromptEvent` + 二分后缀压降 + 原子索引对齐 | 守住 System-first 协议顺序；单次压降半窗可拉长压缩周期 | §2.2 | 图 3、`E-04`、`E-06`（`llm_summarizing_condenser.py`） |
| 跨轮累积 `readFiles`/`modifiedFiles` 与 `minimum_progress=0.1` 熔断 | 分别解决压缩后重复读盘失忆与 `<10%` 淘汰导致的微压缩空转死循环 | §3.1、§3.2 | 图 4、`E-03`、`E-04` |

---

## 参考文献

- **[E-01]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/compaction/compaction.ts:L226-320`（`estimateProjectedContextTokens` 失效重算、`shouldCompact` 阈值判定与 `ESTIMATED_IMAGE_CHARS = 4800` / `estimateTokens`）。
- **[E-02]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/compaction/compaction.ts:L351-500`（`isCutPointMessage`、`findValidCutPoints`、`CutPointResult` 与 `findCutPoint`）。
- **[E-03]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/compaction/compaction.ts:L51-88`（`CompactionDetails` 与 `extractFileOperations` 跨轮文件轨迹累积）。
- **[E-04]** `OpenHands/software-agent-sdk` @ `843a98c`, `openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py:L31-43,L67-87,L282-443`（`_leading_system_prompt_index`、`keep_first=2`、`_get_forgotten_events`、`minimum_progress=0.1`、`hard_context_reset` 与 `NoCondensationAvailableException`）。
- **[E-05]** `OpenHands/software-agent-sdk` @ `843a98c`, `openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py:L120-185`（`_effective_max_tokens` 与 `get_condensation_reasons` 三路触发器）。
- **[E-06]** `OpenHands/software-agent-sdk` @ `843a98c`, `openhands-sdk/openhands/sdk/context/condenser/utils.py:L8-173`（`get_total_token_count` 含 `tools`/`add_security_risk_prediction`、`get_shortest_prefix_above_token_count` 二分查找与 `get_suffix_length_for_token_reduction`）。
