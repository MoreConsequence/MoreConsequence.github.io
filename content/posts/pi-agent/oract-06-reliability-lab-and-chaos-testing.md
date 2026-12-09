---
title: "ORACT 架构解密（六）用确定性故障注入给 Agent 建立可靠性证据"
description: "ORACT 实战与评测篇：为什么传统单测测不出 Agent 的生产风险？Reliability Lab 混沌实验室架构、确定性故障注入 (CrashLab)、并发竞态与超时雪崩自动化 Evals 评测全景。"
publishedAt: "2026-08-24"
updatedAt: "2026-12-08"
tags: ["Go", "Agent", "ORACT", "混沌工程", "Evals评测"]
draft: false
featured: false
series: "ORACT 架构全解"
---

**TL;DR：** Agent 的故障很少出现在从头到尾平稳的路径上，而是出现在模型超时、数据库行锁等待、容器 OOM 与网络抖动的交界处。常规单元测试用 Mock 替掉外部依赖，恰好把这些瞬时崩溃一并抹平，于是本地全绿、线上假死。

ORACT 的做法是把故障变成可脚本化的输入：用无外部凭据依赖的 Reliability Lab 承载场景，用 CrashLab 在指定 I/O 间隙精确注入崩溃，再用确定性断言检查重启后的状态机与副作用次数。每次 CI 构建产出的是一份可复现的可靠性证据，而不是一次性的绿勾。

## 前言

在生产环境里，Agent 的一次 Run 由外部模型、数据库与容器共同决定时长，任何一个环节的瞬时不可用都会被长链路放大：一次超时触发重试，重试造成重复扣款，进程被 SIGKILL 后重启又可能读到半完成的状态。

本文回答一个问题：如何在既没有真实故障、也没有外部模型凭据的 CI 环境里稳定复现这些瞬时崩溃，并把恢复行为变成可断言的证据。路线是先说明常规测试为何在此失效，再拆 CrashLab 的注入点与恢复断言，随后用 Scripted Model 消除外部依赖，最后给出证据报告的形态与边界。

> **核心命题卡**
> - **核心问题**：如何在不依赖真实故障与外部模型的前提下，确定性地复现 Agent 的崩溃、并发与超时场景，并证明恢复后的状态与副作用符合契约。
> - **核心判断**：可靠性不能靠 Happy Path 的通过率证明；必须把故障注入点固定到具体的 I/O 间隙，让每次注入都可重放，再用“副作用只发生一次”这类不变量作为断言。
> - **适用边界**：适用于以事件日志为状态源、副作用可被幂等键收敛的 Agent 运行时；故障发生在埋点之外，或副作用无法去重时，该模型给出的证据不覆盖该路径。
> - **跳读索引**：常规测试失效根因 → §1；CrashLab 注入点 → §2；Scripted Model → §3；证据报告与边界 → §4；判据反查 → 总结。

---

![ORACT 可靠性实验室将故障注入、脚本化模型与证据产出串成闭环](../../../public/images/oract-reliability-lab-chaos-injection.svg)

> **图 1**：Reliability Lab 把故障注入、脚本化模型与证据产出串成一条可在 CI 内闭环的链路。

## §1 Mock 掉外部依赖，恰好把最需要验证的崩溃路径一并抹平

传统 Web 测试习惯用 Mock 替换外部 HTTP 接口，断言请求参数与返回结构。这套方法放到 Agent 上会同时失真和失效：一次 Run 跨越模型调用、工具执行与状态持久化，Mock 只覆盖其中一段，还把最需要验证的“中途崩溃”分支排除在外。

| 盲区 | 常规测试的表现 | Reliability Lab 的替代手段 |
| --- | --- | --- |
| 外部模型 | 直连真实 API，成本高、网络抖动导致 CI 频繁误报 | Scripted Model 按预设脚本返回确定性流 |
| 中途崩溃 | 只能覆盖从头到尾平稳运行的 Happy Path | CrashLab 在指定 I/O 间隙注入崩溃 |
| 并发与时序 | 无法表达网络分区、租约超时与主备脑裂 | 多进程 Chaos Harness 控制并发时序 |

> **表 1**：三类盲区与替代手段一一对应，测试路径因此不再依赖外部凭据。

三类盲区指向同一个根源：常规测试把外部依赖换成稳定替身，却无法表达“替身在什么时候坏掉”。ORACT 由此确立测试第一性原则：可靠性证据必须确定、可完全复现，并且能在无外部凭据的受限 CI 环境中独立运行。后面的 Failpoint、Scripted Model 与证据报告，都是这条原则的展开。

## §2 故障必须固定在持久化边界，随机崩溃产生不了可重放证据

CrashLab 不制造随机故障，而是在代码里预先埋好位置已知的故障注入点（Failpoint），让“崩溃发生在这里”成为测试可以点名的事件。选点原则只有一条：落在持久化与外部副作用的边界上，崩溃后的状态才具有讨论价值。

![Oract 可靠性实验室与混沌工程矩阵，覆盖进程强杀、磁盘满、网络丢包与超时注入](../../../public/images/oract-chaos-testing-fault-injection-matrix.svg)

> **图 2**：故障矩阵把可注入的崩溃类型与对应的状态断言分开登记，每一格都对应一条可重放的用例。

### 2.1 Failpoint 让断电发生在提交前后

```go
// testkit/crashlab/failpoint.go
package crashlab

// 不变量：同一个 Failpoint 在一次运行中只触发一次，崩溃位置必须能被测试精确点名
type FailpointLocation string

const (
    BeforeJournalAppend FailpointLocation = "BEFORE_JOURNAL_APPEND"
    AfterJournalAppend  FailpointLocation = "AFTER_JOURNAL_APPEND"
    BeforeOutboxAck     FailpointLocation = "BEFORE_OUTBOX_ACK"
    AfterOutboxAck      FailpointLocation = "AFTER_OUTBOX_ACK"
)

type CrashController struct {
    targetLocation FailpointLocation
    crashTriggered bool
}

func (c *CrashController) CheckFailpoint(loc FailpointLocation) {
    if c.targetLocation == loc && !c.crashTriggered {
        c.crashTriggered = true
        // 模拟操作系统突然遭遇断电 / SIGKILL 瞬时死亡
        panic("SIMULATED_POWER_OUTAGE_CRASH")
    }
}
```

四个位置把一次 Outbox 写入切成三段：Journal 追加前后、Outbox 确认前后。选这四个点的原因在于，崩溃落在中间任何一处，重启后的系统都必须能回答两个问题——事件是否已经落盘，以及对应的外部副作用是否已经发生。

### 2.2 重启后的恢复必须证明副作用只发生一次

```go
// testkit/crashlab/recovery_crash_test.go
package crashlab_test

import (
    "context"
    "testing"
    "github.com/stretchr/testify/assert"
    "github.com/MoreConsequence/oract/runtime"
    "github.com/MoreConsequence/oract/runtime/core"
    "github.com/MoreConsequence/oract/testkit/crashlab"
)

func TestCrashRecovery_AfterOutboxWriteBeforeAck(t *testing.T) {
    store := setupHermeticPostgres(t)
    crashCtrl := crashlab.NewController(crashlab.BeforeOutboxAck)

    // 不变量：恢复流程对每个 Outbox 意图最多执行一次，重启只补齐未确认的部分
    // 1. 第一阶段：运行 Agent 直至触发崩溃注入点
    assert.Panics(t, func() {
        runAgentWithCrashControl(store, crashCtrl)
    })

    // 2. 第二阶段：模拟节点重启，启动全新 Recovery 引擎
    recoverySupervisor := runtime.NewRecoverySupervisor(store)
    err := recoverySupervisor.RecoverAllPendingRuns(context.Background())
    assert.NoError(t, err)

    // 3. 第三阶段：断言状态机最终一致性
    finalState, _ := store.LoadRunState(context.Background(), "test-run-1")
    assert.Equal(t, core.StatusCompleted, finalState.Status)
    assert.Equal(t, 1, store.CountActualToolExecutions("refund_payment")) // 验证绝未重复执行！
}
```

这段测试分两阶段执行：第一阶段在指定位置崩溃，第二阶段用全新的 Recovery 引擎重放未完成的 Run。断言不看“有没有报错”，而是看最终状态是否为 Completed，以及退款工具的实际执行次数是否恰好为 1。

这里的能力边界需要写清楚：结论只覆盖已埋点的 I/O 间隙。新增持久化边界却没有同步补 Failpoint 时，“断电安全”只是局部结论；未埋点路径上的崩溃，测试既不会触发也不会发现。

## §3 脚本化模型只保证回归确定性，不负责探索未知行为

Agent 测试的另一半成本来自模型本身。直连真实 API 意味着结果受网络、限流与模型版本影响，同一个用例在不同时间可能走出不同轨迹。Scripted Model 用内存伪模型替代真实调用：按预设脚本返回思考链与 ToolCall，整个用例不发起任何外网请求。

```mermaid
sequenceDiagram
    %% 不变量：测试中的模型输出完全由脚本决定，整个用例不发起任何外网请求
    participant Test as CI 测试用例
    participant Runtime as ORACT 运行时
    participant Model as Scripted Model（内存伪模型）

    activate Test
    Test->>Runtime: 发起 Run 请求“分析数据并输出报告”
    activate Runtime
    Runtime->>Model: 发送 Prompt 与上下文
    activate Model
    Note over Model: 按预设脚本返回<br/>思考链与 ToolCall read_file("data.csv")
    Model-->>Runtime: 流式返回 Chunk
    deactivate Model
    Runtime->>Runtime: 执行工具并生成 Receipt
    Runtime->>Model: 回填工具结果
    activate Model
    Note over Model: 按第二轮脚本返回“发现 3 条异常记录”
    Model-->>Runtime: 结束本轮
    deactivate Model
    Runtime-->>Test: Run 收敛完成
    deactivate Runtime
    deactivate Test
```

> **图 3**：测试用例、运行时与脚本化模型之间的消息全部来自内存，没有网络往返。

脚本化的代价是覆盖面：模型只会返回你写下的内容，真实模型的长尾行为不会被发现。因此 Scripted Model 负责回归确定性，不负责探索未知；对未知行为的覆盖要交给独立的评测集，两者在流水线中分工而不是互相替代。

由于消除了网络往返，包含数百个交互场景的套件可以在 30 秒内跑完，也不受 Token 计费与 API 变更影响。

## §4 可靠性证据是带环境边界的产物，不是覆盖率或绿勾

测试的产出不应该只是 CI 的绿色对勾。ORACT 在 `reliabilitylab/` 目录下把每次运行的结果固化成 JSON 报告，字段对应可断言的场景计数，而不是笼统的覆盖率数字。

```json
// 不变量：报告中的每个计数都必须能由同一 Commit 的场景重放复现
{
  "suite": "phase8_distributed_chaos",
  "generated_at": "2026-08-24T08:00:00Z",
  "metrics": {
    "total_scenarios_tested": 150,
    "pass_rate": 1.0,
    "split_brain_preventions": 42,
    "zombie_writes_blocked": 88,
    "idempotent_recovery_success": 150,
    "average_recovery_latency_ms": 12.4
  }
}
```

报告里的每个计数都来自一条确定性用例，可以用同一个 Commit 重放。它证明的是这些场景在该版本下全部通过，不等于系统在未列出的场景下可靠；字段中的恢复延迟是测试环境的观测值，也不能外推为生产 SLO。

证据报告的价值在于可追溯：场景失败时可以定位到具体 Failpoint 与断言，而不是对着一个百分比猜原因。

## 总结与重点回溯

回到前言的问题：崩溃、超时与竞态无法在本地稳定复现，也就无法用常规单测证明。ORACT 的答案不是提高覆盖率，而是把故障变成一等输入——位置由 Failpoint 指定，外部模型由脚本替代，恢复行为由“副作用只发生一次”这类不变量断言。

```text
# 不变量：六项支柱共享同一事件日志状态源，任一支柱的证据都不能脱离日志重放
 ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
 ┃                    ORACT 高可靠 Agent 运行时六大核心支柱                    ┃
 ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
 ┃  1. 不可变内核 (Event Sourcing) : 纯函数 Reducer 状态转移，拒绝内存易变隐式状态 ┃
 ┃  2. 事务性发件箱 (Outbox)       : 意图先行落盘，基于 Idempotency Key 根治重复副作用┃
 ┃  3. 零信任沙箱 (Defense in Depth): Policy 策略评估 + Secret 脱敏 + Bubblewrap 隔离┃
 ┃  4. 确定性回放 (Effect-Free)   : 纯内存时间旅行调试，会话任意节点一键安全 Fork ┃
 ┃  5. 分布式权威 (Database-Time) : 单调租约 + Fencing Token 拦截脑裂与幽灵写     ┃
 ┃  6. 混沌证据 (Reliability Lab) : 0 依赖确定性故障注入，用可重放数据证明可靠性   ┃
 ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
```

> **图 4**：六项支柱共同支撑工业级 Agent 运行时，本篇负责最末一项的证据闭环。

这条链路的适用前提同样明确：故障必须发生在埋点处，副作用必须能被幂等键收敛，脚本必须覆盖真实模型的关键分支。任一条不成立，证据就只能覆盖对应子集，而不能被当作全局保证。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 可靠性证据必须确定且可复现 | 场景不依赖外部凭据与网络 | §1 / §3 | 表 1 / 图 3 |
| 崩溃注入点固定到具体 I/O 间隙 | 新增持久化边界同步补 Failpoint | §2 | 图 2 / Go 切片 |
| 恢复断言检查副作用次数而非仅状态 | 副作用可被幂等键去重 | §2 | Go 切片 |
| 脚本化模型只承担回归不承担探索 | 脚本需覆盖真实模型的关键分支 | §3 | 图 3 |
| 证据报告必须标注环境边界 | 单机延迟不可外推为生产 SLO | §4 | 报告 JSON |

> **表 2**：五条判据覆盖注入、断言、脚本与报告四层，前提失效时证据只覆盖对应子集。

---

## 参考资料与延伸阅读

1. [Chaos Engineering: Building Confidence in System Resilience (O'Reilly)](https://www.oreilly.com/library/view/chaos-engineering/9781492043850/)
2. [ORACT Reliability Lab 与 Chaos 测试源码](https://github.com/MoreConsequence/oract/tree/main/testkit)
3. [Failpoints in Go: Testing Error Paths and Recovery](https://github.com/pingcap/failpoint)
