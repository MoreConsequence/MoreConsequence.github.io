---
title: "从静态批处理到连续批处理的大模型推理调度状态机"
description: "直击大模型推理调度的核心物理机理：从静态批处理的 Padding 算力浪费与木桶效应，到 Orca 迭代级连续批处理（Iteration-level Scheduling）状态机与 Chunked Prefill 算力配平实战。"
publishedAt: "2026-08-30"
updatedAt: "2026-12-07"
tags: ["大模型工程", "连续批处理", "vLLM", "推理调度", "Chunked Prefill", "GPU加速"]
draft: false
featured: true
series: "大模型后端架构与推理加速"
---

# 从静态批处理到连续批处理的大模型推理调度状态机

**TL;DR：** 传统深度学习服务采用请求级静态批处理（Static Batching），但大模型自回归的生成长度高度离散。短请求完成后若仍以填充位（Padding）空转等待最长请求，GPU 算力会被系统性浪费。

OSDI '22 提出的 Orca 连续批处理（Continuous Batching / Iteration-level Scheduling）把调度粒度下沉到单个 Forward 迭代：请求产出 EOS 即移出批次，空闲槽位立即接纳排队请求。配合 Chunked Prefill 将长 Prompt 切块并与在途 Decode 混批，首字排队毛刺得以摊平。本文拆解这条调度状态机的三队列、单步决策与算力配平边界。

## 前言

在 ResNet 或 BERT 这类固定形状推理服务里，一批请求同时进入、同时返回，静态批处理（Static Batching）几乎是无脑最优解。大语言模型打破了这一前提：每个请求的生成长度由模型自己决定，短则十几个 Token，长则数千个 Token。

一旦把变长自回归请求硬塞进固定批次，先完成的请求只能填充 `<pad>` 空转到最长请求结束。调度器必须在“批次张量形状固定”与“请求生命周期离散”之间重新划线，这正是连续批处理要解决的核心矛盾。

> **核心命题卡**
> - **核心问题**：在请求生成长度高度离散、KV Cache 显存有限的约束下，如何让 GPU 每个 Forward 迭代都尽量满载，同时不牺牲在途请求的逐字时延？
> - **核心判断**：连续批处理的本质不是“更大的 Batch”，而是把调度粒度从请求级下沉到迭代级，并把显存分配从预分配改为按块追加；Chunked Prefill 进一步把 Prefill 的计算密集与 Decode 的带宽密集拼进同一迭代。
> - **适用边界**：适用于自回归生成、请求长度方差大且并发持续的在线推理；固定形状、单次前向的模型收益有限。
> - **跳读索引**：静态批处理失效机理 → §1；迭代级调度原则 → §2；vLLM 三队列状态机 → §3；Chunked Prefill 算力配平 → §4；策略对比 → §5；总结反查 → §末

---

## §1 静态批处理在变长自回归下为何必然空转

在传统的图像分类（ResNet）或文本匹配（BERT）服务中，每个样本的模型前向传播耗时完全固定，单次推理即出结果。静态批处理把 $B$ 个请求打包为一个 Tensor 执行 `forward()`，能够稳定提升 GPU 吞吐。

然而大语言模型的生成具有**不可预测的变长自回归物理特性**：

![大模型批处理调度对比：静态批处理 vs 连续批处理](../../../public/images/llm-static-vs-continuous-batching.svg)

> **图 1**：静态批处理以最长请求对齐批次，短请求在 padding 上空转；连续批处理在每次迭代重新组装活跃请求，EOS 即释放槽位。

### 1.1 两笔被浪费的算力：Padding 与队头阻塞

1. **木桶填充浪费（Padding Overhead）**：
   - 设 Batch Size 为 4，四个请求的实际生成长度分别为 $L_1=20$、$L_2=50$、$L_3=100$、$L_4=1000$；
   - 静态批处理必须以最长的 $L_4=1000$ 为基准，强行将前三个请求填充 980、950、900 个 `<pad>` 空字符；
   - **算力浪费**：从第 21 轮到第 1000 轮迭代，GPU 仍在为已经完成的 $L_1$ 执行无意义的矩阵乘法与注意力运算。
2. **新请求排队饥饿（Head-of-Line Blocking）**：
   - 外部新来的请求必须等待当前批次的 $L_4$ 完全生成，才能进入下一轮 Batch；
   - 这会把**首字时延（TTFT）的长尾**直接暴露给所有排队请求。

---

## §2 连续批处理把调度粒度下沉到单个迭代

为了解决这一困境，Orca 论文提出**迭代级连续批处理（Continuous Batching / In-flight Batching）**。它不再把 Batch 视为固定生命周期的物理张量，而是一个每个迭代都可以增删成员的请求池。

### 2.1 三条调度不变量

1. **解绑请求生命周期**：Batch 是动态进出的请求指针池，而不是一次分配、整批释放的张量；
2. **每轮 Iteration 独立决策**：每次 GPU 执行 Step 之前，调度器重新组装当前活跃请求的输入张量，Batch Size 随之浮动；
3. **即时释放与即时插入**：请求生成 `[EOS]` 或达到 `max_tokens` 后立即剔除并释放其 KV Cache，腾出的槽位在下一轮就可接纳新请求。

---

## §3 vLLM 用三个队列管理请求生命周期

在生产级推理引擎（如 vLLM）中，连续批处理调度器通过三个队列管理请求的全生命周期：

![连续批处理调度状态机与分块预填充混部](../../../public/images/llm-iteration-scheduler-state-machine.svg)

> **图 2**：vLLM 调度器以 Waiting、Running、Swapped 三个队列承载请求生命周期，显存不足时在 Running 与 Swapped 之间抢占换出。

### 3.1 三队列各自拥有什么状态

- **Waiting 队列（等待池）**：存放客户端刚到达的新请求，按到达时间戳 FIFO 排队；
- **Running 队列（GPU 执行池）**：当前正在 GPU 上参与每个 Iteration 前向计算的请求集合；
- **Swapped 队列（主机内存交换池）**：当 GPU 物理显存耗尽时，被临时抢占并将 KV Cache 换出至 CPU 主机内存的请求集合。

三者的边界不是静态分区，而是由显存分配器在每个迭代的分配结果动态推动。

### 3.2 单步调度先保在途 Decode 再吸纳 Waiting

```python
class Scheduler:
    def __init__(self, block_manager, max_batch_size=128):
        self.waiting_queue = []
        self.running_queue = []
        self.swapped_queue = []
        self.block_manager = block_manager
        self.max_batch_size = max_batch_size

    def schedule_iteration(self):
        """每个 Forward 步骤执行前的调度决策（伪代码模型）"""
        scheduled_running = []

        # 不变量 1：在途 Decode 优先保留，避免已分配 KV Cache 的请求被无谓重算
        for req in self.running_queue:
            if req.is_finished():
                # 结束即释放该请求占用的全部物理 GPU 显存页框
                self.block_manager.free_blocks(req)
                continue

            # 每个新 Token 需要追加一个 Block；能追加才留在本轮
            if self.block_manager.can_append_slot(req):
                self.block_manager.append_slot(req)
                scheduled_running.append(req)
            else:
                # 显存不足时抢占，而不是让整个批次失败
                victim = self._select_victim_to_preempt()
                self._swap_out_to_cpu(victim)
                print(f"Preempted Req {victim.id} to CPU RAM!")

        # 不变量 2：只有剩余显存与批次名额都允许时，才从 Waiting 吸纳新请求
        while self.waiting_queue and len(scheduled_running) < self.max_batch_size:
            new_req = self.waiting_queue[0]
            if self.block_manager.can_allocate_prompt(new_req):
                self.waiting_queue.pop(0)
                self.block_manager.allocate_prompt(new_req)
                scheduled_running.append(new_req)
            else:
                # 显存不足以容纳新 Prompt，停止本轮吸纳
                break

        self.running_queue = scheduled_running
        return self._build_model_input(scheduled_running)
```

这段伪代码只做两件事：优先保留已在 GPU 上的 Decode 请求，再用剩余容量吸纳 Waiting 请求。真正决定吞吐的是 `can_append_slot` 与 `can_allocate_prompt` 背后的显存分配器，而不是队列本身。

---

## §4 Chunked Prefill 把长 Prompt 的计算峰值摊平进每个迭代

即使有了连续批处理，系统仍面临一个微架构瓶颈：Prefill 阶段与 Decode 阶段的算力冲突（The Prefill Bubble）。

### 4.1 长 Prompt 的 Prefill 为何会冻结所有在途流

- 集群正在为数十个用户执行 Decode 逐字输出，单步耗时通常落在十几毫秒量级；
- 此时到达一个 32K 超长文档 RAG 总结请求；
- 若直接对 32K Prompt 执行 Prefill，这一次计算会独占 GPU 数百毫秒量级；
- 在这段时间内，所有在途用户的打字机输出会同时停顿，**逐字时延（ITL）出现可见断崖**。

### 4.2 混批让计算密集与带宽密集共享同一个迭代

![Chunked Prefill 算力带宽配平与解码时延防抖架构](../../../public/images/llm-chunked-prefill-bandwidth-balancing.svg)

> **图 3**：Chunked Prefill 把长 Prompt 切成固定大小块，与在途 Decode 请求拼成混合批次，把单步耗时压回稳定区间。

Sarathi-Serve 与 vLLM 引入 **Chunked Prefill**，把长 Prompt 的 Prefill 拆成固定大小的块：

1. 将 32K 超长 Prompt 拆分为例如 512 个 Token 的小块（Chunk）；
2. 调度器在每一个 Iteration 中组装混合批次（Mixed Batch）：

$$\text{Batch} = [\text{1 个 512-Token 的 Prefill 块}] + [\text{40 个在途的 1-Token Decode 请求}]$$

3. **物理收益**：
   - 一个 512-Token 的 Prefill 块足以让 Tensor Core 的矩阵乘单元保持忙碌；
   - 在途 Decode 请求搭便车读取同一份权重，计算密集与带宽密集在同一个迭代内配平；
   - 单步耗时因此回到稳定区间，长文档加入不会让在途流式输出出现明显断崖。

---

## §5 三类调度策略的收益与代价落在哪里

把三种策略放在同一组维度上，可以看到收益来自哪里、代价被移到哪里：

| 调度策略 | 调度粒度 | Padding 浪费 | 首字延迟 (TTFT) | 逐字抖动 (ITL Jitter) |
| :--- | :--- | :--- | :--- | :--- |
| **传统静态批处理** | 请求级 (Request-level) | 高（随长度方差放大） | 高（需等整批完成） | 批次内固定，批次边界跳变 |
| **基础连续批处理** | 迭代级 (Iteration-level) | 低（按迭代回收槽位） | 随批次完成收敛 | 遇长 Prompt 时出现断崖 |
| **连续批处理 + Chunked Prefill** | 迭代分块级 (Chunked) | 接近零（块级对齐） | 低且可预测 | 平滑（块大小决定上限） |

> **表 1**：三类调度策略在调度粒度、填充浪费、首字延迟与逐字抖动上的定性对比。

Chunked Prefill 并非没有代价：块切得越小，Prefill 的调度与 kernel 启动次数越多，块间还可能重复读取部分激活；块切得越大，单步峰值越接近整段 Prefill。实际系统通常按显存预算与 ITL 目标联合调参，而不是固定一个块大小。

连续批处理与 Chunked Prefill 把现代大模型后端的吞吐能力推向新的边界。若要进一步突破单流自回归的显存带宽瓶颈，可继续阅读 [《投机采样与高并发推理加速原理解析》](/writing/ai-backend-13-speculative-decoding-production-serving)。

---

## 总结与重点回溯

连续批处理并没有让单个请求算得更快，它改变的是“谁和谁一起算”：调度粒度从请求级下沉到迭代级，使短请求完成后的空转槽位可以被新请求立即复用。Chunked Prefill 则把长 Prompt 的 Prefill 峰值切碎，让计算密集阶段不再独占 GPU。

真正的工程判据不是“Batch 开多大”，而是显存分配器能否在每次迭代安全地追加、释放与抢占块；一旦这一层失控，再漂亮的调度策略也会退化成 OOM 或排队。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| 变长生成下静态批处理必然产生 Padding 空转 | 请求长度方差越大浪费越重；固定形状任务不适用 | §1 | 图 1 |
| 连续批处理把调度粒度下沉到迭代级 | 需要按块管理的 KV Cache 与逐迭代重组的输入张量 | §2、§3 | 图 1、图 2 |
| 三队列边界由显存分配结果动态驱动 | Waiting/Running/Swapped 随 `can_allocate` 与 `can_append_slot` 移动 | §3 | 图 2、代码切片 |
| Prefill 与 Decode 混批可摊平长 Prompt 峰值 | 块大小需与显存预算、ITL 目标联合调参；块过小会增加调度开销 | §4 | 图 3、表 1 |
| 调度收益来自槽位复用而非单请求加速 | 高并发、长度离散的在线生成；低并发或定长任务收益有限 | §5 | 表 1 |

> **表 2**：全文核心工程判据、成立边界与正文/图表锚点的回溯索引。

## 参考资料

- Yu et al.，Orca: A Distributed Serving System for Transformer-Based Generative Models (OSDI 2022)——iteration-level 调度的原始论文，<https://www.usenix.org/conference/osdi22/presentation/yu>
- Agrawal et al.，Taming Throughput-Latency Tradeoff in LLM Inference with Sarathi-Serve (OSDI 2024)——Chunked Prefill 与混合批次的原始论文，<https://www.usenix.org/conference/osdi24/presentation/agrawal>
- vLLM 官方博客——continuous batching 的工程实现与吞吐数据，<https://blog.vllm.ai/2023/06/20/vllm.html>
- vLLM 官方文档——调度器、PagedAttention 与 chunked prefill 配置，<https://docs.vllm.ai/>
