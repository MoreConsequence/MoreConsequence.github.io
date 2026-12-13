---
title: "流式工具调用解析与 JSON 修复内核"
description: "流式工具调用的核心难点不在把 JSON 补全，而在于严格区分 UI 流式预览与工具执行边界。本文基于 badlogic/pi-mono 与 OpenHands/software-agent-sdk 的一线源码，拆解 UTF-16 代理对清洗、双栈异步流控、repairJson 单趟字符状态机、4 级流式降级链以及工具执行门禁与 Pydantic 动态字段投影的完整内核。"
publishedAt: "2026-12-06"
tags: ["Coding Agent", "流式解析", "JSON 修复", "Tool Call", "系统内核"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 流式工具调用解析与 JSON 修复内核

**TL;DR：** 流式工具调用的核心难点不在“把残缺 JSON 补全”，而在于**严格区分「UI 流式预览（容许半截恢复）」与「工具执行边界（绝不放行半截参数）」**。对照 `pi-mono` 与 `OpenHands` 源码可以看到，解析内核由三层契约咬合而成：底层用 `sanitizeSurrogates` 清洗孤立代理对、双栈 `FifoQueue` 守住 `O(1)` 出队；中层用 `repairJson` 单趟修复控制字符与转义；顶层在渲染态与执行态之间划出硬边界，失败时生成 `argumentsError` 喂回模型自救。

## 前言

在流式 Agent 交互中，模型吐出的工具调用参数按任意 Token 分片到达。为了在界面上实时渲染文件路径或代码 Diff，前端必须在括号尚未闭合时就把半截 JSON 解析成部分对象。

一旦把这套“宽容的半截恢复”直接复用进工具执行器，灾难就会发生。模型因截断或格式漂移发出的残缺参数会被误当成合法默认值执行，轻则漏传关键路径参数，重则触发破坏性写操作却不自知。

> **核心命题卡**
> - **核心问题**：流式工具调用内核如何在容忍上游代理对截断、裸控制字符与高频增量渲染的同时，守住工具执行边界的绝对确定性？
> - **核心判断**：必须将「UI 流式预览」与「工具执行门禁」拆分为两条正交契约——预览通道走 4 级降级链尽力恢复，执行通道禁用半截补全并强校验非 `null`/非数组对象，失败时将原始文本包装为 `argumentsError` 喂回模型自救。
> - **适用边界**：面向需要实时展示工具参数、且由运行时接管模型自愈重试的流式 Agent 引擎；非流式批处理或强约束 Structured Outputs 仅在终态复用执行门禁逻辑。
> - **跳读索引**：字符边界与双栈队列底座 → §1；`repairJson` 状态机与 4 级降级链 → §2；预览 vs 执行双契约与 Python 投影 → §3；双阶段契约矩阵 → §4；核心判据反查 → 总结与重点回溯。

---

## §1 字符边界与流式队列底座：先清洗代理对，再用双栈守住 O(1) 出队

在进入 JSON 词法扫描之前，流式引擎必须先解决两个更底层的物理问题：字符编码截断与高频事件队列退化。

![图 1 · 流式工具调用解析内核的双契约分水岭](/images/streaming-tool-call-parser-and-repair-fig-1.svg)

> **图 1**：上游分片流先经过 `sanitizeSurrogates` 字符清洗与双栈 `EventStream` 调度，随后按 `delta` 增量预览与 `done` 终态执行分叉为两条互不越界的契约通道。

### 1.1 `sanitizeSurrogates`：剥离孤立 UTF-16 代理对，保留合法 Emoji

JavaScript 与多数运行时采用 UTF-16 编码，一个 Emoji 往往由高代理（`0xD800`–`0xDBFF`）和低代理（`0xDC00`–`0xDFFF`）两个码元配对组成。当上游模型按字节或 Token 切分文本时，孤立的半个代理码元极易混入消息流。

许多下游 API 提供商在序列化含孤立代理的字符串时会直接抛出 JSON 编码异常。`pi-mono` 在 `sanitize-unicode.ts` 中用一条零回溯正则精准剔除未配对的高/低代理，同时完整保留合法的 Emoji 代理对（`E-03`）：

```ts
// packages/ai/src/utils/sanitize-unicode.ts:L21-25 (E-03)
export function sanitizeSurrogates(text: string): string {
	// 1. 剥离后方未紧跟低代理 (0xDC00-0xDFFF) 的孤立高代理 (0xD800-0xDBFF)
	// 2. 剥离前方未紧邻高代理 (0xD800-0xDBFF) 的孤立低代理 (0xDC00-0xDFFF)
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}
```

### 1.2 `FifoQueue` 与 `EventStream`：消除 `Array.shift()` 退化的异步流控

工具调用与文本增量通常以每秒数十至上百个事件的速度涌入异步迭代器。若直接用原生数组 `Array.shift()` 消费队列，每次出队都会触发 `O(N)` 内存搬移，在积压场景下拖慢整个事件循环。

`pi-mono` 在 `event-stream.ts` 中用 `incoming` 与 `outgoing` 两个栈拼出均摊 `O(1)` 的 `FifoQueue`（`E-04`）。仅当 `outgoing` 耗尽时才批量倒腾一次 `incoming.pop()`，并把这套结构同时用于事件缓存队列与消费者等待队列。

在调度语义上，`EventStream.push` 维护了一条清晰的控制流：事件到达时先检查 `isComplete(event)`，命中终态则锁定 `done = true` 并兑现 `finalResultPromise`；随后优先从 `waiting` 取出挂起消费者直接交付 `{ value: event, done: false }`，仅在无消费者等待时才压入 `queue` 缓冲（`E-04`）。

清洗后的安全字符经双栈队列无阻塞地分发为 `delta` 与 `done` 事件流，这才让上层的词法修复与双契约分流拥有了确定性的输入底座。

---

## §2 流式 JSON 修复状态机：单趟字符修复与四级降级链

大模型在生成多行代码或文件路径时，最常犯两类语法错误：在 JSON 字符串字面量内部直接输出裸换行/制表符，以及写出非法的反斜杠转义序列（如 Windows 路径或正则表达式中的 `\d`、`\_`）。

![图 2 · repairJson 字符状态机与 parseStreamingJson 4 级降级链](/images/streaming-tool-call-parser-and-repair-fig-2.svg)

> **图 2**：`repairJson` 仅在字符串字面量内部修复裸控制字符与非法转义；`parseStreamingJson` 则在此基础上按 4 级降级链逐步放宽约束，确保 UI 预览永不抛错。

### 2.1 `repairJson`：区分字符串内外的单趟确定性扫描

直接用全局正则替换换行符会误伤 JSON 结构层的缩进空白。`pi-mono` 在 `json-parse.ts` 中实现了一个单趟扫描状态机 `repairJson`（`E-01`），严格区分 `!inString` 与 `inString` 两种上下文：

```ts
// packages/ai/src/utils/json-parse.ts:L33-84 (E-01)
export function repairJson(json: string): string {
	let repaired = "";
	let inString = false;

	for (let index = 0; index < json.length; index++) {
		const char = json[index];

		if (!inString) {
			repaired += char;
			if (char === '"') inString = true; // 仅在进入双引号后开启修复规则
			continue;
		}
		if (char === '"') {
			repaired += char;
			inString = false;
			continue;
		}
		if (char === "\\") {
			const nextChar = json[index + 1];
			if (nextChar === undefined) {
				repaired += "\\\\"; // 1. 末尾孤立反斜杠补齐为双反斜杠
				continue;
			}
			if (nextChar === "u") {
				const unicodeDigits = json.slice(index + 2, index + 6);
				if (/^[0-9a-fA-F]{4}$/.test(unicodeDigits)) {
					repaired += `\\u${unicodeDigits}`; // 2. 合法四位十六进制 \uXXXX 原样放行
					index += 5;
					continue;
				}
			}
			if (VALID_JSON_ESCAPES.has(nextChar)) {
				repaired += `\\${nextChar}`; // 3. 标准转义集 (", \, /, b, f, n, r, t) 放行
				index += 1;
				continue;
			}
			repaired += "\\\\"; // 4. 非法转义前双写反斜杠，保留字面字符
			continue;
		}
		// 5. 字符串内裸控制符 (0x00–0x1F) 转为标准转义或 \uXXXX
		repaired += isControlCharacter(char) ? escapeControlCharacter(char) : char;
	}
	return repaired;
}
```

这套状态机有两点克制的设计：`parseJsonWithRepair` 始终先调用原生 `JSON.parse(json)` 走零开销快路径，仅在抛错时才触发 `repairJson`；且一旦 `repairedJson === json`，直接透传原始异常，避免无意义的二次解析。

但单趟扫描也有明确的词法极限：当模型在字符串字面量内部漏转义而写出裸双引号 `"`（如 `"msg": "say "hi""`）时，状态机会误以为字符串提前闭合并将 `inString` 翻转为 `false`，导致后续内容按结构层原样透传、整段修复失效。

### 2.2 `parseStreamingJson`：UI 渲染期的四级降级链

在流式输出 `delta` 阶段，JSON 往往处于未闭合状态（如 `{"path": "src/app`）。`parseStreamingJson` 为此设计了与图 2 Panel B 一一对应的四级降级链（`E-02`）：

1. **L1 原生解析（`JSON.parse(raw)`）**：零修复开销的快路径，合法完整 JSON 直接通过。
2. **L2 修复后解析（`JSON.parse(repair(raw))`）**：L1 失败时先过 `repairJson` 修复裸控制符与非法转义，再尝试严格解析。
3. **L3 半截解析（`partialParse(raw)`）**：若因括号或引号未闭合失败，优先直接补全原始前缀，避免无谓的字符串重写或误翻引号状态。
4. **L4 修复 + 半截组合（`partialParse(repair(raw))`）**：仅当“未闭合结构”与“内部脏转义/控制符”同时存在时，才先修复再补全。

前四级全部失败时，`parseStreamingJson` 返回空对象 `{}` 作为终极兜底，保证 UI 渲染循环永不因单帧脏数据崩溃。

---

## §3 预览与执行的双契约分水岭：绝不放行半截工具参数

流式内核最危险的反模式，就是把 `parseStreamingJson` 直接挂到工具执行器前面。一旦模型在生成半截时意外断开连接，`partialParse` 会悄无声息地把残缺前缀变成合法对象送去执行。

![图 3 · 工具执行边界的双语言防御契约：pi-mono vs OpenHands](/images/streaming-tool-call-parser-and-repair-fig-3.svg)

> **图 3**：`pi-mono` 在 TypeScript 执行边界禁用半截解析并回注错误原文自救；`OpenHands` 则在 Python 响应流用 `from_attributes=True` 穿透动态字段盲区，并对无效完成态抛出 `LLMNoResponseError`。

### 3.1 `parseToolCallArguments`：禁用半截恢复与 `argumentsError` 自救环

在 `pi-mono` 中，工具调用到达终态后必须改走 `parseToolCallArguments`（`E-02`）。它只允许通过 `parseJsonWithRepair` 的完整 JSON，并强制拦截 `null`、数组或原始标量：

```ts
// packages/ai/src/utils/json-parse.ts:L106-120 (E-02)
export function parseToolCallArguments(json: string | undefined): Pick<ToolCall, "arguments" | "argumentsError"> {
	if (!json?.trim()) return { arguments: {} };
	try {
		const parsed = parseJsonWithRepair<ToolCall["arguments"] | null>(json);
		// 1. 严格守卫根类型：工具参数必须是普通 JSON 对象，拒绝 null 与数组
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("Tool arguments must be a JSON object");
		}
		return { arguments: parsed };
	} catch (error) {
		// 2. 解析失败时不放行半截前缀，而是将报错与原始参数文本包装为 argumentsError 喂回模型
		return {
			arguments: {},
			argumentsError: `${error instanceof Error ? error.message : String(error)}\n\nReceived arguments:\n${json}`,
		};
	}
}
```

这里体现了一个关键的 Agent 控制面闭环：解析失败时系统既不直接崩溃退出，也不偷偷猜参数，而是把错误信息连同模型刚吐出的 `Received arguments` 原文一并写回 `argumentsError`，交由工具校验层回注上下文，让模型在下一轮自主修正格式。

不过 `argumentsError` 自救环并非零代价：每次回注都会触发一轮额外的 LLM RTT 延迟与全量上下文重编码 Token 成本。若模型持续输出无法靠单趟修复挽救的畸形 JSON（如反复漏转义裸双引号），无上限重试会陷入死循环，因此生产运行时必须为单次工具调用设置重试上限与熔断阈值。

### 3.2 OpenHands `_response_stream.py`：动态字段投影与终态类型兜底

把视角从单条工具调用的 JSON 参数文本层，外推到整个 SDK 响应流的对象事件投影层，同样的“流中宽容过滤、终态严格门禁”不变量也在 `OpenHands/software-agent-sdk` 的 `_response_stream.py` 中以同构方式成立（`E-05`）。

LiteLLM 返回的流式响应基类 `BaseLiteLLMOpenAIResponseObject` 大量依赖 Pydantic `extra` 动态挂载字段。在 Python 3.12+ 环境下，基于 `@runtime_checkable` 的 `Protocol` 运行时检查无法穿透这些动态属性，导致强类型事件匹配失效。

OpenHands 的解法是定义一个最小投影模型 `_GenericOutputItemEvent`（`E-05`）：

```python
# openhands-sdk/openhands/sdk/llm/_response_stream.py:L32-38,L50-61 (E-05)
class _GenericOutputItemEvent(BaseModel):
    # 1. Pydantic extra 字段为动态挂载，Python 3.12+ Protocol 运行时检查不可见，需按属性投影消费字段
    model_config = ConfigDict(from_attributes=True)

    type: str = ""
    item: object = None

def completed_response(
    stream: object, observed: ResponseCompletedEvent | None = None
) -> ResponseCompletedEvent | None:
    if isinstance(stream, _CompletionSource):
        completion = stream.completed_response
        if completion is not None:
            # 2. 终态边界强断言：绝不放行非 ResponseCompletedEvent 的异常完成对象
            if not isinstance(completion, ResponseCompletedEvent):
                raise LLMNoResponseError(
                    f"Unexpected completed event: {type(completion)}"
                )
            return completion
    return observed
```

在流式消费环节（`_response_event`），若未知结构经 `model_validate` 校验失败则静默返回 `None` 跳过；但一旦走到 `completed_response` 终态交接边界，类型失配会立即抛出 `LLMNoResponseError`，防止下游把损坏或空响应误判为正常结束。

---

## §4 双阶段契约矩阵与工程选型边界

将 `pi-mono` 与 `OpenHands` 在流式工具调用全链路上的机制收敛在同一张矩阵中，可以看到所有设计选择都围绕“容错发生在哪一侧”展开：

| 机制阶段 | UI 流式预览通道（容错态） | 工具执行 / 终态边界（严格态） | 失效后果与防御兜底 |
| --- | --- | --- | --- |
| **字符边界清洗** | `sanitizeSurrogates` 剥离孤立 UTF-16 代理 `[E-03]` | 延续已清洗文本进入最终参数解析 | 未清洗的孤立代理会导致下游 JSON 序列化直接抛错 |
| **高频事件流控** | `FifoQueue` 双栈均摊 `O(1)` 出队 + `waiter` 直交 `[E-04]` | `isComplete` 锁定 `done` 并兑现 `finalResultPromise` `[E-04]` | 改用 `Array.shift()` 会在长流积压下触发 `O(N)` 性能退化 |
| **JSON 修复与解析** | `parseStreamingJson` 4 级降级链 + `{}` 兜底 `[E-02]` | `parseToolCallArguments` 禁用 `partialParse`，仅用 `parseJsonWithRepair` `[E-01][E-02]` | 执行态误用 `partialParse` 会将半截前缀当合法参数静默执行 |
| **类型守卫与异常** | 未知 Pydantic 事件经 `from_attributes=True` 投影过滤 `[E-05]` | 拒绝 `null`/数组；`completed_response` 失配抛 `LLMNoResponseError` `[E-02][E-05]` | 缺失终态强校验会把模型畸形输出或空响应掩盖为正常完成 |

> **表 1**：流式工具调用内核在预览态与执行态之间的四维契约分界及失效兜底矩阵。

落地这套内核时，需要守住两条工程边界：

1. **禁止“修一次通用全链路”**：`partialParse` 的职责止步于前端增量展示；任何真正产生副作用的工具执行器，都必须经过禁用半截补全的独立校验函数。
2. **修补只限于词法转义，不猜语义结构**：`repairJson` 只处理字符串字面量内的裸控制符与反斜杠转义，绝不替模型补全缺失的业务字段或猜想未闭合的语义意图；真正的结构错误必须通过 `argumentsError` 交还模型自纠，并配合重试熔断防止死循环。

在工程选型上，是否启用客户端 `repairJson` 需要与推理侧的**约束解码（Constrained Decoding / Structured Outputs）**划清边界：

- **优先上推理侧 Grammar / Structured Outputs**：当业务锁死单一支持 CFG 约束采样的推理引擎，且工具 Schema 相对固定、能接受首字延迟（TTFT）或语法编译开销时，应直接在采样阶段消解非法转义与未闭合括号。
- **必须保留客户端 `repairJson` + `argumentsError`**：当 Agent 需跨异构模型路由、调用无强约束解码的开源模型，或面对大段多行代码参数导致约束解码受限时，客户端双契约与熔断自救环仍是不可替代的最后防线。

---

## 总结与重点回溯

流式工具调用解析内核的本质，是在**前端渲染的连续性**与**后端执行的确定性**之间建立物理隔离。把脏字符拦截在词法扫描之前，把半截恢复锁死在 UI 预览通道，再把格式错误转化为可反馈给模型的 `argumentsError` 或显式 `LLMNoResponseError`，才能同时兼顾流式体验与执行安全。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 孤立 UTF-16 代理对必须在序列化前剥离 | 仅剔除未配对的高/低代理，必须保留合法 Emoji 代理对 | §1.1 | 图 1、`E-03` (`sanitize-unicode.ts`) |
| 高频流式事件队列须用双栈替代 `Array.shift()` | 均摊 `O(1)` 出队；终态由 `isComplete` 锁定 `done` 与结果 Promise | §1.2 | 图 1、`E-04` (`event-stream.ts`) |
| `repairJson` 仅在 `inString` 内修控制符与转义 | 原生 `JSON.parse` 优先；`\u` 须校验 4 位 Hex，不改动结构层空白 | §2.1 | 图 2、`E-01` (`json-parse.ts`) |
| UI 预览走 4 级降级链，工具执行禁用 `partialParse` | 执行态拒绝 `null`/数组/半截前缀，失败返回 `argumentsError` 自救 | §2.2、§3.1 | 图 2、图 3、表 1、`E-02` |
| Python 3.12+ 需用 `from_attributes=True` 投影动态字段 | 绕过 `Protocol` 对 Pydantic `extra` 的盲区；终态失配抛 `LLMNoResponseError` | §3.2 | 图 3、表 1、`E-05` (`_response_stream.py`) |

---

## 参考文献

- **[E-01]** `badlogic/pi-mono` @ `1402973`, `packages/ai/src/utils/json-parse.ts:L33-96`（`repairJson` 与 `parseJsonWithRepair`：字符串内裸控制字符转义、非法反斜杠双写与 `\uXXXX` 四位校验）。
- **[E-02]** `badlogic/pi-mono` @ `1402973`, `packages/ai/src/utils/json-parse.ts:L106-149`（`parseToolCallArguments` 与 `parseStreamingJson`：UI 4 级降级链与工具执行边界严格对象校验、`argumentsError` 自救反馈）。
- **[E-03]** `badlogic/pi-mono` @ `1402973`, `packages/ai/src/utils/sanitize-unicode.ts:L21-25`（`sanitizeSurrogates`：剥离孤立 UTF-16 高低代理，保留成对 Emoji）。
- **[E-04]** `badlogic/pi-mono` @ `1402973`, `packages/ai/src/utils/event-stream.ts:L3-58`（`FifoQueue` 双栈均摊 `O(1)` 出队与 `EventStream` 异步事件分发）。
- **[E-05]** `OpenHands/software-agent-sdk` @ `843a98c`, `openhands-sdk/openhands/sdk/llm/_response_stream.py:L17-83`（`_GenericOutputItemEvent` 通过 `ConfigDict(from_attributes=True)` 投影动态字段、`_response_event` 的流中投影与 `completed_response` 的 `LLMNoResponseError` 兜底）。
