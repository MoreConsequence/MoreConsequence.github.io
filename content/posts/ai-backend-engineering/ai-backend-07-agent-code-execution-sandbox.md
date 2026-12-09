---
title: "Agent 代码执行沙箱隔离原理解析"
description: "深度拆解大模型智能体（Agent）自主编写并执行 Python、Bash、SQL 代码时的最致命生产隐患：逃逸提权、反向 Shell 与内网资产穿透。剖析传统 Docker 容器因共享 Linux 宿主内核而面临的提权漏洞；推导用户态内核虚拟化（Google gVisor / runsc）如何拦截全部系统调用；解密基于 KVM 的极简虚拟化（AWS Firecracker microVM）如何实现百毫秒级冷启动与毫秒级内存快照恢复（Warm Pool）；构建覆盖 cgroups v2 资源配额、只读镜像覆盖、eBPF 单向出站防火墙与预热暖池的工业级安全沙箱架构。"
publishedAt: "2026-06-17"
updatedAt: "2026-12-07"
tags: ["AI后端工程", "安全沙箱", "Firecracker", "gVisor", "代码执行", "Agent架构", "Linux内核"]
category: "AI后端工程"
series: "面向后端工程师的 AI 架构与工程实战"
draft: false
featured: true
mode: "system-deep-dive"
theme: "clean-slate"
deductive_exemption: false
---

# Agent 代码执行沙箱隔离原理解析

**TL;DR：** 以 Devin、OpenHands 以及各类企业级数据分析 Agent 为代表的应用正在走向深水区，**让大模型拥有写代码并即时运行的能力（Code Interpreter）** 已成为智能体闭环的核心引擎。

然而，这也是后端工程师面临的最凶险的安全梦魇：大模型本质上是一个不可控的第三方生成器，它可能因提示词注入（Prompt Injection）或偶发幻觉，生成诸如 `rm -rf /`、Fork 炸弹（耗尽进程表）、内网端口扫描、反向 Shell 木马，甚至尝试探测 `169.254.169.254` 窃取云平台 IAM 凭据。

如果直接使用宿主机 `subprocess`、Python 原生 `exec()` 或简单的 Docker 容器，系统将在瞬间被击穿：
1. **进程级隔离（`exec()` / AST 白名单）是玩具级防护**：攻击者利用 `__subclasses__()`、ctypes 内存越界或内置 C 模块可在极短时间内绕过（取决于 Python 版本与可用模块）；
2. **标准 Docker 容器共享宿主 Linux 内核**：历代 Linux 内核提权漏洞（Dirty COW、Dirty Pipe、OverlayFS CVE）可使容器内进程直接逃逸到物理宿主机。

生产级安全沙箱必须构建**硬件级隔离（MicroVM）与纵深防御（Defense-in-Depth）体系**：
- 采用 **AWS Firecracker microVM** 或 **Google gVisor** 拦截所有敏感系统调用；
- 依托 **cgroups v2** 与内存配额强行绞杀恶意死循环与内存泄露；
- 部署基于 **eBPF / Network Namespace** 的单向严格出站防火墙，物理阻断私有网段与云元数据端口；
- 借助**内存快照（Memory Snapshot）与预热暖池（Warm Pool）**，绕过冷启动（Firecracker NSDI '20 论文基线约为 $\sim 125\text{ms}$）与解释器重度依赖加载开销，将单次请求恢复延迟压制在毫秒级。

## 前言

让 Agent 执行代码，本质上是把一段由不可信模型生成、且每次都可能不同的程序，直接放进生产网络执行。传统后端的安全假设在这里全部失效：代码不是经过评审的构建产物，输入不是可信用户，运行时还会主动探测周边环境。

因此问题不再是“选 Docker 还是虚拟机”，而是先承认失陷必然发生，再决定每一层能拖慢多少、能记录什么、能把爆炸半径压到多小。本文按系统调用路径拆解隔离强度，再按维度叠加资源、网络与生命周期防线。

> **核心命题卡**
> - **核心问题**：当 Agent 可以自主生成并执行任意 Python、Bash、SQL 时，如何保证一次恶意或幻觉代码不会逃逸到宿主内核、窃取云凭据或横向渗透内网？
> - **核心判断**：隔离强度的分水岭不在“是否用了容器”，而在不可信代码的系统调用是否直接穿过宿主内核；生产沙箱必须同时解决内核隔离、资源封顶、出站封锁与实例生命周期四件事，任何单点方案都不成立。
> - **适用边界**：适用于多租户、公网可触发、可执行任意代码的 Agent 运行时；单租户离线批处理、代码来源完全可信且无网络访问的场景，可降低隔离等级但不能取消资源与超时约束。
> - **跳读索引**：攻击面 → §1；隔离技术对比 → §2；五道防线 → §3；出站封锁 → §4；快照暖池 → §5；看门狗实现 → §6；选型决策 → §7；总结反查 → 总结。

> [!NOTE] 架构定位
> 本文属于 **《面向后端工程师的 AI 架构与工程实战》** 系列核心篇目。
> - **所属层级**：**第四层：执行与智能体运行时层 (Agent Runtime & Secure Execution)**
> - **全局坐标**：构建 Agent 触碰物理系统的终极防御围栏，用硬件级虚拟化与 eBPF 断网彻底杜绝内核逃逸与资产刺探。全景架构蓝图与因果链路详见专栏总纲：[《面向后端工程师的 AI 架构总纲：破除无头苍蝇困境的五层生产级心智模型》](/writing/ai-backend-00-architecture-blueprint)。
> - **延伸阅读**：关于 gVisor（`runsc`）Sentry 用户态系统调用拦截、双重 `seccomp` 过滤器、User Namespaces 虚拟 Root 与 VFS2 的底层细节，可配合阅读 [《gVisor 独立内核拦截与防逃逸原理解析》](/writing/ax-08-security-gvisor-syscall-interception-sandbox-isolation)。

---

## §1 执行权一放开，攻击面就从“代码漏洞”扩展到整台宿主机与内网

### 1.1 攻击者要的不是执行结果，而是进程表、云凭据、内网与磁盘

在企业环境中，允许 Agent 运行代码意味着打开了一个**不可信代码执行（Untrusted Code Execution）**的潘多拉魔盒。常见攻击手段包括：

| 威胁类型 | 典型恶意攻击代码 | 实际破坏后果 |
| :--- | :--- | :--- |
| **威胁 1：宿主机进程耗尽 (Fork 炸弹)** | `import os; [os.fork() for _ in iter(int, 1)]` | 瞬间耗尽宿主机 `pid_max`，导致物理机全部服务无法创建新进程而瘫痪 |
| **威胁 2：云原生元数据盗窃 (SSRF 穿透)** | `curl http://169.254.169.254/latest/meta-data/...` | 窃取云虚机或 K8s 临时 AccessKey，提权接管整个云账号资产 |
| **威胁 3：隐蔽内网渗透与横向移动** | Python Socket 扫描 `10.0.0.0/8` 私网核心微服务 | 绕过外网防火墙，刺探内网未授权 Redis、MySQL 与敏感控制台 |
| **威胁 4：磁盘与内存资源炸弹** | `with open("/tmp/bomb", "wb") as f: f.write(b"0"*10**11)` | 占满根分区或消耗全部物理内存，触发 Linux OOM Killer 误杀关键系统进程 |

> **表 1**：四类攻击分别瞄准进程表、云凭据、内网资产与磁盘/内存，破坏后果都超出单个容器。

### 1.2 解释器沙箱与共享内核容器都挡不住一次内核提权

| 隔离方案类型 | 常见做法 | 致命缺陷与逃逸路径 |
| :--- | :--- | :--- |
| **伪隔离方案** | Python 解释器内置受限沙箱 / AST 语法白名单校验 | Python 动态反射特性丰富，攻击者通过 `().__class__.__bases__[0].__subclasses__()` 轻松获取 `os._wrap_close` 拿到系统 Shell，防线形同虚设 |
| **传统轻量隔离** | 经典 Docker 容器 (`runc`) | 仅依赖 Linux Namespace + cgroups，底层完全共享宿主机内核；一旦遭遇内核提权 CVE（如 Dirty Pipe CVE-2022-0847），宿主机瞬间沦陷 |

> **表 2**：解释器沙箱与共享内核容器的共同缺陷，是把“不可信代码”放在了与宿主同一信任域内。

---

## §2 隔离强度的分水岭在系统调用路径，而不是容器镜像

要抵御不可信代码，必须从**操作系统系统调用（Syscalls）与硬件虚拟化**的第一性原理出发审视隔离边界。

| 隔离方案 | 系统调用路径与拦截机制 | 逃逸风险等级 |
| :--- | :--- | :--- |
| **方案 A：经典 Docker (runc)** | Agent Code (不可信进程) $\to$ 直接承接系统调用 $\to$ Host Linux Kernel | **极高**（共享内核，宿主一旦遭遇提权漏洞直接失守） |
| **方案 B：Google gVisor (runsc)** | Agent Code $\to$ Sentry 用户态虚拟内核（模拟 300+ 系统调用） $\to$ 受限调用 $\to$ Host Kernel | **低**（应用绝大部分系统调用在用户态虚拟内核消化） |
| **方案 C：AWS Firecracker (MicroVM)** | Agent Code $\to$ Guest OS 内核 $\to$ KVM / 硬件 CPU (VT-x) $\to$ Host Kernel | **极低**（硬件级虚拟化，微虚机间绝对强隔离） |

> **表 3**：三条系统调用路径的差异决定了逃逸风险等级，Firecracker 把不可信代码压到 Guest 内核之后。

### 2.1 冷启动、内存底噪与隔离度共同决定适用场景

| 技术方案 | 隔离技术载体 | 冷启动延迟 (TTFB) | 内存额外底噪 | 内核隔离度 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **原生 Docker (runc)** | Namespace + cgroups | 数百毫秒至秒级（随镜像与宿主差异） | 极小（约 10MB 量级） | **无（共享宿主内核）** | 内部受信任业务容器 |
| **Google gVisor (runsc)** | 用户态 Go 虚拟内核 (Sentry) | 数十至百余毫秒（容器创建期，公开资料量级） | 较小（约 25MB 量级） | **高（应用不碰宿主内核）** | 轻量级数据分析、快速脚本执行（详见 [gVisor 独立内核解析](/writing/ax-08-security-gvisor-syscall-interception-sandbox-isolation)） |
| **AWS Firecracker** | KVM 硬件虚拟化微虚机 | **约 125ms 完整冷启动（NSDI '20 基线）；毫秒级（快照 Warm Pool 恢复）** | 极小（约 5MB VMM 开销） | **极高（硬件级 CPU/内存隔离）**| **企业多租户高危 Agent 沙箱标配** |
| **传统 QEMU / KVM 虚机** | 完整硬件模拟 (BIOS/PCI) | 十秒级（随镜像与宿主差异） | 极大（数百 MB 量级） | 极高 | 传统云主机（不适合瞬态高频调用）|

> **表 4**：冷启动、内存底噪与隔离度不可兼得；表中延迟与内存为公开资料量级区间，随宿主、镜像与负载显著变化，不作为 SLA 承诺。

---

## §3 单一运行时不够，生产沙箱必须叠满五道纵深防线

一个真正能抵抗黑客攻击的 Agent 沙箱，绝不仅仅是换一个运行时，而必须实现**五层纵深防御架构（Defense-in-Depth）**：

| 防线层级 | 防御核心机制 | 具体配置与防护手段 |
| :--- | :--- | :--- |
| **第一道防线：硬件/内核强隔离** | Firecracker microVM / gVisor | 拒绝裸金属执行，将恶意系统调用封死在虚拟化边界内部 |
| **第二道防线：cgroups v2 资源硬封顶** | Resource Bounds 硬配额 | `cpu.max="100000 100000"`（限单核）；`memory.max=512MB`（超标触发 OOM）；`pids.max=32`（瓦解 Fork 炸弹） |
| **第三道防线：只读根系统 + 瞬态挂载** | Ephemeral Storage | RootFS 严格 read-only；工作目录采用 `tmpfs` 内存虚拟盘（上限 100MB），执行完毕瞬间抹除 |
| **第四道防线：网络命名空间与出站防火墙** | Strict Egress Isolation | 默认 `--net=none` 物理断网；若需外网仅放行 80/443，黑名单强制丢弃 `10.0.0.0/8` 与 `169.254.169.254` |
| **第五道防线：硬看门狗超时监控** | Watchdog Timeout Kill | 物理时钟硬超时（默认 30s），到期强制发送 `SIGKILL` 销毁虚机，杜绝算力死锁 |

> **表 5**：五道防线分别封死内核、资源、存储、网络与时间维度，缺任何一层都会留下可利用的缺口。

---

## §4 出站网络才是最大杀伤面，默认断网比任何规则都可靠

在大模型自主运行 Python 的真实事故中，绝大多数严重灾难均来自**网络出站（Egress）被恶意利用**。

### 4.1 元数据地址、私网段与非标端口必须在同一层被丢弃

| 出站流量探测尝试 | eBPF / iptables 过滤规则 | 处置动作与安全审计 |
| :--- | :--- | :--- |
| `GET http://169.254.169.254` | 匹配元数据保留地址 | **DROP 丢弃**并触发 P0 级安全告警 |
| `TCP 10.0.1.50:6379` | 匹配私网网段 `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | **DROP 丢弃**，阻断内网横向刺探 |
| `TCP 203.0.113.195:4444` | 目标端口 $\notin \{80, 443\}$ | **DROP 丢弃**，阻断反弹 Shell 木马通信 |
| 外网域名访问 | 域名白名单校验机制 | 未在允许清单内的域名一律 **DROP 丢弃** |

> **表 6**：元数据地址、私网段与非标端口必须在出站侧统一丢弃，域名白名单只应作为补充而非主防线。


对于绝大多数纯计算类代码任务（如 Pandas 处理 Excel、Matplotlib 绘制图表、数学公式推导），**生产系统应直接配置 `--net=none`，从内核协议栈物理拔掉网线**！

---

## §5 安全不等于慢，黄金快照与暖池把冷启动压到毫秒量级

硬件虚拟化虽然安全性极高，但如果每次用户请求到来，都临时走一遍磁盘加载内核镜像、分配内存、启动微虚机、导入 Python 解释器和 Pandas 科学计算库（冷启动下 `import pandas` 往往需要数百毫秒，随镜像与依赖规模变化），整个交互体验将极其卡顿。

### 5.1 暖池把“启动”换成“恢复”，用完即毁再异步补齐

| 运行生命周期 | 处理阶段与步骤 | 核心机制与性能收益 |
| :--- | :--- | :--- |
| **离线准备** | 黄金快照制作 (Golden Snapshot) | 启动标准 Firecracker microVM，预先 `import numpy, pandas`，冻结内存状态并导出快照文件（数十 MB） |
| **就绪维持** | 内存暖池调度 (Warm Pool) | 常驻维持 $N$ 个已由快照恢复的待命微虚机，处于就绪等待状态 |
| **请求到达** | 极速弹出与执行 (Pop & Run) | 从暖池直接恢复已加载好解释器与科学计算库的实例（毫秒级接管），挂载脚本与只读数据，执行并捕获 `stdout`/`stderr` |
| **执行完毕** | 销毁与补充 (Destroy & Refill) | **用完即毁**，彻底抹除已受污染的实例；异步从黄金快照快速 Resume 补充暖池，维持恒定容量 |

> **表 7**：暖池把生命周期拆成离线快照、就绪维持、请求弹出与销毁补充四段，核心收益来自“恢复”替代“启动”。


通过这一架构，Agent 代码执行避开了完整的微虚机冷启动（NSDI '20 论文基线约 $125\text{ms}$）以及重复加载科学计算库的数百毫秒耗时，将单次请求的运行时就绪开销**压缩至毫秒级**，显著改善交互响应体验。

---

## §6 看门狗必须杀死整个进程组，只杀父进程会留下后台木马

以下 Go 示例演示沙箱执行器在进程调度层的**核心看门狗骨架**，重点落地：
1. 物理看门狗超时中断（`context.WithTimeout` + `Setpgid` + `syscall.Kill(-pid, SIGKILL)` 递归清理整个子进程树）；
2. 基础 Linux Namespaces 隔离（`CLONE_NEWNS` / `CLONE_NEWIPC` / `CLONE_NEWPID` / `CLONE_NEWNET` 断网）；
3. 标准输出硬截断（`LimitedBuffer` 防止日志缓冲区炸弹导致网关 OOM）。

> **工程边界说明**：本骨架仅演示进程组看门狗与基础 Namespace 标志位。在真实生产环境中，还必须配合外层运行时（如 `runsc` / Firecracker microVM）完成 **cgroups v2 文件写入**（`memory.max`、`pids.max`、`cpu.max`）、**`pivot_root` + 重新挂载 `/proc`** 以及**只读 RootFS**；仅设置 `CLONE_NEWNS` / `CLONE_NEWPID` 而不做 `pivot_root` 无法隔离宿主机文件系统与 `/proc` 视图。

```go
package sandbox

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// SandboxConfig 定义看门狗与输出截断硬配额
type SandboxConfig struct {
	Timeout        time.Duration // 最大执行时间 (如 10s)
	MaxOutputBytes int64         // 最大允许输出长度 (防止打印炸弹)
}

// ExecutionResult 沙箱执行最终产物
type ExecutionResult struct {
	Stdout   string        // 截断后的标准输出
	Stderr   string        // 截断后的标准错误
	ExitCode int           // 进程退出码
	Duration time.Duration // 实际执行耗时
}

// WatchdogSandboxExecutor 进程组看门狗与基础 Namespace 执行器骨架
type WatchdogSandboxExecutor struct {
	Config SandboxConfig
}

// ExecuteCode 在受超时看门狗与基础 Namespace 约束的环境中执行 Python 代码
func (wse *WatchdogSandboxExecutor) ExecuteCode(code string) (*ExecutionResult, error) {
	// 1. 创建带有物理看门狗硬超时的 Context
	ctx, cancel := context.WithTimeout(context.Background(), wse.Config.Timeout)
	defer cancel()

	start := time.Now()

	// 2. 准备临时工作目录（生产中应挂载为容量受限的 tmpfs，并将 RootFS 设为只读）
	tmpDir, err := os.MkdirTemp("", "agent_sandbox_*")
	if err != nil {
		return nil, fmt.Errorf("failed to create sandbox workspace: %w", err)
	}
	defer os.RemoveAll(tmpDir) // 执行完毕后立即擦除临时目录

	// 写入待执行的脚本，权限设为仅当前用户可读可写
	scriptPath := tmpDir + "/main.py"
	if err := os.WriteFile(scriptPath, []byte(code), 0600); err != nil {
		return nil, err
	}

	// 3. 构建运行命令
	// 注：生产级隔离应通过 runsc (gVisor) 或 Firecracker 启动，此处仅演示进程组与 Namespace 骨架
	cmd := exec.CommandContext(ctx, "python3", scriptPath)
	cmd.Dir = tmpDir

	// 4. 配置 Linux 进程组与基础命名空间（需要相应权限或 User Namespace 支持）
	// 注意：仅设 CLONE_NEWNS/CLONE_NEWPID 仍需外层 pivot_root 与重挂 /proc 才能隔离根目录
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true, // 创建独立进程组，便于超时时一并清理所有派生子孙进程
		// 隔离 Mount、IPC、PID 与网络命名空间（CLONE_NEWNET 默认无网卡，物理断网）
		Cloneflags: syscall.CLONE_NEWNS | syscall.CLONE_NEWIPC | syscall.CLONE_NEWPID | syscall.CLONE_NEWNET,
	}

	// 5. 限制标准输出与错误输出大小，防止 `while True: print("A")` 打爆网关内存
	stdoutBuf := NewLimitedBuffer(wse.Config.MaxOutputBytes)
	stderrBuf := NewLimitedBuffer(wse.Config.MaxOutputBytes)
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	// 6. 运行并等待子进程结束
	runErr := cmd.Run()
	duration := time.Since(start)

	result := &ExecutionResult{
		Stdout:   stdoutBuf.String(),
		Stderr:   stderrBuf.String(),
		Duration: duration,
	}

	if runErr != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			// 超时硬看门狗触发：向负的 PGID 发送 SIGKILL，递归杀死整个进程组
			if cmd.Process != nil {
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			}
			return nil, fmt.Errorf("execution timed out after %v (Watchdog triggered)", wse.Config.Timeout)
		}

		// 若进程正常退出但返回非零退出码（例如脚本语法错误或主动 exit(1)），保留输出供 Agent 自愈
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			result.ExitCode = exitErr.ExitCode()
			return result, nil
		}
		return nil, runErr
	}

	result.ExitCode = 0
	return result, nil
}

// LimitedBuffer 带硬容量上限的内存缓冲区
type LimitedBuffer struct {
	buf   bytes.Buffer
	limit int64
}

// NewLimitedBuffer 初始化指定字节上限的缓冲区
func NewLimitedBuffer(limit int64) *LimitedBuffer {
	return &LimitedBuffer{limit: limit}
}

// Write 写入字节并在超过上限后静默丢弃后续数据，防止 OOM
func (lb *LimitedBuffer) Write(p []byte) (n int, err error) {
	remaining := lb.limit - int64(lb.buf.Len())
	if remaining <= 0 {
		return len(p), nil // 假装写入成功以免阻塞子进程管道，但实际丢弃多余数据
	}
	if int64(len(p)) > remaining {
		p = p[:remaining]
	}
	return lb.buf.Write(p)
}

// String 返回已缓冲的安全长度字符串
func (lb *LimitedBuffer) String() string {
	return lb.buf.String()
}
```

---

## §7 选型按并发与租户风险分流，而不是在 gVisor 与 Firecracker 之间站队

### 7.1 负 PID 的 SIGKILL 才能连根拔起整棵进程树

在 Linux 中，如果子进程在运行过程中又派生了孙子进程（例如 Python 中执行了 `subprocess.Popen("sleep 100")`）：
- 如果在超时的时候仅仅调用 `cmd.Process.Kill()`，操作系统**只会杀掉 Python 父进程**；
- 派生出来的 `sleep 100` 或恶意挖矿/后台扫描进程将被 `init`（PID 1）收养，继续在宿主机后台疯狂运行！
- **生产准则**：在创建进程时必须开启 `Setpgid: true` 设立新进程组，超时退出时使用 `syscall.Kill(-pid, syscall.SIGKILL)`，传入负的 PID，**内核会将整个进程组内的所有派生子孙进程连根拔起全部抹杀**！

### 7.2 先判断是否必须执行代码，再按并发与租户隔离要求分流

```
# 不变量：先排除“根本不需要执行代码”的路径，再按隔离强度选运行时
当前系统是否必须让 Agent 执行外部代码？
  │
  ├─ 是否只需做结构化数据提取或 JSON 解析？
  │    └─ 是 ──> 采用受限解码 (Structured Outputs / JSON Schema)，严禁运行代码
  │
  └─ 是 ──> 必须执行动态计算与脚本
              │
              ├─ 系统并发极高，单次运行时间极短（百毫秒量级），追求极致资源开销
              │    └─> 【首选 Google gVisor (runsc)】(用户态独立内核，无虚拟化硬件门槛)
              │
              └─ 涉及多租户高危公网环境，要求绝对防御内核提权与云凭据外泄
                   └─> 【首选 AWS Firecracker microVM + 内存快照预热暖池】
```

---

## 总结与重点回溯

代码执行能力是现代 AI Agent 走向通用自动化操作系统的“双手”。然而，不加节制的执行权力等同于向全世界黑客敞开内网后门。沙箱要解决的不是“让坏代码跑不起来”，而是“即使坏代码跑起来，也只能待在一个可观测、可限额、可随时销毁的笼子里”。

| 架构维度 | 玩具级 / 初级实现 | 企业级生产沙箱架构 |
| :--- | :--- | :--- |
| **隔离边界** | 裸进程 `exec()` 或 Docker 容器 | **gVisor 用户态独立内核 / Firecracker microVM** |
| **内核安全性** | 完全共享宿主 Linux 内核 | **虚拟化硬件隔离，宿主内核零直接暴露** |
| **网络防线** | 默认桥接网络，可访问公网与内网 | **物理拔除 (`--net=none`) 或严格阻断云元数据与私网** |
| **资源控制** | 无限制，易受 Fork 炸弹打垮 | **cgroups v2 严格锁死 CPU/内存/进程总数** |
| **生命周期** | 长久持久化污染 | **一次一密、用完即毁、基于黄金内存快照秒级恢复** |

> **表 8**：玩具级实现与企业级沙箱的差异，不在运行时名称，而在隔离、网络、资源与生命周期四个维度的覆盖度。

**核心设计法则：沙箱的安全性不取决于运行时名字，而取决于不可信代码到宿主内核之间还隔着几层、每层是否可验证；性能则取决于你把“启动”换成了多少次“恢复”。**

Agent 的执行能力越强，越不能把隔离当成一次性的技术选型。内核边界、资源配额、出站规则、快照生命周期与进程组清理必须一起设计；任何一层缺失，都会让其余层退化为“提高攻击成本”而不是“阻断攻击”。只有把这些约束织成连续防线，才能让模型释放计算能力，同时把企业资产暴露面压到最小。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 不可信代码不得与宿主共享内核 | 多租户或公网可触发时强制；单租户完全可信代码可降级，但不能取消资源限制 | §2 | 表 3、表 4 |
| 纵深防御必须覆盖内核、资源、存储、网络、时间 | 缺任一层都会留下可利用缺口 | §3 | 表 5 |
| 出站默认断网，白名单只作补充 | 纯计算任务直接 `--net=none`；确需外网时再叠加域名白名单 | §4 | 表 6 |
| 暖池用恢复替代启动，用完即毁 | 需要毫秒级就绪且镜像可快照时成立；长驻交互式会话收益下降 | §5 | 表 7 |
| 超时必须杀死整个进程组 | 子进程会派生孙子进程；只杀父进程会留下后台木马 | §6、§7.1 | §6 Go 代码块 |
| 输出必须硬截断 | 打印炸弹会打爆网关内存；截断后仍需保留退出码供自愈 | §6 | §6 Go 代码块 |
| 选型按并发与租户风险分流 | 极短高频用 gVisor；多租户高危用 Firecracker + 暖池 | §7.2 | §7.2 决策树 |
| 沙箱不是一次选型，而是生命周期治理 | 快照、审批、审计、销毁任一缺失都会让隔离失效 | 总结 | 表 8 |

> **表 9**：全文核心工程判据、成立前提与对应证据位置，供跳读反查。

---

## 参考资料与规范出处

1. **Google Open Source**: *gVisor: Container Runtime Sandbox (Sentry & Gofer Architecture)*, [https://gvisor.dev/docs/architecture_guide/](https://gvisor.dev/docs/architecture_guide/)
2. **AWS Open Source**: *Firecracker: Lightweight MicroVMs for Serverless and Container Workloads*, [https://firecracker-microvm.github.io/](https://firecracker-microvm.github.io/)
3. **Agache, A., et al. (2020)**: *Firecracker: Lightweight Virtualization for Serverless Applications*, 17th USENIX Symposium on Networked Systems Design and Implementation (NSDI '20).
4. **Linux Kernel Organization**: *Control Group v2 (cgroups v2) Official Documentation*, kernel.org.
5. **Mitre CVE Database**: *CVE-2022-0847 (The "Dirty Pipe" Vulnerability Analysis and Container Escape)*, 2022.
