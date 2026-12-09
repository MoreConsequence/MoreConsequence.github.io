---
title: "Google AX 核心架构组件剖析与 ax CLI 声明式运维实战"
description: "手把手从零拆解 Google AX 控制面与数据面核心组件拓扑，通过一套完整的生产级 YAML 清单与 ax 命令行，跑通首个云原生自主 Agent 的完整生命周期与交互调试。"
publishedAt: "2026-09-27"
updatedAt: "2026-12-07"
tags: ["Google AX", "Kubernetes", "AI Agent", "架构设计", "CLI工具", "gVisor"]
series: "Google AX 架构解密与云原生 Agent 编排"
category: "大模型与智能体系统"
draft: false
featured: false
---

**TL;DR：** Google AX 没有另造一套基础设施，而是把 Agent 编排锚定在 Kubernetes 的声明式体系上。控制面由 CRD、`ax-controller-manager` 与准入 Webhook 组成，数据面由常驻 Worker、Actor 多路复用与 Envoy 出站网关组成，底层用 gVisor 接管系统调用。本文按“组件拓扑 → 环境安装 → 四份 YAML → `ax` CLI 全周期”跑通第一个 Agent，并解释每个动作背后的状态机与失效边界。

## 前言

把 AX 当成 LangChain 或 CrewAI 之类的 Agent 框架，是最常见的误判。它不负责提示词编排，而是负责在集群里创建、隔离、挂起和回收执行单元；你写的 YAML 最终会变成 CRD 对象与节点上的 Actor。

因此，理解 AX 的顺序应该是先看控制面与数据面的责任边界，再看声明式清单如何被调和，最后才是 CLI 带来的操作体验。跳过前两层直接复制命令，遇到问题时很难判断是控制器、网关还是沙箱出了偏差。

> **核心命题卡**
> - **核心问题**：如何用 Kubernetes 原生的声明式方式，把一个不可信、长时、会等待的 Agent 从清单提交一路跑到可排障的完成态？
> - **核心判断**：AX 的可用性不取决于 CLI 是否好看，而取决于四层合同是否闭合：CRD 校验、控制器调和、Worker 内 Actor 生命周期，以及 Gateway/gVisor 的出口与系统调用边界。
> - **适用边界**：适用于已有 Kubernetes 集群并准备接入 gVisor 的团队；单机脚本、无隔离需求的内部试验，或无法安装 RuntimeClass 的环境不适用。
> - **跳读索引**：组件拓扑 → §1；安装前置 → §2；四份清单 → §3；CLI 运维 → §4；Turn 时序 → §5；生产陷阱 → §6。

---

## §1 AX 不是 Agent 框架，而是运行在 Kubernetes 上的集群级基础设施

很多工程师初次接触 AX 时，会把它与 LangChain、CrewAI 放在同一类。真正的差别在于责任层：前者编排提示词与工具调用，AX 编排的是执行单元、隔离边界与资源生命周期。

登录部署了 AX 的集群执行 `kubectl get pods -n ax-system`，看到的是控制面与数据面两组系统组件，而不是业务 Agent 本身。

```text
# 不变式：控制面只写期望状态，数据面按 Actor 状态分配资源，出站流量统一经过 Gateway
                    ┌────────────────────────────────────────────────────────┐
                    │            Google AX 生产集群物理拓扑全景               │
                    └────────────────────────────────────────────────────────┘
                                                │
   [ 开发者终端 / CI/CD 流水线 ] ───────────────┼──────────────────────────────┐
                                                │                              │
                                        ax CLI / kubectl                       │
                                                │                              │
                                                ▼                              │
   ┌────────────────────────────────────────────────────────────────────────┐  │
   │               【控制平面: ax-system 控制节点】                         │  │
   │                                                                        │  │
   │   ┌───────────────────────────┐    ┌───────────────────────────────┐   │  │
   │   │   kube-apiserver          │◄───┤  ax-controller-manager        │   │  │
   │   │   (持有 ax.io/v1alpha1 CRD)│    │  (Reconcile Task/Workspace/   │   │  │
   │   └─────────────┬─────────────┘    │   Gateway/Model 期望状态)     │   │  │
   │                 │                  └───────────────────────────────┘   │  │
   │                 ▼                                                      │  │
   │   ┌───────────────────────────┐                                        │  │
   │   │   ax-webhook-server       │  (准入拦截、配置 Schema 校验、          │  │
   │   │   (Validating/Mutating)   │   安全上下文默认值强制注入)             │  │
   │   └───────────────────────────┘                                        │  │
   └────────────────────────────────────────────────────────────────────────┘  │
                                                │                              │
                                   gRPC / Unix Domain Socket                   │
                                                │                              │
                                                ▼                              │
   ┌────────────────────────────────────────────────────────────────────────┐  │
   │               【数据平面: 计算节点 (Node) 运行拓扑】                    │  │
   │                                                                        │  │
   │   ┌────────────────────────────────────────────────────────────────┐   │  │
   │   │  agent-substrate-worker (DaemonSet / Worker Pod 资源池)         │   │  │
   │   │                                                                │   │  │
   │   │   ┌────────────────────────────────────────────────────────┐   │   │  │
   │   │   │  Actor Multiplexer (高密多路复用调度内核)              │   │   │  │
   │   │   │  • 活跃 Actor 协程队列 (数百 Sessions / Worker)        │   │   │  │
   │   │   │  • Suspend/Resume 快照控制器 (内存增量换出引擎)        │   │   │  │
   │   │   └───────────────────────────┬────────────────────────────┘   │   │  │
   │   │                               │                                │   │  │
   │   │               ┌───────────────┴───────────────┐                │   │  │
   │   │               ▼                               ▼                │   │  │
   │   │     [ Task Sandbox 01 ]             [ Task Sandbox 02 ]        │   │  │
   │   │     ┌─────────────────┐             ┌─────────────────┐        │   │  │
   │   │     │ gVisor Sentry   │             │ gVisor Sentry   │        │   │  │
   │   │     │ (独立用户态内核) │             │ (独立用户态内核) │        │   │  │
   │   │     │  • Bash / Python│             │  • Node / Tools │        │   │  │
   │   │     │  • Workspace 卷 │             │  • Workspace 卷 │        │   │  │
   │   │     └────────┬────────┘             └────────┬────────┘        │   │  │
   │   └──────────────┼───────────────────────────────┼─────────────────┘   │  │
   │                  │                               │                     │  │
   │                  ▼                               ▼                     │  │
   │   ┌────────────────────────────────────────────────────────────────┐   │  │
   │   │  ax-gateway-proxy (节点级出站侧车 / Envoy 透明代理)             │   │  │
   │   │  • 域名/端口白名单过滤 (api.github.com, llm.openai.com)        │   │  │
   │   │  • 出站数据流检测与 Secret Redaction (凭据脱敏剥离)            │   │  │
   │   └───────────────────────────────┬────────────────────────────────┘   │  │
   └───────────────────────────────────┼────────────────────────────────────┘  │
                                       │                                       │
                                       ▼                                       ▼
                             [ 外部 LLM API 提供商 ]               [ 外部 Git / 依赖源 ]
                             (Gemini / Claude / OpenAI)           (GitHub / npm / PyPI)
```

> **图 1**：AX 的物理拓扑分为控制面与数据面：前者只处理声明与准入，后者承担 Actor 多路复用、沙箱隔离与出站收敛。

### 控制面只做三件事：准入、调和与注册

- **`ax-controller-manager`**：监听 `ax.io/v1alpha1` CRD，驱动 `Task`、`Workspace`、`Gateway`、`Model` 的调和循环，把调度请求下发给 Worker；
- **`ax-webhook-server`**：在对象落盘前做 Schema 校验，强制注入 gVisor 运行时，并拒绝非法的 Gateway 通配符；
- **`ax-agent-registry`（可选）**：缓存技能包与 MCP 镜像元数据，减少节点端首次加载时间。

### 数据面把三件事做深：多路复用、出站收敛与系统调用隔离

- **`agent-substrate-worker`**：常驻节点，在进程内用协程与 cgroups v2 切片组织大量 Actor；等待期挂起，事件到达时恢复；
- **`ax-gateway-proxy`**：基于 Envoy 与 ExtProc 插件，透明劫持沙箱出站流量，按白名单放行并剥离敏感头；
- **`gVisor (runsc)`**：提供用户态内核边界，在保留容器级启动开销的同时缩小宿主机攻击面。

---

## §2 先把 gVisor 运行时与 AX 控制面装对，后面的声明才有意义

在提交第一份清单之前，集群必须满足两个前置：节点能运行 `runsc`，控制面能通过 Webhook 强制沙箱。否则后面的 YAML 只是看起来正确。

### 节点前置：RuntimeClass 不存在时，沙箱声明会被静默降级

```bash
# 不变式：节点必须已注册 gvisor RuntimeClass，否则 Task 可能回退到 runc
# 1. 验证节点物理宿主机是否具备 runsc 可执行文件
runsc --version
# 输出示例: runsc version release-20260815.0 (x86_64)

# 2. 查看集群是否已注册 gvisor 运行时类
kubectl get runtimeclass
```

若未注册，应用以下极简 `RuntimeClass` 声明：

```yaml
# 不变式：RuntimeClass 是沙箱声明的落地锚点，name 必须与 Task 的 securityContext 对齐
# gvisor-runtimeclass.yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: gvisor
handler: runsc
```

如果 `kubectl get runtimeclass` 没有 `gvisor`，先应用上面的声明；否则 `securityContext.sandbox: gVisor` 可能被忽略，Agent 实际运行在共享内核的 runc 中。

### 控制面安装：Helm 只负责组件就绪，不负责安全默认值

```bash
# 不变式：安装参数必须显式打开凭据脱敏与默认沙箱，不能依赖 Chart 默认值
# 1. 添加 Google AX 官方仓库
helm repo add google-ax https://charts.agentexecutor.io
helm repo update

# 2. 安装 AX 核心组件至 ax-system 命名空间
helm install ax-core google-ax/ax-operator \
  --namespace ax-system \
  --create-namespace \
  --set substrate.workerReplicas=3 \
  --set gateway.enableSecretRedaction=true \
  --set security.defaultSandbox=gvisor

# 3. 校验组件就绪状态
kubectl get pods -n ax-system -o wide
```

安装完成后，`kubectl get pods -n ax-system` 应看到控制器、Webhook 与 Worker 就绪。Worker 副本数决定资源池上限，后续 Actor 密度受它约束。

### CLI 前置：`ax doctor` 检查的是控制面合同，不是网络连通性

```bash
# 不变式：ax CLI 只操作声明式 API，本地不保存 Agent 状态
# 1. 下载并安装 ax 二进制
curl -fsSL https://dl.agentexecutor.io/cli/install.sh | bash

# 2. 验证版本与当前 K8s 上下文
ax version
# Client Version: v0.4.2-alpha
# Server Version: v0.4.2-alpha
# Cluster Context: gke_prod_cluster_us-central1

# 3. 检查与集群 AX 控制面的连通性
ax doctor
# [✓] Kubernetes API Server reachable
# [✓] AX CRDs installed (ax.io/v1alpha1)
# [✓] Agent Substrate Worker Pool healthy (3/3 nodes ready)
# [✓] gVisor RuntimeClass detected
```

`ax doctor` 的检查项对应四层合同：API Server、CRD、Worker 池与 RuntimeClass。任何一项失败，都应先修集群，而不是改 YAML 绕过。

---

## §3 四份清单各自只回答一个问题：模型、出口、工作区与任务

理解 AX 的最好方式不是背规范，而是写一套能跑的最小清单。下面的例子编排一个支付服务重构 Agent，四份 YAML 分别绑定一个责任边界：

1. **`Model`**：声明 LLM 端点、凭据引用与预算；
2. **`Gateway`**：声明沙箱能访问的外部域名与端口；
3. **`Workspace`**：预加载仓库、存储与 MCP 工具；
4. **`Task`**：装配前三者并下发执行指令。

### Model 把凭据与预算从代码里拿出来

明文 API Key 一旦进入沙箱，提示词注入就可能把它带出。AX 把模型访问收敛为 `Model` 对象，凭据只以 Secret 引用形式存在。

```yaml
# 不变式：凭据只以 Secret 引用进入控制器，沙箱永远拿不到明文 Key
# 01-model.yaml
apiVersion: ax.io/v1alpha1
kind: Model
metadata:
  name: gemini-2-5-pro
  namespace: default
spec:
  provider: Google
  modelName: gemini-2.5-pro-preview
  temperature: 0.2
  credentialSecretRef:
    name: google-cloud-gemini-secret
    key: api-key
  budget:
    maxTokensPerTurn: 8192
    maxTotalTokens: 500000
    alertThresholdPercentage: 80
  fallback:
    secondaryModelRef:
      name: claude-3-7-sonnet
```

### Gateway 用白名单回答“Agent 能访问哪里”

Agent 需要拉代码、装依赖、推报告，但不应随意扫描内网。`Gateway` 把出站访问变成显式声明，未列出的域名默认拒绝。

```yaml
# 不变式：未列入 rules 的出站连接默认拒绝，私网网段必须显式屏蔽
# 02-gateway.yaml
apiVersion: ax.io/v1alpha1
kind: Gateway
metadata:
  name: payment-agent-egress
  namespace: default
spec:
  mode: StrictAllowlist
  rules:
    - host: "github.com"
      ports: [443]
      description: "允许拉取 GitHub 仓库"
    - host: "*.githubusercontent.com"
      ports: [443]
      description: "允许下载 Git LFS 与 Raw 文件"
    - host: "pypi.org"
      ports: [443]
      description: "允许安装 Python 依赖"
    - host: "files.pythonhosted.org"
      ports: [443]
      description: "PyPI 静态二进制分发节点"
  security:
    blockPrivateSubnets: true  # 强制屏蔽 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
    redactHeaders:
      - "Authorization"
      - "X-Vault-Token"
```

### Workspace 把环境准备从执行期剥离

传统 Pod 每次启动都要重新克隆仓库、装依赖。`Workspace` 把仓库、存储与 MCP 工具定义为可复用的环境单元，执行期只负责消费。

```yaml
# 不变式：工作区状态与 Task 生命周期解耦，CoW 差分层负责快速重置
# 03-workspace.yaml
apiVersion: ax.io/v1alpha1
kind: Workspace
metadata:
  name: payment-repo-workspace
  namespace: default
spec:
  source:
    git:
      repository: "https://github.com/my-org/payment-core.git"
      branch: "feature/refactor-v2"
      depth: 1
      authSecretRef:
        name: git-deploy-token
  storage:
    size: 20Gi
    storageClassName: "nvme-fast-local" # 推荐使用本地快速盘
    ephemeralCoW: true                  # 启用写时复制差分层，支持毫秒级重置
  tools:
    mcpServers:
      - name: filesystem-mcp
        image: "docker.io/modelcontextprotocol/server-filesystem:v1.0"
        mountPath: "/workspace"
      - name: postgres-inspector-mcp
        image: "docker.io/my-org/mcp-pg-inspector:latest"
        env:
          - name: PG_RO_URL
            valueFrom:
              secretKeyRef:
                name: staging-pg-ro-secret
                key: dsn
```

### Task 只装配引用，不复制配置

`Task` 不内联模型 Key、网络规则或仓库地址，只引用前三个对象。这样同一套环境可以被多个任务复用，审计也能沿引用链回溯。

```yaml
# 不变式：Task 只声明期望状态与引用，实际执行由控制器调和到 Worker
# 04-task.yaml
apiVersion: ax.io/v1alpha1
kind: Task
metadata:
  name: payment-refactor-job-001
  namespace: default
spec:
  workspaceRef:
    name: payment-repo-workspace
  gatewayRef:
    name: payment-agent-egress
  modelRef:
    name: gemini-2-5-pro
  securityContext:
    sandbox: gVisor
  resources:
    requests:
      cpu: "1"
      memory: "2Gi"
    limits:
      cpu: "4"
      memory: "8Gi"
  instructions: |
    你是一个资深支付系统架构师。请分析 /workspace 目录下的账单对账核心模块，
    1. 找到所有存在隐式浮点精度丢失的地方，将其重构为 decimal 运算；
    2. 为修正后的模块编写覆盖率不低于 90% 的 pytest 单元测试；
    3. 运行测试套件并确保全部通过。
  timeoutSeconds: 3600
```

---

## §4 ax CLI 把 Agent 运维压缩成 apply、watch、logs、ssh 四个动作

四份清单准备好后，CLI 的价值不是“更酷”，而是把声明提交、状态观测、日志追踪与沙箱排障收敛到同一条操作链。

### apply 提交的是期望状态，不是一次性命令

```bash
# 不变式：apply 只写期望状态，重复执行应保持幂等
# 批量应用配置清单
ax apply -f 01-model.yaml
ax apply -f 02-gateway.yaml
ax apply -f 03-workspace.yaml
ax apply -f 04-task.yaml

# 查看当前运行中的所有 Agent 任务
ax get tasks
```

`ax apply` 与 `kubectl apply` 一样，把清单写入 API Server。控制器随后调和出 Actor；若清单引用了不存在的 Workspace 或 Gateway，失败会停在 Task 状态里，而不是在 CLI 返回时暴露。

```text
# 不变式：SUSPENDED 列反映 Actor 是否已让出 CPU，而不是任务是否失败
# 示例输出
NAME                        STATUS       SUSPENDED   WORKSPACE                 MODEL            AGE   NODE
payment-refactor-job-001    Starting     false       payment-repo-workspace    gemini-2-5-pro   3s    node-us-c1-04
code-review-agent-082       Suspended    true        frontend-dashboard        claude-3-7       42m   node-us-c1-02
```

### get 与 watch 回答两个不同问题：现在有什么、正在变成什么

```bash
# 不变式：watch 只订阅状态投影，断线重连不会改变任务本身
# 实时观测任务状态机与阶段跃迁
ax watch payment-refactor-job-001
```

```text
# 不变式：SUSPENDED 表示已交出 CPU，RUNNING 才允许执行工具
┌── Task: payment-refactor-job-001 [Namespace: default] ──────────────────────┐
│ Status: RUNNING (Executing Tool)    Active Time: <elapsed>   Cost: <metered> │
│ Node: node-us-c1-04                 Sandbox: gVisor (runsc)  PID: 10482      │
├─────────────────────────────────────────────────────────────────────────────┤
│ Lifecycle State Machine:                                                    │
│ [Pending] ──> [Prewarming Workspace] ──> [Running] ──> [Suspended (亚秒级)] │
│                                                ▲               │            │
│                                                └────── [Resumed] ◄──────────┘
├─────────────────────────────────────────────────────────────────────────────┤
│ Current Phase: Invoking Shell                                               │
│ Command: pytest tests/test_billing.py -v                                    │
│ Egress Traffic: active [Gateway: payment-agent-egress (Allowlisted)]        │
└─────────────────────────────────────────────────────────────────────────────┘
```

`ax watch` 的关键不是动画，而是把生命周期状态与资源占用放在同一屏。看到 `Suspended` 时，节点不应再为该 Actor 计入 CPU 配额；看到 `Running` 时，才应出现工具调用与出口流量。

### logs 把思考链、工具调用与底层输出分成三条流

```bash
# 不变式：日志必须保留阶段标记，否则无法区分模型决策与环境执行失败
# 持续跟踪 Agent 的思考链与工具调用日志
ax logs -f payment-refactor-job-001
```

```text
# 不变式：THINKING、TOOL_CALL、TOOL_OUTPUT 必须可区分
[THINKING] 扫描到 billing/reconcile.py 第 142 行存在浮点数相除操作，可能引发精度截断。
[TOOL_CALL] Workspace.writeFile -> billing/reconcile.py
[TOOL_OUTPUT] File written successfully (24 lines modified).
[THINKING] 正在生成对应的 pytest 单元测试...
[AGENT SUBSTRATE] Turn complete. Suspending actor state to memory cache.
... (等待模型流式响应，期间不消耗节点 CPU 周期) ...
[AGENT SUBSTRATE] Model stream arrived. Resuming actor (亚秒级).
[TOOL_CALL] Bash.execute -> pytest tests/test_billing.py -v
[TOOL_OUTPUT] ===================== 12 passed =====================
```

三类日志混在一起时，排障会退化成猜谜。AX 用不同通道区分模型决策、工具输入与执行输出，至少能先判断失败发生在哪一层。

### ssh 穿透的是沙箱边界，不是宿主机

当 Agent 卡住或遇到环境依赖错误时，平台工程师最痛苦的是无法复现现场。在传统 K8s 中，Pod 可能已 CrashLoop 或退出，现场极其脆弱。`ax ssh` 允许在不破坏运行时状态的前提下进入 Agent 的 gVisor 沙箱：

```bash
# 不变式：调试会话与 Agent 共享沙箱视图，但不得绕过 Gateway 的出站策略
# 穿透 gVisor 沙箱开启调试子 shell
ax ssh payment-refactor-job-001
```

```text
# 不变式：沙箱内的未授权出站连接仍应被 Gateway 拒绝
Connecting to sandbox payment-refactor-job-001 via gVisor Sentry bridge...
Spawned debug sub-shell in /workspace. Notice: You are within runsc sandbox.

(sandbox-env) root@ax-sandbox:/workspace# ls -la
total 48
drwxr-xr-x 8 axuser axuser 4096 Sep 27 10:14 .
drwxr-xr-x 3 axuser axuser 4096 Sep 27 10:12 ..
drwxr-xr-x 8 axuser axuser 4096 Sep 27 10:12 .git
drwxr-xr-x 2 axuser axuser 4096 Sep 27 10:14 billing
drwxr-xr-x 2 axuser axuser 4096 Sep 27 10:14 tests

# 尝试在沙箱内发起一次未授权的外部访问
(sandbox-env) root@ax-sandbox:/workspace# curl -I https://www.google.com
curl: (7) Failed to connect to www.google.com port 443: Connection refused by AX Gateway: host not in allowlist!

# 退出调试会话，Agent 丝毫不受干扰继续推进
(sandbox-env) root@ax-sandbox:/workspace# exit
Connection closed.
```

`ax ssh` 解决的是“现场已消失”的问题：只要 Actor 还在，就能进入同一挂载命名空间查看文件与进程。它同时也是验证 Gateway 是否真正生效的手段——沙箱内发起的未授权连接应当被拒绝。

---

## §5 一个 Turn 的闭环由“计算—挂起—唤醒”三次状态跃迁构成

把前面的组件放回时间轴，一个 Turn 的闭环可以压缩成三段：沙箱内计算、等待 I/O 时挂起、事件到达后恢复。控制面只负责把期望状态写回 etcd。

```mermaid
sequenceDiagram
    %% 不变式：只有计算期占用 CPU，等待期必须释放配额并由事件唤醒
    autonumber
    actor Dev as 开发者 / CLI
    participant K8s as K8s API (etcd)
    participant Ctrl as AX Controller
    participant Worker as Substrate Worker
    participant Sand as gVisor Sandbox
    participant GW as AX Gateway
    participant LLM as 大模型 API

    Dev->>K8s: ax apply -f task.yaml
    K8s->>Ctrl: Watch 事件触发 (Task Pending)
    Ctrl->>Worker: 调度 Actor 实例 (关联 Workspace)
    Worker->>Sand: 初始化 runsc 沙箱 (挂载 CoW 文件系统)
    
    rect rgb(240, 248, 255)
        Note over Sand,Worker: 阶段一：计算执行与请求发射
        Sand->>Sand: 执行初始思考与本地脚本
        Sand->>GW: 发起 LLM 流式推理请求
        GW->>GW: 校验域名白名单与脱敏审计
        GW->>LLM: 转发 Prompt
    end

    rect rgb(255, 245, 238)
        Note over Worker,Sand: 阶段二：亚秒级挂起 (Suspend)
        Worker->>Worker: 探测到网络 I/O 阻塞等待
        Worker->>Worker: 冻结 Actor 内存页，交出 CPU 配额
        Note right of Worker: 节点 CPU 占用归零！
    end

    rect rgb(240, 255, 240)
        Note over Worker,Sand: 阶段三：唤醒复苏 (Resume)
        LLM-->>GW: 首包 Token 到达 (TTFT)
        GW-->>Worker: 唤醒中断信号
        Worker->>Worker: 毫秒级重构内存上下文
        Worker->>Sand: 恢复进程调度
        Sand->>Sand: 消费 Token，执行 Bash 单元测试
    end

    Sand->>Worker: 回合结束，产出最终 Commit
    Worker->>Ctrl: 更新 Task Status 为 Completed
    Ctrl->>K8s: 写回 etcd
    Dev->>K8s: ax watch 收到完成信号
```

> **图 2**：一个 Turn 的控制流与数据流：声明经控制器落到 Worker，沙箱在计算与等待之间切换，Gateway 在出站路径上做白名单与脱敏。

这张时序图解释了密度的来源：CPU 只在 `Sandbox` 执行本地脚本或工具时被占用；等待 LLM 与人工审批的阶段，Actor 处于挂起态。控制面写回 etcd 的是 `Task` 状态，不是每一轮的内存页。

---

## §6 生产落地先防三类静默失败：降级、漏配与存储错配

AX 的多数事故不是组件崩溃，而是配置看起来生效、实际没有生效。三类静默失败的共同点是健康检查看不到，只有安全审计、依赖安装或并发恢复时才会暴露。

| 静默失败 | 表面症状 | 根因 | 防御动作 |
| --- | --- | --- | --- |
| 沙箱降级 | Task 正常运行，但能看到宿主机信息 | RuntimeClass 缺失或 containerd 回退到 runc | 开启 `strictSandboxValidation`，拒绝非 `runsc` 节点 |
| 网关漏配 | `pip`/`npm` 超时，Agent 陷入重试 | 元数据域名与下载 CDN 域名不同 | 用 `ax inspect gateway --audit-logs` 生成补丁 |
| 存储错配 | 并发恢复时尾延迟明显抬升 | CoW 差分层落在网络盘 | 差分层使用本地 NVMe，完成后异步归档 |

> **表 1**：三类静默失败都不体现在组件存活探针上，必须用运行时校验、出口审计与存储选型分别设门禁。

### 沙箱降级：Task 能跑，但隔离已经消失

- **事故现象**：Task 运行顺畅，但安全扫描发现 Agent 能看到宿主机的 `/proc/cpuinfo` 与物理网卡；
- **底层根因**：节点未正确配置 `RuntimeClass`，或 containerd 配置回退到裸 `runc`；
- **防御准则**：在 `ax-webhook` 中启用 `strictSandboxValidation: true`，未命中 `runsc` 的节点严禁创建 `Task`。

### 网关漏配：依赖装不上，Agent 却只会重试

- **事故现象**：`pip install` 频繁 `ReadTimeout`，Agent 不明所以地循环重试；
- **底层根因**：依赖工具的元数据服务与包下载 CDN 往往不是同一个域名，只放行主域名不够；
- **防御准则**：用 `ax inspect gateway <name> --audit-logs` 查看被拦截域名，再按审计日志补白名单。

### 存储错配：挂起恢复被网络盘拖成尾延迟

- **事故现象**：并发唤醒升高时，Resume 尾延迟明显抬升，出现 I/O 等待尖刺；
- **底层根因**：`Workspace` 差分层挂在低性能 NFS 或普通分布式块存储上，无法承受并发 CoW 随机读写；
- **防御准则**：差分层强制使用节点本地 NVMe；任务完成后再异步把最终产物推到远程对象存储。

---

## 总结与重点回溯

AX 的工程价值在于把 Agent 的“声明、隔离、恢复、排障”拆成可独立验证的四层，而不是把复杂度藏进一个 CLI。只要四层合同有一层没闭合，表面上的成功就会在安全审计或并发恢复时暴露。

判断一次 AX 部署是否可信，可以按本文顺序反查：RuntimeClass 是否真的生效、四份清单是否只通过引用装配、Turn 等待期是否真的让出 CPU、生产陷阱是否有对应的观测与门禁。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| AX 是集群级基础设施而非 Agent 框架 | 若只需单机提示词编排，引入 AX 属于过度设计 | §1 | 图 1 |
| 控制面只写期望状态 | 控制器或 Webhook 不可用时，声明无法落地 | §1、§4 | 图 1 |
| gVisor RuntimeClass 必须在节点侧就绪 | 节点未安装 `runsc` 时会静默回退 `runc` | §2、§6 | 表 1 |
| 四份清单通过引用装配 | 引用对象缺失时 Task 停在失败态 | §3 | 图 1 |
| `apply` 幂等而 `watch` 只观测 | CLI 不是状态存储，断线不影响控制器调和 | §4 | 图 2 |
| 等待期必须挂起并释放 CPU | 快照过大或存储过慢时，恢复尾延迟会抬升 | §5、§6 | 图 2、表 1 |
| Gateway 白名单要覆盖元数据与 CDN 域名 | 只放行主域名会导致依赖安装超时 | §6 | 表 1 |
| CoW 差分层应落在本地 NVMe | 网络盘在并发恢复时成为瓶颈 | §6 | 表 1 |

> **表 2**：本文八条核心判据的成立前提、失效边界与正文证据位置回溯。

*(注：文中的恢复时延与并发规模用于说明状态机行为，不是生产压测结果；实际表现取决于快照大小、节点存储与上游模型延迟。系列下一篇将拆解 Agent Substrate 如何在单 Worker 内组织大量 Actor。)*

---

## 参考资料与权威出处

1. **Google AX 开源项目代码仓库**：[github.com/google/ax](https://github.com/google/ax)
2. **Google AX 官方快速上手与架构规范**：[agentexecutor.io/docs/getting-started](https://agentexecutor.io/docs/getting-started)
3. **Google gVisor 架构与安全模型**：[gvisor.dev/docs/architecture_guide/](https://gvisor.dev/docs/architecture_guide/)
4. **Kubernetes CRD 与 Operator 设计规范**：[kubernetes.io/docs/concepts/extend-kubernetes/operator/](https://kubernetes.io/docs/concepts/extend-kubernetes/operator/)
5. **Model Context Protocol (MCP) 生产规范与集成**：[modelcontextprotocol.io](https://modelcontextprotocol.io)
