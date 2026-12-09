---
title: "Linux 伪终端多路复用与交互式 CLI 原理解析"
description: "生产级 Coding Agent 架构与自主执行引擎第 3 篇：深度拆解 Aider、Cline 与 OpenHands 终端执行内核。从 child_process.exec 管道全缓冲阻塞、交互式 Prompt 挂起与孤儿进程泄露反例，到 Linux PTY 主从架构（Master/Slave）、ANSI 逃逸序列虚拟状态机、环形日志缓冲区与跨进程组原子熔断。"
publishedAt: "2026-10-08"
updatedAt: "2026-12-07"
tags: ["Coding Agent", "Linux PTY", "TTY", "Bash", "Process Group", "大模型与智能体系统", "系统设计"]
series: "生产级 Coding Agent 架构与自主执行引擎"
category: "大模型与智能体系统"
draft: false
featured: true
---

**TL;DR：** 在自主 Coding Agent 的生产级演进中，让模型像真实工程师一样执行命令、捕获输出并与 Bash 交互，是连接“只会聊天”与“能跑测试、能起服务”的关键桥梁。

直接调用 `child_process.exec()` 或 `subprocess.run()` 看似轻巧，却会撞上三件事：glibc 管道全缓冲导致输出迟迟不刷出、交互式提问让进程永久挂起、`kill(pid)` 只杀包装壳而留下占用端口的孤儿进程。

本文从 POSIX 终端语义出发，拆解现代 Coding Agent 的终端运行时：用 PTY 主从设备对恢复 `isatty` 与行缓冲，用 VT100/ANSI 状态机清洗光标覆写，用环形缓冲防御日志洪泛，并用 `kill(-pgid)` 原子收割整棵进程树。

## 前言

终端不是一根单向管道。它有缓冲模式、有控制终端、有会话与进程组，还有一套用转义序列描述二维屏幕的协议。

`exec()` 把这些语义全部抹平成一个字符串，于是模型既看不到实时进度，也无法回答交互提问，更无法在超时后确认后台进程真的死干净。

> **核心命题卡**
> - **核心问题**：如何让 Coding Agent 在真实终端语义下执行命令：既拿到实时、可读的输出，又能响应交互，并在超时后彻底清理整棵进程树？
> - **核心判断**：执行内核的关键不是“调用哪个 spawn API”，而是恢复三件事：TTY 缓冲语义、全双工输入通道与进程组所有权。缺一件，Agent 就会在长任务或交互式 CLI 上失效。
> - **适用边界**：面向本地或远程开发机上的命令行执行；纯批处理、无交互、短生命周期的脚本可以直接用管道，不必引入 PTY 复杂度。
> - **跳读索引**：管道失败 → §1；PTY 架构 → §2；ANSI 清洗 → §3；进程组熔断 → §4；环形缓冲与自愈 → §5；统一生命周期 → §6；安全围栏 → §7；总结反查 → 文末。

---

## §1 管道批处理为何在生产终端里必然卡死

初学者在开发 Agent 时，通常会写出如下代码来执行终端命令：

```typescript
// 不变量：exec 只在子进程退出后一次性返回，实时流与 stdin 通道在 API 层即缺失
const { stdout, stderr } = await execAsync("npm test");
```

但在真实软件研发中，这种朴素的管道调用模式会迅速引发三大毁灭性事故：

```mermaid
flowchart LR
    %% 不变量：两条陷阱都源于 stdout/stdin 不是 TTY；PTY 的作用就是同时恢复这两端语义
    subgraph TrapA["陷阱 1: glibc 管道全缓冲阻塞 (4KB Block Buffering)"]
        A1["编译脚本逐行输出 (如 make / webpack)"] --> A2["stdout 不是 TTY (isatty = 0)"]
        A2 --> A3["glibc 积攒至 4096 字节才刷盘"]
        A3 --> A4["Agent 陷入假死等待, 无法感知中间进度"]
    end

    subgraph TrapB["陷阱 2: 交互式提示词挂起 (Interactive Prompt Hang)"]
        B1["命令遭遇输入提示 (如 overwrite file? y/n)"] --> B2["子进程等待 stdin 输入"]
        B2 --> B3["Agent 未提供终端交互通道"]
        B3 --> B4["整个 Agent 执行线程永久挂死直至全局超时"]
    end
```

> **图 1**：管道模式下的两类假死：输出被 4KB 缓冲截留，交互提问则让子进程永远等不到输入。

### 1.1 isatty 反转缓冲语义

在 Linux 的标准 C 库（glibc / musl）实现中，I/O 流的缓冲行为直接取决于底层文件描述符的物理属性：
- **当目标是终端设备（TTY）时**：标准输出（`stdout`）默认采用**行缓冲（Line Buffered）**，即每遇到一个换行符 `\n`，就立即通过系统调用刷入终端；
- **当目标是普通管道（Pipe）或文件时**：为了降低系统调用上下文切换开销，glibc 会自动将缓冲模式切换为**全缓冲（Fully Buffered, 默认 4096 字节）**！

这导致许多编译、测试或爬虫命令在管道模式下，明明已经在控制台打印了多行日志，但因总长度未达到 4KB，操作系统将其死死截留在子进程内存中。大模型迟迟看不到输出，误以为进程卡死而强制打断。

### 1.2 交互式提示把 exec 变成死锁

现实中的命令行工具极其普遍地包含“交互式确认”：
- `npm init` 询问包名与版本；
- `git commit` 未传 `-m` 触发 nano/vim 编辑器启动；
- `rm -i` 询问 `remove regular file 'foo'?`；
- Python 脚本中的 `input("Enter API Key: ")`。

当子进程在管道中发出此类提问时，它会阻塞在 `read(0, ...)` 系统调用上，等待标准输入写入换行。而传统的 `exec()` API 是**一次性批处理模式**（等待子进程完全退出后才返回 Promise），没有任何机制让外部 Agent 在运行中注入按键。两者形成绝对死锁，直到外层全局超时触发。

### 1.3 只杀父进程会留下孤儿端口

当运行 `npm run dev` 启动前端开发服务器时，Node.js 会派生一个子 Shell（PID 100），该 Shell 进而派生 Vite 进程（PID 101），Vite 再派生 esbuild 编译进程（PID 102）。

如果此时 Agent 决定终止命令并执行 `process.kill(100)`：
- 仅仅终止了父级 Bash 进程（PID 100）；
- 其子进程 PID 101 和 102 会被直接收养给 `init/systemd`（PID 1），**继续常驻后台运行，死死霸占 3000 或 8080 本地端口**！
- 当 Agent 接下来尝试重新构建或启动服务时，就会遇到灾难性的 `EADDRINUSE: address already in use` 报错，整个执行环境陷入不可逆的污染。

---

## §2 POSIX PTY 用主从设备对恢复真实终端语义

人类工程师通过 iTerm2、Alacritty 或 Windows Terminal 运行命令时，为什么从来不会遇到管道缓冲阻塞和无法交互的问题？因为人类与终端之间隔着一层极其精妙的操作系统抽象——**伪终端（Pseudo-Terminal, PTY）**。

### 2.1 从物理 TTY 到主从虚拟设备

在 20 世纪 70 年代早期的 UNIX 系统中，计算机通过真实的物理硬件打字机（Teletypewriter, TTY）与大型机串行电缆相连。图形界面普及之后，物理电缆演进为软件模拟的**主从虚拟设备对（Master/Slave Pair）**：

```mermaid
flowchart LR
    %% 不变量：Agent 只读写主端；子进程只看到从端，两端由内核行规程转发
    subgraph AgentSpace["Coding Agent 宿主进程"]
        AgentCore["Agent 运行时"]
        PtyMaster["PTY 主端 (Master FD)\n模拟物理键盘/屏幕"]
        AgentCore -- "写入键盘击键 (stdin)" --> PtyMaster
        PtyMaster -- "读取渲染字符 (stdout/err)" --> AgentCore
    end

    subgraph KernelSpace["Linux 内核终端线路规程 (Line Discipline)"]
        KernelLD["行规程 (Termios 驱动)\n回显 / 信号捕获 (Ctrl+C) / 换行转换"]
        PtyMaster <==> KernelLD
    end

    subgraph ChildSpace["被执行的工具子进程 (如 bash / git)"]
        PtySlave["PTY 从端 (Slave FD, 如 /dev/pts/3)\n提供真实 isatty() = 1 环境"]
        KernelLD <==> PtySlave
        ChildProc["用户命令进程 (bash / npm test)"]
        PtySlave <==> ChildProc
    end
```

> **图 2**：PTY 主从设备对把 Agent 的读写映射为键盘与屏幕，内核行规程负责回显、信号与换行转换。

1. **PTY 从端（Slave FD, `/dev/pts/X`）**：
   子进程（如 `bash` 或 `python`）将其标准输入、标准输出和标准错误全部重定向至从端设备。由于从端是正统的 TTY 字符设备，子进程在调用 `isatty(1)` 时必定返回 `1`，从而强制启用**行缓冲与彩色终端输出**。
2. **内核行规程（Line Discipline, termios）**：
   位于主从两端之间的内核驱动层。负责自动处理控制字符：例如将输入的回车 `\r` 转换为换行 `\n`、处理按键回显（Echoing），以及当从主端写入 `\x03` 时，自动向从端关联的进程组广播 `SIGINT`（相当于按下了 `Ctrl+C`）。
3. **PTY 主端（Master FD）**：
   直接暴露给 Coding Agent 的双向文件描述符。Agent 向主端写入字节，相当于人类在键盘上打字；Agent 从主端读取字节，相当于屏幕上打印出的光标与像素文本。

### 2.2 创建受控终端的四步系统调用

在 POSIX 规范下，宿主程序通过以下系统调用建立受控的虚拟终端：

```c
// 不变量：主端归 Agent 持有，从端必须成为子进程的控制终端，才能恢复 TTY 语义
// 1. 打开未分配的主端伪终端
int master_fd = posix_openpt(O_RDWR | O_NOCTTY);

// 2. 授权子进程访问从端权限
grantpt(master_fd);

// 3. 解锁对应的从端设备节点
unlockpt(master_fd);

// 4. 获取对应的从端设备路径 (如 /dev/pts/4)
char *slave_name = ptsname(master_fd);
```

在派生子进程后，子进程通过 `setsid()` 建立新的会话（Session），并通过 `ioctl(slave_fd, TIOCSCTTY, 0)` 将从端绑定为其**控制终端（Controlling Terminal）**。这一套精密协议彻底打通了人机交互的物理壁垒。

---

## §3 ANSI 状态机把二维屏幕还原成可读文本

虽然 PTY 解决了交互与缓冲问题，但它引入了一个全新的副产物：**海量混乱的 ANSI 终端控制码（ANSI Escape Codes）**。

### 3.1 控制码对大模型是双重污染

当在 PTY 下运行现代构建工具（如 npm、cargo、docker）时，输出中充斥着复杂的终端控制指令：
- **颜色与样式码**：`\x1b[32mSUCCESS\x1b[0m`；
- **光标跳转与原地覆写**：进度条经常使用 `\r`（回到行首）和 `\x1b[1A`（光标上移一行）来擦除上一行并重画动画帧；
- **屏幕清除**：`\x1b[2J`（清屏）。

如果直接将这些原始字节流喂给大模型：
1. **Token 极度膨胀**：一段持续刷新的进度条可能产生大量光标上移与重画序列，消耗可观的 Token；
2. **语义失真**：大模型无法感知二维光标移动，它只按线性序列阅读。模型会把被擦除的旧日志和新覆盖的日志交织混读，产生严重的理解幻觉。

### 3.2 正则清洗失效与 VT100 虚拟屏幕

许多初级项目试图用一段简单的正则表达式清洗 ANSI 码：

```typescript
// 反例（不变量：纯正则只能删除转义序列，无法执行 \r 覆写，还原不出最终屏幕状态）
const cleanText = rawOutput.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
```

这种方案遇到以下进阶场景直接破防：
```text
# 不变量：同一行的 \r 覆写只应保留最终帧，而不是把三帧串成一串
Download: 10% \r Download: 50% \r Download: 100% \n
```
纯正则清洗后，文本变成了：`Download: 10% Download: 50% Download: 100%`，三行本应在屏幕同一行原地覆盖的文本，被拼接成了连续的重复胡言乱语。

```mermaid
flowchart LR
    %% 不变量：输出必须是最终稳定帧，不能把历史动画帧逐条拼接后喂给模型
    PtyRawStream["PTY 原始字节流 (含 \x1b 码与 \r)"] --> VT100Parser["VT100 / X3.64 虚拟屏幕解析器"]
    VT100Parser --> ScreenBuffer["2D 虚拟屏幕矩阵 (80 列 x 24 行)\n维护光标 (x, y) 物理坐标"]
    ScreenBuffer --> ViewportExtract["视口提取器: 仅导出最终稳定渲染文本"]
    ViewportExtract --> CleanText["干净紧凑的无噪音文本 (投喂大模型)"]
```

> **图 3**：正则只能删除转义序列，二维屏幕状态机才能正确执行 `\r` 覆写并导出最终稳定帧。

**工业级解决方案**：引入轻量级 Headless 终端状态机（如 `xterm-headless` 或基于状态机的行覆写解析器）。它在内存中维护一个虚拟的二维屏幕矩阵（行号、列号与光标指针）。当收到 `\r` 时，光标指针重置回行首；当收到新字符时，真实覆盖当前行的旧字符。最终输出给大模型的，是**用户在屏幕上实际看到的静止图像文本**。

---

## §4 进程组广播让超时熔断收割整棵进程树

为了从根本上杜绝前文提到的后台孤儿进程（如僵尸 Vite、webpack 守护进程）导致的端口占用，Coding Agent 必须在创建子进程时，重构其**进程拓扑树**。

### 4.1 进程组与会话的拓扑

在 Linux/Unix 内核中，每个进程除了拥有唯一的 `pid`，还拥有一个进程组 ID（`pgid`）。当通过终端启动一个管道链或复杂子进程时，内核通常将它们划归同一个进程组。

```mermaid
flowchart LR
    %% 不变量：信号必须发给进程组而不是单个 PID；否则只会杀掉组长，后代仍存活
    subgraph AgentHost["Agent 宿主进程 (PID 10)"]
        AgentRuntime["PTY Controller"]
    end

    subgraph ProcessGroup["独立新进程组 (PGID 100)"]
        ParentBash["主控 Shell (PID 100, 组长进程)"]
        ViteProc["Vite 开发服务器 (PID 101)"]
        EsbuildProc["esbuild 编译器 (PID 102)"]
        ParentBash --> ViteProc --> EsbuildProc
    end

    AgentRuntime -- "发送 SIGTERM 至 -PGID (-100)\n原子收割整棵进程树!" --> ProcessGroup
```

> **图 4**：把子进程放进独立进程组后，`kill(-pgid)` 能一次广播到整棵进程树，而不是只杀父壳。

### 4.2 负数 PID 的广播语义

在 C 语言与 POSIX 标准中，`kill()` 系统调用具有一个极具威力但常被忽视的特性：
> **如果 `pid` 是负数，则信号会被广播分发给进程组 ID 等于 `|pid|` 的所有进程！**

因此，当 Coding Agent 派生执行环境时：
1. 让子进程成为一个**全新独立进程组的组长（Process Group Leader）**：使用 `child_process.spawn` 时设置 `detached: true`，或在子进程启动后执行 `setpgid(0, 0)`；`node-pty` 的 `forkpty` 路径本身会创建新会话，无需额外参数；
2. 当需要中止命令（超时、用户点击取消、或死循环熔断）时，Agent **绝不执行 `kill(child.pid)`**，而是执行：
   ```typescript
   // 不变量：负号通知内核广播至该进程组全员，而不是只杀组长
   process.kill(-child.pid, "SIGTERM");
   ```
3. 等待一个短暂宽限期后，若仍有未响应进程，追加广播 `process.kill(-child.pid, "SIGKILL")` 清除全部后代进程，确保本地开发端口被释放。

---

## §5 环形缓冲与挂起自愈把日志洪泛变成有界状态

在执行类似全量单测或编译打包任务时，子进程可能会在一秒钟内输出数万行日志（例如大量重复的警告日志或大块二进制 Dump）。如果简单将其保存在内存字符串中，会引发内存泄漏；若全量塞进 Prompt，又会直接挤爆 Token 预算。

### 5.1 固定容量环形缓冲

Agent 终端运行时必须内置固定容量的行级环形缓冲区：

```typescript
export class TerminalRingBuffer {
  // 不变量：读取顺序永远是旧→新；写指针回绕时只覆盖最旧行，容量不随日志量增长
  private buffer: string[];
  private capacity: number;
  private head: number = 0;
  private isFull: boolean = false;

  constructor(capacity: number = 1000) {
    this.capacity = capacity;
    this.buffer = new Array(capacity);
  }

  public push(line: string): void {
    this.buffer[this.head] = line;
    this.head = (this.head + 1) % this.capacity; // 写指针环形回绕，新行覆盖最旧行
    if (this.head === 0) this.isFull = true;      // 指针回到起点即说明已发生过覆盖
  }

  public getSnapshot(): string[] {
    // 未写满时按写入顺序返回；已满时从 head 切开，保证输出始终是旧→新的时间序
    if (!this.isFull) return this.buffer.slice(0, this.head);
    return [
      ...this.buffer.slice(this.head),
      ...this.buffer.slice(0, this.head),
    ];
  }
}
```

即使命令输出了 100 万行日志，内存中也只驻留最新的 1000 行核心输出；更早的日志被环形覆写丢弃，不会随命令时长无限增长。

### 5.2 交互式挂起的启发式自愈

Agent 必须具备**自动识别终端挂起并介入**的能力：

```mermaid
sequenceDiagram
    %% 不变量：静默检测与提示词匹配都是启发式规则，必须允许人工覆盖或超时兜底
    participant LLM as Coding Agent
    participant PTY as PTY Session 运行时
    participant Child as Bash / 子进程 (npm install)

    LLM->>PTY: 执行命令 "npm init"
    PTY->>Child: 启动子进程 (绑定到 /dev/pts/X)
    Child-->>PTY: 输出 "package name: (my-project)"
    Note over PTY: 检测到静默窗口 (约 3 秒) 内无新输出 (Idle Quiet)
    PTY->>PTY: 启发式正则匹配: 命中交互式提问模式 (name:|y/n|\?)
    PTY-->>LLM: 触发挂起回调: 捕获待回答问题及候选输入
    LLM->>PTY: 注入按键响应 "my-awesome-tool\n"
    PTY->>Child: 主端写入字节流，解除子进程阻塞!
    Child-->>PTY: 输出 "version: (1.0.0)"
```

> **图 5**：挂起自愈状态机在静默窗口内识别交互提示，注入按键后继续等待子进程返回。

---

## §6 用一个生命周期统一 PTY 派生、熔断与输出清洗

以下给出了可在生产环境中直接运行的 `PTYSessionManager` 核心实现，完整封装了 PTY 派生、独立进程组熔断、ANSI 虚拟终端清洗与超时防御：

```typescript
import * as pty from "node-pty";
import { EventEmitter } from "events";

export interface ExecutionOptions {
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  maxOutputLines?: number;
}

export interface ExecutionResult {
  exitCode: number;
  stdout: string;
  isTimedOut: boolean;
}

export class PTYSessionManager extends EventEmitter {
  // 不变量：任何退出路径都必须清掉超时定时器，并确保进程组已被收割
  /**
   * 执行单个命令并以真实终端环境捕获清洗后的输出
   */
  public async executeCommand(
    command: string,
    options: ExecutionOptions
  ): Promise<ExecutionResult> {
    const timeoutMs = options.timeoutMs || 60000;
    const maxLines = options.maxOutputLines || 500;

    // 规避各种工具的非必要分页与颜色噪音
    const mergedEnv: Record<string, string> = {
      ...process.env,
      ...options.env,
      TERM: "xterm-256color",
      PAGER: "cat",
      GIT_PAGER: "cat",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };

    return new Promise<ExecutionResult>((resolve) => {
      let isTimedOut = false;
      const rawChunks: string[] = [];

      // 1. 调用底层的 OS 级 PTY 派生 (支持 Linux / macOS / Windows ConPTY)
      const ptyProcess = pty.spawn("bash", ["-c", command], {
        name: "xterm-256color",
        cols: 120,
        rows: 30,
        cwd: options.cwd,
        env: mergedEnv,
      });

      const childPid = ptyProcess.pid;

      // 2. 超时看门狗定时器 (配合进程组强杀)
      const timer = setTimeout(() => {
        isTimedOut = true;
        this.killProcessGroup(childPid);
      }, timeoutMs);

      // 3. 数据流监听
      ptyProcess.onData((data: string) => {
        rawChunks.push(data);
      });

      // 4. 退出生命周期捕获
      ptyProcess.onExit(({ exitCode }) => {
        clearTimeout(timer);

        // 清洗 ANSI 与光标控制码
        const fullOutput = rawChunks.join("");
        const sanitizedOutput = this.cleanAndFormatTerminalOutput(
          fullOutput,
          maxLines
        );

        resolve({
          exitCode: isTimedOut ? 124 : exitCode, // 124 为 POSIX 标准超时退出码
          stdout: sanitizedOutput,
          isTimedOut,
        });
      });
    });
  }

  /**
   * 优雅安全杀掉整个进程组，根绝孤儿进程端口泄漏
   */
  private killProcessGroup(pid: number): void {
    try {
      if (process.platform === "win32") {
        // Windows 环境利用 taskkill 递归强杀子进程树
        const { execSync } = require("child_process");
        execSync(`taskkill /pid ${pid} /T /F`);
      } else {
        // Linux / macOS: 子进程已是新会话/进程组首进程，负数 PID 广播到整组
        process.kill(-pid, "SIGTERM");

        // 200ms 后补刀 SIGKILL
        setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // 忽略已完全死亡的报错
          }
        }, 200);
      }
    } catch (e) {
      // 容错处理
    }
  }

  /**
   * 终端控制码与 \r 行覆写降噪清洗
   */
  private cleanAndFormatTerminalOutput(raw: string, maxLines: number): string {
    // 第一步：处理 \r 回车原地覆写 (以 \r\n 或 \n 分行，再处理行内覆写)
    const lines = raw.split(/\r?\n/);
    const cleanedLines: string[] = [];

    for (const line of lines) {
      if (!line) {
        cleanedLines.push("");
        continue;
      }

      // 如果单行内包含 \r，模拟终端光标回到行首覆盖
      const segments = line.split("\r");
      let activeLine = "";
      for (const seg of segments) {
        if (!seg) continue;
        // 新段覆盖旧段相应长度
        activeLine = seg + activeLine.slice(seg.length);
      }

      // 第二步：剔除剩余的 ANSI SGR 颜色序列
      const stripped = activeLine.replace(
        /\x1b\[[0-9;]*[a-zA-Z]|\x1b\([a-zA-Z]/g,
        ""
      );
      cleanedLines.push(stripped.trimEnd());
    }

    // 第三步：按最大行数截取尾部最新输出
    if (cleanedLines.length > maxLines) {
      const omitted = cleanedLines.length - maxLines;
      return [
        `[... 终端输出过多，已自动折叠前置 ${omitted} 行日志 ...]`,
        ...cleanedLines.slice(cleanedLines.length - maxLines),
      ].join("\n");
    }

    return cleanedLines.join("\n");
  }
}
```

---

## §7 终端最高特权必须用分层围栏限制爆炸半径

在赋予 Coding Agent 执行 Bash 终端的最高特权时，必须在控制面构筑严格的安全防护围栏：

| 攻击面 / 事故类型 | 现实破坏力 | 防御机制设计 |
| :--- | :--- | :--- |
| **交互式死循环炸弹** | 命令进入死循环（如 `while true; do echo; done`）导致日志溢出 | 环形缓冲区硬顶截断（Max 1000 行）+ 速率限制（输出速率超阈值立即触发 SIGSTOP 暂停） |
| **危险破坏性命令拦截** | 模型误判执行 `rm -rf /` 或递归 `chmod 777` | 正则预拦截过滤器（AST-level Command Parser），对高危系统调用强制触发人类确认（HITL） |
| **环境变量凭据嗅探** | 恶意代码诱导 Agent 打印 `env`，外泄 `AWS_SECRET_KEY` | PTY 运行时执行敏感环境变量脱敏（Secret Masking），自动将 Token 与 Key 替换为 `[REDACTED]` |
| **终端转义序列命令注入** | 不可信输入通过构造特权 OSC 52 剪贴板注入恶意代码 | 剥除一切非常规 OSC（Operating System Command）控制码，禁用远程终端交互扩展 |

> **表 1**：终端安全边界必须分层：缓冲与速率限制防资源耗尽，命令解析防破坏，脱敏与 OSC 剥除防泄露与注入。

---

## 总结与重点回溯

PTY 执行内核的价值，不是把命令跑起来，而是把“终端”这件事重新还给模型：缓冲语义、输入通道与进程所有权必须在同一个执行边界内成立。

管道模式省掉了终端仿真，也省掉了实时性、交互能力与清理能力；PTY 模式把这些能力补回来，代价是必须长期维护跨平台终端差异、ANSI 清洗与进程组生命周期。选型的关键，是任务是否真的需要交互与实时反馈。

```mermaid
flowchart LR
    %% 不变量：每一段都依赖上一段成立；缺少进程组隔离时，最后一步的 kill(-pgid) 就会失效
    C1["Agent 生成命令行执行意图"] --> C2["POSIX posix_openpt() 建立虚拟终端"]
    C2 --> C3["子进程附加到 /dev/pts 从端\n强推 isatty = 1 行缓冲"]
    C3 --> C4["独立 Session 与 Process Group 隔离"]
    C4 --> C5["终端行规程处理回显与实时流"]
    C5 --> C6["虚拟屏幕状态机清洗 \\r 与 ANSI 噪声"]
    C6 --> C7["超时/中断触发 kill(-pgid) 瞬时清场"]
    C7 --> C8["产出纯净、确定性的结果供大模型闭环自愈"]
```

> **图 6**：PTY 执行内核的六段因果链：从建立虚拟终端到进程组收割，每一步都为下一步提供必要语义。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| 用 PTY 替代管道执行 | 需要实时输出、交互输入或 TTY 感知；纯批处理脚本可直接用管道 | §1 | 图 1 |
| 子进程必须绑定从端 TTY | 依赖 `isatty` 切换行缓冲；对非 TTY 工具无额外收益 | §2 | 图 2 |
| 用虚拟屏幕状态机清洗 ANSI | 需要还原 `\r` 覆写与光标移动；纯正则只能删除序列 | §3 | 图 3 |
| 超时必须广播到进程组 | 子进程需为新会话/进程组首进程；否则负数 PID 无效 | §4 | 图 4 |
| 输出必须落入有界环形缓冲 | 日志洪泛时防止内存无界增长；会丢弃更早日志 | §5 | 图 5 |
| 交互挂起需启发式自愈 | 静默窗口与提示词模式都是启发式，可能误判 | §5 | 图 5 |
| 环境变量与 OSC 需脱敏/剥除 | 防止凭据泄露与终端注入；不能替代命令级权限控制 | §7 | 表 1 |

---

## 参考资料

- Stevens, W. R., & Rago, S. A. Advanced Programming in the UNIX Environment (APUE) - Chapter 19: Pseudo Terminals.
- Linux man-pages: pty(7) - pseudoterminal interfaces & termios(3).
- ANSI/VT100 Escape Codes Specification: <https://vt100.net/docs/>
- 站内关联：[Node.js 多进程 IPC 与 Socket 句柄传递](/writing/node-cluster-ipc)
