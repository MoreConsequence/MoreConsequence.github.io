---
title: "惰性路径规则注入如何把仓库规约从全量预加载变成按触碰激活"
description: "仓库规约不该在会话开始就全量塞进上下文。本文从 OpenHands/software-agent-sdk 的事件回调链讲起，拆解路径规则如何由 ObservationEvent 触发、如何用工作区相对 POSIX 路径封闭作用域、如何用 activated_path_rules 去重，以及这套机制在首次破坏性操作、无 path 工具和视图压缩下的失效边界。"
publishedAt: "2026-12-08"
tags: ["Agent", "OpenHands", "上下文工程", "事件驱动", "去重", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 惰性路径规则注入如何把仓库规约从全量预加载变成按触碰激活

## 前言

仓库规约最朴素的加载方式，是在会话开始时把 `AGENTS.md`、目录级约束和风格规则全部塞进系统提示。规则少的时候这没有问题；规则一旦按目录铺开，模型每一轮都要为大量可能永远用不到的条目支付前缀成本，注意力也会被无关约束稀释。更麻烦的是，规则本身带作用域：根目录的约定、`src/` 下的约定、某个子模块的约定并不是同一件事，全量前置会把它们压成一张没有路径语义的清单。

值得拆的问题在于：什么事件能证明模型即将需要这条规则，以及如何保证它只出现一次。OpenHands/software-agent-sdk 在 `local_conversation.py` 的 711-805 行给出了一套具体答案。本文只提取可迁移的机制与边界，未读到的实现不补写。

> **核心命题卡**
> - **核心问题**：仓库路径规则既多又带作用域，如何在不把全量规则常驻上下文的前提下，在正确时机注入正确规则，并保证同一规则在一段会话里只出现一次？
> - **核心判断**：这套实现把规则注入建模为“观测事件驱动的带作用域副作用”：触发必须是 `ObservationEvent`，作用域由工作区相对 POSIX 词法前缀界定（路径需先规范化），幂等由 `activated_path_rules` 去重账本保证，副本身份由 `model_copy` 隔离；父链首次 stamp 在 `_tree_stamping`，`append_event` 作为存储 chokepoint 只给未 stamp 的事件兜底并推进 HEAD（`ConversationStateUpdateEvent` 例外）。六条正确性不变量与一条工程约束共同支撑这套机制；前者缺失会改变正确性，后者只改变成本。分支 fork 时账本必须随被复制的事件链重建；选型按触碰覆盖率、首次触碰可逆性与持久 token 预算下注。
> - **适用边界**：适合规则按路径组织、工具 action 暴露被触碰文件的单一路径、首次触碰可承受“事后告知”的仓库；不适合需要事前阻断的破坏性操作、只通过 `bash`/`terminal` 或 `apply_patch` 间接触达文件、`grep` 只暴露目录根、或视图压缩会遗忘规则内容的场景。
> - **跳读索引**：第一性约束 → §1；选型分歧 → §2；事件回调链 → §3；路径归一化 → §4；去重与幂等 → §5；副本身份 → §6；失效边界 → §7；决策清单 → §8；证据锚点 → §9；总结反查 → §末。

**TL;DR：** 懒加载省下的是未触碰规则的常驻成本，付出的是把“规则何时出现”的正确性押在事件流上：只有带 `path` 的观测能触发注入，首次触碰只能影响下一次决策，视图压缩与分支 fork 会让账本和可见性脱节。OpenHands 的答案是把注入做成观测事件上的带状态副作用；本文用四因子定位它何时失效，并把它与 Codex 的 eager 层级拼接放在同一组问题下对照。

## §1 惰性注入的第一性约束是规则必须跟着触碰走

把规则注入写成一个函数，输入是事件和已激活账本，输出是扩展后的事件和新的账本。这个函数要成立，必须先回答四个问题：为什么是现在、作用域在哪里、会不会重复、改动的是谁的副本；它们分别对应不变量 1、2、4、5。这段实现还把路径归一化、stamp 优先级和载荷成本单独拆了出来，合计七条。

本文的“HEAD”指会话事件链的当前末端指针；“stamp”指给事件写入 `parent_id` 等谱系标识；“在途”指事件进入 `append_event` 落盘之前的回调与订阅路径。

| 类别 | 不变量 | 要回答的问题 | 缺失后的失败模式 | 代码锚点 |
| --- | --- | --- | --- | --- |
| **正确性** | **不变量 1 触发因果** | 这条规则为什么现在出现 | 在无关轮次注入，或该出现时不出现 | `_maybe_inject_path_rules` 只处理 `ObservationEvent`（其他事件原样返回）；`_touched_rule_path` 回查 `action_id` |
| **正确性** | **不变量 2 作用域封闭** | 规则属于哪个仓库路径 | 仓库外规则泄漏，或子目录规则错配 | `_touched_rule_path` 对词法失败且 resolve 后仍越界的绝对路径返回 `None`；`..` 与工作区内符号链接需调用侧校验 |
| **正确性** | **不变量 3 路径归一化** | 原生路径如何变成同一种表示 | Windows 盘符、符号链接根识别失败 | `PurePath` 判断原生绝对路径；`Path.resolve()` 兜底 |
| **正确性** | **不变量 4 幂等去重** | 同一规则会不会重复出现 | 上下文重复膨胀，注意力被同一约束反复占用 | `skip_skill_names=self._state.activated_path_rules`；本次得到的规则名写回账本 |
| **正确性** | **不变量 5 副本身份** | 注入会不会污染共享事件 | 共享事件被原地修改时，其他引用看到内容变化 | `event.model_copy(update={...})` |
| **正确性** | **不变量 6 stamp 优先级** | 父链首次由谁 stamp，谁只兜底 | 把 `append_event` 当成覆盖式裁决者，或让包装层推进 HEAD | `_stamp_parent_id` 已存在则原样返回；`append_event` 只补未 stamp 的事件，除 state-update 外的追加都推进 HEAD |
| **工程约束** | **不变量 7 载荷克制** | 路径提取要付多少拷贝成本 | 为读一个 `path` 复制整段编辑载荷 | 直接读 `getattr(action, "path", None)`，不调用 `model_dump()` |

> **表 1**：六条正确性不变量（1–6）决定规则是否出现、落在哪个作用域、是否重复、是否污染共享事件、谱系由谁写；工程约束（7）只改变成本与可读性。把两类混成“缺一不可”，会夸大成本项的失败后果。

六条正确性不变量决定规则暴露得对不对、事件处理稳不稳；一条工程约束决定实现贵不贵。正确性项缺失会把懒加载退化成漏加载、重复加载或谱系错乱；工程约束缺失通常只是更贵或更难读。只做懒加载而不做去重，重复触碰会把同一段规则反复追加；只做去重而不封闭作用域，规则的作用范围就只能靠命名约定维持；只做拷贝而不区分 stamp 优先级，包装层就可能把自己当成最终的事件写入者。下面每一节都只围绕其中一两条展开，避免把机制讲成功能清单。

一个有用的心智模型是把会话看成一条观测流，把 `activated_path_rules` 看成一册“已经展示过的规则名账本”。注入不是一次性预加载；它更像对观测流做的一次带状态映射：每个观测先解析它触碰了哪条路径，再问账本这条规则是否已经出现过，最后决定是否扩展观测。账本是会话级的，不是进程级的；这一点在 §5 会展开。

## §2 预加载与按触碰激活的分歧不在成本而在触发因果

最直观的对比是上下文占用：全量预加载把全部规则放进每一轮的上下文前缀，按触碰注入只把被触碰路径的规则放进观测。但占用只是表象。更深的差异是因果顺序：全量预加载在模型还不知道哪条路径重要之前就把规则放进上下文，模型需要自己把规则和当前文件对应起来；按触碰注入则把规则挂在“刚刚触碰过这条路径”的观测上，规则出现时，路径已经是一个确定的事实。

这改变了失效形态。全量预加载的典型失败是无关规则稀释注意力、规则变更后旧内容继续常驻；按触碰注入的典型失败是该出现的规则没出现——工具没有暴露 `path`、`action_id` 回查不到、路径被判定在工作区外，任何一种都会让注入静默缺席。前者是“多给了”，后者是“给晚了或没给”；后者更难被模型自己发现，因为模型不知道自己缺了一条规则。

| 方案 | 触发时机 | 上下文成本 | 保护与幂等 | 主要失效 |
| --- | --- | --- | --- | --- |
| **启动全量预加载** | 会话开始 | 固定前缀，随规则数线性增长 | 首次触碰有保护；无触碰级重复 | 无关规则稀释注意力；规则变更需重开会话 |
| **按触碰观测注入** | `ObservationEvent` | 只注入被触碰路径的规则，但已注入规则会持续占用直到被视图遗忘 | 无首次触碰保护；`activated_path_rules` 按名字去重 | 依赖 `action.path` 与事件回查；首次破坏性操作可能晚一步 |
| **检索式规则选择** | 每轮按查询检索 | 按命中注入 | 保护取决于检索质量；需额外去重 | 检索漏召回；阈值、索引与嵌入维护 |
| **人工显式加载** | 用户或开发者指定 | 可控 | 有首次触碰保护；人工保证幂等 | 遗漏与操作负担；难以覆盖长尾路径 |

> **表 2**：工程选型对比表；四种方案的差异不只在 Token，决定失效形态的是触发时机、首次触碰保护和幂等责任由谁承担。

这套实现选择的是“按触碰观测注入”。它不是免费的：成本从“固定前缀 Token”变成“已注入规则的持久 token + 每次触碰的路径解析、规则查询和事件拷贝”。已注入规则会留在会话的 `extended_content` 里，随后的轮次仍要反复读它，直到视图压缩把它遗忘；未触碰的规则不再付费，但触碰覆盖率越高，累计注入的 token 就越接近全量预加载。全量预加载的稳定前缀还可能被 prompt caching 摊薄；本文的基准比较只算 token 与注意力，缓存收益只在 §8 的盈亏平衡里作为可选下修项出现。正确性责任则转移到了事件流——如果 action 事件缺失，或者工具根本不暴露 `path`，规则就不会出现。可以把可靠性写成一个分解式，用来定位失效点，而不是当成实测概率：

- `P(路径可解析)` 取决于 action 是否暴露 `path` 字段；
- `P(action 可回查)` 取决于回查是否能找到对应的 `ActionEvent`；
- `P(路径在工作区)` 取决于归一化与边界判定；
- `P(规则未激活)` 首先取决于此前是否已激活同名规则；账本读写的原子性只决定并发触碰下这个判断是否可信。

四项相乘只是失效定位式，不是概率估计：路径可解析与路径在工作区明显相关，各因子并不独立。工程上最容易被忽略的是第一项：只通过 `bash` 执行 `sed`、用 `apply_patch` 改文件、或由 MCP 工具间接触达文件的 action，往往没有 `path` 字段；它们不是“路径规则”的触发者。这个边界在 §7 会作为反例展开。

### 跨系统对照：层级拼接与触碰激活回答的是同一组问题

Codex CLI（`openai/codex @ 702e20e7f41fbea80d9619ebb2144e6a95b709b8`）给出另一种答案：`refresh`（`agents_md_manager.rs:65-69`；调用点 `session/session.rs:1727`、`session/mod.rs:4806`）在启动或请求边界刷新项目指令，`load_project_instructions`（`agents_md.rs:61-125`）从项目根到当前工作目录逐级收集 `AGENTS.md` 并拼接，`read_agents_md`（`agents_md.rs:134-196`）按剩余字节预算逐文件截断，候选文件名里 `AGENTS.override.md` 优先于 `AGENTS.md`（`agents_md.rs:374-377`）。按四因子拆开，分歧一目了然：

- **触发**：Codex 在启动或请求边界一次性加载；OpenHands 在 `ObservationEvent` 到达时按触碰激活。
- **作用域**：Codex 是“项目根到 cwd 的祖先链”，规则随目录层级整体拼接；OpenHands 是“被触碰路径的工作区相对词法前缀”，规则按路径匹配。
- **幂等**：Codex 靠一次加载与按环境选择缓存的快照；OpenHands 靠会话级 `activated_path_rules` 账本。
- **首次触碰**：Codex 在会话初始化与每轮准备时由 `refresh` 就位，覆盖本轮第一次 action；OpenHands 只能影响下一次决策。

这也划出了通用约束与本实现特有约束的边界：触发因果、作用域、幂等与首次触碰保护，是任何“路径规则暴露”方案都要回答的问题；路径归一化、副本身份与 stamp 优先级，则是把注入挂进事件回调链之后才出现的管线约束。本文的落点因此是把懒加载还原成带作用域的观测副作用，并把主矛盾定位到触碰覆盖率，而不是比较两种加载方式的快慢。

## §3 事件回调链把注入放在观测之后与落盘之前

观测到工具调用结果后，代码回查对应的 action 路径，按 `_touched_rule_path` 归一化出的相对路径向 `agent_context` 索取规则，把已经激活的规则名作为跳过列表，最后用不可变拷贝把规则内容追加到观测的 `extended_content`；父链首次由包装层 stamp，在这条 observation 追加路径上，HEAD 由 `append_event` 推进。

工具调用先产生 action，再产生 observation。注入选择在 observation 上发生，而不是在 action 上发生，原因很直接：observation 是 action 已经执行后的结果，模型会在下一轮决策前读到它；同时 observation 带着 `action_id`，可以回查 action 上声明的路径。把规则追加到 observation 的 `extended_content`，等于把“你刚刚碰过这条路径，它受这些约束”放进模型下一次推理的输入里。图 1 把回调链的包装顺序与时间窗展开。

![图 1](/images/fig-1-event-callback-chain.svg)

> **图 1**：规则注入发生在观测回调链内；`_tree_stamping` 在外层首次 stamp 父链，`_rules_injecting` 在内层锁内注入。`append_event` 只给未 stamp 的事件兜底；除 state-update 外的追加都推进 HEAD。action 已执行后 observation 才到达，规则只能影响下一次决策。

两层包装的分工不对称：`_tree_stamping(self, inner)`（711-726 行）在外层先给事件写父链，`_rules_injecting(self, inner)`（728-738 行）在内层锁内注入规则；构造点（623 行）的组合是 `self._tree_stamping(self._rules_injecting(base_callback))`。决定谱系的是 `_stamp_parent_id`（state.py 465-474 行）的首次写入者胜出：`event.parent_id is not None` 时原样返回。

内层 `model_copy` 保留父链，`append_event`（state.py 476-498 行）再调用一次 stamp 时已无可写，只完成 `EventLog.append` 与 `leaf_event_id`（HEAD）推进。append 因此是存储 chokepoint：它只给未 stamp 的事件兜底，不覆盖已有值；在这条 observation 追加路径上，HEAD 只在 append 处前进。

例外是 `ConversationStateUpdateEvent`：`append_event` 对它不推进 `leaf_event_id`（E-08）；因此“append 推进 HEAD”对除 state-update 外的所有事件成立，observation 只是其中一条路径。

- **`_tree_stamping`（外层包装）**：首次为事件写入 `parent_id`，让在途订阅者看到完整父链；不推进 HEAD，也不覆盖已有 `parent_id`。
- **`_rules_injecting`（内层包装）**：在状态锁内注入路径规则，`model_copy` 保留父链；不重新 stamp，也不推进 HEAD。
- **`append_event`**：存储 chokepoint，只给未 stamp 的事件补 `parent_id`；完成 `EventLog.append`；除 state-update 外的追加都推进 HEAD；不覆盖已有 `parent_id`，不负责规则解析。
- **订阅者**：消费扩展后的观测，进入下一轮决策；不原地修改共享事件。

把顺序反过来，失效点可以具体定位：若 `_tree_stamping` 在内层，注入会先对未 stamp 的事件做 `model_copy`——扩展副本随后仍会经过内层 stamp 再交给 base callback，最终落盘的事件并不缺父链；真正的风险是两层之间若有订阅者，它会先看到一个尚未 stamp 的扩展事件；若包装层自己推进 HEAD，HEAD 会在事件尚未进入 `EventLog` 时前移，`path_to_root` 可能读到一个不在日志里的末端；若 `append_event` 覆盖已有 `parent_id`，下游 hook 换入的事件会在落盘时被二次改写，订阅者看到的事件与日志中的事件拥有不同父链。`_stamp_parent_id` 的“已有则原样返回”正是把这三类分叉压成一次写入。

还需要强调时间语义：注入发生在 action 执行之后。它让模型在“下一次决策”前看到规则，但不能让规则在“这一次 action”前生效。对于读操作，这通常够用；对于删除、覆盖、强制推送这类不可逆操作，规则可能来得太晚。这个边界不是实现缺陷，而是“按触碰观测”这一触发选择的直接代价，§7 会给出对应的防御。

## §4 路径归一化决定了规则到底属于哪个仓库

触发只解决“什么时候看”，路径归一化才解决“看哪一套规则”。`_touched_rule_path(self, event: ObservationEvent) -> str | None`（769-804 行）先通过 `self._state.events.get_index(event.action_id)` 回查 `ActionEvent`，抑制 `KeyError`，并检查回查结果确实是 `ActionEvent` 且 `action` 非空。

然后直接读 `getattr(action_event.action, "path", None)`，而不是调用 `model_dump()`；非字符串或空串同样早退。

`model_dump()` 会把整个 action 序列化一遍，对于带 `file_text`、`old_str`、`new_str` 的编辑动作，这是一次与“只读一个路径”不相称的拷贝。路径提取的成本因此被压到一次属性读取，而不是一次完整的 action 序列化。

拿到原始路径后，代码用 `PurePath(raw_path)` 做词法解析。`PurePath` 不访问文件系统，会按运行平台选择路径风味：在 Windows 上是 `PureWindowsPath`，盘符路径 `D:\...` 才算绝对路径；在 POSIX 上同一字符串不是绝对路径。相对路径直接 `raw.as_posix()` 返回；绝对路径先尝试 `raw.relative_to(PurePath(self.workspace.working_dir)).as_posix()`，把工作区前缀去掉，得到相对 POSIX 路径。图 2 把这条归一化链路展开。

![图 2](/images/fig-2-path-normalization.svg)

> **图 2**：词法 `relative_to` 先行，`resolve` 只在词法失败时兜底；常见路径只付一次字符串比较，但词法成功的 `..` 与工作区内符号链接不会被拦住。归一化分支内，只有词法失败且 resolve 后仍越界时才返回 `None`；此前的回查失败与类型早退也会返回 `None`。

词法 `relative_to` 失败时，代码才调用 `Path(raw_path).resolve().relative_to(Path(self.workspace.working_dir).resolve()).as_posix()`。这一步会访问文件系统并解析符号链接，处理的是“工作区根本身是符号链接”的情况，例如 macOS 上 `/tmp` 指向 `/private/tmp`。

```python
# 机制提炼模型（基于 evidence-manifest.md）
action_event = None
with contextlib.suppress(KeyError):
    idx = self._state.events.get_index(event.action_id)
    action_event = self._state.events[idx]
if not isinstance(action_event, ActionEvent) or action_event.action is None:
    return None  # 不变量 1：回查不到 ActionEvent，触发因果断裂
# 不变量 7：直接读 action.path，不调用 model_dump() 复制大载荷
raw_path = getattr(action_event.action, "path", None)
if not isinstance(raw_path, str) or not raw_path:
    return None
# 不变量 3：PurePath 只做词法解析，按平台选择路径风味
raw = PurePath(raw_path)
if not raw.is_absolute():
    return raw.as_posix()
root = PurePath(self.workspace.working_dir)
try:
    return raw.relative_to(root).as_posix()
except ValueError:
    pass
# 不变量 2：resolve 只在词法失败后运行；词法已成功的 .. 与符号链接不经过这里
try:
    resolved = Path(raw_path).resolve()
    resolved_root = Path(self.workspace.working_dir).resolve()
    return resolved.relative_to(resolved_root).as_posix()
except (ValueError, OSError):
    return None
```

这段模型保留了证据里的关键分支：`action_id` 回查、类型早退、`getattr` 直读 `path`、`PurePath` 词法相对化，以及只在词法失败后才运行的 `resolve` 兜底。`get_tool_use_suffix` 的返回值形状在 §5 的注入模型中使用；其签名为 `tuple[TextContent, list[str]] | None`（E-07），这里不展开内部匹配。

更重要的边界是：`PurePath` 是词法操作，不折叠 `..`，也不解析符号链接，`relative_to` 只做前缀比较。因此这条路径不是无条件的作用域封闭。`/workspace/../outside` 这样的绝对路径会词法成功并返回 `../outside`；工作区内指向外部的符号链接也会词法成功并返回链接路径。两者都不会触发 `resolve` 兜底。在归一化分支内，这条路径提取逻辑能返回 `None` 的，是“词法相对化失败，且 resolve 后仍越界”的路径；要得到“越界即不注入”的保证，调用侧必须先规范化路径、拒绝 `..`，并校验解析后的链接目标。

`resolve` 兜底本身仍有明确用途：工作区根是符号链接时（macOS 的 `/tmp -> /private/tmp`），词法前缀可能对不上，解析后根与目标一起归一，`relative_to` 仍能成立。它处理的是“词法失败后的根链接”这一种情况；工作区内文件指向外部的逃逸如果词法已经成功，就不会走到这里。把这段逻辑当成完整的越界防护，会漏掉 `..` 与工作区内符号链接两类路径。

## §5 去重账本把重复触碰变成一次激活

懒加载最容易被低估的副作用是重复。模型在同一轮里读同一个文件两次，或在十轮里反复触碰同一个目录，如果每次都把同一段规则追加到观测，上下文会快速膨胀，而且模型会看到多条内容相同、位置不同的约束。

`_maybe_inject_path_rules(self, event: Event) -> Event`（740-767 行）用 `self._state.activated_path_rules` 做这件事：调用 `get_tool_use_suffix` 时把已激活列表作为 `skip_skill_names` 传入；返回 `None` 时原样返回事件，本次得到的 `activated_rule_names` 再写回账本。图 3 随后把账本在三次触碰中的读写展开。

![图 3](/images/fig-3-dedup-ledger.svg)

> **图 3**：三次触碰共享同一份会话级账本：`src/a.py` 首次触碰写入 R1，再次触碰只做只读查询后跳过；`docs/b.md` 新触碰写入 R2。青色实线是处理流或写入，灰色实线是查询/判定，灰色虚线是只读查询；写入箭头落到 R1/R2 槽位，只读查询落在账本容器边缘。重复规则不再进入上下文。

```python
# 机制提炼模型（基于 evidence-manifest.md）
if not isinstance(event, ObservationEvent):
    return event
if self.agent.agent_context is None:
    return event

# 不变量 1：只有观测事件才触发路径规则注入
file_path = self._touched_rule_path(event)
if file_path is None:
    return event

# 不变量 4：把已激活列表作为 skip 参数传入，读改写处在同一临界区
result = self.agent.agent_context.get_tool_use_suffix(
    file_path=file_path,
    skip_skill_names=self._state.activated_path_rules,
)
if result is None:
    return event
content, activated_rule_names = result
self._state.activated_path_rules.extend(activated_rule_names)

# 不变量 5：用不可变拷贝扩展 extended_content，原事件不被原地修改
return event.model_copy(update={
    "extended_content": [*event.extended_content, content],
})
```

代码开头的两个早退是注入的前置条件：非观测事件不触发；`agent_context is None` 时没有 skill 来源，事件原样放行。

去重的关键是“什么算同一条规则”。这段实现按规则名去重：`skip_skill_names` 接收的是已激活名字列表，代码本次得到的 `activated_rule_names` 再写回账本。按名字去重的好处是同一规则跨多个路径只注入一次，适合“一条规则覆盖整个子目录”的常见结构。

代价是规则身份被压到名字上——如果同一规则需要按路径给出不同内容，就必须拆成不同名字，否则路径差异无法表达。需要点明的是，`activated_path_rules` 的类型是 `list[str]`，跳过检查是线性成员判断，`extend` 也不阻止重复；但上下文构造期的 `@field_validator("skills")` 会拒绝重名 skill（`agent_context.py:225-232`），所以“名字唯一”在构造期是结构性约束；源码同时注明 `model_copy` 会跳过 validator（`agent_context.py:241-246`），重建上下文的调用方必须自己重跑校验，“同一名字只承载一份内容”仍靠命名规范维持。去重键的选择直接决定了这个风险由谁承担。

- **按规则名去重**：同一规则跨路径只注入一次，账本小；代价是规则身份被压到名字上，路径特化必须拆名。
- **按路径去重**：作用域最精确，但同一规则会在多个路径重复注入，上下文成本高。
- **规则名 + 版本**：规则更新可以重新注入；需要版本追踪与失效通知。
- **规则名 + 路径**：兼顾路径特化与作用域；账本更大，重复内容仍可能多。

锁的作用是把“查账本—决定跳过—写回账本”变成一个原子段。没有锁，两个并发观测可能都读到账本里没有这条规则，于是都决定注入，最后同一条规则出现两次。`_rules_injecting` 的 docstring 说明回调运行在 run loop 持有的状态锁内；摘录没有展示锁的获取点，但注入与账本读改写处在同一个临界区，关闭了这个检查后执行的窗口。

代价是锁的范围覆盖了 `get_tool_use_suffix` 调用；如果规则读取涉及磁盘 I/O，并发观测会被串行化。证据摘录没有展开这部分成本，本文把它标为待验证假设：工程上需要按规则读取的实际实现来判断是否要把纯读取移出锁或加缓存。

账本是会话级的，不是进程级的：它挂在 `self._state` 上，随会话状态的生命周期存在，新会话会得到一份新的空账本。这符合“规则要在这个上下文里重新展示一次”的语义；但它不提供跨会话缓存。如果希望多个会话共享已激活状态，需要另建一层持久化，并且要处理规则版本与失效，不能直接把 `activated_path_rules` 当成全局缓存。

## §6 不可变拷贝与首次 stamp 划分了副本身份

`_maybe_inject_path_rules` 返回的是 `event.model_copy(update={"extended_content": list(event.extended_content) + [content]})`。这是一次浅拷贝：事件的身份字段保留，`extended_content` 换成一个新列表，原事件的列表不被修改。

它解决的不是“性能”，而是“副本身份”——注入若原地修改共享事件对象，仍持有该对象的其他引用会看到内容变化；`model_copy` 让扩展只存在于新副本里。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# 组合顺序：_tree_stamping 在外层（623 行），这里只表达职责分工
def _tree_stamping(self, inner):
    def wrapped(event):
        # 不变量 6：外层首次 stamp 父链；append_event 只兜底，除 state-update 外的追加都推进 HEAD
        return inner(
            self._state._stamp_parent_id(
                self._project_native_tool_outcome(event)
            )
        )
    return wrapped

def _rules_injecting(self, inner):
    def wrapped(event):
        # 不变量 4：注入运行在 run loop 持有的状态锁内；摘录未展示锁的获取点
        return inner(self._maybe_inject_path_rules(event))
    return wrapped
```

`_tree_stamping` 与 `_rules_injecting` 的职责要分开看：前者在外层首次写入父链，后者在状态锁内做规则注入。同文件的构造点（623 行）显示 `_tree_stamping` 包住 `_rules_injecting`，所以 stamping 先执行；注入拿到的是已经带父链的事件，`model_copy` 把它原样保留。`append_event` 仍会调用 `_stamp_parent_id`，但已有 `parent_id` 时该函数原样返回——它的作用是把“绕过包装层、尚未 stamp 的事件”补上，而不是重写注入后的事件。这个分工让注入可以放心地返回新事件，而不必关心事件最终如何落盘。

| 层级 | 操作 | 新分配的对象 | 仍然共享 |
| --- | --- | --- | --- |
| **`extended_content` 列表** | `list(event.extended_content) + [content]` | 列表容器 | 原有内容元素 |
| **事件对象** | `event.model_copy(update={...})` | 事件外壳 | 除 `extended_content` 外的字段 |
| **父链 `parent_id`** | 外层首次 stamp；内层 `model_copy` 保留 | 无 | 同一个父链标识 |
| **事件存储** | `EventLog.append` | 日志槽位 | 事件对象本身 |

> **表 3**：注入只分配两层新对象——内容列表与事件外壳；父链与日志槽位不因注入而分裂。

拷贝的代价是每次注入都要复制一次 `extended_content` 列表。对于观测内容很大的场景，这是一笔 O(n) 的成本；但相比“原地修改导致订阅者互相污染”或“为了复制整段事件而调用 `model_dump()`”，它的边界更清楚：只复制需要变化的列表，其他字段保持共享。需要提醒的是，浅拷贝不等于深不可变；如果下游修改了共享的嵌套字段，仍然可能互相影响。这段证据保证的是原事件的 `extended_content` 不被原地改写，不是所有嵌套对象的深拷贝。

## §7 失效边界与反例藏在触发、视图和路径语义里

这套机制不是“打开懒加载”就自动成立。这套机制的行为依赖触发、路径、视图可见性、去重键、锁粒度和分支生命周期；除锁粒度只决定并发观测的串行程度外，任何一个面松动，失效方式都很安静：不报错，只是规则没出现，或者重复出现。下面十个反例按影响面排列，前三个最容易被生产流量触发。

| 反例 | 触发条件 | 失效表现 | 防御 |
| --- | --- | --- | --- |
| **首次破坏性操作** | action 已经执行，observation 才携带规则 | 第一个错误编辑、删除或覆盖可能已经发生 | 对破坏性工具加前置审批；高风险路径预加载规则 |
| **工具 action 不暴露 `path`** | `apply_patch`、`terminal` 或部分 MCP 工具间接触达文件 | `getattr` 返回 `None`，规则静默缺席 | 给工具 action 补 `path` 契约；或在文件系统层补观测 |
| **`path` 是目录根而非文件** | `grep` 的 `path` 是搜索根，命中文件在 `matches` 里 | 规则按目录根判定，可能过宽或漏掉具体文件 | 需要文件级作用域时从 observation 取命中路径 |
| **视图压缩遗忘规则内容** | 压缩把携带 `extended_content` 的 `ObservationEvent` 移出视图 | 账本仍认为规则已激活，后续触碰不再注入 | 激活账本与视图可见性分开记账；压缩后按需重注入 |
| **规则身份被压到名字上** | 规则内容需要按路径变化 | 单个名字只能承载一份内容，路径差异无法表达 | 规则名带路径或版本；去重键改为规则名加路径 |
| **规则热更新** | 规则文件在会话中变化 | 去重账本仍认为已激活，不重新注入 | 版本化规则集；在 mtime 或内容哈希变化时失效 |
| **`..` 或符号链接越界** | 路径含 `..`，或工作区内符号链接指向外部 | 词法 `relative_to` 成功，`resolve` 兜底不执行，返回越界或链接路径 | 调用侧 `resolve` 后校验，拒绝 `..` 与逃逸链接 |
| **锁内 I/O** | 若规则内容读取涉及磁盘 I/O | 状态锁把并发观测串行化 | 纯读取移出锁；规则内容缓存 |
| **浅拷贝共享** | 下游修改嵌套字段 | 共享引用可能互相影响 | 只把 `extended_content` 视为不可变扩展；其他字段按只读约定 |
| **分支 fork 复制账本但不复制规则内容** | 分支 fork 只复制 `path_to_root(from_event_id)` 的事件，账本却整份复制 | 账本里有名字，视图里没有对应 `ObservationEvent`，规则不再注入 | 账本随事件链重建，或把激活记录并入被复制的路径事件 |

> **表 4**：十个反例分别落在触发、路径语义、视图可见性、去重键、副本身份、锁粒度与分支生命周期上；它们不是实现 bug，是选择“懒加载”后必须补上的工程边界。

把 §2 的四因子放回这张表：反例 2、3 打击 `P(路径可解析)`——前者根本没有字段，后者字段指向目录根而不是被读文件；反例 7 打击 `P(路径在工作区)`；反例 4、5、6、10 打击 `P(规则未激活)`——视图、命名、热更新与 fork 都会让账本与真实可见性脱节。反例 1、8、9 落在四因子之外：反例 1 是触发时机的固有上限，反例 8 是锁的串行化成本，反例 9 是副本身份问题。主矛盾仍是覆盖率：工具有相当比例不声明 `path` 时，后三个因子再稳也补不回漏注入。

### 首次触碰：规则只能影响下一次决策

注入发生在 observation 上，意味着 action 已经执行；如果这次 action 是删除、覆盖或强制推送，规则只能告诉模型“下一次不要这样做”，不能撤销这一次。这段实现把注入挂在 observation 上，而不是在 action 执行前做门禁，因此它天然只能影响下一次决策。可行的防御是另一条链路：对不可逆工具加前置审批，或者对高风险路径做小范围预加载。把“懒加载”当成“安全检查”是这类机制最常见的误用。

### 路径覆盖：没有 `path` 的工具不会被当作触碰

`getattr(action_event.action, "path", None)` 只读一个字段；工具如果没有这个字段，规则就不会触发。`apply_patch` 的 action 没有 `path`，`terminal` 的 action 也没有 `path`（它有 `command`、`is_input`、`timeout`、`reset`），两者都能改文件，却不会被当成路径触碰。

`grep` 的情况更微妙：它有 `path`，但那是搜索的目录根，不是被读取的文件；命中文件在 `matches` 里。规则匹配的输入因此是目录根，文件级规则可能漏注入。一个 `bash` 命令可以 `sed -i` 改文件，一个 MCP 工具也可以在远端仓库里操作文件，它们都可能触碰规则作用域，却不会被当成路径触碰。规则的作用域保证，最终取决于有多少真实触碰被声明成了 `path`；覆盖率低时，懒加载的收益会被漏注入抵消。

### 视图压缩：账本记得，视图忘了

会话变长后，`EventLog` 本身是追加式存储，不会把旧事件从日志里删掉；`get_index(action_id)` 只在索引里找不到时才抛 `KeyError`。会丢的是 LLM 看到的视图：condensation 把 `forgotten_event_ids` 对应的事件从视图里移除，日志仍然保留。

如果被遗忘的正是携带 `extended_content` 的 `ObservationEvent`，规则内容就从视图里消失了，但 `activated_path_rules` 账本仍认为这条规则已激活，后续触碰会继续跳过它。观测还在日志里，规则却不再出现在模型眼前，而且没有错误信号。对长会话来说，这比“规则重复”更危险，因为模型不知道自己缺了约束。防御不是保留事件日志，而是把“已激活”与“当前视图可见”分开记账：压缩后检查被遗忘的规则，必要时重新注入。

### 分支 fork：账本被复制，事件链没有

分支 fork（`from_event_id` 非空）时，代码只复制 `path_to_root(from_event_id)` 上的事件，却把 `activated_path_rules` 整份复制过去（1166-1167 行）。如果某条规则是在被丢弃的分支上激活的，新分支的账本里有它的名字，视图里却没有对应的 `ObservationEvent`；后续触碰会认为它已激活，规则内容再也不会出现。账本必须和它引用的事件一起复制，或者按新分支的事件链重建。

## §8 工程落地要按触碰覆盖率与破坏性下注

如果要在自己的 Agent 里复刻这套机制，起点不是“选懒加载还是全量预加载”，而是两个测量：规则相关路径中有多少会出现在带 `path` 的 action 里，以及首次触碰是否可逆。前者决定懒加载能不能覆盖足够多的规则，后者决定你是否需要一条与注入并行的前置门禁。还要算第三笔账：已注入规则会在会话里持续占用上下文；触碰覆盖率高时，累计注入的 token 会接近全量预加载，而锁、路径解析与事件拷贝仍要逐次支付，懒加载的收益随之缩小。规则总数很小、路径密度低、规则稳定、覆盖率低时，全量预加载的固定成本可能低于这套事件、路径、去重链的复杂度；懒加载不是默认答案。

把两边写成可估算的量。懒加载的 token 占用是一个上界：`Σ_i 规则体积_i × (会话轮次 − 首次激活轮次_i + 1)`（轮次按包含首尾计，激活当轮也计入），求和只覆盖被激活的规则；等号成立要求规则从激活轮次一直留在视图里、每轮都被完整重读，视图压缩和遗忘只会让它更小。全量预加载是 `规则总体积 × 会话轮次` 的固定前缀，稳定前缀还可能被 prompt caching 摊薄。代入一组数：100 条规则、每条 2k token、20 轮，覆盖率 10% / 50% / 90%，并假设激活在 20 轮内均匀分布（平均剩余约 10.5 轮），懒加载的累计占用约为 0.21M / 1.05M / 1.89M token-轮，全量预加载是 4M token-轮；覆盖率越高，两者的 token 差越小，而懒加载还要逐次支付解析、锁与拷贝税——反转点就藏在这两项的交叉处。

- **规则按路径组织、数量随目录增长**：用路径作为作用域键，惰性注入；规则少而稳定时，全量预加载更简单。
- **触碰覆盖率高**：已注入规则持续占用上下文，懒加载的 token 收益缩小；先把解析、锁与拷贝税一起算进总账，再决定是否预加载。
- **工具 action 显式暴露 `path`**：直接读 `path`；否则先补 `path` 契约，或改用文件系统观测。
- **首次触碰可逆**：可以接受事后注入；不可逆操作必须另加前置审批，或预加载高风险路径。
- **同一规则跨路径复用**：按规则名加路径去重，保留路径特化；把去重键写进规则命名规范。
- **视图压缩或分支 fork**：把激活账本与视图可见性分开记账，压缩后检查重注入；fork 时账本随事件链重建。

把上面的取舍压成一张落地清单，按顺序做：

- [ ] 先量触碰覆盖率：统计规则相关路径中，有多少比例会出现在带 `path` 的 action 里。
- [ ] 给工具 action 补 `path` 契约，或在文件系统层补观测；不要假设所有工具都会声明路径。
- [ ] 路径归一化到工作区相对 POSIX；对路径中的 `..`（相对或绝对）与工作区内符号链接统一校验。
- [ ] 选择去重键：规则名、规则名加路径、或规则名加版本；把选择写进规则命名规范。
- [ ] 把去重账本的读改写放进状态锁；把纯读取移出锁或加缓存。
- [ ] 用不可变拷贝扩展观测；保留父链首次 stamp 语义：包装层先写，`append_event` 只兜底，不让包装层推进 HEAD。
- [ ] 对破坏性工具加前置审批；对高风险路径预加载规则，不把安全责任交给事后注入。
- [ ] 为视图压缩后的规则可见性做检查：账本说已激活时，确认规则内容仍在当前视图里，必要时重新注入。
- [ ] fork 会话时按新分支的事件链重建激活账本，不要整份复制。

## §9 证据锚点与可核验边界

本文的源码断言只来自下面十四个锚点。行号、方法名和行为都按 `evidence-manifest.md` 的实读记录使用；没有读到的内部实现不补写。

| 编号 | 锚点 | 本文用它支撑 |
| --- | --- | --- |
| **E-01** | `openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:711-726` | `_tree_stamping` 在外层首次 stamp；docstring 称 `append_event` 为权威 stamp，实际语义由 E-08 的首次写入者胜出界定 |
| **E-02** | 同文件 `728-738` | `_rules_injecting` 在状态锁内转发 `_maybe_inject_path_rules` |
| **E-03** | 同文件 `740-767` | 观测过滤、路径解析、`skip_skill_names`、`model_copy` 扩展 |
| **E-04** | 同文件 `769-804` | `action_id` 回查、`action.path` 直读、`PurePath` 与 `resolve` 兜底 |
| **E-05** | `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35` | 版本边界 |
| **E-06** | 同文件 `623` | 回调组合点：`_tree_stamping(_rules_injecting(base_callback))`，确定 stamping 在外层 |
| **E-07** | `openhands-sdk/openhands/sdk/context/agent_context.py:570-613` | `get_tool_use_suffix(file_path, skip_skill_names)` 的签名、跳过列表与返回值形状 |
| **E-08** | `openhands-sdk/openhands/sdk/conversation/state.py:193-200, 465-498` | `activated_path_rules` 字段为 `list[str]`；`_stamp_parent_id` 首次写入者胜出；`append_event` 的存储 chokepoint 与 HEAD 推进（state-update 例外） |
| **E-09** | `openhands-sdk/openhands/sdk/conversation/event_store.py:45-93, 315+` | `EventLog` 追加式存储；`get_index` 仅在索引缺失时抛 `KeyError` |
| **E-10** | `openhands-sdk/openhands/sdk/event/condenser.py:11-18, 83-96` | `Condensation.forgotten_event_ids` 只影响视图，不删除日志事件 |
| **E-11** | `openhands-tools/openhands/tools/grep/definition.py:23-54`、`openhands-tools/openhands/tools/apply_patch/definition.py:29-42`、`openhands-tools/openhands/tools/terminal/definition.py:86-114` | `grep.path` 是目录根、`GrepObservation.matches` 是命中文件；`ApplyPatchAction` 与 `TerminalAction` 无 `path` |
| **E-12** | `local_conversation.py:1125-1138, 1166-1167` | 分支 fork 只复制 `path_to_root(from_event_id)` 的事件，却整份复制 `activated_path_rules` |
| **E-13** | `openai/codex @ 702e20e7f41fbea80d9619ebb2144e6a95b709b8`，`agents_md_manager.rs:45-50, 65-69, 90-92, 151-156`、`session/session.rs:1727`、`session/mod.rs:4806`、`agents_md.rs:1-18, 61-125, 134-196, 201-282, 374-377, 470-512` | eager 层级拼接：启动或请求边界刷新，从项目根到 cwd 收集 `AGENTS.md`、按字节预算截断、`AGENTS.override.md` 优先；刷新按环境选择、字节预算与信任级别缓存（用于 §2 跨系统对照） |
| **E-14** | `openhands-sdk/openhands/sdk/context/agent_context.py:223-232` | `@field_validator("skills")` 在构造期拒绝重名 skill（用于 §5 去重键） |

> **表 5**：本文的源码断言只覆盖这十四个锚点；`get_tool_use_suffix` 内部匹配、`compose_callbacks` 内部、`_project_native_tool_outcome` 内部不在证据内。

具体地说，本文不声称 `get_tool_use_suffix` 内部如何匹配路径、规则优先级如何排序、返回内容的体积上限是多少；E-07 只覆盖签名、跳过列表与返回值形状。同文件的构造点（623 行）显示 `_tree_stamping` 在外层；本文不展开 `compose_callbacks` 的内部实现。

`_project_native_tool_outcome` 只作为 `_tree_stamping` 调用链中的一环出现，本文不推断它如何投影原生工具结果。代码块是机制提炼模型，省略了类型标注与导入，不是逐行源码。所有成本陈述都是结构性的，不是单机压测数字。

## 总结与重点回溯

回到开头的矛盾：规则带路径作用域，模型又只在触碰某条路径时才需要它。这套实现的答案不是“少加载”，而是“把暴露绑定到一个有因果的事件上”：`ObservationEvent` 证明路径刚刚被触碰，`_touched_rule_path` 在路径已规范化的前提下把路径收敛到工作区相对 POSIX，`activated_path_rules` 保证同一规则只出现一次，`model_copy` 守住副本身份，`_tree_stamping` 的首次 stamp 与 `append_event` 的存储兜底守住谱系。六条正确性不变量缺一条，懒加载就会变成漏加载、重复加载、规则错配或谱系错乱；工程约束缺失则只是更贵或更难读。

它的边界同样清楚：这是“下一次决策”的机制，不是“这一次 action”的门禁。首次破坏性操作不会被事后注入拦下；没有 `path` 字段或 `path` 只是目录根的工具不会准确触发；视图压缩把规则内容移出视图后，账本仍会抑制重注入；分支 fork 还可能复制出“有名字、无内容”的账本。工程选择应该落在触碰覆盖率、首次触碰可逆性与持久 token 预算上，而不是落在“懒加载听起来更先进”上。规则少而稳定时，全量预加载仍然是更简单的正确答案。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 规则注入必须由观测事件触发 | 需要 `ObservationEvent` 与可回查的 `ActionEvent` | §3 | 图 1 / E-03、E-06 |
| 作用域由工作区相对 POSIX 词法前缀界定 | 路径含 `..` 或符号链接逃逸时需调用侧补证 | §4 | 图 2 / E-04 |
| 去重账本保证同一规则只注入一次 | 规则身份被压到名字上；路径特化需拆名；账本是 `list`，检查是线性的 | §5 | 图 3 / E-03、E-07 |
| 不可变拷贝保护共享事件 | 浅拷贝；其他字段按只读约定 | §6 | 表 3 / E-03 |
| 父链首次 stamp 在包装层，`append_event` 只兜底，除 state-update 外的追加都推进 HEAD | 首次写入者胜出；append 不覆盖已有 `parent_id` | §3 | 图 1 / E-01、E-08 |
| 首次破坏性操作无法被事后注入拦下 | 需前置审批或高风险路径预加载 | §7 | 表 4 / E-03 |
| 无 `path` 或 `path` 仅为目录根会让规则缺席或过宽 | 需补 `path` 契约或从 observation 取命中文件 | §7 | 表 4 / E-04、E-11 |
| 视图压缩会遗忘规则内容，账本仍抑制重注入 | 需把“已激活”与“视图可见”分开记账 | §7 | 表 4 / E-09、E-10 |
| 分支 fork 可能复制出“有名字、无内容”的账本 | 需按新分支事件链重建账本 | §7 | 表 4 / E-12 |
| 选型按触碰覆盖率、破坏性与持久 token 下注 | 覆盖率低、规则密度低时全量预加载更简单 | §8 | 表 2 / E-05（版本锚点） |

> **表 6**：把核心判据、失效边界、正文位置与证据锚点放在同一张表里，方便从结论反查源码。

## 参考资料

- **[E-01]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L711-L726`——`_tree_stamping` 在外层首次 stamp；`append_event` 的权威 stamp 语义由 E-08 的首次写入者胜出界定。
- **[E-02]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L728-L738`——`_rules_injecting` 在状态锁内转发 `_maybe_inject_path_rules`。
- **[E-03]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L740-L767`——观测过滤、路径解析、`skip_skill_names` 与 `model_copy` 扩展。
- **[E-04]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L769-L804`——`action_id` 回查、`action.path` 直读、`PurePath` 与 `resolve` 兜底。
- **[E-05]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`——本文源码断言的版本边界。
- **[E-06]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L623`——回调组合点：`_tree_stamping(_rules_injecting(base_callback))`，确定 stamping 在外层。
- **[E-07]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/context/agent_context.py:L570-L613`——`get_tool_use_suffix(file_path, skip_skill_names)` 的签名、跳过列表与返回值形状。
- **[E-08]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/state.py:L193-L200,L465-L498`——`activated_path_rules` 字段为 `list[str]`；`_stamp_parent_id` 首次写入者胜出；`append_event` 的存储 chokepoint 与 HEAD 推进（state-update 例外）。
- **[E-09]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/event_store.py:L45-L93,L315+`——`EventLog` 追加式存储；`get_index` 仅在索引缺失时抛 `KeyError`。
- **[E-10]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/event/condenser.py:L11-L18,L83-L96`——`Condensation.forgotten_event_ids` 只影响视图，不删除日志事件。
- **[E-11]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-tools/openhands/tools/grep/definition.py:L23-L54`、`openhands-tools/openhands/tools/apply_patch/definition.py:L29-L42`、`openhands-tools/openhands/tools/terminal/definition.py:L86-L114`——`grep.path` 是目录根、`GrepObservation.matches` 是命中文件；`ApplyPatchAction` 与 `TerminalAction` 无 `path`。
- **[E-12]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/impl/local_conversation.py:L1125-L1138,L1166-L1167`——分支 fork 只复制 `path_to_root(from_event_id)` 的事件，却整份复制 `activated_path_rules`。
- **[E-13]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`，`codex-rs/core/src/agents_md_manager.rs:L45-L50,L65-L69,L90-L92,L151-L156`、`codex-rs/core/src/session/session.rs:L1727`、`codex-rs/core/src/session/mod.rs:L4806`、`codex-rs/core/src/agents_md.rs:L1-L18,L61-L125,L134-L196,L201-L282,L374-L377,L470-L512`——eager 层级拼接：启动或请求边界刷新，从项目根到 cwd 收集 `AGENTS.md`、按字节预算截断、`AGENTS.override.md` 优先。
- **[E-14]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/context/agent_context.py:L223-L232`——`@field_validator("skills")` 在构造期拒绝重名 skill。
