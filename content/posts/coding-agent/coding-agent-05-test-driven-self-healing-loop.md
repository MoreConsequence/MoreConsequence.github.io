---
title: "Coding Agent 测试驱动自愈闭环原理解析"
description: "生产级 Coding Agent 架构与自主执行引擎第 5 篇，深度拆解 SWE-bench 顶级智能体的测试自愈内核。从全量单测日志刷屏毒化上下文、框架内部冗余堆栈干扰反例，到结构化测试结果抽取、用户代码调用栈精准剪枝、目标用例定向重放与震荡回归熔断。"
publishedAt: "2026-10-10"
updatedAt: "2026-12-08"
tags: ["Coding Agent", "TDD", "Unit Testing", "Stack Trace", "Self-Healing", "大模型与智能体系统", "系统设计"]
series: "生产级 Coding Agent 架构与自主执行引擎"
category: "大模型与智能体系统"
draft: false
featured: true
---

**TL;DR：** 在 Aider、Cline、SWE-bench 顶尖系统与 OpenHands 等自主 Coding Agent 的工程闭环中，让模型在改完代码后运行测试、自动感知失败、定位根因并自主修复，是它能否独立交付工业代码的关键能力。未经处理的测试输出却是上下文毒药：500 个用例只失败 1 个，Vitest、Pytest 或 go test 仍会倾泻数千行日志。

这些日志混有成功的无关用例名、长达 40 行的框架内部调用栈（`node_modules` / `site-packages`）以及上万字符的 Diff 对比，会迅速挤占 Token 预算并稀释关键错误。更严重的是，模型可能在“修好用例 A 却弄坏 B、再修 B 又弄坏 A”的循环里震荡，持续消耗预算而不收敛。

本文按第一性原理拆解高阶 Agent 的测试自愈引擎：用结构化测试事件（JSON / JUnit XML）拦截输出，按源码归属做调用栈深度剪枝，对失败用例定向重放，最后以全局回归门禁和震荡熔断收口。目标是把“凭感觉乱改”的修补过程，约束成可验证、可回滚的 TDD 闭环。

## 前言

测试驱动自愈不是“让模型多跑几次测试”，而是把测试输出变成可被调度器验证的控制信号。模型只负责提出补丁，调度器负责决定哪些信号进入上下文、哪些补丁允许继续。

本文按失败模式、信号蒸馏、定向重放、回归门禁与震荡熔断五段展开，最后给出一个可运行的 TypeScript 调度器和一张安全策略矩阵。

> **核心命题卡**
> - **核心问题**：测试输出是 Agent 最直接的自愈信号，也是最快污染上下文的噪声源；怎样在有限 Token 内保留可行动的失败因果？
> - **核心判断**：自愈闭环的稳定性不取决于模型多聪明，而取决于调度器是否把“失败信号提取、单点重放、全局回归、震荡熔断”拆成四道互相约束的关卡。
> - **适用边界**：适用于具备可重复测试套件、源码工作区边界清晰的仓库；测试本身不稳定、用例与实现强耦合或无法隔离全局状态时，先修测试基础设施。
> - **跳读索引**：失败模式 → §1；蒸馏与剪枝 → §2；定向重放与回归门禁 → §3；震荡熔断 → §4；调度器实现 → §5；安全矩阵 → §6；总结反查 → 文末。

---

## §1 日志洪泛与注意力毒化为何毁掉 Agent

在初阶 Agent 的实现中，研发团队通常让模型直接执行 `npm test` 或 `pytest`，并将控制台打印出的全部内容原封不动塞回给模型：

```typescript
// 反例：没有蒸馏层时，原始 stdout 会直接进入模型上下文
// 不变量：进入模型的测试上下文只应包含失败用例、用户源码栈帧与断言差值
const output = await pty.run("npm test");
if (output.exitCode !== 0) {
  await agent.step(`测试失败，请查看输出并修复：\n${output.stdout}`);
}
```

在真实生产工程中，这种粗暴做法会立即引发三类系统性失效：

```mermaid
%% 不变量：原始测试输出不得未经蒸馏直接进入模型上下文
flowchart LR
    subgraph TrapA["陷阱 1: 上下文窗口严重毒化 (Context Poisoning)"]
        A1["运行 800 个测试用例"] --> A2["799 个成功, 仅 1 个断言失败"]
        A2 --> A3["原始输出长达 5000 行 (包含海量 PASS 列表)"]
        A3 --> A4["挤爆 Context 预算 / 关键错误信息被稀释淹没"]
    end

    subgraph TrapB["陷阱 2: 框架深层调用栈干扰 (Framework Stack Noise)"]
        B1["抛出 AssertionError"] --> B2["打印 50 行堆栈, 其中 48 行位于 node_modules 内部"]
        B2 --> B3["模型注意力被误导 / 试图修改 node_modules 第三方库"]
    end

    subgraph TrapC["陷阱 3: 全量循环的时间与 Token 成本"]
        C1["每轮修复都运行全量套件"] --> C2["分钟级等待 + 数十万 Token 冗余账单"]
    end
```

> **图 1**：原始输出直接回灌会同时造成上下文毒化、框架堆栈误导与全量循环成本，三者都会把模型注意力推离真正的失败断言。

### 1. 99% 的测试输出都是纯噪音

一个典型的大型工程单测运行，控制台输出通常包含三类低价值内容：

- **大量无关的成功标志**：`✓ tests/auth.test.ts (45 tests passed)` 连续打印数百行；
- **构建工具的启动 Banner 与版本提示**；
- **全量快照或超大对象 Diff 倾倒**：如果一个包含 200 个字段的复杂 JSON 对象中，仅仅是 `status` 字段从 `"active"` 变成了 `"pending"`，某些测试框架会默认打印出整个对象的完整序列化对比，输出几万个字符。

大模型的自注意力权重在面对如此庞杂的字符流时，核心报错信息（“第 42 行预期得到 200，实际得到 401”）会被淹没，最终表现为注意力衰退。

### 2. 框架深层调用栈的致命误导

当断言失败抛出异常时，Python、Node.js 或 Java 会打印完整的栈回溯（Traceback）：

```text
# 不变量：以下栈帧中只有最后一行属于用户源码，其余均为框架噪声
Error: expect(received).toBe(expected) // Object.is equality
Expected: 200
Received: 500
    at /workspace/node_modules/expect/build/index.js:134:25
    at /workspace/node_modules/vitest/dist/vendor/execute.js:89:12
    at processTicksAndRejections (node:internal/process/task_queues:95:5)
    at async runTest (/workspace/node_modules/vitest/dist/entry.js:45:9)
    at async /workspace/src/auth/service.test.ts:42:5
```

**致命现象：大模型被前 4 行 `node_modules` 堆栈严重误导。** 模型会产生荒谬的幻觉：“我需要去修改 `node_modules/expect/build/index.js` 来修复这个 Bug”，甚至生成修改第三方依赖的补丁，导致整个代码库无法使用。

### 3. 全量测试循环的不可承受之重

全量跑一次测试套件通常需要数十秒到数分钟，具体时间取决于项目规模与运行时冷启动。如果 Agent 每修改一次局部代码都必须跑一次全量测试，多轮迭代就会累积成分钟级等待，并产生数十万 Token 的冗余账单。

---

## §2 测试输出结构化清洗与堆栈深度剪枝

生产级 Coding Agent 不能充当控制台字符的搬运工。它必须在子进程与大模型之间，嵌入一层**测试输出高精蒸馏器（Test Output Distiller）**：

```mermaid
%% 不变量：成功用例在进入模型前必须被过滤，栈帧必须按源码边界剪枝
flowchart LR
    RawOutput["原始混乱测试输出 (5000 行)"] --> ReporterHook["结构化事件提取 / 错误正则解析"]
    ReporterHook --> FilterPassed["第一步: 彻底丢弃所有 PASS 成功用例"]
    FilterPassed --> StackSifter["第二步: 源码堆栈剪枝 (剥离 node_modules / 运行时框架)"]
    StackSifter --> ExtractDiff["第三步: 断言预期差分精简 (仅保留关键字段)"]
    ExtractDiff --> HighSignalContext["高信噪比自愈上下文 (示例量级: 约百余 Tokens)<br/>准确定位失败文件、行号与断言差值"]
```

> **图 2**：蒸馏器把原始输出逐级压缩为只含失败文件、行号与断言差值的高信噪比上下文。

### 1. 结构化测试结果优先原则

最稳妥的方案是直接规避控制台字符串解析，在执行测试命令时动态注入结构化 Reporter 标志：

- **Vitest / Jest**：`--reporter=json` 或 `--reporter=junit`；
- **Pytest**：`-q --tb=short --junitxml=report.xml`；
- **Go test**：`go test -json`；
- **Cargo test**：`cargo test -- --format=json`。

通过读取内存中的 JSON 流，Agent 可以用 $\mathcal{O}(1)$ 的时间复杂度直接提取失败用例的集合数组，完全免疫 ANSI 控制码与换行排版的干扰。

### 2. 源码调用栈深度剪枝

当只能从控制台捕获文本栈回溯时，必须执行基于**源码路径边界（Workspace Boundary）**的启发式剪枝算法：

1. **白名单模式**：仅保留命中当前工作区（Workspace Root）路径的栈帧；
2. **黑名单过滤**：无条件丢弃所有包含以下路径模式的帧：
   - Node.js：`node_modules/`、`node:internal/`、`deps/`；
   - Python：`site-packages/`、`lib/python3.*/`、`pytest/`、`pluggy/`；
   - Go：`testing/testing.go`、`runtime/`；
3. **关键犯罪现场提取（Smoking Gun Frame）**：在过滤后的栈帧中，定位离抛出异常最近的**首个用户物理源文件及行号**，并自动提取该行前后 3 行的真实代码片段。

原本 50 行的巨幅堆栈，被蒸馏为极度紧凑的 3 行关键上下文：

```text
# 不变量：进入模型的失败上下文只保留用例名、断言差值与首个用户源码帧
FAIL: src/auth/service.test.ts > should return 200 on valid token
Assertion: Expected 200, Received 500
At: src/auth/service.ts:42 -> const role = user.getRole();
```

---

## §3 定向重放与全局防倒退（Targeted Replay vs. Regression Guard）

在人类软件工程中，优秀工程师修复 Bug 时不会每次都跑全量测试，而是遵循**“单点定向击破 $\to$ 全局回归守门”**的双轨调度哲学：

```mermaid
%% 不变量：定向重放只缩小执行范围，不降低判定标准
sequenceDiagram
    participant LLM as Coding Agent
    participant Runner as 测试自愈调度器 (Test Orchestrator)
    participant Suite as 测试套件运行器

    Runner->>Suite: 1. 初始运行基线测试 (全量或受影响模块)
    Suite-->>Runner: 发现用例 "test_jwt_expiration" 失败 (其余 99 个通过)
    Runner->>LLM: 投喂精简后的错误堆栈 (仅针对 test_jwt_expiration)

    loop 快速自愈小循环 (单用例执行与启动开销)
        LLM->>Runner: 尝试修改 patch 提交
        Runner->>Suite: 2. 定向重放 (仅执行: pytest -k test_jwt_expiration)
        Suite-->>Runner: 反馈单点测试结果
    end

    Note over Runner: 定向测试通过! 启动全局防倒退门禁
    Runner->>Suite: 3. 全局回归校验 (运行全量测试套件)
    alt 全量用例 100% 通过
        Runner-->>LLM: 自愈成功! 生成代码提交
    else 产生回归破坏 (新引入了其他用例失败)
        Runner-->>LLM: 警告: 修复引发了回归破坏! 触发带回滚的重新决策
    end
```

> **图 3**：定向重放负责高频试错，全量回归门禁只在单点通过后执行一次。

### 1. 目标用例定向重放

当定位到具体失败用例后，自愈调度器动态构造最小粒度的单用例运行命令：

- **Vitest**：`npx vitest run src/auth/service.test.ts -t "should return 200 on valid token"`；
- **Pytest**：`pytest tests/test_auth.py -k "test_jwt_expiration"`；
- **Go**：`go test ./pkg/auth -run "^TestJWTExpiration$"`。

单用例重放跳过其余数百个用例的执行时间，把单轮反馈从全量套件的分钟级等待降到单用例自身的执行与启动开销。具体耗时取决于运行时冷启动、用例依赖与隔离方式，不能把某一项目的本地结果外推为普遍基准。

### 2. 全局防倒退门禁

局部通过不代表全局安全。大模型经常在修复用例 A 时，粗暴修改了通用工具函数的返回值签名，导致此前原本通过的用例 B、C、D 大面积崩塌。

因此，**在宣布任务完成前，必须有且仅有一次全量回归门禁**。若全量测试失败，调度器必须清晰指明：

> “你对 `test_A` 的修复意外导致了原本正常的 `test_B` 失败。请重新权衡方案，保证两者同时通过。”

---

## §4 震荡死循环检测与有向状态机熔断（Oscillation Breaker）

在多轮测试自愈过程中，最棘手的边缘故障是**语义震荡（Semantic Ping-Pong / Oscillation）**：

- 第 1 轮：模型为了让测试 1 通过，将配置参数改为 `strict: true`，导致测试 2 失败；
- 第 2 轮：模型为了让测试 2 通过，将配置参数改回 `strict: false`，导致测试 1 再次失败；
- 第 3 轮：模型再次改为 `strict: true`……

如果缺乏全局状态机监控，Agent 会在此类“左右摇摆”中无限消耗 Token，直到预算耗尽。

```mermaid
%% 不变量：同一代码状态与失败集合在窗口内重复出现即视为震荡
flowchart LR
    PatchAttempt["Agent 提交新补丁"] --> HashState["计算代码与失败用例的联合指纹<br/>Fingerprint(FileDiff, FailedTestSet)"]
    HashState --> HistoryLookup{"指纹是否在最近 3 轮历史中出现过？"}
    HistoryLookup -- "未出现 (状态持续演进)" --> RecordHistory["计入历史滑动窗口<br/>继续执行定向重放"]
    HistoryLookup -- "出现重复 (检测到震荡环路!)" --> BreakCircuit["触发震荡熔断 (Circuit Breaker)<br/>强行回滚到初始干净状态"]
    BreakCircuit --> PromptIntervene["向大模型注入顶层反思提示<br/>检测到方案在 A 与 B 之间震荡，禁止原样重试，请设计同时兼容两者的全新抽象"]
```

> **图 4**：联合状态指纹命中历史窗口时触发熔断并回滚，阻断 A/B 震荡。

### 1. 联合状态指纹

调度器在每一轮测试后计算状态哈希值：

$$\text{StateHash} = \text{SHA256}(\text{GitTreeHash} \parallel \text{Sorted}(\text{FailedTestNames}))$$

如果在滑动窗口（最近 3~5 轮）内命中相同的 `StateHash`，说明 Agent 的思维陷入了局部极小值死循环。

### 2. 渐进式干预策略

一旦触发震荡熔断：

1. **立即原子回滚代码**：恢复到进入死循环前的初始健康状态；
2. **升级提示词上下文**：向大模型明确展示其前两轮互相矛盾的修改记录，指出其行为冲突，迫使其放弃“打补丁修补丁”的短视逻辑，转向重构公共底层逻辑。

---

## §5 完整工业级 TypeScript 测试自愈调度器实现

以下给出了可在生产级 Agent 中直接使用的 `TestDrivenSelfHealingOrchestrator`，完整封装了测试输出蒸馏、用户堆栈修剪、定向单测重放与震荡熔断机制：

```typescript
import { execFile } from "child_process";
import { promisify } from "util";
import * as crypto from "crypto";

// 不变量：测试子进程只接收参数数组，用户输入不得拼进 Shell 字符串
// 使用 execFile 替代 exec，避免通过 Shell 解析参数引发命令注入风险
const execFileAsync = promisify(execFile);

export interface DistilledTestFailure {
  testFile: string;
  testName: string;
  assertionError: string;
  closestUserFrame?: {
    file: string;
    line: number;
    column: number;
  };
}

export interface SelfHealingSession {
  targetTestFile: string;
  targetTestName: string;
  maxAttempts: number;
  attemptsCount: number;
  historyFingerprints: Set<string>;
}

export class TestDrivenSelfHealingOrchestrator {
  private workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  /**
   * 1. 运行全量测试并提取高信噪比失败用例 (以 Vitest JSON 为例)
   */
  public async runFullSuiteAndExtractFailures(): Promise<{
    passed: boolean;
    failures: DistilledTestFailure[];
    rawSummary: string;
  }> {
    try {
      // 不变量：结构化 reporter 是唯一可信的失败来源，控制台文本只作回退
      // 优先采用 --reporter=json 结构化输出，参数以数组形式传递
      const { stdout } = await execFileAsync("npx", ["vitest", "run", "--reporter=json"], {
        cwd: this.workspaceRoot,
        env: { ...process.env, CI: "true" },
      });

      return { passed: true, failures: [], rawSummary: "全量测试通过" };
    } catch (error: any) {
      const rawStdout = error.stdout || "";
      const failures = this.parseAndDistillVitestJson(rawStdout);
      return {
        passed: false,
        failures,
        rawSummary: `单测未通过：检测到 ${failures.length} 个失败用例`,
      };
    }
  }

  /**
   * 2. 定向重放单个失败测试用例 (单用例反馈)
   */
  public async runTargetedTest(
    testFile: string,
    testName: string
  ): Promise<{ passed: boolean; errorOutput?: string }> {
    try {
      // 不变量：定向重放只执行目标用例，不改变测试集合的判定范围
      // 直接向 execFile 传入参数数组，即使 testName 包含引号或特殊字符也不会触发 Shell 注入
      await execFileAsync("npx", ["vitest", "run", testFile, "-t", testName], {
        cwd: this.workspaceRoot,
      });
      return { passed: true };
    } catch (error: any) {
      const rawOutput = (error.stdout || "") + (error.stderr || "");
      const prunedTrace = this.pruneStackTrace(rawOutput);
      return { passed: false, errorOutput: prunedTrace };
    }
  }

  /**
   * 3. 结构化 JSON 解析与高信噪比蒸馏
   */
  private parseAndDistillVitestJson(jsonStr: string): DistilledTestFailure[] {
    const results: DistilledTestFailure[] = [];
    try {
      // 不变量：只有 status === "failed" 的断言可以进入失败集合
      // 提取合法的 JSON 块 (防止前后夹杂其他终端日志)
      const jsonStart = jsonStr.indexOf("{");
      const jsonEnd = jsonStr.lastIndexOf("}");
      if (jsonStart === -1 || jsonEnd === -1) return [];

      const payload = JSON.parse(jsonStr.slice(jsonStart, jsonEnd + 1));
      for (const fileResult of payload.testResults || []) {
        for (const assertion of fileResult.assertionResults || []) {
          if (assertion.status === "failed") {
            const failureMsg = assertion.failureMessages?.[0] || "断言失败";
            const userFrame = this.extractClosestUserFrame(failureMsg);

            results.push({
              testFile: fileResult.name.replace(this.workspaceRoot + "/", ""),
              testName: assertion.title || assertion.fullName,
              assertionError: this.extractAssertionOnly(failureMsg),
              closestUserFrame: userFrame,
            });
          }
        }
      }
    } catch {
      // 若 JSON 解析失败，回退至正则提取
    }
    return results;
  }

  /**
   * 4. 堆栈剪枝：剥离全部第三方框架堆栈，仅保留首个用户源码位置
   */
  public pruneStackTrace(rawTrace: string): string {
    // 不变量：node_modules、node:internal 与 vitest 内部帧不得进入模型上下文
    const lines = rawTrace.split("\n");
    const cleanedLines: string[] = [];

    for (const line of lines) {
      // 丢弃 node_modules、vitest 内部、node 内部库
      if (
        line.includes("node_modules") ||
        line.includes("node:internal") ||
        line.includes("vitest/dist")
      ) {
        continue;
      }
      cleanedLines.push(line);
    }

    return cleanedLines.slice(0, 15).join("\n").trim();
  }

  /**
   * 定位首个用户物理源文件与行号
   */
  private extractClosestUserFrame(stackTrace: string): { file: string; line: number; column: number } | undefined {
    const regex = /(?:at\s+|@)(?:.*?\(?)(\/[^\s:)]+):(\d+):(\d+)\)?/;
    const lines = stackTrace.split("\n");

    for (const line of lines) {
      if (line.includes("node_modules")) continue;
      const match = line.match(regex);
      if (match) {
        return {
          file: match[1].replace(this.workspaceRoot + "/", ""),
          line: parseInt(match[2], 10),
          column: parseInt(match[3], 10),
        };
      }
    }
    return undefined;
  }

  /**
   * 仅提炼断言差异的核心句子 (过滤冗长对象文本)
   */
  private extractAssertionOnly(fullMessage: string): string {
    // 不变量：断言文本只保留前四行并剥离 ANSI 控制码
    const firstFewLines = fullMessage.split("\n").slice(0, 4).join("\n");
    return firstFewLines.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, ""); // 剥除颜色码
  }

  /**
   * 5. 状态哈希与死循环震荡守卫
   */
  public checkOscillationAndRecord(
    session: SelfHealingSession,
    codeDiff: string,
    failingTests: string[]
  ): boolean {
    // 不变量：同一 (codeDiff, 失败集合) 指纹在窗口内重复出现即视为震荡
    // 累加并检查单次会话的最大自愈尝试次数，防止无限重试耗尽预算
    session.attemptsCount += 1;
    if (session.attemptsCount > session.maxAttempts) {
      return true;
    }

    // 复制数组后再排序，避免原地 sort() 污染调用方传入的 failingTests
    const sortedFailures = [...failingTests].sort().join(",");
    const hash = crypto
      .createHash("sha256")
      .update(`${codeDiff}::${sortedFailures}`)
      .digest("hex");

    if (session.historyFingerprints.has(hash)) {
      // 触发震荡死锁
      return true;
    }

    session.historyFingerprints.add(hash);
    return false;
  }
}
```

---

## §6 TDD 自愈安全策略矩阵

| 风险模式 | 破坏现象 | 防御设计 |
| :--- | :--- | :--- |
| **作弊式自愈（Cheat-to-Pass）** | 大模型直接把单测用例的 `expect` 断言改成了当前错误的返回值 | **测试用例只读锁（Test Immutability Gate）**：严禁 Agent 修改待测用例本身，仅允许修改实现代码 |
| **无脑注释大法** | 模型将抛异常的测试函数直接用 `//` 注释掉，制造“100% 通过”假象 | **用例基线总量守卫（Assertion Count Guard）**：通过用例总数必须与基线严格相等，少一个用例直接判负 |
| **异步超时死锁** | 测试中的未决 Promise 或监听器导致单测进程永不退出 | 定向重放施加**严格短超时（Per-test Timeout, 如 5000ms）**，超时即抛出超时中断 |
| **全局状态污染** | 前置用例在数据库或全局变量中留下了脏数据，导致后置用例随机崩溃 | 运行器强制启用进程隔离（`isolate: true` / 单用例独立进程），确保状态环境纯净 |

> **表 1**：四类测试作弊与污染风险必须由调度器侧的只读锁、计数守卫、超时和进程隔离分别拦截。

---

## 总结与重点回溯

从粗暴丢给模型 5,000 行控制台垃圾日志，到基于精准堆栈剪枝与定向重放的高信噪比闭环，Coding Agent 的测试执行体系从依赖运气的修补转向可验证的工业 TDD 闭环。

这条闭环的稳定性来自四道约束：结构化输入限制噪声，定向重放缩短反馈，全局回归阻止倒退，震荡熔断终止循环。模型能力仍然重要，但它不再是唯一的失败来源。

回到开头的问题——测试输出为什么能毁掉 Agent？因为它同时携带失败信号和成功噪声，而模型没有天然的过滤器。把过滤职责交给调度器，才是自愈闭环可落地的前提。

```mermaid
%% 不变量：只有全局回归通过且未触发震荡，补丁才允许交付
flowchart LR
    E1["代码修改就绪"] --> E2["结构化运行器拦截 (JSON/JUnit)"]
    E2 --> E3["过滤全部 PASS 噪音 / 剔除 node_modules 框架调用栈"]
    E3 --> E4["提炼百余 Tokens 级高信噪比犯罪现场上下文"]
    E4 --> E5["聚焦单点: Targeted Selective Replay 定向重放"]
    E5 --> E6{"单用例是否通过？"}
    E6 -- "未通过 (状态未震荡)" --> E7["增量修补 / 下一轮定向重放"]
    E7 --> E5
    E6 -- "通过" --> E8["启动全局防倒退门禁 (Regression Guard)"]
    E8 -- "全量绿灯" --> E9["通过门禁并交付"]
    E8 -- "引发其他用例破坏" --> E10["打回重构, 阻止有毒代码入库"]
```

> **图 5**：从结构化拦截到全局门禁的完整自愈控制流，交付动作被放在回归校验之后。

1. **Token 带宽必须留给思考，不能浪费在噪音日志上**：剔除 99% 的无用输出，让大模型的有限注意力聚焦在核心断言偏差与出错代码行上；
2. **定向重放是高频敏捷试错的加速器**：把分钟级等待缩短为单用例级反馈，减少单轮自愈的收敛时间；
3. **全局门禁与震荡熔断是品质的最后守门人**：阻止修复一处又破坏另一处，并在状态重复时终止循环，确保交付物经过回归校验。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 原始测试输出不得直接回灌 | 未结构化解析前，成功噪音会稀释失败信号 | §1 | 图 1 |
| 失败上下文只保留失败用例与用户源码帧 | 需要可靠的工作区路径边界；动态生成代码需额外映射 | §2 | 图 2 |
| 定向重放只缩小执行范围 | 用例之间无隐式顺序依赖；否则单点通过不代表全量通过 | §3 | 图 3 |
| 单点通过后必须执行一次全量回归 | 全量套件可运行且基线稳定；跳过门禁会放行回归破坏 | §3 | 图 3 |
| 联合状态指纹重复即触发熔断 | 窗口大小与指纹字段需覆盖真实状态；指纹过粗会误熔断 | §4 | 图 4 |
| 测试用例与通过数量必须受调度器约束 | 需要独立于 Agent 的只读锁与基线计数 | §6 | 表 1 |

> **表 2**：六条判据把“模型自愈”约束为可验证的调度器合同，任何一条失效都会让闭环退化为盲目重试。

## 参考资料

- Beck, K. (2002). Test-Driven Development: By Example. Addison-Wesley.
- Vitest Reporters & Filtering: <https://vitest.dev/guide/reporters.html>
- Go Testing & Subprocess Isolation: <https://pkg.go.dev/testing>
- 站内关联：[把错误形状喂给模型：5/5 全过的大模型自愈契约设计](/writing/llm-error-shape-feeds-model)
- 站内关联（通用工具调用自愈）：[智能体工具调用自愈与容错原理解析](/writing/ai-backend-14-agent-tool-use-self-healing-loop)
