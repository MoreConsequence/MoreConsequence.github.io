---
title: "从 Martin Kleppmann 论战 Redlock 到 Fencing Token 的分布式锁物理边界与形式化防御"
description: "深度拆解分布式锁的理论极限、工业实现与正确性证明。从 2016 年分布式领域著名的 Martin Kleppmann 与 Redis 作者 Antirez 针对 Redlock 算法的历史世纪论战切入，剖析异步网络中 GC 停顿、时钟跳变与未持久化重启对分布式锁的毁灭性击穿；推导 Google Chubby 论文中的单调屏障令牌（Fencing Token）数学原理；最后给出 etcd 租约版本控制与数据库乐观校验的生产级全景实践。"
publishedAt: "2026-05-17"
series: "资深工程师面试深度拆解"
tags: ["系统设计", "面试题", "分布式锁", "Redlock", "分布式一致性", "etcd"]
category: "面试深度拆解"
draft: false
featured: false
---

## 前言

“用 Redis 的 `SET NX PX` 加个超时”之所以不是分布式锁的答案，是因为持有者可能在锁过期后毫不知情地醒来。GC 停顿、NTP 阶跃与未持久化重启都不需要攻击者，它们会在正常运行时制造出两个同时自认为合法的持有者。

本文复盘 2016 年 Kleppmann 与 Antirez 关于 Redlock 的论战，重点不在谁对谁错，而在看清“锁服务内部自洽”与“共享资源真正互斥”之间的鸿沟。随后引出 Chubby 的 Fencing Token：只有下游存储亲自拒绝陈旧令牌，互斥才从概率变成断言。

> **核心命题卡**
> - **核心问题**：在纯异步网络、进程任意停顿与物理时钟跳变的现实约束下，分布式锁如何防止旧持有者恢复后覆盖新持有者的写入？
> - **核心机制**：锁服务颁发全局单调递增的 Fencing Token，客户端透传令牌，下游存储以原子条件写（`last_fencing_token < incoming_token`）拒绝陈旧写入。
> - **适用边界**：只有下游存储真正参与 Token 校验时，正确性才成立；仅靠锁服务或客户端二次校验，只能得到效率型的“大概率安全”。
> - **关键证据**：Kleppmann 对 Redlock 的 GC 停顿与 NTP 跳变反例、Chubby 的 Fencing Token 设计，以及 etcd v3 以 Raft Revision 充当单调令牌的工业实现。
> - **跳读索引**：三大幽灵 → §1；Redlock 反例 → §2.2；令牌机制 → §3.2；选型 → §4；全景 → §5；追问 → §6。

**TL;DR：** 在无数工程实践中，“如何设计一个分布式锁”常被表层方案轻描淡写地处理成“用 Redis 执行 `SET key value NX PX`，加个超时时间再用 Lua 脚本释放”。然而在严肃的分布式系统理论中，**仅凭客户端与锁服务自身的协议，在纯异步网络环境下绝对无法保证共享资源的物理互斥性！** 本文深度复盘 2016 年剑桥大学分布式学者 Martin Kleppmann 与 Redis 之父 Salvatore Sanfilippo (Antirez) 关于 Redlock 算法的著名世纪大论战；剖析 Java STW GC 停顿、NTP 时钟跳跃与崩溃恢复如何瞬时粉碎锁的安全性；推导 Google Chubby 论文中**单调递增屏障令牌（Fencing Token）**的形式化防御机制；最后给出针对“效率型（Efficiency）”与“正确性（Correctness）”两类不同业务场景的工业级选型决策树。

---

## §1 进程暂停、网络延迟与时钟跳变让“持有 TTL 锁”在物理上不可靠

在深入锁算法之前，必须首先确立分布式系统的物理模型。现代数据中心在本质上是一个**异步网络（Asynchronous Network）**：
- **进程暂停（Process Pauses）**：Java 的 Full GC Stop-the-World、Go 的调度停顿、操作系统的内存缺页换页（Page Fault）或虚拟化环境下的 CPU 抢占，均能让一个工作线程在无感知的情况下挂起数秒乃至数分钟；
- **网络延迟（Unbounded Network Delays）**：网络数据包在交换机队列中排队、丢包重传，可能遭遇无法预测的任意时长延迟；
- **物理时钟漂移（Clock Drift & Steps）**：服务器的物理晶振受温度和老化影响存在漂移，NTP 守护进程的强制阶跃校准（Clock Step）会导致物理时钟瞬间向前或向后跳变。

在这三大幽灵的纠缠下，单凭“我持有租期（TTL）为 10 秒的锁”这一判断，在物理上是完全不可靠的。

---

## §2 GC 停顿与 NTP 跳变能在同一物理时刻造出两个合法持有者

### 2.1 Antirez 的 Redlock 算法设计

为了解决单个 Redis 实例宕机导致的锁失效，Redis 官方提出了 **Redlock** 算法：
1. 部署 $N$ 个互为独立、没有主从复制的 Redis 节点（通常 $N = 5$）；
2. 客户端按顺序向 5 个节点请求加锁（使用带有唯一随机值的 `SET resource_name my_random_value NX PX 30000`）；
3. 客户端计算获取锁所消耗的时间 $\Delta t = t_{finish} - t_{start}$。当且仅当满足以下两个条件时，判定加锁成功：
   - 在**多数派节点（$\ge \lceil N/2 \rceil + 1 = 3$ 个节点）**上成功获取了锁；
   - 消耗的总时间 $\Delta t$ 远小于锁的有效时间（Validity Time $= TTL - \Delta t$）。
4. 如果获取失败，客户端向所有节点发送释放锁的 Lua 脚本。

### 2.2 Martin Kleppmann 的致命一击：GC 停顿击穿互斥性

2016 年，Martin Kleppmann（经典名著《Designing Data-Intensive Applications》作者）发表了重磅文章《How to do distributed locking》，指出 Redlock 存在严重的理论破绽。

```
Client 1                   Redis Node A, B, C           Shared Storage
   │                               │                          │
   │─── 1. Acquire Lock (TTL=10s) ─>│                          │
   │<── 2. Lock Granted ───────────│                          │
   │                               │                          │
   │   [ JVM GC STW Pause 15s! ]   │                          │
   │   (Client 1 is frozen...)     │                          │
   │                               │                          │
   │                               │ (Lock Expires after 10s) │
   │                               │                          │
   │                           Client 2                       │
   │                              │                           │
   │                              │── 3. Acquire Lock ───────>│
   │                              │<─ 4. Lock Granted ────────│
   │                              │                           │
   │                              │── 5. Write to Storage ───>│ (Write SUCCESS!)
   │                              │                           │
   │   [ GC Ends, Client 1 Awakes ]                           │
   │   (Believes it still holds lock!)                        │
   │                                                          │
   │── 6. Write to Storage ──────────────────────────────────>│ (CORRUPTION! Client 1
   │                                                          │  overwrites Client 2!)
# 不变量：客户端无法感知自身暂停，锁过期后旧持有者仍会自认为合法，仅靠 TTL 恒无法阻止覆盖
```

> **图 1**：GC 停顿击穿 Redlock。锁在第 10 秒过期、Client 2 在第 12 秒完成写入，而 Client 1 在第 15 秒醒来仍带旧锁写——互斥在客户端视角完全成立，在存储侧却已失效。

#### 过程还原：
1. Client 1 向 Redis 集群申请锁，获得成功，租期为 10 秒；
2. **突发灾难**：Client 1 突然遭遇了长达 15 秒的 JVM GC 停顿（Full GC STW）；
3. 在第 10 秒时，Redis 节点上的锁已经物理超时过期；
4. Client 2 申请加锁，成功从多数派节点获得锁；
5. Client 2 向后端共享存储（如文件系统或数据库）写入数据，操作完成；
6. **灾难发生**：Client 1 的 GC 结束，它从挂起的地方醒来。由于进程内部无法感知自己曾被冻结，**Client 1 错误地认为自己依然持有合法的锁**，随即向后端共享存储发送写请求！
7. **数据损坏**：Client 1 的陈旧写入覆盖了 Client 2 的最新数据，分布式互斥性彻底宣告破产！

### 2.3 NTP 时钟跳跃粉碎多数派租期

不仅 GC 停顿，物理时钟的阶跃性跳变同样能瞬间瓦解 Redlock：
1. 假设 5 个 Redis 节点为 A、B、C、D、E；
2. Client 1 从 A、B、C 获得了锁；
3. **时钟跳变**：节点 C 的 NTP 时钟突然向前校准了 10 秒，导致保存在 C 上的锁记录瞬间物理过期；
4. 此时 Client 2 前来申请锁，从 C、D、E 再次获得了多数派批准！
5. **双主并存**：Client 1 与 Client 2 在完全相同的物理时刻，同时认为自己合法持有分布式锁！

---

## §3 只有下游存储校验单调令牌，才在数学上封死陈旧写入

面对 Kleppmann 的质疑，许多初学者试图在客户端加入更复杂的“执行前二次时间校验”。然而 Kleppmann 指出：**在异步网络中，纯粹依靠锁服务自身的客户端校验，在数学上永远无法杜绝“校验通过后、执行完成前”发生暂停或网络延迟！**

### 3.1 屏障令牌（Fencing Token）的形式化定义

早在 2006 年，Google 在其分布式锁服务开山论文《The Chubby lock service for loosely-coupled distributed systems》中，就由系统先驱 Mike Burrows 给出了唯一数学上严格成立的解法：**Fencing Token（屏障令牌）**。

#### 核心公理：
**分布式锁保护的下游目标资源（存储引擎、数据库、文件系统），必须亲自参与一致性校验！**

```
Client 1                        Lock Service                     Shared Storage
   │                                 │                                 │
   │─── 1. Acquire Lock ────────────>│                                 │
   │<── 2. Granted (Token = 33) ─────│                                 │
   │                                 │                                 │
   │   [ Frozen by GC Pause ]        │                                 │
   │   (Lock Expired)                │                                 │
   │                                 │                                 │
   │                             Client 2                              │
   │                                │                                  │
   │                                │── 3. Acquire Lock ──────────────>│
   │                                │<─ 4. Granted (Token = 34) ───────│
   │                                │                                  │
   │                                │── 5. Write(Token=34) ───────────>│ Check: 34 > 0
   │                                │                                  │ MaxToken = 34
   │                                │<─ 6. Write Success ──────────────│ (Write OK)
   │                                                                   │
   │   [ Client 1 Awakes ]                                             │
   │                                                                   │
   │── 7. Write(Token=33) ────────────────────────────────────────────>│ Check: 33 < MaxToken(34)
   │                                                                   │ [REJECTED! Outdated Token]
   │<── 8. Error: Stale Token ─────────────────────────────────────────│ (Data Protected!)
# 不变量：存储侧恒拒绝 token ≤ max_token 的写入，令牌比较与推进必须在同一原子操作内
```

> **图 2**：Fencing Token 拦截陈旧写入。Client 2 的 34 先推进了 `max_token`，Client 1 的 33 到达时被存储层直接拒绝，正确性不再依赖客户端是否清醒。

### 3.2 屏障令牌的运转机制

1. **单调自增序数**：锁服务每次成功授予锁时，不仅返回锁状态，还必须附带一个全局严格单调递增的整数令牌 $\text{Token}$（例如基于 Raft 的日志索引、etcd 的 `create_revision` 或递增计数器）；
   $$\text{Token}_{n+1} > \text{Token}_n$$
2. **客户端透传**：客户端向后端存储发起任何修改请求时，必须在 RPC 载荷或 SQL 语句中显式携带该 $\text{Token}$；
3. **存储端原子断言（Storage-Enforced CAS）**：
   后端存储记录下它所见过的最大令牌值 $\text{Token}_{\max}$。当接收到写请求时：
   - 若 $\text{Token}_{req} > \text{Token}_{\max}$：允许写入，并原子性更新 $\text{Token}_{\max} = \text{Token}_{req}$；
   - 若 $\text{Token}_{req} \le \text{Token}_{\max}$：判定该请求来自于某个已经过期失效的旧客户端，**直接无情拒绝执行，并返回错误**！

#### 数据库层面的原子落地：
在关系型数据库中，屏障令牌天然契合乐观并发控制（OCC）：
```sql
-- 仅当传入的 fencing_token 大于当前行记录的最大 token 时才允许修改
-- 不变量：条件判断与 token 推进在同一条 UPDATE 内原子完成；affected rows 为 0 即陈旧令牌，业务必须按失败处理
UPDATE order_settlement
SET status = 'PROCESSED',
    settled_amount = 500.00,
    last_fencing_token = :current_token
WHERE order_id = :order_id
  AND last_fencing_token < :current_token;
```
如果 Client 1 醒来后尝试执行上述 SQL，由于受影响行数（`affected rows`）为 0，写操作被物理拦截，彻底杜绝数据覆盖！

---

## §4 效率型业务可用 Redis，正确性业务必须 etcd 加下游 CAS

Martin Kleppmann 将分布式锁的使用目的精辟地划分为两类：

```
                              你的业务使用分布式锁的真正目的是？
                                               │
                       ┌───────────────────────┴───────────────────────┐
                       ▼                                               ▼
               【目的 A：为了效率 (Efficiency)】               【目的 B：为了正确性 (Correctness)】
       (防止重复执行，多做一次无害，如重复发送邮件、                (绝对禁止并发重复执行，否则导致资损、
        重复计算推荐缓存、重复下载临时大文件)                        重复扣款、超卖、不可逆数据损坏)
                       │                                               │
                       ▼                                               ▼
       推荐方案：单节点/哨兵模式 Redis 锁                             推荐方案：基于强共识的 etcd / ZooKeeper
       + 看门狗 (Watchdog) 自动续期                                   + 必须结合下游存储的 Fencing Token 校验！
# 不变量：选型恒先判定业务能否容忍重复执行，容忍则效率锁，不容忍则必须强共识加令牌
```

> **图 3**：效率与正确性的分叉。同叫“分布式锁”，前者允许偶尔重复，后者一次重复就是资损，二者不能用同一套保证。

### 4.1 方案 A：面向效率的 Redis 工业级锁设计（Redisson 架构）

对于非金融级的通用互联网业务（如防表单重复提交、防止分布式批处理任务被两台机器同时拉起），单节点或 Redis Cluster 具备极高的性价比。

#### 生产级四大核心要素：
1. **加锁的原子性（Single-Command Atomicity）**：
   必须使用原生的 `SET key value NX PX milliseconds` 命令，绝对不能先 `SETNX` 后 `EXPIRE`（如果两步之间进程崩溃，将导致死锁永不释放）。
2. **释放锁的身份强校验（Safe Release with Lua）**：
   释放锁时必须校验 value 是不是加锁时写入的客户端唯一 UUID，防止**“锁被别人误删”**：
   ```lua
   -- KEYS[1]: 锁名称, ARGV[1]: 客户端唯一标识 (UUID)
   -- 不变量：比较与删除必须同一脚本原子执行；value 不匹配即非本客户端持有，返回 0 且不得删除
   if redis.call('get', KEYS[1]) == ARGV[1] then
       return redis.call('del', KEYS[1])
   else
       return 0
   end
   ```
3. **看门狗异步续期（Watchdog Auto-Renewal）**：
   业务逻辑执行耗时往往难以事先精准预估。
   - 若 TTL 设得太短，业务没执行完锁就提前释放了；
   - 若 TTL 设得太长，进程意外崩溃后其他节点需要等待过久。
   - **解法**：加锁成功后，客户端在后台启动一个独立守护定时器（看门狗），每隔 $\text{TTL}/3$ 的时间向 Redis 发送一次心跳更新锁的过期时间。当业务线程真正退出并显式释放锁时，才终止看门狗；若客户端宿主机物理断电，看门狗停止续约，Redis 在到达 TTL 后自动将锁回收。

### 4.2 方案 B：面向绝对正确性的 etcd v3 强一致性租约锁

对于涉及金融资产核算、主备控制选主等要求绝对一致性的场景，必须依赖基于强一致性共识算法（Raft）的分布式协调引擎（以 **etcd v3** 为工业代表）。

```
[ Client 1 ]                    [ etcd Raft Cluster (Quorum=3) ]
     │                                         │
     │─── 1. Grant Lease (TTL=10s) ───────────>│
     │<── 2. LeaseID: 0x69abc... ──────────────│
     │                                         │
     │─── 3. Txn: Put key "/locks/order" ─────>│
     │       If CreateRevision == 0            │
     │       Then Put with LeaseID             │
     │<── 4. Txn Success: Revision = 10086 ────│ Monotonic Fencing Token!
     │                                         │
     │─── 5. KeepAliveHeartbeat(LeaseID) ─────>│ (持续自动续约)
# 不变量：锁 Key 的 Revision 恒全局单调递增，租约过期即删除且不可被旧持有者复活
```

> **图 4**：etcd 租约锁。Raft 保证锁状态持久化到多数派，`CreateRevision` 天然充当单调令牌，Watch 让备节点无需轮询。

#### etcd 锁的底层物理优势：
1. **强一致性多数派提交（Raft Quorum Log Entry）**：每次加锁操作必须经过 Raft 协议在多数派节点上严格持久化（`fsync` 到磁盘），不存在单节点重启丢失锁状态的缺陷；
2. **天然单调递增的 Revision**：etcd 内部针对全集群所有的写操作维护全局自增的 64 位 `64-bit ModRevision / CreateRevision`。这个修订号天然就是一个完美的、密码学级严格单调递增的 **Fencing Token**！
3. **客户端异常主动感知（KeepAlive & Ephemeral Key）**：如果持有锁的客户端发生崩溃，etcd 的心跳租约超时后，节点不仅自动删除该 Key，还会向所有基于 `Watch` 机制监听该锁的备用节点瞬时推送变更事件，备用节点无需盲目轮询，毫秒级感知并接管。

---

## §5 锁管理器按目的分流，令牌断言必须落在存储层

```
[ Application Service Cluster (Stateless) ]
     │
     ├── 业务层加锁请求
     ▼
[ Distributed Lock Manager (DLM Module) ]
     │
     ├── ① 效率型业务 ──────> [ Redis Cluster + Redisson Watchdog ]
     │                         └── 纯内存极速响应 (QPS > 100,000, 延迟 < 1ms)
     │
     └── ② 正确性业务 ──────> [ etcd v3 Raft Cluster ]
                               ├── 原子创建绑定 Lease 的有序 Key
                               └── 颁发严格单调递增的 Fencing Token (CreateRevision)
                                     │
                                     ▼ (带 Token 执行下游业务)
[ Database / Object Storage / Core Ledger ]
     └── 原子断言: WHERE last_fencing_token < incoming_token
# 不变量：无论上游选 Redis 还是 etcd，最终互斥恒由存储层的令牌断言兜底
```

> **图 5**：端到端锁架构。锁管理器只负责按目的分流，真正的安全边界画在数据库的原子条件写上，前两层都只是削峰。

---

## §6 Redlock 的价值、假死补救与“不要锁”最终都是纵深防御问题

### Q1：既然 Redlock 在理论上不满足纯异步环境下的严格正确性，那它在实际工业生产中到底有没有实用价值？
> **深度回答**：
> 1. **工业价值的实质**：Redlock 的本质是**高可用环境下的“更大概率的安全（Best-Effort Safety）”**。在物理机房网络稳定、没有配置阶跃式 NTP 强制跳变、且 GC 停顿时间普遍受限的常规环境下，Redlock 发生双重并发碰撞的实际概率极低；
> 2. **不可替代的高吞吐**：相比 etcd/ZooKeeper 每次加锁都需要经过磁盘 `fsync` 和 Raft 选主日志提交（单分片吞吐通常受限于数千 QPS），Redlock 基于纯内存操作，能够提供高达数十万级别的加锁吞吐；
> 3. **架构师的底线边界**：对于资深架构师而言，可以因为吞吐和成本选用 Redlock，但心中必须清醒认知其**“依赖部分同步时钟模型假设（Partial Synchrony）”**的物理本质。涉及绝对不能出错的金融与核心资产，坚决不得单独依赖 Redlock，必须配合下游存储的 CAS 乐观锁或 Fencing Token 做最终兜底。

### Q2：如果在业务逻辑执行过程中，分布式锁的持有者遭遇了长达 1 分钟的“假死”，随后又恢复了，除了下游存储校验 Fencing Token，还有没有其他补救手段？
> **深度回答**：
> 1. **执行上下文的快照校验（Epoch-based Abort）**：在业务逻辑中拆分关键检查点（Checkpoints）。在执行不可逆的外部调用（如调用外部第三方支付接口）的前一刻，再次主动向锁服务发起一次验证（`ValidateLockOwnership`），若发现锁已被其他人抢占，就地中止事务并抛出异常；
> 2. **可逆事务与补偿机制（Saga Compensation）**：若旧客户端已错误地向外部执行了一部分写操作，下游对账系统或反熵扫描（Anti-Entropy Worker）在检测到版本冲突后，根据审计日志触发逆向冲正交易（Reversal Transaction），确保系统在业务语义层面达到最终一致。

### Q3：为什么说“只要下游存储具备了检查 Fencing Token 的能力，我们甚至连分布式锁都不需要了”？这句话对不对？
> **深度回答**：
> 1. **理论正确性（Theoretical Truth）**：在理论上是正确的。下游存储若具备原生的条件写入能力（如 `UPDATE ... WHERE token > last_token`），它本身就是一个排他的线性化一致性检查点；
> 2. **工程经济学的不合理（Engineering Cost）**：如果彻底摒弃前端的分布式锁，所有并发请求都会直接打到后端的存储引擎或数据库上。大量的无效计算、复杂的事务回滚以及网络带宽浪费，会瞬间将底层数据库击垮；
> 3. **最佳协同范式（Defense-in-Depth）**：
>    - **前端分布式锁负责“削峰阻断（Traffic Filter）”**：在入口处阻挡 99.9% 的并发竞争，让绝大部分请求在轻量级协调层排队或快速失败；
>    - **后端 Fencing Token 负责“最终兜底（Safety Net）”**：用于拦截那极其罕见的 0.1% 因网络分区、GC 极端挂起或时钟漂移漏过去的并发幽灵，构成坚不可摧的纵深防御体系。

---

## 总结与重点回溯

回到开头：旧持有者恢复后为什么能覆盖新持有者？因为锁的“有效性”只在客户端本地判断，而暂停与时钟跳变恰好让这个判断失真。Fencing Token 把判断搬到共享存储上，用一次带条件的写把“谁是更新的持有者”变成可原子验证的事实。可复用的工程顺序是：先判定业务能否容忍重复执行，再决定用效率锁还是强共识锁，最后无论选哪种都在下游保留令牌断言。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| :--- | :--- | :--- | :--- |
| TTL 锁无法覆盖进程暂停后的陈旧写入 | 暂停时长超过 TTL 即失效；缩短 TTL 只会增加误释放，不能根治 | §1、§2.2 | 图 1 |
| NTP 阶跃可在多数派内造成双主 | 依赖租期使用物理时钟；单调时钟可缓解但不能消除暂停问题 | §2.3 | 图 1 |
| Fencing Token 必须由存储层原子校验 | 下游不支持条件写则无法落地；token 比较与推进必须同一操作 | §3.2 | 图 2、SQL 示例、Chubby 2006 |
| 效率型可用 Redis 加看门狗 | 允许极低概率重复；看门狗依赖进程存活，断电后仍靠 TTL 回收 | §4.1 | 图 3、Lua 示例 |
| 正确性型必须用 Raft 共识锁 | 吞吐受 fsync 与多数派提交限制；跨地域部署会放大延迟 | §4.2 | 图 4、etcd v3 |
| 前端锁削峰、后端令牌兜底 | 前端锁失效时后端仍能拒绝；只保留后端会把并发全压给存储 | §6 Q3 | 图 5 |

> **表 1**：六条判据的成立前提与失效边界；分布式锁的正确性不在锁服务里，而在共享资源自己的写入条件里。

---

## 参考资料与规范出处

- **Martin Kleppmann** (Cambridge University, 2016) - *How to do distributed locking (A Critique of Redlock)*.
- **Salvatore Sanfilippo (Antirez)** (2016) - *Is Redlock safe? (A Defense of Redlock)*.
- **Mike Burrows** (Google, OSDI 2006) - *The Chubby lock service for loosely-coupled distributed systems*.
- **etcd Community** - *etcd v3 Distributed Concurrency: Lock and Lease Implementation*.
- **Martin Kleppmann** - *Designing Data-Intensive Applications (Chapter 8: The Trouble with Distributed Systems - Unreliable Clocks and Process Pauses)*.
