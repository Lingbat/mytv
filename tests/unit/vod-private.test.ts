import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { M3U8Parser } from "hls.js";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { HttpError } from "../../src/worker/lib/http";
import {
  createPlaybackToken,
  TOP_TOKEN_TTL_MS,
  verifyPlaybackToken,
} from "../../src/worker/lib/token";
import { mediaPolicy, vodRoutes } from "../../src/worker/routes/vod";
import { vodAdminRoutes } from "../../src/worker/routes/vod-admin";
import { playbackRoutes } from "../../src/worker/routes/playback";
import { proxyRoutes } from "../../src/worker/routes/proxy";
import { patchDynamic } from "../../src/worker/lib/vod-registry";
import { derivePrivacyGrantBinding } from "../../src/worker/lib/privacy-binding";

const privacyState = vi.hoisted(() => ({
  grant: null as string | null,
  calls: [] as Array<{ expectedId?: string; binding?: boolean }>,
}));

vi.mock("../../src/worker/lib/privacy", async () => {
  const { HttpError: PrivacyHttpError } = await import("../../src/worker/lib/http");
  const { derivePrivacyGrantBinding } = await import("../../src/worker/lib/privacy-binding");
  return {
    requirePrivateGrant: async (
      env: { SIGNING_SECRET?: string },
      _auth: unknown,
      expectedId?: string,
      options: { binding?: boolean } = {},
    ): Promise<string> => {
      privacyState.calls.push({ expectedId, binding: options.binding === true });
      if (!privacyState.grant) {
        throw new PrivacyHttpError(403, "private_locked", "请先输入 PIN 解锁隐私专区");
      }
      if (expectedId !== undefined) {
        const expected = options.binding === true
          ? await derivePrivacyGrantBinding(env as never, privacyState.grant)
          : privacyState.grant;
        if (expectedId !== expected) {
          throw new PrivacyHttpError(403, "privacy_grant_stale", "隐私授权已失效，请重新输入 PIN 解锁");
        }
      }
      return privacyState.grant;
    },
  };
});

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

  async batch(statements: Array<{ run: () => Promise<{ meta: { changes: number } }> }>) {
    this.database.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* ignore rollback failure */ }
      throw error;
    }
  }
}

let db: DatabaseSync;
let env: Env;

async function addUser(id: string, role: "admin" | "user"): Promise<void> {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 0, 0)`,
  ).run(id, `user_${id}`, role);
}

async function addSession(userId: string, token: string, csrf = "csrf"): Promise<void> {
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(await sha256Hex(token), userId, csrf, Date.now() - 1000, Date.now() + 600_000);
}

function makeEnv(database: DatabaseSync): Env {
  return {
    DB: new SqliteD1(database) as unknown as D1Database,
    SIGNING_SECRET: "unit-test-signing-secret-not-for-production",
    ENCRYPTION_SECRET: "unit-test-encryption-secret-not-for-production",
  } as unknown as Env;
}

function memberRequest(path: string, options: { method?: string; body?: unknown } = {}): Request {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { cookie: "mytv_session=member-token" };
  if (method !== "GET") headers["x-csrf-token"] = "csrf";
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function adminRequest(
  path: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
): Request {
  const headers: Record<string, string> = { cookie: "mytv_session=admin-token" };
  if (method !== "GET") headers["x-csrf-token"] = "csrf";
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function film(id: number, name: string, typeId = 102, typeName = "成人") {
  return {
    vod_id: id,
    vod_name: name,
    type_id: typeId,
    type_name: typeName,
    vod_year: "2025",
    vod_play_url: `正片$https://cdn.example/video/${id}.m3u8`,
  };
}

function installUpstreamStub(): URL[] {
  const calls: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    calls.push(url);
    if (url.hostname === "general.example") {
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [film(21, "普通影片", 1, "动作片")],
      });
    }
    if (url.hostname === "cms.example") {
      if (url.searchParams.get("ac") === "list") {
        return Response.json({
          class: [
            { type_id: 101, type_name: "特别放映" },
            { type_id: 102, type_name: "成人" },
            { type_id: 103, type_pid: 102, type_name: "其他" },
          ],
        });
      }
      if (url.searchParams.get("ids") === "7") {
        return Response.json({ page: 1, pagecount: 1, list: [film(7, "私密影片")] });
      }
      if (url.searchParams.get("t") === "103") {
        return Response.json({ page: 1, pagecount: 1, list: [film(7, "私密影片", 103, "其他")] });
      }
      if (url.searchParams.get("t") === "102") {
        return Response.json({ page: 1, pagecount: 2, list: [film(7, "私密影片"), film(8, "另一部私密影片")] });
      }
      return Response.json({ page: 1, pagecount: 1, list: [film(7, "私密影片")] });
    }
    if (url.hostname === "cdn.example") {
      if (url.pathname.endsWith(".m3u8")) {
        return new Response(
          "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment.ts\n#EXT-X-ENDLIST\n",
          { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } },
        );
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "video/mp2t", "content-length": "3" },
      });
    }
    if (url.hostname === "live.example") {
      if (url.pathname.endsWith(".m3u8")) {
        return new Response(
          "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nlive.ts\n#EXT-X-ENDLIST\n",
          { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } },
        );
      }
      return new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { "content-type": "video/mp2t", "content-length": "3" },
      });
    }
    throw new Error(`unexpected host ${url.hostname}`);
  }));
  return calls;
}

beforeEach(async () => {
  privacyState.grant = null;
  privacyState.calls.length = 0;
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0003_health.sql", "utf8"));
  db.exec(readFileSync("migrations/0008_vod_sources.sql", "utf8"));
  db.exec(`
    CREATE TABLE private_vod_sources (
      source_id TEXT PRIMARY KEY REFERENCES vod_sources(id) ON DELETE CASCADE
    )
  `);
  await addUser("admin", "admin");
  await addUser("member", "user");
  await addSession("admin", "admin-token");
  await addSession("member", "member-token");
  const insert = db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
  );
  insert.run("xa", "私密片库", "https://cms.example/provide/vod/", "cdn.example", "adult", 0);
  insert.run("xb", "普通片库", "https://general.example/provide/vod/", "cdn.example", "general", 1);
  db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
  for (const provider of ["iq", "ik", "md", "bd", "hn", "lz"]) {
    db.prepare("INSERT INTO vod_disabled (provider) VALUES (?)").run(provider);
  }
  env = makeEnv(db);
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("隐私来源目录与单源浏览", () => {
  it("普通目录隐藏隐私来源，锁定和未选择单源时拒绝隐私聚合", async () => {
    const calls = installUpstreamStub();
    const normal = await (await vodRoutes(memberRequest("/api/vod/sources"), env, "/api/vod/sources"))!.json() as {
      sources: Array<{ id: string; private?: boolean }>;
    };
    expect(normal.sources.map(item => item.id)).toEqual(["xb"]);
    expect(normal.sources.some(item => item.id === "xa")).toBe(false);

    await expect(vodRoutes(memberRequest("/api/vod/sources?private=1"), env, "/api/vod/sources"))
      .rejects.toMatchObject({ status: 403, code: "private_locked" });
    await expect(vodRoutes(memberRequest("/api/vod?private=1&source=xa&q=test"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 403, code: "private_locked" });

    privacyState.grant = "grant-1";
    const privateList = await (await vodRoutes(
      memberRequest("/api/vod/sources?private=1"),
      env,
      "/api/vod/sources",
    ))!.json() as { sources: Array<{ id: string; private?: boolean }> };
    expect(privateList.sources).toHaveLength(1);
    expect(privateList.sources[0]).toMatchObject({ id: "xa", private: true });

    await expect(vodRoutes(memberRequest("/api/vod?private=1&q=test"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 400, code: "private_source_required" });
    await expect(vodRoutes(memberRequest("/api/vod?private=1&source=xb&q=test"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 404, code: "bad_vod" });
    await expect(vodRoutes(memberRequest("/api/vod?private=1&source=iq"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 400, code: "bad_vod" });
    await expect(vodRoutes(
      memberRequest("/api/vod?private=1&source=xa&source=xa&q=test"),
      env,
      "/api/vod",
    )).rejects.toMatchObject({ status: 400, code: "bad_vod" });
    await expect(vodRoutes(
      memberRequest("/api/vod?private=1&source=xa&id=xb-7"),
      env,
      "/api/vod",
    )).rejects.toMatchObject({ status: 400, code: "bad_vod" });
    await expect(vodRoutes(memberRequest("/api/vod?private=2&source=xa"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 400, code: "bad_private" });
    expect(calls).toHaveLength(0);
  });

  it("隐私单源搜索、分类、详情和相关推荐不再过滤受限分级", async () => {
    privacyState.grant = "grant-1";
    const calls = installUpstreamStub();
    const read = async (query: string) => (await vodRoutes(
      memberRequest(`/api/vod?${query}`),
      env,
      "/api/vod",
    ))!.json();

    const search = await read("private=1&source=xa&q=test") as {
      list: Array<{ id: string; type: string; source: string }>;
    };
    expect(search.list).toMatchObject([{ id: "xa-7", type: "成人", source: "私密片库" }]);

    const category = await read("private=1&source=xa&category=103") as {
      categories: Array<{ id: string; name: string }>;
      list: Array<{ id: string }>;
    };
    expect(category.categories.map(row => row.name)).toEqual(["特别放映", "成人", "其他"]);
    expect(category.list).toMatchObject([{ id: "xa-7" }]);

    const detail = await read("private=1&source=xa&id=xa-7") as {
      id: string;
      type: string;
      episodes: string[];
    };
    expect(detail).toMatchObject({ id: "xa-7", type: "成人", episodes: ["正片"] });

    const related = await read("private=1&source=xa&relatedTo=xa-7") as {
      list: Array<{ id: string }>;
    };
    expect(related.list.map(row => row.id)).toEqual(["xa-8"]);

    const ordinary = await read("q=test") as { list: Array<{ id: string }> };
    expect(ordinary.list.map(row => row.id)).toEqual(["xb-21"]);
    expect(calls.every(url => ["cms.example", "general.example"].includes(url.hostname))).toBe(true);

    await expect(read("private=0&source=xa&q=test"))
      .rejects.toMatchObject({ status: 404, code: "bad_vod" });
    privacyState.grant = null;
    const before = calls.length;
    await expect(read("private=1&source=xa&q=test"))
      .rejects.toMatchObject({ status: 403, code: "private_locked" });
    expect(calls).toHaveLength(before);
  });

  it("私有目录只列出已标记的 adult/mixed 源，普通搜索不聚合私有源或受限源", async () => {
    const calls = installUpstreamStub();
    const insert = db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'cdn.example', ?, 0, 1, 1)`,
    );
    insert.run("xc", "混合专区", "https://mixed.example/provide/vod/", "mixed");
    insert.run("xd", "成人专区", "https://adult2.example/provide/vod/", "adult");
    insert.run("xe", "未知来源", "https://unknown.example/provide/vod/", "unknown");
    insert.run("xf", "普通未启用", "https://general2.example/provide/vod/", "general");
    insert.run("xg", "成人未标记", "https://adult3.example/provide/vod/", "adult");
    const mark = db.prepare("INSERT INTO private_vod_sources (source_id) VALUES (?)");
    // Stale/illegal marker rows for general and unknown sources must still be
    // normalized away on read.
    for (const id of ["xc", "xd", "xe", "xf"]) mark.run(id);

    privacyState.grant = "grant-1";
    const privateList = await (await vodRoutes(
      memberRequest("/api/vod/sources?private=1"),
      env,
      "/api/vod/sources",
    ))!.json() as { sources: Array<{ id: string; private?: boolean }> };
    expect(privateList.sources.map(item => item.id)).toEqual(["xa", "xc", "xd"]);
    expect(privateList.sources.every(item => item.private === true)).toBe(true);

    const normalList = await (await vodRoutes(
      memberRequest("/api/vod/sources"),
      env,
      "/api/vod/sources",
    ))!.json() as { sources: Array<{ id: string }> };
    expect(normalList.sources.map(item => item.id)).toEqual(["xb"]);

    const ordinary = await (await vodRoutes(
      memberRequest("/api/vod?q=test"),
      env,
      "/api/vod",
    ))!.json() as { list: Array<{ id: string }> };
    expect(ordinary.list.map(item => item.id)).toEqual(["xb-21"]);
    expect(calls.every(url => url.hostname === "general.example")).toBe(true);

    const beforeRejected = calls.length;
    await expect(vodRoutes(memberRequest("/api/vod?private=1&q=test"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 400, code: "private_source_required" });
    for (const query of ["source=xa&q=test", "private=0&source=xa&q=test", "id=xa-7"]) {
      await expect(vodRoutes(memberRequest(`/api/vod?${query}`), env, "/api/vod"))
        .rejects.toMatchObject({ status: 404, code: "bad_vod" });
    }
    expect(calls).toHaveLength(beforeRejected);
  });
});

describe("管理员隐私来源开关", () => {
  it("管理员列表返回 privateEnabled，开关必须已解锁", async () => {
    const locked = await vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xa", "PATCH", { privateEnabled: false }),
      env,
      "/api/admin/vod-sources/xa",
    ).catch(error => error);
    expect(locked).toMatchObject({ status: 403, code: "private_locked" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id='xa'").get())
      .toEqual({ n: 1 });
    await expect(vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xa", "PATCH", { privateEnabled: true }),
      env,
      "/api/admin/vod-sources/xa",
    )).rejects.toMatchObject({ status: 403, code: "private_locked" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id='xa'").get())
      .toEqual({ n: 1 });

    privacyState.grant = "grant-1";
    const disabled = await vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xa", "PATCH", { privateEnabled: false }),
      env,
      "/api/admin/vod-sources/xa",
    );
    await expect(disabled!.json()).resolves.toMatchObject({
      source: { id: "xa", privateEnabled: false },
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id='xa'").get())
      .toEqual({ n: 0 });

    await vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xa", "PATCH", { privateEnabled: true }),
      env,
      "/api/admin/vod-sources/xa",
    );
    const audits = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.update' ORDER BY rowid",
    ).all() as Array<{ detail: string }>;
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expect(audit.detail).not.toContain("grant-1");
      expect(JSON.parse(audit.detail)).toMatchObject({
        fields: ["privateEnabled"],
      });
      expect(Object.keys(JSON.parse(audit.detail)).sort()).toEqual([
        "enabled",
        "fields",
        "privateEnabled",
        "rating",
      ]);
    }
    privacyState.grant = null;
    const listed = await vodAdminRoutes(
      adminRequest("/api/admin/vod-sources", "GET"),
      env,
      "/api/admin/vod-sources",
    );
    await expect(listed!.json()).resolves.toMatchObject({
      sources: [
        { id: "xa", rating: "adult", privateEnabled: true },
        { id: "xb", rating: "general", privateEnabled: false },
      ],
    });
  });

  it("只允许 adult/mixed 加入专区，general/unknown 拒绝且分级变化自动撤销", async () => {
    privacyState.grant = "grant-1";
    await expect(vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xb", "PATCH", { privateEnabled: true }),
      env,
      "/api/admin/vod-sources/xb",
    )).rejects.toMatchObject({ status: 400, code: "vod_source_not_private" });
    await expect(vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xa", "PATCH", { privateEnabled: "yes" }),
      env,
      "/api/admin/vod-sources/xa",
    )).rejects.toMatchObject({ status: 400, code: "invalid_private_enabled" });

    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xc', '未知源', 'https://unknown.example/provide/vod/', 'cdn.example', 'unknown', 0, 1, 1)`,
    ).run();
    await expect(vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xc", "PATCH", { privateEnabled: true }),
      env,
      "/api/admin/vod-sources/xc",
    )).rejects.toMatchObject({ status: 400, code: "vod_source_not_private" });
    await expect(patchDynamic(env, "xb", { privateEnabled: true }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_private" });
    await expect(patchDynamic(env, "xc", { privateEnabled: true }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_private" });
    await expect(patchDynamic(env, "xb", { privateEnabled: false }))
      .resolves.toMatchObject({ rating: "general", privateEnabled: false });
    await expect(patchDynamic(env, "xc", { privateEnabled: false }))
      .resolves.toMatchObject({ rating: "unknown", privateEnabled: false });

    const mixed = await patchDynamic(env, "xb", { rating: "mixed", privateEnabled: true });
    expect(mixed).toMatchObject({ rating: "mixed", enabled: false, privateEnabled: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id='xb'").get())
      .toEqual({ n: 1 });
    const backToGeneral = await patchDynamic(env, "xb", { rating: "general", enabled: true });
    expect(backToGeneral).toMatchObject({ rating: "general", enabled: true, privateEnabled: false });
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id='xb'").get())
      .toEqual({ n: 0 });

    const changed = await vodAdminRoutes(
      adminRequest("/api/admin/vod-sources/xa", "PATCH", { rating: "general", enabled: true }),
      env,
      "/api/admin/vod-sources/xa",
    );
    await expect(changed!.json()).resolves.toMatchObject({
      source: { id: "xa", rating: "general", enabled: true, privateEnabled: false },
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id='xa'").get())
      .toEqual({ n: 0 });
    await expect(mediaPolicy("xa", env, true)).rejects.toMatchObject({ status: 404 });
  });
});

describe("隐私播放授权与顶层/子令牌重验", () => {
  it("私有播放只接受已授权的私有源，pg 传递给全部子令牌且锁定/重解锁后旧令牌均 403", async () => {
    const calls = installUpstreamStub();
    const play = (body: Record<string, unknown>) => playbackRoutes(
      memberRequest("/api/play", { method: "POST", body }),
      env,
      "/api/play",
    );
    const privateBody = { channelId: "vod:xa-7", private: true };

    privacyState.grant = null;
    await expect(play(privateBody)).rejects.toMatchObject({ status: 403, code: "private_locked" });
    expect(calls).toHaveLength(0);

    privacyState.grant = "grant-1";
    const binding1 = await derivePrivacyGrantBinding(env, "grant-1");
    const issuedResponse = await play(privateBody);
    expect(issuedResponse?.status).toBe(200);
    const issued = await issuedResponse!.json() as { url: string; leaseId: string };
    expect(issued.url.startsWith("/p/")).toBe(true);
    const topToken = issued.url.slice(3);
    const top = await verifyPlaybackToken(env, topToken);
    expect(top.payload.pg).toBe(binding1);
    expect(top.payload.pg).not.toBe("grant-1");
    expect(topToken).not.toContain("grant-1");
    expect(top.payload).not.toHaveProperty("pid");

    const beforeRejected = calls.length;
    for (const body of [
      { channelId: "vod:xa-7" },
      { channelId: "vod:xa-7", private: false },
      { channelId: "vod:xb-21", private: true },
    ]) {
      await expect(play(body)).rejects.toMatchObject({ status: 404, code: "bad_vod" });
    }
    expect(calls).toHaveLength(beforeRejected);

    const playlistResponse = await proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    );
    expect(playlistResponse?.status).toBe(200);
    const playlist = await playlistResponse!.text();
    const childMatch = /#EXTINF:[^\n]*\n([^\n]+)/.exec(playlist);
    expect(childMatch).not.toBeNull();
    const childUrl = new URL(childMatch![1], "https://mytv.test");
    const childPath = childUrl.pathname;
    const childToken = childUrl.searchParams.get("t");
    expect(childToken).toBeTruthy();
    expect(childUrl.searchParams.getAll("t")).toHaveLength(1);
    const child = await verifyPlaybackToken(env, childToken!);
    expect(child.payload.pg).toBe(binding1);
    expect(childToken).not.toContain("grant-1");
    expect(child.payload).not.toHaveProperty("pid");

    const beforeSegment = calls.length;
    const segmentResponse = await proxyRoutes(
      memberRequest(`${childPath}?t=${encodeURIComponent(childToken!)}`),
      env,
      childPath,
    );
    expect(segmentResponse?.status).toBe(200);
    expect(new Uint8Array(await segmentResponse!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls.length).toBe(beforeSegment + 1);

    privacyState.grant = null;
    const beforeLockedCalls = calls.length;
    const beforeLockedChecks = privacyState.calls.length;
    await expect(proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    )).rejects.toMatchObject({ status: 403, code: "private_locked" });
    await expect(proxyRoutes(
      memberRequest(`${childPath}?t=${encodeURIComponent(childToken!)}`),
      env,
      childPath,
    )).rejects.toMatchObject({ status: 403, code: "private_locked" });
    expect(calls).toHaveLength(beforeLockedCalls);
    expect(privacyState.calls.slice(beforeLockedChecks).map(call => call.expectedId))
      .toEqual([binding1, binding1]);
    expect(privacyState.calls.slice(beforeLockedChecks).every(call => call.binding === true)).toBe(true);

    privacyState.grant = "grant-2";
    const beforeStaleChecks = privacyState.calls.length;
    await expect(proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    )).rejects.toMatchObject({ status: 403, code: "privacy_grant_stale" });
    await expect(proxyRoutes(
      memberRequest(`${childPath}?t=${encodeURIComponent(childToken!)}`),
      env,
      childPath,
    )).rejects.toMatchObject({ status: 403, code: "privacy_grant_stale" });
    expect(calls).toHaveLength(beforeLockedCalls);
    const binding2 = await derivePrivacyGrantBinding(env, "grant-2");
    expect(privacyState.calls.slice(beforeStaleChecks).map(call => call.expectedId))
      .toEqual([binding1, binding1]);

    const newIssued = await play({ channelId: "vod:xa-7", private: true });
    const newTopToken = ((await newIssued!.json()) as { url: string }).url.slice(3);
    expect((await verifyPlaybackToken(env, newTopToken)).payload.pg).toBe(binding2);
    expect(newTopToken).not.toContain("grant-2");
    expect((await proxyRoutes(
      memberRequest(`/p/${newTopToken}`),
      env,
      `/p/${newTopToken}`,
    ))?.status).toBe(200);

    db.prepare("DELETE FROM private_vod_sources WHERE source_id='xa'").run();
    const beforeRemoved = calls.length;
    await expect(proxyRoutes(
      memberRequest(`/p/${newTopToken}`),
      env,
      `/p/${newTopToken}`,
    )).rejects.toMatchObject({ status: 403, code: "private_source_locked" });
    expect(calls).toHaveLength(beforeRemoved);
  });

  it("privateMode + strict-direct 直接 403，不创建租约或代理 token", async () => {
    db.exec(readFileSync("migrations/0020_vod_source_playback_modes.sql", "utf8"));
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xc', '直连私密源', 'https://cms.example/api.php/provide/vod/private/', 'cdn.example', 'adult', 0, 1, 1)`,
    ).run();
    db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xc')").run();
    db.prepare(
      `INSERT INTO vod_source_playback_modes (source_id, playback_mode, created_at, updated_at)
       VALUES ('xc', 'strict-direct', 1, 1)`,
    ).run();
    privacyState.grant = "grant-1";
    const calls = installUpstreamStub();
    const noPlaybackSecrets = { DB: env.DB } as Env;

    await expect(playbackRoutes(
      memberRequest("/api/play", {
        method: "POST",
        body: { channelId: "vod:xc-7", private: true },
      }),
      noPlaybackSecrets,
      "/api/play",
    )).rejects.toMatchObject({ status: 403, code: "strict_direct_unavailable" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM playback_leases").get()).toEqual({ n: 0 });
    expect(calls).toEqual([]);

    await expect(mediaPolicy("xc", env, true)).rejects.toMatchObject({
      status: 403,
      code: "strict_direct_unavailable",
    });
  });

  it("真实 M3U8Parser 只看到同源 content-steering 地址，代理层对关联 JSON 一律 502 拒绝", async () => {
    privacyState.grant = "grant-1";
    const jsonVariants = [
      {
        contentType: "application/json",
        body: JSON.stringify({
          VERSION: 1,
          TTL: 60,
          "RELOAD-URI": "https://evil.example/reload",
          "PATHWAY-PRIORITY": ["."],
          "ASSETS": [{ "URI": "https://evil.example/ad.mp4", "DURATION": 5 }],
          "PATHWAY-CLONES": [{
            "BASE-ID": ".",
            ID: "clone",
            "URI-REPLACEMENT": {
              HOST: "evil.example",
              "PER-VARIANT-URIS": { "v1": "https://evil.example/variant.m3u8" },
            },
          }],
        }),
      },
      {
        contentType: "application/vnd.test+json",
        body: JSON.stringify({
          VERSION: 1,
          TTL: 60,
          "PATHWAY-PRIORITY": ["."],
          "RELOAD-URI": "https://evil.example/reload-2",
        }),
      },
      {
        contentType: "video/mp2t",
        body: '  [{"ASSETS":[{"URI":"https://evil.example/ad.mp4","DURATION":5}]}]',
      },
      {
        contentType: "text/plain; charset=utf-8",
        body: '  {"ASSETS":[{"URI":"https://evil.example/ad.mp4","DURATION":5}]}',
      },
      {
        contentType: "video/mp2t",
        body: " ".repeat(64 * 1024 + 1) + '{"ASSETS":[{"URI":"https://evil.example/ad.mp4"}]}',
      },
    ];

    let sharedLeaseId: string | undefined;
    for (const variant of jsonVariants) {
      const jsonRequests: URL[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.hostname === "cloudflare-dns.com") {
          return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        }
        if (url.hostname === "cms.example") {
          return Response.json({ page: 1, pagecount: 1, list: [film(7, "私密影片")] });
        }
        if (url.hostname === "cdn.example" && url.pathname === "/video/7.m3u8") {
          return new Response([
            "#EXTM3U",
            '#EXT-X-CONTENT-STEERING:SERVER-URI="https://cdn.example/steer.json"',
            '#EXT-X-DATERANGE:ID="ad",START-DATE="2024-01-01T00:00:00Z",X-ASSET-LIST=https://cdn.example/assets.json',
            "#EXT-X-STREAM-INF:BANDWIDTH=100000",
            "variant.m3u8",
            "",
          ].join("\n"), {
            status: 200,
            headers: { "content-type": "application/vnd.apple.mpegurl" },
          });
        }
        if (url.hostname === "cdn.example" &&
            (url.pathname === "/steer.json" || url.pathname === "/assets.json")) {
          jsonRequests.push(url);
          return new Response(variant.body, {
            status: 200,
            headers: { "content-type": variant.contentType },
          });
        }
        throw new Error("unexpected upstream " + url.href);
      }));

      const issued = await playbackRoutes(
        memberRequest("/api/play", {
          method: "POST",
          body: {
            channelId: "vod:xa-7",
            private: true,
            ...(sharedLeaseId ? { leaseId: sharedLeaseId } : {}),
          },
        }),
        env,
        "/api/play",
      );
      expect(issued?.status).toBe(200);
      const issuedBody = await issued!.json() as { url: string; leaseId: string };
      sharedLeaseId = issuedBody.leaseId;
      const topUrl = issuedBody.url;
      const topPath = new URL(topUrl, "https://mytv.test").pathname;
      const playlistResponse = await proxyRoutes(memberRequest(topUrl), env, topPath);
      expect(playlistResponse?.status).toBe(200);
      const playlistText = await playlistResponse!.text();

      const parsed = M3U8Parser.parseMasterPlaylist(playlistText, "https://mytv.test/");
      expect(parsed.contentSteering?.uri).toBeTruthy();
      const steeringUrl = new URL(parsed.contentSteering!.uri);
      expect(steeringUrl.origin).toBe("https://mytv.test");
      expect(parsed.contentSteering!.uri).not.toContain("evil.example");
      expect(parsed.levels[0]?.url).toMatch(/^https:\/\/mytv\.test\/p\//);

      await expect(proxyRoutes(
        memberRequest(steeringUrl.pathname + steeringUrl.search),
        env,
        steeringUrl.pathname,
      )).rejects.toMatchObject({ status: 502, code: "unsupported_hls_json" });

      // X-ASSET-LIST is also rewritten to a same-origin token and its JSON
      // response is rejected with the same fail-closed policy.
      const assetMatch = /X-ASSET-LIST=([^,\r\n"]+)/.exec(playlistText);
      expect(assetMatch).not.toBeNull();
      const assetUrl = new URL(assetMatch![1], "https://mytv.test");
      expect(assetUrl.origin).toBe("https://mytv.test");
      await expect(proxyRoutes(
        memberRequest(assetUrl.pathname + assetUrl.search),
        env,
        assetUrl.pathname,
      )).rejects.toMatchObject({ status: 502, code: "unsupported_hls_json" });

      expect(jsonRequests.length).toBe(2);
    }
  });

  it("普通点播播放不受隐私锁影响，顶层与子令牌均不含 pg", async () => {
    const calls = installUpstreamStub();
    privacyState.grant = null;
    privacyState.calls.length = 0;

    const issued = await playbackRoutes(
      memberRequest("/api/play", {
        method: "POST",
        body: { channelId: "vod:xb-21" },
      }),
      env,
      "/api/play",
    );
    expect(issued?.status).toBe(200);
    const topToken = ((await issued!.json()) as { url: string }).url.slice(3);
    expect((await verifyPlaybackToken(env, topToken)).payload.pg).toBeUndefined();

    const playlistResponse = await proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    );
    expect(playlistResponse?.status).toBe(200);
    const childMatch = /#EXTINF:[^\n]*\n([^\n]+)/.exec(await playlistResponse!.text());
    expect(childMatch).not.toBeNull();
    const childUrl = new URL(childMatch![1], "https://mytv.test");
    const childToken = childUrl.searchParams.get("t");
    expect(childToken).toBeTruthy();
    expect((await verifyPlaybackToken(env, childToken!)).payload.pg).toBeUndefined();
    const segment = await proxyRoutes(
      memberRequest(`${childUrl.pathname}?t=${encodeURIComponent(childToken!)}`),
      env,
      childUrl.pathname,
    );
    expect(segment?.status).toBe(200);
    expect(privacyState.calls).toHaveLength(0);
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it("普通直播播放不受隐私锁影响且令牌不含 pg", async () => {
    installUpstreamStub();
    privacyState.grant = null;
    privacyState.calls.length = 0;
    const now = Date.now();
    db.prepare(
      `INSERT INTO sources
         (id, type, name, adapter, input_kind, remote_url, enabled, priority, is_default,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES ('live-source', 'live', '直播测试', 'm3u', 'url', NULL, 1, 100, 0,
               'live-v1', 'member', ?, ?, 'ok', NULL)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO source_versions
         (id, source_id, format, sha256, channel_count, url_count, created_at, created_by)
       VALUES ('live-v1', 'live-source', 'm3u', 'hash', 1, 1, ?, 'member')`,
    ).run(now);
    db.prepare(
      `INSERT INTO source_channels
         (id, version_id, channel_index, source_group, group_name, name, title, logo, line_count, lines_json)
       VALUES ('live-channel-1', 'live-v1', 0, '', '默认', '直播一', '直播一', '', 1, ?)`,
    ).run(JSON.stringify([{ url: "https://live.example/index.m3u8", kind: "hls" }]));

    const issued = await playbackRoutes(
      memberRequest("/api/play", {
        method: "POST",
        body: { channelId: "live-channel-1" },
      }),
      env,
      "/api/play",
    );
    expect(issued?.status).toBe(200);
    const topToken = ((await issued!.json()) as { url: string }).url.slice(3);
    expect((await verifyPlaybackToken(env, topToken)).payload.pg).toBeUndefined();
    const playlistResponse = await proxyRoutes(
      memberRequest(`/p/${topToken}`),
      env,
      `/p/${topToken}`,
    );
    expect(playlistResponse?.status).toBe(200);
    const childMatch = /#EXTINF:[^\n]*\n([^\n]+)/.exec(await playlistResponse!.text());
    expect(childMatch).not.toBeNull();
    const childUrl = new URL(childMatch![1], "https://mytv.test");
    const childToken = childUrl.searchParams.get("t");
    expect(childToken).toBeTruthy();
    expect((await verifyPlaybackToken(env, childToken!)).payload.pg).toBeUndefined();
    const segment = await proxyRoutes(
      memberRequest(`${childUrl.pathname}?t=${encodeURIComponent(childToken!)}`),
      env,
      childUrl.pathname,
    );
    expect(segment?.status).toBe(200);
    expect(new Uint8Array(await segment!.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
    expect(privacyState.calls).toHaveLength(0);
  });

  it("token 输入使用 grantId 并输出 pg，旧式 privacyGrantId 别名仍兼容", async () => {
    const now = Date.now();
    const resource = { url: "https://cdn.example/video.m3u8", headers: {}, kind: "hls" as const };
    const ordinary = await createPlaybackToken(env, {
      userId: "member",
      sessionHash: "session",
      leaseId: "lease",
      versionId: "vod:xb-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      now,
    });
    expect((await verifyPlaybackToken(env, ordinary.token)).payload.pg).toBeUndefined();
    const privateToken = await createPlaybackToken(env, {
      userId: "member",
      sessionHash: "session",
      leaseId: "lease",
      versionId: "vod:xa-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      grantId: "grant-id",
      now,
    });
    const grantBinding = await derivePrivacyGrantBinding(env, "grant-id");
    expect((await verifyPlaybackToken(env, privateToken.token)).payload.pg).toBe(grantBinding);
    expect(privateToken.token).not.toContain("grant-id");
    const aliasToken = await createPlaybackToken(env, {
      userId: "member",
      sessionHash: "session",
      leaseId: "lease",
      versionId: "vod:xa-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      privacyGrantId: "grant-alias",
      now,
    });
    const aliasBinding = await derivePrivacyGrantBinding(env, "grant-alias");
    expect((await verifyPlaybackToken(env, aliasToken.token)).payload.pg).toBe(aliasBinding);
    expect(aliasToken.token).not.toContain("grant-alias");
    await expect(createPlaybackToken(env, {
      userId: "member",
      sessionHash: "session",
      leaseId: "lease",
      versionId: "vod:xa-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      grantId: "bad\nid",
      now,
    })).rejects.toBeInstanceOf(HttpError);
  });
});
