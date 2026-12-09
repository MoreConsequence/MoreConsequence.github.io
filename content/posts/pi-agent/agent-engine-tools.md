---
title: "Agent 的手，为什么 4 个工具够用，以及 bash 沙箱的实质"
description: "拆 Pi 的 4 个内建工具（read/bash/edit/write）设计：为什么多工具含金量低、50KB 输出滚动缓冲、进程树终止与超时、可插拔的 BashOperations 怎样在不改核心的前提下把 bash 换成 SSH 或容器。"
publishedAt: "2026-08-20"
updatedAt: '2026-12-07'
tags: ["Agent", "工具", "沙箱", "开源"]
draft: false
featured: false
series: "Agent 的方方面面"
---

**TL;DR：** 工具的取舍是 Agent 架构里最容易被"功能竞赛"带偏的一环。Pi 只有 4 个内建工具——`read`、`bash`、`edit`、`write`——却足够完成整个编码工作流：`bash` 是万能缺口，另外三个负责低风险的文件动作。

四个工具实现加起来约 1600 行，其中 bash 占 510 行，工程含量集中在这里：50KB 输出滚动丢弃 + 溢出写临时文件、超时和 AbortSignal 杀进程树、输出清理，以及可插拔的 `BashOperations` 接口——**沙箱不是内置的锁，而是能把 bash 换成远程/容器执行的后门**。

## 前言

终端的 Agent 看起来很统一：给模型几个工具，它就能读写文件、跑命令。但工具设计的分歧恰恰发生在"要不要为每件事造一个专用工具"上——工具越多，模型的学习成本与 schema 占用的上下文越大，真正稀缺的执行能力却未必增加。

Pi 的答案是把工具面压到最小，再用一个可替换的执行后端承接所有安全与隔离需求。下面先看这 4 个工具的分工，再逐层拆 bash 的执行契约，最后回到 edit/write 那些看似低风险、实则更容易出错的细节。

> **核心命题卡**
> - **核心问题**：Agent 的工具面应该多大，`bash` 的任意执行能力又如何在不改核心工具的前提下被沙箱、远程或容器后端接管？
> - **核心判断**：工具数量不是能力上限，`bash` 加 `read`/`edit`/`write` 已覆盖编码工作流；真正的工程含量在输出有界化、进程树生命周期、参数校验与 `BashOperations` 的可替换性。
> - **适用边界**：面向本地 coding agent 的工具层设计；当任务需要强类型契约、细粒度审计或非 shell 语义的专用能力时，纯 bash 派生并非最优。
> - **跳读索引**：工具取舍 → §1；bash 输出与生命周期 → §2；可插拔沙箱 → §3；edit/write 模糊匹配 → §4；验证路径 → §5；重点回溯 → 总结。

---

## §1 工具数量不等于 Agent 能力：四个内建工具覆盖全部编码动作

01 篇引用的 Databricks 基准有一句关键结论被多数转述略过："token 单价不是任务成本的好预测因子"。理由之一就是参考实现靠工具嗅探目录——工具漫天飞，上下文就膨胀。Pi 的选择是反着来：**能由 bash 表达的，不建专用工具。**

![Agent 的手：为什么 4 个工具足够解决一切工程问题，以及 Bash 沙箱的实质](../../../public/images/pi-agent-four-tools-bash-sandbox-essence.svg)

> **图 1**：四个内建工具的分工与 bash 沙箱的实质——工具面收敛，执行后端可替换。

四个内建工具的分工如下：

| 工具 | 职责 | 为什么必须内建 |
| --- | --- | --- |
| `read` | 读文件/目录（轻量） | 高频、低风险，值得专用路径 |
| `bash` | 执行任意命令 | 万能缺口，覆盖一切专用工具能做的事 |
| `edit` | 结构化行替换（diff-aware） | 精确修改，避免"read 全文→write 覆盖"的冗余 |
| `write` | 写/覆盖文件 | 文件落盘，唯一的重置口 |

> **表 1**：四个内建工具的职责与内建理由；其余能力均可由 bash 派生。

官方文档的说法是"~4 tools"——README 甚至写死了 `selectedTools` 默认就是这组。这套取舍的逻辑是：**其余所有工具都可以是 `bash` 的语法糖**。`ls`、`grep`、`find`、MCP 里的各种能力，没有一个是 bash 做不了的。

多一个专用工具，多的不是能力，而是"模型要学会调用它 + 工具定义占上下文"两份成本。

![Agent 工具系统底层执行契约：JSON Schema 序列化 -> 强类型参数校验 -> 沙箱执行 -> 观测回填](../../../public/images/agent-tool-definition-json-schema-execution.svg)

> **图 2**：工具执行的底层契约——JSON Schema 校验先于沙箱执行，观测结果再回填给模型。

## §2 bash 是万能执行面，工程含量全在输出与生命周期治理

`packages/coding-agent/src/core/tools/bash.ts`（510 行）是四个工具里唯一的"任意代码执行"，因此全部工程含量都在"输出与生命周期"上。三个关键机制：

**输出：50KB 滚动窗口 + 超出落临时文件。** 常量 `DEFAULT_MAX_BYTES = 50 * 1024`（`tools/truncate.ts:12`）。执行中（`bash-executor.ts` 的 `executeBashWithOperations`）：

```ts
// bash-executor.ts（骨架）
// 不变量：进入模型的输出必须先净化，内存只保留有界滚动窗口
const sanitized = sanitizeBinaryOutput(stripAnsi(decoder.decode(data, { stream: true }))).replace(/\r/g, "");
if (totalBytes > DEFAULT_MAX_BYTES) ensureTempFile();      // 越过 50KB 后完整输出落盘
while (outputBytes > maxOutputBytes && outputChunks.length > 1) {
  outputChunks.shift();                                     // 内存中最多保留最近 2×50KB
}
```

输出先被清理（剥 ANSI、二进制垃圾清洗、换行归一），再进滚动窗口；一旦越过 50KB，后续全部落盘到 `tmpdir()/pi-bash-<id>.log`，最终只把滚动窗口和截断标记交给模型。

完整输出路径作为 `fullOutputPath` 留着（模型想看可以再读它）。**模型只看到有界摘要，巨量输出绕开水管进入磁盘**——这直接服务于 03 篇的"少喂上下文"。

**生命周期：超时 + AbortSignal 都杀进程树。** 看 spawn 出来的子进程在 `bash.ts` 里的治理（行 90-135）：

```ts
// detached 让子进程单独成组，便于按进程树收尾
const child = spawn(shell, [...args, command], { cwd, detached: process.platform !== "win32", ... });
// 不变量：超时与主动取消最终都收敛到 killProcessTree
if (timeoutMs !== undefined) {
  timeoutHandle = setTimeout(() => { timedOut = true; killProcessTree(child.pid); }, timeoutMs);
}
if (signal) {
  if (signal.aborted) onAbort();                       // 已取消则立即收尾
  else signal.addEventListener("abort", onAbort, { once: true });
}
```

注意 `detached` 和 `killProcessTree`：Agent 执行的命令可能自己 fork 子孙进程（`npm run build` 会拉起一堆 worker），只杀 PID 会留下孤儿进程继续跑。杀整棵进程树 + `trackDetachedChildPid` 把会话结束时的残留进程也纳入清理，是"任意代码执行"的自动收尾规矩。

**命令严格参数化，不拼字符串。** bash 工具还有一个隐蔽细节：命令通过 stdin 或参数数组传给 shell，`stdio` 明确区分（`commandFromStdin ? "pipe" : "ignore"`）——不是用模板字符串拼进 shell，避免经典的注入级错误。

## §3 沙箱不是内置锁，而是可替换的执行后端

如果你带着"沙箱在哪"来找 Pi，会扑空——安全边界不在内核，而在 `BashOperations` 接口（`bash.ts` 里，接口注释写得很直白："Override these to delegate command execution to remote systems (for example SSH)"）：

```ts
export interface BashOperations {
  // 不变量：核心工具只依赖 exec 契约，不感知后端是本地、SSH 还是容器
  exec: (command, cwd, options: { onData; signal?; timeout?; env? }) =>
    Promise<{ exitCode: number | null }>;
}
```

本地默认实现是 `createLocalBashOperations` 的 spawn 后端；而下载 SSH、容器、（08 篇要讲的）Gondolin 微 VM 沙箱，全部是**换一个 `exec` 实现**。

接口像 USB：谁的进程树归谁管、谁的工作目录谁校验（`fsAccess(cwd, F_OK)` 查 cwd 存在——模型指挥的路径可能压根不在磁盘上），都在这一个点上做替换。这解释了 pi.dev 官网"权限用什么做都可以"的底气：它不是没有权限系统，而是把权限边界设计成了**执行后端的可替换性**。

## §4 低风险的 edit/write 反而更讲究：多级模糊锚点与唯一性守卫

`bash` 管"任意"，`read`/`edit`/`write` 管"文件"。编辑侧（`edit.ts` 461 行 + `edit-diff.ts`）有两个值得抄的设计：

1. **diff-aware 行替换**：edit 按"原始文本块 → 替换文本块"操作，支持位置上下文匹配；文件进出一个 `file-mutation-queue.ts` 串行队列——并发工具调用（02 篇的并行批处理）不会互相踩同一个文件的中间态；
2. **write 是唯一重置口**：read 读、edit 改、write 覆盖，三者构成为"先看再改"的默认纪律，模型想盲改只能走 write——而这个口子永远串行。

为什么不能只用全量 `write`？修改千行大文件中的几行代码时，全量重写不仅会消耗 $O(N)$ 的输出 Token，模型在长输出中还容易出现缩略省略导致代码丢失。

而简单的 `content.replace(oldText, newText)` 精确替换同样脆弱，常见三大崩溃场景：

1. **缩进与空白符偏差**：原文件为 4 空格缩进，模型受上下文注意力偏差影响生成了 2 空格，导致精确查找失败；
2. **换行符差异（CRLF vs LF）**：Windows 文件的 `\r\n` 与模型输出的 `\n` 不匹配；
3. **同名片段歧义**：大文件中存在多个相同片段（如多个 `return true;`），缺乏唯一性约束时盲目替换首个匹配会破坏逻辑。

为此，工程实践通常在 `edit` 工具内部实现**多级降级模糊锚点匹配（Fuzzy Anchor Search）与唯一性守卫**：

![Pi 代码模糊匹配与缩进自适应算法：容忍微小空白与换行符差异](../../../public/images/pi-tutorial-fuzzy-match-indent-fix-pipeline.svg)

> **图 3**：edit 的多级降级匹配：先精确、再空白归一、最后模糊锚点，任一级多命中即拒绝。

1. **第一级：精确行比对（Exact Match）**。统一换行符后逐行精确匹配，若命中唯一位置直接替换并生成 Diff；
2. **第二级：空白归一化比对（Whitespace Normalized Match）**。忽略每行首尾空白与缩进差异；
3. **第三级：模糊 Levenshtein 滑动窗口比对（Fuzzy Anchor Match）**。通过编辑距离计算行区间加权相似度，在可配置阈值（示例实现取 `0.82`）之上寻找最佳锚点；
4. **唯一性硬约束（Uniqueness Guard）**：在任意匹配阶段，若命中多个位置，立即拒绝替换并提示模型提供更多上下文行。

参考实现（`FuzzyEditEngine`）：

```ts
// fuzzy-edit.ts
export interface EditResult {
  success: boolean;
  newContent?: string;
  diff?: string;
  error?: string;
  matchedLineStart?: number;
  matchedLineEnd?: number;
}

export class FuzzyEditEngine {
  /** 不变量：所有比较都在统一换行符下进行 */
  private static splitLines(text: string): string[] {
    return text.replace(/\r\n/g, "\n").split("\n");
  }

  /** 不变量：相似度落在 [0,1]，1 表示归一化后完全一致 */
  private static lineSimilarity(a: string, b: string): number {
    const s1 = a.trim();
    const s2 = b.trim();
    if (s1 === s2) return 1.0;
    if (s1.length === 0 || s2.length === 0) return 0.0;

    const matrix: number[][] = [];
    for (let i = 0; i <= s1.length; i++) matrix[i] = [i];
    for (let j = 0; j <= s2.length; j++) matrix[0][j] = j;

    for (let i = 1; i <= s1.length; i++) {
      for (let j = 1; j <= s2.length; j++) {
        const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
        matrix[i][j] = Math.min(
          matrix[i - 1][j] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j - 1] + cost
        );
      }
    }

    const dist = matrix[s1.length][s2.length];
    return 1 - dist / Math.max(s1.length, s2.length);
  }

  /** 不变量：任一级命中多个位置即拒绝，绝不猜 */
  public static applyEdit(fileContent: string, targetContent: string, replacementContent: string): EditResult {
    const fileLines = this.splitLines(fileContent);
    const targetLines = this.splitLines(targetContent);
    const replLines = this.splitLines(replacementContent);

    if (targetLines.length === 0 || (targetLines.length === 1 && targetLines[0] === "")) {
      return { success: false, error: "targetContent cannot be empty." };
    }

    // 1. 第一阶段：精确行比对
    const exactMatches: number[] = [];
    for (let i = 0; i <= fileLines.length - targetLines.length; i++) {
      let match = true;
      for (let j = 0; j < targetLines.length; j++) {
        if (fileLines[i + j] !== targetLines[j]) {
          match = false;
          break;
        }
      }
      if (match) exactMatches.push(i);
    }

    if (exactMatches.length === 1) {
      return this.performReplacement(fileLines, exactMatches[0], targetLines.length, replLines);
    }
    if (exactMatches.length > 1) {
      return {
        success: false,
        error: `Found ${exactMatches.length} identical exact matches. Please include more surrounding context lines to make the target unique.`,
      };
    }

    // 2. 第二阶段：空白归一化比对（忽略行首缩进与行尾空格）
    const trimmedMatches: number[] = [];
    for (let i = 0; i <= fileLines.length - targetLines.length; i++) {
      let match = true;
      for (let j = 0; j < targetLines.length; j++) {
        if (fileLines[i + j].trim() !== targetLines[j].trim()) {
          match = false;
          break;
        }
      }
      if (match) trimmedMatches.push(i);
    }

    if (trimmedMatches.length === 1) {
      return this.performReplacement(fileLines, trimmedMatches[0], targetLines.length, replLines);
    }
    if (trimmedMatches.length > 1) {
      return {
        success: false,
        error: `Found ${trimmedMatches.length} matches when ignoring indentation. Please provide more unique context lines.`,
      };
    }

    // 3. 第三阶段：模糊滑动窗口比对（取窗口内平均相似度最高的锚点）
    let bestMatchIndex = -1;
    let highestSim = 0;
    const SIM_THRESHOLD = 0.82; // 可配置下限，低于它宁可失败也不猜

    for (let i = 0; i <= fileLines.length - targetLines.length; i++) {
      let totalSim = 0;
      for (let j = 0; j < targetLines.length; j++) {
        totalSim += this.lineSimilarity(fileLines[i + j], targetLines[j]);
      }
      const avgSim = totalSim / targetLines.length;
      if (avgSim > highestSim) {
        highestSim = avgSim;
        bestMatchIndex = i;
      }
    }

    if (highestSim >= SIM_THRESHOLD && bestMatchIndex !== -1) {
      return this.performReplacement(fileLines, bestMatchIndex, targetLines.length, replLines);
    }

    return {
      success: false,
      error: `Could not find any match for the target lines (best similarity was ${(highestSim * 100).toFixed(1)}%).`,
    };
  }

  /** 不变量：splice 只替换命中的行区间，区间外内容原样保留 */
  private static performReplacement(
    fileLines: string[],
    startIndex: number,
    deleteCount: number,
    replLines: string[]
  ): EditResult {
    const newLines = [...fileLines];
    newLines.splice(startIndex, deleteCount, ...replLines);
    const diff = [
      `@@ -${startIndex + 1},${deleteCount} +${startIndex + 1},${replLines.length} @@`,
      ...fileLines.slice(startIndex, startIndex + deleteCount).map((l) => `-${l}`),
      ...replLines.map((l) => `+${l}`),
    ].join("\n");

    return {
      success: true,
      newContent: newLines.join("\n"),
      diff,
      matchedLineStart: startIndex + 1,
      matchedLineEnd: startIndex + deleteCount,
    };
  }
}
```

另一层纪律在 `02` 篇已经埋伏好：所有工具在 `agent-loop.ts` 都过 `validateToolArguments`（schema 校验）+ `beforeToolCall`（可 block）——也就是说，**工具的参数在进入 execute 之前已经被 schema 和策略层过滤过**，工具实现本身不需要信任输入。工具的"手"和策略的"闸"是分离的。

## §5 三条验证路径把工具契约变成可观察行为

读源码只能确认声明，验证要动常量。以下三步分别对应输出、后端与并发三个契约：

1. 在 clone 里把 `DEFAULT_MAX_BYTES` 改成 1KB，对一个 `seq 1 100000` 的命令跑 `pi -p`，观察 `fullOutputPath` 如何接管完整输出；
2. 给 `createLocalBashOperations` 换一个把命令写进 `echo` 的假 `exec`，体会"接口换后端"的力度；
3. 读 `file-mutation-queue.ts` 的串行化实现，确认并发 edit 不会踩同一个文件的中间态。

工具是手，策略是脊梁，日志是眼睛：手要足够少且可替换，策略在 execute 之前拦截，日志负责把每次执行变成可回溯的证据。

## 总结与重点回溯

回到开头的问题：一个 Agent 需要多少只手？Pi 的回答是四只——`bash` 负责万能执行，`read`/`edit`/`write` 负责低风险文件动作，其余能力全部由 bash 派生。工程含量不在工具数量，而在输出裁剪、进程树治理、参数校验和接口可插拔这四个约束上。

Databricks 基准里 Pi 每轮上下文优势的又一块拼图，就藏在这 50KB 滚动窗口与"临时文件溢出"里。下表把全文判据收敛成可复查的锚点，方便从结论反查正文与源码。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码文件 |
| --- | --- | --- | --- |
| 工具面收敛到 `bash` + `read`/`edit`/`write` | 通用编码任务成立；需强类型契约或细粒度审计时另设专用工具 | §1 | 图 1、表 1、`tools/` |
| bash 输出必须有界，巨量输出落盘 | 任意命令都可能刷屏；不设滚动窗口会撑爆上下文预算 | §2 | 图 2、`truncate.ts` |
| 超时与 AbortSignal 必须杀整棵进程树 | 命令会 fork 子孙进程；只杀 PID 会留下孤儿 | §2 | `bash.ts`、`bash-executor.ts` |
| 沙箱边界落在可替换的 `BashOperations.exec` | 需要本地/SSH/容器切换；核心工具不感知后端实现 | §3 | 图 1、`bash.ts` |
| edit 需多级降级 + 唯一性守卫 | 缩进、换行符与同名片段都可能让精确替换失败；命中多处必须拒绝 | §4 | 图 3、`edit.ts` / `edit-diff.ts` |
| write 是唯一重置口，文件变更串行化 | 并发 edit 必须经 `file-mutation-queue.ts` 排队，否则中间态互踩 | §4 | `write.ts`、`file-mutation-queue.ts` |
| 参数校验与策略门槛前置于 execute | schema 与 `beforeToolCall` 在工具实现之前过滤输入 | §4 | `agent-loop.ts` |

## 参考资料

- `packages/coding-agent/src/core/tools/`：bash.ts（510）/ read.ts（358）/ edit.ts（461）/ write.ts（274）/ truncate.ts（`DEFAULT_MAX_BYTES = 50KB`）/ file-mutation-queue.ts
- `packages/coding-agent/src/core/bash-executor.ts`（156 行）：`executeBashWithOperations` — 清理、滚动窗口、临时文件溢出
- `packages/coding-agent/src/core/exec.ts`（107 行）：spawn 与环境治理
- earendil-works/pi @ commit 5cd93f6（2026-08-20 浅克隆实测）
