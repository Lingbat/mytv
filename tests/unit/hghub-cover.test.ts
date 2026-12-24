import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { hghubCoverRoutes } from "../../src/worker/routes/hghub-cover";
import { HGHUB_COVER_CACHE_TTL_SECONDS, hghubCoverCacheRequest, storeHghubCover } from "../../src/worker/lib/hghub-cover-cache";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  userId: "cover-user",
  requireAuth: vi.fn(async () => ({ user: { id: session.userId }, session: { csrf_token: "csrf" }, sessionHash: "session" })),
}));
const privacy = vi.hoisted(() => ({ requirePrivateGrant: vi.fn(async () => "grant") }));
const binding = vi.hoisted(() => ({ derivePrivacyGrantBinding: vi.fn(async () => "binding") }));
const safeFetch = vi.hoisted(() => ({
  assertSafeUrl: vi.fn(async (value: string) => new URL(value)),
}));
const privateImage = vi.hoisted(() => ({
  fetchPrivateImage: vi.fn(async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
    status: 200,
    headers: { "content-type": "image/png" },
  })),
}));

vi.mock("../../src/worker/lib/session", () => session);
vi.mock("../../src/worker/lib/privacy", () => privacy);
vi.mock("../../src/worker/lib/privacy-binding", () => binding);
vi.mock("../../src/worker/lib/safe-fetch", () => safeFetch);
vi.mock("../../src/worker/lib/private-image", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/worker/lib/private-image")>(),
  ...privateImage,
}));

const bridge = vi.fn();
const env = { HGHUB_BRIDGE: { fetch: bridge } } as unknown as Env;
const ticket = "cover_ticket_00001";
const cacheKey = "a".repeat(64);

class MemoryCoverCache {
  now = 0;
  entries = new Map<string, { response: Response; expiresAt: number }>();

  async match(request: Request): Promise<Response | undefined> {
    const entry = this.entries.get(request.url);
    if (!entry || entry.expiresAt <= this.now) {
      this.entries.delete(request.url);
      return undefined;
    }
    return entry.response.clone();
  }

  async put(request: Request, response: Response): Promise<void> {
    const maxAge = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1] ?? 0);
    this.entries.set(request.url, {
      response: response.clone(),
      expiresAt: this.now + maxAge * 1000,
    });
  }
}

let coverCache: MemoryCoverCache;

function request(url: string, method = "GET"): Request {
  return new Request(`https://mytv.test${url}`, { method });
}

function requestAt(origin: string, url: string): Request {
  return new Request(`${origin}${url}`);
}

function upstream(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  coverCache = new MemoryCoverCache();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("caches", { default: coverCache });
  bridge.mockReset();
  session.userId = "cover-user";
  session.requireAuth.mockClear();
  privacy.requirePrivateGrant.mockClear();
  binding.derivePrivacyGrantBinding.mockClear();
  safeFetch.assertSafeUrl.mockClear();
  privateImage.fetchPrivateImage.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

describe("HGhub cover route", () => {
  it("derives an opaque same-origin cache key", async () => {
    const keyRequest = await hghubCoverCacheRequest(request(`/api/hghub/cover?ticket=${ticket}`), "cover-user", cacheKey);
    expect(keyRequest?.url).toMatch(/^https:\/\/mytv\.test\/__mytv_internal\/hghub-cover\/[a-f0-9]{64}$/);
  });

  it("stores a bounded image with the selected lifetime", async () => {
    const keyRequest = await hghubCoverCacheRequest(request(`/api/hghub/cover?ticket=${ticket}`), "cover-user", cacheKey);
    await storeHghubCover(coverCache as unknown as Cache, keyRequest!, new Response(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      { headers: { "content-type": "image/png" } },
    ));
    expect(coverCache.entries.size).toBe(1);
  });

  it("does not cache non-image, mismatched, oversized, or failed responses", async () => {
    const keyRequest = await hghubCoverCacheRequest(request(`/api/hghub/cover?ticket=${ticket}`), "cover-user", cacheKey);
    const invalidImages = [
      new Response("<svg></svg>", { headers: { "content-type": "image/png" } }),
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { headers: { "content-type": "image/png" } }),
      new Response(new Uint8Array(4 * 1024 * 1024 + 1).fill(0x89), { headers: { "content-type": "image/png" } }),
      new Response("failed", { status: 502, headers: { "content-type": "image/png" } }),
    ];
    for (const image of invalidImages) {
      await storeHghubCover(coverCache as unknown as Cache, keyRequest!, image);
    }
    expect(coverCache.entries.size).toBe(0);
  });

  it("resolves the bridge URL server-side and returns a no-store image", async () => {
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png" }));
    const response = await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("content-type")).toBe("image/png");
    expect(safeFetch.assertSafeUrl).toHaveBeenCalledWith("https://cdn.example.org/poster.png", true, { freshDns: true });
    expect(privateImage.fetchPrivateImage).toHaveBeenCalledWith({ url: new URL("https://cdn.example.org/poster.png") });
    const [url, init] = bridge.mock.calls[0] as [URL, RequestInit];
    expect(url.href).toBe("https://hghub.internal/v1/cover");
    expect(JSON.parse(String(init.body))).toEqual({ ticket });
    expect(new Headers(init.headers).get("x-mytv-user")).toBe("cover-user");
    expect(await response?.arrayBuffer()).toEqual(new Uint8Array([1, 2, 3]).buffer);
  });

  it("checks private authorization before bridge access and before returning the image", async () => {
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/private.png" }));
    const response = await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}&space=private`), env, "/api/hghub/cover");
    expect(response?.status).toBe(200);
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
    expect(binding.derivePrivacyGrantBinding).toHaveBeenCalledWith(env, "grant");
    const init = bridge.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ ticket, space: "private" });
    expect(new Headers(init.headers).get("x-mytv-private-binding")).toBe("binding");
  });

  it("rejects client URLs, malformed tickets, unsafe bridge URLs, and extra bridge fields", async () => {
    await expect(hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}&url=https://client.example`), env, "/api/hghub/cover")).rejects.toMatchObject({ status: 400 });
    await expect(hghubCoverRoutes(request("/api/hghub/cover?ticket=short"), env, "/api/hghub/cover")).rejects.toMatchObject({ status: 400 });

    bridge.mockResolvedValueOnce(upstream({ url: "http://cdn.example.org/poster.png" }));
    await expect(hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover")).rejects.toMatchObject({ status: 502 });
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png", secret: "leak" }));
    await expect(hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover")).rejects.toMatchObject({ status: 502 });
    expect(privateImage.fetchPrivateImage).not.toHaveBeenCalled();
  });

  it("fails closed on bridge errors and does not expose upstream URLs", async () => {
    bridge.mockResolvedValueOnce(new Response("https://secret.example/private.png", { status: 403 }));
    await expect(hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover")).rejects.toMatchObject({ status: 502 });
    expect(privateImage.fetchPrivateImage).not.toHaveBeenCalled();
  });

  it("checks auth and the bridge ticket on every request before reusing an image", async () => {
    const putSpy = vi.spyOn(coverCache, "put");
    const matchSpy = vi.spyOn(coverCache, "match");
    bridge.mockImplementation(async () => upstream({ url: "https://cdn.example.org/poster.png", cacheKey }));
    const first = await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    expect(matchSpy).toHaveBeenCalledTimes(1);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(coverCache.entries.size).toBe(1);
    const second = await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");

    expect(first?.headers.get("cache-control")).toBe("no-store");
    expect(second?.headers.get("cache-control")).toBe("no-store");
    expect(session.requireAuth).toHaveBeenCalledTimes(2);
    expect(bridge).toHaveBeenCalledTimes(2);
    expect(privateImage.fetchPrivateImage).toHaveBeenCalledTimes(1);
    expect(coverCache.entries.size).toBe(1);
    const cachedRequestUrl = [...coverCache.entries.keys()][0];
    expect(cachedRequestUrl).toMatch(/^https:\/\/mytv\.test\/__mytv_internal\/hghub-cover\/[a-f0-9]{64}$/);
    expect(cachedRequestUrl).not.toContain(ticket);
    expect(cachedRequestUrl).not.toContain("cdn.example.org");
    expect([...coverCache.entries.values()][0].response.headers.get("cache-control"))
      .toBe(`public, max-age=${HGHUB_COVER_CACHE_TTL_SECONDS}`);
  });

  it("separates cache entries by site, account, and bridge cache key", async () => {
    let currentCacheKey = cacheKey;
    bridge.mockImplementation(async () => upstream({ url: "https://cdn.example.org/poster.png", cacheKey: currentCacheKey }));

    await hghubCoverRoutes(requestAt("https://mytv.test", `/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    await hghubCoverRoutes(requestAt("https://mytv.test", `/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    await hghubCoverRoutes(requestAt("https://other-mytv.test", `/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    session.userId = "another-account";
    await hghubCoverRoutes(requestAt("https://mytv.test", `/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    currentCacheKey = "b".repeat(64);
    await hghubCoverRoutes(requestAt("https://mytv.test", `/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");

    expect(privateImage.fetchPrivateImage).toHaveBeenCalledTimes(4);
    expect(coverCache.entries.size).toBe(4);
    expect(new Set(coverCache.entries.keys()).size).toBe(4);
  });

  it("bypasses missing or invalid keys and all private-space requests", async () => {
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png", cacheKey }));
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");

    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png" }));
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png", cacheKey: "bad-key" }));
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/private.png", cacheKey }));
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}&space=private`), env, "/api/hghub/cover");
    for (const coverHours of [0, 169, 1.5, "24", null]) {
      bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png", cacheKey, coverHours }));
      await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    }

    expect(privateImage.fetchPrivateImage).toHaveBeenCalledTimes(9);
    expect(coverCache.entries.size).toBe(1);
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
  });

  it.each([1, 24, 168])("uses the Bridge coverHours value of %i", async (coverHours) => {
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png", cacheKey, coverHours }));
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    expect([...coverCache.entries.values()][0]?.response.headers.get("cache-control"))
      .toBe(`public, max-age=${coverHours * 60 * 60}`);
  });

  it("expires entries after 72 hours and rejects revoked tickets despite a cache hit", async () => {
    bridge.mockImplementation(async () => upstream({ url: "https://cdn.example.org/poster.png", cacheKey }));
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    coverCache.now += (HGHUB_COVER_CACHE_TTL_SECONDS - 1) * 1000;
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    expect(privateImage.fetchPrivateImage).toHaveBeenCalledTimes(1);

    coverCache.now += 1000;
    await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    expect(privateImage.fetchPrivateImage).toHaveBeenCalledTimes(2);

    bridge.mockResolvedValueOnce(new Response("denied", { status: 403 }));
    await expect(hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover"))
      .rejects.toMatchObject({ status: 502 });
    expect(privateImage.fetchPrivateImage).toHaveBeenCalledTimes(2);
  });

  it("continues serving a validated image when cache lookup or write fails", async () => {
    vi.stubGlobal("caches", {
      default: {
        match: vi.fn(async () => { throw new Error("cache unavailable"); }),
        put: vi.fn(async () => { throw new Error("cache unavailable"); }),
      },
    });
    bridge.mockResolvedValueOnce(upstream({ url: "https://cdn.example.org/poster.png", cacheKey }));

    const response = await hghubCoverRoutes(request(`/api/hghub/cover?ticket=${ticket}`), env, "/api/hghub/cover");
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(privateImage.fetchPrivateImage).toHaveBeenCalledTimes(1);
  });
});
