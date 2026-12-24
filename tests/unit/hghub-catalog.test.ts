import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubRoutes } from "../../src/worker/routes/hghub";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "catalog-user" } })),
  requireCsrf: vi.fn(async () => {}),
}));
vi.mock("../../src/worker/lib/session", () => session);

const env = { HGHUB_URL: "https://hghub.example", HGHUB_TOKEN: "token" } as Env;
const handle = (prefix: string) => `${prefix}_handle_00001`;
type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function request(op: string, body: object): Request {
  return new Request(`https://mytv.test/api/hghub/${op}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf" },
    body: JSON.stringify(body),
  });
}

function upstream(value: unknown): ReturnType<typeof vi.fn<Fetcher>> {
  return vi.fn<Fetcher>(async (_url, _init) => Response.json(value));
}

async function json(response: Response | null): Promise<any> {
  return response ? response.json() : null;
}

beforeEach(() => {
  session.requireAuth.mockClear();
  session.requireCsrf.mockClear();
});

describe("HGhub 0.11 catalog protocol", () => {
  it("keeps legacy providers and flat home responses compatible while passing cursor", async () => {
    const fetcher = upstream({ providers: [{ id: "demo", name: "Demo", version: "1.0" }] });
    const providers = await hghubRoutes(request("providers", {}), env, "/api/hghub/providers", fetcher);
    expect(await json(providers)).toEqual({ providers: [{ id: "demo", name: "Demo", version: "1.0" }] });

    const cursor = handle("cursor");
    const homeFetcher = upstream({ items: [{ id: handle("media"), title: "电影" }], next: cursor });
    const home = await hghubRoutes(request("home", { provider: "demo", cursor: handle("incoming") }), env, "/api/hghub/home", homeFetcher);
    expect(await json(home)).toEqual({ items: [{ id: handle("media"), title: "电影" }], next: cursor });
    expect(JSON.parse(String(homeFetcher.mock.calls[0]?.[1]?.body))).toEqual({ provider: "demo", cursor: handle("incoming") });
  });

  it("preserves bounded home sections and rejects more than 20 groups or 400 items", async () => {
    const section = { id: handle("section"), title: "今日", items: [{ id: handle("media"), title: "电影", subtitle: "2026" }], more: true };
    const fetcher = upstream({ items: [], sections: [section], next: handle("next") });
    const response = await hghubRoutes(request("home", { provider: "demo" }), env, "/api/hghub/home", fetcher);
    expect(await json(response)).toEqual({ items: [], sections: [section], next: handle("next") });

    const tooManyGroups = upstream({ items: [], sections: Array.from({ length: 21 }, (_, i) => ({
      id: `${String(i).padStart(2, "0")}_section_handle`, title: "S", items: [], more: false,
    })) });
    await expect(hghubRoutes(request("home", { provider: "demo" }), env, "/api/hghub/home", tooManyGroups)).rejects.toMatchObject({ status: 502 });

    const tooManyItems = upstream({ items: [{ id: handle("base"), title: "base" }], sections: [{
      id: handle("section"), title: "S", items: Array.from({ length: 400 }, (_, i) => ({ id: `${String(i).padStart(3, "0")}_media_handle`, title: "M" })), more: false,
    }] });
    await expect(hghubRoutes(request("home", { provider: "demo" }), env, "/api/hghub/home", tooManyItems)).rejects.toMatchObject({ status: 502 });
  });

  it("accepts category children and section pagination with opaque handles", async () => {
    const categories = upstream({ items: [{ id: handle("category"), title: "分类", children: [{ id: handle("child"), title: "子分类" }] }] });
    const categoryResponse = await hghubRoutes(request("categories", { provider: "demo" }), env, "/api/hghub/categories", categories);
    expect(await json(categoryResponse)).toEqual({ items: [{ id: handle("category"), title: "分类", children: [{ id: handle("child"), title: "子分类" }] }] });

    const fetcher = upstream({ items: [{ id: handle("media"), title: "第二页" }], next: handle("next") });
    const response = await hghubRoutes(request("section", { provider: "demo", sectionId: handle("section"), cursor: handle("cursor") }), env, "/api/hghub/section", fetcher);
    expect(await json(response)).toEqual({ items: [{ id: handle("media"), title: "第二页" }], next: handle("next") });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ provider: "demo", sectionId: handle("section"), cursor: handle("cursor") });
  });

  it("validates methods, pagination fields, and exact catalog shapes", async () => {
    const invalidMethods = upstream({ providers: [{ id: "demo", name: "Demo", version: "1.0", methods: ["search", 7] }] });
    await expect(hghubRoutes(request("providers", {}), env, "/api/hghub/providers", invalidMethods)).rejects.toMatchObject({ status: 502 });

    const invalidNext = upstream({ items: [], next: "short" });
    await expect(hghubRoutes(request("search", { provider: "demo", query: "电影" }), env, "/api/hghub/search", invalidNext)).rejects.toMatchObject({ status: 502 });

    await expect(hghubRoutes(request("section", { provider: "demo", sectionId: "short" }), env, "/api/hghub/section", upstream({ items: [] }))).rejects.toMatchObject({ status: 400 });
    await expect(hghubRoutes(request("home", { provider: "demo", cursor: "short" }), env, "/api/hghub/home", upstream({ items: [] }))).rejects.toMatchObject({ status: 400 });

    const extraField = upstream({ items: [], unexpected: true });
    await expect(hghubRoutes(request("list", { provider: "demo", categoryId: handle("category") }), env, "/api/hghub/list", extraField)).rejects.toMatchObject({ status: 502 });
  });
});

it("accepts cover handles, summaries and years while rejecting upstream cover URLs",async()=>{
  const op="search", path="/api/hghub/search", body={provider:"demo",query:"test"};
  const item={id:handle("film"),title:"电影",summary:"介绍",year:2025,coverTicket:handle("poster")};
  const data=await json(await hghubRoutes(request(op,body),env,path,upstream({items:[item]})));
  expect(data.items[0]).toEqual({...item,year:"2025"});
  await expect(hghubRoutes(request(op,body),env,path,upstream({items:[{...item,coverTicket:"https://bad.example/path"}]}))).rejects.toMatchObject({status:502});
});

it("only sends an exact host under the admin's playback observation ticket",async()=>{
  const path="/api/hghub/observe";
  const fetcher=upstream({ok:true});
  const target={HGHUB_BRIDGE:{fetch:fetcher}} as unknown as Env;
  const body={ticket:handle("sample"),host:"segment.example.org"};
  await expect(hghubRoutes(request("observe",body),target,path)).rejects.toMatchObject({status:403});
  const admin={user:{id:"catalog-user",role:"admin"}};
  session.requireAuth.mockResolvedValueOnce(admin);
  await expect(hghubRoutes(request("observe",{...body,host:"https://segment.example.org/file?a=1"}),target,path)).rejects.toMatchObject({status:400});
  session.requireAuth.mockResolvedValueOnce(admin);
  expect((await hghubRoutes(request("observe",body),target,path))?.status).toBe(200);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const init=fetcher.mock.calls[0][1]!;
  expect(JSON.parse(String(init.body))).toEqual(body);
  expect(new Headers(init.headers).get("x-mytv-admin")).toBe("1");
});
