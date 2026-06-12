# dev doctor — 개발 환경 진단 CLI

웹 기반 "개발 컨트롤 패널 + 진단 API" 대신 사용하는 터미널 도구입니다.
앱 라우트(`/api/dev/*`)를 만들지 않으므로 **운영 빌드에 포함될 위험이 0**이고,
진단(`doctor.mjs`)은 **읽기 전용**이라 실행해도 상태가 바뀌지 않습니다.

## 구성

| 역할 | 형태 | 비고 |
|---|---|---|
| 상태 진단 | `scripts/doctor.mjs` | 읽기 전용, 종료 코드로 CI 연동 가능 |
| 캐시 재생성 / 재시작 / seed | npm scripts 한 줄짜리 | 별도 코드 불필요 |

## 설치

1. `scripts/doctor.mjs`를 프로젝트의 `scripts/` 폴더에 복사
2. 파일 상단 `CONFIG`에서 포트·서비스명·docs 경로·env 파일명을 프로젝트에 맞게 수정
3. `package.json`에 아래 scripts 추가

```jsonc
{
  "scripts": {
    // ── 진단 (읽기 전용) ──
    "doctor": "node scripts/doctor.mjs",
    "doctor:json": "node scripts/doctor.mjs --json",

    // ── 조치 (상태 변경, 필요할 때만 수동 실행) ──
    // .next 캐시 삭제 — 다크모드/마크다운 스타일이 갑자기 깨질 때 1순위
    "cache:clean": "node -e \"fs.rmSync('.next',{recursive:true,force:true});console.log('.next removed')\"",
    // 캐시 비우고 dev 서버 시작
    "dev:clean": "npm run cache:clean && next dev",
    // Docker web 컨테이너만 재시작
    "docker:web:restart": "docker compose restart web",
    // DB만 Docker로 (권장 개발 구조: 앱은 호스트, DB만 컨테이너)
    "db:up": "docker compose up -d db",
    "db:seed": "prisma db seed",
    "prisma:generate": "prisma generate",
    // 검수/사용자 테스트용 — dev 모드 금지 원칙
    "verify:prod": "next build && next start"
  }
}
```

## 사용법

```bash
npm run doctor          # 전체 점검 리포트
npm run doctor:json     # JSON 출력 (CI나 다른 도구에서 파싱)
```

출력 예:

```
실행 컨텍스트
  [INFO] 위치  — 호스트
  [INFO] NODE_ENV  — development

포트
  [ OK ] Next.js (host dev) :3001  — 열림
  [WARN] Next.js (Docker dev) :3000  — 닫힘 (해당 프로세스 미실행이면 정상)
  [ OK ] PostgreSQL :5432  — 열림

.next 캐시
  [WARN] 신선도  — 소스가 캐시보다 25분 더 최신 — ... 캐시 꼬임 의심 → npm run cache:clean

요약: FAIL 0 / WARN 2 / 전체 14
```

## 점검 항목

1. **실행 컨텍스트** — Docker 내부/호스트 여부, NODE_ENV, Node 버전
2. **포트** — 3000(Docker dev), 3001(host dev), 5432(DB) 열림 여부
3. **Docker** — `docker compose ps`로 web/db 컨테이너 상태
4. **DB** — `pg_isready` (불가 시 5432 TCP 연결로 대체)
5. **docs 마운트** — 외부 docs 폴더 존재·비어있음 여부
6. **env 비교** — `.env.host` vs `.env.container` 키 집합 비교.
   **값은 절대 출력하지 않고** 키 이름만 표시 (시크릿 유출 방지)
7. **`.next` 캐시 신선도** — 소스 최신 변경 시각과 `.next` 산출물 최신 시각을
   비교해, 소스가 1분 이상 더 최신이면 캐시 꼬임 가능성을 경고.
   이번에 겪은 "원본 CSS는 정상인데 내려주는 CSS가 옛날 것" 상황을 잡는 검사
8. **HTTP** — 앱 URL 응답 코드 확인

## 의도적으로 넣지 않은 것

- **웹 UI / 앱 내 API 라우트** — `NODE_ENV` 가드가 깨지면 원격 제어 표면이 됨
- **원본 CSS와 빌드된 CSS 청크의 내용 비교** — 빌드 변환 때문에 다른 게 정상이라
  오탐이 잦음. 대신 mtime 기반 신선도 검사로 대체
- **doctor 안에서의 자동 조치(캐시 삭제, 재시작)** — 진단과 조치를 분리.
  조치는 npm script를 사람이 명시적으로 실행

## 환경변수

- `DOCS_DIR` — docs 마운트 경로 (기본 `docs`)
- `APP_URL` — HTTP 점검 대상 (기본 `http://localhost:3000`)
