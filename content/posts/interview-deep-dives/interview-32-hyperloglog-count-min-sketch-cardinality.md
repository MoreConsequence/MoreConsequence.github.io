---
title: "百亿级基数统计与频次估算如何用 HyperLogLog 伯努利试验与 Count-Min Sketch 收敛到常数内存"
description: "深度拆解大数据与高并发场景下百亿级基数统计（Cardinality Estimation）与重尾频次（Heavy Hitters）估算架构。从 Philippe Flajolet 2007 经典论文的伯努利试验与调和平均数数学推导（12KB 内存统计百亿 UV、0.81% 误差率），到 Cormode 2005 提出的 Count-Min Sketch 频次极值估计与保守更新优化，再到 Redis 稀疏/稠密自适应存储与 Flink 流式多维合并流水线。"
publishedAt: "2026-05-18"
series: "资深工程师面试深度拆解"
tags: ["系统设计", "面试题", "大数据", "HyperLogLog", "Count-Min Sketch", "概率数据结构"]
category: "面试深度拆解"
draft: false
featured: false
---

## 前言

精确去重的成本不是“多占一点内存”，而是随维度数线性膨胀：一万个活动、每个一亿用户，32 TB 只是起步，且任意周期并集还要重算。业务真正需要的往往只是“百万级还是千万级”，而不是个位数准确。

本文从这笔 32 TB 的账出发，先讲 HyperLogLog 如何用伯努利试验把基数变成桶内最大值、再用调和平均压住方差；再讲 Count-Min Sketch 如何用多行哈希把频次估成只高不低的上界。两者共同的工程价值是支持合并，因此可以在每个分片本地预聚合，最后只搬运常数大小的 sketch。

> **核心命题卡**
> - **核心问题**：亿级 DAU、千亿级事件的流式场景下，如何用常数级内存完成独立基数（UV）与重尾频次（Top-K 热词）估算，而不被精确去重所需的数十 TB 内存拖垮。
> - **核心机制**：HyperLogLog 以伯努利试验 + 分桶调和平均把基数量级压缩到固定 12KB；Count-Min Sketch 以 2D 计数矩阵 + 跨行最小值过滤给出只高不低的频次上界；两者都支持无损合并，因此可在 Flink 窗口内本地预聚合后再集中归并。
> - **适用边界**：允许 0.81% 量级相对标准误差、数据只增不减、以并集而非原子删除为主；标准 HLL 不支持删除，跨流合并要求哈希函数、种子与分桶数完全一致。
> - **关键证据**：Flajolet 等 2007 年 HLL 论文与 Cormode & Muthukrishnan 2005 年 CMS 论文；Redis `hyperloglog.c` 的稀疏/稠密双模状态机；$m=2^{14}$、6 bit/桶 = 12KiB 与 $1.04/\sqrt{m}\approx0.81\%$ 的内存与误差推导；朴素去重 32TB 的核算过程。
> - **跳读索引**：内存账 → §1.1；HLL 推导 → §2.3；12KB 与误差 → §2.4；Redis 双模 → §3；CMS → §4；全景 → §5。

**TL;DR：** 在亿级日活、千亿级事件的实时大数据流处理中，“统计过去 30 天有多少独立访客（UV）”以及“实时找出全网搜索量最高的 Top-100 热词（Heavy Hitters）”是工程实践中的经典高频命题。若采用传统的 `HashSet` 或关系型数据库 `COUNT(DISTINCT user_id)`，内存消耗将轻易突破数十 TB，导致集群经济学破产。本文从概率数据结构（Probabilistic Data Structures）的代数与统计基石切入，推导 Philippe Flajolet 奠基的 **HyperLogLog（HLL）** 算法如何通过伯努利试验、分桶随机平均与调和平均数，仅用 **12KB 内存** 实现百亿基数统计并控制标准误差在 0.81%；解构 Graham Cormode 提出的 **Count-Min Sketch（CMS）** 及其在重尾流式数据中的有界误差证明；最后给出 Redis 稀疏/稠密状态机演进与 Flink 流批一体预聚合的全景架构。

---

## §1 一万个活动各存一亿用户就是 32 TB，精确去重先在经济学上破产

### 1.1 精确去重统计的内存膨胀模型

设某大型数字化平台需要监控 **10,000 个广告活动（Campaigns）** 或页面维度的用户访问指标：
- **平台日活用户（DAU）**：$100,000,000$（1 亿独立用户）；
- **用户唯一 ID**：64 位长整型（8 字节）；
- **时间窗口**：支持任意 7 天、30 天甚至 1 年的跨周期滑动去重统计。

#### 1. 朴素哈希表（HashSet / Bitmap）内存核算
若采用精确哈希集合存储单一广告活动的 UV：
- 单个广告页面在 1 亿用户全量渗透下的净数据大小：
  $$\text{Memory / Page} = 10^8 \times 8 \text{ Bytes} = 800,000,000 \text{ Bytes} \approx 800 \text{ MB}$$
- 若考虑 Java `HashSet<Long>` 的对象头、引用指针与拉链节点开销（单节点平均 32 字节）：
  $$\text{Actual Heap / Page} \approx 10^8 \times 32 \text{ Bytes} \approx 3.2 \text{ GB}$$
- 全平台 10,000 个广告活动如果全部在内存中维护去重集：
  $$\text{Total Cluster Memory} = 10,000 \times 3.2 \text{ GB} = \mathbf{32,000 \text{ GB}} = \mathbf{32 \text{ TB}}$$
每天仅为了计算 UV 就需要维护 32TB 的昂贵内存集群，且无法高效进行跨页面、跨周期的任意并集（Union）合并。

### 1.2 业务视角的“精确度冗余”

在实际工业界商业场景中：
- 广告大盘展示当前 UV 是 `100,820,000` 还是 `100,500,000`，对运营决策、流量计费或容量规划**几乎没有任何实质影响**（误差小于 $0.5\%$）；
- 牺牲微小的、数学上有严格置信区间的精度（Approximation），换取存储空间与计算复杂度的**数量级骤降（$10^5$ 倍压缩）**，是资深架构师面对海量数据时的核心思维飞跃。

---

## §2 伯努利试验加调和平均，12 KiB 把百亿基数误差压到 0.81%

2007 年，算法大师 Philippe Flajolet 等人发表了划时代论文《HyperLogLog: the analysis of a near-optimal cardinality estimation algorithm》，彻底确立了现代时序与大数据基数统计的标准范式。

### 2.1 伯努利试验（Bernoulli Trial）与抛硬币直觉

设想一个公平的抛硬币实验（每次抛出正面的概率为 $1/2$）：
- 连续抛掷硬币，直到**第一次出现正面（记为 1）**为止，这被称为一次伯努利试验；
- 第一次抛就出现 1 的概率：$P(k=1) = 1/2$；
- 前面连续出现 2 次反面（0），第 3 次出现 1 的概率：$P(k=3) = (1/2)^3 = 1/8$；
- 前面连续出现 $k-1$ 次反面，第 $k$ 次才出现 1 的概率：
  $$P(X = k) = \left(\frac{1}{2}\right)^k$$

```
Coin Toss Sequences:
Trial 1:  0 1           (k = 2)
Trial 2:  1             (k = 1)
Trial 3:  0 0 0 1       (k = 4)
...
Trial N:  0 0 0 0 0 0 1 (k = 7)  --> 发生概率仅为 (1/2)^7 = 1/128
// 不变量：P(X=k)=2^-k 严格单调递减，k_max 每增加 1 代表估计规模翻倍
```

> **图 1**：伯努利试验的抛硬币序列。观察到多长的连续反面，就能反推试验规模的数量级，这是 HLL 把“计数”换成“看最长前缀”的直觉来源。

#### 关键直觉反推：
如果一个人告诉你，他在一轮实验中，观察到的最大连续反面次数后出现正面的位置是 **$k_{\max} = 20$**。
由于单次出现 $k=20$ 的概率仅为 $(1/2)^{20} \approx \frac{1}{1,000,000}$，你可以高度自信地推断：**这个人大概率进行了大约 $2^{20} \approx 100$ 万次试验！**

### 2.2 计算机哈希流的伯努利映射

计算机中的任意数据（用户 ID、IP、URL），经过一个高质量的非加密哈希函数（如 MurmurHash64）处理后，输出一个 64 位伪随机二进制串：
$$x = \text{Hash}(\text{user\_id}) \in \{0, 1\}^{64}$$
由于哈希值的每一位出现 0 或 1 的概率严格服从独立同分布（i.i.d.）的 $50\%$：
- 观察哈希串低位中**从末尾往前数、连续出现的 0 的个数（Leading / Trailing Zeros）**，完全等价于一次掷硬币伯努利试验！
- 设 $\rho(x)$ 为哈希值二进制中首个出现 1 的位置（例如 $\rho(\dots 1000_2) = 4$）。

### 2.3 极大方差困境与分桶调和平均（Harmonic Mean）

若单纯记录全局最大的 $\rho_{\max}$，系统存在致命缺陷：**方差无穷大**。
假设系统只来了 3 个用户，其中某一个用户的哈希值极其“幸运”地以 20 个 0 开头（概率百万分之一），系统就会灾难性地估算基数为 100 万！

#### Flajolet 的两大数学解法：
1. **分桶随机平均（Stochastic Averaging）**：
   - 取哈希值的高 $b$ 位作为桶编号（Bucket Index），共划分 $m = 2^b$ 个独立的虚拟桶；
   - 哈希值的剩余 $64 - b$ 位用于计算 $\rho$ 值并更新对应桶内的最大值：
     $$M[j] = \max(M[j], \rho(w))$$
   - 相当于将数据流均匀随机分散到 $m$ 组并行的独立试验中。

```
64-bit Hash Output
┌───────────────────┬──────────────────────────────────────────┐
│  High b bits (Bucket) │ Low (64-b) bits (Run of Zeros)       │
└─────────┬─────────┴─────────────────────┬────────────────────┘
          │                               │
          ▼                               ▼
    Bucket Index j = 105          Count Trailing Zeros: rho(w) = 6
          │                               │
          └───────────────┬───────────────┘
                          ▼
             Update Register: M[105] = max(M[105], 6)
             // 不变量：M[j] 单调不减；合并时逐桶取 max，结果与顺序、次数无关
```

> **图 2**：哈希值的桶号与前缀零拆分。高位选桶、低位计零，每个元素只更新一个寄存器，合并因此退化为逐桶取最大值。

2. **调和平均数（Harmonic Mean）惩罚极大值**：
   为什么不能对 $m$ 个桶的估计值求算术平均？因为算术平均数极易被单一桶的离群巨值拉偏。
   调和平均数偏向于较小的数值，能强力抑制极端离群值的方差污染：
   $$H = \frac{m}{\sum_{j=1}^m 2^{-M[j]}}$$

#### HyperLogLog 最终基数估计方程：
$$\hat{E} = \alpha_m \cdot m^2 \cdot \left( \sum_{j=1}^m 2^{-M[j]} \right)^{-1}$$

其中 $\alpha_m$ 为消除有限分桶引入的系统性偏差修正系数：
$$\alpha_m = \left( m \int_0^\infty \left( \log_2 \left( \frac{2 + u}{1 + u} \right) \right)^m du \right)^{-1}$$
对于常见配置（$m \ge 128$），$\alpha_m \approx \frac{0.7213}{1 + 1.079 / m}$。

### 2.4 12KB 内存的物理精算与 0.81% 误差推导

工业级通用配置取 $b = 14$：
- 分桶总数：$m = 2^{14} = 16,384$ 个桶；
- 单桶所需位数：由于哈希值为 64 位，$\rho$ 的最大可能值为 $64 - 14 = 50$。要记录最大数字 50，仅需 6 位二进制（$2^6 = 64 > 50$）；
- **总内存消耗**：
  $$\text{Total Memory} = 16,384 \text{ 桶} \times 6 \text{ bits} = 98,304 \text{ bits} = 12,288 \text{ Bytes} = \mathbf{12 \text{ KiB}}!$$
- **理论相对标准误差（Standard Error）**：
  $$\text{SE} = \frac{1.04}{\sqrt{m}} = \frac{1.04}{\sqrt{16384}} = \frac{1.04}{128} \approx \mathbf{0.8125\%}$$

**震撼结论**：仅用 **12KB 内存**，就能对规模高达百亿、千亿级别的独立基数进行统计，且数学期望相对误差仅为 **$0.81\%$**！

---

## §3 Redis 用稀疏到稠密的单向状态机，避免小基数也吃满 12 KiB

如果为每个只有几个访问量的小页面直接开辟 12KB 内存，100 万个小长尾页面依然会吃掉 12GB 内存。Redis 在工程实现上引入了**自适应稀疏与稠密双模状态机**。

```
                         数据持续写入 (PFADD)
                 ┌──────────────────────────────────┐
                 │                                  │
                 ▼                                  │
┌─────────────────────────────────┐                 │ 达到阈值:
│ 稀疏编码 (Sparse Representation) │ ───────────────┤ 1. 内存占用超过 3000 字节
│ (基于 RLE 游程编码，仅数百字节) │                 │ 2. 某个桶的数值超过 32
└─────────────────────────────────┘                 │
                                                    ▼
                                  ┌─────────────────────────────────┐
                                  │ 稠密编码 (Dense Representation)  │
                                  │ (定长 12KB, 6-bit 紧凑数组连续存)│
                                  └─────────────────────────────────┘
// 不变量：稀疏→稠密为单向跃迁（总内存超 3000 字节或单桶值 >32），不可逆回稀疏
```

> **图 3**：Redis 的稀疏与稠密双模。小基数用 RLE 只花几百字节，超过阈值后一次性切换为定长 12 KiB，避免长尾页面浪费内存。

### 3.1 稀疏编码（Sparse Representation）
- 当基数极小时，绝大多数桶的值都是 `0`。
- Redis 采用 1~2 字节的**游程编码（Run-Length Encoding, RLE）**表示连续的零桶：
  - `ZERO: len`（单字节表示连续 $len$ 个值为 0 的桶）；
  - `SET: index, val`（记录特定索引位置的非零值）。
- 一个仅有几十个访问的小页面，仅消耗 **几十到几百个字节**！

### 3.2 线性计数（Linear Counting）小基数偏差补偿
当总访问量极少时，许多桶尚未被哈希命中（$M[j] == 0$）。此时 HyperLogLog 基础公式存在较大理论偏差。
Redis 自动切换为 **Linear Counting** 算法，利用空桶比率进行精确反推：
$$\hat{E}_{small} = m \ln \left( \frac{m}{V} \right)$$
（其中 $V$ 为当前值依然为 0 的空桶数量）。

### 3.3 无损并集运算（Merge Property）
HyperLogLog 具备极其优雅的代数闭包性质：
$$\text{HLL}(A \cup B) = \text{Merge}(\text{HLL}(A), \text{HLL}(B))$$
- 合并算法极其简练：**只需对两个 HLL 对应的 16384 个桶依次取最大值（$\max(M_A[j], M_B[j])$）即可**！
- 这一特性使得分布式预聚合成为可能：数百台服务器可以在本地独立统计小时级 HLL，中央节点只需读取这 12KB 数据按位取 Max，即可在几微秒内瞬间完成全网月度 UV 的合并去重！

---

## §4 Count-Min Sketch 只高不低，保守更新再削掉一半碰撞噪声

HyperLogLog 解决的是“有多少个不同元素”，而流处理中的另一个核心问题是：“**某个特定元素（如某 IP 发起请求、某搜索关键词）在流中一共出现了多少次？如何找出频次最高的 Top-K？**”

### 4.1 核心数据结构与工作原理

2005 年，Graham Cormode 与 S. Muthukrishnan 提出了 **Count-Min Sketch（CMS）**，它是多维哈希计数矩阵：

```
2D Counter Array: Depth d (Rows) x Width w (Columns)
Row 1: [ 0 | 5 | 0 | 12 | ... | 3 ]  <-- Hash Function h_1(x)
Row 2: [ 2 | 0 | 8 |  0 | ... | 7 ]  <-- Hash Function h_2(x)
...
Row d: [ 0 | 4 | 0 |  9 | ... | 1 ]  <-- Hash Function h_d(x)
// 不变量：计数器只增不减，故任一 C[i, h_i(x)] 恒 ≥ f(x)，查询只能高估
```

> **图 4**：Count-Min Sketch 的二维计数矩阵。每行独立哈希，查询取最小值，等于在 d 次观测里挑碰撞污染最轻的一次。

#### 1. 元素插入（Add Event $x$）：
对于传入的键 $x$（如搜索词 `"kubernetes"`）：
遍历每一行 $i \in [1, d]$，计算对应的独立哈希位置 $j = h_i(x) \pmod w$，并将该位置的计数器加 1：
$$C[i, h_i(x)] \leftarrow C[i, h_i(x)] + 1$$

#### 2. 频次查询（Query Frequency of $x$）：
对每一行计算哈希位置，取出计数值，**取所有行中的绝对最小值（Minimum）**作为最终估算结果：
$$\hat{f}(x) = \min_{1 \le i \le d} C[i, h_i(x)]$$

### 4.2 为什么必须取最小值（Min）？数学极值定理

#### 单向误差不变量：
由于哈希碰撞的存在，不同的元素可能会被映射到同一个桶内相加。
因此，**任何一个计数器 $C[i, h_i(x)]$ 的当前值，必然大于或等于元素 $x$ 的真实发生频次 $f(x)$，绝不可能偏小（No Under-estimation）！**
$$C[i, h_i(x)] = f(x) + \sum_{y \ne x, h_i(y) = h_i(x)} f(y) \ge f(x)$$

- 取最小值（$\min$）的物理本质，就是**在 $d$ 次独立的哈希观测中，挑选受到其他元素碰撞干扰噪声最小的那一次**！
- 随着行数 $d$ 的增加，所有 $d$ 个哈希函数同时遭遇严重碰撞的概率呈指数级迅速衰减至零。

### 4.3 保守更新优化（Conservative Update）

标准 CMS 每次无论如何都对 $d$ 个槽位递增。
**保守更新策略**：在执行加 1 操作时，先查询出当前所有 $d$ 个槽位的最小值 $c_{\min}$。**只对当前值等于 $c_{\min}$ 的槽位进行递增，对于已经大于 $c_{\min}$ 的槽位保持不变！**
这一极简优化使得频次估算误差直接降低了 **$50\%$ 以上**，极大缓解了热点高频词对低频词的污染。

### 4.4 Top-K 重尾挖掘：Count-Min Sketch + 最小堆

```
Incoming Stream Event (Keyword)
             │
             ▼
   [ Count-Min Sketch ] ──> Query Current Estimated Count: f_hat
             │
             ▼
   [ Min-Heap of Size K (e.g., Top 100) ]
   ├── If Keyword in Heap: Update count and sift-down
   └── If Keyword NOT in Heap:
       If f_hat > Heap.Root.Count:
           Heap.PopRoot()
           Heap.Insert(Keyword, f_hat)
// 不变量：堆内始终保留已见元素中 f_hat 最大的至多 K 个，堆根即第 K 名阈值
```

> **图 5**：CMS 加最小堆的 Top-K。堆根是当前第 K 名门槛，新词只有估计值超过它才可能入榜，内存与流长度无关。

通过将 CMS 与大小为 $K$ 的常驻小顶堆结合，可以在单机以每秒百万事件的速度流式筛选出全网热度最高的 Top-K 词条，内存开销仅几十 KB。

---

## §5 窗口内本地预聚合、集中合并，成本随分片数而非基数增长

```
[ Edge Services / Clickstream Logs / App SDK ]
                      │ (Ingestion Pipeline)
                      ▼
┌───────────────────────────────────────────────────────────────────────────┐
│               Distributed Real-Time Message Queue (Kafka)                 │
│  Partitioned by EventType / Hash(UserID)                                  │
└─────────────────────────────────────┬─────────────────────────────────────┘
                                      │
                                      ▼
┌───────────────────────────────────────────────────────────────────────────┐
│         Stream Processing Engine (Apache Flink / Spark Streaming)         │
│  ├── 1-Minute Tumbling Windows:                                           │
│  │   ├── Local HyperLogLog Aggregator (每个任务槽独立维护 12KB HLL)        │
│  │   └── Local Count-Min Sketch (热词 Top-K 计数)                          │
│  └── Window Fire: 输出中间聚合结果                                         │
└─────────────────────────────────────┬─────────────────────────────────────┘
                                      │
                                      ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                  Serving & Storage Layer (Redis Cluster)                  │
│  ├── Hourly HLL Keys: hll:campaign_101:20260518_14 (仅 12KB)              │
│  ├── Daily Rollup: PFMERGE hll:daily hll:hour_00 ... hll:hour_23 (微秒级) │
│  └── Serving API: PFCOUNT 查询任意时间跨度合并去重基数                    │
└─────────────────────────────────────┬─────────────────────────────────────┘
                                      │
                                      ▼
             [ Real-Time Analytics Dashboard / OpenAPI ]
# 不变量：HLL 逐桶取 max、CMS 逐格求和均可结合且可交换，窗口预聚合等价于全局重算
```

> **图 6**：流式统计全景。Flink 每个窗口本地维护 12 KiB HLL 与 CMS，Redis 只做 `PFMERGE` 与 `PFCOUNT`，存储与合并成本都和基数脱钩。

---

## §6 HLL 删除、合并约束与哈希泛洪最终都撞上不可逆与对抗

### Q1：HyperLogLog 是否支持删除（Delete）操作？如果用户要求注销账号，如何从 UV 统计中扣除？
> **深度回答**：
> 1. **标准 HLL 的数学不可逆性**：HyperLogLog **绝对不支持原子删除**。因为其底层只记录每个分桶的 $\rho_{\max}$ 历史最大值。如果将产生该最大值的某个用户删除，系统无法凭空知道该桶内的第二大值是多少（信息已在流式处理中被丢弃）；
> 2. **业务级架构解法**：
>    - **时间分片重构（Time-Window Rebuild）**：实际工业界 UV 均按小时或按天计算。用户注销只影响未来的新时间片，不追溯修改已归档的不可变历史小时数据；
>    - **滑动窗口轮转（Rolling HLLs）**：系统维护多个重叠周期的 HLL，到期自然滑动废弃旧桶，彻底绕开物理删除难题。

### Q2：当两个不同业务维度的 HLL 执行并集（Merge）时，必须满足什么硬性约束？
> **深度回答**：
> 1. **严格相同的哈希函数与种子（Same Hash Function & Seed）**：两个 HLL 必须使用同一种哈希算法（如一致的 MurmurHash64 且 Salt 相同），否则同一元素映射出的二进制位序完全不一致，合并结果完全失真；
> 2. **相同的分桶位数 $b$（Same Register Size）**：分桶数 $m = 2^b$ 必须严格相同（如均为 16384）。若桶大小不同，必须对大桶进行降采样折叠（Fold），会带来不可逆的精度损失。

### Q3：面对海量 IP 扫描与恶意爬虫攻击，Count-Min Sketch 的频次估计会被恶意污染吗？如何防御？
> **深度回答**：
> 1. **哈希泛洪（Hash Flooding）风险**：黑客若探测到底层哈希函数，针对特定桶构造数百万个哈希碰撞字符串，会导致该桶所有正常元素的估计值剧烈虚高；
> 2. **加盐独立哈希（Randomized Salted Hashes）**：系统在每次启动或每个计费周期动态生成随机密钥（SIPHash / HighwayHash），使攻击者在外部黑盒环境下无法预先构造定向碰撞输入；
> 3. **谱系减噪（Count-Min-Mean Sketch）**：在查询时，不单纯取 Min，而是估算其他桶的背景噪声均值，在返回值中减去背景噪声期望，显著抵消恶意流量带来的基底抬升。

---

## 总结与重点回溯

回到开头：如何在千亿事件上统计 UV 与热词而不被内存拖垮？关键是接受“数量级正确”而非“个位正确”，并选择一个可合并的摘要结构。HLL 把集合压成每桶一个最大值，合并即取 max；CMS 把频次压成多行计数，合并即逐格相加。只要摘要可结合、可交换，局部预聚合就与全局重算等价，成本便随分片数而非用户数增长。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| :--- | :--- | :--- | :--- |
| 精确去重在多维场景下不可行 | 单维小基数仍可用精确结构；32 TB 是万级维度下的核算结果 | §1.1 | 内存推导 |
| HLL 用分桶最大值加调和平均控制方差 | 依赖高质量均匀哈希；极小基数需 Linear Counting 修正 | §2.3、§3.2 | 图 1、图 2、Flajolet 2007 |
| 12 KiB 配置对应约 0.81% 标准误差 | 误差是统计期望，单次结果可能偏离；需要更低误差只能增加桶数 | §2.4 | $1.04/\sqrt{m}$ 推导 |
| Redis 稀疏到稠密是单向跃迁 | 小基数省内存，但一旦稠密就无法回退；大量中等基数页面仍占 12KB | §3 | 图 3 |
| CMS 只能高估，取最小值收缩误差 | 依赖计数器只增；需要频次衰减或删除的场景不适用 | §4.1、§4.2 | 图 4、Cormode 2005 |
| 保守更新与 Top-K 堆可再降误差 | 保守更新需要读后写；堆只保留候选，最终排名仍需精确校验 | §4.3、§4.4 | 图 5 |
| 合并要求哈希、种子与桶数完全一致 | 任一不一致都会使合并结果失真；跨版本升级需双写过渡 | §6 Q2 | 图 6 |

> **表 1**：七条判据的成立前提与失效边界；概率数据结构的价值不在“近似”，而在“可合并的近似”。

---

## 参考资料与规范出处

- **Philippe Flajolet et al.** (Discrete Mathematics and Theoretical Computer Science, 2007) - *HyperLogLog: the analysis of a near-optimal cardinality estimation algorithm*.
- **Graham Cormode & S. Muthukrishnan** (Journal of Algorithms, 2005) - *An improved data stream summary: the count-min sketch and its applications*.
- **Salvatore Sanfilippo (Antirez)** - *Redis HyperLogLog Implementation Source Code (`hyperloglog.c`)*.
- **Apache Flink Documentation** - *DataStream API: Approximating Cardinality with HyperLogLog*.
- **Martin Kleppmann** - *Designing Data-Intensive Applications (Batch and Stream Processing Optimization)*.
