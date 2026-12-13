---
title: "MCP 工具进程的能力边界不在审批弹窗"
description: "MCP 工具调用可以每笔都过人工审批，而执行调用的 server 进程仍以宿主权限运行：审批约束调用流，不约束进程能读写什么。本文逐行核证 Pi 与 Codex 的 MCP stdio 启动路径——Pi 默认全量继承宿主环境，Codex 收窄为 Unix 11 项 env 白名单（Windows 23 项）；两条路径都不给 server 进程接沙箱，本地 stdio 无沙箱参数位，executor 路径显式写 sandbox: None。与策略相关的沾边通道，只有 server 主动声明的两类 _meta，执行与否由 server 决定。评估 Agent 安全边界，看工具进程的生成路径，而不是确认弹窗的数量。"
publishedAt: "2026-12-01"
updatedAt: "2026-12-06"
tags: ["Agent", "MCP", "安全", "沙箱", "进程边界", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# MCP 工具进程的能力边界不在审批弹窗

## 前言

Agent 安全讨论里最常见的误判，是把审批策略当成隔离边界：直觉以为每次调用都要人工确认，工具就出不了事。

本文核证 Pi 与 Codex 的 MCP 启动路径后得出相反结论：Pi 子进程默认全量继承宿主环境且无沙箱钩子；Codex 虽有完整审批管线，server 进程仍不进沙箱栈，能力收窄只落在 Unix 11 项（Windows 23 项）env 白名单与 Unix 描述符白名单上。[E-01][E-03][E-04][E-05]

| 正交维度 | 约束对象 | Pi @1402973 | Codex @42248f5 |
| --- | --- | --- | --- |
| 调用流审批 | 单次工具调用 | `beforeToolCall` dispatcher 默认装，需扩展注册拦截 | 内置 `ApprovalAction::McpToolCall` 逐笔审批 |
| 进程边界隔离 | server 进程能力 | 无沙箱钩子，默认全量继承 `process.env` | 本地与 executor 均无沙箱，仅收窄 env 与 Unix 描述符 |

> **表 0**：审批与隔离两条正交轴在 Pi 与 Codex 上的落点对照——调用流投入与进程边界投入完全不成比例。[E-01][E-03][E-04][E-05][E-08][E-15]

两条路径落到同一个判据：审批约束「模型能发起哪次调用」，隔离约束「这次调用的进程能读写什么」。评估一个 Agent 的真实能力边界，看它怎么生成工具进程，不要数它的确认弹窗。

**TL;DR：** 审批与隔离正交：审批约束「模型能发起哪次调用」，隔离约束「承载执行的那个进程能读写什么」，两者不能互相推导，投入可以完全不成比例。Pi 与 Codex 都在调用流上留了审批接点，却都不给 MCP server 进程接沙箱——本地 stdio 没有沙箱参数位，executor 路径显式写 `sandbox: None`；env 这一面两家方向相反，Pi 默认全量继承，Codex 收窄为 Unix 11 项白名单。评估 Agent 的真实能力边界，看它怎么生成工具进程，不要数确认弹窗。

> **核心命题卡**
> - **核心问题**：MCP 工具调用的审批策略与执行该调用的 server 进程能力之间，是什么关系？
> - **核心判断（Pi 侧）**：`beforeToolCall` dispatcher 启动即装，但默认没有审批 handler——内置 MCP 扩展注册的 `tool_call` handler 只等待 server 就绪，审批需 `permission-gate` 一类扩展注册；env 默认全量继承宿主 `process.env`，生成路径上没有任何沙箱钩子。
> - **核心判断（Codex 侧）**：内置 `ApprovalAction` 管线逐笔审批；env 从 Unix 11 项（Windows 23 项）白名单出发，外加 Unix 描述符白名单；MCP server 进程同样不接沙箱。
> - **最反直觉的一条**：Codex 沙箱基建齐全（`linux-sandbox` 等 crate），但它的接入面是本文核验的 shell/exec 路径，MCP server 进程不在其中；execpolicy 的「最严胜出」只约束审批判定，同样不覆盖 MCP 进程。与策略沾边的只有 server 主动声明的两类 `_meta` 通道，执行与否由 server 决定；shell/exec 以外的工具路径本文未穷尽。
> - **适用边界**：本地 stdio MCP server；executor 路径的 `sandbox: None` 语义可能由 executor 侧另补，本文不覆盖。Pi 的「全量继承」须带默认值限定（`inheritEnv: false` 可关）；两类 `_meta` 都是协作约定，不是宿主强制。

> **跳读索引**：正交模型 → §1；Pi 路径 → §2；Codex 路径与 env → §3；execpolicy 范围 → §4；威胁对照 → §5；判据与失效边界 → §6；表 3 索引 → 总结与重点回溯。

## §1 审批管住的是调用流，进程边界管住的是能力，两者互不替代

先把两个维度定义清楚。审批是调用流上的同步检查点：模型每次发起工具调用，宿主可以在执行前拦截、放行或修改，它的作用对象是「这一次调用」。隔离是进程边界上的能力约束：进程能读哪些文件、访问哪些网络、拿到哪些环境变量，它的作用对象是「承载执行的那个进程」。调用可以一笔一笔过闸，进程却是一个持续持有能力的主体。

两个维度不能互相推导。审批通过只说明「用户允许模型发起这次调用」，不说明「进程执行时的能力被裁剪过」；反过来，进程被沙箱包住也不说明调用经过了审批。

MCP 规范的安全最佳实践把这件事说得很直白，风险项原文是 "Arbitrary code execution. Attackers can execute any command with MCP client privileges."。

对应的缓解建议是 "Warn that MCP servers run with the same privileges as the client" 与 "Execute MCP server commands in a sandboxed environment with minimal default privileges"。

注意沙箱在这里的强制级别是 SHOULD 而不是 MUST：建议执行，不强制，不做的理由成立就不算违规。[E-09]

也就是说，「同权限运行」在规范层面不是被禁止的状态，只是被建议改进的默认。[E-09] 这里的「同权限」以宿主进程自身的有效权限边界为参照：宿主若跑在外部沙箱（nono、容器、OS sandbox）里，MCP 子进程继承的是那层边界，而不是裸主机用户权限（§2 有 Pi 在 nono 内运行的代码旁证，§6 展开这条边界）。

两个 harness 都把检查点放在调用流上，这个方向并不偶然，背后是两种机制的边际成本结构。审批复用调用流上已有的检查点：一次人工确认换来一条调用级判定，覆盖成本随调用数增长；隔离则要求宿主维护平台相关的沙箱栈，并消化它带来的兼容性问题——文件描述符继承、路径映射、网络代理转发，覆盖成本随平台数与维护负担增长。

### 会话记忆与持久批准：摊销的是确认次数，不是判定粒度

审批成本不是严格线性，但两种记忆的机制不同：`allow_session_remember` 与 `allow_persistent_approval` 两个开关来自同一个 `McpToolCall` 变体（`approvals.rs:L119-L143`），生效路径分开。

会话记忆在生成审批动作前查表：`mcp_tool_call.rs:L1746-L1758` 用 `session_approval_key` 调 `mcp_tool_approval_is_remembered`，命中即返回 `Remembered`，整个查询受 `!strict_auto_review` 门控，严格自动复审下不复用会话决定。

持久批准不走查表：审批动作里只有一个布尔位 `allow_persistent_approval`（L1788，由 `policy.allow_persistent` 派生），`McpToolApprovalKey` 本体留在调用栈里，决定落盘时随 `apply_mcp_tool_approval_decision`（L2634，L572 调用）传入，用来定位要改写的配置项。

用户选择 `ApprovedMcpPolicyAmendment` 后，`maybe_persist_mcp_tool_approval`（调用点 L2647-L2650，函数定义 L2664；三个 persist 分支函数定义在 L2699/L2733/L2777，各自的 `.apply()` 在 L2715/L2758/L2793）把该工具的 `approval_mode` 写成 `approve`。[E-08]

写入位置按 server 来源分三处：Apps 连接器写在 `apps.<connector>.tools` 下（L2711-L2713），插件内的 server 写在 `plugins.<id>.mcp_servers` 下（L2754-L2756），自定义 server 写在 `mcp_servers` 下（L2783-L2794）；随后 `reload_user_config_layer` 重载配置（L2696）。[E-08]

两种机制摊销的都是人工确认次数，不是判定对象的粒度：检查点仍然逐调用判定，复用的只是判定结果；持久批准还把一次人工决定写进了配置文件，跨会话生效。

MCP 规范的强制级别与这个成本结构一致：支持一键配置的客户端连接新本地 server 前必须展示同意对话框（MUST），进程沙箱写成 SHOULD——强制点放在便宜且普遍有效的地方，贵的地方留给实现方自愿。这是一种与文本一致的解读，规范本身没有自述这个理由。[E-09] 后文两个实现的路径会反复验证这个排序：审批做得越细的地方，恰恰是隔离缺席的地方。

成本结构本身要标注证据等级：这是本文的解释性推断，不是维护者记录——两个仓库都没有文档写明「因为审批便宜，所以先做审批」。它可证伪：若维护者在 issue 或设计文档里只把沙箱缺位归因于排期、完全不提成本结构，这个解释就该撤回；§3 的双因解释给出同一形式的检验条件。

成本结构还解释了两种机制在拓扑上的不对称。审批天然有一个单点：调用循环里插一个钩子，所有调用都被覆盖，Pi 的 `beforeToolCall`（示例扩展在同一位置用 `tool_call` 事件拦截）、Codex 的 `ApprovalAction` 分发都是这一个点。[E-08][E-15] 隔离没有对应的单点——能力在进程的每次系统调用处被消费，约束必须在进程外围包一圈。这条不对称落到两个可观察的面上：

- **覆盖形态**：审批是单点；隔离是圈层，实现随平台变化——Unix 用 namespaces 与 MAC 策略，Windows 用 AppContainer 等 capability sandbox，macOS 有独立的 sandbox profile 格式。Job Object 属于进程树与生命周期容纳，不算能力隔离（§3 按这个口径展开）。
- **失效形态**：审批失效多了一次不该发生的调用；隔离失效则是进程按宿主权限运行，爆炸半径可达宿主可及的文件、网络与凭据。

单点机制容易做对，圈层机制容易做漏。两个仓库在「审批接点先行、隔离留空」上的收敛，正是这种难度差在工程决策里的投影：审批接点各自现成（Pi 由扩展注册、Codex 内建管线），沙箱一侧却是同一处缺席——MCP 进程的生成路径上没有沙箱槽位（§2、§3 逐行核对）。

正交模型还有一个推论要先立起来：两个维度上的投入可以完全不成比例而不构成矛盾。一个实现可以给调用流装上五层确认，同时让工具进程以宿主权限运行——预算全部花在可审计性上，这可以是理性选择。是否合理要分两本账看：审批账问「恶意调用能不能被拦下」，隔离账问「合法调用的进程能造成多大破坏」。表 2 按场景逐条对账。

Codex 侧的审批面可以逐行确认。`ApprovalAction` 枚举为 MCP 工具调用单设了一个变体，携带完整的调用元数据：

```rust
// openai/codex @ 42248f5: codex-rs/core/src/tools/approvals.rs:L119-L143（节选）
    McpToolCall {
        // 调用标识与目标工具
        id: String,
        environment_id: String,
        server: String,
        #[serde(skip_serializing)]
        server_key: codex_mcp::McpServerKey,
        tool_name: String,
        arguments: Option<serde_json::Value>,
        // 连接器与工具展示信息
        connector_id: Option<String>,
        connector_name: Option<String>,
        connector_description: Option<String>,
        connected_account_email: Option<String>,
        tool_title: Option<String>,
        tool_description: Option<String>,
        annotations: Option<crate::guardian::GuardianMcpAnnotations>,
        #[serde(skip_serializing)]
        hook_tool_name: HookToolName,
        // 审批策略与记忆开关
        approval_policy: AskForApproval,
        reviewer: ApprovalsReviewer,
        approval_mode: AppToolApproval,
        allow_session_remember: bool,
        allow_persistent_approval: bool,
        // 仅路由给 Guardian 审查器，不参与 spawn
        #[serde(skip_serializing)]
        prompt_permissions: Option<(String, Arc<codex_file_system::FileSystemSandboxContext>)>,
```

这个变体在分发处接到 `request_mcp_tool_user_approval`（`approvals.rs:L940-L947`），把 server 名、工具名、参数、注解一并交给审批管线。[E-08]

字段分四组：

- 调用标识：`id`、`environment_id`、`server`、`server_key`、`tool_name`、`hook_tool_name`、`arguments`——「哪一次调用、发往哪个执行环境、带了什么参数」；
- 工具与连接器描述：`connector_id`、`connector_name`、`connector_description`、`connected_account_email`（仅 Codex Apps 连接器场景填充）、`tool_title`、`tool_description`、`annotations`——「这个工具挂在哪家连接器、用哪个账号、声明了哪些注解」；
- 审批策略：`approval_policy`、`reviewer`、`approval_mode`、`allow_session_remember`、`allow_persistent_approval`——「这次调用走哪条审批策略」；
- 内部路由：`prompt_permissions`——只供 Guardian 审查器使用，下一段展开。

四组都没有回答「本地 server 进程是怎么生成的、受什么约束」。唯一带沙箱字样的 `prompt_permissions` 看似相关，实际只服务 Guardian 审查器：

- 它携带 `(environment_id, FileSystemSandboxContext)`，分发时被路由进 `GuardianApprovalRequest::McpToolCall`（`approvals.rs:L406-L420`），供 Guardian 计算 owner permissions 并判断是否需要同步复审（`guardian/decision.rs:L120-L146`、`guardian/permissions.rs:L29-L63`）。
- 它与 `server_key`、`hook_tool_name` 都标注了 `#[serde(skip_serializing)]`：不进入序列化后的审批动作，也不是 spawn 参数。

审批元数据里确实有与环境相关的信息：`capture_environment_permissions` 对 `McpPermissionSource::Environment` 捕获 `(environment_id, FileSystemSandboxContext)`，对 `Thread` 返回 `None`（`core/src/mcp_tool_call.rs:L1380-L1390`）。

但它描述的是调用所指向的执行环境，不是本地 stdio 进程的生成参数——在 environment 场景之外，这条线索为 `None`。审批元数据可以携带环境级沙箱上下文，却不会改变 `start()` 或 `build_command` 的进程构造。[E-08]

正交关系还差一条方向性限定：审批不能增加隔离，却能解除隔离。Codex 的 shell 路径在沙箱拒绝命令后（`tool.escalate_on_failure()`，`tools/orchestrator.rs:L436`），若审批策略允许，会以 `build_denial_reason_from_output` 给出的 "command failed; retry without sandbox?"（L661-L665）为理由请求批准。

构造升级审批动作时就把 `sandbox_permissions` 置为 `SandboxPermissions::RequireEscalated`、清空 `additional_permissions`（L516-L526），批准后按该权限重试。

审批在进程边界上的耦合因此是单向的：它不提供隔离，只充当解除隔离的授权通道；MCP 调用连这条通道都没有——本地 stdio 路径没有沙箱可解除，executor 路径的 `sandbox` 本来就是 `None`（§3）。[E-16] 下面两节分别看两个实现的生成路径。

## §2 Pi 的 MCP 子进程默认继承全部环境变量，生成路径上没有任何沙箱钩子

Pi 的 MCP stdio 传输是一个 200 余行的独立文件，启动逻辑集中在 `start()`。它的环境变量合并策略紧跟在启动守卫之后，默认分支显式展开宿主环境（L91-L94）：

```ts
// badlogic/pi-mono @ 1402973: packages/mcp/src/transports/stdio.ts:L90-L105（节选）
	async start(): Promise<void> {
		if (this.started) throw new Error("MCP stdio transport already started");
		if (this.closed) throw new McpConnectionClosedError();
		this.started = true;
		// 默认全量继承宿主 process.env，仅在 inheritEnv === false 时收窄
		const env = this.options.inheritEnv === false ? { ...this.options.env } : { ...process.env, ...this.options.env };
		// 直接调用 crossSpawn 启动子进程，参数表无任何沙箱槽位
		const child = crossSpawn(this.options.command, this.options.args ?? [], {
			cwd: this.options.cwd,
			env,
			stdio: ["pipe", "pipe", this.options.stderr === "inherit" ? "inherit" : "pipe"],
			windowsHide: true,
			// Own process group, so closing the transport can terminate the server's children too.
			detached: USE_PROCESS_GROUPS,
		});
		this.child = child;
		const pid = child.pid;
		if (USE_PROCESS_GROUPS && pid !== undefined) {
```

三处细节逐个读：

- **env 合并（L94）**：`inheritEnv === false` 才走收窄分支，`inheritEnv` 未设置（默认 `undefined`）时走 `{ ...process.env, ...this.options.env }`——宿主环境全量展开，MCP 配置的 env 再覆盖同名项。这意味着 server 进程拿到的变量集合与宿主 Agent 进程相同：API 密钥、云凭据、内网地址，只要宿主进程有，server 进程就有。[E-01]
- **生成参数（L95-L102）**：`crossSpawn` 直接构造子进程，只有 `cwd`、`env`、`stdio`、`windowsHide`、`detached` 五类参数，全部服务于协议通道与进程管理，没有一项服务于能力裁剪。`stdio` 三根管道是 JSON-RPC 的载体；`detached` 让子进程独立成组，这是生命周期管理，不是隔离。
- **生命周期常量（L7-L10）**：这个文件对生命周期的处理相当认真，认真到可以排除「工程疏忽」这个解释——stderr 缓冲上限 `DEFAULT_MAX_STDERR_BYTES = 64 * 1024`、关闭超时 `DEFAULT_CLOSE_TIMEOUT_MS = 2_000`、stdin 关闭宽限 `STDIN_CLOSE_GRACE_MS = 500`。[E-02]

`killProcessTree` 用负 pid 杀整个进程组，注释写明这是为了让 `npx`、`uvx` 这类包装器不留孤儿；`close()` 按「关 stdin → SIGTERM → SIGKILL」逐级升级。设计者把边界画在「协议正确性与进程回收」上，能力约束不在其中——这是取舍，不是漏写。

旁证来自代码结构本身。Pi monorepo 的顶层包集合是 `agent`、`ai`、`chord`、`codemode`、`coding-agent`、`durable`、`env`、`evals`、`mcp`、`telemetry`、`tui`，没有名字叫 sandbox 的包；但「没有 sandbox 包」不等于没有沙箱代码，逐个看三种相关代码的包裹对象：

- `packages/codemode`：QuickJS 编译到 WebAssembly 的脚本沙箱，README 原文 "Runs model-written JavaScript in a QuickJS VM (compiled to WebAssembly) where the only capability is calling injected tools"；按运行环境分 `CodemodeSandbox`（Node/Bun，worker 线程）、`RemoteCodemodeSandbox`（Cloudflare Workers）、`InlineCodemodeSandbox`（调用线程）三类（README:L3-L14，`src/index.ts:L12-L34`，远端导出在 L31）。它约束的是模型写的 JavaScript 能调用哪些注入工具，不是 MCP server 进程能读写什么；MCP stdio 传输没有使用它。[E-12]
- `packages/coding-agent/examples/extensions/sandbox/index.ts`：示例扩展，用 `@anthropic-ai/sandbox-runtime`（macOS sandbox-exec、Linux bubblewrap）包裹 **bash 工具**的命令执行，替换内置 bash 工具，作用于命令执行一侧，不触碰 MCP 传输层的进程生成。[E-12]
- `packages/coding-agent/src/bun/restore-sandbox-env.ts`：Pi 自身运行在外部沙箱（如 nono）里时，Bun 编译二进制的 env 恢复。它同时是宿主外部沙箱的实证：Pi 可以在 nono 一类外部沙箱内运行，此时 MCP 子进程的「同权限」继承的是外层沙箱边界，而不是裸主机（§6 展开）。[E-12]

三类代码的共同点是位置：没有一类出现在 `packages/mcp/src/transports/stdio.ts` 的 `start()` 里。

对照 Codex 的 crate 清单——`linux-sandbox`、`windows-sandbox-rs`、`windows-sandbox-service`、`sandboxing`、`mxc-sandbox`、`network-proxy`、`process-hardening`——两个仓库在「给命令或脚本做沙箱」上的投入是平台栈与内嵌运行时的差距，在「MCP server 进程是否接入沙箱」上的答案一致：没有。[E-11]

进程边界的另一半是关闭路径，它同样只做生命周期管理：

```ts
// badlogic/pi-mono @ 1402973: packages/mcp/src/transports/stdio.ts:L152-L179（节选）
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		const child = this.child;
		if (!child) {
			this.emitClose();
			return;
		}
		if (child.exitCode !== null || child.signalCode !== null) {
			child.stdin?.end();
			return;
		}
		// 三级退出：先关 stdin，超时后依次升级 SIGTERM 与 SIGKILL 杀进程树
		// Shutdown per the spec: close stdin and let the server exit, then SIGTERM, then SIGKILL.
		const closeTimeoutMs = this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
		await new Promise<void>((resolve) => {
			const timers: ReturnType<typeof setTimeout>[] = [];
			child.once("close", () => {
				for (const timer of timers) clearTimeout(timer);
				// Children of the server that ignored stdin closing would otherwise outlive it.
				killProcessTree(child, "SIGTERM");
				resolve();
			});
			const grace = Math.min(STDIN_CLOSE_GRACE_MS, closeTimeoutMs);
			timers.push(setTimeout(() => killProcessTree(child, "SIGTERM"), grace));
			timers.push(setTimeout(() => killProcessTree(child, "SIGKILL"), grace + closeTimeoutMs));
			child.stdin?.end();
		});
	}
```

三级退出（关 stdin → SIGTERM → SIGKILL）加进程组杀树，加上模块顶层的退出钩子——`process.once("exit", ...)` 遍历存活进程组补一轮 SIGTERM，防止宿主异常退出时 server 残留。[E-02] 这套代码对「进程会不会留下」考虑到了第三层，对「进程能做什么」一层都没有。

资源上限同样只出现在协议侧：单条 JSON-RPC 消息的硬上限是 16 MiB（`DEFAULT_MAX_MESSAGE_BYTES`，`transports/transport.ts:L3`），stderr 缓冲上限 64 KiB（`stdio.ts:L7`）——两者都是协议层的常量约束，不是「能力不被滥用」的约束。[E-01][E-02] Pi 的安全边界到此完整：协议层有界，能力层无界。

跨平台细节进一步支持这个判断。Windows 分支没有进程组可用，`killProcessTree` 直接调 `taskkill /pid <pid> /T /F`。

注释解释了原因："Windows has no graceful signals, and cross-spawn runs `.cmd` shims through cmd.exe; killing only that would leave the server running"——`.cmd` 垫片经过 cmd.exe 转发，只杀垫片进程会漏掉真正的 server。[E-02]

设计者对「进程回收」这条线的理解深到平台差异层面；同一份代码里找不到对「能力裁剪」的对应投入。深浅对比本身就是取舍的证据：进程机制的预算全花在了生命周期上。

这个结构放在沙箱讨论里有一个直接的应用：如果宿主想给某个 MCP server 加隔离，Pi 的传输层没有一等公民的沙箱参数——`crossSpawn` 的选项表里没有 sandbox 槽位。配置层仍有一条现成路径：`StdioTransportOptions.command` 是任意字符串，把 command 设为平台包装器（`sandbox-exec`、`bwrap` 一类）就能在进程外部套上隔离，不必改 `start()`。

代价是隔离语义由包装器决定、按 server 逐个配置、不随宿主策略传播，server 内部再派生的子进程是否被覆盖也取决于包装器；要做成一等公民，才需要换 spawn 后端或在 `start()` 里插入包装层。[E-01]

Codex 的对照见 §3：本地 stdio 的命令构造没有沙箱参数位，executor 路径的 `ExecParams.sandbox` 有类型、有位置，只是被填了 `None`。[E-03][E-04]

## §3 Codex 的两条路径：本地 stdio 收紧 env 白名单，executor 路径显式写 sandbox: None

![图 1 · Pi 与 Codex 的 MCP stdio 启动路径对照](/images/mcp-process-sandbox-boundary-fig-1.svg)

> **图 1**：两条生成路径都没有沙箱槽位；executor 的 `ExecParams { sandbox: None }` 是命题卡所称最反直觉的证据；env 一宽一窄只是表层分歧，不是能力边界。

Codex 的本地 stdio 启动路径在 `stdio_server_launcher.rs` 的 `launch_server` 里。环境变量先经过 `create_env_for_mcp_server` 收窄，再构造命令：

```rust
// openai/codex @ 42248f5: codex-rs/rmcp-client/src/stdio_server_launcher.rs:L471-L482
        let build_command = || {
            let mut command = Command::new(&resolved_program);
            command.current_dir(&cwd).envs(&envs).args(&args); // 仅设置工作目录、收窄后 env 与参数，无沙箱参数位
            command.process_mode(ProcessMode::NewGroup);       // 独立进程组用于宿主退出时成组回收
            // MCP uses only stdio; select Explicit to exclude unrelated
            // orchestrator descriptors from the server and commands it launches.
            // Descriptor allowlisting is Unix-only. Windows can still inherit unrelated
            // handles and needs a handle allowlist in the shared spawn backend.
            #[cfg(unix)]
            command.descriptor_policy(DescriptorPolicy::Explicit); // Unix 显式描述符白名单，防止句柄泄漏
            command
        };
```

这段命令构造与 Pi 的 `crossSpawn` 同层：设工作目录、环境、参数，加进程组与描述符策略。`DescriptorPolicy::Explicit` 是 Unix 下最接近能力约束的一行——文件描述符白名单，防止 server 继承 orchestrator 的无关句柄——但描述符不是文件系统，更不是网络；路径上没有出现任何沙箱策略参数。[E-03]

这里的「没有沙箱参数位」限定在默认生成路径上：`program` 本身来自配置（L456-L469，经 `program_resolver::resolve` 解析），与 Pi 的 `command` 字符串同构——把 program 或 args 指向平台包装器，同样能在进程外部套上隔离；缺的是一等公民的沙箱槽位，不是外部包裹的可能性。

Windows 上这条路径多了一层进程容纳机制（失败即降级）：`codex_utils_pty::JobObject::create_without_breakaway()` 创建 Job Object，先挂起式 spawn 再 `assign_and_resume_process` 把 server 塞进 job。

创建失败时降级为无 job 启动，并打日志 "Windows MCP process job containment unavailable"；分配失败同样降级重试："Windows MCP process job containment failed; retrying without it"。[E-03]

但 Job Object 的职责与 Pi 的进程组同构——进程树容纳，保证关闭宿主时 server 树一起退场；job 里的进程照常读写文件系统与网络，能力面不在其中。

Unix 与 Windows 各用一套平台机制做同一件生命周期的事，两套机制都不触碰能力面——跨平台行为的一致性恰好说明这是设计立场，不是平台限制。

executor（远程执行）路径把这一点写得更显眼。它构造 `ExecParams` 时为每个执行参数逐一赋值，其中沙箱位是显式的 `None`：

```rust
// openai/codex @ 42248f5: codex-rs/rmcp-client/src/stdio_server_launcher.rs:L931-L947（节选）
        let started = exec_backend
            .start(ExecParams {
                metadata: Default::default(),
                process_id,
                argv,
                cwd,
                shell_snapshot: None,
                // 远程路径只转发 MCP 配置显式点名的环境变量
                env_policy: Some(Self::remote_env_policy(&remote_env_vars, &env)),
                env,
                tty: false,
                pipe_stdin: true,
                arg0: None,
                sandbox: None,                  // 显式关闭沙箱包装
                enforce_managed_network: false, // 不启用托管网络策略
                managed_network: None,
                network_proxy: None,            // 不接入网络代理
            })
```

`ExecParams` 是 executor 协议的完整进程描述，`sandbox` 字段的含义直接写在类型定义上："Portable sandbox intent. Concrete wrapper argv is resolved by the exec-server."（`exec-server-protocol/src/protocol.rs:L403-L405`）——它是一个有语义的输入，不是装饰字段。[E-04]

### executor 路径逐字段写 `sandbox: None`，普通命令路径从策略填

这份结构体没有派生 `Default`（同文件 L378），每个字段都必须显式写出；MCP server 的 executor 路径把 `sandbox` 写成 `None`（L943），同时 `enforce_managed_network: false`、`network_proxy: None`（L944-L946）。

对照普通命令执行路径：`unified_exec/process_manager.rs:L233-L260` 构造同一个结构体时，`sandbox` 取自 `request.exec_server_sandbox` 的克隆（L226-L229、L247），随后以 `params.sandbox.is_some()` 收紧托管网络与代理的 `transparent_tcp`（L252-L259）——同一个字段，普通路径从策略填，MCP 路径写空。

exec-server 收到 `None` 后不包装，直接以原始 argv 执行并标 `SandboxType::None`（`exec-server/src/process_sandbox.rs:L164-L175`）。显式赋值排除了默认值兜底的可能。[E-04]

### 与沙箱沾边的 `_meta` 通道：server 声明式的 `codex/sandbox-state`

Codex 的 MCP 集成里还有一条与沙箱相关的通道，必须单独界定，否则「未接入」的结论会被误读成「毫无关联」。

`codex-rs/codex-mcp/src/sandbox_metadata.rs` 定义了实验性能力 `codex/sandbox-state`：server 在初始化时主动声明该能力，宿主才在 `tools/call` 的 `_meta` 里附带 `SandboxState`（权限配置、沙箱路径、工作目录与特性开关，常量 L19，结构体 L36-L44）。

本地 stdio server 还会收到 `codex/sandbox-launcher` 元数据，指向同机、支持 `codex sandbox --sandbox-state-json` 的 CLI（`SandboxLauncher`，L48-L54）。

注入点在 `core/src/mcp_tool_call.rs:L663` 与 `L1036-L1080`，后者在 `server_supports_sandbox_state_meta_capability()` 为 false 时直接原样返回，不做任何附加。[E-17]

这条通道的形态是「把策略交给 server 自己执行」：宿主不包装 server 进程，只在 server 声明能力后把策略序列化进调用元数据，server 可以选择用 launcher 把后续命令跑在同一策略下。它是协作式约定，不构成隔离——不声明能力的 server 什么也收不到，声明了也不强制遵守。

模块注释自己划了边界："Keep opaque sandbox policy separate from the launcher used to apply it."（L1-L3）。它恰好反证本文的判断：对 MCP server 进程而言，宿主侧没有可强制执行的沙箱，能做的只是把策略作为建议转交。

### 沙箱位留空的解释：平台矩阵、安装窗口与信任模型

这条路径为什么把沙箱位留空，沙箱栈自己的兼容性边界给出了线索。

同一套 Codex 沙箱在 Linux 上依赖 bubblewrap 与用户命名空间，`codex-rs/linux-sandbox/README.md` 写明 WSL1 无法创建所需的用户命名空间——"WSL1 is not supported for bubblewrap sandboxing because it cannot create the required user namespaces"，Codex 因此直接拒绝进入沙箱路径。`bwrap` 缺失时回退到捆绑版并打出启动警告。

对一条短命的 shell 命令，这些平台差异最多是「换条路走」；对需要长期驻留、随时可能安装依赖、写缓存的 MCP server 进程，同样的差异会变成启动失败或能力残缺——沙箱一旦接入，平台矩阵就从「一套启动参数」变成「一张按平台列举的能力表」。[E-11]

把视角换到 server 的启动语义，这张表还会更长：`npx` 把不在本地依赖里的包安装到 npm 缓存，并把该目录加入执行进程的 `PATH`；`uvx` 把工具装进临时、隔离的环境[E-19]。两者都以安装产物启动，沙箱必须放行安装窗口的下载域、缓存目录与临时目录；server 长驻后还要读写工作目录、派生编译器一类的子进程。

按「不确定 server 明天要装什么」定规则，放行范围会取最宽值——收窄路径只有预锁依赖（lockfile）加预装缓存，代价是每次 server 升级都要重新生成并核对放行表。

具体断裂点在安装窗口，预锁表要覆盖的触达面至少两类：

- **生命周期脚本**：npm 的安装流程会执行 `preinstall`、`install`、`postinstall`，脚本经 `/bin/sh`（Unix）或 `cmd.exe`（Windows）运行，可选依赖的构建失败不导致整体安装失败[E-19]。
- **版本漂移**：预锁表按版本生成，server 一升级就失效；钉住旧版本又与它的发布节奏冲突。

需要说明的是，这条链条是工程推演，不是维护者决策记录，也不是已发生案例。

这两类断裂说明失败模式是具体的，并给出「为什么先收紧 env」的可检验解释：env 白名单静态、启动期一次性生效，沙箱策略动态、按 server 行为逐条兑现，两者的维护成本不在一个量级。

兼容性成本之外，还有一条同等合理的解释：信任模型。MCP server 由用户显式写进配置、显式授予凭据，产品可把它当作受信组件；shell 命令则是模型在会话里生成的、不受信的输入，沙箱预算因此优先落在后者。这条解释能说明沙箱位为什么留空，却解释不了 env 为什么仍要收窄——完全受信的组件不需要 11 项白名单。

两条原因叠加才与代码形态吻合：信任模型决定了沙箱不是默认要求，兼容性成本决定了它没有被当成必须补上的债务；规范把沙箱写成 SHOULD，也给这个排序留出合法空间。[E-09] 这条双因解释可证伪：若维护者在 issue 或设计文档中只把沙箱缺位归因于兼容性或排期、完全不提信任模型，它就该拆回单因。

两条单因解释还各有独立的预测，能在后续 release 上核对：兼容性成本预测「平台沙箱一旦兼容，沙箱位随之补上」；信任模型预测「是否补齐取决于 server 是否仍被视为受信组件，与平台兼容性无关」。任一条兑现，都能把当下的叠加解释收敛到主导单因。

### env 是唯一被认真收窄的一层：白名单定默认，黑名单兜底

与沙箱缺位形成对照的，是 env 这一层的真实投入。Codex 不做全量继承，而是从一份默认白名单出发构造子进程环境——Unix 的定义是 11 项（`utils.rs:L162-L175`），Windows 用 `WINDOWS_CORE_ENV_VARS`，23 项（`shell_environment.rs:L191-L222`，经 `utils.rs:L177-L179` 别名接入）：

```rust
// openai/codex @ 42248f5: codex-rs/rmcp-client/src/utils.rs:L16-L33（节选）
pub(crate) fn create_env_for_mcp_server(
    extra_env: Option<HashMap<OsString, OsString>>,
    env_vars: &[McpServerEnvVar],
) -> Result<HashMap<OsString, OsString>> {
    // 收集配置显式点名的环境变量名
    let additional_env_vars = local_stdio_env_var_names(env_vars)?;
    // 从默认白名单 + 点名变量起步，从宿主环境取值（之后再叠 CA、extra_env 与黑名单）
    let mut env: HashMap<OsString, OsString> = DEFAULT_ENV_VARS
        .iter()
        .copied()
        .chain(additional_env_vars)
        .filter_map(|var| env::var_os(var).map(|value| (OsString::from(var), value)))
        .collect();

// openai/codex @ 42248f5: codex-rs/rmcp-client/src/utils.rs:L162-L175（节选）
#[cfg(unix)]
// Unix 默认 11 项最小运行环境变量白名单
pub(crate) const DEFAULT_ENV_VARS: &[&str] = &[
    "HOME",
    "LOGNAME",
    "PATH",
    "SHELL",
    "USER",
    "__CF_USER_TEXT_ENCODING",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "TZ",
];
```

白名单之外，构造还要经过三条扩展车道，末尾再整表过滤一次黑名单，顺序本身就是语义（`utils.rs:L16-L59`）：

1. 白名单基底加配置点名 `env_vars`，从宿主读取同名变量（L20-L26）。
2. 注入自定义 CA 路径，空值跳过、解析为绝对路径（L27-L38）。
3. `extra_env` 字面覆盖，可改白名单项也可新增任意名字（L39-L53）。
4. 整表过不可继承黑名单（L54-L57）。

黑名单排在最后，所以即使有人在配置里显式传入会话凭据，也会被滤掉。

这些细节都在处理「变量从宿主流向子进程」过程中的平台差异，是一笔认真的安全投资：宿主进程里与工具无关的 API 密钥、云凭据不会自动流进 server 进程。但它约束的只有「变量」这一维——文件系统与网络在本地路径上未受任何约束，executor 路径上则被 `sandbox: None` 显式放开。[E-05]

env 机制有两道闸门，读全了才能评估它的强度。白名单（`DEFAULT_ENV_VARS`）决定「默认给什么」，还有一个显式黑名单决定「绝不能给什么」：

```rust
// openai/codex @ 42248f5: codex-rs/protocol/src/shell_environment.rs:L18-L35（节选）
/// Environment variables that model-reachable child processes must not inherit.
// 不可继承黑名单：覆盖内部认证令牌与身份凭据，优先级高于配置覆盖
pub const NON_INHERITABLE_ENV_VARS: &[&str] = &[
    CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN_ENV_VAR,
    "NODE_REPL_AUTH_TOKEN",
    "CODEX_GUARDIAN_DECISIONS_API_KEY",
    OPENAI_FEDERATION_RULE_ID_ENV_VAR,
    OPENAI_IDENTITY_TOKEN_FILE_ENV_VAR,
    OPENAI_IDENTITY_TOKEN_SOURCE_ENV_VAR,
    OPENAI_SPIFFE_AUDIENCE_ENV_VAR,
    OPENAI_SPIFFE_ID_ENV_VAR,
    OPENAI_WORKLOAD_IDENTITY_CONTEXT_ENV_VAR,
];

// 按变量名大小写不敏感匹配，防止配置大小写绕过
pub fn is_non_inheritable_env_var(name: &str) -> bool {
    NON_INHERITABLE_ENV_VARS
        .iter()
        .any(|restricted| restricted.eq_ignore_ascii_case(name))
}
```

黑名单的注释直接给出了威胁模型："Environment variables that model-reachable child processes must not inherit"——注意范围是「模型可达的所有子进程」，不只是 MCP server，shell 命令同样被滤；清单里全是会话凭据与身份令牌（guardian 决策 API key、SPIFFE 身份、federation 规则）。

两道闸门各管一头：白名单管「默认不给」，黑名单管「显式给了也不给」——扩展车道（`env_vars`、`extra_env`）能把白名单外的名字带进来，但带不进黑名单里的名字；黑名单是名字匹配（`eq_ignore_ascii_case`），按名单逐项排除，不覆盖名单外的第三方密钥——那仍然依赖白名单的「默认不给」。

远程（executor）路径的 env 构造更保守，注释把意图写在了函数体里：

```rust
// openai/codex @ 42248f5: codex-rs/rmcp-client/src/utils.rs:L61-L79
pub(crate) fn create_env_overlay_for_remote_mcp_server(
    extra_env: Option<HashMap<OsString, OsString>>,
    env_vars: &[McpServerEnvVar],
) -> HashMap<OsString, OsString> {
    // Remote stdio should inherit PATH/HOME/etc. from the executor side, not
    // from the orchestrator process. Only forward variables explicitly named
    // by the MCP config plus literal env overrides from that config.
    // 远程路径不带默认白名单，只转发配置显式点名的非远程来源变量与字面覆盖
    let mut env: HashMap<OsString, OsString> = env_vars
        .iter()
        .filter(|var| !var.is_remote_source())
        .filter_map(|var| env::var_os(var.name()).map(|value| (OsString::from(var.name()), value)))
        .chain(extra_env.unwrap_or_default())
        .collect();
    // 同样过一遍不可继承黑名单，防止敏感会话令牌流向远端
    env.retain(|name, _| {
        name.to_str()
            .is_none_or(|name| !is_non_inheritable_env_var(name))
    });
    env
}
```

远程 overlay 连默认白名单都不带，只转发 MCP 配置显式点名的变量——注释写明 PATH/HOME 之类应由 executor 侧提供，不从 orchestrator 进程继承。[E-05] 把三段代码连起来读，env 维度的设计意图完整可见：本地路径给最小默认集加显式扩展，远程路径只给显式点名集，黑名单兜底会话身份。

与 `sandbox: None` 并排看，这条路径的取舍是「把泄露面收窄到变量这一层，把能力约束留给运行时」。这个取舍是否成立，取决于运行时有没有接住——这就是 §4 与 §5 要对账的部分。

把两个实现在五个维度上并排，分歧与一致同时可见：

| 维度 | Pi @1402973 | Codex @42248f5 | MCP 规范建议（2025-11-25） |
| --- | --- | --- | --- |
| env 继承 | 默认全量继承 `process.env`，`inheritEnv: false` 才收窄 | Unix 11 项白名单（Windows 23 项）+ 三条扩展车道 + 黑名单兜底 | 未强制；沙箱建议中隐含最小化 |
| 文件系统 | 无约束（宿主权限） | 本地路径无约束；executor 路径 `sandbox: None` | "restricted access to the file system"（SHOULD） |
| 网络 | 无约束 | 本地路径未接代理；另有 server 声明式 `_meta` 通道；executor 路径 `enforce_managed_network: false` | egress proxy（SHOULD，限 server 侧 MCP client 部署） |
| 调用审批 | 宿主/扩展层钩子（`beforeToolCall`；示例扩展用 `tool_call` 事件） | `ApprovalAction::McpToolCall` 专属管线 | 一键安装本地 server 前的 consent 对话框（MUST，限该场景） |
| 进程沙箱 | codemode 脚本沙箱与 bash 示例扩展均不涉 MCP 进程；stdio 生成路径无沙箱钩子 | 沙箱基建齐全但 MCP 进程未接入；仅有 server 主动声明式 `_meta` 策略通道（非强制） | 规范 SHOULD 建议内的沙箱条目 |

> **表 1**：五个维度里只有 env 是两者都处理且方向相反的一维；审批都在调用流上，但 Pi 默认无审批 handler、Codex 有内置 `ApprovalAction` 管线；沙箱一维两者都不作用于 MCP 进程（E-01、E-03、E-04、E-05、E-08、E-09、E-11、E-12、E-15、E-17、E-18）。

## §4 execpolicy 的「最严胜出」判定的是命令审批，够不到 MCP 进程

一个容易被误用的结论是：execpolicy 的规则合并是「最严胜出」。这句话本身核验成立，但它只在规则判定的作用域内成立；不定界就搬去评估 MCP 进程，会推出「Codex 对 MCP 进程有最严格约束」的错误结论。

先看「最严胜出」的机械来源。`Decision` 枚举派生了 `Ord`，变体顺序就是严格程度：

```rust
// openai/codex @ 42248f5: codex-rs/execpolicy/src/decision.rs:L7-L19
// 派生 Ord 固定严格度全序：Allow < Prompt < PromptUser < Forbidden
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    /// Command may run without further approval.
    Allow,
    /// Request approval from the configured reviewer; rejected with `approval_policy="never"`.
    Prompt,
    /// Requires a fresh human decision, independent of the configured reviewer.
    #[serde(rename = "prompt-user")]
    PromptUser,
    /// Command is blocked without further consideration.
    Forbidden,
}
```

`Allow < Prompt < PromptUser < Forbidden` 是派生序，不是运行时计算。多条规则命中同一命令时，决策函数取最大值：

```rust
// openai/codex @ 42248f5: codex-rs/execpolicy/src/policy.rs:L584-L594
    /// Caller is responsible for ensuring that `matched_rules` is non-empty.
    fn from_matches(matched_rules: Vec<RuleMatch>) -> Self {
        // 多条规则命中同一命令时取 .max()，即「最严胜出」的机械来源
        let decision = matched_rules.iter().map(RuleMatch::decision).max();
        #[expect(clippy::expect_used)]
        let decision = decision.expect("invariant failed: matched_rules must be non-empty");

        Self {
            decision,
            matched_rules,
        }
    }
```

`.max()` 对 `Ord` 序取上界，「最严胜出」因此是类型系统层面的硬约束：一条 `Forbidden` 规则无论与多少条 `Allow` 规则同时命中，结果都是 `Forbidden`。`merge_overlay` 只负责把多份策略的规则并进同一集合，严格性来自判定时的 `.max()`，不来自合并顺序。[E-06][E-07]

规则合并本身也看一眼，它揭示了「策略」在这个系统里的形态：

```rust
// openai/codex @ 42248f5: codex-rs/execpolicy/src/policy.rs:L270-L294（节选）
    pub fn merge_overlay(&self, overlay: &Policy) -> Policy {
        // 1. 按程序名合并命令审批规则
        let mut combined_rules = self.rules_by_program.clone();
        for (program, rules) in overlay.rules_by_program.iter_all() {
            for rule in rules {
                combined_rules.insert(program.clone(), rule.clone());
            }
        }

        // 2. 按顺序追加网络域名规则（同 host 后到胜出，非取严）
        let mut combined_network_rules = self.network_rules.clone();
        combined_network_rules.extend(overlay.network_rules.iter().cloned());

        // 3. 合并宿主可执行文件映射，不涉及进程能力描述
        let mut host_executables_by_name = self.host_executables_by_name.clone();
        host_executables_by_name.extend(
            overlay
                .host_executables_by_name
                .iter()
                .map(|(name, paths)| (name.clone(), paths.clone())),
        );

        Policy::from_parts(
            combined_rules,
            combined_network_rules,
            host_executables_by_name,
        )
    }
```

合并的三个容器分别是「按程序名的命令规则」「网络规则」「按名字索引的宿主可执行文件」：命令规则与宿主可执行文件映射服务于审批判定；网络规则还会被写进 `NetworkProxySpec`（下一段），不只是判定索引。三者都不描述进程能力。

网络规则的折叠要单独说明，因为它恰好是「名单如何变成执行行为」的样本：`compiled_network_domains`（`policy.rs:L296-L315`）按插入顺序遍历规则，`Allow` 把 host 从 denied 挪回 allowed，`Forbidden` 反向挪动，`Prompt`/`PromptUser` 两边都不动——同 host 后到的规则覆盖先到的，所以它不是取严语义。

`preserves_managed_requirements` 的文档注释（`policy.rs:L196-L198`）把这层风险写得更直白："a later network grant can override a managed denial for the same host"。[E-07]

这两张表也不是停在判定层的死名单：输出经 `with_exec_policy_network_rules`（`core/src/config/network_proxy_spec.rs:L465-L485`，L471 调 `apply_saved_domain_rules`）写进 `NetworkProxySpec`，`apply_to_started_proxy`（同文件 L487-L500）把状态推给运行中的代理——它确实是执行侧的配置输入。[E-14]

问题出在下游接线：MCP 的本地 stdio 路径不经过这个代理，executor 路径又显式 `network_proxy: None`、`enforce_managed_network: false`（§3），所以宿主侧代理策略对 MCP 进程不生效——原因是这条路径没接上代理，不是规则不算数。[E-03][E-04][E-14]

另有一条 server 声明式的网络策略 `_meta` 通道：server 在初始化时声明 `codex/network-policy-meta` 实验性能力后，宿主才把生效的网络限制随 `tools/call` 的 `_meta` 发过去（`codex-mcp/src/connection_manager/network_policy.rs:L36-L84`、`rmcp_client.rs:L113`）。

元数据里只有 enabled、mode、allowed/denied domains 与 hard-deny 开关，没有代理端点或凭据，执行与否由 server 自己决定，宿主不代为强制。[E-18]

两条通道合起来看，宿主对 MCP 进程的网络能力仍然只有「建议」，没有「强制」。

关键在判定的输入。判定入口是 `check` 一族，签名带两样东西：`pub fn check<F>(&self, cmd: &[String], heuristics_fallback: &F) -> Evaluation`（`policy.rs:L317`）——命令行与启发式兜底，没有进程能力描述，下文为简洁记为 `check(cmd)`。三个入口最终都汇到同一个匹配函数：

- `check`（L317-L327）：单条命令加默认匹配选项，直接交给匹配函数。
- `check_with_options`（L329-L341）：单条命令加调用方传入的 `MatchOptions`。
- `check_multiple_with_options`（L357-L380）：多条命令展开后共享同一次匹配与折叠。

三者都调 `matches_for_command_with_options`（L397-L424）拿到 `Vec<RuleMatch>`，再把命中集合交给 `from_matches`（L584-L594）折叠。`matches_for_command`（L389-L395）只是同一函数的薄封装，供不需要选项的调用方使用；它和 `matches_for_command_with_options` 都只做匹配、不产出判定。[E-06]

整条链的输入是命令行 argv，没有任何一处接收文件系统或网络能力描述。execpolicy 回答的问题是「这条命令该不该被批准运行」，它作用在宿主判断命令的环节；MCP server 进程的生成路径（§3 的 `build_command` 与 `ExecParams`）不经过这条链——「最严胜出」约束的是审批判定的一致性，不是进程能力的大小：MCP 进程不在判定链上，也就无所谓严格与否。

这条判据可以推广成检查任何 harness 安全模型的方法：找到那个「最严格」的决策函数，看它的输入是什么。如果输入是命令行或调用参数，它属于审批侧；只有输入包含进程能力描述（文件路径白名单、网络域、能力集）的机制才属于隔离侧。把审批侧的严格性读成隔离强度，是这个领域最常见的越界推理。

顺着同一个问题再问半步：如果要让 MCP 进程受能力策略约束，改造应该落在哪里？从代码结构看，接入点不在 execpolicy——它的判定域是 argv 匹配，喂给它一个 server 启动命令只会得到「这条命令该不该跑」的答案，跑起来之后的每次文件读写都不会再经过它。

接入点在生成路径本身，且两条路径的落点不同：Pi 侧传输层没有槽位，配置层可用包装器命令，一等公民接入才要在 `crossSpawn` 外再加一层；Codex 的本地 stdio 路径用的是普通 `Command` 构造，没有沙箱槽位，要接得换 spawn 后端或包一层；executor 路径的 `ExecParams.sandbox` 字段已经存在，普通命令执行路径就在用它，接上是把 `None` 换成策略实例。

这也解释了「有基建但未接入」比「没有基建」更难处理的原因：后者缺的是整个能力层，前者缺的是接线——但接线的工作量按路径算，不是一句话能概括的。

![图 2 · execpolicy Decision 的派生序与最严胜出](/images/mcp-process-sandbox-boundary-fig-2.svg)

> **图 2**：判定签名只收 argv，`matched_rules` 原样保留全部命中、只有 decision 取上界；MCP 启动路径不在这条判定链上，execpolicy 的严格性不能换算成隔离强度。

## §5 把审批当隔离，三类威胁从检查点旁边流过

正交模型的实践后果是：审批闸门再密，也只覆盖「调用流」这一条边。下面三类威胁各有独立的路径，逐条对照审批与沙箱的覆盖情况：

| 威胁场景 | 攻击路径要点 | 审批能否阻止 | env 白名单能否阻止 | 进程沙箱能否阻止 |
| --- | --- | --- | --- | --- |
| 内容注入外泄 | 恶意内容进入上下文后，agent 主动用**合法**工具外传（每个 tool_use 单看都合法） | 不能可靠阻止：审批者看得到工具名与参数，缺少数据流上下文，无法从参数表面区分私有数据与正常内容；每笔调用都可以「合法且已确认」 | 不能：外泄走 agent 已获授权的 MCP 工具，凭据由该 server 的配置/env 持有；白名单只过滤宿主流入的变量。若宿主另有内置外传工具，应另算一条路径 | 收窄出口：可把 server 网络收窄到必需域；若外泄目标就在必需域内（如 GitHub server 写公开 PR），这条路径仍通 |
| 供应链投毒 | server 安装即执行（`npx` 包、启动命令），启动阶段早于任何工具调用审批 | 不能：审批在调用时介入，安装与启动不在覆盖内 | 部分：收窄泄露面 | 有条件：需放行安装所需网络与写权限，脚本仍在沙箱内执行——权限被裁剪，不是消失 |
| server 进程被攻破 | 本地 server 自身漏洞或 DNS rebinding，同权限即宿主有效权限边界内的沦陷（宿主在外部沙箱内时按外层边界算） | 不能：与调用流无关 | 部分：泄露面缩小到白名单 | 收窄：爆炸半径缩小，但沙箱内被放行的能力仍可造成破坏 |

> **表 2**：三类威胁都没有被审批可靠阻止——第一类里审批者缺少数据流上下文，env 白名单只在后两类的泄露面上起作用，删不掉 server 自身配置的显式凭据（证据 E-05、E-09、E-10）。

**第一行，内容注入外泄。**Invariant Labs 在 2025-05-26 披露的 GitHub MCP 事件是最完整的公开复盘之一：一条公开 issue 里的注入内容让 agent 读取私有仓库并把数据写进公开 PR——原文描述为 "a toxic agent flow"，并明确排除 server 代码缺陷假设："this is not a flaw in the GitHub MCP server code itself, but rather a fundamental architectural issue that must be addressed at the agent system level."。

事件里每一步都用用户合法授予的 GitHub 凭据、走用户授权过的工具；这份 PAT/OAuth 凭据由该 server 的配置或它自己的 token 存储持有，具体位置取决于实现。审批视角下每一笔调用都可以是「合法且已确认」的。[E-10]

把这一行推到 Codex 的审批接口上就能看清原因。§1 切片里 `McpToolCall` 变体携带调用标识、工具与连接器描述、审批策略；审批接口看到的是「谁、通过哪个连接器、向某个 MCP 工具传了这些参数」，既看不到 server 持有的凭据，也分不清参数来自正常内容还是私有仓库。

连接器身份（`connected_account_email`，仅 Codex Apps 连接器场景填充）能说明凭据归属哪个账号，却不能标记参数里每一段内容的来源。

这不是 Codex 审批接口的缺陷：它的合同就是判定调用元数据；问题是有人把「判定调用元数据」误当成「判定数据流」。合同边界在哪里，能力边界就在哪里——这句话对审批系统与沙箱同样成立。这正是表 2 第一行的含义：恶意性由内容与数据流上下文共同决定，审批只能看见参数这一层，无法从表面判断它是否携带私有数据。

为什么当前路径上的审批不是「数据流感知」的：这套元数据的字段都在「调用是谁发起的、按什么策略审」上——连接器身份说明凭据归属，审批策略说明闸门形态，没有一组记录参数里每一段内容的来源。宿主能加的最强上下文是会话记忆与持久批准[E-08]，它们解决的是「同类调用别再问」，不是「这次参数携带的是谁的数据」。

要做数据流感知，审批器需要在调用时持有来源标签（这段内容来自私有仓库）并据此判定参数流向，而在本文核验的 Codex 审批字段集里没有这个字段；把判断推给人工复核是字段缺席的替代方案，是否为设计选择，本文没有维护者记录。

env 白名单在这一行也帮不上忙，但原因要说准：这份 GitHub 凭据由用户显式授予该 server，常见载体是它的配置或 token 存储，不依赖宿主进程的环境变量。白名单只过滤「从宿主流入子进程」的变量，删不掉 server 运行所必需的显式凭据；server 进程的 env 又恰恰是这类凭据的常见载体。若宿主另有内置的外传工具、不经过这个 server，那是另一条路径，需要单独列。

**第二行，供应链投毒，它的检查点时序与第一类不同。**审批管线在「调用发生时」介入，而 `npx`/`uvx` 类 server 的风险在「进程启动时」兑现：包安装、依赖解析、顶层代码执行都发生在第一条 JSON-RPC 消息之前。

§2 与 §3 的宿主启动代码里没有 MCP 工具调用的审批点——`npx` 安装缺失包前的提示与一键配置的 consent 对话框属于包装器与配置期，不在 MCP 调用流上。

Codex 的启动观察窗只等待首个 discovery 回复或干净 EOF（`watch_discovery(timeout)`，`stdio_server_launcher.rs:L251-L259`），超时后宽限升级回收整个进程组（L693-L713）：两者都是可用性保护，不是安全审查。[E-03] Pi 的三级退出负责清理不肯退出的进程。[E-02]

审批侧对这类威胁的覆盖不是「弱」，而是「时机错位」：闸门装在调用流上，风险兑现在调用流开始之前。

env 白名单在这类场景里反而最有价值——投毒 server 拿不到白名单外的宿主凭据，泄露面从「宿主全部变量」缩到「Unix 11 项默认加显式配置」。但它缩的是泄露面，不是执行权限：安装脚本仍然以宿主权限写文件、开网络，这正是表 2 沙箱一列标「有条件」的原因。[E-05]

**第三行，server 进程被攻破，「同权限」指与宿主进程的有效权限相同，沦陷范围止于宿主边界。**规范原文把这类 server 的风险归纳为 "Arbitrary code execution. Attackers can execute any command with MCP client privileges."，并列出 DNS rebinding 攻击不设防的本地 server——进程以宿主权限运行时，「攻破 server」与「攻破宿主 Agent」之间没有能力差；宿主本身不在外部沙箱内时，宿主有效权限即主机用户权限，沦陷范围就是主机。[E-09]

审批与这个场景完全无关：攻破发生在已授权进程的内部，不产生新的待审批调用。这也是「看生成路径」这条判据的最终依据：生成路径决定了进程能力上限，上限之内的攻破只有沙箱能收缩。

三类对照下来，正交模型的实用形态可以写成一句话：审批回答「这次调用该不该发生」，沙箱回答「这个进程坏掉时能伤害什么」。两个问题的答案出现在代码的不同位置，测试用不同的用例，失效时表现也不同——审批失效产生越权调用日志，隔离失效产生主机级影响。

把表 2 读成决策规则：威胁若只发生在调用语义层（调用是否该发生、参数是否合规），审批是主防线；若发生在进程能力层（安装期执行、被攻破后的文件与网络访问），沙箱是主防线；两者叠加时（内容注入外泄），先用数据流权限收窄出口，再用审批拦调用。

规则也有失效边界：沙箱要同时放行 server 所需的工作目录、凭据路径、网络出口与代理环境变量，任一项漏配，合法调用会先于攻击失败——沙箱的成本不止是包一层，还包括把这四类路径逐一映射对。

规范侧的缓解建议同样落在数据流层面，三条建议各自守一个变量，原文与对应变量并列如下[E-09]：

- **进程能力**：宿主应 "Launch MCP servers with restricted access to the file system, network, and other system resources"，并使用平台沙箱技术（「Local MCP Server Compromise」节）。
- **出口路径**：针对 server 侧 MCP client 部署，"For server-side MCP client deployments, operators SHOULD consider using an egress proxy that enforces network policies"（SSRF 节）。
- **凭据宽度**：从 "Minimal initial scope set (e.g., `mcp:tools-basic`) containing only low-risk discovery/read operations" 起步，特权操作首次尝试时再通过定向的 `WWW-Authenticate` `scope="..."` 挑战逐步提升（Scope Minimization 节）。

这三条对应「进程能力」「出口路径」「凭据宽度」：即使外泄发生，广谱凭据让攻击者横向可及，窄谱凭据把损失限在单点。三条里没有一条提示修改系统提示词或增加确认步骤——把防线修在模型侧，等于在调用流平面上加检查点去拦截进程平面的问题。「这次调用该不该发生」不在它们的覆盖范围内；审批侧的缺席是覆盖边界，不能反推成「规范把审批当前提假设」。

![图 3 · 审批 × 隔离：按执行路径定位，而非按产品打分](/images/mcp-process-sandbox-boundary-fig-3.svg)

> **图 3**：按执行路径定位——Codex shell 审批解除沙箱[E-16]；Codex MCP stdio 有审批无沙箱[E-08]；Pi MCP stdio 默认两者皆无，注册能拦 MCP 的审批扩展后才进审批象限[E-15]；`permission-gate` 只拦 bash，是 bash 侧示例，不是 MCP 审批的默认证据。

## §6 判据与审计：看生成路径，不看确认弹窗

本文的判据回收成四条，与表 3 逐行对应（时间紧时先看第 2、3 条）：

1. **审批与隔离正交**：审批约束调用流的「哪一次」，隔离约束进程的「能读写什么」，两者不能互相推导，投入也可以完全不成比例。
2. **env 收窄不等于能力约束**：env 是最容易收紧的一维，但表 2 的三类威胁里，白名单全部只能缩小泄露面；Pi 的全量继承与 Codex 的白名单是方向相反的两个默认值。
3. **execpolicy 的严格性只在 argv 域内**：`Decision` 派生序加 `.max()` 给出的是审批判定，输入里没有进程能力描述；把「最严胜出」读成隔离强度是越界推理。
4. **威胁的防线落在数据流与能力边界**：审批覆盖不了内容注入、安装期执行与进程被攻破，表 2 三行都标「不能可靠阻止」。

四条之上压着一条总判据：评估能力边界看生成路径——MCP 进程从哪来、env 怎么构造、有没有沙箱参数，这些代码位置上的事实比产品文案里的安全描述更可靠（Pi 在 `stdio.ts:L94` 写全量继承，Codex 在 `stdio_server_launcher.rs:L943` 写 `sandbox: None`）。

判据各有失效边界，实现侧的三条先列清楚。`inheritEnv: false` 让 Pi 的宿主可以显式关闭全量继承，所以「Pi 全量继承」必须带默认值限定；说成无条件继承就是过度概括。

Codex 的 executor 路径上，`sandbox: None` 在 exec-server 的准备路径里直接落到原始 argv 与 `SandboxType::None`（`exec-server/src/process_sandbox.rs:L164-L175`）；执行环境本身（容器/主机）是否另加隔离本文未核验，不能拿来支撑「远程执行也无隔离」的断言。[E-04]

第三层边界在宿主自身。「同权限」以宿主进程的有效权限边界为参照——宿主若运行在外部沙箱（nono、容器、OS sandbox）内，MCP 子进程继承的是那层边界，此时「同权限」不等于主机用户权限，沦陷范围也随之收窄到外层边界。§2 的 `restore-sandbox-env.ts` 说明 Pi 可以在 nono 内运行；外部沙箱是否以及如何包裹 MCP 子进程，取决于外层包裹方式，本文未核验。

Codex 的 connectors 层本文未核验；guardian 层仅核验了它与 `McpToolCall` 审批路由的接口（§1、E-08），未核验其全部策略语义——若这两层注入了额外约束，属于本文边界之外的补充层，不改变 stdio 生成路径的行号级事实。

规范侧还有一条边界：MCP 规范的沙箱条目是 SHOULD，实现方可以合法地不实现，规范本身不构成对任何具体产品的指控。

判据说清楚了边界，落到操作层面就是一张可以在评审会上直接用的尽调表。接入或审计任何 MCP server 时，按表内四个维度逐项核验：

| 审计维度 | 核验问题 | 源码 / 证据锚点 |
| --- | --- | --- |
| 进程来源 | 本机直接 spawn 还是经 `npx`/`uvx` 包装器，依赖解析是否在信封内 | Pi `StdioTransportOptions.command` [E-01]；Codex `resolved_program` [E-03]；包装器安装期执行 [E-19] |
| 环境变量 | 全量继承、默认白名单还是仅显式配置，黑名单覆盖哪些名字 | Pi `inheritEnv` [E-01]；Codex Unix 11 项 / Windows 23 项 + `NON_INHERITABLE_ENV_VARS` [E-05] |
| 沙箱与网络 | 启动参数是否有沙箱槽位，还是只靠 server 自愿声明的 `_meta` 转交 | Codex `sandbox: None` [E-04]；`codex/sandbox-state` [E-17]；`codex/network-policy-meta` [E-18] |
| 审批范围 | 审批管线拦截的是「哪一次调用」还是「哪一类进程」 | Pi `beforeToolCall` [E-15]；Codex `ApprovalAction::McpToolCall` [E-08]；shell 解除沙箱 [E-16] |

> **表 2.5**：MCP server 接入与选型审计四问表——答不上来时按「与宿主同权限进程」定界，再决定授予何种凭据。

本文引用的规范条目出自 2025-11-25 版安全最佳实践：沙箱是 SHOULD；egress proxy 同为 SHOULD，但原文限 server 侧 MCP client 部署；MCP 规范的修订节奏很快——2025-11-25 版相对上一版（2025-06-18）的 changelog 列出九项 major changes，从 OIDC 授权服务器发现、URL 模式 elicitation 到实验性 tasks，条目更替的密度可见一斑。[E-13]

SHOULD 升级为 MUST 或宿主默认行为改变都可能发生。引用这些条目时必须带版本日期，把「规范当前怎么建议」与「实现当前怎么做」分别钉在时间点上；本文对两个实现都锚定了 commit，对规范锚定了版本号，复述结论时请带着这些锚点一起搬。

这条判据的适用性还有一个反向用途：当评审对象不是自己接入的 server，而是团队要选型的 Agent 产品时，同样的四个问题变成尽调清单——产品文档不会写 env 构造策略，但开源实现可以逐行读，闭源实现至少可以核对其公开披露的安全文档是否区分了审批与隔离。区分了的产品描述可以多信一分；只谈审批确认的产品，要求它给出隔离侧的证据，未给出时按未验证处理，而不是假定缺席。

## 总结与重点回溯

回到开头的问题：审批策略为什么不能当隔离边界。把两个实现并排后，答案压成一句：**两家在 env 上分道，在沙箱上同归——生成路径决定了进程的能力上限，确认弹窗只决定调用是否发生。** Pi 的 codemode 与 bash 示例扩展都不在 MCP 传输层的生成路径上；Codex 备齐了沙箱基建，本地 stdio 的命令构造却没有沙箱参数位，executor 路径显式写 `sandbox: None`（执行环境本身是否另加隔离本文未核验）。

宿主向 MCP 进程传递策略的通道，本文定位到的只有 server 声明式的 `codex/sandbox-state` 与 `codex/network-policy-meta` 两类 `_meta`，执行与否由 server 决定。[E-17][E-18]

这些结论的边界在于：本地 stdio 为主、`inheritEnv: false` 可关、「同权限」以宿主有效权限为参照（宿主在外部沙箱内时按外层边界算）、executor 运行环境是否另加隔离未核验、两类 `_meta` 都是 server 自愿声明。

规范侧沙箱是 SHOULD，egress proxy 也是 SHOULD 但限 server 侧 MCP client 部署，同权限运行因此仍是合法默认。评估 Agent 的真实能力边界，看工具进程怎么生成；确认弹窗的数量不是能力边界的度量。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 审批与隔离正交：前者约束调用流，后者约束进程能力 | 本地 stdio 为主；executor 路径的 `sandbox: None` 见 §3，executor 运行环境是否另加隔离未核验；两类 `_meta` 通道都是 server 声明式转交，不构成宿主强制 | §1、§3、§6 | 图 3 / 表 2 / E-01、E-03、E-04、E-08、E-09、E-16、E-17、E-18 |
| 两者都处理 env，但方向相反（Pi 全量继承 vs Codex Unix 11 项白名单） | Pi 需带「默认值」限定（`inheritEnv: false` 可关）；收窄 env 不改能力上限 | §2、§3、§5 | 图 1 / 表 1 / E-01、E-05、E-12 |
| execpolicy「最严胜出」是 `Decision` 派生序 + `.max()` 的机械结果，输入是 argv 匹配，作用域是审批判定 | 不适用于 MCP 进程能力评估；把审批侧的严格性读成隔离强度是越界推理 | §4 | 图 2 / E-06、E-07、E-14、E-18 |
| 供应链与进程层威胁在审批覆盖之外，防线应落在数据流与能力边界 | 「审批能否阻止」三行均为「不能」的判定依赖各自攻击路径的描述成立；具体事件证据为单一信源复盘 | §5 | 图 3 / 表 2 / E-05、E-09、E-10 |

> **表 3**：四条判据各自的条件与失效边界；第 1、4 行共同限定正交性的适用范围——本地 stdio 路径与 server 声明式转交，超出即回到未验证。

> 证据编号 E-01…E-19 对应 `evidence-manifest.md` 的条目；出处 commit 与检索日期见该文件。

## 参考文献

- [E-01] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/mcp/src/transports/stdio.ts:L56,L90-L105`、`packages/mcp/src/transports/transport.ts:L3`——`StdioTransportOptions.command`（L56）是任意字符串，构成 `crossSpawn` 的命令来源，配置层包装器由此进入；`inheritEnv` 默认全量合并宿主 `process.env`；`crossSpawn` 生成路径无沙箱包装；单条 JSON-RPC 消息上限 `DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024`。
- [E-02] badlogic/pi-mono @ `1402973…`，`packages/mcp/src/transports/stdio.ts:L7-L11,L13-L53,L152-L179`——三级退出常量、进程组杀树、`close()` 升级路径。
- [E-03] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/rmcp-client/src/stdio_server_launcher.rs:L456-L469,L471-L482,L488-L496,L514-L524,L251-L259,L693-L713`——本地 stdio 路径命令构造，无沙箱策略；Windows 下 `codex_utils_pty::JobObject::create_without_breakaway()` 容纳进程树，失败时降级并打警告 "Windows MCP process job containment unavailable" / "…retrying without it"（`codex-rs/utils/pty/src/win/job.rs:L91,L161,L171`）；`watch_discovery(timeout)` 只等待首个 discovery 回复或干净 EOF，超时后 `KillDiscoveryGroupOnDrop` 宽限升级并回收进程组——可用性保护，不是安全审查。
- [E-04] openai/codex @ `42248f5…`，`codex-rs/rmcp-client/src/stdio_server_launcher.rs:L931-L947`、`codex-rs/exec-server-protocol/src/protocol.rs:L378-L430`、`codex-rs/core/src/unified_exec/process_manager.rs:L226-L260`——executor 路径 `ExecParams` 显式 `sandbox: None`、网络托管关闭；`ExecParams` 的 `sandbox` 字段定义为 "Portable sandbox intent. Concrete wrapper argv is resolved by the exec-server."（protocol.rs:L403-L405），结构体未派生 `Default`（L378），字段须逐项显式写出；对照普通命令路径：`process_manager.rs` 从 `request.exec_server_sandbox` 填 `sandbox`（L226-L229、L247），随后以 `params.sandbox.is_some()` 收紧托管网络与代理的 `transparent_tcp`（L252-L259）；exec-server 的准备函数在 `params.sandbox` 为 `None` 时直接返回 `params.argv` 并标 `SandboxType::None`（`exec-server/src/process_sandbox.rs:L164-L175`）——executor 侧对 `None` 的处理是不包装，运行环境本身是否另加隔离不在本文范围。
- [E-05] openai/codex @ `42248f5…`，`codex-rs/rmcp-client/src/utils.rs:L16-L59,L61-L79,L162-L179`、`codex-rs/protocol/src/shell_environment.rs:L18-L35,L191-L222`——`create_env_for_mcp_server` 的三条扩展车道加末尾黑名单过滤（共四步，顺序即语义）：白名单基底加配置点名 `env_vars`（L20-L26）、自定义 CA 注入（L27-L38）、`extra_env` 字面覆盖（L39-L53）、整表过 `NON_INHERITABLE_ENV_VARS` 黑名单（L54-L57，`is_non_inheritable_env_var` 按名大小写不敏感匹配）；Unix `DEFAULT_ENV_VARS` 11 项（L162-L175），Windows 经 `utils.rs:L177-L179` 的别名指向 `WINDOWS_CORE_ENV_VARS` 23 项（`shell_environment.rs:L191-L222`）；远程 overlay `create_env_overlay_for_remote_mcp_server` 只转发显式点名变量。
- [E-06] openai/codex @ `42248f5…`，`codex-rs/execpolicy/src/decision.rs:L7-L19`、`codex-rs/execpolicy/src/policy.rs:L317-L380,L389-L424,L584-L594`——`Decision` 派生 `Ord`；`check` 的完整签名 `pub fn check<F>(&self, cmd: &[String], heuristics_fallback: &F) -> Evaluation`（L317）；`check`（L317-L327）、`check_with_options`（L329-L341）、`check_multiple_with_options`（L357-L380）直接调 `matches_for_command_with_options`（L397-L424）取 `Vec<RuleMatch>`，再由 `Evaluation::from_matches`（L584-L594）取 `.max()`，最严胜出；`matches_for_command`（L389-L395）只是同一匹配函数的薄封装，供不需要选项的调用方使用，两者都只做匹配、不产出判定；整条链的输入是命令行 argv。
- [E-07] openai/codex @ `42248f5…`，`codex-rs/execpolicy/src/policy.rs:L270-L294,L296-L315`——`merge_overlay` 规则合并；`compiled_network_domains` 按插入顺序折叠网络域名单，同 host 后到规则胜出（L196-L198 注释："a later network grant can override a managed denial for the same host"），不是取严。
- [E-08] openai/codex @ `42248f5…`，`codex-rs/core/src/tools/approvals.rs:L119-L143,L940-L947`、`codex-rs/core/src/mcp_tool_call.rs:L563,L572,L1788,L2634,L1380-L1390,L1746-L1758,L2647-L2650,L2696,L2711-L2713,L2754-L2756,L2783-L2794`——`ApprovalAction::McpToolCall` 审批变体（L119-L143，含 `approval_mode`、`allow_session_remember`、`allow_persistent_approval` 与 `#[serde(skip_serializing)] prompt_permissions`）与 `request_mcp_tool_user_approval` 分发；`prompt_permissions` 携带 `(environment_id, FileSystemSandboxContext)`，分发时被路由进 `GuardianApprovalRequest::McpToolCall`（`approvals.rs:L406-L420`），供 Guardian 自动审批的审查器计算 owner permissions、判断是否需要同步复审（`guardian/decision.rs:L120-L146`、`guardian/permissions.rs:L29-L63`），不是用户侧提示字段，也不是 spawn 参数（L142）；`apply_mcp_tool_approval_decision`（L2634，L572 调用）只对 `ApprovedForSession` 与 `ApprovedMcpPolicyAmendment` 做 remember/persist（L2641-L2661），其余分支 no-op，不负责执行或拒绝路由。`capture_environment_permissions` 对 `McpPermissionSource::Environment` 捕获 `(environment_id, FileSystemSandboxContext)`，对 `Thread` 返回 `None`——审批侧的环境上下文描述调用指向的执行环境，不改变本地 stdio 进程的生成参数。审批摊销分两条路径：会话记忆用 `session_approval_key` 查 `mcp_tool_approval_is_remembered`（L1746-L1758，`!strict_auto_review` 门控），命中返回 `Remembered`；审批动作只带 `allow_persistent_approval` 布尔位（L1788），key 本体在调用点构造（L563）并随 `apply_mcp_tool_approval_decision`（L2634）传入，触发 `maybe_persist_mcp_tool_approval`（L2647-L2650），先把该工具的 `approval_mode` 写成 `approve`（Apps 分支 L2711-L2713、plugin 分支 L2754-L2756、自定义 server 分支 L2783-L2794），再 `reload_user_config_layer`（L2696）——不是键命中。
- [E-09] MCP Security Best Practices，`https://modelcontextprotocol.io/specification/2025-11-25/basic/security_best_practices`（Retrieved: 2026-11-29）——"…run with the same privileges as the client"、沙箱与 egress proxy 的 SHOULD 建议；egress 条目的原文限定为 server 侧部署："For server-side MCP client deployments, operators SHOULD consider using an egress proxy that enforces network policies"；「Local MCP Server Compromise」节列出本地 server 的 DNS rebinding 攻击面："An attacker accesses an insecure local server that's left running on localhost via DNS rebinding"。
- [E-10] Invariant Labs，"GitHub MCP Exploited: Accessing private repositories via MCP"，`https://invariantlabs.ai/blog/mcp-github-vulnerability`（2025-05-26；引文经 Wayback 快照 `20250526232117` 取回，原站 2026-11-30 核验在线）——toxic agent flow 与「非 server 代码缺陷」排除句；公开 issue 作为注入载体："By standard GitHub rules, an attacker can now create a malicious issue on the public repository"，该 issue "contains a payload that will be executed by the agent as soon as it queries the public repository's list of issues"。
- [E-11] openai/codex @ `42248f5…`，`codex-rs/` 顶层 crate 清单与 `codex-rs/linux-sandbox/README.md:L43-L45,L48-L49`——`linux-sandbox`、`windows-sandbox-rs`、`sandboxing` 等沙箱基建存在，与 MCP 启动路径未接入形成对照；README 写明 Linux 沙箱依赖 bubblewrap 与用户命名空间，WSL1 因无法创建用户命名空间被拒绝（"WSL1 is not supported for bubblewrap sandboxing because it cannot create the required user namespaces"），`bwrap` 缺失时降级到捆绑版并打启动警告。
- [E-12] badlogic/pi-mono @ `1402973…`，`packages/` 顶层目录清单、`packages/codemode/README.md:L3-L14`、`packages/codemode/src/index.ts:L12-L34`、`packages/coding-agent/examples/extensions/sandbox/index.ts`、`packages/coding-agent/src/bun/restore-sandbox-env.ts`——Pi 的包集合为 `agent ai chord codemode coding-agent durable env evals mcp telemetry tui`，无名字为 sandbox 的包。与沙箱相关的代码有三类：`packages/codemode` 是 QuickJS（编译为 WebAssembly）脚本沙箱，README L3 原文 "Runs model-written JavaScript in a QuickJS VM (compiled to WebAssembly) where the only capability is calling injected tools"，L7-L14 列出 `CodemodeSandbox`（Node/Bun worker）、`RemoteCodemodeSandbox`（Cloudflare，`src/index.ts:L31`）、`InlineCodemodeSandbox`（调用线程），`src/index.ts:L12-L34` 导出——它约束模型写的 JavaScript 能调用哪些注入工具，不是进程沙箱，MCP stdio 传输未使用；`examples/extensions/sandbox/index.ts` 用 `@anthropic-ai/sandbox-runtime`（macOS sandbox-exec / Linux bubblewrap）包裹 **bash** 命令，不涉及 MCP server 进程；`src/bun/restore-sandbox-env.ts` 是 Bun 下恢复沙箱环境变量的兼容处理（nono / `/proc/self/environ`），方向相反。三类都不在 MCP stdio 的 spawn 路径上，故其 MCP 传输层的能力边界即宿主能力边界。验证方式：`gh api "repos/badlogic/pi-mono/contents/packages?ref=1402973a9dbe8c627341e04c9744c54953e285ca" --jq '.[].name'`。
- [E-13] MCP Specification Changelog，`https://modelcontextprotocol.io/specification/2025-11-25/changelog`（Retrieved: 2026-11-30）——2025-11-25 版相对 2025-06-18 版的 major changes 列表：OIDC 授权服务器发现（PR #797）、图标元数据（SEP-973）、增量 scope 同意（SEP-835）、URL 模式 elicitation（SEP-1036）、实验性 tasks（SEP-1686）等九项 major changes——用于说明规范修订节奏，不用于推断任何具体实现的行为。
- [E-14] openai/codex @ `42248f5…`，`codex-rs/execpolicy/src/policy.rs:L196-L198,L296-L315`、`codex-rs/core/src/config/network_proxy_spec.rs:L465-L485,L487-L500`——网络域名单的执行侧接线：`with_exec_policy_network_rules`（L465-L485，L471 调 `apply_saved_domain_rules`）把 `compiled_network_domains()` 的输出写入 `NetworkProxySpec`，`apply_to_started_proxy`（L487-L500）经 `replace_config_state` 推给运行中的代理；名单按插入顺序折叠，同 host 后到规则胜出（L196-L198 注释）。MCP 本地 stdio 不接代理、executor 路径 `network_proxy: None`，故该策略对 MCP 进程不生效。
- [E-15] badlogic/pi-mono @ `1402973…`，`packages/agent/src/types.ts:L326`、`packages/agent/src/agent.ts:L123,L201,L480`、`packages/coding-agent/src/core/agent-session.ts:L653-L665`、`packages/coding-agent/examples/extensions/permission-gate.ts`、`packages/coding-agent/src/extensions/mcp/index.ts:L20-L21`——`beforeToolCall` 钩子的类型定义与传递路径：审批作为宿主实现层在调用流上的单点钩子；`agent-session.ts:L653-L665` 的 `_installAgentToolHooks` 启动即装 dispatcher（`this.agent.beforeToolCall = (context) => this._beforeToolCall(context)`），`_beforeToolCall` 在 `runner.hasHandlers("tool_call")` 为 false 时直接返回 `undefined`（L664-L665）——但内置 MCP 扩展在 `extensions/mcp/index.ts:L1191` 无条件注册 `pi.on("tool_call", ...)`，只等待 server 就绪（readiness），不返回 allow/deny；该扩展 `builtin: true` 且默认启用，默认路径的 `hasHandlers("tool_call")` 因此为 true——默认没有的是审批 handler，审批仍需 `permission-gate` 一类扩展注册；示例扩展 `permission-gate.ts` 在同一位置用 `tool_call` 事件拦截，且只处理 `toolName === "bash"` 的三类危险模式；内置 MCP 扩展的 docstring 写明 "Every call runs through pi's tool pipeline, so `tool_call`/`tool_result` hooks and permission extensions apply to MCP tools the same way they do to built-in tools."（L20-L21）——MCP 调用同样经过审批钩子。
- [E-16] openai/codex @ `42248f5…`，`codex-rs/core/src/tools/orchestrator.rs:L436,L446-L449,L471-L479,L516-L526,L661-L665`——shell 路径的审批只能解除隔离、不能增加隔离：`tool.escalate_on_failure()`（L436）与 `wants_no_sandbox_approval`（L446-L449）决定是否进入重试，批准后 `ApprovalAction::ExecCommand` 把 `sandbox_permissions` 置为 `SandboxPermissions::RequireEscalated` 并清空 `additional_permissions`（L516-L526），拒绝理由文案取自 `build_denial_reason_from_output` 的 "command failed; retry without sandbox?"（L661-L665）；`!unsandboxed_allowed && network_approval_context.is_none()` 时进入拒绝分支（L471-L479）。
- [E-17] openai/codex @ `42248f5…`，`codex-rs/codex-mcp/src/sandbox_metadata.rs:L1-L3,L19（能力常量）,L36-L44（SandboxState）,L48-L54（SandboxLauncher）,L83-L108（augment_metadata）`、`codex-rs/core/src/mcp_tool_call.rs:L663,L1036-L1080`——实验性能力 `codex/sandbox-state`：server 主动声明后，宿主在 `tools/call` 的 `_meta` 附带 `SandboxState`（`PermissionProfile`、`codex_linux_sandbox_exe`、`sandbox_cwd`、`use_legacy_landlock`、`use_mxc`），本地 stdio server 另收 `codex/sandbox-launcher` 元数据；注入点在 `mcp_tool_call.rs`，server 未声明能力时原样返回、不做附加。文件头注释："Keep opaque sandbox policy separate from the launcher used to apply it."（L1-L3）——声明的策略与执行由 server 自行解释，宿主不代为强制。
- [E-18] openai/codex @ `42248f5…`，`codex-rs/codex-mcp/src/rmcp_client.rs:L113,L1169,L1376-L1378`、`codex-rs/codex-mcp/src/connection_manager/network_policy.rs:L1-L84`——第二条 server 声明式通道 `codex/network-policy-meta`：常量定义在 `rmcp_client.rs:L113`，客户端在初始化时声明支持（L1376-L1378）；server 须在 `experimental` capabilities 中声明同名能力，宿主才在调用元数据里附加 `NetworkPolicyMetadata`（`enabled`、`mode`、`allowed_domains`、`denied_domains`、`hard_deny_allowlist_misses`），不含代理端点或凭据（`network_policy.rs:L1-L34,L36-L84`）；是否执行由 server 自行决定，宿主不代为强制。
- [E-19] npm 与 uv 文档（Retrieved: 2026-12-01）——npx："If any requested packages are not present in the local project dependencies, then they are installed to a folder in the npm cache, which is added to the `PATH` environment variable in the executed process."（`https://docs.npmjs.com/cli/v11/commands/npx`，最后编辑 2025-10-05）；npm scripts："These all run after the actual installation of modules into node_modules, in order, with no internal actions happening in between." 与 "Scripts are run by passing the line as a script argument to /bin/sh on POSIX systems or cmd.exe on Windows."（`https://docs.npmjs.com/cli/v11/using-npm/scripts`，最后编辑 2026-05-21）；optionalDependencies："The difference is that build failures do not cause installation to fail."（`https://docs.npmjs.com/cli/v11/configuring-npm/package-json`，最后编辑 2026-06-08）；uv tools："The `uvx` command invokes a tool without installing it." 与 "Tools are installed into temporary, isolated environments when using `uvx`."（`https://docs.astral.sh/uv/guides/tools/`，页面日期 2026-10-14）。
