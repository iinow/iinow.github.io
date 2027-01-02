---
layout: post
title: "AWS EBS & EFS in Practice: gp3, io2 Block Express, Adaptive Volumes (gp3a/io2a), TRIM, and EFS Archive"
summary: "gp3·io2 expansion, Adaptive Volumes (gp3a/io2a), TRIM, Multi-AZ, Seoul/Virginia EBS·EFS prices, EFS Archive, and Elastic Throughput from official docs."
image: /img/og/aws-ebs-efs-gp3-io2-snapshots-cost-design-en.png
image_alt: "AWS EBS & EFS in Practice: gp3, io2 Block Express, Adaptive Volumes (gp3a/io2a), TRIM, and EFS Archive"
category: Dev
lang: en
ref: aws-ebs-efs-gp3-io2-snapshots-cost-design
permalink: /en/posts/aws-ebs-efs-gp3-io2-snapshots-cost-design/
---

<dl class="facts">
  <div><dt>gp3 max size</dt><dd>64<small>TiB</small></dd></div>
  <div><dt>gp3 max IOPS</dt><dd class="long">80,000</dd></div>
  <div><dt>TRIM block</dt><dd>512<small>KiB</small></dd></div>
  <div><dt>Seoul gp3 rate</dt><dd class="long">$0.0912</dd></div>
</dl>

Most EBS waste is not about performance. It is the **size you provisioned and the snapshots you keep**. A 1 TiB volume that holds 300 GiB, snapshots that still carry deleted blocks, an EFS file that never tiers down to IA after 30 days — all of that is billed every month. On the other side, under-provisioning performance causes incidents, and moving volumes to optimize can eat your recovery window at 3 a.m.

Between 2025 and 2026 Amazon EBS and EFS changed quite a bit. EBS got **expanded gp3 limits**(2025-09-26: 64 TiB, 80,000 IOPS, 2,000 MiB/s), **io2 Block Express for every volume**, **four Elastic Volumes modifications per 24 hours**, **Volume Clones**, and **Recycle Bin support for volumes**. On 2026-11-30 three features landed the same day: **Adaptive Volumes (gp3a/io2a)**, **TRIM for all volume types**, and **Multi-AZ volumes**. EFS gained **10,000 access points per file system**(2025-02-10), **60 GiB/s Elastic Throughput reads in 11 Regions including Seoul**(2025-05-02), and **automatic encryption of all new file systems from December 2026**.

This article follows the official documentation as of late December 2026 and early January 2027(`docs.aws.amazon.com/ebs/`, `efs/`, the Amazon EC2 API Reference, What's New) and the AWS Price List files(`AmazonEC2` us-east-1 and ap-northeast-2, effective 2026-12-01; `AmazonEFS`, published 2026-12-10). Dollar amounts are on-demand in Seoul(`ap-northeast-2`) and N. Virginia(`us-east-1`) for a 30-day, 720-hour month, and GiB, MiB, and GiB/s are binary(1024) as written.

1. EBS vs EFS vs S3 — what goes where
2. EBS volume types and the 2025–2026 updates — gp3, io2, Adaptive Volumes, TRIM
3. Operating without downtime — Elastic Volumes, Multi-AZ, Volume Clones, Recycle Bin
4. Pricing — actual Seoul and Virginia rates with worked examples
5. Snapshots, initialization, and Multi-Attach — FSR, Provisioned Rate, DLM
6. EFS in practice — storage classes, lifecycle, throughput modes, mounts
7. CLI, Terraform, monitoring, troubleshooting, and a 12-item checklist

## 1. EBS vs EFS vs S3 — what goes where

### 1.1 The three at a glance

| Item | EBS · EFS · S3 |
|---|---|
| Access model | EBS is a **block device** attached to EC2(NVMe, you run the file system), EFS is a **shared NFSv4.1 file system**(POSIX permissions and locking), S3 is **objects**(HTTP API, no directories) |
| Scope | EBS lives in one AZ(or two with Multi-AZ since 2026-11-30), EFS Regional spans several AZs, S3 replicates across three or more AZs in a Region |
| Concurrent users | EBS: one instance(io1·io2·io2a with Multi-Attach: up to 16 in the same AZ), EFS: thousands of clients, S3: effectively unlimited |
| Capacity | EBS grows with Elastic Volumes, EFS grows and shrinks to petabytes automatically, S3 is effectively unlimited |
| Durability | EBS gp3·gp3a 99.8–99.9%, io2·io2a 99.999%, Multi-AZ gp3 99.9999% and io2 99.99999999%, EFS and S3 11 nines |
| Latency | EBS gp3 single-digit ms, io2·io2a average under 500μs for 16 KiB I/O, EFS Standard about 1ms read and 2.7ms write, IA·Archive tens of ms, S3 tens of ms |
| Billing drivers | EBS: provisioned GiB(consumed for Adaptive) + IOPS·throughput + snapshots, EFS: stored GB + transferred GB + IA·Archive access, S3: stored GB + requests + transfer |
| Typical use | EBS for databases, boot volumes, container PVCs; EFS for uploads, ML datasets, and home directories shared by several instances; S3 for static files, backups, lakehouses, images |

The real difference is **how many writers can share the data** and **how many AZs the data lives in**. A file system owned by one instance with low latency wants a block volume(EBS); several instances that need the same directory tree want POSIX shared files(EFS); data read and written by key rather than by path wants objects(S3).

### 1.2 How to choose

```mermaid
flowchart TB
  Q1{"Shared files?"}
  Q1 -- "Yes" --> Q2{"Objects enough?"}
  Q2 -- "Yes" --> S3["S3 + lifecycle"]
  Q2 -- "No" --> EFS["EFS Regional + Elastic"]
  Q1 -- "No" --> Q3{"Block device?"}
  Q3 -- "Yes" --> Q4{"Latency sensitive?"}
  Q4 -- "Yes" --> IO2["io2a · io2"]
  Q4 -- "No" --> Q5{"Unused > 250 GiB?"}
  Q5 -- "Yes" --> GP3A["gp3a"]
  Q5 -- "No" --> GP3["gp3"]
  Q3 -- "No" --> S3B["S3 or EFS"]
```

### 1.3 The AZ boundary decides cost and availability

- **EBS is tied to one AZ.** A volume lives in a single AZ; moving it to another means a snapshot(stored in the Region) or a Volume Clone(same AZ only). Multi-AZ volumes from 2026-11-30 replicate synchronously to a second AZ in the same Region and switch with the `FailoverVolumes` API, but only for gp3 and io2, at twice the price.
- **EFS Regional replicates across AZs** and needs one mount target per AZ. One Zone lives in a single AZ, can lose data if that AZ is lost, and in Seoul can only be created in `apne2-az1`, `apne2-az2`, and `apne2-az3`.
- **S3 is Regional** and absorbs AZ failures automatically. Cross-Region Replication(CRR) covers Region-level failures.

## 2. EBS volume types and the 2025–2026 updates

### 2.1 Volume types at a glance

| Volume | Specs and fit |
|---|---|
| `gp3` | 1 GiB–64 TiB, 3,000 IOPS and 125 MiB/s included, up to 80,000 IOPS(500 IOPS/GiB, 160 GiB or larger) and 2,000 MiB/s(8,000 IOPS or more, 16 GiB or larger), single-digit ms, 99.8–99.9%, bootable |
| `gp3a` | Same performance and durability as gp3, **billed on consumed storage**, no free baseline(minimum 1,000 IOPS and 125 MiB/s provisioned), TRIM on by default, no Multi-AZ |
| `io2` | Block Express, 4 GiB–64 TiB, up to 256,000 IOPS(1,000:1, 256 GiB or larger) and 4,000 MiB/s(0.256 MiB/s per IOPS, 16,000 IOPS or more), average under 500μs for 16 KiB I/O, 99.999%, Multi-Attach |
| `io2a` | Same architecture, performance, and durability as io2, billed on consumed storage, minimum 100 IOPS, TRIM on by default, Multi-Attach, no Multi-AZ |
| `io1` | Previous-generation provisioned IOPS(up to 64,000 IOPS, 1,000 MiB/s, 16 TiB); move to io2 without downtime |
| `gp2` | 3 IOPS/GiB, up to 16,000 IOPS, burst credits, 20% more per GiB than gp3 |
| `st1`·`sc1` | HDD, 125 GiB–16 TiB, up to 500 and 250 IOPS and 500 and 250 MiB/s, not bootable, sequential workloads |
| `standard` | Previous-generation magnetic, 1 GiB–1 TiB |

### 2.2 Timeline of 2025–2026 changes

| Date | Change and what it means |
|---|---|
| 2025-02-10 EFS | Access points per file system 1,000 → **10,000**(increases can be requested) |
| 2025-04-30 EBS | Every new and existing `io2` volume runs on Block Express: 256,000 IOPS, 4,000 MiB/s, 64 TiB |
| 2025-05-02 EFS | Elastic Throughput read limit 20 → **60 GiB/s**(Seoul, Mumbai, Sydney, London); write 5 GiB/s |
| 2025-05-06 EBS | **Provisioned Rate for Volume Initialization** GA: choose 100–300 MiB/s for snapshot restores |
| 2025-07-16 EBS | Volume initialization visibility: progress and estimated completion in `describe-volume-status` |
| 2025-07-22 EBS | io2 Block Express reaches all commercial and GovCloud Regions except China |
| 2025-09-26 EBS | **gp3 limits expanded**: 16 → 64 TiB, 16,000 → 80,000 IOPS, 1,000 → 2,000 MiB/s |
| 2025-10-14 EBS | **Volume Clones** GA: instant point-in-time copies in the same AZ, supported by the EBS CSI driver |
| 2025-11-20 EBS | **Recycle Bin supports EBS volumes**: keep deleted volumes 1–7 days and restore them instantly |
| 2026-01-15 EBS | **Up to four Elastic Volumes modifications per 24 hours**; start the next as soon as the last completes |
| 2026-11-30 EBS | **Adaptive Volumes(gp3a·io2a)**, **TRIM on all volume types**, and **Multi-AZ volumes** |
| 2026-12-14 EFS | **Automatic encryption** for new file systems, even when `Encrypted=false` |

### 2.3 The gp3 expansion and io2 Block Express

**gp3(2025-09-26).** Maximum size went from 16 TiB to 64 TiB(4×), IOPS from 16,000 to 80,000(5×), and throughput from 1,000 to 2,000 MiB/s(2×). The limits are linked.

- IOPS tops out at **500 IOPS per GiB**, so 80,000 IOPS needs at least 160 GiB(500 × 160 = 80,000).
- Throughput tops out at **0.25 MiB/s per provisioned IOPS**, so 2,000 MiB/s needs at least 8,000 IOPS and 16 GiB.
- The baseline 3,000 IOPS and 125 MiB/s are included in storage; you pay only for IOPS and throughput above that.
- On Outposts, gp3 stays at 16 TiB, 16,000 IOPS, and 1,000 MiB/s.
- The practical win: in containers, where RAID across volumes is awkward, a single gp3 volume can now match a 64 TiB io2 test volume.

**io2 Block Express.** Since 2025-04-30 all existing and new io2 volumes are on Block Express, and on 2025-07-22 it reached every commercial and GovCloud Region. It talks to Nitro instances over SRD(Scalable Reliable Datagram) and supports 4 GiB–64 TiB, up to 256,000 IOPS(1,000 IOPS/GiB, 256 GiB or larger), and up to 4,000 MiB/s(0.256 MiB/s per IOPS, 16,000 IOPS or more). The design point is **average latency under 500μs for 16 KiB I/O**, 99.999% durability(AFR no higher than 0.001%), and more than 10× fewer outlier I/Os above 800μs than gp3. You can move io1 volumes with `ModifyVolume` without downtime, at the same storage price with up to 4× the IOPS and throughput.

### 2.4 Adaptive Volumes — gp3a and io2a bill what you use

**Amazon EBS Adaptive Volumes**, launched 2026-11-30, changes the billing basis. You still choose a volume size(the maximum capacity your OS, file system, and applications see), but the bill is based on **the data actually stored**. The used amount is the CloudWatch metric **`VolumeConsumedBytes`**; when you delete data and the OS trims it, the bill drops.

- **Pricing shape.** The consumed-storage rate starts at the same per-GiB rate as gp3 and io2, and once a volume's consumed storage passes **500 GiB** a lower rate applies automatically. In Seoul that is gp3a $0.0912 → $0.0684 above 500 GiB and io2a $0.1278 → $0.1026 above 500 GiB. AWS says savings of up to 50% versus gp3 and up to 25% versus io2, with the tier rate up to 28% lower than the base rate(by Region; in Seoul the drop is about 25% and about 20%).
- **gp3a has no included performance.** The free 3,000 IOPS and 125 MiB/s of gp3 are gone; you pay separately from a minimum of **1,000 IOPS and 125 MiB/s**. io2a starts at 100 IOPS and matches io2's Block Express performance and durability(99.999%, under 500μs).
- **TRIM is on by default**, because on Adaptive Volumes TRIM directly reduces the bill.
- **Availability and limits.** AWS's launch says "the majority of Regions", while the user guide says **all commercial Regions and GovCloud**(except UAE, Bahrain, the AWS European Sovereign Cloud in Germany, and China). Not supported on Outposts, Local Zones, or Wavelength, and **not as Multi-AZ volumes**. Provisioned size still counts against the Regional quota(Seoul: gp3a 50 TiB, io2a 20 TiB, both adjustable).
- **Migration.** Elastic Volumes moves `gp3 → gp3a` and `io2 → io2a` without downtime. A migrated volume gets `TrimOnAttach` enabled automatically, but TRIM takes effect only after one detach and reattach.
- **Predictability.** AWS says Adaptive Volumes make the time for volume initialization, Elastic Volumes modification, and snapshot creation scale with how much data the operation moves, so it is predictable. io2a does these data-service operations faster than gp3a.

The official guidance is simple.

| Condition | Choice |
|---|---|
| Provisioned size under 250 GiB(boot volumes and so on) | `gp3` |
| Provisioned size over 1.5 TiB | `gp3a` |
| Typically more than 250 GiB unused | `gp3a` |
| Everything else | `gp3` |
| Provisioned IOPS workloads | `io2a` instead of `io2` |

```mermaid
flowchart TB
  A["Volume type check"] --> B{"Latency·high IOPS?"}
  B -- "Yes" --> C["io2a · io2"]
  B -- "No" --> D{"Over 1.5 TiB?"}
  D -- "Yes" --> E["gp3a"]
  D -- "No" --> F{"Unused > 250 GiB?"}
  F -- "Yes" --> E
  F -- "No" --> G["gp3"]
  C --> H["Switch via Elastic Volumes"]
  E --> H
  G --> H
```

The "250 GiB unused" rule comes from arithmetic. gp3a loses the included baseline, so 3,000 IOPS and 125 MiB/s cost $17.10 + $5.70 = $22.80 a month in Seoul. That equals about 250 GiB of gp3 storage($0.0912 × 250 = $22.80), so gp3a pays off once the unused space passes 250 GiB. Over 1.5 TiB provisioned, the lower rate above 500 GiB makes gp3a cheaper even at full utilization.

### 2.5 TRIM — keep deleted blocks out of snapshots and the bill

Since 2026-11-30 EBS supports TRIM on **all volume types**. When the OS deletes a file and sends an NVMe deallocate(TRIM), EBS leaves those blocks out of snapshots taken afterward, and on Adaptive Volumes the consumed storage drops too. Existing snapshots do not change.

- Defaults: **on for gp3a and io2a**, off for `gp2`, `gp3`, `io1`, `io2`, `st1`, `sc1`, and `standard`. The volume property `TrimOnAttach` turns it on or off at create or modify time, and the read-only `TrimState` shows what an attachment actually negotiated. For an attached volume, call `ModifyVolume` and then **detach and reattach**.
- TRIM is processed in **512 KiB** blocks. TRIM that does not align sees the partial block as changed and captures it in the next snapshot.
- Only volumes on **Nitro instances** support TRIM. It is not supported in Local Zones, Wavelength, or Outposts, in the Middle East(UAE, Bahrain), the AWS European Sovereign Cloud(Germany), or China, on **Multi-AZ volumes**, or on `trn2`, `trn2u`, and `p6e-gb300` instances.
- TRIM counts as I/O and **consumes provisioned IOPS and throughput** like writes. The docs recommend **periodic TRIM** with `fstrim.timer` in a low-activity window just before your regular snapshot, rather than continuous TRIM through the `discard` mount option, which can compete with the application during heavy deletes.
- Databases that compact pages or drop temporary tables benefit most. Databases that preallocate their files do not release space when rows are deleted.
- Check it three ways: the size of new snapshots, a drop in `VolumeConsumedBytes`, and the `trim_ops` statistic in the EBS detailed performance statistics.

## 3. Operating without downtime — Elastic Volumes, Multi-AZ, Volume Clones, Recycle Bin

### 3.1 Elastic Volumes — four modifications in a rolling 24 hours

Since 2026-01-15 a volume can be modified **up to four times in a rolling 24-hour window**, and you can start the next modification as soon as the previous one reaches `completed`(the old six-hour cooldown is gone). The volume must be `in-use` or `available` with all previous modifications completed. Beyond the limit you get `VolumeModificationRateExceeded` with the next allowed time in the message.

- A size increase takes effect when the modification reaches `optimizing`(usually seconds), while full performance waits for `completed`. A 1 TiB volume can take up to six hours, and a volume that is not fully initialized takes longer.
- Billing for the new configuration starts when the modification starts, and a submitted modification cannot be canceled.
- The rule of thumb is "one modification to the target spec". Several small steps burn the four-modification limit. Recurring patterns such as a nightly batch and a morning peak can now be scheduled up and down(AWS's blog example cut monthly cost by about 30%).

### 3.2 Multi-AZ volumes — synchronous replication across two AZs

Multi-AZ volumes, also from 2026-11-30, use one volume ID and **synchronously replicate** data to an active and a standby AZ. A write is acknowledged only after both replicas store it, so the **RPO is zero**. You can pre-attach an instance in the standby AZ, but it cannot read, write, or mount the file system before failover.

- **Failover.** One `FailoverVolumes` API call promotes the standby. The design target is under 10 seconds 99% of the time, and there is no automatic failover.
- **Durability.** 99.9999%(six nines) for gp3 Multi-AZ and 99.99999999%(10 nines) for io2 Multi-AZ.
- **Scope.** gp3 and io2 only, boot and data volumes, up to 64 multi-AZ volumes per instance. Multi-AZ is chosen **only at creation**; `ModifyVolume` cannot convert a single-AZ volume(take a snapshot and create a new volume). Snapshots and AMIs do not keep the multi-AZ configuration.
- **Not supported.** Multi-Attach, Fast Snapshot Restore, Volume Clone, Spot Instances, Auto Scaling groups, root volume replacement, Copy volume, EC2 managed instances, NVMe reservations, and TRIM. Not available in US West(N. California), Bahrain, UAE, GovCloud, or China.
- **Latency and price.** Read latency is close to single-AZ, but writes add the inter-AZ round trip. Storage, IOPS, and throughput are all twice single-AZ(Seoul gp3 $0.1824/GiB, IOPS $0.0114, throughput $0.0912).
- **Permissions.** The `ec2:MultiAzConfigurationType` condition key(`multi-az-1`) controls create, attach, modify, snapshot, and failover, and `ec2:AvailabilityZone` and `ec2:AvailabilityZoneId` contain both AZs. Review any policy scoped to specific AZs.

### 3.3 Volume Clones — instant point-in-time copies in the same AZ

Volume Clones(2025-10-14) copy a volume in the same AZ **with one API call**. The copy is usable within seconds while data is copied in the background.

- **Requirements.** Same account and AZ, **encrypted source only**, copy size at least the source size; type, size, IOPS, and throughput can differ. All volume types are supported, and the EBS CSI driver uses it to clone EKS persistent volumes.
- **Consistency.** Crash-consistent, like a snapshot. For application consistency, pause I/O first(PostgreSQL `pg_start_backup()`, XFS `xfs_freeze`).
- **Performance.** Until initialization finishes, the copy delivers the **lowest** of 3,000 IOPS and 125 MiB/s, the source's provisioned performance, and its own provisioned performance. The source is unaffected during the copy.
- **Price.** A one-time charge per GiB of source data($0.0008/GiB in N. Virginia, $0.000912/GiB in Seoul) plus standard volume charges for the copy.
- **Not a backup.** Snapshots remain the answer for AZ and Region failures; Volume Clones are for test and development. Volume copies do not support FSR or Provisioned Rate for Volume Initialization.

### 3.4 Recycle Bin — bring a deleted volume back for 1–7 days

Since 2025-11-20 Recycle Bin supports EBS volumes. An accidentally deleted volume can be restored directly, with no data loss between the last snapshot and the deletion.

- Volumes stay **1–7 days**(snapshots and AMIs: 1–365 days). Up to 250 retention rules per Region, 50 tag key-value pairs per rule, and up to five exclusion tag pairs for a Region-level rule.
- A restored volume keeps its tags, permissions, and encryption and is immediately available at **full performance**.
- There is no extra fee, but retained volumes and snapshots are billed at regular rates while in the Recycle Bin.
- Rules can be locked; once locked, changing or deleting them requires the unlock delay(7–30 days).
- Archived snapshots are also retained by matching rules and billed at the archived rate.

## 4. Pricing — actual Seoul and Virginia rates

The tables below come from the AWS Price List files(EC2 effective 2026-12-01, EFS published 2026-12-10). Prices are USD on-demand for a 30-day month.

### 4.1 EBS rates

| Item | Seoul(ap-northeast-2) / N. Virginia(us-east-1) |
|---|---|
| gp3 storage | $0.0912 / $0.08 per GiB-mo |
| gp3 IOPS(above 3,000) | $0.0057 / $0.005 per IOPS-mo |
| gp3 throughput(above 125 MiB/s) | $0.0456 / $0.04 per MiBps-mo |
| gp3a consumed storage | ≤500 GiB $0.0912 / $0.08, above $0.0684 / $0.06 per GiB-mo |
| gp3a IOPS·throughput | Same as gp3($0.0057, $0.0456 / $0.005, $0.04) |
| io2 storage | $0.1278 / $0.125 per GiB-mo |
| io2 IOPS | $0.0666 / $0.065, 32,001–64,000 $0.0466 / $0.0455, above 64,000 $0.0326 / $0.0319 per IOPS-mo |
| io2a consumed storage | ≤500 GiB $0.1278 / $0.125, above $0.1026 / $0.09 per GiB-mo |
| io2a IOPS | Same as io2 |
| gp2 / st1 / sc1 | $0.114 / $0.10, $0.051 / $0.045, $0.0174 / $0.015 per GiB-mo |
| Snapshots Standard / Archive | $0.05 / $0.05, $0.0125 / $0.0125 per GiB-mo |
| Archive restore / early delete | $0.03 / $0.03 per GB, $0.0125 / $0.0125 per GiB-mo |
| Fast Snapshot Restore | $0.855 / $0.75 per snapshot-AZ-hour |
| Volume Clone(one-time) | $0.000912 / $0.0008 per GiB |
| Provisioned Rate for Volume Initialization | 100–200 MiB/s $0.0027 / $0.0024, 201–300 MiB/s $0.0041 / $0.0036 per GiB |
| Multi-AZ gp3 | $0.1824 / $0.16 per GiB-mo, IOPS $0.0114 / $0.010, throughput $0.0912 / $0.08 |
| Multi-AZ io2 | $0.2556 / $0.25 per GiB-mo, IOPS $0.1332 / $0.13(32,001–64,000 $0.0932 / $0.091, over $0.0653 / $0.0637) |

### 4.2 EFS rates

| Item | Seoul / N. Virginia |
|---|---|
| Standard storage | $0.33 / $0.30 per GiB-mo |
| Infrequent Access(IA) | $0.0272 / $0.025 per GiB-mo($0.02 / $0.016 on Elastic Throughput file systems) |
| Archive | $0.01 / $0.008 per GiB-mo |
| IA reads and writes(including tiering) | $0.011 / $0.01 per GB |
| Archive reads and writes(including tiering) | $0.033 / $0.03 per GB |
| Elastic Throughput reads / writes | Reads $0.03 / $0.03, writes $0.07 / $0.06 per GB |
| Provisioned Throughput | $6.60 / $6.00 per MiBps-mo |
| One Zone / One Zone IA | $0.176 / $0.16, $0.0145 / $0.0133 per GiB-mo |

### 4.3 Worked examples(Seoul)

**EBS gp3 vs gp3a — 1,000 GiB volume, 3,000 IOPS and 125 MiB/s.**

| Scenario | Monthly cost |
|---|---|
| gp3 1,000 GiB(baseline performance included) | 1,000 × $0.0912 = **$91.20** |
| gp3a provisioned 1,000 GiB, 300 GiB consumed | 300 × $0.0912 = $27.36 + 3,000 × $0.0057 = $17.10 + 125 × $0.0456 = $5.70 → **$50.16** |
| gp3a, 800 GiB consumed | 500 × $0.0912 = $45.60 + 300 × $0.0684 = $20.52 + $22.80 → **$88.92** |
| gp3a, 1,000 GiB consumed(full) | $45.60 + 500 × $0.0684 = $34.20 + $22.80 → $102.60(gp3 is cheaper at this size) |

For a 1,000 GiB volume, gp3a is cheaper while consumed storage stays below roughly **830 GiB**. At 1,500 GiB fully used, gp3a costs $45.60 + 1,000 × $0.0684 = $68.40 + $22.80 = $136.80, the same as gp3($136.80), and above that gp3a wins even at full utilization — which is where the official "over 1.5 TiB → gp3a" guidance comes from.

**EBS io2 vs io2a — 1,000 GiB, 10,000 IOPS.**

| Scenario | Monthly cost |
|---|---|
| io2 | 1,000 × $0.1278 = $127.80 + 10,000 × $0.0666 = $666.00 → **$793.80** |
| io2a, 400 GiB consumed | 400 × $0.1278 = $51.12 + $666.00 → **$717.12** |
| io2a, 800 GiB consumed | 500 × $0.1278 = $63.90 + 300 × $0.1026 = $30.78 + $666.00 → **$760.68** |

io2a has the same rates as io2 and bills only consumed storage, so it is never more expensive than io2 unless you use more than the provisioned size.

**EFS — 1,000 GiB, Seoul.**

| Scenario | Monthly cost(access and tiering extra) |
|---|---|
| All Standard | 1,000 × $0.33 = **$330.00** |
| Standard 100 + IA 800 + Archive 100 | $33.00 + 800 × $0.0272 = $21.76 + 100 × $0.01 = $1.00 → **$55.76** |

Add one-time tiering fees(800 GiB into IA: $0.011 × 800 = $8.80; 100 GiB into Archive: $0.033 × 100 = $3.30) and actual read charges. That is about 83% less than keeping everything in Standard, but moving actively read data to IA adds $0.011/GB per read, so the 30-day rule has to match your access pattern.

### 4.4 What the rates tell you

- **gp3a's break-even is "250 GiB unused."** The larger the provisioned size and the lower the utilization, the bigger the win; near 100% utilization under 1.5 TiB, gp3 wins.
- **io2 is always a candidate for io2a.** Same performance, durability, and base rate, but consumed-storage billing — and AWS recommends io2a over io2.
- **FSR costs by the hour it is on.** $0.75/h in Virginia and $0.855/h in Seoul, so one snapshot in one AZ for a month is $540 / $615.60. Turn it off when the burst of launches is done.
- **Snapshot Archive is for 90-day-plus retention.** $0.05 → $0.0125 is 75% off, but retrieval costs $0.03/GB and takes up to 72 hours, and deleting before 90 days bills the remainder. Use it for monthly, quarterly, or yearly snapshots; keep daily incrementals in Standard(archive copies are always full snapshots and larger).
- **Multi-AZ doubles the price.** Use it only where an AZ failure needs RPO zero and a 10-second failover; otherwise cross-AZ replication or snapshot restore is enough.

## 5. Snapshots, initialization, and Multi-Attach

### 5.1 How snapshots work and what they cost

EBS snapshots are **incremental** backups stored in S3. The first snapshot is all blocks; later snapshots store only changed blocks. Deleting a snapshot removes only the blocks unique to it, so cost tracks actual change rather than "volume size × snapshot count". On a volume with TRIM enabled, deleted blocks stay out of new snapshots.

- **Manage retention with DLM(Data Lifecycle Manager).** Snapshot lifecycle policies(retention, archive tier, cross-Region copy, fast snapshot restore), AMI lifecycle policies, and event-based policies exist, and 2026 added a Multi-AZ snapshot policy.
- **Archive snapshot limits.** An archived snapshot is always a **full** snapshot and is larger than the incremental it came from. You cannot create a volume from it, share it, or copy it until you restore it to Standard, which takes up to 72 hours. The minimum archive period is 90 days, and during a **temporary restore** you pay for both the Standard copy and the archived original.
- Restore with `RestoreSnapshotTier`; once back in Standard, the snapshot is billed at $0.05/GiB-mo.

### 5.2 Why a new volume is slow — four initialization strategies

A volume created from a snapshot fluctuates in performance until every block has been downloaded from S3. An empty volume is at full performance right away; a snapshot restore is not.

| Method | Traits and when to use |
|---|---|
| Default(lazy) | Downloads blocks on first access. Latency spikes, completion is hard to predict. Small, non-sensitive restores |
| Fast Snapshot Restore(FSR) | Pre-enable a snapshot-AZ pair. Up to 16 TiB, full performance immediately up to 64,000 IOPS and 1,000 MiB/s. Five snapshots per Region(increase on request), billed per hour enabled. AMIs and DR that launch in bulk often |
| Provisioned Rate for Volume Initialization(PRVI) | Choose 100–300 MiB/s at creation and pay once based on **snapshot data size**(Seoul $0.0027/GiB for 100–200 MiB/s, $0.0041/GiB for 201–300). 5,000 MiB/s aggregate per Region. Predictable bulk launches, over 16 TiB, one-off restores |
| Volume Clone | Instant use in the same AZ, background copy. Test and development |

At 300 MiB/s, 100 GiB of snapshot data initializes in about 341 seconds(100 GiB / 300 MiB/s) for $0.41 with PRVI. FSR requires the snapshot pre-enabled in each AZ, so **one-off restores want PRVI and repeated bulk launches want FSR**. If a snapshot has FSR enabled and you specify a rate, the rate wins. PRVI is charged on snapshot data size; failed requests are not billed, but deleting the volume after creation still bills the full amount. The average rate stays within 10% of the chosen value 99% of the time.

### 5.3 Checking initialization status

Since 2025-07-16 `describe-volume-status` shows initialization progress. `InitializationStatusDetails` reports the type(`default`, `provisioned-rate`, `volume-copy`), progress 0–100, and state(`initializing`, `completed`), and PRVI volumes also show `EstimatedTimeToCompleteInSeconds`. Information can lag up to five minutes, and FSR volumes show 100% immediately after creation. An EventBridge event is emitted within five minutes of completion, so you can gate application startup on that event or on `initialization-state=completed`.

```mermaid
sequenceDiagram
  participant App as Application
  participant API as EC2 API
  participant Vol as New volume
  App->>API: CreateVolume(rate 300)
  API->>Vol: created·active
  App->>API: describe-volume-status
  API-->>App: initializing 40%·90s left
  Vol->>Vol: download blocks from S3
  API-->>App: completed + EventBridge
  App->>Vol: mount and serve traffic
```

### 5.4 Multi-Attach — several instances on one volume

Multi-Attach attaches one volume to **up to 16 Nitro instances in the same AZ**. Only `io1`, `io2`, and `io2a` support it(Windows: `io2` and `io2a` only), and there is no extra charge.

- Every attached instance can read and write, so **never use a standard file system such as XFS or EXT4**. Use a clustered file system(GFS2, OCFS2, and so on) and set up I/O fencing with NVMe reservations(`nvme resv-*`). Your application is responsible for fencing and write ordering.
- Volumes cannot be boot volumes, Multi-Attach cannot be enabled at instance launch(create the volume first), and an instance attaches a Multi-Attach volume once in its block device mapping.
- CloudWatch metrics are aggregated across all attached instances; per-instance performance is not available.
- TRIM commands follow the same write-ordering and fencing rules as writes, and each attachment has its own `TrimState`.
- The delete-on-termination setting of the last attached instance decides whether the volume is deleted, so keep the setting identical everywhere.
- Between Multi-Attach volume types you can change only among `io1`, `io2`, and `io2a`, including while attached; other types are not allowed.

## 6. EFS in practice

### 6.1 File system types and storage classes

EFS is NFSv4.1(and v4.0) shared file storage; Windows instances are not supported.

- **Regional**(recommended) replicates across AZs with a 99.99% availability SLA and 11 nines of durability. **One Zone** stores data in one AZ, can lose it if the AZ is lost, has a 99.9% SLA, and One Zone file systems are backed up automatically by AWS Backup. In Seoul, One Zone is available in `apne2-az1`, `apne2-az2`, and `apne2-az3`.
- The **storage classes** are Standard, Infrequent Access(IA), and Archive. New data always lands in Standard first, and Lifecycle Management tiers it down to IA and Archive based on last access.

| Class | Latency, minimum billing, and traits |
|---|---|
| Standard | First byte under 1ms(about 1ms read, 2.7ms write), no minimum billing. Active data, SSD latency |
| Infrequent Access | First byte tens of ms, 128 KiB minimum per file. Data accessed a few times a quarter; billed per GB read and written |
| Archive | First byte tens of ms, 128 KiB per file with 90-day minimum. A few times a year. **Elastic Throughput only** |

- **Lifecycle defaults:** "not accessed for 30 days → IA" and "not accessed for 90 days → Archive", while "transition back to Standard" is **off** by default. If some files are read again, enable Intelligent-Tiering's "on first access" policy; otherwise they stay in IA or Archive and keep charging read fees.
- A file system with a lifecycle policy that transitions to Archive **cannot switch to Bursting or Provisioned throughput**(it stays on Elastic). Archive is a per-file tier, not a file system setting.
- **The timer resets on access**, and metadata(names, ownership, directory structure) always stays in Standard. Writes to files in IA or Archive go to Standard first and can only be tiered back after 24 hours. Transitions happen between Standard and IA(and into Archive) per file, applying to the whole file system.
- **The 128 KiB minimum** is a trap. With tens of thousands of small files, billing in IA or Archive can exceed the visible GB, and tiering(write) and read charges add on top. Keep small-file datasets out of IA.

### 6.2 Throughput modes — Elastic, Provisioned, Bursting

| Mode | Traits and when to use |
|---|---|
| Elastic(default, recommended) | Scales automatically with activity and bills per GB transferred(Seoul: reads $0.03, writes $0.07). No burst credits. Unpredictable workloads, or average-to-peak ratio of 5% or less |
| Provisioned | Guarantees the MiB/s you specify($6.60/MiBps-mo), billed only above the baseline from Standard storage. Steady high load with average-to-peak of 5% or more |
| Bursting | Base of 50 KiB/s per GiB of Standard storage; with credits bursts to 100 MiB/s per TiB(minimum 100 MiB/s), without credits 50 MiB/s per TiB(minimum 1 MiB/s). No throughput charge |

- **Per-file-system limits(Elastic, Regional).** The 11 Regions with 60 GiB/s reads(Ohio, N. Virginia, Oregon, Mumbai, Seoul, Singapore, Sydney, Tokyo, Frankfurt, Ireland, London) allow **60 GiB/s read and 5 GiB/s write**; all other Regions allow 20 GiB/s read and 1 GiB/s write. Provisioned allows 3–10 GiB/s read and 1–3.33 GiB/s write; Bursting 3–5 GiB/s read and 1–3 GiB/s write.
- **Per-client limit.** With Elastic, a client mounted with `amazon-efs-utils` 2.0 or later or the EFS CSI driver gets 1,500 MiB/s combined; otherwise 500 MiB/s. Provisioned and Bursting sit at 500 MiB/s. Check the `amazon-efs-utils` version on large nodes.
- **IOPS.** Elastic Regional defaults to 250,000 read IOPS for frequently accessed data, 90,000 for infrequently accessed data, and 50,000 write IOPS, with increases up to 10× on request. Provisioned is 55,000 read and 25,000 write; Bursting and One Zone are 35,000 read and 7,000 write. Each NFS request counts as the larger of its actual size and 4 KiB toward throughput.
- **Performance mode.** General Purpose is the default and has the lowest latency. Max I/O is a previous-generation mode with higher latency that cannot be used with One Zone or Elastic, so the docs recommend General Purpose everywhere.

### 6.3 Mounts, access points, and security

- **Access points**: up to **10,000** per file system(since 2025-02-10, up from 1,000; increases can be requested). Each access point enforces a POSIX user(UID/GID) and a root directory, isolating permissions and data per application. On EKS, the EFS CSI driver creates an access point per PVC.
- **Mounting.** Use `amazon-efs-utils` with `-o tls`(encryption in transit), `-o iam`(IAM authorization for NFS clients), and `accesspoint=`. In `/etc/fstab`, add `_netdev,nofail,noresvport,tls,iam` to handle boot order and network drops. Security groups open TCP 2049, and there is one mount target per AZ.
- **IAM authorization.** `elasticfilesystem:ClientMount` and similar actions let you control NFS access through IAM; combined with `-o iam`, the instance profile becomes the file access permission.
- **Encryption.** From December 2026 **every new file system is encrypted automatically**(documented 2026-12-14). Even `Encrypted=false` in the API produces an encrypted file system. The default is the AWS managed key `aws/elasticfilesystem`, or you can pass a customer managed key. Encryption cannot be changed after creation, so an existing unencrypted file system must be migrated with Replication to a new encrypted one. For new file systems the `elasticfilesystem:Encrypted` condition key always evaluates to `true`.

### 6.4 Choosing an EFS configuration

```mermaid
flowchart TB
  A{"Avg:peak over 5%?"}
  A -- "Yes" --> P["Provisioned Throughput"]
  A -- "No" --> E["Elastic Throughput"]
  E --> T{"One AZ enough?"}
  T -- "Yes" --> OZ["One Zone"]
  T -- "No" --> R["Regional"]
  E --> L{"Many files idle 30+ days?"}
  L -- "No" --> S["Keep Standard"]
  L -- "Yes" --> C{"Mostly small files?"}
  C -- "Yes" --> S2["Skip IA"]
  C -- "No" --> IA["IA at 30d → Archive at 90d"]
```

## 7. CLI, Terraform, monitoring, troubleshooting, and checklist

### 7.1 AWS CLI — gp3a, TRIM, initialization, archive, Recycle Bin

```bash
# 1) Create a gp3a volume: size large, provision only 3,000 IOPS and 125 MiB/s(TRIM is on by default)
aws ec2 create-volume \
  --availability-zone ap-northeast-2a \
  --size 2048 --volume-type gp3a --iops 3000 --throughput 125 \
  --trim-on-attach enabled

# 2) gp3 → gp3a with no downtime. TRIM applies after one detach and reattach
aws ec2 modify-volume --volume-id vol-0123456789abcdef0 \
  --volume-type gp3a --iops 3000 --throughput 125
aws ec2 describe-volumes-modifications --volume-ids vol-0123456789abcdef0

# 3) Check TRIM property and state
aws ec2 describe-volumes --volume-ids vol-0123456789abcdef0 \
  --query 'Volumes[0].{type:VolumeType,trimOnAttach:TrimOnAttach,trimState:TrimState}'

# 4) Create from a snapshot at 300 MiB/s and watch progress
aws ec2 create-volume --availability-zone ap-northeast-2a \
  --snapshot-id snap-0123456789abcdef0 --volume-type gp3 \
  --size 500 --iops 16000 --throughput 1000 \
  --volume-initialization-rate 300
aws ec2 describe-volume-status --volume-ids vol-0123456789abcdef0 \
  --query 'VolumeStatuses[0].InitializationStatusDetails'

# 5) Move an old snapshot to the archive tier(90-day minimum)
aws ec2 modify-snapshot-tier --snapshot-id snap-0123456789abcdef0 --storage-tier archive

# 6) Region-level Recycle Bin rule keeping deleted volumes for 7 days
aws rbin create-rule --resource-type EBS_VOLUME \
  --retention-period RetentionPeriodValue=7,RetentionPeriodUnit=DAYS \
  --description "EBS volume 7-day recycle bin"
```

### 7.2 Linux — fstrim and EFS mounts

```bash
# Check that the NVMe device advertises discard(non-zero DISC-GRAN or DISC-MAX means TRIM is possible)
lsblk --discard /dev/nvme1n1

# Periodic TRIM is recommended; the discard mount option competes for provisioned IOPS during delete storms
sudo systemctl enable --now fstrim.timer
systemctl list-timers fstrim.timer

# EFS: amazon-efs-utils + TLS + IAM + access point
sudo mount -t efs -o tls,iam,accesspoint=fsap-0123456789abcdef0 \
  fs-0123456789abcdef0:/ /mnt/efs

# /etc/fstab
# fs-0123456789abcdef0:/ /mnt/efs efs _netdev,nofail,noresvport,tls,iam,accesspoint=fsap-0123456789abcdef0 0 0
```

### 7.3 Terraform — EFS lifecycle and access point

```hcl
resource "aws_efs_file_system" "data" {
  throughput_mode = "elastic"
  encrypted       = true

  lifecycle_policy {
    transition_to_ia                    = "AFTER_30_DAYS"
    transition_to_archive               = "AFTER_90_DAYS"
    transition_to_primary_storage_class = "AFTER_1_ACCESS"
  }
}

resource "aws_efs_access_point" "app" {
  file_system_id = aws_efs_file_system.data.id

  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/app"
    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "755"
    }
  }
}
```

### 7.4 Monitoring metrics

| Target | Metrics and meaning |
|---|---|
| EBS performance | `VolumeReadOps`·`VolumeWriteOps`, `VolumeQueueLength`(waiting I/O), `VolumeReadLatency`·`VolumeWriteLatency`(Nitro, 1-minute), `VolumeThroughputPercentage`·`VolumeConsumedReadWriteOps`(io1·io2·io2a) |
| EBS burst and capacity | `BurstBalance`(gp2·st1·sc1), `VolumeConsumedBytes`(Adaptive consumed storage), `trim_ops` in the detailed performance statistics |
| EFS throughput and IOPS | `MeteredIOBytes`(Elastic billed GB), `BurstCreditBalance`(Bursting), `PercentIOLimit`(proximity to the IOPS limit) |
| EFS capacity and clients | `StorageBytes`(per StorageClass: Standard, IA, Archive), `ClientConnections`, `TimeSinceLastSync` for replication |

### 7.5 Troubleshooting by symptom

| Symptom | Cause and fix |
|---|---|
| gp3 refuses 80,000 IOPS | Volume is under 160 GiB(500 IOPS/GiB). Grow it or move to io2a |
| gp3 refuses 2,000 MiB/s | Fewer than 8,000 IOPS or under 16 GiB(0.25 MiB/s per IOPS). Raise IOPS too |
| gp3a switched, bill unchanged | Check `VolumeConsumedBytes`. A migrated volume needs detach/reattach, the OS needs `fstrim.timer`, and preallocating DBs never release space |
| TRIM enabled, snapshots still large | Existing snapshots do not change; only snapshots taken **after** TRIM shrink. Check 512 KiB alignment too |
| TRIM never turns on | Xen instances, Local Zones, Wavelength, Outposts, Multi-AZ volumes, Middle East, China, European Sovereign Cloud, and `trn2`·`trn2u`·`p6e-gb300` are unsupported |
| Service slows after fstrim | TRIM consumes provisioned IOPS and throughput. Run it in a low-activity window and remove the `discard` mount option |
| Elastic Volumes returns `VolumeModificationRateExceeded` | Four modifications per rolling 24 hours. Wait for the time in the error and make one change to the target spec |
| Cannot convert to Multi-AZ | `ModifyVolume` cannot. Snapshot and create a new Multi-AZ volume; check the Region and the `ec2:MultiAzConfigurationType` permission |
| Multi-AZ write latency grew | Inter-AZ round trip is added. Benchmark a representative workload; increase queue depth or go single-AZ with app replication |
| Multi-Attach corrupts the file system | XFS and EXT4 cannot be written by several servers. Use a clustered file system and NVMe reservation fencing |
| Restored volume is slow at first | Initialization in progress. Check `describe-volume-status`, use PRVI(100–300 MiB/s) or FSR |
| FSR bill is larger than expected | Billed per snapshot-AZ-hour(Seoul $0.855/h, $615.60 a month). Enable it only for the launch window and disable it after |
| Creating a volume from an archived snapshot fails | Restore to Standard first(up to 72 hours, $0.03/GB). Early delete or permanent restore bills the remaining 90 days |
| EFS suddenly slow | Bursting ran out of `BurstCreditBalance` → move to Elastic. Check `PercentIOLimit`; 1,500 MiB/s per client needs `amazon-efs-utils` 2.0 or later |
| EFS IA costs more than Standard | 128 KiB minimum per file plus tiering and read GB charges. Keep small files out of IA |
| Cannot change throughput mode after enabling Archive | A file system using Archive stays on Elastic(cannot move to Bursting or Provisioned) |
| EFS mount times out | Security group TCP 2049, mount target in the AZ, DNS, and IAM permissions when `-o iam` is used |
| New EFS is encrypted unexpectedly | From December 2026 new file systems are always encrypted. Existing unencrypted ones cannot be changed → migrate with Replication |

### 7.6 A 12-item checklist

1. Did you pick storage by data shape? Block I/O for one instance is EBS, a directory tree shared by several instances is EFS, data read and written by key is S3.
2. Did you check the gp3 limits(64 TiB, 80,000 IOPS, 2,000 MiB/s) and their conditions(160 GiB, 8,000 IOPS and 16 GiB, Outposts exception)? Could one volume replace RAID?
3. Did you compare provisioned size with actual usage(Compute Optimizer)? Over 250 GiB unused or over 1.5 TiB provisioned means gp3a; boot volumes stay gp3.
4. Is the missing free baseline of gp3a(3,000 IOPS and 125 MiB/s cost $22.80 a month in Seoul) in your budget? Did you treat io2 as a candidate for io2a?
5. Is TRIM on? Default for gp3a·io2a; for others `TrimOnAttach=enabled` plus detach/reattach. Is `fstrim.timer` on and scheduled before regular snapshots?
6. Is the four-per-rolling-24-hours limit of Elastic Volumes in your runbook, with the next change allowed as soon as the last completes? Do you make one change to the target spec?
7. Is Multi-AZ only where RPO zero is required? Double price, added write latency, no in-place conversion, no Multi-Attach·FSR·TRIM, and the Region list checked?
8. Do DLM retention rules exist, with only 90-day-plus snapshots moved to Archive? Have you accounted for full snapshots, 72-hour restores, and $0.03/GB?
9. Is there a Recycle Bin volume rule(1–7 days) against accidental deletion, knowing retained volumes are billed normally?
10. Did you choose an initialization strategy? PRVI(100–300 MiB/s) for one-off restores, FSR for repeated bulk launches, Volume Clone for same-AZ tests?
11. Is Multi-Attach only used with a clustered file system and NVMe reservation fencing? Are boot volumes, aggregated metrics, and delete-on-termination settings checked?
12. Is EFS on Regional + Elastic Throughput + Lifecycle(IA at 30 days, Archive at 90 days, Standard on first access), with the 128 KiB minimum, small-file exclusion, Archive lock to Elastic, default encryption(2026-12), TLS+IAM mounts, and access point isolation applied?

### 7.7 Wrapping up

EBS and EFS design comes down to **"pay for what you use or what you hold"** and **"when do you need the data back."** For block I/O, use gp3(or gp3a for large, low-utilization volumes) and io2a; use TRIM and snapshot policy to keep dead data off the bill; pick PRVI, FSR, or Clone based on how often you initialize. When several instances need the same files, make EFS Regional with Elastic Throughput the default and tier to IA at 30 days and Archive at 90 days through Lifecycle — while avoiding the small-file and frequent-read traps. With Adaptive Volumes, TRIM, and Multi-AZ all arriving on 2026-11-30, both "provision large, use little" volumes and AZ-failure protection look different, so start the next cost review with `VolumeConsumedBytes` and snapshot sizes.

To go further: object storage lifecycle and cost in [S3 storage classes, lifecycle, and security](/en/posts/aws-s3-storage-classes-lifecycle-security-optimization/), database availability in [Aurora PostgreSQL architecture and failover](/en/posts/aws-aurora-postgresql-architecture-failover-scaling-design/), the network path to storage in [VPC, NAT gateway, and PrivateLink](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/), volumes on EKS in [EKS Auto Mode, Pod Identity, and access entries](/en/posts/aws-eks-auto-mode-pod-identity-access-entries-design/), observability in [CloudWatch Logs, Metrics, and Alarms](/en/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), and serverless storage access in [Lambda cold starts, concurrency, and RDS Proxy](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/).
