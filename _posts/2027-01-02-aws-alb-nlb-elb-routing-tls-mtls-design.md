---
layout: post
title: "AWS ALB·NLB 실무 설계 — 라우팅 알고리즘, Idle Timeout, Client IP 보존, QUIC·mTLS·LCU 예약까지"
summary: "ALB·NLB·GWLB 선택부터 라우팅 알고리즘과 ATW, Idle Timeout·502, Client IP 보존과 PROXY Protocol v2, QUIC·mTLS, LCU 요금과 예약까지 공식 문서로 정리합니다."
image: /img/og/aws-alb-nlb-elb-routing-tls-mtls-design.png
image_alt: "AWS ALB·NLB 실무 설계 — 라우팅 알고리즘, Idle Timeout, Client IP 보존, QUIC·mTLS·LCU 예약까지"
category: 개발
lang: ko
ref: aws-alb-nlb-elb-routing-tls-mtls-design
---

<dl class="facts">
  <div><dt>ALB Idle 기본</dt><dd>60<small>초</small></dd></div>
  <div><dt>NLB TCP Idle</dt><dd>350<small>초</small></dd></div>
  <div><dt>ALB LCU 단가</dt><dd class="long">$0.008</dd></div>
  <div><dt>NLB 예약 최소</dt><dd class="long">2,750<small>LCU/AZ</small></dd></div>
</dl>

로드 밸런서 장애의 대부분은 "로드 밸런서가 죽었다"가 아니라 **기본값이 서로 어긋난 상태**에서 시작됩니다. 애플리케이션의 keep-alive는 20초인데 ALB의 idle timeout은 60초이고, TCP 타깃은 클라이언트 IP가 보존되지 않는 기본값으로 만들었고, Target Optimizer를 켜 놓고 weighted random으로 바꿨다가 오류를 냈습니다. 이런 문제는 설정 이름 몇 개를 외우는 것으로 막을 수 있지만, 그 기본값이 **왜 그렇게 정해졌는지**를 함께 알아야 설계할 때 뒤집을 수 있습니다.

2025년 말에서 2026년 사이 Elastic Load Balancing은 꽤 많이 바뀌었습니다. ALB에는 **Target Optimizer**(2025-11-20)와 **JWT 액세스 토큰 검증**(2025-11, 문서 이력 11-21), **Transforms**(2025-10-15), **CNSA 2.0 정책**(문서 이력 2026-11-17)이 들어왔고, NLB에는 **QUIC·TCP_QUIC 패스스루**(2025-11-13), **가중 타깃 그룹**(2025-11-19), **Source IP 버전 리스너 규칙**(2026-07-10), **mTLS**(2026-11-19), **Service-managed EIP 조회**(2026-12-08), **QUIC Connection ID 암호화**(문서 이력 2026-12-10)가 추가됐습니다.

이 글은 2026년 12월 말~2027년 1월 초 공식 문서(`docs.aws.amazon.com/elasticloadbalancing/`, 요금 페이지, AWS 가격 목록 파일 2026-12-10, What's New, 문서 이력)를 확인해 실무 설계 순서대로 정리합니다. 달러 금액은 별도 표기가 없으면 `us-east-1`과 서울(`ap-northeast-2`)이 같은 것을 가격 목록으로 확인했으므로 두 리전에 함께 적용됩니다.

1. ALB·NLB·GWLB 선택 — 계층, 타깃 타입, 헬스 체크, fail-open
2. ALB 라우팅 알고리즘 — Round robin, Least outstanding, Weighted random, ATW, Target Optimizer
3. 타임아웃·Keep-alive·Draining — 간헐적 502의 정체와 설정 맞추기
4. NLB Client IP 보존, PROXY Protocol v2, Cross-zone, Idle Timeout
5. 2025~2026 신기능과 mTLS — ALB passthrough·verify, NLB verify와 신원 필터
6. 요금·LCU Reservation, 트러블슈팅, 체크리스트 12항목

## 1. ALB·NLB·GWLB 선택 — 계층, 타깃 타입, 헬스 체크

### 1.1 세 로드 밸런서의 갈림길

Elastic Load Balancing의 현재 세대는 Application(ALB), Network(NLB), Gateway(GWLB) 세 종류이고, Classic Load Balancer(CLB)는 이전 세대입니다. 선택 기준은 계층보다 **무엇을 보고 분기하는가**입니다. HTTP 요청 안의 경로·호스트·헤더·JWT를 보고 나눌 거면 ALB, TCP·UDP·QUIC 연결을 그대로 넘기고 고정 IP가 필요하면 NLB, 트래픽을 방화벽·DPI 어플라이언스로 보내 검사할 거면 GWLB입니다.

| 기준 | ALB | NLB | GWLB |
|---|---|---|---|
| 계층 | L7 | L4 | L3 게이트웨이 + L4 |
| 리스너 프로토콜 | HTTP, HTTPS, gRPC | TCP, UDP, TLS, QUIC, TCP_QUIC | IP(GENEVE 6081) |
| 타깃 타입 | instance, ip, lambda | instance, ip, alb | instance, ip |
| 도달 방식 | VIP | VIP(가용 영역당 IP 1개) | 라우트 테이블 항목 |
| 헬스 체크 | HTTP, HTTPS, gRPC | TCP, HTTP, HTTPS | TCP, HTTP, HTTPS |
| 흐름 종료(프록시) | 예 | 예(리스너에 따라) | 아니오 |
| PrivateLink | 아니오 | 예(TCP, TLS) | 예(GWLBE) |
| 타깃 이상 시 | unhealthy는 제외, 전부 unhealthy면 fail-open | 같음(빈 타깃 그룹도 fail-open) | 기존 흐름 유지, 새 흐름만 재라우팅 |

세 로드 밸런서 모두 대상 서브넷이 아니라 로드 밸런서를 만든 리전·가용 영역에 배치된 노드가 트래픽을 받습니다. 그래서 "AZ 하나가 죽으면 절반이 나간다"는 문제는 로드 밸런서 기능이 아니라 **AZ 간 용량 배치와 cross-zone 설정**으로 다룹니다(4.3절).

```mermaid
flowchart TB
  A["클라이언트 트래픽"] --> B{"HTTP·gRPC 라우팅?"}
  B -->|"예"| ALB["ALB — L7, VIP"]
  B -->|"아니오"| C{"TCP·UDP·QUIC 그대로?"}
  C -->|"예"| NLB["NLB — L4, 고정 IP"]
  C -->|"아니오"| GW["GWLB — L3 게이트웨이"]
  ALB --> D["경로·호스트·헤더·JWT"]
  NLB --> E["TLS 종료·Client IP·mTLS"]
```

### 1.2 타깃 타입과 프로토콜 조합

타깃 타입은 타깃 그룹을 만든 뒤에는 **바꿀 수 없습니다**. ALB와 NLB 모두 `instance`, `ip`, `lambda`(ALB만), `alb`(NLB만) 중에서 고르며, 세부 제약이 다릅니다.

- **ALB `ip` 타깃**은 타깃 그룹 VPC의 서브넷, `10.0.0.0/8`, `100.64.0.0/10`, `172.16.0.0/12`, `192.168.0.0/16`에서만 고를 수 있고 **공인 IP는 안 됩니다**. 피어링된 VPC(같은 리전·다른 리전), Direct Connect·Site-to-Site VPN 너머의 온프레미스 자원도 IP로 등록할 수 있습니다. 단, 다른 ALB의 IP를 같은 VPC에서는 등록할 수 없고(피어링된 VPC면 가능), 피어링된 VPC의 인스턴스는 인스턴스 ID로 등록할 수 없습니다.
- **ALB 프로토콜 버전**은 기본 HTTP/1.1이고 HTTP/2·gRPC로 올릴 수 있습니다. HTTP/2·gRPC는 HTTPS 리스너와 `forward` 액션만 지원하고, gRPC는 헬스 체크 경로가 `/package.service/method` 형식이어야 하며 기본값은 `/AWS.ALB/healthcheck`, 기본 성공 코드는 12입니다. HTTP/2 타깃으로의 요청은 클라이언트 연결당 최대 스트림 128개입니다.
- **NLB `alb` 타깃**은 ALB 하나를 등록하는 용도로, NLB가 고정 IP와 PrivateLink를 제공하고 ALB가 L7 라우팅을 맡는 조합입니다. 이때 타깃 그룹 속성은 기본값으로 고정됩니다.
- **NLB 리스너-타깃 그룹 조합**은 표로 정해져 있습니다. TCP 리스너 → TCP·TCP_UDP·TCP_QUIC(internet/ip) 또는 `alb`, TLS 리스너 → TCP·TLS, UDP 리스너 → UDP·TCP_UDP, QUIC 리스너 → QUIC·TCP_QUIC, TCP_QUIC 리스너 → TCP_QUIC만 됩니다. QUIC·TCP_QUIC 타깃 그룹은 IPv6 타깃 그룹을 지원하지 않습니다.

### 1.3 헬스 체크 기본값과 fail-open

ALB와 NLB 모두 "타깃이 등록된 뒤 **헬스 체크를 한 번 통과하면** 바로 healthy"(임계값과 무관하게)이고, 설정한 연속 실패 횟수를 넘으면 제외합니다. 그리고 활성화된 모든 AZ에서 unhealthy가 되면 **fail-open**으로 모든 타깃에 다시 트래픽을 보냅니다. NLB는 빈 타깃 그룹도 fail-open입니다.

| 항목 | ALB 기본값 | NLB 기본값 |
|---|---|---|
| 프로토콜 | HTTP | TCP |
| 간격 | 30초(lambda 35초), 5~300초 | 30초, 5~300초 |
| 타임아웃 | 5초(lambda 30초), 2~120초 | HTTP 6초, TCP·HTTPS 10초 |
| 정상 임계값 | 5회(2~10) | 5회(2~10) |
| 비정상 임계값 | 2회(2~10) | 2회(2~10) |
| 성공 코드 | 200(gRPC 12), 200~499 | 200~399 |
| 경로 | `/`(gRPC `/AWS.ALB/healthcheck`) | `/` |

ALB 헬스 체크는 **WebSocket을 지원하지 않습니다**. NLB HTTPS 헬스 체크는 리스너 보안 정책과 무관하게 항상 `ELBSecurityPolicy-TLS13-1-0-2021-06`을 쓰고, HTTP·HTTPS 헬스 체크의 Host 헤더에는 타깃 IP가 아니라 로드 밸런서 노드의 IP와 리스너 포트가 들어갑니다. ALB는 헬스 체크 로그를 S3로 남길 수 있어 간헐적 unhealthy의 원인 코드를 추적하기 좋습니다.

또한 "정상 타깃이 1개만 남아도 healthy"인 기본 동작을 바꾸는 **타깃 그룹 헬스** 설정이 있습니다. healthy 타깃이 기준(개수 또는 비율) 아래로 내려가면 DNS에서 해당 AZ의 로드 밸런서 IP를 빼는 DNS failover와, 그 AZ의 모든 타깃(비정상 포함)으로 보내는 routing failover를 지정할 수 있습니다. 두 기준을 모두 지정하면 둘 중 하나만 넘어도 동작하고, DNS failover 기준은 routing failover 기준보다 크거나 같아야 합니다. DNS failover는 로드 밸런서 전체 타깃 그룹에 영향을 주며, 클라이언트 DNS 캐시 TTL 60초 동안은 옛 IP가 남습니다.

## 2. ALB 라우팅 알고리즘 — Round robin, ATW, Target Optimizer

### 2.1 세 가지 알고리즘과 제약

ALB는 타깃 그룹 단위로 라우팅 알고리즘을 하나만 쓸 수 있고, 언제든 바꿀 수 있습니다. 세 알고리즘은 "요청의 크기가 비슷한가", "타깃 성능이 비슷한가", "이상 타깃에 자동으로 트래픽을 줄일 것인가"로 갈립니다.

| 알고리즘 | 기본 동작 | 쓰기 좋은 경우 | 함께 못 쓰는 것 |
|---|---|---|---|
| `round_robin`(기본) | healthy 타깃에 순서대로 균등 분배 | 요청 복잡도와 타깃 성능이 비슷함 | Target Optimizer를 켜면 이것만 가능 |
| `least_outstanding_requests` | 처리 중 요청이 가장 적은 타깃 선택 | 요청 복잡도와 타깃 성능이 제각각 | slow start |
| `weighted_random` | 가중치 기반 무작위 분배 | ATW anomaly mitigation을 쓰려는 경우 | slow start, sticky sessions |

세부 규칙 몇 가지가 실무에서 걸립니다.

- **sticky sessions를 켜면** 알고리즘은 첫 타깃 선택에만 쓰이고, 이후 요청은 같은 클라이언트에 대해 같은 타깃으로 갑니다.
- **최소 미처리 요청(least outstanding requests)** 은 ALB가 HTTP/2로 받은 요청을 HTTP/1.1 타깃으로 보낼 때 여러 개의 HTTP/1.1 요청으로 변환해 계산합니다. 즉 HTTP/2 클라이언트 하나의 요청이 여러 개로 셉니다. WebSocket은 타깃 선택에 이 알고리즘을 쓰고, 연결이 잡히면 모든 메시지를 그 연결로 보냅니다.
- **weighted random** 에서만 **ATW anomaly mitigation**을 켤 수 있습니다. sticky sessions나 slow start와는 같이 쓸 수 없습니다.
- **Target Optimizer를 켜면** 알고리즘은 round robin만 가능합니다.

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=load_balancing.algorithm.type,Value=weighted_random" \
               "Key=load_balancing.algorithm.anomaly_mitigation,Value=on"
```

### 2.2 Automatic Target Weights(ATW) — 이상 탐지와 완화

ATW는 **이상 탐지(anomaly detection)** 와 **이상 완화(anomaly mitigation)** 두 부분으로 나뉩니다.

- **탐지는 항상 켜져 있고 끌 수 없습니다.** HTTP 5xx 응답과 타깃 연결 실패를 감시하고, 타깃 그룹 안의 다른 타깃들과 오류 비율을 비교해 유의하게 높은 타깃을 `anomalous`, 나머지를 `normal`로 표시합니다.
- **탐지에는 healthy 타깃이 최소 3개** 필요하고, Lambda 타깃에서는 지원하지 않습니다.
- **탐지는 헬스 체크와 독립**입니다. 헬스 체크는 통과하지만 5xx가 많은 타깃이 `anomalous`가 될 수 있고, 그렇다고 타깃 상태가 unhealthy로 바뀌지는 않습니다.
- **완화는 `weighted_random`에서만** 켤 수 있습니다. 켜면 **5초마다** 이상 타깃으로 보내는 트래픽을 완화에 필요한 최소한으로 줄이고, 정상으로 돌아오면 다른 타깃과 같은 수준까지 서서히 늘립니다.
- API 속성 `load_balancing.algorithm.anomaly_mitigation`의 기본값은 `off`입니다. 콘솔 안내에는 weighted random을 처음 고르면 anomaly mitigation이 켜진 상태로 제시된다고 적혀 있으니 IaC에서는 값을 명시하는 편이 안전합니다.

상태는 `describe-target-health --include AnomalyDetection`이나 콘솔의 Targets 탭에서 볼 수 있고, CloudWatch 지표와 함께 보면 이상 타깃이 언제 완화에 들어갔는지 추적할 수 있습니다.

### 2.3 Target Optimizer — pull 모델로 동시성 상한 강제

2025년 11월 20일 출시된 Target Optimizer는 **ALB가 요청을 밀어 넣는(push) 대신 타깃이 가져가는(pull) 모델**입니다. 타깃마다 동시에 처리할 수 있는 요청 수 상한을 정확히 지키도록 만든 기능이라, 인스턴스당 1~2개 동시 요청만 처리하는 LLM 추론·GPU 워크로드처럼 **저동시성·고비용** 타깃에서 값이 큽니다.

동작은 세 단계입니다. 타깃에서 에이전트가 ALB와 애플리케이션 사이의 인라인 프록시로 뜨고, 처리 중 요청 수가 상한보다 낮아지면 ALB 노드에 "다음 요청을 달라"고 신호를 보냅니다. ALB는 그 신호를 받은 타깃에만 요청을 보냅니다. ALB 노드가 서로 독립적이어서 생기던 핫스팟과 과할당이 줄어듭니다.

핵심 제약은 이렇습니다.

| 항목 | 내용 |
|---|---|
| 켤 수 있는 시점 | **타깃 그룹 생성 시에만**. `target control port`는 생성 후 변경 불가 |
| 타깃 타입 | instance, ip(파드 사이드카 포함). Lambda 불가 |
| 라우팅 알고리즘 | **round robin만 가능** |
| 에이전트 | `public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest` |
| 동시성 상한 | `TARGET_CONTROL_MAX_CONCURRENCY` 0~1,000, 기본 **1** |
| 헬스 체크 | 헬스 체크 포트를 `TARGET_CONTROL_DATA_ADDRESS`의 포트와 같게 두면 에이전트 이상 시 헬스 체크도 실패 |
| 비용 | Target Optimizer를 켠 타깃 그룹 트래픽은 일반 타깃 그룹보다 **LCU를 더 씀** |

```bash
# 1) 타깃에서 에이전트 실행 (애플리케이션은 8080, ALB 요청은 80으로 받음)
docker run -d --name target-optimizer-agent --restart unless-stopped --network host \
  -e TARGET_CONTROL_DATA_ADDRESS=0.0.0.0:80 \
  -e TARGET_CONTROL_CONTROL_ADDRESS=0.0.0.0:3000 \
  -e TARGET_CONTROL_DESTINATION_ADDRESS=127.0.0.1:8080 \
  -e TARGET_CONTROL_MAX_CONCURRENCY=2 \
  public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest

# 2) 타깃 제어 포트를 지정해 타깃 그룹 생성 (이후 변경 불가)
aws elbv2 create-target-group \
  --name llm-inference-tg --protocol HTTP --port 80 \
  --target-type ip --vpc-id vpc-1234567890abcdef0 \
  --health-check-port 80 --target-control-port 3000
```

에이전트는 Rust로 작성됐고 `TargetControlRequestCount`, `TargetControlRequestRejectCount`, `TargetControlActiveChannelCount`, `TargetControlChannelErrorCount`, `TargetControlWorkQueueLength` 같은 지표를 냅니다. 환경 변수를 바꾸려면 에이전트를 재시작해야 합니다.

```mermaid
flowchart TB
  R["요청 도착"] --> ALG{"타깃 그룹 알고리즘"}
  ALG -->|"round_robin"| RR["순서대로 균등 분배"]
  ALG -->|"least_outstanding_requests"| LOR["처리 중 요청 최소 타깃"]
  ALG -->|"weighted_random"| WR["가중 무작위"]
  WR --> ATW{"Anomaly mitigation"}
  ATW -->|"on"| MIT["5초마다 이상 타깃 축소"]
  ATW -->|"off"| PLAIN["가중치만 반영"]
  RR --> TO["Target Optimizer: pull"]
```

## 3. 타임아웃·Keep-alive·Draining — 간헐적 502의 정체

### 3.1 ALB idle timeout과 HTTP/2 PING 함정

`idle_timeout.timeout_seconds`는 ALB가 클라이언트 연결이나 타깃 연결에서 데이터가 오가지 않은 채로 유지하는 시간이고, 기본 **60초**, 범위는 **1~4,000초**입니다. 파일 업로드처럼 오래 걸리는 작업은 각 유휴 구간마다 최소 1바이트를 보내거나 타임아웃을 늘려야 합니다.

여기서 자주 놓치는 함정이 **ALB는 HTTP/2 PING 프레임을 지원하지 않는다**는 점입니다. PING이 오가도 유휴 타이머는 갱신되지 않습니다. gRPC·HTTP/2 클라이언트가 PING만 주고받으며 기다리는 스트림(예: 오래 걸리는 서버 스트리밍)은 60초 뒤 ALB가 연결을 끊을 수 있습니다.

### 3.2 백엔드 keep-alive가 ALB보다 짧으면 502

공식 문서는 "애플리케이션의 idle timeout을 로드 밸런서보다 크게 잡으라"고 권합니다. 애플리케이션이 TCP 연결을 정상적이지 않게 닫으면, ALB가 연결이 닫혔다는 패킷을 받기 전에 그 연결로 요청을 보내게 되고 이때 클라이언트는 **HTTP 502 Bad Gateway**를 받습니다. 간헐적 502, 특히 한가한 시간 뒤 첫 요청에서 502가 나면 이 경합을 먼저 의심해야 합니다.

Tomcat 기반 Spring Boot의 기본값은 `server.tomcat.keep-alive-timeout`이 비어 있고(설정하지 않으면 `connectionTimeout` 사용), `server.tomcat.max-keep-alive-requests`가 **100**입니다. ALB idle timeout 60초에 맞추려면 앱의 keep-alive를 그보다 길게 두고, keep-alive 요청 수 상한도 무제한(-1)이나 큰 값으로 올립니다.

| 구성 요소 | 기본값 | ALB idle 60초 기준 권장 |
|---|---|---|
| ALB `idle_timeout.timeout_seconds` | 60초 | 유지 또는 120초 |
| Tomcat `server.tomcat.keep-alive-timeout` | `connectionTimeout`(20초) | `75s`(ALB보다 크게) |
| Tomcat `server.tomcat.max-keep-alive-requests` | 100 | `-1` 또는 1,000 |
| Nginx `keepalive_timeout` | 75초 | 유지, upstream `keepalive`와 함께 조정 |

```yaml
# application.yml — ALB idle timeout 60초보다 길게
server:
  tomcat:
    keep-alive-timeout: 75s
    max-keep-alive-requests: -1
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
```

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant A as ALB
  participant T as 백엔드
  C->>A: 요청 (keep-alive)
  A->>T: HTTP/1.1 요청
  Note over A: idle 60초 카운트
  Note over T: keep-alive 20초 경과, 연결 종료
  A->>T: 다음 요청 전송
  T-->>A: RST 또는 FIN
  A-->>C: 502 Bad Gateway
```

### 3.3 클라이언트 keep-alive — `client_keep_alive.seconds`

ALB가 **클라이언트와의** 지속 연결을 유지하는 최대 시간은 `client_keep_alive.seconds`로 정합니다. 기본 **3,600초(1시간)**, 범위는 **60~604,800초(7일)** 이고 끌 수는 없습니다. 시간이 지나면 ALB는 요청을 한 번 더 받은 뒤 응답과 함께 연결을 정상 종료하는데, HTTP/1.x는 `Connection: close` 헤더를, HTTP/2는 `GOAWAY` 프레임을 보냅니다.

중요한 것은 이 타이머가 **연결이 처음 맺어질 때 시작되고 트래픽이 없어도 리셋되지 않는다**는 점입니다. 그래서 연결을 맺은 지 1시간이 지나면 이후 요청에서 재연결이 일어나고, 값을 바꿔도 새 연결에만 적용됩니다. Zonal shift·zonal autoshift로 트래픽을 다른 AZ로 옮길 때는 기존 연결이 남아 있는 동안 클라이언트가 영향을 받은 AZ로 계속 요청할 수 있으므로, **이 값을 낮춰** 연결 수명을 짧게 가져가는 것이 복구에 유리합니다. `dualstack-without-public-ipv4`로 IP 주소 유형을 바꿀 때도 ALB가 활성 연결을 기다리므로 같은 이유로 값을 낮추면 전환이 빨라집니다.

### 3.4 Deregistration delay와 드레이닝

`deregistration_delay.timeout_seconds`는 타깃을 등록 해제한 뒤 `draining` 상태를 유지하는 시간이고, 기본 **300초**, 범위 **0~3,600초**입니다. 기간이 지나면 `unused`가 됩니다.

- 진행 중 요청도 없고 활성 연결도 없으면 ALB는 **즉시** 등록 해제를 완료하지만, 화면에는 타임아웃이 끝날 때까지 `draining`으로 보입니다.
- 타깃이 드레이닝이 끝나기 전에 연결을 끊으면 클라이언트는 **500번대 오류**를 받습니다. 그래서 Spring Boot의 `server.shutdown=graceful`과 `timeout-per-shutdown-phase`가 드레이닝 시간 안에 끝나도록 맞춰야 합니다.
- **`deregistration_delay.connection_termination.enabled`는 NLB 전용 속성**입니다. 새 UDP·TCP_UDP 타깃 그룹은 기본 `true`, 그 외 NLB 타깃 그룹은 기본 `false`입니다. ALB에는 이 속성이 없습니다.

```bash
# ALB idle timeout과 클라이언트 keepalive
aws elbv2 modify-load-balancer-attributes \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --attributes "Key=idle_timeout.timeout_seconds,Value=120" \
               "Key=client_keep_alive.seconds,Value=300"

# 타깃 그룹 드레이닝 단축 (예: 60초)
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=deregistration_delay.timeout_seconds,Value=60"
```

## 4. NLB — Client IP 보존, PROXY Protocol v2, Cross-zone, Idle Timeout

### 4.1 Client IP 보존의 기본값은 프로토콜에 따라 다르다

NLB에서 타깃이 보는 출발지 IP가 클라이언트 IP인지 NLB 노드의 사설 IP인지는 `preserve_client_ip.enabled`로 정하고, **기본값이 타깃 타입과 프로토콜에 따라 다릅니다**. 이 표를 잘못 알고 있으면 "NLB 뒤에서 클라이언트 IP가 안 보인다"는 문제가 생깁니다.

| 타깃 그룹 유형 | Client IP 보존 기본값과 변경 |
|---|---|
| `instance`(모든 프로토콜) | 켜짐 · 끌 수만 있음 |
| `ip` + UDP·TCP_UDP·QUIC·TCP_QUIC | 켜짐 · 끌 수 없음 |
| `ip` + TCP·TLS | **꺼짐** · 켤 수 있음 |

보존이 켜져 있을 때 타깃이 받는 주소는 대상 타입에 따라 다릅니다. IPv4 인스턴스·IPv4 IP 타깃은 IPv4 클라이언트 요청에 클라이언트 IPv4를 받지만, IPv6 클라이언트 요청에는 로드 밸런서 IPv4가 들어갑니다. IPv6 IP 타깃은 IPv6 클라이언트의 IPv6를 받고 IPv4는 로드 밸런서 IPv6로 바뀝니다.

보존이 되지 않는 조건도 분명합니다.

- **Transit Gateway를 경유**하는 타깃에서는 지원하지 않습니다.
- **GWLB 엔드포인트**로 트래픽을 검사하는 구성에서는 지원하지 않습니다.
- **PrivateLink 인바운드** 트래픽에는 효과가 없습니다(항상 NLB 사설 IP).
- **IPv6→IPv4 변환** 트래픽에는 효과가 없습니다.
- 타깃 그룹에 **다른 NLB의 네트워크 인터페이스(PrivateLink ENI)** 가 있으면 지원하지 않고 통신이 끊깁니다.
- C1, CC1, CC2, CG1, CG2, CR1, G1, G2, HI1, HS1, M1, M2, M3, T1 같은 인스턴스 타입은 보존을 지원하지 않습니다(IP 타깃 + 보존 끄기 권장).
- 보존이 켜져 있으면 내부 NLB에서 **NAT loopback(hairpinning)** 이 되지 않습니다. 타깃이 자기 앞의 NLB로 연결하는 구성이라면 보존을 끄거나 PROXY Protocol v2로 클라이언트 IP를 읽습니다.
- 보존을 바꿔도 **새 TCP 연결에만** 적용됩니다. 켜려면 타깃이 NLB와 같은 VPC 또는 같은 리전의 피어링 VPC에 있어야 합니다.
- 보존이 꺼져 있으면 NLB 클라이언트 IP 하나와 타깃(IP:port) 조합당 **동시 약 55,000 연결(또는 분당 약 55,000 연결)** 이 한도이고, 넘으면 포트 할당 오류가 납니다.

```bash
# IP 타깃 + TCP 그룹에서 Client IP 보존 켜기
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=preserve_client_ip.enabled,Value=true"
```

### 4.2 PROXY Protocol v2 — 헬스 체크에도 헤더가 붙는다

같은 VPC·피어링 VPC 조건을 만족하지 못하거나 NAT loopback을 피해야 할 때는 **PROXY Protocol v2**(`proxy_protocol_v2.enabled`)로 클라이언트 정보를 넘깁니다. v2는 바이너리 인코딩이고, TCP 리스너에서는 TCP 데이터 앞에 헤더를 **덧붙이기만** 합니다. 클라이언트나 앞단 장비가 이미 붙인 PROXY 헤더를 지우거나 덮어쓰지 않기 때문에 헤더가 여러 개 있을 수 있습니다.

- **TLS 리스너는** 클라이언트나 다른 프록시가 보낸 PROXY Protocol 헤더가 있는 인바운드 연결을 지원하지 않습니다.
- **QUIC 트래픽은** PROXY Protocol v2를 지원하지 않습니다.
- **헬스 체크 연결에도 헤더가 포함**됩니다. 다만 헬스 체크 연결에서는 클라이언트 연결 정보가 들어가지 않습니다. 헤더를 파싱하지 못하는 타깃은 헬스 체크에 `HTTP 400 Bad request`로 실패할 수 있으므로, 헬스 체크 경로를 별도 포트로 분리하거나 파서를 맞춰야 합니다.
- PrivateLink(VPC 엔드포인트 서비스) 소비자 트래픽에서는 클라이언트 IP 대신 NLB 사설 IP가 보이므로, 소비자 IP가 필요하면 PROXY Protocol v2를 켜고 헤더에서 읽습니다. 이때 엔드포인트 ID가 TLV(`PP2_TYPE_AWS` 0xEA, 하위 타입 `PP2_SUBTYPE_AWS_VPCE_ID` 0x01)로 추가됩니다.

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=proxy_protocol_v2.enabled,Value=true"
```

### 4.3 Cross-zone load balancing — NLB는 기본이 꺼짐

ALB는 로드 밸런서 수준에서 cross-zone이 **항상 켜져 있고 끌 수 없으며**(타깃 그룹에서 예외적으로 끌 수 있음), NLB는 반대로 **기본이 꺼짐**입니다. NLB에서 켜는 순간 **가용 영역 간 데이터 전송에 EC2 데이터 전송 요금이 붙습니다**.

| 항목 | ALB | NLB |
|---|---|---|
| 로드 밸런서 수준 기본값 | 항상 켜짐(끌 수 없음) | 꺼짐(켤 수 있음) |
| 타깃 그룹 수준 설정 | `use_load_balancer_configuration` 기본, 끄기 가능 | 기본은 로드 밸런서 설정 따름, instance·ip 그룹에서 켜고 끄기 가능 |
| `alb` 타깃 그룹 | — | 로드 밸런서 설정을 항상 상속(오버라이드 불가) |
| 꺼져 있을 때 주의 | 빈 AZ → 503, sticky·Lambda 불가 | 빈 AZ는 비정상으로 간주, AZ별 용량 확보 필요 |

NLB cross-zone을 끈 채로 운영한다면 **모든 AZ에 같은 수준의 타깃 용량**을 직접 확보해야 합니다. 하나의 AZ가 비면 그 AZ는 unhealthy로 간주되고 DNS에서 빠집니다. 반대로 켜면 AZ 하나가 통째로 나가도 남은 AZ의 타깃이 트래픽을 나눠 받지만, AZ 간 전송 요금과 다른 AZ 부하를 감수해야 합니다.

NLB에는 여기에 **가용 영역 DNS 선호(`dns_record.client_routing_policy`)** 가 더해집니다. `availability_zone_affinity`(100%), `partial_availability_zone_affinity`(85%), `any_availability_zone`(0%, 기본) 중에서 고르며, Route 53 Resolver로 NLB DNS를 조회하는 클라이언트에만 적용됩니다. AZ 선호를 쓰면 클라이언트가 가까운 AZ의 NLB IP로 붙으므로 cross-zone은 끄는 것이 자연스럽고, AZ별 부하 불균형이 생기므로 **AZ 단위로 독립 스케일링**해야 합니다. 반대로 불균형이 크면 AZ 선호를 끄면 DNS TTL(60초) 안에 모든 AZ로 고르게 분산됩니다.

### 4.4 NLB의 Idle Timeout — TCP 350초, TLS 350초 고정, UDP 120초 고정

NLB도 연결 유휴 타이머가 있고 ALB와 값이 다릅니다.

| 구분 | 기본값 · 조정 범위 |
|---|---|
| TCP 리스너 | **350초** · 60~6,000초(`tcp.idle_timeout.seconds`) |
| TLS 리스너 | 350초 · **변경 불가** |
| UDP 흐름 | 120초 · **변경 불가** |
| QUIC | — · 별도 공개 값 없음 |

- TCP idle timeout이 지나면 다음 데이터에 대해 클라이언트가 **TCP RST**를 받습니다. 클라이언트나 타깃의 TCP keepalive 패킷은 타이머를 다시 시작합니다.
- **350초보다 크게** 잡으면 타깃 EC2 인터페이스의 연결 추적 타임아웃(`TcpEstablishedTimeout`)을 NLB idle timeout 이상으로 맞춰야 합니다. 6세대 이상 Nitro(Nitro V6+) 인스턴스의 기본 ENI 연결 추적 타임아웃은 350초라서, NLB만 늘리면 타깃 네트워크 인터페이스가 먼저 상태를 버려 패킷이 조용히 사라집니다. `ModifyNetworkInterfaceAttribute`로 조정합니다.
- TLS 리스너에서는 클라이언트나 타깃이 TCP keepalive를 보내면 NLB가 **양쪽으로 20초마다** keepalive를 생성해 보냅니다(변경 불가).
- UDP는 연결이 없지만 흐름 상태를 유지하고, 120초 뒤에는 같은 패킷도 새 흐름으로 보고 다른 타깃으로 보낼 수 있습니다.
- EC2 인스턴스는 새 요청에 **30초 안에 응답**해야 리턴 경로를 만들 수 있습니다.
- 포트 할당 오류가 나고 타깃을 더 못 넣으면 **보조 IPv4**를 씁니다. `secondary_ips.auto_assigned.per_subnet`은 0~7이고 **한 번 올리면 내릴 수 없으며**, NLB를 삭제하기 전에는 뺄 수 없습니다. 서브넷에 여유 IPv4가 있어야 합니다.

## 5. 2025~2026 신기능과 mTLS

### 5.1 2025~2026년 타임라인

공식 문서 이력과 What's New로 확인한 최근 2년의 주요 변경입니다. 날짜는 문서 이력 기준이며, What's New 게시일이 며칠 다를 수 있는 항목은 괄호에 적었습니다.

| 날짜 · 서비스 | 기능과 실무 의미 |
|---|---|
| 2025-02-28 · ALB | HTTP 헤더 수정이 **모든 응답 코드**로 확대(이전엔 2xx·3xx만) |
| 2025-02-13 · NLB | 기존 NLB에서 가용 영역 비활성화 지원 |
| 2025-07-29 · NLB | 보조 IPv4 주소를 ENI에 추가해 포트 할당 오류 완화 |
| 2025-10-15 · ALB | **Transforms** — `host-header-rewrite`, `url-rewrite` 정규식 치환 |
| 2025-11-13 · NLB | **QUIC·TCP_QUIC 패스스루**(RFC 9000, QUIC v1만, UDP LCU로 계량) |
| 2025-11-19 · NLB | **가중 타깃 그룹** — 기본 액션에 최대 5개, 가중치 0~999 |
| 2025-11-20 · ALB | **Target Optimizer** — 에이전트 pull 모델로 동시성 상한 강제 |
| 2025-11-21 · ALB | **JWT 액세스 토큰 검증** 액션(What's New 11-12, RS256만) |
| 2026-07-10 · NLB | **리스너 규칙** — 듀얼스택 NLB에서 Source IP 버전(IPv4·IPv6)으로 분기 |
| 2026-08-04 · ALB·NLB | RFC 9151(CNSA 1.0) 준수 TLS 정책 추가 |
| 2026-09-24 · NLB | Zonal shift를 cross-zone + unhealthy 연결 종료·UDP·ALB 타깃으로 확대 |
| 2026-11-17 · ALB | **CNSA 2.0 정책**(ML-KEM-1024, What's New 11-20) |
| 2026-11-19 · NLB | **mTLS** — TLS 리스너 verify 모드와 client certificate identity filters |
| 2026-11-19 · ALB | `x-amzn-tls-kx` 헤더로 클라이언트 키 교환 그룹 노출 |
| 2026-12-08 · NLB | Service-managed EIP를 계정에서 조회(`ServiceManaged=nlb`) |
| 2026-12-10 · NLB | **QUIC Connection ID 암호화**(Secrets Manager, What's New 12-11) |

각 기능에서 실무에 바로 닿는 부분만 짚으면 이렇습니다.

- **ALB Transforms**: 규칙당 `host-header-rewrite` 하나와 `url-rewrite` 하나만 붙일 수 있고, 기본 규칙에는 못 붙입니다. 패턴이 없으면 원래 요청을 보내고, 패턴은 맞는데 변환이 실패하면 **HTTP 500**을 반환합니다. 정규식은 lookahead·lookbehind·역참조·유니코드 문자 클래스를 지원하지 않으며, URL 변환은 경로와 쿼리만 바꾸고 프로토콜·포트는 못 바꿉니다.
- **ALB JWT 검증**: HTTPS 리스너의 사전 라우팅 액션으로 `jwt-validation`을 두고, JWKS 엔드포인트·issuer·추가 클레임(최대 10개)을 검증합니다. 서명은 **RS256만**, JWKS 응답은 150KB·키 10개 이하여야 합니다. `iss`와 `exp`는 필수, `nbf`·`iat`는 있으면 검증합니다.
- **NLB QUIC**: 리스너가 `QUIC` 또는 `TCP_QUIC`이고 패스스루입니다. 버전 협상이 없어 **QUIC v1만** 지원하고, Connection ID를 이용해 클라이언트가 네트워크를 옮겨 다녀도 세션 고정성이 유지됩니다. 과금은 기존 UDP LCU 범위 안에서 계산됩니다.
- **NLB QUIC Connection ID 암호화**: 타깃이 Connection ID 안의 서버 ID와 nonce를 AES-128-ECB로 암호화해 외부에서 백엔드 구조를 추측하지 못하게 합니다. 타깃 그룹을 만들 때만 켤 수 있고(`--quic-cid-encryption-enabled`, IPv4 전용), ELB가 계정에 Secrets Manager 비밀을 만들어 7일마다 자동 교체합니다. 최대 6개 키 슬롯을 동시에 쓰고, 6회 교체(약 6주)가 지나면 옛 키 슬롯의 연결은 끊깁니다. 비밀값은 `slotIndex`, `keyMaterial`(base64 16바이트), `versionId`이고, 타깃은 `AWSCURRENT`를 읽어야 합니다. Secrets Manager 요청 요금이 따로 붙습니다.
- **NLB 가중 타깃 그룹**: 기본 액션에 타깃 그룹을 최대 5개, 가중치 0~999로 붙입니다. 새 연결에만 적용되고 기존 연결은 유지되며, 타깃 그룹 고정성을 쓰려면 리스너의 타깃 그룹 stickiness도 켜야 합니다. TLS 리스너에서는 타깃 그룹 stickiness가 지원되지 않습니다.
- **NLB 리스너 규칙**: 듀얼스택 NLB에서만 쓸 수 있고, 조건은 `source-ip`의 `IpAddressType`(ipv4/ipv6) 하나입니다. ALB의 CIDR 기반 `source-ip`와 다릅니다. NLB당 규칙 100개, 규칙 액션당 타깃 그룹 5개까지입니다.
- **Service-managed EIP**: 인터넷 경유 NLB에 EIP를 지정하지 않으면 ELB가 EIP를 할당하고 `ServiceManaged` 값이 `nlb`로 표시됩니다. 수정·해제할 수 없고 EIP 쿼터에도 포함되지 않습니다. 기존 NLB의 기존 IP는 계정에 나타나지 않고, 새 서브넷을 추가하면 그 서브넷 IP만 보입니다.
- **CNSA 2.0**: `ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07`(TLS 1.3만)과 `...-1-2-CNSA2-INTEROP2-...`(TLS 1.3·1.2) 두 정책입니다. 하이브리드 없이 **ML-KEM-1024 + secp384r1 폴백**을 쓰고, 리스너에 이 정책을 쓰면 백엔드 연결에도 CNSA 2.0 백엔드 전용 정책이 적용됩니다. 바로 넘어가지 말고 먼저 RFC 9151 interop 정책으로 클라이언트 호환성을 확인하라고 문서가 권합니다.

### 5.2 ALB mTLS — passthrough와 verify

ALB의 mTLS는 두 모드입니다. **passthrough**는 클라이언트 인증서 체인을 검증하지 않고 타깃으로 그대로 넘기고, **verify**는 ALB가 X.509v3 인증서를 검증해 통과한 요청만 타깃으로 보냅니다.

| 모드 | ALB 동작 · 타깃이 받는 헤더 |
|---|---|
| `passthrough` | 체인을 검증하지 않고 전달 · `X-Amzn-Mtls-Clientcert` — URL 인코딩한 PEM 체인 전체(리프→루트) |
| `verify` | 신뢰 저장소(trust store) 체인·CRL 검증 · `X-Amzn-Mtls-Clientcert-Serial-Number`, `-Issuer`, `-Subject`, `-Validity`, `-Leaf` |

verify 모드의 신뢰 저장소는 S3의 CA 번들(PEM 배치, 개별 인증서 업로드 불가)과 선택적 CRL로 만듭니다. CRL은 **PEM만** 지원하고, 신뢰 저장소당 하나의 CA 번들만 둘 수 있습니다. 두 모드 모두 **세션 재개(session resumption)를 지원하지 않습니다**. 리스너에서 "Advertise CA subject names"를 켜면 TLS `CertificateRequest`에 신뢰하는 CA의 DN 목록을 실어 클라이언트가 맞는 인증서를 고르게 돕습니다.

실무에서 가장 중요한 함정은 **CRL이 스냅샷**이라는 점입니다. 신뢰 저장소에 CRL을 추가할 때 ALB는 S3의 해당 객체 버전을 읽어 들이고, S3 파일이 바뀌어도 자동으로 다시 읽지 않습니다. 폐기한 인증서는 새 CRL을 **`add-trust-store-revocations`로 다시 추가할 때까지 계속 통과**합니다. AWS Private CA가 인증서 폐기 후 S3에 CRL을 쓰기까지 최대 30분이 걸리고 CRL은 DER로 나오므로 PEM으로 변환해 올려야 합니다. CRL을 갱신할 때는 새 revocation ID가 붙고 예전 ID는 다시 쓸 수 없습니다. 그래서 **CRL 갱신 파이프라인을 자동화하거나, 갱신이 어렵다면 짧은 수명의 클라이언트 인증서를 쓰는 설계**가 필요합니다.

알아 둘 제약과 쿼터는 이렇습니다.

- 음수 시리얼 번호를 가진 인증서는 CRL로 폐기할 수 없습니다.
- 계정당 신뢰 저장소 20개, 신뢰 저장소당 CA 인증서 25개, 인증서 체인 깊이 4, 신뢰 저장소당 폐기 항목 500,000개, CRL 30개(파일당 50MB), CA 인증서 크기 16KB입니다.
- **로드 밸런서당 mTLS verify 리스너는 2개**까지입니다(조정 불가).
- 요금은 연결된 로드 밸런서당 신뢰 저장소 시간당 `$0.005`이고, mTLS를 쓰면 LCU의 활성 연결 차원이 **3,000 → 1,500개**로 줄어듭니다. 인증서 키가 RSA 2K·ECDSA 256 초과면 새 연결 차원의 LCU 계산도 달라집니다.
- 연결 로그(`connection logs`)에 클라이언트 인증서 정보와 TLS 협상 결과가 남습니다.

```bash
# 신뢰 저장소 생성 + 리스너에 verify 모드로 연결
aws elbv2 create-trust-store --name partner-ca \
  --ca-certificates-bundle-s3-bucket my-trust-bucket \
  --ca-certificates-bundle-s3-key ca/bundle.pem

aws elbv2 add-trust-store-revocations \
  --trust-store-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --revocation-contents "RevocationType=CRL,S3Bucket=my-trust-bucket,S3Key=crl/revoked.pem"

aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/app/api/50dc6c495c0c9188/8a7b6c5d4e3f2a1b \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a
```

### 5.3 NLB mTLS — verify 전용과 신원 필터

2026년 11월 19일 출시된 NLB mTLS는 **TLS 리스너에서 verify 모드만** 지원합니다. ALB처럼 passthrough는 없고, 타깃은 클라이언트 인증서 데이터를 받지 못하므로 인증서 기반 인가가 필요하면 **신원 필터(client certificate identity filters)** 로 NLB에서 끝냅니다.

연결 허용 순서는 정해져 있습니다. ① 클라이언트 인증서가 신뢰 저장소의 CA 체인에 연결되고 체인의 모든 인증서 유효기간이 살아 있는지, ② (필터를 설정했다면) 필터 중 하나 이상 일치하는지, ③ CRL 폐기 여부. 셋 다 통과해야 타깃으로 갑니다.

| 필터 항목 | 내용 |
|---|---|
| 필드 | `subject-cn`, `subject-ou`, `san-dns`, `san-uri`(SPIFFE ID 포함) |
| 매칭 | `exact`, `prefix`. 값 1~256자의 출력 가능 ASCII |
| 결합 | OR — 하나라도 맞으면 통과, 아무것도 안 맞으면 거절(필터가 있으면 fail-closed) |
| 개수 | 리스너당 최대 100개, 필터 없으면 체인·CRL 통과 인증서는 모두 허용 |
| 대소문자 | CN·OU·SAN.DNS는 대소문자 무시, SAN.URI는 스킴·호스트만 무시하고 경로는 구분 |
| 실패 기록 | 액세스 로그 `tls_verify_status`에 `CertificateFilterNoMatch` |

확장 키 사용(EKU) 검증도 기본으로 켜져 있습니다. 인증서에 EKU가 있으면 `clientAuth`(OID 1.3.6.1.5.5.7.3.2)가 있어야 하고, 키 사용(KU)이 있으면 `digitalSignature` 또는 `keyAgreement`를 주장해야 합니다. 두 확장이 아예 없으면 그 검사는 적용되지 않습니다. 체인 깊이 4, 체인 크기 16KB, 리프 주체 DN 1,024바이트가 한도이고 세션 재개는 지원하지 않습니다.

선택 설정 두 가지가 있습니다. `IgnoreClientCertificateExpiry`(기본 `false`)를 켜면 유효기간이 지났지만 신뢰 체인에 연결되는 인증서를 허용하고, `AdvertiseTrustStoreCaNames`(기본 꺼짐)를 켜면 신뢰하는 CA DN을 클라이언트에 알려 줍니다. 신원 필터는 NLB mTLS에 **추가 요금 없이** 포함되고, mTLS 요금은 NLCU 차원으로 계산됩니다(TLS 50개/s·3,000 활성 → mTLS 25개/s·3,000 활성).

```bash
# NLB TLS 리스너에 mTLS와 신원 필터 적용
aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/net/edge/1a2b3c4d5e6f7a8b/9b8c7d6e5f4a3b2c \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06
```

```mermaid
flowchart TB
  C["클라이언트 인증서"] --> V{"체인 검증"}
  V -->|"실패"| X["TLS 핸드셰이크 종료"]
  V -->|"통과"| F{"신원 필터·헤더 전달"}
  F -->|"불일치"| X
  F -->|"일치"| R{"CRL 조회"}
  R -->|"폐기됨"| X
  R -->|"아니오"| OK["타깃으로 전달"]
```

### 5.4 ALB와 NLB 중 무엇으로 mTLS를 할까

- **HTTP 요청을 보고 인가**해야 하거나 인증서의 Subject·Issuer를 애플리케이션이 헤더로 받아야 하면 **ALB verify**입니다. 헤더가 필요 없고 체인 검증만 맡기면 ALB verify가 가장 간단합니다.
- **L4 TLS를 그대로 유지**하면서(타깃에서 TLS를 다시 종료하거나 TCP를 그대로 받는 구조) 클라이언트 인증만 앞단에서 하려면 **NLB mTLS**입니다.
- 클라이언트가 여러 CA에 분산돼 있고 "특정 OU·SPIFFE ID만 허용" 같은 **신원 단위 정책**이 필요하면 NLB 신원 필터가 타깃 코드를 줄입니다. ALB verify에는 이에 해당하는 필터가 없으므로 타깃에서 `X-Amzn-Mtls-*` 헤더를 보고 판단해야 합니다.
- 폐기 즉시 반영이 보안 요구사항이면 CRL 자동 갱신 파이프라인을 먼저 만들거나, 짧은 수명 인증서로 폐기 필요성을 없애야 합니다. 이 결정은 ALB와 NLB 모두에 해당합니다.

## 6. 요금·LCU Reservation, 트러블슈팅, 체크리스트

### 6.1 LCU와 NLCU — 네 차원과 세 차원

ALB는 **LCU**의 네 차원(새 연결, 활성 연결, 처리 바이트, 규칙 평가) 중 **가장 큰 하나**로 과금하고, NLB는 **NLCU**의 세 차원(새 연결/흐름, 활성 연결/흐름, 처리 바이트) 중 가장 큰 하나로 과금합니다.

| 차원 | ALB LCU 1개당 | NLCU 1개당 |
|---|---|---|
| 새 연결/흐름 | 초당 25개 | TCP 800, UDP 400, TLS 50, mTLS 25 |
| 활성 연결/흐름 | 분당 3,000개(mTLS 1,500) | TCP 100,000, UDP 50,000, TLS·mTLS 3,000 |
| 처리 바이트 | 시간당 1GB(Lambda 타깃 0.4GB) | 시간당 1GB |
| 규칙 평가 | 초당 1,000회(처음 10개 규칙 무료) | — |

- ALB 규칙 평가는 `요청률 × (처리 규칙 수 − 10)`이고, 규칙이 10개 이하면 이 차원은 무시됩니다.
- NLB QUIC 트래픽은 기존 **UDP LCU** 범위에서 계량됩니다.
- ALB mTLS는 활성 연결 차원이 1,500개로 줄고, 처리 바이트에 헤더로 삽입되는 인증서 메타데이터가 포함됩니다.
- Target Optimizer를 켠 타깃 그룹 트래픽은 일반 타깃 그룹보다 LCU를 더 사용합니다.

### 6.2 단가와 계산

2026년 12월 10일 가격 목록 파일로 확인한 `us-east-1`·`ap-northeast-2` 단가입니다(두 리전 동일).

| 구분 | 시간당 | 용량 단위 |
|---|---|---|
| ALB | `$0.0225` | LCU-h `$0.008` |
| NLB | `$0.0225` | NLCU-h `$0.006` |
| GWLB | `$0.0125` | GLCU-h `$0.004` |
| CLB | `$0.025` | 처리 GB당 `$0.008` |
| 신뢰 저장소(mTLS) | `$0.005` | 연결된 로드 밸런서당 |

LCU 예약을 쓰면 예약 LCU-h에 같은 단가(ALB `$0.008`, NLB `$0.006`)를 내고, 예약을 초과한 사용량만 추가로 냅니다. 신규 계정 무료 티어는 CLB와 ALB를 합쳐 월 750시간, ALB LCU 15개이고, 2025년 7월 15일 이후 신규 계정은 최대 `$200` 크레딧으로 받습니다.

문서의 예제로 감각을 잡아 보면 이렇습니다. 초당 새 연결 1개(2분 유지), 초당 5요청, 초당 300KB, 규칙 60개인 ALB는 처리 바이트 차원이 1.08 LCU로 가장 커서 `1.08 × $0.008 = $0.00864/시간`, 여기에 `$0.0225`를 더해 `$0.03114/시간`, 30일이면 **`$22.42/월`** 입니다. NLB에서 초당 TLS 새 연결 50개를 받으면 새 연결 차원이 정확히 1 NLCU라서 `$0.0285/시간`, 30일이면 **`$20.52/월`** 입니다.

### 6.3 LCU Reservation — 무엇으로 계산하고 무엇을 먼저 해야 하나

LCU Reservation은 로드 밸런서가 자동 스케일링하는 최소 용량을 미리 잡아 두는 기능입니다. 이벤트성 급증, 시작 시점에 바로 높은 용량이 필요한 마이그레이션, 피크가 반복되는 워크로드에 씁니다.

| 항목 | ALB | NLB |
|---|---|---|
| 계산에 쓰는 지표 | `PeakLCUs`(분당 Sum) | `Max(ProcessedBytes)` → 2.2Mbps = 1 LCU |
| 최소 예약 | 100 LCU | **2,750 LCU / 가용 영역** |
| 기본 쿼터 | 로드 밸런서당 15,000 LCU | 로드 밸런서·AZ당 45,000 LCU |
| 리전 예약 쿼터 기본값 | **0** | **0** |
| 지원 리전 | 전 리전 | 9개 리전(서울 없음) |

- **리전 예약 LCU 쿼터의 기본값이 0**이라, 처음 예약하려면 Service Quotas에서 리전 쿼터 증설을 먼저 받아야 합니다. 이 단계를 빼먹으면 요청이 실패하거나 오래 `pending`에 머뭅니다.
- ALB 예약은 리전 단위로 잡히고 **AZ에 균등 분배**됩니다. AZ마다 타깃이 고르게 있는지 먼저 확인해야 합니다. 요청은 선착순이고 보통 몇 분, 길면 몇 시간 걸립니다. 이전 요청이 `provisioned`나 `failed`가 되어야 갱신할 수 있고, **늘리는 건 횟수 제한이 없지만 줄이는 건 하루 두 번**까지입니다.
- 과금은 예약·프로비저닝된 용량에 대해 **취소·종료할 때까지 계속**됩니다. 지표는 `ConsumedLCUs`(과금용)가 아니라 `PeakLCUs`로 계산해야 하고, `ReservedLCUs`(분당 예약량), `CapacityUtilization`을 함께 봅니다. 상태는 `pending`, `provisioned`, `failed`, `rebalancing`입니다.
- NLB 예약은 리전이 제한됩니다 — 미국 동부(버지니아·오하이오), 오레곤, 홍콩, 싱가포르, 시드니, 도쿄, 프랑크푸르트, 아일랜드, 스톡홀름. **서울은 아직 포함되지 않습니다.**

```bash
# ALB LCU 예약 (100 LCU 예시)
aws elbv2 modify-capacity-reservation \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --minimum-load-balancer-capacity CapacityUnits=100
```

### 6.4 증상별 트러블슈팅

| 증상 | 원인과 해결 |
|---|---|
| 유휴 후 첫 요청에서 간헐적 502 | 백엔드 keep-alive가 ALB idle timeout(60초)보다 짧아 연결이 먼저 닫힘. Tomcat `keep-alive-timeout`을 75초처럼 크게, `max-keep-alive-requests`도 확인. HTTP/2 PING은 타이머를 갱신하지 않음 |
| 배포·스케일 인 중 5xx | 드레이닝 300초 안에 타깃이 연결을 끊음. graceful shutdown과 readiness 순서, 드레이닝 시간을 맞춤 |
| NLB에서 5분쯤 유휴 후 연결 끊김 | TCP idle timeout 350초. 클라이언트 TCP keepalive 또는 `tcp.idle_timeout.seconds` 조정(60~6,000초). 350초 초과 시 Nitro V6 ENI `TcpEstablishedTimeout`도 올림 |
| NLB 타깃에 사설 IP만 보임 | `ip` + TCP·TLS 기본값이 보존 꺼짐. 같은 VPC·피어링이면 `preserve_client_ip.enabled=true`, TGW·GWLB 경유면 PROXY Protocol v2 |
| PROXY Protocol v2 켠 뒤 헬스 체크 400 | 헬스 체크 연결에도 헤더가 붙음. 타깃 파서가 v2 헤더를 처리하는지 확인하거나 헬스 체크 포트 분리 |
| NLB mTLS에서 일부 클라이언트만 거절 | 액세스 로그 `tls_verify_status` 확인. `CertificateFilterNoMatch`면 필터·OR 규칙·EKU `clientAuth` 확인. 필터는 하나도 안 맞으면 거절 |
| ALB mTLS에서 폐기한 인증서가 계속 통과 | CRL은 스냅샷. S3만 바꿔도 반영 안 됨 → `add-trust-store-revocations` 재호출. Private CA CRL 생성 최대 30분·DER→PEM 변환 |
| JWT 검증을 붙였더니 전부 거절 | RS256만 지원, JWKS 150KB·10키 이하, HTTPS 리스너만. `exp`·`iss` 필수, 클레임 형식(단일/배열/공백 구분) 확인 |
| Target Optimizer 켠 뒤 503 | 에이전트가 control port에서 응답하지 않음. 헬스 체크 포트를 `TARGET_CONTROL_DATA_ADDRESS` 포트와 같게, 알고리즘은 round robin인지 확인 |
| 특정 AZ만 503(ALB) | cross-zone을 껐는데 그 AZ가 빔. 모든 타깃 그룹을 같은 AZ 집합으로 구성 |
| NLB 포트 할당 오류 | `PortAllocationErrors` 확인. 타깃 추가 또는 보조 IPv4(`secondary_ips.auto_assigned.per_subnet` 0~7, 내릴 수 없음) |
| LCU 예약이 실패·`pending` 지속 | 리전 예약 LCU 쿼터 기본 0. Service Quotas 증설 후 재요청, AZ별 타깃 균등 배치 |
| NLB 예약 요청이 안 됨 | 지원 리전 9개 밖(서울 포함). 최소 2,750 LCU/AZ 확인 |
| 이상 타깃인데 트래픽이 안 줄어듦 | anomaly mitigation은 `weighted_random`에서만, API 기본값 `off`. healthy 타깃 3개 이상 필요 |
| 청구서가 예상보다 큼 | NLB cross-zone AZ 간 전송 요금, mTLS(활성 연결 1,500/LCU), Target Optimizer 추가 LCU, 규칙 10개 초과 여부 확인 |

### 6.5 실무 체크리스트 12항목

1. 워크로드가 L7인지 L4인지, 고정 IP·PrivateLink가 필요한지로 ALB·NLB·GWLB를 골랐는가. 타깃 타입은 만든 뒤 바꿀 수 없다는 것을 반영했는가.
2. ALB idle timeout(기본 60초)보다 **애플리케이션 keep-alive를 크게** 잡았는가(Tomcat `keep-alive-timeout`, `max-keep-alive-requests`). HTTP/2 PING이 유휴 타이머를 갱신하지 않는다는 점을 스트리밍 설계에 반영했는가.
3. 클라이언트 keepalive(기본 3,600초)와 zonal shift 대응을 함께 봤는가 — 장애 조치가 빠르길 원하면 값을 낮췄는가.
4. 드레이닝 시간과 graceful shutdown 타임아웃을 맞췄는가. NLB에서만 `deregistration_delay.connection_termination.enabled`가 있다는 것을 알고 있는가.
5. 헬스 체크 기본값(간격 30초, 타임아웃 5초, 정상 5회, 비정상 2회)을 서비스 특성에 맞게 조정했는가. 모든 타깃이 unhealthy일 때 fail-open이 일어난다는 것을 모니터링에 반영했는가.
6. 라우팅 알고리즘을 요청 특성으로 골랐는가 — least outstanding은 HTTP/2→HTTP/1.1 변환을 여러 요청으로 세고 slow start를 못 쓴다.
7. ATW anomaly mitigation을 쓰려면 `weighted_random`이어야 한다는 것, healthy 타깃 3개 이상이 필요하다는 것을 확인했는가.
8. Target Optimizer는 동시성 상한이 낮은 워크로드에만, **타깃 그룹을 새로 만들 때** 켰는가. 켠 그룹은 round robin만 되고 LCU가 더 드는 것을 요금에 반영했는가.
9. NLB Client IP 보존 기본값(`ip` + TCP·TLS는 꺼짐)을 확인했는가. TGW·GWLB·PrivateLink·IPv6→IPv4 변환 등 보존 불가 조건이면 PROXY Protocol v2를 썼는가. 헬스 체크에도 헤더가 붙는 것을 타깃이 처리하는가.
10. NLB cross-zone 기본이 꺼짐이라는 것과 켤 때의 AZ 간 전송 요금, 꺼 둘 때 AZ별 동일 용량을 확인했는가. NLB idle timeout 350초(초과 시 ENI `TcpEstablishedTimeout`)와 UDP 120초 고정을 알고 있는가.
11. mTLS를 ALB verify로 할지 NLB verify로 할지 정하고, CRL 스냅샷 갱신 파이프라인(또는 짧은 수명 인증서)을 설계했는가. 로드 밸런서당 verify 리스너 2개, 신뢰 저장소 20개, 음수 시리얼 폐기 불가를 확인했는가.
12. LCU 예약이 필요하면 리전 쿼터(기본 0)를 먼저 올리고 `PeakLCUs`(NLB는 `Max(ProcessedBytes)`)로 용량을 산정했는가. NLB 예약이 서울에서 안 된다는 것과 최소 2,750 LCU/AZ를 확인했는가.

### 6.6 마무리

로드 밸런서 설계는 결국 **"기본값을 아는가"** 로 수렴합니다. ALB는 idle 60초·드레이닝 300초·헬스 체크 간격 30초이고, NLB는 TCP idle 350초·cross-zone 꺼짐·`ip` TCP/TLS client IP 보존 꺼짐입니다. 2025~2026년에 더해진 Target Optimizer, JWT 검증, Transforms, NLB mTLS·QUIC·가중 타깃 그룹은 이 기본값 위에 "무엇을 앞단에서 끝낼 것인가"를 선택할 수 있게 해 주지만, 그 선택마다 함께 못 쓰는 조합과 추가 요금이 붙습니다.

연결을 끊는 주체가 ALB인지 백엔드인지부터 구분하면 502·504·RST 진단이 빠르고, NLB에서 클라이언트 IP가 보이는지·cross-zone이 켜져 있는지·예약 LCU가 어느 리전에서 되는지까지 확인하면 장애와 청구서가 함께 안정됩니다. 이 글의 연결로는, 애플리케이션의 무중단 종료는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), VPC·NAT·PrivateLink는 [AWS VPC 네트워킹 실무 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/), 컨테이너 배포와 드레이닝은 [ECS Fargate 실무 설계](/posts/aws-ecs-fargate-architecture-deployment-scaling-design/), 앞단 DDoS·봇 방어는 [AWS WAF와 Shield 실무 설계](/posts/aws-waf-shield-bot-control-rate-limiting-design/), DNS 라우팅·헬스 체크는 [Route 53 실무 설계](/posts/aws-route53-dns-routing-health-checks-resolver-design/), API 인가·스로틀링은 [API Gateway 실무 설계](/posts/aws-api-gateway-http-rest-authorizer-throttling-design/), 긴 연결의 프로토콜 선택은 [SSE vs WebSocket](/posts/sse-vs-websocket-realtime-design/)에서 이어집니다.
