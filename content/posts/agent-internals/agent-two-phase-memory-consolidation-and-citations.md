---
title: "两阶段后台记忆巩固如何隔离工作区改写并保留行级引用"
description: "基于 openai/codex 的 memories 源码，拆解后台记忆巩固的两阶段切分：阶段一在配额门控后并行产出 StageOneOutput，阶段二用工作区外置锁、全局作业认领与 git baseline 串行提交，并把引用文本还原为行级条目与 ThreadId。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "Codex", "记忆系统", "并发控制", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 两阶段后台记忆巩固如何隔离工作区改写并保留行级引用

**TL;DR：** 后台记忆巩固的难点不在“提取并合并”这条流水线本身，而在把无工作区副作用的并行提取与必须独占的工作区改写隔开。`openai/codex` 用 `phase1.rs` 并行产出 `StageOneOutput` 与 `JobOutcome`，用 `phase2.rs` 的工作区锁、全局作业认领与 git baseline 串行提交；锁文件放在 `memory_root` 之外，使 reset 无法替换被锁的 inode；引用文本则由 `citations.rs` 拆成行级条目并映射为 `ThreadId`。

## 前言

Coding Agent 的记忆巩固通常在会话之外或启动阶段后台运行。它要从大量 rollout 中提取候选、合并成长期记忆，还要在不打断前台的前提下改写磁盘工作区。把这件事做成单阶段同步任务最直接，但会把模型调用、文件改写和锁持有塞进同一条长临界区。

`openai/codex` 的 memories 子系统选择两阶段切分。阶段一认领候选并并行提取 `StageOneOutput`，阶段二才拿工作区锁、认领全局作业、准备 git baseline 并派生巩固子代理。这个切分的关键不在目录结构，而在把“可并行、无工作区副作用”的提取与“必须独占”的改写分开。

> **核心命题卡**
> - **核心问题**：后台记忆巩固如何在不阻塞前台的前提下并行提取候选，又能保证工作区改写互斥、引用可追溯？
> - **核心判断**：两阶段的价值是把副作用边界显式化；阶段一只产出结构化结果，阶段二才持锁改写。工作区锁文件必须放在被重置目录之外，否则 reset 会替换 inode，让互斥对象悄悄改变。
> - **适用边界**：面向使用文件系统工作区、后台子代理和 rollout 引用的 Coding Agent 记忆系统；不讨论模型侧记忆表示或检索排序质量。
> - **跳读索引**：两阶段边界 → §1；配额门控 → §2；并行提取 → §3；阶段二锁序 → §4；锁文件 inode → §5；引用解析 → §6；失效边界 → §7；总结与索引 → §末。

---

## §1 为什么副作用边界决定了两阶段切分

阶段一与阶段二面对的是两类不同失败。提取失败只损失一批候选，重跑代价可控；工作区改写失败则可能留下半成品记忆、污染 git baseline，甚至让两个进程同时写同一目录。把两类失败放进同一临界区，会让一次模型调用超时也占着工作区锁。

从 `phase1.rs` 的步骤序看，阶段一只做认领、构建上下文、并行作业与结果聚合；工作区锁直到 `phase2.rs` 才出现。这个顺序让并行提取不需要工作区互斥，工作区锁只出现在阶段二。

![图 1 · 配额门控、阶段一并行提取与阶段二独占提交](/images/codex-memories-two-phase-pipeline.svg)

> **图 1**：`guard.rs` 先做配额放行，`phase1.rs` 用 `claim_startup_jobs`、`build_request_context` 与 `run_jobs` 产出并聚合 `StageOneOutput`，`phase2.rs` 才依次取得工作区锁、全局作业锁与 git baseline。

两阶段切分的代价是中间结果要跨阶段传递。`StageOneOutput` 与 `JobOutcome` 成为阶段之间的契约：阶段一负责把原始 rollout 清洗成结构化候选，阶段二只接受已经聚合过的结果。契约越窄，阶段二越不需要理解提取细节。

| 方案 | 并发模型 | 工作区锁位置 | 主要失效模式 |
| --- | --- | --- | --- |
| 单阶段同步巩固 | 提取与改写同临界区 | 目录内或进程内 | 模型调用期间长时间持锁 |
| 两阶段加目录内锁 | 提取并行、改写独占 | `memory_root` 内部 | reset 替换锁文件 inode |
| 两阶段加同级锁 | 提取并行、改写独占 | `with_extension("lock")` 同级路径 | 需要额外路径约定与 git baseline |

> **表 1**：三种切分方案的核心差异不在并行度，而在工作区锁是否与 reset 作用域分离。

---

## §2 配额门控为什么必须在阶段一之前收口

记忆巩固会消耗模型配额，而配额耗尽的后果不只是任务失败：如果巩固与前台请求争抢同一后端配额，用户会先感受到交互变慢。`guard.rs` 在阶段一之前提供两道检查：`rate_limits_ok` 判断后端是否允许启动，`snapshot_allows_startup` 检查快照中的窗口余量。把门控放在阶段一之前，也让配额不足时的退出发生在认领作业与构建上下文之前，跳过成本更低。

`rate_limits_ok` 的默认值值得单独说明。非 Codex 后端、鉴权或拉取不可用时，它返回 `true`。这意味着门控是尽力而为的启动闸门，不是硬预算：拿不到配额信息时，系统选择放行，而不是让记忆巩固永久停摆。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
if snapshot.rate_limit_reached_type.is_some() {
    // 不变量 1：类型级触顶优先于窗口余量，命中即拒绝启动
    return false;
}
// 不变量 2：剩余配额先夹到 0..=100，再换算为允许的已用比例上限
let max_used_percent = 100.0 - min_remaining_percent.clamp(0, 100) as f64;
// 不变量 3：primary 与 secondary 两个窗口必须同时满足上限
window_allows_startup(&snapshot.primary, max_used_percent)
    && window_allows_startup(&snapshot.secondary, max_used_percent)
```

快照闸门有两条硬规则。第一，`rate_limit_reached_type.is_some()` 命中时直接返回 `false`，不再看窗口百分比。第二，`primary` 与 `secondary` 两个窗口都要满足 `used_percent <= max_used_percent`，任一窗口超限就拒绝启动。

| `min_remaining_percent` | clamp 后 | `max_used_percent` | 启动判定 |
| --- | --- | --- | --- |
| 小于等于 0 | 0 | 100.0 | 只要窗口 `used_percent` 不超过 100 |
| 0 到 100 | 原值 | 100 减去该值 | 两个窗口都要低于上限 |
| 大于等于 100 | 100 | 0.0 | 任一非零用量即拒绝 |

> **表 2**：`clamp` 把越界配置压到端点，负保留量等价于不设保留，超过 100 的保留量等价于要求零用量。

这张表的工程含义是配置边界必须显式。负的 `min_remaining_percent` 不会报错，而是被夹成 0，门控退化为只看 `used_percent <= 100`；大于 100 的值则把上限压到 0，任何非零用量都会拒绝。配置系统若不校验范围，运维会看到门控时松时紧，而不是一条明确的配置错误。

---

## §3 阶段一如何用并行提取把候选压成 StageOneOutput

阶段一先调用 `claim_startup_jobs`。它认领可执行的 rollout 作业；如果结果为空，代码只发 `skipped_no_candidates` 指标并返回。这个提前返回避免了为空集合构建请求上下文，也让“没有候选”与“提取失败”在指标上分开。

有候选时，`build_request_context` 只构建一份阶段一请求上下文，随后 `run_jobs` 并行执行作业。每个作业内部先经 `redact_secrets` 剥离敏感信息，再经 `sanitize_response_item_for_memories` 清洗响应条目，最后收敛为 `StageOneOutput`。并行的是作业，不是工作区写入。

作业结果被聚合为 `JobOutcome`，分为 `SucceededWithOutput`、`SucceededNoOutput` 与 `Failed`。三态的意义是让“提取成功但没有产出”不被误计为失败，否则空产出与异常失败会被混在同一类计数里。聚合完成后，阶段一上报 `MEMORY_PHASE_ONE_E2E_MS`、`MEMORY_PHASE_ONE_JOBS` 与 `MEMORY_PHASE_ONE_TOKEN_USAGE`。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 1：claim_startup_jobs 为空时只打 skipped_no_candidates，不进入提取
// 不变量 2：build_request_context 只构建一份阶段一请求上下文
// 不变量 3：run_jobs 并行执行作业，每个作业经 redact_secrets 与
//           sanitize_response_item_for_memories 收敛为 StageOneOutput
// 不变量 4：JobOutcome 区分 SucceededWithOutput、SucceededNoOutput 与 Failed
// 不变量 5：聚合后统一上报 MEMORY_PHASE_ONE_E2E_MS、
//           MEMORY_PHASE_ONE_JOBS 与 MEMORY_PHASE_ONE_TOKEN_USAGE
```

从并发安全的角度看，阶段一的已列步骤没有出现工作区写入，也没有出现工作区锁；它需要的是作业级隔离与结果聚合。把 `StageOneOutput` 当作跨阶段契约，阶段二就不必重放提取逻辑，只需处理已经聚合的候选。

| `JobOutcome` | 语义 | 阶段二的输入含义 |
| --- | --- | --- |
| `SucceededWithOutput` | 作业完成且有结构化输出 | 有候选可合并 |
| `SucceededNoOutput` | 作业完成但没有记忆输出 | 无候选，不应重试为失败 |
| `Failed` | 作业失败 | 需要按失败路径处理 |

> **表 3**：三态聚合把空产出与失败分开，阶段二据此区分有候选、无候选与失败路径。

---

## §4 阶段二为什么先拿工作区锁再抢全局作业锁

阶段二的步骤序是 `MemoryWorkspaceLock::try_acquire`、`job::claim`、`prepare_memory_workspace`、派生 `SpawnedConsolidationAgent`，最后校验产物并记录差异。两把锁的职责不同：工作区锁保护本地目录，`job::claim(context.as_ref(), &db)` 争取全局 Phase 2 锁。

从顺序看，先拿工作区锁再抢全局作业锁，把本地互斥失败挡在全局认领之前。如果本地工作区正忙，`try_acquire` 立刻返回 `WouldBlock`，代码打 `skipped_workspace_busy` 并退出，此时还没有占用全局作业槽位；反过来先抢全局作业再发现工作区忙碌，失败路径就要额外处理作业释放或等待，状态更复杂。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 1：MemoryWorkspaceLock::try_acquire(&root) 必须先于 job::claim
// 不变量 2：WouldBlock 映射为 skipped_workspace_busy，本轮直接返回
// 不变量 3：job::claim(context.as_ref(), &db) 负责全局 Phase 2 锁
// 不变量 4：prepare_memory_workspace(&root) 保证 memory root 具备 git baseline
// 不变量 5：SpawnedConsolidationAgent 的产物经
//           validate_consolidation_artifacts_for_version 校验，
//           再由 write_workspace_diff 记录工作区差异
```

`try_acquire` 失败不是错误，而是“本轮不做”。这个语义与阶段一的空候选提前返回一致：后台任务可以选择跳过，而不是把每一次忙碌都升级成失败告警。指标名 `skipped_workspace_busy` 把这种跳过单独计数，避免与真正的异常混在一起。

拿到两把锁后，`prepare_memory_workspace(&root)` 确保 memory root 具备 git baseline 仓库。随后 `validate_consolidation_artifacts_for_version` 校验巩固产物，`write_workspace_diff` 记录工作区差异；baseline 为这两步提供可比较的版本参照。

| 锁 | 作用域 | 获取失败的处理 | 保护对象 |
| --- | --- | --- | --- |
| `MemoryWorkspaceLock` | 本地 memory workspace | 打 `skipped_workspace_busy` 并返回 | baseline 与 memory 目录 |
| `job::claim` | 全局 Phase 2 作业 | 由作业层决定 | 跨进程的巩固任务 |

> **表 4**：两把锁覆盖不同作用域，工作区锁负责本地目录互斥，全局作业锁负责跨进程的任务认领。

---

## §5 锁文件为什么必须放在被重置目录之外

`workspace_lock.rs` 的 `try_acquire` 没有把锁文件放进 `memory_root`，而是用 `memory_root.with_extension("lock")` 打开同级路径。这个选择直接对应 reset 的行为：baseline reset 与 memory reset 会替换工作区目录的内容，如果锁文件是目录成员，它也会被替换。

锁的互斥对象是 inode，不是路径字符串。`file.try_lock()` 锁住的是已打开文件的 inode；当目录被重建、锁文件被删除并重新创建，后来者打开的是新 inode，旧持有者锁住的则是旧 inode。两个进程都认为自己持锁，互斥在路径层面看起来还在，在对象层面已经断了。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 1：锁文件路径由 memory_root.with_extension("lock") 派生
// 不变量 2：该路径位于 memory workspace 目录之外，不与 baseline/memory 同级
// 不变量 3：file.try_lock() 的 TryLockError::WouldBlock 映射为
//           io::ErrorKind::WouldBlock，调用方据此提前返回
```

放到同级路径后，reset 仍然可以重写 `memory_root` 下的 baseline 与 memory，但不会触碰同级锁文件的 inode。`try_lock` 的 `TryLockError::WouldBlock` 被映射为 `io::ErrorKind::WouldBlock`，调用方据此提前返回，并带上 “memory workspace is busy; retry after consolidation or another import finishes” 的语义。

![图 2 · 锁文件位于工作区内外在重置前后的 inode 归属](/images/codex-memories-workspace-lock-inode.svg)

> **图 2**：同级锁文件（`memory_root.with_extension("lock")`）的 inode 不随 `memory_root` 内容重置而替换，`try_lock` 的互斥对象保持不变；若锁文件位于目录内部，reset 会连同锁文件一起替换。

这个设计的边界也要说清楚。它只约束使用同一路径、同一套锁协议的进程；绕过 `try_acquire` 直接写目录的进程不会被拦住。它也不把“路径解析到同一 inode”变成跨文件系统承诺：网络文件系统或挂载别名是否保持 inode 语义，取决于底层实现，不能从这段代码推出。

---

## §6 引用文本如何先降维成行级条目再还原为 ThreadId

记忆巩固的产物要能被追溯，引用不能只是一段自然语言。`citations.rs` 的 `parse_memory_citation` 接收 `Vec<String>`，从 `<citation_entries>` 块中逐行解析条目，同时从 `<rollout_ids>` 与 `<thread_ids>` 块中提取标识。两条支路最后汇合到 `MemoryCitation`。

条目格式是 `path:line_start-line_end|note=[…]`。`parse_memory_citation_entry` 的切分顺序是 `rsplit_once("|note=[")`、`rsplit_once(':')`、`split_once('-')`。先从右侧剥离 note，再从右侧找最后一个冒号，最后按第一个连字符拆行号区间。这个顺序让 note 里的冒号与连字符不参与路径解析，也让路径里较早出现的冒号留在 path 一侧。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 1：parse_memory_citation_entry(line: &str) -> Option<MemoryCitationEntry>
//           先用 rsplit_once("|note=[") 从右侧剥离 note 段，
//           其后的内容不再参与路径与行号切分
// 不变量 2：再对 path:line_start-line_end 用 rsplit_once(':') 从右侧切分，
//           路径中较早的冒号留在 path 一侧
// 不变量 3：最后对 line_start-line_end 用 split_once('-') 拆出行号区间，
//           任一步失败即返回 None
```

`rollout_ids` 在写入 `MemoryCitation` 前经 `HashSet` 去重。`thread_ids_from_memory_citation` 再把被引用的 `rollout_ids` 映射为 `Vec<ThreadId>`，输出类型从字符串收敛为线程标识。这个映射是引用闭环的最后一跳：条目给出行级位置，`ThreadId` 给出会话来源。

![图 3 · 引用条目与标识块如何汇合为类型化引用](/images/codex-memories-citation-lineage.svg)

> **图 3**：`parse_memory_citation` 分流条目与标识块，`rsplit_once` 链把单行引用拆成 `path`、`line_start`、`line_end` 与 `note`，去重后的 `rollout_ids` 最终由 `thread_ids_from_memory_citation` 映射为 `Vec<ThreadId>`。

解析器的失败语义由 `Option` 承载：`parse_memory_citation` 返回 `Option<MemoryCitation>`，`parse_memory_citation_entry` 在单行切分失败时返回 `None`。`Option` 只表达解析是否成立，不携带错误类型，调用方无法从这里区分缺块与格式错误。这意味着格式错误的单行不会产生一条猜测修复的 `MemoryCitationEntry`；对记忆系统来说，这比产生位置错误但看起来合理的条目更安全。

---

## §7 两阶段切分留下的失效边界与运维代价

这套结构没有消灭失败，只是把失败分到了不同层。配额门控可能放行；工作区锁可能忙；git baseline 可能缺失；引用文本可能不合格式。下面把这些边界收成一张表，便于在改造或排障时逐项核对。

| 边界 | 触发条件 | 系统行为 | 代价 |
| --- | --- | --- | --- |
| 配额信息不可用 | 非 Codex 后端或鉴权、拉取失败 | `rate_limits_ok` 返回 `true` | 门控退化为放行 |
| 工作区正忙 | `try_lock` 返回 `WouldBlock` | 打 `skipped_workspace_busy` 并返回 | 本轮不排队等待 |
| baseline 缺失 | `prepare_memory_workspace` 前置条件不满足 | 不进入子代理巩固 | 需要先修复工作区基线 |
| 引用格式错误 | 缺少分隔符或块标签 | 该行解析返回 `None` | 该行不产生类型化条目 |
| 锁路径被绕过 | 其他写入者不使用 `try_acquire` | 锁不生效 | 需要额外的目录权限或进程约束 |

> **表 5**：五个失效边界分别落在配额、锁、baseline、引用格式与协作协议上，排障时应先定位失败层再决定是否重试。

还有一处容易被忽略的代价：两阶段让阶段一与阶段二之间出现了一个持久化契约。`StageOneOutput` 的字段、`JobOutcome` 的三态、`MemoryCitation` 的块格式都变成跨进程、跨版本的接口。修改其中任何一个，都要同时考虑旧作业、旧引用和旧 baseline 的兼容性。这不是代码结构问题，而是数据契约问题。

---

## 总结与重点回溯

回到前言的问题：后台记忆巩固既要并行提取，又要在不打断前台的前提下安全改写工作区。`codex` 的答案是两层隔离：阶段一用作业级并行和结构化输出把提取与聚合做完，阶段二用工作区锁、全局作业认领与 git baseline 把写收进独占区间。

更细的一层是锁文件的位置。把锁文件放在 `memory_root` 之外，不是路径风格偏好，而是让 reset 无法替换被锁的 inode。同理，引用解析把自然语言压成 `path:line_start-line_end|note=[…]` 与 `ThreadId`，让追溯从看起来有引用变成能定位到行与会话。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据编号 |
| --- | --- | --- | --- |
| 阶段一只产出结构化结果，阶段二才持锁改写 | 依赖 `StageOneOutput` 与 `JobOutcome` 契约稳定 | §1、§3 | 图 1、表 1、表 3、E-03 |
| 配额门控是启动闸门而非硬预算 | 后端或鉴权不可用时默认放行 | §2 | 表 2、E-01 |
| 工作区锁先于全局作业锁 | 工作区忙时本轮直接跳过 | §4 | 表 4、E-04 |
| 锁文件必须位于被重置目录之外 | 依赖底层文件系统保持 inode 语义 | §5 | 图 2、E-02 |
| 引用解析先降维再类型化 | 格式错误时返回 `None` 而非猜测 | §6 | 图 3、E-05 |
| 两阶段引入持久化数据契约 | 跨版本需兼容旧作业与旧引用 | §7 | 表 5 |

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7`, `codex-rs/memories/write/src/guard.rs`（`rate_limits_ok`、`rate_limits_check`、`snapshot_allows_startup`、`window_allows_startup`）。
- **[E-02]** `openai/codex` @ `702e20e7`, `codex-rs/memories/write/src/workspace_lock.rs`（`MemoryWorkspaceLock::try_acquire`、`try_lock`、`TryLockError::WouldBlock`）。
- **[E-03]** `openai/codex` @ `702e20e7`, `codex-rs/memories/write/src/phase1.rs`（`run`、`claim_startup_jobs`、`build_request_context`、`run_jobs`、`StageOneOutput`、`JobOutcome`、阶段一指标）。
- **[E-04]** `openai/codex` @ `702e20e7`, `codex-rs/memories/write/src/phase2.rs`（`run`、`job::claim`、`prepare_memory_workspace`、`SpawnedConsolidationAgent`、`validate_consolidation_artifacts_for_version`、`write_workspace_diff`）。
- **[E-05]** `openai/codex` @ `702e20e7`, `codex-rs/memories/read/src/citations.rs`（`parse_memory_citation`、`parse_memory_citation_entry`、`extract_ids_block`、`thread_ids_from_memory_citation`、`MemoryCitation`、`ThreadId`）。
