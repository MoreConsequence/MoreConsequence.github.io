---
title: "throw 是长臂，Result 是管道"
description: "throw 沿调用栈传播，Result 把预期失败放回返回值。实测定时器回调里的 throw 不会被外层 try/catch 接住；文章进一步区分业务失败、程序错误、Promise 组合与进程边界，说明 Agent 工具循环为什么需要显式错误合同。"
publishedAt: "2026-08-16"
updatedAt: '2026-12-08'
tags: ["TypeScript", "错误处理", "Result"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** [《Agent 状态机》](/writing/typescript-agent-state-machine)把 `tool_error → retrying` 建成了转移；这篇回答错误怎样到达这条边。**throw 是长臂：错误沿当前调用栈传播，类型系统不知道谁会接；Result 是管道：预期失败成为返回值，调用方必须先收窄 `ok` 才能读取成功值。**

本机实验还展示了一个更容易误判的边界：定时器回调里的 throw 不会被创建定时器的外层 `try/catch` 接住。`uncaughtException` 只能用来记录演示，不能作为生产恢复策略；预期的限流、超时和参数错误应使用结构化 Result，程序 bug 则让进程按边界崩溃并由监督系统重启。

## 前言

工具循环里同时存在两类失败：限流、权限拒绝、参数校验失败和工具超时属于预期业务失败；不变量破坏、不可达分支和配置缺失属于程序错误。把它们都塞进 `throw`，调用方无法从类型上看出哪些失败可以恢复；把所有东西都包成 `Result`，又会把真正的 bug 当成普通业务分支，继续运行在不可信状态上。

选择不是哪个语法更优雅，而是错误的恢复责任归谁。本文先用本机实验确认 throw 的传播边界，再给出 Result 的收窄方式，最后把两者放回 HTTP、工具适配器、状态机与进程入口。

> **核心命题卡**
> - **核心问题**：错误应该沿调用栈抛出，还是作为返回值交给调用方分类？定时器回调、未等待 Promise 与并发工具调用又由谁建立错误边界？
> - **核心判断**：预期失败用 Result 并携带可辨识错误码；程序错误用 throw，让请求或进程边界失败；`uncaughtException` 只用于诊断与退出，不用于继续服务。
> - **适用边界**：适用于需要重试、降级、部分成功和可观测性的 Agent 工具循环。一次性脚本或单层调用可以直接 throw；Result 不负责取消、幂等或日志脱敏。
> - **关键证据**：`experiments/ts-errors/result-vs-throw.ts` 的定时器实验——回调里的 `throw` 逃逸到 `uncaughtException`，创建它的 `try/catch` 已离开调用栈；Result 分支的收窄由类型系统强制。

---

![TypeScript 错误处理范式：throw 长臂跳转 (隐式难以追踪) vs Result 管道 (显式强类型推导)](../../../public/images/typescript-throw-long-arm-vs-result-pipeline.svg)

> **图 1**：throw 把错误交给调用栈上的未知接收者，Result 把预期失败放回返回值；两条路径的恢复责任归属不同。

## §1 先按恢复责任区分预期失败与程序错误

工具循环会遇到两类完全不同的“错误”：

| 类型 | 例子 | 调用方应做什么 | 更适合的表达 |
| --- | --- | --- | --- |
| 预期业务失败 | 限流、权限拒绝、参数校验失败、工具超时 | 分类、重试、降级或回复用户 | `Result` / 可辨识错误值 |
| 程序错误 | 不变量破坏、不可达分支、配置缺失、代码 bug | 记录上下文，让进程或请求边界失败 | `throw` |

> **表 1**：预期业务失败与程序错误的恢复责任不同，混用会把可恢复失败和不可信状态一起放大。

这张表给出的不是语法偏好，而是恢复责任的归属：可恢复的失败需要被分类、重试或展示给用户，程序错误需要留下上下文并让边界失败。

## §2 throw 沿调用栈传播，类型系统不知道谁会接

`throw` 的调用方不需要在函数签名中声明可能抛出的错误集合：

```ts
// 直接抛异常的底层工具函数
// 不变量：throw 不进入函数签名，调用方无法从类型上知道可能抛出的错误集合
const toolCall = async (name: string): Promise<{ data: string }> => {
  if (name === "rate_limit") throw new Error("rate limited by provider");
  if (name === "malformed") throw new Error("invalid JSON from model");
  return { data: "price: 100" };
};

const caller = async (): Promise<string> => {
  try {
    const result = await toolCall("rate_limit"); // 预期失败也走异常路径
    return result.data;
  } catch (cause: unknown) { // catch 值必须先当作 unknown
    // 不变量：收窄为 Error 之前不得读取 message
    const error = cause instanceof Error ? cause : new Error(String(cause));
    return `fallback: ${error.message}`;
  }
};
```

这里的 `catch (cause: unknown)` 是安全的边界写法：JavaScript 可以抛出字符串、数字或任意对象，不能假定捕获值一定是 `Error`。但即使 `catch` 写对，类型系统仍不知道 `toolCall` 会抛什么、哪一层负责重试、错误是否已经被记录。`throw new Error(message, { cause })` 可以保留底层原因，但不会自动建立错误码、重试预算或脱敏规则。

## §3 定时器回调换栈后，外层 catch 接不住

实验 `experiments/ts-errors/result-vs-throw.ts` 注册 `uncaughtException` 只是为了让演示继续打印结果；默认情况下，未捕获异常会到达进程级边界。关键时序如下：

```mermaid
%% 不变量：回调在下一轮事件循环执行，创建它的 try/catch 已经离开当前调用栈
sequenceDiagram
    participant C as caller()
    participant L as 当前事件循环
    participant T as setTimeout 回调
    C->>L: 注册回调并返回
    L->>T: 下一轮执行回调
    T-->>L: throw
    Note over C,T: 创建回调的 try/catch 已经离开当前调用栈
    L-->>L: uncaughtException 或默认退出
```

> **图 2**：定时器回调在下一轮事件循环执行，创建它的 `try/catch` 已经离开调用栈，异常只能逃逸到进程边界。

实验输出是“全局兜底收到异常，外层 try/catch 正常结束”，不是“外层 catch 接住了”。全局监听器改变了默认退出行为，因此只能证明异常逃逸到了进程级边界；它没有证明进程仍然安全。Node 官方文档明确警告，捕获 `uncaughtException` 后继续正常运行是不安全的，因为堆可能处于未知状态。生产做法应是：记录最少但足够的上下文，停止接收新工作，优雅关闭并交给 supervisor 重启；不要在监听器里继续处理新的 Agent 请求。

Promise 也有相同的边界：`await` 只能捕获当前 Promise 链上的 rejection。一个没有被返回或等待的 Promise，即便创建它的函数有 `try/catch`，失败也可能成为未处理 rejection。事件回调、流事件和 worker 消息都应在自己的入口建立错误边界。

![编译期穷尽检查 (Exhaustiveness Check)：never 类型守卫与漏处理拦截](../../../public/images/typed-error-union-exhaustive-switch.svg)

> **图 3**：可辨识联合配合 `never` 穷尽检查，把漏处理的分支变成编译期错误。

## §4 Result 把预期失败变成可分类的数据

Result 的价值不在于 TypeScript 会自动逼你读取返回值——TypeScript 不会阻止你忽略一个返回值；价值在于你不能在未收窄联合类型前直接读取 `value`，并且错误码可以进入重试策略：

```ts
// 可辨识错误码：恢复动作跟随错误数据一起返回
// 不变量：每个失败分支都必须带 kind，调用方不得用字符串匹配推断恢复动作
type ToolError =
  | { kind: "rate_limited"; retryAfterMs: number }
  | { kind: "invalid_input"; field: string }
  | { kind: "timeout"; elapsedMs: number };

// 成功或失败都放回返回值，而不是抛异常
type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ToolError };

const callTool = async (name: string): Promise<Result<{ data: string }>> => {
  if (name === "rate_limit") {
    return { ok: false, error: { kind: "rate_limited", retryAfterMs: 200 } }; // 预期失败不抛异常
  }
  return { ok: true, value: { data: "price: 100" } };
};

const step = async () => {
  const result = await callTool("rate_limit");
  if (!result.ok) { // 先收窄 ok，才能读取 error
    // 不变量：成功分支的 value 与失败分支的 error 互斥，收窄后才能访问
    if (result.error.kind === "rate_limited") return "retry-later"; // 按错误码决定恢复动作
    if (result.error.kind === "invalid_input") return `ask-for-${result.error.field}`;
    return "timeout-fallback";
  }
  return result.value.data;
};
```

`result.ok` 是可辨识字段，收窄后成功值和错误值各自可安全访问。相比一个 `error: string`，可辨识错误还把“如何恢复”留在数据里：限流可以读取等待时间，参数错误可以指出字段，超时可以记录耗时。Result 不会替你设计错误分类；分类过粗，调用方仍只能回到字符串匹配。

## §5 Result 不负责并发、取消与部分成功

工具循环常常并发调用多个工具。`Promise.all` 遇到第一个 rejection 就拒绝，但其他工作可能仍在运行；把所有调用先转成 Result，能够把业务失败收集起来，却仍然不能自动取消已经发出的网络请求：

```ts
// 不变量：Promise.all 只把失败转成数据，不会取消已经发出的请求
const results = await Promise.all([
  callTool("get-stock"),
  callTool("rate_limit"),
]);

const failures = results.filter((item) => !item.ok);
// 不变量：失败是数据，但是否取消、是否重试、是否允许部分成功仍由策略层决定
```

如果用户取消了 Agent，策略层应调用 `AbortController.abort()`，工具适配器也必须把 signal 传给实际 I/O；仅仅返回 `{ ok: false, kind: "cancelled" }` 不会停止已经占用的 socket、计时器或 worker。一个成熟的合同要同时回答：

- 哪些错误可重试，最多几次，退避由谁计算；
- 哪些并发结果允许部分成功，哪些必须整体失败；
- 取消是用户意图、超时还是进程关闭，指标如何区分；
- 错误日志是否带原始 prompt、凭据或个人数据，如何脱敏。

Result 解决的是传递形状，不是可靠执行的全部问题。

## §6 按层放好 throw 与 Result 的边界

一个实用的分层方式是：底层适配器把外部系统的预期失败归一成 Result；领域层根据错误码选择重试、降级或终止；HTTP、队列或 Agent runtime 的最外层把未预期的 throw 转成 5xx、失败事件或进程退出。

| 边界 | 预期失败 | 非预期错误 |
| --- | --- | --- |
| HTTP handler | 4xx/业务错误 DTO | 交给统一错误中间件并记录 requestId |
| 工具适配器 | `Result`，保留 retryable 与 cause 摘要 | `throw`，不伪装成工具返回 |
| 状态机 reducer | 明确的 `tool_error` 事件 | 非法转移直接抛出 |
| 进程入口 | 关闭与重启 | 不用 `uncaughtException` 继续接流量 |

> **表 2**：预期失败在各层归一为 Result，非预期错误留给最外层边界显形。

这和 Go 的 `error` 更接近：错误是返回值，调用方通常在同一行检查；Go 的 `panic` 也应保留给不可恢复的程序错误。TypeScript 没有强制所有 `Result` 被消费的编译器规则，因此要用 lint、代码审查和测试保证每个边界都做了 `ok` 收窄，不能把“有联合类型”误称为完整错误安全。

## §7 Result 在一次性脚本与纯内部错误上反而更贵

### 参数错误也要 throw 吗？

如果参数来自用户、模型或远程服务，它是预期输入失败，应返回可分类的 Result；如果参数违反了内部已经验证过的不变量，说明程序有 bug，更适合 throw 并让边界失败。

### `uncaughtException` 能不能记录后继续跑？

不应把它当恢复机制。它可以帮助测试或进程退出前写最后一条诊断，但堆状态可能已经不可信；生产应让 supervisor 负责重启，并通过幂等和持久化恢复未完成任务。

### Result 会不会让代码太啰嗦？

对一次性脚本可能会。对限流、重试、部分成功和可观测性都属于业务合同的 Agent 工具循环，显式字段通常比“每层都猜 catch 了什么”更便宜。可以用小型 `map`、`andThen` 帮助函数降噪，但不要隐藏错误分类。

## 总结与重点回溯

错误形状决定恢复责任。throw 适合表达程序错误，但沿调用栈传播，事件回调和未等待 Promise 可能越过原来的 catch；Result 适合表达预期失败，`ok + 可辨识错误码` 让重试、降级和用户反馈有数据基础。TypeScript 仍不会自动阻止你忽略 Result，也不会替调用方完成取消与脱敏。

- throw 只负责“此处发现了错误”，不定义状态全集、事件身份或重试预算。
- Result 把恢复动作留在失败数据里，但分类过粗就会退化为字符串匹配。
- `uncaughtException` 只应作为诊断或退出边界，不能用来证明进程可以继续安全服务。
- 并发、取消、部分成功、错误日志脱敏仍需独立合同；错误传递模型不是可靠执行的全部。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| throw 只适合程序错误 | 事件回调与未等待 Promise 会越过创建时的 catch | §2、§3 | 图 1、图 2、`result-vs-throw.ts` |
| Result 让预期失败可分类 | 未收窄 `ok` 前不能读取成功值；分类过粗会退化为字符串匹配 | §4 | 图 1、图 3、表 1 |
| 并发失败不等于取消 | 返回 cancelled 不会停止已占用的 socket、计时器或 worker | §5 | — |
| 分层边界各自归一错误 | 非预期 throw 必须由最外层转成 5xx、失败事件或退出 | §6 | 表 2 |
| `uncaughtException` 不用于恢复 | 堆状态可能不可信，重启交给 supervisor | §3、§7 | Node 官方文档 |

> **表 3**：五条判据把恢复责任压到错误形状上；任一条被绕过，错误处理都会退化成猜测。

下一步[《类型体操：写一次让编译器替你做 100 次检查》](/writing/typescript-type-gymnastics)继续追问：当 Result 和工具注册表越来越多时，哪些类型复杂度真的在防错，哪些只是把运行时问题藏到类型表达式里。

## 参考资料

- [Node.js：Process `uncaughtException`](https://nodejs.org/api/process.html#event-uncaughtexception)：未捕获异常的进程边界与继续运行风险。
- [TypeScript Handbook：Narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing.html)：可辨识联合与控制流收窄。
- [Go Blog：Working with Errors in Go 1.13](https://go.dev/blog/go1.13-errors)：Go 错误包装、检查与 `errors.Is/As`。
- [MDN：Promise.all](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all)：并发 Promise 的拒绝语义。
