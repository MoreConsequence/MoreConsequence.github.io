---
title: "Promise.allSettled 与部分成功语义"
description: "Promise.all 遇到第一个 reject 就短路——fan-out 场景下其余结果全被丢弃。Promise.allSettled 返回全部结果，调用方按 status 分类处理。构造示例：5 个并行 HTTP 调用，2 失败 3 成功，all 全丢 vs allSettled 拿回 3 个成功值。"
publishedAt: "2026-09-19"
updatedAt: '2026-12-08'
tags: ["TypeScript", "错误处理", "并发", "Promise"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** `Promise.all` 是"全对才对"——任一 reject 立即短路，调用方拿不到其余结果；`Promise.allSettled` 是"全做完再说"——返回 `{ status: "fulfilled", value }` 或 `{ status: "rejected", reason }` 数组。

后者把"哪些算成功、哪些要重试或忽略"的决定权交还调用方，对应 Go `errgroup` 的"等齐所有 goroutine"语义。

构造示例：5 个并行工具调用，3 个成功、2 个超时；all 丢弃全部结果，allSettled 拿回 3 个成功值。

---

## 前言

并发编排最常见的误判，是把 `Promise.all` 当成"并发版 for 循环"。

它确实会同时启动所有任务，但结束条件是第一个失败，而不是最后一个完成。这个差异在全部成功的路径上不可见，只在部分失败时暴露。

> **核心命题卡**
> - **核心问题**：fan-out 并发中，个别分支失败时，调用方还能不能保住其余分支已经产生的结果
> - **核心判断**：`Promise.all` 的短路是控制流选择，不是错误处理策略；允许部分成功时应改用 `Promise.allSettled`，拿到全部结局后再分类
> - **适用边界**：彼此独立、可并行、允许部分成功的任务；不可用于要求原子成功的事务性批量写
> - **关键证据**：MDN 与 TC39 `Promise.allSettled` 提案（Stage 4，ES2020）的返回形状；本文 5 个并行调用为构造示例（3 成功 + 2 超时），未采集运行时数据。

## §1 all 的短路是控制流选择，会连带丢弃其余结果

Go 的 `errgroup` 是这条语义的参照物：

```go
g, ctx := errgroup.WithContext(ctx)
for _, item := range items {
	item := item
	g.Go(func() error {
		return process(ctx, item) // 单个分支报错，不会强制终止其余 goroutine
	})
}
// 不变量：Wait 等所有 goroutine 结束后才返回，err 只是其中第一个非 nil 错误
err := g.Wait()
```

`Go` 不因单个分支返回错误而强杀其余分支；`Wait` 会等全部 goroutine 结束，再返回第一个非 nil 错误。

`WithContext` 派生的 ctx 会在首个错误时取消，这是协作式取消：没检查 ctx 的分支仍会跑完。运行时能做的只是让还在等待的分支提前退出，而不是回滚已提交的工作。

JS 的 `Promise.all` 走的是另一条路：

```ts
// 不变量：任一 promise reject，all 立即进入 rejected 路径
await Promise.all([p1, p2, p3, p4, p5]);
// p2 reject → 调用方立刻收到错误；p3/p4/p5 继续运行，但结果不再交付
```

`Promise.all` 的差别在控制流：第一个 rejection 决定整个表达式的结局，其余 promise 既没有被取消，也没有人接收它们的值。

fan-out 场景下这就是结果丢失。5 个并行工具调用里 1 个超时，另外 4 个可能已经成功，甚至已经产生外部副作用，调用方却只拿到一个错误——重试整批就意味着重复执行。

## §2 allSettled 把每个结局变成可辨识联合

```ts
const results = await Promise.allSettled([
  fetch("/api/users"),      // 成功（fulfilled）
  fetch("/api/orders"),     // 失败（rejected，超时）
  fetch("/api/products"),   // 成功（fulfilled）
  fetch("/api/inventory"),  // 失败（rejected，超时）
  fetch("/api/pricing"),    // 成功（fulfilled）
]);

// results:
// [
//   { status: "fulfilled", value: Response },
//   { status: "rejected", reason: TimeoutError },
//   { status: "fulfilled", value: Response },
//   { status: "rejected", reason: TimeoutError },
//   { status: "fulfilled", value: Response },
// ]
// 不变量：结果数组长度恒等于输入长度；每个元素只会是 fulfilled 或 rejected 两种形状
```

每个元素是 discriminated union：读 `status` 才能安全访问 `value` 或 `reason`。类型系统把"两种结局都要处理"写进收窄路径，而不是靠调用方记得。

更关键的是失败不再决定整体结局。短路消失后，调用方拿到的是完整账本：哪些成功、哪些失败、失败原因是什么。

## §3 分类之后才谈得上重试与降级

```ts
// 不变量：succeeded 与 failed 互斥，二者长度之和等于 results.length
const results = await Promise.allSettled(toolCalls.map((call) => runTool(call))); // 并发执行全部工具，无论成败都等齐

const succeeded = results
  .filter((r) => r.status === "fulfilled") // 只保留成功结果
  .map((r) => r.value);

const failed = results
  .filter((r) => r.status === "rejected") // 单独收集失败原因
  .map((r) => r.reason);

if (failed.length > 0) {
  console.warn(`${failed.length}/${results.length} tools failed:`, failed);
}

// 不变量：返回值同时携带成功值与失败原因，重试策略由调用方决定
return { succeeded, failed };
```

`succeeded` 和 `failed` 是两条独立路径。成功值的类型按输入 promise 逐个推导；失败值统一是 `unknown`，读取前仍需自行收窄。

allSettled 不会替你分类错误，也不会判断哪个失败值得重试。这正是部分成功语义的代价：调用方要自己定义"可接受"。

成功 3 个、失败 2 个时，是整体成功、部分降级，还是只重试失败的 2 个，取决于业务合同，而不取决于 Promise API。

## §4 allSettled 能报告取消，却撤不回已发出的请求

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(), 50); // 50ms 后取消所有

const results = await Promise.allSettled(
  urls.map((url) => fetch(url, { signal: controller.signal })) // 所有请求共享同一个取消信号
);
// 不变量：abort 只影响尚未完成的 fetch，已完成与被取消的结局都会被如实收集
// fulfilled: 50ms 内完成的请求
// rejected: AbortError: The operation was aborted
```

AbortSignal 与 allSettled 组合，能得到"已完成"和"被取消"两张清单，但取消不会撤销已经发出的请求。

配合 [AbortSignal 管不到的副作用](/writing/abort-signal-tool-side-effects)：被 abort 的 promise 可能已经发出了请求，副作用已经提交；`allSettled` 只是告诉你它被取消了，不代表没有花钱。

## §5 选型分界是单个分支失败能否被整体接受

| 场景 | 选择 | 原因 |
| --- | --- | --- |
| 必须全部成功（事务性） | `Promise.all` | 一个失败 = 整体失败 |
| 部分成功可接受（fan-out） | `Promise.allSettled` | 拿回结果再分类 |
| 需要主动取消且保留已完成结果 | `Promise.allSettled` + `AbortController` | 超时后 abort，等齐全部结局 |
| Go errgroup 等价物 | `Promise.allSettled` | 部分失败继续执行 |

> **表 1**：选型的分界线不是并发数量，而是单个分支失败能否被整体接受。

分界线不是并发数量，而是单个分支失败能否被整体接受；只要部分成功在业务上可解释，allSettled 就比 all 更接近真实语义。

## §6 证据只覆盖语义，没有性能对照

| 字段 | 内容 |
| --- | --- |
| 机制来源 | MDN `Promise.allSettled`、TC39 proposal（Stage 4，ES2020） |
| 演示代码 | 本文 5 个并行调用为构造示例（3 成功 + 2 超时），未采集运行时数据 |
| 不支持结论 | allSettled 的内存/时间开销 vs all——无压测对比 |

> **表 2**：证据只覆盖 API 语义与返回形状，不覆盖两种组合子的性能差异。

本机没有采集 allSettled 与 all 的时间或内存对照；表中的 5 个调用只用于说明返回形状。

## 总结与重点回溯

`Promise.all` 与 `Promise.allSettled` 的差别不在 API 形状，而在谁承担部分失败的决策。all 把"任一失败即整体失败"固化进控制流，适合事务性批量；allSettled 把完整结局交回调用方，适合 fan-out 与 Agent 工具循环。

选择之后仍有未完成的工作：失败分类、重试预算、取消后的对账都要单独设计。allSettled 只保证结果不被丢弃，不保证失败被正确处理。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| all 在首个 reject 时短路 | 任一批次失败即整体失败 | §1 | 代码切片、MDN |
| allSettled 返回全部结局 | 输入可枚举、允许部分成功 | §2 | 表 1 |
| 分类后的重试由调用方决定 | 失败原因可分类、可判定是否重试 | §3 | 代码切片 |
| 取消不撤销已发出的请求 | 副作用已提交，需要事后对账 | §4 | 前篇实验 |
| 无压测支持开销对比 | 未做内存与时间基线 | §6 | 表 2 |

> **表 3**：全文判据与成立边界，可按正文位置回查对应机制或证据。

## 参考资料

- MDN：[Promise.allSettled](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled)（2026-09-19 核对）
- [TC39 Promise.allSettled proposal](https://github.com/tc39/proposal-promise-allSettled)（Stage 4，ES2020）
- 站内前篇：[AbortSignal 管不到的副作用](/writing/abort-signal-tool-side-effects)
- 站内前篇：[throw 是长臂，Result 是管道](/writing/typescript-errors-result-throw)
