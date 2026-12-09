---
title: "一次构造事故演练中两个 Map 的容量与一致性为何必须一起验收"
description: "不把无法找回 raw RSS 和 wrk 输出的旧数字继续冒充真实事故，改用当前 checkout 可重跑的增长演练：无界订单表与幂等表各增长 500 条，有界修复版把两张表同时限制在 100 条，并用反向索引保持一致。"
publishedAt: "2026-08-16"
updatedAt: "2026-08-17"
tags: ["事故复盘", "内存泄漏", "排障"]
draft: false
featured: false
series: "把原理变成服务"
---

## 前言

内存泄漏修复里最常见的一半修复，是只限制业务订单表，却漏掉幂等键表。两张表由同一次写入驱动，只给一张设上限，另一张仍然会持续增长。
本文把历史事故降级为可重跑的构造演练：只要两个索引都增长、都驱逐，才能证明“有界”这个不变量成立。

> **核心命题卡**
> - **核心问题**：修复内存泄漏时只限制业务订单表、却漏掉幂等键表，为什么看似“有界”的修复仍然会持续增长？
> - **核心机制**：一次写入同时落到 `orders` 与 `byKey` 两个索引，容量上限、驱逐条件和反向索引必须成对覆盖，驱逐时同步删除两侧记录。
> - **适用边界**：只证明进程内 Map 的容量不变量；不覆盖 RSS 峰值、V8 保留堆、吞吐、线上 OOM 或历史事故时间线。
> - **关键证据**：Node 24.19.0 本机运行 `node scripts/store-growth.ts 500 100`，输出 `{"count":500,"boundedLimit":100,"unbounded":{"orders":500,"keys":500},"bounded":{"orders":100,"keys":100}}`。

**TL;DR：** 原稿把一组找不回原始输出的 RSS、订单数和吞吐数字写成“47 分钟真实事故”，但当前仓库既不能启动那个历史版本，也无法证明那些数字使用了同一分母。本次修订把文章降级为可重跑的构造演练：`UnboundedInMemoryStore` 让 `orders` 与 `byKey` 各增长 500 条，`BoundedInMemoryStore(100)` 让两张表都停在 100 条。事故排查的可迁移判断仍然保留：修复内存上限时，必须沿数据流检查所有索引，而不是只修第一张 Map。


---

![构造事故演练与双 Map 验证：内存缓存与持久化存储在故障注入下的状态一致性](../../../public/images/service-incident-drill-double-map-verification.svg)

> **图 1**：双 Map 演练：两个索引必须同时有界，否则修复只关掉一半。

## §1 先区分历史事故与当前可复现演练

审计发现旧文至少混用了五组口径：RSS 增量、订单数、请求数、吞吐对照和可能来自另一轮的 heap 数据。比如 `97.8MB → 241.2MB` 的增量是 `143.4MB`，不能同时写成“+180MB”；`5834 → 6274 req/s` 的相对增量约为 `7.54%`，也不能写成 3%。没有 raw 输出、源码 commit、机器环境和分母，直接挑一个数字留下仍然是猜测。

因此本文不再声称“真实事故”“每订单 9.5KB”“10 万订单 1GB”或“压测 RSS 236.8MB”。这些旧说法和原始反例保留在仓库根目录 `review.md` 的 P0-04 条目里，作为待找回证据，而不是继续出现在读者可见的结论中。



![生产事故指挥体系 (ICS: Incident Command System)：指挥官 (IC)、排查官与沟通官协同](../../../public/images/incident-command-system-ic-roles-flow.svg)

> **图 2**：事故指挥体系把角色分开，避免排查与沟通互相拖累。

## §2 构造最小反例：两个索引只进不出

订单服务在写入时同时维护业务查询表和幂等键表：

```mermaid
flowchart LR
  %% 不变量：任一 saveByKey 写入必须同时落到 orders 与 byKey，任一 evict 必须同步删除两侧
  request["POST /orders"] --> claim["saveByKey"]
  claim --> orders["orders: orderId -> Order"]
  claim --> keys["byKey: idempotencyKey -> Order"]
  evict["evict"] -."必须同步删除".-> orders
  evict -."必须同步删除".-> keys
```

> **图 3**：任一 saveByKey 写入必须同时落到 orders 与 byKey，任一 evict 必须同步删除两侧。

构造基线 `app-buggy.ts` 使用 `UnboundedInMemoryStore`。它的价值不是模拟某次历史部署，而是把“写入有两条落点、读取只有一条主路径”变成可以启动的反例。下面是类的关键方法节选，不是完整文件：

```ts
export class UnboundedInMemoryStore implements OrderStore {
  private orders = new Map<string, Order>();
  private byKey = new Map<string, IdempotencyEntry>();

  async saveByKey(key, order, requestFingerprint) {
    // 不变量：同一个 idempotencyKey 只能创建一次订单，重复请求直接返回已有记录
    if (this.byKey.has(key)) return { order: this.byKey.get(key)!.order, created: false, conflict: false };
    // 不变量：幂等索引与业务索引必须同时写入，缺任意一侧都会破坏去重或查询语义
    this.byKey.set(key, { order, requestFingerprint });
    this.orders.set(order.orderId, order);
    return { order, created: true, conflict: false };
  }
  // 反例：这里没有 delete/evict 路径，两个 Map 都只进不出
}
```

业务请求通常只通过 `orders` 读取，不能由一次成功的 GET 推断 `byKey` 没有增长。内存泄漏的排查第一步不是看某个绝对 RSS，而是列出每个写入点、每个索引和每个删除条件。

## §3 当前工件只证明进程内 Map 的容量不变量

`experiments/service/scripts/store-growth.ts` 不依赖网络和 GC，它只验证两个实现的容量不变量：

```bash
cd experiments/service
# 不变量：500 次写入后无界版两表各 500 条，有界版两表都不超过配置上限 100
node scripts/store-growth.ts 500 100
```

Node 24.19.0 本机输出：

```json
// 不变量：500 次写入后两张表各自都不超过 boundedLimit
{"count":500,"boundedLimit":100,"unbounded":{"orders":500,"keys":500},"bounded":{"orders":100,"keys":100}}
```

本次命令、环境和原始 JSON 保存在 `evidence/service-incident-drama/2026-08-16-local/`；这份快照只支持容量不变量，不支持历史事故、RSS 或生产 OOM 结论。

这个输出可以证明：

- 构造基线的两个 Map 都按唯一 key 增长；
- 修复版在 500 次写入后两张表都不超过配置上限；
- `keyByOrderId` 反向索引让驱逐可以同步删除对应幂等键。

它不能证明 RSS 峰值、V8 保留堆、吞吐、线上 OOM 或某次历史事故的时间线。那些问题需要独立进程、固定压测参数、GC/heap profile 和 raw 输出，不能从 Map 的 size 外推。



![不指责复盘文化 (Blameless Postmortem)：从惩罚个人转向修复系统缺陷](../../../public/images/blameless-postmortem-continuous-improvement-loop.svg)

> **图 4**：不指责复盘把注意力从个人转向系统缺陷。

## §4 修一半仍然是错误：容量和一致性要成对测试

下面这类测试比“插入成功”更接近事故不变量：

```ts
it("500 次插入后两张表都不超过容量上限", async () => {
  const store = new BoundedInMemoryStore(100);
  for (let i = 0; i < 500; i++) {
    // 不变量：每次写入使用唯一幂等键，排除去重短路对容量增长的干扰
    await store.saveByKey(`key-${i}`, order(i), `fingerprint-${i}`);
  }
  // 不变量：两个索引都必须有界；只断言 orders.size 会放过只修一半的实现
  expect(store.size).toBeLessThanOrEqual(100);
  expect(store.keySize).toBeLessThanOrEqual(100);
});
```

只断言 `orders.size` 会漏掉最危险的修一半版本：业务查询表看起来有界，幂等索引仍然只进不出。当前实现也把 eviction 的边界写成 `size > maxOrders`，因此上限 100 的语义确实是“最多 100”，不是旧实现中插入后只剩 99 的隐含行为。

## §5 不要把内存上限误写成生产存储方案

有界 Map 只是教学原型的内存不变量。生产订单系统还要回答：

- 订单和幂等记录是否需要重启后保留；
- 多实例是否共享唯一约束；
- 驱逐是否会让同一个 key 再次触发副作用；
- 备份、恢复、TTL、迁移和数据库故障如何处理；
- RSS、heap、external、GC 后保留量和请求延迟分别由什么指标观测。

如果业务数据不能丢，正确方向是把权威记录放进持久化存储，内存只做有明确失效合同的缓存。当前仓库没有 PostgreSQL、部署和恢复演练，因此这里的准确称呼是“构造事故演练”，不是“生产内存泄漏已修复”。

## §6 事故复盘先保住分母，再保住不变量

这次改写保留了故障的工程价值，但撤掉了无法由当前工件支持的故事性数字：

1. 历史事实要有 raw 输出、源码快照和分母，找不回就标待复核。
2. 两个写入索引必须同时拥有容量和删除路径。
3. `Map.size` 回归测试能证明局部不变量，不能替代 RSS、profile、部署和恢复证据。

下一步如果要恢复真实事故文章，应先建立 `unbounded / half-fixed / fixed` 三个可启动快照，再保存至少三轮压测的原始 stdout、RSS/heap 曲线和派生公式。没有这些，继续增加精确数字只会让文章更像事故，而不会让它更可信。

## 总结与重点回溯

回到开头：只修第一张 Map 的“有界”修复仍然是错误，因为同一次写入还会落到第二个索引。可复现的最小反例是两张表各增长 500 条；修复后两张都停在 100 条。事故复盘先确认分母与不变量，再谈历史时间线与 RSS 数字。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 同一次写入会落到多个索引 | 只修一张表会漏掉另一张 | §2 | 图 3 |
| 有界修复必须成对覆盖 | 容量、驱逐与反向索引一起改 | §4 | 图 1 |
| 当前工件只证明容量不变量 | 不覆盖 RSS、吞吐与线上 OOM | §3 | 正文 |
| 内存上限不是生产存储方案 | 进程内 Map 不能替代持久化 | §5 | 正文 |
| 复盘先保住分母 | 无法复算的数字不能当证据 | §6 | 正文 |

> **表 1**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- [Node.js：`process.memoryUsage()`](https://nodejs.org/api/process.html#processmemoryusage)
- [Node.js：诊断内存问题](https://nodejs.org/en/learn/diagnostics/memory/using-heap-snapshot)
