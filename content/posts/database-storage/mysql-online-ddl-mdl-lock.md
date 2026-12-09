---
title: "MDL 锁与 MySQL 在线 DDL 的排队代价"
description: "ALTER TABLE 的『在线』只在线在真空里：MDL 的可升级共享锁在 DDL 进入时到手、结束切换时升级成排他，一条长事务就能让整表读写排队到 lock_wait_timeout。拆 MDL 互斥、COPY/INPLACE/INSTANT 谱系与 gh-ost 为何仍不可替代。"
publishedAt: "2026-08-16"
updatedAt: '2026-12-07'
tags: ["MySQL", "DDL", "MDL", "性能"]
draft: false
featured: false
series: "数据库原理手记"
---

# MDL 锁与 MySQL 在线 DDL 的排队代价

**TL;DR：** MySQL 的 ALTER TABLE 号称“在线 DDL”，但 DDL 进入时要拿可升级共享 MDL、切换时再升级成排他；任何 DML 都持共享档，二者天生互斥。一条不提交的长事务就能让 ALTER 停在 `Waiting for table metadata lock`，并把它挂起的排他请求连同整表读写拖进队列；`lock_wait_timeout` 默认为一年，没人干预就排到超时。gh-ost 仍不可替代，在于用影子表加原子 rename 把长持有压成一次短切换。

## 前言

在线 DDL 的名字容易让人误以为 ALTER 不锁表。真正决定线上事故形态的，不是“拷贝整表要多久”，而是元数据锁（Metadata Lock，MDL）在 DDL 入口与切换两个瞬间的排他升级。

本文从一条加索引的 ALTER 出发，拆开 MDL 的互斥拓扑、COPY / INPLACE / INSTANT 三档算法谱系与第三方工具的取舍，回答一个具体问题：为什么明明是“在线”DDL，一条长事务还是能让整张表读写排队。

> **核心命题卡**
> - **核心问题**：为什么 Online DDL 仍会被一条长事务卡死整表读写，gh-ost / pt-osc 到底补上了哪块缺口？
> - **核心判断**：在线 DDL 只消除了“拷贝整表”的执行成本，没有消除入口与切换两道 MDL 排他窗口；事故根因是长事务让排他请求悬空，不是 DDL 本身有多重。
> - **适用边界**：MySQL 5.6+（INPLACE）与 8.0（INSTANT）的在线变更；小表、短事务场景无需引入第三方工具。
> - **跳读索引**：排队现场 → §1；MDL 两种档位 → §2；算法谱系 → §3；gh-ost/pt-osc → §4；判断分级 → §5；实验复现 → §6。

---

## §1 一条长事务就能让整表读写排队：MDL 的升级互斥才是放大机制

先立场景：线上订单表 5000 万行，开发在压测后补一条索引。

```sql
-- 不变量：大表加索引也要经过 MDL 准入与切换两道窗口
ALTER TABLE orders ADD INDEX idx_uid (user_id);
```

![MySQL Online DDL 的 MDL 元数据锁排队与阻塞雪崩模型](../../../public/images/mysql-online-ddl-mdl-queue.svg)

> **图 1**：长事务手里的共享 MDL 让 DDL 的排他升级悬空，后续共享请求只能排在它后面，整表读写被一条语句拖入阻塞雪崩。

执行这条语句期间，接口突然开始大面积超时，监控里 `orders` 表的所有读请求耗时飙到秒级。大部分人的第一反应是“重建索引把磁盘 IO 打满了”，但真正卡住读写的往往不是重建本身，而是元数据锁。时间线是这样的：

1. 某个服务里有一个“开了不提交”的事务，它碰过 `orders` 表（比如一次 `SELECT` 之后去做跨服务调用，事务一直挂着）。
2. ALTER 执行完自己的数据工作，走到提交切换那一步，需要把元数据锁从“可升级共享”升级成排他；长事务手里那枚共享锁不撒手，ALTER 停在 `Waiting for table metadata lock`。
3. 排他请求一旦在队列里挂起，之后任何想碰 `orders` 的 `SELECT`/`UPDATE` 都会排到它后面，而不是插队——这张表的所有读写开始排队。
4. 如果长事务一直不结束，ALTER 要等满 `lock_wait_timeout` 才会放弃，而这段等待里每一条 DML 都在陪它等。

`SHOW FULL PROCESSLIST` 里就是这行（实验脚本的预期输出，见 §6）。

```text
-- 关键观察：State 停在元数据锁等待，Time 即已排队秒数
| Id | User | db        | Command | Time | State                           | Info                                           |
| 11 | root | ddl_demo  | Query   |   9  | Waiting for table metadata lock | ALTER TABLE big_table ADD INDEX idx_val (val)  |
```

```mermaid
flowchart LR
    %% 不变量：共享档与排他档互斥，排他请求悬空会把后续共享请求一起拖入队列
    LT["长事务: SELECT ... 开着不提交<br/>持有共享元数据锁"] --> BLOCK{"DDL 提交切换要<br/>升级成排他锁"}
    BLOCK -->|"互斥, 等待"| WAIT["ALTER: Waiting for table metadata lock"]
    WAIT --> Q["新到的 SELECT/UPDATE 排进队尾<br/>这张表读写全卡"]
```

> **图 2**：只要排他请求在队列中悬空，新的共享请求就无法插队，这正是“一条 ALTER 卡住全部读写”的放大路径。

这里的关键不在慢查询：一条在 autocommit 下毫秒级就跑完的 `SELECT`，一旦被包进“开着不提交”的事务里，它那枚共享元数据锁就变成烫手山芋。慢不是它造成的，它只是把门从里面别住了。

## §2 DML 要共享、DDL 要排他：MDL 的两种档位与事务级持有

MDL 锁的是“这张表的元数据”，和 InnoDB 的行锁、表锁是两层东西——`UPDATE t SET ...` 先拿 MDL 共享锁（确认表结构没变），再在引擎层拿行锁改数据。对应用层而言，MDL 对外可以归纳成两类。

| 锁 | 谁拿 | 什么时候释放 |
| :--- | :--- | :--- |
| SHARED（共享） | 一切 DML：SELECT / INSERT / UPDATE / DELETE | autocommit 下语句结束即放；显式事务里持有到事务结束 |
| EXCLUSIVE（排他） | 一切 DDL：ALTER / DROP / RENAME / TRUNCATE | DDL 结束 |

> **表 1**：共享档彼此兼容，排他档与所有档冲突；DDL 一旦持排他，表上就没有任何读写能过。

内部实现其实比两分法细：`performance_schema.metadata_locks` 能看到 `SHARED_READ`、`SHARED_WRITE`、`SHARED_UPGRADABLE`、`EXCLUSIVE` 等 8 种。但方向不变——DDL 开始取“可升级共享”档，执行完毕切换瞬间升级成排他档；对外你看到的就是“DML 要共享、DDL 要排他，两者互斥”。这个升级动作，正是 §6 实验里 `EXCLUSIVE` 处于 `PENDING` 的那一行。

MDL 的两条反直觉性质，决定了事故形态。

1. **持有粒度是“事务级”不是“语句级”**：autocommit 的 `SELECT` 语句结束即放；但显式事务里碰过的表，MDL 持有到提交/回滚。这是“占着茅坑”的根因——一个空闲的长事务，占的是别人做 DDL 的资格。
2. **排他请求挂起后，新共享请求不会插队**：MDL 队列按请求到达顺序排，后来的 `SELECT` 只能排在等待的排他请求后面。于是一条长事务本身不碍事（它占的是共享档，和别人的共享档兼容），但它让排他锁悬空，把整张表拖进排队。

配套的 `lock_wait_timeout`，官方文档给出的默认值是 **31536000 秒（365 天）**。意思是没人干预的话，这条 ALTER 会老实等一年才报 `ERROR 1205` 放弃——期间整表读写一直在排队。事故高发不是 DDL 本身有多重，是这个默认值把“卡住”的代价放到了最大。

## §3 在线 DDL 只拆掉了拷贝，拆不掉两道排他窗口：COPY / INPLACE / INSTANT 谱系

“在线”打折的第一刀在名字上：Online DDL 不是全程在线，是**先拿到元数据锁的准入资格（一枚执行完会升级成排他的可升级共享档）才开工，结束切换时再升级成排他**。5.6 引入的 INPLACE 只是把执行期的“拷贝整表”换成“原地改页”，这两道元数据锁窗口一个不少——它们才是锁事故的来源，算法解决不了。

MySQL 8.0 里 DDL 有三档算法。

| | INSTANT | INPLACE | COPY |
| :--- | :--- | :--- | :--- |
| 本质 | 只改元数据，不动数据页 | 原地改页 / 重建二级索引 | 新建整表 → 逐行拷贝 → 切换 |
| 额外磁盘 | 无 | 索引构建用临时文件，不整表复制 | 约一份整表空间 |
| 并发 DML | 全程可 | LOCK=NONE 时执行期可 | 不支持 LOCK=NONE，写入被挡 |
| 时间量级 | 秒级（不随行数涨） | 随表大小涨，但无 IO 翻倍 | 最慢 + 写放大最重 |
| 支持范围 | 仅少数操作 | 索引 / 加删列等多数 | 几乎所有操作（保底） |

> **表 2**：三档算法解决的是“执行期怎么改数据”，不解决入口与切换两次排他窗口；越往下保底能力越强，代价也越重。

**INSTANT**（8.0.12+）：只改元数据、不碰数据页，耗时与行数无关，是加列的最优解。但官方文档给出的支持面很窄，例如：表尾加列（8.0.12+）、删列（8.0.29+）、改列默认值（8.0.12+）、加/删虚拟生成列、改列名。加索引不支持——索引本质上要生成新叶子页，不是元数据能描述的。

**INPLACE**（5.6+）：原地改。加索引、加删列大多走这条。执行期配合 `LOCK=NONE` 允许并发 DML，代价是执行期那些并发变更要记进 **online row log**（独立于 redo，受 `innodb_online_alter_log_max_size` 控制、落临时文件），commit 阶段在排他锁下回放到新结构上。

**崩溃不续跑**：恢复时回滚/清理半成品，DDL 必须重跑（Online DDL 不可恢复）。**但两道排他窗口照旧**——开头准入、结尾切换，任何一道窗口里有长事务，就回到 §1 的排队现场。

**COPY**：最保底也最贵。新建一张同结构的新表，逐行拷贝老数据，完成后 rename 切换。需要约一份整表空间，磁盘和 IO 都翻倍，且不支持 `LOCK=NONE`（拷贝期间写入被挡）。加列但没法 INSTANT/INPLACE（比如列加到中间、无默认值）时就会掉进这条。改主键只能走 COPY（聚簇索引要整体重建）。

具体操作能走到哪一档，官方文档给过支持矩阵，常见几条如下。

| 操作 | INSTANT | INPLACE | 备注 |
| :--- | :--- | :--- | :--- |
| 表尾加列（有默认值） | ✓ 8.0.12+ | ✓ | 最省的做法 |
| 删列 | ✓ 8.0.29+ | ✓ | 8.0.29 前删列只能 INPLACE/COPY |
| 加二级索引 | ✗ | ✓ | 大表加索引的默认路径 |
| 删索引 | ✗ | ✓ | 只删元数据 |
| 改列类型 | ✗ | 仅少数 | 多数要 COPY |
| 改主键 | ✗ | ✗ | 只能 COPY |

> **表 3**：同一句 ALTER 能落到哪一档，由操作类型决定；INSTANT 覆盖窄，加索引与改主键都绕不开更重的路径。

配套还有 `ALGORITHM` / `LOCK` 两个参数。`ALGORITHM=INSTANT|INPLACE|COPY|DEFAULT` 限定算法档位；`LOCK=NONE`（读写都放行）| `SHARED`（放行读、挡写）| `EXCLUSIVE`（全挡）限定你能接受的最小并发。

注意语义是“你请求的并发度必须能被满足，否则报错而不是偷偷降级”：`ALGORITHM=INSTANT` 撞上不支持的操作为报“does not support this operation”，`LOCK=NONE` 撞上 COPY 为报错。所以实际写 DDL 时，习惯是 `ALGORITHM=INPLACE, LOCK=NONE` 尽力而为——跑不了就退 `ALGORITHM=COPY, LOCK=SHARED` 并接受全表排写。

这套谱系与 [MySQL 的三条日志：redo、undo、binlog 各记一本账](/writing/mysql-redo-undo-binlog) 接得上：INPLACE 执行期并发的 DML 变更由 **online row log** 承接，redo 只保证元数据事务落盘；undo/MVCC 让执行期并发的读拿到一致快照。DDL 语句本身走 binlog 复制到从库，从库执行同样的 ALTER——所以从库同样要过这两道排他窗口，主库的长事务也会连坐从库。

![InnoDB Online DDL 执行三阶段：Prepare -> Execution (row_log) -> Commit](../../../public/images/online-ddl-row-log-apply-phases.svg)

> **图 3**：INPLACE 的执行期由 row log 承接并发变更，但 prepare 与 commit 两端的元数据锁窗口始终存在；算法优化的是中段，不是两端。

## §4 gh-ost 与 pt-osc 为何仍不可替代：把 MDL 长持有换成一次原子切换

既然 5.6+ 有 INPLACE、8.0 有 INSTANT，为什么 GitHub 还维护 gh-ost、Percona 还维护 pt-osc？因为 INPLACE 的两道排他窗口没消掉，大表 + 高峰 + 长事务就可能让整表排队到超时。真实的运维事故里，很多不是“DDL 把磁盘打满”，而是“一行 ALTER 卡住一张核心表”。第三方工具卖的，就是把 MDL 长持有换成短持有。

gh-ost 的做法（以 GitHub 官方文档的语义为准）如下。

```mermaid
flowchart LR
    %% 不变量：全程在影子表上拷贝与追平，cut-over 只做一次原子 rename
    A["原表 t（旧结构）"] --> B["影子表 _t_gho（新结构）"]
    C["按主键 chunk 拷贝"] --> B
    D["订阅 binlog(ROW)<br/>增量 DML 追平"] --> B
    B --> E["cut-over: RENAME TABLE t→t_del, _t_gho→t<br/>单语句原子切换，持锁极短"]
```

> **图 4**：gh-ost 把耗时最长的拷贝与追平都放在影子表上，原表只在 cut-over 瞬间持一次极短排他锁，长持有被压缩成一次原子切换。

1. 建一张新结构的影子表 `_t_gho`，**不建触发器**。
2. 按主键分块把原表数据拷进影子表。
3. 以复制身份订阅原表 binlog，把拷贝期间的增量 DML 回放到影子表，追到接近零延迟。
4. cut-over：一条 `RENAME TABLE t TO t_del, _t_gho TO t`。MySQL 官方文档明确多表 rename 在同一条语句里是原子的，gh-ost 只在 rename 前拿一次极短排他锁——MDL 长持有被压成一次原子切换。

pt-osc 走的是另一条路：**触发器**把每个写镜像到影子表（每次 DML 多写一份，写放大），同样用原子 rename 切换。它不依赖 8.0 的 INSTANT，5.x 也能用，但触发器是每次写都要多付的一笔税。

三者的语义承诺差异，落到一句话加一句为什么。

| 方案 | 卖什么 | 为什么这个卖点成立 |
| :--- | :--- | :--- |
| MySQL Online DDL | “数据页级在线” | 执行期放行 DML，但两道 MDL 排他窗口是硬成本，长事务让它失效 |
| gh-ost | “MDL 只短持有” | 长追平 + 短切换，把排他锁从“长持有重建”换成“一次原子 rename” |
| pt-osc | “不依赖 8.0 特性” | 触发器在 5.x 通用，代价是每次写多付一份 |

> **表 4**：三种方案的卖点各自对应一项具体成本转移；gh-ost 换掉的是持锁时长，pt-osc 换掉的是版本依赖。

选型的取舍：gh-ost 要求 `binlog_format=ROW` 加复制账号权限，追平延迟受主库写入速率制约；pt-osc 的触发器拖慢每次写。两条路线都要约一倍影子表磁盘，改完原表结构没变、业务无感，但排期、限流、回滚都变成你自己的运维纪律。对于能在低峰做的小表，直接 INPLACE 甚至 INSTANT 就够了。

## §5 判断分级：小表直接做、大表先排期、长事务才是元凶

把前四节的判断落成三条可执行的分级。

1. **小表（几十万行内）无所谓**：重建锁窗口短，直接 `ALTER TABLE ... ALGORITHM=INPLACE, LOCK=NONE`，别为它引入第三方工具和一套切换流程。
2. **大表（千万行以上）必须排期**：错峰执行，执行前先扫一遍有没有长事务——查 `information_schema.innodb_trx` 里 `TIME` 超阈值的事务、`performance_schema.metadata_locks` 里 `EXCLUSIVE` 处于 `PENDING` 的请求。先杀掉或等掉长事务再开工，否则 ALTER 永远先卡在锁上，重建本身根本没开始。
3. **长事务是元凶，不是 DDL**：事故的根因是“开着不提交”让排他锁悬空，DDL 只是那根引线。监控把 `Waiting for table metadata lock` 和长事务时长做成告警，比研究 DDL 参数有用得多。

| 表规模 / 场景 | 推荐动作 | 必须先确认 |
| :--- | :--- | :--- |
| 几十万行以内 | 直接 INPLACE / INSTANT，低峰执行 | 无长事务、锁窗口可接受 |
| 千万行以上 | 排期错峰，优先 gh-ost | 扫 `innodb_trx` 与 `metadata_locks` |
| 高峰 + 长事务不可控 | 把 MDL 长持有换成短持有 | `binlog_format=ROW`、复制权限、回滚预案 |

> **表 5**：分级的关键变量不是表大小本身，而是表大小与长事务风险的交集；工具只有在“锁窗口不可控”时才值得引入。

技术判断一句话：**INPLACE 治的是“拷贝慢”，治不了“锁等待”；INSTANT 连锁等待都没有，但只覆盖极少数操作；要在大表高峰做 DDL，就把 MDL 长持有换掉。**

下一步可执行的动作：先把 §6 的实验跑一遍，亲眼看到 `Waiting for table metadata lock` 和 `EXCLUSIVE / PENDING` 那两行，你对“在线打折”的体感就从“知道”变成“见过”；然后给 `innodb_trx` 和 `metadata_locks` 各挂一条告警。

## §6 实验入口：把 Waiting for table metadata lock 复现出来

实验在 `experiments/mysql-ddl/`（MySQL 8.0.12+），三会话复现 §1 的排队现场。

```bash
# 会话 A 持有共享 MDL 并睡眠；会话 B 的 ALTER 必须在切换处等待
mysql -u root < experiments/mysql-ddl/01_setup.sql           # 20 万行表
mysql -u root ddl_demo < experiments/mysql-ddl/02_long_txn.sql   # 会话A: 长事务占共享锁, SLEEP 120s
mysql -u root ddl_demo < experiments/mysql-ddl/03_ddl_wait.sql   # 会话B: ALTER, 20s 后报 ERROR 1205
mysql -u root ddl_demo < experiments/mysql-ddl/04_watch.sql      # 会话C: 观察 processlist + MDL 队列
mysql -u root ddl_demo < experiments/mysql-ddl/05_algorithm_compare.sql  # INSTANT/INPLACE/COPY 对比
```

关键观察点：processlist 里 ALTER 的 State 是 `Waiting for table metadata lock`；`performance_schema.metadata_locks` 里长事务的共享锁是 `GRANTED`、ALTER 的排他锁是 `PENDING`——共享与排他对峙的现场。负对照组是把 02 撤掉直接跑 03，ALTER 秒回，证明卡住读写的是 MDL 而非重建。

本机复现已完成（2026-08-18，MySQL 8.0.46 docker，三会话时序自动执行，原始输出见 `evidence/mysql-ddl-mdlock/2026-08-18-local/`，复现脚本 `experiments/mysql-ddl/run_all.sh`）。

1. `lock_wait_timeout=20` 时，ALTER 撞上长事务的共享锁，实测 20 秒后报 `ERROR 1205 (HY000): Lock wait timeout exceeded`（`03_ddl_wait.out`）；负对照组——长事务结束后同一条 ALTER 成功（`03_negative.out`）。
2. processlist 里 ALTER 的 State 实测为 `Waiting for table metadata lock`；`performance_schema.metadata_locks` 实测给出三行：会话 A 的 `SHARED_READ` GRANTED、ALTER 执行期的 `SHARED_UPGRADABLE` GRANTED、提交切换升级的 `EXCLUSIVE` PENDING（`04_watch.out`）。
3. 05 脚本在 20 万行表（8.0.46）上 INSTANT / INPLACE / COPY 三条 ALTER 全部成功；`information_schema` 显示表 198,900 行、`DATA_LENGTH=21,544,960`、`INDEX_LENGTH=17,858,560`（`05_algorithm.out`）。

> 延伸阅读：MDL 是元数据层的锁，InnoDB 行锁那一层还有自己的排队与死锁，见[死锁不是靠重试](/writing/database-deadlock-wait-graph)；DDL 日志靠 redo 承接、语句靠 binlog 复制，见[MySQL 的三条日志：redo、undo、binlog 各记一本账](/writing/mysql-redo-undo-binlog)；大表加索引本质上是在给二级索引算账，见[回表为什么贵：InnoDB 的二级索引账本](/writing/covering-index-avoid-back-to-table)。

---

## 总结与重点回溯

MDL 事故的因果链很短：长事务持有共享档 → DDL 在切换处升级排他 → 排他请求悬空 → 后续共享请求只能排队。在线 DDL 的算法只改变了执行期的拷贝方式，没有改变这条链的两端。

把全文判断收敛成一张反查表：先看长事务，再看窗口，最后才决定要不要换工具。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 排他升级互斥是整表排队的根因 | 长事务持有共享 MDL 时成立 | §1 / §2 | 图 1、图 2、表 1 |
| `lock_wait_timeout` 默认一年放大事故 | 无人干预、长事务不结束时 | §2 | 官方默认值 |
| 在线 DDL 只消除拷贝，不消除两道锁窗口 | COPY 与 INPLACE 均如此 | §3 | 表 2、图 3 |
| INSTANT 只覆盖少数元数据操作 | 表尾加列、删列、改默认值等 | §3 | 表 3 |
| gh-ost 用原子 rename 缩短 MDL 持有 | 需 `binlog_format=ROW` 与复制权限 | §4 | 图 4、表 4 |
| 大表 DDL 前必须先扫长事务 | 千万行以上或高峰执行时 | §5 | 表 5 |
| 排队现象可本地复现 | MySQL 8.0.46 三会话 | §6 | `experiments/mysql-ddl/` |

## 参考资料

- **[E-01]** MySQL 官方：Metadata Locking（MDL 持有与释放语义）—— https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html
- **[E-02]** MySQL 官方：Online DDL 背景（INIT/EXECUTION/COMMIT 三阶段）—— https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-background.html
- **[E-03]** MySQL 官方：Online DDL 操作支持矩阵（哪些操作能 INSTANT/INPLACE）—— https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html
- **[E-04]** MySQL 官方：ALTER TABLE 语法（ALGORITHM / LOCK 子句）—— https://dev.mysql.com/doc/refman/8.0/en/alter-table.html
- **[E-05]** MySQL 官方：lock_wait_timeout（默认 31536000）—— https://dev.mysql.com/doc/refman/8.0/en/server-system-variables.html#sysvar_lock_wait_timeout
- **[E-06]** gh-ost（GitHub）：影子表 + binlog 追平 + 原子 cut-over —— https://github.com/github/gh-ost
- **[E-07]** pt-online-schema-change（Percona Toolkit）：触发器镜像写 —— https://docs.percona.com/percona-toolkit/pt-online-schema-change.html
