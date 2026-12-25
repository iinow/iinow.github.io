---
layout: post
title: "pgvector 1.0과 하이브리드 검색 실무 설계 — HNSW, Iterative Scan, BM25, RRF, Spring AI까지"
summary: "pgvector 1.0의 HNSW 반복 스캔 기본값과 거리 필터 함정, BM25 확장 비교와 RRF 하이브리드 SQL, Spring AI 2.1 PgVectorStore의 실제 SQL·운영까지 정리합니다."
image: /img/og/pgvector-hybrid-search-bm25-rrf-design.png
image_alt: "pgvector 1.0과 하이브리드 검색 실무 설계 — HNSW, Iterative Scan, BM25, RRF, Spring AI까지"
category: 개발
lang: ko
ref: pgvector-hybrid-search-bm25-rrf-design
---

<dl class="facts">
  <div><dt>pgvector</dt><dd class="long">1.0.0 <small>12-08</small></dd></div>
  <div><dt>pg_textsearch</dt><dd class="long">1.7.0 <small>12-24</small></dd></div>
  <div><dt>RRF 기본 k</dt><dd>60</dd></div>
  <div><dt>Spring AI</dt><dd class="long">2.1.1 <small>12-18</small></dd></div>
</dl>

임베딩만으로 만든 검색은 뜻은 잘 찾지만 **정확한 토큰** 앞에서 약합니다. 제품 코드, 오류 코드, 유전자 이름, 사람 이름, 최근에 생긴 고유명사처럼 임베딩 모델이 거의 본 적 없는 단어는 벡터 공간에서 흐릿한 점 하나가 됩니다. 반대로 키워드 검색은 그 단어를 정확히 잡지만 말을 바꿔 쓴 질문(paraphrase)과 오타에 약합니다. 하이브리드 검색은 두 결과 목록을 각각 만들고 **점수가 아니라 순위를 합쳐** 이 둘을 같이 씁니다.

2026년 12월은 이 하이브리드 검색을 PostgreSQL 안에서 하기에 가장 좋은 시점이 됐습니다. pgvector **1.0.0**이 2026-12-08에 출시되며 HNSW 반복 인덱스 스캔을 기본으로 켰고, PostgreSQL **19**(2026-11-19)는 `EXPLAIN (ANALYZE, IO)`로 비동기 I/O를 드러내 보여 줍니다. BM25 쪽도 줄을 맞췄습니다 — ParadeDB `pg_search` 0.28.4(2026-12-23), Tiger Data `pg_textsearch` 1.7.0(2026-12-24), TensorChord `VectorChord-bm25` 1.3.0(2026-11-24). Spring AI는 **2.1.1**(2026-12-17/18, Spring Boot 4.2.1 기반)로 미리 계산한 벡터로 쓰고(`upsert`) 검색하는(`similaritySearch(float[], …)`) 길을 열었습니다.

RAG 파이프라인 전체(청킹·평가·Advisor)는 [RAG 실무 파이프라인 설계](/posts/rag-production-pipeline-design/)에서 다뤘으니, 이 글은 그중 **검색 계층만** 깊게 파고듭니다.

1. 벡터 단독의 빈틈과 PostgreSQL 안에서의 선택
2. pgvector 1.0 핵심 변화와 HNSW·IVFFlat·halfvec·이진 양자화 설계
3. Iterative Scan과 필터링 함정 — 1.0에서 먼저 점검할 쿼리
4. `ts_rank`의 한계, 2026년 BM25 확장 지도, RRF 하이브리드 SQL
5. Spring AI 2.1 `PgVectorStore` 실무 연동 — 실제 SQL·임계값·하이브리드
6. 운영·모니터링·장애 대응·체크리스트 12항목

## 1. 벡터 단독의 빈틈과 PostgreSQL 안에서의 선택

### 1.1 벡터 검색이 놓치는 것

임베딩 모델은 문장을 의미 공간의 한 점으로 압축합니다. "비밀번호 재설정 방법"과 "패스워드를 잊어버렸어요"를 가깝게 놓는 데는 뛰어나지만, 코퍼스에 한 번만 나오는 식별자는 그냥 여러 토큰 중 하나로 흐릿해집니다.

공개 벤치마크의 예가 분명합니다. BEIR SciFact의 테스트 주장 하나인 "CCL19 is absent within dLNs"에는 케모카인(chemokine) 이름 `CCL19`가 들어갑니다. `nomic-embed-text`로 임베딩해 pgvector에 가장 가까운 초록 100개를 물었을 때 정답 초록은 그 안에 없었습니다. 반면 BM25 인덱스는 `CCL19`가 희귀어라는 점(IDF)을 계산해 그 초록을 2위에 올렸습니다.

- **벡터 검색** — 의미·패러프레이즈·오타에 강하고, 희귀 식별자·정확한 숫자·고유명사에 약함
- **키워드 검색** — 정확한 토큰과 희귀어에 강하고, 말을 바꾼 질문·동의어에 약함
- **하이브리드** — 두 목록을 RRF(Reciprocal Rank Fusion)처럼 순위 기반으로 합쳐 서로의 빈칸을 메움

하지만 하이브리드가 항상 이긴다는 뜻은 아닙니다. 2026년 12월 공개된 Opsware의 BEIR 측정에서는 `all-MiniLM-L6-v2`(약한 임베딩)에서는 SciFact nDCG@10이 0.645 → 0.710(+10%), NFCorpus 0.316 → 0.352(+11%)로 올랐지만, `bge-base-en-v1.5`(강한 임베딩)의 FiQA에서는 0.399 → 0.362(−9%)로 내려갔습니다. 벡터 쪽이 훨씬 강한 데이터에서 약한 키워드 목록을 같은 가중치로 섞으면 상위 10을 오히려 망칩니다. 그래서 이 글 뒤에서 **각 절반의 품질**과 **가중치**를 먼저 보는 법을 다룹니다.

### 1.2 PostgreSQL 안에서 vs Elasticsearch vs 전용 벡터 DB

하이브리드 검색을 어디에 놓을지는 "검색이 제품의 핵심 기능인가"와 "데이터·권한·트랜잭션이 이미 어디에 있는가"로 갈립니다.

| 항목 | PostgreSQL: pgvector + BM25 확장 | Elasticsearch / OpenSearch | 전용 벡터 DB |
|---|---|---|---|
| 정합성 | 같은 DB·같은 트랜잭션·같은 백업/PITR | 원본 DB → 검색 엔진 동기화(Outbox·CDC) 필요 | 별도 복제 파이프라인 |
| 부품 수 | pgvector + BM25 확장 1개(+분석기) | 검색 클러스터 + 동기화 | 벡터 DB + 원본 DB |
| 하이브리드 품질 | BM25 + RRF + (선택) 크로스 인코더. 동의어·형태소 분석 생태계는 얇음 | 분석기·Nori·`rrf` retriever·리랭커 생태계가 가장 넓음 | ANN 성능 중심, 어휘 검색은 기능에 따라 다름 |
| 규모·운영 | 수천만 벡터까지 수직 확장, 파티션·리플리카·읽기 분산 | 대규모 분산에 강함, 운영 비용 큼 | 대규모 ANN에 강함 |
| 고르는 기준 | 권한·필터·조인이 핵심이고 데이터가 이미 Postgres에 있음 | 검색 경험이 제품의 핵심, 한국어 분석 품질이 중요 | 검색 부하를 DB와 완전히 분리해야 함 |

이미 PostgreSQL 인덱스 설계를 하고 있다면 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)의 B-Tree·부분 인덱스·GIN·`EXPLAIN (ANALYZE, BUFFERS)` 읽는 법이 그대로 검색 인덱스에 쓰입니다. Elasticsearch 쪽 Nori 분석·`rrf` retriever·무중단 reindex와 비교하려면 [Elasticsearch 실무 설계](/posts/elasticsearch-production-design/)를 같이 보면 좋습니다.

### 1.3 2026년 12월 부품 지도

이 글을 쓰는 시점(2026-12-25)의 최신 버전을 정리하면 다음과 같습니다.

| 부품 | 최신 버전 (날짜) | 라이선스 | 이 글에서 쓰는 핵심 |
|---|---|---|---|
| pgvector | `1.0.0` (2026-12-08) | PostgreSQL | HNSW 반복 스캔 기본, 인덱스 비동기 I/O, vacuum 진행률 |
| PostgreSQL | `19` (2026-11-19) | PostgreSQL | `EXPLAIN (ANALYZE, IO)`, AIO 워커 자동 스케일 |
| `pg_search` (ParadeDB) | `0.28.4` (2026-12-23) | AGPL-3.0 | `USING paradedb`(구 `bm25` 별칭), `pdb.score`, 텍스트·벡터·필터 한 인덱스 |
| `pg_textsearch` (Tiger Data) | `1.7.0` (2026-12-24) | PostgreSQL | `USING bm25`, `<@>` 음수 점수, 1.7 멀티필드·필터 푸시다운 |
| `VectorChord-bm25` (TensorChord) | `1.3.0` (2026-11-24) | AGPL-3.0 또는 ELv2 | `tsvector` + `pg_tokenizer`, `<&>` 연산자 |
| Spring AI | `2.1.1` (2026-12-17/18) | Apache-2.0 | `PgVectorStore`, `upsert`, 질의 임베딩 직접 검색 |

관리형 서비스에는 선택지가 더 있습니다. Neon은 자체 `lakebase_text`(`lakebase_bm25` 인덱스, `tsvector`와 `<@>` 유지)로 `pg_search`를 대체했고, PlanetScale Postgres는 `tin` 확장(TINQL, `==>` 연산자, `tin.score(ctid)`)을 내놓았습니다. 관리형에서는 **제공사가 미리 올려 둔 `shared_preload_libraries` 목록**이 사실상 선택을 정합니다. `pg_search`와 `pg_textsearch` 둘 다 서버 재시작이 필요한 preload 라이브러리이기 때문입니다.

### 1.4 전체 검색 흐름

```mermaid
flowchart TB
  Q["사용자 질의"] --> E["임베딩 생성: 모델 1회 호출"]
  Q --> T["BM25 질의 텍스트"]
  E --> V["벡터 가지: HNSW 상위 100"]
  T --> L["어휘 가지: BM25 상위 100<br/>(매칭 행만)"]
  V --> R["RRF 합산<br/>weight / (60 + rank)"]
  L --> R
  R --> K["상위 10개 + 같은 필터 적용"]
  K --> C["선택: 크로스 인코더 재정렬"]
```

두 가지가 핵심입니다. ① **질의 임베딩은 한 번만** 만들어 두 가지에서 같이 씁니다. ② 각 가지는 최종 반환 수(10)보다 훨씬 큰 후보(100~200)를 넘겨야 합니다. RRF는 각 가지가 돌려준 목록에 없는 행을 나중에 되살릴 수 없습니다.

## 2. pgvector 1.0 핵심 변화와 인덱스·양자화 설계

### 2.1 1.0.0이 바꾼 것

pgvector 1.0.0은 2026-12-08에 나왔고, 체인지로그와 업그레이드 노트에서 운영에 영향이 있는 항목은 다음과 같습니다.

- **HNSW 반복 인덱스 스캔 기본 활성화** — 0.8.x의 기본은 `off`였지만 1.0은 `strict_order`가 기본입니다. 필터 때문에 `LIMIT`이 안 차면 인덱스를 이어서 더 훑습니다. 거리 필터 쿼리에서 성능 회귀가 생길 수 있어 업그레이드 노트가 별도 경고를 달아 두었습니다(3절).
- **IVFFlat 기본 `probes`가 `sqrt(lists)`로 변경** — 기본값 `-1`이 "`sqrt(lists)`를 쓰라"는 뜻입니다. 예전처럼 하려면 `ALTER DATABASE dbname SET ivfflat.probes = 1;`.
- **인덱스 비동기 I/O 지원** — `effective_io_concurrency`를 하드웨어에 맞게 설정하라고 권합니다. PostgreSQL 18부터 이 값의 기본은 16(이전 1), `maintenance_io_concurrency`도 16(이전 10)입니다. `SHOW effective_io_concurrency;`로 확인합니다.
- **인덱스 vacuum 진행률** — `SET client_min_messages = DEBUG; VACUUM table_name;`으로 진행 상황이 보입니다. HNSW vacuum 메모리 사용도 줄었습니다.
- **`EXPLAIN (SETTINGS)`에 GUC 출력** — 플랜에 실제로 쓰인 `hnsw.*`·`ivfflat.*` 값을 함께 볼 수 있습니다.
- **`sparsevec`용 `vector_dims`**, `halfvec` F16C/SVE2·`bit` SVE·AVX-512F 포터블 빌드 최적화, IVFFlat 스캔 성능 향상.
- **PostgreSQL 13·14 지원 종료** — 1.0부터 PostgreSQL 15+만 지원합니다.
- 수정: `LIMIT` 없는 쿼리에 인덱스 스캔이 쓰이던 문제, NaN 거리 정렬, 병렬 빌드의 HOT 체인 처리, HNSW vacuum 중 반복 스캔 오류 등.

체인지로그의 다음 줄 `1.0.1 (unreleased)`에는 **HNSW vacuum 중 리플리카에서의 인덱스 스캔 오류**와 musl aarch64 빌드 오류 수정이 적혀 있습니다. 2026-12-25 기준 아직 릴리스 전이므로, 1.0.0을 쓰면서 리플리카·HNSW vacuum을 같이 돌린다면 패치 소식을 확인하는 것이 좋습니다.

### 2.2 HNSW vs IVFFlat vs NONE

| 항목 | `HNSW` (기본) | `IVFFlat` | `NONE` (정확 검색) |
|---|---|---|---|
| 구조 | 다층 그래프 | 벡터를 `lists`개로 군집화 | 인덱스 없음, 전체 거리 계산 |
| 빌드·메모리 | 느리고 메모리 많이 씀 | 빠르고 메모리 적음, 데이터가 있어야 학습 가능 | 없음 |
| 쿼리 성능 | 속도·재현율 균형이 가장 좋음 | HNSW보다 느리고 재현율 낮음 | 정확하지만 데이터가 크면 느림 |
| 주요 설정 | `m=16`, `ef_construction=64`, `hnsw.ef_search=40` | `lists`, `ivfflat.probes=-1`(=`sqrt(lists)`) | 없음 |
| 쓰는 경우 | 대부분의 프로덕션 | 메모리·빌드 시간이 빠듯할 때 | 수만 행 이하, 평가용 정답 비교 |

```sql
-- HNSW: 데이터가 없어도 만들 수 있다
CREATE INDEX CONCURRENTLY documents_embedding_hnsw
  ON documents USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

BEGIN;
SET LOCAL hnsw.ef_search = 100;   -- 기본 40, 높을수록 재현율↑ 속도↓
SELECT id FROM documents
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
COMMIT;
```

IVFFlat의 `lists`는 행이 100만 개 이하일 때 `rows / 1000`, 그 이상일 때 `sqrt(rows)`가 문서의 출발점입니다. 인덱스는 데이터를 넣은 뒤에 만듭니다. 어느 쪽이든 **`ORDER BY`가 거리 연산자의 오름차순 결과여야 하고 `LIMIT`이 있어야** 인덱스를 씁니다. `ORDER BY 1 - (embedding <=> $1) DESC`처럼 식을 감싸면 인덱스를 못 씁니다.

또 하나, 행이 5,000개 정도로 작으면 플래너가 전체 스캔을 고릅니다. 2026년 10월의 한 측정에서는 5,000행 테이블에서 정확 검색이 16.6 ms, HNSW 강제 스캔이 1.5 ms였습니다. **작은 테이블에서는 `EXPLAIN`으로 인덱스 사용을 먼저 확인**하고, 운영에서 강제로 바꿀 때는 `SET LOCAL enable_seqscan = off`를 측정용으로만 씁니다.

### 2.3 타입·차원·인덱스 한계

pgvector 1.0의 저장 크기와 인덱스 한계는 다음과 같습니다.

| 타입 | 저장 크기 | 인덱스 최대 | 거리 연산자 |
|---|---|---|---|
| `vector(n)` | `4n + 8` B | 2,000차원 | `<->` L2, `<#>` 음수 내적, `<=>` 코사인, `<+>` L1 |
| `halfvec(n)` | `2n + 8` B | 4,000차원 | 동일 |
| `bit(n)` | `n / 8 + 8` B | 64,000차원 | `<~>` Hamming, `<%>` Jaccard |
| `sparsevec(n)` | 비영 원소당 `8` B + 16 B | 비영 원소 1,000개 | `<->`, `<#>`, `<=>`, `<+>` |

저장 자체는 `vector`·`halfvec` 16,000차원, `sparsevec` 비영 16,000개까지 가능하지만 **인덱스**는 위 표의 한계가 있습니다. `NULL` 벡터와 코사인 거리의 영벡터는 인덱스에 들어가지 않으므로, `embedding` 컬럼은 `NOT NULL`로 두고 빈 청크는 적재 전에 거릅니다.

2,000차원을 넘는 모델(예: 3,072차원)은 `halfvec` 표현식 인덱스로 4,000차원까지 덮을 수 있습니다. 원본은 `vector`로 두고 인덱스와 쿼리만 반정밀도로 바꿉니다.

```sql
-- 1,536차원 vector를 halfvec로 표현식 인덱싱 (저장은 원본 그대로)
CREATE INDEX CONCURRENTLY documents_embedding_half
  ON documents USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);

SELECT id, content
FROM documents
ORDER BY embedding::halfvec(1536) <=> $1::halfvec(1536)
LIMIT 20;
```

### 2.4 양자화·압축 의사결정

1,536차원·100만 문서 기준으로 저장량을 계산하면 차이가 커집니다.

| 저장 형태 | 문서당 | 100만 문서 | 비고 |
|---|---|---|---|
| `vector(1536)` | 6,152 B | 약 5.7 GiB | 기본 |
| `halfvec(1536)` | 3,080 B | 약 2.9 GiB | `vector`의 절반 크기로 저장 |
| `bit(1536)` | 200 B | 약 191 MiB | 이진 양자화, 재정렬 필수 |
| `halfvec` 원본 + `bit` 인덱스 | 3,080 B + 200 B | 약 3.1 GiB | 대규모에서 인덱스가 `shared_buffers`를 넘을 때 |

```sql
-- 이진 양자화 인덱스 + 원본 벡터 재정렬: 후보 50~100개를 Hamming으로 뽑고 코사인으로 다시 줄 세운다
CREATE INDEX CONCURRENTLY documents_embedding_bq
  ON documents USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);

SELECT id, content
FROM (
  SELECT id, content
  FROM documents
  WHERE tenant_id = 42
  ORDER BY binary_quantize(embedding)::bit(1536) <~> binary_quantize($1::vector(1536))
  LIMIT 50
) candidates
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

선택 기준은 단순합니다.

- **1,536차원 이하·인덱스가 메모리에 들어간다** → `vector`(또는 `halfvec`) + HNSW. 기본값으로 시작합니다.
- **2,000차원 초과** → `halfvec` 표현식 인덱스(최대 4,000차원) 또는 subvector 인덱스.
- **수천만 벡터·인덱스가 메모리를 넘는다** → 이진 양자화 인덱스 + 원본 재정렬. 재현율을 반드시 자체 질의로 측정합니다. 재정렬 후보 수(50~100)를 늘리면 재현율이 오르고 지연이 늘어납니다.

### 2.5 인덱스 빌드·유지보수

- **`CREATE INDEX CONCURRENTLY`**로 쓰기 차단을 피합니다. HNSW 빌드는 `maintenance_work_mem`에 그래프가 들어갈 때 훨씬 빠르고, 들어가지 않으면 `NOTICE: hnsw graph no longer fits into maintenance_work_mem after N tuples`가 떨어집니다. `max_parallel_maintenance_workers`를 올려 병렬 빌드도 씁니다(문서 예시 7 + 리더).
- **진행률**은 `pg_stat_progress_create_index`에서 봅니다. HNSW는 `initializing` → `loading tuples`, IVFFlat은 `performing k-means` → `assigning tuples` → `loading tuples` 단계를 지납니다.
- **vacuum** — HNSW는 vacuum이 길어질 수 있어, 느리면 `REINDEX INDEX CONCURRENTLY index_name;` 뒤에 `VACUUM table_name;`을 하는 방법을 문서가 권합니다. 1.0부터 `SET client_min_messages = DEBUG; VACUUM table_name;`으로 진행률이 보입니다. Autovacuum 튜닝과 wraparound 징후는 [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/)에 정리해 두었습니다.
- **크기**는 `SELECT pg_size_pretty(pg_relation_size('documents_embedding_hnsw'));`로 봅니다.

## 3. Iterative Scan과 필터링 함정 — 1.0에서 먼저 점검할 쿼리

### 3.1 post-filter 문제와 반복 스캔 설정

pgvector의 HNSW 인덱스 스캔은 먼저 `hnsw.ef_search`(기본 40)만큼 후보를 모으고, 그다음에 PostgreSQL이 `WHERE`를 적용합니다. 필터 선택도가 10%라면 40개 중 평균 4개만 남습니다. 반복 인덱스 스캔(iterative index scan)은 결과가 `LIMIT`을 채울 때까지 인덱스를 더 훑는 기능으로 0.8.0에서 들어왔고, 0.8.x까지는 기본 `off`였지만 **1.0부터 HNSW 기본값이 `strict_order`** 입니다.

| 설정 | 1.0 기본값 | 설명 |
|---|---|---|
| `hnsw.iterative_scan` | `strict_order` | `off` / `relaxed_order` / `strict_order` |
| `hnsw.max_scan_tuples` | 20,000 | 반복 스캔이 방문할 최대 튜플 수(근사치, 초기 스캔에는 미적용) |
| `hnsw.scan_mem_multiplier` | 1 | 스캔 메모리 한도 = `work_mem` × 이 값 |
| `ivfflat.iterative_scan` | `off` | `relaxed_order`만 지원 |
| `ivfflat.max_probes` | 32,768 | 최대 탐색 리스트 수(`probes`보다 작으면 `probes` 사용) |

```mermaid
flowchart TB
  A["거리순 상위 10개 요청"] --> B["HNSW 초기 탐색: 후보 40개"]
  B --> C["WHERE 필터 적용"]
  C --> D{"결과가 LIMIT 이상인가?"}
  D -- "예" --> E["반환"]
  D -- "아니오" --> F{"max_scan_tuples 20,000<br/>도달?"}
  F -- "아니오" --> G["반복 스캔으로 더 탐색"]
  G --> C
  F -- "예" --> H["남은 행만 반환"]
```

### 3.2 strict_order vs relaxed_order

- **`strict_order`**(1.0 기본) — 반환 결과가 거리 순서를 정확히 지킵니다. 대신 같은 조건에서 `relaxed_order`보다 재현율이 낮을 수 있습니다.
- **`relaxed_order`** — 결과가 거리 순서에서 조금 어긋날 수 있지만 더 깊이 탐색해 재현율이 높습니다. 어긋남이 문제라면 구체화된 CTE로 다시 정렬합니다. PostgreSQL 17 이상에서는 `distance + 0`처럼 식을 한 번 더 감싸야 바깥 `ORDER BY`가 다시 계산됩니다.

```sql
SET LOCAL hnsw.iterative_scan = relaxed_order;

WITH relaxed_results AS MATERIALIZED (
  SELECT id, embedding <=> $1::vector(1536) AS distance
  FROM documents
  WHERE tenant_id = 42
  ORDER BY distance
  LIMIT 10
)
SELECT id, distance
FROM relaxed_results
ORDER BY distance + 0;   -- PostgreSQL 17+에서 필요
```

### 3.3 거리 필터 회귀 — 1.0 업그레이드에서 가장 먼저 볼 것

pgvector 1.0 업그레이드 노트는 **거리 필터를 `WHERE`에 직접 건 쿼리**를 위험하다고 못 박습니다.

```sql
-- 1.0에서 느려질 수 있는 모양
SELECT id FROM documents
WHERE embedding <=> $1::vector(1536) < 0.05
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

이유는 PostgreSQL 실행기의 현재 동작입니다. 거리 조건은 거리 순서상 앞쪽 구간에만 참인데, 실행기는 인덱스에 "여기서부터는 더 이상 통과할 수 없다"고 알려 주지 못합니다. 그래서 `LIMIT 10`이 안 차면 반복 스캔이 `hnsw.max_scan_tuples`(20,000)에 닿을 때까지 계속됩니다.

다음 측정이 크기를 보여 줍니다. 2026-12-17에 공개된 100만 Wikipedia 벡터 측정(pgvector 1.0.0, 코사인 거리 `< 0.05`, `LIMIT 10`)에서는 정답이 평균 0.06행뿐이어서 거의 매번 `LIMIT`이 차지 않았습니다.

| 버전·형태 | 평균 ms | p95 ms | 지운 행(`Rows Removed by Filter`) | 공유 버퍼 hit |
|---|---|---|---|---|
| 0.8.7 HNSW, 원래 쿼리 | 1.16 | 1.68 | 40 | 1,387 |
| 1.0.0 HNSW, 원래 쿼리 | 68.65 | 134.44 | 19,991 | 101,493 |
| 1.0.0 HNSW, MATERIALIZED CTE | 0.78 | 1.14 | — | — |

약 59배(평균) 느려진 것입니다. pgvector 1.0.0 + PostgreSQL 18.7로 임계값 안에 5행이 있고 `LIMIT 10`을 건 다른 측정에서도 중앙값이 3.0 ms(0.8.7) → 219 ms(1.0.0)로 뛰었고, CTE로 고친 형태는 2.1 ms였습니다.

```mermaid
flowchart TB
  subgraph S1["원래 쿼리: 거리 필터가 WHERE 안"]
    direction TB
    A1["HNSW 스캔 시작"] --> B1["WHERE 거리 조건 0.05 미만"]
    B1 --> C1{"LIMIT 10을 채웠나?"}
    C1 -- "아니오" --> D1["20,000개까지 반복 스캔"]
    C1 -- "예" --> E1["반환"]
  end
  subgraph S2["MATERIALIZED CTE: 거리 필터를 바깥으로"]
    direction TB
    A2["CTE: 가까운 순 10개<br/>HNSW 스캔"] --> B2["바깥에서 0.30 미만 필터"]
    B2 --> C2["최대 10개 반환 (빠름)"]
  end
```

고치는 방법은 **구체화된 CTE 안에서 가까운 k개를 뽑고, 거리 필터를 바깥에서 거는 것**입니다. 메타데이터 필터는 안쪽에 둡니다.

```sql
-- 권장 형태: 거리 필터를 CTE 바깥으로
WITH nearest_items AS MATERIALIZED (
  SELECT id, embedding <=> $1::vector(1536) AS distance
  FROM documents
  WHERE tenant_id = 42
  ORDER BY distance
  LIMIT 10
)
SELECT id, distance
FROM nearest_items
WHERE distance < 0.30
ORDER BY distance;
```

여기서 의미가 하나 바뀌는 점을 기억해야 합니다. CTE 안의 `LIMIT 10`이 필터보다 먼저 걸리므로, 10개 중 7개만 임계값을 통과하면 **7개만 반환**됩니다. "임계값 안에서 10개를 보장"하려면 CTE의 `LIMIT`을 50~100처럼 크게 잡고 바깥에서 `LIMIT 10`을 겁니다. 정확 검색이면 이 형태가 원래 쿼리와 같은 집합을 주지만, HNSW 근사 검색이면 스캔 후보가 달라져 결과가 조금 달라질 수 있으니 자체 데이터로 재현율을 확인합니다.

쿼리를 바로 고칠 수 없으면 데이터베이스 기본값을 되돌립니다.

```sql
-- 새 세션부터 적용된다. 커넥션 풀은 재순환해야 반영된다
ALTER DATABASE appdb SET hnsw.iterative_scan = off;

-- 세션·트랜잭션 단위로 끄기
SET hnsw.iterative_scan = off;
BEGIN;
SET LOCAL hnsw.iterative_scan = off;
SELECT ...;
COMMIT;
```

`off`로 되돌리면 1.0 이전처럼 필터가 강한 일반 쿼리에서 결과가 `LIMIT`보다 적게 나오는 문제가 돌아옵니다. 그래서 권장 순서는 ① 거리 필터 쿼리를 CTE로 고친다 → ② 고치기 전 임시 조치로만 `off` → ③ 메타데이터 필터 쿼리는 반복 스캔을 켠 채로 둔다, 입니다.

### 3.4 필터 종류별 설계

| 필터 | 권장 인덱스·전략 | 예 |
|---|---|---|
| 등치·범위(테넌트, 카테고리, 날짜) | B-Tree 또는 복합 B-Tree | `CREATE INDEX ON documents (tenant_id, created_at);` |
| 선택도 높은 소수 값 | 부분 HNSW 인덱스 | `USING hnsw (embedding vector_cosine_ops) WHERE (tenant_id = 42)` |
| 테넌트 격리 | `PARTITION BY LIST (tenant_id)` 또는 테이블 분리 | 테넌트마다 HNSW 그래프를 따로 |
| JSONB 메타데이터(Spring AI 기본 테이블) | GIN `jsonb_path_ops` 표현식 인덱스 | 아래 |
| 거리 임계값 | MATERIALIZED CTE 바깥 필터 | 3.3 |
| 벡터 + 메타데이터 + 임계값 | CTE 안에 메타데이터 필터, 바깥에 거리 필터 | 3.3 |

여러 테넌트가 HNSW 인덱스 하나를 공유하면 한 테넌트의 벡터가 다른 테넌트의 재현율과 속도에 영향을 줍니다. pgvector 문서는 멀티테넌시에 리스트 파티셔닝이나 테이블 분리를 권합니다.

Spring AI가 만드는 `vector_store` 테이블처럼 `metadata`가 `json` 타입이면, 필터 술어 `metadata::jsonb @@ '…'::jsonpath`에 맞춰 **표현식 GIN 인덱스**를 만듭니다.

```sql
CREATE INDEX CONCURRENTLY vector_store_metadata_gin
  ON vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 3.5 EXPLAIN으로 확인할 것

```sql
SET hnsw.ef_search = 100;

EXPLAIN (ANALYZE, BUFFERS, SETTINGS)
SELECT id
FROM documents
WHERE tenant_id = 42
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

- **`Settings:` 줄** — 1.0에서 추가된 `EXPLAIN (SETTINGS)` 출력에서 `hnsw.iterative_scan`·`hnsw.ef_search` 등 실제 적용 값을 확인합니다.
- **`Rows Removed by Filter`** — 이 값이 수만에 가까우면 3.3의 거리 필터 회귀나 필터 인덱스 부재를 의심합니다.
- **`Buffers: shared hit/read`** — 반복 스캔이 버퍼를 얼마나 읽었는지 봅니다. 측정에서는 hit가 1,387 → 101,493으로 늘었습니다.
- **PostgreSQL 19**라면 `EXPLAIN (ANALYZE, BUFFERS, IO)`로 AIO 프리페치(`Prefetch`·`I/O` 줄)까지 볼 수 있고, `auto_explain.log_io`로 로그에도 남길 수 있습니다. pgvector 인덱스 페이지 읽기는 아직 이 줄에 안 잡히는 경우가 있으니 표 읽기·bitmap 스캔 쪽에 씁니다. PostgreSQL 19의 다른 변화는 [PostgreSQL 19 — REPACK 부터 pg_plan_advice 까지](/posts/postgresql-19/)에 정리해 두었습니다.
- **정확 검색과 비교** — `BEGIN; SET LOCAL enable_indexscan = off; SELECT …; COMMIT;`로 같은 질의를 실행해 상위 10개의 겹침(recall@10)을 표본 질의로 재 봅니다.

## 4. ts_rank의 한계, 2026년 BM25 확장 지도, RRF 하이브리드 SQL

### 4.1 ts_rank·ts_rank_cd는 매칭엔 좋고 랭킹엔 약하다

PostgreSQL 내장 전문 검색은 `tsvector`와 `tsquery`로 **매칭**을 잘합니다. 하지만 `ts_rank`는 한 문서 안의 용어 빈도만 보고, `ts_rank_cd`는 커버 밀도(용어들이 얼마나 가까이 있는지)까지 봅니다. **코퍼스 전체의 희소성(IDF)은 둘 다 보지 않습니다.** 불용어를 뺀 뒤라면 `"the"`와 `"CCL19"`의 가중치가 같고, 문서 길이 정규화도 선택 플래그(1, 2, 4, 8, 16, 32)를 줘야만 들어갑니다.

질의 파싱도 함정입니다. `plainto_tsquery`와 `websearch_to_tsquery`는 남은 단어 사이에 **AND(`&`)를 넣습니다**. 평균 12.5단어짜리 자연어 질문이면 문서가 모든 단어를 포함해야 매칭됩니다. SciFact의 300개 테스트 주장 중 **274개**에서 키워드 쪽이 빈 결과를 돌려줬고, OR로 바꿔도 `ts_rank_cd`의 nDCG@10은 0.330에 머물렀습니다.

| 항목 | `ts_rank` | `ts_rank_cd` | BM25 |
|---|---|---|---|
| 점수 재료 | 문서 내 용어 빈도 | 빈도 + 근접도(커버 밀도) | 빈도 포화(`k1`) + 문서 길이(`b`) + 코퍼스 IDF |
| 희귀어 가중(IDF) | 없음 | 없음 | 있음 |
| 문서 길이 정규화 | 플래그로만 | 플래그로만 | 기본 내장(`b=0.75`) |
| 상위 k 푸시다운 | 불가(GIN은 매칭만, 모든 매칭 행을 점수 매겨 정렬) | 불가 | 가능(인덱스가 top-k 반환) |
| 실측 nDCG@10 (SciFact) | — | 0.330(OR) | 0.688(`pg_textsearch`) |

AND 대신 OR로 바꾸려면 `plainto_tsquery`의 `&`를 `|`로 치환합니다. 다만 OR로 바꿔도 `ts_rank_cd`는 매칭 행 전부를 점수 매겨야 합니다. SciFact에서 RRF에 `ts_rank_cd`(OR)를 쓴 질의의 p50이 19.88 ms(p95 57.29 ms), `pg_textsearch` BM25 단독이 0.21 ms, `pg_textsearch` RRF가 1.63 ms였다는 측정이 있습니다.

```sql
-- plainto_tsquery의 AND를 OR로 바꿔 "아무 단어나 포함" 매칭으로
SELECT replace(plainto_tsquery('english', $1)::text, ' & ', ' | ')::tsquery;
```

### 4.2 2026년 12월 BM25 확장 비교

| 확장 | 배포·라이선스 | 인덱스·연산자 | 특징·제약 |
|---|---|---|---|
| `pg_search` (ParadeDB) 0.28.4 | AGPL-3.0, `shared_preload_libraries='pg_search'` | `USING paradedb (…)` (0.25+), `USING bm25` 호환 별칭, `pdb.score(id)`, `\|\|\|` OR·`&&&` AND | 텍스트·벡터·필터를 한 인덱스로. 0.28부터 pgvector 선택. 벡터 인덱스는 정적 데이터 위주 |
| `pg_textsearch` (Tiger Data) 1.7.0 | PostgreSQL 라이선스, `shared_preload_libraries='pg_textsearch'` | `USING bm25 (content)` + `text_config`, `<@>` 음수 점수, `to_bm25query(text, 'idx')` | PG 17~19. 1.7 멀티필드 `bm25_field(…)`·필터 푸시다운. `k1=1.2`, `b=0.75` |
| `VectorChord-bm25` (TensorChord) 1.3.0 | AGPL-3.0 또는 ELv2, `vchord_bm25`+`pg_tokenizer` preload | `USING bm25 (terms bm25_ops)`, `tsvector <&> to_bm25query(tsvector, 'idx')` | `pg_tokenizer`로 한국어·일본어(Lindera), 중국어(Jieba) 분절 |
| `lakebase_text` (Neon) | Neon Lakebase 전용 | `USING lakebase_bm25 (vector)`, `<@>` | `tsvector` 유지, Block-Max WAND top-k. 관리형에서만 |
| `Tin` (PlanetScale) | PlanetScale Postgres 전용 | `USING tin`, `==>`, `tin.score(ctid)` | TINQL 질의 언어(구문·근접·와일드카드) |

선택 전에 꼭 알아야 할 제약이 있습니다.

- **`bm25` 접근 방식 이름 충돌** — `pg_search`는 0.25부터 주 이름을 `paradedb`로 바꿨지만 `bm25` 별칭을 호환용으로 남겨 두었고, `pg_textsearch`는 접근 방식 이름이 `bm25`입니다. 두 확장이 같은 DB에 들어가면 두 번째가 `access method "bm25" already exists`로 실패합니다(PIGSTY 패키징 문서도 충돌을 명시). 한 서버에 같이 설치하더라도 **데이터베이스를 나눠야** 합니다. 둘 다 `shared_preload_libraries`에 이름을 올리고 재시작해야 `CREATE EXTENSION`이 됩니다.
- **한국어·CJK** — PostgreSQL 내장 text search 설정에 한국어 설정은 없고, `to_tsvector`는 공백·구두점으로만 나눕니다. `pg_textsearch`는 PostgreSQL text search 설정을 그대로 쓰므로, 한국어가 중요하면 별도 분절(전처리 토큰화, 또는 `pg_tokenizer`의 Lindera를 쓰는 `VectorChord-bm25`)이나 `pg_search`의 토크나이저(예: `pdb.icu`)를 검토합니다. 한국어 형태소 품질이 핵심이면 [Elasticsearch 실무 설계](/posts/elasticsearch-production-design/)의 Nori 쪽이 여전히 강합니다.
- **업그레이드** — `pg_textsearch` 1.7.0은 새 인덱스 포맷(v10 헤더)을 쓰므로 **모든 리플리카를 먼저 올린 뒤** 쓰기·유지보수를 허용하라고 안내합니다. `pg_search` 0.28은 PostgreSQL 19에서 빌드되지만 19용 사전 빌드 패키지·이미지는 아직 없다고 릴리스 노트에 적혀 있습니다.

```sql
-- pg_textsearch: 인덱스와 질의
CREATE EXTENSION pg_textsearch;

CREATE INDEX documents_content_bm25
  ON documents USING bm25 (content)
  WITH (text_config = 'english', k1 = 1.2, b = 0.75);

SELECT id, content <@> to_bm25query($1, 'documents_content_bm25') AS score
FROM documents
ORDER BY content <@> to_bm25query($1, 'documents_content_bm25')
LIMIT 10;
```

`<@>`는 정렬 방향을 맞추려고 **BM25 점수를 음수로** 돌려줍니다. 매칭인 행은 음수, 매칭이 없는 행은 `0`입니다. 그래서 `LIMIT`이 매칭 수보다 크면 0점 행이 뒤에 섞여 들어옵니다. 하이브리드 RRF 가지에서는 바깥에서 `WHERE score < 0`으로 매칭 행만 남깁니다.

### 4.3 측정치로 본 선택

2026-10-03에 공개된 BEIR SciFact(5,183 초록·300 질의)와 NFCorpus(3,633 문서·323 질의) 측정은 이 차이를 한 표로 보여 줍니다. `pg_search` 0.25.11, `pg_textsearch` 1.5.1, pgvector 0.8.4, `nomic-embed-text`, RRF `k=60`, 가지 상위 100개 기준입니다.

| 방식 | SciFact nDCG@10 | NFCorpus nDCG@10 | SciFact p50 |
|---|---|---|---|
| `ts_rank_cd`, AND(`websearch_to_tsquery`) | 0.072 | 0.206 | — |
| `ts_rank_cd`, OR | 0.330 | 0.235 | — |
| BM25 `pg_textsearch` | 0.688 | 0.325 | 0.21 ms |
| BM25 `pg_search` | 0.685 | 0.323 | 0.68 ms |
| 벡터 HNSW(pgvector) | 0.703 | 0.347 | 1.51 ms |
| RRF `ts_rank_cd`(OR) + 벡터 | 0.594 | 0.324 | 19.88 ms |
| RRF `pg_textsearch` + 벡터 | 0.727 | 0.356 | 1.63 ms |
| RRF `pg_search` + 벡터 | 0.735 | 0.358 | 2.30 ms |

읽는 법은 세 가지입니다.

1. **`ts_rank_cd`를 키워드 절반으로 쓴 RRF는 벡터 단독보다 나빠졌습니다**(0.703 → 0.594). 키워드 목록의 순위 품질이 낮으면 같은 가중치의 RRF가 좋은 벡터 결과를 끌어내립니다.
2. **BM25를 키워드 절반으로 쓰면 융합이 벡터 단독을 이겼습니다**(SciFact +3~5%, NFCorpus +3%). 두 BM25 구현의 점수 차이는 소수 셋째 자리 수준입니다.
3. **비용** — RRF+BM25는 벡터 단독과 비슷한 p50(1.63~2.30 ms vs 1.51 ms)이고, `ts_rank_cd` RRF는 19.88 ms로 느립니다. GIN은 매칭은 찾아도 순위는 못 매겨서 매칭 행 전부를 점수 매긴 뒤 정렬해야 하기 때문입니다.

이 수치는 공개 데이터셋에서의 측정이므로 내 데이터의 정답을 대신하지 못합니다. 도입 결정 전에 자체 질의 50~100개에 라벨을 붙여 nDCG@10·recall@10을 비교합니다.

### 4.4 RRF 공식과 하이브리드 SQL

RRF(Reciprocal Rank Fusion)는 Cormack, Clarke, Büttcher가 SIGIR 2009에서 제안한 방법입니다. 문서 d의 점수는 각 결과 목록에서의 순위 `rank`(1부터)를 `weight / (k + rank)`로 바꿔 더합니다.

```text
RRF(d) = Σ_b   weight_b / (k + rank_b(d))      (rank는 1부터, k = 60)
```

- **왜 순위인가** — 코사인 거리(0~2)와 BM25 점수(질의마다 스케일이 바뀜)를 그대로 더할 수 없습니다. 순위는 스케일이 같습니다.
- **`k`** — 기본 `k = 60`은 논문이 고정한 값이고 ParadeDB 문서도 관례로 씁니다. k를 바꾸는 영향은 작았습니다(SciFact nDCG@10: `k=10` 0.738, `k=60` 0.727, `k=300` 0.726). 처음에는 60으로 두고, 키워드 절반의 품질을 먼저 챙깁니다.
- **가지 `LIMIT`** — 최종 10개를 원하면 각 가지에서 100~200개를 뽑습니다. 목록에 없는 행은 나중에 되살릴 수 없습니다. ParadeDB 문서도 top-10에 가지당 100~200개를 권합니다.
- **같은 자격 조건** — 양쪽 가지의 `WHERE`에 같은 테넌트·권한·버전 필터를 넣어야 같은 행 집합에서 순위를 매깁니다.
- **결정적 동점 처리** — 각 가지의 정렬과 최종 정렬에 `id` 보조 키를 넣어야 같은 질의가 같은 목록을 돌려줍니다.

```mermaid
flowchart TB
  Q["질의: 임베딩 + 텍스트"] --> V["벡터 가지: HNSW 상위 100"]
  Q --> L["어휘 가지: BM25 상위 100, 점수가 음수인 행만"]
  V --> VR["순위마다 weight / (60 + rank)"]
  L --> LR["순위마다 weight / (60 + rank)"]
  VR --> SUM["같은 id끼리 합산"]
  LR --> SUM
  SUM --> OUT["rrf_score DESC, id ASC<br/>LIMIT 10"]
```

```sql
-- pgvector 1.0 + pg_textsearch 1.7 기준 하이브리드 RRF 한 SQL
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION pg_textsearch;   -- shared_preload_libraries = 'pg_textsearch'

CREATE TABLE documents (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id bigint NOT NULL,
  content   text   NOT NULL,
  embedding vector(1536) NOT NULL
);

CREATE INDEX documents_embedding_hnsw
  ON documents USING hnsw (embedding vector_cosine_ops);
CREATE INDEX documents_content_bm25
  ON documents USING bm25 (content) WITH (text_config = 'english');
CREATE INDEX documents_tenant ON documents (tenant_id);

-- $1 = 질의 임베딩 vector(1536), $2 = tenant_id, $3 = 질의 텍스트
WITH branches AS (
  -- 벡터 가지: 가까운 100개
  SELECT id,
         ROW_NUMBER() OVER (ORDER BY distance, id) AS rank,
         1.0 AS weight
  FROM (
    SELECT id, embedding <=> $1::vector(1536) AS distance
    FROM documents
    WHERE tenant_id = $2
    ORDER BY embedding <=> $1::vector(1536)
    LIMIT 100
  ) v
  UNION ALL
  -- 어휘 가지: BM25 상위 100개 중 매칭 행(음수 점수)만
  SELECT id,
         ROW_NUMBER() OVER (ORDER BY score, id) AS rank,
         1.0 AS weight
  FROM (
    SELECT id, content <@> to_bm25query($3, 'documents_content_bm25') AS score
    FROM documents
    WHERE tenant_id = $2
    ORDER BY content <@> to_bm25query($3, 'documents_content_bm25')
    LIMIT 100
  ) l
  WHERE score < 0
),
fused AS (
  SELECT id, SUM(weight / (60 + rank)) AS rrf_score
  FROM branches
  GROUP BY id
)
SELECT d.id, d.content, f.rrf_score
FROM fused f
JOIN documents d USING (id)
ORDER BY f.rrf_score DESC, d.id
LIMIT 10;
```

`pg_search` 0.28로 같은 것을 만들면 인덱스 하나가 텍스트·벡터·필터를 덮습니다.

```sql
-- ParadeDB pg_search 0.28: 한 테이블에 하나의 ParadeDB 인덱스
CREATE INDEX documents_search_idx ON documents
USING paradedb (id, content, tenant_id, embedding vector_cosine_ops)
WITH (key_field = 'id');

-- 어휘 가지 (||| 는 OR 매칭, &&& 는 AND 매칭) — 벡터 가지는 ORDER BY embedding <=> $1
SELECT id, ROW_NUMBER() OVER (ORDER BY pdb.score(id) DESC, id) AS rank
FROM documents
WHERE content ||| $3
  AND tenant_id = $2
ORDER BY pdb.score(id) DESC, id
LIMIT 100;
```

### 4.5 융합 방식 선택과 재정렬

| 방식 | 장점 | 단점·주의 |
|---|---|---|
| RRF(기본) | 튜닝할 값이 거의 없고 스케일에 안전 | 순위 정보만 씀(점수 차이 무시), 약한 가지가 좋은 쪽을 끌어내릴 수 있음 |
| RRF + 가지 가중치 | 한쪽이 약할 때 `weight`로 낮춤(예: 1.0 vs 0.7) | 가중치를 라벨된 질의로 정해야 함 |
| 정규화 점수 가중 합 | 점수 크기까지 반영, 라벨이 있으면 RRF를 이길 수 있음 | min-max 정규화·가중치 튜닝에 질의 라벨 필요. SciFact 측정에서는 RRF `k=10`과 같은 0.737에 도달 |
| 크로스 인코더 재정렬 | 상위 10 품질을 가장 많이 올림 | 후보 20~50개에 추가 지연·비용. pgvector README도 하이브리드의 조합으로 예시 |

2026-10-03 측정에서 정규화 점수 가중 합은 SciFact 0.737·NFCorpus 0.360으로 RRF `k=10`과 사실상 같았고, `ts_rank_cd`에 가중치 0.8을 벡터에 실어도 0.709로 벡터 단독(0.703)을 조금 넘는 수준이었습니다. 라벨된 질의가 없다면 RRF가 기본값으로 합리적입니다. 라벨이 있으면 RRF의 `k`·가중치보다 **키워드 절반을 BM25로 바꾸는 것**이 결과를 훨씬 많이 움직였습니다.

## 5. Spring AI 2.1 PgVectorStore 실무 연동 — 실제 SQL·임계값·하이브리드

### 5.1 버전·의존성·설정

Spring AI 2.1.1은 2026-12-17/18에 나온 2.1 라인의 첫 유지보수 릴리스이고 Spring Boot 4.2.1 기반입니다. Qdrant·MongoDB 같은 다른 VectorStore 기본기는 [Spring AI 2.1 실전 가이드](/posts/spring-ai-guide/)에서 다뤘으니, 여기서는 PostgreSQL 쪽만 봅니다.

```yaml
# Gradle: implementation 'org.springframework.ai:spring-ai-starter-vector-store-pgvector'
spring:
  datasource:
    url: jdbc:postgresql://db:5432/app
    username: app
    password: ${DB_PASSWORD}
  ai:
    vectorstore:
      pgvector:
        index-type: HNSW               # HNSW | IVFFLAT | NONE (기본 HNSW)
        distance-type: COSINE_DISTANCE # COSINE_DISTANCE | EUCLIDEAN_DISTANCE | NEGATIVE_INNER_PRODUCT
        dimensions: 1536
        table-name: vector_store
        schema-name: public
        initialize-schema: false       # 운영에서는 마이그레이션으로 관리
        schema-validation: true        # 사용자 지정 스키마·테이블 이름 검증
        max-document-batch-size: 1000
        id-type: UUID
```

필수 확장은 `vector`, `hstore`, `uuid-ossp`입니다. 문서와 auto-configuration이 제공하는 주요 속성은 다음과 같습니다.

| 속성 (`spring.ai.vectorstore.pgvector.*`) | 기본값 | 설명 |
|---|---|---|
| `index-type` | `HNSW` | `HNSW`, `IVFFLAT`, `NONE`(정확 검색) |
| `distance-type` | `COSINE_DISTANCE` | `EUCLIDEAN_DISTANCE`, `NEGATIVE_INNER_PRODUCT`(정규화 임베딩 권장) |
| `dimensions` | 모델에서 읽음 | 테이블 생성 시 `vector(n)`에 고정. 바꾸면 테이블 재생성 필요 |
| `initialize-schema` | `false` | 켜야 확장·테이블·인덱스를 만듦 |
| `remove-existing-vector-store-table` | `false` | 시작 시 `vector_store` 테이블 삭제 |
| `schema-name` / `table-name` | `public` / `vector_store` | 스키마·테이블 이름 |
| `schema-validation` | `false` | 이름·테이블 구조 검증. 사용자 지정 이름이면 켜는 것을 권장 |
| `max-document-batch-size` | `10000` | 한 번에 쓰는 문서 배치 |
| `id-type` | `UUID` | `TEXT`, `INTEGER`, `SERIAL`, `BIGSERIAL` 선택 가능 |
| `content-field-name` / `metadata-field-name` / `embedding-field-name` | `content` / `metadata` / `embedding` | 기존 테이블 컬럼 이름 맞추기 (`id` 이름은 변경 불가) |

컬럼 이름은 따옴표 없이 SQL에 들어가므로 PostgreSQL이 소문자로 해석합니다. 대소문자를 섞어 만든 인용 컬럼은 지원하지 않습니다.

### 5.2 테이블·인덱스 — Spring AI가 만드는 것

`initialize-schema=true`면 `PgVectorStore`는 다음을 실행합니다(2.1.1 소스 기준).

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS hstore;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS public.vector_store (
  id        uuid DEFAULT uuid_generate_v4() PRIMARY KEY,
  content   text,
  metadata  json,
  embedding vector(1536)
);

CREATE INDEX IF NOT EXISTS spring_ai_vector_index
  ON public.vector_store USING HNSW (embedding vector_cosine_ops);
```

기본 테이블 이름이면 인덱스 이름은 `spring_ai_vector_index`, 다른 이름이면 `<table>_index`입니다. `metadata`가 `json`(jsonb 아님)이라는 점과, `initialize-schema=true`의 `CREATE INDEX IF NOT EXISTS`는 HNSW 인덱스 하나만 만들고 **BM25 인덱스·필터용 GIN 인덱스는 만들어 주지 않는다**는 점이 중요합니다. 운영에서는 Flyway 같은 마이그레이션으로 스키마를 소유하고 다음 인덱스를 같이 둡니다.

```sql
-- 같은 vector_store 테이블에 BM25 인덱스와 메타데이터 GIN 인덱스 추가 예 (pg_textsearch 기준)
CREATE INDEX IF NOT EXISTS vector_store_content_bm25
  ON public.vector_store USING bm25 (content)
  WITH (text_config = 'english');

CREATE INDEX IF NOT EXISTS vector_store_metadata_gin
  ON public.vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 5.3 similaritySearch의 실제 SQL과 similarityThreshold 함정

Spring AI 2.1.1 `PgVectorStore`는 거리 타입별 SQL 템플릿을 그대로 갖고 있습니다. `COSINE_DISTANCE`의 템플릿은 이렇습니다.

```sql
-- PgVectorStore.PgDistanceType.COSINE_DISTANCE 의 템플릿 (2.1.1 소스)
SELECT *, embedding <=> ? AS distance
FROM public.vector_store
WHERE embedding <=> ? < ?          -- ? = 1 - similarityThreshold (엄격한 <)
  AND metadata::jsonb @@ '…'::jsonpath   -- 필터 표현식이 있을 때만
ORDER BY distance
LIMIT ?;
```

코드에서 `double distance = 1 - request.getSimilarityThreshold();`로 바꿔 바인딩하므로, `similarityThreshold(0.8)`은 `WHERE embedding <=> ? < 0.2`가 됩니다. 여기서 세 가지를 짚어야 합니다.

1. **pgvector 1.0의 거리 필터 회귀와 같은 모양입니다.** 기본 `similarityThreshold`는 `0.0`(accept all)이고 그때는 `distance < 1.0`이라 정상 임베딩 대부분이 통과해(코사인 유사도 0 이하인 반대 방향 벡터는 제외) 반복 스캔이 오래 돌지 않습니다. 하지만 임계값을 0.7~0.9처럼 높게 두고 조건을 통과하는 행이 적으면, pgvector 1.0의 HNSW 반복 스캔이 `hnsw.max_scan_tuples`(20,000)까지 훑어 지연이 뜁니다. **Spring AI 검색이 업그레이드 후 갑자기 느려졌다면 이 조합을 먼저 의심합니다.**
2. **`1 - threshold` 변환은 거리 타입을 가리지 않습니다.** 코사인 거리와 정규화된 벡터의 `NEGATIVE_INNER_PRODUCT`(`(1 + (embedding <#> ?)) < ?`)에서는 유사도 임계값처럼 동작하지만, `EUCLIDEAN_DISTANCE`에서는 `embedding <-> ? < 1 - threshold`라서 L2 거리와 비교합니다. 유클리드에서 `0.8` 같은 코사인 기준값을 그대로 옮기면 뜻이 달라집니다.
3. **엄격한 `<`** 입니다. 임계값과 정확히 같은 경계의 문서는 빠집니다.

해결은 간단합니다. **저장소에는 `similarityThreshold(0.0)`으로 두고, 애플리케이션에서 `Document.getScore()`로 거릅니다.**

```java
@Autowired VectorStore vectorStore;

List<Document> hits = vectorStore.similaritySearch(
    SearchRequest.builder()
        .query(question)
        .topK(20)
        .similarityThreshold(0.0)     // WHERE 거리 필터를 사실상 없앤다
        .filterExpression("tenant_id == 42 && doc_type == 'manual'")
        .build());

List<Document> filtered = hits.stream()
    .filter(d -> d.getScore() != null && d.getScore() >= 0.30)
    .limit(10)
    .toList();
```

Spring AI 2.1에서는 `Document.getScore()`가 항상 채워지고 `1.0 - distance`를 돌려줍니다. 2.1로 올리면서 `distance`는 예약 메타데이터 키가 되어, 문서가 원래 `distance`라는 메타데이터를 갖고 있으면 덮어쓰지 않고 `WARN`을 남깁니다. 저장소에 이미 `distance` 필드를 쓰고 있다면 이름을 바꾸거나 `getScore()`로 읽도록 마이그레이션합니다.

임계값을 꼭 SQL에서 거르겠다면 데이터베이스 단위로 `hnsw.iterative_scan = off`를 두는 방법(3.3)이 있지만, 그러면 필터가 강한 일반 HNSW 쿼리의 결과가 모자라질 수 있습니다. 기본값은 "threshold 0.0 + 앱 필터"로 두고, `EXPLAIN (ANALYZE, BUFFERS)`로 확인하는 편이 안전합니다.

### 5.4 필터·upsert·질의 임베딩 직접 검색

**메타데이터 필터** — 텍스트 식(`"author in ['john', 'jill'] && article_type == 'blog'"`)이나 `FilterExpressionBuilder` DSL은 `metadata::jsonb @@ '…'::jsonpath` 술어로 바뀝니다. 값의 작은따옴표는 이스케이프되고 JSONPath 멤버 이름은 큰따옴표로 감싸집니다. 필터가 자주 도는 키라면 5.2의 GIN 인덱스를 같이 둡니다.

**`upsert`로 미리 계산한 임베딩 쓰기** — 2.1부터 `VectorStore.upsert(List<EmbeddedDocument>)`가 있습니다. 다른 파이프라인이 계산한 벡터를 다시 임베딩하지 않고 쓰고, 같은 id를 다시 쓰면 행을 교체합니다. `PgVectorStore`의 id 컬럼은 기본이 `UUID`이므로, 안정적인 id를 만들려면 키에서 UUID를 파생합니다(또는 `id-type: TEXT`로 바꿉니다).

```java
UUID id = UUID.nameUUIDFromBytes(("manual:" + key).getBytes(StandardCharsets.UTF_8));
Document doc = new Document(id.toString(), text, Map.of("tenant_id", 42, "doc_type", "manual"));

vectorStore.upsert(List.of(new EmbeddedDocument(doc, precomputedEmbedding)));
```

**질의 임베딩 직접 검색** — 2.1의 `similaritySearch(float[] queryEmbedding, SearchRequest request)`는 질의 텍스트를 임베딩하지 않고 호출자가 준 벡터로 검색합니다. 하이브리드에서는 질의 임베딩을 한 번만 만들어 벡터 가지와 SQL의 벡터 가지에 같이 쓰므로 임베딩 호출이 한 번으로 줄어듭니다. `request`의 `query` 텍스트는 무시되고 `topK`·`similarityThreshold`·필터만 쓰입니다. 저장할 때와 같은 모델·같은 설정의 임베딩이어야 하며, 폭만 같고 다른 공간의 벡터를 넣으면 오류 없이 그럴듯하지만 틀린 결과가 나옵니다.

```java
float[] queryVector = embeddingModel.embed(question);   // 한 번만 계산

List<Document> hits = vectorStore.similaritySearch(
    queryVector,
    SearchRequest.builder()
        .topK(100)
        .similarityThreshold(0.0)
        .filterExpression("tenant_id == 42")
        .build());
```

### 5.5 Spring AI로 하이브리드 검색하기

`PgVectorStore`에는 BM25·RRF가 내장돼 있지 않습니다. 그래서 하이브리드는 두 가지 방법 중 하나로 만듭니다.

- **한 SQL로 융합(권장)** — `vector_store` 테이블에 BM25 인덱스를 얹고 4.4의 RRF SQL을 `JdbcClient`로 실행합니다. 벡터 가지도 HNSW 인덱스를 그대로 타고, 필터 술어와 `id` 조인이 Spring AI 테이블과 일치합니다.
- **Java에서 융합** — 벡터 가지는 `vectorStore.similaritySearch(queryVector, request)`로, 어휘 가지는 `JdbcClient`로 따로 가져와 애플리케이션에서 `SUM(weight / (60 + rank))`를 계산합니다. 가지별 지표·캐시·리랭커를 따로 다루기 쉽다는 장점이 있습니다.

한 SQL 버전의 예입니다.

```java
@Repository
public class HybridSearchRepository {

    private final JdbcClient jdbc;
    private final EmbeddingModel embeddingModel;

    public HybridSearchRepository(JdbcClient jdbc, EmbeddingModel embeddingModel) {
        this.jdbc = jdbc;
        this.embeddingModel = embeddingModel;
    }

    public List<HybridHit> search(String question, long tenantId, int topK, int branchLimit) {
        String queryVector = new PGvector(embeddingModel.embed(question)).toString();

        return jdbc.sql("""
                WITH branches AS (
                  SELECT id, ROW_NUMBER() OVER (ORDER BY distance, id) AS rank, 1.0 AS weight
                  FROM (
                    SELECT id, embedding <=> CAST(:qv AS vector(1536)) AS distance
                    FROM vector_store
                    WHERE (metadata::jsonb ->> 'tenant_id')::bigint = :tenantId
                    ORDER BY embedding <=> CAST(:qv AS vector(1536))
                    LIMIT :branchLimit
                  ) v
                  UNION ALL
                  SELECT id, ROW_NUMBER() OVER (ORDER BY score, id) AS rank, 1.0 AS weight
                  FROM (
                    SELECT id, content <@> to_bm25query(:question, 'vector_store_content_bm25') AS score
                    FROM vector_store
                    WHERE (metadata::jsonb ->> 'tenant_id')::bigint = :tenantId
                    ORDER BY content <@> to_bm25query(:question, 'vector_store_content_bm25')
                    LIMIT :branchLimit
                  ) l
                  WHERE score < 0
                ),
                fused AS (
                  SELECT id, SUM(weight / (60 + rank)) AS rrf_score
                  FROM branches
                  GROUP BY id
                )
                SELECT v.content, v.metadata, f.rrf_score
                FROM fused f
                JOIN vector_store v USING (id)
                ORDER BY f.rrf_score DESC, f.id
                LIMIT :topK
                """)
            .param("qv", queryVector)
            .param("question", question)
            .param("tenantId", tenantId)
            .param("branchLimit", branchLimit)
            .param("topK", topK)
            .query((rs, n) -> new HybridHit(
                rs.getString("content"),
                rs.getString("metadata"),
                rs.getDouble("rrf_score")))
            .list();
    }
}

record HybridHit(String content, String metadata, double score) { }
```

주의할 점 두 가지. ① Spring AI 기본 테이블의 테넌트는 `metadata` JSON 안에 있어 `(metadata::jsonb ->> 'tenant_id')::bigint` 같은 필터가 HNSW 스캔 뒤에 붙습니다. 테넌트가 많고 필터가 세다면 **자체 스키마에 `tenant_id bigint` 컬럼**을 두고 B-Tree 인덱스나 리스트 파티셔닝을 쓰는 편이 낫습니다. ② `to_bm25query(:question, 'vector_store_content_bm25')`는 pg_textsearch 1.6/1.7의 prepared statement 지원이 필요합니다. 버전에 따라 점수가 두 번 계산되면 Zeybek의 1.5.1 측정처럼 지연이 커질 수 있으니 `EXPLAIN (ANALYZE)`로 확인합니다. 같은 측정에서 `bm25_get_current_score()`를 직접 쓰면 15.5 ms → 0.3 ms가 됐지만 문서화된 이름은 아니므로 업그레이드 뒤 존재 여부를 먼저 확인합니다.

## 6. 운영·모니터링·장애 대응·체크리스트

### 6.1 지표와 모니터링

- **지연** — 벡터 가지·어휘 가지·융합 전체의 p50/p95를 따로 봅니다. `pg_stat_statements`(호출 수, `mean_exec_time`, `rows`)로 상위 질의를 잡고 `EXPLAIN (ANALYZE, BUFFERS, SETTINGS)`로 플랜을 봅니다. PostgreSQL 19는 `EXPLAIN (ANALYZE, IO)`와 `auto_explain.log_io`로 AIO 프리페치를 보여 줍니다.
- **재현율** — 표본 질의(실제 로그에서 뽑은 50~100개)로 근사 검색과 정확 검색(`SET LOCAL enable_indexscan = off`)의 상위 10 겹침을 주기적으로 잽니다. HNSW `ef_search`·`iterative_scan`·`max_scan_tuples`·양자화 후보 수를 바꿀 때마다 비교합니다.
- **품질** — 라벨된 질의로 nDCG@10·recall@10을 측정합니다. 하이브리드는 **벡터 단독 대비** 나아졌는지가 기준이고, 키워드 절반이 약하면 가중치를 낮추거나 BM25로 바꿉니다.
- **인덱스 상태** — `pg_relation_size`, `pg_stat_user_indexes.idx_scan`, `pg_stat_progress_create_index`. HNSW vacuum 진행률은 `SET client_min_messages = DEBUG; VACUUM table_name;`. slow vacuum은 `REINDEX INDEX CONCURRENTLY` 후 `VACUUM`.
- **I/O** — `SHOW effective_io_concurrency;`(PG 18+ 기본 16), `maintenance_io_concurrency`(16), `io_method`(기본 `worker`). PostgreSQL 19는 `io_min_workers`·`io_max_workers`·`io_worker_idle_timeout`·`io_worker_launch_interval`로 워커를 자동 조절합니다.
- **BM25** — `pg_textsearch`는 1.6.0 이전 병렬 빌드·중단된 VACUUM 버그 영향 인덱스에 `REINDEX`가 필요했고, 1.7.0은 새 인덱스 포맷이라 리플리카부터 올립니다. `pg_search`는 0.28에서 벡터 인덱스 관련 변경이 크므로 업그레이드 뒤 `EXPLAIN`에서 `TopKScanExecState`(푸시다운)가 유지되는지 확인합니다.

### 6.2 증상별 원인과 조치

| 증상 | 원인 | 조치 |
|---|---|---|
| HNSW인데 `LIMIT`보다 결과가 적다 | 필터 후보 부족, 0.8.x의 반복 스캔 `off`, `max_scan_tuples`·메모리 한도 | `hnsw.iterative_scan` 확인, `hnsw.max_scan_tuples`·`hnsw.scan_mem_multiplier` 상향, 필터 컬럼 B-Tree |
| 1.0 업그레이드 뒤 임계값 쿼리만 느려졌다 | 거리 필터 + HNSW 반복 스캔 기본 `strict_order` | MATERIALIZED CTE로 거리 필터를 바깥으로. 당장 못 고치면 DB 단위 `off` |
| 인덱스를 안 쓴다 | `ORDER BY`가 거리 연산자 오름차순이 아님, `LIMIT` 없음, 작은 테이블에서 seqscan 선택 | SQL 모양 수정, 통계 확인, 작은 테이블이면 정확 검색도 정상 |
| 벡터 NULL·영벡터 행이 안 나온다 | `NULL` 벡터, 코사인 거리의 0벡터는 인덱싱 안 됨 | `embedding NOT NULL`, 빈 청크 적재 제외 |
| `access method "bm25" already exists` | `pg_search`·`pg_textsearch`를 한 DB에 설치 | 한 DB에 하나만, DB 분리 |
| `CREATE EXTENSION`이 `shared_preload_libraries`를 요구 | 두 확장 모두 preload 필수 | `postgresql.conf`에 추가 후 재시작 |
| BM25 가지에 0점 행이 섞인다 | 매칭 없는 행도 점수 0으로 반환 | 바깥 쿼리 `WHERE score < 0` |
| HNSW vacuum 중·리플리카에서 오류 | 1.0.1(미출시)에서 수정된, HNSW vacuum 중 리플리카 인덱스 스캔 오류 | 패치 적용 전이면 `REINDEX INDEX CONCURRENTLY` 후 `VACUUM` |
| Spring AI 검색이 갑자기 느리다 | `similarityThreshold`가 `WHERE distance < ?`로 붙음 + pgvector 1.0 | `similarityThreshold(0.0)` + `Document.getScore()` 필터 |
| 하이브리드가 벡터 단독보다 나쁘다 | 약한 키워드 절반(`ts_rank`)이나 부적절한 가중치 | BM25로 교체, 가중치·`k` 조정, 자체 평가셋으로 확인 |

### 6.3 실무 체크리스트 12항목

1. `SELECT extversion FROM pg_extension WHERE extname = 'vector';`로 pgvector 1.0.x(패치 포함)를 확인했고 PostgreSQL은 15+인가
2. 업그레이드 전에 거리 필터 쿼리(`embedding <연산자> … < 값 ORDER BY … LIMIT`)를 모두 찾아 MATERIALIZED CTE로 바꿨는가, 못 바꾼 DB는 `ALTER DATABASE … SET hnsw.iterative_scan = off`로 임시 조치했는가
3. 인덱스 타입(HNSW·IVFFlat·NONE)과 opclass가 거리 연산자·Spring AI `distance-type`과 일치하는가
4. 차원 한계(`vector` 2,000·`halfvec` 4,000·`bit` 64,000·`sparsevec` 비영 1,000) 안인가, 초과 시 `halfvec`·이진 양자화·subvector를 썼는가
5. 메타데이터 필터 컬럼에 B-Tree(또는 부분 인덱스·파티션)를 두었는가, `vector_store.metadata`에는 `(metadata::jsonb)` GIN 인덱스를 두었는가
6. 멀티테넌시를 인덱스 공유로 두지 않고 파티션·테이블로 분리했는가
7. `CREATE INDEX CONCURRENTLY`, 충분한 `maintenance_work_mem`·`max_parallel_maintenance_workers`, `pg_stat_progress_create_index` 확인을 계획했는가
8. BM25 확장은 한 DB에 하나이고 `shared_preload_libraries`·재시작·라이선스(AGPL-3.0 vs PostgreSQL)·한국어 토크나이저를 확인했는가
9. BM25 인덱스는 초기 적재 뒤에 만들고, 대량 적재 후 통계·vacuum을 돌렸으며, 0점 행을 `score < 0`으로 걸렀는가
10. RRF는 `k=60`·가지 `LIMIT` 100~200·같은 자격 필터·`id` 보조 정렬·가중치를 갖췄고, 라벨된 질의로 측정했는가
11. Spring AI는 `initialize-schema: false` + 마이그레이션, `schema-validation: true`, `similarityThreshold(0.0)` + `Document.getScore()` 필터, `distance` 메타데이터 키 충돌 확인을 했는가
12. 지연 p50/p95, `Rows Removed by Filter`, `EXPLAIN (SETTINGS)`·PG 19 `EXPLAIN (ANALYZE, IO)`, 근사 vs 정확 재현율, 인덱스 크기·vacuum 진행률을 주기적으로 보는가

### 6.4 관련 글

- [RAG 실무 파이프라인 설계 — 청킹, 하이브리드 검색(RRF), pgvector 1.0, Spring AI 2.1까지](/posts/rag-production-pipeline-design/)
- [PostgreSQL 인덱스 실무 설계 — B-Tree·Covering·부분·GIN·BRIN부터 EXPLAIN BUFFERS와 HOT 트레이드오프까지](/posts/postgresql-index-design/)
- [Elasticsearch 실무 설계 — Nori 한국어 분석부터 search_after·PIT, 무중단 Reindex, 하이브리드 RRF까지](/posts/elasticsearch-production-design/)
- [PostgreSQL VACUUM과 Autovacuum 실무 튜닝 — Bloat, Wraparound, PG 17~19 변화까지](/posts/postgresql-vacuum-autovacuum-tuning/)
- [PostgreSQL 19 — REPACK 부터 pg_plan_advice 까지, 운영에서 바로 쓰는 것들](/posts/postgresql-19/)
- [Spring AI 2.1 실전 가이드 — ChatClient·구조화 출력·도구 호출·세션 메모리](/posts/spring-ai-guide/)

---

pgvector 1.0은 하이브리드 검색의 벽을 낮췄지만, 그 대가로 **기본값이 바뀐 함정**을 함께 가져왔습니다. 거리 필터는 MATERIALIZED CTE 바깥으로 빼고, 키워드 절반은 `ts_rank`가 아니라 BM25 인덱스로 채우고, Spring AI의 `similarityThreshold`가 SQL의 거리 필터로 내려간다는 사실을 기억하면 절반은 피할 수 있습니다. 나머지 절반은 내 데이터의 질의로 측정하는 일입니다 — nDCG@10과 재현율을 숫자로 남겨 두면, 다음 업그레이드에서 무엇이 좋아졌고 무엇이 나빠졌는지 바로 답할 수 있습니다.
