# Agent 运行时源码深挖 · 博客系列选题池

> 检索日期：2026-11-15 ｜ 方向：Agent 原理 / 源码分析，单点切入、纵深到底
> 规模：6 个系列、71 个候选题目 ｜ 交付：系列主线 + 每题核心问题 + 源码锚点 + 查重结论
> 与上一批的关系：`docs/company-blog-topics-2026-11.md`（系统/数据库/AI Infra 硬核向）保留不动，本文件是独立的 Agent 源码系列，可单独排期。

---

## 0. 这次为什么这样切

你的要求是「点可以很细，但要足够深入」「候选题目多列一些」「整成系列」。所以我没有按「Agent 有哪些能力」来分，而是按**源码里真实存在的模块边界**来分 —— 每个题目都能落到一个具体文件、一个具体 crate、一条具体 SEP。

**查重做了三层**，这决定了哪些方向不能用：

| 层级 | 内容 | 结论 |
| --- | --- | --- |
| 个人博客 524 篇 | `pi-agent/` 33 篇、`coding-agent/` 6 篇、`llm-systems/` 15 篇、`ai-backend-engineering/` 21 篇、`multi-agent/` 6 篇、`google-ax/` 10 篇 | pi 老主线（loop / 三契约 / 双层循环 / abort / compaction / 事件总线 / provider / 扩展 / 会话树 / RPC）**已讲透**；MCP 大主题已有 `llm-09`、`llm-11` |
| 教学课程 38 课 | `/Users/lianghaoyu/teaching/pi-agent-loop/SYLLABUS.md`，锚定 `main@b23741269`，0001–0022 已完成 | 0001–0022 覆盖的细点不宜直接重写；**0023–0038 标「待写」，是可用空白** |
| 外部已发表系列 | quidproquo《pi-mono 深度導讀》17 篇规划（2026-08-31），已发 1 篇 | 架构全景、Agent Loop、Session Tree、Extension、TUI 这些**大题目别人也在写**，要避开 |

**最肥的四块空白**：① pi 1.0 之后新增的包（课程和博客都没覆盖）；② Codex CLI 的 Rust crates（仓库 0 篇）；③ Deep Agents / LangGraph 中间件栈（仓库 0 篇）；④ Claude Agent SDK 的 hooks / 权限确定性层（仓库 0 篇）。

**整条系列的主线**（一句话，建议做成每篇的收束句）：

> **Harness 不是「一个循环」，是一层运行时。** 模型看得见的只有 context；真正决定 Agent 靠不靠谱的，是 context 之外的那些模块 —— 截断、排队、配对、审批、快照、回放、凭据、进程边界。

支撑这个论点的硬事实：Codex `codex-rs/Cargo.toml` 里有 `utils/output-truncation`、`utils/head-tail-buffer`、`utils/stream-parser`、`file-mutation-queue`、`process-hardening`、`secrets`、`network-proxy`、`thread-store`、`rollout`、`worktree`；本机 pi 有 `core/tools/truncate.ts`、`output-accumulator.ts`、`file-mutation-queue.ts`、`output-guard.ts`、`runtime-credentials.ts`、`project-trust.ts`。**两个独立演化的 harness 长出了同名模块** —— 这不是巧合，是运行时化的证据，适合做系列开篇。

---

## 1. 源码锚点与版本（动笔前必读）

| 项目 | 位置 | 版本 / commit | 核实 | 可读性 |
| --- | --- | --- | --- | --- |
| **Pi** | `/Users/lianghaoyu/codes/pi` | HEAD `1402973`，2026-10-18 `fix: chord boundary test…`；11 个包：`agent ai chord codemode coding-agent durable env evals mcp telemetry tui` | 本机实读 | **最高**，可直接读、可改、可跑 `./test.sh` |
| Pi 教学锚点 | 课程 SYLLABUS | `main@b23741269` | **不在这个 clone 里**（`git cat-file -t` 返回不存在） | 行号已漂移，引用旧讲义前须重新核对 |
| Pi 根 `package.json` | 本机 | `version: 0.0.3`（workspace root，不是发布版本） | 本机实读 | 别当成 CLI 版本写进文章 |
| Pi README | <https://github.com/earendil-works/pi> | main，2026-11-15 抓取 | 官方 | 明确写「无内置权限系统」、三种容器化路线 |
| **Codex CLI** | <https://github.com/openai/codex> → `codex-rs/Cargo.toml` | main，2026-11-15 抓取，170+ workspace members | 官方一手 | 需 clone；**crate 名以此文件为准**，二手文章里的路径有出入 |
| **Deep Agents** | <https://github.com/langchain-ai/deepagents> → `libs/` | main，2026-11-15 抓取；目录 `acp code deepagents evals partners talon` + `libs/ARCHITECTURE.md` | 官方一手 | 需 clone；有官方架构文档可对照 |
| **MCP** | <https://blog.modelcontextprotocol.io/posts/2026-07-28/> | `2026-07-28`，David Soria Parra & Den Delimarsky | 官方一手 | 规范 + SEP 编号齐全 |
| **Claude Agent SDK** | `@anthropic-ai/claude-agent-sdk` | 2026 文档 | 第三方指南为主 | **证据边界**：SDK 开源，但它驱动的是闭源 CLI binary；能读的是 SDK 层，agent loop 内部只能黑盒观测 |

> 二手文章（pyshine / zread / googs / alicelabs / claudemap 等）对 Codex crate 路径和 SDK 行为的描述不完全一致。本文件中 Codex 的 crate 名**只采信 `Cargo.toml` 原文**；其余实现细节写作前须回到 clone 核对。

---

## 2. 系列全景与推荐动笔顺序

| 序 | 系列 | 题数 | 一条因果主线 | 为什么排这个位置 |
| --- | --- | --- | --- | --- |
| 一 | **Pi 1.0 之后：本机源码里的新大陆** | 14 | 极简宣言被自己推翻 → harness 开始长出运行时设施 | 源码就在本机，可逐行验证，最快出稿、最不易写空 |
| 二 | **一次工具调用的生命周期**（跨运行时对照） | 12 | 从流式解析到结果回灌，每一步都有模型看不见的纪律 | 承接系列一，把 pi 的发现放到 Codex 旁边对照，形成方法论 |
| 三 | **Codex CLI：170+ crates 逐个拆** | 12 | 一个 core 服务四种界面，安全与状态各自成层 | 需要 clone，但题材全新、可写十篇不重复 |
| 四 | **Deep Agents / LangGraph 中间件栈** | 11 | harness 不是运行时，是一张编译好的图 + 一叠中间件 | 与系列三正好构成「极简 vs 全内置」两条路线 |
| 五 | **Claude Agent SDK 的确定性边界** | 10 | 模型说的话不算数，hook 说的话才算数 | 闭源限制最明显，放在后面，写清证据边界 |
| 六 | **MCP 2026-07-28 字段级深挖** | 12 | 协议把状态从传输层赶到模型可见的参数里 | 已有 `llm-09/11` 打底，适合做系列收尾与回扣 |

**建议开篇三篇**（能立住主线、且完全不撞车）：
1. 系列一 #1 —「反向宣言被删的那次提交：Pi 1.0 为什么把 MCP 装回来了」
2. 系列二 #4 —「两个 harness 都写了 `truncate.ts`：工具结果切断点到底怎么选」
3. 系列三 #1 —「170+ crates 不是过度设计：从 Cargo.toml 看 Agent 运行时化的证据」

---

## 3. 系列一 · Pi 1.0 之后：本机源码里的新大陆（14 题，展开）

> 共同前提：`/Users/lianghaoyu/codes/pi` @ `1402973`（2026-10-18）。Pi 1.0（2026-10-01）加入了 MCP 与 codemode，推翻了「刻意不做 MCP」这条最著名的设计宣言；仓库随后又多出 `chord` / `durable` / `env` / `evals`。这些包在博客 33 篇 pi 文章和课程 38 课里**一篇都没有**。

**1. 反向宣言被删的那次提交：Pi 1.0 为什么把 MCP 装回来了**
核心问题：一个把「不做 MCP」写进身份认同的项目，是什么压力让它改口？源码锚点：`packages/mcp/`、README「What we didn't build」历史版本、`packages/coding-agent/src/core/tools/index.ts`。深在哪：不写「MCP 是什么」，而是逐文件对比工具注册路径怎么被打开、命名空间冲突怎么处理、4 工具的系统提示预算（<1000 token）有没有被撑破。**反直觉点**：极简主义的边界不是「功能少」，是「上下文可控」；MCP 真正贵的不是代码，是工具目录占的 token。

**2. `packages/mcp/src/client.ts`：一个协议客户端怎么挤进四工具 registry**
核心问题：外部工具与内置 `read/write/edit/bash` 在类型上是否平等？锚点：`client.ts`、`index.ts`、`auth-provider.ts`、`tool-definition-wrapper.ts`。深在哪：工具定义的统一形状、错误如何变成 tool result、外部工具超时与内置 bash 超时是否共用一套。

**3. `streamable-http.test.ts` 与 `stdio.test.ts`：两种传输的失败语义不一样**
核心问题：断连重连后，一次工具调用算「没发生」还是「不知道」？锚点：两个测试文件 + `content.test.ts`。深在哪：用测试用例反推协议契约，比读实现更快；可自然引出「超时 ≠ 未发生」。

**4. `oauth.test.ts` + `auth-provider.ts`：凭据为什么不许进上下文**
核心问题：模型要调一个需要 OAuth 的工具，token 存在哪、谁负责刷新、日志里会不会出现？锚点：这两个文件 + `core/runtime-credentials.ts`。深在哪：把「secret 不进 prompt」从口号落到代码路径。查重：`agent-engine-security`、`llm-sec-*` 讲沙箱与注入，**不重叠**。

**5. `packages/codemode/`：把 N 次工具调用压成一段代码**
核心问题：为什么让模型写一段脚本、而不是发一串 tool call？锚点：`src/declarations.ts`、`dist/wasm.d.ts`、`dist/cloudflare.d.ts`、`test/sandbox.test.ts`。深在哪：中间结果不再回灌上下文带来的 token 与延迟收益，以及代价 —— 可观测性、逐步审批、错误定位全丢了。**这是全系列最反直觉的一题**。

**6. `declarations.ts`：给模型生成 API 声明的那一层**
核心问题：codemode 里模型看到的「有哪些函数可用」是谁生成的、怎么保证与实际实现不漂移？锚点：`declarations.ts` + `declarations.test.ts`。深在哪：声明生成器的正确性边界，可对照 TypeScript 类型即文档的思路。

**7. `worker-lifetime.test.ts`：沙箱 worker 的创建、复用与泄漏**
核心问题：一段模型生成的代码跑完，worker 该活多久？锚点：`worker-lifetime.test.ts`、`portable.test.ts`、`deterministic.test.ts`。深在哪：生命周期、状态残留、确定性 —— 三者互相牵制。

**8. `wasm.d.ts` 与 `cloudflare.d.ts`：同一套 codemode 为什么要有两个运行时**
核心问题：抽象到什么程度才算「可移植」？锚点：两个声明文件 + `src/` 其余文件。深在哪：宿主能力差异如何被类型层显式表达，而不是运行时 if/else。

**9. `packages/durable/`：从 JSONL 会话到 checkpoint / session documents**
核心问题：会话为什么要从「日志」升级成「可恢复的运行时状态」？锚点：`test/jsonl-storage.test.ts`、`session-checkpoints-migrations.test.ts`、`session-documents.test.ts`、`harness-events.test.ts`。深在哪：与 `pi-tutorial-05-session-tree`（JSONL 树）形成**明确的续篇关系**，不是重复 —— 那篇讲文件结构，这篇讲状态机。

**10. `session-checkpoints-migrations.test.ts`：状态格式演进怎么不弄丢老会话**
核心问题：加一个字段，三个月前的会话还能打开吗？锚点：该测试 + `sqlite-migrations.test.ts`。深在哪：迁移测试本身当规格读，可提炼「append-only 格式的版本契约」。

**11. `harness-structured-output.test.ts` / `harness-input-entries.test.ts`：结构化输出与输入条目**
核心问题：模型输出要变成运行时状态，边界校验放哪？锚点：这两个测试 + `harness-prompt.test.ts`、`env-truncate.test.ts`。深在哪：schema 失败时是重试、降级还是终止，三种策略在测试里都有痕迹。

**12. `packages/chord/` 的 `delta-diff` / `replicated-state`：Agent 为什么需要对象运行时**
核心问题：一个 coding agent 为什么要自带 contracts / documents / store / links / plugins？锚点：`test/delta-diff.test.ts`、`delta-apply-immutable.test.ts`、`replicated-state.test.ts`、`host-objects-reload.test.ts`、`cluster.test.ts`。深在哪：把 CRDT/增量同步的成熟手段搬进 agent 状态；查重：`multi-agent-05-shared-memory`、`interview-29-crdt` 讲通用原理，这里是**具体实现的取舍**，角度不同。

**13. `packages/evals/evals/documentation-audit.eval.ts`：用 Agent 审自己的文档**
核心问题：文档漂移能不能被自动化发现？锚点：`evals/` 下 7 个 `*.docs.eval.ts` + `test/report.test.ts`、`comparison.test.ts`。深在哪：eval 的输入构造、判定口径、回归对比；查重：`pi-advanced-06-enterprise-evals`、`pi-tutorial-09-evals-telemetry` 讲体系与流水线，这里是**单个 eval 的实现**。

**14. 四个小文件，四个被忽略的决策**（可拆成 4 篇）
- `core/nested-tool-calls.ts` — 工具里再调工具，上下文算谁的？
- `core/output-guard.ts` — 什么输出不许回灌给模型？
- `core/cache-warmer.ts` — 前缀缓存预热凭什么在客户端做？
- `core/tools/file-mutation-queue.ts` — 并发写同一文件的串行化队列
锚点齐全、每个文件都小，**最适合「细功能点 + 深入」的写法**，也最容易配一段可运行验证。

---

## 4. 系列二 · 一次工具调用的生命周期（12 题，跨运行时对照）

| # | 题目 | 源码锚点 | 深在哪 / 核心问题 | 查重 |
| --- | --- | --- | --- | --- |
| 1 | 20 行的 `stream-fn.ts` 与 Codex `utils/stream-parser`：流式解析该在哪一层 | pi `packages/agent/src/stream-fn.ts`；Codex `utils/stream-parser` | 为什么解析越薄越好；partial JSON 的合并责任归谁 | 课程 0008/0023；博客 `pi-tutorial-02` 讲 TUI 渲染，**角度不同** |
| 2 | 参数没闭合之前，工具能不能抢跑 | pi `agent-loop.ts`(949 行)；Codex `core` + `utils/stream-parser` | 「只读 ∧ 并发安全 ∧ 参数已闭合」三条件；入参快照冻结防观测不一致 | `typescript-llm-tool-loop` 讲类型兜底；`agent-engine-loop` 讲终止闸门，**不重叠** |
| 3 | `tool_use id` 配对：并行调用返回时为什么必须一 id 一结果 | 各 provider 协议 + Codex `protocol` | 缺一个结果会导致下一轮请求被拒；协议配对完整性 | 仓库无专文 |
| 4 | **两个 harness 都写了 truncate：工具结果的切断点怎么选** | pi `core/tools/truncate.ts` + `output-accumulator.ts`；Codex `utils/output-truncation` + `utils/head-tail-buffer` | 按字符/按行/按 token；头尾保留策略；**「已截断」这段提示文本怎么写模型才会自己去分页** | `dsh-05` 讲压缩、`llm-15` 讲上下文驱逐，都不是**工具结果单条截断** |
| 5 | `output-accumulator.ts`：流式输出攒到多大才回灌 | pi 同名文件 | 增量聚合与背压；攒太久 vs 太碎 | 无 |
| 6 | `file-mutation-queue.ts` 与 Codex `file-watcher` / `worktree`：两个写操作撞同一文件 | pi `core/tools/file-mutation-queue.ts`、`edit-diff.ts`；Codex `file-watcher`、`worktree` | 串行化队列 vs 工作树隔离，两条路线的代价 | `coding-agent-02` 讲 diff 算法，`coding-agent-06` 讲快照回滚，**非并发写** |
| 7 | abort 的三种「停」不是一回事 | Claude Code `StreamingToolExecutor`；pi `agent-loop.ts` | 用户 interrupt 全停 / 兄弟工具出错只停未启动队列 / 权限拒绝终止整个 query | `go-to-typescript/abort-signal-tool-side-effects` 讲**取消后副作用**，这里讲**停止范围**，互补 |
| 8 | 超时 ≠ 未发生：超时后注入的「先查状态」guidance | Codex `core` + `utils/elapsed`；pi `proxy.ts` | 为什么不能直接重试；工具级 deadline 与 run 级 deadline 联动 | `standalone/llm-tool-calling-contract` 讲错误形状，未涉及超时终态 |
| 9 | 错误是 tool result 而不是 throw：运行时在哪一步吞掉异常 | pi `agent-loop.ts`；Codex `core` | 抛错会丢协议配对；可修正错误要变成模型看得懂的文本 | `standalone/llm-error-shape-feeds-model`、`ai-backend-14` 讲**设计**，这里讲**实现位置** |
| 10 | `direct-tool-timing`：把工具耗时单独记一笔有什么用 | Codex `direct-tool-timing` | 归因到工具而非 turn；慢工具识别与超时基线 | `ai-backend-09` 讲 OTel 语义约定，粒度不同 |
| 11 | `nested-tool-calls.ts`：工具里再调工具，上下文归谁 | pi `packages/coding-agent/src/core/nested-tool-calls.ts` | 嵌套深度、token 归属、失败向上传播 | 无 |
| 12 | `apply-patch` + `utils/fuzzy-match`：patch 匹配失败的退让链 | Codex `apply-patch`、`utils/fuzzy-match`；pi `core/tools/edit.ts` + `edit-diff.ts` | 精确匹配 → 空白容错 → 模糊锚点，每一级放宽会引入什么风险 | `pi-tutorial-03-diff-edit`、`coding-agent-02` 已讲算法，**换到 Codex 实现与退让链** |

---

## 5. 系列三 · Codex CLI：170+ crates 逐个拆（12 题，仓库 0 篇）

> 所有 crate 名来自 `codex-rs/Cargo.toml` 原文（2026-11-15 抓取），**不是**二手文章的转述。写前 clone 核对目录内容。

| # | 题目 | crate / 锚点 | 核心问题 |
| --- | --- | --- | --- |
| 1 | 170+ crates 不是过度设计：从 Cargo.toml 看 Agent 运行时化 | `codex-rs/Cargo.toml` 全文 | 哪些是业务、哪些是 OS 设施、哪些是纯工具函数；分层依据是什么 |
| 2 | 一个 core 服务四种界面 | `core`、`tui`、`exec`、`app-server*`(5 个)、`protocol` | 同一事件契约怎么让行为在四个界面一致 |
| 3 | `protocol` crate 为什么必须独立 | `protocol`、`app-server-protocol`、`code-mode-protocol` | 跨进程/跨语言的事件类型单一来源 |
| 4 | `execpolicy`：命令安全分类的判定树 | `execpolicy`、`shell-command`、`utils/approval-presets` | 哪些命令自动放行；危险命令的判定是白名单还是语法分析 |
| 5 | 三平台沙箱与进程加固 | `sandboxing`、`linux-sandbox`、`windows-sandbox-service`、`bwrap`、`process-hardening` | Seatbelt / Landlock+bwrap / 受限 token 的能力差异；为什么沙箱不包括 MCP server 进程 |
| 6 | `network-proxy` + `secrets` + `redacted-string` | 同名 crates、`utils/redacted-string` | 出站白名单与凭据不落盘的运行时实现 |
| 7 | `rollout` / `rollout-trace` / `thread-store` / `state` | 同名 crates | session resume、fork 与事故回放共用一份持久化格式吗 |
| 8 | `context-fragments` + `prompts` + `skills` | 同名 crates | 系统提示怎么拼装；AGENTS.md 分层指令链的优先级 |
| 9 | `ext/*` 二十多个扩展为什么不放进 core | `ext/mcp`、`ext/queue`、`ext/goal`、`ext/items`、`ext/memories`、`ext/skills`、`ext/web-search`、`plugin-host` | 扩展机制与 pi 的 ExtensionAPI 对照（**这篇能回扣系列一**） |
| 10 | `agent-message-board-*`：Codex 里的多 Agent 通信 | `agent-message-board-client/host`、`message-board`、`message-board-mcp` | 共享状态还是消息传递；与 `multi-agent-01` 的拓扑讨论形成实证 |
| 11 | `code-mode*` 四件套 vs pi `packages/codemode` | `code-mode`、`code-mode-host`、`code-mode-protocol`、`code-mode-runtime` | **两大 harness 独立走向同一设计**：把工具调用变成代码执行，各自解决什么 |
| 12 | `guardian-v2/v3` 与 `ext/guardian-reviewer` | 同名 crates、`guardian-context` | 输出审核为什么要版本化；审核结果如何回灌循环 |

---

## 6. 系列四 · Deep Agents / LangGraph 中间件栈（11 题，仓库 0 篇）

| # | 题目 | 锚点 | 核心问题 |
| --- | --- | --- | --- |
| 1 | `create_deep_agent()` 返回的是编译好的图：harness 不是运行时 | `libs/deepagents`、`libs/ARCHITECTURE.md` | 「opinionated harness」与 runtime 的边界在哪；返回 `CompiledStateGraph` 意味着什么 |
| 2 | `write_todos` 不执行任何东西，为什么能防长任务漂移 | 官方 overview + `libs/deepagents` | 计划作为「在 context 里的 steering 信号」，而不是调度器 |
| 3 | tool output offload：什么条件下把结果搬去虚拟文件系统 | context-management 中间件 | 触发阈值、按字节还是按 token、搬走后留下的 stub 契约 |
| 4 | 虚拟文件系统 backend 路由 | filesystem backends（local / state / store / sandbox） | `/memories/` 与工作目录为何走不同后端；composite routing |
| 5 | summarization middleware 插在链路哪一段 | 同名中间件 | 在 tool result 之前还是之后；摘要与 offload 的先后 |
| 6 | `task` 工具返回给父线程的到底是什么 | subagents 实现 | 压缩结果的形状；父线程看不到哪些中间过程 |
| 7 | subagent 上下文隔离边界 | 同上 | 哪些字段传、哪些不传；子 agent 能否看到父的 todo |
| 8 | HITL interrupt 与 checkpointer 恢复 | LangGraph 集成 | 审批暂停时状态存在哪；恢复后工具会重跑吗 |
| 9 | Skills 按需加载 | `skills` 支持 | description 匹配触发的时机与失败回退 |
| 10 | `libs/acp` / `libs/partners` / `libs/talon` 是什么 | `libs/` 目录（2026-11-15 实读） | 三个尚未被中文技术圈讨论的目录，适合做探索型首篇 |
| 11 | 官方 `libs/ARCHITECTURE.md` 与实现逐段对照 | `libs/ARCHITECTURE.md` | 架构文档声称的边界，代码是否守住（呼应「规范会漂移」） |

---

## 7. 系列五 · Claude Agent SDK 的确定性边界（10 题）

> **证据边界必须写进每篇开头**：SDK 是开源包，但它驱动的是闭源 CLI binary。能读源码的是 SDK 层（options、hooks、消息流），agent loop 内部只能黑盒观测；不要把第三方指南的推断写成「源码显示」。

| # | 题目 | 锚点 | 核心问题 |
| --- | --- | --- | --- |
| 1 | hooks 是策略执行点：PreToolUse 在权限链的最前面 | `PreToolUse` / `PostToolUse` / `Stop` / `SessionStart` | 为什么「模型说服不了 hook」；确定性代码与概率性推理的分界 |
| 2 | deny 能盖过 `bypassPermissions`，allow 不能盖过 deny/ask | hook 结果与权限模式合并规则 | 三种决策的优先级合并表；为什么这样设计 |
| 3 | `canUseTool` 与 `permissionMode` 谁先谁后 | 两个 API | HITL 审批 UI 的正确挂载点 |
| 4 | 四档 permission mode 与 `allowedTools` 的错位 | `default` / `acceptEdits` / `plan` / `bypassPermissions` | `acceptEdits` 不自动批准 MCP 工具 —— 名字误导导致的常规事故 |
| 5 | PostToolUse 改 tool result 的能力边界 | hook 返回值 | 能不能改写模型将看到的内容；PII 脱敏落点 |
| 6 | `session_id` / `resume` / `agentId` 三层会话标识 | `ResultMessage.session_id`、`resume`、subagent transcript | 哪个能恢复父会话、哪个只能恢复子 agent |
| 7 | `settingSources: []` 在 0.1.59 前后的语义反转 | SDK changelog | 空列表曾被当「用默认值」；默认值如何变成静默配置注入 |
| 8 | Stop / SessionStart 的生命周期位置 | 两个 hook | 什么算「一轮结束」；Stop 之后还能不能续跑 |
| 9 | `max_budget_usd` 与 `max_turns` 两道闸的分工 | SDK options | 成本闸与步数闸分别防什么；都不防死循环里的重复调用 |
| 10 | 黑盒观测方法论：读不到 loop 源码时怎么得到可靠结论 | 事件流 + 结构化日志 | 把「不能读源码」写成方法，而不是含糊跳过 |

---

## 8. 系列六 · MCP 2026-07-28 字段级深挖（12 题）

> **重要查重**：`llm-09-mcp-stateless-core` 已写「删握手与 session 后多轮请求去哪」，`llm-11-mcp-tasks-extension` 已写「MRTR / Tasks / SSE 三形状」。本系列**只做它们没展开的单个 SEP / 单个字段**，每篇开头注明「承接 llm-09 / llm-11」。

| # | 题目 | 依据 | 核心问题 |
| --- | --- | --- | --- |
| 1 | SEP-2243 `x-mcp-header` 参数镜像：为什么非法注解必须丢弃整个工具 | inspector「Protocol eras」文档 | 把参数值镜像进 `Mcp-Param-*` 头给网关用；一个非法头名为什么让工具从 `tools/list` 消失 |
| 2 | `Mcp-Method` / `Mcp-Name`：网关不解析 body 就能路由和限流 | 官方 post「Header-based routing」 | 路由粒度从 body 上提到 header 后，WAF/限流能做什么以前做不了的 |
| 3 | `ttlMs` 与 `cacheScope`（SEP-2549） | 官方 post | 四类 list/read 响应的缓存 hints 怎么定；谁来负责失效 |
| 4 | `tools/list` 确定性顺序为什么关系 prompt cache | 官方 post「List results are cacheable」 | 顺序抖动 → 工具目录字节变化 → 上游前缀缓存失效的因果链 |
| 5 | `server/discover` 为什么设计成**可选** | 官方 post「No handshake or sessions」 | 能力协商的代价从「必经握手」转移到「谁需要谁付」 |
| 6 | `requestState`：多轮 MRTR 如何绑定同一逻辑调用 | 官方 client-concepts + inspector 文档 | 客户端重试时回显什么；服务端如何辨认「这是上一轮的续」 |
| 7 | `MRTR_MAX_ROUNDS`：死循环责任在客户端还是服务端 | inspector `mrtr_loop` 测试服务器 | 永不 complete 的工具由谁掐断；为什么是客户端上限 |
| 8 | Elicitation 的 form mode 与 URL mode | 官方 client-concepts | 敏感输入为什么必须走 URL mode、数据不经过客户端 |
| 9 | `InputRequiredResult` 的重试幂等性 | `inputRequests` / `inputResponses` | 同一个 `tools/call` 被重试两轮，副作用工具怎么保证不执行两次 |
| 10 | CIMD 取代 DCR + RFC 9207 `iss` 校验（SEP-2468） | 官方 post「Authorization」 | authorization-server mix-up 缺口怎么被 `iss` 校验堵上 |
| 11 | 凭据绑定签发方（SEP-2352）与十二个月弃用窗口 | 官方 post | 一个「协议治理」题：弃用策略为什么必须写进规范正文 |
| 12 | `subscriptions/listen` 单流 + `_meta` 里的 OTel trace context | 官方 post + spec | 通知与追踪如何在一个无状态协议里保住因果链 |

---

## 9. 明确不建议写（撞车清单）

| 想写的题 | 已覆盖 |
| --- | --- |
| MCP 无状态核心 / 删握手 / 多轮请求去哪 | `llm-systems/llm-09-mcp-stateless-core.md` |
| MRTR / Tasks / SSE 三种长任务形状 | `llm-systems/llm-11-mcp-tasks-extension.md` |
| Agent Loop 双层 while、三个终止点、steering vs follow-up | `pi-agent/agent-engine-loop.md`、`dsh-02-turn-step-lifecycle.md`、课程 0003 |
| 上下文压缩触发判定、KV-cache 友好 compaction | `pi-agent/pi-tutorial-04-compaction-budget.md`、`dsh-05`、课程 0006 |
| JSONL 会话树 / fork / tree / 崩溃自愈 | `pi-agent/agent-engine-session.md`、`pi-tutorial-05-session-tree.md`、课程 0027–0028 |
| 扩展系统 34 事件 / 观察 vs 拦截 / 改写方式 | `pi-agent/agent-engine-extensions.md`、`pi-tutorial-07`、课程 0009–0018 |
| 多供应商统一 API / 跨 provider 切换 | `pi-agent/agent-engine-provider.md`、`pi-tutorial-06`、课程 0008/0019–0022 |
| TUI 差分渲染 / 流式 Markdown / 中文对齐 | `pi-agent/pi-tutorial-02`、`pi-advanced-04`、课程 0029 |
| RPC / SDK / 无头模式 | `pi-agent/pi-advanced-01-rpc-sdk.md`、课程 0032 |
| 沙箱 / 权限弹窗 / 提示注入 | `pi-agent/agent-engine-security.md`、`pi-tutorial-08`、`llm-sec-01/02`、`ai-backend-07` |
| subagent 协作、多智能体拓扑 / A2A | `pi-advanced-02-subagents.md`、`multi-agent/` 全组、`ai-backend-12`、`distributed-systems/a2a-discovery-delegation.md` |
| Agent 死循环熔断 / 会话预算 / 取消后副作用 | `go-to-typescript/agent-tooloop-fuse.md`、`agent-session-budget.md`、`abort-signal-tool-side-effects.md` |
| 工具调用错误形状 / 自愈闭环 | `standalone/llm-tool-calling-contract.md`、`llm-error-shape-feeds-model.md`、`ai-backend-14` |
| Diff 编辑 / repo map / PTY / LSP / 虚拟工作区 | `coding-agent/` 全 6 篇 + `pi-tutorial-03` |
| 评测体系 / 遥测 / token 记账 | `pi-advanced-06`、`pi-tutorial-09`、`ai-backend-21`、`llm-systems/llm-08`、`llm-12` |

---

## 10. 证据纪律（沿用仓库合同，针对源码分析加强）

1. **版本锚点随文出现**。Pi 写 `earendil-works/pi @1402973 (2026-10-18)`；Codex 写「`codex-rs/Cargo.toml` main，2026-11-15 抓取」；MCP 写 `2026-07-28`。源码行号更新后必须重核。
2. **本机 pi 的 `0.0.3` 是 workspace root 版本**，不是 CLI 发布版，别写进文章。
3. **`b23741269` 不在本机 clone 里**；课程讲义里的行号不能直接引用。
4. **二手文章的 crate 路径与 SDK 行为不可作为事实断言**。Codex 以 `Cargo.toml` 为准；Claude Agent SDK 以官方 SDK 文档 + 可运行验证为准，并明示闭源边界。
5. **源码分析不需要造 benchmark**，但对「引用与推导正确性」要求更高：每个机制结论都要能指到文件/函数/测试名。测试文件（`*.test.ts`、`*_test.rs`）是比实现更快、更硬的规格来源，建议优先读。
6. **跨运行时对照不要写成「谁更好」**，写「同一个约束下两条路各自放弃了什么」。
7. 性能/ token 数字若拿不到环境、输入、重复次数和分母，删掉断言或写清量级与假设。
8. 每篇只回答一个核心问题；标题、TL;DR、结论指向同一句。

---

## 11. 一手来源清单

| 来源 | 网址 / 路径 | 核实日期 |
| --- | --- | --- |
| Pi 源码（本机） | `/Users/lianghaoyu/codes/pi` @ `1402973` | 2026-11-15 |
| Pi README（main） | <https://github.com/earendil-works/pi> | 2026-11-15 |
| Pi 教学总纲 | `/Users/lianghaoyu/teaching/pi-agent-loop/SYLLABUS.md`（锚定 `b23741269`） | 2026-11-15 |
| Codex `Cargo.toml` | <https://github.com/openai/codex/blob/main/codex-rs/Cargo.toml> | 2026-11-15 |
| Deep Agents 仓库 / `libs/ARCHITECTURE.md` | <https://github.com/langchain-ai/deepagents> | 2026-11-15 |
| MCP 2026-07-28 发布说明 | <https://blog.modelcontextprotocol.io/posts/2026-07-28/> | 2026-11-15 |
| MCP client concepts（MRTR / Elicitation / 弃用） | <https://modelcontextprotocol.io/docs/2026-07-28/learn/client-concepts> | 2026-11-15 |
| MCP Inspector「Protocol eras」（SEP-2243 / MRTR 测试服务器） | <https://modelcontextprotocol.io/docs/draft/tools/inspector/protocol-eras> | 2026-11-15 |
| MCP 2026-11-25 之前版本 Root / Sampling 弃用说明 | <https://ruby.sdk.modelcontextprotocol.io/server/sampling> | 2026-11-15 |
| 外部撞车参照：quidproquo《pi-mono 深度導讀》17 篇规划 | <https://quidproquo.cc/posts/tech/2026-08-31-pi-mono-deep-dive-series-overview> | 2026-11-15 |
