---
layout: post
title: "Kubernetesストレージ・PVC・StatefulSetの実務設計：WaitForFirstConsumer、Multi-Attach、VolumeAttributesClassとCSIスナップショット"
summary: "Kubernetes 1.38基準で、PV・PVCのバインドとWaitForFirstConsumer、Multi-Attachと「Waiting for detach」、StatefulSetのPVCライフサイクル、オンライン拡張、VolumeAttributesClass、CSIスナップショットを整理します。"
image: /img/og/kubernetes-storage-pvc-statefulset-csi-design-ja.png
image_alt: "Kubernetesストレージ・PVC・StatefulSetの実務設計：WaitForFirstConsumer、Multi-Attach、VolumeAttributesClassとCSIスナップショット"
category: 開発
lang: ja
ref: kubernetes-storage-pvc-statefulset-csi-design
permalink: /ja/posts/kubernetes-storage-pvc-statefulset-csi-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>1.38.0</dd></div>
  <div><dt>EBS CSI</dt><dd class="long">v1.70.0</dd></div>
  <div><dt>スナップショット</dt><dd class="long">v8.7.1</dd></div>
  <div><dt>ボリューム属性</dt><dd class="long">GA 1.36</dd></div>
</dl>

`kubectl apply -f pvc.yaml`でPVCを1つ作ると、その要求はStorageClassとexternal-provisionerを通ってクラウドAPIでボリュームを作り、スケジューラが選んだノードにexternal-attacherがアタッチし、kubeletがファイルシステムをマウントするまで、複数のコントローラが順番に並びます。StatefulSetの上でデータベースを動かすと、この列のどこか（バインドのタイミング、アクセスモード、保持ポリシー、拡張、スナップショット）で詰まる場面が繰り返し起こります。

2026年後半のリリースで、この列の既定値もまたいくつか変わりました。**Kubernetes 1.38**（2026-12-16、69件の改善：Stable 12・Beta 28・Alpha 29）では`StatefulSetRecreateStrategy`がBetaに上がり既定で有効になり、1.36からlockedの`VolumeAttributesClass`（1.34 GA）・`CSIVolumeGroupSnapshot`（1.36 GA）・`MutableCSINodeAllocatableCount`（1.36 GA）が定着しました。`MaxUnavailableStatefulSet`は1.35.0〜1.35.3で既定onだったものが1.35.4〜1.36でoffに戻り、1.37から再び既定onです。PVCの`Unused` condition（`PersistentVolumeClaimUnusedSinceTime`）は1.36 Alpha、1.37 Beta（既定on）です。`FailedAttachVolume`イベントの文言も1.37（#138837、1.36.4・1.35.9へバックポート）で`Multi-Attach error for volume`から`Waiting for detach for volume`に変わりました。1.38では`RecoverVolumeExpansionFailure`のように長くlockedだったフィーチャーゲートが削除されるため、`--feature-gates`に残っているとコンポーネントが`unrecognized feature gate`で起動しなくなります。

基準バージョンは**Kubernetes 1.38.0**（2026-12-16）、パッチ**1.37.4・1.36.8**（2026-12-08）、**AWS EBS CSI Driver v1.70.0**（2026-12-12、Helmチャート2.70.0）、**external-snapshotter v8.7.1**（2026-11-23、CSI spec 1.0〜1.13対応）です。1章でPV・PVC・StorageClass・CSIの構造とバインドのタイミングを、2章でアクセスモードとMulti-Attach・`Waiting for detach`を、3章でStatefulSetとPVCのライフサイクルを、4章でオンライン拡張・VolumeAttributesClass・EBS CSI 1.70を、5章でVolumeSnapshot・VolumeGroupSnapshotを、6章で診断ランブックとチェックリスト12項目を扱います。関連記事として[Kubernetes Probeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)、[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、[Kubernetes DNSとCoreDNS・NodeLocal DNSCache](/ja/posts/kubernetes-dns-coredns-nodelocal-design/)、データベース側は[PostgreSQL HA・Patroniのレプリケーションとフェイルオーバー](/ja/posts/postgresql-ha-patroni-replication-failover-design/)と[PostgreSQLバックアップ・PITR・DR設計](/ja/posts/postgresql-backup-pitr-dr-design/)を挙げておきます。

## 1. PV・PVC・StorageClass・CSI — バインドが起きる瞬間

### 1.1 5つのオブジェクトとサイドカー

ストレージ障害を調べるときは「何が作られたか」より先に「どのコントローラが今何を待っているか」を見ます。各オブジェクトの持ち主と、必ず覚えておきたいフィールドだけ整理すると次のとおりです。

| オブジェクト | 作る側 | 主なフィールド | 注意点 |
|---|---|---|---|
| `StorageClass` | クラスタ管理者 | `provisioner`、`parameters`、`volumeBindingMode`、`allowVolumeExpansion`、`reclaimPolicy`、`allowedTopologies` | `volumeBindingMode`の既定は`Immediate`、`reclaimPolicy`の既定は`Delete` |
| `VolumeAttributesClass` | クラスタ管理者 | `driverName`、`parameters`（IOPS・throughput・typeなど） | クラスの`parameters`は作成後は不変。変わるのはPVCの`spec.volumeAttributesClassName` |
| `PersistentVolume` | `external-provisioner`または手動 | `capacity`、`accessModes`、`persistentVolumeReclaimPolicy`、CSIの`volumeHandle`、`nodeAffinity` | finalizer `kubernetes.io/pv-protection`・`external-provisioner.volume.kubernetes.io/finalizer`がバックエンド削除までPVを引き留めます |
| `PersistentVolumeClaim` | ユーザー・StatefulSetコントローラ | `accessModes`、`resources.requests.storage`、`storageClassName`、`volumeAttributesClassName`、`dataSource` | finalizer `kubernetes.io/pvc-protection` — 使うPodがいると削除が先送りされます |
| CSIドライバ | 管理者・アドオン | ノードプラグインのDaemonSet＋コントローラのDeployment | ツリー内のボリュームドライバは1.36の`portworxVolume`削除で終わり、残るPVタイプは`csi`・`fc`・`hostPath`・`iscsi`・`local`・`nfs`・`flexVolume`（deprecated）だけです |

CSIドライバのコントローラ側で実際の処理を行うのがサイドカーです。障害を読むときに「この段階は誰がやるはずだったか」が分かると、ログ探しが速くなります。

| サイドカー | 役割 | メモ |
|---|---|---|
| `external-provisioner` | PVCを見て`CreateVolume`・`DeleteVolume`を呼ぶ | `VolumeAttributesClass`からのプロビジョニングも担当 |
| `external-attacher` | `VolumeAttachment`を見て`ControllerPublishVolume`・`ControllerUnpublishVolume`を呼ぶ | `attachRequired: false`のドライバーはこの段階を飛ばす |
| `external-resizer` | 容量拡張（`ControllerExpandVolume`）と`VolumeAttributesClass`の変更（`ControllerModifyVolume`） | csi-resizer v2.3.0・csi-provisioner v6.4.0はVACが既定で有効 |
| `csi-snapshotter` | `VolumeSnapshotContent`・`VolumeGroupSnapshotContent`を見て`CreateSnapshot`・`CreateVolumeGroupSnapshot`を呼ぶ | 1.36でGAになったグループスナップショットを含む |
| `node-driver-registrar`・`livenessprobe` | kubeletへのドライバ登録とヘルスチェック | ノード側のマウント（`NodeStageVolume`・`NodePublishVolume`）はkubeletが直接呼びます |

### 1.2 PVCがBoundになるまで

PVCを作った瞬間からPodにボリュームが見えるまでの経路は、バインドモードで分かれます。`Immediate`はPVCができた時点でプロビジョニングし、`WaitForFirstConsumer`はPodができてスケジューラがノードとゾーンを決めてからプロビジョニングします。

```mermaid
flowchart TD
  PVC["PVC作成<br/>storageClassName · accessModes<br/>requests.storage"] --> MODE{"StorageClass<br/>volumeBindingMode"}
  MODE -->|"Immediate"| PROV["external-provisioner<br/>CreateVolume"]
  MODE -->|"WaitForFirstConsumer"| SCHED["スケジューラ<br/>volumebindingプラグイン<br/>ノード・トポロジー決定"]
  SCHED -->|"Podをスケジュール可能"| PROV
  PROV --> PV["PV作成 · Bound<br/>pv-protection<br/>external-provisioner finalizer"]
  PV --> ATT["external-attacher<br/>ControllerPublishVolume<br/>VolumeAttachment"]
  ATT --> KUB["kubelet<br/>NodeStageVolume<br/>NodePublishVolume<br/>ファイルシステムマウント"]
```

動的プロビジョニングで作られたPVは自動的にPVCに結び付き（PVC↔PVは`claimRef`による1対1）、回収ポリシーが`Delete`のPVはストレージのバックエンドが実際に消えてからでないとオブジェクトが消えません。1.31で入った`external-provisioner.volume.kubernetes.io/finalizer`がその順序を守る仕組みで、1.33からPV削除保護は安定（locked）段階です。`kubectl delete pv`が`Terminating`で止まっているなら、このfinalizerとPVC・バックエンドの状態を一緒に見ます。

### 1.3 `WaitForFirstConsumer` — トポロジーと`nodeName`の罠

StorageClassの`volumeBindingMode`を空にすると`Immediate`が既定です。公式ドキュメントは、`Immediate`が「トポロジー制約があり全ノードからアクセスできないバックエンド」でPodのスケジューリング要件を知らないままPVをバインド・プロビジョニングするため、スケジュールできないPodが生まれることがあると説明しています。EBSのようにアベイラビリティゾーン（AZ）単位でしかアタッチできないボリュームが典型です。Aゾーンにボリュームを作ったのに、PodがBゾーンのノードでしか動けないとなると、PVは存在するのに永遠にアタッチされません。

`WaitForFirstConsumer`はPodが作られるまでバインド・プロビジョニングを遅らせ、Podのスケジューリング制約（リソース要求、ノードセレクタ、アフィニティ・アンチアフィニティ、taint・toleration）に合うトポロジーでPVを選ぶかプロビジョニングします。動的プロビジョニングでこのモードに対応するのはCSIボリューム（ドライバーが対応する場合）で、あらかじめ作ったPVのバインドではCSIと`local`が対応します。クラウドCSIのStorageClassは`WaitForFirstConsumer`にしておくのが定番です。

`allowedTopologies`でプロビジョニングできるゾーンを狭めることもできます。ドキュメントの例のようにStorageClassへAZのリストを書くと、そのゾーンの中だけでボリュームが作られます。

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

ここで一番多い罠が`nodeName`です。公式ドキュメントは`WaitForFirstConsumer`を使うとき、Podスペックの`nodeName`でノードを固定しないよう明記しています。`nodeName`はスケジューラを迂回するので、ボリュームのバインドを判断する主体がいなくなり、PVCが`Pending`のまま残ります。ノードを指定したいときは`nodeSelector`で`kubernetes.io/hostname`を選びます。PVCのイベントに`waiting for first consumer to be created before binding`が出たら、Podがまだないのか、それともスケジューラを通らないPodなのかを先に確認します。

EBS CSIドライバーの`StorageClass`パラメータには`type`（既定`gp3`）、`iops`、`throughput`（既定125 MiB/s、`gp3`・`gp3a`でのみ有効）、`csi.storage.k8s.io/fstype`（既定`ext4`、`xfs`・`ext3`・`ext4`）、`iopsPerGB`、`encrypted`、`kmsKeyId`、`tagSpecification_1`…などがあります。`gp3`がドライバーの既定タイプになったのはv0.8.0（2020年）からなので、古いクラスタでも新しいボリュームはたいてい`gp3`です。

### 1.4 `CSIDriver`・`CSINode` — アタッチする側とされる側

CSIドライバーの挙動はドライバのデプロイだけで決まらず、クラスタスコープの2つのオブジェクトが一緒に決めます。

- **`CSIDriver.attachRequired`**：ドライバーがコントローラ側のアタッチ（`ControllerPublishVolume`）を使うかを決めます。既定は`true`で、`CSIDriver`オブジェクトがそもそもなくても`true`として扱われます。`false`のドライバー（NFS系）は`VolumeAttachment`を作らず、すぐノード側のマウントに進みます。そのため`local-path`・`hostPath`・NFSではMulti-Attachエラーを見ません。フィールドは作成後は不変です。
- **`fsGroupPolicy`**：既定は`ReadWriteOnceWithFSType`（fsTypeがあり、アクセスモードにRWO・RWOPが含まれる場合にfsGroupを適用）、ほかに`File`・`None`。1.29から変更可能になりました。
- **`podInfoOnMount`**：既定は`false`。`true`のときだけ`NodePublishVolume`にPod名・名前空間・UIDなどの`VolumeContext`が渡されます。

ノード側には`CSINode`があり、ドライバーごとの`allocatable.count`（そのノードにアタッチできるボリュームの最大数）が書かれます。以前はこの値が静的だったため、インスタンスタイプやドライバー側の上限が変わると、スケジューラが古い情報で判断し、ステートフルなPodがその場で詰まることがありました。`MutableCSINodeAllocatableCount`（Alpha 1.33、Beta 1.34、Beta既定on 1.35、**GA 1.36 locked**）が`CSINode`のこの値を変更可能にし、`CSIDriver.nodeAllocatableUpdatePeriodSeconds`で定期更新を可能にします。ドライバーが`csinode`を更新しているかは`kubectl get csinode <node> -o yaml`の`.spec.drivers[*].allocatable`で見ます。

## 2. アクセスモードとMulti-Attach — `Waiting for detach`の読み方

### 2.1 4つのアクセスモード

アクセスモードは「このボリュームをどのように使えるか」という宣言で、ドキュメントが強調するとおり**一度に1つのモードでしか**マウントされません。そして`ReadWriteOncePod`を除けば書き込み保護を強制しません。ドキュメントの原文どおり「アクセスモードがReadWriteOnce・ReadOnlyMany・ReadWriteManyでもボリュームに制約はかけない」ので、誤った組み合わせの結果はドライバーやファイルシステムの実行時エラーとして現れます。

| モード | 略称 | 範囲 | 同じノードの複数Pod | 別ノード | EBS CSIの対応 |
|---|---|---|---|---|---|
| `ReadWriteOnce` | RWO | 単一ノード | 可 | 不可 | 対応 |
| `ReadWriteOncePod` | RWOP | 単一Pod | 不可 | 不可 | 対応（1.29 GA、CSI専用） |
| `ReadOnlyMany` | ROX | 複数ノード、読み取り専用 | 可 | 可 | 非対応（ドライバーissue #2178） |
| `ReadWriteMany` | RWX | 複数ノード | 可 | 可 | `Block`モードのMulti-Attach（`io1`・`io2`・`io2a`、同一AZ）のみ |

`ReadWriteOncePod`は1.29でGA（Alpha 1.22）になり、CSIボリュームでしか動きません。`csi-provisioner` v3.0.0+、`csi-attacher` v3.3.0+、`csi-resizer` v1.3.0+が必要です。RWOとの違いはブロックされる段階です。RWOは別ノードにアタッチされているとPodがそのノードにスケジュールされたあとアタッチ段階で`FailedAttachVolume`を受けますが、RWOPは**スケジューリング段階で**拒否され`FailedScheduling`イベントが付きます。

```
0/5 nodes are available: 5 node has pod using PersistentVolumeClaim with the same name and ReadWriteOncePod access mode.
```

このメッセージは、クラスタのどこにもそのPVCを使うPodがないという意味ではありません。PVCを使うPodが1つでもあると（RWOPは最大1つ）、スケジューラはすべてのノードで同じ理由で止め、そのメッセージをノード数だけ繰り返すだけです。そのPodが今どのノードにいるかを探す必要があります。

EBS CSIで`ReadWriteMany`が許されるのはファイルシステムではなく`volumeMode: Block`のEBS Multi-Attachボリュームだけです。ドキュメントはアプリケーション層のI/Oフェンシングがないとデータ損失やサイレント破損が起こりうると警告し、`io1`・`io2`・`io2a`のみ対応で`io2`を推奨しています。複数のPodでデータを共有する必要があるなら、EBSではなくEFSのような共有ファイルシステムのCSIを検討します。

### 2.2 Multi-Attachが起きる理由 — RWOはノード単位

RWOボリュームは「Pod単位」ではなく「ノード単位」で排他的です。attach/detachコントローラはブロックボリュームをノードにアタッチする前に、そのボリュームが複数ノードに同時にアタッチされてよいかを確認します。PVの`accessModes`に`ReadWriteMany`か`ReadOnlyMany`があるときだけ許可し、RWOだけなら別ノードに既にアタッチされている場合に拒否して待ちます。

現場で`FailedAttachVolume`を見る典型的な状況は4つです。

1. **Deploymentで`replicas >= 2`のPodが同じRWO PVCを共有する**：2つ目のPodが別ノードに載り、アタッチが拒否されます。
2. **ローリングアップデートの重なり**：新しいPodが先に立ち上がり、古いPodが別ノードで終了中。Podの削除はdetachを待ちません。
3. **ノード障害後の再スケジュール**：古いノードのkubeletが生きておらず、unmount・detachが終わっていない。
4. **強制削除したPodが残したstaleな`VolumeAttachment`**：Podオブジェクトだけが消え、ノード側のunmountが確認されていない。

このうち1・2は設計の問題、3・4は復旧手順の問題です。どちらも「Multi-Attachエラー」と一括りにすると、見当違いの`VolumeAttachment`を消すことになります。

### 2.3 1.37+ `Waiting for detach` — 文言が変わった

Kubernetes 1.37（2026-08-26）に入ったPR #138837（"Clarify multi-attach events"）が、`FailedAttachVolume`イベントの接頭辞を変えました。イベントのreasonは`FailedAttachVolume`のままで、本文だけが変わっています。1.36.4と1.35.9へもバックポートされました（1.34へのバックポートはissue上まだオープン）。

| 状況 | 1.36.3・1.35.8まで | 1.36.4+・1.35.9+・1.37+ |
|---|---|---|
| ボリュームを使うPodがまだ別ノードにいる | `Multi-Attach error for volume "pvc-…" Volume is already used by pod(s) db-0` | `Waiting for detach for volume "pvc-…" Volume is already used by pod(s) db-0` |
| そのPodが別の名前空間にだけいる | `… Volume is already used by 1 pod(s) in different namespaces` | 同じ末尾、接頭辞は`Waiting for detach for volume` |
| Podはなく、別ノードにだけアタッチされている | `… Volume is already exclusively attached to one node and can't be attached to another` | `… Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node` |

2つ目の形の後半が「waiting on detach…」に変わったのがポイントです。古い文言は「別ノードにアタッチできない」という結果を述べていましたが、新しい文言は「デタッチを待っている」という現在の状態を述べています。

文言の変更はログ・アラート・自動化にすぐ影響します。Kubernetesイベントのテキストを正規表現で拾うアラートルール（`Multi-Attach error for volume`）は、1.36.4・1.35.9・1.37からは何も拾えません。公開issueにも影響例があります。Longhorn #14182は、強制削除されたPodの`VolumeAttachment`を片付けるロジックが、イベントに`Multi-Attach error`と古いPod名が入っているときだけ動く作りですが、文言が変わったバージョンではそのPodを見つけられず、6分の強制デタッチまで待つことになるという報告です。アップグレードの前後で、イベントテキストに依存するルールとスクリプトをまず検索しておくとよいでしょう。

### 2.4 診断の流れ — 2つの文言を分けて見る

同じ`FailedAttachVolume`でも「使うPodが残っている」と「デタッチを待っているだけ」では対応が正反対です。前者はワークロードを直す話で、後者はノードとkubeletを調べる話です。

```mermaid
flowchart TD
  E["Pod ContainerCreating<br/>FailedAttachVolumeイベント"] --> M{"メッセージ後半"}
  M -->|"already used by pod(s) X"| P["Xがまだ別ノードに存在<br/>ローリング更新の重なり<br/>RWO共有"]
  M -->|"already exclusively attached"| D["旧ノードでデタッチ待ち<br/>kubelet · unmount<br/>ノード状態を確認"]
  P --> F1["Xの終了待ち · RWOPへ<br/>DeploymentはRecreate<br/>単一レプリカ"]
  D --> H{"旧ノードは生きているか"}
  H -->|"はい"| F2["正常終了・デタッチ待ち<br/>VolumeAttachmentを<br/>手で削除しない"]
  H -->|"いいえ"| F3["電源OFFを確認後<br/>out-of-service taint<br/>6分の強制デタッチ<br/>またはtaintで即時デタッチ"]
```

診断はイベントと`VolumeAttachment`から始めます。`VolumeAttachment`は名前空間を持たないクラスタスコープのオブジェクトなので`-n`なしで取得し、`spec.attacher`・`spec.nodeName`・`spec.source.persistentVolumeName`、`status.attached`・`status.attachError`・`status.detachError`を見ます。

```bash
kubectl get events -A --field-selector reason=FailedAttachVolume \
  --sort-by=.lastTimestamp | tail -20

kubectl get volumeattachment -o custom-columns=\
'NAME:.metadata.name,ATTACHER:.spec.attacher,PV:.spec.source.persistentVolumeName,\
NODE:.spec.nodeName,ATTACHED:.status.attached,DETACH_ERR:.status.detachError.message'
```

`status.attached: true`なのに`detachError`がある、または削除中なのにfinalizer（`external-attacher/<driver>`）で消えない、というのが「デタッチ待ち」の典型的な姿です。ただし`attached: true`はノード側のマウント成功まで意味しません。`VolumeAttachment`はコントローラ側のアタッチ処理の意図と結果を書く記録にすぎません。

### 2.5 ノードが落ちたとき — 6分の強制デタッチとout-of-service taint

公式ドキュメントは、**Podの削除が6分間成功せず、その時点でノードが異常なら、Kubernetesが強制的にボリュームをデタッチする**としています。そのときCSI仕様が求める順序（`NodeUnstageVolume`・`NodeUnpublishVolume`が両方成功してから`ControllerUnpublishVolume`）が守られていない可能性があり、そのノードでまだ書き込むワークロードがあるとデータが破損し得ます。`Waiting for detach`が長く続くのは、たいていデータを守る動きです。

選択肢は2つです。

- **強制デタッチを切り、非正常終了の手順を使う**：kube-controller-managerの`--disable-force-detach-on-timeout=true`。ノードが落ちたときは、ドキュメントの非正常ノード終了（Non-graceful node shutdown、1.28 GA）の手順に従います。ノードが**再起動中**ではなく実際に**停止・電源OFF**であることを確認してからtaintを付けます。

  ```bash
  kubectl taint nodes ip-10-0-3-17 node.kubernetes.io/out-of-service=nodeshutdown:NoExecute
  ```

  tolerationを持たないPodは強制削除され、それらのPodが使っていたボリュームのデタッチが即座に進みます。ノードが復旧しPodが別ノードへ移ったあと、taintは自分で外します。誤ったノードにtaintを付けると生きているPodが強制削除されるので、先に状態を確認します。

- **既定（6分後に強制デタッチ）のままにする**：ノードが確実に落ちていて、別ノードですぐボリュームを使い始めたいなら待ちます。強制デタッチの原因は`attachdetach_controller_forced_detaches`メトリクスのreasonラベル（`out-of-service` taintかtimeoutか）で区別できます。

やってはいけないのは「Podを早く起動したいから」と、生きている、または状態が不確かなノードの`VolumeAttachment`を消すことです。オブジェクトを消してもストレージのバックエンドのアタッチは残っていることがあり、同じボリュームに2つのノードが同時に書き込みます。ノードが確実にフェンシングされ（電源遮断・ネットワーク隔離）、ストレージ側でも古いアタッチが片付いた証拠があるときだけ手動で片付けます。終了順序とPod終了の予算は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、ノードの状態とリソースは[Kubernetes Probeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)に続きます。

## 3. StatefulSetとPVCのライフサイクル — テンプレート、保持ポリシー、更新戦略

### 3.1 `volumeClaimTemplates`とPVCの命名規則

StatefulSetは`spec.volumeClaimTemplates`の各テンプレートごとに、Podの順番ごとのPVCを1つ作ります。名前は`<テンプレート名>-<StatefulSet名>-<順番>`で、`db`というStatefulSetに`data`テンプレートが1つなら`data-db-0`、`data-db-1`、`data-db-2`ができます。テンプレートを複数（`data`、`wal`）置けばPodごとにPVCが2つ付きます。同じ名前の`volumes`項目より`volumeClaimTemplates`の項目が優先されます。

重要な制約は**`volumeClaimTemplates`がStatefulSet作成後は不変**だという点です。容量・StorageClass・アクセスモードを変えようとテンプレートを編集すると、APIサーバーが拒否します。

```
The StatefulSet "db" is invalid: spec: Forbidden: updates to statefulset spec for
fields other than 'replicas', 'ordinals', 'template', 'updateStrategy',
'revisionHistoryLimit', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds'
are forbidden
```

そのため既存ボリュームの拡張はテンプレートではなくPVCを1つずつパッチします（4.1節）。新しい順番にも増やしたサイズを適用したい場合は、全PVCをパッチしたあと`kubectl delete statefulset db --cascade=orphan`でStatefulSetだけを消し（PodとPVCは残る）、直したテンプレートで作り直します。こうした手順が必要な変更はGitOpsで特に引っかかります。[GitOps・Argo CDの実務設計](/ja/posts/gitops-argocd-production-design/)のようにマニフェストをそのまま適用する構成なら、テンプレートの変更とPVCのパッチを分け、順序を決めておきます。

### 3.2 `persistentVolumeClaimRetentionPolicy` — PVCを誰が消すか

`StatefulSetAutoDeletePVC`は1.23 Alpha、1.27 Betaを経て**1.32からStable**（既定on）です。`spec.persistentVolumeClaimRetentionPolicy`に2つの設定があり、既定値はどちらも`Retain`です。

| ポリシー | `Retain`（既定） | `Delete` |
|---|---|---|
| `whenDeleted` | StatefulSetを消してもPVCは残る | StatefulSetを消すと、そのテンプレートのPVCがPod終了後に削除される |
| `whenScaled` | スケールダウンしてもPVCは残る | 順番が`replicas`以上のPodのPVCだけが削除される |

仕組みはownerReferenceです。StatefulSetコントローラがPVCにownerReferenceを付け、ガベージコレクタがPod終了後にPVCを消します。PodがボリュームをきれいにunmountしてからPVC・PV・バックエンドが消えるようにするためです。`whenDeleted: Delete`なら全PVCにStatefulSetインスタンスのownerReferenceが付き、`whenScaled: Delete`なら追い出し対象（condemned）のPodが先にPVCのownerになってから削除されます。

ドキュメントが警告している罠は、**コントローラが落ちている間に追い出し対象のPodを強制削除した場合**です。コントローラがownerReferenceを付ける前にPodが強制削除されると、ボリュームをまだ使っているPodがあるのにPVCがGC対象になり得ます。ドキュメントは、コントローラが戻ってownerReferenceを検証するまで待つか、それが無理ならPVCのownerReferenceを自分で確認するよう書いています。

もう1つ、保持ポリシーとPVの回収ポリシーは別物です。動的プロビジョニングPVの`reclaimPolicy`の既定は`Delete`です。`whenDeleted: Delete`＋StorageClassの`reclaimPolicy: Delete`の組み合わせだと、StatefulSetを消した瞬間にPVC→PV→EBSボリュームまで消えます。「StatefulSetは再デプロイするがデータは残す」が必要なデータベースでは、たいてい次のようにします。

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Retain
```

`whenScaled: Delete`は、順番ごとにデータを持たない一時的なワーカーやキューのコンシューマーにだけ使います。その場合もバックアップ用スナップショットや`Retain`のPVポリシーがあるかを確認します。

### 3.3 `maxUnavailable`・`partition`・`podManagementPolicy`

`spec.updateStrategy.rollingUpdate.maxUnavailable`はローリングアップデート中に同時に落としてよいPodの数です。整数またはパーセント、0は不可で既定は1です。適用範囲は**更新範囲**（順番`partition`以上`replicas−1`以下）で、パーセントは全レプリカではなくこの範囲の大きさ（`replicas − partition`）から計算します。バージョンごとに既定値が一度折り返した点は必ず覚えておきます。

| Kubernetes | フィーチャーゲート | 既定 |
|---|---|---|
| 1.24〜1.34 | Alpha | `false` |
| 1.35.0〜1.35.3 | Beta | `true` |
| 1.35.4〜1.36 | Beta（回帰） | `false` |
| 1.37〜1.38 | Beta | `true` |

同じ機能が1.35.0で既定onになったあと1.35.4で再びoffになったため、1.35.4〜1.36のクラスタではゲートを有効にするまで`maxUnavailable`を設定しても効きません。`partition`が`replicas`より大きければテンプレートを変えてもどのPodも更新されず、`partition`より小さい順番のPodは消されても前のリビジョンで作り直されます。カナリアや段階的なロールアウトに使えます。

`maxUnavailable`の効果は`podManagementPolicy`で変わります。`OrderedReady`（既定）はPodを1つずつ作りReadyを待つので、`maxUnavailable`を上げても「1つがReadyになってから次」という順序が残り、効果は限定的です。`Parallel`は`maxUnavailable`の数だけPodを同時に終了・作成できますが（"bursting"）、Readyの順序が前後する可能性があり、厳密な順序が必要なアプリには向きません。パーセント指定では、APIリファレンスは丸めを「切り捨て」、コンセプトページは「切り上げ」と書いているので、運用では整数を明記するのが安全です。

### 3.4 `Recreate`戦略（1.38 Beta）と止まったロールアウト

1.37でAlpha（既定off）として入った`StatefulSetRecreateStrategy`が**1.38でBeta・既定on**になりました。`spec.updateStrategy.type: Recreate`にすると全Podを一括で削除し、すべて終了するまで待ち、`podManagementPolicy`に従って（`OrderedReady`なら順番の昇順で1つずつ、`Parallel`なら一斉に）新しいPodを作ります。旧バージョンと新バージョンが同時に動く瞬間がないので、**ダウンタイムを受け入れる**代わりに、互換性のないディスクフォーマットの変更や単一リソースの独占が必要なアプリに合います。PVCは消さずPodだけを消します。無効にするにはkube-controller-managerとkube-apiserverの両方でフィーチャーゲートをfalseにします。

`RollingUpdate`＋`OrderedReady`の根深い問題も覚えておきます。テンプレートを誤ったイメージや設定に変えると、そのPodがReadyになれず、コントローラは次のPodへ進めません。テンプレートを戻しても、ドキュメントが言う"known issue"のため、壊れたPodを手で消すまでコントローラは戻せません。このときは問題のPodを削除して`OrderedReady`の順序を回すか、1.38以上では`Recreate`戦略が選択肢になります。

### 3.5 PVCの`Unused` condition — 使われていないボリュームを探す

`PersistentVolumeClaimUnusedSinceTime`（KEP-5541）は1.36 Alpha、**1.37 Beta（既定on）**です。PVC保護コントローラが全PVCに`Unused` conditionを付けます。

| 状態 | reason | 意味 |
|---|---|---|
| `Unused=True` | `NoPodsUsingPVC` | このPVCを参照する非終了（non-terminal）Podがない。`lastTransitionTime`が「使われなくなった時刻」 |
| `Unused=False` | `PodUsingPVC` | 1つ以上の非終了Podが参照中。`lastTransitionTime`が「使い始めた時刻」 |

細かいルールが実務的に重要です。終了したPod（`Succeeded`・`Failed`）は使用中と数えませんが、**PendingのPod（スケジュールされていないPodを含む）は使用中と数えます**。意図があるだけで使用中という意味です。複数のPodが参照している場合は最後の非終了Podが消えたときだけ`True`に変わり、`deletionTimestamp`が付いた削除中のPVCは更新されません。また、コントローラの処理遅延や、機能を後から有効化した場合は、表示される期間が実際の未使用期間より短くなることがあります。

```bash
kubectl get pvc -A -o custom-columns=\
'NS:.metadata.namespace,NAME:.metadata.name,UNUSED:.status.conditions[?(@.type=="Unused")].status,SINCE:.status.conditions[?(@.type=="Unused")].lastTransitionTime'
```

`UNUSED`が`True`で`SINCE`が30日より前のPVCは、独自のバックアップと人の確認のあとに片付ければ、Podを消して残った孤児PVCを探すcronjobやスクリプトの代わりになります。

### 3.6 StatefulSetの例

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

データベースのStatefulSetにおけるレプリケーションとフェイルオーバーの設計は[PostgreSQL HA・Patroniのレプリケーションとフェイルオーバー](/ja/posts/postgresql-ha-patroni-replication-failover-design/)、順番が増減するときのオートスケーリングは[Kubernetesオートスケーリング（HPA・KEDA・Karpenter）の実務設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/)に続けてあります。

## 4. 無停止のボリューム拡張とVolumeAttributesClass — EBS CSI v1.70.0基準

### 4.1 オンラインボリューム拡張

CSIボリューム拡張は1.24から安定機能で既定で有効です。条件はStorageClassの`allowVolumeExpansion: true`だけです。PVCの`spec.resources.requests.storage`を大きくすると既存ボリュームを拡張し、**新しいPVは作りません**。PVの`capacity`を直接書き換えるのは逆効果です。PV容量とPVC要求が一致すると、コントローラは「すでに拡張済み」とみなしてリサイズしません。

容量拡張についてドキュメントがはっきり書いているルールは次のとおりです。

- **縮小は非対応。** PVCを現在のサイズより小さくすることはできません。
- **ファイルシステムのあるボリュームはXFS・Ext3・Ext4のみ**リサイズできます。ファイルシステム拡張はPod起動時、またはオンライン拡張対応のファイルシステムなら実行中に行われます。使用中のPVCはPodを作り直す必要はありませんが、使用していないPVCはそのPVCを使うPodが起動して初めて拡張が完了します。
- **失敗後の再試行**：ドライバーが大きすぎる値として拒否すると再試行を続けます。このとき前回の要求より小さい値でも、**現在の`.status.capacity`より大きい**値なら再要求できます。
- **状態確認**：`.status.allocatedResourceStatuses`の`storage`キーに`ControllerResizeInProgress`、`ControllerResizeFailed`、`NodeResizePending`、`NodeResizeInProgress`、`NodeResizeFailed`のいずれかが入ります。`NodeResizePending`はコントローラ側の拡張が終わり、ノード（ファイルシステム）側の拡張が残っている状態で、Podがそのボリュームをマウントするときにkubeletが処理します。

`RecoverVolumeExpansionFailure`（失敗した拡張をより小さい値で再試行する機能）は1.34でGA・lockedになり、**1.38でフィーチャーゲートが削除**されました。アップグレード前に`--feature-gates`からこの名前を外さないと、コンポーネントが`unrecognized feature gate`で起動しません。機能そのものは残ります。

```bash
kubectl patch pvc data-db-0 -n prod \
  -p '{"spec":{"resources":{"requests":{"storage":"150Gi"}}}}'

kubectl get pvc data-db-0 -n prod -o jsonpath=\
'{.status.capacity.storage}{"\t"}{.status.allocatedResourceStatuses}{"\n"}'
```

### 4.2 VolumeAttributesClass — ボリューム性能の属性は「クラス」で変える

容量は大きくするしかありませんが、実運用ではIOPS・throughput・ボリュームタイプも変えたい。以前はEBS CSIの`volume-modifier-for-k8s`サイドカーがPVCの**アノテーション**（`ebs.csi.aws.com/volumeType`、`ebs.csi.aws.com/iops`など）を見て変更していましたが、いま標準なのはKubernetesネイティブの**`VolumeAttributesClass`（VAC）**APIです。

VACは`storage.k8s.io/v1`のクラスタスコープのオブジェクトです。来歴はAlpha 1.29 → Beta 1.31 → **GA 1.34** → **1.36からlocked**（ゲート削除は1.39目標、PR #145111）。`storage.k8s.io/v1alpha1`は1.35で配信停止、`v1beta1`は1.37で削除されたので、1.37以上では`storage.k8s.io/v1`だけを使います。

- VACには`driverName`と`parameters`があり（パラメータは512個、キーと値を合わせて256 KiBまで）、**クラスの`parameters`は作成後は変更できません。** 値が違えば新しいVACを作り、PVCが指すクラス**名**を変えます。
- PVCには`spec.volumeAttributesClassName`があり、いつでも変更できます。空文字やnilはVACなしです。
- CSIドライバーが`MODIFY_VOLUME` capabilityを実装している必要があり、`external-resizer`が変更コントローラの役割を担います（csi-resizer v2.3.0・csi-provisioner v6.4.0はVACが既定で有効）。

変更要求の状態はPVCの`status`で読みます。3つのフィールドを区別することが肝心です。

| フィールド | 意味 |
|---|---|
| `.spec.volumeAttributesClassName` | ユーザーが望む目標VAC |
| `.status.currentVolumeAttributesClassName` | 最後に**適用完了**したVAC |
| `.status.modifyVolumeStatus.status` | `Pending`（VACがないなど条件未達）・`InProgress`・`Infeasible`（ドライバーが拒否） |
| `.status.modifyVolumeStatus.targetVolumeAttributesClassName` | 現在reconcile中のVAC |

成功するとexternal-resizerはまずPVの`.spec.volumeAttributesClassName`を更新し、PVCの`currentVolumeAttributesClassName`を新しい値に上げてから`modifyVolumeStatus`を消します。`Infeasible`は要求値がドライバーに拒否された状態なので、有効なVACを指定するか、`spec.volumeAttributesClassName`を前の値に戻して変更自体を取り消します。

EBS CSIのVACパラメータは`type`（ボリュームタイプ）、`iops`、`throughput`、`trimOnAttach`、タグ（`tagSpecification_1`…）です。VACのパラメータはStorageClassの同じパラメータより優先され、**PVCにVACが付くと従来のアノテーション方式の変更は無視・遮断されます**。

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

### 4.3 変更の流れと詰まる箇所

```mermaid
flowchart TD
  PATCH["PVCをパッチ<br/>容量↑またはVAC変更"] --> RES["external-resizer"]
  RES --> CHECK{"ドライバーの応答"}
  CHECK -->|"VACなし"| PEND["modifyVolumeStatus<br/>Pending"]
  CHECK -->|"拒否"| INF["Infeasible<br/>前のVACに戻すと取消"]
  CHECK -->|"受諾"| PROG["InProgress<br/>ModifyVolume RPC呼び出し"]
  PROG -->|"完了"| DONE["PVC status更新<br/>PV spec更新<br/>modifyVolumeStatus解除"]
  PROG -->|"FS拡張が必要"| NODE["NodeResizePending<br/>NodeResizeInProgress<br/>マウント時 xfs_growfs · resize2fs"]
  NODE --> DONE
```

見落としやすいのは**容量拡張とVAC変更を別々にせず、1回のパッチにまとめる**ことです。EBSは1つのボリュームに対して前の変更が`completed`になってからでないと次の変更を始められず、変更回数にも上限があります（4.4節）。サイズとIOPSを別々にパッチすると変更の枠を2回使い、変更が遅いぶん待つことになります。AWSのブログもサイズ増加とVAC変更を1つのJSONパッチで送る例を示しています。

```bash
kubectl patch pvc data-db-0 -n prod --type=json -p '[
  {"op":"replace","path":"/spec/volumeAttributesClassName","value":"gp3-12000"},
  {"op":"replace","path":"/spec/resources/requests/storage","value":"200Gi"}
]'
```

### 4.4 EBS CSI v1.70.0・`gp3`・`volume-modifier-for-k8s`のEOL・変更上限

**AWS EBS CSI Driver v1.70.0**（2026-12-12、Helmチャート2.70.0）のアップグレードノートで最も重要なのは`volume-modifier-for-k8s`のサポート終了です。

- `awslabs/volume-modifier-for-k8s`はネイティブ`VolumeAttributesClass`に置き換えられてdeprecatedになり、**2027-01-31を過ぎるとサポートが終わります**（セキュリティ・バグ修正もその日まで）。その次のリリースでHelmチャートから完全に削除されます。
- チャートは`controller.volumeModificationFeature.enabled=true`だと**レンダリングに失敗**します。一時的に復活させたい場合は`controller.volumeModificationFeature.acknowledgeDeprecation=true`を併せて指定します。v1.70.0の`values.yaml`で`volumeModificationFeature.enabled`の既定は`false`です。
- その他の変更：Windowsノードでcsi-proxy v1.3.0以上だとボリューム操作が失敗する問題の修正（#3138）、遅いattach・detach中の状態ポーリングの調整（#3154）、コンテナ権限の縮小（#3130）、Helmパラメータ`node.probeDirVolume`の削除。サイドカーは`volume-modifier-for-k8s` v0.10.0-eksbuild.1、`csi-attacher` v4.13.1-eksbuild.1、`livenessprobe` v2.20.1-eksbuild.1になりました。

移行はPVCのアノテーションをVACへ移し、サイドカーを切るだけです。

| 項目 | `volume-modifier-for-k8s`（終了予定） | `VolumeAttributesClass`（現行） |
|---|---|---|
| 要求の場所 | PVCアノテーション（`ebs.csi.aws.com/iops`など） | PVC `.spec.volumeAttributesClassName` → VACオブジェクト |
| 再利用・バージョン管理 | アノテーション文字列をPVCごとに繰り返す | VAC名でGit上でバージョン管理 |
| 監査・権限 | PVCを編集できる人なら誰でも | VAC管理権限をRBACで分離 |
| タグ変更 | 不可 | 対応（`tagSpecification_N`、タグだけの変更はModifyVolume APIを呼ばず上限と無関係） |
| 今後のサポート | 2027-01-31終了 | GA（1.34）・locked（1.36） |

**`gp3`の既定値**：EBS CSIは`type`を省略すると`gp3`を作ります（v0.8.0から）。AWSドキュメントでは`gp3`はボリュームサイズに関係なく**3,000 IOPS・125 MiB/s**がストレージ料金に含まれ、`gp2`よりGiBあたり20%安い（例：`$0.08/GiB-month`対`$0.10`）。追加性能は別料金で最大80,000 IOPS（500 IOPS/GiB、160 GiB以上で上限）と2,000 MiB/s（プロビジョンしたIOPSあたり0.25 MiB/s、8,000 IOPS・16 GiB以上）まで上げられ、サイズは1 GiB〜64 TiBです（Outpostsは16,000 IOPS・1,000 MiB/s・16 TiB）。ドライバーのパラメータ表には2026年現在`gp3a`（General Purpose Adaptive SSD）や`io2a`も載っているので、新型ボリュームタイプを使うチームはStorageClass・VACの`type`をドライバーのドキュメントに合わせます。

**EBSの変更上限**（2026-01-15変更）：従来の固定6時間クーリングダウンはなくなり、**ローリング24時間で1ボリュームあたり最大4回**になりました。条件は2つ。①前回の変更が`completed`に達してから次を始められる、②ボリュームが`in-use`または`available`であること。上限を超えると`VolumeModificationRateExceeded`エラーが「次に変更できる時刻」と一緒に返ります。変更はベストエフォートで、数分から数時間かかります（1 TiBのボリュームで通常最大6時間）。サイズ増加は`optimizing`に入った時点（通常数秒）で反映されますが、性能は変更が`completed`になってから出ます。トラフィックのピーク前に始め、少しずつ段階的に上げるより必要な値を1回で要求します。

## 5. VolumeSnapshotとVolumeGroupSnapshot — バックアップと復元

### 5.1 構成要素とバージョン

VolumeSnapshot系はコアAPIではなく**CRD**（`snapshot.storage.k8s.io/v1`）で、CSIドライバーでのみ動きます。`VolumeSnapshot`（要求）、`VolumeSnapshotContent`（実際のスナップショットハンドル）、`VolumeSnapshotClass`（ドライバー・`deletionPolicy`・パラメータ）の3つがPV・PVCの構造をそのまま写しています。コントロールプレーンのsnapshot-controllerが`VolumeSnapshot`↔`VolumeSnapshotContent`のバインドと作成を管理し、ドライバー横の`csi-snapshotter`サイドカーが実際の`CreateSnapshot`・`DeleteSnapshot`を呼びます。validation webhookはディストリビューションがインストールします。

VolumeSnapshot v1は1.20からGAです。複数のPVCを同じ時点で撮る`VolumeGroupSnapshot`はAlpha 1.27 → Beta 1.32 → Beta 1.34 → **1.36 GA**で、APIは`groupsnapshot.storage.k8s.io/v1`です。

**external-snapshotter v8.7.1**（2026-11-23）が最新リリースです。v8.7.1はGo 1.26.11でビルドしCVE-2026-97054・CVE-2026-111943を修正（#1534）、v8.7.0（2026-10-13）で`VolumeGroupSnapshot`フィーチャーゲートを有効にしました（8.7.1の`features.go`で`CSIVolumeGroupSnapshot`は`GA`・既定`true`）。対応範囲はKubernetes 1.25以上、CSI spec 1.0〜1.13です。v8.6.0でVolumeGroupSnapshot APIがv1に上がり、8.7.1はv1とともにv1beta1・v1beta2も配信します。グループスナップショットCRDがクラスタにない場合、snapshot-controller・csi-snapshotterは**警告をログに出すだけで**グループスナップショット対応を無効にしたまま起動します（致命的エラーではない）。警告を消すには`--feature-gates=CSIVolumeGroupSnapshot=false`を渡します。グループスナップショットの検証はCELに移り、validation webhookは`VolumeGroupSnapshotClass`の「ドライバーごとに既定クラス1つ」の検査程度だけを残して次のリリースで削除予定です。

### 5.2 VolumeSnapshotを作り、復元する

`VolumeSnapshotClass`は作成後に**更新できず**、`deletionPolicy`は必須（既定値なし）です。動的スナップショットはクラスの`deletionPolicy`を引き継ぎます。`Delete`なら`VolumeSnapshot`を消したときに`VolumeSnapshotContent`とストレージ上の実スナップショットが一緒に消え、`Retain`なら両方残って手動回収の対象になります。長く保管するバックアップ用には`Retain`のクラスを別に用意するのが安全です。既定クラスは`snapshot.storage.kubernetes.io/is-default-class: "true"`アノテーションで指定し、**ドライバーごとに1つだけ**にします（1つのドライバーに既定クラスが2つあるとスナップショット作成が失敗します）。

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

スナップショットが進行中のあいだ、元のPVCは「スナップショットのソースとして使用中」として保護され、PVCを消してもスナップショットが`readyToUse`になるか中断されるまで削除が先送りされます。

```mermaid
sequenceDiagram
  participant U as ユーザー
  participant SC as snapshot-controller
  participant SN as csi-snapshotter
  participant EP as external-provisioner
  participant EBS as EBS CSI
  U->>SC: VolumeSnapshot作成
  SC->>SN: VolumeSnapshotContent作成
  SN->>EBS: CreateSnapshot
  EBS-->>SN: snapshot_id · size_bytes
  SN-->>SC: restoreSize · readyToUse=true
  Note over U,EBS: 復元は新しいPVCのdataSourceで進む
  U->>EP: PVC作成 · dataSourceにVolumeSnapshot
  EP->>EBS: CreateVolume · スナップショットをソース
  EBS-->>EP: 新ボリューム作成完了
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

復元で一番多い失敗がサイズです。API定義は`VolumeSnapshot.status.restoreSize`が指定されているとき、復元するボリュームのサイズが**それより小さくてはならない**と定めています（小さいと復元が失敗）。`kubectl get volumesnapshot -o wide`の`RESTORESIZE`を確認し、元より小さいPVCを要求しないようにします。EBS CSIの`VolumeSnapshotClass`パラメータには`fastSnapshotRestoreAvailabilityZones`（Fast Snapshot Restore）、`lockMode`（governance/compliance）・`lockDuration`・`lockExpirationDate`・`lockCoolOffPeriod`（EBS Snapshot Lock）、`outpostArn`があります。FSRやロックのAPI呼び出しが失敗すると、ドライバーは要求を失敗として処理しスナップショットを削除します。ランサムウェア対策には、ロックするクラス（`governance`、または期間を決めた`compliance` — コンプライアンスモードはクールオフ期間が終わるまで削除できない）を使うのが実務的です。

### 5.3 VolumeGroupSnapshot — 複数のPVCを同じ時点で

ボリュームが複数あるアプリ（データ、ログ、WAL）でPVCを1つずつスナップショットすると時点がずれ、復元後の整合性が崩れます。`VolumeGroupSnapshot`はラベルセレクタで選んだPVCの束に対してストレージが一括でグループスナップショットを撮り、グループスナップショットごとにPVCの数だけ子の`VolumeSnapshot`を作ります。スナップショットは**crash-consistentであり、application-consistentではありません**。アプリを停止（quiesce）せずに一貫した時点を得るのが狙いですが、データベースならWALアーカイブやPITRと併せて考える必要があります（[PostgreSQLバックアップ・PITR・DR設計](/ja/posts/postgresql-backup-pitr-dr-design/)）。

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

復元はグループを一括で戻すAPIがあるわけではなく、グループスナップショットが作った子の`VolumeSnapshot`を各PVCの`dataSource`に指定して1つずつ復元します。

```bash
kubectl get volumegroupsnapshot -n prod
kubectl get volumesnapshot -n prod -o jsonpath=\
'{range .items[?(@.metadata.ownerReferences[0].name=="db-group-20261227")]}{.metadata.name}{"\n"}{end}'
```

対応可否はドライバー次第です。CSIドライバーがGroupControllerサービス（`CreateVolumeGroupSnapshot`・`DeleteVolumeGroupSnapshot`・`GetVolumeGroupSnapshot`、capability `CREATE_DELETE_GET_VOLUME_GROUP_SNAPSHOT`）を実装している必要があります。**AWS EBS CSIは2026年12月時点でもグループスナップショットを実装していません**（aws-ebs-csi-driver issue #2350、frozen）。メンテナはAWSの`CreateSnapshots`APIの構造によりCSI仕様に沿った実装が難しいと述べています。Ceph RBD・CephFSのようにグループスナップショットを実装したドライバーで使え、EBSでは通常の`VolumeSnapshot`にアプリの停止やPITRを組み合わせて整合性を確保します。

### 5.4 スナップショット運用でよく引っかかること

| 症状 | 原因 | 対応 |
|---|---|---|
| `VolumeSnapshot`が`READYTOUSE=false`で止まる | スナップショットCRD・snapshot-controller・csi-snapshotterの未導入、RBAC不足、ドライバー未対応 | `kubectl describe volumesnapshot`、controller・sidecarのログ、CRDの有無を確認 |
| 既定クラスが選ばれない | PVCのStorageClassドライバーに合う既定`VolumeSnapshotClass`がない | ドライバーごとに既定クラスを1つ指定 |
| 既定クラスが複数で失敗 | 同じドライバーに`is-default-class=true`が2つ以上 | 1つだけ残す |
| 復元PVCがPending | PVCサイズが`restoreSize`より小さい、StorageClass・アクセスモードの不一致 | サイズを`restoreSize`以上に、元と同じドライバー |
| `VolumeSnapshot`を消したのにスナップショットが残る | クラスの`deletionPolicy: Retain` | 意図どおりの動作。`VolumeSnapshotContent`を手動で片付ける |
| グループスナップショットが作られない | グループスナップショットCRDがない、ドライバーがGroupController未実装（EBSなど） | CRD導入とドライバー対応を確認。EBSは個別スナップショット・PITRで代替 |

## 6. 診断ランブックとチェックリスト12項目

### 6.1 症状別にまず打つコマンド

| 症状 | コマンド | 見るもの |
|---|---|---|
| PVCが`Pending` | `kubectl describe pvc <pvc> -n <ns>` | `waiting for first consumer`、イベント、`storageClassName`、`volumeAttributesClassName` |
| Podが`FailedScheduling` | `kubectl describe pod <pod> -n <ns>` | RWOP衝突の文言、トポロジー・`allowedTopologies`の不一致 |
| Podが`ContainerCreating`のまま | `kubectl get events -A --field-selector reason=FailedAttachVolume` | `Waiting for detach`の後ろの2つの形を区別 |
| attach/detachの状態 | `kubectl get volumeattachment`、`kubectl describe volumeattachment <name>` | `ATTACHED`、`attachError`・`detachError`、finalizer |
| ノードのattach上限 | `kubectl get csinode <node> -o yaml` | `.spec.drivers[*].allocatable.count` |
| CSIドライバーの設定 | `kubectl get csidriver -o wide` | `ATTACHREQUIRED`（既定true）、`FSGROUP`・`PODINFOONMOUNT` |
| 拡張が終わらない | `kubectl get pvc <pvc> -o jsonpath='{.status.allocatedResourceStatuses}'` | `ControllerResizeFailed`・`NodeResizePending`、`allowVolumeExpansion` |
| VACが適用されない | `kubectl get pvc <pvc> -o jsonpath='{.status.modifyVolumeStatus}'`、`kubectl get volumeattributesclass` | `Pending`・`Infeasible`・`InProgress`、目標VACの有無 |
| 使っていないPVCを探す | 3.5節の`Unused` conditionの照会 | `status`・`lastTransitionTime` |
| スナップショットの状態 | `kubectl get volumesnapshot -n <ns>`・`kubectl describe volumesnapshot` | `READYTOUSE`、`RESTORESIZE`、イベント |
| グループスナップショット | `kubectl get volumegroupsnapshot -n <ns>` | `READYTOUSE`、子スナップショット、イベント |
| 落ちたノードの整理 | `kubectl get node <node> -o jsonpath='{.spec.taints}'` | `node.kubernetes.io/out-of-service`の有無、実際の電源状態 |

### 6.2 症状別の原因と対応

| 症状・イベント | よくある原因 | 対応 |
|---|---|---|
| `PVC Pending`、`waiting for first consumer to be created before binding` | `WaitForFirstConsumer`なのにPodがない、またはPodが`nodeName`でスケジューラを迂回 | Podを通常のスケジューラで起動し、`nodeSelector`を使う |
| `FailedScheduling … ReadWriteOncePod access mode` | 同じRWOP PVCを使う別のPodがどこかに存在 | そのPod（終了中も含む）を探して整理。新しいPodはスケジュールされない |
| `Waiting for detach … already used by pod(s) X` | ローリング更新の重なり、Deploymentの複数レプリカがRWOを共有 | Xの終了を待つ。単一の書き手ならRWOP、Deploymentは`Recreate`・単一レプリカ |
| `Waiting for detach … already exclusively attached to one node` | 古いPodは消えたが旧ノードのunmount・detach待ち | ノードのkubelet・マウント状態を確認。生きていれば待つ、電源OFFならtaint |
| ノード障害後、Podが`Terminating`・`ContainerCreating`のまま | ノードkubeletの無応答、`VolumeAttachment`の残存 | ノードの電源OFFを確認後に`out-of-service` taint、復旧後に外す |
| PVC削除が`Terminating`で終わらない | `kubernetes.io/pvc-protection` finalizer、使うPodが存在 | 使うPodを確認・削除。finalizerの強制削除は最後の手段 |
| 拡張が`ControllerResizeFailed` | ドライバーの上限・容量超過、非対応のファイルシステム | 原因を直し、現在の`status.capacity`より大きい値で再試行。縮小は不可 |
| `modifyVolumeStatus: Pending` | 指定したVACがない | VACを作成・名前を確認 |
| `modifyVolumeStatus: Infeasible` | ドライバーがパラメータを拒否 | 有効なVACに変える、またはspecを前のVACに戻して取り消す |
| EBS変更エラー`VolumeModificationRateExceeded` | 24時間以内に既に4回、または前回の変更が未完了 | エラーの次回可能時刻を確認。サイズとIOPSを1回で要求する |
| StatefulSetのロールアウトが止まる | 新しいテンプレートのPodがReadyにならない、`OrderedReady`が待機 | 問題のPodを削除してロールバックを促す。1.38+なら`Recreate`を検討 |
| スケールダウン後もPVCが残る | `whenScaled`の既定が`Retain` | 意図どおりなら維持。`Delete`に変えるときはPVの`reclaimPolicy`とスナップショットを確認 |

### 6.3 チェックリスト12項目

1. **バインドモード**：AZのようなトポロジー制約のあるCSIは`volumeBindingMode: WaitForFirstConsumer`。`allowedTopologies`は本当に必要なときだけ狭め、Podに`nodeName`を使わない。
2. **アクセスモード**：単一書き手のデータは`ReadWriteOncePod`でスケジューリング段階で止める。1つのRWO PVCを別ノードの複数レプリカで共有しない。ファイル共有が必要ならEFSのようなRWX CSIを使う。
3. **保持ポリシー**：StatefulSetの`persistentVolumeClaimRetentionPolicy`は既定`Retain`。`Delete`を使うならPVの`reclaimPolicy`とバックアップを一緒に設計し、コントローラ停止中の強制削除の危険を知っておく。
4. **更新戦略**：`maxUnavailable`が1.35.4〜1.36では既定offだった点を確認し、`podManagementPolicy`との組み合わせ・`partition`によるカナリアを管理する。1.38+の`Recreate`はダウンタイムを前提に選ぶ。
5. **テンプレート不変**：`volumeClaimTemplates`は変えられない。既存PVCは個別パッチ、新しい順番にも反映したいときは`--cascade=orphan`でStatefulSetだけ再作成する。
6. **オンライン拡張**：`allowVolumeExpansion: true`、ファイルシステムはext4・xfs・ext3。`allocatedResourceStatuses`を監視し、PV容量を直接書き換えない。1.38アップグレード前に`RecoverVolumeExpansionFailure`ゲートを外す。
7. **VolumeAttributesClass**：クラスのパラメータは不変、バージョンをVAC名で管理（`gp3-3000`、`gp3-6000`）。PVCの`spec.volumeAttributesClassName`だけを変え、`modifyVolumeStatus`を見る。容量・性能の変更は1回のパッチにまとめる。
8. **EBS CSI v1.70.0**：`controller.volumeModificationFeature.enabled`の既定は`false`で、`true`だとチャートのレンダリングが失敗する（`acknowledgeDeprecation=true`で一時緩和）。`volume-modifier-for-k8s`は2027-01-31終了なのでVACへ移行し、アノテーション変更を切る。
9. **`gp3`のコスト・上限**：既定3,000 IOPS・125 MiB/s、GiBあたり`gp2`より20%安い。500 IOPS/GiB・0.25 MiB/s per IOPSの制約と24時間4回の変更上限を踏まえ、ピーク前に変更しておく。
10. **スナップショットの土台**：snapshot-controller・csi-snapshotter・CRDを導入、ドライバーごとに既定`VolumeSnapshotClass`は1つ、保管用は`deletionPolicy: Retain`、復元PVCは`restoreSize`以上。定期的に復元をテストし、EBS Snapshot Lockを検討する。
11. **グループスナップショット**：`VolumeGroupSnapshot` v1（1.36 GA）・external-snapshotter v8.7.1、ドライバーのGroupController対応を確認（EBSは未対応）。crash-consistentなのでDBはquiesceまたはPITRと併せる。
12. **観測・アップグレード**：イベント文言のルールを`Multi-Attach error`から`Waiting for detach`も含むように変える（1.37、1.36.4+、1.35.9+）。`Unused` condition（1.37 Beta）で孤児PVCを探し、`VolumeAttachment`の未デタッチ・`modifyVolumeStatus`の残存・スナップショットの経過時間をアラートに置く。アラートルールの点検は[SLO・Burn Rateアラート設計](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)、メトリクスとログは[構造化ログとメトリクスの実務設計](/ja/posts/structured-logging-and-metrics-design/)を参照してください。

ストレージ障害はたいてい「Kubernetesがおかしい」ではなく「バインド・attach・detach・拡張のうち、どの段階が何を待っているのか分からない」から来ます。PVC・PV・`VolumeAttachment`・イベントの標準的なフィールドと、1.37・1.38で変わった文言と既定値を知っていれば、原因にたどり着く時間は大きく縮みます。
