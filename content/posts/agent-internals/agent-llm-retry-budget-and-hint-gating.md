---
title: "服务器 Retry-After 提示超限时终止重试而非截断等待的 LLM 调用预算模型"
description: "基于 OpenHands software-agent-sdk @ f0d5a3e3 的 retry_after.py 与 retry_mixin.py，拆解 LLM 重试如何把服务器 Retry-After 提示、指数退避与 2×timeout 超时预算合并成一组可终止的停止条件，以及多载体头部解析、完整超时摘要与 temperature=0 空响应修正各自守住的边界。"
publishedAt: "2026-12-08"
tags: ["LLM 重试", "OpenHands", "Retry-After", "超时预算", "Agent 工程"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 服务器 Retry-After 提示超限时终止重试而非截断等待的 LLM 调用预算模型

**TL;DR：** 重试链要同时回答两个问题，这一次等多久，以及还要不要继续等。OpenHands 的 software-agent-sdk 把两者拆开：等待取指数退避与服务器提示的较大值，提示超过 `retry_max_wait` 时直接停止而不是截断；超时类错误另有从序列起点计时的 `2 × timeout` 预算；完整超时与快速失败用 `0.05` 秒余量区分；`temperature=0` 的空响应则把下一次尝试提升到 `1.0`。代价是非超时错误没有墙钟上界。

## 前言

LLM 调用的失败很少是单点的。一次请求可能遇到 429、5xx、连接重置，也可能在流式响应中途静默超时。工程上最自然的补救是“失败就重试”，但重试本身要回答两个不同的问题：这一次该等多久，以及还要不要继续等。前者是等待计算，后者是停止判定。

把两者混在一个“最多重试 N 次”的计数器里，遇到服务器返回长 `Retry-After` 提示时就会同时失去两个边界：等待被截断到本地上限，停止判定又看不到原始提示，循环于是落在服务器明确拒绝的时间窗里继续重试。本文以 `OpenHands/software-agent-sdk @ f0d5a3e3` 的 `retry_after.py` 与 `retry_mixin.py` 为唯一源码锚点，讨论这套拆分解决了什么，又在哪些地方留下边界。

> **核心命题卡**
> - **核心问题**：当服务器返回的 Retry-After 提示远大于调用方愿意等待的时长时，重试链应当截断等待、照单全收，还是立即停止并把失败交还调用方？
> - **核心判断**：提示表达的是服务器要求等待的时长或最早可重试时刻，只能延长等待，不能被截断后照常重试；超过 `retry_max_wait` 的提示必须在睡眠前终止重试。等待计算与停止判定必须分开，否则尝试次数、墙钟预算与服务器节流会互相掩盖。
> - **适用边界**：适用于以异常对象携带 HTTP 响应头的 LLM 调用重试；`2 × timeout` 预算只覆盖 `LiteLLMTimeout`，不覆盖 429 或 5xx 等非超时错误；本文登记的门禁里没有与调用方剩余 deadline 比较的分支。
> - **跳读索引**：三条约束 → §1；提示门禁与选型对比 → §2；头部解析 → §3；超时预算 → §4；温度提示 → §5；失效边界 → §6；决策清单 → §7；总结与重点回溯 → §末。

---

## §1 重试的真实约束是尝试次数、墙钟时间与服务器节流三条独立预算

重试不是把同一个请求再发一次那么简单。每一次失败都同时消耗三样东西：调用方还能容忍的尝试次数、调用方还能容忍的墙钟时间，以及服务器愿意再次接客的时刻。三者互相独立，任何一个缺失，另外两个都无法单独构成终止条件。

只有尝试次数时，四段 64 秒的等待就足以把调用方拖过数分钟；只有墙钟预算时，一个要求等 300 秒的提示仍然可能让循环睡过调用方的 deadline；只有服务器提示时，没有提示的连续 5xx 会退化为立即重试。三条约束必须分别可见，才能分别触发。

从机制上看，重试链可以拆成两个判定函数。`wait(state)` 只回答“这一次睡多久”，输入是指数退避参数与提示；`stop(state)` 只回答“还要不要再试”，输入是尝试次数、提示阈值与已耗时。两个函数读取不同的状态字段，也就可以被独立测试、独立观测。

这套拆分不是形式上的整洁。合并之后最典型的 bug 是等待被截断，但停止判定看不到原始提示，于是循环在一个服务器明确拒绝的时间窗里继续重试。下面两节分别处理这两个函数，先看停止与等待如何在同一个装饰器里组合。

---

## §2 服务器提示只能延长等待，超过上限时必须停止而不是截断

`Retry-After` 表达的是服务器要求调用方等待的时长，或者最早可重试的时刻；它不是调用方可以单方面压缩的建议值。等待短于提示，重试大概率再次被拒；等待等于提示，才满足服务器的节流契约。因此等待计算取 `max(指数退避, 提示)`，提示只能把等待拉长，不能被退避缩短。

![图 1 · 重试链的等待计算与停止门禁](/images/fig-1-retry-gates.svg)

> **图 1**：提示只改变等待时长，是否继续等待由尝试次数、长等待与超时预算三个门禁分别决定，全部未触发时才进入下一次尝试。

图里除了不可重试的分类分支，还有三个停止门禁。尝试次数门禁只读计数器；长等待门禁读的是原始提示，而不是截断后的等待；超时预算门禁只读 `seconds_since_start` 与错误类型。把三条门禁画成独立入口，是为了让任何一个门禁触发时，日志里都能指出是哪条约束先到期。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# 不变量 1：只对瞬时错误重试，配额耗尽即使瞬时也必须排除。
transient = (
    retry_if_exception_type(exception_types)
    | retry_if_exception(is_transient_http_error)
) & retry_if_exception(lambda e: not is_quota_exhaustion_error(e))

def _wait(retry_state):
    # 不变量 2：提示只能延长等待，不能缩短指数退避。
    return max(
        exponential_wait(retry_state),
        retry_after_seconds(retry_state.outcome.exception()),
    )

# 不变量 3：提示超过 retry_max_wait 时停止，而不是把等待截断到上限。
stop = stop_after_attempt(num_retries) | _StopBeforeLongWait(retry_max_wait)
if timeout is not None:
    # 不变量 4：预算从序列起点计 2×timeout，只约束超时类错误。
    stop |= _StopAfterTimeoutBudget(TIMEOUT_RETRY_BUDGET_MULTIPLIER * timeout)
```

`_StopBeforeLongWait` 的判定发生在睡眠之前。提示 120 秒、`retry_max_wait` 为 64 秒时，循环不会先睡 64 秒再决定，而是立即停止。这个顺序决定了失败语义：调用方拿到的是一个明确的“服务器要求等待过久”，而不是一次已经花掉 64 秒、结果仍然失败的尝试。

错误分类是同一层的另一道门。`transient_error_condition` 先把异常类型与瞬时 HTTP 错误取并集，再与“非配额耗尽”取交集。配额耗尽即使表面上是瞬时错误，也不会在短重试窗口内恢复；把它排除在重试之外，避免用有限的尝试预算去追一个不会在分钟级恢复的状态。`is_transient_http_error` 与 `is_quota_exhaustion_error` 的内部状态码清单未登记在 evidence-manifest，本文不展开。

| 对比维度 | A 固定次数加固定等待 | B 纯指数退避 | C 提示截断到上限 | D 提示门禁加双预算 |
| --- | --- | --- | --- | --- |
| 等待来源 | 固定值 | 退避 | `max(退避, 提示)`，但提示先截断 | `max(退避, 提示)`，提示不截断 |
| 300 秒提示的行为 | 无视，按固定值等待 | 无视，按退避等待 | 等 64 秒后重试 | 立即停止并抛出 |
| 服务器节流契约 | 不满足 | 不满足 | 部分满足 | 满足 |
| 单次等待上界 | 固定值 | `retry_max_wait` | `retry_max_wait` | `retry_max_wait`，超限不等待 |
| 失败语义 | 尝试耗尽 | 尝试耗尽 | 尝试耗尽 | 长等待拒绝或尝试耗尽 |
| 主要债务 | 重试风暴 | 长提示被无视 | 在拒绝窗口内重试 | 非超时错误缺少墙钟上界 |

> **表 1**：C 与 D 的差别不在等待时长，而在是否把服务器的最早可重试时刻当成不可协商的停止条件。

选型表里最容易争议的是 C 与 D。C 把长提示截断到上限，表面上尊重了服务器，实际上把“最早可重试时刻”改写成了“我愿意等多久”；D 保留原始提示做门禁，超限就停。两者的差别不在等待时长，而在失败语义：C 把一次注定失败的重试记在尝试预算上，D 把长等待直接暴露为终止原因。

`max` 还有一个方向性：提示不能缩短指数退避。服务器说 5 秒后可重试，不代表本地可以放弃 8 秒的最小退避；退避保护的是连续失败下的重试密度，提示保护的是单个服务器的节流窗口。两者取较大值，才同时满足。

---

## §3 提示的可信度取决于多载体采集与两种时间表达的解析

提示能否被信任，取决于采集面是否完整。异常对象上可能同时存在三组头：`error.response.headers`、`error.headers` 与 `error.litellm_response_headers`。只读其中一组，就会漏掉另外两组里更长的等待值。

![图 2 · Retry-After 提示的采集与解析路径](/images/fig-2-hint-extraction.svg)

> **图 2**：三个头部载体先归一化名称，再分数值与 HTTP-date 两条解析路径，只有有限非负的值才进入最大值比较。

头部名称大小写不敏感，provider 还可能加 `llm_provider-` 前缀。实现先小写化，再剥前缀，然后只匹配 `retry-after` 与 `retry-after-ms`。这一步看似琐碎，却决定了带前缀的响应头是进入解析还是被静默忽略。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def _parse_delay(value: str, milliseconds: bool) -> float | None:
    try:
        # 不变量 5：毫秒表达先除以 1000，秒级数值直接读取。
        delay = float(value) / 1000 if milliseconds else float(value)
    except (TypeError, ValueError):
        # 不变量 6：HTTP-date 无时区信息时按 UTC 归一。
        try:
            parsed = parsedate_to_datetime(value)
        except (TypeError, ValueError):
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=UTC)
        delay = (parsed - datetime.now(UTC)).total_seconds()
    # 不变量 7：只接受有限且非负的延迟，NaN 与负数都不得进入比较。
    return delay if math.isfinite(delay) and delay >= 0 else None
```

`_parse_delay` 同时处理两种表达。数值型直接按秒读，毫秒型先除以 1000；HTTP-date 走 `parsedate_to_datetime`，无时区信息时补 UTC。最后一道门禁只保留有限且非负的值，NaN 会污染 `max`，负数没有等待语义。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def retry_after_seconds(error: BaseException | None) -> float:
    longest = 0.0
    if error is None:
        return 0.0
    # 不变量 8：三个头部载体都要检查，不能只读其中一个。
    for headers in (
        error.response.headers,
        error.headers,
        error.litellm_response_headers,
    ):
        for name, value in headers.items():
            # 不变量 9：名称小写化并剥离 llm_provider- 前缀后再匹配。
            key = name.lower()
            if key.startswith("llm_provider-"):
                key = key.removeprefix("llm_provider-")
            if key not in ("retry-after", "retry-after-ms"):
                continue
            # 不变量 10：多载体多值取最大，最保守的等待优先。
            delay = _parse_delay(value, milliseconds=(key == "retry-after-ms"))
            longest = max(longest, delay or 0.0)
    return longest
```

多个载体给出不同值时取最大，而不是取第一个命中的值。这个选择偏保守：服务器节流窗口通常以最长的那个为准，提前重试不会因为另一个头较短而变得安全。全部无效时返回 `0.0`，把“没有提示”与“提示为零”统一成同一个等待下界。

| 输入形态 | 归一化动作 | 进入比较的条件 | 失守后的表现 |
| --- | --- | --- | --- |
| `error.response.headers` 中的 `retry-after` | 小写名匹配，数值秒或 HTTP-date | 有限且非负 | 漏读则低估等待 |
| 同上的 `retry-after-ms` | 数值除以 1000 | 有限且非负 | 丢失亚秒精度，等待偏短 |
| `error.headers` 与 `error.litellm_response_headers` | 先去 `llm_provider-` 前缀，再匹配 | 有限且非负 | 带前缀的头被静默忽略 |
| 无时区的 HTTP-date | `parsedate_to_datetime` 后补 UTC | 解析成功且非负 | 时区偏移导致等待错位 |
| 多载体给出不同值 | 全部解析后取最大 | 至少一个有效 | 取首个命中可能提前重试 |

> **表 2**：采集面、名称归一化与有效性门禁三者缺一，提示就会从“服务器节流信号”退化为“偶然读到的数字”。

这里有一个容易误读的点：`0.0` 不是“服务器允许立即重试”的证据，而是“没有解析到可用提示”的缺省值。把它当成显式许可，会让退避成为唯一的等待来源。反过来，把 HTTP-date 当成字符串直接比较，也会让一个合法的未来时刻得到错误的先后关系。

---

## §4 超时预算从重试序列起点计量两个完整超时

超时是另一条独立的预算。`_StopAfterTimeoutBudget` 接收 `2 × timeout`，用 `retry_state.seconds_since_start` 判断是否耗尽。它计的是从重试序列起点开始的墙钟时间，不是单次尝试的耗时，也不是距离上一次失败的间隔。

![图 3 · 超时预算与完整超时摘要的时间轴](/images/fig-3-timeout-budget.svg)

> **图 3**：完整单次超时在 2T 预算处停止并附加摘要，快速连接失败在尝试次数耗尽时原样抛出。

这条预算的适用范围被 `isinstance(error, LiteLLMTimeout)` 收窄了。只有超时类错误会触发墙钟预算；429、5xx 或连接错误即使重试多次，也只受尝试次数与长等待门禁约束。

```python
# 机制提炼模型（基于 evidence-manifest.md）
class _AttemptClock:
    def __init__(self):
        # 不变量 11：计时以 RetryCallState 为键，并发调用不共享时间戳。
        self._started = WeakKeyDictionary()

    def mark(self, retry_state):
        self._started[retry_state] = time.monotonic()

class _StopAfterTimeoutBudget:
    def __init__(self, budget):
        self.budget = budget

    def __call__(self, retry_state):
        error = retry_state.outcome.exception()
        # 不变量 4：2×timeout 的预算只对 LiteLLMTimeout 生效。
        return (isinstance(error, LiteLLMTimeout)
                and retry_state.seconds_since_start >= self.budget)

def _raise_with_timeout_summary(timeout, clock):
    # 不变量 12：完整单次超时才附加摘要，快速失败原样抛出。
    last_attempt_seconds = clock.last_attempt_seconds()
    if last_attempt_seconds >= timeout - _TIMEOUT_CLOCK_SLACK_SECONDS:
        raise TimeoutError(TIMEOUT_EXHAUSTED_PHRASE)
    raise
```

按默认常量，提示侧的单次等待不会超过 64 秒，退避侧的等待由 `retry_max_wait=64` 限制；在 `stop_after_attempt` 语义下，5 次尝试之间至多 4 段等待，仅睡眠项就可能达到 256 秒。如果错误不是超时，这条链没有额外的墙钟上界。这个数字不是压测结果，而是从 `retry_max_wait=64` 与 `num_retries=5` 直接推出的上界。

计时键是 `RetryCallState`，容器是 `WeakKeyDictionary`。装饰器可能被多个并发调用共享，如果把开始时间存在实例字段上，后一个调用会覆盖前一个的起点，预算就会按别人的时间计算。以每次重试状态为键，计时与调用一一对应；弱引用键让已经结束、不再被引用的状态可以被回收。

`_AttemptClock` 用 `time.monotonic()`，而不是墙上时钟。墙上时钟会被 NTP 校正或手动改时向后跳，耗时计算可能出现负值；单调时钟只保证递增，适合测间隔。

`_raise_with_timeout_summary` 用 `timeout − 0.05` 区分完整单次超时与快速失败。`_TIMEOUT_CLOCK_SLACK_SECONDS = 0.05` 在 manifest 中被记为约 16ms Windows 定时器 tick 的余量。完整单次超时的耗时接近 `timeout`，减去余量后仍能判定；流空闲或连接阶段的快速失败通常远小于该阈值，原样抛出。

这两种失败的处置方向不同。完整超时说明模型在单次请求内没有完成，问题可能在模型负载、输出长度或上游排队；快速失败说明连接或流在早期就断了，问题可能在连接池、代理或网络。把两者都写成“模型超时”，排障会从模型负载查起，而真正的问题可能在传输层。

| 门禁 | 触发条件 | 作用对象 | 不触发时的后果 |
| --- | --- | --- | --- |
| 尝试次数 | `stop_after_attempt(num_retries)` | 所有错误 | 重试次数无上界 |
| 长等待 | `retry_after_seconds(error) > retry_max_wait` | 带提示的错误 | 在服务器拒绝窗口内睡眠 |
| 超时预算 | `isinstance(error, LiteLLMTimeout)` 且 `seconds_since_start >= 2 × timeout` | 仅超时类错误 | 超时链可超过 2T |

> **表 3**：三个门禁的输入互不相同；超时预算是唯一按墙钟计量的门禁，也是唯一不覆盖全部错误类型的门禁。

表格最后一行是这套机制最重要的边界。`2 × timeout` 只对 `LiteLLMTimeout` 生效；一个被判定为瞬时的 429 携带 60 秒提示时，提示没有超过 64 秒门禁，循环至少睡 60 秒再试，而墙钟预算不会介入。如果调用方自己的 deadline 是 30 秒，这条链会在第 30 秒之后继续睡，直到外部取消。

登记的门禁里没有与调用方剩余 deadline 比较的分支，这不是实现缺陷，而是预算覆盖范围的边界；需要由上层补一个总 deadline。把 `2 × timeout` 当成“所有错误的总超时”，会在非超时错误上得到一个看起来已经受控、实际上没有墙钟上界的重试链。

---

## §5 温度提升只在确定性空响应上打破重复

`temperature=0` 的空响应是另一类提示。温度为零时解码是确定性的，同样的输入与原样重试大概率得到同样的空响应；继续增加尝试次数，只是在重复一次没有新信息的抽签。

`_build_before_sleep` 在 `LLMNoResponseError` 且 `temperature` 精确为 0 时，把下一次尝试的温度提升到 `1.0`。这不是扩大重试次数，而是改变下一次尝试的采样条件：既然确定性路径给出了空响应，就让下一次走一条有随机性的路径。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def _build_before_sleep(kwargs):
    def before_sleep(retry_state):
        error = retry_state.outcome.exception()
        # 不变量 13：只有 LLMNoResponseError 且 temperature 精确为 0 才改写。
        if isinstance(error, LLMNoResponseError) and kwargs.get("temperature") == 0:
            # 不变量 13：None 表示未设置，非零值已有随机性，两者都不改写。
            kwargs["temperature"] = 1.0
    return before_sleep
```

`None` 与非零值不改写。`None` 表示调用方没有显式设置温度，provider 默认值可能已经带有随机性；非零值本身就不是确定性解码。只有精确的 0 才落进“原样重试必然复现”的陷阱。

代价是输出分布被改写。对于依赖 `temperature=0` 保证可复现性的任务，提升到 `1.0` 是用确定性换可用性；切片没有登记下一次尝试之后是否恢复 0，因此不要把一次提升当成永久配置。这里的判断只覆盖 `LLMNoResponseError`，其他类型的空输出不在 manifest 的登记范围内。

---

## §6 这套门禁的失效边界与常见反例

这套门禁的失效边界不在实现细节，而在约束覆盖范围。下面九类反例可以分成三组：破坏服务器节流契约、误判失败性质、以及把配置或预算的覆盖范围想得比实际更宽。

| 反例 | 直接后果 | 根因 | 应对 |
| --- | --- | --- | --- |
| 把 300 秒提示截断成 64 秒后重试 | 在服务器明确拒绝的窗口内继续撞墙 | 把提示当可协商上限 | 提示超限即停，把失败交还调用方 |
| 睡完整提示但不看调用方剩余 deadline | 调用方已超时，睡眠没有意义 | 提示只与 `retry_max_wait` 比较 | 在调用层补外部 deadline，或把剩余时间传入门禁 |
| 对配额耗尽重试 | 延迟错误暴露，浪费尝试 | 把瞬时当成可恢复 | 用 `is_quota_exhaustion_error` 排除 |
| 快速连接失败也写“模型超时” | 排障方向错误 | 未区分末次尝试耗时 | 用 `timeout − 0.05` 判定完整超时 |
| `temperature=0` 空响应原样重试 | 确定性复现同一空响应 | 重试没有引入新随机性 | 下一次尝试提升到 `1.0` |
| 并发调用共享实例级开始时间 | 预算按别人的起点计算 | 计时键不是 `RetryCallState` | 用 `WeakKeyDictionary` 按状态计时 |
| 只读 `retry-after` 忽略毫秒头与前缀头 | 等待被低估 | 采集面不完整 | 三载体、两名称、去前缀 |
| 调大 `retry_max_wait` 只想到退避 | 长等待门禁同步放宽 | 两个语义共用一个常量 | 拆分配置或明确接受耦合 |
| 认为 `2 × timeout` 覆盖所有错误 | 429 长提示链没有墙钟上界 | 预算只对 `LiteLLMTimeout` 生效 | 对非超时错误另设总 deadline |

> **表 4**：前三条破坏服务器节流契约，中间三条误判失败性质，后三条暴露配置与预算的覆盖边界。

最值得提前设计的是非超时错误的长提示链。提示没有超过 64 秒门禁时，循环会至少按提示睡眠，而超时预算不会介入；如果调用方有自己的 deadline，这段睡眠可能完全发生在调用方已经放弃之后。把提示门禁与外部 deadline 分开配置，是比调大 `retry_max_wait` 更直接的修复。

第二个隐蔽点是 `retry_max_wait` 的双语义。它同时出现在指数退避参数与 `_StopBeforeLongWait` 门禁中：调大它，既放宽退避区间，也放宽长等待门禁。只想让退避更耐心、却不想接受更长的服务器提示时，需要把两个阈值拆开配置。

第三个边界是严格大于。`_StopBeforeLongWait` 的条件是 `retry_after_seconds(error) > max_wait`，提示恰好等于 64 秒时不会停止，循环会等待 64 秒。这是门禁的边界值，不是 bug；配置时需要知道 64 秒本身是允许通过的。

---

## §7 可直接落地的重试链决策清单

把上面的机制收束成一张落地清单。清单的顺序不是随意的：先分类错误，决定哪些失败值得重试；再计算等待，决定这一次睡多久；最后设置停止与观测，决定何时放弃、如何解释失败。

| 决策点 | 落地做法 | 依据 |
| --- | --- | --- |
| 错误分类 | 先排除配额耗尽，再判断瞬时错误；不要枚举未登记的状态码 | 不变量 1 |
| 等待计算 | `max(指数退避, 提示)`，禁止 `min` 或只用提示 | 不变量 2 |
| 长提示 | 提示严格大于 `retry_max_wait` 时立即停止，不截断 | 不变量 3 |
| 尝试上限 | 把 `num_retries` 作为尝试次数上限，记录实际尝试数 | `stop_after_attempt` |
| 超时预算 | 仅在设置 `timeout` 时启用 `2 × timeout`，并标明只覆盖超时 | 不变量 4 |
| 非超时错误 | 另设调用级总 deadline，因为超时预算不覆盖 429 与 5xx | 表 3 |
| 计时 | 以 `RetryCallState` 为键，用单调时钟测耗时 | 不变量 11 |
| 超时摘要 | 用 `timeout − 0.05` 判定完整超时，快速失败原样抛出 | 不变量 12 |
| 温度提示 | 仅对 `temperature == 0` 的 `LLMNoResponseError` 提升到 `1.0`，并记录改写 | 不变量 13 |
| 观测 | 记录每次等待、提示来源、触发门禁与最终错误类型 | 表 3、表 4 |

> **表 5**：清单按“先分类、再算等待、最后定停止与观测”排序，前三步确定重试对象、等待口径与长提示处理，后七步确定停止条件、计时与观测。

清单里最容易被跳过的是最后一项观测。日志如果只记录“重试失败”，就无法区分是提示超限、尝试耗尽还是超时预算耗尽；三者的处置方向完全不同，提示超限要改调用节奏，尝试耗尽要看下游稳定性，预算耗尽要查模型耗时。把门禁名称与提示来源写进同一条日志，才能让下一次排障从证据开始，而不是从猜测开始。

---

## 总结与重点回溯

这套实现的核心不是“重试五次”，而是把重试链拆成等待计算与停止判定两组独立约束。提示只能延长等待，超过上限就必须在睡眠前停止；超时预算从序列起点计时，只覆盖超时类错误；完整超时与快速失败用 0.05 秒的余量区分；确定性空响应则通过提升温度改变下一次采样。

代价同样清楚。非超时错误没有墙钟上界，长提示链可能把调用方拖过自己的 deadline；`retry_max_wait` 同时承担退避参数与门禁阈值，调参时两个语义一起变化；温度提升改写了输出分布，对可复现性有要求的任务需要额外记录。这些不是实现的瑕疵，而是机制覆盖范围的边界。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 等待与停止必须分离 | 两者输入不同，合并会掩盖门禁 | §2 | 图 1；`retry_mixin.py:L34-260` |
| 提示只能延长等待 | 提示表达服务器要求的等待或最早可重试时刻 | §2 | 不变量 2 |
| 长提示立即停止 | 提示严格大于 `retry_max_wait` | §2 | 表 1；不变量 3 |
| 三载体采集 | 异常上可能同时存在三组头 | §3 | 图 2；`retry_after.py:L1-67` |
| 名称归一化 | 大小写不敏感且可能有 provider 前缀 | §3 | 表 2；不变量 9 |
| 仅接受有限非负值 | NaN 与负数没有等待语义 | §3 | 不变量 7 |
| 多值取最大 | 最保守的节流窗口优先 | §3 | 不变量 10 |
| 超时预算从序列起点计 | 仅 `LiteLLMTimeout`，且预算为 `2 × timeout` | §4 | 图 3；表 3 |
| 完整超时才附加摘要 | 阈值 `timeout − 0.05`，快速失败原样抛出 | §4 | 不变量 12 |
| 温度提升只针对 0 | `None` 与非零值不改写 | §5 | 不变量 13 |
| 非超时错误无墙钟预算 | 需要在调用层补总 deadline | §6 | 表 4 |
| `retry_max_wait` 双语义 | 调大它同时放宽退避与长等待门禁 | §6 | 表 4 |

> **表 6**：判据按“等待、采集、预算、边界”排列，前三组说明单次重试的等待与停止依据，最后一组说明调用方为何还需要在外层再设一道 deadline。

> 源码锚点：`OpenHands/software-agent-sdk @ f0d5a3e3`，`openhands-sdk/openhands/sdk/llm/utils/retry_after.py`（L1-67）与 `openhands-sdk/openhands/sdk/llm/utils/retry_mixin.py`（L34-260）；行号以 evidence-manifest 登记为准。

## 参考资料

- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/llm/utils/retry_after.py:L1-L67`——`Retry-After` 数值/HTTP-date 解析与多来源 header 合并。
- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/llm/utils/retry_mixin.py:L34-L260`——重试预算常量、`_StopBeforeLongWait` / `_StopAfterTimeoutBudget`、时钟与退避等待组合。
