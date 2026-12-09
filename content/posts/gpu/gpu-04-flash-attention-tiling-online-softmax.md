---
title: "FlashAttention 核心机理 SRAM 分块 Tiling、Online Softmax 与反向重计算"
description: "高性能计算与 GPU 算子工程第 4 篇：解密现代大模型长上下文（Long-Context）的划时代破局算子——FlashAttention。从标准自注意力机制 O(N^2) 显存墙与 HBM 多次往返读写的物理瓶颈切入，系统推导 Tri Dao IO-Aware（IO感知）第一性原理；深入拆解 Online Softmax 动态局部最大值更新与指数累加重标度（Rescaling）的严密数学证明；详析片上 SRAM 分块循环流水线（Tiling）、反向传播丢弃中间矩阵的就地重计算（Recomputation），并交付精确复现块级重标度算法的生产级 C++20 仿真引擎。"
publishedAt: "2026-10-27"
updatedAt: '2026-12-07'
tags: ["GPU", "FlashAttention", "CUDA", "大模型", "注意力机制", "算子优化"]
series: "高性能计算与 GPU 算子工程：从 CUDA 核心到 Triton 极速编译"
category: "AI系统与高性能计算"
draft: false
featured: true
---

# FlashAttention 核心机理 SRAM 分块 Tiling、Online Softmax 与反向重计算

**TL;DR：** 标准自注意力在序列长度 $N$ 上呈现 $O(N^2)$ 的时间与空间开销，长上下文下中间矩阵 $S=QK^T$ 与 $P=\text{Softmax}(S)$ 会占满显存，并把算力拖进等待显存的 Memory-Bound 区间。FlashAttention 的核心判断是：不把完整 $N \times N$ 注意力矩阵写回 HBM，而是用 SRAM 分块与 Online Softmax 在片上闭环完成，并在反向传播中以重计算替代存储，把显存占用从 $O(N^2)$ 压到 $O(N)$。

## 前言

Transformer 自注意力在序列长度 $N$ 上的复杂度是 $O(N^2)$。当上下文从 4K 扩到 32K 甚至 128K，中间矩阵 $S=QK^T$ 与概率矩阵 $P$ 的体量随之平方增长，远快于显存的扩容速度。

更麻烦的是访存：朴素实现反复把这块大矩阵写回再读出全局显存（HBM），而 Tensor Core 的算力远高于 HBM 带宽，于是大量周期耗在等待搬运上。2022 年 Tri Dao 提出的 FlashAttention 把注意力重写成 IO-Aware 的片上分块流水线；本文推导它为何在数学上仍与标准 Softmax 严格等价，以及代价被移到了哪里。

> **核心命题卡**
> - **核心问题**：在放不下完整 $N \times N$ 注意力矩阵的加速器上，如何既避免 $O(N^2)$ 的 HBM 往返，又保持与标准 Softmax 等价的数值结果？
> - **核心判断**：分块会破坏 Softmax 的全局归一化依赖，Online Softmax 用可增量重标度的统计量 $(m, \ell)$ 把全局依赖改写成一次前向递推；反向传播则用片上重计算替代存储，把显存占用从 $O(N^2)$ 压到 $O(N)$。
> - **适用边界**：面向以 HBM 带宽为瓶颈、片上 SRAM 可容纳单块 Q/K/V 的 GPU 注意力；当序列极短、中间矩阵可完全驻留 SRAM，或算子本已 Compute-Bound 时，收益收窄。
> - **跳读索引**：内存墙与算力闲置 → §1；Softmax 全局依赖 → §2；Online Softmax 推导 → §3；SRAM 分块流水线 → §4；反向重计算 → §5；可运行仿真 → §6；总结反查 → §末。

---

## §1 标准 Attention 为何跑不满算力：O(N²) 显存墙与 HBM 往返

标准的自注意力计算公式看似极为简洁：

$$\text{Attention}(Q, K, V) = \text{Softmax}\left(\frac{QK^T}{\sqrt{d}}\right)V$$

但在现代 GPU 上，这条公式的朴素执行路径会不断把中间矩阵写回慢速显存。

```mermaid
flowchart LR
    subgraph StandardAttentionHBM["传统 Attention: 频繁向慢速 HBM 刷盘 (受限于 2~3TB/s 显存带宽)"]
        direction TB
        Q1["从 HBM 读 Q, K"] --> Matmul1["计算 QK^T 并完整写入 HBM (生成 N×N 庞大矩阵 S)"]
        Matmul1 --> Softmax1["重新从 HBM 读 S -> 计算 Softmax -> 再次写回 HBM (生成矩阵 P)"]
        Softmax1 --> Matmul2["再次从 HBM 读 P 和 V -> 计算 PV -> 写入 HBM 终态结果 O"]
    end

    subgraph FlashAttentionSRAM["FlashAttention: 19TB/s 片上 SRAM 闭环 (0 中间矩阵落盘)"]
        direction TB
        F_Q["分块将 Q, K, V 拉入片上 SRAM"] --> F_Tiling["SRAM 内执行局部 GEMM + Online Softmax 动态更新"]
        F_Tiling --> F_Out["仅将最终结果 O 写入 HBM (显存占用 O(N^2) 暴降为 O(N)!)"]
    end
```

> **图 1**：标准实现的瓶颈不在乘加次数，而在 $S$ 与 $P$ 两块 $N \times N$ 矩阵反复往返 HBM；FlashAttention 把它们关在片上 SRAM 内闭环消解，只写回最终 $O$。

### 显存膨胀账本

设序列长度 $N = 32{,}768$（32K），隐藏层维度 $d = 128$，Head 数为 32：

- 中间矩阵 $S$ 与 $P$ 的尺寸为 $N \times N \approx 1.07 \times 10^9$ 个元素；
- 采用 FP16 存储，单个 Head 的中间矩阵占用 $\approx 2.15\text{ GB}$；
- 整个 Layer 的 32 个 Head 仅保存中间矩阵就需要 $\approx 68.7\text{ GB}$；
- 显卡显存被一个中间步骤占满，无法支撑更长序列。

### 计算强度崩塌

按 Roofline 模型，算力与带宽的比值决定算子是 Compute-Bound 还是 Memory-Bound。以 A100 为例，Tensor Core 提供数百 TFLOPS 级算力，而 HBM 带宽约 2TB/s：

- 传统实现中，$N \times N$ 矩阵被反复写入、读出、再写入；
- 大量执行周期里，矩阵乘加速硬件在等待慢速显存传输，而非做有效乘加。

---

## §2 Softmax 的全局归一化为何阻断分块

要把 $Q, K, V$ 切成小块放进只有几十 KB 的片上共享内存（SRAM）分步计算，最大的数学阻碍是 **Softmax 的全局依赖性**。

对向量 $x = [x_1, x_2, \dots, x_N]$，标准安全 Softmax 先求全局最大值再求指数和：

$$m = \max_{j} x_j$$

$$\ell = \sum_{j=1}^{N} e^{x_j - m}$$

$$\text{Softmax}(x)_i = \frac{e^{x_i - m}}{\ell}$$

**悖论所在**：分母的全局归一化常数 $\ell$ 与全局最大值 $m$，都要在看到所有 $N$ 个元素后才能确定。只拿到前半块数据时，无法预知后半块是否会出现更大的 $m$，因此无法完成归一化。

---

## §3 Online Softmax 如何用增量重标度恢复等价性

FlashAttention 借鉴 Milakov 与 Gimelshteyn 在 2018 年提出的 **Online Softmax**，把它与矩阵分块（Tiling）合并成一次前向递推。

```mermaid
flowchart LR
    subgraph OnlineSoftmaxMath["Online Softmax: 统计量增量平滑重标度 (Rescaling)"]
        direction TB
        Block1["处理 Block 1: 获得局部统计 (m_1, l_1) 与未归一化输出 O_1"]
        Block2["处理 Block 2: 获得新局部统计 (m_2, l_2)"]

        Block1 & Block2 --> Merge["计算新全局最大值: m_new = max(m_1, m_2)"]
        Merge --> ScaleOld["旧分子被高估，乘以缩放因子: α = exp(m_1 - m_new)"]
        Merge --> ScaleNew["新分子进行适配，乘以缩放因子: β = exp(m_2 - m_new)"]
        ScaleOld & ScaleNew --> FinalSum["累加更新分母: l_new = α · l_1 + β · l_2"]
        FinalSum --> RescaleO["输出平滑递推: O_new = diag(α) · O_1 + ..."]
    end
```

> **图 2**：Online Softmax 不要求先看全局最大值，而是每处理一块就合并统计量并对旧结果重标度；等价性由此从“一次性全局归一化”转成“可增量维护的递推”。

### 增量状态更新公式

把输入划分为两块 $x^{(1)}$ 与 $x^{(2)}$：

- 块 1 统计量：$m_1 = \max(x^{(1)})$，$\ell_1 = \sum e^{x_i^{(1)} - m_1}$；
- 块 2 统计量：$m_2 = \max(x^{(2)})$，$\ell_2 = \sum e^{x_j^{(2)} - m_2}$。

处理完块 2 后，可增量更新全局最大值与分母，无需回溯历史数据：

$$m_{\text{new}} = \max(m_1, m_2)$$

$$\ell_{\text{new}} = e^{m_1 - m_{\text{new}}} \ell_1 + e^{m_2 - m_{\text{new}}} \ell_2$$

### 输出矩阵 O 的动态重标度

输出 $O = PV$ 的实时更新是关键。定义未除以分母的累加矩阵：

$$O_{\text{new}} = \text{diag}\left( e^{m_1 - m_{\text{new}}} \right) O_1 + P^{(2)} V^{(2)}$$

所有块遍历完后，只需在最后一步统一除以 $\ell_{\text{final}}$：

$$O_{\text{final}} = \text{diag}\left( \ell_{\text{final}}^{-1} \right) O_{\text{last}}$$

**等价性保证**：每个输出分量与全局标准 Softmax 在实数域上严格相等；浮点实现中只存在舍入误差，不改变算法语义。

---

## §4 FlashAttention 的双层分块流水线如何把中间矩阵留在片上

借助 Online Softmax，FlashAttention 设计了内外两层分块循环。

```mermaid
flowchart TD
    Start["开始: 将 Q, K, V 驻留在 HBM"] --> OuterLoop["外层循环: 沿着 K, V 维度分块加载至 SRAM (块大小 B_c)"]
    OuterLoop --> InnerLoop["内层循环: 沿着 Q 维度分块加载至 SRAM (块大小 B_r)"]

    InnerLoop --> ComputeTile["在片上 SRAM 利用 Tensor Core 计算局部 S_ij = Q_i · K_j^T"]
    ComputeTile --> OnlineSoftmax["执行 Online Softmax 递推更新统计量 (m, l) 与输出累加矩阵 O_i"]

    OnlineSoftmax --> CheckInner{"Q 分块是否处理完毕?"}
    CheckInner -- 否 --> InnerLoop
    CheckInner -- 是 --> CheckOuter{"K, V 分块是否处理完毕?"}
    CheckOuter -- 否 --> OuterLoop
    CheckOuter -- 是 --> FinalWriteBack["将最终 O 归一化写回全局显存 HBM (结束!)"]
```

> **图 3**：外层沿 K/V 切块、内层沿 Q 切块，局部 $S_{ij}$ 与 Online Softmax 统计量都在 SRAM 内生成与更新，只有最终 $O$ 写回 HBM。

### 分块参数的物理对齐

设单个 SM 的共享内存容量为 $M_{\text{SRAM}}$（以 A100 为例，可配置到约 164KB）：

- 将 $K, V$ 切成 $B_c \times d$ 的块，$Q$ 切成 $B_r \times d$ 的块；
- 简化约束为 $4 \times (B_r + B_c) \times d \le M_{\text{SRAM}}$（单缓冲上界，实际实现常按多级流水线另算）；
- 数据在 SRAM 内以远高于 HBM 的带宽复用（A100 上片上聚合带宽约 19TB/s，HBM 约 2TB/s），避免每块都落盘。

---

## §5 反向传播为何宁可在片上重算也不回读显存

标准反向传播按链式法则求梯度，需要前向传播保存的激活值：

- 标准做法：前向把庞大的 $N \times N$ 矩阵 $P$ 存入显存，反向再读回；
- **FlashAttention 反向：不保存 $P$，只保存长度为 $O(N)$ 的统计量 $(m, \ell)$。**

```mermaid
flowchart LR
    subgraph StandardBackward["标准反向传播 (显存带宽受限)"]
        B_Read["从慢速 HBM 读取数十 GB 的完整矩阵 P"] --> B_Grad["计算梯度 dQ, dK, dV (受限于 2TB/s HBM 带宽)"]
    end

    subgraph FlashBackward["FlashAttention 就地重计算 (算力充沛)"]
        F_Read["从 HBM 仅读取 Q, K, V 与统计量 (m, l)"] --> F_Recompute["在片上 SRAM 重新执行 QK^T 重建 P (19TB/s)"]
        F_Recompute --> F_Grad["直接在片上完成梯度流转 (重算通常快于回读 HBM)"]
    end
```

> **图 4**：标准反向受制于回读数十 GB 的 $P$；FlashAttention 用保存的 $(m, \ell)$ 在片上重算 $P$，把压力从 HBM 带宽转回 Tensor Core 算力。

这是一个反直觉但可解释的结论：**在带宽受限的 GPU 上，重新算一遍矩阵乘法往往比把矩阵从全局显存读回来更快。** 原因不在算力绝对值，而在算力与带宽的比值——Tensor Core 的乘加相对廉价，HBM 往返相对昂贵。具体收益依序列长度、分块大小与缓存命中而定，不能直接外推为固定倍数。

---

## §6 可运行仿真：验证 Online Softmax 与全局 Softmax 的数值等价

下面的 C++20 程序用确定性小输入复现两件事：标准全局 Attention 的结果，以及分块 Online Softmax 的结果，并逐元素比对误差。它验证的是算法等价性，不代表真实 GPU 吞吐。

```cpp
#include <iostream>
#include <vector>
#include <cmath>
#include <cstdint>
#include <iomanip>
#include <cassert>
#include <algorithm>

// 不变量：标准全局 Attention 一次性持有完整 N×N 的 S 与 P
void standard_attention(
    const std::vector<float>& Q, // [N, d]
    const std::vector<float>& K, // [N, d]
    const std::vector<float>& V, // [N, d]
    std::vector<float>& O,       // [N, d]
    size_t N, size_t d
) {
    O.assign(N * d, 0.0f);
    std::vector<float> S(N * N, 0.0f);
    std::vector<float> P(N * N, 0.0f);
    float scale = 1.0f / std::sqrt(static_cast<float>(d));

    // 1. 计算 S = Q * K^T * scale
    for (size_t i = 0; i < N; ++i) {
        for (size_t j = 0; j < N; ++j) {
            float dot = 0.0f;
            for (size_t k = 0; k < d; ++k) {
                dot += Q[i * d + k] * K[j * d + k];
            }
            S[i * N + j] = dot * scale;
        }
    }

    // 2. 逐行计算全局 Safe Softmax: P = softmax(S)
    for (size_t i = 0; i < N; ++i) {
        float max_val = -1e9f;
        for (size_t j = 0; j < N; ++j) {
            max_val = std::max(max_val, S[i * N + j]);
        }

        float sum_exp = 0.0f;
        for (size_t j = 0; j < N; ++j) {
            P[i * N + j] = std::exp(S[i * N + j] - max_val);
            sum_exp += P[i * N + j];
        }

        for (size_t j = 0; j < N; ++j) {
            P[i * N + j] /= sum_exp;
        }
    }

    // 3. 计算 O = P * V
    for (size_t i = 0; i < N; ++i) {
        for (size_t k = 0; k < d; ++k) {
            float sum = 0.0f;
            for (size_t j = 0; j < N; ++j) {
                sum += P[i * N + j] * V[j * d + k];
            }
            O[i * d + k] = sum;
        }
    }
}

// 不变量：分块计算只维护 (m, l, O) 三个可增量更新的状态
void flash_attention_online(
    const std::vector<float>& Q, // [N, d]
    const std::vector<float>& K, // [N, d]
    const std::vector<float>& V, // [N, d]
    std::vector<float>& O,       // [N, d]
    size_t N, size_t d, size_t block_size
) {
    O.assign(N * d, 0.0f);
    float scale = 1.0f / std::sqrt(static_cast<float>(d));

    // 为每行保存运行时统计量: m (最大值), l (分母累加和)
    std::vector<float> m(N, -1e9f);
    std::vector<float> l(N, 0.0f);

    size_t num_blocks = (N + block_size - 1) / block_size;

    // 外层遍历 K, V 的分块
    for (size_t b_kv = 0; b_kv < num_blocks; ++b_kv) {
        size_t kv_start = b_kv * block_size;
        size_t kv_end = std::min(kv_start + block_size, N);

        // 内层遍历 Q 的分块 (此处简化为逐行处理以清晰展示状态转移)
        for (size_t i = 0; i < N; ++i) {
            float m_prev = m[i];
            float l_prev = l[i];

            // 1. 计算当前分块的局部点积 S_block = Q[i] * K[kv_start:kv_end]^T
            std::vector<float> S_block(kv_end - kv_start);
            float m_block = -1e9f;
            for (size_t j = kv_start; j < kv_end; ++j) {
                float dot = 0.0f;
                for (size_t k = 0; k < d; ++k) {
                    dot += Q[i * d + k] * K[j * d + k];
                }
                float val = dot * scale;
                S_block[j - kv_start] = val;
                m_block = std::max(m_block, val);
            }

            // 2. 核心数学步：计算新最大值与平滑因子
            float m_new = std::max(m_prev, m_block);
            float alpha = std::exp(m_prev - m_new); // 历史累加因最大值抬高而缩放
            float beta = std::exp(m_block - m_new);

            // 3. 计算本分块的局部指数和
            float l_block = 0.0f;
            for (size_t idx = 0; idx < S_block.size(); ++idx) {
                l_block += std::exp(S_block[idx] - m_block);
            }

            // 4. 增量更新分母: l_new = alpha * l_prev + beta * l_block
            float l_new = alpha * l_prev + beta * l_block;

            // 5. 增量重标度输出累加矩阵 O[i]:
            // O[i] = alpha * O[i] + sum(P_block * V_block)
            for (size_t k = 0; k < d; ++k) {
                float block_accum = 0.0f;
                for (size_t j = kv_start; j < kv_end; ++j) {
                    float p_ij = std::exp(S_block[j - kv_start] - m_new);
                    block_accum += p_ij * V[j * d + k];
                }
                O[i * d + k] = alpha * O[i * d + k] + block_accum;
            }

            // 更新状态
            m[i] = m_new;
            l[i] = l_new;
        }
    }

    // 6. 最终归一化：所有分块处理完后，整行除以最终分母 l_final
    for (size_t i = 0; i < N; ++i) {
        float inv_l = 1.0f / l[i];
        for (size_t k = 0; k < d; ++k) {
            O[i * d + k] *= inv_l;
        }
    }
}

int main() {
    std::cout << ">>> 启动 FlashAttention Online Softmax 数学等价仿真 <<<" << std::endl;

    const size_t N = 16;  // 序列长度 16
    const size_t d = 8;   // 维度 8
    const size_t block_size = 4; // 每次处理 4 个 Token 的 Tile

    // 生成确定性测试数据
    std::vector<float> Q(N * d), K(N * d), V(N * d);
    for (size_t i = 0; i < N * d; ++i) {
        Q[i] = static_cast<float>((i % 7) - 3) * 0.2f;
        K[i] = static_cast<float>((i % 5) - 2) * 0.3f;
        V[i] = static_cast<float>((i % 11) - 5) * 0.1f;
    }

    // 1. 标准 Attention 计算 (基准)
    std::vector<float> O_standard;
    standard_attention(Q, K, V, O_standard, N, d);

    // 2. FlashAttention 纯片上增量计算
    std::vector<float> O_flash;
    flash_attention_online(Q, K, V, O_flash, N, d, block_size);

    // 3. 逐元素比对数值误差
    float max_diff = 0.0f;
    for (size_t i = 0; i < N * d; ++i) {
        float diff = std::abs(O_standard[i] - O_flash[i]);
        max_diff = std::max(max_diff, diff);
    }

    std::cout << "\n[1] 验证结果:" << std::endl;
    std::cout << "  标准全局 Attention O[0][0] = " << O_standard[0] << std::endl;
    std::cout << "  FlashAttention 增量 O[0][0]  = " << O_flash[0] << std::endl;
    std::cout << "  全矩阵最大浮点绝对误差      = " << max_diff << " (阈值 < 1e-6)" << std::endl;

    // 不变量：两种实现只在浮点舍入上不同，误差应低于阈值
    assert(max_diff < 1e-6f);
    std::cout << "\n>>> 数值验证通过：分块 Online Softmax 与全局 Softmax 在容差内一致 <<<" << std::endl;

    return 0;
}
```

---

## 总结与重点回溯

FlashAttention 的关键不在把 $O(N^2)$ 写成 $O(N)$ 这一句口号，而在识别出瓶颈是 HBM 往返，并用 Online Softmax 把“必须看完全局才能归一化”的数学约束改写成可增量维护的递推。分块与重计算，都是这条主线的推论。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 瓶颈在 HBM 往返而非乘加次数 | 仅当算子处于 Memory-Bound；中间矩阵可驻留 SRAM 时收益收窄 | §1 | 图 1 |
| 分块必须解决 Softmax 全局依赖 | 依赖 Online Softmax 增量重标度；统计量合并不当会破坏等价 | §2、§3 | 图 2 |
| Online Softmax 与全局 Softmax 数值等价 | 需保持一致的重标度；浮点实现只差舍入误差 | §3 | 图 2、§6 仿真 |
| SRAM 分块决定能否避免 HBM 往返 | 需 $B_r, B_c, d$ 满足片上容量约束；块过小则并行度不足 | §4 | 图 3、容量公式 |
| 反向用重计算替代存储 | 需前向保存 $(m, \ell)$ 与 Q/K/V；重算成本随序列增长 | §5 | 图 4 |
| 显存从 $O(N^2)$ 降到 $O(N)$ | 仅针对注意力中间矩阵；模型权重与 KV 缓存另计 | §1、TL;DR | 图 1 |

---

## 参考资料

- Dao, T., et al. (2022). FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness. NeurIPS 2022.
- Dao, T. (2023). FlashAttention-2: Faster Attention with Better Parallelism and Work Partitioning. ICLR 2024.
- Milakov, M., & Gimelshein, N. (2018). Online normalizer calculation for softmax. arXiv:1805.02867.
- 站内关联：[大模型长会话淘汰策略：从全局 LRU 到 Head-Tail 注意力沉降](/writing/llm-15-context-eviction)
