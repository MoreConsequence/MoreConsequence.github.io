---
title: "94k stars 的 Agent 只有 4 个工具，Pi 的五层架构与「刻意不做」"
description: "以 Pi（earendil-works/pi）为例拆解 Agent harness：五层职责分界（telemetry/ai/agent-core/coding-agent/tui）、为什么 4 个工具 + 千 token 提示词能赢过全能 harness，以及六项刻意不做的取舍。"
publishedAt: "2026-08-20"
updatedAt: '2026-12-07'
tags: ["Agent", "工程", "开源"]
draft: false
featured: false
series: "Agent 的方方面面"
---

# 94k stars 的 Agent 只有 4 个工具，Pi 的五层架构与「刻意不做」

**TL;DR：** Agent 做完一件事的差异，主要来自 harness 而非模型。Databricks 用同一模型、同一思考档位跑两个 harness，每任务成本差出两倍以上，Pi 每轮喂给模型的上下文约为 Claude Code 的三分之一。这个「少」是架构的结果：Pi 把 Agent 拆成五个职责清晰的包（telemetry / ai / agent-core / coding-agent / tui），并用一份「刻意不做」清单把核心维持在一个工程师一周能读完的体积。本文逐层回答：每层解决什么问题、边界画在哪、删掉的功能由什么替代。

## 前言

大多数 Agent 项目的差别，被归结为「模型选得好不好」。但真正决定一次任务花多少钱、能不能收敛的，是模型外面那层 harness：它决定每轮往上下文里塞什么、允许模型调用哪些工具、失败后如何重试。把 harness 做成无所不包的单体，功能上线最快，代价是没人能说清一次请求带了多少无关上下文。

Pi 走的是相反的路：核心只留四个工具和一段千级 token 的提示词，其余能力全部后装。这套选择不是审美偏好，而是可以用成本实验检验的工程判断。本文先看实验，再拆五层边界，最后算「刻意不做」的账。

> **核心命题卡**
> - **核心问题**：一个编码 Agent 的 harness 应该如何分层，才能在保持能力可扩展的同时，让每轮上下文成本可控、核心体积可读？
> - **核心判断**：性能差异主要来自上下文装配而非模型；分层（模型层隔离供应商、核心层只留 loop/工具/状态、入口层负责装配）是「刻意不做」能够成立的前提，而不是极简主义的结果。
> - **适用边界**：面向单机、单进程、以终端为入口的编码 Agent；需要强多租户隔离、内建审批或分布式调度的产品，需在核心外另行补齐。
> - **跳读索引**：成本实验 → §1；五层地图 → §2；模型层边界 → §3；核心 loop → §4；入口与遥测 → §5、§6；刻意不做清单 → §7；总结反查 → §末。

---

## §1 同一模型跑两个 harness，成本差出两倍，差异在上下文装配

2026 年 7 月 8 日，Databricks 发布了对自家百万行代码库的编码 Agent 基准[^databricks]。它没有用 SWE-Bench 这类公开题集，而是把工程师真实合入的 PR 改写成任务、逐条人工评审、全部执行测试。结论里最值得记住的一条是：模型的 token 单价预测不了任务成本。

同一模型、同一思考档位，分别跑在 Claude Code 和 Pi 两个 harness 上，成本差异超过两倍，通过率基本持平——差距来自每个 turn 喂给模型多少上下文，Pi 平均每轮约为前者的三分之一。

据该基准，GLM 5.2 跑在 Pi 上约 1.25 美元/任务，Opus 4.8 high 跑在 Claude Code 上约 2 美元/任务，两者通过率都在 87.5% 附近；全场最高约 90%，由 Opus 4.8 xhigh 跑在 Pi 上取得。

这不是厂商广告。Databricks 的目的是论证「harness 与模型可以解耦」，并为此做了 Omnigent 元 harness；Pi 只是被测对象之一。但对本文要回答的问题，它是干净的入口：一个只提供四个工具、提示词以千级 token 计的极简 harness，在同一模型上跑赢了功能最全的竞品。原因要从分层里找。

---

## §2 五层地图：每个包只回答一个问题

Pi 是 earendil-works 的开源项目（MIT），本文数据基于 v0.84.2（2026-08-14）。仓库是 monorepo，正式发布五个包，职责分界干净到可以一句话说清每个包的输入输出。

![Pi Agent 五层精简架构：核心仅 4 个工具的「刻意不做」哲学](../../../public/images/pi-agent-five-layers-architecture-four-tools.svg)

> **图 1**：五层不按代码量切分，而按「谁认识谁」切分：界面层认识核心层，核心层只认识模型层接口，遥测横切所有层，图中没有任何「具体模型」实体。

```mermaid
%% 不变量：依赖方向单向向下，核心层不反向认识界面层
flowchart TB
    subgraph 界面层
        TUI["pi-tui<br/>终端 UI：差分渲染"]
        CLI["pi-coding-agent<br/>CLI：交互/print/RPC/SDK 四模式"]
    end
    subgraph 核心层
        CORE["pi-agent-core<br/>Agent runtime：loop + 工具调用 + 状态管理"]
    end
    subgraph 模型层
        AI["pi-ai<br/>统一多供应商 LLM API（OpenAI/Anthropic/Google…）"]
    end
    subgraph 横切层
        TEL["pi-telemetry<br/>供应商中立遥测契约"]
    end
    CLI --> TUI
    CLI --> CORE
    CORE --> AI
    CLI -. 遥测 .-> TEL
    CORE -. 遥测 .-> TEL
    AI -. 遥测 .-> TEL
```

> **图 2**：实线是调用方向，虚线是横切依赖；模型在图中不是实体，只是 pi-ai 之上可替换的供货源，这正是 harness 与框架的分水岭。

五个包各自回答一个问题。规模为 2026-08-23 复测（@commit b23741269），括号内为 08-20 首测（@5cd93f6），统计口径是 TypeScript LOC、不含测试：

| 层 | 包 | 回答的问题 | 规模（实测 TS LOC，不含测试） |
| --- | --- | --- | --- |
| 界面 | `pi-tui` | 终端怎么把状态画出来 | 19,841（16,772） |
| 入口 | `pi-coding-agent` | 用户/脚本/进程怎么进到这个系统 | 87,470（59,900） |
| 核心 | `pi-agent-core` | Agent 怎么循环、怎么调工具、状态放哪 | 15,280（12,635） |
| 模型 | `pi-ai` | 15+ 供应商的 API 差异怎么抹平 | 30,870（23,555） |
| 横切 | `pi-telemetry` | 遥测怎么跨供应商中立 | 935（935） |

> **表 1**：五包的职责与规模实测；规模只说明边界被代码兑现到什么程度，不构成质量结论。

README 声称 agent-core 3–4k、pi-ai 5–7k LOC，实测分别是 15.3k 与 30.9k。README 的口径大约只统计核心循环文件，本文以实测为据。

另需交代一个变化：monorepo 在两次测量之间长出了 client、evals、protocol、server、session-backends、storage 六个目录，合计约 2.7 万行。五层叙事不变，但「核心一周读完」的承诺需要盯住这些新邻居。

这套骨架的价值在于给问题定位：loop 的问题去 `pi-agent-core` 找，供应商差异去 `pi-ai` 找，上下文装配去 `pi-coding-agent` 找。后续每篇对应一层深挖，本文先把四道分界线讲清楚。

## §3 模型层的存在，是为了让核心层不认识任何供应商

`pi-ai` 是唯一认识 OpenAI / Anthropic / Google / Mistral / Bedrock / Groq 等 15+ 供应商的包。它对外暴露统一的流式消息 API，把各家模型清单折进一份 catalog，并把重试、退避、限流与多供应商路由收进包内（`retry.ts`、`backoff.ts`、`rate-limit.ts`、`multi-vendor.ts`）。

这条边界由 30.9k 行代码买单，比整个核心层还大。但它换来的是一条单向依赖：核心层与所有扩展作者只对着 pi-ai 的接口编程，不需要知道「今天的模型是谁」。换模型因此不必改 harness。

![Agent 引擎依赖倒置与能力插拔接口设计 (DIP)](../../../public/images/agent-layered-architecture-dependency-inversion.svg)

> **图 3**：依赖倒置把供应商差异压在模型层内部，核心层只依赖抽象接口；没有这条边界，同模型双 harness 的对照实验根本无法成立。

Databricks 的 Omnigent、Pi 的 `/model` 会话中途换模型，依赖的都是这条边界。没有这层抽象，换模型等于改 harness，开头的「两倍价差实验」也做不出来——实验的前提正是同一模型能跑在两个 harness 上。

## §4 核心层只保留 loop、工具与状态

`pi-agent-core`（15.3k 行）只做三件事：[`agent-loop.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts)（805 行）是主循环，工具执行是它的内循环，状态管理（Session v4 API，0.84.0 起）决定消息树如何落盘。其他职责都不属于它。

主循环结构直白：外层 `while (true)` 处理每个 turn 与排队消息，内层 `while (hasMoreToolCalls || pendingMessages.length > 0)` 一直执行到模型不再要求调工具。

```ts
// packages/agent/src/agent-loop.ts:L170-216（骨架节选）
while (true) {
  while (hasMoreToolCalls || pendingMessages.length > 0) {
    // 不变量：排队消息先于模型调用被消费，工具批次在单轮内完整执行
    // 处理排队消息 → 调模型 → 拿到 toolCalls
    // 并行执行工具批次 → 工具结果回填 → 若 terminate 则退出内循环
    hasMoreToolCalls = !executedToolBatch.terminate; // 不变量：终止信号只由模型侧 terminate 决定
  }
}
```

一个编码 Agent 的生死问题——模型反复要求调工具时何时停——在这 805 行里有显式答案：每轮由模型自己决定，`terminate` 是停止信号，收敛由外层 turn 结束接管。下一篇会完整走这段代码。

## §5 CLI 与 TUI 是壳，语义在文档与扩展协议里

`pi-coding-agent` 是最大的包（87.5k 行），但它承担的不是「思考」而是「入口」：四种运行模式（interactive、`pi -p` 打印、`--mode json` 事件流、RPC/SDK 嵌入）、AGENTS.md/SYSTEM.md 装配、skills 加载、扩展系统与包管理。

TUI 层（19.8k 行）只做差分渲染：状态变了的行才重画，不重建整屏。这条边界的含义是，界面的职责只是「把核心层的事件流翻译给人或脚本」，任何 UI 逻辑都不应渗进核心层。

反过来，`pi-coding-agent` 的文档本身就是它的一部分：README、docs/ 下的 extensions.md、skills.md、compaction.md 都被设计成模型可读。Pi 让模型读自己的文档来理解自己，这一招在上下文装配篇展开。

## §6 遥测是横切层，不是某个包的附属功能

`pi-telemetry` 只有 935 行，却是整套系统的记账本：定义供应商中立的遥测契约（token、成本、延迟、事件类型）与参考适配器，`pi-ai` 与 `pi-agent-core` 都在外面挂它。0.84.0 起，Agent 侧有了 typed AI-request 与 harness schema，工具调用、compaction、分支摘要的用量都计入会话总额。

单独成层而不是塞进 `pi-ai`，理由是用量数据必须跨供应商可比：如果记账格式由 OpenAI 的 usage 对象决定，换供应商时账就对不齐。这也直接支撑后续的 token 经济性核算。

## §7 「刻意不做」清单：六项功能与替代路径

Pi 官网有一节叫 What we didn't build[^piwhat]。六个刻意不做的功能，每个都给了替代路径：

| 不做 | 官方替代路径 | 取舍逻辑 |
| --- | --- | --- |
| MCP | CLI 工具 + README 的 Skills；或写扩展自己实现 MCP | MCP 是把「工具发现」标准化，Pi 判断 Skills 已覆盖多数常见场景 |
| 子 Agent | tmux 里再起一个 Pi；或扩展自建 | 不加调度器进核心，进程隔离更干净 |
| 权限弹窗 | 三种容器化（Gondolin 微 VM / Docker / OpenShell 策略沙箱） | 权限应在边界上做，不在每个操作上问 |
| plan mode | 把计划写进文件；或扩展自建 | 计划是内容不是模式，文件比模式可传递 |
| 内建 to-do | TODO.md 文件 | 同上：状态属于工作区 |
| 后台 bash | tmux 会话 | 任务可见性优先，「看不见的进程」是隐患 |

> **表 2**：六项被砍功能与官方替代路径；取舍逻辑不是「不需要」，而是「可以外置且不欠核心债」。

这条清单读起来像极简主义宣言，更准确的读法是算账：每个内建功能都意味着核心层多一套状态机、多一份必须向后兼容的 API、多一个测试面。Pi 把「可以后期嫁接」的功能全部外置，核心只保留不可再减的循环与上下文装配。

代价同样要写清楚：默认没有任何护栏，Pi 以启动它的用户权限运行，误操作直接发生在真实文件系统上；需要权限边界的人得自己搭容器，需要多 Agent 协作的人得自己组装 tmux 或扩展。这不是免费午餐，是把成本移到了更合适的位置。

---

## 总结与重点回溯

回到开头的 Databricks 实验：Pi 每轮上下文约为对手的三分之一，是因为上下文装配被收敛在 coding-agent 一层、由确定性规则控制；它能拿到该基准的最高通过率，是因为 loop 只做两件事、每轮给模型的信息都经过裁剪。因果链是：先分层，才能删功能；先删功能，才能小；小，才看得清上下文中每个 token 的去向。

想验证这套分层，可以做两件事：clone 仓库后按表 1 的口径重算各包 LOC（`find packages/<p>/src -name '*.ts' | xargs wc -l`，排除测试）；再翻 `docs/extensions.md` 里的示例，挑一个熟悉场景（比如 plan mode），看它如何只用扩展协议补上「刻意不做」的功能。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 成本差异主要由上下文装配决定，而非模型单价 | 成立于同模型、同思考档位的对照实验；跨模型比较无法归因 | §1 | Databricks 基准[^databricks] |
| 模型层必须隔离全部供应商差异 | 需要两家以上供应商或会话中途换模型；单供应商内部工具可省 | §2、§3 | 图 1、图 2、图 3、表 1 |
| 核心层只保留 loop、工具与状态 | 以单进程、单 Agent 为前提；多 Agent 调度应外置 | §4 | 图 1、`agent-loop.ts` |
| 入口层承担上下文装配与文档 | 文档需对模型可读；强交互 UI 不应污染核心事件流 | §5 | 表 1 |
| 遥测契约跨供应商中立 | 需要多供应商成本核算；单供应商可直接用其 usage 对象 | §6 | 表 1 |
| 可后装的功能不进核心 | 以用户能写 TypeScript 为前提；零代码用户拿不到这些能力 | §7 | 表 2 |
| 「小」是持续维护承诺，不是一次性事实 | monorepo 新增六个目录后，需持续复核核心体积 | §2、§7 | 表 1 |

*(注：文中 LOC、行数与示例数均为 2026-08-23 @commit b23741269 的浅克隆实测；README 口径与实测的差异已在 §2 标明。)*

[^databricks]: Databricks 官方博客，2026-07-08，《Benchmarking Coding Agents on Databricks' Multi-Million Line Codebase》，https://www.databricks.com/blog/benchmarking-coding-agents-databricks-multi-million-line-codebase
[^piwhat]: Pi 官网 "What we didn't build" 一节，https://pi.dev ，附 Mario Zechner 博客（2025-11-30）与六项功能的替代路径链接

---

## 参考资料

- earendil-works/pi 仓库 README（五包表、权限与容器化、供应链加固节）：https://github.com/earendil-works/pi
- Pi 五包源码 @ commit 5cd93f6（2026-08-20 浅克隆实测）：packages/{telemetry,ai,agent,coding-agent,tui}
- `packages/agent/src/agent-loop.ts`（805 行 @ b23741269；796 行 @ 5cd93f6 基线）
- `packages/coding-agent/src/core/system-prompt.ts`（162 行，默认模板主体 1288 字符 ≈ 322 tokens）
- Databricks 基准：https://www.databricks.com/blog/benchmarking-coding-agents-databricks-multi-million-line-codebase
- Shopify Engineering《Autoresearch isn't just for training models》(2026-04-15)：https://shopify.engineering/autoresearch
- Pi package 边界与版本：v0.84.2（2026-08-14），94,260 stars / 11,665 forks（2026-08-20 实测）
