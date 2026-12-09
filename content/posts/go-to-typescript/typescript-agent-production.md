---
title: "Agent 服务化的并发、幂等与成本边界"
description: "用当前可运行的 TypeScript 实验验证 100 个并发调用只启动一个 task、失败后可重试，以及每 1k token 费率必须除以 1000；所有实现都明确标记为单进程原型，不把 Map 当成多实例生产存储。"
publishedAt: "2026-08-16"
updatedAt: '2026-12-06'
tags: ["TypeScript", "Agent", "幂等", "并发"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** Agent 从脚本进入服务后，至少要把三个边界写清楚：同一时刻的重复请求如何合并，先后重试如何表达成功/失败，token 费率的单位如何落到账上。当前 `experiments/ts-agent-prod/` 用单进程 Promise map 验证 100 个并发调用只执行一次，用失败测试验证失败后可显式重试，用整数微美元修正“每 1k token 却按每 token 计费”的 1000 倍错误。它是可运行的局部原型，不是跨实例、重启可恢复的幂等系统。

## 前言

Agent 从脚本变成服务后，失败不再只是抛异常，而是重复执行、重复扣费，以及一个无法解释的 `replayed` 标记。三个边界经常被混在一起：同一时刻的并发合并、settle 之后的幂等重放、以及把 token 费率算进预算。

本文用同一份可运行原型拆开这三件事，并明确每条结论的失效条件：单进程 Map 证明了什么，又没有证明什么。

> **核心命题卡**
> - **核心问题**：Agent 进入服务后，并发合并、幂等重放和成本预算如何在同一条调用路径上被分别表达，而不互相冒充？
> - **核心判断**：三者不能共用一个 Map 或 Set；并发合并只覆盖进行中窗口，幂等需要持久化结果，成本单位必须进入公式并成为调用前可失败的终止条件。
> - **适用边界**：单进程 TypeScript 原型只验证本地生命周期内的行为；跨实例、进程重启和未知结果需要持久化唯一键与恢复合同。
> - **跳读索引**：并发合并 → §1；幂等状态 → §2；成本单位 → §3；预算终止 → §4；本机运行与证据边界 → §5；判据反查 → 总结。

---

![TypeScript Agent 生产服务化架构：并发合并、幂等状态机与成本单位计费](../../../public/images/typescript-agent-production-idempotency-queue.svg)

> **图 1**：同一条服务路径上，并发合并只压缩进行中的重复请求，幂等状态机负责先后重试，成本记账把 token 费率落到预算判断。

```mermaid
%% 不变量：占位 Promise 必须在 task 启动前入表，进程重启或第二实例不共享该 Map
flowchart LR
  request["重复请求"] --> coalescer["进行中 Promise 合并"]
  coalescer --> task["一次 task / provider 调用"]
  task --> result["共享结果或共享失败"]
  result --> ledger["成本记账与预算判断"]
  ledger --> response["响应 / 重试 / 拒绝"]
  restart["进程重启或第二实例"] -. "Map 不共享" .-> coalescer
```

> **图 2**：Map 只能合并单进程内的进行中请求；进程重启或第二实例出现时，占位状态不再共享，重试会重新落到 provider。

先把三个容易混淆的命题放在同一张表里：

| 命题 | 覆盖的时间范围 | 当前原型的答案 | 生产还缺什么 |
| --- | --- | --- | --- |
| 并发合并 | 同一 key 的进行中窗口 | 共享一个 Promise，只启动一次 task | 多实例协调、超时租约、取消与未知结果 |
| 幂等重放 | settle 之后的先后重试 | 当前 Map 只保留进行中 Promise；完成后会删除 | 持久化 claim、fingerprint、最终响应与 TTL |
| 成本预算 | 一次 ledger 生命周期 | 记账前拒绝超预算调用 | tenant/用户维度、并发扣款、配额持久化与审计 |

> **表 1**：三者的时间窗口不同，共用一个 Map 会让 `replayed` 的语义超出它实际覆盖的进行中窗口。

因此，`replayed: true` 只能说明“这次调用等待了同一个进行中 Promise”，不能被解释成“副作用已经持久化且可永久重放”。

## §1 并发合并必须先登记占位 Promise 再启动任务

请求合并（request coalescing）处理的是“同时到达”：多个调用等待同一个进行中的 Promise，任务只启动一次。关键顺序不是 `task()` 写在哪，而是占位 Promise 必须在 task 启动前入表。下面是关键控制流节选：

```ts
const result = deferred<T>();
// 不变量：占位 Promise 先于 task 启动入表，否则同步重入会重复执行
state.set(key, { promise: result.promise, startedAt: Date.now() });
void Promise.resolve()
  .then(task)
  .then(result.resolve, result.reject)
  .finally(() => {
    // 不变量：只删除仍是自己的占位，旧执行不能删除已被替换的新状态
    if (state.get(key)?.promise === result.promise) state.delete(key);
  });
```

如果先执行 `task()`，再 `state.set()`，task 的同步前缀可能在第一个 `await` 前重入 `runOnce`，竞争窗口仍然存在。当前测试对同一个 key 发 100 个并发调用，断言执行次数为 1，且所有调用得到同一个结果。

这不是缓存：Promise settle 后 key 会被清理，下一轮请求仍会执行任务。它也不是幂等：它只覆盖“进行中”的时间段。

一个必须保留在测试里的反例是：第一次 task 已经让外部系统产生副作用，但本进程在返回前断开；随后同 key 重试时，当前 Map 没有任何完成记录，只能再次启动 task。即使 task 的业务结果看起来一样，副作用是否重复已经无法由这个原型回答。

![生产级幂等性窗口模型：Idempotency-Key 与分布式原子状态机](../../../public/images/idempotency-token-dedup-window.svg)

> **图 3**：进行中窗口、成功结果和失败重试是三个不同状态；生产幂等需要持久化结果，才能覆盖进程重启和响应丢失后的未知结果。

## §2 幂等不能用一个成功 Set 混淆重放与失败重试

幂等回答的是“先后重试是否重复副作用”。当前原型用 Map 保存执行 Promise，并返回 `replayed` 标记。下面是关键控制流节选：

```ts
const existing = state.get(key);
if (existing) return { value: await existing, replayed: true };

const execution = Promise.resolve().then(task);
state.set(key, execution);
try {
  return { value: await execution, replayed: false };
} catch (error) {
  // 不变量：只删除自己的 execution，避免误删并发重试已经建立的新状态
  if (state.get(key) === execution) state.delete(key);
  throw error;
}
```

这比“成功后才 `executed.add(key)`”多表达了一件事：并发调用能够共享执行结果，失败可以被观察到，而不是被伪装成已完成。它仍有明确限制：进程重启丢状态，多实例不共享，第一个执行成功但响应丢失时仍需要持久化的结果记录来处理未知结果。

## §3 成本单位中的 `/1k` 是公式的一部分

模拟费率是输入 `$0.01 / 1k tokens`、输出 `$0.03 / 1k tokens`。正确计算是：

```text
# 不变量：费率单位是每 1k token，token 数必须先除以 1000 再乘费率
cost = inputTokens  / 1000 × inputRatePer1K
      + outputTokens / 1000 × outputRatePer1K
```

所以当前实验中的三笔账是：

| 调用 | token | 模拟成本 |
| --- | --- | ---: |
| `get_stock` | 300 in + 150 out | `$0.007500` |
| 重试 `get_stock` | 300 in + 150 out | `$0.007500` |
| `create_order` | 500 in + 200 out | `$0.011000` |
| 合计 |  | `$0.037000` |

> **表 2**：三笔账都按每 1k token 的模拟费率折算；旧公式省略 `/1000`，会把同一组 token 放大 1000 倍。

旧公式直接写 `inputTokens * 0.01 + outputTokens * 0.03`，会把这组结果放大 1000 倍。实验现在用整数微美元计账，避免浮点数在累计预算中制造额外误差；费率明确是模拟值，没有绑定某个模型、币种或当前厂商报价。

## §4 预算是终止条件而不是日志字段

成本账真正影响 Agent 状态机的地方是预算上限。当前 `CostLedger` 在记账点拒绝超过上限的调用：

```ts
// 不变量：charge 在记账点抛错，预算检查是调用前可失败的终止条件
const ledger = new CostLedger(simulatedRates, 10_000); // $0.010000
ledger.charge("get_stock", 300, 150);                  // $0.007500
ledger.charge("create_order", 500, 200);               // throw: budget exceeded
```

生产系统还要决定预算维度：每次 run、用户、tenant、日配额，以及超限后是停止、降级到便宜模型还是转人工。本文只实现每个 ledger 的局部上限，不能替代跨请求的持久化配额。

预算检查还有一个并发边界：两个请求同时读取剩余预算，再分别通过检查，单进程 `CostLedger` 若没有原子扣减就可能合计超额。当前实验是顺序记账示例；生产实现需要把“检查 + 扣款”作为同一事务或带版本条件的更新，并记录拒绝原因。

## §5 本机运行结果可以重算但边界不能省略

在 Node 24.19.0 下运行：

```bash
# 不变量：原型只在单进程生命周期内验证合并与重试，不覆盖跨实例
cd experiments/ts-agent-prod
node prod.ts
node --test prod.test.mjs
```

一次输出：

```text
# 不变量：以下数字可由公式和模拟费率重算，不代表任何真实厂商报价
10 个请求拿到 1 个结果，task 实际执行 1 次（期望 1）
11 次调用，副作用执行 1 次，重放 10 次
get_stock ... => $0.007500
get_stock ... => $0.007500
create_order ... => $0.011000
总计 $0.037000
```

测试还覆盖 100 并发、失败后重试、单位换算和预算终止。没有覆盖数据库唯一约束、进程重启、两实例竞争或真实模型账单，因此“实测”只修饰这几个本地行为。

## 总结与重点回溯

本篇可以交付给读者的不是三个可以直接粘贴进生产的函数，而是一份最小语义清单。三个边界各自对应一个不能省的状态：并发合并的占位 Promise、幂等的结果记录、预算的可失败状态转移。

把这些函数放进订单服务之前，应把同一份并发反例迁移到数据库事务测试，而不是把 `Map` 改个名字就称为“生产化”。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 并发合并必须先写占位 Promise 再启动任务 | 同步重入可能发生在第一个 `await` 之前 | §1 | 代码切片、100 并发测试 |
| 幂等要区分进行中、成功重放和失败重试 | 结果记录必须持久化才能跨重启 | §2 | 代码切片、失败重试测试 |
| token 费率单位必须进入公式 | 报价单位是每 1k token | §3 | 表 2、三笔账输出 |
| 预算要在调用前成为可失败的状态转移 | 检查与扣款需原子化，否则并发超支 | §4 | `CostLedger` 代码 |
| 单进程 Map 只证明本地生命周期内的行为 | 多实例、进程重启和未知结果未被覆盖 | §5 | 本机输出 |

> **表 3**：五条判据各自绑定一个成立前提；任一前提失效，原型都不能外推为生产幂等系统。

## 参考资料

- [Node.js：Timers](https://nodejs.org/api/timers.html)
- [MDN：Promise](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)：Promise 的状态与组合语义。
- [Google SRE：Service Level Objectives](https://sre.google/sre-book/service-level-objectives/)
