---
title: "MCP 工具审批模板的 Fail-Closed 渲染与未知参数兜底"
description: "基于 openai/codex @ 702e20e7 的 mcp_tool_approval_templates.rs，拆解审批模板的三层契约：schema_version 版本闸门、server_name/connector_id/tool_title 精确三元组匹配，以及声明参数顺序加剩余参数排序兜底的 Fail-Closed 渲染。"
publishedAt: "2026-12-08"
tags: ["AI Agent", "Codex", "MCP", "Security"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# MCP 工具审批模板的 Fail-Closed 渲染与未知参数兜底

**TL;DR：** 审批弹窗里的文字不是装饰，而是人类判断工具风险的唯一观测面。Codex 的审批模板用三道闸门守住这个观测面：加载时校验 `schema_version`，调用时精确匹配 `(server_name, connector_id, tool_title)`，渲染时把空模板、缺变量、非对象参数与展示名冲突全部转换为 `None`，并让未知参数以自身 key 出现在列表中。

## 前言

高风险 MCP 工具在真正执行前会弹出人工审批。删除文件、发起网络请求、修改远端状态，这些动作的后果由审批者承担，而他看不到工具实现，只能依赖工具身份、参数列表与模板生成的说明文字。审批文案因此不是界面装饰，而是安全链路里的观测面。

模板渲染同时受三类输入影响：内嵌的模板集合、运行时的工具身份、模型给出的参数对象。任何一类偏离预期，"尽力显示"都会把不确定性推给审批者。Codex 在 `mcp_tool_approval_templates.rs` 中选择 fail-closed：无法完整解释的输入，整条模板返回 `None`。

> **核心命题卡**
> - **核心问题**：当模板版本、工具身份与模型参数都可能偏离预期时，审批文案如何保证既不张冠李戴，也不静默隐藏参数？
> - **核心判断**：把审批模板当作一道只允许精确匹配的投影。版本不符、三元组不命中、参数非对象、展示名冲突都返回 `None`，同时用声明顺序与剩余参数排序兜底，让未知参数无法从列表里消失。
> - **适用边界**：适用于由模板渲染人工审批文案的 MCP 工具调用；不覆盖审批之后的授权执行与沙箱隔离。
> - **跳读索引**：第一性原理 → §1；版本闸门 → §2；三元组匹配 → §3；参数兜底 → §4；变量替换 → §5；代价与失效边界 → §6；总结反查 → §末。

---

## §1 审批文案是安全观测面而不是界面装饰

人工审批发生在模型已经决定调用、副作用尚未发生的时间窗里。审批者能依赖的只有三样东西：工具身份、参数集合、以及模板生成的说明文字。这三者与真实调用一旦错位，审批就从知情同意退化为仪式性点击。

由此得到渲染层的第一性要求：对任意输入，它要么产出完整且可解释的文案，要么明确拒绝。部分渲染比不渲染更危险，因为缺失字段不会让审批者停下来，反而会被自动脑补成常规操作。审批模板需要一组能被代码检查的不变量，而不是一段尽量好看的字符串。

- 不变量 1：模板集合的 `schema_version` 必须与消费代码期望的版本一致。
- 不变量 2：模板只能绑定到精确的 `(server_name, connector_id, tool_title)`。
- 不变量 3：`tool_params` 为 `None`，或为 `Some` 且不是 JSON 对象时，渲染返回 `None`。
- 不变量 4：模板声明的参数按声明顺序展示；`label.trim()` 为空或展示名冲突时返回 `None`。
- 不变量 5：未在模板中声明的参数按 key 排序后追加，以自身 key 作为 `display_name`，并参与同一个展示名唯一性检查。
- 不变量 6：`template.trim()` 为空时返回 `None`。
- 不变量 7：模板包含 `{connector_name}` 时，`connector_name` 必须存在且 trim 后非空。

![图 1 · 审批模板的三道 Fail-Closed 闸门](/images/codex-mcp-approval-schema-gate.svg)

> **图 1**：三道闸门把加载期、调用期与参数类型检查串成一条 fail-closed 路径，任一出口返回 `None` 都意味着整条模板失效。

七条不变量覆盖四类漂移：模板版本与消费代码不同步（不变量 1）、工具身份只对上名字的一部分（不变量 2）、参数对象缺失或超出模板声明（不变量 3、4、5）、以及模板文案本身失去可解释内容（不变量 6、7）。它们共同把模板从文案资源提升为安全契约。任一环节松动，审批者看到的文字就可能与即将执行的动作分叉。

## §2 版本闸门把模板漂移挡在第一次访问之前

模板集合以内嵌 JSON 的形式随二进制分发，进程内第一次访问时由 `LazyLock` 求值一次。结果类型是 `Option<Vec<ConsequentialToolMessageTemplate>>`：解析失败是 `None`，`schema_version` 不等于 4 也是 `None`。后续渲染共享同一个结果，不会出现这次成功、下次失败的抖动。

这里放弃的是"逐条跳过坏模板"的渐进降级。逐条跳过会让大部分工具继续使用旧模板，版本漂移只表现为个别工具文案异常，排查成本高。整体失效虽然影响面更大，但状态是二值的：模板集要么完整可用，要么完全不存在。二值状态可以被调用点统一处理，也可以被测试稳定断言。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
use std::sync::LazyLock;

const CONSEQUENTIAL_TOOL_MESSAGE_TEMPLATES_SCHEMA_VERSION: u8 = 4;

static CONSEQUENTIAL_TOOL_MESSAGE_TEMPLATES:
    LazyLock<Option<Vec<ConsequentialToolMessageTemplate>>> =
    LazyLock::new(load_consequential_tool_message_templates);

// 不变量 1：模板 schema 版本必须与消费方常量完全相等
fn load_consequential_tool_message_templates()
    -> Option<Vec<ConsequentialToolMessageTemplate>>
{
    let parsed = serde_json::from_str(EMBEDDED_JSON).ok()?;
    if parsed.schema_version != CONSEQUENTIAL_TOOL_MESSAGE_TEMPLATES_SCHEMA_VERSION {
        return None;
    }
    Some(parsed.templates)
}
```

代价同样明确：一次嵌入错误会让所有工具失去模板，只留下工具名与参数。这是把故障从"错误文案"转换成"无文案可审批"。后者至少不会误导审批者。

## §3 三元组精确匹配把模板绑定到具体工具而不是名字前缀

入口函数 `render_mcp_tool_approval_template_from_templates` 使用 `(server_name, connector_id, tool_title)` 三元组，`connector_id` 必须存在，`tool_title` 去掉首尾空白后必须非空。没有前缀匹配，也没有模糊匹配。这个选择牺牲模板复用，换来模板与工具身份的一一对应。

| 匹配策略 | 模板复用 | 误配风险 | 适用判断 |
| --- | --- | --- | --- |
| 仅 `tool_title` | 高 | 同名但语义相反的工具会共享文案 | 工具名全局唯一且语义稳定时 |
| `server_name` + `tool_title` | 中 | 同一服务器内不同连接器的同名工具仍会串用 | 每个连接器只暴露一套工具时 |
| 精确三元组 | 低 | 模板只绑定一个具体工具 | 高风险审批的默认选择 |

> **表 1**：前两种策略把"名字相似"当成"语义相同"，第三种策略把模板绑定到具体连接器与工具，代价是复用率下降。

误配的后果不止"文案不准确"。一个为只读查询写的模板，如果套到同名但会修改远端状态的工具上，审批者看到的是低风险描述，批准的是高风险动作。精确匹配把这种跨工具复用从机制上排除，模板作者必须为每个危险工具单独写文案。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn render_approval_params(
    templates: &[ConsequentialToolMessageTemplate],
    server_name: &str,
    connector_id: Option<&str>,
    tool_title: Option<&str>,
    tool_params: Option<&Value>,
) -> Option<Vec<RenderedMcpToolApprovalParam>> {
    // 不变量 2：模板必须精确命中三元组
    let connector_id = connector_id?;
    let tool_title = tool_title?;
    if tool_title.trim().is_empty() {
        return None;
    }
    let template = templates.iter().find(|template| {
        template.server_name == server_name
            && template.connector_id == connector_id
            && template.tool_title == tool_title
    })?;

    // 不变量 3：None 与「Some 但非对象」都从同一出口失败关闭
    let Some(Value::Object(params)) = tool_params else {
        return None;
    };
    // render_tool_params 返回 (结构化参数, 展示参数列表)，审批界面只消费后者
    let (_structured, rendered) = render_tool_params(params, &template.template_params)?;
    Some(rendered)
}
```

这里的 `Option<&Value>` 把三种输入分开：`None` 表示模型没有提供参数对象，`Some(non-object)` 表示提供了标量或数组，只有 `Some(Object)` 才能进入参数渲染。三者共享同一个 `return None` 出口，但语义不同——前两者无法可靠取到命名字段，后者才谈得上展示。`render_tool_params` 返回的元组第一项是供程序消费的结构化参数，审批文案不读取它，因此提炼模型用 `_structured` 占位，显式说明这个值被有意丢弃而不是遗漏。这个出口不尝试猜测参数含义，也不把原始值塞进说明文字。

## §4 参数展示的兜底排序让未知参数无法消失

即使三元组命中，参数对象仍可能包含模板未声明的字段。模型生成参数时不受模板约束，新增字段、实验性字段或供应商扩展都可能出现。如果渲染只遍历模板声明的参数，未声明字段就会从审批界面消失，审批者看到的参数集合小于实际执行的参数集合。

`render_tool_params` 把参数分成两段处理。第一段按 `template_params` 的声明顺序遍历，空标签直接失败，参数缺失则跳过。第二段收集所有未在 `handled_names` 中的键，按 key 排序后追加。排序不是为了美观，而是为了让同一输入在不同进程、不同运行中得到相同的展示顺序。

![图 2 · 参数展示的声明顺序与兜底排序](/images/codex-mcp-approval-param-display.svg)

> **图 2**：声明参数与兜底参数共用 `display_names`，重名冲突使渲染整体失败，排序只决定兜底条目的展示顺序。

两个阶段共用 `display_names` 这个 `HashSet`。声明名与兜底名进入同一命名空间，任何一次插入失败都让整条渲染返回 `None`。这排除了两个参数显示成同一个名字的歧义：审批者无法区分同名条目对应哪个实际参数，展示列表就失去了证据价值。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 第一段：声明参数按声明顺序处理
fn collect_declared_params(
    tool_params: &Map<String, Value>,
    template_params: &[ConsequentialToolTemplateParam],
    display_names: &mut HashSet<String>,
) -> Option<(Vec<(String, Value)>, HashSet<String>)> {
    let mut handled_names = HashSet::new();
    let mut rendered = Vec::new();
    // 不变量 4：声明顺序即展示顺序，空标签与展示名冲突立即失败
    for template_param in template_params {
        let label = template_param.label.trim().to_string();
        if label.is_empty() {
            return None;
        }
        let Some(value) = tool_params.get(&template_param.name) else {
            continue;
        };
        if !display_names.insert(label.clone()) {
            return None;
        }
        handled_names.insert(template_param.name.clone());
        rendered.push((label, value.clone()));
    }
    Some((rendered, handled_names))
}
```

第二段在声明参数处理完之后运行。它先把未处理的键收集起来按 key 排序，再逐个插入同一个 `display_names`；排序保证同一输入在不同进程中得到相同顺序，唯一性检查则把兜底名与声明名的冲突挡在出口前。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
// 第二段：剩余参数按 key 排序后追加
fn append_remaining_params(
    tool_params: &Map<String, Value>,
    handled_names: &HashSet<String>,
    display_names: &mut HashSet<String>,
    rendered: &mut Vec<(String, Value)>,
) -> Option<()> {
    // 不变量 5：剩余参数按 key 排序后追加，未知参数不会消失
    let mut remaining: Vec<(&String, &Value)> = tool_params
        .iter()
        .filter(|(name, _)| !handled_names.contains(*name))
        .collect();
    remaining.sort_by_key(|(name, _)| *name);

    for (name, value) in remaining {
        if !display_names.insert(name.clone()) {
            return None;
        }
        rendered.push((name.clone(), value.clone()));
    }
    Some(())
}
```

兜底条目的 `display_name` 直接使用参数自身的 key。它可能不如人工文案友好，但保证了未知参数以可识别的身份出现在列表里。安全界面上，"难看但完整"优先于"好看但缺失"。

## §5 模板变量缺值时必须拒绝渲染而不是留下空洞

问题模板允许包含 `{connector_name}` 占位符。`render_question_template` 先检查去掉空白后的模板是否为空；空模板返回 `None`，因为一段没有内容的审批说明无法承担告知义务。随后检查模板是否包含该占位符，只有包含时才要求 `connector_name` 存在且 trim 后非空。

这个顺序很重要。如果先要求 `connector_name`，不含占位符的模板也会被无关输入卡住；如果先替换再检查，缺值会留下空字符串或未替换的占位符，审批者看到的是一段语法完整但语义空洞的文案。先判断需求、再校验供给，才能把失败限定在真正需要变量的模板上。

![图 3 · 模板变量替换的两道空值闸门](/images/codex-mcp-approval-template-var.svg)

> **图 3**：空模板与变量缺值是两个独立出口，只有模板确实包含占位符时才会检查 `connector_name`。

```rust
// 机制提炼模型（基于 evidence-manifest.md）
fn render_question_template(
    template: &str,
    connector_name: Option<&str>,
) -> Option<String> {
    // 不变量 6：trim 后为空的模板无法承担告知义务
    if template.trim().is_empty() {
        return None;
    }
    if template.contains(CONNECTOR_NAME_TEMPLATE_VAR) {
        // 不变量 7：模板需要变量时，connector_name 必须非空
        let connector_name = connector_name?.trim();
        if connector_name.is_empty() {
            return None;
        }
        return Some(template.replace(CONNECTOR_NAME_TEMPLATE_VAR, connector_name));
    }
    Some(template.to_string())
}
```

替换完成后得到 `RenderedMcpToolApprovalTemplate`。变量名来自常量 `CONNECTOR_NAME_TEMPLATE_VAR`，而不是散落的字符串字面量；这使"模板是否依赖连接器名"成为一个可机械检查的条件。

## §6 这套契约的代价是把可用性让位给可解释性

fail-closed 的直接代价是可用性。嵌入模板损坏、`schema_version` 未同步、参数缺失或不是对象、展示名冲突、变量缺值，任意一种都会让审批模板整体失效。对高频工具来说，审批界面失去模板文案，只能依赖调用点的兜底展示；对模板作者来说，每次新增参数都要考虑展示名冲突。

| 失败条件 | 返回 |
| --- | --- |
| 嵌入模板 JSON 解析失败 | `None` |
| `schema_version` 不等于 4 | `None` |
| `connector_id` 缺失或 `tool_title` 去空白后为空 | `None` |
| `tool_params` 为 `None`，或为 `Some` 且非 JSON 对象 | `None` |
| 模板参数 `label.trim()` 为空或 `display_names` 重复 | `None` |
| 模板 `trim()` 后为空，或含 `{connector_name}` 但名称为空 | `None` |

> **表 2**：所有出口统一返回 `None`，不存在"半成品"状态。

这些出口的共同点是不产出半成品文案。从系统设计角度看，这是把错误处理从渲染函数内部推给调用点：调用点必须决定渲染失败时如何继续。这个决定不该由模板层代替，因为只有调用点知道当前审批界面的兜底能力。

适用边界也需要说清。本文讨论的是审批文案的渲染契约，不涉及审批之后的授权判定、沙箱隔离或执行审计。模板渲染成功不等于工具调用被允许；它只保证渲染过程完整消费了工具身份与参数集合，不替审批者判断工具是否安全。

## 总结与重点回溯

回到前言的问题：当模板版本、工具身份与模型参数都可能偏离预期时，审批文案如何既不张冠李戴，也不静默隐藏参数？Codex 的答案是放弃"尽力显示"，改用一组可失败、可断言的闸门。版本、身份、参数类型、展示名唯一性与变量供给，每一项都必须通过，否则整条模板返回 `None`。

这套设计的价值不在于代码量，而在于它把"审批者看到了什么"变成了可验证的契约。未知参数不会消失，同名参数不会混淆，缺变量的模板不会留下空洞，版本不符的模板不会继续服役。代价是可用性下降，但下降的方向是退回原始信息，而不是展示错误信息。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 模板版本必须精确等于消费方常量 | 内嵌 JSON 可解析且版本同步，否则模板集整体禁用 | §2 | 图 1 / L10-15、L71-92 |
| 模板只绑定精确三元组 | `connector_id` 存在且 `tool_title.trim()` 非空 | §3 | 表 1 / L94-124 |
| 非对象参数必须失败关闭 | `tool_params` 为 `None` 或 `Some` 且非 JSON 对象时返回 `None` | §3 | 图 1 / L110-116 |
| 未知参数以自身 key 兜底展示 | 剩余参数按 key 排序并做重名检查 | §4 | 图 2 / L142-190 |
| 含变量时连接器名必须非空 | 模板包含 `{connector_name}` 且 trim 后为空则 `None` | §5 | 图 3 / L126-140 |

## 参考资料

- `openai/codex` @ `702e20e7`，`codex-rs/core/src/mcp_tool_approval_templates.rs:L10-L190`（全文 371 行）——模板 schema 版本、`{connector_name}` 变量、fail-closed 渲染与未知参数兜底排序。
