---
title: "InnoDB 死锁检测的 wait-for graph 与间隙锁"
description: "死锁是锁等待图成环后的确定性结果：InnoDB 检测器负责尽快破环，innodb_lock_wait_timeout 只是单锁等待的兜底。本文区分普通一致性读、锁定读、UPDATE/INSERT 的间隙锁，给出双会话复现与重试边界。"
publishedAt: "2026-08-06"
updatedAt: '2026-12-07'
tags: ["MySQL", "数据库", "事务", "并发"]
draft: false
featured: false
series: "数据库原理手记"
---

# InnoDB 死锁检测的 wait-for graph 与间隙锁

**TL;DR：** 死锁不是“偶尔撞上的运气”，是**锁等待关系成环**的确定性后果——只要两个事务各持有一把对方要的锁，当前调度下就无法推进。MySQL 用 wait-for graph 主动检测，发现环就回滚一个受害事务并返回 `ER_LOCK_DEADLOCK`；`innodb_lock_wait_timeout` 处理的是单笔锁等待超时，不是死锁检测器。

RR 下的 next-key/gap lock 会让范围写入和插入意图锁进入等待图，但普通一致性读、锁定读和写语句的锁语义不能混为一谈。本文拆开锁模型与两个双会话复现。

## 前言

一次死锁报错看起来像偶发事故，其实是两个事务按相反顺序抢锁后，等待图必然成环。把它当成概率问题，就会只在应用层加重试，而不去消除环的结构条件。

更隐蔽的是间隙锁：范围 `UPDATE` 和 `INSERT` 都可能在索引空隙上互相等待。本文先画清等待图，再区分检测器与超时，最后给出可复现的双会话实验与设计规避。

> **核心命题卡**
> - **核心问题**：InnoDB 如何在锁等待图成环时主动破环，间隙锁又如何把看似无关的范围写与插入拉进同一张等待图？
> - **核心判断**：死锁是环的确定性结果而非概率事件；wait-for graph 检测器负责立即回滚代价最小的受害者，`innodb_lock_wait_timeout` 只兜底单锁等待超时。
> - **适用边界**：面向 MySQL 8.0/InnoDB 的 RR 隔离级别与行级锁语义；不覆盖 MyISAM 表锁或分布式事务的跨库死锁。
> - **跳读索引**：等待图与环 → §1；检测器 vs 超时 → §2；间隙锁成环 → §3；双会话复现 → §4；设计规避 → §5；总结反查 → 文末

---

## §1 死锁是等待图成环的确定结果

一个事务要么拿到锁继续，要么拿到锁等别人；“别人”也可能在等你。这一张“持有/等待”关系图就是 **wait-for graph**。死锁的定义极其机械：**图里出现环**。

```text
# 不变量：每个事务持有一把锁并等待另一把，边方向为“等待者 → 持有者”
事务 A: 持有 lock_X(行1) → 等待 lock_Y(行2)
事务 B: 持有 lock_X(行2) → 等待 lock_Y(行1)
```

因为环上没有出路的节点，任何调度都无法推进——它不是概率，是两个事务按固定顺序抢锁的**必然结局**。

这也是为什么死锁复现几乎必现：只要让 A 先锁行 1 再锁行 2、B 先锁行 2 再锁行 1，第一次执行就成环；反过来（两者同序）却永远不死——“环”才是死锁的充分条件。

![InnoDB 间隙锁互锁与 Wait-for Graph 死锁检测有向图](../../../public/images/mysql-deadlock-wait-for-graph.svg)

> **图 1**：wait-for graph 把“持有/等待”关系显式化为有向图，环一旦出现，检测器就有确定的破环对象。

## §2 检测器破环优先于超时兜底

MySQL 对付环有两条防线：

| 机制 | 触发 | 特点 |
| :--- | :--- | :--- |
| **wait-for graph 检测器** | 等待图成环时**立即**回滚"回滚代价最小"的事务 | 快、准；用已修改行数估算回滚成本 |
| `innodb_lock_wait_timeout`（默认 50s） | 单事务等待单把锁超过该秒数 | 兜底：报 `ER_LOCK_WAIT_TIMEOUT`，被等待方仍活着 |

> **表 1**：检测器解决“环”，超时解决“单锁久等”，两者不是同一层机制。

关键认知：**死锁靠检测器，超时是“检测器没认出环”时的逃生通道**。所以当你看到 `Deadlock found when trying to get lock; try restarting transaction`，说明引擎已经完成了三步：检测到环、选择回滚代价最小的事务、从一个被牺牲的事务角度返回错误。

受害者选择不是随机：InnoDB 倾向于回滚**已修改行更少**的事务（估算回滚成本）。因此“短事务 + 每行一次 `UPDATE`”的写法，比“长事务 + 批量更新”更不易被牺牲——这正是“让事务短”的工程核点之一。

## §3 间隙锁把范围写入与插入意图一起拉进等待图

MVCC（见上一篇）让普通一致性读可以从快照读历史版本，但 **`UPDATE ... WHERE`、`DELETE ... WHERE`、`SELECT ... FOR UPDATE` 与 `INSERT` 在 RR 下可能进入 next-key/gap lock 语义**。

间隙锁锁的是“索引上两个值之间的空隙”，防止其他事务向区间内插入。于是范围修改和插入意图锁会一起进入等待图；这不是“所有只读 `SELECT` 都加 gap lock”。

**典型的“范围锁型死锁”**

```sql
-- 不变量：S1 只为候选行加 next-key/gap lock，S2 的插入先等空隙
-- SESSION 1
START TRANSACTION;
UPDATE acc SET fee=0 WHERE balance BETWEEN 100 AND 200;  -- 间隙锁了 (100,200)

-- SESSION 2
START TRANSACTION;
INSERT INTO acc VALUES (150, 50);   -- 想插进 (100,200) → 等 S1 的 gap lock
```

此时只有 S1 持锁、S2 等待，没有环。环是**双方都在锁同一片区间**才形成的：

```sql
-- 不变量：双方先各持一片间隙，再互相插入对方区间，等待边才闭环
-- 更严格的复现：间隙锁 + 插入意图锁成环
-- S1
UPDATE t SET c=c+1 WHERE id BETWEEN 5 AND 10;   -- 行 5-10 + 间隙 (5,10)
-- S2
UPDATE t SET c=c+1 WHERE id BETWEEN 15 AND 20;  -- 行 15-20 + 间隙 (15,20)
-- S1 现在想插到 15~20 的间隙
INSERT INTO t VALUES(16);                        -- 等 S2 的 gap lock
-- S2 现在想插到 5~10 的间隙
INSERT INTO t VALUES(6);                         -- 等 S1 的 gap lock → 环形成
-- 结果: ERROR 1213 (40001): Deadlock found
```

结果：`ERROR 1213 (40001): Deadlock found`。这里的重点是 **S1/S2 的范围修改先持有了不同区间的 next-key/gap lock，后续 `INSERT` 再通过插入意图锁互相等待**。

如果把语句换成普通一致性 `SELECT`，它通常读取快照而不按这个路径持有 gap lock；如果是 `SELECT ... FOR UPDATE`，则又回到锁定读语义，必须按索引和隔离级别重新分析。

![InnoDB 锁范围拓扑：Record Lock、Gap Lock 与 Next-Key Lock 判定](../../../public/images/innodb-gap-next-key-lock-scope.svg)

> **图 2**：同一片索引空隙被两侧范围写同时覆盖时，插入意图锁才有机会把等待边闭合成环。

## §4 在可控实例里把死锁训练两次

最可靠的学习方式，是让死锁在可控环境里发生两次：

```bash
# 不变量：每个会话按相反顺序持锁，等待边才必然闭环；超时只用于观察兜底
# 在 disposable MySQL 8.0/InnoDB 实例中先准备表；本文没有保存该实例的 raw。
mysql <<'SQL'
CREATE DATABASE IF NOT EXISTS deadlock_lab;
USE deadlock_lab;
CREATE TABLE IF NOT EXISTS employees (
  id INT PRIMARY KEY,
  salary INT NOT NULL
) ENGINE=InnoDB;
INSERT INTO employees (id, salary) VALUES (1, 1000), (2, 2000)
  ON DUPLICATE KEY UPDATE salary = VALUES(salary);
SQL

# 打开 deadlock 监测（只影响后续测试实例）
SET GLOBAL innodb_lock_wait_timeout = 5;   # 先调小，便于观察兜底路径

# 会话 1                                # 会话 2
BEGIN;
UPDATE employees SET salary=3000 WHERE id=1;
                                         BEGIN;
                                         UPDATE employees SET salary=4000 WHERE id=2;
UPDATE employees SET salary=5000 WHERE id=2;  -- 等 2 的锁
                                         UPDATE employees SET salary=6000 WHERE id=1;  -- 等 1 → 环形成
                                         # ERROR 1213 Deadlock 出现在其中一个会话
```

观测工具：`SHOW ENGINE INNODB STATUS` 的 `LATEST DETECTED DEADLOCK` 段落会打印死锁时的事务、持有/等待的锁以及被回滚的 victim。把这段输出和两会话的 SQL、索引定义、隔离级别一起留下来，才足以解释“环在哪里形成”。

```mermaid
flowchart LR
    A["事务 A<br/>持: lock(id=1)<br/>等: lock(id=2)"] -->|"等待"| B["事务 B<br/>持: lock(id=2)<br/>等: lock(id=1)"]
    B -. " 环 !" .-> A
    D["InnoDB 检测器<br/>wait-for graph 发现环"] -->|"立即回滚 A(代价小)"| A
```

> **图 3**：检测器在环上任选代价最小的边破环，回滚受害者而不是等待环自行解开。

## §5 用固定锁顺序与短事务从结构上消除环

检测器替你收款，但**好代码让环不出现**。从工程上排除死锁的四条铁律：

1. **固定锁顺序**。所有事务按同一顺序触碰资源（id 升序），环就没有结构条件。
2. **一个事务只写“一把”核心资源**。能分担的事务拆成多个，锁持有面收窄，碰撞面自然小。
3. **能 `SELECT ... FOR UPDATE` 一次锁够就锁够**，避免先查后改造成“两次锁窗口”。
4. **接受死锁并把它设计成可重试短事务**。既然检测器保证“总有一个被回滚”，短事务重试的成本就被压到最低——**不是靠运气，是接受算法**。

## 总结与重点回溯

**核心设计法则：死锁 = 锁等待图成环，是并发写顺序决定的确定性事件；工程解法不是加长超时，而是固定锁顺序、缩短事务并把重试变成有界策略。**

InnoDB 用 wait-for graph 检测器保证“环必被打破”（回滚一个），超时只是兜底。RR 下间隙锁让只读范围查询也能成为锁参与者，所以**死锁排查不只在写写冲突里**。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 死锁是等待图成环的确定结果 | 仅在存在环形等待边时成立；同序加锁不会成环 | §1 | 图 1 |
| 检测器优先，超时兜底 | 检测器未能识别环时才轮到 `innodb_lock_wait_timeout` | §2 | 表 1 |
| RR 下范围写与插入意图锁共同参与等待 | 普通一致性读走快照，不按此路径持 gap lock | §3 | 图 2 |
| 双会话按相反顺序持锁可稳定复现 | 需要可控实例与正确索引；不可直接在生产演练 | §4 | 图 3 |
| 固定锁顺序 + 短事务 + 有界重试 | 长事务或批量更新会扩大受害面与重试成本 | §5 | 无 |

下一步：跑一遍第一组复现，然后把这套“wait-for graph + 间隙锁”的心智搬回你生产里最近一条死锁日志——多数情况下你会发现当时的触发原因（锁顺序，或一个缺口漏锁），比你想的更清楚。

## 参考资料

1. InnoDB 官方文档：死锁检测与回滚受害者—— https://dev.mysql.com/doc/refman/8.0/en/innodb-deadlocks.html
2. InnoDB 官方文档：事务锁类型（gap lock / next-key lock）—— https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html
3. InnoDB 官方文档：innodb_lock_wait_timeout—— https://dev.mysql.com/doc/refman/8.0/en/innodb-parameters.html#sysvar_innodb_lock_wait_timeout
4. MySQL 参考手册：SHOW ENGINE INNODB STATUS—— https://dev.mysql.com/doc/refman/8.0/en/show-engine.html

> 延伸阅读：死锁里的"锁"在事务的正确性模型里只负责写的顺序，读的先后由版本链与快照决定，见[事务隔离不是原子的：MVCC 的版本链与快照账本](/writing/mvcc-isolation-snapshot)；把事务做长时还欠 WAL 一笔账，见[数据库为什么宁可慢，也要等你 fsync](/writing/fsync-group-commit)；单实例死锁在分布式环境升级成"资源不释放"的悬挂，见[分布式事务：2PC 为什么没人敢用](/writing/distributed-transactions-2pc-saga)。
