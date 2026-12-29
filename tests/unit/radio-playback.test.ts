import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { ensureBuiltinMusicRadio, ensureBuiltinRadio } from "../../src/worker/lib/radio-builtin";
import { assertRadioPlaybackActive, getRadioCatalog } from "../../src/worker/lib/radio-store";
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

const TOKEN = "radio-user-token";
const CSRF = "radio-user-csrf";
let db: DatabaseSync;
let env: Env;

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
  await ensureBuiltinMusicRadio(env);
});

afterEach(() => db.close());

describe("0.14 radio catalog and playback lease integration", () => {
  it("serves the verified catalog without upstream URLs", async () => {
    const response = await api("/api/radio/catalog");
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.stations).toHaveLength(21);
    expect(payload.stations[0]).toMatchObject({ type: "radio", isLive: true });
    const text = JSON.stringify(payload);
    expect(text).not.toMatch(/qtfm|revma|streamguys|radioparadise\.com\/aac|akamaized/);
  });

  it("issues and reuses one unified lease, audits radio start, and revalidates proxy access", async () => {
    const catalog = await getRadioCatalog(env);
    const first = catalog.stations[0];
    const second = catalog.stations[1];

    const issuedResponse = await api("/api/play", {
      audioType: "radio",
      itemId: first.id,
      streamId: first.streams[0].id,
    });
    expect(issuedResponse.status).toBe(200);
    const issued = await issuedResponse.json() as any;
    expect(issued.url).toMatch(/^\/p\//);
    expect(issued.kind).toBe("hls");
    expect(JSON.stringify(issued)).not.toContain("qtfm");

    const lease = db.prepare("SELECT user_id, version_id, channel_index, line_index FROM playback_leases WHERE id = ?")
      .get(issued.leaseId) as Record<string, unknown>;
    expect(lease.user_id).toBe("member");
    expect(lease.version_id).toMatch(/^radio:rv_/);
    expect(lease.channel_index).toBe(0);
    expect(lease.line_index).toBe(0);
    await assertRadioPlaybackActive(env, String(lease.version_id), 0, 0);

    const switchedResponse = await api("/api/play", {
      audioType: "radio",
      itemId: second.id,
      streamId: second.streams[0].id,
      leaseId: issued.leaseId,
    });
    expect(switchedResponse.status).toBe(200);
    const switched = await switchedResponse.json() as any;
    expect(switched.leaseId).toBe(issued.leaseId);
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 1 });

    const started = await api("/api/play/started", { kind: "radio" });
    expect(started.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'playback.radio'").get()).toEqual({ c: 1 });

    const invalid = await api("/api/play", {
      audioType: "radio",
      itemId: first.id,
      streamId: "str_not_the_stream",
    });
    expect(invalid.status).toBe(404);
    expect((await invalid.json() as any).error.code).toBe("radio_stream_not_found");

    db.prepare("UPDATE radio_sources SET enabled = 0 WHERE id = 'builtin:radio-browser:0.14.0'").run();
    await expect(assertRadioPlaybackActive(env, String(lease.version_id), 0, 0)).rejects.toMatchObject({ status: 403 });
  });

  it("does not treat a radio station id as a 0.15.1 music track", async () => {
    const catalog = await getRadioCatalog(env);
    const station = catalog.stations[0];
    const response = await api("/api/play", {
      audioType: "music",
      itemId: station.id,
      streamId: station.streams[0].id,
    });
    expect(response.status).toBe(404);
    expect((await response.json() as any).error.code).toBe("music_track_not_found");
  });

  it("renews an owned radio lease without issuing a new URL or touching other leases", async () => {
    const catalog = await getRadioCatalog(env);
    const station = catalog.stations[0];
    const issuedResponse = await api("/api/play", {
      audioType: "radio",
      itemId: station.id,
      streamId: station.streams[0].id,
    });
    expect(issuedResponse.status).toBe(200);
    const issued = await issuedResponse.json() as any;
    expect(typeof issued.leaseId).toBe("string");
    expect(typeof issued.leaseExpiresAt).toBe("number");
    expect(issued.leaseExpiresAt).toBeLessThanOrEqual(issued.expiresAt);
    expect(issued.leaseExpiresAt).toBeGreaterThan(Date.now() + 60_000);
    expect(issued.leaseExpiresAt).toBeLessThanOrEqual(Date.now() + 120_500);

    const past = Date.now() - 30_000;
    db.prepare("UPDATE playback_leases SET last_seen_at = ?, expires_at = ? WHERE id = ?")
      .run(past, Date.now() + 10_000, issued.leaseId);

    const renewedResponse = await api("/api/play/renew", { leaseId: issued.leaseId });
    expect(renewedResponse.status).toBe(200);
    const renewed = await renewedResponse.json() as any;
    expect(renewed).toEqual({
      leaseId: issued.leaseId,
      leaseExpiresAt: expect.any(Number),
    });
    expect(renewed.leaseExpiresAt).toBeGreaterThan(Date.now() + 60_000);
    expect(JSON.stringify(renewed)).not.toMatch(/\/p\/|qtfm|token|headers?/i);

    const row = db.prepare("SELECT last_seen_at, expires_at, version_id, line_index FROM playback_leases WHERE id = ?")
      .get(issued.leaseId) as Record<string, unknown>;
    expect(Number(row.expires_at)).toBe(renewed.leaseExpiresAt);
    expect(Number(row.last_seen_at)).toBeGreaterThan(past);
    expect(row.version_id).toMatch(/^radio:rv_/);
    expect(row.line_index).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 1 });

    // Never extends past the owning session expiry.
    const sessionRow = db.prepare("SELECT token_hash FROM sessions WHERE user_id = 'member'").get() as { token_hash: string };
    const cap = Date.now() + 30_000;
    db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").run(cap, sessionRow.token_hash);
    const cappedResponse = await api("/api/play/renew", { leaseId: issued.leaseId });
    expect(cappedResponse.status).toBe(200);
    const capped = await cappedResponse.json() as any;
    expect(capped.leaseExpiresAt).toBeLessThanOrEqual(cap);
    expect(capped.leaseExpiresAt).toBeGreaterThan(Date.now() + 10_000);
  });

  it("rejects renew without auth, CSRF, a valid body, ownership, or a live lease", async () => {
    const catalog = await getRadioCatalog(env);
    const station = catalog.stations[0];
    const issuedResponse = await api("/api/play", {
      audioType: "radio",
      itemId: station.id,
      streamId: station.streams[0].id,
    });
    const issued = await issuedResponse.json() as any;

    const getResponse = await api("/api/play/renew", undefined, "GET");
    expect(getResponse.status).toBe(405);

    const noAuth = await worker.fetch(new Request("https://mytv.test/api/play/renew", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": CSRF },
      body: JSON.stringify({ leaseId: issued.leaseId }),
    }), env);
    expect(noAuth.status).toBe(401);

    const noCsrf = await worker.fetch(new Request("https://mytv.test/api/play/renew", {
      method: "POST",
      headers: { cookie: `mytv_session=${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ leaseId: issued.leaseId }),
    }), env);
    expect(noCsrf.status).toBe(403);
    expect((await noCsrf.json() as any).error.code).toBe("csrf_failed");

    for (const body of [{}, { leaseId: "" }, { leaseId: 42 }, { leaseId: "x".repeat(129) }]) {
      const invalid = await api("/api/play/renew", body);
      expect(invalid.status).toBe(400);
      expect((await invalid.json() as any).error.code).toBe("invalid_lease");
    }

    const now = Date.now();
    db.prepare(
      `INSERT INTO playback_leases
         (id, user_id, session_hash, version_id, channel_index, line_index,
          created_at, last_seen_at, expires_at)
       VALUES ('lease-foreign', 'member', 'another-session-hash', 'radio:rv_other', 0, 0, ?, ?, ?)`,
    ).run(now, now, now + 60_000);
    const foreign = await api("/api/play/renew", { leaseId: "lease-foreign" });
    expect(foreign.status).toBe(403);
    expect((await foreign.json() as any).error.code).toBe("lease_invalid");
    expect((db.prepare("SELECT expires_at FROM playback_leases WHERE id = 'lease-foreign'").get() as any).expires_at)
      .toBe(now + 60_000);

    db.prepare("UPDATE playback_leases SET expires_at = ? WHERE id = ?").run(Date.now() - 1_000, issued.leaseId);
    const expired = await api("/api/play/renew", { leaseId: issued.leaseId });
    expect(expired.status).toBe(403);
    expect((await expired.json() as any).error.code).toBe("lease_invalid");
    const expiredRow = db.prepare("SELECT expires_at FROM playback_leases WHERE id = ?").get(issued.leaseId) as any;
    expect(Number(expiredRow.expires_at)).toBeLessThan(Date.now());
  });
});
