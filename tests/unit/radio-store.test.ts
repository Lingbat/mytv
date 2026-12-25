import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import {
  getRadioCatalog,
  RADIO_PLAYBACK_VERSION_PREFIX,
  resolveRadioPlayback,
  stableRadioStationId,
  stableRadioStreamId,
} from "../../src/worker/lib/radio-store";
import { radioRoutes } from "../../src/worker/routes/radio";

class SqliteD1 {
  constructor(readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        return row ? (row as unknown as T) : null;
      },
      all: async <T>() => ({
        results: this.database.prepare(sql).all(...(args as never[])) as T[],
        success: true,
        meta: { changes: 0, last_row_id: 0 },
      }),
      run: async () => {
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
}

interface SourceSeed {
  id: string;
  name?: string;
  enabled?: number;
  priority?: number;
  remoteUrl?: string | null;
}

interface StreamSeed {
  lineIndex: number;
  url: string;
  headers?: Record<string, unknown>;
  rawHeadersJson?: string;
  codec?: string;
  bitrateKbps?: number | null;
  protocol?: "hls" | "progressive" | "unknown";
  enabled?: number;
  streamId?: string;
}

interface StationSeed {
  sourceItemId: string;
  channelIndex: number;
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
  isLive?: number;
  streams: StreamSeed[];
}

const openDatabases: DatabaseSync[] = [];

function openDatabase(): { db: DatabaseSync; env: Env } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0002_sync", "0013_radio"]) {
    db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  }
  openDatabases.push(db);
  return {
    db,
    env: { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env,
  };
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close();
});

function insertSource(db: DatabaseSync, source: SourceSeed): void {
  db.prepare(
    `INSERT INTO radio_sources
       (id, name, adapter, input_kind, remote_url, enabled, priority,
        active_version_id, created_by, created_at, updated_at, last_status, last_error)
     VALUES (?, ?, 'builtin', 'builtin', ?, ?, ?, NULL, NULL, 1000, 1000, 'untested', NULL)`,
  ).run(
    source.id,
    source.name ?? source.id,
    source.remoteUrl ?? null,
    source.enabled ?? 1,
    source.priority ?? 100,
  );
}

function seedVersion(
  db: DatabaseSync,
  sourceId: string,
  versionId: string,
  stations: StationSeed[],
  createdAt = 1000,
): void {
  const streamCount = stations.reduce((sum, station) => sum + station.streams.length, 0);
  db.prepare(
    `INSERT INTO radio_versions
       (id, source_id, format, sha256, station_count, stream_count, created_at, created_by)
     VALUES (?, ?, 'json', ?, ?, ?, ?, NULL)`,
  ).run(versionId, sourceId, "a".repeat(64), stations.length, streamCount, createdAt);

  for (const station of stations) {
    const stationId = stableRadioStationId(sourceId, station.sourceItemId);
    db.prepare(
      `INSERT INTO radio_stations
         (version_id, station_id, source_item_id, channel_index, title,
          country_code, country_name, region, city, languages_json, genres_json,
          frequency, homepage, artwork, description, is_live)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      versionId,
      stationId,
      station.sourceItemId,
      station.channelIndex,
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
      station.isLive ?? 1,
    );

    for (const stream of station.streams) {
      const streamId = stream.streamId ?? stableRadioStreamId(stationId, stream.url);
      db.prepare(
        `INSERT INTO radio_streams
           (version_id, station_id, stream_id, line_index, url, headers_json,
            codec, bitrate_kbps, protocol, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        versionId,
        stationId,
        streamId,
        stream.lineIndex,
        stream.url,
        stream.rawHeadersJson ?? JSON.stringify(stream.headers ?? {}),
        stream.codec ?? "",
        stream.bitrateKbps ?? null,
        stream.protocol ?? "unknown",
        stream.enabled ?? 1,
      );
    }
  }
}

function activateVersion(db: DatabaseSync, sourceId: string, versionId: string | null): void {
  db.prepare(
    "UPDATE radio_sources SET active_version_id = ?, updated_at = updated_at + 1 WHERE id = ?",
  ).run(versionId, sourceId);
}

describe("stable radio identifiers", () => {
  it("derives deterministic prefixed IDs from stable inputs", () => {
    const stationA = stableRadioStationId("builtin:radio", "station-1");
    const stationB = stableRadioStationId("builtin:radio", "station-2");
    const stationOtherSource = stableRadioStationId("builtin:other", "station-1");
    expect(stationA).toBe(stableRadioStationId("builtin:radio", "station-1"));
    expect(stationA).toMatch(/^rst_[0-9a-f]{32}$/);
    expect(new Set([stationA, stationB, stationOtherSource]).size).toBe(3);

    const normalizedA = stableRadioStreamId(
      stationA,
      "HTTPS://Example.COM:443/live/stream?x=1#fragment",
    );
    const normalizedB = stableRadioStreamId(
      stationA,
      "https://example.com/live/stream?x=1",
    );
    expect(normalizedA).toBe(normalizedB);
    expect(normalizedA).toMatch(/^str_[0-9a-f]{32}$/);
    expect(normalizedA).not.toContain("example.com");
    expect(stableRadioStreamId(stationA, "https://example.com/other")).not.toBe(normalizedA);
    expect(stableRadioStreamId(stationB, "https://example.com/live/stream?x=1")).not.toBe(normalizedA);
  });
});

describe("radio catalog", () => {
  it("reads only the active enabled snapshot and never exposes upstream config", async () => {
    const { db, env } = openDatabase();
    insertSource(db, {
      id: "src_a",
      name: "A 来源",
      enabled: 1,
      priority: 10,
      remoteUrl: "https://provider.example/list.m3u?token=provider-secret",
    });
    insertSource(db, { id: "src_b", name: "停用来源", enabled: 0, priority: 1 });

    const stationA1 = stableRadioStationId("src_a", "item-a1");
    const stationA2 = stableRadioStationId("src_a", "item-a2");
    const stationA3 = stableRadioStationId("src_a", "item-a3");
    const v1Stream1Url = "https://stream.example/a.m3u8#fragment";
    const v1Stream1 = stableRadioStreamId(stationA1, v1Stream1Url);

    seedVersion(db, "src_a", "v1", [
      {
        sourceItemId: "item-a1",
        channelIndex: 0,
        title: "新闻台",
        countryCode: "CN",
        countryName: "中国",
        region: "北京",
        city: "北京",
        languages: ["zh", "en", "zh"],
        genres: ["news", "talk"],
        frequency: "FM 97.4",
        homepage: "https://public.example/news",
        artwork: "https://public.example/news.png",
        description: "新闻与交通",
        streams: [
          {
            lineIndex: 0,
            url: v1Stream1Url,
            headers: {
              "User-Agent": "MyTVRadio",
              Referer: "https://secret.example/private-page",
              Cookie: "sid=verysecret",
              "X-Forwarded-For": "203.0.113.9",
            },
            codec: "AAC",
            bitrateKbps: 128,
            protocol: "hls",
            enabled: 1,
          },
          {
            lineIndex: 1,
            url: "https://stream.example/a-alt.mp3",
            codec: "MP3",
            bitrateKbps: 64,
            protocol: "progressive",
            enabled: 0,
          },
        ],
      },
      {
        sourceItemId: "item-a2",
        channelIndex: 1,
        title: "全禁用线路台",
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/disabled-only.mp3",
            protocol: "progressive",
            enabled: 0,
          },
        ],
      },
      {
        sourceItemId: "item-a3",
        channelIndex: 2,
        title: "音乐台",
        countryCode: "US",
        countryName: "美国",
        region: "NY",
        city: "New York",
        languages: ["zh"],
        genres: ["music"],
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/c.mp3",
            codec: "MP3",
            bitrateKbps: null,
            protocol: "progressive",
            enabled: 1,
          },
        ],
      },
    ], 1000);
    seedVersion(db, "src_b", "vb1", [
      {
        sourceItemId: "hidden",
        channelIndex: 0,
        title: "隐藏台",
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/hidden.mp3",
            protocol: "progressive",
            enabled: 1,
          },
        ],
      },
    ], 500);
    activateVersion(db, "src_a", "v1");

    const catalog = await getRadioCatalog(env);
    expect(catalog.stations.map((station) => station.id)).toEqual([stationA1, stationA3]);
    expect(catalog.stations.find((station) => station.id === stationA2)).toBeUndefined();
    expect(catalog.stations[0]).toEqual({
      id: stationA1,
      type: "radio",
      title: "新闻台",
      sourceId: "src_a",
      sourceItemId: "item-a1",
      isLive: true,
      countryCode: "CN",
      countryName: "中国",
      region: "北京",
      city: "北京",
      languages: ["zh", "en"],
      genres: ["news", "talk"],
      frequency: "FM 97.4",
      homepage: "https://public.example/news",
      artwork: `/api/radio/art/${stationA1}`,
      description: "新闻与交通",
      capabilities: {
        seekable: false,
        hasLyrics: false,
        hasQualityOptions: false,
        hasAlternativeStreams: false,
      },
      streams: [{
        id: v1Stream1,
        codec: "aac",
        bitrateKbps: 128,
        protocol: "hls",
        hls: true,
      }],
    });
    expect(catalog.stations[1].streams[0]).toMatchObject({
      codec: "mp3",
      bitrateKbps: null,
      protocol: "progressive",
      hls: false,
    });
    expect(catalog.facets).toEqual({
      countries: ["中国", "美国"],
      languages: ["en", "zh"],
      genres: ["music", "news", "talk"],
    });
    expect(Number.isNaN(Date.parse(catalog.generatedAt))).toBe(false);

    const publicJson = JSON.stringify(catalog);
    expect(publicJson).not.toContain("stream.example");
    expect(publicJson).not.toContain("secret.example");
    expect(publicJson).not.toContain("provider.example");
    expect(publicJson).not.toContain("sid=verysecret");
    expect(publicJson).not.toMatch(/"url"\s*:/);
    expect(publicJson).not.toMatch(/"headers"\s*:/);

    // Switching the active pointer changes public reads immediately while the
    // old immutable snapshot remains intact and unmodified.
    seedVersion(db, "src_a", "v2", [
      {
        sourceItemId: "item-a1",
        channelIndex: 0,
        title: "新闻台新版",
        countryCode: "CN",
        countryName: "中国",
        languages: ["zh"],
        genres: ["news"],
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/a.m3u8",
            headers: { Referer: "https://secret.example/v2" },
            codec: "AAC",
            bitrateKbps: 128,
            protocol: "hls",
            enabled: 1,
          },
          {
            lineIndex: 1,
            url: "https://stream.example/a2.mp3",
            codec: "MP3",
            bitrateKbps: 96,
            protocol: "progressive",
            enabled: 1,
          },
        ],
      },
    ], 2000);
    activateVersion(db, "src_a", "v2");

    const switched = await getRadioCatalog(env);
    expect(switched.stations).toHaveLength(1);
    expect(switched.stations[0].id).toBe(stationA1);
    expect(switched.stations[0].title).toBe("新闻台新版");
    expect(switched.stations[0].streams.map((stream) => stream.id)).toEqual([
      v1Stream1,
      stableRadioStreamId(stationA1, "https://stream.example/a2.mp3"),
    ]);
    expect(switched.stations[0].capabilities.hasAlternativeStreams).toBe(true);
    expect(switched.stations.some((station) => station.id === stationA3)).toBe(false);
    expect(JSON.stringify(switched)).not.toContain("stream.example");
    expect(
      db.prepare(
        "SELECT title FROM radio_stations WHERE version_id = 'v1' AND station_id = ?",
      ).get(stationA1),
    ).toEqual({ title: "新闻台" });

    db.prepare("UPDATE radio_sources SET enabled = 0, updated_at = updated_at + 1 WHERE id = 'src_a'").run();
    const empty = await getRadioCatalog(env);
    expect(empty.stations).toEqual([]);
    expect(empty.facets).toEqual({ countries: [], languages: [], genres: [] });
  });
});

describe("radio playback resolution", () => {
  it("rechecks source, active snapshot, ownership, stream enablement and resource safety", async () => {
    const { db, env } = openDatabase();
    insertSource(db, { id: "src_a", enabled: 1, priority: 10 });
    const station1 = stableRadioStationId("src_a", "station-1");
    const station2 = stableRadioStationId("src_a", "station-2");
    const stream1 = stableRadioStreamId(station1, "https://Stream.Example:443/live.m3u8#fragment");
    const disabledStream = stableRadioStreamId(station1, "https://stream.example/backup.mp3");
    const otherStationStream = stableRadioStreamId(station2, "https://stream.example/two.mp3");

    seedVersion(db, "src_a", "v1", [
      {
        sourceItemId: "station-1",
        channelIndex: 3,
        title: "主台",
        streams: [
          {
            lineIndex: 0,
            url: "https://Stream.Example:443/live.m3u8#fragment",
            headers: {
              "User-Agent": "RadioUA",
              Referer: "https://ref.example/page",
              Cookie: "private=1",
              Authorization: "Bearer private",
              Accept: "*/*",
            },
            codec: "AAC",
            bitrateKbps: 128,
            protocol: "hls",
            enabled: 1,
          },
          {
            lineIndex: 1,
            url: "https://stream.example/backup.mp3",
            codec: "MP3",
            bitrateKbps: 64,
            protocol: "progressive",
            enabled: 0,
          },
        ],
      },
      {
        sourceItemId: "station-2",
        channelIndex: 0,
        title: "备用台",
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/two.mp3",
            codec: "MP3",
            bitrateKbps: 96,
            protocol: "progressive",
            enabled: 1,
          },
        ],
      },
    ]);
    activateVersion(db, "src_a", "v1");

    await expect(resolveRadioPlayback(env, station1, stream1)).resolves.toEqual({
      versionId: `${RADIO_PLAYBACK_VERSION_PREFIX}v1`,
      channelIndex: 3,
      lineIndex: 0,
      lineCount: 2,
      resource: {
        url: "https://stream.example/live.m3u8",
        headers: {
          "user-agent": "RadioUA",
          referer: "https://ref.example/page",
          accept: "*/*",
        },
        kind: "hls",
      },
      streamId: stream1,
    });

    await expect(resolveRadioPlayback(env, station1, disabledStream)).rejects.toMatchObject({
      status: 409,
      code: "radio_stream_disabled",
    });
    await expect(resolveRadioPlayback(env, station1, otherStationStream)).rejects.toMatchObject({
      status: 404,
      code: "radio_stream_not_found",
    });
    await expect(resolveRadioPlayback(env, stableRadioStationId("src_a", "missing"), stream1))
      .rejects.toMatchObject({ status: 404, code: "radio_station_not_found" });
    await expect(resolveRadioPlayback(env, station1, stableRadioStreamId(station1, "https://stream.example/none")))
      .rejects.toMatchObject({ status: 404, code: "radio_stream_not_found" });

    db.prepare("UPDATE radio_sources SET enabled = 0, updated_at = updated_at + 1 WHERE id = 'src_a'").run();
    await expect(resolveRadioPlayback(env, station1, stream1)).rejects.toMatchObject({
      status: 409,
      code: "radio_source_disabled",
    });
    db.prepare("UPDATE radio_sources SET enabled = 1, updated_at = updated_at + 1 WHERE id = 'src_a'").run();

    activateVersion(db, "src_a", null);
    await expect(resolveRadioPlayback(env, station1, stream1)).rejects.toMatchObject({
      status: 409,
      code: "radio_version_unavailable",
    });
    activateVersion(db, "src_a", "missing-version");
    await expect(resolveRadioPlayback(env, station1, stream1)).rejects.toMatchObject({
      status: 409,
      code: "radio_version_unavailable",
    });
    activateVersion(db, "src_a", "v1");

    const v2Stream = stableRadioStreamId(station1, "https://stream.example/v2.mp3");
    seedVersion(db, "src_a", "v2", [
      {
        sourceItemId: "station-1",
        channelIndex: 1,
        title: "主台 v2",
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/v2.mp3",
            codec: "MP3",
            bitrateKbps: 96,
            protocol: "progressive",
            enabled: 1,
          },
        ],
      },
    ], 2000);
    activateVersion(db, "src_a", "v2");

    await expect(resolveRadioPlayback(env, station1, stream1)).rejects.toMatchObject({
      status: 404,
      code: "radio_stream_not_found",
    });
    await expect(resolveRadioPlayback(env, station1, v2Stream)).resolves.toMatchObject({
      versionId: "radio:v2",
      channelIndex: 1,
      lineIndex: 0,
      lineCount: 1,
      streamId: v2Stream,
    });

    const badUrl = "file:///etc/passwd";
    const badUrlStream = stableRadioStreamId(station1, badUrl);
    const badHeadersStream = stableRadioStreamId(station1, "https://stream.example/bad-headers.mp3");
    seedVersion(db, "src_a", "v3", [
      {
        sourceItemId: "station-1",
        channelIndex: 0,
        title: "坏配置台",
        streams: [
          {
            lineIndex: 0,
            url: badUrl,
            protocol: "unknown",
            enabled: 1,
          },
          {
            lineIndex: 1,
            url: "https://stream.example/bad-headers.mp3",
            rawHeadersJson: "not-json",
            protocol: "progressive",
            enabled: 1,
          },
        ],
      },
    ], 3000);
    activateVersion(db, "src_a", "v3");
    await expect(resolveRadioPlayback(env, station1, badUrlStream)).rejects.toMatchObject({
      status: 409,
      code: "radio_stream_unavailable",
    });
    await expect(resolveRadioPlayback(env, station1, badHeadersStream)).rejects.toMatchObject({
      status: 409,
      code: "radio_stream_unavailable",
    });
  });
});

describe("radio snapshot immutability and health", () => {
  it("blocks in-place snapshot updates and keeps untested/failed health non-successful", () => {
    const { db } = openDatabase();
    db.exec(readFileSync("migrations/0013_radio.sql", "utf8"));
    insertSource(db, { id: "src_a", enabled: 1 });
    const stationId = stableRadioStationId("src_a", "station-1");
    seedVersion(db, "src_a", "v1", [
      {
        sourceItemId: "station-1",
        channelIndex: 0,
        title: "台",
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/a.mp3",
            protocol: "progressive",
            enabled: 1,
          },
        ],
      },
    ]);
    activateVersion(db, "src_a", "v1");
    const streamId = stableRadioStreamId(stationId, "https://stream.example/a.mp3");

    expect(() => db.prepare("UPDATE radio_versions SET station_count = 9 WHERE id = 'v1'").run())
      .toThrow(/immutable/);
    expect(() => db.prepare("UPDATE radio_stations SET title = 'changed' WHERE version_id = 'v1'").run())
      .toThrow(/immutable/);
    expect(() => db.prepare("UPDATE radio_streams SET url = 'https://changed.example' WHERE version_id = 'v1'").run())
      .toThrow(/immutable/);

    db.prepare(
      `INSERT INTO radio_health (stream_id, station_id, updated_at)
       VALUES (?, ?, 100)`,
    ).run(streamId, stationId);
    expect(
      db.prepare("SELECT status, checked_at, consecutive_failures FROM radio_health WHERE stream_id = ?")
        .get(streamId),
    ).toEqual({ status: "untested", checked_at: null, consecutive_failures: 0 });

    db.prepare(
      `UPDATE radio_health
       SET status = 'failed', checked_at = 200, consecutive_failures = 2, updated_at = 200
       WHERE stream_id = ?`,
    ).run(streamId);
    expect(
      db.prepare("SELECT status, checked_at, consecutive_failures FROM radio_health WHERE stream_id = ?")
        .get(streamId),
    ).toEqual({ status: "failed", checked_at: 200, consecutive_failures: 2 });

    expect(() => db.prepare(
      `INSERT INTO radio_health (stream_id, station_id, status, checked_at, updated_at)
       VALUES ('s_ok', ?, 'ok', NULL, 1)`,
    ).run(stationId)).toThrow();
    expect(() => db.prepare(
      `INSERT INTO radio_health (stream_id, station_id, status, checked_at, updated_at)
       VALUES ('s_bad', ?, 'healthy', 1, 1)`,
    ).run(stationId)).toThrow();
  });
});

describe("radio route", () => {
  it("handles only the authenticated GET catalog route and never leaks upstream config", async () => {
    const { db, env } = openDatabase();
    insertSource(db, {
      id: "src_a",
      name: "来源",
      enabled: 1,
      remoteUrl: "https://provider.example/secret-list.m3u",
    });
    const stationId = stableRadioStationId("src_a", "station-1");
    seedVersion(db, "src_a", "v1", [
      {
        sourceItemId: "station-1",
        channelIndex: 0,
        title: "测试台",
        streams: [
          {
            lineIndex: 0,
            url: "https://stream.example/secret.m3u8",
            headers: { Referer: "https://ref.example/secret" },
            codec: "AAC",
            bitrateKbps: 128,
            protocol: "hls",
            enabled: 1,
          },
        ],
      },
    ]);
    activateVersion(db, "src_a", "v1");

    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES ('u1', 'u1', 'hash', 'user', 0, 0, 0)`,
    ).run();
    const token = "radio-session-token";
    db.prepare(
      `INSERT INTO sessions
         (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
       VALUES (?, 'u1', 'csrf', 0, ?, NULL, NULL)`,
    ).run(await sha256Hex(token), Date.now() + 60_000);

    const request = (path = "/api/radio/catalog", cookie?: string) =>
      new Request(`https://mytv.test${path}`, {
        method: "GET",
        headers: cookie ? { cookie } : undefined,
      });

    expect(await radioRoutes(request("/api/radio/other"), env, "/api/radio/other")).toBeNull();

    const post = new Request("https://mytv.test/api/radio/catalog", {
      method: "POST",
      headers: { cookie: `mytv_session=${token}` },
    });
    await expect(radioRoutes(post, env, "/api/radio/catalog")).rejects.toMatchObject({ status: 405 });
    await expect(radioRoutes(request(), env, "/api/radio/catalog"))
      .rejects.toMatchObject({ status: 401 });

    const response = await radioRoutes(
      request("/api/radio/catalog", `mytv_session=${token}`),
      env,
      "/api/radio/catalog",
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    const body = await response!.json() as Awaited<ReturnType<typeof getRadioCatalog>>;
    // The production route seeds the six 0.14.0 built-ins plus 15 verified music stations.
    expect(body.stations).toHaveLength(22);
    const listed = body.stations.find((station) => station.id === stationId);
    expect(listed).toBeTruthy();
    expect(listed!.streams[0]).toMatchObject({
      protocol: "hls",
      hls: true,
      codec: "aac",
      bitrateKbps: 128,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("stream.example");
    expect(serialized).not.toContain("provider.example");
    expect(serialized).not.toContain("ref.example");
    expect(serialized).not.toMatch(/"url"\s*:/);
    expect(serialized).not.toMatch(/"headers"\s*:/);
  });
});
