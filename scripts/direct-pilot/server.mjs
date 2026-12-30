#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build, stop as stopEsbuild } from "esbuild";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions, NoOpLog } = require("miniflare");

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, "../..");
const ENTRY_TS = join(SCRIPT_DIR, "server-entry.ts");
const LEASES_SQL = join(SCRIPT_DIR, "leases.sql");
const MIGRATION_SQL = join(ROOT_DIR, "migrations", "0001_init.sql");
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SESSION_COOKIE_NAME = "mytv_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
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

export function pilotConfigFromEnv(env = process.env) {
  const channels = typeof env.MYTV_PILOT_CHANNELS === "string" ? env.MYTV_PILOT_CHANNELS : "";
  const config = {
    enabledChannels: channels
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    maxConcurrent: env.MYTV_PILOT_MAX_CONCURRENT === "2" ? 2 : 1,
  };
  if (typeof env.MYTV_PILOT_REAL_LIVE === "string" && env.MYTV_PILOT_REAL_LIVE.length > 0) {
    config.realLive = env.MYTV_PILOT_REAL_LIVE.trim();
  }
  return config;
}

class PilotStartupError extends Error {}

class PilotHttpError extends Error {
  constructor(status, code, message, headers) {
    super(message);
    this.name = "PilotHttpError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function isLoopbackHostname(hostname) {
  const host = hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function parseLoopbackOrigin(raw, label, allowedProtocols) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new PilotHttpError(400, "invalid_pilot_origin", `${label} is invalid`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PilotHttpError(400, "invalid_pilot_origin", `${label} is invalid`);
  }
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new PilotHttpError(400, "invalid_pilot_origin", `${label} must use an allowed scheme`);
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new PilotHttpError(400, "invalid_pilot_origin", `${label} must be a loopback origin`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new PilotHttpError(400, "invalid_pilot_origin", `${label} must be an origin`);
  }
  const normalized = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (normalized !== parsed.origin) {
    throw new PilotHttpError(400, "invalid_pilot_origin", `${label} must be a normalized origin`);
  }
  return parsed.origin;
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
      while (wordEnd < sql.length && /[A-Za-z0-9_$]/.test(sql[wordEnd])) wordEnd += 1;
      const word = sql.slice(index, wordEnd).toUpperCase();
      words.push(word);
      if (!isTrigger && words[0] === "CREATE") {
        if (
          (words.length === 2 && word === "TRIGGER") ||
          (words.length === 3 && (words[1] === "TEMP" || words[1] === "TEMPORARY") && word === "TRIGGER")
        ) {
          isTrigger = true;
        }
      }
      if (isTrigger) {
        if (word === "BEGIN" || word === "CASE") triggerBlockDepth += 1;
        else if (word === "END" && triggerBlockDepth > 0) triggerBlockDepth -= 1;
      }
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

function coreAuthSchemaStatements() {
  const migration = readFileSync(MIGRATION_SQL, "utf8");
  const selected = splitSqlStatements(migration).filter((statement) => {
    const clean = stripLeadingSqlComments(statement);
    return (
      /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(?:users|sessions)["`\]]?\b/i.test(clean) ||
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?\S+\s+ON\s+["`[]?sessions["`\]]?\b/i.test(clean)
    );
  });
  const hasUsers = selected.some((statement) =>
    /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?users["`\]]?\b/i.test(stripLeadingSqlComments(statement)),
  );
  const hasSessions = selected.some((statement) =>
    /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?sessions["`\]]?\b/i.test(stripLeadingSqlComments(statement)),
  );
  if (!hasUsers || !hasSessions) {
    throw new PilotStartupError("Could not locate real users/sessions tables in migrations/0001_init.sql");
  }
  return selected;
}

async function initializeDatabase(db) {
  if (!existsSync(LEASES_SQL)) {
    throw new PilotStartupError("Missing scripts/direct-pilot/leases.sql");
  }
  const leaseStatements = splitSqlStatements(readFileSync(LEASES_SQL, "utf8"));
  for (const statement of [...coreAuthSchemaStatements(), ...leaseStatements]) {
    await db.prepare(statement).run();
  }

  const now = Date.now();
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(24).toString("base64url");
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const userId = "pilot-user";

  await db
    .prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, 'user', 0, ?, ?, NULL)`,
    )
    .bind(userId, userId, "synthetic-pilot-no-password", now - 60_000, now - 60_000)
    .run();

  await db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(tokenHash, userId, csrf, now - 1_000, now + SESSION_TTL_MS, "direct-pilot-qa", "127.0.0.1")
    .run();

  return { cookie: `${SESSION_COOKIE_NAME}=${token}`, csrf };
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

export function forwardedRequestUrl(req, options = {}) {
  const target = req.url ?? "/";
  if (!target.startsWith("/") || target.startsWith("//")) {
    throw new PilotHttpError(400, "invalid_request_target", "Request target is invalid");
  }

  const rawPilotOrigin = req.headers["x-pilot-origin"];
  let origin;
  if (rawPilotOrigin !== undefined) {
    if (Array.isArray(rawPilotOrigin)) {
      throw new PilotHttpError(400, "invalid_pilot_origin", "x-pilot-origin is invalid");
    }
    const allowedPilotOriginProtocols = options?.allowHttpPilotOrigin === true
      ? new Set(["https:", "http:"])
      : new Set(["https:"]);
    origin = parseLoopbackOrigin(rawPilotOrigin, "x-pilot-origin", allowedPilotOriginProtocols);
  } else {
    const rawHost = req.headers.host;
    if (typeof rawHost !== "string" || !rawHost || /[\s/@\\]/.test(rawHost)) {
      throw new PilotHttpError(400, "invalid_host", "Host header is invalid");
    }
    let hostUrl;
    try {
      hostUrl = new URL(`http://${rawHost}`);
    } catch {
      throw new PilotHttpError(400, "invalid_host", "Host header is invalid");
    }
    if (hostUrl.pathname !== "/" || hostUrl.search || hostUrl.hash || hostUrl.username || hostUrl.password) {
      throw new PilotHttpError(400, "invalid_host", "Host header is invalid");
    }
    origin = hostUrl.origin;
  }

  const url = new URL(target, origin);
  if (url.origin !== origin) {
    throw new PilotHttpError(400, "invalid_request_target", "Request target escaped the original origin");
  }
  return url.href;
}

function requestHeaders(req) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (lower === "x-pilot-origin" || HOP_BY_HOP_HEADERS.has(lower) || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

async function sendHandlerResponse(req, res, response) {
  res.statusCode = response.status;
  const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() === "set-cookie") continue;
    res.setHeader(name, value);
  }
  if (setCookies.length > 0) res.setHeader("set-cookie", setCookies);

  if (req.method === "HEAD" || response.status === 204 || response.status === 304 || response.body === null) {
    res.end();
    return;
  }
  const body = Buffer.from(await response.arrayBuffer());
  res.end(body);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    throw new PilotStartupError("Usage: node scripts/direct-pilot/server.mjs <mediaOrigin>");
  }
  const mediaOrigin = parseLoopbackOrigin(args[0], "mediaOrigin", new Set(["http:", "https:"]));
  const pilotConfig = pilotConfigFromEnv(process.env);
  const realLiveMode = Object.prototype.hasOwnProperty.call(pilotConfig, "realLive");

  let tempRoot = null;
  let mf = null;
  let server = null;
  let originalFetch = null;
  let outboundAttempts = 0;
  let cleanupPromise = null;

  const cleanup = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (process.env.PILOT_DEBUG === "1") process.stderr.write("direct-pilot cleanup begin\n");
      if (originalFetch) {
        globalThis.fetch = originalFetch;
        originalFetch = null;
      }
      if (server) {
        const activeServer = server;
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
            activeServer.close(finish);
          } catch {
            finish();
          }
          activeServer.closeIdleConnections?.();
          activeServer.closeAllConnections?.();
        });
        if (process.env.PILOT_DEBUG === "1") process.stderr.write("direct-pilot server closed\n");
        server = null;
      }
      if (mf) {
        try {
          await mf.dispose();
          if (process.env.PILOT_DEBUG === "1") process.stderr.write("direct-pilot miniflare disposed\n");
        } catch {
          // Best-effort cleanup during shutdown.
        }
        mf = null;
      }
      if (tempRoot) {
        try {
          rmSync(tempRoot, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup; the directory lives under the OS temp root.
        }
        tempRoot = null;
        if (process.env.PILOT_DEBUG === "1") process.stderr.write("direct-pilot temp removed\n");
      }
    })();
    return cleanupPromise;
  };

  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExit = setTimeout(() => process.exit(code), 3_000);
    forceExit.unref();
    void cleanup()
      .catch(() => {})
      .finally(() => {
        clearTimeout(forceExit);
        if (process.env.PILOT_DEBUG === "1") process.stderr.write(`direct-pilot cleanup done, exiting ${code}\n`);
        process.exit(code);
      });
  };

  process.once("SIGINT", () => {
    if (process.env.PILOT_DEBUG === "1") process.stderr.write("direct-pilot signal SIGINT\n");
    shutdown(0);
  });
  process.once("SIGTERM", () => {
    if (process.env.PILOT_DEBUG === "1") process.stderr.write("direct-pilot signal SIGTERM\n");
    shutdown(0);
  });
  process.once("SIGHUP", () => {
    if (process.env.PILOT_DEBUG === "1") process.stderr.write("direct-pilot signal SIGHUP\n");
    shutdown(0);
  });
  process.once("uncaughtException", (error) => {
    process.stderr.write(`direct-pilot fatal: ${error instanceof Error ? error.message : "unknown error"}\n`);
    shutdown(1);
  });
  process.once("unhandledRejection", (error) => {
    process.stderr.write(`direct-pilot fatal: ${error instanceof Error ? error.message : "unknown error"}\n`);
    shutdown(1);
  });
  process.once("exit", () => {
    if (originalFetch) globalThis.fetch = originalFetch;
    if (tempRoot) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup during immediate process exit.
      }
    }
  });

  try {
    for (const required of [ENTRY_TS, LEASES_SQL, MIGRATION_SQL]) {
      if (!existsSync(required)) throw new PilotStartupError(`Missing required file: ${required}`);
    }

    tempRoot = mkdtempSync(join(tmpdir(), "mytv-direct-pilot-"));
    const bundlePath = join(tempRoot, "server-entry.mjs");
    try {
      await build({
        absWorkingDir: ROOT_DIR,
        entryPoints: [ENTRY_TS],
        outfile: bundlePath,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node22",
        sourcemap: false,
        legalComments: "none",
        logLevel: "silent",
      });
    } finally {
      await stopEsbuild();
    }

    const signalNames = ["SIGINT", "SIGTERM", "SIGHUP"];
    const signalListenersBeforeMiniflare = new Map(
      signalNames.map((signal) => [signal, new Set(process.listeners(signal))]),
    );
    mf = new Miniflare(
      convertV4MiniflareOptions({
        host: "127.0.0.1",
        port: 0,
        inspectorHost: "127.0.0.1",
        inspectorPort: 0,
        logRequests: false,
        log: new NoOpLog(),
        telemetry: { enabled: false },
        resourcePersistencePath: join(tempRoot, "d1"),
        d1Databases: { DB: `pilot-${randomUUID()}` },
        compatibilityDate: "2026-12-19",
        modules: true,
        script: 'export default { async fetch() { return new Response("pilot-d1-only", { status: 404 }); } };',
      }),
    );
    // Miniflare installs an exit hook that calls process.exit(143) inside its
    // own SIGTERM listener. Keep only our async-aware signal handlers so D1,
    // workerd and the temporary directory are cleaned up before exit.
    for (const signal of signalNames) {
      const previous = signalListenersBeforeMiniflare.get(signal);
      for (const listener of process.listeners(signal)) {
        if (!previous?.has(listener)) process.removeListener(signal, listener);
      }
    }

    const db = await mf.getD1Database("DB");
    const auth = await initializeDatabase(db);
    const env = { DB: db };

    originalFetch = globalThis.fetch;
    globalThis.fetch = function blockedPilotOutboundFetch() {
      outboundAttempts += 1;
      return Promise.reject(new TypeError("Outbound network is disabled in the direct pilot"));
    };

    const moduleUrl = `${pathToFileURL(bundlePath).href}?v=${Date.now()}`;
    const bundled = await import(moduleUrl);
    if (typeof bundled.createPilotHandler !== "function") {
      throw new PilotStartupError("Bundled playback-v2 module does not export createPilotHandler");
    }
    if (realLiveMode) {
      if (typeof bundled.validatePilotRealLiveConfig !== "function") {
        throw new PilotStartupError("Bundled pilot module does not export real live validation");
      }
      const validation = await bundled.validatePilotRealLiveConfig(
        pilotConfig.realLive,
        pilotConfig.enabledChannels,
      );
      if (!validation || validation.ok !== true) {
        throw new PilotStartupError(
          `Invalid MYTV_PILOT_REAL_LIVE configuration: ${validation?.reason ?? "config_invalid"}`,
        );
      }
    }
    const handler = realLiveMode
      ? await bundled.createPilotHandler(
          mediaOrigin,
          pilotConfig.enabledChannels,
          pilotConfig.maxConcurrent,
          { realLive: pilotConfig.realLive },
        )
      : await bundled.createPilotHandler(
          mediaOrigin,
          pilotConfig.enabledChannels,
          pilotConfig.maxConcurrent,
        );
    if (typeof handler !== "function") {
      throw new PilotStartupError("createPilotHandler did not return a request handler");
    }

    server = createServer((req, res) => {
      void (async () => {
        try {
          const pathname = (req.url ?? "/").split("?", 1)[0];
          if (pathname === "/__pilot_counts") {
            if (req.method !== "GET") {
              jsonResponse(res, 405, { error: { code: "method_not_allowed", message: "Method not allowed" } }, { allow: "GET" });
              return;
            }
            jsonResponse(res, 200, { attempts: outboundAttempts });
            return;
          }

          const url = forwardedRequestUrl(req, { allowHttpPilotOrigin: realLiveMode });
          const method = (req.method ?? "GET").toUpperCase();
          const body = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRequestBody(req);
          const request = new Request(url, {
            method,
            headers: requestHeaders(req),
            body: method === "GET" || method === "HEAD" || body.length === 0 ? undefined : body,
            redirect: "manual",
          });
          const response = await handler(request, env);
          if (!(response instanceof Response)) {
            throw new Error("Pilot handler did not return a Response");
          }
          await sendHandlerResponse(req, res, response);
        } catch (error) {
          if (res.headersSent) {
            res.destroy();
            return;
          }
          if (error instanceof PilotHttpError) {
            jsonResponse(res, error.status, { error: { code: error.code, message: error.message } }, error.headers);
            return;
          }
          if (process.env.PILOT_DEBUG === "1" && error instanceof Error) {
            process.stderr.write(`direct-pilot request error: ${error.message}\n`);
          }
          jsonResponse(res, 500, { error: { code: "internal_error", message: "Internal server error" } });
        }
      })();
    });
    server.requestTimeout = 0;
    server.headersTimeout = 60_000;
    server.on("clientError", (_error, socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    });
    server.once("error", (error) => {
      process.stderr.write(`direct-pilot server error: ${error.message}\n`);
      shutdown(1);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new PilotStartupError("Could not determine local pilot port");
    }

    process.stdout.write(`${JSON.stringify({ port: address.port, cookie: auth.cookie, csrf: auth.csrf })}\n`);
  } catch (error) {
    await cleanup();
    process.stderr.write(`direct-pilot startup failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
