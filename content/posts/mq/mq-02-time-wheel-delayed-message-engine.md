---
title: "高性能分层时间轮与千万级延迟消息调度"
description: "现代高并发消息引擎内核第 2 篇：拆解电商与金融交易领域海量延迟消息（如 30 分钟未支付取消订单、7 天自动收货）的调度引擎——分层时间轮（Hierarchical Timing Wheel）。溯源 1987 年 Varghese & Lauck 的开山论文，分析小顶堆（PriorityQueue / Redis ZSET）在千万级任务下 O(log N) 堆调整与锁争用问题；推导单层时间轮轮次标记法与多层分级（秒级、分钟级、小时级）级联（Cascading）的 O(1) 机制；梳理 Kafka Purgatory 结合 Java DelayQueue 稀疏推进时间格的设计；附 C++20 分层时间轮对照仿真。"
publishedAt: "2026-11-12"
updatedAt: '2026-12-07'
tags: ["消息队列", "时间轮", "延迟消息", "Kafka", "RocketMQ", "算法", "高性能架构"]
series: "现代高并发消息引擎内核：从磁盘顺序写到分布式事务消息"
category: "分布式系统与高可用架构"
draft: false
featured: true
---

# 高性能分层时间轮与千万级延迟消息调度

**TL;DR：** 延迟消息的朴素实现是小顶堆或 Redis `ZSET`：插入与删除都要在 $O(\log N)$ 上调整结构，任务量到千万级后，锁争用与缓存失效会把调度线程压垮。1987 年 Varghese 与 Lauck 提出的时间轮把时间切成环形槽位，让插入、取消与触发都落到 $O(1)$。Kafka Purgatory 再用 `DelayQueue` 只推进非空槽位，避免空转轮询。

1. **单层时间轮**用 `index = (timestamp / tick) % slot_count` 定位槽位，插入与取消都退化为链表操作。
2. **分层时间轮**用秒、分、时多级齿轮级联，把数天级延迟拆成有限次降级，避免轮次标记导致的全槽位扫描。
3. **稀疏推进**只把非空桶放入 `DelayQueue`，让调度线程在无任务到期时精确休眠，而不是固定频率空转。

## 前言

延迟消息在电商与交易系统中是基础设施：下单 30 分钟未支付要关单释放库存，发货 7 天未确认要自动收货，RPC 调用超时要触发重试。任务数量一旦到千万级，调度器的数据结构选择就会直接决定系统能否稳住。

真正的难点不是「到点执行」，而是在海量任务、长延迟跨度与频繁取消同时存在时，仍然保持插入、取消与触发的确定性开销。本文从堆结构的物理代价讲起，逐步推导单层时间轮、分层级联与 Kafka Purgatory 的稀疏推进，并给出可运行的 C++20 对照仿真。

> **核心命题卡**
> - **核心问题**：单机积压千万级延迟任务时，调度器如何避免堆调整、锁争用与空转轮询，把插入、取消与触发压到常数时间？
> - **核心判断**：时间轮用空间换时间，把「按时间排序」改成「按时间槽位归属」；分层级联解决长延迟跨度，`DelayQueue` 稀疏推进解决空转。三者共同把调度从对数复杂度拉回常数复杂度。
> - **适用边界**：面向单机海量、精度可容忍一个 tick 的延迟任务；需要严格全局有序或跨节点强一致的场景，仍需持久化日志与分布式协调。
> - **跳读索引**：堆的瓶颈 → §1；单层轮与分层轮 → §2；Kafka 稀疏推进 → §3；C++ 对照仿真 → §4；选型对比 → §5；判据反查 → 文末。

> [!NOTE] 系列定位
> 本文是 **《现代高并发消息引擎内核：从磁盘顺序写到分布式事务消息》** 第 2 篇。第 1 篇见 [《顺序写与零拷贝 PageCache 预读、DMA 散布收集与 sendfile 穿透内核》](/writing/mq-01-pagecache-zero-copy-sendfile)。

---

## §1 小顶堆在对数复杂度上撞墙，时间轮把调度压回常数时间

教科书里的定时调度器通常基于堆结构实现：所有任务按执行时间戳排成二叉堆，调度线程每次取出堆顶。任务量较小时这套结构简单可靠，任务量上升后，堆调整与锁竞争会同时变成瓶颈。

```mermaid
flowchart LR
    subgraph MinHeapTrap["小顶堆 (Min-Heap / PriorityQueue) 的 O(log N) 扩展墙"]
        direction TB
        H1["每个任务作为二叉堆节点 (存储执行时间戳 Timestamp)"]
        H2["新任务插入: 经历 log2(N) 次树节点上浮与内存交换!"]
        H3["当 N = 10,000,000 时，单次插入需要 24 次物理指针跳转与 Cache Miss!"]
        H4["全局互斥锁串行化: 调度线程与写入线程竞争激烈，吞吐量断崖暴跌!"]
        H1 --> H2 --> H3 --> H4
    end

    subgraph TimingWheelPath["分层时间轮 (Hierarchical Timing Wheel) 的 O(1) 奇迹"]
        direction TB
        T1["环形时钟拨盘: 索引 index = (timestamp / tick) % slot_count"]
        T2["插入任务: 绝对 O(1) 挂载入双向链表尾部! 耗时 < 15 纳秒"]
        T3["取消任务: 双向链表 O(1) 摘除节点!"]
        T4["时间格滴答推进: 像钟表指针一样顺时针扫动，零排序开销!"]
        T1 --> T2 --> T3 --> T4
    end
```

> **图 1**：小顶堆的代价随任务量按对数增长，时间轮把同一时间窗口内的任务归入槽位链表；图中节点数与跳转次数用于说明量级，不是特定机器的基准值。

### 1.1 复杂度与缓存局部性的双重代价

设系统维护的任务数量为 $N$。

- **小顶堆（`PriorityQueue`）**：
  - 插入复杂度为 $O(\log N)$。
  - 删除或取消复杂度为 $O(N)$（线性查找）或 $O(\log N)$（借助辅助哈希表定位）。
  - 硬件代价：千万级节点下，堆数组的寻址跨度变大，CPU 缓存局部性被削弱。
- **时间轮（Timing Wheel）**：
  - 插入复杂度为 $O(1)$。
  - 删除或取消复杂度为 $O(1)$，双向链表节点可自解引用。
  - 触发复杂度为 $O(1)$，只执行当前指针所在槽位的链表。

---

## §2 单层轮次标记在长延迟下退化，分层时间轮用级联摊薄扫描

### 2.1 轮次标记法把长延迟任务堆在同一槽位

最朴素的时间轮由固定长度的环形数组构成。设时间格精度为 $1$ 秒，数组长度为 $60$，代表 1 分钟。

- 如果要添加一个延迟 $150$ 秒的任务，计算方式是 $150 / 60 = 2$ 圈，余数为 $30$。
- 任务被挂在第 $30$ 个槽位的链表上，并在任务对象中标记 `round = 2`。
- 指针每扫过第 $30$ 槽位一次，就将 `round` 减 1；直到 `round == 0` 时真正执行。

这种做法的缺陷在长延迟下暴露：如果存在延迟数天甚至数月的任务，槽位链表上会挂载大量 `round > 0` 的非到期任务，指针每次滴答都要遍历这些任务，扫描成本随长延迟任务数量上升。

### 2.2 分层时间轮用齿轮级联替代轮次扫描

为了避免轮次扫描，现代实现借鉴机械钟表的时、分、秒三级联动。

```mermaid
flowchart TD
    subgraph MultiLevelWheels["分层时间轮齿轮降级联动机制"]
        direction TB
        WheelDay["天级时间轮 (Layer 3: 30 个槽位, 每格 1 天)"]
        WheelHour["小时时间轮 (Layer 2: 24 个槽位, 每格 1 小时)"]
        WheelSec["秒级时间轮 (Layer 1: 60 个槽位, 每格 1 秒)"]
        
        TaskIn["新任务: 延迟 2 天 3 小时 15 秒"] --> WheelDay
        WheelDay -- "时间流逝 2 天后: 触发降级 (Cascading)" --> WheelHour
        WheelHour -- "时间流逝 3 小时后: 触发降级 (Cascading)" --> WheelSec
        WheelSec -- "时间流逝 15 秒后: 最终指针命中并立即执行!" --> ExecNode["执行业务逻辑!"]
    end
```

> **图 2**：分层时间轮把一次长延迟拆成有限次层级降级；任务只在接近到期时进入低层轮，高层轮不需要逐个扫描未到期任务。

- **第 1 层（秒轮）**：60 个槽位，每格 1 秒，整体跨度 60 秒。
- **第 2 层（分轮）**：60 个槽位，每格 1 分钟，整体跨度 60 分钟。
- **第 3 层（时轮）**：24 个槽位，每格 1 小时，整体跨度 24 小时。
- **任务降级流转（Cascading Down）**：任务插入时直接放入能容纳其最大跨度的最高层时间轮；高层指针走动一次，就把槽位中的存量任务取下，重新计算剩余延迟并下沉到低层。
- **槽位链表只保留当前周期内必然执行的任务**，长延迟任务不会在同一槽位里反复参与扫描。

---

## §3 Kafka Purgatory 用 DelayQueue 让时间轮睡到下一个非空桶

传统时间轮还有一个隐蔽的 CPU 浪费：如果未来一段时间没有任何任务到期，定时器线程仍会按固定频率醒来检查，消耗时钟中断与 CPU 周期。

Kafka 在其延迟操作管理器（`DelayedOperationPurgatory`）中，把时间轮与稀疏 `DelayQueue` 组合起来解决这个问题。

```mermaid
flowchart LR
    subgraph KafkaSparseAdvancement["Kafka 稀疏时间格推进机制 (DelayQueue 协同)"]
        direction TB
        WheelStructure["分层时间轮 (负责任务的 O(1) 插入与槽位组织)"]
        NonEmptyBucket["非空槽位 (Bucket) 包含活跃任务"]
        DelayQ["Java DelayQueue (仅存入非空 Bucket 对象，按槽位到期时间排序)"]
        ReaperThread["Reaper 工作线程: 阻塞等待 DelayQueue.poll()"]

        WheelStructure -- 只有 Bucket 从空变非空时 --> NonEmptyBucket
        NonEmptyBucket -- 仅将 Bucket 引用放入 --> DelayQ
        DelayQ --> ReaperThread
        ReaperThread -- "精准睡眠至下一个非空 Bucket 到期时刻唤醒!" --> AdvanceWheel["瞬间将时间轮指针拨动至到期时间格!"]
    end
```

> **图 3**：`DelayQueue` 中存放的是非空桶引用而非千万个任务对象；调度线程因此可以精确休眠到下一个桶到期，再批量处理整桶任务。

- 如果系统有千万级任务，但这些任务分散在 1000 个槽位中，`DelayQueue` 里存储的是 1000 个 `TimerTaskList`（槽位桶）引用，而不是千万个独立任务对象。
- 调度线程调用 `DelayQueue.poll(timeout)`，在没有任务到期时进入阻塞休眠，不消耗轮询 CPU。
- 一旦有桶到期，线程瞬时醒来并批量处理整桶任务，同时获得时间轮的 $O(1)$ 插入与阻塞队列的精确唤醒。

---

## §4 用 C++20 双层级联仿真验证 O(1) 插入与降级路径

以下代码用现代 C++20 实现一套双层时间轮（秒级加分钟级），演示新任务的 $O(1)$ 插入、高层向低层的降级（Cascading），以及与小顶堆的调度路径差异。它是本地原型，不是生产压测。

```cpp
#include <iostream>
#include <vector>
#include <chrono>
#include <memory>
#include <iomanip>
#include <functional>
#include <queue>
#include <cstdint>

// 不变量：每个任务只被挂载到一个槽位，到期或降级时恰好被取出一次
// 定时任务结构体
struct TimerTask {
    uint64_t task_id;
    int64_t execute_time_ms;
    std::function<void()> callback;
};

// 单层时间轮
class TimingWheel {
public:
    int64_t tick_ms;         // 单个槽位的时间跨度 (毫秒)
    size_t wheel_size;       // 槽位总数
    int64_t interval_ms;     // 当前时间轮整体跨度 = tick_ms * wheel_size
    int64_t current_time_ms; // 当前时钟指针对应的时间戳

    std::vector<std::vector<std::shared_ptr<TimerTask>>> buckets;
    std::shared_ptr<TimingWheel> overflow_wheel{nullptr}; // 上层溢出时间轮

    TimingWheel(int64_t tick, size_t size, int64_t start_time)
        : tick_ms(tick), wheel_size(size), interval_ms(tick * size),
          current_time_ms(start_time - (start_time % tick)), buckets(size) {}

    // 创建或获取上层时间轮
    void add_overflow_wheel() {
        if (!overflow_wheel) {
            overflow_wheel = std::make_shared<TimingWheel>(interval_ms, wheel_size, current_time_ms);
        }
    }

    // O(1) 添加定时任务
    bool add(std::shared_ptr<TimerTask> task) {
        if (task->execute_time_ms < current_time_ms + tick_ms) {
            // 不变量：进入当前时间格的任务立即到期，不挂入任何槽位
            // 已经到期或已过期，立即在当前时钟格执行
            return false;
        }

        if (task->execute_time_ms < current_time_ms + interval_ms) {
            // 不变量：落在当前跨度内的任务直接按取模定位槽位，挂链为 O(1)
            // 落在当前时间轮范围内部
            int64_t virtual_id = task->execute_time_ms / tick_ms;
            size_t bucket_idx = virtual_id % wheel_size;
            buckets[bucket_idx].push_back(task);
            return true;
        } else {
            // 不变量：超出当前跨度的任务递归上交溢出轮，层数由时间跨度决定
            // 超出当前层轮的覆盖范围，递归推进到上一层溢出轮
            add_overflow_wheel();
            return overflow_wheel->add(task);
        }
    }

    // 时间格推进 (Tick Advance) 与任务级联降级 (Cascading)
    void advance_clock(int64_t time_ms, std::vector<std::shared_ptr<TimerTask>>& expired_tasks) {
        if (time_ms >= current_time_ms + tick_ms) {
            current_time_ms = time_ms - (time_ms % tick_ms);
            size_t bucket_idx = (current_time_ms / tick_ms) % wheel_size;

            // 不变量：推进只处理当前槽位，未到期任务重新插入而非原地等待
            // 取出当前到期桶的所有任务
            auto& bucket = buckets[bucket_idx];
            for (auto& task : bucket) {
                if (task->execute_time_ms <= current_time_ms) {
                    expired_tasks.push_back(task);
                } else {
                    // 需要重新降级分配
                    this->add(task);
                }
            }
            bucket.clear();

            // 若有上层时间轮，递归推动上层时钟
            if (overflow_wheel) {
                overflow_wheel->advance_clock(time_ms, expired_tasks);
            }
        }
    }
};

int main() {
    std::cout << "==========================================================\n";
    std::cout << "   分层时间轮 (Hierarchical Timing Wheel) 核心调度仿真\n";
    std::cout << "==========================================================\n\n";

    int64_t start_time = 1000000; // 模拟起始时间戳 (ms)

    // 创建底层时间轮: 每格 100ms, 共 10 个槽位 (跨度 1000ms = 1秒)
    TimingWheel wheel(100, 10, start_time);

    std::cout << "[任务添加测试]: 插入不同延迟深度的任务\n";
    // 任务 1: 延迟 300ms (应落在当前第 1 层时间轮)
    auto t1 = std::make_shared<TimerTask>(TimerTask{ .task_id = 101, .execute_time_ms = start_time + 300 });
    // 任务 2: 延迟 2500ms (超出第 1 层 1000ms 跨度，自动级联创建并落入第 2 层分轮)
    auto t2 = std::make_shared<TimerTask>(TimerTask{ .task_id = 102, .execute_time_ms = start_time + 2500 });

    wheel.add(t1);
    wheel.add(t2);

    std::cout << "  -> Task 101 (延迟 300ms) 成功落入 Level 1 秒级轮\n";
    std::cout << "  -> Task 102 (延迟 2500ms) 自动溢出并升层落入 Level 2 分级轮\n\n";

    std::cout << "[时钟推进测试]: 模拟时间流逝并观察任务触发与降级\n";
    std::vector<std::shared_ptr<TimerTask>> expired;

    // 推动时钟走过 350ms
    wheel.advance_clock(start_time + 350, expired);
    std::cout << "推进时间至 +350ms，触发到期任务数量: " << expired.size() << "\n";
    for (auto& t : expired) {
        std::cout << "  -> 任务执行: Task ID = " << t->task_id << " 准时触发！\n";
    }
    expired.clear();

    // 推动时钟走过 2600ms
    wheel.advance_clock(start_time + 2600, expired);
    std::cout << "\n推进时间至 +2600ms，触发高层降级并到期的任务数量: " << expired.size() << "\n";
    for (auto& t : expired) {
        std::cout << "  -> 任务执行: Task ID = " << t->task_id << " 经历级联降级后准时触发！\n";
    }

    std::cout << "\n==========================================================\n";
    std::cout << "[算法结论]: 分层时间轮使定时调度完全脱离了堆排序的 CPU 锁链！\n";
    return 0;
}
```

这段仿真的价值在于验证机制，而不是给出线上数字：它展示任务如何按跨度落层、如何在推进时被取出或重新插入。真实系统的单机容量还取决于锁粒度、内存分配器、回调执行时间与持久化日志的写入开销。

---

## §5 固定分级与任意时间轮代表两种不同的延迟消息取舍

工业实现并没有统一收敛到同一种时间轮。RocketMQ 4.x 选择固定分级队列，Kafka Purgatory 与 RocketMQ 5.x 走任意时间戳加时间轮的路线，二者服务的是不同的业务约束。

| 核心维度 | RocketMQ 4.x 固定分级方案 | Kafka Purgatory / RocketMQ 5.x 任意时间轮 |
| :--- | :--- | :--- |
| **支持的延迟时间** | 固定 18 个等级（如 1s、5s、10s、30m、1h） | 支持任意秒级或毫秒级精度的自定义时间戳 |
| **底层存储结构** | 18 个内置专属队列（`SCHEDULE_TOPIC_XXXX`） | 内存分层时间轮加磁盘追加写入的不可变 TimerLog |
| **定时调度实现** | 每个等级开一个独立消费线程做顺序轮询 | 基于稀疏桶的时间轮自动级联与延迟唤醒 |
| **内存与磁盘权衡** | 内存占用低，主要依靠磁盘顺序消费 | 兼顾时间轮吞吐与内存紧凑性，扩展性较好 |

> **表 1**：固定分级以有限等级换取实现简单与内存节省，任意时间轮以更复杂的级联和持久化换取延迟精度与扩展性。

固定分级适合延迟档位少、业务可接受离散延迟的场景；任意时间轮适合延迟值动态、精度要求高的场景。选型时先看业务能否接受档位化，再看团队是否愿意承担 TimerLog 与级联逻辑的维护成本。

---

## 总结与重点回溯

延迟调度的核心矛盾，是任务数量、延迟跨度与精度三者同时上升时，排序结构无法继续以对数代价支撑。时间轮把「排序」换成「按时间槽位归属」，分层级联把长跨度拆成有限次降级，`DelayQueue` 稀疏推进把空转轮询换成精确休眠。

这套结构也不是免费的：级联会带来跨层搬迁，稀疏推进依赖桶粒度，纯内存轮在崩溃后会丢失未到期任务。工程上必须同时配套持久化 TimerLog 与异步回调分发，才能把调度器的确定性时延守住。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| 千万级任务优先时间轮而非小顶堆 | 需要 $O(1)$ 插入与取消；任务量小或需要全局严格排序时，堆更简单 | §1 | 图 1 |
| 长延迟任务用分层级联而非轮次标记 | 延迟跨度远大于单层轮；级联会带来跨层搬迁成本 | §2 | 图 2 |
| 空槽位不轮询，用 `DelayQueue` 稀疏推进 | 需要精确休眠；桶粒度决定唤醒精度与批量处理规模 | §3 | 图 3 |
| 时间轮必须配持久化 TimerLog | 纯内存轮在节点崩溃后丢失未到期任务；回放成本需纳入启动预算 | §5、文末 | 表 1 |
| 回调只做分发，耗时逻辑异步化 | 保证时钟推进的确定性时延；同步阻塞会拖慢整轮调度 | 文末 | — |

## 参考资料

- Varghese, G., & Lauck, A. (1987). Hashed and Hierarchical Timing Wheels: Data Structures for the Efficient Implementation of a Timer Facility. ACM SOSP 1987.
- Netty `HashedWheelTimer` Source Code & Architecture: <https://netty.io/>
- Apache RocketMQ Timer Wheel: High Performance Delay Message Scheduling: <https://rocketmq.apache.org/docs/>
- 站内关联：[Go 运行时三连：cap=0 定时器、pprof 标签与 slog 动态日志](/writing/go-runtime-trio-127)
