import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { extraLiveLines } from "../../src/worker/lib/extra-live";
import {
  analyzeLivePlaylist,
  getLiveSourceContributions,
  liveChannelMergeKey,
  liveLineFingerprint,
} from "../../src/worker/lib/live-source-analysis";
import { parsePlaylist } from "../../src/worker/lib/playlist";
import { getLiveCatalog } from "../../src/worker/lib/source-store";
import { sourcesRoutes } from "../../src/worker/routes/sources";
import type { ChannelLine, ParsedChannel, ParsedPlaylist } from "../../src/worker/types";

type Json = Record<string, any>;

type SqliteStatement = {
  readonly sql: string;
  readonly args: unknown[];
  bind: (...values: unknown[]) => SqliteStatement;
  first: <T>(column?: string) => Promise<T | null>;
  all: <T>() => Promise<{ results: T[]; success: true; meta: Record<string, never> }>;
  run: () => Promise<{
    success: true;
    results: never[];
    meta: { changes: number; last_row_id: number };
  }>;
  runSync: () => {
    success: true;
    results: never[];
    meta: { changes: number; last_row_id: number };
  };
};

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): SqliteStatement {
    let args: unknown[] = [];
    const statement: SqliteStatement = {
      sql,
      get args() {
        return args;
      },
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
        success: true as const,
        meta: {},
      }),
      run: async () => statement.runSync(),
      runSync: () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true as const,
          results: [] as never[],
          meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
        };
      },
    };
    return statement;
  }

  async batch(statements: SqliteStatement[]) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => statement.runSync());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw error;
    }
  }
}

const { mergeCatalogs } = await import(
  pathToFileURL(resolve("public/assets/live-merge.js")).href
);

const ADMIN_TOKEN = "governance-admin-token";
const ADMIN_CSRF = "governance-admin-csrf";
const USER_TOKEN = "governance-user-token";
const USER_CSRF = "governance-user-csrf";

let db: DatabaseSync;
let env: Env;

function line(
  url: string,
  kind: ChannelLine["kind"] = "hls",
  headers?: Record<string, string>,
): ChannelLine {
  return { url, kind, ...(headers ? { headers } : {}) };
}

interface SeedChannel {
  groupName: string;
  name?: string;
  title?: string;
  lines: Array<ChannelLine | Record<string, unknown>>;
}

function makeParsed(channels: SeedChannel[]): ParsedPlaylist {
  const parsedChannels: ParsedChannel[] = channels.map((channel, index) => {
    const name = channel.name ?? channel.title ?? `频道${index + 1}`;
    const title = channel.title ?? name;
    return {
      sourceGroup: channel.groupName,
      groupName: channel.groupName,
      name,
      title,
      logo: "",
      lines: channel.lines as ChannelLine[],
    };
  });
  return {
    format: "m3u",
    channels: parsedChannels,
    urlCount: parsedChannels.reduce((sum, channel) => sum + channel.lines.length, 0),
    warnings: [],
  };
}

function seedSource(options: {
  id: string;
  name: string;
  enabled?: number;
  priority?: number;
  isDefault?: number;
  lastStatus?: string;
  lastError?: string | null;
  versionId?: string;
  withContent?: boolean;
  channels: SeedChannel[];
}): void {
  const versionId = options.versionId ?? `ver_${options.id}`;
  const enabled = options.enabled ?? 1;
  const priority = options.priority ?? 100;
  const isDefault = options.isDefault ?? 0;
  const lastStatus = options.lastStatus ?? "ok";
  const lastError = options.lastError ?? null;
  db.prepare(
    `INSERT INTO sources
       (id, type, name, adapter, input_kind, remote_url, enabled, priority, is_default,
        active_version_id, created_by, created_at, updated_at, last_status, last_error)
     VALUES (?, 'live', ?, 'm3u', 'text', NULL, ?, ?, ?, ?, NULL, 1, 1, ?, ?)`,
  ).run(options.id, options.name, enabled, priority, isDefault, versionId, lastStatus, lastError);
  db.prepare(
    `INSERT INTO source_versions
       (id, source_id, format, sha256, channel_count, url_count, created_at, created_by)
     VALUES (?, ?, 'm3u', 'fixture-sha', ?, ?, 1, NULL)`,
  ).run(
    versionId,
    options.id,
    options.channels.length,
    options.channels.reduce((sum, channel) => sum + channel.lines.length, 0),
  );
  if (options.withContent) {
    db.prepare("INSERT INTO source_contents (version_id, content) VALUES (?, ?)").run(
      versionId,
      "#EXTM3U\n",
    );
  }
  const insertChannel = db.prepare(
    `INSERT INTO source_channels
       (id, version_id, channel_index, source_group, group_name, name, title, logo,
        line_count, lines_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
  );
  options.channels.forEach((channel, index) => {
    const name = channel.name ?? channel.title ?? `频道${index + 1}`;
    const title = channel.title ?? name;
    insertChannel.run(
      `${versionId}:${index}`,
      versionId,
      index,
      channel.groupName,
      channel.groupName,
      name,
      title,
      channel.lines.length,
      JSON.stringify(channel.lines),
    );
  });
}

async function seedRouteUsers(): Promise<void> {
  const insertUser = db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
  );
  insertUser.run("admin", "admin", "admin");
  insertUser.run("member", "member", "user");
  const insertSession = db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, ?, 1, ?)`,
  );
  const expiresAt = Date.now() + 600_000;
  insertSession.run(await sha256Hex(ADMIN_TOKEN), "admin", ADMIN_CSRF, expiresAt);
  insertSession.run(await sha256Hex(USER_TOKEN), "member", USER_CSRF, expiresAt);
}

function seedRouteBaseline(): void {
  // Keep ensureDefaultSource's fast path satisfied without parsing the large
  // bundled playlist for every route test.
  seedSource({
    id: "src_default",
    name: "精选直播源",
    enabled: 1,
    priority: 10,
    isDefault: 1,
    versionId: "ver_default_v1",
    withContent: true,
    channels: [
      {
        groupName: "综合",
        name: "基线频道",
        title: "基线频道",
        lines: [line("https://base.example/base.m3u8")],
      },
    ],
  });
  seedSource({
    id: "src_other",
    name: "备用直播源",
    enabled: 1,
    priority: 20,
    channels: [
      {
        groupName: "财经",
        name: "财经频道",
        title: "财经频道",
        lines: [line("https://other.example/finance.m3u8")],
      },
    ],
  });
}

function routeRequest(
  path: string,
  options: { method?: string; token?: string; csrf?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = {};
  if (options.token) headers.cookie = `mytv_session=${options.token}`;
  if (options.csrf) headers["x-csrf-token"] = options.csrf;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "governance-signing-secret",
    ENCRYPTION_SECRET: "governance-encryption-secret",
  } as unknown as Env;
});

afterEach(() => {
  db.close();
});

describe("live channel merge keys", () => {
  it("matches live-merge.js normalization, CCTV and satellite rules", () => {
    expect(liveChannelMergeKey({ group: "央视频道", title: "  ｃｃｔｖ－１　综合  " })).toBe(
      "cctv:1",
    );
    expect(liveChannelMergeKey({ group: "央视频道", title: "CCTV-5 体育" })).toBe("cctv:5");
    expect(liveChannelMergeKey({ group: "央视频道", title: "CCTV5+" })).toBe("cctv:5+");
    expect(
      liveChannelMergeKey({ group: "央视频道", title: "CCTV-5+ 体育赛事" }),
    ).toBe("cctv:5+");
    expect(liveChannelMergeKey({ group: "央视频道", title: "CCTV5+体育" })).toBe(
      JSON.stringify(["央视频道", "CCTV5+体育"]),
    );
    expect(liveChannelMergeKey({ group: "央视频道", title: "CCTV4欧洲" })).toBe(
      JSON.stringify(["央视频道", "CCTV4欧洲"]),
    );
    expect(liveChannelMergeKey({ group: "地方", title: "浙江卫视" })).toBe("sat:浙江卫视");
    expect(liveChannelMergeKey({ groupName: "央视频道", title: "CCTV1" })).toBe("cctv:1");
    expect(liveChannelMergeKey({ groupName: "A", title: "新闻" })).toBe(
      JSON.stringify(["A", "新闻"]),
    );

    const pairs: Array<[Json, Json]> = [
      [
        { id: "a", group: "央视频道", title: "CCTV-1 综合" },
        { id: "b", group: "央视频道", title: "CCTV1" },
      ],
      [
        { id: "a", group: "央视频道", title: "CCTV-5 体育" },
        { id: "b", group: "央视频道", title: "CCTV5" },
      ],
      [
        { id: "a", group: "央视频道", title: "CCTV5+" },
        { id: "b", group: "央视频道", title: "CCTV-5+ 体育赛事" },
      ],
      [
        { id: "a", group: "央视频道", title: "CCTV4欧洲" },
        { id: "b", group: "央视频道", title: "CCTV4" },
      ],
      [
        { id: "a", group: "浙江频道", title: "浙江卫视" },
        { id: "b", group: "其他分组", title: "浙江 卫视" },
      ],
      [
        { id: "a", group: "A", title: "新闻" },
        { id: "b", group: "B", title: "新闻" },
      ],
    ];
    for (const [left, right] of pairs) {
      const merged = mergeCatalogs([
        {
          source: { id: "a", name: "a" },
          channels: [{ ...left, lineCount: 1 }],
        },
        {
          source: { id: "b", name: "b" },
          channels: [{ ...right, lineCount: 1 }],
        },
      ]);
      expect((merged.channels as unknown[]).length === 1).toBe(
        liveChannelMergeKey(left) === liveChannelMergeKey(right),
      );
    }
  });
});

describe("live line fingerprints", () => {
  it("normalizes URLs, sorts allowlisted headers and keeps the fingerprint opaque", async () => {
    const fingerprint = await liveLineFingerprint({
      url: "HTTPS://Example.COM:443/live/../stream.m3u8?token=abc#frag",
      headers: { Referer: "https://ref.example/a", "User-Agent": "UA" },
      kind: "hls",
    });
    expect(fingerprint).toMatch(/^[a-f0-9]{32}$/);
    expect(fingerprint).not.toContain("example");
    expect(fingerprint).not.toContain("UA");

    expect(
      await liveLineFingerprint({
        url: "https://example.com/stream.m3u8?token=abc",
        headers: { "user-agent": "UA", referer: "https://ref.example/a" },
        kind: "hls",
      }),
    ).toBe(fingerprint);

    expect(
      await liveLineFingerprint({
        url: "https://example.com/stream.m3u8?token=abc",
        headers: {
          "user-agent": "UA",
          referer: "https://ref.example/a",
          "x-secret": "ignored",
        },
        kind: "hls",
      }),
    ).toBe(fingerprint);

    expect(
      await liveLineFingerprint({
        url: "https://example.com/stream.m3u8?token=abc",
        headers: { referer: "https://ref.example/b", "user-agent": "UA" },
        kind: "hls",
      }),
    ).not.toBe(fingerprint);

    expect(
      await liveLineFingerprint({
        url: "https://example.com/stream.m3u8?token=abc",
        headers: { referer: "https://ref.example/a", "user-agent": "UA" },
        kind: "progressive",
      }),
    ).not.toBe(fingerprint);

    expect(
      await liveLineFingerprint("https://example.com/stream.m3u8?token=abc", {
        "user-agent": "UA",
        referer: "https://ref.example/a",
      }, "hls"),
    ).toBe(fingerprint);

    expect(
      await liveLineFingerprint("https://example.com/stream.m3u8?token=abc"),
    ).not.toBe(
      await liveLineFingerprint("https://example.com/stream.m3u8?token=xyz"),
    );
    expect(
      await liveLineFingerprint("https://example.com/stream.m3u8?"),
    ).toBe(await liveLineFingerprint("https://example.com/stream.m3u8"));
  });
});

describe("analyzeLivePlaylist", () => {
  it("counts cross-source channel and line duplication, including extraLiveLines", async () => {
    const shared = "https://media.example/shared.m3u8";
    const channelOneSecond = "https://media.example/one-second.m3u8";
    const storedZhejiang = "https://media.example/zhejiang-stored.m3u8";
    const sourceBNew = "https://media.example/b-new.m3u8";
    const hunan = "https://media.example/hunan.m3u8";
    const disabledOnly = "https://media.example/disabled.m3u8";
    const incomingNew = "https://media.example/incoming-new.m3u8";
    const internalDup = "https://media.example/internal-dup.m3u8";
    const extraZhejiang = extraLiveLines("ver_default_v1", "浙江卫视");
    expect(extraZhejiang).toHaveLength(1);

    seedSource({
      id: "src_a",
      name: "源 A",
      versionId: "ver_default_v1",
      channels: [
        {
          groupName: "央视频道",
          name: "CCTV-1 综合",
          title: "CCTV-1 综合",
          lines: [line(shared), line(channelOneSecond)],
        },
        {
          groupName: "浙江频道",
          name: "浙江卫视",
          title: "浙江卫视",
          lines: [line(storedZhejiang)],
        },
      ],
    });
    seedSource({
      id: "src_b",
      name: "源 B",
      channels: [
        {
          groupName: "央视频道",
          name: "CCTV1",
          title: "CCTV1",
          lines: [line(shared), line(sourceBNew)],
        },
        {
          groupName: "湖南频道",
          name: "湖南卫视",
          title: "湖南卫视",
          lines: [line(hunan)],
        },
      ],
    });
    seedSource({
      id: "src_disabled",
      name: "停用源",
      enabled: 0,
      channels: [
        {
          groupName: "天津频道",
          name: "天津卫视",
          title: "天津卫视",
          lines: [line(disabledOnly), line(incomingNew)],
        },
      ],
    });

    const parsed = makeParsed([
      {
        groupName: "央视频道",
        name: "CCTV-1 综合",
        title: "CCTV-1 综合",
        lines: [line(shared), line(channelOneSecond), line(channelOneSecond)],
      },
      {
        groupName: "上海频道",
        name: "上海新闻",
        title: "上海新闻",
        lines: [line(shared), line(incomingNew)],
      },
      {
        groupName: "广东频道",
        name: "广东卫视",
        title: "广东卫视",
        lines: [line(internalDup), line(internalDup)],
      },
      {
        groupName: "央视频道",
        name: "CCTV1",
        title: "CCTV1",
        lines: [line(sourceBNew)],
      },
      {
        groupName: "浙江频道",
        name: "浙江卫视",
        title: "浙江卫视",
        lines: [extraZhejiang[0]],
      },
    ]);

    const result = await analyzeLivePlaylist(env, parsed);
    expect(result).toMatchObject({
      baselineSourceCount: 2,
      channelCount: 5,
      urlCount: 9,
      uniqueUrlCount: 6,
      matchedChannelCount: 2,
      newChannelCount: 2,
      internalDuplicateUrlCount: 3,
      existingDuplicateUrlCount: 4,
      newUniqueUrlCount: 2,
      highDuplication: false,
    });
    expect(result.resourceDuplicateRate).toBeCloseTo(7 / 9, 10);
    expect(result.duplicateChannels).toHaveLength(5);
    expect(result.duplicateChannels[0]).toEqual({
      groupName: "央视频道",
      title: "CCTV-1 综合",
      lineCount: 3,
      uniqueLineCount: 2,
      existingUniqueLineCount: 2,
    });
    expect(result.duplicateChannels[2]).toEqual({
      groupName: "广东频道",
      title: "广东卫视",
      lineCount: 2,
      uniqueLineCount: 1,
      existingUniqueLineCount: 0,
    });
  });

  it("counts same-key channels as one new channel", async () => {
    const parsed = makeParsed([
      {
        groupName: "央视频道",
        name: "CCTV1",
        title: "CCTV1",
        lines: [line("https://media.example/a.m3u8")],
      },
      {
        groupName: "央视频道",
        name: "CCTV-1 综合",
        title: "CCTV-1 综合",
        lines: [line("https://media.example/b.m3u8")],
      },
    ]);
    const result = await analyzeLivePlaylist(env, parsed);
    expect(result).toMatchObject({
      baselineSourceCount: 0,
      channelCount: 2,
      urlCount: 2,
      uniqueUrlCount: 2,
      matchedChannelCount: 0,
      newChannelCount: 1,
      internalDuplicateUrlCount: 0,
      existingDuplicateUrlCount: 0,
      newUniqueUrlCount: 2,
      resourceDuplicateRate: 0,
      highDuplication: false,
    });
  });

  it("excludes the requested source and toggles high duplication", async () => {
    const exclusiveUrl = "https://media.example/exclusive.m3u8";
    seedSource({
      id: "src_a",
      name: "源 A",
      channels: [
        {
          groupName: "A 组",
          name: "独占频道",
          title: "独占频道",
          lines: [line(exclusiveUrl)],
        },
      ],
    });
    seedSource({
      id: "src_b",
      name: "源 B",
      channels: [
        {
          groupName: "B 组",
          name: "其他频道",
          title: "其他频道",
          lines: [line("https://media.example/other.m3u8")],
        },
      ],
    });
    const parsed = makeParsed([
      {
        groupName: "Q 组",
        name: "新频道",
        title: "新频道",
        lines: [line(exclusiveUrl)],
      },
    ]);

    const included = await analyzeLivePlaylist(env, parsed);
    expect(included).toMatchObject({
      baselineSourceCount: 2,
      matchedChannelCount: 0,
      newChannelCount: 1,
      existingDuplicateUrlCount: 1,
      newUniqueUrlCount: 0,
      resourceDuplicateRate: 1,
      highDuplication: true,
    });

    const excluded = await analyzeLivePlaylist(env, parsed, { excludeSourceId: "src_a" });
    expect(excluded).toMatchObject({
      baselineSourceCount: 1,
      matchedChannelCount: 0,
      newChannelCount: 1,
      existingDuplicateUrlCount: 0,
      newUniqueUrlCount: 1,
      resourceDuplicateRate: 0,
      highDuplication: false,
    });
  });

  it("treats the same URL with different required headers as a different line", async () => {
    const url = "https://media.example/headers.m3u8";
    seedSource({
      id: "src_a",
      name: "源 A",
      channels: [
        {
          groupName: "专题",
          name: "专题频道",
          title: "专题频道",
          lines: [line(url, "hls", { Referer: "https://ref-a.example/" })],
        },
      ],
    });

    const differentHeaders = makeParsed([
      {
        groupName: "专题",
        name: "专题频道",
        title: "专题频道",
        lines: [line(url, "hls", { Referer: "https://ref-b.example/" })],
      },
    ]);
    const differentResult = await analyzeLivePlaylist(env, differentHeaders);
    expect(differentResult).toMatchObject({
      matchedChannelCount: 1,
      newChannelCount: 0,
      existingDuplicateUrlCount: 0,
      newUniqueUrlCount: 1,
      resourceDuplicateRate: 0,
    });

    const sameHeaders = makeParsed([
      {
        groupName: "专题",
        name: "专题频道",
        title: "专题频道",
        lines: [line(url, "hls", { referer: "https://ref-a.example/" })],
      },
    ]);
    const sameResult = await analyzeLivePlaylist(env, sameHeaders);
    expect(sameResult).toMatchObject({
      existingDuplicateUrlCount: 1,
      newUniqueUrlCount: 0,
      resourceDuplicateRate: 1,
    });
  });
});

describe("getLiveCatalog", () => {
  it("returns opaque lineKeys in playback lineIndex order including extra lines", async () => {
    const first = line("https://cdn.example/one.m3u8?token=secret-one", "hls", {
      Referer: "https://secret-ref.example/a",
    });
    const second = line("https://cdn.example/two.mp4", "progressive", {
      "User-Agent": "SecretUA",
    });
    seedSource({
      id: "src_catalog",
      name: "目录源",
      versionId: "ver_default_v1",
      channels: [
        {
          groupName: "国际频道",
          name: "CGTN",
          title: "CGTN",
          lines: [first, second],
        },
      ],
    });

    const catalog = await getLiveCatalog(env, "src_catalog");
    const channel = catalog.channels[0];
    const extras = extraLiveLines("ver_default_v1", "CGTN");
    expect(extras).toHaveLength(4);
    expect(channel.lineCount).toBe(6);
    expect(channel.lineKinds).toEqual([
      "hls",
      "progressive",
      "hls",
      "hls",
      "hls",
      "hls",
    ]);
    expect(channel.lineKeys).toEqual(
      await Promise.all([first, second, ...extras].map((item) => liveLineFingerprint(item))),
    );
    expect(Object.keys(channel).sort()).toEqual([
      "group",
      "id",
      "lineCount",
      "lineKeys",
      "lineKinds",
      "logo",
      "name",
      "title",
    ]);

    const serialized = JSON.stringify(catalog);
    expect(serialized).not.toContain("cdn.example");
    expect(serialized).not.toContain("secret-one");
    expect(serialized).not.toContain("secret-ref.example");
    expect(serialized).not.toContain("SecretUA");
    for (const extra of extras) expect(serialized).not.toContain(extra.url);
  });
});

describe("getLiveSourceContributions", () => {
  it("counts channels and lines unique to one active source", async () => {
    const shared = "https://media.example/shared.m3u8";
    const aSecond = "https://media.example/a-second.m3u8";
    const aThird = "https://media.example/a-third.m3u8";
    const bOnly = "https://media.example/b-only.m3u8";

    seedSource({
      id: "src_a",
      name: "源 A",
      priority: 10,
      isDefault: 1,
      channels: [
        {
          groupName: "央视频道",
          name: "CCTV-1 综合",
          title: "CCTV-1 综合",
          lines: [line(shared), line(shared), line(aSecond)],
        },
        {
          groupName: "浙江频道",
          name: "浙江卫视",
          title: "浙江卫视",
          lines: [line(aThird)],
        },
      ],
    });
    seedSource({
      id: "src_b",
      name: "源 B",
      priority: 20,
      lastStatus: "error",
      lastError: "上游超时",
      channels: [
        {
          groupName: "央视频道",
          name: "CCTV1",
          title: "CCTV1",
          lines: [line(shared)],
        },
        {
          groupName: "湖南频道",
          name: "湖南卫视",
          title: "湖南卫视",
          lines: [line(bOnly)],
        },
      ],
    });
    seedSource({
      id: "src_disabled",
      name: "停用源",
      enabled: 0,
      priority: 30,
      channels: [
        {
          groupName: "浙江频道",
          name: "浙江卫视",
          title: "浙江卫视",
          lines: [line(aThird)],
        },
      ],
    });

    const result = await getLiveSourceContributions(env);
    expect(result.summary).toEqual({
      sourceCount: 3,
      enabledSourceCount: 2,
      // CCTV-1 merges across src_a/src_b; 浙江卫视 and 湖南卫视 add two more.
      channelCount: 3,
      rawLineCount: 6,
      uniqueLineCount: 4,
      duplicateLineCount: 2,
    });
    expect(result.sources.map((source) => source.id)).toEqual([
      "src_a",
      "src_b",
      "src_disabled",
    ]);
    expect(result.sources[0]).toMatchObject({
      id: "src_a",
      name: "源 A",
      enabled: true,
      priority: 10,
      isDefault: true,
      channelCount: 2,
      urlCount: 4,
      uniqueUrlCount: 3,
      // 浙江卫视 only exists in src_a among enabled sources; the disabled
      // duplicate must not suppress its contribution to the live catalog.
      uniqueChannelCount: 1,
      // aSecond and aThird are still incremental to the enabled catalog; the
      // disabled source's copy of aThird must not suppress that contribution.
      uniqueLineCount: 2,
      duplicateRate: 0.5,
      lastStatus: "ok",
      lastError: null,
    });
    expect(result.sources[1]).toMatchObject({
      id: "src_b",
      name: "源 B",
      enabled: true,
      priority: 20,
      isDefault: false,
      channelCount: 2,
      urlCount: 2,
      uniqueUrlCount: 2,
      uniqueChannelCount: 1,
      uniqueLineCount: 1,
      duplicateRate: 0.5,
      lastStatus: "error",
      lastError: "上游超时",
    });
    expect(result.sources[2]).toMatchObject({
      id: "src_disabled",
      name: "停用源",
      enabled: false,
      priority: 30,
      isDefault: false,
      channelCount: 1,
      urlCount: 1,
      uniqueUrlCount: 1,
      uniqueChannelCount: 0,
      uniqueLineCount: 0,
      duplicateRate: 1,
      lastStatus: "ok",
      lastError: null,
    });
  });
});

describe("admin live source routes", () => {
  it("protects preview and contributions and matches contributions before /:id", async () => {
    await seedRouteUsers();
    seedRouteBaseline();
    const path = "/api/admin/sources/contributions";

    await expect(sourcesRoutes(routeRequest(path), env, path)).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
    await expect(
      sourcesRoutes(routeRequest(path, { token: USER_TOKEN }), env, path),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      sourcesRoutes(routeRequest(path, { method: "PATCH" }), env, path),
    ).rejects.toMatchObject({ status: 405, code: "method_not_allowed" });

    const response = await sourcesRoutes(
      routeRequest(path, { token: ADMIN_TOKEN }),
      env,
      path,
    );
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as Json;
    expect(body.summary.sourceCount).toBe(2);
    expect(body.sources.map((source: Json) => source.id)).toEqual([
      "src_default",
      "src_other",
    ]);

    const previewPath = "/api/admin/sources/preview";
    await expect(
      sourcesRoutes(
        routeRequest(previewPath, {
          method: "POST",
          token: USER_TOKEN,
          csrf: USER_CSRF,
          body: { inputKind: "text", text: "#EXTM3U\n" },
        }),
        env,
        previewPath,
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      sourcesRoutes(
        routeRequest(previewPath, {
          method: "POST",
          token: ADMIN_TOKEN,
          body: { inputKind: "text", text: "#EXTM3U\n" },
        }),
        env,
        previewPath,
      ),
    ).rejects.toMatchObject({ status: 403, code: "csrf_failed" });
  });

  it("adds incremental analysis to preview without exposing URLs or headers", async () => {
    await seedRouteUsers();
    seedRouteBaseline();
    const text = [
      "#EXTM3U",
      '#EXTINF:-1 tvg-name="基线频道" group-title="综合",基线频道',
      "#EXTVLCOPT:http-referrer=https://ref-secret.example/",
      "https://incoming.example/live.m3u8?token=secret-token",
      '#EXTINF:-1 tvg-name="全新频道" group-title="专题",全新频道',
      "https://incoming.example/new.m3u8?token=secret-two",
    ].join("\n");
    const path = "/api/admin/sources/preview";

    const response = await sourcesRoutes(
      routeRequest(path, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { inputKind: "text", text },
      }),
      env,
      path,
    );
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as Json;
    expect(body).toMatchObject({
      format: "m3u",
      channelCount: 2,
      urlCount: 2,
    });
    expect(Array.isArray(body.groups)).toBe(true);
    expect(Array.isArray(body.warnings)).toBe(true);
    expect(body.sample).toHaveLength(2);
    expect(body.incremental).toEqual(
      await analyzeLivePlaylist(env, parsePlaylist(text)),
    );

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("incoming.example");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("secret-two");
    expect(serialized).not.toContain("ref-secret.example");

    const excludedResponse = await sourcesRoutes(
      routeRequest(path, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: { inputKind: "text", text, excludeSourceId: "src_default" },
      }),
      env,
      path,
    );
    const excludedBody = (await excludedResponse?.json()) as Json;
    expect(excludedBody.incremental).toEqual(
      await analyzeLivePlaylist(env, parsePlaylist(text), {
        excludeSourceId: "src_default",
      }),
    );
    expect(excludedBody.incremental.baselineSourceCount).toBe(1);
  });

  it("records incremental counts in the source.create audit detail", async () => {
    await seedRouteUsers();
    seedRouteBaseline();
    const text = [
      "#EXTM3U",
      '#EXTINF:-1 tvg-name="CCTV-1 综合" group-title="央视频道",CCTV-1 综合',
      "https://base.example/base.m3u8",
      '#EXTINF:-1 tvg-name="CCTV1" group-title="央视频道",CCTV1',
      "https://incoming.example/create.m3u8?token=create-secret",
    ].join("\n");
    const expected = await analyzeLivePlaylist(env, parsePlaylist(text));
    const path = "/api/admin/sources";
    const response = await sourcesRoutes(
      routeRequest(path, {
        method: "POST",
        token: ADMIN_TOKEN,
        csrf: ADMIN_CSRF,
        body: {
          name: "增量测试源",
          inputKind: "text",
          enabled: true,
          priority: 50,
          text,
        },
      }),
      env,
      path,
    );
    expect(response?.status).toBe(201);

    const row = db
      .prepare(
        "SELECT detail FROM audit_log WHERE action = 'source.create' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { detail: string } | undefined;
    expect(row?.detail).toBeTruthy();
    const detail = JSON.parse(row!.detail) as Json;
    expect(detail.newChannelCount).toBe(expected.newChannelCount);
    expect(detail.newUniqueUrlCount).toBe(expected.newUniqueUrlCount);
    expect(detail.resourceDuplicateRate).toBe(expected.resourceDuplicateRate);
    expect(detail.newChannelCount).toBe(1);
    expect(detail.newUniqueUrlCount).toBe(1);
    expect(detail.resourceDuplicateRate).toBe(0.5);
    expect(row!.detail).not.toContain("create-secret");
  });
});
