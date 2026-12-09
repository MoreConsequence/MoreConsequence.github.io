---
title: "Lock-Free CAS 的 ABA 问题与无锁栈实现"
description: "Compare-And-Swap 是无锁并发的基石，但有 ABA 陷阱：值从 A 改成 B 再改回 A，CAS 以为没变过。实验：Python 模拟 CAS 无锁栈，演示 ABA 失败的 3 步交错，以及版本号指针的修复。"
publishedAt: "2026-09-19"
updatedAt: "2026-12-08"
tags: ["核心原理", "无锁并发", "CAS", "ABA"]
draft: false
featured: false
series: "系统设计手记"
---

**TL;DR：** `sync/atomic.CompareAndSwap`、`AtomicReference` 与硬件 `CMPXCHG` 共享同一个 CAS 合同：内存值仍等于期望值时，才原子写入新值。它让无锁栈不必持有 mutex，却把正确性押在“值没变”这一假设上。

**ABA 陷阱**：值从 A 改成 B 再改回 A，CAS 看到 A 便放行，但中间那次 B 已经改坏了链表。下面用三步交错复现该失败，再用版本号指针把历史纳入比较，使过期观察无法通过。

## 前言

无锁数据结构的卖点是线程不必阻塞等待，失败就重试。CAS 提供了“比较后写入”的原子操作，但它只校验一个瞬间的值，不校验这个值离开后又回来过。

ABA 正是这条缝隙：一个线程读到的旧值，可能已被其他线程改写并复原。后文先给出 CAS 的合同，再用无锁栈的 pop 复现三步交错，最后对比版本号指针的修复与 Go 原子指针的真实边界。

> **核心命题卡**
> - **核心问题**：CAS 只比较当前值，为何会在值“看起来没变”时放过一次已经失效的更新？
> - **核心判断**：ABA 的根因不是原子性不足，而是被比较的对象缺少版本或代际信息；把版本与指针绑定为一次 CAS，才能拒绝过期观察。
> - **适用边界**：适用于以指针或索引复用的无锁栈与队列；不覆盖回收安全（hazard pointer、epoch）与高竞争下的重试成本。
> - **关键证据**：`experiments/lockfree-cas-aba/demo.py`（2026-09-19-local）固定线程顺序复现 A→B→A 三步交错：普通 CAS 放行，带版本号的 CAS 以旧版本 0 拒绝；实验不测多核重试次数或吞吐。

## §1 CAS 用一次比较写入换掉锁等待

```
# 不变量：只有内存值仍等于期望值时，写入才发生
CAS(内存值, 期望值, 新值):
  if 内存值 == 期望值:
    内存值 = 新值  (原子)
    return true
  else:
    return false
```

与 mutex 的区别：mutex 先取得独占权再操作，争用时线程进入等待；CAS 不等待，只在失败后重读并重试。它把“等待”换成了“重复尝试”，因此低竞争时省掉调度开销，高竞争时则可能反复空转。

## §2 ABA 让 CAS 在一段三步交错里误判

场景是无锁栈的 pop。线程 1 读出 `head = A` 与 `next = B`，准备把 head 从 A 改为 B；若线程 2 此时完成 pop A、pop B，再把同一节点 A 压回栈，线程 1 的 CAS 仍会看到 `head == A` 并成功。

```
# 不变量：CAS 只比较 head 的当前值，不比较 A 是否离开过
初始栈: head → [A] → [B] → null

线程 1 读到 head = A, next = B（准备把 head 从 A 改成 B）
                          ↓ 被抢占
线程 2 完成: pop A → pop B → push A（A 被回收重新入栈）
                          ↓ 恢复
线程 1 的 CAS: head == A? 是！改成 B
               但此时栈是: head → [A(new)] → null（B 已经被 pop 了）
               结果: head 指向新压入的 A，next 仍指向已经被 pop 的 B
```

CAS 检查通过，因为 head 确实还是 A；但线程 1 存下的 `next` 已指向一个不在栈上的节点。原子性没有被破坏，被破坏的是“值相同就代表状态相同”这一隐含假设。

## §3 版本号把指针值的历史一并纳入比较

修复思路是把“指针值 + 版本号”打包成一个整体，让 CAS 同时比较两者。每次成功修改都递增版本；A → B → A 的往返会让版本至少前进两次，线程 1 手里的旧版本无法通过。

下面的实现是节选：`_cas_head` 在真实硬件上对应一条原子 CAS 指令，这里只保留数据结构与版本推进逻辑。

```python
class Node:
    __slots__ = ("value", "next")
    def __init__(self, value):
        self.value, self.next = value, None

class VersionedPointer:
    """把指针值与版本号绑定为同一个比较对象。"""
    __slots__ = ("value", "version")
    # 不变量：version 只在 CAS 成功时递增，value 不允许单独替换
    def __init__(self, value=None, version=0):
        self.value, self.version = value, version
```

栈本身只做一件事：每次修改都构造新的 `(指针, 版本)` 对，再交给一次 CAS 比较。

```python
class LockFreeStack:
    def __init__(self):
        self.head = VersionedPointer()

    def push(self, value):
        node = Node(value)
        while True:
            old = self.head
            node.next = old.value
            new = VersionedPointer(node, old.version + 1)
            # 不变量：版本号随每次成功写入单调递增
            if self._cas_head(old, new):
                return

    def pop(self):
        while True:
            old = self.head
            if old.value is None:
                return None
            next_node = old.value.next
            # 不变量：CAS 同时匹配指针与版本，A→B→A 不再等价
            if self._cas_head(old, VersionedPointer(next_node, old.version + 1)):
                return old.value.value
```

版本号从 0 开始递增。以后文实验中的两步寄存器为例，A → B 使版本变为 1，B → A 再变为 2；线程 1 若仍拿版本 0 去比较，CAS 会因版本不匹配而失败。关键不在版本号本身，而在于把“对象身份的历史”压缩进同一个比较字。

## §4 用最小实验复现 ABA 并通过版本号拦截

实验只验证一件事：同一个 `(value, version)` 合同下，普通 CAS 会放行 ABA，带版本号的 CAS 会拒绝。它不测量真实多核下的重试次数或吞吐差异。为消除 sleep 的调度偶然性，代码用 Event 固定先后顺序。

```python
import threading

class PlainCAS:
    """只比较 value，版本号仅用于观察。"""
    def __init__(self):
        self.value, self.version = "A", 0
        self._lock = threading.Lock()  # 仅用于模拟原子性

    def cas(self, expected, new):
        with self._lock:
            # 不变量：只校验当前值，不校验值是否离开过
            if self.value != expected:
                return False
            self.value, self.version = new, self.version + 1
            return True

cas, done = PlainCAS(), threading.Event()
stale_version = cas.version  # 线程 1 最初读到 A，版本 0

def thread2():
    cas.cas("A", "B")  # 版本 0 → 1
    cas.cas("B", "A")  # 版本 1 → 2，值回到 A
    done.set()

def thread1():
    assert cas.cas("A", "B") is True   # 值仍是 A，CAS 通过
    assert stale_version == 0          # 但线程 1 手里是旧版本

threading.Thread(target=thread2).start()
done.wait()                            # 先让 ABA 完成，再执行线程 1
threading.Thread(target=thread1).start()
```

版本号 CAS 把同一组状态变化重放一遍，但比较时多带一个期望版本，旧观察就会被拒绝。

```python
class VersionedCAS:
    """把 value 与 version 作为同一个比较对象。"""
    def __init__(self):
        self.value, self.version = "A", 0
        self._lock = threading.Lock()

    def cas(self, expected_value, expected_version, new):
        with self._lock:
            # 不变量：值与版本必须同时匹配，才允许写入
            if (self.value, self.version) != (expected_value, expected_version):
                return False
            self.value, self.version = new, expected_version + 1
            return True

cas = VersionedCAS()
assert cas.cas("A", 0, "B") is True   # 版本 0 → 1
assert cas.cas("B", 1, "A") is True   # 版本 1 → 2
assert cas.cas("A", 0, "B") is False  # 旧版本 0 被拒绝
```

## §5 Go 的原子指针比较只保证地址相等

Go 把 CAS 暴露为指针级别的原子操作，下面只保留 pop 的重试循环作为节选。

```go
import (
    "sync/atomic"
    "unsafe"
)

var head *Node

// pop 的 CAS 重试循环
for {
    old := head
    if old == nil {
        return nil, false
    }
    next := old.next
    // 不变量：CAS 只比较 head 的地址，不比较该地址被复用过几次
    if atomic.CompareAndSwapPointer(
        (*unsafe.Pointer)(unsafe.Pointer(&head)),
        unsafe.Pointer(old), unsafe.Pointer(next)) {
        return old.value, true
    }
}
```

Go 的 `atomic.CompareAndSwapPointer` 比较的是指针地址，不是对象内容。ABA 风险来自地址复用：旧节点被回收后，新节点可能拿到同一地址，地址相等并不代表逻辑身份相同。工程上通常用 hazard pointer、epoch-based reclamation 或带标签的指针回避，而不是只靠这一条 CAS。

## §6 CAS 的收益与代价由竞争程度决定

CAS 不是“比锁更快”的同义词。它的收益取决于重试次数、被保护不变量的复杂度，以及是否需要对线程公平。

| 判断维度 | 适合 CAS | 不适合 CAS |
| --- | --- | --- |
| 竞争程度 | 低竞争，重试次数少 | 高竞争，重试风暴消耗 CPU |
| 不变量形态 | 单个指针或计数器的原子替换 | 多个变量必须同时更新 |
| 公平性 | 不要求排队顺序 | 需要避免个别线程长期饥饿 |
| 延迟目标 | 不想承担阻塞与唤醒成本 | 可以接受 mutex 的等待 |

> **表 1**：CAS 的适用性由竞争与不变量形态共同决定，而不是由“无锁”标签决定。

## §7 本实验只证明版本号能拦截 ABA，不外推到生产性能

| 字段 | 内容 |
| --- | --- |
| 实验 | `experiments/lockfree-cas-aba/demo.py`：ABA 三步交错复现与版本号拦截（2026-09-19-local） |
| 参考来源 | Herlihy & Shavit《The Art of Multiprocessor Programming》（2008）；Go `sync/atomic` 文档（2026-09-19 核对） |
| 支持结论 | 单一值 CAS 会放行 ABA；加入版本号后旧观察被拒绝 |
| 不支持结论 | 真实多核下的 CAS 重试次数、与 mutex 的性能对比——无多核压测，未验证 |

> **表 2**：实验只证明版本号能拦截 ABA，不外推到生产吞吐或跨平台性能。

## 总结与重点回溯

CAS 用一次原子比较换掉了锁等待，但它的合同只覆盖“当前值等于期望值”，不覆盖“这个值期间经历过什么”。ABA 正是这条合同缝隙在无锁栈上的具体表现：head 回到 A，next 却已指向被弹出的节点。

版本号指针把身份历史并入比较字，让旧观察在第二次 CAS 时失败。代价是每次修改多维护一个版本字段，且版本回绕、节点回收安全仍需单独处理。判断是否采用 CAS，应回到竞争程度与不变量形态，而不是“无锁一定更快”。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| CAS 只在当前值等于期望值时写入 | 值离开又复原时，单值比较会误判 | §1、§2 | 伪代码与交错图 |
| 版本号可拒绝过期观察 | 版本必须与指针在同一次 CAS 中比较 | §3、§4 | 版本号实现与实验 |
| 指针 CAS 只保证地址相等 | 地址复用后，逻辑身份可能已变 | §5 | Go 原子指针切片 |
| CAS 适用性取决于竞争与不变量 | 高竞争或多变量更新时收益反转 | §6 | 表 1 |
| 本地实验不证明生产性能 | 无多核压测与吞吐对照 | §7 | 表 2 |

> **表 3**：全文判据、失效边界与证据位置的对应关系。

## 参考资料

- Herlihy & Shavit《The Art of Multiprocessor Programming》（2008，Chapter 9: Lock-Free Objects）
- Go `sync/atomic` 文档：CompareAndSwap（2026-09-19 核对）
- 前篇：MESI 缓存一致性，`/writing/mesi-cache-coherence-false-sharing`
- 前篇：分布式锁与 fencing，`/writing/consensus-06-distributed-locks-redlock-etcd-fencing`
