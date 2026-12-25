import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { parsePlaylist } from "../../src/worker/lib/playlist";
import { parseRadioPlaylist } from "../../src/worker/lib/radio-playlist";
import {
  getRadioCatalog,
  stableRadioStationId,
  stableRadioStreamId,
} from "../../src/worker/lib/radio-store";
import {
  exportSourceConfig,
  importSourceConfig,
  previewSourceConfigImport,
  type SourceConfigItem,
  type SourceConfigPackage,
  type SourceConfigPreviewResult,
} from "../../src/worker/lib/source-config-sync";
import worker from "../../src/worker/index";

class SqliteD1 {
  failOnSql: string | null = null;
  failMessage = "simulated write failure";

  constructor(readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(): Promise<T | null> => {
        this.maybeFail(sql);
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        return row ? (row as unknown as T) : null;
      },
      all: async <T>() => {
        this.maybeFail(sql);
        return {
          results: this.database.prepare(sql).all(...(args as never[])) as T[],
          success: true,
          meta: { changes: 0, last_row_id: 0 },
        };
      },
      run: async () => {
        this.maybeFail(sql);
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(result.changes),
            last_row_id: Number(result.lastInsertRowid),
          },
        };
      },
    };
    return statement;
  }

  async batch(statements: Array<{ run: () => Promise<unknown> }>) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }

  private maybeFail(sql: string): void {
    if (this.failOnSql && sql.includes(this.failOnSql)) {
      throw new Error(this.failMessage);
    }
  }
}

const openDatabases: DatabaseSync[] = [];

function openDatabase(): { db: DatabaseSync; d1: SqliteD1; env: Env } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0006_preferences", "0013_radio"]) {
    db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  }
  openDatabases.push(db);
  const d1 = new SqliteD1(db);
  return {
    db,
    d1,
    env: { DB: d1 as unknown as D1Database } as unknown as Env,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (openDatabases.length > 0) openDatabases.pop()!.close();
});

function seedUser(db: DatabaseSync, id: string, role: "admin" | "user"): void {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
  ).run(id, `user_${id}`, role);
}

async function seedSession(
  db: DatabaseSync,
  userId: string,
  token: string,
  csrf: string,
): Promise<void> {
  const hash = await sha256Hex(token);
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions
       (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(hash, userId, csrf, now - 1000, now + 60 * 60 * 1000);
}

interface RequestOptions {
  method?: string;
  token?: string | null;
  csrf?: string | null;
  body?: unknown;
  origin?: string;
}

function makeRequest(path: string, options: RequestOptions = {}): Request {
  const method = options.method ?? "GET";
  const headers = new Headers();
  if (options.token !== null) {
    headers.set("cookie", `mytv_session=${options.token ?? "admin-token"}`);
  }
  if (method !== "GET" && options.csrf !== null) {
    headers.set("x-csrf-token", options.csrf ?? "csrf-admin");
  }
  if (options.origin) headers.set("origin", options.origin);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function callWorker(
  env: Env,
  path: string,
  options: RequestOptions = {},
): Promise<Response> {
  return worker.fetch(makeRequest(path, options), env);
}

async function jsonOf<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface SeedLiveOptions {
  id: string;
  name: string;
  content: string;
  inputKind?: "builtin" | "url" | "text" | "upload";
  remoteUrl?: string | null;
  enabled?: boolean;
  priority?: number;
  isDefault?: boolean;
  active?: boolean;
  versionId?: string;
  versionSha256?: string;
}

async function seedLiveSource(
  db: DatabaseSync,
  options: SeedLiveOptions,
): Promise<{ sourceId: string; versionId: string; contentSha256: string }> {
  const parsed = parsePlaylist(options.content, options.name);
  const contentSha256 = await sha256Hex(options.content);
  const versionId = options.versionId ?? `ver_${options.id}`;
  const versionSha256 = options.versionSha256 ?? contentSha256;
  const active = options.active !== false;
  const isDefault = options.isDefault === true && active;
  const now = Date.now();
  db.prepare(
    `INSERT INTO sources
       (id, type, name, adapter, input_kind, remote_url, enabled, priority, is_default,
        active_version_id, created_by, created_at, updated_at, last_status, last_error)
     VALUES (?, 'live', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'ok', NULL)`,
  ).run(
    options.id,
    options.name,
    parsed.format,
    options.inputKind ?? "text",
    options.inputKind === "url" ? (options.remoteUrl ?? null) : null,
    options.enabled === false ? 0 : 1,
    options.priority ?? 100,
    isDefault ? 1 : 0,
    active ? versionId : null,
    now,
    now,
  );
  db.prepare(
    `INSERT INTO source_versions
       (id, source_id, format, sha256, channel_count, url_count, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    versionId,
    options.id,
    parsed.format,
    versionSha256,
    parsed.channels.length,
    parsed.urlCount,
    now,
  );
  db.prepare("INSERT INTO source_contents (version_id, content) VALUES (?, ?)").run(
    versionId,
    options.content,
  );
  for (let index = 0; index < parsed.channels.length; index += 1) {
    const channel = parsed.channels[index];
    db.prepare(
      `INSERT INTO source_channels
         (id, version_id, channel_index, source_group, group_name, name, title, logo, line_count, lines_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `${versionId}:${index}`,
      versionId,
      index,
      channel.sourceGroup,
      channel.groupName,
      channel.name,
      channel.title,
      channel.logo,
      channel.lines.length,
      JSON.stringify(channel.lines),
    );
  }
  return { sourceId: options.id, versionId, contentSha256 };
}

interface SeedRadioStream {
  url: string;
  headers?: Record<string, string>;
  codec?: string;
  bitrateKbps?: number | null;
  protocol?: "hls" | "progressive" | "unknown";
}

interface SeedRadioStation {
  sourceItemId: string;
  title: string;
  countryCode?: string;
  countryName?: string;
  region?: string;
  city?: string;
  languages?: string[];
  genres?: string[];
  frequency?: string;
  homepage?: string;
  artwork?: string;
  description?: string;
  streams: SeedRadioStream[];
}

interface SeedRadioOptions {
  id: string;
  name: string;
  inputKind?: "builtin" | "url" | "text" | "upload";
  remoteUrl?: string | null;
  enabled?: boolean;
  priority?: number;
  active?: boolean;
  versionId?: string;
  versionSha256?: string;
  format?: string;
  stations: SeedRadioStation[];
}

async function seedRadioSource(
  db: DatabaseSync,
  options: SeedRadioOptions,
): Promise<{ sourceId: string; versionId: string; versionSha256: string }> {
  const versionId = options.versionId ?? `rv_${options.id}`;
  const versionSha256 = options.versionSha256 ?? (await sha256Hex(`radio:${options.id}`));
  const active = options.active !== false;
  const stationCount = options.stations.length;
  const streamCount = options.stations.reduce((sum, station) => sum + station.streams.length, 0);
  const now = Date.now();
  db.prepare(
    `INSERT INTO radio_sources
       (id, name, adapter, input_kind, remote_url, enabled, priority,
        active_version_id, created_by, created_at, updated_at, last_status, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'ok', NULL)`,
  ).run(
    options.id,
    options.name,
    options.format ?? "m3u",
    options.inputKind ?? "text",
    options.inputKind === "url" ? (options.remoteUrl ?? null) : null,
    options.enabled === false ? 0 : 1,
    options.priority ?? 100,
    active ? versionId : null,
    now,
    now,
  );
  db.prepare(
    `INSERT INTO radio_versions
       (id, source_id, format, sha256, station_count, stream_count, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    versionId,
    options.id,
    options.format ?? "m3u",
    versionSha256,
    stationCount,
    streamCount,
    now,
  );
  for (let channelIndex = 0; channelIndex < options.stations.length; channelIndex += 1) {
    const station = options.stations[channelIndex];
    const stationId = stableRadioStationId(options.id, station.sourceItemId);
    db.prepare(
      `INSERT INTO radio_stations
         (version_id, station_id, source_item_id, channel_index, title,
          country_code, country_name, region, city, languages_json, genres_json,
          frequency, homepage, artwork, description, is_live)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      versionId,
      stationId,
      station.sourceItemId,
      channelIndex,
      station.title,
      station.countryCode ?? "",
      station.countryName ?? "",
      station.region ?? "",
      station.city ?? "",
      JSON.stringify(station.languages ?? []),
      JSON.stringify(station.genres ?? []),
      station.frequency ?? "",
      station.homepage ?? "",
      station.artwork ?? "",
      station.description ?? "",
    );
    for (let lineIndex = 0; lineIndex < station.streams.length; lineIndex += 1) {
      const stream = station.streams[lineIndex];
      const streamId = stableRadioStreamId(stationId, stream.url);
      const protocol = stream.protocol ?? (stream.url.endsWith(".m3u8") ? "hls" : "progressive");
      db.prepare(
        `INSERT INTO radio_streams
           (version_id, station_id, stream_id, line_index, url, headers_json,
            codec, bitrate_kbps, protocol, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(
        versionId,
        stationId,
        streamId,
        lineIndex,
        stream.url,
        JSON.stringify(stream.headers ?? {}),
        stream.codec ?? "",
        stream.bitrateKbps ?? null,
        protocol,
      );
    }
  }
  return { sourceId: options.id, versionId, versionSha256 };
}

async function makeLiveItem(options: {
  name: string;
  content: string;
  inputKind?: "url" | "text" | "upload";
  remoteUrl?: string | null;
  priority?: number;
  enabled?: boolean;
  versionSha256?: string;
}): Promise<SourceConfigItem> {
  const inputKind = options.inputKind ?? "text";
  const parsed = parsePlaylist(options.content, options.name);
  const contentSha256 = await sha256Hex(options.content);
  return {
    type: "live",
    name: options.name,
    inputKind,
    remoteUrl: inputKind === "url" ? (options.remoteUrl ?? "https://remote.example/list.m3u") : null,
    priority: options.priority ?? 100,
    enabled: options.enabled ?? true,
    format: parsed.format,
    versionSha256: options.versionSha256 ?? contentSha256,
    content: options.content,
    contentSha256,
    counts: { channelCount: parsed.channels.length, urlCount: parsed.urlCount },
  };
}

async function makeRadioItem(options: {
  name: string;
  content: string;
  inputKind?: "url" | "text" | "upload";
  remoteUrl?: string | null;
  priority?: number;
  enabled?: boolean;
  versionSha256?: string;
}): Promise<SourceConfigItem> {
  const inputKind = options.inputKind ?? "text";
  const parsed = parseRadioPlaylist(options.content, { nameHint: options.name });
  const contentSha256 = await sha256Hex(options.content);
  return {
    type: "radio",
    name: options.name,
    inputKind,
    remoteUrl: inputKind === "url" ? (options.remoteUrl ?? "https://remote.example/radio.m3u") : null,
    priority: options.priority ?? 100,
    enabled: options.enabled ?? true,
    format: parsed.format,
    versionSha256: options.versionSha256 ?? (await sha256Hex(`radio-version:${options.name}`)),
    content: options.content,
    contentSha256,
    counts: { stationCount: parsed.stations.length, streamCount: parsed.streamCount },
  };
}

function makePackage(items: SourceConfigItem[]): SourceConfigPackage {
  return {
    format: "mytv-source-config",
    version: 1,
    exportedAt: "2026-12-25T00:00:00.000Z",
    items,
  };
}

const LIVE_SHARED = [
  "#EXTM3U",
  '#EXTINF:-1 group-title="共享组",共享频道',
  "https://shared.example/shared.m3u8",
].join("\n");

const LIVE_OLD = [
  "#EXTM3U",
  '#EXTINF:-1 group-title="旧组",旧频道',
  "https://old-live.example/old.m3u8",
].join("\n");

const LIVE_PACKAGE_CREATE = [
  "#EXTM3U",
  '#EXTINF:-1 group-title="创建组",创建频道',
  "#EXTVLCOPT:http-user-agent=HeaderUASecret-987",
  "#EXTVLCOPT:http-referrer=https://referer-secret.example/ref",
  "https://stream-secret.example/create.m3u8?token=stream-token-987",
].join("\n");

const LIVE_PACKAGE_UPDATE = [
  "#EXTM3U",
  '#EXTINF:-1 group-title="更新组",更新频道',
  "https://update-stream.example/new.m3u8?token=update-token",
].join("\n");

const LIVE_UPDATE_TARGET_OLD = [
  "#EXTM3U",
  '#EXTINF:-1 group-title="目标旧组",目标旧频道',
  "https://target-old.example/old.m3u8",
].join("\n");

const RADIO_PACKAGE_CREATE = [
  "#EXTM3U",
  '#EXTINF:-1 tvg-id="station-news" tvg-name="新闻台" tvg-logo="https://logo.example/news.png" group-title="新闻" tvg-country="CN" tvg-region="北京" tvg-language="中文,英语" tvg-genre="新闻,谈话",新闻台',
  "#EXTVLCOPT:http-user-agent=RadioUASecret-987",
  "#EXTVLCOPT:http-referrer=https://radio-ref-secret.example/ref",
  "https://radio-stream-secret.example/news.m3u8?token=radio-stream-secret",
  '#EXTINF:-1 tvg-id="station-news" tvg-name="新闻台" tvg-logo="https://logo.example/news.png" group-title="新闻" tvg-country="CN" tvg-region="北京" tvg-language="中文,英语" tvg-genre="新闻,谈话",新闻台',
  "https://radio-backup.example/news.mp3?token=backup",
].join("\n");

const RADIO_PACKAGE_UPDATE = [
  "#EXTM3U",
  '#EXTINF:-1 tvg-id="station-target" tvg-name="目标新台" tvg-logo="https://logo.example/target.png" group-title="目标组" tvg-country="CN" tvg-region="上海" tvg-language="中文" tvg-genre="目标组,新闻",目标新台',
  "#EXTVLCOPT:http-user-agent=TargetPackageUA",
  "#EXTVLCOPT:http-referrer=https://target-package-ref.example/ref",
  "https://target-new-stream.example/target.m3u8?token=target-package-token",
].join("\n");

const RADIO_OLD = [
  "#EXTM3U",
  '#EXTINF:-1 tvg-id="station-old" tvg-name="旧台" group-title="旧组",旧台',
  "https://old-radio.example/old.mp3",
].join("\n");

const SECRET_MARKERS = [
  "remote-secret.example",
  "remote-token-987",
  "package-live-secret.example",
  "package-radio-secret.example",
  "target-secret.example",
  "target-token",
  "stream-secret.example",
  "stream-token-987",
  "radio-stream-secret.example",
  "radio-stream-secret",
  "HeaderUASecret-987",
  "RadioUASecret-987",
  "TargetPackageUA",
  "referer-secret.example",
  "radio-ref-secret.example",
  "target-package-ref.example",
  "logo.example",
  "#EXTM3U",
  "http-user-agent",
  "http-referrer",
];

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, keys);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      keys.add(key);
      collectKeys(entry, keys);
    }
  }
  return keys;
}

function expectNoConfigLeak(value: unknown, extraSecrets: string[] = []): void {
  const serialized = JSON.stringify(value);
  for (const secret of [...SECRET_MARKERS, ...extraSecrets]) {
    expect(serialized).not.toContain(secret);
  }
  const keys = collectKeys(value);
  for (const forbidden of [
    "content",
    "remoteUrl",
    "headers",
    "header",
    "url",
    "rawUrl",
    "sourceId",
    "userId",
  ]) {
    expect(keys.has(forbidden)).toBe(false);
  }
}

describe("source config export", () => {
  it("exports only non-builtin active live/radio sources with hashes, metadata and rebuilt radio M3U", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    await seedSession(db, "admin", "admin-token", "csrf-admin");

    await seedLiveSource(db, {
      id: "src_default",
      name: "精选直播源",
      content: LIVE_SHARED,
      inputKind: "builtin",
      isDefault: true,
      priority: 10,
      versionId: "ver_default_v1",
    });
    const live = await seedLiveSource(db, {
      id: "src_live_custom",
      name: "自建直播",
      content: LIVE_PACKAGE_CREATE,
      inputKind: "url",
      remoteUrl: "https://remote-secret.example/live.m3u?token=remote-token-987",
      priority: 20,
      enabled: true,
    });
    await seedLiveSource(db, {
      id: "src_live_inactive",
      name: "未激活直播",
      content: LIVE_OLD,
      active: false,
    });
    await seedRadioSource(db, {
      id: "builtin:radio-browser:0.14.0",
      name: "首轮抽样电台",
      inputKind: "builtin",
      stations: [
        {
          sourceItemId: "builtin-1",
          title: "内置台",
          streams: [{ url: "https://builtin.example/stream.m3u8" }],
        },
      ],
    });
    await seedRadioSource(db, {
      id: "rsrc_radio_custom",
      name: "自建电台",
      inputKind: "url",
      remoteUrl: "https://package-radio-secret.example/list.m3u?token=package-token",
      priority: 30,
      enabled: false,
      versionSha256: "a".repeat(64),
      stations: [
        {
          sourceItemId: "station-news",
          title: "新闻台",
          countryCode: "CN",
          region: "北京",
          languages: ["中文", "英语"],
          genres: ["新闻", "谈话"],
          artwork: "https://logo.example/news.png",
          streams: [
            {
              url: "https://radio-stream-secret.example/news.m3u8?token=radio-stream-secret",
              headers: {
                "user-agent": "RadioUASecret-987",
                referer: "https://radio-ref-secret.example/ref",
              },
              codec: "AAC",
              bitrateKbps: 128,
            },
            {
              url: "https://radio-backup.example/news.mp3?token=backup",
            },
          ],
        },
        {
          sourceItemId: "station-music",
          title: "音乐台",
          countryCode: "CN",
          region: "上海",
          languages: ["中文"],
          genres: ["音乐"],
          artwork: "https://logo.example/music.png",
          streams: [{ url: "https://radio-music.example/music.mp3" }],
        },
      ],
    });
    await seedRadioSource(db, {
      id: "rsrc_radio_inactive",
      name: "未激活电台",
      active: false,
      stations: [
        {
          sourceItemId: "inactive",
          title: "未激活台",
          streams: [{ url: "https://inactive.example/stream.mp3" }],
        },
      ],
    });

    const response = await callWorker(env, "/api/admin/source-config/export");
    expect(response.status).toBe(200);
    const pkg = await jsonOf<SourceConfigPackage>(response);
    expect(pkg).toMatchObject({
      format: "mytv-source-config",
      version: 1,
    });
    expect(Number.isNaN(Date.parse(pkg.exportedAt))).toBe(false);
    expect(pkg.items.map((item) => [item.type, item.name])).toEqual([
      ["live", "自建直播"],
      ["radio", "自建电台"],
    ]);

    for (const item of pkg.items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          "content",
          "contentSha256",
          "counts",
          "enabled",
          "format",
          "inputKind",
          "name",
          "priority",
          "remoteUrl",
          "type",
          "versionSha256",
        ].sort(),
      );
      expect(item.contentSha256).toBe(await sha256Hex(item.content));
      expect(item.contentSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(item.versionSha256).toMatch(/^[a-f0-9]{64}$/);
    }

    const liveItem = pkg.items[0];
    expect(liveItem).toMatchObject({
      type: "live",
      name: "自建直播",
      inputKind: "url",
      remoteUrl: "https://remote-secret.example/live.m3u?token=remote-token-987",
      priority: 20,
      enabled: true,
      format: "m3u",
      content: LIVE_PACKAGE_CREATE,
      counts: { channelCount: 1, urlCount: 1 },
    });
    expect(liveItem.versionSha256).toBe(live.contentSha256);

    const radioItem = pkg.items[1];
    expect(radioItem).toMatchObject({
      type: "radio",
      name: "自建电台",
      inputKind: "url",
      remoteUrl: "https://package-radio-secret.example/list.m3u?token=package-token",
      priority: 30,
      enabled: false,
      format: "m3u",
      versionSha256: "a".repeat(64),
      counts: { stationCount: 2, streamCount: 3 },
    });
    expect(radioItem.content).toContain("#EXTM3U");
    expect(radioItem.content).toContain('tvg-id="station-news"');
    expect(radioItem.content).toContain('tvg-name="新闻台"');
    expect(radioItem.content).toContain("group-title=\"新闻\"");
    expect(radioItem.content).toContain('tvg-logo="https://logo.example/news.png"');
    expect(radioItem.content).toContain('tvg-country="CN"');
    expect(radioItem.content).toContain('tvg-region="北京"');
    expect(radioItem.content).toContain('tvg-language="中文,英语"');
    expect(radioItem.content).toContain('tvg-genre="新闻,谈话"');
    expect(radioItem.content).toContain("#EXTVLCOPT:http-user-agent=RadioUASecret-987");
    expect(radioItem.content).toContain(
      "#EXTVLCOPT:http-referrer=https://radio-ref-secret.example/ref",
    );
    expect(radioItem.content).toContain("https://radio-stream-secret.example/news.m3u8");
    expect(radioItem.content).toContain("https://radio-backup.example/news.mp3");
    expect(radioItem.contentSha256).not.toBe(radioItem.versionSha256);

    const reparsed = parseRadioPlaylist(radioItem.content);
    expect(reparsed.stations).toHaveLength(2);
    expect(reparsed.streamCount).toBe(3);
    expect(reparsed.stations[0]).toMatchObject({
      sourceItemId: "station-news",
      title: "新闻台",
      groupName: "新闻",
      artwork: "https://logo.example/news.png",
      countryCode: "CN",
      genres: ["新闻", "谈话"],
    });
    expect(reparsed.stations[0].streams[0].headers).toEqual({
      "user-agent": "RadioUASecret-987",
      referer: "https://radio-ref-secret.example/ref",
    });

    const audits = db.prepare("SELECT COUNT(*) AS count FROM audit_log").get() as { count: number };
    expect(Number(audits.count)).toBe(0);
  });

  it("round-trips full radio station metadata and allowlisted request headers across A/B import", async () => {
    const source = openDatabase();
    await seedRadioSource(source.db, {
      id: "rsrc_full_meta",
      name: "完整元数据电台",
      inputKind: "text",
      stations: [
        {
          sourceItemId: "station-full",
          title: "完整电台",
          countryCode: "CN",
          countryName: "中国",
          region: "上海",
          city: "上海",
          languages: ["中文"],
          genres: ["音乐", "流行"],
          frequency: "FM 101.7",
          homepage: "https://homepage.example/fm1017",
          artwork: "https://logo.example/full.png",
          description: '音乐广播 "经典" 频率',
          streams: [
            {
              url: "https://full-stream.example/live.mp3",
              headers: {
                "user-agent": "FullUASecret",
                referer: "https://full-ref.example/ref",
                origin: "https://origin.example",
                accept: "audio/mpeg",
                "accept-language": "zh-CN,zh;q=0.9",
              },
              codec: "MP3",
              bitrateKbps: 128,
            },
          ],
        },
      ],
    });

    const pkg = await exportSourceConfig(source.env, "radio");
    expect(pkg.items).toHaveLength(1);
    const item = pkg.items[0];
    expect(item.content).toContain('tvg-country="CN"');
    expect(item.content).toContain('tvg-country-name="中国"');
    expect(item.content).toContain('tvg-region="上海"');
    expect(item.content).toContain('tvg-city="上海"');
    expect(item.content).toContain('tvg-frequency="FM 101.7"');
    expect(item.content).toContain('tvg-homepage="https://homepage.example/fm1017"');
    expect(item.content).toContain("tvg-description=\"音乐广播 '经典' 频率\"");
    expect(item.content).toContain("#EXTVLCOPT:http-user-agent=FullUASecret");
    expect(item.content).toContain("#EXTVLCOPT:http-referrer=https://full-ref.example/ref");
    expect(item.content).toContain("#EXTVLCOPT:http-origin=https://origin.example");
    expect(item.content).toContain("#EXTVLCOPT:http-accept=audio/mpeg");
    expect(item.content).toContain("#EXTVLCOPT:http-accept-language=zh-CN,zh;q=0.9");

    // The plain parser keeps the new allowlisted headers on the stream.
    const parsed = parseRadioPlaylist(item.content);
    expect(parsed.stations[0].streams[0].headers).toEqual({
      "user-agent": "FullUASecret",
      referer: "https://full-ref.example/ref",
      origin: "https://origin.example",
      accept: "audio/mpeg",
      "accept-language": "zh-CN,zh;q=0.9",
    });

    const target = openDatabase();
    seedUser(target.db, "admin", "admin");
    await seedSession(target.db, "admin", "admin-token", "csrf-admin");

    const previewResponse = await callWorker(target.env, "/api/admin/source-config/preview", {
      method: "POST",
      body: { package: pkg },
    });
    expect(previewResponse.status).toBe(200);
    const preview = await jsonOf<SourceConfigPreviewResult>(previewResponse);
    expect(preview.summary).toMatchObject({ total: 1, create: 1 });
    expectNoConfigLeak(preview, ["FullUASecret", "origin.example", "full-ref.example", "full-stream.example"]);

    const importResponse = await callWorker(target.env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: pkg, confirm: true },
    });
    expect(importResponse.status).toBe(200);
    const imported = await jsonOf<SourceConfigPreviewResult>(importResponse);
    expect(imported.summary).toMatchObject({ total: 1, create: 1 });
    expectNoConfigLeak(imported, ["FullUASecret", "origin.example", "full-ref.example", "full-stream.example"]);

    const targetSource = target.db
      .prepare("SELECT id, active_version_id FROM radio_sources WHERE name = '完整元数据电台'")
      .get() as { id: string; active_version_id: string };
    const station = target.db
      .prepare(
        `SELECT title, country_code, country_name, region, city, languages_json, genres_json,
                frequency, homepage, artwork, description
         FROM radio_stations WHERE version_id = ?`,
      )
      .get(targetSource.active_version_id) as Record<string, unknown>;
    expect(station).toEqual({
      title: "完整电台",
      country_code: "CN",
      country_name: "中国",
      region: "上海",
      city: "上海",
      languages_json: JSON.stringify(["中文"]),
      genres_json: JSON.stringify(["音乐", "流行"]),
      frequency: "FM 101.7",
      homepage: "https://homepage.example/fm1017",
      artwork: "https://logo.example/full.png",
      // M3U attributes cannot carry embedded double quotes; they normalize to single quotes.
      description: "音乐广播 '经典' 频率",
    });

    const stream = target.db
      .prepare("SELECT url, headers_json, codec, bitrate_kbps FROM radio_streams WHERE version_id = ?")
      .get(targetSource.active_version_id) as Record<string, unknown>;
    expect(stream.url).toBe("https://full-stream.example/live.mp3");
    expect(stream.codec).toBe("MP3");
    expect(Number(stream.bitrate_kbps)).toBe(128);
    expect(JSON.parse(String(stream.headers_json))).toEqual({
      "user-agent": "FullUASecret",
      referer: "https://full-ref.example/ref",
      origin: "https://origin.example",
      accept: "audio/mpeg",
      "accept-language": "zh-CN,zh;q=0.9",
    });
  });
});

describe("source config preview", () => {
  it("classifies create/update/unchanged/conflict without writing or exposing config", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    await seedSession(db, "admin", "admin-token", "csrf-admin");

    await seedLiveSource(db, {
      id: "src_default",
      name: "精选直播源",
      content: LIVE_SHARED,
      inputKind: "builtin",
      isDefault: true,
      priority: 10,
      versionId: "ver_default_v1",
    });
    const updateLive = await seedLiveSource(db, {
      id: "src_update",
      name: "已有更新直播",
      content: LIVE_OLD,
      priority: 321,
      enabled: false,
    });
    const sameContentLive = await seedLiveSource(db, {
      id: "src_same_content",
      name: "同内容不同版本",
      content: LIVE_PACKAGE_CREATE,
      versionSha256: "b".repeat(64),
    });
    await seedLiveSource(db, {
      id: "src_cross",
      name: "跨界名",
      content: LIVE_SHARED,
      priority: 500,
    });

    const radioSourceDb = openDatabase();
    await seedRadioSource(radioSourceDb.db, {
      id: "rsrc_source_radio",
      name: "已有不变电台",
      inputKind: "text",
      versionSha256: "d".repeat(64),
      stations: [
        {
          sourceItemId: "station-same",
          title: "不变台",
          region: "广东",
          languages: ["粤语"],
          genres: ["音乐"],
          artwork: "https://logo.example/same.png",
          streams: [
            {
              url: "https://same-radio.example/live.m3u8",
              headers: { "user-agent": "SameUA", referer: "https://same-ref.example/" },
            },
          ],
        },
      ],
    });
    const sourceExport = await exportSourceConfig(radioSourceDb.env);
    const sameRadioItem = sourceExport.items.find((item) => item.name === "已有不变电台");
    expect(sameRadioItem).toBeTruthy();
    await seedRadioSource(db, {
      id: "rsrc_same_radio",
      name: "已有不变电台",
      inputKind: "text",
      versionSha256: "c".repeat(64),
      priority: 111,
      stations: [
        {
          sourceItemId: "station-same",
          title: "不变台",
          region: "广东",
          languages: ["粤语"],
          genres: ["音乐"],
          artwork: "https://logo.example/same.png",
          streams: [
            {
              url: "https://same-radio.example/live.m3u8",
              headers: { "user-agent": "SameUA", referer: "https://same-ref.example/" },
            },
          ],
        },
      ],
    });
    await seedRadioSource(db, {
      id: "rsrc_version_only",
      name: "同版本不同内容",
      inputKind: "text",
      versionSha256: "f".repeat(64),
      stations: [
        {
          sourceItemId: "different",
          title: "不同内容台",
          streams: [{ url: "https://different-radio.example/stream.mp3" }],
        },
      ],
    });

    const newLive = await makeLiveItem({
      name: "新直播",
      content: LIVE_PACKAGE_CREATE,
      inputKind: "url",
      remoteUrl: "https://remote-secret.example/new.m3u?token=remote-token-987",
      priority: 40,
    });
    const newRadio = await makeRadioItem({
      name: "新电台",
      content: RADIO_PACKAGE_CREATE,
      priority: 45,
    });
    const updateLiveItem = await makeLiveItem({
      name: "已有更新直播",
      content: LIVE_PACKAGE_UPDATE,
      priority: 1,
      enabled: true,
    });
    const sameContentLiveItem = await makeLiveItem({
      name: "同内容不同版本",
      content: LIVE_PACKAGE_CREATE,
      versionSha256: "e".repeat(64),
      priority: 1,
    });
    const sameRadioPackageItem: SourceConfigItem = {
      ...sameRadioItem!,
      inputKind: "text",
      remoteUrl: null,
      priority: 1,
      enabled: true,
    };
    const versionOnlyRadioItem: SourceConfigItem = {
      ...sameRadioPackageItem,
      name: "同版本不同内容",
      versionSha256: "f".repeat(64),
    };
    const crossItem = await makeRadioItem({
      name: "跨界名",
      content: RADIO_OLD,
    });
    const duplicateLive = await makeLiveItem({
      name: "包内重名",
      content: LIVE_OLD,
    });
    const duplicateRadio = await makeRadioItem({
      name: "包内重名",
      content: RADIO_OLD,
    });
    const pkg = makePackage([
      newLive,
      newRadio,
      updateLiveItem,
      sameContentLiveItem,
      sameRadioPackageItem,
      versionOnlyRadioItem,
      crossItem,
      duplicateLive,
      duplicateRadio,
    ]);

    const beforeSources = (db.prepare("SELECT COUNT(*) AS count FROM sources").get() as { count: number })
      .count;
    const beforeRadio = (db.prepare("SELECT COUNT(*) AS count FROM radio_sources").get() as { count: number })
      .count;
    const beforeLiveVersions = (
      db.prepare("SELECT COUNT(*) AS count FROM source_versions").get() as { count: number }
    ).count;
    const beforeRadioVersions = (
      db.prepare("SELECT COUNT(*) AS count FROM radio_versions").get() as { count: number }
    ).count;

    const response = await callWorker(env, "/api/admin/source-config/preview", {
      method: "POST",
      body: { package: pkg },
    });
    expect(response.status).toBe(200);
    const preview = await jsonOf<SourceConfigPreviewResult>(response);
    expect(preview.summary).toEqual({
      total: 9,
      create: 2,
      update: 1,
      unchanged: 3,
      conflict: 3,
    });
    expect(preview.items.map((item) => item.action)).toEqual([
      "create",
      "create",
      "update",
      "unchanged",
      "unchanged",
      "unchanged",
      "conflict",
      "conflict",
      "conflict",
    ]);
    expect(preview.items[0]).toMatchObject({
      index: 0,
      type: "live",
      name: "新直播",
      inputKind: "url",
      format: "m3u",
      remoteUrlIncluded: true,
      action: "create",
      existing: null,
    });
    expect(typeof preview.items[0].counts.channelCount).toBe("number");
    expect(typeof preview.items[0].counts.urlCount).toBe("number");
    expect(typeof preview.items[0].counts.newChannelCount).toBe("number");
    expect(typeof preview.items[0].counts.newUniqueUrlCount).toBe("number");
    expect(preview.items[1]).toMatchObject({
      type: "radio",
      inputKind: "text",
      format: "m3u",
      remoteUrlIncluded: false,
      action: "create",
      existing: null,
      counts: { stationCount: 1, streamCount: 2 },
    });
    expect(preview.items[2]).toMatchObject({
      action: "update",
      reason: "content_changed",
      existing: {
        id: "src_update",
        name: "已有更新直播",
        versionSha256: updateLive.contentSha256,
        enabled: false,
        priority: 321,
      },
    });
    expect(preview.items[3]).toMatchObject({
      action: "unchanged",
      reason: "content_sha256_match",
      existing: { id: "src_same_content", versionSha256: "b".repeat(64) },
    });
    expect(preview.items[4]).toMatchObject({
      action: "unchanged",
      reason: "content_sha256_match",
      existing: { id: "rsrc_same_radio", name: "已有不变电台" },
    });
    expect(preview.items[5]).toMatchObject({
      action: "unchanged",
      reason: "version_sha256_match",
      existing: { id: "rsrc_version_only", versionSha256: "f".repeat(64) },
    });
    expect(preview.items[6]).toMatchObject({
      action: "conflict",
      reason: "existing_type_mismatch",
      existing: { id: "src_cross", name: "跨界名" },
    });
    expect(preview.items[7]).toMatchObject({
      action: "conflict",
      reason: "duplicate_package_name",
    });
    expect(preview.items[8]).toMatchObject({
      action: "conflict",
      reason: "duplicate_package_name",
    });
    expectNoConfigLeak(preview);

    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM sources").get() as { count: number }).count,
    ).toBe(beforeSources);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_sources").get() as { count: number }).count,
    ).toBe(beforeRadio);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM source_versions").get() as { count: number }).count,
    ).toBe(beforeLiveVersions);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_versions").get() as { count: number }).count,
    ).toBe(beforeRadioVersions);
  });
});

describe("source config import", () => {
  it("never creates a new default and preserves the target default and metadata on update", async () => {
    const source = openDatabase();
    await seedLiveSource(source.db, {
      id: "src_default_pkg_create",
      name: "新建非默认直播",
      content: LIVE_PACKAGE_CREATE,
      inputKind: "text",
      priority: 5,
      enabled: true,
    });
    await seedLiveSource(source.db, {
      id: "src_default_pkg_update",
      name: "目标默认源",
      content: LIVE_PACKAGE_UPDATE,
      inputKind: "text",
      priority: 5,
      enabled: true,
    });
    const pkg = await exportSourceConfig(source.env);

    const target = openDatabase();
    seedUser(target.db, "admin", "admin");
    await seedSession(target.db, "admin", "admin-token", "csrf-admin");
    const existingDefault = await seedLiveSource(target.db, {
      id: "src_target_default",
      name: "目标默认源",
      content: LIVE_OLD,
      inputKind: "text",
      priority: 42,
      enabled: true,
      isDefault: true,
      versionId: "ver_target_default_old",
    });

    const response = await callWorker(target.env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: pkg, confirm: true },
    });
    expect(response.status).toBe(200);
    const result = await jsonOf<SourceConfigPreviewResult>(response);
    expect(result.summary).toEqual({
      total: 2,
      create: 1,
      update: 1,
      unchanged: 0,
      conflict: 0,
    });

    const defaults = target.db
      .prepare("SELECT id, is_default FROM sources WHERE is_default = 1")
      .all() as Array<{ id: string; is_default: number }>;
    expect(defaults).toEqual([{ id: existingDefault.sourceId, is_default: 1 }]);
    const created = target.db
      .prepare("SELECT is_default, priority, enabled FROM sources WHERE name = '新建非默认直播'")
      .get() as { is_default: number; priority: number; enabled: number };
    expect(created).toEqual({ is_default: 0, priority: 5, enabled: 1 });
    const updated = target.db
      .prepare(
        `SELECT name, priority, enabled, is_default, active_version_id
         FROM sources WHERE id = ?`,
      )
      .get(existingDefault.sourceId) as {
      name: string;
      priority: number;
      enabled: number;
      is_default: number;
      active_version_id: string;
    };
    expect(updated).toMatchObject({
      name: "目标默认源",
      priority: 42,
      enabled: 1,
      is_default: 1,
    });
    expect(updated.active_version_id).not.toBe(existingDefault.versionId);
  });

  it("creates and updates live/radio sources, preserves target metadata/default/user data, and audits counts only", async () => {
    const source = openDatabase();
    await seedLiveSource(source.db, {
      id: "src_pkg_live_create",
      name: "新建直播",
      content: LIVE_PACKAGE_CREATE,
      inputKind: "url",
      remoteUrl: "https://package-live-secret.example/list.m3u?token=package-token",
      priority: 25,
      enabled: true,
    });
    await seedRadioSource(source.db, {
      id: "rsrc_pkg_radio_create",
      name: "新建电台",
      inputKind: "url",
      remoteUrl: "https://package-radio-secret.example/list.m3u?token=package-token",
      priority: 35,
      enabled: false,
      versionSha256: "a".repeat(64),
      stations: [
        {
          sourceItemId: "station-news",
          title: "新闻台",
          countryCode: "CN",
          region: "北京",
          languages: ["中文", "英语"],
          genres: ["新闻", "谈话"],
          artwork: "https://logo.example/news.png",
          streams: [
            {
              url: "https://radio-stream-secret.example/news.m3u8?token=radio-stream-secret",
              headers: {
                "user-agent": "RadioUASecret-987",
                referer: "https://radio-ref-secret.example/ref",
              },
              codec: "AAC",
              bitrateKbps: 128,
            },
            { url: "https://radio-backup.example/news.mp3?token=backup" },
          ],
        },
      ],
    });
    await seedLiveSource(source.db, {
      id: "src_pkg_live_update",
      name: "目标更新直播",
      content: LIVE_PACKAGE_UPDATE,
      inputKind: "url",
      remoteUrl: "https://package-update-live.example/list.m3u?token=update",
      priority: 5,
      enabled: true,
    });
    await seedRadioSource(source.db, {
      id: "rsrc_pkg_radio_update",
      name: "目标更新电台",
      inputKind: "text",
      priority: 6,
      enabled: true,
      versionSha256: "b".repeat(64),
      stations: [
        {
          sourceItemId: "station-target",
          title: "目标新台",
          countryCode: "CN",
          region: "上海",
          languages: ["中文"],
          genres: ["目标组", "新闻"],
          artwork: "https://logo.example/target.png",
          streams: [
            {
              url: "https://target-new-stream.example/target.m3u8?token=target-package-token",
              headers: {
                "user-agent": "TargetPackageUA",
                referer: "https://target-package-ref.example/ref",
              },
            },
          ],
        },
      ],
    });
    const pkg = await exportSourceConfig(source.env);
    expect(pkg.items).toHaveLength(4);
    const pkgItem = (name: string): SourceConfigItem => {
      const found = pkg.items.find((item) => item.name === name);
      if (!found) throw new Error(`missing package item: ${name}`);
      return found;
    };

    const target = openDatabase();
    seedUser(target.db, "admin", "admin");
    await seedSession(target.db, "admin", "admin-token", "csrf-admin");
    await seedLiveSource(target.db, {
      id: "src_default",
      name: "精选直播源",
      content: LIVE_SHARED,
      inputKind: "builtin",
      isDefault: true,
      priority: 1,
      versionId: "ver_default_v1",
    });
    const oldLive = await seedLiveSource(target.db, {
      id: "src_existing_live",
      name: "目标更新直播",
      content: LIVE_UPDATE_TARGET_OLD,
      inputKind: "text",
      remoteUrl: null,
      priority: 777,
      enabled: false,
      versionId: "ver_target_live_old",
    });
    const oldRadio = await seedRadioSource(target.db, {
      id: "rsrc_existing_radio",
      name: "目标更新电台",
      inputKind: "url",
      remoteUrl: "https://target-secret.example/private.m3u?token=target-token",
      priority: 888,
      enabled: false,
      versionId: "rv_target_radio_old",
      versionSha256: "2".repeat(64),
      stations: [
        {
          sourceItemId: "station-old",
          title: "旧台",
          genres: ["旧组"],
          streams: [{ url: "https://old-radio.example/old.mp3" }],
        },
      ],
    });
    const oldStationId = stableRadioStationId(oldRadio.sourceId, "station-old");
    const oldStreamId = stableRadioStreamId(oldStationId, "https://old-radio.example/old.mp3");
    target.db
      .prepare(
        `INSERT INTO radio_health
           (stream_id, station_id, status, checked_at, latency_ms, http_status, error_code,
            error_message, consecutive_failures, updated_at)
         VALUES (?, ?, 'ok', 1000, 42, 200, NULL, NULL, 0, 1000)`,
      )
      .run(oldStreamId, oldStationId);
    target.db
      .prepare(
        `INSERT INTO source_preferences (kind, target_key, value, updated_at)
         VALUES ('live', 'target::keep-me', '0', 1000)`,
      )
      .run();

    const fetchMock = vi.fn(() => {
      throw new Error("import must not fetch remote content");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await callWorker(target.env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: pkg, confirm: true },
    });
    expect(response.status).toBe(200);
    const result = await jsonOf<SourceConfigPreviewResult>(response);
    expect(result.summary).toEqual({
      total: 4,
      create: 2,
      update: 2,
      unchanged: 0,
      conflict: 0,
    });
    const actionByName = new Map(
      result.items.map((item, index) => [pkg.items[index].name, item.action]),
    );
    expect(actionByName.get("新建直播")).toBe("create");
    expect(actionByName.get("新建电台")).toBe("create");
    expect(actionByName.get("目标更新直播")).toBe("update");
    expect(actionByName.get("目标更新电台")).toBe("update");
    expectNoConfigLeak(result);
    expect(fetchMock).not.toHaveBeenCalled();

    const defaults = target.db
      .prepare("SELECT id, is_default FROM sources WHERE is_default = 1")
      .all() as Array<{ id: string; is_default: number }>;
    expect(defaults).toEqual([{ id: "src_default", is_default: 1 }]);

    const createdLive = target.db
      .prepare(
        `SELECT id, input_kind, remote_url, enabled, priority, is_default, active_version_id
         FROM sources WHERE name = '新建直播'`,
      )
      .get() as {
      id: string;
      input_kind: string;
      remote_url: string | null;
      enabled: number;
      priority: number;
      is_default: number;
      active_version_id: string;
    };
    expect(createdLive).toMatchObject({
      input_kind: "url",
      remote_url: "https://package-live-secret.example/list.m3u?token=package-token",
      enabled: 1,
      priority: 25,
      is_default: 0,
    });
    expect(
      (
        target.db
          .prepare("SELECT content FROM source_contents WHERE version_id = ?")
          .get(createdLive.active_version_id) as { content: string }
      ).content,
    ).toBe(pkgItem("新建直播").content);

    const createdRadio = target.db
      .prepare(
        `SELECT id, input_kind, remote_url, enabled, priority, active_version_id
         FROM radio_sources WHERE name = '新建电台'`,
      )
      .get() as {
      id: string;
      input_kind: string;
      remote_url: string | null;
      enabled: number;
      priority: number;
      active_version_id: string;
    };
    expect(createdRadio).toMatchObject({
      input_kind: "url",
      remote_url: "https://package-radio-secret.example/list.m3u?token=package-token",
      enabled: 0,
      priority: 35,
    });
    const createdStation = target.db
      .prepare(
        `SELECT source_item_id, title, country_code, region, languages_json, genres_json, artwork
         FROM radio_stations WHERE version_id = ?`,
      )
      .get(createdRadio.active_version_id) as {
      source_item_id: string;
      title: string;
      country_code: string;
      region: string;
      languages_json: string;
      genres_json: string;
      artwork: string;
    };
    expect(createdStation).toMatchObject({
      source_item_id: "station-news",
      title: "新闻台",
      country_code: "CN",
      region: "北京",
      languages_json: JSON.stringify(["中文", "英语"]),
      genres_json: JSON.stringify(["新闻", "谈话"]),
      artwork: "https://logo.example/news.png",
    });
    const createdHeaders = target.db
      .prepare("SELECT headers_json FROM radio_streams WHERE version_id = ? ORDER BY line_index LIMIT 1")
      .get(createdRadio.active_version_id) as { headers_json: string };
    expect(JSON.parse(createdHeaders.headers_json)).toEqual({
      "user-agent": "RadioUASecret-987",
      referer: "https://radio-ref-secret.example/ref",
    });

    const updatedLive = target.db
      .prepare(
        `SELECT id, name, input_kind, remote_url, enabled, priority, is_default, active_version_id
         FROM sources WHERE id = ?`,
      )
      .get(oldLive.sourceId) as {
      id: string;
      name: string;
      input_kind: string;
      remote_url: string | null;
      enabled: number;
      priority: number;
      is_default: number;
      active_version_id: string;
    };
    expect(updatedLive).toMatchObject({
      id: oldLive.sourceId,
      name: "目标更新直播",
      input_kind: "text",
      remote_url: null,
      enabled: 0,
      priority: 777,
      is_default: 0,
    });
    expect(updatedLive.active_version_id).not.toBe(oldLive.versionId);
    expect(
      (
        target.db
          .prepare("SELECT content FROM source_contents WHERE version_id = ?")
          .get(updatedLive.active_version_id) as { content: string }
      ).content,
    ).toBe(pkgItem("目标更新直播").content);
    expect(
      (
        target.db
          .prepare("SELECT COUNT(*) AS count FROM source_versions WHERE source_id = ?")
          .get(oldLive.sourceId) as { count: number }
      ).count,
    ).toBe(2);
    expect(
      target.db.prepare("SELECT content FROM source_contents WHERE version_id = ?").get(oldLive.versionId),
    ).toBeTruthy();

    const updatedRadio = target.db
      .prepare(
        `SELECT id, name, input_kind, remote_url, enabled, priority, active_version_id
         FROM radio_sources WHERE id = ?`,
      )
      .get(oldRadio.sourceId) as {
      id: string;
      name: string;
      input_kind: string;
      remote_url: string | null;
      enabled: number;
      priority: number;
      active_version_id: string;
    };
    expect(updatedRadio).toMatchObject({
      id: oldRadio.sourceId,
      name: "目标更新电台",
      input_kind: "url",
      remote_url: "https://target-secret.example/private.m3u?token=target-token",
      enabled: 0,
      priority: 888,
    });
    expect(updatedRadio.active_version_id).not.toBe(oldRadio.versionId);
    expect(
      (
        target.db
          .prepare("SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?")
          .get(oldRadio.sourceId) as { count: number }
      ).count,
    ).toBe(2);
    expect(
      target.db
        .prepare("SELECT COUNT(*) AS count FROM radio_streams WHERE version_id = ?")
        .get(oldRadio.versionId),
    ).toMatchObject({ count: 1 });
    const updatedStation = target.db
      .prepare(
        "SELECT source_item_id, title, region, languages_json, genres_json FROM radio_stations WHERE version_id = ?",
      )
      .get(updatedRadio.active_version_id) as {
      source_item_id: string;
      title: string;
      region: string;
      languages_json: string;
      genres_json: string;
    };
    expect(updatedStation).toEqual({
      source_item_id: "station-target",
      title: "目标新台",
      region: "上海",
      languages_json: JSON.stringify(["中文"]),
      genres_json: JSON.stringify(["目标组", "新闻"]),
    });
    expect(target.db.prepare("SELECT status, latency_ms FROM radio_health WHERE stream_id = ?").get(oldStreamId)).toEqual({
      status: "ok",
      latency_ms: 42,
    });
    expect(
      (
        target.db
          .prepare("SELECT COUNT(*) AS count FROM source_preferences WHERE target_key = 'target::keep-me'")
          .get() as { count: number }
      ).count,
    ).toBe(1);

    const audits = target.db
      .prepare("SELECT action, target_type, target_id, detail FROM audit_log ORDER BY created_at ASC, rowid ASC")
      .all() as Array<{ action: string; target_type: string | null; target_id: string | null; detail: string | null }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "source_config.import",
      target_type: "source_config",
      target_id: null,
    });
    const detail = JSON.parse(audits[0].detail ?? "{}") as Record<string, unknown>;
    expect(detail).toEqual({
      summary: { total: 4, create: 2, update: 2, unchanged: 0, conflict: 0 },
      types: {
        live: { total: 2, create: 1, update: 1, unchanged: 0, conflict: 0 },
        radio: { total: 2, create: 1, update: 1, unchanged: 0, conflict: 0 },
      },
    });
    expectNoConfigLeak(detail, ["新建直播", "新建电台", "目标更新直播", "目标更新电台"]);

    const targetExport = await exportSourceConfig(target.env);
    for (const item of pkg.items) {
      const targetItem = targetExport.items.find((candidate) => candidate.name === item.name);
      expect(targetItem).toBeTruthy();
      expect(targetItem!.content).toBe(item.content);
      expect(targetItem!.contentSha256).toBe(item.contentSha256);
    }

    const secondResponse = await callWorker(target.env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: pkg, confirm: true },
    });
    expect(secondResponse.status).toBe(200);
    const secondResult = await jsonOf<SourceConfigPreviewResult>(secondResponse);
    expect(secondResult.summary).toEqual({
      total: 4,
      create: 0,
      update: 0,
      unchanged: 4,
      conflict: 0,
    });
    expect(
      (
        target.db
          .prepare("SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?")
          .get(oldRadio.sourceId) as { count: number }
      ).count,
    ).toBe(2);
    expect(
      (
        target.db
          .prepare("SELECT COUNT(*) AS count FROM source_versions WHERE source_id = ?")
          .get(oldLive.sourceId) as { count: number }
      ).count,
    ).toBe(2);
    const allAudits = target.db
      .prepare("SELECT detail FROM audit_log WHERE action = 'source_config.import' ORDER BY created_at ASC, rowid ASC")
      .all() as Array<{ detail: string }>;
    expect(allAudits).toHaveLength(2);
    expect(JSON.parse(allAudits[1].detail)).toMatchObject({
      summary: { total: 4, create: 0, update: 0, unchanged: 4, conflict: 0 },
    });
  });

  it("keeps the old live version active when a live update fails and redacts the error", async () => {
    const source = openDatabase();
    await seedLiveSource(source.db, {
      id: "src_fail_live",
      name: "失败更新直播",
      content: LIVE_PACKAGE_UPDATE,
      inputKind: "text",
    });
    const pkg = await exportSourceConfig(source.env);

    const target = openDatabase();
    seedUser(target.db, "admin", "admin");
    await seedSession(target.db, "admin", "admin-token", "csrf-admin");
    const old = await seedLiveSource(target.db, {
      id: "src_existing_live_fail",
      name: "失败更新直播",
      content: LIVE_OLD,
      versionId: "ver_live_old_fail",
    });
    target.d1.failOnSql = "INSERT INTO source_channels";
    target.d1.failMessage =
      "simulated live failure https://upstream-secret.example/private.m3u?token=leak-secret Header: Bearer content-secret";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await callWorker(target.env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: pkg, confirm: true },
    });
    expect(response.status).toBe(500);
    const body = await jsonOf<{ error: { code: string; message: string } }>(response);
    expect(body.error.message).not.toContain("upstream-secret");
    expect(body.error.message).not.toContain("leak-secret");
    expect(body.error.message).not.toContain("content-secret");
    expect(consoleError).not.toHaveBeenCalled();

    const sourceRow = target.db
      .prepare("SELECT active_version_id, name, priority, enabled FROM sources WHERE id = ?")
      .get(old.sourceId) as { active_version_id: string; name: string; priority: number; enabled: number };
    expect(sourceRow).toEqual({
      active_version_id: old.versionId,
      name: "失败更新直播",
      priority: 100,
      enabled: 1,
    });
    expect(
      (
        target.db
          .prepare("SELECT COUNT(*) AS count FROM source_versions WHERE source_id = ?")
          .get(old.sourceId) as { count: number }
      ).count,
    ).toBe(1);
    expect(
      target.db
        .prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'source_config.import'")
        .get(),
    ).toEqual({ count: 0 });
  });

  it("keeps the old radio version active and cleans up a failed new version", async () => {
    const source = openDatabase();
    await seedRadioSource(source.db, {
      id: "rsrc_fail_source",
      name: "失败更新电台",
      inputKind: "text",
      versionSha256: "e".repeat(64),
      stations: [
        {
          sourceItemId: "station-new-fail",
          title: "新失败台",
          streams: [{ url: "https://new-fail.example/stream.m3u8" }],
        },
      ],
    });
    const pkg = await exportSourceConfig(source.env);

    const target = openDatabase();
    seedUser(target.db, "admin", "admin");
    await seedSession(target.db, "admin", "admin-token", "csrf-admin");
    const old = await seedRadioSource(target.db, {
      id: "rsrc_existing_radio_fail",
      name: "失败更新电台",
      inputKind: "text",
      versionId: "rv_radio_old_fail",
      versionSha256: "3".repeat(64),
      stations: [
        {
          sourceItemId: "station-old-fail",
          title: "旧稳定台",
          streams: [{ url: "https://old-stable.example/stream.mp3" }],
        },
      ],
    });
    target.d1.failOnSql = "UPDATE radio_sources";
    target.d1.failMessage =
      "simulated radio failure https://upstream-secret.example/private.m3u?token=leak-secret Authorization: Bearer header-secret";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await callWorker(target.env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: pkg, confirm: true },
    });
    expect(response.status).toBe(500);
    const body = await jsonOf<{ error: { code: string; message: string } }>(response);
    expect(body.error.message).not.toContain("upstream-secret");
    expect(body.error.message).not.toContain("leak-secret");
    expect(body.error.message).not.toContain("header-secret");
    expect(consoleError).not.toHaveBeenCalled();

    const sourceRow = target.db
      .prepare("SELECT active_version_id, name, priority, enabled, input_kind FROM radio_sources WHERE id = ?")
      .get(old.sourceId) as {
      active_version_id: string;
      name: string;
      priority: number;
      enabled: number;
      input_kind: string;
    };
    expect(sourceRow).toEqual({
      active_version_id: old.versionId,
      name: "失败更新电台",
      priority: 100,
      enabled: 1,
      input_kind: "text",
    });
    expect(
      (
        target.db
          .prepare("SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?")
          .get(old.sourceId) as { count: number }
      ).count,
    ).toBe(1);
    expect(
      target.db
        .prepare("SELECT title FROM radio_stations WHERE version_id = ?")
        .get(old.versionId) as { title: string },
    ).toEqual({ title: "旧稳定台" });
    expect(
      target.db
        .prepare("SELECT COUNT(*) AS count FROM radio_stations WHERE version_id = ?")
        .get(old.versionId),
    ).toEqual({ count: 1 });
    expect(
      target.db
        .prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'source_config.import'")
        .get(),
    ).toEqual({ count: 0 });
    const catalog = await getRadioCatalog(target.env);
    expect(catalog.stations.map((station) => station.title)).toEqual(["旧稳定台"]);
  });
});

describe("source config authorization, validation and leakage controls", () => {
  it("enforces admin, CSRF, method, origin and package validation rules", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    seedUser(db, "member", "user");
    await seedSession(db, "admin", "admin-token", "csrf-admin");
    await seedSession(db, "member", "member-token", "csrf-member");

    const unauthenticated = await callWorker(env, "/api/admin/source-config/export", { token: null });
    expect(unauthenticated.status).toBe(401);
    const nonAdmin = await callWorker(env, "/api/admin/source-config/export", { token: "member-token" });
    expect(nonAdmin.status).toBe(403);
    const nonAdminImport = await callWorker(env, "/api/admin/source-config/import", {
      method: "POST",
      token: "member-token",
      csrf: "csrf-member",
      body: { package: makePackage([]), confirm: true },
    });
    expect(nonAdminImport.status).toBe(403);

    const missingCsrf = await callWorker(env, "/api/admin/source-config/preview", {
      method: "POST",
      csrf: null,
      body: { package: makePackage([]) },
    });
    expect(missingCsrf.status).toBe(403);
    expect(await jsonOf<{ error: { code: string } }>(missingCsrf)).toMatchObject({
      error: { code: "csrf_failed" },
    });
    const badCsrf = await callWorker(env, "/api/admin/source-config/import", {
      method: "POST",
      csrf: "wrong",
      body: { package: makePackage([]), confirm: true },
    });
    expect(badCsrf.status).toBe(403);
    const crossOriginExport = await callWorker(env, "/api/admin/source-config/export", {
      origin: "https://evil.example",
    });
    expect(crossOriginExport.status).toBe(403);

    const postExport = await callWorker(env, "/api/admin/source-config/export", {
      method: "POST",
      body: {},
    });
    expect(postExport.status).toBe(405);
    const getPreview = await callWorker(env, "/api/admin/source-config/preview");
    expect(getPreview.status).toBe(405);
    const getImport = await callWorker(env, "/api/admin/source-config/import");
    expect(getImport.status).toBe(405);

    const liveContent = LIVE_PACKAGE_CREATE;
    const baseItem = await makeLiveItem({ name: "校验项", content: liveContent });
    const rawPackage = (items: unknown[], overrides: Record<string, unknown> = {}) => ({
      format: "mytv-source-config",
      version: 1,
      exportedAt: "2026-12-25T00:00:00.000Z",
      items,
      ...overrides,
    });
    const invalidPackages: unknown[] = [
      null,
      rawPackage([], { format: "wrong" }),
      rawPackage([], { version: 2 }),
      rawPackage([], { items: "not-array" }),
      rawPackage(Array.from({ length: 51 }, () => baseItem)),
      rawPackage([{ ...baseItem, name: "" }]),
      rawPackage([{ ...baseItem, name: "x".repeat(81) }]),
      rawPackage([{ ...baseItem, type: "vod" }]),
      rawPackage([{ ...baseItem, inputKind: "builtin" }]),
      rawPackage([{ ...baseItem, priority: -1 }]),
      rawPackage([{ ...baseItem, priority: 10_001 }]),
      rawPackage([{ ...baseItem, enabled: "yes" }]),
      rawPackage([{ ...baseItem, format: "json" }]),
      rawPackage([{ ...baseItem, counts: "bad" }]),
      rawPackage([{ ...baseItem, content: "" }]),
      rawPackage([{ ...baseItem, contentSha256: "0".repeat(64) }]),
      rawPackage([{ ...baseItem, inputKind: "url", remoteUrl: null }]),
      rawPackage([
        {
          ...baseItem,
          inputKind: "url",
          remoteUrl: "https://127.0.0.1/private.m3u?token=bad-secret",
        },
      ]),
      rawPackage([{ ...baseItem, inputKind: "text", remoteUrl: "https://remote-secret.example/a" }]),
    ];

    for (const invalid of invalidPackages) {
      const response = await callWorker(env, "/api/admin/source-config/preview", {
        method: "POST",
        body: { package: invalid },
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      const body = await jsonOf<{ error: { message: string } }>(response);
      expect(body.error.message).not.toContain("remote-secret.example");
      expect(body.error.message).not.toContain("bad-secret");
      expect(body.error.message).not.toContain("stream-secret");
    }

    const hugeContent = "x".repeat(950_000);
    const huge = makePackage(
      Array.from({ length: 5 }, (_, index) => ({
        ...baseItem,
        name: `超大-${index}`,
        content: hugeContent,
        contentSha256: "0".repeat(64),
      })),
    );
    const tooLarge = await callWorker(env, "/api/admin/source-config/preview", {
      method: "POST",
      body: { package: huge },
    });
    expect(tooLarge.status).toBe(413);

    const missingConfirm = await callWorker(env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: makePackage([]) },
    });
    expect(missingConfirm.status).toBe(400);
    const falseConfirm = await callWorker(env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: makePackage([]), confirm: false },
    });
    expect(falseConfirm.status).toBe(400);
    const missingPackage = await callWorker(env, "/api/admin/source-config/preview", {
      method: "POST",
      body: {},
    });
    expect(missingPackage.status).toBe(400);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM audit_log").get() as { count: number }).count,
    ).toBe(0);
  });

  it("never leaks URLs, headers, content or URL-shaped names in preview/import responses", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    await seedSession(db, "admin", "admin-token", "csrf-admin");
    const secretName = "https://hidden-name.example/secret-source";
    await seedLiveSource(db, {
      id: "src_secret_target",
      name: secretName,
      content: LIVE_OLD,
      inputKind: "text",
    });
    const item = await makeLiveItem({
      name: secretName,
      content: LIVE_PACKAGE_CREATE,
      inputKind: "url",
      remoteUrl: "https://remote-secret.example/list.m3u?token=remote-token-987",
    });
    const pkg = makePackage([item]);

    const previewResponse = await callWorker(env, "/api/admin/source-config/preview", {
      method: "POST",
      body: { package: pkg },
    });
    expect(previewResponse.status).toBe(200);
    const preview = await jsonOf<SourceConfigPreviewResult>(previewResponse);
    expect(preview.items[0].name).toBe("[地址已隐藏]");
    expect(preview.items[0].remoteUrlIncluded).toBe(true);
    expect(preview.items[0].existing?.name).toBe("[地址已隐藏]");
    expectNoConfigLeak(preview, ["hidden-name.example", "secret-source"]);

    const importResponse = await callWorker(env, "/api/admin/source-config/import", {
      method: "POST",
      body: { package: pkg, confirm: true },
    });
    expect(importResponse.status).toBe(200);
    const imported = await jsonOf<SourceConfigPreviewResult>(importResponse);
    expect(imported.summary).toMatchObject({ total: 1, update: 1 });
    expectNoConfigLeak(imported, ["hidden-name.example", "secret-source"]);

    const storedContent = db
      .prepare("SELECT content FROM source_contents WHERE version_id = (SELECT active_version_id FROM sources WHERE id = 'src_secret_target')")
      .get() as { content: string };
    expect(storedContent.content).toContain("stream-secret.example");
    const audit = db
      .prepare("SELECT detail FROM audit_log WHERE action = 'source_config.import'")
      .get() as { detail: string };
    expectNoConfigLeak(JSON.parse(audit.detail), ["hidden-name.example", "secret-source"]);
  });
});

describe("source config sync type filter and builtin protection", () => {
  it("filters export by type and refuses to overwrite builtin sources", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    await seedSession(db, "admin", "admin-token", "csrf-admin");

    await seedLiveSource(db, {
      id: "src_live_filter",
      name: "普通直播",
      content: LIVE_SHARED,
      inputKind: "text",
    });
    await seedLiveSource(db, {
      id: "src_default",
      name: "精选直播源",
      content: LIVE_SHARED,
      inputKind: "builtin",
      isDefault: true,
    });
    await seedRadioSource(db, {
      id: "rsrc_radio_filter",
      name: "普通电台",
      inputKind: "text",
      stations: [{
        sourceItemId: "radio-filter",
        title: "过滤电台",
        streams: [{ url: "https://radio-filter.example/live.m3u8" }],
      }],
    });
    await seedRadioSource(db, {
      id: "builtin:radio-browser:0.14.0",
      name: "首轮抽样电台",
      inputKind: "builtin",
      stations: [{
        sourceItemId: "builtin-filter",
        title: "内置电台",
        streams: [{ url: "https://builtin-filter.example/live.m3u8" }],
      }],
    });

    const radioOnly = await exportSourceConfig(env, "radio");
    expect(radioOnly.items.map((item) => item.type)).toEqual(["radio"]);
    expect(radioOnly.items.map((item) => item.name)).toEqual(["普通电台"]);

    const liveOnly = await exportSourceConfig(env, "live");
    expect(liveOnly.items.map((item) => item.type)).toEqual(["live"]);
    expect(liveOnly.items.map((item) => item.name)).toEqual(["普通直播"]);

    const routeResponse = await callWorker(env, "/api/admin/source-config/export?type=radio");
    expect(routeResponse.status).toBe(200);
    const routePack = await jsonOf<SourceConfigPackage>(routeResponse);
    expect(routePack.items).toHaveLength(1);
    expect(routePack.items[0].type).toBe("radio");
    expect(routePack.items[0].name).toBe("普通电台");

    const builtinPackage = makePackage([
      await makeRadioItem({
        name: "首轮抽样电台",
        content: RADIO_OLD,
      }),
      await makeLiveItem({
        name: "精选直播源",
        content: LIVE_PACKAGE_UPDATE,
        inputKind: "text",
      }),
    ]);
    const preview = await previewSourceConfigImport(env, builtinPackage);
    expect(preview.summary).toMatchObject({ conflict: 2, create: 0, update: 0 });
    expect(preview.items[0]).toMatchObject({
      action: "conflict",
      reason: "existing_builtin_source",
      existing: {
        id: "builtin:radio-browser:0.14.0",
        builtin: true,
      },
    });
    expect(preview.items[1]).toMatchObject({
      action: "conflict",
      reason: "existing_builtin_source",
      existing: { id: "src_default", builtin: true },
    });

    const beforeRadioVersions = (
      db.prepare("SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?")
        .get("builtin:radio-browser:0.14.0") as { count: number }
    ).count;
    const beforeLiveVersions = (
      db.prepare("SELECT COUNT(*) AS count FROM source_versions WHERE source_id = ?")
        .get("src_default") as { count: number }
    ).count;
    const imported = await importSourceConfig(env, builtinPackage, { actorId: "admin" });
    expect(imported.summary).toMatchObject({ conflict: 2, create: 0, update: 0 });
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?")
        .get("builtin:radio-browser:0.14.0") as { count: number }).count,
    ).toBe(beforeRadioVersions);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM source_versions WHERE source_id = ?")
        .get("src_default") as { count: number }).count,
    ).toBe(beforeLiveVersions);
  });
});
