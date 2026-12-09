---
title: "大模型级联路由与 SLA 容灾原理解析"
description: "深度剖析生产级 AI 网关的多模型级联路由（Model Cascading & Routing）与 SLA 容灾架构：异构供应商错误语义断层、FrugalGPT 帕累托优化与 RouteLLM 胜率预测、LiteLLM 指数退避 Cooldown 与上下文溢出降级、流式中途断连（Mid-Stream Rupture）缝合续写，以及防级联雪崩四大守则。"
publishedAt: "2026-06-25"
updatedAt: "2026-12-07"
draft: false
featured: false
series: "面向后端工程师的 AI 架构与工程实战"
tags:
  - "AI Engineering"
  - "Model Routing"
  - "LLM Gateway"
  - "SLA"
  - "FinOps"
  - "Circuit Breaker"
---

# 大模型级联路由与 SLA 容灾原理解析

**TL;DR：** 把所有线上请求无差别发往旗舰大模型是典型的架构反模式：单次成本常见相差一个数量级以上，还要同时暴露在单一厂商限流与可用区故障之下。生产流量呈复杂度长尾，网关必须在质量、延迟与成本之间做约束优化，用前置分级、后置级联、显式冷却状态机与流式断点续写，构建不依赖主动探活的确定性容灾闭环。

## 前言

在初期架构中，网关往往只是把客户端请求透传给某家公有云模型 API。这种朴素设计会同时放大两个问题：简单任务被送进昂贵模型，账单被长尾请求拖高；单一供应商一旦限流或故障，整条 AI 业务随之塌方。

更麻烦的是，大模型服务没有传统微服务那样廉价的健康探针。一次真实推理既消耗 GPU 也算 Token，而只检查进程存活的 HTTP Ping 又看不见推理队列堵塞。容灾因此必须从外部探活转为内部状态机，在请求路径上做出确定性的路由与降级决策。

> **核心命题卡**
> - **核心问题**：AI 网关如何在不依赖主动探活的前提下，同时处理异构供应商错误语义、质量与成本约束、上下文溢出和流式中途断连？
> - **核心判断**：路由不是模型选型，而是带约束的在线决策；容灾的确定性来自显式状态机（冷却、窗口降级、端到端预算），而不是重试次数。
> - **适用边界**：适用于多供应商或多梯队模型的生产网关；单模型、单供应商且 SLA 由上游兜底的内嵌场景，不必引入完整级联复杂度。
> - **跳读索引**：错误语义与探活失效 → §1；约束优化与胜率预测 → §2；冷却状态机与溢出降级 → §3；流式断连续写 → §4；执行闭环 → §5；防雪崩守则 → §6；落地判据 → §7。

> **系列架构体系导航**：
> 本文属于《面向后端工程师的 AI 架构与工程实战》系列第十五篇。
> - 全局架构蓝图与体系定位：参见 [《第 00 篇：构建确定性企业级 AI 系统的全局工程蓝图》](/writing/ai-backend-00-architecture-blueprint)
> - 所属分层定位：**第 1 层：协议转换与流式接入层之智能路由网关**
> - 上游协同：配合 [《第 02 篇：流式网关与 SSE 背压》](/writing/ai-backend-02-streaming-gateway-sse-backpressure) 与 [《第 05 篇：Prompt Caching 与 FinOps 工程》](/writing/ai-backend-05-prompt-caching-finops-engineering)
> - 核心工程使命：以毫秒级前置开销完成意图与复杂度分级，构建多梯队级联回退与防雪崩闭环，兼顾高可用与 FinOps 成本治理。

---

## §1 为什么单一旗舰模型与主动探活必然是错误起点

网关若只做透传，本质是把路由、限流与容灾全部外包给上游。上游既不掌握你的质量下限，也不承担你的成本结构，于是网关必须自己回答三个问题：哪些请求值得旗舰模型、故障如何识别、降级如何收敛。

### 1.1 成本长尾要求按任务复杂度分层

顶级闭源模型与 7B/8B 级轻量模型的每百万 Token 公开定价，常见相差一个数量级以上。把“提取电话号码”或“格式化 JSON”这类任务发往旗舰模型，成本与首字延迟都会被无谓放大。

与此同时，任何单一公有云都难以独立兑现四个九的可用性目标：突发 TPM/RPM 限流、跨区域网络抖动或上游算力抢占，都可能把整站 AI 业务拖入不可用。

### 1.2 错误语义断层让统一熔断与主动探活同时失效

与传统微服务不同，大模型供应商之间存在明显的协议与错误语义鸿沟。

| 厂商 / 引擎 | 请求格式与参数差异 | 典型故障与限流形态 |
| :--- | :--- | :--- |
| **OpenAI** | `messages`、`stream` | `429` TPM/RPM 限流、`400 context_length_exceeded` |
| **Anthropic Claude** | `system` 独立字段、必填 `max_tokens` | `529 Overloaded`、`429` 速率降频 |
| **Google Gemini** | `contents` / `parts` 嵌套结构 | `ResourceExhausted` 配额耗尽 |
| **AWS Bedrock** | 平台签名封装与模型专属 Payload | IAM 权限拦截与多级配额限流 |
| **vLLM（私有集群）** | OpenAI 兼容层 | 显存 OOM、排队超时触发网关 `504` |

> **表 1**：同一条业务错误在不同供应商下会退化为不同状态码，统一按 HTTP 错误率熔断会把“请求太大”和“节点故障”混为一谈。

直接照搬传统微服务的滑动窗口熔断与主动健康检查，会遭遇三类失效：

1. **主动 `/health` 探活不可行**：每次真实推理探测都会占用 GPU 并产生 Token 计费，而只检查进程存活的 HTTP Ping 又无法反映推理队列是否堵死或显存是否 OOM。
2. **错误码与故障语义交织**：上游返回 `400` 不一定是客户端格式错误，很可能是多轮对话累加导致 `context_length_exceeded`；此时重试同规格节点必然继续报错，必须路由到更大窗口的备选模型。
3. **重试放大成本与延迟**：长上下文请求若在跑了十余秒后超时，无脑重试会成倍放大等待时间与算力扣费。

---

## §2 路由的本质是在质量、延迟与成本之间求解约束优化

模型路由的核心目标是在成本、延迟与回答质量之间寻找帕累托前沿。FrugalGPT（Chen et al., 2023）把这个问题形式化为带约束的期望成本最小化。

```text
# 不变量：路由策略只在质量下限与延迟上限内最小化期望成本
质量得分 (Accuracy / Quality)
  ^
  |                                        + [旗舰模型: 405B / 顶级闭源]
  |                                       /
  |                    + [中坚模型: 70B] /
  |                   /
  |  + [轻量模型: 8B]
  |
  +--------------------------------------------------------------------> 成本 ($/M Tokens)
```

> **图 1**：质量与成本并非线性替代，路由的价值来自在帕累托前沿上按 SLA 选择工作点，而不是把所有请求推到最高质量点。

设网关接入了 $K$ 个模型梯队 $\mathcal{M} = \{M_1, M_2, \dots, M_K\}$，调用成本满足 $C(M_1) < C(M_2) < \dots < C(M_K)$，路由策略 $\pi(x)$ 需在满足质量下限 $Q_{\min}$ 与延迟上限 $L_{\max}$ 的前提下最小化期望成本：

$$\min_\pi \mathbb{E}_{x \sim \mathcal{D}} [C(\pi(x))] \quad \text{s.t.} \quad \begin{cases} \mathbb{E}_{x \sim \mathcal{D}} [Q(\pi(x))] \ge Q_{\min} \\ \text{P99}(L(\pi(x))) \le L_{\max} \end{cases}$$

### 2.1 前置预测用一次决策换低延迟，后置级联用兜底换质量下限

| 路由范式 | 核心机制 | 优势与局限 |
| :--- | :--- | :--- |
| **1. 前置预测路由（Predictive）** | 轻量分类器（如嵌入向量、矩阵分解）在毫秒级内预估 Prompt 复杂度并直连目标梯队 | 零重试延迟，一次决策直达；但极端边界样本存在误判风险 |
| **2. 后置级联回退（Cascading）** | 先由轻量模型 $M_1$ 生成，再由打分器（Scorer）评估置信度，不达标则升级至 $M_2$ | 质量下限可控；但升级失败时会叠加两轮首字与生成延迟 |

> **表 2**：前置预测把成本压在分类器上，后置级联把成本压在重复生成上；混合路由的本质是按灰度地带分配这两种成本。

在生产网关中，通常采用**混合式路由（Hybrid Routing）**：前置分类器直接过滤两极分明的极简任务（直通轻量模型）与高难度任务（直通旗舰模型），仅对灰度地带启用后置级联。FrugalGPT 与 RouteLLM 的公开基准显示，合理的混合路由能在维持旗舰模型大部分性能水准的同时压缩调用账单。

### 2.2 RouteLLM 把路由化简为强弱模型胜率预测

UC Berkeley 与 LMSYS 提出的 **RouteLLM**（Ong et al., 2024）基于人类盲测对战数据，将路由建模为**强弱模型胜率预测（Win-Rate Prediction）**问题：预测给定输入 $x$ 时，强模型战胜弱模型的概率。

$$P(\text{Strong beats Weak} \mid x) = \sigma(f(x))$$

其中 $\sigma$ 为 Sigmoid 函数，$f(x)$ 为评分函数。当预测胜率超过预设阈值 $T$ 时路由至强模型，否则交由弱模型处理。RouteLLM 实现了四类延迟与精度各异的路由器谱系：

1. **Random Router**：随机基线。
2. **Matrix Factorization (MF) Router**：在隐空间对 Prompt 与模型能力做矩阵分解，参数极小，推理延迟极低。
3. **BERT / Embedding Router**：将 Prompt 编码为轻量嵌入向量后接分类头，兼顾毫秒级延迟与较高判别精度。
4. **Causal LLM Router**：使用小参数语言模型作为前置裁判，精度最高但额外算力开销更大。

---

## §3 容灾必须由显式冷却状态机驱动而非盲目重试

除了算法选路，生产网关还必须在节点发生限流或故障时完成确定性状态转移。以开源社区广泛使用的 **LiteLLM Router**（`litellm/router.py`）为例，核心容灾由冷却与窗口降级两项机制支撑。

### 3.1 指数退避把故障节点隔离到确定的时间窗

当某个 `deployment` 触发 `429` 限流或 `5xx` 宕机时，网关必须立即将其放入冷却期（Cooldown），避免后续请求继续撞墙：

- **指数退避冻结**：冷却时长按失败次数指数增长 $\min(\text{base\_cooldown} \times 2^{n-1},\; \text{max\_cooldown})$，防止故障节点在恢复前被重试流量打穿。
- **全员冷却兜底**：若同组所有节点均处于冷却期，调度器不会直接拒绝服务，而是选取 `cooldown_until` **最早到期（最快解冻）**的节点强制放行试探，保证业务仍有最后一条逃生通道。

### 3.2 上下文溢出需要独立的降级路径

在 Agent 长链路任务中，多轮工具调用结果可能使输入上下文突然突破主模型窗口上限，触发 `context_length_exceeded`。这类异常重试同规格备用节点毫无意义，必须配置声明式的 `context_window_fallbacks`。

```yaml
# 不变量：上下文溢出与常规 429/5xx 必须走不同降级路径
# 生产级声明式模型级联与上下文溢出降级配置
model_list:
  - model_name: cost-effective-agent
    litellm_params:
      model: openai/gpt-4o-mini
      api_key: os.environ/OPENAI_KEY
  - model_name: giant-context-agent
    litellm_params:
      model: deepseek/deepseek-chat
      api_key: os.environ/DEEPSEEK_KEY

router_settings:
  routing_strategy: latency-based-routing
  # 常规 429/5xx 故障转移列表
  fallbacks:
    - cost-effective-agent: ["giant-context-agent"]
  # 上下文溢出专用降级路径：直接路由至更大窗口的备选模型
  context_window_fallbacks:
    - cost-effective-agent: ["giant-context-agent"]
```

---

## §4 流式中途断裂的修复关键是让已渲染字节不可回滚

在 Server-Sent Events（SSE）流式交付场景下，最棘手的工程难题是：模型刚吐出前若干 Token 并已渲染到屏幕上，上游 Provider 突发连接重置或 `503` 宕机。

```text
# 不变量：已推送到客户端的字节不可撤回，续写只能从断点继续
时间线:
T0: 客户端请求到达网关
T1: 网关向 Provider A 建立 SSE 连接
T2: Provider A 返回 HTTP 200 并吐出: "根据您提供的数据，第一季度的"
T3: 网关将上述内容即时推送给前端（用户已在屏幕上看到）
T4: [故障发生] Provider A 突然断开连接
```

> **图 2**：流式故障的难点不在重试，而在客户端已经消费了部分输出；错误处理必须区分“未发送窗口”和“已渲染区间”。

若直接向前端报错，用户会看到已渲染的文字突然中断报错；若直接向备用节点重发整个 Prompt，前端又会出现内容重复拼接。

### 4.1 首字微缓冲用未发送窗口换取静默切换

许多网络断连与瞬时限流发生在建立连接并输出首屏 Token 的初期窗口内。网关可在内存中引入**首字微缓冲窗口**：

- 接收到上游前若干个 Token（如前 10 个 Token）时，暂存至 RingBuffer，暂不向客户端发出 SSE 响应头；
- 若在此窗口内上游崩溃，因客户端尚未收到任何字节，网关可完全透明地静默切换至备用模型重试；
- 一旦流式输出顺利度过初期窗口，网关立即 Flush 缓冲区并切换为低延迟透传模式。

### 4.2 断点缝合把已消费文本变成 Assistant 前缀

若流式已进入正文阶段且 Warm-up 窗口已关闭，则需通过 **Assistant Prefill 断点缝合**向备用模型续接生成：

```python
def construct_resumption_payload(original_prompt: str, streamed_partial_text: str) -> dict:
    """
    将已流式吐出的残缺文本缝合为 Assistant 历史前缀，
    引导备用模型从断点处无缝续写，避免重复输出开头。
    """
    # 不变量：客户端已消费的文本必须作为 assistant 前缀原样回传
    return {
        "messages": [
            {"role": "user", "content": original_prompt},
            # 将客户端已消费的内容作为 Assistant 预填充前缀
            {"role": "assistant", "content": streamed_partial_text}
        ],
        # 针对支持 Assistant Prefill 的上游接口，直接从断点后继续自回归生成
        "continue_generation": True
    }
```

终端用户在视觉上只会感知到一次短暂的停顿（Jitter），而不会看到报错弹窗或重复段落。

---

## §5 把分级、冷却、溢出降级与兜底收敛进一个执行闭环

以下代码把复杂度分级、**指数退避 Cooldown 状态机**、**上下文溢出专用降级**与**兜底放行**收敛成一个执行闭环。它刻意保留三条不变量：上下文超限不标记节点故障、任何降级都受候选集约束、所有候选耗尽才向调用方抛错。

```python
import logging
import time
from enum import Enum
from typing import List, Optional

logger = logging.getLogger(__name__)

# 不变量：上下文超限属于请求属性而非节点故障，绝不写入 Cooldown 状态
class ModelTier(Enum):
    TIER_1_LIGHT = "tier_1_light"        # 轻量模型梯队（低成本、低延迟）
    TIER_2_STANDARD = "tier_2_standard"  # 中坚模型梯队（通用均衡）
    TIER_3_FRONTIER = "tier_3_frontier"  # 旗舰模型梯队（复杂推理、超大窗口）

class ContextWindowExceededError(Exception):
    """上游返回上下文长度超限异常（不可通过重试同规格节点解决）"""
    pass

class UpstreamProvider:
    """封装上游模型实例的成本、窗口上限与指数退避 Cooldown 状态机"""
    def __init__(self, name: str, tier: ModelTier, cost_per_1k: float, max_context: int):
        self.name = name
        self.tier = tier
        self.cost_per_1k = cost_per_1k
        self.max_context = max_context
        self.failure_count = 0
        self.cooldown_until = 0.0
        self.base_cooldown = 5.0    # 初始冷却 5 秒
        self.max_cooldown = 300.0   # 最大冷却上限 5 分钟

    def record_success(self):
        # 成功响应后衰减失败计数并解除冷却
        self.failure_count = max(0, self.failure_count - 1)
        self.cooldown_until = 0.0

    def record_failure(self, reason: str):
        self.failure_count += 1
        # 计算指数退避冷却时长: min(base * 2^(n-1), max)
        backoff = min(self.base_cooldown * (2 ** (self.failure_count - 1)), self.max_cooldown)
        self.cooldown_until = time.time() + backoff
        logger.warning("节点 %s 触发熔断冷却 %.1fs，原因: %s", self.name, backoff, reason)

    def is_available(self, now: Optional[float] = None) -> bool:
        current = now if now is not None else time.time()
        return self.cooldown_until <= current

class IntelligentModelRouter:
    """支持复杂度分级、指数退避冷却与上下文溢出降级的智能路由控制器"""
    def __init__(self, providers: List[UpstreamProvider]):
        self.providers = providers

    def classify_complexity(self, prompt: str, requested_max_tokens: int) -> ModelTier:
        """前置启发式复杂度分级（生产环境可替换为 ONNX 嵌入分类器）"""
        length = len(prompt)
        # 特征 1：高阶推理与算法编码信号词
        deep_reasoning_signals = ["证明", "推导", "架构设计", "重构", "反编译", "LeetCode", "数学归纳"]
        is_deep_reasoning = any(sig in prompt for sig in deep_reasoning_signals)

        # 特征 2：短文本确定性格式转换请求
        is_trivial_transform = length < 200 and ("提取" in prompt or "格式化" in prompt or "翻译" in prompt)

        if is_trivial_transform and not is_deep_reasoning:
            return ModelTier.TIER_1_LIGHT
        if is_deep_reasoning or length > 4000 or requested_max_tokens > 2048:
            return ModelTier.TIER_3_FRONTIER
        return ModelTier.TIER_2_STANDARD

    def select_candidates(self, target_tier: ModelTier, min_context: int = 0) -> List[UpstreamProvider]:
        """按梯队与上下文要求筛选健康节点；全员冷却时选取最快解冻节点兜底"""
        now = time.time()
        eligible = [p for p in self.providers if p.max_context >= min_context]
        healthy = [p for p in eligible if p.tier == target_tier and p.is_available(now)]

        if healthy:
            return sorted(healthy, key=lambda p: p.cost_per_1k)

        # 若目标梯队无健康节点，优先按成本尝试更高梯队的健康实例保 SLA
        higher_healthy = [p for p in eligible if p.is_available(now)]
        if higher_healthy:
            return sorted(higher_healthy, key=lambda p: p.cost_per_1k)

        # 极端兜底：所有符合窗口的节点均在冷却期，选取最快解冻节点强制试探
        if eligible:
            return [min(eligible, key=lambda p: p.cooldown_until)]
        return []

    async def execute_with_resilience(self, prompt: str, requested_tokens: int = 512) -> str:
        """带上下文溢出升级与冷却状态转移的请求执行闭环"""
        tier = self.classify_complexity(prompt, requested_tokens)
        candidates = self.select_candidates(tier)

        last_error: Optional[Exception] = None
        for provider in candidates:
            try:
                result = await self._mock_call_upstream(provider, prompt)
                provider.record_success()
                return result
            except ContextWindowExceededError as e:
                # 上下文超限不是节点故障，不标记 Cooldown，直接切换更大窗口备选
                last_error = e
                larger_candidates = self.select_candidates(ModelTier.TIER_3_FRONTIER, min_context=provider.max_context + 1)
                for fallback in larger_candidates:
                    try:
                        res = await self._mock_call_upstream(fallback, prompt)
                        fallback.record_success()
                        return res
                    except Exception as inner_e:
                        fallback.record_failure(str(inner_e))
                        last_error = inner_e
                break
            except Exception as e:
                provider.record_failure(str(e))
                last_error = e

        raise RuntimeError(f"级联路由全部候选节点耗尽，最后异常: {last_error}")

    async def _mock_call_upstream(self, provider: UpstreamProvider, prompt: str) -> str:
        return f"Response from {provider.name} (prompt_len={len(prompt)})"
```

---

## §6 降级链本身会放大雪崩，必须用预算与令牌桶封顶

多模型降级能提升单次请求成功率，但若缺乏流量边界，降级本身会成为**分布式级联雪崩的放大器**：主集群因高峰排队超时，所有并发重试瞬间涌向备用供应商并打爆其限流配额，继而连续击穿第二、第三备选节点。

生产网关必须落实四条防雪崩守则：

1. **全局端到端超时预算（End-to-End Deadline Budget）**：请求入站时设定硬性截止时间（如 `Deadline = now + 15s`）。无论经历多少跳 Fallback，剩余时间若不足以完成一次推理（如剩余 $< 2\text{s}$），立即快速失败（Fail-Fast），停止无效降级。
2. **重试消耗令牌桶（Retry Token Bucket）**：网关本地维护重试配额限制，例如规定级联重试流量不得超过正常请求总量的一成；超出水位时主动拒绝降级，保全备用集群存活。
3. **严禁绕过 Cooldown 击穿故障集群**：一旦某个集群因限流或宕机进入指数退避冷却期，即使其他备用节点同时报错，也绝不允许降级逻辑强行穿透冷却状态去冲击故障集群。
4. **请求指纹防抖去重（Request Fingerprint Deduplication）**：针对 Agent 循环重试发出的重复指令，在网关层通过 Prompt 哈希做短窗口防抖合并，防止单任务在毫秒级内触发多重并发冲击。

---

## §7 上线前必须逐项核验的路由与容灾判据

| 维度 | 检查项 | 生产合格标准 | 常见反模式 |
| :--- | :--- | :--- | :--- |
| **路由时延** | 复杂度分类前置耗时 | 分类器耗时控制在毫秒级，首选本地规则或轻量嵌入模型 | 用旗舰大模型做前置分类器去路由小模型，调度开销反超执行耗时 |
| **SLA 防护** | 多 Provider 跨云热备 | 至少接入 2 家独立供应商并配置 `context_window_fallbacks` | 绑定单一厂商，或用 `GET /health` 空耗 GPU 探活 |
| **流式韧性** | 首字微缓冲与断点续写 | 首屏微缓冲保护，中途断连支持 Assistant Prefill 缝合续写 | 上游抖动直接向前端透传 500 报错，破坏已渲染内容 |
| **防雪崩** | 冷却退避与重试上限 | 指数退避 Cooldown + 端到端 Deadline + 重试令牌桶 | 故障时无上限重试，把主备所有供应商配额同时打爆 |
| **成本核算** | 请求级 FinOps 打点 | 每条链路记录 `route_tier`、`fallback_hops`、`estimated_cost` | 缺乏路由归因指标，无法评估成本优化与降级健康度 |

> **表 3**：五条判据把“能降级”推进到“降级可控”，其中任何一条缺失都会让前面的路由优化失去意义。

---

## 总结与重点回溯

回到前言的三问：哪些请求值得旗舰模型、故障如何识别、降级如何收敛。答案不是某个更聪明的模型，而是一条可审计的决策链：先按复杂度分级，再在质量与延迟约束内选路，用冷却状态机隔离故障，最后用端到端预算与重试令牌桶封顶。

路由优化与容灾不是两套系统。没有状态机的路由只是静态映射，没有预算约束的降级只是雪崩加速器。下表把正文判据压缩成可反查索引；每条结论都带有成立前提，离开边界就会反转。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 按任务复杂度分层路由 | 仅当流量确有长尾且质量可分层评估时成立；全量高难任务下收益消失 | §1、§2 | 表 1、图 1、表 2 |
| 前置预测优先于后置级联 | 分类器延迟需显著低于模型推理，且灰度样本可持续校准 | §2.1 | 表 2 |
| 冷却状态机隔离故障节点 | 需区分限流/5xx 与上下文溢出；全员冷却时保留最快解冻兜底 | §3.1、§5 | §3、执行闭环代码 |
| 上下文溢出走独立降级路径 | 仅对 `context_length_exceeded` 生效，不得标记节点冷却 | §3.2、§5 | §3.2、YAML 配置 |
| 首字微缓冲只覆盖未发送窗口 | 已发送字节不可撤回，超出窗口必须走断点缝合 | §4.1、§4.2 | 图 2、续写代码 |
| 端到端预算与重试令牌桶封顶 | 降级流量必须受限，否则备用集群会被同步打爆 | §6 | §6 四条守则 |
| 探活以真实请求与内部队列指标替代 | HTTP Ping 只证明进程存活，不证明推理可用 | §1.2 | 表 1 |

---

## 参考资料

1. **Chen, L., Zaharia, M., & Zou, J. (2023).** *FrugalGPT: How to Use Large Language Models More Cheaply and Efficiently.* NeurIPS 2023. [arXiv:2305.05176](https://arxiv.org/abs/2305.05176)
2. **Ong, I., et al. (2024).** *RouteLLM: Learning to Route to Large Language Models.* LMSYS Org & UC Berkeley. [arXiv:2406.18665](https://arxiv.org/abs/2406.18665)
3. **BerriAI Community.** *LiteLLM Router & Fallbacks Architecture.* [GitHub Repository](https://github.com/BerriAI/litellm)
4. **WHATWG.** *HTML Living Standard — Server-Sent Events (`EventSource`).* [WHATWG Spec](https://html.spec.whatwg.org/multipage/server-sent-events.html)
5. **Nygard, M. T. (2018).** *Release It!: Design and Deploy Production-Ready Software (Circuit Breaker Patterns).* Pragmatic Bookshelf.
6. **Microsoft Azure Architecture Center.** *Building High-Availability GenAI Gateways.* [Azure Architecture Center](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/azure-openai-gateway-multi-region)
