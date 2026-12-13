---
title: "Agent 会话分叉与 HEAD 重定根的日志游标模型"
description: "基于 OpenHands/software-agent-sdk @ f0d5a3e3 的 local_conversation.py，拆解 fork 与 navigate_to 如何把改道历史降维成只追加日志上的游标操作，并给出四个容易被忽略的次序契约——先校验后分配、构造器拥有目录命名、agent 跨序列化边界深拷贝、密钥注册表经字段赋值接回加密器。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "OpenHands", "会话状态", "事件溯源", "Python", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 会话分叉与 HEAD 重定根的日志游标模型

**TL;DR：** 会话的历史是一条只追加日志，会话对象只持有由 `leaf_event_id` 与 `head_is_empty` 组成的读游标，视图由 `rebuild_view()` 从游标重算。`fork()` 因而是“复制事件 + 新建持久化根 + 建立新游标”，`navigate_to()` 是“移动游标 + 重算视图”。真正决定正确性的是四个次序契约：分支点先校验后分配、持久化目录由构造器命名、agent 跨序列化边界深拷贝、密钥注册表经字段赋值接回加密器。空 HEAD 必须用独立状态位表达，否则 `None` 会同时表示“空”与“未设置”。

## 前言

一个 Agent 会话跑到第四十轮，用户说“从这里换条路试试”。直觉实现有两种：复制一份会话对象，或者把后十轮从历史里删掉。前者试图克隆整个运行时，后者破坏审计；两者都把“分叉”理解成对历史的改写。`OpenHands/software-agent-sdk` 选了第三条路，历史只追加，会话对象只持有一个指向日志的游标。

这个选择把分叉与导航都降维成指针操作，代价则从“如何复制状态”转移到了“以什么次序产生副作用”。先构造还是先校验、目录由谁命名、agent 怎么复制、密钥怎么接回加密器，任何一个次序错了，都不会在单会话测试里暴露。本文沿着 `local_conversation.py` 中 `fork()` 与 `navigate_to()` 的真实调用顺序，回答这四个问题。

> **核心命题卡**
> - **核心问题**：当历史必须保留、分支必须独立运行、且同一进程内还存在并发 `run()` 时，如何在不改写历史的前提下切换读路径，并让新会话成为可独立持久化的实例？
> - **核心判断**：分叉不是复制会话对象，而是在只追加日志上新建一套“日志副本 + 游标 + 视图”；导航不是删除历史，而是移动游标并重算视图。正确性取决于四个次序契约：先校验后分配、构造器拥有目录命名、agent 跨序列化边界拷贝、密钥经字段赋值接入加密器。
> - **适用边界**：适用于事件可持久化、会话需要审计与回溯、分支需要独立写盘的 Agent 运行时。若历史极短、分支几乎不产生，复制整套对象图或直接改写历史更简单。
> - **跳读索引**：三层模型 → §1；fork 次序 → §2；agent 拷贝 → §3；HEAD 语义 → §4；选型权衡 → §5；静默失效 → §6；决策清单 → §7；总结反查 → §末。

---

## §1 会话的可变部分只有游标，历史本身只追加

把会话拆成三层，分叉的语义就清楚了。最底层是事件日志，只追加、按父链组织、跨分支共享同一份事实；中间是游标，只包含 `leaf_event_id` 与 `head_is_empty` 两个字段，是整个会话里唯一可变的部分；最上层是视图，由 `rebuild_view()` 从游标算出 `path_to_root(event_id)`，再交给 agent 作为下一轮上下文。

![图 1 · 日志、游标与视图的三层分离](/images/fig-1-log-cursor-view.svg)

> **图 1**：源会话与分叉会话各自持有独立的日志副本、游标与视图；`fork` 从分支点复制事件到新的持久化根并建立新游标，不改写源日志。

三层分离带来的第一个结论是：视图是派生量，不需要被复制。分叉时不必克隆 agent 手里的“上下文文本”，只要新游标指向正确的事件，读取时自然会算出同一条路径。第二个结论是：分叉点不是删除点，它只是新游标的落点。

由此可以把“改道”与“撤销”统一成同一个动作——移动游标。历史不动，意味着任何旧分支都可被重新指回；视图重算，意味着 agent 下一轮看到的内容永远等于当前路径，而不是某个被增量修补过的缓存。分叉与导航因此不再是状态迁移，而是读路径切换。

真正需要状态管理的是另一件事：新会话必须是一个能独立运行的实例。它要有自己的持久化根、自己的 agent、自己的密钥注册表。本文余下的复杂度，全部来自这个要求，而不是来自历史本身。

## §2 分叉先校验分支点再分配持久化资源

`fork()` 的第一个动作不是复制，而是 `with self._state:`。这把状态锁让整个分叉读到一个一致快照；否则并发的 `run()` 可能在复制事件的中途追加新事件，得到一条半新半旧的历史。整个分叉过程都在锁内完成，而不是只包住事件读取。

第二个动作是校验 `from_event_id in self._state.events`，并且它发生在构造 `fork_conv` 之前。原因不是性能，而是副作用：构造函数会在持久化根下创建目录。若先构造再校验，一个不存在的分支点会留下一个没有事件的会话目录，后续清理还得额外判断“这个目录是不是孤儿”。

![图 2 · fork 的八个阶段与两条次序契约](/images/fig-2-fork-order.svg)

> **图 2**：分支点校验失败时直接返回，既不构造会话也不创建目录；持久化目录名由构造器追加 `conversation_id.hex`，调用方只提供父目录。

目录那一行看起来多余：源会话的完整路径就在手边，为什么还要取 `parent`？因为 `__init__` 会在传入路径下追加 `conversation_id.hex`。把源目录直接传进去，新目录就会嵌在源目录内部，形成 `<source>/<hex>/<hex>`。取父目录等于承认一条契约——目录名由 ID 决定，调用方只提供根。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def fork(self, *, conversation_id=None, agent=None, title=None, tags=None,
         reset_metrics=True, from_event_id=None) -> "LocalConversation":
    # 不变量 1：整个分叉持有状态锁，避免与并发 run() 撕裂读。
    with self._state:
        # 不变量 2：分支点先校验，此时尚未分配任何持久化资源。
        if from_event_id is not None and from_event_id not in self._state.events:
            raise <分支点校验异常>  # 清单未给出具体异常类型

        source_agent = agent or self.agent
        # 不变量 3：agent 走序列化边界复制，不复制锁与客户端句柄。
        cloned_agent = agent_cls.model_validate(
            source_agent.model_dump(context=client_context("plaintext")))

        # 不变量 4：构造函数会追加 conversation_id.hex，这里只给父目录。
        source_persistence = <源会话持久化目录>
        fork_persistence = str(Path(source_persistence).parent)
        fork_conv = type(self)(
            agent=cloned_agent, <持久化根参数>=fork_persistence, ...)

        # 不变量 5：逐条复制并投影事件，新会话不共享源事件对象。
        copied = [_project_native_tool_outcome(
                  _copy_event_for_fork(event, self._state.events))
                  for event in <源会话事件集合>]
        # 不变量 6：整树分叉继承空 HEAD，指定分支点则必然非空。
        fork_conv._state.leaf_event_id = fork_leaf
        fork_conv._state.head_is_empty = (
            self._state.head_is_empty if from_event_id is None else False)
        # 不变量 7：视图由新 HEAD 重算，不能沿用源视图。
        fork_conv._state.rebuild_view()
```

复制之后，视图重建必须排在游标设定之后；如果先 `rebuild_view()` 再设叶，视图会基于旧叶计算，agent 下一轮拿到的仍是分叉前的上下文。`head_is_empty` 的取值规则也写在字段里：整树分叉（`from_event_id` 为 `None`）继承源值，指定分支点时恒为 `False`，因为此时新会话至少包含一个事件。

## §3 agent 的深拷贝必须跨序列化边界完成

历史复制完，还需要一个能独立运行的 agent。直觉是 `model_copy(deep=True)`，但它会沿着对象图复制线程锁、客户端与其它运行期句柄——这些对象本来就不该被复制。SDK 改走 `model_dump` → `model_validate` 的 JSON round-trip，得到“数据等价、句柄全新”的实例，同时让每个会话拥有自己的 LLM 调用上下文。

复制纪律可以概括成一条不变量——只搬运数据，并按可变性决定深浅。这条边界有明确代价：只有能被 dump 与 validate 的字段才会过去。藏在闭包、线程局部或外部句柄里的状态会被静默丢弃。它既是限制，也是筛选器——它迫使 agent 的状态保持可序列化，否则分叉时就地暴露。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# 不变量 3：agent 的复制跨序列化边界，而不是复制对象图。
cloned_agent = agent_cls.model_validate(
    source_agent.model_dump(context=client_context("plaintext")))
# 不用 model_copy(deep=True) 的两个理由
# 1. agent 持有线程锁等运行期句柄，深拷贝会踩到不可拷贝状态；
# 2. 每个会话需要独立的 LLM 调用上下文，不能共享同一组客户端。

# 不变量 8：密钥注册表经字段赋值接入，自动保存才会走加密器。
# 清单未给出字段名，这里用占位符表示“赋给对应字段”。
fork_conv.<secret_registry_field> = cloned_registry
# 不变量 9：不可变索引浅拷贝，可变运行状态深拷贝。
fork_conv._state.activated_knowledge_skills = dict(
    self._state.activated_knowledge_skills)
fork_conv._state.activated_path_rules = dict(
    self._state.activated_path_rules)
fork_conv._state.agent_state = copy.deepcopy(self._state.agent_state)
```

浅与深的分界不是随手定的。`activated_knowledge_skills` 与 `activated_path_rules` 是“激活了什么”的索引，条目本身被当作不可变描述符使用，浅拷贝即可；前提是条目内部确实没有可变字段，否则两个会话会通过共享条目互相污染。`agent_state` 则会随对话推进而变，必须各持一份。

`SecretRegistry` 的处理最容易被写错。它不是被浅拷贝或深拷贝，而是通过字段赋值接回 `fork_conv`；原因是会话的自动保存逻辑挂在这个字段上，写入时才会用当前 cipher 加密。绕过字段赋值、直接把密钥塞进一个字典，等于让后续自动保存以明文落盘。

## §4 HEAD 为空需要独立状态位而不是 None 的默认语义

`navigate_to()` 比 `fork()` 短，坑却在语义。它先在锁内校验目标事件是否存在（`None` 除外），再把 `leaf_event_id` 改为目标；这个赋值会触发 `base_state.json` 自动保存，所以进程崩溃后 HEAD 不会回退。最后调用 `rebuild_view()`，让下一轮上下文变成 `path_to_root(event_id)`。

![图 3 · 重定根前后的游标、视图与兄弟分支](/images/fig-3-head-reroot.svg)

> **图 3**：`navigate_to(e2)` 只移动游标，视图缩回 `e1` 到 `e2`；`e3` 到 `e5` 退出视图但留在日志中，下一次追加在 `e2` 下生成与 `e3` 同级的新分支。

关键的一行是 `head_is_empty = event_id is None`。为什么不能只把 `leaf_event_id` 设为 `None`？因为历史数据里的 `None` 还表示“从未设置过叶”，读取方 `ConversationState._resolve_active_leaf` 会把 `None` 当成未设置的旧叶。若“用户显式清空 HEAD”也写成 `None`，两种含义就无法区分：一个本该是空视图的会话，会在读取时被解析出旧历史。

独立布尔位把“游标的值”与“游标是否为空”拆成两个维度。值负责定位，布尔位负责解释定位失败时的语义。缺了它，`None` 就是一个多义符号，任何读取方都得靠上下文猜测。

导航的第二个语义是“不删除”。被放弃的事件仍在追加日志里，只是不在 `path_to_root` 上。下一次追加会让新事件与旧子节点成为兄弟分支——单个会话内的分叉就这样自然生长出来，不需要额外的“创建分支”接口。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def navigate_to(self, event_id: EventID | None) -> None:
    # 不变量 1：与 fork 共用同一把状态锁。
    with self._state:
        # 不变量 2：目标不存在就拒绝，不移动游标，也不产生副作用。
        if event_id is not None and event_id not in self._state.events:
            raise <目标事件校验异常>  # 清单未给出具体异常类型

        # 不变量 10：历史只追加，导航不删除任何已落盘事件。
        # 不变量 11：只移动游标，被放弃的事件退出视图但不退出日志。
        self._state.leaf_event_id = event_id
        # 该赋值触发 base_state.json 自动保存，崩溃后 HEAD 不回退。

        # 不变量 12：空 HEAD 必须显式标记，不能复用“未设置”的 None 语义。
        self._state.head_is_empty = event_id is None

        # 不变量 7：视图由新 HEAD 重算，下一轮上下文 = path_to_root(event_id)。
        self._state.rebuild_view()

    # 不变量 13：此后追加的事件挂在 event_id 之下，与旧子节点成为兄弟分支。
```

持久化只覆盖游标：`leaf_event_id` 的赋值会触发 `base_state.json` 自动保存，崩溃后“我在哪”不丢；视图则在切换后由 `rebuild_view()` 重算，“我看到什么”始终由当前代码决定。若额外把视图缓存进磁盘，代码升级后旧缓存就会与新逻辑不一致，而这种不一致极难排查。

## §5 物化副本换读取确定性，游标移动换改道成本

| 对比维度 | 原地改写历史 | 全量深拷贝对象图 | 只追加日志 + HEAD 游标（本文样本） | 事件溯源 + 投影重放 |
| --- | --- | --- | --- | --- |
| 历史保留 | 被覆盖段落永久丢失 | 完整保留，但散落在副本里 | 完整保留，单一事实源 | 完整保留，按序重放 |
| 分叉成本 | 复制或丢失，无第三种选择 | 随运行时对象图膨胀，锁与连接不可复制 | 复制事件并新建持久化根 | 不复制，按需重放投影 |
| 失败一致性 | 半写状态无标记 | 复制失败可能留下半个会话 | 校验前置，失败零副作用；游标单独落盘 | 投影可重建，重放成本随历史增长 |
| 主要代价 | 审计缺失，旧分支不可复现 | 序列化边界外的状态被静默丢弃 | 存储随分支增长，需要回收策略 | 读取延迟与投影版本漂移 |

> **表 1**：四种策略的差异不在“能否分叉”，而在分叉时复制什么、失败时留下什么，以及读取时依赖哪份事实。

全量深拷贝的问题不是慢，而是复制错了对象。把会话当对象图复制，会把锁、连接、客户端一起拖进去；能复制的那部分，往往不是真正需要隔离的部分。纯事件溯源则相反，它省掉复制，但每次读取都要重放，且投影逻辑一旦变更，旧会话的视图会随代码版本漂移。

样本取的是一条中间路线：分叉时物化事件副本，把“读取确定性”固定下来；导航时只移动游标，把“改道成本”压到一个字段。代价是存储随分支数增长。本文没有读到其事件回收或压缩实现，因此不对长期存储增长给出结论，只能确认这条策略把成本从读取侧转移到了写入侧。

## §6 多数分叉失效不抛异常，只在重启与并发时暴露

| 失效条件 | 触发机制 | 可观测信号 | 缓解 |
| --- | --- | --- | --- |
| 先构造后校验 | 分支点不存在，但目录已创建 | 磁盘出现无事件的会话目录 | 校验必须早于任何构造 |
| 传完整目录而非父目录 | 构造器再次追加 `conversation_id.hex` | 路径深度异常，重启后找不到会话 | 只传父目录，命名权归构造器 |
| `model_copy(deep=True)` | 线程锁等句柄不可拷贝或被迫共享 | 分叉时报错，或两会话共用客户端 | 走 `model_dump` / `model_validate` |
| `agent_state` 浅拷贝 | 两个会话共享同一份可变状态 | 改一个会话，另一个同步变化 | 运行状态必须深拷贝 |
| 只改 leaf 不重建视图 | 视图仍是旧路径的缓存 | agent 下一轮上下文包含已放弃事件 | 每次移动后强制 `rebuild_view()` |
| `None` 兼作空 HEAD 与未设置 | 读取方把 `None` 当成未设置的旧叶 | 空会话重启后凭空出现历史 | 独立 `head_is_empty` 状态位 |
| 密钥绕过字段赋值 | 自动保存不经过会话 cipher | 密钥以明文落盘 | 通过字段赋值接回注册表 |

> **表 2**：七类失效里，第三类通常在复制时直接报错，第一类报错但已留下孤儿目录，其余五类多为静默偏差，往往要到重启、并发或审计时才暴露。

最危险的不是抛异常，而是没有异常。孤儿目录、共享的 `agent_state`、未重建的视图，都会让系统在一个看似正常的状态下继续运行，直到某次重启或某次并发读暴露矛盾。把这些次序契约写成断言与测试，比写在注释里可靠得多。

还有一个常见反例：把 `fork()` 当成“快照备份”，指望它冻结源会话。它冻结的只是分叉点之前的内容；源会话继续追加，分叉会话也继续追加，两者从分叉点之后各自生长。若需要真正的只读快照，必须在应用层约束写入，而不是指望分叉语义。

## §7 可直接落地的决策清单

1. **先划定历史与游标的边界**：哪些字段只追加、哪些字段可变，在实现分叉前就写清楚，否则复制与移动会互相污染。
2. **把校验放在任何磁盘副作用之前**：只要构造函数会创建目录、打开文件或写元数据，分支点校验就必须前移。
3. **目录命名权交给构造器**：调用方只提供根路径，ID 到目录名的映射只保留一处实现。
4. **agent 用序列化边界复制**：`model_dump` 加 `model_validate` 优先于对象图深拷贝；同时接受“不可序列化状态会被丢弃”的代价。
5. **逐字段决定浅拷贝还是深拷贝**：不可变描述符可共享，运行状态必须隔离；每个选择都写下理由。
6. **安全对象经字段赋值接入**：密钥注册表必须挂在会触发加密保存的字段上，不能塞进普通字典。
7. **HEAD 变更后强制重建视图**：禁止手工增量修补上下文，视图只能由游标派生。
8. **空 HEAD 用独立状态位表达**：不要让 `None` 同时承担“空”和“未设置”两种语义。
9. **为静默偏差写测试**：孤儿目录、双写视图、明文密钥、跨会话状态污染，这四类都应能在集成测试里被断言。

## 总结与重点回溯

回到前言的问题：分叉不是复制会话，导航不是删除历史。两者都是切换读路径——日志只追加，提供审计与可回溯；游标只有一个字段，提供低成本的改道；视图每次重算，保证 agent 下一轮看到的内容等于当前路径。把这三层分开，分叉与导航才不必互相借用对方的机制。

代价同样清楚：复制事件让分叉成本随历史增长，序列化边界会丢弃不可序列化的运行期状态，空 HEAD 需要额外状态位才能消歧。这些不是实现瑕疵，而是“把历史当作唯一事实源”的必然账单。接受账单，才能换来一个不会静默漂移的会话状态机。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 历史只追加，游标是唯一可变部分 | 事件必须可持久化并带父链 | §1 | 图 1、E-01 |
| 视图是派生量，由游标重算 | 读取时能从游标重算 | §1、§4 | 图 1、图 3、E-02 |
| 分支点校验早于持久化分配 | 构造函数会产生目录副作用 | §2、§6 | 图 2、表 2、E-01 |
| 持久化目录名由构造器追加 | 调用方只提供父目录 | §2、§6 | 图 2、表 2、E-01 |
| agent 跨序列化边界深拷贝 | 状态可 dump，运行期句柄不参与复制 | §3、§6 | 表 2、E-01 |
| 密钥注册表经字段赋值接入 | 自动保存依赖该字段触发加密 | §3、§6 | 表 2、E-01 |
| 空 HEAD 用独立状态位表达 | `None` 仍需表示未设置的历史语义 | §4、§6 | 图 3、表 2、E-02 |
| 导航后追加形成兄弟分支 | 日志只追加，旧事件不删除 | §4 | 图 3、E-02 |

*(注：文中源码符号、参数名与状态字段均锚定至文末参考文献对应 Commit。`_copy_event_for_fork` 与 `_project_native_tool_outcome` 的内部映射策略、事件日志的落盘格式、`ConversationState._resolve_active_leaf` 的回退细节不在本次一手阅读范围内，本文只依据调用形状与状态字段断言，不展开其内部实现。)*

---

## 参考文献

- **[E-01]** `OpenHands/software-agent-sdk` @ `f0d5a3e3`, `openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L1034-L1222`（`LocalConversation.fork`：序列化边界复制 agent、`with self._state`、分支点前置校验、`fork_persistence` 取父目录、事件复制与原生结果投影、`leaf_event_id` / `head_is_empty` 设定、`rebuild_view()`，以及旁路状态的浅拷贝与深拷贝）。
- **[E-02]** `OpenHands/software-agent-sdk` @ `f0d5a3e3`, `openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L1034-L1222`（`LocalConversation.navigate_to`：目标事件校验、`leaf_event_id` 重定根与 `base_state.json` 自动保存、`head_is_empty = event_id is None` 的显式空 HEAD 语义、`rebuild_view()` 重算 `path_to_root`，以及旧事件保留与兄弟分支的形成）。
