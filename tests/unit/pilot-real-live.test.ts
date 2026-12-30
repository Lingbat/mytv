import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { DEFAULT_SOURCE_M3U } from "../../src/data/default-source";
import {
  PILOT_REAL_LIVE_ITEM_IDS,
  PILOT_REAL_LIVE_PINS,
  parsePilotRealLiveItemId,
  resolvePilotRealLiveEntry,
  validatePilotRealLiveConfig,
} from "../../src/worker/lib/pilot-real-live";
import {
  validatePlaybackPlanV2,
  type CreatePlanV2,
  type PlaybackPlanV2,
} from "../../src/worker/lib/playback-v2";
import { createPilotHandler } from "../../src/worker/routes/playback-v2";
// @ts-expect-error The local executable helper intentionally has no declaration file.
import { forwardedRequestUrl, pilotConfigFromEnv } from "../../scripts/direct-pilot/server.mjs";

const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";
const SITE_ORIGIN = "https://mytv.test";
const SYNTHETIC_MEDIA_ORIGIN = "https://media.pilot.test";
const REAL_PLACEHOLDER_ORIGIN = "http://127.0.0.1:9";
const SESSION_TTL_MS = 60 * 60 * 1000;
const SESSION_TOKEN = "real-live-session-token";
const CSRF_TOKEN = "real-live-csrf-token";
const SESSION_HASH = createHash("sha256").update(SESSION_TOKEN, "utf8").digest("hex");

const openDatabases: DatabaseSync[] = [];

class SqliteD1 {
  constructor(readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(): Promise<T | null> => {
        await Promise.resolve();
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        return (row ?? null) as T | null;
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
  env: Env;
}

function makeFixture(): Fixture {
  const sqlite = new DatabaseSync(":memory:");
  openDatabases.push(sqlite);
  sqlite.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  sqlite.exec(readFileSync("scripts/direct-pilot/leases.sql", "utf8"));
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'hash', 'user', 0, ?, ?)`,
    )
    .run("owner", "owner", now - 1_000, now - 1_000);
  sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, 'vitest', '127.0.0.1')`,
    )
    .run(SESSION_HASH, "owner", CSRF_TOKEN, now - 1_000, expiresAt);
  return {
    sqlite,
    env: { DB: new SqliteD1(sqlite) as unknown as D1Database, ASSETS: {} as Fetcher },
  };
}

function requestBody(
  itemId: string,
  requestId: string,
  overrides: Partial<CreatePlanV2> = {},
): CreatePlanV2 {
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
    ...overrides,
  };
}

type Handler = ReturnType<typeof createPilotHandler>;

async function call(
  handler: Handler,
  env: Env,
  path: string,
  body: unknown,
): Promise<{ response: Response; payload: Record<string, any> }> {
  const request = new Request(`${SITE_ORIGIN}${path}`, {
    method: "POST",
    headers: {
      origin: SITE_ORIGIN,
      cookie: `mytv_session=${SESSION_TOKEN}`,
      "x-csrf-token": CSRF_TOKEN,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const response = await handler(request, env);
  return { response, payload: (await response.json()) as Record<string, any> };
}

function leaseRows(sqlite: DatabaseSync): Array<Record<string, unknown>> {
  return sqlite
    .prepare("SELECT id, item_id, engine, format, generation FROM pilot_leases ORDER BY created_at, rowid")
    .all() as Array<Record<string, unknown>>;
}

function requestRows(sqlite: DatabaseSync): Array<Record<string, unknown>> {
  return sqlite
    .prepare("SELECT request_id, lease_id, generation FROM pilot_lease_requests ORDER BY created_at, rowid")
    .all() as Array<Record<string, unknown>>;
}

function realHandler(itemId: string): Handler {
  return createPilotHandler(REAL_PLACEHOLDER_ORIGIN, ["live"], 1, { realLive: itemId });
}

afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("pre-registered real live source pins", () => {
  it("keeps only the five approved real_live keys and stores digests rather than addresses", () => {
    expect(PILOT_REAL_LIVE_ITEM_IDS).toEqual([
      "cgtn",
      "cgtn_documentary",
      "zhejiang_tv",
      "zhejiang_intl",
      "zhijiang_doc",
    ]);
    const python = readFileSync("scripts/direct-pilot/real_live.py", "utf8");
    const registeredKeys = [...python.matchAll(/RegisteredChannel\("([^"]+)"/g)].map((match) => match[1]);
    expect(registeredKeys.slice(0, 5)).toEqual(PILOT_REAL_LIVE_ITEM_IDS);
    expect(parsePilotRealLiveItemId("sansha_tv")).toBeNull();
    expect(parsePilotRealLiveItemId("audio")).toBeNull();
    expect(parsePilotRealLiveItemId(" cgtn ")).toBeNull();

    const source = readFileSync("src/worker/lib/pilot-real-live.ts", "utf8");
    expect(source).not.toMatch(/https:\/\/[A-Za-z0-9[]/);
    expect(PILOT_REAL_LIVE_PINS.every((pin) => pin.providerRevision === "r1")).toBe(true);
  });

  it("derives each approved target from the pinned source and verifies its r1 SHA-256", async () => {
    for (const pin of PILOT_REAL_LIVE_PINS) {
      const resolved = await resolvePilotRealLiveEntry(pin.itemId);
      expect(resolved.ok, pin.itemId).toBe(true);
      if (!resolved.ok) continue;
      expect(resolved.entry).toMatchObject({
        source: "real-live",
        providerId: "pilot",
        providerRevision: "r1",
        scope: "general",
        itemId: pin.itemId,
        channel: "live",
        engine: "mse",
        format: "hls",
      });
      const parsed = new URL(resolved.entry.url);
      expect(parsed.protocol).toBe("https:");
      expect(parsed.username).toBe("");
      expect(parsed.password).toBe("");
      expect(parsed.search).toBe("");
      expect(parsed.hash).toBe("");
      expect(parsed.origin).toBe(resolved.entry.mediaOrigin);
      expect(createHash("sha256").update(resolved.entry.url).digest("hex")).toBe(pin.sha256);
    }
  });

  it("rejects unknown items, non-r1 revisions, and source changes without returning an address", async () => {
    for (const itemId of ["sansha_tv", "live-1", "audio", "private-live", ""]) {
      expect(await resolvePilotRealLiveEntry(itemId)).toEqual({ ok: false, reason: "unknown_item" });
    }
    expect(await resolvePilotRealLiveEntry("cgtn", { revision: "r2" })).toEqual({
      ok: false,
      reason: "revision_mismatch",
    });

    const original = await resolvePilotRealLiveEntry("cgtn");
    expect(original.ok).toBe(true);
    if (!original.ok) return;
    const changedSource = DEFAULT_SOURCE_M3U.replace(original.entry.url, `${original.entry.url}.changed`);
    expect(changedSource).not.toBe(DEFAULT_SOURCE_M3U);
    const changed = await resolvePilotRealLiveEntry("cgtn", { source: changedSource });
    expect(changed).toEqual({ ok: false, reason: "source_changed" });
    expect(JSON.stringify(changed)).not.toContain(original.entry.mediaOrigin);

    expect(await resolvePilotRealLiveEntry("cgtn", { source: "" })).toEqual({
      ok: false,
      reason: "source_unavailable",
    });
  });

  it("validates the strict real-live environment selection and live-only channel switch", async () => {
    expect(await validatePilotRealLiveConfig("cgtn", ["live"])).toEqual({ ok: true, itemId: "cgtn" });
    expect(await validatePilotRealLiveConfig("cgtn", "live")).toEqual({ ok: true, itemId: "cgtn" });
    expect(await validatePilotRealLiveConfig("sansha_tv", ["live"])).toEqual({
      ok: false,
      reason: "invalid_item",
    });
    for (const channels of [[], ["vod"], ["live", "vod"], ["live", "unknown"], "live,music"]) {
      expect(await validatePilotRealLiveConfig("cgtn", channels)).toEqual({
        ok: false,
        reason: "live_channel_required",
      });
    }
  });
});

describe("isolated server mode boundaries", () => {
  it("preserves synthetic config defaults and enables one real live item by environment", () => {
    expect(pilotConfigFromEnv({})).toEqual({ enabledChannels: [], maxConcurrent: 1 });
    expect(
      pilotConfigFromEnv({
        MYTV_PILOT_REAL_LIVE: "cgtn",
        MYTV_PILOT_CHANNELS: "live",
      }),
    ).toEqual({
      enabledChannels: ["live"],
      maxConcurrent: 1,
      realLive: "cgtn",
    });
    expect(
      pilotConfigFromEnv({
        MYTV_PILOT_REAL_LIVE: "cgtn",
        MYTV_PILOT_CHANNELS: "live,vod",
        MYTV_PILOT_MAX_CONCURRENT: "2",
      }),
    ).toEqual({
      enabledChannels: ["live", "vod"],
      maxConcurrent: 2,
      realLive: "cgtn",
    });
  });

  it("allows an HTTP loopback x-pilot-origin only when real mode explicitly opts in", () => {
    const req = {
      url: "/api/v2/playback/plans?ignored=1",
      headers: {
        host: "127.0.0.1:65000",
        origin: "http://127.0.0.1:43123",
        "x-pilot-origin": "http://127.0.0.1:43123",
      },
    };
    expect(() => forwardedRequestUrl(req)).toThrow(/x-pilot-origin/);
    expect(forwardedRequestUrl(req, { allowHttpPilotOrigin: true })).toBe(
      "http://127.0.0.1:43123/api/v2/playback/plans?ignored=1",
    );
    expect(() =>
      forwardedRequestUrl(
        {
          url: "/api/v2/playback/plans",
          headers: { host: "127.0.0.1:65000", "x-pilot-origin": "http://media.example:80" },
        },
        { allowHttpPilotOrigin: true },
      ),
    ).toThrow(/loopback/);
    expect(() =>
      forwardedRequestUrl({
        url: "/api/v2/playback/plans",
        headers: { host: "127.0.0.1:65000", "x-pilot-origin": "https://127.0.0.1:43123/" },
      }),
    ).not.toThrow();
  });
});

describe("real live pilot handler and leases", () => {
  it("issues, replays, renews and stops only the selected fixed mse/hls live item without egress", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("outbound fetch is forbidden in real live pilot tests");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const fixture = makeFixture();
    const handler = realHandler("cgtn");
    const body = requestBody("cgtn", "real-cgtn-1");

    const issued = await call(handler, fixture.env, PLANS_PATH, body);
    expect(issued.response.status).toBe(200);
    expect(issued.response.headers.get("cache-control")).toBe("no-store");
    const plan = validatePlaybackPlanV2(structuredClone(issued.payload), { now: issued.payload.issuedAt }) as Extract<
      PlaybackPlanV2,
      { kind: "web-direct" }
    >;
    expect(plan).toMatchObject({
      version: 2,
      mediaPolicy: "strict-direct",
      providerRevision: "r1",
      kind: "web-direct",
      target: { engine: "mse", format: "hls" },
      lease: { generation: 1 },
    });
    expect(plan.target.mediaOrigins).toHaveLength(1);
    expect(plan.target.mediaOrigins[0]).toBe(new URL(plan.target.url).origin);
    expect(createHash("sha256").update(plan.target.url).digest("hex")).toBe(
      PILOT_REAL_LIVE_PINS[0].sha256,
    );
    expect(JSON.stringify(issued.payload)).not.toContain(SESSION_TOKEN);
    expect(JSON.stringify(issued.payload)).not.toContain(CSRF_TOKEN);
    expect(leaseRows(fixture.sqlite)).toMatchObject([
      { item_id: "cgtn", engine: "mse", format: "hls", generation: 1 },
    ]);
    expect(requestRows(fixture.sqlite)).toHaveLength(1);

    const replay = await call(handler, fixture.env, PLANS_PATH, body);
    expect(replay.response.status).toBe(200);
    expect(replay.payload).toEqual(issued.payload);
    expect(leaseRows(fixture.sqlite)).toHaveLength(1);
    expect(requestRows(fixture.sqlite)).toHaveLength(1);

    const replacementBody = requestBody("cgtn", "real-cgtn-replace", {
      replaces: { id: plan.lease.id, generation: 1 },
    });
    const replacement = await call(handler, fixture.env, PLANS_PATH, replacementBody);
    expect(replacement.response.status).toBe(200);
    const replacementPlan = replacement.payload as Extract<PlaybackPlanV2, { kind: "web-direct" }>;
    expect(replacementPlan.lease).toMatchObject({ id: plan.lease.id, generation: 2 });
    expect(replacementPlan.target.url).toBe(plan.target.url);
    expect(leaseRows(fixture.sqlite)).toMatchObject([
      { id: plan.lease.id, item_id: "cgtn", engine: "mse", format: "hls", generation: 2 },
    ]);
    expect(requestRows(fixture.sqlite)).toHaveLength(2);

    const renewed = await call(handler, fixture.env, RENEW_PATH, {
      version: 2,
      lease: { id: replacementPlan.lease.id, generation: replacementPlan.lease.generation },
    });
    expect(renewed.response.status).toBe(200);
    expect(renewed.payload).toMatchObject({
      version: 2,
      lease: { id: replacementPlan.lease.id, generation: 2 },
    });
    expect(new Set(Object.keys(renewed.payload.lease))).toEqual(
      new Set(["id", "generation", "expiresAt", "renewAfter"]),
    );

    const stopped = await call(handler, fixture.env, STOP_PATH, {
      version: 2,
      lease: { id: replacementPlan.lease.id, generation: replacementPlan.lease.generation },
    });
    expect(stopped.response.status).toBe(200);
    expect(stopped.payload).toEqual({ version: 2, ok: true });
    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects other real entries, synthetic items, wrong revisions/scope and client overrides before issuance", async () => {
    const fixture = makeFixture();
    const handler = realHandler("cgtn");
    const deniedItems = ["audio", "video", "live-1", "zhejiang_tv", "zhejiang_intl", "zhijiang_doc", "sansha_tv", "private-1"];
    for (const itemId of deniedItems) {
      const denied = await call(handler, fixture.env, PLANS_PATH, requestBody(itemId, `deny-${itemId}`));
      expect(denied.response.status, itemId).toBe(404);
      expect(denied.payload.error.code).toBe("media_not_found");
      expect(denied.payload).not.toHaveProperty("target");
      expect(denied.payload).not.toHaveProperty("lease");
    }

    const stale = await call(handler, fixture.env, PLANS_PATH, {
      ...requestBody("cgtn", "stale-r2"),
      media: { providerId: "pilot", providerRevision: "r2", itemId: "cgtn", scope: "general" },
    });
    expect(stale.response.status).toBe(409);
    expect(stale.payload.error.code).toBe("stale_revision");

    const privateScope = await call(handler, fixture.env, PLANS_PATH, {
      ...requestBody("cgtn", "private-scope"),
      media: { providerId: "pilot", providerRevision: "r1", itemId: "cgtn", scope: "private" },
    });
    expect(privateScope.response.status).toBe(404);
    expect(privateScope.payload.error.code).toBe("media_not_found");

    const streamOverride = await call(handler, fixture.env, PLANS_PATH, {
      ...requestBody("cgtn", "stream-override"),
      media: {
        providerId: "pilot",
        providerRevision: "r1",
        itemId: "cgtn",
        streamId: "other",
        scope: "general",
      },
    });
    expect(streamOverride.response.status).toBe(404);
    expect(streamOverride.payload.error.code).toBe("media_not_found");

    const clientUrl = await call(handler, fixture.env, PLANS_PATH, {
      ...requestBody("cgtn", "client-url"),
      url: "https://client.example/live.m3u8",
    });
    expect(clientUrl.response.status).toBe(400);
    expect(clientUrl.payload.error.code).toBe("invalid_request");
    expect(collectText(clientUrl.payload)).not.toContain("client.example");

    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
    expect(requestRows(fixture.sqlite)).toHaveLength(0);
  });

  it("returns an unsupported plan without a URL or lease for a non-mse device", async () => {
    const fixture = makeFixture();
    const handler = realHandler("cgtn");
    const response = await call(handler, fixture.env, PLANS_PATH, {
      ...requestBody("cgtn", "html-device"),
      device: {
        version: 1,
        platform: "web",
        engine: "html-media",
        formats: ["hls"],
        codecs: ["avc1.42e01e", "mp4a.40.2"],
        capabilities: ["anonymous-cors"],
      },
    });
    expect(response.response.status).toBe(200);
    expect(response.payload).toMatchObject({
      version: 2,
      kind: "unsupported",
      reason: "strict_direct_unavailable",
    });
    expect(response.payload).not.toHaveProperty("target");
    expect(response.payload).not.toHaveProperty("lease");
    expect(collectText(response.payload)).not.toContain("https://");
    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
    expect(requestRows(fixture.sqlite)).toHaveLength(1);
  });

  it("rejects cross-source replacement and renewal across real entries and synthetic mode", async () => {
    const fixture = makeFixture();
    const cgtn = realHandler("cgtn");
    const first = await call(cgtn, fixture.env, PLANS_PATH, requestBody("cgtn", "cgtn-base"));
    expect(first.response.status).toBe(200);
    const lease = first.payload.lease;

    const synthetic = createPilotHandler(SYNTHETIC_MEDIA_ORIGIN);
    const syntheticRenew = await call(synthetic, fixture.env, RENEW_PATH, {
      version: 2,
      lease: { id: lease.id, generation: lease.generation },
    });
    expect(syntheticRenew.response.status).toBe(403);
    expect(syntheticRenew.payload.error.code).toBe("lease_invalid");

    const otherReal = realHandler("zhejiang_intl");
    const otherRenew = await call(otherReal, fixture.env, RENEW_PATH, {
      version: 2,
      lease: { id: lease.id, generation: lease.generation },
    });
    expect(otherRenew.response.status).toBe(403);
    expect(otherRenew.payload.error.code).toBe("lease_invalid");

    const crossReplace = await call(otherReal, fixture.env, PLANS_PATH, requestBody("zhejiang_intl", "cross-replace", {
      replaces: { id: lease.id, generation: 1 },
    }));
    expect(crossReplace.response.status).toBe(403);
    expect(crossReplace.payload.error.code).toBe("lease_invalid");
    expect(leaseRows(fixture.sqlite)).toMatchObject([
      { id: lease.id, item_id: "cgtn", engine: "mse", format: "hls", generation: 1 },
    ]);

    const otherReplay = await call(otherReal, fixture.env, PLANS_PATH, requestBody("cgtn", "cgtn-base"));
    expect(otherReplay.response.status).toBe(404);
    expect(otherReplay.payload.error.code).toBe("media_not_found");
  });

  it("rejects replacing a synthetic lease with a real item and replaying a synthetic item in real mode", async () => {
    const fixture = makeFixture();
    const synthetic = createPilotHandler(SYNTHETIC_MEDIA_ORIGIN);
    const audioBody = requestBody("audio", "synthetic-audio", {
      device: {
        version: 1,
        platform: "web",
        engine: "html-media",
        formats: ["progressive"],
        codecs: ["pcm"],
        capabilities: ["anonymous-cors"],
      },
    });
    const audio = await call(synthetic, fixture.env, PLANS_PATH, audioBody);
    expect(audio.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite)).toMatchObject([{ item_id: "audio" }]);

    const cgtn = realHandler("cgtn");
    const replaySynthetic = await call(cgtn, fixture.env, PLANS_PATH, audioBody);
    expect(replaySynthetic.response.status).toBe(404);
    expect(replaySynthetic.payload.error.code).toBe("media_not_found");

    const sameRequestIdConflict = await call(
      cgtn,
      fixture.env,
      PLANS_PATH,
      requestBody("cgtn", "synthetic-audio"),
    );
    expect(sameRequestIdConflict.response.status).toBe(409);
    expect(sameRequestIdConflict.payload.error.code).toBe("request_conflict");

    const crossReplace = await call(cgtn, fixture.env, PLANS_PATH, requestBody("cgtn", "real-replaces-audio", {
      replaces: { id: audio.payload.lease.id, generation: audio.payload.lease.generation },
    }));
    expect(crossReplace.response.status).toBe(403);
    expect(crossReplace.payload.error.code).toBe("lease_invalid");
    expect(leaseRows(fixture.sqlite)).toMatchObject([
      { id: audio.payload.lease.id, item_id: "audio", engine: "html-media", format: "progressive" },
    ]);
  });

  it("enforces real item ids and mse/hls in the local lease schema", () => {
    const fixture = makeFixture();
    const now = Date.now();
    const insert = (id: string, itemId: string, engine: string, format: string) => {
      fixture.sqlite
        .prepare(
          `INSERT INTO pilot_leases (
             user_id, id, session_hash, generation, provider_id, provider_revision, scope,
             item_id, engine, format, request_id, request_fingerprint, plan_id, issued_at,
             created_at, updated_at, expires_at, renew_after, replay_until
           ) VALUES ('owner', ?, ?, 1, 'pilot', 'r1', 'general', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          SESSION_HASH,
          itemId,
          engine,
          format,
          `req-${id}`,
          "f".repeat(64),
          `plan-${id}`,
          now,
          now,
          now,
          now + 120_000,
          now + 60_000,
          now + 120_000,
        );
    };

    expect(() => insert("bad-item", "sansha_tv", "mse", "hls")).toThrow(/CHECK/);
    expect(() => insert("bad-engine", "cgtn", "html-media", "progressive")).toThrow(/CHECK/);
    expect(() => insert("good-real", "cgtn", "mse", "hls")).not.toThrow();
  });
});

function collectText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}
