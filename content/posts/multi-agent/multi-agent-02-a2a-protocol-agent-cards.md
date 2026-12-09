---
title: "A2A（Agent-to-Agent）分布式通信协议的智能体能力卡声明与双向协商握手机制解析"
description: "深度拆解多智能体集群跨系统、跨厂商协同的物理通信基石——A2A（Agent-to-Agent）协议规范：为什么传统的 gRPC 与 RESTful API 承载不了自主智能体的对等协作？从 Agent Card（能力卡自省）、任务契约协商状态机、双向能力发现，到跨异构智能体运行时的高效序列化与版本不兼容熔断机制。"
publishedAt: "2026-09-25"
updatedAt: '2026-12-07'
tags: ["多智能体", "A2A协议", "Agent Card", "分布式系统", "协议设计", "微服务"]
draft: false
featured: true
series: "多智能体协同协议与 A2A 分布式编排"
category: "大模型与智能体系统"
---

**TL;DR：** gRPC 与 OpenAPI 的前提是调用方在编译期知道被调用方的函数签名，且被调用方会无条件执行。自治 Agent 不满足这两个前提：它可能上下文过载、缺少特定技能，或只能以降级方案承接任务。

A2A 协议把一次委托从静态过程调用改成目标协商：Agent Card 先在本地完成能力过滤，三阶段状态机再就执行范围、预算与截止时间达成租约。

本文拆解能力卡的数据边界、协商终态与失败路径，并给出一个不依赖特定 Agent 框架的最小协调器实现。

## 前言

微服务之间用 gRPC 或 OpenAPI 约定接口，调用方在编译期就知道参数与返回类型；被调用方是一段确定性代码，只要参数合法就会执行。当一个规划 Agent 跨团队委托代码生成任务时，对面可能是 Python LangGraph、Node.js 运行时或外部托管平台。

调用方无法从静态签名判断它当前是否过载、是否支持目标方言，也无法要求它在预算内给出降级方案；这正是 A2A 要补上的协议层。

> **核心命题卡**
> - **核心问题**：异构自治 Agent 之间如何在不共享运行时、不预知对方状态的前提下，完成能力发现、任务委托与预算约束？
> - **核心判断**：静态 RPC 契约只能表达“调用什么”，无法表达“能否承接、以什么代价承接”。A2A 把能力声明、协商与租约拆成三层：Agent Card 负责本地过滤，状态机负责还价，租约负责执行期约束。
> - **适用边界**：跨组织或跨框架的 Agent 委托需要 A2A；同一进程内、接口稳定的确定性工具调用继续使用普通函数或 RPC 即可。
> - **跳读索引**：静态 RPC 失效点 → §1；Agent Card 与零请求过滤 → §2；三阶段协商状态机 → §3；最小协调器 → §4；选型矩阵 → §5；接入清单 → §6。

---

## §1 静态 RPC 契约为何在自治智能体之间失效

传统 RPC 的隐含假设是：接口稳定、执行确定、拒绝只发生在参数校验阶段。A2A 面对的是会评估自身状态、可以还价的执行体。

```mermaid
flowchart LR
    subgraph TraditionalRPC["传统微服务 RPC (gRPC / REST)"]
        R1["调用方强绑定固定接口函数: func(args)"]
        R2["被调用方是确定性代码，无自主拒绝权"]
        R3["参数不对直接抛 400/500 异常崩溃"]
    end

    subgraph A2AProtocol["A2A 智能体对等协商协议 (Agent-to-Agent)"]
        A1["调用方提出意图与目标: {goal, constraints, budget}"]
        A2["被调用方根据自身状态评估是否承接 (可还价 Counter-Offer)"]
        A3["双向握手建立临时会话租约与动态契约 (Lease)"]
    end

    TraditionalRPC -.->|"由过程调用跃迁为目标协商"| A2AProtocol
```

> **图 1**：传统 RPC 把失败收敛到参数校验，A2A 把失败前移到承接决策；调用方不再假设对方必然执行，而是先确认对方是否愿意、以什么条件执行。

### 1.1 被调用方不是无状态函数，拒绝与降级必须进入协议

在传统微服务中，OrderService 调用 InventoryService 的 `DeductStock()`，只要参数符合 Protobuf 定义，被调用方就会执行。自治 Agent 不具备这种无条件性：

* 它可能已经处理了多轮对话，上下文接近溢出；
* 它可能具备通用 Python 编写能力，但不支持特定 GPU 算子库（如 Triton）；
* 它可能愿意承接，但只能提供降级结果或更长的交付窗口。

传统 RPC 无法在请求发起前感知这些细粒度的认知与状态约束，盲目发起长达数十秒的 LLM 推理只会导致超时、报错与 Token 浪费。

### 1.2 协商机制把“能否承接”变成显式状态

传统 RPC 不存在“讨价还价”机制。如果调用方请求“在 1 秒内生成完整的前端系统”，传统 API 只能返回超时错误。

A2A 允许被调用方返回 Counter-Offer（还价）：“我无法在 1 秒内完成全量系统，但可以在 500ms 内提供骨架路由结构，消耗 1500 Token，你是否接受？”

这里的 500ms 与 1500 Token 是服务方声明的承诺参数，不是实测基准；调用方接受后，它们才成为租约的一部分。

---

## §2 Agent Card：能力卡物理结构与零请求过滤

Agent Card 是智能体的结构化自省声明，作用类似数字身份证与能力简历，但它只应承载可验证、相对稳定的声明。

```mermaid
flowchart LR
    subgraph AgentCardStructure["Agent Card 核心数据拓扑"]
        Identity["1. 身份与公钥 (Identity & PKI)\nAgentID, Provider, Version, ECDSA 公钥"]
        Skills["2. 技能模式清单 (Declared Skills)\nSkill ID, Input/Output Schema, 语义标签"]
        Constraints["3. 运行约束与 SLA (SLO & Constraints)\nMax Context, 承诺 P99 延迟, Token 费率"]
        Trust["4. 信任域与权限 (Trust Domains)\n认证机构签名, 允许访问的数据等级"]
    end

    Caller["调用方 Agent"] -->|"本地读取缓存的能力卡"| AgentCardStructure
    AgentCardStructure -->|"零网络开销判定: 技能不支持，就地剪枝"| FastFail["本地短路 (Zero-Request Filter)"]
```

> **图 2**：Agent Card 把能力、约束与信任域前置到调用之前；只要本地缓存足够新，调用方就能在零网络 I/O 的情况下淘汰不匹配的候选节点。

### 2.1 能力卡只承载可验证的静态声明

在标准 A2A 实现中，能力卡遵循声明式规范。下面的最小不变量是：只声明可验证的静态能力，不写入运行时负载；预算与延迟是承诺上限，不是实测值。

```jsonc
// 不变量：能力卡只声明静态能力与成本上限，不写入运行时负载
{
  "agentId": "agent://company.internal/dba-specialist-v2",
  "name": "MySQL & TiDB Performance Optimizer",
  "version": "2.4.0",
  "publicKey": "04a1b2c3d4...",
  "capabilities": [
    {
      "skillId": "explain_slow_query",
      "description": "分析 MySQL 执行计划并给出联合索引优化建议",
      "supportedDialects": ["mysql-8.0", "tidb-v7"],
      "inputSchema": {
        "type": "object",
        "properties": {
          "sql": { "type": "string" },
          "executionPlanJson": { "type": "string" }
        },
        "required": ["sql", "executionPlanJson"]
      },
      // 不变量：SLA 字段是服务方承诺的上限，不是实测延迟或账单数据
      "sla": {
        "maxTimeoutMs": 8000,
        "averageLatencyMs": 1200,
        "estimatedCostToken": 800
      }
    }
  ],
  "trustBoundary": {
    "organization": "Infra-Core-Team",
    "clearanceLevel": "INTERNAL_CONFIDENTIAL"
  }
}
```

### 2.2 零请求过滤只淘汰静态不匹配，不能替代运行时评估

在包含上百个异构 Agent 的集群中，如果每次寻找协作方都向网络广播探测，内网会被发现风暴（Discovery Storm）淹没。

* **物理机制**：调用方在启动时从中心元数据节点（如 Consul / etcd）批量拉取 Agent Card，并缓存至本地只读内存；
* 当本地规划器产生一个意图（如“优化一段 Postgres 查询”）时，本地引擎先对缓存的 Agent Card 列表执行模式匹配（Schema Matching）；
* 若发现当前 DBA Agent 的 `supportedDialects` 仅支持 `mysql` 与 `tidb`，调用方直接在本地过滤掉该节点，不发出任何网络 I/O。

零请求过滤并不能证明对方当前可用，它只负责淘汰“静态能力不匹配”的候选；剩余候选仍需经过协商阶段的状态评估。

---

## §3 三阶段协商：从意向提议到执行租约

当确定候选 Agent 具备潜在能力后，A2A 进入协商握手状态机。它把一次委托拆成提议、还价、承诺与结算，每个阶段都有明确的超时与拒绝路径。

```mermaid
sequenceDiagram
    autonumber
    participant Requester as 请求方 Agent (Task Planner)
    participant Provider as 服务方 Agent (Worker)
    participant Gateway as A2A 协议网关 / 审计审计中心

    Note over Requester,Provider: 阶段一：意向提议 (Propose Phase)
    Requester->>Provider: A2A_PROPOSE {taskId, skillId, goal, maxBudgetTokens: 2000, maxLatencyMs: 3000}
    
    Note over Provider: 评估自身状态: 当前显存排队较长，无法在 3000ms 内完成深度分析
    
    Note over Requester,Provider: 阶段二：反向还价 (Counter-Offer Phase)
    Provider-->>Requester: A2A_COUNTER_OFFER {reason: "SLO_LATENCY_UNMET", proposedLatencyMs: 5000, degradedMode: "FAST_HEURISTIC_ONLY", costTokens: 600}
    
    Note over Requester: 请求方评估: 任务不紧急，接受还价与降级方案
    
    Note over Requester,Provider: 阶段三：契约锁定与执行 (Commit & Lease Phase)
    Requester->>Provider: A2A_COMMIT {agreementId, signedLeaseToken}
    Provider-->>Requester: A2A_ACK {sessionChannel, streamPort}
    
    Note over Requester,Provider: 阶段四：流式交付与凭证结算 (Execution & Settlement)
    Requester->>Provider: 实际输入 Payload 数据
    Provider-->>Requester: 流式输出分析结论与中间推理状态 (SSE / gRPC Stream)
    Provider->>Gateway: 上报完成凭据与 Token 对账签名
```

> **图 3**：协商的每个阶段都能被拒绝或超时截断；租约不是意向书，而是把执行范围、预算、截止时间与降级模式绑定在一起的短期契约。

### 3.1 四种终态必须显式收口，不能留下隐式挂起

1. **`COMMITTED`（达成共识）**：双方就执行范围、预算与超时上限完成数字签名，生成唯一的临时会话租约（Session Lease）；
2. **`REJECTED`（彻底拒绝）**：服务方因权限不足（Clearance Mismatch）或完全不支持该任务而明确拒绝，并附带标准错误码（RFC 9457）；
3. **`COUNTER_OFFERED`（协商中）**：服务方提出降级方案，等待请求方裁决；必须限制最大还价轮次，防止双方无限还价；
4. **`TIMED_OUT`（协商超时）**：若在协议约定的协商窗口内未收到响应，请求方自动切走，寻找下一个备选 Agent。

四种终态的共同不变量是：协商不能留下隐式挂起状态。任何未进入 `COMMITTED` 的提案，都必须由超时或拒绝显式收口。

---

## §4 生产级 TypeScript 实现：A2A 协商协调引擎

下面的最小协调器只实现服务方视角的承接决策：技能硬匹配、预算校验、负载校验与租约生成。网络传输与签名验证由协议层负责。

```typescript
// a2a_protocol_engine.ts
// 生产级 A2A 协商与通信协调器核心实现

// 不变量：能力卡只描述静态能力与成本上限，不写入运行时负载
export interface AgentCard {
  agentId: string;
  name: string;
  capabilities: Array<{
    skillId: string;
    maxTimeoutMs: number;
    estimatedCostToken: number;
  }>;
}

// 不变量：每个提案必须携带预算与截止时间，缺一不可进入协商
export interface TaskProposal {
  proposalId: string;
  requesterId: string;
  skillId: string;
  payload: Record<string, unknown>;
  maxBudgetTokens: number;
  deadlineMs: number;
}

// 不变量：协商终态只有承诺、还价、拒绝三种，不产生隐式挂起
export type NegotiationResult = 
  | { status: "COMMITTED"; agreementId: string; finalBudget: number }
  | { status: "COUNTER_OFFER"; proposedBudget: number; proposedDeadlineMs: number; reason: string }
  | { status: "REJECTED"; reason: string };

export class A2ANegotiator {
  private localCard: AgentCard;
  private currentContextLoad: number = 0; // 0.0 ~ 1.0 当前认知负载

  constructor(card: AgentCard) {
    this.localCard = card;
  }

  // 服务方：处理对端发来的协作提案
  public async handleProposal(proposal: TaskProposal): Promise<NegotiationResult> {
    // 1. 本地硬匹配：不支持声明的技能时直接拒绝，避免无意义推理
    const matchedSkill = this.localCard.capabilities.find((c) => c.skillId === proposal.skillId);
    if (!matchedSkill) {
      return {
        status: "REJECTED",
        reason: `本智能体不支持声明的技能: ${proposal.skillId}`
      };
    }

    // 2. 预算校验先于负载校验：预算不足时无需评估当前排队
    if (proposal.maxBudgetTokens < matchedSkill.estimatedCostToken) {
      return {
        status: "COUNTER_OFFER",
        proposedBudget: matchedSkill.estimatedCostToken,
        proposedDeadlineMs: matchedSkill.maxTimeoutMs,
        reason: `预算不足：该技能基线消耗为 ${matchedSkill.estimatedCostToken} tokens`
      };
    }

    // 3. 负载超阈值时只延长窗口，不修改已接受的预算
    if (this.currentContextLoad > 0.85) {
      return {
        status: "COUNTER_OFFER",
        proposedBudget: proposal.maxBudgetTokens,
        proposedDeadlineMs: proposal.deadlineMs * 2, // 申请延长时间
        reason: "当前排队并发任务较高，需延长交付时间窗口"
      };
    }

    // 4. 前三步全部通过后才签发租约；agreementId 是后续结算与审计的唯一关联键
    const agreementId = `lease_${crypto.randomUUID()}`;
    return {
      status: "COMMITTED",
      agreementId,
      finalBudget: proposal.maxBudgetTokens
    };
  }
}
```

这段实现刻意省略了租约 TTL、签名校验与幂等重放。生产环境必须在 `COMMITTED` 之后持久化 `agreementId`，并让服务端按 TTL 主动回收悬挂会话。

---

## §5 架构决策矩阵：A2A 协议与现有主流方案

| 评估维度 | 传统 REST / gRPC | 简单大模型 Function Calling | A2A 分布式智能体协议 |
| :--- | :--- | :--- | :--- |
| **交互主体关系** | 严格的主从控制（Client-Server） | 模型调用工具（Model-Tool） | 平等的自治对等体（Peer-to-Peer） |
| **语义协商能力** | 完全无协商（参数不对直接报错） | 伪协商（仅靠 Prompt 猜测） | 原生三阶段契约协商（支持还价与降级） |
| **能力自省机制** | 静态 API 文档（Swagger / Proto） | 仅在系统提示词声明文本 | 动态版本化 Agent Card（支持零请求过滤） |
| **成本与 SLA 约束** | 无法在协议层感知与核算 | 无法在调用前预测 Token 成本 | 将 Token 预算与 P99 延迟纳入契约 |
| **异构跨运行时互通** | 仅传输通用 JSON / 二进制 | 局限在单一 Agent 框架内部 | 跨系统（LangGraph / AutoGen / 外部云）互通 |

> **表 1**：A2A 的增量不在报文格式，而在把“是否承接、以什么代价承接”变成可审计的协议状态；普通 RPC 与 Function Calling 都缺少这一层。

---

## §6 接入 A2A 前的检查清单

A2A 协议不是简单的报文格式，而是把过去混乱的“提示词黑盒调用”规范为“能力可自省、请求可协商、预算可核算、责任可审计”的工程体系。

在多智能体系统接入 A2A 协议前，架构师必须逐项核对：

- [ ] 所有 Agent 是否均实现了规范的 Agent Card 导出端点（`/.well-known/agent-card.json`）？
- [ ] 调用方是否实现了本地能力卡缓存与零网络请求前置过滤（Zero-Request Filtering）？
- [ ] 协商状态机是否严格限制了最大还价轮次，杜绝两个智能体互相还价陷入死循环？
- [ ] 跨组织智能体调用时，是否在 Agent Card 中强制集成了 ECDSA 公钥签名与时间戳防重放校验？
- [ ] 协商成功后生成的 `AgreementLease` 是否绑定了明确的最大生命周期（TTL），防止客户端断网导致服务端资源悬挂？
- [ ] 服务方是否对 `agreementId` 做了幂等持久化，避免重试请求重复执行或重复计费？

---

## 总结与重点回溯

A2A 的实质不是又一套 JSON Schema，而是把智能体协作中原本隐含的三个判断显式化：对方是否具备能力、是否愿意在当前状态下承接、以什么预算和截止时间承接。

Agent Card 解决第一个判断，协商状态机解决后两个，租约把结论固定为可审计的执行约束。三者缺一，协议就会退化为带自然语言参数的 RPC。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 静态 RPC 无法表达自治 Agent 的承接决策 | 被调用方是确定性代码且必然执行时，普通 RPC 足够 | §1.1 | 图 1 |
| Agent Card 只承载可验证的静态声明 | 卡片缓存过期或运行时状态剧变时，必须重新协商 | §2.1、§2.2 | 图 2、JSON 载荷 |
| 零请求过滤只淘汰静态能力不匹配 | 它不判断当前负载与可用性，不能替代协商 | §2.2 | 图 2 |
| 协商必须限制还价轮次并显式收口 | 缺少轮次上限或超时，双方会陷入无限还价 | §3.1 | 图 3 |
| 租约必须绑定预算、截止时间与 TTL | 只签发 agreementId 而不持久化，会导致重放与资源悬挂 | §4 | 图 3、协调器代码 |
| A2A 适用于跨框架、跨组织的 Agent 委托 | 进程内稳定工具调用继续使用普通函数或 RPC | §5、§6 | 表 1 |

---

## 参考资料

1. **Linux Foundation / Open Agentic Alliance**: *Agent-to-Agent (A2A) Protocol Draft Specification (2025)*.
2. **Anthropic Model Context Protocol Working Group**: *Beyond Tools: Peer-to-Peer Agent Communication Patterns*.
3. **IETF RFC 9457**: *Problem Details for HTTP APIs (Structured Error Contracts)*.
4. **FIPA (Foundation for Intelligent Physical Agents)**: *FIPA ACL Message Structure Specification*.
