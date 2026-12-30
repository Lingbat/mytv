import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "../../src/worker/types";
import {
  PILOT_LEASE_TTL_MS,
  PILOT_RENEW_AFTER_MS,
  PILOT_REPLAY_CACHE_MAX_ENTRIES,
  PILOT_REPLAY_WINDOW_MS,
  PilotLeaseError,
  issue,
  renew,
  stop,
} from "../../src/worker/lib/pilot-leases";
import type {
  CreatePlanV2,
  LeaseV2,
  PlaybackPlanV2,
} from "../../src/worker/lib/playback-v2";

const NOW = 1_900_000_000_000;
const SESSION_TTL_MS = 60 * 60 * 1000;
const SESSION_HASH_A = "a".repeat(64);
const SESSION_HASH_B = "b".repeat(64);
const CSRF_A = "csrf-a";
const CSRF_B = "csrf-b";
const MEDIA_ORIGIN = "https://media.pilot.test";

interface SqliteHooks {
  afterFirst?: (sql: string, row: unknown) => void | Promise<void>;
}

class SqliteD1 {
  constructor(
    readonly database: DatabaseSync,
    private readonly hooks: SqliteHooks = {},
  ) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(column?: string): Promise<T | null> => {
        await Promise.resolve();
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        if (this.hooks.afterFirst) await this.hooks.afterFirst(sql, row);
        if (!row) return null;
        return (column ? row[column] : row) as T;
      },
      run: async () => {
        await Promise.resolve();
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(result.changes),
            last_row_id: Number(result.lastInsertRowid),
          },
        };
      },
    };
    return statement;
  }
}

interface Fixture {
  sqlite: DatabaseSync;
  hooks: SqliteHooks;
  d1: D1Database;
  authA: AuthContext;
  makeD1: (hooks?: SqliteHooks) => D1Database;
  addUser: (id: string) => void;
  addSession: (userId: string, sessionHash: string, csrf: string, expiresAt?: number) => AuthContext;
}

const openDatabases: DatabaseSync[] = [];

function openSqlite(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  openDatabases.push(database);
  database.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  database.exec(readFileSync("scripts/direct-pilot/leases.sql", "utf8"));
  return database;
}

function addUserRow(database: DatabaseSync, id: string): void {
  database.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', 'user', 0, ?, ?)`,
  ).run(id, `user_${id}`, NOW - 1000, NOW - 1000);
}

function authFor(userId: string, sessionHash: string, csrf: string, expiresAt: number): AuthContext {
  return {
    user: {
      id: userId,
      username: `user_${userId}`,
      password_hash: "hash",
      role: "user",
      disabled: 0,
      created_at: NOW - 1000,
      updated_at: NOW - 1000,
      last_login_at: null,
    },
    session: {
      token_hash: sessionHash,
      user_id: userId,
      csrf_token: csrf,
      created_at: NOW - 1000,
      expires_at: expiresAt,
      user_agent: null,
      ip: null,
    },
    sessionHash,
  };
}

function makeFixture(): Fixture {
  const sqlite = openSqlite();
  addUserRow(sqlite, "u1");
  addUserRow(sqlite, "u2");
  const hooks: SqliteHooks = {};
  const d1 = new SqliteD1(sqlite, hooks) as unknown as D1Database;
  const addSession = (
    userId: string,
    sessionHash: string,
    csrf: string,
    expiresAt = NOW + SESSION_TTL_MS,
  ): AuthContext => {
    sqlite.prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(sessionHash, userId, csrf, NOW - 1000, expiresAt);
    return authFor(userId, sessionHash, csrf, expiresAt);
  };
  const authA = addSession("u1", SESSION_HASH_A, CSRF_A);
  return {
    sqlite,
    hooks,
    d1,
    authA,
    makeD1: (nextHooks = {}) => new SqliteD1(sqlite, nextHooks) as unknown as D1Database,
    addUser: (id) => addUserRow(sqlite, id),
    addSession,
  };
}

function requestFor(
  itemId: "audio" | "video",
  requestId: string,
  overrides: Partial<CreatePlanV2> = {},
): CreatePlanV2 {
  const device: CreatePlanV2["device"] = itemId === "audio"
    ? {
        version: 1,
        platform: "web",
        engine: "html-media",
        formats: ["progressive"],
        codecs: ["pcm_s16le"],
        capabilities: ["anonymous-cors"],
      }
    : {
        version: 1,
        platform: "web",
        engine: "mse",
        formats: ["hls"],
        codecs: ["avc1.42e01e", "mp4a.40.2"],
        capabilities: ["anonymous-cors"],
      };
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
    device,
    ...overrides,
  };
}

function unsupportedRequestFor(requestId: string): CreatePlanV2 {
  return requestFor("audio", requestId, {
    device: {
      version: 1,
      platform: "web",
      engine: "mse",
      formats: ["progressive"],
      codecs: [],
      capabilities: ["anonymous-cors"],
    },
  });
}

function buildFactory(body: CreatePlanV2, origin = MEDIA_ORIGIN) {
  const itemId = body.media.itemId === "video" ? "video" : "audio";
  const preset = itemId === "audio"
    ? { path: "/tone.wav", engine: "html-media" as const, format: "progressive" as const, mime: "audio/wav" }
    : {
        path: "/master.m3u8",
        engine: "mse" as const,
        format: "hls" as const,
        mime: "application/vnd.apple.mpegurl",
      };
  return vi.fn((lease: LeaseV2, issuedAt: number, planId: string): PlaybackPlanV2 => ({
    version: 2,
    mediaPolicy: "strict-direct",
    planId,
    requestId: body.requestId,
    providerRevision: "r1",
    issuedAt,
    kind: "web-direct",
    startBefore: issuedAt + 30_000,
    lease,
    target: {
      engine: preset.engine,
      url: `${origin}${preset.path}`,
      format: preset.format,
      mime: preset.mime,
      mediaOrigins: [origin],
    },
  }));
}

async function expectPilotError(
  operation: () => Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  let caught: unknown;
  try {
    await operation();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PilotLeaseError);
  expect(caught).toMatchObject({ status, code });
}

function count(sqlite: DatabaseSync, table: "pilot_leases" | "pilot_lease_requests"): number {
  const row = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
  return Number(row.count);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  for (const database of openDatabases.splice(0)) database.close();
});

describe("pilot lease issuance and storage", () => {
  it("issues fixed audio/video plans with server-injected origin and stores no URL", async () => {
    const fixture = makeFixture();
    const audioBody = requestFor("audio", "req-audio");
    const audioBuild = buildFactory(audioBody);
    const audio = await issue(fixture.d1, fixture.authA, audioBody, audioBuild);
    expect(audio).toMatchObject({
      version: 2,
      mediaPolicy: "strict-direct",
      requestId: "req-audio",
      providerRevision: "r1",
      issuedAt: NOW,
      kind: "web-direct",
      lease: {
        generation: 1,
        renewAfter: NOW + PILOT_RENEW_AFTER_MS,
        expiresAt: NOW + PILOT_LEASE_TTL_MS,
      },
      target: {
        engine: "html-media",
        format: "progressive",
        url: `${MEDIA_ORIGIN}/tone.wav`,
        mediaOrigins: [MEDIA_ORIGIN],
      },
    });
    expect(audioBuild).toHaveBeenCalledOnce();
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(1);

    const leaseRows = fixture.sqlite.prepare("SELECT * FROM pilot_leases").all();
    const requestRows = fixture.sqlite.prepare("SELECT * FROM pilot_lease_requests").all();
    const persisted = JSON.stringify([leaseRows, requestRows]);
    expect(persisted).not.toContain(MEDIA_ORIGIN);
    expect(persisted).not.toContain("/tone.wav");
    expect(persisted).not.toContain("/master.m3u8");
    expect(persisted).not.toMatch(/https?:\/\//);
    const columns = [
      ...(fixture.sqlite.prepare("PRAGMA table_info(pilot_leases)").all() as Array<{ name: string }>),
      ...(fixture.sqlite.prepare("PRAGMA table_info(pilot_lease_requests)").all() as Array<{ name: string }>),
    ].map((column) => column.name);
    expect(columns.some((name) => /url|origin|target|path/i.test(name))).toBe(false);

    const lease = (audio as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;
    await stop(fixture.d1, fixture.authA, lease);

    const videoBody = requestFor("video", "req-video");
    const videoBuild = buildFactory(videoBody);
    const video = await issue(fixture.d1, fixture.authA, videoBody, videoBuild);
    expect(video).toMatchObject({
      kind: "web-direct",
      lease: { generation: 1, renewAfter: NOW + PILOT_RENEW_AFTER_MS, expiresAt: NOW + PILOT_LEASE_TTL_MS },
      target: {
        engine: "mse",
        format: "hls",
        url: `${MEDIA_ORIGIN}/master.m3u8`,
        mediaOrigins: [MEDIA_ORIGIN],
      },
    });
    expect((video as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease.id).not.toBe(lease.id);
  });

  it("replays identical requests, rejects request conflicts, and keeps plans out of SQL", async () => {
    const fixture = makeFixture();
    const body = requestFor("audio", "req-idem");
    const build = buildFactory(body);
    const first = await issue(fixture.d1, fixture.authA, body, build);
    const second = await issue(fixture.d1, fixture.authA, body, build);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(build).toHaveBeenCalledTimes(1);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(1);

    (second as Extract<PlaybackPlanV2, { kind: "web-direct" }>).target.url = "https://mutated.invalid/tone.wav";
    const third = await issue(fixture.d1, fixture.authA, body, build);
    expect(third).toEqual(first);

    const conflictBody = requestFor("video", "req-idem");
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, conflictBody, buildFactory(conflictBody)),
      409,
      "request_conflict",
    );
    expect(build).toHaveBeenCalledTimes(1);

    const lease = (first as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;
    await stop(fixture.d1, fixture.authA, lease);
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, body, build),
      409,
      "request_replay_unavailable",
    );
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("bounds the replay cache while keeping idempotency and rejecting evicted request IDs", async () => {
    const fixture = makeFixture();
    const leasedBody = requestFor("audio", "req-cache-evicted");
    const leasedBuild = buildFactory(leasedBody);
    const leased = await issue(fixture.d1, fixture.authA, leasedBody, leasedBuild);
    expect(leased.kind).toBe("web-direct");

    for (let index = 0; index < PILOT_REPLAY_CACHE_MAX_ENTRIES; index += 1) {
      const body = unsupportedRequestFor(`req-cache-${index}`);
      await issue(fixture.d1, fixture.authA, body, buildFactory(body));
    }

    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, leasedBody, leasedBuild),
      409,
      "request_replay_unavailable",
    );
    expect(leasedBuild).toHaveBeenCalledTimes(1);
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(PILOT_REPLAY_CACHE_MAX_ENTRIES + 1);

    const conflictBody = requestFor("video", "req-cache-evicted");
    const conflictBuild = buildFactory(conflictBody);
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, conflictBody, conflictBuild),
      409,
      "request_conflict",
    );
    expect(conflictBuild).not.toHaveBeenCalled();

    const retainedBody = unsupportedRequestFor("req-cache-0");
    const retained = await issue(
      fixture.d1,
      fixture.authA,
      retainedBody,
      buildFactory(retainedBody),
    );
    expect(retained.kind).toBe("unsupported");
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(PILOT_REPLAY_CACHE_MAX_ENTRIES + 1);
  });

  it("prunes expired replay entries on cache activity without scheduling timers", async () => {
    const fixture = makeFixture();
    const survivorBody = unsupportedRequestFor("req-expiry-survivor");
    const survivor = await issue(
      fixture.d1,
      fixture.authA,
      survivorBody,
      buildFactory(survivorBody),
    );
    expect(vi.getTimerCount()).toBe(0);

    vi.setSystemTime(NOW + 1_000);
    let earliestLater: PlaybackPlanV2 | null = null;
    for (let index = 0; index < PILOT_REPLAY_CACHE_MAX_ENTRIES - 1; index += 1) {
      const body = unsupportedRequestFor(`req-expiry-${index}`);
      const plan = await issue(fixture.d1, fixture.authA, body, buildFactory(body));
      if (index === 0) earliestLater = plan;
    }

    vi.setSystemTime(NOW + 2_000);
    const touched = await issue(
      fixture.d1,
      fixture.authA,
      survivorBody,
      buildFactory(survivorBody),
    );
    expect(touched).toEqual(survivor);

    vi.setSystemTime(NOW + PILOT_REPLAY_WINDOW_MS);
    const freshBody = unsupportedRequestFor("req-expiry-fresh");
    const fresh = await issue(fixture.d1, fixture.authA, freshBody, buildFactory(freshBody));
    expect(fresh.kind).toBe("unsupported");

    const earliestBody = unsupportedRequestFor("req-expiry-0");
    const earliest = await issue(
      fixture.d1,
      fixture.authA,
      earliestBody,
      buildFactory(earliestBody),
    );
    expect(earliest).toEqual(earliestLater);

    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, survivorBody, buildFactory(survivorBody)),
      409,
      "request_replay_unavailable",
    );
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(PILOT_REPLAY_CACHE_MAX_ENTRIES + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects malformed or mismatched requests with status and code", async () => {
    const fixture = makeFixture();
    const build = buildFactory(requestFor("audio", "bad"));

    const wrongProvider = requestFor("audio", "bad-provider");
    wrongProvider.media.providerId = "other";
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, wrongProvider, build),
      404,
      "media_not_found",
    );

    const staleRevision = requestFor("audio", "bad-revision");
    staleRevision.media.providerRevision = "r0";
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, staleRevision, build),
      409,
      "stale_revision",
    );

    const withUrl = {
      ...requestFor("audio", "bad-url"),
      mediaOrigin: MEDIA_ORIGIN,
    } as unknown as CreatePlanV2;
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, withUrl, build),
      400,
      "invalid_request",
    );

    const wrongPathBody = requestFor("audio", "bad-path");
    const wrongPathBuild = vi.fn((lease: LeaseV2, issuedAt: number, planId: string): PlaybackPlanV2 => {
      const base = buildFactory(wrongPathBody)(lease, issuedAt, planId);
      if (base.kind !== "web-direct") throw new Error("test build expected web-direct");
      return {
        ...base,
        target: {
          ...base.target,
          url: `${MEDIA_ORIGIN}/other.wav`,
        },
      };
    });
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, wrongPathBody, wrongPathBuild),
      502,
      "invalid_plan",
    );
    await expectPilotError(
      () => renew(fixture.d1, fixture.authA, { id: "missing", generation: 0 }),
      400,
      "invalid_lease",
    );
    expect(count(fixture.sqlite, "pilot_leases")).toBe(0);
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(0);
  });

  it("returns unsupported without consuming quota and honors server-side group disable", async () => {
    const fixture = makeFixture();
    const unsupportedBody = requestFor("audio", "req-unsupported", {
      device: {
        version: 1,
        platform: "web",
        engine: "mse",
        formats: ["progressive"],
        codecs: [],
        capabilities: ["anonymous-cors"],
      },
    });
    const build = buildFactory(unsupportedBody);
    const unsupported = await issue(fixture.d1, fixture.authA, unsupportedBody, build);
    expect(unsupported).toMatchObject({
      kind: "unsupported",
      reason: "strict_direct_unavailable",
      actions: ["choose_another_stream"],
    });
    expect(build).not.toHaveBeenCalled();
    expect(count(fixture.sqlite, "pilot_leases")).toBe(0);
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(1);

    const replay = await issue(fixture.d1, fixture.authA, unsupportedBody, build);
    expect(replay).toEqual(unsupported);

    const videoBody = requestFor("video", "req-after-unsupported");
    const video = await issue(fixture.d1, fixture.authA, videoBody, buildFactory(videoBody));
    expect(video.kind).toBe("web-direct");

    await stop(
      fixture.d1,
      fixture.authA,
      (video as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease,
    );

    const disabledBody = requestFor("audio", "req-group-off");
    const disabledBuild = vi.fn(
      (_lease: LeaseV2, issuedAt: number, planId: string): PlaybackPlanV2 => ({
        version: 2,
        mediaPolicy: "strict-direct",
        planId,
        requestId: disabledBody.requestId,
        providerRevision: "r1",
        issuedAt,
        kind: "unsupported",
        reason: "strict_direct_unavailable",
        actions: ["choose_another_stream"],
      }),
    );
    const groupOff = await issue(fixture.d1, fixture.authA, disabledBody, disabledBuild);
    expect(groupOff).toMatchObject({ kind: "unsupported", reason: "strict_direct_unavailable" });
    expect(count(fixture.sqlite, "pilot_leases")).toBe(0);
  });
});

describe("pilot lease concurrency, replacement and lifecycle", () => {
  it("enforces one lease per account, atomically replaces the same id, and ignores late stop", async () => {
    const fixture = makeFixture();
    const audioBody = requestFor("audio", "req-a");
    const first = await issue(fixture.d1, fixture.authA, audioBody, buildFactory(audioBody));
    const lease1 = (first as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;

    const busyBody = requestFor("video", "req-busy");
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, busyBody, buildFactory(busyBody)),
      429,
      "concurrency_limit",
    );
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);

    const replaceBody = requestFor("video", "req-replace", {
      replaces: { id: lease1.id, generation: lease1.generation },
    });
    const replaced = await issue(fixture.d1, fixture.authA, replaceBody, buildFactory(replaceBody));
    const lease2 = (replaced as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;
    expect(replaced).toMatchObject({
      kind: "web-direct",
      target: {
        engine: "mse",
        format: "hls",
        url: `${MEDIA_ORIGIN}/master.m3u8`,
      },
    });
    expect(lease2).toMatchObject({ id: lease1.id, generation: 2 });
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(2);

    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, audioBody, buildFactory(audioBody)),
      409,
      "request_replay_unavailable",
    );
    await expectPilotError(
      () => renew(fixture.d1, fixture.authA, { id: lease1.id, generation: 1 }),
      409,
      "lease_conflict",
    );

    await expect(
      stop(fixture.d1, fixture.authA, { id: lease1.id, generation: 1 }),
    ).resolves.toBeUndefined();
    const remaining = fixture.sqlite
      .prepare("SELECT id, generation FROM pilot_leases WHERE user_id = ?")
      .get("u1") as { id: string; generation: number } | undefined;
    expect(remaining).toEqual({ id: lease1.id, generation: 2 });

    vi.setSystemTime(NOW + 30_000);
    const renewed = await renew(fixture.d1, fixture.authA, {
      id: lease2.id,
      generation: lease2.generation,
    });
    expect(renewed).toEqual({
      id: lease2.id,
      generation: 2,
      expiresAt: NOW + 30_000 + PILOT_LEASE_TTL_MS,
      renewAfter: NOW + 30_000 + PILOT_RENEW_AFTER_MS,
    });

    await stop(fixture.d1, fixture.authA, renewed);
    await stop(fixture.d1, fixture.authA, renewed);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(0);
  });

  it("reuses an expired row while recording a new binding even with the same requestId and generation", async () => {
    const fixture = makeFixture();
    const sessionB = fixture.addSession("u1", SESSION_HASH_B, CSRF_B);
    const body = requestFor("audio", "req-reuse");
    const build = buildFactory(body);
    const first = await issue(fixture.d1, fixture.authA, body, build);
    const leaseA = (first as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;

    vi.setSystemTime(leaseA.expiresAt);
    const second = await issue(fixture.d1, sessionB, body, build);
    const leaseB = (second as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;
    expect(leaseB.generation).toBe(1);
    expect(leaseB.id).not.toBe(leaseA.id);
    expect(build).toHaveBeenCalledTimes(2);

    const requests = fixture.sqlite
      .prepare("SELECT session_hash, request_id, lease_id, generation FROM pilot_lease_requests ORDER BY session_hash")
      .all() as Array<{ session_hash: string; request_id: string; lease_id: string; generation: number }>;
    expect(requests).toHaveLength(2);
    expect(requests).toContainEqual({
      session_hash: SESSION_HASH_B,
      request_id: "req-reuse",
      lease_id: leaseB.id,
      generation: 1,
    });

    const replay = await issue(fixture.d1, sessionB, body, build);
    expect(replay).toEqual(second);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("expires leases, caps renewal to session lifetime, and rejects stale renewal", async () => {
    const fixture = makeFixture();
    const body = requestFor("audio", "req-expiry");
    const first = await issue(fixture.d1, fixture.authA, body, buildFactory(body));
    const lease = (first as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;

    vi.setSystemTime(NOW + 70_000);
    const renewed = await renew(fixture.d1, fixture.authA, lease);
    expect(renewed).toEqual({
      id: lease.id,
      generation: 1,
      expiresAt: NOW + 70_000 + PILOT_LEASE_TTL_MS,
      renewAfter: NOW + 70_000 + PILOT_RENEW_AFTER_MS,
    });

    vi.setSystemTime(renewed.expiresAt);
    await expectPilotError(
      () => renew(fixture.d1, fixture.authA, renewed),
      403,
      "lease_invalid",
    );
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, body, buildFactory(body)),
      409,
      "request_replay_unavailable",
    );

    const freshBody = requestFor("audio", "req-fresh");
    const fresh = await issue(fixture.d1, fixture.authA, freshBody, buildFactory(freshBody));
    expect((fresh as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease.generation).toBe(1);
    expect((fresh as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease.id).not.toBe(lease.id);
  });
});

describe("pilot lease authentication and SQL write races", () => {
  it("uses the authenticated session as device boundary and revalidates issue/renew sessions", async () => {
    const fixture = makeFixture();
    const sessionB = fixture.addSession("u1", SESSION_HASH_B, CSRF_B);
    const body = requestFor("audio", "req-auth");
    const first = await issue(fixture.d1, fixture.authA, body, buildFactory(body));
    const lease = (first as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;

    await expectPilotError(
      () => renew(fixture.d1, sessionB, lease),
      403,
      "lease_invalid",
    );
    await stop(fixture.d1, sessionB, lease);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);

    const crossSessionReplace = requestFor("video", "req-cross-replace", {
      replaces: { id: lease.id, generation: lease.generation },
    });
    await expectPilotError(
      () => issue(fixture.d1, sessionB, crossSessionReplace, buildFactory(crossSessionReplace)),
      403,
      "lease_invalid",
    );

    fixture.sqlite.prepare("DELETE FROM sessions WHERE token_hash = ?").run(SESSION_HASH_A);
    await expectPilotError(
      () => renew(fixture.d1, fixture.authA, lease),
      401,
      "auth_required",
    );
    await expectPilotError(
      () => issue(fixture.d1, fixture.authA, requestFor("audio", "req-after-revoke"), buildFactory(body)),
      401,
      "auth_required",
    );

    const afterRevoke = requestFor("video", "req-after-revoke-b");
    const replanned = await issue(fixture.d1, sessionB, afterRevoke, buildFactory(afterRevoke));
    expect(replanned.kind).toBe("web-direct");
    expect((replanned as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease.id).not.toBe(lease.id);
  });

  it("atomically rejects issue if the session is revoked, expired, or disabled after pre-check", async () => {
    for (const mutation of ["revoke", "expire", "disable"] as const) {
      const fixture = makeFixture();
      let fired = false;
      fixture.hooks.afterFirst = (sql) => {
        if (fired || !/FROM sessions s/.test(sql)) return;
        fired = true;
        if (mutation === "revoke") {
          fixture.sqlite.prepare("DELETE FROM sessions WHERE token_hash = ?").run(SESSION_HASH_A);
        } else if (mutation === "expire") {
          fixture.sqlite
            .prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
            .run(NOW, SESSION_HASH_A);
        } else {
          fixture.sqlite.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run("u1");
        }
      };
      const body = requestFor("audio", `req-race-${mutation}`);
      await expectPilotError(
        () => issue(fixture.d1, fixture.authA, body, buildFactory(body)),
        401,
        "auth_required",
      );
      expect(fired, mutation).toBe(true);
      expect(count(fixture.sqlite, "pilot_leases"), mutation).toBe(0);
      expect(count(fixture.sqlite, "pilot_lease_requests"), mutation).toBe(0);
    }

    const unsupportedFixture = makeFixture();
    let fired = false;
    unsupportedFixture.hooks.afterFirst = (sql) => {
      if (fired || !/FROM sessions s/.test(sql)) return;
      fired = true;
      unsupportedFixture.sqlite
        .prepare("DELETE FROM sessions WHERE token_hash = ?")
        .run(SESSION_HASH_A);
    };
    const unsupportedBody = requestFor("audio", "req-unsupported-race", {
      device: {
        version: 1,
        platform: "web",
        engine: "mse",
        formats: ["progressive"],
        codecs: [],
        capabilities: ["anonymous-cors"],
      },
    });
    await expectPilotError(
      () =>
        issue(
          unsupportedFixture.d1,
          unsupportedFixture.authA,
          unsupportedBody,
          buildFactory(unsupportedBody),
        ),
      401,
      "auth_required",
    );
    expect(fired).toBe(true);
    expect(count(unsupportedFixture.sqlite, "pilot_lease_requests")).toBe(0);
  });

  it("atomically rejects renewal and replacement if session ownership or validity changes after pre-check", async () => {
    for (const mutation of ["revoke", "expire", "disable", "reassign"] as const) {
      const fixture = makeFixture();
      const body = requestFor("audio", `req-renew-${mutation}`);
      const issued = await issue(fixture.d1, fixture.authA, body, buildFactory(body));
      const lease = (issued as Extract<PlaybackPlanV2, { kind: "web-direct" }>).lease;
      let fired = false;
      fixture.hooks.afterFirst = (sql) => {
        if (fired || !/FROM sessions s/.test(sql)) return;
        fired = true;
        if (mutation === "revoke") {
          fixture.sqlite.prepare("DELETE FROM sessions WHERE token_hash = ?").run(SESSION_HASH_A);
        } else if (mutation === "expire") {
          fixture.sqlite
            .prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
            .run(NOW, SESSION_HASH_A);
        } else if (mutation === "disable") {
          fixture.sqlite.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run("u1");
        } else {
          fixture.sqlite
            .prepare("UPDATE sessions SET user_id = ? WHERE token_hash = ?")
            .run("u2", SESSION_HASH_A);
        }
      };

      vi.setSystemTime(NOW + 10_000);
      await expectPilotError(
        () => renew(fixture.d1, fixture.authA, lease),
        401,
        "auth_required",
      );
      expect(fired, mutation).toBe(true);
      const stored = fixture.sqlite
        .prepare("SELECT id, generation, expires_at, renew_after FROM pilot_leases WHERE user_id = ?")
        .get("u1") as { id: string; generation: number; expires_at: number; renew_after: number };
      expect(stored).toEqual({
        id: lease.id,
        generation: lease.generation,
        expires_at: lease.expiresAt,
        renew_after: lease.renewAfter,
      });
    }
  });

  it("serializes concurrent SQLite/D1 operations across two wrappers and never exceeds one lease", async () => {
    const fixture = makeFixture();
    const sessionB = fixture.addSession("u1", SESSION_HASH_B, CSRF_B);
    const d1A = fixture.makeD1();
    const d1B = fixture.makeD1();
    const bodyA = requestFor("audio", "req-concurrent-a");
    const bodyB = requestFor("audio", "req-concurrent-b");

    const results = await Promise.allSettled([
      issue(d1A, fixture.authA, bodyA, buildFactory(bodyA)),
      issue(d1B, sessionB, bodyB, buildFactory(bodyB)),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 429,
      code: "concurrency_limit",
    });
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);
    const winnerSession = results[0].status === "fulfilled" ? fixture.authA : sessionB;
    const loserSession = results[0].status === "fulfilled" ? sessionB : fixture.authA;
    const loserDb = results[0].status === "fulfilled" ? d1B : d1A;

    const current = fixture.sqlite
      .prepare("SELECT id, generation, session_hash FROM pilot_leases WHERE user_id = ?")
      .get("u1") as { id: string; generation: number; session_hash: string };
    expect(current.session_hash).toBe(winnerSession.sessionHash);

    const crossSessionReplace = requestFor("video", "req-race-cross-session", {
      replaces: { id: current.id, generation: current.generation },
    });
    await expectPilotError(
      () => issue(loserDb, loserSession, crossSessionReplace, buildFactory(crossSessionReplace)),
      403,
      "lease_invalid",
    );

    const replaceA = requestFor("video", "req-race-replace-a", {
      replaces: { id: current.id, generation: current.generation },
    });
    const replaceB = requestFor("video", "req-race-replace-b", {
      replaces: { id: current.id, generation: current.generation },
    });
    const replaceResults = await Promise.allSettled([
      issue(d1A, winnerSession, replaceA, buildFactory(replaceA)),
      issue(d1B, winnerSession, replaceB, buildFactory(replaceB)),
    ]);
    expect(replaceResults.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failedReplace = replaceResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(failedReplace?.reason).toMatchObject({ status: 409, code: "lease_conflict" });
    const afterRace = fixture.sqlite
      .prepare("SELECT id, generation FROM pilot_leases WHERE user_id = ?")
      .get("u1") as { id: string; generation: number };
    expect(afterRace).toEqual({ id: current.id, generation: current.generation + 1 });
    expect(count(fixture.sqlite, "pilot_lease_requests")).toBe(2);
  });
});
