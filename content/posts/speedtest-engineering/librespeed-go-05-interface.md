---
title: "LibreSpeed Go 的接口兼容与部署边界"
description: "把 LibreSpeed Go 的路由兼容合同、最小客户端接口、结果与管理面，以及 Viper 配置和 TLS/HTTP2/socket activation 的实际边界合并成一篇可复现的接口文章。"
publishedAt: "2026-08-26"
updatedAt: "2026-12-08"
tags: ["Go", "测速", "源码阅读", "API", "部署"]
draft: false
featured: false
series: "LibreSpeed Go 源码行纪"
---

**TL;DR：** 这个服务的接口合同不只是“有哪些 URL”，还包括路径兼容、请求方法、响应口径和监听入口。现代路径、`/backend/` 前缀和 `.php` 路径直接复用同一个 Handler；客户端真正需要的测量面只有 `getIP`、`garbage`、`empty` 和 telemetry，结果读取与 `/stats` 属于另一层。

配置面则必须区分“Viper 能读取”与“当前代码真的消费”：`database_type` 和统计密码会改变行为，`download_chunks`、`distance_unit` 在这个 commit 中不会改变 `garbage` 的实际行为。

## 前言

把 LibreSpeed Go 当成“一组测速 URL”会漏掉真正的兼容成本：旧的 PHP 前端、现代前端和运维脚本可能同时打到原生路径、`/backend/` 前缀与 `.php` 兼容路径上。接口合同因此不只在路由表里，还在请求方法、响应口径、配置消费和监听方式里。

本文沿路由、客户端测量面、结果与管理面、配置调用点和平台监听五条链路，区分“代码提供了入口”与“本地已经验证”两件事；所有判断以 commit `59cff12` 和一次 Darwin/arm64 loopback 取证为边界。

> **核心命题卡**
> - **核心问题**：同一个逻辑测速端点为什么要同时暴露原生、`/backend/` 与 `.php` 三种路径，而这些兼容入口、结果面与配置面之间的真实消费边界在哪里？
> - **核心判断**：路径兼容只是把多条路由收敛到同一 Handler；客户端真正依赖的测量面只有四个端点，结果读取与 `/stats` 属于另一层；配置项必须追到调用点，Viper 能读不等于代码会消费。
> - **适用边界**：结论对应 commit `59cff12` 与 Darwin/arm64 loopback、`database_type=memory` 的本地取证；Linux socket activation、TLS、proxy protocol 与多实例部署只有代码入口，未做生产验证。
> - **跳读索引**：路由合同 → §1；最小客户端面 → §2；结果与管理面 → §3；配置消费点 → §4；监听边界 → §5；使用边界 → §6；判据反查 → 文末。

---

## §1 URL 形态本身就是兼容合同

同一个逻辑端点有三种公开形态：原生路径、`/backend/` 前缀和 PHP 兼容路径。它们不是三份实现，也不是重定向，而是多条路由指向同一个 Go Handler。

![LibreSpeed Go 路由合同：原生、backend 前缀和 PHP 兼容路径收敛到同一份 Handler](../../../public/images/librespeed-go-multi-mount-routing-table.svg)

> **图 1**：原生路径、`/backend/` 前缀与 `.php` 兼容路径在路由层收敛到同一 Handler，兼容成本集中在路由表而非实现分叉。

这使旧的 PHP 前端可以直接把后端换成 Go 版本，不必先改写所有 `empty.php`、`garbage.php` 等 URL。`?cors=true` 仍保留为请求级兼容参数；全局中间件还会处理 RealIP、HEAD、CORS、NoCache 和 panic 恢复。兼容的代价是路由表看起来比业务功能更大：很多 URL 是历史合同，而不是新功能。

## §2 对接客户端只需要四个测量端点

不要把所有路径都写成一张难以维护的“12 条 API”清单。按调用者真正需要的能力分组更清楚：

| 方法 | 路径 | 请求者得到什么 | 服务端边界 |
| --- | --- | --- | --- |
| `GET` | `/getIP` | 来源、可选 ISP 和距离描述 | 特殊地址先分类，公网地址才可能外呼 |
| `GET` | `/garbage` | 随机二进制下行载荷 | 默认 4 MiB；`ckSize` 上限 1024 MiB |
| `GET/POST` | `/empty` | RTT 基线或上行接收汇 | body 读到 `Discard`，不保存 |
| `POST` | `/results/telemetry` | 一个结果 ID | `none` 后端直接关闭写入 |

> **表 1**：客户端最小测量面只有四个端点；结果读取与 `/stats` 消费的是已写入记录，不参与原始计量。

结果读取是第二组接口：`/results/json?id=...` 返回展示用 JSON，`/results?id=...` 返回 PNG，`/stats` 提供受密码保护的管理视图。它们消费已经写入的记录，不参与下行、上行和 RTT 的原始计量。

一个最小会话只需要几步：

```sh
BASE=http://127.0.0.1:8915
# 不变量：native、/backend/ 与 .php 形态共用同一 Handler，脚本无需按路径分叉
# 身份查询：返回来源、ISP 与距离描述
curl -s "$BASE/getIP"
# 下行采样：只请求 1 个 chunk，仅检查状态码与字节数
curl -s "$BASE/garbage?ckSize=1" -o /dev/null -w '%{http_code} %{size_download}B\n'
# 不变量：单次下行样本只校验状态码与字节数，不把结果当成容量结论
# 上行采样：把本地文件 POST 到只读接收汇
curl -s --data-binary @u.bin "$BASE/backend/empty" -o /dev/null -w '%{http_code}\n'
# 不变量：结果 ID 由服务端生成，客户端只提交测量字段
# 提交结果：拿到服务端生成的 ID
ID=$(curl -s -X POST "$BASE/results/telemetry" \
  --data-urlencode 'dl=938.4' --data-urlencode 'ul=103.9' \
  --data-urlencode 'ping=2.8412' --data-urlencode 'jitter=1.05' \
  --data-urlencode 'ispinfo={"processedString":"1.2.3.4 - TestNet, XX"}' | sed 's/^id //')
# 按 ID 读回展示用 JSON
curl -s "$BASE/results/json?id=$ID"
```

## §3 结果与管理面有自己的语义

`/results/json` 是展示 API，不是原始数据导出：数字会按小于 10、10–99、100 及以上分成不同显示精度，调用者如果要做统计不能把返回字符串当成原始测量值。

`/stats` 则是管理面：

| 场景 | 实际行为 |
| --- | --- |
| `statistics_password="PASSWORD"` | 哨兵值，统计功能未配置 |
| 未登录 | 返回登录页 |
| 错误密码 | `403` |
| 正确密码 | 保存 HttpOnly、Strict Cookie 后重定向 |
| 已登录 | 读取最近 100 条或指定 ID |

> **表 2**：`/stats` 的密码是配置门而非账号体系，未登录、错误密码与正确密码对应不同状态转换。

![管理面安全鉴权：/stats 配置门、Cookie 会话与 403/307 状态转换](../../../public/images/librespeed-go-admin-session-security.svg)

> **图 2**：`/stats` 的鉴权链路由配置哨兵、登录页、403 与会话 Cookie 组成，会话密钥随进程重启失效。

会话密钥在进程初始化时随机生成，重启会使旧 Cookie 失效；多实例部署若没有共享会话密钥，就不能假设一台机器签发的 Cookie 在另一台机器上可用。这个实现细节比“有密码登录”更接近真实部署边界。

## §4 配置文件要追到调用点

Viper 的来源优先级不能代替“这个键有没有消费者”的检查：

| 配置 | 当前行为 |
| --- | --- |
| `database_type` | 默认值是 `postgresql`，会影响启动时选择的后端 |
| `statistics_password` | 默认哨兵值 `PASSWORD`，影响 `/stats` 是否真正启用 |
| `download_chunks` | 当前 `garbage` 使用硬编码的 4，修改该键不改变实际 chunk 数 |
| `distance_unit` | 距离单位由请求参数分支决定，该默认键没有接入当前路径 |

> **表 3**：Viper 能读取的键不等于业务会消费；`download_chunks` 与 `distance_unit` 在当前路径没有改变实际行为。

![LibreSpeed Go 配置兼容分支：资产目录回退与 HTTP/2/TLS 监听边界](../../../public/images/librespeed-go-config-deploy-graceful-downgrade.svg)

> **图 3**：配置的两种失败形态——外部 assets 缺失时回退嵌入资源，HTTP/2 缺少 TLS 时记录约束并忽略该组合。

图中两个判断分别说明了配置的两种失败形态：外部 assets 不存在时回到嵌入资源；请求 HTTP/2 但没有 TLS 时，代码记录约束并忽略不成立的组合。配置系统能接受一个值，不代表业务路径会消费它；审计配置时必须回到读取点和使用点。

## §5 监听方式是平台边界，不是默认生产证明

非 Linux 路径使用普通 `net.Listen`，TLS 和 HTTP/2 的组合大致是：

| TLS | HTTP/2 | 实际行为 |
| --- | --- | --- |
| 关 | 关 | 明文 HTTP/1.1 |
| 开 | 关 | TLS，但显式不启用 h2 |
| 开 | 开 | TLS + HTTP/2 |
| 关 | 开 | 记录 TLS 必需，忽略 h2 请求 |

> **表 4**：TLS 与 HTTP/2 的四种组合对应明确的监听行为，关闭 TLS 时 HTTP/2 请求会被记录并忽略。

Linux 构建还可以通过 systemd socket activation 接收继承的文件描述符；此时 bind/port 配置必须与 socket 的所有权保持一致。`proxyprotocol_port` 则是独立监听入口，用于由前置代理注入真实来源地址，不是对所有普通连接自动增加可信度。

仓库里存在 Dockerfile、systemd 和发行版打包入口，但当前 dated evidence 只覆盖 Darwin/arm64、loopback、`database_type=memory` 的本地进程。没有 Linux socket、TLS、proxy protocol 或外部拓扑证据，就只能说“代码提供了这些入口”，不能说“生产部署已经验证”。

## §6 接口文章的使用边界

如果目标是接入自己的前端，先实现四个测量端点，再按需实现结果读取；如果目标是开放公网，至少要重新检查统计密码、CORS、NoCache、`garbage` 上限、代理头信任和结果后端。路由兼容解决的是客户端迁移成本，不能自动解决认证、容量、备份和多实例一致性。

## 总结与重点回溯

接口兼容解决的是客户端迁移成本，不是生产就绪证明。判断这个服务能否直接对外，至少要分别核对路由合同、四个测量端点、结果面鉴权、配置消费点和监听方式；任何一项只有代码入口而没有本地或线上证据，都只能算“可用路径”，不能算“已验证部署”。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 三种 URL 形态共用同一 Handler | 仅覆盖路由层兼容，不解决认证与容量 | §1 | 图 1 |
| 客户端最小测量面是四个端点 | 结果读取与 `/stats` 属于另一层 | §2 | 表 1 |
| `/stats` 密码是配置门 | 多实例需共享会话密钥，否则 Cookie 不通用 | §3 | 表 2 / 图 2 |
| 配置键必须追到调用点 | `download_chunks`、`distance_unit` 当前未接入 | §4 | 表 3 / 图 3 |
| 监听方式只是平台入口 | Linux socket/TLS/proxy protocol 未经生产验证 | §5 | 表 4 |
| 路由兼容不等于生产就绪 | 公网开放需重查密码、CORS、上限与代理信任 | §6 | 本地取证 |

## 参考资料

- [librespeed/speedtest-go](https://github.com/librespeed/speedtest-go)，commit `59cff12`
- `web/web.go`、`web/listener.go`、`web/listener_linux.go`、`config/config.go`、`stats.go`
- 本机会话取证：`evidence/librespeed-go-series/2026-08-26-local/evidence_session.log`
- 系列相关：[一个测速点的最小闭环](/writing/librespeed-go-01-overview)、[身份、隐私与存储](/writing/librespeed-go-03-client-ip)、[Worker 合同与计量算法](/writing/librespeed-go-04-contract)
