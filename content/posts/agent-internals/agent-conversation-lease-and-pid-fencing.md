---
title: "会话所有权租约如何用代际围栏拦截容器 PID 复用后的幽灵写入"
description: "以 OpenHands software-agent-sdk 的 conversation_lease.py 为样本，拆解 claim 在文件锁内的三条出口、TTL 与进程存活判据为何必须分离、/proc 启动时钟如何识别 PID 复用，以及代际围栏为何把幽灵写映射为 409 而不是 500。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "OpenHands", "并发控制", "租约", "进程管理"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 会话所有权租约如何用代际围栏拦截容器 PID 复用后的幽灵写入

**TL;DR：** 会话所有权不是一把进程内锁，而是一份带代际的文件租约。`claim()` 在 `.owner_lease.lock` 内判断续期、拒绝还是接管，接管时把 `generation` 加一；后续写入只要携带旧代际就会被拦截，映射为 409 而不是 500。更隐蔽的一层是 PID 复用：容器重启后同一个 PID 可能重新出现，只有 `/proc/<pid>/stat` 的启动时钟能证明它不是原来的 owner。

## 前言

会话状态被两个 writer 同时持有，最先坏掉的往往不是文件内容，而是因果顺序：后写入的旧状态覆盖先写入的新状态。进程内锁只能约束同一进程内的协程，进程重启、多个服务入口或一次容器漂移都会让它失效。

OpenHands 的 `software-agent-sdk` 把所有权做成 `owner_lease.json`：`owner_instance_id` 指明谁在写，`generation` 标记所有权纪元，`expires_at` 给出时间边界。`ConversationLease.claim()` 负责在文件锁内更新这三项，`_owner_is_dead()` 负责判断旧 owner 是否真的消失。

> **核心命题卡**
> - **核心问题**：同一份会话状态在重启、并发入口与容器 PID 复用的夹击下，如何保证任一时刻只有一个 writer 能写入，并让落后写入可被确定性地识别？
> - **核心判断**：关键不在把租约文件当作分布式锁，而在把“时间边界”“进程身份”“写入顺序”拆成三个可独立验证的判据，再用一次文件锁内的读判写把它们串起来。
> - **适用边界**：租约与写入都在 agent server 本机完成；跨主机只做退让，不构成跨机共识，也不替代数据库或对象存储上的版本号。
> - **跳读索引**：字段与不变量 → §1；claim 三条出口 → §2；TTL 与进程判据 → §3；启动时钟与 PID 复用 → §4；409 与 500 的分流 → §5；失效边界 → §6；总结反查 → §末。

---

## §1 会话所有权为什么必须落成文件里的三个字段

一份租约要同时回答三个问题：现在是谁在写、这是第几任 writer、这份权利什么时候失效。三者分别由 `owner_instance_id`、`generation` 与 `expires_at` 承担；删掉任何一个，失败模式都会换一种形式出现。

| 字段 | 回答的问题 | 缺失后的失败模式 |
| --- | --- | --- |
| `owner_instance_id` | 当前 owner 是谁 | 无法区分续期与接管，续期会被误当成抢占 |
| `generation` | 这是第几任 owner | 旧 writer 的延迟写无法与新 owner 的写区分 |
| `expires_at` | 所有权何时失效 | owner 崩溃后没有任何时间边界可供接管 |

> **表 1**：三个字段各自承担一条判据；租约的强度来自三者同时存在，而不是其中任何一个单独成立。

只有 owner 与 TTL 时，系统能回收崩溃进程留下的租约，却无法解释一个已经释放锁、仍在执行旧请求的 writer。只有 owner 与 `generation` 时，接管必须依赖进程判据，一旦判据不可用就没有兜底。三个字段合起来，才让“谁在写”与“写到第几代”成为两个独立可查的事实。

锁文件与 payload 文件是分开的两个名字（常量定义见 `conversation_lease.py` L19-24）：`.owner_lease.lock` 保护读改写序列，`owner_lease.json` 承载状态。锁保护的不是 JSON 内容本身，而是“读到的快照仍然有效”这个前提；把两者混成一个文件，只会让锁的语义依附于内容格式。

一个自然的替代方案是直接对 `owner_lease.json` 加锁，或用原子 `rename` 替换它；两者都不成立。`flock` 锁住的是文件所在的 inode，一旦写入方用 `rename` 换掉 payload，锁就跟着旧 inode 走，后来者拿到的是另一把锁；原子 `rename` 只保证读者看到完整的新版或旧版，却不保证两个 claim 基于同一份快照判定，后写者仍能覆盖先写者刚推进的代际。独立锁文件把两者的生命周期拆开，`.owner_lease.lock` 的 inode 不随 payload 替换而变化。

由此得到两条贯穿全文的不变量。第一，读、判、写必须发生在同一把文件锁内，否则两个 claim 会基于同一份快照各自接管。第二，接管必须让 `generation` 严格递增，否则旧代际与新代际无法排序，写围栏也就失去比较基准。

## §2 claim 的三条出口如何把抢占收敛为一次代际递增

![图 1 · claim 在文件锁内的三条出口](/images/openhands-lease-claim-fencing.svg)

> **图 1**：`claim()` 的三条出口都发生在同一把文件锁内，最终写回同一份 payload；差别只在 `generation` 是否递增，而它正是后续写围栏的锚点。

`ConversationLease.claim()`（L167-209）的第一件事不是读租约，而是拿锁。`FileLock` 的 `poll_interval` 被设为 `LEASE_LOCK_POLL_SECONDS = 0.002` 秒，而不是 filelock 默认的 50 毫秒：锁内只做一次读、一次判定与一次写，持有时间只有数毫秒，等待方察觉释放的延迟因此从最多 50 毫秒压到 2 毫秒量级。代价在争抢侧，等待者按更短间隔反复唤醒；一旦临界区变长，这份轮询开销会线性放大，所以该值只对毫秒级短锁成立。

持锁之后读到的 payload 是这一瞬间的快照，后续判定都以它为准。三条出口的差别只落在一个变量上，而它们共享同一套写入逻辑。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# payload 的读取与写回由 ConversationLease 内部完成，此处只展开判定与字段
LEASE_LOCK_POLL_SECONDS = 0.002   # filelock 默认 50 ms；锁只持有数毫秒
DEFAULT_LEASE_TTL_SECONDS = 45.0

def claim(self, owner_instance_id: str) -> LeaseClaim:
    lock = FileLock(str(self._lock_path))
    with lock.acquire(poll_interval=LEASE_LOCK_POLL_SECONDS):
        # 此时 owner_lease.json 的 LeasePayload 快照已读入 payload
        now = time.time()
        same_owner = payload["owner_instance_id"] == owner_instance_id

        # 不变量 1：同一时刻只有一个 owner 能穿过判定并写回租约
        if not same_owner and payload["expires_at"] > now \
                and not self._owner_is_dead(payload):
            raise ConversationLeaseHeldError

        # 不变量 2：接管必须让 generation 严格递增，旧代际随即失去写权
        generation = payload["generation"] if same_owner else payload["generation"] + 1
        # 下面三个字段随快照写回 owner_lease.json
        payload["owner_instance_id"] = owner_instance_id
        payload["generation"] = generation
        payload["expires_at"] = now + self._ttl_seconds
        return LeaseClaim(generation=generation, takeover=not same_owner)
```

同一 owner 再次调用时，代际保持 `payload["generation"]`，只把 `expires_at` 推到 `now + self._ttl_seconds`。这解释了续期为什么不会制造新纪元：它延长的是同一任期的寿命，而不是开启下一任。

拒绝分支要先同时满足三个条件：不是同一 owner、`expires_at > now`、且 `_owner_is_dead(payload)` 为假。三者同时成立才抛 `ConversationLeaseHeldError`，调用方得到的是明确的拒绝，而不是排队等待。

剩下的情况才允许接管，`generation` 取 `payload["generation"] + 1`，`LeaseClaim.takeover` 随之为真，调用方据此知道自己是否刚刚夺走了别人的写权。接管不是在锁外补偿，而是在同一临界区内完成读、判、写，因此两个并发 claim 不可能拿到同一个代际。

文件锁只解决互斥，代际才解决可见性。锁释放之后，旧 owner 仍可能拿着上一代 `generation` 发起写入；这正是 §5 的围栏要处理的窗口。

## §3 为什么 TTL 到期与进程已死必须分开判定

![图 2 · _owner_is_dead 的判定路径](/images/openhands-pid-reuse-proc-stat.svg)

> **图 2**：`_owner_is_dead` 先用字段与主机排除不可判定的租约，再把同主机的证据交给 `/proc` 状态、`os.kill` 与启动时钟三段判定。

`expires_at` 是一个时钟问题，`_owner_is_dead` 是一个身份问题。把两者合并成“过期即可接管”，会在 owner 只是暂停或被调度延迟时抢走仍然活跃的租约；反过来，只等 TTL，则崩溃恢复在默认配置下要白白等满 45.0 秒。

代码把顺序写得很清楚（`_owner_is_dead`，L211-230）：先看字段是否齐备，再看主机是否相同，最后才做进程级判断。缺 `owner_host` 或 `owner_pid` 的旧租约直接返回 `False`，保留 TTL-only 的既有语义；`owner_host` 不等于当前主机时同样返回 `False`，因为跨主机的 PID 号没有可比性。

这不是遗漏，而是向后兼容的代价。旧格式租约没有进程证据，唯一安全的做法是继续相信它直到 `expires_at`；新租约才有机会用 PID 判据提前接管。`_is_pid_alive` 的保守分支同理：遇到 `PermissionError` 或未知 `OSError` 时返回 `True`，宁可多等一个 TTL，也不误抢一个可能仍存活的 owner。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def _owner_is_dead(self, payload: LeasePayload) -> bool:
    # 不变量 3：缺字段的旧租约不做进程猜测，退回 TTL-only 语义
    if "owner_host" not in payload or "owner_pid" not in payload:
        return False
    # 不变量 4：跨主机的 PID 号没有可比性，只让 TTL 决定接管
    if payload["owner_host"] != _current_host():
        return False
    if not _is_pid_alive(payload["owner_pid"]):
        return True
    # 不变量 5：PID 存活不代表是同一个进程，启动时钟才是身份
    return payload["owner_started_at"] != _process_started_at(payload["owner_pid"])
```

## §4 PID 复用为什么只能靠启动时钟识别

`_is_pid_alive`（L75-99）先排除明显不可用的情况：`pid <= 0` 直接视为不存在，`/proc/<pid>/stat` 的 state 为 `Z`（僵尸）或 `X`（已死）也直接判死。剩下的情况才调用 `os.kill(pid, 0)`，它只做存在性探测，不向进程发送任何信号。

真正的难点在容器重启。PID 号在容器内会重新分配，一个被复用的 PID 能让 `os.kill` 成功，却指向完全不同的进程。`_read_proc_stat` 与 `_process_started_at`（L52-72）因此同时取出 `fields[0]` 的 state 与 `fields[19]` 的 start_time；后者是自系统启动以来的时钟滴答数，与 PID 组合才能唯一标识一次进程化身。

解析 `/proc/<pid>/stat` 还有一个工程细节：`comm` 字段可包含空格与括号，按空白直接切分会错位。代码先用 `stat.rfind(")") + 2` 跳到 `comm` 之后，再取字段；这个偏移不显眼，却是让 `fields[19]` 稳定落在 start_time 上的前提。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def _read_proc_stat(pid: int) -> tuple[str, str]:
    stat = Path(f"/proc/{pid}/stat").read_text()
    # comm 可能含空格与括号，先跳过最后一个右括号再切分
    fields = stat[stat.rfind(")") + 2:].split()
    return fields[0], fields[19]          # state, start_time（自启动起的时钟滴答）

def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    state, _ = _read_proc_stat(pid)
    if state in {"Z", "X"}:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (PermissionError, OSError):
        # 不变量 6：无法排除存活时保守返回 True，宁可等 TTL 也不误抢
        return True
    return True
```

| 证据 | 读到的值 | 对 owner 的结论 |
| --- | --- | --- |
| `/proc/<pid>/stat` 的 state | `Z` 或 `X` | 进程已死，可接管 |
| `os.kill(pid, 0)` | `ProcessLookupError` | 进程不存在，可接管 |
| `os.kill(pid, 0)` | `PermissionError` 或其他 `OSError` | 保守视为存活，拒绝抢占 |
| start_time 与 `owner_started_at` | 不一致 | PID 被复用，旧 owner 已死 |

> **表 2**：四类证据的读法与结论；保守分支把不确定性留给时间，而不是留给抢占。

`owner_started_at` 与当前 start_time 不一致时，`_owner_is_dead` 返回真：PID 还在，但它不是当初那个进程。反过来，两者一致时，即使 `os.kill` 只给出不确定的结果，保守分支仍把 owner 当作活着：无法排除存活，就不发起接管。这条比较把“号相同”与“进程相同”拆开，也是 PID 复用问题的真正落点。

## §5 代际围栏如何把幽灵写收敛为 409 而不是 500

![图 3 · 所有权冲突与服务器故障的 HTTP 边界](/images/openhands-lease-write-conflict-boundary.svg)

> **图 3**：所有权冲突有明确的异常类型，因此可以稳定映射到 409；只有与所有权无关的未映射异常才落到 500。

以图 3 为例，接管完成后新 owner 的代际是 42，旧 server 手里仍是 41。它继续发起的写并不违反文件锁——锁早已释放；违反的是代际契约。`conversation_lease.py` 只定义了 `ConversationOwnershipLostError`（L119-137）这个异常，围栏的调用点在写入侧，因此下面给出的是契约抽象，不是该文件里的函数。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# 写入侧围栏契约：调用点在写入路径，不是 conversation_lease.py 中的函数
# 不变量 7：写入必须携带代际；落后代际一律拒绝，不覆盖新 owner 的状态
# 1. ConversationLease.claim() 已在锁内把新 owner 的 generation 推进到 N
# 2. 写入路径从 owner_lease.json 读出当前租约的 generation
# 3. 请求携带的 generation 与当前值不等，即抛 ConversationOwnershipLostError
```

`ConversationOwnershipLostError`（L119-137）同时继承 `Conflict` 与 `RuntimeError`，HTTP 层因此把它映射为 409，而不是服务端错误。语义差别很实际：409 告诉客户端所有权已经过期，应重新读取租约再决定是否重试；500 则意味着服务端自身故障，需要告警与排障。

| 失败来源 | 异常语义 | HTTP | 客户端动作 |
| --- | --- | --- | --- |
| 代际落后于租约当前值 | `ConversationOwnershipLostError`，属 `Conflict` | 409 | 重新拉取租约，确认新 owner 后再决定重试 |
| 与所有权无关的未捕获异常 | 无 `Conflict` 语义，落入兜底处理 | 500 | 按服务端故障告警与排障 |

> **表 3**：两类失败的分流依据是异常语义，而不是错误消息或状态码的事后猜测。

把两者混为一谈的代价是双向的。把所有权冲突报成 500，会让客户端误以为服务不可用并放大重试；把真正的服务端故障报成 409，则会让监控看不到本该暴露的缺陷。异常类型是这条边界上唯一稳定的判据。

围栏保护的是“带代际的写”。任何绕过这道校验的写入路径都不在这层保护内；这一点必须在代码审查中显式检查，而不能假设租约文件本身能拦截所有写入。

## §6 这套机制的失效边界与复杂度债务

这套机制的强度来自四个前提，每一个都对应一条可失效的边界。

- **TTL 与墙上时钟**：缺 `owner_host` / `owner_pid` 的旧租约只能等满 `DEFAULT_LEASE_TTL_SECONDS = 45.0`，接管延迟最长是一个完整 TTL；租约不会自己易主，必须有新的 `claim()` 进入判定。`expires_at` 由 `time.time()` 写入，NTP 回拨只会推迟接管，前跳却可能让仍存活的 owner 被提前判为过期；45.0 秒相对毫秒级临界区留出的余量，正是吸收小幅跳变的缓冲，跳变接近该值时缓冲失效。
- **判据适用面**：`/proc/<pid>/stat` 只在提供该文件的宿主上可读，state 与 start_time 都来自它；跨主机时 `_owner_is_dead` 直接返回 `False`，把决定权交还时间。
- **作用范围**：租约落在 agent server 本机，`owner_host` 只用于同主机判定，不构成跨机共识；它解决的是多个 writer 争抢同一份会话状态，不是多副本之间的选主。
- **锁的契约**：`FileLock` 只约束走 `claim()` 的 writer；不读租约、不持锁的写入可以绕过互斥。代际围栏把可检测的旧写变成冲突，但检测的前提是写入路径愿意携带并校验 `generation`。

## 总结与重点回溯

回到开头的问题：会话所有权不是一把锁，而是一组可验证的声明。文件锁让读、判、写成为一次原子决策，`generation` 让旧 writer 的延迟写暴露出来，`/proc` 启动时钟让“PID 还活着”不再等于“owner 还活着”。

三者的分工也解释了各自的边界：TTL 处理时间，进程判据处理身份，代际处理顺序。缺少任何一层，系统都会在崩溃恢复、容器重启或延迟写这三种场景之一退化。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 读判写必须同处一把文件锁 | 所有 writer 都走 `claim()`；绕过锁的写不受约束 | §2 | 图 1 |
| 接管必须让 `generation` 递增 | 每条带代际的写都经过围栏校验 | §2、§5 | 图 1、图 3 |
| TTL 与进程判据必须分离 | 缺 `owner_host` / `owner_pid` 的旧租约退回 TTL-only | §3 | 图 2 |
| start_time 识别 PID 复用 | 依赖 `/proc/<pid>/stat` 可读 | §4 | 图 2、表 2 |
| 409 与 500 按异常语义分流 | 异常映射层保留 `Conflict` 语义 | §5 | 图 3、表 3 |

> **表 4**：五条工程判据的反查索引；每条都标注了成立前提与对应图表。

---

## 参考资料

- **Tier S 源码**：`OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-agent-server/openhands/agent_server/conversation_lease.py`（`ConversationLease.claim`、`ConversationLeaseHeldError`、`ConversationOwnershipLostError`、`LeaseClaim`、`LeasePayload`、`_owner_is_dead`、`_is_pid_alive`、`_read_proc_stat`、`_process_started_at`）。
- **常量锚点**：`LEASE_FILE_NAME`、`LEASE_LOCK_FILE_NAME`、`DEFAULT_LEASE_TTL_SECONDS = 45.0`、`LEASE_LOCK_POLL_SECONDS = 0.002`。
