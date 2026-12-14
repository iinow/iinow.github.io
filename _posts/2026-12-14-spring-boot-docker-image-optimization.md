---
layout: post
title: "Spring Boot Docker 이미지 최적화 실무 — Layered JAR, BuildKit 캐시, AOT Cache, Distroless까지"
summary: "Uber JAR을 그대로 COPY하면 1줄 수정에도 의존성 레이어가 통째로 다시 올라갑니다. jarmode=tools 4레이어, BuildKit 캐시·시크릿, Java 25 AOT Cache, Distroless와 jlink까지 이미지와 배포 시간을 함께 줄이는 순서를 정리합니다."
image: /img/og/spring-boot-docker-image-optimization.png
image_alt: "Spring Boot Docker 이미지 최적화 실무 — Layered JAR, BuildKit 캐시, AOT Cache, Distroless까지"
category: 개발
lang: ko
ref: spring-boot-docker-image-optimization
---

<dl class="facts">
  <div><dt>추출 레이어</dt><dd>4개</dd></div>
  <div><dt>AOT Cache</dt><dd class="long">Java 25+</dd></div>
  <div><dt>의존성 캐시</dt><dd class="long">BuildKit</dd></div>
  <div><dt>실행 사용자</dt><dd class="long">nonroot</dd></div>
</dl>

## “이미지 1.1GB, 그런데 코드는 한 줄 고쳤다”

금요일 오후 배포였습니다. 컨트롤러에서 `if` 하나를 고쳤고, 커밋은 한 줄이었습니다. CI는 40초 만에 이미지를 만들었는데, 레지스트리에 올리는 데 2분, 노드 세 대가 당겨 받는 데 3분이 더 걸렸습니다. 배포 전체 시간의 80%가 “바뀌지 않은 것”을 다시 옮기는 데 쓰였습니다.

```text
$ docker images app
REPOSITORY   TAG       SIZE
app          a1b2c3d   1.13GB

$ docker history app:a1b2c3d
IMAGE        CREATED BY                                      SIZE
...          CMD ["java" "-jar" "/app/app.jar"]              0B
...          COPY /app.jar /app/app.jar # buildkit           1.02GB   ← 전부 여기
...          ENV LANG=C.UTF-8                                0B
```

1.02GB짜리 레이어 하나에 의존성과 우리 코드가 같이 들어 있습니다. 한 줄을 고치면 이 레이어의 해시가 바뀌고, Docker는 그 1.02GB를 통째로 새 레이어로 만듭니다. 레지스트리는 이미 갖고 있는 수백 MB를 다시 받고, 노드는 다시 내려받습니다. 이미지 크기를 줄이는 것보다 먼저 손봐야 할 것은 **바뀌는 것과 바뀌지 않는 것을 분리하는 일**입니다.

이 글은 실무에서 실제로 막히는 지점을 여섯 개로 정리합니다.

1. **`COPY app.jar` 한 줄이 의존성 전체를 우리 코드와 같은 레이어에 묶었습니다.** `jarmode=tools`로 4개 레이어를 나눕니다.
2. **`COPY . .`가 `.git`과 `.env`까지 빌드 컨텍스트에 넣었습니다.** `.dockerignore`와 BuildKit 캐시·시크릿 마운트로 정리합니다.
3. **사설 저장소 비밀번호를 `ARG`로 넘겼더니 이미지 히스토리에 남았습니다.** 시크릿 마운트로 바꿉니다.
4. **Java 25로 올렸는데 AOT Cache를 켜지 않아 시작 시간이 그대로였습니다.** 트레이닝 런의 조건 다섯 개를 맞춥니다.
5. **Alpine으로 줄였더니 피크 시간에 `EAI_AGAIN`이 났습니다.** musl 리졸버와 `ndots:5`가 만나는 지점입니다.
6. **`jlink`로 40MB 런타임을 만들었는데 `ClassNotFoundException`이 났습니다.** 빠뜨리기 쉬운 모듈 목록이 있습니다.

## 1. 레이어는 “크기”가 아니라 “변경 빈도”로 나눈다

### 1.1 공식 문서가 말하는 두 가지 손해

Spring Boot 문서는 Uber JAR을 그대로 이미지에 넣는 방식의 문제를 두 문장으로 정리합니다.

> There's always a certain amount of overhead when running an uber jar without unpacking it, and in a containerized environment this can be noticeable. (Spring Boot, *Efficient Container Images*)

> putting your application's code and all its dependencies in one layer in the Docker image is not optimal (같은 문서)

첫 번째는 실행 오버헤드입니다. Uber JAR은 안쪽 `BOOT-INF/lib/*.jar`를 읽어야 하므로 클래스 로딩 경로가 한 겹 더 들어갑니다. 두 번째가 더 큰 문제입니다. 의존성은 몇 달에 한 번 바뀌고 우리 코드는 하루에도 여러 번 바뀌는데, 둘이 같은 레이어에 있으면 **자주 바뀌는 쪽이 항상 드문 쪽을 끌고 갑니다.** 문서의 표현대로 “jar 파일을 애플리케이션 클래스보다 앞 레이어에 두면, Docker는 보통 맨 아래 레이어만 바꾸고 나머지는 캐시에서 가져온다”입니다.

### 1.2 `jarmode=tools` — Spring Boot 3.3 이후의 표준

Spring Boot은 jar 안에 `layers.idx`를 넣어 두고, `tools` 모드로 그 레이어를 물리적으로 풀어 줍니다.

```shell
$ java -Djarmode=tools -jar app.jar list-layers
$ java -Djarmode=tools -jar app.jar extract --layers --destination extracted
```

추출 결과는 네 디렉터리이고, **COPY 순서가 곧 이미지 레이어 순서**입니다.

```text
extracted/
├── dependencies/          # 일반 릴리스 의존성 (가장 안 바뀜)
├── spring-boot-loader/    # org/springframework/boot/loader
├── snapshot-dependencies/ # -SNAPSHOT 의존성
└── application/           # 우리 클래스 + 리소스 + application.jar(러너)
```

문서가 정의한 순서도 같습니다 — `dependencies` → `spring-boot-loader` → `snapshot-dependencies` → `application`. `snapshot-dependencies`가 `application`보다 앞인 이유는 스냅샷이 릴리스보다 자주 바뀌지만 우리 코드보다는 덜 바뀌기 때문입니다.

```dockerfile
FROM eclipse-temurin:25-jdk AS builder
WORKDIR /builder
ARG JAR_FILE=build/libs/app.jar
COPY ${JAR_FILE} application.jar
RUN java -Djarmode=tools -jar application.jar extract --layers --destination extracted

FROM eclipse-temurin:25-jre
WORKDIR /application
COPY --from=builder /builder/extracted/dependencies/ ./
COPY --from=builder /builder/extracted/spring-boot-loader/ ./
COPY --from=builder /builder/extracted/snapshot-dependencies/ ./
COPY --from=builder /builder/extracted/application/ ./
ENTRYPOINT ["java", "-jar", "application.jar"]
```

`application/` 안의 `application.jar`는 Uber JAR이 아닙니다. 문서의 설명 그대로 **“애플리케이션 코드만 담고, 추출된 jar 파일들을 참조하는 얇은 러너”** 입니다. 이 구조가 중요한 이유는 크기가 아니라 다음 절의 AOT Cache·CDS가 이 레이아웃을 전제로 하기 때문입니다.

```mermaid
flowchart TB
  S["코드 1줄 수정"] --> B["builder 스테이지<br/>bootJar"]
  B --> J["application.jar<br/>(uber JAR)"]
  J --> X["jarmode=tools extract --layers"]
  X --> D1["dependencies/<br/>캐시 적중"]
  X --> D2["spring-boot-loader/<br/>캐시 적중"]
  X --> D3["snapshot-dependencies/<br/>캐시 적중"]
  X --> D4["application/<br/>새 레이어"]
  D1 --> R["런타임 이미지"]
  D2 --> R
  D3 --> R
  D4 --> R
```

코드를 고치면 맨 끝 레이어만 새로 만들어집니다. 레지스트리에 추가로 올라가는 양은 수 MB이고, 노드가 받는 것도 그만큼입니다.

### 1.3 `layertools`는 Spring Boot 4.1에서 사라졌다

예전 글과 블로그에 남아 있는 `-Djarmode=layertools`는 이제 쓰면 안 됩니다. `tools`가 3.3에서 대체재로 들어오면서 `layertools`는 deprecated가 됐고, Spring Boot 4.1 릴리스 노트에 이렇게 적혔습니다.

> The deprecated layertools jar mode has been removed in this release. If you were still using it, please move to `tools` that provides the same features (and more). (Spring Boot 4.1 Release Notes)

제거 이슈(spring-boot #48568)는 4.1.0-M1 마일스톤으로 닫혔고, 담당자는 “4.0에서 지웠어야 했는데 기회를 놓쳤다”고 코멘트했습니다. 즉 **4.0.x에서는 경고와 함께 동작하고, 4.1부터는 실패**합니다. 업그레이드 때 Dockerfile을 같이 봐야 하는 이유입니다.

### 1.4 `ENTRYPOINT`는 반드시 exec form

```dockerfile
# PID 1이 java가 된다. SIGTERM이 JVM에 바로 전달된다.
ENTRYPOINT ["java", "-jar", "application.jar"]

# PID 1이 sh가 된다. SIGTERM이 sh에서 끝나고 java는 기다린다.
ENTRYPOINT java -jar application.jar
```

shell form은 `/bin/sh -c`로 감싸지므로, Kubernetes가 SIGTERM을 보내도 셸이 자식에게 전달하지 않는 경우가 있습니다. 그러면 유예 시간이 끝날 때까지 기다렸다가 SIGKILL(exit 137)로 죽습니다. [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 이 순서를 자세히 다뤘습니다.

## 2. 빌드 컨텍스트, 캐시 마운트, 그리고 시크릿

### 2.1 `.dockerignore`가 없으면 캐시가 계속 깨진다

`COPY . .`로 소스를 넣는 빌드 스테이지에는 `.dockerignore`가 필수입니다. Docker는 `COPY` 대상 파일의 메타데이터로 캐시 체크섬을 만드는데, `.git`은 커밋할 때마다 인덱스가 바뀌고 `build/`는 빌드할 때마다 바뀝니다.

```text
# 빌드에 필요 없다
.git
.github
.idea
*.iml

# 빌드 산출물과 캐시
build/
target/
out/
.gradle/
bin/

# 절대 이미지에 들어가면 안 되는 것
.env
.env.*
*.pem
*.p12
application-local.yml
docker-compose*.yml
README.md
```

`README.md`를 넣은 이유는 크기가 아니라 **캐시 무효화** 때문입니다. 문서 한 줄 고쳐도 그 아래 레이어가 전부 다시 만들어집니다. `application-local.yml`은 로컬 DB 비밀번호가 들어 있는 파일이라, `COPY . .` 한 번이면 이미지에 박힙니다.

### 2.2 캐시 마운트: 레이어 캐시와 별개인 저장소

레이어 캐시는 “명령이 똑같고 입력 파일이 똑같으면” 적중합니다. 의존성이 하나 바뀌면 `./gradlew bootJar` 레이어는 다시 실행되는데, 이때 Gradle 캐시가 남아 있으면 **다운로드만은 건너뜁니다.** 그 역할이 `--mount=type=cache`입니다.

```dockerfile
# syntax=docker/dockerfile:1.7

FROM eclipse-temurin:25-jdk AS builder
WORKDIR /workspace

# 의존성 정의만 먼저 복사 → 의존성 다운로드 레이어를 소스 변경과 분리
COPY gradlew settings.gradle build.gradle ./
COPY gradle ./gradle
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew dependencies --no-daemon

COPY src ./src
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew bootJar -x test --no-daemon
```

Maven이라면 `target=/root/.m2`에 `./mvnw package -DskipTests`를 겁니다. 패키지를 설치하는 이미지라면 `apt`에 `sharing=locked`가 필요합니다.

```dockerfile
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends curl
```

`sharing=locked`는 같은 캐시를 여러 빌드가 동시에 쓸 때 한 번에 하나만 쓰게 합니다. `apt`와 `dpkg`는 잠금 파일을 쓰기 때문에 `shared`(기본값)로 두면 병렬 빌드에서 깨집니다.

기억할 점 두 가지.

- **캐시 마운트 내용은 이미지 레이어에 남지 않습니다.** 레이어 크기는 늘지 않고, 빌드가 끝나면 마운트는 사라집니다. 그래서 빌드 산출물을 마운트 안에 쓰면 안 됩니다(다음 `COPY`가 못 찾습니다).
- **캐시 마운트는 빌드 캐시와 별도로 정리해야 합니다.** `docker build --no-cache`는 레이어 캐시만 무시하고 마운트는 그대로 씁니다. “깨끗한 빌드”를 확인하려면 `docker buildx prune`까지 봐야 합니다.

### 2.3 `ARG`·`ENV`로 시크릿을 넘기면 이미지 히스토리에 남는다

Docker 문서는 이렇게 못 박습니다.

> Build arguments and environment variables are inappropriate for passing secrets to your build, because they persist in the final image. (Docker Docs, *Build secrets*)

`ENV`는 이미지 설정에 그대로 남고, `ARG`도 빌드 히스토리에 남습니다. 사설 Maven 저장소나 GitHub Packages 인증이 필요하다면 시크릿 마운트를 씁니다.

```dockerfile
# docker build --secret id=gh_token,env=GH_TOKEN .
RUN --mount=type=secret,id=gh_token \
    GH_TOKEN=$(cat /run/secrets/gh_token) \
    ./gradlew bootJar --no-daemon \
      -PgithubPackagesToken="${GH_TOKEN}"
```

마운트는 해당 `RUN` 명령이 실행되는 동안만 tmpfs로 붙고, 이미지 레이어에도 빌드 캐시에도 남지 않습니다. 다만 **캐시 키에 포함되지 않는다**는 점이 함정입니다.

> The contents of build secrets are not part of the build cache. Changing the value of a secret doesn't result in cache invalidation. (Docker Docs, *Build cache invalidation*)

빌드킷 메인테이너의 설명대로 이는 의도된 동작입니다(비밀값 자체가 해시로 새면 안 되니까). 토큰이 바뀌었는데 그 스텝이 `CACHED`로 넘어가면, 만료된 토큰으로 만든 결과물이 그대로 재사용됩니다. 강제로 다시 돌리려면 **비밀이 아닌** 빌드 인자를 함께 바꿔 캐시를 깨야 합니다.

```dockerfile
ARG CACHEBUST=0
RUN --mount=type=secret,id=gh_token ... 
```

```shell
$ docker build --secret id=gh_token,env=GH_TOKEN --build-arg CACHEBUST=$(date +%s) .
```

한 가지 더. Paketo 문서는 빌드 시점의 `JAVA_TOOL_OPTIONS`가 **이미지에 그대로 들어간다**고 경고합니다. 프록시·트러스트스토어 비밀번호를 거기에 넣지 말고, AOT Cache 트레이닝 런에서만 쓸 값이라면 `TRAINING_RUN_JAVA_TOOL_OPTIONS`로 분리해야 합니다. 런타임 시크릿은 이미지가 아니라 실행 시점에 주입하는 편이 안전합니다([AWS Secrets Manager에서 재시작 없이 다시 읽기](/posts/spring-aws-secrets-manager-reload/)).

## 3. AOT Cache: 트레이닝 런이 만드는 것과 조건 다섯 개

### 3.1 Java 24의 기능, Java 25의 편의 문법

AOT Cache는 JEP 483(*Ahead-of-Time Class Loading & Linking*, JDK 24)에서 나왔습니다. 애플리케이션을 한 번 실행해 클래스를 읽고 파싱하고 링크한 결과를 파일로 저장하고, 다음 실행에서 그 파일을 그대로 불러오는 기능입니다. JEP의 예시가 인상적입니다. Spring PetClinic 3.2.0은 시작 시 약 21,000개 클래스를 로드·링크하는데, JDK 23에서 4.486초, JDK 24 + AOT Cache에서 2.604초로 약 42% 줄었습니다(캐시 파일 130MB).

JDK 24에서는 `-XX:AOTMode=record` → `-XX:AOTMode=create` 두 단계가 필요했습니다. JDK 25의 JEP 514가 이를 한 줄로 줄였습니다.

```shell
# JDK 24: 두 단계
$ java -XX:AOTMode=record -XX:AOTConfiguration=app.aotconf -Dspring.context.exit=onRefresh -jar app.jar
$ java -XX:AOTMode=create -XX:AOTConfiguration=app.aotconf -XX:AOTCache=app.aot

# JDK 25+: 한 단계 (AOTCacheOutput이 record와 create를 대신한다)
$ java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar app.jar
```

Spring Boot 문서의 Dockerfile 예시는 JDK 25+의 한 단계 형태를 씁니다. 그리고 **Spring Boot 기준으로 AOT Cache는 Java 25 이상**이 기준선입니다(“Spring Boot supports the AOT cache for Java 25 and above”). Spring Framework 문서는 Java 24+를 기준으로 안내하지만, Boot의 패키징 문서와 Dockerfile 예시가 25를 전제하므로 **실무 기준선은 25**로 잡는 편이 안전합니다. 24라면 두 단계 명령을 직접 써야 하고, 24 미만이면 CDS를 써야 합니다.

### 3.2 `-Dspring.context.exit=onRefresh`는 무슨 일을 하는가

트레이닝 런은 애플리케이션을 “시작하다 만” 상태에서 끝내야 합니다. `spring.context.exit=onRefresh`(Spring Framework 6.1+)가 그 역할을 합니다.

> the process can exit automatically once the `ApplicationContext` has refreshed. In this mode, all non-lazy initialized singletons have been instantiated, and `InitializingBean#afterPropertiesSet` callbacks have been invoked; but the lifecycle has not started, and the `ContextRefreshedEvent` has not yet been published. (Spring Framework, *JVM AOT Cache*)

즉 빈 생성과 초기화 콜백까지는 실행하고, 웹 서버 기동·스케줄러 시작·`ContextRefreshedEvent` 처리 전에 종료합니다. 그래서 대부분의 애플리케이션에서 부작용 없이 끝납니다.

```dockerfile
FROM bellsoft/liberica-openjre-debian:25-cds AS builder
WORKDIR /builder
ARG JAR_FILE=target/*.jar
COPY ${JAR_FILE} application.jar
RUN java -Djarmode=tools -jar application.jar extract --layers --destination extracted

FROM bellsoft/liberica-openjre-debian:25-cds
WORKDIR /application
COPY --from=builder /builder/extracted/dependencies/ ./
COPY --from=builder /builder/extracted/spring-boot-loader/ ./
COPY --from=builder /builder/extracted/snapshot-dependencies/ ./
COPY --from=builder /builder/extracted/application/ ./

# 트레이닝 런 — 캐시 파일을 만든다
RUN java -XX:AOTCacheOutput=app.aot -Dspring.context.exit=onRefresh -jar application.jar

# 프로덕션 런 — 캐시를 사용한다
ENTRYPOINT ["java", "-XX:AOTCache=app.aot", "-jar", "application.jar"]
```

```mermaid
flowchart TB
  A["이미지 빌드"] --> B["extract --layers<br/>4개 레이어 COPY"]
  B --> C["트레이닝 런<br/>-XX:AOTCacheOutput=app.aot"]
  C --> D{"조기 초기화가<br/>외부에 붙는가"}
  D -->|"예: Flyway·DB"| E["전용 프로파일로 차단<br/>flyway off, 메타데이터 off"]
  D -->|"아니오"| F["app.aot 생성"]
  E --> F
  F --> G["런타임 이미지에 포함"]
  G --> H["프로덕션 런<br/>-XX:AOTCache=app.aot"]
```

### 3.3 캐시가 무효가 되는 조건 다섯 개

AOT Cache는 “만들어 두면 알아서 빨라지는” 파일이 아닙니다. Spring Framework 문서가 정리한 조건을 하나라도 어기면 **조용히 무시되고 콜드 스타트로 돌아갑니다.** 경고 로그도 잘 안 보입니다.

- **완전히 같은 JVM**이어야 합니다. 패치 버전만 달라도 안 됩니다.
- **클래스패스는 jar 또는 jar 목록**으로 지정해야 합니다. 디렉터리와 `*` 와일드카드는 피합니다.
- **jar의 타임스탬프가 보존**되어야 합니다.
- 캐시를 쓸 때 **클래스패스가 만들 때와 같은 순서**여야 합니다. 뒤에 jar를 덧붙이는 것은 되지만 그 jar는 캐시되지 않습니다.
- 중첩 jar(원래 Uber JAR 구조)는 안 됩니다.

`extract --layers` 레이아웃이 기본으로 이 조건을 만족하는 이유가 여기 있습니다. 러너 jar의 매니페스트 `Class-Path`가 `lib/*.jar`를 **개별 jar 목록으로** 나열하고, jar끼리 경로와 타임스탬프가 이미지 안에서 고정되기 때문입니다. Boot 문서도 이 레이아웃을 “AOT cache (and CDS) friendly”라고 부릅니다.

캐시가 실제로 쓰였는지 확인하는 방법도 문서에 있습니다.

```shell
$ java -XX:AOTCache=app.aot -Xlog:class+load:file=aot-cache.log -jar application.jar
$ grep -c "shared objects file" aot-cache.log
```

`source`가 `shared objects file`인 클래스가 캐시에서 온 클래스입니다. 이 수가 적다면 위 조건 중 하나가 깨진 것입니다.

### 3.4 트레이닝 런이 DB에 붙으려 할 때

`onRefresh`는 빈 초기화까지만 실행합니다. 그런데 그 단계에서 이미 커넥션을 잡는 빈이 있습니다. Flyway 마이그레이션, `DataSource` 헬스체크, 커넥션 풀 초기화, JPA 메타데이터 조회가 대표적입니다. Spring Boot 문서도 “트레이닝 런에서 원격 서비스 연결이 필요할 수 있다”고 인정하고, “초기 DB 상호작용이 전형적”이라고 적습니다.

해법은 트레이닝 런 전용 프로파일입니다.

```yaml
# src/main/resources/application-aotcache.yml
spring:
  flyway:
    enabled: false
  jpa:
    properties:
      hibernate:
        boot:
          allow_jdbc_metadata_access: false
  datasource:
    hikari:
      initialization-fail-timeout: -1
```

```dockerfile
RUN java -XX:AOTCacheOutput=app.aot \
    -Dspring.context.exit=onRefresh \
    -Dspring.profiles.active=aotcache \
    -jar application.jar
```

`initialization-fail-timeout: -1`은 풀이 DB에 못 붙어도 기동을 막지 않게 합니다. 이 프로파일은 **운영에서 절대 활성화되면 안 되므로** 이름을 `aotcache`로 두고 운영 프로파일과 섞지 않는 편이 좋습니다. Paketo로 빌드한다면 같은 값을 `TRAINING_RUN_JAVA_TOOL_OPTIONS`에 넣습니다.

### 3.5 캐시 크기라는 청구서

캐시는 공짜가 아닙니다. PetClinic 기준 130MB, Paketo 블로그의 예시도 133MB였습니다. 베이스 이미지를 40MB 줄여 놓고 캐시로 130MB를 더하면 총 크기는 늘어납니다.

그래서 순서가 중요합니다.

- **배포 시간이 문제라면** AOT Cache는 이득입니다. 이미지가 조금 커져도 노드에서 뜨는 시간이 줄고, 롤링 업데이트가 빨라집니다.
- **이미지 크기가 문제라면** AOT Cache보다 레이어 분리와 베이스 이미지 선택이 먼저입니다.
- 둘 다 필요하면 캐시는 프로덕션 이미지에만 넣고, 빌드 스테이지 산출물은 버립니다(멀티 스테이지가 이미 그렇게 합니다).

한 가지 주의. JDK 25+의 AOT Cache는 메서드 프로파일링 정보까지 담습니다. 그래서 `onRefresh`로 만든 캐시는 **시작 시간만** 최적화합니다. JEP 514의 한 단계 워크플로는 트레이닝 런 힙과 캐시 생성 힙을 동시에 잡아 **힙 크기의 두 배**를 요구한다는 점도 기억해야 합니다. 작은 CI 러너에서 OOM이 나면 두 단계로 나누면 됩니다.

### 3.6 Java 24 미만: CDS 경로

```dockerfile
# CDS 트레이닝 런
RUN java -XX:ArchiveClassesAtExit=application.jsa -Dspring.context.exit=onRefresh -jar application.jar
# 실행
ENTRYPOINT ["java", "-XX:SharedArchiveFile=application.jsa", "-jar", "application.jar"]
```

Boot 문서는 “Java 24 이상이면 CDS 대신 AOT Cache를 쓰라”고 안내합니다. CDS는 JDK의 기본 아카이브가 필요해서 `-XX:ArchiveClassesAtExit is unsupported when the base CDS archive is not loaded` 경고가 나오면 `-Xshare:dump`로 기반 이미지를 먼저 만들어야 하는 경우가 있습니다.

### 3.7 Buildpacks: `BP_JVM_AOTCACHE_ENABLED`

Dockerfile을 직접 쓰지 않고 `bootBuildImage`를 쓴다면 환경 변수 하나로 끝납니다. Spring Boot buildpack **5.35.0부터** AOT Cache를 지원합니다.

```groovy
tasks.named("bootBuildImage") {
    environment = [
        "BP_JVM_VERSION"          : "25",
        "BP_JVM_AOTCACHE_ENABLED" : "true"
    ]
}
```

- Java 25 미만이면 **자동으로 CDS로 폴백**합니다.
- 이미 만들어 둔 캐시를 넣으려면 `BP_JVM_AOTCACHE_PATH`로 경로를 지정합니다. 경로를 지정했는데 파일이 없으면 빌드가 실패합니다(폴백하지 않음).
- `BP_SPRING_AOT_ENABLED=true`(Spring AOT 처리)와 `TRAINING_RUN_JAVA_TOOL_OPTIONS`를 **동시에** 주면 빌드가 “invalid user configuration”으로 실패합니다. AOT 처리된 빈은 조건 분기가 이미 고정돼 있어 트레이닝 런에서 무조건 외부 연결을 시도하기 때문입니다.

Spring Boot 4.2에서 기본 빌더가 `paketobuildpacks/ubuntu-resolute-builder`(Ubuntu 26.04)로 바뀌었고, **런 이미지를 더 이상 특정 버전으로 고정하지 않습니다.** 재현 가능한 이미지가 필요하면 `builder`와 `runImage`를 둘 다 명시해야 합니다. 같은 릴리스 노트에 Spring Cloud Bindings가 4.2와 호환되지 않아 `BP_SPRING_CLOUD_BINDINGS_DISABLED=true`가 필요하다는 항목도 있습니다.

## 4. 베이스 이미지: 작은 것보다 맞는 것

### 4.1 세 가지 선택지의 실제 차이

| 항목 | Alpine | Distroless | Chainguard (Wolfi) |
|---|---|---|---|
| libc | musl | glibc | glibc |
| 셸·패키지 관리자 | 있음(`sh`, `apk`) | 없음 | 없음(`-dev` 태그에만) |
| 기본 사용자 | root | root(`:nonroot` 태그 별도) | nonroot(UID 65532) |
| 디버깅 | 쉘에서 바로 | `:debug` 태그 | `-dev` 태그 |
| 패치 | Alpine 릴리스 주기 | Debian 보안 패치 | 일일 리빌드·SBOM |
| 크기(참고) | 약 5MiB(alpine) | static 2MiB, `java25-debian13`은 JRE 포함 | `jre:latest` 압축 87MB |

크기만 보면 Alpine이 압도적입니다. 문제는 JVM이 libc에 의존한다는 점입니다.

### 4.2 Alpine의 함정은 크기가 아니라 리졸버다

Alpine은 musl libc를 씁니다. musl은 glibc와 이름 해석 동작이 다르고, 그 차이가 Kubernetes의 기본 설정과 만나면 장애가 됩니다. Kubernetes는 파드의 `/etc/resolv.conf`에 `ndots:5`와 검색 도메인을 넣습니다.

```text
nameserver 10.96.0.10
search shop.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5`는 점이 5개 미만인 이름을 **먼저 검색 도메인에 붙여** 질의하라는 뜻입니다. `api.stripe.com`은 점이 2개라 `api.stripe.com.shop.svc.cluster.local`부터 시도합니다. 여기에 musl의 차이가 겹칩니다.

- **NXDOMAIN이 아닌 실패에서 멈춥니다.** glibc는 `SERVFAIL`이나 타임아웃을 기록하고 다음 후보로 넘어가지만, musl은 그 조회를 `EAI_AGAIN`으로 끝냅니다(musl 위키의 “glibc와의 기능 차이”에 명시된 동작).
- **`ndots`·`timeout`·`attempts`만 읽습니다.** glibc의 `single-request-reopen`, `rotate`, `use-vc`는 Alpine에서 아무 효과가 없습니다. 그래서 conntrack 경합으로 A/AAAA 질의 하나가 떨어지면 커넥트랙 우회 옵션 없이 타임아웃을 그대로 기다립니다.
- **DNS over TCP 폴백은 musl 1.2.4(Alpine 3.18)부터**입니다. 그 이전 이미지에서는 UDP로 안 들어가는 응답이 그냥 실패합니다.

증상은 애플리케이션마다 다르게 보입니다. JVM이라면 `UnknownHostException`, Node라면 `getaddrinfo EAI_AGAIN`입니다. 트래픽이 적을 때는 절대 안 나고, 피크에 CoreDNS가 바쁠 때 한 번씩 터집니다.

대응은 네 가지입니다.

1. **`ndots`를 낮춥니다.** 외부 API를 많이 부르는 파드에 `dnsConfig`로 `ndots: "2"`를 줍니다.
2. **FQDN으로 씁니다.** 끝에 점을 찍으면(`api.stripe.com.`) 검색 목록을 건너뜁니다. 단, 일부 HTTP 클라이언트가 점을 `Host` 헤더에 넣어 문제가 되니 확인이 필요합니다.
3. **NodeLocal DNSCache**를 켜서 conntrack 경합 자체를 없앱니다.
4. **glibc 기반 이미지로 옮깁니다.** 외부 호출이 많은 서비스라면 5초 스톨보다 이미지 100MB가 쌉니다.

Alpine은 glibc 전용 JNI 라이브러리에서도 걸립니다. `gcompat`으로 일부는 되지만, 네이티브 라이브러리를 쓰는 서비스(Netty의 일부 전송 구현, 이미지 처리, 암호 모듈)는 glibc 기반이 안전합니다. 반대로 DNS 질의가 적고 내부 호출만 하는 작은 서비스라면 Alpine은 여전히 합리적입니다.

### 4.3 Distroless: 셸이 없다는 것의 의미

```dockerfile
FROM gcr.io/distroless/java25-debian13:nonroot
WORKDIR /app
COPY --from=builder --chown=nonroot:nonroot /builder/extracted/ ./
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Distroless는 “애플리케이션과 런타임 의존성만” 남긴 이미지입니다. 태그는 `latest`, `nonroot`, `debug`, `debug-nonroot`가 있고, Debian 13 기반으로 `java17`·`java21`·`java25`가 올라와 있습니다. 문서가 강조하는 제약이 하나 있습니다.

> Note that distroless images by default do not contain a shell. That means the Dockerfile `ENTRYPOINT` command, when defined, must be specified in `vector` form, to avoid the container runtime prefixing with a shell. (distroless README)

셸이 없으니 `kubectl exec -it ... sh`도 안 됩니다. 장애 때 들어가서 봐야 한다면 같은 이미지의 `:debug` 태그(셸과 busybox 포함)를 따로 만들어 두거나, 로그·메트릭·프로파일링으로 관찰 가능성을 먼저 확보해야 합니다. `:debug`를 운영 기본으로 쓰면 Distroless를 쓰는 의미가 없어집니다.

### 4.4 Chainguard: 기본이 nonroot, 태그는 유료

```dockerfile
FROM cgr.dev/chainguard/jre:latest
WORKDIR /app
COPY --from=builder --chown=65532:65532 /builder/extracted/ ./
USER 65532
ENTRYPOINT ["java", "-jar", "application.jar"]
```

Chainguard의 JRE 이미지는 Wolfi 기반 glibc이고, 기본 사용자가 nonroot(UID 65532), `WORKDIR`은 `/app`, `JAVA_HOME`은 `/usr/lib/jvm/default-jvm`입니다. Temurin 경로를 하드코딩한 스크립트는 여기서 깨집니다. `-dev` 태그에만 셸과 패키지 관리자가 들어 있습니다.

실무에서 걸리는 지점은 라이선스입니다. `latest`는 무료지만 **메이저·마이너 버전 태그(`openjdk-25` 등)는 구독이 필요**합니다. “Java 25로 고정”이 요구 사항이라면 무료 티어에서는 `latest`만 쓸 수 있어, 재현성을 digest로 잡아야 합니다.

### 4.5 정리: 어떤 순서로 고를까

```mermaid
flowchart TB
  Q["서비스 요구 사항"] --> A{"glibc 전용 JNI·<br/>네이티브 라이브러리"}
  A -->|"예"| B{"장애 때 셸로<br/>들어가야 하는가"}
  A -->|"아니오"| C{"외부 DNS 조회가<br/>잦은가"}
  C -->|"예"| B
  C -->|"아니오"| D["Alpine<br/>최소 크기"]
  B -->|"아니오"| E["Distroless<br/>또는 Chainguard jre"]
  B -->|"예"| F["Chainguard -dev<br/>또는 Debian slim"]
```

| 상황 | 권장 | 이유 |
|---|---|---|
| 외부 API 호출이 많은 일반 서비스 | Debian slim · Distroless · Chainguard | musl DNS 함정 회피 |
| 내부 호출만, 작은 사이드카 | Alpine | 크기 이득이 위험보다 큼 |
| 규제·감사로 SBOM·패치 이력 필요 | Chainguard | 일일 리빌드·SBOM 기본 |
| 셸 없이 최소 공격면 | Distroless `:nonroot` | 패키지 관리자·셸 제거 |
| 이미지 크기 극한까지 | `jlink` + distroless | 4.6절 |

### 4.6 `jlink`로 런타임을 깎을 때 빠뜨리는 모듈

`jlink`는 필요한 모듈만 담은 JRE를 만듭니다. 잘 만들면 40~60MB 수준의 런타임이 나옵니다.

```shell
$ jlink \
    --add-modules java.base,java.logging,java.xml,java.sql,java.naming,\
java.management,java.net.http,java.instrument,java.desktop,jdk.crypto.ec,jdk.unsupported \
    --strip-java-debug-attributes \
    --no-man-pages --no-header-files \
    --compress=zip-6 \
    --output /opt/jre
```

옵션에서 실수하기 쉬운 부분.

- **`--compress`는 JDK 21+에서 `zip-[0-9]`입니다.** `zip-0`이 무압축, `zip-9`가 최고 압축이고 **기본값이 이미 `zip-6`** 입니다. 옛 값 `0|1|2`는 deprecated이고 경고가 나옵니다(`2`는 `zip-6`과 같습니다).
- **`--strip-java-debug-attributes`는 JDK 13+에 있지만 매뉴얼에 안 적혀 있습니다.** `--strip-debug`는 Java 디버그 속성과 네이티브 심볼을 함께 지우려 하고, 후자는 `objcopy`가 필요합니다(Alpine 기본 이미지에는 없습니다). Java 속성만 지우려면 `--strip-java-debug-attributes`를 쓰세요.
- **모듈을 빠뜨리면 기동 중에 터집니다.** Spring Boot 실무에서 자주 빠지는 것이 `java.sql`(JDBC), `java.naming`(JNDI·LDAP), `java.management`(JMX·Actuator), `java.net.http`(`HttpClient`), `java.instrument`(APM 에이전트), `jdk.crypto.ec`(TLS ECDHE), `java.desktop`(일부 XML·bean 유틸), `jdk.unsupported`(`Unsafe` 사용 라이브러리)입니다.

모듈 목록은 추측하지 말고 확인합니다.

```shell
$ jdeps --ignore-missing-deps --print-module-deps \
    --multi-release 25 -cp 'lib/*' application.jar
```

다만 `jdeps`는 클래스패스(비모듈) 의존성을 완벽히 추적하지 못합니다. 가장 확실한 방법은 **jlink 런타임으로 실제 기동·주요 API 호출·Actuator 엔드포인트까지 한 번 돌려 보는 것**입니다. `jdk.jcmd`를 넣어 두면 `jcmd`로 힙·스레드 덤프를 뜰 수 있습니다.

`jlink`와 AOT Cache를 같이 쓸 때는 조건이 하나 더 붙습니다. **트레이닝 런과 프로덕션 런이 같은 런타임 이미지**여야 합니다. jlink로 만든 JRE에서 트레이닝하고, 같은 JRE로 실행해야 캐시가 적중합니다.

## 5. 런타임과 Kubernetes 연계 체크

### 5.1 비루트·읽기 전용 파일시스템

```dockerfile
FROM eclipse-temurin:25-jre
RUN groupadd -g 10001 app && useradd -u 10001 -g app -s /usr/sbin/nologin app
WORKDIR /application
COPY --from=builder --chown=10001:10001 /builder/extracted/ ./
USER 10001
ENTRYPOINT ["java", "-jar", "application.jar"]
```

읽기 전용 루트 파일시스템을 켜면 JVM과 Tomcat이 쓰는 임시 경로가 문제됩니다.

```yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  readOnlyRootFilesystem: true
  allowPrivilegeEscalation: false
  capabilities:
    drop: ["ALL"]
volumeMounts:
  - name: tmp
    mountPath: /tmp
volumes:
  - name: tmp
    emptyDir: {}
```

Tomcat은 기본적으로 임시 디렉터리를 기반 디렉터리로 씁니다. Spring Boot 4.1부터 **컨텍스트가 닫힐 때 이 디렉터리를 정리**하므로, 오래 살아 있어야 하는 경로라면 `server.tomcat.basedir`을 쓰기 가능한 위치로 지정해야 합니다.

### 5.2 JVM 플래그는 이미지가 아니라 배포가 정한다

```yaml
env:
  - name: JAVA_TOOL_OPTIONS
    value: >-
      -XX:MaxRAMPercentage=75.0
      -XX:+ExitOnOutOfMemoryError
      -XX:+UseContainerSupport
```

`MaxRAMPercentage` 기본값은 25입니다. 컨테이너에 2GiB를 줬는데 힙이 512MiB로 잡히는 이유가 이것입니다. 리소스 limit과 힙의 관계, OOMKilled 판별은 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)에서 다뤘습니다. 가상 스레드를 켠 서비스라면 스레드 수와 커넥션 풀의 관계도 함께 봐야 합니다([Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)).

### 5.3 태그가 아니라 digest로 고정한다

```dockerfile
FROM eclipse-temurin:25-jre@sha256:6f2c0a... AS runtime
```

`latest`나 `25-jre`는 언제든 바뀝니다. 재현 가능한 빌드가 필요하면 digest를 고정하고, 갱신은 Renovate·Dependabot 같은 도구로 명시적으로 합니다. Buildpacks를 쓴다면 4.2부터 런 이미지가 자동 고정되지 않으므로 `builder`·`runImage`를 직접 지정해야 합니다.

### 5.4 배포 전에 확인할 것

- [ ] `COPY app.jar` 한 줄로 의존성과 코드를 같은 레이어에 넣고 있지 않은가.
- [ ] `jarmode=layertools`가 남아 있지 않은가(4.1부터 제거).
- [ ] `.dockerignore`에 `.git`, `build/`, `.env`가 있는가.
- [ ] 의존성 다운로드 레이어가 소스 변경과 분리돼 있는가(빌드 파일 먼저 COPY, 캐시 마운트).
- [ ] `ARG`·`ENV`로 넘긴 비밀값이 없는가. `docker history`로 확인했는가.
- [ ] `ENTRYPOINT`가 exec form인가. `docker run --init` 없이 SIGTERM에 바로 반응하는가.
- [ ] AOT Cache를 켰다면 `-Xlog:class+load`에서 `shared objects file`이 보이는가.
- [ ] 트레이닝 런이 DB·Flyway·외부 API에 붙지 않는가(전용 프로파일).
- [ ] 이미지가 nonroot로 도는가. `readOnlyRootFilesystem`에서 기동하는가.
- [ ] 베이스 이미지를 digest로 고정했는가.
- [ ] `docker images` 크기와 **푸시 시간**, 그리고 `Started ... in X seconds`를 배포마다 기록하는가.

## 마무리

이미지 최적화는 “작게 만들기”가 아니라 **바뀌는 것과 바뀌지 않는 것을 분리하기**입니다. `jarmode=tools`의 4개 레이어, 의존성만 먼저 받는 캐시 마운트, 비밀이 아닌 것만 캐시 키에 넣는 습관 — 이 셋만 해도 한 줄 수정 배포가 1GB를 다시 옮기지 않습니다. 그 위에 AOT Cache를 얹으면 시작 시간이, `jlink`와 distroless를 얹으면 이미지 크기가 줄어듭니다. 다만 각각은 조건이 있고, 조건을 어기면 조용히 아무 일도 일어나지 않습니다.

그래서 측정이 먼저입니다. `docker history`로 레이어가 어디에 몰려 있는지 보고, 배포 로그에서 시작 시간을 세고, `-Xlog:class+load`로 캐시가 실제로 쓰였는지 확인하세요. 숫자가 안 움직이면 설정이 아니라 조건이 틀린 것입니다.

관련해서 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [쿠버네티스 Probe와 리소스 제한](/posts/k8s-probes-and-resources-design/), [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/), [타임아웃과 커넥션 풀](/posts/timeout-and-connection-pool-design/)을 같이 보면 컨테이너 위에서 도는 JVM의 나머지 절반이 정리됩니다.
