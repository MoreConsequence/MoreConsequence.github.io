---
title: "实时语音 Agent 的 Sideband 重连、读写解耦与 BEM 流式分相"
description: "以 openai/codex 的 sideband 源码为锚点，拆解实时语音 Agent 的三处状态边界。重连监督器用 biased select 让停止信号优先，并把 RealtimeTranscriptState 与 pending_outbound 保留在循环之外。caller sideband 把读 future 与写 future 拆开，使入站事件不被出站背压阻塞。BEM ChannelParser 在 header 完整前只缓冲，定相后原样释放 envelope。"
publishedAt: "2026-12-08"
tags: ["实时语音", "WebRTC", "Sideband", "BEM", "流式协议", "Codex"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 实时语音 Agent 的 Sideband 重连、读写解耦与 BEM 流式分相

**TL;DR：** 实时语音 Agent 的难点不只是把音频接通，而是连接抖动时仍然守住三处状态边界。重连监督器把 stop_token 放在 biased select 的第一顺位；caller sideband 让读 future 与写 future 各自推进；BEM ChannelParser 在 header 完整前只累积 buffered_text。三者的共同点是先确定状态归属，再决定重试与背压。

## 前言

实时语音 Agent 的 sideband 连接不是一条稳定的长连接。网络切换、transport 关闭或对端重连都会让 WebRTC 会话短暂失效，而 transcript 的连续性、未发送的 outbound 数据以及当前消息的 BEM 分相都不能因为一次断线而重置。本文的源码锚点是 openai/codex @ 702e20e7，三个一手文件位于 codex-rs/core/src/realtime_conversation/ 下的 sideband.rs、caller_sideband.rs 与 bem.rs。如果把这些状态塞进每次连接尝试内部，重连就会变成一次隐式的状态重建。表面上只是多了一次握手，实际却可能让已经接收的 transcript 事件丢失、让待发送的写入被重复提交，或者让一条 BEM 消息在新连接上从头开始分相。

> **核心命题卡**
> - **核心问题**：实时语音 Agent 在 sideband 断线、出站背压与 BEM 流式分片同时出现时，如何把「可重试的连接」与「不可重建的状态」分开？
> - **核心判断**：重连监督器把停止信号放在 biased select 的第一顺位，并把 RealtimeTranscriptState 与 pending_outbound 保留在循环之外；caller sideband 用独立的 read future 与 write future 切断出站背压对入站事件的传导；BEM ChannelParser 在 header 完整前只缓冲，定相后原样释放 envelope。
> - **适用边界**：面向由 caller 持有 transport、需要跨重连接管 ExistingCall 的实时语音链路；不覆盖 transport 协议本身的加密、拥塞控制与媒体编解码。
> - **跳读索引**：重连监督器 → §1；状态保留 → §2；读写解耦 → §3；detach 收尾 → §4；BEM 分相 → §5；机制对照 → §6；判据反查 → 总结与重点回溯。

---

## §1 重连监督器把停止信号放在 biased select 的第一顺位

![图 1 · sideband 重连监督器](/images/codex-realtime-sideband-reconnect.svg)

> **图 1**：spawn_webrtc_sideband_input_task 在 realtime_active 循环中先用 biased select 检查 stop_token，再进入 connect_webrtc_sideband 或 connect_existing_call_sideband，RealtimeTranscriptState 与 pending_outbound 留在循环之外。

`spawn_webrtc_sideband_input_task` 的外层是一个 `while realtime_active.load(Ordering::Relaxed)` 循环。循环体里的 `tokio::select!` 带有 `biased`，第一个分支是 `stop_token.cancelled()`，第二个分支才是连接建立。这个顺序不是风格问题，而是停止语义的优先级声明。当停止信号与连接尝试同时就绪时，`biased` 把检查顺序固定下来，让 `stop_token.cancelled()` 先被看见，循环直接 break；没有这个顺序声明，停止路径就要等下一次轮询才有机会被处理。对于正在退避或正在握手的 sideband 任务，这意味着关闭路径不必等待一次新的连接尝试完成。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：sideband.rs L25-28（退避与稳定常量）、L30-80（任务主体）、L62-66（biased select）
// 不变量 1：停止信号与连接尝试同时就绪时，biased select 先轮询 stop_token。
// 不变量 2：transcript_state 与 pending_outbound 位于循环之外，跨重连保留。
let transcript_state = initial_connection.events().transcript_state();
// 新建连接分支以 RealtimeTranscriptState::default() 起步。
// pending_outbound 不在这里重建，连接尝试只读取当前快照。

while realtime_active.load(Ordering::Relaxed) {
    tokio::select! {
        biased;
        _ = stop_token.cancelled() => break,
        connection = connect_webrtc_sideband(transcript_state.clone()) => {
            // ExistingCall 分支改走 connect_existing_call_sideband，
            // 传入同一份 transcript_state.clone()。
            // 不变量 3：连接稳定满 30s，才具备稳定连接的语义。
        }
    }
}
```

`evidence-manifest.md` 对退避与稳定窗口只钉到常量名、取值与 `sideband.rs` L25-28 的位置，没有钉住递增算法或计数器重置的具体语句。因此这里只按常量语义拆解两层约束。`RECONNECT_BASE_DELAY` 的 200ms 是最短重试间隔，`RECONNECT_MAX_DELAY` 的 5s 是等待上限：没有基准，恢复会退化成忙等；没有上限，连续失败会把等待推到无限。`STABLE_CONNECTION_DURATION` 的 30s 则定义「稳定」的判定门槛，连接活过 30s 才具备稳定连接的语义。

| 常量 | 值 | 在监督器里的作用 |
| --- | --- | --- |
| `RECONNECT_BASE_DELAY` | 200ms | 最短重试间隔，避免恢复退化为忙等 |
| `RECONNECT_MAX_DELAY` | 5s | 等待上限，避免连续失败把退避推到无限 |
| `STABLE_CONNECTION_DURATION` | 30s | 稳定判定门槛，区分刚建立与已稳定 |

> **表 1**：三个常量共同约束重连节奏，30s 窗口负责区分刚建立与已稳定的连接。

两个量级必须同时存在。退避只回答「两次尝试之间等多久」，稳定窗口回答「一次尝试算不算成功」。缺前者，失败会无限重试；缺后者，刚连上就断的抖动与真正可用的连接无法区分，监督器也就失去了判断重连是否收敛的依据。30s 是「稳定」的判定窗口，200ms 与 5s 约束等待区间；至于稳定后是否把等待重置回基准，manifest 没有钉住具体语句，不能把它写成既成事实。

## §2 transcript_state 与 pending_outbound 必须活在重连循环之外

图 1 底部的状态带是整张图的支点。`RealtimeTranscriptState` 与 `pending_outbound` 不随单次连接建立而创建，它们在循环之外保留，再以 clone 的形式传入下一轮连接入口。`transcript_state` 的来源分两种情况。接管 `ExistingCall` 时，监督器从 `initial_connection.events().transcript_state()` 继承已有状态；新建连接时，则以 `RealtimeTranscriptState::default()` 起步。这个分支决定了重连之后 transcript 是接着旧会话推进，还是从空白状态重新开始。`pending_outbound` 则直接保留在循环之外，连接尝试只读取当前快照，不在每轮重建。

| 状态 | 生命周期 | 若放错位置会破坏什么 |
| --- | --- | --- |
| `RealtimeTranscriptState` | 跨重连保留 | transcript 连续性与当前阶段 |
| `pending_outbound` | 跨重连保留 | 未完成写入的归属与去重 |
| `realtime_active` | 监督器外层 | 停止条件与循环退出 |
| `stop_token` | 监督器外层 | 停止信号的优先级 |

> **表 2**：状态的生命周期必须与它服务的边界一致，连接尝试只是状态的消费者，不是状态的所有者。

这里要区分两层语义。`sideband.rs` 的 `pending_outbound` 跨重连保留，是因为重连仍属于同一个 sideband 任务，出站缓冲需要继续供下一轮连接读取；`caller_sideband.rs` 的「pending writes 永不重放」则发生在 detach 这一终止路径：写入先被停止，未完成的写入不会被重放到任何新连接。前者是同一任务内的缓冲延续，后者是会话收尾的丢弃规则，二者并不矛盾。

## §3 caller sideband 用读写双 future 切开入站与出站背压

![图 2 · caller sideband 的读写解耦](/images/codex-caller-sideband-decoupling.svg)

> **图 2**：caller_sideband.rs 把 read future 与 write future 拆开，events.next_event 与 take_completed_transcript 不被 transport 出站背压阻塞，detach 则停止写入并排空已接收入站事件。

`caller_sideband.rs` 的第一条不变量是「不把入站事件耦合到出站背压」。read future 负责 `events.next_event().await`、`events.take_completed_transcript(&event, RealtimeDelegation::FIELD_BYTES).await` 与 `handle_realtime_server_event`；write future 则用 `tokio::select!` 多路复用 `text_rx.recv()`、`handoff_output_rx.recv()` 与 `audio_rx.recv()`。`RealtimeDelegation::FIELD_BYTES` 是传给 `take_completed_transcript` 的 transcript 字节预算；`handoff_output_rx` 是 handoff 输出进入写侧的接收端。两条 future 各自推进，读侧不需要等待写侧把队列排空。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：caller_sideband.rs L44-80（read/write 拆分）
// 不变量 1：read future 与 write future 各自推进，写侧背压不 await 读侧。
// 不变量 2：ExistingCall 仅支持 v1/v3，入站处理不签发 v2 response-control 写入。
let read = async {
    loop {
        let event = events.next_event().await?;
        events
            .take_completed_transcript(&event, RealtimeDelegation::FIELD_BYTES)
            .await?;
        handle_realtime_server_event(&event);
    }
};

let write = async {
    tokio::select! {
        text = text_rx.recv() => {
            // 文本帧写入
        }
        output = handoff_output_rx.recv() => {
            // handoff 输出写入
        }
        audio = audio_rx.recv() => {
            // 音频帧写入
        }
    }
};
```

transport 出站阻塞时，挂起的是 write future 的 send 路径，而不是 `events.next_event()`。入站事件仍然可以被接收、被 `take_completed_transcript` 处理，并被 `handle_realtime_server_event` 推进到 transcript 状态。如果两条 future 被合并，出站队列满时，读侧会在同一个 await 点上停住，`take_completed_transcript` 也无法继续推进。`ExistingCall` 只支持 v1/v3，因此入站处理不会签发 v2 的 response-control 写入；这条边界让读侧只消费旧协议允许的事件，不把新版本的写控制流塞进旧调用。

| 观察点 | 耦合在单循环里 | 拆成读写双 future |
| --- | --- | --- |
| 出站队列满 | 读侧可能一起停住 | 只挂起 write future |
| transcript 推进 | 受写侧 send 节奏影响 | 由 read future 独立推进 |
| 停止路径 | 需要同时唤醒读写 | detach 分别停止写入与排空入站 |

> **表 3**：读写解耦改变的不是线程数量，而是背压传导的边界。

读写解耦把背压留在写侧，也把积压的边界交给写侧通道。transport 出站阻塞时，`text_rx`、`handoff_output_rx` 与 `audio_rx` 的未消费项会留在各自通道里，读侧不会再被它们拖住；至于积压的上界，`evidence-manifest.md` 没有钉住通道容量，只能由通道实现与调用方决定。解耦换来的是读侧确定性，代价是写侧需要一个明确的容量与丢弃策略，否则积压只是从读侧搬到了写侧。

## §4 detach 先停止写入再排空入站事件最后落盘 transcript

detach 不是简单地把任务 abort 掉。`caller_sideband.rs` L1-5 把这组顺序写成了不变量：先停止写入，再排空已经接收入站的事件，最后才 flush transcript。这个顺序把「停止产生新写入」与「处理已经接收的事件」分开，避免收尾阶段丢事件。`pending writes` 则永不重放，收尾只处理已经接收的入站事件，不把未完成的出站写入重新提交到新连接。

1. 停止写入，冻结 write future 的新 send。
2. 排空已接收入站事件，让 read future 处理完队列中已有的事件。
3. flush transcript，把排空后的状态写入 transcript。
4. 未完成的 pending writes 不再重放，直接结束。

cleanup deadline 的取值是 `TRANSPORT_CLOSE_TIMEOUT` 的 5s（`sideband.rs` L25-28）。caller transport 关闭会启动这个 deadline，即使事件队列已满也不会跳过；否则满队列会把排空步骤无限期挂住，收尾永远到不了 flush。这里还有一个「已接收」边界：排空只覆盖已经进入事件队列的事件，不承诺把 transport 上尚未到达的字节补回来；flush 只写已经推进的 transcript 状态，不替未完成写入做补偿。

## §5 BEM ChannelParser 在 header 完整前只缓冲不定相

![图 3 · BEM ChannelParser 的流式分相](/images/codex-realtime-bem-channel-parser.svg)

> **图 3**：ChannelParser 在 header 完整前把流式 chunk 累积进 buffered_text，header 完整后由 message_phase 映射为 Commentary 或 FinalAnswer，并原样释放 envelope，后续 chunk 直接透传。

BEM 消息的 channel header 可能被切在任意 chunk 边界。`ChannelParser` 的 `buffered_text: String` 就是为这个边界准备的：header 未完整时，chunk 只追加到 `buffered_text`，`self.phase` 保持 `None`，解析器不提前释放任何内容。一旦 header 完整，`message_phase` 把 `analysis` 与 `[ANALYSIS]`、`commentary` 与 `[COMMENTARY]` 映射为 `MessagePhase::Commentary`，把 `final` 与 `[FINAL]` 映射为 `MessagePhase::FinalAnswer`。此时 `self.phase` 变成 `Some(phase)`，解析器用 `std::mem::take(&mut self.buffered_text)` 释放原始 envelope，而不是重新拼一条新消息。这里 envelope 指包含 channel header 的原始消息；原样释放意味着 ChannelParser 只做定相，不改写内容，下游拿到的仍是带前缀的完整消息。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 依据：bem.rs L5-28（message_phase 映射）、L30-67（ChannelParser 缓冲与释放）
// 不变量 1：header 未完整前，chunk 只进入 buffered_text，不判定 phase。
// 不变量 2：phase 判定后，首次释放用 mem::take 返回原始 envelope。
// 不变量 3：后续 chunk 直接透传，finish 负责冲刷剩余缓冲。
if self.phase.is_some() {
    return Some(text.to_string());
}
self.buffered_text.push_str(text);
match message_phase(&self.buffered_text, channel_prefixes) {
    Some(phase) => {
        self.phase = Some(phase);
        Some(std::mem::take(&mut self.buffered_text))
    }
    None => None,
}
```

定相之后的路径变短：`self.phase.is_some()` 为真时，后续 chunk 直接返回 `Some(text.to_string())`，不再进入缓冲与映射。流结束时，`finish()` 负责 flush 仍然留在 `buffered_text` 里的内容，避免尾部被静默丢弃。原样释放的契约也在这里生效：后续 chunk 不被重新加前缀，也不被重新分相，解析器把已经确定的分相结果交给下游，自己只维护「是否已经定相」这一位状态。

| 阶段 | 条件 | 输出行为 |
| --- | --- | --- |
| 缓冲 | `self.phase` 为 `None` | 追加到 `buffered_text`，暂不释放 |
| 定相 | header 完整且 `message_phase` 命中 | `mem::take` 释放原始 envelope |
| 透传 | `self.phase` 为 `Some(phase)` | 直接返回当前 chunk |
| 收尾 | 流结束 | `finish()` flush 剩余缓冲 |

> **表 4**：ChannelParser 的四个阶段共享同一个 `buffered_text`，区别只在「是否已经定相」与「是否已经到达流尾」。

这条路径的边界在反向输入上。如果流始终不匹配 `channel_prefixes`，`buffered_text` 会一直累积到 `finish()` 才释放，内存与首字节延迟都随未定相内容增长。这是缓冲策略的代价，不是缺陷：要保证 header 不被 chunk 边界切断，就只能把未定相内容留在缓冲里；上游必须以能命中 header 或主动结束流为前提。

## §6 三个机制的共同边界是状态归属而非重试次数

把三张图放在一起看，重连、读写解耦与 BEM 分相并不是三个独立的技巧。它们都在回答同一个问题：哪些状态必须跨过一次失败边界继续存在，哪些动作只能在当前连接内完成。重连监督器保留的是 `RealtimeTranscriptState` 与 `pending_outbound`，放手的是单次 transport；caller sideband 保留的是已接收入站事件与 transcript 推进，放手的是未完成的 pending writes；BEM ChannelParser 保留的是 `buffered_text` 与已判定的 `phase`，放手的是已经释放的 envelope。三条更直觉的替代路径都把状态放错了位置。

- 把 `transcript_state` 与 `pending_outbound` 塞进每次 connect 调用，代码看起来更局部，却让断线等于状态重建。
- 把 read 与 write 合进一个循环，背压会从出站队列直接传导到入站。
- 让 ChannelParser 在第一个 chunk 就猜 phase，分片边界会把 header 切成误判。

代价也随之转移。状态保留在循环之外，清理责任就从单次连接转移到监督器与 detach 收尾路径；如果收尾顺序错了，保留的状态会从连续性保障变成泄漏源。可迁移的判据是先画状态生命周期，再画连接生命周期，两条线交叉的地方就是需要显式收尾的边界。

| 机制 | 必须保留的状态 | 可以放手的对象 | 失效边界 |
| --- | --- | --- | --- |
| 重连监督器 | `RealtimeTranscriptState`、`pending_outbound` | 单次 transport 连接 | 停止信号未被优先轮询，或状态被放进连接尝试内部 |
| caller 读写解耦 | 已接收入站事件、transcript 推进 | 未完成的 pending writes | 读写被塞回同一循环，出站背压传导到入站 |
| BEM ChannelParser | `buffered_text`、已判定 `phase` | 已释放的 envelope | header 未完整就提前定相，或流尾未 flush |

> **表 5**：三种机制的失效模式都指向同一类错误，把「当前连接」误当成「状态生命周期」的边界。

这也是它们比单纯增加重试次数更可靠的原因。重试只能覆盖一次失败的连接，覆盖不了失败前后状态应该落在哪里；一旦状态归属错了，重试次数越多，重复写入与阶段错乱的机会反而越多。

## 总结与重点回溯

实时语音 Agent 的 sideband 工程，最终落在三个边界上。停止信号必须在 biased select 的第一顺位，连接状态必须活在重连循环之外，入站与出站必须通过独立 future 切开背压，BEM 的 header 必须在完整之后才允许定相。这些判断不依赖具体的网络抖动模型，也不依赖某次压测数字。它们只依赖源码里已经写死的不变量：200ms 与 5s 的退避区间、30s 的稳定窗口、read/write 的独立推进、detach 的排空顺序，以及 `buffered_text` 的缓冲语义。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 停止信号优先于连接尝试 | biased select 保持第一顺位；若被普通 select 取代则失效 | §1 | 图 1 / 表 1 |
| transcript 状态跨重连保留 | 状态位于循环之外；若放进连接尝试内部则断裂 | §2 | 表 2 |
| 入站不被出站背压阻塞 | read/write 为独立 future；若合并则背压穿透 | §3 | 图 2 / 表 3 |
| detach 先停写再排空后 flush | 已接收入站事件可排空；pending writes 不重放 | §4 | 图 2 / caller_sideband.rs |
| BEM header 完整后才定相 | buffered_text 持续累积；finish 冲刷尾部 | §5 | 图 3 / 表 4 |
| 状态归属先于重试次数 | 连接只是状态的消费者；状态放错则重试放大错误 | §6 | 表 5 |

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/realtime_conversation/sideband.rs`（全文 227 行）——重连退避常量与 `spawn_webrtc_sideband_input_task` 的重连状态保持。
- `openai/codex` @ `702e20e7`，`codex-rs/core/src/realtime_conversation/caller_sideband.rs`（全文 125 行）——读写解耦、detach 排空与不重放 pending writes。
- `openai/codex` @ `702e20e7`，`codex-rs/core/src/realtime_conversation/bem.rs`（全文 71 行）——`message_phase` 通道映射与 `ChannelParser` 流式分相。
