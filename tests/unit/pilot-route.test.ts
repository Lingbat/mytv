import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const leaseMocks = vi.hoisted(() => ({
  issue: vi.fn(),
  renew: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("../../src/worker/lib/pilot-leases", () => leaseMocks);

import type { Env } from "../../src/worker/env";
import type { AuthContext } from "../../src/worker/types";
import {
  PlaybackV2Error,
  validatePlaybackPlanV2,
  type CreatePlanV2,
  type LeaseV2,
} from "../../src/worker/lib/playback-v2";
import { createPilotHandler } from "../../src/worker/routes/playback-v2";

const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";
const ALL_PATHS = [PLANS_PATH, RENEW_PATH, STOP_PATH] as const;

const MEDIA_ORIGIN = "https://media.example";
const SESSION_TOKEN = "pilot-session-token";
const CSRF_TOKEN = "pilot-csrf-token";
const ISSUED_AT = 1_900_000_000_000;

const issueMock = leaseMocks.issue;
const renewMock = leaseMocks.renew;
const stopMock = leaseMocks.stop;

class FakeD1 {
  prepare(sql: string) {
    let bound: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        bound = values;
        return statement;
      },
      first: async <T>(): Promise<T | null> => {
        if (!sql.includes("FROM sessions s JOIN users u")) return null;
        const now = Date.now();
        return {
          session_hash: String(bound[0]),
          user_id: "user-pilot",
          csrf_token: CSRF_TOKEN,
          session_created_at: now - 60_000,
          expires_at: now + 3_600_000,
          user_agent: "vitest",
          ip: "127.0.0.1",
          username: "pilot",
          password_hash: "unused",
          role: "user",
          disabled: 0,
          user_created_at: now - 60_000,
          user_updated_at: now - 60_000,
          last_login_at: null,
        } as T;
      },
      run: async () => ({ success: true, results: [], meta: { changes: 0, last_row_id: 0 } }),
      all: async <T>() => ({ results: [] as T[], success: true, meta: {} }),
    };
    return statement;
  }

  async batch() {
    return [];
  }
}

let env: Env;
let handler: (request: Request, env: Env) => Promise<Response>;

beforeEach(() => {
  issueMock.mockReset();
  renewMock.mockReset();
  stopMock.mockReset();
  env = {
    DB: new FakeD1() as unknown as D1Database,
    ASSETS: {} as Fetcher,
  };
  handler = createPilotHandler(MEDIA_ORIGIN);
});

afterEach(() => {
  vi.restoreAllMocks();
});

type CallOptions = {
  method?: string;
  path?: string;
  token?: string | null;
  csrf?: string | null;
  origin?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
};

async function callRoute(
  options: CallOptions = {},
  target: (request: Request, env: Env) => Promise<Response> = handler,
): Promise<Response> {
  const method = (options.method ?? "POST").toUpperCase();
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) headers.cookie = `mytv_session=${options.token ?? SESSION_TOKEN}`;
  if (method !== "GET" && method !== "HEAD" && options.csrf !== null) {
    headers["x-csrf-token"] = options.csrf ?? CSRF_TOKEN;
  }
  if (options.origin) headers.origin = options.origin;
  const rawBody = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (rawBody !== undefined) headers["content-type"] = "application/json";
  const request = new Request(`https://mytv.test${options.path ?? PLANS_PATH}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : rawBody,
  });
  return target(request, env);
}

function mockIssue(leaseOverrides: Partial<LeaseV2> = {}) {
  issueMock.mockImplementation(async (_db, _auth, _body, build) => {
    const lease: LeaseV2 = {
      id: "lease-1",
      generation: 1,
      renewAfter: ISSUED_AT + 20_000,
      expiresAt: ISSUED_AT + 120_000,
      ...leaseOverrides,
    };
    return build(lease, ISSUED_AT, "plan-1");
  });
}

const audioRequest: CreatePlanV2 = {
  version: 2,
  mediaPolicy: "strict-direct",
  requestId: "req-audio-1",
  media: { providerId: "pilot", providerRevision: "r1", itemId: "audio", scope: "general" },
  device: {
    version: 1,
    platform: "web",
    engine: "html-media",
    formats: ["progressive"],
    codecs: ["pcm"],
    capabilities: ["anonymous-cors"],
  },
};

const videoRequest: CreatePlanV2 = {
  version: 2,
  mediaPolicy: "strict-direct",
  requestId: "req-video-1",
  media: { providerId: "pilot", providerRevision: "r1", itemId: "video", scope: "general" },
  device: {
    version: 1,
    platform: "web",
    engine: "mse",
    formats: ["hls"],
    codecs: ["avc1.42e01e", "mp4a.40.2"],
    capabilities: ["anonymous-cors"],
  },
};

const leaseRef = { id: "lease-1", generation: 1 };

async function jsonOf(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

describe("pilot playback v2 route", () => {
  it("returns fixed audio and video web-direct plans from the injected media origin", async () => {
    mockIssue();

    const audioResponse = await callRoute({ body: audioRequest });
    expect(audioResponse.status).toBe(200);
    expect(audioResponse.headers.get("cache-control")).toBe("no-store");
    const audioPlan = await jsonOf(audioResponse);
    expect(audioPlan).toMatchObject({
      version: 2,
      mediaPolicy: "strict-direct",
      planId: "plan-1",
      requestId: "req-audio-1",
      providerRevision: "r1",
      issuedAt: ISSUED_AT,
      kind: "web-direct",
      startBefore: ISSUED_AT + 60_000,
      lease: {
        id: "lease-1",
        generation: 1,
        renewAfter: ISSUED_AT + 20_000,
        expiresAt: ISSUED_AT + 120_000,
      },
      target: {
        engine: "html-media",
        url: "https://media.example/tone.wav",
        format: "progressive",
        mediaOrigins: [MEDIA_ORIGIN],
      },
    });
    expect(validatePlaybackPlanV2(structuredClone(audioPlan), { now: ISSUED_AT })).toEqual(audioPlan);
    expect(issueMock).toHaveBeenCalledTimes(1);
    expect(issueMock).toHaveBeenCalledWith(env.DB, expect.anything(), audioRequest, expect.any(Function));
    const auth = issueMock.mock.calls[0][1] as AuthContext;
    expect(auth.user.id).toBe("user-pilot");
    expect(auth.session.csrf_token).toBe(CSRF_TOKEN);
    expect(auth.sessionHash).toEqual(expect.any(String));
    expect(JSON.stringify(audioPlan)).not.toContain(SESSION_TOKEN);
    expect(JSON.stringify(audioPlan)).not.toContain(CSRF_TOKEN);

    mockIssue({ id: "lease-2", generation: 2 });
    const videoResponse = await callRoute({ body: videoRequest });
    expect(videoResponse.status).toBe(200);
    expect(videoResponse.headers.get("cache-control")).toBe("no-store");
    const videoPlan = await jsonOf(videoResponse);
    expect(videoPlan).toMatchObject({
      version: 2,
      mediaPolicy: "strict-direct",
      requestId: "req-video-1",
      providerRevision: "r1",
      kind: "web-direct",
      lease: { id: "lease-2", generation: 2 },
      target: {
        engine: "mse",
        url: "https://media.example/master.m3u8",
        format: "hls",
        mediaOrigins: [MEDIA_ORIGIN],
      },
    });
    expect(validatePlaybackPlanV2(structuredClone(videoPlan), { now: ISSUED_AT })).toEqual(videoPlan);
  });

  it("normalizes a trailing slash and rejects invalid injected media origins", async () => {
    mockIssue();
    const normalized = createPilotHandler("https://media.example/");
    const ok = await callRoute({ body: audioRequest }, normalized);
    expect(ok.status).toBe(200);
    expect((await jsonOf(ok)).target).toMatchObject({
      url: "https://media.example/tone.wav",
      mediaOrigins: ["https://media.example"],
    });

    for (const invalid of ["http://media.example", "https://media.example/base", "https://user:pass@media.example"]) {
      const bad = createPilotHandler(invalid);
      const response = await callRoute({ body: audioRequest }, bad);
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await jsonOf(response)).toMatchObject({
        version: 2,
        error: { code: "pilot_config_invalid" },
      });
    }
    expect(issueMock).toHaveBeenCalledTimes(1);
  });

  it("enforces POST, same-origin, auth, CSRF and no-store across all three routes", async () => {
    for (const path of ALL_PATHS) {
      const getResponse = await callRoute({ method: "GET", path });
      expect(getResponse.status).toBe(405);
      expect(getResponse.headers.get("allow")).toBe("POST");
      expect(getResponse.headers.get("cache-control")).toBe("no-store");
      expect(await jsonOf(getResponse)).toMatchObject({
        version: 2,
        error: { code: "method_not_allowed" },
      });
    }

    const missing = await callRoute({ path: "/api/v2/playback/unknown", body: audioRequest });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(missing)).toMatchObject({ version: 2, error: { code: "not_found" } });

    const unauthenticated = await callRoute({ path: PLANS_PATH, token: null, body: audioRequest });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(unauthenticated)).toMatchObject({
      version: 2,
      error: { code: "unauthorized" },
    });

    for (const path of ALL_PATHS) {
      const body = path === PLANS_PATH ? audioRequest : { version: 2, lease: leaseRef };
      const noCsrf = await callRoute({ path, csrf: null, body });
      expect(noCsrf.status).toBe(403);
      expect(noCsrf.headers.get("cache-control")).toBe("no-store");
      expect(await jsonOf(noCsrf)).toMatchObject({
        version: 2,
        error: { code: "csrf_failed" },
      });

      const badOrigin = await callRoute({ path, origin: "https://evil.example", body });
      expect(badOrigin.status).toBe(403);
      expect(badOrigin.headers.get("cache-control")).toBe("no-store");
      expect(await jsonOf(badOrigin)).toMatchObject({
        version: 2,
        error: { code: "bad_origin" },
      });
    }

    expect(issueMock).not.toHaveBeenCalled();
    expect(renewMock).not.toHaveBeenCalled();
    expect(stopMock).not.toHaveBeenCalled();
  });

  it("strictly validates CreatePlanV2 and fixed pilot handles without allocating a lease", async () => {
    mockIssue();
    const cases: Array<[string, unknown, number, string]> = [
      ["unknown version", { ...audioRequest, version: 3 }, 400, "unsupported_version"],
      ["legacy policy", { ...audioRequest, mediaPolicy: "legacy-proxy" }, 400, "invalid_request"],
      ["client extra field", { ...audioRequest, url: "https://evil.example/a" }, 400, "invalid_request"],
      [
        "client media url",
        { ...audioRequest, media: { ...audioRequest.media, url: "https://evil.example/a" } },
        400,
        "invalid_media",
      ],
      [
        "header injection",
        { ...audioRequest, headers: { referer: "https://evil.example/" } },
        400,
        "invalid_request",
      ],
      [
        "device credentials",
        { ...audioRequest, device: { ...audioRequest.device, cookie: "sid=secret" } },
        400,
        "invalid_device",
      ],
      [
        "private scope",
        { ...audioRequest, media: { ...audioRequest.media, scope: "private" } },
        404,
        "media_not_found",
      ],
      [
        "wrong provider",
        { ...audioRequest, media: { ...audioRequest.media, providerId: "other" } },
        404,
        "media_not_found",
      ],
      [
        "wrong revision",
        { ...audioRequest, media: { ...audioRequest.media, providerRevision: "r2" } },
        409,
        "stale_revision",
      ],
      [
        "stream override",
        { ...audioRequest, media: { ...audioRequest.media, streamId: "stream-1" } },
        404,
        "media_not_found",
      ],
      [
        "unknown item",
        { ...audioRequest, media: { ...audioRequest.media, itemId: "playlist" } },
        404,
        "media_not_found",
      ],
    ];

    for (const [label, body, status, code] of cases) {
      const response = await callRoute({ body });
      expect(response.status, label).toBe(status);
      expect(response.headers.get("cache-control"), label).toBe("no-store");
      const payload = await jsonOf(response);
      expect(payload.version, label).toBe(2);
      expect(payload.error.code, label).toBe(code);
    }

    const invalidJson = await callRoute({ rawBody: "{" });
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.headers.get("cache-control")).toBe("no-store");
    expect((await jsonOf(invalidJson)).error.code).toBe("invalid_json");

    const arrayBody = await callRoute({ body: [] });
    expect(arrayBody.status).toBe(400);
    expect((await jsonOf(arrayBody)).error.code).toBe("invalid_request");

    expect(issueMock).not.toHaveBeenCalled();
    const valid = await callRoute({ body: audioRequest });
    expect(valid.status).toBe(200);
    expect(issueMock).toHaveBeenCalledTimes(1);
  });

  it("reuses playback-v2 decisions for unsupported devices without target or lease", async () => {
    mockIssue();

    const cases: Array<[CreatePlanV2, string]> = [
      [
        { ...audioRequest, device: { ...audioRequest.device, engine: "mse" } },
        "strict_direct_unavailable",
      ],
      [
        {
          ...videoRequest,
          device: { ...videoRequest.device, formats: ["progressive"] },
        },
        "format_unsupported",
      ],
      [
        { ...audioRequest, device: { ...audioRequest.device, capabilities: [] } },
        "cors_unavailable",
      ],
      [{ ...audioRequest, preferredKind: "native-direct" }, "native_client_required"],
    ];

    for (const [request, reason] of cases) {
      const response = await callRoute({ body: request });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const plan = await jsonOf(response);
      expect(plan.kind).toBe("unsupported");
      expect(plan.reason).toBe(reason);
      expect(plan).not.toHaveProperty("target");
      expect(plan).not.toHaveProperty("lease");
      expect(JSON.stringify(plan)).not.toContain("media.example");
      expect(JSON.stringify(plan)).not.toContain("tone.wav");
      expect(validatePlaybackPlanV2(structuredClone(plan), { now: ISSUED_AT })).toEqual(plan);
    }
  });

  it("renews and stops using validated lease references", async () => {
    const renewed: LeaseV2 = {
      id: "lease-1",
      generation: 1,
      renewAfter: ISSUED_AT + 40_000,
      expiresAt: ISSUED_AT + 180_000,
    };
    renewMock.mockResolvedValue(renewed);
    stopMock.mockResolvedValue(undefined);

    const renewResponse = await callRoute({
      path: RENEW_PATH,
      body: { version: 2, lease: leaseRef },
    });
    expect(renewResponse.status).toBe(200);
    expect(renewResponse.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(renewResponse)).toEqual({ version: 2, lease: renewed });
    expect(renewMock).toHaveBeenCalledWith(env.DB, expect.anything(), leaseRef);
    const renewAuth = renewMock.mock.calls[0][1] as AuthContext;
    expect(renewAuth.user.id).toBe("user-pilot");

    const stopResponse = await callRoute({
      path: STOP_PATH,
      body: { version: 2, lease: leaseRef },
    });
    expect(stopResponse.status).toBe(200);
    expect(stopResponse.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(stopResponse)).toEqual({ version: 2, ok: true });
    expect(stopMock).toHaveBeenCalledWith(env.DB, expect.anything(), leaseRef);
    expect(issueMock).not.toHaveBeenCalled();
  });

  it("rejects malformed renew and stop bodies without invoking lease operations", async () => {
    const cases: Array<[unknown, number, string]> = [
      [{}, 400, "unsupported_version"],
      [{ version: 1, lease: leaseRef }, 400, "unsupported_version"],
      [{ version: 2 }, 400, "invalid_lease"],
      [{ version: 2, lease: null }, 400, "invalid_lease"],
      [{ version: 2, lease: { ...leaseRef, id: "" } }, 400, "invalid_lease"],
      [{ version: 2, lease: { ...leaseRef, id: "bad/id" } }, 400, "invalid_lease"],
      [{ version: 2, lease: { ...leaseRef, generation: 0 } }, 400, "invalid_lease"],
      [{ version: 2, lease: { ...leaseRef, generation: 1.5 } }, 400, "invalid_lease"],
      [{ version: 2, lease: { ...leaseRef, expiresAt: ISSUED_AT } }, 400, "invalid_lease"],
      [{ version: 2, lease: leaseRef, extra: true }, 400, "invalid_request"],
      [[], 400, "invalid_request"],
    ];

    for (const path of [RENEW_PATH, STOP_PATH]) {
      for (const [body, status, code] of cases) {
        const response = await callRoute({ path, body });
        expect(response.status).toBe(status);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const payload = await jsonOf(response);
        expect(payload.version).toBe(2);
        expect(payload.error.code).toBe(code);
      }
      const invalidJson = await callRoute({ path, rawBody: "{" });
      expect(invalidJson.status).toBe(400);
      expect((await jsonOf(invalidJson)).error.code).toBe("invalid_json");
    }

    expect(renewMock).not.toHaveBeenCalled();
    expect(stopMock).not.toHaveBeenCalled();
  });

  it("maps lease module errors with status and code into the v2 envelope", async () => {
    issueMock.mockRejectedValueOnce(
      Object.assign(new Error("并发额度已满"), { status: 429, code: "rate_limited" }),
    );
    const limited = await callRoute({ body: audioRequest });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(limited)).toEqual({
      version: 2,
      error: { code: "rate_limited", message: "并发额度已满", requestId: "req-audio-1" },
    });

    renewMock.mockRejectedValueOnce(
      Object.assign(new Error("租约已失效"), { status: 403, code: "lease_invalid" }),
    );
    const invalidRenew = await callRoute({
      path: RENEW_PATH,
      body: { version: 2, lease: leaseRef },
    });
    expect(invalidRenew.status).toBe(403);
    expect(invalidRenew.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(invalidRenew)).toEqual({
      version: 2,
      error: { code: "lease_invalid", message: "租约已失效" },
    });

    stopMock.mockRejectedValueOnce(
      Object.assign(new Error("代次冲突"), { status: 409, code: "lease_conflict" }),
    );
    const staleStop = await callRoute({
      path: STOP_PATH,
      body: { version: 2, lease: leaseRef },
    });
    expect(staleStop.status).toBe(409);
    expect(await jsonOf(staleStop)).toEqual({
      version: 2,
      error: { code: "lease_conflict", message: "代次冲突" },
    });

    issueMock.mockRejectedValueOnce(new PlaybackV2Error("invalid_lease", "租约校验失败"));
    const playbackError = await callRoute({ body: audioRequest });
    expect(playbackError.status).toBe(400);
    expect((await jsonOf(playbackError)).error.code).toBe("invalid_lease");

    issueMock.mockRejectedValueOnce(
      new Error("internal leak https://media.example/tone.wav?token=SECRET"),
    );
    const hidden = await callRoute({ body: audioRequest });
    expect(hidden.status).toBe(500);
    expect(hidden.headers.get("cache-control")).toBe("no-store");
    const hiddenBody = await jsonOf(hidden);
    expect(hiddenBody).toEqual({
      version: 2,
      error: { code: "internal_error", message: "服务器内部错误", requestId: "req-audio-1" },
    });
    expect(JSON.stringify(hiddenBody)).not.toContain("SECRET");
    expect(JSON.stringify(hiddenBody)).not.toContain("media.example");
  });

  it("does not perform any outbound network request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("outbound fetch is forbidden in pilot route tests");
    });
    mockIssue();
    renewMock.mockResolvedValue({
      id: "lease-1",
      generation: 1,
      renewAfter: ISSUED_AT + 40_000,
      expiresAt: ISSUED_AT + 180_000,
    });
    stopMock.mockResolvedValue(undefined);

    expect((await callRoute({ body: audioRequest })).status).toBe(200);
    expect((await callRoute({ body: videoRequest })).status).toBe(200);
    expect(
      (await callRoute({ path: RENEW_PATH, body: { version: 2, lease: leaseRef } })).status,
    ).toBe(200);
    expect(
      (await callRoute({ path: STOP_PATH, body: { version: 2, lease: leaseRef } })).status,
    ).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
