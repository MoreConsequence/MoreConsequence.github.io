---
title: "用 RAII 守卫与 Drop 兜底让 Agent 命令审批的终态事件恰好发布一次"
description: "以 openai/codex 的 command_approval.rs 为样本，拆解命令审批在等待、取消、交接与关闭四个阶段的发布责任归属，解释 Drop 为什么能兜底却不能充当关闭屏障，并给出可复用的六条不变量、选型对照与落地清单。"
publishedAt: "2026-12-08"
tags: ["Agent运行时", "Rust", "RAII", "异步取消", "事件流", "openai-codex"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 用 RAII 守卫与 Drop 兜底让 Agent 命令审批的终态事件恰好发布一次

**TL;DR：** 命令审批等待无上界，取消路径多于成功；`ItemStarted` 发出后若取消时漏发 `ItemCompleted`，消费者会永久显示“执行中”。`openai/codex` 用可武装、可解除的 RAII 守卫承载发布，`Drop` 兜底取消路径，`handoff()` 用 `take()` 交接所有权；`Drop` 只发出而非等待，存活性交给随令牌传递的 `TaskTrackerToken`。由此得到六条不变量：武装幂等、先登记后检查、发布责任唯一、归因单调细化、先发布后释放、析构不阻塞。

## 前言

一条命令从“请求执行”到“终态落账”，中间隔着一段由人类审批主导的空白期。Agent 已经向事件流声明了 `ItemStarted`，但命令还没有真正进入执行阶段。此时用户去开会、切走会话、关闭窗口，或者审批超时、turn 被中止、进程被回收，都会让这条命令停在“执行中”。对 UI、转录和审计消费者而言，没有终态事件就等于一个永久未完成的状态。

多数关于 RAII 的讨论停在资源释放：文件句柄、锁、连接。这里被守卫的不是内存，而是一笔**发布义务**。难点也不在“记得调用清理”，而在两个更隐蔽的约束：异步取消会在任意 `await` 点直接丢弃 future，代码根本走不到手写的收尾；会话关闭又必须等待终态事件发布完成，否则最后一条事件会落在已关闭的通道里。一个只会在析构时“尽力发一下”的守卫，解决不了第二个问题。

> **核心命题卡**
> - **核心问题**：命令审批横跨无上界的人类等待、沙箱重试与会话关闭，如何保证每条命令恰好发布一次终态事件，并且这次发布一定发生在关闭屏障之前？
> - **核心判断**：RAII 守卫提供取消路径的**覆盖**，`TaskTrackerToken` 提供关闭期的**排序**；两者缺一不可。`Drop` 是取消钩子，不是完成屏障，因此发布必须 detach，而存活性必须外置到令牌。
> - **适用边界**：适用于进程内、事件流驱动的命令执行生命周期；不覆盖进程被强杀后的崩溃恢复，也不把“令牌释放”等同于“事件已持久化”。
> - **跳读索引**：生命周期与六条不变量 → §1；取消与 RAII 建模 → §2；审批决定与所有权交接 → §3；关闭屏障与竞态反例 → §4；四种策略对照 → §5；失效边界 → §6；落地清单 → §7；索引反查 → 文末。

---

## §1 审批等待为什么必须被建模成一段有主的状态

事件流是一份两阶段契约：`ItemStarted` 开启一笔记录，`ItemCompleted` 关闭它。消费者并不关心中间发生了什么，只依赖这两个端点判断“还在跑”还是“已结束”。因此终态发布不是日志美化，而是状态机的提交动作；漏掉一次，消费者侧就多一条永远不会结束的记录。

本文的源码锚点统一指向 `openai/codex` 提交 `702e20e7` 的 `codex-rs/core/src/session/command_approval.rs`，下文行号均以该提交为准。

审批阶段之所以危险，是因为它有三个普通执行阶段没有的性质。第一，持续时间由人决定，没有超时上界，取消概率随时长累积。第二，取消来源分散在 UI 拒绝、turn 中止、策略拒绝、审批超时、会话关闭等多个入口，任何一个入口都可能直接丢弃等待中的 future。第三，同一个调用可能经历多次审批与沙箱重试，`start()` 会被重复调用，而在一次尚未交接的审批生命周期里，`ItemStarted` 只应出现一次。

![图 1 · 命令审批生命周期中的发布责任迁移](/images/fig-1-publication-ownership-lifecycle.svg)

> **图 1**：主路径把发布责任从守卫交给执行阶段，取消路径则由 `Drop` 兜底；两条路径最终都必须收敛到同一次 `ItemCompleted` 发布。

图 1 的关键不在节点数量，而在责任归属：`start()` 武装守卫之后，守卫是终态发布的唯一所有者；`handoff()` 把 `(started_at_ms, publication)` 交给执行阶段之后，责任随之转移；如果守卫在交接前被丢弃，`Drop` 必须替它完成发布。本文把这条链路上的约束归纳为六条不变量，后文所有代码切片都按同一编号引用：

1. **不变量 1 · 武装幂等**：守卫尚未交接时，重复 `start()` 不得二次武装，也不得发布第二个 `ItemStarted`。
2. **不变量 2 · 先登记后检查**：发布令牌必须先于 `is_closed()` 判定登记，关闭流程才可能看见并等待它。
3. **不变量 3 · 发布责任唯一**：任一时刻只有一个所有者负责终态发布，交接用 `take()` 完成，`Drop` 只在未交接时兜底。
4. **不变量 4 · 归因单调细化**：中断状态默认按“未执行”归因，批准后升级为失败；超时不能记成用户拒绝。
5. **不变量 5 · 先发布后释放**：`ItemCompleted` 发送完成后才释放令牌，关闭屏障不能先于终态事件。
6. **不变量 6 · 析构不阻塞**：`Drop` 只做后台交接，存活性由令牌保证，而不是由析构函数同步等待。

有了这六条，后面的源码细节就不再是零散技巧，而是同一份契约在不同阶段的展开。

---

## §2 取消不是异常分支，而是 Rust 异步执行的最低成本出口

Rust 的 future 是惰性状态机，取消的方式不是抛异常，而是在 `await` 点把 future 直接丢掉。被丢弃的 future 不会再被 poll，`await` 之后的代码一行都不会执行，但已经构造的局部变量会按作用域析构。这个语义决定了：任何写在 `await` 之后的“手工收尾”都无法覆盖取消路径；在进程仍然存活的前提下，只有实现了 `Drop` 的对象能在所有路径上获得一次执行机会。

`CommandApproval` 正好是专门为这次调用存在、并且跨越审批与沙箱重试的对象。`command_approval.rs:35` 把它定义成 `Option<Box<ProposedCommand>>`。把它做成守卫，等于让“取消”这个最容易被遗漏的出口，天然拥有一段可执行代码。

下面的代码按清单记录的行为重写，属于机制提炼模型，不是仓库原文；辅助函数与签名只求表达顺序，不宣称逐字一致。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
impl CommandApproval {
    fn start(&mut self, session: &Arc<Session>, turn: &Arc<TurnContext>, request, cwd) -> Result<()> {
        // 不变量 1：已武装就视为已开始，沙箱重试不会发布第二个 ItemStarted
        if self.0.is_some() {
            return Ok(());
        }
        // 不变量 2：先登记发布令牌，再检查会话是否已关闭
        let publication = session.approval_publications.token();
        if session.approval_publications.is_closed() {
            return Err(ApprovalRequestFailed);
        }
        let mut item = CommandExecutionItem { status: InProgress, .. };
        let event = session.prepare_item_started(&item, &turn, &request, &cwd);
        session.send_event_raw(EventMsg::ItemStarted(event));
        self.0 = Some(Box::new(ProposedCommand {
            publication,                  // 关闭屏障从这一刻起可见
            interrupted_status: Declined, // 不变量 4：默认按“未执行”归因
            session, turn, item,
            started_at_ms: now_ms(),
        }));
        Ok(())
    }
}
```

### 先入伙再验票，而不是先验票再入伙

`start()` 的顺序值得单独拆开。代码先取 `publication = session.approval_publications.token()`，再判断 `is_closed()`。如果反过来，关闭流程可能在“检查通过”和“登记令牌”之间完成排空并返回；随后登记的令牌已经不属于任何等待集合，终态事件会发往一个已经关闭的会话。先登记则把竞态压缩成一个安全分支：关闭方要么已经看见令牌并等待它释放，要么还没开始关闭；最坏情况是本次审批随后发现已关闭并返回错误，令牌被立即丢弃，代价只是一次短暂的计数抖动。

这个模式和内存回收里的“先登记读者、再验证指针”同源：验证本身无法阻止对象在验证后被回收，只有先让回收方看见你的存在，验证结果才有意义。审批登记也一样，`is_closed()` 只是决定“还要不要继续”，真正提供保护的是已经入账的令牌。

另一个细节是 `start()` 先发送 `ItemStarted`，再把守卫置为 `Some`。这保证正常路径上“事件已发布”与“守卫已武装”紧邻，但也意味着进程若在两步之间被强杀，会留下一条没有终态的已开始事件。进程级崩溃不在任何进程内守卫的覆盖范围内，这一点留到 §6 展开。

---

## §3 发布责任必须在 handoff 处完成一次性交接

审批决定和命令执行是两个阶段。如果批准回调立刻发布 `ItemCompleted`，执行结果就无处安放；如果等执行结束再发布，拒绝、超时和中止又会在交接前留下空洞。唯一自洽的分配是：决定阶段只改写归因，发布责任继续留在守卫；直到 `handoff()` 把执行所需的信息交出去，责任才随所有权一起转移。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
impl PendingApproval {
    fn resolve_command(&mut self, decision: ReviewDecision) {
        match decision {
            // 不变量 3：批准只改状态，守卫继续持有发布责任，等待 handoff
            Approved | ApprovedForSession | ApprovedExecpolicyAmendment => {
                // 不变量 4：批准后中断属于失败，而不是用户拒绝
                self.command.approved();
            }
            NetworkPolicyAmendment(Allow) => {
                self.command.approved();
            }
            NetworkPolicyAmendment(_) => self.command.finish(Declined),
            // 不变量 4：拒绝与中止归 Declined，超时归 Failed
            Denied | Abort => self.command.finish(Declined),
            TimedOut | ApprovedMcpPolicyAmendment => self.command.finish(Failed),
        }
    }
}

// 审批请求本身失败时的收尾
async fn fail_exec_approval(pending: &mut PendingApproval, approval_id, turn_id) {
    pending.command.fail().await; // 先发布失败终态
    pending.reply(ReviewDecision::denied("approval request failed"));
}
```

`approved()` 把 `interrupted_status` 从 `Declined` 改成 `Failed`（`command_approval.rs:117-121`），而 `ProposedCommand` 仍留在守卫里，直到 `handoff`。这个改写解决的是一个具体的归因错误：命令已经获得批准，只是在真正启动前被取消，此时报告“用户拒绝”会冤枉用户，也会污染审批通过率。批准之后的中断属于执行侧失败，`Failed` 才是诚实的描述。

`resolve_command` 的映射可以用一张表完整展开。它的价值不在于记住每个分支，而在于看清两档状态如何被复用，以及哪些语义被合并了。

| 审批决定 | 守卫是否保留 | 终态 | 归因解释 |
| --- | --- | --- | --- |
| `Approved` / `ApprovedForSession` | 是 | 待 `handoff` 后由执行阶段决定 | 已授权，尚未启动 |
| `ApprovedExecpolicyAmendment` | 是 | 待 `handoff` 后由执行阶段决定 | 策略修订后授权 |
| `NetworkPolicyAmendment(Allow)` | 是 | 待 `handoff` 后由执行阶段决定 | 网络策略放行 |
| `Denied` | 否 | `Declined` | 用户明确拒绝 |
| `Abort` | 否 | `Declined` | 编排层中止，与拒绝共用一档 |
| `NetworkPolicyAmendment(非 Allow)` | 否 | `Declined` | 策略拒绝 |
| `TimedOut` | 否 | `Failed` | 超时不是用户拒绝 |
| `ApprovedMcpPolicyAmendment` | 否 | `Failed` | 按现有映射归入失败 |

> **表 1**：审批决定到终态归因的完整映射。批准分支保留守卫，其余分支以两档状态收尾，`Abort` 与 `Denied` 的语义合并是这套枚举的固有损失。

表 1 里最容易被忽略的是最后两行。`TimedOut` 归入 `Failed` 符合直觉：没有人拒绝，只是等待耗尽。`ApprovedMcpPolicyAmendment` 归入 `Failed` 则说明映射不是从变体名称推导出来的，而是一张手写策略表。只要这个 `match` 不设通配分支，新增 `ReviewDecision` 变体就会在编译期迫使作者表态；这是 Rust 枚举在这里提供的实际收益，比运行时默认值可靠。

`handoff()` 返回 `(started_at_ms, TaskTrackerToken)`（`command_approval.rs:99-103`）。两个值放在一起并非偶然：`started_at_ms` 负责时长计量，令牌负责关闭期存活性，它们共同构成“执行阶段接手”的完整契约。此后终态由执行侧发布，守卫已经被 `take()` 解除武装：`self.0` 回到 `None`，之后再触发 `Drop` 只会走空分支，不会重复发布。清单没有覆盖执行阶段内部的发布实现，本文也不对它做超出证据的推断。

审批请求本身失败时还有一条独立出口：`fail_exec_approval` 先调用 `pending.command.fail().await` 发布失败终态，再回复 `denied("approval request failed")`（`command_approval.rs:184-190`）。顺序反过来，UI 会先收到拒绝回复，条目却还挂在执行中，直到后台收尾才补齐终态。

---

## §4 关闭屏障为什么不能交给析构函数

会话关闭时需要等待在途的发布任务，否则最后一条 `ItemCompleted` 可能落在已经关闭的事件通道里。问题在于，`Drop` 不能 `await`：它运行在同步析构路径上，可能发生在运行时工作线程、取消栈展开，甚至运行时的关闭过程中。把异步发送塞进 `Drop` 并同步等待，可能把关闭流程本身拖进死锁。

`openai/codex` 的拆分方式是：`Drop` 只负责把发布任务 detach 出去，真正的等待交给 `TaskTrackerToken`。`complete()` 里的顺序则是另一条不变量：先写状态、发送事件，最后才释放令牌。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
impl ProposedCommand {
    fn publish_completion(self, status: CommandExecutionStatus) {
        // 不变量 6：析构不能 await，只能把发布 detach 到后台任务
        // 令牌随 self 一起进入新任务，关闭方因此仍能看见这笔发布
        drop(tokio::spawn(self.complete(status).in_current_span()));
    }

    async fn complete(mut self, status: CommandExecutionStatus) {
        self.item.status = status;
        self.session.send_event_raw(EventMsg::ItemCompleted(self.item.event()));
        // 不变量 5：终态事件发送完成后，才释放发布令牌
        drop(self.publication);
    }
}

impl Drop for CommandApproval {
    fn drop(&mut self) {
        if let Some(command) = self.0.take() {
            // 不变量 3：未 handoff 时，守卫仍是终态发布的唯一所有者
            let status = command.interrupted_status;
            command.publish_completion(status);
        }
    }
}
```

`publish_completion` 里的 `drop(JoinHandle)` 是有意为之：守卫不等待后台任务，否则又回到阻塞析构。`in_current_span()` 则保证脱离当前任务后，完成事件仍然落在原来的 tracing span 里；少了它，事故关联会把终态事件归到一个新的、没有 turn 上下文的 span 中。令牌藏在 `ProposedCommand` 内部随任务移动，关闭方只需要等待令牌，不需要知道任务被 spawn 到了哪里（`command_approval.rs:125-158`）。

![图 2 · 令牌登记顺序如何决定关闭竞态的结果](/images/fig-2-registration-order-race.svg)

> **图 2**：先登记令牌的路径让关闭流程看见并等待发布；先检查关闭的路径会在排空完成后才登记，终态事件因此落在关闭之后。

图 2 的下半部分值得用反例代码固定下来，因为它最容易被“看起来更自然”的写法引入：

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 失败反例，仅用于说明先检查后登记的竞态
fn start_racy(&mut self, session: &Session) -> Result<()> {
    // 反例：先看关闭标志，再登记令牌
    if session.approval_publications.is_closed() {
        return Err(ApprovalRequestFailed);
    }
    // 关闭流程可能恰在此处完成排空并返回
    let publication = session.approval_publications.token();
    // 不变量 2 已被破坏：令牌登记得太晚，关闭方不再等待
    self.0 = Some(Box::new(ProposedCommand { publication, .. }));
    Ok(())
}
```

反例的坏结果不是“偶尔多发一条事件”，而是“关闭流程已经认为没有在途发布，事件随后才到达”。这类时序缺陷在单机测试里很难稳定复现，因为窗口只在关闭与审批恰好交错时打开；它更适合用顺序审查和确定性调度测试来防守。

还有一层边界需要提前说明：令牌保证的是**会话级等待**，不是事件送达。若事件通道的消费者已经断开，或者运行时已经进入不可再 spawn 的阶段，令牌只能让关闭方多等一会儿，不能凭空创造一次成功发送。屏障与收据是两件事，混为一谈会让故障排查方向跑偏。

---

## §5 四种终态发布策略的工程对照

把问题抽象出来，终态发布有四种常见做法。它们在“取消路径覆盖”与“关闭期等待方式”两个维度上的差异，决定了为什么最终形态必须同时引入守卫与令牌。

![图 3 · 终态发布策略的定性选型分区](/images/fig-3-publication-strategy-quadrant.svg)

> **图 3**：横轴是取消路径覆盖度，纵轴按关闭期处理方式分为同步等待、异步跟踪等待与不等待三档；只有 RAII 守卫加令牌落进“异步跟踪等待 + 全覆盖”目标区，其余三种策略要么漏掉取消路径，要么让关闭失去确定性。

| 对比维度 | 手工 `finish` | 阻塞式 `Drop` | 后台发布无令牌 | RAII 守卫 + 令牌 |
| --- | --- | --- | --- | --- |
| 取消覆盖 | 只覆盖显式返回，`await` 点取消全漏 | 覆盖析构路径 | 覆盖析构路径 | 覆盖析构与重试路径 |
| 关闭期处理方式 | 由每个调用方自行保证 | 同步等待，易把关闭流程锁死 | 关闭方不知情，终态可能丢失 | 关闭方等待令牌 |
| 析构阻塞风险 | 无 | 高 | 无 | 无 |
| 责任位置 | 分散在每个返回点 | 集中在析构 | 集中在析构 | 集中在武装与交接边界 |
| 主要失效 | 漏路径、重复发布 | 运行时停机死锁 | 会话先关闭 | 进程级 abort、通道断开 |
| 代码侵入 | 高 | 中 | 低 | 中，需要令牌设施 |

> **表 2**：四种终态发布策略的工程选型对照。覆盖与排序是两个独立约束，任何只解决其中一个的方案都会在另一侧留下可复现的失效。

手工 `finish` 的问题不是开发者不细心，而是语言语义不允许它完整。取消发生在 `await` 点，future 被丢弃后，`await` 之后的 `finish` 没有任何执行机会；你无法在异步函数里写出等价于 `finally` 的跨 `await` 收尾，除非把收尾放进 `Drop`。

阻塞式 `Drop` 看似把覆盖和排序一次解决，实际把风险从“事件丢失”换成了“关闭死锁”。析构可能运行在运行时正在关闭的线程上，同步等待一个需要该运行时调度的任务，等待双方互相卡住。它还把析构变成了可能长时间不返回的路径，这在取消栈展开时尤其危险。

后台发布无令牌则是“看起来已经异步化了”的半成品：事件确实会发，但关闭方没有任何依据等待它。只要会话在任务被调度前完成关闭，终态就会落空。令牌的作用不是让发布变快，而是把“有一笔在途发布”变成关闭方可见的事实。

目标方案因此不是某个单点技巧，而是一次职责拆分：`Option<Box<ProposedCommand>>` 负责“谁在什么阶段拥有发布责任”，`TaskTrackerToken` 负责“关闭方要等谁”。前者用 `take()` 提供原子解除武装，后者用计数提供跨任务可见性。代价也很明确：`Drop` 中 spawn 的 `JoinHandle` 被丢弃，后台发布的 panic 不会在本地被观察到，只能依赖 span 与事件流排查；两态 `Option` 也无法表达“已交接”和“从未开始”的区别，这一点在 §6 会成为真实的反例土壤。

---

## §6 失效边界与反例为什么集中在交接与关闭两侧

### 进程级崩溃不受任何进程内守卫保护

`ItemStarted` 已经发出，进程随后被 `SIGKILL` 或宿主回收，`Drop` 不会运行，令牌也不会被释放。任何依赖进程内析构的完整性承诺，在进程边界上都失效。若事件流会被持久化或转发，消费侧需要一条“超过时限仍为 InProgress 即视为中断”的补偿规则；这条规则属于消费者契约，不能假装由守卫提供。

### 两档状态无法区分中止、拒绝与执行失败

`Declined` 同时承接用户拒绝、编排中止与网络策略拒绝，`Failed` 同时承接超时、批准后取消与执行失败（`command_approval.rs:162-180`）。如果业务需要区分“用户拒绝”与“系统中止”，仅靠终态字段不够，必须把原始 `ReviewDecision` 放进事件负载，或者扩展状态枚举。扩枚举的代价是每个消费者都要处理新分支；不扩的代价是审批质量指标失真。这是一个需要显式选择的权衡，不存在默认正确。

### `handoff` 之后 `Option` 回到 `None`，阶段辨识随之消失

`start()` 用 `self.0.is_some()` 判断“是否已武装”，但 `handoff()` 会把 `Some` 取走，`Option` 又回到 `None`。于是同一个 `None` 同时表示“从未开始”和“已交接给执行阶段”。如果执行阶段存在任何回到 `start()` 的路径，守卫会再次武装并发布第二个 `ItemStarted`，不变量 1 只在“武装阶段”内成立，而不是在整个调用生命周期内成立。类型的编码在这里少了一个状态；防守方式是把生命周期改成显式枚举，或至少在执行阶段入口加断言，禁止重新进入审批武装。

### 令牌保证等待，不保证送达与持久化

`TaskTrackerToken` 让会话关闭等待发布任务结束，但它不保证事件通道仍然可写，也不保证消费者收到、落盘或重放。运行时若已无法再 spawn，`publish_completion` 的后台任务本身也可能无法执行。把令牌当成端到端交付凭据，会掩盖真正的故障点：是发布任务没跑，还是跑了但发送失败，还是发送成功但消费者没读。观测上必须把这三段分开，否则“终态恰好一次”只是一句本地承诺。

---

## §7 可直接落地的决策清单

1. 先画出生命周期的全部 `await` 点，把每一个都当作取消点；终态发布责任必须由一个跨越所有这些点的对象持有。
2. 用“武装/解除”表达发布责任，而不是在每个返回路径手写 `finish`；解除只允许发生在明确的所有权交接处。
3. 交接用 `take()` 完成，交接后由接手方独占发布责任；守卫的 `Drop` 只处理“尚未交接”的兜底。
4. 关闭感知的登记一律先取令牌、再查关闭状态；任何“先检查后登记”的写法都要按竞态缺陷处理。
5. 终态事件发送完成后再释放令牌，把释放放在 `complete()` 的最后一步，而不是发送之前。
6. `Drop` 中不做同步等待；需要等待的存活性交给会话级跟踪器，并确保令牌随任务一起移动。
7. 中断状态默认取最保守的归因，批准后升级；超时、拒绝、中止分别落档，映射表要作为策略显式评审。
8. 为四个取消点各写一条确定性测试：等待回复时取消、批准后交接前取消、交接瞬间取消、关闭过程中取消；每条都断言恰好一次终态事件。

---

## 总结与重点回溯

回到开头那条停在“执行中”的命令：它缺的不是一条日志，而是一次状态的提交。审批等待把人类延迟引入了运行时状态机，取消又让“收尾代码”成为最不可靠的假设；`openai/codex` 的答案不是写更多分支，而是把发布义务交给一个跨越整段生命周期的守卫，再用令牌把“后台发布”重新纳入关闭屏障。

这套设计的可迁移结论可以压缩成一句话：**RAII 解决谁来发，令牌解决关闭方等谁；把两者混成一个析构函数，就会在取消或关闭的一侧失守。** 守卫的覆盖来自析构语义，排序来自外部可见的计数，归因来自显式的策略表；三者各自独立，也各自有边界。理解这些边界，比记住 `Option<Box<...>>` 的写法更重要。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表或证据 |
| --- | --- | --- | --- |
| 终态发布责任由跨越审批与启动间隙的单一所有者持有 | 交接后责任转移给执行阶段，守卫不再兜底 | §1 / §3 | 图 1 / `command_approval.rs:99-103` |
| 取消路径的完整性只能靠 `Drop` 兜底 | 覆盖 future 丢弃与正常展开，不覆盖进程强杀 | §2 / §6 | 图 1 / `command_approval.rs:151-158` |
| 发布令牌必须先登记后检查关闭 | 令牌保证关闭等待，不保证事件送达 | §2 / §4 / §6 | 图 2 / `command_approval.rs:38-96` |
| 终态事件发送完成后才释放令牌 | 消费者断开或运行时不可调度时仍可能失败 | §4 | 图 1 / `command_approval.rs:125-148` |
| 归因状态按决定类型显式映射 | 两档状态合并了拒绝、中止、超时与执行失败 | §3 / §6 | 表 1 / `command_approval.rs:162-180` |
| `Drop` 不阻塞，存活性外置到令牌 | 需要会话级跟踪器配合，不能单独成立 | §4 / §5 | 图 3 / `command_approval.rs:151-158` |
| 武装幂等只在 `handoff` 之前成立 | 交接后 `Option` 回到 `None`，重新进入会再次武装 | §6 | `command_approval.rs:38-96` / `99-103` |

> **表 3**：全文判据、失效前提与证据锚点的回溯索引。每一条都能回到具体源码区间与图示，不依赖记忆中的二手转述。

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/command_approval.rs:L22-L191`——`CommandApproval` 的 `start` / `handoff` / `approved`、`ProposedCommand` 完成发布与 `Drop` 兜底。
