---
title: "Agent 安全风险聚合为何必须把 UNKNOWN 拆出全序并单独设门"
description: "基于 OpenHands software-agent-sdk 的 security 模块源码，拆解 SecurityRisk 显式全序、EnsembleSecurityAnalyzer 故障隔离与确认门禁在未知风险上的状态划分。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Security", "OpenHands", "Risk Engineering"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# Agent 安全风险聚合为何必须把 UNKNOWN 拆出全序并单独设门

**TL;DR：** `SecurityRisk` 继承 `(str, Enum)` 后，Python 的字典序会给出 `HIGH < LOW < MEDIUM`，直接 `max()` 会把高危降级。OpenHands 的 `security/risk.py` 用显式 `_RISK_ORDER` 定义安全序并覆盖 `__lt__` / `__gt__`，同时把 `UNKNOWN` 排除在全序之外；`security/ensemble.py` 把分析器异常映射为 `HIGH`、把弃权保留为 `UNKNOWN`；`security/confirmation_policy.py` 再用 `confirm_unknown` 单独处置第四态。核心不是一次 `max()`，而是三条状态边界。

## 前言

Coding Agent 在执行命令、修改文件或调用外部工具前，常让多个安全分析器分别给出风险等级，再取一个最严结果。这个聚合动作看似只是 `max()`，但它同时依赖两个容易被忽略的前提：等级之间真的可比较，以及「无法判断」没有被混进等级序列。

OpenHands 的 software-agent-sdk 在 `security/risk.py`、`security/ensemble.py` 与 `security/confirmation_policy.py` 中把这两个前提写成了显式契约。本文只讨论这三个文件在 commit `f0d5a3e3` 的实读行为，不展开具体分析器的检测规则。

> **核心命题卡**
>
> - **核心问题**：当多个安全分析器给出互不一致、甚至无法给出结论的风险标签时，Agent 运行时如何在不把「未知」伪装成安全或高危的前提下，得到一个可审计、可配置的最终裁决？
> - **核心判断**：风险等级必须是一条显式定义的三级全序；`UNKNOWN` 只能作为全序之外的第四态存在，并由聚合开关与确认策略显式处置；分析器异常必须与弃权分离，前者 fail-closed 到 `HIGH`。
> - **适用边界**：适用于以离散等级标签聚合多路安全判断、并在执行前插入人工确认门禁的 Agent 运行时；不解决分析器自身的检测准确率与对抗样本问题。
> - **跳读索引**：全序陷阱 → §1；UNKNOWN 边界 → §2；故障与弃权分离 → §3；聚合选型 → §4；确认门禁 → §5；反例与清单 → §6、§7。

## §1 为何风险等级不能直接继承 str 的字典序

`SecurityRisk` 声明为 `class SecurityRisk(str, Enum)`，成员是 `UNKNOWN`、`LOW`、`MEDIUM`、`HIGH`。继承 `str` 让它可以按字符串序列化，也让类型检查与 JSON 契约更顺滑；代价是 Python 的方法解析顺序把 `str` 的比较方法带进了枚举。`SecurityRisk` 自己没有定义 `__lt__` / `__gt__` 时，`str.__lt__` 会先被找到，比较的是成员值的字典序。

字典序的顺序是 `HIGH < LOW < MEDIUM`。因此 `SecurityRisk.HIGH < SecurityRisk.LOW` 为真，`max([SecurityRisk.LOW, SecurityRisk.HIGH])` 返回 `LOW`：聚合器越「严格」地调用 `max()`，越会把高危结果压回低危。`@functools.total_ordering` 也修不了，因为它在类上查找已定义的比较方法，看到 `str` 已提供 `__lt__` 与 `__gt__`，就不会再生成。

![图 1 · 风险等级显式全序与 UNKNOWN 旁路](/images/fig-1-risk-order-and-str-trap.svg)

> **图 1**：左侧是 `_RISK_ORDER` 驱动的安全序，`UNKNOWN` 被隔离在排序轴之外并拒绝参与比较；右侧展示未覆盖比较方法时，字典序让 `max([HIGH, LOW])` 返回 `LOW`，高危结果在聚合阶段被静默降级。

`risk.py` 的修法是保留 `str` 基类，同时把顺序从字符串语义中剥离出来。`_RISK_ORDER` 只给 `LOW`、`MEDIUM`、`HIGH` 三个键赋值 1、2、3；`is_riskier` 与显式覆盖的 `__lt__` / `__gt__` 都查这张表。

```python
# 机制提炼模型（基于 evidence-manifest.md）
_RISK_ORDER = {"LOW": 1, "MEDIUM": 2, "HIGH": 3}  # 不变量 1：UNKNOWN 不在全序表内

class SecurityRisk(str, Enum):
    UNKNOWN = "UNKNOWN"
    LOW = "LOW"
    MEDIUM = "MEDIUM"
    HIGH = "HIGH"

    def is_riskier(self, other, reflexive: bool = True) -> bool:
        if self == SecurityRisk.UNKNOWN or other == SecurityRisk.UNKNOWN:
            # 不变量 2：未知不进入比较，直接失败而不是猜一个方向
            raise ValueError  # manifest 未记录具体错误消息
        # 不变量 3：reflexive=True 表示不低于，相同等级返回 True
        return _RISK_ORDER[self.value] > _RISK_ORDER[other.value] or (reflexive and self == other)

    def __lt__(self, other):
        # 不变量 4：显式覆盖，阻止 str.__lt__ 的字典序接管
        return _RISK_ORDER[self.value] < _RISK_ORDER[other.value]

    def __gt__(self, other):
        return _RISK_ORDER[self.value] > _RISK_ORDER[other.value]
```

代码块是按 manifest 行为重建的机制模型；`__lt__` / `__gt__` 的具体函数体未在 manifest 中逐行记录，这里按同一张 `_RISK_ORDER` 表达其契约。`max(concrete)` 能得到 `HIGH`，前提是 `__gt__` 已按 `_RISK_ORDER` 工作；若只覆盖 `__lt__`，`sorted()` 与 `max()` 会走向两套顺序，因为 Python 的 `max()` 用 `>` 迭代，而 `sorted()` 用 `<`。这是不变量 4 的完整含义。

## §2 为何 UNKNOWN 必须被排除在全序之外而不是映射成某个等级

`_RISK_ORDER` 没有 `UNKNOWN` 键。`UNKNOWN` 是合法成员，却不是可排序值。`is_riskier` 在比较前先检查任一侧是否为 `UNKNOWN`，命中就抛 `ValueError`，而不是返回一个默认布尔值。这个选择把「未知」从等级轴上摘了出来：它既不会被压到 `LOW` 而静默放行，也不会被抬到 `HIGH` 而制造无差别阻断。

`is_riskier` 的 `reflexive` 参数默认是 `True`。名字读起来像「更危险」，实际语义是「不低于」：`self` 与 `other` 同级时也返回 `True`。要表达严格大于，必须显式传 `reflexive=False`。这个默认值直接决定了确认门禁的边界——`threshold=HIGH` 时，`HIGH` 本身也会触发确认（不变量 3）。

把未知挡在比较之外，带来三个直接后果：

- 任何 `sorted()` 或 `max()` 只要把 `UNKNOWN` 带进来就会失败，调用方被迫先处理它。
- 未知不会被静默折算成最低级，避免了「未知即安全」的默认放行。
- 未知也不会被自动折算成最高级，保留了策略层选择「确认」或「放行」的空间。

## §3 分析器异常与弃权票为何必须映射到不同状态

`EnsembleSecurityAnalyzer` 持有 `analyzers` 列表，`min_length=1`，并要求每个子分析器实现 `security_risk(action)`。聚合器对每个子调用单独包 `try/except Exception`；子调用抛异常时，记录日志并向结果列表追加 `SecurityRisk.HIGH`。这是 fail-closed：一个坏掉的分析器不能因为没给出结论就被当成安全。

异常与弃权必须分开。异常表示分析器本身失效，它的沉默不可信，所以映射到 `HIGH`；`UNKNOWN` 表示分析器正常工作但明确判断不了，是一张弃权票，不是高危证据。如果两者都映射到 `HIGH`，`UNKNOWN` 就失去独立含义，`confirm_unknown` 也没有存在必要；如果两者都映射到 `UNKNOWN`，坏掉的分析器会混进弃权票，被默认聚合直接丢掉。

![图 2 · 多分析器风险聚合的两条判定通道](/images/fig-2-ensemble-aggregation-lanes.svg)

> **图 2**：每个子分析器先经过 `try/except` 隔离，异常被替换为 `HIGH` 后与正常标签一起进入 `results`；随后按「是否存在弃权」「`propagate_unknown` 是否开启」「过滤后的 `concrete` 是否为空」分流，输出 `UNKNOWN` 或 `max(concrete)`。

`min_length=1` 保证聚合器至少有一个输入；循环不会因为某个子分析器返回 `HIGH` 就提前结束，所有标签都会进入 `results`；`results` 收齐后，只有 `propagate_unknown` 分支会在过滤前提前返回。日志与 `HIGH` 同时保留，是为了让安全结果与故障排查都能成立。

```python
# 机制提炼模型（基于 evidence-manifest.md）
def security_risk(self, action) -> SecurityRisk:
    results: list[SecurityRisk] = []
    for analyzer in self.analyzers:
        try:
            results.append(analyzer.security_risk(action))
        except Exception:
            # 不变量 5：分析器故障按最严处理，异常不是弃权票
            # 记录异常日志后追加 HIGH
            results.append(SecurityRisk.HIGH)

    has_unknown = SecurityRisk.UNKNOWN in results
    if self.propagate_unknown and has_unknown:
        # 不变量 7：开启后，任一弃权即可否决整体结论
        return SecurityRisk.UNKNOWN

    concrete = [r for r in results if r != SecurityRisk.UNKNOWN]
    if not concrete:
        # 不变量 6：全员弃权才上抛不确定性，而不是伪装成 LOW
        return SecurityRisk.UNKNOWN
    return max(concrete)  # 依赖不变量 4 的显式比较序
```

注意 `except Exception` 的范围很宽，连编程错误也会被折算成 `HIGH`。这是有意的 fail-closed，但会把「分析器有 bug」伪装成「动作很危险」，需要外部指标把异常率与真实高危率分开，§6 继续讨论这一代价。

## §4 为何默认聚合丢弃弃权票而 propagate_unknown 让它拥有否决权

默认配置 `propagate_unknown=False`。聚合器先记录 `has_unknown`，但不立即返回；它把 `UNKNOWN` 从结果中过滤掉，得到 `concrete`。如果 `concrete` 为空，说明所有分析器都弃权，返回 `UNKNOWN`；否则返回 `max(concrete)`。这是一条「有意见的人里取最严，没人有意见就承认不知道」的规则。

`propagate_unknown=True` 则把弃权票升级为否决票：只要结果中出现一个 `UNKNOWN`，立即返回 `UNKNOWN`，不再看其他分析器给出的具体等级。它表达的是更强的认识论约束——只有所有分析器都能下结论时，聚合器才允许下结论。代价是单个不稳定的分析器可以阻断整条链路。

把三条路线并排比较，可以得到下面的工程选型对比。

| 对比维度 | 方案 A 直接对 str 枚举取 max | 方案 B 把 UNKNOWN 统一折算为 MEDIUM | 方案 C 显式全序 + 未知旁路 + 故障隔离 |
| --- | --- | --- | --- |
| 比较语义 | 继承 `str` 字典序，`HIGH < LOW < MEDIUM` | 依赖折算后的单一等级 | `_RISK_ORDER` 定义 `HIGH > MEDIUM > LOW`，显式覆盖比较 |
| UNKNOWN 处置 | 可能参与字典序，结果不可解释 | 未知被伪装成中等风险 | 排除在全序外，比较即 `ValueError`，由聚合开关处置 |
| 子分析器异常 | 异常向上冒泡或中断聚合 | 通常也被折算，故障被静默吸收 | 捕获后映射 `HIGH`，保留日志 |
| 全弃权 | 无定义 | 返回 `MEDIUM`，制造虚假结论 | 返回 `UNKNOWN`，交由确认策略 |
| 主要失效模式 | `HIGH` 被降级，门禁漏放 | 未知风险被误判为中危，双向失真 | 弃权被默认丢弃时可能过度信任剩余分析器 |
| 适用场景 | 原型或单分析器 | 不推荐 | 多分析器、需审计的运行时 |

> **表 1**：方案 A 的失效来自语言层的字典序，方案 B 的失效来自把「不知道」伪装成已知等级；方案 C 保留第四态，把不确定性推迟到策略层处理。

两种策略不是「安全」与「不安全」的简单对立，而是对弃权性质的判断。默认 `False` 把弃权当缺失数据，适合分析器互为冗余、吞吐优先的路径；`True` 把弃权当信号，适合高风险动作、宁可阻断也不猜测的路径。无论选哪种，`max(concrete)` 都依赖不变量 4 的显式比较序；没有它，过滤后的结果仍可能被字典序降级。

## §5 为何确认门禁要把阈值合法域与 UNKNOWN 处置分开

`ConfirmationPolicyBase` 有三个实现：`AlwaysConfirm`、`NeverConfirm` 与 `ConfirmRisky`。前两个是退化策略，分别把所有动作都送确认或都不确认；真正承载风险分级的是 `ConfirmRisky`，它有两个字段：`threshold` 默认 `HIGH`，`confirm_unknown` 默认 `True`。

`threshold` 上的 `field_validator` 直接拒绝 `SecurityRisk.UNKNOWN`，抛 `ValueError("Threshold cannot be UNKNOWN")`。原因不是审美：`is_riskier` 遇到 `UNKNOWN` 会抛错，如果阈值本身是 `UNKNOWN`，每一个具体风险的比较都会在请求路径上失败。把校验前移到配置加载期，等于把一条运行时不变量变成启动时不变量（不变量 8）。

![图 3 · 确认门禁的阈值区间与 UNKNOWN 独立通道](/images/fig-3-confirmation-threshold-lanes.svg)

> **图 3**：具体风险在 `threshold=MEDIUM` 或 `threshold=HIGH` 的括号区间内触发确认，括号外直接放行；`UNKNOWN` 不进入这条轴，由 `confirm_unknown` 单独决定确认或放行。

`should_confirm` 把两种状态彻底分流。风险是 `UNKNOWN` 时，返回 `self.confirm_unknown`，不进入大小比较；风险是具体等级时，返回 `risk.is_riskier(self.threshold)`，因为阈值已被校验为具体等级，这个调用保证返回布尔值。`reflexive=True` 让阈值本身也进入确认区：默认 `threshold=HIGH` 时，`HIGH` 与 `UNKNOWN` 都需要确认，`LOW` 与 `MEDIUM` 直接放行。

```python
# 机制提炼模型（基于 evidence-manifest.md）
class ConfirmRisky(ConfirmationPolicyBase):
    threshold: SecurityRisk = SecurityRisk.HIGH
    confirm_unknown: bool = True

    @field_validator("threshold")
    def reject_unknown_threshold(cls, value):
        if value == SecurityRisk.UNKNOWN:
            # 不变量 8：阈值是策略常量，不允许落在未知态
            raise ValueError("Threshold cannot be UNKNOWN")
        return value

    def should_confirm(self, risk: SecurityRisk) -> bool:
        if risk == SecurityRisk.UNKNOWN:
            # 不变量 8：未知是否放行由独立开关决定，不进入大小比较
            return self.confirm_unknown
        # 不变量 3：reflexive=True 让阈值本身也进入确认区
        return risk.is_riskier(self.threshold)
```

两个布尔开关不是正交的装饰项。下表把 `propagate_unknown` 与 `confirm_unknown` 的组合后果并排展开。

| `propagate_unknown` | `confirm_unknown` | 聚合结果 | 确认行为 | 运行含义 |
| --- | --- | --- | --- | --- |
| `False`（默认） | `True`（默认） | 丢弃弃权；全弃权才 `UNKNOWN` | 仅 `UNKNOWN` 与达到阈值的具体风险确认 | 默认均衡，弃权多数时不阻断 |
| `False` | `False` | 同上 | `UNKNOWN` 直接放行 | 全弃权静默通过，需明确接受 |
| `True` | `True` | 任一弃权即 `UNKNOWN` | `UNKNOWN` 必确认 | 最严模式，弃权拥有否决权 |
| `True` | `False` | 任一弃权即 `UNKNOWN` | `UNKNOWN` 直接放行 | 自相矛盾，否决被确认策略抵消 |

> **表 2**：`propagate_unknown=True` 与 `confirm_unknown=False` 组合时，弃权先被升级为 `UNKNOWN`，再被确认策略放行，否决链在下一层被抵消。

这个组合在工程上应被视为配置错误，至少在配置层拒绝。本文证据范围只覆盖这三个文件，无法判断仓库是否在别处拦截该组合；使用方至少应在自己的配置层补上这条约束，或把这两个字段放进同一份策略评审。

## §6 边界与反例

以下反例都能由前述不变量直接推出，且不需要额外的检测规则。

- **把 `UNKNOWN` 折算为 `LOW`**：聚合器永远看不到第四态，`confirm_unknown` 变成死代码；未知风险被静默放行。这是最危险的映射，因为它把「没有证据」误当成「证据表明安全」。
- **把分析器异常记成 `UNKNOWN`**：默认聚合会把异常票过滤掉，坏掉的分析器从结果中消失；如果剩下的分析器恰好给出 `LOW`，聚合就过度信任了剩余证据。异常必须走 `HIGH`，弃权才走 `UNKNOWN`。
- **只覆盖 `__lt__` 或只覆盖 `__gt__`**：`max()` 用 `>`，`sorted()` 用 `<`，两套顺序会分叉；同一个 `results` 列表在聚合与展示阶段可能得到不同等级。manifest 记录的是两者都要显式覆盖，这不是冗余。
- **`propagate_unknown=True` 搭配 `confirm_unknown=False`**：弃权先被升级为 `UNKNOWN`，再被确认策略放行，否决链被抵消。配置层应拒绝该组合，或至少在评审中把它标成高危配置。
- **默认丢弃弃权但从不观测弃权率**：默认策略假设弃权是噪声。如果分析器开始大面积返回 `UNKNOWN`，聚合器仍可能靠一个弱分析器的 `LOW` 给出结论。需要把弃权率与异常率作为运行时指标；本文证据范围只覆盖三个文件，不评价仓库是否已有该指标。
- **把 fail-closed 当成高可用**：一个不稳定的分析器会让所有动作变成 `HIGH`，确认门禁被高频触发，运维压力上升，团队可能反过来关闭门禁。安全上的保守会转化为可用性成本，这不是实现缺陷，而是策略代价，需要分析器健康度与告警配套。
- **忽视 `reflexive=True` 的等号**：如果实现者按名字理解成严格大于，`threshold=HIGH` 会漏掉 `HIGH` 本身；`ConfirmRisky` 的默认行为与这种理解正好相反。

## §7 可直接落地的决策清单

以下清单按接入顺序排列，可直接映射到代码评审项。

1. 先定义显式序表，把 `UNKNOWN` 排除在外；任何新增等级都必须同时更新序表与比较方法。
2. 显式覆盖 `__lt__` 与 `__gt__`，并用单测固定 `max([LOW, HIGH]) == HIGH`、`sorted` 与 `max` 同序。
3. 让比较函数在遇到 `UNKNOWN` 时抛错，禁止返回 `False` 或默认等级；调用方必须显式处理第四态。
4. 为每个子分析器调用包 `try/except`，异常映射 `HIGH` 并记录日志；禁止把异常折算成 `UNKNOWN`。
5. 明确 `min_length=1` 的输入约束，空分析器列表在配置期失败，而不是在运行时返回一个默认等级。
6. 默认聚合先过滤 `UNKNOWN` 再取 `max`；空集返回 `UNKNOWN`，不要回退到 `LOW`。
7. 高风险链路开启 `propagate_unknown=True`，并同步设置 `confirm_unknown=True`；两者成对评审。
8. 在配置层拒绝 `propagate_unknown=True` 与 `confirm_unknown=False` 的组合；本文源码不覆盖该组合校验，使用方需要自己补。
9. `threshold` 校验排除 `UNKNOWN`，把失败前移到配置加载；默认 `HIGH` 的含义要写进策略文档，避免被误读成严格大于。
10. 监控弃权率与异常率；弃权率上升时优先修分析器或收紧 `propagate_unknown`，不要用 `confirm_unknown=False` 降噪。

## 总结与重点回溯

这篇源码拆解的核心不是「多分析器取 max」这个动作，而是 max 之前必须完成的三次分离：把安全序从字符串字典序里分离出来，把异常从弃权里分离出来，把阈值的合法域从 `UNKNOWN` 的处置里分离出来。三次分离各自对应一个显式不变量，缺一个就会让另一层的语义失真。

默认配置不是唯一正确答案。`propagate_unknown=False` 与 `confirm_unknown=True` 是一组偏吞吐的均衡；高风险路径可以把前者打开，得到更严格的弃权否决。无论选哪组，都不要让「未知」在某一层被静默折算成具体等级。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 风险序必须显式定义且 `UNKNOWN` 不入表 | 依赖 `_RISK_ORDER` 与显式 `__lt__` / `__gt__`；漏覆盖则 `max` 按字典序降级 | §1、§2 | 图 1、`risk.py` |
| `is_riskier` 默认 `reflexive=True` 表示不低于 | 阈值本身也确认；严格大于需显式关闭 `reflexive` | §2、§5 | `risk.py`、`confirmation_policy.py` |
| 分析器异常映射 `HIGH`，弃权保留 `UNKNOWN` | 异常与弃权语义不可合并；故障日志需保留 | §3 | 图 2、`ensemble.py` |
| 默认聚合先过滤 `UNKNOWN` 再取 `max` | 全弃权返回 `UNKNOWN`；`max` 依赖显式比较序 | §4 | 图 2、表 1、`ensemble.py` |
| `propagate_unknown=True` 使弃权拥有否决权 | 与 `confirm_unknown=False` 组合会抵消否决 | §4、§5 | 表 2、`ensemble.py` |
| `ConfirmRisky.threshold` 排除 `UNKNOWN` | 非法阈值在配置期失败；`UNKNOWN` 由独立开关处置 | §5 | 图 3、`confirmation_policy.py` |

> **表 3**：六条判据分别对应风险序、异常语义、聚合默认值与确认边界；任何一条失守，都会让相邻层的安全假设失效。

## 参考资料

本文只使用以下三个文件在指定 commit 的实读内容；行号为 manifest 记录的区间，不展开未读符号。

- **[E-01]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/security/risk.py`（lines 8-130，`SecurityRisk`、`_RISK_ORDER`、`is_riskier` 与显式比较覆盖）。
- **[E-02]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/security/ensemble.py`（lines 22-101，`EnsembleSecurityAnalyzer`、`propagate_unknown` 与异常映射 `HIGH`）。
- **[E-03]** `OpenHands/software-agent-sdk` @ `f0d5a3e3ca1d6e5e0c9a9ca7f241fe8cc379fe35`, `openhands-sdk/openhands/sdk/security/confirmation_policy.py`（lines 9-61，`ConfirmationPolicyBase`、`ConfirmRisky`、阈值校验与 `confirm_unknown`）。
