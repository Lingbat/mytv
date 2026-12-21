import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { MAX_PRIVATE_IMAGE_BYTES, PRIVATE_IMAGE_PATH } from "../../src/worker/lib/private-image";
import { vodRoutes } from "../../src/worker/routes/vod";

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

const MEMBER_TOKEN = "member-token";
const GRANT = "A".repeat(43);

let db: DatabaseSync;
let env: Env;
let sessionHash: string;

async function addUser(id: string, role: "admin" | "user"): Promise<void> {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 0, 0)`,
  ).run(id, `user_${id}`, role);
}

async function addSession(userId: string, token: string): Promise<string> {
  const hash = await sha256Hex(token);
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, 'csrf', ?, ?)`,
  ).run(hash, userId, Date.now() - 1000, Date.now() + 600_000);
  return hash;
}

function request(path: string, cookie: string | null = `mytv_session=${MEMBER_TOKEN}`): Request {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  return new Request("https://mytv.test" + path, { method: "GET", headers });
}

function imagePath(params: Record<string, string>): string {
  return PRIVATE_IMAGE_PATH + "?" + new URLSearchParams(params).toString();
}

function insertGrant(): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO privacy_grants
       (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
     VALUES (?, 'member', ?, 1, ?, ?, ?)
     ON CONFLICT(session_hash) DO UPDATE SET
       grant_id = excluded.grant_id, pin_version = excluded.pin_version,
       last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at`,
  ).run(sessionHash, GRANT, now, now, now + 60_000);
}

function film(id: number, name: string, pic = "", backdrop = "") {
  return {
    vod_id: id,
    vod_name: name,
    type_id: 102,
    type_name: "成人",
    vod_year: "2025",
    vod_pic: pic,
    vod_pic_slide: backdrop,
    vod_play_url: `正片$https://cdn.example/video/${id}.m3u8`,
  };
}

interface FetchCall { url: URL; init?: RequestInit }

function stubImageFetch(
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    return respond(url, init);
  }));
  return calls;
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0003_health", "0008_vod_sources", "0009_privacy"]) {
    db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  }
  await addUser("member", "user");
  sessionHash = await addSession("member", MEMBER_TOKEN);
  db.prepare(
    `INSERT INTO privacy_settings (id, pin_hash, idle_minutes, pin_version, updated_by, updated_at)
     VALUES (1, 'hash', 15, 1, NULL, 1)`,
  ).run();
  insertGrant();
  const insert = db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, 'cdn.example', ?, ?, 1, 1)`,
  );
  insert.run("xa", "私密片库", "https://cms.example/provide/vod/", "adult", 0);
  insert.run("xb", "普通片库", "https://general.example/provide/vod/", "general", 1);
  insert.run("xc", "未开放成人", "https://adult2.example/provide/vod/", "adult", 0);
  insert.run("xg", "伪装私密普通", "https://general2.example/provide/vod/", "general", 1);
  db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
  db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xg')").run();
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "unit-test-signing-secret-not-for-production",
    ENCRYPTION_SECRET: "unit-test-encryption-secret-not-for-production",
  } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

const VALID_QUERY = {
  private: "1",
  source: "xa",
  id: "xa-7",
  url: "https://img.example/private/poster.jpg?token=1",
};

describe("私密点播同源图片代理", () => {
  it("要求登录和有效 private grant，未授权前不访问图片上游", async () => {
    const calls = stubImageFetch(() => new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg" } }));
    await expect(vodRoutes(request(imagePath(VALID_QUERY), null), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(0);

    db.prepare("DELETE FROM privacy_grants WHERE session_hash = ?").run(sessionHash);
    await expect(vodRoutes(request(imagePath(VALID_QUERY)), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    expect(calls).toHaveLength(0);
  });

  it("校验当前私密来源、所属影片 id 与 HTTPS 公网安全 URL", async () => {
    const calls = stubImageFetch(() => new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg" } }));
    const locked = async (query: Record<string, string>) =>
      vodRoutes(request(imagePath(query)), env, PRIVATE_IMAGE_PATH)
        .then(() => null, (error: { status: number; code: string; message: string }) => error);

    // Non-private, adult-without-private-marker and private-marked general are
    // all rejected exactly like a nonexistent source (no existence leak).
    const nonPrivate = await locked({ ...VALID_QUERY, source: "xb", id: "xb-21" });
    const notOptedIn = await locked({ ...VALID_QUERY, source: "xc", id: "xc-1" });
    const markedGeneral = await locked({ ...VALID_QUERY, source: "xg", id: "xg-1" });
    const missing = await locked({ ...VALID_QUERY, source: "zz", id: "zz-1" });
    for (const error of [nonPrivate, notOptedIn, markedGeneral, missing]) {
      expect(error).toMatchObject({ status: 403, code: "private_source_locked" });
    }
    expect(missing).toEqual(nonPrivate);

    for (const query of [
      { ...VALID_QUERY, private: "0" },
      { ...VALID_QUERY, id: "xb-7" },
      { ...VALID_QUERY, id: "xa-12345678901" },
      { ...VALID_QUERY, url: "http://img.example/poster.jpg" },
      { ...VALID_QUERY, url: "https://127.0.0.1/poster.jpg" },
      { ...VALID_QUERY, url: "https://localhost/poster.jpg" },
      { ...VALID_QUERY, url: "https://169.254.169.254/latest/meta-data" },
      { ...VALID_QUERY, url: "https://img.internal/poster.jpg" },
      { ...VALID_QUERY, url: "https://img.example:8443/poster.jpg" },
      { ...VALID_QUERY, url: "https://user:pass@img.example/poster.jpg" },
    ]) {
      await expect(vodRoutes(request(imagePath(query)), env, PRIVATE_IMAGE_PATH))
        .rejects.toMatchObject({ status: 400, code: "bad_image" });
    }
    expect(calls.filter(call => call.url.hostname === "img.example")).toHaveLength(0);

    // DNS resolving to a blocked IP must be rejected before fetching.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Answer: [{ type: 1, data: "127.0.0.1" }] });
      }
      throw new Error("must not fetch blocked host");
    }));
    await expect(vodRoutes(
      request(imagePath({ ...VALID_QUERY, url: "https://dns-to-localhost.example/poster.jpg" })),
      env,
      PRIVATE_IMAGE_PATH,
    )).rejects.toMatchObject({ status: 400, code: "bad_image" });
  });

  it("成功时代理图片字节并强制 no-store、白名单内容类型和大小上限", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x01, 0x02, 0x03]);
    const calls = stubImageFetch((url) => {
      if (url.hostname !== "img.example") throw new Error("unexpected host " + url.hostname);
      return new Response(bytes, {
        status: 200,
        headers: { "content-type": "image/jpeg; charset=binary", "content-length": String(bytes.length) },
      });
    });
    const response = await vodRoutes(
      request(imagePath(VALID_QUERY)),
      env,
      PRIVATE_IMAGE_PATH,
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("image/jpeg");
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("pragma")).toBe("no-cache");
    expect(response?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response?.headers.get("content-length")).toBe(String(bytes.length));
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(bytes);

    const imageCall = calls.find(call => call.url.hostname === "img.example");
    expect(imageCall).toBeTruthy();
    expect(imageCall!.init?.redirect).toBe("manual");
    const sentHeaders = new Headers(imageCall!.init?.headers);
    expect(sentHeaders.get("cookie")).toBeNull();
    expect(sentHeaders.get("authorization")).toBeNull();

    // Wrong content type / HTML / SVG / non-2xx / redirect / oversized images
    // all become one generic error that never echoes the upstream URL.
    const failures: Array<() => Response> = [
      () => new Response("<html>no</html>", { headers: { "content-type": "text/html" } }),
      () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
      () => new Response("missing", { status: 404, headers: { "content-type": "image/jpeg" } }),
      () => new Response(null, { status: 302, headers: { location: "https://evil.example/x.jpg" } }),
      () => new Response(new Uint8Array([1]), {
        headers: { "content-type": "image/jpeg", "content-length": String(MAX_PRIVATE_IMAGE_BYTES + 1) },
      }),
      () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(1024 * 1024);
          for (let i = 0; i < 5; i += 1) controller.enqueue(chunk);
          controller.close();
        },
      }), { headers: { "content-type": "image/png" } }),
    ];
    for (const makeResponse of failures) {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        return makeResponse();
      }));
      const error = await vodRoutes(
        request(imagePath(VALID_QUERY)),
        env,
        PRIVATE_IMAGE_PATH,
      ).then(() => null, (e: { status: number; code: string; message: string }) => e);
      expect(error).toMatchObject({ status: 502, code: "image_unavailable" });
      expect(JSON.stringify(error)).not.toContain("img.example");
      expect(JSON.stringify(error)).not.toContain("poster.jpg");
    }
  });

  it("来源撤销私密标记或授权失效后立即拒绝且不再请求图片上游", async () => {
    const calls = stubImageFetch(() => new Response(new Uint8Array([9, 8, 7]), {
      headers: { "content-type": "image/webp" },
    }));
    expect((await vodRoutes(request(imagePath(VALID_QUERY)), env, PRIVATE_IMAGE_PATH))?.status).toBe(200);

    db.prepare("DELETE FROM private_vod_sources WHERE source_id = 'xa'").run();
    await expect(vodRoutes(request(imagePath(VALID_QUERY)), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 403, code: "private_source_locked" });
    expect(calls.filter(call => call.url.hostname === "img.example")).toHaveLength(1);

    db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
    db.prepare("DELETE FROM privacy_grants WHERE session_hash = ?").run(sessionHash);
    await expect(vodRoutes(request(imagePath(VALID_QUERY)), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    expect(calls.filter(call => call.url.hostname === "img.example")).toHaveLength(1);
  });

  it("私密 /api/vod 响应把海报与横图改写为同源代理，普通浏览保持原始图片地址", async () => {
    const poster = "https://tu.iqiyizyimg.com/2026/private-poster.jpg";
    const backdrop = "https://tu.iqiyizyimg.com/2026/private-backdrop.jpg";
    const publicPoster = "https://tu.iqiyizyimg.com/2026/public-poster.jpg";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
      if (url.hostname === "cms.example") {
        if (url.searchParams.get("ac") === "list") return Response.json({ class: [{ type_id: 102, type_name: "成人" }] });
        return Response.json({ page: 1, pagecount: 1, list: [film(7, "私密影片", poster, backdrop)] });
      }
      if (url.hostname === "general.example") {
        return Response.json({
          page: 1,
          pagecount: 1,
          list: [{ ...film(21, "普通影片", publicPoster), type_id: 1, type_name: "动作片" }],
        });
      }
      return Response.json({ page: 1, pagecount: 1, list: [] });
    }));

    const privateResponse = await vodRoutes(
      request("/api/vod?private=1&source=xa&id=xa-7"),
      env,
      "/api/vod",
    );
    const detail = await privateResponse!.json() as { id: string; pic: string; backdrop: string };
    expect(detail.id).toBe("xa-7");
    for (const [field, original] of [["pic", poster], ["backdrop", backdrop]] as const) {
      const parsed = new URL(detail[field], "https://mytv.test");
      expect(parsed.pathname).toBe(PRIVATE_IMAGE_PATH);
      expect(parsed.searchParams.get("private")).toBe("1");
      expect(parsed.searchParams.get("source")).toBe("xa");
      expect(parsed.searchParams.get("id")).toBe("xa-7");
      expect(parsed.searchParams.get("url")).toBe(original);
      expect(detail[field].startsWith("/api/vod/image/private?")).toBe(true);
    }

    const privateList = await (await vodRoutes(
      request("/api/vod?private=1&source=xa&q=test"),
      env,
      "/api/vod",
    ))!.json() as { list: Array<{ id: string; pic: string }> };
    expect(privateList.list[0].pic.startsWith("/api/vod/image/private?")).toBe(true);

    // Ordinary dynamic browsing keeps the original https artwork URL.
    const ordinaryResponse = await vodRoutes(
      request("/api/vod?q=%E6%99%AE%E9%80%9A"),
      env,
      "/api/vod",
    );
    const ordinary = await ordinaryResponse!.json() as { list: Array<{ id: string; pic: string }> };
    const publicCard = ordinary.list.find(card => card.id === "xb-21");
    expect(publicCard?.pic).toBe(publicPoster);
  });
});
