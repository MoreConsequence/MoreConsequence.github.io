---
title: "temperature、top-p 与 seed 的采样几何语义"
description: "temperature 改变 logits 分布、top-p 改变候选集合、seed 只初始化采样器 RNG。用固定 logits 模拟三个参数的几何作用，并把模型版本、工具 schema、system fingerprint 与允许差异纳入可复现合同。"
publishedAt: "2026-08-16"
updatedAt: "2026-12-06"
tags: ["LLM", "采样", "可复现性"]
draft: false
featured: false
---

**TL;DR：** 三个参数各有不同责任：temperature 在采样前缩放 logits，top-p 从累计概率前缀裁剪候选，seed 只初始化采样器 RNG。固定 50 个 logits 的本地模拟中，T=0 走本文实现定义的 argmax，p=0.9 保留 28/50 个 token，同 seed 得到同一随机序列；这些数字只证明数学模型和本地 RNG。

真实 API 即使复用 seed，也可能因为模型/权重、tokenizer、system prompt、工具 schema、硬件和服务端配置变化而不同。**可复现性是一个带版本和容忍度的工程合同，不是 seed 一列。**

## 前言

同一条请求、同一个 seed，换一天重跑却得到不同输出，这类问题无法靠再调一次参数解决。采样参数只决定概率分布与候选集合，模型权重、tokenizer 与服务端配置却在参数之外变化。

要判断差异来自哪里，先要分清三个参数各自作用的层次，再把模型版本、工具 schema、fingerprint 与允许差异写进合同。下文按 logits、候选集、RNG 三层拆开，最后收敛成可执行的复现测试。

> **核心命题卡**
> - **核心问题**：temperature、top-p 与 seed 分别改变了采样链路的哪一层，为什么 seed 相同仍不能保证输出相同？
> - **核心判断**：三个参数作用在三个独立层次——temperature 缩放 logits，top-p 裁剪候选集合，seed 初始化 RNG；可复现性必须由输入快照、模型版本、fingerprint 与差异容忍度共同约束。
> - **适用边界**：结论适用于文本 token 采样与调用真实 API 的复现测试；本地模拟只验证数学模型与 RNG，不覆盖模型权重、tokenizer 与服务端执行。
> - **跳读索引**：temperature 几何 → §1；top-p 核采样 → §2；seed 边界 → §3；复现测试合同 → §4；判据反查 → 文末。

---

![大模型采样几何语义：Temperature 退火拉平、Top-P 累积截断与 Seed 确定性复现](../../../public/images/llm-sampling-temperature-topp-geometry-logits.svg)

> **图 1**：采样链路的三层分工——temperature 缩放 logits、top-p 裁剪候选集、seed 初始化 RNG。

## §1 temperature 是 logits 的除法，不是“创造力度”

模型每步输出一个 logits 向量（词表大小的实数），softmax 把它变成概率分布，然后采样。temperature 插在中间：`logits / T`。

```python
# 不变量：T>0 时除法只改变概率尖锐度，不改变候选顺序；T=0 需显式走 argmax 分支
probs = softmax(logits / temperature)
```

模拟一个 50 token 的词表、最优 token 3.2、次优 2.8（`experiments/llm-sampling-reproducibility/sampling_math.py`，workspace Python、NumPy 2.3.5，本机 2026-08-16）：

| T | P(token0) | P(token1) | P(token2) |
| --- | --- | --- | --- |
| 0.5 | 0.577 | 0.259 | 0.019 |
| 1.0 | 0.225 | 0.151 | 0.041 |
| 2.0 | 0.081 | 0.066 | 0.035 |

> **表 1**：固定 logits 下 temperature 对前三个 token 概率的缩放效果。

T 越小分布越尖锐（最优 token 概率从 22.5% 冲高到 57.7%），T 越大越平坦（三个 token 都快均分）。元信息：**T=0 时 `logits/0` 无定义，没有“极小概率”的通用 API 语义。本文脚本显式把它定义为 argmax 分支，RNG 不触发。**

因此在这份模拟里，“温度 0”和“温度 0.1”是两种路径；真实供应商如何解释边界值、是否接受该参数，必须以目标 API 文档和请求 raw 为准。即使 argmax 没有采样噪声，模型版本或 logits 本身变化仍会改变结果。

![大模型采样参数物理机理：Temperature 平滑 Logits vs Top-P 核采样截断](../../../public/images/temperature-top-p-sampling-probability-curve.svg)

> **图 2**：同一组 logits 下 temperature 平滑分布与 top-p 累积截断的作用位置差异。

## §2 top-p 是核采样，先截掉长尾再重归一化

softmax 之后，概率分布有个长尾：少数 token 占大部分概率质量，其余几千个 token 分享残羹。top-p 的做法：把 token 按概率降序排，取累积概率刚超过 p 的最小前缀，把前缀以外的概率划零、剩余部分重归一化。

实测（同一 logits）：

| p | 保留 token 数 / 50 | token0 占比（重归一化后） |
| --- | --- | --- |
| 0.9 | 28 | 0.248 |
| 0.95 | 36 | 0.236 |
| 1.0 | 50 | 0.225 |

> **表 2**：top-p 提高时保留候选数量与头部 token 占比的变化。

三点工程含义：

1. **top-p 是过滤器不是简单缩放器**——它先改变候选集合，再对保留概率重归一化；为了让实验归因清晰，本模拟一次只改变一个参数，不把 temperature 与 top-p 同时变化的结果归因给任何一个参数。
2. **p=0.9 砍掉 44% 候选只属于这组 50-token logits**，真实词表的候选数量会随分布变化。
3. **重归一化把头部概率抬起来**（0.225→0.248），但它不保证语义质量或事实性。

单参数归因只用于本模拟；真实服务是否建议同时配置或限制某个参数，以目标 provider 文档为准。

## §3 seed 锁住随机序列，锁不住模型执行

seed 是伪随机数生成器的初始状态。同一分布 + 同一 seed → 同一随机序列 → 同一次采样选择：

```text
# 不变量：同 seed 只锁同一 RNG 序列，不锁模型权重与服务端配置
seed=42 ×2 → 序列完全一致 [27, 2, 38, 17, 0, 48, 25, 27]
seed=7     → [13, 40, 27, 1, 1, 39, 0, 31]（不同）
```

但把“同 seed 同输出”当成绝对确定性是危险的。OpenAI 官方文档原文是“mostly deterministic”，并给出两个打破因素：

1. **GPU 浮点的不可结合性**：logits 是并行归约出来的，浮点加法不满足结合律，执行序微差 → logits 尾位抖动 → 两个接近的候选在 argmax 时可能翻转。这是 T>0 和 T=0 都存在的：贪心路径上被翻转的是“谁拿第一”。
2. **system_fingerprint 变化**：官方把它定义为“模型配置的指纹”，内部横滚更新会改变输出分布——即使 seed 相同。**可复现性断了不是 bug，是模型在变。**

两个工程推论：同 seed 同参数的两次调用只能在服务端仍使用等价配置时作为复现线索；跨天、跨发布的测试不能只依赖 seed。还要锁定**输入快照、system prompt、工具 schema、模型版本、tokenizer、采样参数、fingerprint（若供应商提供）和允许的差异容忍度**。

![GPU 浮点非确定性机理：并行规约顺序差异、原子加法与完全可复现性防线](../../../public/images/gpu-floating-point-non-determinism-reduction.svg)

> **图 3**：GPU 并行规约顺序差异如何让同 seed 的浮点结果发生尾位抖动。

## §4 可复现测试要锁定输入与执行环境

| 记录项 | 为什么影响结果 | 最低保存内容 |
| --- | --- | --- |
| 模型与服务版本 | 权重、路由或 tokenizer 变化会改变 logits | model id、revision、区域/服务版本 |
| 输入上下文 | 一个空格、系统提示或工具 schema 都会改变分布 | 完整 messages、工具定义、结构化输出约束 |
| 采样参数 | 改变概率分布或候选集合 | temperature、top-p/top-k、seed、max tokens |
| 执行 fingerprint | 服务端更新可能不随 model id 变化 | system fingerprint、请求时间、响应 headers（若有） |
| 验收规则 | 文本不一定需要字面相同 | exact match、结构化字段、数值误差或语义评测阈值 |

> **表 3**：复现测试必须落盘的记录项及其对输出分布的影响路径。

因此应把测试分成三层：

1. 本脚本的数学回归测试可以要求 exact match；
2. 供应商 API 测试应保存 request/response 与版本元数据，并允许文档声明的差异；
3. 生产质量评测还要测事实性、工具副作用和人工/规则校准，不能把 seed 相等当成质量保证。

## 总结与重点回溯

T、top-p、seed 分处采样链路的三层，任何一层之外的模型系统都可能让同 seed 失效。可复现性因此不是某次调用的属性，而是输入、版本、配置与容忍度共同签下的合同；要复现测试，记录 `temperature + top_p + seed + model + system_fingerprint` 五元组，而不是只记 seed。

给定同一组 logits，采样参数的数学变换与模型无关；但 logits 如何产生、token 如何切分和服务端如何执行都属于模型系统合同，不能由本地向量模拟代替。结构化输出场景可以在目标 API 支持时选择贪心/低温度解码并叠加 schema 约束，但 schema 只保证形状，不能保证字段语义、权限或副作用安全；T=0 也不自动等于跨版本确定。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| temperature 只缩放 logits | T>0 时改变概率尖锐度；T=0 需显式 argmax 分支 | §1 | 图 1、表 1 |
| top-p 先裁剪候选再重归一化 | 裁剪比例随 logits 分布变化，不是固定阈值 | §2 | 图 2、表 2 |
| seed 只锁 RNG 序列 | 浮点归约顺序与 system_fingerprint 变化会破坏复现 | §3 | 图 3、代码块 |
| 复现测试必须记录完整上下文 | 模型版本、输入、工具 schema 与验收规则缺一不可 | §4 | 表 3 |

> **表 4**：采样参数判据、失效边界与正文证据反查。

下一步：给 Agent 的每次调用保存完整复现记录，而不是只落一个“采样五元组”。下次“上次一样的输入怎么输出不一样”的排查，先比较输入、工具 schema、模型版本和 fingerprint，再判断是允许漂移还是合同被破坏。

## 参考资料

1. OpenAI Cookbook：How to make your completions outputs consistent with the new seed parameter（seed、mostly deterministic 与 system fingerprint，2026-08-16 核对）：https://cookbook.openai.com/examples/reproducible_outputs_with_the_seed_parameter
2. Microsoft Learn：Azure OpenAI 参数说明（temperature、top_p 与核采样边界）：https://learn.microsoft.com/en-us/azure/ai-services/openai/reference
3. 纯数学模拟：`experiments/llm-sampling-reproducibility/sampling_math.py`；本机原始输出与环境快照：`evidence/llm-sampling-reproducibility/2026-08-16-local/`。
