import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubFrameRoutes } from "../../src/worker/routes/hghub-frame";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "frame-user" }, session: { csrf_token: "csrf" }, sessionHash: "session" })),
}));
const privacy = vi.hoisted(() => ({ requirePrivateGrant: vi.fn(async () => "grant") }));
const binding = vi.hoisted(() => ({ derivePrivacyGrantBinding: vi.fn(async () => "binding") }));
vi.mock("../../src/worker/lib/session", () => session);
vi.mock("../../src/worker/lib/privacy", () => privacy);
vi.mock("../../src/worker/lib/privacy-binding", () => binding);

const bridge = vi.fn();
const env = { HGHUB_BRIDGE: { fetch: bridge } } as unknown as Env;
const ticket = "ticket_handle_00001";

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
});

describe("HGhub controlled playback frame", () => {
  it("returns a same-origin no-store frame with exact audited CSP hosts", async () => {
    bridge.mockResolvedValueOnce(upstream({ hosts: ["media.example.com", "cdn.example.net"] }));
    const response = await hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}`), env, "/api/hghub/frame");
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response?.headers.get("content-security-policy")).toBe("default-src 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; img-src 'none'; font-src 'none'; script-src 'self'; style-src 'unsafe-inline'; media-src blob: https://media.example.com https://cdn.example.net; connect-src https://media.example.com https://cdn.example.net; worker-src 'self' blob:; frame-ancestors 'self'");
    const html = await response?.text();
    expect(html).toContain('<script src="/assets/vendor/hls.min.js"></script>');
    expect(html).toContain('<video controls playsinline preload="metadata">');
    expect(html).not.toContain("media.example.com");
    expect(html).not.toContain(ticket);
    const [url, init] = bridge.mock.calls[0] as [URL, RequestInit];
    expect(url.href).toBe("https://hghub.internal/v1/frame");
    expect(JSON.parse(String(init.body))).toEqual({ ticket });
    expect(new Headers(init.headers).get("x-mytv-user")).toBe("frame-user");
  });

  it("checks private grants before and after the bridge and sends the binding", async () => {
    bridge.mockResolvedValueOnce(upstream({ hosts: ["media.example.com"] }));
    const response = await hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}&space=private`), env, "/api/hghub/frame");
    expect(response?.status).toBe(200);
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
    expect(binding.derivePrivacyGrantBinding).toHaveBeenCalledWith(env, "grant");
    const init = bridge.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ ticket, space: "private" });
    expect(new Headers(init.headers).get("x-mytv-private-binding")).toBe("binding");
  });

  it("rejects non-opaque queries, non-public host forms, duplicates, and extra fields", async () => {
    await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=short`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 400 });
    await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}&space=normal`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 400 });
    for (const hosts of [["*.example.com"], ["https://media.example.com"], ["media.example.com:443"], ["127.0.0.1"], ["Media.example.com"], ["media.local"]]) {
      bridge.mockResolvedValueOnce(upstream({ hosts }));
      await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 502 });
    }
    bridge.mockResolvedValueOnce(upstream({ hosts: ["media.example.com", "media.example.com"] }));
    await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 502 });
    bridge.mockResolvedValueOnce(upstream({ hosts: ["media.example.com"], url: "https://secret.example" }));
    await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 502 });
  });

  it("limits hosts and fails closed on bridge errors or oversized responses", async () => {
    bridge.mockResolvedValueOnce(upstream({ hosts: Array.from({ length: 33 }, (_, i) => `media${i}.example.com`) }));
    await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 502 });
    bridge.mockResolvedValueOnce(new Response("upstream secret", { status: 403 }));
    await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 502 });
    bridge.mockResolvedValueOnce(new Response(`{"hosts":["${"a".repeat(260000)}.com"]}`, { status: 200 }));
    await expect(hghubFrameRoutes(request(`/api/hghub/frame?ticket=${ticket}`), env, "/api/hghub/frame")).rejects.toMatchObject({ status: 502 });
  });
});
