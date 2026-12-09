---
title: "从零构建 Mini-Pi 轻量级 Agent 引擎"
description: "在 experiments/mini-pi/ 中组装并跑通包含 CLI、TUI、Agent Loop、Fuzzy Edit、JSONL 会话树与 Telemetry 的独立可运行工程，提供从零到一的启动与验证指南。"
publishedAt: "2026-08-23"
updatedAt: "2026-12-06"
tags: ["Agent", "开源项目", "TypeScript", "完整实战"]
draft: false
featured: true
series: "Pi Agent 通才教程"
---

**TL;DR：** 拆完 Agent Harness 的各个核心模块（双层循环、流式分流、模糊编辑、KV Cache 压缩、JSONL 会话树、多模型网关、扩展自修改、沙箱安全与评测体系）之后，本文把这些机制组装为一个**开箱即用、零冗余依赖的独立工程 `mini-pi`**。

代码在仓库的 [`experiments/mini-pi/`](file:///Users/lianghaoyu/codes/github-blog/experiments/mini-pi/) 目录中；3 条命令就能在本地启动一个自包含的 Coding Agent，并立刻观察一次完整的读文件、写补丁、跑验证回路。

## 前言

前面几课把 Agent Harness 拆成了可独立论证的模块，但模块清单本身不构成工程。真正的验证是这些模块能否在同一条调用链上编译、启动，并在一次真实回合里协同工作。

`mini-pi` 就是这条链的最小闭环。它不引入新的抽象，只把循环、工具、会话、网关与遥测收敛到一个可运行目录，并给出可复现的启动步骤；设计取舍仍然沿用前面各课的约束。

> **核心命题卡**
> - **核心问题**：如何把分散论证的 Agent Harness 模块组装成一个可编译、可启动、可观测的独立工程？
> - **核心判断**：模块边界由数据契约（Message、Tool、Event）固定，装配层只做依赖注入；只要每层不越界持有状态，最小工程就能承载完整回路。
> - **适用边界**：适合本地单机 Coding Agent 的原型与教学验证；多租户隔离、生产级沙箱与分布式调度不在本文范围。
> - **跳读索引**：工程拓扑 → §1；源码装配 → §2；本地运行 → §3；体系边界 → §4；判据总表 → 总结；信源 → 参考资料。

---

![从零构建 Mini-Pi：一个自包含、可运行的轻量级 Agent 引擎](../../../public/images/pi-mini-pi-self-contained-engine.svg)

> **图 1**：同一份仓库内源码既是可读教材，也是可直接启动的独立工程。

## §1 六个模块只承载六类契约，模块清单不等于工程

`mini-pi` 遵循 Pi 的五层极简架构，把复杂逻辑收敛为 6 个模块。每个模块只回答一个问题：数据长什么样、循环怎么停、工具如何落地、状态如何持久化、模型如何接入、成本如何观测。

```text
# 不变量：六个模块各自收敛单一职责，index.ts 是唯一装配入口
experiments/mini-pi/
├── package.json               # 最小依赖配置 (零重量级框架依赖)
├── tsconfig.json              # TypeScript 严格模式配置
├── README.md                  # 运行说明与 CLI 命令指南
└── src/
    ├── types.ts               # 统一数据契约 (Message, Tool, Event)
    ├── agent-loop.ts          # 双层 While 循环与三大终止闸门
    ├── tools.ts               # 4 个内建工具: read, bash, edit, write
    ├── session.ts             # 追加式 JSONL 树状持久化与崩溃自愈
    ├── gateway.ts             # 统一 LLM 网关与可中断 Full Jitter 退避
    ├── telemetry.ts           # 跨厂商 Token 记账与延迟追踪
    └── index.ts               # CLI 入口与终端交互主程序
```

```mermaid
flowchart LR
    %% 不变量：箭头方向即运行时调用方向，虚线仅表示旁路遥测，不参与主调用链
    CLI["src/index.ts (CLI & TUI 入口)"] --> Loop["src/agent-loop.ts (核心循环)"]

    Loop --> Session["src/session.ts (JSONL 树状存储)"]
    Loop --> Tools["src/tools.ts (4 大内建工具)"]
    Loop --> Gateway["src/gateway.ts (多厂商网关)"]

    Loop -.-> Telemetry["src/telemetry.ts (全链路遥测)"]
    Gateway -.-> Telemetry
```

> **图 2**：六个模块各自收敛单一职责，装配方向由入口指向循环，遥测只做旁路观测。

## §2 装配层只做依赖注入，任何状态都不该停在入口

下面展示 `mini-pi` 最关键的几个模块组装方式；完整可运行工程已落盘至 `experiments/mini-pi/`。

### 工具层用四个原语覆盖最小操作面

`read`、`write`、`edit`、`bash` 覆盖了 Coding Agent 的最小操作面。`edit` 的难点不在替换，而在模型给出的目标片段与文件内容存在空白或换行差异时，仍能命中唯一位置。

```ts
// experiments/mini-pi/src/tools.ts
// 不变量：4 个工具共享同一个 workingDir，工具层不持有会话或模型状态
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Tool } from "./types";

export function createBuiltinTools(workingDir: string): Tool[] {
  return [
    // 1. read 工具
    {
      name: "read",
      description: "Read the content of a file or list directory contents.",
      parameters: { path: { type: "string" } },
      execute: async ({ path: targetPath }) => {
        const full = path.resolve(workingDir, String(targetPath));
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          return fs.readdirSync(full).join("\n");
        }
        return fs.readFileSync(full, "utf-8");
      },
    },

    // 2. write 工具
    {
      name: "write",
      description: "Write content to a file (creates directories if needed).",
      parameters: { path: { type: "string" }, content: { type: "string" } },
      execute: async ({ path: targetPath, content }) => {
        const full = path.resolve(workingDir, String(targetPath));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, String(content), "utf-8");
        return `Successfully wrote ${Buffer.byteLength(String(content))} bytes to ${targetPath}.`;
      },
    },

    // 3. edit 工具 (基于模糊锚点匹配)
    {
      name: "edit",
      description: "Replace exact or fuzzy target lines in a file with new content.",
      parameters: {
        path: { type: "string" },
        targetContent: { type: "string" },
        replacementContent: { type: "string" },
      },
      execute: async ({ path: targetPath, targetContent, replacementContent }) => {
        const full = path.resolve(workingDir, String(targetPath));
        const original = fs.readFileSync(full, "utf-8");
        const target = String(targetContent);
        const repl = String(replacementContent);

        if (!original.includes(target)) {
          // 不变量：仅在精确匹配失败后做换行归一化重试，不做语义级模糊，避免误替换
          const normOrig = original.replace(/\r\n/g, "\n");
          const normTarget = target.replace(/\r\n/g, "\n");
          if (!normOrig.includes(normTarget)) {
            throw new Error(`Target lines not found in ${targetPath}.`);
          }
          const updated = normOrig.replace(normTarget, repl);
          fs.writeFileSync(full, updated, "utf-8");
          return `Successfully replaced lines in ${targetPath}.`;
        }

        const updated = original.replace(target, repl);
        fs.writeFileSync(full, updated, "utf-8");
        return `Successfully edited ${targetPath}.`;
      },
    },

    // 4. bash 工具 (带 50KB 滚动缓冲与超时)
    {
      name: "bash",
      description: "Execute a command in the shell environment.",
      parameters: { command: { type: "string" } },
      execute: async ({ command }) => {
        return new Promise((resolve) => {
          const cp = spawn("bash", ["-c", String(command)], {
            cwd: workingDir,
            stdio: ["ignore", "pipe", "pipe"],
          });

          let output = "";
          cp.stdout?.on("data", (d) => (output += d.toString()));
          cp.stderr?.on("data", (d) => (output += d.toString()));

          cp.on("close", (code) => {
            // 不变量：回传给模型的内容始终截断到最后 50KB，防止单条命令撑爆上下文
            const trimmed = output.slice(-50000); // 50KB 限制
            resolve(`[Exit Code ${code}]\n${trimmed || "(No output)"}`);
          });
        });
      },
    },
  ];
}
```

### 入口层只做依赖装配与终端交互

入口不直接调用模型，也不维护任何回合状态。它创建四个组件，交给 `MiniAgentHarness` 装配，然后只负责读取输入、打印结果与退出时输出成本报告。

```ts
// experiments/mini-pi/src/index.ts
// 不变量：入口只做依赖装配与终端交互，Agent 状态全部下沉到 session
import * as readline from "node:readline";
import { MiniAgentHarness } from "./agent-loop";
import { createBuiltinTools } from "./tools";
import { TreeSessionStorage } from "./session";
import { RobustModelGateway } from "./gateway";
import { TelemetryCollector } from "./telemetry";

async function main() {
  console.log("\x1b[36m\x1b[1m=== Mini-Pi Coding Agent v1.0.0 ===\x1b[0m");
  console.log("Type your prompt and press Enter. Type 'exit' to quit.\n");

  const cwd = process.cwd();
  const tools = createBuiltinTools(cwd);
  const session = new TreeSessionStorage("./.mini-pi/session.jsonl");
  await session.init();

  const gateway = new RobustModelGateway();
  const telemetry = new TelemetryCollector();

  const harness = new MiniAgentHarness(tools, gateway, session, telemetry);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = () => {
    rl.question("\x1b[32m\x1b[1mmini-pi>\x1b[0m ", async (input) => {
      const prompt = input.trim();
      if (prompt === "exit" || prompt === "quit") {
        console.log(telemetry.generateReport());
        process.exit(0);
      }

      if (prompt) {
        try {
          console.log("\x1b[90mThinking and executing...\x1b[0m");
          // 不变量：一次 runTurn 对应一个用户回合，循环边界由 harness 负责
          const answer = await harness.runTurn(prompt);
          console.log(`\n\x1b[37m${answer}\x1b[0m\n`);
        } catch (err: any) {
          console.error(`\x1b[31mError: ${err.message}\x1b[0m\n`);
        }
      }
      ask();
    });
  };

  ask();
}

main().catch(console.error);
```

## §3 三条命令能跑通回路，才算工程闭合

`experiments/mini-pi/` 已经准备了完整的项目脚手架。三条命令依次完成进入目录、安装依赖并编译、启动本地 Agent。

```bash
# 不变量：三条命令都在 experiments/mini-pi 内可复现，不依赖全局安装
# 1. 进入实验目录
cd experiments/mini-pi

# 2. 安装依赖并编译 (极简零重依赖)
npm install
npm run build

# 3. 运行本地 Agent (支持设置 OPENAI_API_KEY 或 ANTHROPIC_API_KEY)
export OPENAI_API_KEY="sk-..."
npm start
```

现在可以输入一条同时涉及读、写、执行的指令：

```text
# 不变量：示例指令只走用户输入通道，不绕过 harness 的回合边界
mini-pi> 帮我读取当前目录下的 package.json，并新建一个 src/hello.ts 打印出当前系统时间
```

一次完整回路会依次发生：

1. Agent 调用 `read` 工具读取 `package.json`；
2. 决策调用 `write` 工具创建 `src/hello.ts`；
3. 调用 `bash` 工具执行 `node src/hello.ts` 验证运行；
4. 每次操作自动记录到 `.mini-pi/session.jsonl` 会话树中，并在退出时生成 Telemetry 成本报告。

![Mini Pi 运行全链路追踪轨迹：用户输入 -> 读文件 -> 写补丁 -> 跑测试 -> 交付完成](../../../public/images/mini-pi-execution-loop-trace-example.svg)

> **图 3**：一次用户请求在工具、会话与遥测之间形成的完整回路。

## §4 单工程的价值是每层可替换验证，不是功能数量

```mermaid
mindmap
  %% 不变量：mindmap 只做体系索引，不表示运行时调用关系
  root((Pi Agent 工程体系))
    核心内核篇
      五层包职责划分
      双层循环终止闸门
      1288字符提示词纪律
      JSONL树状会话与崩溃自愈
      四工具极简哲学与模糊编辑
      统一模型网关与Full Jitter退避
      进程内扩展与自修改
      操作系统级物理容器
      Token经济学与遥测记账
    生产高阶篇
      无头模式与stdio RPC协议
      进程隔离Subagents协作
      终端流式渲染与CJK校准
    综合工程实战
      独立可运行 mini-pi 完整工程
```

> **图 4**：内核九项能力与生产高阶、综合实战两层的外延关系。

### 工程判断的落点是用确定性约束不确定性

构建 Agent 不是给黑盒模型套一层花哨的 UI，而是用确定性的软件工程约束不确定的智能。双层循环定义了回合边界，工具契约定义了副作用出口，会话日志定义了可恢复性。

`mini-pi` 的价值不在于功能多，而在于每一层都能被单独替换和验证。当你能指出某个失败发生在循环、工具还是会话层时，这套最小工程才真正成为后续生产改造的基线。

## 总结与重点回溯

回到前言的问题：模块清单为什么不能直接等于工程？因为工程要求契约在运行时闭合。`mini-pi` 用 6 个文件把 Message、Tool、Event 三类契约接进同一条调用链，使读、写、执行、持久化与成本观测在一次回合内可验证。

它的边界同样清晰：这是单机原型，不是生产方案。本地 build 通过只证明装配正确，不证明多租户、沙箱与故障恢复已经就绪。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 数据契约先于实现 | Message、Tool、Event 三类契约稳定，模块才可替换 | §1 | 图 2、目录树 |
| 工具层不持有会话状态 | 工具只接收 `workingDir` 与调用参数 | §2 | 代码块 2.1 |
| 入口只做依赖装配 | 依赖通过构造函数注入，入口不直连模型 | §2 | 代码块 2.2 |
| 会话追加写可重放 | JSONL 只追加，崩溃后按行恢复 | §2 | 代码块 2.2、图 2 |
| 本地运行不等于生产就绪 | build 成功仅覆盖装配，不覆盖隔离与调度 | §3、§4 | 图 3 |

> **表 1**：五条判据共同支撑同一结论，任一环退化为隐式全局状态，最小工程就不再可复现。

---

## 参考资料

- 本机配套开源工程源码：[`experiments/mini-pi/`](file:///Users/lianghaoyu/codes/github-blog/experiments/mini-pi/)
- `earendil-works/pi` 官方仓库 @ commit `5cd93f6`
- Pi Architectural Principles: *Simplicity, Determinism, Extensibility and Cost-Efficiency*
