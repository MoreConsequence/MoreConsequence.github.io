---
title: "SQLite 双连接写冲突与 busy_timeout"
description: "node:sqlite 双连接实测：写-写冲突在亚毫秒内直接 BUSY，busy_timeout 只是重试预算（本机等满约 224ms 照样失败）；WAL 改变读写关系但不改变写写互斥。"
publishedAt: "2026-08-23"
updatedAt: '2026-12-07'
tags: ["SQLite", "数据库", "并发", "Node.js"]
draft: false
featured: false
series: "数据库原理手记"
---

**TL;DR：** 把 MySQL 的行锁直觉搬到 SQLite 会翻车。用 `node:sqlite` 双连接实测（`experiments/sqlite-concurrency/`）：A 持写锁时 B 尝试写入，**本机亚毫秒级直接返回 `database is locked`**，而不是排队等待。

`busy_timeout=200` 只是给 B 一段重试预算，持锁方始终不释放时，它等满约 **224ms** 后仍然失败。WAL 改变的是读写关系：写进行中读者照常读取已提交快照；写-写互斥在两种模式下没有区别。

结论：SQLite 的 BUSY 不是死锁也不是排队，而是"现在不行"的即时裁决——应用层必须把重试当正常路径来设计。

## 前言

在 MySQL/Postgres 里，两个事务写同一行，后到者通常排队等待行锁，直到 `innodb_lock_wait_timeout` 才放弃。把这条直觉原样迁移到 SQLite，会得到一个完全不同的错误处理模型。

SQLite 没有行级锁，它的并发单位是整个数据库文件；WAL 模式下精确到「写者独占 + 读者快照」。第二个写者面对的不是「等你提交」，而是文件级写锁的即时判定。

本文用两个连接、三个场景把这条边界钉死：BUSY 何时发生、`busy_timeout` 到底承诺了什么、WAL 解决了什么又没有解决什么。

> **核心命题卡**
> - **核心问题**：SQLite 的写-写冲突为什么表现为即时 BUSY，而不是像 MySQL 那样排队？`busy_timeout` 与 WAL 各自改变了哪条约束？
> - **核心判断**：BUSY 是文件级写锁的即时裁决，语义接近 HTTP 429；`busy_timeout` 只扩展重试预算，不保证成功；WAL 解耦读写，但写者仍然独占。
> - **适用边界**：结论来自同线程同步驱动的确定性交错与单机实测；不覆盖多进程真实调度、持锁方中途提交、checkpoint 时机与 WAL 文件增长。
> - **跳读索引**：锁模型差异 → §1；三场景实测 → §2；BUSY 语义 → §3；WAL 的能与否 → §4；测量边界 → §5；判据反查 → 总结。

---

![SQLite WAL 模式并发模型与 SQLITE_BUSY 锁冲突机制](../../../public/images/sqlite-wal-two-writers-busy-lock.svg)

> **图 1**：SQLite 的并发控制以数据库文件为边界：写者独占写锁，WAL 下的读者依靠快照绕开写路径。

---

## §1 为什么行锁直觉在 SQLite 上失效：并发单位是数据库文件

MySQL/Postgres 的行锁让后到写者排队，等待时间由 `innodb_lock_wait_timeout` 兜底。SQLite 没有行级锁，写事务一旦开始，锁的粒度就是整个数据库文件。

WAL 模式把这条边界细化为「一个写者 + 多个读者」：写者仍然独占 `-wal` 的追加权，读者则读取主库与 WAL 合并出的快照。第二个写者得到的不是「稍后轮到你」，而是「现在不行」。

本机实测把这个判定压到了亚毫秒级（S1/S2）。因此错误处理的形态必须改变：MySQL 里锁等待是常态路径，SQLite 里 BUSY 是调用方必须显式处理的返回值。

![SQLite WAL 共享内存 (WAL-Index / .shm) 哈希表与多读一写并发](../../../public/images/sqlite-wal-index-shm-ring-buffer.svg)

> **图 2**：`-shm` 索引让读者按帧定位最新版本，但它只服务读路径；写路径仍由单一写锁串行化。

---

## §2 三个场景的实测：BUSY 在亚毫秒内否决写入

两个连接打开同一个库文件，按确定顺序交错操作。同步驱动让「谁持锁」完全可控，锁判定路径与真实并发一致，但不复现多线程调度。

| 场景 | 结果 | 实测耗时 |
| --- | --- | --- |
| S1 journal 模式：B 抢写（A 持锁） | `database is locked` | 0.38ms |
| S1 journal 模式：C 在 A 写入中读 | 读成功 | 0.09ms |
| S2 WAL：B 抢写（A 持锁） | `database is locked` | 0.07ms |
| S2 WAL：C 在 A 写入中读 | 读成功（2 行已提交快照） | 0.06ms |
| S3 WAL：B `busy_timeout=200` 且 A 不释放 | `database is locked` | **224.39ms** |

> **表 1**：三类场景的本地实测。前四行说明 BUSY 的即时性，最后一行说明 `busy_timeout` 只是延长失败前的等待。

原始输出见 `evidence/sqlite-two-writers-busy/2026-08-23-local/run.log`。表中毫秒值来自单机单次运行，用于比较量级与方向，不作为跨环境基准。

---

## §3 BUSY 不是死锁：它是"现在不行"的语义裁决

三个容易被误读的地方：

1. **BUSY 是即时裁决，不是故障**。S1/S2 里 B 都在亚毫秒内拿到失败，语义更接近 HTTP 429 而不是 500；正确响应是退避重试，不是报警。
2. **`busy_timeout` 是重试预算，不是队列位置**。S3 给了 B 200ms 耐心，SQLite 反复尝试拿锁；持锁方不放手，B 就在约 224ms 后收到同样的 BUSY。它不保证成功，只保证失败前多试一会儿。
3. **它甚至不是死锁检测**。死锁是环状等待，需要仲裁者打破；这里只有单向的资源占用，B 从头到尾没有持有 A 需要的东西。

实验也修正了一个常见误解：我原本预期 journal 模式下「写入中的表不可读」，实测 S1 的读者照样成功。

原因是 `BEGIN IMMEDIATE` 加的是 RESERVED 锁，允许共享读者继续；真正挡住读者的是提交瞬间的 EXCLUSIVE 升级。两种模式的差别因此比传言里小，真正的分水岭在下一节。

![SQLITE_BUSY 冲突解套：busy_timeout 内核等待与随机退避重试](../../../public/images/sqlite-busy-timeout-retry-jitter.svg)

> **图 3**：`busy_timeout` 在内核层反复尝试拿锁；应用层仍需要指数退避与抖动，避免多个被拒写者在同一毫秒再次相撞。

---

## §4 WAL 改变读写关系，却不改变写-写互斥

对比 S1 与 S2 的读行为：journal 模式的读者读主库文件，遇到提交瞬间的 EXCLUSIVE 锁要让路；WAL 模式的写发生在 `-wal`，读者读主库快照，两者不再竞争同一份页数据。

实测读者在写进行中以亚毫秒级返回，看到的恰好是 2 行已提交内容，未提交的第 3 行不可见。这就是「读写不互相阻塞」的确切含义。

但 S2 的第一行同样关键：WAL 下第二个写者依旧被 BUSY 拒绝。WAL 只有一份、写者仍然独占；「开了 WAL 就能并发写」是成本最高的误解之一。它能做的是让写不再拖累读。

| 维度 | Rollback Journal | WAL |
| --- | --- | --- |
| 写者数量 | 1 | 1 |
| 读者是否被写阻塞 | 提交瞬间可能被 EXCLUSIVE 挡住 | 读快照，不被写阻塞 |
| 写-写冲突 | BUSY | BUSY |
| 读的数据位置 | 主库文件 | 主库 + `-wal` 帧，经 `-shm` 索引定位 |

> **表 2**：WAL 的收益集中在读写解耦，写-写互斥这条约束没有被移除。

---

## §5 这些数字的边界：同步交错能证明什么、不能证明什么

- **同线程同步交错**：实验中「谁持锁」是确定的，与多进程真实调度不同，但锁判定路径相同。
- **持锁方中途提交**：同步 API 会阻塞事件循环，无法在本线程内测量「等待方随后成功」的路径；该语义引用官方文档。
- **未覆盖范围**：checkpoint 时机、WAL 文件增长、不同文件系统与磁盘的延迟差异。
- **版本绑定**：数据来自 Node v24.19.0 捆绑的 SQLite；升级可能改变误差量级，但不改变 BUSY 的方向性结论。

这些边界不削弱结论：BUSY 的即时性和 `busy_timeout` 的重试语义由锁模型决定，毫秒值只影响你对退避参数的估计。

---

## 总结与重点回溯

SQLite 的 BUSY 不是异常，而是并发模型给出的正常答复：写锁此刻在别人手里。把重试、退避与失败分支写进代码，比背一条「SQLite 不支持并发写」的结论更有用。

控制写锁持有时长是应用侧唯一真正能掌握的变量：小事务、快进快出，把读移出写事务，给 `busy_timeout` 设一个略大于典型事务时长的预算，然后仍然处理它失败的分支。

1. 小事务、快进快出——持锁时间是你欠其他写者的债。
2. `busy_timeout` 略大于典型事务时长，但失败分支必须保留。
3. 重试用指数退避 + 抖动，避免被拒写者同一毫秒再次相撞。
4. WAL 作为默认，但不要指望它解决写-写冲突。

一个立刻能做的检查：搜一遍应用里的 `BEGIN`，看每个事务的写段有多长。凡是能拆成「读在外面、写在最后」的，今天就拆——写锁持有时长是这类应用里唯一真正由你控制的变量。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| SQLite 写-写冲突是即时 BUSY，不是排队 | 文件级写锁；WAL 下写者仍独占 | §1、§2 | 表 1、`run.log` |
| `busy_timeout` 只是重试预算 | 持锁方不释放时仍失败 | §3 | 表 1、图 3 |
| 读者在 WAL 下不被写阻塞 | 读者持有自己的读快照 | §4 | 图 2、表 2 |
| WAL 不提升写并发 | 只有一份 WAL、单一写者 | §4 | 表 2 |
| 毫秒值只用于量级比较 | 单机单次、同步交错、Node v24.19.0 | §2、§5 | 表 1、`run.log` |

> **表 3**：核心判据、失效边界与正文证据的反查索引。

---

## 参考资料

- 本篇实验与原始输出：`experiments/sqlite-concurrency/busy.mjs`、`evidence/sqlite-two-writers-busy/2026-08-23-local/`
- SQLite 官方文档：[Database Locking](https://www.sqlite.org/lockingv3.html)、[Write-Ahead Logging](https://www.sqlite.org/wal.html)、[busy_timeout](https://www.sqlite.org/pragma.html#pragma_busy_timeout)
- Node.js：[node:sqlite 稳定文档](https://nodejs.org/api/sqlite.html)
- 站内相关：[Redis 持久化](/writing/redis-persistence-rdb-aof)、[乐观锁与悲观锁](/writing/optimistic-vs-pessimistic-lock)
