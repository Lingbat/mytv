import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { handleError } from "../../src/worker/lib/http";
import { createSubscription, refreshSubscription } from "../../src/worker/lib/subscriptions";
import { getSubscriptionPreset, listSubscriptionPresets } from "../../src/worker/lib/subscription-presets";
import { subscriptionsRoutes } from "../../src/worker/routes/subscriptions";

const { checkVodMock } = vi.hoisted(() => ({ checkVodMock: vi.fn() }));
vi.mock("../../src/worker/lib/vod-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/worker/lib/vod-check")>();
  return { ...actual, checkVod: checkVodMock };
});

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const execute = () => {
      const statement = this.database.prepare(sql);
      if (/^\s*SELECT\b/i.test(sql)) {
        return {
          success: true,
          results: statement.all(...(args as never[])),
          meta: { changes: 0 },
        };
      }
      const result = statement.run(...(args as never[]));
      return {
        success: true,
        results: [],
        meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
      };
    };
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
      all: async <T>() => {
        const result = execute();
        return { results: result.results as T[], success: true, meta: result.meta };
      },
      run: async () => execute(),
      _execute: execute,
    };
    return statement;
  }

  async batch(statements: Array<{ _execute: () => { success: boolean; results: unknown[]; meta: unknown } }>) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => statement._execute());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

let db: DatabaseSync;
let env: Env;

async function call(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    token?: string | null;
    csrf?: string | null;
  } = {},
): Promise<Response> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? "admin-token" : options.token;
  if (token) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET" && method !== "HEAD") {
    const csrf = options.csrf === undefined ? "csrf" : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  let body: string | undefined;
  if (options.rawBody !== undefined) body = options.rawBody;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  try {
    const pathname = path.split("?")[0];
    const response = await subscriptionsRoutes(
      new Request(`https://mytv.test${path}`, { method, headers, body }),
      env,
      pathname,
    );
    return response ?? new Response(null, { status: 404 });
  } catch (error) {
    return handleError(error);
  }
}

function siteJson(name: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name,
    sites: [{
      name: "CMS",
      type: 1,
      api: "https://1.1.1.1/provide/vod/",
    }],
    ...extra,
  });
}

const ascii = (value: string): Uint8Array => new TextEncoder().encode(value);

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function base64Utf8(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function jpegImage(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);
}

function jpegWithTail(config: string): Uint8Array<ArrayBuffer> {
  return concatBytes(jpegImage(), ascii(" \n**"), ascii(base64Utf8(config)));
}

function gifWithTail(config: string): Uint8Array<ArrayBuffer> {
  const header = ascii("GIF89a");
  const logicalScreen = new Uint8Array([1, 0, 1, 0, 0x00, 0x00, 0x00]);
  const descriptor = new Uint8Array([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]);
  const lzwMinCodeSize = new Uint8Array([0x02]);
  // Fake 0x3B bytes live inside a length-delimited image sub-block.
  const imageData = new Uint8Array([0x02, 0x3b, 0x3b, 0x00]);
  return concatBytes(
    header,
    logicalScreen,
    descriptor,
    lzwMinCodeSize,
    imageData,
    new Uint8Array([0x3b]),
    ascii(" **"),
    ascii(base64Utf8(config)),
  );
}

function mockPublicFetch(handler: (url: URL) => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    return handler(url);
  }));
}

beforeEach(async () => {
  checkVodMock.mockReset();
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0010_subscriptions.sql", "utf8"));
  for (const [id, role] of [["admin", "admin"], ["member", "user"]] as const) {
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
    ).run(id, `user_${id}`, role);
  }
  for (const [user, token] of [["admin", "admin-token"], ["member", "member-token"]] as const) {
    db.prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
       VALUES (?, ?, 'csrf', 1, ?)`,
    ).run(await sha256Hex(token), user, Date.now() + 600_000);
  }
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("unexpected fetch");
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("订阅管理路由边界", () => {
  it("要求管理员会话、正确方法和写操作 CSRF，未知路径返回 null", async () => {
    expect((await call("/api/admin/subscriptions", { token: null })).status).toBe(401);
    expect((await call("/api/admin/subscriptions", { token: "member-token" })).status).toBe(403);
    expect((await call("/api/admin/subscriptions", { method: "PUT" })).status).toBe(405);
    expect((await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "文本", inputKind: "text", text: siteJson("text") },
      csrf: null,
    })).status).toBe(403);
    expect((await call("/api/admin/subscriptions/bad%2Fid")).status).toBe(400);
    expect(await subscriptionsRoutes(
      new Request("https://mytv.test/api/admin/not-subscriptions"),
      env,
      "/api/admin/not-subscriptions",
    )).toBeNull();
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("校验名称、输入类型和文本结构，不把原始文本写入数据库", async () => {
    const marker = "RAW_TEXT_MARKER_DO_NOT_STORE";
    const payload = {
      name: "原始订阅名",
      raw_secret: marker,
      sites: [
        { name: "CMS A", type: 1, api: "https://1.1.1.1/provide/vod/" },
        { name: "Spider B", type: 3, api: "csp_Demo" },
      ],
    };
    const response = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "  我的点播订阅  ", inputKind: "text", text: JSON.stringify(payload) },
    });
    expect(response.status).toBe(201);
    const created = await response.json() as {
      subscription: { id: string; name: string; version: number; count: number; format: string; remote: boolean };
    };
    expect(created.subscription).toMatchObject({
      name: "我的点播订阅",
      version: 1,
      count: 2,
      format: "tvbox",
      remote: false,
    });
    expect(created.subscription.id).toMatch(/^sub_/);

    const list = await call("/api/admin/subscriptions");
    expect(await list.json()).toEqual({
      subscriptions: [created.subscription],
      presets: listSubscriptionPresets(),
    });

    const detail = await call(`/api/admin/subscriptions/${created.subscription.id}`);
    expect(await detail.json()).toMatchObject({
      name: "我的点播订阅",
      version: 1,
      versions: [expect.objectContaining({ version: 1, createdAt: expect.any(Number) })],
      inspection: {
        format: "tvbox",
        entries: [
          expect.objectContaining({ kind: "cms" }),
          expect.objectContaining({ kind: "unsupported", reason: expect.stringContaining("需要外部运行器") }),
        ],
      },
    });

    const rows = [
      ...db.prepare("SELECT * FROM subscriptions").all(),
      ...db.prepare("SELECT * FROM subscription_versions").all(),
    ];
    expect(JSON.stringify(rows)).not.toContain(marker);
    expect(db.prepare("SELECT action FROM audit_log").all()).toContainEqual({
      action: "subscription.create",
    });

    expect((await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "", inputKind: "text", text: siteJson("x") },
    })).status).toBe(400);
    expect((await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "x", inputKind: "upload", text: "x" },
    })).status).toBe(400);
    expect((await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "x", inputKind: "text", text: '"bad"' },
    })).status).toBe(422);
  });

  it("通过管理员专用 no-store 接口返回固定入口列表", async () => {
    expect((await call("/api/admin/subscriptions/presets", { token: null })).status).toBe(401);
    expect((await call("/api/admin/subscriptions/presets", { token: "member-token" })).status).toBe(403);
    expect((await call("/api/admin/subscriptions/presets", { method: "POST" })).status).toBe(405);
    const response = await call("/api/admin/subscriptions/presets");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ presets: listSubscriptionPresets() });
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("远程订阅与 HPP 静态快照", () => {
  it("将 GitHub 文件页转为 Raw，仅保存静态声明而不保存插件正文", async () => {
    const raw = "https://raw.githubusercontent.com/example/repo/main/plugins/demo.js";
    const script = "const PRIVATE_BODY_MARKER = 'do-not-store'; export const meta = { id: 'demo', name: 'Demo', version: '1.2.0', mature: true };";
    mockPublicFetch((url) => {
      if (url.href === raw) return new Response(script, { headers: { "content-type": "text/javascript" } });
      throw new Error("unexpected " + url.href);
    });

    const response = await call("/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "单插件",
        inputKind: "url",
        remoteUrl: "https://github.com/example/repo/blob/main/plugins/demo.js",
      },
    });
    expect(response.status).toBe(201);
    const { subscription } = await response.json() as { subscription: { id: string; remote: boolean; format: string; count: number } };
    expect(subscription).toMatchObject({ remote: true, format: "hpp", count: 1 });

    const detail = await call(`/api/admin/subscriptions/${subscription.id}`);
    expect(await detail.json()).toMatchObject({
      inspection: {
        format: "hpp",
        singlePlugin: true,
        rawUrl: raw,
        entries: [{ kind: "hpp", id: "demo", mature: true, url: raw, reason: expect.stringContaining("1.2.0") }],
      },
    });
    const subscriptionRow = db.prepare("SELECT remote_url, input_kind FROM subscriptions").get();
    expect(subscriptionRow).toEqual({ remote_url: raw, input_kind: "url" });
    const allRows = JSON.stringify([
      ...db.prepare("SELECT * FROM subscriptions").all(),
      ...db.prepare("SELECT * FROM subscription_versions").all(),
    ]);
    expect(allRows).not.toContain("PRIVATE_BODY_MARKER");

    const actualFetchUrls = vi.mocked(fetch).mock.calls
      .map(([input]) => String(input))
      .filter((url) => !url.startsWith("https://cloudflare-dns.com/"));
    expect(actualFetchUrls).toEqual([raw]);
  });

  it("拒绝受限网络和 GitHub 仓库目录，且不发起请求", async () => {
    for (const remoteUrl of [
      "http://127.0.0.1/list.json",
      "https://127.0.0.1/list.json",
      "https://github.com/example/repo/tree/main",
    ]) {
      const response = await call("/api/admin/subscriptions", {
        method: "POST",
        body: { name: "bad", inputKind: "url", remoteUrl },
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 0 });
  });

  it("读取公开 HTTP/JSONC 多仓配置并展开 HTTP 与相对子仓", async () => {
    const remoteUrl = "http://1.1.1.1/release/config";
    const body = [
      "\uFEFF// 配置文件顶部注释",
      "{",
      '  "name": "HTTP 多仓",',
      '  "urls": [',
      '    {"name": "相对子仓", "url": "./sub/config"}, // 行内注释',
      '    {"name": "HTTP 子仓", "url": "http://8.8.8.8/child"}',
      "  ],",
      "}",
    ].join("\n");
    mockPublicFetch((url) => {
      if (url.href === remoteUrl) return new Response(body, { headers: { "content-type": "application/json" } });
      throw new Error("unexpected " + url.href);
    });

    const response = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "HTTP 多仓", inputKind: "url", remoteUrl },
    });
    expect(response.status).toBe(201);
    const created = await response.json() as {
      subscription: { id: string; remote: boolean; format: string; count: number };
    };
    expect(created.subscription).toMatchObject({ remote: true, format: "multi", count: 2 });
    const detail = await call(`/api/admin/subscriptions/${created.subscription.id}`);
    expect(await detail.json()).toMatchObject({
      inspection: {
        name: "HTTP 多仓",
        format: "multi",
        entries: [
          { kind: "subscription", name: "相对子仓", url: "http://1.1.1.1/release/sub/config" },
          { kind: "subscription", name: "HTTP 子仓", url: "http://8.8.8.8/child" },
        ],
      },
    });
    expect(db.prepare("SELECT remote_url, input_kind FROM subscriptions").get()).toEqual({
      remote_url: remoteUrl,
      input_kind: "url",
    });
  });

  it("从固定入口创建订阅时使用默认名称、保存固定 URL 与 preset 元数据", async () => {
    const preset = getSubscriptionPreset("fantaiying")!;
    const marker = "PRESET_CONFIG_BODY_MARKER_DO_NOT_STORE";
    const config = [
      "// 饭太硬路由夹具",
      JSON.stringify({
        name: "饭太硬固定入口",
        raw_secret: marker,
        sites: [{ name: "CMS", type: 1, api: "https://1.1.1.1/provide/vod/" }],
      }),
    ].join("\n");
    mockPublicFetch((url) => {
      if (url.href === new URL(preset.url).href) {
        return new Response(jpegWithTail(config), {
          headers: { "content-type": "image/x-ms-bmp" },
        });
      }
      throw new Error("unexpected " + url.href);
    });

    const response = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { inputKind: "preset", presetKey: "fantaiying", idempotencyKey: "preset-fantai" },
    });
    expect(response.status).toBe(201);
    const created = await response.json() as {
      subscription: { id: string; name: string; remote: boolean; format: string; count: number };
    };
    expect(created.subscription).toMatchObject({
      name: "饭太硬",
      remote: true,
      format: "tvbox",
      count: 1,
    });
    expect(db.prepare("SELECT input_kind, remote_url FROM subscriptions").get()).toEqual({
      input_kind: "url",
      remote_url: preset.url,
    });
    const detail = await call(`/api/admin/subscriptions/${created.subscription.id}`);
    expect(await detail.json()).toMatchObject({
      inspection: {
        name: "饭太硬固定入口",
        format: "tvbox",
        preset: {
          key: "fantaiying",
          group: "饭太硬",
          name: "饭太硬",
          parser: "image-tail-base64-jsonc",
        },
        entries: [{ kind: "cms", name: "CMS" }],
      },
    });
    const rows = JSON.stringify([
      ...db.prepare("SELECT * FROM subscriptions").all(),
      ...db.prepare("SELECT * FROM subscription_versions").all(),
    ]);
    expect(rows).not.toContain(marker);

    expect((await call("/api/admin/subscriptions", {
      method: "POST",
      body: { inputKind: "preset" },
    })).status).toBe(400);
    expect((await call("/api/admin/subscriptions", {
      method: "POST",
      body: { inputKind: "preset", presetKey: "missing" },
    })).status).toBe(400);
  });

  it("刷新固定入口时按 remote_url 复用 preset 解析器，失败不覆盖旧版本", async () => {
    const preset = getSubscriptionPreset("fantaiying")!;
    let payload = jpegWithTail(JSON.stringify({
      name: "固定入口 V1",
      sites: [{ name: "V1", type: 1, api: "https://1.1.1.1/provide/vod/" }],
    }));
    mockPublicFetch((url) => {
      if (url.href === new URL(preset.url).href) {
        return new Response(payload, { headers: { "content-type": "image/x-ms-bmp" } });
      }
      throw new Error("unexpected " + url.href);
    });
    const created = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { inputKind: "preset", presetKey: "fantaiying" },
    });
    const id = (await created.json() as { subscription: { id: string } }).subscription.id;
    const v1Before = db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(id);

    payload = jpegWithTail(JSON.stringify({
      name: "固定入口 V2",
      sites: [
        { name: "V2A", type: 1, api: "https://1.1.1.1/provide/vod/" },
        { name: "V2B", type: 1, api: "https://8.8.8.8/provide/vod/" },
      ],
    }));
    const refreshed = await call(`/api/admin/subscriptions/${id}/refresh`, {
      method: "POST",
      body: {},
    });
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({
      subscription: { id, version: 2, count: 2, remote: true },
      inspection: {
        name: "固定入口 V2",
        preset: { key: "fantaiying", parser: "image-tail-base64-jsonc" },
        entries: [{ name: "V2A" }, { name: "V2B" }],
      },
    });
    const v2Before = db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 2",
    ).get(id);

    payload = concatBytes(jpegImage(), ascii("  no marker"));
    const failed = await call(`/api/admin/subscriptions/${id}/refresh`, {
      method: "POST",
      body: {},
    });
    expect(failed.status).toBe(422);
    expect(db.prepare("SELECT current_version FROM subscriptions WHERE id = ?").get(id))
      .toEqual({ current_version: 2 });
    expect(db.prepare(
      "SELECT count(*) AS n FROM subscription_versions WHERE subscription_id = ?",
    ).get(id)).toEqual({ n: 2 });
    expect(db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(id)).toEqual(v1Before);
    expect(db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 2",
    ).get(id)).toEqual(v2Before);
  });

  it("直接读取肥猫备用 GIF 尾载荷配置，但不对门户入口自动递归", async () => {
    const remoteUrl = "http://1.1.1.1/fatcat-backup.gif";
    const config = JSON.stringify({
      name: "肥猫备用直读",
      sites: [{ name: "备用站点", type: 1, api: "https://1.1.1.1/provide/vod/" }],
    });
    mockPublicFetch((url) => {
      if (url.href === remoteUrl) {
        return new Response(gifWithTail(config), { headers: { "content-type": "image/gif" } });
      }
      throw new Error("unexpected " + url.href);
    });
    const response = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "肥猫备用", inputKind: "url", remoteUrl },
    });
    expect(response.status).toBe(201);
    const created = await response.json() as {
      subscription: { id: string; format: string; count: number };
    };
    expect(created.subscription).toMatchObject({ format: "tvbox", count: 1 });
    const detail = await call(`/api/admin/subscriptions/${created.subscription.id}`);
    expect(await detail.json()).toMatchObject({
      inspection: {
        name: "肥猫备用直读",
        entries: [{ kind: "cms", name: "备用站点" }],
      },
    });
  });
});

describe("不可变版本、刷新、回滚与并发保护", () => {
  it("刷新追加版本，回滚再追加旧快照，旧版本保持不变", async () => {
    const v1 = siteJson("V1", {
      sites: [{ name: "V1", type: 1, api: "https://1.1.1.1/provide/vod/" }],
    });
    const v2 = siteJson("V2", {
      sites: [
        { name: "V2A", type: 1, api: "https://1.1.1.1/provide/vod/" },
        { name: "V2B", type: 1, api: "https://8.8.8.8/provide/vod/" },
      ],
    });
    let remote = v1;
    mockPublicFetch(() => new Response(remote, { status: 200 }));

    const createdResponse = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "远程 TVBox", inputKind: "url", remoteUrl: "http://1.1.1.1/list" },
    });
    const { subscription } = await createdResponse.json() as { subscription: { id: string } };
    const id = subscription.id;
    const version1Before = db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(id) as { inspection_json: string };

    remote = v2;
    const refreshed = await call(`/api/admin/subscriptions/${id}/refresh`, {
      method: "POST",
      rawBody: "",
    });
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({
      subscription: { id, version: 2, count: 2, format: "tvbox", remote: true },
      inspection: { name: "V2", entries: [{ name: "V2A" }, { name: "V2B" }] },
    });

    const rolledBack = await call(`/api/admin/subscriptions/${id}/rollback`, {
      method: "POST",
      body: { version: 1 },
    });
    expect(rolledBack.status).toBe(200);
    expect(await rolledBack.json()).toMatchObject({
      subscription: { id, version: 3, count: 1, format: "tvbox" },
    });

    const detailResponse = await call(`/api/admin/subscriptions/${id}`);
    const detail = await detailResponse.json() as {
      version: number;
      versions: Array<{ version: number; createdAt: number }>;
      inspection: { name: string; entries: Array<{ name: string }> };
    };
    expect(detail.version).toBe(3);
    expect(detail.versions.map((item) => item.version)).toEqual([3, 2, 1]);
    expect(detail.inspection.name).toBe("V1");
    expect(detail.inspection.entries).toHaveLength(1);

    const version1After = db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(id) as { inspection_json: string };
    expect(version1After.inspection_json).toBe(version1Before.inspection_json);

    const callsBeforeMismatch = vi.mocked(fetch).mock.calls.length;
    expect((await call(`/api/admin/subscriptions/${id}/refresh`, {
      method: "POST",
      body: { expectedVersion: 1 },
    })).status).toBe(409);
    expect(vi.mocked(fetch).mock.calls.length).toBe(callsBeforeMismatch);
    expect((await call(`/api/admin/subscriptions/${id}/rollback`, {
      method: "POST",
      body: { version: 3 },
    })).status).toBe(400);
    expect((await call(`/api/admin/subscriptions/${id}/rollback`, {
      method: "POST",
      body: { version: 99, expectedVersion: 1 },
    })).status).toBe(400);
    expect((await call(`/api/admin/subscriptions/${id}/rollback`, {
      method: "POST",
      body: { version: 1, expectedVersion: 1 },
    })).status).toBe(409);
    expect(db.prepare(
      "SELECT current_version FROM subscriptions WHERE id = ?",
    ).get(id)).toEqual({ current_version: 3 });
  });

  it("只允许远程订阅刷新，失败的刷新不改变当前版本", async () => {
    const created = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "纯文本", inputKind: "text", text: siteJson("文本") },
    });
    const { subscription } = await created.json() as { subscription: { id: string } };
    mockPublicFetch(() => new Response("x", { status: 500 }));
    expect((await call(`/api/admin/subscriptions/${subscription.id}/refresh`, {
      method: "POST",
      body: {},
    })).status).toBe(409);
    expect(fetch).not.toHaveBeenCalled();

    mockPublicFetch(() => new Response(siteJson("远程"), { status: 200 }));
    const remoteCreated = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "远程", inputKind: "url", remoteUrl: "http://1.1.1.1/remote" },
    });
    const remoteId = (await remoteCreated.json() as { subscription: { id: string } }).subscription.id;
    const snapshotBefore = db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(remoteId) as { inspection_json: string };

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const failed = await call(`/api/admin/subscriptions/${remoteId}/refresh`, {
      method: "POST",
      body: {},
    });
    expect(failed.status).toBe(502);
    expect(db.prepare(
      "SELECT current_version FROM subscriptions WHERE id = ?",
    ).get(remoteId)).toEqual({ current_version: 1 });
    expect(db.prepare(
      "SELECT count(*) AS n FROM subscription_versions WHERE subscription_id = ?",
    ).get(remoteId)).toEqual({ n: 1 });
    expect(db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(remoteId)).toEqual(snapshotBefore);
  });

  it("并发刷新只允许一个提交，另一个返回冲突且不丢失版本", async () => {
    mockPublicFetch(() => new Response(siteJson("初始"), { status: 200 }));
    const created = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "并发", inputKind: "url", remoteUrl: "https://1.1.1.1/list.json" },
    });
    const id = (await created.json() as { subscription: { id: string } }).subscription.id;

    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async () => {
      arrived += 1;
      if (arrived === 2) release();
      await gate;
      return new Response(siteJson(`并发-${arrived}`), { status: 200 });
    }));

    const settled = await Promise.allSettled([
      refreshSubscription(env, id, { createdBy: "admin" }),
      refreshSubscription(env, id, { createdBy: "admin" }),
    ]);
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
    expect(rejected?.reason).toMatchObject({ status: 409, code: "subscription_conflict" });
    expect(db.prepare(
      "SELECT current_version, revision FROM subscriptions WHERE id = ?",
    ).get(id)).toEqual({ current_version: 2, revision: 2 });
    expect(db.prepare(
      "SELECT count(*) AS n FROM subscription_versions WHERE subscription_id = ?",
    ).get(id)).toEqual({ n: 2 });
  });

  it("最多保留最近 10 个版本，更早版本不可回滚", async () => {
    mockPublicFetch(() => new Response(siteJson("V1"), { status: 200 }));
    const created = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "十版", inputKind: "url", remoteUrl: "https://1.1.1.1/list.json" },
    });
    const id = (await created.json() as { subscription: { id: string } }).subscription.id;

    for (let index = 2; index <= 11; index += 1) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(siteJson(`V${index}`), { status: 200 })));
      const result = await refreshSubscription(env, id, { createdBy: "admin" });
      expect(result.summary.version).toBe(index);
    }
    const versions = db.prepare(
      "SELECT version FROM subscription_versions WHERE subscription_id = ? ORDER BY version",
    ).all(id) as Array<{ version: number }>;
    expect(versions.map((item) => item.version)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

    const detail = await call(`/api/admin/subscriptions/${id}`);
    expect((await detail.json() as { versions: Array<{ version: number }> }).versions).toHaveLength(10);
    const oldRollback = await call(`/api/admin/subscriptions/${id}/rollback`, {
      method: "POST",
      body: { version: 1 },
    });
    expect(oldRollback.status).toBe(404);
    expect(oldRollback.headers.get("content-type")).toContain("application/json");
  });
});

describe("批量健康检测与删除", () => {
  async function createMixedSubscription(): Promise<string> {
    const text = JSON.stringify({
      sites: [
        { name: "CMS 主站", type: 1, api: "https://1.1.1.1/provide/vod/" },
        { name: "Spider 站", type: 3, api: "csp_Demo" },
      ],
      plugins: [
        { id: "demo", name: "HPP Demo", version: "1.2.0", url: "https://8.8.8.8/plugin.js" },
      ],
    });
    const response = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "混合订阅", inputKind: "text", text },
    });
    expect(response.status).toBe(201);
    return (await response.json() as { subscription: { id: string } }).subscription.id;
  }

  it.each([[0, undefined], [1, "L4"], [2, "L5"], [3, "L6"]] as const)(
    "CMS 检测仅按已连续通过的前 %i 步展示级别", async (count, expected) => {
      const id = await createMixedSubscription();
      checkVodMock.mockResolvedValue({ steps: ["搜索", "详情", "地址"].map((name, i) =>
        ({ name, ok: i < count, message: "测试" })) });
      const response = await call(`/api/admin/subscriptions/${id}/check`, {
        method: "POST", body: { indices: [0], keyword: "样本" },
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { results: { verificationLevel?: string }[] };
      expect(body.results[0].verificationLevel).toBe(expected);
    },
  );

  it("最多检测 5 个明确勾选的 CMS/HPP 条目，CMS 仅测 API，HPP 只做静态读取", async () => {
    const id = await createMixedSubscription();
    checkVodMock.mockResolvedValue({
      steps: [
        { name: "搜索", ok: true, message: "ok" },
        { name: "详情", ok: true, message: "ok" },
        { name: "候选地址", ok: true, message: "ok" },
        { name: "HLS", ok: false, message: "请确认建议媒体主机后继续检测" },
        { name: "首分片", ok: false, message: "未执行" },
      ],
      suggestedHost: "cdn.example",
    });
    mockPublicFetch((url) => {
      if (url.href !== "https://8.8.8.8/plugin.js") throw new Error("unexpected " + url.href);
      return new Response("export const meta = { id: 'demo', name: 'HPP Demo', version: '1.2.0' };");
    });

    const response = await call(`/api/admin/subscriptions/${id}/check`, {
      method: "POST",
      body: { indices: [0, 2], keyword: "  测试影片  " },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [
        {
          name: "CMS 主站",
          verificationLevel: "L6",
          status: "warning",
          message: expect.stringMatching(/建议媒体主机 cdn\.example.*尚未验证播放/),
        },
        {
          name: "HPP Demo",
          status: "failed",
          message: expect.stringContaining("未执行插件"),
        },
      ],
    });
    expect(checkVodMock).toHaveBeenCalledTimes(1);
    expect(checkVodMock).toHaveBeenCalledWith({
      url: "https://1.1.1.1/provide/vod/",
      mediaHost: "",
      keyword: "测试影片",
    });
    const fetched = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    expect(fetched).toEqual(["https://8.8.8.8/plugin.js"]);
  });

  it("拒绝超量、重复、越界、非 CMS/HPP 条目和缺失关键词，不发请求", async () => {
    const id = await createMixedSubscription();
    for (const body of [
      { indices: [], keyword: "测试" },
      { indices: [0, 1, 2, 0, 1, 2], keyword: "测试" },
      { indices: [0, 0], keyword: "测试" },
      { indices: [1], keyword: "测试" },
      { indices: [3], keyword: "测试" },
      { indices: [0], keyword: "   " },
      { indices: "0", keyword: "测试" },
    ]) {
      const response = await call(`/api/admin/subscriptions/${id}/check`, {
        method: "POST",
        body,
      });
      expect(response.status).toBe(400);
    }
    expect(checkVodMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("HPP 版本变化给出警告；无远程地址时只提示静态快照，不执行插件", async () => {
    const id = await createMixedSubscription();
    mockPublicFetch(() => new Response(
      "export const meta = { id: 'demo', name: 'HPP Demo', version: '2.0.0' };",
    ));
    const changed = await call(`/api/admin/subscriptions/${id}/check`, {
      method: "POST",
      body: { indices: [2], keyword: "" },
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({
      results: [{
        name: "HPP Demo",
        status: "warning",
        message: expect.stringContaining("1.2.0 变为 2.0.0"),
      }],
    });
  });

  it("删除需要 CSRF 并同时移除所有版本，重复删除返回 404", async () => {
    const id = await createMixedSubscription();
    expect((await call(`/api/admin/subscriptions/${id}`, {
      method: "DELETE",
      csrf: null,
    })).status).toBe(403);
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 1 });

    const deleted = await call(`/api/admin/subscriptions/${id}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM subscription_versions").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT action FROM audit_log WHERE action = 'subscription.delete'").get())
      .toEqual({ action: "subscription.delete" });

    expect((await call(`/api/admin/subscriptions/${id}`, { method: "DELETE" })).status).toBe(404);
  });
});

describe("原子审计、幂等创建与分页", () => {
  it("同一管理员使用相同幂等键重试只创建一次，且只记一次审计", async () => {
    const body = {
      name: "幂等订阅",
      inputKind: "text",
      text: siteJson("幂等"),
      idempotencyKey: "retry-create-001",
    };
    const first = await call("/api/admin/subscriptions", { method: "POST", body });
    const second = await call("/api/admin/subscriptions", { method: "POST", body });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstId = (await first.json() as { subscription: { id: string } }).subscription.id;
    const secondId = (await second.json() as { subscription: { id: string } }).subscription.id;
    expect(secondId).toBe(firstId);
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM subscription_versions").get()).toEqual({ n: 1 });
    expect(db.prepare(
      "SELECT count(*) AS n FROM audit_log WHERE action = 'subscription.create'",
    ).get()).toEqual({ n: 1 });

    const other = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { ...body, idempotencyKey: "retry-create-002" },
    });
    expect(other.status).toBe(201);
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 2 });
    expect((await call("/api/admin/subscriptions", {
      method: "POST",
      body: { ...body, idempotencyKey: "bad key!" },
    })).status).toBe(400);
  });

  it("创建、刷新、回滚、删除的审计失败会回滚对应主写入且不返回成功", async () => {
    const failAudit = (action: string) => {
      db.exec(`CREATE TRIGGER audit_fail_${action.replace('.', '_')}
        BEFORE INSERT ON audit_log
        WHEN NEW.action = '${action}'
        BEGIN SELECT RAISE(FAIL, 'audit unavailable'); END`);
    };
    const clearAuditFailure = (action: string) => {
      db.exec(`DROP TRIGGER audit_fail_${action.replace('.', '_')}`);
    };

    failAudit("subscription.create");
    const failedCreate = await call("/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "审计失败",
        inputKind: "text",
        text: siteJson("失败"),
        idempotencyKey: "audit-failure-key",
      },
    });
    expect(failedCreate.status).toBe(500);
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM subscription_versions").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM audit_log").get()).toEqual({ n: 0 });
    clearAuditFailure("subscription.create");

    // The rolled-back idempotency key remains reusable after the failure.
    const retried = await call("/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "审计失败",
        inputKind: "text",
        text: siteJson("失败"),
        idempotencyKey: "audit-failure-key",
      },
    });
    expect(retried.status).toBe(201);

    mockPublicFetch(() => new Response(siteJson("远程"), { status: 200 }));
    const remoteCreated = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "远程审计", inputKind: "url", remoteUrl: "https://1.1.1.1/remote.json" },
    });
    const remoteId = (await remoteCreated.json() as { subscription: { id: string } }).subscription.id;

    failAudit("subscription.refresh");
    const failedRefresh = await call(`/api/admin/subscriptions/${remoteId}/refresh`, {
      method: "POST",
      body: {},
    });
    expect(failedRefresh.status).toBe(500);
    expect(db.prepare("SELECT current_version FROM subscriptions WHERE id = ?").get(remoteId))
      .toEqual({ current_version: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM subscription_versions WHERE subscription_id = ?").get(remoteId))
      .toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'subscription.refresh'").get())
      .toEqual({ n: 0 });
    clearAuditFailure("subscription.refresh");

    expect((await call(`/api/admin/subscriptions/${remoteId}/refresh`, {
      method: "POST",
      body: {},
    })).status).toBe(200);

    failAudit("subscription.rollback");
    const failedRollback = await call(`/api/admin/subscriptions/${remoteId}/rollback`, {
      method: "POST",
      body: { version: 1, expectedVersion: 2 },
    });
    expect(failedRollback.status).toBe(500);
    expect(db.prepare("SELECT current_version FROM subscriptions WHERE id = ?").get(remoteId))
      .toEqual({ current_version: 2 });
    expect(db.prepare("SELECT count(*) AS n FROM subscription_versions WHERE subscription_id = ?").get(remoteId))
      .toEqual({ n: 2 });
    expect(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'subscription.rollback'").get())
      .toEqual({ n: 0 });
    clearAuditFailure("subscription.rollback");

    failAudit("subscription.delete");
    const failedDelete = await call(`/api/admin/subscriptions/${remoteId}`, { method: "DELETE" });
    expect(failedDelete.status).toBe(500);
    expect(db.prepare("SELECT count(*) AS n FROM subscriptions WHERE id = ?").get(remoteId))
      .toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM subscription_versions WHERE subscription_id = ?").get(remoteId))
      .toEqual({ n: 2 });
    clearAuditFailure("subscription.delete");

    expect((await call(`/api/admin/subscriptions/${remoteId}`, { method: "DELETE" })).status).toBe(200);
    expect(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'subscription.delete'").get())
      .toEqual({ n: 1 });
  });

  it("按 updated_at DESC,id ASC 提供 keyset 分页并拒绝非法游标或 limit", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const response = await call("/api/admin/subscriptions", {
        method: "POST",
        body: { name: `分页-${index}`, inputKind: "text", text: siteJson(`分页${index}`) },
      });
      ids.push((await response.json() as { subscription: { id: string } }).subscription.id);
    }
    ids.forEach((id, index) => {
      db.prepare("UPDATE subscriptions SET updated_at = ? WHERE id = ?").run(1000 + index, id);
    });
    const expected = (db.prepare(
      "SELECT id FROM subscriptions ORDER BY updated_at DESC, id ASC",
    ).all() as Array<{ id: string }>).map((row) => row.id);

    const seen: string[] = [];
    let cursor = "";
    for (let page = 0; page < 3; page += 1) {
      const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const response = await call(`/api/admin/subscriptions?limit=2${suffix}`);
      expect(response.status).toBe(200);
      const body = await response.json() as {
        subscriptions: Array<{ id: string }>;
        nextCursor?: string;
      };
      seen.push(...body.subscriptions.map((item) => item.id));
      cursor = body.nextCursor ?? "";
      if (page < 2) expect(body.nextCursor).toEqual(expect.any(String));
      else expect(body).not.toHaveProperty("nextCursor");
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(5);

    expect((await call("/api/admin/subscriptions?limit=0")).status).toBe(400);
    expect((await call("/api/admin/subscriptions?limit=101")).status).toBe(400);
    expect((await call("/api/admin/subscriptions?cursor=not-a-cursor")).status).toBe(400);
  });
});

describe("存储层直接校验", () => {
  it("迁移可重复执行，且快照 JSON 经数据库层保留", async () => {
    expect(() => db.exec(readFileSync("migrations/0010_subscriptions.sql", "utf8"))).not.toThrow();
    const summary = await createSubscription(env, {
      name: "直接创建",
      inputKind: "text",
      remoteUrl: null,
      inspection: {
        format: "cms",
        name: "CMS",
        entries: [{ kind: "cms", name: "CMS", url: "https://1.1.1.1/provide/vod/", reason: "候选" }],
        warnings: [],
      },
      createdBy: "admin",
    });
    expect(summary).toMatchObject({ name: "直接创建", version: 1, count: 1, remote: false });
  });
});

describe("TVBox JS Spider 与 Type 4 订阅能力", () => {
  it("快照保留能力与阻塞信息，检测接口不执行外部运行器条目", async () => {
    const text = JSON.stringify({
      name: "TVBox 能力快照",
      spider: "https://1.1.1.1/spider.js;md5;self-sample",
      sites: [
        { name: "JS 引用站", type: 3, api: "csp_SelfSample" },
        { name: "Type 4 站", type: 4, api: "https://1.1.1.1/site.js" },
      ],
    });
    const created = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "TVBox 能力样本", inputKind: "text", text },
    });
    expect(created.status).toBe(201);
    const id = (await created.json() as { subscription: { id: string } }).subscription.id;

    const detail = await call(`/api/admin/subscriptions/${id}`);
    const data = await detail.json() as {
      inspection: { entries: Array<{ capability?: { runtime: string; label: string; supported: boolean; host: string; blocker?: string } }> };
    };
    expect(data.inspection.entries[0].capability).toMatchObject({
      runtime: "tvbox-js", label: "TVBox JS Spider", supported: false, host: "external",
    });
    expect(data.inspection.entries[1].capability).toMatchObject({
      runtime: "tvbox-js", label: "TVBox JS Spider", supported: false, host: "external",
    });
    expect(data.inspection.entries[2].capability).toMatchObject({
      runtime: "tvbox-type4", label: "TVBox Type 4", supported: false, host: "external",
    });

    const jsCheck = await call(`/api/admin/subscriptions/${id}/check`, {
      method: "POST",
      body: { indices: [1], keyword: "" },
    });
    expect(jsCheck.status).toBe(400);
    expect(await jsCheck.json()).toMatchObject({
      error: {
        code: "unsupported_check_entry",
        message: expect.stringMatching(/TVBox JS Spider.*不会在检测接口执行/),
      },
    });

    const type4Check = await call(`/api/admin/subscriptions/${id}/check`, {
      method: "POST",
      body: { indices: [2], keyword: "" },
    });
    expect(type4Check.status).toBe(400);
    expect(await type4Check.json()).toMatchObject({
      error: {
        code: "unsupported_check_entry",
        message: expect.stringMatching(/TVBox Type 4.*不会在检测接口执行/),
      },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Type 4 MacCMS 与 JS rule 静态 CMS 手动检测", () => {
  const okVodResult = {
    steps: [
      { name: "搜索", ok: true, message: "ok" },
      { name: "详情", ok: true, message: "ok" },
    ],
    suggestedHost: "",
  };

  it("Type 4 明确符合现有 MacCMS HTTPS 校验时进入 CMS 候选并可检测", async () => {
    const text = JSON.stringify({
      sites: [
        {
          name: "Type 4 MacCMS",
          type: 4,
          api: "https://1.1.1.1/api.php/provide/vod/?ac=detail&token=private-token",
        },
        { name: "Type 4 JS", type: 4, api: "https://1.1.1.1/site.js" },
      ],
    });
    const created = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "Type 4 可检测样本", inputKind: "text", text },
    });
    expect(created.status).toBe(201);
    const id = (await created.json() as { subscription: { id: string } }).subscription.id;

    const detailResponse = await call(`/api/admin/subscriptions/${id}`);
    const detail = await detailResponse.json() as {
      inspection: {
        entries: Array<{
          kind: string; url: string; reason: string;
          capability?: { runtime: string; supported: boolean };
        }>;
      };
    };
    expect(detail.inspection.entries[0]).toMatchObject({
      kind: "cms",
      url: "https://1.1.1.1/api.php/provide/vod/",
      reason: expect.stringMatching(/Type 4.*MacCMS JSON/),
      capability: { runtime: "maccms", supported: true },
    });
    expect(detail.inspection.entries[1]).toMatchObject({
      kind: "unsupported",
      url: "",
      capability: { runtime: "tvbox-type4", supported: false },
    });
    const stored = db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(id) as { inspection_json: string };
    expect(stored.inspection_json).not.toContain("private-token");

    checkVodMock.mockResolvedValue(okVodResult);
    const checked = await call(`/api/admin/subscriptions/${id}/check`, {
      method: "POST",
      body: { indices: [0], keyword: "手动样本" },
    });
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({
      results: [{ name: "Type 4 MacCMS", status: "ok" }],
    });
    expect(checkVodMock).toHaveBeenCalledTimes(1);
    expect(checkVodMock).toHaveBeenCalledWith({
      url: "https://1.1.1.1/api.php/provide/vod/",
      mediaHost: "",
      keyword: "手动样本",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("JS rule 静态 CMS 只生成手动确认候选，创建和读取不会自动检测或执行脚本", async () => {
    const script = [
      "var rule = {",
      "  title: '自有静态 CMS 样本',",
      "  host: 'https://1.1.1.1',",
      "  url: '/api.php/provide/vod/?ac=list&token=private-token',",
      "};",
      "throw new Error('must never execute');",
    ].join("\n");
    const created = await call("/api/admin/subscriptions", {
      method: "POST",
      body: { name: "JS rule 静态样本", inputKind: "text", text: script },
    });
    expect(created.status).toBe(201);
    const id = (await created.json() as { subscription: { id: string } }).subscription.id;

    const detailResponse = await call(`/api/admin/subscriptions/${id}`);
    const detail = await detailResponse.json() as {
      inspection: {
        entries: Array<{
          kind: string; url: string; manualConfirmation?: boolean;
          reason: string;
        }>;
      };
    };
    expect(detail.inspection.entries[0]).toMatchObject({
      kind: "unsupported",
      capability: { runtime: "tvbox-js", supported: false },
    });
    expect(detail.inspection.entries[1]).toMatchObject({
      kind: "cms",
      url: "https://1.1.1.1/api.php/provide/vod/",
      manualConfirmation: true,
      reason: expect.stringMatching(/静态声明.*手动确认/),
    });
    expect(checkVodMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    const stored = db.prepare(
      "SELECT inspection_json FROM subscription_versions WHERE subscription_id = ? AND version = 1",
    ).get(id) as { inspection_json: string };
    expect(stored.inspection_json).not.toContain("private-token");
    expect(stored.inspection_json).not.toContain("must never execute");

    checkVodMock.mockResolvedValue(okVodResult);
    const ignored = await call(`/api/admin/subscriptions/${id}/check`, {
      method: "POST",
      body: { indices: [0], keyword: "手动样本" },
    });
    expect(ignored.status).toBe(400);
    expect(await ignored.json()).toMatchObject({
      error: {
        code: "unsupported_check_entry",
        message: expect.stringMatching(/TVBox JS Spider.*不会在检测接口执行/),
      },
    });
    expect(checkVodMock).not.toHaveBeenCalled();

    const checked = await call(`/api/admin/subscriptions/${id}/check`, {
      method: "POST",
      body: { indices: [1], keyword: "手动样本" },
    });
    expect(checked.status).toBe(200);
    expect(checkVodMock).toHaveBeenCalledTimes(1);
    expect(checkVodMock).toHaveBeenCalledWith({
      url: "https://1.1.1.1/api.php/provide/vod/",
      mediaHost: "",
      keyword: "手动样本",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
