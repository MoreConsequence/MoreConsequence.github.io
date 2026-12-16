---
title: "Worktree 运行时资源隔离与生命周期调度"
description: "git worktree 只隔离了被追踪的源码文件，却放任环境变量、初始化竞态、后台端口与依赖写锁在多路并发下撞车。本文基于 Orca 与 T3 Code 源码，拆解身份注入与凭据护栏、初始化竞态锁与结算停机、以及软链共享 vs OS 级 CoW 克隆的工程边界。"
publishedAt: "2026-12-06"
tags: ["Coding Agent", "Git Worktree", "资源隔离", "生命周期调度", "Copy-on-Write"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Worktree 运行时资源隔离与生命周期调度

**TL;DR：** `git worktree` 只解决了「多个 Agent 不互相覆盖被追踪源码」的静态问题，却把三类运行时副作用暴露在并发冲突中：路径撞车与无人值守凭据越权、初始化竞态与后台端口泄漏、以及共享 `node_modules` 的包管理器写锁竞争。结合 `stablyai/orca` 与 `pingdotgg/t3code` 源码可见，生产级控制面必须分别在 Hook 环境注入、引用计数锁与结算停机、以及 Fail-Open 共享目录（或 OS 级 CoW 克隆）三层建立确定性边界。

## 前言

开出 5 个 `git worktree` 只需要几毫秒。但只要 5 个 Coding Agent 同时在各自工作树里跑依赖安装、启动本地预览服务并执行构建，系统就会在源码之外的运行时层面迅速撞车。

被 `.gitignore` 排除的 `.env`、依赖目录与本地构建缓存不会自动跟随新分支；后台拉起的 `dev server` 在任务结束后继续占着 `localhost` 端口；无人值守的初始化脚本一旦触发交互式 Git 凭据弹窗，整条并发流水线就会无声卡死。

> **核心命题卡**
> - **核心问题**：`git worktree` 仅隔离被追踪的源码树，多路并发 Agent 如何在不放大磁盘占用与冷启动延迟的前提下，隔离身份凭据、初始化竞态、端口生命周期与依赖写锁？
> - **核心判断**：工作区隔离必须从“静态目录切分”下沉为“运行时生命周期调度”——用不可绕过的环境变量护栏隔离身份与凭据，用持锁与不可取消门禁消除并发回滚竞态，用 Fail-Open 共享或 OS 级 CoW 克隆消解磁盘与写锁悖论。
> - **适用边界**：面向本地或自托管工作站上多任务并行的 Coding Agent 控制面；若每个任务已运行在独立容器或云端微虚机内，则无需在宿主机层面维护端口回收与依赖写锁边界。
> - **跳读索引**：三类运行时副作用全景 → 前言；身份注入与凭据护栏 → §1；初始化竞态锁与结算停机 → §2；共享目录与 CoW 克隆 → §3；三策略对比矩阵 → §4；总结与判据反查 → 总结与重点回溯。

![图 1 · git worktree 运行时隔离缺口与三道控制面防线](/images/agent-runtime-resource-and-merge-isolation-fig-1.svg)

> **图 1**：`git worktree` 只隔离了受 Git 追踪的文件树，多路并发下暴露的身份混淆、初始化竞态与依赖写锁三类副作用，必须由控制面在运行时层逐一兜底。

---

## §1 身份注入与无人值守凭据护栏

工作区创建后的第一道运行时关卡，是告诉初始化脚本「你是谁」以及「你不能碰什么」。仅靠工作目录路径 `cwd` 来区分多路并发工作区，在工程实践中是一个隐蔽的错误假设。

在 `stablyai/orca` 中，工作区除了标准的独立 `git worktree`，还存在多个逻辑工作区共享同一个物理目录的 `folder` 模式。此时如果脚本只读取当前路径，多路并发任务会拿到完全相同的目录名，导致端口偏移、临时缓存或外部登记全部发生碰撞。

因此，`setup-hook-env-vars.ts`（`E-01`）引入了显式的 `HookWorkspaceIdentity` 契约，将唯一工作区标识符 `worktreeId`、逻辑展示名 `displayName` 与物理路径拆开注入，并同步兼容 `CONDUCTOR_WORKSPACE_PATH` 等外部生态约定：

```ts
// stablyai/orca: src/main/workspace-hooks/setup-hook-env-vars.ts:L6-59 (trimmed)
/** The workspace a hook runs for; folder workspaces share one directory, so the path can't name them. */
export type HookWorkspaceIdentity = {
  worktreeId: string
  displayName?: string
  workspacePath?: string
}

export function getSetupEnvVars(
  repo: Pick<WorkspaceHookOwner, 'path' | 'kind'>,
  worktreePath: string,
  identity?: HookWorkspaceIdentity
): Record<string, string> {
  worktreePath = identity?.workspacePath ?? worktreePath
  // folder 模式下多工作区共享同一路径，必须优先使用逻辑 displayName 而非目录基名
  const workspaceName =
    identity?.displayName && isFolderRepo(repo)
      ? identity.displayName
      : getRuntimePathBasename(worktreePath)
  return {
    ORCA_ROOT_PATH: repo.path,
    ORCA_WORKTREE_PATH: worktreePath,
    ORCA_WORKSPACE_NAME: workspaceName,
    // 注入与终端面板一致的 ID，确保 hook 内调用 CLI 时精确附着到当前工作区
    ...(identity
      ? { ORCA_WORKSPACE_ID: identity.worktreeId, ORCA_WORKTREE_ID: identity.worktreeId }
      : {}),
    CONDUCTOR_ROOT_PATH: repo.path,
    CONDUCTOR_WORKSPACE_PATH: worktreePath,
    CONDUCTOR_WORKSPACE_NAME: workspaceName,
    GHOSTX_ROOT_PATH: repo.path
  }
}

export function getSetupRunnerEnvVars(
  repo: WorkspaceHookOwner,
  worktreePath: string,
  identity?: HookWorkspaceIdentity
): Record<string, string> {
  return {
    ...getSetupEnvVars(repo, worktreePath, identity),
    // 无人值守初始化脚本强制锁死凭据护栏，无视用户全局的关闭选项
    [TERMINAL_GIT_CREDENTIAL_GUARD_POLICY_ENV]: 'guard'
  }
}
```

比身份混淆更危险的是**无人值守场景下的凭据越权与挂起**。交互式终端里，开发者有时会为了顺手推代码而全局关闭 Git 凭据保护弹窗；但 Setup Hook 是在后台自动拉起的非交互进程，往往直接执行项目仓库自带的脚本。

如果 `getSetupRunnerEnvVars` 继承用户的全局关闭设置，不仅恶意或误配置的脚本可能借机读取或越权使用宿主机凭据，哪怕只是正常的私有子模块拉取触发了一次密码输入提示，后台进程也会无限期挂死。强制写死 `'guard'`，本质上是把“交互便利性”与“自动化执行沙箱”的权限边界彻底切开。

这一强隔离同样伴随明确的准入代价：在无人值守模式下，凡是依赖宿主机交互式 SSH Agent 或系统 Git 凭据助手来拉取私有依赖（如私有 Git 子模块或内网包源）的初始化脚本，都会因 `'guard'` 拦截而直接鉴权失败。若项目确需拉取私有依赖，必须提前注入最小权限的预配置令牌（如只读 Deploy Token 或 `.npmrc`），而不能放开宿主机全局凭据。

---

## §2 初始化竞态锁与结算自动停机

解决身份与凭据后，下一道难题落在时间轴上：当多个任务并发创建、取消、重用或结束 Worktree 时，控制面如何防止资源生命周期互相踩踏？

![图 2 · Worktree 初始化竞态锁、不可取消门禁与结算自动停机时序](/images/agent-runtime-resource-and-merge-isolation-fig-2.svg)

> **图 2**：`WorktreeSetupTracker` 用引用计数锁保护初始化与回滚窗口，用不可取消门禁截断迟到的取消信号，并在 Turn 结算时联动 `t3.json` 回收预览端口。

在 `pingdotgg/t3code` 中，这段生命周期由 `WorktreeSetupTracker.ts`（`E-03`）与声明式项目契约 `t3ProjectFile.ts`（`E-04`）共同编排，精准堵住三类高频并发漏洞。

### 2.1 持锁防抢占与不可取消门禁

首先是初始化未完成即被抢占或清理。当新分配的 Worktree 正在执行阻塞式依赖安装或失败回滚时，如果外部清理任务误判其为“空闲目录”并直接删除，就会导致半成品状态崩溃。`holdWorkspace(threadId)` 用引用计数和 `Deferred` 信号锁住工作区，直到初始化或回滚彻底完成才放行 `awaitWorkspaceRelease`。

其次是迟到的取消信号误回滚已启动线程。用户点击“取消准备”的异步 RPC 往往存在毫秒级延迟；若此时初始化刚好结束、Agent 线程已派发执行，迟到的 `cancel()` 就会把正在干活的线程连同工作区一并回滚。`markUncancellable(threadId)` 在派发前将内部 `fiber` 置为 `null`，使迟到取消直接返回 `false`。

```ts
// pingdotgg/t3code: apps/server/src/project/WorktreeSetupTracker.ts:L303-352 (trimmed)
const markUncancellable: WorktreeSetupTracker["Service"]["markUncancellable"] = (threadId) =>
  Ref.update(setups, (current) => {
    const existing = current.get(threadId);
    if (!existing || existing.fiber === null) return current;
    // 在派发 Agent 线程前清空 fiber 引用，阻断迟到 cancel() 的中断与回滚路径
    const next = new Map(current);
    next.set(threadId, { ...existing, fiber: null });
    return next;
  });

const cancel: WorktreeSetupTracker["Service"]["cancel"] = Effect.fn(
  "WorktreeSetupTracker.cancel",
)(function* (threadId) {
  const current = yield* Ref.get(setups);
  const tracked = current.get(threadId);
  if (!tracked || tracked.snapshot.phase !== "running" || !tracked.fiber) {
    return false;
  }
  yield* Fiber.interrupt(tracked.fiber);
  return true;
});

const holdWorkspace = (threadId: ThreadId) =>
  Effect.sync(() => {
    const hold = workspaceHolds.get(threadId) ?? {
      count: 0,
      released: Deferred.makeUnsafe<void>(),
    };
    hold.count += 1;
    workspaceHolds.set(threadId, hold);
    let released = false;
    return Effect.sync(() => {
      if (released) return;
      released = true;
      hold.count -= 1;
      if (hold.count > 0) return;
      workspaceHolds.delete(threadId);
      Deferred.doneUnsafe(hold.released, Effect.void);
    });
  });
```

### 2.2 防线自身的复杂度债务与失效边界

这两道状态机锁也引入了新的复杂度债务。`holdWorkspace` 依赖初始化与回滚路径最终触发释放回调；一旦项目自带的 setup 脚本因网络挂起或死锁而长期不退出（且外层缺少强制超时熔断），引用计数就会永久大于零，导致该 Worktree 及其关联目录持续处于锁死状态、无法被清理回收。

同理，`markUncancellable` 将 `fiber` 置空是一道不可逆的单向门禁。一旦跨过该门禁并进入 Agent 派发流程，用户此前发起的“取消初始化”操作便彻底失去回滚能力；若后续需要中止任务，只能等待 Agent Turn 生命周期接管或走更重型的整线程中断路径。

### 2.3 Turn 结算后的预览进程与端口回收

第三类漏洞来自 Turn 结算后的预览进程与端口残留。依赖安装脚本（如 `pnpm install`）必须阻塞等待完成，而开发预览服务（如 `vite dev`）则需要后台常驻并在本轮任务结束时自动停掉，否则几个 Worktree 轮流启动后 `localhost:3000` 很快就会全部占满报错。

为此，`t3ProjectFile.ts`（`E-04`）在 `t3.json` Schema 中把脚本行为拆成正交的声明式字段，把“是否阻塞 Agent 启动”与“何时自动停机清理”交给控制面统一调度：

```ts
// pingdotgg/t3code: packages/contracts/src/t3ProjectFile.ts:L38-67 (trimmed)
runOnWorktreeCreate: Schema.optionalKey(
  Schema.Boolean.annotate({
    description: "When true, the script runs automatically after a worktree is created for a new thread.",
  }),
),
runOnSettle: Schema.optionalKey(
  Schema.Boolean.annotate({
    // 仅在独立 worktree 的线程结算时触发（如清理构建产物），主目录线程跳过
    description: "When true, the script runs in the thread's worktree each time the thread settles...",
  }),
),
stopOnSettle: Schema.optionalKey(
  Schema.Boolean.annotate({
    // Turn 结算时自动终止该脚本的终端及其子进程树，彻底释放端口占用
    description: "When true, T3 stops this action's terminal and child processes when its thread settles.",
  }),
),
async: Schema.optionalKey(
  Schema.Boolean.annotate({
    // 设为 false 时挂起 Agent 直到初始化脚本退出；默认 true 允许并行启动
    description: "Only for runOnWorktreeCreate scripts. When true (the default), the agent starts while the script is still running. Set false to hold the agent until the script exits.",
  }),
),
```

这种声明式拆分的价值在于：控制面不再靠猜进程的退出码来决定生命周期，而是明确区分「阻塞前置依赖（`async: false`）」与「随 Turn 结算回收的伴生服务（`stopOnSettle: true`）」。

---

## §3 共享目录 vs Copy-on-Write 依赖克隆

第三道碰撞来自体积庞大的依赖目录与构建缓存。如果每次新建 Worktree 都执行完整 `npm install` 或 `cargo build`，5 个并发任务就会把磁盘占用和冷启动耗时同时放大 5 倍；但如果粗暴地用符号链接（Symlink）共享同一份 `node_modules`，并发的包管理器或增量编译器立刻会撞上文件写锁。

![图 3 · 依赖与构建目录三策略对比：全量重装 vs 软链共享 vs CoW 克隆](/images/agent-runtime-resource-and-merge-isolation-fig-3.svg)

> **图 3**：软链共享用零增量磁盘换取冷启速度，但无法隔离并发写入；OS 级 Copy-on-Write 克隆通过写时分裂物理块，同时消除了磁盘放大与写锁冲突。

在引入内核级 CoW 之前，`Orca` 通过 `worktree-shared-directories.ts`（`E-02`）实现了一套极度克制的软链共享方案，把工程重点放在**防阻塞降级（fail-open）**与**保护用户自有普通文件**上：

```ts
// stablyai/orca: src/main/git/worktrees/content-paths/worktree-shared-directories.ts:L44-85,L95-107 (trimmed)
/** Configured link candidates; pair with findExistingWorktreeSymlinkPaths to preserve user-owned regular files. */
export function getWorktreeSharedLinkPaths(repo: Pick<Repo, 'path' | 'symlinkPaths'>): string[] {
  return Array.from(
    new Set([...(repo.symlinkPaths ?? []), ...getConfiguredWorktreeSharedDirectories(repo.path)])
  )
}

/** Share only existing gitignored directories; failures return [] so sharing cannot block creation. */
export async function resolveWorktreeSharedDirectories(
  repoPath: string,
  options: GitRuntimeOptions = {}
): Promise<string[]> {
  try {
    const configured = loadHooks(repoPath)?.worktree?.sharedDirectories ?? []
    if (configured.length === 0) return []

    // 限制并发 stat 探测数（上限 8），避免大仓库下触发文件描述符风暴
    const probes = await mapWithConcurrency(
      configured,
      SHARED_DIRECTORY_STAT_CONCURRENCY,
      async (relativePath) => {
        try {
          return {
            relativePath,
            exists: true,
            isDirectory: (await stat(join(repoPath, relativePath))).isDirectory()
          }
        } catch {
          return { relativePath, exists: false, isDirectory: false }
        }
      }
    )
    const existing = probes.filter((p) => p.exists && p.isDirectory).map((p) => p.relativePath)
    if (existing.length === 0) return []

    // 强制经 git check-ignore 校验，严禁共享未忽略目录以免污染 Git 状态
    const ignored = new Set(await checkIgnoredPaths(repoPath, existing, options))
    return existing.filter((relativePath) => ignored.has(relativePath)).sort()
  } catch (error) {
    // Fail-Open：任何探测或 Git 校验异常都静默降级为 []，绝不阻塞 Worktree 创建
    console.warn('[worktree-shared-directories] Failed to resolve shared directories:', error)
    return []
  }
}
```

这段实现揭示了软链共享的三条硬约束：第一，必须限制并发 `stat` 探测（`SHARED_DIRECTORY_STAT_CONCURRENCY = 8`）并用 30 秒 TTL / 512 条 LRU 缓存配置；第二，清理或重建链接时必须配合 `findExistingWorktreeSymlinkPaths`，只操作真正的符号链接，防止误删用户在当前分支手工创建的同名普通目录或文件；第三，共享解析属于优化路径而非正确性前提，因此必须 fail-open 返回 `[]`。

然而，软链共享的物理边界也很明确：**它只适合只读模型资产或自带全局锁的缓存（如 pnpm store），一旦两个 Agent 同时在软链共享的 `node_modules` 或 `.next` 目录里写文件，依然会触发写锁报错或产物互相覆盖。**

要彻底打破“省磁盘”与“零写锁”之间的两难，演进方向是下沉到操作系统的 Copy-on-Write（写时复制）克隆原语（`E-05`）：macOS APFS 上的 `clonefile(2)` 与 Linux Btrfs/XFS 上的 `ioctl_ficlonerange(2)`（即 `cp --reflink=auto`）。

CoW 克隆会在毫秒级内为新 Worktree 生成一套独立的目录与 inode 元数据，初始阶段与主仓共享同一批只读物理数据块，磁盘增量接近于零；只有当某个 Agent 实际修改或新增了某个依赖文件时，文件系统才会按块分配新的物理页。

但在工程落地中，OS 级 CoW 并非没有边界的银弹。对大型 `node_modules` 目录树执行递归克隆时，POSIX 目录遍历与逐文件克隆并不具备全局原子性：若主仓恰巧在同步执行依赖更新或写入构建缓存，新克隆出的目录树可能出现跨文件状态不一致的“撕裂克隆”（torn clone），因此克隆前仍需冻结源目录写入或仅克隆只读基线。

其次，`clonefile(2)` 与 `ioctl_ficlonerange(2)` 均要求源路径与目标路径位于同一文件系统挂载点内。当宿主机把主仓放在系统盘、却把 Worktree 挂载到外接高速 NVMe 卷时，系统调用会直接返回 `EXDEV` 错误；控制面必须捕获该错误并显式降级为独立安装或普通拷贝，而不能静默假设零开销克隆必然成功。

最后，还需厘清 pnpm 硬链接（hard-link）内容寻址仓库与 CoW 克隆的语义差异。pnpm 通过硬链接把全局 store 中的文件直接映射到各 Worktree 的 `node_modules`，虽然同样省磁盘，但多个 Worktree 共享同一批 inode——若某工具执行原地覆写（in-place write）而非先删后写，仍会反向污染全局 store；而 CoW 克隆为每个 Worktree 分配独立 inode，任何原地修改都会在块层自动写时分裂，隔离安全性更高。

---

## §4 三策略对比矩阵与选型边界

将独立全量重装、软链共享与 OS 级 CoW 克隆放在同一组工程约束下对比，各自的适用边界与代价转移路径一目了然：

| 机制维度 | 策略 1：独立全量重装 | 策略 2：软链共享（Orca 样本） | 策略 3：OS 级 CoW 克隆 |
| --- | --- | --- | --- |
| **磁盘空间占用** | 随并发 Worktree 数量 `N` 线性放大 | 近零增量（仅多出符号链接 inode） | 初始近零增量，仅改动文件按块分裂 |
| **冷启动耗时** | 慢（每路完整网络/磁盘解包） | 极快（`stat` + `symlink` 毫秒级） | 极快（元数据克隆，无需拷贝数据块） |
| **并发写锁隔离** | 完全隔离，无任何写锁冲突 | 共享物理目录，并发写必撞锁或污染 | 完全隔离，各路可安全执行独立写入 |
| **防误删与清理要求** | 直接随目录递归删除 | 须校验 `checkIgnoredPaths` 与真实 symlink | 直接随目录删除，内核自动回收引用计数 |
| **核心失效边界** | 磁盘爆满或超大型 Monorepo 安装超时 | 不可用于被并发改写的构建目录与局部依赖 | 强依赖底层文件系统支持（APFS / Btrfs / XFS），不支持跨挂载点 |

> **表 1**：Worktree 依赖与构建目录三种隔离策略在磁盘放大、冷启动、并发写锁与失效边界上的横向对比。

在实际落地时，最稳妥的工程组合是**分层策略**：对跨分支绝对不变的大型只读资产（如本地模型权重、只读数据集）使用经 `checkIgnoredPaths` 校验的软链共享；对需要被 Agent 独立修改或重新编译的 `node_modules` 与构建目录，优先探测宿主文件系统是否支持 `clonefile(2)` / `FICLONE` `reflink`，在不支持的文件系统（如传统 ext4 或 Windows NTFS）上再降级回独立安装或受控的局部缓存。

---

## 总结与重点回溯

**核心设计法则：把 `git worktree` 当成完整的并发隔离边界是一种危险的简化——源码树的隔离只是起点，控制面必须接管环境变量身份、凭据护栏、初始化竞态锁、伴生端口回收以及依赖目录的写时分离，才能让多路 Agent 在同一台宿主机上安全并行。**

无论是 `Orca` 在 Hook 与目录共享层建立的 Fail-Open 防线，还是 `T3 Code` 在 `WorktreeSetupTracker` 与 `t3.json` 中落地的锁状态机，本质上都在回答同一个问题：如何让并发任务在不互相阻塞的前提下，拥有确定性的启动、运行与退出边界。下表汇总了全文的关键工程判据，便于架构评审时逐项核验：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据编号 |
| --- | --- | --- | --- |
| 显式注入工作区 ID 而非依赖 `cwd` 区分身份 | 存在共享物理路径模式（如 `folder` 工作区）时必选；纯路径基名必撞车 | §1 | 图 1、E-01 |
| 无人值守 Setup Hook 强制锁死凭据护栏 | 自动拉起项目内脚本时必须覆盖用户全局关闭选项，防越权与挂死 | §1 | 图 1、E-01 |
| `holdWorkspace` + `markUncancellable` 护航初始化 | 存在异步取消与并发清理时必选；派发前须置空 `fiber` 防误回滚 | §2 | 图 2、E-03 |
| 声明式区分阻塞初始化与 `stopOnSettle` 停机 | 本地预览服务并发启动时必选；缺乏停机契约将导致 `localhost` 端口泄漏 | §2 | 图 2、E-04 |
| 软链共享必须 fail-open 且只作用于 gitignored 目录 | 仅适只读资产或自带锁缓存；并发写入构建目录必须转向 CoW 克隆 | §3、§4 | 图 3、表 1、E-02、E-05 |

---

## 参考资料

- **[E-01]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/workspace-hooks/setup-hook-env-vars.ts:L6-59`（`HookWorkspaceIdentity`、`getSetupEnvVars`、`getSetupRunnerEnvVars` 与强制 `TERMINAL_GIT_CREDENTIAL_GUARD_POLICY_ENV = 'guard'`）。
- **[E-02]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/main/git/worktrees/content-paths/worktree-shared-directories.ts:L9-108`（`CONFIGURED_SHARED_DIRECTORIES_CACHE_TTL_MS = 30_000`、`MAX_CONFIGURED_SHARED_DIRECTORIES_CACHE_ENTRIES = 512`、`getConfiguredWorktreeSharedDirectories` TTL+LRU 缓存、`getWorktreeSharedLinkPaths` 与 `resolveWorktreeSharedDirectories` fail-open 探测）。
- **[E-03]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `apps/server/src/project/WorktreeSetupTracker.ts:L33-86,L303-352`（`WorktreeSetupTracker`、`holdWorkspace`、`markUncancellable` 与 `cancel`）。
- **[E-04]** `pingdotgg/t3code` @ `7b7ca65f9a02b63df912168cea04c5a5f4d055c1`, `packages/contracts/src/t3ProjectFile.ts:L26-76`（`T3ProjectFileScript` 中的 `runOnWorktreeCreate`、`async`、`runOnSettle`、`stopOnSettle`）。
- **[E-05]** Linux `ioctl_ficlonerange(2)` & macOS `clonefile(2)` 官方手册——文件系统级 Copy-on-Write 克隆原语与写时块分裂边界。
