import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubDistributionRoutes } from "../../src/worker/routes/hghub-distribution";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({ user: { id: "admin-user", role: "admin" }, session: { csrf_token: "csrf" }, sessionHash: "session" })),
  requireCsrf: vi.fn(async () => {}),
}));
const privacy = vi.hoisted(() => ({ requirePrivateGrant: vi.fn(async () => "grant") }));
const binding = vi.hoisted(() => ({ derivePrivacyGrantBinding: vi.fn(async () => "binding") }));
const safeFetch = vi.hoisted(() => ({ safeFetchText: vi.fn() }));
vi.mock("../../src/worker/lib/session", () => session);
vi.mock("../../src/worker/lib/privacy", () => privacy);
vi.mock("../../src/worker/lib/privacy-binding", () => binding);
vi.mock("../../src/worker/lib/safe-fetch", () => safeFetch);

const env = { HGHUB_BRIDGE: { fetch: vi.fn() } } as unknown as Env;
const path = "/api/admin/hghub/distribution";

function request(body: unknown, method = "POST"): Request {
  return new Request(`https://mytv.test${path}`, { method, headers: { "content-type": "application/json", "x-csrf-token": "csrf" }, body: method === "POST" ? JSON.stringify(body) : undefined });
}

function fetched(text: string, finalUrl = "https://cdn.example.com/manifest.json", encoding = "utf-8") {
  return { text, finalUrl, encoding };
}

beforeEach(() => {
  session.requireAdmin.mockClear();
  session.requireCsrf.mockClear();
  privacy.requirePrivateGrant.mockClear();
  binding.derivePrivacyGrantBinding.mockClear();
  safeFetch.safeFetchText.mockReset();
});

describe("HGhub distribution preview", () => {
  it("returns normalized manifest plugins with relative URLs and no-store", async () => {
    safeFetch.safeFetchText.mockResolvedValueOnce(fetched(JSON.stringify({ plugins: [{ id: "demo.source", name: "Demo", version: "1.0.0", url: "./plugins/demo.js", mature: false }] })));
    const response = await hghubDistributionRoutes(request({ url: "https://repo.example.com/catalog/manifest.json" }), { ...env }, path);
    expect(await response?.json()).toEqual({ plugins: [{ id: "demo.source", name: "Demo", version: "1.0.0", url: "https://cdn.example.com/manifest.json".replace("manifest.json", "plugins/demo.js") }] });
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(safeFetch.safeFetchText).toHaveBeenCalledWith("https://repo.example.com/catalog/manifest.json", { httpsOnly: true, maxBytes: 2 * 1024 * 1024, timeoutMs: 12_000 });
  });

  it("returns a UTF-8 single-file code preview without executing or saving it", async () => {
    const code = "export default function source() { return { id: 'demo' }; }";
    safeFetch.safeFetchText.mockResolvedValueOnce(fetched(code, "https://repo.example.com/plugins/demo.js"));
    const response = await hghubDistributionRoutes(request({ url: "https://repo.example.com/plugins/demo.js" }), env, path);
    expect(await response?.json()).toEqual({ code });
    expect(safeFetch.safeFetchText).toHaveBeenCalledTimes(1);
  });

  it("keeps private authorization around the fetch and sends only the binding", async () => {
    safeFetch.safeFetchText.mockResolvedValueOnce(fetched("code", "https://repo.example.com/demo.js"));
    const response = await hghubDistributionRoutes(request({ url: "https://repo.example.com/demo.js", space: "private" }), env, path);
    expect(response?.status).toBe(200);
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
    expect(binding.derivePrivacyGrantBinding).not.toHaveBeenCalled();
    expect(safeFetch.safeFetchText).toHaveBeenCalledWith("https://repo.example.com/demo.js", { httpsOnly: true, maxBytes: 2 * 1024 * 1024, timeoutMs: 12_000 });
  });

  it("rejects credentials, query/hash, non-HTTPS, extra fields, malformed manifests and non-UTF8 text", async () => {
    for (const url of [
      "http://repo.example.com/manifest.json",
      "https://user:pass@repo.example.com/manifest.json",
      "https://repo.example.com/manifest.json?token=secret",
      "https://repo.example.com/manifest.json#fragment",
    ]) {
      await expect(hghubDistributionRoutes(request({ url }), env, path)).rejects.toMatchObject({ status: 400 });
    }
    await expect(hghubDistributionRoutes(request({ url: "https://repo.example.com/manifest.json", extra: "x" }), env, path)).rejects.toMatchObject({ status: 400 });
    safeFetch.safeFetchText.mockResolvedValueOnce(fetched(JSON.stringify({ plugins: [{ id: "bad id", name: "Bad", version: "1", url: "./bad.js" }] })));
    await expect(hghubDistributionRoutes(request({ url: "https://repo.example.com/manifest.json" }), env, path)).rejects.toMatchObject({ status: 422 });
    safeFetch.safeFetchText.mockResolvedValueOnce(fetched("code", "https://repo.example.com/demo.js", "gb18030"));
    await expect(hghubDistributionRoutes(request({ url: "https://repo.example.com/demo.js" }), env, path)).rejects.toMatchObject({ status: 422 });
  });

  it("enforces 500 manifest entries and 1 MiB manifest size", async () => {
    safeFetch.safeFetchText.mockResolvedValueOnce(fetched(JSON.stringify({ plugins: Array.from({ length: 501 }, (_, i) => ({ id: `p${i}`, name: "P", version: "1", url: `./p${i}.js` })) })));
    await expect(hghubDistributionRoutes(request({ url: "https://repo.example.com/manifest.json" }), env, path)).rejects.toMatchObject({ status: 422 });
    safeFetch.safeFetchText.mockResolvedValueOnce(fetched(JSON.stringify({ plugins: [] }) + " ".repeat(1024 * 1024), "https://repo.example.com/manifest.json"));
    await expect(hghubDistributionRoutes(request({ url: "https://repo.example.com/manifest.json" }), env, path)).rejects.toMatchObject({ status: 422 });
  });
});
