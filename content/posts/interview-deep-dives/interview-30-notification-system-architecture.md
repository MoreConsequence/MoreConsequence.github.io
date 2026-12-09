---
title: "从多通道流量塑形到幂等状态机的亿级可靠分布式消息推送通知系统架构"
description: "深度拆解跨平台（APNs/FCM/短信/邮件/站内信）亿级分布式推送通知系统的工业级设计。从突发热点下的多通道流量塑形（Traffic Shaping）与三方供应商硬限流适配，到防轰炸频控漏斗与时区敏感型免打扰过滤，再到基于优先级的动态抢占队列、失效设备令牌回收与端到端幂等重试状态机。"
publishedAt: "2026-05-16"
series: "资深工程师面试深度拆解"
tags: ["系统设计", "面试题", "消息推送", "流量整形", "高并发", "分布式系统"]
category: "面试深度拆解"
draft: false
featured: false
---

## 前言

推送系统的矛盾不在“能不能发出去”，而在上游可以瞬间产生数千万条群发诉求，下游的短信通道却只给 500~2000 QPS，用户注意力更是只有每天几条的额度。把这三者放进同一个 FIFO 队列，一条营销活动就能让验证码等上 66 分钟。

本文先算清 11,574 QPS 均值与 50,000 QPS 峰值的差距，再拆开四层机制：按业务语义分车道、按供应商塑形、按用户偏好与频控过滤、按幂等键与状态机兜底。读完后应能判断：哪些流量该排队，哪些该延迟，哪些必须直接丢弃。

> **核心命题卡**
> - **核心问题**：上游业务可在瞬间产生数千万级群发诉求，下游 APNs/FCM/短信/邮件通道却受物理 QPS、供应商信用分与用户注意力三重硬约束，系统如何在不牺牲 OTP 时延承诺的前提下完成削峰、保序与可靠投递。
> - **核心机制**：入口按业务语义分车道（P0 绝对抢占 + P1:P2 加权公平调度）→ 出站按供应商与租户做平滑漏桶塑形 → 偏好位图、频次上限、时区免打扰、滑窗去重四层漏斗过滤 → MurmurHash3 幂等键配合 Redis 24h NX 原子占位，并由失效 Token 异步回收闭环收尾。
> - **适用边界**：适用于多通道异构、第三方供应商硬限流、交易类与营销类消息必须隔离的推送平台；不适用于单通道内网低量通知，也无法绕过供应商侧的限流与信用分惩罚，只把冲突前移为可控排队。
> - **关键证据**：1 亿活跃设备、10 亿条/日（均值约 11,574 QPS）、10 分钟触达 3,000 万（峰值 50,000 QPS）与短信单通道 500~2,000 QPS 的容量精算；分布式 Redis Lua 限流脚本、`SET ... EX 86400 NX` 幂等占位、APNs/FCM 400/410 失效 Token 回收链路。
> - **跳读索引**：容量 → §1.2；分级队列 → §2.2；塑形 → §3；防轰炸 → §4；幂等与回收 → §5；全景 → §6。

**TL;DR：** 在亿级用户规模的现代数字化平台中，消息推送系统（Notification System）早已脱离了“调个第三方 SDK 发请求”的初级阶段。当突发灾备、全员营销或爆款新闻触发千万级群发，系统瞬间面临**第三方供应商（APNs、FCM、电信运营商、邮件厂商）的物理速率截断、低时延验证码（OTP）被海量营销推送阻塞饿死、用户在深夜被重复通知轰炸引发卸载、以及因网络抖动导致的重复扣费通知**等严峻挑战。本文建立端到端的高可靠通知拓扑，推导基于漏桶的多通道流量塑形算法；解构兼顾严格优先级与防止饥饿的多车道队列调度；构建用户偏好位图与时区感知防轰炸漏斗；最后给出无效设备令牌（Device Token）异步回收与两阶段幂等状态机的完整落地方案。

---

## §1 1 亿设备与 10 亿条/日摊出 11,574 QPS，十分钟触达三千万才是真峰值

### 1.1 业务模型与多通道异构性

一个通用的企业级消息推送平台必须承载五大异构通道，且各通道的物理特性差异巨大：

| 推送通道 | 传输协议 / 供应商 | 时延敏感度 | 供应商硬限流与计费边界 | 失败类型特征 |
| :--- | :--- | :--- | :--- | :--- |
| **iOS App Push** | Apple APNs (HTTP/2 多路复用) | 中（秒级） | 无单点 QPS 上限，但连接数受控，依赖持久 TLS 连接 | `BadDeviceToken` (400), `DeviceTokenNotForTopic` |
| **Android Push** | Google FCM / 厂商自建通道 | 中（秒级） | 单项目通常限流数万 QPS | `UNREGISTERED` (设备卸载), `QUOTA_EXCEEDED` |
| **短信 (SMS)** | 阿里云、腾讯云、Twilio | **极高（验证码必须 $\le 3\text{s}$）** | **严格限流（单通道通常 500~2,000 QPS）且按条高额收费** | 手机停机、黑名单拦截、网关通道拥堵 |
| **邮件 (Email)** | SendGrid、Mailgun、自建 SMTP | 低（分钟级） | 供应商严格限制发信速率（防止被标为垃圾邮件 Spam） | 硬退信（Hard Bounce，邮箱不存在）、软退信（Soft Bounce） |
| **站内信 (In-App)** | 自建 WebSocket / SSE / 长轮询 | 极高（毫秒级） | 仅受限于自身长连接服务器的内存与带宽 | 连接中断、客户端未在线 |

> **表 1**：五类通道的物理差异。时延、限流与失败语义各不相同，任何统一发送策略都会在某一类通道上失效。

### 1.2 物理吞吐与容量精算

- **活跃设备/用户总数**：$100,000,000$（1 亿活跃设备）。
- **日常全天推送总量**：$1,000,000,000$ 条 / 日（10 亿条）。
- **常态吞吐量（Steady-State QPS）**：
  $$\text{Average QPS} = \frac{10^9 \text{ msgs}}{86400 \text{ s}} \approx 11,574 \text{ msgs/sec}$$
- **突发脉冲峰值（Peak Burst QPS）**：
  在重大突发新闻或晚间 20:00 黄金档全量大促时，要求在 **10 分钟内完成 3,000 万用户的通知触达**：
  $$\text{Burst QPS} = \frac{30,000,000}{10 \times 60 \text{ s}} = \mathbf{50,000 \text{ msgs/sec}}$$
- **核心工程矛盾**：
  系统内部的吞吐能力可以横向扩容至 50,000 QPS，但下游的电信短信网关或邮件服务商的接口上限可能只有 **2,000 QPS**。如果将 50,000 QPS 盲目砸向下游，将引发海量的 `429 Too Many Requests`，导致连接被封禁乃至下游服务雪崩。

---

## §2 单队列会把 OTP 排在两千万条营销之后，必须分车道加 WFQ

### 2.1 优先级倒置（Priority Inversion）灾难

如果系统采用单一的全局 FIFO 消息队列（如单个 Kafka Topic），当运营团队触发一条推送给 2,000 万用户的全量营销活动时，队列中瞬间堆积了 2,000 万条消息。
此时，某位正在尝试登录绑卡的用户请求了一条**注册验证码短信（OTP SMS）**。
- **灾难后果**：验证码被排在 2,000 万条营销消息之后。按 5,000 QPS 的消费速度，验证码需要等待 $20,000,000 / 5,000 = 4,000\text{ 秒} \approx 66\text{ 分钟}$ 才能被发出。用户早已放弃注册并流失。

### 2.2 多车道分级队列与加权公平调度（WFQ）

系统必须将所有消息在入口处严格进行**业务语义分级**：

```
Incoming Notifications
          │
          ├── P0 (Emergency / OTP): 注册验证码、支付扣款、安全警报 (SLA < 3s)
          ├── P1 (Transactional): 订单发货、预约提醒、物流变更 (SLA < 1m)
          └── P2 (Marketing / Bulk): 节日促销、活动大促、每周简报 (SLA < 1h)
# 不变量：消息在入口处恒按业务语义定级，级别一旦确定不可在下游被提升或降级
```

> **图 1**：三类业务语义分级。级别由消息用途而非发送方决定，OTP 与营销从进入系统起就走不同路径。

```
┌─────────────────────────────────────────────────────────────┐
│                     Multi-Lane Queue Architecture           │
│  [ P0 Queue (Critical OTP) ]  --> 纯独立通道，零排队         │
│  [ P1 Queue (Transactional)]  --> 专用高优 Worker 池        │
│  [ P2 Queue (Marketing)    ]  --> 大容量弹性缓冲池          │
└──────────────────────────────┬──────────────────────────────┘
                               │
                               ▼
            [ Weighted Fair Queuing (WFQ) Dispatcher ]
              Weight Ratio: P0: 100% (绝对抢占)
                            P1 : P2 = 8 : 2 (保底比例，防止 P2 彻底饥饿)
# 不变量：P0 恒走独立 Topic 与独立线程池；P1/P2 消费权重恒为 8:2，P2 永不被完全饿死
```

> **图 2**：多车道队列与 WFQ。P0 用绝对抢占保时延，P1/P2 用固定权重防饥饿，两条规则分别解决“等不起”和“等不到”。

#### 调度算法规则：
1. **P0 队列绝对抢占（Strict Preemption）**：
   P0 验证码消息通过独立的专用 Kafka Topic 和独立的 Worker 线程池发送，绝不与任何营销消息共享带宽和下游通道配额；
2. **加权轮询（Weighted Round-Robin）**：
   在常规 Worker 处理 P1 与 P2 队列时，采用 $8:2$ 的动态消费权重。即使 P1 处于高位，每个调度周期也至少消化 20% 的 P2 营销消息，防止非核心业务被无限期挂起饿死。

---

## §3 供应商只给 500~2000 QPS，推送引擎的职责是塑形而不是拒绝

面对下游供应商的物理吞吐上限，推送系统的核心职责是**流量整形（Shaping）而非简单拒绝（Dropping）**。

### 3.1 令牌桶（Token Bucket）与平滑漏桶（Leaky Bucket）的选型

- **令牌桶**允许一定程度的突发流量（Burst）；
- **漏桶**则以绝对恒定的速率流出请求，具有极佳的**平滑波形（Smoothing）**效果。

针对第三方短信网关（如供应商硬性要求“不得超过 1,000 请求/秒”），推送引擎在每个供应商的出站客户端采用**平滑流控器**：

```
Bursty Outbound Requests (Up to 10,000 QPS)
                     │
                     ▼
          ┌─────────────────────┐
          │  Leaky Bucket Buffer│
          │  (Redis / Local Ring│
          └──────────┬──────────┘
                     │ Constant Leak Rate (e.g., Exactly 1,000 QPS)
                     ▼
       [ Third-Party SMS Gateway (Vendor) ]
       (零 429 错误，维持供应商最高允许吞吐)
# 不变量：出站速率恒等于漏桶设定值，突发只改变缓冲区深度，不改变向下游的发出速率
```

> **图 3**：漏桶塑形。入口 10,000 QPS 的突发被摊成 1,000 QPS 的恒定流出，代价是排队延迟，收益是不触发 429 与信用分惩罚。

### 3.2 基于分布式 Redis Lua 的多维租户限流

不仅全局通道需要限流，为了防止某个突发业务线（如突然故障导致死循环发报警的游戏业务）把全公司的短信额度耗尽，系统必须按**业务线（Tenant）+ 通道（Channel）**进行联合限流：

```lua
-- KEYS[1]: 业务通道限流键 (e.g., rate:sms:order_service)
-- ARGV[1]: 限制周期窗口（秒，如 1）
-- ARGV[2]: 周期内最大允许配额 (如 500)
-- 不变量：计数、TTL 与判定必须同一脚本原子完成；配额 500 表示恰好放行 500 次，判定用 > 而非 >=
local current = redis.call('INCR', KEYS[1])
if tonumber(current) == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
end
if tonumber(current) > tonumber(ARGV[2]) then
    return 0 -- 触发限流拦截，进入降级重试队列
else
    return 1 -- 允许放行
end
```

---

## §4 发太多比发不出更致命，四层漏斗守住用户注意力

推送系统最怕的不是“发不出”，而是“发太多”。如果用户因频繁打扰而直接关闭了系统的通知权限，或者卸载了 App，该用户的数字化生命周期直接终结。

### 4.1 防轰炸频控漏斗（Fatigue Control Funnel）

每条即将发出的通知必须经过一个四级过滤漏斗：

```
Raw Notification Event
         │
         ▼
[ Stage 1: 全局用户偏好校验 (Preference Bitmask) ]
├── 是否全局退订营销推送？
└── 是否关闭了该类别的通知渠道？
         │ (Pass)
         ▼
[ Stage 2: 频次硬限制 (Frequency Capping) ]
├── 单用户每小时营销推送上限 <= 1 条
└── 单用户每天总营销推送上限 <= 3 条
         │ (Pass)
         ▼
[ Stage 3: 时区感知夜间免打扰 (Timezone-Aware DND) ]
├── 获取用户本地当前物理时间 (Local Time = UTC + Offset)
└── 处于 22:00 ~ 08:00 之间？
    ├── 是: 延迟至次日 08:30 发送 (推入延时队列)
    └── 否: 立即放行
         │ (Pass)
         ▼
[ Stage 4: 相似内容滑动窗口去重 (Semantic Deduplication) ]
└── 过去 10 分钟内已收到相同业务事件？ --> 直接丢弃
# 不变量：四层漏斗恒按偏好、频次、免打扰、去重顺序执行，任一拒绝即终止且不进入下游
```

> **图 4**：防轰炸四层漏斗。越靠前的层越便宜也越确定，把“用户明确拒绝”放在最前面可以省掉后续全部计算与发送。

### 4.2 用户偏好矩阵与位图高效过滤（Preference Bitmask）

每个用户可能拥有数十个通知偏好开关（如“订单状态更新”、“优惠折扣”、“好友互动”、“安全通知”等，且细分为 Push、SMS、Email）。
如果每次推送都在数据库中执行多表联查，数据库将被数万 QPS 的查询击穿。

#### 极致位图压缩与内存缓存：
将用户的通道偏好编码为一个 32 位的整型位掩码（Bitmask）：
- Bit 0: Push - Marketing (1: 允许, 0: 关闭)
- Bit 1: Push - Transactional
- Bit 2: SMS - Marketing
- Bit 3: SMS - OTP (强制为 1，不可关闭)
- Bit 4: Email - Digest

```
User Preference Bitmask: 0b00001011 (Decimal 11)
Check: (UserBitmask & MASK_SMS_MARKETING) != 0
// 不变量：Bit 3（SMS - OTP）在写入侧强制为 1，偏好更新只允许修改营销与摘要类位
```

> **图 5**：偏好位图。一次按位与就能判定放行，亿级用户只占数百 MB 内存；OTP 位由写入侧强制置 1，用户无法关掉安全通知。
- **性能核算**：利用位与（Bitwise AND）运算，仅需 **1 个 CPU 周期（纳秒级）** 即可判定是否放行；
- 用户位图完整驻留在 Redis 集群中，1 亿用户仅消耗数百 MB 内存，彻底隔离数据库。

---

## §5 幂等键加 24 小时 NX 占位，失效 Token 必须异步回收

### 5.1 通知生命周期状态机

在不可靠的网络环境下，消息的传递必然面临超时与重试。系统必须通过确定的状态机保证端到端的一致性。

```
                    创建任务
                       │
                       ▼
                 ┌───────────┐
                 │  CREATED  │
                 └─────┬─────┘
                       │
                       ▼ 校验偏好与频控通过
                 ┌───────────┐
                 │  QUEUED   │
                 └─────┬─────┘
                       │
                       ▼ Worker 获取并调用供应商
                 ┌───────────┐
                 │DISPATCHING│
                 └─────┬─────┘
        ┌──────────────┴──────────────┐
        ▼ (Vendor 200 OK)             ▼ (429 / Timeout / Network Error)
┌───────────────┐              ┌───────────────┐
│DELIVERED_VNDR │              │    FAILED     │ (可恢复重试)
└───────┬───────┘              └───────┬───────┘
        │                              │ (指数退避达到最大上限)
        ▼ (User Clicked / Read)        ▼
┌───────────────┐              ┌───────────────┐
│CONFIRMED_READ │              │   DEAD_LETTER │ (死信队列 / 人工介入)
└───────────────┘              └───────────────┘
# 不变量：状态只能沿 CREATED→QUEUED→DISPATCHING→DELIVERED/FAILED 单向推进，重试不回到已终态
```

> **图 6**：通知生命周期状态机。发送超时进入可重试的 FAILED，退避耗尽才落到死信，避免无限重试与状态回退。

### 5.2 业务幂等去重键（Idempotency Key）

在微服务拓扑中，订单服务可能因超时重试向推送中心连续投递两次相同的“扣款成功通知”。
- **去重签名生成**：
  $$\text{IdempotencyKey} = \text{MurmurHash3}(\text{UserID} + \text{EventType} + \text{BusinessEntityID})$$
  例如：`hash("usr_9988" + "PAYMENT_SUCCESS" + "ord_20260516_1001")`。
- **两阶段原子占位**：
  在推入发送队列前，在 Redis 中执行原子占位：
  ```bash
  # 不变量：NX 保证同一键 24 小时内仅首次写入成功；EX 必须覆盖业务全部重试窗口，提前过期会让重复投递重新穿透
  SET idempotency:msg:hash_value 1 EX 86400 NX
  ```
  若返回 `nil`，说明该业务事件在 24 小时内已被调度处理过，判定为重复事件，直接静默丢弃。

### 5.3 脏数据与失效设备令牌回收（Token Invalidation Pipeline）

在移动端生态中，用户卸载 App、更换手机或重置系统会导致旧的 `DeviceToken` 永久失效。
- 如果不对失效 Token 进行清理，每次营销群发都会向 Apple/Google 发送数百万个无效请求；
- **苹果与谷歌的惩罚机制**：APNs 和 FCM 会监控发送方的无效 Token 比例，长期向失效 Token 发送推送会导致全平台的通道信用分下降，被实施严重的限流甚至连接封禁。

```
APNs / FCM Response: HTTP 400 BadDeviceToken / 410 Gone
                     │
                     ▼
   [ Feedback / Invalidation Worker ]
                     │
                     ▼ 异步批量投递至 Kafka: "device-token-cleanup"
   [ Device Registry Database ]
   UPDATE user_devices 
   SET is_active = FALSE, updated_at = NOW() 
   WHERE device_token = 'token_abc123';
# 不变量：400/410 响应恒只触发异步解绑，发送路径绝不因清理无效 Token 而同步阻塞
```

> **图 7**：失效 Token 回收链路。发送侧只投递清理事件，注册表由后台批量更新，既避免阻塞也保住通道信用分。

- **异步解绑流水线**：Worker 收到 400/410 错误码后，绝对不要同步阻塞执行数据库修改，而是打包推入 Kafka 清理队列，由后台批处理 Worker 定期批量将无效 Token 标记下线，确保注册表保持高纯净度。

---

## §6 入口、优先级总线、塑形 Worker 与回收链路各司其职

```
[ Internal Upstream Services (Order, Auth, Marketing, AI Agent) ]
                         │ (gRPC / HTTP REST)
                         ▼
┌───────────────────────────────────────────────────────────────────────────┐
│             Notification Ingestion Gateway (Stateless Cluster)            │
│  ├── Auth & Rate Limiter (按租户配额限流)                                 │
│  ├── Idempotency Filter (Redis 24h NX 占位去重)                           │
│  ├── Preference & DND Funnel (用户偏好位图过滤、本地时区免打扰判定)       │
│  └── Content Renderer (Mustache 模板引擎、i18n 多语言渲染)               │
└────────────────────────────────────┬──────────────────────────────────────┘
                                     │
                                     ▼
┌───────────────────────────────────────────────────────────────────────────┐
│               Traffic Shaping & Priority Messaging Bus (Kafka)            │
│  ├── Topic: priority-otp (P0 极速验证码通道)                              │
│  ├── Topic: transactional (P1 交易状态通知)                               │
│  └── Topic: bulk-marketing (P2 大促营销流)                                │
└────────────────────────────────────┬──────────────────────────────────────┘
                                     │
                                     ▼
┌───────────────────────────────────────────────────────────────────────────┐
│             Notification Dispatcher Workers (Horizontal Autoscaling)      │
│  ├── Weighted Fair Queue Scheduler (8:2 动态权重防饥饿)                   │
│  ├── Channel Traffic Shaper (平滑漏桶，适配三方供应商严格 QPS)            │
│  └── Circuit Breaker & Retry Engine (带 Jitter 的指数退避)                │
└───────┬──────────────┬──────────────┬──────────────┬──────────────────────┘
        │              │              │              │
        ▼              ▼              ▼              ▼
   [ APNs H2 ]    [ FCM HTTP ]   [ SMS Gateway]  [ SendGrid ]  [ WebSocket Hub ]
        │              │              │              │                │
        └──────────────┴───────┬──────┴──────────────┴────────────────┘
                               ▼
     [ Feedback & Invalidation Consumer: 无效 Token 回收与状态归档 ]
# 不变量：入口恒只写优先级总线，发送速率恒由 Dispatcher 的通道塑形器决定，回收链路恒异步
```

> **图 8**：端到端推送架构。入口做鉴权、幂等与偏好过滤，Kafka 按优先级分 Topic，Dispatcher 负责塑形与重试，反馈消费者闭环回收。

---

## §7 五千万群发、APNs 长连接与触达率最终回到扇出与埋点

### Q1：当运营需要向 5,000 万全量用户群发一条大促通知时，如果在入口处直接向 Kafka 写入 5,000 万条消息，瞬间会发生什么？如何优雅架构？
> **深度回答**：
> 1. **直接写入的灾难后果**：
>    瞬间向 Kafka 塞入 5,000 万条消息会导致磁盘写入 I/O 尖峰、PageCache 剧烈换页、引发 broker 停顿，同时将正常的交易和验证码消息挤压到延迟几十秒；
> 2. **扇出解耦（Fan-out on Scheduling，分批游标分发）**：
>    - 运营系统只向网关提交一条广播任务元数据：`BroadcastTask{id: 101, segment: "all_active", template: "sale_50"}`；
>    - **批量切片分发器（Batch Slicer Worker）**：后台专用分发器以固定步长（如每批 5,000 个用户）分段扫描用户库或 Elasticsearch 索引，配合时间延迟平滑推入消息队列；
>    - 将 5,000 万的写入压力在时间轴上均匀打平到 30~60 分钟内，实现零波形尖峰的优雅广播。

### Q2：苹果 APNs 采用基于 HTTP/2 的长连接多路复用，相比传统的 HTTP/1.1 短连接，系统在网络层需要做哪些深度优化？
> **深度回答**：
> 1. **长连接池化与保活（Persistent H2 Connection Pool）**：
>    APNs 每次建立 TLS 握手开销极其高昂（需要交换公私钥与证书验证）。系统必须维护与苹果网关的持久化 HTTP/2 握手连接池，单条连接上并发承载多达数百个流（Streams），严禁每次推送都重新建立 TCP 握手；
> 2. **心跳与静默中断防御（PING Frame Keep-Alive）**：
>    网络防火墙和 NAT 网关通常在几分钟空闲后悄然剔除连接。Worker 必须定期发送 HTTP/2 `PING` 帧，一旦发现探测超时，提前重建连接，避免发送真实推送时遭遇写管道破裂（Broken Pipe）。

### Q3：如何精准度量通知的端到端触达率（Delivery Rate）与转化漏斗？
> **深度回答**：
> 1. **全链路三阶段追踪埋点**：
>    - **Sent（已发送）**：系统成功将请求推给第三方网关并收到供应商的 200 OK / MessageID；
>    - **Delivered（已送达）**：通过手机端集成轻量级 Notification Service Extension（iOS）或 Background BroadcastReceiver（Android），在系统托盘渲染通知成功后，后台静默向平台回传一条轻量 ACK 埋点；
>    - **Opened / Clicked（已点击）**：用户点击通知横幅唤醒 App，携带通知跟踪参数上报；
> 2. **异步聚合统计**：将各阶段埋点事件推入 ClickHouse / Flink 流式计算引擎，实时生成不同通道、不同文案的漏斗转化大盘，为算法推荐和频控优化提供数据闭环。

---

## 总结与重点回溯

回到开头：数千万级群发、供应商硬限流与 OTP 时延承诺如何同时成立？答案是承认下游容量不可改变，把冲突前移到系统内部解决：用车道隔离保证 OTP 不被营销阻塞，用漏桶把突发摊成供应商能接的波形，用偏好与频控把“不该发”的消息尽早丢掉，最后用幂等键和异步回收兜住重试与脏数据。每一步都不是提高吞吐，而是把不可控的冲击变成可控的排队与丢弃。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| :--- | :--- | :--- | :--- |
| P0 必须物理隔离，P1/P2 用固定权重防饥饿 | 依赖业务方能正确标注级别；级别误标会让营销占用 OTP 通道 | §2.2 | 图 1、图 2 |
| 出站必须塑形而非直接拒绝 | 漏桶会引入排队延迟；对时延极敏感的 OTP 需独立通道与独立配额 | §3.1 | 图 3 |
| 租户级限流需 Lua 原子计数加 TTL | 依赖 Redis 可用；单键热点需分片或本地预扣 | §3.2 | Lua 脚本 |
| 偏好、频次、免打扰、去重按序漏斗过滤 | 时区与 DND 依赖准确的用户时区；错误时区会把白天消息延迟到深夜 | §4.1 | 图 4、图 5 |
| 幂等键需覆盖业务全部重试窗口 | 24 小时短于业务重试周期就会重新穿透；跨键语义重复无法拦截 | §5.2 | 图 6 |
| 失效 Token 必须异步回收 | 只能处理供应商明确返回的 400/410；静默失效仍需按活跃度淘汰 | §5.3 | 图 7 |
| 广播必须切片扇出而非一次写入 | 切片速度需与下游容量匹配；过快仍会打爆 Kafka 或通道 | §7 Q1 | 图 8 |

> **表 2**：七条判据的成立前提与失效边界；推送系统的可靠性来自对下游容量的尊重，而不是更大的队列。

---

## 参考资料与规范出处

- **Apple Developer Documentation** - *Sending Notification Requests to APNs (HTTP/2 Provider API)*.
- **Google Firebase Documentation** - *Firebase Cloud Messaging (FCM) HTTP v1 API Overview*.
- **IETF RFC 7540** - *Hypertext Transfer Protocol Version 2 (HTTP/2) Multiplexing and Flow Control*.
- **Twilio & Aliyun SMS Developer Guides** - *Rate Limiting and Throughput Best Practices for Telecom Gateways*.
- **Martin Kleppmann** - *Designing Data-Intensive Applications (Reliable Messaging and Stream Processing)*.
