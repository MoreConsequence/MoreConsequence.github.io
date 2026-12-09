---
title: "API 形状即服务合同，错误、重试与冲突必须一起定义"
description: "订单服务用 Zod 固定成功/失败形状，并用 PostgreSQL 唯一约束验证同 key 并发只会产生一个权威订单；同 key 不同 body 返回 409。本机已验证数据库层原子 claim，仍未覆盖多实例与真实部署。"
publishedAt: "2026-08-16"
updatedAt: "2026-08-19"
tags: ["API 设计", "契约", "zod", "Hono"]
draft: false
featured: false
series: "把原理变成服务"
---

## 前言

API 合同最常见的写法是只描述成功响应：200 的 JSON 长什么样。但客户端真正会撞上的是校验失败、重复请求和同 key 不同 payload，这三类结束方式不定义，契约就只覆盖了 happy path。
本文把错误形状、幂等结果与冲突语义放进同一份合同，并用 100 个并发同 key 请求验证它。

> **核心命题卡**
> - **核心问题**：API 契约如何把校验失败、重复请求和同 key 不同 payload 一并定义，而不只描述成功响应？
> - **核心机制**：统一错误形状 `{error:{code,message,details?}}`，并让 `saveByKey` 返回已保存的权威结果与冲突标记。
> - **适用边界**：进程内依赖单事件循环的同步临界段；跨进程依赖 PostgreSQL 唯一约束在数据库层做原子 claim。
> - **关键证据**：本机 100 个并发同 key 请求得到 1 个 201 与 99 个 200；同 key 不同 body 得到 409；PG 实验中表内始终只有 1 行。

**TL;DR：** API 契约不只规定 200 的 JSON 长什么样，还要规定校验失败、重复请求和同 key 不同 payload 怎么结束。订单服务把错误统一成 `{error:{code,message,details?}}`，并让 `saveByKey` 返回权威结果：100 个并发同 key 请求得到 1 个 201、99 个相同订单的 200；同 key 携带不同 body 得到 409。进程内原型用同步临界段修复 check-then-act，PostgreSQL 实现用唯一约束做原子 claim——两版本机都通过了并发、冲突与重放实验，仍未验证多实例与真实部署。


---

![API 形状即服务合同：错误形状、可重试性标记、版本冲突与幂等契约定义](../../../public/images/service-api-shape-error-retry-conflict-contract.svg)

> **图 1**：API 合同要同时定义错误形状、可重试性与冲突语义。

## §1 先定失败形状，再定成功形状

外部输入失败时，调用方需要知道三件事：机器应该分支到哪里，人应该读什么，Agent 应该修正哪个字段。服务统一返回。下面是 schema 关键节选，完整文件还需要导入 Zod 并接入 validator：

```ts
const ApiErrorSchema = z.object({
  // 不变量：外层 error 包装固定，调用方可稳定分支到 error.code
  error: z.object({
    code: z.string(), // 不变量：code 是稳定机器合同，不随文案变化
    message: z.string(), // 不变量：message 仅作诊断文本，不作为稳定合同
    details: z.array(z.object({
      path: z.array(z.string()), // 不变量：path 指向具体出错字段，供 Agent 定向修正
      code: z.string(),
      message: z.string(),
    })).optional(), // 不变量：details 可选，缺失时调用方仍能依赖外层 code
  }),
});
```

`code` 是稳定的机器合同，`message` 是诊断文本，`details` 是结构化校验问题。Zod validator 的失败路径会直接返回响应，不会抛给 `app.onError`；因此当前代码使用第三个参数 hook，把 `error.issues` 映射到自己的错误合同。这个判断来自当前依赖源码，不是把异常处理当成万能出口。



![API 范式全景架构对比：RESTful (通用资源) vs gRPC (高性能二进制 Protobuf) vs GraphQL (按需查询)](../../../public/images/api-design-rest-vs-grpc-vs-graphql-matrix.svg)

> **图 2**：REST/gRPC/GraphQL 的差别在通用性、性能与查询形状，不在错误合同。

## §2 成功与失败的输出要能从当前工件重跑

进入 `experiments/service/` 后用 Node 24 运行服务，再通过请求得到以下形状。订单号是随机 UUID 前缀，所以示例只约束字段，不把某一次 ID 当成固定输出。

```json
// GET /orders/ghost -> 404
// 不变量：错误响应统一为 {error:{code,message,details?}}，code 是稳定机器合同
{"error":{"code":"ORDER_NOT_FOUND","message":"order ghost not found"}}
```

```json
// POST 非法 body -> 400
// 不变量：details.path 指向失败字段，调用方可据此定位而非解析英文文案
{"error":{"code":"INVALID_BODY","message":"request body failed validation","details":[{"path":["sku"],"code":"too_small","message":"..."}]}}
```

```json
// POST 合法 body -> 201
// 不变量：orderId 是服务端生成的权威标识，示例中的 uuid 每次运行都会变化
{"orderId":"A-<uuid>","sku":"sku-9","customerId":7,"qty":3,"status":"CREATED","createdAt":"<RFC3339>"}
```

错误详情中的 message 受 Zod 版本影响，文章不把完整英文句子当稳定合同；`path`、`code` 和自定义外层 `error.code` 才是调用方应依赖的字段。

## §3 幂等不是“先查一下 Map”

原来的流程是：

```text
findByKey
  -> 不存在
  -> 构造 order
  -> saveByKey
  -> 返回自己构造的 order
# 不变量被破坏：check 与 write 分离，返回的 order 可能从未成为权威结果
```

两个并发请求都可能在 `findByKey` 处看到不存在，即使 `saveByKey` 后面拒绝覆盖，第二个 handler 仍会把自己构造的订单返回成 201。这是审计中复现的两个不同 orderId、两个 201 的根因。

当前原型把检查、写入和返回结果收进 `saveByKey`。下面是关键控制流节选，不是脱离 `OrderStore` 类型和完整文件即可复制运行的独立程序：

```ts
async saveByKey(key, order, fingerprint) {
  // 方法体内没有 await，单个 JS 事件循环不会在这里插入另一个 handler。
  // 不变量：check、write、return 在同一同步临界段内完成
  const existing = this.byKey.get(key);
  if (existing) {
    return {
      // 不变量：重放返回已保存的权威 order，而非本次构造的临时 order
      order: existing.order,
      created: false,
      conflict: fingerprint !== undefined
        && existing.requestFingerprint !== undefined
        && existing.requestFingerprint !== fingerprint, // 不变量：指纹不同即显式冲突，不静默复用
    };
  }
  this.byKey.set(key, { order, requestFingerprint: fingerprint });
  this.orders.set(order.orderId, order);
  // 不变量：created=true 的唯一路径才映射为 201
  return { order, created: true, conflict: false };
}
```

这条边界可以画成一条更严格的响应路径：

```mermaid
flowchart LR
  %% 不变量：created 映射 201、重放映射 200、指纹冲突映射 409
  input["请求 body + idempotency key"] --> schema["Zod：解析与指纹输入"]
  schema -->|"非法 body"| bad["400 INVALID_BODY"]
  schema --> claim["单进程同步 claim"]
  claim -->|"首次成功"| created["持久化候选 + 201"]
  claim -->|"同 key 同指纹"| replay["权威结果 + 200"]
  claim -->|"同 key 不同指纹"| conflict["409 IDEMPOTENCY_CONFLICT"]
  created -."本机已验证：Map 同步临界段 + PG 唯一约束".-> boundary["未验证：多实例／真实部署"]
```

> **图 3**：created 映射 201、重放映射 200、指纹冲突映射 409。

路由只把 `created: true` 映射成 201；重放是 200；指纹不同是 409。进程内版本的“原子”只在单个事件循环内成立；下面第四节用 PostgreSQL 唯一约束把同一个合同搬到数据库层。



![API 版本演进与向后兼容防御：Additive Changes 原则与废弃策略](../../../public/images/api-versioning-breaking-change-defense.svg)

> **图 4**：版本演进靠 additive change 与废弃窗口，破坏性变更需要新版本。

## §4 反例先写进测试：100 个并发请求会怎样

`experiments/service/src/app.test.ts` 固定了三个比顺序重试更有价值的场景：

| 输入 | 创建副作用 | 响应 |
| --- | ---: | --- |
| 同 key、同 body，顺序两次 | 1 | 201，然后 200，订单号相同 |
| 同 key、同 body，并发 100 次 | 1 | 1 个 201，99 个 200，订单号全部相同 |
| 同 key、不同 body | 1 | 后续请求 409，不静默复用 |

> **表 1**：三种输入对应的创建副作用与响应不同；冲突必须显式建模。

这组测试证明了本地实现没有把“自己的临时 order”误当权威结果。测试只断言了协议形状，没有证明并发同 key 落在数据库层时也只产生一行——这一步用 PostgreSQL 唯一约束补齐：

```sql
INSERT INTO idem.orders
  (id, idempotency_key, fingerprint, sku, customer_id, qty, status, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (idempotency_key) DO NOTHING /* 不变量：唯一约束裁决谁先到，冲突行不覆盖已有权威行 */
RETURNING id /* 不变量：只有真正插入的事务返回 id，其余回读已提交行 */
```

`idempotency_key` 的唯一约束让数据库裁决“谁先到”：并发 INSERT 同 key 时恰好一个事务成功，其余全部进入冲突分支，再回读已提交的权威行。`experiments/service/src/store-pg.ts` 是这个实现的完整文件，`scripts/pg-idempotency.ts` 是本机三幕实验，在 Docker 里的 PostgreSQL 16.15（`blog-pg`）上实际输出：

| 输入 | created | conflict | 表内行数 |
| --- | ---: | ---: | ---: |
| 100 个并发同 key、同指纹 | 1 | 0 | 1 |
| 同 key、同指纹重放（重建连接后） | 0 | 0 | 1 |
| 同 key、不同指纹 | 0 | 1 | 1 |

> **表 2**：进程内与 PG 实现的并发结果：只有 1 行、1 个 201、99 个 200。

同一份权威 order 在三幕里 id 始终不变，说明并发竞争时恰好一个请求创建，其余全部命中重放列。原始输出见 `evidence/service-postgres-idempotency/2026-08-19-local/run.out`，脚本与 store 实现同目录留存。

本机证据覆盖了以下原本缺失的语义，但没有覆盖以下生产语义：

- 已在本机验证：进程重启/重建连接后幂等记录仍然存在，重放仍返回同一权威订单；
- 已在本机验证：两个请求同时 claim 同一 key 时只有一行 INSERT 成功；
- 仍待验证：多实例同时运行（本机只测了单进程内的 100 并发）；
- 仍待验证：真实端口流量、稳定部署、真实过期策略与 TTL 回收；
- 仍待验证：业务副作用（发邮件、记账）与订单写入是否由同一个数据库事务裁决——本机实验只保证订单行的插入是原子的。

生产实现仍然需要唯一约束、请求指纹、状态字段、最终响应和过期策略。把内存 Map 直接搬到多实例服务，只是把竞态从测试里搬到网络上；把这份 PostgreSQL 实现直接部署，也还缺多实例与部署层验证。

## §5 合同必须覆盖冲突，而不是只覆盖 happy path

这篇的增量不是再列一张字段表，而是把 API 的终态补全：

1. 校验错误必须有稳定外层形状和结构化 details。
2. 幂等响应必须返回权威结果，不能返回一个没有被保存的临时订单。
3. 同 key 不同 payload 必须显式冲突，不能把客户端 bug 伪装成重放。
4. 数据库层原子 claim 已用 PostgreSQL 唯一约束在本机验证；下一步是补多实例竞争与部署层证据，而不是再给内存原型增加“生产级”形容词。

## 总结与重点回溯

回到开头：API 契约不只规定成功响应，还要规定失败、重复与冲突怎么结束。统一错误形状让客户端可判定，权威结果让重放可复现，唯一约束把并发 claim 变成原子动作。100 个并发同 key 请求得到 1 个 201 与 99 个 200，同 key 不同 body 得到 409；这些是本机验证，不是多实例生产结论。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 合同必须先覆盖失败形状 | 客户端需要可判定的错误码 | §1 | 图 1 |
| 重放返回权威结果 | 首次写入的结果必须可持久化读取 | §2 / §3 | 图 3 |
| 同 key 不同 payload 返回 409 | 指纹必须覆盖业务语义字段 | §3 | 表 1 |
| 并发 claim 必须原子 | 进程内临界段或数据库唯一约束 | §4 | 表 2 |
| 本机实验不证明多实例 | 部署与真实网络仍未验证 | §5 | 图 3 |

> **表 3**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- [Hono zod-validator 文档](https://github.com/honojs/middleware/tree/main/packages/zod-validator)
- [Zod API 文档](https://zod.dev/api)
