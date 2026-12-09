---
title: "统计过期不改变执行计划，执行代价却被过期统计改写"
description: "MySQL 8.0.46 本机实验：UPDATE 全表 100% 行后不 ANALYZE，同一条查询估算既可能高估(a=55 估 5000 实 0 行)也可能低估(a=5 估 25 万实 50 万)。统计过期最危险的不是计划翻转，而是计划看似正确、实际代价被统计撒谎。"
publishedAt: "2026-08-19"
updatedAt: "2026-12-08"
tags: ["MySQL", "数据库", "源码考古"]
draft: false
featured: false
---

**TL;DR：** 我原来以为"统计过期 → 执行计划漂移"是一回事，实验做下来发现不是。MySQL 8.0.46 本机实验：表 `STATS_AUTO_RECALC=0`、50 万行 `a` 均匀分布，`ANALYZE` 后 `UPDATE` 把 100% 行的 `a` 改成 5，不 `ANALYZE` 同会话内实测——**`WHERE a=55` 估算 5000 行（实际 0 行，高估 5000 倍），`WHERE a=5` 估算 25 万行（实际 50 万，低估 2 倍），`a BETWEEN 50 AND 60` 估算 98722（实际 0 行）**。

索引没变、计划没变、EXPLAIN 每一列都没变，变的只有真实代价。结论因此翻转过来了：**统计过期最危险的不是"计划改变"，而是"计划看起来没变，执行成本被统计撒谎"**；且统计是采样近似（`innodb_stats_persistent_sample_pages` 默认只采 20 个叶子页），不是数据快照，靠一次 ANALYZE 到位是幻想。

## 前言

统计过期常被简化为“执行计划会漂移”。这个说法把两个可分离的现象混在一起：计划形态的变化，与计划代价输入的变化。本机实验里，索引没变、EXPLAIN 没变，真实代价却被过期统计改写。

本文先看 InnoDB 持久统计如何采样，再对照等值、范围与 join 三类查询在统计冻结后的行为，最后给出排查与修复的边界。

> **核心命题卡**
> - **核心问题**：统计过期之后，优化器究竟在哪个环节失真，为什么 EXPLAIN 看起来正常、查询却变慢？
> - **核心判断**：统计过期首先污染的是代价估算而非计划形态；估算误差方向由数据分布变化与采样路径共同决定，不能假设"只会高估"或"只会低估"。
> - **适用边界**：结论来自 MySQL 8.0.46 单机 docker 实验，`STATS_AUTO_RECALC=0` 代表统计完全冻结的极端形态；自动重算开启时只缩短滞后窗口，不改变机制。
> - **跳读索引**：采样模型 → §1；等值查询 → §2；范围查询 → §3；join → §4；修复边界 → 总结

---

![MySQL InnoDB 统计信息漂移：统计过期不改变物理计划 vs 坏统计引发慢查询索引误选](../../../public/images/mysql-innodb-statistics-drift-execution-plan.svg)

> **图 1**：统计过期时物理计划可以完全不变，真正被改写的是每次回表与 join 的代价估计。

## §1 统计不是数据快照而是采样估算

InnoDB 的持久统计（`STATS_PERSISTENT=1`，8.0 默认）把关键基数存进 `mysql.innodb_index_stats` 表，但它是**采样估算**：`innodb_stats_persistent_sample_pages` 默认每索引只采样 20 个叶子页，估算出 `n_diff_pfx01`（前缀基数）、`n_leaf_pages` 等。所以统计天生带噪声，过期与否只是"噪声外叠加的误差"。

关键设定是：**`STATS_AUTO_RECALC=0` 只拒绝后台自动重算**，不拒绝 `ANALYZE TABLE` 的显式重算。生产里两种形态都有——有人开着自动重算（10% 行变化才触发，异步、滞后），有人干脆关掉自己做调度。本文演示后者，也就是"统计完全冻结"的极端形态；自动重算开着时，滞后窗口内的行为与此一致，只是窗口更短。

本机实验（`experiments/mysql-stats-drift/clean-test.sql`）：

```sql
CREATE TABLE clean_t (
  id INT PRIMARY KEY AUTO_INCREMENT,
  a  INT NOT NULL,
  KEY idx_a (a)
) ENGINE=InnoDB STATS_AUTO_RECALC=0;
-- 不变量：STATS_AUTO_RECALC=0 关闭自动重算，统计只在显式 ANALYZE 时更新

-- 50 万行，a 均匀分布 0..99，每值约 5000 行
ANALYZE TABLE clean_t;
-- 不变量：ANALYZE 采样入库的基数在数据变更后保持冻结，除非再次 ANALYZE

UPDATE clean_t SET a = 5;
-- 不变量：更新数据不会同步改写 mysql.innodb_index_stats

EXPLAIN SELECT * FROM clean_t WHERE a = 55;
-- 不变量：EXPLAIN 的 rows 读取持久统计，不重新扫描当前数据
SELECT COUNT(*) FROM clean_t WHERE a = 55;
-- 实际 0 行
```

![MySQL CBO 成本模型数学解析：I/O 成本 (io_cost) 与 CPU 计算成本 (cpu_cost) 判定](../../../public/images/mysql-cbo-cost-formula-math-breakdown.svg)

> **图 2**：CBO 用 io_cost 与 cpu_cost 折算候选计划，任一基数输入失真都会直接污染代价比较。

## §2 等值查询的估算脱节方向由分布决定

```
# 不变量：同一会话内不执行 ANALYZE，统计表不更新
阶段 1（统计新鲜）:
  EXPLAIN a=5   → ref idx_a rows=5000    实际 5000   ✓
  EXPLAIN a=55  → ref idx_a rows=5000    实际 5000   ✓

# 不变量：a=55 与 a=5 共享同一份过期统计，误差方向由分布变化决定
阶段 2（100% 行改 a=5，不 ANALYZE，同会话）:
  EXPLAIN a=55  → ref idx_a rows=5000    实际 0 行   ✗ 高估 5000 行（方向一）
  EXPLAIN a=5   → ref idx_a rows=249828  实际 50 万   ✗ 低估 2 倍（方向二）
```

同一时刻、同一张表、同一索引，`a=55` 被高估（以为还有 5000 行，实际 0），`a=5` 被低估（以为 25 万，实际 50 万）。**估算既可能高估也可能低估，方向取决于分布怎么变、优化器拿统计怎么推**，共同点是优化器相信的基数都是错的。

索引没变、计划没变、EXPLAIN 输出每一列都没变，变的是真实代价（回表次数）。这是最容易被"EXPLAIN 看着正常"骗过去的形态：慢查询排查时看到 ref + rows=5000，完全符合预期，谁也不会想到真实行为完全不同。

## §3 范围查询同样冻结在旧统计上

```
# 不变量：范围估算只读持久统计，不随数据分布变化
阶段 1: EXPLAIN a BETWEEN 50 AND 60 → range idx_a rows=98722  （实际约 5.5 万，量级对）
阶段 2: 同 SQL                        → range idx_a rows=98722  （实际 0 行，高估 10 万倍）
```

范围查询的估算同样冻结（98722 纹丝不动），实际却是 0 行。一个本机可复现的细节是：**分布改变后，部分查询的估算会被更新、部分完全冻结，方向不可预测**——实验 2 中 `a=5` 跳到 249828（接近实际量级），`a=55` 与范围查询则纹丝不动。

不必纠结哪条路径被触发，优化器 dive 与统计维护时机都可能介入。**两种形态的共同根因一致：优化器相信它读到的统计，而统计已与数据脱节。**生产里见到"计划突然翻转"，很大概率是同一根因的另一张脸。

![MySQL 统计信息校准：ANALYZE TABLE 采样重算与 MySQL 8.0 直方图 (Histogram) 治理](../../../public/images/mysql-analyze-table-histogram-rebuild.svg)

> **图 3**：ANALYZE 通过采样页重算基数与直方图，采样页不足时噪声无法靠一次重算消除。

## §4 join 驱动表选择被系统性带偏

把查询换成 `small JOIN big ON big.a = small.a WHERE small.id = 50`，其中 `big` 是 50 万行、90% 行改 a=5 的同款表：

```
# 不变量：join 右侧基数完全由 big.idx_a 的持久统计决定
崩塌前: small const(1 行) → big ref idx_a rows=5000   ← 对
崩塌后未 ANALYZE: 完全不变(rows=5000)                  ← 实际 45 万行
```

`big` 估 5000 行参与 join，右侧成本被低估 90 倍。若 small 不是单行 const 而是 1000 行，优化器会用错误基数决定驱动表与嵌套循环顺序——**错误的不是索引，是索引的"身价"**。`big` 的持久统计入库值同样暴露了采样噪声：`idx_a n_diff_pfx01=0`、`n_diff_pfx02=480157`，前缀基数落在采样噪声里，ANALYZE 也救不回来。

## 总结与重点回溯

三个实验共同的教训翻了个个：统计过期不等于计划变化，多数时候 EXPLAIN 看着完全正常，代价却被统计撒谎。排查慢查询时，"EXPLAIN 符不符合直觉"这个判定默认不可用，因为你看到的是采样估算，不是当前数据。

修复也不能指望一次 ANALYZE。它只是重新采样，采样页小则噪声依旧（`n_diff_pfx01=0` 就是噪声实例）。生产上更可靠的做法是：热点表配持久统计、定期 ANALYZE、大变更后主动 ANALYZE，并把 `innodb_stats_persistent_sample_pages` 从默认 20 提到 32–64。

更根本的修复是**让访问路径与统计解耦**：能用覆盖索引或常量条件就不依赖基数判断；join 顺序敏感的场景显式 `STRAIGHT_JOIN` 或改写连接条件，把优化的赌注押在确定的物理路径上，而不是压在 20 页采样的运气上。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 统计过期首先污染代价估算，而非计划形态 | `STATS_AUTO_RECALC=0` 或自动重算的滞后窗口内 | §2 / §3 | 图 1、图 2 |
| 估算误差方向由分布变化与采样路径决定 | 持久统计未随数据更新 | §2 | 本机 EXPLAIN 输出 |
| join 右侧基数失真会带偏驱动表选择 | 连接列基数来自过期统计 | §4 | `n_diff_pfx01=0`、`n_diff_pfx02=480157` |
| 路径与估算解耦比单次 ANALYZE 更可靠 | 覆盖索引、常量条件或 `STRAIGHT_JOIN` 可用 | 总结 | 实验 1–3 |

> **表 1**：四类判据的共同前提是"统计是采样近似"；一旦忘记这一点，ANALYZE 会被误当成数据快照修复。

复现：`experiments/mysql-stats-drift/clean-test.sql`（同一会话一次性完成"新鲜→崩塌→同会话 EXPLAIN"）于本机 docker `mysql:8.0.46`，另有 `drift2.sql` / `drift3.sql` 交叉验证；EXPLAIN 原样输出与入库统计存于 `evidence/mysql-statistics-drift-plan/2026-08-19-local/`。基数估算的具体数值随采样页、表数据分布波动，但"统计过期→估算失真，方向不定→计划冻结在旧认知"的机制跨版本稳定。

下一步可执行：挑一条生产里"明明走了索引还是很慢"的查询，跑 `EXPLAIN` 对照实际 `COUNT(*)`。若 rows 偏差超过 10 倍，先把这张表列入定期 ANALYZE 名单，再回头看统计采样页配置。

## 参考资料

- [MySQL Optimizer Statistics 文档（8.0）](https://dev.mysql.com/doc/refman/8.0/en/optimizer-statistics.html)
- 本仓库实验：`experiments/mysql-stats-drift/`；原始输出：`evidence/mysql-statistics-drift-plan/`
