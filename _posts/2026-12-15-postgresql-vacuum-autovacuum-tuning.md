---
layout: post
title: "PostgreSQL VACUUM과 Autovacuum 실무 튜닝 — Bloat, Wraparound, PG 17~19 변화까지"
summary: "autovacuum이 도는데도 테이블은 커집니다. MVCC dead tuple과 VACUUM 단계, 트리거 공식(50+0.2×N), 워커 예산 분배 함정, xmin horizon 4가지, XID wraparound와 eager freezing, PG 17~19 변화까지 정리합니다."
image: /img/og/postgresql-vacuum-autovacuum-tuning.png
image_alt: "PostgreSQL VACUUM과 Autovacuum 실무 튜닝 — Bloat, Wraparound, PG 17~19 변화까지"
category: 개발
lang: ko
ref: postgresql-vacuum-autovacuum-tuning
---

<dl class="facts">
  <div><dt>기본 Scale</dt><dd>20<small>%</small></dd></div>
  <div><dt>Freeze Max Age</dt><dd>2억</dd></div>
  <div><dt>PG 18 Max Threshold</dt><dd>1억</dd></div>
  <div><dt>Failsafe</dt><dd>16억</dd></div>
</dl>

## "autovacuum은 매일 도는데 테이블이 네 배가 됐다"

주문 이력 테이블의 디스크 사용량이 3주 만에 네 배가 됐습니다. `pg_stat_all_tables`에는 `last_autovacuum`이 매일 찍혀 있었고, 로그에도 오류는 없었습니다. 그래서 처음에는 "autovacuum이 안 도는 게 아니다"에서 조사가 멈췄습니다.

실제로는 세 가지가 겹쳐 있었습니다.

1. 테이블이 2억 행이라 autovacuum은 **dead tuple이 4천만 건을 넘어야** 시작했습니다. 공식이 `50 + 0.2 × reltuples`이기 때문입니다.
2. 4천만 건을 회수하는 동안 다음 4천만 건이 쌓였습니다. 회수 속도보다 발생 속도가 빠른 구간이 있었습니다.
3. 배치가 도는 시간대에 열려 있던 `idle in transaction` 세션이 **xmin horizon**을 붙잡고 있어서, 정작 스캔한 페이지들이 회수되지 않았습니다.

세 가지 모두 "autovacuum을 켰는가"와는 다른 문제입니다. 이 글은 그 다음 질문들 — **언제 시작하는가(트리거), 얼마나 빨리 도는가(비용), 무엇이 막고 있는가(xmin horizon), 그리고 무엇이 가장 위험한가(wraparound)** — 를 순서대로 정리합니다.

힙 페이지와 인덱스 구조, `Index Only Scan`이 Visibility Map에 의존하는 이야기는 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)에서 다뤘습니다. 여기서는 그 페이지들이 **어떻게 회수되는가**에 집중합니다.

## 1. MVCC와 dead tuple — VACUUM이 실제로 하는 일

### 1.1 UPDATE는 지우지 않고 표시한다

PostgreSQL은 MVCC로 동시성을 처리합니다. `UPDATE`는 기존 행을 고치는 대신 **새 버전을 다른 위치에 쓰고**, 이전 버전의 `xmax`에 현재 트랜잭션 ID를 적습니다. `DELETE`는 새 버전을 쓰지 않고 이전 버전에 `xmax`만 적습니다.

```sql
-- 한 행을 세 번 갱신하면 힙에는 버전이 세 개 생긴다
UPDATE orders SET status = 'PAID'   WHERE id = 42;
UPDATE orders SET status = 'SHIPPED' WHERE id = 42;
UPDATE orders SET status = 'DONE'   WHERE id = 42;
```

이때 세 버전의 `xmin`/`xmax`는 각각 다른 값을 갖습니다. 어떤 트랜잭션은 첫 번째 버전을, 다른 트랜잭션은 세 번째 버전을 봐야 할 수 있기 때문에 아무도 마음대로 지울 수 없습니다. 이 구조 덕분에 읽기가 쓰기를 막지 않지만, 대신 **아무도 볼 수 없게 된 버전(dead tuple)** 이 쌓입니다.

dead tuple은 두 종류의 비용을 만듭니다.

- **힙 공간**: 회수되기 전까지 그 자리를 다른 행이 쓸 수 없습니다. 테이블 파일은 줄지 않고 늘기만 합니다.
- **인덱스 엔트리**: 인덱스는 여전히 그 위치를 가리킵니다. 조회는 죽은 지점을 따라가 확인하고 버립니다. 인덱스가 클수록 손해가 커집니다.

### 1.2 VACUUM의 단계

`VACUUM`은 한 번에 테이블을 다시 쓰지 않습니다. 진행 상황은 `pg_stat_progress_vacuum.phase`에 그대로 노출됩니다.

```mermaid
flowchart TB
  A["VACUUM 시작"] --> B["scanning heap<br/>dead tuple 수집 · TidStore"]
  B --> C["vacuuming indexes<br/>죽은 인덱스 엔트리 제거"]
  C --> D["vacuuming heap<br/>line pointer 회수 · VM/FSM 갱신"]
  D --> E{"힙 스캔이<br/>끝났나"}
  E -->|"아니오 (메모리 부족)"| B
  E -->|"예"| F["cleaning up indexes"]
  F --> G{"꼬리 빈 페이지<br/>있나"}
  G -->|"있음"| H["truncating heap<br/>ACCESS EXCLUSIVE"]
  G -->|"없음"| I["performing final cleanup<br/>통계 · relfrozenxid"]
  H --> I
```

단계별로 하는 일은 이렇습니다.

1. **힙 스캔** — Visibility Map을 보고 이미 all-frozen인 페이지는 건너뜁니다. 나머지 페이지에서 dead tuple을 찾아 위치(TID)를 모으고, 가능하면 같은 페이지 안에서 정리(prune)합니다. 모은 위치는 PG 17부터 **TidStore**(radix tree)에 담깁니다.
2. **인덱스 정리** — 모아 둔 TID로 인덱스에서 죽은 엔트리를 지웁니다. 인덱스마다 한 번씩, 병렬 워커를 쓸 수 있습니다.
3. **힙 회수** — 죽은 line pointer를 회수해 재사용 가능 상태로 만들고, 해당 페이지의 Visibility Map 비트를 갱신합니다. 여기서 free space map도 함께 갱신됩니다.
4. **꼬리 페이지 truncate** — 테이블 끝에 완전히 빈 페이지가 있고 `ACCESS EXCLUSIVE` 락을 잡을 수 있으면 파일을 줄입니다. 이때만 OS에 공간이 반환됩니다.
5. **final cleanup** — `pg_class` 통계와 `relfrozenxid`, 누적 통계 시스템을 갱신합니다.

중요한 점은 2~3단계가 **여러 번 반복될 수 있다**는 것입니다. dead tuple 위치를 담을 메모리(`maintenance_work_mem`, autovacuum은 `autovacuum_work_mem`)가 부족하면, VACUUM은 힙을 다 스캔하지 못한 채 인덱스 정리로 넘어갔다가 다시 돌아옵니다. 그 횟수가 `index_vacuum_count`입니다.

```sql
SELECT pid, relid::regclass AS table,
       phase, heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes
FROM pg_stat_progress_vacuum;
```

`index_vacuum_count`가 1을 넘으면 메모리가 부족했다는 뜻이고, 그 테이블은 인덱스 수만큼 스캔을 여러 번 반복합니다. 인덱스가 다섯 개인 테이블에서 이 값이 4라면, 인덱스를 스무 번 훑은 셈입니다. PG 17에서 이 구조가 바뀐 이야기는 6절에 따로 정리했습니다.

### 1.3 HOT과 fillfactor

`UPDATE`가 인덱스에 걸린 컬럼을 건드리지 않고, 같은 페이지에 새 버전을 넣을 공간이 있으면 PostgreSQL은 **HOT(Heap-Only Tuple)** 업데이트를 합니다. 이때 일어나는 일은 두 가지입니다.

- 새 인덱스 엔트리를 만들지 않습니다. 인덱스는 원래 버전의 위치를 계속 가리키고, 그 위치가 새 버전을 가리키는 표시로 바뀝니다.
- 여러 번 갱신된 행에서 **가장 오래된 버전과 최신 버전 사이의 버전들은 `SELECT` 중에도 정리**됩니다. vacuum을 기다리지 않습니다.

그래서 HOT 비율이 높은 테이블은 bloat가 훨씬 느리게 쌓입니다. 비율은 통계 뷰에서 바로 볼 수 있습니다.

```sql
SELECT relname,
       n_tup_upd, n_tup_hot_upd, n_tup_newpage_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_all_tables
WHERE relname = 'orders';
```

`n_tup_upd`에는 HOT과 비HOT이 모두 들어 있고, `n_tup_newpage_upd`는 HOT 조건을 만족했지만 페이지에 자리가 없어 새 페이지로 간 경우입니다. 그래서 **`hot_pct`가 낮고 `n_tup_newpage_upd`가 높다**면, 인덱스가 아니라 페이지 여유 공간이 문제입니다.

대응은 `fillfactor`를 낮추는 것입니다.

```sql
ALTER TABLE orders SET (fillfactor = 85);
-- 적용하려면 한 번 다시 써야 한다
VACUUM FULL orders;   -- 또는 REPACK (PG 19+)
```

기본값 100은 "페이지를 꽉 채운다"는 뜻이고, 그 상태에서는 갱신될 때마다 새 페이지로 갈 수밖에 없습니다. 85~90으로 낮추면 페이지마다 10~15%의 여유가 생겨 HOT이 성립할 확률이 올라갑니다. 대신 같은 행 수에 페이지가 더 필요하므로 테이블은 조금 커집니다. **갱신이 잦고 조회가 많은 테이블**에서 값을 치를 만한 거래입니다.

`fillfactor`는 새 페이지에만 적용되고, 이미 있는 페이지는 다시 쓰기 전까지 그대로입니다. 그래서 값을 바꾼 뒤 한 번 리라이트해야 효과가 나타납니다.

## 2. Autovacuum 트리거 — 공식과 대형 테이블 함정

### 2.1 공식

autovacuum은 세 가지 조건 중 하나로 테이블을 집어 갑니다.

- **갱신·삭제 트리거**: `dead tuple 수 ≥ autovacuum_vacuum_threshold + autovacuum_vacuum_scale_factor × reltuples`
- **삽입 트리거**: `삽입 수 ≥ autovacuum_vacuum_insert_threshold + autovacuum_vacuum_insert_scale_factor × reltuples × (미동결 비율)`
- **freeze 트리거**: `age(relfrozenxid) ≥ autovacuum_freeze_max_age`

PG 18부터 첫 번째 식에 상한이 붙었습니다.

```
vacuum threshold = Minimum(autovacuum_vacuum_max_threshold,
                           autovacuum_vacuum_threshold
                         + autovacuum_vacuum_scale_factor × reltuples)
```

기본값은 이렇습니다.

| 파라미터 | 기본값 | 의미 |
|---|---|---|
| `autovacuum_vacuum_threshold` | `50` | 고정 하한 |
| `autovacuum_vacuum_scale_factor` | `0.2` | 테이블 크기의 20% |
| `autovacuum_vacuum_max_threshold` | `100,000,000` (PG 18~) | 상한. `-1`이면 상한 없음 |
| `autovacuum_vacuum_insert_threshold` | `1000` | 삽입 트리거 하한. `-1`이면 삽입으로는 트리거하지 않음 |
| `autovacuum_vacuum_insert_scale_factor` | `0.2` | 미동결 페이지의 20% |
| `autovacuum_analyze_threshold` / `_scale_factor` | `50` / `0.1` | ANALYZE 쪽 |

여기서 자주 놓치는 것이 `reltuples`의 성격입니다. 이 값은 마지막 `VACUUM`·`ANALYZE`가 남긴 **추정치**입니다. 통계가 오래됐다면 트리거도 엉뚱한 값을 기준으로 계산됩니다. 통계 갱신이 밀린 테이블은 autovacuum의 판단 근거도 같이 밀려 있습니다.

### 2.2 20%는 큰 테이블에서 너무 크다

`0.2`가 무엇을 뜻하는지 표로 보면 감이 옵니다.

| 행 수 | 트리거 임계값(dead tuple) | 행당 100바이트일 때 회수 대상 용량 |
|---|---|---|
| 100만 | 20만 | 약 20 MB |
| 1,000만 | 200만 | 약 200 MB |
| 1억 | 2,000만 | 약 2 GB |
| 3억 | 6,000만 | 약 6 GB |
| 5억 이상 | 1억 (PG 18 상한) | 약 10 GB |

즉 1억 행 테이블에서는 dead tuple이 2,000만 건이 될 때까지 autovacuum이 **시작조차 하지 않습니다**. 그동안 테이블은 20%까지 부풀고, 조회는 그 부푼 만큼의 페이지를 더 읽습니다.

여기서 PG 18의 `autovacuum_vacuum_max_threshold`를 오해하기 쉽습니다. 이 상한은 `0.2 × reltuples`가 1억을 넘는, 즉 **행 수가 5억을 넘는 테이블에서만** 걸립니다. 3억 행 테이블의 임계값은 여전히 6,000만입니다. 상한은 "무한정 미루지 않는다"는 안전장치이고, 큰 테이블의 20% 문제를 고치는 값이 아닙니다.

### 2.3 테이블별로 직접 정한다

큰 테이블은 전역 설정을 기다리지 말고 테이블 단위로 정합니다.

```sql
-- 1억 행 테이블: 1% 또는 10만 건 중 큰 쪽에서 시작
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 100000
);

-- 비율을 완전히 끄고 고정값으로만 운영하는 쪽이 예측하기 쉽다
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 200000
);
```

`scale_factor`를 0으로 두면 트리거가 테이블 크기와 무관해집니다. 행 수가 계속 늘어나는 테이블에서는 이쪽이 훨씬 예측 가능합니다. "dead tuple 20만 건마다 한 번"이라는 규칙이 생기기 때문입니다.

주의할 점이 세 가지 있습니다.

- **테이블별 `autovacuum_vacuum_cost_delay`·`autovacuum_vacuum_cost_limit`을 설정하면 비용 분배 계산에서 빠집니다.** 공식 문서가 명시한 동작으로, 그 워커는 다른 워커의 예산을 나눠 쓰지 않고 자기 값을 그대로 씁니다. 비용 파라미터를 테이블에 박을 때는 전체 예산을 직접 계산해야 합니다.
- **파티션 부모 테이블은 autovacuum이 처리하지 않습니다.** 파티션 각각은 처리되지만, 부모의 통계는 자동으로 갱신되지 않습니다. 부모를 참조하는 쿼리의 계획이 나빠지면 부모에 `ANALYZE`를 직접 돌려야 합니다.
- **임시 테이블도 대상이 아닙니다.** 세션에서 직접 `VACUUM`해야 합니다.

## 3. 비용 기반 지연과 워커 예산

VACUUM은 I/O를 독점하지 않도록 자기 속도를 스스로 제한합니다. 페이지를 읽고 더럽힐 때마다 비용을 매기고, 누적 비용이 한도에 닿으면 잠깐 쉽니다.

| 항목 | 기본값 |
|---|---|
| `vacuum_cost_page_hit` | `1` (shared buffer에 있는 페이지) |
| `vacuum_cost_page_miss` | `2` (디스크에서 읽어야 하는 페이지) |
| `vacuum_cost_page_dirty` | `20` (VACUUM이 더럽힌 페이지) |
| `autovacuum_vacuum_cost_delay` | `2ms` |
| `autovacuum_vacuum_cost_limit` | `-1` → `vacuum_cost_limit`(`200`) 사용 |

`autovacuum_vacuum_cost_limit`이 `-1`이라는 것은 "autovacuum 전용 한도가 없다"는 뜻이 아니라, **일반 `vacuum_cost_limit` 값 200을 쓴다**는 뜻입니다. 그리고 이 200은 **실행 중인 워커들이 나눠 갖습니다**.

```mermaid
flowchart TB
  T1["dead tuple ≥ 50 + 0.2 × reltuples"] --> L["autovacuum launcher<br/>naptime 1분"]
  T2["insert ≥ 1000 + 0.2 × 미동결 비율"] --> L
  T3["age(relfrozenxid) ≥ 2억"] --> L
  L --> W["worker<br/>max_workers 3 · worker_slots 16"]
  W --> K["cost 누적<br/>hit 1 · miss 2 · dirty 20"]
  K --> P["cost_limit 200 ÷ 실행 중 워커 수<br/>소진하면 cost_delay 2ms 대기"]
  P --> R["힙 페이지 회수"]
  X["xmin horizon 고정<br/>장기 트랜잭션 · 슬롯 · 2PC · feedback"] -.->|"회수 차단"| R
```

### 3.1 처리량 상한을 계산해 본다

비용 200을 다 쓰고 2ms를 쉰다면, 초당 비용 예산은 대략 `200 / 0.002 = 100,000`입니다. 여기에 페이지 단가를 나누면 상한이 나옵니다.

- 페이지 hit: 100,000 cost/s ÷ 1 = **10만 페이지/s** (8KB 기준 약 780MB/s)
- 페이지 miss: ÷ 2 = **5만 페이지/s**
- 페이지 dirty: ÷ 20 = **5,000 페이지/s** (약 40MB/s)

즉 VACUUM이 더럽히는 페이지가 많을수록 속도는 dirty 단가에 묶입니다. 실제로는 읽기 자체에 걸리는 시간이 더 크므로 이 값에 도달하지 않는 경우가 대부분이지만, **"왜 이렇게 느린가"를 따질 때 계산해 볼 기준**이 됩니다.

### 3.2 워커를 늘리면 느려지는 함정

여기가 이 글에서 가장 자주 인용하고 싶은 부분입니다.

`autovacuum_max_workers`를 3에서 6으로 늘렸다고 합시다. 비용 한도는 그대로 200입니다. 그러면 워커당 예산은 200/6 ≈ 33이 됩니다. 각 워커는 예전(200/3 ≈ 67)보다 **두 배 자주 잠듭니다.** 전체 처리량은 그대로인데, 테이블 하나를 처리하는 속도는 절반이 됩니다. 큰 테이블을 오래 붙잡고 있는 워커가 늘어나 대기하는 테이블이 생기고, "워커를 늘렸는데 bloat가 더 심해졌다"는 결과가 나옵니다.

워커를 늘릴 때는 한도를 같이 올립니다.

```sql
-- 워커 6개, 워커당 100 정도를 주려면
ALTER SYSTEM SET autovacuum_max_workers = 6;
ALTER SYSTEM SET autovacuum_vacuum_cost_limit = 600;
SELECT pg_reload_conf();
```

PG 18부터는 `autovacuum_worker_slots`(기본 16)가 백엔드 슬롯을 미리 예약해 두고, `autovacuum_max_workers`를 그 상한까지 **재시작 없이** 조정할 수 있습니다. 반대로 말하면 `worker_slots`를 넘는 `max_workers` 설정은 아무 효과가 없습니다. 이 값은 서버 시작 시에만 바뀝니다.

### 3.3 남의 락에 막히는 것도 있다

autovacuum은 `SHARE UPDATE EXCLUSIVE` 락을 잡습니다. 이 락과 충돌하는 작업이 계속 들어오면 autovacuum은 밀려납니다.

- `ANALYZE`를 짧은 주기로 계속 돌리는 스크립트
- `CREATE INDEX CONCURRENTLY`의 일부 단계
- `ALTER TABLE` 계열

공식 문서는 "`SHARE UPDATE EXCLUSIVE`와 충돌하는 명령을 규칙적으로 돌리면 autovacuum이 영원히 끝나지 않을 수 있다"고 경고합니다. 다만 **wraparound 방지 목적의 autovacuum(`pg_stat_activity`의 query가 `(to prevent wraparound)`로 끝나는 것)은 이때 자동으로 중단되지 않습니다.** 위험한 쪽이라 일부러 그렇게 동작합니다.

## 4. dead tuple이 회수되지 않는 네 가지 이유

VACUUM이 열심히 돌아도 페이지가 회수되지 않는 경우가 있습니다. 원인은 거의 항상 **xmin horizon**입니다. VACUUM은 "어떤 트랜잭션이 볼 수 있을지도 모르는 버전"은 지울 수 없으므로, 가장 오래된 스냅샷이 전진하지 않으면 회수도 멈춥니다.

### 4.1 장기 실행 트랜잭션과 idle in transaction

```sql
SELECT pid, state, xact_start,
       now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age,
       left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 10;
```

`state = 'idle in transaction'`이면서 `xact_start`가 몇 시간 전인 행이 있으면 그 세션이 horizon입니다. 커넥션 풀이 `BEGIN`만 하고 놀고 있는 경우, ORM이 트랜잭션을 열어 둔 채 외부 API를 호출하는 경우가 전형입니다.

대응은 두 가지입니다. 코드에서 트랜잭션 경계를 좁히고, 안전장치로 서버 타임아웃을 겁니다.

```sql
-- 5분 넘게 열려 있는 유휴 트랜잭션은 종료
ALTER SYSTEM SET idle_in_transaction_session_timeout = '5min';
```

`statement_timeout`·`lock_timeout`과 함께 계층으로 거는 방법은 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에 정리했습니다.

### 4.2 비활성 복제 슬롯

논리 복제 슬롯은 소비자가 어디까지 읽었는지를 기억합니다. 소비자가 사라졌는데 슬롯이 남아 있으면, 그 슬롯의 `xmin`이 horizon이 되어 **그 뒤의 모든 dead tuple이 회수되지 않습니다.**

```sql
SELECT slot_name, slot_type, active,
       age(xmin) AS xmin_age,
       age(catalog_xmin) AS catalog_age,
       wal_status
FROM pg_replication_slots
ORDER BY age(xmin) DESC NULLS LAST;
```

`active = false`이고 `xmin_age`가 큰 슬롯은 지워야 합니다. 지우면 그 복제본은 재구축이 필요할 수 있으니, 살아 있는 소비자인지 먼저 확인합니다.

### 4.3 커밋되지 않은 2PC

`PREPARE TRANSACTION`으로 남은 트랜잭션은 커밋도 롤백도 되지 않은 상태로 스냅샷을 붙잡습니다.

```sql
SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

분산 트랜잭션 조정자가 사라지면서 남는 경우가 많습니다. 남아 있는 `gid`는 조정자 쪽 기록을 확인해 `COMMIT PREPARED` 또는 `ROLLBACK PREPARED`로 정리합니다.

### 4.4 hot_standby_feedback과 스탠바이의 긴 쿼리

`hot_standby_feedback = on`이면 스탠바이가 자기 쿼리에 필요한 horizon을 프라이머리에 계속 알려 줍니다. 복제 지연 중 쿼리 취소를 막아 주는 대신, **프라이머리의 vacuum이 그만큼 늦춰집니다.** 공식 문서도 "프라이머리에 bloat를 만들 수 있다"고 적고 있습니다.

프라이머리에서 바로 확인할 수 있습니다.

```sql
SELECT pid, application_name, state,
       age(backend_xmin) AS standby_xmin_age, backend_xmin
FROM pg_stat_replication
ORDER BY age(backend_xmin) DESC;
```

`backend_xmin`은 "이 스탠바이가 보고한 horizon"입니다. 값이 크면 스탠바이에서 오래 도는 쿼리를 찾아 정리하거나, 그 쿼리를 복제 지연을 감수하는 별도 경로로 옮깁니다.

네 가지를 한 줄로 정리하면 이렇습니다. **회수되지 않는 dead tuple을 만나면 `pg_stat_activity`·`pg_replication_slots`·`pg_prepared_xacts`·`pg_stat_replication` 네 곳에서 가장 오래된 horizon을 찾는다.** 그 네 곳이 전부입니다.

## 5. Transaction ID wraparound와 freezing

### 5.1 42억과 21억

트랜잭션 ID는 32비트입니다. 약 42억 개를 쓰면 0으로 돌아갑니다(wraparound). 비교는 모듈로 2³²로 하므로, 어떤 XID든 "과거"로 보이는 범위는 **약 21억 건**입니다. 그보다 오래된 행은 갑자기 미래에 있는 것처럼 보이고, 그 순간 데이터는 보이지 않게 됩니다.

그래서 PostgreSQL은 오래된 행에 **frozen** 표시를 합니다. 9.4 이후로는 `xmin` 값을 실제로 바꾸지 않고 플래그 비트만 세웁니다. frozen 행은 어떤 트랜잭션에도 항상 과거로 보이므로, XID 공간이 돌아도 안전합니다.

결론은 하나입니다. **모든 데이터베이스의 모든 테이블이 20억 트랜잭션마다 최소 한 번 vacuum되어야 합니다.**

### 5.2 네 개의 문턱값

```mermaid
flowchart TB
  A["age(relfrozenxid) 증가"] --> B["일반 VACUUM<br/>all-frozen 페이지만 건너뛴다"]
  B --> C["Eager Freeze (PG 18)<br/>실패율 3%까지 미리 동결"]
  C --> D["Aggressive 스캔<br/>vacuum_freeze_table_age 1.5억"]
  D --> E["Anti-Wraparound<br/>autovacuum_freeze_max_age 2억"]
  E --> F["Failsafe<br/>vacuum_failsafe_age 16억"]
  F --> G["잔여 3백만 → 쓰기 거부"]
```

| 파라미터 | 기본값 | 언제 무엇이 일어나나 |
|---|---|---|
| `vacuum_freeze_min_age` | 5,000만 | 이보다 오래된 XID를 가진 행을 freeze 후보로 삼는다 |
| `vacuum_freeze_table_age` | 1억 5,000만 | 넘으면 aggressive 스캔. 미동결 페이지까지 전부 훑는다 |
| `autovacuum_freeze_max_age` | 2억 | 넘으면 **`autovacuum = off`여도** 강제 autovacuum이 뜬다 |
| `vacuum_failsafe_age` | 16억 | 넘으면 최후 수단. 아래 설명 |

`vacuum_freeze_table_age`는 `autovacuum_freeze_max_age`의 95%로 조용히 제한됩니다. 강제 autovacuum이 뜨기 전에 일반 VACUUM이 먼저 손을 쓸 수 있도록 남겨 둔 여유입니다.

**failsafe**는 마지막 안전장치입니다. 16억을 넘으면 VACUUM은 세 가지를 합니다.

- 비용 기반 지연을 끕니다. I/O를 아끼지 않습니다.
- 인덱스 vacuum을 건너뜁니다. 힙 회수보다 freeze가 급하기 때문입니다.
- Buffer Access Strategy를 해제해 shared buffers 전체를 씁니다.

이 상태가 되면 시스템은 이미 위험 구역에 있습니다. 로그에 남는 경고가 신호입니다. PG 18까지는 wraparound까지 4,000만 건 남았을 때, PG 19부터는 **1억 건 남았을 때** 경고를 냅니다. 그 경고를 무시하고 300만 건까지 가면 새 XID를 할당하지 않고 쓰기를 거부합니다.

```sql
-- 데이터베이스 단위로 가장 위험한 곳을 본다
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0 * age(datfrozenxid) / 2000000000, 2) AS pct_to_wraparound
FROM pg_database
ORDER BY age(datfrozenxid) DESC;
```

한 가지 더 있습니다. `autovacuum_freeze_max_age`를 올리면 강제 vacuum 주기가 느려지지만 공짜가 아닙니다. `pg_xact`와 `pg_commit_ts`가 그만큼 커집니다. 문서 기준으로 기본값 2억이면 `pg_xact` 약 50MB·`pg_commit_ts` 약 2GB이고, 최대 20억이면 각각 약 0.5GB·20GB입니다.

### 5.3 PG 18 eager freezing

PG 18 이전의 vacuum은 all-visible 페이지를 건드리지 않았습니다. 그래서 "all-visible이지만 all-frozen은 아닌" 페이지가 계속 쌓이고, aggressive vacuum이 될 때 한 번에 전부 훑어야 했습니다. 큰 테이블에서는 그 한 번이 몇 시간이 됩니다.

PG 18은 일반 vacuum도 이 페이지들을 **조금씩 미리 freeze**합니다. 조절 값은 `vacuum_max_eager_freeze_failure_rate`(기본 `0.03`)입니다.

- 전체 페이지의 3%까지는 "스캔했지만 freeze하지 못한 페이지"를 허용합니다. 그 비율을 넘으면 eager 스캔을 끕니다.
- 성공한 freeze는 별도 상한이 있습니다. **all-visible이지만 all-frozen이 아닌 페이지의 20%** 를 넘지 않습니다.

이 상한이 중요한 이유는 낭비를 막기 위해서입니다. 곧 다시 수정될 페이지를 미리 freeze하면 일한 시간이 그대로 버려집니다. 20% 상한은 그 낭비를 감당 가능한 수준으로 묶으면서, aggressive vacuum이 훑어야 할 페이지를 꾸준히 줄입니다.

`0`으로 두면 eager 스캔을 끕니다. 스토리지 파라미터로 테이블별 조정도 됩니다.

### 5.4 MultiXact은 따로 센다

행 락이 여러 트랜잭션에 걸리면 multixact ID가 생깁니다. 이것도 32비트이고 별도로 관리됩니다. 기본값은 `autovacuum_multixact_freeze_max_age` 4억, `vacuum_multixact_freeze_table_age` 1억 5,000만입니다. multixact 저장 영역이 약 10GB를 넘으면 모든 테이블에 aggressive 스캔이 더 자주 돕니다. `SELECT FOR UPDATE`를 많이 쓰는 워크로드라면 이쪽도 같이 봐야 합니다.

## 6. PG 17 ~ 19에서 달라진 것

### 6.1 PG 17 — TidStore

PG 16까지 vacuum은 dead tuple 위치를 **하나의 배열**에 담았습니다. 이 구조에는 세 가지 문제가 있었습니다.

- 단일 할당이라 1GB로 제한됐습니다.
- 테이블 크기에 맞춰 미리 크게 잡았습니다.
- 이진 탐색이라 CPU 캐시에 불리했습니다.

PG 17은 이 배열을 TidStore로 바꿨습니다. **radix tree(ART)** 기반이고, 블록 번호가 키·오프셋 비트맵이 값입니다. 커밋 메시지가 정리한 효과는 이렇습니다.

- 1GB 상한이 사라졌습니다.
- 사용 메모리가 흔히 **한 자릿수 배수(order of magnitude) 이상** 작아집니다. 블록과 오프셋 분포에 따라 달라지며, 벤치마크에 따라 최대 20배까지 보고됩니다.
- 인덱스 정리 중 TID 조회가 몇 배 빨라집니다.

실무에서 체감하는 변화는 `index_vacuum_count`입니다. `maintenance_work_mem`이 부족해 힙을 여러 번 스캔하던 일이 크게 줄었습니다. 진행 정보도 바뀌었습니다.

- `max_dead_tuples` → `max_dead_tuple_bytes`
- `num_dead_tuples` → `num_dead_item_ids`
- `dead_tuple_bytes` 추가

이제 진행 상황이 "몇 건"이 아니라 "몇 바이트"로 표시됩니다. TidStore는 건수와 메모리 사용량의 관계가 예측 가능하지 않기 때문입니다.

### 6.2 PG 18 — 안전장치와 관측

| 변화 | 내용 |
|---|---|
| `autovacuum_vacuum_max_threshold` | 트리거 임계값 상한(기본 1억, `-1`로 해제) |
| `autovacuum_worker_slots` | 워커 슬롯 예약(기본 16). `max_workers`를 재시작 없이 조정 |
| `vacuum_max_eager_freeze_failure_rate` | eager freezing 비율(기본 0.03) |
| `vacuum_truncate` | 서버 변수로 승격(기본 `true`) |
| `io_method` · `pg_aios` | 비동기 I/O. vacuum의 순차 읽기도 대상 |
| `pg_stat_all_tables` 시간 컬럼 | `total_vacuum_time`·`total_autovacuum_time`·`total_analyze_time`·`total_autoanalyze_time` |
| `track_cost_delay_timing` | 켜면 `pg_stat_progress_vacuum.delay_time`에 대기 시간이 채워짐 |

`vacuum_truncate`는 스토리지 파라미터로 이미 있던 것을 서버 변수로 올린 것입니다. 기본값이 `true`라서, 꼬리 페이지를 자르려고 `ACCESS EXCLUSIVE` 락을 **기다리는** 일이 생깁니다. 락 대기가 곤란한 대형 테이블에서는 테이블 단위로 끕니다.

```sql
ALTER TABLE orders SET (vacuum_truncate = false);
```

비동기 I/O는 vacuum에도 적용됩니다. `io_method`의 기본은 `worker`이고, `io_uring`을 쓰려면 빌드에 liburing이 필요합니다. `pg_aios` 뷰에서 지금 어떤 파일 핸들이 비동기 큐에 있는지 볼 수 있습니다.

### 6.3 PG 19 — REPACK과 병렬·우선순위

PG 19(2026-11-19)의 가장 큰 변화는 **`REPACK`** 입니다. `VACUUM FULL`과 `CLUSTER`를 대체하는 명령으로, 테이블을 새 파일로 다시 씁니다.

```sql
-- 읽기·쓰기를 막지 않고 bloat를 물리적으로 제거
REPACK (CONCURRENTLY) orders;

-- 인덱스 순서대로 재배치 + 통계까지
REPACK (CONCURRENTLY, ANALYZE) orders USING INDEX orders_created_idx;
```

`CONCURRENTLY`의 동작은 이렇습니다.

- 본 작업은 `SHARE UPDATE EXCLUSIVE` 락으로 돌고, **마지막 파일 교체 순간에만** `ACCESS EXCLUSIVE`를 잡습니다.
- 교체 중에 들어온 변경은 **논리 디코딩**으로 캡처해 두었다가 교체 직전에 반영합니다.
- `REPACK (CONCURRENTLY)`는 MVCC 안전하지 않습니다. 커밋 직후, 작업 전에 시작된 스냅샷을 가진 트랜잭션에는 테이블이 빈 것처럼 보입니다.

제약도 분명합니다.

- 테이블과 인덱스 합계만큼의 여유 공간이 필요합니다.
- `PRIMARY KEY`와 인덱스 기반 replica identity가 없으면 `CONCURRENTLY`를 쓸 수 없습니다.
- `UNLOGGED`·파티션 테이블·materialized view·시스템 카탈로그에는 쓸 수 없습니다.
- 실행 중 동시에 갱신·삭제된 행이 약 1억 400만 건을 넘으면 실패합니다.
- 논리 디코딩용 복제 슬롯이 필요하므로 `max_repack_replication_slots`가 허용해야 합니다.
- 잘못된(INVALID) 인덱스가 있으면 거부합니다. 먼저 지우거나 `REINDEX`해야 합니다.

진행 상황은 `pg_stat_progress_repack`에서 봅니다. `CLUSTER`·`VACUUM FULL`도 같은 뷰를 씁니다.

Bloat를 회수하는 수단을 정리하면 이렇습니다.

| 수단 | 락 | 공간 반환 | 비고 |
|---|---|---|---|
| `VACUUM` | `SHARE UPDATE EXCLUSIVE` | 꼬리 페이지만 | 재사용은 되지만 파일은 안 줄어듦 |
| `VACUUM FULL` | `ACCESS EXCLUSIVE` | 전체 | rewrite. 서비스 중단 |
| `CLUSTER` | `ACCESS EXCLUSIVE` | 전체 | 정렬까지. 서비스 중단 |
| `REPACK` (PG 19) | `ACCESS EXCLUSIVE` | 전체 | rewrite + 선택적 정렬 |
| `REPACK (CONCURRENTLY)` (PG 19) | 짧은 `ACCESS EXCLUSIVE` | 전체 | 읽기·쓰기 거의 무중단 |

PG 19에는 vacuum 자체의 변화도 있습니다.

- **병렬 autovacuum**: `autovacuum_max_parallel_workers`와 테이블별 `autovacuum_parallel_workers`로 인덱스 처리를 병렬화합니다.
- **우선순위 점수**: `autovacuum_*_score_weight`로 어떤 테이블을 먼저 처리할지 정합니다. 결과는 `pg_stat_autovacuum_scores`에서 봅니다.
- **비용 한도 공유**: 병렬 vacuum의 리더와 워커가 비용 한도를 나눠 씁니다. 이전에는 워커마다 자기 비용만 세서 예산의 몇 배를 쓸 수 있었습니다.
- **진행 뷰 확장**: `pg_stat_progress_vacuum`에 `started_by`(누가 시작했는지)와 `mode`(aggressive 여부)가 붙었습니다.
- **조회도 all-visible을 세운다**: 순차 스캔이 all-visible 페이지를 표시할 수 있게 되어, vacuum 없이도 Index Only Scan의 `Heap Fetches`가 줄 수 있습니다.

## 7. 모니터링 쿼리 두 개

### 7.1 어떤 테이블이 문제인가

```sql
SELECT c.relname,
       pg_size_pretty(pg_table_size(c.oid))                    AS table_size,
       s.n_live_tup,
       s.n_dead_tup,
       round(100.0 * s.n_dead_tup
             / greatest(s.n_live_tup + s.n_dead_tup, 1), 1)    AS dead_pct,
       s.last_autovacuum,
       s.autovacuum_count,
       round((s.total_autovacuum_time / 1000.0)::numeric, 1)   AS autovacuum_sec,
       age(c.relfrozenxid)                                     AS xid_age
FROM pg_class c
JOIN pg_stat_all_tables s ON s.relid = c.oid
WHERE c.relkind = 'r'
  AND s.n_dead_tup > 10000
ORDER BY s.n_dead_tup DESC
LIMIT 20;
```

읽는 법은 이렇습니다.

- **`dead_pct`가 높고 `last_autovacuum`이 최근**이면, vacuum은 도는데 회수가 안 되는 것입니다. 4절의 horizon을 봅니다.
- **`last_autovacuum`이 오래됐고 `n_dead_tup`이 임계값 아래**면, 트리거가 너무 높은 것입니다. 2.3절로 내려갑니다.
- **`autovacuum_sec`가 길고 `autovacuum_count`가 잦으면** 비용 지연에 걸려 느린 것입니다. 3절을 봅니다.
- **`xid_age`가 10억을 넘으면** 그 테이블이 wraparound 위험의 중심입니다. 순서를 바꿔 먼저 처리합니다.

`n_dead_tup`은 추정치입니다. 순위를 정하는 데 쓰고 절댓값으로 믿지 않습니다.

### 7.2 지금 무엇이 막고 있는가

```sql
-- 진행 중인 vacuum
SELECT pid, relid::regclass AS table, phase,
       heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes, delay_time
FROM pg_stat_progress_vacuum
ORDER BY dead_tuple_bytes DESC;

-- 가장 오래된 스냅샷을 붙잡은 세션
SELECT pid, state, now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 5;

-- horizon을 붙잡은 슬롯과 prepared transaction
SELECT slot_name, active, age(xmin) AS xmin_age, age(catalog_xmin) AS catalog_age
FROM pg_replication_slots
WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL
ORDER BY age(xmin) DESC NULLS LAST;

SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

`delay_time`은 PG 18의 `track_cost_delay_timing`을 켰을 때만 채워집니다. 이 값이 전체 시간의 큰 비중을 차지하면, 병목이 I/O가 아니라 **비용 지연 설정**이라는 뜻입니다.

## 8. 정리 — 다섯 가지만 순서대로

1. **트리거를 테이블 크기에 맞춘다.** 기본 `20%`는 1억 행 테이블에서 2,000만 건입니다. 큰 테이블은 `scale_factor`를 0.01 이하로 내리거나 0으로 두고 고정 임계값을 씁니다. PG 18의 `max_threshold`는 5억 행 이상에서만 걸리는 상한입니다.
2. **워커를 늘리면 예산도 같이 늘린다.** `autovacuum_vacuum_cost_limit`을 올리지 않고 `max_workers`만 올리면 워커당 예산이 쪼개져 전체 속도는 그대로이고 개별 처리는 느려집니다. PG 18의 `worker_slots`가 상한입니다.
3. **회수가 안 되면 네 곳을 본다.** `pg_stat_activity`(장기·유휴 트랜잭션), `pg_replication_slots`(비활성 슬롯), `pg_prepared_xacts`(2PC), `pg_stat_replication`(`hot_standby_feedback` horizon). 네 곳이 전부입니다.
4. **wraparound를 감시한다.** `age(relfrozenxid)`를 대시보드에 올립니다. 1.5억(aggressive), 2억(강제), 16억(failsafe)이 단계이고, PG 19는 1억 건 남았을 때 경고합니다. PG 18의 eager freezing은 aggressive vacuum의 부담을 미리 나눠 두는 장치입니다.
5. **Bloat 회수는 무중단으로 한다.** PG 19라면 `REPACK (CONCURRENTLY)`가 `VACUUM FULL`의 자리를 대신합니다. replica identity와 공간 요구량을 먼저 확인하고, `pg_stat_progress_repack`으로 지켜봅니다.

마지막으로, 이 모든 조정의 출발점은 **무엇이 회수되지 않고 있는지 아는 일**입니다. dead tuple 비율, 마지막 vacuum 시각, XID age 세 숫자를 테이블마다 볼 수 있으면, 대부분의 문제는 "autovacuum을 켜야 한다"가 아니라 "임계값이 너무 높다" 또는 "누군가 horizon을 붙잡고 있다"로 좁혀집니다. 그 두 가지를 구분하는 데 이 글의 절반이 쓰였습니다.

REPACK과 `pg_plan_advice` 같은 PG 19의 다른 변화는 [PostgreSQL 19 — REPACK부터 pg_plan_advice까지](/posts/postgresql-19/)에, HOT 판정과 Visibility Map의 세부 동작은 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)에 있습니다.
