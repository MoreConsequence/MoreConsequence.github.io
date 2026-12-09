---
title: "Prompt Caching 与前缀感知路由原理解析"
description: "拆解长上下文场景下的 KV Cache 显存复用机理与字节级前缀匹配规则。涵盖 Anthropic、OpenAI 与 DeepSeek 的缓存计费差异、四大前缀击穿反模式、多轮对话双断点与易变上下文沉底策略，以及多节点推理集群的 xxhash64 前缀感知路由与热点排队卸载边界。"
publishedAt: "2026-06-15"
updatedAt: '2026-12-07'
tags: ["AI后端工程", "Prompt Caching", "前缀感知路由", "FinOps", "vLLM", "SGLang", "KV Cache"]
category: "AI后端工程"
series: "面向后端工程师的 AI 架构与工程实战"
draft: false
featured: true
---

# Prompt Caching 与前缀感知路由原理解析

**TL;DR：** 在多轮 Agent 对话、企业级 RAG 与代码库分析场景中，单次请求的上下文常达数万 Token，其中大部分是跨轮次或跨请求重复的系统规则、工具定义与领域文档。无状态调用会在每次请求时重新计算这些前缀的 Prefill 注意力矩阵，推高 Token 账单与首字延迟（TTFT）。

**Prompt Caching** 通过在 GPU 显存中复用前缀的 **KV Cache 张量**，把命中前缀的读取成本压到原价的数成，并跳过对应段落的 Prefill 计算。要稳定拿到这一收益，单机请求必须遵守自第 0 个 Token 起的字节级前缀一致与多轮双断点排布；多节点集群网关则必须引入**前缀感知路由（Prefix-Aware Routing）**与**热点排队卸载**，避免传统轮询调度打碎单卡 HBM 显存内的缓存局部性。

## 前言

Prompt Caching 的承诺很窄：只复用从第 0 个 Token 起逐字节一致的前缀。它不判断语义是否等价，也不替调用方整理上下文顺序；任何一处抖动都会让后续物理块全部作废。

后文先算清重复 Prefill 的账，再下沉到 KV Cache 的物理组织，最后把单机排布与集群路由拆成两组可分别验证的工程约束。

> [!NOTE] 架构定位
> 本文属于 **《面向后端工程师的 AI 架构与工程实战》** 系列核心篇目。
> - **所属层级**：**第三层：知识检索与存储加速层 (Knowledge & Acceleration Tier)**
> - **全局坐标**：通过请求前缀对齐与网关级显存亲和调度，降低长上下文推理的重复计算开销。全景架构蓝图详见专栏总纲：[《面向后端工程师的 AI 架构总纲：破除无头苍蝇困境的五层生产级心智模型》](/writing/ai-backend-00-architecture-blueprint)。

> **核心命题卡**
> - **核心问题**：长上下文推理中，如何让跨请求重复的静态前缀稳定命中 KV Cache，并在多节点集群里不因调度打碎显存局部性？
> - **核心判断**：Prompt Caching 承诺的是字节级前缀复用，而非语义等价复用；单机必须静态前置、动态下沉并设置双断点，集群必须用前缀指纹做亲和路由，并以排队代价决定是否溢流。
> - **适用边界**：适合系统规则、工具 Schema、知识文档等长静态前缀占比高的多轮或高频请求；短前缀、强随机输出与不可控前缀顺序的场景收益有限。
> - **跳读索引**：重复 Prefill 与计费 → §1；KV Cache 物理组织 → §2；四类反模式 → §3；请求编排与双断点 → §4；集群路由与卸载 → §5；可观测与决策 → §6；总结反查 → §末。

---

## §1 长上下文把静态前缀的重复 Prefill 放大为可计费的结构性浪费

### 1.1 无状态 Prefill 对相同前缀重复执行二次方注意力

在 Transformer 自回归推理的 Prefill 阶段，输入序列中的每个 Token 都需要通过线性投影生成键（Key）和值（Value）张量：

$$\mathbf{K} = \mathbf{X} \mathbf{W}_K, \quad \mathbf{V} = \mathbf{X} \mathbf{W}_V$$

在典型的 10 轮 Agent 交互中，静态的系统提示词、工具 Schema 与参考文档往往占据总输入的绝大部分。这些静态 Token 在每一轮产生的 $\mathbf{K}$、$\mathbf{V}$ 张量在数学上完全相同。

若后端采用无状态调用，GPU 在每一轮都必须对相同的 5 万 Token 重新执行一次 $O(N^2)$ 注意力矩阵计算，造成算力浪费与 TTFT 飙升。Prompt Caching 将已计算的前缀 KV 张量驻留在显存或主机内存池中，后续请求命中前缀后直接挂载复用，仅对新增后缀执行 Prefill。

![KV Cache 字节级对齐与 Prompt Caching 原理](../../../public/images/pi-kv-cache-byte-level-prompt-caching.svg)

> **图 1**：前缀缓存沿 Token 序列逐块比对链式哈希，只有自第 0 个 Token 起字节一致，后续物理块才能被零拷贝挂载。

### 1.2 厂商缓存在触发方式与计费梯度上并不统一

不同模型服务商在缓存触发方式、最小粒度与计费梯度上存在显著差异：

> [!IMPORTANT] 时效性与口径说明
> 以下价格与门槛参数为 **2025–2026 年初** 各厂商公开文档快照。云厂商会不定期调整单价与最小起存粒度，生产预算核算请以各平台实时定价页为准。

| 平台与模型 | 触发方式 | 最小缓存块粒度 | 基础输入 (未命中) | 缓存写入 (Write) | 缓存读取 (Read) | 读取折扣 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Anthropic Claude 3.5 / 3.7 Sonnet** | 显式 `cache_control` 断点 | 1,024 Tokens 起存 | \$3.00 / 1M | \$3.75 / 1M (1.25x) | **\$0.30 / 1M** | **省 90%** |
| **OpenAI GPT-4o** | 自动最长前缀匹配 | 1,024 Tokens 起存 | \$2.50 / 1M | 无额外写入费 | **\$1.25 / 1M** | **省 50%** |
| **DeepSeek-V3 / R1** | 自动最长前缀匹配 | **64 Tokens** 块计费 | \$0.14 / 1M | 无额外写入费 | **\$0.014 / 1M** | **省 90%** |

> **表 1**：三家厂商在缓存触发、最小块粒度与读写计费上的公开口径快照；单价随平台调整，预算须以实时定价页为准。

需要注意的是，Anthropic 采用 5 分钟滑动 TTL（每次命中自动续期）且首次写入收取 $1.25\times$ 溢价，因此单次请求或极低频调用并不划算，只有连续多轮或高频共享前缀才能摊薄写入成本。

---

## §2 缓存的实体是显存中的 KV 张量而非原始文本

Prompt Caching 缓存的不是原始文本，而是 Transformer 各注意力层的浮点张量状态。

### 2.1 KV Cache 体积由层数、头数与序列长度共同决定

对于层数为 $L$、KV 注意力头数为 $H$、单头维度为 $D$ 的模型，长度为 $T$ 个 Token 的上下文占用的 KV Cache 显存为：

$$\text{Memory}_{\text{KV}} = 2 \times L \times H \times D \times T \times \text{BytesPerElement}$$

以 70B 参数（采用 GQA，$L=80, H=8, D=128$）的半精度（FP16，每元素 2 字节）模型为例，50,000 个 Token 的 KV Cache 体积为：

$$\text{Memory}_{\text{KV}} \approx 2 \times 80 \times 8 \times 128 \times 50000 \times 2 \approx 16.384\text{ GB}$$

重新计算这 16.4 GB 张量需要数百 TFLOPs 的矩阵算力。因此，推理引擎的缓存管理核心是**如何在有限的 GPU HBM 中按前缀共享并安全驱逐这些物理块**。

### 2.2 块级哈希与基数树代表两种前缀共享组织

开源推理引擎主要采用两种物理组织结构：

1. **vLLM Chunked Prefix Caching**：基于 PagedAttention 将 KV Cache 切分为固定大小的物理块（默认 16 Tokens）。开启 `enable_prefix_caching=True` 后，引擎按链式哈希标识每个块：
   $$\text{Hash}_k = \text{Hash}(\text{Hash}_{k-1} + \text{Tokens}_{16k \dots 16k+15})$$
   只要前置链式哈希一致，新请求即可在页表中零拷贝挂载已有物理块。
2. **SGLang RadixAttention**：在内存中维护一棵全局**基数树（Radix Tree）**，树的边代表 Token 序列片段，节点持有对应的显存块指针。新请求到达时执行最长前缀匹配（Longest Prefix Match），复用公共祖先节点显存，仅计算增量分支，并在显存紧张时按 LRU 策略从叶子节点逐级驱逐。

![基数树 (Radix Tree) KV Cache 前缀共享与跨请求复用拓扑](../../../public/images/pi-radix-tree-kv-cache-sharing-topology.svg)

> **图 2**：基数树把共享前缀折叠为公共祖先，新请求只计算增量分支，显存紧张时从叶子向根驱逐。

---

## §3 前缀收益会被四类非确定性编排反模式击穿

无论是云厂商 API 还是自建的 vLLM / SGLang，前缀缓存都遵循**严格前缀匹配（Strict Prefix Match）**：必须从第 0 个 Token 起逐字节一致。只要中间出现 1 个空格或标点差异，该位置之后的所有缓存块都会失配重算。

### 3.1 头部注入精确时间戳会让后续全部缓存块失配

在系统提示词开头拼接精确到秒或毫秒的当前时间，是最常见的缓存杀手：

```python
# 错误示例：每次请求时间戳不同，导致从第 1 个块起前缀全部失效
system_prompt = f"""
You are a coding assistant.
Current Time: {datetime.now().isoformat()}
{large_knowledge_base_50k_tokens}
"""
```

由于每个请求的时间字符串都不同，后续数万 Token 的知识库文档在每次请求时都会触发全量冷计算。

### 3.2 会话标识前置会切断跨用户共享的静态规则前缀

将 `SessionID`、`TraceID`、`UserID` 或当前工作目录 `cwd` 放在 System Prompt 顶部，会导致不同用户、不同会话甚至切换目录后的请求无法共享底层静态规则缓存。

### 3.3 工具 Schema 的非确定性序列化会漂移前缀字节

在动态加载插件或构造 Function Calling 列表时，若直接对无序字典执行序列化，或未对工具数组排序，不同进程或请求间的 JSON 键序可能发生漂移：

```python
# 错误示例：未排序的工具列表与字典键序可能导致 Token 序列不一致
tools_payload = json.dumps(list(tools_registry.values()))
```

即使工具语义完全相同，只要字符串序列发生微小位移，前缀哈希就会断裂。

### 3.4 随机打乱 Few-Shot 顺序会把命中率归零

部分评测或提示词模板会在每次请求前对 Few-Shot 示例执行 `random.shuffle()` 以缓解位置偏置。这种操作会直接破坏前缀连续性，使缓存命中率归零。

---

## §4 稳定命中依赖静态前置、动态下沉与双断点排布

要同时兼容 Anthropic 显式断点与 OpenAI / DeepSeek / vLLM 的隐式自动前缀匹配，必须严格执行**“静态前置、动态下沉”**的四层编排规范。

### 4.1 四层编排把稳定前缀与易变上下文物理分离

```text
[第一层：全局静态基座] ──> 基础系统规则 + 字典序排序后的 Tools Schema
[第二层：项目/租户静态区] ──> 项目规范 (AGENTS.md) / 企业知识库 【断点 1: cache_control】
[第三层：追加式对话历史] ──> Append-only 历史消息，倒数第 2 条打 【断点 2: cache_control】
[第四层：易变上下文与当前输入] ──> currentTime / cwd / Git 分支严格沉底至最新 User 消息末尾
```

其中有两个关键工程细节：

1. **多轮对话双断点法则（2-Breakpoint Strategy）**：第 1 个 `ephemeral` 断点固定在静态 System + 项目规则末尾，保证跨会话复用；第 2 个断点放在稳定历史消息的倒数第 2 条（`messages[len - 2]`），随着对话推进不断向前滚动锁定增量历史，使多轮长对话的增量重算始终控制在最后一轮内。
2. **易变上下文沉底与时间量化桶（Time-Bucket）**：将 `currentTime`、`cwd`、剩余预算等易变信息严格追加到**最后一条 User 消息末尾**，彻底隔离出前缀区间。若业务必须将粗粒度时间放入 System 区域，则应按时间桶（如 30 分钟或 1 小时）向后取整对齐，使同一时间窗口内的请求共享相同前缀。

### 4.2 不可变组装器在工具块上正确放置第二个断点

以下 TypeScript 实现展示了如何在不污染调用方历史对象的前提下完成不可变组装，并正确处理包含工具调用块（Array Block）的消息结构：

```ts
// cache-assembler.ts
export interface ContentBlock {
  type: string;
  text?: string;
  cache_control?: { type: "ephemeral" };
  [key: string]: unknown;
}

export interface FormattedMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentBlock[];
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export class CacheOptimizedAssembler {
  /**
   * 组装兼容多轮对话双断点与动态上下文沉底的 Anthropic 请求体
   */
  public static assembleAnthropicPayload(params: {
    baseSystemPrompt: string;
    projectRules: string;
    tools: Array<{ name: string; description: string; parameters: unknown }>;
    history: FormattedMessage[];
    currentTurnInput: string;
    dynamicContext: { currentTime: string; cwd: string };
  }) {
    // 1. 按工具名称字典序排序，确保序列化后的前缀字节级稳定
    const sortedTools = [...params.tools].sort((a, b) =>
      a.name.localeCompare(b.name)
    );

    // 2. 构造静态 System 块，并在项目规则末尾放置第 1 个缓存断点
    const systemBlocks: ContentBlock[] = [
      { type: "text", text: params.baseSystemPrompt.trim() },
      {
        type: "text",
        text: `[PROJECT RULES]\n${params.projectRules.trim()}`,
        cache_control: { type: "ephemeral" },
      },
    ];

    // 3. 深拷贝历史消息外层结构，避免原地修改污染调用方的历史状态
    const messages: FormattedMessage[] = params.history.map((msg) => ({
      ...msg,
      content: Array.isArray(msg.content)
        ? msg.content.map((block) => ({ ...block }))
        : msg.content,
    }));

    // 4. 对话轮次足够长时，在倒数第 2 条历史消息上打第 2 个断点，锁定前置对话
    if (messages.length >= 4) {
      const targetIndex = messages.length - 2;
      const targetMsg = messages[targetIndex];

      if (typeof targetMsg.content === "string") {
        // 纯文本消息直接转换为带缓存标记的块数组
        targetMsg.content = [
          {
            type: "text",
            text: targetMsg.content,
            cache_control: { type: "ephemeral" },
          },
        ];
      } else if (
        Array.isArray(targetMsg.content) &&
        targetMsg.content.length > 0
      ) {
        // 工具调用或混合块消息：在最后一个内容块上附加断点，避免静默失效
        const lastBlock = targetMsg.content[targetMsg.content.length - 1];
        lastBlock.cache_control = { type: "ephemeral" };
      }
    }

    // 5. 将 currentTime、cwd 等易变上下文严格沉底至最新一条 User 消息末尾
    const latestUserContent = [
      params.currentTurnInput.trim(),
      "---",
      "[Dynamic Context]",
      `- System Time: ${params.dynamicContext.currentTime}`,
      `- Working Directory: ${params.dynamicContext.cwd}`,
    ].join("\n");

    messages.push({
      role: "user",
      content: latestUserContent,
    });

    return {
      system: systemBlocks,
      tools: sortedTools,
      messages,
    };
  }
}
```

### 4.3 确定性构建器用排序与时间桶消除前缀漂移

若需要在后端网关侧统一管控时间粒度与字典键序，可结合 `sort_keys=True` 与时间量化桶构建 System Blocks：

```python
import json
from datetime import datetime
from typing import Any, Dict, List


class DeterministicPromptBuilder:
    """确定性提示词构建器：负责工具排序、时间桶量化与缓存断点注入"""

    def __init__(self, time_bucket_minutes: int = 60):
        self.time_bucket_minutes = time_bucket_minutes

    def get_quantized_time(self) -> str:
        """将当前时间按指定分钟步长向下取整，保证同一时间桶内前缀一致"""
        now = datetime.now()
        minute_bucket = (now.minute // self.time_bucket_minutes) * self.time_bucket_minutes
        quantized = now.replace(minute=minute_bucket, second=0, microsecond=0)
        return quantized.strftime("%Y-%m-%d %H:%M:00")

    def format_tools_deterministically(self, tools: List[Dict[str, Any]]) -> str:
        """强制按工具名与 JSON 键序稳定序列化，消除字典乱序导致的缓存穿透"""
        sorted_tools = sorted(tools, key=lambda t: t.get("name", ""))
        return json.dumps(sorted_tools, sort_keys=True, ensure_ascii=False)

    def build_system_blocks(
        self,
        base_policy: str,
        tools: List[Dict[str, Any]],
        knowledge_corpus: str,
    ) -> List[Dict[str, Any]]:
        """构建静态前置、动态后置的分层 System Prompt 结构"""
        tools_str = self.format_tools_deterministically(tools)
        return [
            # 第一层：全局行为准则与安全边界
            {"type": "text", "text": base_policy.strip()},
            # 第二层：确定性排序后的工具 Schema
            {"type": "text", "text": f"### AVAILABLE TOOLS ###\n{tools_str}"},
            # 第三层：大体积静态知识库，在此末尾设置显式缓存检查点
            {
                "type": "text",
                "text": f"### KNOWLEDGE CORPUS ###\n{knowledge_corpus.strip()}",
                "cache_control": {"type": "ephemeral"},
            },
        ]
```

---

## §5 多节点集群必须用前缀感知路由守住缓存局部性

单机请求排布解决的是“单次会话前缀不断裂”的问题；而在自建多卡多机推理集群（vLLM / SGLang）中，还存在第二道障碍：**传统负载均衡器会打碎集群缓存局部性**。

### 5.1 轮询调度把同一会话打散到多节点，重复冷算全量前缀

无论是 vLLM 的块级缓存还是 SGLang 的 RadixAttention，**KV Cache 都只能驻留在单个物理节点的显存边界内**。跨节点传输数十 GB 的 KV 张量受限于网络带宽与序列化开销，在常规推理延迟预算内不可行。

如果网关使用 Round-Robin（轮询）或随机分发，一个 5 轮的 Agent 会话会被依次打到 Node 1、Node 2、Node 3、Node 4。每个节点都持有空白显存，导致所有节点都在重复执行全量 Prefill，集群整体缓存命中率趋近于零。

### 5.2 结构化锚点哈希以微秒级成本替代全量 BPE 分词

在网关层做前缀匹配时，直接运行完整 BPE Tokenizer 对 32k 文本分词需要耗费毫秒级的 CPU 开销，对网关主路径过重。

工业界（如 SGLang Router）采用的折中方案是**结构化锚点哈希（Structural Anchor Hashing）**：直接提取 `messages[0]`（System Prompt 与工具定义）以及首条 User 消息的前缀片段，使用 `xxhash64` 或 `MurmurHash3` 在微秒级生成集群路由指纹，无需在网关侧加载重型分词器。

### 5.3 热点倾斜需要按排队代价决定溢流

单纯的“前缀一致性哈希”会引发另一类生产故障：**极端热点倾斜**。当全公司数千并发同时使用同一个 8,000 Token 的客服 Agent 模板时，所有请求的锚点哈希完全一致，网关会将全部流量打向同一台 `GPU-Worker-01`，导致该节点排队延迟飙升，而其余节点全程空转。

因此，网关必须基于排队代价不等式执行**自适应卸载（Adaptive Offloading）**：

$$T_{\text{queue}} + T_{\text{prefill\_hit}} > T_{\text{prefill\_cold}}$$

其中 $T_{\text{queue}}$ 为目标热节点的预估排队时间，$T_{\text{prefill\_hit}}$ 为命中缓存后的增量计算时间，$T_{\text{prefill\_cold}}$ 为在空闲节点重新冷计算该前缀的耗时。当且仅当排队等待加上命中计算的耗时超过冷启动耗时时，网关将请求溢流（Spillover）到全集群最空闲节点；该空闲节点计算完成后也会在本地沉淀该前缀，自然形成多副本热前缀。

### 5.4 有界 LRU 路由在容量上限内维持前缀亲和

以下 Python 骨架演示了带**容量上限 LRU 淘汰**与**多命中节点最小负载选择**的路由逻辑，避免无界集合带来的内存泄漏与单节点死锁：

```python
import logging
import time
from collections import OrderedDict
from typing import Dict, List
import xxhash

logger = logging.getLogger(__name__)


class GPUNodeState:
    """单个推理节点的实时负载与有界前缀索引状态"""

    def __init__(self, node_id: str, address: str, max_cached_prefixes: int = 4096):
        self.node_id = node_id
        self.address = address
        self.running_requests = 0
        self.max_cached_prefixes = max_cached_prefixes
        # 使用 OrderedDict 维护有界 LRU 前缀集合，防止网关内存无限增长
        self.cached_prefixes: OrderedDict[str, float] = OrderedDict()

    def has_prefix(self, prefix_fp: str) -> bool:
        if prefix_fp in self.cached_prefixes:
            self.cached_prefixes.move_to_end(prefix_fp)
            return True
        return False

    def record_prefix(self, prefix_fp: str) -> None:
        self.cached_prefixes[prefix_fp] = time.time()
        self.cached_prefixes.move_to_end(prefix_fp)
        # 超出容量上限时淘汰最久未命中的前缀指纹
        if len(self.cached_prefixes) > self.max_cached_prefixes:
            self.cached_prefixes.popitem(last=False)


class PrefixAwareRouter:
    """结合有界前缀亲和与排队阈值的集群路由器"""

    def __init__(self, nodes: List[GPUNodeState], queue_threshold: int = 16):
        self.nodes: Dict[str, GPUNodeState] = {n.node_id: n for n in nodes}
        self.queue_threshold = queue_threshold

    def _compute_prefix_fingerprint(self, messages: List[Dict[str, str]]) -> str:
        """微秒级结构化锚点哈希，避免网关侧执行重型 BPE 分词"""
        if not messages:
            return ""
        parts: List[str] = []
        if messages[0].get("role") == "system":
            parts.append(str(messages[0].get("content", "")))
        for msg in messages:
            if msg.get("role") == "user":
                parts.append(str(msg.get("content", ""))[:500])
                break
        return xxhash.xxh64("".join(parts).encode("utf-8")).hexdigest()

    def select_node(self, messages: List[Dict[str, str]]) -> GPUNodeState:
        prefix_fp = self._compute_prefix_fingerprint(messages)

        # 1. 收集所有可能持有该前缀缓存的节点，并从中选出当前负载最低者
        hit_candidates = [
            node for node in self.nodes.values() if node.has_prefix(prefix_fp)
        ]
        if hit_candidates:
            best_hit = min(hit_candidates, key=lambda n: n.running_requests)
            # 2. 代价权衡：仅在排队深度未超过冷计算卸载阈值时复用缓存节点
            if best_hit.running_requests < self.queue_threshold:
                return best_hit
            logger.warning(
                "缓存命中节点 %s 排队过深 (%d 请求)，触发自适应卸载至空闲节点",
                best_hit.node_id,
                best_hit.running_requests,
            )

        # 3. 缓存未命中或热点拥塞：选择全集群当前最空闲节点并乐观登记前缀
        idle_node = min(self.nodes.values(), key=lambda n: n.running_requests)
        idle_node.record_prefix(prefix_fp)
        return idle_node
```

---

## §6 可观测指标与决策表把缓存治理收敛为可执行判据

在接入 Prompt Caching 后，网关必须在每次请求返回时采集并上报底层返回的缓存命中指标，才能验证前缀治理是否真实生效：

```python
# 提取 Anthropic Usage 指标用于 FinOps 监控告警
usage = response.usage
cache_creation = getattr(usage, "cache_creation_input_tokens", 0)
cache_read = getattr(usage, "cache_read_input_tokens", 0)
uncached_input = usage.input_tokens

# 若长上下文场景下 cache_read 长期为 0 且 cache_creation 持续飙高，说明前缀被动态字段击穿
```

在实际架构落地时，可按以下决策边界核对：

| 场景特征 | 工程动作 | 核心依据 |
| :--- | :--- | :--- |
| 静态前缀 $< 1,024$ Tokens（Claude / OpenAI） | 暂不引入显式断点 | 未达厂商最小缓存块门槛，无法触发读取折扣 |
| 静态前缀 $< 1,024$ Tokens 但调用 DeepSeek | 直接保持前缀稳定 | DeepSeek 按 64 Tokens 块计费，中小前缀即可受益 |
| System Prompt 含时间戳、TraceID 或随机示例 | 沉底至最新 User 消息末尾或改用时间桶 | 消除从第 0 个 Token 起的链式前缀失配 |
| 多轮 Agent 长历史对话 | 使用双断点（系统规则末尾 + `messages[len-2]`） | 锁定增量对话历史，避免每轮重算全量上下文 |
| 自建多节点 vLLM / SGLang 集群 | 部署有界 LRU 前缀路由 + 排队阈值卸载 | 兼顾单卡 HBM 缓存局部性与极端热点下的尾部延迟 |

> **表 2**：按静态前缀长度、动态字段位置与部署形态划分的工程动作与依据。

---

## 总结与重点回溯

Prompt Caching 把长上下文推理中重复出现的静态前缀，从每次重算的算力成本转成一次写入、多次挂载的显存复用。收益成立的前提很硬：前缀必须自第 0 个 Token 起字节一致，且承载前缀的节点不能被打散。

回到前言：缓存承诺的是前缀复用，不是语义等价。单机侧要把静态内容前置、动态字段沉底并设置双断点；集群侧要用前缀指纹维持亲和，并在热点排队超过冷算代价时允许溢流。两者缺一，命中率都会退回无状态水平。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| KV Cache 复用要求模型与分词器一致 | 模型或分词器切换后旧前缀张量不可复用 | §1、§2 | 图 1 |
| 严格前缀匹配从第 0 个 Token 起 | 任一中间差异都会使该位置之后的块全部失配 | §3 | 图 1 |
| 静态内容前置、易变字段沉底 | 时间戳、会话 ID 或随机示例放头部会击穿缓存 | §3、§4 | 表 1 |
| 双断点锁定稳定历史增量 | 断点须落在稳定消息末尾；历史过短时收益有限 | §4.1 | 表 1 |
| 多节点必须前缀感知路由 | 轮询调度把同一会话打散到多节点，重复冷算全量前缀 | §5.1、§5.4 | 图 2 |
| 热点倾斜按排队代价决定溢流 | 无条件卸载会牺牲缓存命中换取尾部延迟 | §5.3 | 图 2 |
| 以 usage 指标验证命中 | `cache_read` 长期为 0 说明前缀被动态字段击穿 | §6 | 表 2 |

---

## 参考资料与规范出处

1. **Anthropic Official Documentation**: *Prompt Caching with Claude*, [https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)
2. **OpenAI Official Documentation**: *Prompt Caching Guide*, [https://platform.openai.com/docs/guides/prompt-caching](https://platform.openai.com/docs/guides/prompt-caching)
3. **DeepSeek API Documentation**: *Context Caching Pricing & 64-Token Block Mechanics*, [https://api-docs.deepseek.com](https://api-docs.deepseek.com)
4. **Zheng, L., et al. (2023)**: *SGLang: Efficient Execution of Structured Language Model Programs*, arXiv:2312.07104.
5. **Kwon, W., et al. (2023)**: *Efficient Memory Management for Large Language Model Serving with PagedAttention*, ACM SOSP 2023.
6. **vLLM Project Documentation**: *Automatic Prefix Caching*, [https://docs.vllm.ai](https://docs.vllm.ai)
