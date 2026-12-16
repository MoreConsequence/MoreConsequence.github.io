---
title: "Agent 长期记忆与 Git 文件系统同步原理解析"
description: "为什么 Coding Agent 的长期记忆正从向量库 CRUD 工具转向 Git 支撑的上下文文件系统（MemFS）？本文基于 Letta Context Repositories 演进与 Letta Code、Pi 的一线源码，拆解声明式/过程式记忆的文件落盘边界、本地 Git 代理重写与无头子代理隔离门禁，以及 403 权限撤销清理中的 TOCTOU 防护机制。"
publishedAt: "2026-12-07"
tags: ["Coding Agent", "长期记忆", "Git", "MemFS", "系统安全"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 长期记忆与 Git 文件系统同步原理解析

**TL;DR：** 将 Coding Agent 的长期记忆从「向量库 CRUD 工具」迁往「Git 支撑的上下文文件系统（MemFS）」，本质上是把状态管理交还给 Agent 最擅长的原生文件与 Git 工具链，从而获得版本化、分支实验与 Diff 审计能力。但当记忆变成宿主磁盘上的真实 Git 仓库后，系统必须立刻解决三道底层安全与隔离难题：沙箱内 Git 远端凭据不能直露、无状态子代理不能误挂持久记忆，以及权限撤销清理时必须防止 TOCTOU 竞态误删宿主目录。

## 前言

早期 Coding Agent 的长期记忆大多封装成一组专用工具：`memory_insert`、`memory_replace` 或向量语义检索接口。这种设计在简单问答场景尚可运转，但在长程代码工程中很快暴露出结构性短板。

每次记忆更新都会直接覆盖旧值，既无法像代码一样做 `git diff` 审计，也无法开一条实验分支验证新策略；同时，额外的记忆 Tool Schema 会持续挤占宝贵的上下文窗口，迫使模型在「调用专用记忆 API」与「使用原生 Bash/文件工具」之间来回切换。

> **核心命题卡**
> - **核心问题**：将 Agent 长期记忆下沉为本地 Git 文件系统（MemFS）后，如何在复用原生文件与版本控制工具的同时，守住凭据隔离、无头子代理防污染与异常清理防误删三条系统底线？
> - **核心判断**：MemFS 把记忆管理转化为标准的 Git 同步问题，其工程重心不再是向量召回算法，而是宿主机本地代理重写（`isLocalhostUrl`）、会话级无状态门禁（`isFreshStatelessSubagent`）以及基于 `dev:ino:ctimeNs` 身份指纹的 Fail-Closed 清理链。
> - **适用边界**：适用于需要跨会话持久记忆、多端同步与可控审计的 Coding Agent 运行时；纯一次性无状态脚本或全封闭单次问答无需引入本地 Git 同步状态机。
> - **跳读索引**：向量库到 MemFS 演进与 Skills 边界 → §1；本地代理重写与无头隔离门禁 → §2；403 清理的 TOCTOU 防护链 → §3；三代记忆架构对比矩阵 → §4；核心判据反查 → 总结与重点回溯。

---

## §1 从向量库 CRUD 到 MemFS：为什么文件 + Git 更适合编码记忆

将长期记忆变成文件系统，并非单纯为了「换一种存储介质」，而是顺应 Coding Agent 的核心能力分布。Letta 在 *Context Repositories (MemFS)* 架构演进中指出，代码模型在预训练与强化学习阶段已经对 `read`、`edit`、`grep`、`bash` 与 `git` 形成了极高的操作熟练度 `[E-05]`。

![图 1 · 向量库 CRUD 与 Git MemFS 上下文仓库架构对比](/images/agent-memory-git-fs-vs-vector-store-fig-1.svg)

> **图 1**：MemFS 用原生文件读写与 Git 历史替代了黑盒向量库 CRUD 工具，但同步机制也把远端凭据隔离、分支合并冲突与安全清理复杂度引入了本地运行时。

当记忆以 Markdown 文件与目录树组织在本地 Git 仓库中时，Agent 不再需要学习专用的记忆修改协议。它可以像维护业务代码一样用 `grep` 检索历史决策、用 `git log` 追溯某条规则何时写入，甚至在分支上先试验一组新指令再决定是否合并回主干 `[E-05]`。

### 1.1 声明式核心记忆与过程式 Skills 的物理边界

在文件系统记忆范式下，记忆通常分化为两类资产：描述用户偏好与项目约束的声明式文件（如 `system/*.md`），以及封装可复用工作流的过程式记忆（Skills）。以 `badlogic/pi-mono` 的 `skills.ts` 为例，过程式记忆的加载必须设立严格的格式与路径过滤边界 `[E-04]`：

```ts
// packages/coding-agent/src/core/skills.ts:L10-65 (trimmed)
// 1. 严格限制技能名称与描述长度，防止恶意超长元数据撑爆系统提示词
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;

// 2. 复用 Git 与文件检索生态的忽略规则，避免扫描 node_modules 或临时构建产物
const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

function prefixIgnorePattern(line: string, prefix: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) return null;
  // ... 处理 ! 取反与前导 / 锚定，将子目录规则重写为相对 rootDir 的前缀规则
  const prefixed = prefix ? `${prefix}${pattern}` : pattern;
  return negated ? `!${prefixed}` : prefixed;
}

function addIgnoreRules(ig: IgnoreMatcher, dir: string, rootDir: string): void {
  const relativeDir = relative(rootDir, dir);
  const prefix = relativeDir ? `${toPosixPath(relativeDir)}/` : "";
  // 3. 逐层读取忽略文件并注入 ignore 匹配器，确保项目级技能目录受控收敛
  for (const filename of IGNORE_FILE_NAMES) {
    const ignorePath = join(dir, filename);
    if (!existsSync(ignorePath)) continue;
    // ...
  }
}
```

这段实现揭示了文件型记忆的第一条工程约束：**文件系统天然包含大量噪音与不可控膨胀风险**。如果不对名称、描述长度以及 `.gitignore` 规则做前置收敛，Agent 一旦挂载大型代码库，就会把构建缓存甚至恶意长文本当作过程记忆注入上下文 `[E-04]`。

### 1.2 Git 同步状态机、并发冲突与信任边界下移

把记忆交给 Git 并非零成本，这也解释了为什么许多团队在中心化服务端 API 与 MemFS 之间反复权衡。中心化数据库天然具备行级原子 `UPDATE`，而 MemFS 换取了原生工具链，却把多端并发冲突与同步状态收敛留给了本地运行时 `[E-05]`。

在 `letta-code` 的 `src/websocket/listener/memfs-sync.ts` 中，同步状态机通过 `ensureMemfsSyncedForAgent` 与 `syncMemfsForAgent` 控制收敛边界 `[E-01]`：

```ts
// src/websocket/listener/memfs-sync.ts:L145-174 (E-01)
export async function ensureMemfsSyncedForAgent(
  listener: ListenerRuntime,
  agentId: string,
): Promise<boolean> {
  if (isMemoryUnavailable(agentId)) return false;
  const existing = listener.memfsSyncedAgents.get(agentId);
  if (existing) return existing;

  const promise = syncMemfsForAgent(agentId).then(
    () => true,
    async (err) => {
      if (isMemoryAccessRefusal(err)) {
        await removeRefusedCheckout(agentId, err);
        markMemoryUnavailable(agentId);
      } else {
        listener.memfsSyncedAgents.delete(agentId);
      }
      return false;
    },
  );
  listener.memfsSyncedAgents.set(agentId, promise);
  return promise;
}
```

这套状态机有三条收敛规则。第一，`listener.memfsSyncedAgents` 按 `agentId` 缓存并发同步 `Promise`，避免同一 Agent 在多路事件并发到达时重复执行 `git pull`。

第二，`syncMemfsForAgent` 会先校验 `isMemfsExplicitlyDisabled` 与 `agent.tags`，若云端已开启 MemFS 但本地缺少标记，则以 `pullOnExistingRepo: true` 与 `throwOnPullFailure: true` 自动修复并拉取更新 `[E-01]`。

第三，失败分支严格区分「永久拒绝」与「瞬态故障」。当多端并发修改同一 `system/*.md` 引发拉取冲突或网络异常时，`else` 分支会删除 `memfsSyncedAgents` 缓存，使后续请求可以重试；若工作区残留 `<<<<<<<` / `>>>>>>>` 冲突标记，则需依赖上层分支隔离或变基策略消解，避免污染下一次 `read` 上下文 `[E-01][E-05]`。

而在长程运行下，MemFS 还有三类失效边界：Git 历史膨胀会持续抬高拉取延迟；本地回环代理崩溃会导致重写后的 `127.0.0.1` 同步链路超时；一旦 `HTTP 403` 触发 `markMemoryUnavailable(agentId)`，当前监听进程会短路后续所有同步请求，直至权限恢复并重置监听会话 `[E-01][E-02]`。

更根本的变化在于安全模型：**记忆从云端 API 下沉为宿主磁盘上的有状态 Git 副本后，信任边界也同步下移到了宿主文件系统与本地进程空间**。下文 §2 与 §3 拆解 `letta-code` 如何在宿主机侧守住「入口凭据隔离」与「目录销毁防误删」两道防线。

---

## §2 宿主机入口防线：无头子代理隔离与本地代理重写

当信任边界下移至宿主磁盘后，控制面必须在会话同步前卡住两道入口门禁：一道管「谁有资格挂载持久本地副本」，另一道管「Git 拉取与推送时云端凭据如何不进沙箱」。

![图 2 · 本地 Git 代理重写与无头子代理隔离门禁拓扑](/images/agent-memory-git-fs-vs-vector-store-fig-2.svg)

> **图 2**：无头子代理在会话入口即被 `resolveHeadlessMemfsPolicy` 拦截为无状态模式，而获准挂载的会话则通过 `insteadOf` 将远端请求重写至宿主机回环代理，确保 OAuth 凭据不进入沙箱。

### 2.1 无头子代理隔离门禁：为什么一次性子任务不能挂 MemFS

在多 Agent 协作中，主代理经常拉起临时的无头子代理（Subagent）执行单次代码检索或测试修复。如果子代理也默认挂载并回写主代理的持久 MemFS，一次临时任务的局部上下文或错误尝试就会直接污染主代理的长期记忆。

`letta-code` 在 `src/headless-memfs-policy.ts` 中用纯函数门禁切断了这条污染路径 `[E-03]`：

```ts
// src/headless-memfs-policy.ts:L15-27 (E-03)
export function resolveHeadlessMemfsPolicy(
  options: HeadlessMemfsPolicyOptions,
): HeadlessMemfsPolicy {
  // 1. 只要当前角色是子代理且请求创建新 Agent 实例，直接判定为全新无状态子代理
  const isFreshStatelessSubagent =
    options.isSubagentRole && options.newAgentRequested;
  return {
    isFreshStatelessSubagent,
    // 2. 满足显式无状态请求、无状态子代理或带无状态标签任一条件，即禁止挂载持久 MemFS
    isStatelessSession:
      options.statelessRequested ||
      isFreshStatelessSubagent ||
      isStatelessSubagentTags(options.agentTags),
  };
}
```

这条门禁将「子代理生命周期」与「持久记忆所有权」物理隔离：只有明确作为持久主会话运行的 Agent 才允许进入 MemFS 同步链路，从源头上消除了跨任务记忆串味 `[E-03]`。

### 2.2 本地代理 URL 重写：凭据不出宿主机

获准挂载 MemFS 后，沙箱内的 Git 客户端需要从云端（`api.letta.com/v1/git/`）拉取与推送记忆分支。如果直接把云端 OAuth Token 塞进沙箱环境变量或 `.git/config`，沙箱内运行的任意 Shell 命令都可以直接窃取凭据。

`src/backend/api/memfs-git-proxy.ts` 采用 Git 原生 `url.<base>.insteadOf` 重写机制，将鉴权边界留在宿主机本地代理中 `[E-02]`：

```ts
// src/backend/api/memfs-git-proxy.ts:L4-12,L45-69 (E-02)
function isLocalhostUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    // 1. 硬性白名单：只允许指向本机回环地址，防止环境变量被劫持外发至第三方服务器
    return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

export function getMemfsGitProxyRewriteConfig(
  env: NodeJS.ProcessEnv = process.env,
): MemfsGitProxyRewriteConfig | null {
  const rawProxyBaseUrl = env[LETTA_MEMFS_GIT_PROXY_BASE_URL_ENV]?.trim();
  if (!rawProxyBaseUrl || !isLocalhostUrl(rawProxyBaseUrl)) {
    return null;
  }

  const memfsBaseUrl = trimBaseUrl(getMemfsServerUrl());
  // 2. 仅当目标远端确实指向官方云端域名时才启用重写，避免误伤自托管实例
  if (!memfsBaseUrl.includes("api.letta.com")) {
    return null;
  }

  const proxyBaseUrl = trimBaseUrl(rawProxyBaseUrl);
  const proxyPrefix = `${proxyBaseUrl}/v1/git/`;
  const memfsPrefix = `${memfsBaseUrl}/v1/git/`;

  return {
    proxyBaseUrl,
    memfsBaseUrl,
    proxyPrefix,
    memfsPrefix,
    // 3. 生成 Git 配置键：将云端前缀透明重写为本地回环代理，由宿主机代为注入 OAuth 凭据
    configKey: `url.${proxyPrefix}.insteadOf`,
    configValue: memfsPrefix,
  };
}
```

这里有两个关键防御细节：`isLocalhostUrl` 锁死了代理只能是 `localhost`、`127.0.0.1`、`::1` 或 `[::1]`，防止攻击者通过环境变量把 Git 流量重定向到外部恶意中继；同时硬编码校验 `memfsBaseUrl.includes("api.letta.com")`，避免误触本地测试环境 `[E-02]`。

但这套「云端域名硬编码 + 本地回环代理」也带来了明确的私有化部署债务：一旦企业客户使用自托管域名，重写规则就会直接跳过（返回 `null`），自托管环境不仅无法复用同一套宿主机凭据隔离链路，还需额外承担本地代理端口分配与进程保活的运维成本 `[E-02]`。

---

## §3 宿主机销毁防线：用四重 TOCTOU 防护阻断误删

信任边界下移至宿主磁盘的另一面，是权限撤销时的目录销毁风险。当云端返回 `HTTP 403` 时，同步监听器 `ensureMemfsSyncedForAgent` 会调用 `removeRefusedCheckout` 递归清理本地 MemFS 检出目录，并在之后将其标记为不可用 `[E-01]`。

在本地执行 `rm(..., { recursive: true, force: true })` 是整个链路中风险最高的操作。如果并发线程或外部进程在「路径校验」与「执行删除」的时间窗口内替换了符号链接、修改了目录结构，或者当前进程的工作目录（`process.cwd()`）恰好位于目标路径内部，就会引发典型的 TOCTOU（Time-of-Check to Time-of-Use）误删事故。

![图 3 · 403 权限撤销清理的四重 TOCTOU 防护链](/images/agent-memory-git-fs-vs-vector-store-fig-3.svg)

> **图 3**：`removeRefusedCheckout` 在真正执行 `rm` 前连续叠加路径逃逸校验、`dev:ino:ctimeNs` 身份指纹捕获、远端 `origin` 归属比对与持锁后第三次指纹复核，任一环节漂移即 Fail-Closed 中止。

`src/websocket/listener/memfs-sync.ts` 中的 `removeRefusedCheckout` 用四道连续校验把递归删除锁死在确定性边界内 `[E-01]`：

```ts
// src/websocket/listener/memfs-sync.ts:L15-85 (trimmed, E-01)
async function removeRefusedCheckout(agentId: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  // Pre. 前置条件：仅非本地后端且明确匹配 HTTP 403 时才触发清理；并拒绝含路径分隔符的非法 agentId
  if (isLocalBackendEnvEnabled() || !/(?:returned error:|HTTP(?: status)?)[ :]*403\b/i.test(message)) return;
  if (!agentId || agentId === "." || agentId === ".." || /[/\\]/.test(agentId)) return;

  const expected = join(configDir, "agents", agentId, "memory");
  const checkout = resolve(getScopedMemoryFilesystemRoot(agentId));
  const identity = async () => {
    if (isLocalBackendEnvEnabled() || resolve(getScopedMemoryFilesystemRoot(agentId)) !== checkout ||
        (await realpath(checkout)) !== expected) return null;
    // 1. 路径逃逸与自毁校验：若 process.cwd() 落入 expected 目录或其子目录内，直接放弃清理
    const cwdRelative = relative(expected, await realpath(process.cwd()));
    if (!cwdRelative || (!cwdRelative.startsWith(`..${sep}`) && cwdRelative !== ".." && !isAbsolute(cwdRelative))) {
      return null;
    }
    // 2. lstat 绑定指纹：不跟随符号链接捕获目录与 .git 的 dev:ino，叠加 config 的 ctimeNs
    const dir = await lstat(checkout, { bigint: true });
    const git = await lstat(join(checkout, ".git"), { bigint: true });
    if (!dir.isDirectory() || !git.isDirectory()) return null;
    const config = await stat(join(checkout, ".git", "config"), { bigint: true });
    return `${dir.dev}:${dir.ino}:${git.dev}:${git.ino}:${config.dev}:${config.ino}:${config.ctimeNs}`;
  };

  const before = await identity();
  if (!before) return;
  const { stdout } = await execBounded("git", ["--git-dir", join(checkout, ".git"), "remote", "get-url", "origin"], { cwd: checkout, timeoutMs: 5_000 });
  // 3. 远端归属校验与二次比对：确认 origin 归属当前 agentId 后再次核对指纹
  if (!isMemfsRemoteUrlForAgent(stdout.trim(), agentId) || (await identity()) !== before) return;
  // 4. 持锁后第三次比对并执行 rm：获取互斥锁后复核指纹，通过才递归删除
  const release = await claimMemoryOperation(checkout);
  if (!release) return;
  try {
    if ((await identity()) !== before) return;
    await rm(checkout, { recursive: true, force: true });
  } finally {
    await release();
  }
}
```

这套清理链的核心设计在于指纹构造、并发互斥锁与持锁复核的配合。`identity()` 先用 `realpath` 消解符号链接并校验 `process.cwd()` 未落入目标目录，再用 `lstat`（不跟随符号链接）绑定 `checkout` 与 `.git` 的 `dev:ino`。

最后叠加 `.git/config` 的 `stat` 与纳秒级元数据变更时间 `ctimeNs`：即使攻击者或并发进程通过硬链接替换、或者在毫秒级竞态窗口内篡改远端 `origin` URL，文件的 `ctimeNs` 也会立即变化，从而在 `claimMemoryOperation` 持锁后的第三次 `identity()` 比对中被捕获 `[E-01]`。

工程上，`claimMemoryOperation(checkout)` 充当针对同一记忆目录的并发操作互斥锁。若锁获取失败（超时返回 `null`）、指纹漂移或 `rm` 异常，函数遵循 Fail-Closed 直接退出；无论清理成功与否，外层 `ensureMemfsSyncedForAgent` 随后都会调用 `markMemoryUnavailable(agentId)` 阻断后续同步，直到权限恢复并重置会话进程 `[E-01]`。

---

## §4 架构权衡与失效边界：Git 副本并不适合所有会话

纵观 Coding Agent 记忆系统的演进，从早期「全量塞入提示词」到「向量库 CRUD 工具」，再到「Git 支撑的上下文文件系统（MemFS）」，每一次迁移都在解决前代瓶颈的同时引入了新的运维约束：

| 对比维度 | 第一代：静态上下文窗口拼接 | 第二代：向量库 CRUD 工具 | 第三代：Git 文件系统（MemFS） |
| --- | --- | --- | --- |
| **存储与检索形态** | 全量文本直接拼接进 System Prompt | 切片 Embedding + 专用 `insert/search/replace` 工具 | 本地 Git 目录（`system/*.md` + `skills/`），复用 `read/grep/bash` `[E-04][E-05]` |
| **版本化与审计能力** | 无持久状态，会话结束即销毁 | 原地覆盖写，缺乏原生 Diff 与分支回滚 | 完整 Git Commit 历史、支持分支实验与逐行 Diff 审计 `[E-05]` |
| **凭据与隔离模型** | 无本地持久目录，无同步凭据 | 服务端统一托管，客户端仅调用 API | 必须经 `isLocalhostUrl` 本地代理重写隔离 OAuth，且无头子代理禁挂 `[E-02][E-03]` |
| **失效边界与新代价** | 上下文溢出截断、信噪比急剧恶化 | 语义召回失真、工具 Schema 挤占窗口 | 并发写触发 Git 合并冲突；`403` 清理需防 TOCTOU 误删宿主目录 `[E-01][E-05]` |

> **表 1**：三代 Coding Agent 长期记忆架构在检索形态、版本审计、安全隔离与新增工程代价上的横向对比。

需要明确的是，Git 文件系统并非所有场景的最优解。对于纯单轮问答、无跨会话状态需求的无头子代理，引入 Git 同步与合并状态机不仅增加延迟，还会带来记忆污染风险，因此必须通过 `resolveHeadlessMemfsPolicy` 主动退回无状态模式 `[E-03]`。

---

## 总结与重点回溯

将长期记忆下沉为 Git 支撑的文件系统（MemFS），本质上是用操作系统与版本控制生态成熟的基础设施，替换掉脆性的专用记忆 CRUD 工具。Agent 获得了原生读写、分支实验与可审计的 Diff 历史，但运行时控制面也必须接管同步代理重写、无头子代理隔离与异常清理防误删三项底线责任。

工程落地时，绝不能把 `git clone` 与 `rm -rf` 直接暴露在沙箱或异步回调中。下表汇总了本文拆解的核心机制判据与源码锚点，供记忆子系统设计与安全评审时快速回溯：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 原生文件 + Git 工具替代向量库 CRUD | 适用于强 Bash/文件操作能力的 Coding Agent；需承担并发合并冲突消解代价 | §1 | 图 1、表 1、E-05 |
| 过程式记忆（Skills）须做长度与 ignore 过滤 | 加载 `skills/` 时须校验 `name<=64`、`desc<=1024` 并继承 `.gitignore` 等规则，防上下文膨胀 | §1.1 | 图 1、E-04 |
| 无头新建子代理强制禁止挂载持久 MemFS | `isSubagentRole && newAgentRequested` 或带无状态标签时必须隔离，防跨任务记忆污染 | §2.1 | 图 2、表 1、E-03 |
| 沙箱 Git 同步须经本地回环代理重写 | 仅当代理为 `localhost/127.0.0.1/::1` 且远端为 `api.letta.com` 时启用 `insteadOf`，凭据不出宿主机 | §2.2 | 图 2、表 1、E-02 |
| `403` 权限撤销清理须过四重 TOCTOU 防护 | 清理前校验 `process.cwd()` 逃逸、三次比对 `dev:ino:ctimeNs` 指纹、确认 `origin` 并持锁执行 `rm` | §3 | 图 3、表 1、E-01 |

---

## 参考资料

- **[E-01]** `letta-ai/letta-code` @ `8b7ff17a438ebe3559b9464dc4999dc0f0d0c78b`, `src/websocket/listener/memfs-sync.ts:L15-174`（`removeRefusedCheckout`、`syncMemfsForAgent` 与 `ensureMemfsSyncedForAgent`：并发同步去重、失败重试与 `markMemoryUnavailable` 熔断、HTTP 403 清理的四重 TOCTOU 防护）。
- **[E-02]** `letta-ai/letta-code` @ `8b7ff17a438ebe3559b9464dc4999dc0f0d0c78b`, `src/backend/api/memfs-git-proxy.ts:L4-69`（`isLocalhostUrl` 与 `getMemfsGitProxyRewriteConfig`：回环地址白名单校验与 `url.<proxy>.insteadOf` 重写）。
- **[E-03]** `letta-ai/letta-code` @ `8b7ff17a438ebe3559b9464dc4999dc0f0d0c78b`, `src/headless-memfs-policy.ts:L15-27`（`resolveHeadlessMemfsPolicy`：无头子代理 `isFreshStatelessSubagent` 与无状态会话隔离门禁）。
- **[E-04]** `badlogic/pi-mono` @ `1402973`, `packages/coding-agent/src/core/skills.ts:L10-65`（`MAX_NAME_LENGTH = 64`、`MAX_DESCRIPTION_LENGTH = 1024` 与 `.gitignore`/`.ignore`/`.fdignore` 过滤规则）。
- **[E-05]** Letta Engineering Blog (2025–2026), *Context Repositories (MemFS)*（Coding Agent 长期记忆从向量库 CRUD 工具向 Git 支撑的上下文文件系统演进动因与合并冲突权衡）。
