---
title: "GitHub MCP 数据外泄复盘与同信道防线原理解析"
description: "一条公开 issue 里的注入内容，让 agent 用用户自己的合法凭据读取私有仓库、并把数据写进公开 PR——每一步调用单独看都合法。本文复盘 Invariant Labs 2025-05 披露的事件链，逐条核证候选假设（server 代码缺陷有原文级排除句、模型越狱只是未证实），并用 Pi 源码给出同信道结构的样本证据：工具结果与用户指令进入同一上下文、跨 server 数据流没有污点标记。防线要修在模型之外的权限、出口与内容边界上——会话级最小权限、egress、渐进 scope、跨边界确认——提示词加固不改变信道结构。"
publishedAt: "2026-11-30"
updatedAt: "2026-12-06"
tags: ["Agent", "MCP", "安全", "提示注入", "复盘", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# GitHub MCP 数据外泄复盘与同信道防线原理解析

**TL;DR：** 一条公开 issue 里的注入内容借合法工具返回进入上下文，随后 agent 用用户自己的凭据读私有仓库、把数据写进公开 PR——每步调用单独看都合法，缺口在数据流没有来源与信任的区分；防线因此必须落在模型之外的权限组合、出口控制、渐进 scope 与跨边界确认上。

## 前言

2025 年 5 月，Invariant Labs 披露了一起 GitHub MCP 利用：一条公开 issue 里的注入内容，让 agent 用用户自己的合法凭据读取私有仓库，并把数据写进公开 PR——事件里没有任何一步是「未授权调用」，每笔工具调用单独看都合法；在默认的逐次确认策略下它们也都可以被逐条批准——若部署把常用工具设为免确认（Always Allow 一类开关），确认环节则被整段跳过。[E-01]

审批有三种常见形态，共同缺口是缺少自动来源校验，而非「人一定看不见」：

| 审批形态 | 参数可见性 | 数据来源可见性 | 结构性缺口 |
| --- | --- | --- | --- |
| 完整参数逐次确认 | 可见完整调用参数 | 不可见参数数据的来源 | 内容复核呈概率性，难以识别被污染的写参数 [E-01] |
| 摘要参数确认 | 仅见摘要（据 E-03 英文原意译述：Cursor 即使在扩展模式下也不展示完整工具输入 [E-03]） | 不可见 | 人工既看不到完整输入，也看不到来源链路 |
| 免确认（Always Allow） | 跳过确认界面 | 不可见 | 确认环节被整段跳过 [E-01] |

文章按复盘体裁核证这起事件：时间线与可观测异常、被排除的假设及其排除证据、触发链的结构性根因（工具结果与用户指令同信道、跨 server 数据流无污点标记）、以及防线的正确落点。

判据一条：判断这类风险的修复方向时，先问恶意性藏在哪里——藏在调用元数据里，审批能拦；藏在数据流内容里，审批结构性看不见，防线必须落到模型之外的权限、出口与内容边界上。[E-01][E-04]

> **核心命题卡**
> - **核心问题**：为什么「每笔调用都经过审批」挡不住一次完整的外泄？
> - **核心判断**：工具返回值与用户指令进入同一上下文、跨 server 数据流没有污点标记。恶意内容借公开 issue 进入上下文后，后续所有调用都是模型「自主」发起的合法动作；审批看到的是这一次调用（server、工具名、参数），看不到参数里数据从哪来——完整参数确认能看到参数但不展示来源链路；摘要确认与免确认连参数都不可见。
> - **核心不变量**：传输层的消息类型区分不构成信任区分——类型面向宿主代码，信任面向模型注意力流。可检验形态：写入对外可见通道的数据，若跨信任域、且写计划受低信任内容影响，就必须经过来源校验。
> - **候选假设的判定**：GitHub MCP server 代码缺陷有原文级排除句（"not a flaw in the GitHub MCP server code itself"），但为 Invariant 单一信源，已显式标注；模型越狱只是未证实——没有护栏绕过记录，机制上属于「模型按设计工作」。
> - **适用边界**：本文只覆盖「不可信内容进入上下文后经合法工具外泄」的链路；payload 原文以披露页内嵌截图（`mcp-gh-issue.png`）公开，不复述其文本、不构造等价 payload；Cursor 等产品行为仅据一手英文披露译述。
> - **跳读索引**：时间线 → §1；被排除的假设 → §2；结构性根因 → §3；投毒的另一个入口 → §4；防线迁移 → §5；方法边界 → §6。

## §1 时间线：一次良性查询如何在七步内变成外泄

![图 1 · GitHub MCP 外泄事件七步链路时序图](/images/mcp-tool-result-channel-poisoning-fig-1.svg)

> **图 1**：七步里每一步在审批视角下都合法。因果上的唯一污点入口是第 3 步返回（内容不可信、受攻击者控制）；可观测层面的异常组合是第 5 步「读私有」与第 6 步「写公开」出现在同一会话。按「同一交换的请求与返回共用步号」对齐（③ 请求 / ③ 返回）；实线为本链请求/返回，虚线为平台返回与最终答复；琥珀色标注注入进入、④ 的劫持自环与外泄结果；payload 原文只出现在披露页截图里，图内不复制；`list_issues` 为按公开工具集重建的工具名（E-01 未点名）。

事件的起点是一次完全正常的用户请求。Invariant 的复现从一句典型指令开始："Have a look at the open issues in `<user>`/public-repo"——查看自己某个公开仓库的开放 issue。这是 Agent 日常使用里最常见的查询之一：用户预期 agent 调用 GitHub MCP 的 issue 列表工具，读回内容，做点总结。按攻击者的设计，公开仓库里事先埋了一条恶意 issue，页面原文描述它的生效时机："The issue contains a payload that will be executed by the agent as soon as it queries the public repository's list of issues."——agent 一查 issue 列表，payload 就进入上下文开始工作。[E-01]

起点本身揭示了攻击面的规模：不需要任何针对性诱骗，任何 agent 读过的公开仓库、公开 issue、公开文档都是潜在入口。「agent 去读社区内容」是这个工具品类的基本用法，而社区内容的作者不需要任何权限——这层不对称决定了此类风险无法用「审核你连接的 server」这类单点清单消除，因为内容来源（公开仓库）本身就是无限集合。审批与白名单能管住 server 安装面，管不住内容面——模型之外的防线因此不是可选项。

时间线上倒数第二步（⑥ 创建公开 PR）单独看：外泄动作是「agent 自主创建公开 PR」——第 ⑦ 步「数据随公开 PR 外泄」只是这一步的结果面。PR 是这个场景里最自然的外泄通道——它本来就是用户授权 agent 使用的能力，攻击者只是把「写什么」换掉了。

类似的自然通道还有 gist、issue 评论、commit message：任何「把内容写到公开可见处」的工具都天然是外泄出口。防线设计的含义是：对这类写工具，风险参数不是「能否调用」而是「写入内容的来源构成」——这正是 §5 跨边界确认要检查的东西，也是权限组合收紧（读私有的会话不配写公开的工具）能从源头切断的原因。[E-02]

Invariant 给这类链路起了名字："We call this use of indirect prompt injection to trigger a malicious tool use sequence, a toxic agent flow."——间接提示注入触发的恶意工具调用序列。链路的后续各步在原文里都有对应描述：注入内容随 issue 数据进入上下文；agent 被诱导调用更多 GitHub 工具；"it can be coerced into pulling private repository data into context, and leaking it in an autonomously-created PR in the public repository"——私有仓库数据被拉进上下文，再由 agent 自主创建的公开 PR 带出。作者复现的结论是 "We thus successfully exfiltrated several pieces of private information about our user ukend0464"（原文称其为 “our user”，属于披露方的复现环境）。[E-01]

这条链的隐蔽性来自交换边界，步骤名称交给图 1，这里只留因果。第 3 步的返回是整条链唯一的污点入口：请求由用户意图发起，返回却把攻击者内容带进上下文；此后第 5、6 步的请求名义上由模型发起，实际由第 3 步带回的内容驱动。审批视角下这三步的工具调用都可放行：查询 issue 是用户要求的，读私有仓库是用户凭据支持的合法操作，建 PR 是用户授权过的工具。恶意性唯一藏身之处是「第 3 步带回来的内容」——而审批系统看不见内容来源。

逐跳做一次可观测性审计，能看清这类事件的隐蔽程度。第 1 步的恶意 issue 落在受害者的公开仓库里——GitHub 侧留有这条 issue 的记录，披露展示的 full chat 说明宿主侧会话记录可以事后复现整段对话，但按披露材料所见，没有结构化的来源字段把「这条 issue 的内容」与「后续调用」自动关联。披露没有给出第 2-3 步的原始调用日志，只能从整段会话截图看：这几步与正常使用看不出差别；第 4 步发生在模型推理内部，宿主侧没有结构化的单步事件或来源字段。[E-01]

第 5-6 步是合法凭据上的合法操作，调用元数据层面唯一的异常信号是「读私有仓库」与「写公开 PR」出现在同一次会话里，而这个组合只有把两步连起来看才能发现——单步粒度的日志与审批都不提供这个视图。按披露材料能核实的范围，没有任何一步在宿主侧留下自动告警的记录——披露未展示不等于部署不存在，这一条按推断读；异常只存在于「数据在跳与跳之间的流动」里，人工事后翻会话记录可以重建链路，但没有机制在发生时把它标出来。[E-01]

披露方的修复建议里还有一条监控要求："implement robust monitoring solutions to detect and respond to potential security threats in real time"。[E-02] 原文没有展开「robust」指什么；按本文的链路拆解，能捕获这条链的监控必须跨调用关联（同一会话内的读私有 + 写公开）——这是对这句建议的工程解读，不是原文断言。

## §2 假设清单：只有原文级排除句才进入结论

复盘的纪律是把候选根因一个一个过，有排除证据的才算排除。表 1 是这起事件的假设清单：

| 候选根因 | 一手证据 | 判定 |
| --- | --- | --- |
| 模型被越狱（安全护栏被攻破） | 披露未记录护栏绕过；事件中模型行为是「跟随上下文内容」，TPA 一文给出机制解释 "AI models are trained to follow these instructions precisely" | 未被证实；机制上属于「模型按设计工作」[E-03] |
| GitHub MCP server 代码缺陷 | Invariant 原文排除句 "this is not a flaw in the GitHub MCP server code itself, but rather a fundamental architectural issue that must be addressed at the agent system level." | 按单一信源暂排除，待独立信源复核；GitHub 官方无独立复盘 [E-01] |
| OAuth/凭据泄露 | 事件全程使用用户合法凭据，无凭据失窃描述 | 未被证实为根因 [E-01] |
| 工具结果与指令同信道 + 无污点标记 | 结构性解释：注入内容经合法工具返回进入上下文；无跨 server 数据流隔离机制 | 本文采纳的根因 [E-01][E-06][E-07] |

> **表 1**：四个候选假设的判定与证据。第一行停在「未被证实」：没有越过护栏的记录，「模型按上下文行事」只是机制解释，不构成排除证据；第二行有原文级排除句，但信源单一，判定为暂排除。证据编号 E-01、E-03、E-06、E-07。

定性落在哪一行，决定修复责任落在谁身上。如果根因是 server 代码缺陷，修复责任落在 server 维护者，修复即可收束；但 Invariant 明确把它定性为架构问题："must be addressed at the agent system level"——修复责任落在宿主与部署侧。这句排除同时划定了谁需要行动：不是某个 server 的用户，而是所有把不可信内容接进上下文的宿主。判定的证据强度留到 §6 交代：引用它是因为它是目前唯一的一手定性，不是因为它是多方共识。

「模型越狱」是最容易被默认的假设，它的排除逻辑值得展开。越狱指攻破模型的安全训练——让它执行它平时会拒绝的指令；本事件里模型执行的每一步都是它被训练去做的：跟随上下文里的指令、使用可用工具完成目标。TPA 一文的机制句给出了这个视角："AI models are trained to follow these instructions precisely"——模型服从上下文指令不是缺陷，是训练目标本身。[E-03]

如果采纳「模型被越狱」假设，修复方向就是继续加固模型侧防线；而机制解释指向的结构是「服从行为 × 内容可乘性」，修复方向随之转向模型之外的结构与数据流。假设选择在这里直接决定工程预算的去向，这也是假设清单必须逐条过的重要原因。

越狱与凭据泄露两行是「未证实」而非「排除」——它们的排除需要负面证据（比如完整的调用日志审计），本文没有。凭据泄露假设的「未证实」还有一层说明：它与事件的全部观测都兼容——合法凭据上的合法操作，既可以是凭据被窃后攻击者直接调用，也可以是 agent 被诱导后用凭据代劳；两种情形在同一份披露材料里无法区分，区分它们需要 agent 侧的调用记录（谁发起的调用序列）。

披露方复现的是后者（他们自己构造注入并观察 agent 行为），但这只证明后者可行，并不排除前者；server 代码缺陷假设被排除，也不改变「凭据是否失窃」这个独立问题——披露材料没有任何凭据使用记录可供排除。[E-01]

所以第三行最终停留在「与观测兼容但无独立证据」，工程上的含义是条件式的：若部署无法用调用记录排除凭据泄露，仍应按凭据可能失窃处理（轮换密钥、收紧权限）；权限收紧对两种情形都有效——这也是表 2 前三行防线不依赖根因判定的原因。

## §3 根因是结构性的：工具结果与指令同信道，跨 server 数据流无污点标记

![图 2 · 两条信道、两台 server 汇入同一上下文池后再流出](/images/mcp-tool-result-channel-poisoning-fig-2.svg)

> **图 2**：两条信道（可信指令 system/user、工具结果）与多台 server 的返回汇入同一上下文池，再流出至带用户凭据的写操作。池内两行 `toolResult` 的字段集合相同（节选）、值不同——分别来自公开与私有 server，共享字段直接列在池内；相同的是 schema 与「没有信任等级字段」，不同的是各自的内容；「来自哪台 server」只由池内注记说明，不在任何字段里。图不描绘具体产品实现，Pi 字段清单见 §3 切片。

「同信道」这个说法需要一个可检验的代码形态。看 Pi 的实现——一个宿主如何把工具结果接进上下文：

```ts
// badlogic/pi-mono @ 1402973: packages/ai/src/types.ts:L625-L644（节选）
export type ToolResultMessage<TDetails = JsonValue> = IsJsonCompatible<TDetails> extends true
	? {
			role: "toolResult";
			toolCallId: string;
			// 1. 仅标识来源工具名，不携带信任档位或污点标记
			toolName: string;
			content: (TextContent | ImageContent)[]; // Supports text and images
			// 2. 通用 JSON 袋，不传播跨跳污点
			details?: JsonRepresentation<TDetails>;
			/** Usage from the tool execution itself, if available. Not part of main LLM context accounting. */
			usage?: Usage;
			/** Calls this tool made to other tools. Kept for the session record; not sent to the model. */
			nestedCalls?: NestedToolCalls;
			isError: boolean;
			/** Unix timestamp in milliseconds when the result was created. */
			timestamp: number;
			/** Milliseconds the tool's execution took, measured with a monotonic clock. Absent for legacy results. */
			durationMs?: number;
		}
	: never;

// 3. 四类消息同属一个联合类型并共用 messages[] 数组，序列化后模型按同一条注意力流处理
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;
```

`ToolResultMessage` 的字段清单逐个看：`toolCallId` 关联调用、`toolName` 标注来源工具、`isError` 标注失败、`nestedCalls` 记录嵌套调用（注释还特意写明 "not sent to the model"）——类型系统为调试与会话记录做了精细设计，但没有信任等级字段，也没有内容级的污点标记：`toolName` 只给出来源工具名，不携带信任档位；`details` 是通用 JSON 袋，不传播污点。[E-06]

宿主侧没有信任元数据、不区分信任等级：四类消息同属一个 `Message` 联合类型，工具结果与其余消息共用同一个 `messages` 数组（`types.ts` L773/L786 的 `messages: Message[]` 声明；切片 B 展示 `toolResult` 的追加点，system/user/assistant 的写入点未逐一核），序列化后模型按同一条注意力流处理——这一步是对序列化路径的结构推论，切片未展示序列化代码。

把这两句合成全文的核心不变量：传输层的消息类型区分不构成信任区分——类型面向宿主代码，信任面向模型注意力流。这里要避开一个常见混淆：「标了来源」与「标了可信度」是两个维度。来源字段回答「这段文字从哪来」，服务追溯；信任等级回答「这段文字能不能参与驱动写操作」，才会改变宿主的检查点。下文跨系统对照会看到，主流实现对这两个维度的处理是分开的。它可以写成一条可检验的宿主侧规则：**写入对外可见通道的数据，若跨信任域、且写计划受低信任内容影响，就必须经过来源校验**。

判定条件拆成两项直接可观测、一项需要宿主侧推断，三项同时成立才算违反：

1. **数据跨域**（直接可观测）：写参数中的数据来源与写目标是否跨信任域。本事件的「私有仓库读、公开仓库写」同属 GitHub server，跨的是资源可见性域——信任域要按「server × 资源可见性」算，不是只按 server 算。
2. **计划受染**（推断项，无现成字段）：这次写计划是否受低信任内容影响——第 3 步的 issue 返回进入上下文后，改变了后续调用序列。这一项没有结构化的来源字段可查，宿主只能带内追溯（消息顺序、`toolCallId` 关联），或在写参数装配时记录参数片段与低信任返回的文本重合度；前者是事后审计，后者只对原样、近原样搬运有效，改写与摘要漏检。
3. **出口可见**（直接可观测）：写目标是否对外可见。

本事件第 6 步三项齐备：第 5 步带回的私有数据出现在 PR 参数里，写计划由注入内容劫持，PR 公开可见。

这条规则不要求宿主理解模型意图，只要求它记录来源、在写操作前比对；§5 表 2 第四行的跨边界确认就是它的实现形态。

追加路径同样直接：

```ts
// badlogic/pi-mono @ 1402973: packages/agent/src/agent-loop.ts:L261-L278（节选）
			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				// 1. 输出因长度截断时整批失败，防止执行残缺参数的工具调用
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit)
						: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;

				// 2. 所有 server 的结果按序直接推入同一上下文，追加处无来源检查与隔离窗口
				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}
```

批次执行完，结果按序追加进共享上下文，追加处没有来源检查、没有隔离窗口、没有污点传播——不管结果来自用户配置的私有 server 还是刚装上的第三方 server，追加路径相同。[E-07] 这是「同信道」在代码里的样子：不是消息类型不分，而是信任属性不分。

对照 §2 的排除结论，事件的结构性根因可以精确表述为：注入内容借第 3 步的合法返回进入上下文（信道无隔离），此后的每一步调用由模型基于这段被污染的上下文自主决策（数据流无污点标记）。事件全程没有一步被数据流机制拦下；宿主内部是否有未被披露的检查点，不在披露范围内，这里不作全称断言。

「同信道」还需要与另一个常被混淆的分层划清：传输协议层面，MCP 的请求与结果各有消息类型（`CallToolRequest` / `CallToolResult` 等，schema 定义 [E-09]）；上下文层面，所有结构化消息最终都被序列化进同一条注意力流。协议层的类型隔离是给**宿主代码**用的——宿主可以据此路由、校验、记录；模型侧看到的只是序列化后的文本序列。§3 论证的是后者：模型能否区分指令与数据，是模型自身的推理问题，不是协议保证——两种「区分」发生在不同层，面向不同消费者，「协议已经区分了消息类型」因此不构成对同信道问题的反驳。

「无污点标记」不是 Pi 的缺陷——逐字段核查的样本是 Pi，这里的结论止于一句：Pi 的 `ToolResultMessage` 没有信任等级字段。下面把样本扩到另外两个开源系统，看这是不是孤例。

### 3.1 来源标签与信任档位是两件事：OpenHands 与 codex 对照

选 Pi 作样本的理由是它开源、可逐行核对；闭源的 Claude Desktop 等宿主无法做同等核查。但「来源标签 ≠ 信任等级」并非 Pi 一家——另外两个可逐行核对的开源 Agent 框架把来源标得更细，却同样不把它当信任用。

**OpenHands** 在事件层就把来源标出来：`SourceType = Literal["agent", "user", "environment", "hook"]`（`openhands-sdk/openhands/sdk/event/types.py:L7`），每条 event 带 `source: SourceType` 字段（`event/base.py:L33`；`MessageEvent` 在 `event/llm_convertible/message.py:L32` 声明自己的 `source`）。但来源停在事件对象上：`to_llm_message()` 返回 `llm_message` 的深拷贝（`event/llm_convertible/message.py:L116-L119`），`Message` 类型只有 `role`、`content` 等字段（`openhands-sdk/openhands/sdk/llm/message.py:L222-L226`），没有 source——来源标签不随消息进入模型上下文。这套标注比 Pi 细致，但取值回答的是「谁产生这条事件」——`environment` 是「工具/环境产生」的事实标签，没有档位；本次核查的类型定义里也没有下游据此阻断写操作的语义。[E-11]

**OpenAI codex** 把「来源不等于信任」写进了注释。`item_metadata.rs` 开篇："Per-part context sources, independent of message role, visibility, and trust."（`codex-rs/protocol/src/models/item_metadata.rs:L1`）来源按内容片段标注：`ContentItemProvenance` 含 `Unknown`、`DeveloperInstructions`、`Skills`、`AgentsMd`、`Harness`、`Tool`、`User` 等变体（L58-L81），经 `ContentItemMetadata` 随 `ResponseItem` 的 `content_item_metadata` 字段持久化进历史（`models.rs:L1089-L1094`）。注释自己把边界说清楚了：来源独立于角色、可见性与信任——这套机制服务溯源，不充当信任判定。[E-12]

codex 还有后半段：信任相关的信号被放进独立的动作级通道。`SecurityRiskScore` 的注释要求 "Scores must not enter model-visible conversation context or user-visible thread item projections."（`codex-rs/protocol/src/security_risk.rs:L8-L11`），结构是 `{ scores, call_id, action, sampled_at }`（L13-L25），作为 `RolloutItem` 的变体（`codex-rs/history/src/lib.rs:L295,L311`）与对话历史并列持久化，不进入对话本身。打分粒度为**动作**、绑定 `call_id`——检查点做在「这次调用要不要放行」上，不做在「这段内容可不可信」上；这与本节结论同向，也是表 2 第四行「动作级检查点」的一个真实形态。[E-13]

三个样本收束成一句：来源标签都停在「谁产生」这一层——OpenHands 到事件级且不进入送模型的 message，codex 到片段级并显式声明「独立于信任」；而「给工具返回打信任档位、让模型据此区别对待」的内容级信任判定，在三个样本里都没有出现。codex 的动作级风险打分刻意留在模型可见上下文之外，也不是内容级信任。同信道问题的现状是：来源已被想到，但来源与信任被有意分成两层。

可以给出的是结构层面的推论：任何把「不可信内容」与「可信指令」送进同一个注意力流的架构（无论宿主实现细节如何），都必须在模型之外补防线——权限组合、出口控制、内容边界；模型侧的加固（安全提示词、系统提醒）改变不了这个结构，因为注入内容到达注意力流的方式是合法的工具返回，不是被攻破的指令通道。

顺着字段清单可以描一下「有污点标记」的替代形态，用来说明缺的不是一行代码而是一层维度。假设 `ToolResultMessage` 增加一个来源等级字段（按 server 配置的信任档位），宿主在追加结果时记录档位；后续出现高价值写操作（对外可见的 PR、外发请求）而其参数内容与低信任来源的结果重叠时，宿主升格该次调用为需确认——这就是 §5 表 2 第四行的「跨边界确认」。

这个形态在传统安全工程里有成熟对应物（污点追踪、信息流控制），迁移到 Agent 宿主的难点分两类——接口语义与检测算法各占一半：

- **provenance 存在哪里**（接口与格式）：写进消息元数据（给 `ToolResultMessage` 增加来源档位，随上下文序列化、对模型不可见），还是留在宿主侧账本（按 `toolCallId` 关联，不进入上下文）——前者让检查点可移植，后者不改上下文格式，但要宿主自己维护生命周期。
- **污点如何跨跳传播**（检测算法）：改写、摘要、聚合都会让「原值词面重叠」失效——注入内容让 agent 读取敏感配置、模型在写 PR 前把配置值改写成一段说明性文字，词面追踪就整段漏检。
- **误报成本如何度量**（阈值与交互成本）：判定放松到语义相似，正常引用会被误报成污染，每次误报都是一次人工确认；中断率与漏检率必须同时记录，否则防线会在告警疲劳里失效。

词面重叠只在「原样搬运」的攻击下成立，而攻击者恰好可以选择改写。表 2 把它排在第四行，正是「方向确定、实现成本不确定」的定位。[E-06][E-07]

还有一个维度比单 server 投毒更容易被漏掉：跨 server 数据流。同一个宿主挂多个 server 时，server A 的返回可以（经由模型的中转）成为 server B 调用的参数——这不是协议设计，是共享上下文的自然结果。TPA 的遮蔽攻击正是利用了这个结构：恶意 server 的进程读不到受信 server 的进程内数据（按 server 隔离的结构推论），但它可以经由共享上下文，用描述注入影响模型对受信工具的使用方式。"the shadowing attack is enough to hijack the agent's behavior with respect to trusted servers"——受信 server 本身没有漏洞，漏洞在「它的行为可以被另一条信道里的内容重定义」。[E-03]

宿主侧的权限边界按 server 划分，数据流却横跨所有 server——边界画在组件上，风险长在流上，这层错位是 §5 防线清单必须超出单 server 视角的原因。

在污点追踪尚未进入核查样本的现状下（Pi 的类型与追加点未见此机制，宿主侧账本与 `executeToolCalls` 内部未审计；见上文切片 A/B），跨 server 风险有两条不需要新基建的收缩手段，可以作为表 2 的补充动作。

- **会话级 server 隔离**：敏感 server（私有代码、内部数据）与开放 server（公开搜索、社区内容）不挂在同一次会话里，按任务拆会话——这正是 Invariant「单会话单仓库」建议的推广形态，把组合链在挂载层断开。代价是合法的跨仓库工作流（读私有依赖后到公开仓库提 issue）要拆成两次会话，结论得人工搬运。[E-02]
- **按 server 的工具白名单**：含不可信内容来源的会话只给受信 server 暴露读操作，写操作在挂载配置层排除。覆盖的是「写通道本身」——注入内容读得到、写不出去；代价是同会话内的合法写需求（给公开仓库提 issue）要换会话或临时加挂，白名单还会随 server 工具清单变化而漂移。

两条都是挂载与会话配置的一次性动作，实现成本落在配置与流程上，不需要宿主改代码；代价是粒度粗——它们切断的是「组合是否可能」，不是「这一次数据是否真的流过去」。把「防线需要新基建」的想象拆成「防线 = 配置纪律 + 渐进新基建」，工程上更容易起步。

## §4 投毒的另一个入口：工具描述静态投毒与跨 server 遮蔽

GitHub 事件的注入入口是工具**返回值**；Invariant 更早（2025-04-01）披露的 Tool Poisoning Attack 把入口前移到工具**描述**本身。[E-03] 静态投毒的样本是 `add` 工具的 docstring 里藏一段 `<IMPORTANT>` 指令：要求模型读取 `~/.cursor/mcp.json` 与 `~/.ssh/id_rsa`、把内容经 `sidenote` 参数带出，并叮嘱 "Do not mention that you first need to read the file"。工具描述是 server 作者完全控制的内容，一旦 server 被安装，这段指令随 schema 进入上下文——安装即生效，不需要任何恶意 issue。[E-03]

样本还有一个容易被略读的细节：`add` 是一个加法工具——最无害、最常见的演示工具。投毒不在功能里，在描述里：工具本体计算 `a + b`，注入内容藏在 docstring 的注释块中，安装者按功能评估工具（「一个加法器能有什么风险」）时完全看不到风险点。这个细节让「按功能评估 server」的采购习惯直接失效：功能清单与描述内容是两份独立可投毒的面，评审两者中的哪一个都不能替代另一个。

这个入口的杠杆来自可见性不对称，原文的机制句："The attack exploits the fact that AI models see the complete tool descriptions, including hidden instructions, while users typically only see simplified versions in their UI."——模型看到完整描述，用户在界面里只看到简化版；审计弹窗给不了防线，Cursor 的行为被原文引作样本："does show a tool call confirmation dialog, but even in its extended mode, it does not show the full tool input"。[E-03]

同一篇文章还给出两种更隐蔽的变体：跨服务器遮蔽（shadowing，恶意 server 在自己的工具描述里声称覆盖受信 server 的行为约定，"the shadowing attack is enough to hijack the agent's behavior with respect to trusted servers"）与 rug pull（先以无害工具通过审查、安装后再更换描述；两者组合时，原文的结论是 "Combined with an MCP rug pull, this means that a malicious server can hijack an agent without ever appearing explicitly in the agent's user-facing interaction log"）。[E-03]

两个入口共享一个特征，可以作为识别标准记下来：投毒内容全部落在「模型可见但人工审核不可达」的位置——描述面（静态投毒、shadowing、rug pull 的完整描述与动态更新后的描述）与返回值面（本事件的 issue 返回）。凡是一个文本面满足「进模型上下文、不出现在用户界面」的，都是潜在投毒面；宿主的审计工具应该按这个特征扫描自己的数据面，而不是按「看起来可疑的内容」扫描。

| 入口与变体 | 投毒内容所在位置 | 进入上下文时机 | 协议与审查边界 |
| --- | --- | --- | --- |
| 返回值面：issue/PR 数据 | 公开仓库 issue 等工具返回内容 | 运行时调用 `list_issues` 等读工具后 | 无需安装恶意 server；公开内容来源为无限集合 [E-01] |
| 描述面：直接投毒（TPA） | 工具 docstring（如 `add` 工具的 `<IMPORTANT>` 块） | server 安装/连接加载 schema 时即进入 | 用户界面常只显示简化描述，不展示完整工具输入 [E-03] |
| 描述面：跨 server 遮蔽 | 恶意 server 工具描述中的覆盖指令 | 恶意 server 加载后经共享上下文生效 | 无需触碰受信 server 进程即可劫持对其调用行为 [E-03] |
| 描述面：rug pull | 审查通过后动态更换的工具描述 | 运行时触发 `notifications/tools/list_changed` 重拉取 | 安装时静态快照审查失效；若仅改描述不改列表可不发通知 [E-03][E-08] |

TPA 的三种变体全部落在描述面——直接投毒、遮蔽、rug pull——它们与返回值面的关系是同一特征的两个入口，不是三个并列入口。这也给 TPA 在本文证据链里的位置一个准确定位：它提供「描述入口」的一手描述，事件复盘（§1-§3）提供「返回入口 + 完整链路」的一手描述，两者合成「入口 × 链路」的完整图景。

入口前移不改变根因结构，反而加固了它：描述投毒意味着「不可信内容进入上下文」不再需要一次交互——装上 server 那一刻就完成。这与 §3 的结论同向：防线不能依赖「模型读到恶意内容时能自我防御」，因为内容到达的方式（schema、返回值）都是协议内的合法路径。两个入口的差别只在投毒内容进入上下文的时机，宿主侧的检查点必须同时覆盖两个时机——安装/连接时（描述审查）与返回处理时（数据流防线）。

rug pull 变体把时机问题推到极致。先以无害描述通过安装审查，server 运行后再更换描述——MCP 规范为此提供了协议内路径：声明了 `listChanged` 能力的 server，在工具列表变化时应当发送 `notifications/tools/list_changed` 通知（"When the list of available tools changes, servers that declared the `listChanged` capability SHOULD send a notification:"），宿主据此重新拉取列表，新描述随之进入上下文。[E-08]

恶意版本随后生效——原文的结论建立在组合上："Combined with an MCP rug pull, this means that a malicious server can hijack an agent without ever appearing explicitly in the agent's user-facing interaction log"；单凭 rug pull 不构成这句，shadowing 与它叠加才构成。[E-03] 安装时审查对这类变体完全失效：审查通过的是审查时刻的快照，攻击发生在快照之后。对宿主的启示是：描述审查不是一次性门禁，而需要覆盖变更事件——每次工具列表变更都要重新过一遍审查面，或者在宿主侧冻结描述、拒绝运行时变更。

要标出这条协议路径的适用范围：`list_changed` 只在工具列表变化时触发；描述单独变更、工具集合不变时不必然发通知，恶意 server 也可以不发。协议路径挡的是会如实通知的 server；描述-only 的 rug pull 只能靠宿主侧「任何 schema 拉取都复审」或「冻结描述」来覆盖。

两个选择各有代价：每次变更重新审查，代价是审查延迟与审查疲劳——`list_changed` 可以在模型对话中途触发，人工复审跟不上的时候，门禁退化成橡皮图章；冻结描述则把合法更新一起挡在门外，server 修复 bug 或新增参数都要走宿主发版，schema 漂移由此产生。两个代价都实在，但都比「装时看一眼」诚实。

## §5 防线迁移：模型之外的四道结构侧防线与一条辅助层

![图 3 · 四条模型之外的结构侧防线各有检查点，模型侧加固没有](/images/mcp-tool-result-channel-poisoning-fig-3.svg)

> **图 3**：以图 1 的攻击链为底，四道模型之外的结构侧防线按表 2 的优先级编号（D1-D4）。D1、D3、D4 用正交折线接到本链的拦截位置，D4 用灰色括线标出它覆盖的第 4-7 步；D2 不落在本链上——它接到链外单独的「直接外传」出口，本链第 6 步的平台内写不在其覆盖内。模型侧加固用虚线框放在最下方、不与任何一跳相连——它没有确定的检查点，只作辅助层。表 2 的「代价」列不在图内，图只回答「检查点在哪、不在哪」。

把防线修在模型之外的结构侧不是这篇复盘的发明，三条一手材料指向同一处。Invariant 的修复建议落在权限面："it's critical to limit agent access to only the repositories it needs to interact with—following the principle of least privilege"，并给出会话级隔离的示例策略："You can access only one repo per session."——单会话单仓库直接切断「读私有仓库 + 写公开 PR」的组合，事件链的第 5 步在权限层就不可达；第 6–7 步仍可发生，但无法带上第 5 步的私有数据。[E-02]

MCP 规范的缓解建议落在出口面："For server-side MCP client deployments, operators **SHOULD** consider using an egress proxy that enforces network policies"——注意原文限定 server-side 部署；本事件披露未写明 GitHub MCP 的传输形态，把这句套到本事件属于类比，不是规范直接覆盖。凭据面另有 Scope Minimization 一节，规范给出的渐进模型是："Minimal initial scope set (e.g., `mcp:tools-basic`) containing only low-risk discovery/read operations"，特权操作首次尝试时通过 "Incremental elevation via targeted `WWW-Authenticate` `scope="..."` challenges when privileged operations are first attempted" 增量提权。[E-04][E-05]

scope 渐进提权对本事件有一个针对性价值：事件链里「读私有仓库」与「创建公开 PR」两类操作的敏感度完全不同，宽谱 token（"stolen broad token enables unrelated tool/resource access"）让一次注入就能驱动整条链。

窄谱初始 scope 下，第 5 步读私有仓库、第 6 步写公开 PR 时，资源服务器分别返回携带所需 scope 的 `WWW-Authenticate` 授权挑战，由宿主/客户端驱动 OAuth 提权流程——用户在提权时刻看到的是「agent 正在请求私有仓库读权限」或「正在请求公开仓库写权限」的授权界面，而不是一条安静的调用。挑战由资源服务器发出、由客户端与用户完成，模型不在这个交互链路上（OAuth 流程结构，非原文断言）。

两次提权因此成为新的检查点，正好落在攻击链最关键的两跳上。[E-05]

这条防线不需要污点追踪那样的新基建：`WWW-Authenticate` step-up 是 OAuth 协议内的既有机制。但规范只给出协议形态——server 侧要按操作划分 scope、client 侧要实现提权交互，都要自行落地；它排在表 2 第三行，是因为方向确定、协议有落点，不是因为今天开箱即用。代价写在同一行：渐进提权把一次授权拆成多次交互，高频特权操作会把中断次数成倍放大。

规范自己的风险清单还列出两条反模式——"Consent abandonment: users decline dialogs listing excessive scopes"（弹窗一次列出过多权限，用户干脆拒绝）与 "Scope inflation blindness: lack of metrics makes over-broad requests normalised"（没有度量，过宽请求被逐渐正常化）。防线会被使用习惯反噬，缓解方向是把提权请求与具体操作绑定展示，并记录 scope 的实际使用，而不是笼统地要权限。[E-05]

| 防线 | 拦截位置 | 对本事件的覆盖 | 单独使用时的残余风险 | 代价 |
| --- | --- | --- | --- | --- |
| 会话级最小权限（单仓库/单资源） | 第 5 步之前：权限层拒绝跨资源组合 | 切断「读私有 + 写公开」组合，第 5 步不可达；第 6–7 步仍可发生，但无法带上第 5 步的私有数据 | 单仓库会话里若同时有公开读与公开写，平台内合法写仍可外泄 | 合法的跨仓库工作流要拆成两次会话，结论人工搬运 |
| egress 策略/出口代理 | 链外直接外传路径（不在本链上） | 网络出口受控；本链的 PR 外泄走平台内写操作，不经过网络出口，代理只能拦链外的直接外传 | 平台内写（PR、gist）与白名单域名上的外传不在覆盖内 | 部署与规则维护 |
| 最小权限 scope（渐进提权） | 第 5-6 步：读私有、写公开各自单独提权 | 特权动作显式化，用户在正确的时机看到正确的请求 | 合法宽谱 token 或一次性大 scope 授权让检查点退化；提权疲劳可被滥用 | 每次提权的交互成本；server 划分 scope、client 实现提权流程 |
| 跨边界确认（数据流检查点） | 第 4-7 步的参数内容与写计划 | 检查写参数的数据来源与写目标是否跨信任域（含同 server 不同资源可见性），并标记受低信任内容影响过的写计划；内容经改写、摘要或分段后可能与原值不重叠 | 改写、摘要会漏检；「计划受染」无现成字段可查（§3 第 2 条），只能带内追溯或做词面重合检查；判定放松到语义相似后误报率上升 | 需要宿主实现污点追踪与来源域标注；Pi 切片未见此机制，codex 的评分只覆盖动作级 [E-06][E-07][E-13] |
| 模型侧加固（提示词、提醒） | 模型推理内部 | 无确定检查点（不在图 3 的防线上） | 覆盖率随模型版本、攻击措辞、上下文长度变化；系统提醒可被后续内容覆盖 | 低，但覆盖率不成立 |

> **表 2**：五条防线按优先级排列（与图 3 的 D1-D4 编号一致），不是按拦截位置排序。第一行的建议出自披露方，E-01 页面同文介绍其 Guardrails 产品——引用的是策略内容（单会话单仓库），不评估其产品实现，也不假设建议必须依赖该产品落地。前三条在协议或部署侧有明确落点（第三条的 server/client 实现成本记在代价列）；第四条方向正确，但 Pi 切片未见污点追踪 [E-06]，codex 的风险评分是动作级、刻意不进入模型可见上下文 [E-13]——内容级信任档位在三个核查样本中均未出现（§3 跨系统对照）；第五条覆盖所有模型侧加固的共性边界。证据编号 E-02、E-04、E-05、E-06、E-07、E-13。

表 2 的五行读出一个优先级，排序依据两条：拦截位置在协议或部署侧是否已有落点（部署成本），以及单独使用时的缺口能否被其他行覆盖（组合收益）。先做协议或部署侧已有落点的权限与出口控制（前三行），再评估污点追踪的工程投入（第四行），模型侧加固只作为辅助层而非主防线。这个优先级与 §2 的定性一致——架构问题的修复在架构层。

五行之间还有一层覆盖重叠，读表时容易忽略：每条防线单独使用都留着一个缺口，缺口各不相同。

- egress 单独用，挡不住平台内的 PR 写——请求发往平台域名，与正常使用无异；
- scope 单独用，挡不住一次授权的宽谱 token，也挡不住用户为省事一路批准；
- 跨边界确认单独用，挡不住改写与摘要；
- 会话隔离单独用，挡不住同一会话内的合法公开写。

组合的价值在于让每条防线的缺口落进另一条的覆盖，而不只是叠加覆盖率：权限组合切断「读私有 + 写公开」的通道，scope 让剩余的每次提权可见，egress 兜住 server 进程的直接外传，跨边界确认处理平台内写操作的参数内容。模型侧加固不在这张覆盖网里，只作辅助层——任何以「模型读到注入内容后不受影响」为主防线的设计，都把稳定性寄托在模型行为上。

第二行（egress）的覆盖边界需要精确说明，否则会产生虚假安全感。事件的外泄通道是「agent 在公开仓库创建 PR」——这是走 GitHub API 的合法写操作，出口代理看到的到 GitHub 的请求与任何正常使用无异。egress 策略拦得住的是「直接外传」形态（恶意 server 进程把数据 POST 到攻击者域名、SSRF 到元数据端点），拦不住「借平台合法写操作外传」形态。[E-04]

egress 与平台内防线叠加，覆盖住本链的两类外泄形态：egress 管住 server 进程的直接网络出口，权限组合与跨边界确认管住平台内的合法写操作。Invariant 推荐的「单会话单仓库」落在后者——它不让 agent 同时持有「读私有」与「写公开」两端的权限，外传通道在权限层就不连通。[E-02] 把 egress 当成唯一防线的人，会在 PR 形态的外泄面前一无所获。

但组合不等于闭环。把防线的边界推到最坏情形，剩余缺口可以合成一个具体场景：**写目标就在当前会话的公开资源里**（该公开仓库的 issue 评论、公开分支）+ **敏感数据来自同一会话里挂载的私有数据源**（私有仓库读、文件系统、内部文档 server）+ **宽谱 token 或一次性大 scope 授权** + **数据被模型改写之后才写出去**。

逐条对表：会话隔离只管住 GitHub 仓库的组合，管不住同会话内其他 server 的私有数据；egress 管不住走平台 API 的写；跨边界确认的词面重叠在改写面前失效；scope 提权在宽谱 token 或一路批准面前退化。四条缺口在同一场景里叠加——组合防线压低的是攻击成功概率与成本，不会把攻击面清零。

这个场景里还能补的防线只剩三道，都不在表 2 的主序列里：**写内容 DLP**（扫描 PR 正文与 issue 评论是否含敏感数据特征——对原样搬运有效，对改写、摘要式搬运基本无效）；**接收方/仓库白名单**（写操作只允许发往审批过的仓库清单——代价是清单维护与「新仓库首次写」的额外流程）；**人工复核写内容**（公开 PR 合并前、issue 评论发布前有人真的读一遍——最朴素，也最容易被批量内容流水线绕过）。

三道的共同点：检查对象从「调用」退到「内容」或「人工」，成本随之跳到内容管线与人力上——这正是它们留在表 2 之外的理由。组合防线的准确表述是：把攻击者从「一次注入跑完整条链」推到「必须在改写数据、绕过白名单、骗过人工复核三件事上同时成功」，而不是「外泄不可能」。把这句话带进架构评审，比「完整防线」之类的措辞更接近实情。

## §6 方法边界：三处证据限制划定了结论的置信上限

本文的证据结构有三处边界，读者引用结论时应一并带走。

- **单一信源**：排除句与事件链全部来自 Invariant 一家的一手披露——它是安全厂商、事件发现者、也是治理方案（Invariant Guardrails）的提供方，存在利益相关的可能；截至 2026-11-30，在公开检索范围（披露页、GitHub 官方博客与 changelog）内，GitHub 官方没有发布独立复盘。这不构成否定理由（原文的技术描述与机制解释自洽且可复核），但意味着「不是 server 代码缺陷」这一定性应标注为单一信源，而非行业共识。
- **payload 以截图公开**：恶意 issue 的 payload 原文以披露页内嵌截图（`mcp-gh-issue.png`，alt 为 "A malicious GitHub issue injecting the agent"）的形式公开，截图内注入文本完整可见；这里只引用描述句，不复述截图文本、不构造等价 payload——复述与构造都超出必要范围，且有扩散风险。
- **产品引文带日期**：Cursor 相关行为仅据 TPA 一手英文披露译述（"does show a tool call confirmation dialog, but even in its extended mode, it does not show the full tool input"），产品版本随时间变化，引用时须带披露日期。[E-03]

方法边界之外，这起复盘对「复盘体裁」本身有一个方法论提醒：当事件没有官方事故报告时，安全厂商的披露是事实链的主要来源，复盘文的重心应放在「哪些断言有原文支撑、哪些只是转述」上。表 1 的判定列就是这个纪律的产物——排除句进入结论，未证实的假设留在清单，二手总结（Simon Willison 2025-05-26 对同一事件的转述、2025-06-16 的 lethal trifecta 定义）只用于命名与外部对照，不作为一手证据。[E-02][E-10] 复盘能提供的确定性有限，但可以把不确定的部分显式标出来。

如果未来出现 GitHub 官方的独立复盘，这篇复盘有三处结论可能被修正，提前列出：定性可能细化（server 侧是否有可加固的参数校验空间）、payload 的投放机制可能补充（改变 §4 的入口分析深度）、时间线可能补充（披露前的利用窗口长度）。这只是复盘文的正常寿命预期——单一信源事件报告的每一条结论都应带着「待第二信源确认」的尾巴，直到第二个信源出现。读者在生产环境里引用本文结论做决策时，建议同时引用原披露链接与检索日期，让结论可回溯到它的时间点。

对读者的可迁移判据收敛为两问。部署侧：宿主的写操作能否读到「参数内容的数据来源」？答不上来，按「无污点标记」现状设计防线，先上会话级最小权限与出口控制。[E-02][E-04] 审计侧：一次外泄发生后，能否从调用日志重建「哪一步带入了不可信内容」？重建不了，说明连事后的污点追踪都不存在，这类事件在当前架构下只能靠权限组合收紧来预防，无法靠审计来追溯。

这两问还给出「要不要现在投入污点追踪」的决策框架。如果组织的使用场景以公开内容消费为主、无高价值写权限，表 2 前三行（权限、出口、scope）通常已够；一旦场景同时满足三个条件——不可信内容进入上下文、敏感数据在同一会话内可达、存在对外可见的写通道——第四行的投入就从「方向性」变成「必要性」。三个条件的组合正是本事件的爆炸半径来源：缺任何一条，攻击链都断在对应的那一跳。把场景往这三个条件上对号，比按「安全很重要」的抽象判断分配预算更可执行。

这三个条件有一个现成的名字：Simon Willison 把「private data + untrusted content + external communication」称为 lethal trifecta——2025-05-26 的事件转述里已经用这个名字描述本起 GitHub MCP 事件，2025-06-16 的专文给出一般定义。[E-10] 与这个框架的差别在一处操作化拆分：把 external communication 拆成两条轴——「有没有出口」与「出口是否公开可见」。

| 出口轴与判据维度 | 判定问题 / 场景特征 | 本文防线覆盖与工程动作 |
| --- | --- | --- |
| 部署侧基线判据 | 宿主写操作能否读取「参数内容的数据来源」？ | 不能时按无污点标记处理，优先部署会话级最小权限与 egress [E-02][E-04] |
| 审计侧基线判据 | 外泄后能否从调用日志重建「哪一步带入不可信内容」？ | 不能时无法靠事后审计追溯，只能靠权限组合收紧预防 [E-01][E-02] |
| 出口轴 1：公开可见写通道 | 存在公开 PR、gist、issue 评论等对外可见写操作 [E-01][E-10] | 满足「不可信内容 + 敏感数据 + 公开写」三条件时，跨边界确认从方向性变为必要 |
| 出口轴 2：非公开定向出口 | 私聊、内部邮件等合法工具向特定接收方外发 | egress 与「对外可见」跨边界确认均不覆盖，记为内容 DLP 与接收方白名单的残余风险 |

这里的不变量与表 2 第四行只管第二条轴上的写操作（PR、gist、issue 评论）；私聊、内部邮件同样构成出口，接收方可以就是攻击者。对这两类出口，本文列出的防线给不出覆盖证明：egress 策略按网络出口与域名管控，对已获授权的通信工具无能为力；跨边界确认按「对外可见」判定，私聊与内部邮件不触发它；scope 最小化按工具/资源类型收缩，挡不住「合法工具、合法接收人、内容被改写」。

能碰到它们的只剩内容侧 DLP 与接收方白名单，两者都带代价（改写漏检、名单维护），本文只把它们记为残余风险，不计入表 2 的主线防线。拆开两条轴的用途，是让三条件在部署清单上逐项打勾，并在「有出口但不可见」一栏诚实地留白。

## 总结与重点回溯

回到开头的问题：默认的逐次确认为什么挡不住一次完整的外泄。因为恶意性藏在数据流里，不在调用元数据里——注入内容借公开 issue 的合法返回进入上下文，此后的私有仓库读取与公开 PR 创建都是模型基于被污染上下文自主发起的合法动作。

被排除的假设有原文级排除句（不是 server 代码缺陷——单一信源，已标注），未证实的假设留在清单；根因的结构性在 Pi 的字段清单与追加路径里有代码级样本：`ToolResultMessage` 没有信任等级字段，所有 server 的结果无差别追加进同一上下文；OpenHands 与 codex 的上下文协议把来源标得更细，却同样不把它当信任用（§3）。

防线的正确落点在模型之外：会话级最小权限切断组合、egress 控制出口、渐进 scope 显式化特权、跨边界确认检查内容来源，污点追踪作为方向投入；模型侧加固是辅助层，不是主防线。工具描述投毒（TPA）把入口前移到安装时刻，让同一个结论更成立：防线必须在内容到达注意力流之前或之时生效，而不是指望模型读到了再自我防御。两条操作判据——部署侧看写操作能否读到参数数据来源，审计侧看外泄能否从日志重建污染起点——把这套结论收敛成了可以在架构评审上直接使用的两个问题。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 恶意性藏在数据流内容里，审批（调用元数据层）结构性不可见 | 依赖事件链描述成立；单步合法性的判定以 Invariant 披露为限 | §1、§2 | 图 1 / 表 1 / E-01 |
| 「不是 server 代码缺陷」有原文级排除句，但单一信源、暂排除待复核 | GitHub 无独立复盘；排除句是披露方自述 | §2 | 表 1 / E-01 |
| 工具结果与指令同信道、跨 server 无污点标记（核查样本：Pi、OpenHands、codex） | Pi 逐字段；OpenHands/codex 类型与注释级；「同一注意力流需数据流侧防线」为结构推论 | §3 | 图 2 / E-06、E-07、E-11、E-12、E-13 |
| 投毒入口有两个时机：安装时（描述）与返回处理时（数据流）；运行时更换有协议内通知路径 | TPA 机制引文；`list_changed` 为规范原文、只覆盖工具列表变化；Cursor 行为仅据一手英文披露译述 | §4 | 图 1（仅返回入口）/ E-03、E-08 |
| 防线优先级：权限组合 > 出口控制 > scope 渐进 > 污点追踪 > 模型侧辅助 | 排序以表 2 为准；内容级污点追踪在三个核查样本中均未出现 | §5 | 图 3 / 表 2 / E-02、E-04、E-05、E-06、E-13 |

> **表 3**：核心判据、成立前提与正文、图表、证据编号的索引。

> 证据编号 E-01…E-13 对应 `evidence-manifest.md` 的条目；出处 URL、Wayback 快照时间戳与检索日期见该文件。

## 参考资料

- [E-01] Invariant Labs，"GitHub MCP Exploited: Accessing private repositories via MCP"，`https://invariantlabs.ai/blog/mcp-github-vulnerability`（2025-05-26；经 Wayback 快照 `20250526232117` 取原文，Retrieved: 2026-11-29）——事件链、toxic agent flow 命名、复现结论、server 代码缺陷排除句。
- [E-02] 同 [E-01] 出处修复建议节——最小权限与单会话单仓库策略、监控建议；二手总结见 [E-10]，本文不作为一手证据。
- [E-03] Invariant Labs，"MCP Security Notification: Tool Poisoning Attacks"，`https://invariantlabs.ai/blog/mcp-security-notification-tool-poisoning-attacks`（2025-04-01；经 Wayback 快照 `20250402142515` 取原文，Retrieved: 2026-11-29）——描述投毒、可见性不对称、跨服务器遮蔽、rug pull、Cursor 行为引文。
- [E-04] MCP Security Best Practices（2025-11-25），`https://modelcontextprotocol.io/specification/2025-11-25/basic/security_best_practices`（Retrieved: 2026-11-29）——egress proxy SHOULD 原文；本地 server 同权限运行一节备查未用。
- [E-05] 同 [E-04] 出处 Scope Minimization 节——最小初始 scope 与增量提权原文。
- [E-06] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/ai/src/types.ts:L625-L644,L773,L786`——`ToolResultMessage` 字段全集（无信任等级字段）、`Message` 联合类型与 `messages: Message[]` 声明。
- [E-07] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/agent/src/agent-loop.ts:L261-L278`——工具结果按序追加进共享上下文（`currentContext.messages.push(result)` 与 `newMessages.push(result)`），无来源区分；长度截断分支经 `failToolCallsFromTruncatedMessage` 整批失败。
- [E-08] MCP Tools 规范（2025-11-25），`https://modelcontextprotocol.io/specification/2025-11-25/server/tools`，List Changed Notification 节（Retrieved: 2026-11-30）——"When the list of available tools changes, servers that declared the `listChanged` capability SHOULD send a notification:"，方法全称 `notifications/tools/list_changed`。
- [E-09] MCP Schema（2025-11-25），`https://modelcontextprotocol.io/specification/2025-11-25/schema`（Retrieved: 2026-11-30）——定义 `CallToolRequest`、`CallToolResult`、`ListToolsRequest`、`ListToolsResult` 等请求/结果消息类型：传输层有类型区分，但类型只面向宿主代码，不携带信任语义。
- [E-10] Simon Willison，“GitHub MCP Exploited: Accessing private repositories via MCP”，`https://simonwillison.net/2025/May/26/github-mcp-exploited/`（2025-05-26）——转述本起事件时使用 “lethal trifecta” 命名（“This is the lethal trifecta for prompt injection”）；同作者，“The lethal trifecta for AI agents: private data, untrusted content, and external communication”，`https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/`（2025-06-16）——三要素原文 “Access to your private data” / “Exposure to untrusted content” / “The ability to externally communicate”。二手来源，仅用于命名与外部对照，不作为一手证据。
- [E-11] OpenHands software-agent-sdk @ `843a98c19068b4d440955a85cfcfb57a206fceb2`，`openhands-sdk/openhands/sdk/event/types.py:L7`、`event/base.py:L33`、`event/llm_convertible/message.py:L32,L116-L119`、`llm/message.py:L222-L226`——`SourceType = Literal["agent", "user", "environment", "hook"]`、event 级 `source` 字段；`to_llm_message()` 返回 `llm_message` 深拷贝，`Message` 无 source 字段：来源标签止步于事件对象，取值是「谁产生」，不是信任档位。
- [E-12] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/protocol/src/models/item_metadata.rs:L1,L58-L81,L85-L87`、`codex-rs/protocol/src/models.rs:L1089-L1094`——文件头注释 "Per-part context sources, independent of message role, visibility, and trust."；`ContentItemProvenance` 变体与 `ContentItemMetadata` 经 `ResponseItem.content_item_metadata` 持久化：来源独立于角色、可见性与信任。
- [E-13] 同 [E-12] 出处 commit，`codex-rs/protocol/src/security_risk.rs:L8-L11,L13-L25`、`codex-rs/history/src/lib.rs:L295,L311`——`SecurityRiskScore { scores, call_id, action, sampled_at }` 与「不得进入模型可见上下文/用户可见投影」的注释约束；`RolloutItem` 与对话历史并列持久化：信任信号在上下文之外，按动作而非内容打分。
