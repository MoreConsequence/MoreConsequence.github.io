---
title: "第一行代码之前先定义可证伪的框架选型问题，再让 ADR 记录决策与证据边界"
description: "订单服务开篇不再把找不回 raw wrk 输出的吞吐和冷启动数字当成当前事实，而是展示一份可复用的选型合同：同语义基准、错误形状、路由规模、运行时适配和没选什么都要写进 ADR。"
publishedAt: "2026-08-16"
updatedAt: "2026-08-17"
tags: ["选型", "Fastify", "Hono", "ADR"]
draft: false
featured: false
series: "把原理变成服务"
---

## 前言

框架选型最常见的失败，是把不可复算的吞吐数字和品牌偏好当成决策理由。真正可复算的做法是先写一个可证伪的假设：在什么约束下，比较哪些变量，不能混入哪些变量。
本文用同语义、单变量的约束表冻结比较轴，再让 ADR 记录当前决策、没选什么与推翻条件；当前证据只到本地 typecheck、测试与 build。

> **核心命题卡**
> - **核心问题**：框架选型为什么会把不可复算的吞吐数字和品牌偏好当成决策理由，而不是先定义可证伪的问题。
> - **核心机制**：用同语义、单变量的约束表冻结比较轴，再以结构化错误合同等交付语义排序候选，最后让 ADR 记录决策、没选什么与推翻条件。
> - **适用边界**：当前只覆盖本地原型能通过的 typecheck、18 个测试与 build；不覆盖生产网络吞吐、数据库/代理尾延迟与部署回滚。
> - **关键证据**：`experiments/service` 的 `zodHook`、非法 body 测试、100 并发同 key 集成测试，以及 `evidence/service-design-adr/2026-08-17-local/` 的本地 gate 输出。

**TL;DR：** 选型不是把“快”“轻”“生态大”投票选出来，而是先定义同语义实验，再把决策、没选的方案和证据路径写进 ADR。原稿中的 plain HTTP/Fastify/Hono 吞吐、冷启动和内存数字没有随当前 checkout 保存 raw 输出与 commit，本次不继续复述它们。当前订单原型保留 Hono + Zod，是因为错误需要结构化 `path/code/message`，但这只是当前本地决策，不是在线性能结论。


---

![架构决策记录 (ADR)：从业务上下文、约束条件、方案权衡到不可逆后果的决策矩阵](../../../public/images/service-architecture-decision-records-adr-matrix.svg)

> **图 1**：ADR 把上下文、约束、权衡与不可逆后果放在同一张决策矩阵里。

## §1 先把选型问题写成可证伪的假设

订单服务需要的不是抽象的“最快框架”，而是几条可以测试的约束：

| 问题 | 可比较变量 | 不能混入的变量 |
| --- | --- | --- |
| handler 开销 | 同一响应、同一 Node、同一连接模型 | 不同序列化、日志和网络路径 |
| 路由匹配 | 同一路径集合、同一请求分布 | 一个用线性扫描、另一个用缓存 |
| 校验错误 | 同一坏 body、同一字段约束 | 一个返回原始库错误、另一个二次包装 |
| 冷启动 | 同一启动参数、同一采样方式 | 把依赖下载或 shell 启动算进去 |
| 产物/内存 | 同一 target、同一依赖锁 | 把 browser bundle 与 Node RSS 混为一谈 |

> **表 1**：可比较变量与不能混入的变量必须分开，否则选型无法复算。

如果不能只改变一个变量，结果就只能作为探索性观察，不能作为 ADR 的数字理由。



![架构决策记录 (ADR) 生命周期模型：Draft -> Proposed -> Accepted / Rejected -> Superseded](../../../public/images/architecture-decision-record-adr-lifecycle.svg)

> **图 2**：ADR 有生命周期：Draft→Proposed→Accepted/Rejected→Superseded。

## §2 当前决策是 Hono + Zod，但只是本地决策

仓库里的 `experiments/service/` 使用 Hono、`@hono/node-server` 和 Zod。决策重点是错误路径：订单服务的调用方包含 Agent，校验错误需要被程序化读取并回传给模型；Zod 的 issues 有字段路径和错误码，服务再包成自己的 `{ error: { code, message, details } }` 合同。

这不是说 Hono 在所有场景都更快，也不是说 Fastify 的错误无法包装。它只说明在当前需求里，结构化错误是第一决策因子；框架吞吐只有在同语义 benchmark 和真实瓶颈证据存在时才进入排序。

### 2.1 选项矩阵：比较“能交付的语义”，不是比较品牌

| 选项 | 直接收益 | 新增责任 | 当前证据等级 |
| --- | --- | --- | --- |
| Hono + `@hono/node-server` | 当前 handler、Zod validator 和 `app.request()` 测试已经连通 | 维护 Node adapter；迁移其他运行时要重新做兼容验证 | 本地代码、18 个测试、typecheck/build |
| Fastify | 路由、schema 和序列化能力完整 | 把校验结果映射成当前 `code/message/details` 合同，并重跑所有失败路径 | 仓库有候选脚本，无当前同语义 raw |
| 裸 `node:http` | 依赖面小，控制权直接 | 自己维护路由、body 限制、校验、错误和观测 | 只有候选实现，未形成当前服务合同 |

> **表 2**：每个选项的直接收益、新增责任与证据等级一起列，避免只看收益。

这个矩阵不产生“谁更快”的结论。它回答的是另一个更接近交付的问题：**哪一种方案能在本次服务的错误、测试和迁移合同下少欠一层债？** 没有保存完整 raw 的基准，就不能把旧文档里的吞吐、冷启动或依赖体积数字重新写回来。

### 2.2 结构化错误为什么会改变框架选型

订单服务的失败路径不是一个统一的 500：

```mermaid
sequenceDiagram
  participant A as Agent
  participant H as HTTP handler
  participant V as Zod validator
  participant S as Store
  %% 不变量：校验失败必须在进入业务逻辑前转成 path/code/message 结构化 details
  A->>H: POST /orders
  H->>V: 校验 body
  V-->>H: issues[path, code, message]
  H-->>A: 400 INVALID_BODY + details
  A->>H: 重试修正后的 body
  %% 不变量：同一 idempotency key 的重试只能落到 created / replay / conflict 三态
  H->>S: claim idempotency key
  S-->>H: created / replay / conflict
  H-->>A: 201 / 200 / 409
```

> **图 3**：校验失败必须先转成结构化 details；同一幂等键的重试只能落到 created/replay/conflict 三态。

如果框架只让 handler 得到一段人类可读的错误文本，服务仍然可以工作，但 Agent 必须再解析文本，错误合同就从类型边界退化成提示词约定。这个代价不是 benchmark 的 ns/op 能覆盖的，所以它必须出现在 ADR 的“决策因子”里。

## §3 ADR 必须记录没选什么，以及以后如何推翻

当前 ADR 的最小结构应当是：

```markdown
# 0001 框架：Hono + @hono/node-server

## 决策
订单服务使用 Hono handler，Node 运行时由 @hono/node-server 提供适配。

## 理由
<!-- 不变量：每条理由都要能落到代码、测试或证据路径，而不是停留在偏好 -->
1. 输入边界与 Zod schema 统一，错误可以映射成 Agent 可读的 details。
2. handler 可被 app.request() 独立测试，不要求测试先启动端口。
3. 迁移到另一种运行时只替换适配层，不改变业务 handler 合同。

## 没选什么
<!-- 不变量：没选什么与推翻条件不可省略，否则后续证据无法推翻当前选择 -->
- Fastify：不是不能用；若错误合同和 schema 适配成本更低，基准结果应重新比较。
- 裸 node:http：小路由可以成立，但路由、校验和错误合同都要自己维护。

## 推翻条件
真实端口 benchmark、路由规模、依赖兼容或错误管道证据显示当前选择不再满足需求。
```

ADR 的作用不是冻结技术，而是让后来的人知道“哪一个假设成立时做了这个选择”。没有原始输出时，ADR 应明确标记证据尚未取得，并链接到下一次实验的 evidence 位置，而不是填入看起来精确的数字。

决策可以用下面的顺序复核，而不是从“我喜欢哪个框架”倒推理由：

```mermaid
flowchart LR
  %% 不变量：证据不足时结论只能停在候选决策，不能写成性能排序
  question["需求约束"] --> contract["同语义合同"]
  contract --> evidence["当前证据"]
  evidence --> decision["选择 + 没选什么"]
  decision --> falsifier["推翻条件"]
  %% 不变量：推翻条件必须回到原始需求约束，而不是从框架偏好倒推理由
  falsifier -."新证据".-> question
```

> **图 4**：证据不足时结论只能停在候选决策；推翻条件必须回到原始需求约束。

如果 `evidence` 只有博客文章或一次未经保存的手工输出，结论应停在“候选决策”；只有命令、环境、原始结果和可接受阈值都落盘，ADR 才值得被后续发布复用。



![ADR 标准模板五大核心结构：Title, Context, Decision, Consequences 与 Status](../../../public/images/adr-template-structure-tradeoff-quadrant.svg)

> **图 5**：标准 ADR 模板的五个结构，重点是 Consequences 与 Status。

## §4 ADR 的每句话都必须找到消费方

高级 ADR 不是把理由写得更长，而是让每个判断都能落到代码、测试或后续实验：

| ADR 判断 | 当前工件 | 失败时该改什么 |
| --- | --- | --- |
| 输入失败必须带字段路径 | `experiments/service/src/app.ts` 的 `zodHook`、`src/app.test.ts` 的非法 body 测试 | 先修 API error contract，再讨论框架替换 |
| 同 key 重试必须重放权威订单 | `src/store.ts`、100 并发集成测试 | 若引入数据库，补唯一约束、重启和双实例测试 |
| handler 不依赖端口才能测试 | `createApp(store, metrics)` + `app.request()` | 若改成端口级测试，保留同一组语义断言 |
| 框架性能尚无可审计证据 | 当前 ADR 明确不写旧数字 | 以同一输入、版本、预热、重复次数重做 benchmark |

> **表 3**：ADR 判断与当前工件对应；失败时该改什么也要写进 ADR。

这个表把 ADR 从“意见记录”变成“变更导航”：读者知道下一次修改应该先改哪份代码、补哪类测试，以及哪一种结果会推翻当前选择。

## §5 当前工件只覆盖 typecheck、测试与 build

现在可以直接验证：

- `experiments/service` 的 typecheck、18 个测试和 TypeScript build；
- Hono validator 的 400 错误转换；
- 100 并发同 key 的单进程 claim；
- 本地 handler 的路由与 store 组合。

本次本地 gate 的环境、完整命令和原始输出保存在 `evidence/service-design-adr/2026-08-17-local/`。这份快照只支持“当前本地原型能通过这些检查”，不支持框架性能排名。

当前不能由本篇验证：

- plain/Fastify/Hono 在生产网络下的吞吐排序；
- PostgreSQL、TLS、代理和远程调用加入后的尾延迟；
- Node 20/22/24 的真实 Actions 矩阵；
- 部署、回滚和线上错误形状。

这份边界比一张没有 raw 输出的性能表更有用，因为读者知道下一次实验应保存什么。

## §6 先把决策写成合同，数字等证据回来再进入 ADR

选型文章的质量不由数字位数决定，而由数字能否重算决定。当前版本保留 Hono + Zod 的需求理由，撤掉未绑定 commit 与 raw 的性能承诺，并把“没选什么”和“何时推翻”写进决策结构。

读者可以从 `experiments/service/docs/adr/0001-framework.md` 开始，按同一输入、同一环境和同一变量补 benchmark；结果不佳也应更新 ADR，而不是删掉失败结果。当前 artifact 已明确删除无法由 checkout 重算的性能数字，文章和工件的证据边界保持一致。

## 总结与重点回溯

回到开头：选型不是把“快、轻、生态大”投票选出来，而是先定义同语义、单变量的比较，再把决策、没选的方案和推翻条件写进 ADR。当前保留 Hono + Zod，是因为错误需要结构化 path/code/message；这只是本地决策，不是在线性能结论。数字等证据回来，再进入 ADR。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 选型假设必须可证伪 | 比较轴与混入变量要提前冻结 | §1 | 表 1 |
| 决策要记录没选什么 | 只写选中方案无法复盘 | §3 | 图 1 |
| ADR 每句话都要有消费方 | 无人使用的条款会腐烂 | §4 | 图 5 |
| 当前证据只到本地构建 | 不覆盖网络、数据库与部署 | §5 | 表 3 |
| 数字缺证据时只做候选决策 | 不能写成性能排序 | §6 | 图 4 |

> **表 4**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- [Hono：Testing](https://hono.dev/docs/guides/testing)
- [Fastify：Validation and Serialization](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/)
- [Node.js：HTTP](https://nodejs.org/api/http.html)
- [Zod API documentation](https://zod.dev/api)
