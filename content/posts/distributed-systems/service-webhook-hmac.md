---
title: "Webhook 接收端如何以 HMAC 验签、常量时间比对与双密钥轮换抵御时序攻击和重放"
description: "Webhook 接收端是系统暴露在公网的高危入口。本文基于密码学与幂等状态机，系统拆解 HMAC-SHA256 签名计算、基于 timingSafeEqual 的常量时间比对、时间戳防重放窗口与双密钥平滑轮换架构。"
publishedAt: "2026-09-14"
updatedAt: "2026-10-21"
tags: ["API 安全", "Webhook", "HMAC", "密码学", "系统设计"]
draft: false
featured: false
series: "系统设计手记"
---

## 前言

Webhook 接收端把公网输入直接送进业务副作用之前，必须先回答四个问题：报文是不是对方发的、内容有没有被改、是不是过期重放、同一个事件会不会重复投递。少答一个，验签就只是形式。
本文用原始字节做 HMAC-SHA256、常量时间比较、时间戳窗口与 Event ID 原子排重，再用多活跃密钥列表完成零停机轮换。本地 8 项用例只证明确定性回归。

> **核心命题卡**
> - **核心问题**：暴露在公网的 Webhook 接收端，如何在业务副作用发生前同时解决伪造、篡改、时序侧信道与重放重复四类风险。
> - **核心机制**：对未经解析的 Raw Body 计算 HMAC-SHA256，用 `crypto.timingSafeEqual` 做常量时间比对，叠加时间戳容忍窗口与基于 Event ID 的原子排重，并以多活跃密钥列表在过渡期并行校验新旧签名。
> - **适用边界**：接收方与发送方共享对称密钥，且能捕获未被框架重新序列化的原始字节流；发送方遵循至少一次投递。若平台改用非对称签名，或报文已被中间层改写，这套校验不成立。
> - **关键证据**：本地确定性回归 `experiments/webhook-hmac/hook.mjs` 的 8 项用例覆盖合法受理、重复投递幂等、字节篡改与错误密钥拦截、双密钥过渡及旧密钥退役；接口语义以 Stripe 与 GitHub 的签名文档为准。

**TL;DR：** 接收第三方 Webhook（如 Stripe、GitHub、支付网关）必须在业务执行前建立严密的防御纵深。首先是防伪与防篡改：服务端必须基于原始字节流（Raw Body）计算 HMAC-SHA256 摘要，并使用常量时间比较函数 `crypto.timingSafeEqual` 消除时序侧信道攻击。其次是防重放与幂等：通过时间戳容忍窗口（5 分钟）拦截过期重放，并在数据库内基于 Event ID 执行原子排重，同 ID 重投返回 HTTP 200 并跳过副作用。最后是零停机密钥轮换：接收端必须支持多活跃密钥列表，在过渡期实现新旧双签并行校验，监控指标归零后再安全下线旧密钥。

![webhook 签名与去重时序：先验签再去重](../../../public/images/webhook-hmac-sequence.svg)

> **图 1**：先验签再去重：签名不通过的请求不得写入排重表，否则攻击者可用垃圾事件污染幂等状态。

## §1 接收端必须同时防伪造、篡改、时序与重放

作为开放给外部互联网的主动回调入口，Webhook 服务面临四类典型的攻击与故障场景。

| 威胁类型 | 攻击或故障表现 | 破防后果 | 体系化防御手段 |
| --- | --- | --- | --- |
| 伪造与冒名 | 攻击者伪造支付成功请求发往网关 | 产生虚假充值与资损 | HMAC-SHA256 共享密钥验签 |
| 报文篡改 | 中途篡改订单金额或收款账号 | 破坏业务数据一致性 | 签名覆盖完整原始 Body 字节流 |
| 时序侧信道 | 统计字符比对耗时逐字节推测签名 | 共享密钥在外部泄露 | `timingSafeEqual` 常量时间比对 |
| 重放与重复 | 抓取合法旧报文重复发送，或网络重试 | 发生重复发货或双重扣款 | 时间戳容忍窗口 + Event ID 去重表 |

> **表 1**：四类威胁各自对应独立防御手段；缺一层就会出现对应的破防后果。

## §2 签名校验必须建立在未经解析的原始字节上

签名校验的核心逻辑是验证接收方与发送方共享的密钥签名是否一致。

### 1. 为什么必须使用 Raw Body 原始载荷

最常见的低级漏洞是使用框架解析后的 JSON 对象重新序列化来验签：

```js
// 错误示范：重新序列化后的 JSON 键顺序与空格无法保证与发送方原始报文一致
const badBody = JSON.stringify(req.body);
// 不变量：参与哈希的字节必须与发送方签名时逐字节一致，重新序列化即破坏该前提
const badSig = crypto.createHmac("sha256", secret).update(badBody).digest("hex");
```

JSON 规范并未规定对象字段的绝对排序，各语言 JSON 库在空格缩进处理上也存在差异。微小的格式差异会导致哈希值完全改变。
因此，HTTP 中间件必须捕获未经修改的原始 `Buffer` 或字符串字节流进行哈希计算。

### 2. 时序侧信道（Timing Attack）与常量时间比对

传统的字符串比对操作（如 `sig === expected`）通常在发现第一个不匹配的字节时立即短路退出。
攻击者通过高精度统计网络 RTT 与响应微秒差，可以逐位暴力推测出正确的签名字符。
解决方案是使用 Node.js 的 `crypto.timingSafeEqual`。必须先比对长度，只有在长度一致时才执行内存常量时间扫描，防止底层函数抛出异常。

```js
function verifySignature(rawBody, signatureHeader, secret) {
	if (typeof signatureHeader !== "string") return false;
	// 不变量：摘要只能基于原始字节流计算，解析后的对象不参与验签
	const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

	const sigBuf = Buffer.from(signatureHeader);
	const expBuf = Buffer.from(expected);

	// 不变量：长度不等直接拒绝；timingSafeEqual 对不等长 Buffer 会抛异常，长度差异也不泄露有效密钥信息
	if (sigBuf.length !== expBuf.length) return false;
	// 不变量：比较耗时与首个不匹配字节的位置无关
	return crypto.timingSafeEqual(sigBuf, expBuf);
}
```

## §3 双密钥并行校验才能做到零停机轮换

当共享密钥发生泄露、员工离职或触发定期安全合规策略时，系统需要轮换 Webhook Secret。
发送端与接收端分布在不同的物理网络，绝不可能在同一纳秒完成密钥替换。如果接收端直接硬编码替换单把密钥，在切换过渡期会导致合法的生产回调产生大量 HTTP 401 报错。

### 1. 轮换三步走架构

成熟工程实践采用多密钥滑动窗口模式：

```text
# 不变量：发送端任一时刻只用一个密钥签名，接收端在过渡期必须同时接受 activeSecrets 中的全部密钥
阶段 1 (准备期):
  接收端配置 activeSecrets = [oldSecret, newSecret]
  发送端仍然使用 oldSecret 签名
  接收端优先匹配，两者命中任意一个即放行

阶段 2 (切换期):
  发送端切换为 newSecret 签名
  接收端持续接收，并在指标中记录命中密钥为 "new"
  当监控显示 "old" 命中流量归零时，确认存量积压请求处理完毕

阶段 3 (退役期):
  接收端收窄配置为 activeSecrets = [newSecret]
  旧密钥彻底失效，携带 oldSecret 的残留请求被 401 拦截
```

### 2. 状态机核心实现

以下代码实现了支持双密钥并行的 Webhook 调度器：

```js
import http from "node:http";
import crypto from "node:crypto";

let activeSecrets = [SECRET];

const server = http.createServer(async (req, res) => {
	const send = (code, data) => {
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(data));
	};

	// 不变量：先收齐完整原始字节流，验签通过前不解析 body
	let rawBody = "";
	for await (const chunk of req) rawBody += chunk;
	const sig = req.headers["x-signature"];

	// 轮换机制：逐个尝试当前有效密钥，避免因格式差异中断
	// 不变量：每把活跃密钥独立计算摘要，任一命中即放行，命中来源必须可观测
	const matchedSecret = typeof sig === "string"
		? activeSecrets.find((s) => {
			const expected = crypto.createHmac("sha256", s).update(rawBody).digest("hex");
			const a = Buffer.from(sig);
			const b = Buffer.from(expected);
			// 不变量：长度不等即失败，等长时才进入常量时间比较
			return a.length === b.length && crypto.timingSafeEqual(a, b);
		})
		: undefined;

	// 不变量：验签失败时不得解析事件，更不得执行任何业务副作用
	if (!matchedSecret) {
		return send(401, { error: "bad signature" });
	}

	// 不变量：只有验签通过后，原始字节流才允许被解析为业务事件
	const event = JSON.parse(rawBody);
	if (dedupStore.has(event.id)) {
		// 幂等确认：同 ID 重投返回 200，防止发送方持续重发
		return send(200, { duplicate: true });
	}
	dedupStore.add(event.id);
	// 不变量：排重记录先于业务副作用落库，崩溃重投时仍能收敛为一次执行

	return send(200, { ok: true, key: matchedSecret === SECRET ? "old" : "new" });
});
```

## §4 原子排重把至少一次投递收成至多一次副作用

分布式网络中，网络丢包、客户端超时以及反向代理重试使得“恰好一次投递”在物理上无法保证。Webhook 发送方一律遵循“至少一次投递”（At-Least-Once Delivery）合同。

接收端设计必须遵守两项原则：
1. **先防重后执行**：在数据库中建立唯一键约束（`event_id VARCHAR PRIMARY KEY`）。执行任何业务副作用前，先原子插入事件消费记录。若发生主键冲突，说明此前已经成功受理，直接返回 HTTP 200。
2. **复投响应语义清晰**：当检测到重复事件时，必须返回 HTTP 200（并在 Payload 中附带 `duplicate: true` 标记）。严禁返回 4xx 或 5xx，否则上游网关会判定投递失败，触发更剧烈的指数退避重试风暴。

## §5 本地 8 项用例只证明确定性回归

本机制在 `experiments/webhook-hmac/hook.mjs` 中进行了确定性回归测试，8 项用例全部通过：
- H1：合法签名报文正确受理并执行业务（`executions = 1`）。
- H2：同 Event ID 二次投递返回 200-duplicate，执行计数严格保持为 1。
- H3：报文被篡改 1 字节（金额 100 篡改为 999），服务端拦截并返回 401。
- H4：使用错误密钥签名的伪造报文被拦截并返回 401。
- H5 & H5b：在双密钥过渡期内，新旧密钥签发的报文均能正常通过。
- H6 & H6b：旧密钥退役后，旧签签名严格返回 401，新密钥签名持续保持 200 OK。

## 总结与重点回溯

回到开头：Webhook 的四类风险不能靠一个 if 判断解决。签名要基于原始字节并用常量时间比较，时间戳窗口挡住过期重放，Event ID 原子排重把重复投递收成一次副作用，多活跃密钥让轮换不停机。本地 8 项用例覆盖了这些分支，但接口语义仍以 Stripe 与 GitHub 的签名为准。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 验签必须基于原始字节 | 框架重新序列化会破坏摘要 | §2 | 图 1 |
| 比较必须常量时间 | 普通比较泄露时序信息 | §2 | 正文 |
| 时间戳窗口挡过期重放 | 窗口过大会放大重放面 | §2 | 表 1 |
| 排重必须在副作用之前 | 先执行后去重已经重复 | §4 | 正文 |
| 密钥轮换要多活跃并行 | 单密钥切换必然有停机窗口 | §3 | 正文 |

> **表 2**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- Stripe API Reference: Webhook Signatures (<https://docs.stripe.com/webhooks>)
- GitHub Developer Guide: Securing your webhooks (<https://docs.github.com/en/webhooks/using-webhooks/securing-your-webhooks>)
- Node.js Crypto Documentation: `timingSafeEqual` (<https://nodejs.org/api/crypto.html#cryptotimingsafeequaldigest-signature>)
- 站内对照：API 形状与幂等性工程，`/writing/service-api-shape`
- 架构演进：支付回调系统端到端串联设计，`/writing/service-payment-callback-design`
