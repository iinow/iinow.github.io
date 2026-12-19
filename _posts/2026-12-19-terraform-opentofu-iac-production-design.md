---
layout: post
title: "Terraform·OpenTofu IaC 실무 설계 — S3 네이티브 상태 잠금, Ephemeral 시크릿, 상태 암호화, 리팩터링까지"
summary: "Terraform·OpenTofu IaC 실무 설계. S3 네이티브 상태 잠금과 DynamoDB 이전, ephemeral·write-only 시크릿, OpenTofu 상태 암호화·provider for_each, moved·import·removed 리팩터링과 drift 관리까지."
image: /img/og/terraform-opentofu-iac-production-design.png
image_alt: "Terraform·OpenTofu IaC 실무 설계 — S3 네이티브 상태 잠금, Ephemeral 시크릿, 상태 암호화, 리팩터링까지"
category: 개발
lang: ko
ref: terraform-opentofu-iac-production-design
---

<dl class="facts">
  <div><dt>Terraform</dt><dd>1.17.3</dd></div>
  <div><dt>OpenTofu</dt><dd>1.13.12</dd></div>
  <div><dt>S3 잠금</dt><dd>GA</dd></div>
  <div><dt>암호화</dt><dd>AES-GCM</dd></div>
</dl>

## IaC에서 상태 파일은 두 번째 데이터베이스다

Terraform이나 OpenTofu로 인프라를 관리하면 `terraform.tfstate`라는 JSON 파일이 진짜 자산이 됩니다. 어떤 리소스가 어떤 ID로 존재하는지, 어떤 의존성이 있는지, 리소스에 들어간 속성값이 무엇인지가 모두 이 파일에 들어 있습니다. 문제는 그 속성값 안에 데이터베이스 비밀번호, API 키, 프라이빗 키가 평문으로 섞여 있다는 점입니다. 상태 파일 하나를 읽을 수 있으면 인프라의 절반을 읽을 수 있습니다.

2026년 12월 기준 두 구현의 최신 버전은 Terraform **v1.17.3**(2026-12-02, 1.17.0은 2026-10-21)과 OpenTofu **v1.13.12**(2026-12-17, 1.13.0은 2026-09-30)입니다. OpenTofu 1.13.x는 2027-08-01까지, 1.12.x는 2027-02-01까지 지원되고 1.11은 2026-08-01에 지원이 끝났습니다. Terraform 1.17은 정책 엔진이 GA로 올라왔고 `-minimal-refresh`, `required_providers`의 변수·로컬 사용이 추가됐으며, OpenTofu 1.13은 계획 단계의 unknown 값을 줄이는 함수들과 린트 실험 기능을 내놨습니다.

이 글은 버전 소개가 아니라 운영 중인 IaC 저장소에서 바로 손대는 다섯 가지를 다룹니다.

1. S3 네이티브 상태 잠금(`use_lockfile`)과 DynamoDB에서의 무중단 이전
2. `ephemeral` 값과 write-only 속성(`*_wo`)으로 시크릿을 state·plan 밖으로 빼는 법
3. OpenTofu 고유 기능인 상태·plan 암호화(`encryption` 블록)와 provider `for_each`
4. `moved`·`import`·`removed` 블록과 `-refresh-only`를 이용한 선언형 리팩터링·drift 관리
5. state 경계 설계, 버전 고정, 역할 분리, CI/CD 체크리스트

컨테이너 이미지 빌드·배포 파이프라인은 [Spring Boot Docker 이미지 최적화 실무](/posts/spring-boot-docker-image-optimization/), 배포 자격 증명은 [GitHub Actions CI/CD 실무 설계](/posts/github-actions-cicd-security-optimization/)에서 이어집니다.

## 1. S3 네이티브 상태 잠금 — DynamoDB를 떼어내는 법

### 1.1 상태 파일은 잠금 없이 동시에 쓰면 안 된다

`terraform plan`과 `apply`는 state를 읽고, 메모리에서 계산한 뒤, 다시 씁니다. 두 실행이 같은 state를 동시에 읽으면 나중에 쓴 쪽이 먼저 쓴 리소스 기록을 덮어씁니다. 그래서 Terraform은 오래전부터 DynamoDB 테이블의 `LockID`(파티션 키, 문자열) 항목으로 잠금을 걸어 왔습니다. 상태 저장소는 S3인데 잠금 저장소는 DynamoDB인, 관리 대상이 둘로 나뉜 구조였습니다.

Terraform **1.10**(2024-11-27)이 S3 백엔드에 실험적 `use_lockfile`을 추가했고, **1.11.0**(2025-02-27)에서 이 기능이 GA로 올라가면서 `dynamodb_table`과 `dynamodb_endpoint`가 deprecated가 됐습니다. OpenTofu는 **1.10**에서 `use_lockfile`을 받아들였고, S3의 조건부 쓰기(`If-None-Match`) 헤더를 이용해 잠금 객체를 만듭니다.

동작은 단순합니다. state 객체 옆에 같은 경로에 `<key>.tflock` 잠금 객체를 조건부 PUT으로 만듭니다. 이미 잠금 객체가 있으면 S3는 `412 Precondition Failed`를 돌려주고, 테라폼은 잠금 정보를 출력하며 멈춥니다. 작업이 끝나면 잠금 객체를 DELETE 합니다. DynamoDB 테이블, 용량 모드, IAM 권한이 하나로 줄어드는 셈입니다.

```hcl
terraform {
  backend "s3" {
    bucket       = "acme-tfstate-prod"
    key          = "app/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    encrypt      = true
    kms_key_id   = "arn:aws:kms:ap-northeast-2:111122223333:key/00000000-0000-0000-0000-000000000000"
  }
}
```

- **버킷 버저닝은 켜 둡니다.** state 객체를 실수로 덮거나 지웠을 때 이전 버전으로 되돌릴 수 있는 마지막 수단입니다.
- **SSE-KMS를 함께 씁니다.** `encrypt = true`와 `kms_key_id`를 지정하면 저장 시 암호화됩니다. 다만 이건 S3에 저장된 바이트에 대한 암호화라서, 읽을 권한이 있는 사람에게는 state가 그대로 보입니다. 이 한계는 3절의 OpenTofu 상태 암호화와 2절의 ephemeral 값으로 다룹니다.
- **`-lock-timeout=5m`** 처럼 대기 시간을 주면 동시 실행이 왔을 때 즉시 실패하지 않고 잠금이 풀리기를 기다립니다. CI에서 plan과 apply가 겹칠 수 있는 파이프라인에 유용합니다.
- **잠금이 남아 있을 때**는 에러 메시지에 찍힌 Lock ID를 확인하고, 실행 중인 작업이 없는지 본 뒤 `terraform force-unlock <LOCK_ID>`로 해제합니다. 남의 잠금을 강제로 푸는 일은 마지막 수단입니다.
- **버저닝이 켜진 버킷**에서는 잠금 객체의 생성·삭제마다 새 버전이 쌓입니다. OpenTofu 문서는 잠금 객체의 오래된 버전을 정리하는 S3 라이프사이클 규칙을 권장합니다.

### 1.2 잠금 파일과 state 파일의 IAM 권한을 나눈다

`use_lockfile = true`일 때 필요한 권한은 객체마다 다릅니다. state 파일 자체는 지우지 않으므로 `s3:DeleteObject`가 필요 없지만, 잠금 파일은 작업이 끝날 때 삭제해야 하므로 `s3:DeleteObject`가 필요합니다.

| 객체 | 필요한 S3 action |
|---|---|
| 버킷 (`s3:prefix` 조건) | `s3:ListBucket` |
| state `<key>` | `s3:GetObject`, `s3:PutObject` |
| 잠금 `<key>.tflock` | `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` |

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-tfstate-prod",
      "Condition": { "StringEquals": { "s3:prefix": "app/" } }
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::acme-tfstate-prod/app/terraform.tfstate"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-tfstate-prod/app/terraform.tfstate.tflock"
    }
  ]
}
```

state 경로와 잠금 경로를 별도 Statement로 두는 게 핵심입니다. `s3:DeleteObject`를 state 경로에까지 허용하면 실수나 스크립트 버그 하나로 상태 파일을 지울 수 있게 됩니다. 워크스페이스를 쓴다면 state 경로가 `env:/<workspace>/<key>` 형태로 늘어나므로, `env:/*/app/terraform.tfstate`와 `.tflock` 경로를 함께 넣어야 합니다.

### 1.3 DynamoDB에서의 무중단 이전

이미 DynamoDB 잠금을 쓰는 저장소라면 한 번에 바꾸지 말고 두 잠금을 함께 거는 기간을 둡니다. Terraform 1.11과 OpenTofu 1.10 모두 `use_lockfile = true`와 `dynamodb_table`을 동시에 지정하는 전환 경로를 지원합니다. 백엔드 설정을 바꾼 뒤에는 `terraform init -reconfigure`(또는 `tofu init -reconfigure`)로 백엔드를 다시 초기화합니다.

```hcl
terraform {
  backend "s3" {
    bucket         = "acme-tfstate-prod"
    key            = "app/terraform.tfstate"
    region         = "ap-northeast-2"
    use_lockfile   = true
    dynamodb_table = "acme-tfstate-lock" # 전환 기간에만 유지
  }
}
```

```mermaid
sequenceDiagram
  participant CI as CI runner
  participant TF as Terraform or OpenTofu
  participant S3 as S3 backend
  CI->>TF: terraform plan
  TF->>S3: PUT app/terraform.tfstate.tflock
  alt 잠금 파일 없음
    S3-->>TF: 200 Created
    TF->>TF: 계획 계산
    TF->>S3: PUT app/terraform.tfstate
    TF->>S3: DELETE app/terraform.tfstate.tflock
  else 잠금 파일 있음
    S3-->>TF: 412 Precondition Failed
    TF->>TF: lock-timeout 동안 대기 후 Lock Info 출력
  end
```

- **전환 기간**에는 두 잠금 중 하나라도 이미 잡혀 있으면 잠금을 얻지 못합니다. OpenTofu 문서는 S3 잠금을 먼저 시도하고 이어서 DynamoDB 잠금을 잡아, 둘 다 성공해야 잠금을 얻은 것으로 본다고 설명합니다. 구버전 러너가 DynamoDB만 보고 있어도 동시 실행이 막히는 이유입니다.
- **제거 시점**은 모든 러너와 모든 브랜치 환경이 1.11(Terraform) 또는 1.10(OpenTofu) 이상으로 올라온 뒤입니다. `dynamodb_table`을 지우고 다시 `init -reconfigure`를 한 다음, 며칠 동안 아무 이상이 없으면 그때 DynamoDB 테이블을 지웁니다.
- **한 번에 바꾸는 건 위험합니다.** `dynamodb_table`을 빼고 `use_lockfile`만 넣으면, 아직 구버전 설정을 쓰는 CI 잡이나 동료의 로컬이 DynamoDB로 잠금을 잡는 사이 새 설정이 S3 잠금을 잡아 같은 state에 동시 접근이 생길 수 있습니다.

## 2. 시크릿을 state에서 걷어내기 — ephemeral 값과 write-only 속성

### 2.1 `sensitive = true`는 가림이지 삭제가 아니다

변수나 출력에 `sensitive = true`를 붙이면 CLI 출력에서 값이 `(sensitive value)`로 가려집니다. 하지만 Terraform 문서가 직접 말하듯이 민감한 변수의 값은 여전히 state에 저장됩니다. state를 열어 보면 `password`가 그대로 들어 있고, plan 파일에도 남습니다. state 버킷을 읽을 수 있는 사람, CI 로그에 plan을 덤프하는 스크립트, 로컬 `terraform.tfstate.backup`이 모두 노출 경로입니다.

시크릿이 state에 닿지 않게 하는 수단은 두 가지가 더 있습니다.

| 수단 | state·plan 저장 | CLI 출력 | 쓸 수 있는 곳 |
|---|---|---|---|
| `sensitive = true` | 평문 저장 | 가림 | 어디든 |
| `ephemeral` | 저장 안 함 | 가림·참조 제한 | ephemeral 리소스·변수·출력, local, provider, provisioner, connection, write-only 속성 |
| write-only `*_wo` | 저장 안 함(버전만) | 가림 | `*_wo`를 선언한 리소스 속성 |

### 2.2 Ephemeral 값 — Terraform 1.10

Terraform **1.10**(2024-11-27)이 `ephemeral`이라는 새 개념을 넣었습니다. ephemeral 리소스(데이터 소스와 비슷하지만 매 단계에서 다시 읽고 state에 저장되지 않음)와 ephemeral 입력 변수·출력이 그것입니다. ephemeral 값은 메모리에만 존재하고 plan 파일과 state 파일 어디에도 기록되지 않습니다.

ephemeral 값은 아무 데나 넣을 수 없습니다. Terraform 문서가 허용하는 문맥은 ephemeral 리소스의 인자, ephemeral 변수·출력, `locals`, provider 설정, provisioner, 리소스의 `connection` 블록, 그리고 write-only 속성입니다. 일반 리소스의 일반 속성에 넣으면 plan 오류가 납니다. 일반 값으로 바꿔야 하는 자리(예: `count` 조건)에서는 ephemeral 값을 `null`로 바꿔 주는 `ephemeralasnull()` 함수를 씁니다.

```hcl
variable "db_password" {
  type      = string
  ephemeral = true
}

ephemeral "aws_secretsmanager_secret_version" "db" {
  secret_id = aws_secretsmanager_secret.db.id
}

resource "aws_db_instance" "main" {
  identifier              = "app-prod"
  engine                  = "postgres"
  instance_class          = "db.r7g.large"
  username                = "app"
  password_wo             = ephemeral.aws_secretsmanager_secret_version.db.secret_string
  password_wo_version     = 1
  skip_final_snapshot     = true
}
```

### 2.3 Write-only 속성 — Terraform 1.11

Terraform **1.11**(2025-02-27)은 관리 리소스에 write-only 속성(`*_wo`)을 추가했습니다. provider가 리소스를 만들거나 바꿀 때 값을 받아 쓰고, Terraform은 그 값을 plan·state에 저장하지 않고 버립니다. write-only 속성은 ephemeral 값과 일반 값 둘 다 받을 수 있습니다.

여기에 함정이 하나 있습니다. state에 값을 저장하지 않으니 Terraform은 write-only 속성이 바뀐 것을 알 수 없고, plan에서 diff도 만들지 못합니다. 그래서 provider는 짝이 되는 버전 인자(`*_wo_version`)를 두고, 사용자는 값을 바꿀 때 그 숫자를 올려서 회전을 알립니다.

```hcl
ephemeral "random_password" "db_password" {
  length = 24
}

resource "aws_secretsmanager_secret_version" "db_password" {
  secret_id                = aws_secretsmanager_secret.db.id
  secret_string_wo         = ephemeral.random_password.db_password.result
  secret_string_wo_version = 1 # 비밀번호를 바꿀 때 2, 3으로 올린다
}
```

- AWS provider **5.88.0**부터 `aws_db_instance.password_wo`, `aws_secretsmanager_secret_version.secret_string_wo`, `aws_rds_cluster.master_password_wo`, `aws_ssm_parameter.value_wo` 등이 지원됩니다. 어떤 속성이 write-only인지는 Terraform Registry의 리소스 문서에서 확인합니다.
- 값이 state에 없으므로 provider는 매 작업마다 write-only 값을 받습니다. 버전 인자를 올리지 않으면 회전이 일어나지 않고, 올리면 실제로 비밀번호가 바뀝니다.
- 이미 평문으로 state에 남은 `password` 속성이 있다면, `password_wo`로 옮긴 뒤 이전 값이 남은 state 백업과 버킷 버전을 정리해야 합니다. 속성 이름을 바꾸는 것만으로는 이미 기록된 값이 지워지지 않습니다.

```mermaid
sequenceDiagram
  participant CI as CI runner with OIDC
  participant TF as Terraform
  participant SM as Secrets Manager
  participant AWS as AWS API
  CI->>TF: terraform apply
  TF->>SM: ephemeral 리소스로 시크릿 읽기
  SM-->>TF: 평문 값, 메모리에만 유지
  TF->>AWS: password_wo 전달
  AWS-->>TF: 리소스 생성 완료
  TF->>TF: state와 plan에는 *_wo_version만 기록
  Note over TF,AWS: 시크릿은 state, plan, CLI 출력에 남지 않음
```

### 2.4 OpenTofu 1.11의 ephemeral·write-only

OpenTofu는 **1.11.0**(2025-12-09)에서 ephemeral 리소스와 write-only 속성을 받아들였습니다. 속성 이름은 provider마다 조금 다릅니다. 예를 들어 Kubernetes provider의 Secret 리소스는 `data_wo`와 `data_wo_revision`을 씁니다. 같은 릴리스에서 `lifecycle` 블록에 `enabled = false`로 리소스를 조건부로 끄는 `enabled` 메타 아규먼트도 추가됐습니다.

OpenTofu 1.11에서 달라진 점이 하나 더 있습니다. ephemeral 변수의 값은 plan 파일에 저장할 수 없으므로, 저장된 plan 파일을 `tofu apply planfile`로 실행할 때 `-var`와 `-var-file`로 ephemeral 변수 값을 다시 넘길 수 있게 됐습니다. 이때 일반 변수에 plan 시점과 다른 값을 주면 에러가 나므로, CI에서는 plan과 apply 사이에 `TF_VAR_` 환경변수가 같은지 확인해야 합니다.

- provider가 ephemeral 리소스와 write-only 속성을 실제로 선언했는지 릴리스 노트와 registry 문서로 확인합니다. provider 버전을 올리지 않으면 속성 자체가 없습니다.
- OpenTofu 1.11은 `terraform` 함수 이름 대신 `tofu` 명령을 쓰지만 HCL과 `.tf` 파일은 그대로 읽습니다. 두 도구를 섞어 쓰는 팀이라면 lock 파일(`.terraform.lock.hcl`)과 provider registry 주소가 도구마다 기본값이 다르다는 점을 기억합니다.

## 3. OpenTofu 고유 기능 — 상태 암호화와 provider for_each

### 3.1 상태·plan 암호화 — `encryption` 블록

Terraform에는 state 파일 내용을 클라이언트에서 암호화하는 기능이 없습니다. S3 SSE-KMS는 저장소 수준 암호화라서 state 버킷을 읽을 수 있는 주체에게는 평문으로 풀려 보이고, 로컬 plan 파일·백업 파일은 아예 평문입니다. OpenTofu는 **1.7**부터 `encryption` 블록(또는 `TF_ENCRYPTION` 환경변수)으로 state와 plan을 클라이언트에서 암호화합니다.

구조는 key provider와 method 두 단계입니다. key provider가 데이터 암호화 키를 만들고(또는 KMS 키로 감싸고), `method "aes_gcm"`이 그 키로 state와 plan을 암호화합니다. `state`, `plan`, `remote_state_data_sources` 블록이 각각 어떤 method를 쓸지 정합니다. 환경변수와 코드에 둘 다 있으면 환경변수가 우선하며 병합됩니다.

```hcl
terraform {
  encryption {
    key_provider "aws_kms" "state" {
      kms_key_id               = "arn:aws:kms:ap-northeast-2:111122223333:key/11111111-1111-1111-1111-111111111111"
      region                   = "ap-northeast-2"
      key_spec                 = "AES_256"
      encrypted_metadata_alias = "app-prod-state"
      encryption_context = {
        Environment = "prod"
        Application = "app"
      }
    }

    method "aes_gcm" "state" {
      keys = key_provider.aws_kms.state
    }

    state {
      method   = method.aes_gcm.state
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state
      enforced = true
    }

    remote_state_data_sources {
      default {
        method = method.aes_gcm.state
      }
    }
  }
}
```

- **key provider 종류** — `pbkdf2`(패스프레이즈 16자 이상, 반복 200,000 이상 기본 600,000, 키 길이 기본 32바이트), `aws_kms`, `gcp_kms`, `azure_vault`, `openbao`(Vault 1.14 호환 transit), `external`(직접 만든 프로그램)이 있습니다.
- **KMS 계열은 state·plan마다 새 데이터 키를 만든다.** OpenTofu 문서는 state 파일마다 별도 KMS 키를 쓸 것을 권장합니다. state끼리 암호학적으로 분리되고 KMS 접근 제어로 파일 단위 권한을 걸 수 있습니다.
- **aes_gcm 키 길이는 16·24·32바이트**입니다. AES-GCM은 같은 키로 암호화한 데이터 양이 한도(“키 포화”)에 가까워지면 안전성이 떨어지므로, KMS 키 자동 회전을 켜거나 `pbkdf2`·KMS 조합에 `fallback` 롤오버를 준비합니다.
- **`enforced = true`** 는 `TF_ENCRYPTION` 없이 코드 설정도 빠졌을 때 평문으로 쓰이는 것을 막는 안전장치입니다. CI에만 환경변수로 키 설정을 주는 구성이라면 반드시 켭니다.
- **`remote_state_data_sources`** 는 다른 프로젝트의 state를 `terraform_remote_state` 데이터 소스로 읽을 때의 복호화 방법을 정합니다. 프로젝트마다 `default` 또는 데이터 소스 이름별로 method를 따로 지정할 수 있습니다.
- **암호화가 막아 주지 않는 것** — 데이터 유실, 오래된 state·plan을 다시 들이미는 재생 공격, 그리고 `tofu` 명령을 실행하는 사람의 접근입니다. 여러 사람이 state에 접근해야 한다면 OpenTofu 문서도 권하듯 운영 plan·apply를 CI에서 실행합니다.

#### 키 이름을 바꾸거나 키를 회전할 때

암호화된 state에는 메타데이터가 함께 저장되고, 그 안에 key provider와 method의 이름이 들어갑니다. 그래서 암호화를 켠 뒤 key provider 이름을 바꾸면 복호화에 실패합니다. 두 가지 방법으로 피합니다.

1. **`encrypted_metadata_alias`** (OpenTofu 1.9+) — key provider에 고정 별칭을 줘서 설정 이름과 별개로 저장합니다. 위 예시의 `"app-prod-state"`가 그 역할입니다. 두 프로젝트가 같은 state를 읽을 때 key provider 이름이 달라도 이 별칭이 같으면 복호화됩니다.
2. **`fallback` 블록** — 새 method를 주 method로 두고 이전 method를 `fallback`에 적습니다. OpenTofu는 새 method로 읽다 실패하면 fallback으로 다시 읽고, 저장할 때는 항상 새 method로 씁니다.

```hcl
state {
  method = method.aes_gcm.new_method
  fallback {
    method = method.aes_gcm.old_method
  }
}
```

#### 평문 state에서 암호화로 이전하기

이미 평문 state가 있는 저장소에서 `encryption` 블록만 켜면 OpenTofu는 평문 state를 읽기를 거부합니다. 조작된 평문을 읽지 않게 하는 보호 장치입니다. 이전 절차는 다음과 같습니다.

1. state 파일과 키를 먼저 백업하고 복구 절차를 점검합니다.
2. `method "unencrypted" "migrate" {}`를 추가하고, `state` 블록의 method를 새 `aes_gcm` method로 두면서 `fallback { method = method.unencrypted.migrate }`를 넣습니다.
3. `tofu apply`를 실행하면 state가 암호화되어 다시 쓰입니다. OpenTofu 1.9부터는 리소스 변경이 없어도 암호화 설정 변경이 자동 적용됩니다.
4. `fallback` 블록을 빼고 `enforced = true`를 켭니다. `plan` 블록도 같은 순서로 옮깁니다.

되돌릴 때는 반대로 원래 method를 `fallback`에 두고 주 method를 `method.unencrypted.migrate`로 바꿔 `tofu apply`합니다. 이전이 끝나기 전에는 원래 method 설정을 지우면 안 됩니다.

```mermaid
flowchart TD
  A["tofu plan / apply"] --> M["method aes_gcm"]
  K1["key_provider aws_kms"] --> M
  K2["key_provider pbkdf2"] --> M
  K3["key_provider openbao"] --> M
  M --> ST["state 파일 암호화"]
  M --> PL["plan 파일 암호화"]
  M --> RS["remote_state_data_sources"]
  ST --> F{"새 method로 복호화 성공?"}
  F -->|"예"| OK["읽기 성공, 저장은 새 method"]
  F -->|"아니오"| FB["fallback method로 재시도"]
  FB --> OK
```

### 3.2 Provider `for_each` — OpenTofu 1.9+, Terraform에는 없다

리전마다 같은 인프라를 배포할 때 예전에는 `provider "aws"` 블록을 리전 수만큼 alias로 복사하거나 루트 모듈을 리전별로 나눠야 했습니다. OpenTofu **1.9.0**(2025-01-09)은 alias가 붙은 provider 설정에 `for_each`를 허용해 이 중복을 없앴습니다. Terraform에는 2026년 12월 기준 같은 기능이 없습니다. Terraform 1.17이 `required_providers` 안에서 `const = true` 변수와 로컬을 쓸 수 있게 한 것(#39153)은 provider 버전·source를 정하는 이야기이지 provider 인스턴스 반복이 아닙니다.

```hcl
variable "regions" {
  type    = set(string)
  default = ["ap-northeast-2", "us-east-1"]
}

variable "disabled_regions" {
  type    = set(string)
  default = []
}

provider "aws" {
  alias    = "by_region"
  for_each = var.regions
  region   = each.value
}

module "deploy" {
  source    = "./deploy"
  for_each  = setsubtract(var.regions, var.disabled_regions)
  providers = { aws = aws.by_region[each.key] }
}
```

- **alias 필수** — 기본 provider 설정은 정확히 하나여야 하므로 `for_each`는 alias가 있는 설정에만 붙일 수 있습니다.
- **정적 값만** — `for_each`에는 변수·로컬처럼 정적으로 알 수 있는 값만 옵니다. 데이터 소스나 리소스 속성에 의존하는 표현식은 아직 쓸 수 없습니다.
- **provider 참조는 정적, 인스턴스 키만 동적** — 리소스에서는 `provider = aws.by_region[each.key]`처럼 씁니다. 같은 provider 설정 블록 아래 인스턴스마다 다른 리소스 인스턴스를 붙일 수 있습니다.
- **`disabled_regions`로 해제한다** — provider 인스턴스는 그 리소스를 destroy할 때도 필요합니다. 리소스 `for_each`와 provider `for_each`가 같은 집합이면 리전을 빼는 순간 provider도 사라져 destroy가 불가능해집니다. 그래서 리소스 쪽 `for_each`는 `setsubtract(var.regions, var.disabled_regions)`처럼 provider보다 한 단계 늦게 줄입니다. 리전을 없앨 때는 먼저 `disabled_regions`에 추가해 리소스를 지우고, 다음 라운드에서 `regions`에서 뺍니다. OpenTofu는 리소스 `for_each`가 provider `for_each`와 정확히 같으면 경고합니다.
- **모듈에는 개별 provider만** — provider 집합을 통째로 모듈에 넘기는 기능은 아직 없습니다. `providers` 맵으로 인스턴스 하나씩 넘깁니다.

## 4. 선언형 리팩터링과 drift — moved, import, removed, refresh-only

### 4.1 `moved` — 이름을 바꿔도 destroy하지 않는다

리소스 이름을 바꾸거나 모듈 안으로 옮기면 Terraform은 기존 리소스를 지우고 새로 만드려 합니다. `moved` 블록(Terraform **1.1**+)은 이전 주소에서 새 주소로 state를 옮기라고 선언합니다. plan에는 `has moved to`만 찍히고 destroy는 0건이어야 정상입니다.

```hcl
moved {
  from = aws_s3_bucket.bucket
  to   = aws_s3_bucket.exports
}

moved {
  from = aws_instance.web[0]
  to   = aws_instance.web["api"]
}

moved {
  from = module.db
  to   = module.orders_db
}
```

- 모듈 추출(`aws_db_instance.orders` → `module.db.aws_db_instance.orders`), 모듈 호출 이름 변경, `count`에서 `for_each`로 전환까지 같은 블록으로 다룹니다.
- `moved` 블록은 사슬로 이어집니다. `a → b`, `b → c`가 있으면 state의 `a`는 `c`로 해석됩니다.
- **공유 모듈에서는 오래 남긴다.** 다른 팀이 소비하는 모듈에서 `moved`를 먼저 지우면, 아직 적용하지 않은 소비자는 업그레이드하는 순간 destroy+recreate를 맞습니다. 루트 모듈에서는 모든 환경에 적용된 뒤 지워도 됩니다.
- `from`이 아직 설정에 살아 있으면 에러가 납니다. 리소스 타입 자체를 바꾸는 이동은 provider가 허용한 쌍만 지원하므로, 보통은 `removed`와 `import` 조합으로 갑니다.

### 4.2 `import` — 기존 리소스를 선언형으로 편입한다

콘솔에서 만든 버킷이나 다른 도구가 만든 리소스를 state로 가져오는 명령은 오래도록 `terraform import` 하나였습니다. **1.5**에서 추가된 `import` 블록은 이걸 설정 파일로 옮겨 plan·apply와 같은 검토 흐름에 올립니다. 이미 state에 있는 리소스는 건너뛰므로 여러 번 실행해도 결과가 같습니다.

```hcl
import {
  to = aws_s3_bucket.exports
  id = "orders-exports-prod"
}

resource "aws_s3_bucket" "exports" {
  bucket = "orders-exports-prod"
}
```

- `terraform plan -generate-config-out=generated.tf`로 import 대상의 `resource` 블록 초안을 받을 수 있습니다. 생성된 파일에는 provider가 돌려준 기본값·계산 값까지 다 들어 있으므로, 리터럴을 참조로 바꾸고 불필요한 속성을 덜어 낸 다음 plan이 import만 보여 주고 변경 0건이 될 때까지 맞춥니다.
- **1.7**부터 `import` 블록에 `for_each`를 쓸 수 있어 비슷한 리소스 여러 개를 한 블록으로 가져옵니다.
- `import` 블록은 루트 모듈에만 둘 수 있습니다.
- plan에 replacement가 보이면 설정이 실제 리소스를 아직 정확히 기술하지 못한 것입니다. 그 상태로 apply하면 안 됩니다.

### 4.3 `removed` — 파괴하지 않고 관리만 놓는다

`s3://` 버킷을 다른 팀이 관리하게 넘기거나, 리소스를 Terraform 밖으로 꺼내고 싶을 때 예전에는 `terraform state rm`을 썼습니다. 이 명령은 검토 없이 state를 즉시 고칩니다. **1.7**의 `removed` 블록은 같은 일을 설정으로 선언하고 plan에 미리 보여 줍니다.

```hcl
removed {
  from = aws_s3_bucket.legacy_reports

  lifecycle {
    destroy = false
  }
}
```

- `lifecycle.destroy`를 생략하거나 `true`로 두면 state에서 빼면서 실제 리소스도 파괴합니다. 리소스 블록을 그냥 지우는 것과 같지만 의도가 명시됩니다. 관리만 놓으려면 `destroy = false`입니다.
- `from`에는 인스턴스 키(`[0]` 같은 것)를 쓸 수 없습니다. `for_each` 인스턴스 하나만 빼는 데는 쓰지 못하고, 리소스 전체에 적용됩니다.
- 리소스 블록에서 그 리소스를 가리키는 참조를 지워야 합니다. `terraform validate`로 남은 참조를 찾을 수 있습니다.
- state를 둘로 쪼갤 때는 이 순서를 지킵니다. 새 설정에 `import`를 넣고 plan으로 확인만 한 뒤, 옛 설정에 `removed`(`destroy = false`)를 넣어 먼저 apply합니다. 그다음 새 설정을 apply해 가져옵니다. 두 state가 같은 리소스를 동시에 관리하는 구간을 만들지 않는 게 핵심입니다.

### 4.4 drift는 `plan -refresh-only`로 검토한다

콘솔에서 누가 보안 그룹을 바꾸거나 태그를 뗐다면 state와 실제 인프라가 어긋납니다. `terraform refresh`는 이 차이를 검토 없이 state에 덮어씁니다. 대신 `terraform plan -refresh-only`로 실제 인프라 기준의 변경을 먼저 보고, 의도한 변경이면 `terraform apply -refresh-only`로 받아들입니다.

- **`plan -refresh-only`** 는 state를 실제 값으로 맞췄을 때 무엇이 달라지는지 plan으로 보여 줍니다. plan에 나온 값이 콘솔에서 누가 바꾼 값이라면, 코드를 고쳐서 반영할지 되돌릴지 정합니다.
- **Terraform 1.17의 `-minimal-refresh`** 는 변경이 예정된 리소스만 refresh합니다. 큰 state에서 plan 속도를 줄일 때 씁니다. 전체 drift를 보는 `-refresh-only`와는 목적이 다릅니다.
- **drift 감지 자동화** — CI에서 주기적으로 `plan -refresh-only -detailed-exitcode`를 돌리면 차이가 있을 때 종료 코드 2로 알려 줄 수 있습니다. 누가 콘솔에서 바꿨는지를 코드 리뷰에서 잡아내는 용도입니다.

```mermaid
flowchart TD
  A["state 변경이 필요하다"] --> B{"무엇을 하려는가"}
  B -->|"이름·모듈 경로 변경"| C["moved 블록"]
  B -->|"기존 리소스 편입"| D["import 블록"]
  B -->|"관리만 해제"| E["removed + destroy = false"]
  B -->|"실제로 폐기"| F["리소스 블록 삭제 또는 removed"]
  B -->|"실제 값과 비교"| G["plan -refresh-only"]
  C --> H["plan에서 has moved 확인, destroy 0"]
  D --> I["plan에서 import 확인, 변경 0"]
  E --> J["plan에서 will not be destroyed 확인"]
```

## 5. 모듈·state 경계, CI/CD, 체크리스트

### 5.1 state를 쪼개는 기준

state 하나에 모든 리소스를 넣으면 모든 변경이 같은 잠금을 잡고, 같은 blast radius를 가진 계획이 됩니다. 실무에서는 환경과 계층으로 쪼갭니다.

| 계층 | 예시 리소스 | 변경 빈도 | 접근 권한 |
|---|---|---|---|
| bootstrap | state 버킷, KMS 키, OIDC 신뢰 | 거의 없음 | 플랫폼 |
| network | VPC, 서브넷, 라우팅, 방화벽 | 낮음 | 네트워크 |
| data | RDS, ElastiCache, S3 | 낮음 | DBA·보안 |
| app | ECS·EKS, ALB, IAM 역할 | 높음 | 앱 팀 |

- **환경마다 별도 state**(dev, staging, prod)를 두고 계정이나 버킷을 분리합니다. prod state 버킷에는 prod 배포 역할만 접근하게 합니다.
- **계층 간 값은 `terraform_remote_state`나 SSM Parameter·Secrets Manager로 넘깁니다.** 다른 계층의 state를 직접 수정하지 않습니다.
- **작은 계층일수록 바뀌는 빈도가 높은 리소스**를 둡니다. plan 시간과 잠금 대기가 줄고, 앱 배포 중에 네트워크 state를 잠글 일이 없어집니다.

### 5.2 버전 고정과 역할 분리

```hcl
terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
```

- **`required_version`으로 도구 버전을 못 박습니다.** `use_lockfile`(Terraform 1.11 GA, OpenTofu 1.10), write-only 속성(Terraform 1.11, OpenTofu 1.11)을 쓰려면 그 이상이 먼저입니다. OpenTofu로 옮기는 팀은 `required_version`이 Terraform 버전 제약과 충돌하지 않는지 확인합니다.
- **provider 버전은 `~>`로 마이너 범위를 고정**하고 lock 파일을 커밋합니다. `init -upgrade`는 의도한 PR에서만 돌립니다.
- **state 버킷 역할과 배포 역할을 분리합니다.** 백엔드의 `assume_role`은 state 버킷의 읽기·쓰기·잠금 권한만 갖고, provider의 `assume_role`은 실제 워크로드를 배포하는 역할입니다.

```hcl
terraform {
  backend "s3" {
    bucket       = "acme-tfstate-prod"
    key          = "app/prod/terraform.tfstate"
    region       = "ap-northeast-2"
    use_lockfile = true
    assume_role {
      role_arn = "arn:aws:iam::111122223333:role/tfstate-access"
    }
  }
}

provider "aws" {
  region = "ap-northeast-2"
  assume_role {
    role_arn = "arn:aws:iam::111122223333:role/app-prod-deploy"
  }
}
```

### 5.3 CI/CD에 연결하기

- **PR에서는 plan까지, apply는 main에서만.** plan 결과를 사람이 검토한 뒤 main 브랜치의 apply가 저장된 plan을 실행하도록 합니다. 저장된 plan에는 시크릿이 들어 있을 수 있으니(ephemeral·write-only가 아닌 값) 아티팩트 접근을 제한하거나 OpenTofu plan 암호화를 함께 씁니다.
- **OIDC로 단기 자격 증명을 받습니다.** 장기 AWS 액세스 키를 저장소 시크릿에 두지 않습니다. GitHub Actions에서 OIDC 신뢰 정책과 불변 subject 클레임을 다루는 방법은 [GitHub Actions CI/CD 실무 설계](/posts/github-actions-cicd-security-optimization/)에 정리했습니다.
- **동시 실행을 직렬화합니다.** CI의 동시성 그룹으로 같은 환경의 apply를 하나만 돌게 하고, `-lock-timeout=5m`으로 잠금 대기를 둡니다. 잠금 파일은 CI가 아니더라도 사람이 로컬에서 실행할 때를 막아 줍니다.
- **검증 단계를 고정합니다.** `terraform fmt -check -recursive`, `terraform validate`, `terraform plan` 순서로 돌리면 포맷·문법·계획 오류를 PR에서 걸러 냅니다. `tofu`도 명령만 빼면 같습니다.
- **시크릿의 수명 주기를 분리합니다.** Terraform은 리소스를 만들 때 필요한 초기 비밀번호를 write-only 속성으로 넘기고, 애플리케이션이 런타임에 시크릿을 다시 읽는 쪽은 [Spring AWS Secrets Manager 재시작 없이 다시 읽기](/posts/spring-aws-secrets-manager-reload/)에서 다룹니다.
- **인프라 변경과 배포를 분리합니다.** 인프라를 먼저 올리고 애플리케이션 배포는 [피처 플래그와 점진적 배포 실무 설계](/posts/feature-flags-progressive-delivery-design/)의 카나리·블루그린으로 통제하면, IaC plan의 위험과 릴리스 위험을 따로 볼 수 있습니다.
- **게이트웨이·라우팅 리소스**는 [Kubernetes Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/), **테넌트별 인프라 분리**는 [멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/), **DB 스키마 변경**은 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/), **리소스 교체 시 무중단 종료**는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)와 이어집니다.

### 5.4 도입 전 체크리스트

- **S3 잠금을 켠다** — `use_lockfile = true`, 버킷 버저닝, SSE-KMS(`encrypt = true` + `kms_key_id`), `s3:DeleteObject`는 `.tflock` 경로에만. DynamoDB는 두 잠금을 함께 건 전환 기간을 거쳐 모든 러너가 1.11(Terraform)·1.10(OpenTofu) 이상이 된 뒤 뗀다.
- **IAM을 객체별로 나눈다** — 버킷 `s3:ListBucket`(prefix 조건), state `GetObject`·`PutObject`, `.tflock` `GetObject`·`PutObject`·`DeleteObject`. state에 `DeleteObject`는 주지 않는다.
- **시크릿을 state 밖으로 뺀다** — `sensitive = true`는 가림일 뿐임을 전제로, provider가 지원하면 `ephemeral` 값과 `*_wo` 속성으로 옮긴다. `*_wo_version`을 올려야 회전이 일어난다는 점을 배포 절차에 적는다.
- **OpenTofu면 상태 암호화를 켠다** — `key_provider`(가능하면 state마다 별도 KMS 키) + `method "aes_gcm"`, `state`·`plan`에 `enforced = true`, `encrypted_metadata_alias`로 이름 변경에 대비. 평문에서 이전할 때는 `unencrypted` 메서드를 fallback으로 두고 백업을 먼저 만든다.
- **리팩터링은 plan으로 검토한다** — `moved`는 destroy 0건, `import`는 변경 0건, `removed`(`destroy = false`)는 “will not be destroyed”를 plan에서 확인한다. `state mv`·`state rm`·`terraform refresh`는 긴급 상황 밖에서는 쓰지 않는다.
- **state 경계를 정한다** — 환경 × 계층(bootstrap·network·data·app)으로 분리하고, 계층 간 참조는 `terraform_remote_state`나 파라미터 저장소로만 한다.
- **버전과 역할을 고정한다** — `required_version`·provider `~>` 제약·lock 파일 커밋, backend `assume_role`과 provider `assume_role` 분리.
- **CI에서 자동으로 검사한다** — PR에서 `fmt -check`·`validate`·`plan`, main에서 apply, 동시성 그룹과 `-lock-timeout`, 주기적인 `plan -refresh-only`로 drift 감지.

IaC 운영의 사고는 대부분 plan의 초록색 줄이 아니라 **state에 무엇이 남아 있는지**에서 시작됩니다. 잠금은 동시 실행을 막고, ephemeral·write-only는 시크릿을 state 밖으로 빼고, OpenTofu의 암호화는 남은 state를 한 겹 더 감쌉니다. 리팩터링은 `moved`·`import`·`removed`로 plan 안에서 검토하고, drift는 `-refresh-only`로 눈으로 확인한 뒤에만 반영하는 것 — 이 다섯 가지가 갖춰지면 state는 운영을 떠받치는 관리 포인터로 남습니다.

함께 보면 좋은 글: [GitHub Actions CI/CD 실무 설계](/posts/github-actions-cicd-security-optimization/), [Spring AWS Secrets Manager 재시작 없이 다시 읽기](/posts/spring-aws-secrets-manager-reload/), [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/), [Kubernetes Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/), [피처 플래그와 점진적 배포 실무 설계](/posts/feature-flags-progressive-delivery-design/), [멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/), [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/).
