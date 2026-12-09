---
title: "从 OFFSET 漂移重行到 Cursor 游标寻址的分页一致性演进与工程取舍"
description: "在高并发读写场景下，基于 OFFSET 的分页不仅会面临 O(N) 的深分页扫描延迟，还会在并发写入时产生严重的数据重复与空洞。本文通过 SQLite 实验实测重行现象，推导 Keyset 游标寻址与复合索引设计原理。"
publishedAt: "2026-09-14"
updatedAt: "2026-10-21"
tags: ["API 设计", "分页机制", "数据库索引", "SQLite", "系统设计"]
draft: false
featured: false
series: "系统设计手记"
---

## 前言

OFFSET 分页在并发写入下会重行：用户看完第一页后系统插入两条新数据，第二页就会再次看到它们。深分页还会让数据库扫描前 N 行，代价随页码线性增长。
Cursor 分页把“第几页”换成“从哪个位置之后”，用复合有序键做范围扫描。本文用 SQLite 实验演示重行消除与首尾衔接，也说明它换掉了什么。

> **核心命题卡**
> - **核心问题**：并发写入下 OFFSET 分页为何必然产生重行与深分页 O(N) 扫描，Cursor 游标寻址又如何同时消除这两类缺陷？
> - **核心机制**：以 `(ts, id)` 复合有序键把分页条件转成 B-Tree 范围扫描，用 `WHERE (ts, id) < (:last_ts, :last_id)` 维持跨页不重不漏，并把游标封装为不透明 Token。
> - **适用边界**：适用于按有序唯一键连续翻页的动态列表；不支持任意跳页，且依赖与排序完全一致的复合覆盖索引。
> - **关键证据**：`experiments/cursor-pagination/pages.py` 的 SQLite 实验显示，并发写入 2 行后 OFFSET 第一页末尾与第二页开头重叠、重叠率 40%，Cursor 集合交集为空且首尾严格差 1 衔接。

**TL;DR：** 列表分页机制的选择决定了数据一致性与数据库性能下限。在按时间倒序排列的动态列表中，如果在用户请求第一页（5 条）后系统并发写入 2 条新数据，基于 `OFFSET 5` 获取的第二页与第一页会重叠 2 行数据。写入频率越高，重复数据越多。基于 `WHERE ts < last_seen_ts` 的游标分页（Cursor / Keyset Pagination）彻底消除了重行现象，末位与首位精确差 1 衔接。游标方案依托复合 B-Tree 索引可实现常数级 \( O(\log N) \) 快速定位，消除深分页全表扫描，代价是无法直接支持指定页码跳转。

## §1 OFFSET 在并发写入下必然重行，深分页还会全表扫描

Web 应用程序中最直观的分页方式是使用 SQL 的 `LIMIT` 和 `OFFSET` 子句。客户端传入 `page_no` 和 `page_size`，服务端将其转换为：

```sql
-- 不变量：OFFSET 5 依赖查询时刻的物理行位置，任何插入或删除都会改变同一页对应的数据集
SELECT * FROM feed ORDER BY created_at DESC LIMIT 5 OFFSET 5;
```

这种方案实现极简，在只读静态后台中尚可运行。但在高并发业务场景中，它存在两个致命缺陷。

### 1. 并发写入下的数据重叠与遗漏

考虑一个倒序排列的 Feed 流。数据表初始包含自增 ID 从 20 到 1 的 20 条记录。
用户请求第一页（`LIMIT 5 OFFSET 0`），获得记录 `[20, 19, 18, 17, 16]`。

在用户翻看第一页的瞬间，系统并发写入了两条新记录（ID 为 21 和 22）。此时表中前 5 条记录变成了 `[22, 21, 20, 19, 18]`。
用户滑动屏幕加载第二页（`LIMIT 5 OFFSET 5`）。数据库跳过当前的前 5 条记录，返回紧随其后的 5 条记录：`[17, 16, 15, 14, 13]`。

```text
# 不变量：并发插入后，OFFSET 第二页会重复返回第一页已见的元素
初始状态: [20, 19, 18, 17, 16] [15, 14, 13, 12, 11] ...
第一页获取: [20, 19, 18, 17, 16]

写入新数据: [22, 21] 插入头部
当前数据: [22, 21, 20, 19, 18, 17, 16, 15, 14, 13] ...

第二页 (OFFSET 5):
跳过前 5 条 [22, 21, 20, 19, 18]
实际返回:   [17, 16, 15, 14, 13]
                 ▲   ▲
                 这两条记录在第一页已经出现过！
```

用户在第二页重复看到了 `[17, 16]` 两条记录。如果并发删除数据，则会导致部分数据被静默跳过。写入越频繁，列表越失真。

### 2. 深分页的全表扫描开销

当用户或爬虫访问深层页面（如 `OFFSET 100000 LIMIT 10`）时，数据库引擎无法直接跳至第 10 万行。
存储引擎必须从索引树的起始位置依次扫描并物化前 100,010 条记录，随后丢弃前 100,000 条，仅返回最后 10 条。
查询耗时随偏移量呈线性关系 \( O(N) \) 恶化，极易导致数据库 CPU 满载与慢查询堆积。

## §2 Cursor 用 (ts,id) 复合键把分页变成范围扫描

Cursor 分页不再依赖全局物理行偏移，而是依赖上一页最后一条记录的有序唯一键（如时间戳与主键 ID）。

### 1. 状态机与查询形态

在倒序排序中，游标查询将分页条件直接转化为索引范围扫描：

```sql
-- 不变量：游标只锚定上一页末条的 ts，新写入数据的 ts 更大，天然落在范围之外
SELECT id, ts, title
FROM feed
WHERE ts < :last_seen_ts
ORDER BY ts DESC
LIMIT 5;
```

由于数据库利用 B-Tree 索引对 `ts` 进行了有序存储，查询引擎执行一次 \( O(\log N) \) 的树查找，直接定位到小于 `:last_seen_ts` 的第一条记录，并顺序读取 5 条数据。无论翻到多深，查询性能始终保持恒定。

同时，即使系统在列表头部插入了成千上万条新数据，由于游标条件固定为 `ts < :last_seen_ts`，新插入的数据时间戳较大，天然被过滤在外，绝对不会导致已有数据向下漂移而重复返回。

### 2. 方案全方位维度对比

| 评估维度 | OFFSET 分页 | Cursor 游标分页 |
| --- | --- | --- |
| 跨页数据一致性 | 差（并发写入重行，删除漏行） | 强（不重不漏，严格差 1 衔接） |
| 深分页查询复杂度 | \( O(N) \)，延迟随深度线性暴增 | \( O(\log N) \)，常数级毫秒响应 |
| 跳页支持 | 支持任意跳转（如跳至第 10 页） | 不支持任意跳页，仅支持连续翻页 |
| 索引依赖 | 基础索引，易触发回表 | 必须建立复合排序列覆盖索引 |
| 游标保密性 | 无要求 | 需将游标序列化为防篡改 Token |

> **表 1**：OFFSET 与 Cursor 在一致性、性能与跳页能力上的取舍；没有一种分页同时满足全部。

## §3 生产实现要把游标封装成不透明 Token

落地 Cursor 游标分页时，必须解决时间戳冲突与游标安全问题。

### 1. 唯一性决胜列（Tie-Breaker）设计

真实业务中，高并发写入极易产生相同毫秒的时间戳。如果仅根据 `ts < :last_ts` 过滤，具有完全相同时间戳的同批数据会在换页时被整体丢弃。

解决方案是引入严格单调的唯一列（如自增主键 `id`）作为决胜键，并建立联合索引：

```sql
-- 不变量：索引列顺序必须与 ORDER BY 完全一致，否则无法同时满足范围定位与有序返回
CREATE INDEX idx_feed_ts_id ON feed(ts DESC, id DESC);
```

在支持行值比较的数据库（如 PostgreSQL、SQLite 3.15+）中，查询语句写作：

```sql
-- 不变量：行值比较按字典序求值，等价于 ts < last_ts OR (ts = last_ts AND id < last_id)
SELECT * FROM feed
WHERE (ts, id) < (:last_ts, :last_id)
ORDER BY ts DESC, id DESC
LIMIT 5;
```

在 MySQL 等数据库中，若优化器未能有效利用行值比较，可展开为等价的析取范式：

```sql
-- 不变量：展开式必须与行值比较逐条等价，否则同 ts 的记录会在换页处被跳过或重复
SELECT * FROM feed
WHERE ts < :last_ts OR (ts = :last_ts AND id < :last_id)
ORDER BY ts DESC, id DESC
LIMIT 5;
```

### 2. 不透明游标（Opaque Token）封装

不能直接将内部数据库字段（如自增 ID、时间戳）暴露在公开 API 中，否则会暴露内部系统时钟与业务规模，并导致客户端与底层表结构强耦合。
最佳实践是将游标信息序列化为 Base64 编码的不透明字符串：

```ts
interface CursorPayload {
	ts: number;
	id: number;
}

function encodeCursor(payload: CursorPayload): string {
	// 不变量：编码只做 JSON 序列化与 Base64url 转义，不改变 ts/id 的相对排序
	return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

function decodeCursor(token: string): CursorPayload {
	const raw = Buffer.from(token, "base64url").toString("utf-8");
	// 不变量：游标是不可信输入，还原后必须校验 ts/id 的类型与范围，不能直接拼接进 SQL
	return JSON.parse(raw);
}
```

客户端在后续请求中只需原样回传 `?cursor=eyJ0cyI6MTcy...`，服务端解码后还原为 SQL 过滤条件。

### 3. 删除空洞（Tombstone Holes）的处理

如果上一页末尾记录或者中间的某条记录在翻页过程中被删除，游标分页的行为表现为平滑跳过（`c3 = [9, 8, 7, 6, 5]`）。
它不会报错中断，也不会导致数据重复。空洞是数据删除的自然体现，业务客户端直接呈现剩余记录即可。

## §4 实验只证明重行消除，不证明全量索引代价

本机制在 `experiments/cursor-pagination/pages.py` 中通过标准库 SQLite 验证：
- 断言 O1：OFFSET 在并发写入 2 行新数据后，第一页末尾与第二页开头重叠 `[16, 17]`，重叠率达到 40%。
- 断言 O2：Cursor 游标在相同并发写入场景下，集合交集严格为空，实现 0 重行。
- 断言 O3：Cursor 翻页连续性严格成立，第一页末位（18）与第二页首位（17）差 1 衔接。
- 断言 O4：物理删除记录（10, 11）后，游标平滑越过空洞，无异常中断。

## 总结与重点回溯

回到开头：OFFSET 的问题不是 SQL 写法，而是“跳过前 N 行”在并发写入下没有稳定语义，页码越深扫描越贵。Cursor 用 (ts,id) 复合键把分页变成范围扫描，跨页不重不漏，代价是放弃任意跳页并依赖与排序一致的复合索引。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| OFFSET 在并发写入下会重行 | 新数据插入会移动偏移量 | §1 | 正文 |
| 深分页代价随页码增长 | 数据库需扫描前 N 行 | §1 | 表 1 |
| Cursor 用复合键范围扫描 | 排序键必须唯一且有序 | §2 | 实验 |
| 游标应封装为不透明 Token | 避免客户端依赖内部结构 | §3 | 正文 |
| 不支持任意跳页 | 产品需要页码时要另做方案 | §2 / §4 | 表 1 |

> **表 2**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- Markus Winand: "Use the Index, Luke! - Paging Through Results" (<https://use-the-index-luke.com/sql/partial-results/fetch-next-page>)
- GitHub REST API 分页设计规范：<https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api>
- Slack 开发者规范：Evolving API Pagination (<https://slack.engineering/evolving-api-pagination-at-slack/>)
- 站内对照：API 契约与幂等键设计，`/writing/service-api-shape`
- 架构关联：支付回调系统中的对账分页实战，`/writing/service-payment-callback-design`
