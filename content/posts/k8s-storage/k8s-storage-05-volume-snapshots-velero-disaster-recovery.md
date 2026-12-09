---
title: "CSI 快照器、增量备份与 Velero 崩溃一致性恢复"
description: "云原生存储与 K8s 有状态集群实战第 5 篇：为什么直接对正在运行的数据库 PVC 执行底层云盘快照往往会导致恢复后的数据库无法启动或事务丢失？深度解密 Kubernetes VolumeSnapshot 标准 API 与 csi-snapshotter 协调内核，深入剖析物理崩溃一致性（Crash-Consistency）与应用事务一致性（Application-Consistency）的断层，全景落地基于 Velero、Pre/Post-Backup Hooks 与 S3 对象存储的跨集群整站容灾恢复架构。"
publishedAt: "2026-12-03"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "VolumeSnapshot"
  - "Velero"
  - "容灾备份"
  - "增量快照"
  - "崩溃一致性"
series: "云原生存储与 K8s 有状态集群实战"
featured: false
draft: false
---

**TL;DR：** 把每天的云盘快照当成数据库备份，是云原生容灾里最常见也最昂贵的误判。底层 CSI 快照只保证块设备在某一时刻的字节一致，不保证数据库内存中的脏页与 WAL 已落盘，恢复时可能直接撞上损坏页或日志缺口。

本文拆解 VolumeSnapshot 三个对象的职责边界、`csi-snapshotter` 的协调路径，以及 Velero 如何用 Pre/Post Hook 把物理快照提升为事务可恢复快照，并给出可演练的跨集群恢复判据。

## 前言

云盘快照的直觉来自单机时代：拍一张盘，等于把整块磁盘复制走。到了 Kubernetes，PVC 背后是 CSI 驱动的远端块存储，快照通常只是一份写时复制（Copy-on-Write）的元数据指针，真正的数据页仍由存储系统按需保留。

问题在于，数据库并不把「已提交」等同于「已落盘」。事务提交先写 WAL，脏页由后台 Checkpoint 异步刷盘；快照截断的时刻如果落在两者之间，磁盘上的数据文件与日志就可能不在同一个恢复点上。下文先讲清这个断层，再落到 API 与工程配置。

> **核心命题卡**
> - **核心问题**：Kubernetes 的 VolumeSnapshot 能保证什么、不能保证什么？Velero 又如何把存储快照与 Kubernetes 元数据组合成可跨集群恢复的备份？
> - **核心判断**：CSI 快照只提供崩溃一致性；应用一致性必须由数据库自身在快照窗口内完成 Flush 与锁表，Velero Hook 只是把这个窗口编排进备份流水线。跨集群恢复的成败，取决于元数据、快照句柄与目标集群 CSI 驱动三者同时对齐。
> - **适用边界**：适用于基于 CSI 的块存储与支持 external-snapshotter 的集群；NFS/CephFS 等文件存储、没有 Hook 能力的应用，以及跨云厂商的快照句柄迁移不在本文保证范围内。
> - **跳读索引**：一致性断层 → §1；API 对象与还原 → §2；Velero 流水线 → §3；MySQL 配置 → §4；判据回溯 → §末。

---

## §1 崩溃一致性只承诺磁盘字节，不承诺事务可恢复

底层快照的物理语义接近「在某一时刻拔掉电源」：块设备上的字节被冻结，但宿主 PageCache 与数据库 Buffer Pool 里的内容不在快照内。

如果数据库能在重启后重放 WAL 并修复未完成的数据页，这份快照仍然可用；一旦遇到断页写（Torn Page Write）或 WAL 尾部损坏，崩溃恢复就会失败，只能回退到更早的备份。

```mermaid
%% 不变量：快照只冻结块设备字节，不冻结 PageCache、Buffer Pool 与未 fsync 的 WAL
flowchart TD
    subgraph MemoryDataFlow["数据库微观数据流动路径"]
        SQL["SQL 写事务提交 (Commit)"] --> WAL["写前日志缓冲区 (WAL / Redo Log Buffer in RAM)"]
        SQL --> BufferPool["数据页缓冲池 (Buffer Pool Dirty Pages in RAM)"]
        WAL -->|"异步或周期性刷盘 (fsync)"| PageCache["操作系统 PageCache (RAM)"]
        BufferPool -->|"后台 Checkpoint 脏页刷盘"| PageCache
        PageCache -->|"磁盘控制器写入"| PhysicalDisk[("底层持久化物理云盘")]
    end

    subgraph SnapTiming["盲目执行快照的灾难瞬间"]
        Snapshot["CSI 快照直接下发截断!"] -.->|"截断时刻：大量脏页依然在 RAM 中!<br/>数据块与 WAL 产生时间错位!"| PhysicalDisk
    end
```

> **图 1**：快照截断发生在 WAL 与脏页尚未落盘的时间窗内，恢复时只能依赖数据库自身的崩溃恢复；损坏页与日志缺口会让这条路径失败。

两者的差别不在于快照命令，而在于谁负责把内存状态落到同一个恢复点。CSI 驱动只负责截断块设备，数据库必须在此之前完成 Flush，或至少保证 WAL 足以重放。

因此，应用一致性快照不是一个存储特性，而是一段由数据库、备份工具与存储共同完成的协议。任何一环缺失，快照都只能退回崩溃一致性的语义。

| 维度 | 崩溃一致性快照 | 应用一致性快照 |
| --- | --- | --- |
| 快照时刻的保证 | 块设备字节一致 | 字节一致，且数据库已完成 Flush 或锁表 |
| 内存中的脏页与 WAL | 不在快照内，依赖重启后重放 | 快照前强制落盘，恢复点与快照对齐 |
| 恢复路径 | 走数据库崩溃恢复，可能失败 | 直接进入正常启动流程 |
| 主要代价 | 断页写或日志损坏时不可恢复 | 冻结窗口会阻塞写入，Hook 超时需中止 |
| 适用场景 | 无状态数据、可重放日志的系统 | 核心关系型数据库、事务型存储 |

> **表 1**：崩溃一致性快照与应用一致性快照的保证边界：前者把恢复责任留给数据库，后者把 Flush 责任前移到快照窗口内。

---

## §2 VolumeSnapshot 用三个对象分离声明与实现

VolumeSnapshot 的设计把「用户想拍什么」与「底层快照在哪里」拆成两个对象，再由控制器完成绑定。用户不必接触云厂商的快照 ID，CSI 驱动也不必理解命名空间的语义。

```mermaid
%% 不变量：VolumeSnapshot 声明意图，VolumeSnapshotContent 持有底层快照句柄，二者一一绑定
flowchart LR
    subgraph UserSpace["用户声明"]
        VSC["VolumeSnapshotClass<br/>(驱动定义与保留策略)"]
        VS["VolumeSnapshot<br/>(用户请求对特定 PVC 做快照)"]
    end

    subgraph ClusterSpace["集群控制面与存储后端"]
        SnapSidecar["csi-snapshotter Sidecar"]
        Driver["CSI Storage Driver"]
        VSC_Impl["VolumeSnapshotContent<br/>(集群级，类似 PV，绑定底层快照 ID)"]
        BackendDisk[("底层存储快照实体 (S3/Ceph RBD Snap)")]
    end

    VS --> SnapSidecar
    VSC --> SnapSidecar
    SnapSidecar <==> Driver
    Driver --> BackendDisk
    SnapSidecar --> VSC_Impl
    VS <==>|"双向绑定"| VSC_Impl
```

> **图 2**：三个对象把命名空间内的声明、集群级的快照句柄与底层存储实体分层绑定，使快照可以像 PV 一样被调度与还原。

- **`VolumeSnapshotClass`**：类似 `StorageClass`，声明使用哪个 CSI 驱动（例如 `ebs.csi.aws.com`）以及快照的删除保留策略（`deletionPolicy: Retain` 或 `Delete`）。
- **`VolumeSnapshot`**：类似 `PVC`，是命名空间作用域的请求对象，声明对名为 `data-mysql-0` 的 PVC 执行一次快照。
- **`VolumeSnapshotContent`**：类似 `PV`，是集群作用域的资源，记录底层存储返回的物理快照句柄（如 `snap-0123456789abcdef0`）。

### 从快照还原 PVC 只改 dataSource，不改数据路径

快照进入 `readyToUse: true` 后，新建 PVC 只需把 `dataSource` 指向它。存储驱动会在后端执行克隆或按需复制，PVC 容量可以大于快照容量，由驱动负责文件系统扩容。

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: restored-mysql-data-pvc
spec:
  storageClassName: fast-gp3
  # 不变量：dataSource 必须指向 readyToUse=true 的 VolumeSnapshot
  dataSource:
    name: mysql-hourly-snapshot
    kind: VolumeSnapshot
    apiGroup: snapshot.storage.k8s.io
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 100Gi # 允许容量大于等于原快照大小，由 CSI 驱动触发文件系统扩容
```

这条路径不会修改原 PVC，也不会让新 PVC 与原卷共享可写状态。克隆出来的卷是独立生命周期，适合做恢复演练、分支测试或一次性数据校验。

---

## §3 Velero 把元数据与数据卷收进同一条恢复流水线

VolumeSnapshot 只保护卷本身。Deployment、StatefulSet、Service、ConfigMap、Secret 与 RBAC 等对象如果丢失，仅恢复磁盘也拉不起服务。Velero 的备份对象同时覆盖 Kubernetes 资源与 PV 数据，并把两者写入同一个对象存储位置。

```mermaid
%% 不变量：Hook 冻结窗口必须覆盖元数据抓取与快照建立，解冻失败即中止备份
flowchart TD
    subgraph VeleroBackupPipeline["Velero 应用一致性全量备份流水线"]
        Schedule["Velero 备份计划 (定时/手动触发)"] --> Controller["Velero Backup Controller"]
        
        Controller -->|"1. 执行 Pre-backup Hook (冻结应用)"| Pod["应用 Pod (执行 fsfreeze 或 flush tables)"]
        
        Controller -->|"2. 抓取 Kubernetes 元数据"| KubeMeta["导出全部 YAML 配置 (tar.gz)"]
        Controller -->|"3. 触发 CSI VolumeSnapshot"| CSI["生成底层块存储快照"]
        
        Controller -->|"4. 执行 Post-backup Hook (解冻应用)"| Pod
        
        Controller -->|"5. 归档元数据与备份清单"| S3[("外部对象存储 (AWS S3 / 阿里云 OSS / MinIO)")]
    end
```

> **图 3**：Velero 把元数据抓取、卷快照与前后置 Hook 串成一条流水线，恢复时从同一个对象存储位置取回两类资产。

### 跨集群恢复依赖三个同时成立的条件

1. 目标集群安装 Velero，并指向与源集群相同的 bucket 与 prefix，否则备份对象不可见。
2. 目标集群具备相同的 CSI 驱动与 VolumeSnapshotClass，能够识别备份中记录的快照句柄。
3. 备份中的 namespace、StorageClass、镜像与网络策略可以在新集群重建，否则 Pod 会卡在调度或拉取阶段。

三个条件缺一不可。RTO 取决于镜像拉取、PVC 重建、快照克隆的数据量与 DNS/Ingress 切换；只有在目标集群提前预热镜像与 CSI 驱动的前提下，才有机会把 RTO 从小时级压到分钟级。具体值必须经过恢复演练后才能写进 SLA。

---

## §4 生产配置的关键不是 Hook 存在，而是冻结窗口可控

下面的 Backup 对象把冻结、快照与解冻编排进同一次备份。真正决定一致性的不是 Hook 是否存在，而是 `timeout`、`onError` 与数据库锁的语义是否匹配。

```yaml
apiVersion: velero.io/v1
kind: Backup
metadata:
  name: mysql-consistent-backup
  namespace: velero
spec:
  includedNamespaces:
    - production-databases
  # 包含所有相关的持久卷
  snapshotVolumes: true
  storageLocation: s3-disaster-recovery-backup
  # 不变量：pre Hook 成功后才允许触发快照，post Hook 失败必须中止本次备份
  hooks:
    resources:
      - name: mysql-quiesce-hook
        includedNamespaces:
          - production-databases
        labelSelector:
          matchLabels:
            app.kubernetes.io/name: mysql
        pre:
          - exec:
              container: mysql
              command:
                - /bin/sh
                - -c
                # 刷新所有表脏页并施加全局读锁，保存 binlog 点位
                - mysql -u root -p$MYSQL_ROOT_PASSWORD -e "FLUSH TABLES WITH READ LOCK; FLUSH LOGS;"
              onError: Fail
              timeout: 10s
        post:
          - exec:
              container: mysql
              command:
                - /bin/sh
                - -c
                # 快照指针打上后，瞬间解锁，恢复线上业务写入
                - mysql -u root -p$MYSQL_ROOT_PASSWORD -e "UNLOCK TABLES;"
              onError: Abort
              timeout: 10s
```

`pre` Hook 的 `timeout: 10s` 与 `onError: Fail` 给出冻结窗口的上界：超时或失败时 Velero 终止本次备份，而不是带着未刷盘的卷继续拍快照。

`post` Hook 的 `onError: Abort` 是解冻失败时的止损：如果 `UNLOCK TABLES` 没有执行，连接会保持锁表状态，必须让备份失败并告警，不能静默继续。

---

## 总结与重点回溯

VolumeSnapshot 的价值是把不同存储厂商的快照能力收敛成统一 API；它的边界同样清晰：只保证崩溃一致性，不替数据库决定何时可以安全截断。Velero 把这份能力接入备份流水线，但应用一致性仍要靠 Hook 在正确的时间点完成 Flush 与解锁。

判断一套方案是否可信，不看它是否每天生成了快照，而看三件事：恢复演练是否真的拉起过数据库、WAL 与数据文件是否落在同一恢复点、跨集群时快照句柄与 CSI 驱动是否仍然匹配。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| CSI 快照只提供崩溃一致性 | 数据库能通过 WAL 重放恢复；断页写或日志损坏时失效 | §1 | 图 1、表 1 |
| 应用一致性必须由数据库配合完成 | Hook 能在超时内完成 Flush 与锁表；没有 Hook 能力的应用不成立 | §1、§4 | 表 1、§4 YAML |
| VolumeSnapshot 三对象分离声明与实现 | 集群安装 external-snapshotter 且 CSI 驱动支持快照 | §2 | 图 2 |
| 跨集群恢复要求元数据、句柄、驱动三者对齐 | 目标集群可访问同一对象存储并具备相同 CSI 能力 | §3 | 图 3 |
| Hook 失败必须终止备份而非继续 | `onError` 与 `timeout` 显式配置；默认值不足以兜底 | §4 | §4 YAML |

> **表 2**：容灾方案的核心判据、成立边界与正文锚点，供恢复演练与方案评审逐项反查。

## 参考资料

- Kubernetes CSI Snapshotter Documentation: <https://kubernetes-csi.github.io/docs/external-snapshotter.html>
- Velero: Backup and migrate Kubernetes applications and their persistent volumes: <https://velero.io/docs/>
- Kubernetes Enhancement Proposal (KEP-177): Volume Snapshot Support in Kubernetes.
- 站内关联：[SQLite WAL 检查点机制与读写并发实战](/writing/sqlite-wal-checkpoint)
