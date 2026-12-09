---
title: "DeepSeek Harness 架构解密（四）三位一体能力缝隙与零信任沙箱"
description: "深入拆解 DeepSeek Harness (dsh) 的系统级能力扩展与安全隔离防护：Service Definition / Provider / Consumer 三位一体能力缝隙设计、ctx.fs 与 ctx.subprocess 抽象层、Linux Landlock/Bubblewrap 与 macOS Seatbelt 跨平台零信任沙箱。"
publishedAt: "2026-08-24"
tags: ["DeepSeek", "Agent", "沙箱安全", "系统设计", "权限控制"]
draft: false
featured: false
series: "DeepSeek DSH 架构全解"
---

**TL;DR：** 自主 Agent 需要读写工作区、执行 Shell 与派生子进程的真实系统能力，但让模型直接 `exec()` 或任意写盘等于把宿主机交给不可信代码。`dsh` 用 **Service Definition / Service Provider / Consumer** 三位一体能力缝隙解耦物理能力，并在 `packages/sandbox` 以 Landlock、Bubblewrap、Seatbelt 与 Windows Token 构建跨平台零信任沙箱，配合 HITL 审批兜住不可逆操作。

## 前言

Agent 的工具层一旦直接调用宿主 API，安全边界就只能靠代码评审维持；而把沙箱逻辑塞进每个工具，又会让本地与云端两套实现长期分叉。`dsh` 的选择是把「工具想做什么」与「在哪种物理环境里做」拆成两个可独立替换的契约。

常见误读是把沙箱当成一个「更安全的执行函数」，于是把路径校验、命令白名单与容器启动全塞进工具内部；结果是每接一种新环境就要重写一遍工具。本文按能力缝隙、内核原语、审批流与可迁移判据四个断面，划出「工具意图」与「物理执行」之间的边界。

> **核心命题卡**
> - **核心问题**：如何在不让工具代码感知环境的前提下，把文件、进程与网络能力限制在内核级沙箱内。
> - **核心判断**：能力缝隙把 Definition、Provider、Consumer 解耦，沙箱只是可替换的 Provider 之一；纵深防御由 Schema 校验、权限 Guard 与内核隔离三段组成。
> - **适用边界**：适用于需要跨本地、容器与云端微虚拟机迁移的 Agent 运行时；前提是内核支持 Landlock、用户命名空间或受限令牌。
> - **跳读索引**：心智模型 → §1；沙箱矩阵 → §2；审批流 → §3；可迁移判据 → §4；回溯表 → 总结与重点回溯

---

![三位一体能力缝隙 (Capability Seams)：文件系统、进程与网络三层零信任沙箱隔离](../../../public/images/dsh-capability-seams-and-sandbox.svg)

> **图 1**：文件系统、进程与网络三类能力从同一道缝隙收口，替换 Provider 即可改变物理执行环境，而工具代码不动。

## §1 工具直接绑定宿主 API，迁移成本会随工具数量线性增长

在许多开源 Agent 实现中，工具（Tool）通常直接硬编码宿主机的系统调用：

```ts
// ❌ 传统紧耦合反模式：工具直接侵入本地物理系统
// 不变量：工具层不得直接持有宿主执行句柄，执行入口必须可被 Provider 替换
export async function executeBash(cmd: string) {
  // 无法重定向到 Docker，无法无侵入注入沙箱，无法跨平台隔离
  return execSync(cmd, { cwd: process.cwd() }).toString();
}
```

这种设计把工具与物理环境绑死。一旦要把 Agent 迁移到云端多租户容器，或需要在断网沙箱里执行不受信代码，就必须逐个重写工具源码，迁移成本随工具数量线性增长。

`dsh` 由此确立**三位一体能力缝隙（Seam）**模型：

```mermaid
flowchart LR
    %% 不变量：Consumer 只依赖 Definition，Provider 可替换而不改工具代码
    subgraph Seam["三位一体 Capability Seam 架构"]
        Def["1. Service Definition<br/>纯 TypeScript 接口契约<br/>FileSystem / Subprocess / Shell / Terminals"]

        subgraph Providers["2. Service Providers 可插拔环境实现"]
            P1["dsh-fs-local / dsh-subprocess-local（本地宿主）"]
            P2["dsh-sandbox-local（Landlock / Bubblewrap / Seatbelt）"]
            P3["dsh-sandbox-windows-acl（Windows Token / SID）"]
            P4["dsh-e2b / dsh-docker（云端 MicroVM）"]
        end

        subgraph Consumers["3. Consumers 上层业务工具集"]
            C1["tool-file-read / write / edit"]
            C2["tool-bash / terminal-session"]
            C3["tool-git-lens / lsp-client"]
        end

        Def -.->|"规范实现"| Providers
        Consumers -->|"仅依赖接口"| Def
        Providers ==>|"Cordis 运行时依赖注入"| Consumers
    end
```

> **图 2**：Definition 只声明契约，Provider 承担物理实现，Consumer 因此在本地与云端之间整体迁移。

### 1.1 接口、Provider 与 Consumer 构成最小替换单元

三者的职责边界决定了替换成本：

1. **Service Definition**：声明纯接口抽象（如 `ctx.fs.readFile(path)`、`ctx.subprocess.spawn(spec)`），不含物理实现，因此可以独立演进；
2. **Service Provider**：实现具体挂载逻辑，可以是本地文件、Landlock 规则树、Docker 容器或远程 gRPC 沙箱，替换它不影响上层；
3. **Consumer**：大模型面向的业务工具集，只面向 `ctx.fs` 与 `ctx.subprocess` 编程，对底层物理环境无感。

在 Cordis 配置中切换一行 Provider，文件读写与命令执行就整体迁移到隔离沙箱，工具源码保持不变。

---

![DSH 基于 Capability 的权限安全缝隙：Token 授权与沙箱系统调用拦截](../../../public/images/dsh-capability-token-grant-validation-flow.svg)

> **图 3**：Token 授权与沙箱系统调用拦截共同决定一次能力请求是否放行，二者缺一都会留下越权路径。

## §2 沙箱必须落在内核原语上，容器只是一种可替换 Provider

`dsh` 的沙箱并非容器套壳，而是在内核级别为不同 OS 做原生轻量适配：

| 操作系统平台 | 底层沙箱机制与内核隔离技术 |
| --- | --- |
| Linux（现代内核） | Linux Landlock LSM，无需 root 的文件系统路径访问控制 |
| Linux（通用环境） | Bubblewrap，namespaces + 只读 bind-mount + 无网隔离 |
| macOS | Apple Seatbelt 内核沙箱，用 sandbox-exec Scheme 描述符 |
| Windows | Restricted Token + Low Integrity SID + ACL |
| 云端多租户 | E2B Firecracker MicroVM / Docker Remote Sandbox |

> **表 1**：同一份工具代码在不同内核原语上获得等价的文件、进程与网络收窄，容器只是其中一种 Provider 实现。

### 2.1 Bubblewrap 用命名空间与只读挂载收窄攻击面

在 Linux 下以非 root 权限启动沙箱子进程时，`dsh` 合成严格受限的 bwrap 命令链：

```ts
// packages/sandbox/sandbox-local/src/profiles.ts
// 不变量：默认拒绝网络与工作区外写权限，白名单之外一律不可见
export function buildBubblewrapArgs(policy: SandboxPolicy): string[] {
  return [
    'bwrap',
    '--unshare-all',                         // 隔离 IPC、PID、UTS、Cgroup 等全部命名空间
    '--die-with-parent',                     // 父进程销毁时子进程同步自毁，防孤儿逃逸
    '--ro-bind', '/usr', '/usr',             // 系统二进制与库文件严格只读
    '--ro-bind', '/lib', '/lib',
    '--ro-bind', '/lib64', '/lib64',
    '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf', // 最小网络配置只读
    '--dir', '/tmp',                         // 独立私有 /tmp 内存盘
    '--bind', policy.workspaceDir, policy.workspaceDir, // 仅放开当前工作区读写
    ...(policy.allowNetwork ? [] : ['--unshare-net']), // 默认物理拔除网线
  ];
}
```

- **物理断网**：`--unshare-net` 移除所有网络接口（仅保留 `lo` 回环），阻断反弹 Shell 与 Token 外发；
- **文件系统白名单**：除 `/usr`、`/lib` 与工作区外，宿主机对子进程不可见；
- **资源限制**：通过 cgroups v2 注入 `pids` 与 `memory` 上限，防止 Fork 炸弹与 OOM 击穿宿主机。

---

## §3 不可逆操作应由审批挂起 Turn，而不是由工具自觉遵守

除内核沙箱外，`dsh` 在应用层设置 **Human-in-the-Loop（HITL）** 权限守卫。工具执行经过 `tools/pre-execute` 拦截点，Guard 依据当前会话的 Permission Preset 做风险评估：

```mermaid
flowchart LR
    %% 不变量：不可逆操作未获批准不得进入执行态，取消必须级联释放
    ToolCall["模型发起工具调用<br/>tool: write_file<br/>path: src/core/auth.ts"] --> CheckPreset{"检查会话 Permission Preset"}

    CheckPreset -->|"readonly 预设"| Block["立即阻断<br/>回填 Write operations are forbidden."]
    CheckPreset -->|"unattended 预设"| AutoExec["信任模式<br/>直接放行执行"]
    CheckPreset -->|"prompt_on_write 预设"| EmitApproval["发射 approval/request<br/>挂起当前 Turn"]

    EmitApproval -->|"用户批准"| ResumeExec["恢复 Promise<br/>放行工具执行"]
    EmitApproval -->|"用户拒绝"| UserDeny["回填 User rejected this operation."]
    EmitApproval -->|"取消任务"| CascadeAbort["AbortSignal 级联取消<br/>释放协程"]
```

> **图 4**：只读预设直接阻断，受控预设挂起 Turn 等待审批，取消则沿 AbortSignal 级联释放。

### 3.1 权限守卫的三条不可绕过约束

1. **不可静默提权**：修改 `.dsh/` 配置文件或安装未授权全局包的行为会被硬编码拦截；
2. **异步挂起不占算力**：等待审批时当前 Turn 进入 `maintenance/suspended`，不占用事件循环的 CPU；
3. **级联取消防死锁**：用户取消后 `AbortSignal` 立即拒绝等待 Promise 并清理资源。

---

## §4 能力缝隙能否落地，取决于接口先行与三段纵深防御

1. **接口先行**：项目第一天就确立 `ctx.fs` 与 `ctx.subprocess` 契约，后续接入 Docker、E2B、Wasm 或 Kubernetes 时只需新增 Provider；
2. **纵深防御**：单层防护总会被绕过，`dsh` 用「应用层 Schema 校验 → 中间件权限 Guard → 内核级 Bubblewrap/Seatbelt」三段串联，任何一段失守仍有下一段；
3. **可观察可干预**：Agent 的自主性必须能被观察、中断与审批，这是进入企业生产环境的准入条件。

---

## 总结与重点回溯

能力缝隙的价值不在「多一层抽象」，而在于把环境差异收敛到 Provider 边界：工具代码只描述意图，沙箱、容器与微虚拟机只负责执行约束。`dsh` 的三段防线也说明，应用层审批与内核隔离不是二选一，前者处理语义与不可逆操作，后者兜住任意代码的物理越界。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| Definition 与实现分离，Provider 可替换 | 工具只依赖接口，不直接持有宿主句柄 | §1 | 图 2 |
| 沙箱能力由内核原语提供 | 内核支持 Landlock、用户命名空间或受限令牌 | §2 | 表 1、图 1、图 3 |
| 不可逆操作必须经 HITL 审批 | 会话预设为 `prompt_on_write`，且前端能回传批准或拒绝 | §3 | 图 4 |
| 纵深防御需要三段串联 | Schema、Guard、内核隔离中的任何一段都不被绕过 | §4 | 图 1 |
| 审批与内核隔离互补而非替代 | 应用层能理解语义，内核层能约束任意代码 | §3、§4 | 图 3、图 4 |

> **表 2**：五条判据分别对应可迁移的契约边界、平台前提、审批条件、防御层次与互补关系。

## 参考资料与延伸阅读

1. [Linux Landlock: Unprivileged Access Control](https://landlock.io/)
2. [Bubblewrap: Unprivileged Sandboxing Tool (GitHub)](https://github.com/containers/bubblewrap)
3. [DeepSeek Harness Capability Seams 设计规范](https://github.com/deepseek-ai/deepseek-harness/blob/main/docs/capability-seams.md)
