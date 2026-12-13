---
title: "多 Agent 协同运行时原理解析"
description: "多 Agent 拆分的真正瓶颈不是并发加速，而是上下文隔离与传话筒失真。本文基于 openai/codex、badlogic/pi-mono 与 OpenHands/software-agent-sdk 的真实源码，拆解多 Agent 协同运行时的四大底层机制：协同拓扑分水岭、会话 Fork 双策略与写隔离、单父线程图谱与级联剪枝，以及零轮询消息板与跨进程沙箱边界。"
publishedAt: "2026-12-06"
tags: ["Multi-Agent", "Subagent", "上下文隔离", "Codex", "OpenHands", "Pi"]
draft: false
featured: false
series: "多智能体协同协议与 A2A 分布式编排"
---

# 多 Agent 协同运行时原理解析

**TL;DR：** 主 Agent 派生子 Agent 的第一性动机不是并发提速，而是用可控的 **3x–10x Token 税**换取上下文隔离，同时防范跨代理“传话筒失真”。对照 `openai/codex`、`badlogic/pi-mono` 与 `OpenHands/software-agent-sdk` 的一手源码可以看到，现代多 Agent 运行时围绕四项硬不变量展开：Hub-and-Spoke 与消息板拓扑分界、Fork 拷贝的 `asOf`/`current` 双策略写隔离、单父线程图谱的 `Some(Open)` 整枝剪除，以及查表不拉起接收方的零轮询唤醒。

## 前言

把一个复杂任务拆给 5 个并行子 Agent，直觉上应该快 5 倍，现实中却常常更慢、更贵，还更容易把代码改坏。Anthropic 在工程实践中指出，Subagent 的本质是**上下文隔离（Context Isolation）**——把探索性试错的噪音关在独立窗口里，代价是 **3x–10x** 的额外 Token 消耗（E-09）。

另一侧的失控来自协作语义。Cognition 在《Don't Build Multi-Agents》中尖锐点明：当多个写 Agent 并行修改共享状态时，子代理之间互相传递摘要会产生“传话筒失真”，彼此基于未同步的隐式假设做决策，最终在合流期集中爆雷（E-08）。

> **核心命题卡**
> - **核心问题**：多 Agent 协同运行时如何在避免“传话筒失真”与“上下文互相踩踏”的前提下，完成任务派生、状态分叉、生命周期追踪与跨进程唤醒？
> - **核心判断**：协同架构的关键不在提示词编排，而在运行时的四条硬边界——拓扑上隔离共享写、分叉时区分快照与实时态、图谱上强制单父防环、路由时绝不隐式复活已关闭会话。
> - **适用边界**：面向需要派生子会话、隔离上下文或跨进程执行的多 Agent 运行时；单线程顺序工具调用或无状态并行 Map-Reduce 无需引入线程图谱与消息板。
> - **跳读索引**：协同拓扑分水岭 → §1；Fork 与写隔离 → §2；线程图谱与级联清理 → §3；零轮询唤醒与跨进程边界 → §4；选型矩阵与重点回溯 → §5。

---

## §1 协同拓扑分水岭：受控委托 vs 异步消息板

把多 Agent 协作看作公司分工，立刻会遇到两条截然不同的组织架构：**Hub-and-Spoke（中心辐射委托）**与 **Peer-to-Peer（异步消息板团队）**。

在 Hub-and-Spoke 模式下，父会话像唯一的总架构师，只把只读检索或完全隔离的子任务派发给子会话，子会话之间禁止横向直连。这种拓扑天然压制了隐式假设冲突，因为所有上下文合成与最终决策权都收敛在父会话手中（E-08、E-09）。

![图 1 · 多 Agent 协同拓扑分水岭：Hub-and-Spoke 委托 vs Peer-to-Peer 消息板](/images/subagent-fork-and-message-routing-internals-fig-1.svg)

> **图 1**：Hub-and-Spoke 用单向汇报换取全局一致性，而 Peer-to-Peer 消息板用异步解耦换取多角色并发，但必须补齐单父图谱与清理契约。

早期控制面常把 Hub-and-Spoke 做成进程内同步阻塞调用。以 `OpenHands/software-agent-sdk` 已弃用的 `DelegateExecutor` 为例，它在同一进程内维护 `self._sub_agents` 字典并阻塞等待 `LocalConversation` 返回（E-06）：

```python
# openhands-tools/openhands/tools/delegate/impl.py:L35-62 (trimmed)
class DelegateExecutor(ToolExecutor):
    """Deprecated since v1.60.0 and scheduled for removal in v1.65.0."""

    def __init__(
        self,
        max_children: int = 5,
        confirmation_handler: ConfirmationHandler | None = None,
    ):
        # 1. 硬限制同进程并发子代理上限，防止上下文与线程爆炸
        self._parent_conversation: LocalConversation | None = None
        self._sub_agents: dict[str, LocalConversation] = {}
        self._max_children: int = max_children
        # 2. 遇到 WAITING_FOR_CONFIRMATION 时通过同步回调向上冒泡审批
        self._confirmation_handler = confirmation_handler
```

进程内同步委托实现简单，却有两个致命瓶颈：父 Agent 在子任务运行期间被完全卡死，且所有子会话共享宿主进程的资源与故障域。因此 OpenHands 在 v1.60.0 将其标记弃用，转向跨进程独立沙箱派生（E-07）。

与之相对，`openai/codex` 与 Claude Code Agent Teams 走向了 Peer-to-Peer 异步消息板。Worker 拥有独立工作区，通过共享消息板投递状态与接力；但一旦放开横向通信，运行时就必须解决**状态分叉防踩踏**与**孤儿会话级联清理**两道难题。

---

## §2 上下文 Fork 与写隔离：双策略拷贝与事务边界

子 Agent 启动时，通常需要继承父会话截至某一刻的上下文。如果直接让父子共享同一份持久化会话文档，子代理的试错写入会瞬间污染父会话的回放历史。

`badlogic/pi-mono` 的会话持久化层给出了极其克制的解法：像数据库 MVCC 快照一样，把分叉点前后的文档拆成 **`"asOf"`（历史定格）** 与 **`"current"`（实时继承）** 两条独立拷贝路径（E-04）。

![图 2 · Pi 会话 Fork 双策略文档拷贝与写隔离边界](/images/subagent-fork-and-message-routing-internals-fig-2.svg)

> **图 2**：`prepareForkDocumentCopies` 通过双策略扫描区分历史快照与实时态，并用 `copiedAddresses` 集合阻断同一目标地址被双源覆盖的冲突。

在 `forks.ts` 中，`prepareForkDocumentCopies` 先定位分叉条目 `at` 对应的 `commitSeq`，再分两次扫描收集需要复制到 `childConversationId` 的文档（E-04）：

```ts
// packages/durable/src/session/forks.ts:L26-59
export async function prepareForkDocumentCopies(
	storage: Storage,
	parentConversationId: ConversationId,
	at: EntryId,
	childConversationId: ConversationId,
	context: Context,
): Promise<readonly ForkDocumentCopy[]> {
	const entry = await storage.entry(parentConversationId, at, context);
	if (entry === undefined) throw new Error(`Entry ${at} is not visible from conversation ${parentConversationId}`);

	const copies: ForkDocumentCopy[] = [];
	const copiedAddresses = new Set<string>();
	// 1. 历史快照文档：严格锁定在分叉点 entry.commitSeq 时的状态
	await collectCopies(
		storage,
		{ kind: "conversation", conversationId: entry.entry.conversationId },
		entry.commitSeq,
		"asOf",
		childConversationId,
		copies,
		copiedAddresses,
		context,
	);
	// 2. 实时态文档：直接取父会话当前最新状态（policy === "current"）
	await collectCopies(
		storage,
		{ kind: "conversation", conversationId: parentConversationId },
		"current",
		"current",
		childConversationId,
		copies,
		copiedAddresses,
		context,
	);
	return copies;
}
```

这段逻辑里藏着一个极易被忽略的防御细节：两次 `collectCopies` 共用同一个 `copiedAddresses` 集合（`forks.ts:L87-91`）。一旦父会话中某份文档同时命中了两条策略的拷贝条件，函数会直接抛出 `Error` 终止分叉，绝不允许后扫到的文档静默覆盖前者。

扫描过程以 `SCAN_PAGE_SIZE = 256` 分页拉取父会话文档，避免长会话分叉时一次性加载过多记录；拷贝产物会保留原文档的 `history` 属性（`"latest"` 仅保留最新态，`"rewindable"` 保留可回溯历史），确保子会话继承一致的回放语义。

而在写隔离边界上，`transaction.ts` 通过 `SubmissionChange` 状态机把待处理输入严格锁定在单会话事务内（E-05）：队列中的请求（`queued`）必须先经事务落盘为 `placed` 并绑定具体 `entry` 位置，才允许被应答；一旦进入 `done` 或 `unanswered` 终态便不可逆转。子会话即便在自己的空间里把状态写乱，也无法跨越 `scope: childConversationId` 回写父会话的提交序列。

---

## §3 线程图谱与级联清理：单父约束与整枝剪除

当一个子 Agent 还能继续派生孙 Agent 时，运行时的关系就从一维列表膨胀为一棵多级派生树。如果缺乏持久化拓扑账本，一旦某个中间节点异常退出或被用户手动关闭，底下的孙节点就会沦为失控的后台孤儿进程。

`openai/codex` 在 `AgentGraphStore` trait 中用两条极简的图论不变量锁死了这个问题（E-01、E-02）。

![图 3 · Codex AgentGraphStore 单父图谱与 Some(Open) 整枝剪除](/images/subagent-fork-and-message-routing-internals-fig-3.svg)

> **图 3**：单父约束在数据结构层杜绝了派生环路，而逐边生效的 `Some(Open)` 过滤确保父边一旦关闭，整棵子树立即从活跃视图中剪除。

细读 `codex-rs/agent-graph-store/src/store.rs` 的接口契约，可以发现三个经过深思熟虑的设计约束（E-01）：

```rust
// codex-rs/agent-graph-store/src/store.rs:L24-61 (trimmed)
pub trait AgentGraphStore: Send + Sync {
    // 1. 单父约束：child_thread_id 最多只有一个持久化父节点，重插会覆盖原父边，从结构上防成环
    // 2. 边先于历史落盘：允许在子线程元数据/历史写入前发布边，消除“已启动但不可见”的竞态窗
    fn upsert_thread_spawn_edge(
        &self,
        parent_thread_id: ThreadId,
        child_thread_id: ThreadId,
        status: ThreadSpawnEdgeStatus,
    ) -> AgentGraphStoreFuture<'_, ()>;

    // 更新入边生命周期（Open / Closed），对不存在的 child 幂等空操作
    fn set_thread_spawn_edge_status(
        &self,
        child_thread_id: ThreadId,
        status: ThreadSpawnEdgeStatus,
    ) -> AgentGraphStoreFuture<'_, ()>;

    // 3. 按深度 BFS 遍历（同层按 thread_id 稳定排序）；status_filter 作用于每一条经过的边
    //    若传入 Some(Open)，遇到 Closed 边会整枝剪除，即使孙节点自身入边为 Open 也不返回
    fn list_thread_spawn_descendants(
        &self,
        root_thread_id: ThreadId,
        status_filter: Option<ThreadSpawnEdgeStatus>,
    ) -> AgentGraphStoreFuture<'_, Vec<ThreadId>>;
}
```

这里最关键的工程巧思在于**“边先于历史落盘”**与**“逐边剪枝”**的配合：

- **消除启动竞态**：如果等子线程初始化完历史记录再写图谱，父线程在启动瞬间崩掉就会留下无主子进程；先落盘边关系，控制面在任何时刻都能通过列表方法发现它（E-01）。
- **O(1) 逻辑剪枝**：`ThreadSpawnEdgeStatus` 只有 `Open` 和 `Closed` 两态（E-02）。关闭某个中层分支时，控制面只需修改一条入边状态；`list_thread_spawn_descendants(..., Some(Open))` 在 BFS 遍历时遇到 `Closed` 边就会整枝跳过，不必在关停瞬间递归锁死整棵子树。

---

## §4 零轮询唤醒与跨进程边界：消息板调度 vs 沙箱置备

拓扑与状态隔离建好之后，最后一个运行时难题是**通信与唤醒**：消息发出去之后，接收方如果正处于休眠或尚未启动，控制面该怎么办？

在这个问题上，Codex 与 OpenHands 分别代表了**“异步消息板解耦”**与**“跨进程沙箱强边界”**两种工程答案。

![图 4 · 零轮询唤醒（Codex）vs 跨进程沙箱置备（OpenHands）](/images/subagent-fork-and-message-routing-internals-fig-4.svg)

> **图 4**：Codex 禁止消息板在查表时隐式复活接收方，而 OpenHands 用独立 HTTP 端点与 `300.0s` 超时窗口接住跨进程 Worktree/Sandbox 的冷启动耗时。

在 Codex 的 `agent-message-board-host` 中，模块文档开头就立下了一条铁律（E-03）：

> *"It never starts or restores recipients during lookup. Notifications use ordinary agent-message scheduling. Permanent board deletion uses the thread store's existing host cleanup callback."*

这条边界极其重要：消息板只负责存储帖子（`PostPreview`）与索引路由，**查表绝不主动启动或恢复接收方**。如果允许一次消息查询顺手把已关闭的线程重新拉起，就会瞬间击穿 §3 的 `Closed` 生命周期语义，引发幽灵唤醒死循环。通知统一降级为普通的 `agent-message` 调度，永久清理则复用 `thread_store` 既有的宿主回调。

而在 OpenHands 演进后的 `start_child_conversation` 中，父子已经不在同一个 Python 进程里，而是通过内部 HTTP 接口跨进程派生带独立 Worktree 或 Sandbox 的子会话（E-07）：

```python
# openhands-tools/openhands/tools/child_conversation/impl.py:L30-49
INTERNAL_SERVER_URL_ENV = "OH_INTERNAL_SERVER_URL"
DEFAULT_INTERNAL_SERVER_URL = "http://127.0.0.1:8000"
# 1. 复用 agent-server 自身导出的会话密钥，通过 X-Session-API-Key 鉴权，不越权铸造新凭据
SESSION_API_KEY_ENVS = ("OH_SESSION_API_KEYS_0", "SESSION_API_KEY")
SESSION_API_KEY_HEADER = "X-Session-API-Key"
# 2. 覆盖 Worktree/Sandbox 冷启动置备耗时，显式替代 httpx 默认的 5 秒短超时
CHILD_LAUNCH_TIMEOUT_SECONDS = 300.0

def default_launch_url(parent_conversation_id: UUID) -> str:
    """Child-launch endpoint of the agent-server running this tool."""
    return (
        f"{internal_server_url()}/api/conversations/{parent_conversation_id}/children"
    )
```

把 `CHILD_LAUNCH_TIMEOUT_SECONDS` 从客户端默认的 5 秒拉宽到 `300.0` 秒，正是跨进程沙箱化的真实物理代价：拉起容器、挂载 Worktree 与安装依赖可能需要数十秒乃至数分钟，超时过短会导致大量“服务端已建好沙箱、调用方却误判失败重试”的孤儿资源泄漏（E-07）。

---

## §5 选型矩阵与总结回溯

把三套开源代码库与两篇前沿工程基准放在同一张坐标系下，多 Agent 协同运行时的机制取舍一目了然：

| 机制维度 | `openai/codex`（异步消息板 + 图谱） | `badlogic/pi-mono`（事务会话分叉） | `OpenHands`（跨进程沙箱派生） | 对应失效边界 |
| --- | --- | --- | --- | --- |
| **协同拓扑** | Peer-to-Peer 消息板 + 派生树 | 会话级 Fork 隔离副本 | Hub-and-Spoke（由进程内演进至跨进程） | 无约束并发写会触发传话筒失真（E-08） |
| **上下文隔离** | Thread 级独立会话与工作区 | `asOf(commitSeq)` + `current` + `copiedAddresses` 守卫 | 独立 `child_conversation` + 沙箱隔离 | 缺乏写隔离会导致父子互相踩坏日志（E-04） |
| **生命周期与清理** | `AgentGraphStore` 单父防环 + `Some(Open)` 整枝剪除 | `SubmissionChange` 事务终态不可变 | 旧版 `max_children=5`；新版由 `agent-server` 托管 | 历史后于边落盘或未剪枝会产生孤儿（E-01） |
| **唤醒与超时边界** | 查表不拉起接收方，走普通 `agent-message` | 事务提交驱动状态流转 | `POST .../children` + `X-Session-API-Key` + `300.0s` | 查表隐式复活线程会破坏关闭语义（E-03） |

> **表 1**：Codex、Pi 与 OpenHands 在多 Agent 协同运行时四大核心机制上的源码级实现对比与失效边界。

做运行时选型时，建议守住三条底线：

1. **优先单线程，只为隔离派生**：能用单线程 Context Engineering 解决的任务不要强拆多 Agent，避免白付 3x–10x Token 税与传话筒失真（E-08、E-09）。
2. **分叉必做写隔离与冲突守卫**：需要从历史节点派生探索分支时，显式区分不可变快照（`asOf`）与实时状态（`current`），并在合并写入前校验地址冲突（E-04、E-05）。
3. **图谱先行、查表只读**：多级派生必须持久化单父边且边先于历史落盘；消息路由与查表绝不越权拉起已关闭或休眠的接收方（E-01、E-03）。

---

## 总结与重点回溯

**多 Agent 协同运行时不是“多开几个并发协程”，而是一套围绕上下文隔离、单父拓扑一致性与跨进程故障边界构建的状态机。** 只有把写隔离、图谱剪枝和唤醒边界写进运行时不变量（而不是祈祷提示词自觉），多 Agent 协同才不会演变成失控的 Token 粉碎机。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据编号 |
| --- | --- | --- | --- |
| 派生 Subagent 的第一性动机是上下文隔离而非加速 | 需承受 3x–10x Token 税；无约束并行写会触发传话筒失真 | 前言、§1 | 图 1、E-08、E-09 |
| Hub-and-Spoke 同步委托不宜长期停留在进程内阻塞 | 阻塞父线程且共享故障域；`DelegateExecutor` 已于 v1.60.0 弃用 | §1、§4 | 图 1、图 4、E-06、E-07 |
| 会话 Fork 须区分 `asOf` 与 `current` 并防地址冲突 | 双源命中同一目标地址时必须抛错阻断覆盖，子写入不回溯父日志 | §2 | 图 2、E-04、E-05 |
| `AgentGraphStore` 强制单父防环且边先于历史落盘 | 消除子线程启动瞬间不可见的竞态；对不存在的 child 幂等更新 | §3 | 图 3、E-01 |
| `list_thread_spawn_descendants` 用 `Some(Open)` 逐边剪枝 | `Closed` 边下方的 `Open` 孙节点会被整枝跳过，避免遍历孤儿 | §3 | 图 3、E-01、E-02 |
| 消息板查表绝不主动启动或恢复接收方 | 通知降级为普通 `agent-message`，防止隐式复活已关闭会话 | §4 | 图 4、E-03 |
| 跨进程沙箱派生需 `300.0s` 超时与会话密钥透传 | 覆盖 Worktree/Sandbox 冷启动耗时，防止客户端短超时误判重试 | §4、§5 | 图 4、表 1、E-07 |

---

## 参考文献

- **[E-01]** `openai/codex` @ `42248f5`, `codex-rs/agent-graph-store/src/store.rs:L17-62`（`AgentGraphStore` 单父约束、边先于历史落盘与 `list_thread_spawn_descendants` 逐边 BFS 过滤）。
- **[E-02]** `openai/codex` @ `42248f5`, `codex-rs/agent-graph-store/src/types.rs:L4-12`（`ThreadSpawnEdgeStatus` 的 `Open` / `Closed` 两态定义）。
- **[E-03]** `openai/codex` @ `42248f5`, `codex-rs/agent-message-board-host/src/lib.rs:L1-6`（消息板宿主契约：查表不拉起接收方、普通 `agent-message` 调度与 `thread_store` 清理回调）。
- **[E-04]** `badlogic/pi-mono` @ `1402973`, `packages/durable/src/session/forks.ts:L17-59,L61-97`（`prepareForkDocumentCopies`、`ForkPolicy` 与 `copiedAddresses` 冲突守卫）。
- **[E-05]** `badlogic/pi-mono` @ `1402973`, `packages/durable/src/session/transaction.ts:L60-79`（`SubmissionChange` 状态流转与分叉写隔离边界）。
- **[E-06]** `OpenHands/software-agent-sdk` @ `843a98c`, `openhands-tools/openhands/tools/delegate/impl.py:L35-62`（已弃用的 `DelegateExecutor`、`max_children = 5` 与 `ConfirmationHandler` 同步回调）。
- **[E-07]** `OpenHands/software-agent-sdk` @ `843a98c`, `openhands-tools/openhands/tools/child_conversation/impl.py:L30-49`（`start_child_conversation`、`X-Session-API-Key` 与 `CHILD_LAUNCH_TIMEOUT_SECONDS = 300.0`）。
- **[E-08]** Cognition（Walden Yan, 2025-06），*Don't Build Multi-Agents* —— 上下文碎片化（传话筒失真）与隐式架构假设冲突分析。
- **[E-09]** Anthropic Engineering，*Building Effective Agents* & Claude Code Subagents / Agent Teams —— Subagent 上下文隔离（3x–10x Token 税）、Hub-and-Spoke vs Peer-to-Peer 与系统 Hook 护栏边界。
