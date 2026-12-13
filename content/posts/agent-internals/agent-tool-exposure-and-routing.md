---
title: "Coding Agent 工具暴露面分级与动态路由原理解析"
description: "基于 openai/codex 真实源码拆解 Coding Agent 的六级工具暴露面、exposes_tool 三通道统一路由、Code Mode 声明缓存裁剪与信任脱敏边界。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "Tools", "Architecture"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 工具暴露面分级与动态路由原理解析

**TL;DR：** 当 Coding Agent 同时接入内置工具、MCP 插件与客户端动态工具时，将全部 Schema 一次性塞入上下文会拖垮推理预算并引发重名越权。本文以 `openai/codex` 的 `router.rs` 与 `registry.rs` 为样本，拆解六级工具暴露面、`exposes_tool` 三通道统一判定、Code Mode 声明缓存裁剪，以及防重名污染与协作明文脱敏边界。

## 前言

把所有可用工具的完整 JSON Schema 直接拼进系统提示词，在工具数量只有几个时运转良好。一旦 Agent 同时挂载文件读写、终端执行、子 Agent 协作与数十个 MCP 外部工具，全量静态暴露会立刻击穿上下文窗口预算。

更隐蔽的风险来自权限与日志边界：客户端动态注册的工具可能与内置高敏工具重名，而跨 Agent 协作的明文参数若直接落盘调试日志，则会造成提示词或业务载荷泄漏。`openai/codex` 通过分层暴露面与统一路由器收口了这组矛盾。

> **核心命题卡**
> - **核心问题**：Coding Agent 如何在控制模型上下文 Schema 膨胀的同时，兼顾延迟检索发现、嵌套代码执行模式与第三方工具隔离脱敏？
> - **核心判断**：工具可见性不能依赖单一列表，而必须将静态暴露等级收敛到 `ToolRouter::exposes_tool` 的三通道统一门禁，并在注册与日志层强制执行缓存失效键、可信来源校验与明文脱敏。
> - **适用边界**：面向多来源工具并发挂载的 Coding Agent 运行时；仅含少量静态内置函数的单步脚本无需引入延迟发现与 Code Mode 分发器。
> - **跳读索引**：六级暴露面与三通道路由 → §1；延迟发现与轮次权衡 → §2；Code Mode 缓存裁剪与空集保活 → §3；可信隔离与明文脱敏 → §4；总结反查 → §末。

---

## §1 为什么工具暴露面不能只有开和关两种状态

如果工具系统只保留“启用”和“禁用”两个开关，运行时就无法区分“模型可直接调”“模型只能先搜再调”以及“只能由代码沙箱内部嵌套调用”这三种截然不同的调用语义。

在 `codex-rs/core/src/tools/router.rs` 中，`ToolRouter` 将工具注册与模型可见规格解耦，通过 `EXPOSURE_DIRECT` 到 `EXPOSURE_HIDDEN` 六个常量界定工具的暴露粒度，并由 `exposes_tool` 统一收口运行期判定。

![图 1 · ToolRouter 6 级暴露面与 3 条统一路由路径](/images/tool-router-exposure-tiers.svg)

> **图 1**：`ToolRouter::exposes_tool` 将 6 个静态暴露等级归并到直接模型规格、嵌套 Code Mode 与延迟发现 `ToolSearch` 三条运行期通道，`EXPOSURE_HIDDEN` 则在路由层直接阻断。

六个暴露等级并非平级枚举，而是分别服务于不同的可见性与调用链路约束：

| 暴露等级常量 | 字符串值 | 路由归属通道 | 模型是否直接可见完整 Schema |
| --- | --- | --- | --- |
| `EXPOSURE_DIRECT` | `"direct"` | `model_visible_specs` | 是，直接暴露给模型与调用链 |
| `EXPOSURE_DIRECT_MODEL_ONLY` | `"direct_model_only"` | `model_visible_specs` | 是，仅限模型直连调用 |
| `EXPOSURE_DEFERRED` | `"deferred"` | `ToolSpec::ToolSearch` | 否，需经 `ToolSearch` 检索后发现 |
| `EXPOSURE_DEFERRED_MODEL_ONLY` | `"deferred_model_only"` | `ToolSpec::ToolSearch` | 否，仅模型侧经延迟检索触发 |
| `EXPOSURE_CODE_MODE_ONLY` | `"code_mode_only"` | `code_mode_tool_names` | 否，仅在 Code Mode 沙箱内声明 |
| `EXPOSURE_HIDDEN` | `"hidden"` | 无（直接拦截） | 否，`exposes_tool` 返回 `false` |

> **表 1**：`router.rs` 中六级暴露面常量的通道映射与模型可见性边界对照。

在结构体布局上，`ToolRouter` 把这三条通道的索引快照直接固化为只读或有序容器，避免每次判定都全表扫描：

```rust
// codex-rs/core/src/tools/router.rs (pinned @ 702e20e)
pub struct ToolRouter {
    registry: ToolRegistry,
    // 不变量 1：仅存放当前轮次直接向模型暴露的函数/自由格式/命名空间规格
    model_visible_specs: Arc<[ToolSpec]>,
    tool_mode: ToolMode,
    // 不变量 2：Code Mode 可调用的嵌套工具名有序映射，与直连规格隔离
    code_mode_tool_names: BTreeMap<String, ToolName>,
    exec_definitions: Option<Arc<codex_code_mode::ExecDefinitions>>,
    tool_namespaces_info: Option<TurnToolNamespacesInfo>,
    can_manage_children: bool,
}
```

`model_visible_specs` 承载了 `ToolSpec::Function`、`ToolSpec::Freeform` 以及嵌套了 `ResponsesApiNamespaceTool::{Function, Custom}` 的 `ToolSpec::Namespace`。只要工具未进入这三条通道中的任意一条，调用请求就会在路由入口被拦截。

---

## §2 延迟发现如何用额外一跳换取上下文预算

把几十个低频外部工具全部塞进 `model_visible_specs`，会让每轮推理都背负沉重的 Token 开销；但若彻底隐藏它们，模型又无法在需要时调用。

Codex 采用的折中方案是 `ToolSpec::ToolSearch` 延迟发现通道。当工具被标记为 `EXPOSURE_DEFERRED` 或 `EXPOSURE_DEFERRED_MODEL_ONLY` 时，模型初始上下文中只看到一个轻量的搜索入口，而非全量参数定义。

| 路由策略 | 上下文 Token 占用 | 首次调用往返次数 | 适用工具特征 |
| --- | --- | --- | --- |
| 直接暴露 (`model_visible_specs`) | 高，随工具数线性增长 | 1 次往返即可执行 | 高频核心工具（读写、Shell、Patch） |
| 延迟发现 (`ToolSpec::ToolSearch`) | 低，仅常驻搜索入口规格 | 至少 2 次（先搜索再调用） | 长尾 MCP 插件与低频外部能力 |
| 嵌套沙箱 (`code_mode_tool_names`) | 极低，仅注入简化函数声明 | 在单个代码执行回合内编排 | 需批量组合调用的数据处理工具 |

> **表 2**：三种工具暴露路径在上下文占用与交互往返上的核心工程取舍。

在 `ToolRouter::exposes_tool(&self, name: &ToolName) -> bool` 的实现中，延迟发现路径必须同时满足三个条件才会放行：

1. 当前 `model_visible_specs` 中存在 `ToolSpec::ToolSearch` 入口，证明本轮开启了工具搜索能力。
2. 目标工具的暴露属性满足 `tool.exposure.is_deferred()`。
3. 运行时具备不可变规格或检索元数据，即 `immutable_spec().is_some() || search_info().is_some()`。

第三个条件是容易被忽略的不变量。`CoreToolRuntime::immutable_spec(&self)` 仅在工具规格与搜索元数据都不可变时才返回 `Some(&Arc<ToolSpec>)`；如果一个延迟工具既没有共享不可变规格，又缺失 `search_info()`，即便标记了 `deferred` 也无法被模型检索并安全命中。

```rust
// codex-rs/core/src/tools/router.rs: ToolRouter::exposes_tool 三通道判定结构（简化示意）
impl ToolRouter {
    pub fn exposes_tool(&self, name: &ToolName) -> bool {
        // 1. 嵌套 Code Mode 通道：命中已装配的 code_mode_tool_names 值集合
        let in_code_mode = self.code_mode_tool_names.values().any(|n| n == name);

        // 2. 直接可见通道：遍历 model_visible_specs 匹配 Function / Freeform / Namespace
        //    其中 Namespace 内部承载 ResponsesApiNamespaceTool::{Function, Custom}
        let in_direct_specs = self.model_visible_specs.iter().any(|spec| match spec {
            ToolSpec::Function(..) | ToolSpec::Freeform(..) => /* 匹配工具名与 name */ true,
            ToolSpec::Namespace(..) => {
                /* 匹配 ResponsesApiNamespaceTool::{Function, Custom} 成员名与 name */
                true
            }
            ToolSpec::ToolSearch { .. } => false,
        });

        // 3. 延迟发现通道：存在 ToolSearch 入口且目标工具具备 is_deferred 与可检索元数据
        let has_tool_search = self
            .model_visible_specs
            .iter()
            .any(|spec| matches!(spec, ToolSpec::ToolSearch { .. }));
        let in_deferred_search = has_tool_search
            && tool.exposure.is_deferred()
            && (tool.immutable_spec().is_some() || tool.search_info().is_some());

        in_code_mode || in_direct_specs || in_deferred_search
    }
}
```

这一设计的代价非常明确：每次触发长尾工具都会多出一次 `ToolSearch` 推理往返（Round-Trip）。因此对于高频基础工具，必须保留在 `EXPOSURE_DIRECT` 通道，绝不能一刀切降级为延迟发现。

---

## §3 Code Mode 声明缓存为什么必须绑定选项键并裁剪 Schema

当 Agent 进入 `ToolMode::CodeMode` 或 `ToolMode::CodeModeOnly` 时，模型不再逐个发起函数调用，而是编写一段代码由 Worker 分发器批量调用嵌套工具。

如果每次构建 `ToolRouter` 都重新序列化所有工具的声明，会带来重复计算开销；但若直接跨轮次全局缓存完整工具定义，又会同时踩中两个陷阱：配置漂移导致的脏缓存命中，以及冗余输入输出 Schema 长期驻留内存。

![图 2 · Code Mode 声明缓存失效键与空工具集分发器](/images/tool-router-code-mode-cache.svg)

> **图 2**：`cached_code_mode_definitions` 以 `schema_options` 作为缓存失效键并在渲染声明后清空原始输入输出 Schema，而 `requires_code_mode_worker` 在嵌套工具集为空时仍保留分发器。

在 `codex-rs/core/src/tools/registry.rs` 中，`CoreToolRuntime::cached_code_mode_definitions(&self, schema_options, catalog_format)` 严格执行了两项内存与一致性纪律：

- **选项感知的缓存失效键**：调用方传入的 `schema_options` 若与缓存生成时不一致，方法必须直接返回 `None` 触发重建，防止不同模型或不同格式选项复用同一份声明。
- **渲染后立即裁剪 Schema**：一旦 Code Mode 所需的函数声明文本渲染完成，原始的输入与输出 JSON Schema 会被立即清空，只保留渲染后的声明产物进入 `exec_definitions`。

与此同时，在 `router.rs` 中还有一个反直觉的保活门禁：`ToolRouter::requires_code_mode_worker(&self) -> bool` 直接判断 `matches!(self.tool_mode, ToolMode::CodeMode | ToolMode::CodeModeOnly)`。

```rust
// codex-rs/core/src/tools/router.rs: requires_code_mode_worker 契约
pub fn requires_code_mode_worker(&self) -> bool {
    // 即使 code_mode_tool_names 为空，Code Mode 仍需要保留其分发器（dispatcher）
    matches!(self.tool_mode, ToolMode::CodeMode | ToolMode::CodeModeOnly)
}
```

为什么嵌套工具集 `code_mode_tool_names` 为空时还要启动 Worker？因为模型在 `CodeMode` 模式下依然会发出代码执行请求，若因工具集为空而省掉分发器，执行链路会在派发入口发生空悬失败。

此外，在执行前准备阶段，`registry.rs` 还定义了两项运行时生命周期钩子：`wait_until_ready(&self, session)` 要求在获取执行门禁（Execution Gate）前先完成就绪等待；而 `finishes_on_cancellation(&self) -> bool`（默认为 `false`）则标记处理器是否会响应取消令牌并在中止派发前收尾。

这两项钩子同样存在明确的并发与失效边界：`wait_until_ready` 在懒加载就绪期间持有执行门禁前的等待链路，若外部会话或 MCP 进程启动卡死会拖慢并发槽位释放；而 `finishes_on_cancellation` 返回 `true` 时虽能避免半途强杀破坏状态，但取消延迟会受限于工具自身的协作清理耗时，无法实现立即中止。

---

## §4 重名工具防污染与协作明文参数如何落盘脱敏

当运行时允许挂载 MCP 插件、App 扩展与客户端动态工具时，工具名称不再是全局可信的唯一主键。如果外部客户端注册了一个与内置工具同名的动态工具，路由器绝不能仅凭字符串名字就放行高敏能力。

另一方面，多 Agent 协作指令（如 `spawn_agent`、`send_message`、`followup_task`）在未加密参数时以明文载荷流转。一旦调试日志直接打印 `ToolCall` 全量字段，明文提示词与加密载荷都会暴露在可观测性管道中。

![图 3 · 信任边界防重名污染与明文参数脱敏机制](/images/tool-router-trust-redaction.svg)

> **图 3**：`is_third_party_tool` 将第三方动态工具与内置工具在来源上硬隔离，配合 `exposes_agent_model_lookup` 的双重校验；`ToolCall` 则通过 `direct_source` 与 `finish_non_exhaustive` 守住日志脱敏底线。

在信任边界侧，`registry.rs` 与 `router.rs` 通过两道正交防线阻断越权：

- **来源不可覆盖标记**：`CoreToolRuntime::is_third_party_tool(&self) -> bool` 默认返回 `false`，仅对 MCP/App 与客户端动态工具返回 `true`。即便客户端工具与内置工具完全重名，内置实现的标记依然保持 `false`，不会被覆盖降级或混同。
- **高敏查找双重门禁**：`ToolRouter::exposes_agent_model_lookup(&self) -> bool` 要求同时满足 `tool.is_trusted` 与 `self.exposes_tool(&name)`。任何未暴露或非可信来源的工具都无法通过模型查找接口越权探测。

在日志脱敏侧，`ToolCall` 结构体包含 `tool_name`、`call_id`、`payload`、`encrypted_function_args` 与 `native_call` 五个字段，并在两个出口做了硬性遮蔽：

```rust
// codex-rs/core/src/tools/router.rs: 日志脱敏与 Debug 遮蔽不变量（简化示意）
impl ToolCall {
    pub fn direct_source(&self) -> ToolCallSource {
        // 仅当 collaboration 命名空间下的 spawn_agent / send_message / followup_task
        // 且 encrypted_function_args 为空时，判定为 DirectPlaintextMessage
        let is_collab = matches!(
            self.tool_name.as_str(),
            "spawn_agent" | "send_message" | "followup_task"
        );
        if is_collab && self.encrypted_function_args.is_empty() {
            ToolCallSource::DirectPlaintextMessage
        } else {
            ToolCallSource::Direct
        }
    }

    pub fn tool_log_payload(&self) -> Cow<'_, str> {
        // 明文协作参数严禁直接写入日志，统一替换为固定占位符
        if matches!(self.direct_source(), ToolCallSource::DirectPlaintextMessage) {
            return Cow::Borrowed("[plaintext arguments]");
        }
        self.payload.log_payload()
    }
}

impl std::fmt::Debug for ToolCall {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // 仅输出 tool_name 与 call_id，刻意省略 payload / encrypted_function_args / native_call
        f.debug_struct("ToolCall")
            .field("tool_name", &self.tool_name)
            .field("call_id", &self.call_id)
            .finish_non_exhaustive()
    }
}
```

对于 `ToolCall` 的 `Debug` trait 实现，源码只输出 `tool_name` 与 `call_id`，随后直接调用 `finish_non_exhaustive()` 收尾，刻意省略 `payload`、`encrypted_function_args` 与 `native_call`。这使得工程团队在任何 `tracing` 或 `dbg!` 误用场景下，都不会意外把原始调用参数刷进标准输出。

---

## 总结与重点回溯

**核心设计法则：Coding Agent 的工具路由不能是扁平的函数字典，而必须将「上下文可见性分级」「声明缓存失效与裁剪」「第三方来源隔离」以及「明文日志脱敏」写进同一套不可绕过的不变量中。**

回看 `openai/codex` 在 `router.rs` 与 `registry.rs` 中的实现，六级暴露面解决了“模型该看什么”，`ToolSearch` 与 `CodeMode` 解决了“怎么省下上下文”，而 `is_third_party_tool` 与 `"[plaintext arguments]"` 脱敏则守住了多插件与多 Agent 协作下的安全底线。下表总结了全链路的关键工程判据：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 六级暴露面收敛至 `exposes_tool` 三通道 | `EXPOSURE_HIDDEN` 直接返回 `false`；延迟工具须有 `immutable_spec` 或 `search_info` | §1、§2 | 图 1、表 1、`router.rs` |
| `ToolSearch` 用额外往返换取 Token 预算 | 仅适用于长尾外部工具；高频核心工具误设为 `deferred` 会拖慢每轮交互 | §2 | 表 2、`router.rs` |
| `cached_code_mode_definitions` 按 `schema_options` 失效 | 渲染声明后立即清空输入/输出 Schema；`schema_options` 变更必须返回 `None` | §3 | 图 2、`registry.rs` |
| `requires_code_mode_worker` 在空集下仍保活 | `ToolMode::CodeMode \| ToolMode::CodeModeOnly` 下即使 `code_mode_tool_names` 为空也需分发器 | §3 | 图 2、`router.rs` |
| `is_third_party_tool` 与 `is_trusted` 防重名越权 | 内置工具恒为 `false`；`exposes_agent_model_lookup` 需同时满足可信与已暴露 | §4 | 图 3、`registry.rs` / `router.rs` |
| `collaboration` 明文参数与 `Debug` 双重脱敏 | `spawn_agent` 等明文调用输出 `"[plaintext arguments]"`；`Debug` 用 `finish_non_exhaustive()` | §4 | 图 3、`router.rs` |

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tools/router.rs`（`EXPOSURE_DIRECT`..`EXPOSURE_HIDDEN` 六级暴露面、`ToolRouter` 结构体、`exposes_tool`、`requires_code_mode_worker`、`exposes_agent_model_lookup`、`ToolCall::direct_source` / `tool_log_payload` 与 `finish_non_exhaustive()`）。
- **[E-02]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/core/src/tools/registry.rs`（`CoreToolRuntime`：`finishes_on_cancellation`、`immutable_spec`、`cached_code_mode_definitions`、`wait_until_ready`、`is_third_party_tool`）。
