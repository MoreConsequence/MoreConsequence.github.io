---
title: "DeepSeek Harness 架构解密（五）LLM 流式流控、思考链提取与上下文溢出压缩"
description: "深入剖析 DeepSeek Harness (dsh) 的模型交互与 Token 经济学治理：DeepSeek-R1 深度思考链流式分发、Prompt Section 动态装配、KV Cache 缓存友好度优化、Compaction 自动摘要与 Spill 大文件外置存储。"
publishedAt: "2026-08-24"
tags: ["DeepSeek", "Agent", "DeepSeek-R1", "Prompt工程", "性能优化"]
draft: false
featured: false
series: "DeepSeek DSH 架构全解"
---

**TL;DR：** 强推理模型的流式响应把思考链、正文与工具调用拆成三条语义不同的通道，长程任务又持续把上下文推向窗口边缘。DeepSeek Harness（`dsh`）在传输层做多通道分流，在提示词层按缓存稳定性排列静态前缀，在运行时用 **Compaction（智能摘要压缩）** 与 **Spill（大输出外置落盘）** 控制 Token 规模，从而同时约束首字延迟（TTFT）与单次任务成本。

## 前言

以 DeepSeek-R1 为代表的前沿强推理模型，让自主 Agent 框架在传输与上下文管理上同时承压。思考链、正文与工具调用必须解耦渲染；而百轮以上的代码重构任务会把上下文推到窗口边界，Token 计费随之快速上涨。

两者看似分属渲染层与调度层，根因却是同一个：模型输出是持续增长的物理字节流，而缓存、窗口与计费都按前缀和总量结算。`dsh` 因此把问题拆成三个可独立验证的约束，分别落在传输层、提示词层与运行时。

> **核心命题卡**
> - **核心问题**：如何在同一条流式响应里分离思考链、正文与工具调用，并在长程任务中把上下文规模约束在窗口与预算之内？
> - **核心判断**：流式协议按语义分通道、提示词按缓存稳定性排序前缀、运行时用 Compaction 摘要与 Spill 外置两道闸门控制总量，三者共同构成 Token 经济学的最小闭环。
> - **适用边界**：成立前提是模型服务端支持前缀缓存（如 DeepSeek 官方 API）；不适用于无缓存语义的自建推理端点或禁止外置工具输出的隔离环境。
> - **跳读索引**：多通道分流 → §1；前缀缓存对齐 → §2；Compaction 与 Spill → §3；计量与成本 → §4；要点回溯 → 文末。

![DeepSeek Harness (DSH) LLM 流式流控、思考链提取与上下文溢出压缩机制](../../../public/images/dsh-llm-streaming-reasoning-compaction.svg)

> **图 1**：`dsh` 在传输层、提示词层与运行时分别约束流式通道、缓存前缀与上下文总量，三条约束共享同一份 Token 账本。

## §1 流式响应必须按语义分通道，字符串猜测切分迟早出错

DeepSeek-R1 与 DeepSeek-V3 等模型在流式输出时，数据载荷通常包含两种截然不同的信息流：
1. **`<think>` 内部推导流**：模型自言自语的假设演算、逻辑回溯与自我纠错过程；
2. **正式答复与工具调用提案**：面向最终用户展示的结论或发起的系统工具操作。

`dsh` 在 `packages/llm/llm` 中设计了统一的流式事件多路复用协议：

```mermaid
flowchart LR
    %% 不变量：同一 SSE 响应只由一个适配器分流，任一通道的消费不得阻塞其他通道
    DeepSeekSSE["DeepSeek-R1 流式 SSE 响应"] --> Adapter["dsh-llm 协议适配器"]
    
    subgraph MultiChannel["多通道 StreamChunk 解耦流"]
        TDelta["thinking_delta (思考链分块)"]
        FDelta["text_delta (正文 Markdown 分块)"]
        ToolDelta["tool_call_delta (工具调用参数分块)"]
    end
    
    Adapter --> TDelta
    Adapter --> FDelta
    Adapter --> ToolDelta
    
    TDelta -->|"实时广播 assistant/chunk"| WebUIThinking["前端可折叠【思考链】面板"]
    FDelta -->|"实时广播 assistant/chunk"| WebUIMarkdown["前端正文打字机渲染"]
    ToolDelta -->|"流式 JSON 参数累加器"| ToolExecutor["工具执行准备流水线"]
```

> **图 2**：三类 `StreamChunk` 由同一适配器分流，前端面板与工具执行器各自消费，彼此不共享渲染状态。

### 1.1 核心流式分块协议定义

```ts
// packages/llm/llm/src/types.ts
export type StreamChunk =
  | {
      type: 'thinking';
      delta: string;
      rawThoughtIndex?: number;
    }
  | {
      type: 'text';
      delta: string;
    }
  | {
      type: 'tool_call';
      callId: string;
      toolName?: string;
      argumentsDelta: string;
    };

// 不变量：三类 chunk 共享同一有序异步流，消费端只能按到达顺序追加，不得重排或丢弃。
export interface AssistantMessageEventStream {
  [Symbol.asyncIterator](): AsyncIterator<StreamChunk>;
  readonly usagePromise: Promise<TokenUsage>;
  abort(reason?: string): void;
}
```

通过在传输层将 `thinking` 与 `text` 分流，Web 客户端能够实现平滑的折叠动画，用户可以实时观察模型的推导过程，而在复制正文时完全不受内部思维标记的干扰。

![DSH 大模型流式背压与平滑渲染管道：SSE Chunk 解析 -> 环形缓冲区 -> UI 帧率同步](../../../public/images/dsh-llm-streaming-token-backpressure-pipeline.svg)

> **图 3**：通道拆分只解决语义归属，背压还需在解码与绘制之间加一层缓冲，否则突发 chunk 会直接放大为 UI 重排。

## §2 动态字段一旦进入前缀，KV Cache 命中率会整体归零

在当今的大模型 API（尤其是 DeepSeek 官方 API）中，**Prompt Caching（前缀缓存）** 已经成为降低延迟与成本的关键手段。若两个请求的前 $N$ 个 Token 保持完全一致，命中缓存部分的输入 Token 价格可直接下降 **90%**，且首字生成时间（TTFT）大幅缩短。

许多开发者常犯的致命错误，是在 System Prompt 头部插入动态时间戳或随机上下文：

```text
# 不变量：请求前缀中的任何动态字段，都会让其后的所有 Token 失去缓存命中。
❌ 彻底破坏 KV Cache 的错误做法：
[System Prompt 头部]
Current Time: 2026-08-24 08:35:12 (每秒都在变化，导致前缀哈希全盘失效！)
Your role is a software architect...
```

### 2.1 `dsh` 的 Prompt 分段装配器 (`packages/core/system-prompt`)

`dsh` 将整个提示词拆分为具有严格缓存优先级的多段结构（`PromptAssembly`）：

```text
# 不变量：段的拼接顺序就是缓存前缀顺序，动态段只能出现在最末。
 ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
 ┃ 1. 静态系统核心指令 (Static System Instructions) - 100% 稳定缓存            ┃
 ┃    - Agent 核心角色定位、安全准则、输出规范、代码风格约定                    ┃
 ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
 ┃ 2. 工具声明清单 (Tool JSON Schemas) - 稳定缓存                              ┃
 ┃    - 静态注册的全部工具名称、描述与 TypeBox 生成的标准 JSON Schema           ┃
 ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
 ┃ 3. 技能描述扩展 (Skill Definitions) - 低频变动缓存                          ┃
 ┃    - 用户工作区中安装的自定义 Skills 提示词块                                ┃
 ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
 ┃ 4. 动态工作区切片 (Dynamic Environment Context) - 局部刷新 (严格沉底)        ┃
 ┃    - 当前活动文件路径、Git 暂存区差异、当前时间戳 (放在最底部)               ┃
 ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
```

```ts
// packages/core/system-prompt/src/index.ts
export function renderPrompt(assembly: PromptAssembly): string {
  // 不变量：拼接顺序固定为静态 → 工具 → 技能 → 动态，动态段永不前置。
  return [
    assembly.staticInstructions,
    assembly.toolSchemasPrompt,
    assembly.skillPrompts,
    assembly.dynamicEnvironmentContext, // 高频变动的动态环境信息严格置于末尾！
  ].filter(Boolean).join('\n\n---\n\n');
}
```

通过这一分层，`dsh` 保证了 85% 以上的系统提示词能够永久稳定命中服务端的 KV Cache。

## §3 长程任务需要摘要压缩与大输出外置两道闸门，缺一都会撞上窗口

当 Agent 连续执行复杂任务（如在一个包含 50 个文件的项目中进行全量重构）时，历史事件流会迅速膨胀至 10 万+ Token。`dsh` 通过 **Compaction（智能压缩）** 与 **Spill（大输出外置）** 双引擎解决该问题。

### 3.1 引擎一 Compaction 智能摘要压缩（`packages/compaction`）

`dsh` 支持自动与手动两级压缩策略：

```mermaid
flowchart LR
    %% 不变量：压缩只追加 summary 锚点，不删除任何历史事件
    Log["海量历史事件流 (100+ 轮交互，消耗 100K Tokens)"] --> Watermark{"当前 Token 是否达到窗口 80% 水位线?"}
    
    Watermark -->|"是"| Pruner["1. compaction-tool-result-pruner<br/>(剪枝历史中已被后续成功步骤覆盖的早期巨量报错)"]
    
    Pruner --> Summarizer["2. compaction-basic<br/>(启动后台轻量模型，提炼结构化事实)"]
    
    subgraph StructuredSummary["提炼关键事实清单"]
        Summarizer --> F1["已确认的用户核心需求与约束"]
        Summarizer --> F2["已完成的文件修改列表与测试状态"]
        Summarizer --> F3["尚未解决的当前阻碍与待办事项 (TODOs)"]
    end
    
    StructuredSummary --> Anchor["3. 写入 compaction/summary 截断锚点事件"]
    Anchor --> NewContext["全新投影上下文 (Token 瞬间释放 80%)"]
```

> **图 4**：压缩并不删除历史，而是把已完成事实折叠成锚点事件，后续投影从锚点重新起算。

在 Session Log 中写入 `compaction/summary` 锚点后，后续的 `deriveMessages` 函数直接从该锚点开始向后投影，历史详细事件被安全归档，大模型上下文恢复到清爽轻量状态。

### 3.2 引擎二 Spill 大输出透明外置（`packages/spill`）

如果某个工具输出了一条 10MB 的压测日志或包含了 5 万行编译输出，直接塞入 Context 会瞬间导致大模型报错 `context_length_exceeded`。

`packages/spill` 实现了透明外置机制：

```mermaid
sequenceDiagram
    %% 不变量：超过阈值的输出必须先落盘再回填 URI，上下文不得直接持有完整内容
    participant Tool as 工具执行端
    participant Spill as dsh-spill 引擎
    participant Disk as 本地临时磁盘
    participant LLM as 大模型 Context

    Tool->>Spill: 产出 5MB 工具执行结果
    Note over Spill: 检测到输出大小 > 16KB 阈值！
    Spill->>Disk: 将完整 5MB 数据写入磁盘，计算 SHA-256
    Disk-->>Spill: 返回唯一 URI: spilt://hash-99882233
    Spill-->>LLM: 回填切片预览摘要:<br/>前 50 行日志...<br/>[... 4,800 行被截断 ...]<br/>后 20 行日志...<br/>👉 完整输出已外置: spilt://hash-99882233
    Note over LLM: 模型如需分析详情，可发起 read_spill_chunk(uri, offset, limit)
```

> **图 5**：超过阈值的大输出落盘为 URI，上下文只保留切片预览，模型按需回读完整内容。

## §4 缓存折扣不是常数，成本必须按未命中输入与输出重算

在企业级部署中，每一次大模型调用的成本必须清晰透明。`packages/telemetry` 模块在每次 Step 完成时，精准汇总物理 Usage：

```ts
// 不变量：cachedPromptTokens 是 promptTokens 的子集，成本只对未命中部分完整计价。
export interface TokenUsageReport {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number; // 命中 KV Cache 的 Token 数量
  estimatedCostUsd: number;    // 基于模型阶梯单价自动计算的实时美元花费
}
```

## §5 协议、前缀与闸门是长程 Agent 进入生产的三个前置条件

1. **协议层应当向强推理模型看齐**：流式协议必须原生支持思考链分流，否则渲染层只能靠字符串猜测切分，错误率会随模型输出风格漂移；
2. **前缀对齐是零成本的结构性收益**：把动态变量严格沉底、最大化静态前缀，不增加任何调用次数就能降低首字延迟与输入费用；
3. **长程任务必须有防洪闸门**：没有 Compaction 与 Spill 防护的 Agent 无法稳定运行超过 50 轮；两道闸门是长程智能体进入生产的必要条件。

## 总结与重点回溯

三个约束分别回答不同问题：传输层决定一次响应如何被消费，提示词层决定同一份前缀能否被复用，运行时决定历史是否还值得留在窗口里。任何一层缺失，另外两层的收益都会被抵消。

`dsh` 的选择并不依赖更强的模型，而是把 Token 当作有前缀、有生命周期、有单价的第一类资源来管理。这也是长程 Agent 从演示走向生产时最容易被忽略的一层工程。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 思考链、正文与工具调用必须分通道传输 | 模型输出带显式 reasoning 字段；纯文本模型退化为单通道 | §1 | 图 2 |
| 静态前缀决定缓存命中率 | 服务端支持前缀缓存；前缀中混入动态字段即失效 | §2 | 图 1 |
| 压缩以锚点事件折叠历史 | 摘要模型能稳定提炼事实；事实被误删不可恢复 | §3.1 | 图 4 |
| 大输出外置后按需回读 | 工具输出可落盘且模型能发起二次读取 | §3.2 | 图 5 |
| 成本按未命中输入与输出计价 | Usage 字段完整；缓存折扣随服务商策略变化 | §4 | — |

> **表 1**：五条判据各自的成立前提与失效边界，任何一条被打破都会把成本或延迟推回未优化水平。

## 参考资料与延伸阅读

1. [DeepSeek 官方 Prompt Caching (KV Cache) 最佳实践](https://api-docs.deepseek.com/guides/kv_cache)
2. [DeepSeek-R1 论文: Incentivizing Reasoning Capability in LLMs](https://arxiv.org/abs/2501.12948)
3. [DeepSeek Harness Compaction 与 Spill 子系统实现源码](https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/compaction)
