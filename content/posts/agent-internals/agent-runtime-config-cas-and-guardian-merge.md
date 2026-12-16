---
title: "长驻 Agent 的运行时配置刷新必须用指针 CAS 与单调修订号阻断静默回退"
description: "以 openai/codex @ 702e20e7 的 config_refresh.rs 为源码锚点，拆解用户、MCP 与 Guardian 三路配置刷新如何在并发换代中不互相覆盖。核心机制是把提交收敛为 Arc 指针 CAS，用 Weak<Config> 快照谱系给 MCP 刷新一个可证明的前滚例外，再用单调修订号与云配置绑定状态守住策略授权边界。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "运行时配置", "并发控制", "CAS", "Codex"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 长驻 Agent 的运行时配置刷新必须用指针 CAS 与单调修订号阻断静默回退

**TL;DR：** 长驻 Agent 的配置刷新不是给一个结构体赋值，而是一次跨多个一致性域的提交。用户编辑、MCP 企业认证撤销与 Guardian 策略下发可能同时读取同一个旧配置；直接写入会让后完成的旧副本覆盖新策略。`openai/codex` 的做法是把提交收敛为 `Arc::ptr_eq` 的指针 CAS，只有 MCP 作用域能在 `Weak<Config>` 谱系连续时前滚合并，并用严格单调的修订号与云配置绑定状态决定策略是否仍可信。拒绝授权也不等于拒绝普通变更——`Suspended` 会撤销企业授权，同时继续发布普通配置。

## 前言

一个跑了几小时的 Agent 会话里，配置可能同时被三路人改写：用户在界面里调整审批设置，云端把某个 MCP 企业认证标记为停用，Guardian（策略审查方）又下发了一份新的策略快照。三路刷新都可能先读到同一个旧 `Arc<Config>`，再各自构造候选配置；谁最后写入，谁就决定下一轮工具调用看到什么。

如果提交只是把新值赋给当前指针，后完成的旧副本会把先完成的新策略覆盖掉。更隐蔽的失败发生在授权边界：一次已经撤销的企业认证，可能被另一个刷新用旧配置重新带回来；一个已经退休的企业服务器名，可能被普通认证顶替。这类错误不会立刻报错，只会让后续的工具调用在错误的权限下运行。

本文只以 `openai/codex @ 702e20e7` 的 `codex-rs/core/src/session/config_refresh.rs` 为源码锚点。代码块是按该文件机制提炼的模型，模型中的状态字段是抽象命名，方法名与类型名严格对应实读记录；不伪造仓库路径，也不补写未读的内部实现。行号与行为均以 `evidence-manifest.md` 为准。

> **核心命题卡**
> - **核心问题**：当用户、MCP 与企业策略三路刷新并发读写同一份运行时配置时，如何保证旧副本不覆盖新授权、撤销不被普通认证复活、活动 turn 不被中途换轨？
> - **核心判断**：把配置刷新建模为带前置条件的提交；用 `Arc::ptr_eq` 指针 CAS 守根代际，用 `Weak<Config>` 谱系给 MCP 刷新一个可证明的前滚例外，用严格单调修订号守策略顺序，用 `CloudConfigBundleBinding` 状态守信任根，并把锁内判定与锁外副作用切开。
> - **适用边界**：适用于配置含权限或策略、存在多个写入者且会话长驻的系统；单写入者、不可变配置或允许字段级自动合并的场景不需要这套复杂度。CAS 失败时本机制只返回 `Stale`，不会猜测字段级合并。
> - **跳读索引**：问题模型 → §1；指针 CAS → §2；谱系前滚 → §3；策略双门禁 → §4；锁边界与 turn 一致性 → §5；反例与决策清单 → §6；判据反查 → 总结。

---

## §1 配置热刷新的真正难点是多个一致性域同时换代

把配置刷新当成一次事务，问题就清楚了：每个刷新都持有读取时的基座，计算一个候选值，再试图提交。没有基座校验，提交就是盲写；没有策略版本，旧候选可以在新策略之后落地；没有信任根状态，一份来源已经失效的策略仍会被当成权威。

因此，长驻会话的配置至少包含四个互相独立的一致性域：

- **根指针代际**：此刻发布的 `Arc<Config>` 到底是哪一代，候选配置又是从哪一代读出来的。
- **策略修订号**：这份 Guardian 策略是否严格新于已发布的策略，还是旧快照或重复重放。
- **信任根状态**：`CloudConfigBundleBinding` 是否仍为 `Current`，这份策略的来源是否仍具备授权资格。
- **turn 快照**：正在执行的 turn 是否允许中途更换 capture policy，还是只能影响下一代 turn。

这四个域不能被同一个版本号粗暴覆盖，也不能只靠一把锁保证正确。根指针管的是「哪一代配置」，修订号管的是「哪一份策略更新」，绑定状态管的是「策略来源是否仍然可信」，turn 快照管的是「正在执行的工作能否中途换轨」。它们的失效方式不同，门禁也必须分开。

一个全局版本号只能回答「配置有没有变」，不能回答「这份策略是否更新」「来源是否仍可信」「活动 turn 是否该换轨」；把四个问题压成一个计数器，必然在某个维度上丢失判据。

![图 1 · 运行时配置刷新的提交路径与锁边界](/images/fig-1-refresh-commit-path.svg)

> **图 1**：配置刷新被切成锁内判定与锁外副作用两段，指针 CAS 与绑定门禁共同决定候选配置能否成为新一代 current。

图 1 的路径有一个容易被忽略的顺序：`resolve_runtime_refresh` 在进入 state 锁的提交段之前完成，锁内只做 CAS、绑定判定与指针替换，`quiesce_ema().await`、`schedule_mcp_prewarm()` 与事件发射全部留到锁外。这个顺序不是排版偏好，而是让「配置是否正确」与「配置生效要等多久」解耦。

如果把这个顺序反过来，先 quiesce 再提交，或者在锁内等待 MCP 资源重建，一次慢刷新就会让其他刷新排队，等待配置的工作也只能继续等。配置层只负责给出一个可信的新一代，副作用层负责把它落实到运行时；两层的失败语义不同，不能混在一个临界区里。

---

## §2 指针 CAS 把提交点收敛为一次当前值校验

指针 CAS 解决的是第一个域。`refresh_config` 接收调用方读取时的 `expected_config: Arc<Config>` 与候选 `next_config: Config`，在 state 锁内先比较 `Arc::ptr_eq(current, expected_config)`。这里比较的是分配身份，不是字段值：它证明的是「你读到的正是此刻发布的那个对象」，而不是「两个配置看起来一样」。

字段相等会带来两个问题。其一，配置可能很大，深比较把一次提交变成一次全量扫描；其二，两个内容暂时相同但来自不同谱系的配置会被误认为同一代，后续的谱系证明与作用域判断就失去依据。指针身份把这两个问题一起消掉，代价是调用方必须保留读取时的基座，不能只传一个扁平的新值。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 模型变量：guard.current 为当前 Arc<Config>，guard.snapshots 为 Weak<Config> 谱系。
async fn commit(state: &Mutex<State>, expected: Arc<Config>, mut next: Config, scope: RuntimeConfigRefresh) {
    let mut guard = state.lock().await;
    // 不变量 1：expected 与 current 指针相等才允许直接提交。
    if !Arc::ptr_eq(&guard.current, &expected) {
        // 不变量 2：只有 MCP 作用域且谱系连续并包含 expected 时才能前滚。
        let lineage_ok = guard.snapshots.last().is_some_and(|w| w.as_ptr() == Arc::as_ptr(&guard.current))
            && guard.snapshots.iter().any(|w| w.as_ptr() == Arc::as_ptr(&expected));
        if scope != RuntimeConfigRefresh::Mcp || !lineage_ok {
            return ConfigRefreshOutcome::Stale;
        }
        // 不变量 3：前滚以 current 的 Guardian 策略为准。
        Arc::make_mut(&mut next).retain_guardian_policy_from(&guard.current);
    }
    // 不变量 4：绑定非 Current 时不得发布可信配置。
    match CloudConfigBundleBinding::read(&guard).status {
        CloudConfigBundleBindingStatus::Current => {}
        CloudConfigBundleBindingStatus::Stale => return ConfigRefreshOutcome::Stale,
        CloudConfigBundleBindingStatus::Suspended => {
            // 不变量 5：撤销企业授权，普通变更仍发布，结果标记 Rejected。
            guard.disable_mcp_enterprise_auth();
            guard.with_cloud_config_binding(None);
        }
    }
    // 不变量 6：锁内只替换指针，await 与事件发射留到锁外。
    guard.current = Arc::new(next);
}
```

这段模型里，CAS 失败并不直接等于拒绝。代码只给 MCP 作用域留了一个前滚例外，而且这个例外必须同时满足两个谱系条件。除此之外，所有作用域都返回 `ConfigRefreshOutcome::Stale`。`Stale` 不是异常，而是一个明确的提交结果：调用方读到的是旧世界，必须重新读取再决定是否重试。

把四种常见做法放进同一组约束，得到表 1 的工程选型对比。

| 方案 | 并发换代 | 策略回退 | 撤销传播 | 主要代价 |
| --- | --- | --- | --- | --- |
| 直接写入最新候选 | 后完成者覆盖先完成者 | 旧策略可以复活 | 撤销可能被旧副本抹掉 | 实现最简单，失败最隐蔽 |
| 全程大锁串行化 | 不会并发提交 | 仍要依赖修订号 | 可以传播 | resolve、await 与回调都进临界区，刷新与输入队列互相拖住 |
| 指针 CAS 加单调修订与绑定门禁 | 提交前校验基座 | 修订号拒绝旧策略 | Suspended 撤销授权并发布普通变更 | 需要维护 expected 基座、谱系与 Stale 重试 |
| 字段级三方合并 | 可以合并不同字段 | 仍需独立的策略版本 | 需要额外的撤销墓碑 | 合并语义复杂，权限字段不能靠自动合并 |

> **表 1**：四种配置刷新方案的工程选型对比；直接写入与全程大锁都无法同时满足并发换代、策略单调与撤销传播，指针 CAS 加谱系例外把三者拆成可独立验证的门禁。

表 1 的关键不是「CAS 比大锁快」，而是失败模式可解释。直接写入把并发冲突变成静默覆盖；全程大锁把冲突变成排队，但把 resolve、await 与事件回调都塞进临界区；字段级合并看似聪明，却无法安全处理权限字段——两个刷新都认为自己有权改 `approvals_reviewer` 时，自动合并没有足够的语义判断谁应该赢。

这条边界必须说清楚：本文的机制不提供字段级自动合并。CAS 失败就是 `Stale`，调用方重读后重新计算。这是有意的保守选择：配置里的授权字段不是可以随意求并集的普通数据。

---

## §3 快照谱系让 MCP 刷新可以前滚但不能覆盖已撤销的授权

CAS 失败后，代码没有一刀切返回 `Stale`。如果作用域是 `RuntimeConfigRefresh::Mcp`，并且 `state.guardian_config_snapshots` 的链头仍然指向当前配置、链中仍然包含调用方的 `expected_config`，这次刷新可以前滚。前滚不是把旧候选直接写回，而是先 `Arc::make_mut(&mut config).retain_guardian_policy_from(current)`，把当前配置的 Guardian 策略保留下来，再提交。

![图 2 · CAS 失败后唯一的前滚例外必须由谱系证明](/images/fig-2-lineage-carry-forward.svg)

> **图 2**：CAS 失败并不自动等于 Stale，只有 MCP 作用域能用一条仍存活的 Weak 谱系证明 expected 是 current 的祖先，并把 Guardian 策略锚定到 current。

两个谱系条件各管一件事。`snapshots.last()` 与 current 指针相等，说明记录链的末端就是此刻发布的配置，中间没有一条未入账的更新；`snapshots` 仍包含 `expected_config`，说明调用方的基座确实在这条链上，而不是来自另一条分叉。两个条件同时成立，才能把「旧基座」解释成「当前配置的祖先」。

这条链存的是 `Weak<Config>`，不是强引用。弱引用只证明祖先关系，不延长旧配置的生命周期；一旦某个旧配置已经无人持有，它的弱引用会被 `strong_count() == 0` 剪除，后续刷新再想以它为基座前滚就只能得到 `Stale`。这是安全优先于可用性的取舍：宁可不合并，也不让一条无法证明的谱系通过。

`Arc::make_mut` 在这里还有第二层作用。它只在 Arc 唯一持有时原地修改，否则先克隆再改；活动 turn 如果仍持有旧配置的 Arc，就不会被这次前滚改写。前滚合并因此既能更新根指针，又不会把正在执行的 turn 的配置快照改掉。

为什么只给 MCP 作用域开这个口子？从代码可观察的行为看，MCP 刷新携带的是服务器认证与资源缓存相关变更，而 Guardian 策略是另一条授权线；在保留 current 策略的前提下前滚，能避免一次并发的用户或策略刷新把 MCP 变更无谓地打成 `Stale`。这个例外被写死为「仅 MCP 加谱系成立」，不是所有作用域都能享受的通用合并。

---

## §4 单调修订号与绑定状态共同构成策略侧的双重门禁

`refresh_guardian_policy` 处理策略快照，`refresh_config` 处理普通配置提交；两条路径共享 state 锁与快照谱系，但门禁顺序不同。策略侧的第一道门禁是修订号。`refresh_guardian_policy` 在 state 锁内先比较 `snapshot.revision <= current.guardian_policy_revision`，成立就返回 `Stale`。这里用 `<=` 而不是 `<`：重复修订号也不会被重新应用。策略快照是权威断言，只有严格更新的修订号才配覆盖当前策略；相等意味着重放，旧值意味着回退，两者都不应该产生新的授权。

第二道门禁是 `CloudConfigBundleBinding::read`。在 Guardian 策略路径上，只要 `status != Current` 就返回 `Rejected`；在普通配置路径上，状态映射更细：`Current` 继续，`Stale` 返回 `Stale`，`Suspended` 撤销企业授权、把 binding 置为 `None`，并把结果标记为 `Rejected`，但普通变更仍然发布。

![图 3 · Guardian 策略刷新的双重门禁与三种结局](/images/fig-3-guardian-policy-gates.svg)

> **图 3**：同一个绑定状态在 Guardian 策略路径与普通配置路径上映射为不同结局，策略路径先过修订号闸门，再决定发布、Stale 或撤销授权。

同一个 `Stale` 绑定，在两条路径上结局不同，这是源码里一个容易被忽略的分歧。策略路径把「非 Current」统一视为不可授权：一份来源已经过期的策略快照，不能用来发布新权限。普通配置路径则区分「视图过期」与「授权被暂停」：前者只是基于旧视图，返回 `Stale` 让调用方重试；后者是信任根被撤，必须撤销企业授权，但不必连普通配置一起丢掉。

| 绑定状态 | Guardian 策略路径 | 普通配置路径 | 企业授权 | 普通变更 |
| --- | --- | --- | --- | --- |
| `Current` | 发布策略 | 继续提交 | 保持 | 发布 |
| `Stale` | 返回 `Rejected` | 返回 `Stale` | 保持 | 不发布 |
| `Suspended` | 返回 `Rejected` | 返回 `Rejected` | 撤销并把 binding 置为 `None` | 仍发布 |

> **表 2**：绑定状态不是布尔开关，Current、Stale、Suspended 在两条刷新路径上分别对应发布、重试与撤销授权三种不同副作用。

表 2 把「返回结果」与「副作用」分开看。`Rejected` 不等于什么都没发生：`Suspended` 分支会撤销企业授权、清空 binding，同时继续发布普通变更。把 `Rejected` 当成 early-return 的实现，会同时留下两个洞：企业认证没有撤销，普通配置也没有落地。

把这条规则写成不变量 5：企业授权撤销必须真正落到配置与运行时缓存；如果触发原因是 `Suspended`，结果还要标记为 `Rejected`，同时继续发布普通变更。

门禁顺序还带来一个边界：修订号闸门先于绑定门禁，意味着一份修订号已旧的 `Suspended` 快照会在策略路径上先得到 `Stale`，不会走到撤销分支。企业授权的撤销不能只依赖这条策略刷新；普通配置路径的 `Suspended` 分支仍要承担收权职责。

策略发布还有一条反直觉的规则：两项限制会照常写入设置，即使它们排除当前模型；代码切片只展示其中 `approvals_reviewer` 的写法。对应代码是 `Arc::make_mut(settings).approvals_reviewer = reviewer`。这意味着策略不以「当前模型还能不能用」为发布前提；如果因为不兼容就跳过发布，旧模型会在新限制下继续获得授权，形成策略空洞。正确顺序是先发布限制，再让模型选择在下一轮失败、回退或重新路由。

唤醒条件同样是一个独立门禁：只有 validation 成功、`was_blocked` 为真且 `!state.shutting_down` 时，才调用 `self.input_queue.pending_work_wake.notify_one()`。`was_blocked` 保证只唤醒确实在等策略的工作；`!shutting_down` 避免在拆除阶段把待处理工作重新拉起来。策略刷新因此不仅改变配置，还可能改变输入队列的阻塞状态。

`guardian_config_snapshots` 的维护也在这一节收口：如果 `last()` 不再指向上一个已发布配置，说明谱系出现断点，直接清空；随后剪除 `strong_count() == 0` 的弱引用，再把配置以 `Arc::downgrade(&config)` 推入。这条链是 §3 前滚例外的证据来源，必须保持线性、连续、可剪枝。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 按 refresh_guardian_policy 门禁顺序提炼；settings 为设置快照，修改后随新配置发布；validation 为策略校验结果。
async fn refresh_guardian_policy(&self, snapshot: &GuardianPolicySnapshot) {
    let mut state = self.state.lock().await;
    // 不变量 7：修订号严格单调，旧快照不得回滚新策略。
    if snapshot.revision <= state.current.guardian_policy_revision {
        return ConfigRefreshOutcome::Stale;
    }
    // 不变量 4：绑定不是 Current 时，策略快照不具备可信来源。
    let binding = CloudConfigBundleBinding::read(&state);
    if binding.status != CloudConfigBundleBindingStatus::Current {
        return ConfigRefreshOutcome::Rejected;
    }
    // 不变量 2 的谱系维护：last() 不连续则清空，剪除无人持有的弱引用。
    if !state.guardian_config_snapshots.last().is_some_and(|w| w.as_ptr() == Arc::as_ptr(&state.current)) {
        state.guardian_config_snapshots.clear();
    }
    state.guardian_config_snapshots.retain(|w| w.strong_count() > 0);
    state.guardian_config_snapshots.push(Arc::downgrade(&state.current));
    // 不变量 8：两项限制照常发布，即使它们排除当前模型。
    Arc::make_mut(&mut settings).approvals_reviewer = reviewer;
    // 不变量 9：validation 成功、was_blocked 且未 shutdown 时才唤醒输入队列。
    let (was_blocked, shutting_down) = (state.was_blocked, state.shutting_down);
    drop(binding); drop(state);
    if validation.is_ok() && was_blocked && !shutting_down {
        self.input_queue.pending_work_wake.notify_one();
    }
    // 不变量 6：锁外才发射配置变更事件。
    self.emit_config_changed_contributors();
}
```

这段模型把门禁顺序固定为修订号、绑定状态、谱系维护、限制发布、唤醒。顺序本身是语义：先证明策略更新，再证明来源可信，最后才允许写入与唤醒。把绑定检查放到修订号之前，或把唤醒放到锁内，都会改变失败时的副作用。

---

## §5 锁内判定锁外异步是刷新不拖死输入队列的结构前提

锁的边界在 `disable_mcp_enterprise_auth` 里最清楚。它在 state 锁内克隆 `original_config_do_not_use`，取消 `mcp_ema_cancellation()`，调用 `config.disable_mcp_enterprise_auth()`，让 `mcp_runtime.invalidate_resource_caches()` 失效，并以 `McpRefreshReason::EnterpriseAuthDisabled` 标记待刷新；随后释放锁，才执行 `quiesce_ema().await` 与 `schedule_mcp_prewarm()`。

这个顺序可以读成一条收权流水线：先取消在途的企业认证，再移除配置里的企业授权，然后让 MCP 资源缓存失效并标记脏，最后在锁外等待在途工作安静下来、重新预热。锁内只维护内存状态，锁外才处理需要等待的外部资源。若把 `quiesce_ema().await` 放进锁内，一次企业认证撤销就会阻塞所有需要同一把 state 锁的刷新，等待配置的工作也只能继续等。

这条收权流水线还有一个来自 `refresh_config` 的触发点。当 `resolve_runtime_refresh` 在 `RuntimeConfigRefresh::Mcp` 作用域下失败时，代码不会简单丢弃候选，而是把 `McpServerAuth::EmaAuth` 或 `ema_registration().is_some()` 的条目（下称 EMA 条目）保留下来，把 `retired.enabled` 置为 `false`，再调用 `disable_mcp_enterprise_auth()`。保留的不是可用服务器，而是一块墓碑：这个企业服务器名已经退休，后续修正刷新不能再用普通认证把它接回来。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 合并 refresh_config 的失败保留路径与 disable_mcp_enterprise_auth 的锁边界。
{
    let mut state = self.state.lock().await;
    let mut config = state.original_config_do_not_use.clone();
    // 不变量 10：退休企业服务器名下的 EMA 条目保留为 disabled。
    for server in &mut config.mcp_servers {
        if server.auth == McpServerAuth::EmaAuth
            || server.ema_registration().is_some()
        {
            server.retired.enabled = false;
        }
    }
    // 不变量 5 的收权顺序：撤销企业认证，使 MCP 资源缓存失效并标记待刷新。
    state.mcp_ema_cancellation().cancel();
    config.disable_mcp_enterprise_auth();
    state.mcp_runtime.invalidate_resource_caches();
    state.mark_mcp_dirty(McpRefreshReason::EnterpriseAuthDisabled);
    // 不变量 6：锁在此释放，quiesce 与 prewarm 必须在锁外执行。
}
// 不变量 6：等待在途工作与重新预热都不能带回 state 锁。
self.quiesce_ema().await;
self.schedule_mcp_prewarm();
```

`refresh_guardian_policy` 也在发射事件前显式 `drop(binding)` 与 `drop(state)`。事件订阅者可能回调配置接口；把 state 锁带进回调路径，会把一次通知变成一次潜在的自我阻塞。源码在这一点上给出的边界很一致：锁保护判定与指针替换，不保护异步等待，也不保护外部回调。

最后一个一致性域是 turn。这条边界可以写成不变量 11：活动 turn 在工具分发与 Guardian review 期间保留同一份 capture policy（本轮采集策略）；`RuntimeConfigRefresh::User` 对 `CriticalPathTiming` 与 `executed_tool_calls.refresh` 的修改，只作用于未来 turn 的快照。换句话说，配置刷新可以让下一代 turn 看到新策略，但不能让正在执行的 turn 中途换一套计时与工具计数口径。

这条边界的代价是运行中的 turn 会短暂看到旧配置。若业务要求策略变更立刻中断正在执行的工具，仅靠运行时配置刷新不够，还需要一条独立的取消路径；配置刷新负责「下一代怎么跑」，取消路径负责「这一代是否继续跑」。把两者混成一个接口，会让配置提交承担它并不具备的实时中断语义。

---

## §6 边界反例决定这套机制何时不该被照搬

### 6.1 这些反例会把安全门禁变成摆设

下面这些反例都不是假设的边角料，而是这套机制在实现时最容易退化的位置。

1. **用值相等代替指针相等**。`Arc<T>` 的值比较只看内容，不看分配身份；两个内容相同但谱系不同的配置会被误认为同一代。更糟的是，如果比较字段恰好相等，旧基座可能绕过前滚条件，直接覆盖新策略。
2. **CAS 成功后不再检查修订号**。指针 CAS 只证明基座是当前值，不证明策略快照比已发布的更新。一个基于当前指针但修订号更旧的 Guardian 快照仍可能通过 CAS，因此修订号闸门必须独立存在。
3. **Suspended 直接 early-return**。返回 `Rejected` 后立刻结束，会跳过撤销企业授权与发布普通变更两步，留下一个仍然启用企业认证、同时丢弃普通配置的运行时。
4. **前滚时保留 expected 的旧策略**。如果合并时没有调用 `retain_guardian_policy_from(current)`，旧基座携带的 Guardian 策略会把新授权覆盖回去，前滚就变成了策略回退。
5. **退休条目被删除或允许普通认证**。MCP 解析失败时，退休企业服务器名下的 EMA 条目必须保留为 `retired.enabled = false`；删除它或放行普通认证，会让后续一次修正刷新把同名服务器接回普通认证。
6. **锁内 await 或发射事件**。把 `quiesce_ema().await`、prewarm 或 `emit_config_changed_contributors` 放进 state 锁，慢刷新会串行化所有配置提交，并拖住等待配置的工作。
7. **活动 turn 中途换 capture policy**。工具分发与 Guardian review 使用不同的计时或计数口径，turn 级数据就不再可比较；User 作用域的采集变更应只影响未来 turn 快照。
8. **策略排除当前模型时跳过发布**。策略限制不以模型可用性为前提；因为当前模型不兼容就不发布，会让旧模型继续在旧授权下运行，形成策略空洞。

### 6.2 机制失效的真实边界

- **CAS 假设所有写入者都经过同一把 state 锁，并发布新的 Arc**。任何原地修改、绕过锁的写入或复用旧 Arc 的实现，都会让 `ptr_eq` 失去意义。
- **谱系例外假设 expected 仍在链上，且链头就是 current**。一旦旧配置被回收、弱引用被剪除，MCP 刷新会退化为 `Stale`；这是安全选择，不是缺陷。
- **修订号假设策略来源不会重置或复用修订号**。如果上游把修订号回退或重新从零计数，单调闸门会把新策略挡在门外，或让旧策略通过。
- **绑定门禁假设 `CloudConfigBundleBinding` 是可信的信任根**。绑定读取本身过期、状态语义变化或读取失败，都会让门禁给出错误授权。
- **turn 一致性假设活动 turn 仍持有旧配置的 Arc**。如果实现提前替换了 turn 快照，`Arc::make_mut` 的写时复制也保护不了正在执行的工具调用。
- **本机制不提供字段级合并**。两个用户同时修改不同字段时，后提交者仍可能得到 `Stale`；需要字段级并发编辑的系统必须在配置层之外另做合并协议。

### 6.3 可直接落地的决策清单

把上面的判断压缩成一张落地清单，按顺序核对：

- [ ] 配置是否包含权限或策略字段，并且存在两个以上写入者？如果只有一个写入者，先不要引入 CAS 与谱系复杂度。
- [ ] 每个候选配置是否携带读取时的基座指针？没有基座，提交时无法判断读改写是否已经过期。
- [ ] CAS 失败是否有明确的 `Stale` 返回与重读重试路径？禁止在失败分支强行覆盖当前值。
- [ ] 是否为窄作用域刷新提供了谱系证明与字段级保留？没有谱系，就不要开放前滚例外。
- [ ] 策略修订号是否严格单调？旧修订号与重复修订号都应被拒绝。
- [ ] 信任根状态是否参与门禁？`Stale` 与 `Suspended` 是否被区别处理？
- [ ] `Suspended` 分支是否先撤销企业授权、再决定普通变更是否发布？不要把 `Rejected` 当成 early-return。
- [ ] 企业授权撤销后，退休服务器名下的条目是否保留为 `retired.enabled = false`？
- [ ] state 锁内是否还有 `await`、资源预热或事件发射？如果有，移到锁外。
- [ ] 活动 turn 是否固定 capture policy？User 作用域的采集变更是否只影响未来 turn 快照？
- [ ] 策略排除当前模型时，是否仍然发布限制，并让模型选择在下一轮失败或回退？

---

## 总结与重点回溯

回到前言的三路并发：用户、MCP 与 Guardian 同时刷新时，真正需要守住的不是某一个字段，而是四个域的顺序与边界。指针 CAS 守住根代际，Weak 谱系给 MCP 一个可证明的前滚例外，单调修订号守住策略顺序，绑定状态守住信任根，锁边界把副作用移出临界区，turn 快照守住执行中的一致性。

这套机制的代价同样明确：CAS 失败只返回 `Stale`，不提供字段级合并；谱系断裂时 MCP 刷新会退化为 `Stale`；运行中的 turn 不会立刻采用新 capture policy；`Suspended` 的 `Rejected` 仍然带有撤销授权与发布普通变更的副作用。把这些代价写进接口，比把它们藏在「配置已更新」的日志里更可靠。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 指针 CAS 必须比较 Arc 分配身份 | 所有写入者经同一 state 锁发布新 Arc；原地修改或绕过锁会使 `ptr_eq` 失效 | §2 | 图 1、表 1、[E-04] |
| CAS 失败默认 Stale，MCP 是唯一前滚例外 | 仅 `scope = Mcp` 且 `last() == current`、链中仍含 expected | §3 | 图 2、[E-04] |
| 前滚合并必须保留 current 的 Guardian 策略 | 依赖 `retain_guardian_policy_from`；用 expected 旧策略会回退授权 | §3 | 图 2、[E-04] |
| Guardian 修订号严格单调 | 修订号不能重置或复用；`<=` 一律 Stale | §4 | 图 3、[E-03] |
| 绑定状态决定策略是否可信 | 策略路径非 Current 即 Rejected；普通路径区分 Stale 与 Suspended | §4 | 图 3、表 2、[E-03][E-04] |
| Suspended 撤销授权但继续发布普通变更 | 不能把 Rejected 当 early-return | §4、§6 | 表 2、[E-04] |
| 限制发布不以当前模型可用性为前提 | 两项限制照常写入；跳过会留下策略空洞 | §4 | 图 3、[E-03] |
| 唤醒需 validation 成功、was_blocked 且未 shutdown | 缺少任一条件都不应唤醒输入队列 | §4 | 图 3、[E-03] |
| 退休企业服务器条目保留为 disabled | 删除或放行普通认证会让退休名称被顶替 | §5、§6 | [E-04] |
| 锁内只判定与提交，await 与事件在锁外 | 锁内 quiesce、prewarm 或 emit 会拖住刷新与等待配置的工作 | §5 | 图 1、[E-02][E-03][E-04] |
| 活动 turn 固定 capture policy | User 作用域采集变更只影响未来 turn 快照；需要即时中断时另设取消路径 | §5 | [E-04] |

> **表 3**：全文机制判据、失效边界与源码锚点的反查索引。

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/config_refresh.rs:L1-L280`（运行时配置刷新的文件级锚点）。
- **[E-02]** `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/config_refresh.rs:L18-L34`（`Session::disable_mcp_enterprise_auth`，锁内取消、禁用、缓存失效与脏标记，锁外 `quiesce_ema().await` 与 `schedule_mcp_prewarm()`）。
- **[E-03]** `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/config_refresh.rs:L38-L126`（`Session::refresh_guardian_policy`，单调修订号、绑定状态、Weak 谱系、限制发布与唤醒条件）。
- **[E-04]** `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/config_refresh.rs:L146-L280`（`Session::refresh_config`，`resolve_runtime_refresh` 失败保留、指针 CAS、MCP 前滚与绑定状态分支）。

*(注：本文源码锚点均来自 `evidence-manifest.md` 的实读记录；`resolve_runtime_refresh` 与 `retain_guardian_policy_from` 的内部实现未在本文展开，正文不对其做超出可观察行为的推断。)*
