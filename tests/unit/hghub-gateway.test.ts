import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "user-1" }, session: { csrf_token: "csrf" } })),
  requireCsrf: vi.fn(async () => {}),
}));
vi.mock("../../src/worker/lib/session", () => session);

import { hghubRoutes } from "../../src/worker/routes/hghub";
import type { Env } from "../../src/worker/env";

const env = { HGHUB_URL: "https://service.example/base", HGHUB_TOKEN: "test-token" } as Env;
function request(op: string, body: unknown, options: { method?: string; csrf?: string | null } = {}) {
  const headers = new Headers({ cookie: "mytv_session=test", "content-type": "application/json" });
  if (options.csrf !== null) headers.set("x-csrf-token", options.csrf ?? "csrf");
  return new Request(`https://mytv.example/api/hghub/${op}`, { method: options.method ?? "POST", headers, body: options.method === "GET" ? undefined : JSON.stringify(body) });
}
function upstream(payload: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

beforeEach(() => { session.requireAuth.mockClear(); session.requireCsrf.mockClear(); });

describe("HGhub gateway", () => {
  it("returns an empty provider list when the service is not configured", async () => {
    const response = await hghubRoutes(request("providers", {}), {} as Env, "/api/hghub/providers");
    expect(await response?.json()).toEqual({ providers: [] });
  });

  it("requires POST, an authenticated session and CSRF", async () => {
    await expect(hghubRoutes(request("providers", {}, { method: "GET" }), env, "/api/hghub/providers")).rejects.toMatchObject({ status: 405 });
    const fetcher = vi.fn();
    session.requireCsrf.mockRejectedValueOnce({ status: 403 });
    await expect(hghubRoutes(request("providers", {}, { csrf: null }), env, "/api/hghub/providers", fetcher))
      .rejects.toMatchObject({ status: 403 });
    expect(fetcher).not.toHaveBeenCalled();
    expect(session.requireAuth).toHaveBeenCalled();
    expect(session.requireCsrf).toHaveBeenCalled();
  });

  it("rejects unknown request keys and malformed handles before contacting upstream", async () => {
    const fetcher = vi.fn();
    await expect(hghubRoutes(request("detail", { provider: "p", id: "short", url: "https://bad" }), env, "/api/hghub/detail", fetcher)).rejects.toMatchObject({ status: 400 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("forwards only the fixed operation with bearer and user identity, then filters output", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token");
      expect(new Headers(init?.headers).get("x-mytv-user")).toBe("user-1");
      return upstream({ items: [{ id: "1234567890abcdef", title: "Movie", subtitle: "Year" }] });
    });
    const response = await hghubRoutes(request("home", { provider: "test" }), env, "/api/hghub/home", fetcher);
    expect(await response?.json()).toEqual({ items: [{ id: "1234567890abcdef", title: "Movie", subtitle: "Year" }] });
  });

  it("keeps optional subtitles omitted and accepts empty playlist and episode labels", async () => {
    const fetcher = vi.fn(async () => upstream({ id: "1234567890abcdef", title: "Movie", description: "", playlists: [
      { id: "playlist00000001", label: "", episodes: [{ id: "episode000000001", label: "" }] },
    ] }));
    const home = await hghubRoutes(request("home", { provider: "test" }), env,
      "/api/hghub/home", vi.fn(async () => upstream({ items: [{ id: "1234567890abcdef", title: "Movie", subtitle: "" }] })));
    expect(await home?.json()).toEqual({ items: [{ id: "1234567890abcdef", title: "Movie" }] });
    const detail = await hghubRoutes(request("detail", { provider: "test", id: "1234567890abcdef" }), env,
      "/api/hghub/detail", fetcher);
    expect(await detail?.json()).toEqual({ id: "1234567890abcdef", title: "Movie", description: "", playlists: [
      { id: "playlist00000001", label: "", episodes: [{ id: "episode000000001", label: "" }] },
    ] });
  });

  it("accepts a request body exactly 4096 bytes and rejects a larger body", async () => {
    const payload = `{"provider":"test"}${" ".repeat(4096 - 19)}`;
    expect(new TextEncoder().encode(payload)).toHaveLength(4096);
    const fetcher = vi.fn(async () => upstream({ items: [] }));
    const req = (body: string) => new Request("https://mytv.example/api/hghub/home", {
      method: "POST", headers: { cookie: "mytv_session=test", "x-csrf-token": "csrf", "content-type": "application/json" }, body,
    });
    await expect(hghubRoutes(req(payload), env, "/api/hghub/home", fetcher)).resolves.toBeInstanceOf(Response);
    await expect(hghubRoutes(req(`${payload} `), env, "/api/hghub/home", fetcher)).rejects.toMatchObject({ status: 413 });
  });

  it("rejects upstream extra fields and private or credential-bearing playback URLs", async () => {
    const extra = vi.fn(async () => upstream({ providers: [{ id: "a", name: "A", version: "1", secret: "leak" }] }));
    await expect(hghubRoutes(request("providers", {}), env, "/api/hghub/providers", extra)).rejects.toMatchObject({ status: 502 });
    for (const url of ["http://media.example/video", "https://user:pass@media.example/video", "https://127.0.0.1/video"]) {
      const fetcher = vi.fn(async () => upstream({ mode: "direct", url, format: "hls" }));
      await expect(hghubRoutes(request("resolve", { provider: "p", mediaId: "1234567890abcdef", playlistId: "1234567890abcdef", episodeId: "1234567890abcdef" }), env, "/api/hghub/resolve", fetcher)).rejects.toMatchObject({ status: 502 });
    }
  });

  it("rejects oversized and non-JSON upstream responses", async () => {
    const html = vi.fn(async () => new Response("not-json"));
    await expect(hghubRoutes(request("providers", {}), env, "/api/hghub/providers", html)).rejects.toMatchObject({ status: 502 });
    const oversized = vi.fn(async () => new Response("x".repeat(256 * 1024 + 1)));
    await expect(hghubRoutes(request("providers", {}), env, "/api/hghub/providers", oversized)).rejects.toMatchObject({ status: 502 });
  });
});

it("maps service failures without exposing remote error text", async () => {
  for (const status of [400, 422, 429, 503]) {
    const upstream = async () => new Response("sensitive remote diagnostic", {status});
    const result = hghubRoutes(request("home", {provider:"demo"}),env,"/api/hghub/home",upstream);
    await expect(result).rejects.toMatchObject({status:status === 503 ? 502 : status});
    await expect(result).rejects.not.toThrow(/sensitive/);
  }
});
it("rejects malformed JSON shape, mismatched details and cancelled requests", async () => {
  await expect(hghubRoutes(request("home", []),env,"/api/hghub/home")).rejects.toMatchObject({status:400});
  await expect(hghubRoutes(request("detail",{provider:"demo",id:"abcdefghijklmnop"}),env,"/api/hghub/detail",
    async()=>upstream({id:"abcdefghijklmnop2",title:"other",playlists:[]}))).rejects.toMatchObject({status:502});
  const c=new AbortController();
  const req=new Request(request("providers",{}),{signal:c.signal});
  const response=hghubRoutes(req,env,"/api/hghub/providers",async (_url,init)=>{
    c.abort();
    if (!init?.signal?.aborted) return upstream({providers:[]});
    throw new Error("aborted");
  });
  await expect(response).rejects.toMatchObject({status:502});
});
