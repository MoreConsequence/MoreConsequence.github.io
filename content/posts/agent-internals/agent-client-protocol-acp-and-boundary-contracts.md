---
title: "ACP 边界契约如何把动态协议对象收敛成类型化契约"
description: "从 openhands-sdk 的 acp_contracts.py 与 _OpenHandsACPBridge 源码出发，拆解 ACP 协议对象归一化、双锁两阶段串行化、入口脱敏、stdout 噪声过滤与取消排空重启的边界契约。"
publishedAt: "2026-12-08"
tags: ["ACP", "Agent Runtime", "协议边界", "并发控制", "OpenHands"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# ACP 边界契约如何把动态协议对象收敛成类型化契约

**TL;DR：** ACP 的工程难点不是把 JSON 映射成对象，而是决定哪些不确定性允许在边界内存在。`openhands-sdk` 用 `acp_contracts.py` 把 RootModel、configOptions 与 UNSTABLE models 的探测收敛成 `normalize_*` / `extract_*`，用 `_OpenHandsACPBridge` 的双锁两阶段把回调重入变成可判定的死锁边界，再用入口遮蔽、stdout 准入与排空超时重启守住秘密和会话身份。

## 前言

ACP 把 IDE 与 Agent 放在一条 JSON-RPC 风格的进程边界两侧，但协议包本身并不稳定。`agent-client-protocol 0.8.x` 会用 Pydantic `RootModel` 包装部分 options，`configOptions` 与 `UNSTABLE` 的 legacy `models` 块同时存在，鉴权与错误字段也会随版本变化。

如果动态探测散落在 `ACPAgent`、桥接回调与工具累加器中，一次协议升级就会变成全链路回归。`openhands-sdk` 的做法是把探测关进 `acp_contracts.py`，把线程所有权关进 `_OpenHandsACPBridge`，把取消后的恢复关进排空与重启函数。

> **核心命题卡**
> - **核心问题**：当 ACP 协议对象同时存在 RootModel 包装、configOptions 与 UNSTABLE legacy 字段时，运行时如何避免把动态探测、锁重入与取消恢复的复杂度扩散到整个 `ACPAgent`？
> - **核心判断**：把版本兼容与字段探测压缩在 `acp_contracts.py` 的 `Protocol` 与 `normalize_*` / `extract_*` 边界内，下游只消费类型化 dataclass；并发、脱敏与取消恢复各自用一条可判定的不变量守住线程与进程边界。
> - **适用边界**：结论来自 `OpenHands/software-agent-sdk @ f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35` 的源码阅读，不覆盖其他 ACP 实现；tool-call 与最终消息的顺序依赖 ACP server 排空通知。
> - **跳读索引**：边界模型 → §1；来源分歧 → §2；桥接并发 → §3；入口脱敏 → §4；取消重启 → §5；stdout 准入 → §6；持久化边界 → §7；失效条件 → §8；总结反查 → §末

---

## §1 动态协议的第一性风险是探测扩散而不是字段缺失

边界契约要解决的不是“某个字段可能不存在”，而是“谁知道某个字段可能不存在”。字段缺失只会让一个分支失败；探测扩散会让每一次协议升级都变成跨模块回归。

`acp_contracts.py` 把动态属性探测、`RootModel` 解包与 `UNSTABLE` 扩展的读取全部收进边界函数。`ACPAgent` 及其 helper 只通过直接属性访问消费 typed dataclass 与 `@runtime_checkable` `Protocol`，不再自己判断字段形状。

![图 1 · ACP 边界契约与类型化消费端](/images/acp-boundary-normalization.svg)

> **图 1**：左侧的 RootModel、configOptions、UNSTABLE models 与错误载荷只在中间边界被探测，右侧 `ACPAgent` 只面对 dataclass 与稳定字段。

这条边界带来的收益不是类型标注更整齐，而是失败位置可枚举。协议新增字段时，需要改的是 `normalize_*` / `extract_*`，不是散落在运行时各处的动态探测。

以下所有源码锚点均来自 `OpenHands/software-agent-sdk @ f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`。下文代码块均为机制提炼模型，符号与签名取自 `evidence-manifest.md`，不是逐行源码切片。

```python
# 机制提炼模型（基于 evidence-manifest.md）

# 不变量 1：动态属性探测只允许停留在 acp_contracts.py 的边界函数内
@dataclass(frozen=True)
class ACPAuthMethod:
    id: str
    type: str | None = None

# 边界输入仍是 Any，输出收敛为 typed dataclass / Protocol
normalize_auth_method(raw: Any) -> ACPAuthMethod
normalize_mcp_capabilities(raw: Any) -> ACPMcpCapabilities
extract_session_models(response) -> ACPSessionModelState

# 下游 ACPAgent：直接属性访问，不再自行判断字段形状
```

`ACPAuthMethod` 的 `frozen=True` 还顺手封死了另一类扩散：归一化结果一旦生成，就不会在向下游传递的过程中被回调或缓存层改写。边界函数的输出因此可以当作稳定快照使用。

## §2 configOptions 优先与 UNSTABLE 回退把版本差异压进同一返回类型

`extract_session_models` 是最能说明边界职责的函数。它先尝试 `configOptions`，用 `extract_model_config_option(response)` 取出模型配置，并把 `via_config_option` 置为 `True`；`configOptions` 缺席时，才回退到 `UNSTABLE` 的 legacy `models` 块，把同一标志置为 `False`。

两条路径的原始形状不同，但返回类型都是 `ACPSessionModelState`。下游不需要按协议版本分叉，只需要读取状态字段；来源差异被压缩进一个布尔标志。

| 来源 | 原始形状 | 边界函数 | 返回标志 |
| --- | --- | --- | --- |
| `configOptions` | `ACPRootModelProtocol.root` 包装的 options | `extract_model_config_option(response)` | `via_config_option=True` |
| `UNSTABLE` legacy `models` | `ACPSessionModelsResponseProtocol`、`ACPCurrentModelIdProtocol`、`ACPAvailableModelsProtocol` | `extract_session_models` 回退分支 | `via_config_option=False` |

> **表 1**：`extract_session_models` 用同一个 `ACPSessionModelState` 返回类型吸收两条来源，来源差异只留在 `via_config_option` 标志上。

这里的设计取舍是显式的：用 `via_config_option` 保留来源信息，而不是让下游猜。调用方仍然只面对一个状态类型，但需要知道兼容路径何时被触发。

`RootModel` 的 `.root` 解包也只发生在边界内。`ACPRootModelProtocol` 把这一层包装抽象掉，`ACPAgent` 不再感知 Pydantic 的包装形状。

## §3 桥接层的双锁两阶段把回调重入变成可判定的死锁边界

桥接层的并发约束不是锁粒度问题，而是线程所有权问题。`_OpenHandsACPBridge` 实现 `agent_client_protocol` 的 `Client` 协议；`LocalConversation.run()` 持有可重入的 `ConversationState` `FIFOLock`，随后停泊在 `portal.call(_prompt)` 里等待 prompt 完成。

与此同时，`session_update` 在 `AsyncExecutor` 的 portal 线程上同步触发 `on_event`。两个线程、两阶段串行化与一把线程绑定的 `FIFOLock`，构成了桥接层最基本的并发模型。

因此 `on_event` 处理器不得执行 `with conversation.state:`。`FIFOLock` 是线程绑定的；在 portal 线程上再次加锁不会排队等待，而是把两个线程锁死。

![图 2 · 桥接层双锁两阶段与跨线程重入死锁](/images/acp-bridge-concurrency-redaction.svg)

> **图 2**：Caller Thread 持有 `FIFOLock` 停泊在 `portal.call(_prompt)`，Portal Thread 同步执行 `session_update` 与 `on_event`；红色虚线是跨线程重入锁的违规路径。

以下桥接层不变量只描述线程所有权，不改变消息顺序。

```python
# 机制提炼模型（基于 evidence-manifest.md）

# 不变量 2：持有 ConversationState FIFOLock 的线程停泊在 portal.call(_prompt)；
# on_event 在 AsyncExecutor 的 portal 线程同步触发，不得再次进入 with conversation.state。
LocalConversation.run():
    with conversation.state:      # 可重入、线程绑定的 FIFOLock
        portal.call(_prompt)      # 线程在此停泊

# session_update 在 portal 线程同步触发 on_event
```

这条不变量还有一个外部前提：tool-call 到最终消息的顺序，依赖 ACP server 在 prompt response 返回前排空所有 `session_update` 通知。SDK 侧核验过 `claude-agent-acp@0.29.0` 的行为，但这不是桥接层能单方面保证的。

换句话说，双锁两阶段把内部重入变成可判定的死锁边界，但消息顺序仍是一条跨进程契约。桥接层能保证自己不在 portal 线程上二次加锁，不能保证对端一定按顺序排空。

## §4 脱敏必须发生在 session_update 入口而不是展示层

脱敏的位置比脱敏的算法更重要。`_mask_tool_call_entry` 在 `session_update` 入口遮蔽 `title`、`raw_input`、`raw_output` 与 `content` 四个字段，让累加器从第一刻起就不持有明文。

如果等到渲染或写日志时再遮蔽，累加器已经持有明文，任何一次转储、重放或错误上报都可能把密钥带出去。入口遮蔽把“后续所有消费者”都纳入同一个安全边界。

更棘手的是服务端可能把敏感信息回显到 `title`，例如 `Running: curl -H 'Authorization: Bearer <token>'`。字段名看起来只是展示文本，内容却可能直接携带凭据。

```python
# 机制提炼模型（基于 evidence-manifest.md）

# 不变量 3：session_update 进入累加器前，四个字段已完成遮蔽
# _OpenHandsACPBridge._mask_tool_call_entry(self, entry: dict[str, Any])
# 遮蔽字段：title / raw_input / raw_output / content
self._mask_tool_call_entry(entry)   # 在 session_update 入口调用
```

边界函数不能假设字段名与语义稳定，也不能假设服务端守规矩。入口遮蔽是唯一能保证“后续所有消费者都看不到明文”的位置。

## §5 取消后的排空超时把会话重启拆成保留身份与重建状态两段

取消不是把 future 置为 canceled 就结束。`_drain_cancelled_prompt(self, future)` 用 `asyncio.wait_for(asyncio.shield(asyncio.wrap_future(future)), timeout=_ACP_CANCEL_DRAIN_TIMEOUT)` 等待正在进行的 prompt 排空；超时则记录 `drained=False` 并调度重启。

重启分成两段。`_restart_session_after_drain_timeout` 先保留会话 ID，让新的子进程还能调用 `load_session()`；`_arestart_session_after_drain_timeout` 再用 `asyncio.to_thread` 卸载同步的 `init_state()` 重建状态。

`to_thread` 不是性能优化，而是防止同步 `LookupSecret` HTTP 回环阻塞 server 事件循环。重建状态与恢复记忆是两件事，前者在后台线程完成，后者依赖保留下来的会话身份。

![图 3 · 取消排空超时后的会话重启链](/images/acp-cancel-drain-restart.svg)

> **图 3**：`shield` 包装的 future 等待排空；`TimeoutError` 进入保留会话 ID 的重启链，再由 `to_thread` 重建状态并调用 `load_session()`。

```python
# 机制提炼模型（基于 evidence-manifest.md）

# 不变量 4：排空超时后先保留会话 ID，再重建状态，最后恢复会话记忆
await asyncio.wait_for(
    asyncio.shield(asyncio.wrap_future(future)),
    timeout=_ACP_CANCEL_DRAIN_TIMEOUT,
)
# TimeoutError -> drained = False -> _restart_session_after_drain_timeout
# _restart_session_after_drain_timeout 保留会话 ID，供 load_session() 复用
# _arestart_session_after_drain_timeout 通过 asyncio.to_thread 卸载 init_state()
```

这条链保留的是会话身份与记忆，不是被取消的 prompt。排空成功时不会触发重启；只有 `TimeoutError` 才进入保留会话 ID 的分支。

## §6 子进程 stdout 的噪声过滤是 ACP 传输层的准入条件

ACP 的传输层假设 stdout 是行分隔的 JSON-RPC。`_filter_jsonrpc_lines(source: Any, dest: Any)` 把准入条件收得很窄：只有 `line.lstrip()` 后以 `{` 开头、且包含 `"jsonrpc"` 的行才 `dest.feed_data(line)`。

其余内容走 `logger.info`，并经过 `redact_text_secrets` 与 `maybe_truncate`。这条过滤是为 `claude-code-acp` v0.1.x 这类会在 stdout 混入 `[ACP]` 前缀日志的 server 准备的。

| stdout 行 | 判定 | 去向 |
| --- | --- | --- |
| 示意：单行 JSON-RPC 帧 | `lstrip()` 后以 `{` 开头且包含 `"jsonrpc"` | `dest.feed_data(line)` |
| `[ACP]` 前缀日志 | 不以 `{` 开头 | `logger.info`，经 `redact_text_secrets` 与 `maybe_truncate` |
| 多行 pretty-print 调试 JSON | 单行不构成完整 JSON-RPC 结构 | `logger.info`，不进入 `dest.feed_data(line)` 通道 |

> **表 2**：`_filter_jsonrpc_lines` 把传输层可接受的字节收紧为单行 JSON-RPC，其余内容只进日志。

代价也明确：多行 pretty-print 的调试 JSON 不会被当作响应解析，而是进日志。这不是宽容解析，而是把“什么算合法传输帧”写成了一条可测试的准入规则。

## §7 持久化边界同样依赖原子写与名称消毒

边界不只存在于进程内。Codex auth 文件与 skill catalog 同样是跨进程产物，失败模式一样是半写、竞态与未转义。

`is_valid_codex_auth` 只做入口校验，检查 `auth_mode in (None, "chatgpt")` 与非空 `tokens.refresh_token`；不合格的载荷连落盘资格都没有。

`_CodexAuthLifecycle` 跟踪 `_expected_version`、`_local_digest`、`_binding_authorization_revision` 与 `_tracked_digests`，并用 `atomic_write_text` 配合 `threading.RLock()` / `_sync_lock` 落盘。

这套跟踪的取舍是显式的。它不试图阻止外部改写，而是让版本与摘要偏离可判定：`_expected_version` 与 `_local_digest` 提供比较基准，生命周期层据此决定是否把内存视图当作真值写回。

`_binding_authorization_revision` 再把授权修订号纳入同一套版本视图。代价是同步路径要同时维护版本、摘要与授权修订三类视图，收益是竞态不会被静默吞掉。

Skill 文件由 `acp_skills.py` 的 `write_skill_files(root, skills)` 生成。`_directory_name` 先做大小写不敏感的目录名去重，冲突时追加 `-2`、`-3`，再写入 `root/<dir>/SKILL.md`，frontmatter 用 JSON 编码且 `description` 截到 1000 字符。

`render_skill_catalog(skills, locations)` 用 `html.escape` 转义，`description` 截到 1024 字符，输出 `<SKILLS>` / `<available_skills>` 包裹的 XML catalog，并指示 ACP agent 通过文件读取工具懒加载 `SKILL.md`。

这里放弃了预先把全部 `SKILL.md` 注入 prompt 的做法。懒加载让 catalog 只占少量 token，技能正文也能从磁盘实时更新；代价是依赖 agent 的文件读取工具，且每次读取多一次往返。

同样的取舍也解释了 ACP 为何跑在子进程而不是 in-process SDK。子进程隔离崩溃域、依赖版本与 stdout，代价是跨进程序列化，以及必须维护取消排空与重启。in-process 省掉 IPC，却把协议实现与宿主锁进同一个故障域。

| 边界产物 | 关键机制 | 失败模式 |
| --- | --- | --- |
| Codex auth 文件 | `is_valid_codex_auth` 校验字段；`_CodexAuthLifecycle` 跟踪 version/digest；`atomic_write_text` 配合 `threading.RLock()` / `_sync_lock` | 半写文件、版本错乱、并发同步竞态 |
| Skill 目录 | `write_skill_files` 调用 `_directory_name` 大小写不敏感去重，冲突追加 `-2`、`-3` | 目录覆盖、技能丢失 |
| `SKILL.md` | `write_skill_files` 写入 `root/<dir>/SKILL.md`，JSON 编码 frontmatter，`description[:1000]` | frontmatter 截断或转义错误 |
| Skill catalog | `render_skill_catalog`：`html.escape`、`description[:1024]`、`<SKILLS>` XML | XML 注入、目录膨胀 |

> **表 3**：`acp_file_credentials.py` 与 `acp_skills.py` 的边界治理，重点不在格式，而在原子写、版本跟踪与名称消毒。

## §8 边界契约最脆弱之处是 SDK 无法单方面保证的外部前提

这些机制各自成立，但失效条件必须写清楚。边界契约的价值不在于假设协议永远不变，而在于协议变化时能指出哪一层先失效。

| 失效条件 | 后果 | 防线 |
| --- | --- | --- |
| 协议新增字段超出已知 `Protocol` | 归一化结果缺字段或回退误判 | 边界函数集中评审；`via_config_option` 可观测 |
| server 未排空 `session_update` | tool-call 与最终消息顺序颠倒 | 把排空当作 server 契约，接入时核验 |
| `on_event` 内 `with conversation.state:` | portal 线程重入线程绑定的 `FIFOLock`，双线程死锁 | 代码评审禁止跨线程加锁 |
| 遮蔽字段遗漏 | 累加器、日志或错误上报泄露明文 | 入口遮蔽 + 四字段清单回归 |
| 排空超时 | 重启抖动，被取消的 prompt 丢失 | 保留会话 ID，`to_thread` 重建状态 |
| stdout 输出多行 JSON | 响应被当作日志丢弃 | 传输契约要求单行 JSON-RPC |
| 凭据文件非原子写 | 半写文件或版本错乱 | `atomic_write_text` + version/digest |
| skill 目录名冲突 | 大小写不敏感文件系统上覆盖 | `_directory_name` 去重 |

> **表 4**：每一条失效条件都对应一个明确的防线；没有防线的边界条件，只能当作外部契约在接入时核验。

最容易被忽略的是第二条与第六条。它们都不是 SDK 内部能单方面修复的问题，却会直接改变消息顺序或让响应消失。把这类条件写进接入检查表，比在故障后回溯桥接层更省时间。

接入新的 ACP server 时，可以把三条外部契约变成可重复的断言：

1. **排空顺序**：在 prompt response 返回前记录每一条 `session_update` 的到达序号，确认所有 tool-call 更新都先于最终消息；乱序即视为不满足契约。
2. **单行 JSON-RPC**：让 server 输出一次多行 pretty-print 响应，确认只有以 `{` 开头且含 `"jsonrpc"` 的单行进入 `dest.feed_data(line)`，其余只进日志。
3. **入口脱敏**：让 server 在 `title` 回显一个 Bearer token，检查累加器快照与日志中都不出现明文。

这三项都能在接入阶段暴露问题，且不需要读 SDK 内部实现。

## 总结与重点回溯

回到开头的问题：ACP 边界契约的价值不是把类型标注得更漂亮，而是把不确定性关进少数几个可审计的函数与线程边界。协议对象、线程所有权、脱敏入口、取消重启和 stdout 准入都被显式建模后，协议升级的影响面就从整个 `ACPAgent` 收缩到可枚举的边界函数。

这套结构也有明确代价。边界函数需要持续维护 `Protocol` 覆盖范围；桥接层需要把线程绑定锁当作不可跨线程重入的资源；取消重启需要接受“保留记忆但丢失 in-flight prompt”的取舍。边界不是免费的，但比让不确定性自由扩散便宜。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 动态探测只在边界函数内 | 协议形状落在已知 `Protocol` 覆盖范围 | §1 / §2 | 图 1 / `acp_contracts.py` L1-12 |
| `configOptions` 优先，legacy `models` 回退 | 0.8.x RootModel 或 UNSTABLE 块存在 | §2 | 表 1 / `acp_contracts.py` L300-366 |
| `FIFOLock` 不得跨线程重入 | `on_event` 在 portal 线程同步执行 | §3 | 图 2 / `acp_agent.py` L1379-1410 |
| 脱敏发生在 `session_update` 入口 | 四个字段覆盖明文载体 | §4 | `acp_agent.py` L1549-1563 |
| 排空超时保留会话 ID | 重启后可调用 `load_session()` | §5 | 图 3 / `acp_agent.py` L3811-3890 |
| stdout 只放行单行 JSON-RPC | server 不把多行 JSON 作为唯一响应 | §6 | 表 2 / `acp_agent.py` L1174-1204 |
| 持久化边界原子写与名称消毒 | 并发同步与大小写不敏感文件系统 | §7 | 表 3 / `acp_file_credentials.py` L87-134；`acp_skills.py` L32-67 |
| 外部排空契约决定消息顺序 | `claude-agent-acp@0.29.0` 行为可核验 | §3 | 表 4 第 2 行 / `acp_agent.py` L1411-1417 |

> **表 5**：全文核心判据、成立前提与证据锚点的倒查索引。

## 参考资料

- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/agent/acp_contracts.py`（全文 476 行）——协议边界归一化、认证方式与模型配置选项契约、MCP 能力与错误信息归一化。
- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/agent/acp_agent.py`（全文 5158 行）——stdout 非 JSON-RPC 过滤、桥接并发与密钥脱敏、取消 prompt 排空与超时后会话重启。
- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/agent/acp_file_credentials.py`——Codex 文件凭据校验与原子写入生命周期。
- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/agent/acp_skills.py`（全文 67 行）——Skill 文件落盘与 `<available_skills>` 目录渲染。
