---
title: "LSP 类型诊断闭环：Coding Agent 如何用编译器语义替代概率盲猜"
description: "生产级 Coding Agent 架构与自主执行引擎第 4 篇：拆解 LSP 3.17 如何让无头 Agent 接入真实编译器。从大模型的类型幻觉与 Tree-sitter 的语法边界，到 JSON-RPC 2.0 双工、增量文档同步、跨文件定义跳转与编译诊断自愈。"
publishedAt: "2026-10-09"
updatedAt: "2026-12-07"
tags: ["Coding Agent", "LSP", "Language Server Protocol", "JSON-RPC", "TypeScript", "大模型与智能体系统", "系统设计"]
series: "生产级 Coding Agent 架构与自主执行引擎"
category: "大模型与智能体系统"
draft: false
featured: true
---

# LSP 类型诊断闭环：Coding Agent 如何用编译器语义替代概率盲猜

**TL;DR：** 在 Coding Agent 工程体系里，大模型能写出语法合法却语义错误的代码：调用不存在的重载、漏掉必填字段、违反泛型约束。让模型“目测”或依赖全量测试，都无法在修改落盘前给出确定性反馈。

全量测试要经历存盘、构建与测试冷启动，单次反馈常常是数十秒量级；Tree-sitter 只解析语法结构，不跨文件推导类型。两者都回答不了同一个问题：这个符号到底是什么类型。

工业级做法是让 Agent 以 LSP Client 接入真实语言服务器：通过 JSON-RPC 2.0 长连接，在内存虚拟缓冲区完成增量同步，实时接收 `publishDiagnostics`，并在修改前用 `textDocument/definition` 穿透跨文件符号。本文拆解这条闭环的协议边界与实现细节。

---

## 前言

很多开发者把“给足上下文”当成代码正确性的充分条件。真实项目里，模型最常见的失败不是不会写，而是写出了一个看起来对、编译器却不认的符号。

这类错误无法靠更长的上下文或更细的 RAG 消除，因为类型由跨文件符号表、依赖版本与编译器规则共同决定。要获得确定性反馈，Agent 必须接入与 IDE 同源的语义引擎。

> **核心命题卡**
> - **核心问题**：Coding Agent 如何在无头环境里获得与 IDE 等价的类型诊断，并在修改落盘前完成自愈？
> - **核心判断**：语法解析无法替代类型检查；LSP 把编译器能力抽象为 JSON-RPC 双工协议，使 Agent 能以单一客户端接入多语言服务。
> - **适用边界**：语言服务器必须可用且能索引项目；跨进程诊断存在延迟与资源开销；单文件脚本或无可维护语言服务的场景不值得引入。
> - **跳读索引**：类型幻觉与语法边界 → §1；M×N 到 M+N → §2；协议与消息模式 → §3；诊断闭环 → §4；定义跳转 → §5；客户端实现 → §6；生产防护 → §7；总结反查 → §末。

---

## §1 语法正确不等于语义合法：类型幻觉与 Tree-sitter 的物理边界

很多开发者误以为“只要给大模型足够大的上下文窗口或 RAG，它就能写出 100% 正确的代码”。但在复杂的真实项目中，大模型存在两处结构性短板：

```mermaid
flowchart LR
    subgraph GapA["短板 1: 大模型的类型推断幻觉"]
        M1["大模型编写代码"] --> M2["自以为调用了 client.FetchUser(id)"]
        M2 --> M3["实际源码中是 client.GetUserById(ctx, id)"]
        M3 --> M4["语法完全合法, 但编译期直接报错 (undefined method)"]
    end

    subgraph GapB["短板 2: Tree-sitter 的能力物理边界"]
        T1["Tree-sitter 解析 AST"] --> T2["只能识别 identifier / function_call 语法节点"]
        T2 --> T3["无法跨文件解析 import / 符号表 / 泛型推导"]
        T3 --> T4["无法告诉 Agent 这个变量到底是什么类型"]
    end
```

> **图 1**：类型幻觉与语法解析边界对应两类失败——模型不知道符号是否存在，语法树不知道符号是什么类型。

### 语法合法只是编译器的第一道门

大模型本质是基于词元概率采样的模式匹配机。它非常擅长生成语法结构完美的语句：

```go
// 不变量：语法合法只保证能被解析，不保证符号存在、参数匹配或类型兼容
user, err := authService.ValidateToken(token)
if err != nil {
    return nil, err
}
// 不变量：返回值类型由真实包声明决定，模型无法从调用点自证
return user.Role.Permissions(), nil
```

当这段代码送入真实编译器时，可能暴露出三处类型错误：

1. `authService.ValidateToken` 的第一个参数实际上需要传入 `context.Context`；
2. `user.Role` 返回的不是结构体指针，而是一个字符串枚举类型 `UserRole`；
3. `UserRole` 根本没有 `Permissions()` 方法，真正的方法位于 `rbac.GetPermissions(role)` 中。

如果只靠运行端到端测试，Agent 必须先存盘、启动构建流程、等待依赖加载、运行测试套件。一次反馈往往要经历数十秒的构建与测试冷启动；对于需要多轮调整的复杂重构，时间与 Token 成本都会快速累积。

### Tree-sitter 是 Parser，不是 Type Checker

在前文第 1 篇中，我们解析了 Tree-sitter 的增量语法树。但必须清醒认识到：**Tree-sitter 是一个 Parser（语法分析器），而不是 Type Checker（类型检查器）**。

- 它知道 `a.b()` 是一个方法调用节点；
- 但它不知道 `a` 的底层内存布局，不知道当前包引用了哪个版本的外部依赖；
- 它也无法在内存中构建完整的符号交叉索引数据库。

真正掌握全项目语义事实的，是各语言的官方编译器前端。LSP 的接口正是为这类查询设计的。

---

## §2 LSP 用 M+N 取代 M×N：把编辑器从语言矩阵中解耦

在微软于 2016 年主导开源 LSP 之前，软件工具链处于 $M \times N$ 的复杂度噩梦中：$M$ 种语言乘以 $N$ 种编辑器，每个编辑器都要为每种语言手写语法高亮、跳转与补全插件。

```mermaid
flowchart LR
    subgraph Before["传统模式: M x N 复杂度"]
        VS["VS Code"] --- G1["Go 插件"]
        VS --- T1["TS 插件"]
        Vim["NeoVim"] --- G2["Go 脚本"]
        Vim --- T2["TS 脚本"]
    end

    subgraph After["LSP 模式: M + N 复杂度"]
        AgentCore["Coding Agent\n(充当 LSP Client)"]
        AgentCore -- "JSON-RPC 2.0" --> LSP_Go["gopls (Go)"]
        AgentCore -- "JSON-RPC 2.0" --> LSP_TS["tsserver (TS)"]
        AgentCore -- "JSON-RPC 2.0" --> LSP_Py["pyright (Python)"]
    end
```

> **图 2**：LSP 把“每种语言乘每种编辑器”的适配矩阵，折叠为“每种语言配一个服务器，每个客户端实现一套协议”。

### LSP 的核心解耦哲学

LSP 通过将编辑器（Client）与语言分析引擎（Server）完全剥离，定义了一套基于 **JSON-RPC 2.0** 的通用通信规范：

- **Language Server 独立常驻**：作为后台子进程运行，在内存中维护全项目的虚拟文件系统与编译期符号图谱；
- **标准化语义原语**：无论是 C++、Go 还是 Rust，获取定义永远是 `textDocument/definition`，获取编译报错永远是 `textDocument/publishDiagnostics`。

对自主 Coding Agent 而言，**Agent 自身只需扮演一个轻量级 LSP Client**，即可继承各大语言官方编译器积累的深度类型推导能力。

---

## §3 JSON-RPC 2.0 用一条长连接承载请求、通知与异步诊断

LSP 默认通过标准输入输出（`stdio`）或本地套接字通信。每条消息由 ASCII 协议头与 JSON-RPC 消息体构成：

```text
# 不变量：Content-Length 按 UTF-8 字节计，而非字符数；头与体以空行分隔
Content-Length: 184\r\n
\r\n
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "textDocument/definition",
  "params": {
    "textDocument": { "uri": "file:///workspace/src/auth.ts" },
    "position": { "line": 42, "character": 18 }
  }
}
```

### 三种核心消息模式

1. **请求（Request，双向）**：包含唯一的 `id`，接收方处理完毕后必须返回带有相同 `id` 的 `result` 或 `error`；
2. **通知（Notification，单向）**：**不包含 `id`**，发送方不等待响应。例如客户端通知服务端文件已修改（`didChange`），或服务端向客户端推送诊断（`publishDiagnostics`）；
3. **响应（Response）**：承载具体计算结果，必须与某个请求的 `id` 对应。

```mermaid
sequenceDiagram
    participant Agent as Coding Agent (LSP Client)
    participant Server as 语言服务器 (如 gopls / tsserver)

    Note over Agent,Server: 1. 初始化握手 (Initialization Phase)
    Agent->>Server: Request id=1: "initialize" (能力协商与根目录路径)
    Server-->>Agent: Response id=1: ServerCapabilities (支持哪些操作)
    Agent->>Server: Notification: "initialized" (握手完成确认)

    Note over Agent,Server: 2. 文档增量同步 (Document Sync)
    Agent->>Server: Notification: "textDocument/didOpen" (打开文件)
    Agent->>Server: Notification: "textDocument/didChange" (内存修改注入)

    Note over Agent,Server: 3. 异步编译红线推送 (Diagnostics Streaming)
    Server-->>Agent: Notification: "textDocument/publishDiagnostics" (捕获编译错误!)

    Note over Agent,Server: 4. 语义定义精准穿透 (Semantic Queries)
    Agent->>Server: Request id=2: "textDocument/definition" (查询某符号底层声明)
    Server-->>Agent: Response id=2: Location[] (目标定义所在物理文件与行列)
```

> **图 3**：诊断走服务端主动通知，定义查询走客户端请求响应；两者的方向相反，却共用同一条长连接。

这条时序揭示了一个关键边界：**诊断不是请求的返回值，而是服务端在任意时刻推送的异步通知**。客户端的职责不是“发一个诊断请求再等结果”，而是维护文档版本、接收推送，并把诊断与本地修改版本对齐。

---

## §4 增量诊断把自愈从测试后移到落盘前

在拥有 LSP 之后，Coding Agent 的反思与自愈能力发生了结构性变化：

| 评估维度 | 传统单测/编译闭环 | LSP 实时诊断闭环 |
| :--- | :--- | :--- |
| **反馈延迟** | 数十秒级（受构建与测试冷启动影响） | 通常为百毫秒级或更低（取决于增量分析范围） |
| **磁盘依赖** | 必须刷入磁盘才能运行 CLI 测试 | **全内存虚拟演练**，错误代码绝不出内存沙箱 |
| **报错粒度** | 终端堆栈日志，含大量噪音 | **精确到字符级的结构化诊断**（行号、列号、编译器错误码） |
| **Token 消耗** | 喂入数百行终端日志，常达数千 Token | 仅喂入编译器错误摘要，通常数十 Token |

> **表 1**：测试闭环与 LSP 闭环的成本差异不在“谁更聪明”，而在反馈路径是否经过磁盘与完整构建。

```mermaid
flowchart LR
    P1["Agent 构思代码修改"] --> P2["在虚拟内存缓冲区中执行 Diff 替换"]
    P2 --> P3["通过 textDocument/didChange\n将虚拟修改推送给 LSP"]
    P3 --> P4["等待 100ms 捕获 publishDiagnostics"]
    P4 --> CheckDiag{"是否存在 Severity=1 (Error) 诊断？"}
    CheckDiag -- "存在编译红线" --> SelfHeal["提炼报错 (如: Type mismatch at line 14)\n作为即时反馈喂回大模型自愈"]
    SelfHeal --> P1
    CheckDiag -- "零红线 (编译通过)" --> CommitDisk["确认安全, 真正刷入磁盘\n触发后续单测流程"]
```

> **图 4**：自愈闭环的核心不是“多问模型一次”，而是把编译器诊断变成可重复消费的状态转移条件。

### 增量同步为何比全量同步更适合 Agent

在生产环境中，如果每次修改都全量发送整份源文件（Full Sync），大型文件会造成明显的 JSON 序列化与管道通信负担。LSP 提供了基于范围的增量同步：

```jsonc
// 不变量：version 必须单调递增；position 以 UTF-16 code unit 计
{
  "jsonrpc": "2.0",
  "method": "textDocument/didChange",
  "params": {
    "textDocument": { "uri": "file:///app/main.go", "version": 2 },
    "contentChanges": [
      {
        "range": {
          "start": { "line": 10, "character": 4 },
          "end": { "line": 10, "character": 12 }
        },
        "rangeLength": 8,
        "text": "newFunctionCall"
      }
    ]
  }
}
```

LSP Server 在其内部维护 Rope 或 Piece Table 文本结构，在内存中完成虚拟缓冲区更新，并触发后台编译线程的增量类型推断。客户端只需保证变更顺序与版本号一致，无需理解服务端的文本数据结构。

### 只拦截 Severity=1 的红线

语言服务器会产出不同层级的诊断信息：

- `Severity = 1 (Error)`：编译阻断性错误（语法破损、类型不兼容、未声明标识符）；
- `Severity = 2 (Warning)`：代码警告（如未使用的变量、过时的 API）；
- `Severity = 3 (Information)` 与 `Severity = 4 (Hint)`：排版建议或代码风格提示。

**Agent 的自愈循环必须严格只拦截 `Severity === 1` 的红线错误**，避免模型为了消除风格提示而反复空转。

---

## §5 定义跳转把 grep 盲猜替换为编译器符号绑定

在进行复杂重构时，大模型经常需要知道某个函数具体需要什么参数。传统方案中，Agent 只能在项目目录里暴力 `grep` 搜索函数名，往往会被同名方法或测试用例干扰。

```mermaid
flowchart LR
    S1["模型阅读代码, 遇到外部引用 db.QueryUser(id)"] --> S2["向 LSP 发送 textDocument/definition\n定位 line 25, char 14"]
    S2 --> S3["LSP 瞬时跨包定位至 /pkg/db/user.go 第 110 行"]
    S3 --> S4["Agent 定向读取该文件第 110~130 行真实函数签名"]
    S4 --> S5["获得 100% 确定性的真实参数签名, 终结盲猜"]
```

> **图 5**：定义跳转把“在文本里找同名符号”替换为“向编译器查询符号绑定”，两者在重载与同名场景下结果完全不同。

通过这一闭环，Agent 不再因盲猜接口签名而编译失败。更重要的收益是**读取范围可控**：Agent 只读取目标定义附近的行，而不是把整个文件或整个包塞进上下文。

---

## §6 无头客户端必须同时处理切帧、ID 配对与诊断时间窗

以下给出 `HeadlessLSPClient` 的核心实现，封装基于 `Content-Length` 的异步流解析器、Promise 请求响应关联池、文档增量同步与诊断捕获：

```typescript
import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";

export interface Diagnostic {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  severity: number; // 1: Error, 2: Warning
  message: string;
  source?: string;
}

export class HeadlessLSPClient extends EventEmitter {
  private process: ChildProcess;
  private requestId = 0; // 不变量：id 单调递增，响应必须按 id 精确配对
  private pendingRequests = new Map<number, { resolve: Function; reject: Function }>(); // 不变量：每个未决请求只允许一个回调
  private rawBuffer = Buffer.alloc(0); // 不变量：只累积字节，完整帧消费后必须立即裁掉
  private diagnosticsMap = new Map<string, Diagnostic[]>();

  constructor(serverCommand: string, serverArgs: string[], cwd: string) {
    super();
    // 派生真实语言服务器后台进程 (如 gopls 或 typescript-language-server)
    this.process = spawn(serverCommand, serverArgs, {
      cwd,
      stdio: ["pipe", "pipe", "inherit"],
    });

    this.process.stdout!.on("data", (chunk: Buffer) => {
      this.handleIncomingData(chunk);
    });
  }

  /**
   * 1. LSP 标准 JSON-RPC 消息帧解析器 (处理 Content-Length 头)
   */
  private handleIncomingData(chunk: Buffer): void {
    this.rawBuffer = Buffer.concat([this.rawBuffer, chunk]);

    while (true) {
      const headerSeparator = this.rawBuffer.indexOf("\r\n\r\n");
      if (headerSeparator === -1) break;

      const headerText = this.rawBuffer.slice(0, headerSeparator).toString("ascii");
      const match = headerText.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        throw new Error(`无效的 LSP 协议头: ${headerText}`);
      }

      const contentLength = parseInt(match[1], 10);
      // 不变量：Content-Length 的单位是字节而非字符，切分必须使用 Buffer 长度
      const messageStart = headerSeparator + 4;
      const messageEnd = messageStart + contentLength;

      if (this.rawBuffer.length < messageEnd) {
        // 不变量：消息体未完整到达时必须保留缓冲区，等待下一分块
        break;
      }

      const messageBody = this.rawBuffer.slice(messageStart, messageEnd).toString("utf-8");
      // 不变量：只消费一条完整消息，剩余字节保留给下一轮拼帧
      this.rawBuffer = this.rawBuffer.slice(messageEnd);

      const parsedJson = JSON.parse(messageBody);
      this.routeMessage(parsedJson);
    }
  }

  /**
   * 消息分发路由器
   */
  private routeMessage(msg: any): void {
    if (msg.id !== undefined && this.pendingRequests.has(msg.id)) {
      // 不变量：响应必须先移除等待项，再决定 resolve 或 reject
      const { resolve, reject } = this.pendingRequests.get(msg.id)!;
      this.pendingRequests.delete(msg.id);
      if (msg.error) reject(msg.error);
      else resolve(msg.result);
    } else if (msg.method === "textDocument/publishDiagnostics") {
      // 不变量：诊断是异步通知，必须按 uri 覆盖旧快照
      const uri = msg.params.uri;
      const diagnostics: Diagnostic[] = msg.params.diagnostics;
      this.diagnosticsMap.set(uri, diagnostics);
      this.emit("diagnostics", uri, diagnostics);
    }
  }

  /**
   * 2. 发送标准 RPC 请求
   */
  public sendRequest<T>(method: string, params: any): Promise<T> {
    const id = ++this.requestId;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    // 不变量：头里的长度必须与最终 UTF-8 字节数完全一致
    const message = `Content-Length: ${Buffer.byteLength(payload, "utf-8")}\r\n\r\n${payload}`;

    return new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      this.process.stdin!.write(message);
    });
  }

  /**
   * 3. 发送单向通知 (Notification)
   */
  public sendNotification(method: string, params: any): void {
    // 不变量：通知不得携带 id，否则会被服务端当成请求而等待响应
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    const message = `Content-Length: ${Buffer.byteLength(payload, "utf-8")}\r\n\r\n${payload}`;
    this.process.stdin!.write(message);
  }

  /**
   * 4. 初始化握手
   */
  public async initialize(rootUri: string): Promise<any> {
    const result = await this.sendRequest("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
          publishDiagnostics: { relatedInformation: true },
        },
      },
    });

    // 不变量：initialize 响应到达后才能发送 initialized 通知
    this.sendNotification("initialized", {});
    return result;
  }

  /**
   * 5. 虚拟同步并等待编译期诊断
   */
  public async validateVirtualPatch(
    fileUri: string,
    newContent: string,
    timeoutMs = 1000
  ): Promise<{ hasErrors: boolean; errors: Diagnostic[] }> {
    // 不变量：先注入内存版本，再等待与该 uri 匹配的诊断通知
    this.sendNotification("textDocument/didChange", {
      textDocument: { uri: fileUri, version: Date.now() },
      contentChanges: [{ text: newContent }],
    });

    // 不变量：超时与诊断通知竞争同一个 Promise，只能结算一次
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const diags = this.diagnosticsMap.get(fileUri) || [];
        const errors = diags.filter((d) => d.severity === 1); // 仅 Severity=1 的 Error 触发自愈
        resolve({ hasErrors: errors.length > 0, errors });
      }, timeoutMs);

      const handler = (uri: string, diags: Diagnostic[]) => {
        if (uri === fileUri) {
          clearTimeout(timer);
          this.removeListener("diagnostics", handler);
          const errors = diags.filter((d) => d.severity === 1);
          resolve({ hasErrors: errors.length > 0, errors });
        }
      };

      this.on("diagnostics", handler);
    });
  }

  /**
   * 优雅销毁
   */
  public shutdown(): void {
    // 不变量：先 shutdown 请求，收到响应后再发 exit 并终止进程
    this.sendRequest("shutdown", {}).finally(() => {
      this.sendNotification("exit", {});
      this.process.kill();
    });
  }
}
```

### 客户端必须守住的三个不变量

- **字节切帧**：`Content-Length` 是字节数，不是字符数；UTF-8 多字节字符会让“按字符切”直接错位。
- **ID 配对**：请求响应池必须在收到响应时立刻删除对应项，否则超时或断连会留下永不结算的 Promise。
- **版本对齐**：诊断通知可能滞后于最新修改，客户端需要按文档版本或时间窗判断诊断是否仍适用于当前内容。

---

## §7 LSP 的生产失效点不是协议，而是索引与进程边界

将 LSP 嵌入 Coding Agent 生产运行时，需要面对索引开销、进程生命周期与多工作区配置等系统瓶颈：

| 故障模式 | 现象表现 | 诱发根因 | 防御策略 |
| :--- | :--- | :--- | :--- |
| **内存持续增长（OOM）** | 运行数小时后 `tsserver` 或 `gopls` 占用可能增长到数 GB 级 | 语言服务器为海量 `node_modules` 或构建产物构建了全量符号树 | 在 `initialize` 阶段配置 `watcher` 排除规则，忽略 `.git`、`dist`、`node_modules` |
| **高频 didChange 压垮 Server** | 频繁打断导致语言服务器假死或卡顿 | Agent 快速试探多次修改，编译器在后台频繁取消与重建编译单元 | 客户端增加防抖合并（Debounce & Throttle），在输入静止后再统一发送同步通知 |
| **Monorepo 多工作区割裂** | 跨子项目的内部 Package 报 `Cannot find module` | 语言服务器只识别根目录单工程配置，无法理解 Go Workspaces 或 Pnpm 多包拓扑 | 初始化阶段枚举 `go.work`、`tsconfig.json` 或 `Cargo.toml`，以 `workspaceFolders` 声明多模块 |
| **未保存文件的幽灵编译** | 内存验证通过，但其他并发文件找不到新类型 | 跨文件符号依赖磁盘落地或全局虚拟内存 OverlayFS | 限制多文件联动重构的拓扑排序，按依赖树从底层接口向上层实现依次提交落盘 |

> **表 2**：LSP 的失效大多不是协议错误，而是索引范围、进程资源与工作区配置没有和真实仓库规模对齐。

这些防护的共同点是：把语言服务器当成一个**有内存、有索引范围、有启动成本的外部进程**，而不是一个无状态的函数库。

---

## 总结与重点回溯

从纯文本概率采样的黑盒盲猜，到依靠语言服务器协议实现的编译期诊断，Coding Agent 在软件工程的认知深度上完成了一次关键闭环：

```mermaid
flowchart LR
    A1["大模型生成代码修改方案"] --> A2["LSP 客户端在内存虚拟缓冲区应用"]
    A2 --> A3["textDocument/didChange 异步流推入后台语言服务器"]
    A3 --> A4["真实编译器核心执行跨文件增量类型推断"]
    A4 --> A5["textDocument/publishDiagnostics 异步回传"]
    A5 -- "发现 Severity=1 红线" --> A6["毫秒级将精准错误与行号喂回 Agent 反思"]
    A6 --> A1
    A5 -- "零编译错误" --> A7["安全刷盘, 自信进入测试与执行阶段"]
```

> **图 6**：大模型负责提出修改，编译器负责判定语义；LSP 是两者之间的状态通道，而不是又一个提示词模板。

大模型的归宿是逻辑推理，而非符号记忆。把符号解析与类型推导交还给真实编译器后，模型可以专注于业务设计与算法；跨文件跳转则让它在修改任何底层调用前，先探明真实契约。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 语法合法不等于语义合法，类型检查必须交给编译器 | 需要跨文件符号表与依赖解析；纯文本模型无法自证 | §1 | 图 1、代码块 |
| LSP 用 M+N 取代 M×N | 语言服务器可用，且能索引目标项目 | §2 | 图 2 |
| 请求有 `id`，通知无 `id`；诊断异步推送 | 客户端必须按 `Content-Length` 切帧并维护 id 映射 | §3 | 图 3、协议帧 |
| 只在内存同步，`Severity=1` 才触发自愈 | 服务端支持增量同步；诊断时间窗可配置 | §4 | 表 1、图 4 |
| 定义跳转替代 `grep` 盲猜 | 语言服务器已完成项目索引 | §5 | 图 5 |
| 客户端需处理半包、粘包、超时与进程回收 | 管道按字节流到达；请求可能永不返回 | §6 | 客户端源码 |
| 生产需限制索引范围、防抖与多工作区配置 | monorepo 与大型依赖树下开销显著 | §7 | 表 2 |

---

## 参考资料

- Microsoft: Language Server Protocol Specification (v3.17): <https://microsoft.github.io/language-server-protocol/>
- JSON-RPC 2.0 Specification: <https://www.jsonrpc.org/specification>
- TypeScript Compiler API & Language Service: <https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API>
- 站内关联：[TS 7.1 nightly 自举实测：本仓 typecheck 快 5 倍，报错逐字一致](/writing/typescript-71-beta-native-check)
