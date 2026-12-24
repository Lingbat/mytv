import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubCoverRoutes } from "../../src/worker/routes/hghub-cover";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "cover-user" }, session: { csrf_token: "csrf" }, sessionHash: "session" })),
}));
const privacy = vi.hoisted(() => ({ requirePrivateGrant: vi.fn(async () => "grant") }));
const binding = vi.hoisted(() => ({ derivePrivacyGrantBinding: vi.fn(async () => "binding") }));
const safeFetch = vi.hoisted(() => ({
  assertSafeUrl: vi.fn(async (value: string) => new URL(value)),
}));
const privateImage = vi.hoisted(() => ({
  fetchPrivateImage: vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { "content-type": "image/png" },
  })),
}));

vi.mock("../../src/worker/lib/session", () => session);
vi.mock("../../src/worker/lib/privacy", () => privacy);
vi.mock("../../src/worker/lib/privacy-binding", () => binding);
vi.mock("../../src/worker/lib/safe-fetch", () => safeFetch);
vi.mock("../../src/worker/lib/private-image", () => privateImage);

const bridge = vi.fn();
const env = { HGHUB_BRIDGE: { fetch: bridge } } as unknown as Env;
const ticket = "cover_ticket_00001";

function request(url: string, method = "GET"): Request {
  return new Request(`https://mytv.test${url}`, { method });
}

function upstream(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  bridge.mockReset();
  session.requireAuth.mockClear();
  privacy.requirePrivateGrant.mockClear();
  binding.derivePrivacyGrantBinding.mockClear();
  safeFetch.assertSafeUrl.mockClear();
  privateImage.fetchPrivateImage.mockClear();
});

describe("HGhub cover route", () => {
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
});
