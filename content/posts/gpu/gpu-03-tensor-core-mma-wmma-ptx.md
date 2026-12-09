---
title: "Tensor Core 硬件微架构与 MMA 指令 从 WMMA API 到 PTX 内联汇编"
description: "高性能计算与 GPU 算子工程第 3 篇：深入现代大模型算力心脏——NVIDIA Tensor Core 张量核心硬件微架构。对比传统标量 CUDA Core 的单周期 FMA 计算，推导 Tensor Core 矩阵乘累加（MMA: D = A × B + C）的物理本质；梳理从 Volta 到 Hopper 四代张量核心演进（FP16/TF32/FP8 与 2:4 结构化稀疏）；详解 CUDA C++ WMMA 协作接口与底层 PTX 裸汇编 mma.sync 寄存器重映射，并剖析 Ampere 硬件级 cp.async 绕过寄存器直通异步数据搬运。"
publishedAt: "2026-10-26"
updatedAt: '2026-12-07'
tags: ["GPU", "CUDA", "TensorCore", "MMA", "PTX", "矩阵乘法", "算子优化"]
series: "高性能计算与 GPU 算子工程：从 CUDA 核心到 Triton 极速编译"
category: "AI系统与高性能计算"
draft: false
featured: true
---

# Tensor Core 硬件微架构与 MMA 指令 从 WMMA API 到 PTX 内联汇编

**TL;DR：** 大模型的密集 GEMM 把通用标量 **CUDA Core** 顶到吞吐上限。自 2017 年 Volta 起，**Tensor Core** 让整个 Warp 协作执行一次矩阵乘累加（MMA），把矩阵算力密度抬升到标量路径的数倍以上。本文拆解其硬件流水线与四代微架构演化，再落到 `nvcuda::wmma` 封装与 PTX `mma.sync` 的寄存器级控制，最后用 Ampere `cp.async` 构建绕过寄存器的异步流水线。

## 前言

在大模型与 Transformer 的算力竞赛里，通用标量 **CUDA Core** 很快撞上吞吐上限：每个周期、每个线程只能完成一次 $a \times b + c$ 的标量乘累加。骨干是千亿参数级别的密集 GEMM，标量路径的指令发射与数据复用都撑不起所需的矩阵吞吐。

2017 年 Volta 引入的 **Tensor Core（张量核心）**，把矩阵乘累加（Matrix Multiply-Accumulate, MMA）直接固化进硅片：整个 Warp（32 线程）作为一个协同单元，几个流水线周期内完成一个小矩阵块的点积。本文追问的是它的物理边界与可编程接口——上层库为什么能跑满、C++ 封装为何在极致优化时产生冗余寄存器重排，以及如何用 PTX `mma.sync` 与 `cp.async` 把控制权收回到寄存器级。

> **核心命题卡**
> - **核心问题**：Tensor Core 凭什么把矩阵乘的算力密度抬到标量 CUDA Core 之上，而要充分榨干它又必须一路下探到哪一层抽象？
> - **核心判断**：硬件把点积阵列做成固定微架构，接口由此呈三层递进——库黑盒 → WMMA C++ 封装 → PTX 寄存器级指令；越往下越能消除编译器无法理解的寄存器绑定与中转开销。
> - **适用边界**：面向 NVIDIA Volta 及之后的张量核心与 FP16/TF32/FP8 MMA；AMD Matrix Core、纯整数推理与非矩阵算子不在讨论范围。
> - **跳读索引**：算力密度代沟 → §1；四代微架构演进 → §2；三层编程范式 → §3；PTX `mma.sync` 剖析 → §4；`cp.async` 异步流水线 → §5；可运行仿真 → §6；总结反查 → §末。

---

## §1 算力密度为何发生代际跃迁：标量 FMA 与矩阵点积阵列的分界

要理解大模型训练为什么依赖专用 GPU，先看硅片上计算密度的代际差别。同一条数据通路上，标量路径与矩阵路径的指令形态完全不同。

```mermaid
flowchart LR
    subgraph StandardCUDACore["标量 CUDA Core (通用标量运算)"]
        S1["Thread 0 执行标量乘加: c += a * b"]
        S2["Thread 1 执行标量乘加: c += a * b"]
        S3["单周期单线程产出 1 次 FMA (2 FLOPs)"]
    end

    subgraph TensorCoreArch["Tensor Core (专用矩阵计算微架构)"]
        Warp["整个 Warp (32 线程) 作为一个协同整体"]
        InputA["矩阵分片 A (16x16 FP16)"]
        InputB["矩阵分片 B (16x16 FP16)"]
        AccC["累加矩阵 C (16x16 FP32)"]

        Warp & InputA & InputB & AccC --> MMA["硬件硬连线点积阵列 D = A × B + C"]
        MMA --> Output["单次 MMA 指令完成 16×16×16 = 4096 次乘加 (8192 FLOPs!)"]
    end
```

> **图 1**：标量 CUDA Core 以单线程 FMA 为粒度，Tensor Core 以整个 Warp 协作的矩阵点积阵列为粒度——差异不在时钟频率，而在单条指令覆盖的乘加数量。

标量 CUDA Core 的模型很朴素：一个 Warp 的 32 个线程各自在一个周期完成一次 $c \leftarrow a \times b + c$，合计 64 次浮点运算。它的指令发射与寄存器带宽，天然撑不起密集矩阵。

### 单条指令覆盖的乘加数量决定了算力密度

- **传统 CUDA Core**：32 个线程各自计算 1 次标量乘加，一个 Warp 单周期产出 $32 \times 2 = 64$ 次浮点操作；
- **Tensor Core**：一个 SM 内的张量阵列接收整个 Warp 传入的两个 $16 \times 16$ 分片，在硬连线点积网络中执行矩阵乘累加：
  $$\text{FLOPs} = 2 \times M \times N \times K = 2 \times 16 \times 16 \times 16 = 8{,}192 \text{ FLOPs}$$
- **算力密度由此跃迁**：同一代工艺下，一旦算子跑在 Tensor Core 上，单位周期与单位面积的矩阵吞吐会比标量路径高出一个数量级区间；具体倍数随架构代际、精度与矩阵形状变化，不能跨代直接外推。

---

## §2 四代 Tensor Core 解决了什么约束：精度下沉与结构化稀疏

从 Volta 到 Hopper，Tensor Core 的演进主线不是单纯堆算力，而是不断放宽“输入精度”和“权重密度”这两个约束。

| GPU 架构与代表型号 | 核心支持的数据类型 | 关键微架构创新与特性 |
| :--- | :--- | :--- |
| **Volta (V100)** | FP16 输入, FP32/FP16 累加 | 第一代张量核心，引入 $16 \times 16 \times 16$ 基础 MMA 指令 |
| **Turing (T4/RTX 2080)** | INT8, INT4, 二进制 (1-bit) | 引入低比特整数支持，服务量化推理 |
| **Ampere (A100)** | **TF32 (TensorFloat-32)**, BF16, INT8 | **2:4 结构化稀疏（Sparse MMA，理论吞吐约翻倍）**、`cp.async` 硬件异步拷贝 |
| **Hopper (H100)** | **FP8 (E4M3, E5M2)**, FP16, BF16 | **Transformer Engine（动态精度自适应）**、TMA（张量内存加速器）、异步分布式共享内存 |

> **表 1**：四代张量核心沿“更低精度输入 + 更高有效吞吐”演进；稀疏与低比特都以牺牲数值精度或权重密度为代价，收益取决于任务能否容忍这种损失。

表里最值得关注的是 Ampere 的 2:4 结构化稀疏与 Hopper 的 FP8：前者让硬件在权重满足每 4 个元素最多 2 个非零时跳过一半乘加，后者把数值动态范围压到 8 位以换取吞吐。

```mermaid
flowchart LR
    subgraph Sparsity["Ampere 2:4 结构化稀疏 (Structured Sparsity)"]
        Dense["密集权重矩阵: [0.5, 0.0, 1.2, 0.0]"] --> Compress["硬件提取非零项: [0.5, 1.2] + 2 位索引元数据"]
        Compress --> SparseTC["稀疏 Tensor Core: 计算周期减半, 吞吐暴增 2x!"]
    end
```

> **图 2**：2:4 结构化稀疏把“跳过零元”变成硬件可执行的固定模式，理想情况下理论吞吐约翻倍；前提是权重能被裁剪到满足该稀疏率，否则稀疏路径无法启用。

---

## §3 编程范式为何分三层：库黑盒、WMMA 封装与裸 PTX 的代价梯度

在 CUDA 软件栈里，使用 Tensor Core 有三个层级，越往下控制力越强、开发成本也越高。

```mermaid
flowchart LR
    L1["Level 1: cuBLAS / CUTLASS (高度封装, 库函数黑盒)"]
    L2["Level 2: CUDA C++ WMMA API (nvcuda::wmma 命名空间)"]
    L3["Level 3: PTX 内联汇编 mma.sync (裸金属寄存器直接控制, 极致性能)"]

    L1 -->|剥开封装| L2
    L2 -->|深入汇编底座| L3
```

> **图 3**：三层抽象的共同终点都是 `mma.sync` 硬件指令，差别在于谁负责寄存器分配与数据搬运——库、编译器，还是工程师本人。

### WMMA 用 Warp 协作接口换取可读性

NVIDIA 在 `<mma.h>` 中提供面向 Warp 协作的抽象：

- `wmma::fragment`：容纳局部矩阵片段的模板结构体；
- `wmma::load_matrix_sync`：从全局或共享内存协作加载矩阵；
- `wmma::mma_sync`：下发 Tensor Core 矩阵乘累加；
- `wmma::store_matrix_sync`：把累加结果写回共享或全局内存。

```cpp
#include <mma.h>
using namespace nvcuda;

// 不变量：整个 Warp 协作持有一个 16x16x16 分片，单线程不独立拥有矩阵
__global__ void wmma_gemm_kernel(const half* A, const half* B, float* C, int M, int N, int K) {
    // 三个 fragment 分别对应 A、B 与累加器，形状由模板参数固定
    wmma::fragment<wmma::matrix_a, 16, 16, 16, half, wmma::row_major> a_frag;
    wmma::fragment<wmma::matrix_b, 16, 16, 16, half, wmma::col_major> b_frag;
    wmma::fragment<wmma::accumulator, 16, 16, 16, float> c_frag;

    // 不变量：累加器初值为 0，后续每次 mma_sync 都累加到同一 fragment
    wmma::fill_fragment(c_frag, 0.0f);

    // 沿 K 维度按 16 分块，每轮把一整块累加进 c_frag
    for (int k_step = 0; k_step < K; k_step += 16) {
        // 不变量：load 是 Warp 级协作操作，所有 lane 必须共同执行
        wmma::load_matrix_sync(a_frag, A + k_step, K);
        wmma::load_matrix_sync(b_frag, B + k_step, K);

        // 硬件 Tensor Core 执行 D = A * B + C（C 即 c_frag）
        wmma::mma_sync(c_frag, a_frag, b_frag, c_frag);
    }

    // 不变量：store 前 c_frag 已包含完整 K 维累加结果
    wmma::store_matrix_sync(C, c_frag, N, wmma::mem_row_major);
}
```

### 追求极致时为何仍要下探 PTX

WMMA 语法友好，但在超大规模生产模型里，核心团队常绕开它直接写 **PTX 内联汇编**，原因有两点：

1. **消除寄存器冗余重排**：WMMA 的抽象让编译器难以准确把握寄存器与 Lane 的物理绑定，中间可能生成多余的 `__shfl` 洗牌与回溢（Spill）；
2. **精细化控制寄存器复用**：PTX 允许把特定 32 位寄存器直接绑定到硬件四元组（Quad），从而最大化指令级并行（ILP）。

---

## §4 PTX `mma.sync` 如何把 Warp 寄存器拼成虚拟矩阵

PTX ISA 里最核心的 MMA 指令原型如下，操作数全部落在每个线程的寄存器上：

```text
// 不变量：D/C 为每线程 4 个 32 位累加寄存器，A 为 4 个、B 为 2 个 32 位输入寄存器
mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32
    {%0, %1, %2, %3},           // 目标累加寄存器 D (4 个 32 位 float)
    {%4, %5, %6, %7},           // 输入矩阵 A (4 个 32 位寄存器，含 8 个 half)
    {%8, %9},                   // 输入矩阵 B (2 个 32 位寄存器，含 4 个 half)
    {%10, %11, %12, %13};       // 输入累加寄存器 C (4 个 32 位 float)
```

```mermaid
flowchart LR
    subgraph PTXMMAFormat["PTX m16n8k16 硬件寄存器映射分布"]
        direction TB
        L0["Lane 0~3: 分别持有矩阵 A 的第 0~3 行与矩阵 B 的对应列"]
        L4["Lane 4~7: 分别持有矩阵 A 的第 4~7 行..."]
        L31["Lane 28~31: 分别持有矩阵 A 的第 12~15 行..."]
        L0 & L4 & L31 --> Exec["32 个 Lane 的物理寄存器在芯片内部并联输入点积网络!"]
    end
```

> **图 4**：`m16n8k16` 的操作数布局把一块矩阵拆给 32 个 Lane 的物理寄存器；拼装发生在硬件阵列内部，线程之间没有显式的共享内存交换。

执行 `mma.sync.aligned.m16n8k16` 时，32 个线程各自贡献一小片寄存器，合起来才拼成完整的矩阵块：

- 每个线程只持有 4 个 32 位累加寄存器，输入侧是 8 个 FP16 值；
- 硬件在固定流水线周期内完成这块矩阵乘加，并把 4 个 FP32 结果写回每个线程的累加寄存器；
- 寄存器布局由指令形状唯一决定，写错 Lane 映射不会报错，只会静默算错。

---

## §5 `cp.async` 为何能绕过寄存器：异步 DMA 与双缓冲的物理账

传统 CUDA 算子把数据从全局显存搬到共享内存，必须经过通用寄存器中转：

$$\text{Global Memory} \xrightarrow{\text{LDG 指令}} \text{Register File (通用寄存器)} \xrightarrow{\text{STS 指令}} \text{Shared Memory}$$

这条路径有两个副作用：

1. **占用通用寄存器**：每个线程都要分配临时寄存器倒手数据，直接压低 SM 的活跃 Warp 数（Occupancy）；
2. **消耗发射槽位**：必须发射读、写两条指令。

```mermaid
flowchart LR
    subgraph TraditionalCopy["传统内存中转 (消耗通用寄存器堆)"]
        G1["Global HBM"] -->|LDG| R1["通用寄存器堆 (Register File 产生压力!)"]
        R1 -->|STS| S1["Shared Memory"]
    end

    subgraph AsyncCpAsync["Ampere cp.async 硬件异步直通 (绕过通用寄存器)"]
        G2["Global HBM"] == 硬件异步 DMA 专用通道直投 (0 寄存器占用!) ==> S2["Shared Memory"]
        Calc["Tensor Core 同时在后台计算上一轮数据 (双缓冲计算与传输重叠!)"]
    end
```

> **图 5**：`cp.async` 把“全局 → 共享”的搬运下沉为专用 DMA 通道，寄存器堆不再参与中转，计算与搬运得以在时间上重叠。

### 双缓冲把访存延迟藏进计算阴影

Ampere 在 SM 内集成了专用异步拷贝引擎：

- 单条 `cp.async.cg.shared.global` 指令直接发起全局内存到共享内存的 DMA；
- 全程不经过通用寄存器堆；
- 配合多级软件流水线（Double / Multi-stage Pipelining）：
  - Tensor Core 计算 **Tile $k$** 时；
  - 异步引擎并行搬运 **Tile $k+1$**；
  - 访存延迟被尽量隐藏在计算之后；但能否完全隐藏取决于分块大小与带宽配比，不能无条件宣称 100%。

---

## §6 可运行仿真：用确定性模型验证 MMA 与双缓冲流水线

下面的 C++20 程序不依赖 GPU，只用确定性小矩阵复现两件事：一次 $16 \times 16 \times 16$ MMA 的数值结果，以及双缓冲流水线的推进顺序。它属于模型级验证，不代表真实硬件吞吐。

```cpp
#include <iostream>
#include <vector>
#include <cstdint>
#include <iomanip>
#include <cmath>
#include <cassert>

// 不变量：一个 Warp 协作完成一块 16x16x16 的 MMA，D = A*B + C
class TensorCoreWarpExecutor {
public:
    static constexpr size_t M = 16;
    static constexpr size_t N = 16;
    static constexpr size_t K = 16;

    // 模拟单个 Warp 协作执行 m16n16k16 MMA 运算
    // D = A * B + C
    static void mma_sync_m16n16k16(
        const std::vector<float>& A, // 16x16 (Row-major)
        const std::vector<float>& B, // 16x16 (Col-major)
        const std::vector<float>& C, // 16x16 (Accumulator)
        std::vector<float>& D        // 16x16 (Output)
    ) {
        // 不变量：A/B/C 的尺寸必须与 MMA 形状严格一致
        assert(A.size() == M * K);
        assert(B.size() == K * N);
        assert(C.size() == M * N);

        D.assign(M * N, 0.0f);

        // 模拟硬件物理点积阵列的瞬时点积
        for (size_t i = 0; i < M; ++i) {
            for (size_t j = 0; j < N; ++j) {
                float sum = C[i * N + j];
                for (size_t k = 0; k < K; ++k) {
                    sum += A[i * K + k] * B[j * K + k]; // B 按列优先读取
                }
                D[i * N + j] = sum;
            }
        }
    }
};

// 不变量：双缓冲下每一步只计算当前 buffer，同时预取下一块
class FastGemmEngine {
public:
    static void execute_double_buffered_gemm(size_t total_k_steps) {
        std::cout << "========== [Ampere cp.async 双缓冲流水线仿真] ==========" << std::endl;
        std::cout << "总 K 步长迭代次数: " << total_k_steps << " (每步处理 16 维)" << std::endl;

        // 阶段 0: 预热流水线 - 异步预取 Tile 0
        std::cout << "[Cycle 0] 发起 cp.async 预取 Tile 0 到 Shared Memory [Buffer 0] (零寄存器开销)" << std::endl;

        // 迭代主循环: 计算 Tile k 的同时异步拉取 Tile k+1
        for (size_t step = 0; step < total_k_steps; ++step) {
            size_t curr_buf = step % 2;
            size_t next_buf = (step + 1) % 2;

            std::cout << "\n[Step " << step << " 流水线重叠状态]:" << std::endl;
            if (step + 1 < total_k_steps) {
                std::cout << "  ├─ 硬件 DMA 引擎: 执行 cp.async 拉取 Tile " << (step + 1)
                          << " -> Shared Memory [Buffer " << next_buf << "]" << std::endl;
            } else {
                std::cout << "  ├─ 硬件 DMA 引擎: 流水线排空 (Drain)" << std::endl;
            }

            std::cout << "  └─ Tensor Core 阵列: 并行计算 Tile " << step
                      << " (基于 Buffer " << curr_buf << ") - 执行 4096 次乘累加!" << std::endl;
        }

        std::cout << "\n>>> 流水线全流程推进完成：计算与访存按双缓冲顺序交错 <<<" << std::endl;
    }
};

int main() {
    std::cout << ">>> 启动 Tensor Core 硬件微架构与异步流水线仿真 <<<" << std::endl;

    // 1. 模拟执行一次小矩阵 MMA 运算
    std::vector<float> A(256, 1.0f); // 16x16 全 1 矩阵
    std::vector<float> B(256, 2.0f); // 16x16 全 2 矩阵
    std::vector<float> C(256, 0.0f); // 初始累加器为 0
    std::vector<float> D;

    TensorCoreWarpExecutor::mma_sync_m16n16k16(A, B, C, D);

    // 不变量：全 1 × 全 2 的 16 维点积结果恒为 32.0
    std::cout << "\n[1] 16x16x16 Tensor Core MMA 验证结果:" << std::endl;
    std::cout << "  D[0][0] = " << D[0] << " (预期 32.0, 校验: "
              << (D[0] == 32.0f ? "PASS" : "FAIL") << ")" << std::endl;
    assert(D[0] == 32.0f);

    // 2. 模拟 Ampere 双缓冲异步流水线推进
    FastGemmEngine::execute_double_buffered_gemm(4);

    return 0;
}
```

---

## 总结与重点回溯

Tensor Core 的算力跃迁，来自把“矩阵乘累加”从指令序列固化成硬件点积阵列。理解这一点后，三层编程范式的选择就变成了一道代价分配题：用抽象换取开发效率，还是用寄存器控制换取确定性性能。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 单条 MMA 覆盖的乘加数量决定算力密度 | 需矩阵形状与精度匹配硬件 MMA 粒度；不匹配时收益下降 | §1 | 图 1 |
| 低精度与结构化稀疏换取吞吐 | 需权重满足 2:4 稀疏率或精度可降到 FP8；精度敏感任务不适用 | §2 | 表 1、图 2 |
| 抽象层级越低下，控制力越强、成本越高 | 需团队具备 PTX 与寄存器分配能力；普通算子用 WMMA 更稳 | §3 | 图 3、WMMA 代码 |
| PTX `mma.sync` 把 Warp 寄存器拼成虚拟矩阵 | 依赖固定操作数布局与 Lane 映射；布局错位会静默算错 | §4 | 图 4、PTX 原型 |
| `cp.async` 绕过寄存器需配合双缓冲 | 依赖分块大小与带宽配比；不能无条件宣称延迟全隐藏 | §5 | 图 5 |
| 仿真只验证模型方向，不代表硬件吞吐 | 确定性小矩阵可验数值与顺序，不能外推生产性能 | §6 | C++ 仿真 |

---

## 参考资料

- NVIDIA Corporation: Tensor Cores Architecture & Programming (Volta, Ampere, Hopper): <https://www.nvidia.com/en-us/data-center/tensor-cores/>
- NVIDIA PTX ISA: Matrix Multiply and Accumulate (MMA) Instructions (`mma.sync`).
- CUTLASS: Fast Linear Algebra Operations in CUDA C++: <https://github.com/NVIDIA/cutlass>
- 站内关联：[LLM Token 经济学：长上下文、KV Cache 命中与真实账单分析](/writing/llm-token-economics)
