# 운영 가이드 (Operations)

이 서비스를 실제로 운영할 때 필요한 것들을 정리한다. 기준 시점: v0.32.0.
배포 절차 자체는 [DEPLOY.md](DEPLOY.md) · [DEPLOY_OCI.md](DEPLOY_OCI.md)가 소유하고,
이 문서는 **배포 이후의 운영** — 감시·백업·비용·복구·루틴 — 을 다룬다.

## 1. 현재 갖춰진 것 vs 비어 있는 것

| 영역 | 이미 있음 | 비어 있음 |
| :--- | :--- | :--- |
| **배포** | GitHub Actions → ghcr.io 이미지 빌드(`image.yml`, `latest`·sha·semver 태그), VM은 `deploy/oci-pull.sh`로 pull만, `--restart unless-stopped` | 스테이징 환경, 롤백 절차 문서화(→ 4장) |
| **인프라** | OCI Always Free Ampere VM + Caddy(Let's Encrypt 자동 발급·갱신, `caddy_data` 볼륨 보존) + DuckDNS 도메인 | VM 1대 = 단일 장애점, VM 유실 시 재구축 런북(→ 4장), DuckDNS 갱신 관리 |
| **포인트 무결성** | 복식부기 원장(`point_ledger`, v0.31.0) — 이동마다 두 줄·합 0, 멱등 키 UNIQUE. 잔액은 파생 캐시이고 불변식 2종으로 검증(2-6장). 잔액 변경의 멱등 단위는 "잔액 + 기표" 한 쌍(v0.32.0) | 원장 검증 자동화(현재 수동 쿼리), 챌린지 소멸분(나머지·병합 충돌 참가비) 회수 시점 결정 |
| **데이터** | Supabase PostgreSQL(`postgres` 프로필, Flyway 스키마) + `deploy/db-backup.sh`·`db-restore.sh`(pg_dump), 일일 백업 cron(`setup-backup-cron.sh`, 14일 보존), 오프사이트 복사 훅(`BACKUP_UPLOAD_CMD`) | 오프사이트 대상 선택·설정은 운영자 몫(훅만 제공), 복원 리허설(분기 1회 수동) |
| **관측** | `ai.usage` 토큰 사용량 로그([AGENT.md 6장](AGENT.md#6-관측--토큰-사용량-로그-v0152)), `ai.ratelimit` 차단 로그, `/api/v1/ai/health`(키·상한 소진 사유 포함) | 외부 업타임 감시·알림, 에러 알림, 로그 보존·로테이션 (Spring Actuator 미포함) |
| **비용 방어** | 계획 생성 게스트당 하루 5회 제한(v0.20.0), LLM 일일 상한 2층(소유자별·서버 전역, v0.30.0) | 상한 소진 시 알림 없음(로그 `ai.ratelimit blocked`·`/ai/health` 사유로만 확인), 상한값 튜닝은 실사용 관측 후 |
| **품질 게이트** | CI(`ci.yml` — `-PrequireIntegrationTests`로 PostgreSQL IT가 하나라도 스킵되면 빌드 실패, 스킵 집계는 로컬에서도 출력), 릴리스별 QA 체크리스트·QA 결과, EVAL 하네스([EVAL.md](EVAL.md)) | 배포 후 프로덕션 스모크 테스트 자동화 |
| **보안** | API 키 서버 전용(`~/.delaynomore.env`, chmod 600), HTTPS, `Cache-Control: no-store`, X-Guest-Id 소유자 격리 | 키 로테이션 절차, OS 자동 보안 패치, 엣지 레이트리밋 |

## 2. 운영 시작 전 필수 (P0)

### 컨테이너·JVM 시간대 확인

런타임 이미지의 시간대는 `Asia/Seoul`이다. Dockerfile에서 Alpine `tzdata`,
`TZ`와 `/etc/localtime`을 설정하고 Java 실행 옵션에도 `-Duser.timezone=Asia/Seoul`을 지정한다.
호스트의 시간대 설정은 컨테이너에 자동 상속되지 않는다. 서비스의 날짜 판정은 기존처럼
`KstDates`의 명시적 한국 시간대를 사용한다.

Dockerfile 변경 후에는 **새 이미지 빌드와 앱 컨테이너 재생성**이 필요하다.
`docker restart`만으로는 반영되지 않는다. 기존 배포 절차를 따라 적용한 뒤 확인한다:

```bash
docker exec delaynomore date '+%Y-%m-%d %H:%M:%S %Z %z'
# 기대: KST +0900, 현재 한국 날짜·시간
docker exec delaynomore java -XshowSettings:properties -Duser.timezone=Asia/Seoul -version 2>&1 | grep user.timezone
# 기대: user.timezone = Asia/Seoul (Dockerfile과 동일한 JVM 옵션 점검)
docker inspect --format '{{json .Config.Entrypoint}}' delaynomore
# 기대: ["java","-Duser.timezone=Asia/Seoul","-jar","app.jar"]
```

컨테이너 이름을 변경했다면 `delaynomore` 대신 실제 이름을 사용한다.

### 2-1. 업타임 감시 + 알림

서버가 죽어도 지금은 아무도 모른다. 특히 챌린지 정산이 "목록 조회 시 lazy"라서
서버가 죽으면 정산까지 함께 멈춘다.

- **생존 감시(주 감시)**는 `GET /api/v1/challenges`(X-Guest-Id 헤더 필요)로 둔다 — 외부
  감시(UptimeRobot 등 무료 티어)에서 1~5분 주기, HTTP 200 실패 시 이메일/메신저 알림.
  이 URL은 업타임 확인이 **정산 트리거를 겸한다**(트래픽이 없어도 만기 챌린지가 정산됨).

  ```bash
  curl -s -H 'X-Guest-Id: uptime-probe-0001' https://delaynomoreapp.duckdns.org/api/v1/challenges
  ```

- **AI 상태 점검**은 별도 항목으로 둔다(생존 감시로 쓰지 않는다):

  ```bash
  curl -s https://delaynomoreapp.duckdns.org/api/v1/ai/health
  # → {"success":true,"data":{"connected":true,"toolCalling":true},...}
  # 한도 소진일: {"connected":false,"reason":"오늘 AI 사용량 한도 소진 (내일 자동 해제)"}
  ```

  v0.30.0부터 이 엔드포인트는 **일일 상한 소진도 `connected:false`로 알린다**(프론트가 그
  신호로 mock 폴백을 택하기 때문). 서버는 멀쩡한데 상한만 찬 날이 있으므로, 이걸 생존
  감시에 걸면 "서버 다운"으로 잘못 울린다 — `connected`가 아니라 `reason` 문자열로 구분하거나
  경보 등급을 낮춰 둔다.

### 2-2. 백업 자동화 (cron 적용 완료 · 오프사이트 훅 v0.30.0)

Supabase 자동 백업이 1차 보호막이고, `db-backup.sh`는 이식 가능한 오프사이트 사본이다.
VM에서 cron을 한 번 걸면 그다음부터는 사람 손이 필요 없다 — 남은 사람 몫은 **복원 리허설**뿐이다.

- VM에서 `deploy/setup-backup-cron.sh`를 한 번 실행하면 일 1회 cron이 등록된다
  (기본 매일 19:00 VM시 = UTC VM 기준 KST 새벽 4시, 14일 보존·자동 정리, 등록 직후 첫 백업 1회로 검증):

  ```bash
  ./deploy/setup-backup-cron.sh          # 등록(멱등 — 재실행하면 갱신) + 첫 백업 검증
  ./deploy/setup-backup-cron.sh remove   # 해제
  tail backups/backup.log                # 야간 실행 확인
  ```

  스케줄·보존 일수는 `BACKUP_CRON`·`RETENTION_DAYS` 환경변수로 조정한다(스크립트 머리 주석 참고).

- 덤프를 VM 밖(OCI Object Storage, 로컬 PC 등)으로 주기 복사 — VM과 백업이 같이 죽는 구성을 피한다.
  `BACKUP_UPLOAD_CMD`에 복사 명령을 주면 백업 직후 **덤프 경로를 마지막 인자로 붙여** 실행한다
  (미설정이면 지금까지와 동일 — 로컬에만 남는다). 업로드가 실패하면 스크립트가 비정상 종료해
  `backups/backup.log`에 남는다("조용한 성공"이 가장 위험한 실패라서):

  ```bash
  # 예: 래퍼 스크립트 하나로 감싸는 방식(자격증명은 CLI 설정·인스턴스 프린시펄에 둔다)
  cat > ~/upload-backup.sh <<'EOF'
  #!/usr/bin/env bash
  set -euo pipefail
  oci os object put --bucket-name dnm-backups --force --file "$1"
  EOF
  chmod +x ~/upload-backup.sh
  BACKUP_UPLOAD_CMD=~/upload-backup.sh ./deploy/setup-backup-cron.sh   # cron 항목에 함께 기록된다
  ```

  명령줄은 `ps`에 노출되므로 **비밀값을 이 변수에 넣지 않는다**(`%`는 cron 제약으로 금지 — 설치 시 거부).
- 분기 1회 `db-restore.sh`로 **복원 리허설**(별도 DB에). 복원해 본 적 없는 백업은 백업이 아니다.
- Supabase 무료 플랜은 장기간 미사용 시 프로젝트가 일시정지될 수 있다 — 대시보드 상태를 루틴에 포함.

### 2-3. LLM 비용 한도 (v0.30.0 적용)

대화·에이전트 경로에 **일일 상한 2층**이 걸려 있다. 층이 둘인 이유는 단순하다 —
게스트 ID는 브라우저가 만드는 값이라 새로 발급하면 소유자 카운터가 초기화된다.
소유자 한도는 "정상 사용자의 폭주"를 막고, **지갑을 실제로 지키는 것은 전역 상한**이다.

| 층 | 세는 단위 | 어디에서 | 기본값 | 넘으면 |
| :--- | :--- | :--- | :--- | :--- |
| 소유자별 | **요청 수**(대화 1번 = 1) | `AgentRunner`·슬랙 명령 진입점 | `AI_DAILY_CALLS_PER_OWNER=60` | 에이전트는 SSE `error` 이벤트 → 프론트 폴백 / 슬랙은 안내 답장 |
| 서버 전역 | **업스트림 호출 수**(도구 루프 내부 호출 포함 = 비용 단위) | `OpenRouterClient`(모든 경로가 지남) | `AI_DAILY_CALLS_GLOBAL=1500` | 비스트리밍 경로는 429 `AI_DAILY_LIMIT_EXCEEDED`, SSE는 `error` 이벤트, `/ai/health`는 `connected:false` |

- 리셋은 **KST 자정**(계획 생성 한도와 같은 기준). 카운터는 인메모리라 재기동하면 리셋된다 —
  단일 컨테이너 배포라 카운터가 갈라지지 않고, 스키마·DB 쓰기가 늘지 않는 쪽을 택했다.
- `0` 이하로 두면 그 층은 무제한(로컬·부하 테스트 탈출구).
- 상한이 차도 화면은 멈추지 않는다: `/ai/health`가 사유와 함께 `connected:false`를 내리므로
  프론트가 기존 폴백 체인을 타고 **mock 응답**으로 수렴한다("오늘은 AI가 없는 것과 같다").
- 여전히 필요한 것: OpenRouter 대시보드의 크레딧 한도·사용량 알림(코드 밖 마지막 방어선).
- 주기 점검:

  ```bash
  docker logs delaynomore 2>&1 | grep 'ai.usage site=agent.total'   # 실제 토큰 소비
  docker logs delaynomore 2>&1 | grep 'ai.ratelimit blocked'        # 상한에 막힌 호출
  curl -s https://delaynomoreapp.duckdns.org/api/v1/ai/health        # 지금 상한이 찼는지
  ```

  막힌 기록이 매일 쌓이면 상한을 올릴 게 아니라 **누가 왜 그렇게 부르는지**를 먼저 본다
  (`scope=global`만 차고 소유자별은 여유롭다면 게스트 ID를 갈아끼우는 사용 패턴이다).

### 2-4. 개인정보처리방침·이용약관

Google 로그인으로 이메일을 수집·저장하고 있다(v0.22.0). 실서비스라면 법적 의무.

- 개인정보처리방침 페이지 + 시작 화면에서 고지/동의.
- 탈퇴(계정·데이터 삭제) 경로 제공.
- 게스트 데이터의 한계(브라우저 데이터 삭제 시 재연결 불가)도 함께 고지.

### 2-5. 롤백 런북 (→ 4장)

### 2-6. 포인트 원장 점검 (v0.31.0 적용)

포인트는 이제 `point_ledger`에 **복식부기**로 남는다 — 한 번의 이동이 두 줄(나가는 계정 음수·
들어오는 계정 양수)이고, 잔액은 그 파생 캐시다. 그래서 아래 두 쿼리가 곧 무결성 검증이다
(설계 근거는 [CONCURRENCY.md 10장](CONCURRENCY.md)):

```sql
-- 불변식 1: 전체 합계는 언제나 0 (포인트가 무에서 생기거나 사라지지 않았다)
SELECT sum(amount) AS must_be_zero FROM point_ledger;

-- 불변식 2: 계정별 원장 합계 = 지갑 잔액. 0행이면 정상.
SELECT w.owner, w.balance, COALESCE(l.sum, 0) AS ledger_sum
  FROM point_wallets w
  LEFT JOIN (SELECT account, sum(amount) FROM point_ledger GROUP BY account) l ON l.account = w.owner
 WHERE w.balance <> COALESCE(l.sum, 0);
```

계정 구조를 읽는 법:

| 계정 | 잔액의 의미 |
| :--- | :--- |
| `system:issuance` | 음수. 절댓값 = 지금까지 신규 지급한 포인트 총 발행량 |
| `system:opening` | 음수. V12 마이그레이션 시점의 기초잔액 합계(원장 이전 세계의 몫) |
| `system:burn` | 양수. 소멸한 총량 — v0.32.0 목표 예치의 미달성분(과거 기록, 더 늘지 않음) + **v0.34.0부터 챌린지 정산의 소멸분**(균등 분배 나머지, 완주자가 없을 때의 풀 전액) |
| `escrow:plan:<id>` | **과거 기록** — v0.32.0 목표 예치 계정. V14가 미정산분을 환급했으므로 **전부 0이어야 한다**(0이 아니면 환급 누락) |
| `escrow:challenge:<id>` | 진행 중이면 예치된 참가비. **v0.34.0 이후 정산분은 정산 후 0**(나머지·미완주 풀은 `system:burn`으로 이동). **v0.34.0 이전 정산분의 잔여(나눗셈 나머지·게스트 병합 충돌 고아 참가비)는 예상된 값**이며 이번에 정리하지 않았다 — 게스트 병합 충돌 고아 참가비는 v0.34.0 이후에도 풀에 넣지 않아 남을 수 있다 |
| 그 외 | 사용자·게스트 계정 — 지갑 잔액과 같아야 한다 |

```sql
-- 목표 예치는 v0.33.0(V14)에서 제거됐다 — 과거 계획 예치 계정은 전부 0이어야 한다. 0행이 아니면 버그
SELECT account, sum(amount) AS residue
  FROM point_ledger WHERE account LIKE 'escrow:plan:%'
 GROUP BY account HAVING sum(amount) <> 0;

-- v0.34.0 이후에 정산된 챌린지의 예치 계정은 0이어야 한다(<배포 시각>은 ISO 문자열, 예: '2026-10-23T00:00:00Z').
-- 0이 아닌 행은 병합 충돌 고아 참가비이거나 버그다 — 고아 여부는 참가 레코드 수와 참가비 합계를 대조해 구분한다.
SELECT l.account, sum(l.amount) AS residue
  FROM point_ledger l
  JOIN challenges c ON l.account = 'escrow:challenge:' || c.id
 WHERE c.settled_at >= '<배포 시각>'
 GROUP BY l.account HAVING sum(l.amount) <> 0 ORDER BY residue DESC LIMIT 20;

-- v0.34.0 이전에 정산된 챌린지의 잔여 목록(예상된 값 — 정리 대상이 아니다. 나머지와 고아를 구분한 별도 작업으로 다룬다)
SELECT l.account, sum(l.amount) AS residue
  FROM point_ledger l
  JOIN challenges c ON l.account = 'escrow:challenge:' || c.id
 WHERE c.settled_at < '<배포 시각>'
 GROUP BY l.account HAVING sum(l.amount) <> 0 ORDER BY residue DESC LIMIT 20;
```

### 정산 보류 건 (v0.34.0, V15)

V15는 **이미 마감이 지났는데 정산되지 않은** 챌린지를 `settlement_hold = TRUE`로 표시한다 — 마감 시점의 완주 상태를 현재 데이터만으로
증명할 수 없기 때문이다(지금 100%여도 마감 뒤에 채웠을 수 있다). 보류 건은 스케줄러·목록 조회 어느 쪽도 정산하지 않고, 화면에는
"기간 종료 · 정산 확인 중"(`REVIEWING`)으로 보인다.

```sql
-- 보류 목록과 참가자(완주 기록 completed_at, 참가에 쓴 목표)
SELECT c.id, c.title, c.started_at, c.duration_days, c.entry_fee, c.participant_count
  FROM challenges c WHERE c.settlement_hold AND c.settled_at IS NULL ORDER BY c.id;
SELECT p.challenge_id, p.owner, p.plan_id, p.completed_at, pl.goal_name
  FROM challenge_participants p LEFT JOIN plans pl ON pl.id = p.plan_id
 WHERE p.challenge_id IN (SELECT id FROM challenges WHERE settlement_hold AND settled_at IS NULL)
 ORDER BY p.challenge_id, p.owner;
```

**`settlement_hold = FALSE`만 켜면 안 된다.** 완주 기록(`completed_at`)이 없는 상태에서 보류만 풀면 다음 자동 정산이 풀 전액을 소멸시킨다.
결과별로 절차가 다르다:

1. **완주 인정:** 인정할 참가자의 `completed_at`을 채우고(근거를 운영 메모로 남긴다) → `settlement_hold = FALSE` → 다음 정산 주기(최대 5분)에
   정상 정산된다.
2. **예외 환불:** 실제 환불 지급과 정산 종료 처리(`settled_at`·`payout`)를 **원장과 함께** 완료한 뒤에만 종료한다. 현재 이를 한 번에 해 주는
   도구는 없다 — 도구 없이 수작업으로 하지 않는다.
3. **예외 환불 절차가 준비되지 않았다면 → 보류를 유지한다.** 화면은 계속 "정산 확인 중"으로 보인다. 이번 릴리스의 기본 방침이다.

```sql
-- (선택) 1번 절차의 예: 인정할 참가자 한 명의 완주 근거 기록 후 보류 해제
-- UPDATE challenge_participants SET completed_at = '<근거 시각 ISO>' WHERE challenge_id = <ID> AND owner = '<OWNER>';
-- UPDATE challenges SET settlement_hold = FALSE WHERE id = <ID>;
```

> 잔액과 원장이 어긋나는 행이 나오면 **원장이 옳다고 보고** 잔액을 맞추는 것이 규칙이다
> (원장은 append-only, 잔액은 캐시). 다만 그 전에 어긋난 경위를 먼저 찾는다 — 어긋남 자체가
> 지갑을 원자 구간 밖에서 건드린 코드가 있다는 신호다.

### 2-7. 지표 A·B·C 조회 (v0.37.0, V16)

캐릭터 독 성공 판정(`docs/MEETING_character_dock.md` §6)의 기준선. 대시보드·조회 API는 없고 아래 SQL을
직접 실행한다. 시각 컬럼은 UTC ISO 문자열이라 `::timestamptz` 캐스트 후 `AT TIME ZONE 'Asia/Seoul'`로
KST 일 단위에 귀속한다. **기준선은 V16 배포 이후부터** 쌓인다(기존 `audit_events.visit_id`는 NULL).

```sql
-- A. 앱 오픈 → 그 방문에서 완료 체크 도달률 (KST 일별)
--    분모 = app_opens 행(방문), 분자 = 같은 visit_id로 TASK_COMPLETED가 1건 이상인 방문.
--    슬랙·에이전트 경유 체크는 visit_id가 NULL이라 자연히 빠진다(화면 직접 체크만 센다).
SELECT (o.created_at::timestamptz AT TIME ZONE 'Asia/Seoul')::date AS day_kst,
       count(*)                                                     AS opens,
       count(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM audit_events e
            WHERE e.visit_id = o.visit_id AND e.type = 'TASK_COMPLETED')) AS opens_with_check,
       round(100.0 * count(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM audit_events e
            WHERE e.visit_id = o.visit_id AND e.type = 'TASK_COMPLETED')) / count(*), 1) AS pct
  FROM app_opens o
 GROUP BY 1 ORDER BY 1 DESC;

-- B. 계획 생성 후 24시간 내 완료 체크 1건 이상 비율 (생성일 KST 기준)
--    plan_id로 조인한다 — 로그인 시 owner_id가 re-key돼도 plan_id는 불변.
SELECT (c.created_at::timestamptz AT TIME ZONE 'Asia/Seoul')::date AS day_kst,
       count(*) AS plans_created,
       count(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM audit_events e
            WHERE e.plan_id = c.plan_id AND e.type = 'TASK_COMPLETED'
              AND e.created_at::timestamptz BETWEEN c.created_at::timestamptz
                                               AND c.created_at::timestamptz + interval '24 hours')) AS checked_within_24h
  FROM audit_events c
 WHERE c.type = 'PLAN_CREATED'
 GROUP BY 1 ORDER BY 1 DESC;

-- C. 7일 재방문율 — 기준일(d)에 오픈한 소유자 중 d+1 ~ d+7 사이에 다시 오픈한 비율
WITH daily AS (
  SELECT DISTINCT owner_id, (created_at::timestamptz AT TIME ZONE 'Asia/Seoul')::date AS d FROM app_opens)
SELECT a.d AS day_kst, count(*) AS owners,
       count(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM daily b WHERE b.owner_id = a.owner_id AND b.d BETWEEN a.d + 1 AND a.d + 7)) AS returned_7d
  FROM daily a
 WHERE a.d <= (now() AT TIME ZONE 'Asia/Seoul')::date - 7   -- 7일이 지난 기준일만 확정값
 GROUP BY 1 ORDER BY 1 DESC;
```

> 기록 방식(조인 키·NULL 규칙)과 채택하지 않은 대안은 `docs/PLAN_METRICS_FIRST_CHECK.md`. 지표 판정 기준(+10%p 등)은
> 회의록 §6에 고정돼 있고 사후에 바꾸지 않는다. 게스트→로그인 흡수 시 `app_opens.owner_id`는 re-key하지 않아
> C는 전환 당일 1명이 2명으로 보일 수 있다(A·B는 영향 없음).

## 3. 안정화 단계 (P1)

- **관측 강화** — Spring Actuator(health/metrics) 도입 검토, `ai.usage` 로그를 주기 집계해
  모델별 비용 리포트, docker 로그 로테이션(`--log-opt max-size=...`).
- **정산·포인트 무결성 점검** — 원장 불변식 2종은 v0.31.0에서 쿼리 한 쌍으로 확정됐다(2-6장).
  남은 것은 **자동화**(주기 실행 + 어긋남 시 알림)와 미정산·만기 초과 챌린지 수 감시다.
  lazy 정산이라 "조회가 없으면 정산도 없다"는 특성은 계속 감시로 보완한다(2-1의 겸용 트릭).
- **운영자 도구** — 문의 대응용 최소 조회 수단(게스트 ID/이메일로 계획·포인트·챌린지 조회).
  게스트 ID 유실 문의는 현재 구조상 복구 불가 — 안내 문구를 미리 정해 둔다.
- **엣지 방어** — Caddy 요청 속도·크기 제한, OS 자동 보안 패치(`unattended-upgrades`).

## 4. 장애 복구 런북

### 앱 롤백 (이전 버전 이미지로)

이미지에 semver 태그가 붙으므로 pull 스크립트에 태그만 지정하면 된다:

```bash
IMAGE=ghcr.io/hello-pebble/delaynomore_release:0.24.0 ./deploy/oci-pull.sh
```

**주의**: Flyway 마이그레이션(V8 등)이 포함된 릴리스는 DB 스키마를 되돌릴 수 없다.
릴리스 노트에 "코드만 롤백 가능한지"(스키마 변경 유무)를 기록해 두고, 스키마가 바뀐
릴리스의 롤백은 이전 코드가 새 스키마와 호환되는지 먼저 확인한다.

### VM 유실 시 재구축

1. OCI 콘솔에서 Ampere VM 재생성 + 보안 목록 80/443 개방([DEPLOY_OCI.md](DEPLOY_OCI.md) 1~2장).
2. `~/.delaynomore.env` 복원(키·DB 접속 정보 — 백업해 둔 사본에서. 없으면 OpenRouter 키 재발급 + Supabase 대시보드에서 접속 정보 재확인).
3. DuckDNS의 도메인 IP를 새 VM 퍼블릭 IP로 갱신.
4. `git clone` 후 `./deploy/oci-pull.sh` — 인증서는 새로 발급된다(수십 초).
5. 데이터는 Supabase에 있으므로 앱 재기동만으로 복원. DB 자체가 유실됐다면 `db-restore.sh`로 최신 덤프 복원.

### OpenRouter 장애

키 미설정/호출 실패 시 mock 폴백으로 동작하도록 이미 설계돼 있다(서비스 전체 중단은 아님).
모델 교체로 대응할 때는 `OPENROUTER_MODEL` 변경 후 재배포하되, 도구 미지원 모델이면
`OPENROUTER_TOOL_CALLING=false`([DEPLOY.md](DEPLOY.md) 환경변수 표). 모델 변경은
EVAL 하네스로 실측 후가 원칙([EVAL.md](EVAL.md)).

## 5. 성장 단계 (P2)

- 스테이징 환경(별도 컨테이너 + Supabase 브랜치/별도 프로젝트)에서 Flyway 마이그레이션 사전 검증
- 배포 후 스모크 테스트 자동화(QA 체크리스트 중 curl 가능한 항목을 스크립트로)
- Supabase 유료 플랜 검토(PITR, 일시정지 없음), OCI 외 대체 호스팅 시나리오
- 키 로테이션 주기화(OpenRouter · Google OAuth · DB 비밀번호 · Slack 봇 토큰·서명 시크릿)

## 6. 운영 루틴 요약

| 주기 | 할 일 |
| :--- | :--- |
| 상시(자동) | 업타임 감시·알림(정산 트리거 겸용), 일일 DB 백업 cron(+오프사이트 복사), LLM 일일 상한, OpenRouter 비용 알림 |
| 주 1회 | 정산 확인 + **포인트 원장 불변식 2종 점검(2-6장)**, **지표 A·B·C 기록(2-7장)**, `ai.usage` 비용 집계 + `ai.ratelimit blocked` 확인, 슬랙 발송 실패 확인(`docker logs`에서 `slack dispatch failed`·`slack postMessage failed`), 디스크·로그·Supabase 상태 확인 |
| 릴리스마다 | (기존 관례) QA 체크리스트 + README 변경 표, 배포 후 health 확인, 스키마 변경 유무(롤백 가능 여부) 기록 |
| 분기 1회 | 복원 리허설, 키 로테이션, OS 패치 상태 점검 |

관련 문서: [실행·배포](DEPLOY.md) · [OCI 배포](DEPLOY_OCI.md) · [동시성(정산 불변식)](CONCURRENCY.md) · [QA 체크리스트](QA_CHECKLIST.md)
