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
import { handleError } from "../../src/worker/lib/http";
import { inspectSource } from "../../src/worker/lib/source-inspect";
import { createSubscription } from "../../src/worker/lib/subscriptions";
import {
  catalogUrlKey,
  createDynamic,
  normalizeCatalogUrl,
} from "../../src/worker/lib/vod-registry";
import {
  refreshSubscriptionAndSources,
  runDailySubscriptionRefresh,
} from "../../src/worker/lib/vod-refresh";
import { subscriptionsRoutes } from "../../src/worker/routes/subscriptions";
import worker from "../../src/worker/index";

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
      try { this.database.exec("ROLLBACK"); } catch { /* ignore rollback failure */ }
      throw error;
    }
  }
}

const MIGRATIONS = [
  "0001_init.sql",
  "0008_vod_sources.sql",
  "0010_subscriptions.sql",
  "0020_vod_source_playback_modes.sql",
  "0021_vod_source_media_hosts.sql",
  "0022_vod_source_links_and_refresh.sql",
];
const CONFIG_URL = "https://config.example/list.json";
const CATALOG_URL = "https://cms.example/api.php/provide/vod/";
const MEDIA_HOST = "b3.example";
const OLD_SEGMENT_HOST = "tsb3.example";
const NEW_SEGMENT_HOST = "tsb4.example";
const FIXED_NOW = Date.UTC(2026, 11, 31, 3, 23, 0);

let db: DatabaseSync;
let env: Env;

function configText(api = CATALOG_URL): string {
  return JSON.stringify({
    name: "测试订阅",
    sites: [{ name: "CMS", type: 1, api }],
  });
}

function makeEnv(database: DatabaseSync): Env {
  return {
    DB: new SqliteD1(database) as unknown as D1Database,
    ASSETS: {
      fetch: async () => new Response("<!doctype html><html></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    } as unknown as Fetcher,
  } as unknown as Env;
}

function mockPublicFetch(handler: (url: URL) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    }
    return handler(url);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function mockConfigFetch(onConfig?: () => Response | Promise<Response>) {
  return mockPublicFetch((url) => {
    if (url.href === CONFIG_URL) {
      return onConfig ? onConfig() : Response.json({
        name: "测试订阅",
        sites: [{ name: "CMS", type: 1, api: CATALOG_URL }],
      });
    }
    throw new Error("unexpected global fetch " + url.href);
  });
}

function mockDiscovery(segmentHost: string) {
  safeFetchTextMock.mockImplementation(async (rawUrl: string) => {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === "cms.example" && parsed.searchParams.get("ac") === "detail") {
      return {
        text: JSON.stringify({
          code: 1,
          list: [{ vod_play_url: `正片$https://${MEDIA_HOST}/live/index.m3u8` }],
        }),
        finalUrl: rawUrl,
      };
    }
    if (parsed.hostname === MEDIA_HOST) {
      return {
        text: [
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6,",
          `https://${segmentHost}/seg/one.ts`,
        ].join("\n"),
        finalUrl: rawUrl,
      };
    }
    throw new Error("unexpected safeFetchText request");
  });
}

async function setupLinkedSubscription(): Promise<{ subscriptionId: string; sourceId: string }> {
  const subscription = await createSubscription(env, {
    name: "测试订阅",
    inputKind: "url",
    remoteUrl: CONFIG_URL,
    inspection: inspectSource(configText(), CONFIG_URL),
    createdBy: "admin",
  });
  const source = await createDynamic(env, {
    name: "关联来源",
    url: CATALOG_URL,
    mediaHosts: [MEDIA_HOST, OLD_SEGMENT_HOST],
    rating: "general",
    playbackMode: "strict-direct",
    enabled: true,
    link: {
      subscriptionId: subscription.id,
      entryKey: catalogUrlKey(CATALOG_URL),
      entryIndex: 0,
    },
  });
  return { subscriptionId: subscription.id, sourceId: source.id };
}

function sourceHosts(sourceId: string): string[] {
  return (db.prepare(
    "SELECT host FROM vod_source_media_hosts WHERE source_id = ? ORDER BY host ASC",
  ).all(sourceId) as Array<{ host: string }>).map(row => row.host);
}

function cspTokens(policy: string, directive: string): string[] {
  const rule = policy
    .split(";")
    .map(value => value.trim())
    .find(value => value.split(/\s+/)[0]?.toLowerCase() === directive);
  expect(rule).toBeDefined();
  return rule!.split(/\s+/).slice(1);
}

async function callSubscriptionRoute(
  path: string,
  options: {
    method?: string;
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
  try {
    const response = await subscriptionsRoutes(
      new Request(`https://mytv.test${path}`, { method, headers }),
      env,
      path,
    );
    return response ?? new Response(null, { status: 404 });
  } catch (error) {
    return handleError(error);
  }
}

beforeEach(async () => {
  safeFetchTextMock.mockReset();
  safeFetchTextMock.mockRejectedValue(new Error("unexpected safeFetchText call"));
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("unexpected fetch");
  }));
  db = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) db.exec(readFileSync(`migrations/${file}`, "utf8"));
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
  env = makeEnv(db);
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("订阅关联来源同步与每日刷新", () => {
  it("每日刷新递增版本、更新来源主机并写入审计，同日再次调用直接跳过", async () => {
    const { subscriptionId, sourceId } = await setupLinkedSubscription();
    const fetchMock = mockConfigFetch();
    mockDiscovery(NEW_SEGMENT_HOST);

    const result = await runDailySubscriptionRefresh(env, { now: FIXED_NOW, actorId: "admin" });
    expect(result).toMatchObject({
      day: "2026-12-31",
      processed: 1,
      skipped: 0,
      ok: 1,
      partial: 0,
      failed: 0,
      items: [{
        subscriptionId,
        status: "ok",
        version: 2,
        sourcesChecked: 1,
        sourcesUpdated: 1,
        sourcesFailed: 0,
      }],
    });
    expect(db.prepare("SELECT current_version FROM subscriptions WHERE id = ?").get(subscriptionId))
      .toEqual({ current_version: 2 });
    expect(db.prepare(
      "SELECT COUNT(*) AS count FROM subscription_versions WHERE subscription_id = ?",
    ).get(subscriptionId)).toEqual({ count: 2 });
    expect(sourceHosts(sourceId)).toEqual([MEDIA_HOST, NEW_SEGMENT_HOST]);
    expect(db.prepare(
      "SELECT media_host FROM vod_sources WHERE id = ?",
    ).get(sourceId)).toEqual({ media_host: MEDIA_HOST });
    expect(db.prepare(
      `SELECT status, version, sources_checked, sources_updated, sources_failed, error
         FROM subscription_refresh_runs WHERE subscription_id = ? AND run_day = '2026-12-31'`,
    ).get(subscriptionId)).toEqual({
      status: "ok",
      version: 2,
      sources_checked: 1,
      sources_updated: 1,
      sources_failed: 0,
      error: null,
    });
    const link = db.prepare(
      `SELECT last_status, last_checked_version, last_success_at, last_error
         FROM vod_source_links WHERE source_id = ?`,
    ).get(sourceId) as {
      last_status: string;
      last_checked_version: number;
      last_success_at: number | null;
      last_error: string | null;
    };
    expect(link).toMatchObject({
      last_status: "ok",
      last_checked_version: 2,
      last_error: null,
    });
    expect(link.last_success_at).toEqual(expect.any(Number));

    const syncHostAudit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.sync_hosts' AND target_id = ?",
    ).get(sourceId) as { detail: string };
    expect(JSON.parse(syncHostAudit.detail)).toEqual({
      sourceId,
      subscriptionId,
      version: 2,
      hostCount: 2,
      changed: true,
    });
    const syncAudit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.sync' AND target_id = ?",
    ).get(sourceId) as { detail: string };
    expect(JSON.parse(syncAudit.detail)).toEqual({
      ok: true,
      subscriptionId,
      version: 2,
      entryIndex: 0,
      changed: true,
      hostCount: 2,
    });
    expect(syncAudit.detail).not.toContain(MEDIA_HOST);
    expect(syncAudit.detail).not.toContain(NEW_SEGMENT_HOST);
    const dailyAudit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'subscription.daily_refresh' AND target_id = ?",
    ).get(subscriptionId) as { detail: string };
    expect(JSON.parse(dailyAudit.detail)).toEqual({
      day: "2026-12-31",
      status: "ok",
      version: 2,
      sourcesChecked: 1,
      sourcesUpdated: 1,
      sourcesFailed: 0,
    });
    expect(fetchMock).toHaveBeenCalled();

    const callsBeforeSkip = fetchMock.mock.calls.length;
    const again = await runDailySubscriptionRefresh(env, {
      now: FIXED_NOW + 60_000,
      actorId: "admin",
    });
    expect(again).toMatchObject({
      day: "2026-12-31",
      processed: 0,
      skipped: 1,
      ok: 0,
      partial: 0,
      failed: 0,
      items: [{
        subscriptionId,
        status: "skipped",
        version: null,
        sourcesChecked: 0,
        sourcesUpdated: 0,
        sourcesFailed: 0,
      }],
    });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeSkip);
    expect(db.prepare("SELECT current_version FROM subscriptions WHERE id = ?").get(subscriptionId))
      .toEqual({ current_version: 2 });
    expect(db.prepare(
      "SELECT COUNT(*) AS count FROM subscription_versions WHERE subscription_id = ?",
    ).get(subscriptionId)).toEqual({ count: 2 });
  });

  it("订阅抓取失败时保旧快照和旧主机，run 标记 failed 并写失败审计", async () => {
    const { subscriptionId, sourceId } = await setupLinkedSubscription();
    mockConfigFetch(() => new Response("upstream bad gateway", { status: 502 }));

    const result = await runDailySubscriptionRefresh(env, { now: FIXED_NOW, actorId: "admin" });

    expect(result).toMatchObject({
      day: "2026-12-31",
      processed: 1,
      skipped: 0,
      ok: 0,
      partial: 0,
      failed: 1,
      items: [{
        subscriptionId,
        status: "failed",
        version: null,
        sourcesChecked: 0,
        sourcesUpdated: 0,
        sourcesFailed: 0,
      }],
    });
    expect(db.prepare("SELECT current_version FROM subscriptions WHERE id = ?").get(subscriptionId))
      .toEqual({ current_version: 1 });
    expect(db.prepare(
      "SELECT COUNT(*) AS count FROM subscription_versions WHERE subscription_id = ?",
    ).get(subscriptionId)).toEqual({ count: 1 });
    expect(sourceHosts(sourceId)).toEqual([MEDIA_HOST, OLD_SEGMENT_HOST]);
    expect(db.prepare(
      "SELECT media_host FROM vod_sources WHERE id = ?",
    ).get(sourceId)).toEqual({ media_host: MEDIA_HOST });
    const run = db.prepare(
      `SELECT status, version, sources_checked, sources_updated, sources_failed, error
         FROM subscription_refresh_runs WHERE subscription_id = ? AND run_day = '2026-12-31'`,
    ).get(subscriptionId) as { status: string; version: number | null; error: string | null };
    expect(run).toMatchObject({ status: "failed", version: null });
    expect(run.error).toEqual(expect.any(String));
    expect(run.error).not.toContain("config.example");
    expect(run.error).not.toContain("https://");
    const failedAudit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'subscription.daily_refresh' AND target_id = ?",
    ).get(subscriptionId) as { detail: string };
    expect(JSON.parse(failedAudit.detail)).toMatchObject({
      day: "2026-12-31",
      status: "failed",
      version: null,
      ok: false,
    });
    expect(db.prepare(
      `SELECT COUNT(*) AS count FROM audit_log
        WHERE action = 'subscription.refresh' AND target_id = ?`,
    ).get(subscriptionId)).toEqual({ count: 1 });
  });

  it("快照刷新成功但主机发现失败时 run 为 partial，旧主机保留且 link 失败", async () => {
    const { subscriptionId, sourceId } = await setupLinkedSubscription();
    mockConfigFetch();
    safeFetchTextMock.mockResolvedValue({
      text: JSON.stringify({
        code: 1,
        list: [{ vod_play_url: "正片$http://insecure.example/video.mp4" }],
      }),
      finalUrl: "https://cms.example/api.php/provide/vod/?ac=detail&pg=1",
    });

    const result = await runDailySubscriptionRefresh(env, { now: FIXED_NOW, actorId: "admin" });

    expect(result).toMatchObject({
      processed: 1,
      ok: 0,
      partial: 1,
      failed: 0,
      items: [{
        subscriptionId,
        status: "partial",
        version: 2,
        sourcesChecked: 1,
        sourcesUpdated: 0,
        sourcesFailed: 1,
      }],
    });
    expect(db.prepare("SELECT current_version FROM subscriptions WHERE id = ?").get(subscriptionId))
      .toEqual({ current_version: 2 });
    expect(sourceHosts(sourceId)).toEqual([MEDIA_HOST, OLD_SEGMENT_HOST]);
    const run = db.prepare(
      `SELECT status, version, sources_checked, sources_updated, sources_failed, error
         FROM subscription_refresh_runs WHERE subscription_id = ? AND run_day = '2026-12-31'`,
    ).get(subscriptionId) as { status: string; version: number; error: string | null };
    expect(run).toMatchObject({
      status: "partial",
      version: 2,
      sources_checked: 1,
      sources_updated: 0,
      sources_failed: 1,
    });
    expect(run.error).toEqual("部分来源同步失败");
    const link = db.prepare(
      `SELECT last_status, last_checked_version, last_success_at, last_error
         FROM vod_source_links WHERE source_id = ?`,
    ).get(sourceId) as {
      last_status: string;
      last_checked_version: number;
      last_success_at: number | null;
      last_error: string | null;
    };
    expect(link).toMatchObject({
      last_status: "failed",
      last_checked_version: 2,
      last_success_at: null,
    });
    expect(link.last_error).toEqual(expect.any(String));
    expect(link.last_error).not.toContain("https://");
    const failedSyncAudit = db.prepare(
      "SELECT detail FROM audit_log WHERE action = 'vod_source.sync' AND target_id = ?",
    ).get(sourceId) as { detail: string };
    expect(JSON.parse(failedSyncAudit.detail)).toMatchObject({
      ok: false,
      subscriptionId,
      version: 2,
      entryIndex: 0,
    });
  });

  it("手动刷新 orchestrator 返回 sources 并更新关联来源主机", async () => {
    const { subscriptionId, sourceId } = await setupLinkedSubscription();
    mockConfigFetch();
    mockDiscovery(NEW_SEGMENT_HOST);

    const result = await refreshSubscriptionAndSources(env, subscriptionId, { createdBy: "admin" });

    expect(result.summary).toMatchObject({ id: subscriptionId, version: 2 });
    expect(result.inspection.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "cms", url: normalizeCatalogUrl(CATALOG_URL) }),
    ]));
    expect(result.sources).toMatchObject({
      checked: 1,
      updated: 1,
      failed: 0,
      items: [{ sourceId, status: "updated", hostCount: 2 }],
    });
    expect(sourceHosts(sourceId)).toEqual([MEDIA_HOST, NEW_SEGMENT_HOST]);
  });

  it("refresh-due 路由要求管理员与 CSRF，并返回每日刷新结果", async () => {
    await createSubscription(env, {
      name: "测试订阅",
      inputKind: "url",
      remoteUrl: CONFIG_URL,
      inspection: inspectSource(configText(), CONFIG_URL),
      createdBy: "admin",
    });
    mockConfigFetch();

    expect((await callSubscriptionRoute("/api/admin/subscriptions/refresh-due", {
      method: "POST",
      token: null,
    })).status).toBe(401);
    expect((await callSubscriptionRoute("/api/admin/subscriptions/refresh-due", {
      method: "POST",
      token: "member-token",
    })).status).toBe(403);
    expect((await callSubscriptionRoute("/api/admin/subscriptions/refresh-due", {
      method: "POST",
      token: "admin-token",
      csrf: null,
    })).status).toBe(403);
    expect((await callSubscriptionRoute("/api/admin/subscriptions/refresh-due", {
      method: "GET",
      token: "admin-token",
    })).status).toBe(405);

    const response = await callSubscriptionRoute("/api/admin/subscriptions/refresh-due", {
      method: "POST",
      token: "admin-token",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      day: new Date().toISOString().slice(0, 10),
      processed: 1,
      skipped: 0,
      ok: 1,
      partial: 0,
      failed: 0,
      items: [{
        status: "ok",
        version: 2,
        sourcesChecked: 0,
        sourcesUpdated: 0,
        sourcesFailed: 0,
      }],
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM subscription_refresh_runs").get())
      .toEqual({ count: 1 });
  });

  it("每日刷新更新来源主机后，HTML 运行时 CSP 使用新主机且移除旧主机", async () => {
    const { sourceId } = await setupLinkedSubscription();
    mockConfigFetch();
    mockDiscovery(NEW_SEGMENT_HOST);
    await runDailySubscriptionRefresh(env, { now: FIXED_NOW, actorId: null });
    expect(sourceHosts(sourceId)).toEqual([MEDIA_HOST, NEW_SEGMENT_HOST]);

    const response = await worker.fetch(new Request("https://mytv.test/"), env);
    const policy = response.headers.get("content-security-policy") || "";
    expect(cspTokens(policy, "media-src")).toContain(`https://${NEW_SEGMENT_HOST}`);
    expect(cspTokens(policy, "connect-src")).toContain(`https://${NEW_SEGMENT_HOST}`);
    expect(cspTokens(policy, "media-src")).toContain(`https://${MEDIA_HOST}`);
    expect(cspTokens(policy, "connect-src")).toContain(`https://${MEDIA_HOST}`);
    expect(policy).not.toContain(`https://${OLD_SEGMENT_HOST}`);
  });

  it("refresh-runs 表未迁移时返回 503 安全错误", async () => {
    await setupLinkedSubscription();
    mockConfigFetch();
    mockDiscovery(NEW_SEGMENT_HOST);
    db.exec("DROP TABLE subscription_refresh_runs");

    await expect(runDailySubscriptionRefresh(env, { now: FIXED_NOW, actorId: null }))
      .rejects.toMatchObject({
        status: 503,
        code: "vod_registry_unavailable",
        message: "每日刷新数据表尚未迁移，请先完成数据库升级",
      });
  });
});
