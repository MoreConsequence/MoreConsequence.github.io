---
title: "长程 Agent 虚拟化与三条独立故障域原理解析"
description: "长程 Agent 系统的稳定性与横向扩展能力不取决于模型上下文有多长，而取决于是否像操作系统虚拟化硬件那样，将 Session（只追加耐久事件日志）、Harness（无状态可恢复调度循环）与 Sandbox（按需绑定、可销毁的隔离执行环境）解耦为三条独立故障域。本文结合 Anthropic Engineering 的公开架构披露（Tier A）与 badlogic/pi-mono、OpenHands/software-agent-sdk 的一线源码（Tier S），拆解三层契约的状态机、崩溃恢复与凭证隔离边界。"
publishedAt: "2026-12-03"
updatedAt: "2026-12-06"
tags: ["Agent", "Harness", "Sandbox", "Session", "系统设计", "虚拟化"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 长程 Agent 虚拟化与三条独立故障域原理解析

**TL;DR：** 长程 Agent 任务的瓶颈不在上下文窗口长度，而在状态持久化、模型编排与不可信执行三者耦合在同一容器内导致的连环崩溃。参考操作系统对 CPU、内存与外设的虚拟化边界，生产级 Agent 基础设施正在把单体“宠物容器”拆解为三条独立故障域：位于上下文之外的 append-only **Session**、可随时重启升级的无状态 **Harness**，以及按需延迟绑定、用完即弃的 **Sandbox**。

## 前言

当 Agent 任务从单轮问答拉长到跨小时、跨天的代码重构与调试时，工程系统会同时撞上两组相互冲突的物理约束。第一组矛盾在状态与推理之间：任务进度必须跨进程崩溃持久留存，而模型上下文窗口既易失，又会在长对话后期出现“上下文焦虑（context anxiety）”与注意力退化。

第二组矛盾在编排与执行之间：负责调度模型与路由工具的编排层需要快速迭代，且往往持有高敏感 OAuth 或 API 凭证；而被调用的代码执行环境运行着不可信命令，生命周期短暂且随时可能 OOM。若将三者捆绑在同一个长期存活的容器内，任何一次进程崩溃或容器重建都会同时摧毁会话状态并放大凭证泄露半径。

> **核心命题卡**
> - **核心问题**：长程 Agent 如何同时满足“跨崩溃不丢状态”、“模型上下文可随时重置”与“不可信执行环境可销毁且不泄密”？
> - **核心判断**：必须把“宠物（pet）”式单体容器拆解为 **Session（只追加耐久事件日志）**、**Harness（无状态/可恢复编排循环）** 与 **Sandbox（按需延迟绑定的“牲畜”执行环境）** 三条正交故障域；模型上下文只是 Session 日志上的只读切片投影，而非状态真相本身。
> - **适用边界**：面向需要多轮工具调用、崩溃恢复与多租户隔离的长程编码或自动化 Agent 系统；单轮无状态问答或纯内存一次性脚本无需承担三层解耦的序列化与 RPC 开销。
> - **跳读索引**：三层故障域与宠物容器困境 → §1；Session 耐久内核与生成状态机 → §2；崩溃恢复与 Sandbox 暖池绑定 → §3；上下文切片投影、三系统机制矩阵与失效边界 → §4；核心判据反查 → 总结与重点回溯。

---

## §1 单体“宠物容器”为何撑不过长程任务：三层故障域的耦合困境

早期的 Agent 运行时普遍采用单体容器架构：一个常驻容器里同时跑着 Python 或 Node.js 编排循环、内存里的 `messages` 历史数组、本地磁盘工作区以及注入环境变量的 API 密钥。在短平快的交互场景下，这种“宠物（pet）”模式开发成本最低，因为进程生命周期与任务生命周期重合。

一旦任务跨越数十分钟甚至数天，单体容器的三个内部角色就会开始互相拖累：

- **状态易失与进程绑定**：工作进度只留在编排进程内存或容器本地目录中，宿主机抢占、OOM 或发布重启会直接打断任务链，迫使调用方从零重跑。
- **脚手架与状态硬编码**：为了绕过某一代模型的弱点而写的重试或上下文裁剪逻辑，一旦写死在容器状态里，模型升级后便难以剥离。
- **高危凭证与不可信代码混居**：Agent 在沙箱中执行任意 Shell 命令时，同进程或同容器内的环境变量与网络凭证直接暴露在工具副作用之下。

![图 1 · 单体宠物容器耦合 vs 三层虚拟化故障域隔离](/images/agent-harness-session-sandbox-virtualization-fig-1.svg)

> **图 1**：单体“宠物容器”将状态、凭证与不可信执行捆绑在同一故障域内，而三层虚拟化通过窄接口将它们拆分为彼此独立的可恢复单元。

### 1.1 Tier A 官方披露：从“轮班交接”到 Brain 与 Hands 解耦

Anthropic Engineering 在两篇公开工程实践文章中披露了这一演进脉络（注：Claude Managed Agents 属闭源托管服务，本文仅依据其官方公开文章的 Tier A 架构语义与指标披露展开分析，不对其闭源内部源码做任何猜测）。

在长程任务早期实践中，Anthropic 团队发现仅靠上下文压缩（compaction）不足以支撑跨天编码任务 `[E-01]`。当上下文接近上限时，模型容易产生“上下文焦虑”并过早收尾，试图草率结束尚未完成的特性 `[E-01]`。

为此，团队引入了类似人类工程师“轮班交接（Shift-Work）”的双角色分工：由 **Initializer Agent** 在首轮分解特性清单、初始化仓库与进度文件；后续由 **Coding Agent** 每次增量完成一项特性、执行端到端验证，并把结果留存为 Git 提交与 `claude-progress.txt` 等外部工件 `[E-01]`。每次开启新上下文窗口时，代理只需读取外部持久化工件即可接棒，而无需依赖易失的对话压缩记忆 `[E-01]`。

2026 年 4 月，Anthropic 进一步在《Scaling Managed Agents: Decoupling the brain from the hands》中将该模式抽象为三层虚拟化契约 `[E-02]`：

1. **Session**：位于上下文窗口之外的只追加耐久事件日志，负责记录全部交互与状态变更，支持按需切片与崩溃恢复 `[E-02]`。
2. **Harness**：无状态编排循环（Brain），负责读取 Session 装配上下文、调用模型并路由工具，避免把针对旧模型缺陷的脚手架固化进持久状态 `[E-02]`。
3. **Sandbox**：按需延迟初始化、可随时销毁的“牲畜（cattle）”执行环境（Hands），且高敏感 OAuth/API 凭证保留在 Sandbox 之外的 Vault 代理层 `[E-02]`。

将容器初始化从会话启动主路径剥离后，编排层不再阻塞在沙箱拉起流程上；根据 Anthropic 公布的线上观测数据，这一解耦使 Managed Agents 的 **p50 TTFT（首字延迟）下降约 60%，p95 TTFT 下降超过 90%** `[E-02]`。

在演进过程中，工程团队通常会先尝试两条看似省事的折中路线（*The Road Not Taken*），但在长程负载下均会失效：

- **折中路线 A（只扩窗口 + 周期性压缩）**：依赖百万级上下文与摘要压缩维持单会话运行，但模型仍会在上下文后期因“上下文焦虑”提前结束未完成任务，且摘要丢失精确文件与测试状态 `[E-01]`。
- **折中路线 B（常驻容器 + 宿主机卷挂载）**：保留单体容器并把工作目录挂载到宿主机持久卷，虽能保住文件，却无法隔离容器内工具进程对同环境变量 API/OAuth 凭证的读取，且编排升级仍需重启容器 `[E-02]`。

### 1.2 下沉到 Tier S 开源实现：两条不同的工程收敛路径

闭源披露指明了方向，但要把三层边界真正写进生产代码，必须回答四个具体的工程问题：Session 如何保证并发写入顺序与崩溃一致性？Harness 如何在工具执行中途崩溃后恢复？上下文窗口如何从全量日志中低成本切片？Sandbox 如何避免每会话冷启动？

下文选取两个完成度极高的 Tier S 开源代码库，逐行对照它们的答案：

- **`badlogic/pi-mono`**（Commit `1402973a9dbe8c627341e04c9744c54953e285ca`）：通过 `packages/durable` 在纯 TypeScript 中构建了单写队列 `SessionImpl`、`GenerationCheckpoint` 显式生成状态机、`ResetEntry` 头标记投影与 `ExecutionEnv` 抽象。
- **`OpenHands/software-agent-sdk`**（Commit `843a98c19068b4d440955a85cfcfb57a206fceb2`）：通过 `EventLog` 文件锁事件存储、`ConversationState` 合法转移表与 `get_unmatched_actions()` 悬空动作扫描，配合 `AgentSandboxWorkspace` 的 Kubernetes `SandboxWarmPool` 暖池，实现了跨进程恢复与亚秒级沙箱认领。

---

## §2 Session 耐久内核与 Harness 状态机：把“循环”变成可中断的持久化事务

理解耐久 Harness 的第一步，是看清它与传统内存态 Agent 循环的本质区别。在 `pi-mono` 的基础包 `packages/agent` 中，`agentLoop` 与 `runAgentLoop` 是典型的内存态实现 `[E-03]`：

```ts
// badlogic/pi-mono @ 1402973a9dbe8c627341e04c9744c54953e285ca
// packages/agent/src/agent-loop.ts:L102-L125
export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const initialMessages = declareToolChanges(context, prompts);
	// 易失态反模式：历史与新消息仅驻留进程堆内存，无 Session 耐久落盘
	const newMessages: AgentMessage[] = [...initialMessages];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...initialMessages],
	};

	// 事件仅推送到内存 EventStream，进程崩溃后无法重放或对齐已扣费轮次
	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const message of initialMessages) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
	}

	// Harness 编排与工具执行耦合在同一进程生命周期内，缺少检查点隔离
	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}
```

这段循环假设 `currentContext.messages` 始终驻留在当前进程堆内存中，事件只通过 `EventStream` 向外推送 `[E-03]`。一旦进程在 `runLoop` 等待模型响应或工具返回时崩溃，不仅尚未结束的轮次丢失，连带“工具是否已经发出、模型是否已经扣费生成”也无从追溯。

### 2.1 `SessionImpl` 的单写变更线与“失败即终止”边界

为了把易失循环改造成可恢复的耐久内核，`pi-mono` 在 `packages/durable/src/session/session.ts` 中设计了 `SessionImpl` `[E-04]`。它的核心设计可以用四条不变量概括：

1. **单一串行变更线（One Mutation Line）**：所有状态准备、存储提交与发布入队都必须在同一条异步串行链（`#tail: Promise<void>`）上排队执行，避免多任务并发修改同一会话文档产生竞态 `[E-04]`。
2. **仅发布已提交状态（Committed Publication Only）**：观察者只能看到已经落盘并被 Session 采纳的提交快照，绝不暴露未提交的中间内存态 `[E-04]`。
3. **引用计数驱动的缓存驱逐**：`#documents` 缓存记录了有活跃观察者绑定的文档（`#attachedDocuments`）；只有无观察者且超过保留期（默认 `600_000ms`）的空闲文档才会被驱逐，且驱逐任务同样在串行线上执行，确保不会驱逐正在参与事务的文档 `[E-04]`。
4. **Storage 失败不可重试（Fail-Fast）**：任何 Storage 方法抛错（除调用方主动取消外）都会立即触发 `SessionFailed` 并关闭整个 Session，后续所有调用直接拒绝 `[E-04]`。

最后一条设计乍看反直觉，实则是分布式状态机的关键防呆：如果 Session 层对未知的 Storage 写入超时盲目重试，极易在脑裂或部分写入后污染内存缓存。因此 `pi-mono` 把瞬态重试责任下放给 Storage 后端，Session 自身只在重启后从“已提交状态”重新打开 `[E-04]`。

在运行细节上，`SessionImpl` 还区分了两类监听器与定时器降级路径 `[E-04]`：

- **内部监听器 vs 外部监听器**：调度器等 `#internalListeners` 负责保持内存状态与存储同步，一旦抛错会直接令 Session 失败；外部 `#commitListeners` 则在提交锁释放后运行 `[E-04]`。
- **无定时器宿主兜底**：若运行环境拒绝后台定时器（`#documentTimersUnavailable`），Session 不再维护后台清扫定时器，而是在每次提交结束时就地驱逐过期空闲文档 `[E-04]`。

### 2.2 OpenHands `EventLog`：进程级文件锁与 NFS 协调边界

与 `pi-mono` 抽象 `Storage` 接口不同，`OpenHands/software-agent-sdk` 在本地对话场景下直接把 `EventLog` 落在 `FileStore` 目录下 `[E-09]`。

```python
# OpenHands/software-agent-sdk @ 843a98c19068b4d440955a85cfcfb57a206fceb2
# openhands-sdk/openhands/sdk/conversation/event_store.py:L64-L81
    def __init__(self, fs: FileStore, dir_path: str = EVENTS_DIR) -> None:
        self._fs = fs
        self._dir = dir_path
        # Session 逻辑序号与物理文件名解耦：即使历史事件文件丢失也不错位
        self._id_to_idx: dict[EventID, int] = {}
        self._idx_to_id: dict[int, EventID] = {}
        # On-disk index per log index, recorded only where the two differ (behind
        # a lost event file). The on-disk index names the file and is the
        # event's durable seq; new files are allocated after the highest one.
        self._disk_idx: dict[int, int] = {}
        # 单调递增分配磁盘序号，保证 append-only 写入绝不覆写既有事件
        self._next_disk_idx = 0
        # 隔离文件缺失与 JSON 损坏诊断态，避免局部坏块拖垮整条 Session 恢复
        self._reported_lost = 0
        self._reported_missing: set[EventID] = set()
        self._reported_unreadable: set[str] = set()
        self._event_cache: dict[int, Event] = {}
        # 单机 flock 文件锁与可插拔写守卫（NFS 跨节点须替换 _write_guard）
        self._lock_path = f"{dir_path}/{LOCK_FILE_NAME}"
        self._write_guard = None
        self._length = self._scan_and_build_index()
```

`EventLog` 的精巧之处在于将逻辑序号（`_id_to_idx` / `_idx_to_id`）与磁盘文件序号（`_disk_idx`）解耦 `[E-09]`。即便历史目录中某个事件文件意外丢失或损坏，后续新事件仍按最大磁盘序号 `_next_disk_idx` 单调递增分配，不会覆写或错位既有文件 `[E-09]`。

此外，`EventLog` 在初始化扫描 `_scan_and_build_index()` 时显式记录 `_reported_lost`、`_reported_missing` 与 `_reported_unreadable` 三组诊断状态，使上层观测系统能区分“磁盘文件缺失”与“JSON 反序列化损坏”两类异常 `[E-09]`。

同时它在类文档注释中明确划出了协调失效边界：`LocalFileStore` 依赖操作系统 `flock()` 实现进程间互斥，**在 NFS 或网络文件系统上 `flock()` 并不可靠**，跨节点共享存储必须通过 `set_write_guard` 或外部协调机制替代 `[E-09]`。

### 2.3 `GenerationCheckpoint`：让单轮模型调用可幂等重入

有了耐久的 Session 后，`pi-mono` 的 `HarnessImpl` 直接继承 `SessionImpl`（`class HarnessImpl extends SessionImpl`）`[E-05]`。构造函数把 `rawStorage` 包裹在 Session 失败守卫 `this.storage` 后，再将 `TaskScheduler`、`Submissions` 与 `ConversationViews` 叠加其上 `[E-05]`。

在每次调度执行前，`HarnessImpl.resolveAgent` 会从已提交快照读取 `AgentDoc`，并结合当前工具注册表快照 `RegistrySnapshot` 与宿主配置动态装配代理实例；扩展加载异常则通过 `onReport` 上报为 `extension_error`，避免单个扩展故障拖垮整条 Session `[E-05]`。

其中最核心的持久化事务契约，是 `packages/durable/src/harness/generation.ts` 定义的 `GenerationCheckpoint` 联合类型 `[E-06]`。

![图 2 · pi-mono GenerationCheckpoint 状态机与 ResetEntry 多窗口交接](/images/agent-harness-session-sandbox-virtualization-fig-2.svg)

> **图 2**：`GenerationCheckpoint` 将原本脆弱的单轮模型请求拆解为五个可落盘恢复的显式阶段，并与 `ResetEntry` 共同构成跨上下文窗口的交接闭环。

对照 `generation.ts:L55-L98` 的源码定义，每个阶段只持久化恢复所必需的最小锚点 `[E-06]`：

```ts
// badlogic/pi-mono @ 1402973a9dbe8c627341e04c9744c54953e285ca
// packages/durable/src/harness/generation.ts:L55-L98
export type GenerationCheckpoint =
	| {
			// Harness 阶段 1：持久化压缩任务 ID，崩溃重入时等待同一任务不重复压缩
			phase: "prepare";
			attempt: number;
			compacted?: TaskId<CompactionResult>;
			overflow?: string;
			threshold?: true;
	  }
	| {
			// Harness 阶段 2：锁定 cutoff 快照边界，隔离推理期间的新增 Session 写入
			phase: "request";
			attempt: number;
			compacted?: TaskId<CompactionResult>;
			model: ModelRef;
			thinkingLevel: ModelThinkingLevel;
			streamOptions: ConversationStreamOptions;
			cutoff: EntryId;
	  }
	| {
			// Harness 阶段 3：退避截止时间戳落盘，进程重启后继续等待而非立即重试
			phase: "retry";
			attempt: number;
			compacted?: TaskId<CompactionResult>;
			until: number;
	  }
	| {
			// Harness 阶段 4：持久化异步推理句柄，避免长连接中断丢失后台生成结果
			phase: "poll";
			attempt: number;
			compacted?: TaskId<CompactionResult>;
			model: ModelRef;
			cutoff: EntryId;
			handle: DeferredHandle;
			pollAt: number;
	  }
	| {
			// Harness 阶段 5：记录已派发 tools 与待执行 pending，保证工具断点续跑不重放
			phase: "tools";
			assistant: EntryId;
			tools: TaskId<ToolTaskResult>[];
			pending: string[];
	  };
```

这套显式状态机消除了长程调度中的四类经典故障：

- **防并发压缩重入**：`prepare` 阶段持久化等待中的压缩任务 ID `compacted` 及触发原因（`overflow` 或 `threshold`），恢复时直接等待同一任务结果而不会重复发起压缩 `[E-06]`。
- **防并发写漂移**：`request` 阶段锁定了 `cutoff: EntryId` 与 `streamOptions`；即使在模型流式输出期间用户又向 Session 追加了新消息，崩溃重发时仍严格使用原 `cutoff` 之前的上下文快照 `[E-06]`。
- **异步长尾不断链**：遇到服务端返回延迟句柄时进入 `poll` 阶段，持久化 `DeferredHandle` 与 `pollAt`，避免长连接超时导致生成结果丢失 `[E-06]`。
- **顺序工具可断点续跑**：`tools` 阶段同时记录已派发的 `tools: TaskId[]` 与尚未开始的 `pending: string[]`，进程恢复时无需重跑已完成的工具子任务 `[E-06]`。

当单窗口过长需要“轮班交接”时，`ConversationHandle.reset(handoff)` 会向日志写入一条 `ResetEntry`（`head: "self"` 并附带可选 `handoff` 用户消息）`[E-05]`。历史条目一条不删，但下一轮上下文视图会从这条新起点重新装配。

与内存态 `agentLoopContinue` 相比，两者的恢复边界截然不同：`agentLoopContinue` 要求调用方保证上下文末尾不是 `assistant` 消息（否则直接报错）`[E-03]`；而 `GenerationCheckpoint` 将已发出请求、退避截止时间 `until` 与工具进度全部持久化在 `Session` 中，使任意时刻重启都能精确回到断点 `[E-06]`。

---

## §3 崩溃恢复与 Sandbox 延迟绑定：控制面与执行面的生命周期解耦

当 Harness 进程从崩溃中重启，或者需要把同一会话从旧沙箱迁移到新沙箱时，最棘手的问题是如何处理“已经写入意图、但尚未收到结果”的悬空动作（dangling actions），以及如何避免为尚未执行工具的会话提前分配昂贵的容器资源。

![图 3 · 崩溃恢复与沙箱延迟重建时序](/images/agent-harness-session-sandbox-virtualization-fig-3.svg)

> **图 3**：新 Harness 实例先从 Session 读取检查点与未匹配动作完成上下文重建，再按需从暖池认领无状态的 Sandbox，并通过 Vault 代理隔离长期凭证。

### 3.1 OpenHands 的状态转移守卫与悬空动作扫描

`OpenHands/software-agent-sdk` 在 `ConversationState` 中为控制循环定义了严格的合法状态转移表 `_ALLOWED_TRANSITIONS` `[E-10]`。任何绕过转移表的非法跳跃（例如从 `ERROR` 直接跳回 `IDLE`，或从 `FINISHED`/`PAUSED` 跳入 `STUCK`）都会立即抛出 `InvalidExecutionStatusTransitionError`，防止异常状态被静默持久化 `[E-10]`。

```python
# OpenHands/software-agent-sdk @ 843a98c19068b4d440955a85cfcfb57a206fceb2
# openhands-sdk/openhands/sdk/conversation/state.py:L100-L115,L889-L920
# Harness 状态转移黑名单：禁止异常态静默回跳（如 ERROR 直接跳回 IDLE）
_UNREACHED_MOVES: dict[_Status, frozenset[_Status]] = {
    _Status.PAUSED: frozenset({_Status.STUCK}),
    _Status.FINISHED: frozenset({_Status.STUCK}),
    _Status.ERROR: frozenset({_Status.IDLE}),
}

# 基于状态机白名单守卫所有落盘转移，防止非法状态污染 Session
_ALLOWED_TRANSITIONS: dict[_Status, frozenset[_Status]] = {
    status: frozenset(_Status) - {status} - _UNREACHED_MOVES.get(status, frozenset())
    for status in _Status
}

    @staticmethod
    def get_unmatched_actions(events: Sequence[Event]) -> list[ActionEvent]:
        observed_action_ids: set[EventID] = set()
        observed_tool_call_ids: set[str] = set()
        unmatched_actions = []
        # Search in reverse - recent events are more likely to be unmatched
        # Harness 重启恢复：逆序对齐已闭合的 action_id 与 tool_call_id，定位悬空工具意图
        for event in reversed(events):
            if isinstance(event, (ObservationEvent, UserRejectObservation)):
                observed_action_ids.add(event.action_id)
            elif isinstance(event, AgentErrorEvent):
                # AgentErrorEvent doesn't have action_id, match by tool_call_id
                observed_tool_call_ids.add(event.tool_call_id)
            elif isinstance(event, ActionEvent):
                ...
```

在设计细节上，`ConversationExecutionStatus.is_terminal()` 刻意把 `IDLE` 排除在终态之外 `[E-10]`。因为 WebSocket 建立连接时会先推送初始状态 `IDLE`，若将其视为终态会导致前端误判任务已结束；同时 `ERROR` 与 `PAUSED` 对所有状态保持可达，保证异常处理分支绝不会掩盖原始错误 `[E-10]`。

所有状态变更都必须经由 `ConversationState.transition(to, reason)` 统一写入 `[E-10]`。该赋值语句触发自动持久化钩子并发布 `ConversationStateUpdateEvent`，同时 `block_action()` 与 `block_message()` 将钩子拦截的动作和消息 ID 持久化保存，确保重启后拦截策略依然生效 `[E-10]`。

在服务重启恢复场景下，`get_unmatched_actions()` 反向扫描事件流 `[E-10]`。因为服务器重启后补发的 `AgentErrorEvent` 往往缺失原始 `action_id`，该方法专门通过 `tool_call_id` 集合进行二次对齐，从而准确识别哪些动作仍悬而未决、哪些已被错误事件收尾 `[E-10]`。

主循环推进时，`LocalConversation._run()` 会在持有 `self._state` 锁的临界区内检查 `PAUSED`/`STUCK` 状态、待回复的 `ask_back` 以及 `run_stop` 钩子；而在执行实际 LLM I/O 时释放锁，确保外部暂停指令不会被长耗时推理阻塞 `[E-10][E-11]`。

在接口契约上，`LocalConversation.run()` 还区分了确认模式（首次调用只生成动作并停留在等待确认态，第二次调用才隐式确认执行）与普通模式，并在达到迭代上限或卡死时把状态落为 `ERROR` 或 `STUCK` 而不直接抛异常；相对地，`RemoteConversation.run()` 则会直接抛出 `ConversationRunError` 通知远端调用方 `[E-11]`。

当控制面与沙箱之间的连接参数（如 `host` 或 `api_key`）发生轮换时，`RemoteWorkspace.reset_client()` 会关闭既有 `httpx.Client` 并置空句柄，使下一次文件或命令请求透明重建连接，而无需中断会话主循环 `[E-11]`。

### 3.2 `pi-mono` 的 `ExecutionEnv` 窄接口与按会话延迟绑定

在执行面隔离上，`pi-mono` 没有把沙箱实现硬编码进 Harness，而是定义了极简的 `ExecutionEnv` 接口，只组合 `FileSystem` 与 `Shell` 两大能力 `[E-08]`。

其中 `FileSystem.id` 显式标识文件命名空间：本地 Node.js 环境共享同一个 `id`，而每个独立容器或远端宿主机拥有各自的 `id`，从而让上层工具不会把不同沙箱的同名路径混为一谈 `[E-08]`。

在安全与容错语义上，`FileSystem` 所有方法均返回 `Result<T, FileError>` 而非直接抛异常，使工具层能把“目录误当文件”或“权限不足”作为结构化观测回传给模型 `[E-08]`。其中 `openBinaryReader` 支持 `noFollow` 选项，当末级路径为符号链接时直接返回 `invalid`，阻断软链逃逸；`watch()` 则要求先建立监听覆盖再加载资源，防止加载窗口期漏掉外部文件变更 `[E-08]`。

同时 `Shell.exec` 支持传入字符串或字符串数组——传入数组时直接以 `command[0]` 启动进程而不经过 Shell 解析，从接口层消除参数注入风险；当任务中止或超时时，只清理当前命令派生出的进程树，而 `cleanup()` 仅在宿主环境整体销毁时调用 `[E-08]`。

每次工具任务即将执行时，`HarnessImpl.buildEnv` 才会读取会话中持久化的 `AgentDoc.cwd`，动态调用宿主传入的 `env` 工厂函数解析环境 `[E-05]`。官方示例 `29-sandbox-per-conversation.ts` 展示了这套延迟绑定契约 `[E-08]`：

```ts
// badlogic/pi-mono @ 1402973a9dbe8c627341e04c9744c54953e285ca
// packages/durable/test/examples/29-sandbox-per-conversation.ts:L18-L52
// Sandbox 绑定指针随 Session 持久化，但 fork 时强制重置为 initial 隔离父子工作区
const Sandbox = defineDoc<{ path?: string }>({
	kind: "app.sandbox",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
});

const harness = await Harness.open(
	new MemoryStorage(),
	{
		models,
		registry,
		// Committed reads only; a conversation without a sandbox gets no environment, so its tools fail cleanly.
		// 按需延迟绑定：仅在工具执行前读取已提交 Sandbox 路径，未分配则拒绝越权执行
		env: async ({ conversationId, read }, envContext) => {
			const sandbox = await read.snapshot(Sandbox, conversationId, envContext);
			return sandbox?.path === undefined ? undefined : new NodeExecutionEnv({ cwd: sandbox.path });
		},
	},
	context,
);
```

这里隐藏着一个极关键的安全边界：`Sandbox` 文档显式声明了 `fork: "initial"` `[E-08]`。当用户从某条历史对话分叉（`fork`）出一条新会话时，新会话**不会继承父会话的沙箱路径**；在宿主显式为其分配新沙箱之前，`buildEnv` 返回 `undefined`，任何工具调用都会干净失败，彻底杜绝了跨分支越权读写同一工作区的隐患 `[E-08]`。

### 3.3 OpenHands 的远程工作区、凭证转发与 `SandboxWarmPool`

OpenHands 则沿着进程与网络隔离方向，把执行面推向了独立运行的远端容器与 Kubernetes Pod。`RemoteWorkspace` 底层封装 `httpx.Client`，将文件读写与命令执行通过 HTTP RPC 转发到远端 `agent-server` `[E-11]`。在其两个具体实现中，可以清晰看到从“每会话冷启动”到“暖池化强隔离”的演进 `[E-12]`：

- **`DockerWorkspace`**：为每个会话拉起独立 Docker 容器，默认只通过 `forward_env` 转发 `DEBUG`、`SESSION_API_KEY` 与 `OH_SESSION_API_KEYS_0` 等受控会话鉴权变量，避免宿主机全量环境变量泄漏进容器 `[E-12]`。
- **`AgentSandboxWorkspace`**：对接 Kubernetes `kubernetes-sigs/agent-sandbox` 控制器，直接从预热的 `SandboxWarmPool` 中以**亚秒级**速度认领已就绪 Pod，消除传统 Docker 每会话冷启动延迟 `[E-12]`。

在连接拓扑上，`AgentSandboxWorkspace` 同时兼容开发与生产两类路径：`port_forward` 默认模式通过 `kubectl port-forward` 直连本地 `kind` 或 `minikube` 集群中的 Pod；`direct` 模式则由调用方提供 `sandbox-router`、Gateway 或集群内 DNS 地址 `[E-12]`。

此外，`AgentSandboxWorkspace` 通过修改自定义资源的 `spec.operatingMode` 在 `Suspended` 与 `Running` 之间实现原生 `pause()`/`resume()`，配合持久卷在挂起期间保留工作区文件，并允许在 `SandboxTemplate` 上配置 gVisor 或 Kata `runtimeClass` 提供内核级强隔离 `[E-12]`。

把 `DockerWorkspace` 与 `AgentSandboxWorkspace` 并置对照，可以看到执行面虚拟化的两条成本曲线：

- **本地或单机开发（`DockerWorkspace`）**：零集群依赖，但每个新会话都必须经历镜像检查、容器创建、端口绑定与 `agent-server` 健康检查的完整冷启动链路，难以压低首字延迟 `[E-12]`。
- **生产多租户集群（`AgentSandboxWorkspace`）**：通过 `SandboxWarmPool` 把“启动 Pod 与拉起 `agent-server`”提前移出请求关键路径，代价是需要运维 Kubernetes 控制器、暖池水位与持久卷回收策略 `[E-12]`。

---

## §4 上下文投影、跨系统机制分歧与失效边界

三层虚拟化架构落地后，还有一个决定长程运行成本与稳定性的问题：如果 Session 事件日志在多天任务中膨胀到数万条，每次模型推理都从头扫描全量日志并塞入上下文窗口，延迟与 Token 成本都会迅速失控。

### 4.1 `captureContextBounds`：把上下文窗口降维成增量只读投影

`pi-mono` 在 `packages/durable/src/harness/context.ts` 中给出了克制而高效的工程解法——**双指针增量切片投影** `[E-07]`。

![图 4 · 耐久事件日志与易失上下文窗口切片投影](/images/agent-harness-session-sandbox-virtualization-fig-4.svg)

> **图 4**：`captureContextBounds` 与 `readContextFrom` 利用不可变前缀与头标记锚点，使模型上下文成为耐久日志上的增量只读视图。

`captureContextBounds` 在 Session 串行线上仅用两次 `O(1)` 读取锁定当前窗口的起点（`findLatestHeadMarker` 找到最近的 `ResetEntry`）与终点（`bounds.tail`）`[E-07]`。如果调用方指定了历史截断点 `at`，它会先校验该条目在当前分支是否可见，避免跨分支越界读取 `[E-07]`。

因为 `tail` 及之前的条目不可变，后续扫描即可离开串行线异步执行，不阻塞其他会话提交 `[E-07]`。随后 `readContextFrom` 将可见消息区间切分为 `settled`（最后一条 assistant 消息之前的不可变前缀）与 `open`（最后一条 assistant 消息及之后需动态对齐工具结果的尾部），并复用上一轮缓存的 `ContextRange` `[E-07]`：

- **头标记未变且尾部前进**：仅扫描 `(previous.bounds.tail + 1) .. bounds.tail` 的增量条目，调用 `extendRange` 追加到历史 `settled` 消息之后 `[E-07]`。
- **发生回退或分支切换**：若 `bounds.tail < previous.bounds.tail`，直接基于内存中经 `freezeJson` 冻结的 `previous.entries` 过滤截断 `[E-07]`。
- **发生 `ResetEntry` 重置**：头标记 `id` 变化，自动丢弃旧窗口前缀，仅从新 `head` 开始投影 `[E-07]`。

把 `settled` 与 `open` 拆开的关键原因在于工具调用与结果的乱序到达：在最后一条 `assistant` 消息之前，所有工具结果都已经按协议顺序定型，后续追加的新条目绝对无法改变这一前缀；只有 `open` 区间需要随最新工具结果重排 `[E-07]`。

此外，`readContextFrom` 在缓存 `ContextRange` 时对扫描条目调用 `freezeJson`，并在返回 `ContextView` 时浅拷贝外层数组（`[...view.entries]`、`[...view.messages]`），防止上层编排逻辑意外修改缓存切片 `[E-07]`。

通过这种设计，全量审计历史安全地留在 Session 存储中，而模型每次推理只看到高信噪比的当前工作区切片，既避免了 `O(N)` 重复扫描，又能在上下文膨胀时通过 `ResetEntry` 零成本切换工作窗口 `[E-05][E-07]`。

### 4.2 三系统机制横向对比矩阵

将 Anthropic Managed Agents（Tier A）与 `pi-mono`、`OpenHands/software-agent-sdk`（Tier S）放在同一张机制维度表下对照，可以清晰看出三者在收敛方向上的一致性与工程取舍上的分歧：

| 机制维度 | Anthropic Managed Agents (Tier A) `[E-01][E-02]` | `badlogic/pi-mono` (Tier S) `[E-04]~[E-08]` | `OpenHands/software-agent-sdk` (Tier S) `[E-09]~[E-12]` |
| --- | --- | --- | --- |
| **Session 耐久机制** | 位于上下文之外的只追加耐久事件日志，支持切片与崩溃恢复 | `SessionImpl` 单写变更线 + `Storage` 失败即终止（`SessionFailed`） | `EventLog` 基于 `FileStore` 文件锁 + `_disk_idx` 顺序索引 |
| **Harness 恢复策略** | 无状态 Brain 编排循环，脚手架不固化进持久状态 | `GenerationCheckpoint` 五阶段显式落盘（`cutoff` 保证重发幂等） | `_ALLOWED_TRANSITIONS` 状态转移守卫 + `get_unmatched_actions()` 扫描 |
| **上下文窗口重建** | `Initializer`/`Coding` 分离，靠 `Reset` 与外部进度工件交接 | `ResetEntry(head: "self")` + `captureContextBounds` 增量切片投影 | 事件流遍历与摘要压缩（`condense()`），支持按 `tool_call_id` 对齐 |
| **Sandbox 隔离与凭证** | 按需延迟启动“牲畜”沙箱；凭证驻留 Vault 代理层不入沙箱 | `ExecutionEnv` 窄接口按 `conversationId` 延迟解析，`fork: "initial"` 隔离 | `RemoteWorkspace` HTTP 隔离；`DockerWorkspace` 限转发；`AgentSandboxWorkspace` 暖池 + gVisor/Kata |

> **表 1**：三套系统均将持久状态外置为 append-only 日志并按需绑定执行环境，但在协调原语（单写线 vs `flock`）与沙箱调度（进程内抽象 vs K8s 暖池）上呈现不同工程取舍。

从横向矩阵中可以提炼出三个跨系统一致的架构分界：

- **日志与索引分离**：三套系统均把交互历史写成只追加事件流，而把检查点、未匹配动作或头标记作为可重建的派生状态，从而允许随时丢弃并重建上下文窗口 `[E-02][E-07][E-10]`。
- **协调原语决定部署上限**：`pi-mono` 的内存单写变更线与 `OpenHands` 的 `flock()` 均面向单机或受控单写者；一旦进入多副本共享存储，协调责任必须上移至分布式存储或租约锁 `[E-04][E-09]`。
- **执行面与凭证彻底脱钩**：无论是 Anthropic 的 Vault 代理、`pi-mono` 的 `fork: "initial"` 隔离，还是 OpenHands 的 `forward_env` 白名单与 K8s `runtimeClass`，本质都是把长期凭证挡在不可信执行域之外 `[E-02][E-08][E-12]`。

### 4.3 架构边界、代价与失效条件

三层虚拟化并非银弹，引入边界契约的同时也会带来新的复杂度债务，在工程选型时必须明确其失效条件：

1. **分布式协调失效边界**：`OpenHands` 的 `EventLog` 在注释中明确指出，`flock()` 在 NFS 等网络文件系统上无法保证互斥 `[E-09]`；若将单机文件锁方案直接部署到多副本共享存储，会出现事件索引覆盖。同样，`pi-mono` 的 `SessionImpl` 假设单实例串行变更线，多活写入需要底层 `Storage` 提供乐观锁或租约 `[E-04]`。
2. **网络与序列化开销**：将本地函数调用拆成 `RemoteWorkspace` HTTP RPC 后，高频小文件读写与逐行流式输出会受到网络 RTT 放大 `[E-11]`。`pi-mono` 在 `ShellExecOptions` 中专门设计了 `ShellOutputWindow`（`maxBytes`/`maxLines`/`bytesPerSecond`）与 `ShellSpillOptions` 溢出临时文件机制，正是为了防止慢链路下海量终端输出拖垮控制面 `[E-08]`。
3. **跨沙箱状态丢失风险**：当 Sandbox 真正被当成可随时销毁的“牲畜”时，未提交到 Session 或远程持久卷的本地临时文件、后台守护进程与内存变量会在重建后归零 `[E-02][E-12]`。因此业务代码必须把一切需跨崩溃保留的工作产物显式落入持久卷或 Git/Session 工件中 `[E-01][E-12]`。

### 4.4 落地三层虚拟化的四条工程门禁

在把既有单体 Agent 改造为三层解耦架构时，建议按以下四条可核验的工程门禁逐项验收：

1. **状态归属门禁**：检查内存对象中是否仍残留“重启即不可恢复”的进度字段；凡跨轮次必须保留的检查点、未匹配动作与沙箱绑定指针，一律落入 append-only Session `[E-04][E-06][E-10]`。
2. **重放幂等门禁**：检查模型重试与工具重放路径是否锁定了 `cutoff EntryId` 与 `tool_call_id` 去重表，避免并发写入或重启后重复执行副作用工具 `[E-06][E-10]`。
3. **分叉隔离门禁**：检查会话 `fork` 时是否显式清空或重新分配沙箱指针（如 `fork: "initial"`），禁止子分支静默继承父分支的可写工作区 `[E-08]`。
4. **凭证最小暴露门禁**：检查高权限 OAuth/API 密钥是否驻留在 Harness 或 Vault 代理层；若必须向容器转发鉴权变量，须采用 `forward_env` 白名单与会话级短期令牌 `[E-02][E-12]`。

---

## 总结与重点回溯

长程 Agent 系统的演进正在复刻操作系统虚拟化硬件的路径：把易失的模型上下文还原为“寄存器/L1 缓存”，把 append-only 的 Session 确立为“持久磁盘真相”，把可随时重启升级的 Harness 变成“无状态调度器”，再把高风险、短寿命的 Sandbox 降维成可按需从暖池认领的“外设容器”。只有当这三条故障域的契约边界被严格写进状态机与隔离接口，系统才能在不牺牲安全性的前提下实现跨小时恢复与低延迟启动。

在工程落地时，核心判据始终围绕两件事展开：第一，任何跨崩溃不能丢失的进度都必须外置到耐久 Session 并锁定幂等边界；第二，任何不可信代码执行都必须被隔离在可销毁且无长期凭证的 Sandbox 中。下表汇总了全文的五条核心工程判据及其适用边界，供架构评审时快速反查：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| **三层故障域解耦判据** | 适用于长程多工具、多租户隔离场景；单轮无状态问答无需承担跨层 RPC 开销 | §1.1, §1.2 | 图 1 / `E-01`, `E-02` |
| **Session 唯一真相源判据** | 跨轮次状态（检查点、未匹配动作、沙箱指针）必须落盘；单机 `flock` 在 NFS 上失效 | §2.1, §2.2, §4.3 | `E-04`, `E-09` |
| **生成阶段幂等恢复判据** | 必须锁定 `cutoff EntryId` 与 `tool_call_id` 对齐，防止重放漂移或悬空动作丢失 | §2.3, §3.1 | 图 2, 图 3 / `E-06`, `E-10` |
| **Sandbox 延迟绑定与凭证隔离** | 凭证留在 Harness/Vault 层不入沙箱；`fork` 分叉禁止继承父沙箱；高频输出需窗口限流 | §3.2, §3.3, §4.3 | 图 3 / `E-02`, `E-08`, `E-12` |
| **上下文只读切片投影判据** | 上下文窗口由 `HeadMarker..tail` 增量派生；需以 `ResetEntry` 定期重置对抗退化 | §2.3, §4.1 | 图 4, 表 1 / `E-05`, `E-07` |

---

## 参考资料

- `[E-01]` Anthropic Engineering — *Effective harnesses for long-running agents* (`https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents`, Retrieved: `2026-12-03`, Tier A)
- `[E-02]` Anthropic Engineering — *Scaling Managed Agents: Decoupling the brain from the hands* (`https://www.anthropic.com/engineering`, Published: `2026-04-08`, Retrieved: `2026-12-03`, Tier A)
- `[E-03]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/agent/src/agent-loop.ts:L38-L120` (Tier S)
- `[E-04]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/durable/src/session/session.ts:L76-L150` (Tier S)
- `[E-05]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/durable/src/harness/harness.ts:L118-L125,L184-L260` (Tier S)
- `[E-06]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/durable/src/harness/generation.ts:L55-L98` (Tier S)
- `[E-07]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/durable/src/harness/context.ts:L24-L98` (Tier S)
- `[E-08]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/durable/src/env/index.ts:L209-L215,L359-L374` & `packages/durable/test/examples/29-sandbox-per-conversation.ts:L18-L71` (Tier S)
- `[E-09]` `OpenHands/software-agent-sdk` @ `843a98c19068b4d440955a85cfcfb57a206fceb2`, `openhands-sdk/openhands/sdk/conversation/event_store.py:L45-L86` (Tier S)
- `[E-10]` `OpenHands/software-agent-sdk` @ `843a98c19068b4d440955a85cfcfb57a206fceb2`, `openhands-sdk/openhands/sdk/conversation/state.py:L51-L115,L831-L920` (Tier S)
- `[E-11]` `OpenHands/software-agent-sdk` @ `843a98c19068b4d440955a85cfcfb57a206fceb2`, `openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L2647-L2715` & `openhands-sdk/openhands/sdk/workspace/remote/base.py:L52-L90` (Tier S)
- `[E-12]` `OpenHands/software-agent-sdk` @ `843a98c19068b4d440955a85cfcfb57a206fceb2`, `openhands-workspace/openhands/workspace/docker/workspace.py:L53-L96` & `openhands-workspace/openhands/workspace/agent_sandbox/workspace.py:L1-L90` (Tier S)
