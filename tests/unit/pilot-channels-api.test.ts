import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import {
  PILOT_CATALOG,
  PILOT_CHANNELS,
  getPilotEntry,
  parsePilotChannels,
  type PilotCatalogEntry,
} from "../../src/worker/lib/pilot-catalog";
import type { CreatePlanV2, LeaseV2 } from "../../src/worker/lib/playback-v2";
import { createPilotHandler } from "../../src/worker/routes/playback-v2";
// @ts-expect-error The local executable helper intentionally has no declaration file.
import { pilotConfigFromEnv } from "../../scripts/direct-pilot/server.mjs";

const NOW = 1_900_000_000_000;
const SESSION_TTL_MS = 60 * 60 * 1000;
const SITE_ORIGIN = "https://mytv.test";
const MEDIA_ORIGIN = "https://media.pilot.test";
const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";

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

interface TestSession {
  token: string;
  csrf: string;
  userId: string;
}

interface Fixture {
  sqlite: DatabaseSync;
  env: Env;
  ownerA: TestSession;
  ownerB: TestSession;
  otherUser: TestSession;
}

function addUser(sqlite: DatabaseSync, id: string) {
  sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'hash', 'user', 0, ?, ?)`,
    )
    .run(id, `user_${id}`, NOW - 1_000, NOW - 1_000);
}

function addSession(sqlite: DatabaseSync, userId: string, token: string, csrf: string): TestSession {
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, 'vitest', '127.0.0.1')`,
    )
    .run(hash, userId, csrf, NOW - 1_000, NOW + SESSION_TTL_MS);
  return { token, csrf, userId };
}

function makeFixture(): Fixture {
  const sqlite = new DatabaseSync(":memory:");
  openDatabases.push(sqlite);
  sqlite.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  sqlite.exec(readFileSync("scripts/direct-pilot/leases.sql", "utf8"));
  addUser(sqlite, "owner");
  addUser(sqlite, "other");
  return {
    sqlite,
    env: { DB: new SqliteD1(sqlite) as unknown as D1Database, ASSETS: {} as Fetcher },
    ownerA: addSession(sqlite, "owner", "owner-token-a", "owner-csrf-a"),
    ownerB: addSession(sqlite, "owner", "owner-token-b", "owner-csrf-b"),
    otherUser: addSession(sqlite, "other", "other-token", "other-csrf"),
  };
}

function requestBody(
  itemId: string,
  requestId: string,
  options: {
    scope?: "general" | "private";
    replaces?: { id: string; generation: number };
    extra?: Record<string, unknown>;
  } = {},
): CreatePlanV2 {
  const entry = getPilotEntry(itemId);
  const engine = entry?.engine ?? "mse";
  return {
    version: 2,
    mediaPolicy: "strict-direct",
    requestId,
    media: { providerId: "pilot", providerRevision: "r1", itemId, scope: options.scope ?? "general" },
    device:
      engine === "html-media"
        ? {
            version: 1,
            platform: "web",
            engine: "html-media",
            formats: ["progressive"],
            codecs: ["pcm"],
            capabilities: ["anonymous-cors"],
          }
        : {
            version: 1,
            platform: "web",
            engine: "mse",
            formats: ["hls"],
            codecs: ["avc1.42e01e", "mp4a.40.2"],
            capabilities: ["anonymous-cors"],
          },
    ...(options.replaces ? { replaces: options.replaces } : {}),
    ...(options.extra ?? {}),
  } as CreatePlanV2;
}

type Handler = ReturnType<typeof createPilotHandler>;

async function call(
  handler: Handler,
  env: Env,
  path: string,
  body: unknown,
  session: TestSession,
): Promise<{ response: Response; payload: Record<string, any> }> {
  const request = new Request(`${SITE_ORIGIN}${path}`, {
    method: "POST",
    headers: {
      cookie: `mytv_session=${session.token}`,
      "x-csrf-token": session.csrf,
      "content-type": "application/json",
      origin: SITE_ORIGIN,
    },
    body: JSON.stringify(body),
  });
  const response = await handler(request, env);
  return { response, payload: (await response.json()) as Record<string, any> };
}

function leaseRows(sqlite: DatabaseSync): Array<{
  id: string;
  user_id: string;
  session_hash: string;
  generation: number;
  item_id: string;
  engine: string;
  format: string;
}> {
  return sqlite
    .prepare(
      `SELECT id, user_id, session_hash, generation, item_id, engine, format
         FROM pilot_leases
        ORDER BY id`,
    )
    .all() as Array<{
    id: string;
    user_id: string;
    session_hash: string;
    generation: number;
    item_id: string;
    engine: string;
    format: string;
  }>;
}

function leaseRef(lease: Pick<LeaseV2, "id" | "generation">) {
  return { version: 2, lease: { id: lease.id, generation: lease.generation } };
}

function expectDisabled(result: { response: Response; payload: Record<string, any> }) {
  expect(result.response.status).toBe(403);
  expect(result.response.headers.get("cache-control")).toBe("no-store");
  expect(result.payload).toMatchObject({ version: 2, error: { code: "provider_disabled" } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  for (const database of openDatabases.splice(0)) database.close();
});

describe("pilot channel registry and local configuration", () => {
  it("registers the original and four channel pairs with exact fixed targets", () => {
    const expected: Array<[string, PilotCatalogEntry["channel"], string, string, string]> = [
      ["audio", null, "/tone.wav", "html-media", "progressive"],
      ["video", null, "/master.m3u8", "mse", "hls"],
      ...PILOT_CHANNELS.flatMap((channel) => {
        const audio = channel === "music" || channel === "radio";
        const extension = audio ? "wav" : "m3u8";
        const engine = audio ? "html-media" : "mse";
        const format = audio ? "progressive" : "hls";
        return [1, 2].map((index) => {
          const itemId = `${channel}-${index}`;
          return [itemId, channel, `/${itemId}.${extension}`, engine, format] as [
            string,
            PilotCatalogEntry["channel"],
            string,
            string,
            string,
          ];
        });
      }),
    ];
    expect(PILOT_CATALOG).toHaveLength(10);
    for (const [itemId, channel, path, engine, format] of expected) {
      expect(getPilotEntry(itemId), itemId).toMatchObject({ itemId, channel, path, engine, format });
    }
    expect(parsePilotChannels(" live, radio, private, unknown, live ")).toEqual(["live", "radio"]);
  });

  it("only enables the second server slot for an exact local environment value", () => {
    expect(pilotConfigFromEnv({})).toEqual({ enabledChannels: [], maxConcurrent: 1 });
    expect(
      pilotConfigFromEnv({
        MYTV_PILOT_CHANNELS: " live, music, unknown ",
        MYTV_PILOT_MAX_CONCURRENT: "2",
      }),
    ).toEqual({ enabledChannels: ["live", "music", "unknown"], maxConcurrent: 2 });
    expect(pilotConfigFromEnv({ MYTV_PILOT_MAX_CONCURRENT: "true" })).toEqual({
      enabledChannels: [],
      maxConcurrent: 1,
    });
  });
});

describe("pilot channel API controls", () => {
  it("keeps audio/video available while all new channels default off", async () => {
    const fixture = makeFixture();
    const handler = createPilotHandler(MEDIA_ORIGIN);

    for (const [itemId, expectedPath] of [
      ["audio", "/tone.wav"],
      ["video", "/master.m3u8"],
    ] as const) {
      const issued = await call(
        handler,
        fixture.env,
        PLANS_PATH,
        requestBody(itemId, `legacy-${itemId}`),
        fixture.ownerA,
      );
      expect(issued.response.status).toBe(200);
      expect(issued.payload.target.url).toBe(`${MEDIA_ORIGIN}${expectedPath}`);
      const stopped = await call(
        handler,
        fixture.env,
        STOP_PATH,
        leaseRef(issued.payload.lease),
        fixture.ownerA,
      );
      expect(stopped.response.status).toBe(200);
    }

    for (const entry of PILOT_CATALOG.filter((candidate) => candidate.channel !== null)) {
      const denied = await call(
        handler,
        fixture.env,
        PLANS_PATH,
        requestBody(entry.itemId, `off-${entry.itemId}`),
        fixture.ownerA,
      );
      expectDisabled(denied);
    }
    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
  });

  it("opens each channel independently and still denies private or unknown items", async () => {
    for (const channel of PILOT_CHANNELS) {
      const fixture = makeFixture();
      const handler = createPilotHandler(MEDIA_ORIGIN, [channel, "private", "unknown"]);
      const items = PILOT_CATALOG.filter((entry) => entry.channel === channel);
      expect(items).toHaveLength(2);

      for (const entry of items) {
        const issued = await call(
          handler,
          fixture.env,
          PLANS_PATH,
          requestBody(entry.itemId, `on-${channel}-${entry.itemId}`),
          fixture.ownerA,
        );
        expect(issued.response.status, entry.itemId).toBe(200);
        expect(issued.payload.target).toMatchObject({
          url: `${MEDIA_ORIGIN}${entry.path}`,
          engine: entry.engine,
          format: entry.format,
          mediaOrigins: [MEDIA_ORIGIN],
        });
        const stopped = await call(
          handler,
          fixture.env,
          STOP_PATH,
          leaseRef(issued.payload.lease),
          fixture.ownerA,
        );
        expect(stopped.response.status).toBe(200);
      }

      const disabledChannel = PILOT_CHANNELS.find((candidate) => candidate !== channel)!;
      const disabledItem = PILOT_CATALOG.find((entry) => entry.channel === disabledChannel)!;
      expectDisabled(
        await call(
          handler,
          fixture.env,
          PLANS_PATH,
          requestBody(disabledItem.itemId, `off-${channel}-${disabledItem.itemId}`),
          fixture.ownerA,
        ),
      );
    }

    const fixture = makeFixture();
    const handler = createPilotHandler(MEDIA_ORIGIN, [...PILOT_CHANNELS]);
    for (const [itemId, scope] of [
      ["music-1", "private"],
      ["music-3", "general"],
      ["private-1", "general"],
    ] as const) {
      const denied = await call(
        handler,
        fixture.env,
        PLANS_PATH,
        requestBody(itemId, `deny-${itemId}`, { scope }),
        fixture.ownerA,
      );
      expect(denied.response.status).toBe(404);
      expect(denied.payload.error.code).toBe("media_not_found");
    }
    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
  });

  it("refuses issuance, renewal and replay after a channel closes, while stop remains allowed", async () => {
    const fixture = makeFixture();
    const enabled = createPilotHandler(MEDIA_ORIGIN, ["music"]);
    const body = requestBody("music-1", "music-replay");
    const first = await call(enabled, fixture.env, PLANS_PATH, body, fixture.ownerA);
    expect(first.response.status).toBe(200);
    const replay = await call(enabled, fixture.env, PLANS_PATH, body, fixture.ownerA);
    expect(replay.response.status).toBe(200);
    expect(replay.payload).toEqual(first.payload);
    const lease: LeaseV2 = first.payload.lease;
    const storedBefore = fixture.sqlite
      .prepare("SELECT expires_at, renew_after FROM pilot_leases WHERE id = ?")
      .get(lease.id);

    const closed = createPilotHandler(MEDIA_ORIGIN);
    expectDisabled(await call(closed, fixture.env, PLANS_PATH, body, fixture.ownerA));
    expectDisabled(
      await call(
        closed,
        fixture.env,
        RENEW_PATH,
        { version: 2, lease: { id: lease.id, generation: lease.generation } },
        fixture.ownerA,
      ),
    );
    const radioOnly = createPilotHandler(MEDIA_ORIGIN, ["radio"]);
    expectDisabled(
      await call(
        radioOnly,
        fixture.env,
        RENEW_PATH,
        { version: 2, lease: { id: lease.id, generation: lease.generation } },
        fixture.ownerA,
      ),
    );
    expect(
      fixture.sqlite.prepare("SELECT expires_at, renew_after FROM pilot_leases WHERE id = ?").get(lease.id),
    ).toEqual(storedBefore);

    const stopped = await call(
      closed,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease.id, generation: lease.generation } },
      fixture.ownerA,
    );
    expect(stopped.response.status).toBe(200);
    expect(stopped.payload).toEqual({ version: 2, ok: true });
    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
    const stoppedAgain = await call(
      closed,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease.id, generation: lease.generation } },
      fixture.ownerA,
    );
    expect(stoppedAgain.response.status).toBe(200);

    const afterStop = await call(enabled, fixture.env, PLANS_PATH, body, fixture.ownerA);
    expect(afterStop.response.status).toBe(409);
    expect(afterStop.payload.error.code).toBe("request_replay_unavailable");
  });

  it("rejects cross-session renewal, stop and replacement without touching the owner lease", async () => {
    const fixture = makeFixture();
    const handler = createPilotHandler(MEDIA_ORIGIN, ["music", "radio"]);
    const ownerBody = requestBody("music-1", "owner-lease");
    const ownerPlan = await call(handler, fixture.env, PLANS_PATH, ownerBody, fixture.ownerA);
    expect(ownerPlan.response.status).toBe(200);
    const lease: LeaseV2 = ownerPlan.payload.lease;

    const renewOther = await call(
      handler,
      fixture.env,
      RENEW_PATH,
      { version: 2, lease: { id: lease.id, generation: lease.generation } },
      fixture.ownerB,
    );
    expect(renewOther.response.status).toBe(403);
    expect(renewOther.payload.error.code).toBe("lease_invalid");

    const stopOther = await call(
      handler,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease.id, generation: lease.generation } },
      fixture.ownerB,
    );
    expect(stopOther.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite)).toHaveLength(1);

    const replaceOther = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("radio-1", "cross-replace", {
        replaces: { id: lease.id, generation: lease.generation },
      }),
      fixture.ownerB,
    );
    expect(replaceOther.response.status).toBe(403);
    expect(replaceOther.payload.error.code).toBe("lease_invalid");

    const renewOwner = await call(
      handler,
      fixture.env,
      RENEW_PATH,
      { version: 2, lease: { id: lease.id, generation: lease.generation } },
      fixture.ownerA,
    );
    expect(renewOwner.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite)).toEqual([
      expect.objectContaining({ id: lease.id, item_id: "music-1", generation: 1 }),
    ]);
  });

  it("replaces generations on the same lease id and enforces the newly bound channel", async () => {
    const fixture = makeFixture();
    const handler = createPilotHandler(MEDIA_ORIGIN, ["live", "vod"]);
    const live = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("live-1", "live-gen-1"),
      fixture.ownerA,
    );
    expect(live.response.status).toBe(200);
    const lease1: LeaseV2 = live.payload.lease;
    expect(live.payload.target.url).toBe(`${MEDIA_ORIGIN}/live-1.m3u8`);

    const replaced = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("vod-1", "vod-gen-2", {
        replaces: { id: lease1.id, generation: lease1.generation },
      }),
      fixture.ownerA,
    );
    expect(replaced.response.status).toBe(200);
    expect(replaced.payload.lease).toMatchObject({ id: lease1.id, generation: 2 });
    expect(replaced.payload.target.url).toBe(`${MEDIA_ORIGIN}/vod-1.m3u8`);
    expect(leaseRows(fixture.sqlite)).toEqual([
      expect.objectContaining({ id: lease1.id, generation: 2, item_id: "vod-1" }),
    ]);

    const staleRenew = await call(
      handler,
      fixture.env,
      RENEW_PATH,
      { version: 2, lease: { id: lease1.id, generation: 1 } },
      fixture.ownerA,
    );
    expect(staleRenew.response.status).toBe(409);
    expect(staleRenew.payload.error.code).toBe("lease_conflict");

    const staleStop = await call(
      handler,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease1.id, generation: 1 } },
      fixture.ownerA,
    );
    expect(staleStop.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite)).toHaveLength(1);

    const vodOnly = createPilotHandler(MEDIA_ORIGIN, ["vod"]);
    expectDisabled(
      await call(
        vodOnly,
        fixture.env,
        PLANS_PATH,
        requestBody("live-2", "replace-to-disabled", {
          replaces: { id: lease1.id, generation: 2 },
        }),
        fixture.ownerA,
      ),
    );
    expect(leaseRows(fixture.sqlite)).toEqual([
      expect.objectContaining({ id: lease1.id, generation: 2, item_id: "vod-1" }),
    ]);

    const closed = createPilotHandler(MEDIA_ORIGIN);
    expectDisabled(
      await call(
        closed,
        fixture.env,
        RENEW_PATH,
        { version: 2, lease: { id: lease1.id, generation: 2 } },
        fixture.ownerA,
      ),
    );
    const stopped = await call(
      closed,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease1.id, generation: 2 } },
      fixture.ownerA,
    );
    expect(stopped.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
  });
});

describe("pilot lease slots", () => {
  it("keeps the default one-slot quota and reclaims expired leases", async () => {
    const fixture = makeFixture();
    const handler = createPilotHandler(MEDIA_ORIGIN, ["music"]);

    const first = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-1", "slot-first"),
      fixture.ownerA,
    );
    expect(first.response.status).toBe(200);
    const second = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-2", "slot-second"),
      fixture.ownerA,
    );
    expect(second.response.status).toBe(429);
    expect(second.payload.error.code).toBe("concurrency_limit");

    await call(
      handler,
      fixture.env,
      STOP_PATH,
      leaseRef(first.payload.lease),
      fixture.ownerA,
    );
    const afterStop = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-2", "slot-after-stop"),
      fixture.ownerA,
    );
    expect(afterStop.response.status).toBe(200);
    const expiredLease: LeaseV2 = afterStop.payload.lease;
    expect(leaseRows(fixture.sqlite)).toHaveLength(1);

    vi.setSystemTime(expiredLease.expiresAt);
    const afterExpiry = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-1", "slot-after-expiry"),
      fixture.ownerA,
    );
    expect(afterExpiry.response.status).toBe(200);
    const rows = leaseRows(fixture.sqlite);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(expiredLease.id);
    expect(rows[0].id).toBe(afterExpiry.payload.lease.id);
  });

  it("opens a second server slot, rejects a third, and releases leases independently", async () => {
    const fixture = makeFixture();
    const handler = createPilotHandler(MEDIA_ORIGIN, ["music", "radio"], 2);

    const first = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-1", "dual-first"),
      fixture.ownerA,
    );
    const second = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("radio-1", "dual-second"),
      fixture.ownerA,
    );
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    const lease1: LeaseV2 = first.payload.lease;
    const lease2: LeaseV2 = second.payload.lease;
    expect(lease1.id).not.toBe(lease2.id);
    expect(leaseRows(fixture.sqlite)).toHaveLength(2);

    const replayFirst = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-1", "dual-first"),
      fixture.ownerA,
    );
    expect(replayFirst.response.status).toBe(200);
    expect(replayFirst.payload).toEqual(first.payload);
    const requestConflict = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("radio-1", "dual-first"),
      fixture.ownerA,
    );
    expect(requestConflict.response.status).toBe(409);
    expect(requestConflict.payload.error.code).toBe("request_conflict");

    const third = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-2", "dual-third"),
      fixture.ownerA,
    );
    expect(third.response.status).toBe(429);
    expect(third.payload.error.code).toBe("concurrency_limit");
    expect(leaseRows(fixture.sqlite)).toHaveLength(2);

    const clientLimit = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-2", "dual-client-limit", { extra: { maxConcurrent: 2 } }),
      fixture.ownerA,
    );
    expect(clientLimit.response.status).toBe(400);
    expect(clientLimit.payload.error.code).toBe("invalid_request");
    expect(leaseRows(fixture.sqlite)).toHaveLength(2);

    const stopFirst = await call(
      handler,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease1.id, generation: lease1.generation } },
      fixture.ownerA,
    );
    expect(stopFirst.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite).map((row) => row.id)).toEqual([lease2.id]);

    const renewSecond = await call(
      handler,
      fixture.env,
      RENEW_PATH,
      { version: 2, lease: { id: lease2.id, generation: lease2.generation } },
      fixture.ownerA,
    );
    expect(renewSecond.response.status).toBe(200);
    expect(renewSecond.payload.lease.id).toBe(lease2.id);

    const replacement = await call(
      handler,
      fixture.env,
      PLANS_PATH,
      requestBody("music-2", "dual-after-release"),
      fixture.ownerA,
    );
    expect(replacement.response.status).toBe(200);
    const lease3: LeaseV2 = replacement.payload.lease;
    expect(leaseRows(fixture.sqlite).map((row) => row.id).sort()).toEqual([lease2.id, lease3.id].sort());

    const stopSecond = await call(
      handler,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease2.id, generation: lease2.generation } },
      fixture.ownerA,
    );
    expect(stopSecond.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite).map((row) => row.id)).toEqual([lease3.id]);
    const renewThird = await call(
      handler,
      fixture.env,
      RENEW_PATH,
      { version: 2, lease: { id: lease3.id, generation: lease3.generation } },
      fixture.ownerA,
    );
    expect(renewThird.response.status).toBe(200);

    const stopThird = await call(
      handler,
      fixture.env,
      STOP_PATH,
      { version: 2, lease: { id: lease3.id, generation: lease3.generation } },
      fixture.ownerA,
    );
    expect(stopThird.response.status).toBe(200);
    expect(leaseRows(fixture.sqlite)).toHaveLength(0);
  });

  it("keeps the two-slot quota atomic across independent D1 wrappers", async () => {
    const fixture = makeFixture();
    const primaryKeys = (fixture.sqlite.prepare("PRAGMA table_info(pilot_leases)").all() as Array<{
      name: string;
      pk: number;
    }>)
      .filter((column) => Number(column.pk) > 0)
      .map((column) => column.name);
    expect(primaryKeys).toEqual(["id"]);

    const calls = ["music-1", "radio-1", "music-2"].map((itemId, index) => {
      const handler = createPilotHandler(MEDIA_ORIGIN, ["music", "radio"], 2);
      const env = {
        DB: new SqliteD1(fixture.sqlite) as unknown as D1Database,
        ASSETS: {} as Fetcher,
      } as Env;
      return call(
        handler,
        env,
        PLANS_PATH,
        requestBody(itemId, `dual-race-${index}`),
        fixture.ownerA,
      );
    });
    const results = await Promise.all(calls);
    expect(results.map((result) => result.response.status).sort()).toEqual([200, 200, 429]);
    expect(results.find((result) => result.response.status === 429)?.payload.error.code).toBe(
      "concurrency_limit",
    );
    expect(leaseRows(fixture.sqlite)).toHaveLength(2);
  });
});
