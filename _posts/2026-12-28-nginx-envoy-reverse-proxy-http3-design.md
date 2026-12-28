---
layout: post
title: "Nginx·Envoy 리버스 프록시 실무 설계 — keepalive 기본값 변화, 502 방지, HTTP/3·0-RTT, XFF 신뢰까지"
summary: "nginx 1.30.9·Envoy 1.40.2 기준으로 1.29.7 keepalive 기본값 변화와 502 idle-close 경합, HTTP/3·0-RTT, X-Forwarded-For 신뢰 경계, Spring Boot 4.2 forwarded 설정까지 정리합니다."
image: /img/og/nginx-envoy-reverse-proxy-http3-design.png
image_alt: "Nginx·Envoy 리버스 프록시 실무 설계 — keepalive 기본값 변화, 502 방지, HTTP/3·0-RTT, XFF 신뢰까지"
category: 개발
lang: ko
ref: nginx-envoy-reverse-proxy-http3-design
---

<dl class="facts">
  <div><dt>nginx stable</dt><dd>1.30.9</dd></div>
  <div><dt>Envoy</dt><dd>1.40.2</dd></div>
  <div><dt>keepalive 기본</dt><dd class="long">32 local</dd></div>
  <div><dt>ssl_early_data</dt><dd class="long">기본 off</dd></div>
</dl>

리버스 프록시는 장애가 가장 자주 "여기서" 터지는 계층입니다. 애플리케이션 코드는 멀쩡한데 502가 하루에 몇 번씩 찍히고, 로그에는 모든 요청의 클라이언트 IP가 로드 밸런서 주소로 남고, HTTP/3를 켰는데 브라우저는 조용히 HTTP/2로 돌아가고, X-Forwarded-For(XFF)를 그대로 믿었다가 레이트 리밋이 우회되는 일이 반복됩니다.

2026년에 이 계층의 기본값이 크게 바뀌었습니다. nginx **1.29.7**(2026-03-24)은 업스트림 keepalive를 기본으로 켜고 `proxy_http_version` 기본값을 1.1로 올렸고, 그 위에 선 1.29.8(OpenSSL 4.0 호환·`max_headers`), **1.30.0 stable**(2026-04-14)이 2026년의 새 기준선이 됐습니다. Envoy도 1.38.0(2026-04-23)에서 `detect_degraded_hosts`와 `upstream_rq_active_overflow`를 넣고 cgroup v2 CPU 모니터를 지원했고, 10월에는 eMudhra 중간 CA 침해에 대응한 distroless 패치 릴리스가 나왔습니다. 예전 블로그의 "upstream keepalive 켜는 법"을 그대로 붙여 넣으면 이제는 오히려 의도 않은 동작(로케이션을 넘어 연결을 공유)을 만들 수 있습니다.

기준 버전은 **nginx 1.30.9** stable(2026-12-09) / **1.31.11** mainline(2026-12-09), **Envoy 1.40.2**(2026-10-27), 예제 애플리케이션은 **Spring Boot 4.2.1** 기준의 Tomcat 11·Spring Framework 7.1입니다. 1장에서 2026년 릴리스 연표와 보안 패치를, 2장에서 keepalive 기본값 변화와 502 idle-close 경합을, 3장에서 HTTP/3(QUIC)와 0-RTT·425 Too Early를, 4장에서 XFF 신뢰 경계와 Spring Boot 4.2 forwarded 헤더 설정을, 5장에서 nginx vs Envoy 운영 비교를, 6장에서 증상별 트러블슈팅과 체크리스트 12항목을 다룹니다.

관련 글로는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/), [Kubernetes Gateway API 설계](/posts/kubernetes-gateway-api-design/), [SSE vs WebSocket 실시간 설계](/posts/sse-vs-websocket-realtime-design/), [웹 보안 헤더(CORS·CSP·CSRF) 설계](/posts/web-security-cors-csp-csrf-headers-design/), [TLS·mTLS·cert-manager 운영 설계](/posts/tls-mtls-cert-manager-production-design/), [HTTP 캐싱과 CDN 설계](/posts/http-caching-cdn-design/), [부하 테스트(k6·Gatling) 설계](/posts/load-testing-k6-gatling-design/)를 이어 두었습니다.

## 1. 리버스 프록시 실무의 지형과 2026년 기준 버전

### 1.1 프록시가 실제로 깨지는 다섯 지점

리버스 프록시 문제는 "어느 구간에서, 누가 먼저 연결을 닫았나"로 정리되는 경우가 대부분입니다. 요청은 아래 경로를 지나고, 각 구간마다 기본 타임아웃과 헤더 규칙이 따로 있습니다.

```mermaid
flowchart TD
  A["클라이언트<br/>브라우저 · 모바일 앱"] --> B["엣지 LB<br/>L4 · L7"]
  B --> C["nginx<br/>TLS 종료 · HTTP/3 · realip<br/>upstream keepalive 풀"]
  C --> D["Envoy<br/>재시도 · 서킷 브레이커<br/>아웃라이어 탐지"]
  D --> E["Spring Boot<br/>Tomcat · forwarded 헤더"]
  E --> F["PostgreSQL"]
```

| 계층 | 대표 증상 | 흔한 원인 |
|---|---|---|
| 클라이언트 ↔ nginx | 499, 간헐적 연결 끊김 | 클라이언트·LB 타임아웃이 프록시보다 짧음, `keepalive_timeout` 불일치 |
| nginx ↔ 업스트림 | 502, 504 | idle-close 경합, 업스트림 풀·타임아웃 오설정, TIME_WAIT 포트 고갈 |
| Envoy ↔ 업스트림 | 503(오버로드), 간헐적 503 | 서킷 브레이커 한도 초과, 이상 호스트 미격리 |
| HTTP/3 구간 | HTTP/2로만 동작 | UDP 443 차단, `Alt-Svc` 누락, `reuseport` 중복 |
| IP 신뢰 경계 | 로그·레이트 리밋이 모두 프록시 IP | realip·forwarded 헤더 미설정, 또는 모든 대역을 신뢰 |

### 1.2 nginx 1.29.6 ~ 1.31.11 릴리스와 보안 패치

nginx는 2026년에 mainline 1.29.x → 1.30.x stable, 다시 1.31.x mainline으로 이어졌습니다. 기본값을 바꾼 변경과 보안 수정이 한두 달 간격으로 몰려 있어, 연표를 먼저 보는 편이 안전합니다.

| 버전 | 날짜 | 핵심 변경 |
|---|---|---|
| 1.29.4 | 2025-12-09 | 업스트림으로의 HTTP/2 지원(`proxy_http_version 2`), ECH(`ssl_ech_file`) |
| 1.29.6 | 2026-03-10 | 세션 어피니티 `sticky` 지시자, `server`의 `route`·`drain` 파라미터 |
| 1.29.7 | 2026-03-24 | **keepalive 기본 활성(`keepalive 32 local`)**, `proxy_http_version` 기본 **1.1**, `Connection` 프록시 헤더 기본 미전송. `local` 파라미터·`multipath` 추가 |
| 1.29.8 | 2026-04-07 | `max_headers` 지시자, OpenSSL 4.0 호환, 103 Early Hints 버그 수정 |
| 1.30.0 | 2026-04-14 | 1.30.x stable 시작(1.29.x 기능 통합) |
| 1.30.6 | 2026-10-14 | `alias`·문자열 표현식·HTTP/3·TLS 세션 티켓 등 보안 수정 |
| 1.30.7 | 2026-11-18 | `try_files`+`alias`(CVE-2026-125283), HTTP/2·HTTP/3(worker_connections), resolver, stream SNI 등 다수 수정 |
| 1.30.8 | 2026-11-23 | `ssl_early_data` CPU 소진(CVE-2026-132779) 수정 |
| 1.30.9 | 2026-12-09 | **현재 stable**. 아래 6건 수정 |
| 1.31.11 | 2026-12-09 | **현재 mainline**. 1.30.9와 같은 6건 수정 |

1.30.9·1.31.11(2026-12-09)이 닫은 6건은 HTTP/3와 TLS 1.3 keepalive를 직접 건드립니다.

| CVE | 내용 | 해당 기능 |
|---|---|---|
| CVE-2026-137663 | 요청 본문을 버리던 중 서브리퀘스트가 생기면 use-after-free | `subrequest` |
| CVE-2026-141128 | TLS 1.3 연결이 보류 중인 쓰기를 안고 keepalive 상태로 바뀌면 segmentation fault | TLS 1.3 keepalive |
| CVE-2026-141132 | `underscores_in_headers`를 쓰며 FastCGI·SCGI·uwsgi로 프록시할 때 버퍼 오버플로 | `underscores_in_headers` |
| CVE-2026-141133 | 변수 기반 `root`/`alias`에 null 문자가 들어가면 `$document_root`로 메모리 노출 | `root`·`alias` |
| CVE-2026-141135 | HTTP/3에서 OCSP stapling 또는 `ssl_ocsp` 사용 중 use-after-free | HTTP/3 |
| CVE-2026-141138 | `ngx_http_mp4_module`의 버퍼 오버플로 | mp4 |

여기에 1.30.8(2026-11-23)이 닫은 **CVE-2026-132779**(`ssl_early_data` 사용 시 클라이언트가 과도한 CPU를 유발)까지 합치면, 0-RTT나 HTTP/3를 켜 둔 서비스라면 1.30.9 이상으로 올리는 것이 사실상 필수입니다.

### 1.3 Envoy 1.37 ~ 1.40.2 릴리스

Envoy는 한 달에 한 번 정도 마이너가 나오고, 직전 세 개 마이너를 함께 패치합니다. 2026년에 리버스 프록시 운영자에게 의미가 있었던 변경만 추리면 다음과 같습니다.

| 버전 | 날짜 | 핵심 변경 |
|---|---|---|
| 1.38.0 | 2026-04-23 | **`detect_degraded_hosts`**(패시브 degraded 감지, `x-envoy-degraded`), **`upstream_rq_active_overflow`** 카운터 분리, CPU 모니터의 **cgroup v2** 지원(자동 감지), EDS 배치 갱신 시 로드밸런서 리빌드 병합 |
| 1.40.2 | 2026-10-27 | `distroless` 이미지의 `ca-certificates`를 패치본(`20250419+deb13u1`)으로 올려 침해된 eMudhra 중간 CA를 더 이상 신뢰하지 않음 |
| 1.39.6 / 1.38.9 / 1.37.11 | 2026-10-26 ~ 10-27 | 같은 eMudhra 수정을 각 마이너에 백포트(1.39.6은 Debian 13 `20250419+deb13u1`, 1.38.9는 Debian 12 `20250419~deb12u2`) |

1.40.1·1.39.5·1.38.8·1.37.10은 Ubuntu 기반 이미지만 CA 번들을 고쳤고 distroless 이미지는 예전 번들을 그대로 담고 있었습니다. 이슈 #48723이 이를 지적했고, 하루 만에 1.40.2·1.39.6·1.38.9·1.37.11이 나왔습니다. `distroless` 이미지를 쓰면서 `trusted_ca`를 이미지 번들(`/etc/ssl/certs/ca-certificates.crt`)로 가리키는 설정(원격 JWKS, OIDC, `BackendTLSPolicy` 등)이라면 반드시 이 버전 이상이어야 합니다.

## 2. 업스트림 keepalive 기본값 변화와 502 idle-close 경합

### 2.1 1.29.7이 바꾼 세 가지 기본값

1.29.7 이전에는 업스트림으로 HTTP/1.0으로 나갔고, keepalive를 쓰려면 세 줄을 손으로 넣어야 했습니다. 1.29.7부터는 그 세 줄이 기본값이 됐습니다.

| 항목 | 1.29.6 이하 | 1.29.7 이상 |
|---|---|---|
| `upstream` keepalive | 비활성(지시자 없으면 캐시 안 함) | **`keepalive 32 local`** 기본 |
| `proxy_http_version` | `1.0` | **`1.1`** |
| `Connection` 프록시 헤더 | `close`를 보냄 | **보내지 않음** |
| 로케이션 간 연결 공유 | `keepalive N`을 쓰면 공유 | 지시자를 안 쓰면 로케이션별 분리(`local`), `keepalive N`을 쓰면 공유 |

```nginx
# 1.29.6 이하에서 흔히 쓰던 설정 (1.30.x에서는 첫 두 줄이 중복)
upstream app {
    server 10.0.2.11:8080;
    keepalive 32;
}

server {
    location / {
        proxy_pass http://app;
        proxy_http_version 1.1;          # 1.29.7+ 기본값
        proxy_set_header Connection "";  # 1.29.7+ 기본 동작
    }
}
```

`keepalive`를 직접 쓰는 순간 기본값(`32 local`)을 통째로 대체합니다. 로케이션 간 공유를 막고 싶으면 `local`을 꼭 함께 적어야 합니다.

| `upstream` 설정 | 유휴 연결 상한(워커당) | 로케이션 간 공유 |
|---|---|---|
| 지시자 없음(기본) | 32 | 안 함(`local`) |
| `keepalive 64;` | 64 | **함** |
| `keepalive 64 local;` | 64 | 안 함 |
| `keepalive 0;` | 없음 | — |

한 가지 더: `keepalive N`의 N은 **워커 프로세스당 유휴 연결 상한**이지 동시 연결 제한이 아닙니다. 워커가 8개면 이론적으로 유휴 연결 256개까지 유지됩니다. 업스트림 앱의 커넥션 한도(Tomcat `maxConnections` 기본 8192, PostgreSQL `max_connections` 등)와 함께 보고 정해야 합니다.

### 2.2 502가 나는 순간 — idle-close 경합

가장 많이 겪는 502의 원인은 "유휴 연결을 닫는 쪽과 재사용하는 쪽의 경합"입니다. nginx의 업스트림 풀 유휴 타임아웃(`upstream`의 `keepalive_timeout`, 기본 **60초**)과 애플리케이션 서버의 유휴 keep-alive 타임아웃이 같거나 앱 쪽이 더 짧으면, 앱이 FIN을 보낸 바로 그 순간 nginx가 그 연결을 꺼내 새 요청을 쓰게 됩니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant N as nginx
  participant A as Tomcat
  C->>N: GET /orders
  N->>A: 요청 전달
  A-->>N: 200 OK 응답
  N-->>C: 200 OK 응답
  Note over N,A: 두 타임아웃이 같은 시각에 만료될 수 있음
  A->>N: FIN 전송
  N->>A: 같은 연결에 새 요청 기록
  A-->>N: RST 또는 응답 헤더 없음
  N-->>C: 502 Bad Gateway
```

이때 nginx 오류 로그에 남는 문구가 이것입니다.

```text
upstream prematurely closed connection while reading response header from upstream
```

해결의 핵심 규칙은 하나입니다. **프록시가 먼저 닫아라.** 유휴 연결은 아무 요청도 없을 때 닫으면 아무 오류도 나지 않지만, 요청이 올라탄 순간 닫히면 502가 된다는 뜻입니다.

| 위치 | 지시자·속성 | 기본값 | 메모 |
|---|---|---|---|
| nginx 업스트림 풀 | `keepalive_timeout` (`upstream` 안) | **60s** | 유휴 풀 연결을 닫는 시간 |
| nginx 업스트림 풀 | `keepalive_requests` | 1000 | 한 연결로 처리할 최대 요청 수(1.19.10부터 1000) |
| nginx 업스트림 풀 | `keepalive_time` | 1h | 연결 최대 수명 |
| nginx 클라이언트 | `keepalive_timeout` (`http`·`server`) | 75s | 위와 이름이 같은데 다른 계층 |
| Tomcat 커넥터 | `keepAliveTimeout` | 미지정 시 `connectionTimeout` | Spring Boot `server.tomcat.connection-timeout` 기본 60초 |
| Tomcat 커넥터 | `connectionTimeout` | Spring Boot 60초(server.xml 기본 20초) | 응답 없이 기다리는 시간이 아니라 연결·요청 라인 대기 |

Spring Boot 기본값(60초) 그대로면 nginx 기본값 60초와 정확히 같아, 경합 구간이 가장 넓어집니다. 앱 쪽 유휴 타임아웃을 65~75초로 올리거나(`server.tomcat.keep-alive-timeout: 70s`), nginx `upstream`의 `keepalive_timeout`을 30초로 낮춰 차이를 만듭니다. 여유는 최소 5~10초를 둡니다.

또 하나, 짧은 연결을 자주 만들면 Linux가 닫힌 소켓을 **TIME_WAIT 60초**(`TCP_TIMEWAIT_LEN`) 동안 붙잡습니다. keepalive가 켜져 있으면 연결 수가 줄어 이 문제도 같이 완화되지만, 트래픽이 갑자기 늘거나 풀이 작으면 임시 포트 고갈(`Cannot assign requested address`)이 납니다. `ss -tan state time-wait '( dport = :8080 )' | wc -l`로 개수를 보고, `net.ipv4.ip_local_port_range`(기본 32768~60999)와 `ip_local_reserved_ports`로 업스트림 포트를 피해 갑니다.

### 2.3 nginx 재시도 설정 — proxy_next_upstream

경합이 남아 있을 때 호출자가 502를 보지 않게 하는 안전망이 재시도입니다. nginx는 기본으로 `error timeout`에서 다음 서버로 넘깁니다. `error`에는 "응답 헤더를 읽다가 연결이 끊긴" 경우가 포함되므로 idle-close 경합은 기본값만으로도 재시도 대상입니다.

| 지시자 | 기본값 | 동작 |
|---|---|---|
| `proxy_next_upstream` | `error timeout` | 연결·전송·응답 헤더 읽기 실패, 타임아웃이면 다음 서버. `invalid_header`·`denied`는 값을 안 적어도 실패로 센다 |
| `non_idempotent` | 없음(1.9.13+) | POST·LOCK·PATCH는 이미 서버로 보낸 뒤에는 재시도하지 않음 |
| `proxy_next_upstream_tries` | 0(무제한) | 시도 횟수 상한(첫 시도 포함) |
| `proxy_next_upstream_timeout` | 0(무제한) | 재시도에 쓸 총 시간 |

`tries`와 `timeout`을 기본값(무제한)으로 두면, 서버가 모두 느려졌을 때 `proxy_read_timeout`만큼을 서버 수만큼 기다리는 최악의 지연이 생깁니다. 실무에서는 둘 다 명시합니다.

```nginx
upstream app {
    server 10.0.2.11:8080;
    server 10.0.2.12:8080;

    keepalive 64 local;
    keepalive_timeout 30s;    # 앱 유휴 타임아웃(70s)보다 짧게
}

location /api/ {
    proxy_pass http://app;

    proxy_connect_timeout 2s;
    proxy_send_timeout    10s;
    proxy_read_timeout    30s;

    proxy_next_upstream error timeout http_502 http_503;
    proxy_next_upstream_tries 2;
    proxy_next_upstream_timeout 10s;
}
```

`non_idempotent`는 켜지 않는 것이 기본이고, 켜더라도 멱등성 키나 요청 중복 제거가 서버에 있을 때만입니다. 이미 보낸 POST를 다른 서버에서 두 번 처리하면 502보다 나쁜 결과가 남습니다. 이 판단 기준은 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)의 재시도 규칙과 같습니다.

### 2.4 Envoy의 대응 — 재시도, 서킷 브레이커, degraded 호스트

Envoy는 재시도를 라우트 정책으로, 과부하 방어를 클러스터 설정으로 분리해 둡니다. nginx의 `max_fails`에 해당하는 패시브 이상 호스트 격리는 `outlier_detection`을 **명시적으로 넣어야** 켜집니다. 빈 블록(`outlier_detection: {}`)만 넣어도 기본값으로 동작합니다.

| 기능 | 필드 | 기본값 | 메모 |
|---|---|---|---|
| 서킷 브레이커 | `circuit_breakers.thresholds` | 1024 연결 · 1024 대기 · 1024 요청 · 3 재시도 | 초과 시 즉시 503 + `x-envoy-overloaded: true` |
| 이상 호스트 격리 | `outlier_detection` | 블록이 없으면 비활성 | `consecutive_5xx` 5, `interval` 10s, `base_ejection_time` 30s, `max_ejection_percent` 10%, `max_ejection_time` 300s |
| degraded 호스트 | `detect_degraded_hosts`(1.38) | `false` | 업스트림이 `x-envoy-degraded` 헤더로 응답하면 격리하지 않고 LB 가중치만 낮춤 |
| 오버로드 카운터 | `upstream_rq_active_overflow`(1.38) | — | `max_requests` 초과로 거절된 요청. 이전에는 `upstream_rq_pending_overflow`와 섞였다 |

HTTP/2 업스트림에서는 연결 하나에 스트림이 여러 개 실리므로 `max_connections`(1024)이 동시성 상한 역할을 거의 못 합니다. 동시 요청을 막으려면 `max_requests`를 목표 동시성에 맞춰 낮춰야 하고, 이때 초과분은 1.38부터 `upstream_rq_active_overflow`로 따로 셉니다. `envoy.reloadable_features.skip_pending_overflow_count_on_active_rq`를 `false`로 두면 예전 대시보드 호환을 위해 `upstream_rq_pending_overflow`에도 함께 집계됩니다.

```yaml
clusters:
  - name: app
    type: STRICT_DNS
    connect_timeout: 1s
    circuit_breakers:
      thresholds:
        - priority: DEFAULT
          max_connections: 512
          max_pending_requests: 512
          max_requests: 2048     # HTTP/2 멀티플렉싱에서는 이 값이 동시성 상한
          max_retries: 8
    outlier_detection:
      consecutive_5xx: 5
      interval: 10s
      base_ejection_time: 30s
      max_ejection_percent: 30
      detect_degraded_hosts: true
    typed_extension_protocol_options:
      envoy.extensions.upstreams.http.v3.HttpProtocolOptions:
        "@type": type.googleapis.com/envoy.extensions.upstreams.http.v3.HttpProtocolOptions
        explicit_http_config:
          http_protocol_options: {}
    # 라우트 쪽 재시도 정책
    # retry_policy:
    #   retry_on: reset
    #   num_retries: 1
    #   per_try_timeout: 10s
```

라우트의 `retry_policy`는 기본이 `5xx`이고, 연결이 끊긴 경우(`reset`)를 명시하려면 `retry_on: reset`을 적습니다. `retry_on` 값은 하나만 고를 수 있어 여러 조건을 쓰려면 `5xx,reset,connect-failure`처럼 나열합니다. `per_try_timeout`은 시도 하나의 상한이지 전체 상한이 아니므로, 라우트 `timeout`(전체)과 함께 설계합니다. Envoy의 재시도와 서킷 브레이커 값은 타임아웃 예산 안에서 정해야 한다는 원칙이 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)와 같습니다.

### 2.5 업스트림 앱 쪽 확인

프록시 기본값이 바뀌었다고 해서 앱에 할 일이 없어지는 것은 아닙니다. Tomcat은 유휴 keep-alive 타임아웃을 `keepAliveTimeout`으로 따로 두고, 지정하지 않으면 `connectionTimeout`을 씁니다. Spring Boot의 `server.tomcat.connection-timeout` 기본값은 60초이므로, `server.tomcat.keep-alive-timeout`을 70초로 올려 nginx(30초)와 역전을 없애는 편이 안전합니다.

```yaml
server:
  tomcat:
    keep-alive-timeout: 70s
    max-connections: 8192
    threads:
      max: 200
```

`maxKeepAliveRequests`(Tomcat 기본 100)는 한 연결에서 처리할 요청 수 상한입니다. nginx 쪽 `keepalive_requests`(기본 1000)보다 작으면 Tomcat이 먼저 연결을 닫아 다시 경합이 생길 수 있어, 둘을 맞추거나 Tomcat 쪽을 늘립니다. graceful 종료 때는 이 유휴 연결이 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 다룬 drain 예산 안에서 어떻게 정리되는지까지 함께 봅니다.

## 3. HTTP/3(QUIC)와 0-RTT 설계

### 3.1 최소 구성과 reuseport 규칙

HTTP/3는 UDP 443의 QUIC 위에서 돕니다. nginx에서는 TCP 리스너(`ssl`)와 UDP 리스너(`quic`)를 같은 `server` 블록에 나란히 둡니다.

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    listen 443 quic reuseport;      # 이 addr:port에서 딱 한 번만
    listen [::]:443 quic reuseport;
    http2 on;

    server_name api.example.com;

    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;   # H3는 TLS 1.3 위에서 동작

    add_header Alt-Svc 'h3=":443"; ma=86400' always;

    location / {
        proxy_pass http://app;
    }
}
```

자주 걸리는 함정이 `reuseport`입니다. `listen ... reuseport`는 **같은 addr:port 조합에 nginx 전체에서 딱 한 번**만 허용됩니다. 가상 호스트가 여러 개라면 한 블록에만 `reuseport`를 붙이고 나머지는 `listen 443 quic;`로 둡니다. 모두 붙이면 설정 검사에서 `duplicate listen options for 0.0.0.0:443` 오류가 납니다.

`Alt-Svc`에는 반드시 `always`를 붙입니다. 이게 없으면 404·502 같은 오류 응답에는 헤더가 빠지고, 브라우저는 그 응답 이후로는 HTTP/3를 시도하지 않을 수 있습니다. `ma=86400`은 하루 동안 광고라는 뜻이고, 롤백할 때는 `ma=0`으로 내립니다.

0-RTT(TLS 1.3 early data)까지 쓰려면 빌드가 OpenSSL 3.5.1 이상이어야 합니다. QUIC 0-RTT는 OpenSSL 3.5 계열에서 지원되며, 구버전 OpenSSL이나 LibreSSL 빌드에서는 early data가 동작하지 않습니다. `nginx -V`로 어떤 SSL 라이브러리로 빌드됐는지 먼저 확인합니다.

### 3.2 quic_retry·quic_gso와 방화벽

QUIC은 핸드셰이크 전에 출발지 주소를 검증할 수 있는 여러 도구가 있습니다.

| 지시자 | 기본값 | 쓰는 이유 | 주의 |
|---|---|---|---|
| `quic_retry` | off | 새 연결에서 Retry 패킷으로 출발지 주소를 검증, 스푸핑 기반 증폭 공격 완화 | 핸드셰이크 왕복 1회 추가 |
| `quic_gso` | off | Linux 4.18+에서 UDP 분할 오프로드를 써서 CPU 절감 | 커널·NIC 지원 확인 |
| `quic_host_key` | 재시작·reload마다 무작위 | Retry 토큰·stateless reset 키를 reload 간에도 유지 | 파일 권한 |
| `ssl_early_data` | off | 0-RTT 허용 | 재전송 위험, 3.3절 참고 |

서버가 열어 두는 것만으로는 HTTP/3가 되지 않습니다. **방화벽·보안 그룹에서 UDP 443을 열어야** 하고, 공개 UDP 포트는 스캔·증폭에 쉽게 쓰이므로 최소한의 rate limit을 겁니다.

```nft
table inet edge {
  set quic_src {
    type ipv4_addr
    flags dynamic, timeout
    timeout 10m
  }

  chain input {
    type filter hook input priority filter; policy accept;

    ct state established,related accept

    # QUIC은 IP 단편화를 금지한다 (RFC 9000 §14). 단편 패킷은 버린다.
    udp dport 443 ip frag-off & 0x3fff != 0 drop

    # IP당 초당 20개까지 주소를 기억하고, 전체 한도 초과분은 버린다.
    udp dport 443 limit rate over 400/second burst 800 packets drop
    udp dport 443 add @quic_src { ip saddr limit rate 20/second burst 40 packets } accept

    udp dport 443 drop
  }
}
```

TLS 종료 지점 앞의 L4 로드 밸런서가 UDP를 지원하는지도 확인해야 합니다. 많은 L4 장비가 TCP 443만 받고 UDP는 별도 리스너·헬스체크로 다룹니다.

### 3.3 0-RTT 재전송 위험과 425 Too Early

0-RTT early data는 핸드셰이크가 끝나기 전에 요청을 보내 지연을 줄여 주지만, 같은 데이터를 공격자가 복사해 다시 보낼 수 있습니다. RFC 8470은 이 위험을 HTTP 계층에서 다루는 방식을 정의합니다. 프록시는 early data로 들어온 요청에 `Early-Data: 1`을 붙여 넘기고, 서버는 안전하게 처리할 수 없으면 **425 Too Early**를 돌려줍니다. 브라우저는 425를 받으면 0-RTT가 아닌 새 연결로 자동 재시도합니다.

nginx에서 0-RTT는 기본값이 `ssl_early_data off`입니다. 켤 때는 아래처럼 **멱등 메서드만 통과시키고**, 원본 early data 여부를 앱에 `Early-Data` 헤더로 넘깁니다.

```nginx
map $request_method $early_unsafe {
    default 1;
    GET     0;
    HEAD    0;
    OPTIONS 0;
}

map "$ssl_early_data:$early_unsafe" $reject_early {
    "1:1"   1;
    default 0;
}

server {
    listen 443 ssl;
    listen 443 quic reuseport;
    http2 on;
    ssl_early_data on;

    location / {
        if ($reject_early) {
            return 425;
        }
        # early data가 아니면 $ssl_early_data가 빈 값이라 헤더가 생략된다
        proxy_set_header Early-Data $ssl_early_data;
        proxy_pass http://app;
    }
}
```

```java
@Component
class EarlyDataGuard extends OncePerRequestFilter {
    private static final Set<String> SAFE = Set.of("GET", "HEAD", "OPTIONS");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("1".equals(req.getHeader("Early-Data")) && !SAFE.contains(req.getMethod())) {
            res.setStatus(HttpStatus.TOO_EARLY.value()); // 425
            return;
        }
        chain.doFilter(req, res);
    }
}
```

OpenSSL의 자체 재전송 방지는 세션 재개와 충돌해 nginx에서 꺼 둡니다. 굳이 켜려면 `ssl_conf_command Options AntiReplay;`를 쓰지만, 보통은 위처럼 애플리케이션 층에서 거르는 편이 예측 가능합니다. 결제·주문처럼 재전송되면 안 되는 경로는 차라리 그 `location`에서 `ssl_early_data off;`로 두거나 425를 돌려주는 것이 안전합니다. 인증·CSRF·멱등성 키의 기본기는 [웹 보안 헤더(CORS·CSP·CSRF) 설계](/posts/web-security-cors-csp-csrf-headers-design/)와 [웹훅 실무 설계](/posts/webhook-design/)에서 이어집니다.

### 3.4 Alt-Svc 롤아웃 순서

HTTP/3는 "켜면 바로 쓰는" 프로토콜이 아니라, 브라우저가 첫 요청을 TCP로 보낸 뒤 `Alt-Svc`를 보고 다음 요청부터 QUIC으로 넘어가는 방식입니다. 그래서 배포 순서가 중요합니다.

```mermaid
flowchart TD
  S["현재 운영<br/>HTTP/1.1 · HTTP/2"] --> T["TCP 리스너 정리<br/>listen 443 ssl · http2 on"]
  T --> U["UDP 443 오픈<br/>방화벽 · 보안 그룹"]
  U --> Q["QUIC 리스너 추가<br/>listen 443 quic reuseport<br/>quic_retry on"]
  Q --> H["Alt-Svc 배포<br/>ma=86400"]
  H --> M{"클라이언트가<br/>HTTP/3를 쓰나?"}
  M -->|"예"| OK["로그 $http3로 h3 확인"]
  M -->|"아니오"| F["UDP 차단 · TLS 중간 장비 점검"]
  OK --> R["0-RTT는 별도 단계<br/>ssl_early_data on"]
```

확인은 로그로 합니다. `log_format`에 `$http3`(h3이면 `h3`, HTTP/3가 아니면 빈 값)를 넣고, `curl --http3 -sI https://api.example.com/` 응답에서 `alt-svc`와 `HTTP/3 200`을 봅니다. `ss -ulnp 'sport = :443'`으로 UDP 리스너가 워커 수만큼 떠 있는지도 확인합니다. `reuseport`를 새로 붙인 뒤라면 기존 UDP 소켓이 남지 않도록 reload보다 restart로 반영하고 확인하는 편이 확실합니다.

### 3.5 HTTP/3 관련 보안 패치

HTTP/3는 아직 공격면이 활발히 정리되는 중입니다. 2026년만 봐도 1.31.6의 OpenSSL 3.5.0 이하 HTTP/3 힙 오버플로(CVE-2026-90439), 1.31.7의 알 수 없는 프레임 일부가 요청 본문으로 취급돼 `client_max_body_size`를 우회하거나 프록시 요청에 데이터를 주입하는 문제(CVE-2026-95101), 1.31.2의 특수 QUIC 세션 use-after-free(CVE-2026-42530), 1.31.0의 연결 마이그레이션 주소 스푸핑(CVE-2026-40460), 1.30.9의 OCSP stapling use-after-free(CVE-2026-141135)가 있었습니다. HTTP/3를 켜 두었다면 1.30.9·1.31.11 이상을 유지하고, nginx changelog를 릴리스마다 확인합니다.

## 4. X-Forwarded-For와 클라이언트 IP 신뢰 경계

### 4.1 헤더 체인과 위조

프록시가 여러 단계면 XFF 헤더에는 주소가 쉼표로 이어집니다. 표준은 왼쪽이 "처음 말한 클라이언트", 오른쪽이 "가장 가까운 프록시"입니다. 문제는 클라이언트가 헤더를 직접 위조할 수 있다는 점입니다. 왼쪽 값은 아무도 검증하지 않았을 수 있으므로, **오른쪽에서 왼쪽으로 내려가며 신뢰하는 프록시를 건너뛰고 처음 만나는 비신뢰 주소**를 클라이언트로 삼아야 합니다.

```mermaid
flowchart TD
  C["클라이언트<br/>XFF 위조 가능"] --> E["엣지 LB<br/>클라이언트 XFF 삭제 후<br/>자기 관측 값만 기록"]
  E --> N["nginx<br/>set_real_ip_from 엣지 CIDR<br/>real_ip_recursive on"]
  N --> V["Envoy<br/>xff_trusted_cidrs 또는<br/>xff_num_trusted_hops"]
  V --> A["Spring Boot 4.2<br/>forwarded.strategy<br/>web-server<br/>internal-proxies 축소"]
  A --> L["감사 로그 · 레이트 리밋<br/>$remote_addr 기준"]
```

### 4.2 nginx realip 모듈

nginx에서 `$remote_addr`를 바꾸는 것은 `ngx_http_realip_module`입니다. 이 모듈은 기본 빌드에 포함되지 않으므로 `nginx -V`의 configure 인자에 `--with-http_realip_module`이 있는지 봅니다(배포판 패키지 대부분은 포함).

| 지시자 | 기본값 | 의미 |
|---|---|---|
| `set_real_ip_from` | 없음 | 이 주소·CIDR에서 온 요청만 헤더를 믿는다. 호스트명(1.13.1)·`unix:` 가능 |
| `real_ip_header` | `X-Real-IP` | 클라이언트 주소를 꺼낼 헤더. `X-Forwarded-For`·`proxy_protocol` 또는 임의 헤더명 |
| `real_ip_recursive` | `off` | `on`이면 신뢰 목록을 건너뛰며 마지막 비신뢰 주소를 찾는다. `off`면 헤더의 마지막 주소 |

```nginx
# 신뢰하는 앞단 프록시만 나열한다. 0.0.0.0/0은 절대 쓰지 않는다.
set_real_ip_from 10.0.0.0/8;
set_real_ip_from 172.16.0.0/12;
real_ip_header X-Forwarded-For;
real_ip_recursive on;

log_format edge '$realip_remote_addr > $remote_addr "$request" $status';
access_log /var/log/nginx/edge.log edge;
```

`$realip_remote_addr`는 realip가 바꾸기 전의 실제 TCP 피어 주소입니다. 로그에 둘을 나란히 남기면 "누가 헤더를 보냈는지"와 "우리가 믿은 클라이언트가 누구인지"를 구분할 수 있습니다. L4 로드 밸런서가 PROXY protocol v2로 원 주소를 넘긴다면 `listen 443 ssl proxy_protocol;`과 `real_ip_header proxy_protocol;`을 쓰고, 이때는 `set_real_ip_from`에 LB 주소를 적습니다.

신뢰 목록을 `0.0.0.0/0`으로 두고 `real_ip_recursive on`을 쓰는 조합이 가장 위험합니다. 모든 주소가 신뢰 대상이면 nginx는 헤더를 끝까지 거슬러 올라가 결국 클라이언트가 적어 보낸 맨 왼쪽 값을 클라이언트로 받아들입니다. `allow`/`deny`, 레이트 리밋, 감사 로그가 모두 공격자가 고른 IP를 기준으로 동작하게 됩니다.

### 4.3 Envoy의 원본 IP 감지

Envoy는 HTTP Connection Manager(HCM)의 옵션으로 클라이언트 주소를 결정합니다. 기본값은 보수적입니다. `use_remote_address`는 기본 `false`(다운스트림이 프록시라는 전제), `xff_num_trusted_hops`는 기본 `0`입니다.

| 옵션 | 기본값 | 쓰임 | 주의 |
|---|---|---|---|
| `use_remote_address` | `false` | 엣지 프록시에서 `true`. 다운스트림 TCP 주소를 클라이언트로 본다 | 내부 프록시에서는 `false` |
| `xff_num_trusted_hops` | `0` | 앞단 프록시 홉 수만큼 오른쪽 XFF를 신뢰 | CDN처럼 주소가 유동적이면 부족 |
| `original_ip_detection_extensions`의 `xff_trusted_cidrs` | — | CIDR로 신뢰 프록시를 판정. 다운스트림이 신뢰 CIDR이면 오른쪽부터 첫 비신뢰 주소 | `use_remote_address`·`xff_num_trusted_hops`와 **동시 사용 불가** |

```yaml
http_connection_manager:
  stat_prefix: edge
  # 방법 A: 다운스트림 주소를 믿고, 앞단 LB 한 홉만 신뢰
  use_remote_address: true
  xff_num_trusted_hops: 1

  # 방법 B: CDN·LB를 CIDR로 신뢰 (방법 A의 두 필드와 함께 못 쓴다)
  # original_ip_detection_extensions:
  #   - name: envoy.http.original_ip_detection.xff
  #     typed_config:
  #       "@type": type.googleapis.com/envoy.extensions.http.original_ip_detection.xff.v3.XffConfig
  #       xff_trusted_cidrs:
  #         cidrs:
  #           - address_prefix: 10.0.0.0
  #             prefix_len: 8
```

1.33.0부터 Envoy는 원본 IP를 찾을 때 사설 대역을 자동으로 건너뛰지 않습니다. "신뢰 안 하는 사설 IP"도 그대로 클라이언트로 반환하므로, 사설 대역을 건너뛰고 싶으면 `xff_trusted_cidrs`에 직접 넣어야 합니다. 같은 버전부터 `internal_address_config`를 설정하지 않으면 어떤 주소도 내부로 보지 않습니다. 내부/외부 판정(`x-envoy-internal`, 외부 요청 헤더 정리)에 의존하는 정책이 있다면 함께 확인합니다.

### 4.4 Spring Boot 4.2와 Tomcat RemoteIpValve

애플리케이션 쪽도 2026년에 설정 이름이 바뀌었습니다. Spring Boot 4.2.0(2026-11-20)은 forwarded 헤더 프로퍼티를 `server.request.header.forwarded` 아래로 모았습니다.

| 프로퍼티 | 값 | 의미 |
|---|---|---|
| `server.request.header.forwarded.strategy` | `web-server`(구 `native`), `framework`, `none` | 헤더를 누가 처리하나. `server.forward-headers-strategy`는 4.2에서 deprecated(4.4 제거 예정)이고 **둘 다 있으면 기동 실패** |
| `server.request.header.forwarded.naming` | 기본 `X-Forwarded-*`, `rfc-7239`이면 `Forwarded` | Framework 7.1부터 MVC·WebFlux 필터도 둘 중 하나를 고르도록 강제 |
| `server.request.header.forwarded.use-prefix` | 기본 `false` | `X-Forwarded-Prefix`를 무시. 쓰려면 `true` |
| `server.tomcat.remoteip.internal-proxies` | Tomcat 기본은 사설·루프백·링크로컬·CGNAT·ULA 전체 | 헤더를 믿을 프록시 주소. 실제 프록시 CIDR로 좁힌다 |

```yaml
server:
  request:
    header:
      forwarded:
        strategy: web-server
        naming: x-forwarded      # 기본값. rfc-7239는 Tomcat이 미지원
        use-prefix: false
  tomcat:
    remoteip:
      internal-proxies: "10.0.2.0/24,10.0.3.0/24"
```

`web-server`는 Tomcat의 `RemoteIpValve`를 켭니다. 이 밸브는 `request.getRemoteAddr()`가 `internal-proxies`와 일치할 때만 XFF를 읽습니다. Tomcat 11의 기본값은 `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`, `::1/128`, `fe80::/10`, `fc00::/7`로, 사설망 전체를 신뢰합니다. 같은 VPC의 다른 서비스나 노드 IP에서 직접 들어오는 요청도 밸브를 통과한 것으로 취급되므로, 프록시 대역만 남기도록 좁힙니다.

Tomcat은 `rfc-7239`와 `use-prefix`를 지원하지 않습니다. 그래서 `strategy: web-server`와 `naming: rfc-7239`(또는 `use-prefix: true`)을 함께 두면 Spring Boot는 기동 시점에 실패합니다. 이런 조합이 필요하면 `framework` 전략(`ForwardedHeaderFilter`)으로 내려갑니다. 다만 `framework`는 신뢰할 프록시 목록이 없어서 **헤더를 무조건 믿습니다**. 그렇다면 애플리케이션 포트를 프록시에서만 접근할 수 있게 막고, 엣지에서 `Forwarded`·`X-Forwarded-*`를 클라이언트 값에서 지워 다시 쓰는 것이 전제입니다.

정리하면 신뢰 경계는 한 곳이 아니라 세 곳(엣지 LB, 프록시 nginx·Envoy, 앱) 모두에서 조여야 합니다. 입구에서 헤더를 지우고, 각 계층이 "바로 앞 홉"만 믿고, 앱은 프록시 CIDR만 남기는 것이 기본형입니다.

## 5. Nginx vs Envoy — 선택과 운영 비교

### 5.1 아키텍처 차이

nginx는 마스터 프로세스가 워커를 관리하고, 워커가 이벤트 루프로 연결을 나눠 갖는 구조입니다. 설정 파일 하나가 진실이고 `nginx -s reload`로 새 워커를 띄워 반영합니다. Envoy는 리스너·필터 체인·클러스터·라우트를 xDS API로 받는 데이터 플레인으로 설계됐고, 정적 YAML과 xDS(EDS·CDS·RDS)를 모두 받습니다. 필터가 L4/L7 파이프라인으로 조립되며, 관측성(통계·분산 추적)·과부하 관리(overload manager)·아웃라이어 탐지가 코어에 들어 있습니다.

| 관점 | nginx 1.30 | Envoy 1.40 |
|---|---|---|
| 설정 모델 | 파일, `reload` | 파일 또는 xDS, 동적 갱신 |
| 헬스체크 | 상용 `health_check`(OSS에는 없음), 무료는 `max_fails` 패시브 | 액티브 헬스체크 + 패시브 `outlier_detection` |
| 재시도 | `proxy_next_upstream`(서버 단위) | 라우트 `retry_policy`(조건·횟수·시도 타임아웃·예산) |
| 서킷 브레이커 | 없음. 커넥션·요청 상한은 `limit_conn`·`limit_req`로 | 클러스터 단위 `circuit_breakers.thresholds` 내장 |
| 과부하 | `limit_req`·`limit_conn` | overload manager(CPU·메모리 모니터 → 503·등급 하향) |
| 관측성 | access log, `stub_status`, Prometheus exporter | 내장 통계, 분산 추적, 메트릭 필터 |
| 프로토콜 | HTTP/1.1·2·3(QUIC), gRPC, 업스트림 HTTP/2 | HTTP/1.1·2·3, gRPC, 업스트림 H2/H3 |
| 설정 검증 | `nginx -t` | xDS 검증 + `--mode validate` |
| K8s 연계 | Ingress NGINX, NGINX Gateway Fabric | Envoy Gateway, Istio, 컨트롤 플레인 생태계 |

### 5.2 어떤 쪽을 고를까

"정적 프록시 한 대로 TLS 종료와 정적 파일, 간단한 라우팅"이면 nginx가 설정 부담이 적습니다. "멀티테넌트 라우팅, 잦은 엔드포인트 변경(EDS), 서킷 브레이커·아웃라이어 탐지·추적을 프록시에서 표준화"가 필요하면 Envoy와 xDS 계열이 맞습니다. 둘을 함께 쓰는 구성(엣지 nginx + 내부 Envoy, 또는 Gateway API에서 구현체 선택)도 흔합니다.

```mermaid
flowchart TD
  A["프록시 요구사항"] --> B{"엔드포인트가<br/>자주 바뀌나?"}
  B -->|"예 · xDS 필요"| E["Envoy 계열<br/>Envoy Gateway · Istio"]
  B -->|"아니오"| C{"서킷 브레이커 ·<br/>아웃라이어 탐지<br/>프록시 내장 필요?"}
  C -->|"예"| E
  C -->|"아니오"| D{"TLS 종료 · 정적 파일<br/>간단한 설정 우선?"}
  D -->|"예"| N["nginx 1.30<br/>Ingress NGINX · NGF"]
  D -->|"아니오"| E
```

### 5.3 설정 반영 — reload vs xDS

nginx reload는 새 워커를 띄워 새 설정을 들게 하고 옛 워커는 연결이 끝나면 내립니다. 설정이 잘못돼도 옛 워커가 살아 있는 한 서비스는 유지되지만, `worker_shutdown_timeout`을 두지 않으면 오래된 연결(SSE·WebSocket·긴 업로드)이 옛 워커를 붙잡고 메모리를 남깁니다. [SSE vs WebSocket 실시간 설계](/posts/sse-vs-websocket-realtime-design/)에서 다룬 스트림 경로는 특히 오래 남습니다.

Envoy는 xDS로 엔드포인트·클러스터를 핫 갱신합니다. EDS 배치 갱신 중 로드밸런서를 계속 리빌드하던 비용은 1.38.0에서 병합(coalesced rebuild)으로 줄었습니다. Envoy의 `overload_manager`에 `cpu_utilization`(CONTAINER 모드)이나 `cgroup_memory` 모니터를 두고 `stop_accepting_requests`를 걸어 두면, CPU가 포화될 때 503으로 빠르게 배압을 겁니다. 1.38.0의 cgroup v2 지원은 자동 감지라 v1·v2 호스트를 섞어 써도 된다는 점이 실무에서 컸습니다.

### 5.4 Kubernetes Gateway API와의 연결

Kubernetes에서 프록시를 쓰면 Ingress 대신 Gateway API로 옮겨 가는 흐름이 굳어졌습니다. HTTPRoute의 `timeouts`·`retry`·`backendRefs` 같은 정책은 nginx 구현체(NGINX Gateway Fabric)와 Envoy 기반 구현체(Envoy Gateway)가 각자 해석하므로, 같은 YAML이라도 동작이 같지 않습니다. Gateway API 자체의 리소스 관계와 구현체 선택은 [Kubernetes Gateway API 설계](/posts/kubernetes-gateway-api-design/)에서 다뤘고, 여기서는 프록시 쪽에서 확인할 것만 추립니다. 구현체의 재시도 기본값이 `5xx`인지 `reset` 포함인지, 아웃라이어 탐지가 기본 꺼져 있는지, HTTP/3가 Gateway 리스너의 `protocol` 설정으로 켜지는지입니다.

## 6. 운영 체크리스트와 트러블슈팅

### 6.1 증상별 대응

| 증상 | 원인 | 조치 |
|---|---|---|
| 502, 로그에 `upstream prematurely closed connection ...` | idle-close 경합 | nginx `upstream` `keepalive_timeout` 30s 등으로 낮추고 앱 유휴 타임아웃을 65~75s로. 재시도 `error timeout` 유지 |
| 504, 로그에 `upstream timed out ... while reading response header` | `proxy_read_timeout`(60s) 초과 | 해당 location만 늘리되 앱 타임아웃·클라이언트 타임아웃보다 짧게 |
| 502, 로그에 `no live upstreams` | 모든 서버가 `max_fails` 도달 | `fail_timeout` 조정, 헬스체크 도입, 재시도 횟수 제한 |
| 499 | 클라이언트가 먼저 끊음 | 클라이언트·LB 타임아웃과 프록시 타임아웃 정렬 |
| `worker_connections are not enough` | fd 부족 | `worker_rlimit_nofile`·`worker_connections` 상향 |
| HTTP/3가 안 붙음 | UDP 443 차단·`Alt-Svc` 누락·`reuseport` 중복 | `ss -ulnp`·`curl --http3 -sI`·`nginx -t` |
| `duplicate listen options for 0.0.0.0:443` | `reuseport`를 여러 블록에 | 한 블록만 유지, 나머지는 `listen 443 quic;` |
| 425가 반복됨 | 0-RTT에서 비멱등 요청을 거부 | 정상 동작. 재시도는 0-RTT가 아닌 연결로 나감 |
| 로그·레이트 리밋이 모두 프록시 IP | realip·forwarded 미설정, `set_real_ip_from` 불일치 | `$realip_remote_addr`와 `$remote_addr` 비교, `internal-proxies` 확인 |
| `ssl_early_data`에서 CPU 급등 | CVE-2026-132779 | 1.30.8·1.31.10 이상으로 |
| Envoy 503 + `x-envoy-overloaded: true` | 서킷 브레이커 초과 | `max_requests`(H2)·`max_connections` 확인, `upstream_rq_active_overflow` 지표 |
| Envoy 503(UF/UH) | 업스트림 연결 실패·헬스체크 실패 | 아웃라이어 탐지·`detect_degraded_hosts` 설정, 업스트림 상태 확인 |

### 6.2 진단 명령

| 목적 | 명령 |
|---|---|
| TIME_WAIT 개수 | `ss -tan state time-wait \| wc -l` |
| 업스트림별 TIME_WAIT | `ss -tan state time-wait '( dport = :8080 )' \| wc -l` |
| UDP 리스너 확인 | `ss -ulnp 'sport = :443'` |
| nginx 빌드 옵션 | `nginx -V` (`--with-http_realip_module`, `--with-http_v3_module`, OpenSSL 버전) |
| 설정 전체 출력·검증 | `nginx -T` / `nginx -t` |
| Alt-Svc 응답 확인 | `curl -sI https://api.example.com/ \| grep -i alt-svc` |
| HTTP/3 협상 확인 | `curl --http3 -sI https://api.example.com/` |
| Envoy 클러스터 통계 | `curl -s localhost:9901/stats \| grep 'cluster.app.'` |
| Envoy 오버플로 | `counters`에서 `upstream_rq_active_overflow`·`upstream_rq_pending_overflow` 확인 |

### 6.3 실무 체크리스트 12항목

1. nginx를 **1.30.9**(stable) 이상으로 올린다. HTTP/3·0-RTT를 쓴다면 1.31.11이어도 된다.
2. Envoy는 **1.40.2** 이상, distroless를 쓴다면 1.40.2·1.39.6·1.38.9·1.37.11 중 내 잔디에 맞는 패치로 올린다.
3. `upstream` `keepalive`는 기본값(32 local)을 이해하고, 직접 쓸 때는 `local`과 개수를 함께 적는다.
4. 프록시 업스트림 `keepalive_timeout`(30s)이 앱 유휴 keep-alive(65~75s)보다 짧게 만든다.
5. `proxy_next_upstream_tries`·`proxy_next_upstream_timeout`을 명시하고 `non_idempotent`는 멱등성이 있을 때만 켠다.
6. Envoy `outlier_detection`을 명시적으로 켜고, HTTP/2 업스트림에서는 `max_requests`로 동시성을 제한한다.
7. HTTP/3는 UDP 443 오픈·방화벽 rate limit·`reuseport` 단일 적용·`Alt-Svc ... always`까지 한 묶음으로 배포한다.
8. `ssl_early_data`는 기본 `off`로 두고, 켤 때는 `Early-Data` 헤더와 425 응답을 앱과 함께 설계한다.
9. `set_real_ip_from`은 실제 앞단 프록시 CIDR만 나열한다. `0.0.0.0/0`은 금지.
10. Spring Boot 4.2는 `server.request.header.forwarded.strategy: web-server`와 `server.tomcat.remoteip.internal-proxies` 축소를 함께 한다.
11. `framework` 전략은 무조건 신뢰라는 점을 알고, 엣지에서 `Forwarded`·`X-Forwarded-*`를 지우고 다시 쓴다.
12. 로그에 `$realip_remote_addr`와 `$remote_addr`를 함께 남기고, 502·425·오버플로 지표를 대시보드에 둔다.

## 요약

2026년 리버스 프록시 운영의 핵심은 기본값이 바뀌었다는 사실을 따라가고, 연결이 닫히는 순서를 설계하는 것입니다. nginx 1.29.7 이후 업스트림 keepalive는 기본이고 `proxy_http_version`도 1.1입니다. 프로덕션은 그 기본값 위에서 **프록시가 먼저 닫게**(keepalive_timeout 30s < 앱 65~75s) 만들고, `tries`·`timeout`으로 재시도를 묶고, Envoy라면 `outlier_detection`과 `circuit_breakers`를 명시합니다. HTTP/3는 UDP 443·`reuseport` 한 번·`Alt-Svc always` 순서로 올리고, 0-RTT는 멱등 요청만 통과시켜 425로 거르는 설계로 둡니다. 마지막으로 XFF 신뢰 경계를 엣지·프록시·앱 세 곳에서 조여, 로그와 레이트 리밋이 진짜 클라이언트를 보게 만듭니다. 버전은 **nginx 1.30.9**, **Envoy 1.40.2**, **Spring Boot 4.2.1**을 기준으로 두면 이 여섯 장의 기본값이 모두 맞아떨어집니다.
