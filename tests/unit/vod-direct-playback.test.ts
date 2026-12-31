import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { playbackRoutes, resolveStrictDirectLine } from "../../src/worker/routes/playback";
import { proxyRoutes } from "../../src/worker/routes/proxy";
import { createPlaybackToken } from "../../src/worker/lib/token";

const USER_TOKEN = "direct-playback-member-token";
const CSRF = "direct-playback-csrf";

let db: DatabaseSync;
let env: Env;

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

function memberRequest(path: string, body: unknown): Request {
  return new Request(`https://mytv.test${path}`, {
    method: "POST",
    headers: {
      cookie: `mytv_session=${USER_TOKEN}`,
      "x-csrf-token": CSRF,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function play(body: unknown, overrideEnv: Env = env): Promise<Response | null> {
  return playbackRoutes(memberRequest("/api/play", body), overrideEnv, "/api/play");
}

function insertDynamicSource(
  id: string,
  url: string,
  mediaHost: string,
  enabled = 1,
): void {
  db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'general', ?, 1, 1)`,
  ).run(id, `来源 ${id}`, url, mediaHost, enabled);
}

function insertMediaHosts(id: string, hosts: string[]): void {
  const insert = db.prepare(
    `INSERT INTO vod_source_media_hosts (source_id, host, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  );
  hosts.forEach((host, index) => insert.run(id, host, index + 1, index + 1));
}

function installUpstream(): { media: URL[]; cms: URL[] } {
  const media: URL[] = [];
  const cms: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    }
    if (["cdn.example", "legacycdn.example", "play.ly166.com"].includes(url.hostname)) {
      media.push(url);
      throw new Error("playback must not fetch media");
    }
    cms.push(url);
    if (url.hostname === "cms.example") {
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [{
          vod_id: 201,
          vod_name: "直连影片",
          type_id: 1,
          type_name: "动作片",
          vod_year: "2025",
          vod_play_url: [
            "HLS$https://cdn.example/video/201.m3u8",
            "MP4$https://cdn.example/video/201.mp4",
          ].join("#"),
        }],
      });
    }
    if (url.hostname === "legacy.example") {
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [{
          vod_id: 301,
          vod_name: "旧动态影片",
          type_id: 1,
          type_name: "动作片",
          vod_year: "2025",
          vod_play_url: "正片$https://legacycdn.example/video/301.m3u8",
        }],
      });
    }
    if (url.hostname === "iqiyizyapi.com") {
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [{
          vod_id: 401,
          vod_name: "内置影片",
          type_id: 1,
          type_name: "动作片",
          vod_year: "2025",
          vod_play_url: "正片$https://play.ly166.com/video/401.m3u8",
        }],
      });
    }
    throw new Error("unexpected upstream host " + url.hostname);
  }));
  return { media, cms };
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of [
    "0001_init.sql",
    "0003_health.sql",
    "0008_vod_sources.sql",
    "0020_vod_source_playback_modes.sql",
    "0021_vod_source_media_hosts.sql",
  ]) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), CSRF, Date.now() + 600_000);
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "direct-playback-signing-secret",
    ENCRYPTION_SECRET: "direct-playback-encryption-secret",
  } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("strict-direct 浏览器直连播放", () => {
  it("返回 direct 计划、保留并发租约且不受代理开关/预算/播放密钥限制", async () => {
    insertDynamicSource("xa", "https://cms.example/provide/vod/", "cdn.example");
    db.prepare(
      `INSERT INTO vod_source_playback_modes (source_id, playback_mode, created_at, updated_at)
       VALUES ('xa', 'strict-direct', 1, 1)`,
    ).run();
    db.exec("UPDATE settings SET value = '0' WHERE key = 'proxy_enabled'");
    db.exec("UPDATE settings SET value = '1' WHERE key IN ('max_concurrent','daily_user_limit','daily_global_limit')");
    db.prepare(
      "INSERT INTO usage_daily (day, user_id, requests) VALUES (?, 'member', 1)",
    ).run(new Date().toISOString().slice(0, 10));

    const calls = installUpstream();
    const noPlaybackSecrets = { DB: env.DB } as Env;

    const first = await play({ channelId: "vod:xa-201", lineIndex: 0 }, noPlaybackSecrets);
    expect(first?.status).toBe(200);
    const firstBody = await first!.json() as Record<string, unknown>;
    expect(Object.keys(firstBody).sort()).toEqual([
      "format",
      "kind",
      "leaseExpiresAt",
      "leaseId",
      "lineCount",
      "mode",
      "url",
    ]);
    expect(firstBody).toMatchObject({
      mode: "direct",
      lineCount: 2,
      kind: "hls",
      format: "hls",
      url: "https://cdn.example/video/201.m3u8",
    });
    expect(typeof firstBody.leaseId).toBe("string");
    expect(Number(firstBody.leaseExpiresAt)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(firstBody)).not.toContain("/p/");
    expect(db.prepare(
      "SELECT user_id, version_id, line_index FROM playback_leases",
    ).all()).toEqual([{ user_id: "member", version_id: "vod:xa-201", line_index: 0 }]);

    await expect(play({ channelId: "vod:xa-201", lineIndex: 1 }, noPlaybackSecrets))
      .rejects.toMatchObject({ status: 429, code: "concurrency_limit" });

    const reused = await play({
      channelId: "vod:xa-201",
      lineIndex: 1,
      leaseId: firstBody.leaseId,
    }, noPlaybackSecrets);
    expect(reused?.status).toBe(200);
    const reusedBody = await reused!.json() as Record<string, unknown>;
    expect(reusedBody).toMatchObject({
      mode: "direct",
      leaseId: firstBody.leaseId,
      lineCount: 2,
      kind: "progressive",
      format: "progressive",
      url: "https://cdn.example/video/201.mp4",
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM playback_leases").get())
      .toEqual({ count: 1 });

    const renewed = await playbackRoutes(
      memberRequest("/api/play/renew", { leaseId: firstBody.leaseId }),
      noPlaybackSecrets,
      "/api/play/renew",
    );
    expect(renewed?.status).toBe(200);
    await expect(renewed!.json()).resolves.toMatchObject({ leaseId: firstBody.leaseId });

    const stopped = await playbackRoutes(
      memberRequest("/api/play/stop", { leaseId: firstBody.leaseId }),
      noPlaybackSecrets,
      "/api/play/stop",
    );
    expect(stopped?.status).toBe(200);
    await expect(stopped!.json()).resolves.toEqual({ ok: true });
    expect(db.prepare("SELECT COUNT(*) AS count FROM playback_leases").get())
      .toEqual({ count: 0 });
    expect(calls.media).toEqual([]);
    expect(calls.cms.every(url => url.hostname === "cms.example")).toBe(true);
  });

  it("direct 播放允许白名单第二主机并拒绝第三主机", async () => {
    insertDynamicSource("xa", "https://cms.example/provide/vod/", "cdn1.example");
    insertMediaHosts("xa", ["cdn1.example", "cdn2.example"]);
    db.prepare(
      `INSERT INTO vod_source_playback_modes (source_id, playback_mode, created_at, updated_at)
       VALUES ('xa', 'strict-direct', 1, 1)`,
    ).run();

    const cmsCalls: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
      }
      cmsCalls.push(url);
      if (url.hostname !== "cms.example") throw new Error("unexpected host " + url.hostname);
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [{
          vod_id: 601,
          vod_name: "双主机直连影片",
          type_id: 1,
          type_name: "动作片",
          vod_year: "2025",
          vod_play_url: [
            "A$https://cdn1.example/video/601.m3u8",
            "B$https://cdn2.example/video/601.mp4",
            "C$https://third.example/video/601.m3u8",
          ].join("#"),
        }],
      });
    }));

    const noPlaybackSecrets = { DB: env.DB } as Env;
    const first = await play({ channelId: "vod:xa-601", lineIndex: 0 }, noPlaybackSecrets);
    expect(first?.status).toBe(200);
    const firstBody = await first!.json() as Record<string, unknown>;
    expect(firstBody).toMatchObject({
      mode: "direct",
      lineCount: 2,
      kind: "hls",
      url: "https://cdn1.example/video/601.m3u8",
    });
    expect(JSON.stringify(firstBody)).not.toContain("/p/");

    const second = await play({
      channelId: "vod:xa-601",
      lineIndex: 1,
      leaseId: firstBody.leaseId,
    }, noPlaybackSecrets);
    expect(second?.status).toBe(200);
    await expect(second!.json()).resolves.toMatchObject({
      mode: "direct",
      leaseId: firstBody.leaseId,
      lineCount: 2,
      kind: "progressive",
      url: "https://cdn2.example/video/601.mp4",
    });
    expect(cmsCalls.every(url => url.hostname === "cms.example")).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS count FROM playback_leases").get())
      .toEqual({ count: 1 });
  });

  it("旧动态源仍受代理开关约束并返回 /p/，内置源也保持 legacy 流程", async () => {
    insertDynamicSource("xb", "https://legacy.example/provide/vod/", "legacycdn.example");
    const calls = installUpstream();

    db.exec("UPDATE settings SET value = '0' WHERE key = 'proxy_enabled'");
    await expect(play({ channelId: "vod:xb-301", lineIndex: 0 }))
      .rejects.toMatchObject({ status: 403, code: "proxy_disabled" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM playback_leases").get())
      .toEqual({ count: 0 });

    db.exec("UPDATE settings SET value = '1' WHERE key = 'proxy_enabled'");
    const dynamic = await play({ channelId: "vod:xb-301", lineIndex: 0 });
    expect(dynamic?.status).toBe(200);
    const dynamicBody = await dynamic!.json() as Record<string, unknown>;
    expect(dynamicBody).toMatchObject({ kind: "hls", lineIndex: 0, lineCount: 1 });
    expect(dynamicBody.mode).toBeUndefined();
    expect(dynamicBody.url).toMatch(/^\/p\//);

    const builtin = await play({ channelId: "vod:iq-401", lineIndex: 0 });
    expect(builtin?.status).toBe(200);
    const builtinBody = await builtin!.json() as Record<string, unknown>;
    expect(builtinBody).toMatchObject({ kind: "hls", lineIndex: 0, lineCount: 1 });
    expect(builtinBody.mode).toBeUndefined();
    expect(builtinBody.url).toMatch(/^\/p\//);
    expect(calls.media).toEqual([]);
  });

  it("返回前二次校验拒绝非法 URL、端口、主机、类型和额外 headers", () => {
    expect(resolveStrictDirectLine({
      url: "https://cdn.example/video.m3u8",
      kind: "hls",
    }, "cdn.example")).toEqual({
      url: "https://cdn.example/video.m3u8",
      kind: "hls",
    });
    expect(resolveStrictDirectLine({
      url: "https://cdn.example/video.mp4",
      kind: "progressive",
      headers: {},
    }, "cdn.example")).toEqual({
      url: "https://cdn.example/video.mp4",
      kind: "progressive",
    });
    expect(resolveStrictDirectLine({
      url: "https://edge.example/video.m3u8",
      kind: "hls",
    }, ["cdn.example", "edge.example"])).toEqual({
      url: "https://edge.example/video.m3u8",
      kind: "hls",
    });
    expect(resolveStrictDirectLine({
      url: "https://third.example/video.m3u8",
      kind: "hls",
    }, ["cdn.example", "edge.example"])).toBeNull();

    const invalid = [
      [{ url: "http://cdn.example/video.mp4", kind: "progressive" }, "cdn.example"],
      [{ url: "https://user:pass@cdn.example/video.mp4", kind: "progressive" }, "cdn.example"],
      [{ url: "https://cdn.example:8443/video.mp4", kind: "progressive" }, "cdn.example"],
      [{ url: "https://sub.cdn.example/video.mp4", kind: "progressive" }, "cdn.example"],
      [{ url: "https://evil.example/video.mp4", kind: "progressive" }, "cdn.example"],
      [{ url: "https://cdn.example/video.mp4", kind: "unknown" }, "cdn.example"],
      [{ url: "https://cdn.example/video.mp4", kind: "progressive", headers: { Referer: "https://evil.example/" } }, "cdn.example"],
    ] as const;
    for (const [line, mediaHost] of invalid) {
      expect(resolveStrictDirectLine(line, mediaHost)).toBeNull();
    }
  });

  it("行内媒体主机与来源当前 media_host 不一致时以 403 拒绝且不回退 /p/", async () => {
    insertDynamicSource("xa", "https://cms.example/provide/vod/", "cdn.example");
    db.prepare(
      `INSERT INTO vod_source_playback_modes (source_id, playback_mode, created_at, updated_at)
       VALUES ('xa', 'strict-direct', 1, 1)`,
    ).run();
    db.exec("UPDATE settings SET value = '0' WHERE key = 'proxy_enabled'");

    const media: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
      }
      if (url.hostname === "cdn.example") {
        media.push(url);
        throw new Error("must not fetch media");
      }
      if (url.hostname !== "cms.example") throw new Error("unexpected host");
      // Resolve the source first, then make the second lookup observe a
      // different media_host before the playback route revalidates the line.
      db.prepare("UPDATE vod_sources SET media_host = 'changed.example' WHERE id = 'xa'").run();
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [{
          vod_id: 501,
          vod_name: "主机变更影片",
          type_id: 1,
          type_name: "动作片",
          vod_year: "2025",
          vod_play_url: "正片$https://cdn.example/video/501.m3u8",
        }],
      });
    }));

    await expect(play({ channelId: "vod:xa-501", lineIndex: 0 }, { DB: env.DB } as Env))
      .rejects.toMatchObject({ status: 403, code: "strict_direct_unavailable" });
    expect(media).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM playback_leases").get())
      .toEqual({ count: 0 });
  });

  it("来源切换为 strict-direct 后，旧 /p/ token 被 403 拒绝且不访问媒体", async () => {
    insertDynamicSource("xa", "https://cms.example/provide/vod/", "cdn.example");
    const sessionHash = await sha256Hex(USER_TOKEN);
    const now = Date.now();
    db.prepare(
      `INSERT INTO playback_leases
         (id, user_id, session_hash, version_id, channel_index, line_index,
          created_at, last_seen_at, expires_at)
       VALUES ('lease-old', 'member', ?, 'vod:xa-201', 0, 0, ?, ?, ?)`,
    ).run(sessionHash, now, now, now + 120_000);
    const signed = await createPlaybackToken(env, {
      userId: "member",
      sessionHash,
      leaseId: "lease-old",
      versionId: "vod:xa-201",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 600_000,
      kind: "top",
      resource: {
        url: "https://cdn.example/video/201.m3u8",
        kind: "hls",
        headers: {},
      },
    });
    db.prepare(
      `INSERT INTO vod_source_playback_modes (source_id, playback_mode, created_at, updated_at)
       VALUES ('xa', 'strict-direct', 1, 1)`,
    ).run();

    const media: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      media.push(url);
      throw new Error("must not fetch upstream");
    }));
    await expect(proxyRoutes(
      new Request(`https://mytv.test/p/${signed.token}`, {
        headers: { cookie: `mytv_session=${USER_TOKEN}` },
      }),
      env,
      `/p/${signed.token}`,
    )).rejects.toMatchObject({ status: 403 });
    expect(media).toEqual([]);
  });
});
