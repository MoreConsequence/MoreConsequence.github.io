---
title: "DTO 与脱敏是数据出口的第二道边界"
description: "Omit<User, 'passwordHash'> 只改变编译期视图，不会改变运行时对象。实测同一对象直接序列化仍带出敏感字段；显式 DTO 构造才会裁剪。文章进一步把数据库、API、日志和 Agent prompt 的出口拆开，给出嵌套脱敏、版本化和失败测试的边界。"
publishedAt: "2026-08-16"
updatedAt: '2026-12-06'
tags: ["TypeScript", "后端", "安全", "DTO"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** 系列第一篇[《给 Go 后端开发者的 TypeScript 语法避坑指南》](/writing/typescript-pitfalls-for-go-backend-developers)说过，类型不会替后端完成数据脱敏。

这篇把边界落到可运行实验：`Omit<User, "passwordHash" | "internalNotes">` 只改变编译期视图，`JSON.stringify` 仍会输出运行时对象里的全部字段；显式 DTO 构造才真正把 127B 的泄露对象缩到 47B。

**入口 schema 决定“能进什么”，出口 DTO 决定“能走什么”，数据库行、API 响应、日志和 Agent prompt 还必须分别拥有自己的白名单。** `structuredClone` 只复制全部字段，不是脱敏工具。

---

## 前言

上一篇把入口 schema 的运行时校验讲清楚；这一篇处理相反方向的问题：一个已经通过校验的领域对象，离开当前边界时应该带走哪些字段。

TypeScript 的类型系统只存在于编译期。任何进入 `JSON.stringify`、日志管道或模型上下文的值，都会按运行时属性被完整读取。脱敏因此不是类型标注问题，而是出口构造问题；下面用仓库里的可运行实验拆开数据库行、公开 API、日志与 Agent prompt 四个出口。

> **核心命题卡**
> - **核心问题**：`Omit`、`Pick` 与类型断言能否承担运行时脱敏和数据出口控制
> - **核心判断**：类型只约束调用方视图，脱敏必须由显式白名单 DTO 在运行时完成，且每个出口独立建模
> - **适用边界**：单进程 TypeScript/Node 的序列化、日志与模型上下文出口；不覆盖数据库列级权限、网关侧脱敏与分布式追踪采样
> - **关键证据**：`experiments/ts-dto-boundary/main.ts` 的固定输入对照——直接序列化与 `Omit` 视图均为 127B，显式 DTO 为 47B，且 `passwordHash`、`internalNotes` 不再出现在输出中。

![TypeScript DTO 数据出口边界：类型擦除真相 vs 运行时字段过滤与脱敏](../../../public/images/typescript-dto-desensitization-field-masking.svg)

> **图 1**：编译期类型视图与运行时字段裁剪是两条路径，`Omit` 只改前者，脱敏必须落在序列化前的显式构造。

## §1 Omit 删除类型成员，不删除运行时属性

下面的代码来自 `experiments/ts-dto-boundary/main.ts`，不是伪代码：

```ts
// 领域对象包含敏感字段
type User = {
  id: number;
  name: string;
  email: string;
  passwordHash: string;
  internalNotes: string[];
};

// 运行时对象仍然带着全部字段
const user: User = {
  id: 1,
  name: "Ada",
  email: "ada@example.com",
  passwordHash: "$2b$10$abcdefghijklmnopqrstuv",
  internalNotes: ["fraud-review"],
};

type PublicUser = Omit<User, "passwordHash" | "internalNotes">; // 只改变编译期可见性
const asPublic: PublicUser = user; // 没有创建新对象，仍指向同一个引用

// 不变量：asPublic 与 user 指向同一对象，序列化结果必须逐字段一致
console.log(JSON.stringify(asPublic)); // 输出仍包含敏感字段
```

`asPublic.passwordHash` 在 TypeScript 中不可访问，但 `asPublic` 与 `user` 指向同一个运行时对象。`JSON.stringify` 遍历的是对象实际拥有的可枚举属性，不读取 `.d.ts` 或编译器内部的类型信息。实验输出的两行 JSON 完全相同；敏感字段没有被“类型擦除”。

这也是 `Pick`、接口继承和类型断言经常造成的错觉：它们可以限制调用方如何使用一个值，却不会自动创建一个新对象。只要数据进入了序列化、日志、消息队列或模型上下文，就必须回到运行时构造。



![DTO 自动化脱敏流水线：TypeScript 装饰器与 AST 元数据字段掩码](../../../public/images/dto-ast-transformer-decorator-pipeline.svg)

> **图 2**：装饰器与 AST 元数据可以把字段掩码自动化，但最终产物仍是运行时构造的 DTO，不是类型系统本身。

## §2 一个领域对象需要按出口拆成多份 DTO

数据库行、领域对象、公开 API、内部日志和模型上下文的字段需求不同。把它们都叫 `User`，然后在调用点使用 `Omit`，会让“这个字段能不能离开当前边界”变成约定而不是代码：

```mermaid
flowchart LR
    %% 不变量：三条出口各自构造字段集合，任一出口扩张都不得改变其他出口的白名单
    row[数据库行] --> domain[领域对象]
    domain --> api[toPublic 白名单]
    domain --> log[toAuditLog 脱敏]
    domain --> tool[toModel 白名单]
    api --> client[API 客户端]
    log --> observability[日志与追踪]
    tool --> prompt[模型上下文]
```

> **图 3**：同一领域对象按出口拆成 API、日志与模型三条白名单路径，安全边界由各自构造器承担，而不是由共享的 `User` 名称承担。

三个出口不能共用一份 DTO：

| 出口 | 可以包含 | 必须禁止 | 额外约束 |
| --- | --- | --- | --- |
| 公开 API | 客户端完成页面所需字段 | 密码哈希、内部风控、租户隔离字段 | 版本兼容、授权范围 |
| 日志/追踪 | 请求 ID、结果分类、耗时 | token、原始请求体、完整 PII | 可检索、可留存、可删除 |
| Agent prompt | 完成当前工具任务的最小事实 | 凭据、无关客户数据、内部评分 | 最小上下文、注入隔离、不可撤回 |

> **表 1**：三个出口的字段权限与约束不同，共用一份 `User` DTO 会把安全边界降级为调用约定。

“领域对象能读到”不等于“每个出口都能带走”。出口越多，越不应该依赖一个模糊的 `User` 名称表达安全边界。

## §3 显式构造 DTO 同时收紧字段面与体积

白名单 DTO 的优点不是代码更短，而是每个字段都必须在构造函数里出现：

```ts
type PublicUser = Pick<User, "id" | "name" | "email">; // 白名单：只允许这三个字段

// 不变量：toPublic 的返回对象只含 id/name/email，且不与领域对象共享内部引用
const toPublic = (u: User): PublicUser => ({ // 逐字段构造新对象
  id: u.id,
  name: u.name,
  email: u.email,
});

const safe = JSON.stringify(toPublic(user)); // 序列化后的对象已被裁剪
```

本机实验在固定输入下得到：直接序列化与 `Omit` 视图都是 127B，显式 DTO 是 47B。这里的 2.7 倍只是这个输入的序列化体积差，不是通用性能结论；更重要的证据是 `passwordHash` 和 `internalNotes` 不再出现在输出里。字节数可以帮助发现异常，但不能替代字段级断言。

因此测试不应只断言响应状态码，还应断言敏感字段缺席：

```ts
// 不变量：公开出口的序列化结果不得出现 passwordHash 或 internalNotes
const body = JSON.stringify(toPublic(user)); // 序列化出口 DTO
if (body.includes("passwordHash") || body.includes("internalNotes")) { // 断言敏感字段没有泄露
  throw new Error("public DTO 包含禁止字段");
}
```

生产代码可以用 schema 的 `.pick()` 或专门的序列化层减少手写重复，但仍要保留“允许哪些字段”的显式清单。黑名单 `delete value.passwordHash` 更容易在新增敏感字段时失效：新字段默认会泄露，白名单则默认不外发。

## §4 嵌套对象、数组与分页必须逐层构造

浅拷贝不是出口：

```ts
// 不变量：浅拷贝与深拷贝都只复制属性，不减少属性集合
const copy = { ...user };       // 顶层的 passwordHash 仍然存在
const cloned = structuredClone(user); // 深拷贝，但所有字段仍然存在
```

`structuredClone` 解决的是引用隔离与可克隆性，不解决“哪些字段可以离开边界”。嵌套数据要逐层构造，数组也要明确单项 DTO：

```ts
// 嵌套结构也要定义独立出口
// 不变量：嵌套 DTO 逐层重建，数组元素也必须是白名单形状
type PublicOrder = {
  id: string;
  customer: { email: string };
  items: Array<{ sku: string; quantity: number }>;
};

// 逐层构造，不要把内部对象直接展开
const toPublicOrder = (order: InternalOrder): PublicOrder => ({
  id: order.id,
  customer: { email: order.customer.email },
  items: order.items.map((item) => ({ sku: item.sku, quantity: item.quantity })),
});
```

上面的 `InternalOrder` 省略了领域无关字段，因此示例只展示出口形状；真实实现应让它成为仓库中可导入的类型，并为 `items` 为空、字段缺失和数量越界写测试。分页响应还要把 `items` 和 `nextCursor` 分开建模，不能把数据库查询结果原样返回。

## §5 进入模型上下文的数据不可撤回，必须最后构造

API 泄露通常还能通过撤回、轮换凭据或修复序列化器止损；数据一旦进入模型上下文，就已经被消费，并可能出现在模型输出、追踪记录或后续工具参数中。实验构造了带有 `passwordHash`、`riskScore` 和 `flagged` 的工具结果，直接序列化时它们全部进入上下文。

```ts
// 工具返回的完整内部值
type ToolValue = {
  orderId: string;
  status: string;
  customer: { id: number; email: string; passwordHash: string };
  internal: { riskScore: number; flagged: boolean };
};

type ToolResult = { ok: true; value: ToolValue };
// 只给模型看的最小视图
type ModelToolResult = {
  ok: true;
  value: { orderId: string; status: string; customerEmail: string };
};

// 显式裁剪后才允许进入 prompt
// 不变量：进入模型上下文的值只保留 orderId/status/customerEmail，不含密码哈希与风控分
const toModel = (r: ToolResult): ModelToolResult => ({
  ok: r.ok,
  value: {
    orderId: r.value.orderId,
    status: r.value.status,
    customerEmail: r.value.customer.email,
  },
});
```

这里的 DTO 还不等于授权：`toModel` 只能证明字段被裁剪，不能证明当前 Agent 有权读取这个订单。正确顺序应是“先检查租户和资源权限，再读取最小领域数据，最后为当前工具任务构造模型 DTO”。不要为了方便先把完整对象放进 prompt，再指望系统提示词让模型忽略敏感字段。

## §6 出口合同靠版本化与反例测试维护

DTO 的难点会在字段迭代时出现。新增 `riskLabel` 后，白名单 API 不会自动外发它，但日志 DTO 可能需要它，模型 DTO 可能永远不应该看到它。建议把每个出口视为独立合同：

- 公开 API 用 `PublicUserV1`、`PublicUserV2` 或明确的 schema 版本，避免客户端被隐式加字段影响。
- 日志保留稳定的 `requestId`、错误码和耗时，原始输入使用字段级脱敏或摘要，不记录完整 token 和凭据。
- Agent 工具结果区分“给模型的视图”和“给审计系统的视图”；后者可以保留更多证据，但仍需权限、留存周期和删除策略。
- 对每个出口加入反例测试：新增敏感字段、嵌套敏感字段、空数组、未知额外字段都不能绕过白名单。

这也是为什么仅有 `npm test` 的内容构建通过不能证明安全：站点能编译只说明 Markdown 和 React 合法，不说明实验中的序列化路径或生产 API 的字段合同已经被验证。

## §7 DTO、schema 与序列化器分工明确，不能互相替代

### `zod.pick()` 能替代 DTO 吗？

它可以把运行时校验和输出形状绑定起来，减少手写错误；但 `.pick()` 仍然需要明确列出允许字段，而且要确认 schema 的输入输出方向。它不能自动解决授权、日志留存和模型上下文最小化。

### 直接 `delete` 敏感字段为什么不够？

黑名单对新增字段不安全，也可能因为共享引用修改了领域对象。白名单构造返回新对象，默认拒绝未来字段；性能敏感时可以优化实现，但要保留同样的字段合同。

### 只把密码哈希删掉就够了吗？

不够。内部备注、租户 ID、风控分数、访问 token、精确地址和原始错误堆栈都可能是敏感数据。脱敏清单应由出口目的、授权范围和留存策略决定，而不是只盯着一个字段。

## 总结与重点回溯

类型视图不是运行时出口。`Omit`、`Pick` 和类型断言改变的是编译期可见性，不会裁剪对象；真正被序列化、写入日志或放进模型上下文的，始终是运行时属性。`structuredClone` 只负责复制，不负责脱敏，嵌套对象、数组与分页元数据都要逐层构造并测试。

白名单 DTO 同时收紧字段泄露面与输出体积，本文固定输入下的 127B 对 47B 只是该输入的序列化体积差，不应外推成通用性能结论。API、日志和 Agent prompt 是三个不同出口，必须分别建模；进入 prompt 的数据尤其要遵循最小权限，因为它不可撤回。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| `Omit`/`Pick` 不裁剪运行时属性 | 值进入序列化、日志或模型上下文 | §1 | 图 1、实验输出 |
| 每个出口独立白名单 | 出口目的与授权范围明确 | §2 / §3 | 图 3、表 1 |
| 显式 DTO 同时收缩字段面与体积 | 固定输入下的序列化体积对比，不外推 | §3 | 127B→47B |
| 嵌套对象与数组需要逐层构造 | 结构深度与元素类型可枚举 | §4 | 代码切片 |
| 进入 prompt 的数据不可撤回 | 权限检查先于最小上下文构造 | §5 | 图 3 |
| 出口合同靠反例测试维护 | 新增敏感字段、空数组、未知字段均被覆盖 | §6 / §7 | 表 1 |

> **表 2**：六条判据把“类型视图”与“运行时出口”分开，任一条被绕过，脱敏都会退回成调用约定。

## 参考资料

- 系列接口：入口 schema 见[《接口不是运行时验证：TypeScript 的 zod 三合一》](/writing/typescript-interface-schema-zod)；出口之后，[《事件循环 vs Go 的 GMP》](/writing/typescript-event-loop-vs-gmp)继续讨论 Node 事件循环里的“并发”语义。

- [TypeScript Handbook：Utility Types](https://www.typescriptlang.org/docs/handbook/utility-types.html)：`Pick`、`Omit` 等类型工具的编译期语义。
- [MDN：JSON.stringify](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/JSON/stringify)：运行时序列化属性的行为。
- [MDN：structuredClone](https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone)：深拷贝与可克隆值的边界。
- [OWASP：API Security Top 10](https://owasp.org/API-Security/editions/2023/en/0x11-t10/)：API 过度暴露与对象级授权风险。
- [Zod API：Objects](https://zod.dev/api#objects)：运行时 schema 与对象形状操作。
