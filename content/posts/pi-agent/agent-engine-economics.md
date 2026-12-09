---
title: "少发 Token 才是硬道理，从 Databricks 与 Shopify 实测看 Harness 的经济性"
description: "系列终篇拆解 Agent Harness 的经济学本质：Databricks 百万行基准与 Shopify 生产案例揭示的成本规律、pi-telemetry 如何实现跨供应商中立记账，以及全系列 9 篇从 Loop 到扩展的工程承诺矩阵。"
publishedAt: "2026-08-20"
updatedAt: '2026-12-07'
tags: ["Agent", "Token经济学", "基准评测", "开源"]
draft: false
featured: false
series: "Agent 的方方面面"
---

**TL;DR：** 编码 Agent 的竞争早已不是「谁的模型单价更便宜」，而是「谁的 Harness 更节约 Token」。Databricks 针对百万行真实企业代码库的基准显示：同一模型在不同 Harness 下，单任务成本差可达 2 倍以上；GLM 5.2 搭配 Pi 以约 `$1.25/任务` 打平 Opus 4.8 跑在 Claude Code 上的通过率（约 87.5%），核心是每轮上下文少约 3 倍。

Shopify 的 Liquid PR #2056 则提供了工业级样本：据其公开复盘，极简 Harness 支撑了 93 次持续提交与约 53% 的执行提速。本文作为系列终篇，拆 `pi-telemetry`（935 行）的供应商中立记账，并收束全系列 9 篇的工程承诺矩阵。

## 前言

评估 Agent 成本时，最顺手的做法是拿模型厂商的 `$ / M tokens` 单价乘一下用量。这个算法漏掉了真正的大头：Harness 每轮塞进上下文的无关内容、工具 schema 的重复携带、失败重试带来的整轮放大。

同一模型换一个 Harness，任务成本可以差出数倍，通过率却未必下降。本文先拆 Databricks 与 Shopify 两组外部实证，再看 Pi 如何用 `pi-telemetry` 把成本归因做成统一账本，最后给出全系列的工程判据。

> **核心命题卡**
> - **核心问题**：为什么模型单价无法预测 Agent 的单任务成本？Harness 的哪些装配决策在放大或压缩账单？
> - **核心判断**：成本优势来自「少发 Token」而非「买便宜模型」——上下文纪律压低每轮输入，确定性终止避免无效轮次，供应商中立记账让成本可归因。代价是极简 Harness 把复杂度转移给使用者的规则与运维。
> - **适用边界**：结论来自厂商公开基准与单一生产案例，口径未经独立复现；强依赖长上下文、多模态或高频工具编排的任务，未必能复刻同等倍率。
> - **跳读索引**：单价与任务成本的背离 → §1；Shopify 生产样本 → §2；telemetry 记账 → §3；全系列矩阵 → §4；判据收束 → 文末。

---

## §1 Token 单价不是任务成本的预测因子

![Agent Token 经济学实战：轻量 Harness 架构、Prompt 字节级对齐与成本削减](../../../public/images/pi-agent-economics-token-reduction-harness.svg)

> **图 1**：控制变量不是模型，而是 Harness——上下文规模、工具 schema 与终止策略共同决定单任务账单，模型单价只是乘数之一。

Databricks 在 2026 年 7 月 8 日发布的百万行企业级代码基准，给出了一个反直觉结论：Harness 的上下文装配策略与工具调用开销，对最终任务成本起决定性作用。

| 模型 + Harness 组合 | 单任务平均成本 | 平均每轮 Context 规模 | 任务通过率 (Pass@1) | 成本 / 效能定位 |
| --- | --- | --- | --- | --- |
| **GLM 5.2 + Pi** | **约 $1.25** | **约 14.2k tokens** | **约 87.5%** | 低成本平替旗舰 |
| **Opus 4.8 (high) + Claude Code** | 约 $2.00 | 约 45.6k tokens | 约 87.5% | 基准旗舰对照 |
| **Opus 4.8 (xhigh) + Pi** | 约 $2.10 | **约 15.8k tokens** | **约 90.0%** | 最高通过率 |
| 某全能型开源 Harness + GPT-5 | 约 $3.40 | 约 68.0k tokens | 约 81.0% | 多工具导致上下文膨胀 |

> **表 1**：同一批真实 PR 任务下，上下文规模而非模型单价，主导了单任务成本与通过率的组合。数据为厂商公开基准，口径未经本文独立复现。

为什么 Pi 能做到单轮上下文少约 3 倍？把前几篇的机制并排看，答案分散在三个位置：

1. **系统提示词克制**：08-20 首测模板主体约 322 tokens，工具只保留单行简述；08-23 复测已涨至约 1.2k tokens（见 03 篇对照表）。克制是纪律，需要持续监督而不是一次性认证。
2. **四工具极简主义**：没有臃肿的专用检索和状态查询工具，避免模型每轮调用产生大量冗余 schema 与中间返回值。
3. **Compaction 严格闸门**：`16384 reserve / 20000 keep` 确定性压缩，防止无效历史轮次在上下文中无限滚雪球。

三者共同指向同一条纪律：每一轮进入上下文的 Token 都要能回答「它为什么在这里」。少喂不是目的，少喂且不丢关键状态才是。

## §2 工业级实证，Shopify 的极简 Harness 跑通了什么

除基准测试外，Shopify 在 2026 年 4 月 15 日公开的内部工程实践，是极简 Harness 跑通工业级大工程的样本。核心模板引擎 Liquid 的重构项目（PR #2056）据其复盘包含 93 个 commit，核心执行提速约 53%。

| 工程环节 | 极简 Harness 的做法 | 被消除的失败模式 | 公开复盘口径 |
| --- | --- | --- | --- |
| 单测反馈 | `bash` 执行树直接返回本地结果 | 每轮等待全量 CI | 定性描述，未给统一倍率 |
| 精确修改 | `edit` 行级替换 | 全文件重写导致 AST 紊乱 | 定性描述 |
| 探索回退 | 树状会话切回干净分支 | 死胡同里反复试错 | 定性描述 |

> **表 2**：Shopify 公开复盘里可核验的是 PR 规模与整体提速；具体子项收益多为定性描述，不应被拆成独立的精确百分比引用。

工业级场景的教训不是「功能越少越好」，而是：越复杂的真实工程，越需要一个状态透明、命令可控、成本可预测的 Harness。Agent 的自主性应该体现在探索路径上，而不是体现在不可审计的上下文膨胀上。

## §3 pi-telemetry 把成本归因做成统一账本

为了精确掌控每次任务的经济账，Pi 把遥测抽象为独立包 `pi-telemetry`（935 行 LOC）。核心数据结构是一行一条的 `UsageRecord`：

```ts
// packages/telemetry/src/types.ts（结构示意）
// 不变量：所有供应商的用量都必须折算进同一组字段，成本才可横向比较
export interface UsageRecord {
  turnId: string; // 归因键：把用量绑定到具体 turn
  provider: string; // 供应商：统一各家计费口径
  model: string; // 模型标识：区分单价与能力档位
  inputTokens: number; // 输入 token：上下文成本的直接来源
  outputTokens: number; // 输出 token：生成成本
  cacheReadTokens?: number; // 缓存命中读取：单独记账，避免重复计费
  cacheWriteTokens?: number; // 缓存写入：单独记账
  durationMs: number; // 本轮耗时：分离延迟来源
  costUsd: number; // 折算后的美元成本
}
```

其工程价值有三点。第一，抹平 47 家供应商的用量口径，把 OpenAI、Anthropic、Google 与本地 llama.cpp 的计费字段转换为统一的 `UsageRecord`。

第二，把延迟与成本精确归因：在 06 篇的统一重试层里，网络重试等待、模型生成与工具执行分开记账。

第三，把会话级预算变成刹车：结合 02 篇的 Agent Loop 实时累加花费，达到上限时触发确定性收敛。

![Agent Token 预算硬熔断与无限死循环保护机制](../../../public/images/agent-token-budget-circuit-breaker-guard.svg)

> **图 2**：预算闸门只有在用量被逐轮记账后才成立——`UsageRecord` 提供可累加的计量单位，Agent Loop 才能在越线时执行确定性终止。

## §4 全系列回顾，Harness 的工程承诺矩阵

至此，《Agent 的方方面面》全系列 9 篇覆盖了从底层循环、上下文组装、状态持久化到安全容器与成本优化的全部维度。下表把每篇的核心问题、架构解答与源码依据收敛到一处。

| 篇目 | 核心工程问题 | Pi 的架构解答 | 对应源码 / 规范依据 | 核心收益 |
| --- | --- | --- | --- | --- |
| **01 架构总览** | Harness 与模型的职责分界 | 5 个职责清晰的包 + 6 项刻意不做 | `pi/README.md`，LOC 实测 | 核心包一周可读完 |
| **02 循环控制** | Agent 循环如何确定性收敛 | 外层 Turn + 内层工具，三大终止闸门 | `packages/agent/src/agent-loop.ts`（805 行） | 杜绝死循环与静默截断 |
| **03 上下文装配** | 如何把每轮上下文减少约 3 倍 | 单行工具摘要 + 确定性压缩闸门 | `packages/coding-agent/src/core/system-prompt.ts` | 压低单任务 Token 消耗 |
| **04 会话持久化** | 状态如何跨进程存活与防损 | JSONL 树状结构 + 崩溃原子修复 | `docs/session-format.md`，v1-v4 迁移 | 支持历史分支与故障自愈 |
| **05 工具设计** | 为什么 4 个工具足够写代码 | 万能 `bash` + 50KB 缓冲 + `edit` 替换 | `packages/coding-agent/src/core/tools/`（1603 行） | 降低 Schema 复杂度 |
| **06 供应商层** | 47 家 API 如何抹平差异 | 统一流式 + 可取消的重试定时器 | `packages/ai/src/`（30.9k 行） | 解耦模型厂商锁定 |
| **07 扩展与自修改** | 功能不内置如何满足复杂需求 | 5 组生命周期事件 + 34 行权限门禁 | `examples/extensions/`（69 个顶层示例） | 核心极简，业务能力可后装 |
| **08 安全与沙箱** | 命令执行如何防注入与防逃逸 | `BashOperations` 接口对接 Gondolin/Docker | `docs/containerization.md`，`project_trust` | 把安全留给物理容器 |
| **09 Token 经济** | 怎么花最少的钱跑出最高成功率 | 上下文纪律 + `pi-telemetry` 中立记账 | Databricks 2026 基准 / Shopify 案例 | 厂商基准显示 2x 级成本差 |

> **表 3**：九篇的共同线索不是功能清单，而是把不确定性从模型侧收回到确定性代码、文件与配置。

### 从九篇源码里收敛出的四条构建法则

1. **不要从写 Prompt 开始，从设计 Loop 和 Stop Condition 开始**；
2. **对进上下文的每一个 Token 保持极度挑剔**，把装配权交给确定性的文件系统与代码规则；
3. **会话使用追加式日志（Append-only Log）与树状拓扑**，给探索提供后悔药；
4. **把功能做成生命周期钩子（Extensions），把安全做成操作系统沙箱（Container）**。

## 总结与重点回溯

**核心设计法则：Agent 的经济性不是采购问题，而是装配问题——每少一次无效上下文、少一个无效轮次，账单就少一层放大。**

Databricks 与 Shopify 的样本都指向同一结论：极简 Harness 的优势来自可预测。上下文可预测，成本才可预测；终止条件可预测，重试才不失控；记账口径统一，优化才有反馈回路。

但外部实证有边界：厂商基准的口径未经独立复现，单一生产案例也不能外推成普遍倍率。把「少发 Token」当成持续复测的纪律，而不是一次性结论，才是这套方法真正可迁移的部分。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 任务成本由上下文规模主导 | 厂商公开基准，口径未经独立复现；长上下文任务可能改变倍率 | §1 | 表 1、Databricks 2026-07-08 |
| 极简 Harness 适合工业级重构 | 单一生产案例；强依赖规则与使用者运维 | §2 | 表 2、Shopify 2026-04-15 |
| 成本归因必须先统一用量口径 | 依赖供应商字段可映射；私有协议需自行适配 | §3 | 代码块、`pi-telemetry` |
| 会话预算需要确定性刹车 | 预算上限设错会过早终止或失去约束 | §3 | 图 2、Agent Loop |
| 少发 Token 是纪律而非一次性优化 | 模板会漂移，需持续复测 token 基线 | §1、§4 | 表 1、表 3 |

## 参考资料

- Databricks Engineering: *Benchmarking Coding Agents on Million-Line Codebases*（2026-07-08）
- Shopify Engineering Blog: *Accelerating Liquid Engine with Pi Coding Agent*（2026-04-15）
- `packages/telemetry/`：`pi-telemetry` 跨供应商遥测与成本跟踪
- earendil-works/pi @ `b23741269`（2026-08-23 复测基线；首篇基线 `5cd93f6`，全部 LOC/token 数字存档 `evidence/agent-engine-series/2026-08-23-local/measure.log`）
