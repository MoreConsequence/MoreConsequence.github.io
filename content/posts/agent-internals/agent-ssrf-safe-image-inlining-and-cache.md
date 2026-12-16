---
title: "Agent 图片内联的安全与内存边界由逐跳 SSRF 复核和字节预算缓存共同定义"
description: "远程图片 URL 既可能指向内网地址，也可能返回 200 OK 的 HTML 软 404；base64 内联还会把图片体积放大并长期占用内存。本文基于 OpenHands software-agent-sdk 在 image_inline.py 的实读实现，拆解逐跳地址校验、MIME 白名单、64 MiB 字节预算 LRU、写时复制与 asyncio.to_thread 如何共同划出可用边界。"
publishedAt: "2026-12-08"
tags: ["Agent 工程", "SSRF 防护", "图片内联", "LRU 缓存", "异步卸载"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 图片内联的安全与内存边界由逐跳 SSRF 复核和字节预算缓存共同定义

**TL;DR：** Agent 图片内联不是把 URL 换成 base64，而是把不可信字节降级为可信 data URL 的准入过程。OpenHands 的 `image_inline.py` 把这条过程拆成四道门禁：scheme（非 http(s) 不进入网络路径）、地址段（每一跳重定向都重新校验）、重定向本身（手动跟随，最多 5 跳）与 MIME（白名单拒绝 soft-404）。四道门禁都通过后，缓存写入才发生；命中路径直接复用先前已准入的 data URL。写时复制与 `asyncio.to_thread` 再把复制和阻塞降到最小。

## 前言

把远程图片 URL 替换成 data URL，看起来只是一次下载加一次 base64 编码。真正进入生产环境后，这个动作同时跨越三条边界：网络信任边界、内容类型边界和进程内存边界。任何一条边界被当成“顺手处理”的细节，都会把一次看图请求变成内网探测、内容注入或内存膨胀的入口。

本文以 `OpenHands/software-agent-sdk` 在提交 `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35` 的 `openhands-sdk/openhands/sdk/llm/utils/image_inline.py` 第 1 至 435 行为一手锚点，讨论一条可复用的准入模型。核心判断是：SSRF 防护的正确粒度是每一跳请求前的目标地址；缓存应按编码后的字节总量计量，条目数并不构成内存上界。

> **核心命题卡**
> - **核心问题**：远程图片 URL 既可能指向回环、私网或链路本地地址，也可能返回 `200 OK` 的 HTML 软 404；base64 内联还会把图片体积放大并长期占用进程内存。Agent 如何在“可看图”和“不越权、不胀爆”之间划出可审计的边界？
> - **核心判断**：SSRF 防护的正确粒度是每一跳请求前的目标地址，缓存的正确粒度是编码后的字节总量。两者都不能用一次性 URL 校验或条目数上限替代；缓存写入必须发生在准入之后，失败时回退原始 URL，不降级为不可信内容。
> - **适用边界**：面向在服务端把远程图片内联进多模态消息的 Agent 或网关；不覆盖图片解码安全、浏览器渲染沙箱，也不把 64 MiB 缓存当作单条消息的内存上限。
> - **跳读索引**：攻击面与不变量 → §1；逐跳 SSRF 与 MIME 门禁 → §2；字节预算缓存 → §3；异步与写时复制 → §4；选型对比与反例 → §5；决策清单 → §6。

## §1 图片内联的信任起点为什么不是 URL 字符串而是每一跳请求前的目标地址

最朴素的实现只有三步：取出 URL、抓取响应、把响应体转成 base64 并拼成 data URL。这个实现暗含三个假设：URL 指向公网、响应确实是图片、图片体积可以由图片来源自行约束。三个假设在真实流量里都会失效。

源码 docstring 给出的动机比“Agent 要看图”更具体：某些模型端点（例如 Moonshot 的 Kimi）拒绝 http(s) 图片 URL，只接受 base64；内联失败不应让整条消息失败，缓存则用于避免重复下载。这解释了为什么失败路径必须回退原始 URL，而不是抛错终止。

第一个失效点是网络目标。URL 的主机名可以解析到回环、私网、链路本地、组播或保留地址；一个看起来完全正常的公网 URL 也可以先返回重定向，再把请求引向这些地址。只校验最初那个字符串，等于把“实际连接到哪里”的决定权交给了远端服务器。

第二个失效点是内容类型。soft-404、登录墙和 CDN 错误页经常返回 `200 OK` 加 `text/html`；如果只看状态码，就会把 HTML 当成图片写入消息。

第三个失效点是内存。base64 会把原始字节放大约三分之一，而图片尺寸差异通常很大，少数大图足以让按条目数计数的缓存失去意义。

| 约束 | 实读默认值或机制 | 直接后果 | 失效边界 |
| --- | --- | --- | --- |
| 单图下载上限 | `DEFAULT_MAX_IMAGE_DOWNLOAD_MB = 20`（注释称对齐 LiteLLM 默认值），可用 `OH_INLINE_IMAGE_MAX_MB` 调整 | 限制单次抓取体积 | 不是缓存总量，也不是单条消息总量 |
| 缓存总量 | `DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024`，可用 `OH_INLINE_IMAGE_CACHE_BYTES` 调整 | 按编码后字节驱逐 | 缓存命中不代表内容新鲜 |
| 抓取超时 | `DEFAULT_FETCH_TIMEOUT_S = 30.0`，可用 `OH_INLINE_IMAGE_FETCH_TIMEOUT_S` 调整 | 限制慢服务器占用 | 不限制并发抓取数 |
| 重定向上限 | `MAX_REDIRECTS = 5` | 限制跳转链长度 | 每一跳仍需重新校验地址 |
| 私网放行开关 | `_ALLOW_PRIVATE_HOSTS`，环境变量 `OH_INLINE_IMAGE_ALLOW_PRIVATE_HOSTS` | 整体短路 `_validate_url_target` 的全部检查 | 打开后 SSRF 风险模型随之变化 |
| MIME 白名单 | `_ALLOWED_IMAGE_MIMES` 含 jpeg、png、gif、webp、bmp、tiff | 拒绝 text/html 软 404 | 只覆盖响应 MIME（缺失或去参数后为空时按 URL 扩展名推断），不覆盖字节魔数 |

> **表 1**：把“安全门禁”和“资源上限”拆开看，才能发现单图上限、缓存总量和单条消息体积并不是同一个约束。

三个体积约束的职责并不相同，混为一谈就会出现“缓存有上界，所以消息安全”的错觉：20 MB 限制一次下载，64 MiB 限制缓存驻留，单条消息的体积没有任何一个常量单独负责。

为了避免后文反复解释同一组判断，先把贯穿全篇的不变量固定下来：

- **不变量 1**：`data:` 与未知 scheme 原样透传，不发起网络请求。
- **不变量 2**：每个重定向跳点重新校验地址段，跳数上限 `MAX_REDIRECTS = 5`。
- **不变量 3**：只有 `_ALLOWED_IMAGE_MIMES` 内的响应才生成 data URL，否则回退原始 URL。
- **不变量 4**：缓存按编码后总字节计量，超过 `DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024` 时从 LRU 端驱逐。
- **不变量 5**：单条 data URL 超过总预算时直接跳过缓存，不先驱逐再插入。
- **不变量 6**：只有真正需要内联且至少一个 URL 改变时才复制消息，否则返回原对象。
- **不变量 7**：阻塞抓取与 base64 编码必须离开事件循环线程。
- **不变量 8**：`httpx.Client` 惰性创建，且无论成功失败都在 `finally` 关闭。
- **不变量 9**：缓存查询先于网络请求，命中即短路。
- **不变量 10**：缓存读写共享同一把 `threading.Lock`，避免字典与字节计数失配。

## §2 逐跳复核如何把重定向从便利特性变成可审计的准入链

`httpx` 的自动重定向很方便，但它把中间跳点藏进了库内部。对于一个只校验首跳 URL 的实现，远端只要返回一次 `302`，后续连接就会绕开校验。`image_inline.py` 在 `follow_redirects=False` 这一行选择了相反方向：不让库自动跟随，而是把每一跳当成新的不可信输入重新校验。

![图 1 · 图片 URL 准入与逐跳 SSRF 复核](/images/fig-1.svg)

> **图 1**：跳过与拒绝是两条不同的结果轨：`data:` 与未知 scheme 原样透传且不抓取；地址、MIME、体积、HTTP 状态、超时或重定向次数等任一环节失败都回退原始 URL；只有全部门禁通过才生成 data URL。图内显式画出的失败分支是地址与 MIME；重定向超限、HTTP 状态、超时等其他失败走同一条拒绝轨。

图 1 真正要读的是两条结果轨的方向。`data:` 与未知 scheme 在门禁 1 就被分流，既不发起请求，也不生成 data URL；`_fetch_and_encode` 的任何失败都走同一拒绝轨。两条轨都不继续拼接一个看似可用的 data URL，但语义不同：前者是“不需要内联”，后者是“不允许内联”。这个设计把“内联成功”与“内容可信”绑定在一起：没有通过准入的字节不会进入缓存，也不会进入消息。

下面的模型把一手证据清单中分散在策略常量、缓存类与入口函数里的约束合并成一个可检查的伪代码，不代表仓库的逐行实现：

```python
# 机制提炼模型（基于 evidence-manifest.md）
def _inline_url(url: str, client: httpx.Client | None) -> str:
    # 不变量 1：data: 与未知 scheme 原样返回
    if url.startswith("data:") or not url.startswith(("http://", "https://")):
        return url
    # 不变量 9：缓存命中先于网络请求
    if (cached := _CACHE.get(url)) is not None:
        return cached
    # 不变量 8：client 由上层惰性创建，进入抓取分支时保证非空
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        # 不变量 2：每一跳先校验实际连接目标
        _validate_url_target(current)
        resp = client.get(current)
        if not resp.is_redirect:
            break
        location = resp.headers.get("Location") or resp.headers.get("location")
        if not location:
            return url
        current = urljoin(current, location)
    else:
        return url  # 超过 MAX_REDIRECTS 跳
    # 不变量 3：_derive_mime_type 不在白名单时抛 ValueError，由外层回退
    try:
        mime = _derive_mime_type(resp.headers.get("Content-Type"), url)
    except ValueError:
        return url
    data_url = f"data:{mime};base64,{base64.b64encode(resp.content).decode()}"
    _CACHE.put(url, data_url)  # 不变量 5：put 拒绝超过预算的单条 data URL
    return data_url
```

这段模型只表达准入顺序，不表达客户端生命周期与流式读取。真实实现把 `httpx.Client` 提升到函数级，只在 `_needs_fetch(url)` 为真、缓存未命中且客户端尚未创建时构造一次，并在 `finally` 中关闭；抓取用 `client.stream` 分块读取，并在读取过程中执行 20 MB 上限。这个细节很重要：如果每个 URL 都新建客户端，缓存命中路径也会被连接池初始化拖慢；如果忘记关闭，异常路径会留下文件描述符。

这也是 `_inline_url` 对 `data:` 与未知 scheme（例如 `ms://<file_id>`）原样返回的原因：它们不属于远程抓取路径，强行改写会破坏调用方已有的引用语义。真实 `_inline_url` 还用 `try/except Exception` 包住 `_fetch_and_encode`，抓取、地址校验、MIME 判定或编码异常都会回退原始 URL；上面的模型只画成功路径上的门禁顺序。`_needs_fetch` 的前缀判断区分大小写：它只认小写 `http://` 与 `https://`，`HTTP://` 会被当作未知 scheme 原样透传。

### 2.1 关闭自动重定向为什么是逐跳校验的前置条件

自动重定向与逐跳校验不是两个可以自由组合的选项。只要库自动跟随，校验器就只能看到首跳 URL；等它拿到最终响应时，TCP 连接已经到达了重定向目标。此时再去检查最终 URL，只能做事后审计，不能阻止已经发生的访问。

关闭自动重定向之后，循环才有机会在每次 `client.stream` 之前重新判断地址段。`_validate_url_target`（第 309-366 行）会拒绝 `localhost` 与 `.local` 主机名，解析主机名的全部返回地址，并逐一检查 loopback、private、link-local、multicast、unspecified、reserved 与 broadcast 段。`MAX_REDIRECTS = 5` 把这条路线的长度限制在可审计范围内；超过上限就回退原始 URL，不继续追踪。这里的回退是明确的策略选择，不应被当成失败兜底：宁可不内联，也不让一条无限跳转链占用抓取线程。

### 2.2 状态码 200 为什么不能证明响应是图片

soft-404 是最典型的反例。服务器找不到图片时，可能返回一个排版正常的 HTML 错误页，状态码仍是 `200 OK`；登录墙和 CDN 缓存错误页也会返回 `200 OK`。如果实现只判断 `resp.status_code == 200`，就会把这个 HTML 响应编码成 `data:text/html;base64,...`，再把它放进本应是图片的位置。

`_ALLOWED_IMAGE_MIMES` 把判断从状态码移到内容类型：只允许 `image/jpeg`、`image/png`、`image/gif`、`image/webp`、`image/bmp`、`image/tiff`。`_derive_mime_type`（第 407-421 行）优先采用响应 `Content-Type`；响应头缺失，或去掉 `;` 参数并 strip 后为空时，再按 URL 路径扩展名推断；两条路径最终都要经过同一张白名单。不在白名单内就回退原始 URL。这个回退保留了调用方的原始引用，也没有伪造一个“看起来像图片”的 data URL。

这里还有一条容易被忽略的边界：MIME 白名单优先相信响应头，响应头缺失时相信 URL 扩展名，两者都不是字节魔数。如果服务器把非图片字节标成 `image/png`，或当响应头缺失/为空时给 HTML 配一个 `.png` 路径，白名单仍会放行；字节级校验需要另外实现。把白名单当成完整的图片验证，会高估它的防护范围。

## §3 字节预算缓存为什么比条目数缓存更接近真实内存约束

按条目数限制缓存很直观：最多存 N 条，超出就淘汰最久未使用的条目。这个策略假设每条记录的大小大致相同。图片不满足这个假设。十张头像和一张 4K 截图可以占用同样的条目数，却相差几个数量级的字节。

`_DataUrlCache`（第 93-138 行）因此按编码后的总字节计量。它用 `OrderedDict` 保存 `url -> data_url`，把 MRU 放在尾部、LRU 放在头部；`put` 先移除同键旧值，再插入尾部，最后在 `_size_bytes > _max_bytes` 时从头部反复 `popitem(last=False)`。驱逐的依据是每条记录实际占用的字符串长度，条目编号并不参与计量。

![图 2 · 64 MiB 字节预算缓存与 LRU 淘汰](/images/fig-2.svg)

> **图 2**：缓存把“条目位置”和“字节占用”分开计量，超大单条在进入 LRU 之前就被分流；图中画写入与驱逐，命中读路径（`get` → `move_to_end` → 返回）见 §3.2。

图 2 真正要读的是位置与字节这两套计量各自何时变化。条目数只是这个过程的副产品；只要把预算单位换成字节，尺寸差异很大的大图就不会因为“只占一条”而被低估。

这里的 64 MiB 是缓存策略预算，不是进程 RSS 上界：`_size_bytes` 只累计 data URL 字符串的 `len`，不含 URL 键、`OrderedDict` 条目与对象开销，也不含消息里已经持有的字符串。把它当成内存上限会低估实际占用。

```python
# 机制提炼模型（基于 evidence-manifest.md）
class _DataUrlCache:
    def __init__(self, max_bytes=CACHE_MAX_BYTES):
        self._max_bytes = max_bytes
        self._size_bytes = 0
        self._entries = OrderedDict()  # 头部 LRU，尾部 MRU
        self._lock = threading.Lock()  # 不变量 10：字典与字节计数共用同一把锁

    def get(self, url):
        with self._lock:
            value = self._entries.get(url)
            if value is not None:
                # 命中即提升到 MRU 端；这是 LRU 而非 FIFO 的关键
                self._entries.move_to_end(url)
            return value

    def put(self, url, data_url):
        # 不变量 5：单条超过总预算时不缓存
        if len(data_url) > self._max_bytes:
            return
        with self._lock:
            old = self._entries.pop(url, None)
            if old is not None:
                self._size_bytes -= len(old)
            self._entries[url] = data_url  # 插入 MRU 端
            self._size_bytes += len(data_url)
            # 不变量 4：按编码后字节驱逐 LRU，直到回到预算内
            while self._size_bytes > self._max_bytes and self._entries:
                _, evicted = self._entries.popitem(last=False)
                self._size_bytes -= len(evicted)
```

`_size_bytes` 与 `_entries` 必须由同一把锁保护。只锁字典不锁计数，或者在锁外、分两次加锁更新字典与计数，都会在并发驱逐时留下“字典里有一条，计数里没有”的漂移；下一次驱逐就会按错误的预算做决定。`threading.Lock` 在这里承担的是状态机一致性，而非性能装饰。`get` 的 `move_to_end` 也不是可选项：没有它，`OrderedDict` 的头部只会反映写入顺序，缓存退化成 FIFO，重复命中的热图仍会先被淘汰。

### 3.1 单条超预算图片为什么必须绕过缓存而不是先驱逐再插入

如果 `len(data_url) > self._max_bytes`，任何驱逐序列都不可能让它装下。先插入再驱逐的写法会先把所有旧条目清空，然后发现新条目仍然超预算；缓存既失去了旧内容，也没有得到可用新内容。`put` 在进入锁之前直接返回，避免了这种“清空全池仍放不下”的结果。

这条不变量与缓存总量约束是独立的：总量约束回答“池子能装多少”，单条约束回答“这条记录是否值得进入池子”。把两者合并成一次驱逐循环，会让极端大图拥有清空整个缓存的能力。

按 20 MB 下载上限和 base64 的 4/3 膨胀估算，单张图片生成的 data URL 仍在二十多 MB 量级，通常小于 64 MiB 缓存预算；但两个常量彼此独立，调大下载上限或调小缓存预算，都会让单条超预算路径从边缘情况变成主路径。

把伪代码与真实源码对齐，驱逐循环的边界条件可以逐行确认：

```python
# 真实源码切片（image_inline.py:125-133，缩进调整）
with self._lock:
    existing = self._entries.pop(url, None)
    if existing is not None:
        self._size_bytes -= len(existing)
    self._entries[url] = data_url
    self._size_bytes += encoded_size
    while self._size_bytes > self._max_bytes and self._entries:
        _, evicted = self._entries.popitem(last=False)
        self._size_bytes -= len(evicted)
```

取旧值、回退计数、插入 MRU 端、累加字节与驱逐循环都在同一把锁内；`while` 的 `and self._entries` 保证空字典不会进入 `popitem`。伪代码省略了日志与 `existing` 变量名，顺序与临界区边界没有改变。

### 3.2 缓存命中为什么必须发生在网络请求之前

缓存的价值来自短路。`_inline_url` 先执行 `_CACHE.get(url)`，命中就直接返回 data URL；`get` 同时把该键 `move_to_end`，所以淘汰顺序反映最近使用，而不只是最近写入。只有未命中时才需要客户端。实读实现把客户端构造条件写成 `_needs_fetch(url) and _CACHE.get(url) is None and client is None`，把“需要抓取”“缓存未命中”“客户端尚未创建”三个条件绑定在一起。缓存键与 MIME 扩展名回退都使用原始 URL，不是重定向后的最终 URL：两个不同 URL 重定向到同一张图会各缓存一份，缺少 `Content-Type` 时扩展名推断也可能按原 URL 路径而非最终跳点。

如果先抓取再查缓存，每次命中仍然要付出一次网络往返；缓存只是减少了 base64 编码，却没有减少最昂贵的部分。更糟的是，先抓取会让缓存失去对下游的保护作用：下游仍然要等待网络，超时和慢响应会照常发生。

## §4 异步卸载与写时复制如何把阻塞和复制成本移出关键路径

同步的 `maybe_inline_image_urls` 会执行阻塞 HTTP 请求和 base64 编码。如果直接在事件循环里调用它，一次 30 秒的超时就能让同一事件循环上的其他会话全部等待。这里的 30 秒是 `httpx.Client(timeout=...)` 的分操作上限——连接、读取、写入、连接池各自计时——不是整个请求的总墙钟截止；慢速滴流的服务器仍可能让工作线程占用更久。`amaybe_inline_image_urls` 用 `asyncio.to_thread(maybe_inline_image_urls, ...)` 把整段阻塞工作交给工作线程，事件循环在 `await` 期间可以继续调度其他协程。

![图 3 · 异步交接与写时复制分支](/images/fig-3.svg)

> **图 3**：整个同步函数下沉到工作线程，事件循环只保留 `await`；写时复制只在 URL 改变时发生，未变化时返回原对象，变化时先复制内容项列表再复制消息列表。

图 3 的边界在于“卸载”不等于“无限并发”。`asyncio.to_thread` 使用的是默认线程池，线程数是有限的；大量图片同时未命中时，工作线程会被占满，新的抓取任务只能排队。在实读的 1-435 行内没有看到额外的并发信号量，因此抓取并发上限需要由上层按线程池容量和下游承载能力另行约束。

```python
# 机制提炼模型（基于 evidence-manifest.md）
client = None
try:
    for url in candidate_urls:
        # 不变量 8：只有真实未命中才创建客户端
        if _needs_fetch(url) and _CACHE.get(url) is None and client is None:
            client = httpx.Client(
                timeout=FETCH_TIMEOUT_S,
                follow_redirects=False,
            )
        _inline_url(url, client)
finally:
    # 不变量 8：成功、异常、提前返回都关闭
    if client is not None:
        client.close()
```

```python
# 机制提炼模型（基于 evidence-manifest.md）
async def amaybe_inline_image_urls(messages, *, inline_required, vision_enabled):
    # 不变量 7：阻塞抓取、base64 编码与缓存写入整体下沉到工作线程
    return await asyncio.to_thread(
        maybe_inline_image_urls,
        messages,
        inline_required=inline_required,
        vision_enabled=vision_enabled,
    )
```

### 4.1 为什么只有真正发生替换时才值得复制消息

消息对象可能被调用方、其他分支或上层会话共享。最直接的写法是原地修改每条消息里的图片 URL，但这样做有两个问题：异常发生在循环中途时，调用方会看到一半新、一半旧的混合状态；即使没有异常，共享同一对象的其他分支也会被静默改写。

写时复制把这两个问题一起解决。`maybe_inline_image_urls`（第 144-199 行）先判断 `vision_enabled` 与 `inline_required`，任一为假就原样返回；否则逐条扫描 `message.content`，只对发生变化的 `ImageContent` 调用 `model_copy(update={"image_urls": ...})`，再对发生变化的消息调用 `model_copy(update={"content": ...})`。没有变化时，外层浅拷贝不会发生，调用方拿回的仍是原对象。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def maybe_inline_image_urls(messages, client, *, inline_required, vision_enabled):
    # client 由生命周期块创建并关闭；这里只表达两级写时复制
    # 不变量 6：未启用 vision 或未要求内联时，零网络、零复制返回
    if not vision_enabled or not inline_required:
        return messages

    out = None
    for msg_index, message in enumerate(messages):
        new_content_items = None
        for item_index, item in enumerate(message.content):
            if not isinstance(item, ImageContent):
                continue
            new_urls = [_inline_url(u, client) for u in item.image_urls]
            if new_urls == item.image_urls:
                continue
            if new_content_items is None:
                new_content_items = list(message.content)
            new_content_items[item_index] = item.model_copy(
                update={"image_urls": new_urls}
            )
        if new_content_items is None:
            continue
        if out is None:
            out = copy.copy(messages)
        out[msg_index] = message.model_copy(update={"content": new_content_items})
    return out if out is not None else messages
```

这段模型的成本结构值得单独看清：`copy.copy(messages)` 只复制外层列表，不复制未变化的消息；`list(message.content)` 只复制内容项列表，不复制未变化的 `ImageContent`；两次 `model_copy` 也只作用于发生替换的项和消息。它避免的是整段对话的深拷贝，并非复制所有对象。若一条消息里有多张图片，替换后的消息仍会持有新的 URL 列表，这部分成本无法省略。

还有一个容易被忽略的实现细节：`_inline_url` 用显式 `raise` 表达不可继续的状态，不用 `assert`。`python -O` 会剥离断言，安全分支如果写成 `assert`，在优化模式下会直接消失。安全判断要么返回回退值，要么显式抛出异常，不能依赖可被优化掉的语句。

## §5 工程选型的分水岭是可审计性而不是功能清单

### 5.1 三条路线真正的分水岭是重定向、软 404 与大图约束

| 对比维度 | 朴素直连抓取 | 仅首跳校验加条目数 LRU | 本文目标模型 |
| --- | --- | --- | --- |
| 重定向处理 | 自动跟随，跳点不可见 | 手动跟随，但只校验首跳 | 手动跟随，每一跳重新校验，最多 5 跳 |
| 私网地址 | 不校验 | 只校验首跳 | 每一跳校验 loopback、private、link-local、multicast、unspecified、reserved、broadcast |
| 软 404 | 只看 200 状态码 | 部分检查 Content-Type | MIME 白名单，失败回退原始 URL |
| 内存上界 | 无界 dict | 条目数有界，字节无界 | 64 MiB 编码后字节预算，LRU 驱逐 |
| 失败回退 | 抛错或写入不可信 data URL | 可能返回空图 | 统一回退原始 URL |
| 实现复杂度 | 最低 | 中等 | 较高，但每条失败路径都可审计 |

> **表 2**：前两条路线是作者构造的反事实消融（ablation），不是仓库真实放弃的方案；它们各自在重定向、软 404 或大图三个约束之一上失去可审计性，用来反衬目标模型的选择。

### 5.2 条目数 LRU 只适合尺寸均匀的图片负载

条目数 LRU 的根本缺陷不在淘汰得快慢，而在计量的对象与真实内存占用错位：一张大图只占一条，却可能让总字节数失控；连续的大图写入会逐条挤掉小图，淘汰顺序看似按最近使用，实际并没有按内存占用公平分配。它只适合图片尺寸均匀、租户单一的负载；图片尺寸差异大或面向多租户网关时，按字节预算计量才与真实内存约束对齐。

### 5.3 安全、内存与并发三类边界决定方案是否可上线

**安全边界**

- 只校验首跳 URL，却保留自动重定向。公网 URL 返回一次 `302` 指向私网地址，校验器看到的是首跳，连接器到达的是私网。
- 用 `200` 状态码判断图片。soft-404、登录墙和 CDN 错误页都可能返回 `200 OK` 加 `text/html`，结果是把 HTML 写进图片槽位。
- 用 `assert` 做安全分支。`python -O` 会剥离断言，原本应该拒绝的路径会直接放行。
- 把 MIME 白名单当成完整图片验证。白名单相信响应头或 URL 扩展名；服务器谎报 `Content-Type` 时，字节魔数校验是另一条独立边界。
- 把地址段校验当成 DNS 重绑定免疫。实读证据覆盖地址段校验与逐跳复核，不覆盖解析与连接之间的 TOCTOU；若需要更强保证，应在连接层固定已校验的解析结果或做二次校验。

**内存边界**

- 按条目数限制缓存。一张大图只占一条，却可能让总字节数失控；连续的大图写入会逐条挤掉小图，缓存命中率随之下降。
- 先插入再驱逐超大单条。驱逐完所有旧条目后，新条目仍然超过总预算，缓存被清空却没有得到可用内容。
- 把 64 MiB 缓存当成单条消息上限。缓存只约束驻留的 data URL 总量；一条消息可以包含多张图片，已经持有的字符串总量不受缓存预算约束。

**并发与一致性边界**

- 在事件循环里同步抓取。一次 30 秒超时会让同一事件循环上的其他会话全部等待。
- 并发未命中没有 single-flight。在实读的 1-435 行内，缓存结构只描述命中查询与写入，没有合并同一 URL 的并发抓取；两个请求同时未命中时仍可能重复抓取。
- 缓存以 URL 为键。若上层没有额外的 TTL 或版本机制，同一 URL 的内容变更，或同一 URL 按凭据返回不同图片时，缓存可能复用旧内容或混淆不同租户的内容。
- `asyncio.to_thread` 默认线程池饱和。卸载只把阻塞移出事件循环，不会凭空增加工作线程；高并发抓取需要上层限流。

### 5.4 三条路线都要付代价，只是付在不同的位置

- **逐跳复核的延迟**：每一跳都先做一次地址段检查（主机名还需解析全部返回地址），再发起请求；`MAX_REDIRECTS = 5` 把最坏路径限制在 1 次原始请求加 5 次跳转，但每次跳转都比 `httpx` 自动跟随多一次校验，主机名还要多一次解析。
- **base64 与写时复制的峰值内存**：单图峰值至少包含 `bytearray` 响应缓冲、`bytes(buffer)` 拷贝、base64 bytes、`.decode("ascii")` 的 str 与 data URL 拼接串，编码后体积约为原始的 4/3；这是下界，不含 `OrderedDict` 与消息已持有字符串。写时复制只复制实际变化的消息与内容项，未变化的消息仍共享，但一条多图消息的 URL 列表与编码字符串仍会同时驻留。
- **锁竞争**：`get` 与 `put` 共用同一把 `threading.Lock`，驱逐循环也在锁内；临界区只做字典与计数操作，不包含网络或 base64，因此单次持锁时间短，但高命中率下所有会话仍会在这一个进程级缓存上排队。

## §6 可直接落地的决策清单

1. **准入顺序固定为 scheme → 每一跳地址 → MIME，缓存写入只在准入之后。** 非 `http(s)` 原样返回；`_validate_url_target` 在每一跳请求之前调用；`_derive_mime_type` 不在 `_ALLOWED_IMAGE_MIMES` 内就回退原 URL。缓存不承担准入职责；命中读取直接返回先前已准入的 data URL。
2. **关闭 `httpx` 自动重定向，手动跟随并设 `MAX_REDIRECTS = 5`。** `follow_redirects=False` 让每一跳重新进入校验；超限、缺少 `Location`、抓取或校验异常都统一回退原始 URL。
3. **缓存按 `len(data_url)` 计量，默认 `64 * 1024 * 1024`。** 命中时 `move_to_end` 维护 LRU 顺序；`put` 在单条超预算时直接返回，不先驱逐；驱逐循环带 `and self._entries`，避免在空字典上 `popitem`。
4. **客户端惰性创建，`finally` 关闭。** 只有 `_needs_fetch(url)`、缓存未命中且 `client is None` 时才构造；命中路径不建连接池。
5. **只在 URL 真正改变时做两级写时复制。** 先在首次变化时复制消息的内容项列表，再对变化项 `model_copy` 更新 `image_urls`；最后才浅拷贝消息列表，并用 `message.model_copy` 替换变化消息。无变化返回原对象。阻塞段用 `asyncio.to_thread` 卸载，同步入口仍会阻塞调用线程。
6. **把未覆盖的边界显式列为待补项。** DNS 重绑定 TOCTOU、MIME 字节魔数、缓存 TTL、并发未命中的 single-flight、默认线程池上限，都不在实读切片的保证范围内。

## 总结与重点回溯

图片内联的难点是信任与预算的粒度，base64 编码只是表层动作。一次性 URL 校验把信任建立在一个字符串上，条目数缓存把预算建立在一个与内存占用无关的计数上。两者都会在真实流量里把“看起来可用”误判为“可以放行并长期保留”。

逐跳复核把信任重新绑定到每一跳请求前的目标地址，MIME 白名单把内容准入从状态码里拆出来，字节预算 LRU 把内存约束绑定到编码后的真实占用，写时复制与异步卸载则把复制和阻塞移出关键路径。它们共同回答的是同一个问题：哪些字节有资格进入消息，以及进入之后最多能占多少内存。

| 核心工程判据 | 成立前提或失效边界 | 正文位置 | 支撑图表或证据 |
| --- | --- | --- | --- |
| 只允许 http(s) 进入网络路径 | `data:` 与未知 scheme 必须原样透传，否则会破坏非 HTTP 图片引用 | §2 | 图 1、§2 |
| 每一跳重定向重新校验地址段 | 需要手动跟随；自动重定向会让跳点不可见 | §2.1 | 图 1、§2.1 |
| MIME 白名单决定是否生成 data URL | 只覆盖响应头或 URL 扩展名；字节魔数校验是另一条边界 | §2.2 | 图 1、§2.2 |
| 缓存按编码后字节计量 | 单条超预算必须跳过，否则先驱逐也放不下 | §3 | 图 2、§3 |
| 缓存字典与字节计数共享同一把锁 | 两处更新必须落在同一临界区，否则计数漂移会让驱逐按错误预算决策 | §3 | 图 2、§3 |
| 缓存命中先于网络请求 | 需要惰性客户端与 `finally` 关闭，否则命中也会创建客户端/连接池 | §3.2、§4 | §3.2、§2 机制模型 |
| 缓存写入只在准入之后 | 命中读取返回的是先前已准入的 data URL，不重新过门禁；缓存不承担准入职责 | §2、§3.2 | §2 机制模型、§3.2 |
| 失败统一回退原始 URL | 覆盖 `_fetch_and_encode` 内的抓取、地址、MIME、体积、HTTP 状态、超时与重定向失败；不覆盖 `client is None` 与缓存写入异常 | §2、§6 | 图 1、§2 机制模型 |
| 只在 URL 改变时复制消息 | 需要两级 `model_copy`，并在首次变化时才分配新列表；否则异常会留下半更新 | §4.1 | 图 3、§4.1 |
| 阻塞抓取离开事件循环 | `asyncio.to_thread` 只解决事件循环路径，同步入口仍会阻塞调用线程 | §4 | 图 3、§4 |
| 缓存不是消息体积上限 | 多图消息仍可超过 64 MiB，需要上层消息预算 | §5.3 | 表 1 |

> **表 3**：把每条判据的成立前提与失效边界并列，才能避免把“本地实现正确”误读成“生产边界已经闭合”。

## 参考资料

- `OpenHands/software-agent-sdk`，提交 `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，文件 `openhands-sdk/openhands/sdk/llm/utils/image_inline.py`，第 1 至 435 行。
- 本文只对上述实读范围作机制断言；没有运行仓库测试，也不把本地阅读等同于生产验证。
