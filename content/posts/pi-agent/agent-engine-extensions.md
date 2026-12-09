---
title: "34 行写出权限弹窗，Pi 的「不内置功能」宣言背后的扩展 API"
description: "拆 Pi 的扩展面：79 个示例覆盖 subagents/plan-mode/permission-gate/sandbox/ssh，核心只留 4 个工具，其余全是 TypeScript 扩展模块 + 全生命周期事件钩子——为什么「功能可以后装」比「功能内置」更便宜，以及自修改（/reload）的闭环。"
publishedAt: "2026-08-20"
updatedAt: '2026-12-07'
tags: ["Agent", "扩展", "开源"]
draft: false
featured: false
series: "Agent 的方方面面"
---

# 34 行写出权限弹窗，Pi 的「不内置功能」宣言背后的扩展 API

**TL;DR：** 01 篇的「刻意不做」清单如果只是宣传就毫无意义。Pi 用 3001 行的 extensions 文档与 79 个官方示例证明它是可兑现的架构承诺：每个被砍掉的功能都有扩展路径，权限弹窗只要 34 行，plan mode、subagents、sandbox、SSH 执行也都有官方示例。扩展 API 的核心是与 agent loop 全生命周期对齐的事件钩子，加上 registerTool、sendUserMessage、ui 等能力面；自修改（写扩展、改自己、/reload）再把这条路径闭环。

## 前言

一个 Agent 该不该内建权限审批、计划模式、子 Agent？直觉答案是「该，用户需要」。但每内建一项，核心就多一套状态机、一份向后兼容的 API 和一个测试面；功能越多，能读懂核心的人越少。Pi 的选择是把这些全部移出核心，只保留扩展接口。

这个选择的风险很直接：如果扩展接口不够强，「不内置」就等于「没有」。因此判断 Pi 是否兑现承诺，不能看宣言，要看扩展 API 能覆盖多少 loop 生命周期、官方示例覆盖了多少被砍功能，以及扩展能否在运行中自我修改。本文按这三条逐一核对。

> **核心命题卡**
> - **核心问题**：把权限、计划、子 Agent 等能力全部移出核心之后，扩展 API 需要多强，才能让「刻意不做」不等于「功能缺失」？
> - **核心判断**：扩展不是插件市场式的沙箱 SDK，而是把 agent loop 已有的事件流原样公开；只要事件覆盖完整，「功能后装」的边际成本就低于「功能内置」的长期维护成本。
> - **适用边界**：适用于愿意写 TypeScript、且能接受默认无护栏的用户；零代码用户与需要开箱即用合规审批的团队不适用。
> - **跳读索引**：事件钩子全景 → §1；34 行权限弹窗 → §2；自修改闭环 → §3；代价与验证 → §4；总结反查 → §末。

---

## §1 扩展不是插件系统，而是 loop 事件流的第二套接口

先看一个反直觉的事实：Pi 没有独立的插件 SDK。扩展就是普通 TypeScript 模块，导出默认函数 `(pi: ExtensionAPI) => void`，与 agent 跑在同一进程，共享同一套类型。

```ts
// examples/extensions/hello.ts（形态示意）
export default function (pi: ExtensionAPI) {
  // 不变量：扩展在宿主进程内运行，拿到与核心相同的类型与事件总线
  pi.on("session_start", async () => { /* 订阅会话启动事件 */ });
}
```

这意味着扩展能触碰的不是「官方开的几个洞」，而是 loop 本身的全部生命周期。`docs/extensions.md`（3001 行）按五组事件组织：

| 事件组 | 代表事件 | 扩展能干预什么 |
| --- | --- | --- |
| 启动 | `project_trust`、`resources_discover` | 信任决策、资源发现 |
| 会话 | `session_start`、`session_before_fork`、`session_before_compact` | 分支/压缩前拦截 |
| Agent | `before_agent_start`、`agent_start/end/settled`、`turn_start/end` | 每轮模型调用的前后 |
| 消息 | `message_start/update/end` | 流式增量、显示渲染 |
| 工具 | `tool_execution_start/update/end`、`context` | 调用前后门禁与改写 |

> **表 1**：五组事件按生命周期排列；扩展能干预的范围由事件边界决定，事件之外没有隐藏入口。

这套事件表与 02 篇的 loop 一一对应：`turn_end`、`tool_execution_end` 这些在 `agent-loop.ts` 里 `emit` 出来的事件，就是扩展的入口点。扩展 API 不是另起炉灶，而是把 loop 已经存在的事件流公开给第三方。所谓「第二套 loop 接口」，指的就是 loop 里每个钩子都对应一个可订阅事件。

![Agent 插件扩展系统生命周期钩子：onSessionStart -> beforeToolCall -> afterToolCall -> onSessionEnd](../../../public/images/agent-plugin-extension-lifecycle-hooks.svg)

> **图 1**：五组事件沿一次会话的时间轴排列，扩展只能在既有事件边界上插入行为，无法凭空新增 loop 状态。

## §2 34 行的权限弹窗：被砍功能如何用扩展补齐

01 篇的清单里「刻意不做权限弹窗」，替代路径是「用扩展自己建」。范本就在官方 examples 里，34 行：

```ts
// examples/extensions/permission-gate.ts（节选）
// 不变量：拦截只发生在 bash 工具执行前，判定不修改工具输入
const dangerousPatterns = [/\brm\s+(-rf?|--recursive)/i, /\bsudo\b/i, /\b(chmod|chown)\b.*777/i]; // 三类高危命令的宽松匹配

pi.on("tool_call", async (event, ctx) => {
  if (event.toolName !== "bash") return undefined; // 只拦截 bash 工具
  const command = event.input.command as string;
  if (dangerousPatterns.some((p) => p.test(command))) {
    if (!ctx.hasUI) { // 不变量：无 UI 环境 fail-closed，默认拒绝而非静默放行
      return { block: true, reason: "Dangerous command blocked (no UI for confirmation)" };
    }
    const choice = await ctx.ui.select(`⚠️ Dangerous command:\n\n  ${command}\n\nAllow?`, ["Yes", "No"]);
    if (choice !== "Yes") return { block: true, reason: "Blocked by user" }; // 把拒绝原因回传给模型
  }
  return undefined;
});
```

拆开看工程含量：`tool_call` 钩在 02 篇的 `beforeToolCall` 上（`agent-loop.ts` 行 628 起，08-23 复测），拦截点在工具 schema 校验之后、执行之前；危险模式用正则而非黑名单字符串；无 UI 环境下默认 block；返回 `{ block: true, reason }` 让模型看到被拒原因，从而改走安全路径。整个功能不碰核心一行代码。

同批官方示例覆盖了 01 篇清单的每一项：

- `protected-paths.ts`：文件路径保护
- `sandbox/`：沙箱执行
- `plan-mode/`：计划模式
- `subagent/`：子 Agent
- `ssh.ts`：SSH 执行
- `custom-compaction.ts`：替换压缩算法
- `todo.ts`：待办列表
- `confirm-destructive.ts`：破坏性操作确认

## §3 自修改：让 agent 改自己的工具，再 /reload

扩展机制的最后一块是自我指涉。扩展能 `registerTool` 注册新工具（`dynamic-tools.ts` 演示运行中按需注册，配合 Kimi/Anthropic 的 deferred tool loading 还能保住 prompt cache），能 `pi.sendUserMessage` 往会话注入消息，也能改自己的 TUI。

落点是让 agent 修改自己的扩展文件后，用 `/reload` 热重载继续跑——官网原话是「Pi can modify Pi」。这个闭环的价值常被低估：不用等厂商实现你的 workflow，直接把 workflow 写进扩展文件，让 agent 自己迭代它。

Databricks 基准里的 Omnigent 元 harness 想做的是模型与 harness 解耦、按任务换 harness；Pi 在单进程内用扩展 API 给了个人开发者同等的能力。区别在于，前者是平台侧编排，后者是用户侧一次改写。

## §4 可后装的代价是 TypeScript 门槛与持续的体积审查

回到「刻意不做」：Pi 不是功能穷，而是功能仓库。权限弹窗 34 行，plan mode 是一个目录示例，子 Agent 是 tmux 或扩展——每个被砍的功能都有官方示例和文档锚点。

代价是明确的：你需要会写 TypeScript 才能拿到这些能力，学习曲线从「开开关」变成「读 79 个例子」。规模承诺也需要持续盯住：2026-08-23 复测 agent-core 已从 12.6k 涨到 15.3k 行，提示词主体从约 322 tokens 涨到约 1.2k（03 篇对照表）——「可读」仍是事实，「不再长大」不是。

收益同样明确：任何团队都可以把策略层（权限、路径保护、命令审批）做成自己的扩展，而不是被厂商锁进内置功能；核心四个工具的极简形态因此得以维持。

验证分三步：

1. 在 clone 的 `examples/extensions/` 里把 `permission-gate.ts` 复制成自己的扩展，用 `pi --extension` 加载，对一个 `rm -rf` 命令验证 block 与 reason。
2. 读 `dynamic-tools.ts` 的 `registerTool`，跑 `/add-echo-tool` 看运行中注册。
3. 打开 `docs/extensions.md` 的事件表，对照 `agent-loop.ts` 的 emit 调用点，数一数哪些事件是扩展 API 独有、哪些是 loop 原生事件的直接透传。

---

## 总结与重点回溯

扩展 API 的强弱，决定「刻意不做」是架构还是借口。Pi 的答案是：不新造协议，只把 loop 已有的事件流公开；不内建策略，只提供足够细的拦截点；不承诺功能齐全，只承诺功能可后装。三条合起来，才让 34 行的权限弹窗成为可能。

判断一个「极简核心 + 扩展」项目是否可信，可以照下表逐项核对；任何一项缺失，「不内置」就会退化成「没有」。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 扩展与核心同进程共享类型，而非沙箱插件 | 需信任扩展代码；多租户隔离场景不适用 | §1 | `hello.ts`、图 1 |
| 事件覆盖 loop 全生命周期 | 事件缺失的功能只能改核心；文档行数需与 emit 点对得上 | §1 | 表 1、`agent-loop.ts` |
| 拦截点位于 schema 校验后、执行前 | 校验前拦截拿不到规范化输入；执行后拦截已产生副作用 | §2 | `permission-gate.ts` |
| 无 UI 环境 fail-closed | 脚本/CI 场景默认拒绝；有 UI 时可交人裁决 | §2 | `permission-gate.ts` |
| 注册与热重载构成自修改闭环 | 依赖 `/reload` 语义与 deferred tool loading；长会话需注意缓存失效 | §3 | `dynamic-tools.ts` |
| 可后装能力以用户会写 TS 为前提 | 零代码用户拿不到权限、沙箱等能力；团队需自建扩展模板 | §4 | 79 个官方示例 |

*(注：文中扩展、示例与行数均为 2026-08-23 @commit b23741269 复测；官方口径的 79 个示例含子目录，顶层 .ts 为 69 个。)*

---

## 参考资料

- `packages/coding-agent/docs/extensions.md`（3001 行）：五组事件、能力面、Quick Start
- `packages/coding-agent/examples/extensions/`（79 个示例）：permission-gate.ts（34 行）、protected-paths.ts、plan-mode/、subagent/、sandbox/、ssh.ts、custom-compaction.ts、dynamic-tools.ts
- `packages/agent/src/agent-loop.ts`：`beforeToolCall`/`afterToolCall` 钩子（行 619-647、724-751）——tool_call 事件的挂点
- earendil-works/pi @ b23741269（2026-08-23 复测；extensions.md 3001 行、permission-gate.ts 34 行均复测一致；顶层示例 .ts 69 个，含子目录示例官方口径 79）
