import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubAdminRoutes } from "../../src/worker/routes/hghub-admin";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({ user: { id: "admin-user", role: "admin" }, session: { csrf_token: "csrf" }, sessionHash: "session-hash" })),
  requireCsrf: vi.fn(async () => {}),
}));
const privacy = vi.hoisted(() => ({ requirePrivateGrant: vi.fn(async () => "private-grant") }));
const binding = vi.hoisted(() => ({ derivePrivacyGrantBinding: vi.fn(async () => "private-binding") }));
const audit = vi.hoisted(() => ({ writeAudit: vi.fn(async () => {}) }));
vi.mock("../../src/worker/lib/session", () => session);
vi.mock("../../src/worker/lib/privacy", () => privacy);
vi.mock("../../src/worker/lib/privacy-binding", () => binding);
vi.mock("../../src/worker/lib/audit", () => audit);

const stats = {
  enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72,
  hits: 10, misses: 3, entries: 5, bytes: 2048, memoryBytes: 1024, refreshes: 2, coalesced: 1,
};
const env = { HGHUB_BRIDGE: { fetch: vi.fn() } } as unknown as Env;

function request(body: unknown): Request {
  return new Request("https://mytv.test/api/admin/hghub", {
    method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "csrf" }, body: JSON.stringify(body),
  });
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  session.requireAdmin.mockClear(); session.requireCsrf.mockClear();
  privacy.requirePrivateGrant.mockClear(); binding.derivePrivacyGrantBinding.mockClear(); audit.writeAudit.mockClear();
  (env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>).mockReset();
});

describe("HGhub ordinary cache administration route", () => {
  it.each([
    [{ action: "cacheStats" }, { action: "cacheStats" }],
    [{ action: "cacheClear" }, { action: "cacheClear" }],
    [{ action: "cacheClear", expired: true }, { action: "cacheClear", expired: true }],
    [{ action: "cacheClear", id: "demo.source" }, { action: "cacheClear", id: "demo.source" }],
    [{ action: "cacheConfig", enabled: false, diskMB: 2048, memoryMB: 64, coverHours: 168 }, { action: "cacheConfig", enabled: false, diskMB: 2048, memoryMB: 64, coverHours: 168 }],
    [{ action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, searchHours: 6, homeHours: 3, detailMinutes: 30 }, { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, searchHours: 6, homeHours: 3, detailMinutes: 30 }],
    [{ action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, searchHours: 24 }, { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, searchHours: 24 }],
  ])("forwards %j to the fixed manage service and returns the complete statistics shape", async (body, forwarded) => {
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(response(stats));
    const result = await hghubAdminRoutes(request(body), env, "/api/admin/hghub");
    expect(await result?.json()).toEqual(stats);
    const [url, init] = bridge.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe("/v1/manage");
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
    expect(JSON.parse(String(init.body))).toEqual(forwarded);
    expect(new Headers(init.headers).get("x-mytv-admin")).toBe("1");
    expect(new Headers(init.headers).get("x-mytv-private-binding")).toBeNull();
    expect(privacy.requirePrivateGrant).not.toHaveBeenCalled();
    expect(binding.derivePrivacyGrantBinding).not.toHaveBeenCalled();
    if (body.action === "cacheStats" || body.action === "cacheConfig") {
      expect(audit.writeAudit).toHaveBeenCalledWith(env, "admin-user", `hghub.${body.action}`, "hghub_plugin", null, { space: "normal" });
    }
  });

  it("validates clear selectors and every configuration bound before forwarding", async () => {
    const invalid = [
      { action: "cacheClear", id: "demo.source", expired: true },
      { action: "cacheClear", id: "bad/id" },
      { action: "cacheClear", expired: false },
      { action: "cacheClear", id: "demo.source", extra: 1 },
      { action: "cacheStats", space: "private" },
      { action: "cacheConfig", enabled: 1, diskMB: 512, memoryMB: 16, coverHours: 72 },
      { action: "cacheConfig", enabled: true, diskMB: 31, memoryMB: 16, coverHours: 72 },
      { action: "cacheConfig", enabled: true, diskMB: 2049, memoryMB: 16, coverHours: 72 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 0, coverHours: 72 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 169 },
      { action: "cacheConfig", enabled: true, diskMB: 512.5, memoryMB: 16, coverHours: 72 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, searchHours: 0 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, searchHours: 25 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, homeHours: -1 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, homeHours: 25 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, detailMinutes: 4 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, detailMinutes: 1441 },
      { action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, detailMinutes: 30.5 },
    ];
    for (const body of invalid) {
      await expect(hghubAdminRoutes(request(body), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400 });
    }
    expect(env.HGHUB_BRIDGE!.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { ...stats, extra: "private-data" },
    { ...stats, bytes: -1 },
    { ...stats, hits: 1.5 },
    { ...stats, memoryMB: 65 },
    { ...stats, searchHours: 0 },
    { ...stats, homeHours: 25 },
    { ...stats, detailMinutes: 4 },
    { ...stats, detailMinutes: 1441 },
    Object.fromEntries(Object.keys(stats).filter(key => key !== "coalesced").map(key => [key, stats[key as keyof typeof stats]])),
  ])("rejects incomplete or invalid upstream cache statistics", async malformed => {
    (env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(response(malformed));
    await expect(hghubAdminRoutes(request({ action: "cacheStats" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 502 });
  });

  it("returns optional cache-duration statistics while keeping old responses valid", async () => {
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    const currentStats = { ...stats, searchHours: 6, homeHours: 3, detailMinutes: 30 };
    bridge.mockResolvedValueOnce(response(currentStats));
    const current = await hghubAdminRoutes(request({ action: "cacheStats" }), env, "/api/admin/hghub");
    expect(await current?.json()).toEqual(currentStats);

    const partialStats = { ...stats, searchHours: 24 };
    bridge.mockResolvedValueOnce(response(partialStats));
    const partial = await hghubAdminRoutes(request({ action: "cacheStats" }), env, "/api/admin/hghub");
    expect(await partial?.json()).toEqual(partialStats);
  });

  it("audits cache changes without exposing upstream error details", async () => {
    const bridge = env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(response(stats));
    await hghubAdminRoutes(request({ action: "cacheClear", id: "demo.source" }), env, "/api/admin/hghub");
    expect(audit.writeAudit).toHaveBeenCalledWith(env, "admin-user", "hghub.cacheClear", "hghub_plugin", "demo.source", { space: "normal" });
    bridge.mockResolvedValueOnce(new Response("sensitive internal detail", { status: 503 }));
    await expect(hghubAdminRoutes(request({ action: "cacheStats" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 502 });
  });
});
