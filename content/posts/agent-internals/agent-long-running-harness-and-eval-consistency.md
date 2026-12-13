---
title: "Agent 评测 Harness 隔离与配对一致性原理解析"
description: "单轮问答评测看 pass@1 就够了，但多轮工具调用 Agent 会遭遇复合错误衰减、环境状态污染以及失败样本静默丢弃造成的幸存者偏差。本文结合 Anthropic 评测工程规范与 badlogic/pi-mono 真实源码，拆解 pass@k 与 pass^k 的目标分歧、Trial 物理隔离与双向凭据抹除，以及基于 resolvePair 的配对一致性门禁机制。"
publishedAt: "2026-12-07"
tags: ["Coding Agent", "Agent 评测", "Harness", "沙箱隔离", "统计一致性"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 评测 Harness 隔离与配对一致性原理解析

**TL;DR：** 单轮问答评测看 `pass@1` 就够了，但多轮工具调用 Agent 会遭遇复合错误衰减、跨 Trial 环境污染以及单侧失败静默丢弃带来的幸存者偏差。生产级 Agent 评测的核心不在「多跑几遍取最高分」，而在评测 Harness 对文件与凭据的物理双向隔离，以及对照组与实验组必须双侧 `scored` 才放行的配对一致性门禁（`eligiblePairs` vs `blockedPairs`）。

## 前言

测一个单轮聊天模型，发一次 Prompt、拿一段文本、算一个 `pass@1` 就能结束。但把评测对象换成会写文件、跑测试、读环境变量的 Coding Agent 后，这套单轮假设会从三个方向同时失效。

其一，多轮串行执行放大了随机波动，单轮 90% 的成功率在连续 5 轮任务下会迅速跌破 60%；其二，被测 Agent 运行在宿主进程附近，既可能把上一轮残留文件带进下一轮，也可能直接读取宿主机上的 API 密钥或评测配置；其三，当实验组因超时或异常报错退出时，若统计脚本只保留成功跑完的样本，算出来的平均分反而会虚高。

> **核心命题卡**
> - **核心问题**：长程多轮 Agent 评测如何在防止环境状态污染与宿主机凭据泄漏的同时，消除多轮复合误差与单侧失败静默丢弃造成的统计失真？
> - **核心判断**：可靠的 Agent 评测必须把「能力上限（`pass@k`）」与「生产一致性（`pass^k`）」解耦，并在 Harness 层落实两大硬不变量：每次 Trial 独立目录与内存凭据预加载后的双向抹除，以及对照组与实验组双侧 `scored` 才放行的对称配对门禁。
> - **适用边界**：面向需要工具调用、文件读写与多轮交互的 Coding Agent 与长程任务评测；纯无状态单轮文本问答无需引入文件系统沙箱与双向凭据抹除。
> - **跳读索引**：`pass@k` 与 `pass^k` 分歧 → §1；Trial 隔离与凭据抹除 → §2；配对门禁与诊断旗标 → §3；评测策略对比矩阵 → §4；核心判据反查 → 总结与重点回溯。

---

## §1 `pass@k` 与 `pass^k` 的目标分歧：为什么多轮 Agent 评测不能只看最高分

评测指标决定了工程团队的优化方向。在单轮代码生成时代，业界习惯用 `pass@k` 衡量模型能力；但进入多轮自主执行阶段后，只看 `pass@k` 会严重误导上线决策。

![图 1 · Anthropic 五元评测模型与 pass@k / pass^k 目标分歧](/images/agent-long-running-harness-and-eval-consistency-fig-1.svg)

> **图 1**：多轮 Agent 评测必须同时记录执行轨迹（`Transcript`）与环境终态（`Outcome`），并根据业务容错需求在 `pass@k`（能力上限）与 `pass^k`（生产一致性）之间划清边界。

### 1.1 五元评测模型：为什么不能只判最终回复

在 Anthropic *Demystifying evals for AI agents*（`E-04`）提出的五元模型中，一次完整的 Agent 评测被拆解为 `Task`、`Trial`、`Transcript`、`Outcome` 与 `Grader` 五个正交实体。把 `Transcript` 与 `Outcome` 拆开，是为了堵住 Agent 常见的「口头成功」幻觉。

Agent 可能在最后一条消息里声称「已修复全部单测」，但实际工作区里的代码并未通过编译。因此，`Grader` 不能只看对话结尾的文本自述，必须结合 `Outcome`（磁盘文件、Git 状态、退出码）做确定性核验，再辅以三类评分器分工：

- **Code-Based Grader**：通过单元测试、静态检查与 Exit Code 判定客观终态，零漂移但难覆盖开放式架构质量。
- **Model-Based Grader**：用 LLM 裁判审查 `Transcript` 中的推理链与工具调用合规性，覆盖开放语义但需防评分漂移。
- **Human Grader**：不直接承担日常全量打分，而是定期抽检校准前两类自动化评分器的盲区。

### 1.2 `pass@k` 与 `pass^k` 的数学分叉，以及 Harness 的演化桥接

`pass@k` 计算的是 `k` 次独立采样中至少成功 1 次的概率，公式为 $1 - (1 - p)^k$；而 `pass^k` 计算的是连续 `k` 轮全部成功的联合概率 $p^k$。假设单轮基础成功率为 90%，采样 3 次时 `pass@3` 高达 99.9%，看似已经完美；但在连续 5 轮连贯任务下，`pass^5` 会直接退化为 $0.9^5 \approx 59\%$，到第 10 轮更是只剩约 35%。

因此，`pass@k` 只适合允许人类从多个候选中挑选结果的辅助工具，而全自动无人值守的 Agent 流水线必须盯紧 `pass^k`。

更进一步，Anthropic *Effective harnesses for long-running agents*（`E-05`）指出，跨窗口长程任务依赖「轮班制」状态外置（如 `claude-progress.txt` 与增量 Git Commit），同时强调：**Harness 本质上编码了模型尚不能独立完成的能力假设，随底座模型变强应及时裁剪过时约束**。

这一原则在 `pi-mono`（`E-01`）中有直接的工程落点：每次 Trial 结束时，`harness.ts` 在 `finally` 块把完整轨迹写入 `PI_SESSION_SNAPSHOT_ARTIFACT`（`L420-430`）作为可审计证据；同时通过 `verifySystemPrompt`（`L257-270`）校验 `<rules>` 与 `<docs>` 约束未被静默篡改，确保评测归因真实可信。

---

## §2 Trial 环境隔离与凭据抹除：如何防止被测 Agent 污染状态或反读密钥

明确了指标与五元模型后，下一个物理难题落在执行层：如果被测 Agent 拥有 `bash` 和文件读写工具，它就完全有能力在运行过程中「看见」甚至修改不该碰的宿主机状态。

![图 2 · Pi Evals Trial 物理隔离与双向凭据抹除机制](/images/agent-long-running-harness-and-eval-consistency-fig-2.svg)

> **图 2**：`Pi` 评测 Harness 通过 `mkdtemp` 隔离目录与 `applyIsolatedEnvironment` 重定向环境变量，并在将密钥加载进内存后主动删除磁盘密钥文件与进程环境变量，阻断被测 Agent 的反向探测。

### 2.1 临时目录隔离与环境变量净化

在 `badlogic/pi-mono` 的 `packages/evals/src/harness.ts`（`E-01`）中，每次调用 `runPiCodingAgent` 执行单个 Trial 时，Harness 都会在系统临时目录下新建一个独占沙箱 `mkdtemp(join(tmpdir(), "pi-eval-"))`，并在内部切分出 `workspace/` 与 `home/.pi/agent/`。

随后，`applyIsolatedEnvironment(isolatedHome, agentDir)` 会接管当前进程环境变量。它不仅把 `HOME`、`USERPROFILE` 和 `PI_CODING_AGENT_DIR` 全部重定向到 `isolatedHome`，还会遍历并清空所有以 `PI_EVAL_` 开头的评测框架内部变量，防止被测 Agent 通过 `env` 命令嗅探评测配置或沙箱参数。

### 2.2 内存预加载后的「双向凭据抹除」

仅隔离 `HOME` 路径还不够。Agent 运行时必须调用 LLM API，这就意味着宿主机上必然存在 API Key（要么在 `hostAgentDir/auth.json`，要么在 `process.env[auth.source]`）。如果直接保留这些凭据，具备 Shell 权限的被测 Agent 就能直接读取宿主机的真实密钥。

`harness.ts` 对此采用了「先加载进受控内存，再双向抹除外部痕迹」的精密时序（`E-01`）：

```ts
// packages/evals/src/harness.ts:L282-286,L309-335 (trimmed)
const sandboxIdentity = resolveSandboxIdentity();
// 1. 每次 Trial 独占临时根目录，物理切分工作区与隔离 HOME
const root = await mkdtemp(join(tmpdir(), "pi-eval-"));
const workspace = join(root, "workspace");
const isolatedHome = join(root, "home");
const agentDir = join(isolatedHome, ".pi", "agent");

let hiddenCredentialEnvironment: { name: string; value: string } | undefined;
const restoreEnvironment = applyIsolatedEnvironment(isolatedHome, agentDir);
try {
  const authPath = join(hostAgentDir, "auth.json");
  const credentials = new InMemoryCredentialStore();
  // 2. 先从宿主机读入内存态凭据容器，并构建受控 ModelRuntime
  const storedCredential = readStoredCredential(selection.provider, authPath);
  if (storedCredential) await credentials.modify(selection.provider, async () => storedCredential);
  const modelRuntime = await ModelRuntime.create({ credentials });
  await Promise.all([mkdir(workspace), mkdir(agentDir, { recursive: true })]);
  await seedWorkspace(workspace, options.workspaceFiles);
  const model = modelRuntime.getModel(selection.provider, selection.id);
  if (!model) throw new Error(`Eval model not found: ${selection.provider}/${selection.id}`);
  const auth = await modelRuntime.getAuth(model);
  if (!auth) {
    throw new Error(`Eval model has no configured authentication: ${selection.provider}/${selection.id}`);
  }
  if (!storedCredential && auth.auth.apiKey) {
    await modelRuntime.setRuntimeApiKey(selection.provider, auth.auth.apiKey);
  }
  // 3. 启用沙箱身份后，双向抹除磁盘 auth.json 与进程环境变量中的原始密钥
  if (sandboxIdentity) {
    await rm(authPath, { force: true });
    const credentialEnvironmentValue = auth.source ? process.env[auth.source] : undefined;
    if (auth.source && /^[A-Z][A-Z0-9_]*$/.test(auth.source) && credentialEnvironmentValue) {
      hiddenCredentialEnvironment = { name: auth.source, value: credentialEnvironmentValue };
      delete process.env[auth.source];
    }
  }
```

这套设计的精妙之处在于职责分离：被测 Agent 只能通过注入的 `modelRuntime` 发起受控推理，既不知道密钥明文，也无法在工作区外找到 `auth.json`。其中 `sandboxIdentity` 来自环境变量 `PI_EVAL_SANDBOX_UID` 与 `PI_EVAL_SANDBOX_GID`（`L104-120`），仅当沙箱身份开启时才触发 `rm(authPath)` 与环境变量删除。

等到 Trial 结束进入 `finally` 块（`L419-446`）时，Harness 会先导出 `PI_SESSION_SNAPSHOT_ARTIFACT` 轨迹快照，再递归删除 `root` 临时目录，并利用 `restoreEnvironment()` 与 `hiddenCredentialEnvironment` 恢复宿主机环境变量——但注意被 `rm(authPath)` 销毁的磁盘文件不会自动还原。

**权衡与边界（The Road Not Taken）**：为什么 `pi-mono` 选择同进程 `InMemoryCredentialStore` + 破坏性 `rm(authPath)`，而不是在宿主机另起一个独立 HTTP Proxy 进程转发 LLM 请求？

独立代理进程虽然能彻底隔离内存空间，但需要额外的跨进程 IPC、端口管理与流式转发开销；同进程内存容器足够轻量，却必须正视三个硬约束：

- **全局 `process.env` 互斥**：`applyIsolatedEnvironment` 与 `delete process.env[auth.source]` 直接修改当前 Node 进程的全局 `process.env`，这意味着同一个 Node 进程内无法安全并发执行多个 Trial，只能串行调度。
- **非 OS 级进程隔离与强杀风险**：同进程下，若缺乏容器或 `PI_EVAL_SANDBOX_UID/GID` 降权（`enterToolSandbox`），被测代码仍可能读取进程内存或宿主机路径；一旦进程遭遇 OOM 或 `SIGKILL` 强杀，`finally` 会被跳过，导致环境变量无法恢复。
- **`PI_EVAL_SANDBOX_UID/GID` 信任边界**：该机制假设运行在 `docker.ts` 等一次性容器内（`auth.json` 仅为临时副本）。若在开发机宿主机直接设置这两个变量，Harness 会永久删除宿主机自身的 `auth.json`。

---

## §3 配对门禁与幸存者偏差防御：为什么单侧失败必须拦截整组样本

把单次 Trial 关进沙箱后，新的陷阱会出现在汇总报告阶段。工程团队做 Prompt 或 Harness 改动时，常采用「对照组（Control）vs 实验组（Treatment）」的 A/B 评测，但很多评测脚本在聚合分数时存在致命漏洞。

![图 3 · Pi Evals 配对一致性门禁与幸存者偏差拦截](/images/agent-long-running-harness-and-eval-consistency-fig-3.svg)

> **图 3**：`resolvePair` 强制要求同一用例的对照组与实验组均达到 `outcome === "scored"` 才计入 `eligiblePairs`；任何一侧缺失、重复或报错都会把整对样本打入 `blockedPairs`，消除幸存者偏差。

### 3.1 把异常状态显式建模，而不是静默跳过

如果实验组因为上下文超限或网络超时中途报错退出，而统计脚本简单地 `filter(r => r.score !== undefined)` 后求平均，结果就会变成：实验组只统计了顺利跑完的简单用例，对照组却包含了全部困难用例。这种「失败样本静默丢弃」会制造虚假的正向提升（Lift）。

在 `packages/evals/src/report.ts`（`E-02`）中，`EvalObservation` 从类型层封死了这条退路。每次运行按五元组唯一标识，其中 `variant` 区分对照组与实验组（`DocumentationVariant`），终态严格划分为 `scored` 与四类非评分态（`unscored | skipped | pending | errored`）。

汇总结构 `EvalSetComparison` 则用 `PairedMetricSummary` 统计 Token、工具调用、耗时与成本的配对均值差，并显式隔离 `eligiblePairs` 与 `blockedPairs`：

```ts
// packages/evals/src/report.ts:L11-58 (trimmed)
export type EvalRunIdentity = {
  evalSet: string;
  caseId: string;
  variant: DocumentationVariant;
  model: string;
  runNumber: number;
};

// 1. 强制区分已评分 (scored) 与四类未完成/异常态，禁止把报错样本直接丢弃
export type EvalObservation = EvalRunIdentity &
  EvalMetrics &
  ({ outcome: "scored"; score: number } | { outcome: "unscored" | "skipped" | "pending" | "errored" });

export type EvalSetComparison = {
  evalSet: string;
  totalPairs: number;
  eligiblePairs: number;
  blockedPairs: number;
  controlPassRate: number | null;
  treatmentPassRate: number | null;
  lift: number | null;
  // 2. 五类自动化诊断旗标，防止被饱和基准或震荡用例误导
  flags: Array<"no-lift" | "negative-delta" | "control-saturated" | "treatment-saturated" | "flaky">;
  totalTokens: PairedMetricSummary;
  toolCalls: PairedMetricSummary;
  totalMs: PairedMetricSummary;
  estimatedCostUsd: PairedMetricSummary;
};
```

### 3.2 `resolvePair` 对称门禁与 5 类诊断旗标

有了强类型观测数据后，`resolvePair` 函数（`E-03`）在配对聚合前竖起三道对称门禁：设计预期运行数必须等于 1（`expected === 1`）、实际观测数必须与预期一致（`observed.length === expected`），且对照组与实验组双方都必须满足 `outcome === "scored"`：

```ts
// packages/evals/src/report.ts:L249-281
function resolvePair(group: PairGroup): { pair?: Pair; blocked?: BlockedPair } {
  const reasons: string[] = [];
  for (const variant of VARIANTS) {
    const expected = group.expected.get(variant) ?? 0;
    const observed = group.observations.get(variant) ?? [];
    // 1. 校验实验设计预期与实际观测数量严格对齐
    if (expected !== 1) reasons.push(`${variant}: design expected 1 run, found ${expected}`);
    if (observed.length !== expected) {
      reasons.push(
        `${variant}: expected ${expected} observation${expected === 1 ? "" : "s"}, found ${observed.length}`,
      );
    }
    // 2. 任一侧处于 errored/skipped/pending/unscored，均记录阻断原因
    if (expected === 1 && observed.length === 1 && observed[0].outcome !== "scored") {
      reasons.push(`${variant}: ${observed[0].outcome}`);
    }
  }
  // 3. 只要存在任一侧缺陷，整对打入 blockedPairs，绝不参与均值与 Lift 计算
  if (reasons.length > 0) {
    return {
      blocked: {
        evalSet: group.evalSet,
        caseId: group.caseId,
        model: group.model,
        runNumber: group.runNumber,
        reasons,
      },
    };
  }
  return {
    pair: {
      control: group.observations.get(CONTROL)![0] as EvalObservation & { outcome: "scored" },
      treatment: group.observations.get(TREATMENT)![0] as EvalObservation & { outcome: "scored" },
    },
  };
}
```

通过门禁的 `eligiblePairs` 不仅用来计算通过率提升（`lift`），还同步计算 `totalTokens`、`toolCalls`、`totalMs` 与 `estimatedCostUsd` 的配对均值差，避免「准确率涨了 2%，但工具调用翻倍、延迟暴涨」的隐性退化。

此外，`comparisonFlags`（`L336-357`）会针对 `eligiblePairs` 自动打上 5 类诊断旗标：`no-lift`（无提升）与 `negative-delta`（负向退化）直接预警无效或有害改动；`control-saturated` 与 `treatment-saturated` 在通过率达 1.0 时提示评测集失去区分度；`flaky` 则在同一 `(caseId, variant)` 跨 `runNumber` 既有通过又有失败时触发。

**统计权衡（The Road Not Taken）**：面对单侧 `errored`，工程上另一条路是把异常或超时直接计为 `score = 0`，而非像 `resolvePair` 这样整对剔除（Listwise Deletion）。

将 `errored` 计为 0 分虽能惩罚稳定性退化，却会把短暂的网络抖动与模型真实能力混为一谈；`resolvePair` 选择整对拦截，保住了能力对比的纯净度，但也引入了二阶失效边界：

如果实验组的改动本身诱发了死循环、上下文溢出或 OOM 崩溃，这些失败样本都会变成 `errored` 并被归入 `blockedPairs`。此时，留在 `eligiblePairs` 里参与计算的只剩未崩溃的简单用例，`lift` 依然可能虚高——「样本级幸存者偏差」会转化为「Pair 级幸存者偏差」。因此，生产评测中必须把 `blockedPairs` 占比（Completion Rate）与 `lift` 联合作为门禁指标。

---

## §4 评测策略对比矩阵与工程边界

把单轮评测、朴素多轮采样与具备隔离及配对门禁的工程化 Harness 放在同一坐标系下对比，各方案的适用边界与失效根因十分清晰：

| 对比维度 | 朴素单轮评测 (`pass@1`) | 多次采样取优 (`pass@k`) | 隔离沙箱 + 配对门禁 (`Pi` / Anthropic 规范) |
| --- | --- | --- | --- |
| **核心衡量目标** | 单步指令遵循正确率 | 模型能力上限（至少成功 1 次） | 生产一致性（`pass^k`）与改动净收益（`lift`） |
| **环境与凭据边界** | 共享宿主机目录与环境变量 | 共享工作区易产生跨轮残留 | 独占 `mkdtemp` + `InMemoryCredentialStore` + `sandboxIdentity` 双向抹除 (`E-01`) |
| **评分依据** | 仅校验最终文本输出 | 文本或单次运行结果 | `Transcript` + `Outcome` 环境终态 + 三类 Grader (`E-04`) |
| **失败样本处理** | 报错即抛异常或跳过 | 只取成功样本计算上限 | 非 `scored` 态触发 `resolvePair` 阻断，整对进入 `blockedPairs` (`E-02`, `E-03`) |
| **典型失效场景** | 无法暴露 5~10 轮复合错误衰减 | 掩盖震荡与低稳定性（10 跑 1 成） | 评测集饱和（`saturated`）或 Harness 约束未随模型变强裁剪 (`E-05`) |

> **表 1**：三类 Agent 评测范式在目标度量、隔离强度、评分依据与失败样本治理上的工程边界对比。

需要特别留意这套架构的适用边界：当待测任务本身依赖不可复制的外部生产状态（例如实时第三方 SaaS 写入），本地 `mkdtemp` 文件隔离无法替代网络侧的 Mock 或沙箱租户；同时，若 `blockedPairs` 比例长期过高，说明基准测试本身存在环境超时或基础设施抖动，此时必须先修基础设施，而不能通过放宽 `resolvePair` 门禁来强行出分。

---

## 总结与重点回溯

多轮 Coding Agent 的评测难点，从来不在「再多跑几遍求个平均」，而在于用工程手段把随机性、环境泄漏和统计偏差关进笼子里。只有当每次 Trial 都在物理隔离与凭据抹除的沙箱中运行，且对照与实验样本必须双侧 `scored` 才能进入统计口径时，评测报告上的每一个 `lift` 和 `pass^k` 数字才具备可复现的决策价值。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| **`pass@k` 与 `pass^k` 目标分离** | 辅助交互看能力上限，全自动长程流水线必须盯紧 `p^k` 复合衰减 | §1 | 图 1 / `E-04` |
| **Harness 随模型变强做减法** | 仅编码模型尚不能稳定完成的能力边界；模型升级后须定期裁剪过时约束 | §1.2 | 图 1 / `E-05` |
| **Trial 隔离与双向凭据抹除** | 加载 `InMemoryCredentialStore` 后主动 `rm(authPath)` 并删进程环境变量 | §2 | 图 2 / `E-01` |
| **`resolvePair` 对称门禁防幸存者偏差** | 对照/实验双侧均须 `outcome === "scored"` 才入 `eligiblePairs`，否则整对入 `blockedPairs` | §3 | 图 3 / `E-02`, `E-03` |
| **饱和度与震荡旗标校准** | 通过 `control-saturated` 与 `flaky` 识别失效基准集，而非盲信单一均值 | §3.2 | 图 3 / `E-02` |

## 参考文献

- **E-01**：`badlogic/pi-mono` @ `1402973`，`packages/evals/src/harness.ts:L82-120, L257-335, L419-446`（另参考 `docker.ts`，含环境隔离、`verifySystemPrompt`、`sandboxIdentity` 抹除与 `finally` 快照）。
- **E-02**：`badlogic/pi-mono` @ `1402973`，`packages/evals/src/report.ts:L11-58, L336-357`（`EvalObservation` 终态建模、`EvalSetComparison` 与 `comparisonFlags` 五类诊断旗标）。
- **E-03**：`badlogic/pi-mono` @ `1402973`，`packages/evals/src/report.ts:L249-281`（`resolvePair` 双侧对称门禁与 `blockedPairs` 拦截）。
- **E-04**：Anthropic Engineering (2026-01), *Demystifying evals for AI agents*（五元评测模型、三类评分器与 `pass@k` vs `pass^k`）。
- **E-05**：Anthropic Engineering (2025-11), *Effective harnesses for long-running agents*（跨窗口交接轮班制与 Harness 随模型演化裁剪原则）。
