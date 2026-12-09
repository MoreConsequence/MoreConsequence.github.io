---
title: "RUM 猜想下的存储引擎权衡与 RocksDB、Pebble、WiredTiger 工程解法"
description: "企业级分布式存储内核与 NVMe 硬件调优第 1 篇：深入现代存储引擎底层的物理第一性原理。从哈佛大学 Athanassoulis 2016 年提出的 RUM 猜想出发，系统推导读放大（Read Overhead）、写放大（Write Amplification）与空间放大（Space Amplification）的三难不可能三角；深度对比 B+Tree（WiredTiger）与 LSM-Tree（RocksDB/Pebble）在闪存物理介质下的力学权衡；拆解 Leveled 与 Size-Tiered 压实拓扑的吞吐与空间边界，并剖析布隆过滤器（Bloom Filter）假阳性率的数学位分配推导与 Range Tombstone 墓碑塌陷治理。"
publishedAt: "2026-10-18"
updatedAt: '2026-12-07'
tags: ["存储系统", "RocksDB", "LSM-Tree", "RUM猜想", "分布式系统", "系统设计"]
series: "企业级分布式存储内核与 NVMe 硬件调优"
category: "存储系统与硬件加速"
draft: false
featured: true
---

# RUM 猜想下的存储引擎权衡与 RocksDB、Pebble、WiredTiger 工程解法

**TL;DR：** 存储引擎的取舍不是风格问题，而是被一条数学边界约束的物理问题。2016 年 Athanassoulis 等人在 EDBT 提出的 RUM 猜想指出：读开销、写放大与空间放大无法同时逼近最优，压低任意两项都要以第三项为代价。

B+Tree 用页级原地更新把点查读放大压到接近下限，却在闪存上按页刷盘，随机小写会把写放大推到数十倍量级。LSM-Tree 用追加写与后台压实换取顺序写吞吐，代价是读放大、空间放大与布隆过滤器的常驻内存。本文沿这条边界拆解 WiredTiger、RocksDB 与 Pebble 的工程解法。

---

## 前言

现代应用同时要求高并发随机写、毫秒级点查与可预测的范围扫描，还要控制昂贵的 NVMe 容量。三个目标并不独立：任何一项被压到极限，另外两项就会以放大或延迟的形式反弹。

本文不从 API 或参数清单出发，而是先建立 RUM 的约束模型，再对照 B+Tree 与 LSM-Tree 两条实现路线，最后落到压实拓扑、布隆过滤器与范围墓碑三个具体机制。

> **核心命题卡**
> - **核心问题**：在闪存介质上，存储引擎如何在读、写、空间三类放大之间做出可解释的取舍，并把取舍落到压实、索引与删除语义？
> - **核心判断**：RUM 的乘积下界决定了没有全能引擎；B+Tree 把成本前移到页级刷盘，LSM-Tree 把成本后移到压实与查询侧过滤。
> - **适用边界**：面向块设备或本地 SSD 上的通用 KV/文档存储；纯内存索引、只追加日志等极端形态不在讨论范围。
> - **跳读索引**：RUM 约束 → §1；两条实现路线 → §2；压实拓扑 → §3；布隆过滤器 → §4；范围墓碑 → §5；成本量化 → §6；回溯表 → 文末。

---

## §1 RUM 猜想为何是不可回避的物理铁底

RUM 猜想讨论的是访问方法的下界，而不是某个引擎的调参空间。它把读、写、空间三类成本放在同一个约束面上，先解释为什么不存在全能引擎，再谈具体实现。

```mermaid
flowchart LR
    subgraph RUMConjecture["RUM 猜想不可能三角 (物理空间与 I/O 守恒)"]
        R["R: 读优化 (Read Overhead)<br/>点查/扫描所需读取的额外字节"]
        W["W: 写优化 (Write Amplification)<br/>物理写入字节数 / 逻辑写入字节数"]
        S["S: 空间优化 (Space Amplification)<br/>物理占用磁盘大小 / 实际有效数据大小"]

        R <-->|权衡 A: B+Tree 原地更新| W
        W <-->|权衡 B: LSM-Tree 追加写| S
        S <-->|权衡 C: 激进压缩与哈希索引| R
    end
```

> **图 1**：RUM 不可能三角把读、写、空间三类放大放在同一约束面上；箭头表示优化一项时另外两项承受的压力方向，具体常数随实现而变。

RUM 猜想把这种直觉写成可检验的边界。它讨论的不是某个引擎的参数，而是任意外部存储访问方法在确定性访问模式下的下界。

### 1.1 三个放大指标如何把物理成本折算成可比较的比率

在存储引擎中，衡量物理效率的核心指标定义如下：

1. **写放大（Write Amplification, WA）**：
   $$\text{WA} = \frac{\text{写入底层物理介质（SSD/NAND）的总字节数}}{\text{应用程序发起的逻辑写入总字节数}}$$
   如果应用写入 1KB，但因页写入、WAL 与后台压实向介质写入 30KB，则 $\text{WA} = 30$。高 WA 直接消耗闪存写入带宽与 P/E 寿命。

2. **读放大（Read Amplification, RA）**：
   $$\text{RA} = \frac{\text{从底层物理介质读取的总字节数}}{\text{返回给应用程序的有效数据字节数}}$$
   当读取一个 100 字节的 Key 时，如果未命中缓存而必须读取完整的 4KB 页面，并跨多个文件版本检索，$\text{RA}$ 会升高一个数量级。

3. **空间放大（Space Amplification, SA）**：
   $$\text{SA} = \frac{\text{磁盘文件实际占用的物理存储空间}}{\text{最新未被删除有效数据的纯逻辑大小}}$$
   如果有效数据为 100GB，但因旧版本、尚未回收的被覆写数据与碎片实际占用 220GB，则 $\text{SA} = 2.2$。

### 1.2 RUM 乘积下界为何意味着三者不能同时逼近 1

Athanassoulis 等人在论文 *Designing Access Methods: The RUM Conjecture* 中证明：对于任意确定性的外部存储访问方法，三个维度的优化存在硬性边界：

$$\mathcal{R} \times \mathcal{W} \times \mathcal{S} \ge \mathcal{C}$$

其中 $\mathcal{C}$ 是由访问方法决定的常数，并非所有实现共享同一个数值。它的工程含义是：三个因子不可能同时压到 1。

- **若强制 $\mathcal{W} \to 1$（写优化）**：数据必须以追加方式盲写落盘，不做原地合并；历史副本因此分散在介质各处，$\mathcal{R}$ 与 $\mathcal{S}$ 会上升。
- **若强制 $\mathcal{R} \to 1$（读优化）**：数据必须严格有序连续存放，一次 I/O 即可定位目标；每次更新都要找到确切位置并重排相邻数据，$\mathcal{W}$ 会上升。
- **若强制 $\mathcal{S} \to 1$（空间优化）**：必须实时消除冗余版本与空洞碎片；每次更新或删除都要立即重写数据块并压缩，$\mathcal{W}$ 再次上升。

---

## §2 B+Tree 与 LSM-Tree 为何在闪存上走向两条代价曲线

为了观察 RUM 在真实系统中的具象化分歧，我们对照以 **WiredTiger（B+Tree 原地更新）** 与 **RocksDB（LSM-Tree 追加写）** 为代表的两大架构。

```mermaid
flowchart LR
    subgraph BTreeArchetype["B+Tree 架构 (WiredTiger / InnoDB) - 倾斜读优化"]
        B1["应用随机写入 100 字节"] --> B2["内存脏页标记"]
        B2 --> B3["Checkpoint 刷盘: 写入整页 4KB / 16KB (写放大 40x ~ 160x!)"]
        B4["应用发起点查"] --> B5["通过根节点到叶子节点二分直接命中单一页 (读放大 1x ~ 3x)"]
    end

    subgraph LSMTreeArchetype["LSM-Tree 架构 (RocksDB / Pebble) - 倾斜写优化"]
        L1["应用随机写入 100 字节"] --> L2["顺序写入 WAL (1x) + MemTable 内存追加"]
        L2 --> L3["后台批量 Flush 顺序写 SSTable (无随机寻道)"]
        L4["后台触发分层 Compaction 归并重写 (写放大 10x ~ 30x)"]
        L5["应用发起点查"] --> L6["穿透 MemTable -> L0 -> L1...Ln 多层检索 (依赖布隆过滤器阻断读放大)"]
    end
```

> **图 2**：B+Tree 把写成本集中在页级刷盘，LSM-Tree 把写成本推迟到后台压实；图中的放大倍数是公开资料中常见的量级示意，具体随页大小、记录大小与负载而变。

### 2.1 B+Tree 用页级原地更新换取稳定点查

- **读优势（Low $\mathcal{R}$）**：B+Tree 的叶子节点保存全局有序的记录。树高为 3~4 时，一次点查最多经过 3 次页面检索，且非叶子页通常常驻内存，物理点查的 $\text{RA}$ 接近理论下限。
- **写惩罚（High $\mathcal{W}$）**：闪存以页（通常 4KB/16KB）为最小读写单位。无论只修改了 8 字节的自增 ID 还是 20 字节的状态字段，Checkpoint 刷盘时都要把整个脏页完整写入。

$$\text{WA}_{\text{B-Tree}} \approx \frac{\text{Page Size}}{\text{Average Update Size}}$$

以 4KB 页与 100B 更新为例，比值约为 41；真实值取决于页大小、更新分布与缓存命中率。页面分裂还会留下未填满空间，工程上常按约三分之二填充率估算，实际随分裂策略与键分布而变。

### 2.2 LSM-Tree 用追加写与后台压实延后写成本

1996 年，Patrick O'Neil 提出 Log-Structured Merge-Tree（LSM-Tree）。其核心假设是：顺序 I/O 的吞吐显著高于随机 I/O。

- **写优势（Low $\mathcal{W}$ 在写入瞬时）**：写入只追加到内存中的 MemTable（跳表 SkipList）与磁盘上的 WAL。由于避免了磁盘页面的随机覆写，写入延迟较低，吸纳突发流量的能力较强。
- **后台代价（Deferred Tax）**：数据先写入 L0 层，再逐步向下 Compaction。随着层级加深，同一个 Key 会在后台被多次读取并重写落盘。

在 RocksDB 经典的 Leveled Compaction 中，公开资料里的全局 $\text{WA}$ 常落在十几到数十的量级，具体取决于层数、层级放大因子与负载，并非真正的“零写放大”。

---

## §3 Compaction 拓扑如何在读放大与空间放大之间移动坐标

在 LSM-Tree 内部，压实算法决定了整个引擎在 RUM 三角上的坐标。工业界主要演化出 Size-Tiered 与 Leveled 两大流派。

| 压实拓扑模型 | 代表引擎/配置 | 核心压实逻辑 | 写放大 (WA) | 空间放大 (SA) | 点查读放大 (RA) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Size-Tiered (STCS)** | Cassandra, RocksDB Universal | 每一层包含大小相近的若干个 SSTable，等文件攒满后再做整体合并 | **低 (4 ~ 8x)** | **高 (2.0 ~ 2.5x)**<br/>需保留较多磁盘冗余 | **高**<br/>每一层需检索多个文件 |
| **Leveled Compaction (LCS)** | RocksDB 默认, Pebble | L1~Ln 每层大小呈指数放大（如 10x），每层内 Key 范围严格不重叠 | **高 (15 ~ 35x)** | **低 (约 1.1x)**<br/>过期冗余较少 | **低**<br/>每层最多命中 1 个 SSTable |

> **表 1**：Size-Tiered 与 Leveled 在写放大、空间放大和点查读放大上的相对位置；表中区间是公开资料与工程实践中常见的量级，用于比较相对关系，具体值随层数、放大因子、负载与实现而变，非本文实测。

```mermaid
flowchart LR
    subgraph Leveled["Leveled Compaction: 严格键范围非重叠 (Low Space / High Write)"]
        direction LR
        L0["L0: 键范围重叠 (4 个文件)"] --> L1["L1: 10MB (键严格递增切分, 无重叠)"]
        L1 --> L2["L2: 100MB (键严格递增切分, 无重叠)"]
        L2 --> L3["L3: 1GB (数据规模呈 10x 指数扩散)"]
    end

    subgraph Tiered["Size-Tiered: 同层多副本重叠 (Low Write / High Space)"]
        direction LR
        T0["Run 1: 10MB"] --- T1["Run 2: 10MB"] --- T2["Run 3: 10MB"] --- T3["Run 4: 10MB"]
        T0 & T1 & T2 & T3 --> Merge["整体合并为一个 40MB 的大文件 (瞬间需要 100% 额外磁盘带宽!)"]
    end
```

> **图 3**：Leveled 用键范围不重叠换取低空间放大与低点查读放大，Size-Tiered 用同层多副本换取更低的写放大；两者的代价分别落在空间与写带宽上。

### 3.1 Leveled 的写放大随层数线性累积

在 Leveled 模式下，假设层级放大因子为 $T$（常见取 10），层数为 $L$：

- 当一个 SSTable 从 $L_i$ 层压实到 $L_{i+1}$ 层时，由于 $L_{i+1}$ 的容量是 $L_i$ 的 $T$ 倍，其 Key 覆盖范围平均与 $L_{i+1}$ 层的 $T$ 个 SSTable 重叠；
- 因此，每次合并需要读取并重写这 $T$ 个文件；
- 数据从最顶层沉降到最底层，总写入放大的理论值为：

$$\text{WA}_{\text{Leveled}} \approx T \times (L - 1)$$

若 $T = 10$、$L = 4$，该假设下的理论值约为 30 倍。这也是重度随机写负载下，RocksDB 的 Compaction 进程容易吃满 NVMe I/O 带宽的原因之一。

### 3.2 Pebble 用子压实与分段墓碑切走大文件停顿

CockroachDB 在早期深度依赖 RocksDB，但在大规模高吞吐集群中受到 Cgo 跨语言调用开销与 Compaction 尾延迟抖动的困扰。为此，Cockroach 团队用纯 Go 构建了 **Pebble** 存储引擎，并在 Compaction 机制上做了两项工程改进：

- **细粒度子压实（Sub-compaction 切分）**：打破单一 SSTable 必须整体参与 Compaction 的限制，基于 Key 范围边界动态切分并发任务，减少大文件合并造成的写停顿（Write Stall）；
- **分段范围墓碑（Fragmented Range Tombstones）**：重构范围删除的底层存储，避免旧版本墓碑在下沉过程中引起多层级连带阻塞。

---

## §4 布隆过滤器如何用内存换取点查读放大

在 LSM-Tree 中，为了对抗多层检索带来的读放大，**布隆过滤器（Bloom Filter）**是一道关键防线。

- 没有布隆过滤器：一次不存在的 Key 查询必须逐层（L0, L1, ..., Ln）解压并二分查找每个 SSTable 的元数据与数据块，物理读取次数随层数上升；
- 拥有布隆过滤器：引擎可在内存中以 $O(1)$ 判定“该 Key 一定不存在”，在假阳性率约 1% 的配置下拦截绝大多数无效磁盘 I/O。

### 4.1 假阳性率由位分配与哈希数共同决定

设布隆过滤器的位数组长度为 $m$，哈希函数个数为 $k$，插入的 Key 总数为 $n$。

在插入 $n$ 个元素后，某个特定位依然为 0 的概率为：

$$p_0 = \left( 1 - \frac{1}{m} \right)^{kn} \approx e^{-\frac{kn}{m}}$$

当查询一个不存在的元素时，所有 $k$ 个哈希位都刚好被置为 1（即触发误报，假阳性）的概率 $P_{\text{err}}$ 为：

$$P_{\text{err}} = (1 - p_0)^k \approx \left( 1 - e^{-\frac{kn}{m}} \right)^k$$

为了使 $P_{\text{err}}$ 最小，对 $k$ 求一阶导数并令其等于 0，可得最优哈希函数个数：

$$k_{\text{opt}} = \frac{m}{n} \ln 2 \approx 0.693 \times \frac{m}{n}$$

将 $k_{\text{opt}}$ 带回原式，可得最优假阳性概率方程：

$$P_{\text{err}} = 2^{-k_{\text{opt}}} = \left( \frac{1}{2} \right)^{\frac{m}{n} \ln 2} \approx 0.6185^{\frac{m}{n}}$$

### 4.2 每 Key 位数是读放大与内存之间的显式汇率

| 每 Key 分配位数 ($m/n$) | 最佳哈希数 ($k_{\text{opt}}$) | 理论假阳性率 ($P_{\text{err}}$) | 额外内存开销 (1 亿个 Key) | 生产推荐场景 |
| :--- | :--- | :--- | :--- | :--- |
| **8 bits** | 6 | **2.15%** | 95.3 MiB | 内存紧张的边缘设备 |
| **10 bits (默认)** | 7 | **0.82% (< 1%)** | 119.2 MiB | **RocksDB / Pebble 默认黄金比例** |
| **14 bits** | 10 | **0.11%** | 166.9 MiB | 读极其敏感，追求 P99.99 的交易系统 |

> **表 2**：按 $P_{\text{err}} \approx 0.6185^{m/n}$ 与 1 亿个 Key 估算的位分配、假阳性率与内存开销；内存按 MiB 计，实际实现还包含头部与对齐开销。

这体现了 RUM 在内存微观层面的作用：**要把穿透磁盘的概率压到 1% 以下，就必须为每个 Key 付出约 10 个比特（1.25 字节）的常驻内存代价**。位数继续增加时，假阳性率按指数下降，但内存线性上升。

---

## §5 Range Tombstone 为何会把扫描退化为区间碰撞

在 LSM-Tree 中，删除操作并不直接抹去磁盘上的数据，而是写入一条**墓碑记录（Tombstone）**。单点墓碑只遮蔽一个 Key，范围墓碑则会遮蔽一整段 Key 空间。

### 5.1 范围墓碑重叠为何把扫描退化成区间碰撞

假设业务执行了一次范围删除：`DeleteRange("user_1000", "user_9000")`。

- 如果简单将这个墓碑写入 MemTable 并 Flush 到 SSTable；
- 当客户端随后发起前缀扫描 `Iterate("user_0000", "user_9999")` 时；
- 迭代器必须不断对比当前 Key 是否落在某个 Range Tombstone 的区间内；
- 如果历史上有大量范围删除，不同层级堆积了数千个范围墓碑区间，迭代器每步进一个 Key，都要在这数千个区间上做区间相交判定（Interval Overlap Check）。

原本 $O(\log N)$ 的扫描性能会退化为 $O(N \times K)$，在墓碑数量很大时出现明显停顿。延迟不再由数据量单独决定，而由墓碑的重叠程度放大。

```mermaid
flowchart LR
    subgraph NaiveTombstone["朴素墓碑堆积 (区间重叠碰撞爆炸)"]
        T1["Tombstone A: [1000, 5000]"]
        T2["Tombstone B: [2000, 8000]"]
        T3["Tombstone C: [4000, 9000]"]
        Scan["扫描迭代器每走一步, 必须与全部区间求交集 (CPU 占满卡死)"]
        T1 & T2 & T3 -. 暴力遍历 .-> Scan
    end

    subgraph FragmentedTombstone["Pebble 剪枝切分: 互斥区间段化"]
        F1["段 1: [1000, 2000) - 覆盖: A"]
        F2["段 2: [2000, 4000) - 覆盖: A, B"]
        F3["段 3: [4000, 5000) - 覆盖: A, B, C"]
        F4["段 4: [5000, 8000) - 覆盖: B, C"]
        F5["段 5: [8000, 9000] - 覆盖: C"]
        FastScan["边界点严格递增排序, 二分查找瞬间定位! (O(log M))"]
        F1 --> F2 --> F3 --> F4 --> F5
    end
```

> **图 4**：朴素墓碑让每次迭代都要与全部区间求交，Pebble 的互斥区间切分则把重叠区间预处理成边界单调递增的段，使判定回到二分查找。

### 5.2 互斥区间切分如何把判定压回二分查找

Pebble 的核心突破是将任意重叠的复杂墓碑集合，在内存中通过扫描线算法（Sweep-line Algorithm）预先切分为**互斥且边界严格单调递增的非重叠段（Non-overlapping Fragments）**：

1. 提取所有墓碑区间的 `StartKey` 与 `EndKey`，去重并排序；
2. 相邻两点构成一个独立的基本区间；
3. 每个基本区间内挂载覆盖它的所有墓碑属性的位图；
4. 扫描迭代器只需在全局有序的基本区间数组上做二分查找，复杂度回到严格的 $O(\log M)$。

切分并不是免费的：墓碑更新时需要维护有序边界与位图，写路径会增加预处理成本。它把读路径的重复相交判定换成了写路径的一次性整理。

---

## §6 如何用工程模型量化 RUM 成本

为了在架构设计中量化评估业务特征在 B+Tree 与 LSM-Tree 间的成本平衡，下面给出一个基于 C++20 的 RUM 指标推导器。它根据读写比、Key-Value 尺寸与层级参数，估算写放大、物理写入吞吐与布隆过滤器内存预算。

```cpp
#include <iostream>
#include <cmath>
#include <cstdint>
#include <iomanip>

struct StorageWorkload {
    double read_ratio;        // 读操作比例 (如 0.8 表示 80% 读)
    double write_ratio;       // 写操作比例 (如 0.2 表示 20% 写)
    size_t key_size_bytes;    // 键大小 (字节)
    size_t val_size_bytes;    // 值大小 (字节)
    uint64_t total_ops_per_sec; // 每秒吞吐要求 (QPS)
    // 不变量：read_ratio + write_ratio 归一到 1，所有成本按同一 QPS 折算
};

class RumCostAnalyzer {
public:
    // 计算 B+Tree 原地更新模式下的物理指标
    static void evaluate_btree(const StorageWorkload& w, size_t page_size = 4096) {
        size_t record_size = w.key_size_bytes + w.val_size_bytes;
        // 不变量：WA 只由页大小与平均记录大小决定，页面分裂与缓存未命中未计入
        double write_amp = static_cast<double>(page_size) / record_size;
        // 不变量：SA 用固定填充率估算，真实填充率随分裂策略与键分布波动
        double space_amp = 1.0 / 0.67;
        // 不变量：RA 假设树高 3 且非叶页常驻内存，平均只命中 1~2 次物理页 I/O
        double read_amp = 1.2;

        double write_iops = w.total_ops_per_sec * w.write_ratio;
        double physical_write_mb = (write_iops * page_size) / (1024.0 * 1024.0);

        std::cout << "========== [B+Tree 架构评测 (WiredTiger/InnoDB)] ==========" << std::endl;
        std::cout << "理论写放大 (WA)        : " << std::fixed << std::setprecision(2) << write_amp << " x" << std::endl;
        std::cout << "理论空间放大 (SA)      : " << space_amp << " x (平均填充率 67%)" << std::endl;
        std::cout << "理论读放大 (RA)        : " << read_amp << " 次页读取" << std::endl;
        std::cout << "物理闪存写入吞吐       : " << physical_write_mb << " MB/s" << std::endl;
        std::cout << "适用场景分析           : 强读低写（读比例 > 85%），避免 SSD 极速写穿" << std::endl;
    }

    // 计算 LSM-Tree (Leveled 模式) 下的物理指标
    static void evaluate_lsm_leveled(const StorageWorkload& w, int levels = 4, int size_multiplier = 10, int bits_per_key = 10) {
        size_t record_size = w.key_size_bytes + w.val_size_bytes;
        // 不变量：WA 随层数与层级放大因子线性增长，0.75 为平均重叠度校正
        double write_amp = 1.0 /* WAL */ + (levels - 1) * size_multiplier * 0.75 /* 平均重叠度校正 */;
        // 不变量：Leveled 的 SA 接近 1.1x，前提是过期文件能被及时压实
        double space_amp = 1.11;

        // 不变量：假阳性率按最优哈希数下的 0.6185^(bits/key) 估算
        double fp_rate = std::pow(0.6185, bits_per_key);
        // 不变量：点查 RA = 基础一次命中 + 每层被假阳性放行的概率
        double read_amp = 1.0 + (levels * fp_rate);

        double write_iops = w.total_ops_per_sec * w.write_ratio;
        double physical_write_mb = (write_iops * record_size * write_amp) / (1024.0 * 1024.0);

        std::cout << "\n========== [LSM-Tree 架构评测 (RocksDB/Pebble Leveled)] ==========" << std::endl;
        std::cout << "理论写放大 (WA)        : " << write_amp << " x" << std::endl;
        std::cout << "理论空间放大 (SA)      : " << space_amp << " x (紧凑归并)" << std::endl;
        std::cout << "布隆过滤器假阳性率     : " << (fp_rate * 100.0) << " % (分配 " << bits_per_key << " bits/key)" << std::endl;
        std::cout << "物理点查读放大 (RA)    : " << read_amp << " 次 SSTable 寻道" << std::endl;
        std::cout << "物理闪存写入吞吐       : " << physical_write_mb << " MB/s" << std::endl;
        std::cout << "适用场景分析           : 写入密集型（写比例 > 25%）与大容量存储优化" << std::endl;
    }
};

int main() {
    std::cout << ">>> 启动 RUM 存储猜想工程成本推导引擎 <<<" << std::endl;

    // 典型在线交易/日志负载：20% 写，80% 读，Key=16B，Value=128B，50,000 QPS
    StorageWorkload workload{
        .read_ratio = 0.80,
        .write_ratio = 0.20,
        .key_size_bytes = 16,
        .val_size_bytes = 128,
        .total_ops_per_sec = 50000
    };

    // 不变量：两个评测器共享同一 workload，保证横向可比
    RumCostAnalyzer::evaluate_btree(workload, 4096);
    RumCostAnalyzer::evaluate_lsm_leveled(workload, 4, 10, 10);

    return 0;
}
```

这个推导器用于量级比较，不替代目标硬件上的压测。输入中的读写比、记录大小与层参数一旦变化，结论可能反转；它回答的是“哪一项成本会先成为瓶颈”，而不是给出某个引擎的绝对性能。

---

## 总结与重点回溯

RUM 猜想揭示了存储内核演进的基本约束：**没有任何一种数据结构能同时把读、写、空间三类放大压到最优**。B+Tree 用页级刷盘的写放大换取稳定点查；LSM-Tree 用后台压实与查询侧过滤换取追加写吞吐。

工程判断的关键，不是给某个引擎贴上“高性能”标签，而是先度量业务的读写比、记录大小与生命周期，再在 RUM 三角中定位可接受的代价。无论引擎如何演进，只要拿下面这张表去对照，就能看清它的成本落在哪一侧。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| RUM 乘积下界决定三类放大不能同时为 1 | 适用于任意确定性外部存储访问方法；常数 $\mathcal{C}$ 随实现而变 | §1 | 图 1 |
| B+Tree 读放大接近下限，写放大随页/记录比上升 | 读多写少、点查稳定时成立；随机小写会放大页刷盘成本 | §2 | 图 2 |
| Leveled 写放大随层数与放大因子线性增长 | 需要低空间放大与低点查读放大；写密集时压实带宽成为瓶颈 | §3 | 图 3、表 1 |
| Size-Tiered 用空间冗余换取更低写放大 | 写吞吐优先、能接受较高空间放大时适用 | §3 | 表 1 |
| 布隆过滤器每 Key 位数决定假阳性率 | 不存在的 Key 查询占比高时收益大；内存预算受限时需降低位数 | §4 | 表 2 |
| Range Tombstone 重叠会让扫描退化为区间碰撞 | 范围删除频繁且墓碑未切分时触发 | §5 | 图 4 |
| 互斥区间切分把墓碑判定压回 $O(\log M)$ | 需要预处理排序与切分；墓碑更新频繁时增加写路径成本 | §5 | 图 4 |
| RUM 成本推导器用于选型而非替代实测 | 输入读写比、记录大小与层参数；输出为量级估算 | §6 | 代码块 |

软件层的取舍仍受更底层的物理约束制约。下一层要面对的是 NAND 的擦除块与写入页不对称，以及由此产生的 FTL 写放大与尾延迟。

---

## 参考资料

- Athanassoulis, M., et al. (2016). Designing Access Methods: The RUM Conjecture. EDBT 2016.
- O'Neil, P., et al. (1996). The Log-Structured Merge-Tree (LSM-Tree). Acta Informatica.
- CockroachDB Pebble Key-Value Store Architecture: <https://github.com/cockroachdb/pebble>
- 站内关联：[SQLite WAL 检查点机制与读写并发实战](/writing/sqlite-wal-checkpoint)
