import { it, expect, vi } from "vitest";
import { hghubRoutes } from "../../src/worker/routes/hghub";
import { HttpError } from "../../src/worker/lib/http";
import type { Env } from "../../src/worker/env";

const grant = vi.hoisted(() => vi.fn());
vi.mock("../../src/worker/lib/privacy", () => ({ requirePrivateGrant: grant }));
vi.mock("../../src/worker/lib/session", () => ({
  requireAuth: async () => ({ user: { id: "alice" } }), requireCsrf: async () => {},
}));
const send = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ providers: [] }));
const env = { SIGNING_SECRET: "fixture-only", HGHUB_BRIDGE: { fetch: send } } as unknown as Env;
function call(body: object, target = env, op = "providers") {
  const path = "/api/hghub/" + op;
  return hghubRoutes(new Request("https://example.org" + path, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", "x-mytv-private-binding": "forged" },
  }), target, path);
}
it("rejects locked requests before forwarding, including guessed provider IDs", async () => {
  send.mockClear();
  grant.mockRejectedValue(new HttpError(403,"privacy_locked","locked"));
  await expect(call({space:"private"})).rejects.toMatchObject({status:403});
  await expect(call({space:"private",provider:"demo"},env,"home")).rejects.toMatchObject({status:403});
  expect(send).not.toHaveBeenCalled();
});
it("does not trust client headers and rechecks the same grant after upstream work", async () => {
  grant.mockReset().mockResolvedValueOnce("first").mockRejectedValueOnce(new HttpError(403,"privacy_grant_stale","locked"));
  await expect(call({space:"private"})).rejects.toMatchObject({status:403});
  expect(grant.mock.calls[1][2]).toBe("first");
  const binding = () => new Headers(send.mock.calls.at(-1)![1].headers).get("x-mytv-private-binding");
  const first = binding();
  expect(first).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  grant.mockResolvedValue("next");
  expect((await call({space:"private"}))?.status).toBe(200);
  expect(binding()).not.toBe(first);
  await call({});
  expect(binding()).toBeNull();
  await expect(call({space:"private"},{ HGHUB_URL:"https://example.org" } as Env)).rejects.toMatchObject({status:503});
});
it("passes through optional playlist capability, including older replies", async () => {
  const id = "1234567890abcdef";
  const playlists = [{id,label:"A",episodes:[],capability:"external"},{id,label:"B",episodes:[]}];
  send.mockResolvedValueOnce(Response.json({id,title:"demo",playlists}));
  const res = await call({id,provider:"test"},env,"detail");
  expect((await res?.json() as any).playlists).toEqual(playlists);
});
