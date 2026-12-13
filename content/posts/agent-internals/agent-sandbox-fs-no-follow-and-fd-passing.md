---
title: "Coding Agent 沙箱文件访问与防符号链接逃逸原理解析"
description: "基于 openai/codex 真实源码，拆解 Coding Agent 在受限沙箱中进行文件读写的三大底层防线：逐段 openat 防符号链接逃逸、叶子节点 TOCTOU 与硬链接拦截，以及跨进程 SCM_RIGHTS 与句柄复制的安全边界。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "Sandbox", "Security"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 沙箱文件访问与防符号链接逃逸原理解析

**TL;DR：** 在 Coding Agent 中，单靠路径传 `O_NOFOLLOW` 或 `canonicalize()` 无法阻断中间目录符号链接逃逸与 TOCTOU 竞态。`openai/codex` 将打开拆为三道防线：逐段 `openat(..., DIRECTORY | NOFOLLOW)` 锁定父目录、叶子校验 `nlink() > 1` 与 `(st_dev, st_ino)`，以及沙箱子进程打开后经 `SCM_RIGHTS` 或句柄复制回传。

## 前言

让 Coding Agent 在本地工作区读写文件，看似只需把路径交由操作系统权限检查即可。但当沙箱目录本身对 Agent 可写时，攻击者或失控的工具调用只需在工作区内放一个指向 `/etc` 或 `~/.ssh` 的符号链接，就能把越权读写伪装成合法的相对路径操作。

更隐蔽的陷阱在于时间差与跨进程边界。即便父进程在用户态做过一次路径规范化校验，子进程仍可能在校验与真正 `open()` 之间替换目录项；而如果高权限控制面直接代开文件，哪怕只做路径解析，也可能被内核的符号链接跟随、FIFO 命名管道阻塞或继承文件描述符泄露击穿。

> **核心命题卡**
> - **核心问题**：当工作区目录可被不可信代码修改时，Coding Agent 控制面如何防止符号链接逃逸、硬链接覆写与 TOCTOU 竞态，并把实际打开动作严格限制在 OS 沙箱权限内？
> - **核心判断**：必须放弃“整条路径校验后直接打开”的单步模型，转而采用「逐段 `openat` 目录遍历 + 叶子节点不变量二次核验 + 受限子进程内打开并回传句柄」的三层纵深隔离。
> - **适用边界**：面向需要读写本地文件系统、且存在跨权限沙箱边界的 Coding Agent 运行时；纯只读内存沙箱或无本地磁盘挂载的远程容器无需引入跨进程 FD 传递。
> - **跳读索引**：逐段 `openat` 防中间符号链接 → §1；叶子节点 TOCTOU 与硬链接防线 → §2；跨进程沙箱打开与 FD 回传 → §3；工程代价与取舍矩阵 → §4；总结与索引 → §末。

---

## §1 为何单步 O_NOFOLLOW 拦不住符号链接逃逸

许多开发者对 POSIX `O_NOFOLLOW` 存在一个致命误解：以为只要给 `open(path, O_NOFOLLOW)` 传了这个标志，整条路径上的任何符号链接都会被内核拒绝。实际上，POSIX 语义规定 `O_NOFOLLOW` **仅作用于路径的最后一个组件**。

如果路径 `/ws/sub/target.txt` 中的 `target.txt` 是普通文件，而中间目录 `sub` 是指向 `/etc` 的符号链接，内核会静默跟随 `sub` 跳转到 `/etc/target.txt`，随后发现末尾组件不是符号链接并顺利放行。在用户态先调用 `canonicalize()` 同样危险，因为解析结果与后续 `open()` 之间存在天然的竞态窗口。

![图 1 · 朴素单步 O_NOFOLLOW 与 Codex 逐段 openat 遍历对比](/images/sandbox-fs-component-walk.svg)

> **图 1**：单步 `O_NOFOLLOW` 仅校验路径末尾组件，无法拦截中间目录符号链接；`no_follow/unix.rs` 通过路径规范化与逐段 `openat(..., DIRECTORY | NOFOLLOW)` 在内核态逐跳封死符号链接。

在 `openai/codex` 的 `codex-rs/exec-server/src/no_follow/unix.rs` 中，路径遍历被拆成三个不可跳过的步骤，用目录文件描述符把每一跳锚定在内核 inode 上：

1. **严格拆段规范化（`components`）**：拒绝所有相对路径，以及任何 `Component::CurDir`（`.`）、`Component::ParentDir`（`..`）或前缀组件（`Component::Prefix`），确保只处理从根目录出发的规范化段序列。
2. **锚定根目录句柄（`parent`）**：直接以 `directory_access_flags() | OFlags::DIRECTORY | OFlags::CLOEXEC` 打开 `"/"`，拿到根 `OwnedFd`。
3. **逐跳锁定目录（`open_directory`）**：对每一个中间目录段，以当前父目录句柄为基准调用 `openat`，强制携带 `OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC`。

不同 Unix 内核对“仅用于遍历的目录句柄”有不同权限要求，`directory_access_flags()` 为此做了跨平台抽象：

| 操作系统 | `directory_access_flags()` 选用标志 | 设计意图与最小权限边界 |
| --- | --- | --- |
| Linux / Android | `OFlags::PATH` | 仅获取路径定位凭证，不要求目录具备读权限即可作为 `openat` 基准 |
| Apple / macOS | `libc::O_SEARCH` | 仅申请目录搜索遍历权限，避免无谓要求目录列出权限 |
| 其他 Unix 回退 | `OFlags::RDONLY` | 在缺乏 `O_PATH` / `O_SEARCH` 的平台保留只读打开兼容性 |

> **表 1**：`directory_access_flags()` 在不同 Unix 内核上的最小权限目录打开标志选型。

通过这种逐跳推进的方式，一旦某个中间目录在遍历前或遍历中被替换成符号链接，内核的 `openat` 会立刻返回 `ELOOP` 错误并中止，在路径解析阶段阻断中间目录符号链接逃逸。

```rust
// 基于 no_follow/unix.rs 的 parent(path: &Path) 逐段遍历核心不变量
fn parent(path: &Path) -> io::Result<OwnedFd> {
    // 1. 拒绝相对路径、.、.. 与 Prefix，弹出叶子段后仅遍历中间目录
    let mut components = components(path)?;
    let _leaf = components.pop();
    // 2. 直接打开 "/" 锚定根目录，使用 O_PATH / O_SEARCH 最小遍历权限与 CLOEXEC 防子进程泄露
    let mut directory = open(
        "/",
        directory_access_flags() | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;

    for component in components {
        // 3. 每一跳都附带 DIRECTORY | NOFOLLOW，内核在单次系统调用内拒绝中间符号链接
        directory = open_directory(&directory, &component)?;
    }
    Ok(directory)
}
```

---

## §2 拿到父目录句柄后的四道叶子节点防线

即便手握干净的父目录 `OwnedFd`，直接打开叶子文件依然暗藏四类攻击面：无读端 FIFO 阻塞、已有文件被误截断、预先埋设的硬链接覆写，以及 `open` 与外部操作之间的身份替换竞态。`no_follow/unix.rs` 在叶子节点叠加了四道防线。

![图 2 · 叶子节点安全打开与四道 TOCTOU、硬链接及描述符防线](/images/sandbox-fs-toctou-guards.svg)

> **图 2**：从父目录 `OwnedFd` 到安全文件句柄之间，需要依次穿透 `open_writable` 标志组合、硬链接数校验、`(st_dev, st_ino)` 身份核验，以及继承 FD 与 macOS 根链接的特殊分支控制。

### 2.1 非阻塞防挂起与只读普通文件约束

在可写分支 `open_writable(directory, leaf)` 中，源码以 `0o666` 权限与六组标志组合打开叶子节点：`OFlags::WRONLY | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NOCTTY | OFlags::NONBLOCK`。

其中两个细节直接对应真实系统陷阱：加入 `OFlags::NONBLOCK` 可防止攻击者在目标路径放置命名管道（FIFO），导致控制面在无读端时永久挂起；刻意不带 `OFlags::TRUNC`，则避免了校验尚未通过就清空已有文件。

只读分支 `open_file_sync(path)` 则通过 `open_entry_sync`（`RDONLY | NOFOLLOW | NONBLOCK | CLOEXEC`）打开后，额外检查文件类型并拒绝非普通文件（`"path is not a regular file"`）。

### 2.2 硬链接劫持与节点身份二次核验

符号链接靠 `O_NOFOLLOW` 拦截，但硬链接共享同一个 inode，内核无法靠 `O_NOFOLLOW` 区分。如果攻击者在沙箱可写目录内提前创建了一条指向宿主受保护文件的硬链接，后续写入就会间接覆写宿主文件。

为此，`reject_multiple_links(file)` 直接读取已打开句柄的元数据，只要 `file.metadata()?.nlink() > 1` 就立即报错（`"output has multiple hard links"`）。

紧接着，`verify_output_path(file, path)` 再通过 `statat(dir, leaf, AtFlags::SYMLINK_NOFOLLOW)` 与 `fstat(file)` 严格比对 `(st_dev, st_ino)` 二元组；一旦不一致，说明目录项已被并发替换（`"output path was replaced"`）。

```rust
// 基于 no_follow/unix.rs 的叶子打开、硬链接拦截与 (st_dev, st_ino) 核验顺序
// 1. NONBLOCK 防止在无读端 FIFO 上永久阻塞；不带 O_TRUNC 避免校验前误截断
let file = open_writable(&directory, &leaf)?;
// 2. 阻断通过预先创建硬链接间接篡改沙箱外受保护文件
reject_multiple_links(&file)?;
// 3. 比对 statat(..., SYMLINK_NOFOLLOW) 与 fstat(file) 的 (st_dev, st_ino)，拦截竞态替换
verify_output_path(&file, path)?;
```

### 2.3 继承描述符与 macOS 根链接的受控边界

在标准输出重定向或管道场景下，路径可能是 `/dev/stdout`、`/dev/stderr`、`/dev/fd/<n>` 或 `/proc/self/fd/<n>`。`inherited_output(path)` 会先用 `fcntl(fd, F_GETFD)` 检查，若已设 `FD_CLOEXEC` 则拒绝继承，再用 `F_DUPFD_CLOEXEC` 复制句柄并校验 `WRONLY | RDWR`。

而在 macOS 上，`/tmp`、`/var` 和 `/etc` 本身就是指向 `/private/tmp`、`/private/var` 与 `/private/etc` 的系统级软链。若直接交给 `open_directory` 逐跳拦截，所有临时文件都会报错。`output_path(path)` 因此只做首段白名单替换——仅展开根级的 `tmp`、`var`、`etc` 到 `private/...`，绝不调用会跟随攻击者尾段的整条路径 `canonicalize()`。

---

## §3 为什么必须在沙箱子进程内打开并回传句柄

即便在代码层面做足了 `no_follow` 防护，如果打开动作本身发生在高权限的父进程里，父进程依然要承担路径解析和内核安全策略豁免的风险——例如父进程通常拥有比 Agent 沙箱更宽泛的文件系统访问权。

为了把打开权限严格收敛到操作系统沙箱策略之内，`codex-rs/exec-server/src/sandboxed_file_open.rs` 将文件打开动作下放给一个受限沙箱子进程执行。父进程通过 `open(command, path, mode)` 发送 `FsHelperRequest::Open(FsHelperOpenParams { path, mode })`，等待子进程在沙箱内部完成 `no_follow` 校验与打开，再由内核跨进程把文件句柄移交给父进程。

![图 3 · 跨进程沙箱文件打开与 OS 文件描述符回传时序](/images/sandbox-fs-fd-passing.svg)

> **图 3**：父进程不直接触碰目标路径，而是通过 `UnixStream::pair()` 或管道拉起受限 Helper 在沙箱内完成 `no_follow` 打开，再借助内核 `SCM_RIGHTS` 或 `duplicate_file_handle` 取回已校验句柄。

在 Unix 与 Windows 上，这套跨进程句柄移交采用了完全对称但依赖不同内核原语的实现：

- **Unix 平台（`SCM_RIGHTS` 辅助消息）**：父进程先创建 `UnixStream::pair()`，把其中一端作为 `ChildStdin::File(sender)` 传给 `spawn_command` 拉起的沙箱子进程；写入 JSON 打开请求后，父进程调用 `wait_for_helper_output(child)` 解析 `FsHelperOpenResponse`，并从 `receiver` 端通过 `receive_file_descriptor(&receiver)`（底层使用 `SendAncillaryMessage::ScmRights`）提取内核传递过来的 `OwnedFd`，最终包装为 `tokio::fs::File`。
- **Windows 平台（跨进程句柄复制）**：由于 Windows 没有 `SCM_RIGHTS`，父进程以 `ChildStdin::Piped` 启动子进程，从 `FsHelperOpenResponse` 中读取 `{ process_id, file_handle }`，先调用 `duplicate_file_handle(response.process_id, response.file_handle)` 把句柄复制到父进程句柄表，再执行 `reap_helper_after_response` 回收子进程。

这里有一个极易忽略的生命周期顺序：在 Windows 上必须先完成 `duplicate_file_handle` 再回收子进程；如果子进程提前退出且父进程尚未复制句柄，内核里的目标句柄会在子进程句柄表销毁时一并失效。

```rust
// 基于 sandboxed_file_open.rs 的 Unix 端 open_platform 跨进程取回流程
async fn open_platform(
    command: SandboxExecRequest,
    _request: FsHelperRequest,
) -> Result<tokio::fs::File, JSONRPCErrorError> {
    // 1. 建立匿名 Unix socket pair，用于传递 JSON 控制响应与内核 SCM_RIGHTS 辅助消息
    let (receiver, sender) = UnixStream::pair()?;
    let child = spawn_command(command, ChildStdin::File(sender)).await?;
    // 2. 等待沙箱子进程在受限权限内完成 no_follow 校验并返回 FsHelperOpenResponse
    let _response: FsHelperOpenResponse = wait_for_helper_output(child).await?;
    // 3. 从内核辅助消息中提取已打开的 OwnedFd，父进程全程未直接解析不可信路径
    let owned_fd: OwnedFd = receive_file_descriptor(&receiver)?;
    Ok(tokio::fs::File::from_std(owned_fd.into()))
}
```

---

## §4 三道防线以 O(d) 系统调用与硬链接兼容换取确定性隔离

纵深隔离需要以明确的运行时开销与兼容性约束为代价。`no_follow` 与 `sandboxed_file_open` 通过三组系统取舍，换取了路径遍历与跨权限边界上的确定性。

| 设计决策 | 核心收益（防线目标） | 明确代价与失效边界 | 适用前提 |
| --- | --- | --- | --- |
| 逐段 `openat(..., DIRECTORY \| NOFOLLOW)` | 在遍历阶段阻断中间目录符号链接逃逸，锚定内核 inode | 系统调用次数从 1 次升至与路径深度成正比的 $O(d)$ 次 | 工作区目录对不可信进程可写 |
| `nlink() > 1` 强制拒绝多硬链接 | 阻断预先创建硬链接借写入覆写宿主受保护文件 | 会误伤依赖硬链接去重的构建缓存（如内容寻址包缓存或构建产物硬链接） | 安全隔离优先级高于硬链接缓存复用 |
| 拉起沙箱 Helper + `SCM_RIGHTS` / 句柄复制 | 将路径打开权限严格收敛在 OS 沙箱子进程策略内 | 每次打开引入进程拉起与 IPC 往返延迟，不适合高频小文件批量扫描 | 控制面与沙箱存在权限落差 |

> **表 2**：Codex 文件沙箱机制的三组核心工程取舍与失效边界对照。

在工程落地时，这组权衡也划清了适用边界：如果 Agent 运行在完全独立的虚拟机或单租户容器内部，且控制面与执行面没有权限落差，那么每打开一个文件都拉起 Helper 进程会带来不必要的启动延迟；相反，一旦控制面运行在宿主机高权限上下文、而 Agent 在受限 OS 沙箱中操作本地仓库，这三道防线就缺一不可。

---

## 总结与重点回溯

**核心设计法则：在不可信工作区内安全打开文件，本质上是把“用户态字符串路径”转化为“内核态逐跳锚定的文件描述符”，并把打开权限物理锁定在低权限沙箱子进程之内。**

无论上层 Agent 框架如何封装工具接口，只要涉及本地沙箱文件访问，都可以用下面五条工程判据直接检验其防护成色：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 逐段 `openat` 替代单步 `O_NOFOLLOW` | 必须先拒绝相对路径与 `.`/`..`；单步 `O_NOFOLLOW` 仅查末段 | §1 | 图 1、表 1、`components` / `parent` / `open_directory` |
| 按平台选择最小目录遍历标志 | Linux 用 `O_PATH`、macOS 用 `O_SEARCH`，避免无谓申请读权限 | §1 | 表 1、`directory_access_flags` |
| 叶子打开防 FIFO 挂起与误截断 | 需带 `NONBLOCK \| NOCTTY` 且不带 `O_TRUNC`；只读拒绝非普通文件 | §2.1 | 图 2、`open_writable` / `open_file_sync` |
| 硬链接数与 `(st_dev, st_ino)` 双重核验 | 拒绝 `nlink() > 1` 会误伤硬链接构建缓存；需权衡缓存策略 | §2.2、§4 | 图 2、表 2、`reject_multiple_links` / `verify_output_path` |
| 跨进程沙箱打开与内核句柄移交 | Unix 走 `SCM_RIGHTS`，Windows 先 `duplicate_file_handle` 再回收子进程 | §3、§4 | 图 3、表 2、`sandboxed_file_open::open` |

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/exec-server/src/no_follow/unix.rs`（`components`、`directory_access_flags`、`parent`、`open_directory`、`open_writable`、`open_file_sync`、`reject_multiple_links`、`verify_output_path`、`inherited_output`、`output_path`）。
- **[E-02]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/exec-server/src/sandboxed_file_open.rs`（`open`、`open_platform`、`UnixStream::pair`、`SendAncillaryMessage::ScmRights`、`receive_file_descriptor`、`duplicate_file_handle`、`reap_helper_after_response`）。
- **[E-03]** POSIX.1-2017 `open` / `openat` 规范（`O_NOFOLLOW` 仅约束路径末尾组件及 `ELOOP` 语义）与 Linux `unix(7)` 手册页（`SCM_RIGHTS` 跨进程文件描述符传递机制）。
