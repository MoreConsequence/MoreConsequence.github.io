---
title: "SQLite WAL 机制与 Checkpoint 空间回收"
description: "SQLite 启用 WAL（预写式日志）后实现了读写并发，但其存储模型发生了本质变化。本文剖析 -wal 与 -shm 的协作机制、四种 Checkpoint 策略、备份丢数据风险，以及长事务导致的 WAL 无界膨胀。"
publishedAt: "2026-09-14"
updatedAt: '2026-12-07'
tags: ["数据库", "SQLite", "WAL", "存储引擎", "持久化"]
draft: false
featured: false
series: "系统设计手记"
---

**TL;DR：** 默认的 Rollback Journal 让读写互斥；切换到 `journal_mode = WAL` 后，SQLite 变成「单写多读」：写事务把新页面以帧追加到 `-wal`，读事务通过 `-shm` 索引合并主库与日志中的最新版本。

本机实验中，写入 2,000 行后 `-wal` 增长到约 49 KB，主库文件保持不变；执行 `PRAGMA wal_checkpoint(TRUNCATE)` 后帧被搬回主库，WAL 物理截断归零，行数无丢失。

两个代价必须提前设计：只拷贝 `.db` 会静默丢失 WAL 中尚未回写的数据；长生命周期的只读事务会钉死 Read Mark，让 Checkpoint 无法推进，WAL 随写入持续膨胀。

## 前言

SQLite 常被当作「一个文件就是数据库」的嵌入式引擎。单进程、低并发场景下这句话成立；一旦引入 WAL，文件不再只有一个，读写关系、备份方式与空间回收都换了模型。

很多线上隐患不是 WAL 没开，而是开了之后仍按单文件模型运维：备份只拷 `.db`、长事务挂着不提交、从不观察 `-wal` 的大小。本文沿着「写—读—检查点—备份」这条链路拆解这些边界。

> **核心命题卡**
> - **核心问题**：WAL 如何把读写互斥改成快照并行？Checkpoint 在什么条件下无法推进？备份与空间回收为什么不能沿用单文件模型？
> - **核心判断**：WAL 的并发收益来自「写者追加、读者按 Read Mark 读快照」；Checkpoint 的上界由最慢活跃读者决定；只要最慢读者不退，WAL 就只能增长。备份必须走在线备份 API 或三文件一致打包。
> - **适用边界**：单机 SQLite 文件库；结论不覆盖分布式复制、加密 VFS 或特定文件系统对 fsync 的实现差异。
> - **跳读索引**：WAL 读写模型 → §1；Checkpoint 模式 → §2；Read Mark 饥饿 → §3；备份准则 → §4；实验断言 → §5；判据反查 → 总结。

---

## §1 WAL 把读写互斥改成"写者追加、读者快照"

Rollback Journal 模式下，写事务在修改页面前先把旧页复制到 journal，写入期间持有排他锁，只读查询被阻塞。读写无法并发，是单体嵌入式数据库最直接的扩展瓶颈。

SQLite 3.7.0 引入的 WAL 反转了这个流程：写事务把修改后的页面以帧（32 字节帧头 + 页面数据）顺序追加到 `-wal` 尾部，主库 `.db` 在写入过程中不发生就地修改。

```text
# 不变量：写事务只追加 -wal 帧，主库 .db 在提交前保持原状
写操作流程:
  INSERT/UPDATE 事务提交
         │
         ▼
  [追加至 demo.db-wal 文件] ─── 同步更新 ───> [demo.db-shm 内存映射索引]
  (主文件 demo.db 保持原状)

# 不变量：读者按自己的 Read Mark 合并视图，绝不看到未提交帧
读操作流程:
  SELECT 查询页面 P
         │
         ▼
  查询 demo.db-shm 索引
  ├── 若 P 在 WAL 中存在且未超过自身读标记 ──> 从 demo.db-wal 读取最新帧
  └── 若 P 不在 WAL 中 ─────────────────────> 从主文件 demo.db 读取原始页面
```

> **图 1**：WAL 的读路径是「按 Read Mark 合并主库与日志」，写路径是「单写者顺序追加」；两条路径共享 `-shm` 索引，但不共享写锁。

读事务只持有共享锁，并按自己的 Read Mark 决定能看到哪些帧。写与读因此不再争抢同一份页数据；但「单写者」这条约束仍然保留，后文会反复回到这一点。

---

## §2 Checkpoint 的安全上界由最慢读者决定

随着写入持续，`-wal` 不断变长。Checkpoint 的职责是把已提交帧回写到主库对应位置，并重置 WAL；它不是无条件后台清理，而是一次受活跃读者约束的搬迁。

### 1. 四种模式与阻断语义

SQLite 提供 `PRAGMA wal_checkpoint(MODE)`，四种模式的差别集中在「是否等写完」「是否截断文件」两个维度。

| 模式 | 运行行为 | 是否阻塞并发写入 | 是否截断文件 | 适用场景 |
| --- | --- | --- | --- | --- |
| `PASSIVE` | 尽力回写已提交帧，遇到活跃读者即停 | 否 | 否 | 默认后台自动检查点（满 1000 页触发） |
| `FULL` | 等待并发写入完成，回写全部有效帧 | 是（阻塞新写事务） | 否 | 业务写入批处理结束后的周期同步 |
| `RESTART` | 回写全部帧并强制将写入游标重置回第 1 帧 | 是 | 否 | 准备进入下一轮高效循环覆写 |
| `TRUNCATE` | 回写全部帧，重置游标，并截断 WAL 为 0 字节 | 是 | 是（文件归零） | 物理冷备份前夕、磁盘空间紧急回收 |

> **表 1**：四种 Checkpoint 模式的阻塞语义与截断能力。`PASSIVE` 是默认后台路径，只有 `TRUNCATE` 会把文件物理归零。

在本地 Python 实验中，写入 2,000 行后调用 `PRAGMA wal_checkpoint(TRUNCATE)`，返回 `(0, total_frames, checkpointed_frames)`。首位 `0` 表示当前没有活跃读写阻塞，`-wal` 随后被截断为 0 字节。

---

## §3 长读事务如何把 WAL 钉成无界日志

WAL 模式最容易被忽视的运维隐患，是长读事务导致的磁盘膨胀。它不是写入太多，而是 Checkpoint 被一个不肯前进的读者钉住。

### 1. Read Mark 把读者钉在历史快照上

为了实现快照隔离，每个只读事务开启时会在 `-shm` 中注册一个 Read Mark，记录当时 WAL 的最大帧编号。事务整个生命周期内只读小于等于该编号的帧，对后续写入视而不见。

### 2. Checkpoint 推进被最慢读者封顶

Checkpoint 只能安全回写所有活跃读者都不再依赖的历史帧：

\[
\text{Max Checkpoint Frame} \le \min(\text{Active Read Marks})
\]

若一个慢查询或未提交的只读事务注册了 `Read Mark = 500`，期间写入把 WAL 追加到 10,000 帧，那么任何 Checkpoint 都只能推进到 500，后面的帧无法从头覆写。

| 时刻 | 最慢活跃 Read Mark | WAL 最新帧 | Checkpoint 可推进到 |
| --- | --- | --- | --- |
| T0：慢查询开启 | 500 | 500 | 500 |
| T1：写入持续 | 500 | 10,000 | 500 |
| T2：慢查询提交 | 10,000 | 10,000 | 10,000 |

> **表 2**：只要最慢读者不提交，Checkpoint 上界就停在它的 Read Mark；写入越多，WAL 越长。

结果 `-wal` 会随写入速率持续增长，极端情况下从数 MB 涨到数 GB；`-shm` 索引也随之变大，读者定位页面需要跨更多哈希桶，读延迟上升。

防线不是「勤跑 Checkpoint」，而是给只读事务设上限：连接池层设置查询超时，长报表改用独立快照库，监控 `-wal` 大小并对持续增长告警。

---

## §4 裸拷 .db 会静默丢数据，热备只有两条正路

WAL 的存储结构决定了备份不能简单依赖文件系统拷贝。最近提交的页还在 `-wal` 里，尚未回写主库。

### 1. 裸拷 .db 丢失的是已提交事务

许多自动化脚本直接执行 `cp app.db /backup/app.db`。在 WAL 模式下，近期增删改都滞留在 `app.db-wal`；只还原 `.db` 会发现这些修改全部消失。

### 2. 在线备份 API 与三文件原子打包

- **在线备份 API**：调用 `sqlite3_backup_init()` 或 Python 的 `con.backup(dest_con)`，在底层协同 WAL 与主库，无需长期锁写即可生成一致性快照。
- **Checkpoint + 三文件原子打包**：冷备前执行 `PRAGMA wal_checkpoint(TRUNCATE)` 把数据并入主库；若无法截断，必须把 `app.db`、`app.db-wal`、`app.db-shm` 整体打包。

| 做法 | 一致性 | 是否阻塞写 | 主要失败模式 |
| --- | --- | --- | --- |
| 裸拷 `.db` | 否 | 否 | 丢失 WAL 中未回写数据 |
| 在线备份 API | 是 | 否（短时读锁） | 目标库空间不足、备份中断 |
| `checkpoint(TRUNCATE)` + 三文件打包 | 是 | 是 | 截断失败时仍须三文件一起还原 |

> **表 3**：备份路径的选择取决于能否接受阻塞写；裸拷 `.db` 在 WAL 下不构成一致性备份。

---

## §5 三条本地断言能证明什么、不能证明什么

`experiments/sqlite-wal/wal.py` 在 Python 3.12 + 标准库 `sqlite3` 上做了三条确定性断言：

- **W1**：批量插入 2,000 条记录后，`-wal` 文件存在且非空（本机实测约 49 KB）。
- **W2**：执行 `wal_checkpoint(TRUNCATE)` 成功，状态码为 0，`-wal` 大小严格归零。
- **W3**：截断后全表扫描，行数严格等于 2,000，证明已提交记录没有丢失。

这些断言验证的是机制方向，不是性能基准：WAL 的具体字节数取决于页大小、记录长度与 SQLite 版本，不能跨环境照搬。

---

## 总结与重点回溯

WAL 的收益与代价来自同一条设计：写者只追加、读者按 Read Mark 读快照。它换来了读写并行，也把「最慢读者」变成 Checkpoint 的硬上界；空间回收、备份与监控都必须围绕这条约束设计。

判断一个 WAL 部署是否健康，不看 `journal_mode` 是否等于 `wal`，而看三件事：`-wal` 是否持续增长、最慢只读事务有多长、备份是否覆盖了 `-wal` 与 `-shm`。

1. 监控 `-wal` 大小与增长速率，持续增长先查长事务。
2. 给只读事务设超时，报表类查询走独立快照或副本。
3. 备份走在线备份 API，或 checkpoint 后三文件一致打包；绝不裸拷 `.db`。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| WAL 写者仍是单写者 | 只有一份 `-wal`，写锁串行 | §1 | 图 1 |
| Checkpoint 上界 = 最慢 Read Mark | 存在活跃只读事务时成立 | §2、§3 | 表 1、表 2 |
| 长读事务导致 WAL 无界增长 | 读者不提交、写入持续 | §3 | 表 2 |
| 裸拷 `.db` 不是一致性备份 | WAL 中存在未回写帧 | §4 | 表 3 |
| 实验断言只证明机制方向 | 单机、标准库、特定页大小与版本 | §5 | `wal.py` |

> **表 4**：核心判据、失效边界与正文证据的反查索引。

---

## 参考资料

- SQLite 官方文档：[Write-Ahead Logging](https://www.sqlite.org/wal.html)、[WAL Frame Format](https://www.sqlite.org/walformat.html)、[Backup API](https://www.sqlite.org/backup.html)、[PRAGMA wal_checkpoint](https://www.sqlite.org/pragma.html#pragma_wal_checkpoint)
- Python 标准库：[sqlite3.Connection.backup](https://docs.python.org/3/library/sqlite3.html#sqlite3.Connection.backup)
- 本篇实验与原始输出：`experiments/sqlite-wal/wal.py`
- 站内对照：[SQLite 双写者 BUSY 机制深度解析](/writing/sqlite-two-writers-busy)、[SQLite 索引形态（FTS5 全文 vs JSON 生成列）](/writing/sqlite-index-two-shapes)
