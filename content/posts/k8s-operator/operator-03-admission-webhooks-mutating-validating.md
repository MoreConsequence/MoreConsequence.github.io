---
title: "生产级 Admission Webhooks 的变异校验、证书闭环与安全降级"
description: "Kubernetes Operator 与 Controller-Runtime 内核第 3 篇：深入解构 Kubernetes API 请求进入 etcd 前的关键防御屏障——准入控制链（Admission Chain）。剖析 Mutating 与 Validating Webhook 的执行阶段与拦截器协议，详解基于 controller-runtime 的 Defaulter 与 Validator 接口实现、cert-manager 动态 mTLS 证书注入，以及 failurePolicy 与命名空间豁免防自死锁的生产安全底线。"
publishedAt: "2026-11-25"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "Operator"
  - "Admission Webhook"
  - "准入控制"
  - "安全工程"
  - "CRD"
series: "Kubernetes Operator 与 Controller-Runtime 内核"
featured: false
draft: false
---

**TL;DR：** `Reconcile()` 只能事后补救：非法对象一旦写进 etcd，控制器只能反复报错退避。准入 Webhook 是 API Server 持久化前唯一的主动门禁——Mutating 先补默认与注入，Validating 再守业务不变量。本文拆解准入调用链、controller-runtime 的 Defaulter/Validator 契约、cert-manager 的 mTLS 闭环，以及 failurePolicy 与命名空间豁免如何避免 Webhook 拖垮集群。

## 前言

很多 Operator 教程把 `Reconcile()` 当成一切：对象不合规就返回错误、等待下一次调谐。但这条路径有一个前提——坏对象已经进了 etcd。

当用户提交一份副本数为偶数、版本字段自相矛盾的 `RedisCluster` 时，控制器只能在后台反复失败，API 对象却始终存在。想要在写入前拒绝它，唯一的入口是 `kube-apiserver` 的准入链。

> **核心命题卡**
> - **核心问题**：如何在不牺牲可用性的前提下，把校验与默认值前移到 API 写入边界，并保证 Webhook 自身故障不会让集群“变砖”？
> - **核心判断**：准入能力必须拆成“可变的 Mutating + 只读的 Validating”两段；生产可靠性则取决于证书自动轮转、失败策略与系统命名空间豁免三者的组合，而不是单个 Webhook 的实现质量。
> - **适用边界**：适用于需要跨对象业务不变量、默认值注入或 Sidecar 注入的 CRD/内置资源；纯单对象字段格式约束优先交给 OpenAPI Schema，不必引入 Webhook 的网络往返。
> - **跳读索引**：准入链与阶段语义 → §1；Defaulter/Validator 契约 → §2；mTLS 证书闭环 → §3；failurePolicy 与命名空间豁免 → §4；总结反查 → 文末

---

## §1 为什么 Reconcile 不是守门人：准入链才是写入 etcd 前的唯一主动防线

当客户端通过 `kubectl` 或 SDK 创建、更新资源时，请求并不会直接落盘，而要串行穿越认证、鉴权、变异、Schema 校验与校验五道关卡。任何一道拒绝，请求就停在 API Server 内存里。

```mermaid
flowchart LR
    Req["HTTP 请求<br/>(POST / PUT)"] --> Auth["1. 身份认证与鉴权<br/>(Authentication & RBAC)"]
    Auth --> Mutating["2. 变异准入阶段<br/>(Mutating Webhooks)"]
    Mutating --> Schema["3. OpenAPI Schema 校验<br/>(CRD OpenAPI v3 结构检查)"]
    Schema --> Validating["4. 校验准入阶段<br/>(Validating Webhooks)"]
    Validating --> Etcd[("5. 持久化至 etcd")]
    
    Mutating -.->|"注入默认值 / 注入 Sidecar"| Mutating
    Validating -.->|"检查业务不变量，非法直接 Reject"| Drop["拦截并返回 HTTP 400/403"]
```

> **图 1**：准入链把“拒绝”放在持久化之前，因此脏对象不会进入 etcd，也不会触发后续控制器调谐。

这里最容易混淆的是两个阶段的责任边界：

- **Mutating Webhook** 负责“把对象改成它应该有的样子”：补全 `replicas` 默认值、注入 Sidecar 或日志 Agent。多个 Mutating Webhook 可能被反复调用，直到对象不再变化。
- **OpenAPI Schema 校验** 负责静态结构：字段类型、必填项、正则与枚举。它不理解跨字段业务语义。
- **Validating Webhook** 只读地检查业务不变量，例如集群节点数必须为奇数、配额是否耗尽。它绝不能修改对象，拒绝即返回 HTTP 400/403。

| 维度 | Mutating Webhook | Validating Webhook |
| --- | --- | --- |
| 执行顺序 | Schema 校验之前 | Schema 校验之后 |
| 是否可修改对象 | 可以，且可能多轮触发 | 绝对只读 |
| 典型职责 | 默认值、Sidecar 注入 | 跨字段不变量、配额 |
| 失败后果 | 依赖 failurePolicy 决定放行或拒绝 | 拒绝请求，数据不落 etcd |

> **表 1**：两阶段的顺序不可交换——先补齐对象，再校验最终形态，否则校验看到的是半成品。

为什么顺序不能反过来？如果 Validating 在 Mutating 之前运行，它检查的是用户原始输入，而不是补全后的最终对象；默认值注入后可能产生新的非法组合，却再也没有门禁拦截。Kubernetes 因此把 Mutating 固定在 Schema 之前、Validating 固定在 Schema 之后。

---

## §2 为什么 controller-runtime 把 Webhook 收敛为 Defaulter 与 Validator 两个接口

早期实现 Webhook 需要自己起 HTTPS Server、解析 `AdmissionReview`、拼 JSONPatch（RFC 6902）。`controller-runtime` 把这些管道封装掉，只留下两个业务接口。

```mermaid
flowchart LR
    subgraph ControllerRuntimeWebhook["Controller-Runtime Webhook 架构"]
        Mgr["ctrl.Manager"] --> Server["webhook.Server (监听 9443 端口)"]
        Server --> Handler["admission.Webhook Handler"]
        Handler --> Defaulter["CustomDefaulter<br/>Default(ctx, obj)"]
        Handler --> Validator["CustomValidator<br/>ValidateCreate / ValidateUpdate / ValidateDelete"]
    end
```

> **图 2**：Manager 只负责挂载 Server；真正的业务分叉发生在 Handler 之后——变形走 Defaulter，只读校验走 Validator。

`CustomDefaulter` 的契约很窄：拿到对象、就地补默认值、返回 error。它不应该做网络调用，也不该依赖外部状态，因为默认值必须可重放、可预测。

```go
type RedisClusterCustomDefaulter struct{}

func (d *RedisClusterCustomDefaulter) Default(ctx context.Context, obj runtime.Object) error {
    // 不变量：默认值只补空缺，绝不覆盖用户显式设置
    cluster, ok := obj.(*cachev1alpha1.RedisCluster)
    if !ok {
        return fmt.Errorf("预期 RedisCluster 对象，但收到 %T", obj)
    }

    // 未设置副本数时补 3，保证最小高可用拓扑
    if cluster.Spec.Replicas == 0 {
        cluster.Spec.Replicas = 3
    }
    // 未设置资源规格时注入保底请求，避免 Pod 被调度到无法满足的节点
    if cluster.Spec.Resources.Requests == nil {
        cluster.Spec.Resources = corev1.ResourceRequirements{
            Requests: corev1.ResourceList{
                corev1.ResourceCPU:    resource.MustParse("500m"),
                corev1.ResourceMemory: resource.MustParse("1Gi"),
            },
        }
    }
    return nil
}
```

`CustomValidator` 则按操作类型拆成 `ValidateCreate`、`ValidateUpdate`、`ValidateDelete`。这个拆分不是为了代码好看，而是因为不同操作能看到的上下文不同：更新校验同时拿到新旧对象，删除校验可以检查外部依赖。

```go
type RedisClusterCustomValidator struct{}

func (v *RedisClusterCustomValidator) ValidateCreate(ctx context.Context, obj runtime.Object) (admission.Warnings, error) {
    // 不变量：创建时只校验对象自身，不假设集群里已有同侪
    cluster := obj.(*cachev1alpha1.RedisCluster)
    return nil, v.validateCluster(cluster)
}

func (v *RedisClusterCustomValidator) ValidateUpdate(ctx context.Context, oldObj, newObj runtime.Object) (admission.Warnings, error) {
    // 不变量：更新必须同时满足“版本不倒退”与“最终形态合法”
    oldCluster := oldObj.(*cachev1alpha1.RedisCluster)
    newCluster := newObj.(*cachev1alpha1.RedisCluster)

    // 禁止在不停机状态下跨大版本降级
    if oldCluster.Spec.Version > newCluster.Spec.Version {
        return nil, field.Forbidden(
            field.NewPath("spec", "version"),
            "不支持从高版本向低版本降级",
        )
    }
    return nil, v.validateCluster(newCluster)
}

func (v *RedisClusterCustomValidator) validateCluster(c *cachev1alpha1.RedisCluster) error {
    // 不变量：节点数必须为奇数，保证 Raft/Gossip 选主有明确多数派
    if c.Spec.Replicas%2 == 0 {
        return field.Invalid(
            field.NewPath("spec", "replicas"),
            c.Spec.Replicas,
            "Redis 集群主节点数量必须为奇数，防止脑裂",
        )
    }
    return nil
}
```

注意：Validator 里返回的 `field.Invalid` 会变成用户看到的错误信息，路径要精确到字段，否则排障成本会转移到平台团队。

---

## §3 为什么 mTLS 证书必须交给 cert-manager 闭环，而不是手工签发

`kube-apiserver` 与 Webhook Server 之间必须走双向 TLS。API Server 不会把包含敏感对象的 `AdmissionReview` 明文发给一个未经验证的端点，Webhook 也要确认调用方确实是 API Server。

手工用 OpenSSL 签一张固定有效期的证书，短期能跑，长期一定会遇到证书过期：Webhook 端点握手失败，所有匹配规则的写请求同时被拒。证书生命周期因此不该由人来记。

```mermaid
flowchart LR
    Issuer["cert-manager Issuer / ClusterIssuer"] --> Cert["Certificate CRD (自签名/企业内部 CA)"]
    Cert --> Secret["自动生成并轮转 Secret (tls.crt, tls.key)"]
    Secret --> Pod["挂载至 Operator Webhook Pod (9443 端口)"]
    Cert --> Injector["cert-manager cainjection-controller"]
    Injector -->|"自动将 CA 证书 Base64 刷入"| Cfg["MutatingWebhookConfiguration<br/>ValidatingWebhookConfiguration<br/>(caBundle 字段)"]
```

> **图 3**：cert-manager 把“签发、挂载、轮转、回填 caBundle”收敛成一条声明式链路，人工只声明证书应该存在，不参与有效期管理。

落地时只需要一个注解，并把 `caBundle` 留空：

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: redis-cluster-validating-webhook
  annotations:
    # 不变量：caBundle 由 cert-manager 注入，模板中必须保持为空
    cert-manager.io/inject-ca-from: ai-operators/webhook-server-cert
webhooks:
  - name: vrediscluster.kb.io
    clientConfig:
      service:
        name: redis-operator-webhook-service
        namespace: ai-operators
        path: /validate-cache-example-com-v1alpha1-rediscluster
      # 占位为空，控制器会在证书轮转后自动回填根 CA
      caBundle: ""
    rules:
      - apiGroups: ["cache.example.com"]
        apiVersions: ["v1alpha1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["redisclusters"]
        scope: "Namespaced"
    admissionReviewVersions: ["v1"]
    sideEffects: None
    timeoutSeconds: 5
```

这里有一个常见误区：注解写的是 `Certificate` 的命名空间/名称，不是 `Secret`。cert-manager 会读取该 Certificate 对应的 CA，再写入所有引用它的 Webhook 配置；写错引用对象，`caBundle` 就会一直为空，握手失败却被误判成 Webhook 逻辑错误。

---

## §4 为什么 failurePolicy 与命名空间豁免决定 Webhook 会不会拖垮整个集群

最危险的故障不是 Webhook 校验写错，而是 Webhook 自身不可用：Pod 崩溃、Service 没有端点、证书过期。此时 API Server 必须决定——是拒绝所有匹配请求，还是放行。

```mermaid
flowchart LR
    subgraph Safeguards["生产级 Webhook 三重防死锁护栏"]
        S1["护栏 1: failurePolicy 权衡<br/>(Fail 严格模式 vs Ignore 宽容模式)"]
        S2["护栏 2: 严格 namespaceSelector 豁免<br/>(kube-system / ai-operators 绝对放行)"]
        S3["护栏 3: 超时限制 timeoutSeconds: 3~5s<br/>(杜绝 API Server 线程连接耗尽)"]
    end
```

> **图 4**：三道护栏分别回答“失败时怎么办”“哪些命名空间永远不拦”“一次调用最多等多久”，缺任何一道都可能把局部故障放大成集群级故障。

`failurePolicy` 没有普适答案，取决于“漏放一个坏对象”和“拒绝所有合法写请求”哪个代价更高：

| 策略 | 行为 | 适用场景 | 主要风险 |
| --- | --- | --- | --- |
| `Fail`（默认） | Webhook 超时或不可用时拒绝请求 | 金融、计费、安全边界等强一致场景 | Webhook 故障会阻断所有匹配资源的写入 |
| `Ignore` | 记录告警并放行请求 | 监控、日志等非关键 Sidecar 注入 | 故障期间可能写入未经校验的对象 |

> **表 2**：failurePolicy 的本质是故障时的可用性/一致性取舍，不是“严格更好”或“宽松更安全”。

第二道护栏是命名空间豁免。永远不要让 Webhook 监听 `kube-system`、`kube-public`、`kube-node-lease` 以及 Operator 自己所在的命名空间，否则 Webhook 挂掉后，连修复它的 Pod 都无法创建。

```yaml
    namespaceSelector:
      matchExpressions:
        # 不变量：控制面与 Webhook 自身命名空间必须永远绕过准入
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values: ["kube-system", "kube-public", "kube-node-lease", "ai-operators"]
```

第三道护栏是超时预算。`timeoutSeconds` 应按照“API Server 能承受的阻塞时间 + 下游依赖的 P99”来设定；图中的 3~5 秒只是起步参考，不是实测基准。把它设得过长，Webhook 故障时会占满 API Server 的并发连接，放大故障面；具体取值需要结合集群规模与调用链实测。

---

## 总结与重点回溯

准入 Webhook 的价值不在于“多写一个校验函数”，而在于把错误挡在 etcd 之外，并把默认值固定在对象最终形态里。它同时引入了一条新的故障路径：Webhook 不可用时，API Server 的写请求也会被牵连。

因此生产设计要同时回答两个问题：校验逻辑是否只读、可重放；Webhook 自身故障时，集群是否还有可用的修复通道。前者决定数据质量，后者决定故障半径。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| Mutating 必须先于 Schema 与 Validating | 依赖 API Server 固定阶段顺序；自定义代理层若打乱顺序，校验将看到半成品 | §1 | 图 1、表 1 |
| Validating 必须只读且返回字段级错误 | 一旦在 Validator 中修改对象，审计与重放都会失真 | §1、§2 | 图 1、图 2 |
| 默认值逻辑必须可重放、无外部依赖 | Defaulter 中做网络调用会让准入延迟不可控 | §2 | 图 2、代码块 |
| mTLS 证书应由 cert-manager 自动轮转 | 依赖 cert-manager 与正确的 `inject-ca-from` 引用；手工证书必然遇到过期窗口 | §3 | 图 3、YAML |
| `failurePolicy: Fail` 只用于强一致资源 | 用于非关键注入时，Webhook 故障会放大为写入中断 | §4 | 图 4、表 2 |
| 系统命名空间必须被 `namespaceSelector` 排除 | 未排除时，Webhook 故障会阻断自身修复 Pod 的创建 | §4 | 图 4、YAML |
| `timeoutSeconds` 需按调用链预算设定 | 固定照搬数值会在不同规模集群下失效；过长会耗尽 API Server 并发 | §4 | 图 4 |

## 参考资料

- Kubernetes Documentation: Dynamic Admission Control: <https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/>
- Kubernetes API Reference: `AdmissionReview` and `AdmissionRequest` specifications.
- cert-manager Documentation: Automated TLS Certificate Management: <https://cert-manager.io/docs/>
- 站内关联：[Webhook 签名设计与验签实践：Raw Body HMAC-SHA256 避坑指南](/writing/service-webhook-hmac)
