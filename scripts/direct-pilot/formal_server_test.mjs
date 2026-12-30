#!/usr/bin/env node
/**
 * Integration and contract tests for scripts/direct-pilot/formal_server.mjs.
 *
 * The tests spawn the formal server against the real compiled pilot worker in
 * dist/pages-pilot/_worker.js, drive real D1-backed auth/matrix/live APIs over
 * loopback HTTP, and verify that no credentials or media URLs are written to
 * logs. The spawned process inherits no proxy or cloud environment.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildWorkerRequestUrl,
  createOutboundBlocker,
  parseLoopbackPilotOrigin,
  PilotHttpError,
  splitSqlStatements,
} from "./formal_server.mjs";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions, NoOpLog } = require("miniflare");

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, "../..");
const FORMAL_SERVER = join(SCRIPT_DIR, "formal_server.mjs");
const WORKER_BUNDLE = join(ROOT_DIR, "dist", "pages-pilot", "_worker.js");
const MIGRATIONS_DIR = join(ROOT_DIR, "migrations");
const VIEWER_ROLE_ORIGIN = "https://formal-viewer-role.invalid";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE_ORIGIN = "https://127.0.0.1:43123";
const CROSS_ORIGIN = "https://127.0.0.1:59999";
const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectHttpError(fn, status, code, label) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  check(thrown instanceof PilotHttpError, `${label}: expected PilotHttpError`);
  check(thrown.status === status, `${label}: unexpected status`);
  if (code) check(thrown.code === code, `${label}: unexpected code`);
}

function planBody(itemId, requestId) {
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

async function applyTestMigrations(db) {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort();
  check(files.length > 0, "test migrations are missing");
  for (const name of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    for (const statement of splitSqlStatements(sql)) {
      await db.prepare(statement).run();
    }
  }
}

async function seedTestIdentity(db, { id, username, role }) {
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(24).toString("base64url");
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO users
         (id, username, password_hash, role, disabled, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, NULL)`,
    )
    .bind(id, username, "synthetic-test-no-password", role, now, now)
    .run();
  await db
    .prepare(
      `INSERT INTO sessions
         (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      sha256Hex(token),
      id,
      csrf,
      now,
      now + SESSION_TTL_MS,
      "formal-server-viewer-test",
      "127.0.0.1",
    )
    .run();
  return { id, username, role, cookie: `mytv_session=${token}`, csrf };
}

async function dispatchWorkerJson(mf, origin, pathname, options = {}) {
  const method = (options.method ?? "GET").toUpperCase();
  const headers = { ...(options.headers ?? {}) };
  const init = { method, headers, redirect: "manual" };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const response = await mf.dispatchFetch(`${origin}${pathname}`, init);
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

function requestLocal(port, pathname, options = {}) {
  const method = (options.method ?? "GET").toUpperCase();
  const body = options.body === undefined ? null : JSON.stringify(options.body);
  const headers = { accept: "application/json", ...(options.headers ?? {}) };
  if (body !== null) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolveResponse, rejectResponse) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let payload = null;
          if (raw) {
            try {
              payload = JSON.parse(raw);
            } catch {
              payload = null;
            }
          }
          resolveResponse({
            status: res.statusCode ?? 0,
            headers: res.headers,
            payload,
          });
        });
      },
    );
    req.on("error", () => rejectResponse(new Error(`loopback request failed: ${pathname}`)));
    req.setTimeout(15_000, () => {
      req.destroy();
      rejectResponse(new Error(`loopback request timed out: ${pathname}`));
    });
    if (body !== null) req.write(body);
    req.end();
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    let settled = false;
    const finish = (info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveExit(info);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, signal: "SIGKILL" });
    }, timeoutMs);
    timer.unref();
    child.once("exit", (code, signal) => finish({ code, signal }));
  });
}

function spawnFormalServer(itemId) {
  return spawn(process.execPath, [FORMAL_SERVER, itemId], {
    cwd: ROOT_DIR,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: tmpdir(),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function startFormalServer(itemId, timeoutMs = 30_000) {
  const child = spawnFormalServer(itemId);
  let stdoutBuffer = "";
  let readyDelivered = false;
  let extraStdoutLines = 0;
  let stderrBytes = 0;
  let readyResolve;
  let readyReject;

  const ready = new Promise((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });
  const timer = setTimeout(() => {
    readyReject(new Error("formal server readiness timeout"));
    child.kill("SIGKILL");
  }, timeoutMs);
  timer.unref();

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    for (;;) {
      const newline = stdoutBuffer.indexOf("\n");
      if (newline === -1) break;
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!readyDelivered) {
        readyDelivered = true;
        clearTimeout(timer);
        let meta = null;
        try {
          meta = JSON.parse(line);
        } catch {
          readyReject(new Error("formal server first stdout line is not valid JSON"));
          child.kill("SIGKILL");
          return;
        }
        readyResolve(meta);
      } else if (line.length > 0) {
        extraStdoutLines += 1;
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
  });
  child.once("exit", (code, signal) => {
    clearTimeout(timer);
    if (!readyDelivered) {
      readyReject(new Error(`formal server exited before readiness: code=${code} signal=${signal}`));
    }
  });

  let meta;
  try {
    meta = await ready;
  } catch (error) {
    await waitForExit(child, 1_000);
    throw error;
  }

  check(isRecord(meta), "formal server readiness payload must be an object");
  check(
    Object.keys(meta).sort().join(",") === "cookie,csrf,port",
    "formal server first line must contain exactly port,cookie,csrf",
  );
  check(
    Number.isInteger(meta.port) && meta.port > 0 && meta.port <= 65535,
    "formal server port is invalid",
  );
  check(typeof meta.cookie === "string" && meta.cookie.startsWith("mytv_session="), "session cookie is invalid");
  check(meta.cookie.length > "mytv_session=".length + 20, "session cookie value is too short");
  check(typeof meta.csrf === "string" && meta.csrf.length >= 24, "csrf token is invalid");

  return {
    child,
    meta,
    extraStdoutLines: () => extraStdoutLines,
    stderrBytes: () => stderrBytes,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const exited = await waitForExit(child, 5_000);
      check(exited.code === 0, "formal server did not exit cleanly after SIGTERM");
    },
  };
}

test("validates loopback x-pilot-origin and blocks /api target escape", () => {
  check(
    parseLoopbackPilotOrigin("https://127.0.0.1:43123") === "https://127.0.0.1:43123",
    "IPv4 loopback origin rejected",
  );
  check(
    parseLoopbackPilotOrigin("http://localhost:8080/") === "http://localhost:8080",
    "localhost origin with trailing slash was not normalized",
  );
  check(
    parseLoopbackPilotOrigin("https://[::1]:43123") === "https://[::1]:43123",
    "IPv6 loopback origin rejected",
  );

  for (const badOrigin of [
    "https://media.example",
    "https://127.0.0.1.evil.example",
    "https://user@127.0.0.1:43123",
    "https://127.0.0.1:43123/extra",
    "https://127.0.0.1:43123/?x=1",
    "ftp://127.0.0.1:43123",
    "",
  ]) {
    expectHttpError(
      () => parseLoopbackPilotOrigin(badOrigin),
      400,
      "invalid_pilot_origin",
      "invalid pilot origin",
    );
  }

  const url = buildWorkerRequestUrl("/api/me?x=1", "https://127.0.0.1:43123");
  check(url === "https://127.0.0.1:43123/api/me?x=1", "worker request URL was not constructed from x-pilot-origin");

  for (const badTarget of [
    "//evil.example/api/me",
    "https://127.0.0.1:43123/api/me",
    "/api/../p/anything",
    "/api/%2e%2e/p/anything",
    "/api/..\\p/anything",
    "/p/api/me",
  ]) {
    expectHttpError(
      () => buildWorkerRequestUrl(badTarget, "https://127.0.0.1:43123"),
      400,
      "invalid_request_target",
      "escaped worker target",
    );
  }
});

test("outbound blocker rejects fetch and increments attempts without echoing URLs", async () => {
  const state = { attempts: 0 };
  const blocked = createOutboundBlocker(state);
  const response = await blocked(new Request("https://blocked.invalid/private-media.m3u8"));
  check(response.status === 503, "blocked outbound fetch must return 503");
  check(state.attempts === 1, "blocked outbound fetch was not counted");
  const text = await response.text();
  check(!text.includes("blocked.invalid"), "outbound rejection leaked a URL");
  check(!text.includes("private-media"), "outbound rejection leaked a media path");
});

test("Miniflare outboundService intercepts and counts a worker fetch", async () => {
  const state = { attempts: 0 };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: "formal-outbound-counter-test",
      host: "127.0.0.1",
      port: 0,
      inspectorHost: "127.0.0.1",
      inspectorPort: 0,
      logRequests: false,
      log: new NoOpLog(),
      telemetry: { enabled: false },
      compatibilityDate: "2026-12-19",
      modules: true,
      script: `export default {
        async fetch() {
          const upstream = await fetch("http://127.0.0.1:9/blocked-media.m3u8");
          return new Response(await upstream.text(), {
            status: upstream.status,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      };`,
      outboundService: createOutboundBlocker(state),
    }),
  );
  try {
    const response = await mf.dispatchFetch("https://formal-pilot.invalid/outbound-test");
    check(response.status === 503, "Miniflare outbound fetch was not rejected");
    const text = await response.text();
    check(state.attempts === 1, "Miniflare outbound fetch was not counted");
    check(!text.includes("127.0.0.1") && !text.includes("blocked-media"), "blocked fetch response leaked a target");
  } finally {
    await mf.dispose();
  }
});

test(
  "compiled worker rejects ordinary user with valid CSRF on admin pages and pilot routes",
  { timeout: 45_000 },
  async () => {
    check(
      existsSync(WORKER_BUNDLE),
      "dist/pages-pilot/_worker.js is missing; run node scripts/build-pages.mjs --beta --direct-pilot first",
    );
    const script = readFileSync(WORKER_BUNDLE, "utf8");
    const tempRoot = mkdtempSync(join(tmpdir(), "mytv-formal-viewer-role-"));
    const outboundState = { attempts: 0 };
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        name: "formal-viewer-role-test",
        host: "127.0.0.1",
        port: 0,
        inspectorHost: "127.0.0.1",
        inspectorPort: 0,
        logRequests: false,
        log: new NoOpLog(),
        telemetry: { enabled: false },
        compatibilityDate: "2026-12-19",
        modules: true,
        script,
        bindings: {
          MYTV_PILOT_MATRIX: "1",
          MYTV_PILOT_LIVE: "cgtn",
        },
        d1Databases: { DB: `formal-viewer-role-${randomUUID()}` },
        resourcePersistencePath: join(tempRoot, "d1"),
        serviceBindings: {
          ASSETS: async () =>
            new Response("not found", {
              status: 404,
              headers: { "cache-control": "no-store" },
            }),
        },
        outboundService: createOutboundBlocker(outboundState),
      }),
    );

    try {
      const db = await mf.getD1Database("DB");
      await applyTestMigrations(db);
      const admin = await seedTestIdentity(db, {
        id: "viewer-role-admin",
        username: "viewer-role-admin",
        role: "admin",
      });
      const viewer = await seedTestIdentity(db, {
        id: "viewer-role-user",
        username: "viewer-role-user",
        role: "user",
      });

      const adminMe = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, "/api/me", {
        headers: { cookie: admin.cookie },
      });
      check(
        adminMe.status === 200 &&
          adminMe.payload?.user?.role === "admin" &&
          adminMe.payload?.csrfToken === admin.csrf,
        "administrator session setup failed",
      );
      const viewerMe = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, "/api/me", {
        headers: { cookie: viewer.cookie },
      });
      check(
        viewerMe.status === 200 &&
          viewerMe.payload?.user?.role === "user" &&
          viewerMe.payload?.user?.disabled === false &&
          viewerMe.payload?.csrfToken === viewer.csrf,
        "ordinary user session or CSRF setup failed",
      );

      const adminPostHeaders = {
        cookie: admin.cookie,
        origin: VIEWER_ROLE_ORIGIN,
        "x-csrf-token": admin.csrf,
      };
      const issued = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, PLANS_PATH, {
        method: "POST",
        headers: adminPostHeaders,
        body: planBody("cgtn", "viewer-role-admin-plan"),
      });
      check(issued.status === 200, "administrator plan setup failed");
      const leaseRef = {
        id: issued.payload?.lease?.id,
        generation: issued.payload?.lease?.generation,
      };
      check(
        typeof leaseRef.id === "string" &&
          leaseRef.id.length > 0 &&
          leaseRef.generation === 1,
        "administrator lease shape is invalid",
      );
      const storedLease = await db
        .prepare("SELECT id, user_id, generation FROM pilot_leases WHERE id = ?")
        .bind(leaseRef.id)
        .first();
      check(
        storedLease?.id === leaseRef.id &&
          storedLease?.user_id === admin.id &&
          Number(storedLease?.generation) === leaseRef.generation,
        "administrator lease was not persisted",
      );

      const config = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, "/api/admin/pilot-config", {
        headers: { cookie: viewer.cookie },
      });
      check(
        config.status === 403 &&
          config.payload?.error?.code === "forbidden" &&
          config.headers.get("cache-control") === "no-store",
        "ordinary user pilot-config must be 403 forbidden",
      );
      const matrix = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, "/api/admin/pilot-matrix", {
        headers: { cookie: viewer.cookie },
      });
      check(
        matrix.status === 403 &&
          matrix.payload?.error?.code === "forbidden" &&
          matrix.headers.get("cache-control") === "no-store",
        "ordinary user pilot-matrix must be 403 forbidden",
      );

      const viewerPostHeaders = {
        cookie: viewer.cookie,
        origin: VIEWER_ROLE_ORIGIN,
        "x-csrf-token": viewer.csrf,
      };
      const viewerPlan = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, PLANS_PATH, {
        method: "POST",
        headers: viewerPostHeaders,
        body: planBody("cgtn", "viewer-role-plan"),
      });
      check(
        viewerPlan.status === 403 &&
          viewerPlan.payload?.version === 2 &&
          viewerPlan.payload?.error?.code === "provider_disabled",
        "ordinary user plan with valid CSRF must be 403 provider_disabled",
      );
      const viewerRenew = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, RENEW_PATH, {
        method: "POST",
        headers: viewerPostHeaders,
        body: { version: 2, lease: leaseRef },
      });
      check(
        viewerRenew.status === 403 &&
          viewerRenew.payload?.version === 2 &&
          viewerRenew.payload?.error?.code === "provider_disabled",
        "ordinary user renew with valid CSRF must be 403 provider_disabled",
      );
      const viewerStop = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, STOP_PATH, {
        method: "POST",
        headers: viewerPostHeaders,
        body: { version: 2, lease: leaseRef },
      });
      check(
        viewerStop.status === 403 &&
          viewerStop.payload?.version === 2 &&
          viewerStop.payload?.error?.code === "provider_disabled",
        "ordinary user stop with valid CSRF must be 403 provider_disabled",
      );

      const leaseAfterViewerStop = await db
        .prepare("SELECT id, user_id, generation FROM pilot_leases WHERE id = ?")
        .bind(leaseRef.id)
        .first();
      check(
        leaseAfterViewerStop?.id === leaseRef.id &&
          leaseAfterViewerStop?.user_id === admin.id &&
          Number(leaseAfterViewerStop?.generation) === leaseRef.generation,
        "ordinary user stop attempt changed the administrator lease",
      );

      const adminStop = await dispatchWorkerJson(mf, VIEWER_ROLE_ORIGIN, STOP_PATH, {
        method: "POST",
        headers: adminPostHeaders,
        body: { version: 2, lease: leaseRef },
      });
      check(
        adminStop.status === 200 && adminStop.payload?.ok === true,
        "administrator stop after viewer rejection must succeed",
      );
      const leaseAfterAdminStop = await db
        .prepare("SELECT id FROM pilot_leases WHERE id = ?")
        .bind(leaseRef.id)
        .first();
      check(leaseAfterAdminStop === null, "administrator stop did not remove the lease");
      check(outboundState.attempts === 0, "ordinary-user role test made outbound fetch attempts");
    } finally {
      await mf.dispose().catch(() => undefined);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test(
  "formal server drives compiled worker, real D1 admin, matrix, fixed live and v2 APIs",
  { timeout: 60_000 },
  async () => {
    check(
      existsSync(WORKER_BUNDLE),
      "dist/pages-pilot/_worker.js is missing; run node scripts/build-pages.mjs --beta --direct-pilot first",
    );

    const server = await startFormalServer("cgtn");
    const { port, cookie, csrf } = server.meta;
    const scopedHeaders = { cookie, "x-pilot-origin": PAGE_ORIGIN };
    const postHeaders = {
      ...scopedHeaders,
      origin: PAGE_ORIGIN,
      "x-csrf-token": csrf,
    };

    try {
      const countsBefore = await requestLocal(port, "/__pilot_counts");
      check(countsBefore.status === 200, "counts endpoint status");
      check(countsBefore.headers["cache-control"] === "no-store", "counts endpoint cache-control");
      check(countsBefore.payload?.attempts === 0, "initial worker outbound attempts must be zero");

      const wrongCountsMethod = await requestLocal(port, "/__pilot_counts", { method: "POST" });
      check(wrongCountsMethod.status === 405, "counts endpoint must reject POST");

      for (const blockedPath of [
        "/",
        "/p/anything",
        "/sw.js",
        "/api/__pilot_counts",
        "/api/__pilot_counts/",
        "/__pilot_counts/extra",
      ]) {
        const blocked = await requestLocal(port, blockedPath);
        check(blocked.status === 404, `non-API/internal path was not blocked: ${blockedPath}`);
        check(!Object.prototype.hasOwnProperty.call(blocked.payload ?? {}, "attempts"), "counts leaked through blocked path");
      }

      const missingOrigin = await requestLocal(port, "/api/me", {
        headers: { cookie },
      });
      check(missingOrigin.status === 400, "missing x-pilot-origin must fail");
      check(missingOrigin.payload?.error?.code === "invalid_pilot_origin", "missing x-pilot-origin error code");

      const nonLoopbackOrigin = await requestLocal(port, "/api/me", {
        headers: { cookie, "x-pilot-origin": "https://media.example" },
      });
      check(nonLoopbackOrigin.status === 400, "non-loopback x-pilot-origin must fail");
      check(nonLoopbackOrigin.payload?.error?.code === "invalid_pilot_origin", "non-loopback origin error code");

      const unauthenticatedMe = await requestLocal(port, "/api/me", {
        headers: { "x-pilot-origin": PAGE_ORIGIN },
      });
      check(unauthenticatedMe.status === 401, "unauthenticated /api/me must return 401");

      const me = await requestLocal(port, "/api/me", { headers: scopedHeaders });
      check(me.status === 200, "/api/me must accept the synthetic admin session");
      check(me.headers["cache-control"] === "no-store", "/api/me cache-control");
      check(me.payload?.user?.role === "admin", "/api/me must return a real admin role");
      check(me.payload?.user?.username === "formal-pilot-admin", "/api/me admin username");
      check(me.payload?.csrfToken === csrf, "/api/me CSRF must match the session");

      const setupStatus = await requestLocal(port, "/api/auth/setup-status", {
        headers: { "x-pilot-origin": PAGE_ORIGIN },
      });
      check(setupStatus.status === 200 && setupStatus.payload?.setupRequired === false, "original auth business route was not preserved");

      const unauthenticatedConfig = await requestLocal(port, "/api/admin/pilot-config", {
        headers: { "x-pilot-origin": PAGE_ORIGIN },
      });
      check(unauthenticatedConfig.status === 401, "unauthenticated pilot-config must return 401");

      const configResponse = await requestLocal(port, "/api/admin/pilot-config", {
        headers: scopedHeaders,
      });
      check(configResponse.status === 200, "pilot-config must be enabled");
      check(configResponse.headers["cache-control"] === "no-store", "pilot-config cache-control");
      check(configResponse.payload?.adminMatrix === true, "pilot matrix must be enabled");
      const live = configResponse.payload?.live;
      check(isRecord(live) && live.itemId === "cgtn", "fixed live item must be cgtn");
      check(typeof live.mediaOrigin === "string" && live.mediaOrigin.startsWith("https://"), "live media origin shape");
      check(/^[0-9a-f]{64}$/.test(live.urlSha256 ?? ""), "live URL digest shape");

      const matrixBefore = await requestLocal(port, "/api/admin/pilot-matrix", {
        headers: scopedHeaders,
      });
      check(matrixBefore.status === 200, "pilot-matrix must be enabled");
      check(matrixBefore.headers["cache-control"] === "no-store", "pilot-matrix cache-control");
      check(matrixBefore.payload?.view === "admin", "matrix view");
      check(matrixBefore.payload?.fixed_denominator === 40, "matrix denominator");
      check(Array.isArray(matrixBefore.payload?.rows) && matrixBefore.payload.rows.length === 40, "matrix row count");
      check(
        matrixBefore.payload.rows.every((row) => isRecord(row) && row.status === "unknown"),
        "all production matrix rows must remain unknown",
      );
      check(
        Array.isArray(matrixBefore.payload?.sources) && matrixBefore.payload.sources.length === 8,
        "matrix sources shape",
      );
      check(
        Array.isArray(matrixBefore.payload?.terminals) && matrixBefore.payload.terminals.length === 5,
        "matrix terminals shape",
      );
      const egressBefore = matrixBefore.payload?.egress;
      check(
        egressBefore?.schema === "mytv.direct-egress.v1" &&
          egressBefore?.scope === "control-handler-only",
        "egress snapshot shape",
      );
      check(
        egressBefore?.measurement?.networkLayer === "not-observed" &&
          egressBefore.measurement.mediaRequests === null &&
          egressBefore.measurement.mediaBytes === null,
        "egress network media measurement must remain unknown",
      );
      check(
        ["plan", "renew", "stop"].every((operation) => egressBefore?.operations?.[operation]?.requests === 0),
        "egress operation counters must start at zero",
      );
      check(egressBefore?.circuit?.state === "closed", "egress circuit must start closed");

      const firstPlanBody = planBody("cgtn", "formal-server-plan-1");

      const noCookiePlan = await requestLocal(port, PLANS_PATH, {
        method: "POST",
        headers: {
          "x-pilot-origin": PAGE_ORIGIN,
          origin: PAGE_ORIGIN,
          "x-csrf-token": csrf,
        },
        body: firstPlanBody,
      });
      check(noCookiePlan.status === 401, "unauthenticated plan must return 401");
      check(noCookiePlan.payload?.error?.code === "auth_required", "unauthenticated plan error code");

      const noCsrfPlan = await requestLocal(port, PLANS_PATH, {
        method: "POST",
        headers: {
          ...scopedHeaders,
          origin: PAGE_ORIGIN,
        },
        body: firstPlanBody,
      });
      check(noCsrfPlan.status === 403, "plan without CSRF must return 403");
      check(noCsrfPlan.payload?.error?.code === "csrf_invalid", "plan without CSRF error code");

      const wrongCsrfPlan = await requestLocal(port, PLANS_PATH, {
        method: "POST",
        headers: {
          ...scopedHeaders,
          origin: PAGE_ORIGIN,
          "x-csrf-token": "not-the-session-csrf-token",
        },
        body: firstPlanBody,
      });
      check(wrongCsrfPlan.status === 403, "plan with wrong CSRF must return 403");
      check(wrongCsrfPlan.payload?.error?.code === "csrf_invalid", "plan with wrong CSRF error code");

      const crossOriginPlan = await requestLocal(port, PLANS_PATH, {
        method: "POST",
        headers: {
          ...postHeaders,
          origin: CROSS_ORIGIN,
        },
        body: firstPlanBody,
      });
      check(crossOriginPlan.status === 403, "cross-origin plan must return 403");
      check(crossOriginPlan.payload?.error?.code === "csrf_invalid", "cross-origin plan error code");

      const issued = await requestLocal(port, PLANS_PATH, {
        method: "POST",
        headers: postHeaders,
        body: firstPlanBody,
      });
      check(issued.status === 200, "valid plan must return 200");
      check(issued.headers["cache-control"] === "no-store", "plan cache-control");
      const plan = issued.payload;
      check(
        isRecord(plan) &&
          plan.version === 2 &&
          plan.mediaPolicy === "strict-direct" &&
          plan.requestId === "formal-server-plan-1" &&
          plan.kind === "web-direct",
        "plan envelope",
      );
      check(
        plan?.target?.engine === "mse" && plan?.target?.format === "hls",
        "plan target engine/format",
      );
      check(
        Array.isArray(plan?.target?.mediaOrigins) &&
          plan.target.mediaOrigins.length === 1 &&
          plan.target.mediaOrigins[0] === live.mediaOrigin,
        "plan mediaOrigins must match live configuration",
      );
      check(typeof plan?.target?.url === "string" && plan.target.url.startsWith("https://"), "plan target URL shape");
      check(sha256Hex(plan.target.url) === live.urlSha256, "plan target URL digest must match fixed pin");
      check(
        typeof plan?.lease?.id === "string" &&
          plan.lease.id.length > 0 &&
          plan.lease.generation === 1 &&
          Number.isFinite(plan.lease.expiresAt) &&
          Number.isFinite(plan.lease.renewAfter) &&
          plan.lease.renewAfter < plan.lease.expiresAt,
        "plan lease shape",
      );

      const leaseRef = { id: plan.lease.id, generation: plan.lease.generation };
      const renewed = await requestLocal(port, RENEW_PATH, {
        method: "POST",
        headers: postHeaders,
        body: { version: 2, lease: leaseRef },
      });
      check(renewed.status === 200, "lease renew must return 200");
      check(renewed.headers["cache-control"] === "no-store", "renew cache-control");
      check(
        renewed.payload?.version === 2 &&
          renewed.payload?.lease?.id === leaseRef.id &&
          renewed.payload?.lease?.generation === leaseRef.generation &&
          renewed.payload.lease.expiresAt >= plan.lease.expiresAt,
        "renew response shape",
      );

      const stopped = await requestLocal(port, STOP_PATH, {
        method: "POST",
        headers: postHeaders,
        body: { version: 2, lease: leaseRef },
      });
      check(stopped.status === 200 && stopped.payload?.ok === true, "lease stop response");

      const stoppedAgain = await requestLocal(port, STOP_PATH, {
        method: "POST",
        headers: postHeaders,
        body: { version: 2, lease: leaseRef },
      });
      check(
        stoppedAgain.status === 200 && stoppedAgain.payload?.ok === true,
        "repeated lease stop must be idempotent",
      );

      const matrixAfter = await requestLocal(port, "/api/admin/pilot-matrix", {
        headers: scopedHeaders,
      });
      check(matrixAfter.status === 200, "matrix after valid operations");
      check(
        matrixAfter.payload?.egress?.operations?.plan?.requests === 1 &&
          matrixAfter.payload.egress.operations.plan.allowed === 1 &&
          matrixAfter.payload.egress.operations.plan.completed === 1,
        "egress plan counters must reflect the one guarded plan call",
      );
      check(
        matrixAfter.payload?.egress?.operations?.renew?.requests === 1 &&
          matrixAfter.payload.egress.operations.renew.completed === 1,
        "egress renew counters must reflect the one guarded renew call",
      );
      check(
        matrixAfter.payload?.egress?.operations?.stop?.requests === 2 &&
          matrixAfter.payload.egress.operations.stop.completed === 2,
        "egress stop counters must reflect both idempotent stop calls",
      );

      const logout = await requestLocal(port, "/api/auth/logout", {
        method: "POST",
        headers: postHeaders,
      });
      check(logout.status === 200 && logout.payload?.ok === true, "authenticated logout must preserve original business behavior");
      const logoutCookie = Array.isArray(logout.headers["set-cookie"])
        ? logout.headers["set-cookie"].join("\n")
        : String(logout.headers["set-cookie"] ?? "");
      check(
        logoutCookie.startsWith("mytv_session=") && /Max-Age=0/i.test(logoutCookie),
        "worker Set-Cookie must be forwarded unchanged",
      );
      const meAfterLogout = await requestLocal(port, "/api/me", { headers: scopedHeaders });
      check(meAfterLogout.status === 401, "logout must revoke the real session");

      const countsAfter = await requestLocal(port, "/__pilot_counts");
      check(countsAfter.status === 200 && countsAfter.payload?.attempts === 0, "worker must make zero outbound fetch attempts");
    } finally {
      await server.stop();
    }

    check(server.stderrBytes() === 0, "successful formal server wrote unexpected stderr output");
    check(server.extraStdoutLines() === 0, "formal server wrote unexpected stdout lines after readiness");
  },
);

test(
  "formal server rejects an unregistered live item without publishing credentials",
  { timeout: 45_000 },
  async () => {
    check(
      existsSync(WORKER_BUNDLE),
      "dist/pages-pilot/_worker.js is missing; run node scripts/build-pages.mjs --beta --direct-pilot first",
    );
    const child = spawnFormalServer("sansha_tv");
    let stdoutBytes = 0;
    let stderrText = "";
    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
    });
    child.stderr.on("data", (chunk) => {
      stderrText += chunk.toString("utf8");
    });
    const exited = await waitForExit(child, 30_000);
    check(exited.code === 1, "unregistered live item must fail startup");
    check(stdoutBytes === 0, "failed startup must not print credentials to stdout");
    check(stderrText.includes("formal-pilot startup failed"), "startup failure must emit a sanitized diagnostic");
    check(!/https?:\/\//.test(stderrText), "startup failure must not echo URLs");
    check(!/mytv_session=/.test(stderrText), "startup failure must not echo session cookies");
  },
);
