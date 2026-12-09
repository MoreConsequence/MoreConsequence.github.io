---
title: "长耗时 AI 任务的异步架构设计 —— 轮询、SSE、Webhook 与持久化工作流"
description: "针对大模型推理与多步 Agent 任务动辄数十秒至数分钟的高延迟特性，由浅入深拆解后端异步化演进：同步 HTTP 的网关超时与线程池耗尽、202 Accepted 与任务轮询状态机、SSE 断线重连与 Last-Event-ID 事件补发、Webhook 签名鉴权与防重放、以及持久化工作流在进程重启后的故障恢复。"
publishedAt: "2026-06-29"
updatedAt: "2026-12-07"
draft: false
featured: false
series: "面向后端工程师的 AI 架构与工程实战"
tags:
  - "AI Engineering"
  - "Async Architecture"
  - "Task Queue"
  - "Webhook"
  - "SSE"
  - "Backend Systems"
---

**TL;DR：** 同步请求-响应假设任务在数百毫秒内结束；LLM 与 Agent 把单次请求拉长到数十秒甚至数分钟，网关超时、线程池耗尽与用户刷新产生的孤儿任务会同时出现。可靠做法是把“提交”与“取结果”拆成两个生命周期：202 + 轮询负责最低成本的解耦，SSE 用 Last-Event-ID 补齐断线期间的事件，Webhook 用签名、时间戳与重试对接外部系统，持久化工作流则在进程重启后从事件日志恢复。四者不是替代关系，而是按“谁在等结果”选择的四层工具。

## 前言

传统后端 API 的黄金法则是快进快出：请求进入、数据库读写、响应返回，整个链路通常在数十到数百毫秒内完成。监控系统也按这个假设设置慢查询阈值。

LLM 与 Agent 打破了这个假设。自回归解码必须逐 Token 串行前向，工具调用与沙箱执行又会叠加不可预测的等待。本文按任务生命周期的演进，拆解四种异步通知方式的适用边界与实现不变量。

> **核心命题卡**
> - **核心问题**：当任务耗时从毫秒级扩展到分钟级，如何在不拖垮网关与线程池的前提下，让客户端可靠地拿到进度与最终结果？
> - **核心判断**：异步化的关键不是换一个更长的超时，而是把任务生命周期从 HTTP 连接生命周期中剥离。通知方式应按“谁在等结果”选择：浏览器等进度用 SSE，后端系统对接用 Webhook，内部多步编排用持久化工作流，最低成本兜底用 202 + 轮询。
> - **适用边界**：适用于单次执行超过网关读超时、需要进度反馈或跨系统回调的 AI 任务；毫秒级同步查询或纯后台批处理不需要引入完整异步栈。
> - **跳读索引**：同步为何破产 → §1；202 与轮询 → §2；SSE 重连 → §3；Webhook 安全 → §4；持久化工作流 → §5；实现与清单 → §6/§7；方案对照 → §8；总结反查 → §末。

> **系列导航**：本文是《面向后端工程师的 AI 架构与工程实战》第十八篇；全局蓝图见 [第 00 篇](/writing/ai-backend-00-architecture-blueprint)，上游协同见 [第 02 篇](/writing/ai-backend-02-streaming-gateway-sse-backpressure) 与 [第 08 篇](/writing/ai-backend-08-deterministic-agent-state-machine)。

---

## §1 同步阻塞在分钟级任务上会同时击穿网关、线程池与账单

自回归解码的物理约束是串行：每生成一个 Token，都要完成一次前向传播。按 30 Tokens/s 的常见解码速度估算，生成 1200 个 Token 约需 40 秒；这是数量级估算，不是实测基准。若链路中还有搜索、数据库查询或沙箱执行，总耗时很容易进入数分钟区间。

```text
# 不变量：网关连接、应用线程与 GPU 推理被绑在同一条请求上，任何一段超时都会向上游传导
传统同步调用的灾难连锁反应：
[ 浏览器 / 客户端 ]
       |
       | 1. HTTP POST /api/generate (同步阻塞发起)
       v
[ Nginx 反向代理 ]  <-- 常见的 proxy_read_timeout 在 60 秒量级
       |
       | 2. 占用一个反向代理连接
       v
[ 后端 API 服务 (Spring/Go/Node) ]  <-- 阻塞一个 Worker 线程 / Goroutine
       |
       | 3. 同步调用外部大模型 API (耗时数十秒到数分钟)
       v
[ LLM 供应商 API / GPU 集群 ]
```

> **图 1**：同步链路把网关连接、应用线程与 GPU 推理绑在同一条请求上，任何一段先超时，都会沿着调用链向上游传导。

同步架构的资源占用不是“请求结束才释放”，而是“从进入网关到模型生成完毕一直占用”。并发一高，三个故障会依次出现：

1. **网关超时**：模型尚未生成完，反向代理先到达读超时，连接被掐断并返回 504。
2. **线程池耗尽**：每个挂起请求占用一个 Worker 线程或连接槽；轻量的登录与查询请求也拿不到资源。
3. **孤儿任务**：用户刷新页面后发起新请求，旧请求仍在后台消耗 GPU；重复几次，账单与算力被无效任务吞掉。

这三类故障共享同一个根因：请求生命周期与任务生命周期被绑死。只要连接断开就意味着任务失去归属，重试与刷新都会放大浪费。

---

## §2 提单与轮询把请求生命周期与任务生命周期拆开

第一层解耦是最经典也最健壮的：客户端只负责提交任务，服务端在毫秒级完成落库与入队后立即返回 202 Accepted；真正的执行由后台 Worker 推进，客户端凭任务 ID 查询状态。

```text
# 不变量：POST 只创建任务，GET 才读取结果；任务状态由服务端持久化
+-------------------------------------------------------------------------------+
|                       提单与轮询交互时序图 (Submit & Poll)                     |
+-------------------------------------------------------------------------------+
Client                   API Gateway / Worker                     Task Database
  |                               |                                     |
  | 1. POST /api/v1/ai/reports    |                                     |
  |------------------------------>|                                     |
  |                               | 2. 生成 taskId, 入库 PENDING 状态   |
  |                               |------------------------------------>|
  |                               | 3. 发送任务消息到消息队列 (Kafka/Redis)|
  | 4. HTTP 202 Accepted          |                                     |
  |    Location: /tasks/T123      |                                     |
  |<------------------------------|                                     |
  |                               |                                     |
  |                               | === 后台 Worker 异步拉取并调用 LLM ===
  |                               |                                     |
  | 5. GET /tasks/T123            |                                     |
  |------------------------------>| 查询状态: PROCESSING (进度 30%)     |
  |<------------------------------|                                     |
  |    (等待 2 秒...)              |                                     |
  | 6. GET /tasks/T123            |                                     |
  |------------------------------>| 查询状态: COMPLETED, 返回最终结果   |
  |<------------------------------|                                     |
```

> **图 2**：202 只负责创建任务并返回查询地址，真正的执行由后台 Worker 推进；客户端与服务端通过任务 ID 而不是长连接保持关联。

RFC 9110 对 202 的语义有明确约束：服务端已接受请求，但处理尚未完成。响应应给出后续查询的位置；`Location` 指向任务资源，`Retry-After` 提示客户端何时再来。

```http
// 不变量：202 只承诺“已受理”，不承诺结果；Location 必须指向可轮询的资源
HTTP/1.1 202 Accepted
Location: /api/v1/tasks/task_98fbc12a
Retry-After: 3
Content-Type: application/json

{
  "task_id": "task_98fbc12a",
  "status": "PENDING",
  "created_at": "2026-06-29T10:00:00Z",
  "poll_url": "/api/v1/tasks/task_98fbc12a"
}
```

任务状态机必须把“可重试”限制在明确的状态迁移上。PENDING 表示尚未被 Worker 领取，PROCESSING 表示正在执行，COMPLETED 与 FAILED 是终态；只有 FAILED 在重试次数未超限时可以回到 PROCESSING。

```text
# 不变量：COMPLETED / CANCELED 是终态；FAILED 仅在重试次数未超限时回到 PROCESSING
[ PENDING ] --Worker 领取--> [ PROCESSING ] --成功--> [ COMPLETED ]
     |                             |
     | 排队超时                     | 模型报错 / 超时
     v                             v
[ CANCELED ]                  [ FAILED ] --重试次数未超限--> [ PROCESSING ]
```

> **图 3**：任务状态机把重试限制在 FAILED → PROCESSING，并要求 COMPLETED 与 CANCELED 不可逆。

轮询的工程风险不在协议，而在频率。固定间隔的 `setInterval` 会让所有客户端在同一秒醒来，把查询压力叠加到数据库上。生产级客户端应采用指数退避加随机抖动，服务端则用 `Retry-After` 给出建议节奏：

- 前几次轮询间隔 1 秒，随后拉长到 3 秒与 5 秒；
- 每次间隔叠加随机抖动，打散同一时刻的请求峰值；
- 任务进入终态后停止轮询，避免无意义的空查。

轮询的代价是额外延迟与查询压力，但它不依赖长连接，也不要求客户端保持在线。对“提交后可以离开、稍后回来取结果”的场景，这仍是最低成本的方案。

---

## §3 SSE 用 Last-Event-ID 把断线重连变成事件补发

当用户需要看到实时进度时，轮询的固定间隔会带来无谓等待。SSE 用一条 `text/event-stream` 长连接把 Worker 的事件持续推给浏览器，延迟取决于事件产生时间，而不是轮询定时器。

```text
# 不变量：每条事件带递增 id；重连必须补发 Last-Event-ID 之后的事件
+-------------------------------------------------------------------------------+
|                      SSE 长任务进度通知与断线自动重连                           |
+-------------------------------------------------------------------------------+
Browser                             API Gateway (SSE)               Redis Pub/Sub
   |                                       |                              |
   | GET /tasks/T123/progress              |                              |
   |-------------------------------------->| 订阅 channel: task_T123      |
   |                                       |----------------------------->|
   | HTTP 200 (text/event-stream)          |                              |
   |<--------------------------------------|                              |
   |                                       | 收到 Worker 事件广播         |
   | id: evt_1                             |<-----------------------------|
   | event: progress                       |                              |
   | data: {"step": "web_search", "pct": 20}                              |
   |<--------------------------------------|                              |
   |                                       |                              |
   | [ 网络闪退 / 移动端切换 Wi-Fi ]        |                              |
   |                                       |                              |
   | (网络恢复，浏览器原生自动重连)         |                              |
   | GET /tasks/T123/progress              |                              |
   | Last-Event-ID: evt_1                  |                              |
   |-------------------------------------->| 查补 evt_1 之后丢失的事件     |
   |                                       |----------------------------->|
   | id: evt_2                             |                              |
   | event: completed                      |                              |
   | data: {"report_url": "https://..."}   |                              |
   |<--------------------------------------|                              |
```

> **图 4**：SSE 的断线恢复不靠重跑任务，而靠 Last-Event-ID 补发缺失事件；任务本身在服务端持续执行。

SSE 的真正价值不在“服务端推送”，而在浏览器原生 `EventSource` 自带的重连协议。服务端为每条事件写入递增的 `id`；连接断开后，浏览器会自动重连，并在请求头中携带 `Last-Event-ID`：

1. 网关读取 `Last-Event-ID`，从 Redis Stream 或事件表中取出该 ID 之后的事件；
2. 先补发缺失事件，再切换到实时订阅；
3. 任务本身不重启，客户端看到的是连续的事件序列。

这条链路有三个容易被忽略的边界。事件必须保留足够长的回放窗口，否则断线太久就无法补齐；代理层可能缓冲响应，需要关闭缓冲并发送心跳；事件消费者必须按 `id` 幂等，补发与实时推送可能重叠。

---

## §4 Webhook 把跨系统回调的安全问题压缩成签名、时间戳与重试三道防线

B2B 集成中，下游系统通常不愿意维持长连接，也不适合高频轮询。它们更愿意提供一个回调 URL，让平台在任务完成后主动 POST 结果。这就是 Webhook 模式。

```text
# 不变量：回调必须带签名与时间戳；接收端按 event_id 幂等处理
[ 合作伙伴系统 ]                                     [ 你的 AI 开放平台 ]
       |                                                    |
       | 1. POST /api/v1/jobs (附带 callback_url)           |
       |--------------------------------------------------->|
       | 2. 202 Accepted (返回 job_id)                      |
       |<---------------------------------------------------|
       |                                                    |
       |                      === 后端异步 Worker 执行 ===
       |                                                    |
       | 3. POST https://partner.com/ai-callback            |
       |    Header: X-Signature-SHA256: 4f1a...             |
       |    Header: X-Timestamp: 1782739200                 |
       |    Payload: { "job_id": "...", "result": "..." }   |
       |<---------------------------------------------------|
       | 4. 200 OK (确认接收成功)                           |
       |--------------------------------------------------->|
```

> **图 5**：Webhook 把结果推送的责任转移给平台，接收端只负责验签、去重与确认；回调失败必须由平台侧重试。

回调把信任问题推到了接收端：这个 POST 真的来自平台，而不是攻击者伪造？请求是否被截获后重放？平台在对方宕机时会不会把结果丢掉？三个问题分别对应签名、时间戳与重试。

$$\text{Signature} = \text{HMAC-SHA256}(\text{Secret}, \text{Timestamp} + "." + \text{Payload})$$

签名必须覆盖原始请求体与时间戳。接收端要用原始字节验签，不能先反序列化再重新编码；JSON 字段顺序或空白变化都会让签名失配。比较签名时应使用常量时间比较，避免时序侧信道。

| 防线 | 机制 | 必须守住的不变量 | 常见失效 |
| --- | --- | --- | --- |
| **签名** | HMAC-SHA256 覆盖时间戳与原始请求体 | 接收端用原始字节验签，不重新序列化 | JSON 重编码导致签名失配 |
| **防重放** | `X-Timestamp` 与当前时间比对 | 时间戳被签名覆盖，窗口按业务设定 | 只验签名不验时间戳，旧包可重放 |
| **重试** | 指数退避重试 5xx 与超时 | 4xx 不重试，达到上限进入死信队列 | 对 4xx 无限重试，放大错误 |
| **幂等** | 接收端按 `event_id` 去重 | 同一事件只产生一次业务副作用 | 补发与重试导致重复扣费或重复写库 |

> **表 1**：签名解决“是谁发的”，时间戳解决“是不是旧包”，重试解决“对方暂时不可用”，幂等解决“重复投递不重复生效”；四者缺一不可。

重试策略要区分可重试与不可重试。网络错误、5xx 与超时可以退避重试；4xx 通常意味着请求本身有问题，继续重试只会放大错误。超过重试上限后进入死信队列，并通知对方运维介入。

---

## §5 持久化工作流让进程重启后从事件日志原地恢复

即使有了队列与回调，多步 Agent 仍有一个缺口：任务执行到第 3 分钟时，后端发版重启，内存中的中间状态全部丢失。普通队列只能重新投递消息，无法告诉 Worker“上一次已经执行到哪一步”。

持久化工作流（Durable Execution）把这个问题转成事件溯源：引擎把每一步决策、Activity 调用与结果写入只追加的事件历史；进程重启后，Worker 重放历史，跳过已完成的步骤，从待执行的位置继续。

这套模型有三条硬约束。Workflow 代码必须确定性，不能直接读取系统时间、随机数或外部 IO；Activity 至少执行一次，业务侧必须用幂等键去重；代码升级要兼容仍在运行的历史，否则重放会走进不存在的分支。

| 维度 | 普通消息队列重试 | 持久化工作流 |
| --- | --- | --- |
| **状态保存** | 只保存消息，不保存执行位置 | 事件历史保存每一步决策与结果 |
| **重启恢复** | 从头重跑或依赖业务幂等 | 重放到断点，跳过已完成 Activity |
| **多步编排** | 由业务代码或状态机手工维护 | Workflow 代码表达，引擎负责恢复 |
| **副作用** | 业务自己保证幂等 | Activity 至少一次，仍需幂等键 |
| **主要债务** | 复杂分支难以恢复 | 确定性约束、版本兼容、历史体积 |

> **表 2**：普通队列解决“消息别丢”，持久化工作流解决“执行到哪一步别丢”；后者用确定性重放换取断点恢复。

Temporal 是这类引擎的代表：Workflow 负责编排，Activity 负责有副作用的调用，事件历史是恢复依据，Worker 只是可替换的执行者。它适合多步、长周期、需要人工审批或外部事件推进的任务；单步推理用普通队列更轻。

---

## §6 生产级 Python 调度引擎要把状态、签名与回调顺序写成不变量

下面的实现把前四层机制压缩在一个可运行原型里：提单、状态查询、Webhook 签名与完成回调。代码保留原有逻辑，重点标注五条不变量。

```python
import hmac
import hashlib
import json
import time
import uuid
from typing import Dict, Any, Optional

class AsyncTaskStatus:
    PENDING = "PENDING"
    PROCESSING = "PROCESSING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"

class AIAsyncTaskEngine:
    """
    面向生产的高可靠 AI 长任务调度核心
    包含: 任务提单、状态存储、进度推送、Webhook 安全签名与重试
    """
    def __init__(self, webhook_secret: str = "shared_secret_key"):
        self.webhook_secret = webhook_secret.encode('utf-8')
        # 内存模拟 Redis 键值存储: task_id -> task_record
        self.task_store: Dict[str, Dict[str, Any]] = {}

    def submit_task(self, prompt: str, callback_url: Optional[str] = None) -> Dict[str, Any]:
        """
        处理客户端 POST 提交，完成落库与入队后立即返回 202 语义载荷
        """
        task_id = f"task_{uuid.uuid4().hex[:12]}"
        now = time.time()

        record = {
            "task_id": task_id,
            "prompt": prompt,
            "status": AsyncTaskStatus.PENDING,
            "progress_pct": 0,
            "callback_url": callback_url,
            "created_at": now,
            "updated_at": now,
            "result": None,
            "error": None
        }
        # 不变量 1：先落库再入队，避免 Worker 先于状态记录看到任务
        self.task_store[task_id] = record

        # 生产中在此处投递消息到 Redis Stream / Kafka
        # await redis.xadd("ai_tasks_queue", {"task_id": task_id})

        return {
            "task_id": task_id,
            "status": AsyncTaskStatus.PENDING,
            "poll_url": f"/api/v1/tasks/{task_id}",
            "retry_after_seconds": 3
        }

    def poll_task_status(self, task_id: str) -> Dict[str, Any]:
        """
        客户端 GET 轮询接口
        """
        record = self.task_store.get(task_id)
        if not record:
            raise KeyError(f"Task {task_id} not found")

        # 不变量 2：查询接口只读，不得推进状态或刷新 updated_at
        response = {
            "task_id": task_id,
            "status": record["status"],
            "progress_pct": record["progress_pct"],
            "updated_at": record["updated_at"]
        }

        if record["status"] == AsyncTaskStatus.COMPLETED:
            response["result"] = record["result"]
        elif record["status"] == AsyncTaskStatus.FAILED:
            response["error"] = record["error"]

        return response

    def _generate_webhook_headers(self, payload_str: str) -> Dict[str, str]:
        """
        生成符合企业安全标准的 Webhook 签名与时间戳 Header
        """
        timestamp = str(int(time.time()))
        # 不变量 3：时间戳必须进入签名内容，否则旧包可被重放
        signed_content = f"{timestamp}.{payload_str}".encode('utf-8')
        signature = hmac.new(self.webhook_secret, signed_content, hashlib.sha256).hexdigest()

        return {
            "Content-Type": "application/json",
            "X-Signature-SHA256": signature,
            "X-Timestamp": timestamp
        }

    def worker_finish_task(self, task_id: str, generated_text: str):
        """
        后台异步 Worker 完成大模型调用后的收口处理
        """
        record = self.task_store.get(task_id)
        if not record:
            return

        # 不变量 4：先提交终态，再触发外部回调；回调失败不能回滚任务结果
        record["status"] = AsyncTaskStatus.COMPLETED
        record["progress_pct"] = 100
        record["result"] = generated_text
        record["updated_at"] = time.time()

        # 若存在 Webhook 回调地址，触发安全外送
        if record.get("callback_url"):
            payload = json.dumps({
                "event": "ai_task_completed",
                "task_id": task_id,
                "result": generated_text,
                "timestamp": record["updated_at"]
            })
            # 不变量 5：签名覆盖最终 payload；回调重试必须复用同一业务事件 ID
            headers = self._generate_webhook_headers(payload)
            # 在后台协程中执行 requests.post(record["callback_url"], data=payload, headers=headers)
            print(f"[Worker] 触发 Webhook 回调至: {record['callback_url']}, 签名: {headers['X-Signature-SHA256'][:10]}...")
```

原型用内存字典模拟存储，也没有实现消息队列、幂等锁与真实 HTTP 回调。生产落地时，任务记录必须先落库再入队；Worker 领取任务要抢分布式锁；回调发送要独立重试并记录投递结果。

---

## §7 六道检查面决定异步化是否真正可靠

| 维度 | 检查项 | 生产合格标准 | 常见反模式 |
| --- | --- | --- | --- |
| **网关保护** | 同步转异步边界划分 | 超过网关读超时的 AI 处理，强制走 202 异步任务体系 | 允许前端直接发起同步长请求，频繁触发 504 |
| **资源防漏** | 客户端断连级联取消 | 监听到客户端 AbortSignal 时，向后台 Worker 广播终止指令 | 用户刷新后旧请求继续消耗算力，产生孤儿任务 |
| **轮询频率** | 客户端请求流控与退避 | 强制指数退避加随机抖动，或由服务端返回 `Retry-After` | 前端用固定短间隔暴力轮询，把数据库查崩 |
| **回调安全** | Webhook 防伪与防重放 | 校验 HMAC-SHA256 签名，并限制 `X-Timestamp` 偏差 | 回调不做鉴权明文推送，可被伪造或重放 |
| **任务幂等** | 异步消息防重复消费 | Worker 先抢分布式锁，执行前检查任务状态 | 队列重试导致同一长任务并发执行两次 |
| **重启恢复** | 多步任务断点续跑 | 使用持久化工作流或事件历史，Activity 带幂等键 | 把多步状态放在进程内存，发版即丢 |

> **表 3**：网关、资源、轮询、回调、幂等与恢复是六个独立检查面；任何一面缺失，异步化都会退化成“把同步问题搬到后台”。

---

## §8 四种通知方式的失效模式决定选型，而不是性能数字

很多团队在选型时会比较“哪种方式更快”。在异步任务里，性能差异通常不是决定因素；真正决定长期维护成本的是失效模式：断线、重启、重复投递与外部系统不可用。

| 失效模式 | 同步 HTTP | 202 + 轮询 | SSE | Webhook | 持久化工作流 |
| --- | --- | --- | --- | --- | --- |
| **网关超时** | 高风险 | 无 | 长连接仍需心跳 | 无 | 无 |
| **线程占用** | 请求全程占用 | 提单与查询瞬时占用 | 连接占用，可事件驱动 | 无 | Worker 按任务占用 |
| **用户刷新** | 产生孤儿任务 | 任务继续，可重新查询 | Last-Event-ID 续传 | 不适用 | 不适用 |
| **进程重启** | 任务丢失 | 状态在库，可恢复 | 事件需留存 | 回调可重试 | 事件历史恢复 |
| **外部系统集成** | 需对方保持连接 | 对方需轮询 | 不适合 | 原生适配 | 可封装 |
| **主要债务** | 超时与资源耗尽 | 轮询延迟与查询压力 | 事件保留与代理缓冲 | 签名、重放与幂等 | 确定性与版本兼容 |

> **表 4**：这是机制层失效模式对照，不是压测结果；具体阈值取决于网关、线程池、事件保留窗口与存储配置。

这张表是机制推演，不是压测结果。实际阈值取决于网关超时、线程池大小、事件保留窗口与存储吞吐。选型时应先用业务约束排除不可接受的失效模式，再谈延迟与吞吐。

---

## 总结与重点回溯

长耗时 AI 任务的可靠性不来自“把超时调大”，而来自把任务生命周期从 HTTP 连接生命周期中剥离。202 让提交变轻，SSE 让进度可见，Webhook 让跨系统对接可控，持久化工作流让进程重启不再等于任务丢失。

选型顺序可以按“谁在等结果”判断：浏览器等进度用 SSE；后端系统对接用 Webhook；内部多步编排用持久化工作流；只需要最终结果且能接受延迟，用 202 + 轮询兜底。无论选哪种，都要回答幂等、取消与可观测三个问题。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 同步 HTTP 不适合分钟级任务 | 网关读超时与线程池容量有限 | §1 | 图 1 |
| 202 只表示已受理，不表示完成 | 必须提供可查询的任务资源 | §2 | 图 2 / HTTP 示例 |
| 轮询需要指数退避与抖动 | 否则固定间隔会把查询压力叠加到数据库 | §2 | 图 3 |
| SSE 断线重连依赖 Last-Event-ID | 事件必须可回放且有保留窗口 | §3 | 图 4 |
| Webhook 必须验签、防重放并幂等 | 原始字节验签，时间戳在签名内 | §4 | 图 5 / 表 1 |
| 持久化工作流解决进程重启恢复 | Workflow 确定性，Activity 幂等 | §5 | 表 2 |
| 取消必须传播到 Worker | 否则刷新页面会产生孤儿 GPU 任务 | §7 | 表 3 |
| 通知方式按结果消费者选择 | 没有一种方式覆盖所有场景 | §8 | 表 4 |

---

## 参考资料与规范出处

1. **IETF RFC 9110.** *HTTP Semantics (Section 15.3.3: 202 Accepted).* Internet Engineering Task Force. [RFC 9110](https://datatracker.ietf.org/doc/html/rfc9110#section-15.3.3)
2. **WHATWG HTML Living Standard.** *Server-Sent Events (Section 9.2).* [html.spec.whatwg.org](https://html.spec.whatwg.org/multipage/server-sent-events.html)
3. **Standard Webhooks Working Group.** *Standard Webhooks Specification (HMAC-SHA256 & Timestamp Verification).* [standardwebhooks.com](https://www.standardwebhooks.com/)
4. **Temporal Technologies.** *Temporal Durable Execution Architectural Blueprint: Workflows and Activities.* [docs.temporal.io](https://docs.temporal.io/)
5. **Kleppmann, M. (2017).** *Designing Data-Intensive Applications, Chapter 11: Stream Processing.* O'Reilly Media.
