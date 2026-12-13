---
title: "Coding Agent 动态出站网络审批与延迟归因原理解析"
description: "基于 openai/codex 源码拆解 Coding Agent 动态出站网络审批的三大底层机制：SyncMutex 同步析构守卫、单执行请求合并与主机级人工审批串行化，以及跨出工具临界区后的异步排空与三态延迟归因。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "Network", "Security"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 动态出站网络审批与延迟归因原理解析

**TL;DR：** 给 Coding Agent 挂接出站网络代理时，难点在于运行期并发控制与拒绝归属。`openai/codex` 的 `network_approval.rs` 用 `SyncMutex` 守卫解决异步析构死锁，以 `PendingHostApprovalKey` 与主机 `Semaphore` 收敛审批风暴，并靠 `DeferredNetworkApproval` 消除并发误报。

## 前言

让 Coding Agent 在沙箱里跑测试或拉取依赖时，出站网络权限很难在工具启动前一次性猜全。静态放行整段公网过宽，全量断网又会让包管理器和 API 探测寸步难行，动态出站代理审批因此成为控制面的必经之路。

一旦把审批拦截点放到出站代理层，异步并发与所有权生命周期会立刻撕开三个口子：工具协程中途被取消时如何保证清理不泄漏、同一执行并发打向同一域名时如何避免弹出十几个重复确认框、以及代理层拦截到拒绝事件后如何准确归还给对应的工具调用。

> **核心命题卡**
> - **核心问题**：在异步 Rust 运行时中，动态出站网络审批控制面如何兼顾析构期同步清理、并发审批合并、Fail-Closed 兜底与精准的错误归因？
> - **核心判断**：所有权与锁域必须按“是否跨越异步边界”物理切分——注册表与活跃句柄采用 `std::sync::Mutex` 保障 `Drop` 同步出栈，会话策略提交使用 `tokio::sync::Mutex`，而代理入站归因在缺乏显式 Tag 并发场景下宁可退化为 `Ambiguous` 也不做错误嫁接。
> - **适用边界**：面向需要运行期按主机/协议/端口动态授权的 Coding Agent 代理沙箱；纯离线沙箱或仅依赖静态 CIDR 防火墙的无状态执行器无需此状态机。
> - **跳读索引**：异步析构与双锁域切分 → §1；请求合并与 Owner 失效闭环 → §2；延迟排空与三态归因边界 → §3；工程权衡矩阵 → §4；总结与索引 → §末。

---

## §1 为什么异步运行时里的注册守卫必须用 SyncMutex 而非 tokio Mutex

在 Rust 异步任务中，工具调用随时可能因为用户按下中止键或超时而被外层 `select!` 强制丢弃（Drop）。Rust 的 `Drop::drop` 是纯同步函数，内部既不能调用 `.await`，也无法安全等待异步互斥锁。

如果保存活跃工具调用的注册表使用了 `tokio::sync::Mutex`，一旦持有注册句柄的任务在被取消时进入 `Drop`，析构函数便无法异步获取锁来注销自己。要么被迫用 `try_lock` 漏掉清理并留下僵尸条目，要么退化为 `block_on` 引发运行时线程死锁。

![图 1 · 网络审批 RAII 生命周期与延迟完成状态流](/images/network-approval-raii-lifecycle.svg)

> **图 1**：`NetworkApprovalRegistration` 仅持 `Weak<SyncMutex<NetworkApprovalCallState>>` 引用，确保表不拥有守卫且在 `Drop` 或 `finish()` 时均能同步清理 `active_calls` 并提取拒绝结果。

每次工具调用发起时，宿主都会构造 `NetworkApprovalSpec`，将 `tool_name`、`command`、`environment_id`、`permission_profile` 与 `network_policy` 绑定到本次注册上下文。

`openai/codex` 在 `NetworkApprovalService` 中将锁域明确切分为两层：短临界区状态机使用 `std::sync::Mutex`（源码别名 `SyncMutex`），跨 `.await` 点的会话级策略持久化才使用 `tokio::sync::Mutex`。

```rust
// codex-rs/core/src/tools/network_approval.rs (依据 evidence-manifest.md 锚点整理)
pub(crate) struct NetworkApprovalRegistration {
    registration_id: String,
    // 1. 弱引用打破循环所有权：CallState 映射表不拥有守卫，守卫随工具/延迟句柄销毁
    calls: Weak<SyncMutex<NetworkApprovalCallState>>,
    // 2. 幂等收敛槽位：保证 Drop 与显式 finish() 至多只消费一次最终结果
    finish_outcome: SyncOnceLock<Option<String>>,
}

struct NetworkApprovalCallState {
    // 3. 保持插入顺序，供 Untagged 入站扫描判定唯一活跃调用
    active_calls: IndexMap<String, Arc<ActiveNetworkApprovalCall>>,
    call_outcomes: HashMap<String, String>,
}
```

在这套不变量下，`NetworkApprovalRegistration` 的所有权模型有三条硬约束：

- **表不拥有守卫**：`NetworkApprovalCallState` 只存 `Arc<ActiveNetworkApprovalCall>`，真正的生命周期守卫由调用栈上的 `ActiveNetworkApproval` 或 `DeferredNetworkApproval` 持有。
- **SyncMutex 绝不跨 await**：`calls` 与 `pending_host_approvals` 的锁只在微秒级内存映射读写期间持有，拿到句柄或写入状态后立刻释放，绝不携带锁跨越异步挂起点。
- **异步策略锁独立隔离**：`session_policy_commit_lock`、`session_approved_hosts` 与 `session_denied_hosts` 需要配合异步会话策略写入与远程交互，因此保留在 `tokio::sync::Mutex` 域内。

| 状态字段 | 锁原语 | 持有阶段 | 设计动因 |
| --- | --- | --- | --- |
| `calls` (`active_calls` / `call_outcomes`) | `std::sync::Mutex` | 同步注册、入站归因、`Drop`/`finish` | `Drop` 无法 `.await`，必须保证同步出栈与零泄漏 |
| `pending_host_approvals` | `std::sync::Mutex` | 并发查询、Owner 写入或析构清理 | Owner 异常取消时需在 `Drop` 内同步置 `Deny` 并清理 |
| `session_policy_commit_lock` | `tokio::sync::Mutex` | 审批通过后提交会话策略 | 涉及异步策略持久化与跨协程串行化提交 |
| `session_approved_hosts` / `session_denied_hosts` | `tokio::sync::Mutex` | 会话级缓存读写 | 与会话策略提交在同一异步临界区内保持原子性 |

> **表 1**：`NetworkApprovalService` 内部双锁域切分边界与选用动因对照。

---

## §2 单执行并发请求如何通过 HostApprovalKey 合并并由 Owner 兜底

一个构建命令（例如 `cargo test` 或 `npm install`）启动后，子进程往往会在几十毫秒内向同一个Registry域名同时发起十余条 TCP/HTTPS 连接。如果不做请求合并，控制面就会在同一轮对话里连续弹出十几张一模一样的人工审批卡片。

为了把审批风暴压成单次交互，`codex` 在 `PendingNetworkApprovals` 中设计了两级并发控制：先在单次执行内部按 `PendingHostApprovalKey` 合并等待，再跨执行按 `HostApprovalKey` 串行化人工弹窗。

![图 2 · 单执行请求合并、主机串行门禁与 Owner 失效闭环](/images/network-approval-coalesce-owner.svg)

> **图 2**：同一次执行内的并发请求共享同一个 `PendingHostApproval` 等待广播，而 `PendingHostApprovalOwner` 在异常 `Drop` 时会默认写入 `Deny` 并按指针代际校验安全退场。

首先看归并键的归一化逻辑。`HostApprovalKey` 将主机名统一转为小写（`host.to_ascii_lowercase()`），并绑定 `environment_id`、协议（`"http"`、`"https"`、`"socks5-tcp"`、`"socks5-udp"`）与 `port`。只有这四元组完全一致，才视为同一网络目标。

在此基础上，`PendingHostApprovalKey` 进一步叠加了 `turn_id` 与 `Option<String>` 类型的 `execution_id`。这意味着**并发合并严格限定在同一次执行上下文内**——当多个并发连接命中同一个键时，只有首个抢占到键的协程成为 Leader，其余协程则挂起在 `PendingHostApproval` 的 `tokio::sync::Notify` 上等待广播。

```rust
// codex-rs/core/src/tools/network_approval.rs (依据 evidence-manifest.md 锚点整理)
struct HostApprovalKey {
    environment_id: String,
    host: String, // 构造时统一执行 to_ascii_lowercase()
    protocol: &'static str, // "http" | "https" | "socks5-tcp" | "socks5-udp"
    port: u16,
}

struct PendingHostApproval {
    // 1. 单次写入广播槽：Leader 或 Owner Drop 写入后不可更改
    decision: SyncOnceLock<PendingApprovalDecision>,
    // 2. 唤醒同一次执行内所有挂起等待的并发请求协程
    notify: Notify,
}
```

即使单次执行内完成了合并，不同执行或不同 Turn 仍可能同时向同一个主机发起审批。为此，`PendingNetworkApprovals` 维护了一张 `manual_prompts: HashMap<HostApprovalKey, Arc<Semaphore>>`，为每个目标主机分配容量为 1 的信号量，强迫跨执行的人工弹窗按主机排队，防止用户在并发弹窗中产生决策错乱。

更具防御性的是裁决所有权模型。赢得 Leader 身份的协程在等待人工审批期间，必须持有一个 `PendingHostApprovalOwner` 守卫：

1. **默认 Fail-Closed**：守卫创建时将 `decision_on_drop` 预设为 `PendingApprovalDecision::Deny`，对应底层代理放行枚举为 `NetworkDecision::deny("not_allowed")`（正常批准时为 `AllowOnce` / `AllowForSession` 映射的 `NetworkDecision::Allow`）。
2. **异常取消不悬空**：若审批中途宿主任务崩溃、超时或被取消，Owner 进入 `Drop` 路径，会立即向 `PendingHostApproval.decision` 写入 `Deny` 并调用 `notify_waiters()`，让所有同批等待者立刻失败退出，绝不永久挂死连接。
3. **代际隔离防误删**：Owner 析构清理 `executions` 映射表时，会核对表内当前条目指针与自己持有的 `Arc<PendingHostApproval>` 是否相等，确保只清理当前这一代请求，绝不误删同一主机随后发起的新一代请求。

---

## §3 代理入站延迟归因如何通过三态模型与异步排空避免张冠李戴

当代理拒绝了一条出站连接时，网络层的直接表现往往只是子进程收到连接重置或 HTTP 403。如果工具只是返回一个模糊的退出码，大模型根本不知道是沙箱网络策略拦截了哪个域名，只能盲目重试甚至胡乱修改业务代码。

要把“被策略拦截的真实域名与原因”准确反馈给发起调用的模型，控制面必须解决两个时间与空间上的错位问题：空间上要分清请求属于哪次工具调用，时间上要等代理回调写完再结束工具。

![图 3 · 代理入站请求归因三态机：Tagged vs Untagged 边界](/images/network-approval-attribution-state.svg)

> **图 3**：代理入站根据是否携带显式 Tag 与当前 `active_calls` 活跃数量收敛为 `None`、`Single` 或 `Ambiguous`；在并发无 Tag 场景下主动放弃归因，防止把 B 工具的拦截错误错抛给 A 工具。

在空间维度上，代理收到入站请求后会构造 `NetworkRequestAttribution`（包含 `owner_call`、`environment_id` 与 `reviewed_action_root_turn_id`），并将其解析为 `ActiveNetworkApprovalAttribution` 三态枚举：

- **Tagged 确定归因**：当请求携带了显式的 `owner_call` 归因标识时，直接命中对应的活跃条目，收敛为 `Single(Arc<ActiveNetworkApprovalCall>)`。
- **Untagged 启发式回退**：当底层客户端未透传 Tag 时，服务会扫描 `active_calls`：若活跃数为 `0` 则返回 `None`（按全局或会话默认策略裁决）；若恰好为 `1` 则安全回退为 `Single`。
- **并发歧义熔断（`Ambiguous`）**：一旦同时存在 `≥2` 个活跃工具调用且请求为 Untagged，归因状态机立刻返回 `Ambiguous`，拒绝向任何调用的 `call_outcomes` 写入错误，宁可丢失单次细粒度提示，也绝不张冠李戴污染无关工具的上下文。

在时间维度上，工具执行完毕退出沙箱临界区时，远端或异步的策略裁决回调可能还在飞（in-flight）。如果工具此时直接销毁 `ActiveNetworkApproval` 并向模型吐出执行结果，延迟到达的拒绝原因就会被丢弃。

```rust
// codex-rs/core/src/tools/network_approval.rs (依据 evidence-manifest.md 锚点整理)
pub(crate) struct DeferredNetworkApproval {
    registration: Arc<NetworkApprovalRegistration>,
    cancellation_token: CancellationToken,
    // 1. 保持执行期代理句柄存活，直到完成远端策略排空
    _execution_proxy: Option<NetworkApprovalProxy>,
}

// 生命周期转移：ActiveNetworkApproval::into_deferred() -> DeferredNetworkApproval
// 2. 若启用了 shared_ingress_for_remote，先异步等待远端策略裁决器排空
//    proxy.wait_for_remote_policy_deciders().await
// 3. 最终收敛：finish() 提取 call_outcomes 或遗弃兜底消息 ABANDONED_NETWORK_APPROVAL_MESSAGE
//    返回 Err(ToolError::Rejected(truncate_rejection_message(&rejection)))
```

`ActiveNetworkApproval::into_deferred()` 正是为此而设的接力棒。它把 `Arc<NetworkApprovalRegistration>`、`CancellationToken` 与 `_execution_proxy` 转移进 `DeferredNetworkApproval`，让宿主在工具主进程退出后先调用 `remote_decisions_drained()` 等待 `wait_for_remote_policy_deciders()` 排空。

排空完成后，宿主再调用 `finish()` 同步提取 `call_outcomes` 并转换为 `ToolError::Rejected` 呈递给模型。若中途发生非正常遗弃，则统一由 `abandoned_network_approval_outcome`（即 `ABANDONED_NETWORK_APPROVAL_MESSAGE`）兜底收口。

---

## §4 工程取舍与运行期失效边界

任何安全控制面都是在“确定性隔离”、“交互体验”与“运行时开销”之间做取舍。拆解 `network_approval.rs` 的实现后，有三处显式的架构代价在落地或改造时必须提前评估：

| 取舍维度 | 当前选择 | 换取的收益 | 付出的工程代价 / 失效边界 |
| --- | --- | --- | --- |
| 并发无 Tag 归因 | 退化为 `Ambiguous` 并跳过写入 | 彻底杜绝并发调用间的错误归因污染 | 当同一 Turn 内并行跑多个未透传 Tag 的子工具时，模型只会看到通用失败而丢失具体拦截域名 |
| 跨执行人工审批 | `manual_prompts` 按主机 `Semaphore(1)` 串行 | 防止用户面对同一域名的并发弹窗做出矛盾授权 | 存在队头阻塞（Head-of-Line Blocking）：前一次弹窗未点确认前，同主机后续执行全部挂起等待 |
| 注册表互斥锁 | `SyncMutex` 保护短临界区 | 保障 `Drop` 同步出栈且与异步运行时零死锁 | 严格依赖调用方持锁纪律——任何人在 `calls` 锁内新增耗时操作或递归加锁都会直接卡死 Tokio Worker 线程 |

> **表 2**：动态出站网络审批三大核心机制的架构取舍与失效边界。

---

## 总结与重点回溯

回到前言提出的三重矛盾：异步任务的随时取消决定了清理动作必须同步可重入，高并发探测决定了审批交互必须先归并再串行，而代理与工具进程的时间差决定了结果归因必须延迟排空。`codex` 通过“双锁域切分 + 单执行归并/主机串行 + 延迟排空三态归因”把这三件事拧成了一套可验证的状态机。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 注册守卫必须用 `SyncMutex` 与 `Weak` | 依赖 `Drop` 同步清理且锁内严禁阻塞或 `.await` | §1 | 图 1、表 1、`NetworkApprovalRegistration` |
| 并发请求先按执行归并、再按主机串行 | 仅限同 `turn_id` + `execution_id` 内合并；跨执行受队头阻塞 | §2 | 图 2、`PendingHostApprovalKey` / `manual_prompts` |
| `PendingHostApprovalOwner` 异常 `Drop` 须 Fail-Closed | 默认写入 `Deny` 并按指针校验防跨代误删 | §2 | 图 2、`PendingHostApprovalOwner` |
| 并发 Untagged 归因宁可退化为 `Ambiguous` | 牺牲无 Tag 并发时的细粒度错误提示，换取零归因污染 | §3、§4 | 图 3、表 2、`ActiveNetworkApprovalAttribution` |
| 工具退出后须经 `DeferredNetworkApproval` 排空 | 必须先 `remote_decisions_drained()` 再 `finish()` | §3 | 图 1、`DeferredNetworkApproval` |

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tools/network_approval.rs`（`NetworkApprovalSpec`、`NetworkApprovalRegistration`、`NetworkApprovalService`、`PendingHostApprovalKey`、`PendingHostApprovalOwner`、`ActiveNetworkApprovalAttribution`、`DeferredNetworkApproval`）。
