---
title: "LibreSpeed Go 服务端骨架与三个测量端点"
description: "把 LibreSpeed Go 的服务端骨架、garbage/empty/getIP 三个测量端点和结果写入路径放进一条因果链，解释一个单二进制测速点真正负责什么。"
publishedAt: "2026-08-26"
updatedAt: "2026-12-08"
tags: ["Go", "测速", "源码阅读", "架构"]
draft: false
featured: false
series: "LibreSpeed Go 源码行纪"
---

**TL;DR：** LibreSpeed Go 的核心不是一个“计算速度”的函数，而是一条很短的服务链：`main.go` 读取配置并装配 `web`、`results`、`database`，HTTP 层再把请求分给三个测量原语——`garbage` 发随机字节、`empty` 接收并丢弃请求体、`getIP` 解释请求来源。客户端负责计量，服务端负责提供可重复的字节路径和结果接口；本文的数字来自 `59cff12` 的 Darwin/arm64 loopback 取证，不代表公网容量或生产部署能力。

## 前言

这个项目在指定 commit 上只有 21 个 Go 文件、2,371 行。数字本身不是结论，重要的是它把职责压在四个边界内：启动装配、HTTP 测量、结果处理、可替换存储。

读这个仓库最容易犯的错，是寻找一个“测速算法”。真正的计量循环在内嵌的浏览器 Worker，Go 进程提供的是稳定的 HTTP 输入、输出和存储边界。下面沿一次请求把这四个边界拆开。

> **核心命题卡**
> - **核心问题**：一个单二进制的测速服务端，到底负责计算速度，还是只负责提供可重复的字节路径和结果接口？
> - **核心判断**：LibreSpeed Go 把计量留在浏览器 Worker，Go 进程只做四件事：读配置并装配、用 `garbage`/`empty` 提供字节路径、用 `getIP` 解释来源、把结果写入可替换存储；服务端保证的是 HTTP 行为边界，不是公网吞吐。
> - **适用边界**：结论适用于 commit `59cff12` 的 Darwin/arm64 loopback 取证；不覆盖公网容量、跨地域延迟、多实例一致性与生产持久化。
> - **跳读索引**：请求路径 → §1；`main.go` 装配 → §2；三个端点 → §3；结果读写边界 → §4；保证与不保证 → §5；判据总表 → 总结。

---

## §1 请求穿过四个职责边界，而不是一个测速算法

一次典型请求可以这样追：

```text
# 不变量：配置先于路由，路由先于存储；测量原语不依赖数据库
config.Load
  → web.ListenAndServe
  → chi 路由
  → garbage / empty / getIP
  → （需要保存结果时）results.Record
  → database.DB
```

![LibreSpeed Go 单二进制架构：main.go 连接 config、web、results 与 database 的职责路径](../../../public/images/librespeed-go-architecture-overview-pipeline.svg)

> **图 1**：单二进制的发布形态并不等于单层职责，配置、HTTP 测量、结果处理与存储依次落在同一条请求路径上。

图里的“单二进制”只说明发布形态：默认 assets 可以嵌入，服务仍然可以选择外部配置和数据库。它没有目录调度，也没有把多个测速节点组织成一个全球控制面；客户端连到哪个实例，测量就发生在哪个实例。

## §2 main.go 只装配依赖，不替客户端计量

入口代码很短：

```go
func main() {
	// 不变量：main 只完成装配与监听，不进入任何测量循环
	flag.Parse()                         // 解析命令行参数（配置文件路径）
	conf := config.Load(*optConfig)      // 读取配置、环境变量与默认值
	web.SetServerLocation(&conf)         // 准备距离计算所需的服务端坐标
	results.Initialize(&conf)            // 初始化结果展示所需资源
	database.SetDBInfo(&conf)            // 按 database_type 选择存储实现
	log.Fatal(web.ListenAndServe(&conf)) // 装配路由并开始监听
}
```

顺序表达的是依赖关系，而不是形式上的初始化清单：

| 步骤 | 作用 | 后续使用者 |
| --- | --- | --- |
| `config.Load` | 读取配置文件、环境变量和默认值 | 所有模块 |
| `SetServerLocation` | 准备距离计算所需的服务端坐标 | `getIP` |
| `results.Initialize` | 准备结果卡片绘制所需的资源 | 结果接口 |
| `SetDBInfo` | 根据 `database_type` 选择存储实现 | `Record` |
| `ListenAndServe` | 装配中间件和路由并开始监听 | HTTP 请求 |

> **表 1**：装配顺序本身就是依赖顺序，配置必须先于坐标、结果资源和存储选择。

入口代码短不是省略：测量循环在浏览器 Worker，Go 进程只负责让 HTTP 边界可用。

## §3 三个端点各回答一个测量问题

三个端点的共同点是：服务端不替客户端把结果算出来，而是尽量不要改变被测路径。

![三个测速端点：garbage 下行载荷、empty 上行接收与 getIP 身份查询](../../../public/images/librespeed-go-endpoints-garbage-empty-backend.svg)

> **图 2**：三条路径共享同一个 HTTP 入口，却分别只提供下行字节、上行接收与来源解释，没有任何一条替客户端完成计量。

| 端点 | 客户端测量什么 | 服务端实际做什么 | 关键边界 |
| --- | --- | --- | --- |
| `GET /garbage` | 收到多少下行字节 | 循环写出启动时生成的随机数据 | 默认 4 chunks；`ckSize > 1024` 时钳到 1024 |
| `GET/POST /empty` | 小请求的 RTT，或已经发出的上行字节 | 把 body 读到 `ioutil.Discard`，返回 200 | 不保存 body，也不替客户端计算上行速率 |
| `GET /getIP` | 得到可展示的来源、ISP 和距离 | 读取候选地址、分类特殊地址，必要时查询 GeoIP | 代理头是展示输入，不是访问控制凭据 |

> **表 2**：三个端点回答的是三个不同的测量问题，服务端只提供输入与接收汇，计量仍留在客户端。

`garbage` 的包级 `randomData` 用 `crypto/rand` 生成 1 MiB，进程启动时完成；请求路径只重复写这块数据。随机内容减少缓存和压缩改变测量的机会，预生成则把随机数生成成本移出请求路径。`ckSize=1` 的 loopback 取证返回 1,048,576 字节，默认返回 4,194,304 字节，超大请求被限制为 1 GiB；客户端断开时写循环在错误处停止。

`empty` 的代码更接近测量夹具：

```go
func empty(w http.ResponseWriter, r *http.Request) {
	// 不变量：请求体只读不存，测量路径不触碰磁盘或数据库
	if _, err := io.Copy(ioutil.Discard, r.Body); err != nil {
		w.WriteHeader(http.StatusBadRequest) // 读取失败返回 400
		return
	}
	_ = r.Body.Close()
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK) // 读取成功即为一次有效上行样本
}
```

小 GET 和大 POST 共用这个 Handler。前者让 Worker 反复测 RTT，后者让 Worker 观察上传进度；`Discard` 的存在正是为了不把磁盘或数据库写入时间混入测量。

## §4 结果路径与字节路径分开演进

测速完成后，Worker 才把 `dl`、`ul`、`ping`、`jitter`、`ispinfo` 和可选日志提交给 `/results/telemetry`。`results.Record` 生成 ID 并调用窄接口 `database.DataAccess`；之后 JSON、PNG 和 `/stats` 只是不同的读取面。

```text
# 不变量：字节端点不依赖结果存储，存储变慢只影响结果能否读回
POST /results/telemetry
  → Record
  → ULID
  → database.DB.Insert
  → id <result-id>
```

`database_type=none` 时，写入直接关闭；`memory` 适合本机取证，但不能当作持久化。把结果处理和字节端点分开，意味着数据库变慢不会改变 `garbage` 和 `empty` 的基本职责，但会影响“测完后能不能读回结果”。

## §5 这个小服务保证 HTTP 行为，不保证公网吞吐

它保证的是一组清晰的 HTTP 行为：下行有随机载荷和服务端上限，上行有只读不存的接收汇，身份查询有固定的候选和分类路径，结果有写入与读取接口。它不保证公网吞吐、跨地域延迟、多实例一致性或生产容量；这些问题不在当前 loopback 证据覆盖范围内。

读源码时可以先问一句：这一层是在装配、提供字节、解释身份，还是保存结果？如果一个新需求无法落进其中一个边界，就不应该只在 `main.go` 里继续堆初始化调用。

## 总结与重点回溯

回到前言的那句判断：Go 进程不计算速度，它维护的是一条可重复、可解释的 HTTP 边界。四个职责边界一旦分开，`garbage`、`empty`、`getIP` 和结果写入就能各自演进；反过来说，任何试图在服务端补一个“更快”的计量逻辑，都会把客户端计时与网络路径混在一起。

要验证这条边界，可以按表 1 的顺序读一遍 `main.go`，再看 `empty` 是否只碰 `Discard`，最后用 `database_type=none` 与 `memory` 各跑一次结果写入，确认字节端点行为不变。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 服务端不替客户端计量 | 计量发生在浏览器 Worker；替换客户端需重新核对合同 | §2、§3 | 表 1、表 2 |
| 下行路径靠预生成随机数据与上限约束 | 仅覆盖 loopback 取证，不证明公网带宽 | §3 | 表 2、1,048,576 与 4,194,304 字节取证 |
| 上行接收只读不存 | 返回 200 只代表读取成功，不代表速率上限 | §3 | `empty` 代码切片 |
| 结果存储与字节端点解耦 | `database_type=none` 时写入关闭；`memory` 不是持久化 | §4 | 图 1 |
| 单二进制不等于全球控制面 | 发布形态只说明 assets 可嵌入，不提供目录调度 | §1 | 图 1 |

## 参考资料

- [librespeed/speedtest-go](https://github.com/librespeed/speedtest-go)，commit `59cff12`
- 本机取证：`evidence/librespeed-go-series/2026-08-26-local/`
- 系列后续：[身份、隐私与存储](/writing/librespeed-go-03-client-ip)、[Worker 合同与计量算法](/writing/librespeed-go-04-contract)、[接口兼容与部署边界](/writing/librespeed-go-05-interface)
- 理论背景：[你的带宽是怎么被算出来的](/writing/speedtest-service-architecture)
