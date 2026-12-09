---
title: "Cache-Control 与 304 的 HTTP 缓存账本"
description: "强缓存与协商缓存是两张完全不同的票：Cache-Control 让新鲜资源不出请求，ETag/304 让过期资源带校验头再决定是否传 body。本文用 HTTP origin probe 拆开 200/304 合同，再补上浏览器、共享缓存、版本化资源和失效策略的边界。"
publishedAt: "2026-08-07"
updatedAt: '2026-12-07'
tags: ["HTTP", "浏览器", "缓存", "性能"]
draft: false
featured: false
series: "浏览器原理"
---

# Cache-Control 与 304 的 HTTP 缓存账本

**TL;DR：** HTTP 缓存分两层：**强缓存**（`Cache-Control: max-age`）在资源新鲜时让客户端不发请求，省一次网络往返；**协商缓存**（`ETag` + `If-None-Match`）在过期后发条件请求，未变则回 `304`、body 为 0。强缓存省请求，协商缓存省 body；是否组合、能否共享，取决于资源是否个性化、可版本化以及 CDN 合同。仓库 probe 只验证 origin 的 200/304，不冒充浏览器缓存或生产延迟。

## 前言

浏览器缓存常被讲成“加个 `max-age`，再加个 `ETag`”，但这两个头回答的是两个不同问题：**这一次要不要发请求**，以及**发了请求要不要传 body**。把它们混成一套配置，就会出现“看起来缓存了、实际每次全量下载”或“用户持续看到旧页面”的两类事故。

本文先把缓存拆成强缓存与协商缓存两条链路，再用仓库内的最小 origin probe 观察 200/304 的字节合同，最后补上共享缓存、版本化资源与失效排障的边界。协议结论来自 RFC 9111；实验只覆盖 origin 行为，不外推到浏览器缓存或生产网络。

> **核心命题卡**
> - **核心问题**：浏览器与 CDN 如何在“少发请求”和“少传 body”之间做选择，又不会把个性化响应错误共享给其他用户？
> - **核心判断**：强缓存省请求、协商缓存省 body；配置顺序应先确定“谁可以缓存”，再选择“如何验证”，而不是把两个头机械叠加。
> - **适用边界**：适用于 HTTP/1.1 及以上的浏览器、反向代理与 CDN；`no-store` 与凭据响应不适用共享缓存；本地 probe 不证明浏览器缓存命中或生产 RTT。
> - **跳读索引**：两条链路 → §1；响应头账本 → §2；304 字节合同 → §3；误配与共享边界 → §4；probe 证据 → §5；收束 → §6。

---

## §1 强缓存与协商缓存是两张方向相反的票

浏览器拿到一个 URL，先查本地缓存，结果只有三种：强缓存命中、协商缓存命中、协商错失。三者的分界不在资源类型，而在“本地副本是否仍被允许直接使用”。

![HTTP 缓存决策树：强缓存 (Cache-Control) vs 协商缓存 (ETag / 304 Not Modified)](../../../public/images/http-cache-control-etag-validation-flow.svg)

> **图 1**：一张 URL 的缓存决策只分两问——本地副本是否仍在新鲜期，以及过期后的条件请求是否被源站判定为未变。

```mermaid
%% 不变量：新鲜期内不得发请求；过期后必须带 validator 协商，304 才可复用副本
flowchart LR
    R["浏览器要资源"] --> C{强缓存有效期?}
    C -->|"是(max-age 内)"| L["直接读本地缓存<br/>0 请求"]
    C -->|"否"| V["发条件请求<br/>带 If-None-Match/If-Modified-Since"]
    V --> S{服务器判断}
    S -->|"未变"| A["304 → 用缓存(无 body)"]
    S -->|"变了"| B["200 → 新 body(全量)"]
```

> **图 2**：强缓存命中直接读本地，协商命中只回 304 响应头；两条链路在“是否发请求”与“是否传 body”上正好互补。

- **强缓存命中**：请求根本不离开浏览器，代价是到期前看不到新表示。
- **协商缓存命中**：请求到达源站，但响应只有头部，客户端继续持有旧表示。
- **协商错失**：源站返回 200 与新表示，客户端替换缓存并重新计时。

## §2 两种响应头买到的不是同一种节省

| 头 | 触发方式 | 换来什么 | 成本 |
| :--- | :--- | :--- | :--- |
| `Cache-Control: max-age=3600` | 浏览器自行判定有效期 | 完全不发请求（省一个 RTT） | 过期即失效（哪怕内容没变也失效） |
| `ETag` + `If-None-Match` | 客户端带 ETag 问 | 只付 header 的 RTT，省掉 body | 每次总要发一次请求 |
| `Last-Modified` + `If-Modified-Since` | 客户端带时间问 | 同上 | 时间粒度秒，做不到"变了就 304" |

> **表 1**：强缓存用“不发请求”换时间窗口，协商缓存用“一次轻量请求”换掉响应体，两者的成本结构与失效粒度不同。

同一个可公开资源，常见配合是让 `max-age` 回答“这段时间不用问”，让 `ETag` 回答“过期后怎么问”。前者赢在没有请求，后者赢在内容未变时不必重传 body。

但这不意味着两个头必须同时出现。个性化响应不能直接交给共享缓存；文件名带内容 hash 的不可变资源也可能只需要长 `max-age`，无需每轮 revalidation。

配置顺序因此不是“先加头”，而是先确定缓存主体与失效策略，再选择头部组合。

为什么有了 `ETag` 还要 `Last-Modified`？因为并非所有服务器都能廉价地计算内容哈希，`Last-Modified` 是更便宜的对证。

代价是精度只到秒：同一秒内改两次，`Last-Modified` 会漏报。实践中多数服务器两者都出，客户端优先使用 `If-None-Match`。

## §3 304 省下的是响应体，而不是这次往返

用一个最小 fixture 看字节账：`200 OK` 返回一小段 body；同一 ETag 的 `304` 返回 0 字节 body。生产图片、JSON 或 HTML 的 body 大小各异，但“验证命中不重传表示”这一语义不变。304 仍需要一次请求、源站判断与响应头处理，因此不等于零延迟。

```text
200:  body + 响应头                    →  一次完整下载
304:  0 字节 body + 缓存相关响应头       →  保留客户端已有表示
# 不变量：304 只省略 body，不省略请求往返与响应头
```

对开发者，判断一张图是否走对了账可以分两步：

```bash
# 用 GET 观察真实响应头；-I 发的是 HEAD，不一定复现 GET 路径
curl -sD - -o /dev/null https://example.com/app.js | grep -i "cache-control\|etag\|last-modified"

# 拿到的 ETag 再去验证协商缓存：
curl -s -H 'If-None-Match: "abc123"' -o /dev/null -w "%{http_code}\n" https://example.com/app.js
# 不变量：只有源站返回 304，才说明校验头匹配且表示未变
```

![强 ETag 字节精确比对 vs 弱 ETag (W/) 语义等价协商机理](../../../public/images/etag-strong-vs-weak-hash-algorithm.svg)

> **图 3**：强 ETag 要求字节级一致，弱 ETag 只承诺语义等价；选择哪一种，取决于你能否接受代理或压缩层改写表示。

## §4 缓存失效通常来自三类头部误配

写错头比不写头更常见。下面三类误配，几乎覆盖了“缓存有时候不起作用”的大多数现场：

1. **把 `no-cache` 当成“不缓存”**。`no-cache` 的真实含义是“可以缓存，但每次使用前先向源站验证”，它走的是协商链路；真正禁止落盘的是 `no-store`。
2. **给了 `max-age` 却不给 `ETag`**。强缓存到期后没有协商能力，只能全量重新下载，等价于缓存只在窗口内有效。
3. **HTML 与 hash 资源共用一套 `max-age`**。入口 HTML 需要更快看到新引用，适合短 TTL 或 `no-cache` 配 validator；文件名带内容 hash 的 CSS/JS 才是 `immutable` 长缓存的适用对象。

还要补一层共享缓存语义：`public`/`private` 决定响应能否进入共享缓存，`s-maxage` 可以单独给 CDN TTL，`must-revalidate` 约束 stale 响应的使用。

带用户身份、Cookie 或权限结果的响应，不能只因为带了 ETag 就交给公共 CDN；缓存键必须覆盖 `Vary` 声明的请求维度。

| 资源形状 | 常见策略 | 为什么 | 失败时先查什么 |
| --- | --- | --- | --- |
| 内容 hash 写入文件名的 CSS/JS/图片 | `public, max-age=31536000, immutable` | 文件名变化就是失效信号，减少 revalidation | 部署是否真的生成新 hash、HTML 是否引用新文件 |
| HTML 入口 | 短 `max-age` 或 `no-cache` + ETag | 新入口需要较快可见，过期后仍可避免重传 | HTML 是否带旧引用、CDN 是否缓存了错误版本 |
| 用户私有 JSON | `private`，按需使用 ETag | 浏览器可复用，公共缓存不能混用用户响应 | Cookie/Vary、授权边界和缓存 key |
| 多租户公共 API | 明确 `public`/`Vary`/`s-maxage` | 共享缓存必须知道哪些请求头会改变表示 | `Vary` 是否覆盖语言、编码和租户维度 |

> **表 2**：缓存策略首先是数据可见性与失效策略，其次才是字节优化；资源形状决定它能否进入共享缓存。

这张表比“所有响应都加 `max-age` 与 `ETag`”更可靠：先回答谁能缓存、何时失效，剩下的才是头部写法。

## §5 origin probe 只能证明 200/304 合同

仓库内的最小 origin probe 直接对本地服务发请求，对比首次 200 与匹配 ETag 的 304：

```bash
# 不变量：probe 只覆盖源站条件请求，不模拟浏览器缓存与真实网络路径
node experiments/http-cache-contract/probe.mjs
```

本机一次输出如下，它验证的是协议合同，不是性能基准：

```text
case=initial status=200 body_bytes=19 etag="v1" cache_control=public, max-age=60
case=matching-etag status=304 body_bytes=0 etag="v1" cache_control=public, max-age=60
# 不变量：匹配 If-None-Match 时 body 必须为 0，状态码必须为 304
```

这只证明服务端对匹配的 `If-None-Match` 返回 304。Node `fetch` 没有模拟浏览器缓存，因此不能据此断言“强缓存命中时请求根本不会发出”。

原始输出与运行环境保存在 `evidence/http-cache-control-etag/2026-08-17-local/`；它是一份本地合同证据，不是生产延迟基准。

## §6 先决定谁可以缓存，再决定如何验证

HTTP 缓存有两张账：**强缓存省请求次数，协商缓存省响应 body**。但两张账都服从第三张账：这个响应能否被浏览器、CDN 或其他用户共享。

发现条件请求没有拿到 304 时，先查 ETag 是否稳定、`If-None-Match` 是否真的到达源站、响应是否被 `Vary` 或授权逻辑改变；不要只看 Network 面板里的一个状态码。

下一步可以用一条真实资源验证四个边界：新 URL 的首次 200、过期后的匹配 304、发布新 hash 后的新 200，以及带用户身份的响应不会被公共缓存复用。

## 总结与重点回溯

回到开头的问题：强缓存与协商缓存不是“两个都要加”的配置项，而是分别回答“要不要发请求”和“要不要传 body”的两张票。真正的工程判断，是先划定缓存主体与共享边界，再决定验证方式。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 强缓存用 `max-age` 省请求 | 仅对可共享或可接受陈旧窗口的资源成立；个性化、高频变更资源需缩短 TTL | §1、§2 | 图 1、图 2、表 1 |
| 协商缓存用 `ETag`/304 省 body | 需要稳定 validator 与可达源站；代理改写表示时强 ETag 可能失效 | §3 | 图 3、probe 输出 |
| `no-cache` 不等于 `no-store` | `no-cache` 允许缓存但强制验证；`no-store` 才禁止落盘 | §4 | 表 2 |
| hash 资源才适合 `immutable` 长缓存 | 文件名必须随内容变化；入口 HTML 不适用 | §4 | 表 2 |
| 共享缓存必须先过可见性边界 | 凭据、个性化响应需 `private` 或严格 `Vary`；CDN 需 `s-maxage` | §4 | 表 2 |
| origin probe 只证明 200/304 合同 | 不模拟浏览器缓存，也不测量生产 RTT | §5 | probe 输出 |

> **表 3**：全文判据、成立边界与正文证据的反查索引；跳读时可从任一行回定位到对应图表与实验。

## 参考资料

1. RFC 9111：HTTP Caching—— https://www.rfc-editor.org/rfc/rfc9111
2. MDN：HTTP 缓存—— https://developer.mozilla.org/en-US/docs/Web/HTTP/Caching
3. MDN：HTTP 验证（ETag / If-None-Match）—— https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/ETag
4. curl 手册（-I / -H / -w）—— https://curl.se/docs/manpage.html

> 延伸阅读：304 之后真实往返延迟的账本，见[TLS 握手全流程：HTTPS 那几毫秒](/writing/tls-handshake-deep-dive)；缓存三层的服务器侧账本，见[缓存一致为什么比缓存命中难](/writing/cache-consistency)。
