---
title: "MCP 协议与服务端网关工程原理解析"
description: "解析 Model Context Protocol（MCP）的协议规范与网关工程实践：对比 M×N 到 M+N 的架构解耦，拆解 Tools、Resources、Prompts、Roots 四大原语与 JSON-RPC 2.0 报文，剖析 stdio 与 HTTP+SSE 双传输拓扑及向 Streamable HTTP 的演进，并给出 OpenAPI 反射、Higress mcp-bridge 协议翻译、Deferred Tool Loading、AgentLoopBreaker 死循环熔断与 FastMCP/TypeScript 生产实现。"
publishedAt: "2026-06-16"
updatedAt: "2026-12-07"
tags: ["AI后端工程", "MCP协议", "JSON-RPC", "Agent架构", "微服务", "SSE", "云原生"]
category: "AI后端工程"
series: "面向后端工程师的 AI 架构与工程实战"
draft: false
featured: true
mode: "system-deep-dive"
theme: "clean-slate"
deductive_exemption: false
---

# MCP 协议与服务端网关工程原理解析

**TL;DR：** 2016 年微软提出的 **LSP（Language Server Protocol）** 终结了“$M$ 个 IDE 需为 $N$ 种语言编写 $M \times N$ 个专用插件”的局面。2024 年末 Anthropic 发布的 **Model Context Protocol（MCP，模型上下文协议）** 在 AI Agent 领域复刻了这一模式，将网状胶水代码收敛为统一的客户端-服务端协议：

1. **四大原语契约**：将外部能力解耦为 **Tools**（有副作用的可执行操作）、**Resources**（URI 寻址的只读数据源）、**Prompts**（结构化交互模板）与 **Roots**（Client 反向声明的工作区边界）；
2. **双模传输拓扑**：本地使用 **stdio 管道**实现进程级低延迟隔离，云原生后端使用 **HTTP + SSE** 双通道（并可平滑演进至无状态 Streamable HTTP）；
3. **网关治理与上下文保护**：通过 **OpenAPI 动态反射**与 **Higress `mcp-bridge`** 翻译协议，结合 **Tool Vector Index** 与 **Deferred Tool Loading** 保护 KV Cache 前缀稳定，并以参数值归一化指纹的 `AgentLoopBreaker` 熔断死循环。

## 前言

在 MCP 出现之前，每接入一个模型客户端，企业都要为既有的数据库、工单、CI/CD 与内部 RPC 重写一遍专属 SDK。客户端与工具数量同时增长时，集成成本按乘积膨胀，任何一次接口微调都会引发所有 Host 的全量回归。

MCP 把这条乘积关系压成加法：Client 实现一次协议，Server 暴露一次能力，双方通过 JSON-RPC 2.0 与统一原语契约对接。但协议只解决“怎么连”，不解决“连上之后如何治理”——工具 Schema 挤爆上下文、网关翻译引入新故障面、Agent 重试震荡烧穿预算，这些才是生产落地的真正分水岭。

> **核心命题卡**
> - **核心问题**：如何在不重写既有微服务的前提下，把 $M$ 个 Agent Host 与 $N$ 个企业能力用一套协议解耦，并在网关层同时守住上下文预算、KV Cache 前缀稳定与工具调用安全边界？
> - **核心判断**：MCP 的价值不在“多了一个协议”，而在把集成复杂度从 $O(M \times N)$ 降为 $O(M + N)$；真正决定生产可用性的是传输拓扑、原语契约与网关治理三者的耦合边界，而不是 SDK 本身。
> - **适用边界**：适用于需要跨 Host 复用工具、资源与提示词模板的企业 Agent 接入；单 Host 内部函数调用、无跨端复用需求且工具集稳定的场景，引入 MCP 只会增加一层协议开销。
> - **跳读索引**：解耦动因 → §1；原语与报文 → §2；传输拓扑 → §3；握手状态机 → §4；网关治理 → §5；生产实现 → §6；安全边界 → §7；选型回溯 → 总结。

> [!NOTE] 架构定位
> 本文属于 **《面向后端工程师的 AI 架构与工程实战》** 系列核心篇目（第一层：协议接入与流式传输层）。全景架构蓝图详见专栏总纲：[《面向后端工程师的 AI 架构总纲：破除无头苍蝇困境的五层生产级心智模型》](/writing/ai-backend-00-architecture-blueprint)。

---

## §1 为什么 M×N 胶水必然坍塌：MCP 把集成成本从乘积压成加法

### 1.1 每新增一个 Host，所有工具都要重写一遍专属 SDK

在 MCP 诞生之前，企业后端接入大模型 Agent 面临严重的网状耦合。每增加一个模型客户端（如 Cursor、Claude Desktop 或自研 Agent 平台），就必须把既有的数据库、工单系统、CI/CD 与内部 RPC 用该客户端的专属 SDK 重新包装一遍。

只要微服务接口参数发生微调，所有 Agent 框架的胶水代码都必须同步重写并回归测试。

### 1.2 星型总线让服务端只实现一次，Host 即可即插即用

MCP 借鉴了微软 LSP 的星型拓扑架构思想，通过标准通信中枢将 $O(M \times N)$ 的网状耦合降维为 $O(M + N)$ 的正交架构：

![图 1 · 传统 M×N 网状胶水 vs MCP 统一上下文总线](../../../public/images/mcp-star-bus-vs-point-to-point-coupling.svg)

> **图 1**：MCP 用星型总线把 Host、Client、Server 的职责切开，把 M×N 的专用胶水收敛为 M+N 的标准协议。

企业后端微服务只需实现一次 MCP Server 标准规范，即可被所有兼容 MCP 的 Host（如桌面客户端、IDE 或企业 Agent 网关）即插即用。其中 **Host** 持有 LLM 主循环与用户授权界面，**Client** 维护长连接与能力协商，**Server** 专注暴露领域能力且不感知具体大模型。

---

## §2 四大原语划清了能力边界：写操作、只读数据、工作流模板与客户端根目录

MCP 将外部世界向模型注入上下文与执行能力的行为，形式化抽象为四大第一等原语（First-Class Primitives）：

| 协议原语 | 访问特征 | 典型 URI / 标识 | 物理语义与服务端行为 |
| :--- | :--- | :--- | :--- |
| **Tools** | **可执行写操作** | `create_order_refund`<br/>`execute_query` | 模型主动发起的计算与业务操作，具备副作用，受 JSON Schema 契约与人工审批（HITL）保护。 |
| **Resources** | **只读上下文** | `orders://{id}/summary`<br/>`postgres://db/schema` | 类似 REST GET。基于标准 URI 寻址只读数据切片（日志、Schema、配置），支持 `resources/subscribe` 订阅变更。 |
| **Prompts** | **动态工作流模板** | `customer_complaint_workflow` | 服务端预置的结构化提示词模板，支持参数插值，引导大模型按合规 SOP 编排工具。 |
| **Roots** | **客户端边界定义** | `file:///Users/dev/workspace` | **由 Client 反向向 Server 声明**。定义 Server 允许访问的文件系统根目录边界，配合 `../` 路径穿越校验限制访问范围。 |

> **表 1**：四大原语按“是否产生副作用 / 数据由谁寻址”划出清晰边界，Roots 是唯一由 Client 反向声明的原语。

![图 2 · MCP 三大核心原语契约与交互时序闭环](../../../public/images/mcp-three-primitives-and-lifecycle-sequence.svg)

> **图 2**：Tools、Resources、Prompts 的生命周期都围绕 JSON-RPC 请求-响应闭环展开，差别在于副作用与调用发起方。

### 2.1 报文实例暴露了原语的真实分工：读取走 resources，执行走 tools

客户端通过 `resources/read` 读取只读资源，服务端返回带 `mimeType` 的内容切片：

```json
// Client 请求读取数据库 Schema 资源
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "resources/read",
  "params": {
    "uri": "postgres://prod-db/public/users/schema"
  }
}
```

```json
// Server 返回只读资源内容
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "contents": [
      {
        "uri": "postgres://prod-db/public/users/schema",
        "mimeType": "application/json",
        "text": "{\"columns\": [{\"name\": \"id\", \"type\": \"uuid\"}, {\"name\": \"email\", \"type\": \"varchar\"}]}"
      }
    ]
  }
}
```

客户端通过 `tools/list` 枚举可用工具，服务端返回包含严格 `inputSchema` 的工具定义：

```json
// Client 列举服务端工具
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/list"
}
```

```json
// Server 返回工具清单与参数 Schema
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "tools": [
      {
        "name": "execute_query",
        "description": "在生产数据库上执行只读 SQL 查询",
        "inputSchema": {
          "type": "object",
          "properties": {
            "query": { "type": "string", "description": "SQL 查询语句" },
            "timeout_ms": { "type": "integer", "default": 5000 }
          },
          "required": ["query"]
        }
      }
    ]
  }
}
```

---

## §3 传输拓扑决定了部署边界：stdio 换进程隔离，HTTP+SSE 换云原生弹性

MCP 2024-11-05 规范定义了两种标准传输载体（Transports），工程落地时需根据部署边界选择。

### 3.1 stdio 把 Server 降为子进程，用管道换掉网络攻击面

用于本地桌面或 CLI 环境。Host 进程通过操作系统派生（Fork/Exec）MCP Server 子进程，双方通过标准输入输出流（`stdin`/`stdout`）进行低延迟的进程管道 IPC，无需监听本地网络端口，天然具备单租户进程隔离。

### 3.2 HTTP+SSE 把长连接拆成上下行双通道，代价是会话粘性

在云原生生产环境中，MCP Server 通常作为独立容器运行在 Kubernetes 集群内。在 MCP 2024-11-05 传输合同中，客户端通过 `GET /sse` 建立下行推流长连接，后续所有 RPC 请求通过 `POST /messages?sessionId=...` 发送，服务端异步将结果推入 SSE 流中返回。

![图 3 · MCP 本地 stdio 管道 vs 云原生 SSE/HTTP 远程传输](../../../public/images/mcp-stdio-vs-sse-dual-transport-topology.svg)

> **图 3**：stdio 把传输压缩为进程管道，HTTP+SSE 把上下行拆成两个 HTTP 通道，二者对应完全不同的部署与故障模型。

#### 双通道权衡：上行 POST、下行 SSE 与无状态演进
- **为什么上行用 POST，下行用 SSE？**：纯单向 HTTP 无法主动推送资源变更或长任务进度，而 WebSocket 在企业 WAF 与 CDN 边缘穿透时阻力较大；SSE 基于标准 HTTP GET，天然穿透防火墙，上行 POST 契合负载均衡。
- **分布式 Session 路由挑战**：若 K8s 中部署了多个 MCP Server Pod，客户端的 `POST /messages` 必须命中此前建立 `GET /sse` 连接的**同一个 Pod**，网关层必须按 `sessionId` 做一致性哈希路由或引入 Redis Pub/Sub 广播总线。
- **向无状态 Streamable HTTP 演进**：上述 `HTTP + SSE` 与有状态 `sessionId` 属于 MCP 2024-11-05 合同。关于新版协议如何移除 `initialize` 握手与传输级粘性、改用按头路由与 MRTR 无状态重试，详见 [《MCP 2026-07-28 无状态核心：删掉握手和 session 之后，多轮请求去哪了》](/writing/llm-09-mcp-stateless-core)。

---

## §4 握手不是形式：能力协商未完成前，任何工具调用都必须被拒绝

MCP 协议的通信帧完全遵循 **JSON-RPC 2.0 规范**。在有状态连接模式下，客户端与服务端必须严格按照三步握手完成能力对齐，未完成握手前 Server 应拒绝所有业务工具调用。

### 4.1 三步握手把双方能力集锁定为后续调用的契约

1. **Step 1 (`initialize`)**：Client 发送协议版本与自身支持的能力集（如 `roots` 变更通知）；
2. **Step 2 (Response)**：Server 返回自身协议版本与支持的服务端原语（`tools`、`resources`、`prompts`、`logging`）；
3. **Step 3 (`notifications/initialized`)**：Client 发送确认通知（Notification，无 `id` 字段），标志握手彻底完成。

![图 4 · MCP 握手协议时序与全生命周期状态机](../../../public/images/mcp-handshake-negotiation-state-machine.svg)

> **图 4**：握手把版本、能力集与通知机制锁定后才进入业务态，未完成 initialize 的调用应被服务端直接拒绝。

### 4.2 progressToken 把长任务从超时黑洞变成可观测的带外通知

当工具执行耗时较长（如导出十万行报表或构建镜像）时，上游网关容易触发 504 超时。MCP 引入了基于 `progressToken` 的带外通知机制：

```json
// Client 发起调用时在 _meta 中携带 progressToken
{
  "jsonrpc": "2.0",
  "id": 42,
  "method": "tools/call",
  "params": {
    "name": "export_large_report",
    "arguments": { "year": 2026 },
    "_meta": { "progressToken": "token-xyz-10086" }
  }
}
```

```json
// Server 在执行过程中异步推送多条进度通知 (Notification)
{
  "jsonrpc": "2.0",
  "method": "notifications/progress",
  "params": {
    "progressToken": "token-xyz-10086",
    "progress": 35,
    "total": 100
  }
}
```

前端界面可依据该通知实时渲染进度条，同时保持长连接活跃。

---

## §5 网关才是生产分水岭：协议翻译、上下文预算与死循环熔断都在这一层收口

在大型企业中，既不可能让数百个微服务团队用 MCP SDK 重写现有接口，也不能把上百个工具的全量 Schema 直接塞进大模型的上下文窗口。这需要网关层承担协议适配、按需路由与运行保护职责。

### 5.1 OpenAPI 反射与 Wasm 桥接把存量 REST 资产零改造接入 MCP

工业界常见的两种落地方案是**外置 OpenAPI 反射网关**与**网关内嵌 Wasm 桥接**：

![图 5 · OpenAPI-to-MCP 智能转换网关架构拓扑](../../../public/images/mcp-openapi-reflection-gateway.svg)

> **图 5**：OpenAPI 反射网关把存量 REST 接口翻译成 MCP 工具，Wasm 桥接则在网关内存中完成双向协议映射。

以阿里巴巴开源网关 **Higress** 的 `mcp-bridge` Wasm 插件为例，网关作为统一 **MCP Proxy** 承担两项核心职责：
- **双向协议翻译**：大模型输出的是 OpenAI 风格的 `tool_calls` JSON，而后端 MCP Server 遵循 JSON-RPC 2.0（`tools/list`、`tools/call`）。网关在 Wasm 内存中完成两种格式的双向映射，并对外部工具强制加上命名空间前缀（如 `mcp_<server>_<tool>`）避免重名冲突。
- **长连接池与元数据缓存**：网关通过 SSE 或 Stdio 与后端 MCP Server 保持长连接并定期缓存工具清单，避免每次推理请求都产生握手与发现跳步。

### 5.2 全量注入会同时烧掉 Token 与 KV Cache，按需加载才是默认解

当企业接入数十个 MCP Server 暴露上百个工具时，若按平均每个工具 Schema 占用数百 Token 计算，全量注入一次就会吞掉数万 Token 上下文。更致命的是，**任何 Server 的增删改都会改变工具 Schema 前缀哈希，导致大模型推理侧的 KV Cache（Prompt Cache）全量失效**。

生产环境通常采用两类互补策略：
1. **Tool Vector Index（两阶段语义检索路由）**：网关对全部工具的描述建立轻量向量索引；收到用户 Query 后先通过余弦相似度召回 Top-K 最相关工具，仅将命中工具的 Schema 注入上下文。
2. **Deferred Tool Loading（延迟按需加载）**：在 System Prompt 中仅固定保留工具的“名称与单行简述”以锁定 KV Cache 前缀；只有当模型明确决定调用某个工具时，才在下一轮请求中动态加载该工具的完整 `inputSchema`。

### 5.3 只有参数值指纹能拦住慢速震荡，参数名哈希会误杀正常批处理

在 ReAct 循环中，工具报错时 Agent 会尝试换参数重试。若缺乏硬拦截，模型极易陷入 `git_pull`（报错）$\to$ `git_status` $\to$ `git_pull` 的周期性震荡死循环，不仅耗尽 Token 预算，还会持续冲击下游系统。

传统 QPS 限流无法拦截间隔数秒的慢速循环，网关必须在会话维度对工具调用做滑动窗口指纹识别。**实现时必须对归一化后的参数键值做哈希**（剔除 `request_id`、`timestamp` 等易变字段），绝不能只哈希参数名列表 `args_keys`——否则连续读取不同文件 `read_file(path="a")` $\to$ `read_file(path="b")` $\to$ `read_file(path="c")` 会被误判为死循环而误杀。

```python
import hashlib
import json
from typing import Any, Dict, List, Set, Tuple

class AgentLoopBreaker:
    """基于归一化参数值指纹的 Agent 工具调用死循环熔断器"""

    # 过滤每次调用都会变化的追踪字段，避免干扰等价调用判定
    VOLATILE_KEYS: Set[str] = {"request_id", "trace_id", "timestamp", "nonce"}

    def __init__(self, max_history_len: int = 16):
        self.history: List[str] = []
        self.max_history_len = max_history_len

    def _normalize_args(self, args: Dict[str, Any]) -> Dict[str, Any]:
        # 剔除易变噪声字段并按 key 稳定排序，保留真实参数值参与哈希
        return {
            k: args[k]
            for k in sorted(args.keys())
            if k not in self.VOLATILE_KEYS
        }

    def _fingerprint_call(self, tool_name: str, args: Dict[str, Any]) -> str:
        # 使用规范化 JSON 序列化，确保不同参数值生成不同指纹，防止误杀正常批处理
        normalized = self._normalize_args(args)
        payload = json.dumps(
            {"tool": tool_name, "args": normalized},
            sort_keys=True,
            ensure_ascii=False,
            default=str,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:12]

    def record_and_evaluate(self, tool_name: str, args: Dict[str, Any]) -> Tuple[bool, str]:
        fp = self._fingerprint_call(tool_name, args)
        self.history.append(fp)
        if len(self.history) > self.max_history_len:
            self.history.pop(0)

        n = len(self.history)

        # 1. 检测连续单步重复: A -> A -> A
        if n >= 3 and self.history[-1] == self.history[-2] == self.history[-3]:
            return True, "MONO_STEP_DEAD_LOOP"

        # 2. 检测双步交替震荡: A -> B -> A -> B
        if n >= 4 and self.history[-1] == self.history[-3] and self.history[-2] == self.history[-4]:
            return True, "DUAL_STEP_OSCILLATION"

        # 3. 检测三步周期循环: A -> B -> C -> A -> B -> C
        if n >= 6 and self.history[-3:] == self.history[-6:-3]:
            return True, "TRIPLE_CYCLE_DEAD_LOOP"

        return False, "HEALTHY"

    def inject_circuit_break_response(self, error_type: str) -> Dict[str, str]:
        # 熔断触发时向模型注入系统干预帧，强行终止无效重试
        return {
            "role": "tool",
            "content": (
                f"[SYSTEM FUSE BROKEN]: 检测到工具执行陷入震荡死循环 ({error_type})。"
                "网关已强制切断后续执行。请停止重试该工具，直接向用户说明失败原因与替代方案。"
            ),
        }
```

---

## §6 生产实现要同时守住服务端契约与客户端进程健康

### 6.1 FastMCP 用类型模型与异步 Context 把原语注册收敛为声明式代码

以下代码演示了一个完整的订单微服务 MCP Server，涵盖 Pydantic 强类型校验、只读 `Resource`、引导 `Prompt` 与异步进度通知：

```python
import asyncio
from typing import Any, Dict
from mcp.server.fastmcp import Context, FastMCP
from pydantic import BaseModel, Field

# 1. 实例化 FastMCP 服务容器
mcp = FastMCP(
    name="enterprise-order-mcp",
    version="1.0.0",
    description="企业核心订单微服务标准 MCP 服务端",
)

# 2. 定义强类型约束的 Tool 入参模型（自动导出 JSON Schema）
class CreateRefundArgs(BaseModel):
    order_id: str = Field(..., description="订单唯一标识 ID (如 ORD-2026-X891)")
    amount_cents: int = Field(..., gt=0, description="退款金额，单位为分")
    reason: str = Field(..., min_length=5, description="退款申请原因说明")
    notify_user: bool = Field(default=True, description="是否自动发送退款短信通知")

# 3. 注册业务 Tool：使用 await ctx.info 与 report_progress 输出异步进度
@mcp.tool(
    name="create_order_refund",
    description="向企业退款中枢发起一笔售后退款申请，包含鉴权核验与事务提交",
)
async def create_order_refund(args: CreateRefundArgs, ctx: Context) -> Dict[str, Any]:
    # FastMCP Context.info 为异步协程，必须显式 await
    await ctx.info(f"收到退款申请: OrderID={args.order_id}, 金额={args.amount_cents}分")

    # 阶段 1: 模拟风控审计并上报进度
    await ctx.report_progress(progress=25, total=100)
    await asyncio.sleep(0.5)

    # 阶段 2: 模拟核心账户划扣
    await ctx.report_progress(progress=60, total=100)
    await asyncio.sleep(0.5)

    # 阶段 3: 模拟事务落库
    await ctx.report_progress(progress=90, total=100)
    await asyncio.sleep(0.3)

    await ctx.report_progress(progress=100, total=100)
    return {
        "status": "APPROVED",
        "refund_id": f"REF-{args.order_id[-4:]}-888",
        "message": f"成功为订单 {args.order_id} 办理退款 {args.amount_cents / 100:.2f} 元",
    }

# 4. 注册只读资源 Resource：按 URI 寻址订单快照，无写副作用
@mcp.resource("orders://{order_id}/summary")
async def get_order_summary(order_id: str) -> str:
    return (
        f"--- 订单快照 [ID: {order_id}] ---\n"
        "商品名称: 4K 144Hz 显示器 | 实付金额: 1999.00 元 | 发货状态: 已妥投"
    )

# 5. 注册合规提示词模板 Prompt
@mcp.prompt(name="customer_complaint_workflow")
def customer_complaint_workflow(user_tier: str) -> str:
    return (
        f"当前用户等级为 [{user_tier}]。执行退款前请先读取 orders://{{order_id}}/summary，"
        "核验售后时效后向用户二次确认金额，再调用 create_order_refund。"
    )

if __name__ == "__main__":
    # 支持 stdio 本地管道或 sse 远程服务模式启动
    mcp.run(transport="sse", port=8080)
```

### 6.2 stdio 客户端必须处理超时、崩溃与 stderr，否则 pending 请求会永久悬空

Host 侧接入本地 `stdio` MCP Server 时，必须严格遵守三步握手协议（`initialize` $\to$ `notifications/initialized`），并处理子进程异常退出、请求超时与 `stderr` 日志消费，避免 `pendingRequests` 内存泄漏：

```ts
import { ChildProcess, spawn } from "node:child_process";
import * as readline from "node:readline";

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: any;
  error?: { code: number; message: string };
}

export class MinimalMcpStdioClient {
  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<
    number | string,
    { resolve: (val: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(command: string, args: string[], env: Record<string, string> = {}) {
    this.child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });

    // 1. 消费 stderr，防止子进程日志写满管道缓冲区导致阻塞
    this.child.stderr?.on("data", (chunk) => {
      console.debug(`[MCP stderr] ${chunk.toString().trim()}`);
    });

    // 2. 监听 stdout 逐行解析 JSON-RPC 2.0 响应
    const rl = readline.createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg: JsonRpcMessage = JSON.parse(trimmed);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`MCP Error ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } catch {
        // 忽略非 JSON 调试输出
      }
    });

    // 3. 子进程启动失败或崩溃时立即清理所有挂起请求，防止 Promise 永久悬空
    const rejectAll = (reason: string) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
    };
    this.child.on("error", (err) => rejectAll(`MCP spawn error: ${err.message}`));
    this.child.on("exit", (code, signal) =>
      rejectAll(`MCP process exited (code=${code}, signal=${signal})`)
    );
  }

  public request(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<any> {
    const id = this.nextId++;
    const payload: JsonRpcMessage = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin?.write(JSON.stringify(payload) + "\n");
    });
  }

  public notify(method: string, params: Record<string, unknown> = {}): void {
    // Notification 不携带 id，不等待响应
    const payload: JsonRpcMessage = { jsonrpc: "2.0", method, params };
    this.child.stdin?.write(JSON.stringify(payload) + "\n");
  }

  public async connect(): Promise<void> {
    // 严格遵守两阶段握手：initialize -> notifications/initialized
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "minimal-mcp-client", version: "1.0.0" },
    });
    this.notify("notifications/initialized");
  }

  public close(): void {
    this.child.kill("SIGTERM");
  }
}
```

在生产 Host 中，还需为托管的子进程配置心跳探针与指数退避拉起策略，确保单个 MCP Server 崩溃后能自动恢复：

![图 6 · MCP Server 健康检查与崩溃自动拉起自愈模型](../../../public/images/pi-mcp-server-health-monitoring-lifecycle.svg)

> **图 6**：生产 Host 用健康探针与指数退避拉起托管 Server，把单点崩溃收敛为可自愈的进程生命周期。

---

## §7 工具一旦有副作用，安全边界就必须前移到审批与网络层

企业内网接入 MCP Server 后，大模型拥有了调用内部系统的实际权限。若缺乏安全围栏，Prompt 注入或恶意第三方工具描述将直接转化为未授权越权操作。

### 7.1 写操作必须经 HITL 拦截，只读数据源只给最小权限账号

对于具备写副作用或破坏性的 Tool（如退款、删库、变更权限），MCP Client 必须在执行前拦截并触发人工确认：

![图 7 · 人机协同确认环（Human-in-the-Loop Confirmation）与安全拦截](../../../public/images/mcp-human-in-the-loop-approval.svg)

> **图 7**：HITL 把有副作用的工具调用截停在执行前，审批结果与只读隔离共同构成最小权限闭环。

同时，对于 `resources/read` 返回的外部不可信文本，应使用边界标签（如 `<untrusted_content_boundary>`）包裹以隔离指令与数据，并为只读数据源分配最小权限的 `SELECT ONLY` 账号。

### 7.2 第三方 Server 的投毒、影子工具与 SSRF 要在网关统一封堵

当网关或 Agent 接入第三方开源 MCP Server 时，除上述基础隔离外，还必须防范 **Tool Poisoning（工具描述投毒）**、**Tool Shadowing（影子工具劫持）** 与 **Confused Deputy（混淆代理 SSRF）**。

其中网络层必须执行三重 SSRF 拦截：协议白名单（仅允许 `http/https`）、DNS 解析校验（阻断私网与 `169.254.169.254` 元数据地址）以及 Socket 钉死已校验 IP 与重定向次数限制。完整的供应链攻防原理、污点追踪与 `gVisor` 沙箱方案，详见专篇：[《MCP 工具投毒与特权劫持攻防原理解析》](/writing/llm-sec-02-mcp-tool-poisoning-privilege-hijacking)。

---

## 总结与重点回溯

| 评估维度 | 传统私有 Tool 胶水代码 | 现代云原生 MCP 规范 |
| :--- | :--- | :--- |
| **生态互通性** | 针对不同 Agent 框架反复重写（$O(M \times N)$） | **一次实现，跨宿主通用（$O(M + N)$）** |
| **原语语义** | Tool、Context、Prompt 混为一谈 | **严格拆分为 Tools、Resources、Prompts、Roots 四原语** |
| **传输与演进** | 局限于进程内调用或私有 HTTP | **支持 stdio、HTTP+SSE 与无状态 Streamable HTTP** |
| **上下文与成本** | 全量注入易膨胀且破坏 KV Cache | **Tool Vector Index + Deferred Tool Loading 按需加载** |
| **异常与安全** | 缺乏统一循环熔断与权限边界 | **参数值指纹熔断 + HITL 审批 + Roots/沙箱隔离** |

> **表 2**：传统私有胶水与 MCP 规范的差异不在功能清单，而在集成复杂度、上下文成本与安全边界的承载位置。

**核心设计法则：MCP 把集成成本从 $O(M \times N)$ 压到 $O(M + N)$，但协议只负责“连得上”；真正决定生产成败的，是网关是否同时管住了上下文预算、KV Cache 前缀、审批边界与死循环。**

协议规范会继续演进，传输会从有状态 SSE 走向无状态 Streamable HTTP，但判据不变：先问这项能力是否有副作用、由谁寻址、失败时谁来兜底，再决定它应该落在 Tools、Resources 还是 Prompts。下表把全文的工程判据压成可反查的索引。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 协议解耦只解决连接，不解决治理 | Host 与 Server 跨团队复用时成立；单 Host 内部函数调用引入 MCP 只是多一层开销 | §1 | 图 1、表 2 |
| 四大原语按副作用与寻址方式分工 | Tools 有副作用须审批；Resources 只读；Prompts 是模板；Roots 由 Client 声明 | §2 | 表 1、图 2 |
| stdio 与 HTTP+SSE 对应不同部署边界 | 本地单租户用 stdio；云原生多 Pod 用 HTTP+SSE 并处理会话粘性 | §3 | 图 3 |
| 握手未完成前必须拒绝业务调用 | 有状态连接模式下成立；无状态 Streamable HTTP 走另一套契约 | §4 | 图 4 |
| 全量工具注入会破坏 KV Cache 前缀 | 工具集大且频繁变更时成立；工具极少且稳定时收益有限 | §5 | 图 5 |
| 死循环熔断必须哈希归一化参数值 | 仅哈希参数名会误杀 `read_file` 等正常批处理 | §5.3 | §5.3 代码块 |
| 写操作必须经 HITL 与最小权限隔离 | 有副作用或破坏性的 Tool 必须拦截；纯只读查询可降级为审计 | §7 | 图 7 |
| 第三方 Server 必须做供应链与 SSRF 封堵 | 接入外部开源 Server 时成立；完全受信的内部 Server 可降低等级 | §7.2 | 正文 §7.2 |

> **表 3**：全文核心工程判据、成立前提与对应证据位置，供跳读反查。

---

## 参考资料与规范出处

1. **Anthropic Official**: *Model Context Protocol (MCP) Specification*, 2024. <https://modelcontextprotocol.io/>
2. **JSON-RPC Working Group**: *JSON-RPC 2.0 Specification*, 2010. <https://www.jsonrpc.org/specification>
3. **Microsoft LSP Team**: *Language Server Protocol (LSP) Specification*, 2016–2024.
4. **WHATWG**: *HTML Living Standard — Server-Sent Events (SSE)*. <https://html.spec.whatwg.org/multipage/server-sent-events.html>
5. **OpenAPI Initiative**: *OpenAPI Specification v3.1.0*, Linux Foundation.
6. **Alibaba Cloud & CNCF**: *Higress MCP Bridge Architecture & Wasm Plugin Design*, 2024.
