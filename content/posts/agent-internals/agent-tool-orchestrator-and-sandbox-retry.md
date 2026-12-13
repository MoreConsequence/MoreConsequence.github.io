---
title: "Coding Agent 工具编排器与沙箱拒绝重试原理解析"
description: "剖析 openai/codex 工具编排器 ToolOrchestrator::run 的三阶段状态机、has_denied_reads 拒读沙箱不变量、延迟网络审批生命周期以及 ApprovalStore 按键粒度缓存机制。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "Sandbox", "Orchestrator"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 工具编排器与沙箱拒绝重试原理解析

**TL;DR：** 沙箱命令被拒后若直接无沙箱重试，会静默放大权限。`openai/codex` 的 `ToolOrchestrator::run` 将执行拆为三阶段门禁：`SandboxErr::Denied` 后强制触发带 `retry_reason` 的二次审查，存在 `has_denied_reads` 时锁定 `initial_attempt` 不降级，并结合 `DeferredNetworkApproval` 与按键粒度 `ApprovalStore` 守住边界。

## 前言

让 Coding Agent 在本地沙箱里跑命令时，最常见的失败不是语法错误，而是沙箱拦截。一次 `cargo test` 需要访问本地缓存目录，或者一次包管理命令需要外网请求，都会在受限沙箱里撞墙。

工程上最直观的补救是“沙箱失败后自动提权重试”。但这会立刻引出权限放大漏洞：用户或 Guardian 审查器最初批准的是“在只读/受限沙箱内执行”，一旦编排器在失败后直接退回无沙箱执行，等于绕过了初次审查的权限边界。

> **核心命题卡**
> - **核心问题**：工具编排器如何在支持沙箱失败后提权重试与会话级审批复用的同时，防止权限在重试阶段被静默放大？
> - **核心判断**：提权重试必须与首次执行在审批语义上物理隔离。`ToolOrchestrator::run` 通过二次审查门禁、`has_denied_reads` 沙箱锁定不变量以及按键拆分的 `ApprovalStore`，把权限边界钉死在每一次执行尝试上。
> - **适用边界**：适用于具备 OS 沙箱、网络代理与自动/人工审批机制的本地 Coding Agent 运行时；无沙箱隔离的纯云端容器或单次无状态函数调用不涉及此类状态机。
> - **跳读索引**：权限放大矛盾 → §1；三阶段状态机与延迟网络审批 → §2；`has_denied_reads` 拒读锁定 → §3；`ApprovalStore` 按键缓存 → §4；工程权衡与演化边界 → §5；总结与重点回溯 → §末。

---

## §1 为什么沙箱提权不能直接沿用首次审批结论

初次审批与失败重试面对的不是同一个权限面。当工具在初次调度时拿到 `ReviewDecision::Approved` 或自动审查放行，审查对象仅包含当前声明的沙箱策略与命令参数。

一旦进程在沙箱中触发权限拒绝（`SandboxErr::Denied`），编排器若想放宽限制再跑一次，原本的审批前提已经失效。正如 `codex-rs/core/src/tools/orchestrator.rs` 顶层不变量所强调的：Guardian 审批只对被审查过的权限范围有效，升级沙箱尝试必须触发对重试的全新审查。

| 风险场景 | 朴素重试策略的失效表现 | `ToolOrchestrator` 的门禁约束 |
| --- | --- | --- |
| 首次自动跳过审批后沙箱被拒 | 直接无沙箱重试，绕过人工/Guardian 审查 | 触发 `SandboxErr::Denied` 后强制走二次 `request_approval` |
| 配置了拒读路径的沙箱被网络/权限拦截 | 降级为 `SandboxType::None` 导致敏感文件可读 | `has_denied_reads` 为 true 时保留 `initial_attempt` |
| 一次审批批准多文件写入 | 整包哈希缓存导致后续修改子集时重复弹窗 | `with_cached_approval` 逐键写入 `ApprovalStore` |

> **表 1**：沙箱重试链路中的三类典型权限与体验失衡问题及其对应门禁约束。

---

## §2 三阶段状态机如何在审批、网络代理与沙箱重试间划定边界

`ToolOrchestrator::run` 接收实现 `ToolRuntime<Rq, Out>` 的工具实例与 `ToolCtx`，将单次工具调用拆解为三个顺序推进、边界清晰的控制阶段。

![图 1 · ToolOrchestrator::run 三阶段状态机与审批重试流](/images/orchestrator-three-phase-fsm.svg)

> **图 1**：`ToolOrchestrator::run` 将初次审批、首次沙箱执行与拒绝重试隔离在三段独立门禁中，确保任何沙箱升级都必须经过二次审查。

在 **Phase 1（审批门禁）** 中，编排器先向工具查询 `ExecApprovalRequirement`，将其收敛为四种分支状态：

- `Forbidden { reason }`：直接短路返回 `Err(ToolError::Rejected(reason))`，不进入沙箱构造。
- `Skip`：仅在 `!strict_auto_review` 成立时跳过 `request_approval`；开启严格自动审查时仍强制送审。
- `NeedsApproval` / `NeedsHumanApproval`：调用 `request_approval` 获取决策并记录 `initial_approval_source`。

在 **Phase 2（首次沙箱执行）** 中，编排器先计算 `has_denied_reads` 与 `sandbox_override_for_first_attempt`。

当 `sandbox_override` 为 `SandboxOverride::EscalatedSandboxWithRestrictions` 时，编排器会调用 `ensure_executor_can_escalate_with_denied_reads` 与 `ensure_native_sandbox`，确保即使需要提权，原生沙箱的拒读边界依然生效。

```rust
// codex-rs/core/src/tools/orchestrator.rs (结构化控制流示意，非逐行原文)
// 不变量 1：strict_auto_review 开启时，即使 Requirement 为 Skip 也不可跳过初次审查
let should_request_approval = match &requirement {
    ExecApprovalRequirement::Forbidden { reason } => return Err(ToolError::Rejected(reason.clone())),
    ExecApprovalRequirement::Skip { .. } => strict_auto_review,
    ExecApprovalRequirement::NeedsApproval { .. }
    | ExecApprovalRequirement::NeedsHumanApproval { .. } => true,
};

// 不变量 2：run_attempt 返回结果与延迟网络审批句柄；若执行出错须立即收尾清理
let (run_result, deferred_network_approval) = Self::run_attempt(
    tool, req, tool_ctx, &initial_attempt, network_approval_spec,
).await;
if run_result.is_err() {
    if let Some(deferred) = deferred_network_approval {
        finish_deferred_network_approval(deferred).await;
    }
}
```

进入 `run_attempt` 时，编排器通过 `begin_network_approval` 申请网络审批上下文，并将 `network_proxy` 与 `network_denial_cancellation_token` 注入 `SandboxAttempt`。

返回值中的 `DeferredNetworkApproval` 用于把网络审批生命周期延续到命令结束；一旦 `run_result.is_err()` 发生，必须立即调用 `finish_deferred_network_approval` 回收状态，避免悬空审批会话泄露。

在 **Phase 3（拒绝重试门禁）** 中，编排器只捕获 `ToolError::Codex(err)` 内的 `CodexErrorDetails::Sandbox(SandboxErr::Denied { output, network_policy_decision })`。在构造重试之前，它必须连续通过三道否决检查：

1. 若 `network_policy_decision.is_some()` 且 `network_approval_context.is_none()`，拒绝重试，防止无上下文的网络策略绕过。
2. 若 `!tool.escalate_on_failure()`，说明工具本身不允许失败提权，直接返回错误。
3. 若 `!tool.wants_no_sandbox_approval(approval_policy)`，仅当处于 `AskForApproval::OnRequest` 且 `allow_on_request_network_prompt` 成立时才允许继续，其余情况全部拦截。

通过上述检查后，编排器携带 `retry_reason` 与 `network_approval_context` 再次调用 `request_approval(tool, action, approval_ctx)`。

只有二次审查放行，才会执行第二次 `Self::run_attempt(...)`，并在结束后上报 `otel.sandbox_outcome(..., "escalated", initial_duration, Some(escalated_duration))`。

---

## §3 拒读沙箱不变量为何在网络重试后仍锁定 initial_attempt

在工程实践中，很多命令第一次失败并不是因为需要读取敏感文件，而是因为网络策略拦截或外围环境受限。如果此时编排器为了“提权重试”而把整套文件沙箱彻底撤掉，就会顺带打开原本被禁止读取的敏感路径。

![图 2 · has_denied_reads 决定重试沙箱是否允许降级为 None](/images/orchestrator-denied-reads-branch.svg)

> **图 2**：`has_denied_reads` 作为布尔不变量把重试路径一分为二，防止网络或常规重试把受限文件沙箱降级为无保护状态。

`ToolOrchestrator` 通过 `file_system_sandbox_policy.has_denied_read_restrictions_for_convention(...)` 计算出 `has_denied_reads`。这个布尔值直接决定了 Phase 3 中 `retry_attempt` 的构造方式：

- **无拒读限制（`!has_denied_reads`）**：编排器在 `ApprovalAction::ExecCommand` 上设置 `SandboxPermissions::RequireEscalated`，并将沙箱选择切换为 `SandboxSelection::Explicit(SandboxType::None)`（即 `sandbox_requested: false`），允许二次尝试在无沙箱环境下运行。
- **存在拒读限制（`has_denied_reads == true`）**：编排器强制保留 `initial_attempt`，绝不降级为 `SandboxType::None`。这意味着哪怕用户在网络审批弹窗中点了放行，二次执行的进程依然被锁在原生文件沙箱内，无法读取被策略禁止的路径。

```rust
// codex-rs/core/src/tools/orchestrator.rs (retry_attempt 构造不变量示意)
// 不变量：存在 denied-read 策略时，禁止将沙箱降级为 SandboxType::None
let retry_attempt = if !has_denied_reads {
    SandboxAttempt {
        local_selection: SandboxSelection::Explicit(SandboxType::None),
        sandbox_requested: false,
        sandbox_exe: None,
        ..initial_attempt
    }
} else {
    // 保留 initial_attempt，确保拒绝读取的文件系统隔离在二次执行中依然生效
    initial_attempt.clone()
};
```

这套分叉设计把“文件机密性边界”与“命令/网络可用性重试”彻底解耦。即便用户或策略允许对失败命令做网络放行，敏感目录的读取权限也不会成为连带牺牲品。

---

## §4 按键粒度审批缓存如何避免多文件局部修改反复弹窗

如果每次工具调用都要求用户或 Guardian 重新审批，高频文件操作会迅速拖垮交互体验。但如果直接按“整次请求的参数摘要”做缓存，在多文件补丁场景下又会出现高命中率陷阱：用户刚刚批准了修改 `[file_A, file_B]`，下一轮 Agent 只修改 `[file_A]` 时，整包哈希不匹配，系统只能再次弹窗。

![图 3 · with_cached_approval 按键粒度缓存与子集命中机制](/images/orchestrator-approval-store-cache.svg)

> **图 3**：`with_cached_approval` 在写入时将多键审批拆解为单键条目存入 `ApprovalStore`，使后续针对任意文件子集的请求直接命中缓存。

`codex-rs/core/src/tools/sandboxing.rs` 中的 `ApprovalStore` 用极简结构解决了这个问题。它内部维护一个 `map: HashMap<String, ReviewDecision>`，将每个待审批键通过 `serde_json::to_string` 序列化为规范化字符串。

`with_cached_approval(services, tool_name, keys, fetch)` 的判定与回填遵循两条不变量：

1. **全键命中才放行**：查询 `services.tool_approvals` 时，必须满足 `keys.iter().all(...)` 全部对应 `ReviewDecision::ApprovedForSession`，才会跳过 `fetch` 直接返回。只要有任意一个新文件不在缓存中，就必须触发 `fetch` 审查。
2. **逐键独立落表**：当 `fetch` 返回新的 `ApprovedForSession` 时，编排器不是把 `keys` 打包成一条联合记录，而是遍历 `keys` 将每个键分别写入 `HashMap`。因此，批准 `apply_patch` 修改 `[file_A, file_B]` 后，后续仅涉及 `[file_A]` 或 `[file_B]` 的子集请求都会命中全键检查，无需再次打扰用户。

```rust
// codex-rs/core/src/tools/sandboxing.rs (按键缓存不变量示意)
async fn with_cached_approval(services, tool_name, keys, fetch) {
    // 不变量 1：只有 keys 全部在 services.tool_approvals 中命中会话级批准，才跳过 fetch()
    let all_approved = keys.iter().all(|k| {
        let key = serde_json::to_string(k)?;
        services.tool_approvals.get(&key) == Some(&ReviewDecision::ApprovedForSession)
    });
    if all_approved {
        return Ok(ReviewDecision::ApprovedForSession);
    }
    let decision = fetch().await?;
    // 不变量 2：获批后逐键写入 ApprovalStore，保证后续针对任意子集的调用可直接命中缓存
    if decision == ReviewDecision::ApprovedForSession {
        for k in keys {
            let key = serde_json::to_string(k)?;
            services.tool_approvals.insert(key, ReviewDecision::ApprovedForSession);
        }
    }
    Ok(decision)
}
```

---

## §5 为什么三道安全不变量必然带来审查摩擦与缓存生命周期债务

`ToolOrchestrator` 的每一道安全不变量，都对应着明确的运行时成本或体验代价。理解这些权衡边界，是评估或复用这套编排模式的前提：

| 设计决策 | 获得的安全性 / 体验收益 | 付出的工程代价与失效边界 |
| --- | --- | --- |
| `SandboxErr::Denied` 强制二次 `request_approval` | 杜绝受限沙箱审批被静默放大为无沙箱权限 | 每次提权重试增加一轮同步审查延迟与用户确认摩擦；长链路批处理任务需承受额外中断 |
| `has_denied_reads` 锁定 `initial_attempt` | 网络或常规重试不会意外暴露禁止读取的敏感路径 | 当工具确实需要读取被拒路径之外的全局环境时，因无法降级为 `SandboxType::None` 而仍可能失败 |
| `ApprovalStore` 按键粒度缓存 `ApprovedForSession` | `apply_patch` 等多文件操作的子集复用免重复弹窗 | `HashMap<String, ReviewDecision>` 在超长会话中单调增长且缺乏自动失效机制，权限收紧后需重置会话存储 |

> **表 2**：`ToolOrchestrator` 与 `ApprovalStore` 三项核心机制的工程权衡矩阵。

在跨平台部署时，这套模型还依赖底层 `ensure_native_sandbox` 与 `ensure_executor_can_escalate_with_denied_reads` 的真实可用性。如果宿主机执行器不支持在保留拒读规则的前提下执行提权，编排器会在 Phase 2 直接拦截，而不会冒险放行半吊子隔离。

---

## 总结与重点回溯

**核心设计法则：沙箱提权不是“失败后的自动兜底”，而是一次权限边界发生变化的新请求——编排器必须在状态机层面强制重审、锁定拒读边界，并把缓存复用严格限定在已批准的原子键集合内。**

围绕 `ToolOrchestrator::run` 与 `ApprovalStore` 的核心工程判据，可以通过下表快速反查正文对应章节与源码锚点：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码文件 |
| --- | --- | --- | --- |
| 三阶段状态机隔离首次执行与提权重试 | `strict_auto_review` 开启时 `Skip` 仍须送审；`Forbidden` 直接拒绝 | §2 | 图 1、`orchestrator.rs` |
| `DeferredNetworkApproval` 异常立即回收 | `run_result.is_err()` 触发 `finish_deferred_network_approval`，防悬空上下文 | §2 | 图 1、`orchestrator.rs` |
| `SandboxErr::Denied` 重试三道门禁 | 校验 `network_policy_decision`、`escalate_on_failure` 与 `approval_policy` | §2 | 图 1、`orchestrator.rs` |
| `has_denied_reads` 锁定 `initial_attempt` | 为 true 时禁止降级为 `SandboxType::None`，网络重试亦不豁免 | §3 | 图 2、`orchestrator.rs` |
| `with_cached_approval` 逐键写入会话缓存 | 全键命中才跳过 `fetch`；长会话需关注会话级 `HashMap` 生命周期 | §4、§5 | 图 3、`sandboxing.rs` |

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tools/orchestrator.rs`（`ToolOrchestrator::run` 三阶段流转、`ExecApprovalRequirement`、`strict_auto_review`、`has_denied_reads`、`begin_network_approval` / `DeferredNetworkApproval`、`SandboxErr::Denied` 重试门禁与 `otel.sandbox_outcome`）。
- **[E-02]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tools/sandboxing.rs`（`ApprovalStore`、`serde_json::to_string` 键序列化与 `with_cached_approval` 逐键缓存回填）。
