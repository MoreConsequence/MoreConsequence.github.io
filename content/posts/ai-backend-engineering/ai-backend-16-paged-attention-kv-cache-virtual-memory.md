---
title: "PagedAttention 与显存虚拟化原理解析"
description: "由浅入深解析大模型推理引擎（vLLM）的灵魂支柱 PagedAttention：从 Linux 虚拟内存分页演进心智对照、连续显存预分配浪费之谜、物理块与逻辑块映射页表、写时复制（CoW）零拷贝共享、到 Multi-Head/GQA/MLA 显存精算与换入换出（Swap）生产落地。"
publishedAt: "2026-06-26"
updatedAt: "2026-12-07"
draft: false
featured: true
series: "面向后端工程师的 AI 架构与工程实战"
tags:
  - "AI Engineering"
  - "PagedAttention"
  - "KV Cache"
  - "vLLM"
  - "Virtual Memory"
  - "Systems"
---

# PagedAttention 与显存虚拟化原理解析

**TL;DR：** 推理服务 OOM 的主因通常不是模型权重，而是随生成长度膨胀的 KV Cache。早期框架按最大长度预分配连续显存，内部碎片、外部碎片与预留浪费叠加，把有效 KV 占比压得很低。PagedAttention 把操作系统分页搬进 GPU：固定大小物理块、逻辑到物理的页表映射、按需分配与写时复制，让显存从连续预留转向可共享的虚拟化管理。

## 前言

很多后端工程师第一次估算显存时，会假设权重加载完就稳定了。生产推理里真正持续增长的是 KV Cache：每生成一个 Token，都要为所有历史位置保留 Key 与 Value。

问题不在于是否缓存，而在于如何寻址。注意力算子要求张量连续，早期框架只能按最大长度整块预留；PagedAttention 的贡献是把连续性从物理约束降级为逻辑视图，从而把碎片、共享与换出变成可调度的工程问题。

> **核心命题卡**
> - **核心问题**：在注意力算子仍要求连续视图的前提下，推理引擎如何消除 KV Cache 的连续预分配浪费，并支持共享、换出与回收？
> - **核心判断**：PagedAttention 不是新的注意力算法，而是显存虚拟化；固定块、页表映射、按需分配、引用计数与写时复制共同把“连续”从物理层移到逻辑层。
> - **适用边界**：适用于自回归推理的 KV Cache 管理；权重加载、激活显存与计算图优化不在本文范围内。
> - **跳读索引**：连续分配为何破产 → §1；块与页表 → §2；写时复制 → §3；显存精算 → §4；模拟器 → §5；落地判据 → §6。

> **系列架构体系导航**：
> 本文属于《面向后端工程师的 AI 架构与工程实战》系列第十六篇。
> - 全局架构蓝图与体系定位：参见 [《第 00 篇：构建确定性企业级 AI 系统的全局工程蓝图》](/writing/ai-backend-00-architecture-blueprint)
> - 所属分层定位：**第 1 层：协议转换与流式接入层（Protocol & Streaming Ingress）及底层推理引擎优化**
> - 上游协同：配合 [《第 02 篇：流式网关与 SSE 背压》](/writing/ai-backend-02-streaming-gateway-sse-backpressure) 与 [《第 13 篇：投机采样与推测解码》](/writing/ai-backend-13-speculative-decoding-production-serving)
> - 核心工程使命：消除 GPU 显存碎片，将推理服务的并发承载容量提升数倍（vLLM 公开基准），奠定现代大模型高并发服务的物理底盘。

---

## §1 连续显存分配为什么会在自回归解码中必然破产

在 20 世纪 60 年代，程序运行要求在物理内存中分配一块连续地址空间。这个约束制造了两类顽疾，和今天 GPU 显存里的问题几乎同构。

### 1.1 分页机制用非连续物理页换取连续虚拟视图

连续分配带来两个后果：

1. **外部碎片（External Fragmentation）**：内存反复分配与释放后，空闲内存被切成散落的小块。即使全系统还剩 4GB，只要找不到一段连续的 1GB，新的大程序就无法启动。
2. **提前预留与过度承诺（Over-allocation）**：程序声明最多可能需要 2GB，操作系统就必须提前锁死连续 2GB。哪怕实际只用 50MB，剩余空间也无法供其他进程使用。

分页系统（Paging）与虚拟内存（Virtual Memory）的解法是更换寻址单位：

- 物理内存被切成固定大小的“物理页框”（Page Frame，通常为 4KB）；
- 应用程序看到的连续地址只是“虚拟地址”（Virtual Address）；
- 页表（Page Table）把分散的 4KB 页框拼接成逻辑上的连续视图；
- 物理内存不足时，Swap 机制把暂时不用的页置换到磁盘。

分页的本质不是消除碎片，而是把“连续”从物理约束降级为逻辑视图。碎片仍然存在，但它不再阻止程序启动。

### 1.2 KV Cache 的连续性要求把显存浪费固化为架构缺陷

Transformer 自回归推理具有显著的两阶段不对称性。**Prefill（预填充）阶段**一次性处理全部输入 Prompt，属于计算密集型（Compute-Bound），核心指标是首字时延（TTFT）；**Decode（解码）阶段**每步只生成 1 个 Token，却要把全量权重与历史 KV Cache 从 HBM 搬到片上 SRAM，属于显存带宽受限型（Memory-Bound），核心指标是逐字时延（ITL）。

![大模型推理显存墙：自回归两阶段与 KV Cache 物理内存开销](../../../public/images/llm-kv-cache-memory-wall.svg)

> **图 1**：Prefill 与 Decode 的瓶颈不同，KV Cache 的膨胀主要发生在 Decode；显存管理失配会把带宽瓶颈放大成容量瓶颈。

在 2023 年之前的早期推理框架中，工程师们在 GPU 显存管理上几乎完整重演了 60 年前的连续内存悲剧。

### 1.3 按最大长度预分配把峰值占用变成常态成本

Transformer 解码时，每个新 Token 都要与全部历史 Token 的 Key、Value 做注意力计算。为避免重复计算，框架把历史 Key/Value 保存在显存中，这就是 **KV Cache**。

标准 PyTorch 矩阵乘 Kernel 要求注意力张量在物理显存中连续存储（Contiguous Memory Buffer）。连续性本身不是错误，错误的是把“逻辑连续”直接实现成“物理连续 + 最大长度预留”。

假设聊天服务支持 4096 Token 上下文：

- 请求到达时，系统无法预知用户会聊多少轮、模型会回答多少字；可能只回“你好”，也可能长篇输出数千字。
- PyTorch 算子要求内存连续，而 GPU 显存动态重分配（`cudaMalloc`）耗时可达数毫秒，无法在每吐出一个字时动态扩容。
- 早期框架只能在请求到达瞬间，按最大可能长度（Max Length = 4096）为请求预分配一整块连续显存。

![传统连续显存预分配三大公害 vs PagedAttention 显存虚拟化](../../../public/images/paged-attention-memory-fragmentation-comparison.svg)

> **图 2**：连续预分配的代价同时来自内部碎片、外部碎片与预留浪费；三者叠加后，显存容量被结构性锁死。

伯克利团队的论文实测显示，传统方案中有效 KV Cache 占比通常只有约 20%~38%，其余显存被内部碎片、外部碎片与预留共同吞掉（Kwon et al., 2023）。

后果不是少跑几个请求，而是并发容量被碎片锁死：一张 80GB 卡原本可承载数十并发，碎片化后可能只剩个位数余量，随后触发 `CUDA Out of Memory`。

---

## §2 PagedAttention 用页表把逻辑 Token 序列映射到非连续物理块

伯克利团队给出的解法不是换注意力公式，而是换寻址方式：既然硬件算子要求连续，就重写一个能在非连续物理块上直接计算注意力的 Kernel。

![PagedAttention 核心机制：逻辑块到非连续物理块的映射](../../../public/images/paged-attention-block-table-virtual-mapping.svg)

> **图 3**：逻辑块保持请求视角的连续编号，物理块可以散落在显存任意位置，Block Table 负责在两者之间翻译。

### 2.1 物理块与逻辑块把寻址单位从字节换成固定 Token 页

- **物理块（Physical Block）**：GPU 显存被预先切成固定容量的物理容器。每个 Block 容纳固定数量的 Token（称为 `block_size`，工程实践中通常为 16 或 32）。
- **逻辑块（Logical Block）**：在某个请求的上下文内部，从第 0 个 Token 开始按 `block_size` 连续切片。
- **Block Table（块表）**：由推理引擎在 CPU 宿主机维护的轻量数据结构，记录每个请求的“逻辑块号 → 物理块号”映射关系。

### 2.2 按需分配把内部碎片压缩到最后一个未满块

当一个新的请求到达时：

1. 系统只按 Prompt 实际长度分配必需的物理块。例如 Prompt 有 35 个 Token、`block_size=16`，只需分配 $\lceil 35 / 16 \rceil = 3$ 个物理块。
2. Decode 阶段逐字生成时，新 Token 顺序写入当前最后一个物理块。
3. 当且仅当当前物理块写满 16 个 Token 时，才向全局显存池申请第 4 个物理块，并在 Block Table 中追加一条映射记录。
4. 最后一个物理块未填满的部分（最多 15 个 Token 的空间），是全系统**唯一的内部碎片**。Kwon et al. (2023) 实测，在 `block_size=16` 时内部碎片通常可压到约 4%。

---

## §3 写时复制让共享前缀从物理复制降为零拷贝引用

高级推理场景经常让同一段 Prompt 派生多个输出分支：

- **Beam Search（束搜索）**：每一步保留 Top-K 个最可能的候选分支；
- **Parallel Sampling（并行采样）**：让模型对同一问题生成多个版本供用户挑选；
- **LLM-as-a-Judge 多评测**：多路评委同时分析同一篇输入文章。

传统框架若复制 4 个分支，就要把共享前缀的 KV Cache 在显存中物理复制 4 份。Prompt 有 8000 Token 时，这份冗余会直接吞掉数十 GB。

### 3.1 引用计数决定何时真正复制物理块

借助 Block Table 虚拟化，不同请求的逻辑块可以指向同一个物理块，并维护引用计数（Reference Count）。

![写时复制 (Copy-on-Write) 与并行采样零拷贝共享](../../../public/images/paged-attention-cow-zero-copy-branching.svg)

> **图 4**：CoW 把“分支”拆成共享读与独占写两个阶段；只有真正写入时才复制，读路径保持零拷贝。

当分支 A 要在物理块中写入属于自己的独占 Token 时：

1. 检查目标物理块的引用计数。
2. 若 `ref_count == 1`：说明无其他请求共享，直接原位写入。
3. 若 `ref_count > 1`：触发**写时复制（Copy-on-Write）**。分配一个新物理块，复制被共享块的内容，将旧块引用计数减 1，再在独立新块上完成写入。

在 Kwon et al. (2023) 的 Beam Search 基准中，这一机制使显存开销最高降低约 55%，共享前缀的数据冗余基本消失。

---

## §4 KV Cache 精算必须按层数、KV 头数与头维度逐项展开

后端工程师必须能用公式估算任意模型在特定并发下的 KV Cache 消耗，而不是只记住“PagedAttention 省显存”。

### 4.1 通用方程把单 Token 开销拆成四个乘子

设一个 Transformer 模型的超参数如下：

- 模型层数（Layers）：$L$
- 键值头数（KV Heads）：$H_{\text{kv}}$
- 每个注意头的维度（Head Dimension）：$D_{\text{head}}$
- 数值精度（Precision）：通常为 FP16 / BF16，每个数值占用 2 字节

生成 1 个 Token 时，单层需要存储一个 Key 向量和一个 Value 向量：

$$\text{Memory per Token per Layer} = 2 \times (\text{Key} + \text{Value}) = 2 \times (H_{\text{kv}} \times D_{\text{head}} \times 2) = 4 \times H_{\text{kv}} \times D_{\text{head}} \text{ 字节}$$

将全模型 $L$ 层累加，并换算为整个上下文长度 $S$（Sequence Length）的单会话总显存：

$$\text{KV Cache Size}(S) = 4 \times L \times H_{\text{kv}} \times D_{\text{head}} \times S \text{ 字节}$$

| 架构类型 | 键值头组织形式 | 显存占用比例（以 70B 模型为例） | 典型代表模型 |
| :--- | :--- | :--- | :--- |
| **1. MHA（多头注意力）** | $H_{\text{kv}} = H_q = 64$ | 100%（基准） | LLaMA-1, GPT-3 |
| **2. GQA（分组查询）** | $H_{\text{kv}} = 8$（8 个 Query 头共享一组 KV 头） | 约 12.5%（按头数比例估算） | LLaMA-2/3, Qwen-2.5 |
| **3. MLA（多头潜变量）** | 降维低秩隐空间压缩（Low-rank Latent） | 约几个百分点（按 DeepSeek-V2 公开配置估算） | DeepSeek-V2 / V3 |

> **表 1**：MHA、GQA 与 MLA 的差异不在注意力公式，而在每层需要保存多少 KV 状态；头数压缩与低秩压缩是两条不同的降本路径。

### 4.2 8K 上下文实算把公式还原为可核对的显存账单

以下按 FP16 精度、$S = 8{,}192$ 估算三类模型的单请求与 32 并发显存：

| 模型架构 | 注意力机制 | 层数 ($L$) | $H_{\text{kv}}$ | 头维度 ($D_{\text{head}}$) | 单 Token 开销 | 单请求 8K KV 显存 | 32 并发 8K 窗口总计 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **LLaMA-2 7B** | MHA | 32 | 32 | 128 | $512\text{ KiB}$ | **$4.0\text{ GiB}$** | **$128.0\text{ GiB}$**（远超单卡 80GB） |
| **LLaMA-3 8B** | GQA (4:1) | 32 | 8 | 128 | $128\text{ KiB}$ | **$1.0\text{ GiB}$** | **$32.0\text{ GiB}$** |
| **LLaMA-3 70B** | GQA (8:1) | 80 | 8 | 128 | $320\text{ KiB}$ | **$2.5\text{ GiB}$** | **$80.0\text{ GiB}$**（仅 Cache 即占满 80GB 卡） |

> **表 2**：同一张 80GB 卡在不同注意力架构下的并发容量差异，说明 KV 头数是比“模型参数量”更直接的显存预算变量。

<div class="interactive-sandbox" data-sandbox="llm-calculator"></div>

### 4.3 以 LLaMA-3-70B 为例核对单请求与并发显存

以 LLaMA-3-70B（GQA）为例：

- $L = 80$ 层
- $H_{\text{kv}} = 8$（查询头 $H_q = 64$，GQA 把 KV 头压缩到 8）
- $D_{\text{head}} = 128$
- 精度为 FP16（2 字节）

计算单 Token 的全层 KV 显存开销：

$$\text{Bytes per Token} = 4 \times 80 \times 8 \times 128 = 327{,}680 \text{ 字节} \approx 0.3125 \text{ MB}$$

若上下文达到 $S = 8192$（8K）：

$$\text{Single Request KV Cache} = 8192 \times 0.3125\text{ MB} = 2560\text{ MB} = 2.5\text{ GB}$$

在并发 Batch Size 为 32 时，仅 KV Cache 就需要：

$$32 \times 2.5\text{ GB} = 80\text{ GB}$$

这相当于吞掉一整张 80GB 显卡。也正因如此，在模型权重（4-bit 压缩后约 35GB）之外，显存虚拟化与紧凑管理直接决定服务的生与死。

---

## §5 用 BlockManager 模拟器验证分配、CoW 与换出边界

为了穿透黑盒，下面用纯 Python 构建一个最小可运行的显存管理器，覆盖逻辑块映射、按需分配、CoW 引用计数与 Swap 换出。它不依赖 vLLM，只保留最核心的状态转移。

```python
import math
from typing import Dict, List, Optional, Set

# 不变量：物理块只有在 ref_count 归零时才回到所属设备池；换出必须保持引用计数一致
class PhysicalBlock:
    """代表 GPU 或 CPU 显存/内存中的一个固定物理块"""
    def __init__(self, block_id: int, block_size: int, is_gpu: bool = True):
        self.block_id = block_id
        self.block_size = block_size
        self.is_gpu = is_gpu
        self.ref_count = 0                     # 共享引用计数 (用于 CoW)
        self.data: List[str] = []              # 存放 Token 的插槽 (最多 block_size 个)

    def is_full(self) -> bool:
        return len(self.data) >= self.block_size

    def append_token(self, token: str):
        if self.is_full():
            raise OverflowError("Block is already full!")
        self.data.append(token)

class BlockManager:
    """
    PagedAttention 核心显存块管理器
    负责: 空闲块池管理、逻辑块到物理块路由映射、写时复制 (CoW)
    """
    def __init__(self, num_gpu_blocks: int, num_cpu_blocks: int, block_size: int = 16):
        self.block_size = block_size
        # 初始化物理块资源池
        self.gpu_blocks = [PhysicalBlock(i, block_size, is_gpu=True) for i in range(num_gpu_blocks)]
        self.cpu_blocks = [PhysicalBlock(i, block_size, is_gpu=False) for i in range(num_cpu_blocks)]

        self.free_gpu_blocks: Set[int] = set(range(num_gpu_blocks))
        self.free_cpu_blocks: Set[int] = set(range(num_cpu_blocks))

        # 记录每个序列（Sequence）的 Block Table: seq_id -> List[PhysicalBlock]
        self.block_tables: Dict[str, List[PhysicalBlock]] = {}

    def allocate_prompt(self, seq_id: str, prompt_tokens: List[str]):
        """为一个刚入站的请求初始化分配物理块"""
        num_tokens = len(prompt_tokens)
        num_blocks_needed = math.ceil(num_tokens / self.block_size)

        if len(self.free_gpu_blocks) < num_blocks_needed:
            raise MemoryError(f"GPU OOM: 需要 {num_blocks_needed} 个物理块，但仅剩 {len(self.free_gpu_blocks)} 个！")

        allocated_blocks: List[PhysicalBlock] = []
        for i in range(num_blocks_needed):
            block_id = self.free_gpu_blocks.pop()
            block = self.gpu_blocks[block_id]
            block.ref_count = 1
            block.data.clear()

            # 将 Prompt 切片填入物理块
            start_idx = i * self.block_size
            end_idx = min(start_idx + self.block_size, num_tokens)
            block.data = list(prompt_tokens[start_idx:end_idx])
            allocated_blocks.append(block)

        self.block_tables[seq_id] = allocated_blocks

    def append_slot(self, seq_id: str, token: str):
        """Decode 阶段逐字生成时的按需增量分配逻辑"""
        table = self.block_tables[seq_id]
        last_block = table[-1]

        # 检查最后一个块是否由于分支采样被其他请求共享
        if last_block.ref_count > 1:
            # 触发写时复制 (Copy-on-Write)
            if not self.free_gpu_blocks:
                raise MemoryError("GPU OOM on Copy-on-Write!")
            new_block_id = self.free_gpu_blocks.pop()
            new_block = self.gpu_blocks[new_block_id]
            new_block.data = list(last_block.data) # 浅拷贝数据
            new_block.ref_count = 1

            last_block.ref_count -= 1
            table[-1] = new_block                  # 更新当前请求的页表指向
            last_block = new_block

        if not last_block.is_full():
            # 原位追加
            last_block.append_token(token)
        else:
            # 当前块已满，按需申请新的物理块！
            if not self.free_gpu_blocks:
                raise MemoryError("GPU OOM: 显存池耗尽，需要触发 Swap 或请求抢占！")
            new_block_id = self.free_gpu_blocks.pop()
            new_block = self.gpu_blocks[new_block_id]
            new_block.ref_count = 1
            new_block.data.clear()
            new_block.append_token(token)
            table.append(new_block)

    def fork_sequence(self, parent_seq_id: str, child_seq_id: str):
        """派生分支 (如 Beam Search / 并行采样)，实现零拷贝共享"""
        parent_table = self.block_tables[parent_seq_id]
        child_table = []
        for block in parent_table:
            block.ref_count += 1                  # 仅仅增加引用计数，不发生实际物理内存拷贝！
            child_table.append(block)
        self.block_tables[child_seq_id] = child_table

    def free_sequence(self, seq_id: str):
        """释放请求占用的全部物理块（按 GPU / CPU 所属池分别归还）"""
        if seq_id not in self.block_tables:
            return
        table = self.block_tables.pop(seq_id)
        for block in table:
            block.ref_count -= 1
            if block.ref_count == 0:
                block.data.clear()
                # 严格区分物理块所属设备池，防止 CPU block_id 污染 GPU 空闲池
                if block.is_gpu:
                    self.free_gpu_blocks.add(block.block_id)
                else:
                    self.free_cpu_blocks.add(block.block_id)

    def swap_out(self, seq_id: str):
        """显存不足时将冷请求的 Block 换出到 CPU 内存 (Swap-Out)"""
        if seq_id not in self.block_tables:
            return
        gpu_table = self.block_tables[seq_id]
        if not gpu_table or not gpu_table[0].is_gpu:
            return
        if len(self.free_cpu_blocks) < len(gpu_table):
            raise MemoryError("CPU Swap 内存也已耗尽！")

        cpu_table = []
        for gpu_block in gpu_table:
            cpu_block_id = self.free_cpu_blocks.pop()
            cpu_block = self.cpu_blocks[cpu_block_id]
            cpu_block.data = list(gpu_block.data)  # 模拟 PCI-e 传输到 Host 内存
            cpu_block.ref_count = 1                # 换出后由当前序列独占该 CPU 副本
            cpu_table.append(cpu_block)

            # 共享块防护：若 ref_count > 1（被其他序列 CoW 共享），仅递减引用计数，不释放 GPU 块
            gpu_block.ref_count -= 1
            if gpu_block.ref_count == 0:
                gpu_block.data.clear()
                self.free_gpu_blocks.add(gpu_block.block_id)

        self.block_tables[seq_id] = cpu_table
```

---

## §6 上线前必须逐项核验的显存管理判据

| 维度 | 检查项 | 生产合格标准 | 常见反模式 |
| :--- | :--- | :--- | :--- |
| **块大小选型** | `block_size` 参数调优 | 短文本选 16（防内部碎片），长文本与 Prefill 选 32（减小调度开销） | 盲目设为 64 或 128，导致高并发短对话中内部碎片剧增 |
| **抢占策略** | 显存耗尽时应急预案 | 首选 Swap 到 CPU 内存，次选按优先级重计算（Preemption Recompute） | 发生 OOM 时直接抛异常杀死进程，导致同卡所有正常请求一同崩溃 |
| **前缀复用** | 静态前缀与动态对话共享 | 配合 RadixAttention 树状索引，跨请求共享 System Prompt 物理块 | 每次请求重新全量 Prefill 相同的千字系统设定，浪费大量重复算力 |
| **并发容量** | 最大并发 Batch Size 核算 | 按 `(总可用显存 - 权重) / (P90 长度 * 单 Token 开销)` 动态限流 | 凭感觉配置并发，遇到多用户同时发起万字长对话引发集群雪崩 |
| **PCI-e 瓶颈** | Swap 换入换出频率监控 | 把 Swap 比例维持在较低水位（如 5% 量级），防止 PCI-e 带宽打满 | 依赖大量 Swap 硬抗严重超售，导致端到端延迟（ITL）数量级劣化 |

> **表 3**：显存管理的生产风险集中在块大小、抢占、前缀复用、并发核算与 PCI-e 五个边界；任何一项失控都会把容量优势反转为延迟故障。

---

## 总结与重点回溯

回到前言的问题：KV Cache 为什么会把显存吃光。答案不是缓存本身，而是“逻辑连续”被错误实现成“物理连续 + 最大长度预留”。PagedAttention 把连续性移到页表，把浪费压缩到最后一个未满块，把共享交给引用计数。

显存虚拟化不是免费午餐。它要求重写注意力 Kernel，要求页表与块管理进入热路径，也要求 Swap 与抢占策略足够克制。下表把正文判据压缩成可反查索引；每条结论都带有失效边界，离开前提就会反转。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 连续预分配是碎片与 OOM 的根因 | 仅当算子要求物理连续且生成长度未知时成立；可预知长度的固定批处理收益较小 | §1 | 图 1、图 2 |
| 固定块 + 页表映射替代连续缓冲 | 需重写注意力 Kernel；块大小影响内部碎片与调度开销 | §2 | 图 3 |
| 按需分配把内部碎片限制在最后一块 | 块越大短请求浪费越多；块越小页表与调度开销越高 | §2.2 | 图 3 |
| 引用计数 + CoW 实现前缀共享 | 仅在分支共享前缀时收益明显；独占写入仍会触发复制 | §3 | 图 4 |
| KV 显存按 $L \times H_{\text{kv}} \times D_{\text{head}} \times S$ 精算 | 忽略激活、权重、碎片与临时缓冲会低估总量 | §4 | 表 1、表 2 |
| GQA/MLA 通过减少 KV 头或低秩压缩降低带宽 | 质量与训练成本另计；MLA 需要配套实现 | §4.1 | 表 1 |
| Swap 只能作为过载缓冲而非容量扩展 | PCI-e 带宽有限，频繁换出会使 ITL 数量级劣化 | §6 | 表 3 |

---

## 参考资料

1. **Kwon, W., Li, Z., et al. (2023).** *Efficient Memory Management for LLM Serving with PagedAttention.* SOSP 2023. [arXiv:2309.06180](https://arxiv.org/abs/2309.06180)
2. **Ainslie, J., et al. (2023).** *GQA: Training Generalized Multi-Query Transformer Models from Multi-Head Checkpoints.* [arXiv:2305.13245](https://arxiv.org/abs/2305.13245)
3. **DeepSeek-AI. (2024).** *DeepSeek-V2: A Strong, Economical, and Efficient Mixture-of-Experts Language Model (MLA).* [arXiv:2405.04434](https://arxiv.org/abs/2405.04434)
4. **Silberschatz, A., Galvin, P. B., & Gagne, G. (2018).** *Operating System Concepts (10th Edition) - Chapter 9: Virtual Memory.* Wiley.
5. **vLLM Team. (2023–2024).** *vLLM: Easy, Fast, and Cheap LLM Serving with PagedAttention.* [vLLM Blog](https://blog.vllm.ai/2023/06/20/vllm.html) | [Automatic Prefix Caching](https://docs.vllm.ai/en/latest/features/automatic_prefix_caching.html)
