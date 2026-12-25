import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { ensureBuiltinRadio } from "../../src/worker/lib/radio-builtin";
import { getRadioCatalog } from "../../src/worker/lib/radio-store";
import { checkRadioStreamHealth } from "../../src/worker/lib/radio-health";
import worker from "../../src/worker/index";

class SqliteD1 {
  constructor(readonly database: DatabaseSync) {}
  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async <T>(): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
        return row ? row as unknown as T : null;
      },
      all: async <T>() => ({ results: this.database.prepare(sql).all(...(args as never[])) as T[], success: true as const, meta: {} }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return { success: true as const, results: [] as never[], meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
      },
    };
    return statement;
  }
  async batch(statements: Array<{ run: () => Promise<unknown> }>) {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
}

const TOKEN = "health-user-token";
const CSRF = "health-user-csrf";
let db: DatabaseSync;
let env: Env;
let fetchSpy: ReturnType<typeof vi.spyOn>;
let stationId: string;
let streamId: string;
let upstreamUrl: string;

async function api(path: string, body?: unknown, method?: string) {
  const headers: Record<string, string> = { cookie: `mytv_session=${TOKEN}` };
  if (method !== "GET") headers["x-csrf-token"] = CSRF;
  if (body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(new Request(`https://mytv.test${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
}

function audioResponse(bytes: number[] = [0x49, 0x44, 0x33, 0x01, 0x00]) {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": "audio/mpeg" },
  });
}

const DOH_PREFIX = "https://cloudflare-dns.com/dns-query";
const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

function dohResponse(url: string): Response {
  const type = new URL(url).searchParams.get("type");
  const answer = type === "AAAA"
    ? [{ type: 28, data: PUBLIC_V6 }]
    : [{ type: 1, data: PUBLIC_V4 }];
  return new Response(JSON.stringify({ Status: 0, Answer: answer }), {
    status: 200,
    headers: { "content-type": "application/dns-json" },
  });
}

function probeCalls() {
  return fetchSpy.mock.calls.filter((call: any[]) => !String(call[0]).startsWith(DOH_PREFIX));
}

/** Mock the stream probe while answering fail-closed DoH lookups with a public address. */
function mockProbeFetch(handler: (url: string, init: any) => Promise<Response> | Response) {
  fetchSpy.mockImplementation(async (input: any, init: any) => {
    const url = String(input);
    if (url.startsWith(DOH_PREFIX)) return dohResponse(url);
    return handler(url, init);
  });
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["migrations/0001_init.sql", "migrations/0013_radio.sql"]) {
    db.exec(readFileSync(file, "utf8"));
  }
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(TOKEN), CSRF, Date.now() + 600_000);
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "radio-signing-secret",
    ENCRYPTION_SECRET: "radio-encryption-secret",
  } as unknown as Env;
  await ensureBuiltinRadio(env);
  const catalog = await getRadioCatalog(env);
  stationId = catalog.stations[0].id;
  streamId = catalog.stations[0].streams[0].id;
  const row = db.prepare("SELECT url FROM radio_streams WHERE stream_id = ?").get(streamId) as { url: string };
  upstreamUrl = row.url;
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  db.close();
});

describe("on-demand radio stream health check", () => {
  it("records ok only after the first non-empty audio bytes and caches for 30 seconds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
    mockProbeFetch(async () => audioResponse());

    const first = await checkRadioStreamHealth(env, stationId, streamId);
    expect(first).toMatchObject({
      stationId,
      streamId,
      status: "ok",
      httpStatus: 200,
      errorCode: null,
      cached: false,
    });
    expect(first.checkedAt).toBe(Date.now());
    expect(first.latencyMs).toBeGreaterThanOrEqual(0);
    expect(probeCalls()).toHaveLength(1);
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain(upstreamUrl);
    expect(serialized).not.toContain(new URL(upstreamUrl).hostname);
    expect(serialized).not.toContain("http://");
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("content-type");

    const stored = db.prepare(
      `SELECT status, checked_at, http_status, error_code, error_message, consecutive_failures
       FROM radio_health WHERE stream_id = ?`,
    ).get(streamId) as Record<string, unknown>;
    expect(stored).toMatchObject({
      status: "ok",
      checked_at: Date.now(),
      http_status: 200,
      error_code: null,
      error_message: null,
      consecutive_failures: 0,
    });

    const cached = await checkRadioStreamHealth(env, stationId, streamId);
    expect(cached).toMatchObject({ status: "ok", cached: true, checkedAt: first.checkedAt });
    expect(probeCalls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 29_999);
    expect((await checkRadioStreamHealth(env, stationId, streamId)).cached).toBe(true);
    expect(probeCalls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 1);
    const refreshed = await checkRadioStreamHealth(env, stationId, streamId);
    expect(refreshed.cached).toBe(false);
    expect(probeCalls()).toHaveLength(2);
  });

  it("stores failed HTTP responses with a safe error code and increments consecutive failures", async () => {
    mockProbeFetch(async () => new Response("upstream exploded: secret-token", {
      status: 503,
      headers: { "x-secret": "do-not-leak" },
    }));

    const first = await checkRadioStreamHealth(env, stationId, streamId);
    expect(first).toMatchObject({
      status: "failed",
      httpStatus: 503,
      errorCode: "http_503",
      cached: false,
    });
    expect(JSON.stringify(first)).not.toContain("secret");

    const row = db.prepare(
      `SELECT status, http_status, error_code, error_message, consecutive_failures
       FROM radio_health WHERE stream_id = ?`,
    ).get(streamId) as Record<string, unknown>;
    expect(row).toEqual({
      status: "failed",
      http_status: 503,
      error_code: "http_503",
      error_message: null,
      consecutive_failures: 1,
    });
    expect(JSON.stringify(row)).not.toContain("exploded");
    expect(JSON.stringify(row)).not.toContain(upstreamUrl);

    db.prepare("UPDATE radio_health SET checked_at = ? WHERE stream_id = ?")
      .run(Date.now() - 31_000, streamId);
    const second = await checkRadioStreamHealth(env, stationId, streamId);
    expect(second.status).toBe("failed");
    const rowAfter = db.prepare(
      "SELECT consecutive_failures, error_message FROM radio_health WHERE stream_id = ?",
    ).get(streamId) as Record<string, unknown>;
    expect(rowAfter).toEqual({ consecutive_failures: 2, error_message: null });
  });

  it("treats an empty successful body as failure rather than ok", async () => {
    mockProbeFetch(async () => new Response(null, { status: 204 }));
    const health = await checkRadioStreamHealth(env, stationId, streamId);
    expect(health).toMatchObject({ status: "failed", httpStatus: 204, errorCode: "empty_body" });

    db.prepare("DELETE FROM radio_health").run();
    mockProbeFetch(async () => new Response(new Uint8Array(0), { status: 200 }));
    const zeroBytes = await checkRadioStreamHealth(env, stationId, streamId);
    expect(zeroBytes).toMatchObject({ status: "failed", errorCode: "empty_body" });
  });

  it("aborts a stalled probe after six seconds and records a timeout", async () => {
    vi.useFakeTimers();
    mockProbeFetch((_url: string, init: any) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      expect(signal).toBeTruthy();
      signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    }));
    const pending = checkRadioStreamHealth(env, stationId, streamId);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(probeCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const health = await pending;
    expect(health).toMatchObject({
      status: "failed",
      httpStatus: null,
      errorCode: "timeout",
      cached: false,
    });
    const row = db.prepare("SELECT status, error_code, error_message FROM radio_health WHERE stream_id = ?")
      .get(streamId) as Record<string, unknown>;
    expect(row).toEqual({ status: "failed", error_code: "timeout", error_message: null });
  });

  it("follows validated redirects and rejects redirects to unsafe addresses", async () => {
    const safeTarget = "https://redirected.example/live/stream.mp3";
    let responses: Response[] = [
      new Response(null, { status: 302, headers: { location: safeTarget } }),
      audioResponse(),
    ];
    mockProbeFetch(async () => responses.shift()!);

    const ok = await checkRadioStreamHealth(env, stationId, streamId);
    expect(ok.status).toBe("ok");
    expect(probeCalls()).toHaveLength(2);
    expect(String(probeCalls()[1][0])).toBe(safeTarget);
    expect(JSON.stringify(ok)).not.toContain("redirected.example");

    db.prepare("DELETE FROM radio_health").run();
    fetchSpy.mockClear();
    mockProbeFetch(async () => new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1:8080/private" },
    }));
    const unsafe = await checkRadioStreamHealth(env, stationId, streamId);
    expect(unsafe).toMatchObject({ status: "failed", errorCode: "unsafe_upstream" });
    expect(probeCalls()).toHaveLength(1);
    expect(JSON.stringify(unsafe)).not.toContain("127.0.0.1");

    db.prepare("DELETE FROM radio_health").run();
    fetchSpy.mockClear();
    responses = [
      new Response(null, { status: 302, headers: { location: "https://hop1.example/a" } }),
      new Response(null, { status: 302, headers: { location: "https://hop2.example/b" } }),
      new Response(null, { status: 302, headers: { location: "https://hop3.example/c" } }),
      new Response(null, { status: 302, headers: { location: "https://hop4.example/d" } }),
    ];
    mockProbeFetch(async () => responses.shift()!);
    const tooMany = await checkRadioStreamHealth(env, stationId, streamId);
    expect(tooMany).toMatchObject({ status: "failed", errorCode: "redirect_limit" });
    expect(probeCalls()).toHaveLength(4);
  });

  it("refuses public hostnames whose DoH answer resolves to a private address", async () => {
    const now = Date.now();
    const sourceId = "rsrc_dns_guard";
    const versionId = "rv_dns_guard";
    const guardedStation = "rst_dns_guard";
    const guardedStream = "str_dns_guard";
    db.prepare(
      `INSERT INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, 'SSRF 测试源', 'm3u', 'text', NULL, 1, 1, ?, NULL, ?, ?, 'ok', NULL)`,
    ).run(sourceId, versionId, now, now);
    db.prepare(
      `INSERT INTO radio_versions
         (id, source_id, format, sha256, station_count, stream_count, created_at, created_by)
       VALUES (?, ?, 'm3u', ?, 1, 1, ?, NULL)`,
    ).run(versionId, sourceId, "d".repeat(64), now);
    db.prepare(
      `INSERT INTO radio_stations
         (version_id, station_id, source_item_id, channel_index, title,
          country_code, country_name, region, city, languages_json, genres_json,
          frequency, homepage, artwork, description, is_live)
       VALUES (?, ?, 'dns-guard-1', 0, 'SSRF 测试台', 'CN', '', '', '', '[]', '[]', '', '', '', '', 1)`,
    ).run(versionId, guardedStation);
    db.prepare(
      `INSERT INTO radio_streams
         (version_id, station_id, stream_id, line_index, url, headers_json,
          codec, bitrate_kbps, protocol, enabled)
       VALUES (?, ?, ?, 0, 'https://private-dns.example/live.mp3', '{}', 'MP3', 128, 'progressive', 1)`,
    ).run(versionId, guardedStation, guardedStream);

    fetchSpy.mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.startsWith(DOH_PREFIX)) {
        const type = new URL(url).searchParams.get("type");
        const answer = type === "AAAA"
          ? [{ type: 28, data: PUBLIC_V6 }]
          : [{ type: 1, data: "127.0.0.1" }];
        return new Response(JSON.stringify({ Status: 0, Answer: answer }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        });
      }
      return audioResponse();
    });

    const health = await checkRadioStreamHealth(env, guardedStation, guardedStream);
    expect(health).toMatchObject({ status: "failed", errorCode: "unsafe_upstream" });
    expect(probeCalls()).toHaveLength(0);
    const row = db.prepare("SELECT status, error_code FROM radio_health WHERE stream_id = ?")
      .get(guardedStream) as Record<string, unknown>;
    expect(row).toEqual({ status: "failed", error_code: "unsafe_upstream" });
  });

  it("coalesces concurrent probes for the same stream into one upstream request", async () => {
    let release: ((response: Response) => void) | null = null;
    mockProbeFetch(() => new Promise<Response>(resolve => { release = resolve; }));
    const first = checkRadioStreamHealth(env, stationId, streamId);
    const second = checkRadioStreamHealth(env, stationId, streamId);
    for (let attempt = 0; attempt < 50 && !release; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(release).not.toBeNull();
    expect(probeCalls()).toHaveLength(1);
    release!(audioResponse());
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe("ok");
    expect(b.status).toBe("ok");
    expect(probeCalls()).toHaveLength(1);
  });

  it("rejects unknown stations and streams without probing upstream", async () => {
    await expect(checkRadioStreamHealth(env, "rst_does_not_exist", streamId)).rejects.toMatchObject({
      status: 404,
      code: "radio_station_not_found",
    });
    await expect(checkRadioStreamHealth(env, stationId, "str_does_not_exist")).rejects.toMatchObject({
      status: 404,
      code: "radio_stream_not_found",
    });
    expect(probeCalls()).toHaveLength(0);
  });
});

describe("POST /api/radio/health", () => {
  it("returns a sanitized health payload for an authenticated CSRF-protected request", async () => {
    mockProbeFetch(async () => audioResponse());
    const response = await api("/api/radio/health", { stationId, streamId });
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.health).toMatchObject({
      stationId,
      streamId,
      status: "ok",
      httpStatus: 200,
      errorCode: null,
      cached: false,
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(upstreamUrl);
    expect(serialized).not.toContain(new URL(upstreamUrl).hostname);
    expect(serialized).not.toContain("http://");
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("headers");
  });

  it("enforces method, auth, CSRF, body shape, and station ownership", async () => {
    mockProbeFetch(async () => audioResponse());

    const wrongMethod = await api("/api/radio/health", undefined, "GET");
    expect(wrongMethod.status).toBe(405);

    const noAuth = await worker.fetch(new Request("https://mytv.test/api/radio/health", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": CSRF },
      body: JSON.stringify({ stationId, streamId }),
    }), env);
    expect(noAuth.status).toBe(401);

    const noCsrf = await worker.fetch(new Request("https://mytv.test/api/radio/health", {
      method: "POST",
      headers: { cookie: `mytv_session=${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ stationId, streamId }),
    }), env);
    expect(noCsrf.status).toBe(403);
    expect((await noCsrf.json() as any).error.code).toBe("csrf_failed");

    for (const body of [{}, { stationId }, { stationId: "", streamId }, { stationId, streamId: 7 }]) {
      const invalid = await api("/api/radio/health", body);
      expect(invalid.status).toBe(400);
      expect((await invalid.json() as any).error.code).toBe("invalid_radio_health_request");
    }

    const missing = await api("/api/radio/health", { stationId: "rst_missing", streamId });
    expect(missing.status).toBe(404);
    expect((await missing.json() as any).error.code).toBe("radio_station_not_found");
    expect(probeCalls()).toHaveLength(0);
  });
});
