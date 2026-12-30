import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import type { CreatePlanV2 } from "../../src/worker/lib/playback-v2";
import { createPilotHandler } from "../../src/worker/routes/playback-v2";

const PLANS_URL = "https://mytv.test/api/v2/playback/plans";
const RENEW_URL = "https://mytv.test/api/v2/playback/leases/renew";
const STOP_URL = "https://mytv.test/api/v2/playback/leases/stop";
const MEDIA_ORIGIN = "https://media.example";
const SESSION_TOKEN = "strict-admission-session-token";
const CSRF_TOKEN = "strict-admission-csrf-token";
const SYNTHETIC_CREDENTIAL = "synthetic-upstream-secret";

class GuardedD1 {
  readonly statements: string[] = [];

  prepare(sql: string): D1PreparedStatement {
    this.statements.push(sql);
    if (/pilot_lease_requests|pilot_leases/i.test(sql)) {
      throw new Error("pilot lease storage must not be reached by a rejected request");
    }
    if (!sql.includes("FROM sessions s JOIN users u")) {
      throw new Error(`unexpected database access during admission rejection: ${sql}`);
    }

    let bound: unknown[] = [];
    const statement = {
      bind(...values: unknown[]) {
        bound = values;
        return statement;
      },
      async first<T>(): Promise<T | null> {
        const now = Date.now();
        return {
          session_hash: String(bound[0] ?? "session-hash"),
          user_id: "user-strict-admission",
          csrf_token: CSRF_TOKEN,
          session_created_at: now - 60_000,
          expires_at: now + 3_600_000,
          user_agent: "vitest",
          ip: "127.0.0.1",
          username: "strict-admission",
          password_hash: "unused",
          role: "user",
          disabled: 0,
          user_created_at: now - 60_000,
          user_updated_at: now - 60_000,
          last_login_at: null,
        } as T;
      },
      async run() {
        throw new Error("unexpected database write during admission rejection");
      },
      async all<T>() {
        throw new Error("unexpected database query during admission rejection");
      },
    };
    return statement as unknown as D1PreparedStatement;
  }

  async batch(): Promise<D1Result[]> {
    throw new Error("unexpected database batch during admission rejection");
  }
}

class LocalSqliteD1 {
  constructor(readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let bound: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        bound = values;
        return statement;
      },
      first: async <T>(): Promise<T | null> => {
        await Promise.resolve();
        const row = this.database.prepare(sql).get(...(bound as never[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return row as T;
      },
      run: async () => {
        await Promise.resolve();
        const result = this.database.prepare(sql).run(...(bound as never[]));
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

function openIsolatedSqlite(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  database.exec(readFileSync("scripts/direct-pilot/leases.sql", "utf8"));
  return database;
}

function baseCreatePlan(): CreatePlanV2 {
  return {
    version: 2,
    mediaPolicy: "strict-direct",
    requestId: "req-strict-admission",
    media: {
      providerId: "pilot",
      providerRevision: "r1",
      itemId: "audio",
      scope: "general",
    },
    device: {
      version: 1,
      platform: "web",
      engine: "html-media",
      formats: ["progressive"],
      codecs: ["pcm"],
      capabilities: ["anonymous-cors"],
    },
  };
}

function jsonOf(response: Response): Promise<Record<string, any>> {
  return response.json() as Promise<Record<string, any>>;
}

describe("strict source admission at the isolated v2 handler", () => {
  let guard: GuardedD1;
  let env: Env;
  let handler: (request: Request, env: Env) => Promise<Response>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let bridgeFetch: ReturnType<typeof vi.fn>;
  let resolverFetch: ReturnType<typeof vi.fn>;
  let assetsFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    guard = new GuardedD1();
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("outbound fetch is forbidden in strict-source admission tests");
    });
    bridgeFetch = vi.fn(async () => {
      throw new Error("HGhub bridge must not be called by the isolated v2 handler");
    });
    resolverFetch = vi.fn(async () => {
      throw new Error("Resolver binding must not be called by the isolated v2 handler");
    });
    assetsFetch = vi.fn(async () => {
      throw new Error("ASSETS binding must not be called by the isolated v2 handler");
    });
    env = {
      DB: guard as unknown as D1Database,
      ASSETS: { fetch: assetsFetch } as unknown as Fetcher,
      HGHUB_BRIDGE: { fetch: bridgeFetch } as unknown as Fetcher,
      LX_RESOLVER: { fetch: resolverFetch } as unknown as Fetcher,
    };
    handler = createPilotHandler(MEDIA_ORIGIN);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function callRoute(
    url: string,
    body: unknown,
    targetEnv: Env = env,
  ): Promise<Response> {
    return handler(
      new Request(url, {
        method: "POST",
        headers: {
          origin: "https://mytv.test",
          cookie: `mytv_session=${SESSION_TOKEN}`,
          "x-csrf-token": CSRF_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      targetEnv,
    );
  }

  async function callPlans(body: unknown): Promise<Response> {
    return callRoute(PLANS_URL, body);
  }

  async function expectRejectedWithoutIssuanceOrEgress(
    body: unknown,
    expectedStatus: number,
    expectedCode: string,
    options: { forbiddenText?: string; label?: string; url?: string } = {},
  ): Promise<void> {
    const statementOffset = guard.statements.length;
    const response = await callRoute(options.url ?? PLANS_URL, body);

    expect(response.status, options.label).toBe(expectedStatus);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await jsonOf(response);
    expect(payload).toMatchObject({
      version: 2,
      error: { code: expectedCode },
    });
    expect(payload).not.toHaveProperty("kind");
    expect(payload).not.toHaveProperty("target");
    expect(payload).not.toHaveProperty("lease");
    expect(payload).not.toHaveProperty("url");
    expect(payload).not.toHaveProperty("ok");

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(MEDIA_ORIGIN);
    if (options.forbiddenText) expect(serialized).not.toContain(options.forbiddenText);

    const accessed = guard.statements.slice(statementOffset);
    expect(accessed).toHaveLength(1);
    expect(accessed[0]).toContain("FROM sessions s JOIN users u");
    expect(accessed.some((sql) => /pilot_lease_requests|pilot_leases/i.test(sql))).toBe(false);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bridgeFetch).not.toHaveBeenCalled();
    expect(resolverFetch).not.toHaveBeenCalled();
    expect(assetsFetch).not.toHaveBeenCalled();
  }

  it("rejects private scope and private grant payloads before pilot issuance or outbound", async () => {
    const base = baseCreatePlan();
    const cases: Array<[string, unknown, number, string]> = [
      [
        "private scope",
        { ...base, media: { ...base.media, scope: "private" } },
        404,
        "media_not_found",
      ],
      [
        "private grant in media",
        { ...base, media: { ...base.media, privateGrant: "synthetic-private-grant" } },
        400,
        "invalid_media",
      ],
      [
        "top-level private grant",
        { ...base, private: true, privateGrant: "synthetic-private-grant" },
        400,
        "invalid_request",
      ],
    ];

    for (const [label, body, status, code] of cases) {
      await expectRejectedWithoutIssuanceOrEgress(body, status, code, {
        forbiddenText: "synthetic-private-grant",
        label,
      });
    }
  });

  it("rejects HPP, HGhub and private provider IDs instead of treating them as pilot sources", async () => {
    for (const providerId of ["hpp", "hghub", "hghub-private", "maccms-private", "pilot-private"]) {
      const request = baseCreatePlan();
      request.media.providerId = providerId;
      await expectRejectedWithoutIssuanceOrEgress(request, 404, "media_not_found");
    }
  });

  it("rejects provider credentials at top-level, media and device layers without signing or egress", async () => {
    const base = baseCreatePlan();
    const cases: Array<[string, unknown, number, string]> = [
      [
        "top-level authorization",
        { ...base, authorization: `Bearer ${SYNTHETIC_CREDENTIAL}` },
        400,
        "invalid_request",
      ],
      [
        "top-level credentials mode",
        { ...base, credentials: "include" },
        400,
        "invalid_request",
      ],
      [
        "media headers",
        {
          ...base,
          media: {
            ...base.media,
            headers: { authorization: `Bearer ${SYNTHETIC_CREDENTIAL}` },
          },
        },
        400,
        "invalid_media",
      ],
      [
        "media cookie",
        { ...base, media: { ...base.media, cookie: `sid=${SYNTHETIC_CREDENTIAL}` } },
        400,
        "invalid_media",
      ],
      [
        "device credentials mode",
        { ...base, device: { ...base.device, credentials: "include" } },
        400,
        "invalid_device",
      ],
      [
        "device authorization",
        { ...base, device: { ...base.device, authorization: `Bearer ${SYNTHETIC_CREDENTIAL}` } },
        400,
        "invalid_device",
      ],
      [
        "credentialed URL",
        {
          ...base,
          media: {
            ...base.media,
            url: `https://user:${SYNTHETIC_CREDENTIAL}@media.example/private.m3u8`,
          },
        },
        400,
        "invalid_media",
      ],
    ];

    for (const [label, body, status, code] of cases) {
      await expectRejectedWithoutIssuanceOrEgress(body, status, code, {
        forbiddenText: SYNTHETIC_CREDENTIAL,
        label,
      });
    }
  });

  it("rejects private, credential and client override fields on renew and stop", async () => {
    const leaseRef = { id: "lease-strict-admission", generation: 1 };
    const cases: Array<[string, unknown, string, string]> = [
      [
        "top-level authorization",
        { version: 2, lease: leaseRef, authorization: `Bearer ${SYNTHETIC_CREDENTIAL}` },
        "invalid_request",
        SYNTHETIC_CREDENTIAL,
      ],
      [
        "top-level credentials",
        { version: 2, lease: leaseRef, credentials: "include" },
        "invalid_request",
        "",
      ],
      [
        "top-level private grant",
        {
          version: 2,
          lease: leaseRef,
          private: true,
          privateGrant: "synthetic-private-grant",
        },
        "invalid_request",
        "synthetic-private-grant",
      ],
      [
        "top-level private scope",
        { version: 2, lease: leaseRef, scope: "private" },
        "invalid_request",
        "",
      ],
      [
        "top-level non-pilot provider id",
        { version: 2, lease: leaseRef, providerId: "hghub-private" },
        "invalid_request",
        "",
      ],
      [
        "top-level client url",
        { version: 2, lease: leaseRef, url: "https://evil.example/override.m3u8" },
        "invalid_request",
        "evil.example",
      ],
      [
        "top-level header injection",
        { version: 2, lease: leaseRef, headers: { referer: "https://evil.example/" } },
        "invalid_request",
        "evil.example",
      ],
      [
        "lease authorization",
        {
          version: 2,
          lease: { ...leaseRef, authorization: `Bearer ${SYNTHETIC_CREDENTIAL}` },
        },
        "invalid_lease",
        SYNTHETIC_CREDENTIAL,
      ],
      [
        "lease cookie",
        { version: 2, lease: { ...leaseRef, cookie: `sid=${SYNTHETIC_CREDENTIAL}` } },
        "invalid_lease",
        SYNTHETIC_CREDENTIAL,
      ],
      [
        "lease private grant",
        {
          version: 2,
          lease: { ...leaseRef, privateGrant: "synthetic-private-grant" },
        },
        "invalid_lease",
        "synthetic-private-grant",
      ],
      [
        "lease url override",
        {
          version: 2,
          lease: { ...leaseRef, url: "https://evil.example/override.m3u8" },
        },
        "invalid_lease",
        "evil.example",
      ],
      [
        "lease credentialed url",
        {
          version: 2,
          lease: {
            ...leaseRef,
            url: `https://user:${SYNTHETIC_CREDENTIAL}@media.example/private.m3u8`,
          },
        },
        "invalid_lease",
        SYNTHETIC_CREDENTIAL,
      ],
      [
        "lease header injection",
        {
          version: 2,
          lease: {
            ...leaseRef,
            headers: { authorization: `Bearer ${SYNTHETIC_CREDENTIAL}` },
          },
        },
        "invalid_lease",
        SYNTHETIC_CREDENTIAL,
      ],
      [
        "unsupported lease version",
        { version: 1, lease: leaseRef },
        "unsupported_version",
        "",
      ],
    ];

    for (const url of [RENEW_URL, STOP_URL]) {
      for (const [label, body, expectedCode, forbiddenText] of cases) {
        await expectRejectedWithoutIssuanceOrEgress(body, 400, expectedCode, {
          url,
          label: `${url}: ${label}`,
          forbiddenText: forbiddenText || undefined,
        });
      }
    }
  });

  it("returns no-store minimal renew and stop responses without outbound egress", async () => {
    const sqlite = openIsolatedSqlite();
    try {
      const now = Date.now();
      sqlite
        .prepare(
          `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
           VALUES (?, ?, 'hash', 'user', 0, ?, ?)`,
        )
        .run("user-strict-admission", "strict-admission", now - 60_000, now - 60_000);
      sqlite
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
           VALUES (?, ?, ?, ?, ?, 'vitest', '127.0.0.1')`,
        )
        .run(
          await sha256Hex(SESSION_TOKEN),
          "user-strict-admission",
          CSRF_TOKEN,
          now - 60_000,
          now + 3_600_000,
        );
      const localEnv: Env = {
        ...env,
        DB: new LocalSqliteD1(sqlite) as unknown as D1Database,
      };

      const planResponse = await callRoute(PLANS_URL, baseCreatePlan(), localEnv);
      expect(planResponse.status).toBe(200);
      expect(planResponse.headers.get("cache-control")).toBe("no-store");
      const plan = await jsonOf(planResponse);
      expect(plan.kind).toBe("web-direct");
      expect(typeof plan.lease?.id).toBe("string");
      expect(plan.lease.generation).toBe(1);
      const leaseRef = {
        id: plan.lease.id as string,
        generation: plan.lease.generation as number,
      };

      const renewResponse = await callRoute(
        RENEW_URL,
        { version: 2, lease: leaseRef },
        localEnv,
      );
      expect(renewResponse.status).toBe(200);
      expect(renewResponse.headers.get("cache-control")).toBe("no-store");
      const renewPayload = await jsonOf(renewResponse);
      expect(Object.keys(renewPayload).sort()).toEqual(["lease", "version"]);
      expect(renewPayload.version).toBe(2);
      expect(Object.keys(renewPayload.lease).sort()).toEqual([
        "expiresAt",
        "generation",
        "id",
        "renewAfter",
      ]);
      expect(renewPayload.lease).toMatchObject(leaseRef);
      expect(renewPayload).not.toHaveProperty("target");
      expect(renewPayload).not.toHaveProperty("url");
      expect(JSON.stringify(renewPayload)).not.toContain(MEDIA_ORIGIN);

      const stopResponse = await callRoute(
        STOP_URL,
        { version: 2, lease: leaseRef },
        localEnv,
      );
      expect(stopResponse.status).toBe(200);
      expect(stopResponse.headers.get("cache-control")).toBe("no-store");
      expect(await jsonOf(stopResponse)).toEqual({ version: 2, ok: true });

      const repeatStopResponse = await callRoute(
        STOP_URL,
        { version: 2, lease: leaseRef },
        localEnv,
      );
      expect(repeatStopResponse.status).toBe(200);
      expect(repeatStopResponse.headers.get("cache-control")).toBe("no-store");
      expect(await jsonOf(repeatStopResponse)).toEqual({ version: 2, ok: true });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(bridgeFetch).not.toHaveBeenCalled();
      expect(resolverFetch).not.toHaveBeenCalled();
      expect(assetsFetch).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });
});
