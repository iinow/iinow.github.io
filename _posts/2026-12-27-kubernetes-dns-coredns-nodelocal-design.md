---
layout: post
title: "쿠버네티스 DNS와 CoreDNS 실무 설계 — ndots:5, conntrack 레이스, NodeLocal DNSCache, JVM 캐싱까지"
summary: "쿠버네티스 DNS 조회 경로와 ndots:5 증폭, conntrack UDP 레이스, glibc·musl 리졸버 차이, CoreDNS 1.15 프로덕션 Corefile, NodeLocal DNSCache 1.27, JVM DNS 캐시와 Keep-Alive까지 정리합니다."
image: /img/og/kubernetes-dns-coredns-nodelocal-design.png
image_alt: "쿠버네티스 DNS와 CoreDNS 실무 설계 — ndots:5, conntrack 레이스, NodeLocal DNSCache, JVM 캐싱까지"
category: 개발
lang: ko
ref: kubernetes-dns-coredns-nodelocal-design
---

<dl class="facts">
  <div><dt>CoreDNS</dt><dd>1.15.0</dd></div>
  <div><dt>NodeLocal DNS</dt><dd class="long">1.27.1</dd></div>
  <div><dt>기본 ndots</dt><dd>5</dd></div>
  <div><dt>JVM TTL 기본</dt><dd class="long">30<small>s</small></dd></div>
</dl>

쿠버네티스에서 외부 API 하나를 부르면, 파드 안의 이름 해석기부터 노드의 conntrack, CoreDNS, 업스트림 DNS, 그리고 JVM의 주소 캐시와 HTTP 커넥션 풀까지 다섯 겹을 지납니다. 이 다섯 겹 중 하나만 어긋나도 증상은 비슷합니다. "가끔 5초씩 느려진다", "롤링 업데이트 뒤에도 옛 파드로 간다", "Alpine으로 줄였더니 피크 시간에 `EAI_AGAIN`이 난다" 같은 장애가 수십 초에서 수십 분까지 이어집니다. 반대로 다섯 겹이 서로 맞으면 DNS는 평범한 인프라가 됩니다.

이 글의 기준 버전은 **CoreDNS 1.15.0**(2026-10-21), **Kubernetes 1.38**(2026-12-16, 애드온 매니페스트가 `coredns:v1.15.0`과 `k8s-dns-node-cache:1.27.1`을 고정), **NodeLocal DNSCache 1.27.1** 이미지, **OpenJDK 25/26**(JDK 24에서 보안 관리자가 제거된 이후 기본값)입니다. CoreDNS 1.15.0은 DNS-over-QUIC 업스트림(`quic://`), `-log-format=json` 구조화 쿼리 로그, 업스트림 무응답 시 SERVFAIL 캐싱처럼 운영 동작을 바꾸는 변경과 Go 1.27.3 기반 보안 수정이 함께 들어 있습니다. NodeLocal DNSCache는 저장소가 `kubernetes-sigs/node-local-dns`로 옮겨진 뒤 태그는 `1.27.2`까지 올라갔지만, 레지스트리에 프로모션된 이미지는 아직 `1.27.1`이고 최신 태그 이미지는 빌드 대기 중입니다(5장).

이 글은 1장에서 파드의 `/etc/resolv.conf`와 `ndots:5`가 질의를 어떻게 늘리는지, 2장에서 conntrack UDP 레이스와 Linux 커널이 이를 언제부터 해결했는지, 3장에서 glibc와 Alpine musl 리졸버의 차이, 4장에서 CoreDNS 1.15 프로덕션 Corefile과 메트릭, 5장에서 NodeLocal DNSCache의 동작과 이관 현황, 6장에서 JVM DNS 캐싱·Keep-Alive 함정과 체크리스트 12항목을 다룹니다. 파드 종료 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), 타임아웃·커넥션 풀은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), gRPC의 DNS 기반 로드밸런싱은 [gRPC 프로덕션 설계](/posts/grpc-production-design/), DNS egress를 잠그는 네트워크 정책은 [Kubernetes NetworkPolicy와 Cilium](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)에 이어 두었습니다.

1. 파드 DNS 조회 경로와 `ndots:5` 폭발 — kubelet의 resolv.conf 생성, 검색 도메인 증폭, 줄이는 방법
2. conntrack UDP 레이스와 Linux 커널의 변화 — 같은 5-tuple, 4.7·4.19·5.6·5.10, 진단 지표
3. glibc vs Alpine musl — 리졸버 옵션, 검색 경로 폴백, search 길이 제한, TCP 폴백
4. CoreDNS v1.15 프로덕션 Corefile 설계 — 1.15 변경점, `forward`·`cache`·`kubernetes`, 메트릭
5. NodeLocal DNSCache 아키텍처와 이관 현황 — NOTRACK, `kube-dns-upstream`, 1.27.x 태그와 이미지 프로모션
6. JVM DNS 캐싱·Keep-Alive 함정과 실무 체크리스트 12항목

## 1. 파드 DNS 조회 경로와 `ndots:5` 폭발

### 1.1 kubelet이 파드마다 만들어 주는 `/etc/resolv.conf`

기본 `dnsPolicy: ClusterFirst`(지정하지 않으면 기본값)인 파드는 kubelet이 다음과 비슷한 파일을 만들어 줍니다.

```
nameserver 10.96.0.10
search default.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

- `nameserver`는 `kube-dns`라는 이름의 Service ClusterIP입니다. kubelet의 `--cluster-dns` 값이고, 실제 CoreDNS 파드 IP는 아닙니다.
- `search`는 `<파드 네임스페이스>.svc.<cluster-domain>`, `svc.<cluster-domain>`, `<cluster-domain>` 순서에, 노드의 `/etc/resolv.conf`에 있던 검색 도메인을 뒤에 붙인 목록입니다.
- `options ndots:5`는 kubelet 코드의 `defaultDNSOptions`입니다. 클러스터 DNS의 기본값은 어디까지나 5입니다.

`dnsPolicy`와 `dnsConfig`가 합쳐지는 규칙은 kubelet의 `appendDNSConfig`·`mergeDNSOptions`에 그대로 드러납니다.

| 항목 | 합치는 방식 | 상한 |
|---|---|---|
| `dnsConfig.nameservers` | 기본 nameserver 목록 **뒤에 추가**(중복 제거) | 최대 3개, 초과분은 잘림 |
| `dnsConfig.searches` | 기본 검색 목록 **뒤에 추가**(중복 제거) | 최대 32개, 전체 2,048자. 253자를 넘는 항목은 버리고, 전체가 2,048자를 넘으면 목록 **끝에서부터** 잘림 |
| `dnsConfig.options` | 이름 기준으로 덮어쓰기 — 파드가 준 값이 이김 | `ndots: "2"`를 주면 노드 기본 `ndots:5`가 대체됨 |

그래서 검색 목록이 상한을 넘으면 kubelet은 경고 로그를 남기고 파드에 Warning 이벤트 `DNSConfigForming`("Search Line limits were exceeded, some search paths have been omitted…")을 붙입니다. 뒤에 붙는 호스트 검색 도메인부터 잘린다는 점을 기억해 두면 됩니다. `dnsConfig.options`에 `ndots`를 넣을 때는 값이 숫자가 아니라 문자열이어야 합니다.

| `dnsPolicy` | nameserver | search | 언제 쓰나 |
|---|---|---|---|
| `ClusterFirst` (기본) | kube-dns ClusterIP만 | 클러스터 검색 도메인 + 노드 검색 도메인 | 일반 파드 |
| `ClusterFirstWithHostNet` | 위와 같음 | 위와 같음 | `hostNetwork: true` 파드 |
| `Default` | 노드의 resolv.conf | 노드의 resolv.conf | 노드 해석기를 그대로 써야 할 때 |
| `None` | `dnsConfig`에서만 | `dnsConfig`에서만 | 검색 목록을 직접 배치할 때(1.4절) |

### 1.2 `ndots:5`가 한 번의 호출을 8번의 질의로 만든다

`resolv.conf(5)`의 `ndots:n`은 "이름에 점이 n개보다 적으면 **검색 도메인을 붙여 먼저** 시도하고, n개 이상이면 이름 그대로(절대 이름으로) 먼저 시도하라"는 뜻입니다. 기본값은 1인데, 쿠버네티스는 5로 올려 둡니다. 짧은 서비스 이름 `order-service`나 `order-service.default`가 몇 번의 질의로 `order-service.default.svc.cluster.local`에 닿게 하려는 것입니다.

대가는 외부 이름에서 나옵니다. `api.example.com`은 점이 2개뿐이라 5보다 작습니다. 파드의 리졸버는 A와 AAAA를 함께 보내면서 이 순서로 이름을 시도합니다.

| 순서 | 질의 이름 (A·AAAA 각각) | 응답하는 쪽 | 결과 |
|---|---|---|---|
| 1 | `api.example.com.default.svc.cluster.local` | CoreDNS `kubernetes` 플러그인(권한 응답) | NXDOMAIN |
| 2 | `api.example.com.svc.cluster.local` | CoreDNS `kubernetes` 플러그인(권한 응답) | NXDOMAIN |
| 3 | `api.example.com.cluster.local` | CoreDNS `kubernetes` 플러그인(권한 응답) | NXDOMAIN |
| 4 | `api.example.com.` | CoreDNS `forward` → 업스트림 DNS | 실제 응답 |

이름 4개 × A·AAAA = **질의 8개**이고, 앞의 3개 이름(질의 6개)은 `cluster.local`이 권한 영역이라 NXDOMAIN이 보장됩니다. `s3.ap-northeast-2.amazonaws.com`(점 3개)이나 `api.stripe.com`(점 2개)도 마찬가지로 검색 경로를 먼저 탑니다. `dnsConfig.searches`로 검색 도메인을 30개 채워 두면 이름 31개 × 2 = 질의 62개까지 늘어납니다(이론상 상한 32개면 66개). 점이 5개 이상인 이름(`a.b.c.d.e.example.com`)만 곧바로 절대 질의로 갑니다.

여기서 오해하기 쉬운 점이 하나 있습니다. NXDOMAIN 6개는 모두 CoreDNS의 `kubernetes` 플러그인이 클러스터 안에서 권한 응답으로 끝내므로 **업스트림 DNS로 나가지 않습니다**. 외부 DNS 사업자 요금이나 공용 리졸버 레이트 리밋이 늘어나는 것은 아니고, 비용은 CoreDNS QPS와 파드의 이름 해석 지연으로 돌아옵니다. 파드가 초당 수천 번 외부 이름을 조회하는 워크로드라면 이 증폭이 CoreDNS 파드 수와 CPU를 결정하게 됩니다.

### 1.3 조회 경로 전체

```mermaid
flowchart TB
  APP["애플리케이션<br/>getaddrinfo()"] --> RES["/etc/resolv.conf<br/>ndots:5 · search 3개"]
  RES -->|"점 5개 미만"| SRCH["검색 도메인 확장<br/>ns.svc.cluster.local → svc → cluster.local"]
  SRCH -->|"NXDOMAIN"| NEXT["다음 후보로 반복"]
  NEXT --> SRCH
  SRCH -->|"이름 확정"| DNS["kube-dns ClusterIP<br/>10.96.0.10:53"]
  RES -->|"점 5개 이상 또는 FQDN"| DNS
  DNS --> KP["kube-proxy DNAT<br/>CoreDNS 파드 선택"]
  KP --> CD["CoreDNS 1.15.0"]
  CD -->|"cluster.local · in-addr.arpa"| K8S["kubernetes 플러그인<br/>Service · EndpointSlice · Pod"]
  CD -->|"그 외 도메인"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["노드 업스트림 DNS"]
  UP --> EXT["외부 권한 서버"]
```

### 1.4 줄이는 방법 — FQDN, `ndots`, 검색 목록

| 방법 | 쓰는 법 | 장점과 주의점 |
|---|---|---|
| 끝 점을 붙인 FQDN | `api.example.com.`처럼 마지막 `.` 유지 | 검색 경로를 아예 탐색하지 않아 가장 확실합니다. 다만 HTTP `Host`·TLS SNI는 원래 이름 그대로 써야 하고, 설정값이 끝 점을 지우면 무효입니다 |
| `ndots` 낮추기 | 파드 스펙 `dnsConfig.options`에 `ndots: "2"` | 코드 변경 없이 kubelet이 기본 5를 덮어씁니다. 점 0~1개 이름(`api` 등)은 여전히 검색 경로를 타고, glibc는 절대 질의가 NXDOMAIN이면 검색 경로로 폴백하지만 musl은 폴백하지 않습니다 |
| 검색 목록 맨 앞에 `.` | K8s 1.34에서 GA된 KEP-4427(RelaxedDNSSearchValidation)로 `searches`에 `.` 허용. 기존 목록 뒤에 append되므로 `dnsPolicy: None` + 직접 지정 | 외부 이름을 항상 절대 질의로 먼저 보냅니다. nameserver·searches를 직접 다 써야 하고, 서비스 짧은 이름은 그다음 후보로 밀립니다 |
| `autopath @kubernetes` | CoreDNS 플러그인, `pods verified` 필요 | 클라이언트가 반복하던 검색을 서버가 대신합니다. NodeLocal DNSCache와 같이 쓰면 소스 IP가 node-local-dns라 동작하지 않고(4.5절), Pod IP 재할당 시 네임스페이스 오판, Windows 파드 미지원, 최종 응답이 NXDOMAIN이면 최적화 무효입니다 |
| NodeLocal DNSCache | 5장 | 파드→DNS 홉에서 DNAT·conntrack을 제거하고 노드 캐시를 둡니다. `ndots:5` 증폭 자체는 줄이지 않습니다 |

`ndots`를 낮추는 예는 이렇게 생겼습니다.

```yaml
spec:
  dnsPolicy: ClusterFirst
  dnsConfig:
    options:
      - name: ndots
        value: "2"
```

`ndots: "2"`는 `order-service.default`(점 1개)나 `order-service`(점 0개) 같은 클러스터 이름에는 영향이 없습니다. 둘 다 점이 2개 미만이라 검색 경로로 먼저 가고 첫 후보에서 맞습니다. 반면 `api.example.com`(점 2개)은 2 이상이라 절대 질의가 먼저 나가고, NXDOMAIN이 아니므로 검색 경로를 다시 시도하지 않습니다. `ndots: "1"`까지 내리면 `order-service.default`(점 1개)도 절대 이름으로 먼저 나가 실패하므로, `service.namespace` 축약 이름을 쓰는 팀에는 보통 2가 안전한 하한입니다. 외부 호출이 많은 파드는 이 한 줄과 FQDN을 함께 쓰고, 여기에 [Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/)에서 다룬 musl 제약(3장)까지 겹치지 않게 확인하는 것이 좋습니다.

## 2. conntrack UDP 레이스와 Linux 커널의 변화

### 2.1 같은 5-tuple을 가진 두 질의가 서로 다른 CoreDNS로 간다

이름 하나를 해석할 때 glibc와 musl 모두 A와 AAAA 질의를 **동시에** 보냅니다. glibc는 2.9부터 기본이 병렬이고(`single-request` 옵션이 이를 끕니다), 두 질의는 **같은 UDP 소켓**을 씁니다. 즉 출발지 IP·출발지 포트·목적지(ClusterIP)·목적지 포트 53·UDP가 모두 같습니다.

kube-proxy의 iptables 모드는 ClusterIP:53으로 오는 연결을 확률 분산 규칙(`-m statistic --mode random --probability …`)으로 CoreDNS 엔드포인트 중 하나에 DNAT합니다. conntrack에 아직 확정되지 않은 두 패킷은 각자 독립적으로 이 규칙을 타므로, A 질의는 CoreDNS 파드 A로, AAAA 질의는 CoreDNS 파드 B로 갈 수 있습니다. 그러면 두 conntrack 엔트리의 원본 방향 튜플은 같고 응답 방향 튜플만 달라집니다.

그림으로 그리면 이런 순서입니다.

```mermaid
sequenceDiagram
    participant Pod as 파드 리졸버
    participant KP as kube-proxy DNAT
    participant CT as nf_conntrack
    participant A as CoreDNS 파드 A
    participant B as CoreDNS 파드 B
    Pod->>KP: A 질의 api.example.com (같은 소켓, 같은 5-tuple)
    KP->>CT: 미확정 엔트리 1 생성 후 DNAT → A
    Pod->>KP: AAAA 질의 (같은 소켓, 같은 5-tuple)
    KP->>CT: 미확정 엔트리 2 생성 후 DNAT → B
    CT-->>CT: 엔트리 1 confirm 성공
    CT-->>CT: 엔트리 2 confirm 충돌, 5.6 미만이면 드롭
    A-->>Pod: A 응답 도착
    Pod->>Pod: AAAA 응답 대기, timeout 5초 뒤 재전송
    Note over CT: 5.6 이상은 clash_resolve로 흡수하고 reply 방향만 1초 유지
```

conntrack은 첫 패킷이 `NF_IP_PRI_CONNTRACK`(-200)를 지날 때 확정되지 않은 엔트리를 만들고, DNAT(-100)를 적용한 뒤, 패킷이 마지막 훅인 `__nf_conntrack_confirm()`에서야 테이블에 넣습니다. 두 패킷이 거의 동시에 이 확정 지점에 도달하면 하나가 충돌을 보고 `nf_ct_resolve_clash()`를 부릅니다. 드롭되면 클라이언트는 `timeout`(glibc 기본 5초)을 기다렸다가 재전송합니다. 한동안 "쿠버네티스에서 DNS가 5초씩 멈춘다"로 알려진 현상의 정체가 이 레이스였습니다.

### 2.2 커널은 언제부터 이 충돌을 해결했나

| 커널 | 변경 | 효과 |
|---|---|---|
| 4.7 | NAT가 없는 동일 튜플 충돌을 기존 엔트리에 합침 | DNAT가 없는 경로 |
| 4.19 | DNAT 결과까지 같은 충돌을 합침 | 두 패킷이 같은 CoreDNS로 간 경우 |
| 5.6 | `6a757c07e51f` "netfilter: conntrack: allow insertion of clashing entries" | 원본 방향만 충돌하고 응답 방향이 유일하면, 패자를 **응답 방향에만** 넣고 `IPS_FIXED_TIMEOUT \| IPS_NAT_CLASH` 상태로 **1초** 뒤 만료시킴. `conntrack -L`에는 보이지 않고 `drop`이 일어나지 않음 |
| 5.10 | 충돌 해소 전용 카운터 `clash_resolve` 분리 | `insert_failed`는 해결하지 못해 실제로 드롭한 경우에만 증가 |

배포판 커널은 이 수정을 백포트하므로 `uname -r`만으로 판단하지 말고, 아래 카운터를 직접 읽어야 합니다. 참고로 TCP는 `allow_clash`를 쓰지 않아 이런 합병 대상이 아닙니다.

### 2.3 5.6 이상이면 레이스는 끝난 걸까 — 그래도 남는 두 가지

커널 5.6 이상에서는 드롭이 사라지지만, NodeLocal DNSCache가 여전히 가치 있는 이유가 둘 남습니다.

1. **conntrack 테이블 용량.** 응답을 받은 UDP DNS 엔트리도 `nf_conntrack_udp_timeout`(기본 30초) 동안 테이블에 남습니다. 양방향 트래픽이 감지된 스트림은 `nf_conntrack_udp_timeout_stream`(기본 120초)을 씁니다. 초당 질의가 많은 노드에서는 테이블이 "최근 30초 치 질의"로 채워지고, `nf_conntrack_max`에 가까워지면 `early_drop`과 삽입 실패가 시작됩니다. 노드당 수만 건의 DNS 엔트리가 conntrack을 차지하는 셈입니다.
2. **DNAT·충돌 해소 비용 자체.** 모든 질의마다 conntrack 엔트리를 만들고 NAT 규칙을 평가하고, 충돌이 나면 1초짜리 숨은 엔트리를 하나 더 만드는 비용이 붙습니다. NodeLocal DNSCache 설명서가 내세우는 "conntrack 레이스를 줄이고 UDP DNS 엔트리가 테이블을 채우는 것을 막는다"는 문장은 정확히 이 두 가지를 가리킵니다.

### 2.4 진단 — `conntrack -S`와 `/proc/net/stat/nf_conntrack`

conntrack-tools가 있으면 CPU별 통계를 바로 볼 수 있습니다.

```bash
sudo conntrack -S
# cpu=0  found=... insert_failed=0 drop=0 early_drop=0 error=0 search_restart=0 clash_resolve=0
# cpu=1  ...
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
sysctl net.netfilter.nf_conntrack_udp_timeout net.netfilter.nf_conntrack_udp_timeout_stream
```

도구가 없으면 `/proc/net/stat/nf_conntrack`의 첫 줄이 열 이름표입니다. 5.10 이상에는 `clashres` 열이 있습니다.

```bash
head -1 /proc/net/stat/nf_conntrack
# entries  clashres  found  new  invalid  ignore  delete  chainlength  insert  insert_failed  drop  early_drop  icmp_error ...
```

| 지표 | 5.10 이상에서의 의미 | 5.10 미만에서의 의미 |
|---|---|---|
| `clash_resolve` (`clashres`) | 합병 또는 응답 방향 전용 삽입으로 **해결한** 충돌 수 | 없음 |
| `insert_failed` | 해결하지 못해 패킷을 **드롭**한 경우에만 증가 | 합병으로 해결한 충돌까지 함께 증가 |
| `drop` | conntrack 차원에서 버린 패킷 | 같음 |
| `early_drop` | 테이블이 가득 차 오래된 엔트리를 먼저 쫓아낸 횟수 | 같음 |

`clash_resolve`가 꾸준히 올라가는데 `insert_failed`가 평평하면 커널이 레이스를 알아서 해결하고 있다는 뜻입니다. 5.10 이상에서도 `insert_failed`가 DNS 타임아웃과 함께 올라간다면 다른 원인(업스트림 장애, `nf_conntrack_max` 부족, 패킷 드롭)을 봐야 합니다. `dmesg -T | grep -i conntrack`으로 "table full" 메시지도 함께 확인하세요.

### 2.5 리졸버 옵션은 언제 쓸까

glibc에는 이 레이스를 피하는 옵션이 있습니다.

- `options single-request`: A 응답을 받은 뒤에 AAAA 질의를 보냅니다. 왕복 한 번만큼 느려지지만 같은 5-tuple 충돌이 사라집니다.
- `options single-request-reopen`: 두 번째 질의 전에 소켓을 닫고 새로 열어 다른 출발지 포트로 보냅니다. 5-tuple이 달라집니다.
- `options use-vc`: DNS를 TCP로만 보냅니다. 핸드셰이크가 순서를 강제합니다.

커널 5.6 이상(또는 백포트가 들어간 커널)에서는 이 옵션들이 드롭을 막기 위한 용도로는 필요 없고, 오히려 해석 지연과 질의 수를 늘립니다. 이 옵션의 진짜 쓸모는 5.6 미만 커널이나, UDP 검증·방화벽 장비가 A와 AAAA를 번갈아 떨어뜨리는 환경입니다. 반대로 **Alpine의 musl은 이 세 옵션을 아예 읽지 않습니다.** 다음 장에서 다룹니다.

## 3. glibc vs Alpine musl — 리졸버 함정

### 3.1 같은 resolv.conf, 다른 해석기

파드 안에서 이름을 푸는 주체는 언어·런타임마다 다릅니다. JVM(`InetAddress`)·Python·Node의 `dns.lookup`·대부분의 C 프로그램은 libc의 `getaddrinfo()`를 쓰고, 정적 링크된 Go 바이너리는 libc를 거치지 않고 `/etc/resolv.conf`를 직접 읽습니다. gRPC C-core나 Node의 `dns.resolve`는 c-ares를 씁니다. 그래서 "어느 리졸버가 이 파드의 DNS를 처리하는가"를 먼저 확인해야 하고, 컨테이너 베이스 이미지가 Alpine이면 libc가 musl이라는 점이 바로 문제가 됩니다.

### 3.2 glibc의 기본값과 옵션

- 기본값: `ndots` 1(최대 15로 조용히 잘림), `timeout` 5초(RES_TIMEOUT, 최대 30), `attempts` 2(RES_DFLRETRY, 최대 5).
- 검색 목록 길이: glibc 2.25 이하에서는 6개·256자 제한이 있었지만 2.26부터 제한이 없습니다. 다만 glibc 2.28에는 255자를 넘는 검색 경로에서 `abort()`를 일으키는 문제가 알려져 있어, kubelet이 253자(=`DNS1123SubdomainMaxLength`)를 넘는 항목은 버립니다.
- A·AAAA 병렬 조회는 2.9부터 기본입니다. 앞에서 본 `single-request`, `single-request-reopen`(2.9+), `use-vc`(2.14+)가 이를 조절합니다.
- `no-aaaa`(2.36+)는 AAAA 질의를 A 질의로 바꿔 IPv6 미지원 환경에서 질의 수를 줄이는 진단용 옵션입니다. EDNS0·DNSSEC 검증과 호환되지 않으니 운영 기본값으로 쓰지는 마세요.
- 한 후보 이름이 SERVFAIL이나 타임아웃을 받아도 다음 후보 이름이나 다음 nameserver를 계속 시도합니다.

### 3.3 musl (Alpine) — 무엇이 다른가

| 항목 | glibc (Debian·Ubuntu·Distroless) | musl (Alpine) |
|---|---|---|
| 읽는 옵션 | `ndots`, `timeout`, `attempts`, `single-request`, `single-request-reopen`, `use-vc`, `rotate`, `no-aaaa`, `edns0` 등 | **`ndots`, `timeout`, `attempts`만** 읽고 나머지는 무시 |
| A·AAAA 질의 | 2.9부터 병렬, 같은 소켓. 직렬 옵션 있음 | 같은 소켓으로 병렬. 직렬로 바꾸는 옵션 없음 |
| 점이 `ndots` 이상인 이름 | 절대 이름으로 먼저 질의하고, 실패하면 검색 경로로 **폴백** | 절대 이름만 질의하고 **폴백하지 않음** |
| NXDOMAIN이 아닌 실패 | 기록하고 다음 후보·서버로 계속 | 첫 타임아웃·SERVFAIL에서 즉시 `EAI_AGAIN`으로 종료 |
| 검색 목록 길이 | 2.26부터 제한 없음(2.28의 255자 버그 주의) | **256자를 넘는 `search` 줄은 통째로 무시** |
| DNS over TCP | 지원 | **musl 1.2.4(Alpine 3.18)부터만** 지원. 그 이전 이미지는 512바이트를 넘는 응답이 실패 |
| EDNS0 | `edns0` 옵션 | 미지원 (질의에 EDNS0를 싣지 않아 큰 응답은 TC 비트 → TCP 폴백에 의존) |
| nameserver 여러 개 | 위에서부터 순서대로 시도 | 최대 3개를 **동시에 질의**하고 먼저 온 응답 채택 |
| DNSSEC AD 비트 | `trust-ad` 옵션(기본 꺼짐) | 항상 켜짐 |

Alpine 파드에서 실제로 자주 보는 장애는 세 가지입니다.

1. **긴 `search` 줄이 통째로 무시된다.** 기본 세 도메인(`default.svc.cluster.local svc.cluster.local cluster.local`)은 55자 남짓이라 여유가 있지만, `dnsConfig.searches`로 사내 도메인을 몇 개 붙여 전체가 256자를 넘으면 musl은 `search` 줄을 아예 버리고 `order-service` 같은 짧은 이름을 NXDOMAIN으로 만듭니다. kubelet의 상한인 2,048자와 무관한 musl만의 상한입니다.
2. **비-NXDOMAIN 실패에서 멈춘다.** UDP 질의 하나가 conntrack 레이스(2장)나 드롭으로 사라지면 musl은 `single-request*` 같은 회피 옵션도 없이 바로 `EAI_AGAIN`을 돌려줍니다. 첫 이름 하나가 실패해도 검색 경로 전체가 끝나므로, 다른 리졸버보다 장애에 취약합니다.
3. **오래된 Alpine 이미지에서 큰 응답이 실패한다.** musl 1.2.4(Alpine 3.18) 미만은 DNS over TCP 폴백이 없어, Headless Service의 파드 IP가 많거나 TXT·SRV 응답이 512바이트를 넘으면 잘린 응답을 그대로 실패로 처리합니다. `ldd --version`으로 musl 버전을 확인하세요.

```
$ ldd --version | head -1
musl libc (x86_64) 1.2.4
$ cat /etc/alpine-release
3.18.12
```

### 3.4 진단 명령

```bash
# 파드가 실제로 받은 resolv.conf와 검색 줄 길이
kubectl exec deploy/api -- cat /etc/resolv.conf
kubectl exec deploy/api -- sh -c 'awk "/^search /{print length(\$0)}" /etc/resolv.conf'
# 같은 이름을 OS 리졸버로 직접 조회
kubectl exec deploy/api -- getent hosts api.example.com
# libc 확인 (Alpine이면 musl)
kubectl exec deploy/api -- ldd --version
# kubelet이 검색 목록을 잘랐는지
kubectl get events --field-selector reason=DNSConfigForming
```

`getent hosts`는 되는데 애플리케이션은 실패한다면 그 애플리케이션은 libc가 아닌 자체 리졸버(Go의 pure-Go 리졸버, c-ares, Netty의 TTL 인식 리졸버 등)를 쓰고 있을 가능성이 큽니다. CoreDNS 쿼리 로그(`log . { class denial error }`, 1.15의 `-log-format=json`)로 질의 이름과 RCODE를 나란히 보면 어디서 멈추는지 바로 보입니다.

### 3.5 베이스 이미지 선택

외부 도메인을 많이 부르면서 Alpine을 쓴다면 세 가지를 함께 적용합니다 — 끝 점 FQDN 또는 `ndots: "2"`, `search` 줄 256자 미만 유지, 그리고 가능하면 NodeLocal DNSCache(5장). 코드·설정을 손대기 어려운 레거시 서비스라면 glibc 기반의 Debian slim·Distroless·Chainguard 이미지로 옮기는 편이 빠릅니다. 이미지 크기·레이어·AOT 캐시 선택 기준은 [Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/)에 표로 정리해 두었습니다.

## 4. CoreDNS v1.15 프로덕션 Corefile 설계

### 4.1 기본 Corefile 읽기

쿠버네티스가 설치하는 기본 Corefile은 이렇습니다(Kubernetes 문서 기준, 애드온 매니페스트도 같은 형태).

```
.:53 {
    errors
    health {
        lameduck 5s
    }
    ready
    kubernetes cluster.local in-addr.arpa ip6.arpa {
        pods insecure
        fallthrough in-addr.arpa ip6.arpa
        ttl 30
    }
    prometheus :9153
    forward . /etc/resolv.conf
    cache 30
    loop
    reload
    loadbalance
}
```

- `errors`는 오류를 로그로, `health`는 `:8080/health`, `ready`는 `:8181/ready`를 엽니다. `lameduck 5s`는 종료 직전에 unhealthy로 표시하고 5초 뒤 내려가라는 뜻입니다.
- `kubernetes cluster.local in-addr.arpa ip6.arpa`는 클러스터 영역의 권한 응답(Service·EndpointSlice·Pod 레코드)을 담당합니다. `pods insecure`는 kube-dns 호환 모드로, 요청 이름의 IP를 검증 없이 그대로 A 레코드로 돌려줍니다. 와일드카드 TLS 인증서와 결합하면 악용될 수 있어 Pod 레코드를 쓸 일이 없으면 `pods disabled`를 권장합니다. `ttl 30`은 응답 TTL 상한(0~3600, 기본 5)입니다. `fallthrough in-addr.arpa ip6.arpa`는 해당 역방향 영역이 없으면 다음 플러그인(`forward`)으로 넘기게 합니다.
- `prometheus :9153`은 `/metrics`를 엽니다. `cache 30`은 답을 최대 30초 캐시합니다(레코드 TTL이 더 짧으면 그 TTL). `forward . /etc/resolv.conf`는 클러스터 밖 이름을 노드의 업스트림으로 넘깁니다.
- `loop`은 시작할 때 무작위 HINFO 질의로 포워딩 루프를 탐지해, 같은 질의를 두 번 넘게 보면 프로세스를 멈춥니다. `reload`는 Corefile 변경을 30초(±15초 지터)마다 감지해 무중단 재적용하고, `loadbalance`는 A·AAAA·MX 레코드 순서를 무작위로 섞습니다.

Corefile에 적은 순서는 실행 순서가 아닙니다. 실행 순서는 CoreDNS의 `plugin.cfg`로 고정되어 있고, 요청 경로에 해당하는 부분만 보면 `errors` → `log` → `loadbalance` → (`rewrite`·`autopath`) → `cache` → `hosts` → `kubernetes` → `forward` → 응답 순입니다. `cache`가 `kubernetes`와 `forward` **바깥**을 감싸므로 두 플러그인의 답이 모두 캐시됩니다.

```mermaid
flowchart TB
  Q["DNS 질의 :53"] --> ERR["errors · log"]
  ERR --> LB["loadbalance"]
  LB --> CACHE{"cache 적중?"}
  CACHE -->|"예"| ANS["응답 반환"]
  CACHE -->|"아니오"| K8S{"kubernetes 영역?<br/>cluster.local · in-addr.arpa"}
  K8S -->|"예"| KANS["Service · EndpointSlice 조회<br/>없으면 NXDOMAIN, fallthrough"]
  KANS --> ANS
  K8S -->|"아니오"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["업스트림 DNS"]
  UP --> ANS
```

### 4.2 기준 버전 — CoreDNS 1.15.0과 Kubernetes 1.38

| 구성요소 | 버전 | 날짜 | 이 글에서 중요한 점 |
|---|---|---|---|
| Kubernetes | `1.38` | `2026-12-16` | 애드온 매니페스트가 `coredns:v1.15.0`, `k8s-dns-node-cache:1.27.1` 고정 |
| CoreDNS | `1.15.0` | `2026-10-21` | Go 1.27.3. DoQ 업스트림, JSON 로그, SERVFAIL 캐싱, stale·panic 수정, CVE 7건 |
| 이전 CoreDNS | `1.14.7` | `2026-08-19` | Go 1.26.6. `az-pinned` 토폴로지 인지 Headless Service(#8388), stale `prefer_positive`(#8378), ACME DNS-01(#8310), HTTP/2 포워딩 |
| NodeLocal 이미지 | `1.27.1` | `2026-09-24` | 1.27.2 태그(09-30)는 아직 레지스트리 프로모션 전(5.4절) |

CoreDNS 1.15.0 릴리스 노트에서 이 글과 직접 닿는 변경은 다음과 같습니다.

- **DNS-over-QUIC 업스트림** — `forward`에 `quic://` 업스트림 추가(#8474). RFC 9250 프레이밍, 질의마다 양방향 스트림 하나, 연결 재사용. AXFR·IXFR은 `NOTIMP`로 거절합니다.
- **구조화 쿼리 로그** — `-log-format=json`으로 프로세스 전체를 JSON 로그로 전환(#8553). 쿼리 레코드에 `client_ip`, `qname`, `qtype`, `rcode`, 바이트 수, `duration_seconds`가 타입 있는 필드로 들어갑니다. 기본은 여전히 텍스트입니다.
- **업스트림 무응답 시 SERVFAIL 캐싱** — `forward`가 응답 없이 타임아웃하면 캐시에 아무것도 남지 않아 같은 질의가 올 때마다 업스트림 타임아웃을 다시 겪던 문제를, 기존 `servfail` TTL 안에서 SERVFAIL을 캐시하도록 수정(#8629).
- **cache·stale 안정화** — prefetch의 nil 포인터 panic(#8512), 질문 섹션이 없는 응답을 캐시하지 않음(#8467), 캐시 응답에 AA 플래그를 붙이지 않음(#8419), 시간 기반 stale 갱신 수정(#8587), `serve_stale verify`에 `VERIFY_TIMEOUT` 명시(#8579).
- **autopath·포워딩 수정** — autopath 검색 경로 순회 중 nil 포인터 panic(#8517), `forward`의 업스트림 호스트 이름을 절대 FQDN으로 처리해 검색 도메인 해석을 막음(#8563), 업스트림 UDP 소켓에 `IP_RECVERR` 설정(#8628), DoT 연결 수립에 재시도 제한(#8543).
- **kubernetes 플러그인** — 여러 IP를 가진 Pod 지원(#8635), metrics 문서의 존재하지 않는 `type` 레이블 제거(#8650).
- **보안** — Go 1.27.3 기반으로 CVE-2026-56865·56864·33818·97032·78659·97031·111943 등을 포함합니다.

클러스터마다 CoreDNS 버전이 다른 경우가 많으니 `coredns_build_info{goversion=…}`로 실제 버전을 먼저 확인하고, 위 보안 수정을 위해 1.15.0 이상으로 올리는 것을 권합니다.

### 4.3 `forward` 플러그인 — 업스트림 선택과 헬스체크

`forward FROM TO...`에서 `TO`는 최대 15개이고, 프로토콜 접두사 없이 쓰면 UDP, `tls://`는 DoT, `https://`는 DoH, `quic://`(1.15+)는 DoQ입니다. `/etc/resolv.conf` 같은 파일 경로를 주면 파일의 nameserver를 읽습니다. 주요 옵션은 이렇습니다.

| 옵션 | 기본 | 설명 |
|---|---|---|
| `policy` | `random` | `random`·`round_robin`·`sequential` |
| `health_check` | `0.5s` | 업스트림 장애 감지 후 이 주기로 `. IN NS` 질의(비네트워크 오류는 정상으로 간주). `max_fails`(기본 2) 이상 실패하면 다운 처리 |
| `max_concurrent` | 없음 | 동시 업스트림 질의 상한. 넘으면 `REFUSED` 반환(질의당 약 2KB 메모리) |
| `read_timeout` | `2s` | 업스트림 하나당 응답 대기 시간 |
| `expire` | `10s` | 유휴 연결 만료 |
| `prefer_udp` | 꺼짐 | 클라이언트가 TCP로 물어도 업스트림은 UDP 먼저(TC 비트면 TCP 재시도). `force_tcp`가 있으면 그쪽이 우선 |
| `next`, `failover` | 없음 | 특정 RCODE를 받으면 다음 플러그인/다음 업스트림으로 넘김. `NOERROR`는 `failover`에 못 씀 |
| `failfast_all_unhealthy_upstreams` | 꺼짐 | 모든 업스트림이 불건강하면 바로 `SERVFAIL` |

`forward . /etc/resolv.conf`를 그대로 쓰는 클러스터에서 자주 겪는 함정이 있습니다. 노드의 `/etc/resolv.conf`가 systemd-resolved의 `127.0.0.53`을 가리키면, CoreDNS는 그 주소로 질의를 보내고 그것은 다시 자기 자신에게 돌아옵니다. `loop` 플러그인이 시작 시 이를 감지해 프로세스를 멈추고, CoreDNS 파드는 `CrashLoopBackOff`에 빠집니다. 이때는 `forward . 10.x.x.x`처럼 실제 업스트림 IP를 쓰거나 kubelet의 `--resolv-conf`를 루프백이 없는 파일로 지정해야 합니다.

앞서 5장의 NodeLocal DNSCache가 클러스터 도메인 질의를 TCP(`force_tcp`)로 CoreDNS에 넘기면, CoreDNS가 받는 질의는 TCP입니다. `forward`에 `prefer_udp`를 적어 두면 CoreDNS의 업스트림 질의는 UDP로 나가고 응답이 클 때만 TCP로 재시도합니다.

### 4.4 `cache` 플러그인 — TTL, `serve_stale`, `servfail`

`cache 30`의 30은 "최대 30초"입니다. 레코드 TTL이 10초면 10초만 캐시되고, `cache 600`이어도 30초짜리 레코드를 600초로 늘이지 않습니다. 최소 캐시 시간은 기본 5초(`success`·`denial`의 `MINTTL`)입니다. 기본 캐시 크기는 캐시종류별로 256개 샤드 × 39개 = 9,984개(최소 1,024)이고, 가득 차면 TTL과 무관하게 무작위로 축출합니다.

| 지시어 | 하는 일 | 권장 |
|---|---|---|
| `cache 30` | 모든 답의 TTL 상한 | 기본 유지. 레코드 TTL이 더 짧으면 그쪽이 우선 |
| `success 9984 30` / `denial 9984 5` | 성공 응답 / NXDOMAIN·NODATA 캐시의 크기와 상한 | 기본값 |
| `prefetch 2 10s 10%` | 인기 이름(TTL 10% 이하로 남았고 10초 간격 2회 이상 질의)을 만료 전에 선반영 | QPS 높은 이름 |
| `serve_stale 1h immediate` | 업스트림 장애 중 만료된 답을 TTL 0으로 응답하고 뒤에서 갱신 | CoreDNS 앞단 장애 격리. `verify 100ms`처럼 검증 대기 시간을 줄 수도 있음 |
| `servfail 5s` | SERVFAIL 캐시 시간(기본 5초, 최대 5분, 0이면 끔) | 기본 유지. 1.15부터 업스트림 무응답으로 만들어진 SERVFAIL도 캐시됨 |
| `disable success\|denial [ZONES]` | 특정 영역의 캐시 끔 | 디버깅용 |
| `keepttl` | 남은 TTL 대신 원래 TTL을 그대로 응답 | 권한 서버가 아닌 이상 비권장(다운스트림이 오래된 답을 씀) |

`serve_stale`은 "CoreDNS가 업스트림을 못 잡을 때"를 위한 장치이지, 삭제된 파드 IP를 계속 주라는 뜻이 아닙니다. TTL 0으로 응답하므로 클라이언트는 다음 질의에서 다시 묻고, 그때마다 만료된 답이 같은 TTL 0으로 나옵니다. JVM처럼 주소를 따로 캐시하는 클라이언트의 TTL 설정(6장)과 함께 봐야 합니다.

### 4.5 프로덕션 Corefile 예시

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: coredns
  namespace: kube-system
data:
  Corefile: |
    .:53 {
        errors
        health {
            lameduck 5s
        }
        ready
        kubernetes cluster.local in-addr.arpa ip6.arpa {
            pods disabled
            fallthrough in-addr.arpa ip6.arpa
            ttl 30
        }
        prometheus :9153
        forward . /etc/resolv.conf {
            prefer_udp
            max_concurrent 1000
        }
        cache 30 {
            success 9984 30
            denial 9984 5
            prefetch 2 10s 10%
            serve_stale 1h immediate
            servfail 5s
        }
        loop
        reload
        loadbalance
    }
    corp.internal:53 {
        errors
        cache 30
        forward . 10.0.0.53 10.0.1.53
    }
```

- `pods disabled`는 Pod IP 기반 A 레코드(`1-2-3-4.ns.pod.cluster.local`)가 필요 없다는 뜻입니다. kube-dns 호환이나 SSL 인증서 용도로 필요하면 `pods insecure`(호환)나 `pods verified`(Pod 캐시 유지, 메모리 증가)를 씁니다.
- `ready`를 쓰면 Deployment의 readinessProbe를 `httpGet: /ready`(8181)로, livenessProbe를 `/health`(8080)로 거세요. `lameduck 5s`와 종료 순서는 [Graceful Shutdown 설계](/posts/graceful-shutdown-design/)와 함께 설계합니다.
- 서브도메인용 `corp.internal:53`처럼 별도 서버 블록을 두면 그 영역만 사내 DNS로 넘길 수 있습니다.
- 쿼리 로그가 필요하면 `log . { class error }`부터 시작하세요. `class denial`을 켜면 `ndots:5` 증폭 때문에 NXDOMAIN 로그가 수 배로 불어납니다. 1.15에서는 실행 인자 `-log-format=json`으로 필드화된 로그를 뽑을 수 있습니다.
- `autopath @kubernetes`는 요청을 보낸 파드의 IP로 검색 경로를 만들기 때문에 `pods verified`가 필요하고, CoreDNS가 클라이언트 IP를 봐야 합니다. NodeLocal DNSCache를 켜면 CoreDNS에 보이는 소스 IP가 node-local-dns 파드라 autopath는 동작하지 않습니다(대신 NodeLocal을 쓰는 것이 일반적입니다). Pod IP가 즉시 다른 네임스페이스 파드에 재할당되는 타이밍에는 엉뚱한 네임스페이스 검색 경로를 만들 수 있고, Windows 파드도 지원하지 않습니다.

### 4.6 관측성 — 어떤 메트릭을 봐야 하나

| 메트릭 | 레이블 | 보는 법 |
|---|---|---|
| `coredns_dns_requests_total` | `server` `zone` `view` `proto` `family` `type` | QPS, A·AAAA 비율, UDP·TCP 비율 |
| `coredns_dns_responses_total` | `rcode` `plugin` (+위 공통) | NXDOMAIN 비율(`ndots` 증폭), SERVFAIL, REFUSED(`max_concurrent`) |
| `coredns_dns_request_duration_seconds` | `server` `zone` `view` | p95·p99 지연(1.15에서 문서의 `type` 레이블 제거, #8650) |
| `coredns_cache_hits_total`, `coredns_cache_requests_total` | `type` `zones` | 히트율 = `hits_total / requests_total`. `coredns_cache_misses_total`은 deprecated |
| `coredns_cache_entries` | `type` | 9,984 상한 근접 여부 |
| `coredns_cache_served_stale_total` | `zones` | 업스트림 장애 중 stale 응답 수 |
| `coredns_proxy_healthcheck_failures_total` | `proxy_name` `to` `rcode` | 업스트림별 헬스 실패. `coredns_forward_healthcheck_failures_total`은 deprecated |
| `coredns_proxy_request_duration_seconds` | `proxy_name` `to` `rcode` | 업스트림별 지연 |
| `coredns_forward_healthcheck_broken_total` | — | 모든 업스트림 불건강(무작위 발송) |
| `coredns_kubernetes_dns_programming_duration_seconds` | `service_kind` | Service 생성→DNS 반영 SLI |
| `coredns_build_info` | `version` `revision` `goversion` | 클러스터별 CoreDNS 버전 드리프트 |

```promql
# rcode 분포
sum by (rcode) (rate(coredns_dns_responses_total[5m]))
# 캐시 히트율
sum(rate(coredns_cache_hits_total[5m]))
  / sum(rate(coredns_cache_requests_total[5m]))
# 업스트림별 지연 p95
histogram_quantile(0.95,
  sum by (le, to) (rate(coredns_proxy_request_duration_seconds_bucket{proxy_name="forward"}[5m])))
```

NXDOMAIN 비율이 갑자기 오르면 먼저 어떤 이름이 반복되는지 보고(로그), 새로 배포된 앱이 짧은 이름으로 외부 도메인을 부르고 있는지 확인합니다. `coredns_kubernetes_dns_programming_duration_seconds`는 쿠버네티스 SIG Scalability가 정의한 DNS 프로그래밍 지연 SLI로, Service·EndpointSlice 반영 지연 경보에 쓸 수 있습니다. 지표·로그 파이프라인과 SLO 알림 설계는 [구조화 로깅과 메트릭 설계](/posts/structured-logging-and-metrics-design/)·[SLO와 번 레이트 알림](/posts/slo-alerting-burn-rate-alertmanager-design/)에 이어 두었습니다.

## 5. NodeLocal DNSCache 아키텍처와 이관 현황

### 5.1 설계 — NOTRACK으로 DNAT를 건너뛰고 같은 노드에서 답한다

NodeLocal DNSCache(KEP-1024, v1.18부터 Stable)는 노드마다 DNS 캐시 에이전트를 DaemonSet으로 띄워, 파드의 DNS 질의가 다른 노드의 CoreDNS로 건너가지 않고 같은 노드에서 답을 받게 합니다. 동작 원리가 조금 독특합니다.

1. DaemonSet은 `hostNetwork: true`, `priorityClassName: system-node-critical`로 뜨고, 노드에 `nodelocaldns` 더미 인터페이스를 만들어 링크로컬 IP(보통 `169.254.20.10`, 권장 대역 `169.254.0.0/16` 또는 IPv6 `fd00::/8`)를 붙입니다. kube-proxy가 iptables 모드면 이 더미에 **kube-dns ClusterIP도 함께** 붙입니다.
2. node-cache가 iptables `raw` 테이블 PREROUTING/OUTPUT에 로컬 IP의 53번 포트로 가는(오는) 패킷을 `NOTRACK`으로 표시하고, filter 테이블 INPUT/OUTPUT에 `ACCEPT`를 넣습니다. NOTRACK이 붙은 패킷은 conntrack이 추적하지 않고, conntrack 없이는 NAT(DNAT)도 적용되지 않습니다. 그래서 kube-proxy의 ClusterIP DNAT 규칙을 **건너뛰고** 목적지가 ClusterIP 그대로 남습니다.
3. ClusterIP가 더미 인터페이스에 붙어 있어 커널은 그 주소를 로컬 목적지로 보고, ClusterIP:53에서 듣는 node-local-dns가 패킷을 받습니다. 파드는 `--cluster-dns`(ClusterIP)를 그대로 쓰면 되고, kube-proxy가 IPVS 모드일 때는 IPVS가 ClusterIP를 점유해 더미에 붙일 수 없으므로 node-local-dns는 링크로컬 IP만 듣고 kubelet의 `--cluster-dns`를 그 IP로 바꿔야 합니다.
4. 캐시에 없으면 클러스터 도메인(`cluster.local` 등) 질의는 **`kube-dns-upstream`**이라는 두 번째 Service(같은 CoreDNS 파드를 고름)의 ClusterIP로 `force_tcp`로 넘깁니다. 이 ClusterIP는 DNAT 대상이므로 kube-proxy가 실제 CoreDNS 파드 하나로 보내고, TCP라 연결이 닫히면 conntrack 엔트리도 바로 사라집니다.
5. 클러스터 밖 이름(`.` 블록)은 CoreDNS를 거치지 않고 노드의 업스트림(`__PILLAR__UPSTREAM__SERVERS__`)으로 바로 보냅니다.

```mermaid
flowchart TB
  POD["파드<br/>resolv.conf: kube-dns ClusterIP"] --> RAW["raw PREROUTING<br/>NOTRACK · NAT 생략"]
  RAW --> NL["node-local-dns DaemonSet<br/>169.254.20.10 · ClusterIP:53"]
  NL -->|"캐시 적중"| POD
  NL -->|"cluster.local 미스<br/>force_tcp"| UPSVC["kube-dns-upstream Service<br/>kube-proxy DNAT"]
  UPSVC --> CD["CoreDNS 1.15.0<br/>kubernetes 플러그인"]
  NL -->|"외부 도메인<br/>노드 업스트림으로 직행"| UP["노드 업스트림 DNS"]
```

이 구조의 결과를 정리하면 이렇습니다.

| 항목 | 기본(ClusterIP → CoreDNS) | NodeLocal DNSCache |
|---|---|---|
| 파드→DNS 홉 | DNAT 후 다른 노드 CoreDNS 가능 | 같은 노드 node-local-dns |
| conntrack | 파드마다 UDP 엔트리 30초 유지, 레이스 해소 비용 | 파드→캐시 홉은 NOTRACK(엔트리 없음). 캐시→CoreDNS는 TCP |
| 캐시 | CoreDNS 캐시 최대 30초 | 노드 캐시(성공 30초·실패 5초) + CoreDNS 캐시 |
| 외부 도메인 질의 | CoreDNS → 업스트림 | node-local-dns → 노드 업스트림(CoreDNS 우회) |
| API watch | CoreDNS가 Service·EndpointSlice 감시 | node-local-dns는 `kubernetes` 플러그인이 없어 **API를 감시하지 않음**(메모리가 클러스터 크기와 무관) |
| `autopath` | 사용 가능 | 사용 불가(클라이언트 IP가 node-local-dns로 보임) |
| 관측 | CoreDNS 메트릭 | 노드별 `:9253` 메트릭(외부 질의는 CoreDNS 메트릭에서 사라짐) |
| 운영 복잡도 | 낮음 | DaemonSet·더미 인터페이스·iptables·노드별 업그레이드 |

메모리는 노드별 캐시 크기가 좌우합니다. 기본 추천대로 9,984개가 가득 차면 대략 30MB이고, 동시 질의 수(`max_concurrent`)만큼 goroutine 메모리가 더 듭니다. 한도를 너무 낮게 잡아 `OOMKilled`가 나면 컨테이너가 남긴 iptables 규칙이 정리되지 않은 채 재시작을 기다리므로 그동안 그 노드의 DNS가 잠시 멈춥니다. 한도 없이 띄워 피크를 재고, 필요하면 VerticalPodAutoscaler recommender의 권장값을 쓰는 편이 안전합니다.

### 5.2 실제 매니페스트와 설치

쿠버네티스 1.38 애드온의 `nodelocaldns.yaml`이 쓰는 Corefile은 이렇습니다(자리표시자는 설치 시 치환).

```
__PILLAR__DNS__DOMAIN__:53 {
    errors
    cache {
        success 9984 30
        denial 9984 5
    }
    reload
    loop
    bind __PILLAR__LOCAL__DNS__ __PILLAR__DNS__SERVER__
    forward . __PILLAR__CLUSTER__DNS__ {
        force_tcp
    }
    prometheus :9253
    health __PILLAR__LOCAL__DNS__:8080
}
in-addr.arpa:53 { ... forward . __PILLAR__CLUSTER__DNS__ { force_tcp } ... }
ip6.arpa:53 { ... forward . __PILLAR__CLUSTER__DNS__ { force_tcp } ... }
.:53 {
    errors
    cache 30
    reload
    loop
    bind __PILLAR__LOCAL__DNS__ __PILLAR__DNS__SERVER__
    forward . __PILLAR__UPSTREAM__SERVERS__
    prometheus :9253
}
```

DaemonSet의 node-cache 컨테이너는 이 인자로 뜹니다.

```
args: ["-localip", "__PILLAR__LOCAL__DNS__,__PILLAR__DNS__SERVER__", "-conf", "/etc/Corefile", "-upstreamsvc", "kube-dns-upstream"]
image: registry.k8s.io/dns/k8s-dns-node-cache:1.27.1
```

설치 절차는 문서 그대로입니다. kube-proxy 모드에 따라 치환문이 다릅니다.

```bash
coredns=$(kubectl get svc kube-dns -n kube-system -o jsonpath='{.spec.clusterIP}')
localdns=169.254.20.10

# kube-proxy iptables 모드: ClusterIP를 그대로 둔다
sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/__PILLAR__DNS__SERVER__/$coredns/g" nodelocaldns.yaml

# kube-proxy IPVS 모드: ClusterIP 바인딩을 빼고, kubelet --cluster-dns=$localdns로 변경
# sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/,__PILLAR__DNS__SERVER__//g; s/__PILLAR__CLUSTER__DNS__/$coredns/g" nodelocaldns.yaml

kubectl apply -f nodelocaldns.yaml
```

확인은 이렇게 합니다.

```bash
kubectl -n kube-system get ds node-local-dns
kubectl -n kube-system rollout status ds/node-local-dns
# 노드에서: 더미 인터페이스와 NOTRACK 규칙
ip addr show nodelocaldns
iptables -t raw -S PREROUTING | grep 169.254.20.10
# 임시 파드에서 로컬 IP로 직접 질의
kubectl run tmp-dns --rm -it --restart=Never --image=busybox:1.36 -- \
  nslookup kubernetes.default.svc.cluster.local 169.254.20.10
```

NetworkPolicy로 DNS egress를 제한하는 클러스터라면 주의할 점이 있습니다. iptables 모드에서는 파드의 목적지 IP가 여전히 kube-dns ClusterIP라 기존 정책이 그대로 맞지만, IPVS 모드나 eBPF 기반 kube-proxy 대체(Cilium 등)로 `--cluster-dns`가 링크로컬 IP로 바뀌는 구성에서는 53번 포트에 링크로컬 IP 허용을 추가해야 합니다. Cilium의 DNS 프록시·L7 정책과의 조합은 [Kubernetes NetworkPolicy와 Cilium(eBPF) 실무 설계](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)에서 다뤘습니다.

### 5.3 장단점 — 언제 켜는가

- 켤 만한 신호: 노드당 DNS QPS가 높다, CoreDNS CPU·복제본이 계속 늘어난다, conntrack `early_drop`·테이블 사용률이 높다, DNS p99 꼬리 지연이 노드 간 이동과 상관있다, Windows가 아닌 리눅스 노드가 대부분이다.
- 켜기 전에 확인할 것: `autopath`를 쓰고 있지 않은가(같이 못 씀), CoreDNS 메트릭만으로 외부 질의를 보던 대시보드·알림이 있는가(외부 질의가 CoreDNS를 우회함), 노드별 메트릭 수집(`:9253`)이 준비됐는가, 노드 로그·iptables 관리 권한(NET_ADMIN)이 있는가.
- 업그레이드는 DaemonSet 이미지 교체로 합니다. 매니페스트의 `rollingUpdate.maxUnavailable`은 10%이므로 노드마다 순차적으로 재시작하며, 그 짧은 순간 DNS가 한 번 끊길 수 있습니다. 정상 종료 시 iptables 규칙 정리 순서는 1.26.8에서 고쳐졌습니다(아래).

### 5.4 이관 현황과 릴리스 — 태그 1.27.2, 프로모션은 1.27.1

이 프로젝트의 버전 상태는 2026년 말 기준으로 조금 헷갈립니다. 공식 저장소와 태그를 직접 확인한 결과는 이렇습니다.

| 버전 | 날짜 | 비고 |
|---|---|---|
| `1.26.8` | `2026-01-07` | `kubernetes/dns` 저장소의 마지막 태그. 정상 종료 시 iptables 규칙을 더미 인터페이스보다 먼저 제거하도록 순서를 고친 #690(2025-12-04 머지) 포함 |
| `1.27.0` | `2026-09-23` | `kubernetes-sigs/node-local-dns` 저장소(2026-04-13 생성)에서 첫 태그 |
| `1.27.1` | `2026-09-24` | **현재 레지스트리에 프로모션된 최신 이미지.** Kubernetes 1.38 애드온 매니페스트도 이 태그를 고정 |
| `1.27.2` | `2026-09-30` | 태그는 있으나 `registry.k8s.io/dns/k8s-dns-node-cache:1.27.2` 이미지는 아직 프로모션되지 않음 |

- 새 저장소에는 GitHub Release 오브젝트가 하나도 없어서, 버전 확인은 태그와 `kubernetes/k8s.io` 저장소의 `registry.k8s.io/images/k8s-staging-dns/images.yaml` 프로모션 목록으로 해야 합니다.
- 이슈 #67(2026-12-15, 열림)이 "1.27.2 이미지를 빌드·프로모션해 달라"고 요청 중이고, 본문에 따르면 프로모션 목록의 최신은 1.27.1이며 Trivy가 1.27.1 이미지(Debian 12.12 기반)에서 15건(High 14, Critical 1)을 보고합니다. 이슈 #68(2026-12-16)은 1.27.1에서 Critical 11건을 보고합니다. 모두 베이스 이미지 패키지 스캐너 결과입니다.
- 이슈 #45(2026-08-27)는 1.26.8의 High CVE 2건이 `master`에서는 이미 고쳐졌다고 설명합니다. CVE-2026-33186(gRPC-Go 권한 우회, CVSS 9.1, 이미지 grpc v1.77.0 → 수정 1.79.3, master 1.83.0)과 CVE-2025-68121(crypto/tls 세션 재개 버그, Go 1.25.5 → 1.25.7)입니다. DNS 캐시가 이 두 결함을 직접 쓰지는 않지만 스캐너가 막아 컴플라이언스 예외를 만들거나 직접 빌드하게 된다고 합니다.
- 이슈 #33 "Cutting new versions"(2026-07-03, 12-17 갱신)은 이관 뒤 1.26.8 이후 `master`에 29개 커밋이 쌓였는데 새 릴리스가 없다고 지적합니다. 듀얼스택 지원(#40) 등도 아직 열려 있습니다.

실무 결론은 이렇습니다. 지금은 **1.27.1**을 쓰고 #67의 프로모션을 추적합니다. 보안 스캔 때문에 1.27.2가 꼭 필요하면 태그 `1.27.2`에서 직접 이미지를 빌드해 사내 레지스트리에 두거나, 프로모션 뒤 같은 태그를 핀하는 편이 안전합니다. 태그만 올라가 있고 이미지가 없는 상태에서 매니페스트만 1.27.2로 바꾸면 `ImagePullBackOff`가 납니다.

## 6. JVM DNS 캐싱·Keep-Alive 함정과 실무 체크리스트 12항목

### 6.1 JVM은 DNS를 두 곳에 캐시한다

JVM(OpenJDK 25/26)에서는 이름 해석 결과가 두 계층에 남습니다.

1. **`InetAddress` 주소 캐시** — JVM 전체가 공유하는 캐시입니다. `HttpClient`, RestClient, JDBC 드라이버, gRPC-java처럼 `InetAddress`를 쓰는 모든 경로가 같은 캐시를 봅니다. 이 캐시는 **DNS 레코드의 TTL을 읽지 않습니다.** CoreDNS `ttl 30`이나 NodeLocal 캐시 30초와 무관하게 JVM 보안 프로퍼티가 정한 시간만큼 캐시합니다.
2. **HTTP 커넥션 풀의 Keep-Alive** — 한 번 연결한 TCP 커넥션은 풀에 남아 재사용됩니다. 커넥션은 연결할 때의 IP에 묶여 있으므로 DNS 캐시 TTL을 아무리 낮춰도, 새 연결을 맺기 전까지는 옛 파드 IP로 계속 갑니다.

| 보안 프로퍼티 | 기본값 | 의미 |
|---|---|---|
| `networkaddress.cache.ttl` | `30초` | 성공 조회 캐시. -1이면 영구, 0이면 캐시 안 함 |
| `networkaddress.cache.negative.ttl` | `10초` | 실패 조회 캐시. 0이면 끔 |
| `networkaddress.cache.stale.ttl` | `0` (미사용) | TTL이 지난 이름의 재조회가 실패했을 때 그 이름을 유지할 시간. `cache.ttl`보다 크면 `cache.ttl` 주기로 갱신을 시도 |

OpenJDK 코드의 `InetAddressCachePolicy.DEFAULT_POSITIVE`가 30이고, `$JAVA_HOME/conf/security/java.security`에는 `networkaddress.cache.negative.ttl=10`이 주석 없이 들어 있습니다. 기본값에 대한 흔한 오해가 있습니다. JDK 23 이하에서는 보안 관리자가 설치되어 있으면 `networkaddress.cache.ttl`이 사실상 영구(-1)였고, 보안 관리자가 없으면 30초였습니다. JDK 24에서 JEP 486으로 보안 관리자가 제거되면서(JDK-8338412) 기본 동작은 **30초 캐시**로 정리됐습니다. "JVM은 기본적으로 DNS를 영구 캐시한다"는 말은 옛 JDK·보안 관리자 환경에서 나온 것입니다. 어느 쪽이든 기본값에 기대지 말고 명시하는 편이 낫습니다.

### 6.2 어디에 어떻게 설정하나 — `-D`는 통하지 않는다

이 세 값은 시스템 프로퍼티가 아니라 **보안 프로퍼티**입니다. `-Dnetworkaddress.cache.ttl=5`도, `System.setProperty(...)`도 적용되지 않습니다. 데몬 스레드가 `InetAddress`를 한 번이라도 쓰면 정책이 고정되므로, 기동 직후의 `Security.setProperty()`도 순서를 지켜야 합니다.

1. **`java.security` 파일 (가장 확실)** — `$JAVA_HOME/conf/security/java.security`(Java 11+)에서 주석을 풀고 값을 적습니다. 컨테이너 이미지에서는 Dockerfile에서 패치하고 grep으로 검증합니다.

```dockerfile
RUN sed -i 's/^#*networkaddress.cache.ttl=.*/networkaddress.cache.ttl=15/' "$JAVA_HOME/conf/security/java.security" \
 && grep -q '^networkaddress.cache.ttl=15' "$JAVA_HOME/conf/security/java.security"
```

   이미지를 고치기 어려우면 `networkaddress.cache.ttl=15`만 적은 파일을 `-Djava.security.properties=/app/java.security`로 넘기세요. 기본 파일 뒤에 덧붙이므로 같은 키는 이 파일 값이 이깁니다(`==`를 쓰면 기본 파일을 통째로 대체).
2. **`Security.setProperty()` (코드)** — 네트워크·JMX·DNS를 만지는 어떤 코드보다 먼저 호출합니다. Spring Boot라면 `main`의 첫 줄입니다.

```java
public static void main(String[] args) {
    Security.setProperty("networkaddress.cache.ttl", "15");
    Security.setProperty("networkaddress.cache.negative.ttl", "5");
    SpringApplication.run(Application.class, args);
}
```

3. **JDK 내부 프로퍼티 폴백 (차선)** — 보안 프로퍼티가 비어 있을 때만 `sun.net.inetaddr.ttl`·`sun.net.inetaddr.negative.ttl` 시스템 프로퍼티가 읽힙니다. `-Dsun.net.inetaddr.ttl=15`처럼 쓸 수 있지만 JDK 내부 API라 공식 문서도 1·2번을 권합니다. 컨테이너 안에서 `grep networkaddress $JAVA_HOME/conf/security/java.security`와 기동 로그의 `Security.getProperty("networkaddress.cache.ttl")`로 실제 값을 남겨 두면 나중에 헷갈리지 않습니다.

### 6.3 어떤 값을 넣어야 하나

쿠버네티스의 TTL을 먼저 정리하면, `kubernetes` 플러그인 `ttl 30`, NodeLocal 캐시 성공 30초·실패 5초, 클라우드 로드밸런서 도메인은 보통 60초입니다. JVM 캐시는 이보다 길지 않게 두는 것이 원칙입니다.

| 상황 | `cache.ttl` 제안 | 이유 |
|---|---|---|
| Headless Service·파드 IP가 자주 바뀌는 클라이언트 | 5~15초 | 롤아웃·스케일 인 뒤 새 주소를 빨리 봄 |
| 일반 HTTP API·내부 서비스 | 15~30초 | 기본값(30초)을 명시적으로 고정. DNS QPS와 신선도 균형 |
| AWS SDK 등 클라우드 엔드포인트 | 5초(벤더 권장) | ALB·NLB IP 로테이션 반영 |
| DB 프록시·장애 조치 엔드포인트 | 5~15초 + 커넥션 최대 수명 | 새 엔드포인트로 새 연결을 맺어야 함(HikariCP `maxLifetime` 기본 30분과 함께) |

- `0`(캐시 안 함)은 피하세요. 커넥션을 맺을 때마다 libc 조회가 일어나고, 초당 연결이 많은 서비스에서는 CoreDNS QPS가 그대로 배로 늘어납니다.
- `negative.ttl` 기본 10초는 "서비스가 0에서 올라오거나 방금 배포돼 아직 DNS가 없을 때" 실패를 10초 더 붙듭니다. 짧은 복구가 중요하면 2~5초로 줄입니다.
- `stale.ttl`을 60~300초쯤 켜 두면 CoreDNS가 잠깐 실패해도 `UnknownHostException` 대신 옛 주소로 계속 시도합니다. 파드 IP 재할당이 잦으면 옛 IP로 가는 위험이 커지니 짧게만 두고, 기본(0)을 유지해도 괜찮습니다.

### 6.4 Keep-Alive 커넥션은 TTL을 무시한다 — Spring Boot #19376

Spring Boot 이슈 #19376은 "Aurora DB 엔드포인트 IP가 장애 조치로 바뀌었는데 앱이 옛 IP로 계속 접속한다"는 신고입니다. 메인테이너의 답은 "매번 새 연결을 맺지 않게 만들면 해결되지 않는다면 DNS 캐시 문제가 아니라, 유지된 keep-alive 연결이 닫히지 않아 옛 IP로 계속 보내는 것"이었습니다. 실제로 DNS TTL을 낮춰도 커넥션 풀이 살아 있으면 새 IP는 새 연결에만 쓰입니다. 반대로 새 연결을 강제하면 JVM `InetAddress` 캐시가 다음 병목이 됩니다. 두 겹을 같이 봐야 합니다.

| 클라이언트 | DNS 조회 경로 | 커넥션 수명 설정 |
|---|---|---|
| JDK `HttpClient` | `InetAddress` 캐시 | keep-alive 기본. 오래된 환경은 `Connection: close`로 우회하지만 비권장 |
| Apache HttpClient 5 (RestClient) | `SystemDefaultDnsResolver` → `InetAddress` 캐시 | `ConnectionConfig.custom().setTimeToLive(...).setIdleTimeout(...)`을 `PoolingHttpClientConnectionManagerBuilder.setDefaultConnectionConfig(...)`에 연결 |
| Reactor Netty (WebClient) | 기본은 `InetAddress`. Netty `DnsAddressResolverGroup`을 쓰면 레코드 TTL 인식 | `ConnectionProvider.builder().maxIdleTime(...).maxLifeTime(...).evictInBackground(...)` |
| gRPC-java | gRPC DNS 리졸버, 주기 재조회 | 채널 keepalive·`MAX_CONNECTION_AGE`·`MAX_CONNECTION_IDLE` |
| JDBC (HikariCP) | 드라이버가 `InetAddress` 사용 | `maximumPoolSize`·`maxLifetime`(기본 30분) |

```java
// Apache HttpClient 5
ConnectionConfig config = ConnectionConfig.custom()
        .setTimeToLive(TimeValue.ofMinutes(5))
        .setIdleTimeout(TimeValue.ofMinutes(1))
        .build();
PoolingHttpClientConnectionManager cm = PoolingHttpClientConnectionManagerBuilder.create()
        .setDefaultConnectionConfig(config)
        .build();

// Reactor Netty
ConnectionProvider provider = ConnectionProvider.builder("api")
        .maxConnections(200)
        .maxIdleTime(Duration.ofSeconds(30))
        .maxLifeTime(Duration.ofMinutes(5))
        .evictInBackground(Duration.ofMinutes(1))
        .build();
```

커넥션 최대 수명(`maxLifeTime`·`setTimeToLive`)은 "이 시간이 지나면 새 연결"이므로, 그 시점에 DNS도 다시 조회됩니다. 레코드 TTL(30초)과 JVM TTL(15초)을 합친 값보다 최대 수명을 조금 길게 잡고, `evictInBackground`나 `evictIdleConnections`로 유휴 커넥션을 적극적으로 정리하면 롤링 업데이트 뒤 새 파드로 트래픽이 옮겨갑니다. 타임아웃과 풀 사이징 수치는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 정리해 두었습니다.

### 6.5 확인과 진단

```bash
# 이미지 안 java.security 값
kubectl exec deploy/api -- sh -c 'grep -E "^networkaddress" "$JAVA_HOME/conf/security/java.security"'
# JVM이 실제로 읽은 값 (기동 시 로그 또는 jcmd)
jcmd <pid> VM.system_properties | grep -i inetaddr
# 같은 이름을 OS 리졸버로 (파드 안)
kubectl exec deploy/api -- getent hosts api.example.com
# 남아 있는 옛 연결 확인
ss -tnp | grep <서비스 포트>
```

JVM에서 `getent`는 새로 해석되는데 애플리케이션은 실패하거나 옛 IP로 간다면, `Security.getProperty("networkaddress.cache.ttl")` 값과 커넥션 풀 상태를 봅니다. 반대로 새 연결도 옛 IP로 간다면 JVM 캐시 설정이 `-D`로만 들어가 무시되고 있을 가능성이 큽니다.

### 6.6 실무 체크리스트 12항목

1. **파드의 `/etc/resolv.conf`를 직접 확인합니다.** `ndots:5`·`search` 목록과 길이를 적어 두고, kubelet이 검색 목록을 잘랐다면 `DNSConfigForming` 경고 이벤트를 봅니다.
2. **외부 호출에는 끝 점 FQDN 또는 `dnsConfig.options ndots: "2"`**를 적용합니다. `service.namespace` 축약 이름을 쓰는 팀은 `ndots: "1"`로 내리지 않습니다.
3. **`dnsConfig.searches`의 개수(32)와 전체 길이(2,048자)**를 확인합니다. 검색 목록 맨 앞에 `.`을 두는 방법은 K8s 1.34+에서 `dnsPolicy: None`과 함께 씁니다.
4. **Alpine/musl이면 256자 `search` 제한과 `single-request*`·`use-vc` 무시**를 기억하고, musl 1.2.4(Alpine 3.18) 이상을 씁니다. `ldd --version`으로 확인합니다.
5. **CoreDNS를 1.15.0 이상으로 올리고**, 노드 `/etc/resolv.conf`가 `127.0.0.53`을 가리키지 않게 합니다(`loop` 플러그인으로 인한 `CrashLoopBackOff` 방지).
6. **Corefile에 `ready`·`health lameduck 5s`·`cache`(`serve_stale`·`prefetch`·`servfail` 명시)·`forward`(`prefer_udp`·`max_concurrent`)·`loadbalance`·`loop`·`reload`**를 갖추고, `pods` 모드는 Pod 레코드가 필요 없으면 `disabled`로 둡니다.
7. **CoreDNS 메트릭을 대시보드·알림에 연결합니다.** RCODE 분포, 캐시 히트율(`hits_total / requests_total`), 업스트림 헬스 실패(`coredns_proxy_healthcheck_failures_total`), 업스트림 p95, `coredns_build_info` 버전 드리프트를 봅니다.
8. **노드에서 conntrack 카운터를 모니터링합니다.** 커널 5.10 이상이면 `clash_resolve`와 `insert_failed`를 구분해 읽고, `nf_conntrack_count/max`와 `early_drop`을 함께 봅니다.
9. **DNS QPS가 높은 노드에는 NodeLocal DNSCache 1.27.1을 배포하고**, 메모리 한도는 실측 뒤 잡습니다. `OOMKilled` 시 iptables 규칙이 남아 잠시 DNS가 끊기는 것을 압니다.
10. **NodeLocal DNSCache와 `autopath`를 함께 쓰지 않고**, kube-proxy 모드(iptables/IPVS)에 맞는 매니페스트와 `--cluster-dns`를 적용합니다. egress NetworkPolicy가 링크로컬 IP:53을 막지 않는지 확인합니다.
11. **JVM `networkaddress.cache.ttl`(기본 30초)을 `java.security` 파일 또는 기동 시 `Security.setProperty()`로 명시**하고, `-D`·`System.setProperty()`는 무효임을 압니다. `negative.ttl`(기본 10초)은 워크로드에 맞게 조정합니다.
12. **HTTP 클라이언트 커넥션 풀의 최대 수명·유휴 만료를 DNS TTL과 맞추고**, 롤링 업데이트·스케일 이벤트에서 새 파드로 트래픽이 실제로 옮겨가는지 확인합니다.

쿠버네티스 DNS는 Corefile 한 줄로 끝나는 주제가 아닙니다. 파드가 만드는 `resolv.conf`와 질의 수, 노드 커널의 conntrack, 컨테이너 libc, CoreDNS 플러그인과 캐시, 클러스터 밖의 JVM 캐시와 커넥션 풀까지 다섯 겹이 서로의 가정을 공유합니다. 위 12항목을 한 번 정리해 두면 다음 장애 때 "어느 겹이 어긋났는가"를 5분 안에 좁힐 수 있습니다.
