---
title: "CRD 多版本无损演进、Hub-and-Spoke 转换与 etcd 存储迁移"
description: "Kubernetes Operator 与 Controller-Runtime 内核第 4 篇：深入拆解自定义资源（CRD）从 v1alpha1 到 v1beta1、v1 的多版本生命周期演进。详解 Hub-and-Spoke（星型拓扑）模型、conversion.Hub 与 conversion.Convertible 双向转换接口，分析无损数据往返（Lossless Round-tripping）的 Annotation 暂存设计，以及利用 kube-storage-migrator 完成 etcd 底层数据平滑升迁的生产全流程。"
publishedAt: "2026-11-26"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "Operator"
  - "CRD"
  - "Conversion Webhook"
  - "API演进"
  - "etcd"
series: "Kubernetes Operator 与 Controller-Runtime 内核"
featured: false
draft: false
---

**TL;DR：** 生产平台不能要求成百上千个业务方同步改 YAML 再停机升级。Kubernetes 的声明式 API 允许同一资源以多个版本被读写，但 etcd 只持久化一个存储版本。本文拆解 Hub-and-Spoke 如何把 N 个版本的网状转换收敛为 O(N)，解释 `conversion.Hub` / `Convertible` 的契约，并给出基于 Annotation 的无损往返与 `kube-storage-migrator` 的存量数据迁移路径。

## 前言

CRD 的版本演进有一个容易被低估的约束：客户端并不共享同一个发布节奏。旧版 Operator、业务方脚本、巡检工具可能仍在使用 `v1alpha1`，而平台团队想尽快把存储版本推进到 `v1`。

如果为了升级而要求所有客户端同时切换，升级就变成一次全站停机；如果放任每个版本各自直连，转换逻辑会随版本数量平方增长。Conversion Webhook 解决的正是这个夹缝：让多版本并存，同时把 etcd 的物理格式收敛到单一版本。

> **核心命题卡**
> - **核心问题**：如何在不停机、不要求客户端同步升级的前提下，让同一 CRD 的多个版本并发读写，而 etcd 只保存一个稳定存储版本？
> - **核心判断**：版本转换必须收敛为 Hub-and-Spoke 星型拓扑，所有 Spoke 只与 Hub 双向转换；无法被 Hub 表达的字段必须显式暂存，否则一次写入就会造成永久丢失。改 `storage: true` 只影响新写入，存量数据仍需迁移工具重写。
> - **适用边界**：适用于需要长期兼容多客户端版本的 CRD；单版本内部字段调整或可接受停机重建的资源，不必引入 Conversion Webhook 与迁移链路。
> - **跳读索引**：网状 vs 星型拓扑 → §1；Hub/Convertible 契约与转换时机 → §2；无损往返 → §3；存储迁移 → §4；总结反查 → 文末

---

## §1 为什么 N 个版本不能两两直连：网状转换的 O(N²) 债务与星型拓扑的收敛

假设 CRD 有 3 个版本，要让任意版本客户端读取其他版本写入的数据，最朴素的做法是给每对版本写一份双向转换。版本少时还能忍受，版本一多就会失控。

```mermaid
flowchart LR
    subgraph Mesh["完全网状转换模型 (复杂度 O(N^2))"]
        direction LR
        V1["v1alpha1"] <-->|"转换逻辑"| V2["v1beta1"]
        V2 <-->|"转换逻辑"| V3["v1"]
        V1 <-->|"转换逻辑"| V3
    end

    subgraph HubSpoke["Hub-and-Spoke 星型拓扑 (复杂度 O(N))"]
        direction LR
        Spoke1["v1alpha1 (Spoke)"] <-->|"ConvertTo / ConvertFrom"| Hub["v1 (Hub 中心枢纽)"]
        Spoke2["v1beta1 (Spoke)"] <-->|"ConvertTo / ConvertFrom"| Hub
    end
```

> **图 1**：网状模型把转换责任摊到每对版本之间；星型模型把责任收敛到 Hub，Spoke 只关心自己与 Hub 的映射。

两种拓扑的差异不只是代码行数：

| 维度 | 全网状 Mesh | Hub-and-Spoke 星型 |
| --- | --- | --- |
| 转换通道数量 | `N(N-1)` 条单向或 `N(N-1)/2` 对双向 | `N-1` 组 Spoke↔Hub |
| 复杂度随版本增长 | `O(N²)` | `O(N)` |
| 新增版本的成本 | 需要与所有存量版本建立映射 | 只需实现与 Hub 的一对转换 |
| 主要失效模式 | 环形转换、路径不一致、字段在多次跳转中丢失 | Hub 表达不了的字段需显式暂存 |

> **表 1**：Hub-and-Spoke 用“所有版本都经过 Hub”换取线性复杂度，代价是 Hub 必须成为字段语义的唯一权威。

为什么 controller-runtime 强制星型？因为转换的方向越多，越难保证“A→B→C”和“A→C”得到同一结果。把所有路径压成 Spoke→Hub→Spoke 后，任意两个版本之间的转换只有一条确定的组合路径，审计和测试都从平方级降到线性级。

---

## §2 为什么转换契约只有两个接口：API Server 在内存里完成版本协调

`sigs.k8s.io/controller-runtime/pkg/conversion` 只定义了两个核心接口。接口越窄，越不容易在版本演进中绑死实现。

```go
// 不变量：Hub 是类型标记；Spoke 必须同时实现 ConvertTo 与 ConvertFrom
// Hub 标记该类型是所有版本转换的中心枢纽
type Hub interface {
    Hub() // 空方法，作为编译期类型标记
}

// Convertible 表示该 Spoke 版本能够与 Hub 版本进行双向映射
type Convertible interface {
    Hub

    // ConvertTo 将自身 (Spoke) 转换为 Hub 版本
    ConvertTo(dst Hub) error

    // ConvertFrom 从 Hub 版本还原为自身 (Spoke)
    ConvertFrom(src Hub) error
}
```

转换发生在 API Server 的请求路径上，而不是控制器里。客户端请求哪个版本，API Server 就从 etcd 读出存储版本，再按需调用 Webhook 转换：

```mermaid
flowchart LR
    Client["客户端使用 v1beta1 请求 GET /apis/.../v1beta1/redisclusters/my-redis"] --> APIServer["kube-apiserver"]
    APIServer --> ReadEtcd[("从 etcd 读取持久化数据<br/>(存储版本当前为 v1 Hub)")]
    ReadEtcd --> Check{"客户端请求版本 == 存储版本?"}
    Check -- "是" --> ReturnDirect["直接序列化并返回客户端"]
    Check -- "否" --> CallWebhook["调用 Conversion Webhook POST /convert"]
    CallWebhook --> Exec["执行 Spoke.ConvertFrom(Hub)"]
    Exec --> SendResp["返回转换后的 v1beta1 给客户端"]
```

> **图 2**：转换对客户端透明，但每次跨版本读写都多了一次 API Server 到 Webhook 的网络往返；版本命中存储版本时才能短路。

这里有一个常被忽略的性能边界：`GET` 单个对象、`LIST` 大量对象、`CREATE` 与 `UPDATE` 都会触发转换，但触发次数不同。`LIST` 的转换成本与返回对象数量线性相关，因此大列表在跨版本读取时比单对象读取更容易放大延迟。

---

## §3 为什么无损往返必须依赖 Annotation 暂存：Hub 表达不了的字段不能静默丢失

版本演进时，字段的生命周期并不对称。`v1alpha1` 里的 `spec.legacyTimeout` 可能在 `v1` 中被废弃；如果转换只拷贝共有字段，这个值在写入 etcd 的那一刻就消失了。

更隐蔽的是“往返丢失”：`v1alpha1` 客户端写入 `legacyTimeout`，经 `ConvertTo(v1)` 存盘；另一个仍用 `v1alpha1` 的工具读回时，字段已经不存在。它不会报错，只会让旧客户端看到一份被悄悄改写的配置。

| 字段类型 | Hub 能否表达 | 转换策略 | 失败后果 |
| --- | --- | --- | --- |
| 共有字段 | 能 | 直接映射 | 无 |
| 语义演进字段 | 能 | 显式类型/枚举转换 | 映射错误会导致语义漂移 |
| Hub 不存在的历史字段 | 不能 | 序列化暂存到 Annotation，读回时还原 | 不暂存则永久丢失 |

> **表 2**：无损往返的关键不是“把所有字段都塞进 Hub”，而是承认 Hub 有表达边界，并为边界外的字段设计显式暂存。

controller-runtime 提供的官方做法，是把 Spoke 的完整对象序列化后写入 Hub 的 Annotation，读回时再提取：

```go
// v1beta1 版本的实现
package v1beta1

import (
    ctrlconversion "sigs.k8s.io/controller-runtime/pkg/conversion"
    "github.com/example/api/v1"
)

// ConvertTo 将 v1beta1 转换为 v1 (Hub)
func (src *RedisCluster) ConvertTo(dstRaw ctrlconversion.Hub) error {
    // 不变量：共有字段显式映射，Hub 无法表达的字段必须暂存而非丢弃
    dst := dstRaw.(*v1.RedisCluster)

    // 1. 常规共有字段直接拷贝
    dst.ObjectMeta = src.ObjectMeta
    dst.Spec.Replicas = src.Spec.Replicas

    // 2. 字段语义演进映射
    // 在 v1beta1 中是 string 类型的 Mode ("Cluster" / "Standalone")
    // 在 v1 中演进为强类型的枚举 ArchitectureType
    dst.Spec.Architecture = v1.ArchitectureType(src.Spec.Mode)

    // 3. 处理 v1 中不存在的 v1beta1 独有字段
    // 将整个 src 打包暂存入 Hub 的 metadata.annotations 中
    return ctrlconversion.EnforceLocalObject(src, dst)
}

// ConvertFrom 从 v1 (Hub) 还原为 v1beta1
func (dst *RedisCluster) ConvertFrom(srcRaw ctrlconversion.Hub) error {
    // 不变量：先还原共有字段，再用暂存数据覆盖 Spoke 独有字段
    src := srcRaw.(*v1.RedisCluster)

    // 1. 共有字段反向还原
    dst.ObjectMeta = src.ObjectMeta
    dst.Spec.Replicas = src.Spec.Replicas
    dst.Spec.Mode = string(src.Spec.Architecture)

    // 2. 从 Hub 的 annotations 中提取此前暂存的 v1beta1 独有字段
    return ctrlconversion.ExtractLocalObject(src, dst)
}
```

这个机制的代价也要说清楚：Annotation 会随对象一起进入 etcd，暂存内容越大，对象体积越大；如果暂存的是整个旧对象，还需要注意它可能包含 `status` 等不应回写的字段。无损不等于无成本。

---

## §4 为什么改 `storage: true` 不等于存量数据已迁移：物理格式漂移与重写路径

CRD 可以声明多个 `served: true` 的版本，但只能有一个 `storage: true`。这个字段只决定“以后新写入的数据用哪个版本序列化”，不会回头改写 etcd 里已有的旧对象。

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: redisclusters.cache.example.com
spec:
  conversion:
    strategy: Webhook
    webhook:
      clientConfig:
        service:
          name: redis-operator-webhook
          namespace: ai-operators
          path: /convert
      conversionReviewVersions: ["v1"]
  versions:
    # 不变量：served 控制对外版本，storage 控制 etcd 唯一物理格式
    - name: v1alpha1
      served: true
      storage: false # 不再接收新写入
    - name: v1beta1
      served: true
      storage: false
    - name: v1
      served: true
      storage: true  # 唯一持久化版本
```

存量数据的风险在移除旧版本时才爆发：etcd 里仍有 `v1alpha1` 的 JSON，而 API Server 已经找不到对应的解码器，读取会直接失败。因此下线 `v1alpha1` 之前，必须先把存量对象重写为 `v1`。

```mermaid
flowchart LR
    Tool["kube-storage-migrator 控制器"] -->|"1. 扫描全部 RedisCluster 资源"| APIServer["kube-apiserver"]
    APIServer -->|"2. 自动触发 Conversion 转换为 v1"| Tool
    Tool -->|"3. 发送无变更的 PUT 更新写回"| APIServer
    APIServer -->|"4. 按照最新的 storage: true 重新写回 etcd"| Etcd[("etcd (物理格式更新为 v1)")]
```

> **图 3**：迁移工具并不直接改 etcd，而是借 API Server 的转换与写入路径做一次原地重写；这也是它能复用 Conversion Webhook 的原因。

迁移的顺序可以收敛成三步：

1. **先上线 Hub 与所有 Spoke 的转换**，确认新旧版本双向读写都能通过。
2. **再把 `storage: true` 切到 Hub**，让新写入使用新格式。
3. **最后运行 `kube-storage-migrator` 重写存量**，确认无旧格式残留后，才允许移除旧版本。

| 阶段 | 动作 | 验证点 | 回退方式 |
| --- | --- | --- | --- |
| 1 | 部署 Conversion Webhook | 跨版本 GET/LIST/CREATE/UPDATE 全部通过 | 关闭 Webhook，恢复单版本 |
| 2 | 切换 storage 版本 | 新对象以 Hub 格式写入 | 改回旧 `storage: true` |
| 3 | 重写存量数据 | etcd 中无旧版本物理格式 | 保留旧版本代码与解码器直至验证完成 |

> **表 3**：迁移不是一次开关操作，而是“转换可用 → 新写入切换 → 存量重写 → 旧版本下线”的顺序约束。

---

## 总结与重点回溯

CRD 多版本演进的难点不在“写一个转换函数”，而在维持一条可验证的路径：任意版本写入、任意版本读回，字段语义不漂移，etcd 的物理格式最终收敛。Hub-and-Spoke 把转换关系压成线性，Annotation 暂存补上 Hub 的表达边界，迁移工具则把“逻辑上已经升级”变成“物理上真正升级”。

这三者缺一不可：只有星型拓扑，历史字段仍会在转换中丢失；只有字段暂存，网状转换的复杂度仍会失控；只有存储版本切换而没有存量重写，旧格式数据会在某次版本下线时集中爆雷。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 所有 Spoke 只与 Hub 双向转换 | 需要选定唯一 Hub；多 Hub 会重新引入网状路径 | §1、§2 | 图 1、表 1 |
| `ConvertTo` / `ConvertFrom` 必须成对实现 | 单边实现会在回读方向暴露类型断言或字段缺失 | §2 | 图 2、代码块 |
| Hub 无法表达的字段必须 Annotation 暂存 | 暂存内容会增大对象体积，且需避免回写 `status` 等派生字段 | §3 | 表 2、代码块 |
| `served` 与 `storage` 是两个独立开关 | 混淆两者会导致误以为“已切换存储版本” | §4 | YAML、表 3 |
| 切换 `storage: true` 不迁移存量数据 | 旧格式残留会在移除旧版本解码器时集中失败 | §4 | 图 3、表 3 |
| 存量重写必须走 API Server 转换路径 | 直接改 etcd 会绕过 Conversion Webhook 与合法性校验 | §4 | 图 3 |

## 参考资料

- Kubernetes Documentation: Custom Resource Definition Versioning: <https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/>
- OpenAPI Specification (v3.0.0): Structural Schemas in Kubernetes.
- Kubernetes Enhancement Proposal (KEP-598): CRD Conversion Webhooks.
- 站内关联：[架构契约破损探测器：Protobuf/JSON Schema 兼容性红线](/writing/schema-breaking-detector)
