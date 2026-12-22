import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { verifyPlaybackToken } from "../../src/worker/lib/token";
import { derivePrivacyGrantBinding } from "../../src/worker/lib/privacy-binding";
import { playbackRoutes } from "../../src/worker/routes/playback";
import { proxyRoutes } from "../../src/worker/routes/proxy";
import { vodAdminRoutes } from "../../src/worker/routes/vod-admin";

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(column?: string): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return (column ? row[column] : row) as T;
      },
      all: async <T>() => ({
        results: this.database.prepare(sql).all(...(args as never[])) as T[],
        success: true,
        meta: {},
      }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true,
          results: [],
          meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
        };
      },
    };
    return statement;
  }

  async batch(statements: Array<{ run: () => Promise<{ meta: { changes: number } }> }>) {
    this.database.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* ignore rollback failure */ }
      throw error;
    }
  }
}

const MEMBER_TOKEN = "member-token";
const ADMIN_TOKEN = "admin-token";
const GRANT_1 = "A".repeat(43);
const GRANT_2 = "B".repeat(43);
const GRANT_ADMIN = "C".repeat(43);

let db: DatabaseSync;
let env: Env;
let memberSessionHash: string;
let adminSessionHash: string;

async function addUser(id: string, role: "admin" | "user"): Promise<void> {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 0, 0)`,
  ).run(id, `user_${id}`, role);
}

async function addSession(userId: string, token: string): Promise<string> {
  const hash = await sha256Hex(token);
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, 'csrf', ?, ?)`,
  ).run(hash, userId, Date.now() - 1000, Date.now() + 600_000);
  return hash;
}

function memberRequest(path: string, options: { method?: string; body?: unknown } = {}): Request {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { cookie: `mytv_session=${MEMBER_TOKEN}` };
  if (method !== "GET") headers["x-csrf-token"] = "csrf";
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function adminRequest(path: string, method: "PATCH", body: unknown): Request {
  return new Request(`https://mytv.test${path}`, {
    method,
    headers: {
      cookie: `mytv_session=${ADMIN_TOKEN}`,
      "x-csrf-token": "csrf",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function insertGrant(sessionHash: string, userId: string, grantId: string): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO privacy_grants
       (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, 1, ?, ?, ?)`,
  ).run(sessionHash, userId, grantId, now, now, now + 60_000);
}

function film(id: number, name: string, typeId = 102, typeName = "成人") {
  return {
    vod_id: id,
    vod_name: name,
    type_id: typeId,
    type_name: typeName,
    vod_year: "2025",
    vod_play_url: `正片$https://cdn.example/video/${id}.m3u8`,
  };
}

function installUpstreamStub(): URL[] {
  const calls: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    calls.push(url);
    if (url.hostname === "cms.example") {
      return Response.json({ page: 1, pagecount: 1, list: [film(7, "私密影片")] });
    }
    if (url.hostname === "general.example") {
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [film(21, "普通影片", 1, "动作片")],
      });
    }
    if (url.hostname === "cdn.example") {
      if (url.pathname.endsWith(".m3u8")) {
        return new Response(
          "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment.ts\n#EXT-X-ENDLIST\n",
          { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } },
        );
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "video/mp2t", "content-length": "3" },
      });
    }
    throw new Error(`unexpected host ${url.hostname}`);
  }));
  return calls;
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0003_health.sql", "0008_vod_sources.sql", "0009_privacy.sql"]) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  await addUser("admin", "admin");
  await addUser("member", "user");
  memberSessionHash = await addSession("member", MEMBER_TOKEN);
  adminSessionHash = await addSession("admin", ADMIN_TOKEN);
  db.prepare(
    `INSERT INTO privacy_settings
       (id, pin_hash, idle_minutes, pin_version, updated_by, updated_at)
     VALUES (1, 'hash', 15, 1, NULL, 1)`,
  ).run();
  const insert = db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, 'cdn.example', ?, ?, 1, 1)`,
  );
  insert.run("xa", "私密片库", "https://cms.example/provide/vod/", "adult", 0);
  insert.run("xb", "普通片库", "https://general.example/provide/vod/", "general", 1);
  db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
  for (const provider of ["iq", "ik", "md", "bd", "hn", "lz"]) {
    db.prepare("INSERT INTO vod_disabled (provider) VALUES (?)").run(provider);
  }
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "unit-test-signing-secret-not-for-production",
    ENCRYPTION_SECRET: "unit-test-encryption-secret-not-for-production",
  } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("真实 privacy_grants 与受限点播代理", () => {
  it("锁定、重新解锁和过期都会使旧顶层/子令牌失效，普通点播始终不受影响", async () => {
    const calls = installUpstreamStub();
    const privatePlay = () => playbackRoutes(
      memberRequest("/api/play", {
        method: "POST",
        body: { channelId: "vod:xa-7", private: true },
      }),
      env,
      "/api/play",
    );

    await expect(privatePlay()).rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    expect(calls).toHaveLength(0);

    insertGrant(memberSessionHash, "member", GRANT_1);
    const issued = await privatePlay();
    const topToken = ((await issued!.json()) as { url: string }).url.slice(3);
    const binding1 = await derivePrivacyGrantBinding(env, GRANT_1);
    expect((await verifyPlaybackToken(env, topToken)).payload.pg).toBe(binding1);
    expect((await verifyPlaybackToken(env, topToken)).payload.pg).not.toBe(GRANT_1);
    expect(topToken).not.toContain(GRANT_1);
    const decodedTop = JSON.parse(Buffer.from(topToken.split(".")[0], "base64url").toString("utf8"));
    expect(JSON.stringify(decodedTop)).not.toContain(GRANT_1);
    expect(decodedTop.pg).toBe(binding1);

    const playlistResponse = await proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    );
    const childMatch = /#EXTINF:[^\n]*\n([^\n]+)/.exec(await playlistResponse!.text());
    expect(childMatch).not.toBeNull();
    const childUrl = new URL(childMatch![1], "https://mytv.test");
    const childToken = childUrl.searchParams.get("t");
    expect(childToken).toBeTruthy();
    expect((await verifyPlaybackToken(env, childToken!)).payload.pg).toBe(binding1);
    expect(childToken).not.toContain(GRANT_1);
    expect((await proxyRoutes(
      memberRequest(`${childUrl.pathname}?t=${encodeURIComponent(childToken!)}`),
      env,
      childUrl.pathname,
    ))?.status).toBe(200);

    db.prepare("DELETE FROM privacy_grants WHERE session_hash = ?").run(memberSessionHash);
    const beforeLocked = calls.length;
    await expect(proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    )).rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    await expect(proxyRoutes(
      memberRequest(`${childUrl.pathname}?t=${encodeURIComponent(childToken!)}`),
      env,
      childUrl.pathname,
    )).rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    expect(calls).toHaveLength(beforeLocked);

    insertGrant(memberSessionHash, "member", GRANT_2);
    await expect(proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    )).rejects.toMatchObject({ status: 403, code: "privacy_grant_stale" });
    await expect(proxyRoutes(
      memberRequest(`${childUrl.pathname}?t=${encodeURIComponent(childToken!)}`),
      env,
      childUrl.pathname,
    )).rejects.toMatchObject({ status: 403, code: "privacy_grant_stale" });
    expect(calls).toHaveLength(beforeLocked);

    const reissued = await privatePlay();
    const newTopToken = ((await reissued!.json()) as { url: string }).url.slice(3);
    const binding2 = await derivePrivacyGrantBinding(env, GRANT_2);
    expect((await verifyPlaybackToken(env, newTopToken)).payload.pg).toBe(binding2);
    expect(newTopToken).not.toContain(GRANT_2);
    expect((await proxyRoutes(
      memberRequest(`/p/${newTopToken}`),
      env,
      `/p/${newTopToken}`,
    ))?.status).toBe(200);

    // A fast clock tick can leave last_seen_at equal to now. Keep the
    // simulated expired record valid even when both actions share a tick.
    const expiredAt = Date.now() - 1;
    db.prepare(
      "UPDATE privacy_grants SET expires_at = ?, last_seen_at = MIN(last_seen_at, ?) WHERE session_hash = ?",
    ).run(expiredAt, expiredAt, memberSessionHash);
    const beforeExpired = calls.length;
    await expect(proxyRoutes(
      memberRequest(`/p/${newTopToken}`),
      env,
      `/p/${newTopToken}`,
    )).rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    expect(calls).toHaveLength(beforeExpired);

    db.prepare("DELETE FROM playback_leases").run();
    const ordinary = await playbackRoutes(
      memberRequest("/api/play", {
        method: "POST",
        body: { channelId: "vod:xb-21" },
      }),
      env,
      "/api/play",
    );
    expect(ordinary?.status).toBe(200);
    const ordinaryTop = ((await ordinary!.json()) as { url: string }).url.slice(3);
    expect((await verifyPlaybackToken(env, ordinaryTop)).payload.pg).toBeUndefined();
    const ordinaryPlaylist = await proxyRoutes(
      memberRequest(`/p/${ordinaryTop}`),
      env,
      `/p/${ordinaryTop}`,
    );
    expect(ordinaryPlaylist?.status).toBe(200);
    const ordinaryChildMatch = /#EXTINF:[^\n]*\n([^\n]+)/.exec(await ordinaryPlaylist!.text());
    expect(ordinaryChildMatch).not.toBeNull();
    const ordinaryChild = new URL(ordinaryChildMatch![1], "https://mytv.test");
    const ordinaryChildToken = ordinaryChild.searchParams.get("t");
    expect(ordinaryChildToken).toBeTruthy();
    expect((await verifyPlaybackToken(env, ordinaryChildToken!)).payload.pg).toBeUndefined();
    expect((await proxyRoutes(
      memberRequest(`${ordinaryChild.pathname}?t=${encodeURIComponent(ordinaryChildToken!)}`),
      env,
      ordinaryChild.pathname,
    ))?.status).toBe(200);
  });

  it("管理员撤销私有开关、调整分级或停用普通源后，旧令牌在代理处立即失效", async () => {
    const calls = installUpstreamStub();
    insertGrant(memberSessionHash, "member", GRANT_1);
    insertGrant(adminSessionHash, "admin", GRANT_ADMIN);

    const issued = await playbackRoutes(
      memberRequest("/api/play", {
        method: "POST",
        body: { channelId: "vod:xa-7", private: true },
      }),
      env,
      "/api/play",
    );
    const privateTop = ((await issued!.json()) as { url: string }).url.slice(3);

    const changed = await vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xa", "PATCH", { rating: "general", enabled: true }),
      env,
      "/api/admin/vod-sources/xa",
    );
    expect(changed?.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id = 'xa'").get())
      .toEqual({ n: 0 });
    const audit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.update'",
    ).get() as { detail: string };
    expect(audit.detail).not.toContain(GRANT_ADMIN);

    const beforePrivate = calls.length;
    await expect(proxyRoutes(
      memberRequest(`/p/${privateTop}`),
      env,
      `/p/${privateTop}`,
    )).rejects.toMatchObject({ status: 403, code: "private_source_locked" });
    expect(calls).toHaveLength(beforePrivate);

    db.prepare("DELETE FROM playback_leases").run();
    const ordinary = await playbackRoutes(
      memberRequest("/api/play", {
        method: "POST",
        body: { channelId: "vod:xb-21" },
      }),
      env,
      "/api/play",
    );
    const ordinaryTop = ((await ordinary!.json()) as { url: string }).url.slice(3);
    const disabled = await vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xb", "PATCH", { enabled: false }),
      env,
      "/api/admin/vod-sources/xb",
    );
    expect(disabled?.status).toBe(200);
    const beforeDisabled = calls.length;
    await expect(proxyRoutes(
      memberRequest(`/p/${ordinaryTop}`),
      env,
      `/p/${ordinaryTop}`,
    )).rejects.toMatchObject({ status: 403, code: "vod_source_locked" });
    expect(calls).toHaveLength(beforeDisabled);
  });
});
