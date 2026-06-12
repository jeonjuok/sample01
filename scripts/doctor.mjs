#!/usr/bin/env node
/**
 * dev doctor — 개발 환경 진단 스크립트 (읽기 전용)
 *
 * 웹 패널/진단 API 대신 터미널에서 실행하는 점검 도구.
 * 앱 번들에 포함되지 않고, 어떤 상태도 변경하지 않는다.
 *
 * 사용법:
 *   node scripts/doctor.mjs          # 사람이 읽는 리포트
 *   node scripts/doctor.mjs --json   # CI/도구용 JSON 출력
 *
 * 종료 코드: FAIL이 하나라도 있으면 1, 아니면 0
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { connect } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const exec = promisify(execFile);
const asJson = process.argv.includes("--json");

/* ───────────────────────── 프로젝트에 맞게 조정하는 부분 ───────────────────────── */
const CONFIG = {
  // 점검할 포트 목록
  ports: [
    { name: "Next.js (Docker dev)", host: "127.0.0.1", port: 3000 },
    { name: "Next.js (host dev)", host: "127.0.0.1", port: 3001 },
    { name: "PostgreSQL", host: "127.0.0.1", port: 5432 },
  ],
  // docker compose 서비스 이름
  composeServices: ["web", "db"],
  // 외부 docs 마운트 경로 (DOCS_DIR 환경변수로 덮어쓰기 가능)
  docsDir: process.env.DOCS_DIR ?? "docs",
  // 키 단위로 비교할 env 파일 쌍 (값은 절대 출력하지 않음)
  envFiles: [".env.host", ".env.container"],
  // Next.js 빌드 산출물 디렉터리
  nextDir: ".next",
  // 소스 최신 변경 시각을 계산할 디렉터리들 (존재하는 것만 사용)
  srcDirs: ["app", "src", "styles", "components", "public"],
  // HTTP 응답 확인 대상 (APP_URL 환경변수로 덮어쓰기 가능)
  appUrl: process.env.APP_URL ?? "http://localhost:3000",
};
/* ──────────────────────────────────────────────────────────────────────────── */

const results = [];
const add = (group, name, status, detail = "") =>
  results.push({ group, name, status, detail });

function checkPort({ host, port }, timeout = 1500) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeout);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function parseEnvKeys(file) {
  const map = new Map();
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

/** 디렉터리 아래 가장 최근 파일 mtime(ms). node_modules/.git 등은 건너뛴다. */
function newestMtime(root, maxEntries = 3000) {
  if (!existsSync(root)) return null;
  const skip = new Set(["node_modules", ".git", ".next", ".turbo"]);
  let newest = 0;
  let seen = 0;
  const stack = [root];
  while (stack.length && seen < maxEntries) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (seen++ >= maxEntries) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name)) stack.push(full);
      } else {
        try {
          const t = statSync(full).mtimeMs;
          if (t > newest) newest = t;
        } catch {
          /* 삭제 경합 등은 무시 */
        }
      }
    }
  }
  return newest || null;
}

const fmtAge = (ms) => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}초`;
  if (s < 3600) return `${Math.round(s / 60)}분`;
  return `${Math.round(s / 3600)}시간`;
};

/* 1. 실행 컨텍스트 */
function checkContext() {
  const inDocker = existsSync("/.dockerenv");
  add(
    "실행 컨텍스트",
    "위치",
    "info",
    inDocker ? "Docker 컨테이너 내부" : "호스트",
  );
  add("실행 컨텍스트", "NODE_ENV", "info", process.env.NODE_ENV ?? "(미설정)");
  add("실행 컨텍스트", "Node", "info", process.version);
}

/* 2. 포트 */
async function checkPorts() {
  for (const p of CONFIG.ports) {
    const open = await checkPort(p);
    add(
      "포트",
      `${p.name} :${p.port}`,
      open ? "pass" : "warn",
      open ? "열림" : "닫힘 (해당 프로세스 미실행이면 정상)",
    );
  }
}

/* 3. Docker 컨테이너 상태 */
async function checkDocker() {
  let stdout;
  try {
    ({ stdout } = await exec("docker", ["compose", "ps", "--format", "json"], {
      timeout: 10_000,
    }));
  } catch {
    add("Docker", "docker compose ps", "skip", "docker 사용 불가 (호스트 dev만 쓰는 중이면 정상)");
    return;
  }
  // compose 버전에 따라 JSON 배열 또는 줄 단위 JSON(NDJSON)
  let containers = [];
  try {
    const parsed = JSON.parse(stdout);
    containers = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    containers = stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
  for (const svc of CONFIG.composeServices) {
    const c = containers.find((x) => x.Service === svc || x.Name?.includes(svc));
    if (!c) {
      add("Docker", svc, "warn", "컨테이너 없음");
    } else {
      const running = /running|up/i.test(c.State ?? c.Status ?? "");
      add("Docker", svc, running ? "pass" : "fail", c.Status ?? c.State ?? "");
    }
  }
}

/* 4. DB 응답 (pg_isready, 가능할 때만) */
async function checkDb() {
  try {
    const { stdout } = await exec(
      "docker",
      ["compose", "exec", "-T", "db", "pg_isready"],
      { timeout: 10_000 },
    );
    add("DB", "pg_isready", "pass", stdout.trim());
  } catch {
    const portOpen = await checkPort({ host: "127.0.0.1", port: 5432 });
    add(
      "DB",
      "pg_isready",
      portOpen ? "warn" : "fail",
      portOpen
        ? "compose exec 실패, 단 5432 포트는 열려 있음"
        : "DB 응답 없음",
    );
  }
}

/* 5. docs 외부 마운트 */
function checkDocs() {
  const dir = CONFIG.docsDir;
  if (!existsSync(dir)) {
    add("docs 마운트", dir, "fail", "경로 없음");
    return;
  }
  let count = 0;
  try {
    count = readdirSync(dir).length;
  } catch {
    add("docs 마운트", dir, "fail", "읽기 실패 (권한 문제 가능)");
    return;
  }
  add(
    "docs 마운트",
    dir,
    count > 0 ? "pass" : "warn",
    count > 0 ? `항목 ${count}개` : "비어 있음 (마운트 누락 가능성)",
  );
}

/* 6. env 파일 키 비교 — 값은 출력하지 않는다 */
function checkEnv() {
  const [a, b] = CONFIG.envFiles;
  const missing = CONFIG.envFiles.filter((f) => !existsSync(f));
  if (missing.length) {
    add("env", CONFIG.envFiles.join(" vs "), "skip", `없음: ${missing.join(", ")}`);
    return;
  }
  const ma = parseEnvKeys(a);
  const mb = parseEnvKeys(b);
  const onlyA = [...ma.keys()].filter((k) => !mb.has(k));
  const onlyB = [...mb.keys()].filter((k) => !ma.has(k));
  const differ = [...ma.keys()].filter((k) => mb.has(k) && ma.get(k) !== mb.get(k));
  if (onlyA.length || onlyB.length) {
    add(
      "env",
      "키 누락",
      "warn",
      [
        onlyA.length ? `${a}에만 있음: ${onlyA.join(", ")}` : "",
        onlyB.length ? `${b}에만 있음: ${onlyB.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join(" / "),
    );
  } else {
    add("env", "키 누락", "pass", "양쪽 키 집합 일치");
  }
  // 값이 다른 것은 정상일 수 있으므로(호스트/컨테이너 주소 차이 등) 정보로만 표시
  add(
    "env",
    "값 차이",
    "info",
    differ.length ? `값이 다른 키: ${differ.join(", ")} (의도된 차이인지 확인)` : "없음",
  );
}

/* 7. .next 캐시 신선도 — 이번 사고(소스/산출물 불일치)의 핵심 검사 */
function checkNextCache() {
  if (!existsSync(CONFIG.nextDir)) {
    add(".next 캐시", "존재 여부", "info", "없음 (다음 dev/build 때 생성됨)");
    return;
  }
  const cacheNewest = newestMtime(CONFIG.nextDir);
  const srcNewest = Math.max(
    ...CONFIG.srcDirs.map((d) => newestMtime(d) ?? 0),
    0,
  );
  if (!cacheNewest || !srcNewest) {
    add(".next 캐시", "신선도", "skip", "비교 대상 부족");
    return;
  }
  const lag = srcNewest - cacheNewest;
  if (lag > 60_000) {
    add(
      ".next 캐시",
      "신선도",
      "warn",
      `소스가 캐시보다 ${fmtAge(lag)} 더 최신 — dev 서버가 꺼져 있으면 정상, ` +
        `켜져 있는데 화면이 안 바뀌면 캐시 꼬임 의심 → npm run cache:clean`,
    );
  } else {
    add(".next 캐시", "신선도", "pass", "캐시가 소스 변경을 따라가고 있음");
  }
}

/* 8. HTTP 응답 */
async function checkHttp() {
  try {
    const res = await fetch(CONFIG.appUrl, {
      signal: AbortSignal.timeout(5000),
      redirect: "manual",
    });
    const ok = res.status >= 200 && res.status < 400;
    add("HTTP", CONFIG.appUrl, ok ? "pass" : "fail", `상태 코드 ${res.status}`);
  } catch {
    add("HTTP", CONFIG.appUrl, "warn", "응답 없음 (서버 미실행이면 정상)");
  }
}

/* ── 실행 및 출력 ── */
const C = {
  pass: "\x1b[32m",
  fail: "\x1b[31m",
  warn: "\x1b[33m",
  skip: "\x1b[90m",
  info: "\x1b[36m",
  reset: "\x1b[0m",
  bold: "\x1b[1m",
};
const LABEL = { pass: " OK ", fail: "FAIL", warn: "WARN", skip: "SKIP", info: "INFO" };

async function main() {
  checkContext();
  await checkPorts();
  await checkDocker();
  await checkDb();
  checkDocs();
  checkEnv();
  checkNextCache();
  await checkHttp();

  if (asJson) {
    console.log(JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2));
  } else {
    let lastGroup = "";
    for (const r of results) {
      if (r.group !== lastGroup) {
        console.log(`\n${C.bold}${r.group}${C.reset}`);
        lastGroup = r.group;
      }
      console.log(
        `  ${C[r.status]}[${LABEL[r.status]}]${C.reset} ${r.name}` +
          (r.detail ? `  — ${r.detail}` : ""),
      );
    }
    const fails = results.filter((r) => r.status === "fail").length;
    const warns = results.filter((r) => r.status === "warn").length;
    console.log(
      `\n${C.bold}요약${C.reset}: FAIL ${fails} / WARN ${warns} / 전체 ${results.length}\n`,
    );
  }
  process.exitCode = results.some((r) => r.status === "fail") ? 1 : 0;
}

main();
