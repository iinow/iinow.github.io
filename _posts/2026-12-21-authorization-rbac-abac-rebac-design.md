---
layout: post
title: "인가(Authorization) 실무 설계 — RBAC·ABAC·ReBAC부터 OpenFGA, OPA, Spring Security 7, RLS까지"
summary: "인증과 인가의 경계부터 RBAC·ABAC·ReBAC 선택 기준, OpenFGA 1.23·OPA 1.23·Spring Security 7.2, PostgreSQL RLS 성능 함정까지 실무 기준으로 정리합니다."
image: /img/og/authorization-rbac-abac-rebac-design.png
image_alt: "인가(Authorization) 실무 설계 — RBAC·ABAC·ReBAC부터 OpenFGA, OPA, Spring Security 7, RLS까지"
category: 개발
lang: ko
ref: authorization-rbac-abac-rebac-design
---

<dl class="facts">
  <div><dt>OpenFGA</dt><dd>v1.23.1</dd></div>
  <div><dt>OPA</dt><dd>v1.23.3</dd></div>
  <div><dt>Security</dt><dd>7.2.1</dd></div>
  <div><dt>DB 격리</dt><dd>RLS</dd></div>
</dl>

권한 사고는 대개 "토큰 검증을 빠뜨렸다"가 아니라 **인증은 통과했는데 인가가 빠졌거나, 엉뚱한 계층에서만 검사했다**는 형태로 납니다. JWT 서명은 맞는데 다른 테넌트의 문서 ID를 넣어도 200이 돌아오고, 관리자 역할 검사는 있는데 "내가 만든 문서만"이라는 조건은 없습니다. 인가는 인증처럼 단일 미들웨어로 끝나지 않고, 모델 선택·정책 엔진·프레임워크 통합·데이터베이스 격리를 한 줄로 꿰어야 하는 설계 문제입니다.

이 글은 2026년 12월 기준선인 **OpenFGA v1.23.1**(2026-12-10), **OPA v1.23.3**(2026-12-16), **Spring Security 7.2.1**(2026-12-18, Spring Boot 4.2.0은 7.2.0), **PostgreSQL 18**을 축으로 인가 설계를 여섯 부분으로 정리합니다.

1. 인증과 인가의 경계, 그리고 RBAC·ABAC·ReBAC 선택 기준
2. OpenFGA v1.23.1 — ReBAC 모델링과 쿼리, 일관성
3. OPA v1.23.3 — Rego v1·v2, 정책 번들, 보안 주의점
4. Spring Security 7.2 — 메서드 보안과 커스텀 `AuthorizationManager`
5. PostgreSQL RLS의 성능 함정과 인덱싱 패턴
6. 계층별 인가 아키텍처, 운영과 마이그레이션 체크리스트

인증(로그인·토큰) 쪽은 [OAuth 2.0과 OIDC 실무 설계](/posts/oauth2-oidc-pkce-bff-design/)와 [JWT 인증과 Refresh Token Rotation 실무 설계](/posts/jwt-refresh-token-design/)에서 다룬 내용을 전제로 합니다. 테넌트 격리는 [멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/), 인덱스는 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)와 함께 읽으면 좋습니다.

## 1. 인증과 인가의 경계, 그리고 RBAC·ABAC·ReBAC

### 1.1 인증이 끝난 자리에서 인가가 시작된다

- **인증(Authentication)**: "당신이 누구인가". OIDC의 `id_token`, JWT 액세스 토큰, 세션 쿠키가 답합니다.
- **인가(Authorization)**: "당신이 이 행동을 이 자원에 할 수 있는가". 주체(subject), 행동(action), 자원(resource), 그리고 시간·IP·MFA 여부 같은 컨텍스트(context)가 입력입니다.

HTTP 상태 코드도 두 실패를 구분합니다. RFC 9110에서 `401 Unauthorized`는 인증 자격 증명이 없거나 유효하지 않다는 뜻이고 `WWW-Authenticate` 헤더를 함께 보내야 합니다. `403 Forbidden`은 인증은 됐지만 권한이 없다는 뜻입니다. 자원의 존재 자체를 숨겨야 하는 경우에는 403 대신 404를 고르기도 합니다(예: 다른 테넌트의 문서 ID).

토큰은 인가의 입력일 뿐 결정이 아닙니다. `sub`, `aud`, `scope`, `roles`, `tenant_id` 클레임은 **발급 시점의 스냅샷**이라, 권한을 회수해도 토큰이 만료될 때까지 유효합니다. 그래서 실시간성이 필요한 결정은 토큰 클레임이 아니라 정책 결정 지점(PDP)이나 데이터베이스에서 다시 읽어야 합니다. 토큰 저장 위치와 즉시 무효화는 [JWT 인증과 Refresh Token Rotation 실무 설계](/posts/jwt-refresh-token-design/)에서 다룬 `jti` 차단 목록·`token_version` 같은 장치로 해결합니다.

### 1.2 RBAC — 역할과 권한, 그리고 역할 계층

**RBAC(Role-Based Access Control)**는 사용자에게 역할(role)을, 역할에 권한(permission)을 묶는 가장 오래된 모델입니다. NIST의 RBAC 모델(1996, ANSI INCITS 359-2004)은 핵심 RBAC에 역할 계층과 의무 분리(Separation of Duty, 정적·동적 SoD)를 더한 형태를 정의합니다.

- **맞는 곳**: 관리자 콘솔의 기능별 권한, 조직 내 직무 분리, API 경로 단위의 거친 검사(`/api/admin/**` → `ROLE_ADMIN`).
- **한계 1 — 역할 폭발(role explosion)**: 테넌트 × 조직 × 프로젝트 × 예외 조합이 곱해지면서 역할이 수백 개가 됩니다. "이 프로젝트의 승인자"처럼 자원 하나에 묶인 역할은 사용자·프로젝트마다 부여해야 해서 정적 역할로는 감당이 안 됩니다.
- **한계 2 — 객체 단위 소유권**: "내가 만든 문서만", "나에게 공유된 문서만" 같은 조건은 사용자마다 역할을 만들지 않는 한 표현할 수 없습니다.
- **한계 3 — 컨텍스트 부재**: "업무시간 외에는 승인자 2명", "금액 1,000만 원 초과는 재무팀", "사내 IP에서만" 같은 조건은 역할 정의만으로는 자연스럽지 않습니다.

### 1.3 ABAC — 속성과 조건의 정책

**ABAC(Attribute-Based Access Control)**는 주체(user.department, clearance, mfa, tenant_id), 자원(resource.classification, owner, tenant_id), 행동, 환경(context.time, ip, geo)의 속성으로 정책을 평가합니다. NIST SP 800-162(2014)이 이 모델의 참고 문서입니다.

- **장점**: 조건과 컨텍스트를 직접 표현하고, 정책을 코드와 분리합니다. 테넌트·조직·금액 한도를 한 정책 언어로 쓸 수 있습니다.
- **약점**: 속성의 신뢰 문제가 사람에 달려 있습니다. `user.department`가 어제 조직 개편으로 바뀌었는데 정책 입력이 오래된 값이면 결정도 오래됩니다. 정책이 커지면 테스트·디버깅·감사가 어려워지고, 결정마다 속성 조회가 붙습니다.
- **맞는 곳**: 시간·네트워크·금액·위험도 같은 환경 조건, 규제(WORM, 동의 기반 접근) 정책, 여러 서비스에 같은 정책을 배포해야 하는 조직.

### 1.4 ReBAC — 관계 그래프로 권한을 파생한다

**ReBAC(Relationship-Based Access Control)**는 Google이 공개한 **Zanzibar**(USENIX ATC 2019)에서 나온 모델입니다. 권한을 사용자의 속성이나 역할이 아니라 **객체와 사용자 사이의 관계**로 표현합니다.

- 관계 튜플은 `object#relation@user` 꼴입니다. 예: `document:roadmap#viewer@user:anne`, `document:roadmap#viewer@group:eng#member`, `folder:docs#viewer@user:*`.
- 권한은 관계의 합집합·교집합·차집합과 상속(`viewer from parent`)으로 파생됩니다. "폴더의 뷰어는 문서의 뷰어", "그룹의 멤버는 편집자, 편집자는 뷰어".
- Check("anne이 이 문서를 볼 수 있나?")뿐 아니라 **ListObjects**("anne이 볼 수 있는 문서는?")처럼 역방향 질의가 1급 시민입니다. 공유 기능이 있는 제품(문서, 드라이브, 프로젝트 관리, SaaS 멤버십)에 자연스럽습니다.

한계는 시간·속성 조건입니다. "부여 후 24시간 동안만"은 관계 모델만으로는 표현이 어려워 **조건부 관계**(2.6절)나 ABAC 엔진을 조합합니다. 그래프가 깊어지거나 넓어지면 질의 비용이 커지고, 원본 도메인 데이터와 튜플 저장소의 정합성을 Outbox 같은 장치로 맞춰야 합니다([Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)).

### 1.5 세 모델 비교와 선택 기준

| 모델 | 결정 입력 | 강점 | 약점 | 대표 사용처 |
|---|---|---|---|---|
| RBAC | 사용자→역할→권한, 역할 계층 | 단순·빠름·이해 쉬움 | 역할 폭발, 객체 소유권·컨텍스트 약함 | 관리자 콘솔, 경로 단위 접근 제어 |
| ABAC | 주체·자원·행동·환경 속성 | 조건·컨텍스트·규제 표현 | 속성 신뢰, 정책 복잡도, 조회 비용 | 금액 한도·업무시간·IP·위험도 정책 |
| ReBAC | 객체-사용자 관계 튜플, 상속 | 공유·소유권·역방향 질의 | 조건 표현 제한, 그래프 비용, 동기화 | 문서 공유, 조직·팀·프로젝트 멤버십 |

```mermaid
flowchart TD
  A["권한 결정에 필요한 입력은 무엇인가?"] -->|"역할·직무만"| B["RBAC: 역할과 권한, 역할 계층"]
  A -->|"시간·IP·속성·금액 같은 조건"| C["ABAC: 속성 정책, OPA 같은 엔진"]
  A -->|"객체별 소유자·공유·상속"| D["ReBAC: 관계 튜플과 그래프, OpenFGA"]
  C --> E["ABAC과 ReBAC을 한 결정 경로에서 조합"]
  D --> E
  B --> F["Spring Security 역할 계층과 메서드 보안으로 충분한지 검토"]
  E --> G["캐시·일관성·fail-closed·감사 로그를 함께 설계"]
  F --> G
```

실무에서는 하나만 고르지 않습니다. **RBAC로 거친 경로를 막고, 객체 단위는 ReBAC이나 PDP에 맡기고, 시간·속성 조건은 OPA 정책이나 조건부 관계로 얹습니다.**

## 2. OpenFGA v1.23.1 — ReBAC 모델링과 쿼리, 일관성

### 2.1 Zanzibar에서 OpenFGA까지

OpenFGA는 Okta 출신 팀이 만든 오픈소스 인가 엔진으로, Zanzibar 논문의 데이터 모델(튜플 저장소 + 사용자집합 재작성 규칙)을 API로 제공합니다. CNCF에는 2022년 9월 샌드박스로 합류했고 2025년 10월 28일 인큐베이팅 단계로 올라갔습니다. Auth0 FGA의 기반이기도 합니다.

핵심 객체는 네 가지입니다.

- **Store**: 테넌트·환경 단위의 격리 공간.
- **Authorization model**: 타입·관계·조건을 정의한 버전 관리 문서(`authorization_model_id`).
- **Relationship tuple**: `object#relation@user` 형태의 저장 단위.
- **쿼리 API**: Check, BatchCheck, ListObjects, ListUsers, Expand, Read, ReadChanges.

### 2.2 모델 DSL — 타입, 관계, 상속

OpenFGA의 DSL은 Playground·CLI·IDE 확장에서 쓰고, API에는 같은 내용이 JSON으로 전송됩니다.

```fga
model
  schema 1.1

type user

type group
  relations
    define member: [user, group#member]

type folder
  relations
    define parent: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, group#member] or editor or viewer from parent

type document
  relations
    define parent_folder: [folder]
    define owner: [user]
    define editor: [user, group#member] or owner
    define viewer: [user, user:*, group#member] or editor or viewer from parent_folder
    define can_share: owner or editor
    define can_read: viewer
```

- `[user, group#member]`는 **직접 관계 타입 제한**입니다. 괄호 안 타입의 객체만 이 관계의 사용자로 튜플에 쓸 수 있습니다. `group#member`처럼 `#`가 붙으면 **사용자집합(userset)**, 즉 그 그룹의 멤버 전체가 사용자가 됩니다.
- `user:*`는 타입에 묶인 공개 접근(type-bound public access)입니다. 링크 공유의 "모든 사용자"를 표현하지만 남용하면 테넌트 격리가 무너지므로 정말 공개인 자원에만 씁니다.
- `or`·`and`·`but not`으로 합집합·교집합·차집합을, `viewer from parent`로 다른 객체의 관계를 참조합니다.
- **관계와 권한을 나눕니다.** `viewer`는 부여하는 관계, `can_share`·`can_read`는 관계에서 파생되는 권한입니다. `can_share`는 직접 관계 타입 제한이 없으므로 튜플에 직접 쓸 수 없고, 항상 `owner`·`editor`에서 계산됩니다.
- 모델은 쓰기 시점에 새 버전으로 저장되고, 요청에 `authorization_model_id`를 지정하지 않으면 최신 모델이 쓰입니다. 배포 중 모델이 바뀌는 사고를 막으려면 애플리케이션 배포에 모델 ID를 고정해 두는 편이 안전합니다.

### 2.3 관계 튜플과 Write API

튜플은 `document:roadmap#owner@user:anne`처럼 씁니다. 위 모델에 맞는 튜플 몇 개를 보면 다음과 같습니다.

```text
document:roadmap#owner@user:anne
document:roadmap#viewer@group:eng#member
group:eng#member@user:bob
folder:engineering#viewer@folder:engineering#editor
```

`POST /stores/{store_id}/write`의 본문은 `writes.tuple_keys`와 `deletes.tuple_keys`로 이루어집니다. 실무에서 자주 놓치는 점은 **Write API가 기본적으로 멱등이 아니라는 것**입니다.

- 이미 있는 튜플을 다시 쓰거나 없는 튜플을 삭제하면 오류가 납니다.
- 재시도·중복 적재를 허용하려면 `writes`에 `"on_duplicate": "ignore"`, `deletes`에 `"on_missing": "ignore"`를 지정합니다.
- 한 요청에 ignore와 error 동작이 섞이면 더 제한적인 error가 우선하고, 한 항목이라도 실패하면 전체 트랜잭션이 롤백됩니다.
- 한 Write 요청의 튜플 수는 기본 상한이 **100개**(`max-tuples-per-write`)입니다. 대량 백필은 나눠서 보냅니다.

### 2.4 Check, BatchCheck, ListObjects — 어떤 질문에 어떤 API인가

| API | 질문 | 실무 포인트 |
|---|---|---|
| Check | "user:X가 relation Y를 object:Z에 가지나?" | 단건 결정. 튜플 존재 여부가 아니라 모델의 재작성 규칙까지 풀어 계산 |
| BatchCheck | "여러 (user, relation, object)를 한 번에" | 요청당 기본 **50개**(`max-checks-per-batch-check`), 항목마다 고유 `correlation_id`(최대 36자). 공식 문서는 10건 미만이면 병렬 Check가 더 빠를 수 있다고 안내 |
| ListObjects | "user:X가 relation Y를 가지는 type T 객체는?" | 역방향 질의. 페이지네이션(`page_size`, `continuation_token`) |
| ListUsers | "object:Z의 relation Y를 가지는 사용자는?" | 사용자 목록이 필요할 때 |
| Expand | "이 관계가 어떤 트리로 성립하나?" | 디버깅·설명용 |
| Read / ReadChanges | 저장된 튜플 조회 / 변경 로그 | 동기화·감사·재구축에 사용 |

```json
{
  "tuple_key": {
    "user": "user:anne",
    "relation": "can_read",
    "object": "document:roadmap"
  },
  "contextual_tuples": [],
  "context": {},
  "consistency": "MINIMIZE_LATENCY"
}
```

- **검색과 인가를 섞을 때**가 가장 흔한 함정입니다. 목록 화면에서 문서 N건마다 Check를 부르면 N+1이 됩니다. `ListObjects`로 ID 목록을 받거나, DB에서 먼저 필터·정렬한 뒤 `BatchCheck`로 거르는 "search with permissions" 패턴을 씁니다.
- **contextual tuples**는 요청 동안만 유효한 임시 튜플입니다. Check·BatchCheck·ListObjects·ListUsers·Expand에 실어 보낼 수 있고, 같은 튜플이 DB에 있으면 요청의 것이 우선합니다. 아직 저장하지 않은 "초안 공유" 같은 관계를 표현할 때 쓰며, 공식 문서 기준 요청당 **100개** 제한이 있습니다.
- Check는 "왜 거부됐나"를 말해 주지 않습니다. 정책 디버깅에는 Expand나 모델 테스트(`fga model test`)를 씁니다.

### 2.5 일관성 — Zookie는 아직 없고, consistency 선호도를 쓴다

Zanzibar 논문에는 Write가 돌려주는 일관성 토큰 **Zookie**가 있습니다. 하지만 OpenFGA 공식 문서(2026-09 갱신)는 "Zookie 같은 기능을 향후 릴리스에서 고려 중"이라고 적고 있습니다. **현재 OpenFGA에는 Zookie가 없습니다.** 대신 요청마다 `consistency` 선호도를 줍니다.

| 값 | 동작 |
|---|---|
| `MINIMIZE_LATENCY`(기본) | 캐시가 켜져 있으면 캐시에서 응답 |
| `HIGHER_CONSISTENCY` | 캐시를 건너뛰고 DB(복제본 구성이면 프라이머리)를 직접 조회 |

- **캐시는 기본적으로 꺼져 있습니다.** 꺼져 있으면 `MINIMIZE_LATENCY`도 강한 일관성을 냅니다. 문제는 Check 캐시(`check-query-cache-enabled`, `check-iterator-cache-enabled`)를 켰을 때입니다. 튜플을 쓴 직후 같은 관계를 `MINIMIZE_LATENCY`로 Check하면 캐시된 옛 결과가 돌아올 수 있습니다.
- 실무 패턴은 문서의 권고대로 **자원의 수정 시각을 기준으로 런타임에 고릅니다.** 예를 들어 공유를 바꾸면 도메인 테이블의 `modified_at`을 갱신하고, 캐시 TTL 안에 바뀐 자원이면 `HIGHER_CONSISTENCY`를 씁니다. 모든 요청에 `HIGHER_CONSISTENCY`를 붙이면 성능 비용이 큽니다.
- **읽기 복제본**: v1.22.0에서 MySQL 읽기 복제본(`--datastore-secondary-uri`)이 추가됐고 PostgreSQL에도 같은 구성이 있습니다. `HIGHER_CONSISTENCY`가 아닌 읽기는 복제본으로 가고, `GetStore`·`ListStores`·`ReadAssertions`·`ReadAuthorizationModel(s)`·`FindLatestAuthorizationModel`·`ReadChanges`는 **일관성 설정과 무관하게 항상 복제본**으로 갑니다. 복제 지연이 있으면 쓰기 직후 읽기가 오래된 값을 볼 수 있다는 뜻입니다.
- 조건부 관계와 캐시를 함께 쓸 때는 보안 패치 이력을 꼭 확인합니다. 1.13.1에서 조건 + Check 캐시에서 잘못된 캐시 결과가 나오던 문제(CVE-2026-33729), 1.14.0에서 같은 튜플에 대한 BatchCheck 중복 항목 문제(CVE-2026-34972)가 고쳐졌습니다. v1.23.1 이상을 쓰는 것이 안전합니다.

```mermaid
sequenceDiagram
  participant App as 애플리케이션
  participant FGA as OpenFGA
  participant DB as PostgreSQL
  App->>FGA: Write 튜플, document:roadmap viewer에 group:eng member
  FGA->>DB: 튜플 트랜잭션 저장
  DB-->>FGA: 커밋
  FGA-->>App: 200 OK
  App->>FGA: Check user:anne, can_read, document:roadmap, HIGHER_CONSISTENCY
  FGA->>DB: 캐시 건너뛰고 직접 조회
  DB-->>FGA: 관계 평가에 필요한 행
  FGA-->>App: allowed true
  Note over App,FGA: MINIMIZE_LATENCY는 캐시가 켜져 있으면 방금 쓴 튜플을 놓칠 수 있음
```

### 2.6 조건부 관계 — CEL로 ABAC을 얹는다

조건부 관계(conditional relationship tuples)는 관계에 CEL 식을 붙여 "관계는 있지만 조건을 만족할 때만"을 표현합니다. Zanzibar 계열 엔진에 ABAC을 절충하는 가장 실용적인 방법입니다.

```fga
type document
  relations
    define viewer: [user with non_expired_grant]

condition non_expired_grant(current_time: timestamp, grant_time: timestamp, grant_duration: duration) {
  current_time < grant_time + grant_duration
}
```

튜플을 쓸 때 조건 이름과 저장할 컨텍스트를 함께 넣습니다.

```json
{
  "writes": {
    "tuple_keys": [
      {
        "user": "user:anne",
        "relation": "viewer",
        "object": "document:roadmap",
        "condition": {
          "name": "non_expired_grant",
          "context": {
            "grant_time": "2026-12-20T00:00:00Z",
            "grant_duration": "24h"
          }
        }
      }
    ]
  }
}
```

- Check·ListObjects·ListUsers 등 쿼리에는 요청 컨텍스트(`context`)로 `current_time`을 보냅니다. 튜플에 저장된 컨텍스트와 요청 컨텍스트는 합쳐지는데, **같은 키는 튜플에 저장된 값이 우선**합니다.
- 지원 파라미터 타입은 `int`, `uint`, `double`, `bool`, `bytes`, `string`, `duration`, `timestamp`, `any`, `list<T>`, `map<T>`, `ipaddress`입니다. IP 허용 대역(`ipaddress`), 시간 창(`timestamp`·`duration`), 요금제 한도(`int`) 같은 정책을 조건으로 옮길 수 있습니다.
- 튜플에 저장하는 조건 컨텍스트는 32KB 상한, 서버 요청 크기 상한은 512KB입니다. 컨텍스트 파라미터가 빠지면 조건 평가가 실패하며, 1.22.1에서 ListObjects가 그 오류 대신 "Internal Server Error"를 돌려주던 문제가 고쳐졌습니다.
- **Dynamic Conditions**는 v1.21.0에서 실험 기능으로 추가됐습니다. 실험 기능 플래그를 켜야 하므로 프로덕션 의존은 신중하게 결정합니다.

### 2.7 v1.23.1 기준 변경 사항

| 버전 | 날짜 | 실무에서 의미 있는 변경 |
|---|---|---|
| v1.23.1 | 2026-12-09/10 | PostgreSQL `pgx` v5.13.0: 요청 취소 시 정상 풀 커넥션이 닫히던 문제(#3339), 회전한 클라이언트 인증서가 재시작 없이 적용되지 않던 문제(#3428) 수정 |
| v1.23.0 | 2026-11-20 | 타입드 쿼리 AST와 `Querier` 인터페이스(#3316 — 커스텀 `RelationshipTupleReader`를 구현한 라이브러리 사용자에게 breaking), CEL 의존성 `cel.dev/cel-go` v0.33.2 이전(#3391), `FindLatestAuthorizationModel`이 최신 모델 행만 읽도록 개선(#3377), grpc-gateway v2.33.0이 `Grpc-Metadata-*` 헤더를 전달하지 않고 잘못된 쿼리 파라미터를 거부(#3363) |
| v1.22.0 | 2026-10-06 | MySQL 읽기 복제본 지원(`--datastore-secondary-uri`, #3290), Go 최소 1.26.0 |
| v1.21.0 | 2026-09-20 | Dynamic Conditions 실험 기능(#3313) |
| v1.14.0 | 2026-04-03 | 내장 Playground 기본 비활성화·deprecated, BatchCheck 중복 튜플 문제 수정(CVE-2026-34972) |
| v1.13.1 / v1.13.0 | 2026-03 | 조건 + 캐시 Check 잘못된 결과 수정(CVE-2026-33729) / AuthZEN 1.0 실험 지원(#2875) |

### 2.8 운영·모델링 함정

- **권한을 튜플로 쓰지 않습니다.** `can_read`·`can_share`처럼 파생 권한은 모델에서만 계산하고, 튜플에는 `owner`·`editor`·`viewer` 같은 사실만 씁니다.
- **도메인 DB와 튜플의 정합성**: 도메인 트랜잭션 커밋과 OpenFGA 쓰기는 한 트랜잭션으로 묶이지 않습니다. 커밋 후 OpenFGA 쓰기가 실패하면 권한이 빠진 상태로 남으므로, [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)의 아웃박스 + 재시도 + 멱등 쓰기(`on_duplicate: "ignore"`)로 맞춥니다.
- **고아 튜플**: 문서가 삭제되면 그 문서를 가리키는 튜플을 지워야 합니다. 주기적으로 `Read`와 도메인 테이블을 대조하는 재조정 작업을 둡니다.
- **깊은 재귀**: 폴더 트리·`group#member` 중첩은 그래프 탐색 비용을 키웁니다. 모델의 `but not`(블록리스트)는 `group#member`와 겹칠 때 예상치 못한 제외가 생기므로 테스트를 꼭 남깁니다.
- **모델 테스트**: OpenFGA CLI의 `.fga.yaml` 테스트로 튜플·모델 버전별 기대 결정을 CI에서 검증합니다. 모델 변경은 새 버전으로만 추가되고 기존 버전을 덮어쓰지 않으므로, 롤백은 이전 `authorization_model_id`로 되돌리는 것입니다.

## 3. OPA v1.23.3 — Rego v1·v2, 정책 번들, 보안 주의점

### 3.1 OPA는 결정을 데이터로 만든다

**OPA(Open Policy Agent)**는 정책 결정 지점(PDP)을 애플리케이션에서 떼어 낸 CNCF 졸업 프로젝트입니다. 애플리케이션은 실행 지점(PEP)에서 입력을 조립해 OPA의 Decision API(`POST /v1/data/authz/allow`)로 보내고, OPA는 Rego 정책과 데이터 번들을 합쳐 결정을 돌려줍니다.

- **입력**: `{"input": {"user": {...}, "action": "...", "resource": {...}, "context": {...}}}`
- **정책**: `package authz` 단위의 Rego 모듈, `data` 문서(역할 매트릭스, 금지 목록 등)
- **도구**: `opa eval`, `opa test`, `opa check`, `opa fmt`, `opa build`, Regal 린터
- **임베딩**: Wasm·IR로 컴파일해 Envoy·게이트웨이·서비스에 내장할 수 있고, Kubernetes에서는 Gatekeeper로 admission 정책을 평가합니다.

OpenFGA가 "관계"에 특화된 저장소라면 OPA는 임의의 속성·정책을 평가하는 범용 엔진입니다. 그래서 OPA로 ReBAC을 흉내 낼 수도 있지만 그래프 데이터 적재·재조정·역방향 질의를 직접 만들어야 합니다.

### 3.2 Rego v1 기준선 — OPA 1.0.0(2024-12-20) 이후

OPA 1.0은 지금까지 `import rego.v1`로만 쓰던 문법을 기본값으로 만들었습니다.

- 규칙 본문에는 **`if`**가 필수, 다중 값 규칙(집합·객체)에는 **`contains`**가 필수입니다.
- `every`·`in` 같은 키워드를 import 없이 쓸 수 있습니다.
- 예전에는 `opa check --strict`에서만 잡던 중복 import·서로를 가리는 import가 기본 오류입니다.
- `default allow := false`로 기본 거부를 두고, `deny contains msg if { ... }`로 거부 사유 집합을 만드는 패턴이 표준입니다.

```rego
package authz

default allow := false

allow if {
    input.action == "document.read"
    some role in input.user.roles
    role in data.role_permissions[input.resource.type].read
    not deny
}

deny contains msg if {
    not input.user.mfa
    input.action == "document.download"
    glob.match("*.secret", ["."], input.resource.name)
    msg := sprintf("MFA is required to download %s", [input.resource.name])
}
```

- `some role in input.user.roles`·`role in data...`처럼 `in`은 멤버십 검사와 순회를 함께 합니다. 예전의 `some role; input.user.roles[_] == role`가 한 줄로 줄었습니다.
- 규칙은 "참이 되는 바인딩이 하나라도 있으면" 성립합니다. `not deny`는 `deny` 집합이 비었을 때만 참입니다.
- 거부 사유를 문자열 메시지로 돌려주면 API 계층이 그대로 로그·응답에 써먹을 수 있습니다.

관계 그래프를 OPA 데이터로 받아 ReBAC처럼 평가할 수도 있습니다. `graph.reachable(graph, initial)`은 시작 노드에서 도달 가능한 노드 집합을 돌려주는 내장 함수입니다.

```rego
is_related(user_id, object_id) if {
    reachable := graph.reachable(data.folder_edges, {object_id})
    some node in reachable
    user_id in data.viewers[node]
}
```

### 3.3 Rego v2 — `import rego.v2` (OPA v1.22.0, 2026-10-29)

v1.22.0은 **`import rego.v2`**를 추가했습니다. 한 import로 `and`·`or` 키워드와 개선된 `not` 의미론을 함께 켭니다. 기존의 `future.keywords.and`·`future.keywords.or`·`future.keywords.not`을 대체하며, v0 모듈에서는 `rego.v1`까지 암시합니다. `rego_v2_import` capability 기능으로 게이트됩니다.

```rego
package example

import rego.v2

allow if input.user.admin or not (input.user.suspended or input.user.locked)
```

- 번들은 manifest의 `rego_version`을 `2`로 선언하거나 파일별 `file_rego_versions`로 모듈을 v2로 표시할 수 있고, Go API는 `ast.RegoV2`를 받습니다. 이렇게 로드한 모듈에서는 `import rego.v2`가 중복이지만 무해한 no-op입니다.
- v2는 아직 선택입니다. 정책 목록이 크지 않다면 v1으로 충분하고, `or`·`and`가 많아지는 시점에 v2로 옮기는 편이 안전합니다.

### 3.4 번들과 배포 — v1.23.0의 breaking 변경

정책 번들은 `policy.rego`·`data.json`과 `.manifest` 파일을 담은 디렉터리나 `.tar.gz` 아카이브입니다. OPA 서버는 번들 플러그인으로 주기적으로 받아 갑니다.

**v1.23.0(2026-11-26)은 번들의 루트를 `.manifest` 파일이 있는 디렉터리로 고정했습니다.** 이전에는 번들을 불러온 경로에 따라 루트가 달라졌습니다.

- 디렉터리 번들(`opa build -b`, `opa run -b` 등)은 `.manifest`를 포함한 디렉터리가 루트가 되고, 그 위의 파일은 번들에 포함되지 않습니다. `opa build`·`opa sign`은 제외된 파일을 경고하지만 다른 명령은 경고하지 않으므로, 테스트용 `.manifest`가 들어 있는 디렉터리를 번들로 불러오지 않도록 주의합니다.
- 디스크에서 읽는 tarball 번들은 루트에 `.manifest`가 있어야 로드됩니다. HTTP·OCI로 받는 번들은 기존처럼 로드되지만 경고가 찍히고 **향후 릴리스에서 로드가 거부**됩니다. `opa build`로 다시 만듭니다.
- 서명(`.signatures.json`) 파일 이름은 번들 루트 기준 `/` 구분자로 바뀌었습니다. 구버전으로 서명한 번들은 다시 서명해야 합니다.

```yaml
services:
  bundle_server:
    url: https://bundles.example.com

bundles:
  authz:
    service: bundle_server
    resource: authz/bundle.tar.gz
    polling:
      min_delay_seconds: 10
      max_delay_seconds: 60
```

- 서명 검증 키를 OPA에 설정하면 서명이 맞지 않는 번들은 거부됩니다. 번들 배포는 "정책 코드를 서비스 배포 없이 바꾸는 통로"이므로 서명·접근 제어·감사가 함께 있어야 합니다.
- v1.23.0의 다른 변경: Compile API에 Lucene(Solr) 타깃 추가, MySQL Compile 타깃 보강(`startswith`·`endswith`·`contains` 거부), 규칙 인덱서 성능 개선, `json.pointer_escape` 내장 함수 추가.

```mermaid
flowchart TD
  A["API 요청"] --> B["PEP: input 조립 (subject, action, resource, context)"]
  B --> C["OPA Decision API로 질의"]
  C --> D{"정책 평가 결과"}
  D -->|"allow true, deny 비어 있음"| E["요청 허용"]
  D -->|"그 외"| F["403 Forbidden과 이유 기록"]
  G["번들 서버"] -->|"주기 폴링, 서명 검증"| H["OPA 번들 로더"]
  H --> D
  D --> I["결정 로그, PII 마스킹 후 전송"]
```

### 3.5 v1.23.3 보안 패치 7건 — 무엇을 막았나

**v1.23.3(2026-12-16)**은 보안 수정 7건을 담은 패치 릴리스입니다. 1.23.2(2026-12-09)의 수정까지 포함하면 이번 달에만 8건입니다. 브리프에 자주 나오는 5건 외에 Policy API 보호와 최적화 빌드 관련 2건도 꼭 챙겨야 합니다.

| GHSA | 문제 | 영향 범위 | 실무 대응 |
|---|---|---|---|
| GHSA-5g9p-48c5-fv9h | `glob.match` 상수 패턴에 대한 값에 백슬래시가 있으면 규칙 인덱스가 그 규칙을 건너뛰어 deny 우회 | 0.13.0~1.23.2 (Wasm·`--disable-indexing` 제외) | 1.23.3으로 올리기 전에는 매칭 값의 백슬래시 거부 |
| GHSA-7f3v-xhx9-r8wj | Wasm에서 `json.is_valid("true")`가 interned 불리언을 해제해 모듈 메모리 손상, 이후 무관한 요청이 잘못된 결과 | 0.37.0~1.23.2로 컴파일한 Wasm | 1.23.3으로 **재컴파일**. Rego 직접 평가·IR은 무영향 |
| GHSA-3vxw-p2w9-mgrj | 객체 컴프리헨션에서 해시가 같은 키(`["db","delete"]`와 `["delete","db"]`)를 덮어쓸 때 같은 버킷의 다른 키가 사라져 `deny` lookup이 실패(fail-open) | 1.8.0~1.23.2, 배열·집합·객체를 키로 쓰는 컴프리헨션 | 1.23.3. 문자열 키·부분 규칙은 무영향 |
| GHSA-j899-53v3-qr3r | `object.subset`이 `super`가 배열, `sub`가 집합일 때 중복 원소로 빠진 원소를 대신해 true | 0.43.0~1.23.2 | 승인 목록 검증에 `object.subset(input.approvals, set)`을 쓰면 즉시 업그레이드 |
| GHSA-23v7-jj5x-3vqm | `opa build -O`와 다중 entrypoint 조합에서 최적화가 부정 오평가 | `-O` 빌드 + entrypoint 여러 개 | `-O` 없이 빌드하거나 entrypoint별 번들, 업그레이드 후 재빌드 |
| GHSA-vr2q-gvqr-8546 | Policy API가 `system` 패키지를 기본 거부하도록 변경(이전에는 PUT 권한이 있으면 `system.authz`를 정의해 인가를 탈취 가능) | 모든 서버 | `/v1/policies/<id>`로 `system.*`을 관리했다면 `server.apis.policy.protected_packages`·`allowed_packages`(기동 시 읽음) 설정 |
| GHSA-9fg8-2894-vcxm | 부분 평가·최적화 빌드에서 `not`에만 쓰인 변수의 defined-check가 빠져, 작성 정책은 거부하는 입력을 최적화 정책이 허용 | `opa build -O 2` 등 최적화 + 정의되지 않을 수 있는 값 | 최적화 없는 평가는 무영향. 최적화 번들은 업그레이드 후 재빌드 |
| (1.23.2) GHSA-3286-9922-cjp3 | 집합 값을 돌려주는 단일 값 규칙과 같은 참조의 `contains` 규칙이 공유 interned 빈 집합을 변조해 프로세스 전역 결정 오염 | 0.56.0~1.23.1 (interned 경로 1.5.0~) | 1.23.2 이상. 같은 참조에 두 규칙을 두지 않기 |

- 1.23.3은 이 밖에 Go `golang.org/x/net` v0.64.0 갱신과 객체 키 충돌 관련 수정(`#9742`)을 포함합니다. 1.23.1은 OPA 바이너리를 Go 1.27.5로 빌드하고 `klauspost/compress`를 1.20.5로 올렸습니다.
- **보안 패치는 "엔진 바이너리"만이 아니라 빌드 산출물까지 포함합니다.** Wasm 번들과 `-O` 최적화 번들은 구버전에서 만든 산출물 자체가 취약하므로, OPA를 올린 뒤 같은 버전으로 다시 빌드해야 합니다.

### 3.6 OPA·OpenFGA·애플리케이션 코드 비교

| 방식 | 데이터 | 질의 | 맞는 경우 | 운영 부담 |
|---|---|---|---|---|
| Spring Security 메서드 보안 | 어노테이션, 권한 문자열 | 단건 | 소수의 역할·소유권 검사, 변경이 적음 | 배포마다 정책 변경 |
| OPA | 번들(Rego + JSON 데이터) | 속성·컨텍스트 평가, 임의 로직 | 시간·금액·IP·규제, 여러 서비스 공통 정책 | 번들 배포·버전·결정 로그 |
| OpenFGA | 관계 튜플(저장소) | 관계 그래프 평가, 역방향 질의 | 공유·상속·멤버십이 핵심 | 튜플 동기화·모델 버전·일관성 |
| 조합 | OpenFGA 관계 + OPA 조건 | 2단 또는 조건부 관계 | 복잡한 엔터프라이즈 | 둘 다의 비용 |

실무에서는 **OpenFGA Check 결과를 OPA의 `input`으로 넣어 조건을 얹거나**, OpenFGA 조건부 관계로 한 번에 처리할 수 있는 조건(시간·IP)만 관계에 붙이고, 조직·금액 같은 도메인 속성 정책은 OPA에 두는 분할이 깔끔합니다.

## 4. Spring Security 7.2 — 메서드 보안과 커스텀 AuthorizationManager

### 4.1 기준선

- **7.2.1**(2026-12-18)이 최신 패치, 7.2.0이 2026-11-20 릴리스. Spring Boot 4.2.0(2026-11-20)은 Spring Security 7.2.0과 Spring Framework 7.1.0을 관리합니다.
- 7.1.4·7.0.10도 2026-12-17에 패치됐습니다. 7.0 라인은 Boot 4.0과 함께 가는 라인입니다.
- 7.0은 Java 17+ 베이스라인과 JSpecify nullability를 도입했습니다.

### 4.2 요청 단위 인가 — SecurityFilterChain

```java
@Bean
SecurityFilterChain apiSecurity(HttpSecurity http) throws Exception {
    http.authorizeHttpRequests(auth -> auth
            .requestMatchers("/actuator/health/**").permitAll()
            .requestMatchers(HttpMethod.GET, "/api/documents/**").hasAuthority("document:read")
            .requestMatchers("/api/admin/**").hasRole("ADMIN")
            .anyRequest().authenticated());
    return http.build();
}
```

- `hasRole("ADMIN")`은 기본 접두사 `ROLE_`를 붙여 `ROLE_ADMIN` 권한을 요구합니다. `hasAuthority`는 문자열을 그대로 비교합니다.
- `AuthorizationManager<RequestAuthorizationContext>`를 빈으로 만들어 `.access(projectAuthorizationManager)`처럼 붙이면 요청 경로·파라미터·헤더를 함께 보는 인가를 넣을 수 있습니다.
- **7.x의 역할 계층**: `RoleHierarchy` 빈과 `GrantedAuthorityDefaults`(접두사 변경) 빈이 있으면 `AuthorizeHttpRequestsConfigurer`가 그 값으로 `DefaultAuthorizationManagerFactory`를 만들어 씁니다. 메서드 보안 쪽도 `PrePostMethodSecurityConfiguration`이 `RoleHierarchy` 빈을 자동으로 주입받습니다(7.2.1 소스 확인). 즉 특별한 이유가 없으면 **`RoleHierarchy` 빈 하나만 등록**하면 됩니다.

### 4.3 메서드 보안 — 인터셉터 순서와 어노테이션

`@EnableMethodSecurity`는 기본으로 `@PreAuthorize`·`@PostAuthorize`·`@PreFilter`·`@PostFilter`를 켜고, `@Secured`는 `securedEnabled = true`, JSR-250(`@RolesAllowed`)은 `jsr250Enabled = true`를 줘야 켜집니다. Spring Boot의 보안 스타터는 메서드 보안을 기본으로 켜지 않습니다.

| 어노테이션 | 실행 시점 | 하는 일 |
|---|---|---|
| `@PreFilter` | 메서드 전 | 컬렉션 인자를 권한 식으로 거름 |
| `@PreAuthorize` | 메서드 전 | 인자·`authentication`으로 호출 허용 여부 결정 |
| `@Secured` / `@RolesAllowed` | 메서드 전 | 역할 기반 검사(각각 옵션 활성 필요) |
| `@PostAuthorize` | 메서드 후 | `returnObject`로 결과 객체의 소유권·속성 검사(IDOR 방어) |
| `@PostFilter` | 메서드 후 | 반환 컬렉션을 거름 |

- 인터셉터 순서는 `AuthorizationInterceptorsOrder`가 정합니다: `PRE_FILTER` 100 → `PRE_AUTHORIZE` 200 → `SECURED` 300 → `JSR250` 400 → `SECURE_RESULT` 450 → `POST_AUTHORIZE` 500 → `POST_FILTER` 600. 기본 order가 낮아 `@Transactional`(기본 `LOWEST_PRECEDENCE`)보다 인가가 먼저 실행됩니다. `@EnableMethodSecurity(offset = ...)`로 우선순위를 조정할 수 있습니다.
- 한 메서드에 여러 어노테이션이 붙으면 **직렬로 모두 평가**되어 AND처럼 동작합니다.
- `@PostAuthorize("returnObject.owner == authentication.name")`은 반환된 객체를 보고 판단하므로, 조회 결과가 없을 때(`returnObject == null`) 식이 어떻게 평가되는지까지 테스트해야 합니다. `null`이면 식이 실패해 403이 나는 것이 보통의 기대 동작입니다.
- **거부를 예외 대신 값으로 처리**: `@HandleAuthorizationDenied(handlerClass = NullMethodAuthorizationDeniedHandler.class)`를 붙이고 `MethodAuthorizationDeniedHandler`를 빈으로 등록하면, 거부된 필드에 `null`이나 마스킹 값을 돌려주며 응답을 만들 수 있습니다(6.3+, `@PreAuthorize`·`@PostAuthorize`와 메서드가 던진 `AuthorizationDeniedException`에 모두 동작). 기본 동작은 `AuthorizationDeniedException`(=`AccessDeniedException` 하위) 던지기입니다.

### 4.4 커스텀 AuthorizationManager — 6.5와 7은 소스 호환이 아니다

Spring Security 6.4에서 `AuthorizationManager`에 `AuthorizationResult`를 돌려주는 `authorize()`가 추가되고 `check()`는 deprecated됐습니다. **7.0에서 `check()`가 제거**됐습니다. 6.x에서 `check(Supplier<Authentication>, T)`를 구현한 커스텀 매니저는 7에서 컴파일되지 않습니다.

7.2.1의 인터페이스는 다음과 같습니다.

```java
public interface AuthorizationManager<T> {

    default void verify(Supplier<? extends @Nullable Authentication> authentication, T object) {
        AuthorizationResult result = authorize(authentication, object);
        if (result != null && !result.isGranted()) {
            throw new AuthorizationDeniedException("Access Denied", result);
        }
    }

    @Nullable
    AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication, T object);
}
```

- 구현할 메서드는 `authorize()` 하나입니다. 반환형은 `AuthorizationDecision`(true/false)이나 `ExpressionAuthorizationDecision`(식 결과와 상세)입니다. `verify()`는 기본 메서드라 그대로 두면 거부 시 `AuthorizationDeniedException`을 던집니다.
- 6.5에서 `verify()`가 `AuthorizationDecision check(...)`를 부르던 코드를 7로 옮기면 `authorize()`가 `AuthorizationResult`를 돌려주는 형태로 바뀝니다. `AuthorizationDecision`은 `AuthorizationResult`의 구현체이라 `true/false` 판정 코드는 대부분 그대로 동작하지만, `check()` 오버라이드는 시그니처가 사라졌으므로 소스 비호환이 맞습니다.

**요청 단위 커스텀 매니저** 예시입니다.

```java
public final class ProjectAuthorizationManager
        implements AuthorizationManager<RequestAuthorizationContext> {

    private final ProjectPermissionPolicy policy;

    public ProjectAuthorizationManager(ProjectPermissionPolicy policy) {
        this.policy = policy;
    }

    @Override
    public AuthorizationResult authorize(Supplier<? extends @Nullable Authentication> authentication,
                                         RequestAuthorizationContext context) {
        Authentication user = authentication.get();
        String projectId = context.getRequest().getParameter("projectId");
        if (user == null || !user.isAuthenticated() || projectId == null) {
            return new AuthorizationDecision(false);
        }
        return new AuthorizationDecision(policy.canManage(user, projectId));
    }
}
```

```java
http.authorizeHttpRequests(auth -> auth
    .requestMatchers("/api/projects/**").access(projectAuthorizationManager)
    .anyRequest().authenticated());
```

**메서드 단위**는 SpEL에서 빈을 부르는 방식이 간결합니다.

```java
@Component("docPerm")
public class DocumentPermission {

    private final OpenFgaClient fga;

    public DocumentPermission(OpenFgaClient fga) {
        this.fga = fga;
    }

    public boolean canRead(Authentication auth, String documentId) {
        if (auth == null || !auth.isAuthenticated()) {
            return false;
        }
        return fga.check(new ClientCheckRequest()
                .user("user:" + auth.getName())
                .relation("can_read")
                ._object("document:" + documentId)
                .consistency(ConsistencyPreference.HigherConsistency))
            .get()
            .getAllowed();
    }
}
```

```java
@PreAuthorize("@docPerm.canRead(authentication, #documentId)")
public DocumentResponse read(String documentId) { ... }
```

- SpEL의 `authentication`은 현재 인증 객체입니다. `@PostAuthorize("@docPerm.canRead(authentication, returnObject.id)")`처럼 반환값과 함께 쓰면 조회 후 소유권 검사가 됩니다.
- 외부 PDP 호출은 반드시 타임아웃을 두고 실패 시 **fail-closed**(거부)로 처리합니다. 예외를 "허용"으로 해석하는 헬퍼를 만들지 않습니다.
- 방식은 두 가지입니다. ① 여기처럼 SpEL 빈 호출, ② `AuthorizationManagerFactory<MethodInvocation>`를 구현해 `hasRole`·`authenticated` 같은 표준 매니저까지 커스터마이즈. `DefaultAuthorizationManagerFactory<MethodInvocation>`를 상속·위임해 `AuthorizationManagers.anyOf(...)`로 조합하는 것이 공식 문서의 "Customizing Authorization Managers" 패턴입니다.

### 4.5 RoleHierarchy와 rolePrefix — 7.0에서 deprecated

`AbstractSecurityExpressionHandler.setRoleHierarchy()`는 **7.0에서 deprecated**(`@Deprecated(since = "7.0")`)됐습니다. 7.1이 아닙니다. 대체 경로는 `DefaultAuthorizationManagerFactory`에 역할 계층과 접두사를 싣는 것입니다.

```java
@Bean
RoleHierarchy roleHierarchy() {
    return RoleHierarchyImpl.withRolePrefix("ROLE_")
            .role("ADMIN").implies("EDITOR")
            .role("EDITOR").implies("VIEWER")
            .build();
}

@Bean
DefaultAuthorizationManagerFactory<MethodInvocation> methodSecurityAuthorizationManagerFactory(
        RoleHierarchy roleHierarchy) {
    var factory = new DefaultAuthorizationManagerFactory<MethodInvocation>();
    factory.setRoleHierarchy(roleHierarchy);
    factory.setRolePrefix("ROLE_");
    return factory;
}
```

- `RoleHierarchy` 빈만 등록해도 웹(`AuthorizeHttpRequestsConfigurer`)과 메서드 보안(`PrePostMethodSecurityConfiguration`)이 자동으로 가져갑니다. 위 두 번째 빈은 `rolePrefix` 변경이나 `additionalAuthorization`(예: MFA 필수) 같은 추가 설정이 필요할 때만 둡니다.
- `RoleHierarchyImpl.fromHierarchy("ROLE_ADMIN > ROLE_EDITOR\nROLE_EDITOR > ROLE_VIEWER")`처럼 문자열로도 만들 수 있습니다. 계층이 깊어질수록 `hasRole`의 권한 해석이 그만큼 넓어진다는 점은 테스트로 고정합니다.
- HTTP 쪽에서 커스텀 접두사·계층을 완전히 통제하려면 `AuthorizationManagerFactory<RequestAuthorizationContext>` 빈을 직접 등록합니다. `AuthorizeHttpRequestsConfigurer`는 이 타입의 빈이 없을 때만 `RoleHierarchy`·`GrantedAuthorityDefaults`로 기본 팩토리를 만듭니다.

### 4.6 프록시 함정과 403 처리

- **self-invocation**: 같은 클래스의 다른 메서드에서 `this.read(id)`로 부르면 프록시를 지나지 않아 `@PreAuthorize`가 실행되지 않습니다. 컨트롤러·서비스 경계를 넘겨 호출하거나 별도 빈으로 분리합니다.
- **private·final·static 메서드와 final 클래스**: Spring AOP 프록시가 재정의할 수 없어 어노테이션이 무시될 수 있습니다. 공개 인스턴스 메서드에 붙입니다.
- **인터페이스 vs 구현 클래스**: 메서드 보안 어노테이션은 구현 클래스의 메서드에 붙이는 것이 안전합니다. JDK 동적 프록시와 CGLIB 설정에 따라 탐색 경로가 달라지고, 인터페이스에는 `-parameters`가 없어 인자 이름 기반 SpEL(`#id`)이 실패할 수 있습니다. `@EnableMethodSecurity(mode = AdviceMode.ASPECTJ)`로 컴파일 시점 위빙을 쓰면 self-invocation도 잡지만 빌드 설정이 복잡해집니다.
- **`@Transactional`과 순서**: 기본 order 덕분에 인가가 트랜잭션보다 먼저 열립니다. 반대로 트랜잭션을 먼저 열면 거부된 요청도 커넥션·트랜잭션을 잡고 롤백해야 하므로 권장하지 않습니다.
- **403 응답 형식**: 메서드 보안이 던진 `AuthorizationDeniedException`은 `AccessDeniedException`의 하위 클래스라 서블릿에서는 `ExceptionTranslationFilter`가 `AccessDeniedHandler`로 넘깁니다. 403을 RFC 9457 Problem Details로 만들려면 `AccessDeniedHandler`에서 `handlerExceptionResolver`에 위임하는 방법을 씁니다([Spring Boot 예외 처리와 Problem Details 실무 설계](/posts/spring-boot-error-handling-problem-details/)).
- **비동기·리액티브**: `@Async`로 넘어간 스레드에는 `SecurityContext`가 전파되지 않으니 위임 실행기(`DelegatingSecurityContextExecutor`)나 컨텍스트 전파 설정이 필요합니다. WebFlux에서는 `@EnableReactiveMethodSecurity`와 `ReactiveAuthorizationManager`를 쓰고, 리액티브 체인 안에서 `block()`을 부르지 않습니다.

```mermaid
sequenceDiagram
  participant C as 컨트롤러
  participant P as Spring AOP 프록시
  participant I as BeforeMethodInterceptor
  participant M as 커스텀 AuthorizationManager
  participant FGA as OpenFGA
  C->>P: documentService.read(id)
  P->>I: PreAuthorize 인터셉트
  I->>M: authorize(authentication, methodInvocation)
  M->>FGA: Check user:sub, can_read, document:id
  FGA-->>M: allowed
  alt 허용
    M-->>I: AuthorizationDecision true
    I-->>P: 메서드 실행 진행
    P-->>C: 반환값
  else 거부
    M-->>I: AuthorizationDecision false
    I-->>P: AuthorizationDeniedException
    P-->>C: ExceptionTranslationFilter가 403 처리
  end
```

## 5. PostgreSQL RLS의 성능 함정과 인덱싱 패턴

### 5.1 정책 기본은 앞 글에, 이 장은 성능

[멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/)에서 RLS의 기본을 다뤘습니다. `ENABLE` + `FORCE`, 테이블 소유자가 아닌 런타임 role, `SET LOCAL` 또는 `set_config(..., true)`, `NULLIF(current_setting('app.tenant_id', true), '')::uuid`, 정책 식을 스칼라 서브쿼리 `(SELECT ...)`로 감싸 `InitPlan`으로 만드는 것까지입니다. 이 장은 그 위에서 **정책 식이 행마다 평가되거나 인덱스를 못 쓰게 되는 함정 다섯 가지**를 실측 수치와 함께 정리합니다.

### 5.2 함정 1 — PL/pgSQL 함수의 기본 VOLATILE

```sql
CREATE OR REPLACE FUNCTION app.current_tenant() RETURNS uuid
LANGUAGE plpgsql AS $$
BEGIN
  RETURN NULLIF(current_setting('app.tenant_id', true), '')::uuid;
END $$;

CREATE POLICY tenant_isolation ON documents
  USING (tenant_id = app.current_tenant());
```

PostgreSQL에서 함수의 기본 휘발성은 `VOLATILE`입니다. 옵티마이저는 `VOLATILE` 함수가 행마다 다른 값을 낼 수 있다고 보고, 정책 식을 **행마다** 호출합니다. 큰 테이블에서 이 형태는 **1,877 ms**가 걸렸고, 같은 함수를 `STABLE`로 선언하거나 `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)` 스칼라 서브쿼리로 인라인하면 **14.5 ms**로 줄었습니다.

- `STABLE`은 "한 문장 안에서는 같은 결과"라는 약속입니다. 트랜잭션 시작 시 정한 `current_setting('app.tenant_id')`는 문장 안에서 변하지 않으므로 `STABLE`이 정확합니다. 반대로 호출할 때마다 변하는 함수(예: 시퀀스, 외부 상태)에 `STABLE`을 붙이면 다른 결과를 내는 잘못된 표시가 됩니다.
- PL/pgSQL 자체의 호출 오버헤드도 있으므로, 가능하면 정책 식에 SQL 식을 바로 쓰고 함수를 쓸 때는 `STABLE`·`SQL` 언어를 검토합니다. `EXPLAIN (ANALYZE, BUFFERS)`에서 `InitPlan`이 보이는지 확인합니다.

### 5.3 함정 2 — 멤버십 서브쿼리보다 요청 시작 시 단일 값

```sql
-- 피할 형태: 정책이 요청마다 멤버십을 다시 본다
CREATE POLICY tenant_member ON documents
  USING (
    tenant_id IN (
      SELECT m.tenant_id FROM memberships m
      WHERE m.user_id = current_setting('app.user_id', true)::uuid
    )
  );
```

이 형태는 **80 ms**가 걸렸습니다. 반면에 요청 시작 시 사용자가 활성 테넌트의 멤버인지 애플리케이션(또는 세션 설정 단계)에서 한 번 검증하고, `app.tenant_id`에 **단일 uuid**를 심은 뒤 정책이 `tenant_id = (SELECT ...::uuid)`만 비교하면 **0.30 ms**입니다.

- 정책이 "단일 값과의 등치 비교"가 되면 `(tenant_id, ...)` 선두 인덱스의 Index Cond로 쓰입니다. 멤버십 IN 서브쿼리는 행별 SubPlan이나 세미조인으로 남아 인덱스 경로를 막습니다.
- 사용자가 여러 테넌트에 속할 수 있으면 "그 요청에서 선택한 테넌트" 하나만 `app.tenant_id`에 넣고, 멤버십은 요청 인증 단계에서 검증합니다. 테넌트를 바꾸는 요청은 새 트랜잭션에서 다시 세팅합니다.
- 이 권한 검증은 RLS와 별개로 **API 계층의 테넌트 경계 검사**이기도 합니다. 토큰의 `tenant_id`를 그대로 믿지 말고 활성 테넌트 소속을 확인합니다.

### 5.4 함정 3 — LEAKPROOF와 비-leakproof 조건

PostgreSQL 문서는 RLS 정책에 대해 이렇게 말합니다. "이 식은 사용자 쿼리의 어떤 조건·함수보다도 먼저 **행마다** 평가된다. (유일한 예외는 leakproof 함수로, 정보를 누출하지 않음이 보장되어 옵티마이저가 행 보안 검사보다 앞에 적용할 수 있다.)"

- 사용자 쿼리의 `WHERE lower(customer_email) = ...`나 `WHERE customer_email LIKE 'kim%'`에 쓰이는 `lower()`와 `LIKE`(`~~`)는 **leakproof가 아닙니다**. 그래서 옵티마이저가 이 조건을 정책 검사 앞으로 당길 수 없고, email 인덱스로 먼저 좁히지 못합니다. 정책의 테넌트 인덱스로 스캔한 뒤 `Filter`로 email을 거르게 되어, 큰 테넌트에서 **34~45 ms**가 걸렸습니다.
- 해결 1 — **생성 컬럼 + 등치 비교**: `lower()`를 쓰기 시점으로 옮긴 `customer_email_lower` 생성 컬럼에 인덱스를 만들고, 쿼리도 `customer_email_lower = $1`(파라미터는 이미 소문자)로 씁니다. 등치 연산자는 leakproof라 인덱스 조건으로 정책 앞에 놓일 수 있어 **0.25 ms**로 줄었습니다.
- 해결 2 — **`text_pattern_ops`와 범위 연산자**: `customer_email text_pattern_ops` 인덱스를 만들고 접두 검색을 `customer_email ~>=~ 'kim' AND customer_email ~<~ 'kim' || chr(127)`처럼 범위 연산자로 씁니다. `~>=~`·`~<~`는 leakproof 연산자라 정책 앞에서 인덱스를 탈 수 있어 **0.30 ms**였습니다.
- **직접 만든 함수를 `LEAKPROOF`로 표시하는 것은 금지에 가깝습니다.** leakproof 표시는 오류 메시지·타이밍으로 다른 행의 정보가 새지 않는다는 약속이고, 틀리면 정책 우회로 이어집니다. 슈퍼유저만 표시할 수 있으니 일반 앱 role에는 줄 수 없습니다.

### 5.5 함정 4 — 관리자 우회 CASE는 Filter로 떨어진다

```sql
-- 피할 형태: CASE WHEN이 정책을 인덱스 불가 조건으로 만든다
CREATE POLICY tenant_or_admin ON documents
  USING (
    CASE WHEN current_setting('app.is_admin', true) = 'true' THEN true
         ELSE tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    END
  );
```

- `CASE WHEN`은 `tenant_id = ...` 같은 간단한 부등식이 아니라 조건부 식이라서, 옵티마이저가 인덱스 조건으로 쓰지 못하고 **스캔 후 Filter**로 평가합니다. 관리자 요청은 테이블 전체를 읽게 되고, 일반 요청도 정책이 유일한 테넌트 조건이면 인덱스 이점이 사라집니다.
- 해결은 두 겹입니다. ① 애플리케이션 쿼리는 항상 명시적 `WHERE tenant_id = ?`를 붙입니다(Hibernate `@TenantId`나 리포지터리 조건). ② 관리자 교차 테넌트 경로는 `CASE`가 아니라 **별도 role과 정책**으로 분리합니다. `CREATE POLICY ... TO app_role`처럼 정책을 role에 묶으면 일반 role과 관리자 role이 다른 정책을 받습니다.
- 관리자 경로는 감사 로그를 남기고, 일반 요청과 같은 커넥션 풀을 공유할 때 세션 변수가 섞이지 않도록 `SET LOCAL`·`set_config(..., true)`만 씁니다.

### 5.6 함정 5 — 세션 오염과 fail-closed

- `SET`(세션)은 PgBouncer transaction pooling에서 금지입니다. 커밋·롤백 뒤에도 세션에 남아 다른 요청이 이어받습니다. 트랜잭션 안에서 `SET LOCAL` 또는 `set_config('app.tenant_id', ?, true)`를 씁니다([멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/)의 2.4절).
- `current_setting('app.tenant_id', true)`는 한 번이라도 `SET`한 세션에서 `RESET`·`DISCARD ALL` 뒤에도 `NULL`이 아니라 `''`를 돌려줍니다. 그래서 정책마다 `NULLIF(..., '')`가 필요합니다. 빠뜨리면 `invalid input syntax for type uuid: ""`가 나거나, `COALESCE`로 기본값을 주면 빈 문자열이 통과합니다.
- **fail-closed**는 정책이 `tenant_id = NULL`로 평가되어 0행이 되는 동작입니다. 정책에 `COALESCE(..., 'default')` 같은 폴백을 넣지 않습니다. `WITH CHECK`를 명시해 다른 테넌트로의 INSERT·UPDATE도 막습니다.
- RLS는 테이블 단위 방어선입니다. **객체 단위 공유(ReBAC)를 RLS로 표현하려고 하면** 행마다 ACL 조인을 해야 해서 인덱스·성능이 무너집니다. 테넌트 경계는 RLS, 객체·관계 단위는 OpenFGA나 OPA로 나누는 것이 맞습니다.

### 5.7 인덱싱 패턴 정리

| 정책/조건 | 인덱스 | 확인할 계획 |
|---|---|---|
| `tenant_id = (SELECT ...::uuid)` | `(tenant_id, ...)` 복합 인덱스의 선두 | Index Cond에 `tenant_id`, InitPlan 존재 |
| 대소문자 무시 등치 `lower(email) = ?` | `customer_email_lower` 생성 컬럼 + B-Tree | Index Cond에 생성 컬럼, `Rows Removed by Filter` 감소 |
| 접두 검색 `email LIKE 'kim%'` | `email text_pattern_ops` + `~>=~`·`~<~` | Index Cond 범위, 비-leakproof 함수 없음 |
| 유니크 제약 | `UNIQUE (tenant_id, invoice_no)`처럼 테넌트 키 포함 | 테넌트별 유니크라 전역 충돌 없음 |
| 부분 조회 | `(tenant_id, created_at DESC) WHERE deleted_at IS NULL` | 부분 인덱스 술어가 쿼리와 일치 |

- `tenant_id::text = ...`처럼 정책에서 컬럼을 함수로 감싸면 인덱스를 못 씁니다. 컬럼 타입을 그대로 비교합니다.
- 모든 계획 확인은 `EXPLAIN (ANALYZE, BUFFERS)`로 합니다. `Index Cond`에 테넌트가 있는지, `Rows Removed by Filter`가 큰지, `InitPlan`이 있는지, 루프(`loops`)가 행마다 도는지 봅니다. 인덱스 설계 일반은 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)를 참고하세요.
- 인덱스를 추가하면 쓰기 비용과 HOT 갱신이 줄어듭니다. 테넌트 키가 들어간 복합 인덱스는 개수부터 최소화합니다.

## 6. 계층별 인가 아키텍처, 운영과 마이그레이션 체크리스트

### 6.1 계층별 방어선

| 계층 | 하는 일 | 하지 않는 일 |
|---|---|---|
| 게이트웨이·엣지 | 인증 여부, 경로 접근, 속도 제한, 토큰 서명 검증 | 객체 단위 소유권 판단 |
| HTTP 보안(`SecurityFilterChain`) | 경로·메서드 단위 권한, CSRF·CORS | DB 조회 없이 복잡한 관계 평가 |
| 메서드 보안 | 행동·객체 단위 인가(PDP 호출) | 테넌트 격리의 유일한 방어선 |
| 데이터(RLS·쿼리 필터) | 테넌트 경계, `tenant_id` 강제 | 객체 공유 관계의 계산 |

방어선은 **층마다 같은 사실을 서로 다른 방식으로 확인**합니다. 토큰에는 `tenant_id`가 있고, 서비스는 활성 테넌트 소속을 검증하고, SQL은 명시적 `WHERE tenant_id = ?`를 붙이고, RLS가 마지막으로 막습니다. 한 겹이 뚫려도 다음 겹이 막고, 어느 겹이 막았는지 감사 로그에 남깁니다.

### 6.2 캐싱과 일관성

- **요청 내 캐시**: 같은 요청에서 같은 (user, relation, object) Check를 여러 번 하지 않도록 request-scoped 메모를 둡니다.
- **공유 캐시**: Redis에 결정을 캐시할 때 키에 테넌트·정책 버전(OpenFGA `authorization_model_id`, OPA 번들 revision)을 포함합니다. 키 설계는 [Redis 캐시 실무 설계](/posts/redis-cache-design/)의 무효화 패턴을 그대로 따릅니다.
- **음성 캐시(거부)는 특히 짧게** 둡니다. 권한이 부여된 직후 "거부" 캐시가 남으면 사용자가 새로 받은 권한을 쓰지 못합니다. 반대로 "허용" 캐시는 회수 직후 위험하므로 쓰기·회수 이벤트에서 무효화합니다.
- **원본 쓰기 직후**에는 OpenFGA `HIGHER_CONSISTENCY`, OPA 최신 번들 revision 확인, 또는 캐시 무효화 후 조회 중 하나를 명시적으로 고릅니다.

### 6.3 감사와 관측

- 결정마다 **누가·무엇을·어느 자원에·허용/거부·이유·정책 버전·상관 ID**를 남깁니다. OpenFGA는 Expand와 Check 결과만으로 "왜"가 부족하므로 모델 테스트와 함께 결정 로그를 남기고, OPA는 결정 로그(decision logs)에 `input`이 통째로 들어갈 수 있어 **PII 마스킹 규칙**(`mask_rule`)을 먼저 정합니다.
- 거부율·PDP 지연·타임아웃·fail-closed 횟수를 메트릭으로 내고, PDP 호출을 추적 스팬으로 남깁니다([OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)).
- 감사 로그는 append-only 저장소에 두고, 운영자가 삭제·수정하지 못하게 합니다.

### 6.4 마이그레이션 — RBAC에서 하이브리드로

1. **결정 지점 목록화**: 코드에서 `hasRole`·`isOwner`·`if (userId.equals(...))`로 흩어진 검사를 모으고, 역할·권한 매트릭스와 객체 소유권을 문서화합니다.
2. **새 PDP를 섀도 모드로**: 실제 결정은 기존 코드가 내리되, 새 OpenFGA/OPA 결정을 함께 호출해 로그만 비교합니다. 불일치율과 사유를 본 뒤 전환합니다.
3. **데이터 백필 + 이중 쓰기**: 기존 `owner_id`·`project_members`에서 튜플을 만들고, 도메인 쓰기와 튜플 쓰기를 아웃박스로 묶습니다. 멱등 쓰기(`on_duplicate: "ignore"`)와 재조정 작업을 먼저 둡니다.
4. **엔드포인트 단위 전환**: 기능 플래그로 한 경로씩 PDP 결정을 켭니다. 실패 시 이전 경로로 되돌릴 수 있어야 합니다.
5. **모델 버전 관리**: OpenFGA 모델은 새 버전으로만 쓰고, 애플리케이션 배포에 `authorization_model_id`를 고정합니다. OPA 번들은 서명된 revision과 롤백용 이전 번들을 함께 보관합니다.

### 6.5 체크리스트

- [ ] 인증(401)과 인가(403/404)를 응답에서 구분하고, 숨겨야 할 자원은 404로 응답한다
- [ ] 역할·관계·조건 중 무엇이 결정을 좌우하는지 문서화했고, 모델 선택의 근거가 있다
- [ ] 객체 단위 접근(IDOR)을 `@PostAuthorize`·PDP·쿼리 필터 중 어디서 막는지 정했다
- [ ] PDP 호출에 타임아웃이 있고, 실패 시 fail-closed다
- [ ] 토큰 클레임을 실시간 권한으로 오해하지 않고, 회수·변경 경로가 있다
- [ ] 테넌트 경계를 RLS·명시적 WHERE·세션 컨텍스트로 이중 확인한다
- [ ] RLS 정책 함수는 `STABLE`이거나 스칼라 서브쿼리로 `InitPlan`이 되고, `EXPLAIN (ANALYZE, BUFFERS)`로 확인했다
- [ ] 비-leakproof 조건(`lower()`, `LIKE`)이 정책 뒤로 밀리지 않도록 생성 컬럼·연산자 패턴을 썼다
- [ ] OpenFGA/OPA/Spring Security를 최신 패치로 올렸고, Wasm·`-O` 번들은 재빌드했다
- [ ] 결정 로그에 정책·모델 버전과 상관 ID가 남고, PII 마스킹이 적용된다

인가는 "역할이 있나"를 묻는 한 줄의 검사가 아니라, **어떤 사실을 어느 계층에서 어떤 모델로 확인할지 정하는 일**입니다. RBAC로 거친 문을 지키고, 객체 단위는 ReBAC으로 풀고, 조건은 OPA나 조건부 관계로 얹고, 마지막은 RLS가 데이터에서 막게 하면 — 쟁점은 엔진 선택이 아니라 그 결정을 얼마나 일관되게 설명하고 감사할 수 있는가로 옮겨 갑니다.
