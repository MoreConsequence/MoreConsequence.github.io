---
title: "面向大模型与 Agent 的 AI 网关架构演进与第一性原理"
description: "传统微服务网关（Kong/Nginx）的默认假设在 LLM 与 Agent 流量下会逐条失效：SSE 长连接改变并发模型，Token 取代 QPS 成为计量单位，无状态轮询打碎 KV Cache，HTTP 200 也可能意味着截断或拦截。本文从第一性原理推导 AI 网关的系统合同，拆解 Envoy Agent Router 的 ExtProc + UDS 数据面，并给出两层网关拓扑与三个生产反例。"
publishedAt: "2026-09-23"
updatedAt: "2026-12-07"
tags: ["AI网关", "LLM", "Agent", "Envoy", "系统架构", "高并发", "Prompt Caching", "MCP协议"]
category: "大模型与智能体系统"
series: "面向大模型与 Agent 的 AI 网关实战"
draft: false
featured: true
---

# 面向大模型与 Agent 的 AI 网关架构演进与第一性原理

**TL;DR：** 传统 API 网关建立在短连接、确定性路由、QPS 计量与无状态轮询四条公理上。接入大模型与 Agent 后，数十秒 SSE、Token 成本、前缀亲和与工具死循环会同时击穿这些假设。本文给出 AI 网关的三层系统合同、Envoy Agent Router 的 ExtProc + UDS 数据面，以及两层网关拓扑与三个生产反例。

## 前言

经典 API 网关的性能模型建立在四条公理上：连接短命、URL 决定路由、请求数近似成本、上游节点同质无状态。LLM 推理与 Agent 工具链把这四条同时改写，失效点因此不在某个插件，而在底层计量与调度假设。

本文先逐条拆开这些假设，再给出 AI 网关必须承担的三层系统合同；随后以 Envoy Agent Router 的 ExtProc + UDS 数据面为样本，说明合同如何落到进程边界，最后给出两层网关拓扑与三个生产反例。

> **核心命题卡**
> - **核心问题**：传统 API 网关的哪些底层假设会在 LLM / Agent 流量下失效，现代 AI 网关应以什么系统合同重建流量治理？
> - **核心判断**：架构分水岭不在协议转换插件，而在计量单位、连接生命周期、调度亲和与失败语义四处。Envoy Agent Router 用 ExtProc Sidecar + UDS 把 LLM 专属逻辑移出数据面主进程，是在性能与故障隔离之间的折中。
> - **适用边界**：适用于自建或混合 LLM 推理集群、需要多租户 Token 计量与 Agent 工具治理的场景；纯 SaaS 单模型、无并发与配额要求的轻量代理不必引入两层网关。
> - **跳读索引**：五条假设冲突 → §1；系统合同 → §2；Envoy 架构 → §3；请求生命周期 → §4；两层部署 → §5；生产反例 → §6；总结反查 → §末。

---

## §1 传统网关的五条公理，在流式、Token 与显存面前同时失效

把传统网关与大模型流量放在同一张表里，差异不是“协议多了一种”，而是每个维度的成本函数都变了。表 1 冻结六个维度：前五行对应被击穿的五条公理，第六行是 Agent 带来的治理对象扩展。

| 维度 | 传统微服务网关 (Kong/Nginx) | AI / Agent 网关 |
| :--- | :--- | :--- |
| **1. 连接与传输** | 毫秒级短连接 | 数十秒至数分钟, SSE 长连接流式 |
| **2. 内存与背压** | 固定 Content-Length 缓冲 | Chunked 无穷尽流，需零拷贝背压 |
| **3. 资源计量标尺** | 请求数 (QPS / RPS) | Token (Prompt + Completion) |
| **4. 负载均衡拓扑** | 无状态轮询 / 最小连接数 | 前缀亲和 (Prefix-Aware / KV) |
| **5. 失败与异常** | HTTP 状态码明确 (4xx/5xx) | 200 OK 内部截断/幻觉/死循环 |
| **6. 治理对象** | REST / gRPC API 接口 | 模型 + Prompt + MCP 工具代理 |

> **表 1**：传统微服务网关与 AI / Agent 网关在连接、缓冲、计量、调度与失败语义上的同轴对比。

```mermaid
flowchart LR
    subgraph Traditional["传统微服务流量模型 (Request-Response)"]
        direction TB
        C1["Client"] -->|"1. HTTP GET /api/v1/user<br/>(Body < 1KB)"| GW1["Nginx / Kong"]
        GW1 -->|"2. Upstream microservice<br/>Latency: 15ms"| S1["User Service"]
        S1 -->|"3. JSON Response (2KB)"| GW1
        GW1 -->|"4. Complete (Conn closed/pooled)"| C1
    end

    subgraph LLMAgent["Agent / LLM 流量模型 (Streaming + Prefix + Tools)"]
        direction TB
        C2["Agent Client"] -->|"1. POST /v1/chat/completions<br/>(Prompt: 64k tokens)"| GW2["AI Gateway"]
        GW2 -->|"2. Prefix Affinity Route<br/>(Hit KV Cache Node)"| S2["vLLM / SGLang Cluster"]
        S2 -.->|"3. SSE Chunks (TTFT: 200ms, Gen: 45s)"| GW2
        GW2 -.->|"4. Stream Buffer & Guardrail Inspection"| C2
        GW2 <-->|"5. Tool Interception & MCP Proxy"| MCP["MCP Tool Servers"]
    end
```

> **图 1**：请求-响应模型与流式 + 前缀 + 工具模型的分叉点——连接寿命与状态归属决定了网关是否必须保留会话上下文。图内延迟与 Token 数值仅用于示意量级，不作为实测基准。

图 1 左侧的短连接可以在任意节点间轮询；右侧的长流一旦落到错误的 GPU，前面缓存的 KV 就全部作废。两种流量对“状态放在哪里”的答案相反，这正是后续五条假设冲突的根源。

### 1.1 连接寿命从毫秒拉到分钟，缓冲策略先失效

传统网关默认上游在几十毫秒内返回完整响应体，线程在微秒级完成转发并归还连接池。SSE 把同一条连接拉长到数十秒甚至数分钟，网关的并发模型随之从“请求数”变成“活跃流数”。

- **连接数爆炸**：短请求下几百个长连接就能承载上万 QPS；长流下并发一万个推理就意味着一万个活跃 fd，上游与下游的文件描述符会先于 CPU 耗尽。
- **缓冲膨胀**：Nginx 默认 `proxy_buffering on`。若网关试图拼装完整响应再下发，既破坏首字延迟，也让工作进程内存随并发响应体线性增长。
- **慢客户端背压**：移动端丢包会让下游写入阻塞，而上游 GPU 仍在按生成速率产出 Token；缺少跨连接流控时，内核发送缓冲会被填满并反向传导到网关内存。

### 1.2 请求数不是成本单位，Token 才是

传统限流按 QPS / RPM 发放令牌桶，隐含假设是“每个请求消耗相近”。在 LLM 场景里，这个假设的误差可以达到几个数量级。

```text
# 不变量：限流器必须按可计量的资源消耗扣减，而不是按请求个数
# 同一租户的两个请求，输入/输出 Token 与显存占用可以相差数个数量级
请求 A: input=2 tokens, output=10 tokens
请求 B: input=128000 tokens, output=4096 tokens
```

若继续按请求数限流，租户并发发起少量长上下文请求就能耗尽集群显存；而大量轻量请求反而被 429 拦截。限流器必须从 QPS 迁移到 TPM（Tokens Per Minute）。

Token 计量还有一个分布式难题：请求到达时只有 Prompt Token 可预估，Completion Token 要到生成结束才确定。请求结束时才记账会留下超卖窗口；按 `max_tokens` 静态锁死又会虚耗配额。工程解法是“输入预扣、流式监控、完结结算”的两阶段状态机。

### 1.3 无状态轮询会打碎 KV Cache 与 Prompt Caching

传统网关把上游视为同质节点，轮询与最少连接数都假设“请求落在哪台机器，成本一致”。私有化推理集群不满足这个假设：Prefill 的成本取决于 Prompt 能否命中已缓存的 KV。

```text
# 不变量：相同前缀必须落到持有对应 KV Cache 的节点，否则 Prefill 全量重算
# 目标：把请求路由到已缓存该前缀的 GPU，而不是按连接数均匀摊开
Time(Prefill) = f(Prompt_Tokens)
若节点已缓存该 Prompt 的 KV Cache:
  -> 跳过对应前缀的 Prefill
若请求被轮询到没有该 KV Cache 的节点:
  -> 全量重算 Attention Key/Value
  -> 首字延迟与算力消耗同时上升
```

Agent 会话把这个问题放大：每一轮都在上一轮上下文后追加工具结果，前缀高度重叠。轮询会让同一会话在节点间跳跃，KV Cache 命中率跌到冰点。

```text
# 不变量：多轮会话的前缀只增不改，路由应保持会话亲和
Round 1: [System Prompt] + [User Input]
Round 2: [System Prompt] + [User Input] + [Tool Call 1]
Round 3: [System Prompt] + [User Input] + [Tool Call 1] + [Tool Call 2]
```

因此 AI 网关必须解析前缀指纹，用基数树或哈希环把相同上下文前缀的请求钉在同一台物理节点。调度依据从“连接数”变成“前缀归属 + 显存水位”。

### 1.4 HTTP 200 不再等于成功，降级必须读取响应体语义

传统微服务的失败边界由状态码界定：5xx 重试，429 退避，4xx 不重试。LLM 把失败藏进了 200 响应体：`finish_reason: "length"` 可能截断未闭合 JSON，安全护栏可能在流中插入终止事件，模型也可能因过载持续输出低质量内容。

| 失败形态 | HTTP 层可见信号 | 网关必须读取的语义 | 处理动作 |
| :--- | :--- | :--- | :--- |
| 上下文溢出 | 可能 200 | `finish_reason` / `usage` | 升配长上下文模型或拒绝 |
| 输出截断 | 200 | `finish_reason=length` | 标记不完整，禁止下游按完整 JSON 解析 |
| 上游过载 | 429 / 5xx / 高延迟 | 响应头与首 Token 时间 | 在首帧前热切换到后备模型 |
| 内容拦截 | 200 + 终止帧 | 流内事件 | 停止转发并释放上游 |

> **表 2**：HTTP 状态码无法覆盖的 LLM 失败形态；网关的降级判断必须建立在响应体与流内事件之上。

这意味着模型路由器不能只在连接层做重试。它要在首帧到达前完成主备切换，在流已开始后决定“截断并告知客户端”还是“继续并标记风险”。降级动作的粒度因此从请求级细化到帧级。

### 1.5 Agent 把治理对象扩展到工具协议、网络边界与预算

当调用方从人变成自主 Agent，网关面对的不再是稳定的 REST 端点，而是模型在运行时生成的工具调用。治理对象随之扩展到三处：工具协议、网络边界与预算。

- **MCP 代理**：Agent 的工具调用可能落在本地进程、企业微服务或远端 MCP Server。网关要承担 Schema 注册、参数校验、鉴权与转发，否则每个工具都要单独暴露给模型。
- **SSRF 边界**：工具参数中的 URL 由模型生成，具有概率性。网关必须在出口处阻断私网地址与元数据端点，不能把网络访问权直接交给模型。
- **死循环熔断**：ReAct 循环在工具持续失败时会反复重试。网关若只看单次请求，无法发现跨轮次的 A→B→A 震荡；必须对会话调用拓扑做指纹并设置预算上限。

---

## §2 AI 网关的系统合同：保证传输与配额，不保证语义确定性

合同先于实现。AI 网关对外承诺的能力可以分成三层：它保证什么、不保证什么、调用者仍需负责什么。把这三层写清，后面的架构选择才有判据。

| 合同层 | 内容 | 失效边界 |
| :--- | :--- | :--- |
| **保证** | 协议归一化、流式背压、配额不超卖、首帧前热倒换 | 依赖上游可观测的失败信号与分布式配额存储 |
| **不保证** | 模型输出语义确定、工具无限保活、Agent 长期记忆 | temperature>0、工具超时、记忆归属外部服务 |
| **调用者责任** | 断连通知、消费限流头、携带会话标识 | 客户端不取消会持续消耗 GPU；无稳定会话标识则前缀亲和失效 |

> **表 3**：AI 网关的三层系统合同；网关把不确定性隔离在边界外，而不是替调用者承担语义正确性。

### 2.1 网关保证可观测的传输与配额，不保证模型质量

- **协议标准化**：对外提供统一的 OpenAI 兼容输入输出，屏蔽 Anthropic、Vertex AI、私有 vLLM 与自研引擎的差异。
- **流式背压安全**：网关内存开销与活跃连接数保持线性关系，流式分片经过有界缓冲管线，不产生无界积压。
- **配额不超卖**：基于分布式两阶段预扣，租户的 TPM / RPM 限额在跨节点集群内保持在可接受的时间窗口内。
- **故障透明自愈**：下游模型节点离线或返回 5xx / 429 时，网关在流式首帧到达前完成无感热倒换。

### 2.2 网关不承担语义确定性、无限保活与 Agent 记忆

- **不保证输出语义确定**：网关负责传输、转换与过滤，不保证两次相同请求得到相同 Token 序列；即使 temperature=0，也只在中立缓存命中时缩小差异。
- **不保证工具无限保活**：对 Agent 发起的长耗时工具调用，网关设置硬性超时，不承诺无期限阻塞等待下游慢服务。
- **不存储全量 Agent 状态**：网关只负责网络层会话亲和与流式检查，长期记忆仍归属专业的数据服务。

### 2.3 调用者必须完成取消传播、限流头消费与会话标识

- **取消传播**：用户关闭页面时，客户端必须通过 `RST_STREAM` 或关闭 TCP 连接通知网关，网关才能向上游发送取消信号。
- **消费限流头**：客户端应读取 `x-ratelimit-remaining-tokens`、`x-cache-status` 与 `Retry-After`，配合自适应退避。
- **携带会话标识**：若希望获得 Prompt Caching 亲和加速，调用方应在 Header 或请求体传递稳定会话标识或前缀特征。

---

## §3 Envoy Agent Router 把 LLM 逻辑移出数据面主进程，是性能与隔离的折中

开源工业界形成两条路线：基础设施优先派以 Envoy 数据面为核心，业务代理优先派以独立进程追求模型覆盖。前者适合多租户与 Kubernetes 集成；后者的优势是配置灵活，代价是每跳多一层进程与网络开销。

Agent Router 的设计哲学可以概括为：高并发流量搬运交给 Envoy，LLM 专属逻辑卸载到控制器与外置处理器。

```mermaid
flowchart LR
    Client["Agent Client"] -->|"HTTPS / SSE"| Listener

    subgraph DataPlanePod["Data Plane (Per-Pod High Performance Ingress)"]
        direction LR
        subgraph EnvoyCore["Envoy Proxy (C++)"]
            direction TB
            Listener["TLS / HTTP2 / HTTP3 Listener"]
            ExtProcFilter["External Processor (ExtProc)"]
            RouterFilter["Envoy Router & Rate Limit"]
            
            Listener --> ExtProcFilter --> RouterFilter
        end

        subgraph ExtProcSidecar["ExtProc Engine (Go / Rust Sidecar)"]
            direction TB
            TokenCounter["BPE Token Calculator & Quota"]
            Transform["Protocol Transform (OpenAI <-> Bedrock)"]
            Guardrails["Regex & Embeddings Guardrails"]
        end

        ExtProcFilter <===>|"UDS (Zero Hop)"| ExtProcSidecar
    end

    subgraph ControlPlane["Control Plane (Kubernetes Operator)"]
        direction TB
        CRD["AI Gateway CRDs"] --> ARC["Agent Router Controller"] --> EGC["Envoy Gateway Controller"] --> ExtServer["Extension Server"]
    end

    ExtServer -.->|"Dynamic xDS Stream"| EnvoyCore
    RouterFilter -->|"Upstream HTTP Stream"| Backends["Upstream LLM Serving (vLLM / SaaS)"]
```

> **图 2**：Envoy 持有数据面，ExtProc Sidecar 持有 LLM 专属状态；UDS 把两者压在同一 Pod 内，控制面只通过 xDS 下发路由与策略。

### 3.1 ExtProc + UDS 同时获得性能与进程级故障隔离

Envoy 的扩展方式有三种，代价分别落在不同层：

| 扩展方式 | 隔离性 | 性能 | 维护成本 |
| :--- | :--- | :--- | :--- |
| C++ 内核修改 | 差，崩溃会拖垮整个网关进程 | 最高 | 最高 |
| Wasm 插件 | 好 | 高，但复杂 JSON 转写存在内存复制 | 中 |
| ExtProc Sidecar + UDS | 进程级隔离 | 同 Pod 内无跨节点网络跳步 | 中，需管理 Sidecar 生命周期 |

> **表 4**：三种 Envoy 扩展方式的隔离性、性能与维护成本；ExtProc 的折中点是把故障域限制在 Sidecar。

Agent Router 选择把 ExtProc 作为同 Pod Sidecar，并通过 Unix Domain Socket 通信。这样既避免跨节点网络调用的序列化开销，也保住了进程级故障隔离：ExtProc 发生 Panic 时，Envoy 主进程仍可执行熔断放行或降级策略。

Sidecar 还可以用 Go 或 Rust 编写，直接复用分词器与安全规则生态。代价是控制面必须管理 Sidecar 的生命周期、版本与资源配额，运维复杂度从“一个代理进程”变成“一组同 Pod 进程”。

### 3.2 Higress 用 Wasm 单进程流水线换取热插拔

Higress 走的是深度集成 Envoy Wasm 的路径：`ai-proxy` 插件编译为 WebAssembly 字节码，加载进 Envoy 内存。

- **单进程操作线性内存**：对高吞吐的小报文流式注入，例如在 SSE 流中插入水印或屏蔽敏感词，Wasm 可以避免跨进程拷贝。
- **动态热插拔**：通过 Istio 控制面下发 Wasm OCI 镜像，无需重启网关即可更新模型路由与工具拦截规则。
- **代价**：复杂协议转写仍受 Wasm 内存模型限制，重逻辑更适合外置处理器，而不是全部塞进 Wasm。

---

## §4 一条请求穿过网关时，状态所有权在四个边界上转移

把请求生命周期压缩成六个状态，可以看出网关到底在哪些点上持有状态、在哪些点上必须放手。

```mermaid
flowchart LR
    S1["1. 连接握手与协议归一化<br/>• HTTP/2 / HTTP/3 双向流<br/>• API Key 鉴权与租户提取"] -->
    S2["2. Token 预估与两阶段记账<br/>• 轻量 BPE 快速分词<br/>• Redis 令牌桶预扣"] -->
    S3["3. 前缀分析与亲和调度<br/>• Radix 树前缀哈希<br/>• 路由至热 KV Cache GPU"] -->
    S4["4. 上游连接与背压转发<br/>• 零拷贝管道<br/>• Epoll OUT 动态背压"] -->
    S5["5. 流式过滤与 MCP 劫持<br/>• 正则流式窗口扫描<br/>• 实时 tool_calls 拦截"] -->
    S6["6. 终结统计与配额结算<br/>• 解析 [DONE] 帧 usage<br/>• Redis 多退少补对账"]
```

> **图 3**：一个 Agent 请求的六个状态；网关在 2、3、5、6 四处持有不同所有权，任何一处复制状态都会引入一致性问题。

状态 1 到 2 之间，网关持有租户身份与预扣额度；状态 3 把前缀指纹交给路由层，但 KV Cache 的所有权仍在推理节点；状态 4 之后，缓冲区所有权在网关与客户端之间转移；状态 6 才把预扣额度结算为实际用量。

---

## §5 生产拓扑必须分两层：全局治理与推理协同属于不同故障域

单个网关很难同时优化“全局安全与成本”和“单次推理的首字延迟”。两层拓扑把这两类目标拆到不同故障域，也把扩容单位从“网关副本”与“GPU 节点”分开。

```mermaid
flowchart LR
    Client["Client / Agent Apps"] --> GlobalLB["Global Load Balancer"] --> T1_GW

    subgraph TierOne["Tier 1: 全局入口网关 (Global Ingress)"]
        direction TB
        T1_GW["Envoy Agent Router<br/>(Cluster Ingress)"]
        Auth["SSO / API Key 认证"]
        FinOps["全局预算配额 (TPM/RPM)"]
        Router["跨云多模型灾备路由"]
        
        T1_GW --- Auth
        T1_GW --- FinOps
        T1_GW --- Router
    end

    T1_GW -->|"SaaS 公有模型"| SaaS["公有云模型<br/>(OpenAI / Anthropic API)"]
    T1_GW -->|"私有化模型请求"| T2_GW

    subgraph TierTwo["Tier 2: 推理协同网关 (Serving Ingress)"]
        direction TB
        T2_GW["SGLang / vLLM 网关<br/>(Model Ingress)"]
        PrefixCache["Prefix Hash Ring (Radix 树)"]
        ChunkedPrefill["Chunked Prefill & PD 分离"]
        GPUHealth["GPU 显存水位排队负载均衡"]

        T2_GW --- PrefixCache
        T2_GW --- ChunkedPrefill
        T2_GW --- GPUHealth
    end

    subgraph GPUCluster["私有化 GPU 推理集群 (Infra Mesh)"]
        direction TB
        Node1["GPU Worker 01 (vLLM / Hit)"]
        Node2["GPU Worker 02 (vLLM / Cold)"]
        Node3["GPU Worker 03 (SGLang)"]
    end

    T2_GW --> Node1
    T2_GW --> Node2
    T2_GW --> Node3
```

> **图 4**：两层网关把全局身份 / 配额与推理前缀 / 显存水位拆到不同故障域；Tier 1 的失败影响全站入口，Tier 2 的失败只影响单个推理池。

| 维度 | Tier 1 全局入口 | Tier 2 推理协同 |
| :--- | :--- | :--- |
| **部署位置** | 企业 VPC 入口 | GPU 集群同机房或同专线 |
| **持有状态** | 租户、配额、密钥、跨云路由 | 前缀哈希、显存水位、排队队列 |
| **失败影响** | 全站入口 | 单个推理池 |
| **扩容单位** | 网关副本 | GPU 节点 |

> **表 5**：两层网关的职责与故障域对比；把推理细节上提到 Tier 1 会让全局入口承担不必要的扩缩容耦合。

### 5.1 Tier 1 只做全局治理，不碰推理细节

- **统一身份与权限**：对接企业 IAM、OAuth2 与动态 API Key 生命周期。
- **FinOps 成本核算**：多租户配额分配、部门成本分摊、跨云价格最优路由。
- **安全护栏第一道防线**：全局敏感词脱敏、基础黑白名单、防暴力破解与 DDoS。
- **多云抽象**：对外暴露一套 API，底层透明跨 Azure OpenAI、AWS Bedrock 与 Vertex。

### 5.2 Tier 2 只做推理协同，不承担全局身份

- **前缀对齐路由**：维系 Radix 树，把相同上下文前缀的请求送到持有对应 KV Cache 的 GPU。
- **显存水位排队**：实时感知各实例的 `num_running_reqs` 与 `gpu_cache_usage_sys`，做动态排队。
- **流水线协同**：配合 Chunked Prefill 的时间片切分，防止大 Prompt 阻塞并发小请求。

---

## §6 三个生产反例说明：默认缓冲、取消不传播与同步审查都会放大代价

以下反例都来自“把传统网关默认值直接搬到 LLM 流量”的路径。每个反例只改一个变量，代价却落在不同层。

### 6.1 默认缓冲把流式退化为整段等待

某团队用 Nginx 代理大模型，业务看到的现象是前端等待数十秒后一次性吐出全部内容。根因不是模型慢，而是 `proxy_buffering on` 与 `proxy_buffers` 让 Nginx 攒满缓冲区才向客户端 Flush。

```nginx
# 不变量：SSE 分片必须即时下发，不能被网关攒满缓冲区
proxy_buffering off;
proxy_cache off;
# 不变量：HTTP/1.1 长连接与 chunked 编码是流式透传的前提
proxy_set_header Connection '';
proxy_http_version 1.1;
chunked_transfer_encoding on;
```

### 6.2 取消不传播会让 GPU 继续计算

前端用户点击“停止生成”或关闭页面后，若网关只断开与客户端的连接，却没有向后端 vLLM 发送取消信号，推理引擎仍会把剩余 Token 算完。账单因此继续增长，GPU 显存也继续被占用。

正确做法是双向取消传播：一旦下游连接断开，网关立即向上游发送 `RST_STREAM` 或等价的取消请求，释放计算资源。

### 6.3 同步重型审查会把网关自身变成瓶颈

把大号语义分类器同步挂在转发主路径上，会让网关 CPU 随请求量线性吃满，吞吐被审查延迟锁死。安全护栏应采用分层流水线：

- **前置主路径**：用 Aho-Corasick 多模自动机执行确定性敏感词与正则匹配，只处理已知模式。
- **深度审查异步化**：用轻量小模型或流式前置预审，绝不在关键链路上挂载耗时显著超出主路径预算的重型分类器。

---

## 总结与重点回溯

AI 网关的架构分水岭不在协议转换，而在四个计量与调度假设：连接寿命、成本单位、前缀归属与失败语义。把这四处改对，插件生态才有意义；只加一个 Key 轮询插件，传统网关的默认值仍会在流式与长上下文下失效。

```mermaid
flowchart LR
    subgraph Track1["阶段一：基础架构与路由加速"]
        direction LR
        P1["01 架构总纲<br/>(已完成)"] --> P2["02 SSE 流式传输<br/>(见 AI 后端 02)"] --> P3["03 智能模型路由<br/>(见 AI 后端 15)"] --> P4["04 前缀感知与缓存<br/>(见 AI 后端 05)"]
    end

    subgraph Track2["阶段二：计量治理与安全护栏"]
        direction LR
        P5["多租户 Token 限流<br/>(见 AI 后端 21)"] --> P6["语义缓存架构<br/>(见 AI 后端 04)"] --> P7["MCP 协议网关<br/>(见 AI 后端 06)"] --> P8["08 实时安全护栏<br/>(NeMo 双层防御)"]
    end

    Track1 --> Track2
```

> **图 5**：八篇系列的机制分工——本篇负责总纲与两层拓扑，后续篇目分别深入流式、路由、前缀、计量、缓存、MCP 与护栏。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| :--- | :--- | :--- | :--- |
| QPS 计量在 LLM 下失效 | 单请求 Token 方差大时成立；固定长度请求可继续用 QPS | §1.2、§2 | 表 1、表 3 |
| SSE 长流必须关闭缓冲并做背压 | 上游支持流式且客户端可消费增量；否则退化为整段响应 | §1.1、§6.1 | 图 1、代码块 |
| 前缀亲和优先于无状态轮询 | 上游存在 KV Cache 或 Prompt Caching；无缓存时收益消失 | §1.3 | 图 1 |
| HTTP 200 不代表成功 | 模型以 200 返回截断、拦截或低质量内容时成立 | §1.4 | 表 2 |
| ExtProc + UDS 换取隔离与零网络跳步 | 同 Pod Sidecar 可部署；跨节点部署时收益消失 | §3、§3.1 | 图 2、表 4 |
| 两层网关拆分全局治理与推理协同 | 同时存在多租户入口与私有 GPU 集群 | §5 | 图 4、表 5 |
| 取消必须传播到上游 | 网关能观测客户端断连；否则只能等超时回收 | §6.2 | — |
| 安全审查必须分层异步 | 主路径只做确定性匹配；重型分类器可旁路或异步 | §6.3 | 图 5 |

> **表 6**：核心判据、成立边界与正文锚点；最后一列用于从结论反查图表与机制位置。

---

## 参考资料

1. **Agentic AI Foundation (AAIF)**: *Agent Router (formerly Envoy AI Gateway) Architectural Specification & Data Plane Design*, CNCF / AAIF, 2025.
2. **IETF RFC 9113**: *HTTP/2 - Section 5.2 Flow Control & Section 8.1 HTTP Message Exchanges*, Internet Engineering Task Force.
3. **IETF RFC 9112**: *HTTP/1.1 - Section 7 Chunked Transfer Coding*, Internet Engineering Task Force.
4. **W3C Recommendation**: *Server-Sent Events (SSE) Interface Specification*, W3C, 2015.
5. **Alibaba Cloud & CNCF**: *Higress AI Gateway Architecture & WebAssembly Plugin Ecosystem*, 2024.
6. **Anthropic**: *Model Context Protocol (MCP) Architecture Specification*, 2024.
7. **Zheng, L., et al. (2024)**: *SGLang: Efficient Execution of Structured Language Model Programs*, arXiv:2312.07104. (RadixAttention 与前缀哈希协同).
8. **Kwon, W., et al. (2023)**: *Efficient Memory Management for Large Language Model Serving with PagedAttention*, ACM SOSP 2023.
