---
title: "PostgreSQL HOT 与页内剪枝机制"
description: "从行指针（Line Pointer）四种状态与堆页布局出发，拆解 PostgreSQL 应对写放大的核心机制 HOT（Heap-Only Tuples）。说明索引如何直连 ctid、HOT 何时点火、LP_REDIRECT 如何承接页内剪枝，以及打破 HOT 的常见更新与 fillfactor 调优边界。"
publishedAt: "2026-09-19"
updatedAt: '2026-12-07'
tags: ["PostgreSQL", "数据库内核", "MVCC", "HOT", "性能调优", "存储引擎"]
draft: false
featured: false
series: "数据库原理手记"
---

# PostgreSQL HOT 与页内剪枝机制

**TL;DR：** PostgreSQL 的 `UPDATE` 本质是标记旧行删除、再插入一行新版本，新版本会拿到新的物理地址 `ctid`。若表上还有 5 个索引，一次普通更新就要向每个索引各写一条新指针，形成索引写放大与膨胀。HOT 的解法是：更新不碰索引键、且新版本留在同一 8KB 页内时，索引继续指向旧根指针，内核沿页内 `t_ctid` 链找到新版本；后续访问还能顺手做页内剪枝，把死元组回收为 `LP_REDIRECT` 路由。

## 前言

在 PostgreSQL 的 MVCC 里，一次 `UPDATE` 不会原地改写数据，而是保留旧版本并插入新版本。问题在于，索引叶子节点存的是行在堆文件里的物理坐标 `ctid`；只要新版本换了地址，所有索引都要跟着改。

表上的索引越多，这个代价越陡：一次不改索引列的更新，也会向每个索引写一条新指针，同时撑大索引页、拖慢 `VACUUM`。PostgreSQL 8.3 引入的 HOT，正是要把这类更新收在单个 8KB 堆页内完成。

> **核心命题卡**
> - **核心问题**：在不重写全部索引的前提下，如何让一次不涉及索引列的更新只发生在单个 8KB 堆页内，并能被后续查询正确寻址与及时回收？
> - **核心判断**：HOT 把「索引指向的逻辑行」与「页内不断追加的物理版本」解耦：索引只认根行指针，版本演进取道页内 `t_ctid` 链；页内剪枝再把已死版本折叠成 `LP_REDIRECT`，从而无需等待 `VACUUM` 就能回收空间。
> - **适用边界**：成立前提是更新不修改任何索引键列，且当前页仍能容纳新元组与一个行指针；一旦更新索引列、页面写满或必须跨页，HOT 立即失效并退回全量索引写放大。
> - **跳读索引**：写放大根因 → §1；堆页与行指针状态 → §2；HOT 点火条件 → §3；页内剪枝与 `LP_REDIRECT` → §4；失效反例 → §5；本地模型边界 → §6；判据回溯 → 文末。

---

## §1 换地址就要改索引：写放大的根因是 ctid 直连

要理解 HOT 为何必要，先看清传统追加式 MVCC 在更新上的代价。`UPDATE` 不会原地覆盖，而是在堆页里放一个新元组，再让旧元组进入待清理状态；新元组因此拥有新的 `ctid`。

```text
# 不变量：新元组拿到新 ctid，所有索引必须各写一条指向它的新指针
传统非 HOT 更新链路：
  UPDATE t SET status = 'DONE' WHERE id = 1;   -- 只改非索引字段 status
    → 在堆页中为新行分配物理空间，得到新 ctid（如 Block 5, Item 12）
    → 遍历表上的全部 K 个索引（主键、外键、复合索引、时间索引……）
    → 向每个索引各插入一条指向 (Block 5, Item 12) 的新 B-Tree 索引项
    → 产生 K 次索引 I/O、K 条 WAL，并可能触发 B-Tree 叶子页分裂
```

### 1.1 ctid 是什么，为什么索引绕不开它

在 PostgreSQL 中，B-Tree 叶子节点并不存储行数据本身，而是存储键值与行在堆文件中的物理坐标 `ItemPointerData`（俗称 `ctid`）。`ctid` 由两部分组成：

1. **`BlockNumber`（4 字节）**：数据所在的 8KB 物理页号；
2. **`OffsetNumber`（2 字节）**：页内行指针（Line Pointer / ItemId）的数组下标。

PostgreSQL 的二级索引直接保存堆物理地址，没有 InnoDB 那种「二级索引存主键值」的中间层。因此在没有 HOT 的情况下，只要堆地址变动，所有索引都必须重写：

| 表结构与操作场景 | 索引数量 | 单次 UPDATE 的堆写入 | 单次 UPDATE 的索引写入 | 实际写放大倍数 |
| :--- | :--- | :--- | :--- | :--- |
| 单表 10 个字段，更新 `counter = counter + 1` | 0 个索引 | 1 次堆写入 | 0 次索引写入 | 1.0x |
| 单表 10 个字段，建有 5 个常用辅助索引 | 5 个索引 | 1 次堆写入 | 5 次 B-Tree 插入 | 6.0x |

> **表 1**：索引直连堆物理地址时，单次更新会按索引数量线性放大；索引越多，写放大与 `VACUUM` 成本越高。

这带来两个直接后果：其一，死元组不仅塞满堆页，也塞满所有索引页，索引页的清理远不如堆页简单，容易引发 B-Tree 节点连锁分裂；其二，后台清理必须扫描全部索引文件，磁盘 I/O 被一并拖高。

---

## §2 8KB 堆页靠行指针在活行与死行之间建立唯一间接层

要理解 HOT，必须先拆开 PostgreSQL 单个 8KB 数据页的内部布局。页头记录 LSN 与空闲边界，行指针数组从页头正向增长，元组数据从页尾逆向增长，中间是可用空间。

```mermaid
flowchart LR
    subgraph PageHeader["页头 (24B)"]
        direction TB
        LSN["pd_lsn"]
        LowerUpper["pd_lower / pd_upper"]
    end

    subgraph LinePointers["行指针数组 (正向增长 ──►)"]
        direction TB
        LP1["LP 1"]
        LP2["LP 2"]
        LP3["LP 3"]
    end

    subgraph FreeSpace["可用空间 (Free Space)"]
        Hole["pd_lower ────► ◄──── pd_upper"]
    end

    subgraph TuplesData["元组数据区 (◄── 逆向增长)"]
        direction TB
        T3["Tuple 3 (最新)"]
        T2["Tuple 2 (旧版)"]
        T1["Tuple 1 (根版)"]
    end

    PageHeader --> LinePointers --> FreeSpace --> TuplesData
```

> **图 1**：堆页由页头、正增长的行指针数组、中间可用空间与逆增长的元组数据区组成；行指针是索引与元组之间唯一的间接层。

每个行指针 `ItemIdData` 恰好占 4 字节（32 位），定义在内核源码 `src/include/storage/itemid.h` 中：

```c
/* 不变量：4 字节行指针用 2 位 lp_flags 区分 NORMAL / REDIRECT / DEAD / UNUSED */
typedef struct ItemIdData {
    unsigned lp_off:15,     /* 元组在页内的字节偏移量 (0..8191) */
             lp_flags:2,    /* 核心状态位标志 (4 种状态) */
             lp_len:15;     /* 元组的物理字节长度 */
} ItemIdData;
```

这 2 位 `lp_flags` 是 MVCC 与 HOT 的中枢开关：

| 标志位常量 | 数值 | 语义 | 在 HOT 中的角色 |
| :--- | :--- | :--- | :--- |
| **`LP_UNUSED`** | 0 | 行指针未被使用（槽位可用） | 刚初始化或空间已被回收 |
| **`LP_NORMAL`** | 1 | 正常数据指针，`lp_off` 指向实际元组 | 数据正在被读写，或死元组待清理 |
| **`LP_REDIRECT`** | 2 | **重定向路由指针**，`lp_off` 存放目标 `OffsetNumber` | **HOT 的灵魂：索引指向它，它跳向新指针** |
| **`LP_DEAD`** | 3 | 死元组指针，元组实体已抹除但槽位暂留 | 避免后续索引扫描产生悬挂指针 |

> **表 2**：四种行指针状态构成 HOT 链的寻址基础，其中 `LP_REDIRECT` 是索引与页内新版本之间的接续点。

---

## §3 HOT 只在两条件同时成立时点火：不碰索引键且留在本页

执行 `UPDATE` 时，内核检查两个硬性先决条件，只有同时满足才会启用 HOT：

1. **未修改任何索引键列**（`heap_update` 中比对 `indexed_cols` 位图）；
2. **当前数据页的剩余空间**足以容纳新元组实体与一个新的 `ItemIdData`。

两条都满足时，新版本直接追加在本页，索引完全不参与：

```mermaid
sequenceDiagram
    autonumber
    participant Index as B-Tree 索引项 (Key=100)
    participant LP1 as 行指针 1 (Root ItemId)
    participant T1 as 元组实体 1 (旧版本)
    participant LP2 as 行指针 2 (HOT ItemId)
    participant T2 as 元组实体 2 (新版本)

    Note over Index: 索引始终且仅记录 (Page 1, Item 1)
    Index->>LP1: 1. 索引寻址到达 Page 1, Item 1
    LP1->>T1: 2. LP1 (LP_NORMAL) 指向物理元组 T1
    Note over T1: T1 头部标记: HEAP_HOT_UPDATED<br/>T1.t_ctid 指向本页内 (Page 1, Item 2)
    T1-->>LP2: 3. 顺着 t_ctid 链表找到 Item 2
    LP2->>T2: 4. LP2 (LP_NORMAL) 指向物理元组 T2
    Note over T2: T2 头部标记: HEAP_ONLY_TUPLE<br/>T2.t_ctid 指向自身 (代表链尾最新版本)
    T2-->>Index: 5. 校验当前快照可见性，返回 T2 数据！
```

> **图 2**：HOT 更新中，索引始终只记录根行指针；旧元组的 `t_ctid` 指向页内新指针，新元组标记为 `HEAP_ONLY_TUPLE` 并指向自身，形成一条页内版本链。

### 3.1 三个状态位的变化

1. **旧元组（T1）**：打上 `HEAP_HOT_UPDATED`，`t_xmax` 写入当前更新事务号，`t_ctid` 不再指向外部，而是指向本页内的新行指针。
2. **新元组（T2）**：打上 `HEAP_ONLY_TUPLE`，明确告知内核没有任何索引条目直接持有它的 `ctid`；`t_xmin` 为当前事务号，`t_xmax = 0`。
3. **索引系统**：完全无感知，外部 5 个索引仍然保存 `(Page 1, Item 1)`，索引写入放大降为 0。

---

## §4 剪枝不靠 VACUUM：机会主义清理把死指针折成重定向

很多工程师以为死元组只能靠周期醒来的 `autovacuum` 清理，HOT 体系并非如此。PostgreSQL 引入了机会主义页内剪枝（Opportunistic Page-Level Pruning）。

### 4.1 触发时机与无锁执行

每当普通后端进程因 `SELECT`、`UPDATE` 或 `INSERT` 读取或锁定一个堆页时，内核会顺手检查该页是否存在已彻底死亡的 `HEAP_HOT_UPDATED` 版本，即其 `xmax` 小于全局最老活动快照 `OldestXmin`。

若存在，内核会在持有该页独占缓冲锁的极短时间内就地调用 `heap_page_prune`。这一操作不涉及跨页写 I/O，也不写额外日志，成本很低。

### 4.2 剪枝后的行指针跃迁：LP_REDIRECT 登场

剪枝会把死掉的 T1 实体从页底抹去，并压实碎片空间（`PageRepairFragmentation`）。此时出现一个核心问题：外部索引还指着 Item 1，直接删掉 Item 1 不会让索引变成野指针吗？

内核的答案很直接：把 Item 1 改造成重定向指针 `LP_REDIRECT`。

```mermaid
flowchart LR
    subgraph BeforePrune["剪枝前 (链表漫长)"]
        direction TB
        B_Idx["索引指针"] --> B_LP1["Item 1 (LP_NORMAL)"]
        B_LP1 --> B_T1["Tuple 1 (DEAD)"]
        B_T1 -. ctid .-> B_LP2["Item 2 (LP_NORMAL)"]
        B_LP2 --> B_T2["Tuple 2 (LIVE)"]
    end

    subgraph AfterPrune["页内剪枝后 (空间回收, 指针折叠)"]
        direction TB
        A_Idx["索引指针"] --> A_LP1["Item 1 (LP_REDIRECT)"]
        A_LP1 ==>|"直接重定向目标: Item 2"| A_LP2["Item 2 (LP_NORMAL)"]
        A_LP2 --> A_T2["Tuple 2 (LIVE)"]
        A_Dead["Tuple 1 物理内存被完全释放抹除！"]
    end
```

> **图 3**：剪枝前索引经 Item 1 与 `t_ctid` 链抵达最新版本；剪枝后 Item 1 变为 `LP_REDIRECT`，索引经一次数组寻址直达最新行指针，死元组空间被回收。

具体变化是：Item 1 的 `lp_flags` 从 `LP_NORMAL` 变为 `LP_REDIRECT`；`lp_off` 不再记录物理偏移，而是记录目标行指针下标（如 `lp_off = 2`）。外部索引再次访问 Item 1 时，CPU 通过 `page->line_pointers[lp->lp_off]` 直接跳到 Item 2，T1 占用的字节重回页内可用空间。

---

## §5 两类更新会打破 HOT：索引键变更与页面满载

HOT 威力虽大，但触发以下任一条件就会立即失效，系统退回全量索引写放大。

### 5.1 反例一：更新了被索引的字段

这是最常见的业务设计缺陷。很多表设计了 `updated_at` 并在其上建索引，用于定时任务轮询，但 ORM 往往在更新 `status` 时顺手刷新它：

```sql
-- 不变量：updated_at 属于索引键，写入它即一票否决 HOT
CREATE INDEX idx_orders_updated_at ON orders(updated_at);

-- 只改 status，但 ORM 同时写了 updated_at，触发全量索引写入
UPDATE orders SET status = 'PAID', updated_at = NOW() WHERE id = 12345;
```

因为 `updated_at` 属于索引键，内核判定更新了索引字段，HOT 立即失效；表上另外 8 个原本不相干的索引也被迫各做一次 B-Tree 插入。规避方式是尽量不为高频更新字段建索引；若必须支持时间范围查询，可改用部分索引，或把轮询改为基于序列号。

### 5.2 反例二：页面装载率满载（fillfactor = 100）

默认情况下表的 `fillfactor = 100`，建表或批量导入时内核会把每个 8KB 页塞满。第一笔 `UPDATE` 到来时，当前页连一个几十字节的新元组都放不下，内核只能跨页把新行插到远端页。

跨页更新无法享受 HOT，因为索引项不得不改动自身才能跨页追踪。对高频更新的核心表（订单、账户余额、任务状态），应在建表时显式调低 `fillfactor`：

```sql
-- 不变量：预留页内空洞，新版本才有机会留在本页触发 HOT
ALTER TABLE orders SET (fillfactor = 80);

-- 重建表让现有页面空出预留空间（pg_repack 或 VACUUM FULL）
VACUUM FULL orders;
```

按 8KB 页与 20% 预留估算，可用缓冲约为 1.6KB；对平均 160 字节的行，模型上可支撑约 9 次页内更新与剪枝循环。实际值取决于行宽、页头与对齐开销，这里是模型估算，不是生产基准。

### 5.3 两类反例的代价与规避

| 反例 | 触发条件 | 直接后果 | 规避方向 |
| :--- | :--- | :--- | :--- |
| 更新索引字段 | 任一索引键列被写入 | 全部索引各写一次，HOT 归零 | 不为高频更新字段建索引；改用部分索引或序列号轮询 |
| 页面满载 | `fillfactor = 100` 且页无空洞 | 新版本跨页，索引必须改写 | 建表时调低 `fillfactor`，尤其是写密集表 |

> **表 3**：两类失效反例的共同点是新版本无法留在本页，因此 HOT 的第一步「页内追加」就已不成立。

### 5.4 监控 HOT 命中率而不是套用固定阈值

DBA 可以通过 `pg_stat_user_tables` 观察每张表的 HOT 健康度：

```sql
-- 不变量：hot_ratio = n_tup_hot_upd / n_tup_upd，长期偏低即说明 HOT 失效
SELECT
    schemaname,
    relname,
    n_tup_upd,
    n_tup_hot_upd,
    ROUND(n_tup_hot_upd::numeric / NULLIF(n_tup_upd, 0) * 100, 2) AS hot_ratio_pct
FROM pg_stat_user_tables
WHERE n_tup_upd > 1000
ORDER BY hot_ratio_pct ASC;
```

健康区间没有跨环境通用的数字，必须按目标版本的负载基线标定。经验上，高频更新表应让 HOT 占比保持在自身基线的高位；若长期明显偏低，通常意味着更新了索引列，或 `fillfactor` 过高导致跨页逃逸。此时索引膨胀往往已经进入循环。

---

## §6 本地模型只证明机制自洽，不证明生产吞吐

`experiments/postgres-hot/hot_sim.py` 复刻了 PostgreSQL 8KB 堆页结构、四态 `ItemIdData`、HOT 链追加以及 `LP_REDIRECT` 剪枝折叠，用于验证机制自洽性。

```bash
# 不变量：模拟器只验证页内结构与指针跃迁，不代替生产压测
python3 experiments/postgres-hot/hot_sim.py
```

```text
# 判定：以下断言全部通过，构成机制自洽证据（非生产基准）
PASS Fillfactor 80 预留 1633 字节空间 | 1633 bytes
PASS 预留空间可容纳至少 9 次免分裂 HOT 更新 | 9 updates
PASS HOT 更新成功执行
PASS 新版本被标记为 HEAP_ONLY_TUPLE
PASS 索引完全未膨胀，指针未变动
PASS 第二次 HOT 成功追加到链表
PASS Root 行指针转为 LP_REDIRECT
PASS LP_REDIRECT 直指最新版本 item3
PASS 死元组物理空间被回收
PASS 非 HOT 更新导致索引写放大 5 倍 | Write amplification = 5x
============================================================
ALL CHECKS PASSED: True (Total checks: 8)
============================================================
```

### 6.1 证据边界

- **本实验证明**：在页内预留空间与 `LP_REDIRECT` 链的前提下，辅助索引可以免于冗余写入，机会主义页内剪枝能在单页粒度上回收碎片。
- **本实验不证明**：当单个元组过大（例如含大文本导致单行超过 2KB）时，页内空间会迅速耗尽并破坏 HOT；这类场景需要结合 TOAST 将超大字段外置。

---

## 总结与重点回溯

**核心设计法则：HOT 不是把索引变聪明，而是把「索引指向谁」与「版本存在哪」拆开——索引只认根指针，版本演进取道页内链表，剪枝再把死链折成重定向。**

围绕一次不涉及索引列的更新，HOT 把索引写放大从「索引数量 × 每次更新」压到 0，代价是三条硬边界：不碰索引键、留在本页、页内碎片需要被访问时才能回收。下面这张表用于快速反查：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码 |
| --- | --- | --- | --- |
| 索引直连 `ctid` 是写放大的根因 | 索引越多放大越重；无索引时不存在该放大 | §1 | 表 1 |
| HOT 点火需不碰索引键且页内可容纳 | 任一条件不满足即失效，退回全量索引写入 | §3 | 图 2 |
| `LP_REDIRECT` 承接剪枝后的根指针 | 仅同页 HOT 链成立；跨页链不适用 | §4 | 图 3 / `pruneheap.c` |
| 页内剪枝是机会主义的 | 依赖普通查询访问该页；长期冷页仍需 `VACUUM` | §4 | 图 3 / `pruneheap.c` |
| 写密集表应调低 `fillfactor` | 预留过多会降低扫描密度，需按行宽权衡 | §5 | 表 3 |
| 监控 `n_tup_hot_upd / n_tup_upd` | 健康基线随版本与负载变化，不能套固定阈值 | §5 | 表 3 |

---

## 参考资料

1. **PostgreSQL Source Code: `src/backend/access/heap/heapam.c`** —— `heap_update` 中关于 HOT 决策与版本链装配的核心实现。
2. **PostgreSQL Source Code: `src/backend/access/heap/pruneheap.c`** —— `heap_page_prune` 机会主义页内剪枝与 `LP_REDIRECT` 状态转换算法。
3. **PostgreSQL Source Code: `src/include/storage/itemid.h`** —— 行指针 `ItemIdData` 与四态标志位定义。
4. **Heikki Linnakangas, "Heap-Only Tuples" (PGCon 2007)** —— 阐述 HOT 设计动机与最初性能边界的经典文献。
