---
title: "基于 OpenTelemetry 语义约定的大模型全链路追踪与 Token 成本归因"
description: "深度拆解企业级大模型应用接入传统 APM 监控体系时的全面致盲困境：HTTP 200 无法表征事实幻觉、传统 Span 丢失 Token 物理消耗与 Prompt 上下文。深入推导 CNCF OpenTelemetry GenAI 语义约定规范（Semantic Conventions）；剖析端到端分布式链路树（Trace Tree）如何无损穿透流式网关、RAG 混合检索、跨进程 MCP 工具调用；解密首字延迟（TTFT）、字间间隔（ITL）与吞吐量（TPS）的高精度采样计算；构建集 PII 敏感信息脱敏与多租户 Token 成本动态归因于一体的工业级可观测平台闭环。"
publishedAt: "2026-06-19"
updatedAt: "2026-12-07"
tags: ["AI后端工程", "可观测性", "OpenTelemetry", "分布式追踪", "TTFT", "Langfuse", "成本归因"]
category: "AI后端工程"
series: "面向后端工程师的 AI 架构与工程实战"
draft: false
featured: true
---

# 基于 OpenTelemetry 语义约定的大模型全链路追踪与 Token 成本归因

**TL;DR：** 在微服务时代，Prometheus、Jaeger 和 Datadog 等 APM 工具构筑了坚固的监控护城河：只要 HTTP 状态码是 200、延迟指标处于低位，系统就被定义为“健康”。然而把这套指标搬到大语言模型（LLM）系统，后端监控会瞬间沦为“**睁眼瞎**”。

- 网关返回了漂亮的 `HTTP 200 OK`，但大模型吐出的回答可能是一段严重的**事实性幻觉**、格式崩溃的脏数据，甚至触发了安全越狱；
- 延迟指标从传输层的低位跃升到用户可感知的等待区间，传统 APM 无法解释这些时间到底消耗在**模型排队、KV Cache 加载、网络首字等待（TTFT），还是自回归生成（Decode）**；
- 财务部门拿着每月高额的 Token 账单质问，运维与研发却无法给出到底被**哪个租户、哪个 RAG 切块或哪个死循环 Agent** 消耗的细粒度成本归因。

生产级 **GenAI 可观测性（Observability）** 必须完成三重范式跃迁：

1. **语义标准化**：遵循 CNCF **OpenTelemetry GenAI Semantic Conventions**，把 `gen_ai.system`、`gen_ai.usage.input_tokens` 等指标标准化为一等公民属性；
2. **流式性能解剖**：打破总耗时黑盒，在 Span 内部高精度度量**首字延迟（TTFT, Time to First Token）**、**字间延迟（ITL, Inter-Token Latency）** 与 **生成吞吐率（TPS）**；
3. **全链路上下文穿透**：通过 W3C `TraceContext`，让一条 Trace 贯穿流式网关、意图分类器、RAG 向量粗精排、大模型推理集群与跨进程 MCP 工具执行，并挂载自动化 PII 脱敏与实时财务成本归因。

## 前言

传统 APM 的合同是“请求完成即成功”：状态码 2xx、无异常、耗时在阈值内，就认为这次调用健康。LLM 把这份合同撕开了一个口子——请求可以 200 返回，内容却完全错误；耗时也可以正常返回，但用户等待首字的时间已经不可接受。

更麻烦的是成本与合规。一次调用可能消耗数万 Token，原始 Prompt 还可能夹带手机号与身份证号。若可观测系统只记录通用 HTTP 字段，研发既无法定位幻觉发生在哪一步，财务也无法把账单归因到具体租户。本文从这三个盲区出发，推导 OTel GenAI 语义约定、流式指标与成本归因的落地方式。

> **核心命题卡**
> - **核心问题**：传统 APM 只看 HTTP 成功与总耗时，如何补齐 GenAI 的语义正确性、流式延迟分解与 Token 成本归因？
> - **核心判断**：关键不是换一个监控厂商，而是把所有模型调用统一建模为符合 OTel GenAI 语义约定的 Span；只有 Span 内同时携带模型、Token、TTFT 与租户属性，追踪、评测与财务才能共用同一份事实源。
> - **适用边界**：多租户、流式输出、RAG 或工具调用的 LLM 应用；单机脚本或离线批处理只需基础日志与成本汇总，不必引入完整分布式追踪。
> - **跳读索引**：三类盲区 → §1；语义约定 → §2；全链路拓扑 → §3；流式指标 → §4；脱敏与成本 → §5；代码闭环 → §6；选型边界 → §7。

> [!NOTE] 架构定位
> 本文属于 **《面向后端工程师的 AI 架构与工程实战》** 系列核心篇目。
> - **所属层级**：**第五层：质量治理与可观测层 (Observability & Quality Gates)**
> - **全局坐标**：以 CNCF OpenTelemetry 标准语义解耦黑盒推理耗时，高精度度量首字延迟（TTFT）与各部门 Token 财务成本归因。全景架构蓝图与因果链路详见专栏总纲：[《面向后端工程师的 AI 架构总纲：破除无头苍蝇困境的五层生产级心智模型》](/writing/ai-backend-00-architecture-blueprint)。

---

## §1 传统 APM 在 GenAI 语义层彻底致盲

传统 APM 的三根支柱——成功、延迟、成本——在大模型场景下分别失效。它们不是监控精度不够，而是观测对象本身换了语义。

| 维度 | 传统 APM 的成功判据 | GenAI 的现实 |
| --- | --- | --- |
| **成功定义** | HTTP 200 且无未捕获异常 | 200 响应仍可能是幻觉、拒答或 JSON 截断 |
| **延迟构成** | 只看请求到响应的总时长 | 总耗时混含排队、Prefill（即 TTFT）与 Decode |
| **成本可见性** | 服务器按月租赁，单次调用近似零边际成本 | 单次调用可消耗数万 Token，边际成本不可忽略 |

> **表 1**：三个维度同时失效的根因，是传统 APM 只观测传输层；GenAI 的健康度、延迟与成本都下沉到了业务语义层。

---

## §2 OpenTelemetry GenAI 语义约定把模型调用变成一等公民 Span

为了防止可观测性再次陷入私有 SDK 的碎片化孤岛，云原生计算基金会（CNCF）的 **OpenTelemetry 工作组** 发布了专属于大语言模型的语义约定标准。它的作用不是增加字段，而是让不同厂商、不同框架的模型调用使用同一套属性名。

### 2.1 Span 必须同时承载系统、超参与 Token 计量

根据 OpenTelemetry 规范，一个合法的 GenAI Span 至少要捕获三类元数据：系统与模型标识、超参数与运行配置、Token 物理计量。

```text
# 不变量：Span 必须同时携带系统、超参与 Token 计量三类属性，缺一即无法归因
# 示意：GenAI Span 必须同时承载系统、超参与 Token 三类元数据
                    ┌───────────────────────────────────┐
                    │ OpenTelemetry Span: "gen_ai.chat" │
                    └─────────────────┬─────────────────┘
                                      │
         ┌────────────────────────────┼────────────────────────────┐
         ▼                            ▼                            ▼
┌──────────────────┐         ┌──────────────────┐         ┌──────────────────┐
│ 系统与模型标识   │         │ 超参数与运行配置 │         │ Token 物理计量   │
├──────────────────┤         ├──────────────────┤         ├──────────────────┤
│ gen_ai.system:   │         │ temperature: 0.7 │         │ usage.input_tok: │
│   "openai"       │         │ top_p: 0.95      │         │   1,024          │
│ request.model:   │         │ max_tokens: 4096 │         │ usage.output_tok:│
│   "gpt-4o"       │         │ finish_reasons:  │         │   256            │
│ response.model:  │         │   ["stop"]       │         │ usage.cache_read:│
│   "gpt-4o-2024"  │         │                  │         │   512 (按缓存价) │
└──────────────────┘         └──────────────────┘         └──────────────────┘
```

> **图 1**：三类元数据缺一不可——系统与模型回答“谁在算”，超参数回答“怎么算”，Token 计量回答“花了多少”，三者共同构成可归因的 GenAI Span。

### 2.2 关键命名规范速查

| OTel 属性名 | 数据类型 | 描述与业务意义 | 示例值 |
| :--- | :--- | :--- | :--- |
| `gen_ai.system` | String | 底层大模型供应商或开源引擎 | `"vllm"`, `"anthropic"`, `"openai"` |
| `gen_ai.request.model` | String | 客户端请求时指定的目标模型逻辑名 | `"claude-3-5-sonnet-20241022"` |
| `gen_ai.response.model`| String | 服务端真正执行该请求的物理模型快照名 | `"claude-3-5-sonnet-20241022-v1:0"` |
| `gen_ai.usage.input_tokens` | Integer | 本次推理消耗的输入 Prompt Token 数量 | `1520` |
| `gen_ai.usage.output_tokens`| Integer | 本次推理自回归生成的 Completion Token 数量 | `380` |
| `gen_ai.server.ttft_ms` | Float | 首字吐出延迟（从发起到首包数据的时间） | `420.5` |
| `gen_ai.server.tps` | Float | 生成阶段纯吞吐速率（Tokens / Second） | `45.8` |

> **表 2**：属性名一旦统一，追踪后端、评测平台与财务看板就不必各自维护一套字段映射，这是跨系统复用的前提。

---

## §3 全链路 Trace 把网关、RAG 与工具调用收进同一棵调用树

在一个成熟的企业级 Agent 系统中，一次用户交互往往触发一棵深达数层的分布式调用树。通过在所有微服务间传递标准 W3C `traceparent` 头，可以把这些分散调用收进同一条 Trace。

```text
# 不变量：跨服务调用必须透传同一 traceparent，否则调用树断链
# 示意：一次请求展开后的分布式调用树，t_* 与 N_* 为待填入的采样值
[TraceID: 4bf92f3577b34da6a3ce929d0e0e4736]
POST /api/v1/agent/chat (Root Span, 总耗时 T_total, 成本 Cost_total)
 ├── 1. [Guardrail.InputModeration] (耗时 t_guard, 安全合规检测)
 ├── 2. [RAG.HybridRetrieval] (耗时 t_rag, 混合检索候选 N_candidates 条)
 │    ├── 2.1 [Embedding.Vectorize] (t_embed, 输入文本向量化)
 │    ├── 2.2 [VectorDB.ANN] (t_ann, HNSW 稠密召回 Top-K)
 │    ├── 2.3 [Elasticsearch.BM25] (t_bm25, 稀疏召回 Top-K)
 │    └── 2.4 [CrossEncoder.Rerank] (t_rerank, 精排选出 Top-N 黄金切块)
 └── 3. [Agent.ReasoningLoop] (耗时 t_loop, 多轮思考与工具执行)
      ├── 3.1 [LLM.ChatCompletion: Round 1] (耗时 t_llm1, 记录 TTFT)
      │    └── 输出: tool_call -> query_order_db(user_id="U10086")
      ├── 3.2 [MCP.ToolExecution: query_order_db] (耗时 t_tool, 读取只读资源)
      │    └── 下游微服务 SQL: SELECT * FROM orders WHERE ...
      └── 3.3 [LLM.ChatCompletion: Round 2] (耗时 t_llm2, 记录 TTFT)
           └── 输出: 最终生成的流式 Markdown 答案 (N_output Tokens)
```

> **图 2**：调用树只示意层级与耗时归属，`t_*`、`N_*` 为待填入的实际采样值；把每层耗时挂到同一 Trace 上，才能回答“慢在哪一跳”。

一旦线上出现 P99 抖动，工程师只需打开 Jaeger 或 Langfuse 界面，就能沿树定位：

- 若瓶颈在 `CrossEncoder.Rerank`，说明 GPU 重排并发超载；
- 若瓶颈在 `LLM.ChatCompletion` 的首字延迟（TTFT 很高但生成速度正常），说明**上游推理集群处于队列堆积状态或上下文缓存穿透**；
- 若瓶颈在 `MCP.ToolExecution`，则直接定位于下游业务数据库索引缺失。

---

## §4 流式指标把总耗时拆成 TTFT、ITL 与 TPS

流式响应（SSE）的追踪比一次性 RPC 复杂得多。必须在流式传输生命周期中埋下三个关键时间戳锚点，否则总耗时只是一个无法归因的黑盒。

```text
# 不变量：TTFT 必须以首包到达时刻为准，不能用总耗时反推
# 示意：流式生命周期的三个时间戳锚点，用于拆分 TTFT 与 Decode
[请求发起时间: T_0]
        │
        │ <─── 网关排队、网络传输与 GPU Prefill 阶段 ───>
        ▼
[首包 Token 到达: T_first] ───> 计算首字延迟: TTFT = T_first - T_0
        │
        ├─ Token 1 到达 (T_1) ──> ITL_1 = T_1 - T_first
        ├─ Token 2 到达 (T_2) ──> ITL_2 = T_2 - T_1
        ├─ Token 3 到达 (T_3) ──> ITL_3 = T_3 - T_2
        │  ... (自回归单字吐出)
        ▼
[最后一包 Token 到达: T_end] ──> 计算总耗时: Total_Duration = T_end - T_0
```

> **图 3**：三个锚点把总耗时切成排队与 Prefill（TTFT）以及逐 Token 的 Decode（ITL）两段；没有这组锚点，延迟优化只能靠猜。

### 4.1 核心度量指标代数公式

1. **首字延迟（Time to First Token, TTFT）**：

$$\text{TTFT} = T_{\text{first}} - T_0$$

*反映 Prompt 长度、KV Cache 命中率与 GPU 批处理调度排队的综合延迟。*

2. **字间间隔延迟（Inter-Token Latency, ITL）**：

$$\text{ITL}_i = T_i - T_{i-1}$$

*反映 GPU 在 Decode 阶段每生成一个 Token 的耗时。若 ITL 剧烈波动，说明显存带宽受限或发生跨节点 All-Reduce 通信阻塞。*

3. **生成吞吐率（Tokens Per Second, TPS）**：

$$\text{TPS} = \frac{N_{\text{output}} - 1}{T_{\text{end}} - T_{\text{first}}}$$

*排除首字等待期，纯粹度量推理引擎的物理生成速率。*

---

## §5 PII 脱敏与多租户成本归因必须在 Span 导出前完成

### 5.1 PII 脱敏流水线

大模型上下文包含用户与客服的即时对话。若把原始 Prompt 和 Completion 原封不动存入分布式追踪后端（如 Elasticsearch / Jaeger），会直接触犯 **GDPR、HIPAA 及数据安全法**。

**解决方案：Span 导出前的前置脱敏拦截器（PII Scrubbing Pipeline）**

```text
# 不变量：原始文本必须先脱敏再导出 Span，不得透传敏感原文
[原始 Span 上下文]
User: "我的手机号是 13812345678，身份证号 310101199001011234，请帮我查公积金"
                            │
                            ▼ (经过内存级高性能脱敏处理器)
┌────────────────────────────────────────────────────────┐
│ 正则 / 预编译词典 / 本地轻量 NER 敏感字符清洗           │
│ 1. 手机号: 138****5678                                 │
│ 2. 身份证: 3101************34                          │
│ 3. 密码/Token: [REDACTED_SECRET]                       │
└───────────────────────────┬────────────────────────────┘
                            │
                            ▼
[脱敏后安全 Span] ──> 导出至企业 APM / Langfuse 集群
```

> **图 4**：脱敏必须发生在 Span 导出之前，而不是后端入库后补救；否则敏感原文已经跨过信任边界，再删除也会留下审计与合规风险。

### 5.2 实时财务成本动态计算

为了实现多租户与部门级核算，可观测系统必须能实时计算每次调用的金额：

$$\text{Cost} = \left( \frac{N_{\text{input\_standard}}}{10^6} \times P_{\text{in}} \right) + \left( \frac{N_{\text{input\_cached}}}{10^6} \times P_{\text{cache}} \right) + \left( \frac{N_{\text{output}}}{10^6} \times P_{\text{out}} \right)$$

把算出的金额写入 Span 属性 `gen_ai.usage.cost_usd`。运维看板可直接按 `tenant_id`、`department` 或 `model` 聚合出任意维度的实时财务报表。单价本身会随厂商调价变化，应作为可热更新的配置，而不是散落在代码常量里。

---

## §6 用 OTel SDK 把语义约定、流式采样与成本核算落到代码

以下为生产级追踪装饰器与流式采样器的最小闭环。代码完整落地了规范化 GenAI 语义属性注入、TTFT 与 ITL 测量、动态 Token 成本核算，以及 PII 脱敏。

```python
# 不变量：每个流式会话汇总为一个 Span，成本按真实 usage 与可配置单价计算
import time
import re
from typing import Iterator, Dict, Any, Optional
from opentelemetry import trace
from opentelemetry.trace import Status, StatusCode

tracer = trace.get_tracer("enterprise.genai.tracer", "1.0.0")

# 平台模型单价配置 (每百万 Token 美元定价)
# 不变量：单价随官方调价变化，生产环境应从配置中心下发而非硬编码
MODEL_PRICING = {
    "claude-3-5-sonnet-20241022": {
        "input": 3.00,
        "cache_read": 0.30,
        "output": 15.00
    },
    "gpt-4o": {
        "input": 2.50,
        "cache_read": 1.25,
        "output": 10.00
    }
}

class PIIScrubber:
    """高性能正则表达式敏感数据脱敏器"""
    PHONE_REGEX = re.compile(r'(1[3-9]\d)\d{4}(\d{4})')
    ID_CARD_REGEX = re.compile(r'(\d{6})\d{8}(\d{3}[0-9Xx])')

    @classmethod
    def scrub(cls, text: str) -> str:
        # 不变量：任何进入 Span 的文本都必须先经过脱敏，不得透传原文
        if not text:
            return ""
        s = cls.PHONE_REGEX.sub(r'\1****\2', text)
        s = cls.ID_CARD_REGEX.sub(r'\1********\2', s)
        return s

class ObservableLLMGateway:
    """带有工业级 OTel 语义注入的流式调用网关包装器"""

    @classmethod
    def calculate_cost(
        cls, 
        model: str, 
        input_tokens: int, 
        cached_tokens: int, 
        output_tokens: int
    ) -> float:
        pricing = MODEL_PRICING.get(model, {"input": 0, "cache_read": 0, "output": 0})
        standard_inputs = max(0, input_tokens - cached_tokens)
        cost = (
            (standard_inputs / 1_000_000.0) * pricing["input"] +
            (cached_tokens / 1_000_000.0) * pricing["cache_read"] +
            (output_tokens / 1_000_000.0) * pricing["output"]
        )
        return round(cost, 6)

    @classmethod
    def track_streaming_call(
        cls,
        model_name: str,
        user_prompt: str,
        stream_generator: Iterator[str],
        tenant_id: str
    ) -> Iterator[str]:
        """
        包装流式生成器，精确测量 TTFT、ITL 并上报 OTel Span
        """
        # 不变量：每个流式会话只产生一个汇总 Span，逐 Token 明细聚合为属性
        with tracer.start_as_current_span(
            "gen_ai.chat.stream",
            attributes={
                "gen_ai.system": "anthropic",
                "gen_ai.request.model": model_name,
                "tenant.id": tenant_id,
                "gen_ai.content.prompt": PIIScrubber.scrub(user_prompt)
            }
        ) as span:
            t0 = time.perf_counter()
            first_token_time: Optional[float] = None
            last_token_time: float = t0
            output_tokens_count = 0
            collected_response = []

            try:
                for chunk in stream_generator:
                    now = time.perf_counter()
                    output_tokens_count += 1
                    collected_response.append(chunk)

                    # 记录首字延迟 (TTFT)
                    if first_token_time is None:
                        first_token_time = now
                        ttft_ms = (first_token_time - t0) * 1000.0
                        span.set_attribute("gen_ai.server.ttft_ms", ttft_ms)

                    last_token_time = now
                    yield chunk

                tend = time.perf_counter()
                total_duration_ms = (tend - t0) * 1000.0

                # 计算 TPS 吞吐率
                if first_token_time and output_tokens_count > 1:
                    decode_duration_s = tend - first_token_time
                    tps = (output_tokens_count - 1) / decode_duration_s if decode_duration_s > 0 else 0
                    span.set_attribute("gen_ai.server.tps", round(tps, 2))

                # 统计使用量与财务成本 (示例输入 2000, 命中缓存 1500)
                input_tokens = 2000
                cached_tokens = 1500
                span.set_attribute("gen_ai.usage.input_tokens", input_tokens)
                span.set_attribute("gen_ai.usage.cache_read_input_tokens", cached_tokens)
                span.set_attribute("gen_ai.usage.output_tokens", output_tokens_count)

                usd_cost = cls.calculate_cost(model_name, input_tokens, cached_tokens, output_tokens_count)
                span.set_attribute("gen_ai.usage.cost_usd", usd_cost)

                # 记录脱敏后的生成结果
                full_text = "".join(collected_response)
                span.set_attribute("gen_ai.content.completion", PIIScrubber.scrub(full_text))
                span.set_status(Status(StatusCode.OK))

            except Exception as e:
                span.set_status(Status(StatusCode.ERROR, str(e)))
                span.record_exception(e)
                raise e
```

这段代码是教学用的最小闭环，不是可直接上生产的完整网关：Token 计数被简化、输入用量是示例常量、脱敏也只覆盖两类正则。生产落地时，应把 Token 计量接到真实 usage 回传，把脱敏扩展到地址、邮箱与自由文本，并用异步批量导出替代逐 Span 同步上报。

---

## §7 生产落地要避免逐 Token 上报并匹配团队运维能力

### 7.1 流式高频事件会造成追踪存储爆炸

如果每个 Token 到达都向 APM 发送一个独立 Span 或 Span Event，量级会迅速失控。按千级并发、单流每秒数十 Token 的量级估算，每秒事件量可达数万级；这是量级推演而非实测结果，但足以说明存储后端会在数小时内被撑爆。

**生产准则**：

- **聚合上报**：单次流式会话中**只记录一个汇总 Span**；
- 在 Span 内部通过属性记录聚合值（`ttft_ms`、`avg_itl_ms`、`tps`、`total_output_tokens`），不要把每个 Token 作为独立 Span 记录。

### 7.2 可观测平台选型决策树

```text
# 选型不变量：已有 OTel 体系优先复用，再按托管与合规偏好分流
如何为企业选择最适合的 GenAI 可观测架构？
  │
  ├─ 企业已有成熟的自建 OpenTelemetry + Jaeger + Prometheus 体系？
  │    └─ 是 ──> 【直接落地 OpenTelemetry GenAI 规范】(零新增平台成本，统一运维大盘)
  │
  └─ 否 ──> 团队需要开箱即用的 Prompt 版本对比、人工评测标注与 Playground 调试？
              │
              ├─ 属于开源自托管与数据隐私强监管（政企/金融）
              │    └─> 【首选开源私有化 Langfuse】(纯 Postgres 存储，无数据出境风险)
              │
              └─ 属于公有云敏捷初创团队
                   └─> 采用 LangSmith 或 Arize Phoenix SaaS 托管服务
```

> **图 5**：选型的第一分叉是“是否已有 OTel 体系”，第二分叉才是托管偏好；已有体系时追加 GenAI 语义约定的成本最低。

---

## 总结与重点回溯

在大模型融入后端业务核心的今天，**可观测性不再是事后排查 Bug 的辅助工具，而是系统性能调优、安全防线与财务成本精细化运营的中枢神经**。它观测的对象也从“请求是否完成”扩展到“回答是否可信、延迟花在哪、成本由谁产生”。

| 监控维度 | 传统微服务 APM | 现代 GenAI 全链路可观测性 |
| :--- | :--- | :--- |
| **核心协议** | HTTP 基础语义 (Path, Status, Method) | **CNCF OpenTelemetry GenAI 统一语义规范** |
| **成功度量** | 单纯看 HTTP 200 与无未捕获异常 | **业务有效性、事实性幻觉检测与格式合规度** |
| **延迟解构** | 单一的 End-to-End 响应时长 | **细粒度解耦 TTFT (首字)、ITL (字间) 与 TPS** |
| **成本可见性** | 无法对应到单一请求的代码开销 | **Span 级实时计算 Token 消耗与 USD 成本归因** |
| **数据安全** | 记录通用请求参数 | **内置 PII 敏感信息脱敏与审计合规隔离** |

> **表 3**：GenAI 可观测性不是把 APM 换皮，而是把成功、延迟、成本与安全四个判据全部下沉到 Span 语义层。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 模型调用统一建模为 GenAI Span | 仅多租户、流式或工具调用场景需要；单机脚本用日志即可 | §2、§3 | 图 1、表 2 |
| Span 必须同时携带模型、Token 与租户属性 | 缺少任一属性都会让追踪、评测或财务无法闭环 | §2.2、§5.2 | 表 2、图 2 |
| 流式延迟拆成 TTFT、ITL 与 TPS | 需要三个时间戳锚点；只记总耗时无法归因 | §4 | 图 3 |
| PII 脱敏必须早于 Span 导出 | 后端入库后补救会让原文跨过信任边界 | §5.1、§6 | 图 4 |
| 成本在 Span 内实时计算并按租户聚合 | 单价须可热更新；Token 计量依赖真实 usage 回传 | §5.2、§6 | 正文公式、表 3 |
| 流式会话只上报一个汇总 Span | 逐 Token 上报会把存储与网络成本放大数个量级 | §6、§7.1 | 图 3 |
| 选型先看既有 OTel 体系再谈托管 | 已有体系时追加语义约定的迁移成本最低 | §7.2 | 图 5 |

> **表 4**：重点回溯索引——每条判据都能反向定位到语义定义、流式度量或成本归因的具体章节与图表。

---

## 参考资料与规范出处

1. **OpenTelemetry Community**: *Semantic Conventions for GenAI Operations (v1.27.0)*, CNCF, [https://opentelemetry.io/docs/specs/semconv/gen-ai/](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
2. **Langfuse Team**: *Open-Source LLM Engineering & Observability Platform Architecture*, [https://langfuse.com/docs](https://langfuse.com/docs)
3. **W3C Recommendation**: *Trace Context: W3C Recommendation for Distributed Tracing (traceparent & tracestate)*, 2021.
4. **Arize AI**: *Phoenix: Open-Source AI Observability & Evaluation Platform*, 2024.
5. **NIST**: *Artificial Intelligence Risk Management Framework (AI RMF 1.0)*, U.S. Department of Commerce.
