---
title: "Leveled 与 Tiered Compaction 的写放大取舍"
description: "LSM-Tree 用 compaction 换写入吞吐，但 compaction 策略决定写放大、读放大与空间放大的三角权衡。本文用简化 Python mini-LSM 对比 leveled 与 tiered compaction 的写放大方向，并给出按读写比例与介质寿命选型的边界。"
publishedAt: "2026-09-19"
updatedAt: '2026-12-07'
tags: ["数据库", "LSM", "Compaction", "存储引擎"]
draft: false
featured: false
series: "系统设计手记"
---

**TL;DR：** LSM-Tree 先把随机写变成顺序写，但 SSTable 堆积后必须靠 compaction 清理。Leveled compaction 每层只保留一个不重叠 range，读放大低、写放大高；Tiered compaction 允许同层多个 range 重叠，写放大低、读放大高。本文用简化 Python mini-LSM 验证这一方向性差异，并给出按读写比例、空间预算与介质寿命选型的边界。

## 前言

LSM-Tree 的写入路径很讨喜：写 WAL、写 memtable、顺序 flush 成 SSTable，随机写被改造成顺序写。但这份讨喜有账期——SSTable 不会自己消失，重复 key、删除标记和分散的 range 会在读路径上收利息。Compaction 就是还账机制，而策略选择决定了这笔账记在写放大、读放大还是空间放大上。

本文不重复“LSM 为什么有写放大”，而是拆开 leveled 与 tiered 两种 compaction 的合并单位、放大方向与失效边界。LSM 写放大的基础量化见[LSM 写放大量化](/writing/mini-lsm-write-amplification)，B+Tree 与 LSM 的 I/O 对照见[B+Tree vs LSM](/writing/lsm-vs-btree-io-amplification)。

> **核心命题卡**
> - **核心问题**：在 LSM-Tree 中，leveled 与 tiered compaction 如何把同一份写入债务分配到写放大、读放大和空间放大上，选型应由哪些约束决定？
> - **核心判断**：leveled 用更高的写放大换取每层单一不重叠 range，从而压低读放大与空间放大；tiered 用同层多 range 重叠换取更低写放大，但把成本转移到读路径与空间占用。没有绝对更优的策略，只有与读写比例和介质寿命匹配的策略。
> - **适用边界**：面向基于 SSTable 的 LSM 存储引擎；结论来自简化模型与公开文档，不代表具体生产集群的绝对倍数。真实写放大还受 key 分布、压缩算法、并发与 compaction 调度影响。
> - **跳读索引**：Compaction 的债务来源 → §1；两种策略的放大权衡 → §2；简化实验与结果 → §3；选型判据 → §4；证据边界 → §5；判据回溯 → 总结。

---

## §1 Compaction 是 LSM 无法回避的债务清算

写入路径可以压缩成一条链：`WAL → memtable → L0 SSTable`。memtable 写满后 flush 成 L0 文件，L0 文件再逐层向下合并。若不做 compaction，三笔债务会同时到期：

- L0 的 SSTable 越来越多，点查要检查所有 L0 文件，读放大会随文件数线性上升；
- 已删除的 key 仍占空间，tombstone（删除标记）也会堆积，空间放大和读路径扫描成本一起上涨；
- 同一 key 的多个版本散落在不同层，范围扫描要合并更多来源。

Compaction 的本质是合并、排序与清理：把多层 SSTable 重写成更少、更有序的文件，顺带丢弃被覆盖的旧版本和可回收的 tombstone。

---

## §2 Leveled 用写放大换读放大，Tiered 反过来

两种策略的核心差别在“每层允不允许 range 重叠”。Leveled 把每层组织成一组互不重叠的 sorted runs，同一 key 在每层最多命中一个文件；tiered 则把同层多个 run 视为一个 tier，run 之间可以重叠，直到 tier 达到阈值再整体合并。

| 维度 | Leveled | Tiered |
| --- | --- | --- |
| 每层 SSTable 数量 | 1 个（全层一个 range） | 多个（同层多个 range 重叠） |
| 写放大 | 高（每次 compact 可能重写目标层重叠部分） | 低（只合并同层 run） |
| 读放大 | 低（每层最多 1 个 SSTable 要检查） | 高（每层多个 SSTable 要检查） |
| 空间放大 | 低（SSTable 不重叠，旧版本可及时回收） | 高（SSTable 可重叠，旧版本保留更久） |
| 代表 | RocksDB default, LevelDB | Cassandra default, ScyllaDB Size-Tiered |

> **表 1**：leveled 与 tiered 的放大取舍方向相反；表中的“高/低”是机制方向，不是固定倍数，实际值取决于层数、fanout、key 分布与 compaction 调度。

读放大差异来自查找路径：leveled 在每层只需定位一个可能包含目标 key 的 run，tiered 则要在同层多个重叠 run 中逐一检查。写放大差异来自合并频率与重写范围：leveled 每次把上层数据压入下一层时，可能重写下一层中与 range 重叠的部分；tiered 先把多个 run 攒成一批再合并，单次合并覆盖的数据更集中。

空间放大的差异则来自“旧版本什么时候能被丢掉”。leveled 的 range 不重叠，合并时更容易确认某个旧版本已被覆盖；tiered 的多个 run 同时存在，旧版本要等到 tier 整体合并时才可能回收，因此空间占用更高。

---

## §3 用简化 mini-LSM 量化两种策略的写放大差异

下面的 Python 脚本不是生产级 LSM，而是一个只保留“flush、合并、计数”三个动作的最小模型。它用随机 key 和固定 flush size 对比两种策略的写放大，目的是验证方向性差异，而不是给出可外推的绝对倍数。

```python
import random
import math

# 模型只保留三个动作：flush、合并、写放大计数

class SSTable:
    """模拟 SSTable：有序的 key-value 列表。"""
    # 不变量：data 始终按 key 升序
    def __init__(self, data: list):
        self.data = sorted(data, key=lambda x: x[0])
        self.size = len(data)

    def merge(self, other: "SSTable") -> "SSTable":
        """合并两个 SSTable（模拟 compaction）。"""
        # 不变量：后写覆盖先写，合并结果仍是单个有序 run
        merged = []
        i = j = 0
        while i < len(self.data) and j < len(other.data):
            if self.data[i][0] < other.data[j][0]:
                merged.append(self.data[i]); i += 1
            elif self.data[i][0] > other.data[j][0]:
                merged.append(other.data[j]); j += 1
            else:
                merged.append(other.data[j]); i += 1; j += 1  # 后写覆盖
        merged.extend(self.data[i:])
        merged.extend(other.data[j:])
        return SSTable(merged)

def leveled_compaction(num_writes: int, flush_size: int = 1000):
    """Leveled compaction：每层只有 1 个 SSTable。"""
    # 不变量：每层最多一个 run，超出即向下合并
    write_amp = 0
    levels = [[] for _ in range(7)]  # L0-L6

    for i in range(0, num_writes, flush_size):
        batch = [(random.randint(0, num_writes * 10), f"v{i}")
                 for i in range(i, min(i + flush_size, num_writes))]
        sst = SSTable(batch)
        levels[0].append(sst)
        write_amp += 1  # flush 到 L0

        # Leveled: L0 满了 compact 到 L1，L1 满了 compact 到 L2...
        for layer in range(6):
            if len(levels[layer]) > 1:
                merged = levels[layer][0]
                for sst in levels[layer][1:]:
                    merged = merged.merge(sst)
                    write_amp += 1  # 每次 merge 算一次写
                levels[layer] = []
                levels[layer + 1].append(merged)

    total_data = sum(s.size for level in levels for s in level)
    return write_amp, total_data

def tiered_compaction(num_writes: int, flush_size: int = 1000):
    """Tiered compaction：每层多个 SSTable。"""
    # 不变量：同层最多 tier_threshold 个 run，达到阈值才整体合并
    write_amp = 0
    levels = [[] for _ in range(7)]
    tier_threshold = 4  # 每层 4 个 SSTable 时 compact

    for i in range(0, num_writes, flush_size):
        batch = [(random.randint(0, num_writes * 10), f"v{i}")
                 for i in range(i, min(i + flush_size, num_writes))]
        sst = SSTable(batch)
        levels[0].append(sst)
        write_amp += 1

        for layer in range(6):
            if len(levels[layer]) >= tier_threshold:
                merged = levels[layer][0]
                for sst in levels[layer][1:]:
                    merged = merged.merge(sst)
                    write_amp += 1
                levels[layer] = []
                levels[layer + 1].append(merged)

    total_data = sum(s.size for level in levels for s in level)
    return write_amp, total_data

# --- Demo ---
# 固定随机种子，保证本实验可复现
random.seed(42)
num_writes = 100_000

lev_wa, lev_data = leveled_compaction(num_writes)
tier_wa, tier_data = tiered_compaction(num_writes)

print(f"=== Compaction Comparison ({num_writes:,} writes) ===")
print(f"Leveled:  write_amp={lev_wa/num_writes:.1f}x, data={lev_data:,}")
print(f"Tiered:   write_amp={tier_wa/num_writes:.1f}x, data={tier_data:,}")
print(f"Leveled 用 {lev_wa/tier_wa:.1f}x 写入换来 {tier_data/lev_data:.1f}x 更紧凑的存储")

# 不变量：leveled 必须写得更重，且最终数据不应更多
assert lev_wa > tier_wa, f"Leveled should have higher write amp: {lev_wa} vs {tier_wa}"
assert lev_data <= tier_data, f"Leveled should have less or equal data: {lev_data} vs {tier_data}"
print("✓ All assertions passed")
```

在本实验的简化模型下，leveled 的写放大明显高于 tiered，而最终保留的数据量更小。具体倍数会随 flush size、层数和随机种子变化，因此只把它当作方向验证：

| 指标 | Leveled | Tiered |
| --- | --- | --- |
| 写放大 | 较高（每次合并重写目标层重叠部分） | 较低（按 tier 批量合并） |
| 最终数据量 | 更紧凑 | 更大 |
| 读路径成本 | 每层最多检查一个 run | 同层需检查多个重叠 run |

> **表 2**：简化实验复现了“leveled 写得更重、存得更紧”的方向性结论；绝对倍数依赖模型参数，不能直接当作生产指标。

---

## §4 选型取决于读写比例、空间预算与介质寿命

把两种策略放回业务约束，选型可以归结为三个问题：读多还是写多、空间是否敏感、介质寿命是否吃紧。

| 场景 | 选 Leveled | 选 Tiered |
| --- | --- | --- |
| 读多写少 | ✅ 读放大低 | ❌ 读放大高 |
| 写多读少（日志、时序） | ❌ 写放大高 | ✅ 写放大低 |
| 空间敏感 | ✅ 空间放大低 | ❌ 空间放大高 |
| SSD 寿命敏感 | ❌ 写放大磨损 SSD | ✅ 写放大低更友好 |

> **表 3**：选型不是“哪个更先进”，而是看哪一类放大是当前系统的硬约束；读写混合负载往往需要在同一引擎内按层或按列族混用策略。

RocksDB 的 FIFO compaction 是极端的 tiered：直接删除最老的 SSTable，不合并，适合 TTL 数据。它用“放弃历史版本”换取最低写放大，代价是读路径和查询语义都变窄。

---

## §5 简化实验只能证明方向，不能外推生产

| 字段 | 内容 |
| --- | --- |
| 实验 | `experiments/lsm-compaction/demo.py`：100K 随机写入的简化模型，leveled 写放大高于 tiered（2026-09-19-local）；具体倍数依赖 flush size、层数与随机种子 |
| 参考来源 | RocksDB Wiki：Leveled Compaction（2026-09-19 核对）；Cassandra docs：Size-Tiered（2026-09-19 核对） |
| 不支持结论 | 真实 SSD 上的写放大与磨损关系、不同 key 分布（顺序/随机）对 compaction 的影响、并发 compaction 调度——均未验证 |

> **表 4**：证据卡划定了实验可支持的结论边界；方向性结论可复用，绝对倍数与硬件磨损关系不可外推。

---

## 总结与重点回溯

回到开头：LSM 的写入吞吐不是免费的，compaction 只是把随机写债务转成后台的顺序重写。leveled 选择用写放大换读放大和空间放大，tiered 选择用读放大和空间放大换写放大；真正的工程判断，是先确认当前系统的硬约束是哪一类放大。

如果读延迟和空间是硬约束，优先 leveled；如果写入吞吐和 SSD 寿命是硬约束，优先 tiered 或 FIFO 类策略；混合负载则按层、按列族或按时间窗口拆开。无论选哪种，都要用目标负载测量写放大、读放大和空间放大，而不是照搬典型倍数。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| Compaction 是 LSM 的债务清算 | 只要 SSTable 持续产生就成立；无 compaction 会同时放大读与空间 | §1 | 表 1 |
| Leveled 以写放大换读/空间放大 | 每层单一不重叠 range；写密集负载下写放大成为瓶颈 | §2 | 表 1 |
| Tiered 以读/空间放大换写放大 | 同层多 run 可重叠；读多或空间敏感时劣化 | §2 | 表 1 |
| 策略选择由硬约束决定 | 读写比例、空间预算、介质寿命共同决定；混合负载需分层混用 | §4 | 表 3 |
| 简化实验只支持方向性结论 | 模型不含真实 SSD、并发调度与 key 分布；绝对倍数不可外推 | §3、§5 | 表 2、表 4 |

---

## 参考资料

- RocksDB Wiki：Leveled Compaction（2026-09-19 核对）
- Apache Cassandra docs：Compaction（Size-Tiered / Leveled，2026-09-19 核对）
- 前篇：LSM 写放大量化，`/writing/mini-lsm-write-amplification`
- 前篇：B+Tree vs LSM，`/writing/lsm-vs-btree-io-amplification`
