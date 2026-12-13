---
title: "Agent Prompt Cache 前缀稳定性与保活经济学"
description: "长对话 Coding Agent 的 80% 以上推理成本压在前缀缓存上。本文以 badlogic/pi-mono 的真实源码为样本，拆解 Prompt Cache 工程的两条底线：通过有序分段与工具裁剪守住前缀字节级确定性（避开非自适应思考模型的 budget_tokens 重放反噬），以及用期望收益状态机与 1024 Token 噪底过滤控制保活支出与诊断归因。"
publishedAt: "2026-12-06"
tags: ["Coding Agent", "Prompt Cache", "状态机", "成本控制", "系统架构"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent Prompt Cache 前缀稳定性与保活经济学

**TL;DR：** 长对话 Agent 的 80%+ 输入成本压在 Prompt Cache 上，但缓存工程的关键不是多加 `cache_control` 断点，而是**守住前缀字节级确定性，并用期望收益状态机决定何时保活**。对照 `badlogic/pi-mono` 源码：前缀靠 `hiddenTools` 与有序 `sections` 锁死；盲目 `maxTokens = 1` 重放会在非自适应思考模型上改写 `budget_tokens` 导致缓存归零；稳健保活则依赖 90% TTL、`$0.05` 净收益门禁与 `1024` Token 噪底过滤。

## 前言

把一个 Coding Agent 放进长程重构任务里，单次请求的上下文动辄达到数万乃至十余万 Token。只要前缀缓存命中，重复读取费用就能降至原价的十分之一左右；一旦前缀哈希失效，下一轮请求就会立刻按全价或缓存写入溢价重新计费。

工程实践中最容易踩的坑，是把缓存优化简化为“在系统提示词末尾挂一个 `cache_control` 断点，再配一个定时心跳”。现实恰恰相反：动态注入的工具声明会悄悄击穿前缀，粗暴的 `max_tokens = 1` 保活重放会在思考模型上改写缓存 Key，而缺乏收益评估的空闲保活会把省下来的钱全部烧在无人续聊的空转刷新上。

> **核心命题卡**
> - **核心问题**：长对话 Agent 如何在不引入隐式前缀漂移与无上限空闲刷新账单的前提下，维持高命中率的 Prompt Cache 生命周期并准确诊断失效原因？
> - **核心判断**：Prompt Cache 工程由两条独立边界共同决定——前端构造层以字节级与参数级确定性（含 `thinking.budget_tokens` 一致性）锁死缓存 Key；后台保活与观测层以期望收益状态机（`P(cont) * missCost - warmCost >= $0.05`）和 `1024` Token 噪底过滤控制成本与归因。
> - **适用边界**：面向支持前缀缓存且具备显式 `cacheRead` / `cacheWrite` 或只读缓存计费的 LLM Provider（如 Anthropic、OpenAI）；不支持上下文缓存的无状态单轮调用无需引入保活状态机。
> - **跳读索引**：前缀确定性与重放反噬 → §1；期望收益保活状态机 → §2；失效诊断与噪底过滤 → §3；策略边界对比 → §4；总结与重点回溯 → §末

---

## §1 前缀字节级确定性与 `max_tokens = 1` 重放反噬

Prompt Cache 的底层物理约束是**前缀精确匹配**。只要系统提示词、工具声明或前序推理参数中出现哪怕一个字节的漂移，上游 KV Cache 就会从分歧点起全量失效。

![图 1 · Prompt Cache 前缀稳定性布局与思考预算反噬链路](/images/agent-prompt-cache-prefix-stability-fig-1.svg)

> **图 1**：前缀稳定性不仅取决于文本内容本身，还受工具裁剪路径与隐式派生参数（如非自适应思考模型的 `budget_tokens`）共同约束。

### 1.1 用 `hiddenTools` 与有序 `sections` 锁死前缀构造

很多 Agent 框架习惯把全部可用工具一股脑塞进请求体，再靠动态条件开关部分工具说明。这种做法每切换一次子任务就会改动工具数组序列化结果，直接废掉整条历史前缀的缓存。

在 `badlogic/pi-mono` 的 `system-prompt.ts`（`E-05`）中，`BuildSystemPromptOptions` 通过两项机制把前缀变化收敛到最小集合：

- **`hiddenTools` 同步剥离**：被 `prepareLoadout` 隐藏的工具声明不会出现在请求列表中，系统提示词中的工具清单与规则也同步剔除它们，确保「工具 Schema」与「文本规则」两段前缀严格一致。
- **规范化有序分段 `sections`**：`SystemPromptSections` 将系统提示词拆为 `preamble`（无标签前导文本）与若干按名索引的 XML 标签段（须匹配 `/^[a-z][a-z0-9_-]*$/`），并按固定键序序列化。即使扩展只更新其中某一段，其前序槽位仍保持字节级不变，避免对象键序抖动触发全量缓存失效。

```ts
// packages/coding-agent/src/core/system-prompt.ts:L16-31,L56-58 (E-05)
export interface BuildSystemPromptOptions {
	/**
	 * Selected tools whose declarations requests leave out (`prepareLoadout` hidden declarations).
	 * 1. 仅通过其他工具间接可达的隐藏工具，连同列表与规则一并剥离，避免工具声明抖动破坏前缀
	 */
	hiddenTools?: string[];
	/** Additional XML-wrapped prompt sections keyed by tag name. */
	sections?: Record<string, string>;
	// ...
}
// 2. 强制 XML 标签命名规范，保证 SystemPromptSections 序列化结构稳定
const SYSTEM_PROMPT_SECTION_NAME = /^[a-z][a-z0-9_-]*$/;
```

### 1.2 为什么 `max_tokens = 1` 保活重放会在思考模型上自毁缓存？

为了在 5 分钟默认 TTL（`E-06`）到期前续期缓存，直觉方案是原样重放最近一次请求，并把 `max_tokens` 设为 `1` 以将输出成本压到最低。然而在 Anthropic 非自适应思考模型（budget-based thinking）上，这个直觉会触发严重反噬。

Anthropic 文档（`E-06`）明确指出，`thinking.budget_tokens` 的变化会使缓存前缀失效。而 `cache-warmer.ts`（`E-02`）的 `isReplayable` 揭示了更隐蔽的联动：当模型未开启自适应思考（`forceAdaptiveThinking !== true`）时，底层会**按 `max_tokens` 动态推导 `budget_tokens`**。

```ts
// packages/coding-agent/src/core/cache-warmer.ts:L48-58 (E-02)
/**
 * Whether replaying the request with a one-token output cap leaves its cache
 * entry untouched. Anthropic's budget-based thinking (Claude models without
 * adaptive thinking) derives `budget_tokens` from `max_tokens`; the replay
 * would get a different budget, which Anthropic keys the message cache on,
 * and the model could still think for thousands of tokens.
 */
export function isReplayable(model: Model<Api>, options: SimpleStreamOptions | undefined): boolean {
	// 1. 仅当开启 reasoning 且为 anthropic-messages 协议时存在预算派生风险
	if (!options?.reasoning || model.api !== "anthropic-messages") return true;
	// 2. 必须确认模型强制使用自适应思考，否则 maxTokens=1 会改写缓存 Key 并触发无效思考消耗
	return (model as Model<"anthropic-messages">).compat?.forceAdaptiveThinking === true;
}
```

一旦把 `maxTokens = 1` 发给非自适应思考模型，虽然压低了可见输出上限，但上游不仅会据此算出一个全新的 `budget_tokens` 并直接改写缓存 Key（导致 `cacheRead` 归零、触发全额写入），还可能因触发非预期的内部思考预算而让模型在后台白白消耗数千个思考 Token。因此 `isReplayable` 必须作为保活启动前的第一道硬门禁。

---

## §2 主动保活的期望收益状态机

即便请求满足可重放条件，无休止的定时心跳依然会把 Agent 拖入账单黑洞。`cache-warmer.ts`（`E-01`、`E-03`）给出的解法，是把保活设计成**受双重时间地平线与期望净收益门禁约束的状态机**。

![图 2 · CacheWarmer 期望收益状态机与时间窗门禁](/images/agent-prompt-cache-prefix-stability-fig-2.svg)

> **图 2**：`CacheWarmer` 的每次刷新都必须依次穿过上下文一致性校验、半余量截止门禁与 `$0.05` 期望净收益计算，且成功后绝不延后全局安全地平线。

### 2.1 90% TTL 调度、半余量截止线与不可延后的地平线

保活定时器面临一个极易被忽视的时序边界：Node.js 事件循环阻塞或系统休眠可能导致 `setTimeout` 延迟触发。如果定时器在 TTL 已经过期后才发出请求，这笔本想省钱的保活调用就会变成一次**全价 `cacheWrite`**。

`cache-warmer.ts`（`E-01`）用三道时间边界堵死了这个漏洞：

1. **90% TTL 留白调度**：`getCacheWarmingDelayMs(ttlMs)` 取 `min(ttlMs * 0.9, ttlMs - 10_000)`，当 `ttlMs <= 10_000` 时直接放弃保活，保证刷新前至少留出 10 秒余量。以 5 分钟默认 TTL（`300s`）为例，90% 处为 `270s`，`TTL - 10s` 为 `290s`，取 `min(270s, 290s) = 270s` 触发刷新（留出 `30s` 余量）。
2. **半余量截止门禁（`refreshDeadlineAt`）**：调度时同步计算 `nextWarmAt + Math.floor((ttlMs - delayMs) / 2)`；若回调唤醒时已越过该截止线，直接停机放弃本次刷新。沿用上述 `300s` TTL 例子，`refreshDeadlineAt` 落在 `270s + 15s = 285s` 处，相当于把剩余 `30s` 窗口的一半（`15s`）留作安全缓冲，专门吸收 Node.js 事件循环阻塞抖动与上游网络 RTT，防止保活包跨过 TTL 边界后退化为全价写入。
3. **固定安全地平线**：`streaming` 阶段最长保活 `MAX_WARMING_AGE_MS`（60 分钟），一旦 Agent 进入 `idle` 空闲态则收紧至 `MAX_IDLE_WARMING_AGE_MS`（30 分钟）。每次保活成功只调度下一轮定时器，绝不重置 `startedAt`。

```ts
// packages/coding-agent/src/core/cache-warmer.ts:L15-32 (E-01)
/** Streaming warming never continues past this long after the real request that started it. */
const MAX_WARMING_AGE_MS = 60 * 60_000;
/** Idle warming uses a shorter horizon because continuation estimates become less reliable with age. */
const MAX_IDLE_WARMING_AGE_MS = 30 * 60_000;
/** A refresh is sent only when it is expected to save at least this many dollars. */
const CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05;
/**
 * Chance that a real request arrives before the cache entry expires while the
 * agent sits idle. Measured from our own usage; per-session estimates were not
 * better than this constant.
 */
const IDLE_CONTINUATION_PROBABILITY = 0.15;

/** Refresh at 90% of the TTL while preserving at least ten seconds of margin. */
export function getCacheWarmingDelayMs(ttlMs: number): number | undefined {
	if (ttlMs <= 10_000) return undefined;
	return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}
```

### 2.2 期望收益模型与空闲保活的净亏风险

有了安全时间窗后，状态机在每次真正发包前还会执行一次经济学评估 `evaluate()`（`E-03`）。它计算的是**单次保活的期望净节省额**：

$$\text{expectedSavings} = P(\text{continuation}) \times \text{missCost} - \text{warmCost}$$

其中 `warmCost` 是一次全前缀 `cacheRead` 加上 1 个输出 Token 的价格；`missCost` 则是下一次真实请求若失去缓存所需多付的差价（`cacheWrite` 或 `input` 价格减去 `cacheRead` 价格）。只有当 `expectedSavings >= $0.05` 时，`CacheWarmingDecision.action` 才返回 `"warm"`。

```ts
// packages/coding-agent/src/core/cache-warmer.ts:L378-400 (E-03)
private evaluate(run: ActiveRun): CacheWarmingDecision {
	const model = run.model;
	const promptTokens = lastPromptTokens(this.sessionManager.getBranch());
	const cacheHitCost = price(model, { cacheRead: promptTokens });
	const cacheMissCost = price(
		model,
		model.cost.cacheWrite > 0 ? { cacheWrite: promptTokens } : { input: promptTokens },
	);
	// 1. 保活成本 = 全前缀 cacheRead + 1 个输出 Token
	const warmCost = price(model, { cacheRead: promptTokens, output: 1 });
	const missCost = Math.max(0, cacheMissCost - cacheHitCost);
	// 2. streaming 态必然继续 (1.0)；idle 态仅按实测常数 0.15 折算
	const continuationProbability = run.phase === "idle" ? IDLE_CONTINUATION_PROBABILITY : 1;
	const economicsAvailable = promptTokens > 0 && (cacheHitCost > 0 || cacheMissCost > 0);
	const expectedSavings = continuationProbability * missCost - warmCost;
	return {
		phase: run.phase,
		warmCost,
		missCost,
		continuationProbability,
		expectedSavings,
		economicsAvailable,
		// 3. 期望净收益低于 $0.05 阈值时立即停机
		action: expectedSavings >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS ? "warm" : "stop",
	};
}
```

这里必须交代一条诚实的成本现实：当 Agent 处于 `idle` 状态时，`IDLE_CONTINUATION_PROBABILITY = 0.15` 意味着**有 85% 的概率不会有下一次真实请求**。在这 85% 的样本里，每一次保活刷新都是纯粹的净支出。

状态机之所以仍然允许在特定条件下保活，是因为只有当上下文足够大、使 `0.15 * missCost - warmCost >= $0.05` 时，少数命中（15%）省下的巨额重写入成本才足以覆盖多数空转（85%）的读取开销；而一旦上下文不够大或超过 30 分钟空闲上限，状态机便果断停机止损。

每次真正发包前，状态机还会派发 `cache_warming_decision` 事件（`E-03`），允许外部扩展按业务语义覆写 `"warm"` 或 `"stop"` 动作；若当前 Prompt 长度或模型定价未知（`economicsAvailable === false`），默认估算收益为 0 并保守停机。

同时，这套期望收益模型也有两项明确的失效边界：其一，`0.15` 是基于历史用量测得的经验常数（`E-01` 实测按会话动态估计并不优于固定常数，故以可预测性优先），在长思考或高频交互等不同工作负载下仍可能失真；其二，若上游推理集群因全局内存或 LRU 压力在本地 TTL 到期前提前驱逐 KV Cache，基于本地计时器的保活仍会失效并触发全价重写。

---

## §3 缓存失效诊断与噪底过滤

当线上突然出现费用飙升时，开发者需要回答两个诊断问题：这笔钱到底是不是 Prompt Cache 失效造成的？如果是，失效原因究竟是空闲超时、模型切换，还是根本不支持缓存？`cache-stats.ts`（`E-04`）通过两道过滤机制把脏数据洗成了可归因信号。

![图 3 · 缓存失效诊断漏斗：reportedCache 粘性判别与 1024 Token 噪底过滤](/images/agent-prompt-cache-prefix-stability-fig-3.svg)

> **图 3**：`detectMiss` 先用 `reportedCache` 粘性标记剔除无缓存 Provider 的零值干扰，再用 `1024` Token 噪底过滤块对齐偏移，只上报真实的大块前缀失效。

### 3.1 `reportedCache` 粘性标记：区分「只读缓存未命中」与「不支持缓存」

不同 Provider 的 Usage 上报语义存在本质差异：Anthropic 会同时返回 `cacheRead` 与 `cacheWrite`，而 OpenAI 风格的自动缓存只上报 `cacheRead`、不单独上报 `cacheWrite`。如果某轮请求的 `cacheRead + cacheWrite === 0`，直接判为“缓存失效”会把大量本就不支持缓存的 Provider 误报成事故。

`cache-stats.ts` 在 `PreviousRequest` 中引入了粘性布尔标记 `reportedCache`：只要当前扫描片段曾上报过 `cacheRead + cacheWrite > 0`（或出现过 `cache_warm` 记录），该标记即永久锁定为 `true`。此后若再遇到 `cacheRead + cacheWrite === 0`，就能断定是**支持缓存的 Provider 发生了 Total Miss**；反之则静默跳过。

同时，`scan` 在遇到 `compaction` 或 `branch_summary` 事件时会重置 `prev = undefined`——因为上下文压缩或分支摘要本就是合法的新前缀生成，不应计入浪费；但**切换模型（`modelChanged`）不予豁免**，仍会完整计入 `missedTokens` 与 `missedCost`。

### 3.2 为什么 `<= 1024` Token 的未命中只是噪底？

即便前缀完全稳定，单轮对话中仍常出现几百个 Token 未命中缓存的情况。这通常源于两类正常物理现象：上游 KV Cache 引擎按固定块大小（Chunk/Block）对齐缓存边界，末尾未凑满一个块的 Token 每次都会重新计算；或者 `cache_control` 断点本身处于工具/消息拼接边界。

为此，`detectMiss` 设定了 `NOISE_FLOOR_TOKENS = 1024`（`E-04`），只有当 `min(prev.promptTokens, promptTokens) - usage.cacheRead > 1024` 时才记为一次有效失效，并结合 `CACHE_TTL_MS = 5 * 60 * 1000`（5 分钟）判断 `idleMs` 是否已跨越默认 TTL 阈值：

```ts
// packages/coding-agent/src/core/cache-stats.ts:L11,L56-90 (E-04)
const NOISE_FLOOR_TOKENS = 1024;

function detectMiss(
	prev: PreviousRequest | undefined,
	message: AssistantMessage,
	models: ModelPriceSource,
): CacheMiss | undefined {
	const usage = message.usage;
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	// 1. 若此前从未上报过缓存活动且本轮也为 0，说明 Provider 不支持缓存，直接忽略
	if (!prev || promptTokens <= 0 || (usage.cacheRead + usage.cacheWrite === 0 && !prev.reportedCache)) {
		return undefined;
	}

	// 2. 低于 1024 Token 的差值属于块对齐粒度噪声，不计入失效统计
	const missedTokens = Math.min(prev.promptTokens, promptTokens) - usage.cacheRead;
	if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined;

	// 3. 按本轮实际付费单价（含 cacheWrite 溢价）减去 cacheRead 单价，核算净浪费金额
	const paidTokens = usage.input + usage.cacheWrite;
	const paidPerToken = paidTokens > 0 ? (usage.cost.input + usage.cost.cacheWrite) / paidTokens : 0;
	const readPerToken =
		usage.cacheRead > 0
			? usage.cost.cacheRead / usage.cacheRead
			: (models.getModel(message.provider, message.model)?.cost.cacheRead ?? 0) / 1_000_000;

	return {
		missedTokens,
		missedCost: missedTokens * Math.max(0, paidPerToken - readPerToken),
		idleMs: Math.max(0, message.timestamp - prev.timestamp),
		modelChanged: `${message.provider}/${message.model}` !== prev.modelKey,
	};
}
```

---

## §4 保活策略对比矩阵与工程边界

把朴素心跳、仅流式保活与完整期望收益状态机放在同一组工程约束下对比，三者的成本与失效边界一目了然：

| 机制维度 | 朴素定时心跳（固定间隔重放） | 仅流式保活（`streaming` 模式） | 期望收益状态机（`streaming` + `idle` 门禁） |
| --- | --- | --- | --- |
| **思考模型兼容性** | 盲发 `maxTokens=1` 会改写 `budget_tokens` 导致缓存归零 | 经 `isReplayable` 校验，拦截非自适应思考模型 | 经 `isReplayable` 校验，拦截非自适应思考模型 |
| **触发与截止时序** | 固定周期易在事件循环阻塞后迟发，变成全价写入 | 90% TTL（留 ≥10s）+ 半余量 `refreshDeadlineAt` | 90% TTL（留 ≥10s）+ 半余量 `refreshDeadlineAt` |
| **续期概率与收益门禁** | 无收益门槛，小上下文或长空闲期必然净亏 | 仅在工具/生成活跃期续期（`P = 1.0`），结算即停 | `idle` 态按 `P = 0.15` 折算，要求净期望 `>= $0.05` |
| **最大生命周期上限** | 无上限或依赖外部进程退出，存在通宵空转风险 | `MAX_WARMING_AGE_MS = 60min` | `streaming = 60min` / `idle = 30min` 硬上限 |
| **典型失效前提** | 对话结束忘记关定时器，账单失控 | 人类离开思考 6 分钟后回来继续追问，需重新写缓存 | 85% 概率未续聊时，单次空闲刷新成为净支出 |

> **表 1**：三种 Prompt Cache 保活策略在安全性、时序边界与成本风险上的核心机制差异。

做工程选型时，只需盯紧三条决策线：

1. **所有长对话 Agent 都必须先做前缀稳定性治理**：先用 `hiddenTools` 剥离与有序 `sections` 锁死前缀，再谈保活；前缀本身在抖动时，任何保活都是在给失效缓存续命。
2. **默认优先开启仅 `streaming` 保活**：长工具执行（如跑完整测试套件超过 5 分钟）期间续聊概率接近 `1.0`，保活几乎稳赚不赔。
3. **仅在高上下文体量且可接受 85% 单次净亏概率时开启 `idle` 保活**：必须保留 `$0.05` 期望净收益门槛与 30 分钟硬上限，绝不把空闲保活做成无条件心跳。

---

## 总结与重点回溯

**Prompt Cache 工程的本质，是用构造层的字节确定性换取前缀命中率，再用保活层的期望收益门禁把空闲续期的概率赌博收敛到可控正期望区间。** 脱离 `isReplayable` 门禁的盲目重放会在非自适应思考模型上自毁缓存，脱离 `NOISE_FLOOR_TOKENS` 与 `reportedCache` 的失效统计则会把对齐噪声误判为系统故障。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| `hiddenTools` 与有序 `sections` 锁死前缀 | 需约束标签正则与隐藏工具规则同步剔除；动态修改系统前缀时失效 | §1.1 | 图 1、`system-prompt.ts`（`E-05`） |
| `isReplayable` 拦截非自适应思考模型重放 | 仅 `anthropic-messages` 且非 `forceAdaptiveThinking` 时触发；绕过会改写 `budget_tokens` | §1.2 | 图 1、`cache-warmer.ts`（`E-02`、`E-06`） |
| 90% TTL 调度 + 半余量 `refreshDeadlineAt` | `ttlMs > 10_000` 时成立；事件循环严重阻塞越过半余量截止线则停机 | §2.1 | 图 2、`cache-warmer.ts`（`E-01`） |
| `expectedSavings >= $0.05` 与 `30m/60m` 上限 | `idle` 态按 `P = 0.15` 折算，仍有 85% 概率净亏单次刷新费；小上下文自动停机 | §2.2 | 图 2、表 1、`cache-warmer.ts`（`E-01`、`E-03`） |
| `reportedCache` 粘性判别与 `1024` Token 噪底 | `compaction` / `branch_summary` 重置基准；模型切换不豁免，计入真实失效 | §3.1–3.2 | 图 3、`cache-stats.ts`（`E-04`） |

---

## 参考文献

- **[E-01]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/cache-warmer.ts:L15-32,L143-147,L284-298,L357-368`（`MAX_WARMING_AGE_MS`、`MAX_IDLE_WARMING_AGE_MS`、`CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS`、`IDLE_CONTINUATION_PROBABILITY`、`getCacheWarmingDelayMs`、`schedule()`、`refreshDeadlineAt`、`refreshDeadlineMissed()` 与 `validateRun()` / `isCurrent()`）。
- **[E-02]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/cache-warmer.ts:L48-58`（`isReplayable` 对 Anthropic 非自适应思考模型 `budget_tokens` 派生重放反噬的拦截）。
- **[E-03]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/cache-warmer.ts:L88-106,L300-355,L378-400`（`CacheWarmingDecision`、`refresh()` 门禁流转与 `evaluate()` 期望净收益状态机评估）。
- **[E-04]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/cache-stats.ts:L4-102`（`CACHE_TTL_MS`、`NOISE_FLOOR_TOKENS = 1024`、`PreviousRequest.reportedCache` 粘性标记与 `detectMiss`）。
- **[E-05]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/system-prompt.ts:L9-58`（`BuildSystemPromptOptions`、`hiddenTools` 剥离、`sections` 与 `SYSTEM_PROMPT_SECTION_NAME` 正则约束）。
- **[E-06]** Anthropic Prompt Caching 官方文档（`https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching`）——前缀精确匹配、`cache_control: { type: "ephemeral" }` 5 分钟默认 TTL 及 `thinking.budget_tokens` 变更导致缓存失效的规范约束。
