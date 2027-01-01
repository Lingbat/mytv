import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { derivePrivacyGrantBinding } from "../../src/worker/lib/privacy-binding";
import {
  MAX_PRIVATE_IMAGE_BYTES,
  PRIVATE_IMAGE_PATH,
  PRIVATE_IMAGE_TOKEN_TTL_MS,
  detectRasterImageType,
  privateImageProxyUrl,
  verifyPrivateImageToken,
  type PrivateImageKind,
  type RasterImageType,
} from "../../src/worker/lib/private-image";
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
const GRANT_ROTATED = "B".repeat(43);
const VALID_URL = "https://img.example/private/poster.jpg?token=1";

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

function imagePath(params: Record<string, string> | URLSearchParams): string {
  return PRIVATE_IMAGE_PATH + "?" + (params instanceof URLSearchParams
    ? params.toString()
    : new URLSearchParams(params).toString());
}

function insertGrant(grant = GRANT): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO privacy_grants
       (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
     VALUES (?, 'member', ?, 1, ?, ?, ?)
     ON CONFLICT(session_hash) DO UPDATE SET
       grant_id = excluded.grant_id, pin_version = excluded.pin_version,
       last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at`,
  ).run(sessionHash, grant, now, now, now + 60_000);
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

function isDohHost(hostname: string): boolean {
  return hostname === "cloudflare-dns.com" || hostname === "dns.google";
}

function publicDnsResponse(url: URL): Response {
  return Response.json({
    Answer: url.searchParams.get("type") === "A"
      ? [{ type: 1, data: "93.184.216.34" }]
      : [],
  });
}

function stubFetch(
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  dns: (url: URL) => Response | Promise<Response> = publicDnsResponse,
): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (isDohHost(url.hostname)) return dns(url);
    return respond(url, init);
  }));
  return calls;
}

async function tokenPath(
  options: {
    url?: string;
    sourceId?: string;
    filmId?: string;
    kind?: PrivateImageKind;
    grantBinding?: string;
    now?: number;
    ttlMs?: number;
  } = {},
): Promise<string> {
  const grantBinding = options.grantBinding ?? await derivePrivacyGrantBinding(env, GRANT);
  return privateImageProxyUrl(env, {
    sourceId: options.sourceId ?? "xa",
    filmId: options.filmId ?? "xa-7",
    kind: options.kind ?? "pic",
    url: options.url ?? VALID_URL,
    grantBinding,
    now: options.now,
    ttlMs: options.ttlMs,
  });
}

function tokenFromPath(path: string): string {
  return new URL(path, "https://mytv.test").searchParams.get("token") ?? "";
}

function forgeClaims(path: string, mutate: (claims: Record<string, unknown>) => void): string {
  const [payloadPart, signaturePart] = tokenFromPath(path).split(".");
  const claims = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<string, unknown>;
  mutate(claims);
  const forgedPayload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return PRIVATE_IMAGE_PATH + "?token=" + encodeURIComponent(forgedPayload + "." + signaturePart);
}

const RASTER_BYTES: Record<RasterImageType, Uint8Array<ArrayBuffer>> = {
  "image/jpeg": new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]),
  "image/png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
  "image/gif": new TextEncoder().encode("GIF89a\x01\x00\x01\x00"),
  "image/webp": new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
  ]),
  "image/avif": new Uint8Array([
    0, 0, 0, 24,
    0x66, 0x74, 0x79, 0x70,
    0x61, 0x76, 0x69, 0x66,
    0, 0, 0, 0,
    0x6d, 0x69, 0x66, 0x31,
    0x61, 0x76, 0x69, 0x65,
  ]),
};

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

describe("私密点播同源图片代理", () => {
  it("要求登录和有效 private grant，未授权前不访问图片上游", async () => {
    const path = await tokenPath();
    const calls = stubFetch(() => {
      throw new Error("must not fetch image before authorization");
    });
    await expect(vodRoutes(request(path, null), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(0);

    db.prepare("DELETE FROM privacy_grants WHERE session_hash = ?").run(sessionHash);
    await expect(vodRoutes(request(path), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    expect(calls).toHaveLength(0);
  });

  it("只接受令牌中的绑定地址，拒绝裸参数、非私密来源与不安全 URL", async () => {
    const calls = stubFetch(() => {
      throw new Error("must not fetch image for rejected target");
    });
    const locked = async (path: string) =>
      vodRoutes(request(path), env, PRIVATE_IMAGE_PATH)
        .then(() => null, (error: { status: number; code: string; message: string }) => error);

    // Legacy/bare query parameters are never accepted as authority.
    const bare = await locked(imagePath({
      private: "1",
      source: "xa",
      id: "xa-7",
      url: VALID_URL,
    }));
    expect(bare).toMatchObject({ status: 400, code: "bad_image" });

    for (const [sourceId, filmId] of [["xb", "xb-21"], ["xc", "xc-1"], ["xg", "xg-1"], ["zz", "zz-1"]]) {
      const error = await locked(await tokenPath({
        sourceId,
        filmId,
        url: "https://img.example/public-poster.jpg",
      }));
      expect(error).toMatchObject({ status: 403, code: "private_source_locked" });
    }

    for (const unsafe of [
      "http://img.example/poster.jpg",
      "https://127.0.0.1/poster.jpg",
      "https://localhost/poster.jpg",
      "https://169.254.169.254/latest/meta-data",
      "https://img.internal/poster.jpg",
      "https://img.example:8443/poster.jpg",
      "https://user:pass@img.example/poster.jpg",
      "https://img.example/poster with space.jpg",
    ]) {
      expect(await tokenPath({ url: unsafe }), unsafe).toBe("");
    }
    expect(calls.filter(call => !isDohHost(call.url.hostname))).toHaveLength(0);

    const blockedToken = await tokenPath({ url: "https://dns-to-localhost.example/poster.jpg" });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) {
        return Response.json({
          Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "127.0.0.1" }] : [],
        });
      }
      throw new Error("must not fetch blocked DNS target");
    }));
    await expect(vodRoutes(request(blockedToken), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 400, code: "bad_image" });
  });

  it("HMAC 令牌篡改 url/film/kind/签名与过期均拒绝且不访问上游", async () => {
    const path = await tokenPath();
    const calls = stubFetch(() => {
      throw new Error("must not fetch tampered token");
    });
    const cases = [
      forgeClaims(path, claims => { claims.u = "https://evil.example/x.jpg"; }),
      forgeClaims(path, claims => { claims.f = "xa-8"; }),
      forgeClaims(path, claims => { claims.k = "backdrop"; }),
      (() => {
        const token = tokenFromPath(path);
        const replacement = token.endsWith("A") ? "B" : "A";
        return PRIVATE_IMAGE_PATH + "?token=" + encodeURIComponent(token.slice(0, -1) + replacement);
      })(),
      await tokenPath({
        now: Date.now() - PRIVATE_IMAGE_TOKEN_TTL_MS - 1000,
        ttlMs: 1000,
      }),
    ];

    for (const target of cases) {
      await expect(vodRoutes(request(target), env, PRIVATE_IMAGE_PATH))
        .rejects.toMatchObject({ status: 400, code: "bad_image" });
    }
    expect(calls).toHaveLength(0);
  });

  it("校验 JPEG/PNG/GIF/WebP/AVIF magic 与 MIME 一致，并强制 no-store 与准确长度", async () => {
    expect(Object.entries(RASTER_BYTES).map(([type, bytes]) => [type, detectRasterImageType(bytes)]))
      .toEqual(Object.keys(RASTER_BYTES).map(type => [type, type]));

    for (const type of Object.keys(RASTER_BYTES) as RasterImageType[]) {
      const bytes = RASTER_BYTES[type];
      const calls = stubFetch((url) => {
        if (url.hostname !== "img.example") throw new Error("unexpected host " + url.hostname);
        return new Response(bytes, {
          status: 200,
          headers: { "content-type": `${type}; charset=binary`, "content-length": String(bytes.length) },
        });
      });
      const response = await vodRoutes(
        request(await tokenPath()),
        env,
        PRIVATE_IMAGE_PATH,
      );
      expect(response?.status).toBe(200);
      expect(response?.headers.get("content-type")).toBe(type);
      expect(response?.headers.get("cache-control")).toBe("no-store");
      expect(response?.headers.get("pragma")).toBe("no-cache");
      expect(response?.headers.get("expires")).toBe("0");
      expect(response?.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response?.headers.get("content-security-policy")).toBe("default-src 'none'");
      expect(response?.headers.get("content-length")).toBe(String(bytes.length));
      expect(new Uint8Array(await response!.arrayBuffer())).toEqual(bytes);

      const imageCall = calls.find(call => call.url.hostname === "img.example");
      expect(imageCall).toBeTruthy();
      expect(imageCall!.init?.redirect).toBe("manual");
      const sentHeaders = new Headers(imageCall!.init?.headers);
      expect(sentHeaders.get("cookie")).toBeNull();
      expect(sentHeaders.get("authorization")).toBeNull();
    }
  });

  it("magic 不符、SVG 伪装、不足字节、非 200、重定向和超限统一 502", async () => {
    const path = await tokenPath();
    const jpeg = RASTER_BYTES["image/jpeg"];
    const png = RASTER_BYTES["image/png"];
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    const failures: Array<() => Response> = [
      () => new Response("<html>no</html>", { headers: { "content-type": "text/html" } }),
      () => new Response(svg, { headers: { "content-type": "image/svg+xml" } }),
      () => new Response(svg, { headers: { "content-type": "image/jpeg" } }),
      () => new Response(svg, { headers: { "content-type": "image/webp" } }),
      () => new Response(jpeg, { headers: { "content-type": "image/png" } }),
      () => new Response(png, { headers: { "content-type": "image/jpeg" } }),
      () => new Response(new Uint8Array([0xff, 0xd8]), { headers: { "content-type": "image/jpeg" } }),
      () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "content-type": "image/jpeg" } }),
      () => new Response(jpeg, { status: 201, headers: { "content-type": "image/jpeg" } }),
      () => new Response(jpeg, { status: 206, headers: { "content-type": "image/jpeg" } }),
      () => new Response("missing", { status: 404, headers: { "content-type": "image/jpeg" } }),
      () => new Response(null, { status: 302, headers: { location: "https://evil.example/x.jpg" } }),
      () => new Response(jpeg, {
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
      stubFetch(() => makeResponse());
      const error = await vodRoutes(request(path), env, PRIVATE_IMAGE_PATH)
        .then(() => null, (e: { status: number; code: string; message: string }) => e);
      expect(error).toMatchObject({ status: 502, code: "image_unavailable" });
      expect(JSON.stringify(error)).not.toContain("img.example");
      expect(JSON.stringify(error)).not.toContain("poster.jpg");
      expect(JSON.stringify(error)).not.toContain("evil.example");
    }
  });

  it("私密图片 DNS 检查在 DoH 503 或空应答时 fail-closed，不请求图片上游", async () => {
    const unavailablePath = await tokenPath({ url: "https://doh-503.example/poster.jpg" });
    let imageRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) return new Response("{}", { status: 503 });
      imageRequests += 1;
      throw new Error("must not fetch image after DoH failure");
    }));
    await expect(vodRoutes(request(unavailablePath), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 502, code: "image_unavailable" });
    expect(imageRequests).toBe(0);

    const emptyPath = await tokenPath({ url: "https://doh-empty.example/poster.jpg" });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) return Response.json({ Answer: [] });
      imageRequests += 1;
      throw new Error("must not fetch image without a public DNS answer");
    }));
    await expect(vodRoutes(request(emptyPath), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 502, code: "image_unavailable" });
    expect(imageRequests).toBe(0);
  });

  it("strict DoH 不走允许缓存，同主机后续解析到私网时也拒绝", async () => {
    const path = await tokenPath({ url: "https://dns-rebind.example/poster.jpg" });
    let resolvedPrivate = false;
    let imageRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) {
        return Response.json({
          Answer: url.searchParams.get("type") === "A"
            ? [{ type: 1, data: resolvedPrivate ? "10.0.0.8" : "93.184.216.34" }]
            : [],
        });
      }
      imageRequests += 1;
      return new Response(RASTER_BYTES["image/jpeg"], {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }));
    expect((await vodRoutes(request(path), env, PRIVATE_IMAGE_PATH))?.status).toBe(200);
    expect(imageRequests).toBe(1);

    resolvedPrivate = true;
    await expect(vodRoutes(request(path), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 400, code: "bad_image" });
    expect(imageRequests).toBe(1);
  });

  it("来源撤销、grant 删除和 grant 轮换都会立即作废旧图片令牌", async () => {
    const path = await tokenPath();
    const calls = stubFetch(() => new Response(RASTER_BYTES["image/jpeg"], {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    }));
    expect((await vodRoutes(request(path), env, PRIVATE_IMAGE_PATH))?.status).toBe(200);
    const imageCalls = () => calls.filter(call => call.url.hostname === "img.example").length;
    expect(imageCalls()).toBe(1);

    db.prepare("DELETE FROM private_vod_sources WHERE source_id = 'xa'").run();
    await expect(vodRoutes(request(path), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 403, code: "private_source_locked" });
    expect(imageCalls()).toBe(1);

    db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
    insertGrant(GRANT_ROTATED);
    await expect(vodRoutes(request(path), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 403, code: "privacy_grant_stale" });
    expect(imageCalls()).toBe(1);

    db.prepare("DELETE FROM privacy_grants WHERE session_hash = ?").run(sessionHash);
    await expect(vodRoutes(request(path), env, PRIVATE_IMAGE_PATH))
      .rejects.toMatchObject({ status: 403, code: "privacy_locked" });
    expect(imageCalls()).toBe(1);
  });

  it("私密 /api/vod 签发绑定令牌；客户端裸参数和篡改令牌无法换取任意图片", async () => {
    const poster = "https://tu.iqiyizyimg.com/2026/private-poster.jpg";
    const backdrop = "https://tu.iqiyizyimg.com/2026/private-backdrop.jpg";
    const publicPoster = "https://tu.iqiyizyimg.com/2026/public-poster.jpg";
    const pageCalls: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      pageCalls.push(url);
      if (isDohHost(url.hostname)) return publicDnsResponse(url);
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
      throw new Error("must not fetch artwork while rewriting /api/vod");
    }));

    const privateResponse = await vodRoutes(
      request("/api/vod?private=1&source=xa&id=xa-7"),
      env,
      "/api/vod",
    );
    const detail = await privateResponse!.json() as { id: string; pic: string; backdrop: string };
    expect(detail.id).toBe("xa-7");
    const grantBinding = await derivePrivacyGrantBinding(env, GRANT);
    const issued = new Map<string, string>();
    for (const [field, original, kind] of [
      ["pic", poster, "pic"],
      ["backdrop", backdrop, "backdrop"],
    ] as const) {
      const proxy = new URL(detail[field], "https://mytv.test");
      expect(proxy.pathname).toBe(PRIVATE_IMAGE_PATH);
      expect([...proxy.searchParams.keys()]).toEqual(["token"]);
      expect(proxy.searchParams.has("url")).toBe(false);
      expect(proxy.searchParams.has("source")).toBe(false);
      expect(proxy.searchParams.has("id")).toBe(false);
      expect(detail[field]).not.toContain(encodeURIComponent(original));
      const token = proxy.searchParams.get("token") ?? "";
      expect(token.split(".")).toHaveLength(2);
      const verified = await verifyPrivateImageToken(env, token, grantBinding);
      expect(verified).toMatchObject({ sourceId: "xa", filmId: "xa-7", kind });
      expect(verified.url.href).toBe(original);
      issued.set(kind, detail[field]);
    }

    const privateList = await (await vodRoutes(
      request("/api/vod?private=1&source=xa&q=test"),
      env,
      "/api/vod",
    ))!.json() as { list: Array<{ id: string; pic: string }> };
    const listPic = new URL(privateList.list[0].pic, "https://mytv.test");
    expect(listPic.pathname).toBe(PRIVATE_IMAGE_PATH);
    expect([...listPic.searchParams.keys()]).toEqual(["token"]);

    // Ordinary dynamic browsing keeps the original https artwork URL.
    const ordinaryResponse = await vodRoutes(
      request("/api/vod?q=%E6%99%AE%E9%80%9A"),
      env,
      "/api/vod",
    );
    const ordinary = await ordinaryResponse!.json() as { list: Array<{ id: string; pic: string }> };
    const publicCard = ordinary.list.find(card => card.id === "xb-21");
    expect(publicCard?.pic).toBe(publicPoster);

    // A real issued token cannot be edited into a different URL/film/kind or
    // signature, and raw url/source/id parameters are not accepted at all.
    const picPath = issued.get("pic")!;
    const forgedPaths = [
      forgeClaims(picPath, claims => { claims.u = "https://evil.example/x.ico"; }),
      forgeClaims(picPath, claims => { claims.f = "xa-8"; }),
      forgeClaims(picPath, claims => { claims.k = "backdrop"; }),
      (() => {
        const token = tokenFromPath(picPath);
        const replacement = token.endsWith("A") ? "B" : "A";
        return PRIVATE_IMAGE_PATH + "?token=" + encodeURIComponent(token.slice(0, -1) + replacement);
      })(),
      imagePath({ private: "1", source: "xa", id: "xa-7", url: "https://evil.example/x.ico" }),
    ];
    const imageRequestsBefore = pageCalls.filter(url => url.hostname === "evil.example").length;
    for (const target of forgedPaths) {
      await expect(vodRoutes(request(target), env, PRIVATE_IMAGE_PATH))
        .rejects.toMatchObject({ status: 400, code: "bad_image" });
    }
    expect(pageCalls.filter(url => url.hostname === "evil.example")).toHaveLength(imageRequestsBefore);
  });
});
