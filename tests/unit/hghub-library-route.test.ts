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

const env = { HGHUB_BRIDGE: { fetch: vi.fn() } } as unknown as Env;

function request(body: unknown): Request {
  return new Request("https://mytv.test/api/admin/hghub", {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf" },
    body: JSON.stringify(body),
  });
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function call(body: unknown, upstream: unknown, target = env): Promise<Response | null> {
  const bridge = target.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>;
  bridge.mockResolvedValueOnce(response(upstream));
  return hghubAdminRoutes(request(body), target, "/api/admin/hghub");
}

const digest = "a".repeat(64);

beforeEach(() => {
  session.requireAdmin.mockClear();
  session.requireCsrf.mockClear();
  privacy.requirePrivateGrant.mockClear();
  binding.derivePrivacyGrantBinding.mockClear();
  audit.writeAudit.mockClear();
  (env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>).mockReset();
});

describe("HGhub library metadata and permissions", () => {
  it("accepts optional library metadata and browse-only media hosts", async () => {
    const plugin = {
      id: "instance-1",
      sourceId: "real.source",
      name: "普通片库",
      version: "1.0.0",
      enabled: true,
      private: false,
      grade: "normal",
      digest,
      repositories: ["https://github.example/repo"],
      capabilities: ["search", "detail"],
      pending: true,
      candidates: ["discovered.example.com"],
      revision: "r1",
      methods: ["home"],
      mediaHosts: [],
      canRollback: false,
    };
    await expect((await call({ action: "list" }, { plugins: [plugin] }))?.json()).resolves.toEqual({ plugins: [plugin] });
  });

  it("keeps adult and ungraded entries out of the normal list while allowing them in PIN space", async () => {
    const adult = {
      id: "adult-1", name: "成人", version: "1", enabled: true, private: true, grade: "adult",
      revision: "r1", methods: [], mediaHosts: ["adult.example.com"], canRollback: false,
    };
    const missing = {
      id: "missing-1", name: "待审核", version: "1", enabled: false, private: false, grade: "missing",
      revision: "r1", methods: [], mediaHosts: [], canRollback: false,
    };
    await expect(call({ action: "list" }, { plugins: [adult] })).rejects.toMatchObject({ status: 502 });
    await expect(call({ action: "list" }, { plugins: [missing] })).rejects.toMatchObject({ status: 502 });
    await expect((await call({ action: "list", space: "private" }, { plugins: [adult, missing] }))?.json()).resolves.toEqual({ plugins: [adult, missing] });
  });

  it("strictly validates digest, discovered hosts, and the 256-entry scope", async () => {
    const base = {
      id: "normal-1", name: "普通", version: "1", enabled: true, private: false, grade: "normal",
      revision: "r1", methods: [], mediaHosts: [], canRollback: false,
    };
    await expect(call({ action: "list" }, { plugins: [{ ...base, digest: "A".repeat(64) }] })).rejects.toMatchObject({ status: 502 });
    await expect(call({ action: "list" }, { plugins: [{ ...base, candidates: ["localhost"] }] })).rejects.toMatchObject({ status: 502 });
    await expect(call({ action: "list" }, { plugins: Array.from({ length: 257 }, (_, index) => ({ ...base, id: `p-${index}` })) })).rejects.toMatchObject({ status: 502 });
  });

  it("forwards permissions updates and treats empty domains as browse-only", async () => {
    const body = { action: "permissions", id: "instance-1", revision: "r1", mediaHosts: [], segmentHosts: [] };
    await expect((await call(body, { ok: true }))?.json()).resolves.toEqual({ ok: true });
    const sent = (env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(sent.body))).toEqual(body);
    await expect(hghubAdminRoutes(request({ ...body, segmentHosts: ["cdn.example.com"] }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400 });
    await expect(hghubAdminRoutes(request({ ...body, mediaHosts: ["video.example.com", "video.example.com"] }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400 });
  });

  it("binds private permissions before forwarding and rejects malformed responses", async () => {
    const target = { HGHUB_BRIDGE: { fetch: vi.fn() } } as unknown as Env;
    const body = { action: "permissions", id: "adult-1", revision: "r1", mediaHosts: ["adult.example.com"], space: "private" };
    await expect((await call(body, { ok: true }, target))?.json()).resolves.toEqual({ ok: true });
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
    const sent = (target.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
    expect(new Headers(sent.headers).get("x-mytv-private-binding")).toBe("private-binding");
    await expect(call({ action: "permissions", id: "adult-1", revision: "r1", mediaHosts: ["adult.example.com"] }, { ok: true, leaked: true })).rejects.toMatchObject({ status: 502 });
  });
});
