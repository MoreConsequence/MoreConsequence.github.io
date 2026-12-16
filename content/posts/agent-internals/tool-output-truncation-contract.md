---
title: "工具输出截断契约与模型自救原理解析"
description: "工具输出超过预算后发生什么，取决于三层条款：切断点选在头、尾还是中间；『已截断』这句话带不带行号区间与全文路径；计量单位按字节、字符还是 token 近似。本文逐行对照 Pi、OpenHands、Codex 三个实现的截断管线——Pi 的 bash 通知带行号区间与落盘路径，OpenHands 同一函数按 save_dir 分叉出 T1 与 T3 两档通知，Codex 的 token 近似按『字节数/4』计算并在 CJK 上受词表影响出现预算漂移。截断通知不是日志，是给模型的分页 API。"
publishedAt: "2026-11-29"
updatedAt: "2026-12-06"
tags: ["Agent", "工具输出", "截断", "上下文工程", "CJK", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# 工具输出截断契约与模型自救原理解析

**TL;DR：** 工具输出截断不是一条事后日志，而是工具与模型之间的分页与预算合同：切断点（head/tail/middle）、通知字段（行号区间、全文路径、token 计数）与计量口径（字节、字符还是 `字节/4` 近似）共同决定模型能否自救。对照 Pi、OpenHands、Codex 三个实现，缺了「缺多少、缺在哪、去哪补」的截断提示会把可补读的残片变成静默失真。

## 前言

工具输出超预算后发生什么，常被当成一条日志：「输出太长，已截断」。核证三个实现后，真相更像一份隐式契约：切断点（头、尾或中段）、通知携带的信息（行号区间、全文路径、token 计数）与计量单位（字节、字符或 token 近似），共同决定模型有没有自救入口。通知带行号与路径时，模型可发起二次读取补全残片；只有一句空泛提示时，模型只能重跑工具或带残缺信息继续推理。

判据一条：评审任何工具输出管线时，把截断通知当 API 合同读，不当日志读——先看它给了哪些可执行动作，再核它的计量单位在 CJK 上怎么算。

> **核心命题卡**
> - **核心问题**：工具输出超过上下文预算时，截断管线如何设计才能让模型拥有自救入口而不是盲目重跑？
> - **核心判断**：截断是隐式契约，由三层决定：切断点（head/tail/middle）、通知品质（四档谱系：T0 无通知 → T1 裸事实 → T2 规模 → T3 分页）、计量单位（字节/字符/token 近似）。Pi 的 bash 通知带区间与落盘路径（T3）；OpenHands 在 `maybe_truncate` 里按 `save_dir` 分叉出 T1 与 T3 两档；Codex 按 `字节数/4` 估算 token（T2），在中文典型词表下低估真实占用。
> - **最反直觉的一条**：三套源码里通知与计量的工程投入与切断点本体相当——Pi bash 通知分三个分支配结构化输出，OpenHands 用内容哈希去重落盘，Codex 配 20% 序列化余量与估算 header。通知不是副产品，而是接口主条款。
> - **适用边界**：本地 harness 的工具输出管线；模型侧会不会真的去读全文依赖模型能力，本文只分析契约是否提供入口。默认值分别为 Pi 的 2000 行 / 50KB、OpenHands 的 50K 字符，Codex 由调用方传入 token 预算，均非行业通用阈值。
> - **跳读索引**：契约定义 → §1；切断点与失败模式 → §2；通知品质分档 → §3；CJK 计量三方对照 → §4；边界与验收 → §5。

## §1 截断通知不是日志，是给模型的分页 API

先立概念。工具输出进入上下文前要过一道预算闸：超了就切，剩下的进入模型可见文本。此时模型面对一份不完整信息，它是否知道「不完整」、缺了哪段、去哪补全，全由通知文本决定。

通知文本因此是一个接口，每一项信息对应一种可能动作：行号区间定位缺口，全文路径支持二次 `read`，原始 token 计数帮助估算损失规模。

把这套条款正式化，契约由三层构成，层层递进：

- **切断点**：在哪切——head、tail 还是 middle；决定「丢的是什么性质的信息」。
- **通知品质**：切了之后告诉模型多少——按 §3 的四档谱系从 T0 到 T3；决定「知不知道丢了、能不能定位、能不能补」。
- **计量单位**：预算按什么算——字节、字符还是 token 近似；决定「切多少才算够」在目标语言上是否诚实。

三层相互约束：切断点选对但通知无路径，模型只能在残片上猜测；通知写全但计量失真，留下的内容与标称预算对不上。

工程讨论常把重心全放在第一层（「切头还是切尾」），第二层被当成文案，第三层直到非 ASCII 管线超预算才暴露。可核验的源码结构恰恰相反：Pi `bash.ts` 为通知写了三个分支与 `formatOutput` 装配，OpenHands 写了两条完整句式常量加哈希落盘，Codex 把双项元数据 header 与 1.2 倍序列化余量绑在一起。[E-02][E-04][E-06]

Pi 的 bash 工具把这张接口写得很全。截断发生后，通知按三种情形各给一行：

```ts
// badlogic/pi-mono @ 1402973: packages/coding-agent/src/core/tools/bash.ts:L342-L356（节选）
				if (truncation.truncated) {
					// 结构化通道同步暴露截断元数据与落盘路径
					details = { truncation, fullOutputPath: snapshot.fullOutputPath };
					// 不变量：输出连续对齐末行，反推出可见区间起止行号
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						// 兜底分支：单行超限时按末行字节数报告，仍附全文路径供补读
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${snapshot.fullOutputPath}]`;
					} else if (truncation.truncatedBy === "lines") {
						// 行数/字节两分支均须同时给出起止行号与 Full output 路径
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${snapshot.fullOutputPath}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${snapshot.fullOutputPath}]`;
					}
				}
```

按行数或按字节截断的两个分支，都给出 `[Showing lines X-Y of N ... Full output: <path>]`；单行超长的部分行兜底分支，则改为 `[Showing last <size> of line N (line is <total>). Full output: <path>]`。模型拿到行号定位与临时文件路径后，才能用 `read` 按偏移补读。[E-02]

结构化通道也在同步传递截断事实。`bashOutputSchema` 面向 `codemode` 等 programmatic 调用方，提供 `output`、`truncated` 与 `full_output_path`（`"Full output, when truncated"`）三字段；其中 `output` 独立于模型可见文本，由调用脚本自行决定转发多少。[E-02]

两条通道在「是否截断」和「全文路径」上保持同构，但传递内容并非镜像：日志只给人看，契约要同时服务模型文本与脚本调用方。工具 schema 描述还提前公示了规则（`"Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file."`），模型在首次调用前即知边界。[E-09]

异常路径同样受契约约束。Pi 的 bash 工具在超时或中止时先 `finishOutput()` 固定已收集快照，再在错误文本后附加 `Command timed out after N seconds` 或 `Command aborted`。[E-02] 一个跑了 49 秒超时的命令不至于全有或全无，模型仍可从部分快照继续判断。

把通知当 API 看待后，改文案就不再是零风险操作：删掉路径或改掉行号格式，会直接破坏下游分页动作。评审时该问「哪段信息会被谁消费」，而不是「句子通不通顺」。

![图 1 · 截断契约的三站分流：切断点 → 通知分支 → 自救入口](/images/tool-output-truncation-contract-fig-1.svg)

> **图 1**：三站分流图揭示了同属 T1–T3 谱系的实现如何在中站因字段与 `save_dir` 分支走向不同自救入口，其中蓝色定位字段决定了末端能否补读。

## §2 切断点选择改变失败模式：head/tail/middle 各丢什么

契约的第一层条款是切断点。同一份 100 行输出，切头、切尾还是切中段，丢掉的信息性质截然不同。Pi 把 `truncateHead` 与 `truncateTail` 写成一对对称函数：前者注释写明用于文件读取看开头，后者用于 bash 看尾部报错与摘要。[E-01]

假设编译日志第 20 行报错、第 95 行出摘要：head 截断（留前 50 行）保住现场但丢掉摘要；tail 截断（留后 50 行）保住摘要却丢掉现场。两者没有绝对优劣，切断点选错工具语义，丢的就是最关键的那段。

head 侧对首行超限做了不对称处理。`truncateHead`（`truncate.ts:L78-L83,L103-L119`）在第一行就超过 50KB 时直接返回空内容，并置 `firstLineExceedsLimit: true`。[E-01]

这种不对称有明确语义依据：bash 末行尾部往往就是状态结论，给一部分仍有价值；文件首行若本身是 60KB 压缩 JSON 或 base64，切半行没有独立语义，不如直接置布尔标记告知「无法按行呈现」。

tail 截断的实现细节里埋着第二个方向性决定——预算用尽时向前还是向后牺牲：

```ts
// badlogic/pi-mono @ 1402973: packages/coding-agent/src/core/tools/truncate.ts:L196-L215（节选）
	let truncatedBy: "lines" | "bytes" = "lines";
	let lastLinePartial = false;

	// 从末行逆序扫描，双受限于 maxLines 与 maxBytes
	for (let i = lines.length - 1; i >= 0 && outputLinesArr.length < maxLines; i--) {
		const line = lines[i];
		const lineBytes = Buffer.byteLength(line, "utf-8") + (outputLinesArr.length > 0 ? 1 : 0); // +1 for newline

		// 不变量：常规路径宁可留白也不收半行，触及字节上限立即停手
		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			// Edge case: if we haven't added ANY lines yet and this line exceeds maxBytes,
			// take the end of the line (partial)
			// 唯一例外：首条末行即超 maxBytes 时截其末尾并置位 lastLinePartial
			if (outputLinesArr.length === 0) {
				const truncatedLine = truncateStringToBytesFromEnd(line, maxBytes);
				outputLinesArr.unshift(truncatedLine);
				outputBytesCount = Buffer.byteLength(truncatedLine, "utf-8");
				lastLinePartial = true;
			}
			break;
		}
```

循环从末行向前扫，字节超限时立刻停手：保住**完整**尾部行，牺牲更靠前的内容，绝不为了塞满预算多收半行。仅当一行都放不下时，才截取该行末尾并置 `lastLinePartial`。[E-01] 契约的价值不在常规路径，而在边界对齐失败时确定牺牲哪一侧。

middle 截断是第三种选择。Pi 的 `readFullOutput`（`output-accumulator.ts:L149-L172`）在结构化输出预算内按 `maxBytes/2` 字节切头尾，中段插入 `[... N bytes omitted ...]`。[E-03] 它的风险是「假完整」：头尾连贯、省略标记只报字节数不报行数，programmatic 调用方容易低估中段缺口。

截断与会话压缩（compaction）的边界也需划清。截断发生在单次工具结果进上下文前，失效表现为单步信息不足；压缩发生在多轮历史消息达到窗口上限后，失效表现为跨轮状态（错误码、幂等键）丢失。看通知措辞即可分辨归因：截断带路径/行号，压缩留下摘要文本。

「永不产半行」是一般规则，因为模型按行号引用和匹配高度依赖行完整。Pi 在 `coding-agent` 版头注释写明 `"Never returns partial lines (except bash tail truncation edge case)."`。[E-01]

`durable` 包保留了共享常量（2000 行 / 50KB）与 `truncateHead` 逻辑，但**不含 `truncateTail`**，其头注释也改写为流由 `OutputBuffer` 截断（L9），而 `L47` 的 `"One implementation, shared with the output buffer."` 指向 `utf8ByteLength`。[E-08] 同一仓库内，跨包共享的是默认阈值与 UTF-8 字节口径，而非完全相同的函数集。

![图 2 · head/tail/middle 三种切断点的信息损失对照](/images/tool-output-truncation-contract-fig-2.svg)

> **图 2**：同一份 100 行示意输出在三种切断点下的保留区间与错误位置失效对照，直观区分了现场丢失、摘要丢失与 middle 的假完整风险。

## §3 通知品质的分档：从「无通知」到「路径加行号」决定模型能否自救

契约的第二层条款是通知文本的信息密度。把三套实现（含两个并存分支）排在一起，可以标出从 T0 到 T3 的四档谱系：

| 实现 | 切断点 | 档位 | 截断通知（原文关键部分） | 携带信息 | 契约提供的动作 |
| --- | --- | --- | --- | --- | --- |
| Pi · bash | tail · 行/字节 | T3 分页 | `[Showing lines X-Y of N ... Full output: <path>]`（部分行报末行字节） | 区间/行号、总数、路径 | 模型按路径补读；估算缺口规模 |
| Pi · readFullOutput | middle · 字节 | T2 规模 | `[... N bytes omitted ...]` | 仅省略字节数 | programmatic 调用方知缺口，难定位行 |
| OpenHands · 无 `save_dir` | middle · 字符 | T1 裸事实 | `<response clipped><NOTE>…only part of the full response has been shown to you.</NOTE>` | 仅「被截断」事实 | 模型知不完整；无补读入口 |
| OpenHands · 带 `save_dir` | middle · 字符 | T3 分页 | `…saved to {file_path} … (truncated part starts around line {line_num}).` | 路径、起始行号 | 模型按路径补读；从指定行号续读 |
| Codex | middle · token 近似 | T2 规模 | `Warning: truncated output (original token count: N)\nTotal output lines: N` | 原始 token 数、总行数 | 模型校准损失规模；无补读路径 |

> **表 1**：五条通知按信息密度排成 T0–T3 谱系（T0 无通知作为谱系下界，未在五条样本中出现）；出处见 E-02、E-03、E-04、E-06。

OpenHands 的 `truncate.py` 最能说明「品质是配置分叉」。无 `save_dir` 时发 `DEFAULT_TRUNCATE_NOTICE`（T1），仅声明响应被截断；传入 `save_dir` 且写盘成功时切到 `DEFAULT_TRUNCATE_NOTICE_WITH_PERSIST`（T3），给出 `{file_path}` 与近似起始行号 `{line_num}`。[E-04]

带 persist 分支的可靠性依赖同文件里的去重机制：`_save_full_content` 按内容 SHA-256 前 8 位命名（`{tool_prefix}_output_{content_hash}.txt`），目录不存在则创建，文件已存在则跳过。[E-05] 内容寻址稳住了同目录内的文件名，但跨会话切换 `save_dir` 或写盘异常回退（返回 `None` 降级回 T1）仍会让补读入口失效。

必须如实标注边界：本节核验的是 `truncate.py` 的常量与 `maybe_truncate` 分支逻辑，具体哪类工具传入 `save_dir` 取决于调用方接线。两档并存至少表明设计者认可：对一次性消耗品输出，T1 裸事实是合理取舍，不必一律落盘。

T0–T3 谱系因此是一把定档刻尺：T0（无通知）只在理论上作为下界存在；T1 对应「输出用完即弃」；T2 对应「截后够用、只需校准预期」；T3 才对应「预期模型补读」。选型前先问「这段输出被切后还值不值得续读」，再决定要不要承担落盘成本。

Codex 走了 T2 路线：不落盘，但用 `"Warning: truncated output (original token count: {original_token_count})\nTotal output lines: {total_lines}"` 告知损失规模，并配合 `with_serialization_allowance` 预留 20% 序列化与 header 空间。[E-06] 它的目标不是引导二次读取，而是校准模型对信息损失的预期。

## §4 按字节、字符还是 token 近似切：三方口径在 CJK 上分叉

契约的第三层条款是计量单位。把三家实现放在同一条比较轴上，计量策略分成了三种：Pi 以字节（`50KB`）加行数（`2000`）为主，OpenHands 按字符串字符数（`len(content)`，默认 `50_000`），Codex 则用 UTF-8 字节数除以 4 估算 token。[E-01][E-04][E-07]

```rust
// openai/codex @ 42248f5: codex-rs/utils/string/src/truncate.rs:L6,L94-L103（节选）
// 计量不变量：固定按每 4 个 UTF-8 字节估算 1 token
const APPROX_BYTES_PER_TOKEN: usize = 4;

pub fn approx_token_count(text: &str) -> usize {
    // Rust str::len() 返回 UTF-8 字节数而非字符数，除以 4 向上取整
    let len = text.len();
    len.saturating_add(APPROX_BYTES_PER_TOKEN.saturating_sub(1)) / APPROX_BYTES_PER_TOKEN
}

// 预算反算字节上限；中文 3B/字恒估为 0.75 token/字，易静默超装
pub const fn approx_bytes_for_tokens(tokens: usize) -> usize {
    tokens.saturating_mul(APPROX_BYTES_PER_TOKEN)
}
```

`approx_token_count` 的核心是 `text.len()`——Rust `str::len()` 返回 UTF-8 **字节数**，除以 4 得到近似 token 数。[E-07] 对英文内容，4 字节/token 与常见 tokenizer 贴近；对 CJK 内容，每字占 3 个 UTF-8 字节，`字节数/4` 给出的估算值固定为 **0.75 token/字**。

若目标模型 tokenizer 对中文落入 1~1.5 token/字（经验假设，随词表而异），预算就会静默超装。以 `50,000` token 预算为例：`approx_bytes_for_tokens` 折算为 `200,000` 字节；全中文约 `6.67` 万汉字（`200,000 ÷ 3`），按 1~1.5 token/字计，真实占用约 `6.67 万~10 万` token，实际放宽了三分之一到一倍。

需要注意反例边界：上述放大方向以「真实 tokenizer > 0.75 token/字」为前提；若某些针对中文扩充词表的 tokenizer 低于 `0.75 token/字`，偏差方向会反转成低估容量、过早截断。因此偏差方向虽是工程常见假设，上线前仍须用目标模型实测验证。

偏差在 Codex 里还会双向叠加：不仅截断预算会超装，header 里的 `original_token_count` 同样按 `字节数/4` 算出，在中文长输出上双双偏低。中英混排时，偏差率随中文占比连续漂移，没有单一常数可以一键修正。

对照另外两家，各自的边界也很清晰：

- **Pi（字节 + 行数，单行例外按字符）**：`bash` 与 `read`（`read.ts:L96,L177-L192`）均以 `DEFAULT_MAX_BYTES = 50KB` 与 `2000` 行为主预算，其中 `read` 虽按行读取仍受 50KB 字节闸门约束；仅 `grep` 单行上限 `GREP_MAX_LINE_LENGTH = 500` 按字符截断。[E-01][E-09] 字节上限忠实于传输体积，但 50KB 中文约 1.7 万字，仍不直接等于 token。
- **OpenHands（纯字符 `len(content)`）**：`maybe_truncate` 按 Python 字符串长度做 middle 切分，默认 `50_000` 字符。[E-04] 同为 50,000 字符，英文约 50KB、中文约 150KB；纯字符计数对单字信息密度更直观，却不反映 UTF-8 字节膨胀与真实 token 差异。

为什么不干脆用真实模型 tokenizer 精确计量？这条「未选之路（The Road Not Taken）」的代价有三项：多 MB 日志逐次分词的 CPU 延迟、跨供应商/跨版本模型切换带来的词表维护与版本漂移，以及工具侧仍无法对齐服务端 JSON 封装与系统提示的额外开销。工程上退而求其次选字节或 `字节/4`，买的是零外部依赖与确定性速度，代价是跨语种的计量失真。

字符边界安全上，三家都守住了底线：OpenHands 与 Codex `truncate_middle_chars` 按字符切片，不会截断汉字；Pi `truncateStringToBytesFromEnd` 虽按字节回扫，仍靠 `(buf[start] & 0xc0) === 0x80` 跳过 UTF-8 续字节（`truncate.ts:L256-L259`），避免残缺序列。[E-01][E-07] 分叉不在「是否乱码」，而在「预算是否诚实」。

![图 3 · CJK 与 ASCII 在字节/4 近似下的预算偏差曲线](/images/tool-output-truncation-contract-fig-3.svg)

> **图 3**：`字节/4` 估算与真实 token 占用的比值随内容语言构成漂移的方向示意，说明为何英文样例调好的预算在 CJK 上会静默放宽。

## §5 静默失真比显式报错更贵：本地截断契约的失效边界与四项验收

把三层条款合起来，失效模式可以按「是否产生显式症状」排成一张排查表：

| 失败场景 | 契约缺哪项 | 典型表现 | 对应证据 |
| --- | --- | --- | --- |
| 模型知道不完整却被迫盲目重跑 | 停在 T1 裸事实（无路径/行号） | 通知明示部分展示，但无补读入口 | E-04（无 `save_dir`） |
| 模型不知自己不完整（理论下界 T0） | 完全缺失通知 | 在残片上直接推理，错误向下游传播 | 谱系下界（三样本未见） |
| 补读扑空 | 路径跨会话漂移、已清理或写盘失败 | `read` 报文件不存在或通知回退 T1 | E-05、`save_dir` 边界 |
| 预算与计数静默超装 | CJK 下 `字节/4` 近似低估 | 标称 50K token 实际占用更高，无报错 | E-07 |
| 边界情形半行入上下文 | 未显式处理超长首行/末行 | 下游按行引用与匹配失去锚点 | E-01 |

> **表 2**：五类失效与契约条款的对应；前两类（除理论下界 T0 外）与第三类会触发模型重试或报错，后两类则静默放宽或破坏行锚点。

推荐最常被采用的 T3 落盘方案时，必须把它的四项隐性代价算全：

- **I/O 与生命周期张力**：每次超限多一次写盘；若临时目录按时间提前清理，就会制造上表的「补读扑空」。
- **路径稳定性边界**：内容哈希可防同目录下重复写盘，但若 `save_dir` 随工作目录或会话切换变化，历史通知里的 `{file_path}` 仍会失效。
- **权限面暴露**：落盘文件权限随宿主进程，同机其他进程可读；路径进入上下文后也会写入日志与遥测。
- **通知自身的预算税**：路径、行号与声明文本同样吃上下文，极紧预算下需像 Codex `1.2×` 余量那样预留空间。

还有一个架构边界属于部署层：本文面向「本地 harness 截断后喂给模型」的场景。若截断由服务端 API 代执行，通知字符串就是跨租户接口合同，改动需要版本化与灰度窗口，演进约束远高于本地修改一行常量。

评审一条工具输出管线时，按以下四项验收即可闭环：

1. **切断点匹配语义**：文件读保头、诊断流保尾、两端结构化输出用 middle。
2. **通知提供可消费入口**：需续读的输出必须达到 T3（路径 + 行号），且如实区分 programmatic 与模型通道。
3. **落盘路径在补读窗口内稳定**：内容寻址防重名，同时检查清理周期与 `save_dir` 一致性。
4. **中文样例三数核对**：拿一段真实中文混合日志过一遍管线，核对「标称预算、实际截断位置、通知计数」三者是否自洽，再交给模型实测一轮补读。

## 总结与重点回溯

截断不是一条事后日志，而是工具与模型之间的分页与预算合同。Pi 用三分支通知、异常快照与 `lastLinePartial`/`firstLineExceedsLimit` 把边界写实；OpenHands 用 `save_dir` 分叉出 T1 与 T3 两条路，并以内容哈希稳住同目录路径；Codex 专注规模估算与 20% 序列化余量，却因 `字节/4` 口径在 CJK 上面临实测校验需求。

评审时把截断通知单独抄出来读：它能不能独立回答「缺了多少、缺在哪、去哪补」，再结合目标语言实测一遍计量口径，契约是否可靠便一目了然。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 截断通知是分页 API：字段决定模型能否补读 | 只分析契约是否提供入口；实际补读依赖模型能力 | §1 | 图 1 / E-02、E-06 |
| 切断点（head/tail/middle）与工具语义绑定 | 失败对照依赖错误位置分布；`durable` 不含 `truncateTail` | §2 | 图 2 / E-01、E-03、E-08 |
| 通知品质四档谱系（T0–T3）与 `save_dir` 分叉 | 谱系以三仓库当前实现为限；接线条件取决于调用方 | §3 | 表 1 / E-02、E-03、E-04、E-05 |
| 三方计量口径分叉：字节、字符与 `字节/4` 近似 | CJK 超装方向以词表 `>0.75 token/字` 为前提，须实测校准 | §4 | 图 3 / E-04、E-07、E-09 |
| 静默失真优先级高于显式报错，落盘自带四项运维代价 | 适用于本地 harness 管线；服务端截断需走 API 版本化 | §5 | 表 2 / E-01、E-04、E-05、E-07 |

> **表 3**：核心判据、成立前提与正文、图表、证据编号的索引。

> 证据编号 E-01…E-09 对应 `evidence-manifest.md` 的条目；完整 Commit SHA 与检索日期（2026-11-30）见该文件。

## 参考资料

- [E-01] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/coding-agent/src/core/tools/truncate.ts:L1-L13,L78-L83,L103-L119,L168,L196-L215,L245-L262`——函数头注释、双独立上限、`firstLineExceedsLimit`、`lastLinePartial` 与 UTF-8 续字节回退。
- [E-02] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/coding-agent/src/core/tools/bash.ts:L52-L62,L255,L342-L356,L374-L379`——`codemode` 结构化输出契约、schema 预告、通知三分支与超时/中止保留快照。
- [E-03] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/coding-agent/src/core/tools/output-accumulator.ts:L91-L117,L149-L172`——`persistIfTruncated` 落盘与 `readFullOutput` 按 `maxBytes/2` 字节做 middle 截断。
- [E-04] OpenHands/software-agent-sdk @ `843a98c19068b4d440955a85cfcfb57a206fceb2`，`openhands-sdk/openhands/sdk/utils/truncate.py:L12-L25,L50-L118`——50K 字符上限、两档通知常量与 `maybe_truncate` 按字符 middle 切分及 `save_dir` 分叉。
- [E-05] OpenHands/software-agent-sdk @ `843a98c19068b4d440955a85cfcfb57a206fceb2`，`openhands-sdk/openhands/sdk/utils/truncate.py:L28-L47`——SHA-256 前 8 位内容哈希落盘去重与失败回退。
- [E-06] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/utils/output-truncation/src/lib.rs:L20-L33,L41-L51`——20% 序列化余量与 token/行数 header。
- [E-07] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/utils/string/src/truncate.rs:L6,L47,L94-L103`——`APPROX_BYTES_PER_TOKEN = 4`、基于字节数的 token 近似与 `truncate_middle_chars`。
- [E-08] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/durable/src/truncate.ts:L1-L13,L47-L48`——共享 `DEFAULT_MAX_LINES`/`DEFAULT_MAX_BYTES` 与 `truncateHead`（不含 `truncateTail`），以及与 `OutputBuffer` 共享 `utf8ByteLength` 的注释。
- [E-09] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/coding-agent/src/core/tools/truncate.ts:L13`、`bash.ts:L255`、`read.ts:L96,L177-L192`——`grep` 单行按字符、`bash` 与 `read` 主预算均受 50KB 字节与 2000 行约束。
