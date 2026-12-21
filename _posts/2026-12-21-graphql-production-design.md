---
layout: post
title: "GraphQL 실무 설계 — DataLoader N+1, 쿼리 복잡도 제한, Persisted Queries, Spring for GraphQL 2.1까지"
summary: "GraphQL 도입 기준부터 DataLoader의 N+1 해법, graphql-java 26 복잡도 제한, APQ·PQL safelisting, Spring for GraphQL 2.1 보안 패치까지 실무 기준으로 정리합니다."
image: /img/og/graphql-production-design.png
image_alt: "GraphQL 실무 설계 — DataLoader N+1, 쿼리 복잡도 제한, Persisted Queries, Spring for GraphQL 2.1까지"
category: 개발
lang: ko
ref: graphql-production-design
---

<dl class="facts">
  <div><dt>Spring GraphQL</dt><dd>v2.1.1</dd></div>
  <div><dt>GraphQL Java</dt><dd>26.2</dd></div>
  <div><dt>기본 깊이</dt><dd>100</dd></div>
  <div><dt>Safelist</dt><dd>PQL</dd></div>
</dl>

GraphQL은 엔드포인트를 하나로 줄여 주지만, 그 대가로 **질의의 모양에 대한 책임을 서버에서 클라이언트로 넘긴다**. REST에서 `/orders` 요청 하나의 비용은 서버가 정했지만, GraphQL에서 한 요청의 비용은 클라이언트가 고른 필드·깊이·별칭·배치에 따라 달라진다. 그래서 실무에서 GraphQL이 터지는 지점은 대개 문법이 아니라 운영이다 — 목록 필드마다 N+1이 터지고, 순환 쿼리와 별칭 100개가 DB를 잡아먹고, 스키마 탐색과 임의 문서 실행이 그대로 열려 있고, 오래된 Spring for GraphQL이 보안 패치 없이 남아 있다.

이 글은 2026년 12월 기준선인 **Spring for GraphQL 2.1.1**(2026-12-17, Spring Boot 4.2.1이 관리), **GraphQL Java 26.2**(2026-11-13), **java-dataloader 6.0.0**, **Apollo Router v2.19.2**(2026-12-03, 게이트웨이를 두는 경우)를 축으로 GraphQL 운영 설계를 여섯 부분으로 정리한다.

1. REST와 무엇이 다른가, 언제 도입하는가
2. N+1 문제와 DataLoader — 배치 전략, 요청 스코프, 캐시 오염
3. 쿼리 복잡도 제한과 DoS 방어 — graphql-java 26 기본 한도부터 비용 기반 제한까지
4. Persisted Queries — APQ와 등록형 PQL(Trusted Documents), 점진적 safelisting
5. Spring for GraphQL 2.1 실무 구성 — 전송 계층, 보안 패치 3종, 예외 처리와 필드 인가
6. 관측성, 부분 실패, 운영 체크리스트

REST와의 경계는 [REST API 버전 관리와 하위 호환성 실무 설계](/posts/api-versioning-backward-compatibility-design/)와 [HTTP 캐싱과 CDN 실무 설계](/posts/http-caching-cdn-design/), 속도 제한은 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)와 겹친다. 데이터 계층의 N+1은 [JPA N+1 문제와 페치 전략 실무 설계](/posts/jpa-n-plus-one-and-fetch-strategy/)와 함께 읽으면 좋다.

## 1. GraphQL 실무가 REST와 다른 점과 도입 기준

### 1.1 하나의 엔드포인트가 바꾸는 것들

- GraphQL은 스키마로 타입 계약을 정하고 `POST /graphql` 하나로 query·mutation·subscription을 받는다. 오버페칭(필요 없는 필드까지 받기)과 언더페칭(화면마다 여러 번 호출하기)을 줄이고, 클라이언트가 필요한 필드만 고를 수 있다.
- 그런데 그 유연함은 곧 **요청 비용이 클라이언트 입력**이라는 뜻이다. REST에서는 엔드포인트마다 비용·캐시 키·권한이 고정돼 있었다. GraphQL에서는 같은 URL, 같은 200 응답 안에서 비용이 몇 자릿수씩 달라진다.
- GraphQL over HTTP 규격에서는 `application/graphql-response+json`을 요청하면 파싱·검증 실패에 4xx를 쓸 수 있고, 실행 중 필드 오류는 `200 OK`와 `errors[]`로 돌아온다. HTTP 상태 코드만 보는 기존 모니터링으로는 오류를 놓친다.

| 영역 | REST | GraphQL | 실무 대응 |
|---|---|---|---|
| 캐싱 | URL·메서드 단위, CDN·ETag 그대로 | POST 단일 URL이라 기본 HTTP 캐시 불가 | GET·QUERY 허용, 해시만 담은 요청과 CDN, Router `response_cache` |
| 속도 제한 | 엔드포인트별 요청 수 | 한 요청의 비용이 가변 | 깊이·필드 수·복잡도 제한 + 비용 기반 예산 |
| 관측성 | 경로별 지연·오류율 | 연산 이름·필드 경로가 클라이언트 의존 | operation name·field path를 span에, 메트릭 카디널리티 주의 |
| 보안 | 경로별 인가, IDOR은 경로 파라미터 | 모든 필드가 같은 URL을 지난다 | 필드·리졸버 수준 인가, introspection·safelist |
| 진화 | 버전 URI·헤더, Deprecation | 스키마에 필드 추가·`@deprecated` | 필드 제거 전 사용량 관측, 하위 호환 규칙 |

### 1.2 도입이 남는 경우와 이득이 적은 경우

- **맞는 곳**: 웹·모바일·파트너처럼 클라이언트가 여럿이고 화면마다 필요한 데이터 조합이 다를 때, 여러 서비스를 조합하는 BFF, 스키마에서 클라이언트 코드를 생성해 쓰는 조직, 사내 여러 팀이 같은 도메인 그래프를 공유할 때(Federation).
- **이득이 적은 곳**: 단일 클라이언트의 단순 CRUD, 정적 CDN 캐싱이 핵심인 공개 조회 API, 파일 업로드·다운로드가 중심인 API. 이런 경우 REST가 단순하고 캐시·관측·요금제도 그대로 쓴다.
- **gRPC와 비교**: 서비스 간 내부 통신은 gRPC가 여전히 빠르고 계약이 단단하다. GraphQL은 **클라이언트가 필드를 고르는 경계**(BFF·게이트웨이)에 어울린다. 내부 통신을 그대로 두고 클라이언트 선택성을 흉내 내려고 GraphQL을 끼워 넣으면 복잡도만 늘기 쉽다.

### 1.3 선택 결정 흐름

```mermaid
flowchart TD
  A["클라이언트가 여러 종류이고 화면마다 필요한 데이터가 다른가?"] -->|"예, 웹·앱·파트너"| B["GraphQL 검토: 스키마 계약과 필드 선택"]
  A -->|"아니오, 단일 클라이언트 단순 CRUD"| C["REST 또는 gRPC 유지"]
  B --> D["조인·집계가 핵심인 리졸버가 많은가?"]
  D -->|"아니오, 엔티티 위주 조회"| E["DataLoader로 N+1를 막고 3장·4장 제한 설계"]
  D -->|"예"| F["REST·gRPC 백엔드 + 얇은 BFF 조합 검토"]
  E --> G["Spring for GraphQL 2.1 또는 Apollo Router로 구현"]
  F --> G
```

도입을 정했으면 다음 세 가지를 먼저 정한다. ① 리졸버가 데이터를 어떻게 묶어 읽는가(2장), ② 한 요청이 얼마나 커질 수 있는가(3장), ③ 어떤 문서만 실행하게 할 것인가(4장). 5장은 그 세 가지를 Spring에서 구현하는 방법이다.

### 1.4 프로덕션 준비도 관점의 트레이드오프

- **오버페칭 감소 vs N+1·복잡도 공격**: 필드 선택의 자유는 데이터 계층 호출 수와 쿼리 비용을 곱한다. 유연함을 얻는 만큼 한도와 배칭을 함께 사야 한다.
- **타입 안전 스키마 vs 진화 규칙**: 필드 삭제·타입 변경은 breaking 변경이다. `@deprecated(reason: ...)`와 사용량 계측 없이 필드를 지우지 않는다. 버전 관리 규칙은 [REST API 버전 관리와 하위 호환성 실무 설계](/posts/api-versioning-backward-compatibility-design/)의 원칙을 스키마에 그대로 적용한다.
- **단일 엔드포인트 vs 세밀한 트래픽 제어**: WAF·요금제·캐시가 경로 단위라면 GraphQL은 경로가 하나뿐이다. 그래서 제어 단위를 연산(operation)과 비용으로 옮겨야 한다.

## 2. N+1 문제와 DataLoader 실무 설계

### 2.1 GraphQL에서 N+1이 생기는 모양

```graphql
query RecentBooks {
  books(first: 20) {
    id
    title
    author { id name }
  }
}
```

- `books` 리졸버가 1번, `Book.author` 리졸버가 책마다 1번 → **1 + 20 쿼리**다. `author.books`처럼 한 단계 더 들어가면 1 + 20 + 20×N이 된다. 중첩 목록이면 곱셈으로 커진다.
- GraphQL Java의 `DataLoader`는 같은 tick에 들어온 `load(key)`들을 모아 한 번의 배치 호출로 넘긴다. `load`는 `CompletableFuture`(또는 Spring의 `Mono` 배치 함수)를 돌려주고, 엔진이 정한 dispatch 시점에 배치 함수가 호출된다.
- DataLoader는 요청 안에서 키별 결과를 캐시한다. 같은 요청에서 같은 Author ID를 20번 불러도 배치 함수는 한 번만 본다. 요청이 끝나면 DataLoader와 캐시는 버려진다(Spring이 요청마다 `DataLoaderRegistry`에 등록한다).

### 2.2 Spring for GraphQL 배선 — `@BatchMapping`과 `BatchLoaderRegistry`

- `@BatchMapping` 하나로 부모 목록을 받아 `Map<부모, 자식>`을 돌려주면 끝난다. 내부에서 `BatchLoaderRegistry` 등록과 DataFetcher 연결을 투명하게 해 준다. 키로 쓰이는 `Book`은 `equals`/`hashCode`가 필요하고, Java record라면 자동으로 생긴다.
- 인자·컨텍스트로 필터를 걸어야 하는 등 더 세밀한 제어가 필요하면 `BatchLoaderRegistry`를 직접 쓴다.

```java
@Controller
public class BookController {

    private final BookRepository books;
    private final AuthorRepository authors;

    @QueryMapping
    public List<Book> books(@Argument int first) {
        return books.findRecent(Math.min(first, 50));
    }

    @BatchMapping
    public Mono<Map<Book, Author>> author(List<Book> list) {
        return Mono.fromCallable(() -> {
            Set<Long> ids = list.stream().map(Book::authorId).collect(Collectors.toSet());
            Map<Long, Author> byId = authors.findAllById(ids).stream()
                    .collect(Collectors.toMap(Author::id, Function.identity()));
            return list.stream().collect(Collectors.toMap(
                    Function.identity(), book -> byId.get(book.authorId())));
        }).subscribeOn(Schedulers.boundedElastic());
    }
}
```

```java
@Configuration
public class BatchConfig {

    public BatchConfig(BatchLoaderRegistry registry, AuthorRepository authors) {
        registry.forTypePair(Long.class, Author.class)
                .withName("authorById")
                .withOptions(options -> options.setMaxBatchSize(500))
                .registerMappedBatchLoader((ids, env) -> Mono.fromSupplier(() -> {
                    Map<Long, Author> byId = new HashMap<>();
                    authors.findAllById(ids).forEach(a -> byId.put(a.id(), a));
                    return byId;
                }));
    }
}
```

- `forTypePair(Long.class, Author.class)`를 쓰면 DataLoader 이름이 값 타입의 전체 클래스 이름으로 정해지고, `@SchemaMapping` 메서드는 이름 없이 `DataLoader<Long, Author>` 인자 타입만으로 찾는다. `withName("authorById")`로 이름을 바꾸면 `@SchemaMapping`의 DataLoader 인자 이름도 `authorById`여야 찾는다.
- `withOptions`로 `DataLoaderOptions.Builder`를 받아 `setMaxBatchSize`·`setCachingEnabled` 같은 옵션을 준다. 배치 크기 상한은 `IN (...)` 파라미터 수와 DB 한도를 지키는 장치다(예: 500).
- `registerMappedBatchLoader`는 `Set<K>`를 받아 `Mono<Map<K, V>>`를 돌려준다. 누락 키는 맵에 없어도 된다. 입력 순서와 같은 순서의 `List<V>`를 돌려주는 `registerBatchLoader`와 차이가 있다.
- `BatchLoaderRegistry`를 쓰면 `GraphQLContext` 접근과 컨텍스트 전파(Spring Security 포함)가 보장된다. `DataLoaderRegistry`에 DataLoader를 직접 등록하면 그 혜택을 못 받는다.
- 배치 함수 안에서 JPA 리포지터리를 부르면 `IN` 쿼리가 한 번 나간다. 다만 [JPA N+1 문제와 페치 전략 실무 설계](/posts/jpa-n-plus-one-and-fetch-strategy/)에서 본 페치 전략이 여기서 다시 계산된다. `findAllById`가 엔티티를 로딩한 뒤 그 엔티티의 지연 연관관계를 또 건드리면 N+1이 한 겹 아래로 옮겨 갈 뿐이다. 로더 쿼리는 필요한 연관을 `JOIN FETCH`하거나 DTO 프로젝션으로 끊는다.

### 2.3 DataLoader 5.0 → 6.0, 무엇이 바뀌었나

- GraphQL Java 25.0(2025-11-10)이 **DataLoader 5.0.0**을 들였다. `DataLoaderOptions`의 가변 `set` 메서드가 사라지고 빌더만 남았으며(컴파일 오류로 드러난다), DataLoader에 이름이 붙었고, 카운터가 `LongAdder`가 됐다.
- **java-dataloader 6.0.0**(2025-11-05)은 내부 동기화를 CAS로 바꿨다. `CacheMap.putIfAbsentAtomically`가 원자적으로 thread-safe여야 한다는 계약이 생겼다. 기본 구현은 `ConcurrentHashMap`이라 일반 사용자는 무영향이고, 커스텀 `CacheMap`을 쓴 코드만 고치면 된다.
- Spring for GraphQL 2.1.1 → GraphQL Java 26.2 → java-dataloader 6.0.0, Spring for GraphQL 2.0.8 → GraphQL Java 25.2 → java-dataloader 6.0.0이다. 두 세대 모두 DataLoader 5.0 이후 API를 쓴다.

### 2.4 디스패치 전략 — PER_LEVEL, CHAINED, EXHAUSTED

| 전략 | dispatch 시점 | 장점 | 주의점 |
|---|---|---|---|
| `PER_LEVEL` (기본) | 실행 깊이 한 단계의 DataFetcher가 모두 끝나면 그 단계 DataLoader를 dispatch | 예측 가능하고 배치가 단계별로 명확. 25.0에서 리팩터링·성능 개선 | 단계가 깊으면 dispatch가 여러 번 일어난다 |
| `CHAINED` | 레벨 단위는 유지하면서, 한 batch loader 안에서 부른 다른 DataLoader를 자동 dispatch | 로더 안에서 로더를 부르는 코드가 멈추지 않는다 | 실험 API, 기본 꺼짐. 모든 DataLoader를 `DataFetchingEnvironment.getLoader()`로 접근해야 한다 |
| `EXHAUSTED` | 엔진이 유휴 상태일 때(실행 중인 DataFetcher·batch loader 없음) dispatch. JS DataLoader 스타일 | 한 시점에 가장 많이 모아 한 번에 처리 | 실험 API, 기본 꺼짐. 지연 시간·메모리 동작이 달라진다 |

- 두 실험 전략은 요청마다 `GraphQLContext` 플래그로 켠다(`__GJ_enable_data_loader_chaining`, `__GJ_enable_data_loader_exhausted_dispatching`). 편의 API도 있다.

```java
GraphQL.unusualConfiguration(executionInput)
        .dataloaderConfig()
        .enableDataLoaderChaining(true);   // 또는 enableDataLoaderExhaustedDispatching(true)
```

- 둘 다 `@ExperimentalApi`이고 전역 기본값이 아니라 요청 단위 설정이다. 실무 기준은 **기본 PER_LEVEL로 시작**하고, DataLoader 안에서 다른 DataLoader를 부르는 경로(예: book → author → organization)가 있으면 CHAINED를 켜 본다. CHAINED는 체인 자동 dispatch이지 배치 크기를 무한정 키우는 전략이 아니다. EXHAUSTED는 지연 분포를 측정한 뒤에 결정한다.

### 2.5 요청 스코프·캐시 오염·메모리

- DataLoader는 절대 싱글턴이 아니다. Spring의 `BatchLoaderRegistry`는 요청마다 `DataLoaderRegistry`에 등록하고 요청이 끝나면 버린다. 직접 만들어 `static`으로 두면 요청 간 캐시가 섞여 다른 사용자의 데이터가 나온다.
- **키에 권한·테넌트를 반영한다.** 같은 Author ID라도 테넌트·권한에 따라 다른 결과가 나온다면 키를 `(tenantId, authorId)`로 만들거나, 배치 결과를 필터링하고 캐시 키를 요청 범위로만 유지한다.
- 캐시는 요청 수명 동안만 살아 있지만, 요청 하나가 거대한 목록을 읽으면 그만큼 메모리를 쓴다. 리스트 필드 페이지 크기를 상한으로 자르고(3.3절), `setMaxBatchSize`로 한 배치의 키 수를 제한한다.
- `setCachingEnabled(false)`는 같은 키를 일부러 여러 번 배치 함수에 넘겨야 할 때만 검토한다. 대부분의 읽기에서는 켜 두는 것이 중복 I/O를 막는다. 예외 결과를 캐시할지(`setCachingExceptionsEnabled`)도 정책으로 정한다.

### 2.6 `@defer`·구독·비동기와 dispatch

- GraphQL Java 25.0에서 `@defer` 블록 안의 DataLoader가 동작하게 됐고(#3980), 26.0에서 다중 `@defer` 프래그먼트의 dispatch 문제(#4270)와 incremental 실행 시작 시점(#4174)이 개선됐다. 25.0은 구독에서의 DataLoader dispatch(#3988)도 넣었다.
- `@defer`를 쓰면 초기 응답과 지연된 조각이 같은 요청의 DataLoader 캐시를 공유한다. 지연 조각에서 이미 캐시된 키를 다시 읽으면 추가 쿼리가 나가지 않는다.
- Spring for GraphQL 2.1.1은 SSE 구독의 complete 이벤트가 실패할 때 조용히 취소하던 문제(#1576)와 WebFlux `GraphQlWebSocketHandler`가 unsolicited PONG 제어 프레임에 세션을 닫던 문제(#1575)를 고쳤다. 실시간 구독 설계는 [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)와 함께 본다.
- 2.0.4에서는 DataLoader가 null을 반환할 때 observation이 닫히지 않던 문제(#1448)도 고쳤다. DataLoader 지표를 신뢰하려면 이 수정이 들어간 버전이어야 한다(6.1절).

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant E as GraphQL Java 엔진
  participant R as BookController
  participant DL as Author DataLoader
  participant DB as PostgreSQL
  C->>E: query books first 20 with author
  E->>R: books(20)
  R->>DB: SELECT id, title, author_id FROM book ORDER BY id DESC LIMIT 20
  DB-->>R: Book 20건
  E->>R: author(List Book) BatchMapping
  R->>DL: authorId 20개를 load
  DL->>DB: SELECT * FROM author WHERE id IN 20개
  DB-->>DL: Author 20건
  DL-->>E: Book별 Author 매핑
  E-->>C: data 20건과 author 포함
  Note over DL: 같은 요청 안에서 키별 캐시, 요청이 끝나면 폐기
```

## 3. 쿼리 복잡도 제한과 DoS 방어

### 3.1 GraphQL 고유의 공격면

- **깊이(depth)**: `friends { friends { friends ... } }`처럼 순환 관계를 파고드는 쿼리.
- **너비·별칭(alias)**: 깊이는 얕지만 `friends1: friends...`부터 `friends100: ...`까지 별칭 100개로 하위 호출을 100배 늘리는 쿼리.
- **배치(batching)**: 한 HTTP 요청에 문서 배열 `[...]`로 연산 여러 개를 보내는 방식. 요청 수 기반 속도 제한을 우회하고, 비밀번호·OTP·토큰 같은 민감 필드에 대한 무차별 대입 통로가 된다.
- **큰 페이지**: `first: 99999999` 같은 인자. 스키마 타입 검증만으로는 크기를 막지 못한다.
- **introspection·GraphiQL**: 스키마 전체 구조·deprecated 필드·내부 필드를 살펴보는 발판. 오타 필드에 대한 제안("Did you mean …")도 단서가 된다.
- **비싼 필드**: 집계·검색·외부 호출 리졸버. 같은 깊이·개수라도 비용이 다르다.

### 3.2 graphql-java 26.0 기본 내장 — `QueryComplexityLimits`

- 26.0(2026-04-23)의 breaking change: `QueryComplexityLimits`가 **표준 검증에 기본 강제**된다. 기본값은 `maxDepth=100`, `maxFieldsCount=100,000`이다. 초과하면 `ValidationErrorType.MaxQueryDepthExceeded` / `MaxQueryFieldsExceeded` 검증 오류가 된다(내부적으로 `QueryComplexityLimitsExceeded`를 검증기가 ValidationError로 변환한다).
- 이는 `ExecutableNormalizedOperation`(ENO) 기반 복잡도 계산의 가벼운 대안이다. 깊이와 필드 수만 보고, 리졸버 비용 가중치나 리스트 결과 크기는 추정하지 않는다.
- 필드 수는 **프래그먼트 전개 위치마다** 센다. 같은 필드 이름이라도 별칭이 다르면 각각 센다. `@skip`/`@include`와 무관하게 모든 선택을 센다. 즉 별칭 공격은 필드 수 한도가 1차로 막는다.
- 요청별 설정은 `GraphQLContext`에 `QueryComplexityLimits.KEY`로 넣는다.

```java
QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
        .maxDepth(10)
        .maxFieldsCount(2_000)
        .build();

ExecutionInput input = ExecutionInput.newExecutionInput()
        .query(query)
        .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
        .build();
```

- 한 요청만 끄려면 `QueryComplexityLimits.NONE`을 넣는다. JVM 전역 기본을 바꾸는 `QueryComplexityLimits.setDefaultLimits(...)`는 테스트에서만 쓴다. 운영에서 전역으로 끄지 않는다.
- Spring for GraphQL에서는 `WebGraphQlInterceptor`에서 요청마다 넣는다.

```java
@Bean
WebGraphQlInterceptor complexityLimits() {
    QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
            .maxDepth(10)
            .maxFieldsCount(2_000)
            .build();
    return (request, chain) -> {
        request.configureExecutionInput((input, builder) -> builder
                .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
                .build());
        return chain.next(request);
    };
}
```

- 기본 100/100,000은 안전망이지 목표치가 아니다. 스키마가 10~15홉보다 얕다면 `maxDepth`를 10 안팎으로 낮추고, 한 화면에서 합리적으로 요청할 수 있는 필드 수(수백~수천)에 맞춰 `maxFieldsCount`를 정한다. 너무 낮으면 정상 화면이 거절되고, 너무 높으면 기본값과 다를 바 없다. 스키마 변경 시 테스트로 고정한다.
- `MaxQueryDepthInstrumentation`·`MaxQueryComplexityInstrumentation`(`graphql.analysis`)은 여전히 있다. 전자는 깊이를, 후자는 타입·필드 가중치 기반 복잡도를 본다. 26.0 기본 검증 이후에는 보통 `QueryComplexityLimits`로 깊이·필드 수를 막고, 비용 가중치가 필요할 때만 `MaxQueryComplexityInstrumentation`이나 별도 계산기를 붙인다.

### 3.3 한도 바깥의 방어 — introspection, 페이지 크기, 타임아웃

- **introspection**: `spring.graphql.schema.introspection.enabled=false`는 내부적으로 `Introspection.enabledJvmWide(false)`를 부른다. GraphQL Java의 JVM 전체 설정이라 요청·역할별로 다시 켤 수 없다. 내부 API라면 끄고, 공개 API라면 운영 도구용 경로만 인증 뒤에 두는 식으로 분리한다. GraphiQL은 `spring.graphql.graphiql.enabled` 기본 false, 스키마 프린터는 `spring.graphql.schema.printer.enabled` 기본 false이므로 운영에서 켜지 않는다.
- **페이지 크기**: 리스트 필드는 connection이든 `first`/`limit`이든 상한을 강제한다. 리졸버에서 `Math.min(first, 50)`처럼 자르고, 인자 검증(Bean Validation)으로도 막는다. OWASP가 말하는 amount limiting이다.
- **타임아웃·리소스**: 애플리케이션 레벨 타임아웃과 HTTP 타임아웃, 응답 크기 상한을 함께 둔다. OWASP는 타임아웃이 이미 쿼리가 자원을 쓴 뒤에야 걸릴 수 있다고 경고하므로 깊이·개수 제한이 먼저다.
- **배치 공격**: 한 HTTP 요청에 연산 여러 개를 허용한다면 요청당 연산 수를 제한하고, 민감 필드(로그인·OTP·토큰 발급)는 배치 요청에서 막거나 객체 단위 속도 제한을 건다.

### 3.4 비용 기반 제한과 속도 제한의 결합

- OWASP와 graphql.org는 필드·타입에 비용 가중치를 붙여 요청 비용을 추정하고, 최대 비용 초과는 거절하며 통과한 요청의 비용을 클라이언트 예산에서 차감하는 query cost analysis를 말한다. 이를 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)의 토큰 버킷·GCRA와 결합하면 "분당 요청 N개"가 아니라 "분당 비용 C"가 된다. GraphQL에서는 요청 수보다 비용 단위가 맞다.
- Apollo Router를 게이트웨이로 둔다면 `limits` 설정(`max_depth`, `max_height`, `max_aliases`, `max_root_fields`)이 같은 역할을 한다. 다만 v2.19.2(2026-12-03) 보안 패치 중 하나는 `max_root_fields`가 프래그먼트로 선택한 루트 필드를 세지 않아 루트 필드를 무제한으로 고를 수 있던 문제(GHSA-f2gm-xj4w-cvcv)였다. 한도 설정은 패치된 버전에서만 실제로 강제된다.

### 3.5 OWASP GraphQL Cheat Sheet 체크리스트

| 항목 | 내용 | 이 글에서 |
|---|---|---|
| 깊이 제한 | 재귀·순환 쿼리 방어. 리스트 중첩에는 더 낮은 별도 한도 권장 | 3.2 `QueryComplexityLimits.maxDepth` |
| 수량 제한 | `first: 99999999` 같은 요청 차단, 페이지네이션 | 3.3 페이지 상한 |
| 너비·별칭·배치 제한 | 별칭 100개, 배치 공격, 브루트포스 우회 | 3.2 필드 수, 3.3 배치 |
| 비용 분석 | 필드 가중치, 최대 비용, 예산 차감 | 3.4 |
| 속도 제한 | IP·사용자 기준 + 비즈니스 로직 레이어 | 3.4 |
| 타임아웃 | 애플리케이션·인프라 레벨 | 3.3 |
| 입력 검증 | 커스텀 스칼라·enum, allowlist | 3.3 |
| 인가 | 필드·리졸버 접근 제어, `node`/`nodes` IDOR | 5.6 |
| 안전한 기본값 | introspection·GraphiQL 제한, 과도한 오류 금지 | 3.3, 6.2 |

## 4. Persisted Queries — APQ vs 등록형 PQL(Trusted Documents)

### 4.1 두 가지 문제를 구분한다

- **대역폭·지연**: 긴 쿼리 문서를 매 요청마다 보내고 파싱·검증한다. 해시만 보내면 줄어든다.
- **safelisting**: 운영에서 "우리가 승인한 문서만" 실행하게 한다. 악의적인 깊이·별칭 쿼리를 아예 차단한다.
- APQ(Automatic Persisted Queries)는 앞엣것, PQL(Persisted Query List)·Trusted Documents는 뒤엣것을 해결한다. APQ는 클라이언트가 런타임에 임의 문서를 등록하게 허용하므로 **safelisting이 될 수 없다**.

### 4.2 APQ 프로토콜과 실무 함정

- Apollo APQ v1: 클라이언트는 `extensions.persistedQuery = {"version": 1, "sha256Hash": "<64 hex>"}`를 붙인다. 처음 보내는 쿼리는 문서 전체와 해시를 함께 보내고, 라우터는 해시로 검증한 뒤 캐시에 저장한다. 다음부터는 해시만 보내고 캐시에서 문서를 찾는다.
- 캐시 미스: 해시만 보낸 첫 요청은 정상적으로 `PERSISTED_QUERY_NOT_FOUND` 오류를 돌려주고, 클라이언트가 전체 문서와 해시를 다시 보낸다. 해시 불일치는 `PERSISTED_QUERY_HASH_MISMATCH`, APQ 비활성은 `PERSISTED_QUERY_NOT_SUPPORTED`다.
- Apollo Router는 클라이언트 APQ 캐시를 기본 켜 둔다. 메모리 LRU 기본 상한은 512개(`apq.router.cache.in_memory.limit`)이고, 여러 인스턴스면 분산 Redis 캐시로 공유할 수 있다. 서브그래프로 가는 APQ는 기본 꺼짐이다.
- **해시 길이 검증 함정**: v2.16.1(2026-07-21) 전까지 APQ는 클라이언트가 보낸 `sha256Hash`를 길이 확인 없이 `hex::decode`해서, 메가바이트 길이의 hex 문자열로 CPU·메모리를 소진시킬 수 있었다. 지금은 길이가 정확히 64자가 아니면 디코딩 전에 거절하고 일반 `PERSISTED_QUERY_NOT_FOUND`로 처리한다. v2.10.5에도 같은 수정이 백포트됐다. 오래된 Router를 쓰면 바로 올린다.
- APQ는 응답 결과 캐시가 아니라 **문서 캐시**다. 응답 캐싱은 별개다(HTTP 캐싱·Router `response_cache`).

### 4.3 등록형 PQL — 빌드 타임 등록, safelisting, 캐시 예열

- PQL(Persisted Query List)은 클라이언트 빌드 시점에 연산 목록(문서 + ID)을 만들어 서버(GraphOS)에 등록하고, 클라이언트는 ID(보통 해시)로 연산을 보내는 방식이다. graphql.org는 이를 trusted documents라 부르며, GraphQL over HTTP 사양으로 표준화 작업이 진행 중이라고 설명한다.
- 빌드 타임 등록이므로 **허용 목록(safelist)**이 된다. 승인되지 않은 연산은 `PERSISTED_QUERY_NOT_IN_LIST`, ID가 필수인데 자유 문서를 보내면 `PERSISTED_QUERY_ID_REQUIRED`다.
- Router는 쿼리 플랜 캐시를 데울 수 있다(`experimental_prewarm_query_plan_cache.on_reload`). 배포 직후 첫 사용자 지연을 줄이는 데 쓴다.
- 공개 API(제3자 클라이언트)에는 safelisting을 쓸 수 없다. graphql.org도 trusted documents는 1st-party 클라이언트용이라고 못 박는다. 공개 API라면 3장의 제한과 인가로 간다.

### 4.4 네 단계 보안 수준과 점진적 도입

| 단계 | 설정 | 동작 | 넘어가는 조건 |
|---|---|---|---|
| Allow operation IDs | `persisted_queries.enabled: true` | ID를 주면 쓰고, 자유 문서도 그대로 허용. APQ와 함께 쓸 수 있음 | 클라이언트가 PQL 배포를 시작 |
| Audit mode | `+ log_unknown: true` | 미등록 연산을 WARN 로그로 남김 | 로그에서 미등록 연산이 사라짐 |
| Safelisting | `safelist.enabled: true`, `apq.enabled: false` | 등록된 연산만, ID 또는 문서 문자열 허용 | 모든 클라이언트가 ID 전송 준비 |
| Safelisting with IDs only | `+ safelist.require_id: true` | 문서 문자열 거절, ID만 허용 | — |

```yaml
persisted_queries:
  enabled: true
  log_unknown: true
  safelist:
    enabled: true
    require_id: false
apq:
  enabled: false # safelisting과 APQ는 함께 쓸 수 없다
```

- safelisting을 켤 때는 **APQ를 반드시 끈다**. APQ가 클라이언트가 런타임에 문서를 등록하는 통로라서다. 이 조합을 빠뜨리면 safelist가 무력화된다.
- 단계별 요구 버전은 Router v1.32.0 이상이다(그 이전 이름은 `preview_persisted_queries`). `log_unknown`은 safelisting 중에도 켜 두면 거절된 연산을 볼 수 있다. 개별 요청은 Rhai 스크립트·코프로세서로 safelist 강제를 예외 처리할 수 있다(예: 내부 디버그 요청).
- 어느 단계로 가든, 클라이언트와 서버를 함께 배포하는 파이프라인이 먼저다. 클라이언트가 새 연산을 쓰는데 PQL 등록이 빠지면 safelisting 단계에서 그 요청이 거절된다.

### 4.5 HTTP GET·QUERY, CDN 캐시와의 결합

- APQ는 기본 POST 본문에 해시를 싣는다. HTTP GET으로 보내면 쿼리 문자열에 `extensions`(해시)만 담기고 URL이 짧고 늘 같아져 CDN·중간 캐시에 유리하다. Spring for GraphQL 2.1도 HTTP GET을 지원하지만 기본은 꺼져 있고 `spring.graphql.http.methods`로 켠다(5.3절). GET은 변수에 민감 정보가 있으면 로그·브라우저 기록·Referer에 남는다는 점을 먼저 본다.
- CDN 캐시 무효화는 [HTTP 캐싱과 CDN 실무 설계](/posts/http-caching-cdn-design/)의 `Cache-Control`·`ETag`·`Vary` 규칙을 따른다. Apollo Router v2.18.0(2026-09-30)은 `response_cache.cdn_invalidation`으로 `Cache-Tag` 응답 헤더를 내보내 CDN 태그 기반 퍼지에 쓸 수 있게 했다(기본 꺼짐, `max_bytes` 기본 16,384). 같은 버전은 `@defer` 지연 페치를 `is_deferred` 텔레메트리 선택자로 구분하고, JWT 인증 오류 메시지를 `RedactedError`로 가리는 옵션도 넣었다(허용 알고리즘·issuer·audience 노출 방지).
- Router v2.19.0(2026-10-22)은 커넥터 응답 캐싱에 `Cache-Control` 의미론과 `cache_key_headers` 명시를 요구한다. 헤더 목록을 빠뜨리면 다른 사용자의 응답이 섞일 수 있다는 점이 문서에 적혀 있다.

### 4.6 Spring for GraphQL 쪽 구현

- Spring for GraphQL은 APQ 프로토콜 핸들러를 내장하지 않는다. 파싱·검증 비용은 GraphQL Java `PreparsedDocumentProvider`로 줄인다. Spring 문서는 `ApolloPersistedQuerySupport`를 예로 든다(`GraphQlSource.Builder#configureGraphQl`에서 `graphQLBuilder.preparsedDocumentProvider(...)`).
- 게이트웨이를 둘 수 있으면 APQ·PQL·safelisting·비용 제한을 Apollo Router에 맡기고, Spring 서비스는 필드 인가와 데이터 로딩에 집중하는 분리가 깔끔하다. 게이트웨이가 없다면 `WebGraphQlInterceptor`에서 `extensions`의 `persistedQuery`를 읽어 해시→문서 맵을 검증하고, 허용 목록 밖이면 오류를 돌려주는 식으로 직접 만든다. 어느 쪽이든 **등록되지 않은 문서를 실행하지 않는 경로**를 테스트로 남긴다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant R as Apollo Router
  participant S as 서브그래프
  C->>R: APQ 해시만 담은 요청 version 1 sha256Hash
  R-->>C: PERSISTED_QUERY_NOT_FOUND
  C->>R: 전체 쿼리와 sha256Hash 재전송
  R->>R: 해시 일치 검증 후 캐시 저장
  R->>S: 검증된 쿼리 플랜 실행
  S-->>R: 결과
  R-->>C: data와 errors
  C->>R: 다음 요청은 해시만 전송
  R->>S: 캐시에서 문서 조회 후 실행
  S-->>R: 결과
  R-->>C: 응답
  Note over R: safelist 모드에서는 등록된 ID 밖의 요청을 PERSISTED_QUERY_NOT_IN_LIST로 거절
```

### 4.7 Router v2.19.2 보안 패치 7건 (2026-12-03)

| GHSA | 문제 | 영향과 대응 |
|---|---|---|
| GHSA-f2gm-xj4w-cvcv | `limits.max_root_fields`가 인라인·명명 프래그먼트로 선택한 루트 필드를 세지 않음 | 프래그먼트로 루트 필드를 무제한 선택 가능. 2.19.2 |
| GHSA-fwm7-w7w6-x4wm | `@interfaceObject` 필드의 `@requires`·`@fromContext` 전이 접근 제어 미검사 | 슈퍼그래프 재구성 필요. Router만 올려서는 해결되지 않음 |
| GHSA-273f-mp67-f4rw | `@requiresScopes`·`@policy` 값이 문자열 리스트의 리스트가 아니면 무시 | 요구사항이 없는 것으로 처리되는 우회. 2.19.2와 재구성 |
| GHSA-jgwr-x8v6-6q65 | 유니온 멤버를 명명 프래그먼트로 선택할 때 인가 필터 누락 | 미허가 필드 선택 가능. 2.19.2 |
| GHSA-h49w-hrj5-v553 | `@defer` 안의 `@skip`·`@include`에서 쿼리 플래너 패닉 | 특정 연산이 패닉. 2.19.2 |
| GHSA-2f9q-v356-mm6g | 쿼리 중복 제거가 Rhai·코프로세서 훅 전에 판단 | 훅이 바꾼 요청까지 같은 요청으로 취급. 2.19.2 |
| GHSA-j3fq-jx5v-cfv3 | 커넥터 문자열 메서드가 바이트 단위로 계산 | 비ASCII 문자열 결과가 바뀌는 동작 변경. 2.19.2 |

- 이 이력은 "게이트웨이 보안은 라우터 버전에 붙어 있다"는 것을 보여 준다. safelist·비용 제한·인가 필터 대부분이 Router 기능이므로, [인가(Authorization) 실무 설계](/posts/authorization-rbac-abac-rebac-design/)에서 본 다층 방어를 Router 버전 관리와 함께 둔다.

## 5. Spring for GraphQL 2.1 실무 구성

### 5.1 기준선과 버전 매트릭스

- 2026-12 중순 기준: Spring Boot **4.2.1**(2026-12-18)이 Spring for GraphQL **2.1.1**, GraphQL Java **26.2**, java-dataloader **6.0.0**, Spring Framework **7.1.1**, Spring Security **7.2.1**을 관리한다(Maven POM 확인). Boot 4.2.0(2026-11-19)은 Spring for GraphQL 2.1.0 / GraphQL Java 26.1이다.
- Boot 4.0.x~4.1.x 라인(4.1.4·4.0.11, 2026-12-18)은 Spring for GraphQL **2.0.8**(2026-12-17)과 GraphQL Java **25.2**를 관리한다. 2.0.8도 2.1.1과 같은 두 버그 수정(#1587·#1588, #1576·#1575)을 백포트했다.
- 세대 구분: Spring for GraphQL 2.1.x = Boot 4.2.x / GraphQL Java 26.0+, 2.0.x = Boot 4.0~4.1 / GraphQL Java 25.0+, 1.4.x = Boot 3.5 / GraphQL Java 24.0+.
- 2.1.1의 실질 효용: SSE 구독 종료 이벤트 실패 시 조용한 취소(#1576), WebFlux WebSocket의 unsolicited PONG 처리(#1575), GraphQL Java 26.2의 Guava 33.8.0 업그레이드(CVE-2026-102554 스캐너 대응. GraphQL Java 자체 요청 처리에는 무영향).

### 5.2 보안 패치 3종 — 2.0.4(2026-06-10)가 막은 것

| CVE | 결함 | 취약 조건 | 수정 |
|---|---|---|---|
| CVE-2026-41699 (HIGH) | paginated(Connection) 쿼리 처리의 Unsafe Deserialization. 조건이 맞으면 원격 코드 실행 | Connection 필드 노출 + 클래스패스에 역직렬화 악용 가능 클래스 | 2.0.4 / 1.4.6 |
| CVE-2026-41700 (HIGH) | Cross-Site WebSocket Hijacking | WebSocket 전송 켜짐 + 쿠키 세션 인증 + WebSocket 수준 Origin 검증 미구성 | 2.0.4 / 1.4.6 |
| CVE-2026-41856 (HIGH) | `@Controller` 데이터 페처의 타입 계층에서 메서드 어노테이션 탐지 누락 | Spring Security + `@EnableMethodSecurity` + `@Controller` 타입 계층 사용 시 인가 어노테이션이 런타임에 무시될 수 있음 | 2.0.4 / 1.4.6 |

- 영향 범위는 2.0.0~2.0.3, 1.4.0~1.4.5, 1.2.0~1.3.8이다. 2.0.4 이상(지금은 2.1.1·2.0.8)을 쓰면 해결된다. 페이지네이션과 필드 인가를 함께 쓰는 서비스라면 특히 먼저 올린다. CVE-2026-41856은 [인가 실무](/posts/authorization-rbac-abac-rebac-design/)에서 본 `@PreAuthorize` 보호가 GraphQL 컨트롤러 계층에서 어긋날 수 있었던 사례다.

### 5.3 전송 계층 2.1 — HTTP GET·QUERY, 연산 타입 제한, OPTIONS

- 2.1.0-M1(2026-09-24)의 신규 기능: HTTP GET(#1450), HTTP QUERY(RFC 10008, #1505), 전송별 허용 연산 타입 제한(#1506·#1507), WebSocket 세션당 최대 구독 수(#1502), 설정 시점의 미지원 HTTP 메서드 거절(#1526). 2.1.0(2026-11-19)은 GraphiQL 6.0.1과 HTTP OPTIONS 지원(#1552)을 추가했다.
- Boot 설정:

```yaml
spring:
  graphql:
    http:
      path: /graphql
      methods: [POST, QUERY]   # 기본은 POST. GET을 더하려면 GET 포함
      sse:
        methods: [POST]
        timeout: 60s
    websocket:
      path: /graphql-ws        # 미설정이면 WebSocket 엔드포인트가 꺼진다
      connection-init-timeout: 10s
      keep-alive: 30s
```

- HTTP GET 규칙: 쿼리 문자열의 `query`·`operationName`은 일반 파라미터, `variables`·`extensions`는 JSON 문자열이다. 빈 `variables`·`extensions`는 없는 것과 같다. **GET으로 mutation을 보내면 405와 `Allow` 헤더**, QUERY로 mutation을 보내면 422(Unprocessable Content)이고 `Allow` 헤더는 없다.
- 주의: GET은 `Content-Type` 헤더가 없는 CORS simple request가 될 수 있고, Spring Security `CsrfFilter`도 GET을 안전 메서드로 봐서 CSRF 토큰을 요구하지 않는다. 반대로 QUERY는 safe 메서드가 아니어서 CORS 프리플라이트와 CSRF 토큰을 요구한다. POST에서 CSRF를 꺼 뒀던 앱이 QUERY로 옮기면 토큰이 필요해진다.
- 전송별 연산 타입 제한은 `ExecutionGraphQlRequest`에 허용 연산 타입을 실어 보내고, 실행 직전 커스텀 `Instrumentation`이 검사한다. 허용되지 않은 타입은 `OperationNotSupported` 오류 타입으로 거절되고 HTTP 상태로 반영된다. "HTTP POST는 query·mutation까지, subscription은 SSE·WebSocket에서만"이 기본 원칙이다.
- `spring.graphql.http.methods`(기본 POST)와 `spring.graphql.http.sse.methods`(기본 POST)는 Boot 4.2.0에서 추가됐다.

### 5.4 WebSocket — graphql-ws와 세션당 구독 한도

- Boot는 `spring.graphql.websocket.path`를 설정해야 WebSocket 엔드포인트를 노출한다(서블릿 앱은 `spring-boot-starter-websocket` 추가, WebFlux는 별도 의존성 없음). 프로토콜은 graphql-ws이고, 구독 외에 일반 쿼리에 WebSocket을 쓸 수도 있다.
- 2.1의 `maxSubscriptionsPerSession`(기본 -1, 무제한): 세션당 동시 구독 수다. 한도에 닿으면 세션을 닫는다. Boot 4.2의 `spring.graphql.websocket.*` 속성은 `path`·`connection-init-timeout`(기본 60s)·`keep-alive`만 노출하므로, 이 옵션은 `GraphQlWebSocketHandler` 빈을 직접 등록해 켠다(자동 구성은 `@ConditionalOnMissingBean`이다).

```java
@Bean
GraphQlWebSocketHandler graphQlWebSocketHandler(WebGraphQlHandler handler,
                                                HttpMessageConverter<Object> jsonConverter) {
    return GraphQlWebSocketHandler.builder(handler, jsonConverter, Duration.ofSeconds(10))
            .maxSubscriptionsPerSession(20)
            .keepAliveDuration(Duration.ofSeconds(30))
            .build();
}
```

- MVC는 WebSocket 메시지 버퍼 크기를 Jakarta WebSocket `ServerContainer.setDefaultMaxTextMessageBufferSize`로 정한다. WebFlux는 기반 서버 설정을 따른다.
- 2.1.1의 WebFlux PONG 수정(#1575)은 연결 유지용 제어 프레임을 받았을 때 세션이 닫히던 버그다. 실시간 구독 설계는 [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)와 함께 본다.

### 5.5 예외 처리 — 마스킹, `@GraphQlExceptionHandler`, 상태 코드의 경계

- 미해결 예외는 기본적으로 `ErrorType.INTERNAL_ERROR`로 분류되고, 응답 메시지는 카테고리 이름과 `executionId`만 담은 불투명한 문장이다(구현 세부 누출 방지). 미해결 예외는 `executionId`와 함께 ERROR 레벨로 로그되고, 해결된 예외는 DEBUG 레벨로 로그된다. 이 `executionId`가 클라이언트 응답과 서버 로그를 잇는 연결고리다.
- `@GraphQlExceptionHandler`는 컨트롤러 안에서는 그 컨트롤러의 예외에만, `@ControllerAdvice`에서는 전체 컨트롤러에 적용된다. `GraphQlErrorBuilder`를 인자로 받아 `ErrorType`(BAD_REQUEST·UNAUTHORIZED·FORBIDDEN·NOT_FOUND·INTERNAL_ERROR)과 메시지를 정하고 `GraphQLError`·`Collection<GraphQLError>`·`void`·`Mono` 등을 돌려준다.
- 컨트롤러가 아닌 `DataFetcher`의 예외는 `DataFetcherExceptionResolver`(또는 `DataFetcherExceptionResolverAdapter`) 빈으로 해결한다. 여러 리졸버는 순서대로 호출되고 하나가 해결하면 멈춘다.
- **요청 수준 오류는 `DataFetcherExceptionResolver`가 잡지 못한다.** 파싱·검증 오류는 실행 전에 나므로 `WebGraphQlInterceptor`에서 `ExecutionResult`를 보고 변환한다. 깊이·필드 한도 초과(3.2절)도 이 경로다.
- GraphQL의 오류는 HTTP 상태가 아니라 `errors[]`로 온다. REST의 RFC 9457 Problem Details와 다르므로([Spring Boot 예외 처리와 RFC 9457 Problem Details 실무 설계](/posts/spring-boot-error-handling-problem-details/)), 클라이언트와 모니터링은 `errors[].extensions.classification`과 `graphql.outcome`을 봐야 한다.
- GraphQL Java 26.0은 `DataFetcherExceptionHandler`가 예외를 오류로 매핑한 **뒤의** `DataFetcherResult`를 관측하는 instrumentation 훅(`onExceptionHandled`, #4206·#4207)을 넣었다. 예외 로깅·메트릭을 여기에 붙이면 마스킹 이후 결과를 본다.

### 5.6 필드 수준 인가와 컨텍스트 전파

- HTTP URL 보안은 `/graphql` 엔드포인트 하나를 통째로 막을 뿐, 같은 URL로 들어오는 서로 다른 연산·필드를 구분하지 못한다. 필드 단위 인가는 **데이터를 가져오는 서비스 메서드에 `@PreAuthorize`·`@Secured`**를 붙여 한다. Spring for GraphQL의 Context Propagation이 보안 컨텍스트를 데이터 페칭 수준까지 전달해 준다.
- 리졸버가 직접 DB를 읽지 않고 서비스 계층을 지나게 해야 인가·트랜잭션·캐시가 한 자리에 모인다. `@BatchMapping`도 내부적으로 DataFetcher이므로 같은 원칙이 적용된다.
- 2.0.4 이전에는 타입 계층의 `@Controller`에서 인가 어노테이션이 무시될 수 있었다(5.2절). 어노테이션 인가를 쓰면 버전을 올리고, 컨트롤러 상속 구조에 `@PreAuthorize`를 두는 테스트를 남긴다.
- 인가 모델 선택(RBAC·ABAC·ReBAC)과 PDP 호출은 [인가(Authorization) 실무 설계](/posts/authorization-rbac-abac-rebac-design/)에서 다룬 내용을 그대로 쓴다. GraphQL은 모든 필드가 한 엔드포인트를 지나므로 "엣지뿐 아니라 노드에서도 검사"하라는 OWASP 권고가 더 중요해진다.

## 6. 실무 관측성·에러 처리·운영 체크리스트

### 6.1 Micrometer 관측 — 무엇을 이름으로 남기나

- `GraphQlObservationInstrumentation`(`org.springframework.graphql.observation`)을 등록하면 `ObservationRegistry`가 있을 때 세 종류 observation이 나온다: `graphql.request`(전송 공통), `graphql.datafetcher`(비자명한 데이터 페칭만 — Java 객체 프로퍼티 읽기는 제외), `graphql.dataloader`(`@BatchMapping`과 수동 등록 DataLoader).
- 공통 키: `graphql.operation.type`(query·mutation·subscription, 파싱 실패 시 operation), `graphql.outcome`(SUCCESS / REQUEST_ERROR / INTERNAL_ERROR), `graphql.execution.id`(고카디널리티), `graphql.operation.name`(클라이언트 제공, 고카디널리티).
- datafetcher: `graphql.error.type`, `graphql.field.name`, `graphql.outcome`, `graphql.field.path`(예: `/bookById`, 고카디널리티). dataloader: `graphql.error.type`, `graphql.loader.name`, `graphql.outcome`, `graphql.loader.size`(고카디널리티).
- **operation name과 field path는 클라이언트가 정한다.** 메트릭 태그로 쓰면 카디널리티 폭발이 일어난다. span 속성·로그 필드에 두고, 메트릭은 operation type·outcome 같은 저카디널리티 키나 화이트리스트로 묶는다.
- 트레이싱은 전송 계층(HTTP) 계측이 부모 observation을 GraphQL 컨텍스트의 `micrometer.observation` 키로 넘겨 주는 구조다. GraphQL 안쪽 observation이 그 부모에 붙는다. Spring Boot 4의 OTel 설정·전파·샘플링은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)를 따르고, 2.1.1은 Micrometer 1.18.1 / Tracing 1.8.1을 쓴다.
- 2.0.4에서 DataLoader가 null을 반환할 때 observation이 닫히지 않던 버그(#1448)가 고쳐졌다. DataLoader 지표가 실제와 다르면 버전부터 본다.

### 6.2 부분 실패와 Federation 경계

- GraphQL 응답은 `data`와 `errors`가 함께 올 수 있다. non-null 필드에서 오류가 나면 그 null이 가장 가까운 nullable 부모까지 전파된다. 클라이언트는 `data`가 부분적으로 비어 있을 수 있다는 전제로 화면을 설계한다.
- Federation(서브그래프 여러 개)에서는 한 서브그래프의 실패가 다른 서브그래프의 성공한 `data`와 함께 `errors[]`에 나타난다. Spring for GraphQL 2.0.7(2026-11-19)은 Federation 요청의 기본 예외 처리를 개선했다(#1514).
- 게이트웨이의 오류 노출은 별도 정책이다. Apollo Router는 서브그래프 오류 포함 설정에 따라 기본적으로 상세를 가린다. v2.18.0의 `RedactedError`(JWT 인증 오류를 "Authentication failed"로 통일)처럼 실패 이유·알고리즘·issuer·audience를 밖으로 내보내지 않으면서 내부에는 `authentication.jwt.failure_code`를 남기는 방식이 좋다.
- 서비스 간 추적은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)처럼 traceparent를 전파해 GraphQL 요청 → DataLoader 배치 → DB·서브그래프 호출을 한 트레이스로 묶는다. DataLoader 배치 함수는 컨텍스트 전파를 지원하지만, 직접 만든 Executor에서 컨텍스트를 잃지 않는지 확인한다.
- `@GraphQlExceptionHandler`로 도메인 예외를 `NOT_FOUND`·`BAD_REQUEST`로 매핑하고, 내부 예외·스택 트레이스·SQL 메시지는 응답에 넣지 않는다. 서버 로그에는 `executionId`·operation name·trace ID를 함께 남겨 상관추적이 되게 한다.

### 6.3 지표와 알림

- 연산별 지연(p50·p95·p99)과 오류율(`graphql.outcome`) — 연산 이름은 화이트리스트·상위 N개로 제한한다.
- 거절 수: `MaxQueryDepthExceeded`·`MaxQueryFieldsExceeded` 비율, Router의 `MAX_ROOT_FIELDS_LIMIT` 같은 limit 거절, APQ 미스(`PERSISTED_QUERY_NOT_FOUND`)율, safelist 거절(`PERSISTED_QUERY_NOT_IN_LIST`·`PERSISTED_QUERY_ID_REQUIRED`) 수.
- DataLoader: 배치 크기 분포(`graphql.loader.size`), 배치 호출 수 대비 데이터 소스 쿼리 수, 로더별 오류율.
- 리소스: DB 커넥션 풀 대기, 배치 함수 실행 시간, 응답 크기.

### 6.4 도입 전 점검 흐름도

```mermaid
flowchart TD
  A["출시 전 점검 시작"] --> B["깊이·필드 한도를 스키마에 맞게 낮췄는가?"]
  B -->|"아니오"| B1["WebGraphQlInterceptor에서 요청별 QueryComplexityLimits 설정"]
  B -->|"예"| C["모든 리스트 필드에 페이지 크기 상한이 있는가?"]
  C -->|"아니오"| C1["리졸버와 인자 검증에서 first·limit 상한 강제"]
  C -->|"예"| D["N+1 경로마다 요청 스코프 DataLoader가 있는가?"]
  D -->|"아니오"| D1["BatchLoaderRegistry 등록과 캐시 키·테넌트 점검"]
  D -->|"예"| E["Persisted Queries나 safelisting을 켰는가?"]
  E -->|"아니오"| E1["감사 모드 log_unknown으로 시작"]
  E -->|"예"| F["Spring for GraphQL 2.1.1과 GraphQL Java 26.2 이상인가?"]
  F -->|"아니오"| F1["2.0.4 보안 패치 3종 포함 버전으로 올리기"]
  F -->|"예"| G["운영 배포와 지표·알림 연결"]
  F1 --> G
```

### 6.5 체크리스트

- [ ] 스키마의 리스트 필드마다 페이지 크기 상한이 있고, 리졸버에서 강제한다
- [ ] `QueryComplexityLimits`를 스키마에 맞게 낮추고 `WebGraphQlInterceptor`로 요청별 적용했다(기본 100/100,000에 맡기지 않는다)
- [ ] 별칭·배치(한 요청 다중 연산) 제한과 민감 필드 보호가 있다
- [ ] N+1 경로마다 `@BatchMapping` 또는 `BatchLoaderRegistry`가 있고, DataLoader는 요청 스코프다
- [ ] DataLoader 캐시 키에 권한·테넌트가 반영되거나 요청 범위로만 캐시한다
- [ ] 운영에서 introspection·GraphiQL·스키마 프린터가 꺼져 있거나 인증 뒤에 있다
- [ ] Spring for GraphQL 2.1.1(또는 2.0.8) 이상, GraphQL Java 26.2(또는 25.2) 이상이고 2.0.4 보안 패치 3종을 포함한다
- [ ] HTTP GET·QUERY를 켰다면 mutation 차단(405·422), CSRF, 민감 변수 로그 노출을 확인했다
- [ ] 예외가 `ErrorType`과 `executionId`로 마스킹되고, 요청 수준 오류는 인터셉터에서 다룬다
- [ ] 필드·리졸버 수준 인가(`@PreAuthorize` 등)가 서비스 계층에 있다
- [ ] 게이트웨이(Apollo Router 등)를 쓴다면 safelisting 단계·Router 패치 버전·슈퍼그래프 재구성을 관리한다
- [ ] `graphql.request`·`graphql.outcome`·DataLoader 지표로 알림을 걸고, operation name을 메트릭 태그로 쓰지 않는다

GraphQL의 유연함은 공짜가 아니다. 필드를 고르는 자유를 클라이언트에 준 만큼, 서버는 **요청의 모양을 제한하고(3장), 데이터를 묶어 읽고(2장), 실행할 문서를 좁히고(4장), 오류와 지연을 볼 수 있게(6장)** 만들어야 한다. Spring for GraphQL 2.1과 GraphQL Java 26은 그중 깊이·필드 한도와 전송 제약, 보안 패치를 프레임워크 안으로 가져왔다. 나머지는 스키마 설계와 운영 정책의 몫이다.
