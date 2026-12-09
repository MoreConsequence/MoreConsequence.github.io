---
title: "SIMT 微架构与合并访存 从 32 线程 Warp 到 128 字节事务"
description: "高性能计算与 GPU 算子工程第 1 篇：从 CPU 与 GPU 的晶体管预算差异出发，拆解 SIMT 执行模型、32 线程 Warp 的单 PC 约束、分支分歧的执行掩码与谓词化消除，以及全局显存按缓存行与扇区结算的合并访问规则。文末用一个可运行的 C++20 仿真器复核分歧效率与事务膨胀。"
publishedAt: "2026-10-24"
updatedAt: '2026-12-07'
tags: ["GPU", "CUDA", "SIMT", "算子工程", "高性能计算", "体系结构"]
series: "高性能计算与 GPU 算子工程：从 CUDA 核心到 Triton 极速编译"
category: "AI系统与高性能计算"
draft: false
featured: true
---

# SIMT 微架构与合并访存 从 32 线程 Warp 到 128 字节事务

**TL;DR：** GPU 不是放大版多核 CPU。它把晶体管预算押在吞吐上：一个 Warp 固定 32 个线程并共享同一程序计数器；一次访存按缓存行或扇区结算事务。两条物理约束决定了多数 CUDA 算子的优化上限：控制流一分歧，Warp 内两条路径只能串行；地址一跨步，一次访存会膨胀为多次事务。本文沿执行掩码、合并访问与 `float4` 向量化三条线索给出判断边界。

## 前言

把循环下标换成 `threadIdx.x`，CUDA 代码就能铺到成千上万个线程上。真正开始调优时，性能曲线很快会露出两条硬边界：分支与访存。

不少教程把 GPU 描述成「数万个独立线程」。这个心理模型会把优化带偏。硬件真正调度的是 32 线程一组的 Warp；显存真正结算的是按缓存行或扇区计费的事务。先理解这两层，才能解释为什么同样的算法换个下标写法，吞吐会差出一个数量级。

> **核心命题卡**
> - **核心问题**：SIMT 执行模型与全局显存事务粒度，如何共同决定 Warp 分歧和跨步访存的性能上限？
> - **核心判断**：Warp 的 32 个 Lane 共享一个 PC，分支分歧只能靠执行掩码分阶段串行；全局访存按缓存行与扇区结算，地址连续且对齐时事务数最少。两条约束都由硬件结构决定，不能靠编译器「猜」过去。
> - **适用边界**：面向 NVIDIA Volta 及之后仍采用 32 线程 Warp 的 CUDA 架构；AMD wavefront、Intel SIMD 或固定功能单元不适用本文的 32 Lane 数值。
> - **跳读索引**：晶体管预算 → §1；Warp 与分歧 → §2；合并访问 → §3；向量化 → §4；仿真复核 → §5；判据总表 → §末。

---

## §1 晶体管预算为何分叉：CPU 买延迟，GPU 买吞吐

芯片的晶体管预算与功耗墙是固定的。CPU 与 GPU 对这笔预算的分配方向几乎相反：前者把大部分面积留给缓存、乱序执行和分支预测，后者把大部分面积留给 ALU 与寄存器堆。

```mermaid
flowchart LR
    subgraph CPUArch["CPU 架构: 极致单线程低延迟 (少量强核)"]
        direction TB
        C_Control["庞大控制逻辑 (乱序执行/强分支预测/推测执行)"]
        C_Cache["多级巨型缓存 (L1/L2/L3 占据大量芯片面积)"]
        C_ALU["少数强力 ALU (支持复杂指令流水线)"]
    end

    subgraph GPUArch["GPU 架构: 极致吞吐与延迟隐藏 (大量轻量核心)"]
        direction TB
        G_Control["极简控制逻辑 (Warp Scheduler 仅做轮询调度)"]
        G_ALU["成千上万个轻量 ALU 阵列 (FP32/FP16/INT8 Core)"]
        G_Reg["超大海量寄存器堆 (Register File 超大容量片上存储)"]
    end
```

> **图 1**：CPU 与 GPU 的晶体管预算分配差异——前者用控制逻辑和缓存换单线程延迟，后者用海量 ALU 与寄存器换聚合吞吐。

| 设计维度 | CPU | GPU |
| --- | --- | --- |
| 优化目标 | 单线程低延迟 | 多线程高吞吐 |
| 控制逻辑 | 乱序执行、分支预测、推测执行 | Warp 调度、零开销线程切换 |
| 片上缓存 | 多级大容量缓存 | 小缓存 + 软件管理的共享内存 |
| 执行单元 | 少量强核，支持复杂指令 | 大量轻量 Lane，强调同构并行 |
| 延迟策略 | 用缓存与预测掩盖延迟 | 用并发 Warp 隐藏延迟 |

> **表 1**：CPU 与 GPU 的微架构取舍。GPU 的「快」来自同时驻留大量线程，而不是单线程执行更快。

CPU 遇到 Cache Miss 时，会尝试从重排序缓冲区里找无关指令继续执行；一旦找不到，核心只能停顿。GPU 不靠乱序执行解决这个问题。一个 SM 同时驻留大量线程，当前 Warp 发起需要数百个时钟周期的显存读取时，调度器可以在下一个周期切换到另一个就绪 Warp。

这就是延迟隐藏（Latency Hiding）的物理含义：不是把单次访问变快，而是让足够多的 Warp 在等待期间继续占用执行单元。它要求 occupancy 足够高，也要求每个线程消耗的寄存器与共享内存不能把并发度压垮。

## §2 SIMT 为何共享一个 PC：Warp 分歧的串行化代价

在 NVIDIA GPU 中，Grid 与 Block 是软件层的逻辑组织；真正驻留在 SM 上的最小调度单元是 Warp，固定 32 个线程。一个 Warp 的 32 个 Lane 共用同一个程序计数器，也共用同一套指令发射逻辑。

```mermaid
flowchart LR
    subgraph SIMTExecution["SIMT 32 线程硬件分发"]
        PC["单指令指针 (Single PC)"] --> Fetch["指令发射器 (Instruction Dispatch)"]
        Fetch --> Lane0["Lane 0"] & Lane1["Lane 1"] & Lane31["Lane 31"]
    end

    subgraph DivergenceTax["Warp Divergence 串行化惩罚"]
        direction TB
        Cond["if (threadIdx.x % 2 == 0)"]
        Cond --> MaskThen["周期 1~N: Active Mask = 0x55555555 (偶数线程执行 Then, 奇数线程强制挂起闲置!)"]
        MaskThen --> MaskElse["周期 N+1~2N: Active Mask = 0xAAAAAAAA (奇数线程执行 Else, 偶数线程强制挂起闲置!)"]
        MaskElse --> Merge["两阶段执行完毕, 耗时翻倍!"]
    end
```

> **图 2**：SIMT 的 32 Lane 单 PC 分发与分支分歧的执行掩码——两条路径不能同时发射，只能按 Active Mask 分阶段串行。

这解释了为什么 32 个 Lane 不能各跑各的代码：芯片没有为每个线程配备独立的指令译码器。遇到条件分支时，硬件只能把未命中的 Lane 屏蔽掉，先执行一条路径，再翻转掩码执行另一条。

### 执行掩码如何把两条路径排成两段

1. **阶段一（True 分支）**：`Active Mask` 置为 `0x0000FFFF`，低 16 个 Lane 执行 True 块，高 16 个 Lane 被门控为空操作。
2. **阶段二（False 分支）**：掩码翻转为 `0xFFFF0000`，高 16 个 Lane 执行 False 块，低 16 个 Lane 被冻结。
3. **合流**：两段都结束后，Warp 重新回到统一 PC。

如果分支在 Warp 内均分成两半，执行时间约等于两段之和，理论上限是原来的 2 倍。最坏情况下 32 个 Lane 各走一条不同路径，串行化上界是 32 倍。这个 32 倍是结构上界，不等于任何具体算子的实测端到端 slowdown。

### 谓词化把控制流改成数据流

只要分支体足够短，编译器可以把控制依赖改写成谓词执行：每条指令都发射，但用 Lane 级谓词决定是否写回。这样没有跳转，也就没有掩码翻转。

```cpp
// 不变量：分支条件决定每个 Lane 是否写回，但 Warp 仍共享同一 PC
__global__ void naive_relu(float* out, const float* in, int n) {
    int idx = blockDim.x * blockIdx.x + threadIdx.x;
    if (idx < n) {
        // 不变量：if/else 在 Warp 内分裂时，两条路径按掩码串行执行
        if (in[idx] > 0.0f) {
            out[idx] = in[idx];
        } else {
            out[idx] = 0.0f;
        }
    }
}

// 不变量：fmaxf 对每个 Lane 独立求值，不产生控制流分歧
__global__ void optimized_relu(float* out, const float* in, int n) {
    int idx = blockDim.x * blockIdx.x + threadIdx.x;
    if (idx < n) {
        // 不变量：单条 fmaxf 完成 ReLU，无跳转、无掩码翻转
        out[idx] = fmaxf(in[idx], 0.0f);
    }
}
```

在 PTX/SASS 层，`fmaxf` 通常落到一条 `max` 类指令，不需要跳转与掩码翻转。代价是两条路径都要发射，所以只适合分支体很短、且两边工作量接近的场景。

注意 `if (idx < n)` 仍是分支：当 `n` 不是 32 的倍数时，最后一个 Warp 的尾部 Lane 会被屏蔽。它通常不可避免，但代价被限制在一个 Warp 内。

## §3 合并访存为何按事务结算：128 字节行与 32 字节扇区

算力没有分歧，也不代表算子一定快。如果访存喂不饱计算单元，性能会掉进 Memory Bound。GPU 的全局显存通过 L2 与 SM 互联，L2 的访问粒度不是单个 `float`，而是缓存行与扇区。

```mermaid
flowchart LR
    subgraph Coalesced["合并访存 (Coalesced): 连续 128 字节"]
        T0["Thread 0: 读 addr+0"]
        T1["Thread 1: 读 addr+4"]
        T31["Thread 31: 读 addr+124"]
        T0 & T1 & T31 ==> Bus1["1 次 128B 总线事务即可满足 32 线程! (带宽利用率 100%)"]
    end

    subgraph Uncoalesced["非合并跨步访存 (Stride=32): 离散发散"]
        U0["Thread 0: 读 addr+0"]
        U1["Thread 1: 读 addr+128"]
        U31["Thread 31: 读 addr+3968"]
        U0 & U1 & U31 ==> Bus32["被迫拆分为 32 次独立的总线事务! (大量扇区被浪费!)"]
    end
```

> **图 3**：连续对齐访存与跨步访存的差异——前者把 32 个 Lane 的请求合并进少量事务，后者把一次请求拆成大量扇区事务。

在现代 NVIDIA 架构中，L2 缓存行通常按 128 字节组织，更细的传输粒度是 32 字节扇区。具体粒度随架构变化，但合并访问的判断方法不变：看一个 Warp 的 32 个地址覆盖了多少个行或扇区。

| 访问模式 | 32 个 Lane 的地址跨度 | 事务粒度下的覆盖 | 有效字节占比 |
| --- | --- | --- | --- |
| 连续 `float`（`addr + 4*i`） | 128 B | 1 个 128B 行（4 个 32B 扇区） | 100% |
| 连续 `float4`（`addr + 16*i`） | 512 B | 4 个 128B 行（16 个 32B 扇区） | 100% |
| 跨步 32 个 `float` | 4096 B | 32 个 32B 扇区 | 每扇区仅 4/32，约 12.5% |

> **表 2**：合并访问的结算方式。跨步访存的浪费来自扇区粒度：每个 32 字节扇区只承载 4 字节有效数据。具体事务数随架构的扇区大小与合并规则变化。

如果线程访问 `data[threadIdx.x * stride]`，当 `stride = 32` 个 `float` 时，相邻 Lane 的地址相差 128 字节。每个 Lane 落在不同的扇区，硬件无法把它们合并成少量事务。有效数据只占每个扇区的 4/32，带宽被空洞数据吃掉。

按 128 字节事务计，跨步访存的有效占比只有 3.125%；若按 32 字节扇区计，则为 12.5%。两个数字都是地址布局的理论推导，不是实测吞吐。它们说明同一件事：浪费来自事务粒度，而不是「每个线程一次事务」的字面理解。

这也解释了矩阵转置为什么容易变慢：按列读取时，相邻线程的地址跨过整行，合并度迅速下降。解决办法不是换更快的显存，而是改变数据布局，或先在共享内存里转置。

## §4 向量化加载为何有效：一条 LDG.E.128 摊薄四次发射

除了地址布局，指令条数也会限制访存吞吐。标量 `float` 加载编译为 `LDG.E.32`；`float4` 加载编译为 `LDG.E.128`，一条指令搬运 16 字节。

```mermaid
flowchart LR
    subgraph ScalarLoad["标量单元素加载 (LDG.E.32)"]
        S1["执行 4 次独立标量循环加载 float"] --> S2["产生 4 条内存指令与 4 次流水线发射开销"]
    end

    subgraph VectorLoad["向量化 128 位加载 (LDG.E.128)"]
        V1["执行单次 reinterpret_cast<float4*> 加载"] --> V2["单条指令同时拉取 x, y, z, w 四个 float (指令发射摊薄!)"]
    end
```

> **图 4**：标量加载与 128 位向量加载的指令发射差异——同样搬 16 字节，前者需要 4 条指令，后者只需 1 条。

向量化的收益主要来自指令发射与地址计算的摊薄，而不是总字节数变少。对带宽已经打满的算子，`float4` 不会凭空增加 HBM 带宽；它减少的是 Warp 调度器与 LSU 的指令压力。

```cpp
// 不变量：float4 要求 16 字节对齐；idx 是向量下标，不是标量下标
float4 v = *reinterpret_cast<const float4*>(&in[idx * 4]);
// 不变量：四个分量在同一线程内独立运算，逐元素语义不变
v.x = fmaxf(v.x, 0.0f);
v.y = fmaxf(v.y, 0.0f);
v.z = fmaxf(v.z, 0.0f);
v.w = fmaxf(v.w, 0.0f);
// 不变量：一次 128 位存储写回 4 个连续 float
*reinterpret_cast<float4*>(&out[idx * 4]) = v;
```

使用 `float4` 的前提是地址 16 字节对齐。如果输入指针只保证 4 字节对齐，强制转换在部分架构上会触发未定义行为或性能回退；上线前要用分配器或 `alignof` 保证对齐。

还要注意寄存器压力：每个 `float4` 占 4 个 32 位寄存器。向量化会提高单线程的寄存器占用，可能降低 occupancy。它适合访存密集且寄存器预算充足的 kernel，不是无条件更快的写法。

## §5 如何用确定性仿真复核分歧与合并度

下面的 C++20 程序不依赖 GPU，只在主机侧模拟两条规则：Warp 内 True/False 的 Lane 计数，以及 32 个地址落到多少个 128 字节行。它适合在写 kernel 前快速检查下标布局，不替代 `ncu` 等硬件计数器。

- **分歧场景**：`lane % 2 == 0`，预期 True/False 各 16 个 Lane。
- **连续访存**：`lane * sizeof(float)`，32 个地址落在 1 个 128B 行。
- **跨步访存**：`lane * 32 * sizeof(float)`，32 个地址各占一行。

```cpp
#include <iostream>
#include <vector>
#include <cstdint>
#include <iomanip>
#include <cmath>
#include <cassert>

// 模拟 GPU Warp 硬件执行环境
class GpuWarpSimulator {
public:
    // 不变量：Warp 固定 32 个 Lane，缓存行按 128 字节对齐结算
    static constexpr uint32_t kWarpSize = 32;
    static constexpr uint32_t kCacheLineBytes = 128; // L2 缓存行事务对齐大小

    // 评估分支分歧惩罚
    template <typename ConditionFunc>
    static void evaluate_warp_divergence(ConditionFunc&& cond) {
        uint32_t active_lanes_true = 0;
        uint32_t active_lanes_false = 0;

        for (uint32_t lane_id = 0; lane_id < kWarpSize; ++lane_id) {
            if (cond(lane_id)) {
                ++active_lanes_true;
            } else {
                ++active_lanes_false;
            }
        }

        std::cout << "========== [Warp Divergence 分歧分析] ==========" << std::endl;
        std::cout << "True 分支活跃线程数 : " << active_lanes_true << " / 32" << std::endl;
        std::cout << "False分支活跃线程数 : " << active_lanes_false << " / 32" << std::endl;

        if (active_lanes_true == 32 || active_lanes_false == 32) {
            std::cout << "状态: 100% 完美无分歧 (Zero Divergence, 效率 100%)" << std::endl;
        } else {
            // 不变量：分歧效率 = 有效 Lane 工作量 / 两阶段总槽位
            double efficiency = (32.0 / (active_lanes_true > 0 && active_lanes_false > 0 ? 64.0 : 32.0)) * 100.0;
            std::cout << "状态: ⚠️ 触发严重硬件分支分歧！执行被迫拆为 2 阶段串行化" << std::endl;
            std::cout << "硬件计算槽位综合效率: " << efficiency << " %" << std::endl;
        }
    }

    // 评估内存合并访问效率
    template <typename AddressGenerator>
    static void evaluate_memory_coalescing(AddressGenerator&& addr_gen, uint32_t element_size_bytes) {
        std::vector<uint64_t> addresses(kWarpSize);
        std::vector<uint64_t> hit_cache_lines;

        for (uint32_t lane_id = 0; lane_id < kWarpSize; ++lane_id) {
            uint64_t addr = addr_gen(lane_id);
            addresses[lane_id] = addr;

            uint64_t line_id = addr / kCacheLineBytes;
            bool already_hit = false;
            for (uint64_t existing_line : hit_cache_lines) {
                if (existing_line == line_id) {
                    already_hit = true;
                    break;
                }
            }
            // 不变量：同一 128B 行只计一次总线事务
            if (!already_hit) {
                hit_cache_lines.push_back(line_id);
            }
        }

        size_t total_bus_transactions = hit_cache_lines.size();
        uint64_t total_bytes_transferred = total_bus_transactions * kCacheLineBytes;
        uint64_t useful_bytes = kWarpSize * element_size_bytes;
        double bus_efficiency = (static_cast<double>(useful_bytes) / total_bytes_transferred) * 100.0;

        std::cout << "\n========== [内存合并访问 (Memory Coalescing) 分析] ==========" << std::endl;
        std::cout << "32 线程请求总有效数据量 : " << useful_bytes << " 字节" << std::endl;
        std::cout << "物理硬件触发总线事务次数: " << total_bus_transactions << " 次 (128B Cache Lines)" << std::endl;
        std::cout << "物理实际传输总字节数   : " << total_bytes_transferred << " 字节" << std::endl;
        std::cout << "总线带宽有效利用率 (Bus Efficiency): " << std::fixed << std::setprecision(2) << bus_efficiency << " %" << std::endl;

        if (total_bus_transactions == 1) {
            std::cout << "评估: 完美合并访问 (Coalesced)！单次事务喂饱整个 Warp" << std::endl;
        } else {
            std::cout << "评估: ⚠️ 严重访存发散！总线事务膨胀了 " << total_bus_transactions << " 倍！" << std::endl;
        }
    }
};

int main() {
    std::cout << ">>> 启动 GPU SIMT 微架构与合并访存物理特性仿真 <<<" << std::endl;

    // 1. 模拟偶数判断产生的 Warp Divergence: if (threadIdx.x % 2 == 0)
    GpuWarpSimulator::evaluate_warp_divergence([](uint32_t lane) {
        return (lane % 2) == 0;
    });

    // 2. 模拟完美连续连续访存: float A[threadIdx.x] (基地址 0)
    std::cout << "\n---------------- [场景 A: 连续对齐访问] ----------------" << std::endl;
    GpuWarpSimulator::evaluate_memory_coalescing([](uint32_t lane) {
        // 不变量：连续 float 地址步长为 4 字节，32 个 Lane 落在同一 128B 行
        return static_cast<uint64_t>(lane * sizeof(float)); // 0, 4, 8, ..., 124
    }, sizeof(float));

    // 3. 模拟跨步访存: float A[threadIdx.x * 32] (行优先读取列)
    std::cout << "\n---------------- [场景 B: 跨步访存 (Stride=32)] ----------------" << std::endl;
    GpuWarpSimulator::evaluate_memory_coalescing([](uint32_t lane) {
        // 不变量：步长 32 个 float 即 128 字节，每个 Lane 各占一个 128B 行
        return static_cast<uint64_t>(lane * 32 * sizeof(float)); // 0, 128, 256, ...
    }, sizeof(float));

    return 0;
}
```

仿真器只做地址到行号的映射，不建模 L2 命中、扇区合并、Warp 调度与 DRAM 行缓冲。它能把「下标写错」这类结构性问题提前暴露，但不能给出真实吞吐数字。真实性能仍要回到目标 GPU 上用 profiler 验证。

## 总结与重点回溯

SIMT 的性能约束可以压缩成两条：控制流按 Warp 结算，访存按事务结算。前者决定分支的代价，后者决定地址布局的代价。两条都不是编译器能完全替你消除的。

把这两个模型带进算子设计，很多「玄学」优化就有了因果解释：为什么 `fmaxf` 比 `if/else` 稳，为什么转置要先过共享内存，为什么 `float4` 要求对齐。先算 Warp 内有多少条路径，再算 32 个地址覆盖多少事务，优化顺序就不会反。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| Warp 是 32 线程共享 PC 的调度单元，分歧按路径数串行 | 仅当分支在 Warp 内分裂；Warp 外无分歧 | §2 | 图 2 |
| 2-way 分歧的理论上限是 2 倍时间，最坏 32 倍 | 「32 倍」是串行化上界，不等同于实测端到端 slowdown | §2 | 图 2 |
| 合并访问按 128B 行 / 32B 扇区结算，连续对齐最优 | 地址需对齐；跨行或跨扇区会增事务，具体粒度随架构变化 | §3 | 图 3、表 2 |
| 跨步访存的浪费来自扇区粒度，不是线程数本身 | 每扇区只承载 4 字节有效数据；事务数随架构与合并规则变化 | §3 | 表 2 |
| `float4` 减少指令发射，不改变总字节数 | 需 16 字节对齐；寄存器压力上升可能降低 occupancy | §4 | 图 4、向量化代码 |
| 仿真只验证地址映射与分歧计数，不代表真实吞吐 | 未建模 L2 命中、扇区合并、调度抖动与 DRAM 行缓冲 | §5 | C++ 仿真 |

---

## 参考资料

- NVIDIA Corporation: CUDA C++ Programming Guide — SIMT 执行模型、Warp 调度与 Memory Coalescing 规则：<https://docs.nvidia.com/cuda/cuda-c-programming-guide/>
- NVIDIA Corporation: CUDA C Best Practices Guide — 合并访问、向量化加载与对齐要求：<https://docs.nvidia.com/cuda/cuda-c-best-practices-guide/>
- Kirk, D. B., & Hwu, W. M. (2016). *Programming Massively Parallel Processors: A Hands-on Approach*. Morgan Kaufmann.
- 站内关联：[共享内存 Bank Conflict 破局：32 Banks 交叉寻址与 Padding 填充](/writing/gpu-02-shared-memory-bank-conflict-padding)
