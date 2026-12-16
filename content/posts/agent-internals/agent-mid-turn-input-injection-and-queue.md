---
title: "Agent 中途输入应由类型化队列承接而非插入运行中的轮次"
description: "基于 openai/codex @ 702e20e7 的 codex-rs/core/src/session/inject.rs，拆解中途输入为何不能直接改写运行中轮次：纯文本 AgentMessage 与 AgentPath 构成准入形状，音频在注入通道被拒绝，active_turn 锁把 finishing 判定与入队绑成一次状态迁移，记录邮件用单调水位推进检查点，历史注入上下文在构建前后各观测一次基线。"
publishedAt: "2026-12-08"
tags: ["Coding Agent", "中途输入", "并发控制", "Codex", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 中途输入应由类型化队列承接而非插入运行中的轮次

**TL;DR：** 中途输入的核心矛盾不是“送得快不快”，而是“谁有权改写运行中轮次的输入快照，失败时输入归谁”。Codex 在 `inject.rs` 里拆出三层：入队前只接受纯文本 `AgentMessage` 与可解析的 `AgentPath`，音频一律拒绝；运行中注入在同一把 `active_turn` 锁内完成 `finishing` 判定与入队，无可用轮次就退回 `Err(input)`；记录邮件用 `max` 水位单调推进检查点。代价是信封很窄，锁跨 `await` 持有。

## 前言

长程 Agent 经常遇到一个需求：用户或上层调度器在模型仍在生成、工具仍在执行时，追加一条消息。最直觉的实现是把它塞进当前轮次的上下文，让模型“下一 token 就能看到”。这在单轮对话里看似自然，在 Agent 运行时里却会破坏三个前提：当前轮次的输入在开始时已经固定、工具调用与模型输出共享同一份历史、轮次的结束是一个需要被观测的状态。

Codex 的选择不是“更早送达”，而是“先把输入变成一种受约束的邮件，再交给队列”。本文以 `openai/codex @ 702e20e7` 的 `codex-rs/core/src/session/inject.rs` 为唯一源码锚点，拆解这条通路的准入形状、并发边界、检查点水位与历史上下文重建。正文不超出 evidence-manifest 登记的行号与符号。

> **核心命题卡**
> - **核心问题**：中途输入在什么条件下可以进入运行中的 Agent，进入后由谁拥有、在哪个轮次被消费，失败时如何不丢失？
> - **核心判断**：正确性来自“类型化准入 + 轮次级排队 + 所有权退回”三件事，而不是“尽快插入上下文”；队列通道只接受一种窄信封，运行中注入的判定与入队必须原子，记录邮件的检查点只能单调前进。
> - **适用边界**：适用于以轮次为事务边界的 Agent 运行时；不适用于要求“输入即时改变当前生成”的交互式补全。切片不覆盖 `input_queue` 与 `maybe_start_turn_for_pending_work` 的内部实现，本文不推断其调度细节。
> - **跳读索引**：问题模型 → 一；路线对比 → 二；准入形状 → 三；音频拒绝 → 四；并发入队 → 五；检查点水位 → 六；历史上下文双观测 → 七；失效边界 → 八；决策清单 → 九。

## 一、中途输入的第一性问题不是时延而是轮次边界

Agent 的一个轮次不是一次 HTTP 请求，而是一段有开始、有结束、可能跨越多次模型调用与工具执行的区间。它的输入在开始时被装配成上下文，输出可能以流式增量到达，工具结果又会在区间内被追加。只要允许外部在中途改写这段上下文，模型看到的输入就不再是一个可复现的快照，审计、重放与缓存都会失去基准。

因此，中途输入要先回答两个问题。第一，它属于当前轮次还是下一个轮次？第二，如果当前轮次不接受，输入的所有权归谁？这两个问题不能用“尽快送进去”来回答，因为“送进去”本身会改变轮次的输入快照；也不能用“丢掉”来回答，因为用户输入不是可丢弃的遥测。

把输入建模为邮件（inter-agent communication）是一个有用的中间层。邮件有作者、收件人、内容与是否触发新轮次的语义；它不直接改写模型上下文，而是进入一个待处理队列。队列的消费者是轮次调度器，不是当前正在生成的模型。这样一来，“送达”与“消费”被拆成两个事件，轮次边界就有了被保护的位置。

![图 1 · 中途输入的准入与两种归宿](/images/fig-1-admission-and-turn-fate.svg)

> **图 1**：中途输入先过形状与模态准入，再在 `active_turn` 临界区内按 `finishing` 状态选择入队或退回，退回时所有权仍属于调用方。

图 1 把这条通路压缩成两个判定：先问输入是否具备邮件的形状，再问当前轮次是否还接受输入。两个判定都不修改模型上下文；它们只决定输入进入队列，还是带着所有权回到调用方。下一步要解释的是，为什么另外两条看似更直接的路线都不可取。

## 二、三条投递路线中只有队列通道不破坏执行中的轮次

把可选空间摊开，中途输入大致落在三条路线上。它们的差别不在“消息什么时候到”，而在“谁有权改写轮次的输入快照”，以及“失败时输入归谁”。

| 对比维度 | 方案 A 直接写入当前轮次上下文 | 方案 B 立即触发新轮次 | 方案 C 类型化队列投递 |
| --- | --- | --- | --- |
| 轮次边界 | 当前轮次的输入快照被改写 | 当前轮次被抢占或与新版并行 | 当前轮次继续，输入等待消费点 |
| 输入所有权 | 写入后调用方难以追踪是否生效 | 启动失败时归属不清 | 入队失败以 `Err(input)` 退回 |
| 上下文一致性 | 模型已发出的请求无法回滚 | 两个轮次可能共享可变历史 | 队列项在消费时才进入上下文 |
| 多模态准入 | 任意 item 都可尝试写入 | 依赖新轮次入口的校验 | 准入层先拒绝音频等非邮件形状 |
| 失败归宿 | 可能已写入但未被执行 | 可能重复触发或空转 | 调用方保留输入，可重试或降级 |
| 实现成本 | 最低 | 中 | 需要类型、锁与水位 |
| 适用边界 | 单轮补全、无工具执行 | 明确需要抢占的交互 | 长程 Agent、跨轮次调度 |

> **表 1**：三条路线真正的分歧不是送达速度，而是谁有权改写轮次输入快照，以及失败时输入归谁。

方案 A 的成本是隐藏的。它看起来只多写一段上下文，实际却让“本轮输入”从一个不可变快照变成可变状态；已经发出的模型请求不会因为后写的内容而改变，后写的内容最多影响下一轮，于是“立即生效”只是调用方的错觉。方案 B 把这种错觉变成显式的抢占：它要求取消或并行当前轮次，代价是工具副作用可能重复、历史可能被两个轮次同时追加。方案 C 接受延迟，换取轮次边界与所有权都清晰。

*The Road Not Taken* 在这里不是某个 API，而是“输入必须立刻被模型看见”这一假设。只要承认模型请求一旦发出就无法回填，队列就不是退让，而是唯一能把输入保留下来的方案。剩下的问题是：队列接受什么形状？

## 三、纯文本 AgentMessage 是队列通道唯一接受的形状

`plaintext_agent_messages` 的切片（`codex-rs/core/src/session/inject.rs:25-57`）给出了答案：原生队列投递只接受普通的纯文本 `ResponseItem::AgentMessage`，并且 `content.as_slice()` 必须匹配 `[AgentMessageInputContent::InputText { text }]`。换句话说，一条邮件只能有一个文本体；多段内容、非文本内容都不在这个通道的表达范围内。

`author` 与 `recipient` 被解析为 `AgentPath`。这不是字符串装饰，而是路由前提：没有可解析的路径，调度器无法判断这条邮件属于谁、该在哪个 agent 的待处理队列里被消费。解析失败时，这条 item 无法构成可路由的 `AgentPath`；逐项匹配的接受条件配合 `Option<Vec<InterAgentCommunication>>` 的返回形状，使结果只能是整批的，不存在“部分投递”的中间态。

两个字段进一步收窄语义。`trigger_turn: false` 表示队列投递本身不启动新轮次；轮次启动属于检查点与调度器的职责。`encrypted_content: None` 表示这条纯文本通道不携带加密内容。字段不是附带信息，而是队列的合同：它告诉消费者，拿到的一定是一条可路由、可排队、不会自行触发轮次的纯文本邮件。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 1：只有纯文本 AgentMessage 且内容恰为单个 InputText，整批才可投递。
fn plaintext_agent_messages(items: &[ResponseItem]) -> Option<Vec<InterAgentCommunication>> {
    let mut accepted = Vec::new();
    for item in items {
        let ResponseItem::AgentMessage(message) = item else {
            return None;
        };
        let [AgentMessageInputContent::InputText { text }] = message.content.as_slice() else {
            return None;
        };
        // 不变量 2：author 与 recipient 必须解析为 AgentPath（parse_agent_path 为建模辅助），任一失败即拒绝整批。
        let author = parse_agent_path(&message.author)?;
        let recipient = parse_agent_path(&message.recipient)?;
        accepted.push(InterAgentCommunication {
            author,
            recipient,
            content: text.clone(),
            // 不变量 3：队列投递固定不触发新轮次，也不携带加密内容。
            trigger_turn: false,
            encrypted_content: None,
        });
    }
    Some(accepted)
}
```

把这段模型与源码切片对照，可以看到三个不变量是同时成立的：形状、身份、轮次语义。少任何一个，队列就会退化成通用注入点。比如放宽 `content` 匹配，消费者就要处理多模态；跳过 `AgentPath` 解析，邮件就无法归属；把 `trigger_turn` 置真，投递就会与轮次启动绑定，重新引入方案 B 的抢占问题。切片登记的是 `false`，本文不把其他取值当成已实现行为。

## 四、音频附件必须在准入阶段被拒绝而不是被排队

`validate_injected_response_item`（同文件 `:60-67`）是第二道门。它检查 `item.file_audio_ids().next().is_some()`，只要存在上传音频的 id，就返回 `CodexErr::InvalidRequest("Uploaded audio files must be submitted as turn input.")`。

错误文案本身就是设计说明：音频必须走 turn input，而不是注入通道。原因不在音频“更危险”，而在它的生命周期不同：上传、转写、异步处理与清理都需要专门的入口；如果队列接受音频，消费者就必须理解这些模态细节，邮件的窄信封随之破裂。

这也是“拒绝”与“过滤”的分界。返回 `InvalidRequest` 让调用方知道该把音频改投到 turn input；静默过滤则会把一次模态错误变成一条消失的消息。前者是可恢复的合同，后者是数据丢失。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 不变量 4：携带上传音频的 item 一律拒绝进入注入通道。
fn validate_injected_response_item(item: &ResponseItem) -> CodexResult<()> {
    if item.file_audio_ids().next().is_some() {
        return Err(CodexErr::InvalidRequest(
            "Uploaded audio files must be submitted as turn input.".to_string(),
        ));
    }
    Ok(())
}
```

两道门的关系是纵深，不是重复。形状准入回答“这是不是一封邮件”，音频校验回答“这封邮件是否携带了不属于该通道的附件”。即使未来形状匹配放宽，音频校验仍然应该独立存在；反过来，音频校验也不能替代形状校验，因为它不检查 `author`、`recipient` 或 `content` 的结构。

## 五、运行中注入用同一把 active_turn 锁绑定判定与入队

`inject_if_running`（`:151-172`）处理运行中的分支。它持有 `self.active_turn.lock().await`，用 `turn.finishing.is_none()` 过滤出仍可接收输入的轮次，再通过 `extend_pending_input_and_notify_for_turn_state(...)` 把 `PendingTurnInput::ResponseItem` 放进队列；没有这样的轮次时返回 `Err(input)`。

那行 `#[expect(clippy::await_holding_invalid_type, reason = "active turn checks and turn state updates must remain atomic")]` 是整段代码的设计注脚。Clippy 通常警告跨 `await` 持锁，因为锁可能阻塞执行器；这里作者明确断言原子性优先。用 `#[expect]` 而不是 `#[allow]`，等于把例外交给编译器复核：如果 lint 不再触发，例外本身就会暴露出来。

为什么必须原子：如果在锁外先判断 `finishing.is_none()`，再释放锁去入队，轮次可能在两步之间进入 `finishing`。输入会被写进一个已经不再接收输入的轮次；消费者要么永远不排空它，要么把它错误地归到下一个轮次。锁把“判断”和“入队”合并成一次状态迁移。

为什么用 `finishing.is_none()` 而不是“`active_turn` 存在”：一个正在 `finishing` 的轮次已经承诺了它的输出，再注入只会改变已经提交的结果，或者被静默忽略。过滤条件把可接收范围缩小到仍能消费输入的轮次。

为什么返回 `Err(input)` 而不是丢弃：所有权。调用方按值传入 `Vec<T>`，失败时把原输入还回去，调用方可以重试、持久化或向用户报错。`Result<(), Vec<T>>` 这个类型就是背压原语：队列拒绝工作，但不吞掉工作。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
#[expect(
    clippy::await_holding_invalid_type,
    reason = "active turn checks and turn state updates must remain atomic"
)]
async fn inject_if_running<T: Into<ResponseItemEnvelope>>(
    &self,
    input: Vec<T>,
) -> Result<(), Vec<T>> {
    // 不变量 5：轮次判定与入队共用同一把 active_turn 锁。
    let mut active_turn = self.active_turn.lock().await;
    let Some(turn) = active_turn.as_mut().filter(|turn| turn.finishing.is_none()) else {
        // 不变量 6：没有未结束轮次时，输入所有权原样退回调用方。
        return Err(input);
    };
    let pending = input.into_iter().map(Into::into).collect();
    self.input_queue
        .extend_pending_input_and_notify_for_turn_state(
            turn,
            PendingTurnInput::ResponseItem(pending),
        );
    Ok(())
}
```

切片只登记了方法名、锁、过滤条件、入队类型与返回值；`extend_pending_input_and_notify_for_turn_state` 的参数形状与 `input_queue` 的内部实现不在证据范围内。上面的代码按这些事实建模，不把未读的签名当成源码。

## 六、记录邮件的已处理水位只能单调前进

`checkpoint_client_injection`（`:71-105`）把“邮件到了”与“轮次该不该启动”分开。它先通过 `try_ensure_rollout_materialized(PersistContext::ThreadPreparation)` 物化 rollout。

随后判定注入资格：`disable_native_tools` 的 hosted root 存在 `has_outstanding_durable_sleep()` 时，或 `MultiAgentVersion::uses_v2_runtime` 成立时。资格不成立就不进入后面的检查点更新；切片没有展开该分支的具体返回路径。

资格成立后，它在 `self.state.lock().await` 内做三件事：非根 agent 直接跳过；把 `pending_recorded_mail_sequence` 更新为旧值与 `recorded_through` 的较大者；调用 `maybe_start_turn_for_pending_work().await`。

![图 2 · 记录邮件的检查点与单调水位](/images/fig-2-checkpoint-watermark.svg)

> **图 2**：记录邮件的水位只在根 agent 的检查点内推进，且只取最大值；非根 agent 在门禁处直接返回。

水位用 `max` 而不是赋值，是这一段最重要的不变量。`recorded_mail: Option<u64>` 是通知，不是命令；同一条通知可能重复到达，也可能乱序到达。赋值会让一个更旧的序号把水位拉回去，导致已经处理过的邮件被重新处理；`max` 让水位单调，重复通知不产生副作用，乱序通知也不会让检查点倒退。

非根 agent 跳过这一条，切片只登记了行为，没有展开路由动机。本文不推断“为什么非根不能推进”；从切片可以确认的只有“非根 agent 不推进”这一行为，把它解释为“检查点属于根 agent 的处理进度”是本文的机制推论，不是源码注释。如果上层确实需要子 agent 的独立进度，那应该是另一个水位，而不是这一个。

推进水位后调用 `maybe_start_turn_for_pending_work`，把“有待处理邮件”转成“尝试启动轮次”。函数内部不在切片内，本文只断言调用顺序：先推进检查点，再尝试启动。这个顺序保证启动决策看到的是已经更新过的水位。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
async fn checkpoint_client_injection(&self, recorded_mail: Option<u64>) {
    // 切片事实：先物化 rollout，再判定注入资格。
    self.try_ensure_rollout_materialized(PersistContext::ThreadPreparation).await;
    // injection_eligible 为建模辅助，对应切片中的资格判定。
    if !self.injection_eligible().await {
        return;
    }
    let mut state = self.state.lock().await;
    // 不变量 7：非根 agent 不推进注入检查点。
    if state.is_non_root_agent() {
        return;
    }
    if let Some(recorded_through) = recorded_mail {
        // 不变量 8：水位取旧值与新值的较大者，重复或乱序通知不会令其回退。
        state.pending_recorded_mail_sequence =
            state.pending_recorded_mail_sequence.max(recorded_through);
    }
    // 不变量 9：水位推进后立即尝试为待处理工作启动轮次。
    self.maybe_start_turn_for_pending_work().await;
}
```

## 七、历史注入上下文需要在构建前后各观测一次基线

`history_injection_context`（`:109-129`）处理的是另一个竞态：reference context 可能在构建注入上下文的过程中被压缩清空。函数先调用 `check_history_recovery()?`，然后在 `new_inject_items_context().await` 前后各检查一次 `reference_context_item().await.is_some()`。

单次检查不够。只在构建前检查，会漏掉构建期间发生的清空；只在构建后检查，会知道基线不在了，却不知道它曾经在。两次观测给出一个迁移：构建前存在、构建后不存在。这个迁移就是“构建期间被清空”的信号。

![图 3 · 历史注入上下文的双观测与基线重建](/images/fig-3-history-context-recheck.svg)

> **图 3**：构建前后两次观测把“基线在构建期间被清空”识别为一次迁移，再用默认轮次与初始上下文发布做补偿。

信号触发后，函数构造 `new_default_turn()`，捕获 `StepContext`，再调用 `try_publish_initial_context`。这不是回滚，而是补偿：旧的基线已经消失，继续沿用旧上下文会让注入项相对于一个不存在的基准发布；重建默认轮次并重新发布初始上下文，是把基准重新建立起来。

必须把这段描述为“检测并补偿”，而不是“加锁”。第二次检查之后，压缩仍然可能发生；双重观测缩小了窗口，但没有消除窗口。切片没有展示版本号、锁或 CAS，因此不能宣称强一致。这个残余竞态是设计的边界，不是实现的瑕疵；如果业务要求更强保证，需要额外的版本化基线或互斥机制，而那不在本切片内。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
async fn history_injection_context(&self) -> CodexResult<()> {
    // 切片事实：先检查历史恢复，再构建注入上下文。
    self.conversation.check_history_recovery()?;
    // 不变量 10：构建前后各观测一次 reference context。
    let before = self.reference_context_item().await.is_some();
    let _context = self.new_inject_items_context().await;
    let after = self.reference_context_item().await.is_some();
    if before && !after {
        // 不变量 11：基线在构建期间被清空，重建默认轮次并重新发布初始上下文。
        let turn = self.new_default_turn();
        let step = turn.capture_step_context();
        self.try_publish_initial_context(turn, step).await?;
    }
    Ok(())
}
```

切片登记的是调用顺序与前后的 `is_some()` 检查，没有展开 `new_default_turn`、`capture_step_context` 与 `try_publish_initial_context` 的签名。上面的 `before && !after` 是本文用来表达“构建期间被清空”的建模条件，不是对源码布尔表达式的逐字复刻。

## 八、失效边界与反例分布在准入、并发、水位与恢复四处

这套机制的失败模式很集中：一旦把一次观测或一次通知当成可以覆盖既有状态的命令，后面的判断就会走样。

| 误用 | 触发条件 | 机制后果 | 正确做法 |
| --- | --- | --- | --- |
| 把队列当通用注入通道 | 放宽 `content` 匹配，接受多段或非文本 | 消费者无法物化，邮件被静默丢弃 | 保持纯文本单 `InputText` 的形状，其他模态走专门入口 |
| 在锁外先判断后入队 | 判断与入队之间轮次进入 `finishing` | 输入写入已结束轮次，可能永不消费 | 在同一把 `active_turn` 锁内完成判断与入队 |
| 无活动轮次时静默丢弃 | 调用方忽略返回值或实现直接返回 | 用户输入无声消失 | 返回 `Err(input)`，让调用方保留所有权 |
| 水位用赋值而非 `max` | 重复或乱序通知到达 | 水位回退，邮件重复处理或漏处理 | 用 `max` 保持单调 |
| 让非根 agent 推进根检查点 | 未检查 `is_non_root_agent` | 检查点脱离根 agent 的处理进度 | 非根 agent 直接跳过 |
| 只做一次 `reference context` 检查 | 构建期间发生压缩 | 发布没有基线的上下文 | 构建前后各观测一次，并接受残余竞态 |
| 把双观测当互斥锁 | 第二次检查后压缩再次发生 | 仍可能基于陈旧观测发布 | 需要更强保证时加版本化基线或锁 |

> **表 2**：所有误用都指向同一件事——把一次观测或一次通知当成可以覆盖既有状态的命令。

代价也要说清楚。队列引入额外延迟；窄信封拒绝了很多合法输入；`active_turn` 锁跨 `await` 持有会增加轮次状态操作的等待；双重观测仍有残余竞态。这些不是可以忽略的实现细节，而是选择队列语义必须支付的账单。若业务不能接受延迟，应该走 turn input 或取消重开轮次，而不是偷偷放宽队列。

另一个反例是“把 `Err(input)` 当成错误日志”。它不是异常，而是所有权转移：调用方收到输入后必须决定重试、持久化还是拒绝。把返回值丢掉，等于把背压原语变成静默丢弃。

## 九、可直接落地的决策清单以准入为第一优先级

| 决策点 | 落地做法 | 依据 |
| --- | --- | --- |
| 准入形状 | 只接受纯文本 `AgentMessage` 且 `content` 恰为单个 `InputText` | 三、图 1 |
| 身份解析 | `author` 与 `recipient` 必须解析为 `AgentPath`，失败即整批拒绝 | 三 |
| 轮次语义 | 队列投递固定 `trigger_turn=false`、`encrypted_content=None` | 三 |
| 多模态 | 音频在注入通道返回 `InvalidRequest`，改走 turn input | 四 |
| 并发 | `active_turn` 锁内完成 `finishing` 判定与入队 | 五、图 1 |
| 失败 | 没有未结束轮次时返回 `Err(input)`，不丢弃 | 五 |
| 记录邮件 | 水位取 `max`，保持单调 | 六、图 2 |
| 身份门禁 | 非根 agent 不推进检查点 | 六、图 2 |
| 推进 | 水位更新后调用 `maybe_start_turn_for_pending_work` | 六 |
| 历史上下文 | 构建前后各观测一次 `reference context` | 七、图 3 |
| 恢复 | 基线被清空时 `new_default_turn` + `capture StepContext` + `try_publish_initial_context` | 七 |
| 观测 | 统计准入拒绝原因、`Err(input)` 次数、水位跳跃、双观测触发次数 | 八 |

> **表 3**：清单按“先准入、再并发、再水位、最后恢复”排序，前四项决定输入能不能进，后八项决定进了之后会不会丢、会不会重、会不会基于旧基线发布。

## 总结与重点回溯

中途输入的难点不在“怎么把消息塞进上下文”，而在“谁有权在什么时候改变轮次的输入快照”。Codex 的 `inject.rs` 给出的答案是把输入降级为一种窄邮件：纯文本、可路由、不自行触发轮次；运行中注入用一把锁把判断与入队绑成一次状态迁移；没有可接收轮次时把输入原样退回；记录邮件用单调水位推进检查点；历史上下文在构建前后各看一眼基线，发现被清空就重建。

这套设计的代价同样明确：队列有延迟，信封很窄，锁跨 `await` 持有会带来等待，双重观测仍有残余竞态。它换来的是一致性——输入要么在一个明确的轮次里被消费，要么带着所有权回到调用方，不会在中途改写模型已经看到的上下文。对长程 Agent 来说，这个交换比“看起来更快”更值钱。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 队列只承接纯文本单 `InputText` | 多段或非文本内容没有可投递结果 | 三 | 图 1；`inject.rs:25-57` |
| `author` 与 `recipient` 必须是 `AgentPath` | 解析失败即整批拒绝 | 三 | `inject.rs:25-57` |
| 队列投递不自行触发轮次 | `trigger_turn=false`，启动权归检查点 | 三 | 图 1 |
| 音频在注入通道被拒绝 | 只能改走 turn input | 四 | `inject.rs:60-67` |
| 判断与入队共用 `active_turn` 锁 | 锁外判断会与 `finishing` 迁移交错 | 五 | 图 1；`inject.rs:151-172` |
| 无可用轮次返回 `Err(input)` | 调用方必须保留并处理所有权 | 五 | 图 1 |
| 水位取 `max` 单调前进 | 重复或乱序通知不得令其回退 | 六 | 图 2；`inject.rs:71-105` |
| 非根 agent 不推进检查点 | 切片只登记行为，路由动机未展开 | 六 | 图 2 |
| 推进后尝试启动待处理轮次 | 启动看到的是更新后的水位 | 六 | `inject.rs:71-105` |
| 构建前后各观测一次基线 | 双观测缩小但不消除竞态 | 七 | 图 3；`inject.rs:109-129` |
| 基线被清空则重建并发布 | 恢复是补偿，不是互斥 | 七 | 图 3 |

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/session/inject.rs:L1-L180`——`plaintext_agent_messages`、`validate_injected_response_item`、`checkpoint_client_injection`、`history_injection_context` 与 `inject_if_running`。
