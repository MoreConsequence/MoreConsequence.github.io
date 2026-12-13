---
title: "多路 Coding Agent 控制面原理解析"
description: "当开发者同时运行 5~8 个 Coding Agent 时，套一个聊天框远远不够。本文以 pingdotgg/t3code 与 stablyai/orca 的真实源码为双路线样本，从第一性原理拆解多路 Agent 控制面的五大核心机制：进程托管与无头终端投影、Git Worktree 隔离与安全清理、影子索引零污染快照、阻塞态注意力仲裁，以及多端远程投影与 BYOS 安全边界。"
publishedAt: "2026-12-03"
tags: ["Coding Agent", "控制面", "Git Worktree", "PTY", "系统架构"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 多路 Coding Agent 控制面原理解析

**TL;DR：** 从「1 个人管 1 个 Agent」走向「同时并行跑 5~8 个 Agent」，最难的不是画聊天界面，而是同时解开三组硬冲突：目录共享与隔离不能互相踩踏、每轮可回滚不能污染 Git 历史、后台静默不能漏掉审批弹窗（以及把窗口存活与后台进程物理切开）。对照 `t3code` 与 `orca` 源码可以看到，架构按底层引擎是否开放结构化协议分叉为两条路线——前者以强类型 RPC 与影子索引换确定性审计，后者以独立守护进程与无头终端仿真换通用 CLI 兼容。

## 前言

在终端里跑一个 Coding Agent 很简单。但只要你同时开 5 个 Agent——一个写新功能、一个修 Bug、一个补单测、两个查日志——单路终端的底层假设会瞬间崩塌。

多个子进程写同一份代码目录，会互相踩踏分支指针与构建缓存；桌面窗口一旦刷新或崩溃，后台跑了二十分钟的重构任务就会被直接杀掉。

更棘手的是回滚与协作：你希望每一轮（Turn）改完都能看 Diff、一键回退，但绝不能让工具满屏 `git commit` 把提交历史弄脏；后台 5 个 Agent 同时安静下来时，系统必须准确分清「谁在默默跑编译」和「谁卡在权限弹窗等你点确认」。

> **核心命题卡**
> - **核心问题**：多路 Coding Agent 控制面如何在不污染主仓库 Git 索引与提交历史的前提下，同时解决进程托管、工作区隔离、每轮回滚、阻塞态感知与多端远程接管？
> - **核心判断**：架构分水岭不在 UI 框架，而在底层执行引擎是否开放结构化协议。结构化协议路线（`t3code`）以强类型状态机与影子索引换取确定性回滚；PTY 守护进程路线（`orca`）以服务端无头终端仿真与 Hook/OSC 仲裁换取对任意原生 CLI/TUI 的兼容。
> - **适用边界**：面向本地或远程多任务并发的 Coding Agent 控制面；单路无状态脚本或纯云端单容器任务无需引入本地 Worktree 生命周期与 PTY 仿真复杂度。
> - **跳读索引**：三组硬冲突与双路线全景 → §1；进程托管与无头投影 → §2；Worktree 隔离与清理陷阱 → §3；影子索引快照与阻塞态仲裁 → §4；多端远程投影与 BYOS 边界 → §5；选型矩阵与核心法则 → §6。

---

## §1 多路并发为何击穿单路假设：三组硬冲突与双路线分水岭

把 5 个工程师塞在同一张办公桌前共用一台电脑，他们每敲一行代码都会撞车。多路 Coding Agent 并发写同一个代码仓库，面对的正是同样的物理冲突：

- **共享与隔离的冲突**：共用同一个 Checkout 目录必然互相覆盖文件、锁死 Git；全量 `git clone` 5 份又太占磁盘与依赖安装时间。哪怕改用 `git worktree` 共享底层对象库，新目录也会丢失 `.env` 与本地缓存等被 `.gitignore` 排除的资产。
- **实时快照与历史洁净的冲突**：每轮对话结束都想留一份可回滚快照（含未跟踪的新文件），但直接跑 `git add` 与 `git commit` 会锁死主 `.git/index`、改写 `HEAD`，把你的分支历史塞满临时提交。
- **异步并发与人类注意力的冲突**：人类同一时间只能盯一个窗口。后台 5 个 Agent 静默时，控制面若分不清「正在跑测试」和「卡在审批弹窗」，就会要么频繁误报打扰，要么让任务白白空等半小时。

![图 1 · 多路 Agent 控制面双路线边界拓扑：结构化协议 vs PTY 守护进程](/images/agent-control-plane-worktree-orchestration-fig-1.svg)

> **图 1**：控制面架构的根本分歧在于是否要求底层引擎暴露结构化协议——这决定了核心状态机落在 RPC 编排层，还是下沉为 PTY 字节流上的终端仿真与 Hook 仲裁层。

这个领域并非凭空冒出来。早期开发者多借助 `tmux` 网格或任务看板，把多个 CLI 会话手工绑定到原生 `git-worktree` 目录（如 `claude-squad` 与 `vibe-kanban`），先解决“不互相覆盖文件”的燃眉之急。

当并发任务变重且手机远程审批成为刚需时，开源控制面迅速分化出两条代表路线：一侧以 `pingdotgg/t3code` 为代表，把底层引擎当成受控的结构化 RPC 服务；另一侧以 `stablyai/orca` 为代表，把原生 CLI 当成运行在独立守护进程伪终端里的黑盒程序。下文直接拆解这两条路线的底层工作原理。

---

## §2 进程托管与状态投影：前端只是显示器，Daemon 才是机箱

控制面的第一条铁律，是把「易失的 UI 窗口」与「常驻的 Agent 进程」物理切开。

直觉上很好理解：浏览器标签页或 Electron 桌面窗口随时可能热更新、刷新甚至因内存回收而重启。它应该只是一个**随时可拔插的显示器**，而不是抱着 Agent 子进程同生共死的宿主。

![图 2 · 进程托管与无头终端投影：UI 崩溃为何不杀 Agent](/images/agent-control-plane-worktree-orchestration-fig-2.svg)

> **图 2**：独立 Daemon 解耦了 UI 崩溃与 Agent 存活，但纯 PTY 路线在断线重连时还必须靠服务端无头仿真器接住 ANSI 跨块断帧与查询应答隔离。

### 2.1 路线 A：结构化 RPC 控制面（`t3code` 样本）

在 `pingdotgg/t3code` 中，服务端是一个围绕 Effect 生态构建的强类型核心。`apps/server/src/ws.ts` 把线程调度、Git 工作区与终端操作全部收敛成经过 Schema 校验的 WebSocket RPC 接口，前端只管渲染和发指令。

对接支持结构化协议的引擎（如 Codex App-Server）时，`CodexProvider.ts` 直接拉起子进程并建立强类型事件通道。所有工具调用、Turn 起止与权限审批都以结构化对象流转，并由服务端 `ProjectionStoreV2` 实时折叠为确定性的前端状态投影——彻底摆脱了终端换行截断、ANSI 颜色码和提示符改版带来的解析脆性。

在这种架构下，伪终端（`NodePtyAdapter.ts`）被降级为纯辅助通道——只用来承载开发者手工打开的交互式 Shell，不承载 Agent 主状态机。

### 2.2 路线 B：独立 Daemon + 服务端无头终端仿真（`orca` 样本）

但现实中很多原生 CLI（如未改造的交互式终端 Agent、全屏 TUI）并不提供稳定 RPC，重度依赖光标移动和清屏控制。`stablyai/orca` 选择把进程托管与终端仿真整个剥离出 Electron 主进程，放进独立存活的 `DaemonServer`。

为了管住不同操作系统上的多路原生 PTY，`native-pty-spawn.ts` 在拉起进程前后叠加了三道平台级硬边界：

- **macOS TCC 权限归因**：后台守护进程直接拉起子 Shell 时，系统往往无法把文件夹/网络权限归因到桌面 App，导致无声失败或反复弹窗；必须通过登录 Shell 归因包装层修正权限上下文。
- **Linux 会话作用域与优先级清理**：将每个 PTY 隔离进独立 cgroup/scope 单元，并在启动前重置继承自父进程的 `nice` 调度优先级，防止某个跑满 CPU 的测试进程拖垮控制面本身。
- **Windows 进程树强绑定与 ConPTY 回退**：利用 Kill-on-Close Job Object 把子进程树与控制面强绑定，避免主进程退出后残留大量后台僵尸终端；同时在 ConPTY 异常时保留回退路径。

仅有独立 Daemon 还不够。当 UI 断线重连或切换标签页时，如果把几万行原始 PTY 字节流原样重放，不仅浪费带宽，还极易把终端屏幕画花。Orca 的解法是在 Daemon 内部直接嵌一个 `@xterm/headless` 无头终端仿真器（`HeadlessEmulator`），在服务端实时维护一份干净的屏幕投影。

这套服务端投影必须守住两个极易踩坑的边界（`headless-emulator.ts`）：

1. **跨块转义断帧保护（`partialEscapeTail`）**：PTY 字节流按任意块到达，一条 ANSI 颜色或光标控制码常被硬生生劈在两个块之间。无头仿真器必须暂存未闭合的尾部字节，等下一块到达拼完整后再解析。
2. **回放查询应答隔离（`forwardQueryReplies`）**：终端解析某些控制序列（如光标位置查询 DSR）时会自动生成应答字节写回 PTY。重连回放历史快照时必须关掉回写开关，否则运行中的 CLI 会莫名收到“幽灵键盘输入”。

```ts
// src/main/daemon/emulation/headless-emulator.ts:L50-57,L72-76 (trimmed)
export type HeadlessEmulatorWriteOptions = {
  // 1. 仅实时流允许回写查询应答；历史快照/重连回放必须关闭，防止“幽灵键盘输入”
  forwardQueryReplies?: boolean
  preScannedEscapeTail?: { before: string; after: string }
}

export class HeadlessEmulator {
  // 2. 用深度计数把查询应答锁死在当前 live 块内，绝不泄漏到快照回放阶段
  private queryReplyForwardingDepth = 0
  // 3. SerializeAddon 不保存未闭合的转义解析态，需手动暂存跨块劈断的 ESC 尾部字节
  private partialEscapeTail = ''
}
```

两条路线的进程分界一目了然：路线 A 用协议边界消除了终端解析债务；路线 B 用无头终端仿真换取了通用 CLI 兼容，代价是必须长期背负跨平台 PTY 怪癖。

---

## §3 Git Worktree 隔离：开工作区只要几毫秒，真正的坑在门禁、资产与清理

进程独立后，下一步是给每个并发 Agent 分配互不干扰的代码目录。

用一句类比：`git worktree` 相当于给 5 个工程师各配一张独立工位，但大家共用同一间底层资料室（`.git` 对象库）。创建工位只要几毫秒，几乎不占额外历史体积。但真正在生产级控制面里落地，会撞上三道绕不开的墙。

![图 3 · Worktree 隔离生命周期：防踩踏、资产继承与安全卸载](/images/agent-control-plane-worktree-orchestration-fig-3.svg)

> **图 3**：Worktree 机制的真正难点不在 `git worktree add` 命令本身，而在于共享目录防踩踏、被忽略资产的安全继承，以及 Windows 下的安全卸载顺序。

### 3.1 共享工作区防踩踏：为什么连「已归档线程」都必须扫描？

并非每个小任务都要新开 Worktree。当用户选择在主目录直接跑任务时，控制面必须守住一条死线：**同一物理目录同一时刻最多允许一个活跃写入流**。

`t3code` 在 `sharedCheckoutGuard.ts` 中用 `assertCheckoutIdle` 守住这条红线。每次切分支前，守卫不仅扫描当前打开的活跃线程，还强制扫描**已归档但后台 Turn 仍在运行**的线程；只要任一线程未停，就拒绝 `git checkout` 并引导新建 Worktree：

```ts
// apps/server/src/git/sharedCheckoutGuard.ts:L78-100 (trimmed)
// 1. 并发拉取所有关联路径与项目的线程快照
const snapshots = yield* Effect.forEach(
  [
    ...checkoutPaths.map((worktreePath) => threadManagement.getShellSnapshot({ worktreePath })),
    ...[...projectIds].map((projectId) => threadManagement.getShellSnapshot({ projectId })),
  ],
  (snapshot) => snapshot.pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] }))),
  { concurrency: "unbounded" },
);
// 2. 关键：必须同时合并活跃线程 (threads) 与已归档线程 (archivedThreads)
const busy = busyThreadsInCheckout({
  checkoutPaths,
  projectIds,
  threads: snapshots.flatMap((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads]),
});
// 3. 只要仍有运行中 Turn，直接抛出错误拦截切分支
const titles = [...new Map(busy.map((thread) => [thread.id, thread.title])).values()];
if (titles.length === 0) return;
return yield* new GitCommandError({
  operation, command: "git checkout", cwd, detail: describeBusyCheckout(titles),
});
```

这个细节堵住了高频事故：人手一快把跑测试的标签页归档了，误以为目录空闲去切主分支，结果后台进程还在往磁盘写文件，瞬间造成跨分支脏改动。

### 3.2 环境资产继承：如何把 `.env` 带进新工位，又不制造虚假 Diff？

新开的空白 Worktree 只包含 Git 跟踪文件，所有被 `.gitignore` 排除的 `.env` 密钥、本地配置与预编译缓存都会消失，Agent 一跑单测就会报错。

`orca` 用 `.worktreeinclude`（复制模式）与 `sharedDirectories`（共享目录模式）解决资产继承，但在 `worktree-include-file.ts` 里加了一道极硬的防呆门：**强制经 `git check-ignore` 校验，只允许复制或共享确实被 `.gitignore` 忽略的路径**（并禁止通配符与 `..` 越界）。

为什么必须校验忽略状态？因为一旦把一个「未忽略且尚未提交」的文件复制到新 Worktree，新分支立刻就会多出一堆非 Agent 写的脏改动，后续看 Diff 和一键回滚全都会失真。此外，`.worktreeinclude` 复制模式适合 `.env` 等小文件，而 `sharedDirectories` 共享物理目录虽省磁盘与安装时间，却可能让并发构建在同一缓存目录里重新撞出文件锁竞争或缓存污染，因此只适合只读资产或自带并发锁的目录。

与此同时，多个 Worktree 并行跑初始化脚本和本地开发服务（dev server）时，极易引发两类运维事故：阻塞型依赖安装把后台预览服务卡成超时死锁，或者 Worktree 销毁后预览进程变成孤儿继续占着 `localhost` 端口。

为此，`t3code` 先用公共 Git 目录与分支名的 SHA-256 截断摘要生成确定性 Worktree 路径（遇同名自动加后缀），再用声明式 `t3.json` 显式区分「必须阻塞等待的初始化脚本」与「可异步运行、随任务结算自动停机的后台预览服务（`stopOnSettle` + `previewUrl`）」，由 `WorktreeSetupTracker` 统一回收。

`orca` 则在 Setup Hook 中注入标准化上下文变量（主仓路径、Worktree 路径与唯一 ID，并兼容 Conductor 约定），让脚本无需硬编码路径即可动态隔离端口与缓存。

### 3.3 销毁陷阱：为什么不能直接调 `git worktree remove`？

拆工位比搭工位更危险。`t3code` 的 `worktreeRemoval.ts` 刻意绕开了直接调用 `git worktree remove`，改用**「先校验 → 再用 Node 原生 `rm` 卸载物理目录与 NTFS junction → 最后通知 Git 清理元数据」**的三段式流程。

原因来自两个真实底层缺陷：第一，原生 `git worktree remove` 遇到文件锁中途失败时，可能已经提前删掉了 `.git/worktrees/<id>` 元数据，留下一堆失去 Git 追踪的孤儿目录；第二，旧版 Git for Windows 递归删除包含 NTFS junction（常见于 `node_modules` 链接）的目录时，可能顺着连接点把源目录内容一并误删。先物理卸载再清元数据，即使因文件锁失败，Worktree 仍在 Git 追踪内，释放锁后可安全重试。

---

## §4 影子索引快照与阻塞态仲裁：不脏历史、不漏审批

Worktree 解决了「多个 Agent 之间不打架」，但在单个 Agent 内部，还有两个最见功底的控制面难题：每轮怎么打快照才不脏历史？后台怎么判断谁卡在审批弹窗？

### 4.1 影子索引（Shadow Index）：像数据库临时表一样给每轮打快照

先说一个直觉类比：**影子索引就像数据库在不锁主表的情况下，开一张影子临时表打快照**。

同时，这里藏着一条决定两条路线能力上限的因果铁律：**只有结构化协议才具备确定的 Turn `settled` 边界**。PTY 路线连一轮对话什么时候算结束都靠启发式推断，因此 `t3code` 能构建 Turn 级影子索引快照，而 `orca` 选择依赖 Worktree 分支边界、不做 Turn 级快照。

![图 4 · 常规 git commit vs GIT_INDEX_FILE 影子索引：为何不锁主索引、不脏历史](/images/agent-control-plane-worktree-orchestration-fig-4.svg)

> **图 4**：影子索引通过独立 `GIT_INDEX_FILE`、临时对象库与隐藏引用命名空间，把「每轮可回滚」与「开发者正常使用 Git」彻底隔离。

在 `t3code` 的 `CheckpointCaptureService.ts` 与 `checkpointCaptureIndex.ts` 中，完整链路只有三步：

1. **复用影子索引的 `stat` 缓存（把复杂度从 `O(全仓文件)` 降到 `O(变更文件)`）**：通过 `GIT_INDEX_FILE` 指向公共 Git 目录下的独立分片索引（`t3-checkpoint-indexes/index.<tree>`），捕获前先比对 `meta.json` 指纹；命中后直接复用索引中缓存的 `mtime/size/inode`，仅对真正发生变动的文件重新计算 SHA-1 对象哈希，避免每次 `git add -A` 全盘重扫数万个未跟踪或未改动文件。
2. **隔离临时对象库并 `write-tree`**：在临时对象目录内生成完整树对象（包含 Agent 新建但未跟踪的文件），全程不碰主 `.git/index` 锁，也不改写 `HEAD`。
3. **归档至隐藏命名空间**：把快照挂在 `refs/t3/orchestration-v2/checkpoints` 下。你的 `git log` 干干净净，同时控制面可以直接复用原生 `git diff` 引擎做逐轮对比与一键回滚。

为了防止超大仓库卡死 Turn 启动，T3 Code 设了 `BASELINE_CAPTURE_BUDGET = 5 seconds` 的基线预算、单仓并发上限 `REPOSITORY_CAPTURE_CONCURRENCY = 6`，以及影子索引分片的定期回收上限（保留 14 天、最多 32 个分片）。降级代价也很诚实：一旦 5 秒超时放行，本轮 Turn 将永久失去回滚基线，无法再一键退回启动前状态。

### 4.2 阻塞态仲裁：显式工单系统 vs 隔着毛玻璃听机器声

后台同时跑 6 个 Agent 时，控制面必须实时回答：**「现在到底是谁卡住了，需要人类点确认？」**

两条路线在这里的复杂度差距，可以用一个生活画面来理解：结构化路线像**显式工单系统**——谁需要审批就提交一张带编号的工单；PTY 路线则像**隔着毛玻璃听工厂机器声**——机器突然安静了，你得猜它是在等原料、已经完工，还是卡料停机了。

![图 5 · 阻塞态感知时序对比：持久化 RuntimeRequest 门禁 vs Hook/OSC 仲裁](/images/agent-control-plane-worktree-orchestration-fig-5.svg)

> **图 5**：结构化控制面把审批建模为可持久化的状态机对象，而 PTY 路线必须在高优先级 Hook 信号与易受干扰的终端 OSC 序列之间建立宽限时间窗仲裁。

在路线 A（`t3code`）中，审批是协议内的一等持久化对象 `RuntimeRequest`。用户点击批准后，`RuntimeRequestService.ts` 在分发前严格执行两步防御：先原子落盘为 `resolved` 防并发重入，再校验底层会话仍处于 `live` 活跃态才转发决议：

```ts
// apps/server/src/orchestration-v2/RuntimeRequestService.ts:L78-118 (trimmed)
respond: Effect.fn("RuntimeRequestService.respond")(function* (input) {
  const request = yield* projections.getRuntimeRequest(input.threadId, input.requestId);
  if (request === undefined) {
    return yield* new RuntimeRequestResponseExecutionError({ reason: "request-missing", ... });
  }
  // 1. 先检查状态是否已由调度层原子落盘为 resolved（防止多端重复审批重入）
  if (request.status !== "resolved") {
    return yield* new RuntimeRequestResponseExecutionError({ reason: "request-not-ready", ... });
  }
  // 2. 再校验底层会话是否仍具备 live 恢复能力，且归属当前 providerSessionId
  if (
    request.responseCapability.type !== "live" ||
    request.responseCapability.providerSessionId !== input.providerSessionId
  ) {
    return yield* new RuntimeRequestResponseExecutionError({ reason: "request-not-resumable", ... });
  }
  const session = yield* sessions.get(input.providerSessionId);
  if (Option.isNone(session)) {
    return yield* new RuntimeRequestResponseExecutionError({ reason: "provider-session-not-active", ... });
  }
  yield* session.value.respondToRuntimeRequest({ requestId: input.requestId, ... });
})
```

状态先落盘意味着：哪怕你在思考要不要点“同意”期间控制面重启了，待审批卡片也能完整恢复；若底层会话已死，门禁会立刻拦截无效转发。

而在路线 B（`orca`）中，原生 CLI 只吐字节流。Orca 因此构建了「Agent Hook 优先、OSC 7501 终端状态与按键中断推断兜底」的多层仲裁器（`hook-precedence.ts`）：

```ts
// src/main/agent-hooks/server/program-status/hook-precedence.ts:L6-10,L64-113 (trimmed)
// 1. Hook 沉默 2 分钟内，禁止终端 OSC 7501 兜底信号抢占覆盖
export const HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS = 2 * 60 * 1000
// 2. 子代理 Stop 后给父代理留出 2000ms 唤醒防抖，避免乱序误判为空闲
export const ANTIGRAVITY_PARENT_WAKE_GRACE_MS = 2000

export function programStatusHookYieldEndsAt(
  previous: EnrichedAgentHookEventPayload | undefined,
  payload: ParsedAgentStatusPayload,
  programWorkingSince?: number,
  antigravityHelpersIdleAt?: number
): number | undefined {
  // 仅当上一条权威观测来自 Hook（而非纯会话推断）时才启用宽限仲裁
  if (previous?.observation?.origin !== 'hook' || previous.providerSessionOnly === true) {
    return undefined
  }
  if (antigravityHelpersIdleAt !== undefined && isAntigravityHelperHeldDone(previous, payload)) {
    return Math.max(antigravityHelpersIdleAt, previous.receivedAt) + ANTIGRAVITY_PARENT_WAKE_GRACE_MS
  }
  // 若当前仍处于子代理挂起期，返回 Infinity 持续压制 OSC 降级
  if (
    payload.state === previous.payload.state ||
    (previous.payload.state === 'done' && isAgentStatusHeldOpenByChildWork(payload)) ||
    (payload.state === 'done' && payload.sessionBoundary !== true && isAgentStatusHeldOpenByChildWork(previous.payload))
  ) {
    return Infinity
  }
```

这套仲裁的核心权衡在于 **2 分钟静默宽限窗**：当 Hook 已将任务标为活跃时，即便终端意外吐出疑似空闲的 OSC 7501 序列，仲裁器也要等满 2 分钟才允许降级采信。这避免了长耗时编译期间的误报，但代价是当 CLI 异常崩溃且未发出 `Stop` 钩子时，界面会承受整整 2 分钟的“假忙”滞后。

此外，在多代理协作时，子 Agent 的 `Stop` 钩子常与父 Agent 唤醒信号交错到达，因此代码切片中的 `ANTIGRAVITY_PARENT_WAKE_GRACE_MS = 2000` 专门预留了 2 秒父唤醒宽限，防止控制面误将正在接管控制权的会话标为休眠；同时，Orca 还会接管外部 CLI 配置目录并校验钩子审批信任链（`codex-hook-orca-approvals.ts`），把复杂性转移到了信号去噪与配置注入层。

---

## §5 远程多端投影、安全边界与并行合流：手机为何能安全接管本地 Agent？

看到这里，一个自然浮现的问题是：为什么 `t3code`（`t3.codes`）和 `orca`（`orca.dev`）都在 2026 年不约而同地推出了 Web 与移动端伴侣应用，让你在外面用手机审批家里工作站上的 Agent？

一旦你理解了前两节的解耦模型，答案就水到渠成：**当服务端（Effect Server 或 Daemon）成为唯一的执行边界与单一事实源（Single Source of Truth），手机就只是又一块订阅了同一份状态投影的瘦屏幕。**

![图 6 · 服务端单一事实源与远程多端安全投影：手机为何能安全接管本地 Agent](/images/agent-control-plane-worktree-orchestration-fig-6.svg)

> **图 6**：瘦客户端只订阅投影并发送鉴权决议，宿主机服务端独占文件、进程与本地订阅凭据，从而在不暴露源码与 API Key 的前提下实现跨端审批防裂脑。

如果允许手机或 Web 端各自直连本地目录或维护独立审批状态，桌面和手机同时打开就会立刻出现「审批裂脑」（一端已拒绝、另一端仍显示待确认并重复下发）。

在源码中，`t3code` 靠服务端持久化 `RuntimeRequest` 原子状态防重入；`orca` 则通过 `daemon-server.ts` 里的 `DaemonSessionAttachments`（管理多端附着视图）与 `DaemonStreamDataBatcher`（收敛高频输出防 IPC 拥塞），确保任一端决议都能实时同步并使他端失效。

这套「控制面服务端 + 多端瘦客户端」架构同时确立了两条硬安全边界：

- **执行边界单向隔离**：文件系统读写、Git Worktree 切换与子进程生命周期全部锁死在宿主机服务端；远端客户端永远不直接碰源码目录，只能经鉴权通道（局域网、Tailscale 或中继隧道）发送结构化决议或终端键入。
- **BYOS（Bring Your Own Subscription）凭据不出机**：控制面不转售 Token，也不要求把 API Key 或代码库全量上传第三方云端，而是直接驱动宿主机上已登录的本地 CLI 订阅态。

最后回到并发闭环的终点——**合流（Review & Merge）**。所有隔离的 Worktree 共享同一份底层 Git 对象库，你在桌面或手机上审查各自独立的 Diff，选定满意分支一键发起 PR，淘汰的 Worktree 经 §3.3 安全三段式销毁。

但这里必须交代一条诚实的工程边界：**Worktree 消除的是「运行期的文件踩踏」，并不消除「合流期的语义合并冲突」**——如果两个并发 Agent 同时修改了同一核心模块的接口签名，最终仍需在 PR 阶段经由标准 Git 三方合并或人类裁决收口。

---

## §6 双路线机制总览与选型边界

把进程托管、Worktree 隔离、Turn 快照与阻塞态感知收敛在同一张表里，两条路线的代价转移路径一览无余：

| 机制维度 | 路线 A：结构化协议控制面（T3 Code 样本） | 路线 B：独立 Daemon + PTY 复用（Orca 样本） | 核心代价转移 |
| --- | --- | --- | --- |
| **进程托管与投影** | Effect WebSocket RPC 直连结构化客户端；PTY 仅作辅助 Shell | 独立 `DaemonServer` + `node-pty` + `@xterm/headless` 无头投影 | 路线 A 零终端解析成本；路线 B 需长期维护跨平台 PTY 包装与断帧/应答隔离 |
| **Worktree 隔离与清理** | `assertCheckoutIdle` 含归档运行中线程；`t3.json` 管脚本；Node `rm` 先卸 junction | `.worktreeinclude` 强校验 `checkIgnoredPaths`；`sharedDirectories` + Env 注入 | 两者都必须防共享踩踏与虚假 Diff；清理顺序决定是否留孤儿或误删源目录 |
| **Turn 级实时快照** | `GIT_INDEX_FILE` 影子索引 + `meta.json` 缓存 + 隐藏 Ref + 5s 预算 | 依赖 Worktree 分支边界与原生 Git 状态 | 只有确定性 Turn 边界才能支撑零污染影子索引快照 |
| **阻塞态与审批感知** | 持久化 `RuntimeRequest` 先写 `resolved` 再校验 `live` 转发 | Agent Hook 优先 + 2 分钟静默宽限兜底 OSC 7501 + 托管 Hook 信任校验 | 结构化协议天然有审批契约；PTY 路线用时间窗对抗信号噪声 |
| **决定性失效边界** | 无法接管不开放 RPC/SDK/ACP 的纯 TUI 黑盒工具 | 极度依赖外部 CLI Hook 稳定性；崩溃漏发 `Stop` 会滞后 2 分钟 | 选型变量不是“UI 喜好”，而是底层引擎的协议开放度 |

> **表 1**：结构化协议控制面与 PTY 终端多路复用控制面在五大核心机制上的源码级对比与代价转移矩阵。

![图 7 · 控制面双路线定性选型象限：协议审计性 vs 原生 TUI 兼容](/images/agent-control-plane-worktree-orchestration-fig-7.svg)

> **图 7**：控制面选型没有银弹，而是由「底层是否开放结构化协议」与「是否需要兼容原生全屏 TUI」两个约束共同决定。

做架构决策时，只需盯紧三条边界：

1. **引擎已开放结构化协议（JSON-RPC / SDK / ACP）→ 优先路线 A**：用服务端编排状态机 + 持久化审批 + 影子索引，不要强行引入无头终端仿真自找跨平台 PTY 维护债。
2. **必须兼容未改造原生 CLI / 全屏 TUI → 必须走路线 B**：把 `node-pty` 与 `@xterm/headless` 下沉至独立 Daemon，并从第一天起设计好 Hook 优先级与宽限窗口。
3. **警惕混合双栈陷阱**：在单一产品里同时维护全套 PTY 无头仿真和全套结构化 RPC 状态机，意味着同时承担两份状态同步与跨平台 ConPTY 排障债务，没有刚性双栖需求切忌落入右上象限。

---

## 总结与重点回溯

**核心设计法则：控制面架构不是 UI 偏好，而是底层执行引擎协议开放度的必然投影——前期省掉的协议适配，后期都会以跨平台 PTY 仿真、Hook 注入和启发式状态仲裁的形式双倍还回去。**

多路 Coding Agent 控制面的本质，是在「工作区的共享与隔离」「版本历史的实时快照与洁净度」以及「异步并发与人类注意力门禁」之间建立确定性的工程边界。无论未来出现多少新的 Agent 工作台，只要拿下面这张表里的八条机制判据去照，就能一眼看穿它的底层成色：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码文件 |
| --- | --- | --- | --- |
| 结构化控制面优先于 PTY 正则刮削 | 仅当底层执行引擎提供 JSON-RPC/SDK/ACP 接口时成立；纯黑盒 TUI 下失效 | §2.1、§6 | 图 1、表 1、`ws.ts` / `CodexProvider.ts` |
| PTY 多路复用必须下沉至独立 Daemon + 无头仿真 | 需兼容任意原生 CLI/TUI 且要求 UI 重启不断连；须处理断帧缓冲与查询应答隔离 | §2.2 | 图 2、表 1、`daemon-server.ts` / `headless-emulator.ts` |
| 共享 Checkout 门禁须扫描已归档但仍运行的线程 | 仅在物理工作区共享时触发；漏扫会导致后台任务写盘时被强行切分支 | §3.1 | 图 3、`sharedCheckoutGuard.ts` |
| Worktree 清理须先卸载 NTFS junction 再清元数据 | 尤其在 Windows 或含包管理器链接目录时关键；裸调 `git worktree remove` 有孤儿/穿透风险 | §3.3 | 图 3、`worktreeRemoval.ts` |
| `.worktreeinclude` 必须经 `checkIgnoredPaths` 过滤 | 只允许复制/共享 gitignored 资产；放行未忽略文件会制造虚假 Diff 污染 | §3.2 | 图 3、`worktree-include-file.ts` |
| Turn 级快照使用 `GIT_INDEX_FILE` 影子索引 + 隐藏 Ref | 需复用 `meta.json` stat 缓存并设基线超时预算；5s 超时放行将失去本轮回滚基线 | §4.1 | 图 4、`checkpointCaptureIndex.ts` |
| 阻塞态感知：`RuntimeRequest` 落盘 vs Hook/OSC 2 分钟宽限 | 结构化路线先写 `resolved` 再校验 `live`；PTY 路线无 2 分钟宽限会在长编译期误报空闲 | §4.2、§6 | 图 5、图 7、`RuntimeRequestService.ts` / `hook-precedence.ts` |
| 远程多端投影与 BYOS 安全边界 | 服务端单一事实源防审批裂脑，本地凭据不出机；Worktree 不消除合流期语义冲突 | §5 | 图 6、`daemon-server.ts` / `RuntimeRequestService.ts` |

*(注：文中涉及的仓库符号均已锚定至文末参考文献对应 Commit；`git-annex` 符号链接兼容与 `.worktreeinclude` 解析容量边界等边缘实现细节已剥离至独立专题笔记，本文不展开。)*

---

## 参考文献

- **[E-01]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/ws.ts:L1-L120`（Effect HTTP/WebSocket RPC 服务、`WsRpcGroup`、`WS_METHODS`、`ORCHESTRATION_V2_WS_METHODS`）。
- **[E-02]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/provider/CodexProvider.ts:L1-L66`（`effect/process/ChildProcess` 与 `effect-codex-app-server/client` 结构化协议客户端封装）。
- **[E-03]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/terminal/NodePtyAdapter.ts:L36-L89`（辅助交互终端 `NodePtyAdapter`、`spawn-helper` 权限修复与 Windows `ready_datapipe` 处理）。
- **[E-04]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/daemon/server/daemon-server.ts:L40-L109`（独立 `DaemonServer`、`TerminalHost`、`DaemonSessionAttachments`、`DaemonStreamDataBatcher`、`ProviderRelayHost`）。
- **[E-05]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/daemon/pty-subprocess/native-pty-spawn.ts:L49-L110`（`spawnNativeDaemonPty` 跨平台进程隔离：macOS TCC 包装、cgroup/scope、Windows Job Object 与 ConPTY fallback、nice 清理）。
- **[E-06]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/daemon/emulation/headless-emulator.ts:L39-L100`（`HeadlessEmulator`、`@xterm/headless` + `SerializeAddon`、`partialEscapeTail`、`forwardQueryReplies`）。
- **[E-07]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/git/sharedCheckoutGuard.ts:L17-L100`（`assertCheckoutIdle` 共享工作区防踩踏门禁）。
- **[E-08]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/vcs/GitVcsDriverCore.ts:L7185-L7250`、`apps/server/src/project/WorktreeSetupTracker.ts:L33-L86`、`packages/contracts/src/t3ProjectFile.ts:L26-L76`（`createWorktree`、`WorktreeSetupTracker` 与 `t3.json` 生命周期配置）。
- **[E-09]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/vcs/worktreeRemoval.ts:L50-L99`（先镜像校验、Node `rm` 卸载 NTFS junction 再清 Git 元数据的安全清理流程）。
- **[E-10]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/git/worktrees/content-paths/worktree-include-file.ts:L7-L119`（`.worktreeinclude` 规则限制与 `checkIgnoredPaths` 校验）。
- **[E-11]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/git/worktrees/content-paths/worktree-shared-directories.ts:L18-L90` & `src/main/workspace-hooks/setup-hook-env-vars.ts:L14-L59`（`sharedDirectories` 共享目录与 setup hook 环境变量注入）。
- **[E-12]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/orchestration-v2/CheckpointService.ts:L37-L44` & `CheckpointCaptureService.ts:L28,L72-L120`（`refs/t3/orchestration-v2/checkpoints`、`BASELINE_CAPTURE_BUDGET = 5 seconds`、`REPOSITORY_CAPTURE_CONCURRENCY = 6`）。
- **[E-13]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/vcs/checkpointCaptureIndex.ts:L12-L21,L183-L249` & `apps/server/src/vcs/GitVcsDriverCore.ts:L4198-L4233`（`t3-checkpoint-indexes/`、`GIT_INDEX_FILE` 影子索引与 `meta.json` stat 缓存复用）。
- **[E-14]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/orchestration-v2/RuntimeRequestService.ts:L78-L120`（`RuntimeRequest` 持久化审批门禁与 `responseCapability.type === "live"` 校验）。
- **[E-15]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/agent-hooks/server/program-status/hook-precedence.ts:L6-L110` & `src/main/agent-hooks/server/server-status-inference.ts:L33-L100`（`HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS = 2 * 60 * 1000`、`ANTIGRAVITY_PARENT_WAKE_GRACE_MS = 2000`、`ClaudeTerminalInterruptTracker`）。
- **[E-16]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/codex/trust/hooks/codex-hook-orca-approvals.ts:L39-L100`（托管/原地/系统 Codex Hook Home 区分与 `keySourcePaths` 哈希校验）。
- **[E-17]** Git 官方文档 `git-worktree`（`https://git-scm.com/docs/git-worktree`，Retrieved: `2026-12-03`）——多工作树共享对象库与单分支唯一检出约束。
- **[E-18]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `README.md` 与 `https://t3.codes`（Retrieved: `2026-12-03`）——BYOS 本地订阅驱动、多端实时投影与 ACP 接入定位。
- **[E-19]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `README.md` 与 `https://orca.dev`（Retrieved: `2026-12-03`），并参照 `https://github.com/smtg-ai/claude-squad` 与 `https://github.com/BloopAI/vibe-kanban`——多工作树并发与阻塞提醒生态脉络。
