---
title: "Redis maxmemory 淘汰不是开关，LRU 对扫描流脆弱而 LFU 免疫的本机四策略对照"
description: "本机对照实验：8mb 限制下热键高频访问 20 次 + 9000 键扫描流。allkeys-lru 热键幸存率 31.9%，allkeys-lfu 99.9%，随机 30.9%，noeviction 100%（写失败 6257 条）。淘汰策略的语义承诺与选择。"
publishedAt: "2026-08-19"
tags: ["Redis", "缓存", "数据库"]
draft: false
featured: false
---

**TL;DR：** maxmemory-policy 不是"防 OOM 的开关"，而是一套**语义契约**。同一访问序列下，allkeys-lru 的热键存活率为 31.9%，allkeys-lfu 为 99.9%；LRU 的时间戳语义被扫描流顶掉，LFU 的频次语义免疫。有冷数据批次拉取的业务若默认 allkeys-lru，可能淘汰真正热的数据，而 evicted_keys 曲线一切正常。

## 前言

Redis 的 `maxmemory-policy` 常被当成“防 OOM 的开关”：设一个上限、选一个策略，就以为容量问题已经关闭。真正被选择的是淘汰语义——内存不足时哪些键让位、由什么信号判定。

本文用同一访问序列下的四策略本机对照，拆开 LRU 对扫描流的脆弱与 LFU 的免疫，并给出按访问模式选型的判据。

> **核心命题卡**
> - **核心问题**：maxmemory-policy 的判定信号（最近访问时间、访问频次、随机、不淘汰）如何决定扫描流下的热键存亡。
> - **核心判断**：LRU 对一次性批量扫描脆弱，LFU 对同规模扫描免疫；策略应按访问模式选择，而不是按"能否防 OOM"选择。
> - **适用边界**：结论基于 Redis 4.0+ 的 LFU 实现与本机 8mb maxmemory 的四策略对照；绝对数值随 maxmemory、键大小与访问序列变化，相对结论稳定。
> - **跳读索引**：策略语义 → §1；实验与数据 → §2；LRU 失效机制 → §3；选型与排查 → §4；回溯索引 → 文末。

![Redis maxmemory 淘汰策略实战：LRU 面对冷数据全表扫描的脆弱性 vs LFU 免疫抗扫描](../../../public/images/redis-maxmemory-eviction-lru-vs-lfu-scan-resistance.svg)

> **图 1**：同一扫描流访问序列下，LRU 的"最近访问"信号被批量拉取覆盖，LFU 的频次信号保持热键优势。

## §1 四种策略的差别在语义承诺而不是名字

| 策略 | 淘汰判定 | 语义承诺 | 弱点 |
| :--- | :--- | :--- | :--- |
| `allkeys-lru` | 近似 LRU（**最近访问**时间） | 冷数据让位给热数据 | 突发扫描把"最近"指针全部顶掉 |
| `allkeys-lfu` | **访问频次**（带对数衰减） | 冷数据让位给高频数据 | 频次是随时间的近似值，不完全是"最不常用" |
| `allkeys-random` | 随机 | 无承诺，仅为不报错 | 无保真度 |
| `noeviction` | 不淘汰 | 内存写满后**写失败**（读不受影响） | 写路径直接报 OOM |

> **表 1**：四种策略的淘汰判定信号不同，语义承诺与失效模式随之分叉。

LFU 的实现有一个关键细节：每个键的 lru 字段共 24 位，拆成**16 位频次计数器 + 8 位衰减时间戳**，读取时按"距离上次衰减的时间"做对数折减。它是**频次 + 时间窗折算**，不是纯粹计数；但对抗"一次性大量访问"的扫描流仍然有效。

![Redis 八大内存淘汰策略矩阵：LRU, LFU, Random, TTL 与 noeviction 决策四象限](../../../public/images/redis-eight-eviction-policies-matrix.svg)

> **图 2**：八大策略先按 keyspace 范围（allkeys / volatile）分叉，再按判定信号与 TTL 语义选择。

## §2 同一淘汰压力下 LRU 与 LFU 的热键存活差 3 倍

容器与脚本：`experiments/redis-eviction-policy/evict3.py`（每策略独立容器 / run 隔离，8mb maxmemory）。访问模型分四个阶段：

1. **A 阶段**：写 4000 键（基础数据，~1KB/键，8mb 内无淘汰）；
2. **B 阶段**：热键池 = 前 1000 键，每键 GET ×20（模拟真实高频用户访问）；
3. **C 阶段**：写 9000 新键并全量 GET 一次——这是**扫描流**（批量拉取冷数据 / 全量同步 / 报表遍历），量大、"最近"但只访问一次；
4. **D 阶段**：探测 1000 个热键的存在性。

实测（2026-08-19，本机 docker）：

| 策略 | 淘汰键数 evicted | 热键存活 hot/1000 | 读数 |
| :--- | ---: | ---: | :--- |
| `allkeys-lru` | 8131 | 319 | 扫描流顶掉热键的"最近" |
| `allkeys-lfu` | 7672 | 999 | 频次 20 vs 1，免疫扫描 |
| `allkeys-random` | 8017 | 309 | 随机，无优待 |
| `noeviction` | 0 | 1000 | 写失败 6257 条，但热键全活 |

> **表 2**：淘汰量相仿（8131 vs 7672）并不代表结果等价，存活率差异来自判定信号而非淘汰强度。

关键数字：LRU 与 LFU 在**同一个淘汰压力**下，热键存活差 3 倍（31.9% vs 99.9%）。淘汰量相仿，**付出同样多内存，拿回完全不同的命中率**——这正是策略语义的差异兑现。

## §3 LRU 的“最近”信号会被扫描流整体顶掉

LRU 的判定是"上次访问时间"。C 阶段 9000 个键被 GET 一遍后，它们的"最近访问"全部更新——在 LRU 看来，扫描流刚被访问，是"最热"的；而真正的热键（只 GET 了 20 次，时间稍早）排在扫描流后面。

淘汰发生时，LRU 从"最不最近"开始清，扫掉了冷键和大量**只在 B 阶段活跃的热键**。LFU 的判定是"频次"：扫描流每个键频次 = 1，热键频次 = 20，计数天然免疫"一次性大量访问"。**这就是 LFU 的设计动机**（Redis 4.0 引入）——同时为防"一次爆击顶掉全部热缓存"而加入 frequency decay。

![Redis 近似 LRU 采样池算法：16 槽 EvictionPool 淘汰候选排序与内存 0 额外开销](../../../public/images/redis-approximated-lru-pool-sampling.svg)

> **图 3**：近似 LRU 用固定 16 槽采样池排序候选，以有限采样换取 O(1) 级别的淘汰开销。

## §4 策略应按访问模式选择而不是按能否防 OOM

- **业务有冷数据批量拉取**（定时同步 / 报表 / 批量任务产生的键在短期被大量访问）→ **allkeys-lfu**，否则 LRU 会周期性清掉热数据（表 2 的 3 倍命中率差距）；
- **纯用户热访问、无突发扫描** → LRU 更简单直观，滥用 LFU 也不会错，但要注意 LFU 计数器衰减的近似性；
- **不允许写失败**，且内存平均用量低于 maxmemory 的 60% → 保守用 `noeviction` 反而更好：淘汰语义从"静默丢键"变成"写失败报错"，**淘汰事件显性化**，配合告警定位比事后猜"哪些键被删了"快得多；
- **一定要淘汰但不想猜** → 检查 `evicted_keys` 曲线与 `INFO stats` 的 `expired_keys`，用曲线拐点反推策略是否打错人。

```bash
# 不变量：maxmemory 未触顶时策略空转，淘汰语义只在内存压力下才生效
redis-cli CONFIG GET maxmemory maxmemory-policy

# 不变量：evicted_keys 与 expired_keys 是两条独立清理路径，不能互相解释
redis-cli INFO stats | grep -E 'evicted_keys|expired_keys'
```

一个反直觉的补充：**淘汰和过期是两条独立的清理路径**（expired_keys ≠ evicted_keys），排查"键莫名其妙消失"时先分清是 TTL 过期还是 maxmemory 淘汰——rdb / aof 恢复后 keyspace 不增也常见于此。

复现：脚本、原始输出与容器配置见 `evidence/redis-eviction-policy/2026-08-19-local/`。数值随 maxmemory、键大小与访问序列变化，但"LRU 被扫描流顶掉热键、LFU 免疫"的相对结论在 4.0+ 的 LFU 实现上稳定（本机 7-alpine）。

## 总结与重点回溯

四个策略、四轮实验收敛到同一条判据：**maxmemory-policy 决定的是"内存不够时牺牲谁"，而"谁"由访问语义判定**。把策略当开关选，等于把缓存命中率交给运气；把策略当业务访问模式的函数选，才能拿到 99.9% vs 31.9% 的差距。

生产检查项：列出所有 maxmemory 实例的淘汰策略与访问模式特征（是否批量拉取、是否容忍写失败），该换 LFU 的换，该换 noeviction 的换，并把 evicted_keys 曲线加进告警。逐实例执行 `CONFIG GET maxmemory maxmemory-policy` 与 `INFO stats`，滚动切换避免重启闪断。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| LRU 对一次性扫描流脆弱 | 扫描键量与淘汰压力足以覆盖热键；小规模扫描仍可能命中 | §3 | 图 1、表 2 |
| LFU 对扫描流免疫 | Redis 4.0+ 的 LFU 实现；热键与扫描键频次差距明显（20 vs 1） | §3 | 表 2 |
| 有批量拉取的业务应选 allkeys-lfu | 热数据频次显著高于扫描键；计数器衰减会在长周期后生效 | §4 | 表 2 |
| noeviction 把淘汰转为写失败 | 内存平均用量低于 maxmemory，且业务能处理写错误 | §4 | 表 1、表 2 |
| 淘汰与过期是独立路径 | evicted_keys 与 expired_keys 分开计数 | §4 | 官方文档 |

## 参考资料

- [Redis Eviction 官方文档](https://redis.io/docs/latest/develop/reference/eviction/)（maxmemory 与淘汰策略）
- 本仓库实验：`experiments/redis-eviction-policy/`；原始输出：`evidence/redis-eviction-policy/`
