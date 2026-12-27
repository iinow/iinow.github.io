---
layout: post
title: "Kubernetes存储、PVC与StatefulSet实战设计：WaitForFirstConsumer、Multi-Attach、VolumeAttributesClass与CSI快照"
summary: "以Kubernetes 1.38为基准，梳理PV与PVC绑定和WaitForFirstConsumer、Multi-Attach与“Waiting for detach”、StatefulSet的PVC生命周期、在线扩容、VolumeAttributesClass以及CSI快照的实战设计。"
image: /img/og/kubernetes-storage-pvc-statefulset-csi-design-zh.png
image_alt: "Kubernetes存储、PVC与StatefulSet实战设计：WaitForFirstConsumer、Multi-Attach、VolumeAttributesClass与CSI快照"
category: 开发
lang: zh
ref: kubernetes-storage-pvc-statefulset-csi-design
permalink: /zh/posts/kubernetes-storage-pvc-statefulset-csi-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>1.38.0</dd></div>
  <div><dt>EBS CSI</dt><dd class="long">v1.70.0</dd></div>
  <div><dt>快照</dt><dd class="long">v8.7.1</dd></div>
  <div><dt>卷属性类</dt><dd class="long">GA 1.36</dd></div>
</dl>

执行一次`kubectl apply -f pvc.yaml`创建PVC后，一串控制器会依次排队：StorageClass和external-provisioner通过云API创建卷，external-attacher把它挂载到调度器选定的节点，kubelet再挂载文件系统。在StatefulSet上运行数据库时，这条链路上的某一环（绑定时机、访问模式、保留策略、扩容、快照）反复成为堵点。

2026年下半年的版本又改了几处默认值。在**Kubernetes 1.38**（2026-12-16，69项增强：Stable 12、Beta 28、Alpha 29）中，`StatefulSetRecreateStrategy`升为Beta并默认启用；自1.36起处于locked状态的`VolumeAttributesClass`（1.34 GA）、`CSIVolumeGroupSnapshot`（1.36 GA）和`MutableCSINodeAllocatableCount`（1.36 GA）已经就位。`MaxUnavailableStatefulSet`在1.35.0–1.35.3默认开启，1.35.4–1.36又回到关闭，自1.37起再次默认开启。PVC的`Unused` condition（`PersistentVolumeClaimUnusedSinceTime`）在1.36为Alpha，1.37为Beta（默认开启）。`FailedAttachVolume`事件文案也在1.37（#138837，已回移到1.36.4和1.35.9）从`Multi-Attach error for volume`改为`Waiting for detach for volume`。1.38还删除了`RecoverVolumeExpansionFailure`等长期locked的功能门，若`--feature-gates`里还留着，组件会以`unrecognized feature gate`无法启动。

本文的基准版本：**Kubernetes 1.38.0**（2026-12-16）、补丁版**1.37.4与1.36.8**（2026-12-08）、**AWS EBS CSI Driver v1.70.0**（2026-12-12，Helm chart 2.70.0）、**external-snapshotter v8.7.1**（2026-11-23，支持CSI spec 1.0–1.13）。第1章讲PV、PVC、StorageClass与CSI结构及绑定时机；第2章讲访问模式、Multi-Attach与`Waiting for detach`；第3章讲StatefulSet与PVC生命周期；第4章讲在线扩容、VolumeAttributesClass与EBS CSI 1.70；第5章讲VolumeSnapshot与VolumeGroupSnapshot；第6章是诊断手册与12项检查清单。相关文章可参考[Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)、[Graceful Shutdown实战设计](/zh/posts/graceful-shutdown-design/)、[Kubernetes DNS与CoreDNS·NodeLocal DNSCache](/zh/posts/kubernetes-dns-coredns-nodelocal-design/)，数据库侧可参考[PostgreSQL HA·Patroni复制与故障转移](/zh/posts/postgresql-ha-patroni-replication-failover-design/)和[PostgreSQL备份·PITR·DR设计](/zh/posts/postgresql-backup-pitr-dr-design/)。

## 1. PV、PVC、StorageClass与CSI——绑定发生的瞬间

### 1.1 五个对象与侧车容器

排查存储问题时，先问“哪个控制器正在等什么”，再问“创建了什么”。各对象的创建者与必须记住的字段如下。

| 对象 | 创建者 | 关键字段 | 注意事项 |
|---|---|---|---|
| `StorageClass` | 集群管理员 | `provisioner`、`parameters`、`volumeBindingMode`、`allowVolumeExpansion`、`reclaimPolicy`、`allowedTopologies` | `volumeBindingMode`默认`Immediate`，`reclaimPolicy`默认`Delete` |
| `VolumeAttributesClass` | 集群管理员 | `driverName`、`parameters`（IOPS、throughput、type等） | 类的`parameters`创建后不可变；变化的是PVC的`spec.volumeAttributesClassName` |
| `PersistentVolume` | `external-provisioner`或手工 | `capacity`、`accessModes`、`persistentVolumeReclaimPolicy`、CSI `volumeHandle`、`nodeAffinity` | finalizer `kubernetes.io/pv-protection`与`external-provisioner.volume.kubernetes.io/finalizer`会把PV留到后端真正删除 |
| `PersistentVolumeClaim` | 用户或StatefulSet控制器 | `accessModes`、`resources.requests.storage`、`storageClassName`、`volumeAttributesClassName`、`dataSource` | finalizer `kubernetes.io/pvc-protection`——有Pod在使用时删除会被推迟 |
| CSI驱动 | 管理员或插件 | 节点插件DaemonSet＋控制器Deployment | 树内卷驱动到1.36删除`portworxVolume`为止已全部退出，剩下的PV类型只有`csi`、`fc`、`hostPath`、`iscsi`、`local`、`nfs`和`flexVolume`（已弃用） |

挂在CSI控制器旁边的侧车容器真正执行RPC。知道每一步归谁负责，找日志会快很多。

| 侧车 | 作用 | 备注 |
|---|---|---|
| `external-provisioner` | 监听PVC，调用`CreateVolume`、`DeleteVolume` | 也负责从`VolumeAttributesClass`置备 |
| `external-attacher` | 监听`VolumeAttachment`，调用`ControllerPublishVolume`、`ControllerUnpublishVolume` | `attachRequired: false`的驱动跳过此阶段 |
| `external-resizer` | 扩容（`ControllerExpandVolume`）与应用`VolumeAttributesClass`（`ControllerModifyVolume`） | csi-resizer v2.3.0、csi-provisioner v6.4.0默认启用VAC |
| `csi-snapshotter` | 监听`VolumeSnapshotContent`、`VolumeGroupSnapshotContent`，调用`CreateSnapshot`与`CreateVolumeGroupSnapshot` | 包含1.36 GA的组快照 |
| `node-driver-registrar`、`livenessprobe` | 向kubelet注册驱动、健康检查 | 节点侧的`NodeStageVolume`、`NodePublishVolume`由kubelet直接调用 |

### 1.2 从PVC到挂载完成

从创建PVC到Pod看到卷的路径，按绑定模式分叉：`Immediate`在PVC创建后立即置备；`WaitForFirstConsumer`等Pod出现、调度器确定节点和可用区后再置备。

```mermaid
flowchart TD
  PVC["创建PVC<br/>storageClassName · accessModes<br/>requests.storage"] --> MODE{"StorageClass<br/>volumeBindingMode"}
  MODE -->|"Immediate"| PROV["external-provisioner<br/>CreateVolume"]
  MODE -->|"WaitForFirstConsumer"| SCHED["调度器<br/>volumebinding插件<br/>确定节点与拓扑"]
  SCHED -->|"Pod可被调度"| PROV
  PROV --> PV["创建PV · Bound<br/>pv-protection<br/>external-provisioner finalizer"]
  PV --> ATT["external-attacher<br/>ControllerPublishVolume<br/>VolumeAttachment"]
  ATT --> KUB["kubelet<br/>NodeStageVolume<br/>NodePublishVolume<br/>挂载文件系统"]
```

动态置备的PV通过`claimRef`与PVC一对一绑定；回收策略为`Delete`的PV，要等存储后端真正删除后对象才会消失。1.31引入的`external-provisioner.volume.kubernetes.io/finalizer`保证了这一顺序，1.33起PV删除保护进入稳定（locked）阶段。若`kubectl delete pv`后PV停在`Terminating`，要同时看这个finalizer、PVC和后端状态。

### 1.3 `WaitForFirstConsumer`——拓扑与`nodeName`陷阱

StorageClass不写`volumeBindingMode`时默认是`Immediate`。官方文档说明，`Immediate`会在不知道Pod调度需求的情况下绑定或置备PV，对有拓扑约束、不能从所有节点访问的后端，可能留下无法调度的Pod。EBS就是典型：它只能在单个可用区（AZ）内挂载。在A区建好了卷，而Pod只能跑在B区节点上，PV存在却永远挂不上。

`WaitForFirstConsumer`把绑定和置备推迟到Pod创建之后，按Pod的调度约束（资源请求、节点选择器、亲和与反亲和、taint与toleration）选择或置备相应拓扑的PV。动态置备中支持该模式的是CSI卷（驱动支持时）；预建PV的绑定中CSI与`local`支持。云上CSI的StorageClass一般都会设为`WaitForFirstConsumer`。

`allowedTopologies`可以进一步限定可置备的可用区。像文档示例那样在StorageClass里列出AZ，卷就只会在这些可用区里创建。

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3-wffc
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
reclaimPolicy: Delete
allowVolumeExpansion: true
parameters:
  type: gp3
  iops: "3000"
  throughput: "125"
  encrypted: "true"
  csi.storage.k8s.io/fstype: ext4
allowedTopologies:
  - matchLabelExpressions:
      - key: topology.ebs.csi.aws.com/zone
        values:
          - ap-northeast-2a
          - ap-northeast-2c
```

这里最常见的陷阱是`nodeName`。官方文档明确要求使用`WaitForFirstConsumer`时不要在Pod中写`nodeName`：它会绕过调度器，没人再去做绑定决策，PVC就一直停在`Pending`。想固定节点请用`nodeSelector`匹配`kubernetes.io/hostname`。若PVC事件里出现`waiting for first consumer to be created before binding`，先确认是没有Pod，还是Pod绕过了调度器。

EBS CSI的`StorageClass`参数包括`type`（默认`gp3`）、`iops`、`throughput`（默认125 MiB/s，仅对`gp3`、`gp3a`有效）、`csi.storage.k8s.io/fstype`（默认`ext4`，可选`xfs`、`ext3`、`ext4`）、`iopsPerGB`、`encrypted`、`kmsKeyId`、`tagSpecification_1`等。驱动自v0.8.0（2020年）起默认类型就是`gp3`，所以旧集群新建的卷大多也是`gp3`。

### 1.4 `CSIDriver`与`CSINode`——挂载方与被挂载方

CSI驱动的行为不只由驱动部署决定，还由两个集群级对象共同决定。

- **`CSIDriver.attachRequired`**：驱动是否使用控制器侧挂载（`ControllerPublishVolume`）。该字段默认`true`，即使根本没有`CSIDriver`对象也按`true`处理。值为`false`的驱动（类似NFS）不创建`VolumeAttachment`，直接走节点挂载，因此`local-path`、`hostPath`、NFS永远不会出现Multi-Attach错误。字段创建后不可变。
- **`fsGroupPolicy`**：默认`ReadWriteOnceWithFSType`（存在fsType且访问模式包含RWO或RWOP时应用fsGroup），另有`File`、`None`。1.29起可变。
- **`podInfoOnMount`**：默认`false`。只有为`true`时，`NodePublishVolume`才会收到Pod名、命名空间、UID等`VolumeContext`。

节点侧有`CSINode`，其中记录每个驱动的`allocatable.count`（节点可挂载卷的上限）。这个值过去是静态的，实例类型或驱动上限变化后，调度器按旧信息判断，状态型Pod就被卡住。`MutableCSINodeAllocatableCount`（Alpha 1.33、Beta 1.34、Beta默认开启1.35、**GA 1.36 locked**）让`.spec.drivers[*].allocatable.count`可变，并增加了`CSIDriver.nodeAllocatableUpdatePeriodSeconds`定期刷新。驱动是否在刷新，看`kubectl get csinode <node> -o yaml`里的`.spec.drivers[*].allocatable`。

## 2. 访问模式与Multi-Attach——读懂`Waiting for detach`

### 2.1 四种访问模式

访问模式是“这个卷能怎么用”的声明，而且文档强调一次只能以**一种模式**挂载。除`ReadWriteOncePod`外，访问模式并不强制写保护——文档原话是即使写成`ReadWriteOnce`、`ReadOnlyMany`或`ReadWriteMany`，也“不会给卷设置任何约束”。用错了组合，结果会以驱动或文件系统的运行时错误出现。

| 模式 | 缩写 | 范围 | 同节点多Pod | 其他节点 | EBS CSI支持 |
|---|---|---|---|---|---|
| `ReadWriteOnce` | RWO | 单节点 | 可以 | 不可以 | 支持 |
| `ReadWriteOncePod` | RWOP | 单Pod | 不可以 | 不可以 | 支持（1.29 GA，仅CSI） |
| `ReadOnlyMany` | ROX | 多节点只读 | 可以 | 可以 | 不支持（驱动issue #2178） |
| `ReadWriteMany` | RWX | 多节点读写 | 可以 | 可以 | 仅`Block`模式Multi-Attach（`io1`、`io2`、`io2a`，同一AZ） |

`ReadWriteOncePod`在1.29 GA（Alpha 1.22），只支持CSI卷，需要`csi-provisioner` v3.0.0+、`csi-attacher` v3.3.0+、`csi-resizer` v1.3.0+。它与RWO的区别在于拦截时机：RWO下Pod可能先被调度到另一节点，再在挂载阶段收到`FailedAttachVolume`；RWOP则**在调度阶段**就被拒绝，得到`FailedScheduling`事件。

```
0/5 nodes are available: 5 node has pod using PersistentVolumeClaim with the same name and ReadWriteOncePod access mode.
```

这句话并不是说集群里没有Pod用这个PVC。只要有一个Pod在用（RWOP最多一个），调度器就会在每个节点上以同样理由拦截，并把这句话按节点数重复。要看的是那个Pod现在在哪个节点。

在EBS CSI中，`ReadWriteMany`只允许用于`volumeMode: Block`的EBS Multi-Attach卷，不适用于文件系统。文档警告说，没有应用层的I/O fencing就可能丢失数据或静默损坏；只支持`io1`、`io2`、`io2a`，并推荐`io2`。如果多个Pod必须共享数据，应优先考虑EFS这类共享文件系统CSI，而不是EBS。

### 2.2 Multi-Attach为什么发生——RWO是以节点为单位的

RWO卷的排他性以**节点**为单位，而不是以Pod为单位。attach/detach控制器在把块卷挂到节点前，会检查该卷是否允许同时挂到多个节点：只有PV的`accessModes`包含`ReadWriteMany`或`ReadOnlyMany`才允许；只有RWO时，若卷已挂在别的节点上，控制器就拒绝并等待。

现场常见的四种情况：

1. **Deployment的`replicas >= 2`共用同一个RWO PVC**：第二个Pod落到别的节点，挂载被拦下。
2. **滚动更新的重叠**：新Pod先启动，旧Pod还在另一个节点终止。Pod删除不会等detach。
3. **节点故障后重新调度**：旧节点kubelet已不可用，unmount与detach没完成。
4. **强删Pod后遗留的过期`VolumeAttachment`**：Pod对象没了，但节点侧unmount从未确认。

前两种是设计问题，后两种是恢复流程问题。把两者都当成“Multi-Attach错误”，就会删错`VolumeAttachment`。

### 2.3 1.37+的`Waiting for detach`——文案变了

Kubernetes 1.37（2026-08-26）合入的PR #138837（“Clarify multi-attach events”）改了`FailedAttachVolume`事件的前缀。事件reason仍是`FailedAttachVolume`，只有正文变了，并且回移到了1.36.4与1.35.9（据issue，1.34的回移仍处于打开状态）。

| 情形 | 1.36.3、1.35.8及之前 | 1.36.4+、1.35.9+、1.37+ |
|---|---|---|
| 还有一个Pod在别的节点使用该卷 | `Multi-Attach error for volume "pvc-…" Volume is already used by pod(s) db-0` | `Waiting for detach for volume "pvc-…" Volume is already used by pod(s) db-0` |
| 那个Pod只在其他命名空间 | `… Volume is already used by 1 pod(s) in different namespaces` | 后缀相同，前缀为`Waiting for detach for volume` |
| 已无Pod，卷仍挂在另一节点 | `… Volume is already exclusively attached to one node and can't be attached to another` | `… Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node` |

第三种情形的后半句改成了“waiting on detach…”。旧文案说的是结果（“挂不上”），新文案说的是当前状态（“等解挂”）。

文案变化会直接打到日志、告警和自动化。任何用正则匹配Kubernetes事件文本（`Multi-Attach error for volume`）的告警规则，在1.36.4、1.35.9、1.37上都会失效。公开issue里就有例子：Longhorn #14182报告其清理强删Pod遗留`VolumeAttachment`的逻辑，只在事件同时包含`Multi-Attach error`和旧Pod名时才生效；文案改了以后找不到该Pod，清理不触发，只能等6分钟的强制解挂。升级前后，先把依赖事件文本的规则和脚本搜一遍。

### 2.4 诊断流程——按两种文案分开看

同样是`FailedAttachVolume`，“还有Pod在用”和“只是在等解挂”的应对正好相反：前者要改工作负载，后者要查节点和kubelet。

```mermaid
flowchart TD
  E["Pod ContainerCreating<br/>FailedAttachVolume事件"] --> M{"消息后半段"}
  M -->|"already used by pod(s) X"| P["X仍在其他节点<br/>滚动更新重叠<br/>共享RWO"]
  M -->|"already exclusively attached"| D["在旧节点等待解挂<br/>kubelet · unmount<br/>检查节点状态"]
  P --> F1["等X退出 · 改用RWOP<br/>Deployment用Recreate<br/>或单副本"]
  D --> H{"旧节点还活着吗"}
  H -->|"是"| F2["等待正常退出与解挂<br/>不要手动删除<br/>VolumeAttachment"]
  H -->|"否"| F3["确认已断电<br/>out-of-service taint<br/>6分钟强制解挂<br/>或taint立即解挂"]
```

诊断从事件和`VolumeAttachment`开始。`VolumeAttachment`是集群级对象（不带`-n`），看`spec.attacher`、`spec.nodeName`、`spec.source.persistentVolumeName`，以及`status.attached`、`status.attachError`、`status.detachError`。

```bash
kubectl get events -A --field-selector reason=FailedAttachVolume \
  --sort-by=.lastTimestamp | tail -20

kubectl get volumeattachment -o custom-columns=\
'NAME:.metadata.name,ATTACHER:.spec.attacher,PV:.spec.source.persistentVolumeName,\
NODE:.spec.nodeName,ATTACHED:.status.attached,DETACH_ERR:.status.detachError.message'
```

`status.attached: true`却带`detachError`，或者删除时被finalizer（`external-attacher/<driver>`）拖住，就是典型的“等待解挂”。注意`attached: true`并不代表节点侧挂载成功：`VolumeAttachment`只记录控制器侧挂载的意图和结果。

### 2.5 节点宕机时——6分钟强制解挂与out-of-service taint

官方文档写明：**如果Pod删除在6分钟内没有成功，且此时节点处于不健康状态，Kubernetes会强制解挂卷**。此时CSI规范要求的顺序（`NodeUnstageVolume`、`NodeUnpublishVolume`都成功之后才调用`ControllerUnpublishVolume`）可能没被遵守，节点上仍在写的负载可能损坏数据。所以`Waiting for detach`拖得久，通常是在保护数据。

有两个选择。

- **关闭超时强制解挂，改走非正常关机流程**：给kube-controller-manager设置`--disable-force-detach-on-timeout=true`。节点宕机时按文档的非正常节点关机（Non-graceful node shutdown，1.28 GA）流程处理。确认节点是**关机或断电**（而不是正在重启）之后再打taint：

  ```bash
  kubectl taint nodes ip-10-0-3-17 node.kubernetes.io/out-of-service=nodeshutdown:NoExecute
  ```

  没有对应toleration的Pod会被强制删除，这些Pod的卷立即解挂。节点恢复、Pod迁到别的节点后，自行移除taint。打错节点会强删仍在运行的Pod，所以务必先确认状态。

- **保留默认（6分钟后强制解挂）**：节点确定已死，且希望卷马上在别的节点可用，就等。强制解挂的原因可以从`attachdetach_controller_forced_detaches`指标的reason标签区分（`out-of-service` taint或timeout）。

绝对不要为了“让Pod快点起来”去删活节点或状态不明节点上的`VolumeAttachment`。删掉对象，存储后端上的挂载可能仍然存在，于是两个节点同时写同一块卷。只有节点已被确认fencing（断电、网络隔离）并且有证据表明存储侧也清理了旧挂载时，才手工处理。Pod终止顺序与时间预算见[Graceful Shutdown实战设计](/zh/posts/graceful-shutdown-design/)，节点状态与资源见[Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)。

## 3. StatefulSet与PVC生命周期——模板、保留策略、更新策略

### 3.1 `volumeClaimTemplates`与PVC命名规则

StatefulSet会为`spec.volumeClaimTemplates`中的每个模板、按Pod序号各创建一个PVC，命名为`<模板名>-<StatefulSet名>-<序号>`：名为`db`的StatefulSet有一个`data`模板，就会生成`data-db-0`、`data-db-1`、`data-db-2`。放多个模板（`data`、`wal`）则每个Pod有两个PVC。与`volumes`同名的项相比，`volumeClaimTemplates`优先。

关键限制是**`volumeClaimTemplates`在StatefulSet创建后不可变**。改模板去调容量、StorageClass或访问模式会被API服务器拒绝：

```
The StatefulSet "db" is invalid: spec: Forbidden: updates to statefulset spec for
fields other than 'replicas', 'ordinals', 'template', 'updateStrategy',
'revisionHistoryLimit', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds'
are forbidden
```

因此已有卷的扩容要逐个patch PVC（4.1节），不能改模板。如果新序号也要用放大后的容量，就把所有PVC都patch完，再用`kubectl delete statefulset db --cascade=orphan`只删StatefulSet（Pod和PVC保留），然后用改好的模板重建。需要这种操作的变化在GitOps里尤其容易卡住：像[GitOps与Argo CD实战设计](/zh/posts/gitops-argocd-production-design/)那样直接应用清单的结构，要把模板变更与PVC patch拆开并定好顺序。

### 3.2 `persistentVolumeClaimRetentionPolicy`——谁来删PVC

`StatefulSetAutoDeletePVC`在1.23为Alpha、1.27为Beta，**自1.32起Stable**（默认开启）。`spec.persistentVolumeClaimRetentionPolicy`有两项，默认都是`Retain`。

| 策略 | `Retain`（默认） | `Delete` |
|---|---|---|
| `whenDeleted` | 删除StatefulSet时PVC保留 | 删除StatefulSet时，该模板的PVC在Pod终止后被删除 |
| `whenScaled` | 缩容时PVC保留 | 只删除序号不小于`replicas`的Pod所对应的PVC，且在Pod终止后 |

其机制是ownerReference：StatefulSet控制器给PVC加ownerReference，垃圾回收器在Pod终止后才删PVC，保证Pod先干净地unmount，再删PVC、PV和后端。`whenDeleted: Delete`会给所有PVC加上指向StatefulSet实例的ownerReference；`whenScaled: Delete`则先让被驱逐（condemned）的Pod成为其PVC的owner，再删除Pod。

文档警告的陷阱是**控制器宕机期间强删被驱逐的Pod**：若在控制器设置好ownerReference之前Pod被强删，仍在用卷的Pod对应的PVC可能已经可被GC。文档建议等控制器恢复并校验ownerReference，做不到时由运维人员检查PVC的ownerReference。

另外，保留策略与PV回收策略是两回事。动态置备PV的`reclaimPolicy`默认是`Delete`，`whenDeleted: Delete`加StorageClass `reclaimPolicy: Delete`，删除StatefulSet的瞬间PVC→PV→EBS卷全都没了。对“StatefulSet可以重部署、数据必须保留”的数据库，通常这样写：

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Retain
```

`whenScaled: Delete`只用于每个序号都不带数据的临时worker或队列消费者，并且仍要确认有备份快照或`Retain`的PV策略。

### 3.3 `maxUnavailable`、`partition`、`podManagementPolicy`

`spec.updateStrategy.rollingUpdate.maxUnavailable`是滚动更新中允许同时不可用的Pod数，可用整数或百分比，不能为0，默认1。它只作用于**更新范围**（序号`partition`到`replicas−1`），百分比按该范围（`replicas − partition`）计算，而不是全部副本。一定要记住它的默认值随版本折过一次。

| Kubernetes | 功能门 | 默认 |
|---|---|---|
| 1.24 – 1.34 | Alpha | `false` |
| 1.35.0 – 1.35.3 | Beta | `true` |
| 1.35.4 – 1.36 | Beta（回退） | `false` |
| 1.37 – 1.38 | Beta | `true` |

同一功能在1.35.0默认开启、1.35.4又默认关闭，所以1.35.4–1.36的集群里设置`maxUnavailable`在显式打开功能门之前不会生效。`partition`大于`replicas`时改模板不会更新任何Pod；序号小于`partition`的Pod即使被删也会用旧版本重建。它可用于金丝雀和分阶段发布。

`maxUnavailable`的效果取决于`podManagementPolicy`。`OrderedReady`（默认）逐个创建Pod并等Ready，因此调大`maxUnavailable`仍保留“上一个Ready才轮到下一个”的顺序，效果有限；`Parallel`允许同时终止和创建多达`maxUnavailable`个Pod（“bursting”），但Ready顺序可能错乱，不适合要求严格顺序的应用。写百分比时，API参考说向下取整、概念页说向上取整，生产上写整数更稳妥。

### 3.4 `Recreate`策略（1.38 Beta）与卡住的发布

1.37以Alpha（默认关）引入的`StatefulSetRecreateStrategy`在**1.38升为Beta并默认开启**。设置`spec.updateStrategy.type: Recreate`后，控制器一次性删除所有Pod，等全部终止，再按`podManagementPolicy`创建新Pod（`OrderedReady`按序号升序逐个、等Ready；`Parallel`一次全部）。新旧版本没有并行运行的时刻，**以停机换干净切换**，适合磁盘格式不兼容或必须独占资源的应用；它只删Pod，不删PVC。要关闭需在kube-controller-manager与kube-apiserver两侧把功能门设为false。

`RollingUpdate` + `OrderedReady`的老问题也要记住：模板改错（镜像或配置）导致Pod永不成Ready，控制器就不会往下走；把模板改回去也没用，因为文档说的已知问题，控制器会一直等那个坏Pod，直到你手工删除。此时删除故障Pod让顺序重新转动，1.38+则可以把`Recreate`作为选项。

### 3.5 PVC的`Unused` condition——找出闲置卷

`PersistentVolumeClaimUnusedSinceTime`（KEP-5541）在1.36为Alpha、**1.37为Beta（默认开启）**。PVC保护控制器会给每个PVC加上`Unused` condition：

| 状态 | reason | 含义 |
|---|---|---|
| `Unused=True` | `NoPodsUsingPVC` | 没有非终止（non-terminal）Pod引用该PVC；`lastTransitionTime`是变成闲置的时刻 |
| `Unused=False` | `PodUsingPVC` | 至少有一个非终止Pod在引用；`lastTransitionTime`是开始使用的时刻 |

细节很实用：已终止的Pod（`Succeeded`、`Failed`）不算使用，但**Pending的Pod（包括调度不上的Pod）算使用**——只要有意图就算。多个Pod引用时，只有最后一个非终止Pod消失后才变成`True`；带`deletionTimestamp`的删除中PVC不会更新。另外，由于控制器处理延迟或功能在PVC闲置后才启用，记录时长可能短于实际闲置时间。

```bash
kubectl get pvc -A -o custom-columns=\
'NS:.metadata.namespace,NAME:.metadata.name,UNUSED:.status.conditions[?(@.type=="Unused")].status,SINCE:.status.conditions[?(@.type=="Unused")].lastTransitionTime'
```

`UNUSED=True`且`SINCE`超过30天的PVC，在自有备份和人工确认后清理，就可以替代那些交叉比对Pod来找孤儿PVC的定时任务和脚本。

### 3.6 StatefulSet示例

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
  namespace: prod
spec:
  serviceName: db
  replicas: 3
  podManagementPolicy: OrderedReady
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      partition: 0
      maxUnavailable: 1
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Retain
  selector:
    matchLabels:
      app: db
  template:
    metadata:
      labels:
        app: db
    spec:
      containers:
        - name: postgres
          image: postgres:18
          volumeMounts:
            - name: data
              mountPath: /var/lib/postgresql/data
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOnce"]
        storageClassName: gp3-retain
        resources:
          requests:
            storage: 100Gi
```

数据库StatefulSet的复制与故障转移设计见[PostgreSQL HA·Patroni复制与故障转移](/zh/posts/postgresql-ha-patroni-replication-failover-design/)，序号伸缩时的自动扩缩容见[Kubernetes自动扩缩容（HPA·KEDA·Karpenter）实战设计](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)。

## 4. 在线扩容与VolumeAttributesClass——基于EBS CSI v1.70.0

### 4.1 在线卷扩容

CSI卷扩容自1.24起为稳定功能并默认启用，条件只有StorageClass的`allowVolumeExpansion: true`。把PVC的`spec.resources.requests.storage`改大，就会扩容已有卷，**不会创建新PV**。直接改PV的`capacity`反而坏事：PV容量与PVC请求一致时，控制器会认为“已经扩过了”而不再调整。

文档明确的规则：

- **不支持缩容。** PVC不能改到比当前更小。
- **带文件系统的卷只支持XFS、Ext3、Ext4**。文件系统扩容发生在Pod启动时；支持在线扩容的文件系统可在运行时进行。使用中的PVC不必重建Pod，但未被使用的PVC要等使用它的Pod启动后才完成扩容。
- **失败后重试**：驱动因值过大拒绝后会持续重试；此时可以改成比上次请求小、但**仍大于当前`.status.capacity`**的值再试。
- **状态**：`.status.allocatedResourceStatuses`的`storage`键会是`ControllerResizeInProgress`、`ControllerResizeFailed`、`NodeResizePending`、`NodeResizeInProgress`或`NodeResizeFailed`之一。`NodeResizePending`表示控制器侧已完成、节点侧文件系统扩容待做，由kubelet在Pod挂载该卷时处理。

`RecoverVolumeExpansionFailure`（用更小值重试失败扩容）在1.34 GA并locked，**1.38移除了功能门**。升级前不从`--feature-gates`删掉这个名字，组件会因`unrecognized feature gate`起不来；功能本身仍在。

```bash
kubectl patch pvc data-db-0 -n prod \
  -p '{"spec":{"resources":{"requests":{"storage":"150Gi"}}}}'

kubectl get pvc data-db-0 -n prod -o jsonpath=\
'{.status.capacity.storage}{"\t"}{.status.allocatedResourceStatuses}{"\n"}'
```

### 4.2 VolumeAttributesClass——把卷性能属性变成“类”

容量只能变大，但生产中还想改IOPS、吞吐和卷类型。过去EBS CSI靠`volume-modifier-for-k8s`侧车监听PVC的**annotation**（`ebs.csi.aws.com/volumeType`、`ebs.csi.aws.com/iops`等）；现在的标准是Kubernetes原生API **`VolumeAttributesClass`（VAC）**。

VAC是`storage.k8s.io/v1`的集群级对象。历程：Alpha 1.29 → Beta 1.31 → **GA 1.34** → **自1.36 locked**（删除功能门的目标是1.39，PR #145111）。`storage.k8s.io/v1alpha1`在1.35停止提供，`v1beta1`在1.37被删除，所以1.37及以上只用`storage.k8s.io/v1`。

- VAC有`driverName`和`parameters`（最多512个参数，键值合计不超过256 KiB），而且**类的`parameters`创建后不可变**。值不同就新建一个VAC，改PVC指向的类**名**。
- PVC有`spec.volumeAttributesClassName`，随时可改；空字符串或nil表示没有VAC。
- CSI驱动必须实现`MODIFY_VOLUME`能力，由`external-resizer`承担修改控制器（csi-resizer v2.3.0、csi-provisioner v6.4.0默认启用VAC）。

修改状态从PVC的`status`读取，分清三个字段是关键：

| 字段 | 含义 |
|---|---|
| `.spec.volumeAttributesClassName` | 用户期望的目标VAC |
| `.status.currentVolumeAttributesClassName` | 最后**应用完成**的VAC |
| `.status.modifyVolumeStatus.status` | `Pending`（条件未满足，例如VAC不存在）、`InProgress`、`Infeasible`（被驱动拒绝） |
| `.status.modifyVolumeStatus.targetVolumeAttributesClassName` | 当前正在reconcile的VAC |

成功后，external-resizer先把PV的`.spec.volumeAttributesClassName`更新，再把PVC的`currentVolumeAttributesClassName`改为新值并清空`modifyVolumeStatus`。`Infeasible`表示驱动认为请求非法：指定有效的VAC，或把`spec.volumeAttributesClassName`改回旧值以取消修改。

EBS CSI的VAC参数是`type`、`iops`、`throughput`、`trimOnAttach`以及标签（`tagSpecification_1`…）。VAC参数优先于StorageClass中同名参数；**PVC一旦绑定VAC，旧的annotation方式修改会被忽略并阻止**。

```yaml
apiVersion: storage.k8s.io/v1
kind: VolumeAttributesClass
metadata:
  name: gp3-6000
driverName: ebs.csi.aws.com
parameters:
  type: gp3
  iops: "6000"
  throughput: "250"
---
apiVersion: storage.k8s.io/v1
kind: VolumeAttributesClass
metadata:
  name: gp3-12000
driverName: ebs.csi.aws.com
parameters:
  type: gp3
  iops: "12000"
  throughput: "500"
```

```bash
kubectl patch pvc data-db-0 -n prod --type=json \
  -p '[{"op":"replace","path":"/spec/volumeAttributesClassName","value":"gp3-6000"}]'

kubectl get pvc data-db-0 -n prod -o jsonpath=\
'{.spec.volumeAttributesClassName}{"\t"}{.status.currentVolumeAttributesClassName}{"\t"}{.status.modifyVolumeStatus}{"\n"}'
```

### 4.3 修改路径与卡点

```mermaid
flowchart TD
  PATCH["patch PVC<br/>容量↑或修改VAC"] --> RES["external-resizer"]
  RES --> CHECK{"驱动响应"}
  CHECK -->|"VAC不存在"| PEND["modifyVolumeStatus<br/>Pending"]
  CHECK -->|"拒绝"| INF["Infeasible<br/>改回旧VAC即取消"]
  CHECK -->|"接受"| PROG["InProgress<br/>调用ModifyVolume RPC"]
  PROG -->|"完成"| DONE["更新PVC status<br/>更新PV spec<br/>清空modifyVolumeStatus"]
  PROG -->|"需扩文件系统"| NODE["NodeResizePending<br/>NodeResizeInProgress<br/>挂载时 xfs_growfs · resize2fs"]
  NODE --> DONE
```

容易忽略的一点：**不要把扩容和VAC修改分成两次，而要合成一个patch。** EBS对同一卷要求上一次修改达到`completed`才能开始下一次，且次数有上限（4.4节）。分两次patch既用掉两个名额，又多等一轮。AWS博客也给出了把容量增大与VAC变更放在同一个JSON patch里的例子。

```bash
kubectl patch pvc data-db-0 -n prod --type=json -p '[
  {"op":"replace","path":"/spec/volumeAttributesClassName","value":"gp3-12000"},
  {"op":"replace","path":"/spec/resources/requests/storage","value":"200Gi"}
]'
```

### 4.4 EBS CSI v1.70.0、`gp3`、`volume-modifier-for-k8s` EOL与修改上限

**AWS EBS CSI Driver v1.70.0**（2026-12-12，Helm chart 2.70.0）升级说明中最重要的是`volume-modifier-for-k8s`进入生命周期终点。

- `awslabs/volume-modifier-for-k8s`已被原生`VolumeAttributesClass`取代并弃用，**2027-01-31之后不再支持**（安全和缺陷修复也只到那一天）。再下一个版本会从Helm chart中彻底移除。
- 当`controller.volumeModificationFeature.enabled=true`时，**chart渲染会失败**；要临时恢复，需同时设置`controller.volumeModificationFeature.acknowledgeDeprecation=true`。v1.70.0的`values.yaml`里`volumeModificationFeature.enabled`默认是`false`。
- 其他变更：修复Windows节点在csi-proxy v1.3.0及以上时卷操作失败（#3138）、调整慢速attach/detach期间的状态轮询（#3154）、收紧容器权限（#3130）、移除Helm参数`node.probeDirVolume`。侧车升级为`volume-modifier-for-k8s` v0.10.0-eksbuild.1、`csi-attacher` v4.13.1-eksbuild.1、`livenessprobe` v2.20.1-eksbuild.1。

迁移方式就是把PVC annotation换成VAC并关掉侧车。

| 项目 | `volume-modifier-for-k8s`（即将结束） | `VolumeAttributesClass`（现行） |
|---|---|---|
| 请求位置 | PVC annotation（`ebs.csi.aws.com/iops`等） | PVC `.spec.volumeAttributesClassName` → VAC对象 |
| 复用与版本管理 | 每个PVC重复写annotation字符串 | 用VAC名称在Git中做版本管理 |
| 审计与权限 | 能编辑PVC的人都可以 | 用RBAC单独管理VAC |
| 标签修改 | 不支持 | 支持（`tagSpecification_N`，纯标签修改不调用ModifyVolume API，不受次数上限影响） |
| 后续支持 | 2027-01-31结束 | GA（1.34）、locked（1.36） |

**`gp3`默认值**：EBS CSI省略`type`时创建`gp3`（自v0.8.0）。按AWS文档，`gp3`无论卷多大都包含**3,000 IOPS与125 MiB/s**，且每GiB比`gp2`便宜20%（例如`$0.08/GiB-month`对`$0.10`）。额外性能另收费，最高80,000 IOPS（500 IOPS/GiB，160 GiB达到上限）与2,000 MiB/s（每个预置IOPS 0.25 MiB/s，8,000 IOPS且16 GiB以上），容量1 GiB–64 TiB（Outposts为16,000 IOPS、1,000 MiB/s、16 TiB）。驱动的参数表在2026年还列出了`gp3a`（General Purpose Adaptive SSD）和`io2a`，使用新卷类型的团队要把StorageClass与VAC的`type`和驱动文档对齐。

**EBS修改上限**（2026-01-15变更）：原先固定6小时的冷却时间取消，改为**滚动24小时内每卷最多4次**。条件有两个：①上一次修改达到`completed`才能开始下一次；②卷处于`in-use`或`available`。超限时返回`VolumeModificationRateExceeded`，并给出下次允许修改的时间。修改是best-effort，耗时从几分钟到几小时不等（1 TiB卷通常最长6小时）。扩容在进入`optimizing`（通常几秒）时生效，性能则要等`completed`。因此要在流量高峰前提前发起，并一次请求到位，避免分多步小改。

## 5. VolumeSnapshot与VolumeGroupSnapshot——备份与恢复

### 5.1 组件与版本

VolumeSnapshot系列不是核心API，而是**CRD**（`snapshot.storage.k8s.io/v1`），并且只支持CSI驱动。`VolumeSnapshot`（请求）、`VolumeSnapshotContent`（真实快照句柄）、`VolumeSnapshotClass`（驱动、`deletionPolicy`、参数）三者与PV/PVC结构一一对应。控制面的snapshot-controller管理`VolumeSnapshot`↔`VolumeSnapshotContent`的绑定与创建，驱动旁的`csi-snapshotter`侧车调用`CreateSnapshot`、`DeleteSnapshot`。validation webhook由发行版安装。

VolumeSnapshot v1自1.20起GA。一次为多个PVC打快照的`VolumeGroupSnapshot`经历Alpha 1.27 → Beta 1.32 → Beta 1.34 → **1.36 GA**，API为`groupsnapshot.storage.k8s.io/v1`。

**external-snapshotter v8.7.1**（2026-11-23）是最新版本：v8.7.1用Go 1.26.11构建以修复CVE-2026-97054与CVE-2026-111943（#1534）；v8.7.0（2026-10-13）打开了`VolumeGroupSnapshot`功能门（8.7.1的`features.go`中`CSIVolumeGroupSnapshot`为`GA`、默认`true`）。支持范围为Kubernetes 1.25+、CSI spec 1.0–1.13。v8.6.0把VolumeGroupSnapshot API升到v1，8.7.1同时提供v1与v1beta1、v1beta2。集群里没有组快照CRD时，snapshot-controller与csi-snapshotter**只打警告**、关闭该进程的组快照支持后照常启动（不是致命错误）；要消除警告可传`--feature-gates=CSIVolumeGroupSnapshot=false`。组快照校验已迁到CEL，validation webhook只剩`VolumeGroupSnapshotClass`“每驱动一个默认类”的检查，并将在下个版本移除。

### 5.2 创建与恢复VolumeSnapshot

`VolumeSnapshotClass`创建后**不可更新**，`deletionPolicy`必填（没有默认值）。动态快照继承类的`deletionPolicy`：`Delete`时删除`VolumeSnapshot`会连同`VolumeSnapshotContent`和存储上的真实快照一起删除；`Retain`则两者都保留，等人工回收。需要长期保留的备份应单独建一个`Retain`类。默认类用`snapshot.storage.kubernetes.io/is-default-class: "true"`标注，且**每个驱动只能有一个**（同一驱动有两个默认类会导致创建快照失败）。

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotClass
metadata:
  name: ebs-snap-retain
  annotations:
    snapshot.storage.kubernetes.io/is-default-class: "true"
driver: ebs.csi.aws.com
deletionPolicy: Retain
---
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: data-db-0-20261227
  namespace: prod
spec:
  volumeSnapshotClassName: ebs-snap-retain
  source:
    persistentVolumeClaimName: data-db-0
```

快照进行期间，源PVC作为“快照源正在使用”受保护：即使删除PVC，也要等快照`readyToUse`或中止后才真正删除。

```mermaid
sequenceDiagram
  participant U as 用户
  participant SC as snapshot-controller
  participant SN as csi-snapshotter
  participant EP as external-provisioner
  participant EBS as EBS CSI
  U->>SC: 创建VolumeSnapshot
  SC->>SN: 创建VolumeSnapshotContent
  SN->>EBS: CreateSnapshot
  EBS-->>SN: snapshot_id · size_bytes
  SN-->>SC: restoreSize · readyToUse=true
  Note over U,EBS: 恢复由新PVC的dataSource发起
  U->>EP: 创建PVC · dataSource指向VolumeSnapshot
  EP->>EBS: CreateVolume · 以快照为源
  EBS-->>EP: 新卷创建完成
```

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-db-0-restored
  namespace: prod
spec:
  storageClassName: gp3-retain
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 100Gi
  dataSource:
    name: data-db-0-20261227
    kind: VolumeSnapshot
    apiGroup: snapshot.storage.k8s.io
```

恢复时最常见的错误是大小。API定义规定，设置了`VolumeSnapshot.status.restoreSize`时，恢复卷的大小**不得小于**它（否则失败）。先看`kubectl get volumesnapshot -o wide`的`RESTORESIZE`，不要请求比原来更小的PVC。EBS CSI的`VolumeSnapshotClass`参数有`fastSnapshotRestoreAvailabilityZones`（Fast Snapshot Restore）、`lockMode`（governance/compliance）、`lockDuration`、`lockExpirationDate`、`lockCoolOffPeriod`（EBS Snapshot Lock）以及`outpostArn`。FSR或锁API调用失败时，驱动会把请求判为失败并删除快照。防勒索的实务做法是使用锁定类（`governance`，或设定周期的`compliance`——合规模式在冷却期结束前无法删除）。

### 5.3 VolumeGroupSnapshot——多个PVC的同一时刻

卷有多个的应用（数据、日志、WAL）若逐个PVC打快照，时间点会错开，恢复后一致性被破坏。`VolumeGroupSnapshot`用标签选择器圈定一组PVC，由存储在同一时刻拍下组快照，并为每个PVC生成一个子`VolumeSnapshot`。这种快照是**crash-consistent，而不是application-consistent**：它让应用不必停写（quiesce）也能拿到一致时点，但数据库仍需结合WAL归档与PITR（[PostgreSQL备份·PITR·DR设计](/zh/posts/postgresql-backup-pitr-dr-design/)）。

```bash
kubectl label pvc data-db-0 -n prod group=db
kubectl label pvc wal-db-0 -n prod group=db
```

```yaml
apiVersion: groupsnapshot.storage.k8s.io/v1
kind: VolumeGroupSnapshotClass
metadata:
  name: csi-group-snap
driver: example.csi.k8s.io
deletionPolicy: Retain
---
apiVersion: groupsnapshot.storage.k8s.io/v1
kind: VolumeGroupSnapshot
metadata:
  name: db-group-20261227
  namespace: prod
spec:
  volumeGroupSnapshotClassName: csi-group-snap
  source:
    selector:
      matchLabels:
        group: db
```

恢复没有单独的“整组恢复”API，而是把该组产生的子`VolumeSnapshot`分别填进各PVC的`dataSource`逐个恢复。

```bash
kubectl get volumegroupsnapshot -n prod
kubectl get volumesnapshot -n prod -o jsonpath=\
'{range .items[?(@.metadata.ownerReferences[0].name=="db-group-20261227")]}{.metadata.name}{"\n"}{end}'
```

能否使用取决于驱动：CSI驱动需实现GroupController服务（`CreateVolumeGroupSnapshot`、`DeleteVolumeGroupSnapshot`、`GetVolumeGroupSnapshot`，能力`CREATE_DELETE_GET_VOLUME_GROUP_SNAPSHOT`）。**截至2026年12月，AWS EBS CSI仍未实现组快照**（aws-ebs-csi-driver issue #2350，frozen）；维护者表示受AWS `CreateSnapshots` API 结构所限，难以按CSI规范实现。Ceph RBD、CephFS等驱动支持；在EBS上则用普通`VolumeSnapshot`配合应用停写或PITR来保证一致性。

### 5.4 快照运维常见问题

| 症状 | 原因 | 处理 |
|---|---|---|
| `VolumeSnapshot`停在`READYTOUSE=false` | 缺快照CRD、snapshot-controller或csi-snapshotter，RBAC不足，驱动不支持 | 看`kubectl describe volumesnapshot`、controller与sidecar日志、CRD是否存在 |
| 没有选中默认类 | 没有与PVC的StorageClass驱动匹配的默认`VolumeSnapshotClass` | 每驱动设一个默认类 |
| 因多个默认类失败 | 同一驱动有多个`is-default-class=true` | 只保留一个 |
| 恢复的PVC一直Pending | PVC小于`restoreSize`，StorageClass或访问模式不一致 | 容量至少为`restoreSize`，用同一驱动 |
| 删了`VolumeSnapshot`快照还在 | 类是`deletionPolicy: Retain` | 正常行为，手动清理`VolumeSnapshotContent` |
| 组快照没有创建 | 缺组快照CRD，驱动未实现GroupController（如EBS） | 安装CRD、确认驱动支持。EBS用单卷快照＋PITR替代 |

## 6. 诊断手册与12项检查清单

### 6.1 按症状先敲的命令

| 症状 | 命令 | 看什么 |
|---|---|---|
| PVC `Pending` | `kubectl describe pvc <pvc> -n <ns>` | `waiting for first consumer`、事件、`storageClassName`、`volumeAttributesClassName` |
| Pod `FailedScheduling` | `kubectl describe pod <pod> -n <ns>` | RWOP冲突文案、拓扑或`allowedTopologies`不匹配 |
| Pod长时间`ContainerCreating` | `kubectl get events -A --field-selector reason=FailedAttachVolume` | 按`Waiting for detach`后的两种后缀区分 |
| attach/detach状态 | `kubectl get volumeattachment`、`kubectl describe volumeattachment <name>` | `ATTACHED`、`attachError`、`detachError`、finalizer |
| 节点挂载上限 | `kubectl get csinode <node> -o yaml` | `.spec.drivers[*].allocatable.count` |
| CSI驱动设置 | `kubectl get csidriver -o wide` | `ATTACHREQUIRED`（默认true）、`FSGROUP`、`PODINFOONMOUNT` |
| 扩容不结束 | `kubectl get pvc <pvc> -o jsonpath='{.status.allocatedResourceStatuses}'` | `ControllerResizeFailed`、`NodeResizePending`、`allowVolumeExpansion` |
| VAC未生效 | `kubectl get pvc <pvc> -o jsonpath='{.status.modifyVolumeStatus}'`、`kubectl get volumeattributesclass` | `Pending`、`Infeasible`、`InProgress`，目标VAC是否存在 |
| 查找闲置PVC | 3.5节的`Unused` condition查询 | `status`、`lastTransitionTime` |
| 快照状态 | `kubectl get volumesnapshot -n <ns>`、`kubectl describe volumesnapshot` | `READYTOUSE`、`RESTORESIZE`、事件 |
| 组快照 | `kubectl get volumegroupsnapshot -n <ns>` | `READYTOUSE`、子快照、事件 |
| 清理宕机节点 | `kubectl get node <node> -o jsonpath='{.spec.taints}'` | 是否有`node.kubernetes.io/out-of-service`、实际电源状态 |

### 6.2 症状、原因与处理

| 症状或事件 | 常见原因 | 处理 |
|---|---|---|
| `PVC Pending`，`waiting for first consumer to be created before binding` | `WaitForFirstConsumer`但没有Pod，或Pod用`nodeName`绕过调度器 | 通过正常调度器创建Pod，使用`nodeSelector` |
| `FailedScheduling … ReadWriteOncePod access mode` | 集群里另有Pod在用同一个RWOP PVC | 找到并清理那个Pod（包括终止中的）。新Pod不会被调度 |
| `Waiting for detach … already used by pod(s) X` | 滚动更新重叠，或Deployment多副本共享RWO | 等X退出。单一写入者改用RWOP，Deployment用`Recreate`或单副本 |
| `Waiting for detach … already exclusively attached to one node` | 旧Pod已消失但旧节点unmount或detach未完成 | 检查节点kubelet与挂载。活着就等，已断电则打taint |
| 节点故障后Pod长时间`Terminating`、`ContainerCreating` | 节点kubelet无响应、`VolumeAttachment`残留 | 确认节点断电后加`out-of-service` taint，恢复后移除 |
| PVC删除卡在`Terminating` | `kubernetes.io/pvc-protection` finalizer，仍有Pod使用 | 找出并移除使用它的Pod。强删finalizer是最后手段 |
| 扩容`ControllerResizeFailed` | 驱动上限或容量超限、文件系统不支持 | 排除原因后用大于当前`status.capacity`的值重试。不能缩容 |
| `modifyVolumeStatus: Pending` | 指定的VAC不存在 | 创建VAC或改正名字 |
| `modifyVolumeStatus: Infeasible` | 驱动拒绝了参数 | 改用有效的VAC，或把spec改回旧VAC以取消 |
| EBS报`VolumeModificationRateExceeded` | 24小时内已修改4次，或上一次还没完成 | 按错误给出的时间等待。容量和IOPS一次请求 |
| StatefulSet发布卡住 | 新模板Pod一直不成Ready，`OrderedReady`在等 | 删除故障Pod触发回滚；1.38+可考虑`Recreate` |
| 缩容后PVC还在 | `whenScaled`默认`Retain` | 有意保留就不动。改为`Delete`前检查PV `reclaimPolicy`与快照 |

### 6.3 12项检查清单

1. **绑定模式**：有AZ等拓扑约束的CSI设置`volumeBindingMode: WaitForFirstConsumer`；只在必要时缩窄`allowedTopologies`；不在Pod上写`nodeName`。
2. **访问模式**：单写者数据用`ReadWriteOncePod`在调度阶段拦住；不让不同节点的多个副本共享一个RWO PVC；需要共享文件就用EFS等RWX CSI。
3. **保留策略**：StatefulSet `persistentVolumeClaimRetentionPolicy`默认`Retain`。使用`Delete`前同时设计PV `reclaimPolicy`与备份，并了解控制器宕机期间强删的风险。
4. **更新策略**：记住`maxUnavailable`在1.35.4–1.36默认关闭；结合`podManagementPolicy`使用，并用`partition`做金丝雀。1.38+的`Recreate`要在可接受停机时选用。
5. **模板不可变**：`volumeClaimTemplates`改不了。已有PVC逐个patch；要让新序号也生效，就用`--cascade=orphan`只重建StatefulSet。
6. **在线扩容**：`allowVolumeExpansion: true`，文件系统ext4/xfs/ext3；监控`allocatedResourceStatuses`，不要手改PV容量。升级1.38前删掉`RecoverVolumeExpansionFailure`门。
7. **VolumeAttributesClass**：类参数不可变，用VAC名称做版本（`gp3-3000`、`gp3-6000`）；只改PVC `spec.volumeAttributesClassName`并观察`modifyVolumeStatus`；容量与性能变更合为一个patch。
8. **EBS CSI v1.70.0**：`controller.volumeModificationFeature.enabled`默认`false`，为`true`时chart渲染失败（用`acknowledgeDeprecation=true`临时缓解）。`volume-modifier-for-k8s`于2027-01-31结束，迁移到VAC并关闭annotation修改。
9. **`gp3`成本与上限**：默认3,000 IOPS、125 MiB/s，每GiB比`gp2`便宜20%。了解500 IOPS/GiB与0.25 MiB/s每IOPS的约束以及24小时4次修改上限，在高峰前提前修改。
10. **快照基础**：安装snapshot-controller、csi-snapshotter与CRD；每驱动一个默认`VolumeSnapshotClass`；长期备份用`deletionPolicy: Retain`；恢复PVC不小于`restoreSize`。定期演练恢复并考虑EBS Snapshot Lock。
11. **组快照**：`VolumeGroupSnapshot` v1（1.36 GA）配external-snapshotter v8.7.1；确认驱动实现GroupController（EBS不支持）。它是crash-consistent，数据库要配合quiesce或PITR。
12. **可观测与升级**：把事件文案规则从只匹配`Multi-Attach error`改为同时包含`Waiting for detach`（1.37、1.36.4+、1.35.9+）。用`Unused` condition（1.37 Beta）找孤儿PVC，并为未解挂的`VolumeAttachment`、残留的`modifyVolumeStatus`、快照年龄设告警。告警规则见[SLO与Burn Rate告警设计](/zh/posts/slo-alerting-burn-rate-alertmanager-design/)，指标与日志见[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)。

存储故障大多不是“Kubernetes出毛病了”，而是“不知道绑定、attach、detach、扩容中的哪一步在等什么”。掌握PVC、PV、`VolumeAttachment`与事件的标准字段，以及1.37、1.38中改变的文案和默认值，定位根因的时间会大幅缩短。
