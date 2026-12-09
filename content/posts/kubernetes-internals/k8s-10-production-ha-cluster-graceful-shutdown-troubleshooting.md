---
title: "生产集群零 502 滚动发布、preStop 优雅停机与 etcd 故障排查"
description: "在承载亿级流量的生产集群中，如何做到高频滚动发布不丢任何一个在飞请求？深度推导为什么直接发送 SIGTERM 会导致瞬时 502 Bad Gateway 频发的异步竞态物理成因；详解结合 preStop 睡眠、EndpointSlice 传播时延与应用层优雅下线的‘零 502 终极解决方案’；深入 etcd 生产调优核心：8GB 配额扩容、碎片整理（defrag）与 WAL fsync 磁盘毛刺治理；倾囊相授生产一线最硬核的五大经典故障（Pending、CrashLoopBackOff、Evicted、Terminating 假死）全景物理排查决策树。"
publishedAt: "2026-06-21"
updatedAt: "2026-12-06"
tags: ["Kubernetes", "生产高可用", "优雅停机", "零502", "etcd调优", "故障排查", "SRE", "面试题", "系统设计"]
category: "系统架构设计与资深实战"
draft: false
featured: false
series: "Kubernetes 架构内核与生产实战"
---

## 前言

滚动更新已经配好，发版时客户端仍会稳定看到一批 502。原因通常不是业务没处理 SIGTERM，而是两条链路在并行：Kubelet 几十毫秒内就把信号发到容器，而 EndpointSlice 的变更要经过控制面广播、各节点刷新 iptables/IPVS，才能把 Pod IP 摘干净。

这段 1~3 秒的窗口里，网关仍会把新请求发给已经关闭端口的容器。本文先解释这个竞态，再沿 etcd 容量、Pod 退出码与 Terminating 假死三条排障线，划出每一步该看什么、不该做什么。

> **核心命题卡**
> - **核心问题**：Deployment 已配置滚动更新，为什么每次发版客户端仍会稳定观测到 502 Bad Gateway，以及生产 etcd 与异常 Pod 应如何分层排障？
> - **核心机制**：Kubelet 发送 `SIGTERM` 的链路 A 与 EndpointSlice/iptables 路由摘除的链路 B 完全异步并行，1~3 秒窗口内流量仍会打向已关闭端口的容器；必须用 `preStop: sleep 15` 强行对齐两条链路。
> - **适用边界**：适用于经 Ingress 或 Service（iptables/IPVS 转发）访问的无状态服务；有状态服务强制删除前必须先确认存储卸载与旧节点双写状态。
> - **关键证据**：Endpoints 广播 1~3 秒延迟、etcd 默认 2GB 配额与 bbolt 碎片不归还、退出码 137/143 的物理含义、Terminating 假死的 Finalizer 与 CSI 卸载阻塞。

**TL;DR：** 许多开发团队在微服务上线 Kubernetes 后，自以为配置了 RollingUpdate 滚动发布就能高枕无忧，却在每次业务发版时频繁遭遇客户端监控爆出大量的 **HTTP 502 Bad Gateway 与连接重置（Connection Reset）**。这背后的物理根源在于**容器销毁信号与控制面网络规则下发之间存在致命的异步并行竞态（Race Condition）**：Kubelet 在向容器发送 `SIGTERM` 的那一刹那，EndpointSlice 控制器才刚刚感知到 Pod 下线，跨越全集群数千台节点的 iptables/IPVS 规则刷新需要 1~3 秒的时延，导致在这 1~3 秒内上游网关依然在向正在自杀的 Pod 发送新请求。消除 502 的唯一科学解法，是**在 Pod 生命周期中注入 `preStop: sleep 15`，强行对齐网络下线与进程终结的时序差**。而在控制面底座，etcd 的 8GB 物理配额扩容、定期无损碎片整理（`etcdctl defrag`）与独立 NVMe 盘隔离 WAL fsync，是防范控制面雪崩的生命线；结合对退出码 137（OOM）、143、Terminating 假死的全景排障决策树，彻底筑牢企业生产稳定性护城河。

---

## §1 502 来自 SIGTERM 与路由摘除两条异步链路的时差

```text
# 不变量：四个问题分别指向 502 竞态、etcd 调优、异常排查与 Terminating 假死。
核心架构挑战：
  "你们生产上配置了 Deployment 滚动更新，为什么每次发版客户端依然能监控到大量的 502 Bad Gateway 报错？
   底层到底发生了什么异步竞态？如何设计才能做到真正的‘零 502’发布？
   生产 etcd 遭遇容量打满报警和 WAL fsync 延迟抖动时如何调优？
   如果线上 Pod 出现 CrashLoopBackOff、Terminating 假死或退出码 137，你的完整排查决策链路是什么？"
```

### 1.1 初级候选人的典型翻车点

在考察生产大考与稳定性攻防时，初级候选人常暴露以下实战断层：
- **只会怪“业务代码没写优雅停机”**：以为业务框架处理了 `SIGTERM` 并在 30 秒内 Drain 请求就够了，完全不知道在 Kubelet 发出 `SIGTERM` 的瞬间，上游网关和全网节点根本还没来得及摘除 Pod IP，直接将锅甩给业务；
- **不知道 preStop 睡眠的物理必要性**：无法解释“为什么必须在 preStop 里 `sleep 15` 秒”，甚至以为 sleep 是在无谓地拖慢发布流水线；
- **对 etcd 生产运维两眼一抹黑**：不知道 etcd 默认配额仅 2GB，更不知道高频更新后产生的空洞必须靠 `etcdctl defrag` 整理碎片，否则会出现“虽然执行了 Compaction 但 db 物理文件依然打满爆盘”的离奇故障；
- **排查线上故障毫无章法**：看到 Pod 异常只会盲目 `kubectl delete pod` 重启，分不清退出码 137（OOM Killer 诛杀）与退出码 143（正常 SIGTERM），对 Terminating 假死只会 `--force --grace-period=0` 强删，不知道是底层存储卷卸载失败或 Finalizer 阻塞。

### 1.2 资深工程师的破局切入点

资深 SRE 架构师面对此类稳定性灵魂追问，能够以**“时序竞态对齐与物理分层排障决策”**从容应对：
1. **揭示 502 并行竞态模型**：画出链路 A（容器进程秒级退出的短路径）与链路 B（控制面跨节点同步刷新 iptables/IPVS 的长路径），证明 1~3 秒的时差必然导致流量打向已关端口的容器并触发 TCP RST；
2. **给出工业级“零 502”黄金方案**：
   - `preStop: sleep 15`：硬性挂起容器销毁，等待链路 B 摘除路由；
   - 业务捕获 `SIGTERM` 优雅清退在飞请求；
   - `terminationGracePeriodSeconds: 45~60`：为收尾提供充裕时间；
3. **输出 etcd 调优三大铁律**：
   - 存储配额提升至 `--quota-backend-bytes=8589934592`（8GB）；
   - 物理盘隔离，采用 NVMe SSD 保证 WAL fsync 延时稳定在 10ms 以内；
   - 周期性执行自动化 `etcdctl defrag` 消除空间碎片；
4. **全景排障决策树**：分类秒杀 CrashLoopBackOff（查退出码与 OOMKilled）、Pending（查资源配额与污点容忍）、Terminating 假死（查 Finalizers 与 CSI Volume 卸载状态）。

### 1.3 致命的并行竞态：为什么直接 SIGTERM 必然导致 502？

当你在 Kubernetes 中更新一个 Deployment 时，API Server 会将旧版本 Pod 的 `metadata.deletionTimestamp` 设置为当前时间。
此时，系统内部兵分两路，启动了两条**完全并行、互不等待的异步执行链路**：

```mermaid
%% 不变量：链路 A 与链路 B 并行且互不等待；preStop 的作用就是人为制造等待。
sequenceDiagram
    autonumber
    actor Admin as 运维发布新版本
    participant API as kube-apiserver
    participant Klet as 本地节点 Kubelet
    participant App as 业务容器 (旧版本 Pod)
    participant ESCtl as EndpointSliceController
    participant Proxy as 全集群 kube-proxy (更新规则)
    participant Ingress as 上游网关 (Ingress / Nginx)

    Admin->>API: 1. 触发滚动更新，标记旧 Pod 为 Terminating

    par 链路 A: 容器物理关闭链路 (速度极快: 10~50ms)
        API-->>Klet: Watch 收到 Pod 删除事件
        Klet->>App: 2. 立即向容器内发送 SIGTERM 信号!
        Note over App: 应用收到 SIGTERM，立即关闭 HTTP 监听端口 (Close Listener)
    and 链路 B: 网络路由切除链路 (速度较慢: 1~3 秒)
        API-->>ESCtl: Watch 收到 Pod 删除事件
        ESCtl->>API: 3. 更新 EndpointSlice (将该 Pod IP 剔除)
        API-->>Proxy: 4. 向全集群广播 EndpointSlice 变更
        Proxy->>Proxy: 5. 遍历并刷新内核 iptables / IPVS 转发规则
        API-->>Ingress: 6. 上游 Ingress 收到通知，摘除后端 Pod IP
    end

    Note over Ingress,App: 致命时序差窗口 (持续 1 ~ 3 秒):<br/>Ingress 尚未完成 IP 摘除，继续将客户端新请求路由给该 Pod!
    Ingress->>App: 7. 发送新 TCP SYN 包或 HTTP 请求
    App--xIngress: 8. 内核直接返回 RST (Connection Refused)!
    Ingress-->>Admin: 9. 客户端收到大面积 HTTP 502 Bad Gateway!
```

> **图 1**：链路 A 几十毫秒内发 SIGTERM，链路 B 需要 1~3 秒把 Pod IP 从全网路由摘除。

**物理矛盾推导**：
- **链路 A（杀进程）耗时极短**：Kubelet 收到通知后，几十毫秒内就会向容器主进程发送 `SIGTERM`。主流框架（如 Spring Boot、Gin、Node.js）收到信号后，第一步动作就是立即 `listener.Close()` 停止接受新的 TCP 连接；
- **链路 B（摘路由）链条极长**：从 Controller 发现、修改 EndpointSlice、广播到所有节点、`kube-proxy` 刷新 iptables，通常需要 **1 到 3 秒**；
- **在两者并行的 1~3 秒空窗期内，上游网关（Ingress）和集群内部其他客户端的路由表里，该 Pod 依然是活跃的！** 流量源源不断涌入已关闭端口的容器，Linux 内核直接回复 TCP RST（连接被拒绝），上游网关直接向终端用户抛出惨烈的 `502 Bad Gateway`。

### 1.2 零 502 优雅停机的完整标准解法

要想彻底抹平这个时间差，必须通过强制介入 Pod 的生命周期，让**链路 A 故意停顿等待链路 B 彻底执行完毕**。

```mermaid
%% 不变量：宽限期必须大于 preStop 与业务 Drain 之和，否则收尾阶段会被 SIGKILL。
flowchart LR
    Step1["1. preStop Hook 睡眠 15 秒<br/>阻断 SIGTERM，等待摘除 IP"] --> Step2["2. 上游网关完成路由切除<br/>不再向该 Pod 发送新流量"]
    Step2 --> Step3["3. 15 秒后触发 SIGTERM<br/>应用优雅 Drain 在飞请求"]
    Step3 --> Step4["4. GracePeriod 45~60 秒<br/>防止被 SIGKILL 暴力强杀"]
```

> **图 2**：preStop 睡眠、SIGTERM 优雅退出、宽限期三段组成零 502 的生命周期。

#### 生产黄金配置模板：
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-service
spec:
  replicas: 3  # 不变量：副本数 ≥ 2，滚动发布期间必须始终保留可用后端
  template:
    spec:
      # 留出 45 秒宽限期: 15s preStop + 30s 业务内部优雅停机
      # 不变量：宽限期 > preStop 睡眠 + 业务 Drain 时间，否则收尾阶段被 SIGKILL 强杀
      terminationGracePeriodSeconds: 45
      containers:
      - name: order-service
        image: order-service:v2.1
        lifecycle:
          preStop:
            exec:
              # 关键核心: 强制休眠 15 秒，确保 EndpointSlice 广播与网络切除已在全网彻底生效
              # 不变量：睡眠时长必须覆盖路由传播窗口（1~3 秒）并留足余量，期间端口保持监听
              command: ["/bin/sh", "-c", "sleep 15"]
        ports:
        - containerPort: 8080
        readinessProbe:  # 不变量：Readiness 失败只摘流量，不重启容器
          httpGet:
            path: /healthz/ready
            port: 8080
          initialDelaySeconds: 5
          periodSeconds: 3
```

```mermaid
%% 不变量：preStop 期间端口必须保持监听；提前关闭会让等待失去意义。
flowchart LR
    subgraph WithoutPreStop["方案 A: 未配 preStop 陷阱 (高并发必现 502)"]
        direction TB
        T0A["T=0.0s: 收到通知直接发 SIGTERM"] --> T01A["T=0.05s: 应用关闭端口停止 Accept"]
        T01A --> T05A["T=0.5s: 网关仍发新请求 -> 内核返回 RST (502!)"]
        T05A --> T20A["T=2.0s: 路由规则才姗姗来迟完成切除"]
    end

    subgraph WithPreStop["方案 B: 注入 preStop: sleep 15 (零 502 黄金链路)"]
        direction TB
        T0B["T=0.0s: preStop 睡眠 15s 保持监听"] --> T20B["T=2.0s: 网关与 kube-proxy 完成切除"]
        T20B --> T15B["T=15.0s: 睡眠结束发 SIGTERM Drain 请求"]
        T15B --> T18B["T=18.0s: 优雅正常关闭 (零 502!)"]
    end
```

> **图 3**：未配 preStop 时新请求会打到已关闭端口的容器；preStop 把关闭推迟到路由切除之后。

---

## §2 etcd 的容量、碎片与 fsync 延迟是控制面三条生死线

在大规模高并发集群中，几乎所有的控制面崩溃，最终都会追溯到 **etcd** 的性能瓦解。

```mermaid
%% 不变量：defrag 必须逐节点串行；并发整理会破坏 quorum。
flowchart LR
    subgraph ETCDThreats["etcd 生产三大致命杀手"]
        direction TB
        T1["默认 2GB 配额触顶<br/>触发 NOSPACE 报警，集群彻底禁止任何写入!"]
        T2["碎片率 (Fragmentation) 虚高<br/>历史数据删除后物理空间不释放，bbolt 空闲链表膨胀"]
        T3["WAL 磁盘 fsync 延迟尖刺<br/>磁盘 I/O 阻塞导致 Raft 心跳丢失，集群高频假死切主!"]
    end

    subgraph Solutions["生产级硬核调优防线"]
        direction TB
        S1["启动参数扩容至 8GB:<br/>--quota-backend-bytes=8589934592"]
        S2["CronJob 定期无损碎片整理:<br/>etcdctl defrag"]
        S3["物理专属 NVMe SSD 挂载 WAL 目录<br/>保证 fsync 耗时 < 10ms"]
    end

    T1 ==> S1
    T2 ==> S2
    T3 ==> S3
```

> **图 4**：etcd 的三类故障分别对应配额、碎片与 WAL fsync 延迟，解法各不相同。

### 2.1 为什么删了数据 etcd 物理文件（`db`）还是不缩小？

许多工程师发现，使用脚本清理了集群中数万个无用的 Job 和 Pod 后，etcd 的数据库物理文件大小（`/var/lib/etcd/member/snap/db`）依然居高不下。
这是由 etcd 底层的 **bbolt 存储引擎** 原理决定的：
- 当旧版本数据因 Compaction 被逻辑删除后，bbolt 只是将对应的 B+ 树叶子节点页标记为“空闲（Free List）”；
- **这些空闲页面并不会归还给 Linux 操作系统**，而是留存下来复用给后续的新写入；
- 当碎片率超过 50% 时，不仅浪费宝贵的内存和磁盘，还会导致二分查找变慢。

### 2.2 生产核心 Prometheus 告警规则清单

```yaml
groups:
- name: etcd-production-alerts
  rules:
  # 1. WAL fsync 延迟超过 10ms 告警 (可能导致 Raft 选主震荡)
  # 不变量：fsync P99 持续 2m 突破 10ms，即视为磁盘 I/O 已威胁 Raft 心跳
  - alert: EtcdHighFsyncLatency
    expr: histogram_quantile(0.99, rate(etcd_disk_wal_fsync_duration_seconds_bucket[5m])) > 0.010
    for: 2m
    labels:
      severity: critical
    annotations:
      summary: "etcd 磁盘 WAL fsync P99 延迟突破 10ms，磁盘 I/O 瓶颈严重"

  # 2. 数据库配额使用率超过 80%
  # 不变量：使用率必须早于 100% 触发告警，否则触及 NOSPACE 后集群转为全局只读
  - alert: EtcdDatabaseQuotaFillingUp
    expr: (etcd_mvcc_db_total_size_in_bytes / etcd_server_quota_backend_bytes) > 0.80
    for: 5m
    labels:
      severity: warning
    annotations:
      summary: "etcd 空间配额使用率超过 80%，需尽快执行 defrag 碎片整理"

  # 3. 集群丧失 Leader
  # 不变量：无 Leader 超过 1m 即控制面写入不可用，必须立即介入
  - alert: EtcdNoLeader
    expr: etcd_server_has_leader == 0
    for: 1m
    labels:
      severity: critical
    annotations:
      summary: "etcd 集群无 Leader，控制面已陷入只读或不可用状态!"
```

### 2.3 在线无损碎片整理（Defragmentation）

```bash
# 1. 检查当前 etcd 集群成员的状态与碎片率
# 不变量：DB SIZE 与 IN USE SIZE 的差值即碎片空洞，只看 IN USE 无法发现物理爆盘风险
$ etcdctl endpoint status --write-out=table \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/healthcheck-client.crt \
  --key=/etc/kubernetes/pki/etcd/healthcheck-client.key \
  --endpoints=https://127.0.0.1:2379

# 若 DB SIZE 远大于 IN USE SIZE，说明碎片极其严重!

# 2. 逐节点执行无损碎片整理 (必须一个节点整理完毕健康后再整理下一个!)
# 不变量：defrag 串行执行，单节点整理期间仍由其余成员维持 quorum，禁止并发整理
$ etcdctl defrag --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/healthcheck-client.crt \
  --key=/etc/kubernetes/pki/etcd/healthcheck-client.key
```
整理完成后，物理磁盘文件会瞬间压缩到真实数据大小，消除空间报警隐患。

---

## §3 Pod 异常先按状态与退出码分层，不要直接强删

在面对线上突发告警时，优秀的云原生工程师能够根据 Pod 的状态码与底层物理成因，建立条件反射级的诊断链路。

```mermaid
%% 不变量：退出码 137 需先区分 OOM 与探针强杀；两者处理路径不同。
flowchart LR
    Issue["Pod 状态异常告警"] --> Q1{"当前处于什么状态？"}

    Q1 -- "Pending" --> BranchPending["Pending 诊断"]
    Q1 -- "CrashLoop" --> BranchCrash["CrashLoopBackOff 诊断"]
    Q1 -- "Evicted" --> BranchEvicted["Evicted 诊断"]
    Q1 -- "Terminating" --> BranchTerm["Terminating 诊断"]

    BranchPending --> PCheck{"describe pod Events"}
    PCheck --> P1["调度资源不足 / 污点未容忍 / PVC 未绑定"]

    BranchCrash --> CCheck{"检查退出码 (Exit Code)"}
    CCheck --> C1["137: OOMKilled 或探针超时强杀"]
    CCheck --> C2["143: 优雅退出超时强杀"]
    CCheck --> C3["139: 段错误 Segmentation Fault"]
    CCheck --> C4["0: 无前台常驻进程提前退出"]
    CCheck --> C5["1/255: 抛出未捕获异常 / 配置失败"]

    BranchEvicted --> ECheck["宿主机资源跌破阈值:<br/>磁盘 inode/空间耗尽 或内存不足"]

    BranchTerm --> TCheck{"退出阻塞成因"}
    TCheck --> T1["Finalizer 未解绑卡死删除"]
    TCheck --> T2["存储脱离 (D-State 软锁) CSI 卸载超时"]
```

> **图 5**：按 Pending、CrashLoopBackOff、Evicted、Terminating 四条分支走排障决策树。

### 3.1 容器退出码（Exit Codes）的物理含义备查表

| 退出码 | 物理成因 | 典型生产排查路径 |
| --- | --- | --- |
| **0** | 应用主动正常退出 | 容器没有常驻前台主进程。例如执行了后台命令 `service nginx start`，脚本执行完即退出，容器跟随销毁。改用前台启动：`nginx -g 'daemon off;'` |
| **1 / 2** | 应用程序运行时抛出致命异常 | 环境变量缺失、配置文件格式错误、数据库连线超时。查看 `kubectl logs <pod> --previous` 观察上次崩溃堆栈 |
| **137** ($128+9$) | 进程收到操作系统 **`SIGKILL` (信号 9)** | 1. 查看 `kubectl describe pod`，若包含 `OOMKilled: true`，说明触顶 `limits.memory`，需调大内存或修复内存泄漏；<br/>2. 若无 OOM 记录，查看存活探针（`livenessProbe`）是否因业务卡死连续失败超时触发 Kubelet 物理处决 |
| **139** ($128+11$) | 进程触发 **`SIGSEGV` (段错误)** | 内存越界访问、野指针解引用。通常发生在包含 CGo、JNI 本地代码或底层 C/C++ 共享库损坏的场景，需提取 Core Dump 文件分析 |
| **143** ($128+15$) | 进程收到操作系统 **`SIGTERM` (信号 15)** | Pod 正在被正常销毁或滚动更新，但业务关闭耗时超过了 `terminationGracePeriodSeconds`，最终被系统强杀 |

> **表 1**：常见退出码的物理成因与对应的排查路径。

---

## §4 Terminating 假死先查存储与 Finalizer，再谈强删

在生产排障中，最让运维头疼的一个场景是：
执行 `kubectl delete pod my-pod` 后，Pod 状态停留在 `Terminating` 长达数小时甚至数天，任凭怎么重试都删不掉。

```mermaid
%% 不变量：强制删除只抹除 etcd 记录，不保证宿主机容器与卷已释放。
flowchart LR
    subgraph Stuck["Pod 为什么会卡死在 Terminating？"]
        direction TB
        Reason1["原因 A: 存储卷在宿主机陷入 D-State (不可中断休眠)<br/>CSI 无法完成 Detach，Kubelet 阻断删除"]
        Reason2["原因 B: 资源打了 Finalizers 守护标记<br/>负责清理的外部 Controller 已经挂掉，无人摘除 Finalizer"]
    end

    subgraph Solution["安全且彻底的解套流程"]
        direction TB
        Fix1["第一步: 优先排查并恢复挂载节点网络"]
        Fix2["第二步: 若确定物理无害，Patch 强力清空 Finalizers:<br/>kubectl patch pod my-pod -p #39;{#quot;metadata#quot;:{#quot;finalizers#quot;:null}}#39;"]
        Fix3["第三步: 终极强制删除 (慎用，仅作为最后防线):<br/>kubectl delete pod my-pod --force --grace-period=0"]
    end

    Reason1 --> Fix1
    Reason2 --> Fix2
    Fix1 -. "仍无法释放" .-> Fix3
```

> **图 6**：Terminating 卡死先区分存储 D-State 与 Finalizer 未摘除。

### 生产解套三步法：
1. **先看存储与节点状况**：
   运行 `kubectl describe pod my-pod`，如果看到 `Failed to unmount volume`，登录所在 Node 查看是否有进程占用挂载目录（`fuser -m /var/lib/kubelet/pods/...`）或 CSI 节点异常；
2. **清除僵尸 Finalizer**：
   若该 Pod 或关联 CRD 打了 Finalizer 标记，直接执行原子置空：
   ```bash
   # 不变量：Finalizer 列表归零是 API Server 物理抹除对象的触发条件，不得保留残留条目
   kubectl patch pod my-pod -p '{"metadata":{"finalizers":null}}'
   ```
   etcd 感知到 Finalizer 列表归零后，立即将其从存储中彻底物理抹除！
3. **强制清除（Force Delete）**：
   ```bash
   # 不变量：仅当确认旧节点已停止写入、存储已安全脱离时才可执行，否则有状态数据可能双写损坏
   kubectl delete pod my-pod --force --grace-period=0
   ```
   这会直接告知 API Server 强制从 etcd 摘除对象，跳过等待 Kubelet 汇报的步骤（注意：在有状态数据库中强制删除前务必确认旧节点没有在继续双写数据）。

---

## §5 生产就绪清单把发布、探针、资源与控制面逐项钉死

在将核心业务正式推向 Kubernetes 生产环境之前，请对照以下黄金核对清单（Production Readiness Checklist）逐一闭环：

| 治理维度 | 核心生产基线规范 | 关键风险防线 |
| --- | --- | --- |
| **应用生命周期** | 配置 `preStop: sleep 15` 并预留 45~60s `terminationGracePeriodSeconds` | 抹平 Endpoint 切除与进程停机时间差，根绝 502/RST |
| **健康探针防线** | 区分 Liveness（防死锁重启）与 Readiness（防流量冲刷） | 严禁探针打内部慢 SQL，超时必须大于单次调用延迟 |
| **资源边界治理** | 在线业务不设硬 CPU Limits，按真实 P99 配置 Requests | 防 CFS 内核级 CPU Throttling，保障调度装箱精度 |
| **高可用打散拓扑** | 强制配置 `topologySpreadConstraints` 与 `PodDisruptionBudget` | 杜绝单机硬件故障与节点维护导致业务全量中断 |
| **控制面加固** | etcd 配额扩至 8GB，独占 NVMe 固态盘，定期快照与 defrag | 避免 MVCC 空间写满导致全局只读脑裂 |
| **安全合规底线** | 禁用特权容器 (`privileged: false`)，非 Root 运行与只读根文件系统 | 限制容器逃逸攻击面与宿主机特权污染 |

> **表 2**：生产就绪清单的核心基线规范与风险防线。

---

## §6 工程落地先封住不可逆操作

### 6.1 生产级架构关键避坑守则

1. **绝对不要随意使用 `--force --grace-period=0` 强删 Pod**：强制删除只会直接在 etcd 中抹掉 Pod 记录，但宿主机上的真实容器、孤儿进程或底层 CSI 挂载卷可能依然在运行，极易引发底层数据块并发双写损坏；
2. **警惕 `etcdctl compact` 之后的虚假释放**：Compaction 只会将旧版本标记为墓碑（Tombstone），但底层 bbolt 数据库文件不会自动缩小。必须紧接着在每个 Member 节点上执行 `etcdctl defrag` 才能真正将磁盘空间归还给操作系统；
3. **区分 Liveness 与 Readiness 探针的职责边界**：Readiness 失败只会把 Pod 从 EndpointSlice 踢出，不杀容器；Liveness 失败会直接重启容器。严禁在 Liveness 探针中去执行慢 SQL 或依赖外部第三方接口，否则第三方抖动会导致全集群容器被反复重启雪崩；
4. **深入掌握全链路优雅发布**：通过 preStop 延迟、应用优雅 Drain、Service 路由预摘除三者结合，才构成金融级稳定性的‘零 502’金科玉律。

## 总结与重点回溯

回到开头的问题：配了滚动更新为什么还会 502？因为“停进程”和“摘路由”是两条并行链路，前者几十毫秒完成，后者需要 1~3 秒。preStop 不是拖延发布，而是把停进程推迟到路由摘除之后；宽限期则保证应用有时间 Drain 完在飞请求。

生产稳定性还要看另外两条线：etcd 的配额、碎片与 fsync 延迟决定控制面能不能持续写入；Pod 的状态与退出码决定排障从哪一层开始。Terminating 假死先查存储卸载与 Finalizer，强删只抹 etcd 记录，不保证宿主机资源已释放。

```mermaid
%% 不变量：回顾图只收敛结论，不引入新机制
mindmap
  root((Kubernetes 生产稳定性))
    零 502
      SIGTERM 与路由摘除并行
      preStop 睡眠对齐
      宽限期覆盖 Drain
    etcd
      配额扩容
      串行 defrag
      WAL 独立盘
    排障
      按状态分支
      退出码 137/143
      Terminating 查 Finalizer
    就绪
      探针职责分离
      资源与拓扑约束
```

> **图 7**：生产稳定性判据回顾。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 502 来自停进程与摘路由的异步时差 | 流量经过 Ingress 或 Service 转发 | §1 | 图 1 |
| preStop 睡眠必须覆盖路由传播窗口 | 睡眠期间端口保持监听，否则等待无效 | §2 | 图 2、图 3 |
| 宽限期必须大于 preStop 加业务 Drain | 否则收尾阶段被 SIGKILL，仍可能 502 | §2 | 图 2 |
| etcd 配额、碎片与 fsync 延迟相互独立 | 三者需分别治理，不能靠扩容一项解决 | §2 | 图 4 |
| 退出码 137 要先区分 OOM 与探针强杀 | 两者根因与修复路径不同 | §4 | 表 1 |
| Terminating 假死先查存储与 Finalizer | 强删不保证宿主机资源释放 | §5 | 图 6 |

> **表 3**：六条判据把生产稳定性拆成发布时序、控制面容量、退出码与终态清理四类约束。

## 参考资料与权威规范

1. **RFC 9110**: *HTTP Semantics - Graceful Connection Teardown & 502 Bad Gateway* (datatracker.ietf.org/doc/html/rfc9110).
2. **Kubernetes Official Guidance**: *Container Lifecycle Hooks, PreStop, and Graceful Termination* (kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/).
3. **etcd Production Operations**: *Maintenance, Defragmentation, and Space Quota Tuning* (etcd.io/docs/v3.5/op-guide/maintenance/).
4. **Google Cloud Architecture Center**: *Best practices for terminating pods and graceful node shutdown in Kubernetes*.
5. **Kubernetes Production Troubleshooting**: *Debugging Pods and Exit Code Specifications* (kubernetes.io/docs/tasks/debug/debug-application/debug-pods/).
