---
title: "MCP 2026-07-28 无状态核心的握手移除与多轮请求语义"
description: "MCP 2026-07-28 把 initialize 握手和 Mcp-Session-Id 删了：每个请求自带版本与身份、网关按头路由、list 可缓存、多轮改走 MRTR 重试。本文用一个无依赖 Node 原型验证轮询与跨实例重试，并列出三处必改的迁移点。"
publishedAt: "2026-09-13"
updatedAt: "2026-12-07"
tags: ["大模型工程", "MCP", "协议设计", "Agent架构", "系统设计"]
draft: false
featured: false
series: "大模型后端架构与推理加速"
---

# MCP 2026-07-28 无状态核心的握手移除与多轮请求语义

**TL;DR：** MCP 2026-07-28 删除了协议级会话：不再有 `initialize` 握手和 `Mcp-Session-Id`，每个请求自带版本、身份与能力，任意实例都能处理。应用状态没有消失，而是显式化——短多轮走 MRTR 重试，长任务走 Tasks 扩展轮询。迁移必改三处：网关粘性、服务端主动下发、`-32002` 错误匹配。文末 7 个本地断言只证明教学原型控制流，不证明真实 SDK 与生产网关。

## 前言

本文是 [MCP 协议与服务端网关工程原理解析](/writing/ai-backend-06-mcp-protocol-engineering) 的续篇。前文第三节的 `HTTP+SSE` 传输与第四节的三步握手状态机属于旧版有状态合同；本文只回答一个新问题：删掉握手和 session 之后，重试、多轮和网关路由的语义由谁承担？

> **核心命题卡**
> - **核心问题**：删掉 `initialize` 握手与 `Mcp-Session-Id` 之后，重试、多轮输入与网关路由的语义应由谁承担，它们如何在不依赖粘性会话的前提下保持正确？
> - **核心判断**：无状态核心不是把状态删除，而是把它从传输层搬到模型看得见的应用层。协议只保证任意实例可处理自描述请求；短多轮由 client 持有上下文发起 MRTR 重试，长任务由 Tasks 扩展显式轮询，业务连续性由 tool 颁发的 handle 显式传递。
> - **适用边界**：适用于按 2026-07-28 规范新建或迁移的 MCP server 与网关；本地教学原型不能替代真实 SDK、多机部署与鉴权网关验证。
> - **跳读索引**：完整请求路径 → §1；新版合同 → §2；旧版粘性根因 → §3；原型验证 → §4；迁移清单 → §5；证据与边界 → §6；结论 → §7。

---

## §1 自描述请求与头路由让任一实例都能处理，网关不再被会话绑架

```text
# 不变量：每个请求自带版本、方法与身份；网关只读头，不解析 body
client 自描述请求（版本头 + 方法头 + _meta 身份）
  → 网关只读 Mcp-Method / Mcp-Name 头路由（不解析 body）
  → 任一实例处理（无 session 存储可查）
  → 需要用户输入？回 input_required + needs 清单
  → client 带 inputResponses 重试（可落在另一实例）
  → 长任务？转 tasks 扩展轮询 tasks/get
  → tools/list 带 ttlMs，client 缓存复用
```

和旧版的唯一差别在前两步：旧版请求必须先 `initialize` 拿到 `Mcp-Session-Id`，之后每个请求都要落到“认识这个 session”的实例上。

新版这两步不存在了。`server/discover` 仍然可以按需查询能力，但它是可选项，不是前置条件。

## §2 新版合同只保证路由与能力发现，业务连续性仍归调用者

| 维度 | 保证 | 不保证 | 调用者仍负责 |
| --- | --- | --- | --- |
| 路由 | 任意实例可处理任意请求，无需共享 session 存储 | 请求自动落到“有上下文”的实例（已没有这种实例） | 网关按 `Mcp-Method`/`Mcp-Name` 填路由表，旧粘性规则下线 |
| 能力发现 | `server/discover` 可选查询；list 结果顺序确定、可缓存 | client 永远拿到最新全量（缓存期内是快照） | 按 `ttlMs`/`cacheScope` 实现缓存与失效 |
| 多轮输入 | MRTR：服务端以 `input_required` 声明需要什么 | 服务端主动向 client 提问（旧 elicitation/sampling 流已改道） | client 保存中途上下文并发起重试 |
| 长任务 | Tasks 扩展提供 `tasks/get` 轮询与 `tasks/update` | 任务跨实例自动续跑（状态仍需服务端自己持久化） | 任务状态存储与超时/取消语义 |
| 鉴权 | issuer 校验（RFC 9207）、凭证与颁发者绑定、主推 CIMD | 老 DCR 客户端永远可用（已正式 deprecate，至少 12 个月窗口） | 升级授权服务与客户端注册方式 |
| 应用状态 | 不再藏进传输层 | 无状态的 server 自动有业务连续性 | 需要跨调用状态时，自己发显式 handle 让模型回传 |

> **表 1**：新版协议只把路由与能力发现标准化，多轮上下文、任务状态与业务连续性仍然显式落在调用者一侧。

关键的一句官方建议值得单独记住：如果 server 需要跨调用带状态，应该从 tool 里 mint 一个显式 handle，让模型把它当参数传回来——**模型看得见的 handle，比藏在传输层看不见的 session 更可靠。**

## §3 旧版粘性的根因是状态放在传输层，路由因此被状态绑架

旧版实例各持一张 session 表。client 在实例 A 上 `initialize` 拿到 `sid-1`，当负载均衡把下一个 `tools/call`（带 `sid-1`）送到实例 B 时，B 不认识这个 session，只能回 `-32002`。

对照组证明协议本身没坏：同一个请求发回 A 就成功。

```text
# 不变量：会话只存在于实例本地；脱离该实例的请求必被 -32002 拒绝
PASS A1 旧版跨实例无粘性被拒绝 | code=-32002 sid=sid-1
PASS A2 旧版同实例调用成功 | {"content":[{"type":"text","text":"ok"}]}
```

这就是旧版网关必须做 sticky session 或共享 session 存储的根因：**状态放在传输层，路由就被状态绑架。**

## §4 原型验证：轮询、头路由、缓存与跨实例重试都不依赖会话表

原型是两个新版实例 C、D，内存里没有任何会话表（源码见 `experiments/mcp-stateless/demo.mjs`，`node experiments/mcp-stateless/demo.mjs` 可重跑，原始输出见 `evidence/mcp-stateless-core/2026-09-13-local/run.out`）。

![MCP 无状态多轮：换实例重试时序](../../../public/images/mcp-stateless-retry.svg)

> **图 1**：MRTR 把中途上下文留在 client，实例 C 只回 `input_required`，重试落到实例 D 仍能完成——整条链路没有需要网关粘住的会话。

```text
# 不变量：无会话表；头路由 + MRTR 重试让任意实例可处理同一逻辑调用
PASS B1 新版任意实例可处理 | C=C D=D
PASS B2 头路由无需解析 body
PASS B3 list 可缓存且顺序确定 | tools=delete-db,search ttlMs=60000 fetches=1
PASS B4 MRTR 跨实例重试完成 | first=input_required retry={"handledBy":"D","applied":true}
PASS B5 未知方法返回标准 -32602 | code=-32602
```

逐个解释：

1. **B1**：同一个自描述请求分别打到 C 和 D，都成功且 `handledBy` 不同。网关从此可以是普通 HTTP 负载均衡，这是 Cloudflare、AWS、Google 在发布评论里共同强调的一点：MCP server 变成了“一等 HTTP 工作负载”。
2. **B2**：网关路由函数只读请求头里的 `Mcp-Method`/`Mcp-Name`（如 `tools/call` + `delete-db` 进 danger-queue），限流与 WAF 同理，不必解析 JSON body。
3. **B3**：`tools/list` 返回确定性顺序的工具表和缓存提示，client 第二次命中本地缓存，零请求。注意 `ttlMs=60000` 是本原型的教学参数，规范只规定携带 `ttlMs`/`cacheScope`，具体值由 server 定。确定性顺序的真正受益者是上游 prompt cache：工具目录不再因重连抖动导致 KV cache 失效。
4. **B4**：敏感工具 `delete-db` 首次调用不带确认，C 直接返回 `resultType: "input_required"` 并声明需要 `confirm`，全程没有保持任何长连接；client 带 `inputResponses: {confirm: "yes"}` 重试，**落在另一个实例 D 上依然成功**。中途上下文由 client 持有，这是 MRTR 与旧版“服务端 hold 住流等答案”的本质区别。
5. **B5**：未知方法返回标准 JSON-RPC `-32602`。旧 `-32002` 不再是协议错误——凡是按 `-32002` 做 `match` 的网关与重试代码，升级后会静默误判，这是迁移清单第一项。

```mermaid
sequenceDiagram
    %% 不变量：中途上下文由 client 持有，网关只需按头路由，重试可跨实例
    participant Client as Client
    participant GW as 网关（读头路由）
    participant C as 实例 C
    participant D as 实例 D
    Client->>GW: tools/call delete-db（无确认）
    GW->>C: 按 Mcp-Method/Mcp-Name 转发
    C-->>Client: input_required + needs[confirm]
    Note over Client: 持有中途上下文，无长连接
    Client->>GW: 重试 + inputResponses{confirm}
    GW->>D: 另一实例（无需粘性）
    D-->>Client: applied=true
```

> **图 2**：同一逻辑调用在 C 上被要求补充输入，在 D 上完成重试；网关始终不需要根据 session 选择实例。

## §5 迁移清单：三处必改，两处可缓

**必改：**

1. **错误码匹配**：`-32002` → `-32602`。搜全仓的 `-32002`，包括网关、重试中间件和可观测性告警规则。
2. **服务端主动请求**：`elicitation/create`、`sampling/createMessage`、`roots/list` 改走 MRTR 模式——服务端返回需要什么，client 重试时带上。Supabase 在发布评论里确认的正是这个场景：以前无状态 server 做不了“删库前向用户确认”，MRTR 之后可以了。
3. **网关粘性**：下线按 `Mcp-Session-Id` 的 sticky 规则与共享 session 存储，换成按 `Mcp-Method`/`Mcp-Name` 的头路由。传输无状态不等于业务无状态：仍需多轮上下文的，自己发显式 handle。

**可缓（12 个月 deprecation 窗口内）：** Roots、Sampling、Logging 照常工作但不建议新实现采用；旧 HTTP+SSE 传输同样进入一年 offramp；DCR 继续兼容，但新客户端应走 CIMD。

## §6 证据卡只覆盖控制流，不能外推到真实 SDK 与生产网关

| 字段 | 内容 |
| --- | --- |
| 问题 | 无状态核心是否真能去掉网关粘性，且多轮不丢语义？ |
| 环境 | Darwin arm64，Node v24.19.0，零依赖（`node:http`），见 `evidence/mcp-stateless-core/2026-09-13-local/environment.txt` |
| 输入 | 双实例旧版/新版各一对，7 个断言，单次运行（确定性逻辑，无随机） |
| 控制变量 | 同一调用分别走同实例/跨实例、旧协议/新协议，只有“状态放在哪”一个变量 |
| 原始输出 | `evidence/mcp-stateless-core/2026-09-13-local/run.out`（7 PASS） |
| 支持结论 | 传输会话是粘性的唯一根因；自描述请求 + 头路由 + MRTR 重试在控制流层面成立 |
| 不支持结论 | 真实 Tier-1 SDK（TS/Python/Go/C#）的迁移成本、多机部署、TLS/鉴权网关、百万级工具目录的缓存收益、供应商兼容性 |

> **表 2**：证据只覆盖本地原型的控制流正确性，真实 SDK 迁移成本、生产网关与跨供应商兼容性均未验证。

版本事实核对日期均为 2026-09-13，来自一手来源（见参考资料）。`ttlMs` 取值、确认文案与实例名均为原型教学参数，不是规范 mandated 值。

## §7 传输无状态、状态显式化，多轮语义回到模型看得见的地方

回到开头的问题：删掉握手和 session 之后，多轮请求去哪了？答案是**回到了看得见的地方**——短多轮由 client 持有上下文并发起 MRTR 重试，长任务由 Tasks 扩展显式轮询，业务连续性由 tool 颁发的 handle 显式传递。

网关第一次可以把 MCP 当成普通 HTTP 对待：按头路由、按头限流、缓存 list。

行动清单只有三行：搜 `-32002`，搜 `Mcp-Session-Id`，搜服务端主动下发（elicitation/sampling）。这三处清零，升级就完成了大半；剩下的 DCR→CIMD 与旧传输下线，可以在 12 个月窗口里从容处理。

---

## 总结与重点回溯

**核心设计法则：无状态核心不是消灭状态，而是把状态从传输层显式搬到应用层——协议只保证任意实例可处理自描述请求，多轮上下文与业务连续性必须由调用者用 MRTR、Tasks 或显式 handle 自己承担。**

MCP 2026-07-28 撕掉的只是“套路式握手”，不是“应用状态”。只要按下面这张表逐条核对，就能判断一次迁移是真的完成了语义搬家，还是只把 session 换了个名字藏起来：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 网关应只读 `Mcp-Method`/`Mcp-Name` 头路由 | 协议把方法与工具名放入头；旧客户端未自描述时需兼容层 | §1、§2 | 图 1、表 1 |
| 任意实例都可处理自描述请求 | 状态不再依赖实例本地 session 表 | §1、§3 | 表 1、`run.out` B1 |
| 多轮输入改由 client 发起 MRTR 重试 | 中途上下文由 client 持有，服务端只回 `input_required` | §1、§4 | 图 1、图 2、表 1 |
| list 结果顺序确定且可按 `ttlMs` 缓存 | 规范只规定携带缓存提示，具体 TTL 由 server 定 | §2、§4 | 表 1、`run.out` B3 |
| 长任务必须显式轮询并自持久化状态 | Tasks 扩展不会替 server 保存任务状态 | §2 | 表 1 |
| 错误处理应从 `-32002` 迁移到 `-32602` | 旧错误码不再表示协议会话缺失；旧匹配会静默误判 | §4、§5 | `run.out` B5 |
| 服务端主动请求改走 MRTR 模式 | elicitation/sampling/roots 不再是服务端直推流 | §5 | 表 1 |
| 登录与注册方式从 DCR 迁向 CIMD | 存在至少 12 个月 deprecation 窗口 | §2、§5 | 表 1 |
| 传输无状态不等于业务无状态 | 需要跨调用状态时仍须发显式 handle | §2、§7 | 表 1、表 2 |
| 本地断言不能外推为生产结论 | 未验证真实 SDK、多机、TLS/鉴权与供应商兼容性 | §6 | 表 2、`run.out` |

---

## 参考资料

- Model Context Protocol 官方博客：The 2026-07-28 Specification，<https://blog.modelcontextprotocol.io/posts/2026-07-28/>（2026-07-28 发布，2026-09-13 核对）
- MCP 2026-07-28 完整 changelog，<https://modelcontextprotocol.io/specification/2026-07-28/changelog>（2026-09-13 核对；SEP-2575/2567 删握手、SEP-2322 MRTR、SEP-2243 头路由、SEP-2549 list 缓存、SEP-2663 Tasks、SEP-2577 deprecations）
- MCP 2026-07-28 规范正文，<https://modelcontextprotocol.io/specification/2026-07-28>
- 前篇：MCP 协议与服务端网关工程原理解析，`/writing/ai-backend-06-mcp-protocol-engineering`（旧版有状态三步握手与 `HTTP+SSE` 网关上下文）
- 协议选型上下文：AI Agent 协议栈，`/writing/ai-agent-protocol-stack`
