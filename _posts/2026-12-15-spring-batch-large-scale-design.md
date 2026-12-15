---
layout: post
title: "Spring Batch 6 대용량 배치 실무 설계 — Reader 선택부터 Retry·Skip 트랜잭션 함정, 로컬 청킹·파티셔닝까지"
summary: "1,200만 건 리마인드 배치가 6시간을 넘긴 날, 원인은 Spring Batch 6의 바뀐 청크 모델이었습니다. Reader 선택과 Keyset 페이징, 제자리 재시도가 만드는 트랜잭션 함정, retryLimit 의미 변경, 로컬 청킹·파티셔닝까지 정리합니다."
image: /img/og/spring-batch-large-scale-design.png
image_alt: "Spring Batch 6 대용량 배치 실무 설계 — Reader 선택부터 Retry·Skip 트랜잭션 함정, 로컬 청킹·파티셔닝까지"
category: 개발
lang: ko
ref: spring-batch-large-scale-design
---

<dl class="facts">
  <div><dt>Batch 6.0</dt><dd>2025<small>.12</small></dd></div>
  <div><dt>retryLimit</dt><dd>재시도</dd></div>
  <div><dt>Reader</dt><dd>Keyset</dd></div>
  <div><dt>병렬 표준</dt><dd>파티션</dd></div>
</dl>

## “1,200만 건인데 6시간이 걸렸습니다”

정산 리마인드 메일을 보내는 배치였습니다. 대상 회원 1,200만 명, 청크 크기 1,000, 걸린 시간 6시간 20분. 어제는 40분이었습니다. 바뀐 것은 **Spring Boot 3.5에서 4.0으로 올린 것** 하나였습니다.

로그를 열어 보니 청크 하나가 끝날 때마다 `select count(*)` 가 한 번씩 더 찍혔고, 페이지가 뒤로 갈수록 청크 처리 시간이 단조 증가했습니다. 3,000번째 페이지 근처에서는 청크 한 개에 4초가 걸렸습니다. 원인은 세 가지였습니다.

1. `RepositoryItemReader` + `Pageable` 조합이 **OFFSET 페이징**이라 뒤로 갈수록 느려졌습니다.
2. `JpaItemWriter`가 **`merge()` 기본값**이라 신규 INSERT인데도 건마다 SELECT가 나갔습니다.
3. `retryLimit(3)`이 5.x에서는 “총 3회 시도”였는데 6.x에서는 **“재시도 3회(총 4회)”** 로 바뀌어, 실패한 청크가 한 번 더 돌았습니다.

Spring Batch 6는 단순한 버전업이 아닙니다. 도메인 모델이 불변으로 바뀌었고, 청크 처리 엔진이 새로 구현됐고, 재시도가 **같은 트랜잭션 안에서 제자리로** 도는 방식으로 바뀌었습니다. 5.x 감각으로 튜닝한 값들이 6.x에서 다르게 동작하는 지점이 꽤 많습니다.

이 글은 대용량 배치에서 실제로 막히는 순서대로 정리합니다.

1. **Boot 4 / Batch 6에서 무엇이 바뀌었고, 어떤 스타터를 골라야 하는가** (1장)
2. **Reader: Cursor는 언제 쓰고, Paging은 왜 Keyset이어야 하는가** (2장)
3. **Writer: `JdbcBatchItemWriter`와 `JpaItemWriter`의 실제 차이** (3장)
4. **Retry·Skip이 트랜잭션과 만나는 지점 — 이 글의 핵심** (4장)
5. **Multi-threaded Step / 로컬 청킹 / 파티셔닝 중 무엇을 고를 것인가** (5장)
6. **운영 체크리스트** (6장)

## 1. Spring Boot 4 + Spring Batch 6의 뼈대

### 1.1 스타터가 둘로 갈라졌다

Spring Batch 6.0은 2025년 12월에 GA 됐고, 6.1은 2026년 11월 19일에 나왔습니다. 최소 Java 버전은 17로 그대로지만, 의존하는 프레임워크가 한 세대 올라갑니다 — Spring Framework 7, Spring Integration 7, Spring Data 4, Spring AMQP 4, Spring for Apache Kafka 4, Micrometer 1.16.

가장 먼저 부딪히는 변화는 **스타터 분리**입니다.

```gradle
// 인메모리(리소스리스) 배치 — 메타데이터를 어디에도 남기지 않는다
implementation 'org.springframework.boot:spring-boot-starter-batch'

// JDBC 메타데이터(BATCH_* 테이블)가 필요하면 이쪽
implementation 'org.springframework.boot:spring-boot-starter-batch-jdbc'
```

Boot 4.0부터 `spring-boot-starter-batch`만 넣으면 **`ResourcelessJobRepository`** 가 기본입니다(3.4/Batch 5.2에서 도입된 것을 6.0이 기본값으로 승격). DataSource 빈이 있어도 자동으로 JDBC 저장소로 바뀌지 않습니다. 명시적으로 opt-in 해야 합니다.

이게 운영에서 무엇을 뜻하는지가 중요합니다.

| | `ResourcelessJobRepository` (기본) | JDBC `JobRepository` |
|---|---|---|
| 재시작(`restart`) | 불가 — ExecutionContext가 없다 | 가능, 실패 지점부터 |
| 완료된 잡의 중복 실행 판정 | 없음(매번 새 실행) | `JobInstanceAlreadyCompleteException` |
| 여러 인스턴스(파드) 동시 실행 | 인스턴스마다 따로 논다 | DB가 단일 진실 |
| 실행 이력 조회 | 없음 | `BATCH_*` 테이블 |
| 테스트 | `JobRepositoryTestUtils`가 `UnsupportedOperationException` | 정상 |

`JobRepositoryTestUtils.removeJobExecutions()` 는 내부에서 `deleteJobExecution()` 을 부르는데, 리소스리스 구현은 이 메서드를 지원하지 않습니다. 테스트에서 초기화가 필요하면 `@DirtiesContext` 로 컨텍스트를 새로 띄우는 쪽이 현실적입니다. Boot 4는 테스트 스타터도 `spring-boot-starter-batch-test` / `spring-boot-starter-batch-jdbc-test` 로 갈라 두었으니, 본 스타터와 짝을 맞춰야 합니다.

**운영 배치라면 `spring-boot-starter-batch-jdbc` 입니다.** 어떤 이유로 리소스리스를 쓰는 게 아니라면, 재시작과 중복 실행 판정을 포기할 이유가 없습니다.

```mermaid
flowchart TB
  A["spring-boot-starter-batch"] --> B{"배치 메타데이터를 DB에 남기는가"}
  B -->|"아니오 — 단발성·테스트"| C["ResourcelessJobRepository<br/>재시작·중복 판정 없음"]
  B -->|"예 — 운영"| D["spring-boot-starter-<br/>batch-jdbc"]
  D --> E{"자동구성인가 직접 구성인가"}
  E -->|"자동구성"| F["spring.batch.jdbc.* 프로퍼티<br/>BATCH_* 테이블 자동 생성"]
  E -->|"직접 구성"| G["@EnableBatchProcessing<br/>+ @EnableJdbcJobRepository"]
  G --> H["JdbcDefaultBatch<br/>Configuration 상속"]
```

### 1.2 설정 방식: `@EnableBatchProcessing`은 이제 “공통”만 담당한다

5.x에서 `@EnableBatchProcessing` 은 JDBC 기반 인프라와 묶여 있었습니다. 6.0에서는 역할이 갈라집니다.

```java
// v5
@EnableBatchProcessing(dataSourceRef = "batchDataSource", taskExecutorRef = "batchTaskExecutor")

// v6
@EnableBatchProcessing(taskExecutorRef = "batchTaskExecutor")
@EnableJdbcJobRepository(dataSourceRef = "batchDataSource")
```

`EnableJdbcJobRepository` / `EnableMongoJobRepository` 가 저장소별 설정을 맡고, `@EnableBatchProcessing` 은 공통 속성만 봅니다. 프로그램 방식이면 `DefaultBatchConfiguration` 대신 **`JdbcDefaultBatchConfiguration`** 을 상속합니다.

여기서 함정이 하나 있습니다. **Boot 자동구성을 쓰고 싶다면 `@EnableBatchProcessing` 을 붙이면 안 됩니다.** `BatchJdbcAutoConfiguration` 은 `@ConditionalOnMissingBean(value = DefaultBatchConfiguration.class, annotation = EnableBatchProcessing.class)` 조건으로 물러나기 때문에, 두 방식을 섞으면 스키마 초기화(`spring.batch.jdbc.initialize-schema`)까지 직접 책임져야 합니다.

### 1.3 인터페이스가 합쳐졌다

- `JobRepository extends JobExplorer` — `JobExplorer` 빈을 따로 만들 필요가 없고, 이제 deprecated입니다.
- `JobOperator extends JobLauncher` — `JobLauncher` 빈도 deprecated, 실행은 `JobOperator` 로.
- `MapJobRegistry` 는 **선택 사항**이 됐습니다. 빈으로 등록하면 컨텍스트의 잡을 스스로 채웁니다(`JobRegistrySmartInitializingSingleton` 은 deprecated).
- `JobOperatorFactoryBean` 과 tasklet·chunk Step의 **트랜잭션 매니저 설정이 선택 사항**이 됐습니다.
- `BatchConfigurer` 는 이미 제거됐습니다.

### 1.4 도메인 모델이 불변으로 바뀌었다

- `JobParameter` 가 **record**가 됐습니다. 이름이 파라미터 자체에 들어갑니다(`JobParameters` 는 이제 `Map` 이 아니라 `Set`).
- 엔티티 ID가 `Long` → **`long`** 으로 바뀌었습니다. null 검사로 “저장 전”을 판별하던 코드는 컴파일부터 막힙니다.
- **Reader/Writer를 기본 생성자 + setter로 만들 수 없습니다.** 필수 의존성은 생성자에서 받아야 합니다. 다행히 `*Builder` 는 그대로 있으니, 커스텀 아티팩트만 생성자 주입으로 고치면 됩니다.
- 실행 이력을 “얕게” 조회할 수 없습니다. 잡 인스턴스를 오래 들고 있지 말고, 단일 JVM에서 한 잡만 도는 관행을 지키는 게 안전합니다.

스키마도 하나 바뀝니다. 시퀀스 `BATCH_JOB_SEQ` → **`BATCH_JOB_INSTANCE_SEQ`**. 6.0용 마이그레이션 스크립트가 `spring-batch-core/src/main/resources/org/springframework/batch/core/migration/6.0` 에 들어 있습니다. 그리고 **5.x에서 실패한 잡 인스턴스는 6.x에서 재시작할 수 없습니다** — 파라미터 직렬화 포맷이 달라졌기 때문입니다. 올리기 전에 실패 인스턴스를 정리하거나 성공시켜 두어야 합니다.

### 1.5 새 청크 모델

```java
// 레거시(5.x 구현) — v6 전체에서 deprecated로 유지
new StepBuilder("step", jobRepository).<Member, Mail>chunk(1000, transactionManager)

// 새 구현
new StepBuilder("step", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .build();
```

`chunk(int)` 로 시작하는 새 모델은 **청크 처리 엔진 자체가 다릅니다.** 레거시 `chunk(int, PlatformTransactionManager)` 는 v6 내내 deprecated 상태로 남아 5.x 동작을 유지하지만, “유지보수되지 않는” 코드입니다. 아래 4장의 재시도·리스너 동작 차이는 전부 **새 모델 기준**이고, 레거시 메서드를 쓰면 옛 동작이 그대로 남습니다. 이 사실이 마이그레이션 중 혼란을 만드는 주된 원인입니다.

관측(Observability)도 바뀌었습니다. Micrometer 전역 `MeterRegistry` 를 쓰지 않고, **`ObservationRegistry` 빈을 직접 등록해야** 배치 지표가 수집됩니다.

## 2. Reader: Cursor는 언제, Paging은 왜 Keyset인가

### 2.1 `JdbcCursorItemReader` — 빠르지만 조건이 있다

단일 `ResultSet` 을 스트리밍합니다. 구현이 단순하고, 커서를 한 번만 열면 되니 읽기 자체는 가장 빠릅니다. 대신 세 가지 제약이 따라옵니다.

- **스레드 안전하지 않습니다.** Multi-threaded Step에서 그대로 쓰면 안 되고, 파티셔닝에서도 파티션마다 새 인스턴스가 필요합니다.
- **Step이 끝날 때까지 커넥션을 점유합니다.** 6시간짜리 Step이면 6시간 동안 풀에서 커넥션 하나가 묶입니다. 풀 사이즈가 작으면 그 사이 다른 작업이 굶습니다.
- **JDBC 드라이버의 페치 동작을 알아야 합니다.**

드라이버별로 다릅니다.

| DB / 드라이버 | 커서로 읽히는 조건 | 놓치기 쉬운 점 |
|---|---|---|
| MySQL (Connector/J) | `fetchSize = Integer.MIN_VALUE` + forward-only, read-only | 기본값은 결과 전체를 메모리에 올린다. `Integer.MIN_VALUE` 가 “스트리밍” 신호 |
| PostgreSQL (pgJDBC) | **`autoCommit = false`** 이고 `fetchSize > 0` | autoCommit이 켜져 있으면 `fetchSize` 를 줘도 전부 읽는다 |
| Oracle | `fetchSize` 만으로 동작 | 드라이버 기본값이 이미 커서 |

Spring Batch의 `JdbcCursorItemReader` 는 `fetchSize` 를 지정할 수 있지만 autoCommit은 건드리지 않습니다. 트랜잭션 매니저가 Step 트랜잭션을 열어 주기 때문에 보통은 문제가 없지만, **`autoCommit=true` 로 도는 스텝(예: 트랜잭션 없는 tasklet 경로)에서 쓰면** PostgreSQL에서 조용히 전체를 퍼옵니다.

### 2.2 `JdbcPagingItemReader` — 사실상 Keyset 페이징이다

많이들 “페이징 = OFFSET”이라고 생각하지만, Spring Batch의 `JdbcPagingItemReader` 는 `sortKey` 를 주면 **키셋 방식**으로 쿼리를 만듭니다. 첫 페이지는 `LIMIT n`, 두 번째 페이지부터는 `WHERE sort_key > ?` 가 붙습니다.

```java
@Bean
public JdbcPagingItemReader<Member> reader(DataSource dataSource) throws Exception {
    Map<String, Object> params = Map.of("status", "ACTIVE");

    return new JdbcPagingItemReaderBuilder<Member>()
            .name("remindReader")
            .dataSource(dataSource)
            .queryProvider(queryProvider(dataSource))
            .parameterValues(params)
            .rowMapper((rs, n) -> new Member(rs.getLong("id"), rs.getString("email")))
            .pageSize(1000)
            .build();
}

@Bean
public SqlPagingQueryProviderFactoryBean queryProvider(DataSource dataSource) {
    SqlPagingQueryProviderFactoryBean provider = new SqlPagingQueryProviderFactoryBean();
    provider.setDataSource(dataSource);
    provider.setSelectClause("select id, email");
    provider.setFromClause("from member");
    provider.setWhereClause("where status = :status");
    provider.setSortKey("id");
    return provider;
}
```

공식 문서가 못 박는 조건이 하나 있습니다.

> It is important to have a unique key constraint on the `sortKey` to guarantee that no data is lost between executions.

**`sortKey` 에 유니크 제약과 인덱스가 없으면 페이지 경계에서 행이 누락되거나 중복됩니다.** 예를 들어 `created_at` 만 정렬 키로 쓰면, 같은 초에 만들어진 행이 페이지 경계에 걸릴 때 `> ?` 비교에서 잘려 나갑니다. 실무에서는 `(created_at, id)` 처럼 유니크한 복합 키를 쓰거나, 아예 PK를 정렬 키로 둡니다. 재시작 시에는 마지막으로 읽은 `sortKey` 값으로 첫 페이지를 찾기 때문에, 그 값이 유니크하지 않으면 재시작 지점도 어긋납니다.

### 2.3 `JpaPagingItemReader` / `RepositoryItemReader` — OFFSET의 함정

JPA 진영의 페이징 Reader는 내부적으로 `setFirstResult` / `setMaxResults`, 즉 **OFFSET / FETCH** 를 씁니다. 세 가지 비용이 붙습니다.

1. **뒷페이지로 갈수록 `O(N)`.** `OFFSET 1,199,000` 은 앞의 120만 행을 세고 버린 뒤 1,000행을 돌려줍니다. 인덱스가 있어도 스캔 비용은 줄지 않습니다.
2. **페이지마다 영속성 컨텍스트를 비웁니다.** `JpaPagingItemReader` 는 `EntityManager.clear()` 를 호출합니다. 그래야 메모리가 터지지 않지만, 같은 트랜잭션에서 앞 아이템을 참조하는 로직은 깨집니다.
3. **`RepositoryItemReader` 는 `Page` 반환 시 페이지마다 `count` 쿼리가 함께 나갑니다.** 청크 1,000건이면 count 쿼리도 1,000건당 한 번씩.

1,200만 건 규모라면 첫 페이지와 마지막 페이지의 처리 시간이 10배 이상 벌어집니다. 이때 선택지는 셋입니다.

- **`JdbcPagingItemReader` 로 바꾼다.** 엔티티가 필요 없다면 가장 쉽고 효과가 큽니다.
- **`AbstractPaginatedDataItemReader` 를 상속해 커스텀 Keyset Reader를 만든다.** `doPageRead()` 안에서 `WHERE (created_at, id) > (?, ?)` 를 직접 씁니다([커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/)에서 정리한 방식 그대로입니다).
- **정렬 키를 PK로 고정하고 범위를 나눈다.** 5장의 파티셔닝과 자연스럽게 이어집니다.

### 2.4 `pageSize` 와 `chunkSize` 는 맞춘다

`JdbcPagingItemReader` 문서가 권하는 조합은 **큰 `pageSize` + 같은 크기의 커밋 인터벌**입니다. `pageSize=1000`, `chunk=1000` 이면 쿼리 1번에 청크 1개가 정확히 대응합니다. `pageSize=100`, `chunk=1000` 이면 청크 하나에 쿼리 10번, `pageSize=1000`, `chunk=100` 이면 페이지를 다 쓰지 못하고 버리는 행이 생깁니다. 둘을 다르게 둘 이유는 거의 없습니다.

## 3. Writer: `JdbcBatchItemWriter` vs `JpaItemWriter`

### 3.1 `JdbcBatchItemWriter`

`NamedParameterJdbcTemplate` 으로 배치 실행합니다. 진짜 성능은 **드라이버의 배치 재작성 옵션**을 켰을 때 나옵니다.

```properties
# MySQL Connector/J — 여러 INSERT를 하나의 멀티밸류 INSERT로 재작성
spring.datasource.url=jdbc:mysql://db:3306/app?rewriteBatchedStatements=true

# PostgreSQL pgJDBC — 배치 INSERT를 멀티밸류로 묶는다
spring.datasource.url=jdbc:postgresql://db:5432/app?reWriteBatchedInserts=true
```

이 옵션이 꺼져 있으면 JDBC `addBatch()` 는 **명령을 하나씩 보내는 것과 거의 같습니다.** 왕복 횟수가 줄지 않으니 “배치로 넣었는데 느리다”의 대부분이 여기서 나옵니다.

```java
@Bean
public JdbcBatchItemWriter<Mail> writer(DataSource dataSource) {
    return new JdbcBatchItemWriterBuilder<Mail>()
            .dataSource(dataSource)
            .sql("insert into mail_queue (member_id, subject, created_at) values (:memberId, :subject, :createdAt)")
            .beanMapped()
            .build();
}
```

`beanMapped()` 는 프로퍼티 이름으로 파라미터를 채웁니다. 프로퍼티명이 SQL 파라미터와 다르면 `itemSqlParameterSourceProvider` 로 직접 매핑합니다.

### 3.2 `JpaItemWriter`

기본 동작이 `EntityManager.merge()` 입니다. **merge는 “있으면 갱신, 없으면 삽입”이라, 엔티티가 영속성 컨텍스트에 없으면 SELECT가 선행됩니다.** 신규 INSERT만 하는 배치에서 이 SELECT는 순수한 낭비입니다.

```java
@Bean
public JpaItemWriter<Mail> writer(EntityManagerFactory emf) {
    JpaItemWriter<Mail> writer = new JpaItemWriter<>(emf);
    writer.setUsePersist(true);   // merge 대신 persist — SELECT 생략
    return writer;
}
```

`setClearPersistenceContext(true)` 가 기본값(5.1+)이라 청크마다 컨텍스트를 비웁니다. 메모리는 안전하지만, 같은 트랜잭션에서 이전 아이템을 다시 참조하면 추가 SELECT가 납니다.

| | `JdbcBatchItemWriter` | `JpaItemWriter` |
|---|---|---|
| SQL 제어 | 직접(튜닝 자유도 최대) | JPA가 생성 |
| 신규 INSERT | 배치 재작성으로 매우 빠름 | `usePersist(true)` 필요 |
| UPDATE | `CASE WHEN` 이나 임시 테이블 필요 | `merge` 가 자연스러움 |
| 엔티티 라이프사이클 | 없음(감사·이벤트 미동작) | `@PrePersist`·`@LastModifiedDate` 동작 |
| 대량 성능 | 최상 | 중간(영속성 컨텍스트 비용) |

**대용량 INSERT는 `JdbcBatchItemWriter`**, 엔티티 이벤트·감사가 필요하면 `JpaItemWriter` — 이 정도가 실무 기준입니다. 둘을 섞을 때는 `JpaItemWriter` 로 flush한 뒤 `JdbcBatchItemWriter` 로 넘기는 순서를 지켜야 합니다(같은 트랜잭션이라 flush 시점이 꼬이면 안 됩니다).

## 4. Retry·Skip이 트랜잭션과 만나는 지점 (핵심)

여기가 6.0에서 가장 크게 바뀐 부분이고, 가장 많이 잘못 알고 있는 부분입니다.

### 4.1 재시도가 청크 트랜잭션 “안에서” 돈다

5.x의 재시도는 **stateful retry** 였습니다. Spring Retry 기반으로, 청크 쓰기가 실패하면 **트랜잭션을 롤백하고 새 트랜잭션에서 청크를 다시 재생**했습니다. 6.0의 새 청크 모델은 Spring Framework 7의 stateless retry를 써서, **같은 청크 트랜잭션 안에서 프로세서나 라이터를 다시 호출**합니다. 롤백 없이 제자리(in-place) 재시도입니다.

```mermaid
sequenceDiagram
  participant S as 청크 Step
  participant T as 트랜잭션
  participant D as DB
  S->>T: chunk 1,000건 시작
  T->>D: BEGIN
  S->>D: INSERT 1,000건 (1회차)
  D-->>S: 제약 위반 예외
  Note over S,D: 5.x는 롤백 후 새 트랜잭션에서 청크 재생
  Note over S,D: 6.x는 같은 트랜잭션에서 제자리 재시도
  S->>D: INSERT 재시도 (2회차)
  D-->>S: PostgreSQL은 이미 aborted 상태
  S->>T: 커밋 시도
  T-->>S: 실패 후 청크 롤백
```

이게 왜 문제인가. **트랜잭션을 사용 불가 상태로 만드는 예외는 재시도로 복구할 수 없습니다.**

- **PostgreSQL은 쿼리 한 건이 실패하면 트랜잭션 전체가 aborted 상태**가 됩니다. 이후 같은 트랜잭션에서 어떤 쿼리를 보내도 `current transaction is aborted, commands ignored until end of transaction block` 만 돌아옵니다. 제자리 재시도는 이 상태에서 다시 INSERT를 시도하므로 100% 실패합니다.
- **JPA flush 실패**도 같습니다. `EntityManager` 가 broken 상태가 되면 같은 트랜잭션에서 다시 flush할 수 없습니다.
- **실패한 시도의 부작용은 되돌려지지 않습니다.** 제자리 재시도에는 롤백이 없으니, 1회차에서 이미 절반을 썼다면 재시도는 그 위에 또 씁니다.

그래서 규칙이 이렇게 바뀝니다.

> **재시도는 “부작용이 없거나 멱등한” 예외에만. 트랜잭션을 망가뜨리는 예외는 `skip` 으로.**

`skip` 은 다릅니다. Skip이 발생하면 **청크를 롤백하고 아이템 단위로 다시 훑습니다(chunk scanning).** 아이템 하나가 트랜잭션 하나에서 처리되므로, PostgreSQL의 aborted 트랜잭션도 여기서 끊깁니다.

```java
new StepBuilder("remindStep", jobRepository)
    .<Member, Mail>chunk(1000)
    .transactionManager(transactionManager)
    .reader(reader)
    .processor(processor)
    .writer(writer)
    .faultTolerant()
    .skip(DataIntegrityViolationException.class)   // 트랜잭션을 망가뜨리는 예외
    .skip(FlatFileParseException.class)
    .skipLimit(500)
    .retry(TransientDataAccessException.class)     // 부작용 없는 일시 오류
    .retryLimit(2)                                 // 재시도 2회 = 최대 3회 시도
    .build();
```

### 4.2 `retryLimit(n)` 의 의미가 바뀌었다

가장 조용한 함정입니다. 컴파일도 되고 경고도 없습니다.

| 설정 | 5.x (총 시도 횟수) | 6.x 새 모델 (재시도 횟수) |
|---|---|---|
| `retryLimit(1)` | 1회 (재시도 없음) | 2회 (재시도 1회) |
| `retryLimit(3)` | 3회 (재시도 2회) | 4회 (재시도 3회) |
| `retryLimit(0)` | 시도 불가 | 1회 (재시도 없음) |

내부적으로는 `RetryPolicy.Builder#maxRetries(n)` 으로 전달됩니다. 5.x와 같은 시도 횟수를 유지하려면 **1을 빼야** 합니다.

여기에 하나 더. **쓰기 재시도는 청크 전체를 대상으로 합니다.** 청크 안의 1,000건이 하나의 재시도 예산을 나눠 쓰고, 읽기·처리는 아이템 단위로 예산이 잡힙니다. “1,000건 중 3건 실패 → 각 3회씩”이 아니라 “청크 전체가 3회”라는 뜻입니다.

그리고 XML(`retry-limit`)과 레거시 `chunk(int, PlatformTransactionManager)` 는 **5.x 의미를 유지**합니다. 같은 프로젝트에 두 모델이 섞이면 재시도 횟수가 스텝마다 다르게 동작합니다.

### 4.3 리스너 예외는 이제 “치명적”이다

5.x에서는 `ItemReadListener` / `ItemProcessListener` / `ItemWriteListener` 에서 예외가 나면 `StepListenerFailedException` 으로 감싸 **아이템 실패처럼 취급**했습니다. 그래서 재시도 대상이 되고, skip 정책이 허용하면 그 아이템은 skip되고 스텝은 성공했습니다.

6.x는 이걸 프레임워크 버그로 취급합니다. 리스너는 read/process/write 단계의 일부가 아니라 그 주변의 확장 지점이고, 메서드 시그니처에도 예외 선언이 없습니다. 그래서 **리스너 예외는 재시도·skip 대상이 아니라 `FatalStepExecutionException` 으로 스텝 즉시 실패**입니다(`StepListenerFailedException` 은 deprecated for removal).

- 리스너 안에서 예외를 직접 잡아 로깅하고 삼키세요.
- skip/retry 하고 싶은 오류는 리스너가 아니라 **Reader / Processor / Writer** 에서 던지세요.

### 4.4 `ChunkListener` 콜백이 전부 청크 트랜잭션 안으로 들어왔다

5.x는 세 콜백이 서로 다른 트랜잭션 문맥에서 돌았습니다. `beforeChunk` 는 트랜잭션 안, `afterChunk` 는 **커밋이 끝난 뒤**, `afterChunkError` 는 롤백 후 `afterCompletion` 콜백에서. 6.x는 셋 다 청크 트랜잭션 **안**에서 호출됩니다.

| 콜백 | 6.x 호출 시점 |
|---|---|
| `beforeChunk` | 청크를 다 읽고, 처리하기 전 |
| `afterChunk` | 청크를 다 쓰고, **커밋하기 전** |
| `onChunkError` | 처리·쓰기 실패 시, **롤백하기 전** |

이 변화가 만드는 실수 두 가지.

1. **`afterChunk` 에 “커밋 후 외부 알림”을 두면 안 됩니다.** `afterChunk` 가 끝난 뒤에도 커밋은 실패할 수 있습니다. 외부 시스템에 메시지를 보냈는데 커밋이 롤백되면 데이터와 알림이 어긋납니다. 커밋 이후 작업은 **`TransactionExecutionListener`** 로 옮기거나, 트랜잭션 매니저를 데코레이트하세요.
2. **`onChunkError` 안의 DB 작업은 곧 롤백될 트랜잭션에 참여합니다.** 실패 로그를 DB에 남겨야 한다면 **`PROPAGATION_REQUIRES_NEW`** 가 필요합니다.

## 5. 병렬·확장: Multi-threaded Step vs 로컬 청킹 vs 파티셔닝

### 5.1 Multi-threaded Step — 6.0에서는 “처리만” 병렬이다

5.x에서 `taskExecutor` 를 붙이면 청크 전체(읽기·처리·쓰기)가 워커 스레드에서 돌았습니다. 6.0의 동시성 모델은 producer-consumer로 다시 짜였고, 결과가 달라졌습니다.

- **`ItemProcessor` 만 여러 스레드에서 호출됩니다.** 처리 로직은 스레드 안전해야 합니다.
- **읽기와 쓰기는 메인 스레드에서 직렬로** 일어납니다. Reader/Writer를 동기화할 필요가 없어진 대신, **읽기·쓰기 속도가 전체 처리량의 상한**이 됩니다.
- 워커 스레드의 트랜잭션은 청크 트랜잭션에 전파되지 않습니다. 트랜잭션이 필요한 처리는 `PROPAGATION_REQUIRED` 로 스스로 열어야 합니다.
- 풀 사이즈는 동시 스레드 수 이상으로. `DataSource` 풀이 모자라면 스텝이 아니라 풀에서 대기합니다.

**즉 5.x에서 “쓰기 병렬화”를 기대하고 `taskExecutor` 를 붙였다면, 6.x에서는 그 효과가 사라집니다.** 이건 마이그레이션 후 “배치가 느려졌다”는 체감의 큰 부분입니다.

### 5.2 로컬 청킹 (6.0 신규)

`ChunkTaskExecutorItemWriter` 는 청크를 로컬 스레드 풀에 위임합니다. “원격 청킹을 로컬 스레드로” 한 형태입니다.

```java
@Bean
public ChunkTaskExecutorItemWriter<Mail> chunkWriter(ChunkProcessor<Mail> chunkProcessor) {
    ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
    executor.setCorePoolSize(4);
    executor.setThreadNamePrefix("chunk-worker-");
    executor.setWaitForTasksToCompleteOnShutdown(true);
    executor.afterPropertiesSet();
    return new ChunkTaskExecutorItemWriter<>(chunkProcessor, executor);
}
```

6.0에서는 `spring-batch-integration` 의존성이 필요했지만, **6.1부터 클래스가 `org.springframework.batch.core.step.item` 로 옮겨와** 통합 모듈 없이 쓸 수 있습니다(옛 패키지는 deprecated 서브클래스로 남아 있습니다). 청크 처리를 대신할 `ChunkProcessor` 구현에는 6.1의 `DefaultChunkProcessor` 가 편합니다.

중요한 건 **책임의 이동**입니다. 문서가 분명히 적습니다.

> transaction management of the chunk as well as fault tolerance features (like retry, skip, chunk scanning, etc) are not handled by the `ChunkTaskExecutorItemWriter` nor the driving step, and are the responsibility of the delegate chunk processor.

즉 트랜잭션 경계, Skip/Retry, 청크 스캐닝을 **`ChunkProcessor` 안에서 직접** 처리해야 합니다. 6.0.2까지는 이 부분에 카운트 집계·예외 전파 버그가 있었고 6.0.3에서 정리됐습니다. Skip 정책을 스텝에 걸어 두면 아이템 단위가 아니라 **청크 전체가 skip** 되는 동작도 여기서 나옵니다.

### 5.3 파티셔닝 — 대용량의 표준

데이터를 키 범위로 나누고, **파티션마다 독립적인 `StepExecution`·`ExecutionContext`·트랜잭션**을 갖게 합니다. 이 독립성 덕분에 세 가지가 동시에 성립합니다.

- **스레드 안전**: 파티션마다 Reader/Writer 인스턴스가 분리됩니다(Step scope).
- **재시작 가능**: `saveState=true` 로 파티션별 진행률이 남습니다.
- **장애 격리**: 한 파티션이 실패해도 나머지는 완료됩니다.

```java
@Bean
public Partitioner rangePartitioner() {
    return gridSize -> {
        Map<String, ExecutionContext> result = new HashMap<>();
        long size = 1_000_000L;
        for (int i = 0; i < gridSize; i++) {
            ExecutionContext ctx = new ExecutionContext();
            ctx.putLong("from", i * size);
            ctx.putLong("to", (i + 1) * size);
            result.put("partition-" + i, ctx);
        }
        return result;
    };
}

@Bean
public TaskExecutorPartitionHandler partitionHandler(Step workerStep, TaskExecutor taskExecutor) {
    TaskExecutorPartitionHandler handler = new TaskExecutorPartitionHandler();
    handler.setStep(workerStep);
    handler.setTaskExecutor(taskExecutor);
    handler.setGridSize(8);
    return handler;
}
```

워커 Step의 Reader는 `@StepScope` 로 두고 `#{stepExecutionContext['from']}` 을 받아 `WHERE id >= :from AND id < :to` 로 범위를 좁힙니다. 파티셔닝의 유일한 필수 조건은 **범위가 겹치지 않고 빠짐없이 덮는 것**입니다. 경계 계산이 한 칸씩 어긋나면 조용히 중복 발송이 됩니다 — 반개 구간으로 통일해 두세요.

`DataSource` 풀은 **동시 파티션 수 이상**으로 잡아야 합니다. 파티션 8개 + 메인 스레드 + 커넥션을 잡는 다른 작업까지 고려하면 `maximumPoolSize` 는 10~12가 필요합니다. 풀이 마르면 배치는 “느려지는” 게 아니라 데드락 비슷한 대기 상태로 멈춥니다([타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)).

### 5.4 그래서 무엇을 고르나

```mermaid
flowchart TB
  A["대용량 Step"] --> B{"병목이 처리(가공)인가"}
  B -->|"예"| C["taskExecutor<br/>6.0부터 처리만 병렬"]
  B -->|"아니오"| D{"쓰기가 병목인가"}
  D -->|"예"| E["로컬 청킹<br/>ChunkTaskExecutor<br/>ItemWriter"]
  D -->|"읽기·쓰기 모두, 재시작 필요"| F["파티셔닝<br/>TaskExecutorPartition<br/>Handler"]
  C --> G["Reader·Writer는 메인 스레드<br/>saveState 유지"]
  E --> H["트랜잭션·Skip은<br/>ChunkProcessor 책임"]
  F --> I["파티션별 StepExecution<br/>saveState=true 재시작 가능"]
```

| 상황 | 선택 | 이유 |
|---|---|---|
| CPU 위주 가공(암호화·변환) | Multi-threaded Step | 처리만 병렬이면 충분 |
| 쓰기가 병목, 재시작은 덜 중요 | 로컬 청킹 | 청크 단위 병렬 쓰기 |
| 수백만 건 이상, 재시작 필수 | 파티셔닝 | 독립 StepExecution + saveState |
| 외부 API 호출이 느림 | 파티셔닝 + 백오프 | 파티션 격리 + [서킷 브레이커·재시도](/posts/circuit-breaker-and-retry-design/) |

## 6. 운영 체크리스트

### 6.1 `JobRepository` 격리 수준

`create*` 연산의 기본 격리 수준은 **`ISOLATION_SERIALIZABLE`** 입니다. 잡 실행 이력이 정확해지는 대신, 동시에 여러 잡이 돌면 경합과 락 대기가 생깁니다. 동시 실행이 잦다면 `READ_COMMITTED` 나 `REPEATABLE_READ` 를 검토합니다.

```properties
spring.batch.jdbc.isolation-level-for-create=READ_COMMITTED
```

`@EnableJdbcJobRepository` 로 직접 구성할 때는 애노테이션 속성으로 줍니다.

### 6.2 `BATCH_*` 테이블은 반드시 정리한다

`BATCH_STEP_EXECUTION`, `BATCH_JOB_EXECUTION`, `BATCH_STEP_EXECUTION_CONTEXT` 는 매 실행마다 쌓입니다. 하루 4회 × 365일 × 스텝 10개면 1년에 1만 4천 행이 넘고, `ExecutionContext` 는 JSON이라 행당 수십 KB가 되기도 합니다. 보관 기간을 정해 아카이빙하거나 삭제하는 잡을 따로 두세요.

`ExecutionContext` 자체가 커지는 것도 막아야 합니다. 직렬화 컬럼 `maxVarCharLength` 기본값은 **2500자**이고, 이를 넘으면 `JobExecution` 이 실패합니다. 청크마다 카운터를 `ExecutionContext` 에 누적하는 코드가 있다면 2500자 한계를 먼저 의심하세요.

### 6.3 재시작 시나리오를 실제로 돌려 본다

`saveState=true` 인 Reader/Writer만 재시작이 됩니다. 다음을 실제로 확인하세요.

- 중간에 죽였을 때, 이미 처리한 건을 다시 처리하지 않는가(멱등한가).
- `JdbcPagingItemReader` 의 마지막 `sortKey` 로 재시작 지점이 정확히 복원되는가.
- `JpaPagingItemReader` 는 재시작 시 **페이지 단위로 되돌아간다** — 청크 단위 저장보다 뒤로 갈 수 있습니다. 멱등성이 없으면 중복 처리가 됩니다.
- 커서 기반 Reader는 `saveState` 를 켜 두면 재시작 시 상태 복원이 어긋나기 쉽습니다. 재시작이 필요 없으면 `saveState=false` 로 명시하세요.

### 6.4 배포 전 체크리스트

- [ ] 운영 배치인데 `spring-boot-starter-batch`(리소스리스)만 넣고 있지 않은가.
- [ ] Boot 자동구성과 `@EnableBatchProcessing` 을 섞어 스키마 초기화 책임이 사라지지 않았는가.
- [ ] `JdbcPagingItemReader` 의 `sortKey` 에 유니크 제약과 인덱스가 있는가.
- [ ] `pageSize` 와 `chunkSize` 가 같은가.
- [ ] 대량 INSERT 경로에 `rewriteBatchedStatements` / `reWriteBatchedInserts` 가 켜져 있는가.
- [ ] 신규 INSERT에 `JpaItemWriter.merge()` 기본값을 그대로 쓰고 있지 않은가.
- [ ] `retryLimit` 값을 5.x 그대로 복사해 오지 않았는가(1 크다).
- [ ] 트랜잭션을 aborted로 만드는 예외를 `retry` 에 넣고 `skip` 에 넣지 않았는가.
- [ ] 리스너가 예외를 밖으로 던지고 있지 않은가(이제 스텝 즉사).
- [ ] `afterChunk` 에 커밋 후 외부 알림을 두지 않았는가.
- [ ] Multi-threaded Step에 5.x식 쓰기 병렬화를 기대고 있지 않은가.
- [ ] 파티션 범위가 겹치지 않고 빠짐없이 덮는가(반개 구간 통일).
- [ ] `DataSource` 풀 크기가 동시 스레드 수 이상인가.
- [ ] `BATCH_*` 정리 잡과 `ExecutionContext` 크기 한계를 인지하고 있는가.

## 마무리

대용량 배치는 “빠르게 만드는 기술”보다 **틀렸을 때 어떻게 되는지 아는 기술**에 가깝습니다. 6.0에서 재시도가 제자리로 옮겨간 것은 성능 최적화가 아니라 트랜잭션 의미를 단순하게 만들려는 변경이었고, 그 대가로 “재시도로 복구되는 오류”와 “skip으로만 복구되는 오류”가 뚜렷하게 갈렸습니다. 이 경계를 이해하고 나면 Reader/Writer 선택도 훨씬 단순해집니다. 읽기는 Keyset으로 일정하게, 쓰기는 배치 재작성으로 한 번에, 실패는 skip으로 아이템 단위까지 좁힌다. 병렬이 더 필요하면 파티셔닝으로 데이터를 나눕니다.

같이 보면 좋은 글: [커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/), [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/), [JPA N+1 문제와 페치 전략](/posts/jpa-n-plus-one-and-fetch-strategy/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/), [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/).
