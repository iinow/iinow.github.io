---
layout: post
title: "Kubernetes Storage, PVC & StatefulSet in Production — WaitForFirstConsumer, Multi-Attach, VolumeAttributesClass, and CSI Snapshots"
summary: "PV/PVC/CSI binding, WaitForFirstConsumer, Multi-Attach and 'Waiting for detach', StatefulSet PVC lifecycle, VolumeAttributesClass, CSI snapshots on K8s 1.38."
image: /img/og/kubernetes-storage-pvc-statefulset-csi-design-en.png
image_alt: "Kubernetes Storage, PVC & StatefulSet in Production — WaitForFirstConsumer, Multi-Attach, VolumeAttributesClass, and CSI Snapshots"
category: Dev
lang: en
ref: kubernetes-storage-pvc-statefulset-csi-design
permalink: /en/posts/kubernetes-storage-pvc-statefulset-csi-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>1.38.0</dd></div>
  <div><dt>EBS CSI</dt><dd class="long">v1.70.0</dd></div>
  <div><dt>Snapshots</dt><dd class="long">v8.7.1</dd></div>
  <div><dt>Volume attrs</dt><dd class="long">GA 1.36</dd></div>
</dl>

When you run `kubectl apply -f pvc.yaml`, a line of controllers gets to work: the StorageClass and external-provisioner create a volume through the cloud API, external-attacher attaches it to the node the scheduler picked, and the kubelet mounts the filesystem. Run a database on a StatefulSet and that line keeps stalling at the same cells — binding timing, access mode, retention policy, expansion, snapshots.

The second half of 2026 moved a few defaults again. In **Kubernetes 1.38** (2026-12-16, 69 enhancements: 12 Stable, 28 Beta, 29 Alpha), `StatefulSetRecreateStrategy` moved to Beta and is on by default. `VolumeAttributesClass` (GA 1.34, locked since 1.36), `CSIVolumeGroupSnapshot` (GA 1.36) and `MutableCSINodeAllocatableCount` (GA 1.36) have settled in. `MaxUnavailableStatefulSet` was on by default in 1.35.0–1.35.3, went back off in 1.35.4–1.36, and is on again from 1.37. The PVC `Unused` condition (`PersistentVolumeClaimUnusedSinceTime`) is Alpha in 1.36 and Beta (on by default) in 1.37. The `FailedAttachVolume` event text changed in 1.37 (#138837, backported to 1.36.4 and 1.35.9) from `Multi-Attach error for volume` to `Waiting for detach for volume`. And 1.38 removes long-locked gates such as `RecoverVolumeExpansionFailure`, so a leftover entry in `--feature-gates` stops the component from starting with `unrecognized feature gate`.

Baselines for this post: **Kubernetes 1.38.0** (2026-12-16), patches **1.37.4 and 1.36.8** (2026-12-08), **AWS EBS CSI Driver v1.70.0** (2026-12-12, Helm chart 2.70.0), and **external-snapshotter v8.7.1** (2026-11-23, CSI spec 1.0–1.13). Chapter 1 covers PV, PVC, StorageClass and CSI structure and when binding happens; chapter 2 covers access modes, Multi-Attach and `Waiting for detach`; chapter 3 covers StatefulSet and PVC lifecycle; chapter 4 covers online expansion, VolumeAttributesClass and EBS CSI 1.70; chapter 5 covers VolumeSnapshot and VolumeGroupSnapshot; chapter 6 is a diagnosis runbook and a 12-item checklist. Related reading: [Kubernetes Probes and Resource Limits in Production](/en/posts/k8s-probes-and-resources-design/), [Graceful Shutdown in Production](/en/posts/graceful-shutdown-design/), [Kubernetes DNS, CoreDNS and NodeLocal DNSCache](/en/posts/kubernetes-dns-coredns-nodelocal-design/), and on the database side [PostgreSQL HA with Patroni](/en/posts/postgresql-ha-patroni-replication-failover-design/) and [PostgreSQL Backup, PITR and DR Design](/en/posts/postgresql-backup-pitr-dr-design/).

## 1. PV, PVC, StorageClass and CSI — the moment binding happens

### 1.1 Five objects and the sidecars

When debugging storage, ask which controller is waiting for what before asking what was created. The owners and fields worth memorising:

| Object | Created by | Key fields | Watch out for |
|---|---|---|---|
| `StorageClass` | Cluster admin | `provisioner`, `parameters`, `volumeBindingMode`, `allowVolumeExpansion`, `reclaimPolicy`, `allowedTopologies` | `volumeBindingMode` defaults to `Immediate`; `reclaimPolicy` defaults to `Delete` |
| `VolumeAttributesClass` | Cluster admin | `driverName`, `parameters` (IOPS, throughput, type, …) | Class `parameters` are immutable after creation. What changes is the PVC's `spec.volumeAttributesClassName` |
| `PersistentVolume` | `external-provisioner` or manually | `capacity`, `accessModes`, `persistentVolumeReclaimPolicy`, CSI `volumeHandle`, `nodeAffinity` | Finalizers `kubernetes.io/pv-protection` and `external-provisioner.volume.kubernetes.io/finalizer` hold the PV until the backend is deleted |
| `PersistentVolumeClaim` | User or StatefulSet controller | `accessModes`, `resources.requests.storage`, `storageClassName`, `volumeAttributesClassName`, `dataSource` | Finalizer `kubernetes.io/pvc-protection` delays deletion while a Pod uses it |
| CSI driver | Admin or add-on | Node plugin DaemonSet plus controller Deployment | In-tree volume drivers ended with `portworxVolume` in 1.36; the PV types left are `csi`, `fc`, `hostPath`, `iscsi`, `local`, `nfs` and `flexVolume` (deprecated) |

The sidecars deployed next to the CSI controller do the actual RPCs. Knowing which one owns each step makes log hunting much faster.

| Sidecar | What it does | Note |
|---|---|---|
| `external-provisioner` | Watches PVCs and calls `CreateVolume` / `DeleteVolume` | Also provisions from `VolumeAttributesClass` |
| `external-attacher` | Watches `VolumeAttachment` and calls `ControllerPublishVolume` / `ControllerUnpublishVolume` | Skipped for drivers with `attachRequired: false` |
| `external-resizer` | Expands volumes (`ControllerExpandVolume`) and applies `VolumeAttributesClass` (`ControllerModifyVolume`) | csi-resizer v2.3.0 and csi-provisioner v6.4.0 have VAC on by default |
| `csi-snapshotter` | Watches `VolumeSnapshotContent` and `VolumeGroupSnapshotContent`, calls `CreateSnapshot` and `CreateVolumeGroupSnapshot` | Includes group snapshots, GA since 1.36 |
| `node-driver-registrar`, `livenessprobe` | Registers the driver with the kubelet and health-checks it | Node-side `NodeStageVolume` and `NodePublishVolume` are called by the kubelet itself |

### 1.2 From PVC to a mounted volume

The path from creating a PVC to a Pod seeing the volume forks on the binding mode. `Immediate` provisions as soon as the PVC exists; `WaitForFirstConsumer` waits until a Pod exists and the scheduler has picked a node and zone.

```mermaid
flowchart TD
  PVC["PVC created<br/>storageClassName · accessModes<br/>requests.storage"] --> MODE{"StorageClass<br/>volumeBindingMode"}
  MODE -->|"Immediate"| PROV["external-provisioner<br/>CreateVolume"]
  MODE -->|"WaitForFirstConsumer"| SCHED["scheduler<br/>volumebinding plugin<br/>node · topology decision"]
  SCHED -->|"Pod is schedulable"| PROV
  PROV --> PV["PV created · Bound<br/>pv-protection<br/>external-provisioner finalizer"]
  PV --> ATT["external-attacher<br/>ControllerPublishVolume<br/>VolumeAttachment"]
  ATT --> KUB["kubelet<br/>NodeStageVolume<br/>NodePublishVolume<br/>filesystem mount"]
```

A dynamically provisioned PV binds one-to-one to its PVC through `claimRef`, and a PV with reclaim policy `Delete` disappears only after the storage backend is actually gone. The `external-provisioner.volume.kubernetes.io/finalizer` added in 1.31 enforces that order, and PV deletion protection became stable (locked) in 1.33. If `kubectl delete pv` leaves a PV in `Terminating`, look at this finalizer together with the PVC and backend state.

### 1.3 `WaitForFirstConsumer` — topology and the `nodeName` trap

Leave `volumeBindingMode` unset and you get `Immediate`. The official docs say `Immediate` binds or provisions a PV without knowing the Pod's scheduling requirements, so for topology-constrained backends that are not reachable from every node this can leave Pods unschedulable. EBS is the classic case: it attaches only within one availability zone. Provision a volume in zone A while the Pod can only run on a node in zone B, and the PV exists but never attaches.

`WaitForFirstConsumer` delays binding and provisioning until a Pod is created, then selects or provisions a PV that matches the Pod's scheduling constraints — resource requests, node selectors, affinity and anti-affinity, taints and tolerations. For dynamic provisioning this mode is supported for CSI volumes (when the driver supports it); for pre-created PV binding, CSI and `local` support it. Most cloud CSI StorageClasses are normally written with `WaitForFirstConsumer`.

`allowedTopologies` narrows where provisioning may happen. Listing zones in the StorageClass, as in the docs example, restricts volumes to those zones.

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

The most common trap here is `nodeName`. The docs explicitly say not to use `nodeName` in the Pod spec with `WaitForFirstConsumer`: it bypasses the scheduler, so nothing is left to make the binding decision and the PVC stays `Pending`. To pin a node, use `nodeSelector` on `kubernetes.io/hostname`. If a PVC event says `waiting for first consumer to be created before binding`, check whether there is no Pod yet — or whether the Pod skips the scheduler.

The EBS CSI `StorageClass` parameters include `type` (default `gp3`), `iops`, `throughput` (default 125 MiB/s, only meaningful for `gp3` and `gp3a`), `csi.storage.k8s.io/fstype` (default `ext4`; `xfs`, `ext3`, `ext4`), `iopsPerGB`, `encrypted`, `kmsKeyId`, and `tagSpecification_1` and so on. `gp3` has been the driver default since v0.8.0 (2020), so even older clusters usually make `gp3` volumes.

### 1.4 `CSIDriver` and `CSINode` — the attaching and the attached side

What a CSI driver does is not decided by the Deployment alone; two cluster-scoped objects decide with it.

- **`CSIDriver.attachRequired`**: whether the driver uses controller-side attach (`ControllerPublishVolume`). It defaults to `true` — and is treated as `true` even when no `CSIDriver` object exists. Drivers with `false` (NFS-like) create no `VolumeAttachment` and go straight to node mount. That is why `local-path`, `hostPath` and NFS never show Multi-Attach errors. The field is immutable after creation.
- **`fsGroupPolicy`**: `ReadWriteOnceWithFSType` by default (apply fsGroup when an fsType exists and access modes include RWO or RWOP), `File`, or `None`. Mutable since 1.29.
- **`podInfoOnMount`**: defaults to `false`. Only when `true` does `NodePublishVolume` receive Pod name, namespace, UID and related `VolumeContext`.

On the node side, `CSINode` holds each driver's `allocatable.count` — the maximum number of volumes that can attach to the node. This value used to be static, so when instance-type or driver limits changed, the scheduler decided on stale information and stateful Pods got stuck. `MutableCSINodeAllocatableCount` (Alpha 1.33, Beta 1.34, Beta on by default 1.35, **GA 1.36 locked**) makes `.spec.drivers[*].allocatable.count` mutable and adds `CSIDriver.nodeAllocatableUpdatePeriodSeconds` for periodic updates. To see whether a driver refreshes it, check `.spec.drivers[*].allocatable` in `kubectl get csinode <node> -o yaml`.

## 2. Access modes and Multi-Attach — reading `Waiting for detach`

### 2.1 The four access modes

An access mode is a declaration of how a volume may be used, and as the docs stress, a volume is mounted with **one mode at a time**. Except for `ReadWriteOncePod`, access modes do not enforce write protection. In the docs' words, even `ReadWriteOnce`, `ReadOnlyMany` or `ReadWriteMany` "don't set any constraints on the volume"; a bad combination shows up as a runtime error from the driver or filesystem.

| Mode | Short | Scope | Multiple Pods on same node | Other nodes in cluster | EBS CSI support |
|---|---|---|---|---|---|
| `ReadWriteOnce` | RWO | Single node | Yes | No | Supported |
| `ReadWriteOncePod` | RWOP | Single Pod | No | No | Supported (GA 1.29, CSI only) |
| `ReadOnlyMany` | ROX | Many nodes, read-only | Yes | Yes | Not supported (driver issue #2178) |
| `ReadWriteMany` | RWX | Many nodes | Yes | Yes | Only `Block`-mode Multi-Attach (`io1`, `io2`, `io2a`, same AZ) |

`ReadWriteOncePod` has been GA since 1.29 (Alpha 1.22) and only works for CSI volumes. It needs `csi-provisioner` v3.0.0+, `csi-attacher` v3.3.0+ and `csi-resizer` v1.3.0+. The difference from RWO is where the block happens. With RWO, a Pod can be scheduled onto a second node and then fail at attach with `FailedAttachVolume`; with RWOP, it is rejected **at scheduling** and gets a `FailedScheduling` event.

```
0/5 nodes are available: 5 node has pod using PersistentVolumeClaim with the same name and ReadWriteOncePod access mode.
```

This does not mean no Pod anywhere uses the PVC. If even one Pod uses it (RWOP allows at most one), the scheduler blocks on every node for the same reason and repeats the message once per node. Find which node that Pod is on.

In EBS CSI, `ReadWriteMany` is allowed only for `volumeMode: Block` EBS Multi-Attach volumes, not filesystems. The docs warn that without application-level I/O fencing you can lose data or get silent corruption; only `io1`, `io2` and `io2a` are supported and `io2` is recommended. If several Pods must share data (databases, web services), look at a shared-filesystem CSI such as EFS rather than EBS.

### 2.2 Why Multi-Attach happens — RWO is per node

An RWO volume is exclusive per **node**, not per Pod. Before attaching a block volume to a node, the attach/detach controller checks whether the volume may be attached to several nodes. That is allowed only if the PV's `accessModes` include `ReadWriteMany` or `ReadOnlyMany`; with RWO only, an existing attachment on another node makes it refuse and wait.

Four situations produce `FailedAttachVolume` in practice:

1. **A Deployment with `replicas >= 2` sharing one RWO PVC**: the second Pod lands on another node and attach is blocked.
2. **Overlapping rolling update**: the new Pod starts while the old Pod is still terminating on another node. Pod deletion does not wait for detach.
3. **Reschedule after a node failure**: the old node's kubelet is gone, so unmount and detach never finished.
4. **A stale `VolumeAttachment` after a force-deleted Pod**: the Pod object is gone but node-side unmount was never confirmed.

Cases 1 and 2 are design problems; 3 and 4 are recovery procedures. Treating both as "the Multi-Attach error" leads to deleting the wrong `VolumeAttachment`.

### 2.3 `Waiting for detach` in 1.37+ — the text changed

PR #138837 ("Clarify multi-attach events"), shipped in Kubernetes 1.37 (2026-08-26), changed the prefix of the `FailedAttachVolume` event. The reason is still `FailedAttachVolume`; only the body changed. It was backported to 1.36.4 and 1.35.9 (the 1.34 backport was still open per the issue).

| Situation | Up to 1.36.3 / 1.35.8 | 1.36.4+ / 1.35.9+ / 1.37+ |
|---|---|---|
| A Pod still using the volume on another node | `Multi-Attach error for volume "pvc-…" Volume is already used by pod(s) db-0` | `Waiting for detach for volume "pvc-…" Volume is already used by pod(s) db-0` |
| The Pod is only in another namespace | `… Volume is already used by 1 pod(s) in different namespaces` | Same suffix, prefix `Waiting for detach for volume` |
| No Pod left, volume attached to another node | `… Volume is already exclusively attached to one node and can't be attached to another` | `… Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node` |

In the third form the tail now says "waiting on detach…". The old text stated an outcome ("can't be attached"); the new text states the current condition ("waiting on detach").

The wording change hits logs, alerts and automation immediately. Any alert rule that regex-matches Kubernetes event text (`Multi-Attach error for volume`) stops firing on 1.36.4, 1.35.9 and 1.37. There is a public example: Longhorn issue #14182 reports that its cleanup for force-deleted Pods' `VolumeAttachment`s only acts when the event contains `Multi-Attach error` and the old Pod name. On the renamed versions it never finds the Pod, so cleanup stalls until the 6-minute force detach. Search event-text rules and scripts before and after upgrading.

### 2.4 Diagnosis flow — split on the two messages

Both are `FailedAttachVolume`, but "a Pod still uses it" and "only waiting to detach" call for opposite responses. The first is a workload fix; the second is a node and kubelet investigation.

```mermaid
flowchart TD
  E["Pod ContainerCreating<br/>FailedAttachVolume event"] --> M{"Message tail"}
  M -->|"already used by pod(s) X"| P["X still exists on another node<br/>rolling update overlap<br/>shared RWO"]
  M -->|"already exclusively attached"| D["Waiting for detach on old node<br/>kubelet · unmount<br/>check node health"]
  P --> F1["Wait for X to exit · move to RWOP<br/>Deployment uses Recreate<br/>or one replica"]
  D --> H{"Is old node alive?"}
  H -->|"Yes"| F2["Wait for clean exit and detach<br/>do not delete the<br/>VolumeAttachment by hand"]
  H -->|"No"| F3["Confirm powered off<br/>out-of-service taint<br/>6-minute force detach<br/>or instant taint detach"]
```

Start from events plus `VolumeAttachment`. `VolumeAttachment` is cluster-scoped (no `-n`); look at `spec.attacher`, `spec.nodeName`, `spec.source.persistentVolumeName`, and `status.attached`, `status.attachError`, `status.detachError`.

```bash
kubectl get events -A --field-selector reason=FailedAttachVolume \
  --sort-by=.lastTimestamp | tail -20

kubectl get volumeattachment -o custom-columns=\
'NAME:.metadata.name,ATTACHER:.spec.attacher,PV:.spec.source.persistentVolumeName,\
NODE:.spec.nodeName,ATTACHED:.status.attached,DETACH_ERR:.status.detachError.message'
```

A `status.attached: true` with a `detachError`, or an object that will not disappear because of the `external-attacher/<driver>` finalizer, is the typical "waiting for detach" picture. Note that `attached: true` does not mean the node-side mount succeeded: `VolumeAttachment` records the intent and result of the controller-side attach only.

### 2.5 When a node dies — the 6-minute force detach and the out-of-service taint

The official docs state that **if a Pod deletion has not succeeded for 6 minutes and the node is unhealthy at that moment, Kubernetes force detaches the volume**. The CSI-spec order (`ControllerUnpublishVolume` only after `NodeUnstageVolume` and `NodeUnpublishVolume` succeeded) may not have been respected, so a workload still writing on that node can corrupt data. A long `Waiting for detach` is usually protecting data.

There are two options.

- **Disable timeout detach and use the non-graceful shutdown procedure**: set `--disable-force-detach-on-timeout=true` on kube-controller-manager. When a node dies, follow the Non-graceful node shutdown procedure (GA in 1.28). After verifying the node is **shut down or powered off** (not rebooting), add the taint:

  ```bash
  kubectl taint nodes ip-10-0-3-17 node.kubernetes.io/out-of-service=nodeshutdown:NoExecute
  ```

  Pods without a matching toleration are force deleted and volume detach proceeds immediately. After the node recovers and Pods have moved, remove the taint yourself. Tainting the wrong node force-deletes live Pods, so verify state first.

- **Keep the default (force detach after 6 minutes)**: wait when the node is definitely dead and you want the volume usable on another node right away. The force-detach cause is recorded in the reason label of the `attachdetach_controller_forced_detaches` metric (`out-of-service` taint versus timeout).

Never delete a `VolumeAttachment` on a live or uncertain node just to make a Pod start faster. Deleting the object may leave the backend attachment in place, giving two nodes write access to one volume. Manually clean up only when the node is definitely fenced (powered off, network isolated) and you have evidence the storage side cleaned up the old attachment too. Pod termination budgets and ordering are covered in [Graceful Shutdown in Production](/en/posts/graceful-shutdown-design/); node health and resources in [Kubernetes Probes and Resource Limits in Production](/en/posts/k8s-probes-and-resources-design/).

## 3. StatefulSet and PVC lifecycle — templates, retention, update strategies

### 3.1 `volumeClaimTemplates` and PVC naming

A StatefulSet creates one PVC per Pod ordinal for each template in `spec.volumeClaimTemplates`. The name is `<template>-<statefulset>-<ordinal>`: StatefulSet `db` with template `data` gets `data-db-0`, `data-db-1`, `data-db-2`. Two templates (`data`, `wal`) give each Pod two PVCs. A template entry takes precedence over a `volumes` entry of the same name.

The critical constraint is that **`volumeClaimTemplates` is immutable after creation**. Editing the template for size, StorageClass or access mode is rejected by the API server.

```
The StatefulSet "db" is invalid: spec: Forbidden: updates to statefulset spec for
fields other than 'replicas', 'ordinals', 'template', 'updateStrategy',
'revisionHistoryLimit', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds'
are forbidden
```

So expanding existing volumes is done per PVC (section 4.1), not through the template. If new ordinals should also use the larger size, patch every PVC, delete only the StatefulSet with `kubectl delete statefulset db --cascade=orphan` (Pods and PVCs stay), and recreate it from the updated template. Changes needing that dance bite especially in GitOps: with a model like [GitOps and Argo CD in Production](/en/posts/gitops-argocd-production-design/), split the template change from the PVC patches and fix the order.

### 3.2 `persistentVolumeClaimRetentionPolicy` — who deletes the PVC

`StatefulSetAutoDeletePVC` was Alpha in 1.23 and Beta in 1.27, and is **Stable (on by default) since 1.32**. `spec.persistentVolumeClaimRetentionPolicy` has two settings, both defaulting to `Retain`.

| Policy | `Retain` (default) | `Delete` |
|---|---|---|
| `whenDeleted` | Deleting the StatefulSet leaves PVCs | Deleting the StatefulSet deletes its template PVCs after Pods terminate |
| `whenScaled` | Scaling down leaves PVCs | Deletes the PVCs of Pods whose ordinal is `replicas` or higher, after those Pods terminate |

It works through ownerReferences. The StatefulSet controller adds an ownerReference to the PVCs and the garbage collector deletes them only after the Pod has terminated, so the Pod unmounts cleanly before the PVC, PV and backend go away. With `whenDeleted: Delete`, every PVC gets an ownerReference to the StatefulSet; with `whenScaled: Delete`, condemned Pods are made owners of their PVCs before deletion.

The docs warn about **force-deleting a condemned Pod while the controller is down**. If the Pod is force deleted before the controller has set the ownerReferences, a PVC may become garbage-collection eligible while a Pod still uses the volume. The docs recommend waiting for the controller to come back and verify owner references, or checking the PVCs' ownerReferences yourself if that is impossible.

Also, retention policy and PV reclaim policy are independent. Dynamically provisioned PVs default to `reclaimPolicy: Delete`. Combine `whenDeleted: Delete` with `reclaimPolicy: Delete` and deleting the StatefulSet removes PVCs, PVs and the EBS volume. For databases that need "redeploy the StatefulSet, keep the data", the usual setting is:

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Retain
```

Use `whenScaled: Delete` only for genuinely transient workers or queue consumers whose per-ordinal data does not matter. Even then, check for backup snapshots or a `Retain` PV policy.

### 3.3 `maxUnavailable`, `partition`, `podManagementPolicy`

`spec.updateStrategy.rollingUpdate.maxUnavailable` is the number of Pods that may be down during a rolling update. It can be an absolute number or a percentage, cannot be 0, and defaults to 1. It applies to the **update range** (ordinals `partition` through `replicas − 1`), and a percentage is computed from that range (`replicas − partition`), not from all replicas. Remember that its default flipped across releases.

| Kubernetes | Feature gate | Default |
|---|---|---|
| 1.24 – 1.34 | Alpha | `false` |
| 1.35.0 – 1.35.3 | Beta | `true` |
| 1.35.4 – 1.36 | Beta (regression) | `false` |
| 1.37 – 1.38 | Beta | `true` |

Because the feature was on by default in 1.35.0 and turned off again in 1.35.4, on 1.35.4–1.36 clusters setting `maxUnavailable` has no effect until the gate is enabled. If `partition` is larger than `replicas`, template changes update no Pod; Pods below `partition` are recreated at the previous revision even if deleted. That makes it usable for canary and staged rollouts.

The effect of `maxUnavailable` depends on `podManagementPolicy`. `OrderedReady` (the default) creates Pods one at a time and waits for Ready, so raising `maxUnavailable` still leaves the "next only after Ready" sequencing and has limited effect. `Parallel` lets the controller terminate and create up to `maxUnavailable` Pods at once ("bursting"), but they may become ready out of order, which may not suit apps needing strict ordering. For percentages, the API reference says rounding is down while the concepts page says up — state an integer in production to avoid the ambiguity.

### 3.4 The `Recreate` strategy (1.38 Beta) and stuck rollouts

`StatefulSetRecreateStrategy`, Alpha (off) in 1.37, became **Beta and on by default in 1.38**. With `spec.updateStrategy.type: Recreate`, the controller deletes all Pods at once, waits for every one to terminate, then creates new Pods per `podManagementPolicy` (`OrderedReady` recreates one at a time in ascending ordinal order, `Parallel` all at once). Old and new revisions never run side by side, so it **accepts downtime** in exchange for a clean break — useful for incompatible on-disk formats or exclusive resources. PVCs are preserved; only Pods are deleted. To disable it, set the feature gate to false on both kube-controller-manager and kube-apiserver.

Keep the classic `RollingUpdate` + `OrderedReady` failure in mind too. If a bad image or config makes a Pod never become Ready, the controller never moves on. Reverting the template does not help because of a known issue: the controller keeps waiting for the broken Pod until you delete it by hand. Deleting the failed Pod restarts the ordered sequence; on 1.38+, `Recreate` becomes another option.

### 3.5 The PVC `Unused` condition — finding orphaned volumes

`PersistentVolumeClaimUnusedSinceTime` (KEP-5541) is Alpha in 1.36 and **Beta (on by default) in 1.37**. The PVC protection controller adds an `Unused` condition to every PVC:

| Status | Reason | Meaning |
|---|---|---|
| `Unused=True` | `NoPodsUsingPVC` | No non-terminal Pod references this PVC. `lastTransitionTime` is when it became unused |
| `Unused=False` | `PodUsingPVC` | At least one non-terminal Pod references it. `lastTransitionTime` is when use started |

The details matter in practice. Terminated Pods (`Succeeded`, `Failed`) do not count as using the PVC, but **a Pending Pod counts — even an unschedulable one**, because intent is enough. With several Pods, the condition flips to `True` only after the last non-terminal Pod goes away. PVCs with `deletionTimestamp` set are not updated. The recorded duration can be shorter than the real idle time because of controller delays or because the feature was enabled after the PVC was already unused.

```bash
kubectl get pvc -A -o custom-columns=\
'NS:.metadata.namespace,NAME:.metadata.name,UNUSED:.status.conditions[?(@.type=="Unused")].status,SINCE:.status.conditions[?(@.type=="Unused")].lastTransitionTime'
```

PVCs with `UNUSED=True` and `SINCE` older than 30 days can be cleaned up after your own backup and human check, replacing cronjobs and scripts that cross-reference Pods to find orphans.

### 3.6 A StatefulSet example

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

For replication and failover on a database StatefulSet, see [PostgreSQL HA with Patroni](/en/posts/postgresql-ha-patroni-replication-failover-design/); for scaling ordinals up and down, see [Kubernetes Autoscaling: HPA, KEDA and Karpenter](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/).

## 4. Online expansion and VolumeAttributesClass — on EBS CSI v1.70.0

### 4.1 Online volume expansion

CSI volume expansion has been stable and on by default since 1.24. The only condition is `allowVolumeExpansion: true` on the StorageClass. Edit the PVC's `spec.resources.requests.storage` to a larger value and the existing volume is grown; **no new PV is created**. Editing the PV's `capacity` is the wrong move: once PV capacity and PVC request match, the controller concludes the volume is already big enough and does not resize.

The docs pin down these rules:

- **Shrinking is not supported.** You cannot set a PVC smaller than its current size.
- **Volumes with a filesystem: only XFS, Ext3 and Ext4** can be resized. Filesystem expansion happens when a Pod starts, or while running for filesystems that support online growth. An in-use PVC needs no Pod recreation, but an unused PVC completes only once a Pod uses it.
- **Retry after failure**: if the driver rejects a too-large request, it retries continuously. You can request a smaller value than the previous attempt as long as it is still **larger than the current `.status.capacity`**.
- **Status**: the `storage` key in `.status.allocatedResourceStatuses` carries `ControllerResizeInProgress`, `ControllerResizeFailed`, `NodeResizePending`, `NodeResizeInProgress` or `NodeResizeFailed`. `NodeResizePending` means the controller side finished and node-side filesystem expansion is pending — the kubelet does it when the Pod mounts the volume.

`RecoverVolumeExpansionFailure` (retrying a failed expansion with a smaller value) went GA and locked in 1.34, and **its feature gate was removed in 1.38**. Leave it in `--feature-gates` and components fail to start with `unrecognized feature gate`. The behaviour itself remains.

```bash
kubectl patch pvc data-db-0 -n prod \
  -p '{"spec":{"resources":{"requests":{"storage":"150Gi"}}}}'

kubectl get pvc data-db-0 -n prod -o jsonpath=\
'{.status.capacity.storage}{"\t"}{.status.allocatedResourceStatuses}{"\n"}'
```

### 4.2 VolumeAttributesClass — changing volume performance as a class

Capacity only grows, but in production you also want to change IOPS, throughput and volume type. In the past the EBS CSI `volume-modifier-for-k8s` sidecar watched PVC **annotations** (`ebs.csi.aws.com/volumeType`, `ebs.csi.aws.com/iops`, …). The standard now is the Kubernetes-native **`VolumeAttributesClass` (VAC)** API.

VAC is a cluster-scoped object in `storage.k8s.io/v1`. History: Alpha 1.29 → Beta 1.31 → **GA 1.34** → **locked since 1.36** (gate removal targets 1.39, PR #145111). `storage.k8s.io/v1alpha1` stopped being served in 1.35 and `v1beta1` was removed in 1.37, so 1.37+ uses only `storage.k8s.io/v1`.

- A VAC has `driverName` and `parameters` (up to 512 parameters, keys and values together at most 256 KiB), and **class `parameters` are immutable after creation**. For different values, create a new VAC and change the class **name** the PVC points to.
- A PVC has `spec.volumeAttributesClassName`, mutable at any time. Empty string or nil means no VAC.
- The CSI driver must implement `MODIFY_VOLUME`, and `external-resizer` runs the modify controller (csi-resizer v2.3.0 and csi-provisioner v6.4.0 enable VAC by default).

Read the modification state from PVC `status`. Distinguishing these fields is the whole game:

| Field | Meaning |
|---|---|
| `.spec.volumeAttributesClassName` | Target VAC requested by the user |
| `.status.currentVolumeAttributesClassName` | The VAC last **applied** |
| `.status.modifyVolumeStatus.status` | `Pending` (conditions unmet, e.g. the VAC does not exist), `InProgress`, `Infeasible` (rejected by the driver) |
| `.status.modifyVolumeStatus.targetVolumeAttributesClassName` | The VAC currently being reconciled |

On success, external-resizer updates the PV's `.spec.volumeAttributesClassName` first, moves the PVC's `currentVolumeAttributesClassName` to the new name, and clears `modifyVolumeStatus`. `Infeasible` means the driver rejected the request as invalid: specify a valid VAC, or reset `spec.volumeAttributesClassName` to the previous value to cancel the modification.

On EBS CSI the VAC parameters are `type`, `iops`, `throughput`, `trimOnAttach` and tags (`tagSpecification_1`…). VAC parameters take precedence over the same StorageClass parameters, and **once a PVC has a VAC, annotation-based modification is ignored and blocked**.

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

### 4.3 The modification path and where it stalls

```mermaid
flowchart TD
  PATCH["Patch the PVC<br/>size up or VAC change"] --> RES["external-resizer"]
  RES --> CHECK{"Driver response"}
  CHECK -->|"VAC missing"| PEND["modifyVolumeStatus<br/>Pending"]
  CHECK -->|"Rejected"| INF["Infeasible<br/>revert VAC to cancel"]
  CHECK -->|"Accepted"| PROG["InProgress<br/>call ModifyVolume RPC"]
  PROG -->|"Completed"| DONE["PVC status updated<br/>PV spec updated<br/>modifyVolumeStatus cleared"]
  PROG -->|"Filesystem resize needed"| NODE["NodeResizePending<br/>NodeResizeInProgress<br/>xfs_growfs · resize2fs on mount"]
  NODE --> DONE
```

One thing easy to miss: **do not expand capacity and change the VAC separately — combine them in one patch.** EBS allows the next modification only after the previous one reaches `completed`, and there is a cap on how many you can issue (section 4.4). Two patches spend two of those slots and wait twice as long. The AWS blog also shows a single JSON patch combining the size increase and the VAC change.

```bash
kubectl patch pvc data-db-0 -n prod --type=json -p '[
  {"op":"replace","path":"/spec/volumeAttributesClassName","value":"gp3-12000"},
  {"op":"replace","path":"/spec/resources/requests/storage","value":"200Gi"}
]'
```

### 4.4 EBS CSI v1.70.0, `gp3`, the `volume-modifier-for-k8s` EOL and modification limits

The most important item in the **AWS EBS CSI Driver v1.70.0** (2026-12-12, Helm chart 2.70.0) upgrade notes is the end of life of `volume-modifier-for-k8s`.

- `awslabs/volume-modifier-for-k8s` is deprecated in favour of the native `VolumeAttributesClass` API, and **support ends after 2027-01-31** (security and bug fixes included). It will be removed from the Helm chart in the release after that.
- The chart **fails to render** when `controller.volumeModificationFeature.enabled=true`. To temporarily re-enable it, also set `controller.volumeModificationFeature.acknowledgeDeprecation=true`. In v1.70.0's `values.yaml`, `volumeModificationFeature.enabled` defaults to `false`.
- Other changes: fixed Windows volume operations failing with csi-proxy v1.3.0+ (#3138), faster polling of attach/detach state (#3154), reduced container permissions (#3130), removed Helm parameter `node.probeDirVolume`. Sidecars moved to `volume-modifier-for-k8s` v0.10.0-eksbuild.1, `csi-attacher` v4.13.1-eksbuild.1 and `livenessprobe` v2.20.1-eksbuild.1.

The migration is moving PVC annotations to a VAC and turning the sidecar off.

| | `volume-modifier-for-k8s` (EOL) | `VolumeAttributesClass` (current) |
|---|---|---|
| Where you ask | PVC annotations (`ebs.csi.aws.com/iops`, …) | PVC `.spec.volumeAttributesClassName` → VAC object |
| Reuse and versioning | Repeat annotation strings on every PVC | Version VAC names in Git |
| Audit and RBAC | Anyone who can edit the PVC | Separate RBAC for VAC management |
| Tag updates | Not supported | Supported (`tagSpecification_N`; tag-only updates skip the ModifyVolume API and do not count against the limit) |
| Future support | Ends 2027-01-31 | GA (1.34), locked (1.36) |

**The `gp3` default**: omit `type` and EBS CSI creates `gp3` (since v0.8.0). Per AWS docs, `gp3` includes **3,000 IOPS and 125 MiB/s** at any volume size in the storage price, and is 20% cheaper per GiB than `gp2` (for example `$0.08/GiB-month` versus `$0.10`). Extra performance is billed separately up to 80,000 IOPS (500 IOPS/GiB, reached at 160 GiB) and 2,000 MiB/s (0.25 MiB/s per provisioned IOPS, at 8,000 IOPS and 16 GiB), and size runs 1 GiB–64 TiB (Outposts: 16,000 IOPS, 1,000 MiB/s, 16 TiB). The driver's parameter table in 2026 also lists `gp3a` (General Purpose Adaptive SSD) and `io2a`, so teams using newer volume types should match `type` in StorageClass and VAC to the driver docs.

**EBS modification limits** (changed 2026-01-15): the fixed 6-hour cooldown is gone and a volume can be modified **up to 4 times within a rolling 24-hour window**. Two conditions apply: the previous modification must reach `completed`, and the volume must be `in-use` or `available`. Exceeding the limit returns `VolumeModificationRateExceeded` with the time the next modification is allowed. Modifications are best-effort and can take minutes to hours (typically up to 6 hours for a 1 TiB volume). A size increase takes effect at `optimizing` (usually seconds) but performance arrives only at `completed`. Start before the traffic peak, and request the final values in one go rather than several small steps.

## 5. VolumeSnapshot and VolumeGroupSnapshot — backup and restore

### 5.1 Components and versions

VolumeSnapshot is not core API but **CRDs** (`snapshot.storage.k8s.io/v1`), and it works only with CSI drivers. `VolumeSnapshot` (request), `VolumeSnapshotContent` (the real snapshot handle) and `VolumeSnapshotClass` (driver, `deletionPolicy`, parameters) mirror the PV/PVC structure. The snapshot-controller on the control plane manages binding and creation between `VolumeSnapshot` and `VolumeSnapshotContent`; the `csi-snapshotter` sidecar next to the driver calls `CreateSnapshot` and `DeleteSnapshot`. The validation webhook is installed by the distribution.

VolumeSnapshot v1 has been GA since 1.20. `VolumeGroupSnapshot`, which snapshots several PVCs at one instant, went Alpha 1.27 → Beta 1.32 → Beta 1.34 → **GA 1.36**, with API `groupsnapshot.storage.k8s.io/v1`.

**external-snapshotter v8.7.1** (2026-11-23) is the latest release. v8.7.1 is built with Go 1.26.11 to fix CVE-2026-97054 and CVE-2026-111943 (#1534); v8.7.0 (2026-10-13) enabled the `VolumeGroupSnapshot` feature gate (in 8.7.1's `features.go`, `CSIVolumeGroupSnapshot` is `GA`, default `true`). Support: Kubernetes 1.25+, CSI spec 1.0–1.13. v8.6.0 promoted the VolumeGroupSnapshot API to v1, and 8.7.1 serves v1 alongside v1beta1 and v1beta2. If the group snapshot CRDs are absent, snapshot-controller and csi-snapshotter **log a warning and start** with group snapshot support disabled for that process — not a fatal error. To silence it, pass `--feature-gates=CSIVolumeGroupSnapshot=false`. Group snapshot validation moved to CEL, and the validation webhook now only checks "one default VolumeGroupSnapshotClass per driver" and will be removed next release.

### 5.2 Creating and restoring a VolumeSnapshot

A `VolumeSnapshotClass` **cannot be updated after creation**, and `deletionPolicy` is required (there is no default). Dynamically provisioned snapshots inherit the class's `deletionPolicy`: `Delete` removes the `VolumeSnapshotContent` and the physical snapshot when the `VolumeSnapshot` is deleted; `Retain` keeps both for manual reclamation. For backups you intend to keep, create a separate `Retain` class. Mark the default with the `snapshot.storage.kubernetes.io/is-default-class: "true"` annotation, and **only one default per driver** (two defaults for one driver make snapshot creation fail).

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

While a snapshot is in progress, the source PVC is protected as "in use as a snapshot source": deleting it is postponed until the snapshot is `readyToUse` or aborted.

```mermaid
sequenceDiagram
  participant U as User
  participant SC as snapshot-controller
  participant SN as csi-snapshotter
  participant EP as external-provisioner
  participant EBS as EBS CSI
  U->>SC: Create VolumeSnapshot
  SC->>SN: Create VolumeSnapshotContent
  SN->>EBS: CreateSnapshot
  EBS-->>SN: snapshot_id · size_bytes
  SN-->>SC: restoreSize · readyToUse=true
  Note over U,EBS: Restore goes through a new PVC dataSource
  U->>EP: Create PVC with VolumeSnapshot dataSource
  EP->>EBS: CreateVolume with snapshot source
  EBS-->>EP: New volume ready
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

The most common restore mistake is size. The API definition says the restored volume **must not be smaller than `VolumeSnapshot.status.restoreSize`** when it is set (restore fails otherwise). Check `RESTORESIZE` from `kubectl get volumesnapshot -o wide` rather than requesting a smaller PVC. EBS CSI `VolumeSnapshotClass` parameters include `fastSnapshotRestoreAvailabilityZones` (Fast Snapshot Restore), `lockMode` (governance or compliance), `lockDuration`, `lockExpirationDate`, `lockCoolOffPeriod` (EBS Snapshot Lock) and `outpostArn`. If the FSR or lock API call fails, the driver hard-fails the request and deletes the snapshot. For ransomware resilience, a locking class (`governance`, or `compliance` with a cool-off period that blocks deletion until it ends) is the practical option.

### 5.3 VolumeGroupSnapshot — several PVCs at one instant

When an app spans multiple volumes (data, logs, WAL), snapshotting each PVC separately skews the point in time and breaks consistency on restore. `VolumeGroupSnapshot` picks PVCs by label selector, the storage takes one group snapshot at a single point in time, and the controller creates one child `VolumeSnapshot` per PVC. The result is **crash-consistent, not application-consistent**. That is the point — a consistent point without quiescing the app — but for databases pair it with WAL archiving and PITR ([PostgreSQL Backup, PITR and DR Design](/en/posts/postgresql-backup-pitr-dr-design/)).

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

There is no separate "restore group" API: restore each PVC individually, using its child `VolumeSnapshot` from the group as the `dataSource`.

```bash
kubectl get volumegroupsnapshot -n prod
kubectl get volumesnapshot -n prod -o jsonpath=\
'{range .items[?(@.metadata.ownerReferences[0].name=="db-group-20261227")]}{.metadata.name}{"\n"}{end}'
```

Whether it works depends on the driver. The CSI driver must implement the GroupController service (`CreateVolumeGroupSnapshot`, `DeleteVolumeGroupSnapshot`, `GetVolumeGroupSnapshot`, capability `CREATE_DELETE_GET_VOLUME_GROUP_SNAPSHOT`). **As of December 2026, AWS EBS CSI does not implement group snapshots** (aws-ebs-csi-driver issue #2350, frozen); a maintainer explained that the AWS `CreateSnapshots` API makes a spec-compliant implementation infeasible. Drivers such as Ceph RBD and CephFS implement it; on EBS, use ordinary `VolumeSnapshot` plus application quiescing or PITR for consistency.

### 5.4 Common snapshot operational issues

| Symptom | Cause | Action |
|---|---|---|
| `VolumeSnapshot` stuck at `READYTOUSE=false` | Snapshot CRDs, snapshot-controller or csi-snapshotter missing; RBAC; driver unsupported | `kubectl describe volumesnapshot`, controller and sidecar logs, CRD presence |
| No default class selected | No default `VolumeSnapshotClass` matches the PVC's StorageClass driver | Set one default per driver |
| Failure because of multiple defaults | More than one `is-default-class=true` for the same driver | Keep one |
| Restored PVC stays Pending | PVC smaller than `restoreSize`, StorageClass or access mode mismatch | Size at least `restoreSize`, same driver |
| Deleting `VolumeSnapshot` leaves the snapshot behind | Class uses `deletionPolicy: Retain` | Expected. Clean up `VolumeSnapshotContent` manually |
| Group snapshot not created | Group snapshot CRDs missing, driver lacks GroupController (e.g. EBS) | Install CRDs, check driver support. On EBS fall back to snapshots plus PITR |

## 6. Diagnosis runbook and a 12-item checklist

### 6.1 First commands by symptom

| Symptom | Command | What to look at |
|---|---|---|
| PVC `Pending` | `kubectl describe pvc <pvc> -n <ns>` | `waiting for first consumer`, events, `storageClassName`, `volumeAttributesClassName` |
| Pod `FailedScheduling` | `kubectl describe pod <pod> -n <ns>` | RWOP conflict text, topology or `allowedTopologies` mismatch |
| Pod `ContainerCreating` for long | `kubectl get events -A --field-selector reason=FailedAttachVolume` | Split on the two suffixes after `Waiting for detach` |
| Attach/detach state | `kubectl get volumeattachment`, `kubectl describe volumeattachment <name>` | `ATTACHED`, `attachError`, `detachError`, finalizer |
| Node attach limit | `kubectl get csinode <node> -o yaml` | `.spec.drivers[*].allocatable.count` |
| CSI driver settings | `kubectl get csidriver -o wide` | `ATTACHREQUIRED` (default true), `FSGROUP`, `PODINFOONMOUNT` |
| Expansion not finishing | `kubectl get pvc <pvc> -o jsonpath='{.status.allocatedResourceStatuses}'` | `ControllerResizeFailed`, `NodeResizePending`, `allowVolumeExpansion` |
| VAC not applied | `kubectl get pvc <pvc> -o jsonpath='{.status.modifyVolumeStatus}'`, `kubectl get volumeattributesclass` | `Pending`, `Infeasible`, `InProgress`, target VAC existence |
| Finding unused PVCs | The `Unused` condition query in 3.5 | `status`, `lastTransitionTime` |
| Snapshot state | `kubectl get volumesnapshot -n <ns>`, `kubectl describe volumesnapshot` | `READYTOUSE`, `RESTORESIZE`, events |
| Group snapshot | `kubectl get volumegroupsnapshot -n <ns>` | `READYTOUSE`, child snapshots, events |
| Cleaning up a dead node | `kubectl get node <node> -o jsonpath='{.spec.taints}'` | `node.kubernetes.io/out-of-service`, actual power state |

### 6.2 Symptoms, causes and actions

| Symptom or event | Likely cause | Action |
|---|---|---|
| `PVC Pending`, `waiting for first consumer to be created before binding` | `WaitForFirstConsumer` with no Pod, or a Pod using `nodeName` to bypass the scheduler | Create the Pod through the scheduler; use `nodeSelector` |
| `FailedScheduling … ReadWriteOncePod access mode` | Another Pod somewhere uses the same RWOP PVC | Find and remove that Pod (including terminating ones). The new Pod is not scheduled |
| `Waiting for detach … already used by pod(s) X` | Rolling update overlap, or a multi-replica Deployment sharing RWO | Wait for X to exit. Use RWOP for single writer; `Recreate` or one replica for Deployments |
| `Waiting for detach … already exclusively attached to one node` | Old Pod gone, old node has not finished unmount or detach | Check node kubelet and mounts. Alive: wait. Powered off: taint |
| After node failure, Pod stuck `Terminating` and `ContainerCreating` | Node kubelet unresponsive, stale `VolumeAttachment` | Confirm node is powered off, add `out-of-service` taint, remove after recovery |
| PVC deletion stuck in `Terminating` | `kubernetes.io/pvc-protection` finalizer, Pod still using it | Find and remove the Pod. Force-removing the finalizer is a last resort |
| Expansion `ControllerResizeFailed` | Driver limit or capacity exceeded, unsupported filesystem | Fix the cause and retry with a value above current `status.capacity`. Shrinking is impossible |
| `modifyVolumeStatus: Pending` | The named VAC does not exist | Create the VAC or fix the name |
| `modifyVolumeStatus: Infeasible` | Driver rejected the parameters | Use a valid VAC, or revert spec to the previous VAC to cancel |
| EBS `VolumeModificationRateExceeded` | Already 4 modifications in 24 hours, or previous one unfinished | Wait for the reported time. Combine size and IOPS in one request |
| StatefulSet rollout stalls | New-template Pod never becomes Ready, `OrderedReady` waits | Delete the bad Pod to trigger rollback; on 1.38+ consider `Recreate` |
| PVC remains after scale down | `whenScaled` defaults to `Retain` | Keep if intended. If switching to `Delete`, check PV `reclaimPolicy` and snapshots |

### 6.3 The 12-item checklist

1. **Binding mode**: `volumeBindingMode: WaitForFirstConsumer` for topology-constrained CSI (AZ-scoped disks); narrow `allowedTopologies` only when required; never use `nodeName` on Pods.
2. **Access mode**: block single-writer data at scheduling with `ReadWriteOncePod`. Never share one RWO PVC across replicas on different nodes. If files must be shared, use an RWX CSI such as EFS.
3. **Retention**: StatefulSet `persistentVolumeClaimRetentionPolicy` defaults to `Retain`. Before choosing `Delete`, design the PV `reclaimPolicy` and backups together, and know the force-delete-while-controller-down risk.
4. **Update strategy**: remember `maxUnavailable` was off by default in 1.35.4–1.36; pair it with `podManagementPolicy` and use `partition` for canaries. On 1.38+, choose `Recreate` only when downtime is acceptable.
5. **Immutable templates**: `volumeClaimTemplates` cannot change. Patch existing PVCs individually; to change the template for new ordinals, recreate the StatefulSet only with `--cascade=orphan`.
6. **Online expansion**: `allowVolumeExpansion: true`, filesystem ext4/xfs/ext3. Watch `allocatedResourceStatuses`, never edit PV capacity by hand. Remove the `RecoverVolumeExpansionFailure` gate before upgrading to 1.38.
7. **VolumeAttributesClass**: class parameters are immutable; version VACs by name (`gp3-3000`, `gp3-6000`). Change only PVC `spec.volumeAttributesClassName`, watch `modifyVolumeStatus`, and combine size and performance changes in one patch.
8. **EBS CSI v1.70.0**: `controller.volumeModificationFeature.enabled` defaults to `false` and `true` fails chart rendering (temporary relief via `acknowledgeDeprecation=true`). `volume-modifier-for-k8s` ends 2027-01-31: migrate to VAC and turn off annotation modification.
9. **`gp3` cost and limits**: 3,000 IOPS and 125 MiB/s baseline, 20% cheaper per GiB than `gp2`. Know the 500 IOPS/GiB and 0.25 MiB/s-per-IOPS caps and the 4-modifications-per-24h limit, and modify ahead of peaks.
10. **Snapshot basics**: snapshot-controller, csi-snapshotter and CRDs installed; one default `VolumeSnapshotClass` per driver; `deletionPolicy: Retain` for kept backups; restored PVC at least `restoreSize`. Test restores regularly and consider EBS Snapshot Lock.
11. **Group snapshots**: `VolumeGroupSnapshot` v1 (GA 1.36) with external-snapshotter v8.7.1; verify the driver implements GroupController (EBS does not). Crash-consistent only, so pair DBs with quiescing or PITR.
12. **Observability and upgrades**: update event-text rules to include `Waiting for detach` alongside `Multi-Attach error` (1.37, 1.36.4+, 1.35.9+). Use the `Unused` condition (1.37 Beta) to find orphaned PVCs, and alert on stuck `VolumeAttachment`s, lingering `modifyVolumeStatus`, and snapshot age. For alert rules see [SLO and Burn Rate Alerting](/en/posts/slo-alerting-burn-rate-alertmanager-design/) and for metrics and logs [Structured Logging and Metrics in Production](/en/posts/structured-logging-and-metrics-design/).

Most storage incidents are not "Kubernetes is broken" but "we do not know which step — binding, attach, detach or expansion — is waiting for what". Knowing the standard fields of PVC, PV and `VolumeAttachment`, plus the wording and default changes in 1.37 and 1.38, cuts the time to root cause dramatically.
