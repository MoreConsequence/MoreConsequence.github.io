---
title: "MySQL 三日志分工与 2PC 提交裁决"
description: "redo、undo、binlog 不是三份重复数据：redo 支撑 InnoDB 崩溃恢复，undo 支撑回滚与一致性读，binlog 服务复制与时间点恢复。本文把两阶段提交、XID 对账、刷盘配置和 crash recovery 的职责拆开，不把示意时序冒充某个 MySQL 实例的 raw。"
publishedAt: "2026-08-07"
updatedAt: '2026-12-07'
tags: ["MySQL", "数据库", "存储引擎", "原理"]
draft: false
featured: false
series: "数据库原理手记"
---

# MySQL 三日志分工与 2PC 提交裁决

**TL;DR：** MySQL 一个事务会让三种日志各担其责：**redo** 让 InnoDB 崩溃后重做尚未写入数据页的修改，**undo** 支撑运行期回滚与一致性读，**binlog** 记录服务器层事务事件供复制与时间点恢复。三者格式不同，也不是同一条数据写三遍；InnoDB 与 binlog 靠带 XID 的两阶段提交对账。提交返回后是否真的耐久，还取决于刷盘配置、文件系统与存储设备。

## 前言

一个事务为什么需要三本账？初学时常把 redo、undo、binlog 当作同一条数据的三种副本，于是把“写三份”误当成“三倍安全”。真正的分工来自三个不同的读者：崩溃恢复、运行期回滚与一致性读、复制与时间点恢复。

读者不同，格式、生命周期与落盘时机就不同；引擎层与服务器层各自持有一半提交事实，才需要 2PC 与 XID 对账。下文先拆分工，再拆一条 UPDATE 的写入顺序，最后落到崩溃恢复与可复现推演。

> **核心命题卡**
> - **核心问题**：MySQL 为什么需要 redo、undo、binlog 三本账，它们如何在崩溃恢复与提交裁决中分工，而不是互相替代？
> - **核心判断**：三者的边界由读者决定——redo 服务 InnoDB 崩溃恢复，undo 服务回滚与一致性读，binlog 服务复制与时间点恢复；跨引擎与服务器层的提交判断只能靠 2PC 与 XID 对账，不能靠“三份都写了”推断。
> - **适用边界**：面向 InnoDB 存储引擎与 binlog 复制链路；MyISAM 等非事务引擎、纯内存表或未开启 binlog 的实例，不适用完整的 2PC 叙事。
> - **跳读索引**：三本账分工 → §1；单条 UPDATE 顺序 → §2；2PC 裁决 → §3；崩溃恢复 → §4；最小推演 → §5；判据反查 → 文末。

---

## §1 三本账的读者不同，注定不能合并成一记

三本账最容易被误解成“同一条数据的三个副本”。只要先问一句“每一本账的读者是谁”，分工就清楚了：redo 的读者是崩溃恢复，undo 的读者是回滚与一致性读，binlog 的读者是复制与时间点恢复。

| 账本 | 读者 | 内容粒度 | 解决的恢复/回滚问题 |
| :--- | :--- | :--- | :--- |
| redo log | InnoDB 崩溃恢复 | 由数据修改产生的 redo records，按 LSN 组织并用于 roll-forward | 恢复算法按日志状态重放；它不是业务层“重复执行 SQL”的记录 |
| undo log | 事务回滚、MVCC 一致性读 | 与事务和记录关联的 undo records，用来回到旧版本或撤销修改 | 不是复制事件，也不是给跨进程消费者重放的消息 |

> **表 1**：三本账的边界由读者决定，而不是由数据形态决定。

binlog 与两者最大的不同：它不是存储引擎的账，而是**服务器层**的事务事件账。它服务复制与时间点恢复，格式可以是 statement、row 或 mixed；它不替代 InnoDB 的页恢复，也不包含“如何把某个 buffer pool 页刷回磁盘”的全部信息。

所以第一个直觉仍然成立：**redo 是引擎为恢复记录的，binlog 是服务器为复制/恢复记录的**。

![MySQL 三大日志铁三角分工：Redo Log (物理)、Undo Log (逻辑)、Binlog (归档)](../../../public/images/three-logs-triad-redo-undo-binlog.svg)

> **图 1**：三本账分别由引擎层与服务器层持有，读者不同决定了它们的格式与生命周期不能合并。

---

## §2 一条 UPDATE 的落盘顺序由修改与提交协调两层决定

一条 `UPDATE t SET c=200 WHERE id=1`，可以先按“运行期修改”和“提交协调”两层理解，而不要把三条日志画成同一个瞬间落盘：

```mermaid
flowchart LR
    A["UPDATE 语句"] --> B["写 undo records<br/>(回滚/MVCC 旧版本)"]
    A --> C["修改 buffer pool 中的数据页"]
    A --> D["生成 redo records<br/>进入 redo log buffer"]
    D --> P["InnoDB prepare<br/>记录 XID/prepare 状态"]
    P --> L["服务器写 binlog 事务事件"]
    L --> S["按 sync_binlog 等配置同步 binlog"]
    S --> K["InnoDB commit 阶段<br/>提交 prepare 状态"]
```

> **图 2**：一条 UPDATE 先产生 undo 与 redo，再进入 prepare、写 binlog、按配置同步，最后完成 commit。

- **写 undo**：保存事务回滚和一致性读需要的历史信息；它的生命周期与事务、purge 和长读有关。
- **改内存 + 生成 redo**：数据页先在 buffer pool 中变脏，redo 记录让崩溃恢复可以重做这些变化；redo 的 LSN 与数据页刷盘顺序由 InnoDB 管理。
- **提交协调**：InnoDB 先进入 prepare，服务器写 binlog 并按 `sync_binlog` 等配置同步，然后让 InnoDB 完成 commit。日志写入、刷盘和数据页落盘不是同一个动作。

这里的关键时间窗是 2PC 与耐久性配置的交集。MySQL 8.0 的官方建议是事务场景使用 `sync_binlog=1` 与 `innodb_flush_log_at_trx_commit=1`；如果调低其中任何一个，吞吐和 fsync 压力可能改善，但崩溃或断电时最近提交的日志可能尚未稳定写入。

即使配置正确，操作系统、文件系统和存储设备是否真正执行 flush 仍是独立边界。

---

## §3 两阶段提交让引擎与服务器层的提交事实可对账

![MySQL 事务两阶段提交（2PC）与崩溃恢复裁决全景架构](../../../public/images/mysql-innodb-2pc-crash-recovery.svg)

> **图 3**：2PC 把 InnoDB 的 prepare 状态与 binlog 中的 XID 对齐，崩溃恢复才能判断事务应提交还是回滚。

redo 归 InnoDB，binlog 归服务层；如果没有正确的 2PC 协调或刷盘配置，两个组件各自可见的落盘状态就可能出现窗口：

- 若 redo 先落、binlog 尚未完成，崩溃在中间 → InnoDB 可能重做这笔修改，但复制侧没有对应事件；2PC 恢复需要识别它是 prepared、已提交还是应回滚。
- 若 binlog 已写入而引擎状态尚未完成，崩溃在中间 → 不能只凭 binlog 一行就宣称主库事务成功，恢复必须结合 XID、redo 状态和有效 binlog 尾部。

**两阶段提交**协议把 InnoDB 的事务状态拆成 prepare + commit 两段，让服务器可以用 binlog 中的 `XID` 与 InnoDB 的 prepared transaction 对账。一个教学化的状态序列是：

1. InnoDB 为事务写 redo 并进入 prepare 状态。
2. 服务器把事务写入 binlog；在要求强耐久时，还要按配置同步 binlog 与 InnoDB 日志。
3. InnoDB 完成 commit；崩溃恢复时，服务器根据 binlog 中的有效 XID 帮助 InnoDB 完成应提交的 prepared transaction，并处理无对应提交记录的状态。

这不是“两个文件只要各出现 XID 就等于业务成功”的通用判定器：binlog 是否完整、redo 是否已同步、配置值、崩溃点和具体 MySQL 版本都会影响恢复路径。文章可以用 XID 解释协调关系，但不能用简图代替启动恢复的真实 error log、binlog 尾部和 InnoDB 状态。

```mermaid
sequenceDiagram
    participant App as 应用
    participant IE as InnoDB(redo)
    participant BL as binlog
    App->>IE: prepare(写redo, 标XID)
    App->>BL: 写 binlog 事务事件(带 XID)
    App->>BL: 按 sync_binlog 配置同步
    App->>IE: commit prepared transaction
    Note over IE,BL: crash recovery 用 XID 和有效日志状态对账
```

> **图 4**：2PC 的消息顺序把“引擎已 prepare”与“binlog 已持久化”变成两个可核对的状态，而不是一次不可分割的写。

这套“先 prepare 再 commit 的两步写”解决的是引擎层与服务器层日志的提交协调，不等于每个数据页都在 commit 前写回。对学习者来说，记住两个动作即可：**prepare 让状态可对账，XID 让恢复知道是否完成 commit**。

---

## §4 崩溃恢复重放日志允许的状态，不是三本账按同一顺序重放

崩溃恢复不是“把三本账按同一顺序重放”，而是至少包含三个相互配合的动作：

1. **redo roll-forward**：把数据页尚未落盘、但 redo 已记录的修改重新应用到数据文件，使页状态追到日志允许的 LSN。
2. **undo rollback**：对崩溃时未完成的事务执行回滚；undo 也服务运行期间的一致性读，不是 redo 的另一份复制日志。
3. **binlog/XID 对账**：在启用 InnoDB 2PC、并按要求同步日志的配置下，服务器扫描有效 binlog XID，通知 InnoDB 完成应提交的 prepared transaction，并处理二进制日志尾部与引擎状态不一致的异常。

```mermaid
flowchart TD
    A["崩溃"] --> B["redo roll-forward\n恢复数据页"]
    A --> C["undo rollback\n清理未完成事务"]
    A --> D["扫描 binlog XID\n完成 2PC 对账"]
    D --> E["确认提交的 prepared transaction\n继续 commit"]
    D --> F["发现 binlog 尾部异常\n记录错误/截断或人工处置"]
```

> **图 5**：崩溃恢复的三条动作各自读写不同的日志状态，XID 对账只裁决 prepared transaction 的去向。

三者的顺序并不固定：redo roll-forward 先把页状态追到日志允许的 LSN，undo rollback 再清理崩溃时未完成的事务，而 XID 对账决定 prepared transaction 是继续提交还是回滚。真正的恢复结论要同时读取 error log、binlog 有效尾部与 InnoDB 状态，单看一条 LSN 不能下结论。

---

## §5 可复现推演必须锁定版本、配置与存储边界

如果要做 crash lab，应在可丢弃的 MySQL 实例中固定版本、`innodb_flush_log_at_trx_commit`、`sync_binlog`、binlog 格式和存储卷；记录事务 XID、error log、binlog 尾部和恢复前后数据。`kill -9` 只能模拟 mysqld 进程突然退出，不等价于断电或文件系统崩溃；`FLUSH LOGS` 也只是日志轮换/关闭重开相关操作，不是“把所有数据页刷盘”的故障注入。

```sql
-- 不变量 1：先记录日志与刷盘配置，否则恢复结果无法归因到具体设置
SHOW VARIABLES LIKE 'innodb_log%';
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
SHOW VARIABLES LIKE 'sync_binlog';
SHOW BINARY LOGS;

-- 不变量 2：只做进程级退出；恢复后必须同时核对 error log、binlog 尾部与数据校验
-- 在 disposable 实例中执行一笔带可追踪业务键的事务后再做进程级退出；
-- 恢复后查看 error log、mysqlbinlog 输出和数据校验，不要只看一条 LSN。
```

**诚实注明**：本文把两阶段提交简化为“prepare → binlog → commit + XID 对账”。真实 InnoDB + binlog 还有 group commit、日志刷盘配置、doublewrite、文件系统和设备缓存等层次；本文当前没有 MySQL 实例、版本锁定、crash raw 或恢复耗时，因此不把这套时序写成“本机已经验证”。见本系列[数据库为什么宁可慢，也要等你 fsync](/writing/fsync-group-commit)。

---

## 总结与重点回溯

三本账为什么要分开，因为**读者不同**：redo 给 InnoDB 崩溃恢复，undo 给运行期回滚与一致性读，binlog 给复制和时间点恢复。引擎层与服务器层各自落盘，靠 **2PC + XID** 协调“这笔事务是否完成提交”。

但“提交返回后断电也不丢”还要同时满足日志刷盘配置、文件系统和存储设备的合同。总结不是“写三份就安全”，而是：**redo 记恢复所需的修改，undo 记如何回到旧版本，binlog 记服务器层事务事件**。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| redo 只服务 InnoDB 崩溃恢复 | 未落盘的数据页修改可由 redo 重放；不替代 binlog 的复制职责 | §1、§4 | 图 1、表 1 |
| undo 只服务回滚与一致性读 | 事务与 purge 未结束前不能清理；不是 redo 的副本 | §1、§4 | 表 1、图 2 |
| binlog 只记录服务器层事务事件 | 复制与时间点恢复依赖有效尾部；不含页刷盘细节 | §1、§3 | 表 1、图 3 |
| 2PC + XID 只对账提交状态 | 需正确刷盘配置与有效 binlog 尾部；不能代替恢复 raw | §2、§3 | 图 2、图 3、图 4 |
| “提交即耐久”依赖配置与设备 | `sync_binlog=1` 与 `innodb_flush_log_at_trx_commit=1` 只是应用层合同 | §2、§5 | 图 1、表 1 |
| 进程级 kill 不等价于断电 | 只模拟 mysqld 突然退出；文件系统与设备缓存未覆盖 | §5 | SQL 推演块 |

> **表 2**：三本账的分工边界与耐久性判据反查索引。

下一步：在 disposable MySQL 实例中先记录 `innodb_flush_log_at_trx_commit`、`sync_binlog` 和存储类型，再做进程级 crash；把 error log、redo/LSN、binlog XID、恢复后的数据校验放进同一份 evidence。没有这些 raw，就只使用本文的协议模型，不宣称“已经完成 crash recovery 验证”。

## 参考资料

1. MySQL 官方：InnoDB Redo Log—— https://dev.mysql.com/doc/refman/8.0/en/innodb-redo-log.html
2. MySQL 官方：Binlog 与复制—— https://dev.mysql.com/doc/refman/8.0/en/binary-log.html
3. MySQL 官方：XA / 两阶段提交—— https://dev.mysql.com/doc/refman/8.0/en/xa.html
4. MySQL 官方：InnoDB Undo Logs—— https://dev.mysql.com/doc/refman/8.0/en/innodb-undo-logs.html
5. MySQL 官方：mysqlbinlog（检查 binlog 事件的工具）—— https://dev.mysql.com/doc/refman/8.0/en/mysqlbinlog.html
6. MySQL 官方：二进制日志选项、`sync_binlog` 与耐久性建议—— https://dev.mysql.com/doc/refman/8.0/en/replication-options-binary-log.html

> 延伸阅读：redo 的 fsync 究竟是怎样的账，见[数据库为什么宁可慢，也要等你 fsync](/writing/fsync-group-commit)；redo 之外，binlog 交给复制读路径的一致性，见[主从复制延迟 300ms 的账单](/writing/replication-lag-read-paths)；undo 就是 MVCC 的行历史源，见[事务隔离不是靠锁：MVCC 的版本链与快照账本](/writing/mvcc-isolation-snapshot)。
