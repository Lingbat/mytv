#!/usr/bin/env node
/**
 * MyTV 0.17.2 formal compiled-pilot API server.
 *
 * Loads the already-built dist/pages-pilot/_worker.js into Miniflare with a
 * temporary real D1 database, applies the repository migrations, seeds one
 * synthetic administrator session, enables the fixed 40-row matrix and exactly
 * one pre-registered real-live item, and exposes a loopback-only HTTP bridge
 * for the formal browser harness.
 *
 * The first stdout line is exactly {port,cookie,csrf} and is intended only for
 * the parent process pipe. Request bodies, response bodies, cookie values,
 * CSRF tokens, media origins and upstream URLs are never printed.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions, NoOpLog } = require("miniflare");

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, "../..");
const WORKER_BUNDLE = join(ROOT_DIR, "dist", "pages-pilot", "_worker.js");
const MIGRATIONS_DIR = join(ROOT_DIR, "migrations");
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SESSION_COOKIE_NAME = "mytv_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COUNTS_PATH = "/__pilot_counts";
const PROBE_ORIGIN = "https://formal-pilot.invalid";
const SYNTHETIC_ADMIN_ID = "formal-pilot-admin";
const SYNTHETIC_ADMIN_USERNAME = "formal-pilot-admin";
const SYNTHETIC_PASSWORD_PLACEHOLDER = "synthetic-pilot-no-password";
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

class PilotStartupError extends Error {}

export class PilotHttpError extends Error {
  constructor(status, code, message, headers) {
    super(message);
    this.name = "PilotHttpError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function sanitizeForOutput(value) {
  return String(value)
    .replace(/https?:\/\/[^\s"'<>]+/g, "[redacted-url]")
    .replace(/mytv_session=[^;\s]+/g, "mytv_session=[redacted]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted-value]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 400);
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackHostname(hostname) {
  const host = hostname.toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]"
  );
}

export function parseLoopbackPilotOrigin(raw) {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 512 ||
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin is invalid");
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin is invalid");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin must use http or https");
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin must be loopback");
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/"
  ) {
    throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin must be an origin");
  }

  const normalized = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (normalized !== parsed.origin) {
    throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin must be normalized");
  }
  return parsed.origin;
}

export function buildWorkerRequestUrl(requestTarget, pilotOrigin) {
  if (
    typeof requestTarget !== "string" ||
    requestTarget.length === 0 ||
    requestTarget.length > 8192 ||
    /[\u0000-\u001f\u007f]/.test(requestTarget) ||
    requestTarget.includes("#") ||
    !requestTarget.startsWith("/") ||
    requestTarget.startsWith("//")
  ) {
    throw new PilotHttpError(400, "invalid_request_target", "Request target is invalid");
  }

  const origin = parseLoopbackPilotOrigin(pilotOrigin);
  let parsed;
  try {
    parsed = new URL(requestTarget, origin);
  } catch {
    throw new PilotHttpError(400, "invalid_request_target", "Request target is invalid");
  }
  if (
    parsed.origin !== origin ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    !parsed.pathname.startsWith("/api/")
  ) {
    throw new PilotHttpError(400, "invalid_request_target", "Request target escaped /api/");
  }
  return parsed.href;
}

function readPilotOrigin(req) {
  const raw = req.headers["x-pilot-origin"];
  if (Array.isArray(raw) || typeof raw !== "string" || raw.length === 0) {
    throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin is required");
  }
  return parseLoopbackPilotOrigin(raw);
}

function requestHeaders(req) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (
      lower === "x-pilot-origin" ||
      lower === "host" ||
      lower === "content-length" ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      value === undefined
    ) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

async function readRequestBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_BODY_BYTES) {
      throw new PilotHttpError(413, "payload_too_large", "Request body is too large");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

function jsonResponse(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

async function sendWorkerResponse(req, res, response) {
  res.statusCode = response.status;
  const upstreamLength = response.headers.get("content-length");
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  if (setCookies.length === 0) {
    const rawCookie = response.headers.get("set-cookie");
    if (rawCookie) setCookies.push(rawCookie);
  }
  for (const [name, value] of response.headers) {
    const lower = name.toLowerCase();
    if (
      lower === "set-cookie" ||
      lower === "content-length" ||
      HOP_BY_HOP_HEADERS.has(lower)
    ) {
      continue;
    }
    res.setHeader(name, value);
  }
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }

  if ((req.method ?? "GET").toUpperCase() === "HEAD") {
    if (upstreamLength) res.setHeader("content-length", upstreamLength);
    res.end();
    return;
  }
  if (response.status === 204 || response.status === 304 || response.body === null) {
    res.end();
    return;
  }

  const body = Buffer.from(await response.arrayBuffer());
  res.setHeader("content-length", String(body.length));
  res.end(body);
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

export function splitSqlStatements(sql) {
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
      if (
        words.length >= 2 &&
        words[0] === "CREATE" &&
        (words[1] === "TRIGGER" || words[1] === "TEMP" || words[1] === "TEMPORARY")
      ) {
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

function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort();
}

async function applyMigrations(db) {
  const files = migrationFiles();
  if (files.length === 0) {
    throw new PilotStartupError("No database migrations were found");
  }
  for (const name of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    for (const statement of splitSqlStatements(sql)) {
      if (stripLeadingSqlComments(statement).length === 0) continue;
      await db.prepare(statement).run();
    }
  }
}

async function seedSyntheticAdmin(db) {
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(24).toString("base64url");
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  await db
    .prepare(
      `INSERT INTO users
         (id, username, password_hash, role, disabled, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, 'admin', 0, ?, ?, NULL)`,
    )
    .bind(
      SYNTHETIC_ADMIN_ID,
      SYNTHETIC_ADMIN_USERNAME,
      SYNTHETIC_PASSWORD_PLACEHOLDER,
      now,
      now,
    )
    .run();

  await db
    .prepare(
      `INSERT INTO sessions
         (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      tokenHash,
      SYNTHETIC_ADMIN_ID,
      csrf,
      now,
      expiresAt,
      "mytv-formal-pilot-server",
      "127.0.0.1",
    )
    .run();

  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    csrf,
    userId: SYNTHETIC_ADMIN_ID,
  };
}

export function createOutboundBlocker(state) {
  if (!isRecord(state) || typeof state.attempts !== "number") {
    throw new TypeError("Outbound counter state is invalid");
  }
  return async function blockedOutboundRequest() {
    state.attempts += 1;
    return new Response(
      JSON.stringify({
        error: { code: "outbound_blocked", message: "Outbound network is disabled" },
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      },
    );
  };
}

function canonicalHttpsOrigin(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048 || raw !== raw.trim()) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      parsed.pathname === "/" &&
      parsed.origin === raw
    );
  } catch {
    return false;
  }
}

async function dispatchJson(runtime, pathname, headers = {}) {
  const response = await runtime.dispatch(`${PROBE_ORIGIN}${pathname}`, {
    method: "GET",
    headers,
    redirect: "manual",
  });
  if (!response || typeof response.status !== "number" || typeof response.text !== "function") {
    throw new PilotStartupError("Compiled pilot worker returned an invalid response");
  }
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  return { status: response.status, payload };
}

async function openRuntime(itemId, outboundState) {
  if (!existsSync(WORKER_BUNDLE)) {
    throw new PilotStartupError(
      "Missing dist/pages-pilot/_worker.js; run node scripts/build-pages.mjs --beta --direct-pilot first",
    );
  }
  const stat = statSync(WORKER_BUNDLE);
  if (!stat.isFile() || stat.size < 1024) {
    throw new PilotStartupError("dist/pages-pilot/_worker.js is not a valid compiled worker");
  }
  const script = readFileSync(WORKER_BUNDLE, "utf8");
  const tempRoot = mkdtempSync(join(tmpdir(), "mytv-formal-pilot-"));
  let mf = null;

  try {
    const signalNames = ["SIGINT", "SIGTERM", "SIGHUP"];
    const listenersBefore = new Map(
      signalNames.map((signal) => [signal, new Set(process.listeners(signal))]),
    );

    mf = new Miniflare(
      convertV4MiniflareOptions({
        name: "mytv-formal-pilot-server",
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
          MYTV_PILOT_LIVE: itemId,
        },
        d1Databases: { DB: `formal-pilot-${randomUUID()}` },
        resourcePersistencePath: join(tempRoot, "d1"),
        serviceBindings: {
          ASSETS: async () =>
            new Response("not found", {
              status: 404,
              headers: {
                "content-type": "text/plain; charset=utf-8",
                "cache-control": "no-store",
              },
            }),
        },
        outboundService: createOutboundBlocker(outboundState),
      }),
    );

    // Miniflare installs signal hooks that terminate the process before D1 and
    // workerd can be disposed. Keep the bridge's async-aware handlers instead.
    for (const signal of signalNames) {
      const previous = listenersBefore.get(signal);
      for (const listener of process.listeners(signal)) {
        if (!previous?.has(listener)) process.removeListener(signal, listener);
      }
    }

    const db = await mf.getD1Database("DB");
    await applyMigrations(db);
    const auth = await seedSyntheticAdmin(db);

    let closed = false;
    const runtime = {
      mf,
      db,
      auth,
      tempRoot,
      async dispatch(target, init = {}) {
        return mf.dispatchFetch(target, {
          method: init.method ?? "GET",
          headers: init.headers,
          body: init.body,
          redirect: "manual",
        });
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          await mf.dispose();
        } catch {
          // Best-effort shutdown; the runtime is loopback-only and ephemeral.
        }
        try {
          rmSync(tempRoot, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of the OS temporary directory.
        }
      },
    };

    const me = await dispatchJson(runtime, "/api/me", { cookie: auth.cookie });
    if (
      me.status !== 200 ||
      !isRecord(me.payload) ||
      !isRecord(me.payload.user) ||
      me.payload.user.role !== "admin" ||
      me.payload.csrfToken !== auth.csrf
    ) {
      throw new PilotStartupError("Synthetic administrator session was rejected by the compiled worker");
    }

    const config = await dispatchJson(runtime, "/api/admin/pilot-config", {
      cookie: auth.cookie,
    });
    const live = isRecord(config.payload) ? config.payload.live : null;
    if (
      config.status !== 200 ||
      !isRecord(config.payload) ||
      config.payload.adminMatrix !== true ||
      !isRecord(live) ||
      live.itemId !== itemId ||
      !canonicalHttpsOrigin(live.mediaOrigin) ||
      typeof live.urlSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(live.urlSha256)
    ) {
      throw new PilotStartupError(
        "Fixed live item is not enabled by the compiled pilot worker; only registered items are accepted",
      );
    }

    return runtime;
  } catch (error) {
    if (mf) {
      try {
        await mf.dispose();
      } catch {
        // Best-effort rollback during startup failure.
      }
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
    if (error instanceof PilotStartupError || error instanceof PilotHttpError) throw error;
    throw new PilotStartupError(
      `Compiled pilot worker failed to start: ${sanitizeForOutput(
        error instanceof Error ? error.message : "unknown error",
      )}`,
    );
  }
}

function rawPathname(requestTarget) {
  if (
    typeof requestTarget !== "string" ||
    !requestTarget.startsWith("/") ||
    requestTarget.startsWith("//") ||
    /[\u0000-\u001f\u007f]/.test(requestTarget)
  ) {
    throw new PilotHttpError(400, "invalid_request_target", "Request target is invalid");
  }
  const queryIndex = requestTarget.indexOf("?");
  return queryIndex === -1 ? requestTarget : requestTarget.slice(0, queryIndex);
}

function notFoundResponse(res) {
  jsonResponse(res, 404, { error: { code: "not_found", message: "Not found" } });
}

async function handleHttpRequest(req, res, runtime, outboundState) {
  try {
    const rawTarget = req.url ?? "/";
    const pathname = rawPathname(rawTarget);
    const method = (req.method ?? "GET").toUpperCase();

    if (pathname === COUNTS_PATH) {
      if (method !== "GET") {
        jsonResponse(
          res,
          405,
          { error: { code: "method_not_allowed", message: "Method not allowed" } },
          { allow: "GET" },
        );
        return;
      }
      jsonResponse(res, 200, { attempts: outboundState.attempts });
      return;
    }

    // Never forward the internal counter path (or lookalike paths) into the
    // worker; the browser harness also blocks these at its static layer.
    if (pathname.includes("__pilot_counts")) {
      notFoundResponse(res);
      return;
    }

    if (!pathname.startsWith("/api/")) {
      notFoundResponse(res);
      return;
    }

    const pilotOrigin = readPilotOrigin(req);
    const workerUrl = buildWorkerRequestUrl(rawTarget, pilotOrigin);
    const body =
      method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRequestBody(req);
    const headers = requestHeaders(req);
    const init = { method, headers, redirect: "manual" };
    if (method !== "GET" && method !== "HEAD" && body.length > 0) {
      init.body = body;
    }

    const response = await runtime.dispatch(workerUrl, init);
    if (
      !response ||
      typeof response.status !== "number" ||
      typeof response.arrayBuffer !== "function" ||
      !response.headers
    ) {
      throw new Error("Compiled worker did not return a valid Response");
    }
    await sendWorkerResponse(req, res, response);
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof PilotHttpError) {
      jsonResponse(
        res,
        error.status,
        { error: { code: error.code, message: error.message } },
        error.headers,
      );
      return;
    }
    jsonResponse(res, 500, {
      error: { code: "internal_error", message: "Internal server error" },
    });
  }
}

async function closeHttpServer(server) {
  await new Promise((resolveClose) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveClose();
    };
    const timer = setTimeout(finish, 2_000);
    timer.unref();
    try {
      server.close(finish);
    } catch {
      finish();
    }
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
}

async function main() {
  let runtime = null;
  let server = null;
  let cleanupPromise = null;
  let shuttingDown = false;
  const outboundState = { attempts: 0 };

  const cleanup = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (server) {
        const active = server;
        server = null;
        await closeHttpServer(active);
      }
      if (runtime) {
        const active = runtime;
        runtime = null;
        await active.close();
      }
    })();
    return cleanupPromise;
  };

  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExit = setTimeout(() => process.exit(code), 3_000);
    forceExit.unref();
    void cleanup()
      .catch(() => {})
      .finally(() => {
        clearTimeout(forceExit);
        process.exit(code);
      });
  };

  process.once("SIGINT", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));
  process.once("SIGHUP", () => shutdown(0));
  process.once("uncaughtException", () => {
    process.stderr.write("formal-pilot fatal error\n");
    shutdown(1);
  });
  process.once("unhandledRejection", () => {
    process.stderr.write("formal-pilot fatal error\n");
    shutdown(1);
  });
  process.once("exit", () => {
    if (runtime?.tempRoot) {
      try {
        rmSync(runtime.tempRoot, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup during immediate process exit.
      }
    }
  });

  try {
    if (process.stdout.isTTY) {
      throw new PilotStartupError(
        "stdout must be piped; session credentials are never written to a terminal",
      );
    }
    const args = process.argv.slice(2);
    if (args.length !== 1 || !/^[a-z0-9_]{1,64}$/.test(args[0])) {
      throw new PilotStartupError("Usage: node scripts/direct-pilot/formal_server.mjs <itemId>");
    }
    const itemId = args[0];

    runtime = await openRuntime(itemId, outboundState);
    server = createServer((req, res) => {
      void handleHttpRequest(req, res, runtime, outboundState);
    });
    server.requestTimeout = 0;
    server.headersTimeout = 60_000;
    server.on("clientError", (_error, socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    server.on("error", () => {
      process.stderr.write("formal-pilot server error\n");
      shutdown(1);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new PilotStartupError("Could not determine local formal-pilot port");
    }

    process.stdout.write(
      `${JSON.stringify({ port: address.port, cookie: runtime.auth.cookie, csrf: runtime.auth.csrf })}\n`,
    );
  } catch (error) {
    await cleanup();
    process.stderr.write(
      `formal-pilot startup failed: ${sanitizeForOutput(
        error instanceof Error ? error.message : "unknown error",
      )}\n`,
    );
    process.exitCode = 1;
  }
}

const invokedAsScript =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedAsScript) {
  await main();
}
