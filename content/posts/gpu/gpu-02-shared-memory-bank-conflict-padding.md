---
title: "共享内存 Bank Conflict 破局 32 Banks 交叉寻址 Padding 填充与 Warp Shuffle"
description: "高性能计算与 GPU 算子工程第 2 篇：拆解 NVIDIA SM 片上共享内存的 32 Bank 交叉寻址模型，解释同址广播与同 Bank 不同字的串行化差异，推导 32×32 矩阵转置的 32 路冲突与 32×33 Padding 的错位消除机理，并给出基于寄存器交叉开关的 Warp Shuffle 归约与一个可运行的 C++20 冲突仿真器。"
publishedAt: "2026-10-25"
updatedAt: '2026-12-07'
tags: ["GPU", "CUDA", "共享内存", "BankConflict", "算子优化", "体系结构"]
series: "高性能计算与 GPU 算子工程：从 CUDA 核心到 Triton 极速编译"
category: "AI系统与高性能计算"
draft: false
featured: true
---

# 共享内存 Bank Conflict 破局 32 Banks 交叉寻址 Padding 填充与 Warp Shuffle

**TL;DR：** 共享内存不是「更快的全局内存」，而是一块由地址模 32 决定并行度的片上 SRAM。32 个 Bank、每个 4 字节；同一 Warp 访问同一 Bank 的不同字会串行化，访问同一地址则由硬件广播。矩阵转置的朴素写法会把 32 个线程压进同一 Bank；把行宽从 32 改成 33，就能用错位把冲突拆开。Warp Shuffle 进一步绕开共享内存，用寄存器交叉开关完成 Warp 内归约。

## 前言

GEMM 的瓶颈经常不在乘加，而在数据搬运。把分块搬进共享内存后，下一个问题立刻出现：同一个 Warp 的 32 个线程，能否在同一周期取到各自的数据？

答案由 Bank 映射决定。共享内存被切成 32 个 4 字节宽的 Bank；地址模 32 相同的访问会在同一 Bank 上排队。理解这条规则，才能解释为什么 32×32 的 tile 写入无冲突、列读取却 32 路冲突，以及为什么只多一列就能把冲突拆掉。

> **核心命题卡**
> - **核心问题**：共享内存的 Bank 映射如何把「同一 Warp 的并发访问」变成单周期直出、广播或串行化，以及如何在布局层面消除冲突？
> - **核心判断**：Bank 冲突不是容量问题，而是地址同余问题。只要同一 Warp 的 32 个地址在模 32 后仍覆盖 32 个不同 Bank，就能单周期完成；Padding 的本质是改变行步长，让列访问的模 32 结果重新成为双射。
> - **适用边界**：面向 32 位访问模式下的 NVIDIA 共享内存；64 位访问、不同 Bank 宽度或 AMD/Intel 的片上暂存器不直接套用本文数值。
> - **跳读索引**：共享内存定位 → §1；Bank 映射与三种模式 → §2；转置冲突与 Padding → §3；Warp Shuffle → §4；仿真复核 → §5；判据总表 → §末。

---

## §1 共享内存为何能打碎内存墙：软件可控的片上 SRAM

GEMM 的朴素实现会反复从 HBM 读取 A 的行与 B 的列，重复读取量随矩阵规模快速上升。分块（Tiling）把子矩阵搬进片上 SRAM，让同一份数据在 Block 内被复用多次。

```mermaid
flowchart LR
    subgraph NaiveGEMM["朴素 GEMM 算子 (严重受限于 HBM 带宽)"]
        N1["计算 C[i, j] 每个元素"] --> N2["必须从 HBM 重新读取 A 的整行与 B 的整列"]
        N2 --> N3["HBM 重复读取次数高达 O(N^3) (算力空转, 等待显存)"]
    end

    subgraph TiledGEMM["分块 Tiled GEMM (利用共享内存片上缓存)"]
        T1["将 A 与 B 切分为 32x32 分块 Tile"] --> T2["协同搬运至片上 Shared Memory (仅读 1 次 HBM)"]
        T2 --> T3["在片上以高带宽多次复用计算 (算力吞吐拉满)"]
    end
```

> **图 1**：朴素 GEMM 与 Tiled GEMM 的数据搬运差异——分块把 HBM 重复读取转成片上复用。

共享内存与 CPU 缓存的关键区别在控制权。CPU 的 L1/L2 由硬件自动管理，程序员只能间接影响命中率；CUDA 的 `__shared__` 是一块由程序员显式读写的 scratchpad。

| 维度 | 全局显存 HBM | 共享内存 SRAM |
| --- | --- | --- |
| 管理方式 | 硬件缓存与驱动管理 | 程序员显式 `__shared__` |
| 作用域 | 整个 Grid | 单个 Block |
| 延迟量级 | 数百个时钟周期 | 数十个时钟周期 |
| 带宽量级 | 数 TB/s | 数十 TB/s |
| 主要风险 | 合并度、缓存命中 | Bank 冲突、容量 |

> **表 1**：全局显存与共享内存的定位差异。表中数量级随架构与 SM 数量变化，具体数值以对应架构白皮书为准。

表里的「数十 TB/s」是整卡聚合带宽的数量级，不是单 SM 指标。共享内存的物理位置在 SM 内部，访问不需要经过 L2 与 HBM 控制器，所以延迟低一个数量级。

但共享内存不是免费扩容的。每个 SM 的片上 SRAM 容量有限，Block 占用越多，能同时驻留的 Block 越少。用共享内存换复用之前，要先确认占用率不会把延迟隐藏能力压垮。

## §2 Bank 映射为何由模 32 决定：同址广播与同 Bank 串行化

共享内存的并行度来自物理分行。32 个 Bank 可以同时输出 32 个 4 字节字；地址到 Bank 的映射是一条模运算。

```mermaid
flowchart LR
    subgraph SharedMemoryBanks["32 个独立物理 Banks (每个 Bank 宽 4 字节)"]
        B0["Bank 0<br/>Byte 0~3<br/>Byte 128~131"]
        B1["Bank 1<br/>Byte 4~7<br/>Byte 132~135"]
        B2["Bank 2<br/>Byte 8~11<br/>Byte 136~139"]
        B31["Bank 31<br/>Byte 124~127<br/>Byte 252~255"]
    end
```

> **图 2**：32 个 4 字节 Bank 的交叉寻址——连续字依次落到 Bank 0 到 Bank 31，第 32 个字回到 Bank 0。

在 32 位访问模式下，连续的 4 字节字（Word）依次循环映射到 32 个独立的 Bank 中：

$$\text{Bank Index} = \left( \frac{\text{Byte Address}}{4} \right) \pmod{32} = \text{Word Index} \pmod{32}$$

- 地址 `0x00 ~ 0x03`（Word 0）$\to$ **Bank 0**
- 地址 `0x04 ~ 0x07`（Word 1）$\to$ **Bank 1**
- 地址 `0x7C ~ 0x7F`（Word 31）$\to$ **Bank 31**
- 地址 `0x80 ~ 0x83`（Word 32）$\to$ **循环回到 Bank 0**

这条公式只描述 32 位访问模式。若一个线程一次读取 64 位或 128 位，硬件会把请求拆成多个 32 位字，Bank 映射与冲突阶数的计算方式随之变化。

| 硬件访存模式 | 发生条件 | 硬件处理行为 | 周期消耗与性能损耗 |
| :--- | :--- | :--- | :--- |
| **无冲突 (Conflict-Free)** | 32 个线程命中了 32 个**互不相同的 Bank** | 32 个 Bank 同时独立输出数据 | **单周期直出 (1 Cycle, 100% 性能)** |
| **多路广播 (Broadcast)** | 多个线程读取**同一个 Bank 内完全相同的内存地址** | 硬件单次读出后，广播总线分发给所有目标线程 | **单周期直出 (1 Cycle, 零性能损耗)** |
| **Bank 冲突 (Bank Conflict)** | 多个线程访问了**同一个 Bank 内不同的内存地址** | 硬件无法同时读取不同行，强制拆分串行化处理 | **N-Way Conflict (消耗 N 个周期, 带宽暴跌)** |

> **表 2**：共享内存的三种 Warp 访存模式。冲突只看「同 Bank 不同字」，同址访问属于广播，不产生串行化。

```mermaid
flowchart LR
    subgraph ConflictCase["2-Way Bank Conflict 冲突场景"]
        Th0["Thread 0: 访问 Word 0 (Bank 0)"]
        Th16["Thread 16: 访问 Word 32 (Bank 0)"]
        Th0 & Th16 --> B0_Real["Bank 0 (单读端口)"]
        B0_Real --> Ser["物理无法同时输出两处数据!<br/>强制时钟分步: 周期 1 读 Word 0, 周期 2 读 Word 32"]
    end
```

> **图 3**：2-Way Bank Conflict 的形成——两个 Lane 访问同一 Bank 的不同字，单读端口只能分两个周期输出。

冲突阶数（N-way conflict）等于同一 Bank 内被访问的不同字数的最大值。若一个 Bank 被 32 个 Lane 访问了 32 个不同字，就是 32-way；若 32 个 Lane 读同一个字，则是广播，仍然是 1 个周期。

广播是硬件免费提供的多播能力，但它只对完全相同地址生效。地址差一个字节，就不再是广播，而是同 Bank 不同字，必须串行。

## §3 朴素转置为何 32 路冲突：Padding 用 33 列错位拆开

矩阵转置是 Bank 冲突最典型的场景：写入按行，读取按列。一个 32×32 的 float tile 刚好覆盖 32 个 Bank，行写入是双射，列读取却全部撞在同一个 Bank。

```cpp
// 不变量：行宽 32 个 float，列访问时 32 个 Lane 的 Bank 编号都等于列号 y
__shared__ float tile[32][32];
```

在行写列读过程中：

1. **写入阶段（按行写入）**：线程 `i` 写入 `tile[threadIdx.y][threadIdx.x]`；同一行内 `threadIdx.x` 为 $0 \sim 31$，目标 Bank 为 $(y \times 32 + x) \pmod{32} = x \pmod{32}$，刚好依次命中 Bank $0 \sim 31$。
2. **读取阶段（按列读取）**：线程 `i` 读取 `tile[threadIdx.x][threadIdx.y]`；同一列内地址为 $(i \times 32 + y)$ 个 float，Bank 为 $(i \times 32 + y) \pmod{32} = y \pmod{32}$。
3. **结果**：32 个线程的 Bank 编号恒等于 $y$，全部挤在同一个 Bank 上，触发 32-Way Bank Conflict。

```mermaid
flowchart LR
    subgraph ConflictMatrix["朴素 32x32 数组: 列读取引发 32 线程同 Bank 撞车"]
        direction TB
        Row0["Row 0: [Bank 0, Bank 1, ..., Bank 31]"]
        Row1["Row 1: [Bank 0, Bank 1, ..., Bank 31]"]
        Row31["Row 31: [Bank 0, Bank 1, ..., Bank 31]"]
        ColRead["列读取第 0 列: 全部命中 Bank 0! (32-Way Conflict!)"]
        Row0 & Row1 & Row31 -.-> ColRead
    end

    subgraph PaddingMatrix["Padding 32x33 错位错开: 每行偏移 1 个 Bank"]
        direction TB
        PRow0["Row 0: [Bank 0 ~ Bank 31] + [Bank 0 (Pad)]"]
        PRow1["Row 1: [Bank 1 ~ Bank 31, Bank 0] + [Bank 1 (Pad)]"]
        PColRead["列读取第 0 列: 依次命中 Bank 0, Bank 1, Bank 2... Bank 31! (0 冲突!)"]
        PRow0 & PRow1 -.-> PColRead
    end
```

> **图 4**：32×32 tile 的列读取冲突与 32×33 Padding 的错位消除——行步长从 32 改成 33 后，列访问的 Bank 编号随行号平移。

这个结果不是「显存慢」，而是共享内存内部的端口竞争。数据就在片上，但 32 个请求排队等同一个 Bank 的读端口。原本 1 个周期的读取被拉成 32 个周期，吞吐降到理论峰值的 1/32，理论上损失约 96.9%。

破局方案是在每行末尾多声明一个无用的浮点数（Padding）：

```cpp
// 不变量：行宽 33 与 32 互质，列访问时 Bank 编号随行号平移，不再固定为 y
__shared__ float tile[32][33];
```

此时重新推导列读取的 Bank 分配：

- 线程 $i$ 访问元素 `tile[i][y]` 的逻辑偏移为 $(i \times 33 + y)$；
- Bank 为 $(i \times 33 + y) \pmod{32} = (i + y) \pmod{32}$；
- 当 $i$ 从 $0$ 变到 $31$ 时，Bank 依次为 $y, y+1, \dots, (y+31) \pmod{32}$，覆盖全部 32 个 Bank。

| 阶段 | 32×32 tile | 32×33 tile |
| --- | --- | --- |
| 行写入 Bank | $x \pmod{32}$，双射 | $(y + x) \pmod{32}$，双射 |
| 列读取 Bank | $y \pmod{32}$，32 路冲突 | $(i + y) \pmod{32}$，双射 |
| 额外容量 | 0 | 每 tile 多 32 个 float（128 B） |

> **表 3**：32×32 与 32×33 tile 的 Bank 映射对比。Padding 的代价是每行多一个 float，收益是把列读取从 32 个串行周期压回 1 个周期（理论上限）。

Padding 不是唯一解。也可以把 tile 改成一维数组并手动计算错位下标，或使用 XOR swizzle 让地址位参与 Bank 选择。选择哪种，取决于访存模式是否固定、以及是否需要兼容不同 Bank 宽度。

## §4 Warp Shuffle 为何能绕开共享内存：寄存器交叉开关

如果数据交换只发生在同一个 Warp 的 32 个 Lane 之间，共享内存并不是唯一通道。Volta 及之后的架构提供 Warp Shuffle 原语，直接通过寄存器交叉开关传递数据。

```mermaid
flowchart LR
    subgraph ShuffleTree["Warp 规约求和 (5 步树状折叠, 5 条 shuffle 指令)"]
        direction TB
        S1["Step 1: __shfl_down_sync(0xFFFFFFFF, val, 16) - 跨 16 步累加"]
        S2["Step 2: __shfl_down_sync(0xFFFFFFFF, val, 8)  - 跨 8 步累加"]
        S3["Step 3: __shfl_down_sync(0xFFFFFFFF, val, 4)  - 跨 4 步累加"]
        S4["Step 4: __shfl_down_sync(0xFFFFFFFF, val, 2)  - 跨 2 步累加"]
        S5["Step 5: __shfl_down_sync(0xFFFFFFFF, val, 1)  - 跨 1 步累加"]
        S1 --> S2 --> S3 --> S4 --> S5
        S5 --> Win["Lane 0 获得全部 32 线程的最终聚合和!"]
    end
```

> **图 5**：Warp 归约求和的 5 步树状折叠——每一步用 `__shfl_down_sync` 把相邻区间的部分和折半累加。

```cpp
__device__ inline float warp_reduce_sum(float val) {
    // 不变量：32 个 Lane 全部参与，掩码 0xFFFFFFFF 不得裁剪
    val += __shfl_down_sync(0xFFFFFFFF, val, 16);
    // 不变量：每步把参与区间折半，5 步后 Lane 0 覆盖全部 32 个值
    val += __shfl_down_sync(0xFFFFFFFF, val, 8);
    val += __shfl_down_sync(0xFFFFFFFF, val, 4);
    val += __shfl_down_sync(0xFFFFFFFF, val, 2);
    val += __shfl_down_sync(0xFFFFFFFF, val, 1);
    return val; // 不变量：仅 Lane 0 持有完整归约结果
}
```

- **零共享内存配额**：不分配 `__shared__` 数组，片上 SRAM 留给数据分块。
- **零 `__syncthreads()`**：Warp 内指令隐式同步；跨 Warp 仍需共享内存或协作组。
- **5 条 shuffle 指令**：完成 $\log_2(32) = 5$ 步折叠；这是指令数，不是端到端延迟。

最后一条边界很重要：Shuffle 只解决 Warp 内通信。如果归约要跨 Block 或跨 Warp，仍然需要共享内存、协作组或全局内存。把 Warp 级原语当成万能替代，会在跨 Warp 场景下写出错误结果。

## §5 如何用确定性仿真复核冲突阶数

下面的 C++20 程序模拟 32 Bank 控制器：把每个 Lane 的字节地址换算成 `(bank, word)`，统计同一 Bank 内不同字的数量。它验证的是地址映射，不是硬件吞吐。

- **朴素转置列读**：`(lane * 32 + 0) * 4`，预期 32-way。
- **Padding 后**：`(lane * 33 + 0) * 4`，预期 1-way。
- **全广播**：所有 Lane 读地址 0，预期 1 个周期加 31 个广播 Lane。

```cpp
#include <iostream>
#include <vector>
#include <cstdint>
#include <iomanip>
#include <cassert>
#include <map>

// 模拟 GPU 共享内存 32 Banks 控制器
class SharedMemoryBankSimulator {
public:
    // 不变量：32 个 Bank 并行输出，Bank 编号由字号模 32 决定
    static constexpr uint32_t kNumBanks = 32;
    static constexpr uint32_t kBankWidthBytes = 4; // 32 位访问模式 (每个 Bank 4 字节)

    struct AccessProfile {
        uint32_t max_conflicts;     // 最大单 Bank 冲突阶数 (N-way)
        uint32_t broadcast_lanes;   // 命中了硬件广播的线程数
        uint32_t cycles_consumed;   // 硬件实际消耗的时钟周期
    };

    // 针对一个 Warp (32 线程) 的访问地址模式进行仲裁仿真
    template <typename AddressFunc>
    static AccessProfile evaluate_warp_access(AddressFunc&& addr_func) {
        // bank_id -> (word_offset -> count_of_threads)
        std::map<uint32_t, std::map<uint32_t, uint32_t>> bank_access_map;

        for (uint32_t lane = 0; lane < 32; ++lane) {
            uint32_t byte_addr = addr_func(lane);
            uint32_t word_addr = byte_addr / kBankWidthBytes;
            uint32_t bank_id = word_addr % kNumBanks;

            bank_access_map[bank_id][word_addr]++;
        }

        uint32_t max_conflicts = 1;
        uint32_t broadcast_count = 0;

        for (const auto& [bank_id, words] : bank_access_map) {
            // 不变量：同一 Bank 内不同 word 才构成冲突；同 word 多 Lane 属于广播
            uint32_t distinct_words = words.size();
            if (distinct_words > max_conflicts) {
                max_conflicts = distinct_words;
            }

            // 若某个 word 被多于 1 个线程读取，属于硬件广播
            for (const auto& [word_addr, count] : words) {
                if (count > 1) {
                    broadcast_count += (count - 1);
                }
            }
        }

        return {
            .max_conflicts = max_conflicts,
            .broadcast_lanes = broadcast_count,
            // 不变量：硬件按最大冲突阶数串行，1-way 即单周期直出
            .cycles_consumed = max_conflicts
        };
    }
};

int main() {
    std::cout << ">>> 启动 GPU 共享内存 32 Banks 交叉寻址与冲突仿真 <<<" << std::endl;

    // 1. 模拟朴素 32x32 矩阵转置列读取: tile[lane][0] (每行 32 个 float)
    std::cout << "\n---------------- [场景 1: 朴素 32x32 转置列读取] ----------------" << std::endl;
    auto res_naive = SharedMemoryBankSimulator::evaluate_warp_access([](uint32_t lane) {
        // 不变量：tile[lane][0] 的字节地址 = (lane * 32 + 0) * 4
        return (lane * 32 + 0) * 4;
    });

    std::cout << "硬件检测最大 Bank 冲突阶数: " << res_naive.max_conflicts << "-Way Conflict!" << std::endl;
    std::cout << "硬件仲裁消耗执行时钟周期 : " << res_naive.cycles_consumed << " 周期 (严重串行排队!)" << std::endl;
    std::cout << "相对理论峰值带宽效率     : " << (1.0 / res_naive.cycles_consumed) * 100.0 << " %" << std::endl;
    assert(res_naive.max_conflicts == 32);

    // 2. 模拟 Padding 优化后的 32x33 矩阵转置列读取: tile[lane][0] (每行 33 个 float)
    std::cout << "\n---------------- [场景 2: Padding 错位 32x33 优化] ----------------" << std::endl;
    auto res_padded = SharedMemoryBankSimulator::evaluate_warp_access([](uint32_t lane) {
        // 不变量：tile[lane][0] 的字节地址 = (lane * 33 + 0) * 4
        return (lane * 33 + 0) * 4;
    });

    std::cout << "硬件检测最大 Bank 冲突阶数: " << res_padded.max_conflicts << "-Way Conflict!" << std::endl;
    std::cout << "硬件仲裁消耗执行时钟周期 : " << res_padded.cycles_consumed << " 周期 (100% 单周期直出!)" << std::endl;
    std::cout << "相对理论峰值带宽效率     : " << (1.0 / res_padded.cycles_consumed) * 100.0 << " %" << std::endl;
    assert(res_padded.max_conflicts == 1);

    // 3. 模拟全 Warp 广播读取同一地址: 32 个线程同时读取 tile[0][0]
    std::cout << "\n---------------- [场景 3: 多线程全量硬件广播] ----------------" << std::endl;
    auto res_broadcast = SharedMemoryBankSimulator::evaluate_warp_access([](uint32_t) {
        return 0; // 全读地址 0
    });

    std::cout << "硬件检测最大 Bank 冲突阶数: " << res_broadcast.max_conflicts << "-Way (非冲突)" << std::endl;
    std::cout << "命中了多路广播的线程数   : " << res_broadcast.broadcast_lanes << " 线程" << std::endl;
    std::cout << "硬件仲裁消耗执行时钟周期 : " << res_broadcast.cycles_consumed << " 周期 (单周期广播完成!)" << std::endl;
    assert(res_broadcast.cycles_consumed == 1);

    std::cout << "\n>>> 仿真通过：Padding 技巧成功将 32-Way 致命冲突降维消除为 1 周期直出！ <<<" << std::endl;

    return 0;
}
```

| 场景 | 地址模式 | 期望冲突阶数 | 硬件行为 |
| --- | --- | --- | --- |
| 朴素 32×32 列读 | `(lane*32)*4` | 32-way | 32 个周期串行 |
| Padding 32×33 列读 | `(lane*33)*4` | 1-way | 1 个周期直出 |
| 全 Warp 广播 | `0` | 1-way | 1 个周期广播 |

> **表 4**：三个仿真场景的预期结果。冲突阶数只由地址映射决定，与数据内容无关。

仿真器没有建模 L2、DRAM 行缓冲、Warp 调度和真实端口时序。它能提前发现「地址写错」这类结构性问题，但不能替代 `ncu` 的 shared memory bank conflict 计数器。

## 总结与重点回溯

共享内存的性能模型可以压缩成一条：Bank 编号等于字号模 32，冲突只发生在同 Bank 的不同字。广播是免费的多播，Padding 是改变行步长让列访问重新成为双射。

把这条模型带进算子设计，矩阵转置、GEMM 分块和 Warp 归约的布局选择就不再靠试错：先算 Bank 映射，再决定是否 Padding，最后才考虑 Shuffle 或跨 Warp 方案。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| Bank 编号等于字号模 32，冲突只看同 Bank 不同字 | 32 位访问模式；64 位或不同 Bank 宽度需重算 | §2 | 图 2、表 2 |
| 同址访问属于硬件广播，不产生串行化 | 所有 Lane 必须读完全相同的字；差一个字节即冲突 | §2 | 图 3、表 2 |
| 32×32 tile 的列读取是 32-way 冲突 | 行步长是 32 个 float 的整数倍时成立 | §3 | 图 4 |
| 32×33 Padding 用 128B 额外容量换 1 周期直出 | 行步长 33 与 32 互质；需接受每 tile 多 32 个 float | §3 | 图 4、表 3 |
| Warp Shuffle 用寄存器交叉开关替代共享内存 | 只解决 Warp 内通信；跨 Warp 仍需共享内存或协作组 | §4 | 图 5、归约代码 |
| 仿真只验证地址映射与冲突阶数，不代表硬件吞吐 | 未建模 L2、调度、端口时序与 DRAM 行缓冲 | §5 | 表 4、C++ 仿真 |

---

## 参考资料

- NVIDIA Corporation: CUDA C++ Programming Guide — Shared Memory、Bank Conflicts 与 Warp Shuffle：<https://docs.nvidia.com/cuda/cuda-c-programming-guide/>
- NVIDIA Corporation: Parallel Thread Execution (PTX) ISA Reference — `shfl.sync` 语义与 Warp 级数据交换：<https://docs.nvidia.com/cuda/parallel-thread-execution/>
- Harris, M. (2007). *Optimizing Parallel Reduction in CUDA*. NVIDIA Developer Technology.
- NVIDIA Developer Blog: Using Shared Memory in CUDA C/C++：<https://developer.nvidia.com/blog/using-shared-memory-cuda-cc/>
- 站内关联：[SIMT 微架构与合并访存：从 32 线程 Warp 到 128 字节事务](/writing/gpu-01-cuda-warp-divergence-memory-coalescing)
