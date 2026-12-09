---
title: "DeepSeek Harness 架构解密（六）手把手编写自定义插件与 MCP 协议深度融合"
description: "DeepSeek Harness (dsh) 生产实战指南：从零构建符合 Cordis 微内核规范的生产级插件、动态注册强类型工具与 HTTP 路由、桥接 Model Context Protocol (MCP) 协议生态、以及构建父子多 Agent 协作体系。"
publishedAt: "2026-08-24"
tags: ["DeepSeek", "Agent", "插件开发", "MCP", "实战教程"]
draft: false
featured: false
series: "DeepSeek DSH 架构全解"
---

**TL;DR：** 前五篇拆解了 `dsh` 的微内核、状态机、事件日志、能力缝隙与流式压缩；本篇落到工程实现：用 Cordis 的 `apply` 契约编写一个可回滚的 Git 分析插件，经 MCP 网关桥接外部工具生态，并用 SessionHeader 中的 `delegationDepth` 约束父子 Agent 递归。

## 前言

插件体系的难点不在能否注册工具，而在副作用能否随作用域完整回收。插件一旦直接持有子进程、路由或事件监听器，停用与热更新就会留下不可见的残留；MCP 又把这种不确定性延伸到外部进程与远程 Schema。

本文用一个可回滚的 Git 分析插件作为样板，依次验证注册边界、作用域隔离、MCP 转译与子 Agent 递归预算，最后给出五条可迁移判据。

> **核心命题卡**
> - **核心问题**：插件如何在扩展内核能力的同时保证所有副作用可回收，并把外部 MCP 工具纳入同一契约。
> - **核心判断**：把配置、工具、路由与监听器全部收敛到 `apply` 作用域，由 Cordis 统一注册与注销；MCP 只做协议转译，不引入第二套生命周期。
> - **适用边界**：结论基于 `dsh` 的 Cordis 微内核与 `packages/mcp`、`packages/subagent` 的公开实现；不同版本的 Schema 与默认值需按源码复核。
> - **跳读索引**：插件契约 → §1；作用域隔离 → §2；MCP 桥接 → §3；子 Agent 防线 → §4；判据回溯 → 文末。

![手把手编写自定义插件与 MCP 协议深度融合：连接 GitHub、Postgres 与企业私有系统](../../../public/images/dsh-mcp-plugin-development-integration.svg)

> **图 1**：插件、MCP 网关与外部服务共享同一条运行时注册总线，生命周期由作用域统一管理。

## §1 apply 是唯一注册边界，插件不得在作用域外持有副作用

在 `dsh` 的“一切皆插件”设计中，扩展功能不需要继承沉重的抽象基类，只需要导出一个标准的 `apply` 函数。配置、工具、路由与监听器都在同一个作用域内声明。

### 1.1 Git 分支分析与冲突探测插件的四项契约

假设我们要为一个自动化研发 Agent 编写一个 Git 分析插件：

1. 声明可视化配置项（主分支名、是否自动 fetch）；
2. 注册大模型可调用的 `analyze_git_conflicts` 工具，带有精确的 TypeBox JSON Schema；
3. 注册内部管理 Web 路由供前端控制台探测状态；
4. 监听 `agent/turn-stopping` 事件记录审计日志。

```ts
// packages/plugins/git-analyzer/src/index.ts
import { Context, Schema } from 'cordis';
import { Type, type Static } from '@sinclair/typebox';

// 1. 定义插件配置契约 (供 cordis.yml 解析与 Web UI 可视化配置)
// 不变量：Schema 默认值与运行时回退链保持一致，缺省路径不得产生 undefined 分支。
export interface Config {
  defaultBranch?: string;
  enableAutoFetch?: boolean;
  timeoutMs?: number;
}

export const Config: Schema<Config> = Schema.object({
  defaultBranch: Schema.string().default('main').description('默认基准主分支名称'),
  enableAutoFetch: Schema.boolean().default(true).description('是否在分析前自动 fetch 远程分支'),
  timeoutMs: Schema.number().default(10000).description('Git 命令执行超时时间 (毫秒)'),
});

// 2. 工具输入参数 Schema (双向契约: 既导出 JSONSchema 给大模型，又导出静态类型给 TS)
const AnalyzeGitConflictsParams = Type.Object({
  targetBranch: Type.Optional(Type.String({ description: '目标对比分支，默认使用主分支' })),
  includeUntracked: Type.Optional(Type.Boolean({ description: '是否检测未跟踪的新增文件' })),
});

type AnalyzeGitConflictsInput = Static<typeof AnalyzeGitConflictsParams>;

// 3. 插件实现入口
export function apply(ctx: Context, config: Config) {
  // A. 向系统注册具备强类型的 Tool
  // 不变量：工具名在全局注册表中唯一，重复注册由当前作用域回滚覆盖。
  ctx.tools.registerTool({
    name: 'analyze_git_conflicts',
    description: '分析当前工作区与目标分支之间的文件修改差异与潜在合并冲突',
    parameters: AnalyzeGitConflictsParams,
    // 运行时执行器：面向 ctx.subprocess Seam 编程，天然支持沙箱与远端环境
    execute: async (args: AnalyzeGitConflictsInput, toolCtx) => {
      const branch = args.targetBranch || config.defaultBranch || 'main';

      // 不变量：所有外部命令经 ctx.subprocess.run 执行，插件不直接触碰宿主进程。
      if (config.enableAutoFetch) {
        await ctx.subprocess.run('git', ['fetch', 'origin', branch], {
          cwd: toolCtx.workspacePath,
          timeout: config.timeoutMs,
        });
      }

      const diffResult = await ctx.subprocess.run(
        'git',
        ['diff', '--name-status', `origin/${branch}...HEAD`],
        {
          cwd: toolCtx.workspacePath,
          timeout: config.timeoutMs,
        }
      );

      return {
        baseBranch: branch,
        hasConflicts: diffResult.exitCode !== 0,
        changedFiles: diffResult.stdout.trim().split('\n').filter(Boolean),
      };
    },
  });

  // B. 注册 Web API 路由 (若当前 Profile 启用了 Web Server)
  // 不变量：Web 路由只在 ctx.web 存在时注册，缺失时插件仍可加载。
  if (ctx.web) {
    ctx.web.get('/api/git-analyzer/status', async (req, reply) => {
      return {
        enabled: true,
        defaultBranch: config.defaultBranch,
        autoFetch: config.enableAutoFetch,
      };
    });
  }

  // C. 监听生命周期事件实施审计
  // 不变量：事件监听器与插件作用域同生共死，停用后不得残留。
  ctx.on('agent/turn-stopping', (agent) => {
    ctx.logger.info(`[GitAnalyzer] Session ${agent.sessionId} finished turn.`);
  });
}
```

### 1.2 零侵入与可逆回滚如何构成插件质量底线

- **零侵入与强内聚**：所有的功能都在 `apply` 函数内闭环声明；
- **面向能力缝隙（Seam）编程**：命令执行调用 `ctx.subprocess.run`，无论底层是本地 macOS 还是 Linux Bubblewrap 沙箱，插件逻辑完全一致；
- **可逆副作用（Reversible Effects）**：作用域销毁时，Cordis 会一次性注销该工具、移除 `/api/git-analyzer/status` 路由并解绑事件监听器，不留下内存残留。

## §2 全局工具与局部工具必须按作用域隔离，否则会话销毁会留下权限残留

在多智能体系统或多租户场景下，不同会话往往需要差异化的能力集。例如普通问答 Agent 只能使用只读搜索工具，而运维 Agent 拥有完整终端执行权限。

`dsh` 利用 Cordis 的分层上下文提供**作用域隔离（Scoped Context）**机制：

```ts
// 不变量：全局工具对所有 Session 可见，私有工具只绑定单个 agent.scope。
// 1. 全局 Context 注册：全平台所有 Session 共享
ctx.tools.registerTool(globalDocumentationSearchTool);

// 2. 局部 Agent 作用域注册：仅绑定在特定会话实例上
agent.scope.tools.registerTool(privateSessionScratchpadTool);
```

当特定 Agent 会话销毁时，`agent.scope` 会执行局部回滚，私有工具从内存中销毁，而全局工具保持稳定运行。

## §3 MCP 只做协议转译，外部工具必须纳入同一套生命周期

Model Context Protocol（MCP）是由 Anthropic 主导的开源标准，用于统一 AI 应用与外部数据源（如 GitHub、PostgreSQL、Linear、Brave Search）之间的通信。

`dsh` 在 `packages/mcp` 中内置了原生的 MCP 网关驱动。

![DSH 模型上下文协议 (MCP) 架构：MCP Host -> Client -> Server 协议总线](../../../public/images/dsh-mcp-model-context-protocol-architecture.svg)

> **图 2**：MCP Host、Client 与 Server 三层通过协议总线解耦，Host 侧不感知具体传输实现。

```mermaid
flowchart LR
    %% 不变量：MCP 网关只做协议转译，外部服务不得绕过 ctx.tools 直接暴露给模型
    subgraph DSHKernel["DeepSeek Harness 运行时"]
        Scheduler["Agent 调度内核"]
        ToolManager["ctx.tools 工具注册表"]
        MCPGateway["dsh-mcp 动态网关驱动"]

        Scheduler --> ToolManager
        MCPGateway -->|"自动转译为标准 AgentTool"| ToolManager
    end

    subgraph MCPServers["外部 MCP 独立服务生态"]
        Server1["Postgres MCP Server (Stdio)"]
        Server2["GitHub MCP Server (Stdio)"]
        Server3["Brave Search MCP Server (SSE/HTTP)"]
    end

    MCPGateway <-->|"JSON-RPC 2.0 over Stdio"| Server1
    MCPGateway <-->|"JSON-RPC 2.0 over Stdio"| Server2
    MCPGateway <-->|"JSON-RPC 2.0 over SSE"| Server3
```

> **图 3**：MCP 网关把外部 JSON-RPC 工具转译为内核统一的 AgentTool 契约，协议差异止于网关。

### 3.1 声明式挂载 MCP 外部服务

只需在 `cordis.yml` 中声明配置：

```yaml
# 不变量：stdio 传输的 command、args 与 timeoutMs 必须显式声明，网关不猜测缺省值。
- id: mcp-postgres
  package: "@deepseek-ai/dsh-mcp"
  config:
    transport: "stdio"
    command: "npx"
    args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost:5432/mydb"]
    timeoutMs: 15000
```

`dsh-mcp` 插件会自动完成三项核心动作：

1. **自动握手与能力发现**：启动子进程并发送 `initialize` 与 `tools/list` JSON-RPC 请求；
2. **Schema 动态转译**：将 MCP Server 返回的远程 JSON Schema 动态包装为 `dsh` 标准的 `AgentTool` 契约，自动注入到大模型的 System Prompt 中；
3. **安全熔断与异常代理**：在模型调用该工具时，自动施加超时保护与沙箱隔离，若远程 MCP 崩溃，自动构造友好错误回传给大模型。

## §4 子 Agent 的递归深度必须硬拦截，不能交给模型自我约束

单体大 Agent 面对庞大任务时容易出现注意力分散和上下文污染。`dsh` 在 `packages/subagent` 中实现了原生的 **Subagent（子智能体）** 调度框架。

```mermaid
flowchart LR
    %% 不变量：父 Agent 只接收子 Agent 的摘要，子会话事件不得回流父上下文
    Parent["父级 主控 Agent (Primary Agent)<br/>负责任务拆解与架构全局把控"]

    Parent -->|"tool: spawn_subagent('code-audit')"| Child1["子 Agent 1: 代码审计专家<br/>(独立干净 Session，专精静态分析)"]
    Parent -->|"tool: spawn_subagent('test-runner')"| Child2["子 Agent 2: 单元测试专家<br/>(独立沙箱 Session，专精运行测试)"]

    Child1 -->|"完成审查，返回 Summary 报告"| Parent
    Child2 -->|"执行测试，返回 100% 通过报告"| Parent

    Parent -->|"汇聚两份子报告，给出最终交付"| EndUser["最终成果交付用户"]
```

> **图 4**：父 Agent 通过独立 Session 派生与汇聚子 Agent，子会话噪音不进入父上下文。

### 4.1 Subagent 的三大防御机制

1. **上下文物理隔离**：子 Agent 在其独立的 Session 中可能产生了 50 轮细碎的调试报错，这些海量噪音被完全封印在子会话内，仅将提炼出的最终纯净结果回传给父 Agent；
2. **递归深度预算 (Delegation Depth Budget)**：为了防止 Agent 编写代码时意外进入“子 Agent 派生孙 Agent，孙 Agent 无限递归派生”的死循环，`dsh` 在 SessionHeader 中持久化了 `delegationDepth`，一旦深度超过阈值（如最大深度 3），直接硬编码拦截派生请求；
3. **生命周期级联销毁**：父 Agent 收到取消信号或异常退出时，其派生出的所有子 Agent 进程和网络流会被立即触发级联关闭，杜绝后台僵尸进程。

## 总结与重点回溯

```text
# 不变量：五条判据都要求副作用在作用域内可回收，否则任一条都无法独立成立
 ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
 ┃                   DeepSeek Harness 架构方法论五条可迁移判据                  ┃
 ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
 ┃  1. 微内核化 (Microkernel)     : 剥离特权核心，一切皆插件，副作用必须可逆回滚 ┃
 ┃  2. 事件溯源 (Event Sourcing)  : 放弃易变快照，模型所见必留痕，纯函数投影上下文 ┃
 ┃  3. 能力缝隙 (Capability Seam) : 接口/提供者/调用端三层解耦，轻松平移远程沙箱 ┃
 ┃  4. 缓存友好 (Cache-First)     : 静态前缀对齐，最大化利用服务端 KV Cache 降低成本┃
 ┃  5. 纵深防御 (Deep Defense)    : Schema 校验 + HITL 人机审批 + 内核沙箱物理隔离 ┃
 ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
```

五条判据的共同前提是副作用可回收：微内核把注册权收归作用域，事件溯源让每次状态变化可复核，能力缝隙把外部依赖挡在接口之后，缓存策略约束前缀稳定性，纵深防御在执行前拦截越权。

对照前言的矛盾，插件与 MCP 扩展并不会天然破坏内核稳定性；真正决定成败的是注册边界、生命周期归属与递归预算是否被显式建模。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 副作用随 apply 作用域回收 | Cordis 作用域未被绕过，插件不自行持有全局单例 | §1 | 图 1、代码 1 |
| 局部工具绑定 agent.scope | 会话销毁触发作用域回滚 | §2 | 代码 2 |
| MCP 工具统一转译为 AgentTool | 远程 Schema 可被标准契约表达 | §3 | 图 2、图 3 |
| delegationDepth 硬拦截派生 | SessionHeader 持久化且派生路径唯一 | §4 | 图 4 |
| Schema 校验与沙箱隔离 | 内核 Seam 未被插件旁路 | §1、§3 | 图 1、图 3 |

> **表 1**：五条判据的成立前提、失效边界与证据位置。

## 参考资料与延伸阅读

1. [Anthropic Model Context Protocol (MCP) 规范文档](https://modelcontextprotocol.io/)
2. [DeepSeek Harness 完整开源代码库](https://github.com/deepseek-ai/deepseek-harness)
3. [TypeBox 官方文档与 TypeScript 静态类型推导](https://github.com/sinclairzx81/typebox)
