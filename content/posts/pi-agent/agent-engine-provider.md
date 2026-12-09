---
title: "换模型不是换代码，pi-ai 如何把 47 家供应商折成一层 API"
description: "拆 pi-ai 的供应商统一层：为什么 agent 不能直连各家 SDK、重试策略如何镜像官方 SDK 却保留可中断、rate-limit 与 retry-after 如何被尊重、以及 overflow 检测如何识别 20+ 家不同的「上下文超限」报错文案。"
publishedAt: "2026-08-20"
updatedAt: '2026-12-07'
tags: ["Agent", "LLM", "供应商", "开源"]
draft: false
featured: false
series: "Agent 的方方面面"
---

**TL;DR：** 01 篇讲过 pi-ai 的定位：唯一认识供应商的层。这篇把「认识」拆成三个具体工程问题：**一个兼容模型**（47 个 provider 文件 + 流式统一）、**一次可信调用**（重试/退避/限流，但重试睡觉得能被取消）、**一个准确的失败分类**（20+ 家供应商的「上下文超限」文案长得完全不同，还有两家干脆静默）。

agent 直连各家 SDK 的幻觉在于：每家 SDK 都帮你重试，但重试定时器不听你的 AbortSignal；每家都说自己错了，但错法各有各的方言。pi-ai 把这些全部抹平在 [`packages/ai`](https://github.com/earendil-works/pi/tree/main/packages/ai) 这一层（30.9k 行 LOC，2026-08-23 复测 @ b23741269；08-20 首测 23.5k @ 5cd93f6）。

## 前言

接一个模型 API 看起来很简单：拿到 key，按厂商文档发 HTTP 请求，读 SSE 流。但当你把同一个 Agent 从 OpenAI 切到 Anthropic、再切到 Bedrock 或本地 llama.cpp，真正变的不只是 endpoint 和鉴权——消息结构、流式事件、停止原因、用量字段、错误文案全都换了一套。

更隐蔽的是失败路径：每家 SDK 都内置重试，但重试的退避睡眠不响应调用方的 AbortSignal；每家都会在上下文超限时报错，但报错文案是各自的方言，甚至有两家根本不报错。pi-ai 这一层的价值，就是把这些「不同」收束成可测试的「同」。

> **核心命题卡**
> - **核心问题**：Agent 如何在 47 家协议各异的模型供应商之间切换而不改业务代码，同时让重试、限流与上下文溢出这些失败路径保持可中断、可分类？
> - **核心判断**：pi-ai 用统一 `Api` 接口与消息转换把供应商差异关在边界内，用可中断退避替换 SDK 内置重试，再用「文案表 + 语义兜底」识别不同厂商的溢出信号。
> - **适用边界**：面向需要多模型路由、故障切换或本地模型接入的 Agent 运行时；单一供应商且不关心可中断重试的脚本可以直接用官方 SDK。
> - **跳读索引**：统一模型与流式协议 → §1；可中断重试 → §2；限流纪律 → §3；溢出方言与静默特例 → §4；判据总表 → 总结。

---

## §1 供应商差异关在 provider 边界，循环只见统一 `Api`

![图 1 · 换模型不是换代码：pi-ai 多模型网关如何把 47 家供应商折叠成一层标准 SSE 流式 API](../../../public/images/pi-ai-provider-gateway-47-llm-unified-sse.svg)

> **图 1**：47 个 provider 实现各自翻译厂商协议，向上只暴露统一的流式消息、停止原因与用量结构。

`packages/ai/src/providers/` 下现有 47 个 provider 实现文件（不含 `.models.ts` 目录），覆盖 OpenAI、Anthropic、Google、Bedrock、Azure、Groq、xAI、MoonshotAI、ZAI、小米 Token Plan 三区、Qwen Token Plan、llama.cpp 本地路由等。每个 provider 把自家 REST/SSE 协议翻译成 pi-ai 的 `Api` 接口（流式消息事件、停止原因、用量结构）。

界面层看到的是两个统一体：模型目录与统一消息结构。

| 统一体 | 载体 | 解决的问题 |
| --- | --- | --- |
| 模型目录（catalog） | `models.generated.ts` | 模型元数据与代码分离，构建时生成、可离线重建、可热更新 |
| 统一消息结构 | `AgentMessage` / `Message` + `convertToLlm` | 循环内部只见自有类型，供应商消息形态只在 LLM 调用边界转换 |

> **表 1**：pi-ai 的两个统一面——catalog 管「有哪些模型」，消息层管「模型看到什么」。

catalog 是构建时从厂商模型元数据生成的全量模型表（工具用 `npm run build` 刷新，离线用 `--offline-model-data` 重建——模型表与代码分离，catalog 是可以热更新的数据而不是代码）。`/model` 中途切换模型，改的是 catalog 里的选择，不是任何业务代码。

统一消息结构则是 `AgentMessage`/`Message` 双形态（02 篇的文件头注释：「循环内部用 AgentMessage，只在 LLM 调用边界转换」）。转换函数 `convertToLlm` 是唯一认识「OpenAI 的 assistant 消息长什么样 vs Anthropic 的 user message 含 blocks」的地方。transform 只在边界发生，循环里永远只见自己的类型。

## §2 一次可信调用：retry 镜像 SDK，但睡眠必须可取消

`packages/ai/src/utils/provider-retry.ts`（125 行）解决的是「我调 OpenAI SDK，SDK 自己会重试，但我取消不了它的重试等待」这个实际痛点。文件注释直接把策略说透：

> Reproduce the retry behavior used by the OpenAI and Anthropic SDKs while making their backoff sleep interruptible.
>
> Their built-in retry timers ignore the request AbortSignal, so callers must invoke the SDK with `maxRetries: 0` and wrap the request with this helper.

也就是：**不信任 SDK 内置重试**（它会在我们 abort 后仍然 sleep 整整一个退避周期），而是 `maxRetries: 0` 关掉官方重试、自己包一层 `retryProviderRequest`，让每次退避睡眠都可被 `abortableSleep` 打断（`signal.addEventListener("abort", ...)` 立即 reject）。

重试策略可以拆成四个决策点（`isRetryableProviderError`，行 31-43）：

| 决策点 | 规则 | 目的 |
| --- | --- | --- |
| 是否重试 | `x-should-retry` 一票否决；无状态码、408 / 409 / 429 / 5xx 可重试（409 冲突、429 限流、5xx 故障） | 让供应商显式信号覆盖启发式判断 |
| 等多久 | `retry-after-ms` > `retry-after` > 指数退避 `min(0.5 * 2^n, 8)` 秒 + 0-25% 抖动 | 优先服从服务器指定延时 |
| 等太久怎么办 | 超过 `maxRetryDelayMs`（默认 60s）直接抛错 | 避免交互式 agent 被长等待拖死 |
| 默认重试几次 | `maxRetries: 0`，由调用者显式开启 | 把重试预算交给上层会话策略 |

> **表 2**：重试策略的四个决策点——是否重试、等多久、等太久怎么办、默认几次。

这张表里最容易被忽略的是「等太久怎么办」：服务器指定的延时虽然合法，但对一个等不起的交互式 agent 是毒药，所以超过 60s 的上限直接抛错，`maxRetryDelayMs: 0` 可完全关闭。

## §3 限流不是绕过，是尊重

说「限流」容易让人联想到暴力重试，pi-ai 的纪律恰恰相反——它**尊重**限流信号。`retry-after` 系头按原值等待（超 60s 才拒绝）、`x-should-retry: false` 立即放弃，绝不在供应商明确说「别打了」之后继续撞。这不是心慈手软，是经济学：429 常常伴随配额扣费或排队惩罚，乱撞的代价远高于等一等。

真正的「重试策略」是**有信号的等待 + 有据可依的放弃**。

![图 2 · 模型服务商故障自愈降级矩阵：限流 (429) -> 超时 -> 自动重试与备用厂商漂移](../../../public/images/agent-provider-fallback-circuit-breaker-matrix.svg)

> **图 2**：可重试信号、退避上限与放弃条件共同决定一次调用是等待、切换还是立即失败。

## §4 溢出检测不能只匹配文案：两家供应商根本不报错

被最多人低估的是「同一个错误，十家不同的说法」。`packages/ai/src/utils/overflow.ts`（180 行）维护一个 `OVERFLOW_PATTERNS` 正则表，逐条注释了每家供应商的原文案：

- Anthropic：`prompt is too long: 213462 tokens > 200000 maximum`
- OpenAI/LiteLLM：`Requested token count exceeds the model's maximum context length of 131072 tokens`
- OpenRouter：`This endpoint's maximum context length is X tokens...`
- llama.cpp：`the request exceeds the available context size`
- Mistral：`Prompt contains X tokens ... too large for model with Y maximum context length`……

更狠的两条注释是「没有报错」的供应商：

```ts
// z.ai: Does NOT error, accepts overflow silently - handled via usage.input > contextWindow
// 不变量：z.ai 不报错，溢出只能事后用 usage.input 与 contextWindow 比较来判定
// Xiaomi MiMo: Truncates input to fill contextWindow exactly, then returns
//   finish_reason "length" with output=0（没空间生出任何 token）
// 不变量：MiMo 把输入截到窗口刚好填满，再以 length 且 output=0 结束
```

**z.ai 静默接受溢出、小米 MiMo 悄悄截断到窗口满，然后假装「输出撞长度限制」。** 这两家的「错误」没有文案，只能在调用侧事后侦探：对比 usage.input 与 contextWindow（z.ai），或识别「length stop 且 output=0 且输入填满窗口」（MiMo）。

这就是为什么溢出处理不能只匹配文案，还要一个兜底的语义判断。agent 的 compaction（03 篇）什么时候触发，依赖的是这里精确的「溢出判定」，判错了要么浪费大量 token 重发、要么把没满的上下文冤枉压掉。

## 总结与重点回溯

回看三个问题：一个兼容模型（统一 `Api` 协议 + 可热更 catalog）、一次可信调用（镜像 SDK 但可中断 + 60s 上限 + 信号优先）、一个准确失败分类（文案表 + 两款静默特例）。**pi-ai 的 30.9k 行大多不是算法，而是各家方言的翻译与登记。**

这正是「换模型不是换代码」的机制：模型是 catalog 里的一行，供应商是其 provider 实现，agent 的业务代码从不需要知道「今天的模型是谁」。下表把全文判据收敛成可复查的锚点。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码文件 |
| --- | --- | --- | --- |
| 供应商差异必须收敛在统一 `Api` 与消息转换边界 | 多供应商切换或本地模型接入时成立；单供应商脚本可直接用官方 SDK | §1 | 图 1、表 1、`providers/`、`convertToLlm` |
| 模型目录与代码分离，catalog 可热更新 | 模型元数据变化不应触发业务代码改动 | §1 | `models.generated.ts` |
| 重试必须可被 AbortSignal 打断 | SDK 内置退避不响应取消；交互式 agent 不能等满退避周期 | §2 | `provider-retry.ts`、`abortableSleep` |
| 服务器指定延时超过上限应拒绝而非照做 | 60s 是默认可接受上限；`maxRetryDelayMs: 0` 可关闭 | §2 | `provider-retry.ts` |
| 限流信号优先于重试冲动 | `x-should-retry: false` 与 `retry-after` 必须被尊重 | §3 | 图 2、`isRetryableProviderError` |
| 溢出检测需要文案表加语义兜底 | 20+ 家文案各异；z.ai 静默、MiMo 截断后伪装 length | §4 | `overflow.ts`、`OVERFLOW_PATTERNS` |

验证三步：在 clone 里给 `isRetryableProviderError` 加一行 `status === 409 → false`，跑测试看哪些用例被破坏（注意 409 不是「重试无用」）；在 `OVERFLOW_PATTERNS` 里加一条假模式，验证溢出判定从哪一行被消费；读 `abortableSleep`，确认 abort 发生后 sleep 立刻 reject 而不是等满退避时间。

## 参考资料

- `packages/ai/`（30.9k LOC 实测 @ b23741269；providers 目录 47 个实现文件、provider-retry.ts 125 行、overflow.ts 180 行均复测未变）。
- `src/providers/`（47 个 provider 实现）、`src/models.generated.ts`（模型目录）、`src/utils/provider-retry.ts`（125 行）、`src/utils/overflow.ts`（180 行）。
- `packages/agent/src/agent-loop.ts` 的 `convertToLlm` 边界（02 篇）。
- Databricks 官方基准（2026-07-08）中「token 单价≠任务成本」结论与 09 篇经济性关联。
- earendil-works/pi @ commit 5cd93f6（2026-08-20 浅克隆实测）。
