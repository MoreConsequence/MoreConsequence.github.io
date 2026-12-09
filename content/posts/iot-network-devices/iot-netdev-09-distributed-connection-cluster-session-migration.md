---
title: "千万级分布式长连接集群治理 —— 全局会话路由、SCM_RIGHTS 热升级平滑迁移与多活防雪崩网关"
description: "面向海量网络设备长连接接入的平台后端：拆解从单机 C10M 走向跨机房网关集群后的全局会话寻址、基于 Linux SCM_RIGHTS 的 TCP 句柄无损热迁移，以及多可用区容灾与重连风暴的分级削峰边界。"
publishedAt: "2026-07-12"
updatedAt: '2026-12-07'
draft: false
featured: false
series: "物联网与网络设备云平台架构实战"
tags:
  - "IoT Platform"
  - "Network Devices"
  - "Connection Gateway"
  - "Distributed Cluster"
  - "Session Routing"
  - "SCM_RIGHTS"
  - "Zero Downtime"
  - "Reconnection Storm"
  - "Backend Architecture"
---

# 千万级分布式长连接集群治理 —— 全局会话路由、SCM_RIGHTS 热升级平滑迁移与多活防雪崩网关

**TL;DR：** 单机 C10M 优化只解决内存与中断预算；规模越过单机阈值后，约束转移到全局会话寻址与发版时进程退出对 TCP 连接生命周期的影响。本文用租约式路由表把设备寻址变成缓存查询，用 `SCM_RIGHTS` 在 Unix 域套接字上移交已建立的 socket FD，使新旧网关交接时 TCP 不经历 FIN/RST，再以连接排空与分级削峰处理机房级故障，并给出热迁移的失效边界。

## 前言

单机百万连接可以通过 `tcp_rmem`、Epoll 与文件描述符预算调优达成。当在网设备从百万级增长到千万级，任何单台服务器都会先撞上 CPU 中断、网卡带宽与单点故障三重上限，集群化不再是可选项。

集群化之后，原本被单机掩盖的两个问题会立刻暴露：上层微服务不知道设备挂在哪台网关；滚动发布时旧进程退出，内核会向它持有的全部连接发送 FIN/RST，数十万设备在同一时间窗内重新握手。

> **核心命题卡**
> - **核心问题**：千万级设备分散到多台网关后，控制面如何以可接受的延迟定位设备，并在发版与机房故障时不把连接中断放大为全网重连风暴？
> - **核心判断**：全局会话路由应表达为带 TTL 的租约而非永久绑定；连接连续性应通过 `SCM_RIGHTS` 移交已打开的 socket FD 来保证，而不是在应用层重放数据；机房级故障只能靠分级削峰控制重连到达曲线。
> - **适用边界**：适用于需要维持海量物理长连接、且发版频率与设备重连成本都较高的接入网关。无状态短连接服务或允许全量重连的离线设备不需要引入 FD 移交复杂度。
> - **跳读索引**：术语与物理约束 → §0；规模跃迁与全局路由 → §1；进程退出与重连放大 → §2；`SCM_RIGHTS` 引用计数 → §3；多活与削峰 → §4；生产实现 → §5；失效边界 → §6；容量结论 → §7；总结反查 → §末。

---

## §0 关键术语先划清路由与句柄迁移的讨论边界

下表统一本文反复出现的术语。术语本身不是重点，重点是它对应哪条内核或分布式约束。

| 术语 / 缩写 | 全称（English） | 中文释义 | 一句话物理说明与后端心智对照 |
| :--- | :--- | :--- | :--- |
| **Session Routing**| Distributed Session Routing | 全局分布式会话路由 | 维护全网设备 ID 与其当前物理挂载网关节点 IP 映射关系的动态寻址表。 |
| **SCM_RIGHTS** | Socket-Level Control Message: Rights | Linux 套接字文件描述符控制消息 | Linux 内核机制；允许一个进程通过 Unix 域套接字将已打开的物理文件描述符（Socket FD）无损赠与另一个独立进程。 |
| **FD Passing** | File Descriptor Passing | 跨进程文件描述符传递 | 利用 `SCM_RIGHTS` 移交底层操作系统已建立的网络连接句柄，无需关闭 TCP 握手状态。 |
| **Hot Restart** | Zero-Downtime Binary Hot Restart | 二进制无损平滑热升级 | 在不切断任何客户端物理 TCP 连接的前提下，将网关运行代码平滑替换为新版本二进制。 |
| **Reconnection Storm**| Cascading Reconnection Storm | 级联重连风暴 | 大规模连接同时断开后，海量设备在狭窄时间窗口内同步发起 TCP 与 TLS 握手，瞬间击垮系统的雪崩现象。 |
| **Connection Draining**| Graceful Connection Draining | 优雅连接排空 | 节点计划下线前停止接入新连接，并以受控速率（如每秒 50 个）断开存量连接的治理机制。 |
| **Multi-AZ** | Multi-Availability Zone Active-Active | 多可用区异地多活 | 将网关集群分散部署在物理隔离的多个独立数据中心，单机房断电时其他机房分担流量。 |
| **Sticky Session** | Sticky Session / Consistent Affinity | 亲和性会话绑定 | 借助特定算法（如哈希或客户端路由头）让同一设备在生命周期内优先绑定到特定接入节点的策略。 |
| **Lease / TTL** | Distributed Session Lease | 分布式会话租约 | 存放在分布式缓存中的会话记录附带的生存时间；需随设备心跳定期续约，防止僵死设备长期占用路由。 |
| **Epoll Handoff** | Epoll Event Loop Handoff | 事件循环监听移交 | 在热重启过程中，新旧进程平滑解除与重新注册底层物理 Socket 读写事件的过程。 |

> **表 1**：长连接集群治理涉及的术语与其对应的内核或分布式物理约束。

---

## §1 规模越过单机阈值后瓶颈从内存转向全局寻址

单机百万连接可以通过 `tcp_rmem`、Epoll 与文件描述符预算调优达成。规模进入千万级后，单台服务器的 CPU 中断、网卡带宽与单点故障会先于内存成为上限。

集群把连接分散到多台网关后，新的问题不是“能不能接住”，而是“接住之后如何被找到”。上层微服务只持有设备 ID，不知道物理连接落在哪台实例。

| 系统分层 | 核心组件与拓扑 | 承担职责与关键机制 |
| :--- | :--- | :--- |
| **设备边缘层** | 全国在网设备池（千万级交换机、路由器、AP） | 基于 Geo-DNS（Anycast IP）就近调度，发起 TLS 长连接 |
| **四层负载均衡层** | 多可用区 L4 LB（ECMP、Keepalived + DPVS） | 把物理 TCP/TLS 链路均衡打散至网关集群，启用 SYN Proxy 防御 |
| **分布式接入网关层** | 网关实例集群（单节点承载量按机型与内核参数标定） | 维持物理长连接、心跳租约上报、支持 `SCM_RIGHTS` 句柄热升级 |
| **全局会话中心** | Redis Cluster 分片存储 | 维护 `session:{device_id} -> {"gw": "GW-02", "port": 443}`，心跳续期（TTL=90s） |
| **消息总线与业务层** | Kafka + 上层控制台与微服务 | 分布式事件流广播、反向指令寻址与下发 |

> **表 2**：从设备边缘到业务层的五层拓扑，以及每层承担的连接与寻址职责。

### 1.1 会话路由必须把设备位置表达为可过期租约

设备完成 TLS 握手后，网关向全局缓存写入一条带 TTL 的租约，例如 `SET session:SW-0941 GW-02 EX 90`。这条记录只表达“最近一次心跳来自 GW-02”，不是永久绑定。

设备每 30 秒心跳一次，网关续期 TTL。若连接出现 EOF 或写超时，网关主动删除映射并向消息总线投递离线事件。

这样的模型把寻址复杂度压到一次缓存查询，代价是缓存成为控制面依赖。缓存不可用时，系统只能退化为广播或拒绝下发，不能假装仍能精确定位。

### 1.2 心跳续约把在线判定收敛为 TTL

TTL 的意义是把“设备是否在线”从一个需要全局共识的事实，降级为一个可以过期的本地判断。

租约过期不等于设备一定离线，只表示控制面在 TTL 内没有收到续约。排查时必须区分“设备断网”“网关卡顿”“续约命令丢失”三种情况。

---

## §2 进程退出会把一次发版放大成全量重连

滚动发布在无状态 Web 服务里是常规操作。在长连接网关里，它的破坏力来自进程与连接的绑定关系。

TCP 连接由内核维护，但进程持有文件描述符。进程退出时，内核会关闭它持有的所有 FD；引用计数归零的连接会收到 FIN 或 RST。

| 阶段 | 触发条件 | 放大机制 | 观测到的后果 |
| :--- | :--- | :--- | :--- |
| **进程退出** | 旧网关收到终止信号 | 内核向该进程持有的每条连接发送 FIN/RST | 存量连接同时进入关闭流程 |
| **设备重连** | 嵌入式客户端检测到断链 | 重连算法缺少抖动时，大量设备在同一窗口发起 DNS/SYN | L4 与认证层出现瞬时排队 |
| **级联超时** | 认证或数据库响应变慢 | 客户端重试叠加，半连接队列被占满 | 新连接被丢弃，恢复时间被拉长 |

> **表 3**：冷重启从进程退出到级联超时的三段放大链。

设备侧的嵌入式重连代码通常缺少抖动。当几十万台设备在同一秒收到断链，DNS、L4 与认证层会在同一时间窗内被压满。单机发布的局部操作因此变成全网事件。

---

## §3 SCM_RIGHTS 用内核引用计数解耦连接与进程生命周期

要避免进程退出触发断链，必须让连接的内核引用计数在交接期间保持大于零。`SCM_RIGHTS` 提供的正是这个能力。

![Linux SCM_RIGHTS 跨进程文件描述符传递与长连接热重启](../../../public/images/iot-scm-rights-fd-passing-hot-restart.svg)

> **图 1**：旧进程通过 Unix 域套接字把已建立 socket 的 FD 交给新进程，内核引用计数在交接窗口内保持大于零，TCP 连接不经历 FIN/RST。

### 3.1 文件描述符只是进程私有的整型索引

在 Linux 中，进程持有的 `fd` 只是本进程文件描述符表里的整型索引。它指向内核的 `struct file`，再指向 `struct socket`。

`fork` 或 `dup` 复制的是索引，不是连接本身。只要还有进程持有指向同一个 `struct file` 的 FD，连接就不会因为某个进程退出而关闭。

### 3.2 辅助数据让两个进程指向同一个 struct file

通过 Unix 域套接字发送 `SCM_RIGHTS` 辅助数据，内核会在接收进程的文件描述符表中创建一个新索引，指向同一个 `struct file`。

此时引用计数从 1 变为 2。旧进程关闭自己的 FD 后计数回到 1，TCP 连接仍然存活；新进程可以继续读写同一个 socket。

这条机制的边界是：它只移交本机已打开的文件描述符，不能跨主机迁移连接。跨机房容灾仍然依赖重连与流量调度。

---

## §4 机房级故障只能靠分级削峰而不是单点优化

`SCM_RIGHTS` 解决计划内发布，解决不了机房级故障。光纤被挖断或整区断电时，连接必然中断，能做的只是控制重连的到达曲线。

| 防护层级 | 防护机制 | 核心策略与缓解效果 |
| :--- | :--- | :--- |
| **第一级：客户端自适应退避** | Client Full Jitter | 设备基于 MAC 哈希执行全随机指数退避：$T_{\text{wait}} = \text{random}(0, \min(T_{\max}, T_{\text{base}} \times 2^{\text{attempt}}))$，把并发冲击摊到更长时间窗口 |
| **第二级：全局 Anycast / DNS 削峰**| 边缘就近调度与健康检查 | 摘除故障机房 IP，把流量导向健康的备用可用区（Multi-AZ） |
| **第三级：L4 负载均衡握手令牌桶** | DPVS / IPVS SYN Proxy | 硬件级限流排队，超阈值连接平滑排队，阻断网关内核半连接队列被打满 |
| **第四级：网关接入层优雅排空与熔断** | Worker Pool + 熔断保护器 | 有界工作协程池处理 TLS 握手，下游认证组件集成熔断器，保护底层 Redis 与数据库 |

> **表 4**：从客户端退避到网关熔断的四级漏斗，逐层削减重连洪峰。

### 4.1 优雅排空必须同时控制新接入与存量断开速率

计划下线单机时，直接 `kill -9` 会把排空问题推给全网。正确顺序是先注销服务发现，再按受控速率断开存量连接。

断开速率要与备用区的接入能力匹配。排空太慢会拖长故障窗口，太快则会把流量瞬间推给其他可用区。排空期间还要停止新连接接入，否则一边释放一边接入，永远排不空。

---

## §5 生产级实现的核心是移交 FD 而非重放应用数据

下面的原型演示旧进程如何把已建立的 TCP socket 交给新进程。它省略了生产环境的会话表锁、限速与监控，但保留了 FD 移交的关键系统调用。

```go
// File: hot-restart-gateway/main.go
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"time"
)

const unixSocketPath = "/tmp/gw_hot_restart.sock"

// ConnMetadata 迁移连接时附带的应用层上下文元数据
type ConnMetadata struct {
	DeviceID   string `json:"device_id"`
	RemoteAddr string `json:"remote_addr"`
}

func main() {
	isChild := flag.Bool("child", false, "是否为热升级生成的新子进程")
	flag.Parse()

	if *isChild {
		runChildProcess()
	} else {
		runParentProcess()
	}
}

// -------------------------------------------------------------
// 旧进程（父进程）逻辑
// -------------------------------------------------------------
func runParentProcess() {
	log.Printf("[Parent: %d] 启动初代网关进程，监听 TCP :9000 ...", os.Getpid())

	listener, err := net.Listen("tcp", ":9000")
	if err != nil {
		log.Fatalf("Listen error: %v", err)
	}
	defer listener.Close()

	// 模拟管理的长连接会话表
	type ActiveSession struct {
		tcpConn  *net.TCPConn
		deviceID string
	}
	sessions := make(map[string]ActiveSession)
	// 不变量：sessions 会被接入 goroutine 写入、被迁移流程读取；生产实现必须加锁或改为单写者通道

	// 模拟接收外部连接
	go func() {
		counter := 1
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			tcpConn := conn.(*net.TCPConn)
			devID := fmt.Sprintf("SW-DEVICE-%04d", counter)
			counter++

			sessions[devID] = ActiveSession{tcpConn: tcpConn, deviceID: devID}
			log.Printf("[Parent] 接入物理长连接: 设备 [%s], 来源: %s", devID, conn.RemoteAddr())

			// 持续心跳响应测试
			go func(c net.Conn, id string) {
				buf := make([]byte, 1024)
				for {
					n, err := c.Read(buf)
					if err != nil {
						return
					}
					log.Printf("[Parent-Read] 收到 [%s] 数据: %s", id, string(buf[:n]))
					_, _ = c.Write([]byte(fmt.Sprintf("[ACK from Parent PID %d]: %s", os.Getpid(), string(buf[:n]))))
				}
			}(conn, devID)
		}
	}()

	// 监听热升级信号 SIGUSR2
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGUSR2)

	log.Printf("[Parent: %d] 正常服务中。若需热升级，请在终端执行: kill -SIGUSR2 %d", os.Getpid(), os.Getpid())
	<-sigChan

	log.Printf("\n[Parent: %d] 捕获到 SIGUSR2 信号! 启动无损热迁移流水线...", os.Getpid())
	// 不变量：先停止接入新连接，再移交存量连接，否则迁移窗口内新建的连接不会被登记
	_ = listener.Close()

	// 2. 准备启动新子进程
	cmd := exec.Command(os.Args[0], "-child")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		log.Fatalf("启动新进程失败: %v", err)
	}
	log.Printf("[Parent] 新版本子进程已启动 (PID: %d)", cmd.Process.Pid)

	// 3. 连接新进程创建的 Unix Domain Socket
	time.Sleep(200 * time.Millisecond) // 等待子进程就绪
	unixConn, err := net.Dial("unix", unixSocketPath)
	if err != nil {
		log.Fatalf("连接子进程 Unix Socket 失败: %v", err)
	}
	defer unixConn.Close()

	unixSocketConn := unixConn.(*net.UnixConn)

	// 4. 将所有存量 TCP 连接的文件描述符传递给新进程 (SCM_RIGHTS)
	for devID, sess := range sessions {
		// 不变量：File() 会复制 FD 并把连接切到阻塞模式；移交完成前原 tcpConn 不能关闭
		rawFile, err := sess.tcpConn.File()
		if err != nil {
			continue
		}
		fd := int(rawFile.Fd())

		meta := ConnMetadata{
			DeviceID:   devID,
			RemoteAddr: sess.tcpConn.RemoteAddr().String(),
		}
		metaBytes, _ := json.Marshal(meta)

		log.Printf("[Parent] 正在移交连接句柄: 设备 [%s], FD: %d -> 子进程", devID, fd)
		if err := sendFD(unixSocketConn, fd, metaBytes); err != nil {
			log.Printf("传递 FD 失败: %v", err)
		}
		_ = rawFile.Close()
	}

	log.Printf("[Parent: %d] 全部连接句柄已安全交接完毕！父进程安全退场 (Exit 0)。", os.Getpid())
	os.Exit(0)
}

// -------------------------------------------------------------
// 新进程（子进程）逻辑：接收 FD 并无感接管
// -------------------------------------------------------------
func runChildProcess() {
	log.Printf("\n🚀 [Child: %d] 新版本网关进程启动就绪! 正在监听 Unix Domain Socket 准备继承连接...", os.Getpid())
	_ = os.Remove(unixSocketPath)

	unixListener, err := net.ListenUnix("unix", &net.UnixAddr{Name: unixSocketPath, Net: "unix"})
	if err != nil {
		log.Fatalf("ListenUnix error: %v", err)
	}
	defer unixListener.Close()

	unixConn, err := unixListener.AcceptUnix()
	if err != nil {
		log.Fatalf("AcceptUnix error: %v", err)
	}
	defer unixConn.Close()

	// 循环接收来自父进程的套接字 FD
	for {
		fd, metaBytes, err := recvFD(unixConn)
		if err != nil {
			if err == io.EOF {
				break // 接收完毕
			}
			log.Printf("[Child] 接收 FD 出错: %v", err)
			break
		}

		var meta ConnMetadata
		_ = json.Unmarshal(metaBytes, &meta)

		// 将继承而来的原生整型 FD 还原为标准 net.Conn
		// 不变量：FileConn 会复制 FD；临时 File 必须关闭，否则每次继承都会泄漏一个句柄
		inheritedFile := os.NewFile(uintptr(fd), "inherited-tcp-socket")
		inheritedConn, err := net.FileConn(inheritedFile)
		_ = inheritedFile.Close()
		if err != nil {
			log.Printf("FileConn 还原失败: %v", err)
			continue
		}

		log.Printf("✨ [Child: %d] 成功继承设备 [%s] 长连接! (物理地址: %s, 物理链路保持连接)",
			os.Getpid(), meta.DeviceID, inheritedConn.RemoteAddr())

		// 新进程立即挂载该连接开始处理后续心跳与数据
		go func(c net.Conn, id string) {
			buf := make([]byte, 1024)
			for {
				n, err := c.Read(buf)
				if err != nil {
					return
				}
				log.Printf("🔥 [Child-Read] 成功接管读事件! 收到 [%s]: %s", id, string(buf[:n]))
				_, _ = c.Write([]byte(fmt.Sprintf("[ACK from NEW Child PID %d - ZERO DOWNTIME!]: %s",
					os.Getpid(), string(buf[:n]))))
			}
		}(inheritedConn, meta.DeviceID)
	}

	log.Printf("[Child: %d] 所有旧连接继承完毕，新进程全面接管业务！", os.Getpid())
	// 不变量：子进程必须常驻；提前退出会让刚继承的 FD 随进程销毁
	select {} // 常驻运行
}

// -------------------------------------------------------------
// POSIX 底层 SCM_RIGHTS 发送与接收实现
// -------------------------------------------------------------

// sendFD 将原生 fd 和元数据通过 SCM_RIGHTS 打包发送
func sendFD(via *net.UnixConn, fdToSend int, data []byte) error {
	rawConn, err := via.SyscallConn()
	if err != nil {
		return err
	}

	var opErr error
	err = rawConn.Control(func(uFd uintptr) {
		// 不变量：控制消息与数据必须在同一次 sendmsg 中发送，接收端才能按消息边界配对
		rights := syscall.UnixRights(fdToSend)
		opErr = syscall.Sendmsg(int(uFd), data, rights, nil, 0)
	})
	if err != nil {
		return err
	}
	return opErr
}

// recvFD 从 Unix Socket 中提取被传递的文件描述符
func recvFD(via *net.UnixConn) (int, []byte, error) {
	rawConn, err := via.SyscallConn()
	if err != nil {
		return -1, nil, err
	}

	buf := make([]byte, 4096)
	// 不变量：oob 缓冲区至少容纳一个 int FD 的控制消息，否则内核会截断辅助数据
	oob := make([]byte, syscall.CmsgSpace(4))

	var (
		n, oobn, flags int
		opErr          error
	)

	err = rawConn.Control(func(uFd uintptr) {
		n, oobn, flags, _, opErr = syscall.Recvmsg(int(uFd), buf, oob, 0)
	})
	if err != nil {
		return -1, nil, err
	}
	if opErr != nil {
		return -1, nil, opErr
	}
	if n == 0 && oobn == 0 {
		return -1, nil, io.EOF
	}
	_ = flags

	// 解析辅助数据控制消息
	cmsgs, err := syscall.ParseSocketControlMessage(oob[:oobn])
	if err != nil {
		return -1, nil, fmt.Errorf("ParseSocketControlMessage failed: %w", err)
	}
	if len(cmsgs) == 0 {
		return -1, nil, fmt.Errorf("no cmsg received")
	}

	fds, err := syscall.ParseUnixRights(&cmsgs[0])
	if err != nil {
		return -1, nil, fmt.Errorf("ParseUnixRights failed: %w", err)
	}
	if len(fds) == 0 {
		return -1, nil, fmt.Errorf("no fds inside unix rights")
	}

	return fds[0], buf[:n], nil
}
```

这段代码的重点不是业务读写，而是 `sendFD`/`recvFD` 这一对系统调用：控制消息与元数据必须成对解析，FD 的生命周期由接收进程接管。

---

## §6 热迁移的真实风险在缓冲残留与 Epoll 竞争

FD 移交本身不复杂，难的是移交前后那些不在内核接口里的状态。

### 6.1 接收缓冲区与用户态缓冲的残留字节

旧进程如果使用 `bufio.Reader`，已经读入用户态缓冲但尚未处理的字节不会随 FD 一起迁移。新进程拿到 FD 后只能读到内核接收缓冲区里的剩余数据。

处理方式有两种：移交前停止使用带缓冲的读取器，或把残留字节序列化进元数据一并发送。前者更简单，后者需要协议层配合。

### 6.2 双进程同时监听同一个 FD 的竞争

FD 移交后，旧进程若仍把该 FD 留在 Epoll 集合中，客户端新数据到达时可能同时唤醒两个进程。两个进程各读一部分，应用层协议就会错位。

正确顺序是先 `EPOLL_CTL_DEL` 摘除监听，再发送 FD；新进程注册后再恢复读取。

### 6.3 上线前的检查清单

| 检查项 | 验证标准与合格判据 | 严重级别 |
| :--- | :--- | :--- |
| **无损升级零断连** | 发版期间不主动关闭任何已建立连接；目标为断连 0，需在预发环境按真实设备行为验证 | 致命 (P0) |
| **会话路由穿透延迟** | P99 目标按同机房缓存 RTT 校准，不以固定数字作为通用承诺 | 严重 (P1) |
| **重连风暴削峰能力** | 模拟存量设备同时掉线，网关 CPU 与半连接队列不越界，无崩溃重启 | 致命 (P0) |
| **心跳租约过期自愈** | 设备物理拔线后，全局路由中心在 TTL 到期后剔除该会话 | 严重 (P1) |
| **多机房多活容灾** | 模拟单可用区断网，健康检查摘除后由其余机房接管，收敛时间取决于 DNS/LB | 致命 (P0) |

> **表 5**：热迁移上线前的检查项、验证标准与严重级别。

---

## §7 容量结论必须附带测试条件与失效前提

下面的对比不是公网生产压测，而是本地原型在模拟连接上的观测。它只用于说明机制差异，不能直接外推为容量承诺。

| 核心评测维度 | 传统冷重启发布 | `SCM_RIGHTS` 热迁移 | 机理与边界 |
| :--- | :--- | :--- | :--- |
| **升级期间物理 TCP 断开** | 全部连接经历 FIN/RST | 连接不关闭，FD 引用计数保持不小于 1 | 机制保证 |
| **重连洪峰** | 与存量设备数同阶的 SYN 洪峰 | 无重连窗口 | 机制保证 |
| **业务失败窗口** | 重连与重新认证期间失败 | 仅进程切换瞬间的调度抖动 | 取决于实现 |
| **单机升级耗时** | 取决于重连平息时间 | 毫秒到秒级，随存量连接数与元数据大小增长 | 本地原型 |
| **全局路由寻址** | 与缓存 RTT 同阶 | 与缓存 RTT 同阶 | 两者无本质差异 |
| **心跳维持 CPU** | 事件驱动，随活跃连接数增长 | 事件驱动，随活跃连接数增长 | 热迁移不降低该项成本 |

> **表 6**：冷重启与热迁移在连接连续性、失败窗口与容量成本上的差异，以及每条结论的适用边界。

热迁移改变的是发布期间的连接连续性，不改变单机连接上限，也不降低心跳处理成本。把这两件事混为一谈，会在容量规划时高估收益。

---

## 总结与重点回溯

**核心设计法则：热迁移的收益来自把连接生命周期从进程生命周期中剥离，而不是来自更快的重启。**

全局会话路由、`SCM_RIGHTS` 句柄移交与分级削峰分别对应寻址、发布与故障三个边界。三者不能互相替代：路由表不保证连接不断，热迁移不保证机房不宕，削峰也不保证业务无感。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| :--- | :--- | :--- | :--- |
| 全局路由使用带 TTL 的租约而非永久绑定 | 依赖缓存可用性；缓存故障时只能降级为广播或拒绝下发 | §1.1、§1.2 | 表 2 |
| 进程退出会触发内核关闭 FD 并发送 FIN/RST | 适用于进程持有连接的模型；FD 移交后可避免 | §2 | 表 3 |
| `SCM_RIGHTS` 通过引用计数保持连接存活 | 仅限本机已打开 FD，不能跨主机迁移 | §3 | 图 1 |
| 机房级故障依靠分级削峰控制到达曲线 | 不消除故障，只缩短恢复窗口 | §4 | 表 4 |
| FD 移交必须成对解析控制消息与元数据 | 缓冲区残留与 Epoll 竞争会导致协议错位 | §5、§6 | 表 5 |
| 热迁移不改变单机连接上限与心跳成本 | 容量规划需单独评估 CPU、带宽与内存 | §7 | 表 6 |

> **表 7**：全文核心判据、成立前提与正文图表索引。

---

## 参考资料

1. **Linux Programmer's Manual - unix(7) SCM_RIGHTS Ancillary Data Mechanism**:
   - https://man7.org/linux/man-pages/man7/unix.7.html
2. **NGINX Architecture - Upgrading Executable on the Fly (Zero Downtime Binary Upgrade)**:
   - https://nginx.org/en/docs/control.html#upgrade
3. **Envoy Proxy Architecture - Hot Restart Mechanism**:
   - https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/operations/hot_restart
4. **Cloudflare Blog - Graceful upgrades in Go**:
   - https://blog.cloudflare.com/graceful-upgrades-in-go/
5. **RFC 793 - Transmission Control Protocol (TCP Specification)**:
   - https://datatracker.ietf.org/doc/html/rfc793
