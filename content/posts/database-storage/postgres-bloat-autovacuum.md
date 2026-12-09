---
title: "Postgres 表膨胀与 autovacuum 冻结年龄"
description: "Postgres 的 DELETE 之后行其实还在：MVCC 把旧版本就地留在表页面里，回收只能靠 autovacuum 这个清理工。清理工赶不上产废速度，表就膨胀、顺序扫描变慢；xid 冻结年龄逼近 2^31 还会触发强制全表冻结。讲清膨胀税从哪来、怎么量、怎么止血。"
publishedAt: "2026-08-16"
updatedAt: '2026-12-07'
tags: ["Postgres", "MVCC", "运维"]
draft: false
featured: false
series: "数据库原理手记"
---

**TL;DR：** Postgres 靠 MVCC 做多版本，代价是**删掉的行不会真的消失**：旧版本作为死元组留在表页面里，只有 VACUUM 能回收。autovacuum 的默认阈值是 `50 + 0.2 × reltuples`，大表往往要攒到约 20% 死元组才会被清理；持续高 UPDATE/DELETE 下，回收速度追不上产废速度，表就膨胀。更隐蔽的雷是 xid 冻结年龄：32 位事务号以 2^31 为回卷线，逼近时数据库会强制全表冻结甚至拒绝新命令。膨胀税的第一课：**MVCC 的写近乎免费，税单交给了 vacuum。**"

## 前言

`DELETE FROM t WHERE id = 1` 返回 1，很多人就此认为行已经消失。物理上它还在，只是被事务号标记为「不再可见」，等待清理工回收。

本文从 MVCC 的版本残留讲起，解释膨胀如何产生、如何量化、如何止血，并说明 xid 冻结为何是比膨胀更接近停摆的风险。

> **核心命题卡**
> - **核心问题**：Postgres 的 DELETE/UPDATE 为何不立即释放空间？autovacuum 的默认策略何时失效，xid 冻结年龄又如何把膨胀问题升级为停摆风险？
> - **核心判断**：膨胀是「产废率 > 回收率」的必然结果，而回收率受默认阈值、成本限流与最老快照三重约束；治理顺序应是先量化、再调参、最后堵住长事务。
> - **适用边界**：面向 OLTP 与混合负载下的常规表；分区表、逻辑复制槽与超大规模只读副本需额外评估快照滞留。
> - **跳读索引**：版本残留 → §1；VACUUM 三件事 → §2；阈值与成本限流 → §3；量化工具 → §4；冻结与停摆 → §5；治理与 InnoDB 对比 → §6、§7。

---

![PostgreSQL 表膨胀 (Bloat)、Autovacuum 与事务 ID 冻结 (Transaction Freeze) 架构](../../../public/images/postgres-bloat-autovacuum-freeze.svg)

> **图 1**：膨胀、autovacuum 与 xid 冻结构成同一条生命周期：死元组先占住页面，回收跟不上就膨胀，冻结年龄逼近则触发强制全表扫描。

## §1 DELETE 之后行还在：MVCC 把旧版本留在了表页面里

每个元组（tuple）带 `xmin`（插入它的事务号）和 `xmax`（删除或更新它的事务号，无则为 0）。

`DELETE` 不移动行，只把该行的 `xmax` 置为当前事务号；`UPDATE` 则是「插入新版本 + 给旧版本打 `xmax`」两步，不是原地覆盖。

那旧版本何时才算真死？当 `xmax` 对应事务已提交，且该版本比所有仍在飞事务的快照都老，即对任何活事务都不可见时，它成为死元组。

但腾不腾位置不由 DELETE 决定，而由 VACUUM 决定。VACUUM 不来，死元组就永远占着页面——这就是膨胀的第一性来源。

Postgres 把「旧版本留档」做进了表自己的页面，而不是像 InnoDB 那样写进独立 undo 日志（对比见 §7）。同系列的 [事务隔离不是靠锁：MVCC 的版本链与快照账本](/writing/mvcc-isolation-snapshot) 讲快照如何决定「看哪个版本」；本文讲这些被跳过、不再可见的版本如何处置。

## §2 VACUUM 做三件事：回收死元组、维护可见性、推进冻结

手动 `VACUUM t`（不带 FULL）做三件事：

1. **回收死元组**：以「当前最老的活动快照」为界（OldestXmin），把 `xmax` 更老的死元组标记为页面内可复用空间并合并碎片。边界在于：只要有一个长期挂着的读事务或 `idle in transaction` 拖住最老快照，死元组就回收不了。
2. **更新 visibility map**：把整页元组都对当前及未来快照可见的页面置 all-visible 位。它让 index-only scan 可以不回表读堆，代价是可见性需要持续维护。
3. **推进冻结**：把足够老的 `xmin` 标成 Frozen（防回卷，见 §5），并把表的 `relfrozenxid` 前移。

`VACUUM FULL` 是另一回事：它重建整个表文件，能把磁盘空间真正还给 OS，但要拿 ACCESS EXCLUSIVE 锁、长时间阻塞读写，不是日常手段。

## §3 默认阈值为何让大表攒到约 20% 死元组才醒

autovacuum 是常驻清理工：默认开启，最多 `autovacuum_max_workers = 3` 个 worker，每 `autovacuum_naptime = 60s` 醒来扫统计决定是否开工。

某张表是否触发清理，看这个公式：

```text
# 不变量：触发阈值随 reltuples 比例放大，固定 50 只对小表有意义
-- 触发条件：死元组数超过「固定阈值 + 比例 × 估计行数」
n_dead_tup > autovacuum_vacuum_threshold + autovacuum_vacuum_scale_factor × reltuples
```

默认 `threshold = 50`、`scale_factor = 0.2`。逐表代入后，阈值随表体量按比例放大：

| reltuples | 触发需要的死元组数 | 相当于表自身的 |
| :--- | :--- | :--- |
| 1000 | 50 + 200 = 250 | 25% |
| 100 万 | 50 + 200000 = 200050 | 20% |
| 1 亿 | 50 + 20000000 | 20% |

> **表 1**：阈值随 `reltuples` 线性放大，因此大表默认要等死元组占比接近 20% 才触发清理，而非固定条数。

这解释了默认行为：不是 autovacuum 没用，而是它被设计成按比例容忍膨胀、把 CPU 让给业务。代价是那 20% 到来之前，表已经胖了一圈。

公式里的 `reltuples` 来自 `pg_class` 上一次 ANALYZE/VACUUM 的估计值，不是实时行数。bulk load 后忘了 ANALYZE，`reltuples` 严重失真，触发时机也会漂移。

如果业务持续高吞吐 UPDATE/DELETE，清理工还会被成本限流钳住：worker 默认按 `autovacuum_vacuum_cost_delay = 2ms` 与成本上限 200 节流，每秒能扫的页面有限。

于是**产废率 > 回收率**，膨胀开始滚雪球：表越胖，顺序扫描要读的页越多，磁盘越吃紧。

![Autovacuum 成本限流与参数调优：autovacuum_vacuum_cost_limit 动态调度](../../../public/images/autovacuum-cost-limit-throttle-model.svg)

> **图 2**：成本限流决定了清理工的实际回收速度；调大 `autovacuum_vacuum_cost_limit` 或增加 worker 只能缓解，不能替代对最老快照的治理。

还有一个常被忽略的门槛：worker 即使醒了，也只能回收最老活动快照（OldestXmin）之前的死元组。`pg_stat_user_tables.n_dead_tup` 只是采样估计值，不是实时计数。

哪怕死元组量过了阈值，只要有一个长期事务拖住快照，worker 就动不了这些元组。日志里 `n_dead_tup` 只增不减，正是这个信号。

所以 bloat 的完整条件是：**产废率 > 回收率，且最老快照没有被拖住时，回收才真的发生。**

顺带两个事实。其一，UPDATE 只改非索引列时走 HOT（heap-only tuple），新版本尽量塞进旧页、不写索引——堆膨胀照旧，但索引不膨胀。

生产里「表 40GB、索引却很小」往往就是全列 UPDATE 加 HOT 的结果。其二，PG 13 起补了 insert-only 表的坑：`autovacuum_vacuum_insert_threshold = 1000`、`autovacuum_vacuum_insert_scale_factor = 0.2`，让只插不更新的表也会被清理。

在 12 及以前，这类表几乎永远轮不到真空，反回卷真空常常是唯一的清理者。

## §4 先量再治：用 pg_stat_user_tables 与 pgstattuple 量化膨胀

膨胀靠感觉没用，先量化。两把尺子各有精度与代价。

**第一把：pg_stat_user_tables**（统计视图，随时可查）。

```sql
-- 不变量：n_dead_tup 是统计采样估计，不能当作精确膨胀率
-- 粗看死元组与上次 autovacuum 时间；n_dead_tup 是采样估计值
SELECT n_live_tup, n_dead_tup, last_autovacuum, autovacuum_count, vacuum_count
FROM pg_stat_user_tables
WHERE relname = 'orders';
```

`n_dead_tup` 是最近一次统计采样到的死元组数，粗略膨胀率为 `n_dead_tup / (n_live_tup + n_dead_tup)`。

它同时告诉你上次 autovacuum 何时跑、跑过几次。如果 `n_dead_tup` 常年居高而 `last_autovacuum` 停滞，说明回收没跟上。

**第二把：pgstattuple**（需要先建扩展，逐页读表，结果精确）。

```sql
-- 不变量：pgstattuple 逐页扫描给出精确值，代价高，大表必须避开高峰
-- 逐页扫描，给出精确的死元组比例；大表请挑低峰期执行
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT table_len, tuple_count, dead_tuple_count,
       round(dead_tuple_percent, 1) AS dead_tuple_percent
FROM pgstattuple('orders');
```

`dead_tuple_percent` 是死元组占表字节的精确比例，也就是「膨胀税」的账单。

配套 Docker 实验（`experiments/postgres-bloat/`，PostgreSQL 16，原始输出见 `evidence/postgres-bloat/2026-08-18-local/run.log`）实测：10 万行表一次全表 UPDATE，在 REPEATABLE READ 快照事务拖住旧版本时，`dead_tuple_percent` 从 0 涨到 44.3%，`dead_tuple_count=100000`，页面 free 只剩 0.8%。

`VACUUM` 后归零，但表文件仍是 19MB；关掉表级 autovacuum 再制造 30 万死元组，65 秒内 `last_autovacuum` 自动更新、死元组清空。

实验还揭示一个反直觉点：**autocommit 单条 UPDATE 反而测不出 bloat**——旧版本对新快照立即可见性消失，插入路径会顺手 prune 掉它们。

实测 `dead_tuple_count` 归零、只剩 `free_percent` 上涨；死元组积累必须有一个更老的活快照钉住回收时机。注意 pgstattuple 会扫全表，生产大表挑低峰期跑。

## §5 冻结年龄逼近 2^31：强制全表冻结与停摆防线

比 bloat 更怕的是回卷。事务号 xid 是 32 位，完整周期 2^32 ≈ 43 亿次；但 Postgres 只在模 2^32 空间的前一半（**2^31 ≈ 21.5 亿**）里判断「谁新谁旧」。

比这更老的 xid 一律视为已冻结。官方文档《Routine Vacuuming》的「Preventing Transaction ID Wraparound Failures」讲得很直白：最老未冻结事务年龄一旦越过 2^31，回卷后新事务号会「掉回过去」，旧数据将全部不可见。

这是数据损坏级故障，防御分两档。

- **常规档**：`autovacuum_freeze_max_age = 200000000`（2 亿，官方默认）。任何表的 `age(relfrozenxid)` 超过它，autovacuum 会**无视该表 `autovacuum_enabled = off`**，强制做一次全表冻结。冻结会把足够老的 `xmin` 标成 Frozen，等价于「无条件可见」，从而前移 `relfrozenxid`、把年龄归零。
- **保命档**：官方文档给出，距离回卷线还剩约 1000 万事务时开始打 `WARNING: database … must be vacuumed within N transactions`；剩不到约 100 万事务时，数据库**直接拒绝新命令**，只能停库进单用户模式 VACUUM。停摆不是「可能」，是设计好的最后防线。

监控命令：

```sql
-- 不变量：冻结年龄必须持续监控，越过 2^31 前必须完成 VACUUM
-- 检查数据库与单表的 xid 冻结年龄；age 越大越接近回卷线
SELECT datname, age(datfrozenxid) FROM pg_database;
SELECT relname, age(relfrozenxid) FROM pg_class
WHERE relkind = 'r' ORDER BY 2 DESC LIMIT 10;
```

两个衍生参数一并说清（官方文档给出）：`vacuum_freeze_table_age` 决定普通 VACUUM 何时从「只扫可见位不全的页」升级为 aggressive 全表冻结，默认被钳在 `0.95 × autovacuum_freeze_max_age`。

把 `autovacuum_freeze_max_age` 调大，可以降低强制冻结频率，但会推迟 `relfrozenxid` 前移。取舍是用更久的历史事务号空间，换更少的全表冻结 I/O；逼近 2^31 的风险线也因此前移，不是免费的。

实操里最常见的两种坑：**insert-only 大表**（12 及以前，靠 §3 的 insert 阈值解决）和**平时不清理、某夜被迫全表冻结**——几百 GB 的表扫全表，I/O 打满一整晚。

所以反回卷真空和 bloat 是同一笔税的两面：平时不想缴，最后强制缴一次更贵的。

## §6 监控与止血：从调参到 VACUUM FULL 的治理顺序

膨胀税的完整治理顺序如下。

1. **日常监控**：`n_dead_tup / (n_live_tup + n_dead_tup)` 超过 20% 且 `last_autovacuum` 长期不更新就报警；`age(relfrozenxid)` 超过 1 亿（`autovacuum_freeze_max_age` 的一半）就该排冻结计划。
2. **调参数**：热点表用存储参数覆盖阈值——`ALTER TABLE t SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_vacuum_threshold = 500)`；清理工追不上时调大 `autovacuum_max_workers` 或 `autovacuum_vacuum_cost_limit`。取舍：清理越勤表越瘦，但 vacuum 本身吃 CPU/I/O。
3. **堵源头**：排查长期挂着的读事务。一个 `idle in transaction` 会把 OldestXmin 拖住，真空回收不动任何死元组；`pg_stat_activity` 里 `xact_start` 很老的行就是嫌疑人。
4. **止血**：`VACUUM t` 不阻塞读写，但**只回收死元组、不缩表文件**；要把磁盘还给 OS，得上 `VACUUM FULL`（ACCESS EXCLUSIVE 锁，读写全停）或 `pg_repack`（影子表 + 触发器在线迁移，但要约 1.5 倍临时磁盘）。取舍：在线但贵，离线但简单。

**普通 VACUUM 不缩文件这一点，多数首次踩坑的人会看错。**

## §7 与 InnoDB undo 的分野：同一道题的另一个方向

两者的语义承诺完全不同：

| 维度 | Postgres bloat | InnoDB undo log |
| :--- | :--- | :--- |
| 旧版本放哪 | 表自己的页面里（就地多版本） | 独立 undo 日志，页面只存当前值 |
| 用途 | 只占空间、拖慢扫描，**不提供回滚** | 既管回滚，也管 MVCC 读旧版本 |
| 回滚成本 | 几乎为零——新版本直接判死即可 | 写时就要付 undo 的账 |
| 清理者 | autovacuum / VACUUM，回收=腾表空间 | purge 线程按最老快照清理，空间还给 undo |

> **表 2**：Postgres 把旧版本留在表页、把清理责任外置给 vacuum；InnoDB 把旧版本写进 undo、在写路径预付费，两者只是把同一笔税放在不同位置。

为什么 Postgres 这么设计：旧版本就地留档，写路径**不需要额外写 undo**，UPDATE 变成纯指针操作、写放大低于 InnoDB。

代价是清理责任从「写路径顺便记账」转交给外部 vacuum，而且不能一直欠着：欠着是 bloat，欠到 2^31 是停摆。

这就是膨胀税的本质：**MVCC 的免费写不是真的免费，只是把税单从写路径挪到了清理路径。**

MySQL 是镜像的另一面：写时要付 undo 的账，表与清理解耦。所以 MySQL 的课后题是 undo 膨胀，Postgres 的课后题是 bloat——同一道题的两个方向。

实验入口：`experiments/postgres-bloat/` 的 docker 脚本（01 建表造数 → 02 两会话制造死元组 → 03 测量 → 04 VACUUM 重测 → 05 看 autovacuum 自醒）。按 README 顺序跑一遍，就能看到「44.3% 死元组 → VACUUM 后归零但表不缩」与「autovacuum 自动醒来」两个画面。

## 总结与重点回溯

Postgres 的膨胀不是某个参数没调好，而是 MVCC 把旧版本留在表页后必然产生的清理债。DELETE 只改 `xmax`，VACUUM 才谈回收；autovacuum 默认按比例容忍膨胀，遇到长事务与成本限流就追不上产废速度。

比膨胀更危险的是 xid 冻结：它把「空间浪费」升级成「数据库停摆」。因此治理顺序必须是先量化、再调参、最后堵住拖住最老快照的长事务，而不是一上来就 `VACUUM FULL`。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| DELETE/UPDATE 不立即释放空间 | 由 MVCC 就地多版本决定；旧版本对活事务可见期间不可回收 | §1 | 图 1 |
| VACUUM 回收受最老快照约束 | 存在长事务或 `idle in transaction` 时回收停摆 | §2、§6 | 图 1 |
| 默认阈值让大表攒到约 20% 才清理 | `scale_factor = 0.2` 且 `reltuples` 准确时成立 | §3 | 表 1、图 2 |
| 产废率 > 回收率导致膨胀滚雪球 | 成本限流与 worker 数不足时加剧 | §3 | 图 2 |
| pg_stat_user_tables 是估计，pgstattuple 才精确 | 前者用于趋势，后者用于定责；逐页扫描需低峰执行 | §4 | 代码块、`evidence/postgres-bloat/2026-08-18-local/run.log` |
| 冻结年龄逼近 2^31 会强制全表冻结乃至停摆 | 超过 `autovacuum_freeze_max_age` 即触发；超过 2^31 拒绝新命令 | §5 | 图 1、代码块 |
| 普通 VACUUM 不缩表文件 | 只回收死元组；缩文件需 `VACUUM FULL` 或 `pg_repack` | §6 | 表 2 |
| Postgres 与 InnoDB 只是税单位置不同 | 前者清理外置，后者写路径预付费 | §7 | 表 2 |

## 参考资料

1. PostgreSQL 官方文档：Runtime Configuration — Autovacuum（默认参数）—— https://www.postgresql.org/docs/current/runtime-config-autovacuum.html
2. PostgreSQL 官方文档：Routine Vacuuming（含 Preventing Transaction ID Wraparound Failures 的告警与停摆阈值）—— https://www.postgresql.org/docs/current/routine-vacuuming.html
3. PostgreSQL 官方文档：pgstattuple 扩展（dead_tuple_percent）—— https://www.postgresql.org/docs/current/pgstattuple.html
4. PostgreSQL 官方文档：The Statistics Collector（pg_stat_user_tables 视图）—— https://www.postgresql.org/docs/current/monitoring-stats.html
5. PostgreSQL 13 发布说明：autovacuum_vacuum_insert_threshold 等新参数 —— https://www.postgresql.org/docs/13/release-13.html

> 延伸阅读：
> - MVCC 快照怎么决定版本可见性，见同系列[事务隔离不是靠锁：MVCC 的版本链与快照账本](/writing/mvcc-isolation-snapshot)
> - InnoDB 的 undo 日志三本账，见[MySQL 的三条日志：redo、undo、binlog 各记一本账](/writing/mysql-redo-undo-binlog)
> - 索引侧的另一半膨胀（页分裂导致填充率塌陷、写放大），见[B+Tree 的写放大来自分裂：16KB 页与随机主键的代价](/writing/btree-page-split-write-amplification)
