---
title: "无头模式与 RPC 协议 — 将 Pi 嵌入 IDE、Web 与 CI 流水线"
description: "深入 Agent 无头化与集成架构：为什么生产系统需要 Headless 模式、--mode json 双向 JSON-RPC 事件流协议设计、处理跨进程交互式门禁问询、以及手写一个 TypeScript SDK 将 Agent 嵌入 VSCode 插件与 Web 平台。"
publishedAt: "2026-08-23"
tags: ["Agent", "RPC", "SDK", "系统集成", "开源教程"]
draft: false
featured: false
series: "Pi Agent 通才教程"
---

**TL;DR：** 交互式终端（TUI）适合人类开发者单机探索，但在现代工程体系中，Agent 必须能被嵌入 VSCode / JetBrains 插件、Web 工作台、Slack 机器人与 GitHub Actions CI/CD 流水线。在无头环境里解析终端 ANSI 字符，既脆弱又无法稳定还原工具调用与授权状态。

**Pi 的解法是把交互收敛为 `--mode json` 的标准输入输出（stdio）行协议。** 本文作为《Pi Agent 全景通才教程》第十九课（高阶专题第一课），拆解这套双向 JSON-RPC 事件流的消息边界，说明跨进程门禁问询如何挂起与恢复，并给出一个可嵌入宿主进程的 TypeScript SDK。

## 前言

把 Agent 嵌进 IDE、Web 或 CI，难点不在拉起一个子进程，而在宿主必须不解析终端画面的前提下，精确判断 Agent 此刻是在思考、在调用哪个工具，还是在等待人类授权。只要这条状态通道有损，宿主就只能靠轮询屏幕，集成必然退化为脆弱的模拟操作。

本文沿三条约束展开：先界定三种运行形态的职责分界，再拆解 `--mode json` 的行协议与消息字段，最后用请求 ID 把跨进程门禁做成可挂起、可恢复的调用。

> **核心命题卡**
> - **核心问题**：外部宿主如何在零终端解析的前提下，完整驱动并观测一个 Agent 进程？
> - **核心判断**：把输出约束为 NDJSON 事件流、把输入约束为带 `type` 的 JSON 行，并用 `requestId` 关联门禁请求与响应，即可把 Agent 变成可嵌入的服务。
> - **适用边界**：适合 IDE 插件、Web 工作台与 CI 等宿主进程可控的场景；需要进程内极低延迟调用或强实时控制的场景，不应绕道 stdio。
> - **跳读索引**：运行形态分界 → §1；行协议字段 → §2；跨进程门禁 → §3；SDK 实现 → §4；判据总表 → 总结；信源 → 参考资料。

---

![无头模式与 RPC 协议：将 Pi Agent 嵌入 IDE、Web 与 CI 流水线](../../../public/images/pi-headless-mode-json-rpc-sdk.svg)

> **图 1**：同一套 Agent 核心通过不同交互层对外暴露，无头 RPC 是其进入宿主进程的稳定接缝。

## §1 无头集成不应解析终端画面，而应由结构化事件驱动

三种运行形态共享同一套核心引擎，差异只在外部交互层：

```mermaid
flowchart LR
    %% 不变量：三种模式共享同一核心引擎，RPC 分支只增加传输层而不复制调度逻辑
    subgraph Engine["Pi 核心引擎 (pi-agent-core)"]
        Loop["Agent Loop"]
        Session["Session Tree"]
        Tools["Tools & Bash"]
    end

    subgraph Modes["外部交互模式"]
        TUI["1. 交互终端模式 (pi-tui)"]
        Print["2. 批处理打印模式 (pi -p 'prompt')"]
        RPC["3. 无头 RPC 模式 (pi --mode json)"]
    end

    Engine <--> TUI
    Engine <--> Print
    Engine <--> RPC

    RPC <--> IDE["VSCode / Cursor 插件"]
    RPC <--> Web["Web 协作平台 / API Gateway"]
    RPC <--> CI["CI/CD 自动化 Pipeline"]
```

> **图 2**：交互终端与批处理模式把结果交给人类或日志，无头 RPC 则把过程事件交给宿主程序。

在无头（Headless）场景下，Harness 面临三个核心挑战：

1. **结构化事件流（Structured Event Stream）**：外部系统需要精确感知“当前是正在思考、正在执行第几个工具、还是正在等待模型响应”，必须有无损的 JSON 事件流；
2. **双向人机回路（Bidirectional Human-in-the-loop）**：当 Agent 触发权限门禁（如 `ctx.ui.select` 弹窗询问“是否允许删除数据库”）时，无头进程如何通过标准输入（stdin）安全挂起并等待外部 UI 系统的用户点击回调？
3. **进程生命周期与异常隔离**：宿主应用（如 VSCode）崩溃时，Agent 子进程必须安全退出并持久化当前会话树。

---

## §2 stdout 每行必须是完整 JSON，宿主才能按行分派

Pi 采用换行符分隔的 JSON（NDJSON / JSON Lines over stdio）作为双向通信总线。它把一条消息压缩成一行，宿主只需按行读取、按 `type` 分派，不必额外引入 RPC 框架或管理监听端口。

### 2.1 Agent 输出事件流（Stdout）

```json
// 不变量：每行是一条完整事件，type 只增不改，宿主据此分派而不解析文本
{"type": "session_start", "sessionId": "sess_123", "timestamp": 1724400000}
{"type": "message_start", "role": "assistant", "turnIndex": 1}
{"type": "thinking_delta", "delta": "正在分析 package.json..."}
{"type": "tool_start", "toolName": "bash", "callId": "call_1", "args": {"command": "npm test"}}
{"type": "tool_output", "callId": "call_1", "output": "Tests: 45 passed"}
{"type": "message_end", "turnIndex": 1, "tokens": {"input": 1200, "output": 150}}
```

### 2.2 外部输入控制流（Stdin）

外部系统向 Agent 发送指令或用户输入：

```json
// 不变量：外部写入必须带 type；门禁响应必须原样回填同一 requestId
// 用户追加新指令
{"type": "user_input", "content": "现在帮我把修改提交到 git"}

// 外部系统响应门禁确认 (Human-in-the-loop)
{"type": "ui_response", "requestId": "req_888", "choice": "Yes (Allow)"}

// 强制中断当前 Turn
{"type": "abort_turn"}
```

输出走 stdout，输入走 stdin，两个方向互不阻塞；宿主只要保证每次写入恰好是一行合法 JSON，核心进程就能持续消费。

## §3 门禁请求与响应必须靠 requestId 一一对应

当扩展调用 `const choice = await ctx.ui.select("确认执行?", ["Yes", "No"])` 时，Agent 不能在无头环境里直接读键盘。Pi 把这次调用转成一条 `ui_request` 事件写出，并在进程内挂起对应的 Promise，直到宿主用同一个 `requestId` 回写选择。

```mermaid
sequenceDiagram
    autonumber
    %% 不变量：ui_request 与 ui_response 必须共享同一个 requestId，且一次请求只结算一次
    participant Ext as 扩展 (permission-gate)
    participant Core as Pi 核心进程
    participant IDE as 外部宿主 (VSCode 插件)

    activate Ext
    Ext->>+Core: ctx.ui.select(prompt, options)
    Core->>+IDE: Stdout: {"type": "ui_request", "requestId": "req_1", "prompt": "...", "options": ["Yes", "No"]}
    Note over Core: 创建临时 Promise 并挂起当前工具执行
    IDE-->>IDE: 在 VSCode 右下角弹出交互式 Notification
    IDE->>Core: Stdin: {"type": "ui_response", "requestId": "req_1", "choice": "Yes"}
    deactivate IDE
    Core-->>Ext: Promise.resolve("Yes")
    deactivate Core
    Note over Ext: 收到用户授权，继续向下执行工具
    deactivate Ext
```

> **图 3**：门禁请求从扩展进入核心、再由核心写到 stdout，宿主的响应沿 stdin 回到同一 Promise。

这条回路的关键不是弹窗本身，而是请求与响应必须一一对应。`requestId` 由核心生成并在整个会话内唯一；宿主回写未知 ID 时，核心应丢弃而不是猜测归属。若宿主在等待期间崩溃，子进程需要通过父进程退出信号感知并持久化会话树；若用户取消，则应回写拒绝，而不是让 Promise 永久悬挂。

多个并发工具调用可能同时产生门禁请求，因此事件流必须支持多路复用：

![Pi RPC 双向事件流多路复用与心跳保活机制](../../../public/images/pi-rpc-bidirectional-event-multiplexing.svg)

> **图 4**：事件流、门禁请求与心跳共用同一条 stdio 总线，靠 `type` 与 `requestId` 区分各自的生命周期。

## §4 SDK 只做协议适配，UI 与进程生命周期归宿主

下面实现一个最小但完整的 SDK，让任意 Node.js / Electron 应用以子进程方式驱动 Pi。它只做三件事：按行解析 stdout、把 `ui_request` 转成宿主可响应的事件、把输入序列化回 stdin。

```ts
// pi-sdk.ts
import { spawn, ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import { EventEmitter } from "node:events";

export interface PiEvent {
  type: string;
  [key: string]: unknown;
}

// 不变量：子进程只通过 stdio 通信，宿主不解析任何 ANSI 终端输出
export class PiAgentClient extends EventEmitter {
  private child: ChildProcess | null = null;

  constructor(private piExecutablePath = "pi", private cwd = process.cwd()) {
    super();
  }

  /**
   * 启动无头 Agent 进程
   */
  public start(args: string[] = []): void {
    // 不变量：stdout 只承载 NDJSON，stderr 单列为诊断通道
    this.child = spawn(this.piExecutablePath, ["--mode", "json", ...args], {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1" },
    });

    const rl = readline.createInterface({
      input: this.child.stdout!,
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      // 不变量：空行跳过，解析失败降级为 raw_log，不中断事件流
      if (!trimmed) return;

      try {
        const ev: PiEvent = JSON.parse(trimmed);
        this.handleEvent(ev);
      } catch (err) {
        this.emit("raw_log", trimmed);
      }
    });

    this.child.stderr?.on("data", (chunk) => {
      this.emit("stderr", chunk.toString());
    });

    this.child.on("exit", (code) => {
      this.emit("exit", code);
      this.child = null;
    });
  }

  private handleEvent(ev: PiEvent): void {
    // 不变量：ui_request 必须带 requestId，宿主回写时原样带回
    if (ev.type === "ui_request") {
      const { requestId, prompt, options } = ev as any;
      this.emit("ui_prompt", {
        requestId,
        prompt,
        options,
        respond: (choice: string) => this.sendUiResponse(requestId, choice),
      });
    }

    // 向外广播全量结构化事件
    this.emit(ev.type, ev);
    this.emit("event", ev);
  }

  /**
   * 发送用户消息
   */
  public sendUserMessage(content: string): void {
    this.sendJson({ type: "user_input", content });
  }

  /**
   * 响应门禁选择
   */
  public sendUiResponse(requestId: string, choice: string): void {
    this.sendJson({ type: "ui_response", requestId, choice });
  }

  /**
   * 中断当前执行
   */
  public abort(): void {
    this.sendJson({ type: "abort_turn" });
  }

  private sendJson(payload: Record<string, unknown>): void {
    // 不变量：每次写入恰好一行 JSON，进程未启动时立即失败而非静默丢弃
    if (!this.child || !this.child.stdin) {
      throw new Error("Pi process is not running.");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  public stop(): void {
    if (this.child) {
      this.child.kill("SIGTERM");
      this.child = null;
    }
  }
}
```

## 总结与重点回溯

回到前言的核心矛盾：无头集成的可靠性不来自更聪明的屏幕解析，而来自一条可验证的消息契约。只要 stdout 的每一行都是带 `type` 的完整事件，stdin 的每次写入都能被 `requestId` 关联，Agent 就能以普通子进程的身份进入任何宿主。

1. **NDJSON over stdio**：以标准行协议实现零冗余依赖的结构化事件流；
2. **挂起式人机回路**：基于 Request-Response ID 实现跨进程 `ui.select` 交互回调；
3. **可嵌入 SDK**：让 Agent 能够以标准服务形态接入 VSCode、Web 协作台与自动化流水线。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| stdout 只输出 NDJSON | 每行一个完整 JSON，宿主按行缓冲而非按块切分 | §2 | 图 4、代码块 2.1 |
| 输入按 `type` 分派 | 外部写入必须是一行合法 JSON | §2 | 代码块 2.2 |
| 门禁用 `requestId` 关联 | 请求与响应一一对应，未知 ID 直接丢弃 | §3 | 图 3 |
| SDK 只做协议适配 | UI 渲染与进程生命周期由宿主负责 | §4 | 代码块（§4） |
| 中断只作用于当前 Turn | 不替代进程级清理与状态持久化 | §3、§4 | 图 4 |

> **表 1**：五条判据共同支撑同一结论，任一条失效，无头集成都会退化为屏幕解析。

在下一课 **《20 Subagents 协作模式：用轻量进程编排多 Agent 并行开发》** 中，我们将深入多 Agent 协同的深水区——如何在不污染主上下文的前提下，通过轻量进程编排实现高效的多任务并行。

---

## 参考资料

- `packages/coding-agent/src/cli.ts`：Pi 的 `--mode json` 无头模式与 RPC 派发实现
- JSON-RPC 2.0 Specification & Line-delimited JSON (NDJSON) Standard
- VSCode Language Server Protocol (LSP) Stdio Transport Architecture
