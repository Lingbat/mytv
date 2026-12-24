import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubRoutes } from "../../src/worker/routes/hghub";
import { hghubAdminRoutes } from "../../src/worker/routes/hghub-admin";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "library-user", role: "user" } })),
  requireAdmin: vi.fn(async () => ({ user: { id: "library-admin", role: "admin" } })),
  requireCsrf: vi.fn(async () => {}),
}));
const privacy = vi.hoisted(() => ({
  requirePrivateGrant: vi.fn(async () => "grant-id"),
}));
const binding = vi.hoisted(() => ({ derivePrivacyGrantBinding: vi.fn(async () => "b".repeat(43)) }));
const audit = vi.hoisted(() => ({ writeAudit: vi.fn(async () => {}) }));
vi.mock("../../src/worker/lib/session", () => session);
vi.mock("../../src/worker/lib/privacy", () => privacy);
vi.mock("../../src/worker/lib/privacy-binding", () => binding);
vi.mock("../../src/worker/lib/audit", () => audit);

const HANDLE = "media_handle_000001";
const KEY = "a".repeat(64);
const TICKET = "a".repeat(32);
const HOST = "media.example.com";
type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function request(path: string, body: object): Request {
  return new Request(`https://mytv.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf" },
    body: JSON.stringify(body),
  });
}

function routedEnv(fetch: Fetcher): Env {
  return {
    HGHUB_BRIDGE: { fetch } as any,
  } as Env;
}

async function body(response: Response | null): Promise<any> {
  return response ? response.json() : null;
}

beforeEach(() => {
  session.requireAuth.mockReset().mockResolvedValue({ user: { id: "library-user", role: "user" } });
  session.requireAdmin.mockReset().mockResolvedValue({ user: { id: "library-admin", role: "admin" } });
  session.requireCsrf.mockClear();
  privacy.requirePrivateGrant.mockClear();
  binding.derivePrivacyGrantBinding.mockClear();
  audit.writeAudit.mockClear();
});

describe("HGhub 普通收藏和重开详情", () => {
  it("forwards the four library actions and validates persisted row fields", async () => {
    const item = { key: KEY, provider: "demo.source", title: "片名", tracking: true, updatedAt: 1_800_000_000_123, available: true, episodeCount: 8 };
    for (const input of [
      { action: "list" },
      { action: "save", provider: "demo.source", id: HANDLE, tracking: true },
      { action: "remove", key: KEY },
      { action: "track", key: KEY, tracking: false },
    ]) {
      let forwarded: { url: string; init?: RequestInit } | undefined;
      const fetch = vi.fn<Fetcher>(async (url, init) => {
        forwarded = { url: String(url), init };
        return Response.json({ items: [item] });
      });
      const response = await hghubRoutes(request("/api/hghub/library", input), routedEnv(fetch), "/api/hghub/library");
      expect(await body(response)).toEqual({ items: [item] });
      expect(forwarded?.url).toBe("https://hghub.internal/v1/library");
      expect(JSON.parse(String(forwarded?.init?.body))).toEqual(input);
      expect(new Headers(forwarded?.init?.headers).get("x-mytv-user")).toBe("library-user");
      expect(new Headers(forwarded?.init?.headers).has("x-mytv-private-binding")).toBe(false);
    }
  });

  it("rejects private scope and malformed actions or library records", async () => {
    const unused = vi.fn<Fetcher>(async () => Response.json({ items: [] }));
    await expect(hghubRoutes(request("/api/hghub/library", { action: "list", space: "private" }), routedEnv(unused), "/api/hghub/library"))
      .rejects.toMatchObject({ status: 400 });
    await expect(hghubRoutes(request("/api/hghub/library", { action: "save", provider: "demo", id: HANDLE, tracking: 1 }), routedEnv(unused), "/api/hghub/library"))
      .rejects.toMatchObject({ status: 400 });
    await expect(hghubRoutes(request("/api/hghub/library", { action: "remove", key: KEY.toUpperCase() }), routedEnv(unused), "/api/hghub/library"))
      .rejects.toMatchObject({ status: 400 });

    const invalid = vi.fn<Fetcher>(async () => Response.json({ items: [{ key: KEY, provider: "demo", title: "片名", tracking: false, updatedAt: 1.5, available: true, episodeCount: 0 }] }));
    await expect(hghubRoutes(request("/api/hghub/library", { action: "list" }), routedEnv(invalid), "/api/hghub/library"))
      .rejects.toMatchObject({ status: 502 });
    expect(unused).not.toHaveBeenCalled();
  });

  it("reopens a saved key into a fresh detail handle and permits detail library matching", async () => {
    const detail = { id: HANDLE, provider: "demo.source", title: "片名", libraryKey: KEY, playlists: [] };
    const fetch = vi.fn<Fetcher>(async () => Response.json(detail));
    const reopened = await hghubRoutes(request("/api/hghub/reopen", { key: KEY }), routedEnv(fetch), "/api/hghub/reopen");
    expect(await body(reopened)).toEqual({ provider: "demo.source", id: HANDLE, title: "片名", description: "", playlists: [], libraryKey: KEY });
    expect(String(fetch.mock.calls[0][0])).toBe("https://hghub.internal/v1/reopen");
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ key: KEY });

    const normalDetail = { id: HANDLE, title: "片名", libraryKey: KEY, playlists: [] };
    const detailResponse = await hghubRoutes(request("/api/hghub/detail", { provider: "demo.source", id: HANDLE }), routedEnv(vi.fn(async () => Response.json(normalDetail))), "/api/hghub/detail");
    expect(await body(detailResponse)).toMatchObject({ id: HANDLE, libraryKey: KEY });
    await expect(hghubRoutes(request("/api/hghub/reopen", { key: KEY, space: "private" }), routedEnv(fetch), "/api/hghub/reopen"))
      .rejects.toMatchObject({ status: 400 });
  });
});

describe("HGhub 播放候选授权", () => {
  it("returns resolve candidate details only to an admin on the bridge flow", async () => {
    const upstream = () => new Response(JSON.stringify({
      error: { code: "host_not_allowed", message: "来源暂不可用" },
      candidateTicket: TICKET, host: HOST, kind: "entry",
    }), { status: 422, headers: { "content-type": "application/json" } });
    const path = "/api/hghub/resolve";
    const input = { provider: "demo.source", mediaId: HANDLE, playlistId: HANDLE, episodeId: HANDLE };

    session.requireAuth.mockResolvedValueOnce({ user: { id: "library-user", role: "user" } });
    await expect(hghubRoutes(request(path, input), routedEnv(vi.fn(async () => upstream())), path))
      .rejects.toMatchObject({ status: 422, details: undefined });

    session.requireAuth.mockResolvedValueOnce({ user: { id: "library-admin", role: "admin" } });
    await expect(hghubRoutes(request(path, input), routedEnv(vi.fn(async () => upstream())), path))
      .rejects.toMatchObject({ status: 422, details: { candidateTicket: TICKET, host: HOST, kind: "entry" } });
  });

  it("returns observed segment candidate metadata and checks it before exposing", async () => {
    const path = "/api/hghub/observe";
    const fetch = vi.fn<Fetcher>(async () => Response.json({ ok: true, candidateTicket: TICKET, host: HOST, kind: "segment" }));
    session.requireAuth.mockResolvedValueOnce({ user: { id: "library-admin", role: "admin" } });
    const response = await hghubRoutes(request(path, { ticket: HANDLE, host: HOST }), routedEnv(fetch), path);
    expect(await body(response)).toEqual({ ok: true, candidateTicket: TICKET, host: HOST, kind: "segment" });
  });

  it("approves a recorded candidate through admin, CSRF, and optional live PIN checks", async () => {
    const responseValue = { ok: true, kind: "entry", host: HOST };
    const fetch = vi.fn<Fetcher>(async () => Response.json(responseValue));
    const response = await hghubAdminRoutes(request("/api/admin/hghub", { action: "approveCandidate", candidateTicket: TICKET, kind: "entry" }), routedEnv(fetch), "/api/admin/hghub");
    expect(await body(response)).toEqual(responseValue);
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get("x-mytv-admin")).toBe("1");
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ action: "approveCandidate", candidateTicket: TICKET, kind: "entry" });
    expect(audit.writeAudit).toHaveBeenCalledWith(expect.anything(), "library-admin", "hghub.approveCandidate", "hghub_plugin", null, { space: "normal" });

    const privateFetch = vi.fn<Fetcher>(async () => Response.json({ ok: true, kind: "segment", host: HOST }));
    const privateResponse = await hghubAdminRoutes(request("/api/admin/hghub", { action: "approveCandidate", candidateTicket: TICKET, kind: "segment", space: "private" }), routedEnv(privateFetch), "/api/admin/hghub");
    expect(await body(privateResponse)).toEqual({ ok: true, kind: "segment", host: HOST });
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
    expect(new Headers(privateFetch.mock.calls[0][1]?.headers).get("x-mytv-private-binding")).toBe("b".repeat(43));
  });

  it("stops before forwarding when admin, CSRF, or the post-action PIN check fails", async () => {
    const fetch = vi.fn<Fetcher>(async () => Response.json({ ok: true, kind: "entry", host: HOST }));
    const path = "/api/admin/hghub";
    const publicBody = { action: "approveCandidate", candidateTicket: TICKET, kind: "entry" };
    session.requireAdmin.mockRejectedValueOnce(Object.assign(new Error("forbidden"), { status: 403 }));
    await expect(hghubAdminRoutes(request(path, publicBody), routedEnv(fetch), path)).rejects.toMatchObject({ status: 403 });
    session.requireCsrf.mockRejectedValueOnce(Object.assign(new Error("csrf"), { status: 403 }));
    await expect(hghubAdminRoutes(request(path, publicBody), routedEnv(fetch), path)).rejects.toMatchObject({ status: 403 });
    expect(fetch).not.toHaveBeenCalled();

    privacy.requirePrivateGrant.mockResolvedValueOnce("grant-id").mockRejectedValueOnce(Object.assign(new Error("locked"), { status: 403 }));
    await expect(hghubAdminRoutes(request(path, { ...publicBody, space: "private" }), routedEnv(fetch), path)).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(audit.writeAudit).not.toHaveBeenCalled();
  });

  it("rejects caller-selected hosts, invalid tickets, and mismatched approval results", async () => {
    const fetch = vi.fn<Fetcher>(async () => Response.json({ ok: true, kind: "entry", host: HOST }));
    await expect(hghubAdminRoutes(request("/api/admin/hghub", { action: "approveCandidate", candidateTicket: TICKET, kind: "entry", host: "attacker.example" }), routedEnv(fetch), "/api/admin/hghub"))
      .rejects.toMatchObject({ status: 400 });
    await expect(hghubAdminRoutes(request("/api/admin/hghub", { action: "approveCandidate", candidateTicket: "short", kind: "entry" }), routedEnv(fetch), "/api/admin/hghub"))
      .rejects.toMatchObject({ status: 400 });
    const mismatched = vi.fn<Fetcher>(async () => Response.json({ ok: true, kind: "segment", host: HOST }));
    await expect(hghubAdminRoutes(request("/api/admin/hghub", { action: "approveCandidate", candidateTicket: TICKET, kind: "entry" }), routedEnv(mismatched), "/api/admin/hghub"))
      .rejects.toMatchObject({ status: 502 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
