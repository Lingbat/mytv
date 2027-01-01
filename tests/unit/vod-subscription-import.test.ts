import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const { safeFetchTextMock } = vi.hoisted(() => ({ safeFetchTextMock: vi.fn() }));
vi.mock("../../src/worker/lib/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/worker/lib/safe-fetch")>();
  return { ...actual, safeFetchText: safeFetchTextMock };
});

import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { providers } from "../../src/worker/lib/vod-builtins";
import { catalogUrlKey, normalizeCatalogUrl } from "../../src/worker/lib/vod-registry";
import { vodAdminRoutes } from "../../src/worker/routes/vod-admin";

let db: DatabaseSync;
let env: Env;

class SqliteD1 {
  constructor(
    private readonly database: DatabaseSync,
    private readonly beforeBatch?: () => void,
  ) {}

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
    this.beforeBatch?.();
    this.database.exec("BEGIN IMMEDIATE");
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

function makeEnv(database: DatabaseSync, beforeBatch?: () => void): Env {
  return { DB: new SqliteD1(database, beforeBatch) as unknown as D1Database } as unknown as Env;
}

function adminRequest(
  path: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
  options: { token?: string | null; csrf?: string | null } = {},
): Request {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? "admin-token" : options.token;
  if (token) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET") {
    const csrf = options.csrf === undefined ? "csrf" : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function callAdmin(
  path: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
  options?: { token?: string | null; csrf?: string | null },
): Promise<Response | null> {
  return vodAdminRoutes(adminRequest(path, method, body, options), env, path);
}

function addSubscription(
  id: string,
  entries: Array<{ kind: string; name: string; url: string; reason?: string }>,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO subscriptions
       (id, name, input_kind, remote_url, format, current_version, revision,
        created_by, created_at, updated_at)
     VALUES (?, '测试订阅', 'text', NULL, 'multi', 1, 1, 'admin', ?, ?)`,
  ).run(id, now, now);
  const inspection = {
    format: "multi",
    name: "测试订阅",
    entries: entries.map(entry => ({ reason: "", ...entry })),
    warnings: [],
  };
  db.prepare(
    `INSERT INTO subscription_versions
       (subscription_id, version, format, entry_count, inspection_json, created_by, created_at)
     VALUES (?, 1, 'multi', ?, ?, 'admin', ?)`,
  ).run(id, entries.length, JSON.stringify(inspection), now);
}

const IMPORT_PATH = "/api/admin/vod-sources/import";

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of [
    "0001_init.sql",
    "0008_vod_sources.sql",
    "0010_subscriptions.sql",
    "0020_vod_source_playback_modes.sql",
    "0021_vod_source_media_hosts.sql",
    "0022_vod_source_links_and_refresh.sql",
  ]) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  safeFetchTextMock.mockReset();
  safeFetchTextMock.mockRejectedValue(new Error("unexpected safeFetchText call"));
  await addUser("admin", "admin");
  await addUser("member", "user");
  await addSession("admin", "admin-token", "csrf");
  await addSession("member", "member-token", "csrf");
  env = makeEnv(db);
});

afterEach(() => db.close());

describe("固定订阅 CMS 条目导入", () => {
  it("从当前快照导入 strict-direct 源并只写安全审计字段", async () => {
    const snapshotUrl = "https://CMS.Example:443/api.php/provide/vod/";
    addSubscription("sub-1", [
      { kind: "cms", name: "快照片库", url: snapshotUrl },
    ]);

    const response = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-1",
      entryIndex: 0,
      mediaHost: " CDN.Example.:443 ",
      name: "导入片库",
      url: "https://evil.example/api.php/provide/vod/",
    });
    expect(response?.status).toBe(201);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    await expect(response!.json()).resolves.toEqual({
      source: {
        id: "xa",
        name: "导入片库",
        url: "https://cms.example/api.php/provide/vod/",
        mediaHost: "cdn.example",
        mediaHosts: ["cdn.example"],
        rating: "general",
        enabled: true,
        playbackMode: "strict-direct",
        privateEnabled: false,
      },
    });

    expect(db.prepare(
      `SELECT url, media_host, rating, enabled FROM vod_sources WHERE id = 'xa'`,
    ).get()).toEqual({
      url: "https://cms.example/api.php/provide/vod/",
      media_host: "cdn.example",
      rating: "general",
      enabled: 1,
    });
    expect(db.prepare(
      "SELECT playback_mode FROM vod_source_playback_modes WHERE source_id = 'xa'",
    ).get()).toEqual({ playback_mode: "strict-direct" });
    expect(db.prepare(
      "SELECT host FROM vod_source_media_hosts WHERE source_id = 'xa'",
    ).get()).toEqual({ host: "cdn.example" });

    const audit = db.prepare(
      `SELECT action, target_type, target_id, detail
       FROM audit_log WHERE action = 'vod_source.import'`,
    ).get() as { action: string; target_type: string; target_id: string; detail: string };
    expect(audit).toMatchObject({
      action: "vod_source.import",
      target_type: "vod_source",
      target_id: "xa",
    });
    expect(JSON.parse(audit.detail)).toEqual({
      subscriptionId: "sub-1",
      entryIndex: 0,
      sourceId: "xa",
      name: "导入片库",
      playbackMode: "strict-direct",
      enabled: true,
      discovery: "manual",
      hostCount: 1,
    });
    expect(audit.detail).not.toContain("cms.example");
    expect(audit.detail).not.toContain("evil.example");
    expect(audit.detail).not.toContain("/api.php/provide/vod/");
  });

  it("导入 mediaHosts 数组时返回双字段并保存全部主机行", async () => {
    addSubscription("sub-multi", [
      { kind: "cms", name: "双主机片库", url: "https://cms.example/provide/vod/" },
    ]);
    const response = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-multi",
      entryIndex: 0,
      mediaHosts: ["CDN1.Example.:443", "cdn2.example", "cdn1.example"],
      name: "双主机导入",
    });
    expect(response?.status).toBe(201);
    await expect(response!.json()).resolves.toMatchObject({
      source: {
        id: "xa",
        name: "双主机导入",
        mediaHost: "cdn1.example",
        mediaHosts: ["cdn1.example", "cdn2.example"],
        playbackMode: "strict-direct",
      },
    });
    expect(db.prepare(
      `SELECT host FROM vod_source_media_hosts
        WHERE source_id = 'xa' ORDER BY created_at ASC, host ASC`,
    ).all()).toEqual([
      { host: "cdn1.example" },
      { host: "cdn2.example" },
    ]);
    const audit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.import'",
    ).get() as { detail: string };
    expect(JSON.parse(audit.detail)).toMatchObject({
      discovery: "manual",
      hostCount: 2,
    });
    expect(audit.detail).not.toContain("cdn1.example");
    expect(audit.detail).not.toContain("cdn2.example");
  });

  it("自动解析 CMS 与 HLS 清单主机后导入并写入稳定来源关联", async () => {
    addSubscription("sub-auto", [
      {
        kind: "cms",
        name: "自动发现片库",
        url: "https://CMS.Example:443/api.php/provide/vod/",
      },
    ]);
    safeFetchTextMock.mockImplementation(async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.hostname === "cms.example" && parsed.searchParams.get("ac") === "detail") {
        return {
          text: JSON.stringify({
            code: 1,
            list: [{ vod_play_url: "正片$https://b3.example/live/index.m3u8" }],
          }),
          finalUrl: rawUrl,
        };
      }
      if (parsed.hostname === "b3.example") {
        return {
          text: [
            "#EXTM3U",
            "#EXT-X-TARGETDURATION:6",
            "#EXTINF:6,",
            "https://tsb3.example/seg/one.ts",
          ].join("\n"),
          finalUrl: rawUrl,
        };
      }
      throw new Error("unexpected request");
    });

    const response = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-auto",
      entryIndex: 0,
      name: "自动导入片库",
    });
    expect(response?.status).toBe(201);
    const body = await response!.json() as {
      source: {
        id: string;
        url: string;
        mediaHost: string;
        mediaHosts: string[];
        playbackMode: string;
      };
    };
    expect(body.source).toMatchObject({
      id: "xa",
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "b3.example",
      mediaHosts: ["b3.example", "tsb3.example"],
      playbackMode: "strict-direct",
    });
    expect(db.prepare(
      `SELECT subscription_id, entry_key, entry_index, last_status
         FROM vod_source_links WHERE source_id = 'xa'`,
    ).get()).toEqual({
      subscription_id: "sub-auto",
      entry_key: catalogUrlKey("https://cms.example/api.php/provide/vod/"),
      entry_index: 0,
      last_status: "pending",
    });
    const audit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.import'",
    ).get() as { detail: string };
    expect(JSON.parse(audit.detail)).toEqual({
      subscriptionId: "sub-auto",
      entryIndex: 0,
      sourceId: "xa",
      name: "自动导入片库",
      playbackMode: "strict-direct",
      enabled: true,
      discovery: "auto",
      hostCount: 2,
    });
    expect(audit.detail).not.toContain("b3.example");
    expect(audit.detail).not.toContain("tsb3.example");
    expect(audit.detail).not.toContain("/api.php/provide/vod/");
  });

  it("允许与内置 bd 同地址的条目自动解析并升级为 strict-direct 来源", async () => {
    const builtinUrl = providers.bd.base;
    addSubscription("sub-bd", [
      { kind: "cms", name: "百度", url: builtinUrl },
    ]);
    safeFetchTextMock.mockImplementation(async (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      if (parsed.searchParams.get("ac") === "detail") {
        return {
          text: JSON.stringify({
            code: 1,
            list: [{ vod_play_url: "正片$https://media.example/video.mp4" }],
          }),
          finalUrl: rawUrl,
        };
      }
      throw new Error("unexpected request");
    });

    const response = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-bd",
      entryIndex: 0,
    });
    expect(response?.status).toBe(201);
    await expect(response!.json()).resolves.toMatchObject({
      source: {
        id: "xa",
        url: normalizeCatalogUrl(builtinUrl),
        mediaHost: "media.example",
        mediaHosts: ["media.example"],
        playbackMode: "strict-direct",
        rating: "general",
        enabled: true,
      },
    });
    expect(db.prepare(
      "SELECT COUNT(*) AS count FROM vod_source_links WHERE subscription_id = 'sub-bd'",
    ).get()).toEqual({ count: 1 });
  });

  it("内置 bd 同地址 CMS 全部失败时使用已验证映射兜底并记录 fallback 审计", async () => {
    const builtinUrl = providers.bd.base;
    const expectedHosts = [
      "b3.bdzybf22.com",
      "tsb3.bdzybf22.com",
      "b2.bdzybf22.com",
      "vod6.bdzybf11.com",
    ];
    addSubscription("sub-bd-fallback", [
      { kind: "cms", name: "百度", url: builtinUrl },
    ]);
    safeFetchTextMock.mockRejectedValue(new Error("upstream unavailable"));

    const response = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-bd-fallback",
      entryIndex: 0,
    });

    expect(response?.status).toBe(201);
    await expect(response!.json()).resolves.toMatchObject({
      source: {
        id: "xa",
        url: normalizeCatalogUrl(builtinUrl),
        mediaHost: expectedHosts[0],
        mediaHosts: expectedHosts,
        playbackMode: "strict-direct",
        rating: "general",
        enabled: true,
      },
    });
    expect(db.prepare(
      `SELECT subscription_id, entry_key, entry_index
         FROM vod_source_links WHERE source_id = 'xa'`,
    ).get()).toEqual({
      subscription_id: "sub-bd-fallback",
      entry_key: catalogUrlKey(builtinUrl),
      entry_index: 0,
    });
    expect(db.prepare(
      "SELECT host FROM vod_source_media_hosts WHERE source_id = 'xa' ORDER BY created_at ASC, host ASC",
    ).all().map((row) => (row as { host: string }).host).sort()).toEqual([...expectedHosts].sort());
    const audit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.import'",
    ).get() as { detail: string };
    expect(JSON.parse(audit.detail)).toEqual({
      subscriptionId: "sub-bd-fallback",
      entryIndex: 0,
      sourceId: "xa",
      name: "百度",
      playbackMode: "strict-direct",
      enabled: true,
      discovery: "auto",
      hostCount: 4,
      fallback: true,
    });
    for (const host of expectedHosts) expect(audit.detail).not.toContain(host);
    expect(audit.detail).not.toContain("api.apibdzy.com");
    expect(safeFetchTextMock).toHaveBeenCalledTimes(2);
  });

  it("自动发现失败时返回 422 且不创建来源、关联或审计", async () => {
    addSubscription("sub-unresolved", [
      { kind: "cms", name: "无法解析片库", url: "https://cms.example/provide/vod/" },
    ]);
    safeFetchTextMock.mockResolvedValue({
      text: JSON.stringify({
        code: 1,
        list: [{ vod_play_url: "正片$http://insecure.example/video.mp4" }],
      }),
      finalUrl: "https://cms.example/provide/vod/?ac=detail&pg=1",
    });

    await expect(callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-unresolved",
      entryIndex: 0,
    })).rejects.toMatchObject({
      status: 422,
      code: "vod_media_host_unresolved",
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_links").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });
  });

  it("显式 enabled=false 与默认名称均按契约处理", async () => {
    addSubscription("sub-disabled", [
      { kind: "cms", name: "默认名称", url: "https://cms.example/provide/vod/" },
    ]);
    const response = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-disabled",
      entryIndex: 0,
      mediaHost: "cdn.example",
      enabled: false,
    });
    expect(response?.status).toBe(201);
    await expect(response!.json()).resolves.toMatchObject({
      source: {
        name: "默认名称",
        enabled: false,
        playbackMode: "strict-direct",
        rating: "general",
      },
    });
    expect(db.prepare("SELECT enabled FROM vod_sources WHERE id = 'xa'").get())
      .toEqual({ enabled: 0 });
  });

  it("拒绝非管理员、缺少 CSRF 和旧路径 POST", async () => {
    addSubscription("sub-auth", [
      { kind: "cms", name: "认证测试", url: "https://cms.example/provide/vod/" },
    ]);
    const body = { subscriptionId: "sub-auth", entryIndex: 0, mediaHost: "cdn.example" };

    await expect(callAdmin(IMPORT_PATH, "POST", body, { token: null }))
      .rejects.toMatchObject({ status: 401 });
    await expect(callAdmin(IMPORT_PATH, "POST", body, { token: "member-token" }))
      .rejects.toMatchObject({ status: 403 });
    await expect(callAdmin(IMPORT_PATH, "POST", body, { csrf: null }))
      .rejects.toMatchObject({ status: 403, code: "csrf_failed" });
    await expect(callAdmin("/api/admin/vod-sources", "POST", {
      name: "旧接口",
      url: "https://cms.example/provide/vod/",
      mediaHost: "cdn.example",
      rating: "general",
    })).rejects.toMatchObject({ status: 405, code: "method_not_allowed" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });
  });

  it.each([
    ["无订阅", { subscriptionId: "missing", entryIndex: 0, mediaHost: "cdn.example" }, 404, "subscription_not_found"],
    ["负索引", { subscriptionId: "sub-invalid", entryIndex: -1, mediaHost: "cdn.example" }, 400, "invalid_entry_index"],
    ["小数索引", { subscriptionId: "sub-invalid", entryIndex: 0.5, mediaHost: "cdn.example" }, 400, "invalid_entry_index"],
    ["越界索引", { subscriptionId: "sub-invalid", entryIndex: 99, mediaHost: "cdn.example" }, 422, "subscription_entry_not_found"],
    ["非 CMS 条目", { subscriptionId: "sub-invalid", entryIndex: 1, mediaHost: "cdn.example" }, 422, "subscription_entry_not_cms"],
    ["HTTP CMS", { subscriptionId: "sub-invalid", entryIndex: 2, mediaHost: "cdn.example" }, 400, "invalid_vod_source_url"],
    ["非 MacCMS 路径", { subscriptionId: "sub-invalid", entryIndex: 3, mediaHost: "cdn.example" }, 400, "invalid_vod_source_url"],
    ["非法媒体主机", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHost: "127.0.0.1" }, 400, "invalid_vod_media_host"],
    ["带路径媒体主机", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHost: "cdn.example/path" }, 400, "invalid_vod_media_host"],
    ["空 mediaHosts", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHosts: [] }, 400, "invalid_vod_media_host"],
    ["mediaHosts 非数组", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHosts: "cdn.example" }, 400, "invalid_vod_media_host"],
    ["mediaHosts 超过 4 个", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHosts: ["a.example", "b.example", "c.example", "d.example", "e.example"] }, 400, "invalid_vod_media_host"],
    ["mediaHosts 含非法主机", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHosts: ["cdn.example", "*.evil.example"] }, 400, "invalid_vod_media_host"],
    ["非法名称", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHost: "cdn.example", name: " " }, 400, "invalid_vod_source_name"],
    ["非法 enabled", { subscriptionId: "sub-invalid", entryIndex: 0, mediaHost: "cdn.example", enabled: "yes" }, 400, "invalid_enabled"],
  ])("拒绝%s", async (_label, body, status, code) => {
    addSubscription("sub-invalid", [
      { kind: "cms", name: "有效条目", url: "https://cms.example/provide/vod/" },
      { kind: "live", name: "直播条目", url: "https://live.example/list.m3u" },
      { kind: "cms", name: "HTTP 条目", url: "http://cms.example/provide/vod/" },
      { kind: "cms", name: "非 CMS 路径", url: "https://cms.example/config.json" },
    ]);
    await expect(callAdmin(IMPORT_PATH, "POST", body))
      .rejects.toMatchObject({ status, code });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });
  });

  it("重复 URL 返回 409 且不重复写来源、模式或审计", async () => {
    addSubscription("sub-duplicate", [
      { kind: "cms", name: "第一条", url: "https://cms.example/provide/vod/" },
      { kind: "cms", name: "重复条目", url: "https://CMS.EXAMPLE:443/provide/vod/at/json/" },
    ]);
    const first = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-duplicate",
      entryIndex: 0,
      mediaHost: "cdn.example",
    });
    expect(first?.status).toBe(201);

    await expect(callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-duplicate",
      entryIndex: 1,
      mediaHost: "cdn2.example",
    })).rejects.toMatchObject({ status: 409, code: "vod_source_duplicate" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_playback_modes").get())
      .toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 1 });
  });

  it("模式表未迁移时返回 503 且不留下来源或审计", async () => {
    addSubscription("sub-old-schema", [
      { kind: "cms", name: "旧库导入", url: "https://cms.example/provide/vod/" },
    ]);
    db.exec("DROP TABLE vod_source_playback_modes");
    await expect(callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-old-schema",
      entryIndex: 0,
      mediaHost: "cdn.example",
    })).rejects.toMatchObject({ status: 503, code: "vod_registry_unavailable" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });
  });

  it("缺 0021 表时多主机导入 503，单主机仍保留旧行为", async () => {
    addSubscription("sub-no-hosts-table", [
      { kind: "cms", name: "双主机旧库", url: "https://multi-no-hosts.example/provide/vod/" },
      { kind: "cms", name: "单主机旧库", url: "https://single-no-hosts.example/provide/vod/" },
    ]);
    db.exec("DROP TABLE vod_source_media_hosts");
    await expect(callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-no-hosts-table",
      entryIndex: 0,
      mediaHosts: ["one.example", "two.example"],
    })).rejects.toMatchObject({ status: 503, code: "vod_registry_unavailable" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });

    const single = await callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-no-hosts-table",
      entryIndex: 1,
      mediaHost: "single.example",
    });
    expect(single?.status).toBe(201);
    await expect(single!.json()).resolves.toMatchObject({
      source: {
        id: "xa",
        mediaHost: "single.example",
        mediaHosts: ["single.example"],
        playbackMode: "strict-direct",
      },
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 1 });
  });

  it("审计 INSERT 失败时来源、模式和媒体主机行一并回滚，不留无审计来源", async () => {
    addSubscription("sub-audit-fail", [
      { kind: "cms", name: "审计失败源", url: "https://cms.example/provide/vod/" },
    ]);
    db.exec(`
      CREATE TRIGGER fail_vod_source_import_audit
      BEFORE INSERT ON audit_log
      BEGIN
        SELECT RAISE(ABORT, 'audit_write_failed');
      END;
    `);
    await expect(callAdmin(IMPORT_PATH, "POST", {
      subscriptionId: "sub-audit-fail",
      entryIndex: 0,
      mediaHosts: ["cdn.example", "cdn2.example"],
    })).rejects.toThrow(/audit_write_failed/);
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_playback_modes").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });
  });

  it("source INSERT 为 0 changes 时 guard 阻止审计和模式误写", async () => {
    addSubscription("sub-race", [
      { kind: "cms", name: "竞争导入源", url: "https://race.example/provide/vod/" },
    ]);
    let raced = false;
    const raceEnv = makeEnv(db, () => {
      if (raced) return;
      raced = true;
      const insert = db.prepare(
        `INSERT INTO vod_sources
           (id, name, url, media_host, rating, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'general', 1, 1, 1)`,
      );
      for (let index = 0; index < 20; index += 1) {
        insert.run(
          `x${String.fromCharCode(97 + index)}`,
          `并发占位 ${index}`,
          `https://race${index}.example/provide/vod/`,
          `race${index}.example`,
        );
      }
    });

    await expect(vodAdminRoutes(
      adminRequest(IMPORT_PATH, "POST", {
        subscriptionId: "sub-race",
        entryIndex: 0,
        mediaHost: "cdn.example",
      }),
      raceEnv,
      IMPORT_PATH,
    )).rejects.toMatchObject({ status: 409, code: "vod_source_limit" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 20 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_playback_modes").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });
  });
});
