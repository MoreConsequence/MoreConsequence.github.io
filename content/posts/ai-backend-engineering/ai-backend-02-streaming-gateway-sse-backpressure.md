---
title: "大模型流式网关与 SSE 背压原理解析"
description: "解析大语言模型流式推理下的网关长连接膨胀、proxy_buffering 与 Nagle 延迟陷阱。基于 WHATWG SSE 规范与 RFC 9112/9113，拆解 TCP 滑窗与 Envoy 水位线背压链、Higress ai-proxy Wasm 半包解析、HTTP/2 RST_STREAM 级联取消 vLLM KV Cache，以及两阶段 TPM 限流与无泄漏 Go 网关实现。"
publishedAt: "2026-06-12"
updatedAt: "2026-12-07"
tags: ["AI后端工程", "AI网关", "SSE", "背压流控", "级联取消", "vLLM", "Higress", "Envoy"]
category: "AI后端工程"
series: "面向后端工程师的 AI 架构与工程实战"
draft: false
featured: true
---

# 大模型流式网关与 SSE 背压原理解析

**TL;DR：** 传统微服务网关建立在短平快 RPC 假设之上：请求在 $10 \sim 50\text{ms}$ 内完成，连接池每秒可周转上万次。大语言模型（LLM）的自回归生成将单次请求拉长至 $15 \sim 60\text{s}$，连接持有时间暴涨上千倍，导致传统网关面临连接池耗尽、`proxy_buffering` 阻断首字输出，以及客户端断连后 GPU 继续空转的“幽灵推理”问题。

生产级 AI 流式网关需要完成三项核心改造：

1. **无缓冲流式透传**：基于 **Server-Sent Events（WHATWG HTML Standard）** 与 HTTP/1.1 分块传输（RFC 9112）或 HTTP/2 多路复用（RFC 9113），配合 `X-Accel-Buffering: no`、`TCP_NODELAY` 与 `http.Flusher` 实现毫秒级首字吐出；
2. **全链路级联取消**：网关监听客户端 TCP FIN/RST 或 `AbortSignal`，通过 HTTP/2 `RST_STREAM` 或 gRPC 取消帧向后传递，触发 vLLM 释放 PagedAttention KV Cache；
3. **响应式背压与双重漏桶**：结合 Linux TCP 滑动窗口与 Envoy 高低水位线抑制慢客户端内存积压，并通过两阶段预扣（Pre-flight TPM）防止长上下文请求击穿显存。

## 前言

传统微服务网关建立在短请求、快周转的 RPC 假设上：一次调用在几十毫秒内结束，连接池每秒可以复用上万次。LLM 的自回归生成把单次请求拉长到几十秒，连接持有时间放大了三个数量级，原本被隐藏的缓冲、线程与生命周期问题同时暴露。

流式网关因此不能再被当作报文转发器。它必须同时守住三条不变量：首字必须无缓冲吐出；下游断连必须在一跳内传导为上游取消；慢客户端造成的积压必须有界。下文从这组约束出发，拆解协议选型、级联取消、反向背压与两阶段限流。

> **核心命题卡**
> - **核心问题**：当单次请求从毫秒级 RPC 变成数十秒的长连接，网关如何避免连接池耗尽、首字被缓冲、断连后 GPU 空转与慢客户端内存无限堆积？
> - **核心判断**：流式网关的本质不是“把字节转发出去”，而是维护三条跨层不变量——无缓冲透传、取消逆流、积压有界；任何一条失守，都会以 OOM、504 或 GPU 空转的形式在其他层爆发。
> - **适用边界**：面向文本/多模态 Token 流的 HTTP 网关与推理接入层；纯离线批处理、短请求 RPC 或无需中途取消的场景不必引入全部流式机制。
> - **跳读索引**：长连接瓶颈 → §1；传输层选型 → §2；级联取消 → §3；反向背压 → §4；TPM 限流 → §5；Go 参考实现 → §6；运维收口 → §7；判据反查 → 文末。

> [!NOTE] 架构定位
> 本文属于 **《面向后端工程师的 AI 架构与工程实战》** 系列，对应**第一层：协议接入与流式传输层**。全景架构与分层因果详见总纲：[《面向后端工程师的 AI 架构总纲》](/writing/ai-backend-00-architecture-blueprint)。

---

## §1 长连接把短 RPC 假设放大，四类结构性瓶颈同时爆发

### 1.1 利特尔法则：驻留时间放大百倍，连接池被长连接吃光

系统并发连接数遵循利特尔法则（Little's Law）：

$$L = \lambda \cdot W$$

其中 $L$ 为活跃并发连接数，$\lambda$ 为请求到达率（QPS），$W$ 为请求平均驻留时间。下面用一组对照算例说明量级差异，不代表任意线上集群的绝对值：

- **传统微服务场景**：$\lambda = 10,000\text{ QPS}$，平均耗时 $W = 20\text{ms} = 0.02\text{s}$，活跃连接仅 $L = 200$。
- **大模型流式场景**：$\lambda = 1,000\text{ QPS}$，平均耗时 $W = 30\text{s}$（首字 $500\text{ms}$ + 生成 $600\text{ Tokens}$），活跃长连接达到 $L = 30,000$，持有量放大 150 倍。

在基于有限 Worker 线程池或固定连接池的传统网关中，长连接会迅速占满所有线程与文件描述符（FD），导致鉴权、配置查询等轻量请求全线排队，触发级联 `504 Gateway Timeout`。

### 1.2 缓冲与 Nagle：小于缓冲区的小包被截留，首字退化成整段

未针对 AI 流式调优的反向代理（如默认配置的 Nginx）会开启 `proxy_buffering on;`。模型每 $20 \sim 50\text{ms}$ 输出一个数十字节的 Token 分片，但小于默认的 `proxy_buffer_size`（4KB/8KB），因此被代理静默截留在内存中，直到攒满缓冲区或遇到 EOF 才一次性下发。

同时，Linux 内核默认启用 TCP Nagle 算法，会合并连续发送的小数据包以填满 MSS，进一步拖慢单个 Token 的网络发出时机。因此流式链路必须在应用层注入 `X-Accel-Buffering: no`，并在网关 Socket 上显式开启 `TCP_NODELAY`。

### 1.3 幽灵推理：下游已断，GPU 仍在自回归烧显存

在网页或移动端交互中，用户经常在模型输出前几行后点击“停止生成”、刷新页面或切入后台断网。浏览器会通过 `AbortController` 关闭 TCP 连接，但若传统网关未实现向后级联取消，上游 vLLM 引擎仍会继续执行剩余自回归步，锁死 PagedAttention 物理显存块直至 `max_tokens`。

![传统网关幽灵推理与 GPU 显存盗窃时序](../../../public/images/streaming-gateway-zombie-inference-drain.svg)

> **图 1**：下游连接已关闭，取消信号若未逆流，vLLM 仍会把剩余 Token 生成完并锁住 PagedAttention 显存块。

在缺乏级联取消的集群中，用户中途取消并不是小概率事件。若按 20%~40% 的取消率做建模估算，这部分 GPU 算力与 KV Cache 显存会消耗在已无下游消费的“幽灵请求”上；真实比例取决于产品形态与交互设计，不能当作固定常数。

### 1.4 慢客户端：接收速率远低于吐词速率，无界队列堆成内存堰塞湖

当移动端处于地铁弱网或前端 JS 主线程卡顿时，客户端接收速率远低于 GPU 吐词速率。以下算例只用来说明量级，不代表任何线上集群：上游以 $120\text{ tokens/s}$（约 $240\text{ KB/s}$）推送，下游只能接收 $15\text{ KB/s}$，单连接每秒净积压 $225\text{ KB}$。

持续 $30\text{s}$，单连接积压约 $6.75\text{ MB}$；若有 5,000 路此类慢连接且采用无界内存队列，在途积压约 $33.75\text{ GB}$，足以触发 Linux OOM Killer。这一串数字的关键不是绝对值，而是“无界队列 + 速率错配 = 必然 OOM”的因果。

---

## §2 传输层选型：SSE 以标准 HTTP 语义胜出，WebSocket 的全双工反成负担

构建大模型流式网关前，需先明确三类主流传输协议的底层机制与适用边界：

- **Server-Sent Events（SSE，WHATWG HTML Standard）**：基于标准 HTTP/1.1 或 HTTP/2 的单向推流协议，采用 `text/event-stream` 文本帧，支持 `event`、`data`、`id`、`retry` 字段及浏览器原生 `EventSource` 重连，天然兼容 WAF、CDN 与 HTTP/2 多路复用。
- **Raw Chunked Transfer Encoding（RFC 9112 §7.1）**：HTTP/1.1 下的十六进制分块传输编码，无内建事件边界与重连语义，前端需自行处理分包与粘包状态机。
- **WebSocket（RFC 6455）**：基于 TCP 的全双工协议，适合端到端实时语音对讲，但用于纯文本流式输出会破坏无状态 HTTP 负载均衡，无法直接利用 HTTP/2 多路复用（RFC 8441 普及度有限），且易受企业代理阻断。

### 2.1 决策矩阵：SSE 在复用、重连与代理兼容上同时占优

| 评估维度 | Server-Sent Events (SSE) | Raw Chunked (RFC 9112) | WebSocket (RFC 6455) |
| :--- | :--- | :--- | :--- |
| **通信拓扑** | 单向推流（Server $\to$ Client） | 单向推流 | 全双工（双向通信） |
| **HTTP/2 多路复用** | **原生支持**（单 TCP 复用多流） | 原生支持 | 不支持（独立长连接） |
| **心跳与断线重连** | **内建**（`retry` + `Last-Event-ID`） | 无，需业务层自实现 | 需自行维护 Ping/Pong 与重连 |
| **网关与代理兼容性** | **极高**（标准 HTTP Header/鉴权） | 高 | 较差（需 Upgrade 握手） |
| **典型适用场景** | **大模型文本生成、思考链输出** | 内部服务流式 RPC 透传 | **实时多模态语音交互** |

> **表 1**：SSE 在标准 HTTP 语义、代理兼容与内建重连三项上同时占优；WebSocket 的全双工只在双向实时场景才值得付出握手与代理成本。

### 2.2 合规 SSE 响应：禁用缓存与代理缓冲，事件以空行收尾

合法的 SSE 响应必须禁用缓存与代理缓冲，每条事件以两个连续换行 `\n\n` 结束，以冒号 `:` 开头的行为注释保活帧（前端解析器会自动忽略）：

```http
# 不变量：禁用缓存与代理缓冲，响应头一旦发出即进入流式模式
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

```text
# 不变量：每条事件以空行结束；冒号开头为注释保活帧，解析器不会推送给业务
: ping

id: msg_1024_01
event: delta
data: {"content": "你好", "index": 0}

data: [DONE]
```

---

## §3 级联取消：把客户端断连在首个 RTT 内变成推理引擎的释放信号

要消除幽灵推理，网关必须在检测到下游断连的**首个 RTT 内**，将取消信号逆流传导至推理引擎调度器。

### 3.1 全链路时序：FIN/RST → RST_STREAM → abort → 回收 Block

![AI 流式网关级联取消（Cascading Cancel）与显存即刻自愈时序](../../../public/images/streaming-gateway-cascading-cancel-sequence.svg)

> **图 2**：级联取消的完整链路——客户端 FIN/RST 触发网关 Context 取消，HTTP/2 RST_STREAM 传到引擎，最终由调度器 abort 并回收显存块。

### 3.2 网关层断连检测：内核事件、Go Context 与 Envoy Reset 三条通道

不同技术栈的网关在事件循环中捕获客户端断连的方式如下：

- **Linux 内核（epoll）**：对端关闭 Socket 发送 FIN 时触发 `EPOLLRDHUP`（Linux 2.6.17+）；收到 RST 或连接异常时触发 `EPOLLERR` / `EPOLLHUP`。
- **Go `net/http`**：连接管理器在 read EOF 后自动关闭 `req.Context().Done()`，若上游请求复用同一 `ctx`，`http.Transport` 会向支持 HTTP/2 的上游发送 `RST_STREAM` 帧。
- **Envoy 数据面**：HTTP Connection Manager（HCM）捕获 Downstream Reset 后，在 `Http::StreamFilter` 触发流销毁回调并立即向上游发送 HTTP/2 `RST_STREAM`。线上 Prometheus 需监控 `downstream_rq_rx_reset` 与 `upstream_rq_tx_reset` 的比值，健康状态下两者应接近 `1:1`；若上游重置数明显偏低，说明存在取消链路泄漏。
- **Node.js 网关**：通过监听 `req.on("close")` 触发 `AbortController.abort()`，将 `signal` 透传至上游推理请求：

```typescript
// 不变量：只取消尚未正常结束的响应；已写完的流不得误触发 abort
import http from "node:http";

const server = http.createServer(async (req, res) => {
  if (req.url !== "/v1/chat/completions" || req.method !== "POST") return;

  // 为当前流式请求创建独立的取消控制器
  const abortController = new AbortController();
  req.on("close", () => {
    // 仅在响应尚未正常结束时触发级联取消
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no", // 禁止下游 Nginx 缓冲
  });

  try {
    const vllmStream = await callVllmInferenceEngine(req, abortController.signal);
    for await (const chunk of vllmStream) {
      if (abortController.signal.aborted) break;
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    if (!abortController.signal.aborted) {
      res.write("data: [DONE]\n\n");
    }
  } finally {
    res.end();
  }
});
```

### 3.3 引擎侧中止：CancelledError 与 is_cancelled 都必须归还显存块

![vLLM 内部级联中止与显存物理块自愈回收架构](../../../public/images/vllm-cascading-abort-memory-reclaim.svg)

> **图 3**：引擎侧感知取消的两条路径（CancelledError 与 context.is_cancelled）最终都收敛到移出 Running 队列并归还物理块。

无论上游采用 HTTP/2 还是 gRPC，推理引擎均在事件循环中感知取消状态并立即归还显存块：

```python
# 不变量：无论取消从 HTTP/2 还是 gRPC 到达，都必须把请求移出调度队列并归还显存块
# 方式 A：vLLM AsyncLLMEngine 监听 HTTP/2 连接关闭引发的 CancelledError
async def generate(self, prompt, request_id):
    try:
        async for output in self.engine.generate(prompt, request_id):
            yield output
    except asyncio.CancelledError:
        # 收到网关 RST_STREAM 后立即从调度队列移除并释放 PagedAttention 显存块
        await self.engine.abort(request_id)
        raise

# 方式 B：gRPC 推理服务端轮询 context.is_cancelled()
async def generate_stream(request, context):
    seq_id = scheduler.add_request(request)
    try:
        while not scheduler.is_finished(seq_id):
            if context.is_cancelled():
                scheduler.abort_request(seq_id)  # 立即移出 Running 队列并释放 Block
                break
            yield await scheduler.step(seq_id)
    finally:
        scheduler.cleanup(seq_id)
```

**建模效益估算（Modeled Assumption）**：在并发 500、最大生成长度 2048 Tokens 的集群中，假设 30% 的请求（150 路）在生成第 200 个 Token 时被用户中止。若网关在 5ms 内完成级联取消，理想模型下可省去剩余 $1848 \times 150 \approx 27.7$ 万次前向传播。

按该模型的显存口径，还能提前释放约 6.8 GB KV Cache；实际数值随隐藏层维度、batch 配置与调度策略变化，这里只用于说明取消链路的价值量级。

---

## §4 反向背压：内核窗口、Envoy 水位线与 Wasm 半包解析的三级防线

### 4.1 内核防线：Zero Window 与 EAGAIN 是应用层能感知的物理信号

速率错配的第一道物理防线位于内核协议栈。Linux 为每个 TCP 连接维护发送缓冲区（`SO_SNDBUF`）和接收缓冲区（`SO_RCVBUF`），由 `/proc/sys/net/ipv4/tcp_wmem` 动态调节。当慢客户端应用层消费停滞时，其内核 `SO_RCVBUF` 填满并在 ACK 报文中通告 `Window Size = 0`（Zero Window）。

网关内核收到 `win=0` 后启动 Zero Window Probe 并暂停发送，导致网关自身的 `SO_SNDBUF` 迅速占满；此时非阻塞 `write()` 系统调用返回 `-1` 并置 `errno = EAGAIN`（或 `EWOULDBLOCK`）。这是内核向应用层发出的物理背压信号。

### 4.2 Envoy 水位线：高 64KB 停读、低 16KB 恢复，形成滞后环

如果网关在遇到 `EAGAIN` 后仍把上游数据无限压入用户态队列，内核背压就会失效。Envoy 通过**高低水位线缓冲区**将背压传导至上游推理节点：

![AI 流式网关慢客户端反向背压（Reactive Backpressure）架构](../../../public/images/streaming-gateway-reactive-backpressure-flow.svg)

> **图 4**：内核 Zero Window 把压力传回网关，Envoy 高低水位线再把压力传回上游，形成一条不会在用户态无限堆积的反向背压链。

- **高水位线（High Watermark，如 64KB）**：待发送队列积压超过阈值时，Envoy 暂停上游 Socket 的读事件监听，并停止向 HTTP/2 上游发送 `WINDOW_UPDATE` 帧，迫使 GPU 推理连接暂停推送。
- **低水位线（Low Watermark，如 16KB）**：待下游消费使缓冲区回落至低水位后，恢复读取上游并补发 `WINDOW_UPDATE`。设置 64KB 与 16KB 的差值形成**滞后环（Hysteresis Loop）**，可避免队列在单一阈值附近反复抖动触发暂停与恢复。
- **写超时熔断**：若阻塞持续超过阈值（如 $10\text{s}$），判定为死连接并主动断开，同时触发级联取消。

生产环境严禁使用默认无界缓冲，需在 Envoy `HttpConnectionManager` 中显式约束单连接与单流窗口上限：

```yaml
# 不变量：单连接与单流缓冲都必须有硬上限；长超时只给生成，不给空闲读
# Envoy 生产级流式背压与空闲超时配置
static_resources:
  listeners:
  - name: ai_gateway_ingress
    address:
      socket_address: { address: 0.0.0.0, port_value: 443 }
    per_connection_buffer_limit_bytes: 131072 # 单连接硬上限 128KB，防慢客户端 OOM
    filter_chains:
    - filters:
      - name: envoy.filters.network.http_connection_manager
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
          stat_prefix: ai_ingress
          http2_protocol_options:
            initial_stream_window_size: 65536     # 单流初始流控窗口 64KB
            initial_connection_window_size: 1048576
            max_concurrent_streams: 2000
          route_config:
            name: ai_routes
            virtual_hosts:
            - name: model_serving
              domains: ["*"]
              routes:
              - match: { prefix: "/v1/chat/completions" }
                route:
                  cluster: vllm_backend_cluster
                  timeout: 300s     # 允许长文本流式生成最长 5 分钟
                  idle_timeout: 15s # 超过 15s 无新 Token 产生即判定卡死切断
```

### 4.3 Higress Wasm：宿主到 Wasm 是单次拷贝，SSE 必须按 `\n\n` 切帧

在 Alibaba Higress 的 Envoy Wasm 架构中，`ai-proxy` 插件通过三个核心生命周期钩子处理流式响应：`OnHttpResponseHeaders`（注入防缓冲响应头）、`OnHttpResponseBody`（增量解析 SSE 与统计 Token）、`OnStreamDone`（结算用量与感知取消）。

需要纠正一个常见误解：`proxywasm.GetHttpResponseBody` **并非零拷贝**，而是**从 Envoy C++ 宿主内存到 Wasm 线性内存的单次拷贝（Single Host-to-Guest Copy）**。为了避免多字节 UTF-8 中文字符被 TCP MTU（如 1500B）截断导致 JSON 反序列化失败，插件使用轻量 `bytes.Buffer` 以 `\n\n` 为边界切分完整 SSE 帧：

```go
// 不变量：跨包 UTF-8 必须缓冲到 \n\n 边界再解析；已消费字节必须立即从缓冲剔除
// Higress ai-proxy 流式响应增量解析核心逻辑 (proxy-wasm-go-sdk)
func (ctx *aiProxyContext) OnHttpResponseHeaders(numHeaders int, endOfStream bool) types.Action {
	ct, err := proxywasm.GetHttpResponseHeader("content-type")
	if err == nil && bytes.Contains([]byte(ct), []byte("text/event-stream")) {
		ctx.isStreaming = true
		_ = proxywasm.ReplaceHttpResponseHeader("X-Accel-Buffering", "no")
		_ = proxywasm.ReplaceHttpResponseHeader("Cache-Control", "no-cache, no-transform")
	}
	return types.ActionContinue
}

func (ctx *aiProxyContext) OnHttpResponseBody(bodySize int, endOfStream bool) types.Action {
	if !ctx.isStreaming {
		return types.ActionContinue
	}
	// 从 Envoy 宿主内存单次拷贝当前分片至 Wasm 线性内存（非零拷贝）
	chunk, err := proxywasm.GetHttpResponseBody(0, bodySize)
	if err != nil || len(chunk) == 0 {
		return types.ActionContinue
	}

	// 追加至增量缓冲区，拼接被 TCP 分包切断的跨包 UTF-8 字符
	ctx.streamBuffer.Write(chunk)
	for {
		data := ctx.streamBuffer.Bytes()
		idx := bytes.Index(data, []byte("\n\n"))
		if idx == -1 {
			// 尚不足一个完整 SSE 帧，留待下一个网络包到达后继续拼接
			break
		}
		frame := data[:idx]
		ctx.streamBuffer.Next(idx + 2) // 及时消费已处理字节，保持缓冲有界

		if bytes.HasPrefix(frame, []byte("data: ")) {
			payload := bytes.TrimPrefix(frame, []byte("data: "))
			if bytes.Equal(payload, []byte("[DONE]")) {
				break
			}
			ctx.completionTokens++
		}
	}
	return types.ActionContinue
}
```

### 4.4 交互式沙盒：亲手对比无界缓冲与有界水位线

你可以在下方沙盒中调节上游生成速率、下游弱网带宽与水位线反压开关，直观对比无界缓冲的内存增长曲线与有界水位线的流控效果：

<div class="interactive-sandbox" data-sandbox="sse-backpressure"></div>

---

## §5 双重漏桶：RPM 管不住显存，TPM 预扣必须在取消路径上多退少补

传统网关仅按 **RPM（Requests Per Minute）** 限流，但大模型请求的硬件开销取决于 Token 吞吐量（TPM）：100 个 10 Token 短请求与 100 个 32K 长上下文请求对显存带宽的压力不在同一量级。

由于请求抵达鉴权层时输出长度未知，工业界采用**两阶段动态对齐预扣算法（Two-Phase Pre-flight Token Deduction）**：先按预估额度（如 `max_tokens` 或经验均值）进行原子预扣，待流式生成结束或提前取消后，再根据实际消耗的 Token 数向令牌桶多退少补（Reconcile）。

![AI 流式网关两阶段 Token 限流（Two-Phase TPM Limiting）架构](../../../public/images/streaming-gateway-two-phase-token-limiter.svg)

> **图 5**：TPM 限流必须在请求入口预扣、在流结束或取消时结算，否则长上下文请求会在生成中途击穿显存预算。

---

## §6 生产级 Go 网关：三个不变量——预扣必结算、取消必传导、缓冲必有界

以下代码整合了 SSE 防缓冲响应头、`http.Flusher` 实时刷出、基于 `Context` 的级联取消、完整 `\n\n` 状态机解析，以及通过 `defer` + `sync.Once` 保障在任意退出路径（正常结束、客户端取消、上游报错、下游写失败）均不会泄漏 TPM 额度的闭环：

```go
// 不变量：预扣额度必结算、下游取消必传导、SSE 帧必以空行收尾
package gateway

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
)

// TokenLimiter 定义两阶段 TPM 限流器接口
type TokenLimiter interface {
	PreDeduct(ctx context.Context, apiKey string, estimatedTokens int64) (bool, error)
	Reconcile(ctx context.Context, apiKey string, delta int64) error
}

// AIStreamingGateway 生产级流式 AI 网关核心处理器
type AIStreamingGateway struct {
	UpstreamURL  string
	HTTPClient   *http.Client
	TokenLimiter TokenLimiter
}

// ServeHTTP 处理流式推理请求并保证取消传播与额度结算无泄漏
func (gw *AIStreamingGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming unsupported by transport", http.StatusInternalServerError)
		return
	}

	apiKey := r.Header.Get("Authorization")
	ctx := r.Context()

	// 1. 第一阶段：Pre-flight TPM 预扣减
	const estimatedTokens int64 = 500
	allowed, err := gw.TokenLimiter.PreDeduct(ctx, apiKey, estimatedTokens)
	if err != nil || !allowed {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error": "TPM rate limit exceeded"}`))
		return
	}

	// 使用 sync.Once + defer 确保任意错误或取消路径均执行一次额度结算，杜绝泄漏
	var realTokensGenerated atomic.Int64
	var reconcileOnce sync.Once
	reconcileQuota := func() {
		reconcileOnce.Do(func() {
			delta := estimatedTokens - realTokensGenerated.Load()
			_ = gw.TokenLimiter.Reconcile(context.Background(), apiKey, delta)
		})
	}
	defer reconcileQuota()

	// 2. 绑定下游 ctx 至上游请求，客户端断连时自动触发上游 HTTP/2 RST_STREAM
	upstreamReq, err := http.NewRequestWithContext(ctx, http.MethodPost, gw.UpstreamURL, r.Body)
	if err != nil {
		http.Error(w, "Failed to build upstream request", http.StatusInternalServerError)
		return
	}
	upstreamReq.Header.Set("Content-Type", "application/json")
	upstreamReq.Header.Set("Accept", "text/event-stream")

	upstreamResp, err := gw.HTTPClient.Do(upstreamReq)
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return // 客户端主动取消，由 defer 归还全部预扣额度
		}
		http.Error(w, fmt.Sprintf("Upstream unreachable: %v", err), http.StatusBadGateway)
		return
	}
	defer upstreamResp.Body.Close()

	if upstreamResp.StatusCode != http.StatusOK {
		w.WriteHeader(upstreamResp.StatusCode)
		_, _ = io.Copy(w, upstreamResp.Body)
		return
	}

	// 3. 写入无缓冲 SSE 响应头并立即刷出握手包
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	// 4. 流式读取与透传主循环
	reader := NewSSEReader(upstreamResp.Body)
	for {
		// 当 ctx 取消时，http.Transport 会关闭 upstreamResp.Body，使 ReadEvent 立即返回
		if ctx.Err() != nil {
			return
		}

		event, err := reader.ReadEvent()
		if err != nil {
			return // io.EOF 或上游异常断开均由 defer 统一结算
		}

		realTokensGenerated.Add(1)
		if _, writeErr := w.Write(event.RawBytes()); writeErr != nil {
			return // 下游写失败同样触发 defer 结算并关闭 upstreamResp.Body
		}
		flusher.Flush() // 强制刷入内核发送队列，避免缓冲堆积

		if bytes.Equal(event.Data, []byte("[DONE]")) {
			return
		}
	}
}

// SSEEvent 表示单个完整的 SSE 消息帧
type SSEEvent struct {
	Event string
	ID    string
	Data  []byte
}

func (e *SSEEvent) RawBytes() []byte {
	var buf bytes.Buffer
	if e.Event != "" {
		buf.WriteString("event: " + e.Event + "\n")
	}
	if e.ID != "" {
		buf.WriteString("id: " + e.ID + "\n")
	}
	buf.WriteString("data: ")
	buf.Write(e.Data)
	buf.WriteString("\n\n")
	return buf.Bytes()
}

// SSEReader 基于 bufio.Reader 按空行边界增量解析 SSE 事件
type SSEReader struct {
	br *bufio.Reader
}

func NewSSEReader(r io.Reader) *SSEReader {
	return &SSEReader{br: bufio.NewReaderSize(r, 16*1024)}
}

// ReadEvent 读取并解析下一个完整 SSE 事件，流结束时返回 io.EOF
func (sr *SSEReader) ReadEvent() (*SSEEvent, error) {
	var ev SSEEvent
	var dataLines [][]byte
	hasFields := false

	for {
		line, err := sr.br.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimRight(line, "\r\n")
			if len(trimmed) == 0 {
				// 遇到空行，若已收集字段则构成完整事件
				if hasFields {
					ev.Data = bytes.Join(dataLines, []byte("\n"))
					return &ev, nil
				}
				continue
			}
			// 忽略以冒号开头的 SSE 注释心跳行
			if trimmed[0] == ':' {
				continue
			}
			hasFields = true
			switch {
			case bytes.HasPrefix(trimmed, []byte("event:")):
				ev.Event = string(bytes.TrimSpace(trimmed[6:]))
			case bytes.HasPrefix(trimmed, []byte("id:")):
				ev.ID = string(bytes.TrimSpace(trimmed[3:]))
			case bytes.HasPrefix(trimmed, []byte("data:")):
				dataLines = append(dataLines, bytes.TrimSpace(trimmed[5:]))
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) && hasFields {
				ev.Data = bytes.Join(dataLines, []byte("\n"))
				return &ev, nil
			}
			return nil, err
		}
	}
}
```

---

## §7 运维收口：CDN 保活、长连接再均衡与平滑排空

### 7.1 CDN 524：注释心跳重置空闲计时器

Cloudflare 等边缘代理的默认上游读超时通常为 100 秒。处理长 Prompt 时若首字延迟（TTFT）较长，网关应在等待窗口内每隔 $15\text{s}$ 下发一次合法的 SSE 注释行（WHATWG HTML Standard 规定解析器忽略以 `:` 开头的行），以重置 CDN 与移动 NAT 的空闲计时器：

```text
# 不变量：注释帧只重置空闲计时器，不产生 data 事件
: ping keep-alive

: 间隔 15s 重复一次，直到首个 Token 到达
```

### 7.2 HTTP/2 长连接：定期让客户端重连，避免新 Pod 饿死

HTTP/2 多路复用会使客户端与老 Pod 长期绑定同一条 TCP 连接；Pod 扩容后新实例无法分担存量连接流量。生产网关应通过响应头 `Keep-Alive: timeout=60, max=100` 或在 Envoy 侧配置 `max_requests_per_connection: 50`，定期触发客户端平滑重连与重新均衡。

### 7.3 平滑排空：先摘流，再给在途流式响应 60s 收尾

AI 流式连接可长达 1 分钟以上，发布重启时收到 `SIGTERM` 后需立即将 Readiness Probe 置为 `Unhealthy` 摘除新流量，保留 $60\text{s}$ 排空窗口等待在途流式响应正常结束，超时后再下发 `event: error` 并关闭连接。

---

## 总结与重点回溯

在大模型后端体系中，流式网关不再是单纯的报文转发器，而是统筹传输层无界缓冲防御、全链路取消信号传导与 GPU 显存生命周期的关键控制面。它的复杂度来自三条被长连接放大的不变量，而不是“把字节转发出去”本身。

只要任一环节把无界缓冲或断连泄漏带进链路，症状都会以 OOM、504 或 GPU 空转的形式在别处爆发。把全文判断收敛成一张反查表：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 首字无缓冲依赖 `X-Accel-Buffering: no` + `TCP_NODELAY` + `Flush` | 任一层仍开启代理缓冲或 Nagle，分片就会被截留到 EOF | §1.2、§2.2 | 表 1、WHATWG SSE、RFC 9112 |
| 下游断连必须经 Context/RST_STREAM 逆流为上游取消 | 上游必须支持 HTTP/2 或 gRPC 取消；纯轮询接口无法即时释放 | §3.1–§3.2 | 图 1、图 2 |
| 取消最终要落到调度器 abort 并归还 KV Cache | 引擎必须暴露 abort/is_cancelled；否则只能等 `max_tokens` | §3.3 | 图 3、vLLM SOSP 2023 |
| 反向背压依赖 Zero Window + Envoy 高低水位线 | 用户态队列必须有界；高水位停读、低水位恢复，避免阈值抖动 | §4.1–§4.2 | 图 4、Envoy HCM 文档 |
| SSE 解析必须按 `\n\n` 切帧并保留跨包尾字节 | 多字节 UTF-8 会被 TCP 分包切断；按 bodySize 整块反序列化会失败 | §4.3 | Higress Go 切片 |
| TPM 采用预扣 + 结算，且结算必须覆盖取消路径 | 输出长度事前未知；漏结算会让额度永久泄漏 | §5、§6 | 图 5、Go `sync.Once` 实现 |
| 长连接需注释心跳、定期重连与平滑排空 | CDN 读超时、HTTP/2 连接粘滞、发布重启都会切断在途流 | §7 | SSE 注释帧、Readiness 摘流 |

> **表 2**：流式网关的关键判据、失效边界与正文证据反查。

需要强调的边界是：文中的取消收益与慢客户端积压数字都是**建模量级**，不是线上压测结论；真实收益取决于取消率、模型并行配置与网关缓冲策略。图与代码给的是机制，不是性能承诺。

---

## 参考资料与规范出处

1. **WHATWG HTML Standard**: *Server-Sent Events (EventSource Interface)*, [https://html.spec.whatwg.org/multipage/server-sent-events.html](https://html.spec.whatwg.org/multipage/server-sent-events.html)
2. **IETF RFC 9112**: *HTTP/1.1 — Section 7.1 (Chunked Transfer Coding)*, 2022.
3. **IETF RFC 9113**: *HTTP/2 — Section 5.2 (Flow Control) & Section 6.4 (RST_STREAM)*, 2022.
4. **Kwon, W., et al. (2023)**: *Efficient Memory Management for Large Language Model Serving with PagedAttention (vLLM)*, ACM SOSP 2023.
5. **Higress & Envoy Documentation**: *Higress ai-proxy Wasm Extension & Envoy Buffer Watermarks*, [https://github.com/higress-group/higress](https://github.com/higress-group/higress), [https://www.envoyproxy.io/](https://www.envoyproxy.io/)
6. **Node.js Stream Documentation**: *Backpressure in Streams*, [https://nodejs.org/api/stream.html](https://nodejs.org/api/stream.html)
