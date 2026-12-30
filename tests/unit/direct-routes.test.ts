import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const egressMocks = vi.hoisted(() => ({
  guardDirectEgress: vi.fn(),
  readDirectEgressSnapshot: vi.fn(),
  actualGuardDirectEgress: null as ((...args: any[]) => Promise<Response>) | null,
}));

// Keep the real snapshot/reset functions and only wrap guardDirectEgress so
// route tests can both assert guard usage and read real control-plane counts.
vi.mock("../../src/worker/lib/direct-egress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/worker/lib/direct-egress")>();
  egressMocks.actualGuardDirectEgress = actual.guardDirectEgress;
  egressMocks.readDirectEgressSnapshot.mockImplementation(actual.readDirectEgressSnapshot);
  return {
    ...actual,
    guardDirectEgress: egressMocks.guardDirectEgress,
    readDirectEgressSnapshot: egressMocks.readDirectEgressSnapshot,
  };
});

import type { Env } from "../../src/worker/env";
import { DIRECT_MATRIX_FIXED_DENOMINATOR } from "../../src/worker/lib/direct-matrix";
import {
  DIRECT_EGRESS_COOLDOWN_MS,
  DIRECT_EGRESS_FAILURE_THRESHOLD,
  resetDirectEgressState,
} from "../../src/worker/lib/direct-egress";
import type { CreatePlanV2 } from "../../src/worker/lib/playback-v2";
import { directPilotRoutes } from "../../src/worker/routes/direct-pilot";

const SITE_ORIGIN = "https://mytv.test";
const CONFIG_PATH = "/api/admin/pilot-config";
const MATRIX_PATH = "/api/admin/pilot-matrix";
const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";

const ADMIN_TOKEN = "direct-pilot-admin-token";
const USER_TOKEN = "direct-pilot-user-token";
const ADMIN_CSRF = "direct-pilot-admin-csrf";
const USER_CSRF = "direct-pilot-user-csrf";
const SESSION_TTL_MS = 60 * 60 * 1000;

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
      all: async <T>() => {
        await Promise.resolve();
        return {
          results: this.database.prepare(sql).all(...(args as never[])) as T[],
          success: true,
          meta: {},
        };
      },
    };
    return statement;
  }

  async batch() {
    return [];
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function loadSchema(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0019_pilot_leases.sql", "utf8"));
}

function insertIdentity(
  sqlite: DatabaseSync,
  id: string,
  username: string,
  role: "admin" | "user",
  token: string,
  csrf: string,
): void {
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'hash', ?, 0, ?, ?)`,
    )
    .run(id, username, role, now - 1_000, now - 1_000);
  insertSession(sqlite, id, token, csrf);
}

function insertSession(
  sqlite: DatabaseSync,
  userId: string,
  token: string,
  csrf: string,
): void {
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, 'vitest', '127.0.0.1')`,
    )
    .run(hashToken(token), userId, csrf, now - 1_000, now + SESSION_TTL_MS);
}

function makeFixture(): { sqlite: DatabaseSync; env: Env } {
  const sqlite = new DatabaseSync(":memory:");
  openDatabases.push(sqlite);
  loadSchema(sqlite);
  insertIdentity(sqlite, "admin-1", "admin", "admin", ADMIN_TOKEN, ADMIN_CSRF);
  insertIdentity(sqlite, "owner-1", "owner", "user", USER_TOKEN, USER_CSRF);
  return {
    sqlite,
    env: {
      DB: new SqliteD1(sqlite) as unknown as D1Database,
      ASSETS: {} as Fetcher,
    },
  };
}

interface RequestOptions {
  method?: string;
  token?: string | null;
  csrf?: string | null;
  body?: unknown;
  origin?: string;
}

function makeRequest(path: string, options: RequestOptions = {}): Request {
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  if (options.token !== null) headers.cookie = `mytv_session=${options.token ?? USER_TOKEN}`;
  if (method !== "GET" && method !== "HEAD" && options.csrf !== null) {
    headers["x-csrf-token"] = options.csrf ?? USER_CSRF;
  }
  if (method === "POST") headers.origin = options.origin ?? SITE_ORIGIN;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${SITE_ORIGIN}${path}`, { method, headers, body });
}

async function route(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  return directPilotRoutes(request, env, pathname);
}

async function jsonOf(response: Response | null): Promise<Record<string, any>> {
  expect(response).not.toBeNull();
  return (await response!.json()) as Record<string, any>;
}

function realLivePlanBody(requestId: string, itemId: string): CreatePlanV2 {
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

function count(sqlite: DatabaseSync, table: "pilot_leases" | "pilot_lease_requests"): number {
  const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

let fixture: ReturnType<typeof makeFixture>;

beforeEach(() => {
  fixture = makeFixture();
  resetDirectEgressState();
  egressMocks.guardDirectEgress.mockReset();
  egressMocks.readDirectEgressSnapshot.mockClear();
  egressMocks.guardDirectEgress.mockImplementation(
    async (env: Env, operation: "plan" | "renew" | "stop", run: () => Promise<Response>) => {
      const actualGuard = egressMocks.actualGuardDirectEgress;
      if (!actualGuard) throw new Error("actual guardDirectEgress unavailable");
      return actualGuard(env, operation, run);
    },
  );
});

afterEach(() => {
  while (openDatabases.length) openDatabases.pop()!.close();
  vi.restoreAllMocks();
});

describe("direct pilot routes", () => {
  it("defaults closed with 404 config, matrix and signing routes while keeping old paths unhandled", async () => {
    expect((await route(makeRequest(CONFIG_PATH, { token: ADMIN_TOKEN }), fixture.env))?.status).toBe(404);
    expect((await route(makeRequest(CONFIG_PATH, { token: USER_TOKEN }), fixture.env))?.status).toBe(404);
    expect((await route(makeRequest(CONFIG_PATH, { token: null }), fixture.env))?.status).toBe(404);

    expect((await route(makeRequest(MATRIX_PATH, { token: ADMIN_TOKEN }), fixture.env))?.status).toBe(404);
    expect(
      (await route(makeRequest(PLANS_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: realLivePlanBody("closed-plan", "cgtn"),
      }), fixture.env))?.status,
    ).toBe(404);
    expect(
      (await route(makeRequest(RENEW_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { version: 2, lease: { id: "missing", generation: 1 } },
      }), fixture.env))?.status,
    ).toBe(404);

    expect(await route(makeRequest("/api/play", { method: "POST" }), fixture.env)).toBeNull();
    expect(egressMocks.guardDirectEgress).not.toHaveBeenCalled();
    expect(egressMocks.readDirectEgressSnapshot).not.toHaveBeenCalled();
  });

  it("serves an admin-only no-store matrix with the fixed 40-row all-unknown production shape and egress snapshot", async () => {
    const env: Env = { ...fixture.env, MYTV_PILOT_MATRIX: "1" };

    egressMocks.readDirectEgressSnapshot.mockClear();
    const anonymous = await route(makeRequest(MATRIX_PATH, { token: null }), env);
    expect(anonymous?.status).toBe(401);
    const ordinary = await route(makeRequest(MATRIX_PATH, { token: USER_TOKEN }), env);
    expect(ordinary?.status).toBe(403);
    for (const denied of [anonymous, ordinary]) {
      expect(await jsonOf(denied)).toMatchObject({
        error: { code: denied === anonymous ? "unauthorized" : "forbidden" },
      });
      expect(JSON.stringify(denied)).not.toContain("egress");
      expect(JSON.stringify(denied)).not.toContain("mytv.direct-egress.v1");
    }
    expect(egressMocks.readDirectEgressSnapshot).not.toHaveBeenCalled();

    const response = await route(makeRequest(MATRIX_PATH, { token: ADMIN_TOKEN }), env);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(egressMocks.readDirectEgressSnapshot).toHaveBeenCalledTimes(1);
    const payload = await jsonOf(response);
    expect(payload.egress).toEqual(egressMocks.readDirectEgressSnapshot.mock.results[0].value);
    expect(Object.keys(payload.egress).sort()).toEqual([
      "circuit",
      "guard",
      "measurement",
      "operations",
      "schema",
      "scope",
    ]);
    expect(payload.egress).toMatchObject({
      schema: "mytv.direct-egress.v1",
      scope: "control-handler-only",
      measurement: {
        networkLayer: "not-observed",
        mediaRequests: null,
        mediaBytes: null,
      },
      guard: {
        killBlocked: 0,
        circuitBlocked: 0,
        serverFailures: 0,
        exceptions: 0,
        circuitOpened: 0,
        circuitProbes: 0,
      },
      circuit: {
        state: "closed",
        consecutiveFailures: 0,
        threshold: DIRECT_EGRESS_FAILURE_THRESHOLD,
        cooldownMs: DIRECT_EGRESS_COOLDOWN_MS,
        openedAt: null,
        retryAt: null,
      },
      operations: {
        plan: { requests: 0, allowed: 0, completed: 0, failed: 0, killBlocked: 0, circuitBlocked: 0 },
        renew: { requests: 0, allowed: 0, completed: 0, failed: 0, killBlocked: 0, circuitBlocked: 0 },
        stop: { requests: 0, allowed: 0, completed: 0, failed: 0, killBlocked: 0, circuitBlocked: 0 },
      },
    });
    expect(JSON.stringify(payload.egress)).not.toContain(ADMIN_TOKEN);
    expect(JSON.stringify(payload.egress)).not.toContain(SITE_ORIGIN);
    expect(JSON.stringify(payload.egress)).not.toContain("cgtn");
    expect(payload).toMatchObject({
      view: "admin",
      fixed_denominator: DIRECT_MATRIX_FIXED_DENOMINATOR,
      filter: { source: "all", terminal: "all", visible_count: 40 },
      load_errors: [],
      policy: { local_demo_only: false, ttl_hours: null },
    });
    expect(payload.sources).toHaveLength(8);
    expect(payload.terminals).toHaveLength(5);
    expect(payload.rows).toHaveLength(40);
    expect(new Set(payload.rows.map((row: any) => row.row_key)).size).toBe(40);
    for (const row of payload.rows) {
      expect(row.status).toBe("unknown");
      expect(row.stored_status).toBe("unknown");
      expect(row.reason_code).toBe("not_tested");
      expect(row.samples).toBeNull();
      expect(row.observed_at).toBeNull();
      expect(row.expires_at).toBeNull();
      expect(row.evidence).toEqual([]);
      expect(row.legacy).toMatchObject({ status: "unknown", sampled: false });
    }
    expect(payload.summary).toMatchObject({
      fixed_denominator: 40,
      status_counts: { passed: 0, partial: 0, blocked: 0, failed: 0, unknown: 40 },
      direct: { sample_covered: 0, passed: 0, unknown: 40, conclusion_known: 0 },
      legacy: { denominator: 40, sampled: 0, unknown: 40 },
    });
    expect(payload.notes.join(" ")).toContain("实验或本地示范结论不计入生产");

    const config = await route(makeRequest(CONFIG_PATH, { token: ADMIN_TOKEN }), env);
    expect(config?.status).toBe(200);
    expect(await jsonOf(config)).toEqual({ adminMatrix: true, live: null });

    const injected = await route(
      makeRequest(`${MATRIX_PATH}?source=hpp`, { token: ADMIN_TOKEN }),
      env,
    );
    expect(injected?.status).toBe(400);
    expect(await jsonOf(injected)).toMatchObject({ error: { code: "invalid_query" } });

    expect(
      (await route(makeRequest(MATRIX_PATH, { token: ADMIN_TOKEN }), {
        ...fixture.env,
        MYTV_PILOT_MATRIX: "true",
      }))?.status,
    ).toBe(404);
  });

  it("reports live control-plane counters and circuit state only to authenticated admins", async () => {
    const env: Env = { ...fixture.env, MYTV_PILOT_LIVE: "cgtn", MYTV_PILOT_MATRIX: "1" };
    const actualGuard = egressMocks.actualGuardDirectEgress;
    expect(actualGuard).not.toBeNull();

    const planned = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: realLivePlanBody("observed-plan", "cgtn"),
      }),
      env,
    );
    expect(planned?.status).toBe(200);

    let payload = await jsonOf(await route(makeRequest(MATRIX_PATH, { token: ADMIN_TOKEN }), env));
    expect(payload.egress.operations).toEqual({
      plan: { requests: 1, allowed: 1, completed: 1, failed: 0, killBlocked: 0, circuitBlocked: 0 },
      renew: { requests: 0, allowed: 0, completed: 0, failed: 0, killBlocked: 0, circuitBlocked: 0 },
      stop: { requests: 0, allowed: 0, completed: 0, failed: 0, killBlocked: 0, circuitBlocked: 0 },
    });
    expect(payload.egress.guard).toEqual({
      killBlocked: 0,
      circuitBlocked: 0,
      serverFailures: 0,
      exceptions: 0,
      circuitOpened: 0,
      circuitProbes: 0,
    });
    expect(payload.egress.circuit).toMatchObject({
      state: "closed",
      consecutiveFailures: 0,
      openedAt: null,
      retryAt: null,
    });

    for (let index = 0; index < DIRECT_EGRESS_FAILURE_THRESHOLD; index += 1) {
      const failed = await actualGuard!(
        env,
        "plan",
        async () => new Response("upstream unavailable", { status: 503 }),
      );
      expect(failed.status).toBe(503);
    }

    payload = await jsonOf(await route(makeRequest(MATRIX_PATH, { token: ADMIN_TOKEN }), env));
    const openedAt = payload.egress.circuit.openedAt;
    expect(openedAt).toEqual(expect.any(Number));
    expect(payload.egress.circuit).toMatchObject({
      state: "open",
      consecutiveFailures: DIRECT_EGRESS_FAILURE_THRESHOLD,
      threshold: DIRECT_EGRESS_FAILURE_THRESHOLD,
      cooldownMs: DIRECT_EGRESS_COOLDOWN_MS,
      retryAt: openedAt + DIRECT_EGRESS_COOLDOWN_MS,
    });
    expect(payload.egress.operations.plan).toMatchObject({
      requests: DIRECT_EGRESS_FAILURE_THRESHOLD + 1,
      allowed: DIRECT_EGRESS_FAILURE_THRESHOLD + 1,
      completed: 1,
      failed: DIRECT_EGRESS_FAILURE_THRESHOLD,
    });
    expect(payload.egress.guard).toMatchObject({
      serverFailures: DIRECT_EGRESS_FAILURE_THRESHOLD,
      circuitOpened: 1,
    });

    const killedEnv: Env = { ...env, MYTV_PILOT_KILL: "1" };
    const killedPlan = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: realLivePlanBody("observed-kill", "cgtn"),
      }),
      killedEnv,
    );
    expect(killedPlan?.status).toBe(503);
    expect(await jsonOf(killedPlan)).toMatchObject({
      version: 2,
      error: { code: "strict_direct_unavailable" },
    });

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(openedAt + DIRECT_EGRESS_COOLDOWN_MS);
    payload = await jsonOf(await route(makeRequest(MATRIX_PATH, { token: ADMIN_TOKEN }), killedEnv));
    nowSpy.mockRestore();
    expect(payload.egress.circuit.state).toBe("half_open");
    expect(payload.egress.operations.plan).toMatchObject({
      requests: DIRECT_EGRESS_FAILURE_THRESHOLD + 2,
      killBlocked: 1,
    });
    expect(payload.egress.guard.killBlocked).toBe(1);

    const denied = await route(makeRequest(MATRIX_PATH, { token: USER_TOKEN }), killedEnv);
    expect(denied?.status).toBe(403);
    const deniedText = JSON.stringify(await jsonOf(denied));
    expect(deniedText).not.toContain("egress");
    expect(deniedText).not.toContain("half_open");
    expect(deniedText).not.toContain("killBlocked");
  });

  it("returns only the configured pinned live metadata, rejects queries, and honors exact flags", async () => {
    const env: Env = { ...fixture.env, MYTV_PILOT_LIVE: "cgtn", MYTV_PILOT_MATRIX: "1" };
    const response = await route(makeRequest(CONFIG_PATH, { token: ADMIN_TOKEN }), env);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    const payload = await jsonOf(response);
    expect(payload.adminMatrix).toBe(true);
    expect(payload.live).not.toBeNull();
    expect(Object.keys(payload.live).sort()).toEqual(["itemId", "mediaOrigin", "urlSha256"]);
    expect(payload.live.itemId).toBe("cgtn");
    expect(payload.live.mediaOrigin).toMatch(/^https:\/\/[^/]+$/);
    expect(payload.live.urlSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(payload)).not.toContain('"url"');
    expect(JSON.stringify(payload)).not.toContain('"path"');

    expect((await route(makeRequest(CONFIG_PATH, { token: USER_TOKEN }), env))?.status).toBe(403);
    expect((await route(makeRequest(CONFIG_PATH, { token: null }), env))?.status).toBe(401);

    const injected = await route(
      makeRequest(`${CONFIG_PATH}?itemId=zhijiang_doc`, { token: ADMIN_TOKEN }),
      env,
    );
    expect(injected?.status).toBe(400);
    expect(await jsonOf(injected)).toMatchObject({ error: { code: "invalid_query" } });

    for (const invalid of ["audio", "cgtn,zhijiang_doc", " cgtn ", "not-pinned"]) {
      const disabled = await route(
        makeRequest(CONFIG_PATH, { token: ADMIN_TOKEN }),
        { ...fixture.env, MYTV_PILOT_LIVE: invalid },
      );
      expect(disabled?.status, invalid).toBe(404);
    }

    const killed = await route(
      makeRequest(CONFIG_PATH, { token: ADMIN_TOKEN }),
      { ...env, MYTV_PILOT_KILL: "1" },
    );
    expect((await jsonOf(killed)).live).toBeNull();

    const nonExactKill = await route(
      makeRequest(CONFIG_PATH, { token: ADMIN_TOKEN }),
      { ...env, MYTV_PILOT_KILL: "true" },
    );
    expect((await jsonOf(nonExactKill)).live).not.toBeNull();
  });

  it("signs only the configured pinned item through real v2 auth/CSRF and wraps every operation with the egress guard", async () => {
    const env: Env = { ...fixture.env, MYTV_PILOT_LIVE: "cgtn" };
    const config = await jsonOf(await route(makeRequest(CONFIG_PATH, { token: ADMIN_TOKEN }), env));

    const missingAuth = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        token: null,
        body: realLivePlanBody("no-auth", "cgtn"),
      }),
      env,
    );
    expect(missingAuth?.status).toBe(401);
    const missingCsrf = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: null,
        body: realLivePlanBody("no-csrf", "cgtn"),
      }),
      env,
    );
    expect(missingCsrf?.status).toBe(403);
    const ordinaryPlan = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        body: realLivePlanBody("ordinary-plan", "cgtn"),
      }),
      env,
    );
    expect(ordinaryPlan?.status).toBe(403);
    expect(await jsonOf(ordinaryPlan)).toMatchObject({ error: { code: "forbidden" } });
    expect(egressMocks.guardDirectEgress).not.toHaveBeenCalled();

    egressMocks.guardDirectEgress.mockClear();
    const wrongItem = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: realLivePlanBody("wrong-item", "zhijiang_doc"),
      }),
      env,
    );
    expect(wrongItem?.status).toBe(404);
    expect(await jsonOf(wrongItem)).toMatchObject({ version: 2, error: { code: "media_not_found" } });

    const planResponse = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: realLivePlanBody("configured-item", "cgtn"),
      }),
      env,
    );
    expect(planResponse?.status).toBe(200);
    expect(planResponse?.headers.get("cache-control")).toBe("no-store");
    const plan = await jsonOf(planResponse);
    expect(plan).toMatchObject({
      version: 2,
      kind: "web-direct",
      target: { engine: "mse", format: "hls", mediaOrigins: [config.live.mediaOrigin] },
    });
    expect(plan.lease.id).toEqual(expect.any(String));
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);

    const ordinaryRenew = await route(
      makeRequest(RENEW_PATH, {
        method: "POST",
        body: { version: 2, lease: { id: plan.lease.id, generation: plan.lease.generation } },
      }),
      env,
    );
    expect(ordinaryRenew?.status).toBe(403);
    const ordinaryStop = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        body: { version: 2, lease: { id: plan.lease.id, generation: plan.lease.generation } },
      }),
      env,
    );
    expect(ordinaryStop?.status).toBe(403);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);

    const queryPlan = await route(
      makeRequest(`${PLANS_PATH}?itemId=cgtn`, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: realLivePlanBody("query-plan", "cgtn"),
      }),
      env,
    );
    expect(queryPlan?.status).toBe(400);
    expect(await jsonOf(queryPlan)).toMatchObject({ version: 2, error: { code: "invalid_request" } });

    const renewResponse = await route(
      makeRequest(RENEW_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { version: 2, lease: { id: plan.lease.id, generation: plan.lease.generation } },
      }),
      env,
    );
    expect(renewResponse?.status).toBe(200);
    expect(await jsonOf(renewResponse)).toMatchObject({ version: 2, lease: { id: plan.lease.id } });

    const stopResponse = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { version: 2, lease: { id: plan.lease.id, generation: plan.lease.generation } },
      }),
      env,
    );
    expect(stopResponse?.status).toBe(200);
    expect(await jsonOf(stopResponse)).toEqual({ version: 2, ok: true });
    expect(count(fixture.sqlite, "pilot_leases")).toBe(0);
    expect(egressMocks.guardDirectEgress.mock.calls.map((call) => call[1])).toEqual([
      "plan",
      "plan",
      "renew",
      "stop",
    ]);
  });

  it("blocks plan and renew on kill or close while preserving authenticated CSRF-protected stop", async () => {
    const activeEnv: Env = { ...fixture.env, MYTV_PILOT_LIVE: "cgtn" };
    const firstPlan = await jsonOf(
      await route(
        makeRequest(PLANS_PATH, {
          method: "POST",
          token: ADMIN_TOKEN,
          csrf: ADMIN_CSRF,
          body: realLivePlanBody("lease-before-kill", "cgtn"),
        }),
        activeEnv,
      ),
    );

    const killedEnv: Env = { ...activeEnv, MYTV_PILOT_KILL: "1" };
    const killedPlan = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: realLivePlanBody("blocked-by-kill", "cgtn"),
      }),
      killedEnv,
    );
    expect(killedPlan?.status).toBe(503);
    expect(await jsonOf(killedPlan)).toMatchObject({
      version: 2,
      error: { code: "strict_direct_unavailable" },
    });
    const ordinaryKilledPlan = await route(
      makeRequest(PLANS_PATH, {
        method: "POST",
        body: realLivePlanBody("ordinary-killed", "cgtn"),
      }),
      killedEnv,
    );
    expect(ordinaryKilledPlan?.status).toBe(403);
    expect(await jsonOf(ordinaryKilledPlan)).toMatchObject({ error: { code: "forbidden" } });
    const killedRenew = await route(
      makeRequest(RENEW_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { version: 2, lease: { id: firstPlan.lease.id, generation: firstPlan.lease.generation } },
      }),
      killedEnv,
    );
    expect(killedRenew?.status).toBe(503);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);

    const stopNoAuth = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        token: null,
        body: { version: 2, lease: { id: firstPlan.lease.id, generation: firstPlan.lease.generation } },
      }),
      killedEnv,
    );
    expect(stopNoAuth?.status).toBe(401);
    const stopNoCsrf = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: null,
        body: { version: 2, lease: { id: firstPlan.lease.id, generation: firstPlan.lease.generation } },
      }),
      killedEnv,
    );
    expect(stopNoCsrf?.status).toBe(403);
    const stopOrdinaryUser = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        body: { version: 2, lease: { id: firstPlan.lease.id, generation: firstPlan.lease.generation } },
      }),
      killedEnv,
    );
    expect(stopOrdinaryUser?.status).toBe(403);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(1);

    const stopped = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { version: 2, lease: { id: firstPlan.lease.id, generation: firstPlan.lease.generation } },
      }),
      killedEnv,
    );
    expect(stopped?.status).toBe(200);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(0);

    const secondPlan = await jsonOf(
      await route(
        makeRequest(PLANS_PATH, {
          method: "POST",
          token: ADMIN_TOKEN,
          csrf: ADMIN_CSRF,
          body: realLivePlanBody("lease-before-close", "cgtn"),
        }),
        activeEnv,
      ),
    );
    const closedEnv: Env = { ...fixture.env };
    expect(
      (await route(
        makeRequest(PLANS_PATH, {
          method: "POST",
          token: ADMIN_TOKEN,
          csrf: ADMIN_CSRF,
          body: realLivePlanBody("blocked-by-close", "cgtn"),
        }),
        closedEnv,
      ))?.status,
    ).toBe(404);
    const closedOrdinaryStop = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        body: { version: 2, lease: { id: secondPlan.lease.id, generation: secondPlan.lease.generation } },
      }),
      closedEnv,
    );
    expect(closedOrdinaryStop?.status).toBe(403);
    const closedStop = await route(
      makeRequest(STOP_PATH, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { version: 2, lease: { id: secondPlan.lease.id, generation: secondPlan.lease.generation } },
      }),
      closedEnv,
    );
    expect(closedStop?.status).toBe(200);
    expect(count(fixture.sqlite, "pilot_leases")).toBe(0);
  });
});

describe("pilot lease migration lifecycle", () => {
  function insertLease(
    sqlite: DatabaseSync,
    input: {
      id: string;
      userId: string;
      sessionHash: string;
      requestId: string;
      itemId: "cgtn" | "zhijiang_doc";
      issuedAt: number;
      updatedAt: number;
      expiresAt: number;
      renewAfter: number;
      replayUntil: number;
    },
  ): void {
    sqlite
      .prepare(
        `INSERT INTO pilot_leases (
           id, user_id, session_hash, generation, provider_id, provider_revision, scope,
           item_id, engine, format, request_id, request_fingerprint, plan_id, issued_at,
           created_at, updated_at, expires_at, renew_after, replay_until
         ) VALUES (?, ?, ?, 1, 'pilot', 'r1', 'general', ?, 'mse', 'hls', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.userId,
        input.sessionHash,
        input.itemId,
        input.requestId,
        "a".repeat(64),
        `plan-${input.id}`,
        input.issuedAt,
        input.issuedAt,
        input.updatedAt,
        input.expiresAt,
        input.renewAfter,
        input.replayUntil,
      );
  }

  it("revalidates sessions and cleans leases/history on session delete, disable, and expiry pruning", () => {
    const sqlite = new DatabaseSync(":memory:");
    openDatabases.push(sqlite);
    loadSchema(sqlite);
    insertIdentity(sqlite, "owner-migration", "owner-migration", "user", "migration-token", "csrf");
    const sessionHash = hashToken("migration-token");
    const now = Date.now();

    insertLease(sqlite, {
      id: "lease-revoke",
      userId: "owner-migration",
      sessionHash,
      requestId: "req-revoke",
      itemId: "cgtn",
      issuedAt: now - 10_000,
      updatedAt: now - 10_000,
      expiresAt: now + 100_000,
      renewAfter: now + 50_000,
      replayUntil: now + 10_000,
    });
    expect(count(sqlite, "pilot_leases")).toBe(1);
    expect(count(sqlite, "pilot_lease_requests")).toBe(1);

    sqlite.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sessionHash);
    expect(count(sqlite, "pilot_leases")).toBe(0);
    expect(count(sqlite, "pilot_lease_requests")).toBe(0);

    insertSession(sqlite, "owner-migration", "migration-token-2", "csrf-2");
    const sessionHash2 = hashToken("migration-token-2");
    expect(() => insertLease(sqlite, {
      id: "lease-bad-session",
      userId: "owner-migration",
      sessionHash: "b".repeat(64),
      requestId: "req-bad-session",
      itemId: "cgtn",
      issuedAt: now,
      updatedAt: now,
      expiresAt: now + 100_000,
      renewAfter: now + 50_000,
      replayUntil: now + 120_000,
    })).toThrow(/pilot_session_invalid/);

    insertLease(sqlite, {
      id: "lease-expired",
      userId: "owner-migration",
      sessionHash: sessionHash2,
      requestId: "req-expired",
      itemId: "cgtn",
      issuedAt: now - 300_000,
      updatedAt: now - 250_000,
      expiresAt: now - 200_000,
      renewAfter: now - 220_000,
      replayUntil: now - 180_000,
    });
    insertLease(sqlite, {
      id: "lease-active",
      userId: "owner-migration",
      sessionHash: sessionHash2,
      requestId: "req-active",
      itemId: "zhijiang_doc",
      issuedAt: now,
      updatedAt: now,
      expiresAt: now + 120_000,
      renewAfter: now + 60_000,
      replayUntil: now + 120_000,
    });
    expect(count(sqlite, "pilot_leases")).toBe(1);
    expect(
      (sqlite.prepare("SELECT id FROM pilot_leases").get() as { id: string }).id,
    ).toBe("lease-active");
    expect(count(sqlite, "pilot_lease_requests")).toBe(1);

    sqlite.prepare("UPDATE users SET disabled = 1, updated_at = ? WHERE id = ?")
      .run(now + 1, "owner-migration");
    expect(count(sqlite, "pilot_leases")).toBe(0);
    expect(count(sqlite, "pilot_lease_requests")).toBe(0);
  });
});
