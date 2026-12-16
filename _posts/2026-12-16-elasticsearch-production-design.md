---
layout: post
title: "Elasticsearch 실무 설계 — Nori 한국어 분석부터 search_after·PIT, 무중단 Reindex, 하이브리드 RRF까지"
summary: "상담 검색에서 '비급여'를 찾았는데 '급여'만 나왔습니다. 동적 매핑의 256자 함정과 Nori XPN, search_after·PIT 딥 페이징, 무중단 Reindex·Alias 전환, RRF 하이브리드까지 정리합니다."
image: /img/og/elasticsearch-production-design.png
image_alt: "Elasticsearch 실무 설계 — Nori 한국어 분석부터 search_after·PIT, 무중단 Reindex, 하이브리드 RRF까지"
category: 개발
lang: ko
ref: elasticsearch-production-design
---

<dl class="facts">
  <div><dt>최대 결과 창</dt><dd>10,000</dd></div>
  <div><dt>nori 분해 기본</dt><dd>discard</dd></div>
  <div><dt>refresh 기본</dt><dd>1s</dd></div>
  <div><dt>RRF rank_constant</dt><dd>60</dd></div>
</dl>

## “비급여를 검색했는데 급여만 나옵니다”

보험 상담 검색에 `비급여`를 넣었더니 `급여` 문서만 올라옵니다. 색인도 잘 됐고, 쿼리도 틀리지 않았습니다. 범인은 분석기입니다. Elasticsearch의 한국어 기본 분석기 `nori`는 `비급여`를 `비`(체언 접두사, XPN) + `급여`(일반 명사)로 나눈 뒤, 기본 `nori_part_of_speech` 설정이 `XPN`을 제거합니다. 결과는 `급여` 하나. 의미가 정확히 뒤집힌 채로 색인되고 검색됩니다.

이건 제가 추측한 함정이 아니라 **공식 문서에 경고로 실려 있는 동작**입니다(2026-06 `elastic/elasticsearch#151157`로 문서화, `#151094`에서 제기). 문서가 “기본 `stoptags`에 `XPN`이 포함되어 있고, `비급여`는 `급여`로 분석된다”고 직접 적어 둡니다.

한국어 검색을 운영에 올리면 비슷한 종류의 사고가 네 지점에서 납니다.

1. **매핑** — 동적 매핑이 문자열을 `text` + `.keyword(ignore_above: 256)`으로 만들고, 256자를 넘는 값은 정확 일치·정렬·집계에서 조용히 빠집니다. JSON 로그를 그대로 넣으면 1000개 필드 한도에 걸려 색인이 거부되기도 합니다.
2. **분석기** — 위의 `XPN` 함정, 복합명사 분해 모드, 사용자 사전.
3. **페이지네이션** — 501페이지부터 `Result window is too large`. `index.max_result_window` 기본값이 10,000입니다.
4. **전환** — 매핑은 나중에 바꿀 수 없어 재색인이 필요하고, 그동안 검색이 비면 안 됩니다.

그리고 요즘은 여기에 **하이브리드 검색**(BM25 + 벡터)이 붙습니다. 이 글은 그 다섯 가지를 운영 기준으로 정리합니다. 버전 기준은 2026-12-16 현재 최신인 **Elasticsearch 9.6.0**(2026-12-07 릴리스)이고, 9.4는 같은 날 지원이 종료됐습니다.

## 1. 매핑 — 동적 매핑이 조용히 만드는 것

### 1.1 문자열은 `text` + `.keyword`가 된다

`dynamic`이 기본값(`true`)이면 처음 보는 필드는 문서 모양을 보고 타입이 정해집니다.

| JSON 값 | 동적 매핑 결과 (`dynamic: true`) | `dynamic: runtime` |
|---|---|---|
| `null` | 필드 추가 안 함 | 필드 추가 안 함 |
| `true` / `false` | `boolean` | `boolean` |
| 숫자 | `long` / `float` | `long` / `double` |
| 객체 | `object` | 필드 추가 안 함 |
| 날짜로 감지되는 문자열 | `date` | `date` |
| 날짜·숫자 감지에 걸리지 않는 문자열 | **`text` + `.keyword` 서브필드** | `keyword` |

여기서 중요한 건 마지막 줄입니다. 전문 검색용 `text`와 정확 일치용 `.keyword`가 같이 생기는데, 이 `.keyword` 서브필드에는 **`ignore_above: 256`이 자동으로 붙습니다**. 문서 표현 그대로 “256자를 넘는 값은 전문 검색에만 남고 `.keyword` 서브필드에는 값이 없어서, `_search`에서 정확 일치에 쓸 수 없다”는 뜻입니다.

```json
PUT products/_doc/1
{ "sku": "A-1024", "memo": "고객 요청으로 포장을 두 겹으로 변경 ...(300자)" }
```

`memo.keyword`로 `term` 쿼리를 걸면 300자 문서는 **에러 없이 그냥 안 나옵니다**. 집계에서도 빠지고, 정렬도 되지 않습니다. “짧은 값은 되는데 긴 값만 안 잡힌다”면 이 256자를 먼저 의심하세요.

날짜 감지도 조용합니다. `date_detection`이 기본 `true`라서 `"2026/12/16"` 같은 문자열은 `date`가 됩니다. 반대로 `numeric_detection`은 기본 `false`라 `"1"`은 `text`로 들어갑니다. 외부 JSON을 그대로 받는 인덱스라면 `date_detection: false`를 명시하는 편이 예측 가능합니다.

### 1.2 `keyword`의 진짜 한도는 Lucene 32766바이트

`keyword` 필드는 기본값이 “무제한”처럼 보이지만 아닙니다.

| 인덱스 종류 | `ignore_above` 기본값 | 효과 |
|---|---|---|
| 표준 인덱스 | `2147483647` (사실상 무제한) | 값이 Lucene 용어 한도 **32766바이트**를 넘으면 **문서 전체가 거부** |
| `logsdb` 인덱스 | `8191` | 8191자 초과 값은 색인에서 빠지고 `_source`에는 남음 |
| 동적 매핑의 문자열 | `text` + `.keyword`(`ignore_above: 256`) | 256자 초과 값은 `.keyword`에 없음 |

`ignore_above`는 **글자 수**로 세는데 Lucene은 **바이트**로 셉니다. UTF-8에서 한 글자는 최대 4바이트라, 안전한 상한이 `32766 / 4 = 8191`입니다. 공식 문서도 “문서 거부 위험을 없애려면 `8191` 이하로 두라”고 권합니다. 한글·이모지가 섞이는 필드에서 무제한 `keyword`를 두는 건 배치 하나가 인덱스 전체를 멈출 수 있는 설정입니다.

`logsdb` 인덱스 모드는 이 값을 인덱스 수준(`index.mapping.ignore_above`)에서 8191로 깔아 두고, `ignore_malformed`도 `true`로 켭니다. 필드별 `ignore_above`가 있으면 그쪽이 우선합니다.

### 1.3 매핑 폭발 — 필드 1000개

`index.mapping.total_fields.limit` 기본값은 **1000**입니다. 필드와 객체 매핑, 별칭, 런타임 필드가 모두 세어지고, **서브필드도 하나씩** 셉니다. `host.os.name`은 `host`, `host.os`, `host.os.name` 세 개로 계산됩니다. 그래서 `text` + `.keyword`는 필드 두 개입니다.

로그·이벤트 JSON을 그대로 넣다가 아래 에러를 만나면 매핑이 터진 것입니다.

```text
Limit of total fields [1000] has been exceeded while adding new fields [3]
```

대응은 세 가지입니다.

- `index.mapping.total_fields.ignore_dynamic_beyond_limit: true` — 한도를 넘는 동적 필드를 매핑에 추가하지 않고 `_ignored`로 보냅니다. 색인은 계속됩니다. `logsdb`/`logsdb_columnar` 모드에서는 기본 `true`, 그 외에는 기본 `false`입니다.
- `flattened` 타입 — 키가 임의로 늘어나는 객체 하나를 필드 하나로 저장합니다.
- `subobjects: false` — 점 표기 이름을 중간 객체 없이 그대로 저장해 매퍼 수를 줄입니다(위 예시가 3개에서 1개로).

### 1.4 운영은 `dynamic: strict` + 템플릿

운영 인덱스에서 동적 매핑을 그냥 믿는 건, 스키마를 문서 작성자에게 맡기는 것과 같습니다. 인덱스 템플릿으로 미리 고정하세요.

```json
PUT _index_template/products
{
  "index_patterns": ["products-*"],
  "template": {
    "settings": { "number_of_shards": 3, "number_of_replicas": 1 },
    "mappings": {
      "dynamic": "strict",
      "properties": {
        "sku":        { "type": "keyword" },
        "name":       { "type": "text", "fields": { "keyword": { "type": "keyword", "ignore_above": 256 } } },
        "name_ko":    { "type": "text", "analyzer": "nori" },
        "memo":       { "type": "text", "analyzer": "nori" },
        "memo_raw":   { "type": "keyword", "ignore_above": 8191 },
        "price":      { "type": "long" },
        "updated_at": { "type": "date" }
      }
    }
  }
}
```

`dynamic: strict`는 매핑에 없는 필드가 오면 문서를 **거부**합니다(`strict_dynamic_mapping_exception`). 장애가 아니라 설계 누락을 빨리 알려 주는 장치로 쓰는 편이 낫습니다. `text` 필드에 `nori` 분석기를 붙이는 부분은 2장에서 이어집니다.

```mermaid
flowchart TD
  A["문서 색인"] --> B{"필드가 이미<br/>매핑에 있나?"}
  B -->|"있음"| C["매핑대로 색인"]
  B -->|"없음"| D{"dynamic 설정"}
  D -->|"true · runtime"| E["매핑 자동 추가<br/>문자열이면 text + .keyword<br/>ignore_above 256"]
  D -->|"false"| F["필드는 버리고 _ignored에 기록"]
  D -->|"strict"| G["문서 거부<br/>strict_dynamic_mapping_<br/>exception"]
  E --> H["256자 초과 값은 .keyword에 없음<br/>정확 일치 · 정렬 · 집계에서 빠짐"]
```

## 2. Nori — 한국어 분석의 기본값과 함정

### 2.1 `nori` 분석기는 네 부품으로 되어 있다

`nori` 분석기는 아래 순서로 동작합니다.

- `nori_tokenizer` — mecab-ko-dic 사전으로 형태소 분해
- `nori_part_of_speech` — 품사 태그로 토큰 제거(`stoptags`)
- `nori_readingform` — 한자를 한글로 변환
- `lowercase` — 소문자화

```json
PUT products/_settings
{
  "analysis": {
    "analyzer": {
      "nori": { "type": "nori", "decompound_mode": "mixed", "stoptags": ["IC","MAG","MAJ","MM","SP","SSC","SSO","SC","SE","XSA","XSN","XSV","UNA","NA","VSV"] }
    }
  }
}
```

색인 전에 반드시 `_analyze`로 실제 토큰을 눈으로 확인하세요. 이 한 번의 호출이 아래 함정 대부분을 미리 잡습니다.

```json
GET products/_analyze
{ "analyzer": "nori", "text": "비급여 가곡역" }
```

### 2.2 `decompound_mode` — 복합명사를 어떻게 다룰까

| 값 | 동작 | `가곡역` |
|---|---|---|
| `none` | 분해하지 않음 | `가곡역` |
| `discard` (**기본**) | 분해하고 원형은 버림 | `가곡`, `역` |
| `mixed` | 분해하고 **원형도 유지** | `가곡역`, `가곡`, `역` |

`discard`가 기본이라는 점이 실무에서 자주 걸립니다. “가곡역”으로 검색하면 잡히지만, 색인에 `가곡역`이라는 토큰 자체는 없습니다. 정확히 `가곡역`만 매칭하고 싶다면 `.keyword`나 별도 필드가 필요합니다.

`mixed`는 원형 토큰이 **두 위치를 차지합니다**(`positionLength: 2`). 구문 검색·하이라이트·`position` 기반 집계에서 위치 계산이 달라지므로, 켜기 전에 같은 코퍼스로 결과를 비교하세요.

### 2.3 사용자 사전 — `user_dictionary`와 `user_dictionary_rules`

사전 파일 형식은 `<token> [<token 1> ... <token n>]`입니다. 첫 토큰은 필수인 등록어, 뒤에는 원하는 분해 결과를 적습니다.

```text
c++
C쁠쁠
세종
세종시 세종 시
```

이렇게 등록하면 `세종시`가 `세종` + `시`로 갈라집니다. 분해 결과를 어떻게 해석할지는 `decompound_mode`가 결정합니다. 인라인으로 쓰려면 `user_dictionary_rules`를 씁니다.

```json
"tokenizer": {
  "type": "nori_tokenizer",
  "decompound_mode": "mixed",
  "user_dictionary_rules": ["세종", "세종시 세종 시"]
}
```

두 옵션은 **동시에 쓸 수 없습니다**(`It is not allowed to use [user_dictionary] in conjunction with [user_dictionary_rules]`). 파일은 노드마다 배포해야 하고, 인라인은 인덱스 설정에 남아 재현이 쉽습니다. 사전형 서비스라면 인라인 쪽이 운영하기 편합니다.

### 2.4 `XPN` 함정 — 기본 `stoptags`가 접두사를 먹는다

`nori_part_of_speech`의 기본 `stoptags`는 아래와 같습니다.

```json
["IC", "MAG", "MAJ", "MM", "SP", "SSC", "SSO", "SC", "SE",
 "XPN", "XSA", "XSN", "XSV", "UNA", "NA", "VSV"]
```

`XPN`이 체언 접두사입니다. `비`, `부`, `무`, `미`처럼 **의미를 뒤집는** 접두사가 여기에 해당합니다. 그래서:

```text
비급여 → 비(XPN) + 급여(NNG) → [급여]
```

보험·의료·법률 문서에서 `비급여`와 `급여`는 반대말인데, 색인 단계에서 같은 토큰이 됩니다. 검색은 “비슷한 문서”를 잘 찾아 주지만, 질의와 반대되는 근거를 근거처럼 보여 줍니다. 검색 품질 문제가 아니라 **도메인 정확성 문제**입니다.

해결은 두 가지이고, 둘 다 트레이드오프가 있습니다.

- **`user_dictionary_rules`에 `비급여`를 등록** — `비급여`가 하나의 명사 토큰이 됩니다. 도메인 용어를 콕 집어 잡을 수 있고 접두사 노이즈가 없습니다. 대신 예외어를 계속 관리해야 합니다.
- **커스텀 `stoptags`에서 `XPN`을 빼기** — 모든 접두사가 살아남습니다. `비급여` 외에 `부가세`, `무상`, `미납`까지 한 번에 해결되지만, `비`, `부` 같은 단편 토큰이 색인에 늘어 recall·precision이 함께 흔들립니다.

운영 코퍼스에서 두 안을 모두 측정해 고르는 편이 안전합니다. 최소한 **필터·집계용 `keyword` 필드는 분석기를 거치지 않으므로 원문이 그대로 남습니다** — 정확 일치가 필요한 곳은 `.keyword`로, 의미 검색은 `nori` 필드로 나눠 두면 이 함정의 영향 범위가 줄어듭니다.

```mermaid
flowchart TD
  T["입력 텍스트"] --> A["nori_tokenizer<br/>mecab-ko-dic · decompound_mode"]
  A --> B["nori_part_of_speech<br/>stoptags로 조사 · 접두사 제거"]
  B --> C["nori_readingform<br/>한자 → 한글"]
  C --> D["lowercase"]
  D --> E["색인 토큰"]
  B -->|"XPN 기본 제거"| F["비급여 → 급여<br/>의미가 뒤집힌 채 색인"]
```

### 2.5 9.0에서 사전이 바뀌었다 — 재색인 권장

Elasticsearch 9.0은 Lucene 10을 쓰고, Lucene 10에는 **갱신된 한국어 사전(mecab-ko-dic-2.1.1-20180720)**이 들어갑니다. 9.0 릴리스 노트는 이 변경을 breaking change로 적고 “기존 전문 검색 인덱스는 재색인을 권장한다”고 명시합니다. 같은 이유로 Snowball 스테머도 갱신됐습니다.

분석 결과가 조금 달라지면 기존 색인과 새 쿼리 토큰이 어긋납니다. 9.x로 올릴 계획이면 4장의 무중단 Reindex 절차를 그대로 쓰면 됩니다. 참고로 9.6의 columnar 인덱스 모드는 `ignore_above`를 다르게 취급하므로(값을 버리지 않고 `_source`에서 재구성), 모드를 섞어 쓰는 클러스터라면 9.6 이전에 만든 인덱스와 동작이 다를 수 있습니다.

## 3. 깊은 페이지네이션 — `from`/`size`에서 `search_after` + PIT로

### 3.1 `from` + `size`의 한도는 10,000

`from`/`size`는 검색 요청이 여러 샤드에 흩어지기 때문에, **샤드마다 요청한 페이지와 그 이전 페이지의 hit을 전부 메모리에 올립니다.** 500페이지를 보려면 500페이지 분량을 쌓아야 합니다. 기본 안전장치가 `index.max_result_window: 10000`입니다.

```text
Result window is too large, from + size must be less than or equal to: [10000]
```

이 값을 올리는 건 해법이 아닙니다. 메모리와 CPU가 페이지 깊이에 비례해 늘고, 노드가 죽습니다.

### 3.2 `search_after` — 정렬 값으로 이어 가기

`search_after`는 이전 페이지 마지막 hit의 `sort` 값을 그대로 다음 요청에 넣습니다. 같은 `query`와 `sort`를 유지해야 하고, **정렬에 고유값(tiebreaker)이 반드시 필요**합니다. 공식 문서도 “tiebreaker 필드를 넣지 않으면 페이지에서 hit이 빠지거나 중복될 수 있다”고 경고합니다. 같은 정렬 값을 가진 문서들의 내부 doc id는 replica마다 다를 수 있기 때문입니다.

```json
GET products/_search
{
  "size": 200,
  "sort": [ { "updated_at": "desc" }, { "sku": "asc" } ],
  "track_total_hits": false
}
```

### 3.3 PIT — 페이지 사이에 색인이 바뀌어도 흔들리지 않게

`search_after`만 쓰면 요청 사이에 refresh가 일어날 때 순서가 바뀌어 페이지가 밀리거나 중복됩니다. 이때 **point in time(PIT)** 을 엽니다.

```json
POST /products/_pit?keep_alive=2m
```

이후 검색은 `pit.id`를 쓰고 **경로에 인덱스 이름을 넣지 않습니다**(인덱스·routing·preference는 PIT에서 복사됩니다).

```json
GET /_search
{
  "size": 200,
  "pit": { "id": "46ToAw...", "keep_alive": "2m" },
  "sort": [ { "updated_at": "desc" }, { "sku": "asc" } ],
  "search_after": [ "2026-12-16T03:11:02.114Z", "A-1024" ],
  "track_total_hits": false
}
```

PIT을 쓰면 **`_shard_doc`이라는 암묵 tiebreaker가 자동으로 붙습니다**. PIT 안에서 문서별로 고유하고 값이 변하지 않아서, 별도 tiebreaker 없이도 안정적입니다. 정렬 순서를 직접 정하고 싶으면 `_shard_doc`을 명시적으로 넣을 수 있습니다.

PIT을 쓸 때 지켜야 할 것들:

- 응답의 `pit_id`가 요청한 값과 **다를 수 있습니다**. 항상 **가장 최근에 받은 `pit_id`** 로 다음 요청을 보냅니다(동시 요청이면 받은 값 중 아무거나, 가급적 최신).
- `from`을 쓰려면 **`0`(기본) 또는 `-1`** 만 허용됩니다. PIT + `from`/`size`만으로는 여전히 첫 10,000건까지입니다. 그 이상은 `search_after`로만 갑니다.
- `keep_alive`는 열 때와 **매 검색마다** 보내 연장합니다. 값은 전체 데이터를 처리할 만큼 길 필요가 없고, 다음 요청까지 버티면 됩니다.
- 끝나면 **명시적으로 닫습니다**.

```json
DELETE /_pit
{ "id": "46ToAw..." }
```

닫지 않은 PIT은 **오래된 세그먼트의 삭제를 막습니다**. 병합은 계속되지만 사용 중인 세그먼트는 남아 디스크·파일 핸들이 늘고, 삭제·갱신이 많은 인덱스에서는 “그 시점에 살아 있던 문서인지”를 추적하느라 힙도 더 씁니다. 열려 있는 컨텍스트 수는 노드 stats로 확인합니다.

```text
GET _nodes/stats/indices/search
```

참고로 PIT은 **인덱스 삭제를 막지는 않습니다**. 오래된 PIT이 남아 있어도 인덱스는 지워질 수 있으니, PIT 수명은 애플리케이션의 커서 수명과 함께 관리해야 합니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant E as Elasticsearch
  C->>E: POST /products/_pit?keep_alive=2m
  E-->>C: pit_id
  C->>E: 검색 pit_id size 200 sort updated_at desc, sku asc
  E-->>C: 200건과 마지막 hit의 sort 값
  C->>E: 검색 search_after=마지막 sort 값 keep_alive 2m
  E-->>C: 다음 200건과 갱신된 pit_id
  Note over C: 커서에 pit_id와 마지막 sort 값을 함께 저장
  C->>E: DELETE /_pit
  E-->>C: 해제 완료
```

### 3.4 애플리케이션 쪽 구현

공식 Java API Client 9.x 기준으로는 이렇게 이어 갑니다(빌더 이름은 클라이언트 버전에 따라 조금 다를 수 있으니 위 REST 예시와 대조해서 보세요).

```java
SearchResponse<Product> page = client.search(s -> s
        .pit(p -> p.id(pitId).keepAlive(Time.of(t -> t.time("2m"))))
        .size(200)
        .sort(so -> so.field(f -> f.field("updated_at").order(SortOrder.Desc)))
        .sort(so -> so.field(f -> f.field("sku").order(SortOrder.Asc)))
        .trackTotalHits(t -> t.enabled(false))
        .searchAfter(lastSortValues),
    Product.class);

List<FieldValue> next = page.hits().hits().stream()
        .reduce((a, b) -> b)                 // 마지막 hit
        .map(Hit::sort)
        .orElse(List.of());

String nextPitId = page.pitId();             // 응답의 pit_id로 갱신
```

커서를 클라이언트에 돌려줄 때는 `pit_id`와 마지막 `sort` 값을 함께, **서명해서** 담습니다. 서명이 없으면 사용자가 `pit_id`를 조작해 다른 조건의 결과를 이어 붙일 수 있습니다. 만료된 PIT을 쓰면 검색이 실패하므로 4xx로 매핑하고 “처음부터 다시”로 안내하세요. 커서 기반 페이지네이션의 일반론은 [커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/)에서 정리했습니다.

검색 결과나 자동완성을 캐시로 덮을 때의 정합성 문제는 [Redis 캐시 실무 설계](/posts/redis-cache-design/)와 이어집니다. PIT은 “그 시점의 스냅숏”이고 캐시는 “그 키의 마지막 값”이라, 둘을 같이 쓸 때 무효화 규칙을 한 곳에 모아 두는 편이 안전합니다.

## 4. 무중단 Reindex와 Alias 전환

### 4.1 `_reindex`가 해 주지 않는 것

`POST /_reindex`는 원본에서 읽어 대상에 씁니다. 공식 문서가 명시하는 제약부터 보면:

- **원본에 `_source`가 켜져 있어야 합니다.**
- **설정과 매핑을 복사하지 않습니다.** 샤드 수, replica, 매핑을 대상에 미리 만들어 두어야 합니다. 템플릿도 자동 적용되지 않습니다.
- `conflicts` 기본값은 `abort`입니다. 버전 충돌로 멈추지 않게 하려면 `proceed`를 씁니다.
- 오래 걸리는 작업은 `wait_for_completion=false`로 던지고 `_tasks`로 봅니다.

```json
POST /_reindex?wait_for_completion=false
{
  "source": { "index": "products-v1" },
  "dest":   { "index": "products-v2" },
  "conflicts": "proceed"
}
```

### 4.2 대량 색인 전에 대상 인덱스를 느슨하게

reindex는 결국 대량 색인입니다. 대상 인덱스를 잠시 느슨하게 두면 훨씬 빨라집니다.

```json
PUT /products-v2/_settings
{
  "index": {
    "refresh_interval": "-1",
    "number_of_replicas": 0
  }
}
```

- `refresh_interval` 기본값은 `1s`입니다. `-1`로 두면 주기 refresh를 끕니다. 참고로 이 값을 **명시하지 않으면** `index.search.idle.after`(기본 `30s`) 동안 검색이 없는 샤드는 백그라운드 refresh를 하지 않습니다. 기본값에 기대지 말고 명시하세요.
- `number_of_replicas: 0`은 복제 비용을 없앱니다. 완료 후 반드시 원래 값으로 되돌립니다.
- `refresh_interval: -1` 상태에서는 새 문서가 **검색에 보이지 않습니다.** 검증 단계에서 `_refresh`를 한 번 호출하거나 값을 복원한 뒤 확인하세요.

병렬화는 `slices`로 합니다. `auto`는 샤드당 하나씩, 상한 안에서 알아서 나눕니다. `requests_per_second`(기본 `-1`, 무제한)로 색인 속도를 조절해 검색 노드의 부하를 지킬 수 있습니다.

```json
POST /_reindex?slices=auto&requests_per_second=2000&wait_for_completion=false
{ "source": { "index": "products-v1" }, "dest": { "index": "products-v2" } }
```

### 4.3 스왑 직전의 델타가 진짜 문제다

reindex는 시작 시점의 스냅숏을 읽습니다. **그 사이 원본에 들어온 변경은 대상에 없습니다.** 무중단 전환의 어려움은 여기 있습니다. 선택지는 세 가지입니다.

| 방식 | 방법 | 대가 |
|---|---|---|
| 짧은 쓰기 정지 | `index.blocks.write: true`로 원본을 읽기 전용으로 만들고 마지막 델타 reindex 후 스왑 | 그 사이 쓰기가 실패한다(앱에서 큐·재시도 필요). 정지 시간은 초 단위로 줄일 수 있다 |
| 이중 쓰기 | 전환 기간에 앱이 두 인덱스에 모두 쓴다 | 앱 코드 변경, 두 인덱스의 부분 실패 처리 |
| 델타 재색인 | `updated_at > 마지막 reindex 시작 시각` 조건으로 한 번 더 돌린다 | 시계 오차와 늦게 커밋된 트랜잭션을 감수해야 한다 |

가장 작은 변경으로 끝나는 건 **짧은 쓰기 정지**입니다. 읽기는 계속 살아 있으므로 사용자에게는 보이지 않고, 쓰기는 앱의 재시도·큐가 흡수합니다. 데이터 정합성이 돈과 직결되는 도메인이라면 이중 쓰기나 델타 재색인을 명시적으로 설계하세요. 무중단 스키마 변경(Expand-Contract)의 일반론은 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에 정리해 두었습니다.

### 4.4 Alias 스왑은 한 번의 원자적 요청으로

애플리케이션은 인덱스 이름이 아니라 **alias**만 봅니다. 전환은 alias를 옮기는 일이 됩니다.

```json
POST /_aliases
{
  "actions": [
    { "remove": { "index": "products-v1", "alias": "products", "must_exist": true } },
    { "add":    { "index": "products-v2", "alias": "products", "is_write_index": true } }
  ]
}
```

- `remove`에 `must_exist: true`를 두면 alias가 없을 때 조용히 넘어가지 않고 실패합니다. 의도한 상태에서만 전환되게 하는 안전장치입니다.
- `add`에 `is_write_index: true`를 두면 색인이 새 인덱스로 갑니다. alias 하나에 여러 인덱스가 붙은 상태에서 쓰기 대상을 명시하는 방법입니다.
- 한 요청의 action들은 함께 적용됩니다. “잠깐 alias가 사라지는 순간”이 없습니다.

스왑 후 바로 할 일:

1. `_refresh`와 `number_of_replicas` 복원, `refresh_interval`을 `1s`로 되돌리기
2. `GET /products/_count`와 샘플 쿼리로 v1·v2 결과 비교
3. `GET /products/_alias`로 쓰기 대상 확인
4. v1은 **바로 지우지 않습니다.** 롤백은 alias를 되돌리는 한 번의 요청이면 되고, 지운 인덱스는 되돌릴 수 없습니다.

```mermaid
sequenceDiagram
  participant O as 운영자
  participant E as Elasticsearch
  participant A as 애플리케이션
  O->>E: 대상 인덱스 생성 새 매핑과 샤드 수
  O->>E: refresh_interval -1 replicas 0
  O->>E: POST /_reindex wait_for_completion=false
  E-->>O: task id
  O->>E: GET /_tasks/task_id 로 진행률 확인
  E-->>O: 완료 created 와 updated 건수
  O->>E: refresh 와 replicas 와 refresh_interval 복원
  O->>E: POST /_aliases 로 remove 와 add 를 한 번에
  E-->>O: acknowledged true
  A->>E: alias 이름으로 검색과 색인 계속
```

전환 중 검색 지연과 오류를 보고 싶다면 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)처럼 클라이언트 span에 alias와 인덱스 버전을 태그로 남겨 두세요. “언제부터 느려졌나”를 배포 시각과 맞춰 보는 데 결정적입니다.

## 5. 하이브리드 검색 — RRF retriever

### 5.1 왜 점수를 더하지 않고 순위를 합치나

BM25 점수는 문서·질의에 따라 스케일이 제각각이고, 벡터 유사도(cosine 등)는 0~1 근처에 몰립니다. 두 점수를 그냥 더하면 한쪽이 다른 쪽을 삼킵니다. 가중치를 손으로 맞추는 대신 **순위만** 쓰는 것이 reciprocal rank fusion(RRF)입니다.

```text
score(d) = Σ over each result set q: 1 / (k + rank(q, d))
```

`rank`는 1부터 시작하고, `k`가 클수록 하위 순위 문서의 영향이 커집니다. 튜닝할 것이 거의 없다는 게 RRF의 장점입니다.

### 5.2 요청 모양

```json
GET products/_search
{
  "retriever": {
    "rrf": {
      "retrievers": [
        { "standard": { "query": { "match": { "name_ko": "무선 이어폰" } } } },
        { "knn": { "field": "embedding", "query_vector": [0.12, -0.03, 0.88], "k": 50, "num_candidates": 200 } }
      ],
      "rank_window_size": 50,
      "rank_constant": 60
    }
  }
}
```

자식 retriever는 **2개 이상** 필요합니다. `standard`는 BM25(또는 ELSER 같은 sparse vector), `knn`은 dense vector입니다.

| 파라미터 | 기본값 | 의미 |
|---|---|---|
| `rank_constant` | `60` | 클수록 하위 순위의 영향이 커짐. `1` 이상 |
| `rank_window_size` | `size`(기본 10) | 자식별로 가져올 결과 집합 크기. `size` 이상, `1` 이상 |
| `weight` | `1.0` | 감싼 형식(`{"retriever": {...}, "weight": 2.0}`)으로 자식별 가중. 음수 불가 |
| `filter` | 없음 | 모든 자식에 공통 적용되는 불리언 필터 |

가중치는 점수에 곱해집니다: `Σ weight_i × rrf_i`. “한국어 형태소 일치를 조금 더 신뢰한다” 같은 판단을 숫자 하나로 표현할 수 있습니다.

### 5.3 RRF에서 안 되는 것들

`rrf`는 검색 요청 전체를 감싸는 구조라, 기존 요청에 붙여 쓰던 옵션 상당수가 막힙니다.

- 최상위 `query`·`knn`과 **함께 쓸 수 없습니다**(`query` 또는 `retrievers` 중 하나만).
- **`sort`·`rescore`·`scroll` 미지원**. 지원되는 것은 집계, `from`, suggester, 하이라이트, collapse, profiling입니다.
- `search_after`는 `sort` 값 기반이므로 사실상 쓸 수 없습니다. 페이지네이션은 `from`으로 하고, 한도는 여전히 `max_result_window`(10,000)입니다.
- **PIT을 직접 넘기지 마세요.** RRF가 내부에서 하나를 만들어 자식들이 공유합니다. 밖에서 준 PIT은 오히려 일관성을 해칠 수 있습니다.

페이지네이션에서 하나 더: `rank_window_size` 기본값이 `size`에 묶여 있으므로, 페이지마다 `size`가 달라지면 자식 결과 집합 크기가 달라져 **점수가 흔들립니다**. 하이브리드 검색에 `from` 페이지네이션을 붙일 때는 `rank_window_size`를 명시적으로 고정하세요.

`knn` 쪽도 기본값을 알아 두면 좋습니다. `k`는 기본적으로 `size`와 같고, `num_candidates`는 `1.5 × k`(최대 10,000)입니다. `k`가 `rank_window_size`보다 크면 `rank_window_size`로 잘립니다.

### 5.4 운영에서의 판단

- **하이브리드는 공짜가 아닙니다.** dense vector 필드는 색인 시간·디스크·메모리를 함께 늘립니다. BM25만으로 충분한 질의 유형(부분 문자열, 코드, 숫자)이 많다면 그쪽은 `standard` retriever로 남기세요.
- **평가셋 없이 RRF를 켜지 마세요.** `rank_window_size`·`weight`는 “느낌”이 아니라 고정된 질의 세트와 정답 문서로 비교해야 합니다.
- **필터는 `filter`로.** 자식마다 같은 필터를 복사하면 한쪽만 빠뜨리기 쉽습니다.
- **RRF 점수는 절대값이 아닙니다.** BM25 점수처럼 `min_score`로 잘라 쓰면 안 됩니다. 순위만 의미가 있습니다.

## 6. 실무 체크리스트

- [ ] 동적 매핑을 그대로 두는 인덱스인가. `.keyword`가 `ignore_above: 256`이라는 것을 아는가.
- [ ] 정확 일치·정렬·집계에 쓰는 문자열 필드가 256자를 넘을 수 있는가. 그렇다면 필드를 명시했는가.
- [ ] `keyword` 필드의 `ignore_above`를 8191 이하로 두었는가. 무제한 `keyword`에 긴 값이 들어오지 않는가.
- [ ] `index.mapping.total_fields.limit`(기본 1000)에 걸릴 만큼 필드가 늘어나는 인덱스인가. `flattened`·`subobjects: false`·`ignore_dynamic_beyond_limit`을 검토했는가.
- [ ] 운영 인덱스에 `dynamic: strict`와 인덱스 템플릿이 있는가.
- [ ] `nori`로 색인되는 필드의 실제 토큰을 `_analyze`로 확인했는가.
- [ ] `decompound_mode` 기본값이 `discard`(원형 버림)라는 것을 알고 있는가.
- [ ] 기본 `stoptags`에서 `XPN`이 빠져 있지 않은가. `비급여`·`무상`·`미납` 같은 반전 접두사가 도메인에 있는가.
- [ ] 사용자 사전을 파일로 배포하는가, 인라인으로 두는가. 노드마다 같은 사전인가.
- [ ] 9.x로 올릴 때 Nori 사전 변경에 대한 재색인 계획이 있는가.
- [ ] 페이지네이션이 `from`/`size`로 10,000건을 넘을 수 있는 화면인가. `max_result_window`를 올리는 대신 `search_after`로 갔는가.
- [ ] `search_after` 정렬에 고유 tiebreaker가 있는가. PIT을 쓴다면 `_shard_doc`에 맡겼는가.
- [ ] 응답의 `pit_id`로 갱신하는가. 커서 만료를 4xx로 처리하는가. `DELETE /_pit`을 호출하는가.
- [ ] 열린 PIT이 몇 개인지 보는 지표가 있는가(`_nodes/stats/indices/search`).
- [ ] Reindex 대상 인덱스를 미리 만들고 매핑·샤드 수를 맞췄는가. 원본에 `_source`가 있는가.
- [ ] 대량 색인 동안 `refresh_interval: -1`·`number_of_replicas: 0`을 쓰고 완료 후 복원하는가.
- [ ] 스왑 직전 델타를 어떻게 따라잡는지(쓰기 정지·이중 쓰기·델타 재색인) 문서화되어 있는가.
- [ ] alias 전환이 `remove(must_exist: true)` + `add(is_write_index: true)` 한 요청인가. 롤백 절차가 있는가.
- [ ] 하이브리드 검색에 `rank_window_size`를 고정했는가. `sort`·`scroll`·`min_score`를 쓰지 않았는가.
- [ ] RRF 가중치를 평가셋으로 정했는가.

## 마무리

처음의 “비급여가 급여로 검색되는” 문제는 설정 한 줄이 아니라 **기본값을 모른 채 운영에 올린 결과**였습니다. 이 글의 네 지점은 모두 같은 모양입니다.

1. **매핑** — `text` + `.keyword(256)`, Lucene 32766바이트, 필드 1000개. 기본값이 조용히 데이터를 자릅니다. 운영은 `dynamic: strict`와 템플릿으로 고정합니다.
2. **분석기** — `decompound_mode` 기본은 `discard`, 기본 `stoptags`는 `XPN`을 지웁니다. `_analyze` 한 번이면 대부분 미리 보입니다.
3. **페이지네이션** — `from`/`size`는 10,000건에서 멈춥니다. `search_after` + PIT + `_shard_doc`, 그리고 닫지 않은 PIT의 비용까지가 한 세트입니다.
4. **전환** — reindex는 매핑을 복사하지 않고, 델타가 진짜 문제입니다. alias 스왑은 원자적으로, 원본은 롤백용으로 남깁니다.
5. **하이브리드** — RRF는 점수가 아니라 순위를 합칩니다. `sort`·`scroll`이 없고, 페이지네이션은 `from`과 고정된 `rank_window_size`로 합니다.

검색은 “잘 나오면 그만”인 기능처럼 보이지만, 실제로는 **기본값을 이해하고 있는 사람만 조용히 운영할 수 있는** 영역입니다.

같이 보면 좋은 글: [커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/), [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/), [Redis 캐시 실무 설계](/posts/redis-cache-design/), [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/).
