---
layout: post
title: "RAG 실무 파이프라인 설계 — 청킹, 하이브리드 검색(RRF), pgvector 1.0, Spring AI 2.1까지"
summary: "RAG 실무 파이프라인 설계. 구조 기반 청킹과 문맥 헤더, pgvector 1.0 하이브리드 검색·RRF·크로스 인코더 리랭킹, Spring AI 2.1 Advisor 순서와 평가까지 정리합니다."
image: /img/og/rag-production-pipeline-design.png
image_alt: "RAG 실무 파이프라인 설계 — 청킹, 하이브리드 검색(RRF), pgvector 1.0, Spring AI 2.1까지"
category: 개발
lang: ko
ref: rag-production-pipeline-design
---

<dl class="facts">
  <div><dt>pgvector</dt><dd>1.0.0</dd></div>
  <div><dt>Spring AI</dt><dd>2.1.1</dd></div>
  <div><dt>RRF</dt><dd>k=60</dd></div>
  <div><dt>청크</dt><dd>200~500t</dd></div>
</dl>

## RAG의 품질은 답변 프롬프트가 아니라 검색이 정한다

RAG(Retrieval-Augmented Generation) 데모는 금방 만듭니다. 문서를 잘라 임베딩하고, 벡터 DB에 넣고, 비슷한 조각을 프롬프트에 붙이면 끝입니다. 그런데 운영에 올리면 다른 문제가 드러납니다. 표의 한 행만 잘려 나와 숫자가 틀리고, 사내 코드 이름 `TS-999`를 정확히 검색해야 하는데 의미 검색은 엉뚱한 문서를 물어오고, 다른 고객사 문서가 문맥에 섞여 들어갑니다. 답변을 만드는 LLM을 바꿔도 이런 문제는 그대로 남습니다. 검색 단계에서 틀린 문서를 물어오면 생성 단계는 그럴듯한 거짓말로 덮을 뿐입니다.

2026년 12월 기준 이 파이프라인을 떠받치는 두 부품이 새 버전을 냈습니다. 벡터 검색 확장 **pgvector 1.0.0**(2026-12-08)과 **Spring AI 2.1.1**(2026-12-17, 2.1.0은 2026-11-20)입니다. pgvector 1.0은 HNSW 반복 인덱스 스캔을 기본으로 켜고 IVFFlat 기본 `probes`를 `sqrt(lists)`로 바꾸는 등 검색 동작의 기본값을 바꿨습니다. Spring AI 2.1은 `QuestionAnswerAdvisor`와 모듈형 `RetrievalAugmentationAdvisor`를 함께 제공하면서, Advisor 순서가 도구 호출 루프와 어떻게 맞물리는지가 문서화됐습니다.

이 글은 버전 소개가 아니라 운영 중인 RAG 파이프라인에서 바로 손대는 다섯 가지를 다룹니다.

1. 청킹과 문맥 헤더 — 검색 품질의 절반이 여기서 결정됩니다
2. pgvector 1.0 — 하이브리드 검색을 PostgreSQL 한 곳에서, 1.0 업그레이드 함정 포함
3. RRF와 크로스 인코더 리랭킹 — 순위를 합치고 다시 줄 세우는 법
4. Spring AI 2.1 — `QuestionAnswerAdvisor` vs `RetrievalAugmentationAdvisor`, Advisor 순서 함정
5. 평가와 운영 — 검색 평가와 생성 평가를 나눈 골든 데이터셋과 체크리스트

Spring AI의 `ChatClient`·도구 호출·세션 메모리 기본기는 [Spring AI 2.1 실전 가이드](/posts/spring-ai-guide/)에서 먼저 읽는 게 좋습니다. 별도 검색 엔진을 고려한다면 [Elasticsearch 실무 설계](/posts/elasticsearch-production-design/)의 하이브리드 RRF와 비교해 보세요.

## 1. RAG 파이프라인의 전체 그림

### 1.1 지식이 작으면 RAG보다 통째로 넣는 게 낫다

Anthropic은 Contextual Retrieval 글에서 지식베이스가 200,000 토큰(약 500쪽)보다 작으면 RAG 없이 전체를 프롬프트에 넣는 편이 낫다고 먼저 짚습니다. 프롬프트 캐싱을 켜면 반복 호출의 비용이 크게 줄어듭니다. 하지만 그보다 커지면 검색해야 하고, 검색을 하려면 문서를 잘라 임베딩하고 순위를 매기는 세 단계가 필요합니다.

RAG를 만들 때 가장 흔한 실수는 3단계 중 가장 눈에 띄는 마지막 단계(프롬프트 조립과 모델 호출)부터 손대는 것입니다. 실제로 운영에서 나오는 오답은 대부분 앞의 두 단계, 즉 **어떻게 잘랐는가**(인덱싱)와 **무엇을 물어왔는가**(검색)에서 시작됩니다.

### 1.2 색인·검색·생성 세 단계

```mermaid
flowchart TD
  D["원본 문서 (Markdown·PDF·HTML)"] --> C["구조 기반 청킹 (200~500 토큰·10~15% 오버랩)"]
  C --> H["문맥 헤더 프리펜드 (문서 제목·섹션 경로)"]
  H --> E["임베딩 모델 호출"]
  H --> T["전문 검색 인덱스 (GIN tsvector)"]
  E --> V["pgvector HNSW (halfvec)"]
  Q["사용자 질문"] --> R["질의 재작성 (선택)"]
  R --> VS["벡터 검색 top 50"]
  R --> KS["키워드 검색 top 50"]
  V --> VS
  T --> KS
  VS --> F["RRF 융합 (k = 60)"]
  KS --> F
  F --> RR["크로스 인코더 리랭커"]
  RR --> CTX["상위 5~10개 문맥"]
  CTX --> LLM["LLM 답변 + 출처 인용"]
```

- **색인(오프라인)** — 문서를 구조에 맞게 자르고, 문맥 헤더와 메타데이터(테넌트·권한·버전)를 붙이고, 임베딩과 전문 검색 인덱스를 함께 만듭니다. 이 단계는 재실행이 가능해야 하고, 문서가 바뀌면 버전 단위로 갈아 끼울 수 있어야 합니다.
- **검색(온라인)** — 질문을 질의로 다듬고, 벡터 검색과 키워드 검색을 병렬로 돌려 순위 목록 두 개를 얻습니다. RRF로 합치고 리랭커로 다시 줄 세워 상위 몇 개만 남깁니다.
- **생성** — 남은 문맥과 질문을 프롬프트에 넣고, 출처를 붙여 답하게 합니다. 문맥이 비었을 때 모델이 아는 척하지 않도록 "찾지 못함" 경로를 따로 둡니다.

### 1.3 단계마다 실패 모드가 다르다

| 단계 | 하는 일 | 대표 실패 | 주로 보는 지표 |
|---|---|---|---|
| 청킹 | 문서를 검색 단위로 자름 | 문맥 단절, 표·코드 잘림 | 검색 실패율, 골든셋 recall |
| 임베딩·색인 | 벡터와 전문 인덱스 생성 | 차원 한도 초과, 재색인 누락 | 인덱스 크기, `idx_scan` |
| 검색 | 후보 30~100개 회수 | 권한 누락, 필터로 결과 0건 | `Recall@k`, `Context precision` |
| 융합·리랭크 | 순위 합치고 재정렬 | 한쪽 점수가 다른 쪽을 삼킴, 지연 초과 | `MRR`, `nDCG@k`, p95 지연 |
| 생성 | 문맥으로 답변 작성 | 문맥 밖 내용 지어냄, 인용 누락 | `Faithfulness`, `Answer relevance` |

이 표가 중요한 이유는 **실패 모드마다 처방이 다르기** 때문입니다. 검색에서 못 찾은 질문에 프롬프트를 고치는 것은 소용없고, 검색은 잘 됐는데 순위가 틀렸다면 리랭커를 손보거나 청킹을 바꿔야 합니다.

## 2. 청킹 — 검색 품질의 절반은 문서를 자르는 데서 결정된다

### 2.1 고정 크기 청킹이 망가지는 이유

가장 흔한 구현은 "1,000자를 자르고 200자를 겹친다"입니다. 빠르고 구현이 쉽지만 세 가지를 잃습니다.

- **문맥** — "이 회사 매출은 전 분기 대비 3% 늘었다"는 조각만 남으면 어느 회사, 어느 분기의 이야기인지 알 수 없습니다. 임베딩도 질문도 이 조각을 찾지 못합니다.
- **구조** — 제목과 표 머리행, 코드 블록의 여는 줄이 다른 조각으로 넘어가면 표의 숫자에 열 이름이 없고 코드 조각은 실행되지 않습니다.
- **경계** — 문장 중간에서 잘린 조각은 인용해도 근거가 되지 못합니다.

문자 수 기준은 더 나쁩니다. 한국어·일본어·중국어는 같은 의미라도 라틴 문자보다 문자 수가 적고, 코드와 표는 토큰 밀도가 다릅니다. **토큰 기준**으로 재고, 되도록 **구조 경계**에서 자릅니다.

### 2.2 구조 기반 청킹 규칙

문서 형식이 Markdown·HTML·PDF 어느 것이든, 자르는 단위를 문서 구조에서 가져옵니다.

1. **섹션 경계 우선** — H1/H2/H3 제목, HTML의 `<section>`·`<article>`을 먼저 경계로 씁니다. 섹션 하나가 목표 크기보다 작으면 그대로 두고, 크면 다음 단계로 쪼갭니다.
2. **표·코드 블록은 통째로** — 표는 머리행까지 같은 조각에, 코드 블록은 펜스 전체를 한 조각으로 둡니다. 목표 크기를 넘더라도 예외로 둡니다. 코드가 길면 함수·클래스 경계에서 나눕니다.
3. **크기** — 200~500 토큰을 실무 출발점으로 삼습니다. 작으면 문맥이 끊기고, 크면 한 조각에 여러 주제가 섞여 임베딩이 흐려집니다.
4. **오버랩 10~15%** — 이웃 조각 사이에 문장 단위로만 겹칩니다. 문장 중간 오버랩은 노이즈입니다.
5. **문맥 헤더 프리펜드** — 임베딩과 전문 검색 인덱스에 넣기 **전에** 문서 제목과 섹션 경로를 앞에 붙입니다. 예: `[과금 가이드 > 인보이스 > 환불] ...`. 임베딩 텍스트와 화면에 보여 줄 본문을 분리해 두면, 검색은 헤더 덕에 정확해지고 인용은 깔끔하게 유지됩니다.

| 전략 | 자르는 지점 | 크기 | 장점 | 단점 |
|---|---|---|---|---|
| 고정 크기 | 문자 수 | 고정 | 구현 쉬움 | 문맥·구조·경계 상실 |
| 재귀 분할 | 문단 → 문장 → 단어 | 상한 | 구현 보통, 경계 보존 | 표·코드·제목 구조 모름 |
| 구조 기반 | 제목·섹션·표·코드 | 200~500t | 문맥 보존, 인용 가능 | 파서·문서별 규칙 필요 |
| 문맥 헤더(LLM) | 구조 기반 + LLM 요약 | +50~100t | 검색 정확도 최대 | 색인 비용·지연, 재현성 |

### 2.3 Contextual Retrieval — 숫자와 한계

Anthropic은 2024-09-19 글에서 조각마다 문서 전체를 참고해 짧은 문맥(보통 50~100 토큰)을 생성해 앞에 붙이는 **Contextual Retrieval**을 제안했습니다. 같은 글에 따르면, 여러 도메인에서 top-20 조각 검색 실패율(1 − recall@20)을 비교했을 때 결과는 다음과 같았습니다.

- 문맥 헤더를 붙인 임베딩(Contextual Embeddings): 5.7% → 3.7% (실패율 35% 감소)
- 임베딩 + BM25에 모두 문맥을 붙임(Contextual Retrieval): 5.7% → 2.9% (49% 감소)
- 여기에 Cohere 리랭커를 더함: 5.7% → 1.9% (67% 감소)

이 숫자는 **단일 벤더가 자체 도메인(코드베이스·소설·논문 등)에서 Gemini Text 004 임베딩과 top-20 기준으로 잰 실험치**입니다. 벤치마크 약속으로 읽지 말고, 방향("문맥을 붙이면 좋아지고, 하이브리드와 리랭크가 겹겹이 더한다")의 근거로 읽어야 합니다. 비용도 계산에 넣습니다. Anthropic은 프롬프트 캐싱을 써서 800토큰 조각·8k토큰 문서 기준 문서 백만 토큰당 약 1.02달러가 들었다고 적었습니다. 색인 비용이 부담되면 **정적 문맥 헤더**(제목·섹션 경로·수정일)만으로 시작하고, 문서 수가 감당되는 범위에서 LLM 문맥 생성으로 넓히는 순서가 현실적입니다.

### 2.4 메타데이터와 권한 — 필터는 랭킹 전에

문맥에 들어가면 안 되는 문서가 들어가는 사고는 검색 품질보다 더 치명적입니다. 권한 필터(ACL)는 **랭킹을 매기기 전에** `WHERE` 절에서 걸러야 합니다. 상위 k개를 뽑은 뒤에 권한을 보면 k가 줄어들거나, 최악의 경우 통과한 문서가 0건이 됩니다. 테넌트·권한별 격리 전략은 [멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/)에서 RLS·파티셔닝까지 다룹니다.

```json
{
  "chunk_id": "billing-guide#3.2#4",
  "doc_id": "billing-guide",
  "doc_version": "2026-12-01",
  "section_path": "Billing > Invoices > Refunds",
  "lang": "ko",
  "tenant_id": "acme",
  "acl_groups": ["support", "billing"],
  "content_sha256": "9f2c...",
  "text": "환불은 결제일로부터 14일 이내에..."
}
```

- `tenant_id`와 `acl_groups`가 벡터·전문 검색 양쪽의 필터에 쓰입니다.
- `doc_version`과 `content_sha256`은 재색인 때 바뀐 조각만 갈아 끼우는 데 씁니다.
- `section_path`는 인용 표시와 문맥 헤더의 재료입니다.

## 3. pgvector 1.0 — 하이브리드 검색을 PostgreSQL 한 곳에서

### 3.1 1.0.0이 바꾼 기본값

pgvector **1.0.0**은 2026-12-08에 나왔습니다. 문서·벡터·권한 메타데이터·전문 인덱스를 한 PostgreSQL 안에 두고 싶다면 지금이 업그레이드를 검토할 시점입니다. 업그레이드 노트와 체인지로그에서 운영에 영향을 주는 항목은 다음과 같습니다.

- **HNSW 반복 인덱스 스캔(iterative index scans) 기본 활성화** — 0.8.x에서는 기본 `off`였지만 1.0의 기본값은 `strict_order`입니다. `WHERE` 필터로 결과가 모자랄 때 인덱스를 이어서 더 훑어 `LIMIT`을 채웁니다.
- **IVFFlat 기본 `probes`가 `sqrt(lists)`로 변경** — `ivfflat.probes` 기본값이 `-1`이 됐고, `-1`은 "`sqrt(lists)`를 쓰라"는 뜻입니다. 0.8.x 기본 1보다 재현율이 좋아지는 대신 느려집니다.
- **인덱스 비동기 I/O 지원** — `effective_io_concurrency`를 하드웨어에 맞게 설정하라고 문서가 권합니다.
- **인덱스 vacuum 진행률, `EXPLAIN (SETTINGS)` GUC 출력, `sparsevec`용 `vector_dims`** 추가.
- **PostgreSQL 13·14 지원 종료** — 1.0부터 PostgreSQL 15+만 지원합니다.

### 3.2 업그레이드 전에 반드시 볼 것 — 거리 필터 함정

1.0의 HNSW 반복 스캔 기본값 때문에 **거리 필터를 `WHERE`에 직접 건 쿼리**가 느려질 수 있습니다. Postgres 실행기의 현재 동작 때문인데, pgvector 업그레이드 노트는 다음 형태를 위험하다고 못 박습니다.

```sql
-- 1.0에서 느려질 수 있는 형태
SELECT id FROM items
WHERE embedding <-> '[1,2,3]' < 5
ORDER BY embedding <-> '[1,2,3]'
LIMIT 5;
```

해결책은 둘 중 하나입니다. 쿼리를 고칠 수 있으면 **구체화된 CTE(materialized CTE)** 로 안쪽에서 가까운 k개를 뽑고, 바깥에서 거리 필터를 겁니다. 쿼리를 못 고치면 데이터베이스 기본값을 끕니다.

```sql
-- 1. 안쪽에서 k개를 뽑고 바깥에서 필터 — 권장
WITH nearest_items AS MATERIALIZED (
  SELECT id, embedding <-> '[1,2,3]' AS distance
  FROM items
  ORDER BY distance
  LIMIT 5
)
SELECT id FROM nearest_items
WHERE distance < 5
ORDER BY distance;

-- 2. 쿼리를 못 고칠 때 — 이 데이터베이스만 예전 기본값으로
ALTER DATABASE appdb SET hnsw.iterative_scan = off;
```

`ALTER DATABASE ... SET`은 **새 세션부터** 적용됩니다. 커넥션 풀이 살아 있으면 풀을 재순환해야 하고, 확장 라이브러리가 로드되기 전에는 `pg_settings`에 `hnsw.*` 항목이 보이지 않으므로 확인 전에 `SELECT '[1,2,3]'::vector;` 같은 문장으로 한 번 로드합니다.

```sql
SELECT '[1,2,3]'::vector;  -- 확장 라이브러리 로드 후 확인
SELECT name, setting, boot_val
FROM pg_settings
WHERE name IN ('hnsw.iterative_scan', 'ivfflat.probes');
```

### 3.3 타입과 차원 한도

| 타입 | 인덱스 가능 차원 | 저장 크기 | 주 용도 |
|---|---|---|---|
| `vector` | 2,000 | 4×차원 + 8바이트 | 기본. 임베딩을 그대로 |
| `halfvec` | 4,000 | 2×차원 + 8바이트 | 2,000차원 초과 모델, HNSW 메모리 절감 |
| `bit` | 64,000 | 차원/8 + 8바이트 | 이진 양자화(`binary_quantize`) 후 재정렬 |
| `sparsevec` | 1,000 non-zero | 8×non-zero + 16바이트 | 희소 키워드 벡터(Splade 등) |

저장 자체는 네 타입 모두 최대 16,000차원까지 가능하지만 **인덱스**는 위 한도가 있어서, 2,000차원을 넘는 모델(예: 3,072차원)은 `halfvec`로 인덱스를 만들거나 차원을 줄이거나 subvector 인덱스를 씁니다. `NULL` 벡터와 코사인 거리의 영벡터는 인덱스에 들어가지 않는다는 점도 기억해 둡니다.

HNSW 옵션의 기본값은 다음과 같습니다.

| 옵션 | 기본값 | 의미 |
|---|---|---|
| `m` | 16 | 레이어당 최대 연결 수 |
| `ef_construction` | 64 | 그래프 구축 후보 목록 크기 |
| `hnsw.ef_search` | 40 | 쿼리 후보 목록 크기 (`SET LOCAL`로 쿼리별 조정) |
| `hnsw.max_scan_tuples` | 20,000 | 반복 스캔 시 방문 상한(근사치) |
| `hnsw.scan_mem_multiplier` | 1 | `work_mem`의 몇 배까지 쓸지 |
| `ivfflat.lists` | 100 | IVFFlat 목록 수 (인덱스 생성 시) |
| `ivfflat.probes` | -1 | `-1` = `sqrt(lists)` |

### 3.4 halfvec·이진 양자화와 인덱스 DDL

1,536차원 이상 모델을 쓰면 `vector` HNSW 인덱스는 메모리를 많이 먹습니다. `halfvec`로 인덱스만 반정밀도로 만들거나, 이진 양자화로 32배 압축한 뒤 원본 벡터로 재정렬하는 방법이 문서에 안내돼 있습니다.

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE chunks (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text        NOT NULL,
  doc_id       text        NOT NULL,
  doc_version  text        NOT NULL,
  chunk_no     int         NOT NULL,
  section_path text        NOT NULL,
  acl_groups   text[]      NOT NULL DEFAULT '{}',
  content      text        NOT NULL,
  embedding    halfvec(1536) NOT NULL,
  tsv          tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED
);

-- 벡터: halfvec HNSW. halfvec_l2_ops / halfvec_ip_ops / halfvec_cosine_ops
CREATE INDEX CONCURRENTLY chunks_embedding_hnsw
  ON chunks USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 전문 검색: GIN
CREATE INDEX CONCURRENTLY chunks_tsv_gin ON chunks USING gin (tsv);

-- 필터 컬럼: 테넌트는 B-Tree, 권한 배열은 GIN으로 먼저 좁힌다
CREATE INDEX CONCURRENTLY chunks_tenant_btree ON chunks (tenant_id);
CREATE INDEX CONCURRENTLY chunks_acl_gin ON chunks USING gin (acl_groups);

-- 이진 양자화 인덱스 (표현식 인덱스) — Hamming 거리 후 원본으로 재정렬
CREATE INDEX CONCURRENTLY chunks_embedding_bq
  ON chunks USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);
```

이진 양자화를 쓸 때는 후보를 넉넉히 뽑아 원본 벡터로 다시 줄 세웁니다.

```sql
SELECT c.id, c.section_path
FROM (
  SELECT id
  FROM chunks
  WHERE tenant_id = 'acme'
  ORDER BY binary_quantize(embedding)::bit(1536) <~> binary_quantize($1::halfvec(1536))
  LIMIT 100
) candidates
JOIN chunks c ON c.id = candidates.id
ORDER BY c.embedding <=> $1::halfvec(1536)
LIMIT 10;
```

주의할 점 하나. `tsv`에 `'simple'` 설정을 쓰면 형태소 분석이 없어서 한국어 조사·복합어가 붙은 질의에 약합니다. PostgreSQL 안에서 끝내려면 `pg_bigm`·트라이그램(`pg_trgm`) 같은 별도 확장을 검토하고, 한국어 형태소 품질이 중요하면 [Elasticsearch 실무 설계](/posts/elasticsearch-production-design/)의 Nori처럼 전용 분석기를 가진 엔진과 나누는 선택도 있습니다. 인덱스 종류별 특성과 `EXPLAIN (ANALYZE, BUFFERS)` 읽는 법은 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)에 정리해 두었습니다.

### 3.5 PostgreSQL 안에서 RRF 하이브리드 검색

벡터 검색 상위 50개와 전문 검색 상위 50개를 한 SQL에서 각각 뽑고, RRF(`1 / (60 + rank)`)로 합칩니다. 테넌트·권한 필터는 **두 검색 모두의 안쪽 `WHERE`** 에 들어갑니다.

```sql
WITH params AS (
  SELECT $1::halfvec(1536)                          AS query_vec,
         websearch_to_tsquery('simple', $2)         AS query_ts,
         $3::text                                   AS tenant,
         $4::text[]                                 AS acl
),
vec AS (
  SELECT c.id,
         row_number() OVER (ORDER BY c.embedding <=> p.query_vec) AS rank
  FROM chunks c CROSS JOIN params p
  WHERE c.tenant_id = p.tenant
    AND c.acl_groups && p.acl
  ORDER BY c.embedding <=> p.query_vec
  LIMIT 50
),
lex AS (
  SELECT c.id,
         row_number() OVER (ORDER BY ts_rank_cd(c.tsv, p.query_ts) DESC) AS rank
  FROM chunks c CROSS JOIN params p
  WHERE c.tenant_id = p.tenant
    AND c.acl_groups && p.acl
    AND c.tsv @@ p.query_ts
  ORDER BY ts_rank_cd(c.tsv, p.query_ts) DESC
  LIMIT 50
),
fused AS (
  SELECT id, SUM(1.0 / (60 + rank)) AS rrf_score
  FROM (
    SELECT id, rank FROM vec
    UNION ALL
    SELECT id, rank FROM lex
  ) lists
  GROUP BY id
)
SELECT f.id, c.section_path, c.content, f.rrf_score
FROM fused f
JOIN chunks c ON c.id = f.id
ORDER BY f.rrf_score DESC, f.id
LIMIT 30;
```

이 쿼리의 반환 30개가 리랭커로 넘어가는 후보입니다. 벡터 검색만으로도 상위 30개에 같은 문서가 여러 조각으로 올라올 수 있으므로, 융합 뒤에 `doc_id`로 중복을 줄이거나 조각별 최고 순위만 남기는 규칙을 두면 리랭커 예산을 절약할 수 있습니다. `EXPLAIN (ANALYZE, BUFFERS)`로 두 CTE가 각각 HNSW·GIN 인덱스를 타는지 반드시 확인합니다. 한쪽이 `Seq Scan`으로 떨어지면 하이브리드 검색이 아니라 전체 스캔이 됩니다.

## 4. RRF와 리랭킹 — 순위를 합치는 법, 다시 줄 세우기

### 4.1 RRF는 점수가 아니라 순위를 합친다

**Reciprocal Rank Fusion(RRF)** 은 Cormack, Clarke, Büttcher가 SIGIR 2009에서 제안한 순위 융합 방법입니다. 문서 d의 점수는 각 결과 목록에서의 순위를 `1 / (k + rank)`로 바꿔 더한 값입니다.

```text
RRF(d) = Σ_i  1 / (k + rank_i(d))        (rank는 1부터, k = 60)
```

- **점수 스케일 정규화가 필요 없습니다** — BM25 점수는 질의·문서에 따라 제각각이고 코사인 유사도는 0~1 근처에 몰립니다. 두 점수를 그대로 더하면 한쪽이 다른 쪽을 삼킵니다.
- **k가 클수록 하위 순위의 영향이 커집니다** — 60은 논문이 쓴 값이고 Elasticsearch의 `rrf` retriever도 `rank_constant` 기본값이 60입니다.
- **RRF 점수는 절대값이 아닙니다** — `min_score`처럼 임계값으로 잘라 쓰면 안 됩니다. 순위만 의미가 있습니다.

Elasticsearch의 `rrf` retriever와 이 글의 SQL CTE를 비교하면 이렇습니다.

| 항목 | Elasticsearch `rrf` retriever | PostgreSQL + pgvector SQL CTE |
|---|---|---|
| 점수식 | `1 / (rank_constant + rank)`, 기본 60 | `SUM(1.0 / (60 + rank))` |
| 후보 범위 | `rank_window_size`(기본=`size`) | 각 CTE의 `LIMIT` |
| 자식 검색 | `standard`·`knn` 등 최소 2개 | 임의의 SQL(벡터·FTS·`ILIKE`) |
| 필터·권한 | 검색 요청 안의 필터 | 모든 CTE의 `WHERE` |
| 페이지네이션 | `from` + 고정 `rank_window_size` | 바깥 `ORDER BY ... LIMIT/OFFSET` 또는 커서 |
| 장점 | 분석기·스케일 아웃 | 한 저장소의 ACID·조인·RLS |

Elasticsearch 쪽 동작과 제약(`sort`·`scroll` 미지원, PIT을 밖에서 주지 않는 이유)은 [Elasticsearch 실무 설계](/posts/elasticsearch-production-design/) 5절에 자세히 적어 두었습니다.

### 4.2 크로스 인코더 리랭커 — 30~100개를 5~10개로 줄이기

RRF까지 나온 30개는 어휘 검색과 의미 검색이 각각 보는 관련도가 섞인 후보입니다. **크로스 인코더(cross-encoder)** 리랭커는 질의와 조각을 **동시에** 인코딩해 둘 사이의 관련도를 직접 점수로 매깁니다. bi-encoder 임베딩이 질의와 문서를 각각 인코딩해 코사인을 구하는 것과 달리 토큰 단위 상호작용을 보므로 정확하지만, 후보마다 모델을 돌려야 해 느리고 비쌉니다. 그래서 두 단계로 씁니다.

1. bi-encoder(벡터)와 BM25(키워드)로 후보 30~100개를 뽑습니다.
2. 크로스 인코더로 후보 전부에 `(질의, 조각)` 점수를 매겨 재정렬하고, **상위 5~10개만** LLM에 넘깁니다.
3. 최고 점수가 **최소 임계값 미만이면 문맥을 비워** LLM이 아는 척하지 않게 "찾지 못함"을 반환합니다.

```mermaid
sequenceDiagram
  participant U as 사용자
  participant A as RAG Advisor
  participant R as 질의 재작성기
  participant S as 하이브리드 검색 (pgvector + GIN)
  participant X as 크로스 인코더 리랭커
  participant L as LLM
  U->>A: 질문
  A->>R: 후속 질문을 독립 질의로 재작성
  R-->>A: 정규화된 질의
  A->>S: 벡터 top 50 + 키워드 top 50
  S-->>A: 두 순위 목록
  A->>A: RRF 융합 k=60
  A->>X: 상위 30 후보와 질의
  X-->>A: 재정렬 점수 상위 5~10개
  A->>L: 문맥과 질문, 출처 인용 지시
  L-->>U: 답변과 인용
```

리랭크는 지연(p95)과 정확도의 트레이드오프입니다. 후보 수를 30·50·100으로 바꿔 가며 p95 지연과 `nDCG@k`를 함께 재고, 리랭커 타임아웃이 나면 리랭크를 건너뛰고 RRF 순서로 내려가는 폴백을 둡니다. 타임아웃 예산 설계는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)의 계층별 예산을 그대로 적용합니다. Anthropic 실험에서도 리랭커는 top-150 후보를 top-20으로 줄이는 데 썼고, 리랭크할 후보가 많을수록 정확도와 지연이 함께 올라간다고 적었습니다.

| 방식 | 정규화 | 튜닝 | 지연 | 적합한 경우 |
|---|---|---|---|---|
| 가중 점수 합 | 필요(스케일 맞춤) | 가중치·정규화 방식 | 낮음 | 한 종류 점수만 쓰고 분포가 안정적일 때 |
| RRF | 불필요 | `k`(보통 60 고정) | 낮음 | 이종 검색기 2개 이상, 튜닝 여유 없을 때 |
| 크로스 인코더 리랭크 | 점수 자체가 관련도 | 후보 수·임계값 | 중~높음 | 정확도가 중요하고 후보가 100 이하일 때 |

## 5. Spring AI 2.1 — QuestionAnswerAdvisor와 RetrievalAugmentationAdvisor

### 5.1 두 갈래: 간단한 Advisor와 모듈형 Advisor

Spring AI **2.1.1**은 2026-12-17에 나왔습니다(2.1.0은 2026-11-20, 2.0.x 계열은 같은 날 2.0.4). RAG를 붙이는 방법은 두 갈래입니다.

| 구분 | `QuestionAnswerAdvisor` | `RetrievalAugmentationAdvisor` |
|---|---|---|
| 의존성 | `spring-ai-vector-store-advisor` | `spring-ai-rag` |
| 검색 | `VectorStore` 유사도 검색 한 번 | `DocumentRetriever`(여러 검색기 조합 가능) |
| 질의 변형 | 없음 | `QueryTransformer`·`QueryExpander` |
| 후처리 | 없음(리랭크·중복 제거 불가) | `DocumentPostProcessor`·`DocumentJoiner` |
| 빈 문맥 처리 | 기본 프롬프트 | `ContextualQueryAugmenter`(`allowEmptyContext` 기본 `false`) |
| 응답 메타데이터 | `qa_retrieved_documents` | `rag_document_context` |
| 적합한 경우 | 프로토타입, 단순 문서 QA | 하이브리드·리랭크·멀티테넌트 필터 |

둘 다 `SearchRequest`의 `FILTER_EXPRESSION`을 런타임에 받습니다. 키 이름이 다르니 주의합니다 — `QuestionAnswerAdvisor.FILTER_EXPRESSION`은 `"qa_filter_expression"`, `VectorStoreDocumentRetriever.FILTER_EXPRESSION`은 `"vector_store_filter_expression"`입니다. `QuestionAnswerAdvisor`의 기본 프롬프트 템플릿은 `query`와 `question_answer_context` 두 자리표시자를 쓰고, 바꾸려면 `.promptTemplate()`으로 넘깁니다(2.1에서 `userTextAdvise()`는 제거됐습니다).

### 5.2 Advisor 순서 함정 — 도구 호출 루프 안에서 검색이 반복된다

두 RAG Advisor의 기본 order는 모두 **0**입니다. 그런데 `ToolCallingAdvisor`의 `DEFAULT_ORDER`는 `Ordered.HIGHEST_PRECEDENCE + 300`이라서, 기본값에서는 RAG Advisor가 도구 호출 루프 **안쪽**에 놓입니다. 모델이 도구를 부를 때마다 루프가 Advisor 체인을 다시 통과하므로, **라운드마다 벡터 검색이 다시 돌고 사용자 메시지에 문맥이 다시 붙습니다**. 도구 호출이 없으면 한 번만 돌지만, 도구를 쓰는 RAG라면 검색 횟수·비용·지연이 라운드 수만큼 곱해집니다.

```mermaid
flowchart TD
  P["ChatClient.prompt()"] --> O["세션 턴 Advisor (HIGHEST_PRECEDENCE + 200)"]
  O --> R["RAG Advisor (order = ToolCallingAdvisor.DEFAULT_ORDER - 50)"]
  R --> T["ToolCallingAdvisor (HIGHEST_PRECEDENCE + 300)"]
  T --> M["SessionMemoryAdvisor (HIGHEST_PRECEDENCE + 1000)"]
  M --> C["ChatModel 호출"]
  C -.->|"도구 호출이 있으면 루프"| T
```

한 요청에 한 번만 검색하려면 `ToolCallingAdvisor.DEFAULT_ORDER`보다 낮은 order를 줍니다.

```java
var retrievalAugmentationAdvisor = RetrievalAugmentationAdvisor.builder()
        .documentRetriever(vectorStoreDocumentRetriever)
        .order(ToolCallingAdvisor.DEFAULT_ORDER - 50)
        .build();
```

이렇게 하면 RAG Advisor가 도구 루프 바깥에서 한 번만 검색해 사용자 메시지를 증강하고, 안쪽의 도구 호출과 메모리 Advisor(`HIGHEST_PRECEDENCE + 1000`)가 증강된 메시지를 보게 됩니다. Advisor 순서 일반론(`SessionTurnAdvisor`·`SessionMemoryAdvisor` 포함)은 [Spring AI 2.1 실전 가이드](/posts/spring-ai-guide/)의 "Advisor: 순서가 곧 동작" 절과 이어집니다.

### 5.3 모듈형 RAG 구성 — 질의 재작성부터 문맥 조립까지

`RetrievalAugmentationAdvisor`의 실행 순서는 다음과 같습니다.

1. **`QueryTransformer`** — 대화 이력을 가진 후속 질문("그럼 환불은?")을 독립 질의로 재작성합니다. `RewriteQueryTransformer`가 `ChatClient.Builder`로 모델을 부릅니다.
2. **`QueryExpander`** — 선택. `MultiQueryExpander`는 질의를 여러 개로 늘려 병렬 검색합니다. 기본 `numberOfQueries`는 3, `includeOriginal`은 `true`입니다. 기본 `TaskExecutor`는 core 4·max 16 스레드의 `ThreadPoolTaskExecutor`이고 호출 스레드의 관찰성 컨텍스트를 전파합니다.
3. **`DocumentRetriever`** — `VectorStoreDocumentRetriever`가 `VectorStore`를 검색합니다. 하이브리드 검색을 쓰려면 pgvector SQL을 감싼 커스텀 `DocumentRetriever`를 만들어 `RetrievalAugmentationAdvisor`에 넘깁니다.
4. **`DocumentJoiner`** — 기본은 `ConcatenationDocumentJoiner`로 중복을 제거하고 점수 순으로 정렬합니다.
5. **`DocumentPostProcessor`** — `BiFunction<Query, List<Document>, List<Document>>`입니다. **여기가 리랭킹·중복 제거·압축 확장점**입니다.
6. **`QueryAugmenter`** — `ContextualQueryAugmenter`가 문맥과 질문을 합칩니다. `allowEmptyContext` 기본값은 `false`라서 문맥이 비면 모델에게 답하지 말라고 지시하는 템플릿으로 전환됩니다.

```java
@Bean
Advisor ragAdvisor(VectorStore vectorStore,
                   ChatClient.Builder chatClientBuilder,
                   Reranker reranker) {
    return RetrievalAugmentationAdvisor.builder()
            .queryTransformers(RewriteQueryTransformer.builder()
                    .chatClientBuilder(chatClientBuilder.build().mutate())
                    .build())
            .documentRetriever(VectorStoreDocumentRetriever.builder()
                    .vectorStore(vectorStore)
                    .topK(30)
                    .similarityThreshold(0.3)
                    .build())
            .documentPostProcessors(new RerankPostProcessor(reranker, 0.35, 8))
            .queryAugmenter(ContextualQueryAugmenter.builder()
                    .allowEmptyContext(false)
                    .build())
            .order(ToolCallingAdvisor.DEFAULT_ORDER - 50)
            .build();
}

record RerankPostProcessor(Reranker reranker, double minScore, int topN)
        implements DocumentPostProcessor {

    @Override
    public List<Document> process(Query query, List<Document> documents) {
        return reranker.rerank(query.text(), documents).stream()
                .filter(s -> s.score() >= minScore)
                .sorted(Comparator.comparingDouble(ScoredDocument::score).reversed())
                .limit(topN)
                .map(ScoredDocument::document)
                .toList();   // 비면 allowEmptyContext=false 경로로 넘어간다
    }
}
```

요청마다 테넌트·권한 필터를 넣고, 응답 메타데이터에서 실제로 쓴 문맥을 꺼내 인용과 관찰성에 씁니다.

```java
ChatResponse response = chatClient.prompt()
        .advisors(a -> a.param(VectorStoreDocumentRetriever.FILTER_EXPRESSION,
                "tenant_id == 'acme' && acl_groups.contains('billing')"))
        .user(question)
        .call()
        .chatResponse();

@SuppressWarnings("unchecked")
List<Document> used = (List<Document>) response.metadata()
        .get(RetrievalAugmentationAdvisor.DOCUMENT_CONTEXT);
```

`rag_document_context`는 조인과 후처리까지 끝난 목록이고, `QuestionAnswerAdvisor`의 `qa_retrieved_documents`는 벡터 스토어 검색 결과 그대로입니다. 4장의 리랭커처럼 점수 필터를 거친 결과를 인용 표시에 쓰려면 `RetrievalAugmentationAdvisor` 쪽 메타데이터를 봐야 합니다. 이 메타데이터를 구조화 로그와 트레이스 속성으로 남기는 방법은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)와 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)를 참고하세요.

## 6. 평가와 운영 — 회귀를 막는 골든 데이터셋

### 6.1 검색 평가와 생성 평가를 나눈다

RAG 평가에서 가장 흔한 실수는 "답변이 맞았나" 하나만 보는 것입니다. 그러면 틀렸을 때 원인이 검색인지 생성인지 알 수 없습니다. 두 층으로 나눠 잽니다.

| 층 | 지표 | 무슨 뜻인가 | 낮을 때의 처방 |
|---|---|---|---|
| 검색 | `Recall@k` | 정답 문서가 상위 k 안에 있나 | 청킹·임베딩·검색기 변경 |
| 검색 | `Context precision` | 가져온 문맥 중 관련 있는 비율 | 필터·임계값·리랭크 |
| 검색 | `MRR` | 첫 정답의 역순위 평균 | 순위 융합·리랭커 |
| 랭킹 | `nDCG@k` | 관련도 순으로 잘 정렬됐나 | RRF `k`·리랭커·후보 수 |
| 생성 | `Faithfulness` | 답변의 주장이 문맥에 근거하나 | 프롬프트·문맥 크기·모델 |
| 생성 | `Answer relevance` | 질문에 맞는 답인가 | 질의 재작성·프롬프트 |

### 6.2 골든 데이터셋 100~300문항

실무 질문 **100~300개**에 정답 문서 ID와 기대 답변의 핵심 사실을 붙여 골든 데이터셋을 만듭니다. 질문은 실제 로그·고객 문의에서 뽑고, 정답 문서가 없는 "답할 수 없는 질문"도 일부러 10~20% 섞습니다. 그래야 `allowEmptyContext=false` 경로와 리랭커 임계값이 "찾지 못함"을 제대로 내는지 검증할 수 있습니다.

```mermaid
flowchart TD
  A["골든셋 100~300문항 (질문 + 정답 문서 ID + 핵심 사실)"] --> B["파이프라인 실행 (검색·융합·리랭크·생성)"]
  B --> C{"Recall@k가 기준 미만?"}
  C -->|"예"| D["검색 실패: 청킹·임베딩·인덱스·필터 점검"]
  C -->|"아니오"| E{"nDCG@k·Context precision이 낮나?"}
  E -->|"예"| F["랭킹 실패: RRF k·리랭커·후보 수 조정"]
  E -->|"아니오"| G{"Faithfulness가 낮나?"}
  G -->|"예"| H["생성 실패: 프롬프트·문맥 크기·모델"]
  G -->|"아니오"| I["통과 — 변경을 머지"]
```

### 6.3 변경마다 회귀 검증

청킹 크기, 문맥 헤더, 임베딩 모델, `hnsw.ef_search`, RRF `k`, 리랭커 모델과 임계값, Advisor 순서, 프롬프트 — 어느 하나를 바꿀 때마다 같은 골든셋으로 지표를 다시 뽑아 이전 값과 비교합니다. 지표와 함께 **p95 지연과 문맥 토큰 수**도 같이 남깁니다. 정확도가 올랐는데 지연이 두 배가 됐다면 운영에서는 다른 결정이 됩니다. 테스트 컨테이너에 pgvector 이미지를 띄워 인덱스 DDL과 RRF 쿼리를 통합 테스트로 고정하는 방법은 [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/)을 참고하세요.

### 6.4 pgvector 운영 점검

- **근사 검색과 정확 검색을 비교한다** — `BEGIN; SET LOCAL enable_indexscan = off;`로 정확 검색 결과를 뽑아 근사 검색의 recall을 주기적으로 측정합니다.
- **실행 계획을 본다** — `EXPLAIN (ANALYZE, BUFFERS)`로 두 CTE가 각각 HNSW·GIN을 타는지, `Rows Removed by Filter`가 비정상적으로 크지 않은지 확인합니다. 1.0은 `EXPLAIN (SETTINGS)`로 `hnsw.iterative_scan`·`hnsw.ef_search` 같은 설정이 계획에 실리는지 보여 줍니다.
- **HNSW vacuum은 오래 걸린다** — 문서는 `REINDEX INDEX CONCURRENTLY index_name; VACUUM table_name;` 순서를 권합니다. 1.0부터는 `SET client_min_messages = DEBUG; VACUUM table_name;`으로 vacuum 진행률을 볼 수 있습니다.
- **인덱스 크기와 작업 집합** — `pg_relation_size`로 인덱스 크기를 보고, `halfvec`·이진 양자화로 메모리에 들어오게 합니다. `maintenance_work_mem`은 HNSW 빌드 때 그래프가 들어갈 만큼 주되 서버 메모리를 넘기지 않습니다.
- **오래된 조각 정리** — 문서 버전이 바뀌면 `doc_id` 단위로 지우고 새 버전을 넣습니다. 대량 삭제·재색인 뒤에는 vacuum과 `REINDEX INDEX CONCURRENTLY`를 계획에 넣습니다. 파티셔닝·보관 주기는 [PostgreSQL 파티셔닝과 데이터 보관 실무 설계](/posts/postgresql-partitioning-retention-design/)와 이어집니다.
- **비동기 작업은 가상 스레드와 함께** — 리랭커·임베딩 호출을 병렬로 보낼 때는 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)의 커넥션 풀·세마포어 배압을 함께 봅니다.

### 6.5 도입 전 체크리스트

- [ ] 문서 지식이 200K 토큰 이하라면 통째로 넣는 대안부터 검토했다.
- [ ] 청킹이 **구조 경계**(제목·표·코드)에서 자르고, 200~500 토큰·10~15% 오버랩으로 맞췄는가.
- [ ] 임베딩·전문 검색 인덱스에 **문맥 헤더**를 프리펜드했는가.
- [ ] 청크 메타데이터에 `tenant_id`·`acl_groups`·`doc_version`이 있고, **권한 필터가 랭킹 전 `WHERE`** 에 걸리는가.
- [ ] pgvector 1.0 업그레이드 전에 거리 필터 쿼리를 `MATERIALIZED` CTE로 고치거나 `hnsw.iterative_scan = off`를 설정했는가.
- [ ] `ivfflat.probes` 기본이 `sqrt(lists)`로 바뀐 것을 인지하고 있는가.
- [ ] 벡터·전문 검색을 RRF(`k=60`)로 합치고, 리랭커로 상위 5~10개만 남기는가.
- [ ] 리랭커 최소 점수 미만이면 문맥을 비우고 "찾지 못함"을 반환하는가.
- [ ] `ToolCallingAdvisor`와 함께 쓸 때 RAG Advisor order를 `ToolCallingAdvisor.DEFAULT_ORDER - 50`처럼 낮춰 1회만 검색하는가.
- [ ] 응답 메타데이터(`rag_document_context` 또는 `qa_retrieved_documents`)를 인용과 로그에 남기는가.
- [ ] 골든셋 100~300문항으로 `Recall@k`·`nDCG@k`·`Faithfulness`를 변경마다 측정하는가.
- [ ] p95 지연과 문맥 토큰 수를 정확도와 함께 기록하는가.

RAG 운영의 사고는 대부분 LLM이 아니라 검색 레이어에서 시작됩니다. 문서를 구조대로 자르고 문맥을 붙이고, 권한을 랭킹 전에 거르고, 벡터와 키워드를 RRF로 합치고, 리랭커로 줄이고, Advisor 순서를 바로잡고, 골든셋으로 확인하는 것 — 이 일곱 가지가 갖춰지면 모델을 바꾸는 일은 마지막 튜닝이 됩니다.

함께 보면 좋은 글: [Spring AI 2.1 실전 가이드](/posts/spring-ai-guide/), [Elasticsearch 실무 설계](/posts/elasticsearch-production-design/), [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/), [PostgreSQL 파티셔닝과 데이터 보관 실무 설계](/posts/postgresql-partitioning-retention-design/), [멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/), [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/), [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/), [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/).
