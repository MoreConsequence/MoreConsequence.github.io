---
title: "从 Skill 到 MCP：Agent 渐进式披露的机制与边界"
description: "当 Agent 的工具从几个增长到上百个，哪些内容该常驻、哪些该按需加载、加载后又该挂到哪里？本文从 Agent Skills 的目录树与 MCP 的 tools/list 讲起，拆解 L0 索引、L1 合同、L2 隔离三层位置，解释 L0 的检索键如何决定检索命中率、发现后的挂载位置如何决定缓存命中率，并用一个确定性仿真把三种挂载策略的 50 轮缓存账单算清楚，标出工具 Schema 密度改变交叉点的边界。"
publishedAt: "2026-11-18"
updatedAt: "2026-11-29"
tags: ["Agent", "MCP", "Agent Skills", "上下文工程", "Prompt Caching", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 从 Skill 到 MCP：Agent 渐进式披露的机制与边界

**TL;DR：** 渐进式披露不是简单少放工具，而是把能力拆成 L0 路由索引、L1 合同加载、L2 隔离执行三层延迟绑定。真正决定成败的是两个命中率：L0 的检索键决定检索命中率且自己占用前缀预算，能力发现后的挂载位置决定缓存命中率；仿真显示 200 Token/Schema 时尾插 `tools[]` 要累计约 3.8 个工具才贵过全量前置，而 Schema 重到 1.2K Token 时 20 个工具内尾插反而更便宜。

## 前言

渐进式披露最直接的好处是省 Token：用不到的工具不注入，需要时再加载。这个直觉是对的，但它只回答了“为什么要披露”，没有回答“披露到哪里”。

假设 Coding Agent 挂了 12 个 MCP Server，每个平均 8 个工具，外加 8 个常驻核心工具；再加上 20 个 Skill 和一份 3,000 字的仓库规约。用户敲下一行：“帮我把这个 React 组件的性能问题查一下。”模型还没开始干活，上下文里已经躺着 104 个工具 Schema（按每个约 200 Token 的轻量 Schema 估算，约 2 万 Token；Schema 更重时会成倍放大，§3 给出敏感性）、20 条技能描述和项目规约。

窗口是 200K，看起来绰绰有余，但它可能选错工具，也可能第三次才想起你装过一个性能剖析 Skill。

窗口没有满。问题出在两个更隐蔽的地方：一是模型的注意力会被无关内容稀释；二是缓存的命中取决于你把新内容放在请求前缀的哪个位置。渐进式披露的工程分歧，基本上都在这两点之间做取舍。

> **核心命题卡**
> - **核心问题**：当 Agent 挂载的能力从几个增长到几十上百个，哪些内容应该常驻，哪些应该按需加载，按需加载又该挂到哪里？
> - **核心判断**：渐进式披露看起来像多种技术，落到请求上却是三层位置的延迟绑定：`L0` 路由索引、`L1` 合同加载、`L2` 隔离执行。每一层都有各自的收益与代价；最硬的两处是：`L0` 用什么检索键，决定检索命中率，而 `L0` 自己占前缀预算；发现后的能力挂到请求哪一段，决定缓存命中率，后者在 TTL 内只看字节稳定——前缀增删改或挂载位置变化都会让后缀重算，追加进 `messages[]` 的增量只写新消息。
> - **最反直觉的一条**：尾插要累计挂载约 3.8 个工具后（`k≈3.8`）才贵过全量前置，这个前提只在 200 Token/Schema 时成立；Schema 重到 1.2K Token，挂到 20 个工具（`k≤20`）尾插反而更便宜。
> - **适用边界**：多能力、长程任务收益最大；高频小工具集、强单轮延迟 SLA、全局安全红线不适合延迟发现。
> - **跳读索引**：为什么省 Token 不是全部 → §1；三层位置与两个命中率 → §2；检索键对照 → 表 1；机制全景 → 表 2；位置为什么影响缓存 → §3；敏感性读数 → 表 3；四种挂法 → 表 4；三个真实实现如何选 → §4（含表 5）；何时不该用 → §5；缓存余量够不够 → 表 6；选型三问 → 表 7；排错反查 → 表 8；核心判据索引 → 表 9。

## §1 省 Token 只是第一层：窗口装得下，不等于模型用得好

### §1.1 省 Token 的账

先用一个量级把“省 Token”这件事说实。Anthropic 在 Tool Search 的发布说明里给过一组数字：50 多个 MCP 工具、工具定义约 72K Token；算上系统提示和历史消息，首轮总消耗约 77K Token；延迟加载后只剩约 8.7K——常驻的搜索工具描述约 500 Token，按需取回 3–5 个工具约 3K，余下是系统提示与历史消息。`1 − 8.7/77` 是 88.7%；同一页另有一句“减少 85%”，但没写分母，也复算不出来——引用时只取能复算的那一对。这是渐进式披露最直接的收益，也是它最容易被人记住的部分。[E-10]

换算下来，单个工具定义约 1.2K~1.4K Token——这是 72K 摊到 50 多个工具上的均值，与上一段“取回 3–5 个工具约 3K”不是同一个计量口径，不能相乘反推。它比本文仿真使用的 200 Token 归一化单位重 6~7 倍。这个差距来自两个量级假设：200 Token 是本文的轻量口径假设，落在 §5 的 150~250 Token 区间中段，方便把账算干净；重 Schema 会让同样的结论换一副形状，所以 §3 会把密度当参数单独扫一遍。

### §1.2 注意力与选择

但省 Token 只是第一层。长上下文退化并不均匀，这有两组独立观察。Chroma 用 18 个模型做的实验显示：输入越长，性能越不稳定，且退化方式并不均匀；模型在 needle-in-a-haystack 上表现好，不代表它在真实长上下文任务里也稳定——NIAH 只是简单检索。[E-12] Liu 等人在 2023 年的 *Lost in the Middle* 里看到同一形状：相关信息放在开头或结尾时表现最好，放在中段会明显下降，即使对长上下文做过专门优化也不例外。[E-13]

从机制上看，注意力不是过滤器：每个 Token 的表示都是对前文所有 Token 的加权和，权重再低，它仍在 softmax 的分母里，仍会改变归一化后的分布。[E-18] 本文只需要它的工程结论——候选集越大，近义工具分走的概率质量越多。这是解释框架，不是测量结果。

工具选择把这个过程放大了：模型给候选工具打分，再在候选集上归一化——这是类比，不是测量；新增的近义工具不会因为“不相关”而被忽略，它会分走一部分概率质量。`search_files`、`find_files`、`grep`、`code_search` 这类名字挤在一起时，区分度下降，模型更容易在几个看起来都对的工具之间抖动。Tool Search 在 MCP 评测上的准确率提升，可以看成这条机制的反向证据：候选集收窄，竞争变小，选择更稳——Anthropic 的内部测试里，Opus 4 从 49% 到 74%，Opus 4.5 从 79.5% 到 88.1%；评测集、样本量与置信区间都没有公开，只能当方向，不能当基准。[E-10]

**选择准确率**：模型在已命中的候选工具中选对目标工具的概率。它与检索命中率合成能力发现成功率——`P(发现) ≈ P(命中) × P(选对 | 命中)`；前者看 `L0` 有没有把目标放进候选集，后者看候选集内的区分度。本文把检索命中率算进 Token 账，选择准确率只当边界项，不单独建模。

把上面这些观察收进本文的框架：注意力稀释是可选成本——`L0` 里放什么由设计者决定，它影响选择准确率；缓存失效是强制成本——哪怕 TTL 没过期，改一个字节也要按前缀重算，TTL 过期只是让重写从“可能”变成“必然”。检索键也是一笔设计选择，它决定检索命中率。后文只把能算成 Token 的两笔各算一遍：检索命中率，概率性的，用 top-k 命中与漏召回率度量；缓存命中率，字节级的，只认前缀稳不稳定。

### §1.3 渐进式披露保证什么，固定成本在哪

一个渐进式披露机制要保证三件事：

- 模型在需要时能找到能力；
- 能力被加载时，合同是完整的，不会因为省 Token 丢掉关键约束；
- 加载的内容不会把主窗口挤爆。

它不保证搜索一定命中、摘要一定保真或缓存不失效；调用者仍要写好 `L0` 的检索键、选好 `L1` 的挂载位置、定义 `L2` 的返回契约。

延迟绑定也不是免费的。把两种方案的常驻前缀画在同一张坐标上会看到一根交叉线：延迟绑定的底座是 4.1K——搜索工具 0.5K、8 个核心工具 1.6K、20 条技能描述 2K。这根交叉线是 §5 第一类边界的算术来源，也说明“按需加载”有它自己的固定成本。

![图 1](/images/fig-1-context-allocation.svg)

> **图 1**：只回答第一层——常驻前缀的账：延迟绑定恒定在 4.1K，与全量前置在约 10.5 个工具处交叉；§1.2 的注意力稀释与选择准确率不在坐标里，它们的证据在正文，本图与图 4 衡量的也不是同一件事；图内 22.8K = 104 个工具 × 200 Token + 2K 技能描述，§5 的 20.8K 只算工具。

## §2 三层位置与两个命中率：找得到，还要放得稳

把“按需加载”当成一种技术，很容易写成一张功能清单。更清楚的做法是先问三个问题：索引里放什么、合同什么时候加载、过程在哪里隔离。三个问题的答案，就是请求前缀里的三层位置：

- **`L0` 路由索引**：请求前缀里最先出现的一层，负责让模型找到能力。载体因实现而异——Skill 的目录、Tool Search 的搜索工具描述、仓库探索的 `grep` 行号、Subagent 的角色描述。
- **`L1` 合同加载**：命中后进入上下文的完整约束，比如 `SKILL.md` 正文、工具的完整 Schema、按行号切出的代码片段。
- **`L2` 隔离执行**：过程与大载荷被移出主窗口的地方，比如脚本沙箱、子上下文、临时文件或磁盘。

`L0` 不是一套共享的运行时索引，而是请求前缀里的一层位置；载体不同，共同点只是都先于合同出现，并且都占前缀预算。

三层定完，工程分歧只剩两个命中率：

- **检索命中率**：模型能不能从 `L0` 里找到正确的能力。它取决于检索键的区分度。
- **缓存命中率**：下一轮请求能不能复用上一轮的前缀。在 TTL 未过期、前缀长度也过了最小可缓存门槛时，它只取决于字节稳定性。

两个命中率会互相拉扯：`L0` 越丰富，检索越容易命中，但前缀越大；挂载位置越靠后，缓存越省，但合同可能来得太晚。本章先各算一遍，再看六种机制——Skill、老 MCP、Tool Search、CodeMode、Subagent、仓库探索——分别落在哪一层。

![图 2](/images/fig-2-binding-architecture.svg)

> **图 2**：五个来源各用一套检索键，却落在同一个前缀位置；图只给挂载位置与分流方向，脚注里的预算是 Codex 一个实现示例，索引结构、预算取值、命中率测法都没有通用答案。

### §2.1 检索命中率：同一份元数据，换一个键就换一个数

`L0` 的检索键大致来自三处：词面匹配（BM25、名称与触发词）、向量语义匹配、让模型直接读索引做路由。三者的失效方式不同，但差别不只在“怎么搜”：它们读的是 `L0` 里不同的字段，同一份元数据换一个键，命中率就会换一个数。

| 检索键 | 谁在这么做 | 公开数字（各自口径，见注） | 主要失效与对 `L0` 的要求 |
| --- | --- | --- | --- |
| 词面 | Claude Code 名称加权 6×、top 5；Codex BM25、top 8（code mode 只换调用面，检索仍走 BM25）；Anthropic Tool Search 内置 regex/BM25（最多 10,000 个 deferred tools，默认返回 5 条） | 命中率 IDA 7.5% / 15.8%；只改元数据 10.0% / 74.2%；误报（Codex）9→20 次 / 48 条对照 | 同义改写、跨语言；插件前缀把总分从 26 压到 12（名称相关分 24→10）；需要别名与稳定名称令牌 |
| 向量 | 自建实现（平台允许用 embedding 等策略自定义搜索工具，内置不含） | 无可比的公开命中率，也不要读成 0 | 长尾名词漂移、近义竞争；需要别名表、阈值与可解释 top-k |
| 模型路由 / 子代理 | Warp MCP search subagent（在子上下文里做自然语言检索） | MCP 定义最多 50K Token；约 90% 有 MCP 上下文的任务不需要；用到 MCP 的任务 Token 少 26%；MCP 可用但未使用时 Token 少 10% | 子代理调用与 RTT 不在主账单；目录要短、稳定、可缓存；主上下文只收选中的工具 |

> **表 1**：三种检索键的实现、公开数字与对 `L0` 的要求；词面一行来自一次 180 条查询的公开审计（120 条逆向查询 + 12 条产品名 + 48 条对照；作者在 Hex-Rays，测试对象含自家 IDA），7.5%/15.8% 与 10.0%/74.2% 的分母都是这 120 条逆向查询，斜杠两侧依次为 Claude Code / Codex，两组基线同时差了打分器与 top-k（名称加权 6×、top 5 对 BM25、top 8），所以 7.5% 与 15.8% 的差不能整体归给检索键，只有同一实现内的 Δ（7.5→10.0、15.8→74.2）是单变量；测的是检索返回，不是任务成功率；Warp 是厂商自报净节省，搜索子代理成本未单列；向量一行没有可比的公开命中率，不要读成 0；证据编号 E-10、E-20、E-21。

第一行的不对称最值得看：同一套 IDA 元数据，Claude Code 的 top-5 命中 7.5%，Codex 的 top-8 命中 15.8%；只改元数据，Codex 跳到 74.2%，Claude Code 只到 10.0%。元数据变好了，但只有读这些字段的检索键才吃到收益。Codex 的误报也从 9/48 升到 20/48——提高召回不是免费的。检索键不是“怎么搜”的实现细节，它决定了哪些字段进入排序，也决定了你的元数据投资能不能兑现。

要不要为这层付钱，还是那条朴素的账。先定规模：Anthropic 的文档给过一条粗线——可用工具超过 30–50 个之后，Claude 选对工具的能力开始下降；这是厂商的定性判断，没有公开曲线，当抽样的起点可以，当阈值不行。然后是抽样本身：从真实会话里抽 30–50 条请求（这里是条数，不是工具数，只够看方向），人工标注该命中的工具，算漏召回率；再估一次漏召回的平均返工成本（多跳搜索、重试、错误执行都算）；两者相乘，和前缀里少放这些工具省下的读成本放在同一单位下比。没有通用阈值，别人论文里的命中率不能直接搬。[E-10][E-20]

### §2.2 缓存命中率：TTL 内只认字节

缓存命中率不看体量，看稳定性：前缀里的 `L0` 增删改、发现后的挂载位置，任何一个字节变动都会让后缀重算。搜索工具的描述（`pi-mono` 的 `TOOL_SEARCH_DESCRIPTION`）保持恒定，其效果是 Server 晚注册时前缀字节不变。2026-07-28 的 MCP 把这件事写成了两个字段：`ttlMs` 决定列表多久可以复用，`cacheScope` 决定它能被谁缓存；TTL 到期后重新拉取，内容一变，前缀就动；不拉取，就接受旧索引。[E-03][E-19]

举个手算例。会话到第 25 轮，104 个工具的前缀约 20.8K Token，系统 4K，历史约 23K，合计约 48K。此时新挂一个 Server，若立即更新 `L0`，`tools[]` 从这一轮起变化，整段 48K 要按 1.25× 重写；比按 0.1× 读多付约 5.5 万 Token 等价。若冻结 `L0`，新工具在 compaction 前不可见，漏召回的成本要另算。

这笔账可以写成：一次重写约 5.5 万；如果新 Server 在剩余 25 轮里每轮有 `p` 的概率漏召回、每次返工 `C` Token，那么只有 `p × C × 25 > 5.5 万` 时，立即更新才划算。`p=10%`、`C=5K` 时是 1.25 万，冻结更便宜；`p=50%`、`C=10K` 时是 12.5 万，更新更划算。`p` 和 `C` 只能用自己的会话测；后文把这两个量写作 `p_漏` 与 `C_返工`。

这里说的“前缀”有边界：仓库探索的 `grep` 行号也是 `L0`，但它落在 `messages[]` 里，追加一条只写新消息，不重算既有前缀。§3 的图 3 把这三条路径画在同一根前缀上，差别只在插入点。

### §2.3 六种机制：三层位置的不同载体

把六种机制（五类延迟绑定 + 一个不延迟基线）放回三层位置，差异只剩载体与失效点。表 2 是全景；下面每类只留一个最小例。

| 类型 | `L0` 索引与检索键 | `L1` 合同 / `L2` 隔离 | 披露粒度 | 主要失效 |
| --- | --- | --- | --- | --- |
| **Agent Skill** | `name` + `description`；键是描述里的任务词与触发词 | `SKILL.md` 正文；`L2` 是 `scripts/`、`references/`、`assets/` | 目录树，按文件分支 | 描述过泛漏触发；正文过长；引用链太深 |
| **老 MCP** | 无独立 `L0`（`tools/list` 全量表） | 整张 `tools/list` 表（含 `inputSchema`）；无 `L2` | 平铺 Schema | 工具表线性膨胀；注意力稀释 |
| **Tool Search** | 搜索工具 + 核心工具；键是检索文档（BM25/regex） | 命中后的完整 Schema；无 `L2`，或由客户端挂载 | 检索命中 | 词法失配；额外 RTT；挂载位置影响缓存 |
| **CodeMode** | 小型代码 API；键是命名空间与函数名 | 类型签名 / `describeTool`；沙箱执行 | 代码调用 | 类型盲猜；沙箱调试 |
| **Subagent** | 角色 + 任务书；键是角色描述 | 子窗口内完整加载；子上下文 | 整包下沉 | 摘要丢错误码；约 15× 聊天 Token |
| **仓库探索** | `grep` 行号；键是路径与符号名 | 行号区间切片；磁盘 | 行号切片 | 切片割裂调用链；重复读回流 |

> **表 2**：五类延迟绑定与一个不延迟基线的 `L0/L1/L2` 载体、`L0` 检索键、披露粒度与主要失效对照。

**Skill** 的 `L0` 是目录里的 `name` 与 `description`，`L1` 是 `SKILL.md` 正文，`L2` 是 `scripts/`、`references/`、`assets/`。`description` 要同时回答“做什么”和“什么时候用”：`Helps with PDFs` 和 `Helps with documents` 在几十个技能里几乎没有差别，而写明“提取 PDF 文本与表格、填写表单”的描述才有区分度。正文建议控制在 5K Token 以内，长内容拆到 `references/`，引用只保持一层深度——每深一层都是一次新的检索决策。[E-07]

**老 MCP** 没有独立 `L0`：`tools/list` 返回的每个工具都带 `name` 与 `inputSchema`，一旦暴露就是完整 Schema，协议里没有 `defer_loading`，也没有工具搜索。`resources/list → resources/read` 与 `prompts/list → prompts/get` 都是“索引 → 内容”的两段式；tools 没有对应的 `tools/read`，`tools/list` 返回的就是全文。2026-07-28 的修订没有补上这一层，只补了三个与本文相关的旋钮：`tools/list` 建议确定性顺序（原文理由是 enable client-side caching and improve LLM prompt cache hit rates），可缓存结果必须带 `ttlMs` 与 `cacheScope`，列表变更改为 `subscriptions/listen` 的 `toolsListChanged` 订阅。[E-15][E-19]

真正把“索引先给、正文后读”写进协议的是 Skills 扩展（SEP-2640）：`skills/list` 返回 frontmatter、文件清单与每个文件的 SHA-256/字节数；`skills/get` 只补取同形条目，不读内容；`resources/read` 才读 `SKILL.md`。规范要求宿主 `MUST NOT retrieve files ahead of need, including on connection, listing, or approval`，并明确读 `SKILL.md` 不等于激活技能。[E-19] 协议自己也开始承认：索引层和内容层必须分开。

**Tool Search** 把工具表拆成两层：初始只暴露搜索工具与 `defer_loading: false` 的核心工具，其余标记 `defer_loading: true`；命中后，匹配项展开成完整 Schema。它比 Skill 多两条合同：搜索工具的描述必须稳定（`pi-mono` 的 `TOOL_SEARCH_DESCRIPTION` 刻意不列举可搜索工具，正是为了 Server 晚注册时前缀字节不变），搜索结果必须带足够 Schema（只返回工具名，模型还要猜参数）。主要失效是检索词与工具命名失配，以及每轮搜索的 RTT。[E-03][E-10]

**CodeMode** 把工具集暴露成代码 API：模型写代码调用，循环、过滤和大载荷留在沙箱，只有终态结果回到主窗口。`pi-mono` 在沙箱内消费未截断的 `structuredContent`，长类型声明退化为 `describeTool()` 指针。它的合同是“API 表面 + 沙箱权限 + 结构化返回”，主要失效是类型盲猜与沙箱调试。[E-05][E-08]

**Subagent** 把 `L1` 和 `L2` 整包下沉：子 Agent 在自己的窗口里加载能力、试错、压缩，主窗口只收摘要。合同变成“任务书 + 摘要约定”，治理重点从加载完整性转向摘要保真——子 Agent 只回“失败了”，父 Agent 只能盲目重派。代价是多 Agent 系统的 Token 约为聊天的 15 倍。[E-14]

**仓库探索** 是同一模式在文件系统上的版本：`grep` 返回路径与行号，是 `L0`；`read` 按行号区间加载，是 `L1`；仓库留在磁盘上，是 `L2`。但磁盘是被动存储，不是主动沙箱：它不会过滤、聚合或摘要，连续高频的窄切片仍会回填主窗口。这是它与 CodeMode、Subagent 的关键差别。

六种机制里有两处结构失配。Subagent 不向主窗口注入 `L1`，所以它的治理重点是摘要；仓库探索的 `L2` 只是被动磁盘，不能隔离。其余的差异，都可以放回两个命中率里比较。

## §3 请求是一根前缀：改前段，后段全要重算

要理解缓存，先要理解请求是怎么排的。Anthropic 的 Prompt Caching 文档把顺序写得很明确：缓存覆盖完整前缀 `tools`、`system`、`messages`，而且就是按这个顺序；每一层都建立在前一层之上，改动某一层会让这一层及其后的所有层失效。[E-11]

这里要分清三件事：

- 序列化顺序：`tools → system → messages` 是 API 的协议约定，不是 2017 年那篇论文推导出来的；改工具定义会让整个缓存失效，这是缓存文档写明的行为。[E-11]
- 向后传染：因果掩码让第 `i` 个 Token 的表示只依赖位置 `i` 及其之前的 Token。改变位置 `i` 的 Token，会通过注意力逐层传播到所有 `j >= i` 的表示，从而改变它们在后续层的 Key/Value；第一层的 K/V 只是各位置自身 Token 的投影，不会因为前文变了而变。这是模型结构层面的原因。[E-18]
- 字节边界：前缀缓存复用的是一段已经算好的 Key/Value，它能复用的最长前缀，恰好等于“从第一个字节开始、与上一轮完全相同的部分”。这条边界属于服务端工程实现，论文没有讨论。[E-11]

改 `tools[]` 里的一个字符，整个后缀都会失效。

可以把请求想成一根带子：`tools[]` 在最前面，`system` 在中间，`messages[]` 在后面。缓存按这根带子的前缀做哈希；你在前段剪一刀，剪口之后的字节没有变，但服务端能复用的最长公共前缀只到剪口为止，后面的 K/V 仍要重算。

先补两个词：读价是命中缓存后按输入价计的倍率，本文按 0.1× 算；写价是新建或重写缓存前缀的倍率，本文按 1.25× 算（1 小时 TTL 为 2×；部分模型的读价低于 0.1×）。

![图 3](/images/fig-3-kv-cache-sequence.svg)

> **图 3**：三条策略的差别不在“是否渐进披露”，而在谁拥有 `tools[]`；表 4 把这三种挂载位置对应回真实实现（`tool_addition` 与 deferred 是“冻结 + 消息追加”的两个变体）。

起点不同，重写频率也不同：改写是一次性动作，尾插跟着发现次数走，消息追加只碰新消息。

一个常见的估算是把“本轮省下的读价”和“本轮重写后缀的写价”直接相比。设这一轮新增 `n` 个工具、每个 Schema 为 `ΔL₀` Token，`system` 与历史消息合计 `S_sys + M_t` Token，读写单价分别为 `P_read`、`P_write`：

`n · ΔL₀ · P_read < (S_sys + M_t) · (P_write - P_read)`

这个不等式看起来合理，但它只比较了一轮。尾插的代价不是一次性的：每次发现都要重写一次后缀，发现越晚，后缀越长。被发现的工具也不是一次性收益：它从此常驻，后续每一轮都按读价计费。省下的读价和付出的写价都要按整个会话累计，结论才会不一样。与其手拍一个 10K/60K 的算例，不如把账单跑出来。

`experiments/cache_bill_sim.py` 用确定性模型比较三种挂载策略：全量前置、尾插 `tools[]`、冻结 `tools[]` 并把新 Schema 追加到 `messages[]`（这条在客户端实现时需要常驻派发器）。基线参数：

- 50 轮会话，96 个延迟工具加 8 个核心工具（全量前置按 104 个计）；
- 每个 Schema 200 Token，系统提示 4,000 Token，每轮消息增量 900 Token；
- 缓存读 0.1×、写 1.25×，成本按输入价归一化为 Token 等价，不绑定具体模型单价；
- 发现事件在第 1–49 轮里均摊，每次一个；另跑一组 `--discovery-schedule late`，把发现全部挤进最后 10 轮，`k=20` 时每轮 2 个。

`k` 指一次会话里累计挂载的新工具数；基线下每次发现挂 1 个，`k` 才等于事件轮数，所以 `k=20` 在基线里是 20 个事件轮，在“每次挂 5 个”的场景里只对应 4 个，在晚发现场景里是 10 个。

模型不计检索漏召回、发现 RTT、TTL 过期与最小可缓存前缀；下文换 TTL 只是把写入倍率从 1.25× 换成 2×。晚发现扫描也只改发现时点，不改每轮消息增量与 Schema 大小，读数要按同一口径比较。[E-16]

这里的工具基线与 §1 一致：96 个可延迟工具加 8 个核心工具，共 104 个。两张图的口径不同：图 1 只数常驻能力前缀（搜索工具、核心工具、技能描述），不含 `system` 与对话历史；图 4 中尾插/消息线的 202K 起点把这些都按缓存乘数累计了进去。所以交叉点不是同一个量：图 1 比静态前缀大小（约 10.5 个工具），图 4 比 50 轮累计账单（`k≈3.8`），后者把每次发现的重写代价也算了进去。

结果在图 4：在这个密度下，尾插在 `k≈3.8` 处越过全量前置，k=20 时三条线的端点值标在图内。推动交叉点的是后缀长度：每次尾插都要把 `system` 和全部历史消息按写价重算，Schema 本身只占其中一小段；发现越晚，后缀越长，单次重写越贵。全量前置的 `tools[]` 与 `system` 首轮按写价建立，之后不再变化，每轮只按读价取用；每轮新增的那条消息仍然要写，只是它很短。

交叉点不是一个常数。把发现时点、挂载批量、写价和 Schema 密度分别改一档，表 3 是同一口径下的读数：

| 场景 | 参数改动 | 交叉点 | k=20 时尾插 ÷ 全量 | 读数边界 |
| --- | --- | ---: | ---: | --- |
| 基线 | 200 Token/Schema，每次挂 1 个、均摊在前 49 轮，TTL 5 分钟，写 1.25× | `k≈3.8` | 2.59×（k=10 为 1.61×） | 本文的归一化口径；k=20 端点：尾插 831K、全量 320K、冻结 217K |
| 晚发现 | 发现压到最后 10 轮，k=20 时每轮 2 个 | `k≈2.3` | 不并列（轮数不同） | k=20 只剩 10 个事件轮，与基线不同轮数；k=10 为 2.23× |
| 批量挂载 | 每次搜索挂 5 个工具 | `k≈14.9` | 1.06× | 重写次数从 20 次降到 4 次 |
| 长 TTL | 写价 1.25×→2×（1 小时） | `k≈2.6` | 3.41× | 全量前置的首建也按 2× 计，基线从 320K 抬到 373K |
| 重 Schema | 600 Token/Schema | `k≈10.8` | 1.53× | 交叉点右移 |
| 更重 Schema | 1,200 Token/Schema | `k≤20` 内无交叉 | 0.99× | 953.1K 对 959.9K，尾插反而便宜约 0.7% |

> **表 3**：同一仿真在六个场景下的交叉点与端点读数，均由 `experiments/cache_bill_sim.py` 生成，`results-*.json` 可复算；跨行只能比同一列，`k=20` 对应的事件轮数不同（基线 20 / 晚发现 10 / 批量 4）；冻结 `tools[]`、只追加消息的那条线从 `k>0` 起最低（`k=0` 与尾插同起点）：200 Token 时 217K，1,200 Token 时 339K；`k` 是累计挂载的新工具数。

最反直觉的是最后两行：工具 Schema 越重，“尾插贵过全量”这个结论越不成立。全量前置的常驻前缀按工具数线性放大，尾插的重写代价却主要由 `system` 与历史消息决定，两者斜率不同。`k≈3.8` 是 200 Token 这个假设的产物，不是普适常数；可迁移的结论只有一条——尾插的代价等于重写次数乘当时的后缀长度。

这套读数仍然是参数化模型，不是生产 trace。要校准它，最便宜的办法是拿一次真实 API 会话的 usage 日志重放：每轮返回的 `cache_read_input_tokens` 与 `cache_creation_input_tokens` 直接给出读了多少、写了多少，把仿真的预测量和实际量按轮对齐。偏差通常来自四处——轮间隔超过 5 分钟的 TTL 过期、最小可缓存前缀没达标、检索漏召回导致的多跳、以及 compaction 改写了历史。四处都能量出来，仿真模型才算校准过；量不出来，就把它当假设而不是结论。

![图 4](/images/fig-4-cache-bill.svg)

> **图 4**：三条线是三种挂载策略在基线参数下的累计账单；五个敏感性场景的完整读数在表 3，图内只注记两档更重密度的交叉点移动。

尾插还有第二个问题：它只追加，不淘汰。`setActiveTools` 把新工具名加到激活列表尾部；在没有重置或回收路径的实现里，只要运行足够长、主题足够多，激活列表就会单调增长，最终逼近全量集。为什么不直接用 LRU 淘汰旧工具？因为从 `tools[]` 中间删除同样会改动前缀字节，触发同等级别的后缀重算；而且删掉工具之后，历史里的 `tool_call` 就失去了对应的定义，是否可接受取决于 API 的校验规则，删除前必须确认契约。所以，只要 active 集合仍被铺进顶层 `tools[]`（`none` 分支），每次追加都是一枚棘轮：缓存账单只能往上走；走 `changes`/`additions` 时，追加落在消息段，账单只增加新增消息项的写价。

在这三条仿真策略之外，还有一条 API 原生的路：`inline-tools-2026-09-15` beta 允许在会话中途新增工具、或修改已有工具的定义，而不改动 `tools` 本身——把新定义放进一条 mid-conversation system message 的 `tool_addition` 块，`tools` 保持首次发送的样子。官方文档写明，这样缓存前缀仍然匹配，只有追加的那条消息会被当作新输入处理。

有一个例外：如果 `tools` 数组里没有任何非 deferred 工具，第一个这样定义的工具会让那次请求付一次完整的 cache miss；本文基线有 8 个核心工具常驻，不触发这个例外。对账单来说，这条路径和“冻结 + 消息追加”是同一个画像，区别在于它不需要客户端侧那层 Schema 注入派发器：模型直接返回针对新工具的 `tool_use`，但执行 handler 仍在客户端。门槛是模型要支持 mid-conversation tool changes，并且请求要带 beta header。[E-11]

API 侧路径省掉了客户端的 Schema 派发器，但依赖债没有省掉，只是换了位置。把它写成与后文派发器同形的格子：`p_执行 × C_失败 + 维护`；`p_执行` 是执行侧出错的概率——handler 仍在客户端，工具名到 handler 的映射可能写错，或会话中途改了定义、handler 仍按旧版解析参数。门槛那道布尔量比概率项更硬：不满足时整条路径不可用，只能退回冻结 + 消息追加——这不是概率性降级。

具体分流要看平台。`inline-tools-2026-09-15` 覆盖 by-value 的 `tool_definition`，在 Claude API、Claude Platform on AWS、Google Cloud（Anthropic managed）与 Microsoft Foundry 可用；`mid-conversation-tool-changes-2026-07-01` 在 Bedrock 与 Google Cloud（Google managed）可用，也覆盖前述四家，但不支持 by-value 定义。两者都可用时，官方建议发 `inline-tools-2026-09-15`。[E-11]

引用解析是另一条失败路径，常被顺手并进这个格子，值得单独说清。`tool_addition` 默认按名引用 `tools` 里已声明的工具；引用一个未声明的名字，请求直接 400，整轮不进模型——Claude API 的报错体里，`error.details.error_code` 是 `tool_reference_unresolved`。这是能按错误码数的确定性事件，不该和概率项混在同一个 `p` 里。by-value 定义根本不经过 `tool_reference`；走 `defer_loading` 的工具搜索路径虽然用引用，但引用由 API 在模型看到之前就展开成完整定义。所以两条路都不会出现“模型拿着半个 Schema 去调用”的失败形态。两类失败都落在调用日志，不落在缓存账单——这正是它和尾插那笔账最容易被混算的地方。[E-10][E-11]

但这里有一个容易被忽略的前提：缓存悬崖不是渐进式披露的固有代价，而是挂载位置的代价。Anthropic 的 Tool Search 明确说它不会破坏 prompt caching，因为 deferred tools 根本不进初始上下文，系统提示前缀与核心工具定义仍然可缓存。

`pi-mono` 的 `setActiveTools` 在客户端追加工具，落到哪一段由 provider 能力分支决定（三档优先级在 §4.3 展开）：能走 `changes` 或 `additions` 的，写价只落在新增的消息项上；只有退到 `none` 分支，新工具才尾插进 `tools[]`，也就是上文说的那枚棘轮。Codex 的 `ToolSpec::ToolSearch` 在固定 commit 里标的是 `execution: "client"`，搜索由客户端执行，挂到哪里也由客户端决定。三套实现、四条挂法（表 4），账单只在能逐字节核算的地方成立。[E-10][E-03][E-04]

## §4 三层治理：L0 预算、L1 挂载、L2 隔离，账单跟着位置走

真实系统不会只在一个维度上做选择。它们要同时决定 `L0` 的预算、`L1` 的挂载位置、`L2` 的隔离方式。下面用三个实现把这三件事拆开。

### §4.1 技能目录：截描述、整行略过，还是不设上限

先看 `L0` 的预算。`pi-mono` 把 Agent Skills 目录里的 `name`、`description` 与 `filePath` 三个字段渲染成 `<name>`、`<description>`、`<location>` 三个 XML 元素，没有额外的预算熔断。[E-01]

```ts
// badlogic/pi-mono @ 1f6f319: packages/coding-agent/src/core/skills.ts:L365-L388（节选）
// 节选：原文头部用数组字面量，循环内已用 lines.push；此处把 <available_skills> 一行也改为 push，并省略 escapeXml(...) 与 return lines.join(...)
lines.push("<available_skills>");
for (const skill of visibleSkills) {
	lines.push("  <skill>");
	lines.push(`    <name>${skill.name}</name>`);
	lines.push(`    <description>${skill.description}</description>`);
	lines.push(`    <location>${skill.filePath}</location>`);
	lines.push("  </skill>");
}
lines.push("</available_skills>");
```

技能少的时候，这个清单很干净；技能到几百项时，`L0` 自己就会变成新的膨胀源。Codex 在这里有两套彼此独立、作用于同一份清单的杠杆。第一套是预算分配器：`skill_metadata_budget` 在 `render.rs:L169-L195` 里三选一返回预算——宿主给的上限（封顶 10,000 Token）、窗口的 2%、或默认的 8,000 字符；它返回预算值与计量单位（Token 或字符），不设置任何标志。

第二套是宿主开关：`SkillsExtensionConfig.omit_descriptions` 的注释写明 “Whether descriptions are omitted from rendered catalogs only”，与预算是否超限无关；打开时 `description()` 直接返回空串，两处提示词同时改：目录正文从 `name, description, and` 改成 `name and`，`usage_instructions` 从 `name + description +` 改成 `name +`。[E-09][E-02]

真正决定“谁被截断、谁被整行略过”的是 `allocate_skill_lines`。它按三档走：

1. 全价（名字 + 描述 + 定位符）装得下：全部保留。
2. 全价装不下、最低价（名字 + 定位符）装得下：用 `allocate_description_chars` 把剩余预算逐字符轮转分配——每轮给每个技能各加一个字符，直到预算耗尽或描述取完，避免单个技能吃光剩余额度。
3. 连最低价都装不下：这一行标成 `Omitted`。

`SkillRenderReport::warning_message` 再根据 `omitted_count` 生成 “Exceeded skills context budget…” 警告，由扩展层发出。被牺牲的顺序是先描述、后整行，对应 `allocate_skill_lines` 的下半段：

```rust
// openai/codex @ 42248f5: codex-rs/ext/skills/src/render.rs:L394-L421（`allocate_skill_lines` 下半段，节选）
// 节选：上半段的全价分支与 `SkillLine::minimum_cost` 的方法体略去；此处保留最低价分支与 `Omitted` 标记
    let minimum_cost = skill_lines.iter()
        .fold(0usize, |used, line| used.saturating_add(line.minimum_cost(budget)));

    if minimum_cost <= budget.limit() {
        return allocate_description_chars(
            budget, skill_lines,
            budget.limit().saturating_sub(minimum_cost),
        )
        .into_iter()
        .map(SkillLineAllocation::DescriptionChars)
        .collect();
    }

    // 注：连最低价都装不下，逐行标记 Omitted
    let mut used = 0usize;
    skill_lines.iter().map(|line| {
        let next_used = used.saturating_add(line.minimum_cost(budget));
        if next_used <= budget.limit() {
            used = next_used;
            SkillLineAllocation::DescriptionChars(0)
        } else {
            SkillLineAllocation::Omitted
        }
    }).collect()
}
```

这条分配器守住了 `L0` 的预算上限，但也砍掉了自然语言触发词。当几百个技能名称高度近似时，`L0` 首跳路由会退化成纯名称盲猜，漏召回和错选都会上升。`pi-mono` 的选择相反：它保留描述，但把预算问题留给下游；技能再多，清单也会线性增长。

三种选择守的是不同的东西：Codex 的分配器守预算上限（超限先截描述，再整行略过），`omit_descriptions` 开关守渲染成本（宿主主动选择去掉描述，名称与定位符仍在），`pi-mono` 守检索质量（保留描述，把溢出留给下游）。问题在于，`L0` 是检索索引，而索引本身也要占预算；你不可能既让它无限丰富，又让它不占地方。

### §4.2 工具索引的账：字节上限，还是 Token 配额

技能目录只是 `L0` 的一本账。Tool Search 还有第二本账：搜索工具的描述里要不要列出可搜索的 MCP Server，列多少。同一个问题，Codex 和 `pi-mono` 选了两个不同的单位，也落在两个不同的 `L0` 载体上：前者给源描述设字节上限，后者给 CodeMode 的内联目录分 Token 配额。两种载体放在一起，更能说明“预算算法本身就是一种设计”。

Codex 给源描述设了一个字节上限：`MAX_TOOL_SEARCH_SOURCE_DESCRIPTION_BYTES` 是 512 KiB（524,288 字节；按 ASCII 下 4 字节/Token 粗估约 131K Token，约占 200K 窗口的 65.5%）。`source_descriptions` 按源名去重、字典序迭代；渲染前先扣除所有源名的固定开销 `reserved_name_bytes`，剩下的才是描述预算。这个上限相对单轮上下文很宽，更像防止协议层被撑爆的安全阀，而不是注意力预算。[E-04]

```rust
// openai/codex @ 42248f5: codex-rs/core/src/tools/handlers/tool_search_spec.rs:L55-L65, L78-L79（节选；原文外层缩进已去除，语义未变，省略处已标出）
let mut description_budget =
    MAX_TOOL_SEARCH_SOURCE_DESCRIPTION_BYTES.saturating_sub(reserved_name_bytes);
let mut rendered = String::new();
for (name, description) in source_descriptions {
    let separator_bytes = usize::from(!rendered.is_empty());
    let required = separator_bytes.saturating_add(2).saturating_add(name.len());
    if required
        > MAX_TOOL_SEARCH_SOURCE_DESCRIPTION_BYTES.saturating_sub(rendered.len())
    {
        continue;
    }
    // …（省略 L66-L77：换行、名称写入、`if let Some(description)` 与预算扣减）
    let bounded_description =
        take_bytes_at_char_boundary(&description, description_budget);
```

这段代码有三层优先级：源名的固定开销先预留，预算耗尽时先牺牲描述；名字的优先不是绝对的，连“`- ` + 名字 + 分隔符”都放不下时整项跳过；截断走 `take_bytes_at_char_boundary`，不会切出半个 UTF-8 字符，但可能在句子中间切断。

`pi-mono` 的 `selectCatalog` 换了一个单位：给 CodeMode 的内联工具目录分配 `inlineBudget` 时，按 `Math.ceil(section.length / 4)`（`extensions/codemode/tool.ts:L247`；`CHARS_PER_TOKEN = 4` 定义在 `L144`）估算每个工具完整 section 的 Token 成本，按命名空间轮询分配——每组先放自己最便宜的工具，放不下就退出，其他组继续。它的单位是“一个工具的完整 section”，放不下就整段不显示；目标是公平，注释写明“每个命名空间都先被代表，然后才有命名空间被补全”，防止一个大 Server 把预算吃光。[E-05]

两种预算的差别可以收成一句话：Codex 用字节上限守住协议与窗口的硬边界，按字典序装入、装不下就跳过；`pi-mono` 用 Token 配额守住公平性，按命名空间轮询决定谁先被展示。前者优化“不要爆”，后者优化“不要饿死”；两者都承认 `L0` 自己也要被预算治理。

### §4.3 L1 的挂载：谁拥有 `tools[]`，谁承担重算

再看 `L1` 的挂载。`pi-mono` 的 `searchAndLoad` 用 BM25 在未激活工具（`codemode` 或 `deferred`）里检索，命中后把工具名追加到激活列表尾部：

```ts
// badlogic/pi-mono @ 1f6f319: packages/coding-agent/src/extensions/tool-search/tool.ts:L300-L314
function searchAndLoad(
	tools: NonNullable<ToolSearchToolOptions["tools"]>,
	query: string,
	limit: number,
): ToolSearchResultTool[] {
	const active = tools.getActiveTools();
	const candidates = tools.getAllTools().filter((tool) => isSearchable(tool.exposure) && !active.includes(tool.name));
	const documents = candidates.map((tool) => createToolSearchDocument(tool, tool.namespace));
	const matches = new Bm25Ranker().rank(query, documents, limit);
	if (matches.length > 0) tools.setActiveTools([...active, ...matches.map((match) => match.name)]);
	return matches.map((match) => ({
		name: match.name,
		description: candidates.find((tool) => tool.name === match.name)?.description ?? "",
	}));
}
```

下一轮模型就能看到这些工具，但落在哪一段取决于 provider 的能力分支，分支之间还有优先级。最高优先的是 `changes`：模型同时支持中途 system message 与 additional tools 时，`toolsAdded` 写进一条 `additional_tools` 消息项，顶层 `tools[]` 为空。第二档是 `additions`：支持 tool search 时顶层 `tools[]` 保持不变（只有删除或重定义才会重写），新增工具以 `tool_search_output` 进入消息段。这两条都不改写顶层 `tools[]`，写价只落在新增的消息项上。

只有 `none` 分支把新工具放进顶层 `tools[]`，尾部变了，`matches` 要新写，`system` 和 `messages[0..t]` 要重算——这才是 §3 的尾插悬崖。[E-03][E-22]

还有一个约束：`pi-mono` 是客户端 Agent，工具集由它自己维护；但在这个 `searchAndLoad` 扩展里，命中后只是把名字追加到 active 列表，并不直接构造下一次请求。到 provider 层，`toolsAdded` 才按上一段那三档优先级编码（`additions` 分支下，工具定义是否带 `defer_loading: true` 取决于 `toolSearchResult`）。端到端的挂载位置取决于 provider 分支，不是扩展单方面决定。只有在 `none` 分支上，尾插才是代价最小的做法——原地改写会让整个工具表失效，从中间删除还会让历史 `tool_call` 失去对应的 Schema。尾插不是最优解，是那条分支下的局部最优。[E-03]

Anthropic 的 Tool Search 由 API 侧处理：用 `defer_loading: true` 标记的工具不进初始上下文，模型只看到搜索工具和核心工具；搜索命中后，API 在对话历史里追加 `tool_reference` 块，再把它展开成完整定义。

“发送”和“进上下文”是两件事：完整定义仍然每次都随 `tools` 数组发送，`defer_loading` 控制的是它进不进初始上下文。官方给出的结论是这不会破坏 prompt caching，因为 deferred tools 被排除在初始前缀之外，可缓存前缀的字节不受影响——这是官方口径，本文没有独立测量前缀字节。[E-10]

Codex 的做法又不一样。它的 `ToolSpec::ToolSearch` 在固定 commit 里标的是 `execution: "client"`：

```rust
// openai/codex @ 42248f5: codex-rs/core/src/tools/handlers/tool_search_spec.rs:L97-L98
    ToolSpec::ToolSearch {
        execution: "client".to_string(),
        // ...
```

工具搜索由客户端执行，返回 `ToolSearchOutput { tools }`。客户端要把它写回响应项，再随历史一起发出去；写回点是 `to_response_item`：

```rust
// openai/codex @ 42248f5: codex-rs/core/src/tools/context.rs:L290-L305（节选）
// 节选：仅把 rustfmt 的多行链式调用压成单行，语义未变；`impl` 块头与相邻方法略去
    fn to_response_item(&self, call_id: &str, _payload: &ToolPayload) -> ResponseInputItem {
        ResponseInputItem::ToolSearchOutput {
            call_id: call_id.to_string(),
            status: "completed".to_string(),
            execution: "client".to_string(),
            tools: self.tools.iter().map(|tool| {
                serde_json::to_value(tool).unwrap_or_else(|err| JsonValue::String(format!("failed to serialize tool_search output: {err}")))
            }).collect(),
        }
    }
```

这段代码能确认的是“搜索在客户端发生、结果由客户端写回响应项”；它没有规定宿主下一次请求把这份结果放进 `tools[]` 还是随输入项发送——这正是表 4 把 Codex 的缓存后果写成“取决于客户端”的原因。[E-04]

还有一条客户端路径是“冻结 `tools[]` + 消息追加”。它需要一层常驻派发器：在正确的消息位置注入 Schema、校验模型返回的 `tool_use` 是否引用了已注入的定义、再把调用路由到对应 handler。三个环节任一出错，症状都是调用失败或重复执行，不会出现在缓存账单里。派发器本身不增加每轮 Token——注入 Schema 的 Token 已计入图 4 的消息线——但它增加的是实现路径与故障面；图 4 的账单不含这份实现成本。

把它写成一阶近似：`(p_注入 + p_漂移 + p_重复) × C_失败 + 维护`（三项可能同时发生，独立假设下是 `1 − Π(1−p_i)`；`维护` 按会话摊）。`p_注入` 是注入点放错（写进了错误的 `messages[]` 位置），`p_漂移` 是 Schema 版本与注入内容不一致，`p_重复` 是模型重复提交已执行的调用；`C_失败` 是一次失败调用与排查的成本。三项概率只能从自己的派发器日志里数，但它至少把“实现成本”从形容词变成了可以填数的格子。

| 实现 / 路径 | 谁掌握挂载权 | 发现后的工具挂到哪 | 缓存后果 | 图 4 映射（若有） |
| --- | --- | --- | --- | --- |
| Anthropic · deferred | API 侧 | `defer_loading: true` 的工具不进初始上下文；搜索命中后 API 在对话历史中追加 `tool_reference` 块并展开，下一次请求仍发送同一 `tools` 数组 | 前缀不受影响 | 冻结 `tools[]` + 消息追加（展开在服务端，无需客户端 Schema 派发器） |
| Anthropic · `tool_addition` | API 侧 | `tools` 保持首次发送不变；新定义写进 mid-conversation system message | 前缀仍匹配，只处理追加消息 | 冻结 `tools[]` + 消息追加（定义以 `tool_addition` 块写入，无需客户端 Schema 派发器） |
| `pi-mono` | 客户端 | `setActiveTools` 追加到 active 集合；provider 按能力分支编码（三档优先级见本节），落点可能是 `additional_tools`、`tool_search_output` 或顶层 `tools[]` | 取决于分支：`none` 进 `tools[]` 时 `matches`、`system`、`messages[0..t]` 按写价重算；`changes` 与 `additions` 只写新增消息项（前者顶层 `tools[]` 为空，后者保留到最近一次删除或重定义） | `changes`/`additions` → 冻结或空 `tools[]` + 消息追加；`none` → 尾插 |
| Codex | 客户端 | `tool_search` 返回 `ToolSearchOutput { tools }`，客户端写回响应项；是否进 `tools[]` 由宿主决定 | 取决于实现；固定 commit 里是 `execution: "client"` | 取决于客户端 |

> **表 4**：四种 `L1` 挂法的对照；缓存账单跟着挂载位置走，而不是跟着“是否渐进式披露”走；最后一列映射到图 4 的三条曲线：`tool_addition` 与 deferred 都落在“冻结 + 消息追加”这条线上——前者把定义写进 `tool_addition` 块，后者由服务端展开 `tool_reference`，写入位置都在消息段，且都不需要客户端维护 Schema 派发器；与客户端自己冻结 `tools[]`、把 Schema 注入 `messages[]` 的路径相比，只有自己实现这条线才需要维护这层 Schema 派发器；deferred 写入的是紧凑引用块，图 4 的 217K 对它只能算同形近似，不是精确账单；`pi-mono` 落在哪条取决于 provider 分支（`changes` / `additions` / `none`），Codex 对应哪条取决于客户端怎么挂。

同样是渐进式披露，挂载位置不同，缓存账单可以从“每次发现重算整个后缀”到“只写新消息”。所以，真正要回答的是：发现后的能力挂到哪一段，谁来决定。

### §4.4 L2 的隔离：把大输出挡在窗口之外

最后看 `L2` 的隔离。`pi-mono` 在直连 MCP 的文本输出超过 20 KiB（20×1024 字节）时，只保留头尾，把全文转存到临时文件；`codemode` 则在沙箱内消费未截断的 `structuredContent`，只把终态结果返回模型。[E-05]

这个分界点在 `convertMcpResult` 里看得很清楚：

```ts
// badlogic/pi-mono @ 1f6f319: packages/coding-agent/src/extensions/mcp/tools.ts:L227-L234
const { content, fullOutputPath } = await limitMcpContent(converted, options.saveOutput ?? saveToTempFile);
const { _meta: _ignored, ...scriptResult } = result;
return {
	content,
	details: { server, tool, ...(fullOutputPath ? { fullOutputPath } : {}) },
	structuredContent: scriptResult as unknown as JsonValue,
	...(result.isError ? { isError: true } : {}),
};
```

`limitMcpContent`（上限定义在 `packages/mcp/src/output-limit.ts:L9`）对超过 20 KiB 的文本保留头尾、切掉中间，全文由 `saveToTempFile` 落盘；`details.fullOutputPath` 把落盘路径带进返回结构，`limitMcpContent` 同时把 `[Full output: <path> (read it with offset/limit)]` 追加进模型可见的文本块，模型需要时再按路径读。注意同一个返回值里的 `structuredContent`：它是去掉 `_meta` 之后的其余字段，且没有被 `limitMcpContent` 截断，CodeMode 脚本拿到的是完整结构。截断发生在“模型可见内容”这一层，不发生在“沙箱可见数据”这一层。

Codex 优先引导模型直跑或修补外置 `scripts/`，避免让模型重抄大段脚本文本，这条引导写在技能提示词里 [E-02]；通过 `ToolCallSource::CodeMode` 触发 `ToolSearchHandler` 时，会传入 `tool_input_schema_max_bytes` 上限（限制工具输入 Schema 的字节数），并以 `JsonToolOutput` 返回 `tools` 列表（`tool_search.rs:L219-L277`）[E-04]。

这些做法的共同点是：把大载荷和试错过程移出主窗口，只把结果或指针带回来。但 `L2` 的语义是“把数据移走，并定义一个返回契约”：数据还在，只是换了位置。如果契约太模糊，数据会以另一种形式回来：模型重新 `read` 临时文件，子 Agent 只回传“失败”，或者模型盲猜脚本字段再试一轮。

Subagent 是 `L2` 的另一种形态。它把整个试错过程放进子上下文，主窗口只收摘要；代价是多 Agent 系统的 Token 约为聊天的 15 倍，以及摘要保真的风险。CodeMode、临时文件、Subagent 三者都在做同一件事：用一次“结果回来”替代“过程回来”。区别只在于，结果的形式是脚本输出、文件指针，还是一段自然语言摘要。[E-14]

### §4.5 同一张表看两个实现：分歧在预算与挂载权

四节拆开读，很容易变成四段源码导读。把它们按三层位置并排，结构性分歧只剩两处：`L0` 的预算算法，和 `L1` 的挂载权归谁；`L2` 是同一原则下的实现差异。

| 位置 | `pi-mono` @1f6f319 | Codex @42248f5 | 分歧的性质 |
| --- | --- | --- | --- |
| `L0` 预算 | 技能目录全文渲染 `name`/`description`/`location`，不设上限，溢出留给下游；CodeMode 目录另有 `inlineBudget` Token 配额 | `skill_metadata_budget` 三选一（10K Token / 2% 窗口 / 8K 字符）+ `allocate_skill_lines` 先截描述、再整行略过；Tool Search 源描述另有 512 KiB 字节上限 | 检索丰富度 vs 预算上限：一个把截断写进分配器，一个对技能目录不设上限 |
| `L1` 挂载 | 客户端 `setActiveTools` 追加到 active 集合；provider 按能力分支编码（三档优先级见 §4.3） | `ToolSearch` 标 `execution: "client"`，结果由客户端写回响应项，放不放进 `tools[]` 由宿主决定 | 挂载权都在客户端；差别在是否替宿主做决定 |
| `L2` 隔离 | 直连 MCP 文本超 20 KiB 保留头尾、全文落盘；`structuredContent` 不截断 | 引导模型直跑或修补外置 `scripts/`；CodeMode 触发 `ToolSearchHandler` 时传 `tool_input_schema_max_bytes` | 都是“把大载荷移走”：一个按字节截断并回传路径，一个按 schema 字节设上限 |

> **表 5**：两个固定 commit 实现的逐层对照；`pi-mono` 的三种选择都偏向“保住检索质量、把代价推给下游”，Codex 的三种选择都偏向“在协议边界内设上限、把决定权留给宿主”；这不是谁更先进，而是两个实现替谁做决定。

这张表也解释了表 4 的挂法分布：`L1` 的账单跟着挂载权走，而挂载权是产品决定，不是协议决定。

## §5 边界与反方：什么时候不该用，反方能走多远

### §5.1 三种硬边界：小工具集、单轮 SLA、安全红线

渐进式披露不是默认正确。它在三种边界上不划算，甚至会制造新的故障。

- **小规模高频固定工具集**：按单个常规工具 Schema 约 150~250 Token 估算（以实际 Schema 为准），核心工具不超过 8 个时（“8 个”是本文的工程假设，不是官方阈值），全量前置的工具 Schema 开销只有约 1.2K~2K Token（不含 20 条技能描述约 2K）；配合不可变前缀缓存，首轮直达，也没有检索漏召回（选错仍可能发生）。为了省这点 Token 引入搜索 RTT 或先建索引，是把简单问题做复杂。
- **强单轮 SLA 的实时链路**：语音对话、行内补全这类交互，等不起模型自发的 `L0 → L1` 多跳往返。如果能力总量确实大，应该在入口用确定性规则或轻量路由器先裁出静态子集（下称入口硬路由），而不是让模型在单轮里自搜。
- **全局不可遗漏的安全与合规红线**：支付、权限、数据出境这类约束，不能依赖模型“记得去读”；它们必须常驻不可变系统前缀。渐进式披露的前提是“模型会主动找”，而红线的前提是“模型不需要找也一定看得见”。

入口硬路由不是免费的。它的成本不在 Token 账单里：误路由率决定返工，规则维护随工具集变化上升；被规则裁掉的工具不会进入候选，模型无法在单轮里自救。

把它写成一条粗糙的盈亏平衡：硬路由的期望成本 ≈ 规则维护 + `p_误 × C_返工`；检索的期望成本 ≈ `C_RTT + p_漏 × C_返工`。按 `p_漏=5%` 算，`p_误=5%`、`C_返工=10K`、`C_RTT=2K` 时，规则维护要低于 2K/请求；`p_误=20%` 时，门槛降到 0.5K。数字是示意，`p` 和 `C` 必须用自己的路由日志测。

### §5.2 反方的最强形态：1M 窗口 + compaction

把反方推到最强：窗口 1M，读缓存 0.1×，写一次 1.25×，“全量注入 + compaction”在工程上更简单。

- 轻量口径：104 个工具 × 200 Token ≈ 20.8K，约占 1M 的 2%。
- 官方口径：按 72K/50+ 工具换算，1.2K~1.4K/工具；按同一密度计，104 个工具约 125K~146K，占 1M 的 12.5%~14.6%。

两种口径下，`tools[]` 都从第一轮起冻结；两次 compaction 之间，`tools + system` 前缀可缓存，消息段按追加处理。这个优势有个前提：两次 compaction 之间的停顿时长仍在缓存 TTL 内（默认 5 分钟；1 小时 TTL 写价 2×），长思考或人工停顿会让前缀过期重写。没有检索层就没有漏召回，没有发现往返就没有额外 RTT。[E-10][E-17]

compaction 在窗口接近上限时重写历史，但那是一次可预算的、摊到很多轮上的写，而不是每次发现都重写后缀。按 1M 窗口、每轮约 900 Token 估算，大约一千轮才需要重写一次历史；粗算一次重写约 1M × 1.25 = 1.25M Token 当量，摊到一千轮约每轮 1.25K，接近常数。这 1.25M 只算了输入侧的重写价：压缩要先生成摘要，摘要 Token 按输出价另计；压缩后的摘要也要在后续每轮重新读入——两项会把单次成本再抬高一些，但改变不了摊薄后接近常数的量级判断（这条估算不在 §3 的仿真账单里）。对于工具集稳定、会话不长的团队，这套方案可以把“漏召回”和“发现往返”从账单里彻底删掉；在检索质量不够稳的场景里，它可能比客户端检索更便宜。

compaction 的输入侧账单便宜，但它的失效面不在账单里。压缩是一次有损摘要：工具调用被中断后留下的半截状态、原始错误码、幂等键，都可能在重写时被摘要掉。副作用一旦发生，重试就要靠这些字段去重；摘要不保证它们还在，所以有不可逆副作用的链路不能用 compaction 替代确定性的状态外置。它适合压缩探索过程，不适合压缩执行契约。

### §5.3 缓存余量够不够付发现成本

图 4 只算缓存账单，它给出的是三条线的排序：冻结 `tools[]` 那条线始终最低，全量前置与朴素尾插谁更便宜，取决于 Schema 密度。图 4 不能显示的是全量前置（即全量注入）在检索质量上的优势。[E-16]

把这条边界写成和 §2.2 同一个形状，只需要问一句：缓存上挣到的余量，够不够付发现延迟与漏召回？下面的余量是 200K 基线的账；换到 1M 窗口，同样 20.8K 的常驻前缀占比更小、触发 compaction 的时点更晚，数值会变，但“余量 = 全量前置 −（冻结 + 消息追加）”这个形状不变；尾插那条线是负的，不进入余量。仿真刻意没有计入 RTT 与漏召回（§3 已声明），所以接着把余量花掉。

| 支出项 | 算式 | 读数 |
| --- | --- | --- |
| 余量（全量前置 −（冻结 + 消息追加），50 轮累计，`k=20`） | 320,250 − 216,770 | 103,480 ≈ 103K Token |
| 发现（20 次发现） | 20 × `c_RTT`（一次发现往返的 Token 成本） | `c_RTT` ≤ 5,174 ≈ 5.2K Token/次 |
| 漏召回返工（`C_返工=10K`，50 轮） | `p_漏 × 10K × 50` | `p_漏` ≤ 20.7%，即命中率 ≥ 79.3% |

> **表 6**：基线参数（50 轮会话、`k=20`、每次发现挂 1 个工具）下的余量分解；320,250 是“全量前置”一臂的 50 轮累计成本（Token 等价，即仿真输出的 `total_cost`，按读价 0.1×、写价 1.25× 折算），216,770 是“冻结 `tools[]` + 消息追加”一臂的同一读数，两者之差就是余量；20 次发现即 `k=20` 对应的累计发现次数；`C_返工` 的单位是 Token/次（示例取 10K），`p_漏` 是每轮漏召回概率；三项里只有一笔余量、另两项是支出，各自单独算门槛、合用同一笔余量，所以单项门槛都是宽松上界；读数列第一行是减法，后两行是除法（103,480 ÷ 20 = 5,174；103,480 ÷ (10K × 50) = 20.7%）；精确读数取自 `experiments/results.json`（同目录 `results.csv` 为同一运行的表格导出），正文其余处按约 103K 记；证据编号 E-16。

把 §2.1 的读数逐个代进同一套账（那是检索键的命中率，不是任务成功率；换场景的假设值，不可搬运）：命中率 7.5%、10.0%、15.8% 分别对应漏召回 462.5K、450K、421K，都在 103K 余量的 4 倍以上——这些工作负载下，检索还没开始省就先亏了。把元数据修好后的 74.2% 代进同一套账：漏召回 25.8%、50 轮约 129K，亏损从 4 倍收窄到 1.25 倍——这就是 §2.1 那笔元数据投资在缓存侧能兑现的部分。反解不等式得到翻转点：命中率要在 79.3% 以上（`p_漏` < 20.7%），冻结策略在缓存这一项上才开始为正。

这些读数只对这套参数成立，换 Schema 密度或轮数要重算；但形状可以搬——**单看缓存这一项，判据就是一条不等式：**

`n_发现 × c_RTT + p_漏 × C_返工 × 轮数 < 余量`

这里 `n_发现` 是发现事件数，批量取回时小于 §3 的 `k`（`k` 是累计挂载的工具数），两者不能互换；`c_RTT` 按每次发现计，与 §5.1 按每个请求计的 `C_RTT` 不是同一口径。选择准确率那笔账不在这个不等式里，因为它在两臂上不是同一个量：全量前置时候选集是 104 个工具，检索时是核心工具加每次发现带回的 top-k，`P(选对 | 命中)` 在两臂上并不相等。把它当常数加进去，会系统性偏袒某一臂；省略它对检索侧反而是保守的——候选集越大，选错的绝对机会越多，把差异记成零只会低估检索的收益。[E-16]

### §5.4 压 Schema：省的是前缀，赔的是检索键

还有一条路值得单独算一笔账：把 Schema 本身压小——删示例、砍描述、把嵌套对象拍平。它同时压低全量前缀与每次尾插追加的 Schema 体积，两边都便宜，看起来是稳赢。

代价在别处。一是参数约束变弱，模型更容易填错字段，失败与重试回到调用账单上；二是 `description` 正是 `L0` 检索键读的字段：§2.1 里只改元数据（描述、server instructions、排序与同义词），Codex 的命中率就从 15.8% 跳到 74.2%，砍描述等于把检索键本来能读的字段自己删掉。

第三笔代价最隐蔽：它悄悄挪动了余量那一边。同一个仿真里，Schema 从 200 Token 加重到 1.2K，全量前置与冻结线的差从 103K 拉到 621K；反方向按同一模型外推，Schema 压得越小，这个差越小，披露的余量跟着缩水——先压 Schema 再算这笔账，结论可能反过来。[E-16][E-20]

那渐进式披露还剩什么？剩的是全量注入买不到的三件事：

- **延迟工具远多于实际使用**：96 个可延迟工具里只用 6 个，全量注入仍要为 90 个从不使用的 Schema 付写价和每轮读价。
- **工具描述高度同质**：全量注入把区分成本转嫁给模型；检索层至少可以做一次显式排序。
- **工具集按任务动态变化**：MCP Server 按项目挂载时，冻结的 `tools[]` 会把“当前任务不需要的工具”也锁进前缀。

全量注入不是错，它只是把成本从 Token 账单转移到了注意力与灵活性上。

### §5.5 选型三问与故障反查

![图 5](/images/fig-5-tradeoff-quadrant.svg)

> **图 5**：能力总量 × 单轮延迟敏感度决定路径：右上先被硬边界推向入口硬路由，左上仍是全量前置；判定顺序见表 7。

先按顺序问三个问题：

| 顺序 | 问题 | 如果是 | 如果否 |
| --- | --- | --- | --- |
| 1 | 核心工具是否少到可以全量常驻（约 ≤8 个、≤2K Token，只算工具 Schema）？ | 全量前置，不做延迟发现。 | 进入第 2 问。 |
| 2 | 单轮是否等不起一次发现往返（语音、补全、强 SLA）？ | 入口硬路由先裁子集，仍不做模型自搜。 | 进入第 3 问。 |
| 3 | 工具集是否在会话中频繁变化，或延迟工具远多于实际使用？ | 优先走 API 侧：`tool_addition`（无需客户端 Schema 派发器）或 `defer_loading`；客户端侧则冻结 `tools[]`、把发现结果追加到 `messages[]`（需一个常驻派发器）。不要尾插。 | 全量注入 + compaction 是可接受的基线；只有在 `L0` 命中率有数据支撑时才引入检索。 |

> **表 7**：三个问题把选型收敛到具体路径，顺序不能换，因为前两问是否定性的硬边界，第三问才是成本权衡；8 个核心工具与 150~250 Token/工具都是工程假设，不是官方阈值。

| 故障症状 | 根因 | 止血动作 | 正文位置 |
| --- | --- | --- | --- |
| 工具选错、参数幻觉增多 | `L0` 冗余描述或原始载荷挤占注意力 | 启用 `SKILL.md` / `tool_search` 延迟暴露，`L2` 隔离大载荷 | §1–§2 |
| 技能或 MCP 多了以后 `L0` 自己膨胀 | 只做了分层，没有限制 `L0` 元数据增长 | `skill_metadata_budget` 分配器或 `selectCatalog` 的命名空间轮询分配；`omit_descriptions` 是宿主开关 | §4.1、§4.2 |
| 长程末段突然全量重算、成本飙升 | 尾插 `tools[]` 触发后缀重算，且只增不减 | 冻结 `tools[]`，改用消息追加、`tool_addition` 或 API 侧延迟加载 | §3、§4.3 |
| `L2` 隔离失效，大输出回流主窗 | 临时文件被重读、Subagent 丢错误码、CodeMode 盲猜字段 | 沙箱内过滤、强制回传错误码与文件路径、前置 `describeTool` | §2.3、§4.4 |
| 强 SLA 链路延迟超标；安全红线被留在前缀之外 | 多跳 RTT；安全红线没有常驻前缀，只能靠模型主动去读 | 禁用延迟发现；全量前置或入口硬路由；安全红线必须常驻不可变前缀 | §5 |

> **表 8**：渐进式披露的常见故障、根因与止血动作反查。

## 总结与重点回溯

回到开头的问题：渐进式披露不是“少放”，而是“放在哪”。六种机制——Agent Skills、老 MCP、Tool Search、CodeMode、Subagent、仓库探索——落到请求上都是围绕这三层位置的不同取舍：老 MCP 没有独立 `L0`，整张 `tools/list` 直接进 `L1`；Subagent 不向主窗口注入 `L1`；仓库探索的 `L2` 只是被动磁盘。真正的工程判断只有两个：检索命中率要求 `L0` 的检索键有足够区分度，但 `L0` 自己也是预算，必须有上限、配额，或者明确决定不设上限并接受线性增长；缓存命中率要求发现后的能力挂到不破坏前缀的位置，挂载权在哪里，账单就在哪里。

仿真把第二个判断量化了：尾插 `tools[]` 的代价按“重写次数 × 当时后缀长度”增长，交叉点在 200 Token/Schema 时是 `k≈3.8`，1.2K 时在 `k≤20` 内不再交叉；冻结 `tools[]` 并把结果追加到 `messages[]` 账单最低，代价是客户端要维护常驻派发器——这份成本不在账单里，API 侧的 `tool_addition` 与 `defer_loading` 把它省掉，执行 handler 仍在客户端。所以没有“渐进式披露一定更好”这回事：能力越多、会话越长，检索省下的读价才越可能盖过发现与挂载的固定成本；工具集频繁变化、延迟工具远多于实际使用、`L0` 命中率有数据支撑时，它才值得引入，否则全量注入 + compaction 仍是可接受基线。选型的本质，是在两个命中率之间找一个你愿意接受的交换比。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 渐进式披露是三层位置的延迟绑定：`L0` 路由索引、`L1` 合同加载、`L2` 隔离执行 | 老 MCP 没有独立 `L0`，整张 `tools/list` 直接进 `L1`；Subagent 的 `L1` 不注入主窗口，治理重点变成摘要保真 | §2、§4.4、§4.5 | 图 2 / 表 2 / 表 5 / E-01、E-03、E-14、E-15 |
| 检索命中率与 `L0` 预算直接对撞 | `L0` 必须有上限、配额，或明确接受线性增长；描述被截断后，首跳路由退化为名称盲猜；三种检索键读不同字段，命中率不可互推 | §1、§2.1、§4.1、§4.2 | 图 1 / 表 1 / §2.1 测量口径 / E-01、E-02、E-04、E-07、E-09、E-10、E-19、E-20、E-21 |
| 缓存命中率由前缀字节稳定性决定（TTL 内）：改前段重算整个后缀，追加消息只写新消息 | 尾插 `tools[]` 的代价按“重写次数 × 后缀长度”累计；前缀里的 `L0` 增删改同样破坏复用，落在 `messages[]` 的增量只写新消息；客户端“冻结 `tools[]` + 消息追加”需要常驻派发器，其成本不在仿真账单里；`tool_addition` / `defer_loading` 与这条客户端路径的账单同形（近似），且无需客户端 Schema 派发器。交叉点随 Schema 密度右移 | §3、§4.3 | 图 3 / 图 4 / 表 3 / 表 4 / E-03、E-11、E-16、E-17、E-22 |
| 选型按硬边界优先：先看核心工具能否全量常驻，再看单轮 SLA，最后才是成本权衡 | 稳定短尾用全量注入 + compaction；频繁变化、长尾才引入检索，且需要 `L0` 命中率数据；缓存侧还要 `n_发现 × c_RTT + p_漏 × C_返工 × 轮数 < 余量`，而压 Schema 会同时缩小余量与检索键字段 | §5 | 图 5 / 表 7 |
| 安全与合规红线必须常驻不可变前缀 | 红线的前提是“模型不需要找也一定看得见”，与渐进式披露的前提相反 | §5 | 表 8 / 图 5 |

> **表 9**：核心判据、成立前提与正文、图表、证据编号的索引。

> 证据编号 E-01…E-22 对应 `evidence-manifest.md` 的条目；出处 commit 与检索日期见该文件。

## 参考资料

- **[E-01]** `badlogic/pi-mono` @ `1f6f319bb28992a40b99c147fffb23b65a23129d`，`packages/coding-agent/src/core/skills.ts:L358-L388`——`formatSkillsForPrompt` 仅把未禁用自动调用的 Skill 的 `name`、`description` 与 `filePath` 格式化进 `<available_skills>`，指令主体留在磁盘按需读取。
- **[E-02]** `openai/codex` @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/ext/skills/src/catalog_prompt.rs:L7-L23,L76-L98,L100-L112` 与 `codex-rs/ext/skills/src/config.rs:L3-L13`——`omit_descriptions` 来自宿主配置，开启时整份目录去掉描述、保留名称与定位符。
- **[E-03]** `badlogic/pi-mono` @ `1f6f319bb28992a40b99c147fffb23b65a23129d`，`packages/coding-agent/src/extensions/tool-search/tool.ts:L300-L320`——`TOOL_SEARCH_DESCRIPTION` 不列举待检索工具或命名空间；BM25 命中工具名追加到激活列表尾部。
- **[E-04]** `openai/codex` @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/core/src/tools/handlers/tool_search_spec.rs:L8,L34-L91,L97-L105` 与 `codex-rs/core/src/tools/handlers/tool_search.rs:L219-L277` 与 `codex-rs/core/src/tools/context.rs:L267-L305,L413-L420`——源描述内联策略、512 KiB 预算与按源名预留、`execution: "client"` 与 `ToolSearchOutput` 回写。
- **[E-05]** `badlogic/pi-mono` @ `1f6f319bb28992a40b99c147fffb23b65a23129d`，`packages/coding-agent/src/extensions/codemode/tool.ts:L7-L11,L63,L141-L144,L200-L274,L315` 与 `packages/coding-agent/src/extensions/mcp/tools.ts:L4-L11,L46-L48,L222-L234` 与 `packages/mcp/src/output-limit.ts:L9`——20 KiB 文本截断、`structuredContent` 进沙箱与 `selectCatalog` 按组预算选目录。
- **[E-06]** `https://www.anthropic.com/research/effective-context-engineering-for-ai-agents`（Retrieved: 2026-11-17）——注意力预算、Transformer 的 $n^2$ 两两注意力与 Just-in-time 按需取回原则。
- **[E-07]** `https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills` 与 `https://agentskills.io/specification` 与 `https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview`（Retrieved: 2026-11-18）——Agent Skills 三层渐进式披露与 `description` 规范。
- **[E-08]** `https://www.anthropic.com/research/code-execution-with-mcp`（Retrieved: 2026-11-17）——把 MCP Server 视为代码 API，在沙箱内削减进出上下文的中间 Token。
- **[E-09]** `openai/codex` @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/ext/skills/src/render.rs:L23-L31,L76-L89,L140-L156,L169-L195,L380-L421` 与 `codex-rs/ext/skills/src/extension.rs:L129-L135,L245-L247,L424-L426`——`skill_metadata_budget`、`allocate_skill_lines` 与省略/截断警告。
- **[E-10]** `https://www.anthropic.com/news/advanced-tool-use` 与 `https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool` 与 `https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching`（Retrieved: 2026-11-18 / 2026-11-28 / 2026-11-29）——`defer_loading`、Tool Search 的完整定义传输与初始加载口径、内置 regex/BM25 检索边界，以及 `tool_reference` 的落点。
- **[E-11]** `https://docs.claude.com/en/docs/build-with-claude/prompt-caching`（302 → `https://platform.claude.com/docs/en/build-with-claude/prompt-caching`）与 `https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages`（Retrieved: 2026-11-18 / 2026-11-23 / 2026-11-29）——缓存前缀 `tools → system → messages` 与 `inline-tools-2026-09-15` / `mid-conversation-tool-changes-2026-07-01` 的中途工具定义契约。
- **[E-12]** `https://research.trychroma.com/context-rot`（Retrieved: 2026-11-18）——18 个模型的受控实验：输入越长，性能退化越不均匀。
- **[E-13]** `https://arxiv.org/abs/2307.03172`（Liu et al., 2023; Retrieved: 2026-11-18）——相关信息位于开头或结尾时表现最好，位于长上下文中部时显著下降。
- **[E-14]** `https://www.anthropic.com/engineering/multi-agent-research-system`（Retrieved: 2026-11-18）——子 Agent 在各自上下文窗口并行探索，多 Agent 系统约消耗聊天场景 15 倍的 Token。
- **[E-15]** `https://modelcontextprotocol.io/specification/2025-06-18/server/tools` 与 `https://modelcontextprotocol.io/specification/2025-06-18/server/resources`（Retrieved: 2026-11-18）——MCP `tools/list`、`tools/call` 与 `resources` 原语，以及列表变更通知。
- **[E-16]** `blog-template/articles/agent-progressive-disclosure/experiments/cache_bill_sim.py` 与 `results.json` / `results-batch5.json` / `results-ttl1h.json` / `results-density.json` / `results-uniform.json` / `results-late.json`（2026-11-23 / 2026-11-28 / 2026-11-29）——50 轮三策略确定性缓存账单模型及其密度、TTL 与晚发现敏感性读数。
- **[E-17]** `https://docs.claude.com/en/docs/build-with-claude/prompt-caching`（Retrieved: 2026-11-22）——缓存读价约 0.1×、5 分钟写价约 1.25×、1 小时写价约 2×。
- **[E-18]** `https://arxiv.org/abs/1706.03762`（Vaswani et al., 2017; Retrieved: 2026-11-22）——因果自注意力掩码与前缀变更影响后缀表示。
- **[E-19]** `https://modelcontextprotocol.io/specification/2026-07-28/changelog.md` 与 `https://modelcontextprotocol.io/extensions/skills/overview.md`（Retrieved: 2026-11-29）——2026-07-28 无状态协议修订与 Skills 扩展（SEP-2640 Final）。
- **[E-20]** `https://www.babush.me/how-agents-search-mcp-tools.html`（Paolo Montesel, 2026-10-30; Retrieved: 2026-11-29）——180 条查询的公开检索审计。
- **[E-21]** `https://www.warp.dev/blog/mcp-search-subagent`（Warp, 2026-01-02; Retrieved: 2026-11-29）——把 MCP 搜索放进独立上下文子代理的工程方案与厂商自报数据。
- **[E-22]** `badlogic/pi-mono` @ `1f6f319bb28992a40b99c147fffb23b65a23129d`，`packages/ai/src/utils/transcript.ts:L57-L66,L204-L263` 与 `packages/ai/src/api/openai-responses-shared.ts:L159-L176,L227-L305,L450-L470`——`TranscriptToolSupport` 三态与工具追加在请求中的位置。
