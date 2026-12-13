---
title: "Coding Agent 交互式终端复用与孤儿进程清理原理解析"
description: "从第一性原理拆解 Coding Agent 交互式终端会话复用的三大工程难题，并基于 openai/codex 源码剖析 StartupHandoff 孤儿防呆、OutputDrainPolicy 双模式排空、OutputBuffers 单锁双缓冲与 stdin_approval 策略漂移门禁。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "PTY", "Sandbox"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 交互式终端复用与孤儿进程清理原理解析

**TL;DR：** 将 Coding Agent 工具执行升级为跨轮次交互式伪终端（PTY），会撞上三组冲突：启动取消孤儿泄漏、子孙进程继承管道挂死，以及策略收紧后复用旧会话引发的「困惑代理人」越权。本文基于 `openai/codex` `unified_exec` 源码，拆解 `StartupHandoff`、`OutputDrainPolicy`、`OutputBuffers` 与 `TerminalPermissions` 门禁。

## 前言

让 Coding Agent 跑完一条 `cargo test` 就销毁进程很容易。但只要任务变成启动开发服务器、调试交互式 REPL，或是分步向长驻会话写入标准输入，单次执行模型的假设就会立刻失效。

长驻交互式终端必须跨越多轮对话存活，同时还要应对调用方随时取消、子进程私自派生后台守护进程、输出暴涨撑爆上下文，以及回合切换后沙箱权限收紧等边界条件。任何一环失守，都会演变成僵尸进程堆积、终端永久卡死或越权命令注入。

> **核心命题卡**
> - **核心问题**：交互式终端复用系统如何在支持 `Local` PTY 与远端 `ExecServer` 双传输、流式增量推送及跨轮次会话复用的同时，杜绝启动期孤儿进程、退出排空挂死与策略漂移越权？
> - **核心判断**：长驻终端的可靠性不取决于 PTY 库本身，而取决于三条宿主侧不变量——用 `StartupHandoff` 锁死创建与注册之间的取消窗口、按传输路径分离退出排空策略，以及将权限快照保留在 Host 侧并在每次 `write_stdin` 前做漂移校验。
> - **适用边界**：面向需要跨轮次保持进程状态、支持人工中断与细粒度沙箱审批的 Coding Agent 运行时；纯无状态批处理工具或单次短命令执行无需引入会话复用状态机。
> - **跳读索引**：三大工程矛盾与环境约束 → §1；`StartupHandoff` 与双传输抽象 → §2；`OutputDrainPolicy` 与双缓冲流式管道 → §3；`write_stdin` 策略漂移门禁 → §4；配额参数与设计法则 → §5；重点回溯与参考资料 → 文末。

---

## §1 交互式终端复用为何打破单次执行假设

把每次工具调用都当成一次性 `fork/exec`，工程上只需等进程退出码即可。一旦允许模型把进程留在后台、并在后续回合通过进程句柄继续向标准输入写数据，运行时就必须同时解决三组互锁矛盾：

| 工程矛盾 | 单次短命令模型假设 | 交互式长驻终端现实约束 | `unified_exec` 对应防线 |
| --- | --- | --- | --- |
| **创建与取消竞态** | 进程启动即等待结束，很少中途异步丢弃 | 启动异步进行，调用方可能在注册进进程表前取消或 `Drop` | `StartupHandoff` (`OnceLock`) 原子裁决托管或销毁 |
| **退出与管道闭合** | `waitpid` 返回后立即读取全部 stdout | 子孙进程继承 FD 不关闭，或远端 `ExecServer` 缓冲仍在途 | `BoundedAfterExit` (`150ms`) vs `WaitForOutputClosure` (`5s`) |
| **复用与沙箱漂移** | 每条命令独立按当前策略审批并启动 | 本轮沙箱收紧后，模型仍可能向此前宽松会话写入标准输入 | `TerminalPermissions` Host 快照与 `stdin_approval` 漂移门禁 |

> **表 1**：从单次命令执行升级为跨轮次交互式终端复用后，运行时必须补齐的三道底层不变量。

除了上述生命周期与安全矛盾，交互式 PTY 还会向输出流倾倒大量为人类视觉服务的控制序列。分页器（如 `less`）会阻塞等待按键，ANSI 颜色码和复杂终端能力探测则会污染大模型上下文。

为此，`process_manager.rs` 在拉起进程前通过 `UNIFIED_EXEC_ENV` 强制注入一组确定性环境变量，从源头把终端降噪为适合 Agent 消费的干净字节流：

- **禁绝分页与交互阻塞**：将 `PAGER`、`GIT_PAGER` 与 `GH_PAGER` 统一覆盖为 `cat`，并设置 `CODEX_CI=1`，防止常见 CLI 工具在检测到终端后自动挂起等待人工翻页。
- **剥离视觉控制序列**：强制设置 `NO_COLOR=1` 与 `TERM=dumb`，避免程序输出大量光标定位与 ANSI 染色转义码，减少下游 UTF-8 增量切片与上下文存储负担。
- **固定字符编码基准**：统一注入 `LANG=C.UTF-8`、`LC_CTYPE=C.UTF-8` 与 `LC_ALL=C.UTF-8`，为后续 `async_watcher.rs` 按 UTF-8 字符边界切分增量输出提供前置保证。

---

## §2 StartupHandoff 与双传输抽象的孤儿进程清理

长驻终端最隐蔽的泄漏窗口，并不在进程运行之后，而在「进程已经启动、但尚未注册进全局进程管理器」的几毫秒间隙。一旦调用方在 `exec_command_inner` 等待期间超时或被取消，若无人接管新拉起的子进程，它就会变成脱离控制面追踪的孤儿守护进程。

![图 1：UnifiedExec 双传输封装与 StartupHandoff 孤儿防呆状态机](/images/unified-exec-lifecycle.svg)

> **图 1**：`StartupHandoff` 利用 `OnceLock` 在「注册托管（`Managed`）」与「取消销毁（`Abandoned`）」之间做单次原子抢占，确保启动期任意时刻取消都能沿 `Local` 或 `ExecServer` 路径彻底回收进程与输出任务。

在 `openai/codex` 的 `process.rs` 中，`UnifiedExecProcess` 将本地伪终端与远端受控执行器统一抽象为 `ProcessHandle` 枚举：`ProcessHandle::Local(Box<ExecCommandSession>)` 与 `ProcessHandle::ExecServer(Arc<dyn ExecProcess>)`。

无论底层走哪条传输，上层都通过同一套 `interaction_lock`、`watch::Sender<ProcessState>` 状态广播通道与 `broadcast::Sender<Vec<u8>>` 输出字节通道进行协同。

为了封死启动期的孤儿窗口，宿主在创建进程时同步初始化一个受 `OnceLock<StartupHandoff>` 保护的单次移交门禁。只有当编排层确认未取消并准备登记句柄时，才调用 `mark_managed()` 抢占写入 `Managed`；若调用方在此之前触发取消或提前 `Drop`，则进入 `abandon_start()` 分支：

```rust
// codex-rs/core/src/unified_exec/process.rs：StartupHandoff 原子防呆不变量
enum StartupHandoff {
    Managed,   // 已通过 mark_managed() 移交进程管理器，纳入受控配额池
    Abandoned, // 移交前已被调用方取消，必须立即执行物理终止
}

// UnifiedExecProcess::abandon_start(&self) 核心清理路径
if self.startup_handoff.set(StartupHandoff::Abandoned).is_ok() {
    // 1. 按双传输路径同步止损：Local 终止本地 PTY，ExecServer 调远端 abandon_start()
    match &self.handle {
        ProcessHandle::Local(_session) => { /* 终止本地 ExecCommandSession */ }
        ProcessHandle::ExecServer(_exec) => { /* 调用远端 ExecServer abandon_start() */ }
    }
    // 2. 取消 output.cancellation_token 并中止 output_task，阻断悬挂输出任务
    self.output.cancellation_token.cancel();
    self.output_task.abort();
}
```

配合 `process_manager.rs` 在注册前执行的 `stop_if_cancelled` 检查，`OnceLock` 保证了「登记成功」与「清理回收」在并发时序下严格互斥，既不会出现无人认领的孤儿后台进程，也不会误杀已正式纳入 `MAX_UNIFIED_EXEC_PROCESSES`（上限 `64`）配额池的合法会话。

---

## §3 OutputDrainPolicy 与双 HeadTailBuffer 排空机制

进程退出并不意味着输出已经读完，读完输出也不意味着进程树真的释放了文件描述符。在 Unix PTY 与远端执行器混合部署的架构下，输出采集必须同时处理两种截然相反的故障模式。

![图 2：OutputDrainPolicy 排空策略与 OutputBuffers 单锁双缓冲流式管道](/images/unified-exec-drain-buffers.svg)

> **图 2**：本地模式用 `BoundedAfterExit`（`150ms`）截断子孙进程继承 FD 导致的挂死，远端模式用 `WaitForOutputClosure`（`5s`）等待在途输出闭合，两者汇入同一 `Mutex` 保护的双 `HeadTailBuffer` 并经 UTF-8 边界切片流式外发。

### 3.1 按传输路径分离的两种排空策略

在 `process.rs` 中，`OutputDrainPolicy` 明确区分了本地与远端两种退出排空语义：

- **`BoundedAfterExit`（Local PTY 默认策略）**：本地命令常会在后台派生子孙进程，且子孙进程可能继续持有继承来的 stdout/stderr 管道描述符。如果主进程退出后仍无限期等待 EOF，工具调用就会永远卡死。因此本地模式在进程退出后仅保留 `EARLY_EXIT_GRACE_PERIOD = 150ms` 宽限窗，超时即截断退出。
- **`WaitForOutputClosure`（ExecServer 远端策略）**：远端执行器通过 RPC/网络转发输出，主进程退出瞬间，最后一批日志往往还在缓冲区或网络传输途中。若同样在 `150ms` 强制截断，就会丢掉关键尾部报错。因此远端模式等待输出通道自然闭合，并设置 `REMOTE_OUTPUT_DRAIN_GRACE = 5s` 上限；同时用 `termination_requested: AtomicBool` 允许主动终止信号直接抢占排空等待。

此外，当使用 `WaitForOutputClosure` 时，`process_manager.rs` 还会借助 `interaction_lock` 串行化交互操作，避免多路并发标准输入与退出排空相互交叉导致输出归属错乱。

### 3.2 单锁双 `HeadTailBuffer` 与 UTF-8 增量边界

采集到的原始字节流进入 `OutputBuffers<MAX_BYTES>`（容量上限 `UNIFIED_EXEC_OUTPUT_MAX_BYTES = 1 MiB`）。结构内部同时维护两个 `HeadTailBuffer`：`pending` 用于模型轮询时增量消费（读后即清空），`transcript` 则独立保留进程从启动到终态的完整首尾摘要，避免单次输出过大撑爆内存。

关键的并发不变量在于：**`pending` 与 `transcript` 必须放在同一把 `Mutex` 下原子追加**。如果两者分锁写入，当异步任务在两次加锁之间被取消时，模型消费到的轮询结果与最终保留的 `transcript` 就会发生内容撕裂。

```rust
// codex-rs/core/src/unified_exec/process.rs：单锁双 HeadTailBuffer 原子追加不变量
struct OutputBuffers<const MAX_BYTES: usize> {
    // 同一把 Mutex 下同步写入 pending 与 transcript，防止取消打断导致状态撕裂
    pending: HeadTailBuffer<MAX_BYTES>,
    transcript: HeadTailBuffer<MAX_BYTES>,
}

impl<const MAX_BYTES: usize> OutputBuffers<MAX_BYTES> {
    fn push_chunk(&mut self, chunk: &[u8]) {
        self.pending.push_chunk(chunk);
        self.transcript.push_chunk(chunk);
    }
}

// codex-rs/core/src/unified_exec/async_watcher.rs：start_streaming_output 不变量
// 1. 消费 broadcast::Receiver<Vec<u8>>，遇 RecvError::Lagged 时容错继续
// 2. 按 UTF-8 字符边界切分 ExecCommandOutputDeltaEvent（上限 UNIFIED_EXEC_OUTPUT_DELTA_MAX_BYTES = 8192）
// 3. 若 output_closed 先触发，循环调用 try_recv() 排空残留块，退出前保留 TRAILING_OUTPUT_GRACE = 100ms
```

与此同时，`async_watcher.rs` 中的 `start_streaming_output` 订阅 `broadcast::Receiver<Vec<u8>>` 向上游实时推送 `ExecCommandOutputDeltaEvent`。

面对多字节中文或 Emoji 跨越网络包或 `8192` 字节上限被劈断的场景，推送器会严格回退到合法的 UTF-8 字符边界再切片发送，并在 `output_closed` 信号到达时通过 `try_recv()` 排空队列里的最后残余块，确保前端日志流不乱码、不丢尾包。

---

## §4 会话复用策略漂移门禁与「困惑代理人」防御

解决了进程存活与输出管道之后，交互式终端复用还藏着一个更隐蔽的安全漏洞：沙箱策略跨回合漂移。

设想这样一个场景：第 1 轮对话中，用户批准 Agent 启动了一个具有较宽目录写权限或网络访问权限的长驻 Shell 会话；第 2 轮对话中，用户收紧了当前 Turn 的沙箱策略或切换了网络代理规则。由于操作系统无法在不重启进程的情况下动态收紧一个已运行进程的内核沙箱，如果此时允许 Agent 直接向第 1 轮留下的宽松会话写入新命令，旧进程就会沦为「困惑代理人（Confused Deputy）」，绕过当前 Turn 的全部新约束。

![图 3：策略漂移门禁（TerminalPermissions 启动快照 vs 当前 Turn 策略）](/images/unified-exec-stdin-drift.svg)

> **图 3**：`stdin_approval.rs` 坚持权限快照由 Host 独占持有且绝不序列化进审批消息，每次 `write_stdin` 前对比 `TerminalPermissions` 启动基线与当前 Turn 的 `TerminalPolicy`，区分内部授权与 Agent 授权以阻断越权复用。

为彻底堵死这条绕过路径，`stdin_approval.rs` 建立了三项刚性约束：

1. **启动快照由 Host 独占持有**：进程启动时的 `TerminalPermissions` 完整记录了 `FileSystemSandboxContext`、`has_denied_reads`、`environment_network`、`controller_network`、`controller_proxy` 以及 `launch_permissions`。源码明确要求绝不将权限快照序列化进审批消息，防止权限状态在协议层被伪造。
2. **区分 `internal_permissions` 与策略漂移**：每次 `write_stdin` 前对比 `TerminalPermissions` 与 `TerminalPolicy`。仅 `internal_permissions` 变化时免审放行；策略漂移或含 `additional_permissions` 则强制人工审批（预览上限 `MAX_STDIN_APPROVAL_BYTES = 8_000`）。
3. **异步延迟拒绝兜底**：针对网络策略在执行过程中动态触发的拒绝信号，`process_manager.rs` 通过 `deferred_network_approval` 监控器联动终止进程，并预留 `LATE_NETWORK_DENIAL_GRACE_PERIOD = 100ms` 宽限窗，确保终止前的错误上下文能完整回传。

```rust
// codex-rs/core/src/unified_exec/stdin_approval.rs：Host 独占权限快照与漂移校验不变量
// 不变量 1：Never serialize these into approval messages（TerminalPermissions 仅驻留 Host 内存）
// 不变量 2：已运行进程的 OS 沙箱不可事后改写，既不因旧审批放行新策略，也不因新策略收紧旧进程
//
// TerminalPermissions（启动基线）与 TerminalPolicy（当前策略）核对字段：
// - FileSystemSandboxContext / has_denied_reads
// - environment_network / controller_network / controller_proxy
// - launch_permissions vs additional_permissions / internal_permissions
//
// 放行准则：仅运行时内部 internal_permissions 变化可免审；策略漂移或 Agent 授权须触发人工审批
//           人工审批输入预览截断上限：MAX_STDIN_APPROVAL_BYTES = 8_000 字节
```

---

## §5 工程边界、资源配额与可迁移设计法则

在 `unified_exec/mod.rs` 中，Codex 为交互式终端复用设定了一组明确的物理预算与时间窗，防止长驻会话演变为内存或进程表黑洞：

| 控制参数 / 常量 | 源码锚定值 | 解决的工程边界 | 失效或退化代价 |
| --- | --- | --- | --- |
| `MAX_UNIFIED_EXEC_PROCESSES` | `64` | 限制并发存活的交互式终端句柄总数 | 约束长驻交互式进程并发上限，避免无界膨胀 |
| `UNIFIED_EXEC_OUTPUT_MAX_BYTES` | `1 MiB` (`1024 * 1024`) | `HeadTailBuffer` 单缓冲容量上限 | 超限输出只保留首尾摘要，中间海量日志被折叠 |
| `UNIFIED_EXEC_OUTPUT_DELTA_MAX_BYTES` | `8192` 字节 | 流式 `ExecCommandOutputDeltaEvent` 单帧上限 | 大块输出会被按 UTF-8 边界拆分为多帧推送 |
| `MIN_YIELD_TIME_MS` / `MAX_YIELD_TIME_MS` | `250ms` / `30_000ms` | 模型单次等待输出让渡时间上下界 | 避免高频空轮询或单次阻塞超出工具调用超时 |
| `WINDOWS_INITIAL_EXEC_YIELD_TIME_FLOOR_MS` | `10_000ms` | Windows 首次执行最低等待下限 | 为 Windows 首次执行保留最低 10 秒等待下限 |
| `MIN_EMPTY_YIELD_TIME_MS` | `5_000ms` | 空 `write_stdin` 轮询最低让渡时间 | 防止空输入轮询在静默期高频唤醒模型 |
| `DEFAULT_MAX_BACKGROUND_TERMINAL_TIMEOUT_MS` | `300_000ms` (`5 min`) | 后台长驻终端默认最大存活预算 | 约束后台终端默认最长存活时间窗（5 分钟） |

> **表 2**：`unified_exec` 核心配额与时间窗边界清单（均锚定自 `openai/codex` 源码常量）。

将这套设计抽象为可迁移的工程法则，任何构建 Coding Agent 终端运行时的团队都应守住三条底线：

1. **创建即受控，取消即销毁**：只要子进程创建是异步的，就必须用类似 `StartupHandoff` 的单次原子状态锁住「spawn 完成」到「登记入表」之间的窗口，否则超时重试必留孤儿进程。
2. **按传播路径定价排空宽限**：本地 PTY 要防子孙进程继承管道导致的假活（有界短宽限 `150ms`），远端执行器要防网络/缓冲在途丢包（长宽限 `5s` + 主动终止抢占），两者绝不能共用一个写死的超时值。
3. **会话复用必须做策略等价校验**：在支持沙箱动态切换的 Agent 架构里，长驻进程等价于一个携带历史权限的「热执行上下文」。每次 `write_stdin` 都必须重验启动快照与当前策略是否漂移，宁可多一次人工审批弹窗，也绝不把高权限旧进程暴露给低权限新回合。

---

## 总结与重点回溯

交互式终端复用之所以成为 Coding Agent 运行时的分水岭，是因为它把执行层从「无状态短函数」变成了「有状态、跨回合、带物理进程树的长期资源」。

`openai/codex` 的 `unified_exec` 模块展示了一种克制而严密的工程解法：用环境变量降噪前端输入，用 `OnceLock` 消灭启动期孤儿窗口，用单锁双 `HeadTailBuffer` 与双模式 `OutputDrainPolicy` 平衡防挂死与不丢输出，最后用 Host 独占的 `TerminalPermissions` 漂移门禁守住沙箱底线。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 启动期取消防孤儿需原子单次移交 | 创建与入表存在异步窗口时必须启用；无取消机制的阻塞 spawn 不涉及 | §2 | 图 1、`process.rs` (`StartupHandoff`) |
| 本地与远端输出排空不可共用超时 | 本地防子孙继承 FD (`150ms`)，远端防在途丢包 (`5s`)，受 `termination_requested` 抢占 | §3.1 | 图 2、`process.rs` (`OutputDrainPolicy`) |
| `pending` 与 `transcript` 需单锁同步写 | 需同时支持增量轮询与完整终态回执时成立；分锁会在取消时产生内容撕裂 | §3.2 | 图 2、`process.rs` (`OutputBuffers`) |
| 流式增量推送必须按 UTF-8 边界切片 | 存在多字节字符且单帧受 `8192` 字节限制时必需；关闭前须 `try_recv()` 排空 | §3.2 | 图 2、`async_watcher.rs` |
| `write_stdin` 复用须校验策略漂移 | 已运行进程 OS 沙箱不可热更新；仅 `internal_permissions` 变化可免审放行 | §4 | 图 3、`stdin_approval.rs` (`TerminalPermissions`) |

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/unified_exec/mod.rs`（`MIN_YIELD_TIME_MS`、`UNIFIED_EXEC_OUTPUT_MAX_BYTES = 1 MiB`、`MAX_UNIFIED_EXEC_PROCESSES = 64` 等常量）。
- **[E-02]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/unified_exec/process.rs`（`UnifiedExecProcess`、`ProcessHandle::Local` / `ExecServer`、`OutputBuffers`、`OutputDrainPolicy` 与 `StartupHandoff` 生命周期状态机）。
- **[E-03]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/unified_exec/async_watcher.rs`（`start_streaming_output`、`TRAILING_OUTPUT_GRACE = 100ms`、`UNIFIED_EXEC_OUTPUT_DELTA_MAX_BYTES = 8192` 与 UTF-8 边界切片）。
- **[E-04]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/unified_exec/stdin_approval.rs`（`TerminalPermissions`、`TerminalPolicy` 与 `write_stdin` 前策略漂移审批门禁）。
- **[E-05]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/unified_exec/process_manager.rs`（`UNIFIED_EXEC_ENV`、`MAX_STDIN_APPROVAL_BYTES` 与 `exec_command_inner`）。
