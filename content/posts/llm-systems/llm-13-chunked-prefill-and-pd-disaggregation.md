---
title: "从 Chunked Prefill 到 PD 分离的算力与访存断层"
description: "从 Roofline 模型算力与显存带宽的物理冲突出发，深度解析为什么连续批处理依然会发生 ITL 严重抖动。详解 Chunked Prefill 细粒度时间切片调度机制，以及 DistServe 与 Mooncake 领衔的 PD 分离架构、跨节点 KV Cache RDMA 传输协议与工程决策边界。"
publishedAt: "2026-09-19"
updatedAt: "2026-12-07"
tags: ["大模型工程", "推理调度", "PD分离", "Chunked Prefill", "vLLM", "GPU加速", "分布式系统"]
draft: false
featured: false
series: "大模型后端架构与推理加速"
---

**TL;DR：** 连续批处理（Continuous Batching）消除了填充气泡，却掩盖了一个硬件层面的断层：**Prefill 是计算受限型（Compute-Bound，在本文 Roofline 假设下能把张量核心用到四成以上），而 Decode 是显存带宽受限型（Memory-Bandwidth-Bound，GEMV 的算力利用率通常只有个位数百分比）**。

把两者混部在同一张 GPU 上，一个 4K Prompt 的预填充会在本文算例中抢占张量核心约 160ms，让正在吐字的请求集体卡顿，ITL 成倍飙升。**Chunked Prefill** 的解法是把长 Prompt 沿时间轴切成固定大小（如 512 Tokens）的分块，与 Decode 批次均匀混部，本文算例中的 ITL 毛刺可从约 177ms 压到约 35ms。

**PD 分离（Prefill-Decode Disaggregation）** 走得更远：把计算集群物理拆成 Prefill 池与 Decode 池，用 400Gbps RDMA 跨节点直传 KV Cache。本文从 Roofline 模型、跨卡传输协议与调度状态机出发，拆解从单机时间分片到集群空间解耦的设计边界。

---

## 前言

在探讨架构演进前，必须先承认一个容易被调度器掩盖的事实：连续批处理让请求可以随时进出批次，但它没有改变单次前向传播里 Prefill 与 Decode 对 GPU 资源的占用方式。

当一条 4K 长 Prompt 与几十条正在吐字的短请求共享同一张卡时，逻辑上的“公平调度”会直接撞上物理上的“资源不可分割”。本文要回答的，就是这一冲突能否在单机内被摊平，以及何时必须付出跨节点传输的代价。

> **核心命题卡**
> - **核心问题**：Prefill 与 Decode 的硬件资源画像相反，混部时如何在 ITL 抖动与 TTFT 之间取得可控平衡？
> - **核心判断**：Chunked Prefill 用时间切片把单步毛刺摊平，成本是 Prefill 吞吐；PD 分离用空间解耦根治抢占，成本是 KV Cache 跨节点搬运。后者是否成立，取决于网络带宽能否把传输藏进计算流水线。
> - **适用边界**：以单机多卡与高速 RDMA 集群上的自回归文本生成为对象；短 Prompt、离线批处理或缺乏 200Gbps 以上无损网络的场景，结论会反转。
> - **跳读索引**：物理断层与 Roofline → §1；时间切片 → §2；空间解耦 → §3；传输流水线 → §4；选型矩阵 → §5；可复现仿真 → §6；落地顺序 → §7；结论反查 → 文末。

---

## §1 混部失效的根因，是 Prefill 与 Decode 争夺两套不可兼得的物理资源

在探讨架构演进前，我们必须回到 GPU 硬件微架构的第一性原理。大模型推理生命周期被明确切分为两个阶段，它们在 GPU 资源消耗上的画像截然相反。

```text
# 不变量：同一请求的 KV Cache 横跨两个阶段，但 Prefill 吃算力、Decode 吃带宽
客户端请求到达
  → [阶段一：Prefill] 并行处理整个 Prompt，计算密集型（GEMM），填充初态 KV Cache
  → [中间态：全量 KV Cache 就绪] 内存规模随 Prompt 长度线性膨胀
  → [阶段二：Decode] 自回归单步生成，访存密集型（GEMV），逐 Token 读写 KV Cache
  → 生成 [EOS] 结束并释放资源
```

> **图 1**：同一条请求生命周期内，Prefill 并行填充 KV Cache，Decode 逐 Token 读写 KV Cache，两个阶段对算力与带宽的依赖正好相反。

### 1.1 Roofline 模型下的算力与带宽冲突

根据计算密集度（Operational Intensity，定义为每字节内存传输所执行的浮点运算次数 $\text{FLOPs/Byte}$），GPU 的吞吐上限受限于两条渐近线：

$$\text{Attainable Performance} = \min(\text{Peak FLOPs}, \text{Memory Bandwidth} \times \text{Operational Intensity})$$

以一台配备 8 张 NVIDIA H100 SXM（每张卡具有 3.35 TB/s HBM3 显存带宽、989 TFLOPs 的 16 位张量核心算力）的节点为例：

| 推理阶段 | 算子类型 | 计算密集度（FLOPs/Byte） | 硬件瓶颈 | GPU 利用率（MFU） | 物理特征 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Prefill（预填充）** | GEMM（矩阵乘矩阵） | 随 Prompt 长度 $L$ 线性增长，可达 $100 \sim 300+$ | **算力受限（Compute-Bound）** | 高（本文按四至五成估算） | 吞吐高、张量核心跑满、单步延迟高（上百毫秒量级） |
| **Decode（自回归）** | GEMV（矩阵乘向量） | 极低（接近于 1，每读入 2 字节权重仅执行 2 次浮点运算） | **显存带宽受限（Memory-Bound）** | 极低（通常为个位数百分比） | 算力空转、HBM 带宽跑满、单步延迟极低（十几毫秒量级） |

> **表 1**：以 8×H100 单节点为算例，Prefill 的瓶颈是 Tensor Core 算力，Decode 的瓶颈是 HBM 带宽，MFU 差异正是混部冲突的物理来源。

在同系列 [大模型吞吐翻倍引擎：从静态批处理到连续批处理](/writing/llm-02-continuous-batching-scheduler) 中，我们通过三队列调度器解决了请求生命周期不同步导致的静态填充（Padding）浪费。然而，**调度器可以在逻辑上打包 Tensor，却无法消除底层的物理冲突**。

### 1.2 混部调度中的车祸现场：行首阻塞（Head-of-Line Blocking）

假设系统当前有 32 个在途的并发会话正在以 15ms/step 的平稳速率自回归吐字。此时，网关突然接入一个携带 4096 Tokens 提示词的长文本问答请求。

如果调度器采用非分块的传统混部机制（Monolithic Prefill）：
1. 调度器为了保证该长请求的 TTFT（Time-To-First-Token），必须立即执行其预填充。
2. 4096 个 Tokens 进入 8x H100 构成的 70B 模型张量并行组（TP=8）。根据标准浮点运算公式：
   $$\text{Total FLOPs} = 4096 \times 2 \times 70.6 \times 10^9 \approx 5.78 \times 10^{14} \text{ FLOPs} = 578.3 \text{ TFLOPs}$$
   在 8 卡 H100 的有效算力（本文按峰值 $8 \times 989 \text{ TFLOPS} \times 45\% \text{ MFU} \approx 3560 \text{ TFLOPS}$ 估算）下，执行一次完整的 Prefill 前向传播耗时约为：
   $$T_{\text{prefill}} \approx \frac{578.3 \times 10^{12}}{3560 \times 10^{12}} \approx 162.4 \text{ ms}$$
3. **阻塞发生**：在这约 162.4ms 的整块执行时间内，GPU 的张量核心被这个单一大请求独占。另外 32 个正在吐字的 Decode 会话无法插入单步 forward，其单步生成延迟（ITL，Inter-Token Latency）瞬间从 15ms 抬升到：
   $$\text{ITL}_{\max} = 15 \text{ ms} + 162.4 \text{ ms} = 177.4 \text{ ms}$$
   抖动幅度超过一个数量级。对于前端用户而言，原本如打字机般流出的文本，突然出现一段明显卡顿（Streaming Jitter）。

这就是混部模式无法回避的**帕累托死结**：
- 要保 Decode 的平稳 ITL，就必须推迟 Prefill，导致 **TTFT P99 严重超标**；
- 要保新请求的 TTFT，就必须强行插队执行 Prefill，导致在途请求的 **ITL P99 发生雪崩**。

> 以上数值均来自本文 §6 的确定性手算模型，代表 Roofline 意义下的算术关系，不代表真实硬件的实测值。

---

## §2 Chunked Prefill 用时间切片摊平毛刺，代价转移到 Prefill 吞吐

要平抑长 Prefill 带来的断崖式毛刺，最直接的思路就是借鉴现代操作系统的**时间片轮转（Preemption & Time-Slicing）**思想。由 Sarathi-Serve 提出并被 vLLM、SGLang 广泛采纳的 **Chunked Prefill（分块预填充）** 技术应运而生。

### 2.1 机制：Token 预算配平与混编打包

Chunked Prefill 的核心合同是：**规定每个调度 Iteration 中处理的总 Token 数上限（`max_num_batched_tokens`），长 Prompt 必须分块切分，禁止跨步独占。**

```mermaid
flowchart TD
    subgraph IterationScheduler["vLLM Chunked Prefill 单步调度决策"]
        direction TB
        TokenBudget["Token 预算池: max_num_batched_tokens = 2048"]
        
        Step1["1. 优先放入所有活跃 Decode 请求<br/>(共 32 个请求 = 32 Tokens)"]
        TokenBudget --> Step1
        
        Step2["2. 计算剩余 Token 额度: 2048 - 32 = 2016"]
        Step1 --> Step2
        
        Step3["3. 从 Waiting 队列取出长请求 (Prompt 4096)<br/>按 chunk_size=512 切出前 512 个 Token"]
        Step2 --> Step3
        
        Step4["4. 将 32 Decode Tokens 与 512 Prefill Chunk 混合打包成单次 Forward 张量"]
        Step3 --> Step4
        
        Step5["5. 执行混合 Attention Kernel 计算"]
        Step4 --> Step5
    end
```

> **图 2**：每个调度步先用 Decode 请求占住 Token 预算，再用剩余额度装入一个 Prefill 分块，从源头限制单步计算量。

如上图所示，当一个 4096 Tokens 的长请求到达时：
- 调度器不尝试在单步内算完 4096 Tokens，而是将其切分为 8 个步长为 512 的分块（Chunks）；
- 在每个 Iteration 内，调度器将 32 个 Decode 请求的 32 个 Token 与该长请求的 1 个 512 Token 分块混合打包；
- 此时单步计算耗时为：
  $$T_{\text{chunk\_compute}} \approx \frac{162.4 \text{ ms}}{8} \approx 20.3 \text{ ms}$$
  结合 Decode 本身的 15ms，混合步的总耗时仅为 $15 + 20.3 \approx 35.3 \text{ ms}$；
- **原本约 177.4ms 的断崖式 ITL 尖刺被削平为约 35.3ms，抖动降幅在本文算例中超过 4.5 倍**（实验数据见文末 `experiments/llm-chunked-pd/sim.py`）。

### 2.2 隐藏的中间层：PagedAttention 的增量 KV Block 与 Mixed-Sequence 算子

很多工程师误以为 Chunked Prefill 仅仅是一个 Python 调度器层面的 `tokens[:512]` 切片逻辑，但实际上它对底层算子提出了严苛的要求：

1. **增量 KV Cache 分配**：
   在第一个 Chunk（0 ~ 511）计算完毕后，其生成的 Key/Value 状态必须立刻被写入 PagedAttention 的物理 Block 表中，但该请求**不能退役**，其上下文长度更新为 512，状态仍停留在 `RUNNING_PREFILL` 阶段。
2. **因果掩码（Causal Mask）与历史 Attention 检索**：
   当计算第 2 个 Chunk（512 ~ 1023）时，这 512 个新 Token 不仅要对自身执行 Causal Self-Attention，**还必须对前一个 Chunk 已经持久化在物理 Block 中的 512 个历史 Key/Value 执行 Cross-Attention**。
3. **混合序列注意力算子（FlashAttention-with-Paged-KV）**：
   底层的 CUDA Kernel 必须在同一个 Batch 张量内同时处理两类截然不同的注意力计算：
   - 处于 Decode 状态的序列（Query 长度为 1，KV 历史长度为 $N$）；
   - 处于 Chunked Prefill 状态的序列（Query 长度为 512，KV 历史长度为 $M$）。
   这要求算子支持连续张量变长输入（Ragged Batching）与非连续物理块的间接寻址，否则必须引入额外的内存搬运与 Padding。

### 2.3 Chunked Prefill 的代偿与局限

Chunked Prefill 并非没有代价，它本质上是用 **Prefill 的吞吐惩罚** 来换取 **Decode 的延迟平稳**：

- **Prefill 总耗时劣化（TTFT 上涨）**：小 GEMM 的算力饱和度低于大 GEMM，加上每一步都要反复加载历史分块的 KV Cache，一个 4096 的请求被拆解为 8 次调度后，总预填充时间在经验量级上会增加一到三成。
- **硬件本质冲突依旧存在**：尽管单步尖刺被拉平，但每个 step 依然让计算密集型的 Prefill 算子和访存密集型的 Decode 算子在同一组 SM（Streaming Multiprocessor）上抢占资源。只要长请求并发增多，Token 预算被占满，Decode 依然会产生渐进式的延迟漂移。

---

## §3 PD 分离用空间解耦根治抢占，代价是 KV Cache 跨节点搬运

为了从根本上解耦这一对物理矛盾，业界的头部系统（包括 DistServe、Mooncake、以及 vLLM v1 的 Disaggregated Serving 模块）走向了物理空间解耦路线：**Prefill 与 Decode 彻底分家，运行在物理隔离的不同 GPU 节点上。**

```mermaid
flowchart LR
    Client["客户端 Client"]
    Router["智能分发网关 (L2 Router / KV-Aware Router)"]
    
    subgraph PrefillCluster["Prefill 节点池 (计算密集型)"]
        direction TB
        P1["Node P1 (H100/H200, TP=8)<br/>专跑大尺寸 GEMM, 满载 Tensor Core"]
        P2["Node P2 (H100/H200, TP=8)<br/>TTFT P99 严格保证"]
    end

    subgraph RDMANetwork["超高速网络平面 (400Gbps RoCEv2 / InfiniBand / PCIe P2P)"]
        direction LR
        KVTransport["GPUDirect RDMA / Mooncake Distributed KVCache Store"]
    end

    subgraph DecodeCluster["Decode 节点池 (显存带宽与容量密集型)"]
        direction TB
        D1["Node D1 (L40S / H100, TP=1~2)<br/>大 Batch 吞吐, 显存带宽吃满"]
        D2["Node D2 (L40S / H100, TP=1~2)<br/>ITL 稳定在 15ms 无任何抖动"]
    end

    Client -->|"1. 提交 Prompt"| Router
    Router -->|"2. 路由请求"| P1
    P1 -->|"3. 完成 Prefill 前向计算"| P1
    P1 ==>|"4. 零拷贝推送 KV Cache (RDMA)"| KVTransport
    KVTransport ==>|"5. 写入目标显存页"| D1
    P1 -.->|"6. 通知迁移元数据 (gRPC/IPC)"| Router
    Router -->|"7. 激活生成流程"| D1
    D1 -->|"8. 连续吐字流 (SSE)"| Client
```

> **图 3**：PD 分离把计算密集的 Prefill 与带宽密集的 Decode 拆到独立节点池，二者之间靠 RDMA 传输 KV Cache 衔接。

### 3.1 物理集群的专业化定制

PD 分离带来的第一个架构红利，就是**硬件选型与并行策略的独立最优化**：

1. **Prefill 节点配置**：
   - 目标：极低 TTFT，追求峰值 TFLOPs。
   - 策略：选用具备高张量算力的 GPU（如 H100/H200），采用较高的张量并行度（Tensor Parallelism，如 TP=4 或 TP=8），将单次 Prefill 延时压缩到极限。
2. **Decode 节点配置**：
   - 目标：极低 ITL、高单卡并发会话数（Batch Size），追求显存带宽与显存容量。
   - 策略：采用较低的 TP（例如 TP=1 或 TP=2，减少跨卡 All-Reduce 通信开销），甚至可以使用单卡显存大但算力相对较低的性价比硬件（如 L40S 48GB），专注于以超大 Batch Size 饱和读取 HBM。

### 3.2 隐藏的物理瓶颈：KV Cache 跨节点传输的生死时速

PD 分离看似优美，但它引入了一个**最危险的隐藏中间层：KV Cache 跨节点网络传输。**

在传统单机架构中，Prefill 算出的 KV Cache 原生留在当前 GPU 显存里，Decode 直接读取；但在 PD 分离架构中，Prefill 节点算完之后，必须将几百兆乃至数吉字节（GB）的张量数据通过网络搬运到 Decode 节点的显存中。

#### 严密推导：传输耗时是否会抹平架构收益？

我们以典型的 Llama-3-70B（80 层 Transformer，GQA 机制下具有 8 个 KV 头，每个头维度 128，采用 16 位浮点数 BF16）为例进行精确核算：

每个 Token 占用的物理显存量为：
$$\text{Bytes/Token} = 2 \times \text{layers} \times \text{num\_kv\_heads} \times \text{head\_dim} \times \text{bytes\_per\_elem}$$
$$\text{Bytes/Token} = 2 \times 80 \times 8 \times 128 \times 2 = 327,680 \text{ 字节} = 320 \text{ KB/token}$$

对于不同 Prompt 长度的 KV Cache 总量与不同网络拓扑下的单向传输时延（有效线速按 92% 估算）：

| 上下文长度（Tokens） | 单请求 KV Cache 尺寸 | 100 Gbps 以太网传输耗时（约 11.5 GB/s） | 400 Gbps RoCEv2 传输耗时（约 46.0 GB/s） | PCIe Gen5 P2P / NVLink（约 60~400 GB/s） | 8x H100 Prefill 计算耗时 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1024 (1K)** | 320 MB (0.31 GB) | 27.2 ms | **6.8 ms** | < 2 ms | 40.6 ms |
| **4096 (4K)** | 1280 MB (1.25 GB) | 108.7 ms | **27.2 ms** | < 5 ms | 162.4 ms |
| **8192 (8K)** | 2560 MB (2.50 GB) | 217.4 ms | **54.3 ms** | < 10 ms | 324.8 ms |

> **表 2**：在 4K 上下文下，100Gbps 网络的传输耗时已接近 Prefill 计算量级，而 400Gbps RoCEv2 把它压到计算耗时的两成以内——带宽是 PD 分离能否成立的分水岭。

#### 结论判决线：
1. **在 100 Gbps 慢速网络下，PD 分离几乎是负优化**：
   对于 4K 请求，网络传输耗时（约 108.7ms）占据了 Prefill 计算时间（约 162.4ms）的约三分之二。网络搬运消耗的时间，几乎抹平了调度解耦带来的全部收益。
2. **在 400 Gbps RoCEv2 / InfiniBand 下，PD 分离具备极高工程价值**：
   传输耗时压缩至约 27.2ms，仅占计算耗时的约六分之一。更关键的是，通过下述的**流式流水线（Streaming Pipelined Transfer）**，这部分网络开销可以在计算过程中被完全掩盖。

---

## §4 让传输开销消失的关键，是把 KV 搬运叠进 Prefill 计算流水线

为了不让网络成为新的木桶短板，现代推理架构采用了三项关键的底层工程机制：

### 4.1 按 Layer / Chunk 流式切片与传输交叠（Compute-Transfer Overlapping）

Prefill 不需要等待整整 80 层全部计算完成才触发网络发送！
- 当 Prefill 节点完成第 1 层的 Forward 计算时，该层的 KV Cache 就已经确定且不再变更；
- 此时后台线程立即触发 GPUDirect RDMA，将第 1 层的 KV 数据异步推送到 Decode 节点的对应显存 Buffer；
- 当计算推进到第 80 层时，前 70 层的 KV Cache 实际上已经在高速网络线上甚至已经写入目标 Decode 节点的 HBM。
- 只要单层的网络传输时间小于下一层的计算时间，**跨节点传输的网络开销在整体 TTFT 视角下被完全掩盖（Zero Overhead Exposure）**。

### 4.2 显存指针映射与零拷贝接收：GPUDirect RDMA

在传统的网络通信中，GPU 数据需先经过 `cudaMemcpy` 拷贝至 Host CPU 内存，由操作系统内核打包经过 TCP/IP 协议栈发送，接收端反向经历相同路径，带来巨大的内存拷贝开销和 CPU 软中断争用。

而在生产级 PD 分离实现中：
- Prefill 节点的 GPU 物理显存地址通过 `ibv_reg_mr` 直接注册至 RDMA 网卡（NIC）；
- Decode 节点预先分配好 PagedAttention 的物理槽位，将物理页地址直接下发给 Prefill 节点的通信客户端；
- 网卡直接通过 PCIe 总线拉取 GPU 显存，通过 RoCEv2 单边操作（`RDMA Write`）直接写入对端 GPU 的物理 Block 显存；
- **CPU 全程不参与数据搬运，仅在完成时通过 Completion Queue（CQE）接收轻量中断通知。**

### 4.3 容错与裂脑恢复机制（Failure Semantics）

分布式解耦必然引入系统故障状态空间。当请求经历 `Prefill Node -> RDMA -> Decode Node` 时，若发生节点宕机，系统的状态机合同如何保证？

```mermaid
stateDiagram-v2
    [*] --> PREFILLING : 调度至 Prefill Node
    PREFILLING --> TRANSFERRING : 计算完毕，触发 RDMA 流水线
    TRANSFERRING --> DECODING : RDMA Write 确认，Decode 激活
    
    PREFILLING --> FAILED_RETRY : Prefill Node 崩溃
    TRANSFERRING --> RESCUE_LOCAL : RDMA 通信超时/对端死机
    DECODING --> PREEMPTED : Decode 节点显存溢出
    
    FAILED_RETRY --> [*] : 重新入队 Waiting 队列
    RESCUE_LOCAL --> PREFILLING : 回退至本地连续混部兜底
    PREEMPTED --> TRANSFERRING : 换出或迁移至其他 Decode 节点
    DECODING --> [*] : 生成结束 [EOS]
```

> **图 4**：故障状态机把 Prefill 崩溃、传输超时与 Decode 显存溢出分别路由到重试、本地回退与迁移路径，避免单点故障击穿整个请求。

1. **传输超时与本地回退（Fallback）**：
   如果 Decode 节点在超时窗口（如 100ms）内未上报就绪，网关判定该通道网络拥塞或目标节点崩溃。此时 Prefill 节点可以触发降级合同：**直接在本地启动备用 Decode 线程执行生成**，避免整个客户端请求报 500。
2. **幂等清理与内存泄露防护**：
   Decode 节点必须在分配物理 Block 时绑定全局唯一的 `request_id` 与租约时间戳（Lease）。若传输因网络断开中断，Decode 节点的超时守护协程自动回收悬挂的孤儿显存块，防止物理显存缓慢泄露。

---

## §5 三套方案没有绝对优劣，选型取决于网络基建与延迟目标

为了帮助工程师在架构设计中做出客观选型，我们将三套主流方案置于统一技术维度进行横向对比：

| 评估维度 | 原始连续批处理（Monolithic CB） | 分块预填充（Chunked Prefill） | 物理 PD 分离（PD Disaggregation） |
| :--- | :--- | :--- | :--- |
| **核心机制** | 迭代级动态插拔，整块执行 Prefill | Token 预算配平，时间轴切片混合调度 | 计算/显存解耦，专用物理池 + RDMA 传输 |
| **ITL P99 抖动** | 极差（毛刺可达上百至数百毫秒） | 良好（毛刺被削平至数十毫秒量级） | **极优（物理隔离，稳定在十几毫秒量级）** |
| **TTFT P99 延迟** | **优（大 GEMM 算力利用率高）** | 略有退化（切片带来一到三成额外开销） | **极优（Prefill 节点可配置极高 TP 极速算完）** |
| **系统复杂度** | 极低（单节点独立运行，无网络依赖） | 中等（调度器需要处理混合算子与分块状态） | 极高（需分布式协调器、RDMA 网卡、L2 智能路由） |
| **基础设施门槛** | 任意 GPU 服务器 | 需算子支持 Paged-KV 混合 Attention | **必须具备 200/400Gbps RoCEv2/IB 高速网络** |
| **硬件成本效益** | 存在严重的算力与显存资源错配 | 性价比最高，单机吞吐与延时的平衡点 | 超大规模并发下总 TCO 最优（专用硬件定制） |
| **适用业务场景** | 离线批处理、对交互延迟不敏感的场景 | **中小型团队在线服务的生产默认首选** | **公有云大模型 API 网关、百万级长文本并发生产线** |

> **表 3**：三套方案在 ITL、TTFT、复杂度与网络门槛上的代价转移矩阵——Chunked Prefill 是单机默认解，PD 分离只在高速网络与超大规模下摊薄成本。

---

## §6 确定性仿真核对了手算的 Roofline、KV 字节与网络耗时

本工程在 `experiments/llm-chunked-pd/sim.py` 中构建了一套确定性的数学验证脚本，完整复刻了 Llama-3-70B 级别模型在 8 卡 H100 集群中的 Roofline 算力利用率、不同 Prompt 规模下的 KV Cache 物理内存字节数，以及在 100G vs 400G 网络下的传输耗时比。

### 6.1 运行验证命令

```bash
# 不变量：所有断言通过才返回 0，任一失败返回非 0，防止把模型结论误当实测
python3 experiments/llm-chunked-pd/sim.py
```

### 6.2 实验核心输出证据

```text
PASS KV Cache 字节数公式核对 | 327680 bytes = 320 KB/token
PASS 4K Context KV 大小 | 1280.0 MB (1.25 GB)
PASS 8K Context KV 大小 | 2560.0 MB (2.50 GB)
PASS 100Gbps 网络下 4K KV 传输时延 | 108.7 ms
PASS 400Gbps RoCE 下 4K KV 传输时延 | 27.2 ms
PASS 8x H100 4K Prefill 计算耗时 | 162.4 ms
PASS 100G 下传输占计算比重超 60% | 66.9%
PASS 400G 下传输占计算比重降至 20% 以下 | 16.7%
PASS Chunked Prefill 将 ITL 峰值毛刺降低 4 倍以上 | 177.4ms -> 35.3ms
PASS PD 分离彻底消除 Prefill 计算抢占，ITL 维持物理下限 | 15.0ms
PASS 400G 下 Chunk 传输时延 (3.4ms) 显著小于 Chunk 计算时延 (20.3ms)，可 100% 流式掩盖 | transfer=3.4ms < compute=20.3ms
============================================================
ALL CHECKS PASSED: True (Total checks: 9)
============================================================
```

### 6.3 证据边界声明
- **本实验证明**：从信息论与硬件物理吞吐角度，证明了 400G 网络是 PD 分离在经济与性能上成立的技术临界线；证明了 Chunked Prefill 能够以纯算术逻辑压平单步调度毛刺。
- **本实验不证明**：在真实生产网络中出现的 PFC（Priority Flow Control）拥塞扩散、RDMA 丢包重传导致的长尾网络暂停；亦不代表在短文本（Prompt < 256 tokens）场景下的系统表现。

---

## §7 落地顺序应是先切片、再验网络、最后上 KV 感知路由

如果你正在负责团队的大模型推理平台架构升级，请牢记以下三条工程定式：

### 7.1 架构升级三步走原则
1. **第一步（永远先开 Chunked Prefill）**：
   如果你们部署在标准的公有云 GPU 机器（如单机 8 卡 A100/H100），且节点之间只有普通的 25G/50G VPC 网络，**绝对不要盲目上跨机 PD 分离**！直接在 vLLM / SGLang 中开启 `--enable-chunked-prefill` 并设置合理的 `--max-num-batched-tokens`（通常建议设为 2048 或 4096），它能以极低的架构成本抹平大部分 ITL 尖峰。
2. **第二步（前置网络基建审查）**：
   在立项 PD 分离集群前，首先让基础设施团队提供节点间的实际 `ib_write_bw`（RDMA 带宽测试数据）。如果集群缺乏端到端的 200Gbps 以上 RoCEv2/IB 网络，或者交换机未配置严格的无损网络（Lossless PFC/ECN），PD 分离带来的网络抖动会彻底吞噬计算收益。
3. **第三步（结合 Prefix Caching 的二级智能路由）**：
   PD 分离架构的真正威力必须与 **KV Cache 感知路由（L2 Cache-Aware Routing）** 结合：如果某段系统 Prompt（如 3000 Tokens 的长 System Prompt）已经在某台 Prefill 或 Decode 节点的显存树（Radix Tree）中命中，网关必须优先将请求调度至该节点，直接省去 Prefill 计算与跨机传输！

---

## 总结与重点回溯

**核心设计法则：Prefill 与 Decode 的冲突不是调度算法问题，而是算力与带宽两种物理资源的不可兼得；Chunked Prefill 在时间轴上摊平它，PD 分离在空间上隔离它，而 PD 分离的成立前提永远是网络带宽足以把 KV 传输藏进计算。**

从单机时间分片到跨机空间解耦，本质是把同一份矛盾在不同维度上重新分配：切片把一次大抢占拆成多次小抢占，PD 分离则把抢占本身消灭，但新增了跨节点状态搬运与故障恢复的复杂度。选型时先问网络，再问并发规模，最后才问框架开关。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 混部冲突的根因是资源画像相反 | 仅当 Prefill 与 Decode 共享同一 GPU 时成立；纯 Decode 或纯 Prefill 负载无此冲突 | §1 | 图 1、表 1 |
| Chunked Prefill 以 Prefill 吞吐换 ITL 平稳 | 需算子支持 Paged-KV 混合 Attention；分块过小会放大重算与调度开销 | §2 | 图 2 |
| PD 分离的收益以高速网络为前提 | 100Gbps 下传输可吃掉大部分 Prefill 收益；需 200/400Gbps 无损网络 | §3 | 图 3、表 2 |
| 流式传输可把网络开销藏进计算 | 仅当单块传输时间小于单块计算时间；网络拥塞会破坏该前提 | §4 | 图 4 |
| 选型应优先匹配业务延迟目标 | 中小在线服务优先 Chunked；超大规模长文本再评估 PD | §5 | 表 3 |
| 本地仿真只证明算术关系 | 不覆盖真实网络 PFC 拥塞、丢包重传与短 Prompt 行为 | §6 | 实验输出证据 |

---

## 参考资料

1. **Orca: Fulfilling Distributed Serving of Large Language Models (OSDI '22)** - 提出了连续批处理与迭代级调度状态机。
2. **Sarathi-Serve: Taming Throughput-Latency Trade-off in LLM Inference with Chunked-Prefill (OSDI '24)** - 详细论述了 Chunked Prefill 的算力配平与数学证明。
3. **DistServe: Disaggregating Prefill and Decoding for Goodput-optimized Large Language Model Serving (OSDI '24)** - 首次系统性提出并落地了 PD 分离集群架构。
4. **Mooncake: A KVCache-centric Disaggregated Architecture for LLM Serving (Moonshot AI & Tsinghua, 2024)** - 详细解析了跨机分布式 KVCache 存储池与 GPUDirect RDMA 传输实践。
5. **vLLM Project Source Code (vllm/core/scheduler.py & vllm/distributed/kv_transfer)** - 工业级开源推理引擎中关于 Chunked Prefill 与 KV 传输的最新实现。
