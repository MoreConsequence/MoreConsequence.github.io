---
title: "Coding Agent 本地沙箱与出站网络代理原理解析"
description: "本地 Coding Agent 的真正威胁不在误删代码，而在间接提示词注入窃取敏感文件并经开放网络外泄，或篡改 .git/hooks 与 .codex 完成持久化越狱。本文基于 openai/codex 与 stablyai/orca 源码，拆解只读挂载叠层、线程级 seccomp 断网、socketpair 出站代理桥与宿主机凭据护栏四重机制。"
publishedAt: "2026-12-06"
tags: ["Coding Agent", "沙箱隔离", "Bubblewrap", "Seccomp", "网络代理"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Coding Agent 本地沙箱与出站网络代理原理解析

**TL;DR：** 本地 Coding Agent 沙箱真正要防的不是误删代码，而是**间接提示词注入把 `.env`/`~/.ssh` 经公网外泄，或改写 `.git/hooks`/`.codex` 持久化越狱**。对照 `openai/codex` 与 `stablyai/orca` 源码，OS 级本地沙箱由三层防线咬合：L1 Bubblewrap 挂载叠层、L2 线程级 seccomp 断网与宿主机 `socketpair` 出站代理桥，以及 L3 宿主机凭据弹窗护栏。

## 前言

把 Coding Agent 放进本地仓库跑单测，开发者最先担心的往往是 `rm -rf` 误删源码。但在 Git 版本控制下，误删代码几乎总能一键恢复，真正的致命风险来自两条静默链路。

第一条链路是**秘密外泄**：恶意依赖说明或 Issue 正文里的间接提示词注入，只需诱导 Agent 读取 `~/.ssh` 或 `.env` 并发起一次 `curl` POST 请求，密钥就会永久离开本机。第二条链路是**配置自修改越狱**：只要工作区可写，被劫持的 Agent 就能篡改 `.git/hooks`、`.agents` 或 `.codex`，诱使后续宿主机操作执行恶意脚本。

> **核心命题卡**
> - **核心问题**：本地 Coding Agent 既要读取系统动态库、修改工作区代码并访问受控依赖源，又必须彻底阻断本地机密外泄与配置目录自修改越狱，OS 级沙箱该如何划分边界？
> - **核心判断**：单靠“限制写盘”或“只靠文件沙箱”均会失效。生产级本地沙箱必须咬合三层防线：L1 文件系统挂载叠层（默认只读 + 写根重保护 `.git`/`.codex`）、L2 线程级 seccomp 断网与宿主机 `socketpair` 出站代理桥，以及 L3 宿主机凭据弹窗护栏。
> - **适用边界**：面向 Linux/macOS 本地命令执行型 Coding Agent；纯云端容器任务无需处理宿主机交互凭据与 WSLg 双路径别名，本文亦不覆盖独立外挂 MCP Server 的容器化编排。
> - **跳读索引**：三层防线全景 → §1；`bwrap.rs` 挂载叠层 → §1.1；线程 seccomp 与出站代理桥 → §2；宿主机凭据护栏与盲区 → §3；对比矩阵与回溯 → §4。

---

## §1 文件系统沙箱：为什么父目录可写，`.git` 与 `.codex` 仍必须锁死只读？

OS 级文件系统沙箱的起点，是先看清「只限写不限读」的现实妥协（`E-05`）。哪怕一个最简单的 `pytest` 或 `cargo check`，启动时也必须读取系统动态链接库、解释器与编译器。如果一刀切禁止读取根目录，沙箱内的命令连进程入口都进不去。

![图 1 · Coding Agent 本地沙箱纵深防御三层架构](/images/agent-os-sandbox-and-egress-proxy-fig-1.svg)

> **图 1**：OS 级本地沙箱把不可信命令关进 Mount/Net Namespace，只保留一条跨 `exec` 的 `socketpair` 交给宿主机 `HostProxyBridge` 代理出站。

因此，`openai/codex` 在 `bwrap.rs`（`E-03`）中确立了与 macOS Seatbelt 对齐的语义：**默认全盘只读，按需叠加可写根，再把敏感元数据子目录重新覆写为只读**。哪怕是受限读策略（从 `--tmpfs /` 起步），也必须显式放行 `LINUX_PLATFORM_DEFAULT_READ_ROOTS`：

```rust
// codex-rs/linux-sandbox/src/bwrap.rs:L48-61 (trimmed)
// 1. 仅放行系统二进制、动态库与 Nix store，避免静默扩大到用户宿主目录
pub(super) const LINUX_PLATFORM_DEFAULT_READ_ROOTS: &[&str] = &[
    "/bin", "/sbin", "/usr", "/etc", "/lib", "/lib64", "/nix/store", "/run/current-system/sw",
];
// 2. WSL2 下的两条逃逸侧门：Windows 互操作 socket 与重复发行版根路径
pub(crate) const WSL_INTEROP_DIR: &str = "/run/WSL";
pub(crate) const WSLG_DISTRO_ROOT: &str = "/mnt/wslg/distro";
```

### 1.1 挂载叠层顺序与「后挂载胜出」不变量

放开工作区写权限（`--bind <workspace>`）后，为什么里面的 `.git`、`.agents` 和 `.codex` 依然能锁死只读？答案在于 Linux Mount Namespace 严格遵循**后挂载覆盖先挂载**的原则（`bwrap.rs:L390-404`）。

![图 2 · bwrap.rs 挂载叠层顺序：为何父目录可写时 .git 与 .codex 仍能锁死只读](/images/agent-os-sandbox-and-egress-proxy-fig-2.svg)

> **图 2**：挂载顺序一旦颠倒或跨越可写符号链接，`--ro-bind` 保护就会被父目录写权限或运行期 symlink 调包直接击穿。

`create_filesystem_args` 严格按四步构造挂载参数：

1. **只读底座**：用 `--ro-bind / /` 或 `--tmpfs /` 加系统默认读根建立只读基线，并挂载极简 `--dev /dev`（仅含 `null`、`urandom`、`tty` 等节点）。
2. **别名与祖先遮罩**：在绑定可写根之前，先遮罩不可读的祖先目录，并在 WSL2 环境中隐藏 `WSLG_DISTRO_ROOT`（`/mnt/wslg/distro`）与 `WSL_INTEROP_DIR`（`/run/WSL`），防止子进程绕道双路径别名读到被屏蔽的宿主文件。（WSL2 下 `/mnt/wslg/distro` 本质是发行版根系统的同源 bind-mount 镜像，只遮罩主路径会留下直读同一宿主文件的侧门。）
3. **开放可写工作区**：按路径深度由浅入深执行 `--bind <root> <root>`，让编译器与测试脚本可以修改源码。
4. **二次覆盖敏感子径**：在可写根之上紧接着追加 `--ro-bind <subpath> <subpath>`，把 `.git`、`.agents` 与 `.codex` 重新锁回只读。

这里藏着一个极易被忽略的攻击面：**可写父目录里的符号链接**。如果 `.codex` 的某一段父路径是可写工作区内的 symlink，启动瞬间绑定的只是当时的目标；沙箱进程运行起来后，完全可以把 symlink 换成指向其他目录。为此，`bwrap.rs:L685-699` 在构造参数前调用 `first_writable_symlink_component_in_path`，一旦发现保护子径穿过可写符号链接，直接返回 `CodexErr::Fatal` 拒绝启动。

---

## §2 线程级 Seccomp 与出站代理桥：如何把断网沙箱的流量归因并安全放行？

文件沙箱只能守住写边界，却挡不住「读完业务密钥后经公网外泄」（`E-05`）。只要沙箱内仍允许直接创建外网 Socket，被注入的 Agent 就能把工作区里的配置或环境变量打包发走。

`openai/codex` 的解法是双管齐下：在 `seccomp.rs`（`E-01`）与 `bwrap.rs` 中彻底切断直连网络与 VM Socket，再通过 `proxy_routing.rs`（`E-02`）把合法出站流量收拢到宿主机代理桥。

![图 3 · 线程级 Seccomp 与 HostProxyBridge 出站代理交接时序](/images/agent-os-sandbox-and-egress-proxy-fig-3.svg)

> **图 3**：`seccomp` 仅作用于子进程孵化线程不污染主 CLI；`PROXY_ATTRIBUTION_TOKEN_ENV_KEY` 被剥离出子进程环境，由宿主机桥接线程在转发前注入。

### 2.1 为什么 Seccomp 只挂在当前线程，且显式拒绝回退 Landlock？

在 Rust 多线程 CLI 进程中，如果直接对整个进程安装 seccomp 过滤器，外层负责调度和上报的 CLI 主线程也会立刻失去网络能力。因此 `seccomp.rs` 把所有限制收口在 `apply_sandbox_policies_to_current_thread` 中，确保只有即将 `exec` 的子进程继承该策略：

```rust
// codex-rs/linux-sandbox/src/seccomp.rs:L45-87 (trimmed)
pub(crate) fn apply_sandbox_policies_to_current_thread(
    file_system_sandbox_policy: &FileSystemSandboxPolicy,
    network_sandbox_policy: NetworkSandboxPolicy,
    cwd: &Path,
    apply_landlock_fs: bool,
    managed_network: Option<&ManagedNetworkSandboxContext>,
    proxy_routing: Option<ProxyRouting>,
) -> Result<()> {
    // 1. 即使允许普通网络，只要磁盘受限就必须封死 VM Socket（防 WSL2 经互操作别名提权）
    let network_seccomp_mode = network_seccomp_mode(
        network_sandbox_policy, managed_network.is_some(), proxy_routing,
    ).or_else(|| {
        (!file_system_sandbox_policy.has_full_disk_write_access())
            .then_some(NetworkSeccompMode::VmSocketRestricted)
    });
    // 2. 仅在需要 seccomp 或旧版 Landlock 时启用 PR_SET_NO_NEW_PRIVS，避免误伤 setuid 版 bwrap
    if network_seccomp_mode.is_some()
        || (apply_landlock_fs && !file_system_sandbox_policy.has_full_disk_write_access())
    {
        set_no_new_privs()?;
    }
    if let Some(mode) = network_seccomp_mode {
        install_network_seccomp_filter_on_current_thread(mode, managed_network)?;
    }
    // 3. 遇到受限只读策略时，显式拒绝回退到旧版 Landlock 文件后端
    if apply_landlock_fs && !file_system_sandbox_policy.has_full_disk_write_access() {
        if !file_system_sandbox_policy.has_full_disk_read_access() {
            return Err(CodexErr::UnsupportedOperation(
                "Restricted read-only access is not supported by the legacy Linux Landlock filesystem backend."
                    .to_string(),
            ));
        }
```

这段逻辑同时揭示了两个关键工程权衡：

- **`PR_SET_NO_NEW_PRIVS` 的按需开启**：seccomp 要求内核先置位 `no_new_privs`，但部分发行版的 `bwrap` 二进制依赖 `setuid` 创建命名空间；因此仅当启用网络过滤或显式走旧版 Landlock 时才开启该标志，防止把正常沙箱拉起链路一并锁死。
- **宁可报错也不静默降级**：旧版 Landlock 后端只支持全盘可读（`has_full_disk_read_access()`），无法执行“默认不可读/受限只读”语义。一旦策略要求受限读，`seccomp.rs` 直接返回 `UnsupportedOperation`，绝不静默降级为宽松策略。

### 2.2 `HostProxyBridge`：只让 `sandbox_control` 跨过 `exec`

在 `ProxyOnly` 模式下，`bwrap` 会执行网络命名空间隔离（`unshare(CLONE_NEWNET)`）。沙箱内的包管理器或模型客户端如何访问受控代理？`proxy_routing.rs`（`E-02`）用一对 Unix `socketpair` 搭起跨命名空间桥梁：

```rust
// codex-rs/linux-sandbox/src/proxy_routing.rs:L62-69, L136-142, L453-460 (trimmed)
/// 每个上游端点对应一对 bootstrap socketpair，只有沙箱端 fd 跨 exec 进入子进程
pub(crate) struct HostProxyBridge {
    endpoint: SocketAddr,
    routing: ProxyRouting,
    host_control: UnixStream,
    sandbox_control: File,
    attribution_token: Option<String>,
}
// ...
// 1. 外层监管器禁止 core dump，并在 spawn 前剥离归因 Token 环境变量
codex_process_hardening::disable_process_dumping()?;
let (attribution_token, plan) = extract_attribution_token_and_plan(std::env::vars().collect());
unsafe { std::env::remove_var(PROXY_ATTRIBUTION_TOKEN_ENV_KEY); }
// ...
// 2. 宿主机 codex-proxy 线程建连后先写入归因帧，失败则拒绝转发任何应用字节
if let Some(attribution_token) = attribution_token
    && write_attribution_frame(&mut tcp_stream, &attribution_token).is_err()
{
    return;
}
let _ = proxy_bidirectional(tcp_stream, client_stream);
```

跨过 `exec` 后，沙箱子进程侧接管 `sandbox_control` fd，在隔离 netns 的回环网卡 `lo` 上绑定本地代理端口并注入 `HTTP_PROXY` 环境变量，使包管理器与客户端流量经 `socketpair` 流向宿主机 `codex-proxy`。由于 `PROXY_ATTRIBUTION_TOKEN_ENV_KEY` 已被剥离，沙箱内代码既拿不到归因密钥，也无法伪造会话身份绕过上游白名单。

该桥接架构的失效边界同样明确：每个上游端点需维护独立的 `socketpair` 与转发线程；在 `unshare(CLONE_NEWNET)` 断网状态下，忽略 `HTTP_PROXY` 环境变量的静态编译 Go/Rust 二进制会因直连不可达而直接失败。

---

## §3 宿主机凭据护栏与沙箱盲区：为什么守护进程还必须二次锁死交互弹窗？

OS 沙箱管住了文件系统与出站网络，但本地控制面在宿主机拉起 PTY 会话时，还会撞上一类极隐蔽的侧信道风险：**交互式凭据弹窗阻塞与越权放行**。

当 Agent 在终端里执行 `git fetch` 或 `ssh` 访问私有仓库时，如果底层触发了 `GIT_ASKPASS` 或 `SSH_ASKPASS` 图形弹窗，系统不仅会把后台无人值守任务无限挂起，还可能诱导不知情的开发者误点“允许”。`stablyai/orca` 在 `terminal-git-credential-guard.ts`（`E-04`）中专门构建了宿主机凭据护栏：

```ts
// src/shared/shell/launch/terminal-git-credential-guard.ts:L8-53 (trimmed)
export function applyTerminalGitCredentialPromptGuard(
  env: Record<string, string>,
  opts: { launchCommand?: string | null; isUnattended?: boolean; platform?: NodeJS.Platform; deferGitConfigGuardToHost?: boolean }
): boolean {
  const explicitlyGuarded = env[TERMINAL_GIT_CREDENTIAL_GUARD_POLICY_ENV] === 'guard'
  delete env[TERMINAL_GIT_CREDENTIAL_GUARD_POLICY_ENV]
  // 1. 仅对识别出的 Agent 启动命令或无人值守任务生效，不影响开发者手工终端
  const shouldGuard =
    opts.isUnattended === true ||
    Boolean(recognizeAgentLaunchCommand(opts.launchCommand, { includeHeadlessOneShot: true }))
  if (!explicitlyGuarded && !shouldGuard) return false

  const guarded = gitCredentialPromptGuardEnv(env, opts.platform ?? process.platform)
  if (!opts.deferGitConfigGuardToHost) {
    Object.assign(env, guarded)
    return true
  }
  // 2. 托管给独立 Daemon 时，传递策略标记由宿主机在环境变量合并后二次强制加锁
  env[TERMINAL_GIT_CREDENTIAL_GUARD_POLICY_ENV] = 'guard'
  for (const [key, value] of Object.entries(guarded)) {
    if (typeof value !== 'string' || key === 'WSLENV') continue
    if ((key === 'GIT_ASKPASS' || key === 'SSH_ASKPASS') && !Object.hasOwn(env, key)) continue
    env[key] = value
  }
  return true
}
```

这里最值得关注的设计是 `deferGitConfigGuardToHost`：独立守护进程（Daemon）在真正 `spawn` 子进程前，往往会重新合并用户登录 Shell 的权威环境变量。如果只在前端请求阶段改一次环境变量，合并过程随时可能把用户本机的 `GIT_ASKPASS` 还原回来；因此必须下发策略标记，让宿主机 Daemon 在最终合并完成后**二次强行锁死**。

同时，这里必须诚实交代本地命令沙箱的**物理边界与盲区（Scope Gap）**：

- **外挂 MCP Server 未必在同沙箱内**：`bwrap` 与 `seccomp` 隔离的是 Agent 执行的 Shell 工具子进程；如果桌面客户端或 IDE 在宿主机直接拉起第三方 MCP Server（如本地数据库或浏览器插件），这些进程并不自动继承上述 Mount/Net Namespace。
- **宿主机 Git Hook 侧信道**：虽然沙箱内把 `.git` 锁成了只读，但若仓库原本就带有恶意的 `.git/hooks/pre-commit`，当开发者后续在**宿主机**未受限终端执行 `git commit` 时，Hook 仍会在宿主机完整权限下运行。

---

## §4 三层防线对比矩阵与重点回溯

把三层防线收拢在同一张决策矩阵里，可以清晰看到每一层拦截的威胁模型与不可省略的原因：

| 防线层级 | 典型实现锚点 | 拦截的核心威胁 | 为何无法被其他层替代 | 已知盲区与失效前提 |
| --- | --- | --- | --- | --- |
| **L1 · 文件系统挂载叠层** | `codex` `bwrap.rs`（`E-03`） | 越权改写系统文件、篡改 `.git`/`.codex` 自修改越狱、WSLg 别名绕过 | Seccomp 管不住已放行目录内的路径覆盖与符号链接调包 | 依赖内核 Mount Namespace；未覆盖宿主机直连拉起的 MCP Server |
| **L2 · 线程 Seccomp 与代理桥** | `codex` `seccomp.rs` + `proxy_routing.rs`（`E-01`/`E-02`） | 提示词注入后直连公网外泄密钥、WSL2 VM Socket 提权、伪造归因身份 | 文件沙箱“能读系统与代码”即意味着必须断网才防得住数据外泄 | 依赖 `PR_SET_NO_NEW_PRIVS`（与依赖 `setuid` 的旧式包装冲突） |
| **L3 · 宿主机凭据弹窗护栏** | `orca` `terminal-git-credential-guard.ts`（`E-04`） | 后台无人值守任务触发 `GIT_ASKPASS`/`SSH_ASKPASS` 阻塞或诱导授权 | 命令级沙箱不负责 PTY 启动前的环境变量权威合并与弹窗策略 | 只防交互弹窗阻塞，不替代仓库级别的凭据最小权限划分 |

> **表 1**：文件系统隔离、线程级网络隔离与宿主机凭据护栏分别守住持久化越狱、秘密外泄与交互侧信道三条边界。

---

## 总结与重点回溯

**本地 Coding Agent 沙箱的本质，不是用一道“全盘禁写”的粗暴高墙把模型关死，而是在「必须读系统库与改工作区」的现实约束下，用挂载叠层锁死配置元数据、用线程级 seccomp 切断直连外网、用宿主机 `socketpair` 代理接管出站归因，并用 Daemon 侧环境变量二次加锁封死凭据弹窗。**

排查或设计本地 Agent 运行时隔离方案时，可用下表快速反查各层核心判据与源码锚点：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 默认只读 + 放行 `LINUX_PLATFORM_DEFAULT_READ_ROOTS` | 解决动态库与解释器启动依赖；禁止静默扩大到用户主目录 | §1 | 图 1、`E-03`、`E-05` |
| 先 `--bind` 写根，再 `--ro-bind` 重锁 `.git`/`.codex` | 依赖后挂载胜出原则；发现穿过可写 symlink 必须 `Fatal` 拒绝 | §1.1 | 图 2、`E-03` |
| 隐藏 `/mnt/wslg/distro` 与 `/run/WSL` 并封禁 VM Socket | WSL2 环境下防双路径别名与互操作 Socket 绕过 Mount 隔离 | §1、§2.1 | 图 1、图 2、`E-01`、`E-03` |
| 仅当前线程挂 `PR_SET_NO_NEW_PRIVS` + seccomp | 避免污染 CLI 主线程；遇到受限只读禁止回退旧版 Landlock | §2.1 | 图 3、`E-01`、`E-05` |
| `HostProxyBridge` 仅传 `sandbox_control` 并注入归因帧 | 子进程环境剥离归因 Token，确保断网沙箱无法直连或伪造身份 | §2.2 | 图 3、`E-02` |
| Daemon 合并环境后由 `deferGitConfigGuardToHost` 二次锁死 | 防止用户登录 Shell 环境变量还原 `GIT_ASKPASS`；不覆盖外部 MCP | §3 | 图 1、表 1、`E-04` |

---

## 参考文献

- **[E-01]** `openai/codex` @ `42248f5`, `codex-rs/linux-sandbox/src/seccomp.rs:L1-98`（`apply_sandbox_policies_to_current_thread`、`PR_SET_NO_NEW_PRIVS`、`NetworkSeccompMode::VmSocketRestricted` 与显式拒绝回退旧版 Landlock）。
- **[E-02]** `openai/codex` @ `42248f5`, `codex-rs/linux-sandbox/src/proxy_routing.rs:L35-75, L133-191, L447-463`（`HostProxyBridge`、`ProxyRouteSpec`、剥离 `PROXY_ATTRIBUTION_TOKEN_ENV_KEY` 与 `write_attribution_frame` 归因转发）。
- **[E-03]** `openai/codex` @ `42248f5`, `codex-rs/linux-sandbox/src/bwrap.rs:L1-62, L388-420, L647-710`（`LINUX_PLATFORM_DEFAULT_READ_ROOTS`、`WSLG_DISTRO_ROOT` 遮罩、`create_filesystem_args` 挂载顺序与 `first_writable_symlink_component_in_path` 校验）。
- **[E-04]** `stablyai/orca` @ `17768dba50d133d8c3ffd14c50f28d0d9abda5c8`, `src/shared/shell/launch/terminal-git-credential-guard.ts:L4-53`（`applyTerminalGitCredentialPromptGuard` 与 `deferGitConfigGuardToHost` 二次环境变量加锁）。
- **[E-05]** Linux `landlock(7)`、`seccomp(2)` 与 Bubblewrap 官方文档（"只限写不限读"的动态库读取约束与"文件沙箱无出站代理即形同虚设"的双层防线法则）。
