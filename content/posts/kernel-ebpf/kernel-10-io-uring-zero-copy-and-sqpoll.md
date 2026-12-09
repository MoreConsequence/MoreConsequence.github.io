---
title: "io_uring 零拷贝与异步网络 从 IORING_OP_SEND_ZC 到 SQPOLL"
description: "深度剖析现代 Linux 异步 I/O 底座 io_uring 的第一性原理：为什么 Epoll 的同步就绪模型在高频 I/O 下遭遇系统调用瓶颈？深入提交队列（SQ）与完成队列（CQ）双无锁环形缓冲区、内核异步轮询（IORING_SETUP_SQPOLL）消除系统调用上下文切换，以及零拷贝网络发送（IORING_OP_SEND_ZC）与固定缓冲区（Fixed Buffers）的工程落地与失效边界。"
publishedAt: "2026-09-20"
updatedAt: '2026-12-07'
tags: ["Linux内核", "io_uring", "零拷贝", "SQPOLL", "性能工程", "异步IO"]
draft: false
featured: false
series: "Linux 内核网络与 eBPF 性能工程"
category: "Linux 内核与系统底层工程"
---

# io_uring 零拷贝与异步网络 从 IORING_OP_SEND_ZC 到 SQPOLL

**TL;DR：** 2002 年引入的 `epoll` 统治高性能 Linux 网络编程二十年，但它的本质是同步就绪通知：`epoll_wait` 只告诉你套接字可读可写，真正的 `read()` / `write()` 仍要逐次陷入内核。

Linux 5.1 由 Jens Axboe 合并的 io_uring 转向真异步完成通知：用户态与内核态共享 SPSC 无锁环形队列，配合 `IORING_SETUP_SQPOLL` 可把系统调用从热路径移除；`IORING_OP_SEND_ZC` 与固定缓冲区进一步绕过中间拷贝，但把内存生命周期责任交还给应用。

## 前言

高性能网络服务的瓶颈往往不在协议解析，而在用户态与内核态之间的往返成本。`epoll` 把“等待就绪”做得很好，却没有消除“执行 I/O”本身的系统调用。

io_uring 的切入点不是把 `epoll` 换一种写法，而是重画提交与完成之间的所有权边界。本文先算清系统调用税，再拆解双环形队列、SQPOLL、零拷贝发送与固定缓冲区，最后给出可运行的回显服务与选型矩阵。

> **核心命题卡**
> - **核心问题**：当 I/O 频率高到系统调用本身成为主成本时，应用与内核应以什么共享结构协作，才能同时保住通用性与低开销？
> - **核心判断**：io_uring 的核心不是“异步”这个标签，而是用 SQ/CQ 所有权单向解耦把跨态通信降为内存发布；零拷贝与 SQPOLL 都是在此结构上继续削掉剩余成本。
> - **适用边界**：SQPOLL 需要专用 CPU 与内核线程，空闲自旋有能耗代价；`SEND_ZC` 要求应用遵守两阶段完成信令；硬实时与极小规模 I/O 未必需要这套复杂度。
> - **跳读索引**：系统调用税 → §1；双队列拓扑 → §2；SQPOLL → §3；零拷贝 → §4；可运行服务 → §5；选型矩阵 → §6；判据回溯 → 文末。

---

## §1 就绪通知与完成通知的开销差决定了 Epoll 的边界

回答“为什么还要 io_uring”，关键是区分就绪模型与完成模型的物理开销。前者把等待与执行拆成两轮系统调用，后者把执行结果直接放进共享内存。

```mermaid
flowchart LR
    subgraph EpollModel["传统 Epoll 模式 (就绪通知)"]
        E1["epoll_wait() 阻塞等待"] --> E2["返回活跃 fd 清单"]
        E2 --> E3["逐个调用 read()/write() 系统调用"]
        E3 --> E4["用户态 <-> 内核态 频繁切换 (Context Switch)"]
    end

    subgraph io_uringModel["io_uring 模式 (真异步完成)"]
        U1["用户态向 SQ (提交队列) 写入 I/O 请求"]
        U2["内核异步处理 (可由 SQPOLL 线程代劳)"]
        U3["内核直接将结果压入 CQ (完成队列)"]
        U4["用户态无锁直接读取 CQ (0 次系统调用)"]
        U1 --> U2 --> U3 --> U4
    end
```

> **图 1**：就绪模型把执行留给应用并逐次陷入内核，完成模型把结果直接放回共享内存，控制权转移的时点是两者的根本分界。

差别不在 API 名字，而在控制权转移的时点：就绪通知把执行留给应用，完成通知把执行结果带回应用。系统调用税因此不是实现细节，而是模型选择的第一约束。

### 1.1 每次系统调用都是一次跨特权级往返

在 Epoll 架构中，一次完整网络 I/O 至少包含两次跨特权级跳转：
1. 调用 `epoll_wait()` 获取就绪事件，用户态进入内核态再返回；
2. 对就绪 Socket 调用 `read()` 或 `write()`，每次都是一次完整系统调用。

2018 年 Meltdown / Spectre 缓解措施引入 KPTI 与分支预测隔离后，系统调用的固定成本上升。高频 I/O 下，寄存器保存、TLB 刷新与特权级切换会持续挤占业务算力。

### 1.2 Epoll 无法把普通磁盘文件纳入同一套异步模型

更关键的边界是文件类型：对普通文件调用 `epoll_ctl` 会返回 `EPERM`。Linux 原生 AIO 又要求 `O_DIRECT` 与严格对齐，且不覆盖网络 Socket。

过去的 Web 服务器只能维持大线程池模拟异步磁盘读写，付出线程切换与内存开销。io_uring 的目标，是用一套提交/完成协议同时覆盖磁盘与网络。

---

## §2 所有权单向解耦让 SQ 与 CQ 都退化为无锁 SPSC

io_uring 的核心数据结构是两个建立在共享内存上的环形队列：
* **SQ（Submission Queue，提交队列）**：应用投递 I/O 请求条目（SQE，Submission Queue Entry）；
* **CQ（Completion Queue，完成队列）**：内核投递已完成事件结果（CQE，Completion Queue Entry）。

```mermaid
flowchart LR
    subgraph SharedMemory["用户态与内核态共享内存映射 (mmap)"]
        subgraph SQ["SQ (Submission Queue)"]
            SQ_Head["sq->head (由内核更新)"]
            SQ_Tail["sq->tail (由应用程序更新)"]
            SQ_Array["SQE 数组 [SQE 0, SQE 1, SQE 2, ...]"]
        end

        subgraph CQ["CQ (Completion Queue)"]
            CQ_Head["cq->head (由应用程序更新)"]
            CQ_Tail["cq->tail (由内核更新)"]
            CQ_Array["CQE 数组 [CQE 0, CQE 1, CQE 2, ...]"]
        end
    end

    App["用户态应用程序"] -.->|"1. 写入 SQE 并更新 sq->tail"| SQ
    App -.->|"4. 读取 CQE 并推进 cq->head"| CQ
    
    Kernel["内核处理引擎 (或 SQPOLL 线程)"] -.->|"2. 消费 SQE 并更新 sq->head"| SQ
    Kernel -.->|"3. 产生 CQE 并更新 cq->tail"| CQ
```

> **图 2**：SQ 与 CQ 各自只有一个生产者与一个消费者，四个游标分属两侧，跨态通信因此退化为内存发布而非锁竞争。

### 2.1 单生产者单消费者省掉 CAS 循环

多生产者多消费者队列需要复杂的 CAS 循环与内存屏障。io_uring 通过所有权单向解耦，把两个队列都限制为 SPSC：
* **SQ**：应用是唯一生产者（更新 `sq->tail`），内核是唯一消费者（更新 `sq->head`）；
* **CQ**：内核是唯一生产者（更新 `cq->tail`），应用是唯一消费者（更新 `cq->head`）。

生产者和消费者各自推进独立游标，更新时不需要加锁，只需 Acquire/Release 语义的内存屏障。

### 2.2 间接索引数组让 SQE 槽位可以复用

应用更新 SQ 时并不直接向环形数组填入 SQE，而是先写间接索引数组 `array[index]`。

```c
/* io_uring 提交队列的 mmap 布局偏移 */
/* 不变量：head 只由消费者推进，tail 只由生产者推进，array 只保存槽位索引 */
struct io_sqring_offsets {
    __u32 head;
    __u32 tail;
    __u32 ring_mask;
    __u32 ring_entries;
    __u32 flags;
    __u32 array; // 间接索引数组偏移
};
```

这样应用可以按任意顺序准备 SQE，并零拷贝复用预分配槽位，避免在大块内存上复制 64 字节结构体。

---

## §3 把系统调用移出热路径需要专用轮询线程与唤醒协议

默认模式下，应用写完多个 SQE 后仍需调用一次 `io_uring_enter(fd, to_submit, min_complete, flags)` 通知内核。微批聚合已把 N 次提交压成 1 次，但热路径上仍保留一次系统调用。

```mermaid
sequenceDiagram
    autonumber
    participant App as 应用程序 (绑定 Core 0)
    participant Memory as 共享内存 (SQ / CQ)
    participant SQPOLL as 内核轮询线程 (绑定 Core 1)
    participant Hardware as NVMe SSD / 物理网卡

    Note over App,SQPOLL: 初始化阶段：创建独立内核轮询线程
    App->>Memory: 写入 10 个网络发送请求 (更新 sq->tail)
    
    Note over SQPOLL: 持续自旋检查内存: sq->tail != sq->head
    SQPOLL->>Memory: 感知到新请求，提取 SQE (推进 sq->head)
    SQPOLL->>Hardware: 直投硬件 DMA 队列处理 (Zero Syscall!)
    
    Hardware-->>SQPOLL: 硬件执行完成中断/轮询
    SQPOLL->>Memory: 写入处理结果到 CQ (更新 cq->tail)
    
    Note over App: 应用程序无阻塞轮询 cq->head，立即提取结果
    Note over App,SQPOLL: 全程没有发生任何软中断与系统调用切换！
```

> **图 3**：SQPOLL 把提交动作从应用线程转移到内核轮询线程，稳定态下应用只写共享内存并读取 CQE。

### 3.1 SQPOLL 线程替代应用发起 enter

配置 `IORING_SETUP_SQPOLL` 后，内核启动专用线程（形如 `iou-sqp-<pid>`）：
1. 线程自旋检查共享内存中的 `sq->tail`；
2. 应用写入新 SQE 并推进 `tail` 后，线程直接取走并提交硬件；
3. 应用不再需要调用 `io_uring_enter`，稳定态系统调用次数为 0。

这条路径的代价是：轮询线程必须绑定专用 CPU，否则会与应用线程争用调度器。

### 3.2 空闲自旋必须用超时与唤醒标志收口

持续自旋会烧掉一个核。`sq_thread_idle` 让线程在无新请求时休眠，并把 `flags` 标记为 `IORING_SQ_NEED_WAKEUP`。

应用下次投递时检测到该标志，调用一次 `io_uring_enter(..., IORING_ENTER_SQ_WAKEUP)` 唤醒线程，随后回到纯内存路径。

---

## §4 零拷贝的代价是把内存生命周期责任交还给应用

在 10Gbps 以上网络场景，内存拷贝与页表锁定的开销可以超过协议栈解析本身。零拷贝不是免费删除一次 `memcpy`，而是重新分配生命周期责任。

```mermaid
flowchart LR
    subgraph TraditionalSend["传统 send() 流程"]
        T1["用户内存 Buffer"] -->|"1. 陷入内核态"| T2["内核验证虚拟内存地址"]
        T2 -->|"2. get_user_pages() 锁定物理页"| T3["建立内存映射"]
        T3 -->|"3. 拷贝数据到 sk_buff"| T4["内核网络缓冲区"]
        T4 -->|"4. 传递给网卡 DMA"| T5["物理发包"]
    end

    subgraph ZeroCopySend["io_uring SEND_ZC 流程"]
        Z1["提前预注册 Fixed Buffers (零动态锁页)"]
        Z2["提交 IORING_OP_SEND_ZC 请求"]
        Z3["内核直接将用户物理页地址交给网卡 DMA"]
        Z4["网卡发送完成，通过 CQ 产生两次完成通知 (发射完成 vs 内存可复用)"]
        Z1 --> Z2 --> Z3 --> Z4
    end
```

> **图 4**：传统发送在热路径上锁页并拷贝到 `sk_buff`，`SEND_ZC` 把锁页前移到注册阶段，并用两次完成通知约束缓冲区复用。

### 4.1 固定缓冲区把锁页成本移出热路径

传统 I/O 每次读写都要用 `get_user_pages()` 临时锁定用户页，防止换出或迁移，完成后解封。

`io_uring_register(ring, IORING_REGISTER_BUFFERS, ...)` 让内核一次性完成物理页锁定与地址映射；后续请求只传缓冲区索引，运行时不再遍历页表。

### 4.2 SEND_ZC 用两阶段 CQE 约束缓冲区复用

Linux 6.0 引入 `IORING_OP_SEND_ZC`：
1. **旁路内核拷贝**：数据不经过中间 `sk_buff` 中转，网卡通过 scatter-gather 直接从用户物理页取数；
2. **两阶段 CQE**：第一个通知“已交给驱动”，第二个通知“硬件已消费，可复用内存”。

应用若忽略第二个 CQE 就覆写缓冲区，会直接破坏在途数据包。

---

## §5 可运行的回显服务必须把 SQE 生命周期绑到 CQE

下面基于 `liburing` 实现一个异步 TCP 回显服务核心框架。代码保留错误处理与生命周期主线，省略生产环境所需的超时、限流与监控。

```c
// io_uring_echo_server.c
// 不变量：每个 conn_info 对应一个在途 SQE，CQE 处理完成后才释放
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <netinet/in.h>
#include <liburing.h>

#define QUEUE_DEPTH 512
#define BUF_SIZE 2048

enum {
    EVENT_TYPE_ACCEPT = 0,
    EVENT_TYPE_READ,
    EVENT_TYPE_WRITE,
};

struct conn_info {
    int fd;
    int type;
    char buffer[BUF_SIZE];
    int len;
};

void add_accept(struct io_uring *ring, int server_fd, struct sockaddr_in *client_addr, socklen_t *client_len) {
    struct io_uring_sqe *sqe = io_uring_get_sqe(ring);
    io_uring_prep_accept(sqe, server_fd, (struct sockaddr *)client_addr, client_len, 0);
    
    struct conn_info *conn = malloc(sizeof(struct conn_info));
    conn->fd = server_fd;
    conn->type = EVENT_TYPE_ACCEPT;
    io_uring_sqe_set_data(sqe, conn);
    // 不变量：accept SQE 与监听 fd 绑定，完成后必须重新投递
}

void add_read(struct io_uring *ring, int client_fd) {
    struct io_uring_sqe *sqe = io_uring_get_sqe(ring);
    struct conn_info *conn = malloc(sizeof(struct conn_info));
    conn->fd = client_fd;
    conn->type = EVENT_TYPE_READ;
    
    io_uring_prep_recv(sqe, client_fd, conn->buffer, BUF_SIZE, 0);
    io_uring_sqe_set_data(sqe, conn);
    // 不变量：每次读使用 conn 自带缓冲区，读完成前不得复用
}

void add_write(struct io_uring *ring, int client_fd, char *buf, int len) {
    struct io_uring_sqe *sqe = io_uring_get_sqe(ring);
    struct conn_info *conn = malloc(sizeof(struct conn_info));
    conn->fd = client_fd;
    conn->type = EVENT_TYPE_WRITE;
    memcpy(conn->buffer, buf, len);
    conn->len = len;

    // 使用高阶零拷贝发送原语（若内核不支持可回退到 prep_send）
    // 不变量：SEND_ZC 的缓冲区必须在第二个 CQE 到达后才能复用
    io_uring_prep_send_zc(sqe, client_fd, conn->buffer, len, 0, 0);
    io_uring_sqe_set_data(sqe, conn);
}

int main() {
    int server_fd;
    struct sockaddr_in server_addr, client_addr;
    socklen_t client_len = sizeof(client_addr);
    struct io_uring ring;

    // 1. 初始化 io_uring，请求 SQPOLL 特性绑定特定 CPU
    struct io_uring_params params;
    memset(&params, 0, sizeof(params));
    params.flags = IORING_SETUP_SQPOLL;
    params.sq_thread_idle = 2000; // 空闲 2s 后休眠
    
    if (io_uring_queue_init_params(QUEUE_DEPTH, &ring, &params) < 0) {
        perror("io_uring_queue_init_params failed, fallback to default");
        io_uring_queue_init(QUEUE_DEPTH, &ring, 0);
    }

    // 2. 创建监听 Socket
    server_fd = socket(AF_INET, SOCK_STREAM, 0);
    int opt = 1;
    setsockopt(server_fd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));
    
    memset(&server_addr, 0, sizeof(server_addr));
    server_addr.sin_family = AF_INET;
    server_addr.sin_addr.s_addr = INADDR_ANY;
    server_addr.sin_port = htons(8080);
    bind(server_fd, (struct sockaddr *)&server_addr, sizeof(server_addr));
    listen(server_fd, SOMAXCONN);

    // 3. 提交初始 Accept 事件
    add_accept(&ring, server_fd, &client_addr, &client_len);
    io_uring_submit(&ring);

    printf("io_uring 极速异步服务器已启动，监听端口 8080...\n");

    // 4. 事件主循环：纯用户态无锁消费 CQ
    while (1) {
        struct io_uring_cqe *cqe;
        int ret = io_uring_wait_cqe(&ring, &cqe);
        if (ret < 0) break;

        struct conn_info *conn = (struct conn_info *)io_uring_cqe_get_data(cqe);
        int res = cqe->res;

        if (conn->type == EVENT_TYPE_ACCEPT) {
            int client_fd = res;
            if (client_fd >= 0) {
                add_read(&ring, client_fd);
            }
            // 重新注册 Accept 循环监听
            add_accept(&ring, server_fd, &client_addr, &client_len);
            free(conn);
        } else if (conn->type == EVENT_TYPE_READ) {
            if (res > 0) {
                // 收到客户端数据，回写数据
                add_write(&ring, conn->fd, conn->buffer, res);
                free(conn);
            } else {
                // 客户端断开连接
                close(conn->fd);
                free(conn);
            }
        } else if (conn->type == EVENT_TYPE_WRITE) {
            // 写操作完成，重新开启读监听
            // 注意：SEND_ZC 首个 CQE 带 IORING_CQE_F_MORE，生产实现需等第二个 CQE 再释放缓冲区
            add_read(&ring, conn->fd);
            free(conn);
        }

        // 不变量：每个 CQE 只处理一次，seen 之后才推进 cq->head
        io_uring_cqe_seen(&ring, cqe);
        // 提交累积的 SQE（SQPOLL 激活时此调用近乎免系统调用）
        io_uring_submit(&ring);
    }

    io_uring_queue_exit(&ring);
    close(server_fd);
    return 0;
}
```

这个骨架的关键不变量是：SQE 与 `conn_info` 一一对应，CQE 取出后必须调用 `io_uring_cqe_seen` 推进 `cq->head`，否则完成队列会满。

---

## §6 三种 I/O 模型的适用边界由文件类型与调用开销共同决定

把 Epoll、Linux AIO 与 io_uring 放在同一张表里，差异不在 API 风格，而在覆盖的文件类型与每次 I/O 的固定成本。

| 性能与功能指标 | 传统 Epoll 架构 | POSIX / Linux 原生 AIO | io_uring 异步架构 |
| :--- | :--- | :--- | :--- |
| **编程模型范式** | 同步就绪（Readiness） | 异步提交（仅限特定文件） | 全功能真异步（Completion） |
| **网络 Socket 支持** | 原生支持（基于 fd 监听） | 不支持（只能处理磁盘文件） | 原生支持（统一 Socket 与磁盘文件） |
| **常规磁盘文件支持** | 不支持（必须借由线程池） | 极其苛刻（必须 `O_DIRECT` + 对齐） | 原生支持（带 PageCache 异步读写） |
| **系统调用开销** | 高（每轮 I/O 至少两次特权切换） | 中等（每次提交 `io_submit` 仍需切态） | 稳定态可降至 0（SQPOLL 内存轮询直投） |
| **零拷贝支持能力** | 依赖 `sendfile` / `splice`（管道绑定） | 无（仅支持直接 I/O） | 原生 `SEND_ZC` + 注册固定内存池 |
| **单核吞吐量级** | 受系统调用频率限制 | 受 `O_DIRECT` 与对齐限制 | 在合适硬件与参数下可把每 I/O 固定成本压到更低 |

> **表 1**：三种 I/O 模型的差异不在 API 风格，而在覆盖的文件类型、系统调用次数与零拷贝能力的组合边界。

选型时先问两个问题：负载是否真的被系统调用税支配？是否需要把磁盘与网络纳入同一套完成模型？如果答案是否定的，引入 io_uring 的复杂度可能不会转化为收益。

---

## 总结与重点回溯

io_uring 的价值不在于把 `epoll` 换掉，而在于把“提交请求”和“收割完成”从系统调用路径迁移到共享内存。它让内核与用户态的协作从被动请求变成基于所有权边界的流水线。

但每一次削减开销都伴随责任转移：SQPOLL 把 CPU 与唤醒管理交给应用，固定缓冲区把锁页时机前移，`SEND_ZC` 把缓冲区生命周期绑定到两阶段 CQE。选型时应先确认负载是否真的被系统调用税支配。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 就绪模型每轮 I/O 至少两次跨态往返 | 高频 I/O 下系统调用成本才会成为主项 | §1.1 | 图 1 |
| Epoll 不能统一覆盖普通磁盘文件 | 普通文件 `epoll_ctl` 返回 `EPERM`，原生 AIO 又要求 `O_DIRECT` | §1.2、§6 | 表 1 |
| SQ/CQ 用所有权单向解耦退化为 SPSC | 每个队列只有一个生产者与一个消费者 | §2.1 | 图 2 |
| SQPOLL 把提交动作移出应用线程 | 需专用 CPU；空闲依赖 `sq_thread_idle` 与唤醒标志 | §3.1、§3.2 | 图 3 |
| 固定缓冲区把锁页成本前移 | 缓冲区生命周期需覆盖注册期与所有在途请求 | §4.1 | 图 4 |
| `SEND_ZC` 必须等第二个 CQE 再复用内存 | 忽略第二阶段 CQE 会破坏在途数据包 | §4.2 | 图 4 |
| io_uring 的收益取决于负载形态 | 极小规模 I/O、硬实时与受限内核版本未必适用 | §6 | 表 1 |

*(注：文中的吞吐量级以定性边界表述；具体 IOPS、系统调用开销与尾延迟应以目标内核、硬件和负载的实测为准。)*

---

## 参考资料

1. **Jens Axboe**: *Efficient IO with io_uring (Kernel.org Documentation)*.
2. **Linux Kernel Source**: `fs/io_uring.c` & `include/uapi/linux/io_uring.h`.
3. **Pavel Begunkov (Meta)**: *Zero-copy networking with io_uring (Linux Plumbers Conference 2022)*.
4. **Brendan Gregg**: *Systems Performance: Enterprise and the Cloud (2nd Edition)*.
