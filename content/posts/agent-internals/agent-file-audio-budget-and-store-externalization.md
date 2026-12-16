---
title: "音频先过预算闸门再外置，工具输出才不会把历史账本撑破"
description: "基于 openai/codex @ 702e20e7 的 file_audio.rs，拆解工具音频输出如何在 inline 成本仍可测量时先过历史预算闸门，只对幸存片段惰性解码并上传到 AttachmentStore，再用文件引用或显式占位回写，从而避免外置反向放宽预算与回放重复计费。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "OpenAI Codex", "音频外置", "Token 预算", "Rust"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 音频先过预算闸门再外置，工具输出才不会把历史账本撑破

**TL;DR：** 工具输出里的音频不是普通文本，它同时占用模型历史的 token 预算和本地解码、上传成本。`file_audio.rs` 的关键不是把音频压小，而是把顺序钉死：先在音频仍按 inline 成本计量时用历史预算截断，只对幸存片段在 `spawn_blocking` 中解码并上传到 `AttachmentStore`，再用 `AudioReference::File` 或 `Inline` 结果回写；上传失败或测量异常降级为显式占位，并用 `repair_limit` 再做一次补偿截断。外置因此不是预算的逃生舱，而是一次有明确准入前提的写路径变换。

## 前言

一个 Code Mode 或自定义工具把一段转录、语音或音频片段作为工具结果返回时，Agent 运行时面对的不是一段普通文本。音频既占模型历史的 token 预算，又占本地解码与上传的 CPU、内存和 I/O；更麻烦的是，这两类成本的测量时点并不相同。token 预算需要在把结果交给模型之前闭合，解码与上传却可以推迟到确定这段音频会被历史保留之后。

直觉上有两种做法。先把音频上传到 `AttachmentStore`，拿到 `file_id` 后再按引用计算 token，能让历史里只留一个轻量引用，但会为最终被截断的片段也付出解码与上传成本。先把音频原样留在历史里，等上下文快满再压缩，能保住内容，却让音频字节随每轮请求反复进入历史。`openai/codex` 的 `file_audio.rs` 选择了第三种顺序：先在音频仍按 inline 成本计量时过历史预算闸门，只对幸存片段做惰性物化，再用文件引用或显式占位回写。

> **核心命题卡**
> - **核心问题**：当工具输出携带音频时，token 预算、解码成本与存储外部化之间应当按什么顺序闭合，才能不随重放、失败或存储降级而漂移？
> - **核心判断**：预算是准入闸门而不是事后记账。必须先按 inline 成本在历史信封内截断，再只对幸存片段解码并上传；外置不能反向放宽预算，回放也不能重跑这条写路径。
> - **适用边界**：面向会在 `FunctionCallOutput` 或 `CustomToolCallOutput` 中携带音频的 Agent 工具链；不适用于纯文本工具输出，也不适用于没有历史预算约束的一次性会话。
> - **跳读索引**：双成本与顺序 → §1；新鲜项与历史上限 → §2；准入与失败半径 → §3；上传三态与占位修复 → §4；选型对比 → §5；失效边界 → §6；决策清单 → §7；总结反查 → §末。

## §1 音频同时消耗 token 预算与解码资源，外置不能替代准入

### 1.1 两种成本共用一条历史信封

历史预算是一条信封，不是一张事后账单。模型每一轮看到的输出都必须落在 `history_truncation_token_limit` 之内；没有显式配置时，代码回落到 `default_token_limit`。

音频的 token 成本不是按字节数计，而是以 `Option<Duration>` 为输入交给 `estimate_file_audio_tokens` 估算；inline 音频则由 `prepare_and_measure_inline_audio` 现场测量。两条测量路径的共同点是，它们都发生在音频仍以内容形态存在的时候。

![图 1 · 预算闸门先于解码与上传](/images/fig-1-budget-before-store.svg)

> **图 1**：新鲜音频先按 inline 成本过历史预算，只有幸存片段才值得物化；回放项不重跑管道，超限片段不进入解码与上传。

图 1 真正要表达的不是一条流水线，而是闸门的位置。闸门在解码与上传之前闭合，意味着被历史丢弃的片段不会产生任何物化成本；闸门如果挪到上传之后，存储层就会替历史支付一笔本可避免的解码与 I/O。这个顺序差异，比“用文件引用还是内联音频”更能决定系统的成本形状。

### 1.2 外置会销毁准入所需的测量信息

一旦音频变成 `AudioReference::File`，运行时手里只剩一个引用。文件音频的 token 估算依赖 `FileAudioDurations`，它是一个 `BTreeMap<String, Duration>`，按 `file_id` 记录时长；`tokens(file_id)` 取出时长后交给 `estimate_file_audio_tokens`。

关键约束是，这个映射是线程本地元数据，既不写进 rollout，也不进入 provider 请求。跨进程回放时，时长缓存可能根本不存在，估算只能以 `None` 为输入继续。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
struct FileAudioDurations(BTreeMap<String, Duration>);

impl FileAudioDurations {
    fn tokens(&self, file_id) -> <token 数> {
        // 不变量 1：时长是线程本地缓存，不进入 rollout，也不进入 provider 请求。
        // 不变量 2：缓存缺失时以 None 进入估算，而不是伪造一个时长。
        estimate_file_audio_tokens(self.0.get(file_id).copied())
    }
}
```

这段模型解释了为什么“先外置再记账”是一个危险顺序。外置把内容变成引用，同时把精确的时长信息留在了当前线程之外；如果再拿引用去补做预算，得到的只是估算，而不是当初那段音频的测量值。代码选择在 inline 阶段完成准入，等于在测量信息最完整的时候做一次不可逆的截断，之后不再回头补账。

三种形态因此对应三种不同的账本保真度，而不是三个可以随意互换的压缩级别。

- **inline 音频**：内容仍在输出里，charge 由 `prepare_and_measure_inline_audio` 现场测量，准入信息最完整。
- **文件引用**：内容仍可寻址，charge 由 `estimate_file_audio_tokens` 估算；准入路径对 `AudioReference::File` 使用 `None`，带时长的 `FileAudioDurations` 只是线程本地缓存。
- **文本占位**：内容被显式省略，charge 置 0；它保留了输出的形状与可识别性，但不再保留音频内容。

准入必须发生在第一种形态上，因为只有那时预算和内容还在一起。外置之后再做预算，相当于用一张可能缺页的地图去追认已经搬走的货物。

## §2 只有新鲜工具输出进入管道，回放必须保持 rollout 原样

### 2.1 新鲜项与回放项的写入路径分离

`prepare_new_items` 只让新鲜结果进入存储管道：`FunctionCallOutput` 或 `CustomToolCallOutput`，且 `output.contains_audio()` 为真。回放项不重跑这条路径，保持它们在 rollout 里的原始表示。

这不是性能优化，而是幂等性约束。管道会把 inline 音频替换成文件引用或占位文本；如果回放时再跑一遍，一个 `AudioReference::File` 可能被再次上传，一个占位文本可能被再次替换，历史就会在每次恢复、分叉或重试后发生漂移。

用一句话概括，这条管道是写路径变换，不是读路径归一化。它只在事实第一次产生时执行一次，执行结果随 rollout 固化；之后的读取只消费固化结果。把变换放到读路径上，等于让“同一份历史被读了多少次”影响“历史长什么样”，这会直接破坏可重放性。

### 2.2 历史上限与生产者上限不是同一个约束

准入上限取 `metadata.history_truncation_token_limit.unwrap_or(default_token_limit)`，而不是生产者自己的输出上限。生产者的输出上限，例如 Code Mode 一侧的限制，可能高于历史截断上限；如果拿生产者上限做准入，一段音频可以在工具层合法通过，却在下一轮历史里超限。代码在音频仍携带 inline token 成本时就用历史上限截断，让更紧的那个约束先发挥作用。

`preserve_producer_limit` 处理的是另一种情况。它只在 `producer_bounded_tool_audio` 为真且 `history_truncation_token_limit` 缺失时成立；这时修复上限改为从幸存项的 charge 求和，并封顶到历史上限。它的语义不是“放宽准入”，而是“当生产者已经限界、历史又没有显式上限时，修复阶段不要凭空缩小模型原本能看到的输出”。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
async fn prepare_new_items(items, store, thread_id, ephemeral, default_token_limit) {
    for item in items {
        if !is_fresh_tool_output(item) || !item.output.contains_audio() { continue; } // 不变量 3：只处理新鲜音频输出，回放项保持 rollout 表示。
        let limit = item.metadata.history_truncation_token_limit
            .unwrap_or(default_token_limit); // 不变量 4：历史上限优先，缺省才回落到默认上限。
        let preserve = item.metadata.producer_bounded_tool_audio
            && item.metadata.history_truncation_token_limit.is_none(); // 不变量 5：仅在无显式历史上限时保留生产者额度。
        // 不变量 6：测量与准入在阻塞线程池执行，不占用异步运行时。
        let admitted = tokio::task::spawn_blocking(move || {
            admit_tool_audio(parts, limit, preserve) // 不变量 7：外置尚未发生，音频仍按 inline 成本计量。
        }).await;
        let admitted = match admitted {
            Ok(admitted) => admitted,
            Err(_) => { // 不变量 8：阻塞任务失败时整段输出降级为固定占位，不返回半成品。
                item.output = "audio content omitted because it could not be processed";
                continue;
            }
        };
        for part in admitted.inline_parts() {
            // 不变量 9：只为幸存片段解码并上传，且逐个串行等待。
            let stored = store_tool_audio(store, thread_id, ephemeral, part.audio_url).await;
            if stored.replaced_with_text { // 不变量 10：只有文本替换才触发补偿截断。
                admitted = truncate_measured_tool_output(
                    admitted, TruncationPolicy::Tokens(stored.repair_limit));
            }
        }
        item.metadata.tool_audio_budget_applied = true; // 不变量 11：记录预算已应用。
    }
}
```

这段控制流把三个决策串在一起。第一，新鲜项过滤发生在任何测量之前，回放项连准入都不会进入。第二，预算闸门发生在 `spawn_blocking` 内部，此时音频还没有被外置。第三，上传只遍历 `admitted.inline_parts()`，被截断的片段根本没有机会进入解码与存储。最后的 `tool_audio_budget_applied` 标记把“这次预算已经应用过”留在 metadata 上，供后续路径识别。

## §3 预算闸门先于物化，只有幸存片段才值得解码与上传

### 3.1 阻塞线程池把解码挡在异步运行时之外

`admit_tool_audio` 被放进 `tokio::task::spawn_blocking` 执行，而不是直接在异步任务里调用。这个位置选择有两层含义。第一层是运行时卫生：把测量与准入放进阻塞线程池，避免可能阻塞的工作占住异步运行时的工作线程。第二层是一手清单明确给出的物化边界：只有历史保留下来的片段才需要把解码后的字节真正物化出来用于上传，而且是一次一个，而不是把所有音频同时展开到内存里。

这里的代价同样明确。逐个物化降低了峰值内存，却把上传延迟拉成与幸存片段数量相关的串行序列；片段越多，尾部延迟越长。一手清单没有给出任何吞吐或延迟数字，本文也不补造。能确认的是顺序关系：先准入，后物化；先确定值得保留，再付出解码与上传成本。

### 3.2 失败半径分成单项降级与整段降级

`admit_tool_audio` 对 inline 音频调用 `prepare_and_measure_inline_audio(audio_url)`。测量失败时，它把该部分替换成 `InputText { text: error.placeholder() }`，并把 charge 置 0；输出的其余部分继续参与截断。

对 `AudioReference::File`，它用 `estimate_file_audio_tokens(None)` 计量，不依赖当前线程里可能缺失的时长缓存。随后统一调用 `truncate_measured_tool_output(measured, TruncationPolicy::Tokens(history_limit))`。

这条路径的失败半径是“单项”。一段音频测量不了，不会让整条工具输出消失；它留下一个可读的文本占位，其他文本与音频继续按预算裁决。与之相对，`spawn_blocking` 整体失败时，`prepare_new_items` 把整段输出替换成固定文本 `"audio content omitted because it could not be processed"`，失败半径是“整段”。两种半径对应两种证据完整度：部分失败仍保有输出的边界，任务级失败连边界都无法可靠保留，只能整段降级。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn admit_tool_audio(parts, history_limit, preserve_producer_limit) -> <admitted> {
    let mut measured = <空计量输出>;
    for part in parts {
        match part {
            // 不变量 12：inline 测量失败时替换为 charge 0 的文本占位，单项降级。
            AudioReference::Inline { audio_url } => {
                measured.push(prepare_and_measure_inline_audio(audio_url)
                    .unwrap_or_else(|e| InputText { text: e.placeholder(), charge: 0 }));
            }
            // 不变量 13：file 音频以 None 作为估算输入，不依赖回放中的时长。
            AudioReference::File { .. } => measured.push(<按 estimate_file_audio_tokens(None) 计量>),
            _ => measured.push(part),
        }
    }
    // 不变量 14：准入截断发生在音频仍按 inline 成本计量之时。
    let admitted = truncate_measured_tool_output(measured, TruncationPolicy::Tokens(history_limit));
    // 不变量 15：保留生产者额度时，从幸存项重算修复上限。
    let repair_limit = if preserve_producer_limit {
        // InputText 用 approx_token_count(text)，音频用 charge，再封顶到 history_limit。
        <幸存 charge 求和>.min(history_limit) // 不变量 16：修复上限不得超过历史上限。
    } else { history_limit };
    <admitted 与 repair_limit>
}
```

`repair_limit` 的求和口径值得单独看。`InputText` 用 `approx_token_count(text)` 重新计量，音频用幸存项的 `*charge`，两者相加后再用 `history_limit` 封顶。这样得到的不是一个新预算，而是“模型原本会收到的输出规模”的上界；它的用途限定在存储替换之后的补偿修复，不参与第一次准入。

## §4 上传三态与占位修复共同守住历史信封

### 4.1 File 与 Inline 是两种合法外置结果

`store_tool_audio` 在 `spawn_blocking` 中调用 `decode_audio` 解码 inline 音频，再把解码产物以 `UploadContent::ToolAudio` 上传到 `AttachmentStore`。上传结果不是单一的“成功或失败”，而是三种形状。

- **`UploadResult::File { file_id }`**：`file_id` 非空时映射为 `AudioReference::File`。
- **`UploadResult::Inline { bytes }`**：字节原样带回 `inline_audio`。
- **`AttachmentStoreErrorKind::Backend`**：错误走 fallback 或文本占位。

`Inline` 这一态经常被忽略，却是整个顺序论证的关键证据。存储层不是强制外置的汇，它可以选择把字节退回内联；因此“外置”本身是一个尽力而为的动作，不是必然结果。预算在存储之前按 inline 成本闭合，恰好让两种结果都落在同一套账本里：外置成功，历史留下引用；存储退回内联，历史保留 inline 音频，预算也不会因为结果形状变化而失真。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
async fn store_tool_audio(store, thread_id, ephemeral, audio_url) -> <上传结果> {
    // 不变量 17：inline 音频在阻塞线程池解码，避免卡住异步运行时。
    let decoded = tokio::task::spawn_blocking(move || decode_audio(audio_url)).await;
    // 不变量 18：解码产物以 UploadContent::ToolAudio 上传到 AttachmentStore。
    let result = <以 UploadContent::ToolAudio 上传 decoded>;
    match result {
        // 不变量 19：非空 file_id 才映射为 AudioReference::File。
        UploadResult::File { file_id } if !file_id.is_empty() => <AudioReference::File>,
        // 不变量 20：存储选择内联时，结果回到 inline_audio。
        UploadResult::Inline { bytes } => <inline_audio(bytes)>,
        // 不变量 21：Backend 类错误降级为 fallback 或文本占位。
        Err(AttachmentStoreErrorKind::Backend) => <fallback 或占位>,
    }
}
```

### 4.2 补偿性再截断只修复形状变化

幸存的内联音频如果在上传后被替换成 `InputText` 占位，代码会把该占位的 `*charge` 置 0，并标记 `replaced_with_text = true`，然后重新调用 `truncate_measured_tool_output(admitted, TruncationPolicy::Tokens(repair_limit))`。

这一步不是第二次准入，而是对“输出形状发生变化”的补偿：第一次截断是在音频仍按 inline charge 计量时做的；替换之后，音频段消失，文本占位出现，旧的截断结果需要按新形状重新收敛。

这里有两套账本，不能混用。准入账本里，被替换项的 charge 置 0，避免对已经准入过的音频再次计费；修复账本里，`InputText` 通过 `approx_token_count(text)` 重新计量，音频用幸存 charge，求和后封顶到 `history_limit`。前者回答“这段输出第一次进来时占了多少预算”，后者回答“替换成占位后，模型实际会收到多大的输出”。把两者压成一套数，就会出现两种错误：要么对占位文本重复计费，要么让占位文本绕过修复上限。

![图 2 · 准入账本与修复账本的两次计量](/images/fig-2-two-ledgers.svg)

> **图 2**：准入用 inline 音频 charge 截断，替换后用文本重算 repair_limit；两套口径分开，才能避免占位文本反向撑破历史信封。

图 2 把准入、存储替换与修复计量排成三行；真正决定行为的是“charge 置 0”与“文本重算”这两个动作。它们不是互相抵消，而是分别服务于两个阶段。少了任何一个，账本都会在存储成功或降级的那一步发生偏移。

## §5 四种外置顺序在预算、成本与回放上的分歧

把四种顺序放在同一张表里，分歧不在上传接口，而在预算测量的对象、被丢弃片段是否付出物化成本，以及回放是否重跑管道。表 1 的样本列不是“唯一正确解”，而是 `file_audio.rs` 在当前约束下选择的折中。

| 对比维度 | 全量内联 | 先外置再截断 | 外置后按引用精确记账 | 预算先行再外置（样本） |
| --- | --- | --- | --- | --- |
| 预算测量对象 | inline 音频的现场测量 | 文件引用或占位后的估算 | 试图用 `file_id` 反查精确时长 | inline 音频的现场测量，外置前闭合 |
| 被丢弃片段的物化成本 | 无外置，但字节随历史重放 | 已解码、已上传，成本无法追回 | 已解码、已上传，且需要持久化时长 | 零解码、零上传，截断先于物化 |
| 存储降级行为 | 不涉及存储 | Backend 错误后才降级，可能已付出成本 | 依赖时长映射完整性，缺页即失真 | 三态显式处理，失败降级为占位 |
| 回放幂等性 | 原样重放，但不解决预算膨胀 | 回放重跑会重复上传与计费 | 回放可复现，但记录携带额外账本 | 只处理新鲜项，回放保持 rollout 原样 |
| token 账目可复现性 | 同一内容同一测量口径 | 依赖线程本地时长，跨进程是估算 | 记录完整时可复现，记录膨胀 | 准入可复现，修复用估算与文本重算 |
| 主要代价 | token 成本最高，字节反复进入历史 | 峰值 I/O 与无用物化 | 历史记录承担模型不可见的账本字段 | 幸存片段串行物化，存储仍是尽力而为 |

> **表 1**：四种顺序的差异不在“能不能外置”，而在预算在何时闭合、被丢弃片段是否已经付出物化成本，以及回放是否会把写路径再执行一遍。

表 1 里最容易被低估的是“先外置再截断”的代价。它看起来只是把同一个动作换了个顺序，实际上把成本从“按幸存片段付费”改成了“按全部片段付费”：解码和上传发生在预算裁决之前，最终被历史丢弃的片段也已经走完了存储链路。预算先行则把这条成本曲线折回“只为幸存者付费”，代价是幸存片段必须串行物化，尾部延迟随片段数增长。

“外置后按引用精确记账”是另一条值得认真对待的路线。它试图让 rollout 成为一份完整的账本：文件引用、时长、charge 都能从事后记录里重建。问题在于，`FileAudioDurations` 被设计成线程本地元数据，明确不进入 rollout 或 provider 请求；要让引用精确记账，就得把这份时长映射持久化，让历史携带模型根本看不到的账本字段。这不是做不到，而是与“rollout 只记录模型可见事实”的边界发生冲突。样本选择接受估算边界，换取更薄的历史记录。

## §6 边界与反例大多来自把估算当成精确账本

![图 3 · 从测量失败到上传三态的五条出口](/images/fig-3-outcome-map.svg)

> **图 3**：前置失败按单项或整段降级为显式占位，上传结果分别映射为文件引用、内联音频或 fallback；没有一条路径让音频静默消失。

图 3 把五条出口放在同一张映射图里，目的是让“失败”不再是一个笼统的布尔值。测量异常是单项降级，阻塞任务失败是整段降级，上传三态则分别决定历史里留下引用、内联还是占位。它们的共同纪律是显式：输出形状可以变，但不能让音频无声消失。

| 失效条件 | 触发机制 | 可观测信号 | 缓解 |
| --- | --- | --- | --- |
| 对回放项重跑管道 | 把写路径变换当成读路径归一化 | 恢复或分叉后历史形状变化 | 只处理新鲜项，回放保持 rollout 表示 |
| 用生产者上限替代历史上限 | 工具层合法，历史层超限 | 下一轮请求超出历史信封 | 用 `history_truncation_token_limit` 或默认上限准入 |
| 先上传再截断 | 物化发生在预算裁决之前 | 存储 I/O 为被丢弃片段付费 | 准入先于解码与上传 |
| 测量异常直接中止 | 把单项错误升级为整段失败 | 整条工具输出丢失 | 替换为 `InputText` 且 charge 置 0 |
| 阻塞任务失败返回半成品 | 任务边界已丢失仍试图拼接 | 历史里出现不完整音频 | 整段替换为固定占位文本 |
| 占位文本不再截断 | 替换后形状变化未收敛 | 修复后输出超出原信封 | 用 `repair_limit` 再做一次补偿截断 |
| 把 charge 0 当成永久零成本 | 准入账本与修复账本混用 | 占位文本反向膨胀预算 | 修复账本用 `approx_token_count(text)` 重算 |
| 假设存储一定外置 | 忽略 `UploadResult::Inline` | 历史里缺少预期引用 | 三态显式处理，Inline 回到内联音频 |
| 假设 rollout 能精确重建时长 | 线程本地时长缓存不持久化 | 跨进程估算退化为 `None` | 接受估算边界，不把时长写进历史 |

> **表 2**：九类失效里只有少数会在调用点直接报错，多数会把“估算”或“默认值”伪装成“精确账本”，直到回放、降级或跨进程恢复时才暴露。

第一个反例是“外置后音频就不再占预算”。预算在 inline 阶段已经闭合，外置只是改变了历史里的表示，不是把已经发生的 charge 退回去。第二个反例是“先上传再截断能省解码”，实际效果相反：它为最终会被丢弃的片段也付了解码与上传成本。第三个反例是“回放也跑一遍管道才一致”，这会让写路径随读取次数重复执行，恰好破坏一致性。

第四个反例是“文件引用的 token 成本可以由 rollout 精确重建”。`FileAudioDurations` 不进入 rollout，也不进入 provider 请求；准入路径对 `AudioReference::File` 直接使用 `estimate_file_audio_tokens(None)`。跨进程恢复时，时长缓存可能缺失，估算只能以 `None` 继续。把这条路径当成精确账本，会在审计或计费时发现账目对不上，而代码本身从未承诺过这种精确性。

第五个反例是“占位文本 charge 为 0，所以不需要再截断”。charge 0 只作用于准入账本，避免重复计费；修复账本仍会用 `approx_token_count(text)` 重新计量占位文本，并用 `repair_limit` 封顶。第六个反例是“存储一定外置”，`UploadResult::Inline { bytes }` 明确保留了退回内联的合法路径。第七个反例是“阻塞任务失败会静默丢内容”，代码用固定占位文本替代整段输出，丢失是显式的，不是无声的。

本文的断言止于实读范围。`truncate_measured_tool_output`、`AttachmentStore`、`estimate_file_audio_tokens`、`prepare_and_measure_inline_audio` 与 `decode_audio` 的内部实现，一手清单均未展开；文中不对这些内部算法、性能数字或线上行为下结论，只依据已实读的类型名、方法名、字段与控制流断言。

## §7 可直接落地的决策清单

1. **把预算闸门放在外置之前**：用 inline 音频的现场测量做准入，不要把存储当成预算的逃生舱。
2. **只对新鲜工具输出执行管道**：`FunctionCallOutput` 或 `CustomToolCallOutput` 且 `contains_audio()` 为真才进入；回放项保持 rollout 表示。
3. **准入上限取历史上限**：使用 `history_truncation_token_limit.unwrap_or(default_token_limit)`，不要让生产者输出上限替代历史信封。
4. **把 `preserve_producer_limit` 限定在窄条件**：只有生产者已限界且没有显式历史上限时才成立；它的作用是修复阶段不凭空缩小输出，不是放宽准入。
5. **在 `spawn_blocking` 中做测量与准入**：把可能阻塞的工作挡在异步运行时之外，并只对幸存片段物化。
6. **单项错误单项降级**：inline 测量失败替换为 `InputText` 且 charge 置 0，保留输出其余部分。
7. **任务级失败整段降级**：`spawn_blocking` 失败时输出固定占位文本，不返回半成品。
8. **上传结果按三态处理**：非空 `file_id` 映射为 `AudioReference::File`，`Inline { bytes }` 回到 `inline_audio`，`Backend` 错误走 fallback 或占位。
9. **只在 `replaced_with_text` 时做补偿截断**：用 `repair_limit` 重新收敛输出形状，不要对所有条目执行第二次准入。
10. **修复账本单独计量**：`InputText` 用 `approx_token_count(text)`，音频用幸存 charge，求和后封顶到 `history_limit`。
11. **不要把时长缓存写进历史**：`FileAudioDurations` 是线程本地估算缓存，缺失时接受 `None` 的估算边界，不把模型不可见的账本字段塞进 rollout。
12. **用标记留下审计线索**：`metadata.tool_audio_budget_applied` 记录预算已应用，便于后续路径识别这次变换。

## 总结与重点回溯

回到前言的问题，音频外置的难点不是上传接口，而是顺序。`file_audio.rs` 把顺序钉成四句话：新鲜项才进管道，预算在 inline 阶段闭合，只有幸存片段才物化，失败必须留下显式占位。前三句决定了成本形状，最后一句决定了故障可见性。外置因此不是预算的逃生舱，而是一次有准入前提的写路径变换；它把内容从历史里搬走，却不把已经发生的预算裁决一起搬走。

代价同样清楚。幸存片段串行物化会拉长尾部延迟；跨进程的 token 账目依赖 `None` 估算，无法从 rollout 精确重建；存储层可能退回 `Inline`，外置不是必然结果；占位文本虽然显式，但内容已经丢失。这些不是实现瑕疵，而是“预算先行、按幸存者付费、回放只读”这套顺序的必然账单。接受账单，才能换来一个在重放、降级与跨进程恢复时不靠默认值猜的音频管道。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 预算必须在 inline 阶段闭合 | 外置后时长信息只在线程本地缓存，跨进程可能缺失 | §1、§6 | 图 1、图 2、E-01 |
| 只有新鲜工具输出进入管道 | 回放重跑会重复上传、计费并改写历史 | §2、§6 | 图 1、表 2、E-02 |
| 准入上限取历史截断上限 | 生产者上限可能高于历史上限 | §2、§6 | 表 1、表 2、E-02 |
| `preserve_producer_limit` 只影响修复 | 仅在生产者已限界且无显式历史上限时成立 | §2、§3 | 表 1、E-02、E-03 |
| 只有幸存片段才解码上传 | 截断先于物化，丢弃片段不付解码与 I/O | §3、§5 | 图 1、表 1、E-02 |
| 测量异常是单项降级 | 失败项替换为 charge 0 的 `InputText` | §3、§6 | 图 3、表 2、E-03 |
| 阻塞任务失败是整段降级 | 固定占位文本替代整段输出 | §3、§6 | 图 3、表 2、E-02 |
| 上传结果有三种合法形状 | `File`、`Inline` 与 `Backend` 错误分别映射 | §4、§6 | 图 3、表 2、E-04 |
| 补偿截断只修复形状变化 | 仅在 `replaced_with_text` 为真时触发 | §4、§6 | 图 2、表 2、E-02 |
| 准入账本与修复账本分开 | charge 0 防止重复计费，`approx_token_count` 重算占位 | §4、§6 | 图 2、表 1、E-03 |
| 时长缓存不进入 rollout | 跨进程估算以 `None` 为输入 | §1、§6 | 图 2、表 2、E-01 |

> **表 3**：核心判据、成立边界与正文、图表、证据之间的倒查索引。

*(注：文中源码符号、参数名与状态字段均锚定至文末参考文献对应 Commit。`truncate_measured_tool_output`、`AttachmentStore`、`estimate_file_audio_tokens`、`prepare_and_measure_inline_audio` 与 `decode_audio` 的内部实现不在本次一手阅读范围内，本文只依据已实读的函数签名、字段与控制流断言，不展开其内部算法或性能结论。)*

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/file_audio.rs:L31-L38`（`FileAudioDurations(BTreeMap<String, Duration>)`；`tokens(&self, file_id)` 调用 `estimate_file_audio_tokens(self.0.get(file_id).copied())`；该映射为线程本地元数据，不序列化进 rollout 或 provider 请求）。
- **[E-02]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/file_audio.rs:L51-L116`（`prepare_new_items`；只处理携带 `output.contains_audio()` 的新鲜 `FunctionCallOutput` 或 `CustomToolCallOutput`；准入上限取 `history_truncation_token_limit.unwrap_or(default_token_limit)`；`admit_tool_audio` 在 `tokio::task::spawn_blocking` 中执行；失败时替换为 `"audio content omitted because it could not be processed"`；对幸存 `AudioReference::Inline` 调用 `store_tool_audio`；`replaced_with_text` 为真时用 `repair_limit` 再截断；最后置 `tool_audio_budget_applied = true`）。
- **[E-03]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/file_audio.rs:L118-L163`（`admit_tool_audio`；inline 音频经 `prepare_and_measure_inline_audio` 测量，错误替换为 `InputText { text: error.placeholder() }` 且 charge 为 0；`AudioReference::File` 经 `estimate_file_audio_tokens(None)` 计量；调用 `truncate_measured_tool_output(measured, TruncationPolicy::Tokens(history_limit))`；`preserve_producer_limit` 为真时，`repair_limit` 由幸存 `InputText` 的 `approx_token_count(text)` 与音频 `*charge` 求和并封顶到 `history_limit`）。
- **[E-04]** `openai/codex` @ `702e20e7`, `codex-rs/core/src/session/file_audio.rs:L165-L215`（`store_tool_audio` / `tool_audio_after_upload`；在 `spawn_blocking` 中调用 `decode_audio` 解码 inline 音频；以 `UploadContent::ToolAudio` 上传到 `AttachmentStore`；`UploadResult::File { file_id }` 非空时映射为 `AudioReference::File`；`UploadResult::Inline { bytes }` 回到 `inline_audio`；`AttachmentStoreErrorKind::Backend` 错误走 fallback 或占位）。
