---
title: "3D 并行拓扑 —— 怎样把千亿模型切开放进万卡 GPU 集群？"
description: "由浅入深解密现代超大规模分布式大模型训练的物理底盘：从单卡显存爆炸（参数、梯度与 Adam 优化器状态的 16~18 字节精算）、张量并行（Megatron-LM 的行列切分与两层对消通信）、流水线并行（1F1B 调度与气泡消除）、到 ZeRO/FSDP 零冗余分片与单机 NVLink/跨机 InfiniBand 的 3D 网格物理映射。"
publishedAt: "2026-06-28"
updatedAt: "2026-12-07"
draft: false
featured: false
tags:
  - "AI Infrastructure"
  - "Distributed Training"
  - "3D Parallelism"
  - "Megatron-LM"
  - "DeepSpeed"
  - "GPU Cluster"
series: "前沿大模型训练与全栈 Infra 解密"
---

**TL;DR：** 传统后端靠横向扩容解决容量问题：Web 层加无状态节点，数据库按用户 ID 分库分表。大模型训练面对的是另一组物理约束：175B 参数在 AdamW 混合精度下，权重、梯度与优化器状态合计约 16~18 字节/参数，静态显存需求逼近 3 TB，而单张 H100 只有 80 GB。

单卡装不下，只能把模型切到数千张 GPU 上；切得不好，昂贵的加速器会把大部分时间花在等网络。本文沿「显存账本 → 张量并行 → 流水线并行 → 数据并行/ZeRO → 3D 物理映射」的因果链，说明每一刀分别在切什么、付什么通信代价，以及为什么 TP 必须锁在 NVLink 域内。

## 前言

把一个大模型训练任务铺到万卡集群，第一反应往往是「多加几张卡」。但只要算过一笔显存账，就会发现核心动作不是加法，而是除法：模型必须被切成互不重叠的分片，再让这些分片在正确的网络层级上交换数据。

三种切分不是可以互相替代的选项，而是对应三种不同的通信模式。理解它们的先后顺序与代价边界，比记住某个框架的配置参数更重要。

> **核心命题卡**
> - **核心问题**：在单卡显存无法容纳模型状态的前提下，如何把参数、梯度、优化器状态与激活值切分到 GPU 集群，并使通信落在匹配的硬件层级上？
> - **核心判断**：3D 并行不是三种技术的并列堆叠，而是按通信频率与数据量做层级映射：高频小消息的 TP 锁在 NVLink 域内，低频激活传递的 PP 跨节点，梯度聚合的 DP/ZeRO 铺到全集群。
> - **适用边界**：面向单集群内的大模型预训练与全量微调；单卡可容纳的小模型、纯推理服务或跨异构云的松散联邦不适用本文的拓扑假设。
> - **跳读索引**：显存账本 → §1；张量并行 → §2；流水线并行 → §3；ZeRO 分片 → §4；3D 映射 → §5；核算器 → §6；生产门禁 → §7；总结反查 → 文末。

---

## §1 单卡为什么连一个样本都放不下：先把训练的显存账算清

一个常见误区是：70B 模型用 FP16 存储，权重约 140GB，拿两张 80GB 显卡拼一拼就能训练。这个算法只覆盖了推理的权重常驻，遗漏了训练必须同时持有的梯度与优化器状态。

推理只需要装载权重，训练却要维护一整套随时间更新的伴随状态。显存账本不先算清，后面的并行策略就无从谈起。

![大模型分布式训练单参数显存开销解剖](../../../public/images/llm-training-per-parameter-memory-breakdown.svg)

> **图 1**：训练期单参数显存由 FP16 权重、FP16 梯度与 FP32 优化器状态叠加而成；AdamW 的 12 字节状态才是「静态显存」的主体。

### 1.1 AdamW 混合精度下，每个参数要占多少字节

以业界常见的 **AdamW 优化器 + 混合精度训练（Mixed-Precision Training）** 为例，账本可以拆成三段：

1. **前向传播（Forward）**：权重以 FP16 或 BF16 存储，每个参数占 **2 字节**。
2. **反向传播（Backward）**：每个参数对应一个梯度，同样以 FP16 存储，占 **2 字节**。
3. **优化器更新（Optimizer Step）**：
   - 为防止高梯度微小累加时的数值下溢，Adam 维护一个 FP32 的**主权重副本（Master Weights）**，占 **4 字节**；
   - 记录梯度指数移动平均的**一阶动量（Momentum）**，FP32，占 **4 字节**；
   - 记录梯度平方指数移动平均的**二阶方差（Variance）**，FP32，占 **4 字节**；
   - 优化器状态合计 $4 + 4 + 4 = 12$ 字节。

因此，标准 AdamW 混合精度的静态账本为 $2 + 2 + 12 = 16$ 字节/参数。若再把未重计算的激活、通信缓冲与显存碎片计入，工程规划通常按 **16~18 字节**估算；本文取 18 字节作为保守上限。

$$2\text{ (Weights)} + 2\text{ (Gradients)} + 12\text{ (Adam)} = 16 \sim 18 \text{ 字节/参数}$$

#### 物理绝境结论

对一个 **175B**（GPT-3 级别）的模型，按 16 字节的偏乐观口径，静态显存约 $175 \times 10^9 \times 16 \approx 2.8$ TB；按 18 字节的保守口径约 3.15 TB。

$$\text{静态显存} \approx 175 \times 10^9 \times 18 \text{ 字节} \approx 3150\text{ GB} = 3.15\text{ TB}$$

即便是 80GB 的 NVIDIA H100，也需要约 36~40 张才能把模型与优化器「静态放下」，尚未计入任何 Batch 输入与前向激活值。分布式切分不是可选项，而是物理上的唯一生路。

---

## §2 张量并行：行列切分如何让两层 GEMM 只付一次 All-Reduce

既然一张显卡放不下一个完整的层，就必须把单层内部的核心运算——**矩阵乘法（GEMM）**——拆开。NVIDIA 提出的 **Megatron-LM** 给出了一个可复用的切分范式。

### 2.1 列切分与行切分：两种切法的通信代价不同

在 Transformer 的多层感知机（MLP）中，核心计算是：

$$Y = \text{GeLU}(X \cdot W_1) \cdot W_2$$

其中 $X$ 是输入 Token 向量矩阵，$W_1$ 与 $W_2$ 是数万维的巨大权重参数。

- **切法 A · 按列切分（Column Parallel）**：权重 $W$ 纵向拆成两半 $[W_1 \mid W_2]$，各自与输入相乘后水平拼接：
  $$X \cdot [W_1 \mid W_2] = [X \cdot W_1 \;\mid\; X \cdot W_2]$$
  两张卡各自计算自己的半边列向量，结果天然拼接，无需中间求和。

- **切法 B · 按行切分（Row Parallel）**：权重 $W$ 横向切成两半，输入张量相应切分后做内积：
  $$[X_1 \;\mid\; X_2] \cdot \begin{bmatrix} W_1 \\ W_2 \end{bmatrix} = X_1 \cdot W_1 + X_2 \cdot W_2$$
  两张卡各自计算分块乘积，最终必须跨卡执行一次加法求和（All-Reduce Sum）。

列切分的输出天然按列分开，行切分的输入恰好按列分开。这个形状上的互补，正是下一节能够消除中间通信的原因。

### 2.2 把两次潜在同步合并成一次

如果每层矩阵乘法切完都要同步一次，网络通信会成为主要瓶颈。Megatron-LM 的组合是：第一层用列切分，第二层用行切分。

![Megatron-LM 张量并行两刀对消与零通信 GeLU 机制](../../../public/images/megatron-lm-tensor-parallelism-two-stage-gemm.svg)

> **图 2**：列切分负责把输出切成两半，行切分顺势接收；两层 GEMM 之间的 GeLU 在片上就地完成，整个前向只在末端触发一次 All-Reduce。

这种组合带来两个直接结果：

1. **两层之间不需要网络通信**：第一层列切分的输出正好是第二层行切分需要的输入切分，GeLU 可以就地并行计算。
2. **整个 MLP 块只在末端做一次 All-Reduce**：把原本可能出现的多次同步合并成一次。

需要强调的是，TP 的通信频率与层数同阶。它适合放在带宽最高的域内，而不是跨机柜运行。

---

## §3 流水线并行：1F1B 如何用微批次填平气泡

张量并行要求每层之间频繁传递向量。单机内的 **NVLink** 提供远高于跨机网络的带宽，因此 TP 通常只在单机 8 卡内部切分；一旦跨越机器，通信延迟会让 TP 的收益快速下降。

超过单机规模后，另一种切法是**按层横向切开——流水线并行（PP）**。一个 80 层的模型分给 4 台机器，每台负责连续的 20 层：

- Node 0：第 $0 \sim 19$ 层
- Node 1：第 $20 \sim 39$ 层
- Node 2：第 $40 \sim 59$ 层
- Node 3：第 $60 \sim 79$ 层

### 3.1 气泡从哪来：朴素流水线为何在后半程空转

流水线最怕的是工序之间的等待。在朴素批次调度（如 GPipe）中，反向传播必须等待全部前向计算完毕，导致各 GPU 在流水线首尾出现算力空转与激活值堆积。

![流水线并行调度对比：朴素 GPipe 气泡 vs 1F1B 交替稳态](../../../public/images/pipeline-parallelism-gpipe-vs-1f1b-schedule.svg)

> **图 3**：GPipe 把全部微批次的前向堆完再反向，气泡随流水级数增长；1F1B 让前向与反向交替，把稳态期的空转压到流水线首尾。

### 3.2 1F1B：用前向-反向交替把稳态填满

Microsoft DeepSpeed 与 Megatron-LM 采用的 **1F1B 调度**，把一个大 Batch 切成多个 Micro-batch。预热填满流水线后，每台 GPU 执行一次前向（1 Forward），就交替执行一次反向（1 Backward）。

1F1B 的核心收益有两条：

1. **显存峰值下降**：算完一个 Micro-batch 的反向，就能释放该批次对应的前向激活值，不必把所有批次的激活值同时堆在显存里。
2. **气泡占比可计算**：在理想稳态下，气泡比例为
   $$\text{Bubble Fraction} = \frac{p - 1}{m + p - 1}$$
   其中 $p$ 是流水线级数，$m$ 是 Micro-batch 数量。$m$ 相对 $p$ 越大，气泡越小；例如 $p=8$、$m=64$ 时约为 10%，要把气泡压到 5% 以下，$m$ 需要达到 $p$ 的二十倍量级，或减少流水级数。

这也解释了为什么 1F1B 不是「切得越细越好」：Micro-batch 太小会削弱单次 GEMM 的效率，气泡收益与算子效率之间存在权衡。

---

## §4 数据并行与 ZeRO：分片如何把冗余副本压到零

当模型通过 TP 与 PP 放进集群后，进一步扩大吞吐通常靠**数据并行（Data Parallelism, DP）**：不同机器读取不同数据子集并行训练。

传统 DP 会在每张卡上保留一份模型与优化器的完整副本。微软提出的 **ZeRO（Zero Redundancy Optimizer）** 与 PyTorch 的 **FSDP（Fully Sharded Data Parallel）** 则把优化器状态、梯度乃至参数在 DP 组内切开，用分片换显存。

![ZeRO 零冗余分片的三重境界与 FSDP 显存通信权衡](../../../public/images/zero-memory-sharding-three-stages-fsdp.svg)

> **图 4**：ZeRO-1/2/3 分别切优化器状态、梯度与参数；每多切一层，单卡常驻显存下降，但每步聚合的通信量上升。

### 4.1 ZeRO 的三级分片：切优化器、梯度还是参数

| 分片层级 | 切分对象 | 单卡静态常驻（近似） | 每步通信 | 适用边界 |
| --- | --- | --- | --- | --- |
| **ZeRO-1** | 优化器状态（12 B/参数） | 权重 2 B + 梯度 2 B + 12 B / DP | 梯度规约 + 参数 All-Gather | 显存压力主要来自优化器状态时 |
| **ZeRO-2** | 优化器状态 + 梯度 | 权重 2 B + (2 B + 12 B) / DP | 同上，梯度可 Reduce-Scatter | 单卡放得下权重、放不下梯度与优化器时 |
| **ZeRO-3 / FSDP** | 优化器状态 + 梯度 + 参数 | (2 B + 2 B + 12 B) / DP | 前向/反向逐层 All-Gather 参数 | 单卡连权重都放不下时；通信开销最高 |

> **表 1**：ZeRO 三级分片逐层扩大切分对象；显存下降与通信上升是同一条因果链的两端，选型要看网络带宽与模型规模。

ZeRO 并不替代 TP 与 PP：它只沿 DP 维度继续切分。一个常见误用是把 ZeRO-3 当成「万能显存药」，结果在带宽不足的集群上被逐层 All-Gather 拖慢。

---

## §5 3D 映射：为什么 TP 必须锁在 NVLink 域内

三种切分武器的通信特征并不相同：

- **TP（张量并行）**：通信频率高（每层至少一次集合通信），单次数据量中等。
- **PP（流水线并行）**：通信频率低（仅阶段交接时传递激活值），但对延迟敏感。
- **DP / ZeRO（数据并行）**：每步迭代结束时聚合梯度，数据量大但可与其他计算重叠。

因此，集群拓扑不应把三个维度平铺，而应按网络带宽梯度逐层映射。

![3D 并行三维超立方体拓扑与硬件网络带宽分级](../../../public/images/3d-parallelism-hierarchical-hypercube-topology.svg)

> **图 5**：TP/PP/DP 的通信频率与数据量不同，因此必须按 NVLink、InfiniBand 与全局网络的带宽梯度逐层映射，而不是把三个维度平铺。

### 5.1 三条部署规则：按通信频率匹配网络层级

1. **TP 锁在单机 NVLink 域内**：单机 8 张 GPU 通过 NVLink 直接互联，带宽远高于跨机网络；不要为了凑卡数把 TP 跨节点配置。
2. **PP 放在机架或邻近交换机之间**：流水线每一步只传递微批次的激活向量，数据包较小，适合走 InfiniBand。
3. **DP 铺展到全集群**：借助 ZeRO-1/2 的分片聚合通信，把梯度同步与反向计算重叠起来。

全集群总卡数满足一个严格的因式分解：

$$N_{\text{GPUs}} = \text{TP} \times \text{PP} \times \text{DP}$$

例如 Meta 训练 LLaMA-3-405B 时使用了 16,384 张 H100，采用 $\text{TP}=8$（单机 NVLink 满配）$\times$ $\text{PP}=16$（跨 16 台机器流水线）$\times$ $\text{DP}=128$（全集群数据并行），在算力利用率与通信吞吐之间取得平衡。这组数字来自 Meta 的 Llama 3 技术报告，而不是通用最优解。

---

## §6 用一个显存与拓扑核算器把规划变成可执行检查

下面的代码把前五节的显存账本与拓扑约束写成一个最小核算器。它不是精确的 profiler，而是训练任务提交前的可行性门禁。

```python
from dataclasses import dataclass
from typing import Dict, Any

@dataclass
class TrainingJobSpec:
    model_params_billion: float    # 模型参数量 (单位: 十亿, B)
    num_layers: int                 # 模型总层数
    hidden_size: int                # 隐藏层维度
    vocab_size: int                 # 词表大小
    seq_length: int                 # 训练序列长度
    global_batch_size: int          # 全局 Batch 大小
    gpu_vram_gb: float              # 单卡物理显存容量 (GB)

class ParallelismTopologyPlanner:
    """
    3D 并行拓扑与显存精算器 (TP x PP x DP / ZeRO)
    """
    def __init__(self, spec: TrainingJobSpec):
        self.spec = spec

    def calculate_memory_and_feasibility(
        self,
        tp: int,
        pp: int,
        dp: int,
        zero_stage: int = 1
    ) -> Dict[str, Any]:
        """
        核算特定 3D 拓扑下的单卡显存与可行性
        """
        # 不变量 1：集群卡数必须等于 TP × PP × DP，拓扑不能凭空多卡
        total_gpus = tp * pp * dp
        p_total = self.spec.model_params_billion * 1e9

        # 不变量 2：TP 切矩阵、PP 切层；二者共同决定单卡静态参数分片
        tp_pp_shard = p_total / (tp * pp)

        # 权重以 FP16 (2B) 计
        weight_bytes = tp_pp_shard * 2
        # 梯度以 FP16 (2B) 计
        grad_bytes = tp_pp_shard * 2
        # 优化器状态 (AdamW 主权重+动量+方差 = 12B)
        optimizer_bytes = tp_pp_shard * 12

        # 不变量 3：ZeRO 只在 DP 组内继续切分，不能替代 TP/PP
        if zero_stage >= 1:
            optimizer_bytes /= dp     # ZeRO-1 将优化器在 DP 组内均分
        if zero_stage >= 2:
            grad_bytes /= dp          # ZeRO-2 将梯度在 DP 组内均分
        if zero_stage >= 3:
            weight_bytes /= dp        # ZeRO-3 将参数在 DP 组内均分

        static_mem_gb = (weight_bytes + grad_bytes + optimizer_bytes) / (1024 ** 3)

        # 不变量 4：激活值只是启发式估算，必须与静态状态相加后再做水位判断
        # 采用选择性重计算 (Selective Activation Recomputation)
        micro_batch = max(1, self.spec.global_batch_size // dp)
        act_mem_gb = (
            self.spec.seq_length * micro_batch * self.spec.hidden_size *
            (self.spec.num_layers / pp) * 2 * (10 / tp)
        ) / (1024 ** 3)

        total_estimated_mem_gb = static_mem_gb + act_mem_gb
        # 不变量 5：预留 10% 给 CUDA 上下文、通信缓冲与显存碎片
        is_feasible = total_estimated_mem_gb <= (self.spec.gpu_vram_gb * 0.9)

        return {
            "total_gpus_required": total_gpus,
            "static_memory_per_gpu_gb": round(static_mem_gb, 2),
            "activation_memory_per_gpu_gb": round(act_mem_gb, 2),
            "total_peak_vram_gb": round(total_estimated_mem_gb, 2),
            "vram_headroom_gb": round(self.spec.gpu_vram_gb - total_estimated_mem_gb, 2),
            "is_feasible": is_feasible,
            "topology": f"TP={tp} | PP={pp} | DP={dp} (ZeRO-{zero_stage})"
        }

# 实例核算：以 70B 模型在 64 张 A100 (80GB) 上的训练规划为例
if __name__ == "__main__":
    job = TrainingJobSpec(
        model_params_billion=70.0,
        num_layers=80,
        hidden_size=8192,
        vocab_size=128256,
        seq_length=4096,
        global_batch_size=128,
        gpu_vram_gb=80.0
    )
    planner = ParallelismTopologyPlanner(job)
    # 策略: 单机 8 卡 TP=8, PP=2 跨两台机, DP=4 (4路数据并行)
    plan = planner.calculate_memory_and_feasibility(tp=8, pp=2, dp=4, zero_stage=1)
    print(plan)
```

核算器的价值在于把「能不能放下」从经验判断变成可复算的约束。它仍然需要真实 profiler 校准：激活值公式是启发式估算，实际峰值会随算子实现、序列长度与重计算策略变化。

---

## §7 生产落地：把拓扑亲和与容灾写成门禁

| 维度 | 检查项 | 生产合格标准 | 常见反模式 |
| :--- | :--- | :--- | :--- |
| **拓扑亲和** | TP 跨机穿透防御 | TP 不超过单机物理 GPU 数量（通常 $\le 8$），锁死在 NVLink 域内 | 跨节点配置 TP=16，让矩阵乘通信打爆 InfiniBand |
| **流水气泡** | Micro-batch 深度比值 | 保持 $m$ 远大于 $p$；4 倍只是起点，具体气泡按 $(p-1)/(m+p-1)$ 核算 | 微批次过少，气泡占比升高，GPU 大量时间空转 |
| **显存精算** | AdamW 16~18 字节基础核算 | 按 16~18 字节/参数规划，并预留 10%~15% 临时通信缓冲 | 只按模型权重大小估算，任务启动即 CUDA OOM |
| **算网重叠** | 通信与反向计算 Overlap | 开启梯度累积融合与异步跨节点 All-Reduce | 串行等待反向全部结束再做跨机同步，算力饥饿 |
| **容灾检查** | 异步分级 Checkpoint | 异步写 Host 内存 + 后台刷盘，按业务可接受的停顿目标设定 | 每次存盘全卡同步写远程文件存储，训练被切成长时间停顿 |

> **表 2**：生产落地门禁把拓扑亲和、气泡核算、显存余量、通信重叠与容灾写入同一张检查表；阈值需按模型与集群实测标定。

这些标准不是放之四海皆准的常数。不同框架的激活重计算策略、不同集群的拥塞程度，都会改变可行区间；门禁的作用是逼团队在提交任务前显式回答这些问题。

---

## 总结与重点回溯

3D 并行的本质，是把「显存放不下」这个单点约束拆成三种可计算的切分，再按通信频率把每种切分放到匹配的网络层级。TP 用行列切分换取层内并行，PP 用微批次流水换取跨层并行，DP/ZeRO 用分片换取数据并行。

三者的顺序不能随意调换：TP 的通信最密集，所以必须离计算最近；PP 传递激活值，所以可以跨节点；DP 聚合梯度，所以适合铺到全集群。只要这条因果链成立，具体用哪家框架只是工程实现差异。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 训练显存按 16~18 字节/参数核算 | AdamW 混合精度；未计激活与通信缓冲；换优化器会改变账本 | §1 | 图 1 |
| TP 用列切分 + 行切分合并通信 | 单机 NVLink 域内；跨机 TP 会被网络延迟拖垮 | §2、§5 | 图 2、图 5 |
| PP 用 1F1B 压气泡 | 微批次数 $m$ 远大于流水级数 $p$；$m$ 不足时气泡回升 | §3 | 图 3 |
| ZeRO 分片以显存换通信 | DP 组内分片；网络带宽不足时收益递减 | §4 | 图 4、表 1 |
| 3D 映射按带宽梯度分层 | TP 锁 NVLink、PP 跨节点、DP 全集群 | §5 | 图 5 |
| 规划必须用核算器闭环 | 激活与余量是估算；真实 OOM 仍需 profiler 校准 | §6 | 代码块 |
| 生产门禁覆盖拓扑、气泡与容灾 | 不同框架与模型需重新标定阈值 | §7 | 表 2 |

---

## 参考资料与规范出处

1. **Shoeybi, M., Patwary, M., et al. (2019).** *Megatron-LM: Training Multi-Gigabyte Language Models Using Model Parallelism.* NVIDIA Applied Deep Learning Research. [arXiv:1909.08053](https://arxiv.org/abs/1909.08053)
2. **Rajbhandari, S., Rasley, J., et al. (2020).** *ZeRO: Memory Optimizations Toward Training Trillion Parameter Models.* IEEE/ACM SC20. [arXiv:1910.02054](https://arxiv.org/abs/1910.02054)
3. **Huang, Y., Cheng, Y., et al. (2019).** *GPipe: Efficient Training of Giant Neural Networks using Pipeline Parallelism.* NeurIPS 2019. [arXiv:1811.06965](https://arxiv.org/abs/1811.06965)
4. **Narayanan, D., Shoeybi, M., et al. (2021).** *Efficient Large-Scale Language Model Training on GPU Clusters Using Megatron-LM (3D Parallelism).* ACM SC21. [arXiv:2104.04473](https://arxiv.org/abs/2104.04473)
5. **Meta AI. (2024).** *The Llama 3 Herd of Models: Pre-training Infrastructure & Distributed Scaling Laws.* [arXiv:2407.21783](https://arxiv.org/abs/2407.21783)
