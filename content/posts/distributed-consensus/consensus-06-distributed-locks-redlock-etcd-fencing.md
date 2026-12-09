---
title: "分布式锁的工程演进与物理红线 从 Redis Redlock、etcd 租约到 Fencing Token 终极对决"
description: "深度剖析分布式锁在不可靠异步网络中的第一性原理：回顾 Martin Kleppmann 与 Antirez 世纪大辩论，推导 STW 垃圾回收、时钟漂移与异步复制丢锁如何让任何纯内存锁瞬间失效；详解 etcd Raft 租约事务机制，并给出通过单调递增 Fencing Token 在存储层实现严格互斥的工程证明。"
publishedAt: "2026-08-30"
updatedAt: '2026-12-07'
tags: ["分布式系统", "分布式锁", "Redlock", "etcd", "并发控制", "系统架构"]
draft: false
featured: true
series: "分布式共识与高可用容错"
---

**TL;DR：** 给 Redis 加上 `SET lock_key uuid NX EX 10` 或引入 Redlock，并不能自动获得分布式互斥。在不可靠异步网络与抢占式操作系统中，**只依赖锁服务自身的“互斥承诺”在物理上并不成立**：

1. **三大物理失效诱因**：
   - **STW GC 暂停 / 进程休眠**：客户端拿到锁后发生长时间 Stop-the-world GC，期间无法续期，锁在服务端超时释放并被他人抢走；苏醒后的客户端不知情地继续写入，引发数据静默损坏；
   - **系统物理时钟漂移（Clock Jump）**：NTP 同步突变导致 TTL 提前到期；
   - **主从异步复制丢失**：Redis Master 写入锁成功后在同步给 Slave 前宕机，Slave 晋升后两个客户端同时持锁（脑裂）；
2. **etcd CP 模型保证**：基于 Raft 强一致共识与全局单调递增版本号（`Revision`），通过租约（Lease）与原子事务（Txn）消除主从切换丢锁；
3. **终极物理底线（Fencing Token）**：**分布式锁不能单独保证数据安全**，必须由后端存储层（数据库 / S3）配合单调递增的**防护令牌（Fencing Token / 乐观版本号）**，在执行物理写操作时拦截过期旧令牌，才能实现严格互斥。

## 前言

分布式锁最常见的误用，是把“抢到锁”当成“临界区安全”。锁服务能保证同一时刻只有一个客户端持有 key，却不能保证持有者在临界区内不会被操作系统暂停，也不能保证主从切换时旧主已确认的锁不会消失。

本文沿着三条物理失效路径展开：客户端停顿、时钟漂移与复制丢失。先解释 Redlock 为何无法消除这些窗口，再说明 etcd 的 CP 协调能解决哪一层问题，最后把互斥的最终责任落到存储层的 Fencing Token。

> **核心命题卡**
> - **核心问题**：在客户端可能长时间停顿、物理时钟可能跳变、主从可能异步丢数据的条件下，分布式锁如何保证临界区写入不被过期持有者覆盖？
> - **核心判断**：锁服务只能提供“租约期内的大概率互斥”；真正的数据安全必须由存储层用单调递增的 Fencing Token 做最终拦截，锁服务负责发号，存储层负责验号。
> - **适用边界**：适用于跨进程、跨机器的互斥写入与选主场景；单机多线程互斥应直接使用语言级锁或数据库行锁，不应引入分布式锁的额外故障面。
> - **跳读索引**：物理失效路径 → §1；Redis 与 Redlock 局限 → §2；etcd 租约事务 → §3；Fencing Token → §4；选型矩阵 → §5；三道防线 → §6。

---

## §1 异步网络与进程停顿让纯 TTL 锁在物理上失效

2016 年，Martin Kleppmann 发表《How to do distributed locking》，对 Redis 作者 Salvatore Sanfilippo（Antirez）提出的 Redlock 算法做了一次基于异步系统模型的批判。争论的焦点不是 Redis 性能，而是锁服务能否对客户端停顿做出任何承诺。

![分布式锁经典崩溃场景：GC 停顿与锁过期覆盖时序](../../../public/images/consensus-distributed-lock-pitfalls.svg)

> **图 1**：锁的 TTL 在服务端流逝，而客户端的本地停顿不受锁服务控制；两者一旦错位，过期持有者苏醒后仍会写入。

### 1.1 异步模型不提供任何进程暂停上界

在真实分布式系统中，进程运行于不可靠的物理机器与网络之上：

- **网络不可靠**：数据包可能延迟、重排、重复或无限期丢失；
- **进程调度不可靠**：JVM 的 Stop-the-world（STW）垃圾回收、Linux 缺页中断（Page Fault Swap）、操作系统 CPU 抢占式调度切换，随时可能让应用线程暂停数秒至数十秒；
- **物理时钟不可靠**：物理石英晶体受温度影响漂移，NTP 阶跃修正可能导致本地时间瞬间向前或向后跳跃。

### 1.2 GC 停顿让过期持有者在苏醒后继续写入

图 1 的时序可以拆成五步：

1. **Client 1** 向 Redis 成功申请了租约周期为 10 秒的分布式锁 `lock:order`；
2. **Client 1 陷入长时间 STW GC 停顿**（假设持续 15 秒）。在这 15 秒内，Client 1 无法执行任何 CPU 指令，也无法向 Redis 发送心跳续期包；
3. **10 秒后**，Redis 服务端检测到 TTL 超时，物理删除了该锁记录；
4. **Client 2** 发起申请，成功获取到这把已超时的锁，并开始向数据库写入业务状态 `State = B`；
5. **第 15 秒**，Client 1 的 GC 停顿结束。在 Client 1 的内存视角里，自己刚刚成功拿到锁，因此它毫无防备地将旧数据 `State = A` 写入数据库，覆盖了 Client 2 的新数据。

这一时序说明：只要客户端与锁服务之间存在时间差与未受控的本地停顿，任何基于 TTL 单调超时的分布式锁都无法单独保证临界区内的互斥。

---

## §2 Redis 异步复制与 Redlock 的时钟假设留下双主持锁窗口

许多团队试图通过 Redis 哨兵或集群提升锁的可用性，但这会引入新的失效窗口：可用性提高了，互斥性反而更难证明。

### 2.1 异步复制让故障切换可能丢掉已确认的锁

Redis 主从同步是**异步（Asynchronous Replication）**的：

![Redis 主从异步复制与 Sentinel 故障切换导致分布式锁丢失冲突拓扑](../../../public/images/consensus-redis-master-slave-failover-split-brain.svg)

> **图 2**：Master 已向客户端确认加锁，但该写入尚未复制到 Slave；Master 宕机后 Slave 晋升，同一把锁可能被第二个客户端再次获取。

此时，Client 1 和 Client 2 同时认为自己持有同一把锁，锁的互斥性被击穿。这个窗口不依赖极端故障，只要主从复制存在滞后，故障切换就可能触发。

### 2.2 Redlock 把安全性押在五台机器的时钟单调性上

为解决单点主从丢锁，Antirez 提出了基于 5 个独立 Redis 节点的 **Redlock 算法**，要求客户端在多数派 $N/2+1$ 节点上成功获取锁。

但 Kleppmann 指出：**Redlock 依赖所有节点的物理时钟单调性**。如果其中一台机器发生 NTP 时钟跳跃，导致其上的 key 提前过期被释放，网络分区下的多数派判定就会失效。

Redlock 也依然无法抵御客户端本地 GC STW 停顿导致的旧请求覆盖。它解决的是“锁服务本身的高可用”，而不是“持有者停顿后的写入安全”。

---

## §3 etcd 用 Raft 租约与原子事务把抢锁收敛为一次 CP 决策

相比 AP 属性的 Redis，基于 **Raft 强一致共识算法** 的 etcd 提供了 CP 级分布式协调保证。它不能消除客户端停顿，但能消除主从切换丢锁。

![etcd 租约事务与单调递增防护令牌 (Fencing Token) 架构](../../../public/images/consensus-etcd-lease-fencing-token.svg)

> **图 3**：etcd 用 Raft 多数派提交租约与事务，使锁的归属在任意时刻只有一个合法版本；Fencing Token 则把版本顺序传递给后端存储。

### 3.1 全局 Revision 为每次写入提供单调顺序

etcd 维护一个全局递增的 64 位整数 `Revision`。集群内每一次写操作，无论针对哪个 Key，都会使全局 `Revision` 增加。这个单调序号既可用于 Watch 断点续传，也可作为锁的版本依据。

### 3.2 租约绑定存活期，Txn 把抢锁变成一次原子比较

在 etcd 中实现分布式锁的标准协议范式如下：

```go
// 不变量：只有 CreateRevision == 0 的 key 才允许写入，保证同一时刻只有一个持有者
leaseResp, _ := client.Grant(ctx, 10)

txn := client.Txn(ctx).
    If(clientv3.Compare(clientv3.CreateRevision("lock/order_999"), "=", 0)).
    Then(clientv3.OpPut("lock/order_999", "client_uuid", clientv3.WithLease(leaseResp.ID))).
    Else(clientv3.OpGet("lock/order_999"))

txnResp, _ := txn.Commit()
if !txnResp.Succeeded {
    // 不变量：抢锁失败不得盲重试，必须 Watch 该 key 的 Delete 事件后重新竞争
}

// 不变量：KeepAlive 必须在持有期内持续运行，租约过期即视为失去锁
keepAliveChan, _ := client.KeepAlive(ctx, leaseResp.ID)
```

#### Raft 多数派与 Watch 机制消除了主从丢锁与轮询开销

- **Raft 多数派强一致**：Leader 宕机后新当选的 Leader 必然包含最新日志条目，不会发生主从切换丢锁；
- **Watch 机制消除轮询开销**：未抢到锁的客户端通过 `Watch` 监听事件挂起等待，释放时由服务端唤醒，避免 CPU 空转与轮询风暴。

---

## §4 Fencing Token 把互斥的最终责任下沉到存储层

即便使用 etcd，客户端 STW GC 停顿依然不可避免。锁服务可以在租约过期后把锁发给别人，却无法阻止刚苏醒的旧持有者继续写。最后的防线必须在存储层。

### 4.1 存储层只接受严格递增的令牌

1. 客户端获取分布式锁时，锁服务（如 etcd）返回当前锁对应的**全局单调递增序列号**，例如 etcd 的 `CreateRevision` 或自增序号 $T$；
2. 客户端向后端存储（MySQL、PostgreSQL、HBase、S3）发起物理写请求时，必须把 Token $T$ 作为请求参数一同携带；
3. 存储层维护已观察到的最高版本号 $\text{Max\_Token}$，在执行写入时原子校验：

$$\text{Write Status} = \begin{cases} \text{ALLOW and Update } \text{Max\_Token} \leftarrow T, & \text{if } T > \text{Max\_Token} \\ \text{REJECT (拒绝旧请求并报错)}, & \text{if } T \le \text{Max\_Token} \end{cases}$$

这条规则的关键在于：互斥的判断权从锁服务转移到了真正执行写入的存储层。锁可以过期，令牌不会倒退。

### 4.2 单条条件更新即可拦截陈旧令牌

在 MySQL / PostgreSQL 中，利用单条原子 SQL 即可完成 Fencing 拦截：

```sql
-- 不变量：仅当请求令牌严格大于已观察令牌时才允许写入；影响行数为 0 即拒绝陈旧持有者
UPDATE orders
SET status = 'PAID', fencing_token = 302, updated_at = NOW()
WHERE order_id = 999 AND fencing_token < 302;
```

如果受影响行数（`Rows Affected`）为 0，说明此前已有更高版本（如 Token 303）的请求执行完毕，当前苏醒的陈旧请求被数据库底层拦截。

---

## §5 选型取决于业务对吞吐与一致性的真实容忍度

分布式锁不存在通用最优方案，只有在具体业务约束下的代价最小方案。选型应先回答两个问题：并发冲突是否致命？写入是否落在同一存储引擎？

| 业务场景 | 一致性要求 | 推荐方案 | 核心权衡与落地要点 |
| :--- | :--- | :--- | :--- |
| **低成本防重 / 幂等拦截** | 允许极低概率重复（非致命） | **Redis + Lua + Redisson 看门狗** | 吞吐与延迟随部署规模变化，通常明显优于跨节点 CP 协调；适用于定时任务防重触发、短信防刷、缓存击穿重建 |
| **核心业务资产 / 状态机变更** | 绝对不允许并发双写损坏 | **etcd / ZooKeeper + Fencing Token** | 响应受 Raft 往返与选主状态影响；适用于分布式任务调度选主、元数据配置变更 |
| **强资金 / 账户余额扣减** | 零容忍并发冲突 | **数据库行级排他锁（`SELECT FOR UPDATE`）** | 放弃跨系统分布式锁，直接下沉至单数据库引擎行锁或乐观锁；隔离性最强，维护心智负担最低 |

> **表 1**：三类场景的分界线不是“哪种锁更先进”，而是业务能否容忍重复、以及互斥能否收敛到单一存储引擎。

---

## §6 端到端防错体系需要锁服务、CP 协调与存储层三道防线

分布式锁的本质不是追求“完美的锁服务”，而是在不可靠的物理网络与进程调度约束下，构建端到端的防错体系：

- 认清单纯依赖 TTL 超时的局限，警惕 STW GC 与主从切换丢锁；
- 在需要强一致协调时选择 etcd 等 CP 系统；
- 在涉及持久化数据修改的最后一道防线上，必须由存储层通过 Fencing Token 乐观版本号守住底线。

三道防线各司其职：锁服务负责发号与租约，CP 协调负责让锁的归属只有一个合法版本，存储层负责拒绝任何倒序写入。任何一层单独存在，都不足以证明临界区安全。

---

## 总结与重点回溯

分布式锁的风险不在“锁没加上”，而在“锁已经不属于你，你的写请求却还在路上”。STW GC、时钟跳变与异步复制丢失分别从客户端、时钟与复制三条路径制造这个窗口。

可迁移的结论是：把互斥拆成“发号”和“验号”两个动作。锁服务只负责在租约期内发号，存储层用单调令牌拒绝过期号码；只有这样，互斥才不依赖任何单点的时钟或存活假设。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 纯 TTL 锁无法覆盖客户端停顿 | 客户端停顿时间超过租约且无续期时必然失效 | §1 | 图 1 |
| 异步复制会在故障切换时丢锁 | Master 已确认但未复制到多数派时风险最高 | §2 | 图 2 |
| Redlock 依赖节点时钟单调性 | 任一节点 NTP 跳变都可能破坏多数派判定 | §2 | 图 2 |
| etcd 的 Revision 提供全局单调顺序 | 仅在 Raft 多数派提交成功后成立 | §3 | 图 3、代码切片 |
| 租约必须配合 KeepAlive | 续租失败即应视为失去锁，不能继续写入 | §3 | 图 3、代码切片 |
| Fencing Token 必须由存储层原子校验 | 存储层不支持条件写时无法落地 | §4 | 图 3、SQL 切片 |
| 锁服务不能替代存储层互斥 | 只发号不验号时，过期持有者仍可覆盖新数据 | §4 | 图 3 |
| 选型由业务对重复与冲突的容忍度决定 | 忽略存储引擎边界会引入不必要的分布式故障面 | §5 | 表 1 |

> **表 2**：全文判据回溯；每条结论都绑定成立前提与失效边界，避免把“抢到锁”误当成“写入安全”。

---

## 参考资料

- Kleppmann，How to do distributed locking——Redlock 安全性争议与 Fencing Token 论证，<https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html>
- antirez，Is Redlock safe?——Redlock 作者的回应，<http://antirez.com/news/101>
- Redis：Distributed Locks——官方 Redlock 与单实例锁文档，<https://redis.io/docs/latest/develop/use/patterns/distributed-locks/>
- etcd 官方文档——lease 与事务原语，<https://etcd.io/docs/>
