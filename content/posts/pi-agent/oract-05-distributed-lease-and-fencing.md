---
title: "ORACT 架构解密（五）分布式租约调度、Fencing 纪元栅栏与跨语言 Worker OEP"
description: "深入剖析 ORACT 分布式集群调度架构：Database-time 权威时钟、分布式租约与 Worker 选主、Fencing Token 彻底根除脑裂与幽灵写、ORACT Execution Protocol (OEP) 跨语言 mTLS 协议。"
publishedAt: "2026-08-24"
updatedAt: "2026-12-08"
tags: ["Go", "Agent", "ORACT", "分布式系统", "高可用"]
draft: false
featured: false
series: "ORACT 架构全解"
---

**TL;DR：** 当 Agent 运行时从单机进程演进为高可用调度集群，最难处理的不是宕机，而是**假死**。旧主调度节点可能因一次 Stop-the-World GC 停顿或短暂网络抖动被备节点判定失联，备节点接管执行权；随后旧主苏醒，仍按自己的进度向数据库写入过期状态，瞬间破坏整个状态机的确定性。

ORACT 在分布式控制面把时间与所有权收敛到存储端：以 **Database-Time** 为唯一权威时钟，用**分布式租约（Lease）**决定谁可以推进 Run，再用**单调递增的 Fencing Token（纪元栅栏）**拦截所有过期写入；同时定义 **OEP（ORACT Execution Protocol）**，让 Go 调度控制面与 Python 异构 Worker 通过双向 mTLS 与签名回执互联。

## 前言

单机 Agent 的确定性来自一个进程独占状态；一旦把调度面拆成多个节点，同一份 Run 就可能被两个进程同时推进。租约看似解决了互斥，却引入了新的不确定性：判断租约是否过期的时间来自哪里，以及一个已经失去租约的进程如何被阻止继续写入。

本文沿着四条链路回答这两个问题：先看脑裂与幽灵写的触发条件，再拆 Database-Time 租约的原子性，随后用 Fencing Token 建立写入前置门禁，最后说明 OEP 如何把跨语言 Worker 纳入同一套所有权契约。

> **核心命题卡**
> - **核心问题**：多节点调度同一 Run 时，如何在节点假死、时钟漂移与延迟写入并存的条件下，保证任意时刻只有一个所有者能推进状态机。
> - **核心判断**：租约判定必须使用数据库事务时钟；所有权变化必须伴随单调递增的 `fencing_token`；每次持久化写入都以该令牌做前置校验，失配即自毁退出。
> - **适用边界**：适用于以单一权威数据库为状态源的调度集群；若数据库无法提供事务时钟，或存在绕过门禁的写入旁路，该模型不再成立。
> - **跳读索引**：脑裂触发条件 → §1；Database-Time 租约 → §2；Fencing 写入门禁 → §3；OEP 跨语言协议 → §4；判据反查 → 总结。

---

![ORACT 架构解密 分布式租约调度、Fencing 纪元栅栏与跨语言 Worker OEP](../../../public/images/oract-distributed-lease-fencing-token-worker.svg)

> **图 1**：ORACT 把租约、Fencing Token 与跨语言执行协议放在同一条调度链路上，时间与所有权都由存储端裁定。

## §1 脑裂的根因不是宕机，而是假死节点仍相信自己是主

```mermaid
sequenceDiagram
    %% 不变量：租约是否有效只由数据库事务时钟裁定，任何节点都不能用本地时间自行判断所有权
    participant P1 as 调度节点 Primary 1（旧主）
    participant DB as 数据库集群（Postgres/TiDB）
    participant P2 as 调度节点 Primary 2（新主）

    activate P1
    activate DB
    P1->>DB: 持有租约，推进 Run-100 的 Step 5
    Note over P1: ⚠️ 发生 15 秒 Stop-the-World GC 停顿或网络抖动
    Note over DB: 租约超时失效
    deactivate P1

    activate P2
    P2->>DB: 抢占租约成功，接管 Run-100 并推进 Step 6
    P2->>DB: 写入 EventStep6Finished（Version = 6）
    deactivate P2

    activate P1
    Note over P1: P1 从停顿中苏醒，误以为自己仍是主节点
    P1->>DB: 试图写入旧的 EventStep5Finished（Version = 5）
    Note over DB: 🚨 若无 Fencing 保护，旧数据覆盖新数据，状态机全盘损坏
    deactivate P1
    deactivate DB
```

> **图 2**：旧主在停顿期间失去租约，苏醒后的延迟写入与已接管的新主形成竞态。

在分布式环境下，单纯依赖本地服务器的 `time.Now()` 计算租约超时极度危险：不同物理服务器之间必然存在不可消除的 **NTP 时钟漂移（Clock Drift）**。旧主可能认为租约仍然有效，新主却已经依据另一台机器的时钟判定其过期。

租约与栅栏必须配合使用。只有租约而没有令牌，旧主的延迟写入仍会落库；只有令牌而没有租约，则无法确定谁应当获得下一个纪元。两者在同一条写入路径上的分工如下。

![Oract 分布式租约 (Lease) 与隔离栅栓 (Fencing Token) 脑裂防御模型](../../../public/images/oract-distributed-lease-fencing-token-pipeline.svg)

> **图 3**：租约负责授予资格，Fencing Token 负责校验每一次写入是否仍属于当前所有者。

## §2 租约判定必须收敛到数据库事务时钟，本地时钟没有裁决权

ORACT 禁止应用节点用本地时钟判断租约状态，所有生效与过期计算都收敛到**数据库服务器事务时钟（Database Time）**：

```sql
-- storage/postgres/lease.sql 原子选主与心跳续租 SQL 范式
-- 不变量：owner_id 与 fencing_token 只能由这条 UPDATE 原子推进，任何写入都不能绕过租约校验
UPDATE run_leases
SET 
    owner_id = $1,
    lease_until = NOW() + INTERVAL '10 seconds',
    fencing_token = fencing_token + 1
WHERE 
    run_id = $2 AND (
        lease_until < NOW() OR owner_id = $1
    )
RETURNING fencing_token, lease_until;
```

这条语句同时承担选主与续租：`lease_until < NOW()` 允许任何节点在租约过期后抢占，`owner_id = $1` 则允许原主在到期前续租。行级排他锁保证两个并发事务不会同时成功，`RETURNING` 把新纪元和到期时间交还给调用方。

### 2.1 为什么单条 UPDATE 就能完成选主与续租

1. **绝对单调时间**：所有租约判定基于数据库内核的 `NOW()` 时间戳，从物理上消除了分布式节点间时钟不一致的问题；
2. **原子性争抢与续租**：利用行级排他锁保证在任意时刻，一个 Run 只能被一个活动的 Go 调度协程持有；
3. **心跳续租（Watchdog）**：主节点在后台运行守护协程，每隔 `LeaseDuration / 3` 的周期刷新一次租约。

## §3 只有租约挡不住延迟写入，写入路径必须校验 fencing_token

租约只能保证正常情况下的互斥，无法阻止一个已经失去所有权的进程把延迟写入送到数据库。Fencing Token 的作用是在写入路径上再加一道与所有权绑定的门禁。

```mermaid
flowchart LR
    %% 不变量：只有持有最新 fencing_token 且租约未过期的节点才能推进 Run 状态机
    Acquire["节点抢占租约成功"] --> Bump["数据库原子递增 fencing_token（例如 100 ➔ 101）"]
    Bump --> Grant["持有 Token = 101 进行业务计算"]
    Grant --> WriteEvent["准备写入 Journal"]
    WriteEvent --> CheckFencing{"写入前置门禁 current_fencing_token = 101 是否成立"}
    CheckFencing -->|"匹配，身份合法"| Commit["✅ 写入成功，推进状态机"]
    CheckFencing -->|"已被更新，token 已被抢升到 102"| Reject["❌ 拒绝写入并立即自毁退出（Fail-Fast）"]
```

> **图 4**：写入前置门禁把当前所有权与 fencing_token 绑定，失配即拒绝并退出。

### 3.1 Go 写入门禁如何在零影响行数时自毁

```go
// storage/journal/postgres_journal.go
package journal

import (
    "context"
    "errors"
    "github.com/MoreConsequence/oract/runtime/core"
)

var ErrFencingTokenStale = errors.New("fencing token is stale; lease ownership lost")

func (s *PostgresJournal) AppendWithFencing(ctx context.Context, runID string, token int64, event core.Event) error {
    // 不变量：每次 Journal 写入都必须携带当前租约的 fencing_token，影响行数为 0 即表示所有权已失效
    query := `
        INSERT INTO run_events (run_id, fencing_token, event_type, payload, created_at)
        SELECT $1, $2, $3, $4, NOW()
        WHERE EXISTS (
            SELECT 1 FROM run_leases 
            WHERE run_id = $1 AND fencing_token = $2 AND lease_until > NOW()
        );
    `
    res, err := s.db.ExecContext(ctx, query, runID, token, event.Type(), event.Payload())
    if err != nil {
        return err
    }
    
    rowsAffected, _ := res.RowsAffected()
    if rowsAffected == 0 {
        // 核心保护：写入被栅栏拦截，说明当前节点已失去租约所有权
        return ErrFencingTokenStale
    }
    return nil
}
```

当假死节点苏醒尝试写入时，数据库中的 `fencing_token` 已经被新主节点自增，旧节点的 `INSERT ... SELECT` 匹配不到租约行，影响行数为 0。`AppendWithFencing` 随即返回 `ErrFencingTokenStale`，调用方据此触发自毁停机，而不是继续推进状态机。

## §4 跨语言 Worker 必须被签名 RunSpec 与 Receipt 绑定

企业级 Agent 调度控制面通常由 Go 编写以承载高并发状态机，具体的深度学习计算、Python 代码分析与数据科学工具则运行在 Python 环境。OEP（ORACT Execution Protocol）把两侧的执行契约固定下来。

```mermaid
flowchart LR
    %% 不变量：Worker 只执行已签名的 RunSpec，回传 Receipt 必须可验证并绑定同一次执行
    subgraph GoControlPlane["Go 控制面集群（高并发调度器）"]
        Scheduler["ORACT Scheduler"]
        Outbox["Transactional Outbox"]
    end

    subgraph PythonWorkerPool["Python 异构执行节点（Worker Pool）"]
        PyWorker1["Python ML Worker（mTLS）"]
        PyWorker2["Python Tool Worker（mTLS）"]
    end

    Outbox <== "OEP v2（双向 gRPC + mTLS + Receipt 密码学签名）" ==> PyWorker1
    Outbox <== "OEP v2（双向 gRPC + mTLS + Receipt 密码学签名）" ==> PyWorker2
```

> **图 5**：控制面通过 OEP 把签名 RunSpec 下发给 Worker，Worker 以签名 Receipt 回传结果。

### 4.1 OEP 用双向 mTLS 与签名回执固化执行契约

1. **严格双向 mTLS 认证**：控制面与 Worker 节点之间通过 X.509 证书进行双向身份认证与通信加密；
2. **Pinned RunSpec 绑定**：调度器发给 Worker 的每一个执行规范（RunSpec）都打上了强哈希指纹，防止传输篡改；
3. **Receipt 签名确认**：Python Worker 完成计算后，用私钥对输出进行不可抵赖的数字签名，回传给 Go 调度器写入 Outbox。

## 总结与重点回溯

回到前言的矛盾：多节点调度既无法共享一个可信的本地时钟，也无法假设一个进程在暂停后仍然代表当前所有者。ORACT 的答案不是提高心跳频率或缩短超时，而是把判断权交给唯一的事实源——数据库事务时钟，并让每一次写入都携带所有权纪元。

这条链路可以迁移到任何带外部副作用的分布式状态机：租约决定资格，令牌决定有效性，协议决定跨语言边界上的契约。三者缺一，假死节点就有机会把过期状态重新写回。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 租约判定必须使用数据库事务时钟 | 所有写入都经过同一权威数据库；绕过数据库的写入不受保护 | §2 | SQL 切片 |
| 租约与 Fencing Token 必须成对使用 | 只有租约时旧主延迟写入仍会落库；只有令牌时无法确定下一纪元归属 | §1、§2 | 图 3 |
| 所有权变更必须递增 fencing_token | 令牌与租约在同一事务内更新，且令牌单调不可回退 | §3 | 图 4 / Go 切片 |
| 每次持久化写入都校验令牌 | 写入路径无一例外经过门禁；旁路写入会破坏保证 | §3 | 图 4 / Go 切片 |
| 跨语言 Worker 必须绑定签名 RunSpec 与 Receipt | 证书与密钥管理可信；Worker 不直接持有状态库写权限 | §4 | 图 5 |

> **表 1**：五条判据的成立前提与失效边界；任一环缺失，假死节点就可能把过期状态写回。

---

## 参考资料与延伸阅读

1. [Martin Kleppmann: How to do distributed locking (Fencing Token 原理)](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
2. [Google Spanner: TrueTime and External Consistency](https://research.google/pubs/spanner-googles-globally-distributed-database/)
3. [ORACT Distribution & OEP 协议规范源码](https://github.com/MoreConsequence/oract/tree/main/runtime)
