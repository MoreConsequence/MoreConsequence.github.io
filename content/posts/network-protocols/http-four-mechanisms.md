---
title: "HTTP 复用、流式传输、断点续传与跨域"
description: "keep-alive 连接池复用、chunked 流式首字节延迟、Range 断点续接校验与 CORS 预检三件套。从协议报文到 Go 与 Node 实测源码，一次讲透四个最易出错的 HTTP 核心机制。"
publishedAt: "2026-09-14"
updatedAt: '2026-12-07'
tags: ["网络", "HTTP", "协议", "Go", "Web安全"]
draft: false
featured: false
series: "系统设计手记"
---

# HTTP 复用、流式传输、断点续传与跨域

**TL;DR：** HTTP 不只是请求响应文本，传输层与头部契约共同决定复用、延迟与安全。本文用仓库内可复现的 Go/Node 实验拆解四个机制：**连接复用**（keep-alive 连接池与服务端 `IdleTimeout`）、**分块流式**（`chunked` 与 `http.Flusher` 降低 TTFB）、**断点续传**（`Range`/`206` 与 `If-Range` 防拼接损坏）以及 **CORS 预检**（`OPTIONS 204`、凭据禁通配符与 `Vary: Origin` 防缓存投毒）。

## 前言

把 HTTP 当成“发一个请求、收一个响应”的文本协议，能跑通 demo，却解释不了线上四类高频故障：连接数莫名上涨、流式接口首字节很慢、断点续传拼出坏文件、跨域请求偶发被浏览器拦截。

这四个现象分别落在连接生命周期、响应分块、范围请求与跨域授权四个契约上。本文沿着仓库内的 Go 与 Node 实验，逐条拆开机制、失效条件与可复用的排查判据。

> **核心命题卡**
> - **核心问题**：HTTP/1.1 的连接、分块、范围与跨域四类机制，各自依赖哪些头部契约与状态边界？
> - **核心判断**：四个机制都不是“加个头就生效”，而是分别要求连接可被安全复用、分块可被及时 flush、范围可被 validator 保护、跨域响应可被缓存键隔离。
> - **适用边界**：以 HTTP/1.1 语义为主，实验运行在本地回环的单机环境；数字只代表该环境下的相对关系，不代表生产网络基准。
> - **跳读索引**：连接复用 → §1；分块流式 → §2；断点续传 → §3；CORS 预检 → §4；错误矩阵 → §5；证据卡 → §6。

---

## §1 连接复用把连接当池管理，而不是当线

HTTP/1.1 默认启用持久连接。但在高并发微服务调用中，若调用端忽略连接池生命周期管理，系统会退化为高频握手或连接泄漏。

```text
HTTP Keep-Alive 默认复用 vs 禁用复用拓扑：
[客户端 10 次请求] ----------------+
                                   |
         +-------------------------+-------------------------+
         | (默认复用 Transport)                              | (禁用复用 DisableKeepAlives)
         v                                                   v
+------------------+                               +------------------+
| TCP 握手 (SYN)   | (仅第 1 次建连)                | 每次循环重复:    |
| 请求 1 -> 响应 1 |                               | 1. TCP 三次握手  |
| 请求 2 -> 响应 2 | (复用既有 TCP 连接)           | 2. 请求 -> 响应  |
| ...              |                               | 3. TCP 四次挥手  |
| 请求 10-> 响应 10|                               |                  |
+------------------+                               +------------------+
| 总连接数: 1      |                               | 总连接数: 10     |
+------------------+                               +------------------+
# 不变量：复用下 N 次串行请求共享 1 条 TCP 连接；禁用复用则每次请求各建一条
```

> **图 1**：连接复用的收益不在单次请求更快，而在把 N 次握手与挥手摊销成 1 次；禁用复用则把连接建立成本重新摊回每次调用。

### 1.1 复用是否发生，可以用连接计数直接验证

在 `experiments/http-keepalive/keepalive_test.go` 中，测试通过 `httptest.Server` 的 `ConnState` 挂载原子计数器，验证连接建立频次：

```go
// 默认 Transport 复用验证：连续 10 次串行请求仅建 1 条 TCP 连接
func TestKeepAliveReuse(t *testing.T) {
	var conns atomic.Int32
	srv := newCountedServer(0, &conns)
	defer srv.Close()

	// 不变量：10 次串行请求若复用连接，ConnState 计数应恒为 1
	doN(t, srv.Client(), srv.URL, 10)
	if got := conns.Load(); got != 1 {
		t.Fatalf("复用下新建连接=%d，期望 1", got)
	}
	t.Logf("复用：10 请求只建 %d 连接", conns.Load())
}
```

两个致命的生产陷阱：

1. **响应体未完全读尽或未关闭**：若客户端仅调用 `resp.Body.Close()` 但未读取剩余内容（未执行 `io.Copy(io.Discard, resp.Body)`），Go 的 `net/http` 无法保证当前 TCP 连接处于干净的数据边界，只能强制销毁底层连接（`Close`）而非归还空闲池（`putIdleConn`）。
2. **服务端 `IdleTimeout` 导致的 EOF**：若服务端的空闲超时设置为 300ms，客户端若在空闲 350ms 后发起请求，旧连接恰好被服务端发送 `FIN` 包关闭。客户端若未开启重试或未正确处理空闲连接探测，就会遇到经典的 `read: connection reset by peer` 或 `EOF`。

## §2 流式响应的核心契约是首字节延迟

在处理大文件导出、大语言模型 Token 生成或大型数据管道时，等待整个 Payload 渲染完成再输出会导致首字节时间（TTFB, Time to First Byte）严重劣化。

```text
缓冲式全量输出 vs 分块流式 (Chunked) 实时输出对比：
时间轴 (ms)   0ms           100ms         200ms         300ms
            |-------------|-------------|-------------|
Buffered:   [............ 服务端计算耗时 300ms ............][发送全量 200 OK + Payload]
            TTFB = 302.9ms

Chunked:    [发送头部][chunk-0][Flush] (TTFB = 1.65ms)
                      |--------> [chunk-1][Flush]
                                 |--------> [chunk-2][Flush]
# 不变量：Buffered 的 TTFB 约等于全部计算耗时；Chunked 的 TTFB 约等于首个 chunk 生成时间
```

> **图 2**：分块流式并不缩短总计算时间，它只是把首字节从“全部完成之后”提前到“第一个 chunk 就绪之时”。

### 2.1 显式 Flush 决定首字节何时离开服务端

在 `experiments/http-chunked/chunked_test.go` 中，服务端模拟三段各 100ms 的耗时计算：

```go
// 流式分块传输：显式 Flush 立即释放头部与前序 Chunk
func chunkedHandler(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Transfer-Encoding", "chunked")
	for i := 0; i < 3; i++ {
		fmt.Fprintf(w, "chunk-%d;", i)
		flusher.Flush() // 不变量：每次 Flush 都把已写 chunk 推入套接字，TTFB 不再等待后续循环
		time.Sleep(100 * time.Millisecond)
	}
}
```

本机单次实测（`evidence/http-chunked-flush/`，本地回环，不代表生产网络）：

- **Chunked + Flusher**：客户端首字节在毫秒级即可读取，总耗时仍在 300ms 量级。
- **全量 Buffered**：客户端首字节被阻塞到约 302.9ms。

本机两者首字节相差约两个数量级；生产环境会叠加带宽、代理缓冲与网络调度，不能直接照搬这个倍数。

## §3 断点续传依赖范围状态机与 If-Range 保护

大文件下载与音视频点播依赖 HTTP 的 Range 请求机制。完整的断点续传是一个涉及客户端与服务端的严谨状态机：

```text
断点续传两段式请求流与 If-Range 强校验：
第 1 次请求:
Client  ---> GET /video.mp4 (Range: bytes=0-524287)
Server  <--- 206 Partial Content (Content-Range: bytes 0-524287/1024000, ETag: "v1")
[网络瞬断，已持久化 524288 字节]

第 2 次续接:
Client  ---> GET /video.mp4 (Range: bytes=524288-, If-Range: "v1")
            +-------------------------------------------------------+
            | 服务端核验 ETag 是否匹配:                             |
            | 1. 匹配 (未变更) -> 206 Partial Content (Content-Range) |
            | 2. 不匹配 (文件已更新) -> 200 OK (全量重传，防拼接坏块) |
            +-------------------------------------------------------+
# 不变量：续传只在 validator 未变时拼接；If-Range 失配必须降级为 200 全量
```

> **图 3**：断点续传的正确性不取决于“从哪个字节继续”，而取决于续接前 validator 是否仍指向同一份表示。

### 3.1 四个头部契约共同构成续传状态机

- **Range**：客户端声明需要的字节闭区间，格式为 `bytes=start-end` 或 `bytes=start-`。
- **206 Partial Content**：状态码必须为 206，不能返回 200。
- **Content-Range**：服务端必须回传精确格式 `bytes start-end/total`（例如 `bytes 0-99/1024000`）。
- **If-Range 保护锁**：断点续接必须附带 `If-Range: <ETag>`。若资源在续接间隙被重新部署覆盖，服务端直接拼接新旧两半会得到损坏文件；`If-Range` 失配时服务端主动降级为 `200 OK` 并返回全新的全量数据。

## §4 跨域预检把授权结果变成可缓存的协商

跨域资源共享（CORS）绝不是简单的“把 `Access-Control-Allow-Origin` 设为 `*`”。错误配置会导致认证漏洞或 CDN 缓存穿透。

```text
复杂 CORS 预检交互与 CDN Vary 隔离防护：
Browser                   Origin Server / CDN
   |                               |
   |--- 1. OPTIONS /api/data ----->| (带 Origin: https://app.example)
   |    (Access-Control-Request-Method: POST)
   |    (Access-Control-Request-Headers: x-token)
   |                               |
   |<-- 2. 204 No Content ---------| (预检放行)
   |    Access-Control-Allow-Origin: https://app.example
   |    Access-Control-Allow-Methods: GET, POST
   |    Access-Control-Allow-Headers: content-type, x-token
   |    Access-Control-Max-Age: 600
   |    Vary: Origin  <------------| [关键安全头] 告诉中间 CDN 按 Origin 隔离缓存
   |                               |
   |--- 3. POST /api/data -------->| (携带 Cookie / Authorization)
   |<-- 4. 200 OK -----------------|
   |    Access-Control-Allow-Origin: https://app.example (严格回显，绝不可用 *)
   |    Access-Control-Allow-Credentials: true
# 不变量：带凭据的响应必须显式回显 Origin，且缓存键需含 Vary: Origin
```

> **图 4**：预检把“这个源能否发这类请求”变成一次可缓存的协商；凭据与 `Vary` 决定这次协商能否被安全复用。

### 4.1 预检与凭据的三条硬约束

1. **凭据请求禁止通配符**：当客户端启用 `credentials: 'include'`（携带 Cookie 或 HTTP 认证头）时，规范规定 `Access-Control-Allow-Origin` 必须显式回显具体的请求源（如 `https://app.example`），**绝不允许使用通配符 `*`**。浏览器检测到 `*` 且凭据开启时会直接抛出安全阻断。
2. **预检缓存减少 RTT 损耗**：复杂请求每次都发起 OPTIONS 会导致网络调用翻倍。通过回传 `Access-Control-Max-Age: 600`，允许浏览器将预检授权结果缓存 10 分钟。
3. **`Vary: Origin` 防范 CDN 缓存投毒**：如果反向代理或 CDN 缓存了 `Access-Control-Allow-Origin: https://app.example` 的响应但未标记 `Vary: Origin`，后续来自 `https://malicious.example` 的请求击中 CDN 缓存将直接拿到前者的授权响应，破坏源隔离边界。

## §5 四类故障的防御矩阵

| 场景 | 错误做法 | 严重后果 | 确定性解法 |
| --- | --- | --- | --- |
| 连接复用 | 仅执行 `resp.Body.Close()` | 连接未排空，无法进入空闲池，连接数持续上涨 | 读取剩余数据 `io.Copy(io.Discard, resp.Body)` 后再关闭 |
| 流式响应 | 仅在循环末尾调用写入 | 客户端首字节延迟等于整批数据生成总耗时 | 引入 `http.Flusher`，每次写入后显式调用 `Flush()` |
| 断点续传 | 盲目按字节拼接，未传 `If-Range` | 服务端资源被覆盖后拼出损坏文件，业务静默报错 | 强制附带 `If-Range: <ETag>`，失配时重置本地下载状态 |
| 跨域凭据 | 返回 `Allow-Origin: *` 与 `Credentials: true` | 浏览器直接报 CORS 协议错误，请求被前端直接拦截 | 校验请求头 `Origin` 是否在白名单，动态回显匹配源 |
| CDN 跨域缓存 | 动态回显源但未添加 `Vary: Origin` | CDN 缓存某一个 Origin 的跨域响应并投递给其他域名 | 凡根据请求头动态计算响应头的接口，必须添加对应 `Vary` |

> **表 1**：四类机制的错误都表现为“契约被破坏”，而不是语法错误；修复点应落在各自的头部契约与状态边界上。

## §6 证据卡把结论限定在可复现范围内

| 验证项 | 运行环境与脚本路径 | 验证指标 | 结论 |
| --- | --- | --- | --- |
| 连接复用 | `experiments/http-keepalive/keepalive_test.go` | 10 请求新建连接数 | 复用下连接数=1，禁用下连接数=10 |
| 流式分块 | `experiments/http-chunked/chunked_test.go` | 首字节延迟 (TTFB) | 本机单次：Chunked 约 1.65ms，Buffered 约 302.9ms |
| 断点续传 | `experiments/http-range/range_test.go` | 续接字节一致性 | 524288 + 499712 = 1024000 逐字节校验吻合 |
| 跨域预检 | `experiments/cors-preflight/cors.mjs` | OPTIONS 状态码与凭据回显 | C1 合法 204、C3 凭据回显、C5 Vary 头校验均 PASS |

> **表 2**：证据卡只声明实验覆盖的合同与本地观测值；连接数、字节拼接与 CORS 头属于确定性结果，TTFB 数字仅代表本机单次。

## 总结与重点回溯

四个机制共享同一条主线：HTTP 头部不是装饰，而是客户端与服务端之间的状态契约。连接复用要求干净的字节边界，分块流式要求及时 flush，范围请求要求 validator 保护，跨域授权要求缓存键隔离。

任何一条契约被破坏，故障都不会以“协议错误”出现，而是以连接泄漏、首字节变慢、文件损坏或偶发跨域拦截的形式出现。排查时应先定位契约，再看具体实现。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 复用连接必须排空并归还连接池 | 响应体未读尽或连接已被服务端关闭时失效 | §1 | 图 1、表 1、`keepalive_test.go` |
| 流式响应必须显式 Flush | 未实现 `http.Flusher` 或中间代理缓冲时失效 | §2 | 图 2、表 1、`chunked_test.go` |
| 断点续传必须用 `If-Range` 保护 | 资源在续接间隙变更时触发全量重传；缺 validator 则无法保护 | §3 | 图 3、表 1、`range_test.go` |
| 凭据跨域禁止通配符 | 携带 Cookie 或 Authorization 时，`*` 会被浏览器阻断 | §4 | 图 4、表 1、`cors.mjs` |
| 动态 CORS 响应必须带 `Vary: Origin` | 共享缓存按 Origin 隔离失败时会投递错误授权响应 | §4 | 图 4、表 1 |
| 本地实验只证明合同，不证明生产性能 | TTFB 数字受本机环境限制，不能外推为线上基准 | §6 | 表 2 |

> **表 3**：全文判据、失效边界与证据的反查索引；跳读时可从任一行回到对应机制与实验。

## 参考资料

- RFC 9110: HTTP Semantics (Keep-Alive, Range, Conditional Requests)—— https://www.rfc-editor.org/rfc/rfc9110
- RFC 9111: HTTP Caching—— https://www.rfc-editor.org/rfc/rfc9111
- RFC 9112: HTTP/1.1 (Chunked Transfer Coding)—— https://www.rfc-editor.org/rfc/rfc9112
- W3C Fetch Specification (Cross-Origin Resource Sharing)—— https://fetch.spec.whatwg.org/
- Go 标准库文档：`net/http` Transport 与 `http.ServeContent` 规范—— https://pkg.go.dev/net/http
- 站内关联：[Go net/http 连接复用账本](/writing/go-nethttp-connection-reuse)
