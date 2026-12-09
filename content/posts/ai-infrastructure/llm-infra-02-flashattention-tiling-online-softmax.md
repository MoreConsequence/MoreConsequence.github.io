---
title: "FlashAttention 硬件访存平铺 —— 穿透 GPU 显存墙与 Online Softmax 数学证明"
description: "深度解析现代大模型长上下文训练的算力基石 FlashAttention。从 GPU 物理存储层次结构（HBM 显存与 SRAM 片上共享内存）的带宽墙出发，剖析标准 Self-Attention O(N^2) 中间矩阵的访存瓶颈；给出 Online Softmax 分块平铺（Tiling）算法的严格数学递推证明；拆解 FlashAttention-2 的内外循环重排与 FlashAttention-3 利用 Hopper 架构 TMA 硬件异步传输与 WGMMA 张量指令的工程实践。"
publishedAt: "2026-09-23"
updatedAt: "2026-12-07"
tags: ["AI Infrastructure", "FlashAttention", "GPU", "CUDA", "Online Softmax", "显存优化", "Hopper"]
category: "大模型与智能体系统"
series: "前沿大模型训练与全栈 Infra 解密"
draft: false
featured: false
---

**TL;DR：** 标准自注意力 $\text{Attention}(Q, K, V) = \text{softmax}\left(\frac{QK^T}{\sqrt{d}}\right)V$ 在数学上很简洁，落到 GPU 上却是一次访存灾难：中间矩阵 $S = QK^T$ 与 $P = \text{softmax}(S)$ 的空间复杂度都是 $O(N^2)$。序列一长，仅这些临时矩阵就会吃掉大量 HBM，Tensor Core 只能空等数据。

FlashAttention 不改数学结果，而是把 Q/K/V 分块搬进片上 SRAM，用 Online Softmax 在寄存器里递推最大值与归一化分母，使 $N \times N$ 矩阵无需在 HBM 物化。本文从 HBM/SRAM 带宽差出发，推导 Online Softmax 的合并公式，再拆解 FA-1 的分块、FA-2 的循环重排与 FA-3 的 TMA/WGMMA 异步流水。

## 前言

GPU 的算力增长快于显存带宽增长，这个剪刀差决定了 Attention 优化的主战场不在 FLOPs，而在字节搬运。标准实现把中间矩阵写回 HBM 再读回，等于用最慢的存储层承载最大的临时数据。

FlashAttention 的贡献不是发明了新的 Softmax，而是把已有的 Online Softmax 递推与 GPU 存储层次对齐：只要分块顺序和累加状态设计正确，就能在不物化 $N \times N$ 矩阵的前提下得到完全相同的精确结果。

> **核心命题卡**
> - **核心问题**：标准 Self-Attention 为何在长序列下被 HBM 带宽卡住？如何在不保存全量注意力矩阵的情况下，仍然精确计算带全局最大值的 Softmax？
> - **核心判断**：FlashAttention 的本质是 IO-aware 的分块重算：用 SRAM 平铺把 $O(N^2)$ 中间矩阵留在片上，用 Online Softmax 的缩放递推维持全局归一化的正确性，再用循环重排与异步硬件指令把 HBM 访问压到接近下限。
> - **适用边界**：面向长上下文训练与推理的精确注意力；当序列很短、SRAM 分块装不下或需要显式导出完整注意力矩阵时，收益会缩小甚至不适用。
> - **跳读索引**：存储层次 → §1；Online Softmax 推导 → §2；FA-1 分块 → §3；FA-2 循环重排 → §4；FA-3 硬件流水 → §5；总结反查 → 文末。

---

## §1 GPU 存储层次：为什么 Attention 先撞上 HBM 带宽墙

要看懂 FlashAttention 的必要性，必须先直面现代 GPU 内部悬殊的存储层次。以 NVIDIA H100 SXM 为例，片上 SRAM 与片外 HBM 在容量、带宽和延迟上都相差一个数量级以上。

| 存储层级 | 容量上限 | 物理带宽（约） | 相对延迟 |
| :--- | :--- | :--- | :--- |
| **1. 寄存器 (Regs)** | ~256 KB / SM | ~30 TB/s | 1 个时钟周期（约 0.5 ns） |
| **2. 共享内存 (SRAM)** | ~228 KB / SM | ~19 TB/s | ~10–20 个周期（约 5 ns） |
| **3. 二级缓存 (L2)** | 50 MB（全局） | ~12 TB/s | ~100–200 个周期 |
| **4. 高带宽显存 (HBM)** | 80 GB（全局） | ~3.35 TB/s | ~500–1000 个周期 |

> **表 1**：H100 的存储层次呈现「容量越大、带宽越低、延迟越高」的倒挂；Attention 的中间矩阵恰好是容量最大、复用最少的那一类数据。

```mermaid
flowchart LR
    subgraph ComputeCore["GPU 计算核心 (Tensor Cores)"]
        SM["流式多处理器 (SM)"]
    end

    subgraph SRAMBlock["片上高速 SRAM (Shared Memory / L1)"]
        SRAM["带宽: 19 TB/s<br/>容量: 单 SM 约 228 KB"]
    end

    subgraph HBMPool["片外高带宽显存 (HBM3)"]
        HBM["带宽: 3.35 TB/s (慢 6 倍)<br/>容量: 80 GB"]
    end

    SM <===>|"极速访问 (< 5ns)"| SRAM
    SRAM <===>|"物理瓶颈通道 (显存墙 Memory Wall)"| HBM
```

> **图 1**：计算核心只能直接高速访问片上 SRAM；HBM 容量大但带宽低，Attention 的 $N \times N$ 中间矩阵一旦往返 HBM，就会把 GEMM 的算力优势抵消掉。

### 1.1 Roofline 模型下，Attention 为什么是 Memory-Bound

在高性能计算中，一个算子的瓶颈由**算力访存比（Operational Intensity，FLOPs per Byte）**决定：

$$\text{Operational Intensity} = \frac{\text{浮点运算次数 (FLOPs)}}{\text{从 HBM 读写的总字节数 (Bytes)}}$$

- **Compute-Bound（算力受限）**：矩阵乘法（GEMM）通常计算量 $O(N^3)$ 远大于数据读取量 $O(N^2)$。
- **Memory-Bound（访存受限）**：Softmax、Dropout、LayerNorm 与逐元素加法计算量小，但必须完整从 HBM 读出并写回。

标准 Self-Attention 的实现把两者串成了一条 HBM 往返链：

```python
# 标准 Self-Attention 的执行逻辑 (多次 HBM 往返)
# 不变量：S 的形状是 [..., N, N]，一旦写入 HBM 就产生 O(N^2) 流量
S = torch.matmul(Q, K.transpose(-1, -2)) / math.sqrt(d)

# 不变量：softmax 需要整行统计，因此 P 仍会被完整物化到 HBM
P = torch.softmax(S, dim=-1)

# 不变量：O 只有 [..., N, d]，但前两步的 N×N 读写已经发生
O = torch.matmul(P, V)
```

当序列长度 $N = 32{,}768$、批次为 8、头数为 32 时，单个头的 $P$ 矩阵约为 $32768 \times 32768 \times 2$ 字节，即 2 GiB；32 个头逐头物化就是 64 GiB。这还没有计入 $S$ 的临时副本。

此时 Tensor Core 的大部分时间在等数据，具体闲置比例随 kernel 实现与序列长度变化。问题不在算力不够，而在数据来回搬运的次数太多。

---

## §2 Online Softmax：如何在不保留整行的前提下精确归一化

标准 Softmax 需要全局信息：

$$\text{softmax}(x)_i = \frac{e^{x_i - m}}{\sum_{j=1}^N e^{x_j - m}}, \quad m = \max_{j}(x_j)$$

为了数值稳定，必须先遍历整行找到最大值 $m$，再遍历整行求和分母 $l = \sum e^{x_j - m}$，最后才能算出每个输出。这意味着在看到整行最后一个元素之前，第一个元素无法定稿。

传统算法因此必须把整行（大小 $N$）存下来。Online Softmax 的关键观察是：全局最大值与归一化分母都可以分块合并，不需要一次性看到全部数据。

### 2.1 Online Softmax 的分块合并证明

2018 年，Milakov 与 Gimelshein 提出了 Online Softmax 的递推形式，FlashAttention 将其用于分块平铺。设一个向量 $X$ 被切分为两半：$X = [X^{(1)}, X^{(2)}]$。

- 对于前半段 $X^{(1)}$：局部最大值 $m^{(1)} = \max(X^{(1)})$，局部非归一化和 $l^{(1)} = \sum_{j} e^{X_j^{(1)} - m^{(1)}}$。
- 对于后半段 $X^{(2)}$：新局部最大值 $m^{(2)} = \max(X^{(2)})$，新局部非归一化和 $l^{(2)} = \sum_{j} e^{X_j^{(2)} - m^{(2)}}$。

合并后的全局最大值显然为：

$$m^{\text{new}} = \max(m^{(1)}, m^{(2)})$$

关键在于：如何用旧的分母 $l^{(1)}$ 与新的分母 $l^{(2)}$ 直接推导出全局分母 $l^{\text{new}}$？推导如下：

$$\begin{aligned}
l^{\text{new}} &= \sum_{j \in X^{(1)} \cup X^{(2)}} e^{X_j - m^{\text{new}}} \\
&= \sum_{j \in X^{(1)}} e^{X_j - m^{\text{new}}} + \sum_{j \in X^{(2)}} e^{X_j - m^{\text{new}}} \\
&= \sum_{j \in X^{(1)}} e^{X_j - m^{(1)} + (m^{(1)} - m^{\text{new}})} + \sum_{j \in X^{(2)}} e^{X_j - m^{(2)} + (m^{(2)} - m^{\text{new}})} \\
&= e^{m^{(1)} - m^{\text{new}}} \sum_{j \in X^{(1)}} e^{X_j - m^{(1)}} + e^{m^{(2)} - m^{\text{new}}} \sum_{j \in X^{(2)}} e^{X_j - m^{(2)}} \\
&= e^{m^{(1)} - m^{\text{new}}} l^{(1)} + e^{m^{(2)} - m^{\text{new}}} l^{(2)}
\end{aligned}$$

同理，对于累加输出的分子部分 $O = P V$，旧的累加向量 $O^{(1)}$ 可以通过缩放与新块加权融合：

$$O^{\text{new}} = \text{diag}\left(e^{m^{(1)} - m^{\text{new}}}\right) O^{(1)} + e^{m^{(2)} - m^{\text{new}}} \left(e^{X^{(2)} - m^{(2)}}\right) V^{(2)}$$

把每一步的状态收敛到一张表里，递推结构就清楚了：

| 处理阶段 | 已知状态 | 新块统计 | 合并操作 |
| --- | --- | --- | --- |
| 块 1 | 空 | $m^{(1)}$、$l^{(1)}$、$O^{(1)}$ | 直接初始化 |
| 块 2 | $m^{(1)}$、$l^{(1)}$、$O^{(1)}$ | $m^{(2)}$、$l^{(2)}$、$O^{(2)}$ | $m^{\text{new}}=\max(m^{(1)},m^{(2)})$ |
| 合并分母 | 旧分母 $l^{(1)}$ | 新分母 $l^{(2)}$ | 各自乘以 $e^{m^{(\cdot)}-m^{\text{new}}}$ 后相加 |
| 合并输出 | 旧输出 $O^{(1)}$ | 新块贡献 $e^{X^{(2)}-m^{(2)}}V^{(2)}$ | 旧输出按同一缩放因子校准后相加 |
| 递推结论 | 每块只需保留 $O(d)$ 状态 | 不需要完整 $N$ 行 | 片上即可完成精确归一化 |

> **表 2**：Online Softmax 把「全局最大值 + 全局分母 + 输出累加」压缩成可合并的常数状态；每来一个新块，只用缩放因子校准旧状态，就能保持数学结果精确。

结论是：每拿到一个新分块，只需利用缩放因子 $e^{m^{\text{old}} - m^{\text{new}}}$ 对已有累加值进行校准，就能在片上 SRAM 中以常数内存增量计算出精确的 Softmax 结果。这是 FlashAttention 能够「不物化 $N \times N$ 矩阵」的数学前提。

---

## §3 FlashAttention-1：Tiling 如何把 O(N²) 中间矩阵留在 SRAM

有了 Online Softmax，物理分块平铺（Tiling）管线才得以成立：外循环按行块加载 $Q$，内循环流式加载 $K/V$ 块，所有中间结果都在片上完成。

```mermaid
flowchart LR
    subgraph HBM_Inputs["片外 HBM (输入数据)"]
        direction TB
        Q["矩阵 Q (N x d)"]
        K["矩阵 K (N x d)"]
        V["矩阵 V (N x d)"]
    end

    subgraph SRAM_Tiles["片上 SRAM (极速分块平铺)"]
        direction TB
        subgraph Blocks["分块加载"]
            direction LR
            Q_block["Q 块 (B_r x d)<br/>常驻寄存器"]
            K_block["K 块 (B_c x d)"]
            V_block["V 块 (B_c x d)"]
        end
        
        subgraph Pipeline["片上计算流水线"]
            direction TB
            GEMM1["计算 S_block = Q_block @ K_block^T<br/>(大小仅 B_r x B_c, 纯片上!)"]
            OnlineSM["Online Softmax 动态更新:<br/>m_new = max(m_old, max(S_block))<br/>更新分母 l_new 与输出累加 O"]
            GEMM2["计算 O_block = S_block @ V_block<br/>直接累加到输出寄存器 O"]
            GEMM1 --> OnlineSM --> GEMM2
        end

        Q_block --> GEMM1
        K_block --> GEMM1
        V_block --> GEMM2
    end

    subgraph HBM_Output["片外 HBM (终态写回)"]
        O_final["矩阵 O (N x d)<br/>(全程无 N x N 矩阵落地!)"]
    end

    Q -->|"加载行块"| Q_block
    K -->|"流式加载分块"| K_block
    V -->|"流式加载分块"| V_block
    GEMM2 -->|"整行完成写回"| O_final
```

> **图 2**：Q 行块常驻寄存器，K/V 块流式进入 SRAM；每块只计算 $B_r \times B_c$ 的局部注意力，Online Softmax 维护全局状态，$N \times N$ 矩阵始终不落地。

### 3.1 分块之后，HBM 访问量降到了多少

设序列长度为 $N$、特征维度为 $d$、SRAM 可用大小为 $M$，三种实现的差异可以放进同一张表：

| 指标 | 标准 Attention | FlashAttention |
| --- | --- | --- |
| HBM 访问量 | $O(Nd + N^2)$ | $O\left(\frac{N^2 d^2}{M}\right)$ |
| 显存占用 | $O(N^2)$ | $O(N)$ |
| 中间矩阵 | $S$、$P$ 均物化到 HBM | 仅块级 $S_{\text{block}}$ 留在 SRAM |
| 端到端速度 | 基线 | 原论文报告约 2~4×（随序列长度与硬件变化） |

> **表 3**：分块把 $N \times N$ 的中间读写从 HBM 移到 SRAM；显存复杂度从 $O(N^2)$ 降到 $O(N)$，速度收益取决于序列长度、SRAM 容量与 kernel 实现。

需要区分「算法复杂度」与「实际加速比」。HBM 访问量下降是结构性的；2~4× 是原论文在特定 GPU 与序列长度下报告的结果，不能直接外推到所有形状。

---

## §4 FlashAttention-2：把 Q 放外层，为什么能少写一半 HBM

FlashAttention-1 证明了算法可行，但在 GPU 微架构层面仍有算力闲置。Tri Dao 在 2023 年推出 **FlashAttention-2**，核心改动是循环顺序与归一化时机。

### 4.1 外层循环遍历 Q，而不是 K/V

- **FA-1 的设计**：外层循环遍历 $K, V$ 块，内层循环遍历 $Q$ 块。外层每前进一步，都需要对全局输出 $O$ 和标量分母 $l$ 做一次跨块规约写回 HBM。
- **FA-2 的设计**：把外层循环改为遍历 $Q$ 块，内层循环遍历 $K, V$ 块。单个线程块负责一个 $Q$ 块的全部计算，$Q$ 块与累加输出 $O$ 始终锁在片上寄存器中，整行处理完后只向 HBM 写一次。

### 4.2 把除法推迟到整行结束

Tensor Core 的矩阵乘吞吐远高于 CUDA Core 的逐元素运算。FA-1 在内层循环中频繁对 $O$ 乘以局部归一化因子，占用了大量非矩阵乘开销。

FA-2 改为在内层循环中保持未归一化的累加状态，直到整行计算结束，才执行一次单维向量除法 $O/l$。这减少了冗余缩放，也让 Tensor Core 的利用率更稳定。

| 维度 | FA-1 | FA-2 | 结果 |
| --- | --- | --- | --- |
| 外层循环 | $K/V$ 块 | $Q$ 块 | $Q$ 与 $O$ 常驻寄存器 |
| $O$ 累加 | 跨块规约写 HBM | 单线程块内累加 | HBM 写回次数减少 |
| 归一化时机 | 内层频繁缩放 | 整行结束统一除以 $l$ | 非 Tensor Core 运算减少 |
| 并行度来源 | 受 $K/V$ 块数量限制 | 按 $Q$ 块划分 | 长序列并行度更高 |

> **表 4**：FA-2 把「外层循环对象」与「归一化时机」两处改动叠加，减少了 HBM 写回与逐元素缩放；代价是 $Q$ 块数量必须足够提供并行度。

---

## §5 FlashAttention-3：TMA 与 WGMMA 如何把访存与计算重叠

随着 NVIDIA Hopper 架构（H100/H800）普及，FlashAttention-3 把优化下潜到硬件指令与专用加速单元。它的目标不是改变分块数学，而是让数据搬运与矩阵计算尽可能同时发生。

| Hopper 特性 | 机制 | 工程价值 |
| --- | --- | --- |
| **TMA 硬件引擎** | Tensor Memory Accelerator：专用拷贝引擎，线程无需参与循环寻址，自动把 HBM 数据搬入 SRAM | 把地址计算与搬运从计算线程剥离 |
| **WGMMA 指令** | Warp Group MMA：128 个线程（4 个 Warp）协作，直接从 Shared Memory 读取数据执行矩阵乘 | 减少寄存器搬运与指令开销 |
| **软件流水双缓冲** | Ping-Pong Buffering：计算第 $k$ 块的同时，TMA 异步加载第 $k+1$ 块 | 让访存与计算接近完全重叠 |

> **表 5**：Hopper 的三项硬件能力分别对应「搬运、计算、重叠」；FA-3 的收益来自把三者编排成流水线，而不是单纯提高时钟频率。

### 5.1 TMA 把搬运从计算线程手里拿走

传统 CUDA 编程要把数据从全局显存搬进共享内存，必须让一个 Warp 的 32 个线程统一执行 `ld.global`，算地址、读显存、再执行 `st.shared` 写入 SRAM。这些指令会占用宝贵的发射槽位。

Hopper 的 TMA 把这件事交给独立硬件单元：Warp 只需发出一条描述符指令，说明源坐标、块大小与目标 SRAM 地址；随后计算线程立即去执行 Tensor Core 矩阵乘，TMA 在后台通过 DMA 通道搬运数据，完成后用异步屏障通知。

收益的边界也很明确：TMA 需要正确的屏障与双缓冲编排，尾块、非对齐形状与多级流水会带来额外复杂度。FA-3 论文报告，在 H100 上 FP16 前向可达理论峰值的约 75%，长上下文场景相对 FA-2 约有 1.5~2× 加速；这些数字依赖序列长度、头维度与 kernel 版本，不能直接外推到所有形状。

---

## 总结与重点回溯

FlashAttention 的演进说明了一件事：算法创新不等于发明新数学。Online Softmax 的递推早已存在，真正稀缺的是把它与 GPU 的 SRAM/HBM 层次严密对齐，并把每一次 HBM 往返都当作一等成本来设计。

从 FA-1 的分块、FA-2 的循环重排，到 FA-3 的 TMA/WGMMA 异步流水，优化颗粒度逐步下探，但主线始终是同一条：让中间状态留在片上，让搬运与计算重叠，让数学结果保持精确。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| Attention 的瓶颈是 HBM 流量而非 FLOPs | 长序列、$O(N^2)$ 中间矩阵；短序列收益缩小 | §1 | 表 1、图 1 |
| Online Softmax 用缩放递推保持精确 | 分块统计可合并；需持续跟踪全局最大值 | §2 | 表 2 |
| Tiling 把中间矩阵留在 SRAM | SRAM 能容纳 $B_r \times B_c$ 块；块过小或过大都降低效率 | §3 | 图 2、表 3 |
| FA-2 外层遍历 Q、输出常驻寄存器 | 需要足够的 Q 块提供并行度；小 batch 时占用不足 | §4 | 表 4 |
| FA-3 用 TMA/WGMMA 做异步重叠 | Hopper 专属；依赖正确的屏障与双缓冲 | §5 | 表 5 |
| 精确结果不变，变的是 IO 路径 | 不改变注意力数学；低精度累加需额外校验 | 全文 | 图 1、图 2 |

---

## 参考资料与规范出处

1. **Dao, T., et al. (2022)**: *FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness*, NeurIPS 2022.
2. **Dao, T. (2023)**: *FlashAttention-2: Faster Attention with Better Work Partitioning and Parallelism*, ICLR 2024.
3. **Shah, J., Dao, T., et al. (2024)**: *FlashAttention-3: Fast and Accurate Attention with Asynchrony and Low-precision on Hopper GPUs*, arXiv:2407.08608.
4. **Milakov, M., & Gimelshein, N. (2018)**: *Online normalizer calculation for softmax*, arXiv:1805.02867.
5. **NVIDIA Corporation**: *NVIDIA Hopper Architecture In-Depth: TMA and Asynchronous Transfer Mechanics*, NVIDIA Developer Technical Blog, 2023.
