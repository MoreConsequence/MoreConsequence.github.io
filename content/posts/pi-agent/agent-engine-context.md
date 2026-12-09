---
title: "上下文预算的装配权，为什么必须交给文件与钩子"
description: "拆 Pi 的上下文工程：system prompt 模板的克制与漂移（08-20 首测主体约 322 tokens，08-23 复测已涨到约 1.2k）、AGENTS.md 从全局到父目录逐层继承、compaction 的 16384/20000 token 闸门、skills 的渐进披露——为什么「谁进上下文」必须由确定性规则决定。"
publishedAt: "2026-08-20"
updatedAt: '2026-12-07'
tags: ["Agent", "上下文工程", "开源"]
draft: false
featured: false
series: "Agent 的方方面面"
---

**TL;DR：** Pi 每轮少喂约 3 倍上下文的秘密不在压缩算法，而在装配纪律：工具只留单行摘要，AGENTS.md 按「全局 → 祖先 → 当前目录」确定性继承，会话超限时按 `16384 reserve / 20000 keep` 两个数字闸门压缩，skills 只常驻清单、正文按需读取。但 2026-08-23 复测显示系统提示词主体已从约 322 tokens 涨到 1197 tokens——「小于 1000 token」的承诺已被上游演进打破，纪律需要持续复测。

## 前言

上下文窗口是 Agent 最昂贵、也最容易被浪费的资源。同一模型、同一思考档位，Pi 每轮平均少喂约 3 倍上下文，单任务成本差出 2 倍以上——差距不是某个压缩算法的胜利，而是装配权的归属问题。

把「哪些内容有资格进入这一轮上下文」交给模型临场判断，结果必然不可复现；交给文件系统、配置和确定性规则，预算才可测量、可审计、可回滚。本文沿 system prompt、AGENTS.md、compaction 与 skills 四条链路，定位 Pi 把装配权收归确定性的具体落点。

> **核心命题卡**
> - **核心问题**：在有限上下文窗口内，谁决定哪些内容进入本轮提示词、以什么顺序进入、何时压缩、压缩掉多少？
> - **核心判断**：Pi 把装配权交给确定性规则——工具只留单行摘要，项目指令按全局→祖先→当前目录继承，压缩由 reserve/keep 两个数字闸门触发，skills 只常驻清单、正文按需读取。代价是规则本身会随上游演进漂移，必须持续复测。
> - **适用边界**：适用于单机或受控环境中的 CLI/编码 Agent；强依赖动态检索、多租户隔离或非文件型知识库的场景，不能只靠这套文件装配规则。
> - **跳读索引**：基线差异与装配规则 → §1；system prompt 纪律 → §2；AGENTS.md 继承 → §3；compaction 闸门 → §4；skills 渐进披露 → §5；不变量收束 → §6。

---

## §1 每轮少 3 倍上下文，靠的是装配规则而不是压缩魔法

![Pi Agent 上下文动态装配与预算控制：AGENTS.md、文件注入与生命周期钩子](../../../public/images/pi-agent-context-assembly-hooks-budget.svg)

> **图 1**：上下文装配的四条入口——system prompt、AGENTS.md 继承链、compaction 闸门与 skills 清单——全部由确定性文件与规则驱动，模型只消费结果。

01 篇引用的 Databricks 官方基准（2026-07-08）给出一个值得反复校验的数字：同一模型、同一思考档位，Pi 每轮平均约 3x 少上下文，单任务成本差 2 倍以上。

这个差异直接来自上下文组装策略，但组装策略不是某个聪明的压缩函数，而是一套装配规则：什么进、按什么顺序进、什么时候扔、扔多少。

Pi 的装配规则写死在少量确定性的源码和文档里。本文拆四块：系统提示词模板、项目上下文文件、会话压缩、skills 渐进披露。

## §2 系统提示词的克制，是一条会被上游漂移打破的纪律

`packages/coding-agent/src/core/system-prompt.ts`（162 行）是默认系统提示词的唯一来源。第二次用 tiktoken `cl100k_base` 逐文件计数，第一次只留下 1288 字符与约 322 tokens 的粗估——口径差异必须先说清楚。

| 时点 | commit | 整文件 | 去注释主体 | 计数口径 |
| --- | --- | --- | --- | --- |
| 2026-08-20 | 5cd93f6 | 1288 字符 ≈ 322 tokens | — | 字符数按 token 粗估 |
| 2026-08-23 | b23741269 | 5877 字符 / 1415 tokens | 4823 字符 / **1197 tokens** | `cl100k_base` 逐文件计数 |

> **表 1**：三天内模板 token 涨约四倍，说明「小于 1000 token」不是一次性认证，而是需要持续复测的预算承诺。

结论要诚实：模板在三天内涨了约四倍 token，已经越过千线。装配纪律是否还成立，要看涨的部分是什么。

这也正是把承诺数字写进文章的理由：没有基线，你无法察觉上游悄悄打破了它。下面两条纪律仍然值得抄，但它们是当前版本的观察，不是永久认证。

**纪律一：工具清单是一行摘要，不是完整定义。** 模板里每个工具只占一行（`- read: 读取文件内容`），完整参数 schema 由工具定义在 API 层携带，不进提示词。

```ts
// system-prompt.ts（节选）
// 不变量：默认只暴露四个内建工具，工具能力由 API 层 schema 承担
const tools = selectedTools || ["read", "bash", "edit", "write"];
// 不变量：每个工具在提示词里只留一行摘要，完整参数不进上下文
const toolsList = visibleTools.map((name) => `- ${name}: ${toolSnippets![name]}`).join("\n");
// 不变量：模板主体保持短句，细节交给按需读取的 docs/*.md
let prompt = `You are an expert coding assistant operating inside pi, a coding agent harness...`;
```

模型知道有什么工具、大概能做什么；需要精确用法时，再通过 docs 路径去读。模板会提示模型必要时翻 `docs/*.md`，而不是把文档整段灌进上下文。

**纪律二：project context 有显式的 XML 标签包裹。** 项目指令（AGENTS.md 内容）以 `<project_instructions path="...">` 包裹插入，skills 段单独成节。位置、边界、来源路径全部显式。

这样模型才能区分「这行是我该听的全局指令」和「这是某个目录里的局部规则」。可追溯性是上下文工程的地基：同一段文字来自哪里、作用范围多大，必须在提示词结构里看得见。

（02 篇提到的 `transformContext` 钩子是动态上下文的扩展点：扩展可以在每次调模型前改写整个消息历史，07 篇展开。）

## §3 AGENTS.md 的继承链，是一个必须显式建模的状态机

项目指令的装载有专属实现 `packages/coding-agent/src/core/resource-loader.ts`。`loadProjectContextFiles`（行 118 起）按三个层次叠加，顺序不能交换。

| 层级 | 扫描范围 | 同级取用规则 | 顺序颠倒的后果 |
| --- | --- | --- | --- |
| 全局层 | `~/.pi/agent/` | 先装入 agentDir 下的上下文文件 | 全局默认缺失 |
| 祖先层 | 当前目录逐级向上到根 | 每级取第一个命中的文件 | 父目录规则覆盖子目录 |
| 当前目录层 | cwd | 最后叠加，优先于祖先 | 局部规则无法覆盖全局 |

> **表 2**：三层继承链的顺序本身是语义——全局在前、祖先居中、当前目录最后叠加，局部规则才能安全覆盖全局默认。

每级目录内的候选文件名有先后次序（candidates 数组）：

```ts
// resource-loader.ts（节选）
// 不变量：同一目录只取第一个命中项，override 优先于普通 AGENTS.md
const candidates = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
```

即 `AGENTS.override.md` 可以顶替同目录的 `AGENTS.md`。这是 0.84.0 新增的 per-directory override，官方发布说明原文是 replace AGENTS.md or CLAUDE.md in the same directory while preserving context from other directories。

Pi 同时兼容 CLAUDE.md，跨 harness 迁移时项目不用改名。这条兼容看似细小，实际决定了指令资产能否在工具之间搬运。

这段代码还处理了一个少见的坑：`findShadowedContextFile` 专门识别 git worktree 场景。主仓库与 linked worktree 指向同一个逻辑仓库，两个都加载会重复注入，所以被遮蔽的那个会被跳过。

上下文装配的边界已经细到「同仓库跨 worktree 不重复」。这提醒我们：指令文件的继承链是状态，必须显式建模，不能靠遍历目录碰运气。

## §4 compaction 的两个数字闸门，把摘要变成可计算的预算合同

![Agent 上下文窗口预算与动态压缩流水线：滑动窗口、摘要提取与持久记忆切片](../../../public/images/agent-context-window-compaction-token-budget.svg)

> **图 2**：上下文逼近上限时，触发、切点、摘要三段流水线共用同一套 token 预算——`reserveTokens` 决定何时开始，`keepRecentTokens` 决定保留多近的历史。

会话总有超窗的一天。`packages/coding-agent/docs/compaction.md`（418 行）把自动压缩定义成三个步骤，全部是确定性计算加一次模型调用。

| 步骤 | 判据 / 参数 | 默认值 | 可配置位置 | 产出 |
| --- | --- | --- | --- | --- |
| 触发 | `contextTokens > contextWindow - reserveTokens` | `16384` | `settings.json` | 判定进入压缩 |
| 切点 | 从最新消息回溯累计 token 到 `keepRecentTokens` | `20000` | `settings.json` | `firstKeptEntryId` |
| 摘要 | 切点前消息交给 LLM，上一次摘要作为迭代上下文 | — | `/compact [instructions]` | 摘要 + 保留消息 |

> **表 3**：压缩不是「超限就丢历史」，而是用两个显式数字把「留给模型回答」与「留给最近工作」拆开记账。

**触发**的条件是 `contextTokens > contextWindow - reserveTokens`，默认 `reserveTokens = 16384`，给模型回复留余量。contextWindow 由模型元数据决定，所以不同模型在同一会话里的压缩时机不同。

**切点**从最新消息往回走，累计 token 直到 `keepRecentTokens`（默认 20000）被填满，得到 `firstKeptEntryId`，之前的全部进摘要区。两个数字都可以在 `~/.pi/agent/settings.json` 或项目 `.pi/settings.json` 覆盖。

**摘要**把切点前的消息交给 LLM 生成结构化摘要，并把上一次的摘要作为迭代上下文传入——压缩的压缩，历史信息逐层递减，而不是一次性丢失。随后上下文重建为「摘要 + 从 firstKeptEntryId 起的完整消息」。

手动触发用 `/compact [instructions]`，用户可以指定摘要聚焦点，例如把调试过程的重复尝试合并成结论。

两个数字就是这套系统的预算合同：调大 `keepRecentTokens` 换更长的连续上下文，调大 `reserveTokens` 换更稳的回复余量。改变它们就是改变行为曲线。

（compaction 还有一个兄弟机制 branch summarization：切树分支时保留原分支的语义摘要，04 篇讲会话树时展开。）

## §5 skills 的渐进披露，把常驻成本压到一行清单

技能是按需加载的能力包：一个目录加 `SKILL.md`（`packages/coding-agent/docs/skills.md`，232 行）。关键设计是惰性——技能定义（名称加一句话描述）进提示词，正文只在模型判断任务需要时才被 `read` 工具读取。

| 内容 | 何时进入上下文 | 载体 | 成本形态 |
| --- | --- | --- | --- |
| 技能清单 | 每轮常驻 | `formatSkillsForPrompt` | 一行一个技能 |
| `SKILL.md` 正文 | 模型判断需要时 | `read` 工具 | 按需读取一次 |
| 技能资源文件 | 正文引用后再读 | `read` 工具 | 更深一层按需 |

> **表 4**：渐进披露把「能力可见」与「能力正文常驻」拆开——清单负责被发现，正文负责被读取。

官方文档把这套设计称为 progressive disclosure without busting the prompt cache：清单常驻且小，正文按需且大。缓存友好的前提是清单稳定，正文不挤占每轮前缀。

Pi 兼容 Agent Skills 标准（agentskills.io/specification），也能直接复用 Claude Code / Codex 的技能目录，把 `~/.claude/skills` 配进 settings 即可。技能和 AGENTS.md 一样，是跨 harness 的可移植资产。

## §6 预算、顺序、边界，三者共同构成上下文装配的不变量

回看四个机制，它们分别回答三个问题：预算多少（16384/20000 两个闸门）、以什么顺序（模板 → 全局 → 祖先 → 当前目录 → skills 清单）、边界在哪（XML 标签、worktree 去重、技能正文与清单分离）。

这三个问题的答案全部落在确定性的源码与配置上，没有一处依赖模型自己判断「我需要什么」。这就是每轮少喂上下文的机制层解释。

下一步可验证：在 clone 里把 `system-prompt.ts` 的模板改成 5000 字符，跑 `pi -p` 对比首轮 input token（`--mode json` 的 usage 字段会显示）；再把 `reserveTokens` 从 16384 调到 4096，观察触发压缩的时机差。预算看得见、摸得着，上下文工程就从玄学变成可调参的系统。

## 总结与重点回溯

上下文工程的本质不是「把信息压得更短」，而是「把装配权从模型直觉收回到确定性的文件与规则」。Pi 的四个机制共同守住一条底线：每一轮进入上下文的内容，都能回答它从哪里来、为什么在这个位置、超限时按什么顺序被丢弃。

代价同样明确：规则会漂移。系统提示词在三天内从约 322 tokens 涨到 1197 tokens，说明任何「小于 1000 token」的承诺都需要持续复测；继承链与 worktree 去重则要求把目录关系当成状态来建模。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 工具定义只放单行摘要 | 完整 schema 由 API 层携带；工具语义无法一句话说清时失效 | §2 | 表 1、`system-prompt.ts` |
| AGENTS.md 按全局→祖先→当前目录继承 | 依赖文件系统层级；跨 worktree 需去重 | §3 | 表 2、`resource-loader.ts` |
| override 优先于同目录 AGENTS.md | 仅同目录生效，不跨目录覆盖 | §3 | `resource-loader.ts` L71 |
| compaction 由 reserve/keep 双闸门触发 | 依赖模型 contextWindow 元数据；参数改错会过早或过晚压缩 | §4 | 图 2、表 3、`compaction.md` |
| skills 清单常驻、正文按需 | 依赖模型主动 read；清单本身仍占每轮前缀 | §5 | 表 4、`skills.md` |
| worktree 同仓库不重复注入 | 仅在 linked worktree 场景触发 | §3 | `findShadowedContextFile` |
| 每轮少 3x 上下文 | 厂商基准，口径未独立复核；模板漂移会影响结论 | §1、§2 | Databricks 2026-07-08、表 1 |

## 参考资料

- `packages/coding-agent/src/core/system-prompt.ts`（162 行；token 实测见 §2 对照表，evidence 存档 `evidence/agent-engine-series/2026-08-23-local/`）
- `packages/coding-agent/src/core/resource-loader.ts`（AGENTS.md 继承链与 worktree 去重）
- `packages/coding-agent/docs/compaction.md`（16384/20000 数字）与 `docs/skills.md`
- pi.dev 官网 Context engineering 一节与 0.84.0 发布说明（AGENTS.override.md）
- Databricks 官方基准（2026-07-08）：Pi 每轮约 3x 少上下文
