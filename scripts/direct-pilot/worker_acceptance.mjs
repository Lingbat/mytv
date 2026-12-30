#!/usr/bin/env node
/**
 * MyTV 0.17.2 direct-pilot Worker + D1 acceptance.
 *
 * This runner is intentionally independent from the browser fixtures and the
 * application build output. It bundles the real Worker entrypoints into a
 * temporary directory, starts loopback-only Miniflare instances, applies the
 * repository migrations to real D1 databases, and drives real authentication
 * and session routes. Every outbound Worker request is intercepted and fails
 * the run. Temporary credentials, cookies and media addresses are never
 * printed.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, stop as stopEsbuild } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, NoOpLog } from "miniflare";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, "../..");
const MIGRATIONS_DIR = join(ROOT_DIR, "migrations");
const ENTRY_DEFAULT = join(ROOT_DIR, "src", "worker", "index.ts");
const ENTRY_PILOT = join(ROOT_DIR, "src", "worker", "index-pilot.ts");
const ENV_SOURCE = join(ROOT_DIR, "src", "worker", "env.ts");
const DIRECT_PILOT_ROUTE = join(ROOT_DIR, "src", "worker", "routes", "direct-pilot.ts");
const DIRECT_EGRESS = join(ROOT_DIR, "src", "worker", "lib", "direct-egress.ts");

const SITE_ORIGIN = "https://mytv.acceptance.invalid";
const PILOT_ITEM_ID = "cgtn";
const BASELINE_MIGRATION_MAX = 18;
const SESSION_COOKIE = "mytv_session";

const CONFIG_PATH = "/api/admin/pilot-config";
const MATRIX_PATH = "/api/admin/pilot-matrix";
const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";

const REQUIRED_FILES = [
  ENTRY_DEFAULT,
  ENTRY_PILOT,
  ENV_SOURCE,
  DIRECT_PILOT_ROUTE,
  DIRECT_EGRESS,
];

const outbound = { attempts: 0 };
const runtimeReady = { count: 0 };
const results = [];
let temporaryRoot = "";
let bundleCounter = 0;

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function randomSecret(bytes = 24) {
  return randomBytes(bytes).toString("base64url");
}

function relativeToRoot(path) {
  return relative(ROOT_DIR, path);
}

function sanitizeForOutput(value) {
  return String(value)
    .replace(/https?:\/\/[^\s"'<>]+/g, "[redacted-url]")
    .replace(/mytv_session=[^;\s]+/g, "mytv_session=[redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[redacted-value]")
    .slice(0, 500);
}

function fail(message) {
  throw new Error(message);
}

function expectEqual(actual, expected, label) {
  if (actual !== expected) {
    fail(`${label}: 期望 ${expected}，实际 ${actual}`);
  }
}

function expectTruthy(value, label) {
  if (!value) fail(label);
}

function expectObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label}: 响应不是对象`);
  }
  return value;
}

function expectStatus(response, expected, label) {
  if (response.status !== expected) {
    const code = response.payload?.error?.code;
    const suffix = typeof code === "string" ? `，错误码 ${sanitizeForOutput(code)}` : "";
    fail(`${label}: HTTP ${response.status}（期望 ${expected}）${suffix}`);
  }
}

function expectNoStore(response, label) {
  expectEqual(response.headers.get("cache-control"), "no-store", `${label} Cache-Control`);
}

function expectLegacyError(response, expectedStatus, expectedCode, label) {
  expectStatus(response, expectedStatus, label);
  expectNoStore(response, label);
  const payload = expectObject(response.payload, label);
  if (Object.prototype.hasOwnProperty.call(payload, "version")) {
    fail(`${label}: 管理员 GET/旧接口不应使用 v2 错误包装`);
  }
  const error = expectObject(payload.error, `${label} error`);
  expectEqual(error.code, expectedCode, `${label} 错误码`);
  expectTruthy(typeof error.message === "string" && error.message.length > 0, `${label}: 缺少错误信息`);
}

function expectV2Error(response, expectedStatus, expectedCode, label) {
  expectStatus(response, expectedStatus, label);
  expectNoStore(response, label);
  const payload = expectObject(response.payload, label);
  expectEqual(payload.version, 2, `${label} version`);
  const error = expectObject(payload.error, `${label} error`);
  expectEqual(error.code, expectedCode, `${label} 错误码`);
  expectTruthy(typeof error.message === "string" && error.message.length > 0, `${label}: 缺少错误信息`);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function splitSqlStatements(sql) {
  const statements = [];
  let start = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  let words = [];
  let isTrigger = false;
  let triggerBlockDepth = 0;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];

    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (quote === "]") {
        if (char === "]") quote = null;
      } else if (char === quote) {
        if (next === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "-" && next === "-") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "[") {
      quote = "]";
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let wordEnd = index + 1;
      while (wordEnd < sql.length && /[A-Za-z_]/.test(sql[wordEnd])) wordEnd += 1;
      const word = sql.slice(index, wordEnd).toUpperCase();
      words.push(word);
      if (words.length >= 2 && words[0] === "CREATE" && (words[1] === "TRIGGER" || words[1] === "TEMP" || words[1] === "TEMPORARY")) {
        isTrigger = true;
      }
      if (isTrigger && word === "BEGIN") triggerBlockDepth += 1;
      if (isTrigger && word === "END" && triggerBlockDepth > 0) triggerBlockDepth -= 1;
      index = wordEnd - 1;
      continue;
    }
    if (char === ";") {
      if (!isTrigger || triggerBlockDepth === 0) {
        const statement = sql.slice(start, index + 1).trim();
        if (stripLeadingSqlComments(statement).length > 0) statements.push(statement);
        start = index + 1;
        words = [];
        isTrigger = false;
        triggerBlockDepth = 0;
      }
    }
  }

  const tail = sql.slice(start).trim();
  if (stripLeadingSqlComments(tail).length > 0) statements.push(tail);
  return statements;
}

function stripLeadingSqlComments(statement) {
  let rest = statement;
  for (;;) {
    const trimmed = rest.replace(/^\s+/, "");
    if (trimmed.startsWith("--")) {
      const newline = trimmed.indexOf("\n");
      rest = newline === -1 ? "" : trimmed.slice(newline + 1);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/", 2);
      rest = end === -1 ? "" : trimmed.slice(end + 2);
      continue;
    }
    return trimmed;
  }
}

async function applySqlFile(db, filePath) {
  const sql = readFileSync(filePath, "utf8");
  for (const statement of splitSqlStatements(sql)) {
    if (stripLeadingSqlComments(statement).length === 0) continue;
    await db.prepare(statement).run();
  }
}

function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort();
}

function migrationNumber(name) {
  const match = /^(\d{4})_/.exec(name);
  if (!match) throw new Error(`非法迁移文件名: ${name}`);
  return Number(match[1]);
}

async function applyMigrationSet(db, files) {
  for (const name of files) {
    await applySqlFile(db, join(MIGRATIONS_DIR, name));
  }
}

async function bundleEntry(entryPath, label) {
  bundleCounter += 1;
  const outfile = join(temporaryRoot, `${label}-${bundleCounter}.mjs`);
  await build({
    entryPoints: [entryPath],
    outfile,
    bundle: true,
    external: ["cloudflare:sockets"],
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    minify: false,
    legalComments: "none",
    logLevel: "silent",
  });
  return outfile;
}

async function openRuntime({ bundlePath, dbId, persistRoot, bindings }) {
  const script = readFileSync(bundlePath, "utf8");
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: "mytv-pilot-worker-acceptance",
      host: "127.0.0.1",
      inspectorPort: 0,
      logRequests: false,
      log: new NoOpLog(),
      telemetry: { enabled: false },
      compatibilityDate: "2026-12-19",
      modules: true,
      script,
      bindings,
      d1Databases: { DB: dbId },
      resourcePersistencePath: persistRoot,
      serviceBindings: {
        ASSETS: async (request) => {
          const pathname = new URL(request.url).pathname;
          if (pathname === "/") {
            return new Response("<!doctype html><title>synthetic-assets</title>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      },
      outboundService: async () => {
        outbound.attempts += 1;
        return new Response("outbound blocked by worker acceptance", { status: 503 });
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    const probe = await mf.dispatchFetch(`${SITE_ORIGIN}/__worker_acceptance_ready`, {
      method: "GET",
      redirect: "manual",
    });
    if (
      !probe ||
      typeof probe.status !== "number" ||
      typeof probe.arrayBuffer !== "function"
    ) {
      throw new TypeError("Worker 探活未返回 Response");
    }
    await probe.arrayBuffer();
    runtimeReady.count += 1;
    return {
      mf,
      db,
      async close() {
        await mf.dispose();
      },
    };
  } catch (error) {
    await mf.dispose().catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`本地 Worker 未成功启动: ${detail}`);
  }
}

function freshScenarioPaths(name) {
  const safeName = name.replace(/[^a-z0-9_-]/gi, "-").toLowerCase();
  return {
    dbId: `acceptance-${safeName}-${randomUUID()}`,
    persistRoot: join(temporaryRoot, `d1-${safeName}-${randomUUID()}`),
  };
}

function setCookieValue(headers) {
  let cookies = [];
  if (typeof headers.getSetCookie === "function") {
    cookies = headers.getSetCookie();
  }
  if (!cookies.length) {
    const raw = headers.get("set-cookie");
    if (raw) cookies = [raw];
  }
  for (const value of cookies) {
    const match = new RegExp(`(?:^|[,;\\s])(${SESSION_COOKIE}=[^;,]+)`).exec(value);
    if (match) return match[1];
  }
  return null;
}

async function apiRequest(runtime, pathname, options = {}) {
  const headers = {};
  if (options.auth?.cookie) headers.cookie = options.auth.cookie;
  if (options.csrf) headers["x-csrf-token"] = options.csrf;
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined) headers["content-type"] = "application/json";

  const init = { method: options.method ?? "GET", headers, redirect: "manual" };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await runtime.mf.dispatchFetch(`${SITE_ORIGIN}${pathname}`, init);
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  return { status: response.status, headers: response.headers, payload };
}

async function rawRequest(runtime, pathname) {
  const response = await runtime.mf.dispatchFetch(`${SITE_ORIGIN}${pathname}`, {
    method: "GET",
    redirect: "manual",
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

function authFromResponse(response, label) {
  const cookie = setCookieValue(response.headers);
  if (!cookie) fail(`${label}: 缺少真实会话 Cookie`);
  const payload = expectObject(response.payload, label);
  expectTruthy(typeof payload.csrfToken === "string" && payload.csrfToken.length > 0, `${label}: 缺少 CSRF`);
  const userId = payload.user?.id;
  expectTruthy(typeof userId === "string" && userId.length > 0, `${label}: 缺少用户 ID`);
  return {
    cookie,
    token: cookie.slice(`${SESSION_COOKIE}=`.length),
    csrf: payload.csrfToken,
    userId,
  };
}

async function seedRealIdentities(runtime, { setupCode, includeSecondAdmin = false }) {
  const adminPassword = randomSecret(28);
  const setup = await apiRequest(runtime, "/api/auth/setup", {
    method: "POST",
    origin: SITE_ORIGIN,
    body: { setupCode, username: "admin", password: adminPassword },
  });
  expectStatus(setup, 201, "真实管理员初始化");
  const admin = authFromResponse(setup, "真实管理员初始化");

  const viewerPassword = randomSecret(28);
  const viewerCreate = await apiRequest(runtime, "/api/admin/users", {
    method: "POST",
    origin: SITE_ORIGIN,
    auth: admin,
    csrf: admin.csrf,
    body: { username: "viewer", password: viewerPassword, role: "user" },
  });
  expectStatus(viewerCreate, 201, "创建普通用户");
  const viewerLogin = await apiRequest(runtime, "/api/auth/login", {
    method: "POST",
    origin: SITE_ORIGIN,
    body: { username: "viewer", password: viewerPassword },
  });
  expectStatus(viewerLogin, 200, "普通用户真实登录");
  const viewer = authFromResponse(viewerLogin, "普通用户真实登录");

  let admin2 = null;
  let admin2Password = "";
  if (includeSecondAdmin) {
    admin2Password = randomSecret(28);
    const create = await apiRequest(runtime, "/api/admin/users", {
      method: "POST",
      origin: SITE_ORIGIN,
      auth: admin,
      csrf: admin.csrf,
      body: { username: "admin2", password: admin2Password, role: "admin" },
    });
    expectStatus(create, 201, "创建第二管理员");
    const login = await apiRequest(runtime, "/api/auth/login", {
      method: "POST",
      origin: SITE_ORIGIN,
      body: { username: "admin2", password: admin2Password },
    });
    expectStatus(login, 200, "第二管理员真实登录");
    admin2 = authFromResponse(login, "第二管理员真实登录");
  }

  return { admin, viewer, admin2, admin2Password };
}

function planRequestBody(itemId, requestId) {
  return {
    version: 2,
    mediaPolicy: "strict-direct",
    requestId,
    media: {
      providerId: "pilot",
      providerRevision: "r1",
      itemId,
      scope: "general",
    },
    device: {
      version: 1,
      platform: "web",
      engine: "mse",
      formats: ["hls"],
      codecs: ["avc1.42e01e", "mp4a.40.2"],
      capabilities: ["anonymous-cors"],
    },
  };
}

function leaseRequestBody(lease) {
  return { version: 2, lease: { id: lease.id, generation: lease.generation } };
}

function validatePilotConfig(payload, expected) {
  const body = expectObject(payload, "pilot-config");
  expectEqual(body.adminMatrix, expected.adminMatrix, "pilot-config adminMatrix");
  if (expected.live === null) {
    expectEqual(body.live, null, "pilot-config live");
    return null;
  }
  const live = expectObject(body.live, "pilot-config live");
  expectEqual(live.itemId, PILOT_ITEM_ID, "pilot-config live.itemId");
  expectTruthy(typeof live.mediaOrigin === "string" && live.mediaOrigin.length > 0, "pilot-config live.mediaOrigin 缺失");
  let origin;
  try {
    origin = new URL(live.mediaOrigin);
  } catch {
    return fail("pilot-config live.mediaOrigin 不是合法地址");
  }
  expectEqual(origin.protocol, "https:", "pilot-config live.mediaOrigin 协议");
  if (origin.origin !== live.mediaOrigin) fail("pilot-config live.mediaOrigin 必须是规范化 origin");
  expectTruthy(!origin.username && !origin.password && !origin.search && !origin.hash, "pilot-config live.mediaOrigin 含不允许成分");
  expectTruthy(/^[0-9a-f]{64}$/.test(live.urlSha256 ?? ""), "pilot-config live.urlSha256 形状无效");
  return live;
}

function validateLivePlan(payload, requestId, liveConfig) {
  const plan = expectObject(payload, "直播计划");
  expectEqual(plan.version, 2, "计划 version");
  expectEqual(plan.mediaPolicy, "strict-direct", "计划 mediaPolicy");
  expectEqual(plan.requestId, requestId, "计划 requestId");
  expectEqual(plan.kind, "web-direct", "计划 kind");
  expectTruthy(typeof plan.planId === "string" && plan.planId.length > 0, "计划 planId 缺失");
  expectTruthy(Number.isFinite(plan.issuedAt), "计划 issuedAt 无效");
  expectTruthy(Number.isFinite(plan.startBefore) && plan.startBefore > plan.issuedAt, "计划 startBefore 无效");

  const lease = expectObject(plan.lease, "计划 lease");
  expectTruthy(typeof lease.id === "string" && lease.id.length > 0, "计划 lease.id 缺失");
  expectEqual(lease.generation, 1, "计划 lease.generation");
  expectTruthy(Number.isFinite(lease.expiresAt) && lease.expiresAt > Date.now(), "计划 lease.expiresAt 无效");
  expectTruthy(Number.isFinite(lease.renewAfter) && lease.renewAfter < lease.expiresAt, "计划 lease.renewAfter 无效");

  const target = expectObject(plan.target, "计划 target");
  expectEqual(target.engine, "mse", "计划 target.engine");
  expectEqual(target.format, "hls", "计划 target.format");
  expectTruthy(typeof target.url === "string" && target.url.length > 0, "计划 target.url 缺失");
  let parsed;
  try {
    parsed = new URL(target.url);
  } catch {
    return fail("计划 target.url 不是合法地址");
  }
  expectEqual(parsed.protocol, "https:", "计划 target.url 协议");
  expectTruthy(!parsed.username && !parsed.password, "计划 target.url 含凭据");
  expectEqual(sha256Hex(target.url), liveConfig.urlSha256, "计划 target.url 摘要与配置不一致");
  expectTruthy(Array.isArray(target.mediaOrigins) && target.mediaOrigins.length === 1, "计划 target.mediaOrigins 形状无效");
  if (target.mediaOrigins[0] !== liveConfig.mediaOrigin) fail("计划 target.mediaOrigins 与配置不一致");

  return {
    lease: { id: lease.id, generation: lease.generation, expiresAt: lease.expiresAt, renewAfter: lease.renewAfter },
    issuedAt: plan.issuedAt,
  };
}

function validateAdminMatrix(payload) {
  const body = expectObject(payload, "pilot-matrix");
  expectEqual(body.view, "admin", "矩阵 view");
  expectTruthy(typeof body.generated_at === "string" && Number.isFinite(Date.parse(body.generated_at)), "矩阵 generated_at 无效");
  expectTruthy(
    Array.isArray(body.key_dimensions) &&
      body.key_dimensions.length === 4 &&
      ["source_version", "content_entry", "device_family", "playback_engine"].every((key, index) => body.key_dimensions[index] === key),
    "矩阵 key_dimensions 不符合契约",
  );
  expectEqual(body.fixed_denominator, 40, "矩阵固定分母");
  expectObject(body.policy, "矩阵 policy");
  expectTruthy(Array.isArray(body.sources) && body.sources.length === 8, "矩阵来源行数量应为 8");
  expectTruthy(Array.isArray(body.terminals) && body.terminals.length === 5, "矩阵终端列数量应为 5");
  expectTruthy(Array.isArray(body.notes) && body.notes.length > 0, "矩阵管理员 notes 缺失");
  expectTruthy(Array.isArray(body.load_errors) && body.load_errors.length === 0, "生产矩阵不应加载本地演示证据");

  const summary = expectObject(body.summary, "矩阵 summary");
  expectEqual(summary.fixed_denominator, 40, "矩阵 summary.fixed_denominator");
  const counts = expectObject(summary.status_counts, "矩阵 summary.status_counts");
  for (const status of ["passed", "partial", "blocked", "failed", "unknown"]) {
    expectTruthy(Number.isInteger(counts[status]), `矩阵 status_counts.${status} 缺失`);
  }
  expectEqual(counts.unknown, 40, "矩阵未知总数");
  for (const status of ["passed", "partial", "blocked", "failed"]) {
    expectEqual(counts[status], 0, `矩阵 ${status} 应为 0`);
  }

  const direct = expectObject(summary.direct, "矩阵 summary.direct");
  expectEqual(direct.unknown, 40, "矩阵直连未知数");
  expectEqual(direct.sample_covered, 0, "矩阵直连采样覆盖");
  expectEqual(direct.conclusion_known, 0, "矩阵已有结论数");
  expectEqual(direct.unknown_pct, 100, "矩阵直连未知占比");

  const legacy = expectObject(summary.legacy, "矩阵 summary.legacy");
  expectEqual(legacy.denominator, 40, "矩阵旧路径分母");
  expectEqual(legacy.sampled, 0, "矩阵旧路径采样数");
  expectEqual(legacy.unknown, 40, "矩阵旧路径未知数");
  expectEqual(legacy.coverage_pct, 0, "矩阵旧路径覆盖率");
  expectEqual(legacy.unknown_pct, 100, "矩阵旧路径未知占比");

  const filter = expectObject(body.filter, "矩阵 filter");
  expectEqual(filter.source, "all", "矩阵 filter.source");
  expectEqual(filter.terminal, "all", "矩阵 filter.terminal");
  expectEqual(filter.visible_count, 40, "矩阵 filter.visible_count");

  const egress = expectObject(body.egress, "矩阵 egress");
  expectEqual(egress.schema, "mytv.direct-egress.v1", "矩阵 egress.schema");
  expectEqual(egress.scope, "control-handler-only", "矩阵 egress.scope");
  const measurement = expectObject(egress.measurement, "矩阵 egress.measurement");
  expectEqual(measurement.networkLayer, "not-observed", "矩阵 egress.measurement.networkLayer");
  expectEqual(measurement.mediaRequests, null, "矩阵未测媒体请求流量必须为 null");
  expectEqual(measurement.mediaBytes, null, "矩阵未测媒体字节流量必须为 null");

  const guard = expectObject(egress.guard, "矩阵 egress.guard");
  for (const key of ["killBlocked", "circuitBlocked", "serverFailures", "exceptions", "circuitOpened", "circuitProbes"]) {
    expectTruthy(Number.isInteger(guard[key]) && guard[key] >= 0, `矩阵 egress.guard.${key} 无效`);
  }
  const circuit = expectObject(egress.circuit, "矩阵 egress.circuit");
  expectTruthy(["closed", "open", "half_open"].includes(circuit.state), "矩阵 egress.circuit.state 无效");
  expectTruthy(Number.isInteger(circuit.consecutiveFailures) && circuit.consecutiveFailures >= 0, "矩阵 egress.circuit.consecutiveFailures 无效");
  expectTruthy(Number.isInteger(circuit.threshold) && circuit.threshold > 0, "矩阵 egress.circuit.threshold 无效");
  expectTruthy(Number.isInteger(circuit.cooldownMs) && circuit.cooldownMs > 0, "矩阵 egress.circuit.cooldownMs 无效");
  expectTruthy(circuit.openedAt === null || Number.isFinite(circuit.openedAt), "矩阵 egress.circuit.openedAt 无效");
  expectTruthy(circuit.retryAt === null || Number.isFinite(circuit.retryAt), "矩阵 egress.circuit.retryAt 无效");
  const operations = expectObject(egress.operations, "矩阵 egress.operations");
  for (const operation of ["plan", "renew", "stop"]) {
    const counters = expectObject(operations[operation], `矩阵 egress.operations.${operation}`);
    for (const key of ["requests", "allowed", "completed", "failed", "killBlocked", "circuitBlocked"]) {
      expectTruthy(Number.isInteger(counters[key]) && counters[key] >= 0, `矩阵 egress.operations.${operation}.${key} 无效`);
    }
  }
  expectTruthy(!/https?:\/\//i.test(JSON.stringify(egress)), "矩阵 egress 不得包含媒体地址");

  expectTruthy(Array.isArray(body.rows) && body.rows.length === 40, "矩阵管理员行数应为 40");
  const rowKeys = new Set();
  for (const candidate of body.rows) {
    const row = expectObject(candidate, "矩阵行");
    expectEqual(row.status, "unknown", "矩阵行 status");
    if (row.stored_status !== undefined) expectEqual(row.stored_status, "unknown", "矩阵行 stored_status");
    expectTruthy(typeof row.row_key === "string" && row.row_key.length > 0, "矩阵行 row_key 缺失");
    rowKeys.add(row.row_key);
    expectObject(row.key_parts, "矩阵行 key_parts");
    expectTruthy(typeof row.source_id === "string" && row.source_id.length > 0, "矩阵行 source_id 缺失");
    expectTruthy(typeof row.terminal_id === "string" && row.terminal_id.length > 0, "矩阵行 terminal_id 缺失");
    expectTruthy(typeof row.reason_code === "string" && row.reason_code.length > 0, "矩阵行 reason_code 缺失");
    expectTruthy(typeof row.reason === "string" && row.reason.length > 0, "矩阵行 reason 缺失");
    expectTruthy(Array.isArray(row.actions) && row.actions.length > 0, "矩阵行 actions 缺失");
    expectTruthy(Array.isArray(row.evidence) && row.evidence.length === 0, "生产矩阵行不应带演示证据");
    expectTruthy(row.samples === null || row.samples === undefined || (isRecord(row.samples) && sampleCountIsZero(row.samples)), "生产矩阵行不应有采样数");
    const legacyRow = expectObject(row.legacy, "矩阵行 legacy");
    expectEqual(legacyRow.status, "unknown", "矩阵行 legacy.status");
    expectEqual(legacyRow.sampled, false, "矩阵行 legacy.sampled");
  }
  expectEqual(rowKeys.size, 40, "矩阵 row_key 唯一数");
}

function sampleCountIsZero(samples) {
  for (const key of ["recorded", "passed", "blocked", "failed", "exited", "unrecorded"]) {
    const value = samples[key];
    if (value !== null && value !== undefined && value !== 0) return false;
  }
  return true;
}

async function countRows(db, table, where = "", args = []) {
  const sql = `SELECT COUNT(*) AS count FROM ${table}${where ? ` WHERE ${where}` : ""}`;
  let statement = db.prepare(sql);
  if (args.length) statement = statement.bind(...args);
  const row = await statement.first();
  return Number(row?.count ?? 0);
}

async function assertLeaseStorageClean(runtime, liveConfig, identities) {
  const leases = await runtime.db.prepare("SELECT * FROM pilot_leases").all();
  const requests = await runtime.db.prepare("SELECT * FROM pilot_lease_requests").all();
  const serialized = JSON.stringify([leases.results ?? [], requests.results ?? []]);
  if (/https?:\/\//i.test(serialized)) fail("租约表包含媒体地址");
  if (serialized.includes(liveConfig.mediaOrigin)) fail("租约表包含媒体 origin");
  const secrets = [
    identities.admin.token,
    identities.admin.csrf,
    identities.viewer.token,
    identities.viewer.csrf,
  ];
  for (const secret of secrets) {
    if (secret && serialized.includes(secret)) fail("租约表包含原始会话或 CSRF 凭据");
  }
}

async function runScenario(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    const message = sanitizeForOutput(error instanceof Error ? error.message : error);
    results.push({ name, ok: false, message });
    console.error(`FAIL ${name}: ${message}`);
  }
}

async function preflight() {
  const missing = REQUIRED_FILES.filter((path) => !existsSync(path));
  if (missing.length) {
    throw new Error(`缺少并行交付文件: ${missing.map(relativeToRoot).join(", ")}`);
  }
  const envSource = readFileSync(ENV_SOURCE, "utf8");
  const missingBindings = ["MYTV_PILOT_MATRIX", "MYTV_PILOT_LIVE", "MYTV_PILOT_KILL"].filter(
    (key) => !envSource.includes(key),
  );
  if (missingBindings.length) {
    throw new Error(`Env 缺少试点绑定声明: ${missingBindings.join(", ")}`);
  }
  temporaryRoot = mkdtempSync(join(tmpdir(), "mytv-pilot-worker-acceptance-"));
  const [defaultBundle, pilotBundle] = await Promise.all([
    bundleEntry(ENTRY_DEFAULT, "default-entry"),
    bundleEntry(ENTRY_PILOT, "pilot-entry"),
  ]);
  return { defaultBundle, pilotBundle };
}

async function main() {
  let bundles;
  try {
    bundles = await preflight();
  } catch (error) {
    console.error(`BLOCKED preflight: ${sanitizeForOutput(error instanceof Error ? error.message : error)}`);
    process.exitCode = 2;
    return;
  }

  const allMigrations = migrationFiles();
  const upgradeMigrations = allMigrations.filter((name) => migrationNumber(name) > BASELINE_MIGRATION_MAX);
  const baselineMigrations = allMigrations.filter((name) => migrationNumber(name) <= BASELINE_MIGRATION_MAX);
  const setupCode = randomSecret(24);

  try {
    await runScenario("默认入口不挂试点且保留原业务", async () => {
      const paths = freshScenarioPaths("default");
      const runtime = await openRuntime({
        bundlePath: bundles.defaultBundle,
        ...paths,
        bindings: {
          SETUP_CODE: setupCode,
          MYTV_PILOT_MATRIX: "1",
          MYTV_PILOT_LIVE: PILOT_ITEM_ID,
        },
      });
      try {
        await applyMigrationSet(runtime.db, allMigrations);
        const identities = await seedRealIdentities(runtime, { setupCode });
        expectStatus(await apiRequest(runtime, "/api/me", { auth: identities.admin }), 200, "默认入口原会话仍有效");
        expectStatus(await apiRequest(runtime, "/api/auth/setup-status"), 200, "默认入口 setup-status");
        expectLegacyError(
          await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin }),
          404,
          "not_found",
          "默认入口 pilot-config 404",
        );
        expectLegacyError(
          await apiRequest(runtime, MATRIX_PATH, { auth: identities.admin }),
          404,
          "not_found",
          "默认入口 pilot-matrix 404",
        );
        expectLegacyError(
          await apiRequest(runtime, PLANS_PATH, {
            method: "POST",
            auth: identities.admin,
            csrf: identities.admin.csrf,
            origin: SITE_ORIGIN,
            body: planRequestBody(PILOT_ITEM_ID, "default-entry-plan"),
          }),
          404,
          "not_found",
          "默认入口 v2 计划 404",
        );
        const asset = await rawRequest(runtime, "/");
        expectStatus(asset, 200, "默认入口静态资源回退");
        expectTruthy(asset.text.includes("synthetic-assets"), "默认入口静态资源内容异常");
      } finally {
        await runtime.close();
      }
    });

    await runScenario("双关404、精确开关与独立矩阵", async () => {
      const paths = freshScenarioPaths("switches");
      let runtime = await openRuntime({
        bundlePath: bundles.pilotBundle,
        ...paths,
        bindings: { SETUP_CODE: setupCode },
      });
      try {
        await applyMigrationSet(runtime.db, allMigrations);
        const identities = await seedRealIdentities(runtime, { setupCode });

        expectLegacyError(
          await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin }),
          404,
          "not_found",
          "双关 config 404",
        );
        expectLegacyError(
          await apiRequest(runtime, MATRIX_PATH, { auth: identities.admin }),
          404,
          "not_found",
          "双关 matrix 404",
        );
        expectV2Error(
          await apiRequest(runtime, PLANS_PATH, {
            method: "POST",
            auth: identities.admin,
            csrf: identities.admin.csrf,
            origin: SITE_ORIGIN,
            body: planRequestBody(PILOT_ITEM_ID, "both-off-plan"),
          }),
          404,
          "not_found",
          "双关 v2 计划 404",
        );
        expectStatus(await apiRequest(runtime, "/api/me", { auth: identities.admin }), 200, "双关旧路径仍有效");

        await runtime.close();
        runtime = await openRuntime({
          bundlePath: bundles.pilotBundle,
          ...paths,
          bindings: { SETUP_CODE: setupCode, MYTV_PILOT_MATRIX: "true" },
        });
        expectLegacyError(
          await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin }),
          404,
          "not_found",
          "矩阵开关非精确 1 应关闭",
        );
        expectLegacyError(
          await apiRequest(runtime, MATRIX_PATH, { auth: identities.admin }),
          404,
          "not_found",
          "矩阵开关非精确 1 matrix 404",
        );

        await runtime.close();
        runtime = await openRuntime({
          bundlePath: bundles.pilotBundle,
          ...paths,
          bindings: { SETUP_CODE: setupCode, MYTV_PILOT_MATRIX: "1" },
        });

        const unauthConfig = await apiRequest(runtime, CONFIG_PATH);
        expectLegacyError(unauthConfig, 401, "unauthorized", "未登录 config 401");
        const unauthMatrix = await apiRequest(runtime, MATRIX_PATH);
        expectLegacyError(unauthMatrix, 401, "unauthorized", "未登录 matrix 401");

        const viewerConfig = await apiRequest(runtime, CONFIG_PATH, { auth: identities.viewer });
        expectLegacyError(viewerConfig, 403, "forbidden", "普通用户 config 403");
        const viewerMatrix = await apiRequest(runtime, MATRIX_PATH, { auth: identities.viewer });
        expectLegacyError(viewerMatrix, 403, "forbidden", "普通用户 matrix 403");

        const config = await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin });
        expectStatus(config, 200, "管理员矩阵模式 config 200");
        expectNoStore(config, "管理员 config");
        validatePilotConfig(config.payload, { adminMatrix: true, live: null });

        const matrix = await apiRequest(runtime, MATRIX_PATH, { auth: identities.admin });
        expectStatus(matrix, 200, "管理员 matrix 200");
        expectNoStore(matrix, "管理员 matrix");
        validateAdminMatrix(matrix.payload);

        const planWithoutLive = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "matrix-only-plan"),
        });
        expectV2Error(planWithoutLive, 404, "not_found", "仅矩阵开启时 live 计划 404");
      } finally {
        await runtime.close();
      }
    });

    await runScenario("仅直播模式、管理员三路由、普通用户403、CSRF与跨站", async () => {
      const paths = freshScenarioPaths("live");
      let runtime = await openRuntime({
        bundlePath: bundles.pilotBundle,
        ...paths,
        bindings: {
          SETUP_CODE: setupCode,
          MYTV_PILOT_LIVE: PILOT_ITEM_ID,
          MYTV_PILOT_KILL: "true",
        },
      });
      try {
        await applyMigrationSet(runtime.db, allMigrations);
        const identities = await seedRealIdentities(runtime, { setupCode });

        const configResponse = await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin });
        expectStatus(configResponse, 200, "仅直播 config 200");
        expectNoStore(configResponse, "仅直播 config");
        const liveConfig = validatePilotConfig(configResponse.payload, { adminMatrix: false, live: true });
        expectLegacyError(
          await apiRequest(runtime, MATRIX_PATH, { auth: identities.admin }),
          404,
          "not_found",
          "仅直播 matrix 404",
        );
        expectLegacyError(
          await apiRequest(runtime, CONFIG_PATH),
          401,
          "unauthorized",
          "未登录 config 401",
        );

        const noCsrfPlan = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "no-csrf-plan"),
        });
        expectV2Error(noCsrfPlan, 403, "csrf_invalid", "管理员计划缺 CSRF 403");

        const wrongCsrfPlan = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: "synthetic-wrong-csrf",
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "wrong-csrf-plan"),
        });
        expectV2Error(wrongCsrfPlan, 403, "csrf_invalid", "管理员计划错 CSRF 403");

        const crossSitePlan = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: "https://cross-site.invalid",
          body: planRequestBody(PILOT_ITEM_ID, "cross-site-plan"),
        });
        expectV2Error(crossSitePlan, 403, "csrf_invalid", "管理员计划跨站 403");

        const issued = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "admin-live-plan"),
        });
        expectStatus(issued, 200, "管理员计划签发 200");
        expectNoStore(issued, "管理员计划签发");
        const livePlan = validateLivePlan(issued.payload, "admin-live-plan", liveConfig);
        expectEqual(await countRows(runtime.db, "pilot_leases"), 1, "签发后租约数");

        const unauthPlan = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "unauth-plan"),
        });
        expectV2Error(unauthPlan, 401, "auth_required", "未登录计划 401");
        const unauthRenew = await apiRequest(runtime, RENEW_PATH, {
          method: "POST",
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(unauthRenew, 401, "auth_required", "未登录续租 401");
        const unauthStop = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(unauthStop, 401, "auth_required", "未登录停租 401");

        expectLegacyError(
          await apiRequest(runtime, CONFIG_PATH, { auth: identities.viewer }),
          403,
          "forbidden",
          "普通用户 config 403",
        );
        const viewerPlan = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.viewer,
          csrf: identities.viewer.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "viewer-plan"),
        });
        expectV2Error(viewerPlan, 403, "provider_disabled", "普通用户有效CSRF计划 403");

        const viewerRenew = await apiRequest(runtime, RENEW_PATH, {
          method: "POST",
          auth: identities.viewer,
          csrf: identities.viewer.csrf,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(viewerRenew, 403, "provider_disabled", "普通用户有效CSRF续租 403");

        const viewerStop = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          auth: identities.viewer,
          csrf: identities.viewer.csrf,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(viewerStop, 403, "provider_disabled", "普通用户有效CSRF停租 403");
        expectEqual(await countRows(runtime.db, "pilot_leases"), 1, "普通用户停租后管理员租约仍存在");

        const noCsrfRenew = await apiRequest(runtime, RENEW_PATH, {
          method: "POST",
          auth: identities.admin,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(noCsrfRenew, 403, "csrf_invalid", "管理员续租缺 CSRF 403");
        const wrongCsrfRenew = await apiRequest(runtime, RENEW_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: "synthetic-wrong-csrf",
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(wrongCsrfRenew, 403, "csrf_invalid", "管理员续租错 CSRF 403");
        const crossSiteRenew = await apiRequest(runtime, RENEW_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: "https://cross-site.invalid",
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(crossSiteRenew, 403, "csrf_invalid", "管理员续租跨站 403");

        const noCsrfStop = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          auth: identities.admin,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(noCsrfStop, 403, "csrf_invalid", "管理员停租缺 CSRF 403");
        const wrongCsrfStop = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: "synthetic-wrong-csrf",
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(wrongCsrfStop, 403, "csrf_invalid", "管理员停租错 CSRF 403");
        const crossSiteStop = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: "https://cross-site.invalid",
          body: leaseRequestBody(livePlan.lease),
        });
        expectV2Error(crossSiteStop, 403, "csrf_invalid", "管理员停租跨站 403");
        expectEqual(await countRows(runtime.db, "pilot_leases"), 1, "CSRF拒绝后租约仍存在");

        const renewed = await apiRequest(runtime, RENEW_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectStatus(renewed, 200, "管理员续租 200");
        expectNoStore(renewed, "管理员续租");
        const renewedBody = expectObject(renewed.payload, "续租响应");
        expectEqual(renewedBody.version, 2, "续租 version");
        const renewedLease = expectObject(renewedBody.lease, "续租 lease");
        expectEqual(renewedLease.id, livePlan.lease.id, "续租 lease.id");
        expectEqual(renewedLease.generation, livePlan.lease.generation, "续租 lease.generation");
        expectTruthy(renewedLease.expiresAt >= livePlan.lease.expiresAt, "续租未延长 expiry");
        await assertLeaseStorageClean(runtime, liveConfig, identities);

        const stopped = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(livePlan.lease),
        });
        expectStatus(stopped, 200, "管理员停租 200");
        expectNoStore(stopped, "管理员停租");
        expectEqual(stopped.payload?.ok, true, "停租响应 ok");
        expectEqual(await countRows(runtime.db, "pilot_leases"), 0, "停租后租约数");

        const killLeaseResponse = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "kill-circuit-lease"),
        });
        expectStatus(killLeaseResponse, 200, "kill 前建立有效租约");
        const killLease = validateLivePlan(killLeaseResponse.payload, "kill-circuit-lease", liveConfig);
        const beforeKillRow = await runtime.db.prepare("SELECT expires_at, renew_after FROM pilot_leases WHERE id = ?")
          .bind(killLease.lease.id)
          .first();

        await runtime.close();
        runtime = await openRuntime({
          bundlePath: bundles.pilotBundle,
          ...paths,
          bindings: {
            SETUP_CODE: setupCode,
            MYTV_PILOT_LIVE: PILOT_ITEM_ID,
            MYTV_PILOT_KILL: "1",
          },
        });
        const killedConfig = await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin });
        expectStatus(killedConfig, 200, "kill 模式配置仍可供管理员查看");
        validatePilotConfig(killedConfig.payload, { adminMatrix: false, live: null });

        const killedPlan = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "killed-plan"),
        });
        expectV2Error(killedPlan, 503, "strict_direct_unavailable", "kill 阻断新计划");

        const killedRenew = await apiRequest(runtime, RENEW_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(killLease.lease),
        });
        expectV2Error(killedRenew, 503, "strict_direct_unavailable", "kill 阻断续租");

        const afterKillRow = await runtime.db.prepare("SELECT expires_at, renew_after FROM pilot_leases WHERE id = ?")
          .bind(killLease.lease.id)
          .first();
        expectEqual(afterKillRow?.expires_at, beforeKillRow?.expires_at, "kill 后租约期限不得变化");
        expectEqual(afterKillRow?.renew_after, beforeKillRow?.renew_after, "kill 后续租时间不得变化");
        expectEqual(await countRows(runtime.db, "pilot_leases"), 1, "kill 后有效租约仍保留供停租");

        const killedStop = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(killLease.lease),
        });
        expectStatus(killedStop, 200, "kill 下仍可停租");
        expectEqual(await countRows(runtime.db, "pilot_leases"), 0, "kill 下停租后租约数");
      } finally {
        await runtime.close();
      }
    });

    await runScenario("注销与管理员禁用即时撤销", async () => {
      const paths = freshScenarioPaths("revoke");
      let runtime = await openRuntime({
        bundlePath: bundles.pilotBundle,
        ...paths,
        bindings: { SETUP_CODE: setupCode, MYTV_PILOT_LIVE: PILOT_ITEM_ID },
      });
      try {
        await applyMigrationSet(runtime.db, allMigrations);
        const identities = await seedRealIdentities(runtime, { setupCode, includeSecondAdmin: true });
        const configResponse = await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin });
        expectStatus(configResponse, 200, "撤销场景配置");
        const liveConfig = validatePilotConfig(configResponse.payload, { adminMatrix: false, live: true });

        const firstIssue = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin2,
          csrf: identities.admin2.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "revoke-logout-plan"),
        });
        expectStatus(firstIssue, 200, "第二管理员签发计划");
        const firstLease = validateLivePlan(firstIssue.payload, "revoke-logout-plan", liveConfig).lease;

        const logout = await apiRequest(runtime, "/api/auth/logout", {
          method: "POST",
          auth: identities.admin2,
          csrf: identities.admin2.csrf,
          origin: SITE_ORIGIN,
        });
        expectStatus(logout, 200, "第二管理员注销");
        expectLegacyError(
          await apiRequest(runtime, "/api/me", { auth: identities.admin2 }),
          401,
          "unauthorized",
          "注销后旧会话失效",
        );
        expectEqual(await countRows(runtime.db, "pilot_leases"), 0, "注销后试点租约清理");
        expectEqual(await countRows(runtime.db, "pilot_lease_requests"), 0, "注销后试点续租绑定清理");
        expectV2Error(
          await apiRequest(runtime, RENEW_PATH, {
            method: "POST",
            auth: identities.admin2,
            csrf: identities.admin2.csrf,
            origin: SITE_ORIGIN,
            body: leaseRequestBody(firstLease),
          }),
          401,
          "auth_required",
          "注销旧会话续租 401",
        );
        expectV2Error(
          await apiRequest(runtime, PLANS_PATH, {
            method: "POST",
            auth: identities.admin2,
            csrf: identities.admin2.csrf,
            origin: SITE_ORIGIN,
            body: planRequestBody(PILOT_ITEM_ID, "revoke-logout-reissue"),
          }),
          401,
          "auth_required",
          "注销旧会话重签 401",
        );

        const relogin = await apiRequest(runtime, "/api/auth/login", {
          method: "POST",
          origin: SITE_ORIGIN,
          body: { username: "admin2", password: identities.admin2Password },
        });
        expectStatus(relogin, 200, "第二管理员重新登录");
        const admin2New = authFromResponse(relogin, "第二管理员重新登录");
        const secondIssue = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: admin2New,
          csrf: admin2New.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "revoke-disable-plan"),
        });
        expectStatus(secondIssue, 200, "第二管理员重新签发");
        const secondLease = validateLivePlan(secondIssue.payload, "revoke-disable-plan", liveConfig).lease;

        const disable = await apiRequest(runtime, `/api/admin/users/${encodeURIComponent(identities.admin2.userId)}`, {
          method: "PATCH",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: { disabled: true },
        });
        expectStatus(disable, 200, "管理员禁用第二管理员");
        expectLegacyError(
          await apiRequest(runtime, "/api/me", { auth: admin2New }),
          401,
          "unauthorized",
          "禁用后旧会话失效",
        );
        expectV2Error(
          await apiRequest(runtime, RENEW_PATH, {
            method: "POST",
            auth: admin2New,
            csrf: admin2New.csrf,
            origin: SITE_ORIGIN,
            body: leaseRequestBody(secondLease),
          }),
          401,
          "auth_required",
          "禁用后旧会话续租 401",
        );
        expectV2Error(
          await apiRequest(runtime, PLANS_PATH, {
            method: "POST",
            auth: admin2New,
            csrf: admin2New.csrf,
            origin: SITE_ORIGIN,
            body: planRequestBody(PILOT_ITEM_ID, "revoke-disable-reissue"),
          }),
          401,
          "auth_required",
          "禁用后旧会话重签 401",
        );
        expectEqual(
          await countRows(runtime.db, "sessions", "user_id = ?", [identities.admin2.userId]),
          0,
          "禁用后该用户会话数",
        );
        expectEqual(await countRows(runtime.db, "pilot_leases"), 0, "禁用后试点租约清理");
        expectEqual(await countRows(runtime.db, "pilot_lease_requests"), 0, "禁用后试点续租绑定清理");
        expectStatus(await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin }), 200, "主管理员会话不受影响");
      } finally {
        await runtime.close();
      }
    });

    await runScenario("0018 基线迁移升级保留会话并启用试点", async () => {
      if (upgradeMigrations.length === 0) {
        fail("缺少 0018 之后的新迁移，无法验收升级路径");
      }
      const paths = freshScenarioPaths("upgrade");
      const runtime = await openRuntime({
        bundlePath: bundles.pilotBundle,
        ...paths,
        bindings: {
          SETUP_CODE: setupCode,
          MYTV_PILOT_MATRIX: "1",
          MYTV_PILOT_LIVE: PILOT_ITEM_ID,
        },
      });
      try {
        await applyMigrationSet(runtime.db, baselineMigrations);
        const identities = await seedRealIdentities(runtime, { setupCode });
        expectEqual(await countRows(runtime.db, "users"), 2, "升级前用户数");
        expectEqual(await countRows(runtime.db, "sessions"), 2, "升级前会话数");
        expectStatus(await apiRequest(runtime, "/api/me", { auth: identities.admin }), 200, "升级前管理员会话");
        expectStatus(await apiRequest(runtime, "/api/me", { auth: identities.viewer }), 200, "升级前普通用户会话");

        await applyMigrationSet(runtime.db, upgradeMigrations);
        expectEqual(await countRows(runtime.db, "sqlite_master", "type = 'table' AND name = 'pilot_leases'"), 1, "升级后 pilot_leases 表");
        expectEqual(await countRows(runtime.db, "sqlite_master", "type = 'table' AND name = 'pilot_lease_requests'"), 1, "升级后 pilot_lease_requests 表");
        expectEqual(await countRows(runtime.db, "users"), 2, "升级后用户数");
        expectEqual(await countRows(runtime.db, "sessions"), 2, "升级后会话数");
        const setting = await runtime.db.prepare("SELECT value FROM settings WHERE key = 'proxy_enabled'").first();
        expectEqual(setting?.value, "1", "升级后原设置保留");

        expectStatus(await apiRequest(runtime, "/api/me", { auth: identities.admin }), 200, "升级后管理员会话仍有效");
        expectStatus(await apiRequest(runtime, "/api/me", { auth: identities.viewer }), 200, "升级后普通用户会话仍有效");

        const configResponse = await apiRequest(runtime, CONFIG_PATH, { auth: identities.admin });
        expectStatus(configResponse, 200, "升级后管理员 config 200");
        const liveConfig = validatePilotConfig(configResponse.payload, { adminMatrix: true, live: true });
        const matrix = await apiRequest(runtime, MATRIX_PATH, { auth: identities.admin });
        expectStatus(matrix, 200, "升级后管理员 matrix 200");
        validateAdminMatrix(matrix.payload);

        const issued = await apiRequest(runtime, PLANS_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: planRequestBody(PILOT_ITEM_ID, "upgrade-plan"),
        });
        expectStatus(issued, 200, "升级后管理员计划签发 200");
        const plan = validateLivePlan(issued.payload, "upgrade-plan", liveConfig);
        const stopped = await apiRequest(runtime, STOP_PATH, {
          method: "POST",
          auth: identities.admin,
          csrf: identities.admin.csrf,
          origin: SITE_ORIGIN,
          body: leaseRequestBody(plan.lease),
        });
        expectStatus(stopped, 200, "升级后管理员停租 200");
      } finally {
        await runtime.close();
      }
    });
  } finally {
    if (runtimeReady.count === 0) {
      results.push({ name: "零 Worker 出站", ok: false, message: "没有 Worker 成功启动，出站结果未知" });
      console.error("FAIL 零 Worker 出站: 没有 Worker 成功启动，出站结果未知");
    } else if (outbound.attempts !== 0) {
      results.push({ name: "零 Worker 出站", ok: false, message: `检测到 ${outbound.attempts} 次出站请求` });
      console.error(`FAIL 零 Worker 出站: 检测到 ${outbound.attempts} 次出站请求`);
    } else {
      results.push({ name: "零 Worker 出站", ok: true });
      console.log(`PASS 零 Worker 出站（已成功启动 ${runtimeReady.count} 个实例）`);
    }
    await stopEsbuild().catch(() => undefined);
    if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
  }

  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  console.log(
    `汇总: ${passed}/${results.length} 通过，${failed} 失败，成功启动 Worker ${runtimeReady.count} 个，Worker 出站 ${outbound.attempts} 次`,
  );
  if (failed > 0 || results.length === 0) process.exitCode = 1;
}

await main();
