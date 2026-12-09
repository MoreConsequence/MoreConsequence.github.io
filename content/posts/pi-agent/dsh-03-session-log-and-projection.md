---
title: "DeepSeek Harness 架构解密（三）Append-Only Session Log 与「模型所见必留痕」铁律"
description: "深入剖析 DeepSeek Harness (dsh) 的会话持久化与状态管理架构：基于不可变事件日志（SessionEvent）的单一事实源设计、deriveMessages 上下文投影算法、会话分叉 (Fork) 与时间旅行机制。"
publishedAt: "2026-08-24"
tags: ["DeepSeek", "Agent", "Event Sourcing", "存储架构", "系统设计"]
draft: false
featured: false
series: "DeepSeek DSH 架构全解"
---

**TL;DR：** Agent 跑几天后出现「状态与界面不同步」「刷新页面历史丢失」「没法精确复现某个 Bug」，根因通常不是某个具体缺陷，而是把易变的对象状态快照（Stateful Snapshot）当成了事实源。

DeepSeek Harness（`dsh`）把 Append-Only（仅追加）Session Log 作为单一事实源（Single Source of Truth），并立下一条可断言的铁律：模型所见必留痕（Model-visible means logged）。

内存状态、UI 展示、模型上下文装配、会话分叉（Fork）与故障回放，全部由不可变事件流经纯函数 `deriveMessages()` 投影得出，各读端不再维护自己的可变副本。

## 前言

传统 Agent 存储把 `messages: Message[]` 数组整体塞进数据库，修改单条消息、插入工具结果或压缩上下文时直接原地 `UPDATE`。这条路径在单进程、单写者、短会话下工作正常，一旦进入并发写入与长会话就开始失真。

下文先拆解快照存储的失效边界，再给出「模型所见必留痕」对应的写入不变量与事件契约，然后逐段看 `deriveMessages` 投影、分叉切片与回放。

> **核心命题卡**
> - **核心问题**：Agent 会话在并发写入、上下文压缩与会话分叉之后，如何保证模型当时看到的输入仍能被完整重建？
> - **核心判断**：把只追加的事件日志作为唯一事实源，其余视图（模型上下文、前端渲染、审计账单）一律由纯函数投影生成，可复现性才会成为结构性质而不是测试运气。
> - **适用边界**：适用于长会话、多端并发与需要回放的 Agent 运行时；不覆盖事件日志的跨机复制、加密与保留期策略。
> - **跳读索引**：快照的失效边界 → §1；写入不变量与事件契约 → §2；投影引擎 → §3；分叉与时间旅行 → §4；判据总表 → 总结。

---

![DeepSeek Harness (DSH) 核心铁律：Append-Only Session Log 与「模型所见必留痕」投影](../../../public/images/dsh-append-only-session-log-projection.svg)

> **图 1**：一条不可变事件流同时供模型上下文、前端打字机与分叉切片消费，三者共享同一事实源而不各自持有状态。

## §1 快照存储先在三类边界上失效

快照的问题不在实现细节，而在于「一份可变副本同时服务多个写者与读者」这个结构本身。工程上最先暴露的是下面三类边界。

```mermaid
flowchart LR
    %% 不变量：写入侧只追加事件，所有读端都从同一序列投影，不持有独立状态
    subgraph Traditional["传统方案：易变快照 (Mutable Snapshot)"]
        DB1[(DB Message 表)] -->|"不断 UPDATE / 覆盖"| Corrupt["并发冲突 / 丢失打字机细粒度 Chunk / 无法审计与回溯"]
    end

    subgraph DSHLog["dsh 方案：仅追加事件流 (Append-Only Event Stream)"]
        Stream["不可变 SessionEvent 事件序列<br/>(turn/start ➔ user/message ➔ assistant/chunk ➔ tool/call ➔ ...)"]
        Stream -->|"纯函数 deriveMessages()"| LLMContext["大模型精准上下文 (Model Context)"]
        Stream -->|"流式广播 session/event"| WebUI["Web 前端打字机与思维链 (UI Projection)"]
        Stream -->|"时间切片截断"| Fork["会话分叉 (Fork & Time-Travel)"]
    end
```

> **图 2**：左图的多写者共享副本在并发与回放上同时失效，右图把写路径收敛为单条追加流，三个读端各自投影。

1. **细节丢失与回放失真**：流式打字机过程中的思考链 Delta、Token 统计细粒度数据、工具执行的中间诊断在 `UPDATE` 后被冲刷，无法还原用户当时的交互体验；
2. **多端并发写入脏读**：后台子 Agent 与用户同时交互时，原地修改消息数组极易造成数组下标错位或数据覆盖；
3. **不可逆性**：错误的上下文截断一旦写入，历史数据永久丢失，无法回滚到任意历史步骤重新决策。

`dsh` 的选择是 Event Sourcing：Session 唯一的物理实体是一条只增不减的事件序列文件（`.jsonl` 或等价持久化存储）。快照在这里降级为可丢弃的派生缓存，写路径只追加事件。

## §2 「模型所见必留痕」把写入约束变成可断言的不变量

> **Model-visible means logged.** 任何能被大模型在 Prompt / Context 中感知到的信息，必须能从 Session Log 完整重构反解；系统在运行时通过断言保证该不变量不被打破。

这条铁律把持久化从「事后补录」变成写入前的前置条件。判断标准很具体：删掉内存只留日志，模型当时看到的输入是否仍能逐字节重建。

- **禁止在内存中私藏隐式状态**：Agent 类内部不得维护未持久化的私有上下文变量；
- **新增输入类型必须先扩展事件契约**：插件若想向大模型注入全新环境感知数据（如摄像头截图、LSP 诊断信息），必须先在 `SessionEventMap` 中声明事件类型并落盘，再参与投影。

### 2.1 SessionHeader 与 SessionEvent 的字段契约

```ts
// packages/core/session/src/types.ts
// 不变量：Header 只描述会话身份与继承关系，不承载任何运行期状态
export interface SessionHeader {
  readonly version: number;            // 持久化协议版本号 (SESSION_FORMAT_VERSION)
  readonly id: SessionId;              // Branded 唯一会话 ID
  readonly createdAt: number;          // 会话创建时间戳 (Epoch ms)
  readonly cwd?: string;               // 绑定的工作区绝对路径
  readonly parentSession?: SessionId;  // 若为 Fork 会话，指向父会话 ID
  readonly seedLength?: number;        // 继承自父会话的历史事件切片长度
  readonly origin?: 'subagent';        // 若为子智能体，标记来源
  readonly delegationDepth?: number;   // 递归委派深度 (防止子 Agent 无限循环生成)
  readonly agentPreset?: string;       // 绑定的 Agent 预设配置指纹
}

// 不变量：事件只追加；ignorable 只允许旧读者跳过未知类型，不允许改写历史事件
export interface SessionEvent<T = unknown> {
  readonly id: string;                 // 单调唯一事件 ID
  readonly type: string;               // 事件类型标识
  readonly timestamp: number;          // 事件发生物理时间
  readonly data: T;                    // 结构化事件载荷
  readonly ignorable?: boolean;        // 向后兼容标记 (旧版本读者遇到未知类型可安全跳过)
}
```

`ignorable` 承担的是协议演进而非业务语义：旧版本读者遇到新类型事件时跳过而非报错。被跳过的事件仍然留在日志里，升级后的读者依旧能把它投影出来。

## §3 deriveMessages 用纯函数把事件流投影成模型契约

下次推理前，`deriveMessages` 扫描当前 Session 的事件流，把它折叠成模型厂商通用的 `Message[]`。投影只依赖事件序列本身，不读时钟、不读可变全局配置、不写盘。

### 3.1 投影只读事件流且不修改输入

```ts
// packages/core/session/src/derive-messages.ts 核心实现
import type { SessionEvent } from './types.ts';
import type { Message, AssistantMessage, ToolCallBlock } from '@deepseek-ai/dsh-llm';

export function deriveMessages(events: readonly SessionEvent[]): Message[] {
  const messages: Message[] = [];
  let pendingAssistant: AssistantMessage | null = null;

  // 不变量：投影只读，输入事件数组在整个过程中不被修改
  for (const event of events) {
    switch (event.type) {
      case 'user/message':
        // 用户输入进入消息历史
        messages.push({
          role: 'user',
          content: event.data.content,
        });
        break;

      case 'assistant/message':
        // 完整的 assistant 消息直接入列
        pendingAssistant = {
          role: 'assistant',
          content: event.data.content,
          tool_calls: event.data.toolCalls || [],
        };
        messages.push(pendingAssistant);
        break;

      case 'tool/call':
        // 不变量：流式 tool_call 必须聚合进当前 assistant 消息，不能另起一条
        if (pendingAssistant) {
          pendingAssistant.tool_calls = pendingAssistant.tool_calls || [];
          pendingAssistant.tool_calls.push({
            id: event.data.callId,
            type: 'function',
            function: {
              name: event.data.toolName,
              arguments: JSON.stringify(event.data.arguments),
            },
          });
        }
        break;

      case 'tool/result':
        // 不变量：tool/result 只绑定已出现的 tool_call_id
        messages.push({
          role: 'tool',
          tool_call_id: event.data.callId,
          content: typeof event.data.output === 'string'
            ? event.data.output
            : JSON.stringify(event.data.output),
        });
        break;

      case 'compaction/summary':
        // 不变量：摘要锚点之前的事件不进入投影，锚点之后的事件照常累积
        messages.length = 0;
        messages.push({
          role: 'system',
          content: `[Previous conversation summary]: ${event.data.summary}`,
        });
        break;
    }
  }

  return messages;
}
```

纯函数带来的三个直接结果是：

- 相同的事件序列在任何机器、任何时间计算，结果完全一致；
- 单元测试只需传入静态 JSON 事件数组，即可断言上下文构造是否准确；
- 投影结果可利用不可变切片复用，避免整段上下文的深拷贝。

压缩因此只追加一条 `compaction/summary` 事件，而不删除历史。锚点之前的事件仍在日志里供审计与回放，锚点之后的事件照常投影，这正是下一节分叉能按事件下标切片的前提。

## §4 会话分叉退化为一次前缀克隆

![DSH 会话日志重放与快照压缩机制：增量写入 -> 快照生成 -> 尾部增量重放](../../../public/images/dsh-session-log-replay-snapshot-compaction.svg)

> **图 3**：写路径只追加事件、分叉只切片前缀、压缩只写摘要锚点，三者作用在同一条日志上。

Append-Only 让 Fork 变成一次前缀克隆：指定父会话与截断下标，新建 SessionHeader 记录继承关系，把 `[0, boundary)` 的事件复制为 Seed，父会话不受影响。

```ts
// 调用 sessions 服务快速分叉当前会话
// 不变量：分叉只读取父会话前缀，父会话的事件序列不被修改
const childSession = await ctx.sessions.fork({
  parentSessionId: sourceSession.id,
  boundaryIndex: 42, // 在第 42 个事件处截断分叉 (时间旅行)
  meta: {
    origin: 'subagent',
    delegationDepth: (sourceSession.header.delegationDepth || 0) + 1,
  },
});
```

```mermaid
sequenceDiagram
    %% 不变量：分叉只克隆 [0, boundary) 前缀，父会话后续事件仍只追加到父日志
    participant User as 用户 / 控制面
    participant Store as Session 存储服务
    participant Parent as 父会话 (Session-A)
    participant Child as 子会话 (Session-B)

    User->>Store: fork(Session-A, boundary = 42)
    Store->>Parent: 读取 Event[0..42]
    Store->>Child: 创建新 Session-B，写入 SessionHeader(parent = A, seedLength = 42)
    Store->>Child: 克隆 Event[0..42] 作为前缀 Seed
    Note over Child: 子会话在此基础上自由探索分支路径<br/>追加 Event[43..N]
    Note over Parent: 父会话继续推进原有任务<br/>两者物理隔离，互不干扰
```

> **图 4**：分叉的读侧只碰父会话前缀，写侧只落子会话日志，两侧唯一的共享物是不可变的事件切片。

父会话与子会话各自拥有独立日志，子会话再怎么试错也不会污染主干；两条日志共享同一个前缀，语义上仍可追溯到同一个分歧点。

## §5 事件日志把可复现性变成结构性质

1. **状态是事件的累加，不是存储的基准**：在 AI Agent 这类依赖长链路上下文的系统中，保存原始事件比保存处理后的快照更有生命力；
2. **读写分离与精准广播**：写入端只保证单调追加并取得全局唯一时间戳，读取端按需求分别投影——Web 前端打字机、LLM Context 装配、计费账单审计各取所需；
3. **可复现性是系统稳定性的试金石**：线上报错时导出 `session.log` 并在本地回放，即可 1:1 复现当时模型看到的每一轮输入与工具返回值。

## 总结与重点回溯

回到前言的问题：Agent 会话的不可复现，不是某个存储实现写得不好，而是让多个读端各自维护可变状态。把事实源收敛为一条只追加的事件日志之后，问题从运行时偶发变成了结构上不可能。

代价同样清楚：日志需要保留策略与压缩锚点，投影需要每次重算或缓存，跨机复制不在本文讨论范围内。收益是分叉、回放与审计共用一条链路，不必为每个能力再造一套状态同步。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 会话唯一事实源是只追加事件流 | 写路径无原地 UPDATE，保留策略允许重放 | §1 | 图 2 |
| 模型可见信息必须可从日志反解 | 新增输入类型先声明事件并落盘 | §2 | 图 1、事件契约 |
| 投影必须是纯函数 | 投影不读时钟、不读可变全局状态 | §3 | `deriveMessages` 源码 |
| 压缩以摘要锚点事件表达 | 锚点前事件保留在日志，锚点后照常投影 | §3 / §4 | 图 3 |
| 分叉只克隆前缀，不复制状态 | 父会话事件序列不被修改 | §4 | 图 4、`sessions.fork` 调用 |
| 回放可 1:1 复现模型输入 | `session.log` 完整导出且投影实现一致 | §5 | 图 1 |

> **表 1**：每条判据都绑定一个前提；前提失效时，可复现性会退回成测试运气，而不是系统性质。

## 参考资料

1. [Martin Fowler: Event Sourcing 设计模式解析](https://martinfowler.com/eaaDev/EventSourcing.html)
2. [DeepSeek Harness Session 子系统实现源码](https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/core/session)
3. [CQRS (Command Query Responsibility Segregation) 架构原则](https://learn.microsoft.com/en-us/azure/architecture/patterns/cqrs)
