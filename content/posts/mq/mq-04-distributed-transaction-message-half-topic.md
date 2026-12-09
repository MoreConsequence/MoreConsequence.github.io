---
title: "RocketMQ 分布式事务消息 Half Topic、反向状态回查与死信队列"
description: "现代高并发消息引擎内核第 4 篇：拆解 Apache RocketMQ 事务消息。先分析本地数据库与跨网络投递的双写不一致；再剖析半消息把目标 Topic 暂存到 RMQ_SYS_TRANS_HALF_TOPIC 的两阶段流程、Broker 反向状态回查与超限后的死信处理；最后给出 C++20 状态机仿真，并说明消费端幂等为何仍是端到端一致性的必要条件。"
publishedAt: "2026-11-14"
updatedAt: '2026-12-07'
tags: ["消息队列", "RocketMQ", "分布式事务", "事务消息", "最终一致性", "微服务", "架构设计"]
series: "现代高并发消息引擎内核：从磁盘顺序写到分布式事务消息"
category: "分布式系统与高可用架构"
draft: false
featured: true
---

# RocketMQ 分布式事务消息 Half Topic、反向状态回查与死信队列

**TL;DR：** 本地数据库事务与跨网络消息投递不在同一个原子上下文。先写库再发消息，网络闪断会让下游永远收不到通知；先发消息再写库，本地事务回滚会让下游执行了并不存在的业务。

RocketMQ 事务消息把这段双写拆成两阶段：先投递对消费者不可见的半消息，再执行本地事务，最后用 Commit/Rollback 收口；若确认丢失，Broker 主动回查生产者的本地事务状态，超过上限后转入人工处理路径。

## 前言

“先写数据库还是先发消息”不是顺序问题。只要两个动作分属不同资源、不同事务边界，中间就存在一个无法用重试消除的崩溃窗口：进程可能在任意一条指令后宕机，网络也可能在任意一次 ACK 前断开。

RocketMQ 的解法不是把两件事做成分布式事务，而是把“消息是否可见”推迟到本地事务有结果之后。本文拆解半消息的 Topic 偷换、反向回查的兜底逻辑，以及它为什么仍不能替代消费端幂等。

> **核心命题卡**
> - **核心问题**：本地数据库事务与远程消息投递无法共享原子提交时，如何在不引入 XA/2PC 长事务的前提下，保证下游最终能看到与本地状态一致的消息？
> - **核心判断**：RocketMQ 用“半消息预写 + 本地事务 + 二次确认 + Broker 反向回查”把双写拆成可恢复的状态机；它保证的是生产端与 Broker 的最终一致，端到端 Exactly-Once 仍需消费端幂等补齐。
> - **适用边界**：适合订单、支付、库存等允许最终一致且能提供事务状态查询接口的业务；强实时一致、无法幂等或事务状态不可查询的场景不适用。
> - **跳读索引**：双写困境 → §1；半消息两阶段 → §2；Topic 偷换 → §2.1；反向回查与死信 → §3；状态机仿真 → §4；消费端幂等 → §5；总结反查 → §末。

---

## §1 双写困境无法靠调整顺序解决，因为两个动作不在同一原子上下文

在没有事务消息的系统中，业务方法通常同时操作本地数据库与消息队列。两种顺序都只能覆盖一部分失败：

```mermaid
flowchart LR
    subgraph Trap1["陷阱 1: 先写本地 DB, 再发 MQ"]
        direction TB
        DB_Commit["1. 本地 DB 事务成功提交 (订单创建成功)"] --> MQ_Send["2. 发送 MQ 消息通知库存扣减"]
        MQ_Send -- "网络闪断 / 容器宕机 / OOM" --> LostMsg["MQ 发送失败"]
        LostMsg --> Disaster1["严重不一致: 订单已存在，但库存服务永远不知道! 漏扣库存"]
    end

    subgraph Trap2["陷阱 2: 先发 MQ, 再写本地 DB"]
        direction TB
        MQ_Send2["1. MQ 发送成功 (下游收到通知立即扣库存)"] --> DB_Commit2["2. 本地 DB 事务执行"]
        DB_Commit2 -- "数据库死锁 / 唯一键冲突回滚" --> Rollback["本地事务回滚"]
        Rollback --> Disaster2["严重不一致: 订单根本没创建，下游却已经完成扣款与发货"]
    end
```

> **图 1**：两种顺序各有一个无法回滚的窗口——先写库则消息可能丢，先发消息则本地事务可能回滚，根因是数据库与 Broker 不共享提交协议。

图 1 的右下方最危险：下游已经扣款或发货，本地订单却回滚。消息一旦被消费就无法撤回，补偿只能靠额外的对账与退款流程，成本远高于在发送前拦截。

XA/2PC 能在理论上解决原子性，但代价是跨网络持锁：协调者、数据库与 Broker 要在整个事务期间保持连接与资源锁定，任一环节超时都会让参与者长时间阻塞。高并发交易链路很难接受这种尾延迟。

---

## §2 半消息把“发送”拆成预写与确认，消费者在本地事务完成前始终不可见

RocketMQ 事务消息分两个阶段：生产者先发半消息，Broker 持久化但不投递；本地事务完成后，生产者再发 Commit 或 Rollback。

```mermaid
flowchart LR
    subgraph Phase1["阶段 1: 预提交与本地事务执行"]
        direction TB
        P["生产者 (Producer)"] -- "1. 发送 Half 事务半消息" --> B["Broker 集群"]
        B -- "2. 偷换 Topic 存入 RMQ_SYS_TRANS_HALF_TOPIC (消费者不可见)" --> B_Store["落盘 CommitLog"]
        B_Store -- "3. 返回 Half 发送成功 ACK" --> P
        P --> LocalTx["4. 执行本地数据库事务 (如更新订单状态)"]
    end

    subgraph Phase2["阶段 2: 二次确认 (Commit / Rollback)"]
        direction TB
        LocalTx -- "本地事务成功" --> CommitMsg["5a. 发送 COMMIT 指令 -> 恢复真实 Topic, 消费者可见"]
        LocalTx -- "本地事务失败" --> RollbackMsg["5b. 发送 ROLLBACK 指令 -> 记录已作废, 丢弃半消息"]
    end

    Phase1 --> Phase2
```

> **图 2**：阶段一只保证消息“已持久化但不可见”，阶段二才决定它进入真实 Topic 还是被丢弃；两阶段之间允许生产者崩溃，由回查补齐。

这个设计把最危险的窗口从“本地事务与发送之间”挪到了“本地事务与确认之间”。后者即使丢失也不会产生幽灵消息：半消息在确认前对消费者不可见，最坏情况只是延迟。

### §2.1 Topic 偷换是“不可见性”的实现锚点

- Broker 收到事务消息后，先把真实 Topic 与 QueueId 写入消息扩展属性（UserProperties）。
- 再把消息当前 Topic 改写为内部隐藏主题 `RMQ_SYS_TRANS_HALF_TOPIC`，然后写入 CommitLog。
- 消费者只订阅业务 Topic，不会拉取到半消息；但消息已经落盘，具备故障恢复能力。
- 等待确认期间，半消息的偏移与状态由 Broker 内部事务状态表与 Op Topic 维护，供回查与提交使用。

这里的关键不是“藏起来”，而是“藏起来的同时仍然持久化”。如果半消息只存在内存，Broker 重启就会丢失；如果先投递再等待确认，又会违反不可见性。Topic 偷换同时满足了两者。

---

## §3 反向回查兜住 Commit 丢失，Broker 主动向生产者要一个确定状态

如果生产者在发送 Commit 前断网或宕机，半消息会一直悬挂。RocketMQ 不让它无限期挂着，而是由 Broker 定时扫描未决半消息，向生产者同组实例发起事务状态回查。

```mermaid
flowchart LR
    subgraph CheckLoop["Broker 定时扫描与反向回查"]
        direction LR
        Timer["Broker 后台定时任务 (默认每 60 秒扫描未决半消息)"] --> DetectUncommitted["发现半消息超时未收到 Commit/Rollback"]
        DetectUncommitted --> RPC_Check["向该生产者组任意在线节点发起 RPC: checkLocalTransaction"]

        RPC_Check --> ProducerInstance["某存活生产者实例 (集群对等节点)"]
        ProducerInstance --> QueryDB["查询本地数据库: SELECT status FROM orders WHERE order_id = ?"]

        QueryDB --> Decision{"数据库状态"}
        Decision -- "已成功提交" --> SendCommit["反馈 COMMIT -> Broker 恢复消息放行"]
        Decision -- "已回滚" --> SendRollback["反馈 ROLLBACK -> Broker 永久废弃半消息"]
        Decision -- "事务仍在进行中" --> SendUnknown["反馈 UNKNOW -> 等待下一个周期继续回查"]
    end
```

> **图 3**：回查把“生产者推确认”改成“Broker 拉状态”，因此生产者实例重启或换节点也不影响收敛；返回 UNKNOW 时进入下一轮，而不是立即判死。

回查能够成立的前提，是本地事务状态可查询。生产者必须实现 `checkLocalTransaction`，用业务主键（如 `order_id`）回查数据库或事务日志；如果状态只存在内存，回查就失去依据。

### §3.1 回查有上限，超限后进入人工兜底而不是无限重试

- 默认回查间隔为 60 秒，单条半消息默认最多回查 15 次（`transactionCheckMax`）。
- 每次回查返回 COMMIT、ROLLBACK 或 UNKNOW；只有明确状态才能收口，UNKNOW 进入下一轮。
- 超过上限仍未确定时，消息转入事务消息专用的死信处理主题 `RMQ_SYS_TRANS_CHECK_MAX_TIME_TOPIC`，等待人工对账。
- 这个主题不同于消费者组的 `%DLQ%` 死信队列：前者是事务状态未决，后者是消费重试耗尽，排障路径不同。

把上限设得过大，会让未决消息长期占用存储与回查资源；设得过小，则会把本可自愈的慢事务推进人工队列。这个参数应按业务最长事务时长与人工介入成本共同确定，而不是照抄默认值。

---

## §4 用 C++20 状态机复现半消息、断连与回查收敛

下面的仿真只实现协议状态机：半消息入库、本地事务提交、Commit 丢失、Broker 回查后自动收口。它不模拟真实 RPC、磁盘持久化与多副本选举，因此输出用于验证状态迁移，不是性能基准。

```cpp
// 不变量：仿真只验证协议状态迁移，不模拟 RPC、磁盘持久化与副本选举
#include <iostream>
#include <vector>
#include <string>
#include <unordered_map>
#include <chrono>
#include <memory>
#include <iomanip>
#include <cstdint>

enum class LocalTxState {
    SUCCESS,
    FAILED,
    IN_PROGRESS
};

enum class MessageStatus {
    HALF_PENDING,
    COMMITTED,
    ROLLBACK
};

struct TransactionalMessage {
    uint64_t msg_id;
    std::string original_topic;
    std::string current_topic;
    std::string payload;
    MessageStatus status;
    int check_count{0};
};

class MockDatabase {
public:
    std::unordered_map<uint64_t, LocalTxState> order_records;

    void insert_order(uint64_t order_id, LocalTxState state) {
        order_records[order_id] = state;
    }

    LocalTxState query_order_status(uint64_t order_id) {
        auto it = order_records.find(order_id);
        if (it != order_records.end()) {
            return it->second;
        }
        return LocalTxState::FAILED;
    }
};

class RocketMqBroker {
private:
    std::unordered_map<uint64_t, TransactionalMessage> half_message_store;
    std::vector<TransactionalMessage> visible_consumer_queue;

public:
    // 阶段 1: 接收半消息并偷换 Topic
    uint64_t receive_half_message(const std::string& real_topic, const std::string& payload, uint64_t msg_id) {
        TransactionalMessage msg = {
            .msg_id = msg_id,
            .original_topic = real_topic,
            .current_topic = "RMQ_SYS_TRANS_HALF_TOPIC", // 偷换为内部隐藏 Topic
            .payload = payload,
            .status = MessageStatus::HALF_PENDING,
            .check_count = 0
        };
        // 不变量：COMMITTED 前半消息只进 half_message_store，绝不进入消费者可见队列
        half_message_store[msg_id] = msg;
        return msg_id;
    }

    // 阶段 2: 接收正常 Commit / Rollback 指令
    void resolve_transaction(uint64_t msg_id, bool commit) {
        auto it = half_message_store.find(msg_id);
        if (it != half_message_store.end()) {
            if (commit) {
                it->second.status = MessageStatus::COMMITTED;
                it->second.current_topic = it->second.original_topic; // 恢复原始 Topic
                visible_consumer_queue.push_back(it->second);         // 消费者正式可见
            } else {
                // 不变量：ROLLBACK 只改状态，不向可见队列写入任何数据
                it->second.status = MessageStatus::ROLLBACK;
            }
        }
    }

    // 阶段 3: 反向事务状态回查机制 (模拟网络闪断后 Broker 主动补偿)
    void execute_transaction_check(MockDatabase& db) {
        for (auto& [id, msg] : half_message_store) {
            // 不变量：只回查 HALF_PENDING，已收口消息不会被二次提交
            if (msg.status == MessageStatus::HALF_PENDING) {
                msg.check_count++; // check_count 单调递增，作为回查上限依据
                // 模拟向生产者实例发起 RPC 询问本地 DB 状态
                LocalTxState db_state = db.query_order_status(msg.msg_id);

                if (db_state == LocalTxState::SUCCESS) {
                    msg.status = MessageStatus::COMMITTED;
                    msg.current_topic = msg.original_topic;
                    visible_consumer_queue.push_back(msg);
                    std::cout << "  [Broker 回查成功]: 发现本地 DB 订单 #" << msg.msg_id
                              << " 已经成功提交，自动补偿执行 COMMIT，放行消息\n";
                } else if (db_state == LocalTxState::FAILED) {
                    msg.status = MessageStatus::ROLLBACK;
                    std::cout << "  [Broker 回查成功]: 发现本地 DB 订单 #" << msg.msg_id
                              << " 已回滚，自动补偿执行 ROLLBACK，废弃半消息\n";
                }
            }
        }
    }

    size_t get_visible_messages_count() const { return visible_consumer_queue.size(); }
};

int main() {
    std::cout << "==========================================================\n";
    std::cout << "   RocketMQ 分布式事务消息与反向回查补偿状态机仿真\n";
    std::cout << "==========================================================\n\n";

    RocketMqBroker broker;
    MockDatabase db;

    uint64_t order_1001 = 1001;

    std::cout << "[流程 1]: 生产者发送 Half 半消息至 Broker\n";
    broker.receive_half_message("ORDER_PAY_TOPIC", "Payload: Order 1001 Paid $299", order_1001);
    std::cout << "  -> 半消息已写入 CommitLog，但处于 HALF_TOPIC，当前消费者可见消息数: "
              << broker.get_visible_messages_count() << " (消费者不可见，杜绝幽灵消息)\n\n";

    std::cout << "[流程 2]: 生产者执行本地事务 (写入订单数据库)\n";
    db.insert_order(order_1001, LocalTxState::SUCCESS);
    std::cout << "  -> 本地数据库订单 #1001 事务提交成功\n\n";

    // 不变量：流程 3 故意丢弃 Commit，验证流程 4 的回查能独立收敛
    std::cout << "[流程 3: 异常注入]: 生产者在发送 COMMIT 指令给 Broker 时，网络光纤发生闪断\n";
    std::cout << "  -> 模拟网络包丢失，Broker 未能收到第二次确认，半消息继续挂起\n";
    std::cout << "  -> 此时消费者依然无法读取该消息，当前可见数: "
              << broker.get_visible_messages_count() << "\n\n";

    std::cout << "[流程 4: 兜底自愈]: 经过一个回查周期，Broker 后台线程激活反向事务状态回查\n";
    broker.execute_transaction_check(db);

    std::cout << "\n[最终对账结果]:\n";
    std::cout << "  消费者成功接收到的可消费消息数: " << broker.get_visible_messages_count() << "\n";
    std::cout << "\n==========================================================\n";
    std::cout << "[架构结论]: 反向回查在无分布式锁的约束下达成最终一致性\n";
    return 0;
}
```

仿真里唯一能收敛的原因是本地数据库已经提交。如果流程 2 回滚，回查会返回 ROLLBACK 并丢弃半消息；如果数据库状态一直不可查，消息会停在 HALF_PENDING，直到触达回查上限。

---

## §5 事务消息只保证生产端一致，端到端闭环仍要靠消费端幂等

事务消息解决的是“本地事务与消息投递”的一致性，不解决“消息消费与本地事务”的一致性。消费者处理完业务后发送 ACK，这个 ACK 同样可能丢。

Broker 在超时未收到 ACK 时会重投，因此投递语义至少是一次（At-Least-Once）。重复消息在业务侧可能表现为重复扣款、重复发货或重复积分，事务消息本身不会替你拦住。

- 以业务唯一主键（如 `order_id`）建幂等表或唯一索引，消费前先判重。
- 或用 Redis `SETNX` / 状态机 CAS 做短期防重，数据库唯一约束做最终兜底。
- 幂等键必须覆盖“同一条业务消息的不同重投”，不能只用消息 ID，因为重投可能生成新的消息 ID。

| 一致性环节 | 事务消息提供什么 | 仍缺什么 | 补齐手段 |
| --- | --- | --- | --- |
| 本地事务 → Broker | 半消息预写 + Commit/Rollback + 反向回查 | 回查依赖状态可查询；超限转人工 | `checkLocalTransaction` + 对账 |
| Broker → 消费者 | 至少一次投递 | ACK 丢失导致重复投递 | 消费端幂等 |
| 消费者 → 下游副作用 | 无 | 本地事务与外部调用仍可能双写 | Outbox / 幂等下游 |

> **表 1**：事务消息把一致性边界推进到“生产者与 Broker”，跨过消费者之后仍需要幂等与对账补齐。

这也是标题里“死信队列”容易被误解的地方：事务消息的死信处理针对的是状态未决的半消息，消费失败的死信队列针对的是重试耗尽的普通消息。两者都叫 DLQ，但触发条件与处理人不同。

---

## 总结与重点回溯

RocketMQ 事务消息的价值，不是让分布式事务变简单，而是把不可恢复的双写窗口拆成可回查的状态机：先持久化但不可见，再执行本地事务，最后用确认或回查收口。

它的边界同样清楚：回查要求本地状态可查询，超限后仍需人工对账，消费端重复投递也不会自动消失。把这三条边界写进设计，事务消息才是可靠性组件；忽略任何一条，它只是把故障推迟到更晚才暴露。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 双写不一致无法靠顺序调整消除 | 数据库与 Broker 不共享提交协议；任一顺序都有崩溃窗口 | §1 | 图 1 |
| 半消息以不可见换原子性 | 依赖 Broker 持久化与 Topic 偷换；消费者不得订阅内部主题 | §2、§2.1 | 图 2 |
| Commit 丢失由反向回查收敛 | 生产者必须实现可查询的 `checkLocalTransaction` | §3 | 图 3 |
| 回查有上限，超限转人工死信路径 | `transactionCheckMax` 默认 15；与消费 DLQ 不是同一队列 | §3.1 | §3.1 列表 |
| 事务消息不提供端到端 Exactly-Once | ACK 丢失会重投；消费端必须幂等 | §5 | 表 1 |
| 状态机仿真的结论只覆盖协议迁移 | 不模拟 RPC、持久化与副本选举 | §4 | 代码仿真 |

---

## 参考资料

- Apache RocketMQ Transactional Message Design: <https://rocketmq.apache.org/docs/featureBehavior/04transactionmessage/>
- Bernstein, P. A., et al. (1987). Concurrency Control and Recovery in Database Systems (Two-Phase Commit).
- Outbox Pattern and Transactional Messaging: Martin Fowler (2020).
- 站内关联：[第三方支付回调的确定性设计：从签名验签到幂等状态机](/writing/service-payment-callback-design)
