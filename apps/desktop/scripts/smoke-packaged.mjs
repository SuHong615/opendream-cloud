// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
// 打包后启动 + 连真控制面的双平台冒烟编排：
//   1) 临时启动一个 SQLite 控制面（ALLOW_DEV_LOGIN=1，仅 CI 临时进程）
//   2) dev-login → 生成配对码 → claim 设备 token（真实 HTTP 链路）
//   3) 启动打包/安装后的桌面应用（OPENDREAM_SMOKE=1），应用内真实请求 200 与 401
//   4) 汇总证据写入 Job Summary 与 smoke-evidence.json
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const ROOT = resolve(DESKTOP_ROOT, "..", "..");
const PLATFORM = process.argv[2];
const MODE = process.argv[3] ?? "portable";
const PKG = JSON.parse(readFileSync(join(DESKTOP_ROOT, "package.json"), "utf8"));

function findUnpackedMacApp() {
  const distDir = join(DESKTOP_ROOT, "dist");
  if (!existsSync(distDir)) return null;
  for (const entry of readdirSync(distDir)) {
    if (!entry.startsWith("mac")) continue;
    const candidate = join(distDir, entry, "OpenDream Code.app");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function macExecutable(appPath) {
  const execPath = join(appPath, "Contents", "MacOS", "OpenDream Code");
  return existsSync(execPath) ? execPath : null;
}

const PLATFORMS = {
  "windows-x64": {
    portable: () => join(DESKTOP_ROOT, "dist", "win-unpacked", "OpenDream Code.exe"),
    installer: join(DESKTOP_ROOT, "dist", `OpenDreamCode-Setup-${PKG.version}-x64-unsigned.exe`),
    artifact: "opendream-code-windows-x64-unsigned-dev",
    exec: (p) => [p],
  },
  macos: {
    portable: findUnpackedMacApp,
    installer: join(DESKTOP_ROOT, "dist", `OpenDreamCode-${PKG.version}-x64-unsigned.dmg`),
    artifact: "opendream-code-macos-unsigned-dev",
    exec: (p) => [macExecutable(p) ?? p],
  },
};

const platform = PLATFORMS[PLATFORM];
if (!platform) {
  console.error(`Usage: node scripts/smoke-packaged.mjs <windows-x64|macos> [portable|installer]`);
  process.exit(1);
}

const CP_PORT = 4567;
const CP_URL = `http://127.0.0.1:${CP_PORT}`;
const evidenceDir = join(DESKTOP_ROOT, "release-artifacts", PLATFORM === "macos" ? "macos" : "windows-x64");
const evidenceFile = join(evidenceDir, "smoke-evidence.json");
// Temporary smoke control-plane state (SQLite db, opencode config, app evidence) lives outside
// the uploaded artifact directory so only smoke-evidence.json ships with the distribution.
const tempDir = mkdtempSync(join(tmpdir(), "opendream-smoke-"));
const smokeDbPath = join(tempDir, "smoke-control-plane.sqlite");
const smokeOpenCodeConfig = join(tempDir, "smoke-opencode.json");
const smokeAppEvidence = join(tempDir, "smoke-app-evidence.json");
mkdirSync(evidenceDir, { recursive: true });

function log(msg) {
  console.log(`[smoke] ${msg}`);
}

function summarize(payload) {
  const lines = [
    `## Desktop packaged smoke: ${PLATFORM}`,
    "",
    `- Runner: \`${payload.runnerOs || "local"}\``,
    `- Mode: \`${MODE}\``,
    `- Main window loaded: \`${payload.pageLoaded}\``,
    `- Workbench visible: \`${payload.workbenchVisible}\``,
    `- Connection badge: \`${payload.badge}\``,
    `- GET /api/v1/tasks (device token): \`${payload.tasks}\``,
    `- GET /api/v1/approvals (device token): \`${payload.approvals}\``,
    `- GET /api/v1/notifications (device token): \`${payload.notifications}\``,
    `- Revoked/bogus token -> \`${payload.revoked}\` (expect 401)`,
    "",
  ];
  if (payload.error) lines.push(`- Error: \`${payload.error}\``);
  return lines.join("\n");
}

async function waitForHealth(url, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${url}/healthz`);
      if (response.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("control-plane did not become healthy");
}

async function jsonRequest(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body, headers: response.headers };
}

function cookieFrom(response) {
  const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  if (setCookies.length === 0) return "";
  return setCookies.map((item) => item.split(";")[0].trim()).join("; ");
}

async function main() {
  if (MODE === "installer") {
    log("installer mode requires silent install of the NSIS/DMG; falling back to portable for launch evidence");
  }
  const appPath = platform.portable() ?? platform.installer;
  if (!existsSync(appPath)) {
    throw new Error(`packaged app not found at ${appPath}; run the package step first`);
  }

  // 1) Temporary control-plane (SQLite, dev-login enabled, CI-only process).
  log(`starting temporary control-plane on ${CP_URL}`);
  const bunBin = process.env.BUN_BIN ?? "bun";
  const controlPlane = spawn(bunBin, ["src/server.ts"], {
    cwd: join(ROOT, "apps", "control-plane"),
    env: {
      ...process.env,
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      PORT: String(CP_PORT),
      DATABASE_PATH: smokeDbPath,
      ALLOW_DEV_LOGIN: "1",
      SEED_DEV: "true",
      OPENCODE_CONFIG_OUT: smokeOpenCodeConfig,
      MOCK_PROVISION_MS: "1",
      MCP_HUB_URL: "http://127.0.0.1:1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let cpLog = "";
  controlPlane.stdout.on("data", (chunk) => {
    cpLog += String(chunk);
  });
  controlPlane.stderr.on("data", (chunk) => {
    cpLog += String(chunk);
  });

  try {
    await waitForHealth(CP_URL);
    log("control-plane healthy");

    // 2) dev-login → pairing code → claim device token (real control-plane HTTP).
    const login = await jsonRequest(`${CP_URL}/api/v1/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `desktop-smoke-${Date.now()}@example.com` }),
    });
    if (login.status !== 200) throw new Error(`dev-login failed (${login.status})`);
    const cookie = cookieFrom(login);
    const csrf = login.body.csrf_token;
    log("dev-login ok");

    const pairing = await jsonRequest(`${CP_URL}/api/v1/desktop/pairings`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, "x-csrf-token": csrf },
      body: JSON.stringify({ name: "Smoke Device" }),
    });
    if (pairing.status !== 201) throw new Error(`pairing failed (${pairing.status})`);
    const claim = await jsonRequest(`${CP_URL}/api/v1/desktop/pairings/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairing.body.code, name: "Smoke Device", platform: process.platform }),
    });
    if (claim.status !== 201) throw new Error(`claim failed (${claim.status})`);
    const token = claim.body.token;
    log("device token claimed");

    // 3) Launch the packaged app in smoke mode.
    const smokeOut = smokeAppEvidence;
    const args = platform.exec(appPath);
    log(`launching packaged app: ${args.join(" ")}`);
    const child = spawn(args[0], [...args.slice(1)], {
      env: {
        ...process.env,
        OPENDREAM_SMOKE: "1",
        OPENDREAM_SMOKE_OUT: smokeOut,
        OPENDREAM_SMOKE_API_URL: CP_URL,
        OPENDREAM_SMOKE_TOKEN: token,
      },
      stdio: "ignore",
      detached: false,
    });
    const exitCode = await new Promise((resolveCode) => {
      const timer = setTimeout(() => {
        log("smoke app timed out after 120s");
        try { child.kill(); } catch { /* ignore */ }
        resolveCode(124);
      }, 120_000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolveCode(code ?? 1);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        log(`launch error: ${error.message}`);
        resolveCode(1);
      });
    });

    const appEvidence = existsSync(smokeOut) ? JSON.parse(readFileSync(smokeOut, "utf8")) : {};
    const payload = {
      platform: PLATFORM,
      mode: MODE,
      runnerOs: process.env.RUNNER_OS || `${process.platform}-${process.arch}`,
      sourceSha: process.env.BUILD_SOURCE_SHA || null,
      runId: process.env.GITHUB_RUN_ID || null,
      controlPlane: CP_URL,
      appExitCode: exitCode,
      ...appEvidence,
      timestamp: new Date().toISOString(),
    };
    writeFileSync(evidenceFile, JSON.stringify(payload, null, 2) + "\n", "utf8");

    const summary = summarize(payload);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary, "utf8");
    }
    console.log(summary);

    const passed = exitCode === 0 && payload.workbenchVisible === true && payload.tasks === 200 && payload.revoked === 401;
    if (!passed) {
      console.error(cpLog.slice(-4000));
      process.exitCode = 1;
    }
  } finally {
    try { controlPlane.kill(); } catch { /* ignore */ }
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((error) => {
  console.error(`[smoke] FAILED: ${error.message}`);
  process.exit(1);
});
