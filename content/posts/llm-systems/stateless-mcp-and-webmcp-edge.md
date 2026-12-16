---
title: "从本地进程树到浏览器工具面的无状态 MCP 与 WebMCP 边缘架构"
description: "基于 openai/codex、badlogic/pi-mono 源码与 MCP 2026-07-28 规范，剖析无状态 Streamable HTTP、头部镜像治理、Durable Objects 边界与 WebMCP 的机制分水岭。"
publishedAt: "2026-12-03"
updatedAt: "2026-12-06"
tags: ["MCP", "WebMCP", "Cloudflare Workers", "Streamable HTTP", "System Architecture"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 从本地进程树到浏览器工具面的无状态 MCP 与 WebMCP 边缘架构

**TL;DR：** MCP 从本地 `stdio` 进程树走向无状态边缘 `Streamable HTTP` 与浏览器 `WebMCP`，本质是重构状态归属权与控制面边界：2026-07-28 规范移除 `Mcp-Session-Id` 粘性，改用请求级 `_meta`、HTTP 头部镜像与断流即取消来换取水平扩展。架构上应按状态局部性与耗时分层——短平快工具交给 Workers，长程编排与可恢复流下沉 Durable Objects，网页交互由边缘注入的 WebMCP 承接。

## 前言

Model Context Protocol（MCP）最初围绕本地宿主拉起的 `stdio` 子进程管道设计，默认将操作系统连接生命周期等同于会话生命周期。当工具执行迁移至无状态边缘函数（如 Cloudflare Workers）与浏览器运行时（WebMCP）时，这一隐含假设在水平扩展与零信任治理边界上全面失效。

`2025-03-26` 版 Streamable HTTP 虽将传输载体切换为单端点 HTTP，却保留了 `Mcp-Session-Id`、独立 `GET` SSE 长连接与 `Last-Event-ID` 断线重放机制。真正打破边缘部署僵局的，是 `2026-07-28` 规范引入的请求级自包含元数据、HTTP 头部镜像与断流即取消语义，以及浏览器侧免源站改造的 WebMCP 工具面。

> **核心命题卡**
> - **核心问题**：将 MCP 从单机 `stdio` 迁移至无状态边缘与浏览器侧时，为何仅替换 HTTP 传输层仍会受困于会话粘性、重连风暴与 Shadow MCP 治理盲区？
> - **核心判断**：架构分水岭在于用 `params._meta` 自包含上下文、HTTP 头部镜像（`MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name`）及“断流即取消”取代 `Mcp-Session-Id` 粘性会话，并将协议审计上移至边缘零信任网关。
> - **适用边界**：短耗时、无跨步内存依赖的工具优先采用 `2026-07-28` 无状态 `createMcpHandler`；长程状态与服务端主动推送须下沉至 Durable Objects；既有 Web 页面交互由边缘注入的 WebMCP 承接。
> - **跳读索引**：物理边界与拓扑 → §1；协议演化与双端源码对照 → §2 & 表 1；边缘运行时与 WebMCP 分工 → §3 & 图 3；网关治理与失效排查 → §4；总结与反查 → 文末。

---

## §1 为什么本地 stdio 进程树天然耦合“连接即会话”与重握手代价

在单机开发环境中，MCP 宿主（Host）与工具服务端（Server）共享同一台主机的进程调度器与虚拟内存边界。客户端通过 `fork`/`spawn` 拉起子进程并接管标准输入输出管道，使得“进程存活”“管道连通”与“协议会话有效”三者高度绑定。

![图 1 · 本地 stdio 进程组与边缘无状态 MCP / WebMCP 拓扑对比](/images/stateless-mcp-and-webmcp-edge-fig-1.svg)

> **图 1**：本地 `stdio` 将会话锚定在单机进程树与 OS 退出钩子上，而 `2026-07-28` 边缘拓扑通过请求头镜像把协议识别与安全边界上移至零信任网关，将无状态执行与长程状态彻底拆离。

这一物理耦合决定了单机 `stdio` 传输层的两个核心工程约束：其一，客户端必须承担整棵子进程树的生命周期兜底，否则宿主异常退出会遗留大量僵尸工具进程；其二，由于管道字节流缺乏 HTTP 状态码与路由元数据，任何协议版本探测失败都可能迫使客户端销毁并重建整个子进程。

### 1.1 进程组生命周期与退出清理锚点（pi-mono StdioTransport）

在 `badlogic/pi-mono` 的 `StdioTransport` 实现中，本地子进程并非简单的单进程派生，而是被刻意隔离为独立的进程组（`[E-01]`）。代码通过 `crossSpawn` 拉起目标命令，并依据平台特性设置 `detached: USE_PROCESS_GROUPS`。

为防止宿主崩溃后子进程沦为孤儿，`StdioTransport` 在全局维护 `liveProcessGroups` 集合并挂载 `process.once("exit")` 钩子（`[E-01]`）。关闭或宿主退出时，POSIX 平台向 `-pid` 发送信号整组回收，Windows 则调用 `taskkill /T /F` 递归终结进程树（`[E-01]`）。

这种设计在单机环境下是可靠且必要的，但也直接暴露了 `stdio` 模型的不可扩展性：工具状态完全寄宿在特定 PID 的进程内存中。一旦跨过单机边界，既无法通过负载均衡器把同一会话的第二次调用路由到另一台机器，也无法在不丢失上下文的前提下热替换故障进程。

进一步从故障隔离视角审视，进程组回收虽然避免了孤儿进程泄漏，却也将“工具崩溃”与“宿主状态丢失”强绑定在一起。只要子进程因内存溢出或未捕获异常退出，宿主侧持有的所有工具注册表、挂起请求与临时会话状态都会随之归零，恢复手段只有重新派生新进程并重走完整握手。

### 1.2 8 MiB 行帧边界、写锁与探测失败的重启代价（codex BoundedStdioTransport）

在 `openai/codex` 的 Rust 客户端实现中，本地 `stdio` 通道的安全边界与重协商代价表现得更为显性。`BoundedStdioTransport` 对单行 NDJSON 帧施加了硬性字节上限：`MAX_MCP_STDIO_LINE_BYTES = 8 * 1024 * 1024`（即 8 MiB）（`[E-05]`）。

这一上限旨在防止畸形或失控的本地工具输出无限膨胀并打爆宿主内存。同时，在写入路径上，传输层必须在跨越 `write_all` 与 `flush` 的完整异步区间内持有 `Mutex<Option<Stdin>>` 互斥锁，以保证并发 JSON-RPC 请求的字节帧不会在管道中交错撕裂（`[E-05]`）。

更大的摩擦发生在协议版本探测阶段。当 `codex` 在本地 `stdio` 通道启用 `DiscoverLocalStdio` 模式时，会先发送 `server/discover` 探测请求，并将超时窗口严格钳制在 3 秒级别的安全区间 `[limit/2, limit - limit/4]` 内（`[E-06]`）。

之所以设置上下界钳制，是因为探测请求既不能无限阻塞宿主启动，也不能短到误杀冷启动较慢的本地解释器进程（例如首次加载依赖的 Node.js 或 Python 服务）。一旦超时或收到协议不兼容错误，状态机便进入回退分支（`[E-06]`）。

```rust
// 来源：openai/codex @ 42248f5ef988883cebce298c2279ce22cb536726
// 位置：codex-rs/rmcp-client/src/bounded_stdio_transport.rs:L25, L45-L56 [E-05]
// 不变量：单行 NDJSON 帧严禁超过 8 MiB，防止畸形工具输出打爆宿主内存
pub(crate) const MAX_MCP_STDIO_LINE_BYTES: usize = 8 * 1024 * 1024;

pub(super) fn into_legacy_pipes(
    self,
) -> io::Result<(Box<dyn AsyncRead + Send + Unpin>, Stdin)> {
    // 不变量：移交前先独占取出 stdin 句柄，确保无并发写帧残留
    let stdin = self
        .stdin
        .try_lock()
        .map_err(io::Error::other)?
        .take()
        .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "MCP stdin closed"))?;
    // 不变量：将探测期预读的 pending_line 拼回 stdout 头部，保证同管道字节流零丢失
    let stdout = io::Cursor::new(self.pending_line).chain(self.stdout);
    Ok((Box::new(stdout), stdin))
}
```

若子进程容忍 `server/discover` 且未污染管道状态，客户端可通过 `into_legacy_pipes` 将预读缓冲与原 `stdin` 在**同一根管道上原地移交**给旧版编解码器，直接补发 `initialize` 握手（`[E-05]`）。

反之，早期 `stdio` 服务端常默认首包必须是 `initialize`，收到 `server/discover` 后会返回 `METHOD_NOT_FOUND` 或进入异常状态（`[E-06]`）。此时无法复用原管道，必须由 `stdio_handshake::restart_mode` 杀掉当前子进程，直接以 `Legacy` 模式重新拉起全新进程并从头握手，不再经过 `into_legacy_pipes`（`[E-06]`）。

本地 `stdio` 尚能承受“杀进程重启”的冷启动延迟，但在高并发远程调用与无服务器边缘函数场景下，每次能力探测失败都重建执行实例显然不可接受。这正是推动传输层向 HTTP 演进的直接动力，也是理解两代 Streamable HTTP 规范分歧的前提。

---

## §2 为什么 2025 有状态 HTTP 在边缘受阻，而 2026-07-28 用头部镜像与断流取消破局

将 `stdio` 搬上网络时，`2025-03-26` 版 MCP 规范引入了单端点 Streamable HTTP，试图用标准 HTTP `POST` 与 Server-Sent Events（SSE）替代长期运行的自定义 WebSocket 或双端点 SSE（`[E-09]`）。然而该版本保留了完整的会话状态机，导致无状态边缘节点被迫承担繁重的粘性路由与断线重放职责。

```mermaid
%%{init: {
  'theme': 'base',
  'sequence': {'mirrorActors': false, 'actorMargin': 40, 'messageMargin': 32},
  'themeVariables': {
    'background': '#F8FAFC',
    'actorBkg': '#FFFFFF',
    'actorBorder': '#CBD5E1',
    'actorTextColor': '#0F172A',
    'signalColor': '#475569',
    'signalTextColor': '#0F172A',
    'labelBoxBkgColor': '#F1F5F9',
    'labelBoxBorderColor': '#CBD5E1',
    'labelTextColor': '#0F172A',
    'loopTextColor': '#0F172A',
    'noteBkgColor': '#FFFBEB',
    'noteTextColor': '#0F172A',
    'activationBkgColor': '#EFF6FF',
    'activationBorderColor': '#1D4ED8',
    'fontFamily': '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif'
  },
  'themeCSS': '.mermaid { background: #F8FAFC; border: 1.5px solid #CBD5E1; border-radius: 8px; padding: 8px; }'
}}%%
sequenceDiagram
    participant C as 客户端 (Client)
    participant G as 边缘网关 / 路由
    participant S25 as 2025 有状态服务端
    participant S26 as 目标服务端 (2026 / 存量旧版)

    rect rgb(255, 251, 235)
        Note over C,S25: A. 2025-03-26 有状态会话模式 (需粘性与重连)
        C->>+G: POST initialize
        G->>+S25: 转发至固定实例
        S25-->>-G: 200 OK + Mcp-Session-Id
        G-->>-C: 返回会话 ID
        C->>+S25: POST notifications/initialized + 后台 GET SSE
        Note right of S25: 断线后凭 Last-Event-ID 退避重连
        C->>S25: DELETE (显式注销会话)
        deactivate S25
    end

    rect rgb(240, 253, 250)
        Note over C,S26: B. 2026-07-28 无状态模式 (免会话与断流即取消)
        C->>+G: POST server/discover (无 Mcp-Session-Id)
        G->>+S26: 任意轮询节点 (凭请求头识别 MCP)
        alt 命中存量旧版 (返回 404/405)
            S26-->>-G: 404 / 405 非 JSON
            G-->>-C: 原地合成 METHOD_NOT_FOUND 降级
        else 命中 2026-07-28 无状态节点
            S26-->>-G: 200 OK (能力清单 + _meta)
            G-->>-C: 返回结果
            C->>+S26: POST tools/call (携带 _meta 与镜像头)
            Note right of C: 取消时直接关闭 SSE 响应流，触发服务端中止
            S26-->>-C: 响应结束即回收，无 DELETE
        end
    end
```

> **图 2**：`2025-03-26` 依赖 `Mcp-Session-Id`、独立 `GET` SSE 与 `DELETE` 维持全周期粘性，而 `2026-07-28` 消除了协议层会话，将能力探测降级与请求取消完全收束至单次 HTTP 往返内。

对比两代规范时序可见，架构复杂度的消减并非来自“把传输层换成 HTTP”，而是协议层主动放弃了服务端必须记住客户端上下文的承诺。以下分别从 `pi-mono` 与 `codex` 两套真实客户端源码切入，拆解这一转变在工程实现上的精确落点。

### 2.1 有状态粘性、GET SSE 重连与 Workers fetch Receiver 陷阱（pi-mono StreamableHttpTransport）

`badlogic/pi-mono` 的 `StreamableHttpTransport` 完整实现了 `2025` 版有状态 Streamable HTTP 规范（`[E-02]`，`[E-03]`）。

首次 `POST` 请求完成后，客户端从响应头捕获 `mcp-session-id`，并在后续所有请求中通过 `buildHeaders()` 注入 `Mcp-Session-Id` 与 `MCP-Protocol-Version`（`[E-02]`，`[E-03]`）。

一旦客户端发出 `notifications/initialized` 通知，传输层便会立即调用 `this.startGetStream()`，在后台开启一条独立的 `GET` SSE 长连接，用于接收服务端主动推送的请求或通知（`[E-02]`）：

```ts
// 来源：badlogic/pi-mono @ 1402973a9dbe8c627341e04c9744c54953e285ca
// 位置：packages/mcp/src/transports/streamable-http.ts:L211-L214, L244-L249 [E-02]
const fetch = options.fetch ?? globalThis.fetch;
// 不变量：剥离 this 绑定（无 receiver 调用），规避 Cloudflare Workers 抛出 "Illegal invocation"
this.fetch = (input, init) => fetch(input, init);
...
if (!isJsonRpcRequest(message)) {
    await discard(response);
    // 不变量：仅在 notifications/initialized 完成后才允许开启后台 GET SSE 长流
    if ("method" in message && message.method === "notifications/initialized") this.startGetStream();
    return;
}
```

这段源码揭示了一个极易在边缘运行时踩坑的细节：在 Cloudflare Workers 环境中，若直接通过 `this.fetch(...)` 或 `context.fetch(...)` 调用平台 `fetch`，会把对象实例作为 `this` 绑定传入，从而触发 `"Illegal invocation"` 异常（`[E-02]`）。

因此 `pi-mono` 必须显式包一层无 receiver 的箭头函数 `(input, init) => fetch(input, init)` 才能在 Workers 内核上正常运行（`[E-02]`）。这一细节说明，即便把客户端代码搬进边缘运行时，平台对全局宿主对象的绑定限制也会放大原有传输层的适配成本。

在断线恢复与会话清理上，`2025` 模型的复杂度进一步放大。当 `consumeResponseStream()` 检测到 SSE 流意外中断，且服务端此前下发过事件 `id` 时，客户端会携带 `Last-Event-ID` 发起 `GET` 重连，并执行初始延迟 `1000ms`、上限 `30000ms`、最多 `5` 次的指数退避重试（`[E-03]`）。

这里隐含了一个严格的服务端前提：只有当服务端为每条 SSE 事件维护单调可追溯的 `id` 并持久化未确认消息队列时，`Last-Event-ID` 重连才不会丢失增量输出（`[E-03]`，`[E-10]`）。如果服务端没有下发事件 `id`，或者在重连期间请求被负载均衡器路由到另一台无状态节点，退避重试不仅无法恢复上下文，反而会制造额外的无效连接风暴。

当会话结束调用 `close()` 时，客户端还必须显式发送 `DELETE` 请求以通知服务端注销会话状态（`[E-02]`）。这意味着服务端不能只是无状态的函数计算节点：它必须拥有粘性路由保证后续 `POST`/`GET`/`DELETE` 落到同一实例，或者引入外部共享存储（如 Durable Objects 与消息重放队列）来跨实例重建 `Last-Event-ID` 之后的事件流（`[E-09]`，`[E-10]`）。

### 2.2 双模协议状态机、404 快速失败与断流即取消（codex StreamableHttpClientAdapter）

`openai/codex` 的 `rmcp-client` 模块展示了客户端如何在同一套代码基座上平滑过渡到 `2026-07-28` 无状态规范，同时兼容存量 `2025` 服务端。其核心控制面由 `McpProtocolMode` 枚举驱动，明确划分出三条路径（`[E-04]`）：

- **`Legacy`**：强制锁定 `ProtocolVersion::V_2025_06_18`，沿用传统 `initialize` 握手与会话标识；在 `stdio_mode()` 中无论环境变量是否配置均保持 `Legacy`（`[E-04]`）。
- **`V20260728`**：启用 `V_2026_07_28` 无状态模式，依赖 `_meta` 与请求头镜像（`[E-04]`，`[E-09]`）；但在本地 `stdio_mode()` 中若未设置 `CODEX_MCP_PROTOCOL_VERSION=2026-07-28`，会回退至 `Legacy`（`[E-04]`）。
- **`DiscoverLocalStdio`**：本地 `stdio` 主动探测模式；即便未设上述环境变量，`stdio_mode()` 仍放行 `Auto` 模式，优先探测 `V_2026_07_28` 并在不兼容时回退至 `V_2025_06_18`（`[E-04]`）。

在远端 HTTP 路径上，`StreamableHttpClientAdapter` 彻底消除了本地 `stdio` 那种“探测失败必须杀进程重启”的开销（`[E-07]`）。当客户端向远端发送 `server/discover` 时，适配器显式配置 `HttpRedirectPolicy::Stop` 禁止重定向（`[E-07]`）。

若旧版服务端不认识该探测方法并返回非 JSON 的 `404` 或 `405` 响应，适配器会在本地内存中原地合成为标准 `METHOD_NOT_FOUND` JSON-RPC 降级响应，无缝切换回旧版握手（`[E-07]`）。相比之下，`stdio` 只能暴力销毁进程，而 HTTP 凭借明确的状态码与无状态探测实现了零进程损耗的代际协商。

更具架构意义的变化在于**取消语义**与**重试边界**的重构。在 `2025` 模型中，取消一个正在执行的工具调用需要客户端额外发送一条 `notifications/cancelled` 请求，依赖服务端内部维护的请求-协程映射表；而在 `2026-07-28` 无状态模型中，协议规范规定**关闭响应流即代表取消该次请求**（`[E-09]`）。

在 `codex` 的 `http_client_adapter.rs` 中，收到上层 `ClientNotification::CancelledNotification` 时，适配器会直接拦截该通知：通过 `event_stream_cancellations` 向对应 `RequestId` 的响应流发送断流信号，并立即返回 `Accepted`，省去一次远端取消请求（`[E-07]`）：

```rust
// 来源：openai/codex @ 42248f5ef988883cebce298c2279ce22cb536726
// 位置：codex-rs/rmcp-client/src/http_client_adapter.rs:L157-L168 [E-07]
// 不变量：拦截应用层取消通知，转为关闭对应 RequestId 的本地 SSE 响应流
if let JsonRpcMessage::Notification(notification) = &message
    && let ClientNotification::CancelledNotification(cancelled) = &notification.notification
    && let Some(request_id) = cancelled.params.request_id.as_ref()
    && let Some(cancellation) = self
        .event_stream_cancellations
        .lock()
        // 即使锁曾因线程 panic 中毒仍取出映射，确保取消信号不丢失
        .unwrap_or_else(PoisonError::into_inner)
        .remove(request_id)
{
    let _ = cancellation.send(());
    // 不变量：本地断流即完成取消语义，直接向上层返回 Accepted 而不再发远端 RPC
    return Ok(StreamableHttpPostResponse::Accepted);
}
```

这种“以 TCP/HTTP 流关闭替代应用层取消 RPC”的机制，在分布式边缘拓扑中消除了“取消请求与目标执行节点路由不一致”的竞态难题：无论原请求落在哪台 Workers 实例上，底层连接断开信号都会沿同一条 HTTP 链路直达正在执行该工具的协程并触发中止（`[E-07]`，`[E-09]`）。

此外，`codex` 对初始化握手重试划定了极窄的边界。在 `streamable_http_retry.rs` 中，`STREAMABLE_HTTP_RETRY_DELAYS_MS = [250, 1_000]` 仅对 `StreamableHttp*` 传输在三个握手阶段的瞬态网络错误或 5xx 响应执行最多两次退避重试（`[E-08]`）：

- **`send discover request`**：探测阶段遭遇瞬态网络抖动或 5xx 网关错误时触发退避。
- **`send initialize request`**：旧版服务端握手阶段遭遇瞬态网络异常时触发退避。
- **`send initialized notification`**：初始化完成通知发送失败时触发退避。

对于 `InProcess` 与 `Stdio` 通道，`should_retry` 明确返回 `false`；而对于远端返回的 `SessionExpired404`（旧版会话在服务端已过期）或 `AuthRequired`，客户端同样拒绝重试，直接快速失败并触发上层重认证或重建流程（`[E-07]`，`[E-08]`）。

同时，在 `2026-07-28` 规范下，原先需要依赖 `initialize` 协商的协议版本与客户端能力声明，被统一装入每次请求的 `params._meta`（如 `io.modelcontextprotocol/protocolVersion`）中，并镜像至 HTTP 请求头（`[E-09]`）。这一自包含设计确保了任意一台无状态服务器收到单次 `POST` 请求后，无需查询外部会话表即可独立完成协议校验与工具路由。

### 2.3 三代传输与双端实现机制横向对照

将 `pi-mono` 的双传输实现、`codex` 的双模适配器以及 Cloudflare 边缘无状态方案放在同一张维度表下，可以清晰看到协议演进如何重塑客户端与服务端的职责边界：

| 对比维度 | `pi-mono` (`StdioTransport`) | `pi-mono` (`2025 StreamableHttp`) | `openai/codex` (`V20260728` 双模) | Cloudflare (`createMcpHandler` / `WebMCP`) |
| --- | --- | --- | --- | --- |
| **会话状态锚点** | 本地子进程树 PID 与进程内存 (`[E-01]`) | 服务端 `Mcp-Session-Id` 粘性标识 (`[E-02]`) | 无协议会话；上下文随 `params._meta` 携带 (`[E-07]`, `[E-09]`) | 每请求独立实例 (`createMcpHandler`)；长程交由 DO (`[E-10]`, `[E-11]`) |
| **协议探测与降级** | 直接 `initialize` 握手 | 直接 `initialize` 握手 (`[E-02]`) | `server/discover` 禁重定向；404/405 原地合成 `METHOD_NOT_FOUND` (`[E-07]`) | 支持 `server/discover` 向后兼容 (`[E-10]`) |
| **流中断与重连** | 管道断开即进程终止，按 `-pid` 清理 (`[E-01]`) | 后台 `GET` SSE 携带 `Last-Event-ID` 退避重连 5 次 (`[E-03]`) | 新版单次响应流；长效订阅迁移至 `subscriptions/listen` (`[E-07]`, `[E-09]`) | 无状态流不重放；长程可恢复流由 Agents SDK 承接 (`[E-10]`, `[E-11]`) |
| **取消语义** | 发送进程信号或关闭管道 (`[E-01]`) | 发送 `DELETE` 注销会话 (`[E-02]`) | 拦截 `CancelledNotification` 触发本地断流取消 (`[E-07]`, `[E-09]`) | 响应流关闭即触发 Worker 请求信号中止 (`[E-09]`) |
| **重试边界** | 不重试 (`[E-01]`) | SSE 断流按 `[1000ms..30000ms]` 指数退避 (`[E-03]`) | 仅 HTTP 握手期按 `[250ms, 1000ms]` 重试；`404`/`Stdio` 均不重试 (`[E-08]`) | 由客户端适配器控制，边缘节点保持幂等或短生命周期 (`[E-10]`) |
| **安全治理抓手** | 单机 OS 权限与 8 MiB 帧上限 (`[E-05]`) | 需深度解包 JSON-RPC Body 才可审计 | 请求头镜像 `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` (`[E-09]`) | Gateway `experimental.is_mcp` + `MCP Portal` / `WebMCP` 边缘注入 (`[E-12]`, `[E-13]`) |

> **表 1**：`pi-mono`、`openai/codex` 与 Cloudflare 边缘架构在会话锚点、探测降级、断流取消与安全抓手上的真实机制分歧。

---

## §3 边缘无状态执行、长程状态隔离与 WebMCP 浏览器工具面如何分工

消除协议层会话粘性之后，边缘架构并不意味着“所有 MCP 服务端都必须彻底无状态”，而是要求系统架构师将**请求级无状态工具**、**长程有状态编排**与**浏览器端侧交互**严格切分到各自的物理最优区。

![图 3 · MCP 运行时与边缘部署定性选型象限](/images/stateless-mcp-and-webmcp-edge-fig-3.svg)

> **图 3**：依据“状态局部性与长程依赖”和“服务端独立扩缩容与跨端网关治理需求”双约束，四类 MCP 运行时各有明确的工作区间；将 `2025` 有状态粘性强塞入无状态 Workers 属于典型反模式。

### 3.1 每请求独立实例化与无粘性扩展（Workers createMcpHandler）

在 `2025-03-26` 规范时期，Cloudflare 等边缘平台不得不将远程 MCP 服务端绑定在有状态协调层之上，因为任意一次工具调用都可能依赖前序 `initialize` 建立的内存状态或独立 `GET` SSE 通道（`[E-10]`）。

在 `2026-07-28` 无状态核心规范落地后，Cloudflare `Agents SDK` 中的 `createMcpHandler`（位于 `agents/mcp/server`）从实验特性正式转正（`[E-10]`）。其核心设计极简：针对每一条入站 HTTP 请求，Workers 运行时都会独立实例化一个全新的 `McpServer` 对象，执行完当前工具调用后即刻随请求结束而销毁（`[E-10]`）。

由于不再依赖跨请求的进程内状态或 `Mcp-Session-Id` 绑定，无状态 MCP 服务可直接部署在标准 Workers 与轮询负载均衡器之后（`[E-10]`）。同时，`createMcpHandler` 原生兼容 `server/discover`，使 `codex` 等双模客户端无需定制即可完成发现与调用（`[E-07]`，`[E-10]`）。

在工程代价上，这种“每请求全新实例化”模型要求工具实现保持严格的幂等性与外部化状态管理：所有跨调用必须保留的业务数据、鉴权令牌或中间缓存，都必须显式写入请求参数、`_meta` 或外部存储，绝不能依赖全局变量或内存单例在多次调用间隐式传递（`[E-09]`，`[E-10]`）。

换言之，`createMcpHandler` 用单请求对象构造开销换取了边缘集群的无状态化：运维团队无需配置粘性负载均衡，也不必在缩容时担心长连接雪崩（`[E-10]`）。但该模型并非零代价——若工具注册了数十个复杂的 Zod/JSON Schema，或在请求处理函数内部而非 Isolate 模块顶层重复执行 Schema 编译、客户端 SDK 初始化与 JWKS 公钥拉取，每次请求都会重复支付这部分冷启动与 CPU 延迟。

### 3.2 长程会话与可恢复流何时必须下沉至 Durable Objects（Agents SDK / Project Think）

无状态 Workers 并非银弹。当工具调用涉及多轮长程任务规划、需要跨请求持久化推理状态，或者必须在客户端断线后继续后台执行并在重连时恢复事件流时，纯无状态实例会在请求超时或断开后丢失全部执行上下文（`[E-11]`）。

针对这类场景，Cloudflare 在 2026 Agents Week 披露的 `Agents SDK` 与 `Project Think` 提供了明确的状态下沉路径：将需要长期存活的 Agent 实例锚定在单实例全局唯一的 **Durable Objects** 上，并利用内置的 **SQLite** 存储实现确定性会话持久化与**可恢复流（Resumable Streams）**（`[E-11]`）。

对应到 `2026-07-28` 协议层，长期的事件订阅与服务端主动推送不再混杂在普通工具请求的临时通道中，而是被显式剥离至专门的 `subscriptions/listen` 机制（`[E-09]`）。

架构师因此获得了一道清晰的决策边界：绝大多数无状态查询、转换与单步 API 封装留在轻量的 `createMcpHandler` 中，享受全球边缘低冷启动与水平扩展能力；只有真正需要状态机的长程编排才按需接入 Durable Objects，避免为全量请求支付状态同步成本（`[E-10]`，`[E-11]`）。

### 3.3 边缘零改造注入 WebMCP：用结构化契约替代截图与 DOM 猜测

当交互对象从后端 API 转向既有 Web 应用时，传统浏览器自动化 Agent 面临极其脆弱的执行回路：模型不断截取网页屏幕或拉取庞大 DOM 树，猜测按钮坐标与表单结构，一旦页面改版或异步渲染延迟便全盘失效（`[E-12]`）。

Cloudflare 于 `2026-08-06` 推出的 `WebMCP` 开发者预览，通过反向代理边缘能力给出了一条截然不同的路径：网站管理员只需在 Cloudflare Dashboard 的 `Agent Readiness > WebMCP` 中开启单一开关，边缘节点便会在返回给浏览器的 HTML 响应中自动注入标准化脚本（`[E-12]`）。

该注入脚本无需修改源站一行后端代码，即可直接在浏览器侧向本地或扩展程序中的 AI Agent 暴露结构化的网站工具契约（如 Content Credentials 校验或 Site MCP Server 接口）（`[E-12]`）。

由于工具直接运行在用户当前打开的浏览器标签页上下文中，它天然复用了用户已登录的 Cookie 与前端状态，既无需额外搭建远程 MCP 服务端，也彻底淘汰了高延迟、高 Token 消耗的截图+DOM 猜测循环（`[E-12]`）。

在 2026 Agents Week 披露的 `Agentic Internet` 拼图中，`WebMCP` 与无服务器浏览器环境 `Browser Run` 形成互补（`[E-11]`，`[E-12]`）：未启用 `WebMCP` 的站点由云端沙箱渲染交互；已开启 `WebMCP` 的站点则直接输出结构化工具契约，绕开视觉坐标定位。

当然，WebMCP 的适用边界同样明确：它受限于浏览器同源策略与用户当前页面会话，适合面向一方既有 Web 页面的交互增强，而非跨系统的后台批处理。

---

## §4 零信任网关如何治理 Shadow MCP，以及哪些代理行为会误杀长耗时调用

当开发者与业务员工大量在本地客户端配置第三方远程 MCP 服务时，企业安全团队面临一个棘手的盲区——**Shadow MCP（影子 MCP）**（`[E-13]`）。由于 MCP 流量通常封装在标准 HTTPS 载荷的 JSON-RPC 消息体中，传统防火墙仅凭域名和端口无法区分普通 Web API 访问与正在外泄内部代码的 AI 工具调用。

### 4.1 头部镜像驱动的 L7 启发式检测与 MCP Portal 收口

为解决流量不可见问题，`2026-07-28` 规范要求客户端将关键协议元数据从 JSON Body 镜像至标准 HTTP 请求头中，包括 `MCP-Protocol-Version`、`Mcp-Method` 与 `Mcp-Name`（`[E-09]`）。这一看似微小的协议改动，直接重塑了企业零信任网关的检测性能。

Cloudflare Gateway 在 `2026-08-14` 披露的检测架构结合 TLS 解析与协议启发式规则（重点匹配 `MCP-Protocol-Version` 头与 JSON-RPC 特征），暴露了 `experimental.is_mcp == true` 选择器（`[E-13]`）。网关无需全量缓冲流式正文，即可在 L7 精准识别 MCP 流量（`[E-09]`，`[E-13]`）。

识别出非受控 Shadow MCP 直连后，策略可将其阻断或收口至受 Access 认证与 DLP 保护的 **MCP Server Portals**（`[E-13]`）。对 `codex` 等双模客户端，企业可在网关统一审计 `Mcp-Method` 与 `Mcp-Name`，无需侵入本地 `stdio` 进程（`[E-09]`，`[E-13]`）。

对于尚未升级至 `2026-07-28` 的存量客户端，由于其仍可能缺少部分自定义方法头，网关层需保留针对 `MCP-Protocol-Version` 与 JSON-RPC 特征的启发式兜底识别，并在策略过渡期内对未携带版本头的遗留流量实施渐进式审计告警而非一刀切阻断（`[E-13]`）。

此外，Gateway 的 L7 启发式检测依赖对出站流量的 TLS 解密审视（`[E-13]`）。若本地 CLI 或桌面 MCP 客户端启用了强制证书固定（Certificate Pinning），网关代理的中间人证书校验会直接失败或被迫绕过，导致 `experimental.is_mcp` 检测失效，此时需辅以终端侧 MDM 配置白名单与 MCP Portal 强制路由策略兜底。

### 4.2 私有内网访问边界：Cloudflare Mesh 与 Workers VPC

除了治理员工向外访问第三方 MCP，企业自建的边缘无状态 MCP 服务（如运行在 Workers 上的 `createMcpHandler`）往往需要安全地读写位于企业内网或私有云 VPC 中的数据库与内部微服务。

在 `2026` Agents Week 架构拼图中，Cloudflare 通过 **Cloudflare Mesh** 与 **Workers VPC** 提供了无公网暴露面的私有互联通道（`[E-11]`）。边缘 Workers 中的工具实现可以通过标准绑定接口 `env.MESH.fetch()` 直接穿透私有网格路由至内网资源（`[E-11]`）。

这使得“无状态计算在边缘全球分布、核心敏感数据留在私有内网、控制面鉴权收口在 Gateway/Portal”的三层分离拓扑得以完整闭环。相比传统 VPN 打通或公网 IP 白名单模式，服务网格将网络可达性收敛到 Worker 绑定粒度，降低了横向移动风险（`[E-11]`，`[E-13]`）。

| 治理面 / 失效边界 | 触发条件与协议依据 | 系统表现与影响 | 工程治理 / 排查准则 |
| --- | --- | --- | --- |
| **Shadow MCP 出站直连** | 员工直连未纳管远程 MCP（`[E-13]`） | TLS 流量缺乏头部审视时无法区分普通 API | Gateway 凭 `MCP-Protocol-Version` 启发式识别并收口至 Portal（`[E-09]`, `[E-13]`） |
| **私有内网资源访问** | 边缘 Workers 需读写内网库或微服务（`[E-11]`） | 公网暴露面大、传统 IP 白名单难维护 | 通过 Cloudflare Mesh（`env.MESH.fetch()`）与 Workers VPC 穿透（`[E-11]`） |
| **代理缓冲或过早断流** | 反向代理开启响应缓冲或 Read Timeout 过短（`[E-09]`） | 流关闭被判定为客户端取消，任务被强制中止（`[E-07]`） | 对 MCP 路由禁用响应缓冲，流式超时须覆盖最长工具耗时 |
| **`2025` 会话漂移 (`404`)** | `pi-mono` 等有状态客户端直连无状态集群（`[E-02]`） | 轮询漂移致 `SessionExpired404`，`codex` 不重试直接失败（`[E-08]`） | 升级前开启会话亲和，或将有状态会话下沉至 Durable Objects（`[E-10]`, `[E-11]`） |
| **`server/discover` 非 404/405 拦截** | 网关返回 `302` 登录跳转或 `403` 拦截页（`[E-07]`） | `HttpRedirectPolicy::Stop` 禁重定向，重试 2 次后失败（`[E-08]`） | 认证失败返回标准 JSON/状态码，避免返回 HTML 重定向页 |
| **Workers `fetch` 绑定错误** | 边缘 Worker 内以 `this.fetch(...)` 发起调用（`[E-02]`） | 运行时直接抛出 `"Illegal invocation"` 异常 | 始终以无 receiver 包装 `(input, init) => fetch(input, init)` 调用（`[E-02]`） |

> **表 2**：边缘零信任治理、私有网格通道与四类典型失效边界对照（依据 `E-02`、`E-07`–`E-09`、`E-11`、`E-13`）。

### 4.3 失效边界与生产排查清单（404 粘性失效、代理缓冲与断流误杀）

尽管无状态 MCP 与边缘网关在扩展性与可观测性上优势明显，但在混用两代协议或配置反向代理时，以下四类真实失效边界极易引发线上故障：

1. **代理层响应缓冲或过早超时截断 SSE（误杀长耗时调用）**：
   在 `2026-07-28` 规范下，关闭响应流即等于取消请求（`[E-07]`，`[E-09]`）。若网关或 Nginx 开启响应缓冲导致首字节超时，或空闲 Read Timeout 短于工具执行时间而主动断开 SSE，服务端会误判为客户端取消并强行中止任务。**排查准则**：禁用 MCP 路由的响应缓冲，并将流式超时调高至覆盖最长工具执行窗口。
2. **向无状态集群发送 `2025` 有状态请求（`404` 会话失效）**：
   `pi-mono` 等客户端直连无状态集群时，轮询漂移致 `Mcp-Session-Id` 失效并触发 `404`（`[E-02]`，`[E-07]`）。如 `codex` 所示，`SessionExpired404` 不退避重试而是直接失败（`[E-08]`）。**排查**：开启会话亲和或迁至 DO。
3. **旧版服务端对 `server/discover` 返回重定向或 403**：
   `codex` 仅对非 JSON 的 `404`/`405` 原地降级为 `METHOD_NOT_FOUND`，且禁止重定向（`[E-07]`）。若网关返回 `302` 跳转或 `403` 页，探测在 2 次握手重试后失败（`[E-08]`）。**排查**：认证失败返回标准状态码。
4. **Workers 环境未剥离 `fetch` 的 Receiver 绑定**：
   在边缘 Worker 中封装 MCP 客户端调用下游时，若沿用 `this.fetch(...)` 调用全局 `fetch`，运行时会立即抛出 `"Illegal invocation"`（`[E-02]`）。**排查**：始终以 `(input, init) => fetch(input, init)` 发起调用。

上述四条边界在排查时的共同原则是“先定界协议代际，再核查中间层行为”：确认客户端处于 `Legacy`、`V20260728` 还是 `DiscoverLocalStdio` 状态（`[E-04]`），再对照 `streamable_http_retry.rs` 的重试白名单判断故障究竟源于握手期瞬态抖动、会话过期快速失败，还是代理层误截断了 SSE 响应流（`[E-07]`，`[E-08]`）。

---

## 总结与重点回溯

MCP 从单机 `stdio` 走向边缘无状态 `Streamable HTTP` 与 `WebMCP`，本质上是“状态归属权”与“控制面边界”的重构。`2026-07-28` 规范移除 `Mcp-Session-Id` 粘性，以请求级 `_meta`、HTTP 头部镜像和断流即取消释放边缘水平扩展力，并让网关无需解包正文即可治理 Shadow MCP。

在实际工程落地中，架构师不应盲目追求“全量无状态”或“全量长连接”，而应依据工具的状态局部性、耗时特征与客户端兼容代际进行分层拆解：短平快工具交由 Workers `createMcpHandler`，长程编排与可恢复流下沉至 Durable Objects，既有网页交互由边缘注入的 WebMCP 零改造承接。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 本地 `stdio` 耦合进程树清理与重握手重启代价 | 依赖 OS 进程组 (`-pid`) 与 8 MiB 帧上限；探测失败须 kill 重启，无法水平扩展 | §1.1 / §1.2 | 图 1 / `E-01`, `E-05`, `E-06` |
| `2025` 有状态 HTTP 的粘性与重连债务 | 依赖 `Mcp-Session-Id`、独立 `GET` SSE（`Last-Event-ID` 重连 5 次）与 `DELETE`；Workers 须去 `fetch` receiver | §2.1 | 图 2 / 表 1 / `E-02`, `E-03` |
| `2026-07-28` 双模兼容、快速失败与断流取消 | `server/discover` 禁重定向且 404/405 原地降级；仅握手期 `[250ms, 1000ms]` 重试；关闭流即取消 | §2.2 | 图 2 / 表 1 / `E-04`, `E-07`, `E-08`, `E-09` |
| 无状态 `createMcpHandler` vs Durable Objects 分工 | 无跨步内存依赖时用 Workers 轮询扩展；长程状态与 `subscriptions/listen` 须下沉 DO + SQLite | §3.1 / §3.2 | 图 3 / `E-09`, `E-10`, `E-11` |
| WebMCP 浏览器工具面替代 DOM 猜测 | 边缘单开关零改造注入站点脚本；受限于用户当前浏览器会话与同源上下文 | §3.3 | 图 1 / 图 3 / `E-12` |
| Shadow MCP 网关治理与代理误杀边界 | Gateway 凭 `MCP-Protocol-Version` 等镜像头暴露 `experimental.is_mcp` 收口至 Portal；代理禁缓冲防断流误杀 | §4.1 / §4.3 | 图 1 / `E-09`, `E-11`, `E-13` |

---

## 参考资料

- `[E-01]` `badlogic/pi-mono` (`1402973a9dbe8c627341e04c9744c54953e285ca`), `packages/mcp/src/transports/stdio.ts:L17-L41,L90-L120` — `StdioTransport` 进程组隔离与退出清理逻辑。
- `[E-02]` `badlogic/pi-mono` (`1402973a9dbe8c627341e04c9744c54953e285ca`), `packages/mcp/src/transports/streamable-http.ts:L194-L285` — `StreamableHttpTransport` `2025` 有状态会话、Workers `fetch` 无 receiver 规避、`GET` SSE 与 `DELETE` 注销。
- `[E-03]` `badlogic/pi-mono` (`1402973a9dbe8c627341e04c9744c54953e285ca`), `packages/mcp/src/transports/streamable-http.ts:L319-L420` — `Mcp-Session-Id` 头部注入与 `Last-Event-ID` 指数退避重连。
- `[E-04]` `openai/codex` (`42248f5ef988883cebce298c2279ce22cb536726`), `codex-rs/rmcp-client/src/protocol_mode.rs:L8-L54` — `McpProtocolMode` 双代协议状态机与 `CODEX_MCP_PROTOCOL_VERSION` 门控。
- `[E-05]` `openai/codex` (`42248f5ef988883cebce298c2279ce22cb536726`), `codex-rs/rmcp-client/src/bounded_stdio_transport.rs:L25-L149` — `MAX_MCP_STDIO_LINE_BYTES` (8 MiB) 上限、写互斥锁与 `into_legacy_pipes` 移交。
- `[E-06]` `openai/codex` (`42248f5ef988883cebce298c2279ce22cb536726`), `codex-rs/rmcp-client/src/local_stdio_transport.rs:L45-L138,L178-L196`, `stdio_handshake.rs:L18-L60`, `rmcp_client.rs:L1644-L1709` — 本地 `stdio` `server/discover` 3 秒探测与 `restart_mode` 进程重启重握手。
- `[E-07]` `openai/codex` (`42248f5ef988883cebce298c2279ce22cb536726`), `codex-rs/rmcp-client/src/http_client_adapter.rs:L149-L219,L296-L374,L472-L599` — `StreamableHttpClientAdapter` 双模适配、404/405 原地降级与 `event_stream_cancellations` 断流取消。
- `[E-08]` `openai/codex` (`42248f5ef988883cebce298c2279ce22cb536726`), `codex-rs/rmcp-client/src/streamable_http_retry.rs:L24-L41,L83-L185` — `STREAMABLE_HTTP_RETRY_DELAYS_MS = [250, 1_000]` 握手重试边界与 `Stdio`/`404` 不重试策略。
- `[E-09]` MCP Official Specification (`2026-07-28` & `2025-03-26`), `https://modelcontextprotocol.io/specification/2026-07-28` 与 `https://modelcontextprotocol.io/specification/2025-03-26` — 无状态核心、`params._meta`、HTTP 头部镜像、断流取消与 `subscriptions/listen`。
- `[E-10]` Cloudflare Blog, `https://blog.cloudflare.com/the-next-generation-of-mcp/` — `createMcpHandler` 无状态 Workers 实例化与 `server/discover` 向后兼容。
- `[E-11]` Cloudflare Blog, `https://blog.cloudflare.com/agents-week-2026-in-review/` — `Agents SDK` / `Project Think` (Durable Objects + SQLite + 可恢复流) 与 `Cloudflare Mesh` (`env.MESH.fetch()`)。
- `[E-12]` Cloudflare Blog, `https://blog.cloudflare.com/webmcp/` (Published: `2026-08-06`) — `WebMCP` 边缘单开关零改造注入与浏览器侧结构化工具暴露。
- `[E-13]` Cloudflare Blog, `https://blog.cloudflare.com/how-cloudflare-detects-mcp-traffic-and-helps-secure-it/` (Published: `2026-08-14`) — `experimental.is_mcp == true` 协议启发式检测与 `MCP Server Portals` Shadow MCP 治理。
