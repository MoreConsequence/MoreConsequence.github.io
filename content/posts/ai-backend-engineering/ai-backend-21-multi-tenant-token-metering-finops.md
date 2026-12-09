---
title: "多租户 Token 计量与双轨限流原理解析"
description: "企业级 AI 成本治理与配额网关解析：从按次计费到非对称 Token 核算的本质差异、两阶段配额预扣与对账协议、Redis Lua 双轨原子限流与时钟倾斜防护、悬空预扣超时清理，以及 PostgreSQL 复式记账流水审计。"
publishedAt: "2026-07-02"
updatedAt: '2026-12-07'
draft: false
featured: false
series: "面向后端工程师的 AI 架构与工程实战"
tags:
  - "AI Engineering"
  - "FinOps"
  - "Multi-Tenancy"
  - "Rate Limiting"
  - "Token Metering"
  - "Backend Systems"
---

**TL;DR：** 传统 SaaS 按调用次数计费在 LLM 场景下必然失控：单次请求的 Token 方差可达数个数量级，且输入与输出定价非对称，输出单价通常是输入的数倍。一个按月付费的普通用户若写死循环脚本，可能在极短时间内烧穿远超其月费的算力账单。

**网关必须在请求进入 GPU 前完成三件事：** 按最坏情况预扣额度、用原子脚本同时守住 RPM 与 TPM、在流式结束后精准对账并把每一笔消耗落入不可篡改的复式账本。本文从第一性原理拆解这套零漏费、防透支的 FinOps 治理链路。

> **系列架构体系导航**：
> 本文属于《面向后端工程师的 AI 架构与工程实战》系列第二十一篇。
> - 全局架构蓝图：参见 [《第 00 篇：构建确定性企业级 AI 系统的全局工程蓝图》](/writing/ai-backend-00-architecture-blueprint)
> - 分层定位：**第 1 层：协议转换与流式接入层（Protocol & Streaming Ingress）之成本计量与风控中枢**
> - 上游协同：[《第 02 篇：流式网关与 SSE 背压》](/writing/ai-backend-02-streaming-gateway-sse-backpressure) 与 [《第 05 篇：Prompt Caching 与 FinOps 工程》](/writing/ai-backend-05-prompt-caching-finops-engineering)
> - 工程使命：以低延迟对每次 Token 消耗精确核算，阻止租户恶意刷量，筑起 AI 服务的财务安全边界。

## 前言

在传统 SaaS 里，用 Redis 计数器限制“每分钟 60 次请求”几乎就是全部风控。这个模型成立的前提是：每次调用的资源消耗近似恒定，方差小到可以忽略。

LLM 打破了这个前提。同一条 HTTP 请求，短问答可能只消耗几十个 Token，长文档摘要却可能消耗十万级 Token；输入与输出的计价还不一样。按次数计费等于把成本方差的尾部风险全部留给平台承担。

控制面因此需要一套类似银行预授权的配额协议：请求到达时先冻结最坏成本，生成过程中持续核算，结束后多退少补，所有动作留下可审计流水。下面按“为什么失效 → 如何冻结 → 如何原子限流 → 如何落账 → 分布式边界”的顺序展开。

> **核心命题卡**
> - **核心问题**：在 Token 消耗高度不确定、输入输出非对称定价的 LLM 网关上，如何同时做到不超额透支、不误伤正常流量、且每笔费用可审计？
> - **核心判断**：计费单位必须从“调用次数”切换到“Token × 模型单价”，并以两阶段预扣加原子双轨限流作为财务防线；只做事后扣费或单轨 RPM 限流，都会在高并发流式下被击穿。
> - **适用边界**：面向多租户、按量计费或配额制的大模型 API 网关；单租户内部工具或包年不限量场景无需引入预扣与复式账本复杂度。
> - **跳读索引**：按次计费为何破产 → §1；两阶段预扣与对账 → §2；RPM/TPM 原子限流 → §3；网关内核落地 → §4；复式记账 → §5；分布式边界 → §6；生产检查清单 → §7。

---

## §1 按次计费为何必然破产：Token 方差与非对称定价击穿传统配额

传统后端的防刷逻辑通常只是一个窗口计数器：

```python
# 不变量：窗口内请求计数严格递增，超过阈值立即返回 429；该模型默认每次调用成本近似恒定
current_requests = redis.incr(f"rate:{user_id}:rpm")
if current_requests > 60:
    return HTTP_429_TOO_MANY_REQUESTS
```

这段代码在 LLM 场景下只挡住了“频率”，完全没挡住“单次成本”。真正致命的是单次请求之间的成本方差。

假设你运营一个 AI 文档总结工具，收费 99 元/月、每天限 200 次调用：

- **场景 A（正常用户）**：上传 200 字短问答，输入约 150 Token、输出约 50 Token，单次成本不足 0.001 美元，200 次合计不到 0.5 元，毛利健康。
- **场景 B（恶意或灰产）**：上传十万字 PDF 要求逐章生成大纲，输入约 80,000 Token、输出约 4,000 Token。按主流模型定价，单次成本可达数元人民币。

若该用户当天用满 200 次配额，日成本会轻松越过其月费的十倍以上：

$$200 \times \text{单次长文本成本} \gg 99\text{ 元月费}$$

用户只付了 99 元，平台却在一天内承担了上千元的推理开销。问题不在价格，而在“按次”这个计量单位把方差抹平了。

```text
+-------------------------------------------------------------------------------+
|                    传统按次计费与 AI Token 计费的本质差异                      |
+-------------------------------------------------------------------------------+
  传统 API 资源消耗 (方差极小):
  [ 请求 1: 数十毫秒 ]  [ 请求 2: 数十毫秒 ]  [ 请求 3: 数十毫秒 ]  <-- 成本可预测

  大模型 API 资源消耗 (方差可达三个数量级以上):
  [ 短问答: 数十 Tokens, 成本极低 ]
  -----------------------------------------------------------------------------
  [ 恶魔长文本: 十万级 Tokens, 成本高、耗时长 ]
  (若不做前置 Token 估算与动态配额预扣，财务防线当场失守)
```

> **图 1**：按次计费假定单次成本恒定，而 LLM 的单次 Token 与金额方差可达数个数量级，这是传统配额模型失效的根因。

---

## §2 两阶段预扣为何能堵住流式透支：预授权、冻结与对账

流式输出场景有一个绕不开的死局：**在模型吐出最后一个 Token 之前，没人知道它最终会输出多少。**

如果等流式结束再扣费，一个余额只剩 0.01 美元的租户可以并发发起 10 个长文本请求；放行时每个请求都“合法”，全部结束后平台只能承受坏账。解法是借鉴信用卡预授权，引入两阶段配额预扣。

```text
+-------------------------------------------------------------------------------+
|              两阶段配额预扣与实时对账时序 (Two-Phase Reservation)              |
+-------------------------------------------------------------------------------+
Client                   API Gateway / FinOps                   LLM Provider / GPU
  |                               |                                     |
  | 1. 发起推理请求 (Prompt)       |                                     |
  |------------------------------>|                                     |
  |                               | 2. 本地分词估算 Prompt Token 数      |
  |                               |    并预估最坏成本: Res = In + MaxOut |
  |                               | 3. Redis Lua 原子冻结额度:            |
  |                               |    Balance -= Res (不足立即 402)     |
  |                               |------------------------------------>|
  |                               | 4. 放行请求，建立流式连接            |
  |                               |<------------------------------------|
  | 5. 持续接收 SSE Token 流       | 6. 边推送边累加真实输出 Token 数     |
  |<------------------------------|                                     |
  |                               | 7. 流式结束 (收到 [DONE])            |
  |                               |    实际消耗: Actual = In + RealOut   |
  |                               | 8. 多退少补 (Reconciliation):        |
  |                               |    Refund = Res - Actual             |
  |                               |    Redis: Balance += Refund          |
  |                               |    PostgreSQL: 写入结算记账凭证      |
```

> **图 2**：两阶段协议把“放行”与“结算”拆开，用最坏成本冻结挡住并发透支，再用实际用量对账退回差额。

**第一阶段：前置估算与原子冻结（Reserve Phase）**

- 网关用本地分词器（如 `tiktoken`）在毫秒量级解析 Prompt 长度，记为 $T_{\text{in}}$。
- 按请求指定的 `max_tokens` 计算最坏成本：

$$\text{Estimated Cost} = T_{\text{in}} \times P_{\text{input}} + \text{max\_tokens} \times P_{\text{output}}$$

- 在 Redis 中原子冻结该金额；余额不足则在进入 GPU 前返回 `HTTP 402 Payment Required`。

**第二阶段：后置对账与结算（Commit & Settle Phase）**

- 流式结束时统计真实输出 Token 数 $T_{\text{real\_out}}$，通常远小于 `max_tokens`。
- 计算真实成本：

$$\text{Actual Cost} = T_{\text{in}} \times P_{\text{input}} + T_{\text{real\_out}} \times P_{\text{output}}$$

- 归还差额 $\text{Refund} = \text{Estimated Cost} - \text{Actual Cost}$，并把扣费明细异步写入 PostgreSQL 复式流水。

---

## §3 双轨限流为何必须原子化：RPM 与 TPM 的滑动窗口竞态

只限制 RPM 挡不住单个超长请求，只限制 TPM 又挡不住高频小请求，所以两条轨道都要守。问题在于：很多团队用两个独立的 Redis 命令分别检查 RPM 和 TPM。

这在并发下会产生竞态：同一时间窗内数十个请求几乎同时到达，两个命令之间的间隙足以让超额流量穿透。必须把窗口清理、双轨统计与写入收进同一个 Lua 原子操作。

```lua
-- 不变量：窗口清理、双轨统计、超限判定与记录写入在同一原子操作内完成，任一条轨道超限即整体拒绝
-- KEYS[1]: 租户限流 Key (如 ratelimit:tenant_1001)
-- ARGV[1]: 当前时间戳 (毫秒)
-- ARGV[2]: 本次请求预估 Token 增量
-- ARGV[3]: RPM 限制上限 (如 60 次/分钟)
-- ARGV[4]: TPM 限制上限 (如 100,000 Tokens/分钟)
-- ARGV[5]: 滑动窗口跨度 (通常为 60000 毫秒)

local key = KEYS[1]
local now = tonumber(ARGV[1])
local tokens_requested = tonumber(ARGV[2])
local rpm_limit = tonumber(ARGV[3])
local tpm_limit = tonumber(ARGV[4])
local window = tonumber(ARGV[5])
local clear_before = now - window

-- 1. 清理窗口外的陈旧记录
redis.call('ZREMRANGEBYSCORE', key .. ':requests', '-inf', clear_before)
redis.call('ZREMRANGEBYSCORE', key .. ':tokens', '-inf', clear_before)

-- 2. 统计当前窗口内的请求总数与 Token 总量
local current_requests = redis.call('ZCARD', key .. ':requests')
local current_tokens_raw = redis.call('ZRANGE', key .. ':tokens', 0, -1)
local current_tokens = 0
for _, score in ipairs(current_tokens_raw) do
    current_tokens = current_tokens + tonumber(score)
end

-- 3. 判断是否触犯 RPM 或 TPM 红线
if current_requests + 1 > rpm_limit then
    return {0, "RPM_EXCEEDED", current_requests, current_tokens}
end

if current_tokens + tokens_requested > tpm_limit then
    return {0, "TPM_EXCEEDED", current_requests, current_tokens}
end

-- 4. 配额充足，原子记录本次调用
local member_id = now .. ':' .. math.random(1000, 9999)
redis.call('ZADD', key .. ':requests', now, member_id)
redis.call('ZADD', key .. ':tokens', now, tokens_requested)

-- 设置 Key 自动过期淘汰，防止内存泄漏
redis.call('PEXPIRE', key .. ':requests', window * 2)
redis.call('PEXPIRE', key .. ':tokens', window * 2)

return {1, "SUCCESS", current_requests + 1, current_tokens + tokens_requested}
```

---

## §4 网关内核如何落地：前置精算、冻结对账与账本落库

下面的 Python 片段把前置分词、冻结、对账与账本记录串成一条链路。它用内存字典模拟 Redis，便于本地理解；生产环境应把这些状态放入 Redis 集群，并用 Lua 保证原子性。

```python
# 不变量：任何请求必须先成功冻结最坏成本才可放行；结算时先解冻再按真实用量扣款，差额原路退回
import time
import uuid
import tiktoken
from typing import Dict, Any, Tuple, Optional

class QuotaExceededException(Exception):
    def __init__(self, code: str, msg: str):
        self.code = code
        self.msg = msg
        super().__init__(f"{code}: {msg}")

class MultiTenantFinOpsGateway:
    """
    多租户 Token 计量与成本控制网关
    包含: 本地分词估算、两阶段预扣冻结、后置精准结算
    """
    def __init__(self, pricing_table: Dict[str, Dict[str, float]]):
        # 初始化本地高吞吐分词器，避免每次请求回源外部服务
        self.tokenizer = tiktoken.get_encoding("cl100k_base")
        self.pricing_table = pricing_table

        # 内存模拟 Redis 租户余额与冻结池 (生产中替换为 Redis 集群)
        self.tenant_balances: Dict[str, float] = {}        # 可用余额 (美元)
        self.tenant_holds: Dict[str, float] = {}           # 正在执行中的冻结额度
        self.active_reservations: Dict[str, Dict] = {}     # reservation_id -> 元数据

    def estimate_prompt_tokens(self, prompt: str) -> int:
        """返回精确 Prompt Token 数 (本地分词，毫秒量级)"""
        return len(self.tokenizer.encode(prompt))

    def pre_flight_reserve(
        self,
        tenant_id: str,
        model_name: str,
        prompt: str,
        max_output_tokens: int = 1024
    ) -> str:
        """
        第一阶段：前置估算与原子冻结
        :return: reservation_id (预扣唯一凭证)
        """
        pricing = self.pricing_table.get(model_name)
        if not pricing:
            raise ValueError(f"Model {model_name} not configured in pricing table!")

        prompt_tokens = self.estimate_prompt_tokens(prompt)

        # 最坏情况成本估算 = 输入费用 + 顶格输出费用
        max_cost = (
            (prompt_tokens / 1000.0) * pricing["input_per_1k"] +
            (max_output_tokens / 1000.0) * pricing["output_per_1k"]
        )

        current_balance = self.tenant_balances.get(tenant_id, 0.0)
        current_hold = self.tenant_holds.get(tenant_id, 0.0)

        # 检查可用额度 (余额 - 正在占用的冻结额度)
        if (current_balance - current_hold) < max_cost:
            raise QuotaExceededException(
                "INSUFFICIENT_FUNDS",
                f"租户可用额度不足！需预扣 ${max_cost:.4f}，但仅剩 ${(current_balance - current_hold):.4f}"
            )

        reservation_id = f"res_{uuid.uuid4().hex[:12]}"

        # 原子扣除冻结额度
        self.tenant_holds[tenant_id] = current_hold + max_cost
        self.active_reservations[reservation_id] = {
            "tenant_id": tenant_id,
            "model_name": model_name,
            "prompt_tokens": prompt_tokens,
            "reserved_cost": max_cost,
            "created_at": time.time()
        }

        return reservation_id

    def post_stream_settle(
        self,
        reservation_id: str,
        actual_output_tokens: int
    ) -> Dict[str, Any]:
        """
        第二阶段：流式结束后的精准对账与真实扣款
        """
        reservation = self.active_reservations.pop(reservation_id, None)
        if not reservation:
            raise KeyError(f"Reservation {reservation_id} not found or already settled!")

        tenant_id = reservation["tenant_id"]
        model_name = reservation["model_name"]
        prompt_tokens = reservation["prompt_tokens"]
        reserved_cost = reservation["reserved_cost"]

        pricing = self.pricing_table[model_name]

        # 计算真实物理开销
        actual_cost = (
            (prompt_tokens / 1000.0) * pricing["input_per_1k"] +
            (actual_output_tokens / 1000.0) * pricing["output_per_1k"]
        )

        # 1. 解除前置冻结额度
        self.tenant_holds[tenant_id] = max(0.0, self.tenant_holds[tenant_id] - reserved_cost)

        # 2. 从真金白银余额中扣除实际开销
        self.tenant_balances[tenant_id] -= actual_cost

        refund = reserved_cost - actual_cost

        # 3. 构造落库审计账单记录 (模拟写入 PostgreSQL ledger 表)
        ledger_record = {
            "tenant_id": tenant_id,
            "reservation_id": reservation_id,
            "model": model_name,
            "prompt_tokens": prompt_tokens,
            "completion_tokens": actual_output_tokens,
            "total_tokens": prompt_tokens + actual_output_tokens,
            "billed_amount_usd": round(actual_cost, 6),
            "refunded_amount_usd": round(refund, 6),
            "remaining_balance_usd": round(self.tenant_balances[tenant_id], 4),
            "settled_at": time.time()
        }

        return ledger_record
```

---

## §5 复式记账为何不可省：不可篡改流水与余额事务一致性

要通过企业财务审计、向客户提供无可争议的 Token 账单，数据库不能只做 `UPDATE tenant SET balance = balance - 0.05` 这类无痕操作，而应保留不可篡改的流水日志。

```sql
-- 不变量：账本表只允许 INSERT；余额变更必须与账本插入处于同一本地事务，金额一律用定点小数
-- 1. 租户账户主表
CREATE TABLE IF NOT EXISTS tenant_accounts (
    tenant_id BIGINT PRIMARY KEY,
    tenant_name VARCHAR(100) NOT NULL,
    current_balance NUMERIC(12, 6) NOT NULL DEFAULT 0.000000, -- 精确到微美元
    credit_limit NUMERIC(12, 6) NOT NULL DEFAULT 0.000000,   -- 允许透支的信用额度
    is_frozen BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 金融级 Token 扣费流水账本 (只允许 INSERT，严禁 UPDATE/DELETE)
CREATE TABLE IF NOT EXISTS token_billing_ledger (
    ledger_id BIGSERIAL PRIMARY KEY,
    tenant_id BIGINT NOT NULL REFERENCES tenant_accounts(tenant_id),
    reservation_id VARCHAR(64) NOT NULL UNIQUE,
    trace_id VARCHAR(64) NOT NULL,            -- 串联 APM 分布式追踪链路
    model_name VARCHAR(64) NOT NULL,
    prompt_tokens INT NOT NULL,
    completion_tokens INT NOT NULL,
    total_tokens INT NOT NULL,
    -- 金额采用 DECIMAL(12, 6) 严防浮点数精度舍入误差
    amount_billed NUMERIC(12, 6) NOT NULL,
    balance_after NUMERIC(12, 6) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 建立高频月度账单分析索引
CREATE INDEX idx_ledger_tenant_date ON token_billing_ledger (tenant_id, created_at DESC);
```

---

## §6 分布式边界如何收口：悬空预扣回收与单一时钟事实源

在多实例网关与高并发流式场景下，两阶段预扣还必须解决两个边界：预扣悬挂导致额度虚空耗尽，以及多节点时钟漂移导致限流窗口颠簸。

### 6.1 悬空预扣为何必须回收：Worker 崩溃后的孤儿冻结

- **故障现象**：请求量并不高，却频繁触发 `429` 或余额冻结告警，上游 GPU 集群却近乎空转。
- **根因**：网关完成第一阶段预扣后，上游模型节点网络断连，或网关 Worker 因 OOM 崩溃重启，导致该请求永远走不到第二阶段解冻。冻结额度长期滞留，直到自然过期。
- **防线**：为每笔 `reservation_id` 维护带时间戳的在途集合，并启动后台看门狗定期回收超时孤儿记录。

```python
# 不变量：超过 TTL 仍未结算的预扣视为孤儿，必须释放冻结额度；回收过程只减冻结、不重复扣款
def sweep_dangling_reservations(self, ttl_seconds: int = 120) -> int:
    """扫描并回收超过 TTL 仍未对账的悬空预扣（防止 Worker OOM 导致额度永久冻结）"""
    now = time.time()
    expired_ids = [
        rid for rid, meta in self.active_reservations.items()
        if (now - meta["created_at"]) > ttl_seconds
    ]
    for rid in expired_ids:
        meta = self.active_reservations.pop(rid)
        tid = meta["tenant_id"]
        # 释放冻结池中的僵尸额度（生产环境可按平均输出或实际已推送字节折算扣费）
        self.tenant_holds[tid] = max(0.0, self.tenant_holds[tid] - meta["reserved_cost"])
    return len(expired_ids)
```

### 6.2 时钟倾斜为何会颠簸窗口：改用 Redis 单一时钟源

- **故障现象**：多台网关节点的本机时钟存在数百毫秒至数秒的 NTP 漂移，各节点传入滑动窗口的 `now` 不一致，出现窗口提前清理或限流状态抖动。
- **防线一**：禁止使用网关本地时间戳，在 Lua 脚本内部直接调用 `redis.call('TIME')` 获取 Redis 服务端统一毫秒时间。
- **防线二**：触发 RPM 限流时，从 ZSET 队头读取最早过期记录的时间戳，结合窗口跨度返回遵循 RFC 7231 的整数秒级 `Retry-After`。

```lua
-- 不变量：now 只来自 Redis 服务端 TIME，所有节点共享同一时钟；Retry-After 由最早过期记录反推
local time_res = redis.call('TIME')
local now = tonumber(time_res[1]) * 1000 + math.floor(tonumber(time_res[2]) / 1000)
local clear_before = now - window

-- 当 RPM 触发限流时，按最早过期请求推算精确 Retry-After（秒）
local oldest = redis.call('ZRANGE', key .. ':requests', 0, 0, 'WITHSCORES')
local retry_after = 1
if oldest and #oldest > 1 then
    retry_after = math.max(1, math.ceil((tonumber(oldest[2]) + window - now) / 1000))
end
```

---

## §7 生产落地检查清单：五条不可退让的财务防线

| 维度 | 检查项 | 生产合格标准 | 常见反模式 |
| :--- | :--- | :--- | :--- |
| **计费单位** | 严禁以调用次数计费 | 生产系统必须严格按 `Token 数量 * 对应模型单价` 实时核算 | 按请求次数一口价包月，导致被少数批量处理的大客户把算力白嫖破产 |
| **浮点精度** | 数据库字段禁止 Float | 使用 `NUMERIC(12, 6)`，严禁在 Java/Go/Python 中使用原始浮点类型算钱 | 用 `float32` 算扣费，长期累加引发 `0.000001` 美元舍入误差导致的账目不平 |
| **预扣机制** | 强制两阶段预留协议 | 流式请求到达前先扣除冻结最大可能额度，流式结束再多退少补 | 先放行执行再扣款，用户利用高并发流式瞬间透支数百美元直接跑路 |
| **流控粒度** | 双轨 TPM + RPM 限流 | 使用 Redis Lua 脚本原子核查，避免两步独立验证带来的竞态击穿 | 只防 RPM 不防 TPM，用户发一个 128K 极端长文本瞬间占满 GPU 整个批次 |
| **账本审计** | 流水表只增不改 | 账本表只允许 `INSERT`，余额更新必须与流水插入在同一个数据库本地事务内 | 直接在用户表 `UPDATE balance`，无从追溯某天突发费用具体来自哪笔请求 |

> **表 1**：五条财务防线的合格标准与对应反模式；它们的共同目标是把“成本方差”挡在 GPU 之前，并让每笔扣费都可回溯。

---

## 总结与重点回溯

**核心设计法则：LLM 网关的计费不是一次扣款动作，而是一条“最坏成本冻结—原子双轨限流—真实用量对账—不可篡改落账”的状态链；链路中任一环缺失，都会把成本方差重新转嫁给平台。**

回到前言的问题：按次计费之所以失效，是因为它假设单次成本恒定，而 LLM 的 Token 与金额方差可达数个数量级。两阶段预扣解决“先放行后结算”的透支，原子双轨限流解决 RPM 与 TPM 的竞态，复式账本解决费用不可审计，分布式回收与单一时钟解决长尾边界。四者合起来，才构成可运营的 FinOps 防线。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 计费单位从调用次数切换到 Token × 单价 | 仅当单次成本方差大且输入输出非对称定价时必要；恒定成本场景可沿用按次计费 | §1 | 图 1 |
| 流式请求必须先冻结最坏成本再放行 | 需要可接受的预扣延迟；余额不足应在进入 GPU 前以 402 拦截 | §2 | 图 2 |
| RPM 与 TPM 必须同一原子脚本校验 | 两步独立检查在并发下存在竞态窗口，必须合并为一次 Lua 调用 | §3 | §3 Lua 脚本 |
| 预扣状态需可恢复，冻结需有 TTL 回收 | Worker 崩溃或上游断连会产生孤儿冻结；回收只释放冻结、不重复扣款 | §4、§6.1 | 图 2、§6.1 代码 |
| 账本只增不改，余额与流水同事务 | 无流水则费用不可追溯；金额必须用定点小数而非浮点 | §5 | 表 1 |
| 时间基准取 Redis TIME 而非网关本地时钟 | 多节点 NTP 漂移会抖动滑动窗口；Retry-After 需按最早过期记录反推 | §6.2 | §6.2 Lua 片段 |
| 五条财务防线需在发布前逐项核对 | 任一维度缺失都会重新引入透支、竞态或审计缺口 | §7 | 表 1 |

---

## 参考资料与规范出处

1. **OpenAI API Pricing & Tokenizer.** *OpenAI Platform Pricing and Token Usage.* [openai.com/api/pricing](https://openai.com/api/pricing/)
2. **Kong Inc.** *AI Rate Limiting Advanced Plugin Architecture.* [docs.konghq.com](https://docs.konghq.com)
3. **IETF RFC 6585 & RFC 7231.** *429 Too Many Requests & Retry-After Header Specification.*
4. **FinOps Foundation.** *FinOps Framework: Cost Allocation, Unit Economics, and Metering for AI/Cloud.* [finops.org](https://www.finops.org/)
5. **Redis Ltd.** *Rate Limiting with Redis: Sliding Window and Leaky Bucket Implementations.* [redis.io documentation](https://redis.io/docs/latest/develop/use/patterns/rate-limiting/)
6. **Kleppmann, M. (2017).** *Designing Data-Intensive Applications (Financial Ledgers and Immutability).* O'Reilly Media.
7. **Stripe Engineering.** *Scaling API Billing Infrastructure: Two-Phase Reservations and High-Frequency Metering.* [stripe.com/blog](https://stripe.com/blog)
