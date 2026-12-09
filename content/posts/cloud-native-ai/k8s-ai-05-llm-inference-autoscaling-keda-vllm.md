---
title: "基于 KV Cache 使用率与排队深度的 KEDA 推理服务弹性伸缩"
description: "云原生 AI 算力与大规模大模型调度架构第 5 篇：为什么传统的基于 CPU/内存利用率或 HTTP QPS 的 HPA 弹性策略在 vLLM/Triton 大模型推理集群中失效？深入剖析大模型推理的动态批处理（Continuous Batching）与显存预分配机制，详解 vLLM 的核心指标（排队深度、KV Cache 使用率、TTFT），并给出基于 Prometheus 与 KEDA 构建生产级智能自动伸缩引擎的完整落地实践。"
publishedAt: "2026-11-21"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "KEDA"
  - "vLLM"
  - "HPA"
  - "弹性伸缩"
  - "KV Cache"
  - "Prometheus"
  - "AI算力"
series: "云原生 AI 与 K8s 大模型调度内核"
featured: false
draft: false
---

**TL;DR：** 把 vLLM、Triton 或 TensorRT-LLM 部署到 Kubernetes 时，直接沿用微服务的 HPA 方案——按 CPU 利用率或 HTTP QPS 扩容——往往同时踩中两个极端：要么长期不扩容，请求在队列里持续堆积；要么少量请求就触发大规模 GPU 副本扩张，预算迅速失控。

根因不在 HPA 本身，而在于推理负载的饱和度并不投影到 CPU 与 QPS 上。本文从连续批处理（Continuous Batching）与 KV Cache 预分配出发，说明 vLLM 暴露的排队深度、KV Cache 占用率与 TTFT 为何能表征真实压力，并给出用 KEDA + Prometheus 构建双触发器与防抖策略的生产配置骨架。

## 前言

大模型推理服务看起来像一个 HTTP 服务：有请求、有队列、有超时。但它与传统无状态 Web 服务共享的只有入口协议，资源模型几乎完全不同。模型权重常驻 GPU HBM，KV Cache 在启动时按比例预分配，GPU 的 SM 在连续批处理下被持续填满。

如果继续用 CPU 利用率、宿主内存或 QPS 作为扩容信号，控制面看到的将是一个与真实饱和度脱钩的仪表盘：显存从启动起就接近恒定，CPU 多半空闲，而 QPS 无法区分一个 32K Token 的 Prefill 与一句三 Token 的问候。扩容决策因此必然滞后或过冲。

> **核心命题卡**
> - **核心问题**：在 GPU 显存预分配与连续批处理的前提下，如何用可观测的推理运行时指标，驱动不震荡、不过冲的 Kubernetes 弹性伸缩？
> - **核心判断**：CPU、宿主内存与 QPS 都不是推理饱和度的有效代理；排队深度与 KV Cache 占用率才是可直接触发扩容的一手信号，TTFT 则是验证扩容是否生效的业务结果指标。
> - **适用边界**：面向自托管 vLLM/Triton 等暴露 Prometheus 指标的推理服务；托管 API 或无指标导出的黑盒服务需要改用网关侧排队与延迟代理指标。
> - **跳读索引**：传统信号为何失效 → §1；黄金三指标 → §2；KEDA 桥接与防抖 → §3；生产 ScaledObject → §4；判据回溯 → §末。

---

## §1 为什么 CPU 利用率与 QPS 无法度量推理饱和度

大模型推理不是无状态的纯 CPU 计算，它的资源模型与显存布局打破了传统微服务的三条假设：

```mermaid
flowchart LR
    subgraph TraditionalHPA["传统 HPA 假设 (大模型场景全盘失效)"]
        CPU["CPU 利用率 > 80%"] -.->|"失效：GPU 计算为主，CPU 基本空闲"| Scale["触发扩容"]
        RAM["RAM 内存 > 80%"] -.->|"失效：模型常驻 GPU HBM，Host 内存平稳"| Scale
        QPS["HTTP QPS > 500"] -.->|"失效：长上下文 1 个请求计算量抵 100 个短请求"| Scale
    end

    subgraph LLMReality["大模型推理底层真实物理状态"]
        StaticVRAM["显存预先 90% 锁死 (vLLM 预分配 KV Cache Blocks)"]
        ContinuousBatching["连续批处理使 GPU 利用率常态维持在 95%+"]
        RequestAsymmetry["请求不对称性 (32K 输入 vs 100 Token 输出计算量相差百倍)"]
    end
```

> **图 1**：传统 HPA 的三类信号在推理负载上同时脱钩——CPU 空闲、宿主内存平稳、QPS 无法表达单请求计算量差异。

### 1.1 显存预分配让利用率从启动起就失去区分度

在启动 vLLM 或 TGI 时，默认参数 `--gpu-memory-utilization 0.9` 会在进程启动阶段一次性向系统申请约九成物理显存。
- 这部分显存除存放固定的模型权重外，绝大部分被初始化为空闲的 KV Cache Block 池（类似操作系统启动时划分页表）；
- 从 Prometheus 的 `container_gpu_memory_used_bytes` 看过去，该 Pod 的显存占用从启动那一刻起就接近恒定，无论当前有一百个并发请求还是完全空闲；
- 因此，以显存阈值作为扩容信号，要么永远不触发，要么在启动后立刻误触发。

### 1.2 连续批处理让 GPU 利用率长期处于高水位

在连续批处理（Continuous Batching）机制下，只要队列中存在待处理 Token，GPU 的 Streaming Multiprocessor（SM）就会被矩阵乘法指令持续填充。
- 即使系统只处理两个轻量请求，监控也可能把 GPU 计算利用率渲染为接近饱和；
- 调度器若直接以“GPU 利用率高”为扩容依据，就会为极少量请求扩出多张昂贵的 A100/H100 节点；
- GPU 利用率适合判断“卡是否在干活”，不适合判断“现有副本是否已经服务不过来”。

### 1.3 QPS 无法表达请求计算量的数量级差异

Web 接口中，每个请求的耗时通常处于同一量级；大模型推理则不是：
- 一个 32,000 Token 的长文档摘要，Prefill 阶段涉及 $O(N^2)$ 的全注意力矩阵运算，消耗数十秒算力与数 GB 的 KV Cache；
- 一句“你好”只有几个 Token，计算耗时通常在毫秒级；
- 因此，单纯统计 QPS 无法反映后端真实负载：一个长请求就可能挤爆显存，而一百个短请求系统仍可能游刃有余。

| 传统信号 | 在推理负载上的表现 | 失效根因 |
| --- | --- | --- |
| CPU 利用率 | 多半空闲 | 计算主要发生在 GPU |
| 宿主内存 | 相对平稳 | 权重与 KV Cache 位于 GPU HBM |
| HTTP QPS | 与计算量弱相关 | 单请求计算量可相差数量级 |

> **表 1**：三类传统信号都只能观测到与 GPU 服务能力弱相关的侧面。

---

## §2 穿透表象：vLLM 暴露的三个黄金指标

要实现精准扩缩容，必须读取推理引擎内部运行时指标。以 vLLM 暴露的 `/metrics` 为例，可直接用于弹性决策的指标可以收敛为三类：

```mermaid
flowchart LR
    subgraph GoldenMetrics["vLLM 推理核心黄金指标体系"]
        M1["vllm:num_requests_waiting<br/>(排队等待请求数)"] --> S["KEDA 核心触发器"]
        M2["vllm:gpu_cache_usage_factor<br/>(KV Cache 物理块占用率)"] --> S
        M3["vllm:time_to_first_token_seconds<br/>(TTFT 首字延迟分位数)"] --> S
        S -->|"PromQL 综合计算负载压力"| HPA["Kubernetes HPA 控制器"]
    end
```

> **图 2**：KEDA 从 vLLM 指标中提取排队深度、KV Cache 占用率与 TTFT，经 PromQL 聚合后喂给 HPA。

### 2.1 `vllm:num_requests_waiting`：排队深度是最直接的扩容信号

- **物理含义**：已到达服务、但因 GPU 显存或算力没有空闲 Slot 而滞留在排队队列中的请求数；
- **判断边界**：健康的大模型服务应接近零排队。一旦 `num_requests_waiting > 0` 且持续数秒，说明所有在线副本的批处理通道都已满载；
- **使用方式**：它反映的是“当前已经服务不过来”，适合作为最紧急的扩容触发器，而不是用于长期容量规划。

### 2.2 `vllm:gpu_cache_usage_factor`：KV Cache 占用率给出提前量

- **物理含义**：在预分配的显存池中，当前被推理上下文实际占用的物理 Block 比例（值域 0.0 ~ 1.0）；
- **警戒区间**：工程上通常把 0.80~0.85 视为高度饱和预警区；一旦逼近 1.0，vLLM 将触发抢占机制（Preemption），把部分请求的 KV Cache 释放或换出到 Host 内存；
- **代价**：被抢占的请求后续必须重新执行 Prefill 重计算（Recomputation），表现为明显的尾延迟抖动；
- **使用方式**：在占用率突破预警区间时提前扩容，比等排队堆积后再扩容更平滑。

### 2.3 TTFT 与 TPOT：验证扩容是否真正改善体验

- **TTFT（Time to First Token）**：首 Token 延迟，主要反映 Prefill 阶段的排队与计算开销；
- **TPOT（Time Per Output Token）**：Token 生成速率，反映 Decoding 阶段的显存带宽与并发负荷；
- **使用方式**：二者不适合直接作为扩容触发器，但适合作为结果指标，验证扩容后用户体验是否恢复；
- **边界**：TTFT 对输入长度高度敏感，跨请求聚合时必须先按输入长度分桶，否则分位数会被长请求主导。

---

## §3 KEDA 如何把自定义 PromQL 接入原生 HPA

Kubernetes 原生 HPA 无法直接消费复杂的自定义 PromQL 表达式。KEDA 在这里承担的是桥接角色：把 Prometheus 查询结果转换为 HPA 可消费的外部指标。

```mermaid
flowchart TD
    subgraph KEDAArchitecture["KEDA 弹性调度链路"]
        Pods["vLLM 推理 Pods (暴露 /metrics)"] -->|"抓取指标"| Prom["Prometheus 时序数据库"]
        Prom -->|"执行 PromQL 查询"| KEDA["KEDA Operator & Metrics Server"]
        KEDA -->|"转换并喂送自定义指标"| HPA["原生 Kubernetes HPA"]
        HPA -->|"下发扩缩容指令"| Deploy["vLLM Deployment / StatefulSet"]
    end
```

> **图 3**：KEDA 不替代 HPA，而是把 Prometheus 的 PromQL 结果转换成 HPA 能读取的外部指标，再由 HPA 执行扩缩容。

### 3.1 冷启动代价决定了扩容要快、缩容要慢

大模型容器镜像体积大，模型权重加载到 GPU 显存通常需要数十秒到数分钟，冷启动代价远高于普通 Web 服务。
- **扩容必须敏感**：排队一旦出现就应尽快增加副本，否则请求会在队列中持续恶化；
- **缩容必须保守**：流量瞬时低谷就销毁 Pod，反弹时会遭遇分钟级的冷启动空窗；
- **实现方式**：在 HPA `behavior` 中设置较长的缩容稳定窗口（例如十分钟量级，按镜像与权重加载实测调整），并限制单次缩容步长。

---

## §4 生产级 ScaledObject：双触发器与防抖边界

下面的配置骨架把排队深度与 KV Cache 占用率并列为两个触发器，并为扩容与缩容分别设置不对称策略。阈值是起点而非结论，必须按模型、输入长度分布与实测冷启动时间回归调整。

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: qwen-72b-inference-scaler
  namespace: ai-serving
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: qwen-72b-vllm
  # 不变量：保留最低副本数，避免流量归零后全部冷启动
  minReplicaCount: 2
  # 不变量：以 GPU 预算上限约束最大副本数，防止扩容击穿成本边界
  maxReplicaCount: 16
  # 不变量：两次缩容评估之间留出冷却期，避免指标抖动引发反复伸缩
  cooldownPeriod: 300
  # 不变量：轮询间隔应小于业务可容忍的排队恶化时间
  pollingInterval: 15

  advanced:
    horizontalPodAutoscalerConfig:
      behavior:
        scaleUp:
          # 不变量：扩容不设稳定窗口，排队出现即响应
          stabilizationWindowSeconds: 0
          policies:
            - type: Percent
              value: 100
              periodSeconds: 15
        scaleDown:
          # 不变量：缩容稳定窗口必须覆盖冷启动时间，防止刚缩容就反弹
          stabilizationWindowSeconds: 600
          policies:
            - type: Pods
              value: 1
              periodSeconds: 180

  triggers:
    # 触发器 1：排队深度反映“已经服务不过来”，目标阈值按副本平均排队数设定
    - type: prometheus
      metadata:
        serverAddress: http://prometheus-k8s.monitoring.svc:9090
        metricName: vllm_waiting_requests_average
        query: sum(vllm:num_requests_waiting{model_name="qwen-72b"}) / count(vllm:num_requests_waiting{model_name="qwen-72b"})
        threshold: "2"

    # 触发器 2：KV Cache 占用率反映“即将服务不过来”，用于提前扩容
    - type: prometheus
      metadata:
        serverAddress: http://prometheus-k8s.monitoring.svc:9090
        metricName: vllm_gpu_cache_usage_average
        query: avg(vllm:gpu_cache_usage_factor{model_name="qwen-72b"})
        threshold: "0.75"
```

两个触发器不是简单叠加：排队深度负责兜住突发流量，KV Cache 占用率负责在抢占发生前给出提前量。缩容侧则必须让稳定窗口覆盖冷启动时间，否则一次短暂的流量低谷就会换来数分钟的推理空窗。

---

## 总结与重点回溯

大模型推理的弹性伸缩，本质上不是“把 HPA 换成 KEDA”，而是把扩容信号从通用基础设施指标切换到推理引擎的运行时状态。CPU、宿主内存与 QPS 描述的是机器在不在忙；排队深度与 KV Cache 占用率描述的是服务还能不能接住下一个请求。

一旦这条信号链建立，KEDA 只是把 PromQL 结果翻译成 HPA 能消费的指标，真正决定稳定性的仍是阈值、冷却期与扩容步长是否与冷启动代价匹配。下表把本文的关键判据压缩成可回溯索引：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| CPU、宿主内存与 QPS 不能作为推理饱和度代理 | GPU 计算为主、权重常驻 HBM；若推理跑在 CPU 或指标缺失则不成立 | §1 | 图 1、表 1 |
| 排队深度是“已过载”的直接信号 | 需引擎暴露 waiting 队列指标；无指标的黑盒服务需网关侧代理 | §2.1、§3 | 图 2 |
| KV Cache 占用率用于提前扩容 | 阈值需按模型与上下文长度回归；逼近 1.0 会触发抢占与重计算 | §2.2、§4 | 图 2 |
| 扩容快、缩容慢的不对称策略 | 冷启动为分钟级时成立；若权重可秒级加载可缩短稳定窗口 | §3.1、§4 | 图 3 |
| TTFT/TPOT 用作结果指标而非触发器 | 需按输入长度分桶；跨桶聚合的分位数不可直接比较 | §2.3 | 图 2 |

## 参考资料

- vLLM: High-throughput and memory-efficient LLM serving engine: <https://docs.vllm.ai/>
- KEDA: Kubernetes Event-driven Autoscaling Specification: <https://keda.sh/>
- Kubernetes Horizontal Pod Autoscaler (HPA) Metrics API: <https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/>
- 站内关联：[从虚拟内存到 PagedAttention：后端工程师的注意力显存漫谈](/writing/virtual-memory-to-paged-attention-for-backend-engineers)
