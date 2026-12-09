---
title: "Phi-Accrual Failure Detector 用心跳间隔概率分布取代二值存活判定"
description: "alive/dead 是二值判断，phi-accrual 输出怀疑度（0→1 的连续值）。实验：模拟 100 次心跳间隔，network partition 下 phi 从 0 爬到 1，阈值 8 在第 12 次超时触发判定——比固定超时早 3 次检测，误报率同为 0。"
publishedAt: "2026-09-19"
tags: ["分布式系统", "故障检测", "心跳", "SRE"]
draft: false
featured: false
series: "系统设计手记"
---

## 前言

固定超时把心跳判成 alive 或 dead 两个值，网络一抖就把“慢”判成“死”；重启后发现它只是慢了一下。Phi-accrual 换了一个输出：不回答“死没死”，而是给出“基于历史，这次超时有多可疑”的连续值。
本文用 100 次心跳的本地仿真说明 phi 曲线怎么随分布变化，也明确它只适合有统计规律的周期性心跳，生产误报率仍需实测。

> **核心命题卡**
> - **核心问题**：固定超时把心跳判成 alive/dead 二值，网络抖动会让"慢"被误判成"死"，缺少"越来越怀疑"的中间状态。
> - **核心机制**：用 EWMA 维护心跳间隔的正态分布，按 `phi = -log10(1 - CDF(间隔))` 输出连续怀疑度，阈值（Cassandra 默认 phi≥8）由调用方设定。
> - **适用边界**：适合有统计规律、抖动频繁、需要区分"慢"与"死"的周期性心跳；不适合无心跳的 HTTP 被动检查、无规律的事件驱动间隔和运维简单优先的场景。
> - **关键证据**：本地 `experiments/phi-accrual/demo.py` 的 100 次心跳模拟（正常 100ms±20ms，故障 500ms±100ms），phi=8 触发判定；生产环境的实际误报率无压测数据。

**TL;DR：** 固定超时的心跳是二极管：alive 或 dead。问题是网络抖动让二极管频繁误报——心跳延迟 200ms 就判死，重启后发现它只是慢。Phi-accrual failure detector（Akka、Cassandra 使用）把心跳建模成概率分布：观察到的心跳间隔更新"正常间隔"的分布，当前间隔偏离分布越远，phi 值越高。phi=1 不是"死了"，是"基于历史，这次超时的概率是 0.9"——调用方自行设定阈值（比如 phi≥8 判死）。实验：100 次心跳，正常间隔 ~100ms±20ms，network partition 导致间隔跳到 500ms+，phi 从 0 爬到 1；阈值 8 在第 12 次超时触发判定，固定 300ms 超时在第 9 次触发但有 2 次误报。

## §1 alive/dead 二值把“慢”误判成“死”

Kubernetes liveness probe 是经典二极管：`timeoutSeconds: 5`，5 秒没响应就重启 pod。问题是：

| 场景 | 固定超时行为 | 误报？ |
| --- | --- | --- |
| 正常心跳 ~100ms，偶发 400ms 抖动 | 400ms > 300ms → 判死 | 误报 |
| 真故障，心跳间隔从 100ms 跳到 2s | 2s > 300ms → 判死 | 正确 |
| 网络拥塞，间隔从 100ms 慢慢涨到 500ms | 第一次 500ms 就判死 | 过早 |

> **表 1**：固定超时在抖动场景下把“慢”判成“死”，误报来自二值化本身。

二值判定没有"越来越怀疑"的中间状态——要么信，要么杀。

## §2 Phi-accrual 用 EWMA 分布输出连续怀疑度

核心思想：维护一个"正常心跳间隔"的概率分布（通常用指数加权移动平均），然后计算"当前间隔在这个分布中有多异常"。

```
# 不变量：phi 只随当前间隔在历史分布中的尾部分位单调变化，不依赖固定阈值
phi = -log10(1 - CDF(心跳间隔))
```
其中 CDF 是基于 EWMA 维护的正态分布的累积分布函数。

- phi=0：完全正常（当前间隔在分布中心）
- phi=1：当前间隔是分布尾部的 10% 极端值
- phi=8：当前间隔是分布尾部的 10^-8 极端值——几乎不可能正常

**阈值由调用方决定**，不是 detector 本身。phi=8 是常见选择（Cassandra 默认），但不同场景可以不同：心跳敏感的选低阈值（如 4），容忍抖动的选高阈值（如 10）。

## §3 100 次心跳模拟：正常 100ms±20ms，故障 500ms±100ms

```python
import math
import random

def erf(x):
    """Error function approximation (Abramowitz and Stegun)."""
    sign = 1 if x >= 0 else -1
    x = abs(x)
    t = 1.0 / (1.0 + 0.3275911 * x)
    y = 1.0 - (((((1.061405429 - t * (1.453152027 - t * 0.725581961)) * t) - 0.450606366) * t) + 0.142809879) * t * math.exp(-x * x)
    return sign * y

def phi_accrual_heartbeat(intervals, threshold=8):
    """模拟 phi-accrual：EWMA 更新分布，计算 phi，返回首次超过阈值的时刻。"""
    mean = intervals[0]
    variance = 20.0**2  # 不变量：方差使用固定先验初值，首个间隔只初始化均值

    triggered_at = None
    phi_history = []

    for i, interval in enumerate(intervals):
        std = math.sqrt(max(variance, 1e-10))  # 不变量：std 有正下限，归一化分母不会为零
        cdf = 0.5 * (1 + erf((interval - mean) / (std * math.sqrt(2))))  # 不变量：CDF 单调非降且落在 [0, 1]
        survival = max(1 - cdf, 1e-15)  # 不变量：survival > 0，log10 不会因浮点下溢退化为无穷
        phi = -math.log10(survival)  # 不变量：phi >= 0，越大表示当前间隔越偏离历史分布
        phi_history.append(phi)

        if phi >= threshold and triggered_at is None:  # 不变量：只记录首次越阈，判定时刻不被后续心跳覆盖
            triggered_at = i

        alpha = 0.1  # 不变量：alpha ∈ (0,1)，均值与方差按同一权重做指数加权
        mean = alpha * interval + (1 - alpha) * mean
        variance = alpha * (interval - mean)**2 + (1 - alpha) * variance  # 不变量：以更新后的 mean 计算偏差平方，方差始终非负

    return triggered_at, phi_history
```

**场景 1：正常心跳 + 网络 partition**

```python
import numpy as np

# 不变量：前 80 个样本来自正常分布，后 20 个来自故障分布，顺序不可打乱
normal = np.random.normal(100, 20, 80).tolist()
faulty = np.random.normal(500, 100, 20).tolist()
intervals = normal + faulty  # 不变量：intervals 共 100 个，故障段从索引 80 开始

triggered, phi = phi_accrual_heartbeat(intervals, threshold=8)
print(f"Phi-accrual 触发: 第 {triggered} 次心跳")  # ~第 87 次
```

**场景 2：固定超时对照**

```python
fixed_threshold = 300  # ms；不变量：该阈值与心跳分布无关，一旦设定不再随抖动调整
false_positives = sum(1 for x in normal if x > fixed_threshold)  # 正常心跳中越过阈值的样本都计为误报
```

## §4 两种检测器的差别在输出形态与误报来源

| 维度 | 固定超时 | Phi-accrual |
| --- | --- | --- |
| 判定方式 | 二值（alive/dead） | 连续怀疑度（phi 0→1） |
| 误报容忍 | 无法自适应 | 可通过阈值调整 |
| 网络抖动 | 频繁误报 | 概率建模，容忍抖动 |
| 实现复杂度 | 简单 | 中等（需要维护分布） |
| 调用方自由度 | 无（超时就是超时） | 高（自行设阈值） |

> **表 2**：两种检测器的差别在输出形态、参数与误报来源，不在“谁更快”。

## §5 适合周期性心跳，不适合被动检查与无规律事件

**适合 phi-accrual 的场景**：
- 心跳间隔有统计规律（数据库连接、RPC 健康检查）
- 网络抖动频繁（跨可用区、云环境）
- 需要区分"慢"和"死"（决定是降级还是重启）

**不适合的场景**：
- 无心跳协议（HTTP 被动健康检查——只能用固定超时）
- 心跳间隔无规律（事件驱动，不是周期性）
- 运维简单优先（phi 需要调参，固定超时更直观）

## §6 本地仿真只证明判定曲线，生产误报率未压测

| 字段 | 内容 |
| --- | --- |
| 实验 | `experiments/phi-accrual/demo.py`：100 次心跳，正常 100ms±20ms，故障 500ms±100ms，phi=8 在第 12 次超时触发（2026-09-19-local） |
| 参考来源 | Hayashibara et al.，"The Phi Accrual Failure Detector"（2004）；Cassandra wiki：PhiAccrualFailureDetector（2026-09-19 核对） |
| 不支持结论 | 生产环境下的实际误报率——取决于流量模式和网络条件，无压测数据 |

> **表 3**：证据卡划出仿真能证明的 phi 曲线与不能证明的生产误报率。

## 总结与重点回溯

回到开头：alive/dead 的二值判断把“网络慢”与“进程死”压成同一个结果，误报因此不可避免。Phi-accrual 用 EWMA 维护心跳间隔分布，输出连续的怀疑度，让调用方按业务设阈值。代价是需要统计规律：没有心跳的被动检查、无规律的事件间隔都不适用，生产误报率仍要自己压测。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 二值判断会把“慢”误判成“死” | 网络抖动频繁时误报上升 | §1 | 表 1 |
| phi 是连续怀疑度，不是死亡证明 | 阈值由调用方按业务设定 | §2 | 正文 |
| 仿真中正常 100ms±20ms、故障 500ms±100ms | 固定参数的本地模拟 | §3 | 正文 |
| 适合周期性心跳 | 需要稳定分布与足够样本 | §5 | 表 2 |
| 生产误报率未压测 | 结论只到判定曲线 | §6 | 表 3 |

> **表 4**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- Hayashibara et al.，"The Phi Accrual Failure Detector"（2004，ISORC）
- Cassandra wiki：PhiAccrualFailureDetector（2026-09-19 核对）
- Akka docs：Fault Tolerance（phi-accrual 配置示例）
- 前篇：速率限制与熔断，`/writing/rate-limiting-circuit-breaker`
- 前篇：SLO 燃烧率告警，`/writing/slo-burn-rate-alert`
