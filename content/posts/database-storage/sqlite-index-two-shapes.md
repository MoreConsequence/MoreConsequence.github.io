---
title: "SQLite 的 FTS5 与 JSON 生成列索引"
description: "同一 SQLite 数据库中的两种高性能检索形态。拆解 FTS5 中文分词陷阱与 trigram 倒排索引，对比 JSON1 生成列（STORED 与 VIRTUAL）建索引走 SEARCH 路径及两个经典暗坑。"
publishedAt: "2026-09-20"
updatedAt: '2026-12-07'
tags: ["数据库", "SQLite", "索引", "全文检索", "JSON"]
draft: false
featured: false
series: "系统设计手记"
---

# SQLite 的 FTS5 与 JSON 生成列索引

**TL;DR：** SQLite 的高性能检索有两条正交路径。全文长文本检索用 FTS5 外部内容表：默认 `unicode61` 分词器切不开中文，切换 `tokenize='trigram'` 后才能命中中文词项并支持 BM25 排序。半结构化字段查询用 JSON1 生成列（`GENERATED ALWAYS AS`）挂 B-Tree 索引，把全表 `SCAN` 改写成索引 `SEARCH`。本文用两套实验、8 项断言拆开两类机制与生产暗坑。

## 前言

同一个 SQLite 数据库里，长文本模糊检索和 JSON 字段精确过滤是两个正交问题。前者该用 FTS5 倒排索引，后者该把 JSON 抽取结果落成生成列再挂 B-Tree 索引；把两者混为一谈，往往既得不到全文检索的召回，也得不到字段查询的定位速度。

FTS5 的默认分词器按空白与标点切词，中文长句会被当成一个超长 Token；JSON 生成列则要在 STORED 与 VIRTUAL、以及 SQLite 的语句缓存行为之间做选择。本文用两套可运行实验、8 项断言拆开这两条路径的机制边界与生产暗坑。

> **核心命题卡**
> - **核心问题**：在同一个 SQLite 数据库中，长文本检索与 JSON 字段查询应分别采用什么索引形态，各自的机制边界与生产暗坑在哪里？
> - **核心判断**：查"词"与查"字段"是两条物理分流——FTS5 用倒排索引承担词项召回与 BM25 排序，JSON 生成列用 B-Tree 索引把全表扫描改写成索引定位；两者不能互相替代。
> - **适用边界**：面向嵌入式、移动端与边缘网关中的 SQLite 单库场景；需要跨节点分布式检索或强事务隔离的架构不在本文范围。
> - **跳读索引**：两条路径对比 → §1；FTS5 与 trigram → §2；JSON 生成列 → §3；两个引擎暗坑 → §4；选型矩阵 → §5；证据卡 → §6；总结反查 → §末。

---

## §1 查词与查字段是两条物理分流：FTS5 与 JSON 生成列索引

在单个业务表中，混合存储非结构化长文本与半结构化 JSON 是常见形态：

```text
# 不变量：两条索引路径正交，FTS5 管词项召回，生成列管字段定位
SQLite 两种索引形态的物理拓扑：
                  +----------------------------------------------+
                  |               业务原始表 (orders)             |
                  | id (PK) | body (JSON) | title (长文本)       |
                  +----------------------------------------------+
                                  /              \
                                 /                \
        [字段级精准过滤]        /                  \   [非结构化全文检索]
                              v                    v
      +---------------------------------+  +---------------------------------+
      | JSON 生成列 + B-Tree 索引       |  | FTS5 虚拟表 (External Content)  |
      | - VIRTUAL: 读时动态提取         |  | - 倒排索引 (Inverted Index)     |
      | - STORED: 写入时持久化物理列    |  | - 分词器: trigram 3-gram 切分   |
      | - 计划: SEARCH ... USING INDEX  |  | - 算法: BM25 相关度评分         |
      +---------------------------------+  +---------------------------------+
```

> **图 1**：业务原始表分叉为两条互不替代的索引路径——生成列把字段查询压到 B-Tree，FTS5 把长文本查询交给倒排索引。

| 维度 | FTS5 全文虚拟表 | JSON 生成列索引 |
| --- | --- | --- |
| 核心目标 | 模糊词项检索、长文本匹配、相关性打分 | 精确提取 JSON 内部 Key 进行等值或范围查找 |
| 底层数据结构 | 倒排索引（Inverted Index / DocList） | 标准 B+Tree 索引 |
| 存储代价 | 双写倒排表，存储随文本量增长 | STORED 占物理磁盘，VIRTUAL 仅占索引树空间 |
| 查询语法 | `MATCH '退款流程'` | `WHERE sku = 'SKU-7'` |
| 跨列组合 | 支持 BM25、高亮函数（highlight）、词距 | 支持与复合主键、多条件字段自由组合 |

> **表 1**：FTS5 与 JSON 生成列索引在目标、数据结构、存储代价与查询语法上的分工。

---

## §2 FTS5 默认分词器切不开中文：trigram 才是可用的倒排方案

FTS5 采用虚拟表（Virtual Table）机制运作。当使用外部内容表（External Content Table）时，FTS5 仅构建和维护词条索引，数据源引用实体表以节省空间。

```sql
-- 不变量：FTS5 外部内容表只维护倒排索引，正文仍以业务主表为准
-- 1. 创建业务主表
CREATE TABLE docs(
  id INTEGER PRIMARY KEY,
  body TEXT
);

-- 2. 创建绑定主表的 FTS5 虚拟表 (默认分词器)
CREATE VIRTUAL TABLE docs_fts USING fts5(
  body,
  content='docs',
  content_rowid='id'
);

-- 3. 创建启用 trigram 分词的 FTS5 表
CREATE VIRTUAL TABLE docs_tri USING fts5(
  body,
  content='docs',
  content_rowid='id',
  tokenize='trigram'
);
```

### 默认分词器中文失灵根因

SQLite FTS5 默认使用 `unicode61` 分词器。该分词器依赖 Unicode 标点符号与空白字符作为切词边界。在处理西方拉丁语系时，它能通过词根截断很好地工作；但遇到没有空格分隔的中文文本时，`unicode61` 会将整句或整段中文作为一个不可分割的超长 Token。

在实测（`experiments/sqlite-fts/fts.py`）中，200 条包含"订单退款流程说明"的记录：

- `docs_fts MATCH '退款流程'` 返回 **0 行**。这并非 SQLite 的 Bug，而是分词器未能产生对应的词条索引。
- 英文前缀查询 `docs_fts MATCH 'refun*'` 能精确召回 **29 行**。

### trigram 用 3 字符窗口换来中文召回与 BM25 排序

通过在建表时指定 `tokenize='trigram'`，FTS5 会将文本切分为连续的 3 字符重叠窗口（3-gram）。由于中文每个单字本身构成独立字符，任何长度大于等于 3 个汉字的词条都能在 trigram 倒排索引中被精准命中。

```python
# 不变量：trigram 召回集必须与 LIKE 子串匹配等价
# 验证 trigram 召回率与 LIKE 等价性
like_set = {r[0] for r in con.execute("SELECT id FROM docs WHERE body LIKE '%退款流程%'")}
tri_set = {r[0] for r in con.execute("SELECT rowid FROM docs_tri WHERE docs_tri MATCH '退款流程'")}

# 断言：两者召回集完全一致 (实验数据 29 行)
assert like_set == tri_set and len(tri_set) == 29

# 支持 BM25 相关性排序
ranked = con.execute("""
    SELECT rowid, bm25(docs_tri)
    FROM docs_tri
    WHERE docs_tri MATCH '退款流程'
    ORDER BY bm25(docs_tri)
""").fetchall()
```

注意边界限制：trigram 索引要求检索词项必须达到 3 个 Token。若仅输入 2 个汉字（如"退款"），trigram 同样无法命中，必须退回 `LIKE` 兜底。

---

## §3 JSON 生成列把全表 SCAN 改写为索引 SEARCH

在移动端或边缘网关中，日志和订单常常以 JSON 字符串形式持久化。若每次查询都调用 `json_extract(body, '$.sku')`，SQLite 只能执行全表扫描（`SCAN TABLE`），CPU 开销随行数线性增长。

```text
# 不变量：生成列 + B-Tree 索引把逐行 JSON 反序列化改为索引定位
未加索引全表扫描 vs 生成列走 B-Tree 索引对比：
[未建索引] SELECT * FROM orders WHERE json_extract(body, '$.sku') = 'SKU-7'
           └── SCAN orders (逐行反序列化 JSON，成本随行数线性上升)

[建索引后] SELECT * FROM orders WHERE sku = 'SKU-7'
           └── SEARCH orders USING INDEX idx_sku (sku=?) (B-Tree 对数级定位)
```

> **图 2**：生成列的收益不在表达式本身，而在把每行一次 JSON 反序列化替换为一次 B-Tree 索引查找。

### STORED 与 VIRTUAL 的差异在写入时机而非查询能力

```sql
-- 不变量：STORED 写入时落盘，VIRTUAL 读取时求值；两者都可挂 B-Tree 索引
-- 模式 A: STORED 列 (写入时计算并落盘，增加磁盘占用，读取时不消耗 CPU)
CREATE TABLE orders(
  id INTEGER PRIMARY KEY,
  body TEXT,
  sku TEXT GENERATED ALWAYS AS (json_extract(body, '$.sku')) STORED
);
CREATE INDEX idx_sku ON orders(sku);

-- 模式 B: VIRTUAL 列 (写入不落盘，读取时动态求值，通过 B-Tree 索引加速定位)
ALTER TABLE orders ADD COLUMN qty_v INTEGER
  GENERATED ALWAYS AS (CAST(json_extract(body, '$.qty') AS INTEGER)) VIRTUAL;
CREATE INDEX idx_qty ON orders(qty_v);
```

1. **STORED 列**：物理写入磁盘。优势是查询读取字段时无需反序列化 JSON；缺点是增加数据库文件体积，且**无法通过 ALTER TABLE 语句追加**。
2. **VIRTUAL 列**：磁盘上不占用空间，每次读取时在内存中动态提取。优势是支持在线通过 `ALTER TABLE ADD COLUMN` 动态添加，并且为 VIRTUAL 列创建的 B-Tree 索引依然能让查询执行计划走 `SEARCH`。

---

## §4 两个引擎行为暗坑：STORED 列不可追加与语句缓存掩盖计划

在 `experiments/sqlite-json-index/jsonidx.py` 的自动化验证中，我们捕获了两个隐蔽的引擎行为：

### ALTER TABLE 拒绝追加 STORED 列

若尝试对现有表执行：

```sql
-- 不变量：STORED 列会重写行记录格式，已有表只能追加 VIRTUAL 列
-- 现有表追加 STORED 生成列会直接报错
ALTER TABLE orders ADD COLUMN sku TEXT GENERATED ALWAYS AS (json_extract(body, '$.sku')) STORED;
```

SQLite 将直接报错返回：`cannot add a STORED column`。这是因为向现有表物理插入一列需要重写底层整个 B-Tree 页面的行记录格式（Record Format）。因此，凡是在运维期动态优化的索引，必须声明为 `VIRTUAL`，或者通过新建临时表复制数据迁移。

### 预编译语句缓存掩盖执行计划变更

在对同一数据库连接执行删除索引实验时：

```python
# 不变量：同一 SQL 文本会复用预编译语句缓存，从而掩盖执行计划变化
# 1. 删除索引
con.execute("DROP INDEX idx_sku")

# 2. 若直接复用完全相同的 SQL 文本查询执行计划
plan = con.execute("EXPLAIN QUERY PLAN SELECT * FROM orders WHERE sku = 'SKU-7'").fetchall()
```

由于 SQLite 内部维护了已编译好的 VDBE 字节码语句缓存（Prepared Statement Cache），引擎会直接复用该语句此前的执行计划，返回仍然引用已删除索引的旧计划。只有微调 SQL 文本（例如追加一个恒真条件 `AND id >= 0`）或关闭连接重建，才能观察到真实退化后的全表扫描计划。在自动化基准测试与监控探针中必须防范此缓存效应。

---

## §5 选型由查询形态决定：故障风险与预防策略矩阵

| 场景需求 | 推荐方案 | 物理实现 | 故障风险与预防策略 |
| --- | --- | --- | --- |
| 订单编号、SKU 精确查找 | JSON 生成列 + B-Tree | `VIRTUAL/STORED` + `INDEX` | 避免对大 JSON 中的嵌套深层字段滥用 `STORED`，防止库文件膨胀 |
| 日志明细中文关键字搜寻 | FTS5 虚拟表 | `tokenize='trigram'` + content 表 | 查询词少于 3 个汉字时无法匹配，需在应用层做长度兜底分支 |
| 英文技术文档检索 | FTS5 虚拟表 | 默认 `unicode61` + 前缀匹配 `*` | 严禁直接使用默认分词器处理中日韩多语言混合数据 |
| 动态配置项范围过滤 | JSON VIRTUAL 生成列 | `CAST(json_extract(...) AS INTEGER)` | 提取数值必须显式 `CAST`，否则按字符串词典序比较造成逻辑错误 |

> **表 2**：选型不是按"先进程度"排序，而是由查询形态与可接受的故障模式共同决定。

---

## §6 证据卡：8 项自动化断言锚定两类索引行为

| 验证模块 | 脚本路径与证据输出 | 断言项 | 实测结果 |
| --- | --- | --- | --- |
| FTS5 分词器 | `experiments/sqlite-fts/fts.py` | T0 默认切词、T1 trigram 召回、T2 BM25 打分、T3 前缀 | 4 项断言全部 PASS，实验数据中 200 条文档精准召回 29 条 |
| JSON 生成列 | `experiments/sqlite-json-index/jsonidx.py` | J1 索引命中、J2 数量正确、J3 删索引退化、J4 ALTER VIRTUAL | 4 项断言全部 PASS，实验数据中 5000 行单 Key 过滤精准命中 |

> **表 3**：两套实验脚本、8 项断言分别锚定 FTS5 分词与 JSON 生成列的执行计划行为。

---

## 总结与重点回溯

**核心设计法则：查"词"与查"字段"是两条正交的索引路径——FTS5 用倒排索引承担词项召回，JSON 生成列用 B-Tree 承担字段定位；把两者混用，等于用错误的物理结构承担查询。**

SQLite 的索引选择不是"加一个索引"这么简单：FTS5 的分词器决定了中文能否被召回，生成列的存储时机决定了写入成本与在线变更能力，而语句缓存又可能在实验与监控中掩盖真实的执行计划。理解这三层机制边界，才能让两条路径各司其职。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据编号 |
| --- | --- | --- | --- |
| 长文本检索必须使用 FTS5 倒排索引 | 适用于词项模糊匹配；精确字段等值查询不适用 | §1 | 图 1、表 1 |
| 默认 `unicode61` 无法切分中文长句 | 中文无空格分隔；英文前缀匹配仍可工作 | §2 | 代码块、`fts.py` T0 |
| `tokenize='trigram'` 才能召回中文词项 | 查询词须不少于 3 个字符；否则退回 `LIKE` | §2 | 代码块、`fts.py` T1/T2 |
| JSON 字段查询应走生成列 + B-Tree | 需能承受生成列维护成本；深层字段慎用 STORED | §3 | 图 2、`jsonidx.py` J1/J2 |
| STORED 列无法追加到已有表 | 运维期动态优化只能加 VIRTUAL 列或重建表 | §4 | 代码块、`jsonidx.py` J4 |
| 预编译语句缓存会掩盖执行计划变化 | 同一 SQL 文本复用旧计划；需微调文本或重连验证 | §4 | 代码块、`jsonidx.py` J3 |
| 数值字段必须显式 `CAST` | 否则按字符串词典序比较，范围查询失真 | §5 | 表 2 |
| 8 项断言覆盖两类索引的关键行为 | 实验为本地确定性验证，不等同于生产压测 | §6 | 表 3 |

---

## 参考资料

- SQLite 官方文档：FTS5 Extension (<https://www.sqlite.org/fts5.html>)
- SQLite 官方文档：Generated Columns (<https://www.sqlite.org/gencol.html>)
- SQLite 官方文档：JSON1 Functions and Operators (<https://www.sqlite.org/json1.html>)
- 源码证据：`experiments/sqlite-fts/` 与 `experiments/sqlite-json-index/`
