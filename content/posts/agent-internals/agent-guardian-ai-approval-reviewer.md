---
title: "Coding Agent 自动审批审计器与 TOCTOU 防护原理解析"
description: "基于 openai/codex 源码拆解 Guardian 自动审批审计器的四重工程边界：Fail-Closed 异步裁决管线、ScoreAuthorization 八字段状态重验防 TOCTOU 漂移、路由亲和性零泄漏隔离，以及增量抑制与单次拒签重采样机制。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "Security", "Guardian"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 自动审批审计器与 TOCTOU 防护原理解析

**TL;DR：** `openai/codex` 的 `guardian` 通过四层边界守住自动审批并发安全：独立线程 `decide_approval` 以 `None` 强制回退人类审批（Fail-Closed）；`ScoreAuthorization::is_current` 重算八字段状态防 TOCTOU 漂移；`PendingReviewRouting` 隔离路由亲和性；`ResponseResampling` 抑制增量并在终态拒签时单次重采样。

## 前言

在长链路自动化编码场景下，人工逐条点击确认 `ExecCommand` 或 `ApplyPatch` 会彻底打断开发节奏；但若把所有权限弹窗直接改成静态白名单，又无法应对参数动态拼接与上下文越权风险。

引入独立的 AI 自动审批审计器（Guardian）看似折中，却立刻暴露出两类系统级隐患：其一，审批评估需要异步推理，从「评估通过」到「真正执行」之间存在时间差，线程权限、模型或会话历史随时可能被并发篡改（TOCTOU 漂移）；其二，审计器一旦超时、崩溃或被历史重置打断，绝不能把「无意见」当成「默认放行」。

> **核心命题卡**
> - **核心问题**：异步 AI 自动审批审计器如何在并发排队、历史重置、配置变更与流式输出场景下，同时守住 Fail-Closed 安全底线与低延迟隔离边界？
> - **核心判断**：`codex` 将自动审批拆分为「独立线程 Fail-Closed 裁决」「八字段快照等价校验防 TOCTOU」「粘性路由不落盘隔离」与「终态单次拒签重采样」四层状态机，把安全性锚定在确定性类型边界上而非模型自律。
> - **适用边界**：面向需要自动评估工具调用与权限请求的 Coding Agent 运行时；纯只读对话或无外部工具副作用的沙箱脚本无需引入异步重验与重采样链路。
> - **跳读索引**：Fail-Closed 异步裁决 → §1；八字段防 TOCTOU 校验 → §2；路由亲和性零泄漏 → §3；增量抑制与重采样 → §4；工程代价与取舍 → §5；总结回溯 → §末。

---

## §1 异步审批管线必须守住 Fail-Closed 与计时隔离边界

自动审批器本质上是一个带外部副作用门禁的异步判官。若把审计逻辑直接塞进主 Turn 事件循环，长耗时推理或栈深度异常会拖垮主调度器；若允许「未返回明确反对即放行」，任何通道异常都会演变为权限绕过。

![图 1 · Guardian 异步审批调度与 Fail-Closed 裁决管线](/images/guardian-decision-pipeline.svg)

> **图 1**：`spawn_approval_decision` 将 7 类请求剥离至独立栈大小的工作线程，并在 `decide_approval` 异常、取消或无贡献者时严格返回 `None` 回退人类审批流。

从上图控制流可以看到，`codex-rs/core/src/guardian/decision.rs` 把所有待审动作收敛进 `GuardianApprovalRequest` 枚举，覆盖以下 7 类边界操作：

- **命令与输入执行**：`ExecCommand` 与 `WriteStdin`，管控本地 Shell 进程启动及交互式标准输入注入。
- **文件与工具调用**：`ApplyPatch`、`McpToolCall` 与 `NativeToolCall`，覆盖工作区补丁写入及内外部工具调用。
- **权限与网络边界**：`RequestPermissions` 与 `NetworkAccess`，拦截运行时提权申请与外网出站访问。

在调度层面，`spawn_approval_decision` 并不复用调用方异步任务栈，而是显式派生名为 `"codex-approval-review"`、具备独立栈配额（`THREAD_STACK_SIZE_BYTES`）的工作线程，并通过 `oneshot::Receiver<Option<ReviewDecision>>` 异步回传结果。

为了避免异步清理逻辑拉长工具阻塞的观测延迟，主路径在派发前先调用 `start_review_for_turn` 绑定 `review_timing` 与 `ToolBlockingTimingGuard`。同时，`cancel_when_either` 将 `external_cancel` 与 `history_reset` 合并为联合取消令牌，配合 `_cancel_on_drop` 确保一旦发生会话回滚或历史重置，陈旧的审查线程立即中止。

```rust
// codex-rs/core/src/guardian/decision.rs 核心不变量抽象示意（非完整原文件）
enum GuardianApprovalRequest {
    ExecCommand, WriteStdin, ApplyPatch,
    McpToolCall, NativeToolCall, RequestPermissions, NetworkAccess,
}

// 1. 调度前绑定 ToolBlockingTimingGuard，防止异步收尾污染阻塞延迟归因
// 2. cancel_when_either(external_cancel, history_reset) + _cancel_on_drop 抢占陈旧审查
// 3. spawn_approval_decision 返回 oneshot::Receiver<Option<ReviewDecision>>
match decision {
    Some(decision) => { /* 应用显式 ReviewDecision 裁决 */ }
    None => { /* Fail-Closed：回退至现有用户审批流，绝不隐式放行 */ }
}
```

这里的返回值设计遵循严格的 **Fail-Closed（故障封闭）** 不变量：源码注释明确约定 `"None requests the existing user flow. No contributor is never an implicit allow."`。无论是取消信号触发、模型未给出有效贡献，还是工作线程提前退出，最终都只会落入人类确认流。

---

## §2 八字段快照等价校验阻断异步 TOCTOU 状态漂移

即便审计器给出了明确裁决，异步模型推理的耗时窗口依然是危险的攻击面与竞态源。如果在评估发起（Time-of-Check）到结果生效（Time-of-Use）之间，用户切换了权限模式、修改了环境配置或重置了审查上下文版本，旧评估结论就会成为过期凭证。

![图 2 · ScoreAuthorization 快照捕获与 is_current 防 TOCTOU 漂移校验](/images/guardian-toctou-revalidation.svg)

> **图 2**：`ServingAssessment` 将 `ScoreAuthorization` 直接绑定在工具单元上而无独立缓存，执行前必须通过 `is_current` 重算八字段状态并执行全等比对。

为了消灭跨阶段的状态不一致，`codex-rs/core/src/guardian/score_authorization.rs` 设计了 `ServingAssessment { requires_review: bool, authorization: ScoreAuthorization }` 结构体。它直接随签发它的工具或代码单元共存，不维护独立的全局缓存，从根源上避免缓存失效策略出错。

当异步审批准备落盘生效时，运行时必须先调用 `ScoreAuthorization::is_current(&self, thread: &CodexThread) -> Result<bool>`。该方法基于实时 `thread` 与原始 `self.permissions` 重新计算 `Self::current(thread, &self.permissions)`，再通过 `self == &current` 执行逐字段精确等价校验。

| 校验字段 | 所属字段 / 类型 | 防护的 TOCTOU 漂移场景 |
| --- | --- | --- |
| 权限上下文 | `permissions: PermissionContext` | 审批等待期内沙箱或权限范围被放宽 |
| 线程配置快照 | `settings: ThreadSettingsSnapshot` | 审批规则或自动执行策略在中途被用户更改 |
| 执行环境列表 | `environments: Vec<TurnEnvironmentSelection>` | 目标运行环境切换导致同命令产生不同副作用 |
| 本地授权版本 | `local: GuardianAuthorizationVersion` | 审计器本地策略或授权协议版本发生升级 |
| 上下文修订号 | `review_context_revision: u64` | 对话历史编辑、压缩或回滚导致语义上下文过期 |
| 根线程授权版本 | `root: Option<GuardianAuthorizationVersion>` | 子代理或派生线程的根线程授权版本已发生变更 |
| 根上下文修订号 | `root_review_context_revision: Option<u64>` | 子代理或派生线程的父级上下文已发生分叉变基 |
| 审计模型信息 | `model: Option<Arc<ModelInfo>>` | 底层评估模型热切换导致安全基线不一致 |

> **表 1**：`ScoreAuthorization` 捕获的 8 个安全状态字段及其对应的并发漂移拦截边界。

```rust
// codex-rs/core/src/guardian/score_authorization.rs 核心契约示意
pub struct ScoreAuthorization {
    pub permissions: PermissionContext,
    pub settings: ThreadSettingsSnapshot,
    pub environments: Vec<TurnEnvironmentSelection>,
    pub local: GuardianAuthorizationVersion,
    pub review_context_revision: u64,
    pub root: Option<GuardianAuthorizationVersion>,
    pub root_review_context_revision: Option<u64>,
    pub model: Option<Arc<ModelInfo>>,
}

impl ScoreAuthorization {
    // 必须基于实时 CodexThread 重算全量 8 个字段，仅当结构完全等价时才允许复用评估
    pub fn is_current(&self, thread: &CodexThread) -> Result<bool> {
        let current = Self::current(thread, &self.permissions)?;
        Ok(self == &current)
    }
}
```

只要上述 8 个字段中的任意一项在等待窗口内发生变动，`is_current` 就会返回 `Ok(false)`，原有评分立刻作废。这种「随单元绑定 + 全量重算比对」的机制，比单纯检查单一时间戳或递增版本号更严密。

---

## §3 粘性路由亲和性在单次审查周期内实现零泄漏隔离

自动审批请求在排队和推理重试阶段，通常需要保持后端连接路由的亲和性（Routing Affinity），以维持会话缓存命中或服务端状态连续。然而，这类路由 Cookie 往往携带服务端节点拓扑或会话绑定信息，一旦混入持久化请求元数据或对话历史，就会造成跨轮次污染与凭据泄漏。

在 `codex-rs/core/src/guardian/routing.rs` 中，系统通过 `ParentResponse` 与 `PendingReviewRouting` 两个轻量类型解决了这一矛盾：

- **瞬态亲和载体**：`ParentResponse` 仅保留 `id: String` 与 `routing_affinity: Option<ChatGptRoutingAffinity>`，作为当次审查请求关联父响应的路由锚点。
- **排他生命周期**：`PendingReviewRouting(Option<Arc<ParentResponse>>)` 仅在单次审查的排队与推理重试生命周期内持有该亲和引用，审查结束即随作用域销毁。
- **零序列化落盘**：`routing_affinity` 绝不写入可序列化的请求元数据（serialized request metadata），也绝不注入对话历史记录，彻底切断 Cookie 跨 Turn 持久化或回放泄密的通道。
- **无亲和退化**：当 `routing_affinity` 为 `None`（或 `PendingReviewRouting` 未绑定父响应）时，请求不附加任何亲和钉扎（affinity pin），直接按常规无状态路由调度。

---

## §4 增量缓冲与终态单次拒签重采样平衡体验与成本

当审计器或策略层开启 `selection.reconsider_denials()` 时，模型在输出拒签（Denial）前可能需要一次复核纠正误判的机会。如果直接把未定稿的流式 Token 实时推送给前端，一旦后续触发重采样重写，用户界面就会出现文本闪烁甚至自相矛盾的撤回残影。

![图 3 · ResponseResampling 增量缓冲、工具调用抢占冲刷与单次拒签重采样](/images/guardian-response-resampling.svg)

> **图 3**：`BufferedReview` 在开启拒签复核时拦截流式增量，遇到 `build_tool_call` 则立即冲刷，仅在终态记账完成后允许执行 1 次拒签重采样。

`codex-rs/core/src/guardian/response_resampling.rs` 中的 `ResponseResampling` 与 `BufferedReview` 精确划分了流式缓冲的两条退出路径：

1. **抑制流式增量**：在 `selection.reconsider_denials()` 激活期间，`BufferedReview` 暂存候选输出 `output: Vec<ResponseItem>`，并静默吞掉 `OutputTextDelta`、`ToolCallInputDelta` 与 `ReasoningSummaryDelta` 三类流式增量事件，防止未确认文本提前暴露。
2. **工具调用抢占冲刷**：一旦 `router.build_tool_call` 检测到模型正在生成工具调用，说明当前响应并非单纯的拒签文本回复。系统立即将已缓冲的 `accepted_output` 冲刷（Flush）释放，避免工具执行链路被缓冲器死锁。
3. **先记账、后单次重采样**：当响应正常抵达终态 `finish_response` 时，系统必须先调用 `selection.record_completion` 完成状态与用量记账，随后若判定为终态拒签，才通过 `review.retry_prompt.take()` 消费 `retry_prompt: Option<Arc<Prompt>>` 发起**严格限定 1 次**的重采样。

```rust
// codex-rs/core/src/guardian/response_resampling.rs 核心状态流转示意
struct BufferedReview {
    retry_prompt: Option<Arc<Prompt>>, // 终态拒签时通过 review.retry_prompt.take() 消费一次，阻断无限重试
    output: Vec<ResponseItem>,
}

// 1. 增量阶段：抑制 OutputTextDelta / ToolCallInputDelta / ReasoningSummaryDelta
// 2. 工具分支：router.build_tool_call 命中 -> 立即冲刷 accepted_output
// 3. 终态分支：finish_response -> selection.record_completion 记账 -> review.retry_prompt.take() 单次重采样
```

将 `record_completion` 置于重采样判定之前，保证了即便触发二次生成，首轮消耗的 Token 与完成状态也能准确入账；而 `retry_prompt` 的单次消费约束则防止拒签重采样陷入死循环。

---

## §5 工程代价边界与四层机制失效权衡

任何安全隔离机制都会向运行时注入额外开销与可用性折中。结合上述四模块源码契约，生产接入 Guardian 必须正视四类明确的工程代价：

| 机制选择 | 换取的安全或体验收益 | 付出的工程代价与失效边界 |
| --- | --- | --- |
| 独立 `"codex-approval-review"` 线程 | 隔离主 Turn 栈空间与阻塞归因 | 每次审批需承担 OS 线程调度与 `THREAD_STACK_SIZE_BYTES` 内存开销 |
| `ScoreAuthorization::is_current` 八字段全等校验 | 彻底阻断异步窗口期 TOCTOU 状态漂移 | 在权限、配置或历史高频变更（Churn）下命中率下降，频繁触发作废回退 |
| `PendingReviewRouting` 瞬态亲和隔离 | 保持队列与重试期连接亲和且零落盘泄漏 | 仅绑定单次审查周期，`routing_affinity` 为 `None` 时退化为常规无状态路由 |
| `reconsider_denials` 增量缓冲与单次重采样 | 降低误拒签率且不向前端闪烁半成品文本 | 抑制 Delta 拉长纯文本首字可见延迟（TTFT），终态重采样会触发一次额外模型推理 |

> **表 2**：Guardian 四层机制在稳定性、并发一致性与推理延迟之间的核心工程权衡。

尤其在高频协作或自动化脚本连续修改 `CodexThread` 配置的场景下，`review_context_revision` 与 `settings` 的快速递增会让排队中的 `ScoreAuthorization` 频繁失效。工程上应当将其视为预期内的安全降级——宁可多触发一次人类确认，也绝不放行基于过期上下文的自动裁决。

---

## 总结与重点回溯

Coding Agent 自动审批审计器的可靠性，不取决于模型自身有多「听话」，而取决于运行时是否用确定性边界兜住了异步并发下的每一种失败态。`openai/codex` 通过独立线程与 `None` 回退守住 Fail-Closed 底线，借助八字段 `ScoreAuthorization` 抹平 TOCTOU 窗口，并用瞬态路由引用与单次拒签重采样兼顾了安全洁净与交互体验。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 独立工作线程 + `None` Fail-Closed 回退 | 仅当外层存在人类审批兜底流时成立；取消或无贡献必回退 | §1 | 图 1、`decision.rs` |
| `ToolBlockingTimingGuard` + `cancel_when_either` | 需在派发前绑定计时句柄，否则清理延迟会污染阻塞归因 | §1 | 图 1、`decision.rs` |
| `ScoreAuthorization::is_current` 八字段重验 | 随工具单元共存无独立缓存；高频配置变更下会频繁拒签作废 | §2、§5 | 图 2、表 1、`score_authorization.rs` |
| `PendingReviewRouting` 瞬态亲和隔离 | 仅存活于单次审查重试期，严禁写入请求元数据或对话历史 | §3 | `routing.rs` |
| `BufferedReview` 工具抢占冲刷与单次重采样 | 开启 `reconsider_denials` 时抑制 Delta，以首字延迟换单次纠偏 | §4、§5 | 图 3、表 2、`response_resampling.rs` |

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/guardian/decision.rs`（`spawn_approval_decision`、`decide_approval`、`GuardianApprovalRequest`、`ToolBlockingTimingGuard`、`cancel_when_either` 与 Fail-Closed 契约）。
- **[E-02]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/guardian/score_authorization.rs`（`ScoreAuthorization` 八字段、`is_current` 与 `ServingAssessment`）。
- **[E-03]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/guardian/routing.rs`（`ParentResponse`、`ChatGptRoutingAffinity` 与 `PendingReviewRouting`）。
- **[E-04]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/guardian/response_resampling.rs`（`ResponseResampling`、`BufferedReview`、Delta 抑制、`build_tool_call` 冲刷与单次重采样）。
