---
layout: post
title: "리눅스 TCP와 커널 네트워크 튜닝 실무 — somaxconn, TIME_WAIT, BBR, conntrack, K8s sysctl까지"
summary: "Linux 7.4와 Kubernetes 1.38 기준으로 SYN·Accept 큐와 somaxconn, TIME_WAIT·CLOSE_WAIT, BBRv1, nf_conntrack, 안전·위험 sysctl과 DefaultPodSysctls까지 실무 튜닝을 정리합니다."
image: /img/og/linux-tcp-kernel-tuning-production-design.png
image_alt: "리눅스 TCP와 커널 네트워크 튜닝 실무 — somaxconn, TIME_WAIT, BBR, conntrack, K8s sysctl까지"
category: 개발
lang: ko
ref: linux-tcp-kernel-tuning-production-design
---

<dl class="facts">
  <div><dt>Linux</dt><dd class="long">7.4</dd></div>
  <div><dt>somaxconn</dt><dd class="long">4096</dd></div>
  <div><dt>conntrack 상한</dt><dd class="long">1,048,576</dd></div>
  <div><dt>체크리스트</dt><dd class="long">12<small>항목</small></dd></div>
</dl>

"네트워크가 느리다"는 장애 티켓의 절반은 커널 파라미터 하나를 올리거나 내리는 일로 끝나지 않습니다. 실제로 현장에서 만나는 원인은 크게 네 갈래입니다. **연결을 받는 두 큐**(SYN 큐와 Accept 큐), **닫는 쪽의 상태와 임시 포트**(`TIME_WAIT`·`CLOSE_WAIT`), **방화벽의 연결 추적 표**(`nf_conntrack`), 그리고 **컨테이너에 그 값을 어떻게 넣느냐**(Kubernetes sysctl)입니다. 넷은 서로 얽혀 있어서, `somaxconn`만 올리면 앱의 `listen()` backlog가 발목을 잡고, `TIME_WAIT`을 줄이려고 `tcp_fin_timeout`을 건드리면 아무 일도 일어나지 않으며, BBR을 켰다고 BBRv3가 되는 것도 아닙니다.

기준은 **Linux 메인라인 7.4**(2026-12-20), 안정판 7.3.11(2026-12-23), 장기 지원 6.18.71(2026-12-23)과 **Kubernetes v1.38.0**(2026-12-16)입니다. 이 글은 커널 문서(`ip-sysctl`, `nf_conntrack-sysctl`)와 커널·Kubernetes·클라이언트 소스, 공식 문서를 대조해 다음 여섯 가지를 실무 순서대로 정리합니다.

1. 연결을 받는 두 큐 — SYN 큐, Accept 큐, `somaxconn`과 앱 backlog
2. `TIME_WAIT` vs `CLOSE_WAIT`, `tcp_tw_reuse`, 임시 포트 고갈
3. 혼잡 제어 — CUBIC vs BBR, 그리고 BBRv3의 현재 위치
4. 소켓 버퍼 — BDP 계산과 과도한 버퍼의 함정
5. `nf_conntrack` 고갈과 kube-proxy·DNS·eBPF
6. Kubernetes safe·unsafe sysctl — `somaxconn`이 아직 unsafe인 이유와 1.38 `DefaultPodSysctls`

## 1. 연결을 받는 두 큐 — SYN 큐, Accept 큐, `somaxconn`

### 1.1 3-way 핸드셰이크가 거치는 두 개의 큐

TCP 서버가 연결을 받을 때 커널은 큐 두 개를 씁니다. 클라이언트의 SYN이 도착하면 커널은 **SYN 큐**(request queue)에 `SYN_RECV` 상태의 요청 소켓을 만들고 SYN-ACK를 보냅니다. 클라이언트의 ACK가 돌아오면 그 소켓은 **Accept 큐**(incoming queue, 완료된 연결 큐)로 옮겨지고, 애플리케이션이 `accept()`를 호출할 때까지 기다립니다.

SYN 큐의 한도는 `net.ipv4.tcp_max_syn_backlog`이고, 커널 문서는 이 값을 **리스너당 한도**(per-listener)라고 명시합니다. 최소 128이고 머신 메모리에 비례해 늘어나며, `SYN_RECV` 요청 소켓 하나가 약 **304바이트**를 씁니다. SYN 큐가 가득 차면 `tcp_syncookies`(기본 **1**)가 켜져 있을 때 커널은 요청 소켓을 저장하는 대신 SYN-ACK에 쿠키를 실어 보내는 폴백으로 넘어갑니다. 다만 문서는 syncookies를 "합법적인 연결 폭주를 견디라고 쓰는 기능이 아니다"라고 못 박습니다. TCP 확장을 쓰지 못하게 되어 일부 서비스(SMTP 릴레이 등)가 오히려 나빠질 수 있기 때문입니다.

Accept 큐의 실제 한도는 **애플리케이션이 `listen()`에 넘긴 backlog와 `net.core.somaxconn` 중 작은 값**입니다. `listen(2)` 맨페이지는 "backlog가 `somaxconn`보다 크면 조용히 그 값으로 잘린다"고 적고 있습니다. `somaxconn`의 기본값은 **Linux 5.4부터 4096**, 그 이전에는 128이었습니다.

```mermaid
flowchart TB
  A["클라이언트 SYN 도착"] --> B{"SYN 큐 자리 있음?<br/>tcp_max_syn_backlog"}
  B -->|"있음"| C["SYN_RECV 등록<br/>약 304바이트"]
  B -->|"가득 참"| D["tcp_syncookies=1이면<br/>SYN-ACK에 쿠키 사용"]
  C --> E["SYN-ACK 전송"]
  D --> E
  E --> F["클라이언트 ACK 도착"]
  F --> G{"Accept 큐 자리 있음?<br/>min(앱 backlog, somaxconn)"}
  G -->|"있음"| H["ESTABLISHED로 이동<br/>accept() 대기"]
  G -->|"가득 참"| I{"tcp_abort_on_overflow"}
  I -->|"0 (기본)"| J["ACK 버림 · 클라이언트 재전송<br/>ListenOverflows 증가"]
  I -->|"1"| K["RST로 즉시 거절<br/>ListenDrops 증가"]
  H --> L["앱 accept()"]
  L --> M["recv · send 처리"]
```

| | SYN 큐 (request queue) | Accept 큐 (incoming queue) |
|---|---|---|
| 제어하는 값 | `net.ipv4.tcp_max_syn_backlog` | `min(listen backlog, net.core.somaxconn)` |
| 기본값 | 메모리 비례, 최소 128, 리스너당 | `somaxconn` 4096 (Linux 5.4+), 이전 128 |
| 소켓 상태 | `SYN_RECV` | `ESTABLISHED`, `accept()` 대기 |
| 메모리 | 요청 소켓 약 304바이트 | 소켓 버퍼 |
| 가득 찼을 때 | `tcp_syncookies=1`이면 쿠키 폴백, 0이면 드롭 | 기본(`tcp_abort_on_overflow=0`)은 ACK 드롭 후 클라이언트 재전송, 1이면 RST |
| 주로 보는 카운터 | `TcpExtTCPReqQFullDrop`, `TcpExtSyncookiesSent` | `TcpExtListenOverflows`, `TcpExtListenDrops` |

### 1.2 커널 한도만 올리면 소용없는 이유 — 앱의 `listen()` backlog

`somaxconn`을 65535로 올려 두고 애플리케이션은 기본값 그대로 두면 Accept 큐는 애플리케이션 값에서 막힙니다. 반대로 앱 backlog를 크게 줘도 `somaxconn`이 작으면 조용히 잘립니다. **둘 중 작은 값이 적용되므로 둘 다 봐야 합니다.** 주요 런타임과 서버의 기본값은 이렇습니다.

| 서버·런타임 | backlog 설정 | 기본값 |
|---|---|---|
| Nginx | `listen ... backlog=` | Linux 511 (그 외 플랫폼 -1) |
| Tomcat 11 | `acceptCount` (`server.tomcat.accept-count`) | 100 |
| Spring Boot·Tomcat | `maxConnections` (`server.tomcat.max-connections`) | 8192 |
| Netty 4.x | `ChannelOption.SO_BACKLOG` | `NetUtil.SOMAXCONN` — `/proc/sys/net/core/somaxconn`을 읽는다(5.4+에서 4096) |
| Java `ServerSocket` | 생성자 `backlog` | 50 (JDK가 1 미만을 50으로 바꿈) |
| Go `net.Listen` | 자동 | `/proc/sys/net/core/somaxconn`을 읽는다(실패 시 `syscall.SOMAXCONN` 128) |

Netty가 흔히 "200"이라고 알려진 것과 달리 Linux에서는 `NetUtil.SOMAXCONN`이 `/proc/sys/net/core/somaxconn` 파일을 직접 읽어 그 값을 쓴다는 점이 관찰 포인트입니다. 즉 커널 `somaxconn`을 키우면 Netty 서버의 backlog도 같이 커집니다. 반면 Tomcat은 `acceptCount` 100이 그대로 상한이 되기 쉬우므로, 고동시 접속 서비스라면 Spring Boot 설정에서 함께 올려야 합니다.

```properties
# Spring Boot — Tomcat
server.tomcat.threads.max=200
server.tomcat.max-connections=16384
server.tomcat.accept-count=4096
```

```nginx
server {
    # 한 listen의 backlog는 커널 somaxconn과 함께 적용된다
    listen 8080 backlog=8192;
}
```

```bash
# 커널 쪽 (예: /etc/sysctl.d/90-network.conf)
net.core.somaxconn = 8192
net.ipv4.tcp_max_syn_backlog = 8192
```

Accept 큐에 여유가 있어도 `accept()`를 빨리 못 하면 큐는 금세 찹니다. `max-connections`만 키우고 스레드·이벤트 루프가 느리면 큐에 쌓이는 속도가 빠지는 속도를 앞지릅니다. 연결 수용량은 결국 `accept()` 처리량과 한 세트입니다.

### 1.3 진단 — `ss -lnt`의 `Recv-Q`/`Send-Q`와 `nstat`

`ss -lnt`에서 **LISTEN 상태의 `Recv-Q`는 현재 Accept 큐에 쌓여 아직 `accept()`되지 않은 연결 수, `Send-Q`는 그 소켓에 적용된 최대 backlog**입니다. `Recv-Q`가 순간적으로 `Send-Q`에 닿아 있으면 정상 버스트일 수 있지만, 계속 근처에 머물면 Accept 큐 오버플로를 의심해야 합니다.

```bash
# 리스너별 큐 상태 — Recv-Q(대기 연결) / Send-Q(최대 backlog)
ss -lnt sport = :8080
ss -lnt | head

# Accept 큐 오버플로와 SYN 큐 오버플로 카운터
nstat -az | grep -E 'ListenOverflows|ListenDrops|TCPReqQFull|Syncookies'

# 관련 커널 값
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog \
       net.ipv4.tcp_syncookies net.ipv4.tcp_abort_on_overflow
```

`tcp_abort_on_overflow`의 기본값은 `0`(false)입니다. 커널 문서는 "버스트 때문에 오버플로가 났다면 이 상태에서 복구된다"며 "데몬을 더 빠르게 튜닝할 수 없다고 확신할 때만 켜라, 클라이언트에 해를 끼친다"고 경고합니다. `1`로 바꾸면 큐가 찬 순간 RST가 나가 클라이언트가 재시도 없이 바로 실패하므로, 장애 대응 중 임시방편으로 켜는 것은 피해야 합니다.

## 2. `TIME_WAIT`와 `CLOSE_WAIT`, 임시 포트 고갈

### 2.1 `TIME_WAIT`은 정상이다 — 2MSL 60초 고정

연결을 **먼저 닫은 쪽(active closer)** 은 마지막 ACK를 보낸 뒤 `TIME_WAIT` 상태에서 **2MSL** 동안 남습니다. 리눅스에서는 `TCP_TIMEWAIT_LEN`이 **60초**로 고정돼 있어 `TIME_WAIT`은 항상 60초 먼저 보낸 쪽에 남습니다. 마지막 ACK가 유실됐을 때 상대의 FIN 재전송에 다시 ACK를 보내 주고, 지연된 중복 세그먼트가 새 연결에 섞이지 않게 하는 정상 동작입니다.

`net.ipv4.tcp_fin_timeout`(기본 60초)을 `TIME_WAIT`을 줄이는 값으로 오해하는 경우가 많은데, 이 값은 **애플리케이션 참조가 끊긴 고아 소켓의 `FIN_WAIT_2` 타임아웃**입니다. `TIME_WAIT` 길이를 바꾸지 않습니다. 서버가 `Connection: close`로 응답하거나 유휴 연결을 서버 쪽에서 먼저 끊으면 그 서버 포트에 `TIME_WAIT`이 쌓이고, 클라이언트(또는 다른 서비스로 나가는 아웃바운드 연결)가 먼저 끊으면 임시 포트 범위에 `TIME_WAIT`이 쌓입니다.

### 2.2 `CLOSE_WAIT`은 소켓 누수 버그다

먼저 FIN을 **받은 쪽(passive closer)** 은 커널이 ACK를 보내고 소켓을 `CLOSE_WAIT`으로 둡니다. 여기서 `CLOSED`로 가려면 **애플리케이션이 `close()`를 호출**해야 합니다. 애플리케이션이 닫지 않으면 소켓은 그대로 남고, 이 상태는 **sysctl로 절대 해결되지 않습니다.** `tcp_fin_timeout`은 `FIN_WAIT_2`용이고 `CLOSE_WAIT`에는 손대지 않습니다.

원인은 대개 코드입니다. HTTP 클라이언트 응답 body·스트림을 닫지 않았거나, JDBC 커넥션을 풀에 반납하지 않았거나, Netty `Channel`·`ByteBuf`를 닫지 않았거나, gRPC 스트림을 취소하지 않은 경우입니다.

```bash
# CLOSE_WAIT 소켓과 소유 프로세스
ss -tanp state close-wait | head -20
ss -tanp state close-wait | wc -l

# TIME_WAIT 개수
ss -tan state time-wait | wc -l

# 프로세스별 소켓 수가 늘고 있나
ls /proc/<pid>/fd | wc -l
```

`CLOSE_WAIT`은 커넥션 풀·정상 종료 설계와 이어집니다. 정상 종료 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), 풀 크기·타임아웃 예산은 [타임아웃과 커넥션 풀 설계](/posts/timeout-and-connection-pool-design/)에서 더 다뤘습니다.

```mermaid
flowchart TB
  A["먼저 FIN을 보낸 쪽<br/>active closer"] --> B["FIN_WAIT_1 → FIN_WAIT_2<br/>→ TIME_WAIT"]
  B --> C["2MSL = 60초 고정<br/>TCP_TIMEWAIT_LEN"]
  C --> D["정상 동작 · 재사용은<br/>tcp_tw_reuse(기본 2)"]
  E["먼저 FIN을 받은 쪽<br/>passive closer"] --> F["CLOSE_WAIT"]
  F --> G{"앱이 close()를 불렀나"}
  G -->|"예"| H["LAST_ACK → CLOSED"]
  G -->|"아니오"| I["소켓 누수 · FD 고갈<br/>sysctl로 해결 불가"]
  I --> J["ss -tanp state close-wait<br/>코드에서 응답 · 자원 닫기"]
```

### 2.3 `tcp_tw_reuse`와 관련 sysctl의 실제 의미

| sysctl | 기본값 | 실제 의미 |
|---|---|---|
| `net.ipv4.tcp_tw_reuse` | **2** (loopback만) | `0` 끔, `1` 전역, `2` loopback 트래픽만. 아웃바운드(active open)에서 타임스탬프가 있을 때 `TIME_WAIT` 소켓을 새 연결에 재사용. **서버 인바운드 연결에는 효과가 없다** |
| `net.ipv4.tcp_tw_reuse_delay` | 1000 ms | `TIME_WAIT` 재사용까지의 지연. 실제 임계값은 `[N, N+1]` ms 범위 |
| `net.ipv4.tcp_fin_timeout` | 60초 | 고아 `FIN_WAIT_2` 타임아웃. `TIME_WAIT` 길이와 무관 |
| `net.ipv4.tcp_tw_recycle` | **제거됨** (Linux 4.12) | NAT 뒤 클라이언트의 타임스탬프 문제로 커널에서 삭제. 4.12 이상에는 아예 없다 |
| `net.ipv4.tcp_max_tw_buckets` | 메모리 비례 | 전체 `TIME_WAIT` 소켓 상한. DoS 방어용이므로 낮추지 말 것 |
| `net.ipv4.ip_local_port_range` | `32768 60999` (28,232개) | 아웃바운드 임시 포트 범위 |

`tcp_tw_reuse`의 기본값이 2라는 점이 실무에서 자주 놓치는 부분입니다. loopback 안에서만 동작하므로, **다른 호스트로 나가는 아웃바운드 연결이 임시 포트 고갈로 막히는 클라이언트**라면 `1`로 올려 효과를 볼 수 있습니다. 반대로 인바운드를 받는 서버라면 `tcp_tw_reuse`를 `1`로 바꿔도 서버의 `TIME_WAIT`은 그대로 남습니다. `tcp_tw_recycle`은 4.12에서 제거됐으니 옛 블로그를 보고 설정하지 마세요.

### 2.4 임시 포트 고갈 — `EADDRNOTAVAIL`

아웃바운드 연결은 `ip_local_port_range`의 임시 포트를 씁니다. 기본 범위는 `32768–60999`로 **28,232개**이고, 같은 원격지 `IP:포트`로 `TIME_WAIT` 60초를 견디며 새 연결을 만들 수 있는 속도는 `28,232 ÷ 60 ≈ 470 conn/s` 수준입니다. 이를 넘기면 `connect()`가 **`EADDRNOTAVAIL`**(`Cannot assign requested address`)로 실패합니다.

순서는 이렇게 잡습니다.

1. **커넥션 풀·HTTP keep-alive·HTTP/2 멀티플렉싱**으로 새 연결 자체를 줄입니다. 대부분의 답은 여기 있습니다.
2. 풀이 부족한 경우에만 `net.ipv4.ip_local_port_range`를 넓힙니다. 예: `10240 65535`. `ip_unprivileged_port_start`(기본 1024) 이상이어야 하고, `ip_local_reserved_ports`와 겹치지 않게 합니다(둘 다 safe sysctl입니다).
3. 정말로 아웃바운드 클라이언트이고 같은 원격지로 연결이 몰린다면에만 `net.ipv4.tcp_tw_reuse = 1`을 검토합니다.

## 3. 혼잡 제어 — CUBIC vs BBR, 그리고 BBRv3의 현재 위치

### 3.1 먼저 사실 확인 — BBRv3는 아직 메인라인에 없다

"BBRv3가 메인라인에 들어갔다"는 글이 최근에도 보이지만, 2026-12-20 기준 **Linux 메인라인 7.4의 `net/ipv4/tcp_bbr.c`는 여전히 BBRv1**입니다. 해당 파일에는 `BBR_VERSION`이 없고, `struct bbr`의 필드·상태(`PROBE_BW`, `PROBE_RTT`)와 `bbr_pacing_gain[]`·`bbr_cwnd_gain`은 BBRv1 코드이며, BBRv2/v3의 손실·ECN 반응 필드(`inflight_hi`, ECN alpha 등)나 v3 상수는 들어 있지 않습니다.

Google의 v3 코드는 `github.com/google/bbr`의 `v3` 브랜치와 릴리스 태그에 있습니다. 확인한 브랜치는 이렇습니다.

- `v3` — 최신 커밋 `90210de`, 2025-03-18
- `bbr-v3-2026-09-16-01` — 커밋 `6748597`, 2026-09-16, Linux 7.1-rc5 기반의 출시 브랜치
- `bbr-v3-upstream-prep-2024-02-19-01` — 2024년에 만든 업스트림 준비 브랜치, **병합되지 않음**

IETF CCWG의 `draft-ietf-ccwg-bbr-06`(2026-07, IETF 126 발표)은 BBRv3를 문서화하면서 "메인라인 Linux에 올릴 패치 시리즈를 준비 중"이라고 적고 있고, 상태는 Experimental 문서입니다. 정리하면 **배포판 커널에서 `bbr`을 켜면 그것은 BBRv1**이고, BBRv3는 별도 커널 빌드(`google/bbr`)나 QUIC 구현(Chrome quiche의 QUIC BBRv3, Meta MVFST의 bbr2 계열)에서 쓰는 코드입니다.

| | CUBIC | BBRv1 | BBRv3 |
|---|---|---|---|
| 혼잡 판단 | 패킷 손실(cwnd 감소) | 모델 기반 — 전달률(delivery rate)·최소 RTT로 BDP 추정 | 모델 기반 + 손실·ECN 반응 |
| 위치 | 메인라인, 대부분의 배포판 기본 | 메인라인 (`tcp_bbr`, `CONFIG_TCP_CONG_BBR`) | out-of-tree (`google/bbr` v3) |
| 큐 | 버퍼가 깊으면 bufferbloat | BDP를 경계로 inflight 제한 | 같은 철학에 손실 대응 보강 |
| 손실 반응 | 손실을 혼잡 신호로 보고 줄임 | 거의 쓰지 않음 | 제한적으로 반응 |

### 3.2 BBRv1을 켜는 법

```bash
# 1) 페이싱용 큐디스크. 커널 내장 기본은 pfifo_fast이고, 배포판이 보통 fq_codel로 바꿔 둔다
sysctl -w net.core.default_qdisc=fq

# 2) 새 연결의 혼잡 제어 (모듈: tcp_bbr)
sysctl -w net.ipv4.tcp_congestion_control=bbr

# 3) 확인
sysctl net.ipv4.tcp_available_congestion_control
sysctl net.ipv4.tcp_congestion_control
tc qdisc show dev eth0
ss -tin | grep -m1 -o 'bbr[^ ]*' | head
```

영구 적용은 `/etc/sysctl.d/90-bbr.conf`에 두 줄을 적습니다.

```ini
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
```

커널 문서는 `net.core.default_qdisc`의 커널 내장 기본값이 `pfifo_fast`이며, 설정 없이도 잘 동작하는 `fq_codel`·`fq` 같은 큐디스크를 쓰라고 안내합니다. BBR은 페이싱 속도로 송신 간격을 벌리므로 `fq`를 권장합니다. 그리고 `tcp_congestion_control`은 **새 연결**에만 적용됩니다. 커널 문서에 따르면 passive(accept된) 연결은 리스너 소켓의 혼잡 제어를 상속하므로, 이미 맺어진 커넥션은 재연결 전까지 CUBIC으로 남습니다.

### 3.3 BBR이 유리한 곳, CUBIC이 나은 곳

- **BBR이 유리한 환경**: RTT가 크거나 손실이 있는 경로(장거리 리전 간, 무선·모바일), 버퍼가 깊은 구간에서 큐 지연을 줄이고 싶을 때. CUBIC은 손실이 나면 cwnd를 크게 줄이므로 얕은 버퍼·랜덤 손실에서 처리량이 떨어집니다.
- **CUBIC을 유지할 만한 환경**: 같은 데이터센터 안의 짧은 RTT·얕은 버퍼, CUBIC 흐름이 대부분인 공유 병목. BBRv1은 손실을 거의 혼잡 신호로 쓰지 않아 CUBIC 흐름과 큐를 공유할 때 자기 몫 이상을 가져갈 수 있습니다. 서비스 트래픽이 섞이는 망이라면 한쪽으로 몰지 말고 트래픽을 나눠 A/B로 검증합니다.
- BBRv1은 최소 RTT를 다시 재기 위해 **10초마다 약 200ms 이상 `PROBE_RTT`** 로 들어가 inflight를 4패킷까지 떨어뜨립니다. 커널 소스 주석은 이 비용을 대략 2% 처리량 손실로 봅니다. 지연에 민감한 짧은 연결이 많으면 이 동작이 오히려 눈에 띌 수 있습니다.

`ss -ti`로 `cwnd`·`rtt`·재전송 지표를 보며 전후를 비교하고, 부하 테스트 도구([부하 테스트 실무 설계](/posts/load-testing-k6-gatling-design/))로 같은 조건에서 처리량과 꼬리 지연을 재는 편이 확실합니다. 메트릭 수집은 [구조화 로깅과 메트릭 설계](/posts/structured-logging-and-metrics-design/)와 연결됩니다.

### 3.4 소켓 버퍼 — BDP로 계산하고, 과도한 버퍼를 경계

버퍼 크기는 **BDP(Bandwidth-Delay Product) = 대역폭 × RTT**가 기준입니다.

- 1 Gbps × 50 ms = **6.25 MB**
- 10 Gbps × 20 ms = **25 MB**

한 흐름이 BDP만큼 inflight를 유지하려면 편도 버퍼가 최소 1×BDP, 페이싱과 버스트를 감안하면 2×BDP 정도가 필요합니다.

| sysctl | 기본값 | 비고 |
|---|---|---|
| `net.ipv4.tcp_rmem` | `4096` / `131072` / **131072–32MB** (RAM 비례) | 수신 자동 튜닝의 min·default·max |
| `net.ipv4.tcp_wmem` | `4096` / `16384` / **64KB–4MB** (RAM 비례) | 송신 자동 튜닝의 min·default·max |
| `net.core.rmem_max`·`wmem_max` | **212992** (~6.17) → **4194304** (6.18+) | `SO_RCVBUF`·`SO_SNDBUF` 상한. 커밋 `a6d4f25888b8`(2025-08-19)이 6.18에서 4 MiB로 올림 |
| `net.core.rmem_default`·`wmem_default` | 212992 | 6.18에서도 그대로 |
| `net.ipv4.tcp_moderate_rcvbuf` | 1 | 수신 버퍼 자동 튜닝. `SO_RCVBUF`를 직접 지정하면 그 소켓은 자동 튜닝이 꺼짐 |
| `net.ipv4.tcp_notsent_lowat` | `UINT_MAX` (0xFFFFFFFF) | 아직 안 보낸 바이트 상한. 지연 억제용 |
| `net.ipv4.tcp_slow_start_after_idle` | 1 | 유휴 후 cwnd를 다시 줄임(RFC 2861) |

자주 놓치는 변화가 `rmem_max`·`wmem_max`입니다. 6.17 이하에서는 기본이 212992바이트라 `setsockopt(SO_RCVBUF)`로 1MB를 요청해도 잘렸고, 6.18부터 기본 4MiB로 올라갔습니다. 반면 `tcp_rmem`·`tcp_wmem`의 max는 자동 튜닝의 상한이고, `SO_RCVBUF`·`SO_SNDBUF`로 직접 지정할 때는 `rmem_max`·`wmem_max`가 상한이 됩니다.

버퍼를 무작정 키우면 **bufferbloat**가 생깁니다. 큐가 길어져 처리량은 그대로인데 지연만 치솟습니다. 자동 튜닝을 끄지 말고 `tcp_rmem[2]`·`tcp_wmem[2]`를 2×BDP 수준으로 잡으며, 큐디스크는 `fq_codel`이나 `fq`를 씁니다. 확인은 `ss -tim`(메모리 사용)과 `ss -tin`(rtt·cwnd)입니다.

## 4. `nf_conntrack` 고갈과 kube-proxy

### 4.1 conntrack이 기억하는 것 — 방향 양쪽으로 두 줄

netfilter 연결 추적은 각 연결을 테이블에 기록하고, 커널 문서에 따르면 **원본 방향과 응답 방향 두 번** 저장됩니다. 기본 설정에서 테이블이 꽉 차면 평균 해시 체인 길이가 2가 된다는 뜻입니다. 테이블이 가득 차면 커널은 `nf_conntrack: table full, dropping packet` 메시지를 남기고 패킷을 버리며, 그 전에 `early_drop`으로 오래된 항목을 밀어내려 시도합니다.

- `net.netfilter.nf_conntrack_buckets` 기본값 = **전체 메모리 ÷ 16384**, 최소 1024·최대 262144
- `net.netfilter.nf_conntrack_max` 기본값 = **`nf_conntrack_buckets`와 같음** (커널 문서)
- `nf_conntrack_expect_max` 기본값 = `nf_conntrack_buckets / 64`

| conntrack 상태 | 기본 타임아웃 |
|---|---|
| TCP `ESTABLISHED` | 432000초 (5일) |
| TCP `TIME_WAIT` | 120초 |
| TCP `CLOSE_WAIT` | 60초 |
| TCP `FIN_WAIT` | 120초 |
| TCP `SYN_RECV` | 60초 |
| UDP (미응답) / UDP stream | 30초 / 120초 |
| ICMP / generic | 30초 / 600초 |

### 4.2 kube-proxy가 계산하는 `nf_conntrack_max`

Kubernetes의 kube-proxy는 시작할 때 `conntrack` 설정으로 `nf_conntrack_max`를 계산해 올립니다. 기본값은 `maxPerCore: 32768`, `min: 131072`입니다.

```mermaid
flowchart TB
  A["kube-proxy 시작"] --> B["노드 online CPU 수<br/>sysfs 기준"]
  B --> C["scaled = maxPerCore × CPU<br/>기본 32768 × CPU"]
  C --> D{"scaled > 1,048,576 ?"}
  D -->|"예"| E["scaled = 1,048,576<br/>PR #137002 · v1.36"]
  D -->|"아니오"| F["scaled 유지"]
  E --> G["max = max(min, scaled)<br/>min 기본 131072"]
  F --> G
  G --> H{"현재 nf_conntrack_max보다<br/>큰가"}
  H -->|"예"| I["nf_conntrack_max 설정"]
  H -->|"아니오"| J["그대로 둠"]
  I --> K{"hashsize < max / 4 ?"}
  K -->|"예"| L["hashsize = max / 4"]
  K -->|"아니오"| M["유지"]
  L --> N["적용 완료"]
  M --> N
  J --> N
```

여기서 실무적으로 중요한 다섯 가지가 있습니다.

1. **상한 1,048,576은 v1.36부터.** PR #137002(2026-03-17 병합)가 고코어 노드(예: 512코어면 32768 × 512 = 16,777,216)에서 메모리가 과도하게 잡히던 문제를 막기 위해 `maxPerCore × CPU` 계산값에만 상한을 걸었습니다. 이 PR은 **v1.36.0** 릴리스 노트에 들어갔습니다.
2. **상한은 자동 계산값에만 적용됩니다.** `min`을 명시적으로 1,048,576보다 크게 주면 그대로 이깁니다. 다만 `maxPerCore: 0`이면 아예 손대지 않고 `min`도 무시합니다.
3. **해시 크기 자동 조정.** `hashsize`가 `max / 4`보다 작으면 kube-proxy가 `hashsize`를 `max / 4`로 올립니다.
4. **CPU 수는 sysfs의 노드 online CPU 기준.** `runtime.NumCPU()`는 static CPU 정책의 cpuset을 따라 실제보다 작게 셀 수 있어, kube-proxy는 `cpuset.NumCPU()`(sysfs)를 씁니다.
5. **내려가지는 않습니다.** 현재 `nf_conntrack_max`가 kube-proxy가 원하는 값보다 크면 그대로 둡니다(v1.36.8의 #142199 회귀 수정).

타임아웃도 함께 만집니다. kube-proxy 기본값은 TCP `ESTABLISHED` **24시간**, TCP `CLOSE_WAIT` **1시간**입니다. `CLOSE_WAIT`을 커널 기본 60초가 아니라 1시간으로 두는 이유는, SNAT된 연결에서 `CLOSE_WAIT` 항목이 먼저 만료되면 로컬 FIN이 제대로 변환되지 않아 상대에게 닿지 않는 문제(#32551) 때문입니다.

```yaml
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
conntrack:
  maxPerCore: 32768
  min: 131072
  tcpEstablishedTimeout: 24h
  tcpCloseWaitTimeout: 1h
```

### 4.3 UDP DNS 압박과 NodeLocal DNSCache

conntrack은 TCP만의 문제가 아닙니다. Pod의 DNS 질의 하나가 UDP conntrack 항목 하나(30초, stream으로 보이면 120초)를 만들기 때문에, 질의가 많은 클러스터에서는 CoreDNS로 가는 UDP 트래픽이 테이블을 채웁니다. NodeLocal DNSCache는 Pod→로컬 DNS 캐시 구간에 `NOTRACK`을 걸어 이 항목을 만들지 않고, DNS 질의 부하를 노드 안에서 흡수합니다. DNS 질의 경로·`ndots:5`·UDP conntrack 레이스는 [쿠버네티스 DNS와 CoreDNS 실무 설계](/posts/kubernetes-dns-coredns-nodelocal-design/)에서 자세히 다뤘습니다.

### 4.4 eBPF(kube-proxy replacement)와의 차이

Cilium처럼 eBPF로 kube-proxy를 대체하면 Service DNAT와 연결 추적을 `cilium_ct_*` 같은 BPF 맵에 기록하고, Service 트래픽이 `nf_conntrack` 테이블을 거치지 않습니다. 노드의 `nf_conntrack` 고갈이 Service 트래픽의 병목이 되지 않는 것입니다. 다만 호스트 방화벽이나 다른 netfilter 룰이 남아 있으면 그쪽은 여전히 conntrack을 씁니다. Cilium의 데이터패스·정책 설계는 [Kubernetes NetworkPolicy와 Cilium 실무 설계](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)에서 이어집니다.

### 4.5 관측 — node_exporter와 명령

Prometheus node_exporter의 conntrack 수집기는 `node_nf_conntrack_entries`, `node_nf_conntrack_entries_limit`과 상태별 `node_nf_conntrack_stat_found`, `_invalid`, `_ignore`, `_insert`, `_insert_failed`, `_drop`, `_early_drop`, `_search_restart`를 내보냅니다.

```bash
conntrack -C                       # 현재 항목 수
conntrack -S                       # early_drop · insert_failed · drop 등 통계
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max \
       net.netfilter.nf_conntrack_buckets
dmesg -T | grep -i nf_conntrack    # table full 메시지
```

경보는 `entries / limit`이 80%를 넘거나 `early_drop`·`insert_failed`가 증가할 때 거는 편이 좋습니다. `search_restart`가 꾸준히 높으면 해시 체인이 길어져 조회가 느려지고 있다는 신호입니다.

## 5. Kubernetes safe·unsafe sysctl — `somaxconn`이 아직 unsafe인 이유와 1.38 `DefaultPodSysctls`

### 5.1 safe의 기준과 1.38까지의 safe 목록

Kubernetes 문서의 정의는 이렇습니다. **safe sysctl**은 이름공간화(namespaced)되어 있고, 한 Pod에 설정해도 다른 Pod에 영향을 주지 않으며, 노드의 건강을 해치지 않고, Pod의 리소스 한도 밖에서 CPU·메모리를 얻을 수 없어야 합니다. 대부분의 namespaced sysctl은 이 기준을 통과하지 못합니다.

| safe sysctl | 도입 | 커널 조건 |
|---|---|---|
| `kernel.shm_rmid_forced` | 초기부터 | — |
| `net.ipv4.ip_local_port_range` | 초기부터 | — |
| `net.ipv4.tcp_syncookies` | 초기부터 | 4.5 이하는 namespaced 아님 |
| `net.ipv4.ping_group_range` | 1.18 | — |
| `net.ipv4.ip_unprivileged_port_start` | 1.22 | — |
| `net.ipv4.ip_local_reserved_ports` | 1.27 | 3.16+ |
| `net.ipv4.tcp_keepalive_time`·`_intvl`·`_probes` | 1.29 | 4.5+ |
| `net.ipv4.tcp_fin_timeout` | 1.29 | 4.6+ |
| `net.ipv4.tcp_rmem`·`tcp_wmem` | **1.32** | 4.15+ |
| `net.ipv4.tcp_slow_start_after_idle`·`tcp_notsent_lowat` | **1.37** | 4.15+ / 4.6+ |

예외가 둘 있습니다. `net.*` sysctl은 **`hostNetwork: true` Pod에서 허용되지 않습니다**. 또 `tcp_syncookies`는 커널 4.5 이하에서 namespaced가 아닙니다. 이 목록 밖의 unsafe sysctl은 기본 비활성이고, 노드별로 kubelet `--allowed-unsafe-sysctls='net.core.somaxconn'`처럼 허용해야 합니다. 허용되지 않은 노드에서 그 Pod는 스케줄은 되지만 기동에 실패합니다. 문서는 unsafe sysctl을 쓰는 노드에 taint를 걸고 toleration으로 해당 Pod만 보내도록 권합니다. 이름공간이 없는 노드 레벨 sysctl(예: `net.netfilter.*`)은 privileged DaemonSet이나 노드 부팅 설정으로 넣습니다.

### 5.2 왜 `net.core.somaxconn`은 아직 unsafe인가

`net.core.somaxconn`은 namespaced sysctl이지만 safe 목록에는 아직 없습니다(이슈 `kubernetes/kubernetes#134194`, 2025-09-22 생성, 2026-09-17 갱신, **open**). 처음 나온 우려는 "커널 메모리 고갈 통로가 될 수 있다"는 것이었고, cgroup v2가 모든 커널 메모리를 계정하므로 Pod의 memcg에 과금되면 safe로 볼 수 있다는 논의가 이어졌습니다. 그런데 2026-09-15 공유된 실험이 그 가정을 깼습니다.

- 환경: Ubuntu 24.04, Linux 6.8.0-53, Kubernetes 1.35.0, cgroup v2
- Pod 메모리 한도 512 MiB, 그 Pod의 netns에 `somaxconn`과 `listen()` backlog를 65535로 설정
- 다른 노드에서 TCP 256개를 맺고 연결당 64 KiB(합계 16 MiB)를 전송
- `accept()`를 지연한 상태(대기 연결 256개, 수신 큐 데이터 16 MiB): 컨테이너 `memory.current` 8.49 MiB, `memory.stat`의 `sock` **0**
- 이후 `accept()`만 하고 데이터를 읽지 않은 상태: `memory.current` 33.82 MiB, `sock` **25 MiB**

데이터는 이미 서버의 수신 큐에 있었는데도 **`accept()`를 호출하기 전까지 Pod memcg에 과금되지 않았습니다.** 업스트림 Linux v7.2 메커니즘도 같습니다. `sk_clone()`이 새 소켓의 `sk_memcg`를 `NULL`로 두고("`sk->sk_memcg`는 `accept()` 시점에 채워진다"), `__inet_accept()`가 `mem_cgroup_sk_alloc()`과 `__sk_charge()`로 그제야 소켓을 memcg에 묶고 기존 메모리 사용량을 과금합니다. 그래서 2026-09-17 기준으로는 **cgroup v2만으로는 safe를 정당화할 수 없다**는 결론이며, `somaxconn`은 여전히 `--allowed-unsafe-sysctls`가 필요합니다. 값 자체를 Pod에 넣으려면 5.4의 `DefaultPodSysctls`가 현실적인 우회로입니다.

### 5.3 Kubernetes 1.38의 `DefaultPodSysctls` (Beta, 기본 활성)

v1.38 문서에는 **"Setting Sysctls for All Pods — Beta since Kubernetes v1.38; enabled by default"** 항목이 새로 들어왔습니다(KEP-5996, 1.37 Alpha, 1.38 Beta, 기능 게이트 `DefaultPodSysctls` 기본 `true`). 노드 관리자가 KubeletConfiguration의 `defaultPodSysctls` 맵에 값을 적으면 kubelet이 모든 Pod(정적 Pod 포함)의 샌드박스를 만들 때 그 sysctl을 적용합니다.

- 대상: `kernel.shm*`, `kernel.msg*`, `kernel.sem`, `kernel.domainname`, `fs.mqueue.*`, `net.*`, `user.*` 같은 **namespaced sysctl 전체** — safe와 unsafe를 가리지 않습니다.
- 노드 관리자가 kubelet에 직접 설정하므로 **`allowedUnsafeSysctls`에 넣을 필요가 없습니다.**
- Pod의 `spec.securityContext.sysctls`가 **키 단위로 우선**합니다. Pod가 어떤 키를 덮어쓰면 그 키만 이기고 나머지 기본값은 그대로 적용됩니다.
- 호스트 네임스페이스를 공유하면 그 계열은 건너뜁니다. `hostNetwork: true`면 `net.*`과 `kernel.domainname`, `hostIPC: true`면 IPC 계열, `hostUsers: true` 또는 미설정이면 `user.*`가 빠집니다.
- 변경은 **새로 만드는 Pod에만** 적용됩니다. 기존 Pod는 재생성해야 반영됩니다.
- 검증: namespaced가 아니거나 이름이 잘못됐거나 중복 키가 있으면 kubelet이 시작하지 않습니다. 해당 커널에서 unnamespaced인 `net.*`를 적으면 샌드박스 생성이 실패(`FailedCreatePodSandBox`)하고 Pod가 영원히 재시도합니다.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
featureGates:
  DefaultPodSysctls: true
defaultPodSysctls:
  net.core.somaxconn: "8192"
  net.ipv4.tcp_rmem: "4096 131072 16777216"
  net.ipv4.tcp_wmem: "4096 65536 16777216"
  net.ipv4.tcp_slow_start_after_idle: "0"
```

이 설정은 노드의 모든 Pod에 일괄 적용되므로, 한 노드 그룹 전체를 고성능 네트워킹용으로 쓰는 경우에 어울립니다. Pod마다 다른 값이 필요하면 Pod의 `securityContext.sysctls`로 덮어씁니다. `somaxconn`을 Pod 스펙에 직접 적어야 한다면 그때는 여전히 노드 kubelet에 `--allowed-unsafe-sysctls=net.core.somaxconn`이 있어야 합니다.

```mermaid
flowchart TB
  A["Pod에서 sysctl을 설정"] --> B{"namespaced net.* 인가<br/>hostNetwork는 아닌가"}
  B -->|"아니오"| C["노드 레벨 설정<br/>DaemonSet · 부팅 설정"]
  B -->|"예"| D{"safe 목록에 있나"}
  D -->|"예"| E["securityContext.sysctls<br/>그대로 허용"]
  D -->|"아니오"| F{"클러스터가 1.38+<br/>DefaultPodSysctls를 쓰나"}
  F -->|"예"| G["KubeletConfiguration<br/>defaultPodSysctls에 적기<br/>allowedUnsafeSysctls 불필요"]
  F -->|"아니오"| H["kubelet --allowed-unsafe-sysctls<br/>노드별 허용"]
  H --> I["허용 안 된 노드에서는<br/>Pod 기동 실패"]
```

## 6. 진단 명령, `SO_REUSEPORT`, 증상별 트러블슈팅, 체크리스트 12항목

### 6.1 진단 명령 치트시트

| 목적 | 명령 |
|---|---|
| 리스너 큐 상태 | `ss -lnt` (Recv-Q 대기 연결, Send-Q 최대 backlog) |
| 소켓 상태 요약 | `ss -s` |
| TIME_WAIT 개수 | `ss -tan state time-wait \| wc -l` |
| CLOSE_WAIT 범인 | `ss -tanp state close-wait` |
| TCP 내부 지표 | `ss -tin` (cwnd·rtt·혼잡 제어) |
| 누적 카운터 | `nstat -az` |
| conntrack 개수·통계 | `conntrack -C`, `conntrack -S` |
| conntrack sysctl | `sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_buckets` |
| 커널 로그 | `dmesg -T \| grep -iE 'nf_conntrack\|listen'` |
| 혼잡 제어 확인 | `sysctl net.ipv4.tcp_congestion_control net.ipv4.tcp_available_congestion_control` |
| 큐디스크·페이싱 | `tc qdisc show dev eth0` |
| NIC 드롭 | `ethtool -S eth0 \| grep -i drop` |
| 임시 포트 범위 | `sysctl net.ipv4.ip_local_port_range` |
| 소켓 버퍼 | `sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.rmem_max net.core.wmem_max` |

### 6.2 `SO_REUSEPORT` — 리스너를 여러 소켓으로 나누기

`SO_REUSEPORT`를 쓰면 여러 소켓이 같은 `IP:포트`에 바인드하고 커널이 4-튜플 해시로 연결을 나눠 줍니다. 소켓마다 **자체 Accept 큐**가 생기므로 워커 프로세스·이벤트 루프별로 큐를 나눌 수 있고, 하나의 accept 락 경합도 줄어듭니다. Nginx는 `listen 8080 reuseport;`로, Netty는 epoll 채널의 `SO_REUSEPORT` 옵션으로 켭니다.

- 큐를 나눠 줄 뿐 `accept()`가 느린 문제를 해결하지는 않습니다. `somaxconn`·앱 backlog는 그대로 필요합니다.
- 이미 맺어진 keep-alive 연결은 그 소켓에 남으므로, 워커를 재시작하면 연결이 몰린 소켓이 하나 생길 수 있습니다.
- `SO_REUSEPORT`가 없는 구형 커널·환경도 있으니 운영 커널에서 확인합니다.

### 6.3 증상별 트러블슈팅

| 증상 | 우선 확인 | 흔한 원인 | 처방 |
|---|---|---|---|
| 간헐적 타임아웃·연결 리셋 | `ss -lnt` Recv-Q≈Send-Q, `nstat -az \| grep Listen` | Accept 큐 오버플로 — 앱 backlog가 작거나 `accept()`가 느림 | 앱 backlog와 `somaxconn` 둘 다 올림, 스레드·CPU 확인, `tcp_abort_on_overflow`는 0 유지 |
| `SyncookiesSent`·`TCPReqQFull` 증가 | `nstat -az \| grep -E 'Syncookies\|TCPReqQFull'` | `tcp_max_syn_backlog`가 작거나 SYN 폭주 | backlog 상향, 방화벽·레이트리밋 |
| `CLOSE_WAIT` 누적·FD 고갈 | `ss -tanp state close-wait` | 앱이 `close()`를 안 부름(응답 body 미닫음 등) | 코드 수정 — sysctl로 해결되지 않음 |
| `TIME_WAIT`이 수만 개 | `ss -tan state time-wait \| wc -l` | 활성 종료자(서버 또는 클라이언트)의 정상 상태 | 정상 동작. 풀링·keep-alive, 아웃바운드라면 `tcp_tw_reuse=1` 검토 |
| `connect()`가 `EADDRNOTAVAIL` | `ip_local_port_range`, `ss -tan state time-wait` | 임시 포트 고갈 | 커넥션 풀·keep-alive, 포트 범위 확대, 아웃바운드 `tcp_tw_reuse` |
| `nf_conntrack: table full` | `conntrack -C`, `conntrack -S`, `dmesg` | 테이블 한도 작음, UDP DNS 폭주, 노드에 워크로드 과다 | kube-proxy `min`·`maxPerCore` 상향, NodeLocal DNSCache, eBPF CT |
| 장거리·무선에서 처리량이 안 나옴 | `ss -ti`의 rtt·cwnd, `sysctl tcp_congestion_control` | CUBIC + 손실·큰 BDP | `fq`+BBR 검토, `tcp_rmem`·`tcp_wmem`를 2×BDP로 |
| 지연만 치솟음(bufferbloat) | `tc qdisc show`, `ss -tim` | 버퍼 과다, `fq_codel` 없음 | `tcp_rmem[2]` 조정, `fq_codel`·`fq` |
| Pod에 sysctl이 적용 안 됨 | `kubectl describe pod` 이벤트 | unsafe sysctl 미허용, `hostNetwork`, unnamespaced 키 | safe 목록 확인, 1.38 `DefaultPodSysctls` 또는 `--allowed-unsafe-sysctls` |

### 6.4 실무 체크리스트 12항목

- [ ] `ss -lnt`로 리스너별 `Recv-Q`/`Send-Q` 기준선을 기록하고, **앱 backlog와 `somaxconn`을 함께** 본다.
- [ ] 서버별 listen backlog 기본값을 안다 — Nginx 511, Tomcat `accept-count` 100, Netty·Go는 `somaxconn`을 읽음, Java `ServerSocket` 50.
- [ ] `tcp_abort_on_overflow`는 기본 0으로 둔다. 버스트는 큐·스레드·CPU 튜닝으로 흡수한다.
- [ ] `tcp_syncookies=1`(기본)을 유지하고, SYN 큐 오버플로는 `TcpExtTCPReqQFullDrop`·`SyncookiesSent`로 관찰한다.
- [ ] `CLOSE_WAIT`은 sysctl이 아니라 코드·커넥션 풀 문제로 다룬다. `ss -tanp state close-wait`로 범인 프로세스를 찾는다.
- [ ] `TIME_WAIT`은 2MSL 60초 고정이고 `tcp_fin_timeout`이 줄이지 못한다는 점을 공유한다. `tcp_tw_reuse` 기본은 2(loopback만), `tcp_tw_recycle`은 4.12에서 제거됐다.
- [ ] 아웃바운드 임시 포트를 QPS로 계산한다 — 28,232개 ÷ 60초 ≈ 원격지당 470 conn/s. 커넥션 풀·keep-alive·HTTP/2가 먼저다.
- [ ] 혼잡 제어는 `sysctl`·`ss -ti`·`tc qdisc show`로 확인한다. 메인라인의 `bbr`은 BBRv1이고 BBRv3는 out-of-tree(`google/bbr`)다.
- [ ] `fq`+BBR과 `tcp_rmem`·`tcp_wmem`의 2×BDP를 검토하되, 과도한 버퍼로 bufferbloat를 만들지 않는다. 6.18+의 `rmem_max`·`wmem_max` 기본 4 MiB 변경을 기억한다.
- [ ] conntrack은 `entries / limit`, `early_drop`, `insert_failed`를 모니터링하고, `max(min, min(maxPerCore × CPU, 1,048,576))`와 `hashsize ≥ max/4`를 이해한다.
- [ ] Pod sysctl은 safe 목록(1.32 `tcp_rmem`·`tcp_wmem`, 1.37 `tcp_slow_start_after_idle`·`tcp_notsent_lowat`) 안에서 쓰고, `somaxconn`이 아직 unsafe(이슈 #134194)임을 안다.
- [ ] 1.38 `DefaultPodSysctls`(Beta, 기본 on)로 노드 기본값을 정할 때는 namespaced 여부·hostNetwork 스킵·신규 Pod에만 적용되는 점을 확인하고, 기존 Pod는 재생성해 반영한다.

---

커널 네트워크 튜닝은 "값 하나를 크게" 하는 일이 아니라 **어느 큐에서 무엇이 막혔는지 증상으로 좁히는 일**입니다. 연결이 간헐적으로 끊기면 `ss -lnt`의 Accept 큐와 앱 backlog를, 소켓이 쌓이면 `CLOSE_WAIT`과 `TIME_WAIT`을 구분하고, 패킷이 버려지면 `nf_conntrack`과 NIC 드롭을 봅니다. 컨테이너에서는 그 값을 Pod에 넣을 수 있는지(safe·unsafe), 아니면 노드 kubelet의 `DefaultPodSysctls`로 내려야 하는지를 1.38 기준으로 판단하면 됩니다. 리버스 프록시의 연결 유지 기본값과 타임아웃은 [Nginx·Envoy 리버스 프록시 실무 설계](/posts/nginx-envoy-reverse-proxy-http3-design/), 컨테이너 네트워크 정책은 [Kubernetes NetworkPolicy와 Cilium 실무 설계](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)에서 이어집니다.
