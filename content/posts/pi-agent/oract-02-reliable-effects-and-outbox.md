---
title: "ORACT 架构解密（二）可靠副作用执行与事务性 Outbox 模式"
description: "深入剖析 ORACT 如何解决 AI Agent 工具调用的致命痛点：非幂等外部副作用、事务性 Outbox 架构、Post-commit ACK 与 Receipt 回执证据链对账机制。"
publishedAt: "2026-08-24"
tags: ["Go", "Agent", "ORACT", "分布式事务", "Outbox"]
draft: false
featured: false
series: "ORACT 架构全解"
---

**TL;DR：** AI Agent 的大模型文本生成只是无副作用的内部思考，调用外部 API、修改文件系统、操作云资源或发起资金操作则带有物理状态变更，属于**副作用（Side Effect）**。若 HTTP 请求超时后进程崩溃，系统无法回答“这次操作到底成没成、重试会不会重复执行”。ORACT 把 Transactional Outbox 与带签名的 Receipt 证据链下沉到工具执行层，使崩溃重启后的状态可以精确对账。

## 前言

问题的难点不在重试本身，而在系统无法区分三种物理状态：请求从未发出、请求发出但中途丢包、请求已成功而响应丢失。三者对外表现相同，重试策略却完全相反——前者必须补发，后者必须禁止重复执行。ORACT 的解法是把“要不要发”与“发过没有”从进程内存搬到持久化存储，再用外部可验证的回执补齐证据。

本文沿着失败模式、三阶段协议、重启对账与回执证据链四个断面，划出「可以安全重试」与「绝不能重复执行」之间的边界。

> **核心命题卡**
> - **核心问题**：当外部副作用不可回滚、网络不可信、进程随时可能崩溃时，Agent 如何保证每个工具调用既不丢也不重？
> - **核心判断**：可靠副作用不靠更强的重试，而靠“意图先落盘、幂等键收敛、回执后确认”三段协议；Outbox 负责不丢，Idempotency Key 负责不重，Receipt 负责可审计。
> - **适用边界**：适用于可改造的 Worker 或外部 API，至少能接收幂等键并按它查询执行结果；对完全不支持幂等语义的第三方接口，只能做到 at-least-once 发起加人工对账。
> - **跳读索引**：失败模式 → §1；三阶段协议 → §2；崩溃对账 → §3；回执证据链 → §4；判据收束 → §5 与文末。

![ORACT 架构解密：可靠副作用执行与事务性 Outbox 模式](../../../public/images/oract-reliable-effects-transactional-outbox.svg)

> **图 1**：可靠副作用的三段闭环——意图、执行与确认各自原子，跨段只通过持久化状态和幂等键衔接。

## §1 执行与记录分属两套系统，重试就失去判据

假设 Agent 正在执行一项自动化基础设施扩容任务：为当前业务集群扩容 10 台云服务器并扣除账户余额。传统 Agent 实现通常裸跑线性调用，把外部请求与本地记录当成两次独立写操作。

```mermaid
sequenceDiagram
    %% 不变量：外部成功与本地记录之间没有原子边界，恢复逻辑不得把「无记录」等同于「未执行」
    participant Agent as 传统 Agent 进程
    participant Cloud as 云厂商 API (外部世界)
    participant DB as 本地持久化数据库

    Agent->>Cloud: POST /v1/instances/create (创建 10 台主机)
    Note over Cloud: 云厂商成功创建主机并扣款 $500
    Cloud-->>Agent: 200 OK (返回 Instance IDs)
    Note over Agent: 💥 灾难发生：Agent 进程在此刻被 OOM 杀死，尚未执行 DB 写入！
    Note over Agent: 进程重启后扫描 DB，未发现执行成功的记录，判定为失败...
    Agent->>Cloud: POST /v1/instances/create (再次发起创建请求！)
    Note over Cloud: 🚨 严重事故：重复创建 10 台主机，重复扣款 $500！
```

> **图 2**：外部调用已经成功，本地却没有任何记录；重启后的恢复逻辑只能把这次扣款当成失败并重试。

### 1.1 三重症结共同摧毁可重试性

1. **执行与记录缺乏原子性**：外部系统调用与本地状态持久化分布在两个异构系统中，无法被单机本地事务直接包裹。
2. **缺乏确定性幂等键**：向外部发起的请求没有全局唯一指纹，重试会被外部系统视为全新操作。
3. **缺乏不可抵赖的执行证据**：重启后无法区分“请求从未发出”“发出但中途丢包”“已成功但响应丢失”三种物理状态。

三者叠加后，重试策略失去判据：补发可能重复扣款，不补发可能漏掉真实业务。任何只依赖本地数据库标记的方案，都无法跨过外部系统这道边界。

![Oract 事务性副作用发件箱 (Effect Outbox)：状态跃迁与外部调用的原子提交](../../../public/images/oract-transactional-effect-outbox-pipeline.svg)

> **图 3**：Outbox 把“决定执行”与“执行本身”拆成两个可恢复的阶段，中间状态全部落在持久化存储里。

## §2 副作用必须拆成意图、派发与回执三个独立原子段

ORACT 把每一次副作用严格划分为三个阶段：**Intention（意图落盘）→ Execution（幂等通信）→ Acknowledgment（回执闭环）**。每个阶段单独原子，跨阶段只通过持久化状态衔接，因此任意一点崩溃都只会留下可被下一阶段识别的中间态。

```mermaid
flowchart LR
    %% 不变量：跨阶段只通过持久化状态衔接，任一阶段崩溃都不得跳过后续阶段的落盘
    subgraph Phase1["1. Intention 阶段 (事务落盘)"]
        Decide["Reducer 状态机决定调用 Tool"] --> WriteOutbox["DB 本地事务原子写入<br/>EventToolProposed (Journal)<br/>Outbox 条目 (携带确定性 IdempotencyKey)"]
    end

    subgraph Phase2["2. Execution 阶段 (幂等派发)"]
        Dispatcher["Outbox 派发器扫描待执行条目 (PENDING)"] --> CallWorker["携带 IdempotencyKey 调用外部 Worker / API"]
        CallWorker --> GetReceipt["获取带签名的执行回执 (EffectReceipt)"]
    end

    subgraph Phase3["3. ACK 阶段 (双向闭环)"]
        WriteResult["DB 本地事务原子写入<br/>EventToolFinished (附带 Receipt 存入 Journal)<br/>标记 Outbox 状态为 ACKED"]
    end

    WriteOutbox --> Dispatcher
    GetReceipt --> WriteResult
```

> **图 4**：三个阶段各自独立提交；前一阶段的持久化结果就是后一阶段唯一的输入。

### 2.1 意图与发件箱在同一事务中原子落盘

大模型提议调用某个工具时，ORACT 不立即发出网络请求，而是在同一个数据库事务中原子写入两项记录：Journal 中的 `EventToolProposed` 与携带幂等键的 Outbox 条目。

```go
// storage/outbox/outbox.go
package outbox

import (
    "crypto/sha256"
    "encoding/hex"
    "fmt"
    "time"
)

type OutboxStatus string

const (
    StatusPending  OutboxStatus = "PENDING"
    StatusInFlight OutboxStatus = "IN_FLIGHT"
    StatusAcked    OutboxStatus = "ACKED"
    StatusFailed   OutboxStatus = "FAILED"
)

// 不变量：OutboxEntry 与 EventToolProposed 必须同事务写入，不能分两次提交。
type OutboxEntry struct {
    ID             string       `json:"id"`
    RunID          string       `json:"run_id"`
    TurnIndex      int          `json:"turn_index"`
    ToolName       string       `json:"tool_name"`
    IdempotencyKey string       `json:"idempotency_key"`
    Payload        []byte       `json:"payload"`
    Status         OutboxStatus `json:"status"`
    CreatedAt      time.Time    `json:"created_at"`
    UpdatedAt      time.Time    `json:"updated_at"`
}

// DeriveIdempotencyKey 生成确定性全局唯一的幂等键。
// 不变量：同一 (runID, turnIndex, toolName, payload) 必须得到同一 key，不同意图不得碰撞。
func DeriveIdempotencyKey(runID string, turnIndex int, toolName string, payload []byte) string {
    h := sha256.New()
    h.Write([]byte(fmt.Sprintf("%s:%d:%s:", runID, turnIndex, toolName)))
    h.Write(payload)
    return hex.EncodeToString(h.Sum(nil))
}
```

事务提交前崩溃，系统什么都没发生，绝对安全；提交后立即崩溃，Outbox 中已留下“尚未完成的意图”，重启后可精准接续。真正需要守住的是那条不变量：Journal 事件与 Outbox 条目不能分两次提交。

### 2.2 幂等键让重复请求收敛为同一结果

Outbox 派发调度器拉取处于 `PENDING` 的条目，向外部 Worker 或云 API 发起调用，并在请求头显式携带 `X-Idempotency-Key`。

- 若外部服务已支持幂等键，重复请求会安全返回上次缓存的执行结果，而不是新建资源。
- 外部 Worker 执行完毕后，必须生成包含时间戳、哈希指纹和结果载荷的不可变 **Receipt（执行回执）**。

幂等键由业务语义确定性派生，而不是随机 UUID；否则每次重试都会生成新键，重试依旧退化为重复执行。

### 2.3 Post-commit ACK 完成第二段原子提交

收到 Receipt 后，调度器开启第二个数据库本地事务：把包含 Receipt 的 `EventToolFinished` 写入 Journal，并将 Outbox 条目标记为已确认（`ACKED`）。两项写入必须同事务提交，否则会留下“事件已消费、Outbox 仍在重派”的窗口，导致同一次副作用被执行两遍。

## §3 重启对账只能依据远端事实，不能凭本地状态猜测

当 ORACT 节点崩溃并重启时，`runtime/recovery.go` 会自动启动对账流水线，对每条未确认的 Outbox 条目向远端发起状态探针。

```go
// runtime/recovery.go
package runtime

import (
    "context"
    "errors"
    "fmt"
    "time"
)

func (r *RecoverySupervisor) ReconcilePendingOutbox(ctx context.Context, runID string) error {
    // 不变量：对账只读取远端事实并补齐本地状态，绝不凭空生成新的副作用。
    entries, err := r.outboxStore.ListUnacked(ctx, runID)
    if err != nil {
        return fmt.Errorf("failed to list unacked entries: %w", err)
    }

    for _, entry := range entries {
        receipt, err := r.workerClient.ProbeReceipt(ctx, entry.IdempotencyKey)
        if err == nil && receipt != nil {
            // 远端实际上已经执行成功，直接补齐本地 ACK 事务，而不是重发请求。
            if err := r.commitAck(ctx, runID, entry, receipt); err != nil {
                return err
            }
        } else if errors.Is(err, ErrReceiptNotFound) {
            // 不变量：只有远端明确返回“从未收到”时，才能把条目重置为 PENDING。
            if err := r.outboxStore.ResetStatus(ctx, entry.ID, StatusPending); err != nil {
                return err
            }
        } else {
            // 网络仍不通时保持原状态，交给退避重试，避免误判为未执行。
            r.logger.WarnContext(ctx, "Worker unreachable during recovery, will retry", "key", entry.IdempotencyKey)
        }
    }
    return nil
}
```

对账的核心是把“不确定”压成两类确定结论：拿到回执就补 ACK，明确未收到就重新派发。其余情况一律保持原状态并退避，因为把网络超时误判成“未执行”，正是重复扣款的起点。

## §4 普通 JSON 响应不构成审计证据，回执必须可验签

在严肃业务中，普通 JSON 响应不具备法律审计效力。ORACT 的 `Receipt` 结构包含时间戳、结果哈希与执行节点签名，构成一条可验证的证据链。

```go
// 不变量：OutputHash 必须由 RawOutput 计算得出；签名覆盖除 NodeSignature 外的全部字段。
type EffectReceipt struct {
    ReceiptID      string    `json:"receipt_id"`
    IdempotencyKey string    `json:"idempotency_key"`
    ToolName       string    `json:"tool_name"`
    ExecutedAt     time.Time `json:"executed_at"`
    DurationMs     int64     `json:"duration_ms"`
    OutputHash     string    `json:"output_hash"`    // 结果载荷的 SHA-256 哈希
    NodeSignature  string    `json:"node_signature"` // Worker 执行节点的 Ed25519 私钥签名
    RawOutput      []byte    `json:"raw_output"`
}
```

任何被大模型消费并记录进 Journal 的工具结果，都附带执行节点的数字签名。审计时可以验证“该操作确实由某个 Worker 在某个时间执行、返回内容是否被篡改”，而不必只信任 Worker 自己的日志。

## §5 可靠副作用依赖协议组合，不存在单点魔法

1. **分布式系统没有魔法，只有协议**：不可信网络下的可靠执行，必须同时依靠 Transactional Outbox 与 Idempotency Key 双重协议。
2. **意图必须先于动作落盘**：先在本地确立持久化意图，再去操作外部不可控世界，是所有可靠系统的共同前提。
3. **证据链决定系统能否进入审计**：带数字签名与哈希指纹的 Receipt，把执行结果从“日志里的自述”变成“可独立验证的事实”。

## 总结与重点回溯

回到开头的问题：Agent 在发出请求后崩溃，系统凭什么判断操作是否成功？答案不是更强的重试，而是把判断依据外置——Outbox 让意图不丢，幂等键让重试不重，Receipt 让结果可证。三者合起来，崩溃恢复才从“猜测上次执行到哪”变成“读取持久化事实并补齐状态”。

这条协议同样有代价。每个副作用多一次持久化写、一次远端探针和一份回执存储；外部接口若不支持幂等键，系统只能收敛到 at-least-once 发起，剩下的唯一性必须由人工对账兜底。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 意图与发件箱必须同事务提交 | 依赖支持本地事务的存储；跨库写入需引入两阶段或补偿 | §2.1 | 图 4、代码切片 1 |
| 幂等键必须由业务语义确定性派生 | 外部服务需识别并持久化幂等键，否则重试仍会重复执行 | §2.2 | 代码切片 1 |
| 只有远端明确未收到才能重派 | Worker 需提供按幂等键查询的回执接口 | §3 | 代码切片 2 |
| 回执签名让结果可审计 | 需管理 Worker 签名密钥并校验证书链 | §4 | 代码切片 3 |
| ACK 事务必须与事件写入同时提交 | Journal 与 Outbox 共享同一数据库事务 | §2.3 | 图 4、代码切片 2 |

> **表 1**：五条判据共同构成可靠副作用的底线；任一环缺失，系统就会退回到靠日志猜测执行状态。

## 参考资料与延伸阅读

1. [Pattern: Transactional Outbox (microservices.io)](https://microservices.io/patterns/data/transactional-outbox.html)
2. [ORACT Reliable Effects 设计与实现源码](https://github.com/MoreConsequence/oract/tree/main/storage)
3. [Stripe: Designing robust and idempotent APIs](https://stripe.com/blog/idempotency)
