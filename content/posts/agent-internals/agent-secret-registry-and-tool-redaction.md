---
title: "Coding Agent 密钥生命线为何要在注入、流式与导出三处同时收口"
description: "基于 OpenHands software-agent-sdk 源码拆解密钥按需注入、流式前瞻、保形遮蔽与导出清洗四段机制及其失效边界。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Security", "Secret Management", "OpenHands"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Coding Agent 密钥生命线为何要在注入、流式与导出三处同时收口

**TL;DR：** 密钥管理常被当成“存在哪里”的问题，真正的泄漏却发生在取值、切块与落盘三个时刻。本文以 OpenHands `software-agent-sdk` 的 `SecretRegistry`、流式 lookahead masker 与轨迹清洗层为样本，拆解三份运行期契约与一条保形约束，并给出每一段成立的前提与代价。

## 前言

把 API Key 交给 Coding Agent 时，多数团队先问的是它存在哪里：环境变量、密钥管理器，还是加密文件。这个问题的答案并不决定泄漏是否发生，因为密钥在运行期还要经过取值、拼接、流式输出与轨迹落盘四个位置，每个位置都有自己的失败方式。

OpenHands 的 `software-agent-sdk` 把这些位置拆成三份互不替代的契约：`SecretRegistry` 负责按需注入与输出遮蔽，流式 lookahead masker 负责跨分块的时间完整性，`_secrets_exposure.py` 与 `_secret_redaction.py` 分别守住入站解密和出站导出。本文只讨论这三份契约的边界与代价。

> **核心命题卡**
> - **核心问题**：为什么“把密钥加密存储”不足以阻止 Coding Agent 泄漏，运行期还需要哪些互相独立的收口点？
> - **核心判断**：密钥安全应被建模为值生命周期而不是存储位置。注入阶段只暴露被引用的键；流式阶段用 `_max_len - 1` 的回看窗口换取跨块匹配的完整性；导出阶段同时擦除明文与 Fernet 密文，并保持下游类型不变。
> - **适用边界**：适用于会把密钥注入工具进程、并向用户或磁盘增量输出文本的 Agent 运行时；不覆盖密钥在模型提供方侧的使用，也不覆盖非 JSON 轨迹格式。
> - **跳读索引**：三条边界 → §1；按需注入 → §2；跨块回看 → §3；保形遮蔽 → §4；入站兼容 → §5；导出清洗 → §6；失效前提 → §7；总结反查 → §末。

## §1 密钥系统的承诺由三条互不替代的边界组成

密钥不是静态配置，而是一条会经过多个信任域的值。它在 source 里以 callable 或字符串存在，在命令执行时被注入子进程环境，在模型输出时被逐块观察，最后随轨迹写入磁盘。四个位置的观察者不同，泄漏方式也不同。

因此单一防线必然留下空档：加密存储只能阻止磁盘读取者，不能阻止子进程把密钥打印到 stdout；输出替换只能覆盖已经形成的完整字符串，不能覆盖被切开的半个密钥；字段名过滤只能覆盖已知键，不能覆盖仍可解密的密文。

| 边界 | 保护对象 | 典型失效 | 本文锚点 |
| --- | --- | --- | --- |
| 注入 | 子进程环境变量 | 把全部密钥注入，任一工具即可读取无关凭据 | `find_secrets_in_text` / `get_secrets_as_env_vars` |
| 流式观察 | 增量文本 | 密钥跨 chunk 被切开，单块正则无法命中 | `feed` / `_release` / `flush` |
| 导出 | 轨迹文件 | 只删明文字段，Fernet 密文仍可还原 | `TRAJECTORY_SECRET_FIELDS` / `redacted_json_bytes` |
| 保形（横切） | 下游类型契约 | 递归重建把 Enum 降级为 str，序列化失败 | `_mask_value` / `_mask_model` |

> **表 1**：四条防线分别对应不同的观察者与失效方式，任何一条缺席都会留下可复现的泄漏路径。

保形不是第四条独立边界，而是注入与导出共用的实现约束：遮蔽函数必须保留原对象的运行时类型，否则安全修复会先让下游序列化或校验崩溃。

## §2 按需注入把暴露面收敛到文本实际引用的键

按需注入的第一步不是解密，而是判断命令文本里提到了哪些键。`SecretRegistry` 持有 `secret_sources`，即键到 `SecretSource` 的映射，来源可以是字符串或 callable。

`find_secrets_in_text` 用 `key.lower() in text.lower()` 做大小写不敏感的子串匹配，只返回被文本引用的键；`get_secrets_as_env_vars` 再把这些键导出为环境变量。

子串匹配的代价是误报：名为 `TOKEN` 的键会命中任何包含 token 的命令文本。实现选择的不是语义解析，而是最小暴露：即使误报，也只多注入一个被文本提到的键，不会把整个密钥库交给子进程。

![图 1 · SecretRegistry 的识别、注入、记账与保形遮蔽链路](/images/openhands-secret-registry-flow.svg)

> **图 1**：一次命令执行中，密钥只在被文本引用时进入环境变量，导出动作同时写入遮蔽表；下方两条规则说明遮蔽如何保留 Enum、data URL、NamedTuple 与 BaseModel 的运行时形态。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# 不变量 1：只有文本里被提到的 key 才允许进入环境变量
env = registry.get_secrets_as_env_vars(command)  # 只导出被引用的密钥
registry.track_exported_values(env)              # 不变量 2：导出即记账
# 不变量 3：失败来源写入 _failed_lookups，
# 在 FAILED_LOOKUP_RETRY_SECONDS 内不再重试
FAILED_LOOKUP_RETRY_SECONDS: Final[float] = 60.0
```

真正容易被忽略的是记账。`track_exported_values` 把已导出的值写入 `_exported_values`，并用 `_exported_values_lock` 保护并发访问。这样即使某个 callable 来源在后续调用中失败，之前已经进入子进程的值仍然能被同一张遮蔽表替换。

记账表不是免费的。`_exported_values` 在长程会话里单调增长，每次遮蔽都要在 `_exported_values_lock` 下遍历全表，会话越长，单次输出延迟与锁竞争越明显。反过来，短密钥误命中会把正常工具输出替换成 `<secret-hidden>`，安全收益没变，可用性先受损。

失败源本身也要退避：`_failed_lookups` 记录失败时间，`FAILED_LOOKUP_RETRY_SECONDS = 60.0` 决定重试间隔。否则一个持续失败的密钥后端会在每次命令执行时被重复敲打，把局部故障放大成延迟毛刺。

## §3 流式脱敏必须为跨块匹配保留回看窗口

流式输出把匹配问题从字符串问题变成了时间问题。模型每返回一个 chunk，masker 只看到当前缓冲区；如果密钥正好被切在两次 `feed` 之间，任何一侧的局部文本都不包含完整模式。

实现的做法是主动延迟：`feed(text)` 把新分块并入 `self._held`，然后计算 `cut = max(len(self._held) - self._max_len + 1, 0)`。`cut` 左侧是已确认可以判定的前缀，右侧保留最多 `_max_len - 1` 个字符，等待下一次分块补齐。

![图 2 · 跨块密钥在回看窗口内完成匹配与替换](/images/openhands-streaming-lookahead-masker.svg)

> **图 2**：高亮片段跨越 `cut`，但因为起点落在安全区且完整模式已进入缓冲区，`_release` 能把它整体替换为 `<secret-hidden>`；窗口之外的尾部由 `flush()` 在 EOF 释放。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# feed(text) 先把新分块并入 _held，再计算安全切点
cut = max(len(self._held) - self._max_len + 1, 0)
# 不变量 4：cut 右侧保留 _max_len - 1 个字符，
# 任何跨分块的匹配都会在替换前完整进入缓冲
self._release(pattern, cut)   # start < cut 的匹配 → <secret-hidden>
# 不变量 5：流结束必须 flush()，否则尾部回看窗口不会释放
```

替换只处理 `start < cut` 的匹配，并统一写成 `<secret-hidden>`。这条判据保证了跨越 `cut` 的完整匹配也能被整体替换：匹配的起点已经落在安全区，正则在缓冲区里看到的是完整模式，而不是半截字符串。

代价同样明确：输出最多滞后 `_max_len - 1` 个字符；如果调用方在 EOF 不执行 `flush()`，这部分尾部永远不会被检查。因此延迟和收尾不是实现细节，而是使用该 masker 的合同的一部分。

窗口大小依赖 `_max_len` 的准确性。若某个密钥长度超过这个上界，回看窗口不足以覆盖完整模式，跨块泄漏会重新出现；这不是正则能力问题，而是参数配置破坏了不变量。

`_max_len` 也不是可以写死的魔数。按不变量 4，它必须不小于注册表中任意密钥的长度；运行期动态注册更长密钥时，窗口必须同步抬高，否则新旧密钥会共用一张已失效的窗口配置。窗口调大能覆盖更长密钥，代价是输出延迟随 `_max_len - 1` 线性增长；窗口调小省延迟，却把长密钥重新暴露在跨块缝隙里。

## §4 遮蔽要保形，否则安全修复会先破坏类型契约

遮蔽的输入不是字典，而是任意运行时对象。最直接的实现是递归遍历容器、把命中的字符串替换掉，再返回同构的 dict 或 list；这种做法会悄悄改变类型，让下游的序列化、校验或模式匹配在安全修复之后才失败。

| 值形态 | 朴素递归的结果 | `_mask_value` / `_mask_model` 的动作 | 被保护的契约 |
| --- | --- | --- | --- |
| Enum 成员 | 被替换成 str，枚举语义丢失 | 原样返回（L38-42） | 下游按成员比较的分支 |
| `data:` 开头的 base64 URL | 被当作密钥替换，图片或附件损坏 | `preserve_data_urls=True` 时保留（L46-47） | 多模态载荷可用性 |
| NamedTuple | 变成普通 tuple 或 dict | `hasattr(value, "_fields")` 时 `type(value)(*items)` 重建（L71-73） | 字段名与解包顺序 |
| BaseModel | validate 回环丢私有属性 | `model_copy` 更新，跳过 `SkipSecretMasking` 与 literal 字段（L98-115） | 私有状态与字面量字段 |

> **表 2**：四种值形态分别对应一类被保护的契约，保形动作的共同目标是让遮蔽不改变对象的运行时语义。

`preserve_data_urls=True` 不是装饰性开关。Agent 的工具输出常带 `data:` 开头的 base64 内联附件，朴素遮蔽会把整段 base64 当成密钥替换，图片或附件直接损坏；保形分支让遮蔽只处理真正的密钥材料。

以模型为例，`_mask_model` 不调用 validate 回环，而是用 `model_copy` 构造副本。这样做的目的不是性能，而是保留私有属性：重新校验会把只存在于实例上的状态丢掉，而遮蔽不应该改变对象的生命周期。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# 不变量 6：BaseModel 走 model_copy，不走 validate 回环，私有属性保留
# 不变量 7：field_is_literal 字段与 SkipSecretMasking 标记字段不参与改写
# _mask_model(model, mask) 对每个非跳过字段调用 _mask_value，
# 结果经 model.model_copy 写回，保持实例上的私有属性
```

Enum 与 NamedTuple 的处理遵循同一原则：先识别类型，再决定是否递归。跳过 `SkipSecretMasking` 与字面量字段也是同一原则的另一面：它们不是密钥载体，改写只会制造新的类型错误。

## §5 兼容值 true 必须被锁进加密语义

§4 的遮蔽发生在进程内对象上，§5 的观察者换成了网络边界上的 OpenHands agent-server。客户端提交 LLM 配置时，密钥字段可能仍是密文，请求头 `X-Expose-Secrets` 决定服务端如何解释它们。入站侧的第一个分支不是解密，而是解释请求头。

`X-Expose-Secrets` 只接受 `encrypted`、`plaintext` 或缺省三种语义；`parse_expose_secrets_header` 遇到非法值返回 400，遇到缺失值返回 `None`。

历史客户端可能仍在发送 `true`。实现没有把它当成新的明文模式，而是映射为 `encrypted`（L41-44）。这个选择把兼容性风险压在可用性一侧：老客户端要么拿到加密语义，要么得到明确错误，不会因为字段值过期而意外暴露明文。

```python
# 机制提炼模型（基于 evidence-manifest.md）
# 不变量 8：legacy "true" 只能升级为 encrypted，不能被解释成明文
# parse_expose_secrets_header 的语义表
# "encrypted" -> "encrypted"
# "plaintext" -> "plaintext"
# "true"      -> "encrypted"   # legacy 兼容，绝不降级为明文
# 其他值       -> 400
# 缺失         -> None
```

`decrypt_incoming_llm_secrets` 只处理 `LLM_SECRET_FIELDS`（LLM 配置中承载密钥的字段集合）里、值以 `FERNET_TOKEN_PREFIX` 开头的字段，结果通过 `model_copy(update=updates)` 写回。前缀判断避免了二次解密，也避免了把已经是明文的密钥再包一层；`model_copy` 则保证更新不会触发校验回环。

缺少 `OH_SECRET_KEY` 时，`translate_missing_cipher` 把 `MissingCipherError` 翻译成 503。这是一个明确的可用性取舍：服务宁可拒绝请求，也不把无法解密的密文原样转发给模型提供方。

## §6 轨迹导出要同时擦除明文与密文

轨迹导出是最后一道，也是最容易被低估的一道。对话事件里既有 `LLM_SECRET_FIELDS` 覆盖的明文字段（如 `llm_api_key`），也可能残留以 `gAAAAA` 开头的 Fernet 密文；只要持有 `OH_SECRET_KEY`，后者仍可还原，因此它不是安全终点。

`TRAJECTORY_SECRET_FIELDS` 定义为 `LLM_SECRET_FIELDS` 加上 `llm_api_key`；`_is_secret_value` 的判据是二选一：键命中集合，或值以 `FERNET_TOKEN_PREFIX` 开头。前者覆盖明文字段，后者覆盖藏在任意位置的可解密材料。

![图 3 · 入站解密、运行时明文与出站双形态清洗](/images/openhands-secret-exposure-trajectory.svg)

> **图 3**：入站只解密带 Fernet 前缀的字段，运行时短暂持有明文；出站清洗同时按字段名与值前缀判定，把明文和仍可还原的密文一起替换。

`redacted_json_bytes` 对 `.json` 与 `.jsonl` 两种导出都执行清洗，命中后统一写回 `REDACTED_SECRET_VALUE`。非 UTF-8 或非 JSON 字节按原样保留，这是显式边界而不是遗漏，清洗层只接管它能理解的结构。

```python
# 机制提炼模型（基于 evidence-manifest.md）
TRAJECTORY_SECRET_FIELDS: frozenset[str] = frozenset((*LLM_SECRET_FIELDS, "llm_api_key"))
# 不变量 9：字段名命中 TRAJECTORY_SECRET_FIELDS，
# 或值以 FERNET_TOKEN_PREFIX 开头，都属于可恢复密钥材料
# 不变量 10：.json 与 .jsonl 都清洗，其余字节原样保留
```

这里有一个容易被忽略的残留风险：清洗只对可解析结构生效。若轨迹里嵌入了非 JSON 的二进制帧或压缩块，`redacted_json_bytes` 不会尝试解包，密钥可能以不可见的形式留在文件里。合同必须把这一点写清楚，而不是用“已脱敏”掩盖边界。

## §7 三条边界的共同失效前提与代价

三份契约与保形约束都成立，仍然不等于零泄漏。它们共同依赖三个前提：调用方正确设置 `_max_len`，流结束时调用 `flush()`，导出文件是可解析的 JSON 或 JSONL。

| 失效条件 | 直接后果 | 可观测信号 | 缓解方向 |
| --- | --- | --- | --- |
| 密钥长度超过 `_max_len` | 回看窗口不足以覆盖完整模式 | 跨块输出出现未替换片段 | 启动时校验最长密钥长度 |
| EOF 未调用 `flush()` | 尾部窗口不被检查 | 流末尾固定长度输出缺失 | 把 flush 纳入流关闭路径 |
| 轨迹含非 JSON 字节 | 清洗层跳过该段 | 导出文件仍有 `gAAAAA` 片段 | 在落盘前拒绝非白名单格式 |
| callable 来源持续失败 | 该密钥 60 秒内不再重试 | `_failed_lookups` 增长、命令可能缺变量 | 把失败源与命令执行解耦 |

> **表 3**：三类配置或调用失误会直接破坏前文的不变量，第四类则是可用性代价而非泄漏。

另一个代价是内存中的明文窗口。解密后的密钥必须短暂以字符串形式存在于进程内，任何能读取该进程内存或转储 core 的观察者都能看到它。三份契约保护的是输出与磁盘，不是运行时内存本身。

因此更准确的表述是：这些机制把泄漏面从“任意工具、任意输出、任意导出”收敛为“能够读取进程内存的观察者”。边界仍然存在，只是被命名、被观测、可以被进一步加固。

## 总结与重点回溯

密钥安全的分水岭不是有没有加密存储，而是有没有把值的生命周期拆成可分别验证的合同。OpenHands 的样本给出的答案是三处收口加一条横切约束：注入只导出被引用的键，流式为跨块匹配保留回看窗口，导出同时擦除明文与密文，遮蔽全程保持类型不变。

这三处都无法单独成立。没有注入最小化，遮蔽表会无限膨胀；没有回看窗口，流式输出会把密钥切成不可匹配的碎片；没有导出清洗，前两步的成果会随轨迹文件一起落盘。把它们当成一条链而不是三个开关，才是这套设计真正可迁移的部分。

代价也沿着同一条链传导。会话越长，`_exported_values` 与锁争用越贵；窗口越大，流式延迟越高。所谓安全设计，就是在这些可观测的代价上明确选择，而不是宣称某一层已经消灭了泄漏。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据锚点 |
| --- | --- | --- | --- |
| 只注入被文本引用的密钥 | 子串匹配会误报；未引用的键不进入环境 | §2 | 图 1 / `secret_registry.py` L163-233 |
| 跨块匹配依赖回看窗口 | 密钥长度不得超过 `_max_len`；EOF 必须 `flush()` | §3 | 图 2 / `secret_registry.py` L130-160 |
| 遮蔽保持运行时类型 | 跳过 `SkipSecretMasking` 与 literal 字段，避免误改 | §4 | 表 2 / `secret_registry.py` L29-115 |
| legacy `true` 不得降级为明文 | 非法值返回 400；缺 `OH_SECRET_KEY` 时返回 503 | §5 | `_secrets_exposure.py` L30-108 |
| 导出同时擦除明文与密文 | 仅覆盖可解析 `.json` / `.jsonl`；非 JSON 字节保留 | §6 | 图 3 / `_secret_redaction.py` L21-116 |
| 残余风险是进程内明文 | 能读内存或 core dump 的观察者仍可获取 | §7 | 表 3 / `_secrets_exposure.py` L73-94 |

> **表 4**：全文判据、失效边界与图表证据的反查索引。

## 参考资料

- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-sdk/openhands/sdk/conversation/secret_registry.py`（全文 441 行）——密钥掩码、流式前瞻脱敏与 `SecretRegistry` 按需导出。
- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-agent-server/openhands/agent_server/_secrets_exposure.py`（全文 117 行）——`X-Expose-Secrets` 模式解析与传入 LLM 密钥解密。
- `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`，`openhands-agent-server/openhands/agent_server/_secret_redaction.py`（全文 116 行）——轨迹导出中的明文与 Fernet 密文清洗。
