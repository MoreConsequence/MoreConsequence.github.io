---
title: "会话级 WebSocket 的字节有界背压与断线重放"
description: "OpenHands 的会话端点把帧变成类型化信封，并用每连接 _ConnectionWriter 的同步准入把慢消费者变成一次可控断线。本文基于 software-agent-sdk @ f0d5a3e3 拆解帧家族、MAX_FRAME_BYTES 与 MAX_PENDING_BYTES 的判定、_run 排空、after_seq 分页重放与首帧鉴权优先级。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "WebSocket", "背压", "断线重放", "OpenHands"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 会话级 WebSocket 的字节有界背压与断线重放

**TL;DR：** 旧端点 `/sockets/events/{id}` 把磁盘原始记录、历史与实时流放在同一条出口，慢消费者会反向阻塞发布者。会话端点 `/sockets/session/{conversation_id}` 用类型化信封区分帧，并让每个连接拥有独立的 `_ConnectionWriter`：`send()` 在 fan-out 内同步检查字节预算，越界时用 `_fail` 断开连接而不是丢弃帧。断线不是恢复的终点，客户端按 `after_seq` 重连即可补齐 Durable 历史。

## 前言

一个 Coding Agent 的会话 WebSocket 同时承担三件事：把历史事件按顺序重放给刚连上的客户端、把实时产生的事件推给所有订阅者、并在客户端读得慢时保护服务端不被拖住。旧端点 `/sockets/events/{id}` 把这三件事压在同一条出口上，任何一条慢连接都可能让发布路径跟着等待。

本文不介绍 WebSocket 协议，也不讨论前端重连库。它只追问一个问题：当历史与实时共用一条连接时，隔离点应该放在哪里，以及这个选择会引入哪些新的失败方式。下面先看旧端点的结构缺陷，再拆会话端点的三个机制与三条边界。

本文引用的源码锚点来自 `OpenHands/software-agent-sdk @ f0d5a3e3` 的 `session_socket.py` 与 `sockets.py`；代码块是按机制提炼的模型，不是逐行复制。

> **核心命题卡**
> - **核心问题**：当一条 WebSocket 既要重放历史、又要承接实时广播时，慢消费者应该被缓冲、被丢帧，还是被断开？
> - **核心判断**：把字节预算放进 `send()` 的同步准入，越界即断开连接；历史用 `after_seq` 重放补齐，因此断开不丢 Durable 帧。
> - **适用边界**：适合可重连、可按 seq 重放的会话型 WebSocket；不适合无法重放或要求单连接内绝不中断的场景。
> - **跳读索引**：旧端点缺陷 → §1；断开即背压 → §2；同步准入与单写者 → §3；`after_seq` 重放 → §4；首帧鉴权 → §5；代价与反例 → §6；判据反查 → 总结。

## §1 旧端点的三个缺陷来自同一条没有隔离的出口

旧端点把事件日志里的原始记录直接送进 socket。客户端收到的字节没有统一的类型信封，服务端也无法在出口处按帧类型区分历史与实时；一旦两类事件同时到达，先后顺序只能由磁盘顺序和推送时序碰运气。

更关键的是发布路径与连接路径没有分开。发布者向所有连接分发事件时，任何一条慢连接都会让分发循环停在 socket 上；连接越多，单条慢连接拖住整轮 fan-out 的概率越高。这不是某个客户端的局部问题，而是共享出口的结构问题。

![图 1 · 两个端点的出口结构](/images/openhands-session-socket-architecture.svg)

> **图 1**：旧端点把磁盘原始记录、历史与实时流放在同一条出口；会话端点用类型化信封区分帧，并在每连接 `_ConnectionWriter` 处隔开慢消费者与发布者。

会话端点的改动不是给旧路径加一个缓冲层，而是把出口变成每连接私有的写入队列。发布者仍然向所有连接分发，但它只调用 `send()` 做一次同步判定，不再等待任何 socket；真正的 `send_text` 只由该连接的 `_run()` 任务执行。

| 旧端点的缺陷 | 会话端点的机制 | 边界 |
| --- | --- | --- |
| 原始磁盘记录没有类型 | 帧统一为 `SessionFrameBase` 的类型化信封 | 客户端按类型处理，不再猜字节 |
| 历史与实时可能交错 | 类型化帧加每连接单一写者 | 写入顺序由同一个 `_run()` 串行化 |
| 慢消费者阻塞发布者 | `send()` 同步准入，`_run()` 单独 await socket | 慢连接只影响自己的队列 |

> **表 1**：三个缺陷指向同一个缺失的隔离点；会话端点把隔离点放在每连接写入队列，而不是放在发布者或磁盘上。

信封家族覆盖的不只是两种流。`DurableFrame`、`DeltaFrame`、`SyncFrame` 与 `TransientFrame` 并列在 `SessionFrameBase` 之下，`ItemStartedFrame`、`ItemAbortedFrame` 与 `ErrorFrame` 也各有位置。类型名本身就是客户端的分派依据，客户端不必再从字节形态猜事件类别。

| 帧类型 | 在类型系统中的位置 | 断线后本文如何处理 |
| --- | --- | --- |
| `DurableFrame` | 会话历史的持久帧 | 按 `after_seq` 从磁盘补齐 |
| `SyncFrame` | 与实时流并列的同步帧 | 不按磁盘重放处理，不能指望 `after_seq` 补出 |
| `DeltaFrame` | 与持久帧并列的增量帧 | 只保证在线期间送达，断线窗口不承诺补齐 |
| `TransientFrame` | 瞬时帧 | 与 `DeltaFrame` 同类，断线即失去发送机会 |
| `ItemStartedFrame` | 条目生命周期的起点 | 按在线信号处理，不进入持久重放假设 |
| `ItemAbortedFrame` | 条目生命周期的终点 | 同上 |
| `ErrorFrame` | 错误事件 | 同上 |

> **表 2**：帧类型不是装饰性的标签；它区分了哪些历史可以重放、哪些状态只能靠在线期间送达。

历史与实时的隔离点不在帧类型本身，而在两者的生产节奏。重放按磁盘页读取，一次 hop 处理 100 条；实时流由发布者 fan-out 驱动，节奏取决于事件产生速度。两类帧若落进同一条无类型出口，客户端无法判断一帧是历史还是刚发生的事件，顺序也会退化为调度竞争。

类型化信封把来源写进帧本身，每连接单一 `_run()` 再把两条来源的写出串行化。接缝因此可以只用一个 `after_seq` 表达：重放终点与实时起点落在同一个 seq 边界上，客户端无需猜测哪一段已经补齐。接缝的逐行实现不在本文证据范围内，可验证的合同只有这一条边界。

隔离点选在写入队列，而不是发布者或磁盘，有一个直接后果：发布者的 fan-out 循环不再包含 `await socket`。它只承担一次同步判定，判定失败就调用 `_fail` 断开这条连接。这样，慢消费者的影响半径被压缩到它自己的队列和连接。

## §2 溢出时断开连接而不是丢弃帧

`send()` 的签名返回 `bool`，但它的关键性质不是返回值，而是同步。它被设计成在 pub/sub fan-out 内直接执行，不 await socket；因此发布者不会因为某条连接读得慢而停在发送路径上。判定只有两条：单帧是否超过 `MAX_FRAME_BYTES`，入队后的待发字节是否超过 `MAX_PENDING_BYTES`。

任一条件越界，`send()` 调用 `_fail`：单帧过大记 `frame_too_large`，队列溢出记 `slow_consumer`。这里没有“先丢最旧的帧”或“只丢非关键帧”的分支；溢出直接结束这条连接。设计者把断开本身当成背压信号，而不是把队列当成可以无限吸收的缓冲区。

![图 2 · send() 的准入与断开路径](/images/openhands-connection-writer-backpressure.svg)

> **图 2**：`send()` 在 fan-out 内同步检查两条字节预算；通过则入队并唤醒 `_run` 排空，越界则 `_fail` 并关闭本连接；客户端按 `after_seq` 重连后重新进入 `send()` 准入，再入队补齐。

为什么不丢帧？因为 Durable 帧的语义是客户端可以依赖的历史。丢掉一帧 Durable，客户端看到的历史就出现缺口，而且这个缺口无法从连接状态里自愈；断开连接则不同，客户端重连时带上 `after_seq`，服务端可以从磁盘重新读出缺失区间。两害相权，断开的代价是一次重连，丢帧的代价是永久缺口。

`frame_too_large` 与 `slow_consumer` 的可恢复性并不相同。后者是队列暂时装不下，重连后历史仍可重放；前者是单帧本身就超过 `MAX_FRAME_BYTES`，只要这一帧还留在磁盘历史里，客户端带着 `after_seq` 重连就会在同一位置再次被拒。重连循环不会推进 seq，连接被反复关闭，断线重放从恢复手段变成毒丸路径。

这条边界提示预算检查必须前移到帧的生产端，或者在重放路径上把不可发送的帧升级为永久错误；现有源码证据没有描述后者的实现，因此这里只能把它标为设计边界。断开即背压的成立条件，是每一帧都既能在磁盘上重读，也能通过准入。

| 策略 | 队列行为 | 慢消费者代价 | 是否丢帧 |
| --- | --- | --- | --- |
| 无界缓冲 | 持续增长 | 内存无界 | 否，但最终耗尽内存 |
| 丢最旧帧 | 覆盖队头 | 队列有界 | 是，Durable 出现缺口 |
| 阻塞发布者 | `send()` await socket | 拖住整轮 fan-out | 否 |
| 断开连接 | `_fail` 后关闭 | 一次重连加一次重放 | 否，`after_seq` 补齐 |

> **表 3**：前三种策略把成本放在内存、历史完整性或发布者吞吐上；断开把成本放在客户端重连，但保住了 Durable 帧的完整性。

## §3 同步准入负责裁决，单个写任务负责排空

`_ConnectionWriter` 把“裁决”和“写”拆成两个执行位置。`send()` 在发布者的调用栈里同步完成字节预算判定、入队和唤醒；`_run()` 是该连接唯一的排空任务，循环取出 `_queue` 中的 payload，`await websocket.send_text(payload)`，并在队列排空后置位 `_idle`。发布者从不直接碰 socket。

把 `send()` 做成同步函数是一个有意的约束。异步 `send()` 会把发布者的 fan-out 变成 await 链：每条连接都要在分发循环里获得一次调度机会，慢 socket 的等待会沿着 await 链传回发布者。同步 `send()` 只做内存操作和一次判定，把真正的等待留给 `_run()`；代价是它不能承担任何阻塞 I/O，也不能在内部等待队列腾出空间。

```python
# 机制提炼模型（基于 evidence-manifest.md）
class _ConnectionWriter:
    max_frame_bytes = MAX_FRAME_BYTES
    max_pending_bytes = MAX_PENDING_BYTES

    def send(self, frame: SessionFrameBase) -> bool:
        # payload 与 size 是该帧编码后的字符串与字节数
        # 状态维护：closed_event 置位后不再接受新帧
        if self.closed_event.is_set():
            return False
        # 不变量 1：单帧字节数不得超过 MAX_FRAME_BYTES
        if size > self.max_frame_bytes:
            self._fail("frame_too_large")
            return False
        # 不变量 2：入队后的待发字节总量不得超过 MAX_PENDING_BYTES
        if self._pending_bytes + size > self.max_pending_bytes:
            self._fail("slow_consumer")
            return False
        # 状态维护：入队即清除 _idle，排空完成后再置位
        self._idle.clear()
        self._queue.append((payload, size))
        self._pending_bytes += size
        self._wake.set()
        return True
```

```python
# 机制提炼模型（基于 evidence-manifest.md）
# _ConnectionWriter 的排空任务
async def _run(self) -> None:
    while not self.closed_event.is_set():
        await self._wake.wait()
        while self._queue:
            payload, size = self._queue.popleft()
            # 不变量 3：只有本连接的写任务 await socket
            await self.websocket.send_text(payload)
            self._pending_bytes -= size
        self._wake.clear()
        self._idle.set()
```

```python
# 机制提炼模型（基于 evidence-manifest.md）
def _fail(self, reason: str) -> None:
    # 断因是连接级终止状态，不是单帧的丢弃记录
    self.drop_reason = reason
    self.closed_event.set()
    self._wake.set()

async def aclose(self) -> None:
    self._task.cancel()
    try:
        await self._task
    except asyncio.CancelledError:
        # 不变量 4：只吞掉 _task 自身被取消时的 CancelledError
        if not self._task.cancelled():
            raise
```

这两个方法共同维护一条不变量：`_pending_bytes` 只能在入队时增加、在 `send_text` 返回后减少。只要入队前先做预算检查，队列的字节总量就不会超过 `MAX_PENDING_BYTES`；只要只有一个 `_run()` 在消费，socket 的写入顺序就与入队顺序一致。发布者的并发度再高，也不会让同一连接出现两个写者。

| 字段 | 作用 | 失败或边界时的表现 |
| --- | --- | --- |
| `_queue` | 待发帧的 `(payload, size)` | 空队列时 `_run()` 等待 `_wake` |
| `_pending_bytes` | 已入队但未写出的字节总量 | 超过 `max_pending_bytes` 触发 `slow_consumer` |
| `_wake` | 唤醒 `_run()` 排空 | 入队后置位，避免写者空转 |
| `_idle` | 队列排空信号 | 排空后置位 |
| `closed_event` | 连接关闭标记 | `send()` 的前置守卫与 `_run()` 的循环条件 |
| `drop_reason` | 断因记录 | `_fail` 留下 `frame_too_large` 或 `slow_consumer` |
| `_task` | 唯一排空任务 | `aclose()` 取消它，并按 `task.cancelled()` 区分取消来源 |

> **表 4**：字段围绕同一条字节账本：入队加、写出减；关闭与断因是这条账本的终止状态。

关闭路径也遵循同一条所有权规则。`aclose()` 先取消 `_task`，再 await 它；asyncio 的取消在 await 点以异常形式抛入协程，因此被取消的任务会以 `asyncio.CancelledError` 结束，而调用 `aclose()` 的外部任务被取消时，同一个 await 点也会收到同类型异常。两种来源在异常类型上没有区别。

区分方式是 `task.cancelled()`：只有写任务自己确实处于 cancelled 状态时才吞掉异常，其余情况继续向上抛。否则一次进程级 shutdown 会在这里静默消失，上层再也看不到取消信号。这个细节不改变背压策略，但决定清理路径能否与上层取消组合。

## §4 after_seq 重放把断线变成可恢复的暂停

断开之所以能被接受，是因为恢复路径不依赖内存里的队列。重放从磁盘事件日志读取，按 `REPLAY_PAGE_SIZE = 100` 分页：每个 executor hop 读取 100 条事件，处理完一页再进入下一页。分页把一次长重放拆成多个 hop，避免单次读取把整段历史压进同一次操作。

`REPLAY_PAGE_SIZE = 100` 是一个固定的分页常量。页越大，单次 hop 从磁盘取出的记录越多，重放循环的迭代次数越少；页越小，单次 hop 的读取量越小，但重放要经过更多轮。当前实现把它定义为 `Final[int]` 常量，没有暴露成运行时参数，因此这个权衡是固定的，客户端无法按会话长度调整。

客户端重连时带上 `after_seq`，服务端从该序号之后继续读取。因为 Durable 帧已经在磁盘上，重连不会丢失断线期间的历史；丢失的只是这次连接的发送机会。这个合同有一个明确的前提：客户端必须实现重连，并且服务端必须能从磁盘按 seq 继续读。

重放与实时订阅的接缝由 seq 表达。客户端带 `after_seq` 重连，服务端从磁盘按页读出持久帧；实时流仍由 fan-out 推送。两者可以在同一连接上先后出现，客户端只依赖一条规则：持久历史到 `after_seq` 的边界为止，之后的状态由实时帧继续推进。接缝若重叠，按 seq 去重；若出现缺口，只能再次回到磁盘重放。

接缝的两个方向各有代价。先订阅后重放，实时帧可能先于历史到达，客户端需要按 seq 缓冲；先重放后订阅，两次操作之间的新事件会落进空窗，只能靠 seq 缺口发现并再次重放。把接缝钉在同一个 seq 上，本质是用一次去重换掉这两个窗口。

分页常量与字节预算之间存在耦合。重放每个 hop 读 100 条事件，这一页产生的帧仍要经过同一个 `send()` 准入；如果一页编码后的总字节接近或超过 `MAX_PENDING_BYTES`，或者上一页尚未被 `_run()` 排空，第二页就会命中 `slow_consumer` 并被断开。本文证据没有给出两个常量的具体数值，能确认的是条件而不是阈值：最坏一页的字节数必须小于待发预算，或者在页与页之间等待排空。

重放合同只覆盖 `DurableFrame`。`DeltaFrame` 与 `TransientFrame` 不在磁盘历史的补齐范围内：断线时它们失去的是发送机会本身，而不是一次可重试的暂停。客户端若把渲染状态只建立在增量或瞬时帧上，重连后只能从持久事件重建，或等待后续同步帧重新对齐；否则它看到的不是缺口，而是停留在旧状态。

| 恢复要素 | 作用 | 不成立时 |
| --- | --- | --- |
| `after_seq` | 指定重连起点 | 只能从头重放或出现缺口 |
| `REPLAY_PAGE_SIZE = 100` | 每个 executor hop 读取一页 | 读取粒度失去上界 |
| 磁盘事件日志 | 提供可重读的 Durable 历史 | 断线即永久丢历史 |

> **表 5**：恢复合同由三个要素共同成立；缺任何一项，断开就从“可恢复的暂停”退化为“数据缺口”。

## §5 首帧鉴权把凭据从 URL 里移出去

WebSocket 握手之后，把 `session_api_key` 放进查询串最省事，但 URL 会进入反向代理、负载均衡和访问日志；凭据落进日志后，轮换与审计都会变复杂。会话端点的首选路径改成连接后的第一条帧：`{"type":"auth","session_api_key":"key"}`。

服务端按固定优先级解析凭据：先看首帧 auth，再看已弃用的查询参数 `session_api_key`，最后看 `X-Session-API-Key` 请求头。首帧路径有一个 10 秒的等待上界，由 `_FIRST_MESSAGE_AUTH_TIMEOUT_SECONDS` 控制；超过这个窗口仍未认证的连接不会一直保持打开。

![图 3 · 三条凭据入口与首帧优先级](/images/openhands-ws-first-message-auth.svg)

> **图 3**：首帧 auth 是首选路径，凭据不进入 URL 与代理日志；查询参数已弃用但保留兼容，`X-Session-API-Key` 服务非浏览器客户端；首帧等待由 10 秒常量设界。

| 入口 | 优先级 | 凭据位置 | 主要代价 |
| --- | --- | --- | --- |
| 首帧 auth | 1 | 连接后的第一条帧 | 需要 10 秒未认证窗口与首帧处理 |
| URL 查询参数 | 2，已弃用 | URL | 凭据进入代理与访问日志 |
| `X-Session-API-Key` | 3 | 请求头 | 仅非浏览器客户端可用 |

> **表 6**：三条路径的优先级同时是一条暴露面排序：越靠前的入口越不依赖 URL，也越需要服务端维护连接状态。

10 秒不是鉴权耗时预算，而是未认证连接的最长存活窗口。它把“连接已建立但尚未证明身份”的状态限制在一个有限区间内；超过窗口仍未收到首帧 auth，服务端就不应继续把它当作潜在会话。这个常量只约束等待，不约束后续的凭据校验本身。

## §6 隔离把复杂度转移到了连接生命周期

这套设计没有消灭慢消费者，只是把它的影响限制在一条连接内。代价有三项：每个连接常驻一个 `_run()` 任务和一个以 `MAX_PENDING_BYTES` 为字节上界的队列；客户端必须实现 `after_seq` 重连与重放；服务端要为未认证连接保留最多 10 秒的等待窗口。连接数越大，前两项的固定成本越明显。

断开也不是没有副作用。一个反复断线又重连的客户端会反复触发重放，每次重放按 100 条一页读取磁盘；如果客户端在重放期间再次变慢，它会再次被断开。系统不会因此丢历史，但会用重复的磁盘读和重连开销换取内存有界。

另一个边界是鉴权窗口。首帧鉴权把凭据移出 URL，但也意味着连接在认证前已经建立；10 秒是这段未认证状态的上界，不是认证成功的保证。服务端仍要在窗口内完成凭据校验，否则连接会被关闭。

这套机制不承诺跨连接的一致广播，也不承诺单连接内绝不中断。它承诺的是：同一连接只有一个写者、字节总量有上界、Durable 历史可按 `after_seq` 重放。只要这三条成立，断开就是可恢复的暂停；只要有一条不成立，断开就退化成数据缺口。

| 失效条件 | 表现 | 为什么会突破承诺 |
| --- | --- | --- |
| 客户端不实现 `after_seq` 重连 | 断线后历史缺口 | 重放合同缺少客户端一半 |
| 单帧超过 `MAX_FRAME_BYTES` | `frame_too_large`，重连后在同一 seq 再次被拒 | 帧永远无法通过准入，重连不推进 |
| 一页重放字节超过 `MAX_PENDING_BYTES` | 重放途中 `slow_consumer`，连接关闭 | 分页粒度与字节预算不匹配 |
| 状态只依赖 `DeltaFrame` / `TransientFrame` | 断线后增量与瞬时状态缺失 | 重放合同只覆盖 `DurableFrame` |
| 待发字节超过 `MAX_PENDING_BYTES` | `slow_consumer`，连接关闭 | 消费者读得比发布者写得慢 |
| 首帧 10 秒内未到 | 未认证连接不再保持 | 鉴权窗口到期 |
| 连接数持续增长 | 任务与队列成本线性增长 | 每连接隔离的固定成本 |

> **表 7**：前六行是机制内的失败路径；最后一行是隔离策略的结构性成本，不是某个 bug。

这三条新边界指向同一个前提：断开之所以可恢复，是因为每一帧都能重新生成，也能通过准入。持久帧过大时，准入门永远打不开；分页突发超过预算时，重放会在途中被打断；状态只依赖增量帧时，重放根本没有对应记录。背压策略没有错，它只是把失败暴露在连接层。

验证这些边界不需要新机制，只需要把失效条件分别推到临界点。

| 最小实验 | 控制变量 | 观测量 | 判定 |
| --- | --- | --- | --- |
| 单连接限速 | 固定连接数与事件速率，只降低一个客户端读取速率 | 该连接 `slow_consumer` 的触发点，其他连接发送延迟 | 断开只作用于慢连接 |
| 重放页突发 | 固定 `after_seq`，增大单页编码后的总字节 | 第几页触发 `slow_consumer` | 页字节与预算的耦合点 |
| 首帧窗口 | 固定首帧到达时间，跨 10 秒边界 | 连接存活与关闭 | 未认证窗口的上界 |

> **表 8**：三个实验各自只改一个变量；它们验证的是边界条件，不是吞吐数字。

## 总结与重点回溯

这套设计的价值不在于让慢消费者消失，而在于把它的代价从发布者转移到一条连接的生命周期。字节预算、单一写者与 `after_seq` 重放共同把断开变成可恢复的暂停；三者任一缺失，断开就退化为数据缺口。

新增的边界同样明确：不可准入的持久帧会让重连循环变成毒丸，分页突发可能提前触发 `slow_consumer`，非持久帧不会被重放补齐。它们不是实现瑕疵，而是这套隔离策略的适用条件。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 慢消费者以断开结束，不以丢帧结束 | 客户端能按 `after_seq` 重连 | §2 | 图 2 / `session_socket.py:104-136` |
| `send()` 同步准入，发布者不 await socket | fan-out 内只做字节判定 | §2、§3 | 图 2 / `session_socket.py:69-75` |
| 每连接一个 `_run()` 排空队列 | 同一连接只有一个写者 | §3 | 图 1 / `session_socket.py:145-167` |
| 历史与实时不能交错 | 帧带类型，写入由单写者串行化 | §1 | 图 1 / `session_socket.py:1-8` |
| 重放按 100 条分页 | 磁盘事件可按 seq 续读 | §4 | 表 5 / `session_socket.py:61-62` |
| 首帧鉴权优先，10 秒设界 | 客户端能在窗口内发出首帧 | §5 | 图 3 / `sockets.py:4-12, 90` |

## 参考资料

- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-agent-server/openhands/agent_server/session_socket.py`（全文 608 行）——字节有界发送队列、慢消费者断连背压与 `REPLAY_PAGE_SIZE = 100` 历史重放。
- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-agent-server/openhands/agent_server/sockets.py`（全文 610 行）——首帧鉴权优先级与 10 秒 `_FIRST_MESSAGE_AUTH_TIMEOUT_SECONDS`。
