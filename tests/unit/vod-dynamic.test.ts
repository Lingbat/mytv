import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { mediaPolicy, vodRoutes } from "../../src/worker/routes/vod";

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(column?: string): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return (column ? row[column] : row) as T;
      },
      all: async <T>() => ({
        results: this.database.prepare(sql).all(...(args as never[])) as T[],
        success: true,
        meta: {},
      }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true,
          results: [],
          meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
        };
      },
    };
    return statement;
  }
}

let db: DatabaseSync;
let env: Env;

function request(path: string): Request {
  return new Request(`https://mytv.test${path}`, {
    headers: { cookie: "mytv_session=dynamic-test-token" },
  });
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0003_health.sql", "0008_vod_sources.sql"]) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('admin', 'admin', 'hash', 'admin', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'admin', 'csrf', 1, ?)`,
  ).run(await sha256Hex("dynamic-test-token"), Date.now() + 600_000);
  for (const provider of ["iq", "ik", "md", "bd", "hn", "lz"]) {
    db.prepare("INSERT INTO vod_disabled (provider) VALUES (?)").run(provider);
  }
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("动态点播源接入", () => {
  it("只把已启用普通源纳入搜索和详情，并立即执行媒体主机策略", async () => {
    const insert = db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'general', ?, 1, 1)`,
    );
    insert.run("xa", "动态片库", "https://cms.example/api.php/provide/vod/", "cdn.example", 1);
    insert.run("xb", "停用片库", "https://off.example/api.php/provide/vod/", "offcdn.example", 0);

    const dynamicFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
      if (url.hostname !== "cms.example") throw new Error("unexpected host " + url.hostname);
      return Response.json({
        page: 1,
        pagecount: 2,
        list: [
          {
            vod_id: 7,
            vod_name: "动态影片",
            type_name: "动作片",
            vod_year: "2024",
            vod_play_url: "正片$https://cdn.example/video/index.m3u8",
          },
          {
            vod_id: 8,
            vod_name: "子域名影片",
            type_name: "动作片",
            vod_year: "2024",
            vod_play_url: "正片$https://sub.cdn.example/video/index.m3u8",
          },
        ],
      });
    });
    vi.stubGlobal("fetch", dynamicFetch);

    const search = await vodRoutes(request("/api/vod?q=%E5%8A%A8%E6%80%81"), env, "/api/vod");
    const result = await search!.json() as {
      list: Array<{ options: Array<{ id: string; source: string }> }>;
      partial: boolean;
    };
    expect(result.partial).toBe(false);
    expect(result.list).toHaveLength(1);
    expect(result.list[0].options).toEqual([
      expect.objectContaining({ id: "xa-7", source: "动态片库" }),
    ]);
    expect(JSON.stringify(result)).not.toContain(".m3u8");

    const cmsCalls = dynamicFetch.mock.calls
      .map(([input]) => new URL(String(input)))
      .filter(url => url.hostname === "cms.example");
    expect(cmsCalls).toHaveLength(1);
    expect(cmsCalls[0].searchParams.get("ac")).toBe("detail");
    expect(cmsCalls[0].searchParams.get("wd")).toBe("动态");
    expect(cmsCalls[0].searchParams.get("pg")).toBe("1");

    const detail = await vodRoutes(request("/api/vod?id=xa-7"), env, "/api/vod");
    expect(await detail!.json()).toMatchObject({
      id: "xa-7",
      name: "动态影片",
      source: "动态片库",
      episodes: ["正片"],
    });

    const allowed = await mediaPolicy("xa", env);
    expect(allowed(new URL("https://cdn.example/video/seg.ts"))).toBe(true);
    expect(allowed(new URL("https://sub.cdn.example/video/seg.ts"))).toBe(false);
    expect(allowed(new URL("http://cdn.example/video/seg.ts"))).toBe(false);
    expect(allowed(new URL("https://cdn.example:8443/video/seg.ts"))).toBe(false);
    await expect(mediaPolicy("xb", env)).rejects.toMatchObject({ status: 404 });

    db.prepare("UPDATE vod_sources SET enabled = 0 WHERE id = 'xa'").run();
    await expect(mediaPolicy("xa", env)).rejects.toMatchObject({ status: 404 });
    await expect(vodRoutes(request("/api/vod?id=xa-7"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 404, code: "bad_vod" });
  });

  it("隐藏的分级来源即使被外部写库也无法进入搜索或播放", async () => {
    db.prepare("DROP TABLE vod_sources").run();
    db.exec(readFileSync("migrations/0008_vod_sources.sql", "utf8"));
    // CHECK permits only general when enabled; simulate a compromised legacy row
    // by using a trigger-free schema with raw data and verify the reader guard.
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xa', '受限源', 'https://adult.example/api.php/provide/vod/', 'adultcdn.example', 'adult', 1, 1, 1)`,
    ).run();
    db.exec("PRAGMA ignore_check_constraints = OFF");

    const fetchMock = vi.fn(async () => {
      throw new Error("must not fetch restricted source");
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(vodRoutes(request("/api/vod?q=test"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 502, code: "vod_unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(mediaPolicy("xa", env)).rejects.toMatchObject({ status: 404 });
  });
});

describe("独立片源浏览", () => {
  beforeEach(() => {
    const insert = db.prepare("INSERT INTO vod_sources VALUES (?, ?, ?, ?, ?, ?, 1, 1)");
    insert.run("xa", "单源", "https://cms.example/provide/vod/", "cdn.example", "general", 1);
    insert.run("xb", "已关闭", "https://other.example/provide/vod/", "other.example", "general", 0);
    insert.run("xc", "隐藏", "https://hidden.example/provide/vod/", "hidden.example", "adult", 0);
    db.exec("DELETE FROM vod_disabled WHERE provider='iq'");
  });

  const read = async (query: string) => (await vodRoutes(request("/api/vod?" + query), env, "/api/vod"))!.json();
  it("仅向登录用户列出可用来源及能力，不通过目录泄露地址", async () => {
    const path = "/api/vod/sources";
    await expect(vodRoutes(new Request("https://mytv.test" + path), env, path)).rejects.toMatchObject({status:401});
    const result = await (await vodRoutes(request(path), env, path))!.json();
    expect(result).toMatchObject({sources:[
      {id:"iq",builtin:true},{id:"xa",name:"单源",builtin:false,capabilities:{search:true}},
    ]});
    expect(JSON.stringify(result)).not.toContain("example");
  });
  it("在请求上游前拒绝停用源、受限源、跨源详情和非法参数",async()=>{
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    for(const query of ["source=xb","source=xc&q=x","source=zz"]) {
      await expect(read(query)).rejects.toMatchObject({status:404});
    }
    for(const query of ["source=iq&source=xa",
      "source=iq&id=xa-4","source=iq&relatedTo=xa-3","source=xa&category=0","category=2",
      "source=xa&page=201","source=xa&q=test&category=2"]) {
      await expect(read(query)).rejects.toMatchObject({status:400});
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it("只请求指定来源，使用原生分类，拒绝隐藏分类并保留翻页和搜索",async()=>{
    const calls:URL[]=[];
    vi.stubGlobal("fetch",async (input:RequestInfo|URL)=>{
      const u=new URL(String(input));
      if(u.hostname==="cloudflare-dns.com")return Response.json({Answer:[{type:1,data:"93.184.216.34"}]});
      calls.push(u);
      if(u.searchParams.get("ac")==="list")return Response.json({class:[
        {type_id:101,type_name:"特别放映"},{type_id:102,type_name:"成人"},{type_id:103,type_pid:102,type_name:"其他"},
      ]});
      return Response.json({pagecount:3,list:[101,103].map(id=>({
        type_id:id,type_name:"其他",vod_name:"演示",vod_id:id,vod_play_url:"正片$https://cdn.example/demo.m3u8"
      }))});
    });
    await expect(read("source=xa&category=103")).rejects.toMatchObject({status:400});
    expect(calls).toHaveLength(1);
    expect(await read("source=xa&category=101&page=2")).toMatchObject({
      list:[{id:"xa-101"}],more:true,categories:[{id:"101",name:"特别放映"}]});
    expect(calls.at(-1)?.searchParams.get("t")).toBe("101");
    expect(calls.at(-1)?.searchParams.get("pg")).toBe("2");
    expect(await read("source=xa&q=demo&page=3")).toMatchObject({list:[{id:"xa-101"}],more:false});
    expect(calls.at(-1)?.searchParams.get("wd")).toBe("demo");
    expect(calls.every(u=>u.hostname==="cms.example")).toBe(true);
  });
  it("无原生分类的接口仍能单源搜索",async()=>{
    vi.stubGlobal("fetch",async()=>Response.json({list:[{
      type_name:"影片",vod_name:"单源",vod_id:3,vod_play_url:"正片$https://cdn.example/demo.m3u8"
    }]}));
    expect(await read("source=xa")).toMatchObject({list:[],categories:[]});
    expect(await read("source=xa&q=test")).toMatchObject({list:[{id:"xa-3"}]});
  });
});

it("单源列表故障时保留可切换的分类", async () => {
  db.exec("DELETE FROM vod_disabled WHERE provider='iq'");
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if(url.hostname==="cloudflare-dns.com") return Response.json({Answer:[{type:1,data:"93.184.216.34"}]});
    if(url.searchParams.get("ac")==="list") return Response.json({class:[{type_id:22,type_name:"纪录片"}]});
    return new Response(null,{status:503});
  });
  const response = await vodRoutes(request("/api/vod?source=iq"),env,"/api/vod");
  expect(await response!.json()).toMatchObject({
    listingUnavailable:true,partial:true,categories:[{id:"22",name:"纪录片"}],list:[]
  });
});
