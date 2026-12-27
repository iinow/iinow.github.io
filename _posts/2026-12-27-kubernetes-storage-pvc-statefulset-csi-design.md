---
layout: post
title: "쿠버네티스 스토리지·PVC·StatefulSet 실무 설계 — WaitForFirstConsumer, Multi-Attach, VolumeAttributesClass, CSI 스냅샷까지"
summary: "Kubernetes 1.38 기준으로 PV·PVC 바인딩과 WaitForFirstConsumer, Multi-Attach·Waiting for detach, StatefulSet PVC 생명주기, 온라인 확장과 VolumeAttributesClass, CSI 스냅샷까지 정리합니다."
image: /img/og/kubernetes-storage-pvc-statefulset-csi-design.png
image_alt: "쿠버네티스 스토리지·PVC·StatefulSet 실무 설계 — WaitForFirstConsumer, Multi-Attach, VolumeAttributesClass, CSI 스냅샷까지"
category: 개발
lang: ko
ref: kubernetes-storage-pvc-statefulset-csi-design
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>1.38.0</dd></div>
  <div><dt>EBS CSI</dt><dd class="long">v1.70.0</dd></div>
  <div><dt>스냅샷</dt><dd class="long">v8.7.1</dd></div>
  <div><dt>볼륨 속성</dt><dd class="long">GA 1.36</dd></div>
</dl>

`kubectl apply -f pvc.yaml`로 PVC 하나를 만들면, 그 요청은 StorageClass와 external-provisioner를 거쳐 클라우드 API로 볼륨을 만들고, 스케줄러가 고른 노드에 external-attacher가 붙이고, kubelet이 파일시스템을 마운트하기까지 여러 컨트롤러가 차례로 줄을 섭니다. StatefulSet 위에 데이터베이스를 올리면 이 줄의 어느 한 칸(바인딩 시점, 접근 모드, 보존 정책, 확장, 스냅샷)에서 막히는 일이 반복됩니다.

2026년 하반기 릴리스로 이 줄의 기본값이 또 몇 군데 바뀌었습니다. **Kubernetes 1.38**(2026-12-16, 69개 개선: Stable 12·Beta 28·Alpha 29)에서는 `StatefulSetRecreateStrategy`가 Beta로 올라가 기본 활성화됐고, 1.36부터 locked인 `VolumeAttributesClass`(1.34 GA)·`CSIVolumeGroupSnapshot`(1.36 GA)·`MutableCSINodeAllocatableCount`(1.36 GA)가 자리를 잡았습니다. `MaxUnavailableStatefulSet`은 1.35.0~1.35.3에서 기본 on이었다가 1.35.4~1.36에서 off로 돌아갔고, 1.37부터 다시 기본 on입니다. PVC의 `Unused` condition(`PersistentVolumeClaimUnusedSinceTime`)은 1.36 Alpha, 1.37 Beta(기본 on)입니다. `FailedAttachVolume` 이벤트 문구도 1.37(#138837, 1.36.4·1.35.9로 백포트)에서 `Multi-Attach error for volume` → `Waiting for detach for volume`으로 바뀌었습니다. 1.38에서는 `RecoverVolumeExpansionFailure`처럼 오래 locked였던 기능 게이트가 제거되므로, `--feature-gates`에 남아 있으면 컴포넌트가 `unrecognized feature gate`로 뜨지 않습니다.

기준 버전은 **Kubernetes 1.38.0**(2026-12-16), 패치 **1.37.4·1.36.8**(2026-12-08), **AWS EBS CSI Driver v1.70.0**(2026-12-12, Helm 차트 2.70.0), **external-snapshotter v8.7.1**(2026-11-23, CSI spec 1.0~1.13 지원)입니다. 1장에서 PV·PVC·StorageClass·CSI 구조와 바인딩 시점을, 2장에서 접근 모드와 Multi-Attach·`Waiting for detach`를, 3장에서 StatefulSet과 PVC 생명주기를, 4장에서 온라인 확장·VolumeAttributesClass·EBS CSI 1.70을, 5장에서 VolumeSnapshot·VolumeGroupSnapshot을, 6장에서 진단 런북과 체크리스트 12항목을 다룹니다. 관련 글로는 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [쿠버네티스 DNS와 CoreDNS·NodeLocal DNSCache](/posts/kubernetes-dns-coredns-nodelocal-design/), 데이터베이스 쪽은 [PostgreSQL HA·Patroni 복제와 페일오버](/posts/postgresql-ha-patroni-replication-failover-design/)와 [PostgreSQL 백업·PITR·DR 설계](/posts/postgresql-backup-pitr-dr-design/)를 이어 두었습니다.

## 1. PV·PVC·StorageClass·CSI — 바인딩이 일어나는 순간

### 1.1 오브젝트 다섯 개와 사이드카

스토리지 문제를 볼 때는 "무엇이 만들어졌는가"보다 "어느 컨트롤러가 지금 무엇을 기다리는가"를 먼저 봅니다. 각 오브젝트의 소유자와 꼭 기억할 필드만 정리하면 다음과 같습니다.

| 오브젝트 | 만드는 쪽 | 핵심 필드 | 주의점 |
|---|---|---|---|
| `StorageClass` | 클러스터 관리자 | `provisioner`, `parameters`, `volumeBindingMode`, `allowVolumeExpansion`, `reclaimPolicy`, `allowedTopologies` | `volumeBindingMode` 기본 `Immediate`, `reclaimPolicy` 기본 `Delete` |
| `VolumeAttributesClass` | 클러스터 관리자 | `driverName`, `parameters`(IOPS·throughput·type 등) | 클래스의 `parameters`는 생성 후 불변. 바뀌는 것은 PVC의 `spec.volumeAttributesClassName` |
| `PersistentVolume` | `external-provisioner` 또는 수동 | `capacity`, `accessModes`, `persistentVolumeReclaimPolicy`, CSI `volumeHandle`, `nodeAffinity` | finalizer `kubernetes.io/pv-protection`·`external-provisioner.volume.kubernetes.io/finalizer`가 백엔드 삭제까지 PV를 붙잡습니다 |
| `PersistentVolumeClaim` | 사용자·StatefulSet 컨트롤러 | `accessModes`, `resources.requests.storage`, `storageClassName`, `volumeAttributesClassName`, `dataSource` | finalizer `kubernetes.io/pvc-protection` — 쓰는 Pod가 있으면 삭제가 미뤄집니다 |
| CSI 드라이버 | 관리자·애드온 | 노드 플러그인 DaemonSet + 컨트롤러 Deployment | 인트리 볼륨 드라이버는 1.36의 `portworxVolume` 제거로 끝났고, 남은 PV 타입은 `csi`·`fc`·`hostPath`·`iscsi`·`local`·`nfs`·`flexVolume`(deprecated)뿐입니다 |

CSI 드라이버 컨트롤러 쪽에 붙어 실제 일을 하는 것이 사이드카입니다. 장애를 읽을 때 "이 단계는 누가 했어야 하는가"를 알면 로그 찾기가 빨라집니다.

| 사이드카 | 하는 일 | 메모 |
|---|---|---|
| `external-provisioner` | PVC를 보고 `CreateVolume`·`DeleteVolume` 호출 | `VolumeAttributesClass` 프로비저닝도 담당 |
| `external-attacher` | `VolumeAttachment`를 보고 `ControllerPublishVolume`·`ControllerUnpublishVolume` 호출 | `attachRequired: false`인 드라이버는 이 단계를 건너뜀 |
| `external-resizer` | 용량 확장(`ControllerExpandVolume`)과 `VolumeAttributesClass` 수정(`ControllerModifyVolume`) | csi-resizer v2.3.0·csi-provisioner v6.4.0은 VAC 기본 활성 |
| `csi-snapshotter` | `VolumeSnapshotContent`·`VolumeGroupSnapshotContent`를 보고 `CreateSnapshot`·`CreateVolumeGroupSnapshot` 호출 | 1.36 GA된 그룹 스냅샷 포함 |
| `node-driver-registrar`·`livenessprobe` | kubelet에 드라이버 등록, 헬스 체크 | 노드 쪽 마운트(`NodeStageVolume`·`NodePublishVolume`)는 kubelet이 직접 호출 |

### 1.2 PVC가 Bound가 되기까지

PVC를 만든 순간부터 Pod에 볼륨이 보일 때까지의 경로는 바인딩 모드에 따라 갈라집니다. `Immediate`는 PVC가 생기자마자 프로비저닝하고, `WaitForFirstConsumer`는 Pod가 생겨 스케줄러가 노드·존을 정한 뒤에 프로비저닝합니다.

```mermaid
flowchart TD
  PVC["PVC 생성<br/>storageClassName · accessModes<br/>requests.storage"] --> MODE{"StorageClass<br/>volumeBindingMode"}
  MODE -->|"Immediate"| PROV["external-provisioner<br/>CreateVolume"]
  MODE -->|"WaitForFirstConsumer"| SCHED["스케줄러<br/>volumebinding 플러그인<br/>노드·토폴로지 결정"]
  SCHED -->|"Pod 스케줄 가능"| PROV
  PROV --> PV["PV 생성 · Bound<br/>pv-protection<br/>external-provisioner finalizer"]
  PV --> ATT["external-attacher<br/>ControllerPublishVolume<br/>VolumeAttachment"]
  ATT --> KUB["kubelet<br/>NodeStageVolume<br/>NodePublishVolume<br/>파일시스템 마운트"]
```

PV가 동적 프로비저닝으로 만들어지면 그 PV는 자동으로 PVC에 묶이고(PVC↔PV는 `claimRef`로 잇는 1:1), `Delete` 회수 정책의 PV는 스토리지 백엔드가 실제로 지워진 뒤에야 오브젝트가 사라집니다. 1.31에 들어온 `external-provisioner.volume.kubernetes.io/finalizer`가 그 순서를 보장하는 장치이고, 1.33부터는 PV 삭제 보호가 안정(locked) 단계입니다. PV를 `kubectl delete`했는데 `Terminating`에 머문다면 이 finalizer와 PVC·백엔드 상태를 함께 봐야 합니다.

### 1.3 `WaitForFirstConsumer` — 토폴로지와 `nodeName` 함정

StorageClass에 `volumeBindingMode`를 비워 두면 `Immediate`가 기본입니다. 공식 문서는 `Immediate`가 "토폴로지 제약이 있고 모든 노드에서 접근할 수 없는 백엔드"에서 Pod의 스케줄링 요구를 모른 채 PV를 바인딩·프로비저닝하므로 스케줄 불가 Pod가 생길 수 있다고 설명합니다. EBS처럼 가용 영역(AZ) 단위로만 붙는 볼륨이 대표적입니다. A존에 볼륨을 만들어 놓고 Pod는 B존 노드에만 뜰 수 있게 되면, PV는 존재하지만 영원히 붙지 않습니다.

`WaitForFirstConsumer`는 Pod가 만들어질 때까지 바인딩·프로비저닝을 늦추고, Pod의 스케줄링 제약(리소스 요청, 노드 셀렉터, 어피니티·안티어피니티, taint·toleration)에 맞는 토폴로지로 PV를 고르거나 프로비저닝합니다. 동적 프로비저닝에서 이 모드를 지원하는 것은 CSI 볼륨(드라이버가 지원할 때)이고, 미리 만든 PV 바인딩에서는 CSI와 `local`이 지원합니다. 대부분의 클라우드 CSI StorageClass는 `WaitForFirstConsumer`로 두는 것이 기본값처럼 쓰입니다.

`allowedTopologies`로 프로비저닝 가능한 존을 좁힐 수도 있습니다. 문서 예시처럼 StorageClass에 AZ 목록을 적으면 해당 존 안에서만 볼륨이 만들어집니다.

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

여기서 가장 흔한 함정이 `nodeName`입니다. 공식 문서는 `WaitForFirstConsumer`를 쓸 때 Pod 스펙의 `nodeName`으로 노드를 못 박지 말라고 명시합니다. `nodeName`은 스케줄러를 우회하므로 볼륨 바인딩을 판단할 주체가 없어지고, PVC가 `Pending`에 남습니다. 노드를 지정하고 싶으면 `nodeSelector`로 `kubernetes.io/hostname`을 고르는 방식으로 씁니다. PVC 이벤트에 `waiting for first consumer to be created before binding`이 보이면, Pod가 아직 없는지, 아니면 스케줄러를 거치지 않는 Pod인지부터 확인합니다.

EBS CSI 드라이버의 `StorageClass` 파라미터는 `type`(기본 `gp3`), `iops`, `throughput`(기본 125 MiB/s, `gp3`·`gp3a`에서만 유효), `csi.storage.k8s.io/fstype`(기본 `ext4`, `xfs`·`ext3`·`ext4`), `iopsPerGB`, `encrypted`, `kmsKeyId`, `tagSpecification_1`… 같은 값이 있습니다. `gp3`가 드라이버 기본 타입이 된 것은 v0.8.0(2020년)부터라 오래된 클러스터도 새 볼륨은 대개 `gp3`입니다.

### 1.4 `CSIDriver`·`CSINode` — 붙이는 쪽과 붙는 쪽

CSI 드라이버의 동작은 드라이버 배포만으로 정해지지 않고 클러스터 스코프 오브젝트 두 개가 함께 결정합니다.

- **`CSIDriver.attachRequired`**: 이 드라이버가 컨트롤러 측 attach(`ControllerPublishVolume`)를 쓰는지 정합니다. 이 필드는 기본값이 `true`이고, `CSIDriver` 오브젝트가 아예 없어도 `true`로 취급됩니다. `false`인 드라이버(NFS류)는 `VolumeAttachment`를 만들지 않고 곧바로 노드 마운트로 갑니다. 그래서 `local-path`·`hostPath`·NFS에서는 Multi-Attach 오류를 볼 수 없습니다. 필드는 생성 후 불변입니다.
- **`fsGroupPolicy`**: 기본 `ReadWriteOnceWithFSType`(fsType이 있고 접근 모드에 RWO·RWOP가 있으면 fsGroup를 적용), `File`, `None` 중 하나. 1.29부터 변경 가능해졌습니다.
- **`podInfoOnMount`**: 기본 `false`. `true`여야 `NodePublishVolume`에 Pod 이름·네임스페이스·UID 같은 `VolumeContext`가 전달됩니다.

노드 쪽에는 `CSINode`가 있고, 여기에 드라이버별 `allocatable.count`(노드에 붙일 수 있는 최대 볼륨 수)가 적힙니다. 예전에는 이 값이 정적이라, 인스턴스 타입·드라이버 쪽 한도가 바뀌면 스케줄러가 낡은 정보로 판단해 상태 저장 Pod가 제자리에서 막히곤 했습니다. `MutableCSINodeAllocatableCount`(Alpha 1.33, Beta 1.34, Beta 기본 on 1.35, **GA 1.36 locked**)가 `CSINode`의 이 값을 변경 가능하게 하고, `CSIDriver.nodeAllocatableUpdatePeriodSeconds`로 주기 갱신을 가능하게 합니다. 드라이버가 `csinode`를 갱신하는지 볼 때는 `kubectl get csinode <node> -o yaml`의 `.spec.drivers[*].allocatable`을 봅니다.

## 2. 접근 모드와 Multi-Attach — `Waiting for detach` 읽는 법

### 2.1 네 가지 접근 모드

접근 모드는 "이 볼륨을 어떤 방식으로 쓸 수 있는가"라는 선언이고, 문서가 강조하듯 **한 번에 한 모드로만** 마운트됩니다. 그리고 `ReadWriteOncePod`를 제외하면 쓰기 보호를 강제하지 않습니다. 문서 원문 그대로 "접근 모드가 ReadWriteOnce·ReadOnlyMany·ReadWriteMany여도 볼륨에 제약을 걸지 않는다"라서, 잘못된 조합의 결과는 드라이버·파일시스템의 런타임 오류로 드러납니다.

| 모드 | 약어 | 범위 | 같은 노드의 다중 Pod | 클러스터의 다른 노드 | EBS CSI 지원 |
|---|---|---|---|---|---|
| `ReadWriteOnce` | RWO | 단일 노드 | 가능 | 불가 | 지원 |
| `ReadWriteOncePod` | RWOP | 단일 Pod | 불가 | 불가 | 지원(1.29 GA, CSI 전용) |
| `ReadOnlyMany` | ROX | 여러 노드, 읽기 전용 | 가능 | 가능 | 미지원(드라이버 이슈 #2178) |
| `ReadWriteMany` | RWX | 여러 노드 | 가능 | 가능 | `Block` 모드 Multi-Attach(`io1`·`io2`·`io2a`, 같은 AZ)에서만 |

`ReadWriteOncePod`는 1.29에서 GA(Alpha 1.22)이고, CSI 볼륨에서만 동작합니다. 카운터는 `csi-provisioner` v3.0.0+, `csi-attacher` v3.3.0+, `csi-resizer` v1.3.0+가 필요합니다. RWO와 다른 점은 차단 시점입니다. RWO는 다른 노드에 붙어 있으면 Pod가 그 노드로 스케줄링된 뒤 attach 단계에서 `FailedAttachVolume`을 받지만, RWOP는 **스케줄링 단계에서** 거절되어 `FailedScheduling` 이벤트가 붙습니다.

```
0/5 nodes are available: 5 node has pod using PersistentVolumeClaim with the same name and ReadWriteOncePod access mode.
```

이 문구는 클러스터 전체 어디에도 그 PVC를 쓰는 Pod가 없다는 뜻이 아닙니다. PVC를 쓰는 Pod가 한 개라도 있으면(RWOP는 최대 1개) 스케줄러가 모든 노드에서 같은 이유로 막고, 이 메시지를 노드 수만큼 반복하는 것뿐입니다. 그 Pod가 지금 어느 노드에 있는지 찾아야 합니다.

EBS CSI에서 `ReadWriteMany`는 파일시스템이 아니라 `volumeMode: Block`의 EBS Multi-Attach 볼륨에만 허용됩니다. 문서는 애플리케이션 수준 I/O 펜싱이 없으면 데이터 유실·조용한 손상이 가능하다고 경고하고, `io1`·`io2`·`io2a`만 지원하며 `io2`를 권합니다. 일반 데이터베이스·웹 서비스에서 여러 Pod가 같은 데이터를 공유해야 한다면 EBS가 아니라 EFS 같은 공유 파일시스템 CSI를 검토해야 합니다.

### 2.2 Multi-Attach가 나는 이유 — RWO는 노드 단위다

RWO 볼륨은 "Pod 단위"가 아니라 "노드 단위"로 배타적입니다. attach/detach 컨트롤러는 블록 볼륨을 노드에 붙이기 전에 그 볼륨이 여러 노드에 동시에 붙어도 되는지 봅니다. PV의 `accessModes`에 `ReadWriteMany`나 `ReadOnlyMany`가 있을 때만 허용하고, RWO뿐이면 이미 다른 노드에 붙어 있는 경우 attach를 거절하며 기다립니다.

현장에서 `FailedAttachVolume`을 보는 전형적인 상황은 네 가지입니다.

1. **Deployment에 `replicas ≥ 2`로 같은 RWO PVC를 물림**: 두 번째 Pod가 다른 노드로 가면서 attach가 막힙니다.
2. **롤링 업데이트 겹침**: 새 Pod가 먼저 뜨고 옛 Pod가 다른 노드에서 종료 중일 때. Pod 삭제는 detach를 기다리지 않습니다.
3. **노드 장애 후 재스케줄**: 옛 노드의 kubelet이 살아 있지 않아 unmount·detach가 끝나지 않았을 때.
4. **강제 삭제된 Pod가 남긴 stale `VolumeAttachment`**: Pod 오브젝트만 사라졌고 노드 쪽 unmount가 확인되지 않았을 때.

이 중 1·2번은 설계 문제이고, 3·4번은 복구 절차 문제입니다. 둘을 같은 "Multi-Attach 오류"로 뭉뚱그리면 엉뚱한 `VolumeAttachment`를 지우게 됩니다.

### 2.3 1.37+ `Waiting for detach` — 문구가 바뀌었다

Kubernetes 1.37(2026-08-26)에 들어간 PR #138837("Clarify multi-attach events")이 `FailedAttachVolume` 이벤트의 접두사를 바꿨습니다. 이벤트 reason은 그대로 `FailedAttachVolume`이고, 본문만 바뀌었습니다. 1.36.4와 1.35.9 패치로도 백포트됐습니다(1.34 백포트는 이슈 기준 열려 있음).

| 상황 | 1.36.3·1.35.8 이전 | 1.36.4+·1.35.9+·1.37+ |
|---|---|---|
| 볼륨을 쓰는 Pod가 아직 다른 노드에 있음 | `Multi-Attach error for volume "pvc-…" Volume is already used by pod(s) db-0` | `Waiting for detach for volume "pvc-…" Volume is already used by pod(s) db-0` |
| 그 Pod가 다른 네임스페이스에만 있음 | `… Volume is already used by 1 pod(s) in different namespaces` | 같음(접두사만 `Waiting for detach for volume`) |
| Pod는 없고 다른 노드에만 붙어 있음 | `… Volume is already exclusively attached to one node and can't be attached to another` | `… Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node` |

두 번째 형태의 뒷부분이 "waiting on detach…"로 바뀐 것이 핵심입니다. 예전 문구는 "다른 노드에 붙을 수 없다"는 결과를 말했고, 새 문구는 "분리를 기다리는 중"이라는 현재 상태를 말합니다.

문구 변경은 로그·알림·자동화에 바로 영향을 줍니다. Kubernetes 이벤트 텍스트를 정규식으로 잡는 알림 규칙(`Multi-Attach error for volume`)은 1.36.4·1.35.9·1.37부터 아무것도 잡지 못합니다. 공개 이슈에도 영향 사례가 있습니다. Longhorn #14182는 강제 삭제된 Pod의 `VolumeAttachment`를 정리하는 로직이 이벤트에 `Multi-Attach error`와 옛 Pod 이름이 들어 있을 때만 동작하는데, 문구가 바뀐 버전에서는 그 Pod를 찾지 못해 정리가 안 되고 6분 강제 분리까지 기다리게 된다는 보고입니다. 업그레이드 전후로 이벤트 텍스트 기반 규칙과 스크립트부터 검색해 보는 것이 좋습니다.

### 2.4 진단 흐름 — 두 문구를 갈라서 본다

같은 `FailedAttachVolume`이라도 "쓰는 Pod가 남아 있음"과 "분리만 기다림"은 대응이 정반대입니다. 앞의 것은 워크로드를 손봐야 하고, 뒤의 것은 노드·kubelet 상태를 봐야 합니다.

```mermaid
flowchart TD
  E["Pod ContainerCreating<br/>FailedAttachVolume 이벤트"] --> M{"메시지 뒷부분"}
  M -->|"already used by pod(s) X"| P["X가 아직 다른 노드에 존재<br/>롤링 업데이트 겹침<br/>RWO 공유"]
  M -->|"already exclusively attached"| D["이전 노드에서 분리 대기<br/>kubelet · unmount<br/>노드 상태 확인"]
  P --> F1["X 종료 대기 · RWOP 전환<br/>Deployment는 Recreate<br/>단일 복제본"]
  D --> H{"이전 노드 살아 있나?"}
  H -->|"예"| F2["정상 종료·분리 대기<br/>VolumeAttachment<br/>수동 삭제 금지"]
  H -->|"아니오"| F3["전원 꺼짐 확인 후<br/>out-of-service taint<br/>6분 강제 분리<br/>또는 taint 즉시 분리"]
```

진단은 이벤트와 함께 `VolumeAttachment`에서 시작합니다. `VolumeAttachment`는 네임스페이스가 없는 클러스터 스코프 오브젝트라 `-n` 없이 조회하고, `spec.attacher`·`spec.nodeName`·`spec.source.persistentVolumeName`, `status.attached`·`status.attachError`·`status.detachError`를 봅니다.

```bash
kubectl get events -A --field-selector reason=FailedAttachVolume \
  --sort-by=.lastTimestamp | tail -20

kubectl get volumeattachment -o custom-columns=\
'NAME:.metadata.name,ATTACHER:.spec.attacher,PV:.spec.source.persistentVolumeName,\
NODE:.spec.nodeName,ATTACHED:.status.attached,DETACH_ERR:.status.detachError.message'
```

`status.attached: true`인데 `detachError`가 있거나, 삭제 중인데 finalizer(`external-attacher/<driver>`) 때문에 사라지지 않는 것이 "분리 대기"의 전형적인 모습입니다. 다만 `attached: true`가 노드 쪽 마운트 성공까지 뜻하지는 않습니다. `VolumeAttachment`는 컨트롤러 측 attach 작업의 의도와 결과를 적는 기록일 뿐입니다.

### 2.5 노드가 죽었을 때 — 6분 강제 분리와 out-of-service taint

공식 문서는 **Pod 삭제가 6분 동안 성공하지 못했고 그 시점에 노드가 비정상 상태이면 Kubernetes가 강제로 볼륨을 분리한다**고 적습니다. 이때 CSI 스펙이 요구하는 순서(`NodeUnstageVolume`·`NodeUnpublishVolume`이 모두 성공한 뒤에 `ControllerUnpublishVolume`)가 지켜지지 않았을 수 있어, 그 노드에 아직 쓰는 워크로드가 있으면 데이터가 손상될 수 있습니다. 그래서 `Waiting for detach`가 길어지는 것은 대개 데이터를 지키는 동작입니다.

선택지는 두 가지입니다.

- **강제 분리를 끄고 비정상 종료 절차를 쓴다**: kube-controller-manager의 `--disable-force-detach-on-timeout=true`. 노드가 죽었을 때는 문서의 비정상 노드 종료(Non-graceful node shutdown, 1.28 GA) 절차를 따릅니다. 노드가 **재부팅 중**이 아니라 실제로 **종료·전원 꺼짐** 상태임을 확인한 뒤 taint를 붙입니다.

  ```bash
  kubectl taint nodes ip-10-0-3-17 node.kubernetes.io/out-of-service=nodeshutdown:NoExecute
  ```

  toleration이 없는 Pod는 강제 삭제되고, 그 Pod들이 쓰던 볼륨 분리가 즉시 진행됩니다. 노드가 복구되고 Pod들이 다른 노드로 옮겨진 뒤 taint를 직접 지웁니다. 잘못된 노드에 taint를 붙이면 살아 있는 Pod가 강제 삭제되므로 먼저 상태를 확인해야 합니다.

- **기본값(6분 후 강제 분리)을 그대로 둔다**: 노드가 확실히 죽었고 다른 노드에서 곧바로 볼륨을 쓰기 시작하는 것이 원하는 동작이라면 기다립니다. 강제 분리 원인은 `attachdetach_controller_forced_detaches` 메트릭의 reason으로 구분됩니다(`out-of-service` taint인지 timeout인지).

절대 하지 말아야 할 일은 "빨리 뜨게 하려고" 살아 있거나 상태가 불확실한 노드의 `VolumeAttachment`를 지우는 것입니다. 오브젝트를 지워도 스토리지 백엔드의 attach는 남아 있을 수 있고, 그러면 같은 볼륨에 두 노드가 동시에 쓰게 됩니다. 노드가 확실히 펜싱(전원 차단·네트워크 격리)됐고 스토리지 쪽에서도 이전 attach가 정리됐다는 증거가 있을 때만 수동 정리를 합니다. 종료 순서와 Pod 종료 예산은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), 노드 상태·리소스는 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)에서 이어집니다.

## 3. StatefulSet과 PVC 생명주기 — 템플릿, 보존 정책, 업데이트 전략

### 3.1 `volumeClaimTemplates`와 PVC 이름 규칙

StatefulSet은 `spec.volumeClaimTemplates`의 각 템플릿마다 Pod 순번별 PVC를 하나씩 만듭니다. 이름은 `<템플릿 이름>-<StatefulSet 이름>-<순번>`이고, `db`라는 StatefulSet에 `data` 템플릿이 하나면 `data-db-0`, `data-db-1`, `data-db-2`가 생깁니다. 템플릿을 여러 개 두면(`data`, `wal`) Pod마다 PVC 두 개가 붙습니다. 같은 이름의 `volumes` 항목보다 `volumeClaimTemplates` 항목이 우선합니다.

중요한 제약은 **`volumeClaimTemplates`가 StatefulSet 생성 후 불변**이라는 점입니다. 용량·StorageClass·접근 모드를 바꾸려고 템플릿을 고치면 API 서버가 거절합니다.

```
The StatefulSet "db" is invalid: spec: Forbidden: updates to statefulset spec for
fields other than 'replicas', 'ordinals', 'template', 'updateStrategy',
'revisionHistoryLimit', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds'
are forbidden
```

그래서 기존 볼륨 확장은 템플릿이 아니라 PVC를 하나씩 패치해서 합니다(4.1절). 새 순번에도 늘어난 크기를 적용하고 싶으면 PVC를 모두 패치한 뒤 `kubectl delete statefulset db --cascade=orphan`으로 StatefulSet만 지우고( Pod와 PVC는 남음) 고친 템플릿으로 다시 만듭니다. 이런 절차가 필요한 변경은 GitOps에서 특히 걸립니다. [GitOps·Argo CD 프로덕션 설계](/posts/gitops-argocd-production-design/)처럼 매니페스트를 그대로 적용하는 구조라면, 템플릿 변경과 PVC 패치를 분리해 순서를 정해 두어야 합니다.

### 3.2 `persistentVolumeClaimRetentionPolicy` — PVC를 누가 지우나

`StatefulSetAutoDeletePVC` 기능은 1.23 Alpha, 1.27 Beta를 거쳐 **1.32부터 Stable**(기본 on)입니다. `spec.persistentVolumeClaimRetentionPolicy`에 두 정책이 있고 기본값은 둘 다 `Retain`입니다.

| 정책 | `Retain`(기본) | `Delete` |
|---|---|---|
| `whenDeleted` | StatefulSet을 지워도 PVC는 남음 | StatefulSet을 지우면 그 템플릿의 PVC가 Pod 종료 후 삭제됨 |
| `whenScaled` | 스케일 다운해도 PVC는 남음 | 순번이 `replicas` 이상인 Pod의 PVC만 삭제됨 |

동작 방식은 ownerReference 기반입니다. StatefulSet 컨트롤러가 PVC에 ownerReference를 붙이고, 가비지 컬렉터가 Pod가 종료된 뒤에 PVC를 지웁니다. 그래야 Pod가 볼륨을 깨끗하게 unmount한 뒤 PVC·PV·백엔드가 삭제됩니다. `whenDeleted: Delete`면 모든 PVC에 StatefulSet 인스턴스 ownerReference가 붙고, `whenScaled: Delete`면 축출 대상(condemned) Pod가 먼저 PVC의 owner가 된 뒤 삭제됩니다.

문서가 경고하는 함정은 **컨트롤러가 죽은 사이 축출 대상 Pod를 강제 삭제하는 경우**입니다. 컨트롤러가 ownerReference를 다 붙이기 전에 Pod가 강제 삭제되면, 이미 볼륨을 쓰던 Pod가 있는데 PVC가 GC 대상이 될 수 있습니다. 컨트롤러가 다시 올라와 ownerReference를 검증할 때까지 기다리거나, 불가피하면 PVC의 ownerReference를 직접 확인하라고 문서는 적습니다.

또 하나, 보존 정책과 PV 회수 정책은 따로 놉니다. 동적 프로비저닝 PV의 `reclaimPolicy` 기본값은 `Delete`입니다. `whenDeleted: Delete` + StorageClass `reclaimPolicy: Delete` 조합이면 StatefulSet을 지우는 순간 PVC → PV → EBS 볼륨까지 사라집니다. 데이터베이스처럼 "StatefulSet은 재배포하지만 데이터는 남긴다"가 필요한 곳은 보통 이렇게 둡니다.

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Retain
```

`whenScaled: Delete`는 StatefulSet을 정말 일시적인 워커·큐 컨슈머처럼 순번마다 데이터가 없을 때만 씁니다. 이 경우에도 백업용 스냅샷이나 `Retain` PV 정책이 있는지 확인합니다.

### 3.3 `maxUnavailable`·`partition`·`podManagementPolicy`

`spec.updateStrategy.rollingUpdate.maxUnavailable`은 롤링 업데이트 중 동시에 내려갈 수 있는 Pod 수입니다. 정수 또는 퍼센트, 0은 안 되고 기본값은 1입니다. 적용 범위는 **업데이트 범위**(순번 `partition` 이상 `replicas−1` 이하)이고, 퍼센트는 전체 replicas가 아니라 이 범위 크기(`replicas − partition`) 기준으로 계산합니다. 버전별 기본값이 한 번 꺾였다는 점을 꼭 기억해야 합니다.

| Kubernetes | 기능 게이트 상태 | 기본값 |
|---|---|---|
| 1.24 ~ 1.34 | Alpha | `false` |
| 1.35.0 ~ 1.35.3 | Beta | `true` |
| 1.35.4 ~ 1.36 | Beta(회귀) | `false` |
| 1.37 ~ 1.38 | Beta | `true` |

같은 기능이 1.35.0에서 기본 on이 됐다가 1.35.4에서 다시 off가 됐기 때문에, 1.35.4~1.36 클러스터에서는 `maxUnavailable`을 설정해도 잠금 해제 전에는 적용되지 않습니다. `partition`이 `replicas`보다 크면 템플릿을 바꿔도 어떤 Pod도 업데이트되지 않고, `partition`보다 작은 순번의 Pod는 지워져도 이전 리비전으로 다시 만들어집니다. 카나리·단계적 롤아웃에 쓸 수 있습니다.

`maxUnavailable`의 효과는 `podManagementPolicy`에 따라 다릅니다. `OrderedReady`(기본)는 Pod를 하나씩 만들고 Ready를 기다리므로, `maxUnavailable`을 올려도 "동시에 내려가되 하나가 Ready일 때 다음"이라는 원래 순서가 남아 효과가 제한적입니다. `Parallel`은 `maxUnavailable`만큼 Pod를 동시에 종료·생성할 수 있지만("bursting") Ready 순서가 뒤섞일 수 있어 엄격한 순서가 필요한 앱에는 맞지 않습니다. 퍼센트로 적는 경우 API 레퍼런스는 반올림을 "내림"으로, 개념 문서는 "올림"으로 적어 두었으니, 운영에서는 정수로 명시하는 편이 안전합니다.

### 3.4 `Recreate` 전략 (1.38 Beta)과 멈춘 롤아웃

1.37에서 Alpha(기본 off)로 들어온 `StatefulSetRecreateStrategy`가 **1.38에서 Beta·기본 on**이 됐습니다. `spec.updateStrategy.type: Recreate`로 두면 모든 Pod를 한꺼번에 지우고, 전부 종료될 때까지 기다린 뒤, `podManagementPolicy`에 따라(`OrderedReady`면 순번 오름차순 하나씩, `Parallel`이면 한꺼번에) 새 Pod를 만듭니다. 구버전과 신버전이 동시에 뜨는 순간이 없으므로 **다운타임을 감수**하는 대신 호환되지 않는 디스크 포맷 변경이나 단일 리소스 독점이 필요한 앱에 맞습니다. PVC는 지우지 않고 Pod만 지웁니다. 끄려면 kube-controller-manager와 kube-apiserver 양쪽에서 기능 게이트를 false로 둡니다.

`RollingUpdate` + `OrderedReady`의 고질적인 문제도 함께 기억합니다. 템플릿을 잘못된 이미지·설정으로 바꾸면 그 Pod가 Ready가 되지 못하고, 컨트롤러는 다음 Pod로 넘어가지 못합니다. 템플릿을 되돌려도 문서가 말하는 "known issue" 때문에 망가진 Pod를 손으로 지우기 전까지 컨트롤러가 되돌리지 못합니다. 이때는 문제 Pod를 삭제해 `OrderedReady` 순서를 다시 돌리거나, 1.38 이상에서는 `Recreate` 전략이 선택지가 됩니다.

### 3.5 PVC `Unused` condition — 안 쓰는 볼륨 찾기

`PersistentVolumeClaimUnusedSinceTime`(KEP-5541)은 1.36 Alpha, **1.37 Beta(기본 on)**입니다. PVC 보호 컨트롤러가 모든 PVC에 `Unused` condition을 붙이는데, 상태 뜻은 다음과 같습니다.

| 상태 | reason | 뜻 |
|---|---|---|
| `Unused=True` | `NoPodsUsingPVC` | 이 PVC를 참조하는 비종료(non-terminal) Pod가 없음. `lastTransitionTime`이 "안 쓰게 된 시각" |
| `Unused=False` | `PodUsingPVC` | 하나 이상의 비종료 Pod가 참조 중. `lastTransitionTime`이 "쓰기 시작한 시각" |

세부 규칙이 실무적으로 중요합니다. 종료된 Pod(`Succeeded`·`Failed`)는 사용 중으로 세지 않지만, **Pending Pod(스케줄이 안 된 Pod 포함)는 사용 중으로 셉니다.** 의도만 있어도 사용 중이라는 뜻입니다. 여러 Pod가 참조하면 마지막 비종료 Pod가 사라졌을 때만 `True`로 바뀌고, `deletionTimestamp`가 붙은 삭제 중 PVC는 갱신되지 않습니다. 또 컨트롤러 처리 지연이나 기능을 늦게 켠 경우 때문에 표시된 기간이 실제 미사용 기간보다 짧을 수 있습니다.

```bash
kubectl get pvc -A -o custom-columns=\
'NS:.metadata.namespace,NAME:.metadata.name,UNUSED:.status.conditions[?(@.type=="Unused")].status,SINCE:.status.conditions[?(@.type=="Unused")].lastTransitionTime'
```

`UNUSED`가 `True`이고 `SINCE`가 30일보다 오래된 PVC를 별도 백업이나 사람 확인 뒤 정리하면, Pod를 지우고 남은 고아 PVC를 찾는 크론잡·스크립트를 대신할 수 있습니다.

### 3.6 StatefulSet 예시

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

데이터베이스 StatefulSet의 복제·페일오버 설계는 [PostgreSQL HA·Patroni 복제와 페일오버](/posts/postgresql-ha-patroni-replication-failover-design/), 순번이 늘고 줄 때의 오토스케일링은 [Kubernetes 오토스케일링(HPA·KEDA·Karpenter) 실무 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)에 이어 두었습니다.

## 4. 무중단 볼륨 확장과 VolumeAttributesClass — EBS CSI v1.70.0 기준

### 4.1 온라인 볼륨 확장

CSI 볼륨 확장은 1.24부터 안정 기능이고 기본 활성입니다. 조건은 StorageClass의 `allowVolumeExpansion: true` 하나입니다. PVC의 `spec.resources.requests.storage`를 더 큰 값으로 고치면 기존 볼륨을 늘리며, **새 PV를 만들지는 않습니다.** PV의 `capacity`를 직접 고치면 오히려 안 됩니다. PV 용량과 PVC 요청이 같아지면 컨트롤러가 "이미 늘어난 것"으로 보고 리사이즈하지 않습니다.

용량 확장에서 문서가 못 박는 규칙은 다음과 같습니다.

- **축소는 지원하지 않습니다.** PVC를 현재 크기보다 작게 바꿀 수 없습니다.
- **파일시스템이 있는 볼륨은 XFS·Ext3·Ext4만** 리사이즈할 수 있습니다. 파일시스템 확장은 Pod가 시작할 때, 또는 온라인 확장을 지원하는 파일시스템이면 실행 중에 이뤄집니다. 사용 중인 PVC는 Pod를 다시 만들 필요가 없지만, 사용 중이지 않은 PVC는 그 PVC를 쓰는 Pod가 떠야 확장이 끝납니다.
- **실패 후 재시도**: 드라이버가 너무 큰 값이라 거절하면 계속 재시도합니다. 이때 이전 요청 값보다는 작지만 **현재 `.status.capacity`보다는 큰** 값으로 다시 요청해 확장을 시도할 수 있습니다.
- **상태 확인**: `.status.allocatedResourceStatuses`의 `storage` 키에 `ControllerResizeInProgress`, `ControllerResizeFailed`, `NodeResizePending`, `NodeResizeInProgress`, `NodeResizeFailed` 중 하나가 들어갑니다. `NodeResizePending`은 컨트롤러 쪽 확장은 끝났고 노드(파일시스템) 확장이 남았다는 뜻이라, Pod가 그 볼륨을 마운트할 때 kubelet이 처리합니다.

`RecoverVolumeExpansionFailure`(실패한 확장에서 더 작은 값으로 재시도하는 기능)는 1.34에서 GA·locked가 됐고 **1.38에서 기능 게이트가 제거**됐습니다. 업그레이드 전 `--feature-gates`에서 이 이름을 빼지 않으면 컴포넌트가 `unrecognized feature gate`로 뜨지 않습니다. 기능 자체는 그대로 남습니다.

```bash
kubectl patch pvc data-db-0 -n prod \
  -p '{"spec":{"resources":{"requests":{"storage":"150Gi"}}}}'

kubectl get pvc data-db-0 -n prod -o jsonpath=\
'{.status.capacity.storage}{"\t"}{.status.allocatedResourceStatuses}{"\n"}'
```

### 4.2 VolumeAttributesClass — 볼륨 성능 속성은 "클래스"로 바꾼다

용량은 크기만 늘릴 수 있지만, 실제 운영에서는 IOPS·throughput·볼륨 타입도 바꾸고 싶습니다. 예전에는 EBS CSI의 `volume-modifier-for-k8s` 사이드카로 PVC **annotation**(`ebs.csi.aws.com/volumeType`, `ebs.csi.aws.com/iops` 등)을 보고 바꿨지만, 이제는 Kubernetes 네이티브 API인 **`VolumeAttributesClass`(VAC)** 가 표준입니다.

VAC는 `storage.k8s.io/v1`의 클러스터 스코프 오브젝트입니다. 이력은 Alpha 1.29 → Beta 1.31 → **GA 1.34** → **1.36부터 locked**(게이트 제거는 1.39 목표 PR #145111)입니다. `storage.k8s.io/v1alpha1`은 1.35에서 서빙이 중단됐고, `v1beta1`은 1.37에서 제거됐습니다. 즉 1.37 이상에서는 `storage.k8s.io/v1`만 씁니다.

- VAC에는 `driverName`과 `parameters`가 있고(파라미터 512개, 키·값 합쳐 256 KiB 상한), **클래스의 `parameters`는 만든 뒤 바꿀 수 없습니다.** 값이 다르면 새 VAC를 만들고 PVC가 가리키는 클래스 **이름**을 바꿉니다.
- PVC에는 `spec.volumeAttributesClassName`이 생겼고, 이 값은 언제든 바꿀 수 있습니다. 빈 문자열·nil은 VAC 없음입니다.
- CSI 드라이버가 `MODIFY_VOLUME` capability를 구현해야 하고, `external-resizer`가 수정 컨트롤러 역할을 합니다(csi-resizer v2.3.0·csi-provisioner v6.4.0은 VAC 기본 활성).

수정 요청의 상태는 PVC `status`에서 읽습니다. 세 필드를 구분하는 것이 핵심입니다.

| 필드 | 뜻 |
|---|---|
| `.spec.volumeAttributesClassName` | 사용자가 원하는 목표 VAC |
| `.status.currentVolumeAttributesClassName` | 마지막으로 **적용 완료**된 VAC |
| `.status.modifyVolumeStatus.status` | `Pending`(VAC 없음 등 조건 미충족) · `InProgress` · `Infeasible`(드라이버가 거부) |
| `.status.modifyVolumeStatus.targetVolumeAttributesClassName` | 현재 reconcile 중인 VAC |

성공하면 external-resizer가 PV의 `.spec.volumeAttributesClassName`을 먼저 갱신하고, PVC의 `currentVolumeAttributesClassName`을 새 값으로 올린 뒤 `modifyVolumeStatus`를 비웁니다. `Infeasible`은 요청 값이 드라이버에 의해 거부된 상태라 유효한 VAC를 지정하거나, `spec.volumeAttributesClassName`을 이전 값으로 되돌려 수정 자체를 취소합니다.

EBS CSI에서 VAC 파라미터는 `type`(볼륨 타입), `iops`, `throughput`, `trimOnAttach`, 그리고 태그(`tagSpecification_1`…)입니다. VAC 파라미터는 StorageClass의 같은 파라미터보다 우선하고, **PVC에 VAC가 붙으면 예전 annotation 방식 수정은 무시·차단**됩니다.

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

### 4.3 수정 흐름과 막히는 지점

```mermaid
flowchart TD
  PATCH["PVC 패치<br/>용량 ↑ 또는 VAC 변경"] --> RES["external-resizer"]
  RES --> CHECK{"드라이버 응답"}
  CHECK -->|"VAC 없음"| PEND["modifyVolumeStatus<br/>Pending"]
  CHECK -->|"거부"| INF["Infeasible<br/>이전 VAC로 되돌리면 취소"]
  CHECK -->|"수락"| PROG["InProgress<br/>ModifyVolume RPC 호출"]
  PROG -->|"완료"| DONE["PVC status 갱신<br/>PV spec 갱신<br/>modifyVolumeStatus 해제"]
  PROG -->|"파일시스템 확장 필요"| NODE["NodeResizePending<br/>NodeResizeInProgress<br/>마운트 시 xfs_growfs · resize2fs"]
  NODE --> DONE
```

여기서 놓치기 쉬운 것은 **용량 확장과 VAC 변경을 따로 하지 말고 한 번의 패치로 합치는 것**입니다. EBS는 한 볼륨에 대해 수정이 완료(`completed`)된 뒤에만 다음 수정을 시작할 수 있고, 수정 횟수에도 제한이 있습니다(4.4절). 크기와 IOPS를 각각 패치하면 두 번의 수정 기회를 쓰고, 수정이 느리면 그만큼 기다리게 됩니다. AWS 블로그도 크기 증가와 VAC 변경을 하나의 JSON 패치로 보내는 예를 보여 줍니다.

```bash
kubectl patch pvc data-db-0 -n prod --type=json -p '[
  {"op":"replace","path":"/spec/volumeAttributesClassName","value":"gp3-12000"},
  {"op":"replace","path":"/spec/resources/requests/storage","value":"200Gi"}
]'
```

### 4.4 EBS CSI v1.70.0·`gp3`·`volume-modifier-for-k8s` EOL·수정 한도

**AWS EBS CSI Driver v1.70.0**(2026-12-12, Helm 차트 2.70.0)의 업그레이드 노트에서 가장 중요한 것은 `volume-modifier-for-k8s`의 수명 종료입니다.

- `awslabs/volume-modifier-for-k8s`는 네이티브 `VolumeAttributesClass`로 대체되어 deprecated되고, **2027-01-31 이후 지원이 끝납니다**(보안·버그 수정도 그날까지). 다음 릴리스에서는 Helm 차트에서 아예 제거됩니다.
- 차트는 `controller.volumeModificationFeature.enabled=true`이면 **렌더에 실패**합니다. 임시로 되살리려면 `controller.volumeModificationFeature.acknowledgeDeprecation=true`를 함께 줍니다. v1.70.0 `values.yaml`에서 `volumeModificationFeature.enabled`의 기본값은 `false`입니다.
- 그 밖의 변경: Windows 노드에서 csi-proxy v1.3.0 이상일 때 볼륨 작업이 실패하던 문제 수정(#3138), 느린 attach·detach 중 상태 폴링 주기 조정(#3154), 컨테이너 권한 축소(#3130), Helm 파라미터 `node.probeDirVolume` 제거. 사이드카는 `volume-modifier-for-k8s` v0.10.0-eksbuild.1, `csi-attacher` v4.13.1-eksbuild.1, `livenessprobe` v2.20.1-eksbuild.1로 올라갔습니다.

전환 방법은 PVC annotation을 VAC로 옮기고 사이드카를 끄는 것입니다.

| 항목 | `volume-modifier-for-k8s`(종료 예정) | `VolumeAttributesClass`(현행) |
|---|---|---|
| 요청 위치 | PVC annotation (`ebs.csi.aws.com/iops` 등) | PVC `.spec.volumeAttributesClassName` → VAC 오브젝트 |
| 재사용·버전 관리 | annotation 문자열을 PVC마다 반복 | VAC 이름으로 Git에서 버전 관리 |
| 감사·권한 | PVC 편집 권한만 있으면 됨 | VAC 생성·관리 권한을 RBAC로 분리 |
| 태그 수정 | 불가 | 지원(`tagSpecification_N`, 태그 전용 수정은 ModifyVolume API를 부르지 않아 한도와 무관) |
| 앞으로의 지원 | 2027-01-31 종료 | GA(1.34)·locked(1.36) |

**`gp3` 기본값**: EBS CSI는 `type`을 생략하면 `gp3`로 만듭니다(v0.8.0부터). AWS 문서 기준 `gp3`는 볼륨 크기와 무관하게 **3,000 IOPS·125 MiB/s**가 스토리지 요금에 포함되고, `gp2`보다 GiB당 20% 저렴합니다(예: `$0.08/GiB-month` vs `$0.10`). 추가 성능은 별도 과금으로 최대 80,000 IOPS(500 IOPS/GiB, 160 GiB 이상에서 상한)와 2,000 MiB/s(프로비저닝 IOPS당 0.25 MiB/s, 8,000 IOPS·16 GiB 이상)까지 올릴 수 있고, 크기는 1 GiB~64 TiB입니다(Outposts는 16,000 IOPS·1,000 MiB/s·16 TiB). 드라이버 파라미터 표에는 2026년 현재 `gp3a`(General Purpose Adaptive SSD), `io2a` 타입도 들어 있으니, 신형 볼륨 타입을 쓰는 팀은 StorageClass·VAC의 `type` 값을 드라이버 문서와 맞춥니다.

**EBS 수정 한도**(2026-01-15 변경): 예전의 고정 6시간 쿨다운이 사라지고, **롤링 24시간 안에 볼륨당 최대 4회**로 바뀌었습니다. 조건은 두 가지입니다. ① 이전 수정이 `completed`에 도달해야 다음 수정을 시작할 수 있고, ② 볼륨이 `in-use` 또는 `available` 상태여야 합니다. 한도를 넘으면 `VolumeModificationRateExceeded` 오류가 "다음 수정 가능 시각"과 함께 돌아옵니다. 수정은 best-effort로, 몇 분에서 몇 시간까지 걸립니다(1 TiB 볼륨 기준 보통 최대 6시간). 크기 증가는 `optimizing` 상태에 들어서는 순간(보통 몇 초) 볼륨에 반영되지만, 성능은 수정이 `completed`가 돼야 나옵니다. 그래서 트래픽 피크 전에 미리 시작하고, 여러 단계로 조금씩 올리기보다 필요한 값을 한 번에 요청합니다.

## 5. VolumeSnapshot과 VolumeGroupSnapshot — 백업과 복원

### 5.1 구성 요소와 버전

VolumeSnapshot 계열은 코어 API가 아니라 **CRD**(`snapshot.storage.k8s.io/v1`)이고 CSI 드라이버에서만 동작합니다. `VolumeSnapshot`(요청), `VolumeSnapshotContent`(실제 스냅샷 핸들), `VolumeSnapshotClass`(드라이버·`deletionPolicy`·파라미터) 세 가지로 PV·PVC 구조를 그대로 미러링합니다. 컨트롤 플레인의 snapshot-controller가 `VolumeSnapshot`↔`VolumeSnapshotContent` 바인딩과 생성을 관리하고, 드라이버 옆의 `csi-snapshotter` 사이드카가 실제 `CreateSnapshot`·`DeleteSnapshot`을 호출합니다. validation webhook은 배포판이 설치합니다.

VolumeSnapshot v1은 1.20부터 GA입니다. 여러 PVC를 한 시점에 찍는 `VolumeGroupSnapshot`은 Alpha 1.27 → Beta 1.32 → Beta 1.34 → **1.36 GA**로, API가 `groupsnapshot.storage.k8s.io/v1`입니다.

**external-snapshotter v8.7.1**(2026-11-23)이 최신 릴리스입니다. v8.7.1은 Go 1.26.11로 빌드해 CVE-2026-97054·CVE-2026-111943를 수정했고(#1534), v8.7.0(2026-10-13)에서 `VolumeGroupSnapshot` 기능 게이트를 켰습니다(8.7.1 `features.go`에서 `CSIVolumeGroupSnapshot`은 `GA`, 기본 `true`). 지원 범위는 Kubernetes 1.25 이상, CSI spec 1.0~1.13입니다. v8.6.0에서 VolumeGroupSnapshot API가 v1으로 올라갔고, 8.7.1은 v1과 함께 v1beta1·v1beta2도 서빙합니다. 그룹 스냅샷 CRD가 클러스터에 없으면 snapshot-controller·csi-snapshotter는 **경고만 로그에 남기고** 그룹 스냅샷 지원만 끈 채로 기동합니다(치명 오류 아님). 경고를 없애려면 `--feature-gates=CSIVolumeGroupSnapshot=false`를 줍니다. 그룹 스냅샷 검증은 CEL로 옮겨졌고, validation webhook은 `VolumeGroupSnapshotClass`의 "드라이버당 기본 클래스 1개" 검사 정도만 남아 다음 릴리스에 제거될 예정입니다.

### 5.2 VolumeSnapshot 만들고 복원하기

`VolumeSnapshotClass`는 필드를 만든 뒤 **수정할 수 없고**, `deletionPolicy`는 필수(기본값 없음)입니다. 동적 스냅샷은 클래스의 `deletionPolicy`를 물려받습니다. `Delete`면 `VolumeSnapshot`을 지울 때 `VolumeSnapshotContent`와 스토리지의 실제 스냅샷이 함께 지워지고, `Retain`이면 둘 다 남아 수동 회수 대상이 됩니다. 백업용으로 오래 보관할 스냅샷은 `Retain` 클래스를 따로 두는 것이 안전합니다. 기본 클래스는 `snapshot.storage.kubernetes.io/is-default-class: "true"` annotation으로 지정하고, **드라이버당 하나만** 둡니다(한 드라이버에 기본 클래스가 둘이면 스냅샷 생성이 실패합니다).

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

스냅샷이 진행되는 동안에는 원본 PVC가 "스냅샷 소스로 사용 중"으로 보호되어, 그 PVC를 지워도 스냅샷이 `readyToUse`가 되거나 중단될 때까지 삭제가 미뤄집니다.

```mermaid
sequenceDiagram
  participant U as 사용자
  participant SC as snapshot-controller
  participant SN as csi-snapshotter
  participant EP as external-provisioner
  participant EBS as EBS CSI
  U->>SC: VolumeSnapshot 생성
  SC->>SN: VolumeSnapshotContent 생성
  SN->>EBS: CreateSnapshot
  EBS-->>SN: snapshot_id · size_bytes
  SN-->>SC: restoreSize · readyToUse=true
  Note over U,EBS: 복원은 새 PVC의 dataSource로 진행
  U->>EP: PVC 생성 · dataSource에 VolumeSnapshot
  EP->>EBS: CreateVolume · 스냅샷 소스
  EBS-->>EP: 새 볼륨 생성 완료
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

복원에서 가장 자주 나는 실수는 크기입니다. API 정의는 `VolumeSnapshot.status.restoreSize`가 지정되어 있으면 복원 볼륨 크기가 **그보다 작아서는 안 된다**고 못 박습니다(작으면 복원 실패). 원본보다 작은 PVC를 요청하지 말고, `kubectl get volumesnapshot -o wide`의 `RESTORESIZE`를 확인합니다. EBS CSI의 `VolumeSnapshotClass` 파라미터에는 `fastSnapshotRestoreAvailabilityZones`(Fast Snapshot Restore), `lockMode`(governance/compliance)·`lockDuration`·`lockExpirationDate`·`lockCoolOffPeriod`(EBS Snapshot Lock), `outpostArn`이 있습니다. FSR·잠금 API 호출이 실패하면 드라이버는 요청을 실패 처리하고 스냅샷을 지웁니다. 랜섬웨어 대비로는 잠금 클래스(`governance` 또는 기간을 정한 `compliance` — 준수 모드는 쿨오프 기간이 끝나기 전에는 삭제 불가)를 쓰는 것이 실무적입니다.

### 5.3 VolumeGroupSnapshot — 여러 PVC를 한 시점에

볼륨이 여러 개인 앱(데이터, 로그, WAL)에서 각 PVC를 따로 스냅샷하면 시점이 어긋나 복원 후 정합성이 깨집니다. `VolumeGroupSnapshot`은 label selector로 고른 PVC 묶음에 대해 스토리지가 한 번에 그룹 스냅샷을 찍고, 그룹 스냅샷마다 PVC 수만큼 `VolumeSnapshot`을 자식으로 만들어 줍니다. 스냅샷은 **crash-consistent**이지 application-consistent가 아닙니다. 애플리케이션을 정지(quiesce)하지 않고도 일관된 시점을 얻는 것이 목적이지만, 데이터베이스라면 WAL 아카이빙·PITR과 함께 봐야 합니다([PostgreSQL 백업·PITR·DR 설계](/posts/postgresql-backup-pitr-dr-design/)).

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

복원은 그룹을 한 번에 되살리는 API가 따로 있는 것이 아니라, 그룹 스냅샷이 만든 자식 `VolumeSnapshot`을 각 PVC의 `dataSource`로 지정해 하나씩 복원합니다.

```bash
kubectl get volumegroupsnapshot -n prod
kubectl get volumesnapshot -n prod -o jsonpath=\
'{range .items[?(@.metadata.ownerReferences[0].name=="db-group-20261227")]}{.metadata.name}{"\n"}{end}'
```

지원 여부는 드라이버에 달렸습니다. CSI 드라이버가 GroupController 서비스(`CreateVolumeGroupSnapshot`·`DeleteVolumeGroupSnapshot`·`GetVolumeGroupSnapshot`, capability `CREATE_DELETE_GET_VOLUME_GROUP_SNAPSHOT`)를 구현해야 합니다. **AWS EBS CSI는 2026년 12월 현재도 그룹 스냅샷을 구현하지 않습니다**(aws-ebs-csi-driver 이슈 #2350, frozen). 유지보수자가 AWS `CreateSnapshots` API 구조 때문에 CSI 스펙에 맞게 구현하기 어렵다고 밝혔습니다. Ceph RBD·CephFS처럼 그룹 스냅샷을 구현한 드라이버에서 쓸 수 있고, EBS에서는 일반 `VolumeSnapshot`을 쓰되 애플리케이션 정지나 PITR로 정합성을 확보해야 합니다.

### 5.4 스냅샷 운영에서 자주 걸리는 것

| 증상 | 원인 | 대응 |
|---|---|---|
| `VolumeSnapshot`이 `READYTOUSE=false`에서 멈춤 | 스냅샷 CRD·snapshot-controller·csi-snapshotter 미설치, RBAC 부족, 드라이버 미지원 | `kubectl describe volumesnapshot`, snapshot-controller·csi-snapshotter 로그, CRD 설치 여부 확인 |
| 기본 클래스가 선택되지 않음 | PVC의 StorageClass 드라이버와 맞는 기본 `VolumeSnapshotClass`가 없음 | 드라이버별 기본 클래스 1개 지정 |
| 기본 클래스가 여럿이라 실패 | 같은 드라이버에 `is-default-class=true`가 2개 이상 | 하나만 남김 |
| 복원 PVC가 Pending | PVC 크기가 `restoreSize`보다 작음, StorageClass·접근 모드 불일치 | 크기를 `restoreSize` 이상으로, 원본과 같은 드라이버 |
| `VolumeSnapshot`만 지웠는데 스냅샷이 남음 | 클래스 `deletionPolicy: Retain` | 의도된 동작. `VolumeSnapshotContent`를 수동 정리 |
| 그룹 스냅샷이 생성 안 됨 | 그룹 스냅샷 CRD 없음, 드라이버가 GroupController 미구현(EBS 등) | CRD 설치·드라이버 지원 여부 확인. EBS는 개별 스냅샷·PITR로 대체 |

## 6. 진단 런북과 체크리스트 12항목

### 6.1 증상별로 먼저 치는 명령

| 증상 | 명령 | 볼 것 |
|---|---|---|
| PVC `Pending` | `kubectl describe pvc <pvc> -n <ns>` | `waiting for first consumer`, 이벤트, `storageClassName`, `volumeAttributesClassName` |
| Pod `FailedScheduling` | `kubectl describe pod <pod> -n <ns>` | RWOP 충돌 문구, 토폴로지·`allowedTopologies` 불일치 |
| Pod `ContainerCreating` 지속 | `kubectl get events -A --field-selector reason=FailedAttachVolume` | `Waiting for detach` 뒤의 두 형태 구분 |
| attach/detach 상태 | `kubectl get volumeattachment`, `kubectl describe volumeattachment <name>` | `ATTACHED`, `attachError`·`detachError`, finalizer |
| 노드 attach 한도 | `kubectl get csinode <node> -o yaml` | `.spec.drivers[*].allocatable.count` |
| CSI 드라이버 설정 | `kubectl get csidriver -o wide` | `ATTACHREQUIRED`(기본 true), `FSGROUP`·`PODINFOONMOUNT` |
| 확장이 안 됨 | `kubectl get pvc <pvc> -o jsonpath='{.status.allocatedResourceStatuses}'` | `ControllerResizeFailed`·`NodeResizePending`, `allowVolumeExpansion` |
| VAC 미적용 | `kubectl get pvc <pvc> -o jsonpath='{.status.modifyVolumeStatus}'`, `kubectl get volumeattributesclass` | `Pending`·`Infeasible`·`InProgress`, 목표 VAC 존재 여부 |
| 안 쓰는 PVC 찾기 | 3.5절의 `Unused` condition 조회 | `status`·`lastTransitionTime` |
| 스냅샷 상태 | `kubectl get volumesnapshot -n <ns>`·`kubectl describe volumesnapshot` | `READYTOUSE`, `RESTORESIZE`, 이벤트 |
| 그룹 스냅샷 | `kubectl get volumegroupsnapshot -n <ns>` | `READYTOUSE`, 자식 스냅샷, 이벤트 |
| 죽은 노드 정리 | `kubectl get node <node> -o jsonpath='{.spec.taints}'` | `node.kubernetes.io/out-of-service` 유무, 실제 전원 상태 |

### 6.2 증상별 원인과 대응

| 증상·이벤트 | 흔한 원인 | 대응 |
|---|---|---|
| `PVC Pending`, `waiting for first consumer to be created before binding` | `WaitForFirstConsumer`인데 Pod가 없음, 또는 Pod가 `nodeName`으로 스케줄러를 우회 | Pod를 정상 스케줄러로 띄우고 `nodeSelector` 사용 |
| `FailedScheduling … ReadWriteOncePod access mode` | 같은 RWOP PVC를 쓰는 다른 Pod가 어딘가에 존재 | 그 Pod(종료 중 포함)를 찾아 정리. 새 Pod는 스케줄되지 않음 |
| `Waiting for detach … already used by pod(s) X` | 롤링 업데이트 겹침, Deployment 다중 복제본이 RWO 공유 | X 종료 대기. 단일 작성자면 RWOP, Deployment는 `Recreate`·단일 복제본 |
| `Waiting for detach … already exclusively attached to one node` | 옛 Pod는 사라졌지만 옛 노드 unmount·detach 대기 | 노드 kubelet·마운트 상태 확인. 살아 있으면 기다림, 꺼졌으면 taint |
| 노드 장애 후 Pod가 계속 `Terminating`·`ContainerCreating` | 노드 kubelet 미응답, `VolumeAttachment` 잔존 | 노드 전원 꺼짐 확인 후 `out-of-service` taint, 복구 후 제거 |
| PVC 삭제가 `Terminating`에서 안 끝남 | `kubernetes.io/pvc-protection` finalizer, 쓰는 Pod 존재 | 쓰는 Pod 확인·제거. finalizer 강제 제거는 최후 수단 |
| 확장이 `ControllerResizeFailed` | 드라이버 한도·용량 초과, 파일시스템 비지원 | 원인 해결 후 현재 `status.capacity`보다 큰 값으로 재시도. 축소 불가 |
| `modifyVolumeStatus: Pending` | 지정한 VAC가 없음 | VAC 생성·이름 확인 |
| `modifyVolumeStatus: Infeasible` | 드라이버가 파라미터 거부 | 유효한 VAC로 바꾸거나 spec을 이전 VAC로 되돌려 취소 |
| EBS 수정 오류 `VolumeModificationRateExceeded` | 24시간 안에 이미 4회, 또는 이전 수정이 미완료 | 오류의 다음 가능 시각 확인. 크기·IOPS를 한 번에 요청 |
| StatefulSet 롤아웃이 멈춤 | 새 템플릿 Pod가 Ready가 안 됨, `OrderedReady` 대기 | 문제 Pod 삭제로 롤백 유도, 1.38+이면 `Recreate` 검토 |
| 스케일 다운 후 PVC가 남음 | `whenScaled` 기본 `Retain` | 의도이면 유지. `Delete`로 바꿀 땐 PV `reclaimPolicy`와 스냅샷 확인 |

### 6.3 체크리스트 12항목

1. **바인딩 모드**: AZ 같은 토폴로지 제약이 있는 CSI는 `volumeBindingMode: WaitForFirstConsumer`. `allowedTopologies`는 꼭 필요할 때만 좁히고, Pod에 `nodeName`을 쓰지 않는다.
2. **접근 모드**: 단일 작성자 데이터는 `ReadWriteOncePod`로 스케줄링 단계에서 막는다. 하나의 RWO PVC를 여러 노드의 복제본이 공유하지 않는다. 공유 파일이 필요하면 EFS 같은 RWX CSI를 쓴다.
3. **보존 정책**: StatefulSet `persistentVolumeClaimRetentionPolicy` 기본 `Retain`. `Delete`를 쓰려면 PV `reclaimPolicy`와 백업을 함께 설계하고, 컨트롤러 장애 중 강제 삭제 위험을 안다.
4. **업데이트 전략**: `maxUnavailable`이 1.35.4~1.36에서는 기본 off였다는 점을 확인하고, `podManagementPolicy`와의 조합·`partition`으로 카나리를 관리한다. 1.38+의 `Recreate`는 다운타임을 전제로 선택한다.
5. **템플릿 불변**: `volumeClaimTemplates`는 못 바꾼다. 기존 PVC는 개별 패치, 새 순번까지 바꿀 때는 `--cascade=orphan`으로 StatefulSet만 재생성한다.
6. **온라인 확장**: `allowVolumeExpansion: true`, 파일시스템은 ext4·xfs·ext3. `allocatedResourceStatuses`를 모니터링하고, PV 용량을 직접 고치지 않는다. 1.38 업그레이드 전 `RecoverVolumeExpansionFailure` 게이트를 지운다.
7. **VolumeAttributesClass**: 클래스 파라미터는 불변, 버전을 VAC 이름으로 관리(`gp3-3000`, `gp3-6000`). PVC `spec.volumeAttributesClassName`만 바꾸고 `modifyVolumeStatus`를 본다. 용량·성능 변경은 한 번의 패치로 합친다.
8. **EBS CSI v1.70.0**: `controller.volumeModificationFeature.enabled` 기본값은 `false`이고 `true`면 차트 렌더가 실패한다(`acknowledgeDeprecation=true`로 임시 완화). `volume-modifier-for-k8s`는 2027-01-31 종료이므로 VAC로 전환하고 annotation 수정을 끈다.
9. **`gp3` 비용·한도**: 기본 3,000 IOPS·125 MiB/s, GiB당 `gp2` 대비 20% 저렴. 500 IOPS/GiB·0.25 MiB/s per IOPS 제약과 24시간 4회 수정 한도를 알고 피크 전에 미리 수정한다.
10. **스냅샷 기반**: snapshot-controller·csi-snapshotter·CRD 설치, 드라이버당 기본 `VolumeSnapshotClass` 하나, 백업용은 `deletionPolicy: Retain`, 복원 PVC는 `restoreSize` 이상. 정기적으로 복원을 테스트하고 EBS Snapshot Lock을 검토한다.
11. **그룹 스냅샷**: `VolumeGroupSnapshot` v1(1.36 GA)·external-snapshotter v8.7.1, 드라이버 GroupController 지원 여부 확인(EBS 미지원). crash-consistent이므로 DB는 quiesce 또는 PITR과 함께.
12. **관측·업그레이드**: 이벤트 문구 규칙을 `Multi-Attach error`에서 `Waiting for detach`를 포함하도록 바꾼다(1.37, 1.36.4+, 1.35.9+). `Unused` condition(1.37 Beta)으로 고아 PVC를 찾고, `VolumeAttachment` 미분리·`modifyVolumeStatus` 잔존·스냅샷 나이를 알림으로 둔다. 알림 규칙 점검은 [SLO·Burn Rate 알림 설계](/posts/slo-alerting-burn-rate-alertmanager-design/), 지표·로그는 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)를 참고합니다.

스토리지 장애는 대부분 "Kubernetes가 이상하다"가 아니라 "바인딩·attach·detach·확장 중 어느 단계가 무엇을 기다리는지 모른다"에서 옵니다. PVC·PV·`VolumeAttachment`·이벤트의 표준 필드와 1.37·1.38에서 바뀐 문구·기본값을 알고 있으면, 원인을 찾는 시간이 크게 줄어듭니다.
