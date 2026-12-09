---
title: "Cell-Based Architecture 把故障隔离下沉到基础设施层"
description: "把用户分进独立 cell，一个 cell 崩了不影响其余 cell。实验：10000 用户分 10 cell，单 cell 故障的爆炸半径从 100%（无隔离）降到 10%（cell 隔离），这是 bulkhead pattern 在基础设施层的演进。"
publishedAt: "2026-09-19"
tags: ["分布式系统", "故障隔离", "Bulkhead", "架构"]
draft: false
featured: false
series: "系统设计手记"
---

## 前言

Bulkhead 常被当作隔离的终点：线程池、连接池、依赖都分开了，似乎故障就不会扩散。但它隔离的是调用资源，不是用户故障域——所有用户仍然共享同一批计算与存储。Cell 把隔离对象换成用户分组，才把爆炸半径从 100% 压到 1/N。
本文用一次 10000 用户的确定性仿真说明这个上界，也把代价和失效边界摆出来：只隔离计算层不算 Cell，存储未分片时故障域仍然共享。

> **核心命题卡**
> - **核心问题**：Bulkhead 只隔离线程池或服务依赖，故障域仍可能被所有用户共享；如何按用户切分爆炸半径，让单点故障不扩散到全局？
> - **核心机制**：按 user_id hash 把用户分进 N 个相互独立的 cell，每个 cell 拥有独立的计算实例、存储分片与流量控制，单 cell 故障只影响约 1/N 的用户。
> - **适用边界**：用户规模足够大、存在 user_id/tenant_id 天然分界，且能接受跨 cell scatter-gather 与最终一致性；小用户量或强全局一致性场景不适用。
> - **关键证据**：原文实验以 10000 用户分 10 个 cell，单 cell 故障的爆炸半径从 100%（无隔离）降到 10%（cell 隔离）；AWS Route 53、Stripe、Figma 有生产实践佐证。

**TL;DR：** Bulkhead 把线程池/连接池隔开，防一个慢调用拖垮全部；Cell 把**用户**隔开——一个 cell 里的故障（过载、死锁、依赖雪崩）不扩散到其余 cell。AWS Route 53、Stripe、Figma 都用这个模式。实验：10000 用户分 10 cell，单 cell 故障的爆炸半径从 100%（无隔离）降到 10%（cell 隔离），这是 [rate-limiting-circuit-breaker](/writing/rate-limiting-circuit-breaker) 和 [resilience-window-retry](/writing/resilience-window-retry) 的"治未病"版本——在故障发生之前就把 blast radius 切小。

## §1 Bulkhead 隔离的是调用资源，Cell 隔离的是用户故障域

| 层级 | 隔离对象 | 防御目标 | 例子 |
| --- | --- | --- | --- |
| Bulkhead（线程池） | 线程/连接 | 一个慢调用拖垮线程池 | Hystrix thread pool |
| Bulkhead（服务级） | 服务依赖 | 支付挂了不拖搜索 | 服务级熔断 |
| **Cell（用户级）** | **用户分组** | **一个 cell 过载不影响其他 cell** | Route 53 / Stripe / Figma |

> **表 1**：隔离层级越高，隔离对象越靠近用户，但代价也越靠向全局聚合。

Bulkhead 解决"一个坏苹果污染一筐"；Cell 解决"同一个苹果的坏汁不扩散到别筐"。

## §2 按 user_id 稳定映射到 cell，爆炸半径由 1/N 封顶

把用户按 hash（user_id % N）分进 N 个 cell。每个 cell 是独立的：
- 独立的计算资源（服务实例）
- 独立的存储分片（数据库分片）
- 独立的流量控制（速率限制/熔断）

单 cell 故障的爆炸半径 = `1/N`。

```
# 不变量：同一 user_id 永远映射到同一 cell，故障域与用户绑定
用户 A → hash(A) % 10 = 3 → cell-3
用户 B → hash(B) % 10 = 3 → cell-3  （同 cell，共享命运）
用户 C → hash(C) % 10 = 7 → cell-7  （不同 cell，互不影响）
# 不变量：不同 cell 不共享计算、存储分片与限流资源
```

## §3 10000 用户分 10 cell 只把爆炸半径从 100% 降到 10%，不是降到 0

```python
import random

def simulate(isolated: bool, total_users=10000, num_cells=10, failure_cells=1):
    """模拟单 cell 故障：有/无 cell 隔离的爆炸半径。"""
    if not isolated:
        # 不变量：无隔离时所有用户共享同一故障域，爆炸半径恒为 100%
        affected = total_users
    else:
        # 不变量：爆炸半径上界 = failure_cells / num_cells，与故障 cell 内的真实负载无关
        affected = (total_users // num_cells) * failure_cells
    return affected

no_isolation = simulate(isolated=False)      # 10000
with_isolation = simulate(isolated=True)     # 1000
print(f"无隔离爆炸半径: {no_isolation/10000:.0%}")  # 100%
print(f"cell 隔离爆炸半径: {with_isolation/10000:.0%}")  # 10%
```

单 cell 故障：爆炸半径从 100% 降到 10%。如果 N=20，降到 5%。

## §4 Cell 的隔离收益由跨 cell 查询、热 cell 与迁移成本买单

| 代价 | 描述 |
| --- | --- |
| 跨 cell 查询变复杂 | 用户 A 在 cell-3，用户 B 在 cell-7——全局聚合要 scatter-gather |
| 热 cell 问题 | 高价值用户可能集中少数 cell，不均匀 |
| Cell 间数据不一致 | 最终一致性窗口（各 cell 独立 commit，全局同步有延迟） |
| 用户迁移复杂 | 调整 hash 分配 = 重新分配用户，要滚动迁移 |

> **表 2**：四项代价都发生在跨 cell 边界上；不做全局聚合就没有这部分成本。

## §5 只隔离计算层不算 Cell，存储未分片时故障域仍共享

**适合 Cell 的场景**：
- 用户规模大（10K+），单 cell 故障影响面可控
- 有按用户维度的天然分界（user_id、tenant_id）
- 愿意承受跨 cell 查询的复杂度

**不适合的场景**：
- 用户量小（5 个用户分 10 个 cell？）
- 强全局一致性要求（跨用户事务不能容忍延迟同步）
- 依赖单一存储分片（Cell 要求存储层也隔离，否则只隔离了计算层）

## §6 本地仿真只证明半径公式，跨 cell 延迟仍无实测

| 字段 | 内容 |
| --- | --- |
| 实验 | `experiments/cell-isolation/demo.py`：10000 用户，10 cell，单 cell 故障爆炸半径 10%（2026-09-19-local） |
| 参考来源 | AWS Blog：Cell-based architecture（2023-04-18）；Stripe Engineering Blog：Stripe Cells（2023-11-15）；Figma Engineering Blog：How Figma scaled Redis（2024-06-19） |
| 不支持结论 | Cell 间数据同步延迟的量化、跨 cell 查询的性能开销——无真实集群，未验证 |

> **表 3**：证据卡划出仿真能证明的半径公式与不能证明的跨 cell 开销。

## 总结与重点回溯

回到开头：Bulkhead 和 Cell 不是替代关系，而是两个不同粒度的故障域。Bulkhead 保护调用资源，Cell 保护用户；后者把爆炸半径封顶在 1/N，但要求存储、限流一起分片，并把跨 cell 查询与最终一致性作为明码代价。仿真只能证明半径公式，跨 cell 延迟仍需真实集群验证。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 爆炸半径上界由 1/N 决定 | 用户能稳定映射到 cell，且故障被限制在单 cell | §2 / §3 | 表 1、仿真 |
| 只隔离计算层不等于 Cell | 存储与限流未分片时故障域仍共享 | §5 | 正文 |
| 跨 cell 查询必须 scatter-gather | 全局聚合场景越多，隔离收益越薄 | §4 | 表 2 |
| 热 cell 会破坏均匀假设 | user_id 分布偏斜或高价值用户集中时失效 | §4 | 表 2 |
| 本地仿真只证明半径公式 | 未覆盖跨 cell 延迟与真实故障传播 | §6 | 表 3 |

> **表 4**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- AWS Blog：Building and operating a pretty big storage system called S3（Cell-based architecture 概念，2023-04-18）
- Stripe Engineering Blog：Stripe Cells（2023-11-15，生产级 cell 隔离实践）
- Figma Engineering Blog：How Figma scaled Redis to millions of users（2024-06-19，hash 分片隔离）
- 前篇：速率限制与熔断，`/writing/rate-limiting-circuit-breaker`
- 前篇：重试放大效应，`/writing/resilience-window-retry`；金丝雀与蓝绿（cell 级 rollout），`/writing/deployment-canary-blue-green`
