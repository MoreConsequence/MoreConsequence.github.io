---
title: "Codex 线程注册表的锁外策略加载与 Agent 树关闭治理"
description: "以 openai/codex @ 702e20e7 的线程管理器源码为锚点，拆解 ThreadRegistry 的锁域切分、Guardian 修订号的原子发布、共享指令弱引用根表的防自委派，以及 Agent 树关闭报告的有界失败模型。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "Concurrency", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Codex 线程注册表的锁外策略加载与 Agent 树关闭治理

**TL;DR：** Codex 的线程管理器把线程成员关系与 Guardian 发布状态放进同一把 `RwLock`，却把策略加载与会话更新留在锁外，用单调修订号把锁外计算结果收敛为一次原子发布；共享指令以每个根线程一个 `Weak` 登记，靠 `strong_count()` 剪枝并用 `Arc::ptr_eq` 阻止自我委托；树级关闭则把失败压进带 `tree_id`、有界 `failures` 与 `omitted_failures` 的报告里。

## 前言

线程管理器的难点很少落在“如何创建一个线程”，而落在两个同时成立的可见性要求上：成员表必须准确反映谁还活着，Guardian 策略的切换必须有一个所有观察者共享的提交点。若成员关系与发布状态分属两把锁，中间窗口就会让新线程看见旧策略，或让已移除线程继续参与一次发布。

Codex 把这两件事收进同一个 `RwLock<ThreadRegistryState>`，再用修订号把锁外的策略加载与锁内的提交动作连接起来。共享指令与树级关闭则处理另外两个边界：包装器由谁续命，以及关闭失败如何被有界记录。

> **核心命题卡**
> - **核心问题**：在共享状态、弱引用生命周期与树级并发关闭同时存在时，如何让“可见性”和“清理”都发生在可判定的原子边界内？
> - **核心判断**：锁只保护成员关系与发布状态；策略加载与会话更新在锁外完成，再用单调修订号提交；共享包装器只由强引用持有者续命；关闭失败以固定结构、有界集合与省略计数收口。
> - **适用边界**：只讨论 `registry.rs`、`shared_instructions.rs`、`shutdown.rs` 三个模块的源码机制；不覆盖线程调度、模型调用与网络层。
> - **跳读索引**：锁域与发布 → §1–§2；弱引用根表 → §3–§4；树级关闭报告 → §5；失效边界 → §6；总结反查 → 文末。

---

## §1 单一锁域把成员关系与发布状态绑在同一原子边界

`registry.rs` 中的 `ThreadRegistryState` 同时持有 `threads: LiveThreads`、`last_guardian_revision`、`published_guardian_revision` 与 `guardian_refresh: Option<watch::Receiver<()>>`。`LiveThreads` 是 `HashMap<ThreadId, Arc<CodexThread>>`，因此“线程还在不在”与“哪一版策略已发布”共享同一个写锁临界区。

![图 1 · ThreadRegistry 的锁域切分与 Guardian 原子发布](/images/codex-thread-registry-guardian-lock.svg)

> **图 1**：`ThreadRegistry` 用一把 `RwLock` 同时保护成员表与 Guardian 发布状态，`reserve_guardian_policy_revision` 在锁内推进修订号，策略加载与会话更新在锁外完成，发布阶段只提交 `published_guardian_revision`；`remove` 在同一写锁内完成成员移除、`forget_v2_residency` 与 `revoke_ema`。

把两类状态放进同一把锁，直接消除了“先从成员表删除、再从发布状态撤销”这类跨锁补偿。写锁持有期间，成员移除与发布提交不会交错；读侧看到的要么是旧成员表配旧发布，要么是新成员表配新发布。

| 方案 | 成员可见性 | 发布可见性 | 主要风险 |
| --- | --- | --- | --- |
| 两把独立锁 | 由成员锁保证 | 由发布锁保证 | 中间窗口出现成员与策略版本错配 |
| 单锁但锁内加载策略 | 同一临界区 | 同一临界区 | 锁内加载拉长写锁，阻塞读与移除 |
| 单锁 + 锁外加载 + 修订号 | 同一临界区 | 由修订号提交 | 需要维护 `last` 与 `published` 两个版本 |

> **表 1**：两把锁会制造成员与策略的版本错配；单锁内加载会拉长临界区；单锁加修订号才把一致性与锁持有时间同时压住。

表中的第三行才是 `registry.rs` 的结构。锁只负责“状态提交”，不负责“策略计算”；这让写锁临界区保持短小，同时把跨锁一致性问题转化为一个可比较的修订号问题。

把三个模块放回一条生命周期上看，链路就清楚了：创建线程时登记强引用，子线程通过共享包装器继承指令，`remove` 在写锁内撤销成员与两侧运行时驻留，树级关闭再把剩余子节点收进报告。后文沿这条链路依次展开。

---

## §2 修订号把锁外计算收敛为一次原子发布

`reserve_guardian_policy_revision` 在写锁内执行 `checked_add(1)`，把 `last_guardian_revision` 推进一格。溢出时返回固定文案 `"Guardian observation revisions exhausted"`，而不是回绕到零；否则一个旧发布可能与新发布共享同一个版本号。

修订号保留成功后，锁被释放，策略加载与会话更新在锁外执行。它们不在锁内运行；无论具体耗时来自哪里，只要留在写锁内，成员查询与线程移除都会被拖住。发布阶段重新进入锁内，只把结果提交到 `published_guardian_revision`，并在同一状态里保留 `guardian_refresh` 观察端。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
struct ThreadRegistryState {
    // LiveThreads 即 HashMap<ThreadId, Arc<CodexThread>>
    threads: LiveThreads,
    last_guardian_revision: u64,
    published_guardian_revision: u64,
    guardian_refresh: Option<watch::Receiver<()>>,
}

impl ThreadRegistryState {
    // 签名取自 evidence-manifest.md：reserve_guardian_policy_revision(&mut self) -> std::io::Result<u64>
    fn reserve_guardian_policy_revision(&mut self) -> std::io::Result<u64> {
        // 不变量 1：修订号只在写锁内单调递增，溢出即失败，绝不回绕
        match self.last_guardian_revision.checked_add(1) {
            Some(next) => {
                self.last_guardian_revision = next;
                Ok(next)
            }
            // 错误文案固定为修订耗尽
            None => Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "Guardian observation revisions exhausted",
            )),
        }
    }
}
```

`last` 与 `published` 的分离是这套机制的关键。`last` 表示“已经保留、正在计算”的修订，`published` 表示“观察者已经可以看到”的修订；两者之间的差距就是锁外计算的窗口。发布只推进 `published`，读侧因此不会看到半成品。

`u64` 的溢出在实践中几乎不可达，但 `checked_add(1)` 的意义不在热路径性能，而在把“版本号回绕”从隐式错误变成显式错误。对长生命周期进程，这类边界检查属于发布协议的一部分：宁可让一次保留失败，也不让两个不同策略共享同一个版本号。

乱序提交的约束可以拆成三步：

1. 任务 A 保留修订 10，任务 B 保留修订 11。
2. B 先完成并提交，`published_guardian_revision` 推进到 11。
3. A 后完成；若保留值 10 不大于已发布值，A 丢弃结果，不得回写。

`guardian_refresh` 的类型是 `Option<watch::Receiver<()>>`，从类型看它是刷新通知的观察端。`Some` 表示注册表挂载了观察端，`None` 表示当前没有观察端；它是可选字段，不参与修订号比较，也不改变发布的原子性。

`remove` 走的是同一把写锁，但路径更短：从 `LiveThreads` 删除线程后，立即调用 `local_agent_runtime.forget_v2_residency` 与 `mcp_runtime.revoke_ema`。成员消失与两侧运行时清理处于同一个独占临界区，避免出现“注册表已无此线程、运行时仍保留其驻留”的窗口。

`services` 是 `ThreadRegistry` 持有的运行时句柄集合，提供 `local_agent_runtime` 与 `mcp_runtime` 两条清理路径；源码调用点把它简写为 `services.`，下方的机制模型保留该写法。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
impl ThreadRegistry {
    // 签名取自 evidence-manifest.md：ThreadRegistry::remove(threads, id)
    fn remove(threads: &mut LiveThreads, id: &ThreadId) {
        // 不变量 2：成员移除与两侧运行时清理处于同一独占写锁临界区
        threads.remove(id);
        // services 为注册表持有的运行时句柄集合，源码中经 self 访问
        services.local_agent_runtime.forget_v2_residency(*id);
        services.mcp_runtime.revoke_ema();
    }
}
```

这段删除路径说明：线程移除不是一次 map 删除，而是一次跨运行时的收尾。`Arc<CodexThread>` 让线程句柄可以被多个观察者共享，但也意味着注册表必须显式告诉两侧运行时“这个线程的驻留与 EMA 状态不再有效”。

仅从 `LiveThreads` 删除条目并不会自动通知 `local_agent_runtime` 与 `mcp_runtime`；`forget_v2_residency` 与 `revoke_ema` 是显式的失效动作。它们与成员移除同临界区，使“注册表不可见”与“运行时已清理”成为同一个提交。

---

## §3 弱引用根表把包装器生命周期交给强引用持有者

共享指令包装器是一个可被多个线程复用的 `Arc`：单线程有自己的 provider，根线程把 provider 包装成共享实例，供子线程委托查询。`roots` 记录的正是“哪个根线程注册了哪个共享包装器”。

`shared_instructions.rs` 的 `roots` 是 `Mutex<HashMap<ThreadId, Weak<SharedThreadInstructionsProvider>>>`。注册表为每个根线程只保存 `Weak`，因此根条目本身不会延长包装器的寿命；真正决定包装器是否存活的是仍持有强引用的存活子线程。

`roots` 用 `Mutex` 包住 `HashMap`；`retain` 需要可变借用，因此剪枝必须在互斥访问内完成。`Weak` 条目与剪枝动作因此共享同一个锁域，而不是分散在无锁的旁路结构里。

![图 2 · 共享指令的弱引用根表与防自委派](/images/codex-shared-instructions-weak-root.svg)

> **图 2**：`SharedThreadInstructionsProviders` 的每个根条目只存 `Weak`，`roots.retain(|_, provider| provider.strong_count() > 0)` 剪除失效项；存活子线程的强引用让 `provider` 继续存在，`!Arc::ptr_eq(provider, &shared)` 则阻止共享包装器把自身写回槽位。

清理动作是 `roots.retain(|_, provider| provider.strong_count() > 0)`。计数归零的条目被移出表，计数仍大于零的条目保留。这个判断把“根线程是否卸载”与“包装器是否还存在”解耦：根卸载不代表包装器死亡，只要还有子线程持有强引用。

当 `provider.share_with_subagents()` 为假时，代码清空 `existing.replace(None)`，并直接返回非共享的 `provider`。共享槽位因此不会被一个明确不共享的包装器占用，后续查找也不会误以为存在可复用的共享实例。

| 方案 | 生命周期归属 | 根卸载后的继承 | 主要代价 |
| --- | --- | --- | --- |
| 全局广播 + 强引用缓存 | 注册表持有强引用，包装器常驻 | 不依赖子线程 | 根卸载后仍占内存，弱引用语义消失 |
| 每根克隆指令集 | 每个根各自持有副本 | 需要重新注入副本 | 副本随根数增长，更新难以保持一致 |
| 每根 `Weak` 登记 | 由存活强引用持有者续命 | 存活子线程可继承 | 查表后必须处理包装器已被释放 |

> **表 2**：弱引用根表把续命责任交给存活强引用；全局广播让包装器常驻，逐根克隆让指令副本随根数增长。

`shared_instructions.rs` 取第三种。根卸载后，只要还有子线程持有强引用，包装器就继续存活，未加载的根还能从这些子线程继承；代价是每次查表都要处理包装器已被释放的情形。

---

## §4 防自委派与根卸载继承共同维持包装器唯一性

共享写入前的 `!Arc::ptr_eq(provider, &shared)` 是一道身份检查。`existing.replace(provider)` 本身不做去重；若 `provider` 与 `shared` 指向同一个 `Arc`，写回就会让共享包装器委托给自身，形成自委派。

代码中的 `existing` 是共享槽位的可变引用，`shared` 是本次准备登记的共享包装器，`provider` 是当前线程解析出的候选包装器。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// roots: Mutex<HashMap<ThreadId, Weak<SharedThreadInstructionsProvider>>>
// existing: 共享槽位的可变引用；shared: 本次登记的共享包装器
roots.retain(|_, provider| provider.strong_count() > 0); // 不变量 3：弱引用归零即剪除

if !provider.share_with_subagents() {
    // 不变量 4：不共享的 provider 直接返回，同时清空既有共享槽位
    existing.replace(None);
} else if !Arc::ptr_eq(provider, &shared) {
    // 不变量 5：共享包装器绝不把自身写回共享槽位
    existing.replace(provider);
}
```

这道检查只认 `Arc` 的指针身份，不认业务 ID。只要两个 `Arc` 指向同一分配，`ptr_eq` 就为真；若同一逻辑对象被两个独立分配的 `Arc` 持有，`ptr_eq` 无法识别。工程上必须保证共享槽位与 `provider` 来自同一条 `Arc` 分配路径。

剪枝解决“条目是否还有效”，`ptr_eq` 解决“写回的是不是自己”；前者管生命周期，后者管身份。两条检查分别对应 `Weak` 的存活计数与 `Arc` 的指针同一性，缺一不可。

根卸载后的继承依赖同一套弱引用语义。根线程的 `Weak` 条目可能被剪除，但存活子线程仍持有强引用；未加载的根因此可以从存活子线程继承该包装器。继承成立的前提是至少有一个强引用没有消失。

---

## §5 树级关闭报告把不可控失败压缩为有界结构

`shutdown.rs` 负责卸载本地可控的空闲 MAv2 子节点，并把整棵树的关闭结果收进 `AgentTreeShutdownReport`。报告用 `tree_id: Uuid` 关联运行时实例，而不是 `ThreadId`；这使报告可以在线程标识之外定位一次树级关闭。

![图 3 · Agent 树关闭报告的有界失败收口](/images/codex-agent-tree-shutdown-report.svg)

> **图 3**：`shutdown.rs` 卸载本地可控的空闲 MAv2 子节点，把结果写入 `AgentTreeShutdownReport`；`tree_id` 关联运行时实例，`failures` 按记录顺序保留，超过上限后由 `omitted_failures` 计数，单条失败以 `OperationFailed { phase, error_kind }` 分类。

`failures` 是 `Vec<AgentTreeShutdownFailure>`，按记录顺序保留；`omitted_failures: usize` 在达到保留上限后继续计数。树级关闭可能记录多条失败，若把每条失败都塞进报告，报告本身就会变成第二个失败面；有界集合保留可诊断样本，计数器保留规模信息。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
struct AgentTreeShutdownReport {
    // 运行时实例关联 ID，不是 ThreadId
    tree_id: Uuid,
    // 按记录顺序保留；达到上限后不再追加
    failures: Vec<AgentTreeShutdownFailure>,
    // 达到保留上限后的省略计数
    omitted_failures: usize,
}

enum AgentTreeShutdownFailureReason {
    // 不变量 6：失败原因只保留阶段与稳定错误类别，不携带原始 payload
    // phase 与 error_kind 为 evidence-manifest.md 记录的字段名；具体类型由关闭流程定义
    OperationFailed { phase, error_kind },
}
```

单条失败使用 `AgentTreeShutdownFailureReason::OperationFailed { phase, error_kind }`；`phase` 标记失败发生的阶段，`error_kind` 是稳定、无 payload 的错误类别。报告因此可以比较与聚合，而不会把原始错误载荷带进结构。

- **错误分类**：只记录阶段与稳定错误类别，不携带原始载荷，报告可比较、可聚合。
- **保留顺序**：`failures` 按记录顺序追加，不重排序也不采样，失败序列因此可复现。
- **关联范围**：`tree_id` 指向运行时实例而非线程，报告不能直接按线程过滤，必须经实例反查整棵树。

| 方案 | 报告规模 | 完整性 | 主要代价 |
| --- | --- | --- | --- |
| 无界 `Vec` 全量保留 | 随失败数线性增长 | 完整错误序列 | 大量失败时报告本身成为第二个失败面 |
| fail-fast 直接中止 | 恒为单条 | 只看到首个失败 | 后续子节点未尝试，树无法有序收尾 |
| 有界 `failures` + `omitted_failures` | 恒定上限加一个计数 | 保留样本与规模 | 后半段的系统性模式可能被省略 |

> **表 3**：无界保留让报告随失败数膨胀，fail-fast 放弃后续收尾，有界集合加省略计数才同时守住规模与可诊断性。

`shutdown.rs` 取第三种：`failures` 保留可诊断样本，`omitted_failures` 保留规模信息，关闭流程无论遇到多少子节点失败都能返回结构稳定、规模有界的对象。完整错误链不在报告内，报告只保留稳定类别。

---

## §6 这些不变量在哪些条件下会失效

| 机制 | 成立前提 | 失效边界 | 代价 |
| --- | --- | --- | --- |
| 单一 `RwLock<ThreadRegistryState>` | 所有成员与发布路径都经过同一注册表 | 绕过注册表直接改 `LiveThreads`，原子性失效 | 写锁临界区必须保持短小 |
| 锁外加载 + 修订号 | 发布以 `reserve_guardian_policy_revision` 返回的修订号提交 | 调用方忽略修订号或重复发布，旧结果可能覆盖新结果 | 需要维护 `last` 与 `published` 两个版本 |
| `Weak` 根表 | 强引用由子线程或调用方持有 | 所有强引用同时消失，`provider` 被释放，根条目只能剪除 | 查表后必须处理包装器不存在 |
| `Arc::ptr_eq` 防自委派 | 共享槽位与 `provider` 来自同一 `Arc` 分配 | 逻辑同一但指针不同，检查无法识别 | 依赖指针身份而非业务 ID |
| 有界失败报告 | 失败经 `OperationFailed { phase, error_kind }` 归类 | 需要完整错误链排查时，payload-free 报告信息不足 | 省略计数只保留规模，不保留逐条细节 |

> **表 4**：五条机制各自的成立前提、失效边界与必须承担的代价；它们共同界定了这套线程治理模型的适用面。

- **绕过注册表**：单锁域的原子性只对经过 `ThreadRegistry` 的路径成立；直接改 `LiveThreads` 会让成员与发布重新分叉。
- **忽略修订号**：调用方若忽略保留值或重复发布，乱序完成的旧结果可能覆盖新结果。
- **强引用同时消失**：`provider` 被释放，根条目只能剪除，继承无从发生。
- **身份只看指针**：逻辑同一但 `Arc` 分配不同的包装器无法被 `ptr_eq` 识别。
- **报告放弃完整错误链**：payload-free 分类不足以做逐条根因分析。

这些边界不否定机制，而是界定了它的适用面：注册表是唯一写入入口，发布以修订号提交，包装器身份由 `Arc` 指针定义，失败诊断接受样本化。只要其中一条不成立，就应退回到对应的补偿手段。

---

## 总结与重点回溯

`ThreadRegistry` 把成员关系与 Guardian 发布放进同一把 `RwLock`，却把策略加载与会话更新留在锁外；修订号承担了跨锁窗口的提交语义，`remove` 则在同一写锁内完成成员移除与两侧运行时清理。共享指令用 `Weak` 根表把生命周期交给强引用持有者，再用 `ptr_eq` 阻止共享包装器自委派。

树级关闭报告把失败收束为 `tree_id`、有界 `failures` 与 `omitted_failures`，单条失败只保留 `phase` 与 `error_kind`。三个模块的共同点是：把不可控的外部工作移出临界区，把必须一致的提交压进一个可判定的原子边界。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| `RwLock<ThreadRegistryState>` 同时守住成员与发布 | 所有路径共用该注册表；绕过则原子性失效 | §1 | 图 1 / E-01 |
| `reserve_guardian_policy_revision` 锁内递增，加载在锁外 | 发布以修订号提交，溢出即失败 | §2 | 图 1 / 代码 1 / E-01 |
| `remove` 在同一写锁内调用 `forget_v2_residency` 与 `revoke_ema` | 清理必须与成员移除同临界区 | §2 | 代码 2 / E-01 |
| `roots` 存 `Weak` 并 `retain(strong_count() > 0)` | 强引用由子线程或调用方持有 | §3 | 图 2 / E-02 |
| `!Arc::ptr_eq(provider, &shared)` 防自委派 | 共享身份以 `Arc` 指针为准 | §4 | 图 2 / 代码 3 / E-02 |
| 根卸载后从存活子线程继承 wrapper | 至少一个子节点仍持有强引用 | §4 | 图 2 / E-02 |
| `AgentTreeShutdownReport` 的 `tree_id`、有界 `failures` 与 `omitted_failures` | 失败经 `OperationFailed { phase, error_kind }` 归类 | §5 | 图 3 / 代码 4 / E-03 |

> **表 5**：全文核心判据、成立前提、正文位置与图表/证据的反查索引。

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/thread_manager/registry.rs`（`ThreadRegistry` L33-44、`ThreadRegistryState` L39-44、`reserve_guardian_policy_revision` L47-53、`ThreadRegistry::remove` L66-72；锁外策略加载与会话更新见 L1-3）。
- **[E-02]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/thread_manager/shared_instructions.rs`（`SharedThreadInstructionsProviders` L14-65、`roots.retain` L29、`share_with_subagents` 分支 L31-39、根卸载继承 L42、`!Arc::ptr_eq` 防自委派 L44-49）。
- **[E-03]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/thread_manager/shutdown.rs`（空闲 MAv2 子节点卸载 L1、`OperationFailed { phase, error_kind }` L65-67、`AgentTreeShutdownReport` L71-80）。
