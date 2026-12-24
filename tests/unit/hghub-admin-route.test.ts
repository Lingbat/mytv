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

const plugin = {
  id: "demo.source",
  name: "Demo",
  version: "1.0.0",
  enabled: true,
  private: false,
  revision: "rev-1",
  methods: ["home", "search"],
  mediaHosts: ["media.example.com"],
  canRollback: false,
};
const env = { HGHUB_BRIDGE: { fetch: vi.fn() } } as unknown as Env;

function request(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://mytv.test/api/admin/hghub", {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf", ...headers },
    body: JSON.stringify(body),
  });
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

async function call(body: unknown, bodyResponse: unknown, target = env): Promise<Response | null> {
  const bridge = target.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>;
  bridge.mockResolvedValueOnce(response(bodyResponse));
  return hghubAdminRoutes(request(body), target, "/api/admin/hghub");
}

beforeEach(() => {
  session.requireAdmin.mockClear();
  session.requireCsrf.mockClear();
  privacy.requirePrivateGrant.mockClear();
  binding.derivePrivacyGrantBinding.mockClear();
  audit.writeAudit.mockClear();
  (env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>).mockReset();
});

describe("HGhub admin route", () => {
  it("forwards list with fixed bridge URL and filters the plugin response", async () => {
    const result = await call({ action: "list" }, { plugins: [plugin] });
    expect(await result?.json()).toEqual({ plugins: [plugin] });
    const bridge = env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>;
    const [url, init] = bridge.mock.calls[0] as [URL, RequestInit];
    expect(url.href).toBe("https://hghub.internal/v1/manage");
    expect(new Headers(init.headers).get("x-mytv-admin")).toBe("1");
    expect(new Headers(init.headers).get("x-mytv-user")).toBe("admin-user");
    expect(new Headers(init.headers).get("x-mytv-private-binding")).toBeNull();
    expect(JSON.parse(String(init.body))).toEqual({ action: "list" });
    expect(audit.writeAudit).toHaveBeenCalledWith(env, "admin-user", "hghub.list", "hghub_plugin", null, { space: "normal" });
  });

  it("supports preview and install shapes, including the empty first revision", async () => {
    const preview = await call({ action: "preview", code: "export default 1" }, {
      id: "demo.source", name: "Demo", version: "1.0.0", mature: false, sha256: "a".repeat(64),
    });
    expect(await preview?.json()).toEqual({ id: "demo.source", name: "Demo", version: "1.0.0", mature: false, sha256: "a".repeat(64) });

    const installBody = { action: "install", id: "demo.source", code: "export default 1", sha256: "a".repeat(64), rating: "normal", mediaHosts: ["media.example.com"], revision: "" };
    const installed = await call(installBody, { ok: true });
    expect(await installed?.json()).toEqual({ ok: true });
    expect(JSON.parse(String((env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[1][1].body))).toEqual(installBody);
  });

  it("requires private space explicitly and binds every private operation before and after forwarding", async () => {
    const target = { HGHUB_BRIDGE: { fetch: vi.fn() } } as unknown as Env;
    const result = await call({ action: "enable", id: "demo.source", revision: "rev-1", space: "private" }, { ok: true }, target);
    expect(await result?.json()).toEqual({ ok: true });
    expect(privacy.requirePrivateGrant).toHaveBeenCalledTimes(2);
    expect(binding.derivePrivacyGrantBinding).toHaveBeenCalledWith(target, "private-grant");
    const init = (target.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get("x-mytv-private-binding")).toBe("private-binding");
    expect(JSON.parse(String(init.body))).toEqual({ action: "enable", id: "demo.source", revision: "rev-1", space: "private" });
    expect(audit.writeAudit).toHaveBeenCalledWith(target, "admin-user", "hghub.enable", "hghub_plugin", null, { space: "private" });
  });

  it("rejects malformed requests, mismatched scopes, and unfiltered upstream fields", async () => {
    await expect(hghubAdminRoutes(request({ action: "list", extra: true }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400 });
    await expect(hghubAdminRoutes(request({ action: "install", id: "demo.source", code: "x", sha256: "a".repeat(64), rating: "normal", mediaHosts: ["media.example.com"], revision: "", space: "private" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400 });
    await expect(hghubAdminRoutes(request({ action: "install", id: "demo.source", code: "x", sha256: "a".repeat(64), rating: "adult", mediaHosts: ["media.example.com"], revision: "" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400 });
    await expect(call({ action: "list" }, { plugins: [{ ...plugin, private: true }] })).rejects.toMatchObject({ status: 502 });
    await expect(call({ action: "list" }, { plugins: [{ ...plugin, extra: true }] })).rejects.toMatchObject({ status: 502 });
    await expect(call({ action: "list" }, { plugins: [plugin], extra: true })).rejects.toMatchObject({ status: 502 });
  });

  it("enforces code and response size limits without forwarding oversized payloads", async () => {
    const bridge = env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>;
    const oversizedCode = "x".repeat(2 * 1024 * 1024 + 1);
    await expect(hghubAdminRoutes(request({ action: "preview", code: oversizedCode }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400 });
    expect(bridge).not.toHaveBeenCalled();

    const oversized = new Response(`{"plugins":[${" ".repeat(256 * 1024)}]}`, { status: 200 });
    bridge.mockResolvedValueOnce(oversized);
    await expect(hghubAdminRoutes(request({ action: "list" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 502 });
  });

  it("maps bridge failures to a generic error and does not expose upstream text", async () => {
    const bridge = env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(new Response("plugin code secret", { status: 400 }));
    await expect(hghubAdminRoutes(request({ action: "list" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400, code: "invalid_hghub_admin_request" });
  });

  it("distinguishes upstream optimistic-lock conflicts from validation failures", async () => {
    const bridge = env.HGHUB_BRIDGE?.fetch as unknown as ReturnType<typeof vi.fn>;
    bridge.mockResolvedValueOnce(new Response("old revision", { status: 409 }));
    await expect(hghubAdminRoutes(request({ action: "enable", id: "demo.source", revision: "rev-1" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 409, code: "hghub_admin_conflict" });
    bridge.mockResolvedValueOnce(new Response("bad plugin", { status: 400 }));
    await expect(hghubAdminRoutes(request({ action: "enable", id: "demo.source", revision: "rev-1" }), env, "/api/admin/hghub")).rejects.toMatchObject({ status: 400, code: "invalid_hghub_admin_request" });
  });
});

it("preserves multiline plugin source and separates playback-only hosts", async () => {
  const code = "export const meta = {};\r\n\texport default () => ({});\n";
  const body = {action:"install",id:"demo.source",rating:"normal",mediaHosts:["video.example.com"],segmentHosts:["cdn.example.com"],sha256:"b".repeat(64),revision:"",code};
  expect((await call(body,{ok:true}))?.status).toBe(200);
  const sent = (env.HGHUB_BRIDGE!.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1];
  expect(JSON.parse(sent.body)).toEqual(body);
  await expect(hghubAdminRoutes(request({...body,segmentHosts:body.mediaHosts}),env,"/api/admin/hghub")).rejects.toMatchObject({status:400});
});
