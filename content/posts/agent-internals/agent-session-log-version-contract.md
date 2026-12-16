---
title: "会话即资产把兼容性从代码层移到数据层"
description: "Agent 会话从一次性产物变成可恢复、可审计、可继续的持久资产之后，『三个月前的会话还能打开』的向后读路径成了第一等问题。本文核证三个实现的版本契约：Pi 用双向拒读的文档版本门加存储层第二道存储格式门，OpenHands 写入侧豁免事件 ID 脱敏（#6155）、读侧把脱敏重写（#6160）造成的损坏恢复写成测试规格（症状 issue #6174，修复 PR #6197），Codex 用可往返解析的 rollout 文件名加 Legacy 历史模式；并给出格式变更类型与迁移动作的对照账。"
publishedAt: "2026-12-01"
updatedAt: "2026-12-06"
tags: ["Agent", "会话状态", "事件日志", "数据迁移", "向后兼容", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 会话即资产把兼容性从代码层移到数据层

**TL;DR：** 会话一旦成为持久资产，append-only 的兼容性就从代码层移到了数据层：旧数据能不能读回由门回答，怎么变新由迁移或并存回答，缺数据怎么降级由恢复规格回答。三个实现分别用双向拒读的文档版本门（Pi）、损坏恢复规格（OpenHands）、可往返文件名加读侧模式门（`history_mode`，Codex）交出答案。

## 前言

改一个会话格式的字段，在「会话是一次性产物」的年代只是改代码；在会话成为持久资产之后，它同时改动了几个月前落盘的每一份数据的读回路径。

本文把「向后读」限定为按时间读回旧会话，把「向前兼容」限定为旧代码读新数据，两者方向相反。评估存储方案时，判据只有一条：下面三个问题各自有没有写在代码或规格里的答案。

| 读回核心问题 | 数据层机制 | 三个实现的落点 |
| --- | --- | --- |
| 旧数据能不能读回 | 版本门 / 容忍 / 模式门 | Pi 双向拒读（§2）；OpenHands 无门容忍；Codex `history_mode` 拒绝未知模式（§5） |
| 旧数据怎么变新 | 访问时迁移 / 冻结并存 | Pi 内存 `migrate` 提交落 base（§2）；Codex 默认 `Legacy` 并存（§5、§6） |
| 缺数据怎么降级 | 损坏判停 / 恢复规格 / 跳过 | Pi `FORMAT_VERSION` 判损坏（§3）；OpenHands 四项恢复（§4）；Codex 跳过留痕（§5） |

> **表 0**：评估持久化会话存储的三问对照——三个实现把答案分别写在了门、迁移与恢复规格上。

三个实现的仓库身份：badlogic/pi-mono 的 durable 包（下文简称 Pi）、OpenHands 的 software-agent-sdk 会话层（简称 OpenHands）、openai/codex 的 rollout 模块（简称 Codex）；下文所有行号均按文末钉死的 commit 核读。

> **核心命题卡**
> - **核心问题**：append-only 事件日志只增不改，格式演进如何不锁死旧会话的读回？
> - **核心判断**：兼容性被移到了数据层。代码层的「改完即生效」不再适用，取而代之的是三个问题：旧数据能不能读回（门、容忍或模式门）、旧数据怎么变新（迁移或并存）、缺数据怎么降级（恢复规格）；Pi 在第一问之外还有一道存储格式门（§3）。三个问题分挂两条轴：读回契约轴管前两问（能不能读回、怎么变新），损坏轴管第三问（缺数据怎么降级）。事件日志及其基态是真相；能从日志重放重建的索引与 checkpoint 才是派生缓存——Codex 的 state_db 记住「SQLite 选中了哪份 rollout」与保存的线程名，这些日志里没有，详见 §5。本文三个实现的当前读路径都缺消费第二份的层（§6）——这不等于双写不需要原子性。
> - **最反直觉的一条**：Pi 的门是双向的——新于定义也拒绝类型化读取。向前兼容被显式放弃：一个用旧版本代码读到新会话，宁可失败也不静默误读。
> - **适用边界**：本地单机会话存储（Pi durable、OpenHands 本地文件、Codex rollout）；多端同步与协作编辑不在本文范围。三系统规模与成熟度不同，本文不做横向打分。
> - **跳读索引**：拐点与旧架构 → §1；文档版本门 → §2；存储格式门 → §3；损坏恢复规格 → §4；rollout 文件名与 Legacy → §5；变更成本账与边界 → §6。

## §1 拐点之前覆盖写是最优解，会话变成资产之后 append-only 才成立

迁移文章要先说清旧架构为什么在拐点前是合理的。会话的早期形态是进程内对象：聊天历史放在内存里，顶多落一份快照文件供调试。那个阶段覆盖写没有问题——会话随进程结束而作废，重开一个，格式改了跟着代码一起变。兼容性全部在代码层：代码认得新格式，旧文件要么没人再读，要么读的时候尽力而为。这个模型下格式演进的成本接近零，因为不存在「三个月前的会话」这个概念。

### 拐点：恢复、审计与多版本共存同时成立

拐点由三件事同时触发：

- **恢复需求**：Agent 会话变长变贵，进程崩溃、重启、断线后要从中断处继续，快照必须能忠实还原上下文与工具调用状态。
- **审计需求**：工具调用与结果成了需要留痕的记录，事后要能完整回放。
- **多版本共存**：同一份磁盘上，新代码要打开旧会话续跑，回滚后的旧代码遇到新会话写出的文件时行为可预期——能读则读，读不了要显式拒绝，不能崩溃或误读。

三件事合起来，把「格式」从代码的附属品变成磁盘上的契约——契约的生命周期比任何一版代码都长。这个拐点判断是本文的框架。

### 恢复的难点在工具调用状态

Agent 会话的恢复比聊天记录难，难在工具调用状态。聊天历史是纯文本，丢了最多重问；会话里挂着的是半截执行的工具调用：

- 已发起、尚未返回；
- 已返回、尚未写入上下文；
- 执行成功、结果还没被引用。

恢复路径要回答「哪些副作用已经发生」，答案只能从磁盘取得，内存里的进度不可信。

这就是为什么三个实现都把「发生过什么」当持久化单位——最终的消息列表只是它的一种投影：Pi 把 entry 与终态任务内联进 commit marker，把文档与未终态任务内容交给 base/delta sidecar；OpenHands 写逐事件文件；Codex 写 rollout 项。

文档 base/delta 是状态，事件是动作，但两者的内容字节都只由磁盘持有：事件不可重建，基态作为提交内容同样不可从别处重放出来——sidecar 里的 base/delta 字节一旦丢失，没有别处能把它算回来。可重建的是由两者推出的内存视图、索引与 checkpoint。把事件当真相，恢复是重放；把基态当投影、跳过落盘字节去猜内容，恢复就变成猜测。

### 两种 checkpoint：副作用进度是真相，重放索引才是派生

这里要区分两种 checkpoint：任务 checkpoint 记录外部副作用完成到哪一步，属于恢复语义的一部分、本身就是真相；事务缓存与索引这类可由事件重放重建的 checkpoint 才是派生层。这里的「派生」只指后者。

事件单位的粒度还决定了「已截断」的恢复语义。提交单元是单条记录：写入时可能留下半条尾部记录；读侧截断之后，剩下的有效提交才是原子的——一条记录要么完整存在，要么从未发生。对 Pi 的 JSONL，解析层把撕裂尾行当作从未发生、截掉或丢弃。

丢弃要安全，靠对账兜底，路径有三条：

- 写入侧给外部副作用带幂等键，重放时按键判断「做过没有」；
- 把副作用完成度写成独立的任务 checkpoint（前一段已把这类 checkpoint 划进真相）；
- 重放后向外部系统查询确认。Pi 的任务 checkpoint 是第二型的实例；选哪条取决于外部系统能否被查询、副作用能否幂等重放——三条都不成立的副作用，只能接受「可能做两次」。

「安全丢弃」不是 Pi 独有，但三家保住的东西不同：Pi 截掉撕裂尾行，靠三条对账路径兜底重放安全；OpenHands 对不可解析的逐事件文件也不丢弃，而是生成保留事件 id 与位置的 stand-in 事件（§4 展开）——它保住结构与身份，丢掉的字段内容没有对账路径；Codex 跳过坏行、带着缺口继续读（§5），计数留在回填指标里。

补偿不在同一层：内容对账（Pi）、结构保位（OpenHands）、缺口留痕（Codex）——安全与否取决于补偿是否盖住了会出问题的那一面，而不取决于是否发生丢弃。

耐久性边界要单独记：Pi 的 JSONL 后端 `fsync` 默认 `false`，规格原文 "it guarantees ordinary process-crash consistency, not survival of power, host, kernel, or filesystem failure"（`spec.md:L5424-L5426`）。这里说的「原子」是记录级、进程崩溃级的原子——掉电或内核崩溃时，已确认的尾部提交也可能整体消失。[E-03]

这个性质反过来约束了事件的设计：跨记录事务不能靠单条记录的顺序推断——「写 A 成功后写 B」要么由一条 commit marker 的批量提交承载（§3），要么落成任务 checkpoint，否则「丢弃半条」的安全假设就失效了。三个实现的持久化粒度都落在单条记录或单个事件文件上；读者可以拿这条约束当审视自家存储设计时的红线。

### 原子性与历史保留：覆盖写为什么输

覆盖写在恢复前提上先崩。原地覆盖写不是原子的：写一半崩溃，留下的是半新半旧的文件，既读不成旧格式，也称不上完整的新格式。原子替换（temp+rename）能把「换文件」做成原子的，但每次提交都要重写整份快照，历史只剩最后一版。append-only 把提交单元缩到一条记录，与上一段的撕裂尾行语义合起来，才同时拿到原子性与历史保留——这个形态由崩溃语义直接推出，与风格偏好无关。

| 维度 | 覆盖写快照 | append-only 日志 |
| --- | --- | --- |
| 提交单元 | 整份快照；temp+rename 时「换文件」一步原子 | 一条追加记录（一条 commit marker 或一个事件文件） |
| 崩溃后果 | 半新半旧；原子替换保住旧文件，但每次提交重写整份 | 最多一条撕裂尾行，解析层截掉或跳过，其余历史完好（§3、§5）；进程崩溃级，掉电不在承诺内（正文耐久边界） |
| 历史保留 | 只剩最后一版 | 主日志的每一版都可回放；current-only 文档与终态任务的 sidecar 会被回收（§3、§6） |
| 兼容性位置 | 代码层：读旧文件时尽力而为 | 数据层：版本门、迁移、恢复规格成为存储契约（§2–§5） |
| 并发前提 | 需外部互斥；两个写者交错覆盖，后写者静默吃掉前一次提交 | 需单写者或显式 writer lock；Codex 把第二个写者变成 `WouldBlock`（§5） |

> **表 1**：append-only 同时拿到原子性与历史保留，代价是兼容性从代码层移到数据层，而历史保留以主日志为限（sidecar 回收见 §3、§6）。[E-03][E-09][E-12]

「写新格式不难」值得一句解释，因为这句话解释了这个问题为什么总被低估。设计新格式是设计期工作：上下文充足、有测试、有评审，做错的成本被开发流程兜住。维护旧会话读回是运行期工作：触发条件是「用户三个月前存过一份文件，今天要打开它」，出错时机不可预测，现场不可复现，而用户手里的那份数据无法重新生成。

两类工作的错误成本不在一个量级，这是工程经验判断，没有测量结论支撑；在代码库里，两者看起来同样是几个函数，工程直觉把它们归成一类，预算就错了。三个实现不约而同地把大量机制（文档版本门、存储格式门、恢复规格、命名类型）花在读回路径上，正是对这个成本差的承认。

把三个实现的对照落成表格，每行都锚到证据编号；表格只做索引，格内名词（文档版本门、存储格式门、stand-in、模式门）在 §2–§5 逐个展开：

| 系统 | 真相层 | 派生 / 索引层（是否可重建） | 版本契约位置 | 旧会话读回路径 |
| --- | --- | --- | --- | --- |
| Pi durable | JSONL 后端：`main.jsonl` 提交序列 + 文档 sidecar 中的 base/delta；SQLite 后端：库内提交记录，文档以 base/delta 追加 | 事务缓存中的 `LoadedDocument`（由 sidecar 与前序 base 重放，可重建） | JSONL 后端两道门：文档定义版本 + `FORMAT_VERSION`（§2、§3）；SQLite 后端以 schema 迁移为契约（`spec.md:L5385-L5394`） | 双向拒读：新于定义拒绝类型化读取、旧于定义无 `migrate` 拒绝；格式门不匹配判损坏；SQLite 库被旧代码拒绝 |
| OpenHands | `base_state.json` + `events/event-{idx:05d}-{event_id}.json` 逐事件文件 | 加载期索引（派生、可重建）；修复后的 HEAD（叶指针）写回 `base_state.json`（真相变更） | 文件名契约（`idx` 五位可加宽 + `event_id`）；无文档版本门，加载期容忍版本漂移 | 按损坏恢复规格降级：幸存者全索引、祖先桥接、HEAD 一次性移动、系统提示重建 |
| Codex | `rollout-{timestamp}-{thread_id}.jsonl` 原始记录 | `state_db.rs`（SQLite）与 `session_index.rs`（append-only JSONL）：查询索引，但含日志外状态。选中哪份 rollout 只存 state_db；保存名（`threads.name`／Legacy 显式改名）不可由 rollout 重建，缺行时由 session_index 补种；自动 title 与其余元数据可由 rollout 回填（`state/src/extract.rs:L191-L200`）。反向扫描器是读路径优化，非缓存 | 无格式版本门：`cli_version` 可记不可比；`history_mode` 是离散模式门，未知模式读时拒绝；另有文件名身份契约（时间戳 + 双 ID） | 写侧按 `Legacy` 策略持久化旧会话；读侧过模式门（已知模式放行、未知模式拒绝）；压缩变体在解析层入口吸收 |

> **表 2**：三系统的四个维度逐列对照——契约分别落在文档定义、文件名与离散模式上，位置不同，读回的门与降级行为随之不同。[E-01/E-02/E-03/E-10；E-05/E-06/E-11/E-13；E-07/E-08/E-09/E-12/E-14/E-16]

## §2 Pi 的文档版本门是双向的：新于定义拒绝读取，旧于定义没有 migrate 也拒绝

Pi 的 durable 包把「文档」作为会话状态的基本单位，每个文档定义携带版本号。打开 harness 不会扫描普通文档，版本判定发生在首次事务访问该文档时（`spec.md:L1598-L1601`），失败点是「这份文档的类型化读取被拒绝」，不是「会话打不开」。先给「门」一个本文定义：读路径上对输入格式做判定的那一步——决定这份数据读不读、以什么粒度失败；版本号只是其中一种实现方式，§4 的字段校验与 §5 的离散模式占据同一个函数位置。

```ts
// badlogic/pi-mono @ 1402973: packages/durable/src/documents.ts:L179-L190
export function checkRecordVersion(
	definition: AnyDocDefinition,
	record: DocumentCreate | DocumentRecord,
	version: number,
): void {
	// 方向一：落盘版本新于当前定义，直接拒绝类型化读取，放弃向前兼容
	if (version > definition.version) {
		throw new Error(`Document ${record.id} (${record.kind}) has newer version ${version} than ${definition.version}`);
	}
	// 方向二：落盘版本旧于当前定义但未声明 migrate，显式拒绝加载
	if (version < definition.version && definition.migrate === undefined) {
		throw new Error(`Document ${record.id} (${record.kind}) requires migration from version ${version}`);
	}
}
```

![图 1 · 文档版本门判定](/images/agent-session-log-version-contract-fig-1.svg)

> **图 1**：两条错误消息就是这道门的兼容性 API——「读未来」给出落盘与定义双方版本，「要迁移」只给落盘版本。[E-01][E-02]

### 拒绝式设计把可用性押在错误消息上

两个分支各挡一个方向，共同点是显式失败：代码旧于数据时直接抛错，不猜、不忽略、不静默降级；数据旧于代码而定义没给 `migrate` 时拒绝加载，迁移成为显式收费的契约项——实现者要么写迁移，要么明确承认这个旧版本不受支持。[E-01]

两条消息共用 `Document ${record.id} (${record.kind})` 前缀，先交代哪份文档、什么类型，再交代方向——排查所需的状态在失败点就地固化，不必回翻源码。

读到报错的人由此能分清是升级方向错了还是忘了写迁移。文档版本门的价值一半在拦截，一半在拦截时的表述；拒绝式设计的可用性下限由错误消息决定。

### 迁移只在内存，提交才落盘

门之后的处理同样有结构。加载成功的文档进入事务缓存时带着两个版本号：`storedVersion`（落盘版本）与 `valueVersion`（内存中当前形状的版本），注释写明 "older while the tracked value is migrated only in memory"——迁移发生在内存，落盘数据保持原样，直到下一次提交。[E-02]

版本相等时 `materializeDocumentValue` 直接返回原值，不校验未知键（`documents.ts:L198-L208`）——这与 §4 OpenHands 的 `extra="forbid"` 正好相反。

「迁移在内存」这个选择值得多想一步：为什么不直接把旧数据重写成新格式落回去？理由有三：

- **写放大**：一个旧会话里可能有大量文档，打开即全量重写会把「读」变成「写」，只读浏览也要承担落盘风险；
- **失败中断**：迁移中途崩溃会留下半迁移状态，恰好是 append-only 想消灭的东西；
- **多版本并存**：磁盘上同时存在多个版本的会话时，访问时迁移让每份文件保持自己的版本，代码统一在内存里看最新形状。

版本变化提交时落 base、普通变更落 delta："A version change stores a base even without operations; otherwise only a change stores a delta"——base 是「迁移后的新真相」，delta 是相对它的增量；迁移后的第一次提交把它写成当前版本 base，当前读路径从此以新 base 起算。[E-02]

可回溯的历史不被改写——规格原文 "Rewindable history is not rewritten. Current and historical reconstructed values are migrated after replay."（`spec.md:L1612-L1613`）：旧字节仍在盘上，重放到旧时点的值在内存迁移。迁移的产物是新一轮追加，源数据不被改写，这个形状让迁移本身也服从 append-only 的崩溃语义，迁移失败不会污染源数据。

这层保护只覆盖「迁移回调失败」，不覆盖「迁移回调写错」。`migrate()` 的规格契约是纯函数、返回完整的当前版本值（`spec.md:L1587-L1621`）——保证的是回调抛错时一个字节都不落盘，不是字段守恒，也不是映射确定。规格原句 "One migration callback handles every supported older version."——迁移链的长度是版本下限的函数，不是一个版本一份实现。

若某个 `migrate` 丢字段或带入非确定性，下一次 `tx.doc()` 提交会按版本变化路径把迁移结果写成当前版本 base（`transaction.ts:L1016-L1024`）：写坏的是当前头，读取时的错误升级为写时固化；但历史字节仍在，可用 golden 旧值复核并追加修正 base。

防御只能落在定义处——为每个受支持的 `fromVersion` 保存一份 golden 旧值，对 `migrate` 做字段守恒测试；并把不再支持的版本显式写成版本下限，让迁移链长度成为可评审的预算。

### 规格与测试把判定钉死

这套机制有规格文档背书，不只活在实现里。规格 `packages/durable/docs/spec.md` 的 §3.6 把迁移写成一张可枚举的判定表：stored 与定义版本相等直接用值，小于则调 `migrate`，大于则拒绝，无 `migrate` 时连旧版本一起拒绝；并规定迁移按访问驱动（Harness 启动不扫描普通文档）、只读访问只在内存迁移不落盘、版本变化后的第一次 `tx.doc()` 提交必须写当前版本 base。[E-02]

测试面把同一批不变量再钉一遍。`packages/durable/test/` 下有 68 个测试文件（按文件名计数，命令见 E-04），本文按五类路径挑出代表：取消屏障、代次恢复（跑在 node:sqlite 上核对真实落盘）、存储失败（用继承内存后端的 `ControlledStorage` 注入提交失败）、迁移与 checkpoint、嵌套工具重启；具体文件名见 E-04。

对比常见的「迁移写在升级脚本里、测试覆盖全凭自觉」，这里的取向是把迁移当成会话层 API 的一部分：`migrate` 是文档定义的字段（`documents.ts:L85-L88`），与 `version` 一起在定义处声明。谁升级 `definition.version`，谁就要在同一处补 `migrate`——把「忘记写迁移」从运行时事故变成代码评审里可见的缺口。

门只在 `definition.version` 主动升级时触发，所以它防不了另一种静默失效：字段语义变了却忘记 bump，旧值原样直通，新旧读者都不报错。这是版本门的经典前提，也是「兼容性移到数据层」的隐含代价——门只覆盖声明过的那一层；声明之外的语义漂移，与 OpenHands 的无版本门、Codex 的无格式版本门一样没有机制兜底。表 8 的「Pi 不升版本原值直通」说的就是这条路径。

## §3 存储层自己还有一道门：FORMAT_VERSION 不匹配直接判损坏

文档版本门之上，Pi 的 JSONL 存储后端还有一道独立的存储格式门。`main.jsonl` 的每条 commit 记录都带格式版本号：

```ts
// badlogic/pi-mono @ 1402973: packages/durable/src/storage/jsonl/storage.ts:L29-L31,L43-L48,L175-L192（节选）
const FORMAT_VERSION = 1; // 存储层格式门版本号，逐条记录携带
const MAIN_FILE = "main.jsonl";
const RECLAIM_SUFFIX = ".reclaim";

type MainMarker = {
	readonly format: typeof FORMAT_VERSION;
	readonly type: "commit";
	readonly seq: Seq;
	readonly writes: readonly MainOperation[];
};

const parseMainMarker = (text: string, line: number): MainMarker => {
	const description = `${MAIN_FILE} line ${line}`;
	const value = parseJson(text, description);
	if (
		!isObject(value) ||
		value.format !== FORMAT_VERSION || // 格式版本不匹配即与损坏共用同一出口
		value.type !== "commit" ||
		!isSafeInteger(value.seq) ||
		value.seq < 1 ||
		!Array.isArray(value.writes)
	) {
		throw new JsonlCorruptionError(`Invalid commit marker in ${description}`);
	}
```

加载时任何一条 commit marker 的 `format` 不等于 `FORMAT_VERSION`，整个文件按损坏处理，抛 `JsonlCorruptionError` 并标注出错行——sidecar 文件同样检查（`storage.ts:L208-L219`）。写入侧每条记录都带 `format: FORMAT_VERSION`（L395、L443），版本随每条记录携带，不集中在文件头。[E-03]

「逐记录携带版本」对比「文件头声明版本」确有一个 append-only 特有的理由，但它的价值不在共存，而在检出位置：文件头也可以保持稳定、只声明最低版本，但那样格式的检出点停在文件开头，旧文件里混入的新记录要到解析时才暴露；把版本放到每条记录上，检出点前移到每一条记录解析处，这才是 append-only 布局下的增量。

代价是当前实现对「我不认识的版本」与「损坏」共用同一条出口：任何一条记录 `format` 不符即抛 `JsonlCorruptionError`（L175-L192），整文件拒读。`Invalid commit marker` 里包裹的可能是未来版本，也可能是翻转的字节，错误串本身不区分——这是保守的选择，宁可把「更新」误报为「损坏」，也不放行一条读不懂的记录。行号 `line N` 是第二个好处：在当前写入路径下，append-only 文件的第几行就是第几条提交，损坏定位不需要额外的索引。

append-only 的代价在物理层不会消失，只会换位置。主日志 `main.jsonl` 只增不改写——实现只在启动恢复时通过 `readLines` 截掉一行没写完的撕裂尾行，已有内容不重写；真正被重写的是文档与任务的 sidecar 文件，其回收机制与成本放在 §6 的成本账里讲。[E-03]

启动时的 `recover` 按固定顺序走，五步各管一摊：

1. 读 `main.jsonl` 并逐条校验 commit marker——撕裂尾行在这一步被截掉，seq 必须严格递增；
2. 列目录，删除孤儿 `.reclaim` 文件；
3. 解析全部 sidecar，按 `(seq, ordinal)` 校验文件内顺序；
4. 把主日志逐条重放进内存后端——每条 sidecar 记录都要与主日志对上，缺失即判损坏；例外是终态任务的 sidecar 与 recover 中判定为可回收（`reclaimed`，由退役集合与最新 base 位次算出的局部布尔量）的文档 sidecar，这两类允许缺失（`storage.ts:L647-L679`）；
5. 截掉 sidecar 中未获确认的尾部，并按最新 base 重写回收 sidecar。[E-03]

回收被注释定性为 "retryable best-effort maintenance"，理由是「marker 已经发布过这个状态」：这个理由只覆盖回收动作本身。已发布的内容被回收掉，不改变已提交的语义，所以动作失败可以重试，重试也不产生新的提交语义。

但 sidecar 不是主日志的缓存。主日志的 commit marker 记录提交序号与写操作列表；文档的 base/delta 与未终态任务的内容写在 sidecar，marker 只带 (id, ordinal)，而 conversation、entry、submission 与终态 task 的写入把值内联在 marker 里（`storage.ts:L36-L41` 的 `MainOperation`、L399-L433 的分流）。

恢复时 marker 引用的 sidecar 记录必须与主日志对上——终态任务与 `reclaimed` 文档例外（见上）；正常文档的 sidecar 缺失直接抛 `JsonlCorruptionError`（`storage.ts:L767-L780`）。被 sidecar 承载的那部分内容与主日志合起来才是真相；内联在 marker 里的写入则随主日志一起持久。

主日志本身只增不减：本文实读范围内没有对它做原地压缩的路径，增长如何治理（归档或换文件）不在核证范围——append-only 同样要维护，只是把维护从覆盖写挪到了回收。

### 两道门叠加后，行为分成两层

两道门叠加后，行为分成两层。文档版本门处理「同一种格式内的演进」：定义加了字段、语义变了，靠 `migrate` 搭桥；存储格式门处理「物理布局的更换」：换布局或格式大改时，旧文件归入「本后端根本不认」一档，迁移路径不覆盖它。

durable 同时提供 jsonl 与 sqlite 两个后端（`storage/` 下 `jsonl/`、`sqlite/`、`memory.ts` 共享同一 `Storage` 接口），后端切换意味着换一套读回路径，不在旧后端上做兼容 shim。[E-10]

这与数据库社区「dump/restore 而非原地升级」的取向同源：物理格式是后端的私有事务，逻辑版本才是跨版本契约。

多后端共享接口还有一个测试红利。§2 提到的取消屏障测试（`harness-cancellation-barrier.test.ts`）用 `HoldMarks` 继承内存后端，专门扣住中止标记的提交来观察级联行为；`harness-storage-failure.test.ts` 用 `ControlledStorage`（同样继承内存后端，`session-support.ts:L37`）注入提交与扫描失败。

`harness-generation-recovery.test.ts` 才跑在 node:sqlite 上核对真实落盘。内存后端在这里的角色是「可注入故障的存储」基座。[E-04]

判定由两层存储共同检验：逻辑不变量跑在内存后端，持久化语义跑在真实后端。规格文档写判定，测试文件把判定跑在两种后端上——采用者可以照着这批测试的形状给自己的存储列验收清单：取消屏障、存储失败、撕裂尾行、代次恢复，缺哪一类，哪一类路径就是未验证的。

把这道门与 §2 合起来看，Pi 对「向后读」的回答是分层拒绝：读不了就明说读不了，错误信息带着文件名与行号——「我不认识的格式」从静默误读变成显式事件。静默误读在会话续跑场景里比崩溃危险得多，因为它会用错误的历史去续写正确的未来。

### 拒绝式的两个缺口：门在写之后、错误串不辨方向

拒绝式设计有两个容易被忽视的缺口，恰好在这份实现里都能看到。其一，门在写之后：`readLines` 在读入后会先截掉撕裂尾行（`truncateFile`，L802-L803），解析与格式校验发生在截断之后——旧版本代码打开一个「新格式 + 尾部撕裂」的文件，会先动文件、再报 `Invalid commit marker`。截断只作用于不完整的尾行，但「拒绝式无副作用」的说法要打折。

其二，错误串不辨方向：`Invalid commit marker` 既可能是未来版本也可能是真的损坏；与 §2 那两条带文档 ID 与版本号的错误消息相比，这一层的诊断价值明显更低——至少那里能看出方向。拒绝式并没有消灭「用户看不懂发生了什么」，只是把误读换成了误报。

把两个缺口合成一条最小轨迹：旧二进制打开一个「新格式 + 尾部撕裂」的文件，`readLines` 先截尾（`truncateFile`，L802-L803），`parseMainMarker` 再抛 `Invalid commit marker`（L175-L192）——文件已被改动，错误串却只报「不认识」，未来版本与字节损坏无法区分。只读挂载下第一步就失败，连格式判定都走不到（本文推断）。

把两个缺口放进版本混合期的现场，代价更具体。存储格式门按当前常量逐条校验（L175-L192），只判「认不认」，没有「迁移后认」的路径。当前实现里，「同一文件前半旧格式、后半新格式」不可达：新版本打开旧文件会先在 `recover` 拒绝，走不到追加。可达的混合形态有三种：

- 同一父目录下的不同会话目录各带一份不同 `FORMAT_VERSION` 的 `main.jsonl`，新旧二进制各开各的目录——同一存储根内正常路径走不到并存；
- 未来版本放宽门后对旧文件追加，届时才会出现半旧半新；
- 外部工具或手工写入，绕过门直接改字节。

三种形态下旧代码的读回都只剩拒绝一条路——格式大改必须整文件 dump/restore（建议动作，见表 8 注），append-only 在格式边界上暂停。

真正需要人工兜底的是混合期：新旧二进制并行运行时，谁先打开目录、把它转成了哪种形态，只能靠运行记录还原；截尾又让「被打开过」在文件上留下痕迹却不留证据——丢的那截尾行恰是证明崩溃发生在哪次提交的唯一原始字节。拒绝式守住了不误读，代价是混合期的文件没有自述历史。

## §4 OpenHands 把损坏当成规格：文件名即契约，恢复行为逐条固化

OpenHands 的事件持久化把契约写在文件名正则里：

```python
# OpenHands/software-agent-sdk @ 843a98c: openhands-sdk/openhands/sdk/conversation/persistence_const.py:L4-L10
BASE_STATE = "base_state.json" # 会话基态与 HEAD（leaf_event_id）落盘文件
EVENTS_DIR = "events"          # 逐事件文件目录
# Accept 5+ digits: the writer pads to a 5-digit minimum but does not cap width.
EVENT_NAME_RE = re.compile(
    r"^event-(?P<idx>\d{5,})-(?P<event_id>[0-9a-fA-F\-]{8,})\.json$" # 双键正则：5 位以上序号 + 事件 ID
)
EVENT_FILE_PATTERN = "event-{idx:05d}-{event_id}.json" # 写侧至少补齐 5 位，超 99,999 自然加宽
```

这几行常量是一份完整契约：真相层是 `base_state.json` 加 `events/` 目录下的逐事件文件；文件名携带序号与事件 ID 双键；正则接受 5 位以上宽度，注释写明 "the writer pads to a 5-digit minimum but does not cap width"——作者明确考虑过事件数超过 99,999 的情形。[E-05]

加宽不破坏读回，凭的是扫描把文件名解析成 `(int(idx), event_id)` 再排序（`event_store.py:L474,L486`），顺序来自解析出的整数；`{5,}` 上限开放与整型排序合起来，才让「未来的变更方向」也被写进契约——字典序在这里帮不上忙。

这个容忍本身有版本下限：接受 6 位以上序号是 #3927（commit `1c230d909`，2026-06-30）加宽的结果，此前的读侧只认 5 位，读到加宽名会判不匹配。[E-05][E-11]

### 双键分工：序号管顺序，事件 ID 管身份

双键设计（`idx` 加 `event_id`）各有分工，缺一不可。序号 `idx` 表达顺序：目录扫描把文件名解析成 `(int(idx), event_id)` 后排序即得事件序，无需打开文件。事件 ID 表达身份：事件间的引用（分支、父节点、HEAD）用的是 ID 而不是序号。序号只是目录顺序的解析产物——删除会在序列里留下缺口，恢复规格明确容忍缺口（后文 #6174 即一例）；引用要跨缺口保持稳定，只能落在 ID 上。[E-11]

![图 2 · OpenHands #6174 损坏日志恢复前后对照](/images/agent-session-log-version-contract-fig-2.svg)

> **图 2**：恢复规格把「缺一个文件」从会话打不开改为事件级确定性读回——#6160 的脱敏重写掩码了事件 ID、文件名随之断裂，#6174 记录整段 500 的症状，#6197 把四项修复固化为测试；顺序断裂＝序号缺口致扫描停摆，身份悬空＝叶指针或祖先 ID 无文件可落（本文归类）。[E-06]

两类断裂在故障里同时显形：顺序断裂——丢文件造成序号缺口，扫描在缺口停摆（文档串原文 "the scan stopped at the gap"；「把序号当连续性承诺」是本文对停摆成因的推断）；身份悬空——持久化的叶节点（`base_state.json` 里的 `leaf_event_id`，`state.py:L259`）指向的 ID 在文件丢失后无从落地，每条按 ID 路由的请求都 500。四项修复正好按这两类断裂分工，且只有 HEAD 修复写回基态。[E-06][E-11]

修复的共同点是确定性：同样的损坏永远得到同样的修复结果。一次写回式恢复（HEAD 移动）即是一次数据变更；修复结果不确定的恢复，等于在恢复路径上重新引入覆盖写。

### 损坏是常态输入：恢复行为逐条写进测试文档串

命名之外，更关键的是损坏恢复。同仓库的测试文档串原文如下：

```python
# OpenHands/software-agent-sdk @ 843a98c: tests/sdk/conversation/test_state_damaged_event_log.py:L1-L11
# 损坏恢复规格的测试总纲：定义四项确定性修复（全索引、桥接祖先、移动 HEAD、重建系统提示）
"""A damaged event log must not make a persisted conversation unloadable.

Losing one event file (a partially synced store, an overeager cleanup tool, or
the secret-masking rewrite from #6160) used to strand the whole conversation:
the scan stopped at the gap, the persisted leaf resolved to an unknown id, and
every event route failed with 500 "Unknown event_id" after a restart (#6174).

Now every surviving event is indexed, a lost ancestor is bridged so the branch
keeps its system prompt, a lost HEAD is moved once on load, and a lost system
prompt is re-created as the root of the surviving history.
"""
```

这段文字先承认了故障清单的开放性——"a partially synced store, an overeager cleanup tool, or the secret-masking rewrite from #6160"：半同步的存储、清扫工具误删、一次脱敏重写，都能丢文件。

测试函数（L79-L172）把「损坏」拆成六类输入：

- 缺中间事件；
- 缺叶节点；
- 全丢；
- 缺系统提示；
- 旧日志补写；
- 完好日志加载。每条用例断言的是读回后的可见状态——历史长度、系统提示归属、HEAD 指向，「不抛错」不算通过。规格与测试在这里是同一种文体：先写清每种损坏下会话长什么样，再让代码长成那个样子。[E-06]

这段文字也说明故障不只在读侧。"secret-masking rewrite from #6160" 正是一次脱敏重写改掉了事件 ID，文件名随之断裂——#6160 是故障源。四个编号分属不同对象：#6160 描述脱敏重写会掩码 ID，#6155 是写入侧豁免（让 ID 字段躲过脱敏），#6174 是报出「缺一个事件文件即整段 500」的症状 issue，修复 PR #6197 把恢复行为固化进测试；本文按这四类对象引用，不按编号猜时间线。

本文引用的 OpenHands 编号（#3927、#6155、#6160、#6174、#6197）均由 `evidence-manifest.md` 于 2026-11-30 在 GitHub 核对；本地按 pin 读文件，不复算提交历史。

OpenHands 在写入侧补了防线：事件 ID 类型挂了 `SkipSecretMasking` 豁免——`UnmaskedID = Annotated[str, SkipSecretMasking()]`，注释原文 "A masked event id breaks the event file name, so the conversation cannot reload."（`openhands-sdk/openhands/sdk/event/types.py:L9-L15`）。

并有专门测试钉住「ID 字段不被脱敏」（`test_secret_registry_id_fields.py`）；OpenHands 对「坏日志」的设防因此分在两侧：写入侧豁免脱敏，读侧按预案恢复。[E-13]

### 与 §2 构成谱系两端：拒绝式与降级式

这与 §2 的取向构成谱系的两端。Pi 的门是拒绝式：不认识的格式宁可不开，把风险压缩到「显式失败」；OpenHands 的规格是降级式：损坏是常态输入，读回路径必须对每种损坏有确定行为。

在损坏这条轴上，差别只在「不认识的输入」是抛错还是按预案降级，选择取决于运维形态：Pi 面向嵌入宿主的库调用（失败以异常形式交给调用方；是否捕获上报由宿主决定）；OpenHands 的取向对应「本地目录由用户直接持有」的运维假设——这是本文据其恢复规格归纳的框架判断——目录里有什么就得读什么。两端在损坏轴上都不让坏数据静默通过——Pi 用显式失败，OpenHands 用确定性的降级。「宁可失败」只是 Pi 的取向，不能推广成损坏轴的共同准则。[E-06][E-01]

换到读回契约轴，OpenHands 的「无文档版本门」是另一种取向——代码里确实没有版本字段与版本比较，但没有任何注释或规格把它写成显式选择，本文按框架判断归类。冷加载路径的注释承认 "persisted events may come from an older code version or be corrupted"，处理方式是重建视图、容忍漂移（`state.py:L718-L721`），不做版本号比对。[E-11]

两个轴要分开记：损坏轴上它不静默；读回契约轴上它没有版本门，但也没有静默丢字段——事件基类写死 `ConfigDict(extra="forbid", frozen=True)`（`event/base.py:L24`），旧代码读到带新字段的事件会触发校验失败，读路径把不可解析的文件替换成保留事件 id 与位置的 `ConversationErrorEvent` stand-in，并打 warning（`event_store.py:L252-L299`）。

读回契约轴上的真实差别落在拒绝的粒度上——「显式 vs 静默」不足以概括：Pi 在文档粒度拒绝类型化读取，OpenHands 在事件粒度降级，Codex 在模式粒度拒绝（§5）。[E-15]

![图 3 · 门在生命周期上的位置：位置决定失败动作](/images/agent-session-log-version-contract-fig-3.svg)

> **图 3**：三家的门落在生命周期不同位置，位置决定失败动作（拒绝、降级或跳过）；「门在哪」（本图）与「门归哪条轴」（表 3）是两把尺子。[E-01][E-02][E-03][E-06][E-08][E-11][E-12][E-15][E-16]

把两轴上的行为并排列出来：

| 系统 | 读回契约轴：三种门对旧输入给出确定行为 | 损坏轴：文件缺失或记录解析失败 |
| --- | --- | --- |
| Pi | 双向拒读：新于定义拒绝类型化读取，旧于定义无 `migrate` 拒绝（§2） | `FORMAT_VERSION` 逐记录校验，不匹配判损坏并拒绝（§3） |
| OpenHands | 无版本门：加载期容忍版本漂移，字段校验在事件粒度降级（§4） | 四项确定性修复；加载期只有 HEAD 修复写回基态，系统提示重建在续跑初始化写事件文件（§4） |
| Codex | 无格式版本号可比对；未知 `history_mode` 读时显式拒绝（§5） | 损坏行打日志后跳过，`parse_errors` 在回填路径计数（§5） |

> **表 3**：三系统在两轴上的行为并排——OpenHands 该轴无版本门、靠字段校验在事件粒度降级，Codex 损坏轴保全其余、缺口在恢复路径静默而在回填指标留痕。[E-01][E-02][E-03][E-06][E-08][E-11][E-12][E-15][E-16]

三种门不可通约：Pi 比较文档定义版本号的大小，OpenHands 靠事件基类的字段校验拒绝未知形状，Codex 靠离散的 `history_mode` 与文件名身份决定走哪条路径。它们没有共同的版本语义，也没有可换算的严格程度；能并排，只因为占据同一个函数位置——读路径上对旧输入给出确定行为（放行、迁移、降级或拒绝）。把它们当成同一种「版本门」去排名，是范畴错误。

把这套分类学放到经典 schema 演进旁边，本文多走的三步是：会话日志没有集中的迁移窗口，不存在「发布日把所有旧数据重写一遍」的时机，迁移只能挂在读路径上；真相分挂事件与基态两个载体，Pi 的文档门与存储格式门因此叠了两层（§2、§3）；回滚后的旧二进制仍在读路径上，门的错误方向本身成了兼容性 API 的一部分。expand-contract 与事件版本化多假定写侧可控、有调度窗口，会话存储两条都不成立。

降级式还有一处容易被低估的成本：修复行为本身成为契约后，它也进入了兼容性承诺的范围。四个修复动作一旦固化，「同样的损坏得到同样的修复」就成了用户可依赖的语义——下一次重写加载器的人不能悄悄改变桥接策略，否则同一个目录在新版本下恢复出不同的历史，用户看到的就是「更新把我的会话改坏了」。

OpenHands 为此多付一笔写代价：`_repair_missing_leaf` 返回 true 时（只有丢失 HEAD 这一类修复会触发），加载路径会立刻 `_save_base_state`（`state.py:L716-L726`）——加载路径中这是唯一写回基态的修复。

系统提示重建不在加载路径上：它发生在续跑初始化阶段，`_init_state`（封装生产入口 `Agent.init_state` 的内部/测试初始化辅助）经 `append_event` 把重建的提示写成新事件文件（原 id 不变，`test_state_damaged_event_log.py:L129-L148`）——那也是写，只是写事件流，不是基态。

无论是 HEAD 修复写基态，还是系统提示重建写事件文件，「降级式」都不再是纯内存修复：只读挂载下加载与续跑初始化都会因写路径失败（本文由 `_save_base_state` 与 `append_event` 的写路径推断，未在只读挂载下实测），共享目录与多进程读者之间则多出一次写竞态。

拒绝式的负担更小但非零：它承诺「读不了就报错」，但存储层格式门的 `Invalid commit marker` 不带版本方向（文档门的错误消息带方向），用户仍要自己判断是升级错了还是文件坏了。这是两种取向的隐含代价差：降级式把一部分 API 稳定性预算花在恢复语义上，采用前要先给这部分预算定价。[E-11]

## §5 Codex 的 rollout：文件名可往返解析，旧模式走独立的 Legacy 策略

本节只回答 Codex 的读回契约：文件名与文件内部各有一道判定，日志外的状态由索引兜底。

Codex 的会话持久化单位是 rollout 文件，命名由专门的模块负责：

```rust
// openai/codex @ 42248f5: codex-rs/rollout/src/rollout_file_name.rs:L39-L60
    pub(crate) fn parse(name: &str) -> Option<Self> {
        let name = compression::parse_rollout_file_name(name)?; // 入口先剥离可选 .zst 后缀并校验 .jsonl
        let core = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
        let timestamp = core.get(..19)?; // 固定 19 字符 UTC 时间戳
        if core.get(19..20)? != "-" {
            return None;
        }
        let ids = core.get(20..)?;
        // 回滚线程在 thread_id 后追加 _rollout_id；普通线程两者相同
        let (thread_id, rollout_id) = ids.split_once('_').unwrap_or((ids, ids));
        let thread_id = ThreadId::from_string(thread_id).ok()?;
        let rollout_id = RolloutId::from_string(rollout_id).ok()?;
        let format: &[FormatItem] =
            format_description!("[year]-[month]-[day]T[hour]-[minute]-[second]");
        let timestamp = PrimitiveDateTime::parse(timestamp, format)
            .ok()?
            .assume_utc();
        Some(Self {
            timestamp,
            thread_id,
            rollout_id,
        })
    }
```

### parse 与 render 在规范名上互为逆运算

`parse` 与 `render`（L62-L74）在规范形态上互为逆运算：`render` 产出 `rollout-{timestamp}-{thread_id}.jsonl`，回滚线程在 thread ID 后追加 `_` 加独立 rollout ID——注释写明 "Filenames for reverted threads append an underscore and a distinct rollout ID after the stable thread ID"。[E-07]

这里的双 ID（thread_id + rollout_id）与 §4 的双键（idx + event_id）分工不同：双 ID 区分同一线程的多份不可变文件，双键在单份日志内部区分位置与身份。

压缩变体在 parse 入口就被 `compression::parse_rollout_file_name` 兼容掉：先剥 `.zst` 再要求 `.jsonl`（`compression.rs:L1359-L1366`）。所以「往返」对规范名成立，对压缩名是单向解析——文件名读得进，`render` 不会重新产出 `.zst` 后缀；「文件名变了」这种物理变更被吸收在解析层，不向上传播。

![图 4 · Codex rollout 文件名：parse/render 往返与两道独立的门](/images/agent-session-log-version-contract-fig-4.svg)

> **图 4**：文件名门的失效模式是丢可见性，不是丢数据；`.zst` 只进解析入口、`render` 不产出，指的是 parse/render 命名往返，压缩由独立的写后 worker 施加。[E-07][E-08][E-12][E-18]

文件名做成可往返解析的类型，等价于给磁盘布局加了一层 schema：任何代码要改文件名，都得同时改 `parse` 与 `render` 两个函数；编译器只能保证两处的类型与字段形状对得上，往返语义本身靠测试与评审钉住。

可往返解析在运维上还有一层红利：文件名本身可查询。

- 时间戳前缀让「按时间列出会话」变成目录排序，不打开任何文件；
- thread ID 内嵌让「按线程找会话」变成文件名匹配，不用全量扫描内容；
- 回滚线程的双 ID 让「稳定线程 + 多次回滚变体」直接从文件名区分——同一线程回滚多次，rollout ID 每次不同，稳定 ID 不变。

这些都是零成本的读路径优化，前提是命名契约严格；命名层一旦失守（比如手工改名），查询路径全部失效——代码路径上的构造与解析受类型约束，磁盘上的外部改名仍是类型保护不到的失效面。

时间戳键还有版本契约上的用处：新旧会话在目录里自动分代，「最近一次会话」的定位不随内容格式变化——外层契约越稳定，里层演进越自由。

### 旧模式走独立策略：写侧过滤与读侧模式门

旧会话的持久化在策略层有独立分支。rollout 按 `ThreadHistoryMode` 分档，写侧对 `Legacy` 模式走独立过滤：L142 注释原文 "Only persist these legacy events when the thread's history mode is Legacy"，`persisted_item_completed_event` 的 Legacy 分支只保留没有无损原始 ResponseItem 的项（L239-L240）。[E-08]

读侧还有一道显式的模式门：读循环在解析到会话自身的 SessionMeta 之前调用 `reject_unknown_thread_history_mode`（`recorder.rs:L1191`），未知 `history_mode` 直接报 `invalid session metadata history_mode`（L1296-L1309）。[E-12]

SessionMeta 里记着 `cli_version`（`protocol.rs:L3550`）、`history_mode`（L3582）与可选的 `multi_agent_version`（L3593）——写入时记下版本，但本文核到的读回路径（`recorder.rs`、`state_db.rs`、`metadata.rs`、`session_index.rs`）未以它为门。

能当门用的只有 `history_mode` 这个离散模式。这是「记录版本」与「文档版本门」的区别：前者是审计线索，后者才决定读不读。[E-14]

写侧按旧策略持久化旧会话；新会话是否走 Paginated 由调用方显式请求——`ThreadHistoryMode` 的 `#[default]` 是 `Legacy`（`protocol.rs:L979-L983`），TUI 的 app-server 路径对非临时线程显式传 `ThreadHistoryMode::Paginated`（`app_server_session.rs:L2766`），未传 mode 的嵌入客户端仍落回 Legacy。读侧过模式门——已知模式放行，未知模式拒绝。

「不混写」这个约束比看起来重要。混写意味着同一条流里新旧事件交错，读取路径必须逐条判别格式，任何一条判错就是静默误读；并存意味着判别发生在文件或会话粒度，一次判定覆盖整段历史，判错面从「每条记录」缩小到「每个会话」。

冻结并存也不是免费：两套策略长期并存，任何触及事件过滤的改动都要在两档模式下各验证一遍，旧代码路径不会因为「只是兼容」而停止维护。换来的同样具体：rollout 以原始记录为价值，旧格式记录本身就是当时的真实输入输出，与审计留痕的逻辑一致——目标可读性与可回放性，迁移只是副产物。

默认关闭不等于不存在。同一 pin 内有三个部件：

- **feature gate**：`Feature::BackgroundPaginatedRolloutMigration`（`features/src/lib.rs:L1494-L1497`，`Stage::UnderDevelopment`、`default_enabled = false`）；
- **迁移流水线**：feature 打开且 state_db 存在时，startup 派生后台任务调用 `migrate_rollouts_on_startup`（`core/src/thread_store_builder.rs:L65-L87`；app-server 也可在运行时开启，`config_processor.rs:L372-L395`），把 Legacy rollout 规范化成 staged JSONL、投影进 SQLite、校验投影、再原子替换原路径；
- **锁与续跑**：迁移先取维护锁与写者锁；staged 迁移的中断续跑靠 `.pending` journal（`thread-store/src/local/rollout_migration.rs:L1-L10`、`rollout_migration/startup.rs:L1-L10`）；维护锁与压缩 worker 共用——两者都以 rename 覆盖原 rollout 路径（`rollout/src/maintenance.rs:L1-L6`）。中断时留下原 rollout 或可恢复的 Paginated rollout。

所以准确的分类是「默认冻结并存 + 两个迁移入口」：默认配置下旧文件不被改写；feature 打开且 state_db 存在时，后台任务只重写 eligible 的 Legacy rollout，busy 与 ordinary failed 的留待后续启动重试或手动迁移，中断恢复靠 `.pending` journal。

另一条入口是用户显式 `codex migrate-rollouts`（默认 dry-run，`--apply` 才发布），不受 feature gate 约束。代价是 maintenance lock 竞争与 journal 恢复路径。

### 损坏行跳过而不阻断：缺口在恢复路径静默、在回填路径有指标

Codex 对损坏记录的处理要单独记一笔：

- **读侧跳过**：读循环解析 rollout 行时，JSON 解析失败的项打 `warn!`、`parse_errors += 1` 后 `continue`；解码失败的项打 `trace!`、`parse_errors += 1` 后跳过（`recorder.rs:L1175-L1200`，解码分支在 L1195-L1199）；
- **恢复入口丢弃计数**：`load_rollout_items` 把两类损坏累计的 `parse_errors` 随 items 一起返回（L1223），但恢复入口的调用处用 `_parse_errors` 接收、随即丢弃（L1229）——恢复路径本身不向上报告；
- **回填路径有指标**：metadata/backfill 路径把 `parse_errors` 放进 `ExtractionOutcome`（`metadata.rs:L189`），`backfill_sessions` 在 `parse_errors > 0` 且传入 metric client 时向 `DB_ERROR_METRIC` 计数（`metadata.rs:L310-L317`）。

损坏行不阻塞整段会话的加载，缺口在恢复路径静默、在元数据回填路径有指标。[E-12][E-16]

### 索引承载日志外的状态：state_db、session_index 与写者互斥

这个模块的状态按「rollout 能否重建」切三层，分工见表 4：事件内容可重放，元数据与自动 title 可回填，只有选中的 rollout 与保存名不可重建。[E-09][E-14]

crate 结构对应这个分工：`rollout_file_name.rs` 管命名，`compression/` 管物理变体，`reverse_jsonl_scanner.rs` 提供尾部反向 JSONL 扫描器（`session_index.rs` 用它从索引尾部取最近名字，L197-L211），`state_db.rs` 与 `session_index.rs` 是查询索引，`writer_lock.rs` 管写者互斥。[E-09]

「选中哪份 rollout」的注释把原因写得很直白：文件系统修复 "must not change an existing row's selected rollout path"，因为 `thread/revert` 之后同一线程可能有多份不可变 rollout，扫描无法知道 SQLite 选中的是哪一份（L562-L564）。

线程名分两层：自动 title 由 rollout 派生——`threads.title` 为空时取剥去包装前缀后的整条消息（`state/src/extract.rs:L191-L200`），DB 缺行时可重算。

保存名是日志外状态，按模式存于 `threads.name`（Paginated）或 `threads.title`（Legacy，占位标题回退索引），`prefer_existing_explicit_title` 让显式改名在重建时存活（`thread_metadata.rs:L227-L242`、`state_db.rs:L577-L585`）。[E-14]

`session_index.jsonl` 是 append-only 名称索引（最近一条胜出，L1-L2、L33-L34）；Paginated 下 SQLite 名覆盖索引名（`read_thread.rs:L974-L1024`）。[E-14] 所以「真相在 jsonl」的边界是：事件内容与派生元数据可由 rollout 重建，日志外状态只剩选中的 rollout 与保存名——后者在 DB 缺行时从索引补种，只有索引与 DB 同时缺失才不可重建。[E-14]

命名契约的稳定性有前提：同一线程的写者互斥，两个进程不会交错追加。`writer_lock.rs` 里第二个写者拿锁得到 `WouldBlock`，报错原文 "thread {thread_id} already has an active writer"（L80-L83）；跨进程协调锁最多等 30 秒（L140），超时报另一个 Codex 进程可能挂起（L144-L151），陈旧锁在探测确认无活跃写者后由 `remove_stale_thread_locks` 删除（L158）。[E-09]

互斥是「行即提交」与反向扫描尾部假设成立的前提；代价是多客户端场景要先解决线程所有权，锁等待与陈旧锁清理成为新的故障面。

| 层 | 存什么 | 与日志的关系 |
| --- | --- | --- |
| rollout 文件 | 事件内容：原始 ResponseItem、SessionMeta、工具调用与结果 | 真相：事件从这里重放 |
| state_db（SQLite `threads`） | 线程元数据行：`rollout_path`、`cwd`、`tokens_used` 等；保存名也在这里——Paginated 存 `threads.name`（0041 迁移加列），Legacy 存 `threads.title`（占位标题回退索引）；自动 title 可由 rollout 派生 | 缺行时其余元数据与自动 title 可由 rollout 回填；「选中的 rollout」与保存名不能 |
| session_index.jsonl | 保存名索引（append-only，最近一条胜出）：Legacy 的读回退与 DB 缺行补种 | 日志外状态：DB 行存在时以 DB 为准；索引坏了且 DB 行也缺失时，保存名才不可重建 |
| 反向扫描器 | 不存数据，从索引尾部读取 | 纯读路径优化 |

> **表 4**：Codex 持久化层的分工——只有 rollout 是事件内容的真相；其余元数据与自动 title 可由 rollout 回填，日志外状态只剩「选中哪份 rollout」与保存名（按模式存于 `threads.name` / `threads.title`）。[E-09][E-14][E-16]

## §6 落盘布局与迁移取向先定价，双写缺的是消费层

本节只回答三件事：布局定价 → 迁移取向（双写仅作对照） → 变更类型与边界。

### 落盘布局的定价：爆炸半径、扫描成本与提交边界

迁移取向决定旧数据怎么变新，落盘布局决定一份数据坏掉时谁会跟着遭殃；布局事后更换的代价高于换迁移策略，更值得在选型时定价。三个实现的布局与代价：

| 布局（代表） | 提交单元与原子边界 | 单点损坏的爆炸半径 | 扫描成本 | 回收成本 |
| --- | --- | --- | --- | --- |
| 主日志 + sidecar（Pi JSONL 后端） | 主日志一条 commit marker 定义提交；文档 base/delta 与未终态任务内容在 sidecar，conversation/entry/submission 与终态 task 值内联在 marker——提交点与部分内容分属两个文件 | 正常文档缺 sidecar 即 `JsonlCorruptionError`（L767-L780）；撕裂尾行截断后可恢复 | recover 全量重放 main.jsonl，O(记录数)，再列目录核对 sidecar；行号即 seq，定位不需索引 | 回收挂在提交路径上（`storage.ts:L451-L533`：规划 L451-L494、替换 L517-L533），无独立调度（下文成本账第 3 项） |
| 逐事件文件（OpenHands） | 单个事件文件即提交单元；文件名 `(idx, event_id)` 双键定位 | 单文件丢失局部化：四项确定性修复兜底，序号缺口不阻断加载；#6160 的脱敏重写曾同时破坏文件名与 ID，写入侧豁免（#6155）后闭合 | 目录扫描 + 按 `(int(idx), event_id)` 排序，O(文件数)，无需读内容即可定序 | 核证范围内未见回收或压缩路径：事件文件只增不减，删除就是缺口的来源 |
| 单文件 JSONL（Codex rollout） | 一行即提交，行序即提交序；写者互斥保证两个进程不交错追加 | 坏行跳过、会话可加载，缺口在恢复路径静默、在回填路径有指标（§5）；文件级损坏则整段不可读 | 正向全扫 O(行数)；线程名查询走反向扫描器从索引尾部取（`session_index.rs`），属读路径优化 | 压缩 worker 把冷 rollout 压成 `.zst` 后删除原文（`compression.rs:L971`）；解析层透明吸收 `.zst`（L1359-L1366）；无记录级回收 |

> **表 5**：布局先于版本门决定损坏形状——主日志加 sidecar 爆炸半径最大、逐事件文件把损坏局部化、单文件 JSONL 的坏行只能跳过；回收只有 Pi 写进提交路径。[E-03][E-05][E-06][E-07][E-09][E-11][E-12][E-13][E-16]

三列代价无法换算成同一单位：Pi 用「整文件拒绝读取」换「缺失必被检出」；OpenHands 用「目录扫描」换「损坏局部化」；Codex 用「坏行静默」换「写入路径最简」。选型能做的，是把自家故障史放进这张表：过去一年以「文件缺失」为主，逐事件文件或坏行跳过更合适；以「静默误读」为主，逐记录校验更合适。布局一经上线，迁移成本由全部历史数据支付。

### 三种迁移取向与双写的原子性缺口

数据迁移工程里的经典取向有三种（非穷尽）——双写、访问时迁移、冻结并存。命题边界先写清楚：同目录双日志没有原子边界、崩溃即分叉；本文的命题只有一条——双写缺的不止原子性：读路径上消费第二份的层同样缺。Pi 是访问时迁移；Codex 默认冻结并存，另有两条迁移入口；OpenHands 不在这条谱系上——它的加载期修复处理损坏，与格式迁移无关（§4）；双写仅作对照。前提与代价见下表：

| 取向 | 成立前提 | 主要代价 | 三例对应 |
| --- | --- | --- | --- |
| 双写（同目录双日志；另两种形态见正文） | 在线迁移期间新旧读者并存，读侧能容忍双读合流并可对账（expand-contract、CDC、影子表） | 两轨各自独立追加时，一次提交拆成两次追加，无原子边界，崩溃即分叉；影子文件 + 指针、双存储 + 发件箱是另两种形态，各自需要选择层或协调者；回滚后新日志成死轨 | 无对应用例（仅作对照）；三例当前读路径都没有消费第二份的层 |
| 访问时迁移（lazy migration on access） | 迁移成本能按「被打开的旧会话数」摊销；提交时能把迁移结果落盘固化 | 只读浏览者每次冷开都重付迁移；迁移落盘前旧格式留在盘上，提交前等价于冻结并存；写入路径要识别版本变化并强制落 base | Pi：`migrate` 在内存搬形状，首次提交落 base；没被打开过的旧文档永不迁移 |
| 冻结并存（+ feature-gated 后台迁移 + CLI 手动迁移） | 旧格式本身是资产，默认路径不改写旧会话；读侧能按模式选两套策略；可选后台迁移按启动游标处理存量，用户也可显式迁移 | 两套读写策略长期同在，版本下限随模式分支走；后台迁移开启后与压缩共用 maintenance lock，busy 后续重试、ordinary failed 留待手动、staged 中断靠 journal 续跑；CLI 迁移默认 dry-run，`--apply` 才发布 | Codex：默认 `ThreadHistoryMode::Legacy` 冻结并存；`BackgroundPaginatedRolloutMigration`（UnderDevelopment，默认关，需 state_db）提供后台整文件迁移；`codex migrate-rollouts` 提供显式入口 |

> **表 6**：双写按同目录双日志计价，三例未采用、读路径缺消费第二份的层；访问时迁移提交前等价于冻结；Codex 的「默认 Legacy」是 enum 默认，TUI 对非临时线程显式请求 `Paginated`。[E-01][E-02][E-05][E-06][E-08][E-17]

双写的代价按形态拆开：同目录双日志没有原子边界；影子文件 + 指针用一次原子 rename 保住提交，代价是写放大与指针自身的恢复语义；双存储 + 发件箱/2PC 把「写两份」变成可恢复事务，代价是新增协调者。三种形态都需要一个消费第二份的层——选择层、合流规则或协调者，问题于是从「双写能不能原子」变成「读路径上有没有这个层」；前提是在线迁移期间新旧读者并存、读侧能容忍双读合流并可对账。满足这组前提时，双写是最直接的免冻结写入路径，复杂度留在应用层的选择与对账里。

逐一看三个实现（以本文实读为限），缺口各在不同处：

- Pi：`checkRecordVersion` 一次只认一个文档版本，读路径按文档 ID 取整份判定，没有跨文件做选择的层；同目录双日志与影子文件在这里都缺消费方。
- OpenHands：`idx` 是位置，同一 `idx` 出现两份事件会让位置语义二义；排序键能按 `event_id` 定序，但恢复规格不对同位置做裁决（同位置去重行为为本文推断）。影子文件加指针可绕开位置冲突，但事件读取按目录枚举，没有指针概念。
- Codex：state_db 只保存一个 selected rollout path，本身就是「指针」形态的雏形；把第二份 rollout 写进同一目录不会让它被选中，因为选择发生在 state_db。

结论要说得精确：三个实现只说明当前读路径上没有消费第二份日志的层——Pi 缺选择层、OpenHands 缺位置裁决、Codex 的指针只指向一份；它们并没有证明双写不可行。「没有消费方」与「未实现」是两句话：前者是现状，后者是把双写引入任一实现都必须先补的那一层；双写的复杂度只是从写侧移到了这层选择与对账上。

把这一层拆成三种设计，「缺什么」就有了可检验的形状。选择层由一个状态字段决定读哪一轨，失败模式是选择器与两轨不同步：state_db 里那条 selected rollout path 仍指向旧 rollout，而同线程已出现新 rollout——读回旧历史、新事件不可见，且不报错（本文推断的轨迹）。

合流规则按事件 ID 去重合并，失败模式是同一 ID 在两轨内容不同，去重键冲突时静默保留先到的一份，没有裁决者。协调者把两次追加包进可恢复事务或发件箱，失败模式是协调者崩溃留下半写，恢复时无法判定哪一轨是权威；发件箱只有在接收端幂等时才收敛。

落到三个实现，各需补的最小层不同：Pi 需要按文档 ID 与版本跨文件取舍的选择器，OpenHands 需要在同一 `idx` 出现两份时按 `event_id` 裁决或补指针文件，Codex 的 state_db 已是单值指针，只需把候选集扩成多值并写清选择规则（本文推断）。可操作判据只有一问：同一逻辑记录出现两份时，读路径答不答得出「选哪份、依据哪个字段、该字段存在哪」——答不出，就是缺消费层。

访问时迁移与冻结并存也各只在一处兑现。Pi 的迁移费由被打开过的旧会话支付，没被打开的旧文档停在旧版本——提交前与冻结并存等价 [E-01][E-02]。Codex 的默认配置不迁移，「冻结并存」描述的是默认路径而不是「永不迁移」；两条迁移入口的机制、锁与失败语义已在 §5 计价，这里不再展开 [E-08][E-17]。OpenHands 没有格式迁移这一型——目录里的文件不做格式转换，格式约束落在文件名契约上；把它并列进迁移谱系会混轴。[E-05][E-06]

代价账还有五项要单独计价：

| 成本项 | 成立前提 | 代价与失效信号 |
| --- | --- | --- |
| 拒绝式 | 双向门封死「旧代码读新数据」 | 用户想读新数据只能升级代码；版本不同步的团队共享目录时出现「A 能读、B 在类型化访问处报错」。失效信号：支持工单集中在「旧代码读不了新文档」 |
| 访问时迁移 | 迁移在内存、首次提交才落盘 | 只读浏览者每次冷开都重付迁移，成本随「被打开的旧会话数 × 打开次数」摊销。失效信号：旧会话冷开耗时随打开次数不降 |
| 存储增长与回收 | 回收挂在 Pi 的提交路径、无独立调度；每次提交判定三类对象——退役的 current-only 文档（置空删除）、出现新 base 的 current-only 文档（以新 base 重写）、进入终态的任务（置空删除），普通文档出现新 base 不触发；空内容删文件，否则写 `.reclaim` 后原子 rename。[E-03] | 回收太松则陈旧 sidecar 占磁盘，太紧则写放大挤占提交路径；随会话数量与时长单调累积，不随代码版本归零。失效信号：sidecar 体积或提交延迟随会话数单调上升 |
| 迁移链 | 一个 `migrate` 回调覆盖每个受支持的旧版本（按 `fromVersion` 分发） | 版本下限成为长期义务：发布说明声明、测试矩阵移除都要跟着走。失效信号：字段守恒测试与发布清单随版本数增长 |
| 拒绝式的副作用 | 旧二进制 + 新格式 + 撕裂尾行 | 门在写之后：旧代码先截掉撕裂尾行、再报 `Invalid commit marker`（§3），「拒绝式无副作用」要打折。失效信号：文件的尾部字节变少，而错误串只报 marker 不认识、不报截断 |

> **表 7**：五项代价的成立前提与失效信号——本表是判断不是测量，失效信号都可在运维侧观测，用作选型复核点。[E-01][E-02][E-03][E-17]

三个实现朝同一个方向设计——降级后的旧代码不制造它自己读不回的状态——但条件各不相同。Pi 的双向门把「旧代码打开新会话」显式封死：回滚后读不了新数据，代价是读不了而不是误读。Codex 的 Legacy 是当前代码里的默认模式分支；二进制回滚到更早的 Codex 是否同样成立，本文未核验。

OpenHands 这条目标有版本下限：6 位以上序号的容忍是 #3927 之后才有的，回滚到更早的代码仍会判加宽序号的文件不匹配——「下限定宽、上限开放」只保护不早于加宽提交的两侧。三者都把「回滚」当作版本周期内的常规操作来设计；能做到哪一步，取决于读侧对「未来形态」的容忍写进了哪一版代码。

### 五类变更里改字段语义最危险：同名不同义没有物理检查

「格式变更」按 append-only 下的安全性列成五类常见变更账（非穷尽），兼容方向、风险与动作见表 8。其中「序号加宽」在 OpenHands 里是有成本的设计：它由「下限定宽、上限开放」加整型排序换得，缺任一半，加宽都会变成破坏性变更。

| 变更类型 | 兼容方向 | append-only 下的风险 | 需要的动作 | 对应证据 |
| --- | --- | --- | --- | --- |
| 加字段 | 双向：旧读新遇未知键，新读旧缺字段 | Pi 不升版本原值直通，升版本需 `migrate`，否则拒绝；OpenHands `extra="forbid"` 降级为 stand-in；Codex 无格式版本门 | 定义加版本号 + `migrate` 补默认形状（升版本是动作，不是现状） | E-01、E-02、E-14、E-15 |
| 改字段语义 | 双向，且无物理检查可依 | 同名不同义 = 静默误读，最危险 | 文档版本门强制 + 内存迁移 + 提交落 base | E-01、E-02 |
| 删字段 | 双向：旧读新缺字段，新读旧遇未知键 | 取决于旧读者是否要求该字段——旧读新可能静默补默认或报错，新读旧要容忍未知键 | 旧读侧容忍缺字段（默认值或显式拒绝），新读侧保留未知键容忍 | —（判据推演，无直接锚） |
| 序号加宽 | 向前：旧代码读加宽文件名 | 若按名字典序排序会破序；加宽提交之前的旧正则不认加宽名 | 正则「下限定宽、上限开放」+ 扫描解析成 `(int(idx), event_id)` 排序 | E-05、E-11 |
| 换物理格式 | 向后：新后端读旧文件 | 后端不认旧文件 | `FORMAT_VERSION` 门显式拒绝；跨后端转换需自行 dump/restore（建议动作，源码只提供拒绝门） | E-03、E-10 |

> **表 8**：五类变更（非穷尽）里最危险的是改字段语义——同名不同义没有物理检查，只能靠文档版本门前置拦截；「需要的动作」列是补门建议，非源码现状。

### 三条边界分别限定命题范围、fork 语义与运维形态

失效边界有三处要说透：

| 边界 | 覆盖对象 | 说明 / 反转条件 |
| --- | --- | --- |
| 派生断言的范围 | 只指事件内容的重放产物，以三系统当前实现为限；Pi 的 base/delta 在 sidecar，OpenHands 的 `base_state.json` 与事件流分离，Codex 的「选中哪份 rollout」与保存名是日志外状态（自动 title 可由 rollout 派生）[E-14] | 实现把 checkpoint 写成唯一真相（事件流可丢弃）时，命题反转 |
| fork 的不变量 | Pi 在父会话指定 entry 复制文档，同事务禁止对 fork 源写入 [E-10] | 版本契约管时间、fork 管分支，叠加时以 `#rejectForkSourceWrites` 为准 |
| 规模的差异 | 三系统均为本地单机，OpenHands 的降级规格以「目录归用户所有」为前提（§4 注明是框架判断） | 服务端受控存储、目录不允许外部写者时，同一策略会把运维事故伪装成正常读回 |

> **表 9**：三条失效边界各自的覆盖对象与反转条件——前两条限定命题范围，第三条限定运维形态。

把命题写成可证伪式：旧数据读回行为可预期 = 门对旧格式有明确行为（放行、拒绝或事件级降级）∧ 新旧关系已定（迁移、并存或显式不支持）∧ 损坏输入有确定结果（修复、跳过或 stand-in）。

三个合取项任一缺省，读回就落进没人设计过的路径——静默误读或半迁移状态。逐项看答案的形状：第一项 Pi 答「双向拒读」、OpenHands 答「容忍 + 事件级降级」、Codex 答「文件名发现契约 + 未知模式拒绝」；第二项 Pi 答迁移、Codex 答并存、OpenHands 答「不做格式迁移」；第三项三家都答确定性处理。公式要求的是「有答案」，不是「放行」。反例是把 checkpoint 写成唯一真相的实现：事件流可丢弃时命题反转（见表 9 第一行）。

样本的性质也要交代：三个实现不是独立抽样，而是同一类样本——本地、单机、目录有明确单一所有者（OpenHands 由用户直接持有）的 Agent 会话层。它们的共同点（文件即契约、无服务端协调、损坏靠本地扫描发现）部分来自相近的本地单机假设，不能当成行业普遍规律；可以迁移的是三个问题与判据（能不能开、怎么变新、怎么降级），不能直接照搬的是具体形态（文件名契约、base/delta、模式分支）。

反向的失效边界也要交代：append-only 的适用有条件。单轮补全、短命缓存会话、编译器式的临时工作区，生命周期以秒计，事件流的固定成本（逐条序列化、序号管理、崩溃恢复路径）全部白付，覆盖写或纯内存更合适——收益来自「数据活得比代码久」，前提不成立时整套机制都是多余的复杂度。

### 审计别人的会话存储：四步

审计别人的会话存储时，这套框架收敛成四步。

- **第一步，找版本字段**：数据记录与存储格式上有没有版本号。有字段就查它是否随语义变更升级——字段在而从不 bump，门等于不存在；没有就查替代契约——文件名、模式门、解析层容忍。层的缺席本身可以是一个决定，但必须是被写下来的决定。
- **第二步，找门的行为**：版本不匹配时是抛错、迁移还是忽略，行为必须能从代码里一句话说出来；说不出来，就是静默误读的候选。
- **第三步，查迁移调度与 feature gate**：把某个实现归类为「冻结并存」之前，先搜迁移 worker、startup builder、maintenance/journal、experimental feature 列表与 CLI 管理子命令（含 dry-run 开关）。默认关闭的 feature 也是实现的一部分——它决定「并存」是永久策略还是过渡态；只看默认配置，会把「默认不做」误写成「从不做」。
- **第四步，找测试**：门的行为与损坏恢复有没有对应的测试文件。

四步走完，这套存储「三个月后的可读性」就基本清楚；任何一步落空，采用前都要多问一句。

## 总结与重点回溯

格式演进为什么不再是改代码的事，到这里只剩一个综合：兼容性是读路径的属性，不是写路径的属性——append-only 把「读得回」的责任摊到每一份旧记录上。三家对「读不懂」分别选择拒绝（Pi）、按预案降级（OpenHands）、带缺口继续读（Codex）；读回契约轴与损坏轴因此要分开计价，最反直觉的一条仍是 Pi 的双向门。适用边界不变：本地单机会话存储。[E-12][E-15][E-16]

答案可以是拒绝，但必须是写下来的决定：Pi 把拒绝写进错误消息与迁移契约，OpenHands 把降级写进测试文档串，Codex 把模式门写进枚举与解析。没写下来的兼容性承诺，只保证这一次读得回去。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| append-only 把兼容性移到数据层，旧会话读回是第一等问题 | 拐点三前提：恢复、审计、多版本共存；会话仍是一次性产物时覆盖写更便宜 | §1 | 表 1、表 2（本文判断） |
| 文档版本门双向拒读：新于定义拒绝类型化读取，旧于定义无 migrate 拒绝；迁移在内存、落盘保持原样 | 以 Pi durable 当前实现为限；`migrate` 缺席的旧版本按不支持处理是显式决策 | §2 | 图 1 / E-01、E-02 |
| 存储层第二道格式门：FORMAT_VERSION 逐记录校验，不匹配判损坏 | 物理格式更换走 dump/restore 而非原地兼容 | §3 | E-03、E-10 |
| 损坏恢复可以写成规格：每种损坏对应确定读回行为 | OpenHands 面向用户自持目录的运维假设；受控存储场景拒绝式可能更便宜 | §4 | 图 2 / E-05、E-06 |
| 读回契约轴与损坏轴分开计价：同一实现的两种行为可以相反 | 两轴输入不同——旧版本数据 vs 字节损坏；门对前者有方向，对后者只能判「不认」 | §4、§6 | 表 3 / E-01、E-11、E-12、E-15、E-16 |
| rollout 文件名可往返解析；未知 history_mode 拒绝；旧模式默认 Legacy 冻结并存 | 模式门只认离散 history_mode；文件名 parse 失败只丢可见性、不丢数据 | §5 | 图 4、表 4 / E-07、E-08、E-12、E-14、E-17 |
| 真相在事件日志及其基态；可重放的索引与 checkpoint 才是派生缓存 | 只覆盖事件内容；选中 rollout 路径与保存名是日志外状态（自动 title 可由 rollout 派生）；若实现把 checkpoint 写成唯一真相，命题反转 | §5、§6 | 表 2、表 4 / E-07、E-08、E-09、E-14、E-16 |
| 落盘布局先于版本门决定损坏形状；回收成本随布局变 | 布局由实现先行固化，迁移到另一种布局要重算全部历史；三例的回收路径差异大 | §6 | 表 5 / E-03、E-05、E-06、E-09 |
| 迁移取向两型实装（访问时迁移 / 冻结并存；Codex 另有 feature-gated 后台整文件迁移与 CLI 手动迁移；双写仅作对照），回滚目标相同、版本下限不同 | 取向映射依赖各仓库当前实现；运维形态改变时最优取向随之改变 | §6 | 表 6 / E-01、E-05、E-06、E-08、E-17 |

> **表 10**：核心判据、成立前提与证据编号的索引，展开见「正文位置」列。

> 证据编号 E-01…E-18 对应 `evidence-manifest.md` 的条目；出处 commit 与检索日期见该文件。

## 参考资料

- [E-01] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/durable/src/documents.ts:L179-L190`——`checkRecordVersion` 双向拒绝读取；两条错误消息不对称：`has newer version ${version} than ${definition.version}` 带双方版本，`requires migration from version ${version}` 只带落盘版本。
- [E-02] badlogic/pi-mono @ `1402973…`，`packages/durable/src/session/transaction.ts:L88-L96,L595-L599,L1016-L1024` 与 `packages/durable/docs/spec.md:L1587-L1621`——`storedVersion`/`valueVersion` 语义、§3.6 判定表、版本变化落 base。
- [E-03] badlogic/pi-mono @ `1402973…`，`packages/durable/src/storage/jsonl/storage.ts:L29-L31,L36-L41,L43-L48,L175-L192,L208-L219,L395,L399-L433,L443,L647-L679,L767-L780`——`FORMAT_VERSION = 1`、逐记录存储格式门、可缺失 sidecar 分支（终态任务与 `reclaimed` 文档），以及 marker 的写操作分流（L36-L41 `MainOperation`、L399-L433：文档与未终态任务走 sidecar，conversation/entry/submission 与终态 task 内联）、正常文档 sidecar 缺失判损坏（`L767-L780`）。
- [E-04] badlogic/pi-mono @ `1402973…`，`packages/durable/test/`（68 个 `*.test.ts`）——`harness-cancellation-barrier.test.ts`（`HoldMarks extends MemoryStorage`，L23）、`harness-generation-recovery.test.ts`（node:sqlite 实盘核对）、`harness-storage-failure.test.ts`（`ControlledStorage`，`session-support.ts:L37`）、`harness-nested-tools-restart.test.ts`、`session-checkpoints-migrations.test.ts` 等覆盖取消屏障、代次恢复、存储失败、迁移与重启路径。
- [E-05] OpenHands/software-agent-sdk @ `843a98c19068b4d440955a85cfcfb57a206fceb2`，`openhands-sdk/openhands/sdk/conversation/persistence_const.py:L4-L10`——事件文件命名契约与 5 位可加宽正则；接受 6 位以上序号由 #3927（commit `1c230d909`，2026-06-30）加宽。
- [E-06] OpenHands/software-agent-sdk @ `843a98c…`，`tests/sdk/conversation/test_state_damaged_event_log.py:L1-L11,L79-L172`——损坏日志恢复规格（#6160 故障源、#6174 症状 issue、修复 PR #6197）与六个恢复用例。
- [E-07] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/rollout/src/rollout_file_name.rs:L12-L14,L39-L74` 与 `codex-rs/rollout/src/compression.rs:L51,L971,L1359-L1366`——`parse`/`render`（L62-L74）在规范名上互为逆运算；回滚线程在 thread ID 后追加独立 rollout ID（结构体注释 L12-L14）；压缩 worker（`spawn_rollout_compression_worker`，trigger 为 Startup/Rpc）把冷 rollout 压成 `.jsonl.zst` 并在发布成功后删除原文（L971），属物理压缩而非记录级回收；parse 入口先剥 `.zst`（L1359-L1366），`render` 不产出 `.zst`。
- [E-08] openai/codex @ `42248f5…`，`codex-rs/rollout/src/policy.rs:L142,L155-L157,L239-L240`——`ThreadHistoryMode::Legacy` 独立持久化策略。
- [E-09] openai/codex @ `42248f5…`，`codex-rs/rollout/src/writer_lock.rs:L45-L46,L80-L83,L140-L150,L158`、`codex-rs/rollout/src/session_index.rs:L1-L2,L15,L33-L34,L197-L211,L350-L358` 与 `codex-rs/rollout/src/reverse_jsonl_scanner.rs:L22-L33`——写者互斥：`acquire` 对活跃写者返回 `WouldBlock`（L45-L46），错误原文 "thread {thread_id} already has an active writer"（L83），协调锁等 30s（L140）超时报 "timed out waiting for the thread writer coordination lock…"（L150），`remove_stale_thread_locks`（L158）清陈旧锁；`session_index.rs:L15` 导入通用扫描器 `ReverseJsonlScanner`（定义在 `reverse_jsonl_scanner.rs:L14-L33`，只提供尾部反向扫描，不承载契约判断），用它从索引尾部取最近名字（L197-L211、L350-L358），属读路径优化。state_db 与 session_index 的日志外状态见 E-14。
- [E-10] badlogic/pi-mono @ `1402973…`，`packages/durable/src/types.ts:L1168`、`packages/durable/src/storage/memory.ts:L237`、`packages/durable/src/storage/jsonl/storage.ts:L242`、`packages/durable/src/storage/sqlite/storage.ts:L152` 与 `packages/durable/src/session/transaction.ts:L316-L343,L876-L895`——三个后端各自 `implements Storage`（接口定义在 `packages/durable/src/types.ts:L1168`；`Context`/`JsonValue` 类型来自 `@earendil-works/chord`），后端切换即换一套读回路径；fork 复制与 fork 源写保护。
- [E-11] OpenHands/software-agent-sdk @ `843a98c…`，`openhands-sdk/openhands/sdk/conversation/state.py:L394-L414,L716-L726` 与 `openhands-sdk/openhands/sdk/conversation/event_store.py:L459-L486`——`_repair_missing_leaf` 与加载期写回（加载路径中只有 HEAD 修复写基态；系统提示重建在续跑初始化阶段写事件文件，`test_state_damaged_event_log.py:L129-L148`）、冷加载容忍版本漂移、文件名解析成整数排序。
- [E-12] openai/codex @ `42248f5…`，`codex-rs/rollout/src/recorder.rs:L1175-L1200,L1223,L1229,L1296-L1309`——损坏行打日志后跳过（`parse_errors` 在 `get_rollout_history` 调用处被忽略；metadata/backfill 路径的计数见 E-16）；读循环对未知 `history_mode` 的显式拒绝（`invalid session metadata history_mode`）。
- [E-13] OpenHands/software-agent-sdk @ `843a98c…`，`openhands-sdk/openhands/sdk/event/types.py:L9-L15` 与 `tests/sdk/conversation/test_secret_registry_id_fields.py:L1-L7`——事件 ID 以 `UnmaskedID` 豁免脱敏（#6155），写入侧防止文件名被脱敏破坏。
- [E-14] openai/codex @ `42248f5…`，`codex-rs/protocol/src/protocol.rs:L3550,L3582,L3593`、`codex-rs/rollout/src/state_db.rs:L561-L585`、`codex-rs/state/src/extract.rs:L191-L200`、`codex-rs/state/src/model/thread_metadata.rs:L227-L242`、`codex-rs/thread-store/src/local/read_thread.rs:L501-L522,L974-L1024`、`codex-rs/thread-store/src/local/update_thread_metadata.rs:L593-L603`、`codex-rs/thread-store/src/local/helpers.rs:L208-L215,L277-L293`、`codex-rs/rollout/src/session_index.rs:L1-L2,L33-L34`、`codex-rs/state/migrations/0041_threads_name.sql:L1`——SessionMeta 记录 `cli_version`/`history_mode`/`multi_agent_version` 但无格式版本门；state_db 的选中 rollout 路径是日志外状态；线程名分两层：自动 title 在 `threads.title` 为空时由 rollout 首条 user message 派生（`extract.rs:L191-L200`，DB 缺行时可回填），保存名（Paginated 的 `threads.name` 或 Legacy 显式改名）不可由 rollout 重建——归属模式相关：Paginated 读 `threads.name`（0041 加列），Legacy 读 `threads.title`（空标题、派生标题与评审默认标题让位；`prefer_existing_explicit_title` 保住显式改名），session_index 是 append-only 名称索引，作 Legacy 的读回退与 DB 缺行补种（测试 L974-L1024 断言 SQLite 名覆盖陈旧索引名）。
- [E-15] OpenHands/software-agent-sdk @ `843a98c…`，`openhands-sdk/openhands/sdk/event/base.py:L24` 与 `openhands-sdk/openhands/sdk/conversation/event_store.py:L252-L299`——事件基类 `ConfigDict(extra="forbid", frozen=True)`：旧代码读到带新字段的事件触发校验失败；读路径把不可解析文件替换为保留事件 id 与位置的 `ConversationErrorEvent` stand-in 并打 warning。
- [E-16] openai/codex @ `42248f5…`，`codex-rs/rollout/src/metadata.rs:L175-L190,L305-L318` 与 `codex-rs/state/migrations/0001_threads.sql:L1-L19`、`codex-rs/state/migrations/0041_threads_name.sql:L1`——`parse_errors` 进入 `ExtractionOutcome`，`backfill_sessions` 在 `parse_errors > 0` 且有 metric client 时向 `DB_ERROR_METRIC`（stage=backfill_sessions）计数；threads 表列清单（0001：`rollout_path`、`title`、`cwd`、`tokens_used` 等；0041 追加 `name TEXT`）不含事件内容。
- [E-17] openai/codex @ `42248f5…`，`codex-rs/features/src/lib.rs:L1494-L1497`（`BackgroundPaginatedRolloutMigration`：`Stage::UnderDevelopment`、`default_enabled = false`）、`codex-rs/core/src/thread_store_builder.rs:L65-L87`（feature 开启且 state_db 存在时 spawn `migrate_rollouts_on_startup`）、`codex-rs/app-server/src/request_processors/config_processor.rs:L372-L395`（运行时把 feature 打开时触发一次后台迁移）、`codex-rs/thread-store/src/local/rollout_migration.rs:L1-L10`（staged JSONL → SQLite 投影 → 校验 → 原子发布，`.pending` journal 续跑）、`codex-rs/thread-store/src/local/rollout_migration/startup.rs:L1-L10`（SQLite 启动游标、busy 后续重试、ordinary failed 留待手动）、`codex-rs/rollout/src/maintenance.rs:L1-L6`（与压缩共用 process-scoped 非阻塞锁，均以 rename 覆盖 rollout 路径）、`codex-rs/protocol/src/protocol.rs:L979-L983`（`ThreadHistoryMode` 默认 `Legacy`）、`codex-rs/tui/src/app_server_session.rs:L2766`（TUI 对非临时线程显式请求 `Paginated`）、`codex-rs/cli/src/migrate_rollouts.rs:L21-L46,L68-L109` 与 `codex-rs/cli/src/main.rs:L224,L1645-L1651`（`codex migrate-rollouts`：默认 dry-run，`--apply` 发布，不受 feature gate 约束）——Codex 的默认路径是冻结并存；迁移有两个入口：feature-gated 后台整文件迁移（需 state_db）与用户显式 CLI 迁移。
- [E-18] openai/codex @ `42248f5…`，`codex-rs/rollout/src/list_files.rs:L270-L315`、`codex-rs/rollout/src/list.rs:L880-L884`、`codex-rs/rollout/src/metadata.rs:L449-L494`、`codex-rs/thread-store/src/local/read_thread.rs:L154-L161,L221-L262`——文件名门的发现边界：`collect_flat_rollout_files_sync`/`collect_rollout_day_files_sync` 先经 `RolloutFile::from_path` 收候选，再调 `parse_timestamp_uuid_from_filename`（`RolloutFileName::parse`）取 `(timestamp, thread_id)`，`None` 即 `continue`——坏名文件不进入发现/列举结果；metadata 的 `collect_rollout_paths` 只查前缀/后缀，凭内容建 SessionMeta 元数据；按 state_db 路径直读经 `resolve_requested_rollout_path` 只做存在性检查与 plain/`.zst` 变体解析，不解析文件名。
