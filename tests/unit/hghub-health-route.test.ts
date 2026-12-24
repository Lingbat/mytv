import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubHealthRoutes } from "../../src/worker/routes/hghub-health";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({ user: { id: "admin-user", role: "admin" }, session: { csrf_token: "csrf" }, sessionHash: "session-hash" })),
  requireCsrf: vi.fn(async () => {}),
}));
const privacy = vi.hoisted(() => ({ requirePrivateGrant: vi.fn(async () => "private-grant") }));
const binding = vi.hoisted(() => ({ derivePrivacyGrantBinding: vi.fn(async () => "private-binding") }));
vi.mock("../../src/worker/lib/session", () => session);
vi.mock("../../src/worker/lib/privacy", () => privacy);
vi.mock("../../src/worker/lib/privacy-binding", () => binding);

const env = { HGHUB_BRIDGE: { fetch: vi.fn() }, SIGNING_SECRET: "test-secret" } as unknown as Env;

function request(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://mytv.test/api/admin/hghub/health", {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf", ...headers },
    body: JSON.stringify(body),
  });
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const ready = {
  stage: "ready",
  code: "ok",
  elapsedMs: 321,
  items: 4,
  playlists: 2,
  steps: [
    { stage: "home", ms: 40 },
    { stage: "categories", ms: 50 },
    { stage: "list", ms: 60 },
    { stage: "detail", ms: 70 },
    { stage: "resolve", ms: 101 },
  ],
  candidates: ["media.example.com", "cdn.example.com"],
};

beforeEach(() => {
  session.requireAdmin.mockClear();
  session.requireCsrf.mockClear();
  privacy.requirePrivateGrant.mockClear();
  binding.derivePrivacyGrantBinding.mockClear();
  (env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>).mockReset();
});

describe("HGhub health route", () => {
  it("authenticates, forwards the fixed diagnose request, and filters the exact result", async () => {
    const body = { id: "demo.source", revision: "rev-1" };
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(response(ready));
    const result = await hghubHealthRoutes(request(body), env, "/api/admin/hghub/health");
    expect(await result?.json()).toEqual(ready);
    expect(result?.headers.get("cache-control")).toBe("no-store");
    const [url, init] = bridge.mock.calls[0] as [URL, RequestInit];
    expect(url.href).toBe("https://hghub.internal/v1/diagnose");
    const headers = new Headers(init.headers);
    expect(headers.get("x-mytv-admin")).toBe("1");
    expect(headers.get("x-mytv-catalog")).toBe("2");
    expect(headers.get("x-mytv-user")).toBe("admin-user");
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  it("binds private space before and after the bridge call", async () => {
    const target = { HGHUB_BRIDGE: { fetch: vi.fn() }, SIGNING_SECRET: "test-secret" } as unknown as Env;
    const body = { id: "adult.source", revision: "rev-2", space: "private" };
    const bridge = target.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(response({ ...ready, candidates: ["adult.example.com"] }));
    const result = await hghubHealthRoutes(request(body), target, "/api/admin/hghub/health");
    expect(await result?.json()).toMatchObject({ stage: "ready", code: "ok" });
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
    const init = bridge.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("x-mytv-private-binding")).toBe("private-binding");
  });

  it("rejects malformed requests, unsafe candidates, invalid enums, and fake ready results", async () => {
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    await expect(hghubHealthRoutes(request({ id: "demo.source", revision: "r", extra: true }), env, "/api/admin/hghub/health")).rejects.toMatchObject({ status: 400 });
    await expect(hghubHealthRoutes(request({ id: "demo.source", revision: "r", space: "normal" }), env, "/api/admin/hghub/health")).rejects.toMatchObject({ status: 400 });
    bridge.mockResolvedValueOnce(response({ ...ready, candidates: ["https://media.example.com/path"] }));
    await expect(hghubHealthRoutes(request({ id: "demo.source", revision: "r" }), env, "/api/admin/hghub/health")).rejects.toMatchObject({ status: 502 });
    bridge.mockResolvedValueOnce(response({ ...ready, code: "secret" }));
    await expect(hghubHealthRoutes(request({ id: "demo.source", revision: "r" }), env, "/api/admin/hghub/health")).rejects.toMatchObject({ status: 502 });
    bridge.mockResolvedValueOnce(response({ ...ready, stage: "ready", steps: [] }));
    await expect(hghubHealthRoutes(request({ id: "demo.source", revision: "r" }), env, "/api/admin/hghub/health")).rejects.toMatchObject({ status: 502 });
  });

  it("rejects upstream failures, oversized responses, and does not expose upstream text", async () => {
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(new Response("private upstream detail", { status: 503 }));
    await expect(hghubHealthRoutes(request({ id: "demo.source", revision: "r" }), env, "/api/admin/hghub/health")).rejects.toMatchObject({ status: 502, code: "hghub_health_unavailable" });
    bridge.mockResolvedValueOnce(new Response(`{"stage":"home","code":"ok","elapsedMs":1,"items":0,"playlists":0,"steps":[],"candidates":[${"\"a.example.com\",".repeat(5000)}]}`, { status: 200 }));
    await expect(hghubHealthRoutes(request({ id: "demo.source", revision: "r" }), env, "/api/admin/hghub/health")).rejects.toMatchObject({ status: 502 });
  });

  it.each([
    ["stale", "home"],
    ["busy", "home"],
    ["no_home", "home"],
  ] as const)("accepts %s with an empty step list", async (code, stage) => {
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(response({ stage, code, elapsedMs: 12, items: 0, playlists: 0, steps: [], candidates: [] }));
    const result = await hghubHealthRoutes(request({ id: "demo.source", revision: "r" }), env, "/api/admin/hghub/health");
    await expect(result?.json()).resolves.toEqual({ stage, code, elapsedMs: 12, items: 0, playlists: 0, steps: [], candidates: [] });
  });

  it.each([
    ["categories", "list", "detail", "resolve"],
    ["home", "categories", "list", "detail", "resolve"],
  ] as const)("accepts the %s diagnostic path", async (...path) => {
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    const steps = path.map((stage, index) => ({ stage, ms: index + 1 }));
    bridge.mockResolvedValueOnce(response({ stage: "ready", code: "ok", elapsedMs: path.length, items: 1, playlists: 1, steps, candidates: ["media.example.com"] }));
    const result = await hghubHealthRoutes(request({ id: "demo.source", revision: "r" }), env, "/api/admin/hghub/health");
    await expect(result?.json()).resolves.toMatchObject({ stage: "ready", code: "ok", steps });
  });
});
