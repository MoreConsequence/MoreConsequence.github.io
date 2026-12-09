---
title: "泛型注册表、模板字面量与编译期类型守卫"
description: "Agent 工具注册表是 TypeScript 类型体操的真实战场：泛型让工具名与参数类型绑定，模板字面量约束事件格式，条件类型提取名字，类型守卫把外部字符串收窄。文章也明确类型会在运行时消失，解释 satisfies、as 断言和 schema 校验各自的边界。"
publishedAt: "2026-08-16"
updatedAt: "2026-12-08"
tags: ["TypeScript", "类型体操", "泛型"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** [《错误处理：throw 是长臂，Result 是管道》](/writing/typescript-errors-result-throw)使用了泛型 Result，这篇把“复杂类型什么时候值得维护”落到 Agent 工具注册表。**泛型推导能把工具名和参数类型绑定，模板字面量类型能约束已知事件格式，条件类型能从字面量中提取信息，类型守卫能把运行时字符串重新收窄。**

实验 `experiments/ts-type-gymnastics/` 用 `@ts-expect-error` 证明 `callTool("get_stock", { symbol: 42 })` 编译不过；但这些类型不会验证外部 JSON，也不会在运行时存在，所以必须用 schema 或手写解析器守住边界。类型体操的收益到“防止一个具体错误”为止，再深就是维护成本。

## 前言

Agent 工具注册表把工具名、参数形状与执行函数绑在同一个对象上，是 TypeScript 类型体操少有的高回报场景。工具越多，手写联合类型越容易漏项，调用名与参数也越容易脱钩。

本文用一个最小注册表说明泛型、模板字面量、条件类型和类型守卫各自能防住什么，再划出它们必须让位给运行时校验的边界。结论不追求类型技巧的深度，而是判断某段类型表达式是否值得长期维护。

> **核心命题卡**
> - **核心问题**：怎样让工具名与参数类型在编译期保持关联，同时不把静态类型误当成运行时验证？
> - **核心判断**：泛型注册表加 `satisfies` 能在保留字面量信息的前提下检查结构；模板字面量与条件类型只约束源码字面量；类型守卫负责把运行时字符串接回编译期联合；外部数据仍必须经过 schema 解析。
> - **适用边界**：工具来自内部静态注册表且不被动态修改时成立。工具来自外部配置、HTTP、数据库或模型输出时，类型断言不能替代校验，必须先在信任边界解析。
> - **关键证据**：`experiments/ts-type-gymnastics/` 的 `@ts-expect-error` 断言——`callTool("get_stock", { symbol: 42 })` 编译失败、删除注释后报 `number` 不能赋给 `string`；运行时 demo 打印两个合法调用（TypeScript 5.9.3，`tsc --noEmit`）。

---

![TypeScript 类型体操实战：注册表模式 (Registry Pattern)、模板字面量与编译期安全守卫](../../../public/images/typescript-type-gymnastics-template-literal-registry.svg)

> **图 1**：工具注册表把工具名、参数与执行函数收敛到单一来源，调用端通过泛型索引推导参数；运行时边界仍由类型守卫与 schema 承接。

## §1 注册表是泛型推导最值得落地的场景

如果工具名、参数和执行函数分别维护，新增一个工具要改多个联合类型和分支。把工具定义作为唯一来源，调用函数可以从工具名推导参数：

```ts
// 工具定义是唯一来源：工具名与参数形状都从这里推导
const tools = {
  get_stock: {
    name: "get_stock",
    // 每个 run 的入参形状不同，无需再单独维护一份联合类型
    run: ({ symbol }: { symbol: string }) => `price(${symbol})=100`,
  },
  create_order: {
    name: "create_order",
    run: ({ userId, items }: { userId: number; items: number[] }) =>
      `order ${userId}:${items.join("+")}`,
  },
  // satisfies 只检查最低结构，不把具体 key 宽化成 string
} satisfies Record<string, { name: string; run: (args: never) => string }>;

type Tools = typeof tools;
type ToolName = keyof Tools; // "get_stock" | "create_order"
// 不变量：ArgsOf<N> 与 ToolName 同源于 Tools，新增工具只改注册表，不改调用签名。
type ArgsOf<N extends ToolName> = Parameters<Tools[N]["run"]>[0]; // 取对应 run 的第一个参数

const callTool = <N extends ToolName>(name: N, args: ArgsOf<N>) => {
  const tool = tools[name];
  // 不变量：args 已由 ArgsOf<N> 约束；as never 只在此封闭注册表内成立，不用于外部数据。
  return tool.run(args as never);
};
```

这里有三个值得写进评审意见的细节：

1. `satisfies` 检查注册表满足最低结构，但保留了 `get_stock`、`create_order` 这些字面量 key；直接写 `: Record<string, ...>` 往往会把信息宽化。
2. `ArgsOf<N>` 从对应 `run` 的第一个参数推导形状，调用名和参数不会脱钩。
3. `args as never` 是一个局部的不安全接缝：TypeScript 在泛型索引后无法证明每个具体函数都接受同一个参数类型。它只能出现在注册表已经通过同一结构检查、且没有动态修改的地方；如果工具来自外部配置，不能靠这个断言当作运行时验证。

实验用 TypeScript 5.9.3 执行 `tsc -p experiments/ts-type-gymnastics/tsconfig.json --noEmit`，错误调用由 `@ts-expect-error` 消费；删除错误注释后，编译器会报 `number` 不能赋给 `string`。运行时 demo 则打印两个合法调用，说明编译期合同和运行时行为分别被验证。

## §2 satisfies、类型注解与 as 断言不是一回事

三种写法的风险不同：

| 写法 | 做了什么 | 保留字面量信息 | 失败时机 |
| --- | --- | --- | --- |
| `const x: Shape = value` | 要求值可赋给 `Shape` | 可能被宽化 | 编译期拒绝 |
| `const x = value satisfies Shape` | 检查形状但保留推导结果 | 通常保留 | 编译期拒绝 |
| `const x = value as Shape` | 告诉编译器“相信我” | 取决于断言 | 可能完全不检查 |

> **表 1**：类型注解、`satisfies` 与 `as` 在结构检查、字面量保留和失败时机上的差异。

`satisfies` 不是运行时 schema。下面的 JSON 即使通过了 `unknown` 到 `ToolCall` 的断言，数据仍可能没有 `name` 或把 `symbol` 写成数字：

```ts
type ToolCall = { name: "get_stock"; args: { symbol: string } };

const fromNetwork = JSON.parse('{"name":"get_stock","args":{"symbol":42}}') as ToolCall;
// 不变量：as 只改变编译期视图，不校验运行时字段；进入业务前必须由 schema 解析。
// 编译器相信断言；运行时没有任何校验，fromNetwork.args.symbol 实际是 number。
```

这个反例是类型体操的边界：编译器只能检查它看到的静态值，不能替你检查网络、数据库、模型输出或消息队列。入口仍应走[《接口不是运行时验证：TypeScript 的 zod 三合一》](/writing/typescript-interface-schema-zod)中讨论的 schema，体操负责让已验证的数据在进程内保持关联。

## §3 模板字面量只约束源码字面量，约束不到外部字符串

Agent 事件常用字符串表示，例如 `tool:get_stock:start`。模板字面量类型可以检查写在源码里的格式：

```ts
// 不变量：ToolEvent 只约束源码字面量；运行时 string 必须先解析前缀、分隔符与白名单。
type ToolEvent = `tool:${string}:${string}`;

const valid: ToolEvent = "tool:get_stock:start";
// @ts-expect-error 前缀不符合事件合同
const invalid: ToolEvent = "event:get_stock";

type ExtractTool<E extends string> =
  E extends `tool:${infer Tool}:${string}` ? Tool : never;

type StockTool = ExtractTool<"tool:get_stock:start">; // "get_stock"
type NotAnEvent = ExtractTool<"event:whatever">;       // never
```

它解决的是拼写和格式错误，不是协议解析。`const incoming: string` 即使内容是 `tool:get_stock:start`，仍然只是 `string`；要让它成为 `ToolEvent`，必须先检查前缀、分隔符数量、工具名白名单和动作白名单。否则直接 `as ToolEvent` 只是把错误从编译器隐藏到运行时。

模板字面量也有可读性边界。格式越来越多时，`tool:${string}:${string}:${string}:${string}` 只会产生一个难以解释的类型；这时用对象联合表达 `type/name/action/payload`，通常比继续扩展字符串更容易记录字段级错误。



![模板字面量类型递归解析：SQL/URL 路由参数编译期 AST 模式匹配](../../../public/images/template-literal-parser-ast-recursion.svg)

> **图 2**：模板字面量与条件类型在编译期匹配字符串结构；它约束的是源码字面量，运行时输入仍需解析与白名单校验。

## §4 类型守卫把运行时名称重新接回注册表

从配置、HTTP 或模型输出读到的工具名都是 `string`。类型守卫把运行时检查和编译器收窄连接起来：

```ts
const toolsRegistry = ["get_stock", "create_order"] as const;
type KnownTool = (typeof toolsRegistry)[number];

const isKnownTool = (name: string): name is KnownTool =>
  (toolsRegistry as readonly string[]).includes(name);
// 不变量：isKnownTool 为 true 时 name 收窄为 KnownTool；它只证明名字属于白名单，不证明参数匹配。

const route = (name: string) => {
  if (!isKnownTool(name)) return { ok: false as const, error: "unknown tool" };
  // 此处 name 已经是 "get_stock" | "create_order"。
  return { ok: true as const, name };
};
```

不要用 `name in toolsRegistry` 代替 `includes`：`in` 检查的是数组属性名（例如 `"0"`、`"length"`），不是元素值。实验 `literal.ts` 同时验证模板字面量、条件类型和运行时 `includes` 分支，输出“已知工具/未知工具被拦截”。

对于真正的工具调用，守卫还不够。它只证明名字属于集合，不能证明参数与名字匹配；应当先按名字找到对应 schema，再解析参数，最后调用已推导的函数。类型系统可以让这三步之间保持关联，但不能跳过第二步。

## §5 泛型复杂度有三种可观察的税

类型表达式开始影响工程时，关注的不是字符数，而是它对反馈和维护的影响：

- **报错税**：`Parameters<Tools[N]["run"]>[0]` 出错时，开发者需要读一串嵌套泛型才能知道是参数还是工具名错。用 `ArgsOf`、`ToolName` 等别名拆开，让错误落到领域词汇。
- **推导税**：数组、对象和回调稍微加上可变性，字面量可能被宽化，泛型推导就会退化成 `string` 或 `unknown`。把 `as const`、`satisfies` 和显式边界放在注册处，不要在每个调用点补断言。
- **编译税**：递归条件类型、大型联合和模板字面量组合会增加类型检查时间，也可能让 IDE 失去响应。类型方案应在真实项目规模下测 `tsc` 时间，而不是只在两个工具的 demo 中看起来优雅。

一条可执行的停止线是：类型表达式防住了一个可复现的错误，就先停；如果只能证明类型系统本身很强，却不能减少运行时校验、测试或线上事故，应该退回普通类型、schema 或运行时函数。

## §6 编译期推导与运行时反射必须分开

Go 的泛型适合表达容器和算法约束，接口与类型 switch 适合运行时分派；字符串格式通常由解析器或 regexp 验证。TypeScript 的模板字面量和条件类型能在源码字面量层面提供更细的约束，但代价是类型信息会在编译后消失，跨边界数据仍需运行时校验：

| 需求 | 编译期能力 | 运行时仍需做的事 |
| --- | --- | --- |
| 工具名与参数绑定 | 泛型索引、`ArgsOf` | 根据外部 name 选择 schema |
| 事件格式 | 模板字面量、`infer` | 解析未知字符串并拒绝畸形输入 |
| 工具白名单 | `keyof`、字面量联合 | `includes` 或对象查找 |
| 参数字段 | 结构类型 | JSON 类型、范围、权限与业务不变量 |

> **表 2**：四类需求中编译期能力与运行时责任的划分，编译期只覆盖源码内的类型关系。

这也是为什么“类型体操让错误根本进不了运行时”只能对源码中的错误成立；网络和模型输出不在编译器的视野里。

## §7 类型表达式只该防住可复现的具体错误

### `as const` 越多越安全吗？

不一定。它能保留字面量并把属性变成只读，但不能验证动态数据；滥用会让后续更新困难。只在值本身就是静态注册表、且不可变性是合同的一部分时使用。

### 条件类型能不能代替 schema？

不能。条件类型只计算类型，不读取运行时字节。它适合从已验证的类型中提取关系，schema 负责检查未知输入并返回错误。

### 一个工具注册表应该直接上复杂框架吗？

先用 `satisfies + keyof + 参数推导 + runtime schema` 写出最小合同。只有当并行状态、插件生命周期、版本兼容或大量工具让这套基础设施出现重复时，才评估库；库不能消除运行时边界。

## 总结与重点回溯

- 泛型注册表能让工具名和参数类型保持关联，`satisfies` 能在保留字面量信息的同时检查结构。
- 模板字面量与条件类型适合约束源码中的事件格式；外部字符串仍必须解析，不能靠断言冒充验证。
- 类型守卫把运行时白名单检查接回编译器，但参数 schema、授权和业务不变量仍是运行时责任。
- `as never`、深层条件类型和大型联合都是明确的维护成本；先证明它们防住了具体错误，再决定是否值得保留。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 泛型注册表让工具名与参数保持关联 | 注册表静态且不动态修改 | §1 | 图 1、代码块 |
| `satisfies` 检查结构并保留字面量 | 值本身是静态注册表 | §2 | 表 1 |
| 模板字面量与条件类型约束源码格式 | 外部字符串必须先解析 | §3 | 图 2 |
| 类型守卫把运行时名称收窄为联合 | 只证明名字属于白名单 | §4 | 代码块 |
| 类型复杂度需要可执行的停止线 | 未防住具体错误即退回普通类型 | §5 | 列表 |

> **表 3**：全文判据、成立边界与对应正文位置的索引。

下一步是系列终篇[《Agent 生产化：从脚本到服务的最后一段》](/writing/typescript-agent-production)：类型合同完成后，如何面对并发请求、幂等、预算、观测和真实故障，而不是停在一个编译通过的 demo。

## 参考资料

- [TypeScript Handbook：Generics](https://www.typescriptlang.org/docs/handbook/2/generics.html)：泛型约束与推导。
- [TypeScript Handbook：Template Literal Types](https://www.typescriptlang.org/docs/handbook/2/template-literal-types.html)：模板字面量类型与字符串组合。
- [TypeScript Handbook：Conditional Types](https://www.typescriptlang.org/docs/handbook/2/conditional-types.html)：条件类型与 `infer`。
- [TypeScript 4.9：The `satisfies` Operator](https://devblogs.microsoft.com/typescript/announcing-typescript-4-9/#the-satisfies-operator)：`satisfies` 的设计动机与示例。
- [TypeScript Handbook：Utility Types](https://www.typescriptlang.org/docs/handbook/utility-types.html)：`Parameters` 等工具类型。
