---
title: "TypeScript 类型系统如何为 LLM 工具循环兜底"
description: "一篇以固定 seed、可运行的 LLM Agent 工具循环模拟为载体的 TypeScript 实战：工具调用 JSON 的运行时校验、Promise.all + 超时竞态、部分失败的类型化表达、never 穷尽检查。模拟输出可复现，但不冒充真实模型成功率或外部服务延迟。"
publishedAt: "2026-08-15"
updatedAt: '2026-12-06'
tags: ["TypeScript", "后端", "LLM", "Agent"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** 系列第一篇讲的是"TS 能减少写错的范围"，这篇把话接上：**并发编排中，类型系统不负责让代码跑得快，但负责让每一种失败都有一席之地**。以固定 seed 的 LLM Agent 工具循环模拟为例——模型返回的 JSON 工具调用是信任边界（先 `unknown` 再守卫）；并发执行用 `Promise.all` + 超时（注意：超时是竞态不是过滤器）；部分失败必须用可辨识联合占位（`{ok:true}|{ok:false}`），否则"成功一半"无法表达；`never` 穷尽检查把"新增工具忘了处理"变成编译错误。固定 seed 让本文输出可复现，但不证明真实模型成功率或外部服务延迟。

## 前言

把 LLM 工具调用写成 `JSON.parse` 加 `switch`，看起来和普通后端接口没有区别。真正的差别在于：输入来自一个不读你类型的模型，执行又是可能超时、部分失败的并发 I/O；类型标注如果不落在边界上，就只是注释。

本文用零依赖、固定 seed 的模拟把这条链路跑通，并把“哪一层负责收窄、哪一层负责表达失败、哪一层只负责记录”逐处标出。

> **核心命题卡**
> - **核心问题**：模型返回的工具调用是不可信输入，并发执行又会制造部分失败与超时竞态，类型系统如何让这些状态全部显式化？
> - **核心判断**：类型系统不提升吞吐，但能在边界把 `unknown` 收窄、把“成功一半”建模为可辨识联合，并用 `never` 把新增工具的遗漏变成编译错误。
> - **适用边界**：结论针对 TypeScript 的静态类型与 Promise 语义；固定 seed 模拟只证明管线可重放，不外推真实模型成功率或外部服务延迟。
> - **关键证据**：`experiments/ts-agent/main.ts`（固定 seed `20260817`、失败阈值 30%、超时 100ms）的本机输出——`timeout` 竞态与 `exploded` 两种失败各占一个，`ToolResult` 联合都能承接；raw 记录在 `evidence/typescript-llm-tool-loop/2026-08-17-local/`。

---

![TypeScript LLM 工具循环：类型系统收窄 (Type Guards)、并行编排与超时熔断](../../../public/images/typescript-llm-tool-call-loop-type-guards.svg)

> **图 1**：工具循环的三段信任边界——模型输出、并发执行与超时竞态，分别由运行时守卫、结果联合与取消信号承接。

## §1 工具循环里有两处信任边界

一个最简 Agent：模型（LLM）返回"要调什么工具"，你的代码执行工具，把结果拼回给模型。循环长这样：

```
# 不变量：模型输出在进入执行器之前始终被视为不可信输入
模型输出 JSON 工具调用 → 校验形状 → 并发执行 → 收集结果 → 再喂回模型
```

后端工程师常把这当成"解析 JSON，调函数"——两处陷阱：

1. **模型输出的 JSON 不是结构体**。Go 里 `json.Unmarshal` 到 struct 至少给你一个确定形状；TS 里 `JSON.parse` 给的是 `any`，模型可能输出 `missing field`、错误类型、甚至完全不是 JSON。这是第一道信任边界。
2. **工具是外部 I/O**。每次调用都可能慢、超时、爆炸。`Promise.all` 默认行为是"一个失败全部失败"——但 Agent 场景里**部分成功是常见且有用的结果**（3 个工具成功 1 个失败，模型可以选择重试失败的）。把"部分失败"表达进类型，是这篇的核心。



![TypeScript 自定义类型谓词 (is) 窄化：动态 ToolCall 强类型解析](../../../public/images/typescript-type-predicates-is-narrowing.svg)

> **图 2**：类型谓词把 `unknown` 逐字段收窄为 `ToolCall`，守卫失败即抛错，成功后才进入类型系统。

## §2 协议建模靠可辨识联合与运行时守卫

工具调用先定义成可辨识联合——这是系列[第一篇](/writing/typescript-pitfalls-for-go-backend-developers)强调过的模式，这里直接用于协议：

```ts
// 工具调用协议：用 kind 作为可辨识字段
// 不变量：kind 是唯一判别字段，载荷字段只在对应分支下合法
type ToolCall =
  | { id: string; kind: "lookup_order"; orderId: string }
  | { id: string; kind: "get_stock"; sku: string }
  | { id: string; kind: "cancel_order"; orderId: string };
```

`kind` 是判别字段。非法组合（没有 `kind`、`kind` 拼错、字段缺）在编译期不可构造——但模型不读你的类型，所以**解析端必须独立校验**：

```ts
function parseToolCall(raw: unknown): ToolCall { // 边界入口先收 unknown
  // 不变量：raw 通过全部 typeof 检查前，不得断言为 ToolCall
  if (typeof raw !== "object" || raw === null) { // 先排除非对象
    throw new Error(`not an object: ${String(raw)}`);
  }
  const o = raw as Record<string, unknown>; // 断言后每个字段仍要检查
  if (typeof o.id !== "string" || typeof o.kind !== "string") {
    throw new Error(`missing id/kind: ${JSON.stringify(raw)}`);
  }
  switch (o.kind) { // 按 kind 分支校验各自字段
    case "lookup_order":
      if (typeof o.orderId !== "string") throw new Error("orderId missing");
      return { id: o.id, kind: o.kind, orderId: o.orderId };
    default:
      throw new Error(`unknown kind: ${String(o.kind)}`);
  }
}
```

关键点：`raw as Record<string, unknown>` 之后**每一个字段都还要 typeof 检查**。`as` 只告诉编译器"相信我"，这一步才真正证明了形状。生产可用 zod 等 schema 库替代手写守卫，但原理不变——**边界处先 `unknown`，守卫后才进类型系统**。

## §3 三个并发坑都来自 Promise.all 的默认语义

工具之间互不依赖（调库存和查订单可以同时），直觉是并发：

```ts
// map 先创建全部 Promise，再由 Promise.all 统一等待
// 不变量：map 只负责创建任务，全部等待由 Promise.all 承担
const results = await Promise.all(calls.map((c) => runTool(c)));
```

三个坑，都要在类型里或流程中显式处理：

**坑一：`map` 不并发，`Promise.all` 才并发。** `calls.map((c) => runTool(c))` 立即创建全部 Promise（工具同时启动），`await` 等待全部完成。Go 里你要显式开 goroutine + WaitGroup；TS 里 `map 创建、all 等待`是两码事。

**坑二：所有 Promise 必须被等待或处理。** 漏一个，错误变成 unhandled rejection——进程可能直接崩，Go 里 goroutine panic 只是那个 goroutine。

**坑三：部分失败没有天然表达。** `Promise.all` 遇到第一个 rejection 就抛——其余工具的结果被丢弃。Agent 场景想要的是"成功的记录成功，失败的记录失败，全给模型"。这就是 `allSettled` 与自定义结果类型的用例：

```ts
// 成功与失败都显式建模，避免“成功一半”无法表达
// 不变量：每个工具结果都归一为 ToolResult，批量等待不会整体短路
type ToolResult = { ok: true; value: unknown } | { ok: false; error: string };

async function executeBatch(calls: ToolCall[], timeoutMs: number): Promise<ToolResult[]> {
  const pending = calls.map((call) => // 先为每个工具创建任务
    Promise.race([
      runTool(call),
      sleep(timeoutMs).then(() => ({ ok: false, error: "timeout" }) as ToolResult),
    ]),
  );
  return Promise.all(pending); // 等待全部竞态结果，不再整体短路
}
```

注意这里的两个设计：

- `ToolResult` 是可辨识联合（`ok` 判别），**"成功一半"成为一等公民**——调用方对每个结果都必须分流 `if (result.ok)`，忘了处理失败分支会怎样？`result` 类型是联合，`result.value` 只在 `ok:true` 分支可见——编译器逼你处理。Go 里两个返回值 `(val, err)` 也是同理，区别是 TS 把它做进类型。
- `Promise.all(pending)` 不再出现 rejection（每个已降级为 `ok:false`），所以全部结果安全到达。

## §4 超时是竞态，不会终止仍在运行的工具

上面 `Promise.race` 的超时实现有一个非常隐蔽的问题——它是**竞态**：`timeoutMs` 到了并不代表工具"真的停"：

```ts
// 超时只是一个竞态分支，不会中断仍在后台运行的工具
// 不变量：超时只改变返回结果，不终止仍在运行的 runTool
await sleep(timeoutMs).then(() => ({ ok: false, error: "timeout" }) as ToolResult),
```

- 工具函数 **不会被打断**：`sleep` 赢了 race，报告 timeout，但 `runTool` 仍在后台跑，最后结果被丢弃。对只读工具（查库存）尚可，对**写操作工具（取消订单）这是灾难**——你报告"超时"，用户重试，结果第一次调用其实成功了，订单被取消两次。
- 正确姿势是 `AbortSignal`（`AbortSignal.timeout()`）贯穿到底层 I/O，让真正的取消能传播；或至少给写入类工具加幂等键。

这个坑不是理论——在固定 seed 的本演示中（timeoutMs=100，工具延迟模拟为 50–130ms）会出现：

```
# 不变量：同一轮的每个调用各自独立结算，超时只让该调用失败
── round 1
  c1 lookup_order → FAIL timeout
  c2 get_stock → ok {"available":12}
```

在这次固定 seed 中，`lookup_order` 的模拟延迟赢了 timeout 竞态，而 `get_stock` 先完成。真实 Agent 循环里，这会让模型把“仍在后台运行的工具”误判为失败并开始降级流程。

## §5 结果回喂靠联合类型与 never 穷尽检查兜底

主循环把每轮结果拼回给模型。到了这一步，类型仍然在兜底：

```ts
// rounds：模拟模型两轮给出的工具调用（实验中是固定脚本，真实场景来自 LLM 输出）
const rounds: unknown[][] = [
  [
    { id: "c1", kind: "lookup_order", orderId: "A-100" },
    { id: "c2", kind: "get_stock", sku: "SKU-9" },
  ],
  [{ id: "c3", kind: "cancel_order", orderId: "A-100" }],
];

// never 穷尽：给每个工具定一个成本定额，新加工具类型而忘记补分支 = 编译错误
// 不变量：toolCost 必须覆盖 ToolCall 的全部 kind，否则 default 无法收窄为 never
function toolCost(call: ToolCall): number {
  switch (call.kind) {
    case "lookup_order":
      return 2;
    case "get_stock":
      return 1;
    case "cancel_order":
      return 5;
    default:
      return assertNever(call); // 若 ToolCall 加新 kind，此处编译报错
  }
}

async function agentLoop(maxRounds: number, timeoutMs: number) {
  for (let round = 0; round < maxRounds && round < rounds.length; round++) {
    const calls = rounds[round].map(parseToolCall);
    const budget = calls.reduce((sum, c) => sum + toolCost(c), 0);
    console.log(`round ${round + 1} 预算=${budget}`);
    const results = await executeBatch(calls, timeoutMs);

    const allOk = results.every((r) => r.ok);
    const message = allOk
      ? "全部成功，收尾"
      : round === 0
        ? "补一轮重试"
        : "告诉用户部分失败，结束";

    console.log(`${message} (${results.filter((r) => r.ok).length}/${results.length} ok)`);
  }
}

await agentLoop(2, 100);
```

`assertNever(call)` 的 default 分支是关键：`ToolCall` 联合只有一个判别 `kind`，switch 覆盖全部三个 kind 后，`call` 在 default 里被收窄为 `never`——于是 `assertNever` 接受它编译通过。**将来加第四个工具（如 `{kind:"refund"}`）而忘记在 `toolCost` 补分支，default 里 `call` 不再是 `never`，编译直接报错**。Go 里你靠 type switch 的覆盖与手写注释；TS 里这是硬约束。

三个编译器在这里强制的事：

1. **`results` 的元素是联合**：访问 `r.ok ? r.value : r.error` 才合法；把 `ToolResult` 当纯 `unknown` 序列化给模型，模型收不到失败原因。
2. **穷尽检查**：`ToolResult` 只有两个分支，`if (r.ok)` 就够；但若以后给 `ToolResult` 加第三个分支（如 `{ok:"retry"}`），所有 `if (r.ok)` 处立即报错——新增失败类别 = 全流程重新审查。
3. **`unknown` 端口的纪律**：模型回喂处，把 `ToolResult[]` 序列化前要脱敏——工具值里可能夹带内部字段（Go 背景：序列化结构体时漏 `json:"-"` 的同类问题），类型不帮你裁剪，见系列第一篇的"结构化赋值不会删除多余字段"。

## §6 固定 seed 输出可复现，但不可外推

完整可运行代码在 `experiments/ts-agent/main.ts`（零依赖：`tsc --strict` + `node`，模拟模型按脚本返回工具调用，固定 seed 为 `20260817`，失败阈值为 30%，超时 100ms）。本机一次固定输出：

```
# 不变量：固定 seed 与固定超时下，轮次、预算消耗与失败集合必须逐字可复现
── round 1
  预算消耗：lookup_order=2 get_stock=1（合计 3）
  c1 lookup_order → FAIL timeout
  c2 get_stock → ok {"available":12}
  模型：补一轮重试
── round 2
  预算消耗：cancel_order=5（合计 5）
  c3 cancel_order → FAIL tool cancel_order exploded
  模型：告诉用户部分失败，结束
done
```

这一轮两个失败形态各占一个：`timeout`（竞态误报）与 `exploded`（工具真炸）——都在类型里显式占位，模型能区分"还没完成"与"出错了"。固定 seed 只证明这份模拟管线的输出可重放，不证明真实模型 30% 失败率或线上工具延迟。两种形态、三种结果，`ToolResult` 联合都接得住：**失败不是异常，是数据**。

## 总结与重点回溯

Agent 工具循环把系列第一篇的语法点串成了生产代码：信任边界（`unknown` + 守卫）、协议建模（可辨识联合）、并发编排（`Promise.all` / `race`）、失败建模（`ToolResult` 联合 + 穷尽检查）。类型系统在这里的职责不是"让代码跑得快"，而是**让每一种可能的结果都有人处理**——包括"一半成功一半失败"这种 Go 的 `(val, err)` 二元组表达不了的形状。

下一步：把 `AbortSignal.timeout` 从"竞态降级"换成真取消（将 `AbortSignal` 传入实际 I/O），并给写工具加幂等键；然后参考 zod 的 `z.discriminatedUnion` 重写 `parseToolCall`，你会看到运行时校验与类型定义在 schema 库里如何合二为一。固定模拟的 raw 与环境记录在 `evidence/typescript-llm-tool-loop/2026-08-17-local/`。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 模型 JSON 先收窄为 `unknown` 再逐字段守卫 | 仅覆盖已声明 `kind`；未知 `kind` 直接拒绝 | §2 | 图 2 |
| 批量执行由 `Promise.all` 统一等待 | 单个工具 rejection 会短路整批结果 | §3 | 代码片段 `executeBatch` |
| 部分失败用 `ToolResult` 可辨识联合表达 | 调用方必须对 `ok` 分支逐一处理 | §3、§5 | 图 1 |
| 超时只产生竞态分支，不终止底层工具 | 写操作需 `AbortSignal` 或幂等键兜底 | §4 | 图 1、固定 seed 输出 |
| `never` 穷尽检查把新增工具遗漏变成编译错误 | `switch` 必须覆盖 `ToolCall` 的全部 `kind` | §5 | 代码片段 `toolCost` |
| 固定 seed 输出可复现 | 不代表真实模型成功率或线上工具延迟 | §6 | `evidence/typescript-llm-tool-loop/2026-08-17-local/` |

> **表 1**：六项类型兜底判据各自的成立前提与失效边界，末行同时给出本文证据可外推的范围上限。

## 参考资料与运行时校验延伸

- [MDN：Promise.all](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all)：任一 Promise reject 时的组合语义。
- [MDN：Promise.allSettled](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled)：收集部分成功与部分失败。
- [Node.js：AbortSignal.timeout](https://nodejs.org/api/globals.html#abortsignaltimeoutdelay)：用 signal 表达超时取消边界。
- [Zod：Discriminated unions](https://zod.dev/api#discriminated-unions)：运行时解析与可辨识联合的对应关系。
- [TypeScript Handbook：Narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing.html)：可辨识联合与 `never` 穷尽检查的类型基础。
