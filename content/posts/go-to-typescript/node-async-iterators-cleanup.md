---
title: "异步生成器 for-await 的 break 保证与泄漏陷阱"
description: "在流式处理中，async 生成器的 cleanup 逻辑何时会被执行？本文深入拆解 ES2018 异步迭代器规范中 return() 与 finally 块的触发时序，实测手动 next() 丢弃引用导致的静默资源泄漏，并给出可靠模式。"
publishedAt: "2026-09-20"
updatedAt: '2026-12-08'
tags: ["JavaScript", "TypeScript", "异步编程", "资源管理", "流式处理"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** 社区中对异步生成器（Async Generator）存在一个常见误解：在 `for await...of` 循环中执行 `break` 提前退出会导致资源未被释放。ECMAScript 标准实际保证，语法级 `break` 或异常抛出退出时，运行时会自动调用迭代器的 `return()`，`finally` 块中的清理逻辑 100% 会被执行。

真正的泄漏元凶是**手动驱动迭代器**。连续调用两次 `.next()` 取走部分数据后直接 `return` 放弃引用，`return()` 永远不会被自动触发，`finally` 块被无限期挂起，数据库游标连接被永久占用，底层的子进程与套接字发生静默泄漏。

## 前言

异步生成器的清理逻辑不由垃圾回收器驱动，而由迭代器协议规定的 `return()` 驱动。消费端选择哪种退出方式，直接决定 `finally` 是否执行，也决定数据库连接、子进程与 SSE 长连接能否按时归还。

常见的误读把泄漏归咎于 `break`，于是绕开语法糖、改成手动 `.next()`，恰恰制造了真正的泄漏路径。本文用四种退出形态的对照和四项断言，把“谁负责触发 `return()`”钉在具体代码路径上。

> **核心命题卡**
> - **核心问题**：`for await...of` 中的 `break` 是否真的会跳过异步生成器的 `finally` 清理？
> - **核心判断**：`break` 与异常退出由规范强制调用 `return()`，清理必然执行；只有手动 `.next()` 后弃置引用才会静默跳过清理。
> - **适用边界**：结论适用于符合 ES2018 异步迭代协议的原生 async generator；自定义迭代器须自行实现 `return()`。
> - **关键证据**：`experiments/node-async-iterators/demo.mjs` 的四项断言 A1–D1——`break`、异常与显式 `return()` 均置位清理标志，手动弃置引用后 `flags` 保持为空。

## §1 finally 是否执行由退出方式决定，不由 GC 决定

为了支撑流式数据（如大文件分块读取、数据库游标流、LLM Token 流），现代 TypeScript 广泛使用异步生成器：

```ts
async function* fetchRecords(dbPool) {
	const conn = await dbPool.acquire();
	try {
		// 不变量：conn 只能由 finally 释放，任何退出路径都必须先经过它
		while (true) {
			const batch = await conn.readBatch();
			if (!batch.length) break;
			yield batch;
		}
	} finally {
		// 不变量：return() 恢复执行的位置就是这里，yield 挂起不会绕过它
		await conn.release();
		console.log("数据库连接已安全归还连接池");
	}
}
```

消费端提前终止迭代时，`finally` 块能否被可靠触发，直接决定了系统连接池的生死。四种退出形态的底层表现如下：

| 消费方式 | 退出触发点 | 运行时底层动作 | `finally` 清理块是否执行 | 资源安全评级 |
| --- | --- | --- | --- | --- |
| `for await...of` | 循环体执行 `break` | 引擎自动调用 `iter.return()` | 是（规范严格保证） | 绝对安全 |
| `for await...of` | 循环体抛出异常 | 引擎自动调用 `iter.throw()` / `return()` | 是 | 绝对安全 |
| 手动 `.next()` | 主动调用 `await iter.return()` | 开发者显式触发回收 | 是 | 安全但依赖人工规范 |
| 手动 `.next()` | 提取前几项后直接丢弃引用 | 无任何底层原语触发 | **否（彻底泄漏）** | **极高危漏洞** |

> **表 1**：四种退出形态的差异不在语法糖，而在是否有原语触发 `return()`。

## §2 弃置引用的手动消费会绕开 return，最终耗尽连接池

在业务代码中，开发者常需要从游标中“只嗅探前两个元素”：

```ts
// 典型错误示范：手动读取前 2 个元素后直接返回
async function checkFirstTwoEvents(db) {
	const stream = fetchRecords(db);
	// 不变量：stream 离开作用域后，没有任何原语会替调用方触发 return()
	const first = await stream.next();
	const second = await stream.next();

	// 命中缓存，直接提前返回响应
	if (first.value?.isCached) {
		// 不变量：提前 return 弃置 stream，conn.release() 永远不会执行
		return { cached: true };
	}
}
```

在测试脚本中，针对这种手动丢弃引用的场景进行了断言验证：在 50 毫秒乃至更长的观测窗口内，清理标志位依然保持为空（`flags = {}`）。

垃圾回收器（GC）可能会在数分钟甚至数小时后回收该生成器对象，但 GC 不负责异步 `finally` 块的驱动。这个滞留在内存中的生成器实例将持续占有着昂贵的数据库物理连接，直到整个数据库连接池耗尽抛出 `Connection pool exhausted` 异常。

## §3 语法级循环与显式 return 构成两道防线

为了防止手动消费时的资源泄漏，工程上必须遵循严格的代码规范。

### 1. 用 `for await...of` 让运行时接管退出路径

只要有可能，一律通过语法糖包裹迭代逻辑。语言规范负责兜底异常和提前终止：

```ts
// 推荐范式 A：利用 break 自动触发清理
async function safeInspect(db) {
	let count = 0;
	for await (const batch of fetchRecords(db)) {
		count++;
		if (count >= 2) {
			// 不变量：break 由运行时翻译为 iter.return()，finally 必然执行
			break;
		}
	}
}
```

### 2. 手动消费时用 try/finally 显式释放

若由于复杂业务控制流必须手动调用 `.next()`，则必须将整个迭代器用 `try/finally` 包裹，并在 `finally` 中显式 `await iter.return()`：

```ts
// 推荐范式 B：显式生命周期闭环
async function manualInspect(db) {
	const iter = fetchRecords(db);
	try {
		// 不变量：迭代器一旦创建，就必须在 finally 中显式关闭
		const first = await iter.next();
		const second = await iter.next();
		return { first, second };
	} finally {
		// 不变量：正常返回与异常抛出都汇聚到 return()，不存在漏关分支
		await iter.return();
	}
}
```

## §4 LLM 流与 Agent 工具链要把清理契约延伸到端到端

在当下大语言模型（LLM）的流式调用与 Agent 工具循环中，这一机制尤为关键：
- 用户在 Web 前端点击了“停止生成”（Abort）。
- 后端服务接收到客户端断开连接的信号（`req.on('close')`）。
- 服务端生成器必须立即响应并执行 `return()`，释放与模型提供商的长连接 SSE 流，并关闭正在执行的 Python 代码沙箱或 Headless 浏览器进程。
- 若直接丢弃生成器引用，后端的容器沙箱将继续运行耗尽 CPU 算力。

## §5 四项断言只固定可观测时序，不覆盖连接池压力

本机制在 `experiments/node-async-iterators/demo.mjs` 中通过原生 Node.js 进行了 4 项断言回归：
- 断言 A1：`for await` 内部执行 `break`，清理标志位 `flags.A` 准确变为 `true`。
- 断言 B1：手动执行两次 `.next()` 后丢弃引用，清理标志位 `flags` 保持为空，证明清理逻辑被静默跳过。
- 断言 C1：手动调用 `.next()` 并在外部显式调用 `iter.return()`，清理标志位 `flags.C` 准确变为 `true`。
- 断言 D1：`for await` 内部抛出未捕获异常，生成器的 `finally` 块被成功执行，清理标志位 `flags.D` 准确置为 `true`。

## 总结与重点回溯

异步生成器的清理不是 GC 的职责，而是迭代器协议的一部分。`for await...of` 的 `break` 与异常退出会由运行时调用 `return()`；手动 `.next()` 则把这一责任交还给调用方。把语法级循环作为默认路径，把 `try/finally + iter.return()` 作为手动消费的硬约束，才能让连接池与子进程的释放不依赖引用何时被回收。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| `break` 退出会执行 `finally` | 消费方使用 `for await...of`，且生成器为原生 async generator | §1 / §3 | 表 1 / 断言 A1 |
| 异常退出会执行 `finally` | 运行时按异步迭代协议关闭迭代器 | §1 / §2 | 表 1 / 断言 D1 |
| 手动弃置引用不会执行 `finally` | 没有显式调用 `iter.return()`，且未进入 `for await...of` | §2 | 断言 B1 |
| 显式 `return()` 可闭合生命周期 | 调用方始终在 `finally` 中等待 `return()` 完成 | §3 | 断言 C1 |
| 清理时序可观测 | 生成器内部存在可观测的 `finally` 副作用 | §5 | 实验 demo.mjs |

> **表 2**：判据的成立前提与证据锚点一一对应，脱离前提即退化为泄漏路径。

## 参考资料

- TC39 Specification: Async Iteration and Generator Protocols (<https://tc39.es/ecma262/#sec-asyncgenerator-objects>)
- MDN Web Docs: `AsyncGenerator.prototype.return()` (<https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AsyncGenerator/return>)
- 站内对照：Node.js 事件系统与 Async 监听器陷阱，`/writing/node-eventemitter-pubsub`
- 架构演进：流式网关与 SSE 背压工程实战，`/writing/ai-backend-02-streaming-gateway-sse-backpressure`
