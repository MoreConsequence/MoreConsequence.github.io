---
title: "分布式事务工程演进 2PC/3PC 阻塞困境、SAGA 状态机编排与本地消息表"
description: "直击分布式事务的核心物理困境：从 2PC 协调者宕机同步阻塞、3PC 脑裂局限，到 SAGA 逆向补偿状态机与本地消息表（Transactional Outbox + CDC）生产级落地实战。"
publishedAt: "2026-08-30"
updatedAt: "2026-12-07"
tags: ["分布式事务", "2PC", "SAGA模式", "本地消息表", "CDC", "系统设计"]
draft: false
featured: true
series: "分布式共识与高可用容错"
---

# 分布式事务工程演进 2PC/3PC 阻塞困境、SAGA 状态机编排与本地消息表

**TL;DR：** 分布式事务的本质，是在不可靠网络与独立自治的数据库之间模拟单机 ACID 的工程妥协。2PC 以跨网络排他锁换取强一致，协调者一旦在提交前崩溃，参与者就陷入既不能提交也不能回滚的悬挂状态；3PC 用超时投票缓解阻塞，却在网络分区下引入脑裂。现代微服务转向 BASE：长链路用 SAGA 正向执行加幂等逆向补偿，单向解耦用本地消息表加 CDC，把双写风险压回单库本地事务。

## 前言

单体数据库的 ACID 依赖三个本地前提：redo/undo log 负责原子性与持久性，行锁与 MVCC ReadView 负责隔离性，而所有事务共享同一个内存总线、同一个 OS 调度器与同一个物理时钟。

一旦订单、库存、支付被拆进三个独立数据库，这些前提会同时消失：锁争用跨过了网络，崩溃域彼此独立，没有任何本地机制能替另一个库做决定。工程界因此分化出三条路线，它们的差别不在 API，而在愿意为一致性持有锁多久、失败后由谁负责收口。

> **核心命题卡**
> - **核心问题**：跨独立数据库的业务操作，如何在网络分区、协调者崩溃与重复投递下，仍然收敛到可解释的最终状态？
> - **核心判断**：一致性强度与锁持有周期是一对硬约束。2PC 把锁跨网络持有，换取提交瞬间的原子可见；SAGA 把锁收缩进各服务本地事务，用可重试的逆向补偿换取吞吐；Outbox 只处理单向事件，用单库事务消除双写窗口。
> - **适用边界**：需要跨库原子可见且能接受同步阻塞的遗留系统可用 XA；跨部门长链路且每个正向步骤都能定义补偿时用 SAGA；仅需可靠通知下游时用 Outbox + CDC。无法定义补偿语义的操作不适用 SAGA。
> - **跳读索引**：单机 ACID 为何失效 → §1；2PC 阻塞与 3PC 脑裂 → §2；SAGA 补偿状态机 → §3；Outbox + CDC → §4；选型矩阵 → §5；反查 → §末。

---

## §1 单机 ACID 为何不能平移：共享内存总线退化成了不可靠网络

单体数据库的 ACID 并不神秘：原子性与持久性靠 redo/undo log 的推进与回滚，隔离性靠内存行锁与 MVCC ReadView，而这一切共享同一个 CPU 内存总线、同一个 OS 调度器与同一个物理时钟。

微服务拆分后，订单库、库存库与支付库落在不同物理机上，两条前提同时消失：

1. **网络往返取代内存总线**：单机锁争用是纳秒级，跨网络 RPC 往返、超时与重试是毫秒级，量级差可达数个数量级；
2. **崩溃域与时钟解耦**：A 库提交成功后，B 库随时可能掉电、超时或单向丢包，没有任何本地机制能替它做决定。

所以分布式事务不是把 ACID 原样搬过去，而是在承认网络不可靠之后，重新选择“在哪一层持锁、在哪一刻对外可见”。这也正是 2PC、SAGA 与本地消息表三条路线的分水岭。

---

## §2 2PC 为何必然阻塞：协调者把最终决定权从参与者手里拿走

两阶段提交（2PC / XA）把一次跨库提交拆成准备与提交两个阶段，由协调者统一收集投票、统一发布决议。它的强一致来自一个简单事实：在收到全局决议前，参与者既不提交，也不释放锁。

![两阶段提交（2PC）协调者单点阻塞困境与 3PC 局限性](../../../public/images/consensus-2pc-coordinator-blocking.svg)

> **图 1**：2PC 的阻塞根因不在“两阶段”本身，而在参与者投出 VOTE_COMMIT 后失去自主决议权——协调者崩溃时，行锁与连接只能原地悬挂。

### 2.1 准备阶段与提交阶段各做了什么

1. **准备阶段（Prepare Phase）**：
   - 协调者（Coordinator）向所有参与者（Participants）发送 `Prepare` 请求；
   - 各参与者在本地执行 SQL、写 redo/undo log，锁定行级资源，但暂不提交事务；
   - 参与者向协调者回复 `VOTE_COMMIT` 或 `VOTE_ABORT`。
2. **提交阶段（Commit Phase）**：
   - 若全员回复 `VOTE_COMMIT`，协调者先持久化 Commit 决策日志，再广播 `Global_Commit`；
   - 参与者执行本地提交、释放锁，并回复 `ACK`；
   - 若任一参与者投反对票或超时未响应，协调者广播 `Global_Rollback`。

### 2.2 协调者宕机为何会留下悬挂事务

真正的风险窗口是“已经投票、结果尚未落地”的 indoubt 状态：参与者锁定资源并投出 `VOTE_COMMIT`，协调者却在写 Commit 日志前崩溃。此时参与者既不知道全局结果是提交还是回滚，只能继续持有行级排他锁等待协调者恢复。

这段等待没有本地超时兜底。擅自提交可能与其他参与者的回滚结果冲突，擅自回滚又可能违背已经发出的提交决议。悬挂时间一长，行锁与连接池被持续占用，故障会从单个事务扩散成整库不可用。

### 2.3 3PC 为何没有成为工业救星

三阶段提交把 Commit 拆成 `CanCommit` $\to$ `PreCommit` $\to$ `DoCommit`，并给参与者加入超时机制：超时未收到指令，就按预设方向推进。它缓解了协调者崩溃后的无限等待，却把风险转移到了网络分区。

假设协调者已经决定回滚，但某个参与者因分区没有收到指令，超时后按规则自行提交。分区两侧于是执行了相反的操作，同一笔业务在不同副本上留下互斥结果——这就是 3PC 用超时换阻塞所支付的脑裂代价。

结论是：3PC 降低的是“协调者崩溃”这一类故障的阻塞概率，并没有消除“分区下决议不一致”的可能，因此金融与电商核心链路极少直接使用裸 3PC。

---

## §3 SAGA 用逆向补偿换掉跨库长锁：吞吐与隔离性不可兼得

SAGA 由 Hector Garcia-Molina 与 Kenneth Salem 在 1987 年提出，出发点很直接：与其让一个事务跨多个数据库持锁，不如把它拆成一串本地事务，失败时反向执行补偿。

![微服务最终一致性双雄：SAGA 补偿模式 vs 本地消息表](../../../public/images/consensus-saga-vs-outbox.svg)

> **图 2**：SAGA 把跨库长锁拆成多个本地短事务，正向路径零跨库持锁；代价是中间状态对外可见，且每个正向步骤都必须配一个幂等补偿。

### 3.1 正向序列与逆向补偿的数学模型

一个分布式长事务由若干本地事务组成：

$$\mathcal{T} = [T_1, T_2, T_3, \dots, T_n]$$

每个正向事务 $T_i$ 都对应一个补偿事务 $C_i$：

- **正向路径（Happy Path）**：依次执行 $T_1 \to T_2 \to \dots \to T_n$，每个服务本地提交，全程不持有跨库锁；
- **回滚路径（Rollback Path）**：若 $T_k$ 失败，编排器按相反顺序触发 $C_{k-1} \to C_{k-2} \to \dots \to C_1$。

补偿不是数据库回滚：$C_i$ 是一次新的业务操作（退款、还库存、取消订单），因此必须幂等，也必须允许在“前置条件已经变化”的情况下继续执行。

### 3.2 协同式与编排式怎么选

1. **协同式（事件驱动）**：没有中心大脑，Service A 完成后发消息触发 Service B。链路短时耦合低，但参与者一多，事件拓扑会演化为网状调用，排障需要沿消息链逐跳回溯；
2. **编排式（状态机集中编排，工业推荐）**：使用专门的 Saga 协调器（如 Temporal、Cadence、Seata Saga）统一驱动状态机流转，状态与重试策略收敛在一处。

#### 编排式 SAGA 状态机的最小实现

```typescript
// 每个步骤必须自带幂等补偿，编排器只负责顺序与重试
interface SagaStep<TContext> {
  name: string;
  action: (ctx: TContext) => Promise<void>;      // 正向执行 Ti
  compensate: (ctx: TContext) => Promise<void>;  // 逆向补偿 Ci，必须幂等
}

class CreateOrderSagaOrchestrator {
  private steps: SagaStep<OrderContext>[] = [
    {
      name: "CreateOrder",
      action: async (ctx) => await orderService.createPendingOrder(ctx.orderId),
      compensate: async (ctx) => await orderService.cancelOrder(ctx.orderId), // 不变量：重复取消结果一致
    },
    {
      name: "DeductInventory",
      action: async (ctx) => await inventoryService.deductStock(ctx.items),
      compensate: async (ctx) => await inventoryService.releaseStock(ctx.items), // 不变量：还库存按业务单号去重
    },
    {
      name: "DeductBalance",
      action: async (ctx) => await paymentService.chargeAccount(ctx.userId, ctx.amount),
      compensate: async (ctx) => await paymentService.refundAccount(ctx.userId, ctx.amount), // 不变量：退款按流水号幂等
    },
  ];

  async execute(ctx: OrderContext): Promise<boolean> {
    const executedSteps: SagaStep<OrderContext>[] = [];

    for (const step of this.steps) {
      try {
        console.log(`Executing Step: ${step.name}`);
        await step.action(ctx);
        executedSteps.push(step); // 只记录已成功的步骤，补偿边界由此确定
      } catch (err) {
        console.error(`Step ${step.name} failed! Starting compensation...`, err);
        await this.rollback(executedSteps, ctx);
        return false;
      }
    }

    await orderService.markOrderSuccess(ctx.orderId);
    return true;
  }

  private async rollback(executedSteps: SagaStep<OrderContext>[], ctx: OrderContext) {
    // 不变量：严格逆序补偿 Cn -> ... -> C1
    for (const step of executedSteps.reverse()) {
      let retries = 3;
      while (retries > 0) {
        try {
          console.log(`Compensating: ${step.name}`);
          await step.compensate(ctx);
          break;
        } catch (compensateErr) {
          retries--;
          if (retries === 0) {
            // 补偿耗尽后必须转人工工单，不能静默丢弃
            console.error(`CRITICAL: Compensation failed for ${step.name}`, compensateErr);
          }
        }
      }
    }
  }
}
```

### 3.3 补偿设计的两条物理红线

1. **补偿必须最终成功**：补偿逻辑要幂等且无条件收敛；网络超时会触发重试，因此补偿里不应再校验“业务是否还允许取消”这类会随时间变化的前置条件。补偿耗尽重试后必须进入人工工单，而不是静默丢弃。
2. **SAGA 不提供隔离性**：从 $T_1$ 提交到 $T_k$ 失败回滚之间，中间状态对其他事务可见。例如库存刚被释放，其他请求可能读到“未扣减”的瞬时状态。通常用 `PENDING` 冻结态、预留额度或版本号把中间状态挡在业务查询之外。

---

## §4 本地消息表加 CDC：把双写窗口压回单库本地事务

多数业务并不需要双向回滚，只需要“A 系统本地成功后，可靠地通知 B 系统”。典型例子是支付成功后发短信、加积分、清空购物车、失效缓存。

### 4.1 应用层双写为何必然丢消息

```typescript
// ❌ 反例：两次写入不在同一个事务内
async function handlePaymentSuccess(orderId: string) {
  await db.updateOrderPaid(orderId); // 1. 本地提交
  await kafka.send("order_paid_topic", { orderId }); // 2. 跨系统发送
}
```
- 第 1 步成功后进程 OOM 或掉电，第 2 步永远不会执行，消息丢失；
- 颠倒顺序先发消息，则写库失败时下游已经收到通知，造成幽灵发货。

根因不是代码顺序，而是“数据库提交”和“消息发送”属于两个独立事务，应用层无法让它们原子发生。

### 4.2 用单库事务把业务变更与待发消息绑在一起

![本地事务消息表（Transactional Outbox）+ CDC 异步可靠投递全景架构](../../../public/images/consensus-transactional-outbox-cdc-pipeline.svg)

> **图 3**：Outbox 把“业务写入”和“消息落表”放进同一个本地事务，CDC 只读订阅变更日志并投递下游，从而消除应用层的双写窗口。

具体链路只有三步：

1. **同一本地事务**：业务表更新与 `outbox` 插入在同一个数据库事务内提交，要么都成功，要么都失败；
2. **CDC 订阅变更**：Debezium、Canal 等引擎伪装成从库读取 binlog，捕获 `outbox` 的新增行；
3. **下游幂等消费**：投递到 Kafka 或直接调用下游，消费者按消息 ID 去重，允许至少一次投递。

### 4.3 CDC 为何优于定时轮询

1. **不产生业务查询压力**：`SELECT * FROM outbox WHERE status='PENDING' FOR UPDATE` 会持续扫描并加锁，消息量大时与业务查询争用同一份资源；
2. **顺序与位点可恢复**：CDC 按 binlog 位点顺序消费，重启后从上次位点继续，不需要在业务表上维护“已发送”状态；
3. **吞吐由下游决定**：变更捕获是只读的流式读取，不占用业务 SQL 的解析与执行算力，实际吞吐取决于下游消费与批量策略。

---

## §5 三条路线怎么选：先看锁要持多久，再看失败后谁来收口

| 维度 | 两阶段提交 (2PC / XA) | SAGA 状态机编排 | 本地消息表 + CDC (Outbox) |
| :--- | :--- | :--- | :--- |
| **一致性强度** | 强一致（ACID） | 最终一致（BASE） | 最终一致（BASE） |
| **锁持有周期** | **极长**（跨网络 RTT 全程持排他锁） | **极短**（各服务仅持有本地事务锁） | **极短**（单库原子提交，无外部锁） |
| **吞吐能力** | 低（受制于最慢参与者） | 较高（各服务只持本地短事务锁） | 高（受限于本地 DB 与 CDC 管道） |
| **故障恢复** | 协调者宕机易悬挂死锁 | 状态机自动触发逆向补偿 $C_i$ | CDC 按位点重试，下游幂等消费 |
| **适用场景** | 遗留系统、单机房跨同构数据库 | 跨部门、多阶段、必须支持逆向回滚的业务流程 | 单向事件广播、通知、缓存/索引同步、异步解耦 |

> **表 1**：三种方案的差别集中在锁持有周期与失败收口方式——2PC 用阻塞换原子可见，SAGA 用补偿换吞吐，Outbox 只解决单向可靠通知。

选型可以压缩成三条判断：

- **需要跨库原子可见，且能接受同步阻塞**：遗留系统、同构数据库、低频关键操作可用 XA；但要接受协调者故障时的悬挂窗口。
- **跨部门长链路，且每个正向步骤都能定义补偿**：选编排式 SAGA，把状态机与重试策略集中到协调器；无法定义补偿的业务不要强行套用。
- **只需要可靠通知下游**：Outbox + CDC 最省心，因为它把分布式问题降级为单库事务加幂等消费。

---

## 总结与重点回溯

分布式事务没有免费的一致性。2PC 把决定权交给协调者，换来提交瞬间的原子可见，也把阻塞风险集中到了单点；SAGA 把锁收回各服务本地，用补偿换吞吐，代价是中间状态可见与补偿逻辑的长期维护；Outbox 干脆放弃跨库原子性，只保证“本地成功即一定通知到”。

三条路线的共同底线是：任何跨网络写入都必须假定会超时、会重试、会重复。真正决定系统能否收敛的，不是选了哪个协议，而是每个步骤是否幂等、每次失败是否有明确的收口人。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| 2PC 的阻塞来自参与者失去自主决议权 | 协调者在 Commit 日志落盘前崩溃；参与者无法安全单方面推进 | §2.2 | 图 1 |
| 3PC 用超时换阻塞，却引入分区脑裂 | 网络分区导致部分参与者收不到决议；核心交易链路不宜裸用 | §2.3 | 图 1 |
| SAGA 补偿必须幂等且最终成功 | 每个正向步骤都能定义业务补偿；无法补偿的操作不适用 | §3.1、§3.3 | 图 2、代码块 |
| SAGA 不提供隔离性 | 中间状态对外可见，需用 PENDING 态或预留额度隔离 | §3.3 | 图 2 |
| Outbox 用单库事务消除双写窗口 | 业务库与 outbox 同库；CDC 可读取 binlog 或 WAL | §4.2 | 图 3 |
| 下游消费必须幂等 | CDC 至少一次投递，重复消息不可避免 | §4.2、§4.3 | 图 3、表 1 |

---

## 参考资料

- Garcia-Molina & Salem，Sagas (SIGMOD 1987)——长事务拆分与补偿的原始论文，<https://doi.org/10.1145/38713.38742>
- Microservices.io：Transactional Outbox pattern——Outbox 模式的标准描述，<https://microservices.io/patterns/data/transactional-outbox.html>
- Debezium：Outbox Event Router——Outbox → CDC 的生产实现，<https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html>
