---
title: "Agent 会话预算的三种刹车实测"
description: "基于 300 个种子会话的对照实验。花满才停的策略 100% 超支且平均超 7k token；用全局 P99 先验预留可把超支率压至 0.7%。解析非对称步长成本模型与双轨预算控制器。"
publishedAt: "2026-08-23"
updatedAt: "2026-12-08"
tags: ["LLM", "工程实践", "成本", "TypeScript", "架构设计"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** 在自主 Agent 会话设计中，直到花满预算额度才停止不是安全刹车，而是油门踩过红线后才看仪表盘。基于 300 个独立种子会话的对照实验，朴素超限即停策略的超支率达到 100%，平均超额 7,027 个 Token，最大超额 33,596 个 Token。

改用会话内历史最大步长预留后，超支率降至 8%；引入全局步长 P99 先验预留可把超支率压到 0.7%，残余超额精确等于先验预留与真实长尾尾部的差值。本文给出生产级 TypeScript 双轨预算控制器，并剖析确定性与有效吞吐之间的权衡。

## 前言

会话预算失控的根因不在模型定价，而在控制点的位置：预算检查发生在一步执行之后，账单已经产生。任何“花满才停”的阈值都只能描述过去，无法约束下一步的随机成本。

下文先用随机过程说明超支为何渐近必然，再对照四种刹车策略的 300 会话实验，最后给出可在生产代码中落地的双轨控制器与故障防御矩阵。

> **核心命题卡**
> - **核心问题**：在单步成本不可预知的长尾分布下，会话预算控制器如何把不可控的财务超支收敛为可解释的工程常数？
> - **核心判断**：预算守卫必须在每一步执行前用全局步长 P99 预留空间；仅凭会话内历史最大值会低估末段突发，唯一代价是有效步数下降。
> - **适用边界**：单步成本呈长尾、工具输出随机性高的自主 Agent 会话；步长方差小或硬上限由供应商侧强制的场景不必引入预留。
> - **跳读索引**：超支的数学机理 → §1；四策略对照 → §2；TypeScript 控制器 → §3；故障矩阵 → §4；判据总表 → 总结。

---

![Agent 会话 Token 预算三级刹车机制：硬截断 (100%超支) vs 预估扣减 vs 双轨滑动窗口熔断](../../../public/images/agent-session-token-budget-three-brakes.svg)

> **图 1**：硬截断只能事后止损，预估扣减依赖会话内经验，双轨滑动窗口用全局 P99 预留把超支压成可解释的残差。

## §1 为什么到限才停必然在数学上超支

会话预算失控的根本成因在于：**单步消耗的真实成本在模型执行前是不可预知的**。

```text
# 不变量：单步成本 C_step 只能在执行后由 usage 回填，执行前至多估计 Prompt 部分
单步 Token 成本的不确定性结构：
单步总成本 C_step = Prompt 上下文 (已知) + LLM 生成 Token (不可知) + 工具输出 Payload (强随机)
                                          │                      │
                                          ▼                      ▼
                                    受思考深度影响           搜索返回 200 字 vs
                                    (0 ~ 4096 tokens)        爬取返回 20 页 HTML
```

设会话总预算为 $B$，第 $k$ 步执行完毕后的累计消耗为 $S_k = \sum_{i=1}^k C_i$。在朴素策略中，停止条件定义为：
$$S_k \ge B \implies \text{Stop}$$

由于每一步操作必须完整执行完毕后方能获知 $C_k$，在执行最后一步（第 $m$ 步）之前，必然存在 $S_{m-1} < B$。只要单步成本的随机变量 $C_m > B - S_{m-1}$，本次会话的最终总账单 $S_m = S_{m-1} + C_m$ 就必然严格大于 $B$。

在长尾分布中，单步尖峰（例如一次全网页抓取返回 30k tokens）并非可忽略的小概率事件；只要步数足够多，**超支概率在数学上渐近收敛至 100%**。

## §2 四种刹车策略的 300 会话对照实验

为了量化不同控制策略的有效性，我们在 `experiments/ts-agent-budget/budget.mjs` 中构建了一个严格锁死随机种子的合成实验环境。

### 实验分布与长尾尖峰注入

- **会话样本量**：300 个独立随机种子会话。
- **全局 Token 预算**：$B = 100,000$ tokens。
- **基础步长分布**：$C_{\text{base}} = 6,000$ tokens（Prompt + 简短回复）。
- **长尾尖峰注入**：以 $P = 15\%$ 的概率突发工具输出尖峰（$0 \sim 30,000$ tokens 均匀分布）。

```text
# 不变量：所有策略都在一步执行前决策，无法约束正在执行的这一步
四种刹车策略决策流对比：
1. Naive (朴素刹车)       : spent >= BUDGET ──> 终止 (已经发生超支)
2. Reserve (会话历史最大) : spent + max_seen_in_session > BUDGET ──> 终止
3. Preflight (前置 0.8 估): spent + 0.8 * max_seen_in_session > BUDGET ──> 终止
4. Reserve-Fixed (全局P99): spent + GLOBAL_P99_RESERVE > BUDGET ──> 终止 (平稳收尾)
```

### 四策略实测数据对账

在标准运行日志（`evidence/agent-session-budget/2026-08-23-local/run.log`）中，四种策略的表现呈现出清晰的梯级演进：

| 刹车策略 | 超支会话比例 | 平均超额消耗 | 最大超额消耗 | 平均有效步数 | 核心特征剖析 |
| --- | --- | --- | --- | --- | --- |
| **naive** (花满才停) | **100.0%** | 7,027 tok | 33,596 tok | 10.8 步 | 吞吐最高，但财务预算全面穿透 |
| **reserve** (会话历史最大) | 8.0% | 7,852 tok | 22,804 tok | 8.8 步 | 无法抵御早期未见、末期突发的大尖峰 |
| **preflight** (0.8 倍预估) | 13.0% | 7,515 tok | 23,426 tok | 9.2 步 | 介于 naive 与 reserve 之间，容忍度偏弱 |
| **reserve-fixed** (全局P99) | **0.7%** | 2,899 tok | **3,639 tok** | 7.7 步 | 超支基本清零，残余偏差完全可解释 |

> **表 1**：naive 吞吐最高却全面穿透预算，reserve-fixed 用固定全局 P99 把超支压到 0.7%，代价是平均有效步数从 10.8 降到 7.7。

### 会话内历史为何不足以抵御长尾

1. **会话内历史具有局限性**：`reserve` 策略根据“本会话此前见过的最大单步成本”预留空间。但由于长尾尖峰是独立同分布采样，早期未遇到尖峰的会话会盲目乐观，将大尖峰留在了最后一步，导致 8% 的穿透。
2. **残余超支的精确可解释性**：在 `reserve-fixed` 策略中，理论真实步长分布的 P99 约为 34k tokens（基础 6k + 尖峰分布尾部），而策略预留了固定的 30k tokens。实测捕获的最大超额恰好为 **3,639 tokens**。这证明残余超支并非不可预测的噪声，它严格等于系统先验预留量与分布真实尾部的差额。

---

![会话历史压缩算法：结构化状态抽取、Tool 输出修剪与 KV Cache 保活](../../../public/images/session-history-compaction-summary-checkpoint.svg)

> **图 2**：收尾阶段把已完成步骤折叠为结构化摘要，让剩余预算用于生成可复用上下文，而不是在预算耗尽时直接断连。

## §3 生产级双轨预算控制器的 TypeScript 实现

在工程实践中，触发刹车不能简单粗暴地抛出异常崩溃，而必须进入结构化收尾状态机。以下是生产环境可复用的双轨控制器：

```typescript
export interface BudgetConfig {
  sessionLimit: number;      // 会话硬上限，例如 100_000
  globalStepP99: number;     // 全局单步 P99 预留量，例如 30_000
  stepWarningThreshold: number; // 单步告警阈值，例如 15_000
}

// 不变量：预算判定只读 spentTokens，唯一写入口是 commitUsage
export class AgentBudgetController {
  private spentTokens: number = 0;
  private stepCount: number = 0;

  constructor(private readonly config: BudgetConfig) {}

  /**
   * 在执行下一步 LLM 调用或工具调用前执行仲裁
   */
  public evaluateNextStep(estimatedPromptTokens: number): BudgetAction {
    // 不变量：预留量固定取全局 P99，不随本会话已见步长下调
    const projectedSpent = this.spentTokens + this.config.globalStepP99;

    // 1. 一级安全线：剩余空间不足以覆盖一次 P99 极端步长，强制进入收尾
    if (projectedSpent > this.config.sessionLimit) {
      return {
        type: "GRACEFUL_STOP",
        summaryRequired: true
      };
    }

    // 2. 二级预警线：Prompt 本身已膨胀，指示降级到轻量模型或裁剪工具
    if (estimatedPromptTokens > this.config.stepWarningThreshold) {
      return {
        type: "DEGRADE_CHEAP_MODEL",
        reason: "Prompt size exceeds safe single-step envelope"
      };
    }

    return { type: "PROCEED" };
  }

  /**
   * 单步执行完毕后，根据真实账单回填记录
   */
  public commitUsage(actualUsedTokens: number): void {
    // 不变量：每步恰好调用一次，spentTokens 单调递增、永不回退
    this.spentTokens += actualUsedTokens;
    this.stepCount += 1;
  }

  public getStatus() {
    return {
      spent: this.spentTokens,
      steps: this.stepCount,
      remainingSafeBuffer: Math.max(0, this.config.sessionLimit - (this.spentTokens + this.config.globalStepP99)),
    };
  }
}
```

## §4 经典故障与防御矩阵

双轨控制器只解决“何时停”，生产环境还需要在工具层与计费层堵住四类常见穿透路径：

| 故障模式 | 传统做法 | 双轨控制体系做法 | 故障消除效果 |
| --- | --- | --- | --- |
| 搜索工具返回巨型网页 | 盲目传入 LLM 上下文导致单步暴增 40k | 在工具层设置 `maxBytes` 截断，并在进入模型前审计 | 杜绝单次工具调用击穿会话配额 |
| 预算用尽直接抛出 Error | 会话瞬间断开，用户未获得任何结论 | 触发 `GRACEFUL_STOP`，用剩余配额生成阶段性摘要 | 保护用户体验，提供可复用上下文 |
| 死循环工具调用 | 多次重试直到扣满 100k 硬上限 | 结合步数阈值与单步成本变化率熔断 | 尽早终止无效推理过程 |
| 离散模型混用计费混乱 | 仅按字符数估算 Token | 集成官方 Tokenizer 或提取响应头 `usage` 异步对账 | 消除由于估算失真产生的账单偏差 |

> **表 2**：四类穿透分别发生在工具输入、收尾流程、循环控制与计费对账，任何一层缺位都会让预算守卫退化为事后统计。

## 总结与重点回溯

预算的本质是用吞吐换确定性。在 Agent 系统架构中，预算管理从来不是非黑即白的线性比较：

1. **预算是一组带余量的停止守卫**：余量的大小直接映射出架构团队对系统长尾极端毛刺的敬畏程度。
2. **预留空间源自运维先验，而非当前会话的片面经验**：应当定期统计线上日志中所有工具调用与回复长度的分布，取其 99 分位数作为代码常量。
3. **零超支需要付出吞吐代价**：将超支率从 100% 降至 0.7%，代价是平均完成步数从 10.8 步压缩至 7.7 步。架构设计的核心目标是寻找适合自身业务的平衡点。

在工程代码中只需植入一行底线逻辑：`if (spent + STEP_P99 > BUDGET) break;`。这一行代码将把原本不可控的财务风险收敛为确定的工程常数。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据编号 |
| --- | --- | --- | --- |
| 事后检查无法约束当前步 | 单步成本在执行后才由 usage 回填 | §1 | 图 1、成本模型 |
| 会话内最大步长会低估末段尖峰 | 尖峰独立同分布，早期样本不代表尾部 | §2 | 表 1 |
| 全局 P99 预留把超支压成可解释残差 | 预留量取自线上真实步长分布 | §2 | 表 1、运行日志 |
| 触发预算必须进入结构化收尾 | 收尾摘要能在剩余配额内完成 | §3、§4 | 图 2、控制器代码 |
| 工具层截断与计费对账不可省略 | 工具输出大小与 usage 可被观测 | §4 | 表 2 |

> **表 3**：五条判据从控制点、预留量、收尾与对账四个层面收束全文，任一前提失效，预算守卫都会退化为事后统计。

## 参考资料

- 实验代码与原始数据：`experiments/ts-agent-budget/budget.mjs` 与 `evidence/agent-session-budget/`
- 站内关联：[LLM Token 经济学：长上下文、KV Cache 命中与真实账单分析](/writing/llm-token-economics)
- 站内关联：[取消信号生效了，但工具还是把钱扣了：AbortSignal 副作用防护](/writing/abort-signal-tool-side-effects)
- 站内关联：[TypeScript Agent 状态机与错误恢复](/writing/typescript-agent-state-machine)
