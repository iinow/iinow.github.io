---
layout: post
title: "PostgreSQL Backup, PITR & Disaster Recovery — Incremental Backups, pgBackRest, CNPG, and Restore Drills"
summary: "PostgreSQL 19 WAL archiving and PITR, incremental backups, pgBackRest 2.60, and CloudNativePG 1.31 with the Barman Cloud Plugin: RPO/RTO to restore drills."
image: /img/og/postgresql-backup-pitr-dr-design-en.png
image_alt: "PostgreSQL Backup, PITR & Disaster Recovery — Incremental Backups, pgBackRest, CNPG, and Restore Drills"
category: Dev
lang: en
ref: postgresql-backup-pitr-dr-design
permalink: /en/posts/postgresql-backup-pitr-dr-design/
---

<dl class="facts">
  <div><dt>PostgreSQL</dt><dd>19</dd></div>
  <div><dt>pgBackRest</dt><dd>2.60.1</dd></div>
  <div><dt>CNPG</dt><dd>1.31.0</dd></div>
  <div><dt>Barman</dt><dd>0.16.0</dd></div>
</dl>

## Having a backup is not the same as being able to recover

Run PostgreSQL long enough and you learn there is a wide gap between "backups run every night" and a request to "put the database back to 12:55 yesterday." A `pg_dump` dump is fine for reviving a single table, but it cannot take you back to a specific point in time. A physical backup from `pg_basebackup` only recovers as far as the moment it finished. What bridges the two is **continuous archiving** — keeping every completed WAL segment — and that is the foundation of **Point-in-Time Recovery (PITR)**. The PostgreSQL 19 documentation is blunt about this: "`pg_dump` and `pg_dumpall` do not produce file-system-level backups and cannot be used as part of a continuous-archiving solution. Such dumps are logical and do not contain enough information to be used by WAL replay." Feature changes like REPACK and `pg_plan_advice` were covered in [PostgreSQL 19 in Practice](/en/posts/postgresql-19/); this article asks what to back up, where, how often, and how you prove it actually restores.

As of December 2026, the current baseline in this area looks like this.

- **PostgreSQL 19** — native incremental backups are established: `pg_basebackup --incremental`, WAL summarization (`summarize_wal`), and `pg_combinebackup`.
- **pgBackRest v2.60.1** (2026-11-16) — v2.60.0 (2026-10-18) added `checksum-page-error`, which turns invalid page checksums into errors by default, and v2.59.3 (2026-10-04) urgently fixed a weak encryption subkey generation bug.
- **CloudNativePG 1.31.0** (2026-12-10) — supports PostgreSQL 19 and Kubernetes 1.37. It is the last minor release with in-tree Barman Cloud backup support (to be removed in 1.32.0).
- **Barman Cloud Plugin v0.16.0** (2026-11-09) — the CNPG-I plugin that handles object-store backups in CloudNativePG.

This article covers six areas you touch directly in operations.

1. Backup strategy and RPO/RTO design — logical vs physical vs continuous archiving, 3-2-1-1-0
2. How WAL archiving and PITR work — `archive_command` vs `archive_library`, five recovery targets, `recovery_target_action` pitfalls
3. PostgreSQL native incremental backups and combining — `pg_basebackup --incremental`, `pg_combinebackup`, `pg_verifybackup`
4. pgBackRest 2.60 in practice — stanza, full/diff/incr, S3 repository and retention, PITR restore
5. Kubernetes: CloudNativePG 1.31 + Barman Cloud Plugin 0.16 — migrating from in-tree, `ObjectStore`, `ScheduledBackup`, PITR
6. Restore drills and an incident troubleshooting checklist

## 1. Backup strategy and RPO/RTO design

### 1.1 Logical vs physical vs continuous archiving

PostgreSQL gives you three layers of backup. None replaces another, and keeping all three for different purposes is normal practice.

| | Logical (`pg_dump`) | Physical (`pg_basebackup`) | Physical + WAL archiving (PITR) |
|---|---|---|---|
| Scope | Per database or object | Whole cluster | Whole cluster |
| Format | SQL script or custom (`-Fc`, `-Fd`, `-Ft`) | Data files + `backup_manifest` | Base backup + completed WAL segments |
| Recovery point | The consistent snapshot the dump saw | End of backup (or up to WAL included via `-X stream`) | Any point present in the archive |
| PITR | Not possible (stated in the docs) | Possible with a WAL archive | Its whole purpose |
| Restore speed | Slow (load and rebuild indexes) | Fast | Base restore + time to replay WAL |
| Version/architecture portability | Across major versions and architectures | Same major version and architecture | Same major version and architecture |
| Typical use | Partial recovery, upgrade checks, audit snapshots | Periodic full backups, seeding standbys | DR with sub-minute RPO |

- **`pg_dump`** reads an MVCC snapshot and writes a consistent logical dump. With `-Fd` (directory format) and `-j`, it can dump and restore in parallel per table. But it is not a file-system-level backup, cannot be used for WAL replay, and must rebuild indexes on restore, so RTO grows on large databases.
- **`pg_basebackup`** copies the whole cluster at file level over the replication protocol. It enters and exits backup mode automatically, and the result includes a `backup_manifest` with file checksums (default algorithm `CRC32C`). The backup is taken online, but opening the restored copy in a consistent state needs the WAL generated during and after the backup (`-X stream` bundles that WAL into the backup).
- **Continuous archiving (PITR)** keeps completed WAL segments (16MB by default) in an archive so you can replay from the base backup to any point. Its limits are clear: only the whole cluster can be recovered, and you need an unbroken sequence of WAL back to the start of the base backup. Archive storage grows with the WAL generation rate.

### 1.2 Choosing a combination from RPO and RTO

RPO (Recovery Point Objective) is how much data you can afford to lose; RTO (Recovery Time Objective) is how fast you must be back in service. Decide those two numbers first, then pick the combination.

| Goal | What you need | Practical means |
|---|---|---|
| RPO 24h, RTO hours | A daily full backup | Daily `pg_dump` or `pg_basebackup` |
| RPO minutes, RTO tens of minutes to hours | Weekly to daily physical full + WAL archive | Physical full with pgBackRest + `archive_timeout` around 60s |
| RPO 0 (sync replication), RTO minutes | Synchronous standby + separate archive backup | `synchronous_commit`, synchronous standby + object-store backups |
| Surviving a region loss | Offsite object store for base and WAL | S3 bucket in another region, versioning and Object Lock |

What actually sets RPO is not `archive_timeout` alone: it is `min(archive_timeout, WAL generation pace, archive pipeline lag)`. Even with `archive_timeout = 60s`, if the archive command has been failing for ten minutes, your RPO at that moment is over ten minutes. RTO is the sum of base backup size, restore bandwidth, WAL to replay, and promotion and traffic cutover time. Whether you take a weekly or daily full depends less on RPO than on how much WAL must be replayed (that is, RTO) and archive retention cost. For read scaling and failover design, see [Read/Write Splitting and PgBouncer in Practice](/en/posts/database-read-write-split-pgbouncer-design/).

### 1.3 The 3-2-1-1-0 rule

Mapping the widely used **3-2-1-1-0** backup rule onto PostgreSQL operations:

| Number | Meaning | Implementation in PostgreSQL |
|---|---|---|
| 3 | At least three copies of the data | Primary + standby + backup in a separate store |
| 2 | At least two different media | Local block storage (standby) + object storage |
| 1 | At least one offsite copy | A bucket in another region or account |
| 1 | One offline or immutable copy | S3 Object Lock, versioning lock, or removable media |
| 0 | Zero errors in restore verification | Regular restore drills that restore, start, and check consistency |

The final zero is the point. To defend against ransomware or operator error that deletes or overwrites backups, you need an immutable copy — and unless you verify that copy actually restores, the other numbers are decoration. Design object-store lifecycle and partition-level retention together with the concepts in [PostgreSQL Partitioning and Retention Design](/en/posts/postgresql-partitioning-retention-design/).

### 1.4 The overall backup and restore flow

```mermaid
flowchart TD
  A["Primary PostgreSQL"] -->|"streaming replication"| B["Standby (hot standby)"]
  A -->|"pg_basebackup / pgBackRest full·diff·incr"| C["Base backup storage"]
  A -->|"completed WAL segments (16MB default)"| D["WAL archive (S3, object storage)"]
  C --> E["Restore target (isolated instance or namespace)"]
  D --> E
  E --> F["pg_combinebackup and pg_verifybackup check"]
  F --> G{"Reached the recovery target?"}
  G -->|"pause"| H["Inspect with SELECT, then pg_wal_replay_resume()"]
  G -->|"promote"| I["Return to service on a new timeline"]
  H --> I
```

- **The standby branch (left)** provides availability and short RTO. But a standby replicates the primary's mistakes verbatim — commit an accidental `DELETE` and the standby gets it too — so it is not a backup.
- **The base + WAL branches** are the ingredients of PITR. The base backup is the starting point; the WAL archive supplies everything to replay after it.
- **Restore targets** must first be verified somewhere isolated from production. Stopping at `pause`, checking with read queries that it is the point you want, and finishing with `pg_wal_replay_resume()` is the safe flow.

## 2. How WAL archiving and PITR work

### 2.1 WAL archiving settings — wal_level, archive_mode, archive_command vs archive_library

WAL archiving works only on *completed* segments. The archive command is invoked once a segment fills its 16MB or a forced switch happens. The settings are:

| Setting | Value | Notes |
|---|---|---|
| `wal_level` | `replica` (default) or higher; `logical` for logical decoding | With `minimal`, `archive_mode` cannot be enabled. Change requires server start |
| `archive_mode` | `off` / `on` / `always` | Requires server start. `always` also archives during recovery or standby |
| `archive_command` | Shell command with `%p` (path) and `%f` (filename) | Must exit 0 only on success. Can be changed by reload |
| `archive_library` | Name of a C archive module | Setting **both** it and `archive_command` raises an error |
| `archive_timeout` | Usually around 60s | Forces segment switches in low-traffic periods. Switched segments are still 16MB |

- **`archive_mode = always`** keeps archiving even on a server in recovery or standby. Use it when re-archiving WAL received by a standby, or when taking backups from a standby. There is no difference between `on` and `always` in normal operation.
- **`archive_command` and `archive_library`** are mutually exclusive; setting both makes the server error. With `archive_mode = on` and an empty `archive_command` (`''`), archiving is temporarily disabled and WAL piles up in `pg_wal/` (if the disk fills, PostgreSQL shuts down with a PANIC).
- **Never use a `/bin/true`-style bypass.** The docs warn that "setting `archive_command` to a command that does nothing but return true … effectively disables archiving, but also breaks the chain of WAL files needed for archive recovery." Return 0 only on success, and guard against overwriting an existing archive with a `test ! -f` prefix.
- If the archive command is terminated by a signal (other than SIGTERM during shutdown), exits with a status above 125 (such as command not found), or emits `ERROR`/`FATAL`, the archiver process aborts and the postmaster restarts it. Those failures are not counted in `pg_stat_archiver`, so check the logs too.
- After a crash PostgreSQL may try to re-archive the same WAL file. If the pre-existing archive has identical content and is fully persisted, return 0 (or `true`); if the content differs, return nonzero.

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /archive/wal/%f && cp %p /archive/wal/%f'
archive_timeout = 60
```

```sql
SELECT archived_count, failed_count,
       last_archived_wal, last_archived_time,
       last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

If `failed_count` rises or `last_archived_time` drifts away from now, investigate immediately. Watching the size of `pg_wal/` as well keeps a stalled archiver from filling the disk.

### 2.2 archive_timeout and storage cost

`archive_timeout` prevents RPO from stretching during quiet hours when a partially filled segment would otherwise wait to be archived. When it is greater than zero, the server switches to a new segment once that time has elapsed since the last switch and there has been database activity (including a checkpoint). The catch is that **a segment closed early by a forced switch is still the same full 16MB size**. Archive volume is:

`max segments per day = 86,400 ÷ archive_timeout (seconds)`, `max daily volume = segments × 16MiB`

| `archive_timeout` | Max segments per day | Max daily volume (forced switches only) |
|---|---|---|
| 30s | 2,880 | about 45GiB |
| 60s | 1,440 | about 22.5GiB |
| 300s (5 min) | 288 | about 4.5GiB |
| 900s (15 min) | 96 | about 1.5GiB |

- 60s is in the range the docs call usually reasonable ("a minute or so"), and it keeps RPO within a minute even when traffic is quiet. But seven days of retention is about 157GiB from forced switches alone. If actual WAL generation is higher, that sets the ceiling instead.
- If the cost is too high, raise `archive_timeout` (at the price of RPO in quiet periods), manage retention with object-store lifecycle, and use compression from tools like pgBackRest. If you truly need a shorter RPO, use streaming replication (a synchronous standby) rather than archiving.
- When estimating cost, separate the raw segment size (uncompressed) from actual stored bytes (compression, lifecycle, versioning). With versioning or Object Lock on, deleted objects may still be billed.

### 2.3 The five recovery targets

By default recovery replays to the end of WAL. To stop earlier, set **at most one** of these parameters. Setting more than one in the configuration file raises an error. All of them are start-only.

| Setting | Basis | Use |
|---|---|---|
| `recovery_target = 'immediate'` | As soon as a consistent state is reached (for an online backup, the end of the backup) | Verifying that a backup opens at all |
| `recovery_target_name` | A named restore point created by `pg_create_restore_point()` | An application marking a point right before a deploy or migration |
| `recovery_target_time` | Timestamp with a timezone offset (`+09`) or IANA name (`Asia/Seoul`); timezone abbreviations are not allowed | The moment an operator mistake happened (e.g. `2026-12-20 12:55:00+09`) |
| `recovery_target_lsn` | A `pg_lsn` value (e.g. `0/16B3748`) | Exact WAL position, CDC or replication checkpoints |
| `recovery_target_xid` | A 32-bit or 64-bit XID (only the low 32 bits of a 64-bit value are used; must be 3 or higher) | Just before or after a particular transaction |

- **`recovery_target_inclusive`** (default `on`) decides whether a transaction exactly at the `time`, `lsn`, or `xid` target is included. With `off`, recovery stops just before the target.
- **`recovery_target_timeline`** (default `latest`) chooses which timeline to follow. `current` is the timeline the base backup was taken on; a hex value prefixed with `0x`, such as `0x11`, is a specific timeline ID.
- Named restore points are handy when stamped from a deploy pipeline. Running `SELECT pg_create_restore_point('pre-migration-20261220');` before a schema migration lets you roll a bad deploy back precisely with `recovery_target_name`. The safe ordering of the migration itself is covered in [Zero-Downtime Schema Migration in Practice](/en/posts/zero-downtime-schema-migration/).

### 2.4 recovery_target_action pitfalls — pause, promote, shutdown

`recovery_target_action` decides what the server does once the target is reached.

| Value | Behavior | Caveats |
|---|---|---|
| `pause` (default) | Stops replay and allows read queries. Calling `pg_wal_replay_resume()` ends recovery | With `hot_standby` off it acts like `shutdown`. If a promotion is in progress, it acts like `promote`. If this is not the point you want, shut down, move the target later, and restart |
| `promote` | Ends recovery, allows writes, moves to a new timeline | Good for automated recovery and drills |
| `shutdown` | Stops the server at the target | **`recovery.signal` is not removed automatically.** Restart without changing the configuration or deleting the signal file and the server shuts down immediately |

- Recovery mode is chosen by signal files in the data directory. With `recovery.signal`, the server recovers to the configured target (or the end of the archive if none); with `standby.signal`, it runs as a standby. **If both exist, `standby.signal` takes precedence.** On completing a normal recovery, the server removes `recovery.signal` so it does not re-enter recovery.
- If a target is configured but the archive ends before it is reached, the server shuts down with a fatal error. There is no silent "looks recovered but is earlier than requested."
- `recovery_target_action` has no effect when no target is set.
- `restore_command` fetches WAL segments from the archive and must return nonzero when asked for a file that is not there. `%f` (filename), `%p` (destination path), and `%r` (last valid restart point) are substituted.

```conf
# postgresql.conf at recovery time (remove or reset after recovery)
restore_command = 'pgbackrest --stanza=app archive-get %f "%p"'
recovery_target_time = '2026-12-20 12:55:00+09'
recovery_target_inclusive = on
recovery_target_timeline = 'latest'
recovery_target_action = 'promote'
```

### 2.5 Timeline branching

When a recovered server starts accepting writes via `promote`, or a standby is promoted, PostgreSQL does not continue the existing timeline: it starts a **new timeline with the timeline ID (TLI) incremented by one**. The archive then holds a history file such as `00000002.history`, recording where it diverged from the previous timeline. Promoting twice from the same origin can fork the timeline as 1 → 2 and 1 → 2′, and the archive ends up holding WAL from several timelines.

```mermaid
sequenceDiagram
  participant P as Original primary
  participant A as WAL archive
  participant R as Recovery server
  P->>A: timeline 1 WAL 00000001000000000000000A
  Note over P: promotion at 12:00 after failure
  P->>A: writes 00000002.history then starts timeline 2
  P->>A: timeline 2 WAL 00000002000000000000000B
  R->>A: asks for recovery_target_time 11:55 on timeline 1
  A-->>R: replays timeline 1 WAL then stops
  Note over R: promotion forks to new timeline 3
```

- `recovery_target_timeline = 'latest'` (the default) follows the most recent timeline found in the archive. That is good for a standby following a promotion, but a recovery aimed at a point before an incident may pick a timeline you did not intend.
- To stop on the timeline from before the failure, set `current` or a hex ID (`0x11`). In CloudNativePG the same role is played by `recoveryTarget.targetTLI`.
- After a fork, the archive alone does not tell you which timeline is the real production history. Record the recovered server's timeline number, the history file, and the latest checkpoint timeline from `pg_controldata`.

## 3. PostgreSQL native incremental backups and combining

### 3.1 WAL summarization (summarize_wal)

PostgreSQL's native incremental backup relies on the server computing, from WAL summaries, which blocks have changed since an earlier backup. Summary files accumulate in `pg_wal/summaries`, and an incremental backup needs summaries covering **all LSNs from the start LSN of the prior backup to the start LSN of the current backup**.

```conf
# postgresql.conf — summarize_wal requires a server restart
wal_level = replica
summarize_wal = on
wal_summary_keep_time = '30d'
```

- `summarize_wal` defaults to `off`. It can be enabled on either a primary or a standby, but the server cannot start with `summarize_wal = on` while `wal_level = minimal` (switching it after start runs the summarizer but produces no summaries for `minimal` WAL).
- `wal_summary_keep_time` defaults to 10 days (a minutes-unit setting). Set it comfortably higher than the gap between a backup and the later incremental that depends on it. If required summaries have been removed or the summarizer cannot keep up, the incremental backup fails. The server looks for the summaries right after fixing the current backup's start LSN and will wait for ones not yet on disk, but waiting does not help if they are already gone.
- Because the required summary LSN range must be continuous, do not skip a link in the chain or mix in a manifest from another server.

### 3.2 `pg_basebackup --incremental`

An incremental backup is taken by handing the server the previous backup's manifest (`backup_manifest`), which sits in the root of the backup directory.

```bash
# 1) baseline full backup
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-full \
  -F plain -X stream -c fast -l "full-20261220" -P

# 2) first increment: pass the previous (full) backup's backup_manifest
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr1 \
  -F plain -X stream -c fast -l "incr1-20261220" -P \
  --incremental=/backup/base/20261220-full/backup_manifest

# 3) next increment: pass the immediately preceding increment's manifest (chain)
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr2 \
  -F plain -X stream -c fast -l "incr2-20261220" -P \
  --incremental=/backup/base/20261220-incr1/backup_manifest
```

- In the resulting backup, non-relation files are copied in full, while some relation files are replaced by incremental files holding only the blocks changed since the prior backup plus metadata.
- The prior backup may be on an earlier timeline, but it must not require WAL beyond the point where the server switched away from that timeline. Otherwise choose another prior backup or take a new full backup.
- **Checkpoint constraint**: an incremental is possible only if replay can begin from a checkpoint later than the prior backup's. On the primary this always holds because each backup triggers a new checkpoint. On a standby, replay begins from the most recent restart point, so an incremental can fail if there has been little activity since the prior backup and no new restart point was created. When taking increments from a standby, check activity or the checkpoint interval so a restart point appears in between.
- `-c fast` requests a fast checkpoint at backup start; the default `spread` waits for the next scheduled checkpoint.

### 3.3 pg_combinebackup and pg_verifybackup

An incremental backup **cannot be started directly**. You must gather the whole dependency chain from the full backup to the latest increment and build a synthetic full backup before starting the server.

```bash
# list old to new
pg_combinebackup -o /restore/20261220-synthetic \
  /backup/base/20261220-full \
  /backup/base/20261220-incr1 \
  /backup/base/20261220-incr2

# verify the synthetic result against its manifest
pg_verifybackup /restore/20261220-synthetic
```

- Arguments go **from the oldest full backup to the newest increment**. The output directory is required via `-o`. A synthetic result can itself be input to a later `pg_combinebackup`, so you can fold an old chain into one backup to keep chain length down.
- `pg_combinebackup` verifies only that the inputs form a legal chain; it does not check whether each individual backup is intact. Verify file integrity with `pg_verifybackup`.
- To speed up copying, use `-k` (hard links), `--clone` (reflink on Btrfs, XFS, APFS), or `--copy-file-range` (Linux, FreeBSD). `-k` requires inputs and output on the same file system, and modifying the output directory (starting the server, for example) affects the input backups too, so reserve it for copies you will discard. Relocate tablespaces with `-T old=new`.
- **Checksum caveat**: `pg_combinebackup` does not recompute page checksums. Combining backups taken with checksums disabled and enabled can leave pages with invalid checksums in the result. After changing checksum state with `pg_checksums`, take a new full backup.

### 3.4 Limitations and managing the retention chain

- **PostgreSQL does not track dependencies for you.** The documentation states that "PostgreSQL has no built-in mechanism to figure out which backups are still needed as a basis for restoring later incremental backups. You must keep track of the relationships between your full and incremental backups on your own." The moment you use native increments, you own the backup catalog: full → incr1 → incr2, creation times, manifest paths, expiry dates.
- **Increments make sense for large databases.** The docs say they typically only make sense "for relatively large databases where a significant portion of the data does not change, or only changes slowly"; for a small database full backups are simpler, and for a large one whose data changes heavily, an increment is not much smaller than a full.
- **Retention rules**: expire increments that depend on a full before deleting that full. If you folded a chain with `pg_combinebackup`, record the synthetic backup's manifest as the new baseline. Make sure the retention policy covers both the backup chain and WAL archived from the start of the oldest base backup.
- **Backup history files**: taking a base backup writes a history file to the archive named like `0000000100001234000055CD.007C9330.backup`. WAL segments numerically earlier than the ones that file needs are no longer required for that base backup. When keeping several backup sets, only clean up against the oldest backup.

Compared with a tool that manages diff/incr chains and expiry (pgBackRest):

| | PostgreSQL native incremental | pgBackRest 2.60 |
|---|---|---|
| Chain and expiry | Manual (dependencies untracked) | Tool maintains full/diff/incr dependencies and expires |
| Storage | Filesystem-oriented | S3, GCS, Azure, SFTP, local; bundling and block incremental |
| Encryption and compression | Up to your backup tooling | Built in (`repo1-cipher-type`, `zstd`, etc.) |
| Parallelism | `-j` (compression/transfer) | `process-max`, `repo1-block` |
| Best for | Needing increments with only standard tools, minimal dependencies | Running backups overall: retention, verification, object storage |

## 4. pgBackRest 2.60 in practice

### 4.1 stanza-create and backup types

In pgBackRest a stanza is the backup configuration for one cluster. First point PostgreSQL at pgBackRest's archive command.

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'pgbackrest --stanza=app archive-push %p'
```

```bash
# create the stanza and check connectivity
pgbackrest --stanza=app stanza-create
pgbackrest --stanza=app check

# full / differential (since last full) / incremental (since last backup of any type)
pgbackrest --stanza=app --type=full backup
pgbackrest --stanza=app --type=diff backup
pgbackrest --stanza=app --type=incr backup

# repository state (JSON output is handy for dashboards and alerts)
pgbackrest --stanza=app info --output=json
```

- **full** is a complete backup, **diff** contains changes since the last full, and **incr** contains changes since the last backup of any type. Longer increment chains mean more backups to read at restore time, so a common pattern is a weekend full, weekday increments, and a monthly diff.
- `repo1-block=y` (block incremental) stores only changed blocks of large files, and `repo1-bundle=y` bundles many small files to cut object-store request counts. Both pay off on object storage.
- `pgbackrest check` confirms the archive command actually works, the repository is reachable, and the WAL archive has no gaps. Run it on a schedule.

### 4.2 pgbackrest.conf — S3 repository, retention, parallelism

```ini
[global]
repo1-type=s3
repo1-path=/pg-backup
repo1-s3-bucket=acme-pg-backups
repo1-s3-region=ap-northeast-2
repo1-s3-endpoint=s3.ap-northeast-2.amazonaws.com
repo1-s3-uri-style=auto
repo1-storage-verify-tls=y

# storage layout: bundle small files, block-incremental for large ones
repo1-bundle=y
repo1-block=y
repo1-block-size=4

# encryption: keep the pass out of this file and inject it via the
# PGBACKREST_REPO1_CIPHER_PASS environment variable from a secret manager
repo1-cipher-type=aes-256-cbc

# retention: 4 fulls by count, 2 diffs, archive expired with the fulls
repo1-retention-full=4
repo1-retention-full-type=count
repo1-retention-diff=2
repo1-retention-archive=4

# compression, parallelism, archiving
compress-type=zst
compress-level=3
process-max=4
start-fast=y
archive-async=y
archive-push-queue-max=8GiB
spool-path=/var/spool/pgbackrest

[global:archive-push]
process-max=2

[app]
pg1-path=/var/lib/postgresql/19/main
pg1-port=5432
pg1-user=postgres
```

- **Retention**: `repo1-retention-full=4` keeps up to four full backups (`repo1-retention-full-type=count`; use time-based if you prefer a period). `repo1-retention-diff=2` keeps two diffs, and `repo1-retention-archive` decides how far back archive is kept relative to fulls. It defaults to the full retention setting; making it shorter than that makes the oldest full backup unrestorable.
- **Parallelism**: `process-max` sets parallel file-processing processes for backup and restore. Lowering it under `[global:archive-push]` keeps WAL archiving from being starved when a backup is busy.
- **`start-fast=y`** forces a fast checkpoint at backup start so the backup does not wait for a scheduled checkpoint. `archive-async=y` runs archive pushes asynchronously so PostgreSQL's `archive_command` returns quickly. Watch the capacity of the spool path (`spool-path`) when using it.
- **`archive-push-queue-max`** is dangerous and essential to understand. Once the queue exceeds the limit, pgBackRest tells PostgreSQL the WAL was archived and **drops it**. From that moment the archive log stream is broken, PITR past that point is impossible, and a new backup is required. Set the limit generously while accounting for disk headroom for `pg_wal`, and act immediately if the warning appears in the log.
- Do not put `repo1-cipher-pass` in the config file as the comment says; inject it via environment variable or a permission-restricted file. For S3 access, prefer role-based credentials such as IRSA over long-lived keys.

### 4.3 Notes on the 2.60 releases

| Version | Date | Key changes |
|---|---|---|
| v2.60.1 | 2026-11-16 | Fixed `annotate` overwriting the default repository's `backup.info` when annotating a backup in a non-default repository, which lost the encryption key and made backups unrestorable. Also fixed block-incremental restore failures on SFTP (leaked file handles), use-after-free after reconnect, excessive memory use, and OpenSSL minimum TLS version and error reporting |
| v2.60.0 | 2026-10-18 | Added the `checksum-page-error` option, GCS Workload Identity Federation (`repo-gcs-key-type=web-id`), and multi-file/range prefetch for object stores (`repo-storage-prefetch` default 3, `repo-storage-read-over` default 64KiB) |
| v2.59.3 | 2026-10-04 | Urgent fix: OpenSSL failures to get system random data were ignored, allowing weak encryption subkeys and salts (now reported as an error) |
| v2.59.2 | 2026-09-27 | PostgreSQL 19beta4/rc1/rc2 support |

- **The `checksum-page-error` behavior change affects operations directly.** Since v2.60.0, `backup` warns per file and reports a total warning count at the end (warning by default), while `restore` and `expire` **error** by default. Encountering a file with an invalid page checksum during restore stops recovery and leaves the cluster incomplete and unable to start. `expire` refuses to expire if the oldest retained backup would contain checksum errors, which also blocks archive expiry in that repository.
- This intentionally stops "quietly restoring corrupted data," but one corrupt page can halt your retention policy and make storage grow. When checksum warnings appear, first identify the file and block and investigate the cause (disk, memory, copy path). If you must let expiry proceed on warnings, set `checksum-page-error=n`; if corruption is still plausible, take a new full backup to start a fresh chain.
- **If you run an encrypted repository on anything older than v2.59.3, upgrade immediately.** That bug could generate subkeys and salts from non-random memory when OpenSSL failed to fetch randomness.
- v2.60.1 fixes a bug where a single `annotate` could lose the default repository's recovery key in encrypted setups, so 2.60.1 or later is the version to run.

### 4.4 PITR restore procedure

```bash
# 1) restore to a point in time into an empty destination directory
pgbackrest --stanza=app restore \
  --type=time --target="2026-12-20 12:55:00+09" \
  --target-action=promote \
  --destination=/restore/pgdata \
  --delta

# 2) check ownership and permissions of the destination, then start
pg_ctl -D /restore/pgdata -l /restore/postgres.log start

# 3) verify the result
psql -h /restore -c "SELECT pg_is_in_recovery(), pg_last_xact_replay_timestamp();"
```

- `--type` is one of `default` (to end of archive), `immediate`, `time`, `lsn`, `xid`, `name`, or `standby`. Timestamps in `--target` need a timezone offset. `--target-action` is `pause` (default), `promote`, or `shutdown`, and `--target-exclusive` stops just before the target.
- Without `--set`, the tool picks the backup set that fits the target (the full plus its dependent diffs and increments). `--delta` restores only files that differ from what is already in the destination.
- `--type=immediate` or a specific time runs fast once the backup set is identified; `--type=name` and `xid` may scan the whole archive and be slower. Measure the difference in your drills.

```mermaid
flowchart TD
  A["Restore request (time, LSN, name)"] --> B["pgbackrest restore --type=time"]
  B --> C["Restore matching full + diff·incr chain"]
  C --> D["Replay WAL from the archive via restore_command"]
  D --> E{"Recovery target reached?"}
  E -->|"no — missing segment"| F["Check missing segment and timeline, then stop"]
  E -->|"yes"| G{"target-action"}
  G -->|"pause"| H["Run verification queries, then pg_wal_replay_resume()"]
  G -->|"promote"| I["Promote to a new timeline and serve traffic"]
  G -->|"shutdown"| J["Stop at the exact point, check recovery.signal"]
  H --> I
```

## 5. Kubernetes: CloudNativePG 1.31 + Barman Cloud Plugin 0.16

### 5.1 From in-tree to plugin

CloudNativePG has phased out in-tree Barman Cloud backup (`spec.backup.barmanObjectStore`) since 1.26, and **1.31 is the last minor release with it**. Native support is removed in 1.32.0, so if you plan to move to 1.32 around this writing (1.31.0, 2026-12-10), migrate to the plugin first.

| | In-tree `spec.backup.barmanObjectStore` | Barman Cloud Plugin |
|---|---|---|
| Status | Deprecated since 1.26, last in 1.31, removed in 1.32.0 | Recommended. Requires CNPG 1.30+, cert-manager and mTLS certificates; installed in the operator's namespace |
| Configuration | `Cluster.spec.backup` | `ObjectStore` CR (`barmancloud.cnpg.io/v1`) + `Cluster.spec.plugins` |
| Retention | `Cluster.spec.backup.retentionPolicy` | `ObjectStore.spec.retentionPolicy` |
| Running backups | `Backup`/`ScheduledBackup` with `method: barmanObjectStore` | `method: plugin` + `pluginConfiguration.name: barman-cloud.cloudnative-pg.io` |
| External clusters | `externalClusters[].barmanObjectStore` | `externalClusters[].plugin` |
| Metrics | `cnpg_collector_last_failed_backup_timestamp`, etc. | Renamed to `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp`, etc. |
| Existing backups | — | Compatible with in-tree backups; migration is lossless |

- Migration steps: ① install the plugin → ② create an `ObjectStore` copying the existing `barmanObjectStore` content (moving retention from `Cluster` to `ObjectStore.spec.retentionPolicy`) → ③ make **one atomic change** to the `Cluster`: remove `spec.backup` and add `barman-cloud.cloudnative-pg.io` with `isWALArchiver: true` under `plugins` (this triggers a rolling update) → ④ switch `ScheduledBackup` to `method: plugin` → ⑤ change `externalClusters[].barmanObjectStore` to `plugin` → ⑥ update metric names.
- `serverName` on `ObjectStore` exists only for API compatibility with the in-tree API and **must be left empty**. Where a server name is needed, pass it as a Cluster plugin parameter (`parameters.serverName`).
- **CNPG 1.31.0** supports PostgreSQL 19, and the default image for new clusters is `19.0-system-trixie`. It adds Kubernetes 1.37 support, is the first minor release since CNCF Incubating, and fixes `GHSA-725c-v6f3-3fwv` (a `monolith` initdb import with a non-empty `roles` list wrote password verifiers of source roles to the logs). That fix is backported to 1.29.x and 1.30.3.
- Upgrading triggers one rolling update of every cluster, disables `automountServiceAccountToken` on instance pods, and moves bootstrapping from a Job to an init container. Online volume snapshot backups no longer include the dedicated WAL volume, so snapshot restores need a working WAL archive. New clusters use ECDSA P-384 certificates, and `CONNECT` is revoked from `PUBLIC` on operator-created databases.
- **Barman Cloud Plugin v0.16.0** (2026-11-09) runs as a sidecar next to each instance pod and handles WAL archiving, base backups, and restores. Underlying `barman-cloud` v0.7.0 brought `zstd` compression for base backups, `s3AddressingStyle`, and SSE-C (customer-provided keys); v0.13.0 added `lz4`. As the CNPG docs say, **object-store backups do not support incremental or differential copies.** If you need increments, either run physical backups yourself or consider volume snapshots (depending on storage class support). With WAL archiving configured, CNPG states you get an RPO of 5 minutes or less out of the box.

### 5.2 ObjectStore

```yaml
apiVersion: barmancloud.cnpg.io/v1
kind: ObjectStore
metadata:
  name: pg-prod-s3
  namespace: db
spec:
  configuration:
    destinationPath: s3://acme-pg-backups/prod
    endpointURL: https://s3.ap-northeast-2.amazonaws.com
    s3Credentials:
      accessKeyId:
        name: pg-prod-s3-creds
        key: ACCESS_KEY_ID
      secretAccessKey:
        name: pg-prod-s3-creds
        key: SECRET_ACCESS_KEY
    wal:
      compression: zstd
      maxParallel: 8
    data:
      compression: zstd
  retentionPolicy: "30d"
  instanceSidecarConfiguration:
    retentionPolicyIntervalSeconds: 1800
```

- `.spec.configuration` has the same format as the in-tree `barmanObjectStore`. `wal.maxParallel` downloads WAL in parallel during recovery to shorten restore time.
- `spec.retentionPolicy: "30d"` is where retention moved from the Cluster. It governs backup and WAL retention together; raise it if your PITR window must be longer.
- In production, prefer injecting credentials through the instance service account with IRSA or Workload Identity rather than static access key secrets.
- `instanceSidecarConfiguration` applies to the sidecar of every instance using that object store; changing it may roll out the clusters at the next reconciliation.

### 5.3 Cluster and ScheduledBackup

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod
  namespace: db
spec:
  instances: 3
  imageName: ghcr.io/cloudnative-pg/postgresql:19.0-system-trixie
  storage:
    size: 100Gi
  walStorage:
    size: 10Gi
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: pg-prod-nightly
  namespace: db
spec:
  # 6-field cron (seconds first). Evaluated in the operator pod's timezone
  # (typically UTC), so UTC 17:30 = KST 02:30
  schedule: "0 30 17 * * *"
  backupOwnerReference: self
  cluster:
    name: pg-prod
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
```

- `isWALArchiver: true` in `spec.plugins` enables WAL archiving, and `parameters.barmanObjectName` points at the archive `ObjectStore`. With this single setting, base backups use the same store.
- `ScheduledBackup.schedule` is a **6-field cron that includes seconds** (Go `cron` package format), unlike a Kubernetes CronJob's 5 fields. `spec.cluster` is immutable after creation; with `backupOwnerReference: self` the `ScheduledBackup` owns its `Backup` objects, which makes cleanup easy. `suspend: true` pauses the schedule and `immediate: true` takes one backup right away.
- CNPG docs state that with WAL archiving, you get RPO of 5 minutes or less out of the box, even across regions. That is the figure when the archive pipeline is healthy; actual RPO depends on `archive_timeout` and object-store latency. Watch archive lag and failures through metrics.
- If you manage CNPG resources with GitOps, apply the secret and state separation principles from [Infrastructure as Code with Terraform and OpenTofu](/en/posts/terraform-opentofu-iac-production-design/). For health checks on a restored cluster, see the probe design in [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/).

### 5.4 PITR — bootstrap.recovery

In CNPG, recovery is not an in-place rewind of the existing cluster: it **bootstraps a new cluster from the base backup**.

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod-restore
  namespace: db
spec:
  instances: 3
  storage:
    size: 100Gi
  bootstrap:
    recovery:
      source: pg-prod-origin
      recoveryTarget:
        targetTime: "2026-12-20T03:55:00Z"   # 12:55 KST
        exclusive: false
  externalClusters:
    - name: pg-prod-origin
      plugin:
        name: barman-cloud.cloudnative-pg.io
        parameters:
          barmanObjectName: pg-prod-s3
          serverName: pg-prod
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

- `bootstrap.recovery.source` names an entry in `externalClusters`, and that entry's `plugin.parameters.serverName` points at the source cluster's backup prefix.
- `recoveryTarget` takes exactly one of `targetTime`, `targetXID`, `targetName`, `targetLSN`, or `targetImmediate`. `targetTime` is RFC 3339, and timestamps without a timezone are interpreted as UTC, so state `Z` or `+09:00` explicitly. `exclusive: true` stops just before the target, and `targetTLI` pins a timeline.
- With `targetTime` or `targetLSN`, the operator automatically picks the closest backup completed before the target. For `targetName`, `targetXID`, or `targetImmediate` it cannot, so you must also specify `backupID` (a Barman backup ID such as `20261219T173000`).
- Without `recoveryTarget`, recovery replays to the latest WAL on the default timeline (`latest`). Until the cluster is promoted, no catalog changes or role overrides are allowed; `.spec.database`, `owner`, and `secret` apply only after recovery completes.
- To enable WAL archiving again on the restored cluster, keep `spec.plugins` and optionally use separate read-only source and write stores. Check the result with `kubectl cnpg status` and `kubectl get backups`.

## 6. Restore drills and an incident troubleshooting checklist

### 6.1 An automated routine that proves recoverability

There is only one way to verify a backup: actually restore it and open it as a service. Fix the following sequence and run it on a schedule.

1. **Isolated restore** — restore the latest backup chain (full plus dependent diff/incr) into a namespace or host isolated from production in network and credentials. Do not grant it access to the production database.
2. **Integrity checks** — check chain and checksums with `pg_verifybackup` (native) or pgBackRest restore logs and `pgbackrest info`. After start, check `pg_is_in_recovery()`, `pg_last_xact_replay_timestamp()`, and the timeline, and query application invariants such as row counts, latest order timestamp, and sequence values. If index integrity is in question, use `amcheck`'s `bt_index_check()`; the underlying concepts are in [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/).
3. **Measure RTO and RPO** — record time from restore start to accepting queries (RTO) and the gap between the last replayed WAL time/LSN and the assumed failure time (RPO). If you miss the RTO target, look for the cause in backup size, network, WAL volume, and `process-max`.
4. **Backup round trip** — take a backup from the restored cluster and restore it again with the same procedure. This catches cases where backups break after a restore.
5. **Record and clean up** — document the chain used, elapsed time, RPO/RTO, and failure points, then remove the isolated resources. Baseline cadence: a full restore at least monthly, an incremental chain restore at least weekly.

### 6.2 The five most common failures

| Symptom | Cause | Check | Action |
|---|---|---|---|
| Archive lag | `archive_command` failing or slow, spool or disk full, `archive-push-queue-max` exceeded | `pg_stat_archiver.failed_count` and `last_failed_wal`, `pg_wal` size, pgBackRest `archive-push` logs | Fix the root cause (permissions, network, capacity). If the queue limit dropped WAL, PITR past that point is impossible — take a new full backup |
| Broken WAL chain | A `/bin/true` bypass, overwriting an archive, manual deletion, retention that expired needed WAL | `could not find file` in restore logs, WAL range in `pgbackrest info`, the missing segment name | Never overwrite the archive (`test ! -f`); keep retention longer than the backup chain plus lag margin; run `pgbackrest check` regularly |
| Timeline mismatch | Timeline fork after promotion, multiple timelines in the archive, `recovery_target_timeline=latest` picking an unintended one | `.history` files, the leading 8 hex digits of WAL filenames (timeline ID), latest checkpoint timeline from `pg_controldata` | Specify `current` or a `0x..` timeline during restore. In CNPG use `recoveryTarget.targetTLI` |
| Missing incremental base | Expiring an earlier full or increment in native incrementals, manual deletion ignoring dependencies, a broken `pg_combinebackup` chain | Backup chain and manifest list, "missing required backup" in restore logs | Keep a dependency table. pgBackRest expires with dependencies in mind, so do not delete manually. For native incrementals, expire dependent increments before the full |
| Checksum error | Disk or transfer corruption, mixed chains after changing `pg_checksums` state, pgBackRest 2.60.0+ restore/expire erroring by default | Checksum warnings in backup/restore logs, `pg_verifybackup` | Investigate the cause and take a new full backup. `checksum-page-error=n` is a temporary warning-only measure; expiry refusal persists until the error in the oldest backup is resolved |

### 6.3 Troubleshooting flow

```mermaid
flowchart TD
  A["Backup or restore problem"] --> B{"Did the restore fail?"}
  B -->|"yes"| C{"Error says could not find file or missing WAL?"}
  C -->|"yes"| D["Check for WAL archive gaps or broken chain"]
  C -->|"no"| E{"Timeline error?"}
  E -->|"yes"| F["Check history files and timeline ID, then pin it"]
  E -->|"no"| G{"Checksum error?"}
  G -->|"yes"| H["Investigate corrupt blocks, take a new full backup"]
  G -->|"no"| I["Check pg_combinebackup chain and that incremental bases exist"]
  B -->|"no — only archive lag"| J{"pg_stat_archiver failures or lag?"}
  J -->|"yes"| K["Check archive command, credentials, capacity, spool"]
  J -->|"no"| L["Check pg_wal size and archive-push-queue-max"]
```

### 6.4 Operations checklist

**Backup settings**

- `wal_level = replica` or higher, `archive_mode = on` (`always` for standby backups or re-archiving), and `archive_command` returning 0 only on success without overwriting existing files
- `archive_timeout` around 60s, with retention and storage cost calculated including forced-switch volume (about 22.5GiB/day at 60s)
- Does retention (number or period of fulls) cover both the backup chain and WAL archived back to the start of the oldest full?
- For native incrementals: is `summarize_wal = on` (restart required) with `wal_summary_keep_time` comfortably above the increment interval, and is the chain dependency table maintained?
- pgBackRest 2.60.1 or later, and 2.59.3 or later for encrypted repositories; have you sized `archive-push-queue-max` together with `pg_wal` disk headroom?
- On CNPG 1.31, have you moved to the Barman Cloud Plugin (in-tree is removed in 1.32), left `ObjectStore.serverName` empty, and moved `retentionPolicy` to the `ObjectStore`?

**Monitoring and alerts**

- Alerts on rising `pg_stat_archiver.failed_count`, drifting `last_archived_time`, and growing `pg_wal`
- Alerts on the age of the latest full/diff/incr in pgBackRest `info` and on backup failures
- Are `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp`, `..._last_available_backup_timestamp`, and `..._first_recoverability_point` on your CNPG dashboards?
- Are checksum warnings and expiry refusals noticed?

**Restore drills**

- Did you actually restore into an isolated environment at least monthly with a full plus the latest increment chain?
- Did you measure RTO and RPO and record the cause when targets were missed?
- Did you check consistency after restore: row counts, latest timestamps, sequences, indexes?
- Are the drill results and runbook kept up to date?

A backup is proven not by "it's running" but by "it can take us back." Put `pg_stat_archiver`, the backup repository state, and the record of regular restore drills on one dashboard, and treat backups as alive only when all three are green together. For collecting these signals in one place, continue with [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/).
