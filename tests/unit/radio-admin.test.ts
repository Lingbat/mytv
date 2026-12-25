import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { parseRadioPlaylist } from "../../src/worker/lib/radio-playlist";
import {
  importRadioSource,
  listRadioAdminSources,
  previewRadioInput,
  refreshRadioSource,
  toggleRadioSource,
} from "../../src/worker/lib/radio-admin-store";
import {
  getRadioCatalog,
  stableRadioStationId,
  stableRadioStreamId,
} from "../../src/worker/lib/radio-store";
import { radioAdminRoutes } from "../../src/worker/routes/radio-admin";

class SqliteD1 {
  failOnSql: string | null = null;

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
      throw new Error(
        "simulated write failure for https://upstream.example/private/list.m3u?token=leak-me",
      );
    }
  }
}

const openDatabases: DatabaseSync[] = [];

function openDatabase(): { db: DatabaseSync; d1: SqliteD1; env: Env } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0013_radio"]) {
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

function makeRequest(
  path: string,
  options: {
    method?: string;
    token?: string | null;
    csrf?: string | null;
    body?: unknown;
  } = {},
): Request {
  const method = options.method ?? "GET";
  const headers = new Headers();
  if (options.token !== null) headers.set("cookie", `mytv_session=${options.token ?? "admin-token"}`);
  if (method !== "GET" && options.csrf !== null) {
    headers.set("x-csrf-token", options.csrf ?? "csrf-admin");
  }
  if (options.body !== undefined) headers.set("content-type", "application/json");
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function callRoute(
  env: Env,
  path: string,
  options: {
    method?: string;
    token?: string | null;
    csrf?: string | null;
    body?: unknown;
  } = {},
): Promise<Response> {
  const response = await radioAdminRoutes(makeRequest(path, options), env, path);
  if (!response) throw new Error(`route not matched: ${path}`);
  return response;
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function expectHttpError(
  action: () => unknown,
  status: number,
  code: string,
): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ status, code });
}

const M3U_WITH_GROUPS = [
  "#EXTM3U",
  '#EXTINF:-1 tvg-id="station-news" tvg-logo="https://logo.example/news.png" group-title="新闻",新闻台',
  "#EXTVLCOPT:http-user-agent=RadioAdminTest/1.0",
  "#EXTVLCOPT:http-referrer=https://ref.example/radio",
  "https://stream.example/news.m3u8?token=top-secret",
  '#EXTINF:-1 tvg-id="station-news" group-title="新闻",新闻台',
  "https://stream.example/news-backup.mp3?token=backup-secret",
  '#EXTINF:-1 tvg-id="station-news" group-title="新闻",新闻台',
  "https://stream.example/news.m3u8?token=top-secret",
].join("\n");

function radioM3u(title: string, url: string, tvgId = "station-1"): string {
  return [
    "#EXTM3U",
    `#EXTINF:-1 tvg-id="${tvgId}" group-title="新闻",${title}`,
    url,
  ].join("\n");
}

function stubFetchSequence(texts: string[]): ReturnType<typeof vi.fn> {
  const queue = [...texts];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.startsWith("https://93.184.216.34/")) {
      throw new Error(`unexpected fetch target: ${url}`);
    }
    const text = queue.shift();
    if (text === undefined) throw new Error("unexpected extra fetch");
    return new Response(text, {
      status: 200,
      headers: { "content-type": "audio/x-mpegurl; charset=utf-8" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("radio playlist parser", () => {
  it("parses extended M3U metadata, headers, same-tvg-id multi-streams and exact dedupe", () => {
    const parsed = parseRadioPlaylist(M3U_WITH_GROUPS);
    expect(parsed.format).toBe("m3u");
    expect(parsed.streamCount).toBe(2);
    expect(parsed.duplicateCount).toBe(1);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.stations).toHaveLength(1);
    expect(parsed.stations[0]).toMatchObject({
      sourceItemId: "station-news",
      title: "新闻台",
      groupName: "新闻",
      artwork: "https://logo.example/news.png",
    });
    expect(parsed.stations[0].streams).toHaveLength(2);
    expect(parsed.stations[0].streams[0]).toMatchObject({
      url: "https://stream.example/news.m3u8?token=top-secret",
      headers: {
        "user-agent": "RadioAdminTest/1.0",
        referer: "https://ref.example/radio",
      },
      protocol: "hls",
    });
    expect(parsed.stations[0].streams[1]).toMatchObject({
      url: "https://stream.example/news-backup.mp3?token=backup-secret",
      headers: {},
      protocol: "progressive",
    });
  });

  it("parses TXT Name,URL, URL,Name and standalone URL, with stable auto IDs", () => {
    const text = [
      "音乐台,https://radio.example/music.mp3",
      "https://radio.example/news.m3u8,新闻台",
      "https://radio.example/solo",
      "https://radio.example/music.mp3",
    ].join("\n");
    const first = parseRadioPlaylist(text, { nameHint: "我的电台" });
    expect(first.format).toBe("txt");
    expect(first.stations.map((station) => station.title)).toEqual([
      "音乐台",
      "新闻台",
      "我的电台",
    ]);
    expect(first.stations.map((station) => station.streams[0].protocol)).toEqual([
      "progressive",
      "hls",
      "unknown",
    ]);
    expect(first.streamCount).toBe(3);
    expect(first.duplicateCount).toBe(1);
    expect(first.warnings).toEqual([]);
    expect(new Set(first.stations.map((station) => station.sourceItemId)).size).toBe(3);

    const second = parseRadioPlaylist(text, { nameHint: "我的电台" });
    expect(second.stations.map((station) => station.sourceItemId)).toEqual(
      first.stations.map((station) => station.sourceItemId),
    );
  });

  it("does not merge stations by name when tvg-id is absent", () => {
    const text = [
      "#EXTM3U",
      "#EXTINF:-1,同名台",
      "https://same.example/one",
      "#EXTINF:-1,同名台",
      "https://same.example/two",
    ].join("\n");
    const parsed = parseRadioPlaylist(text);
    expect(parsed.stations).toHaveLength(2);
    expect(parsed.streamCount).toBe(2);
    expect(parsed.duplicateCount).toBe(0);
    expect(parsed.stations[0].title).toBe("同名台");
    expect(parsed.stations[1].title).toBe("同名台");
    expect(parsed.stations[0].sourceItemId).not.toBe(parsed.stations[1].sourceItemId);

    const repeated = parseRadioPlaylist(text);
    expect(repeated.stations.map((station) => station.sourceItemId)).toEqual(
      parsed.stations.map((station) => station.sourceItemId),
    );
  });

  it("rejects credentials, private addresses and non-HTTP protocols", () => {
    expectHttpError(
      () => parseRadioPlaylist("#EXTM3U\n#EXTINF:-1,Bad\nhttp://127.0.0.1/live"),
      400,
      "unsafe_source_url",
    );
    expectHttpError(
      () => parseRadioPlaylist("Bad,https://user:pass@radio.example/live"),
      400,
      "unsafe_source_url",
    );
    expectHttpError(
      () => parseRadioPlaylist("Bad,ftp://radio.example/live"),
      400,
      "unsafe_source_url",
    );
    expectHttpError(
      () => parseRadioPlaylist("Bad,javascript:alert(1)"),
      400,
      "unsafe_source_url",
    );
  });

  it("enforces the 1 MiB, 2000-station and 5000-stream limits", () => {
    expectHttpError(
      () => parseRadioPlaylist(`#EXTM3U\n${"x".repeat(1024 * 1024)}`),
      413,
      "playlist_too_large",
    );

    const manyStations = ["#EXTM3U"];
    for (let index = 0; index < 2001; index += 1) {
      manyStations.push(`#EXTINF:-1,Station ${index}`, `https://stations.example/${index}`);
    }
    expectHttpError(
      () => parseRadioPlaylist(manyStations.join("\n")),
      422,
      "too_many_radio_stations",
    );

    const manyStreams = ["#EXTM3U"];
    for (let index = 0; index < 5001; index += 1) {
      manyStreams.push(
        '#EXTINF:-1 tvg-id="same-station",Same Station',
        `https://streams.example/${index}`,
      );
    }
    expectHttpError(
      () => parseRadioPlaylist(manyStreams.join("\n")),
      422,
      "too_many_radio_streams",
    );
  });
});

describe("radio admin store", () => {
  it("previews text without network access and never exposes stream URLs or headers", async () => {
    const { env } = openDatabase();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const preview = await previewRadioInput(env, {
      inputKind: "text",
      name: "预览来源",
      text: M3U_WITH_GROUPS,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(preview).toMatchObject({
      format: "m3u",
      stationCount: 1,
      streamCount: 2,
      duplicateCount: 1,
      sample: [{ title: "新闻台", groupName: "新闻", streamCount: 2 }],
    });
    const serialized = JSON.stringify(preview);
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("stream.example");
    expect(serialized).not.toContain("token=");
    expect(serialized).not.toContain("logo.example");
    expect(serialized).not.toContain("RadioAdminTest");
  });

  it("imports atomically, keeps stable IDs, and makes the station visible in the catalog", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const source = await importRadioSource(env, {
      name: "测试电台来源",
      inputKind: "text",
      text: M3U_WITH_GROUPS,
      createdBy: "admin",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(source).toMatchObject({
      name: "测试电台来源",
      inputKind: "text",
      enabled: true,
      priority: 100,
      versionCount: 1,
      stationCount: 1,
      streamCount: 2,
      builtin: false,
      canRefresh: false,
      lastStatus: "ok",
    });
    expect(source).not.toHaveProperty("remoteUrl");
    expect(source.versionId).toMatch(/^rv_/);

    const sourceRow = db.prepare(
      "SELECT active_version_id, last_status, last_error FROM radio_sources WHERE id = ?",
    ).get(source.id) as { active_version_id: string; last_status: string; last_error: string | null };
    expect(sourceRow.active_version_id).toBe(source.versionId);
    expect(sourceRow.last_status).toBe("ok");
    expect(sourceRow.last_error).toBeNull();

    const stationRows = db.prepare(
      "SELECT station_id, source_item_id, channel_index FROM radio_stations ORDER BY channel_index",
    ).all() as Array<{ station_id: string; source_item_id: string; channel_index: number }>;
    expect(stationRows).toHaveLength(1);
    expect(stationRows[0]).toMatchObject({
      station_id: stableRadioStationId(source.id, "station-news"),
      source_item_id: "station-news",
      channel_index: 0,
    });

    const streamRows = db.prepare(
      "SELECT stream_id, line_index, url, headers_json FROM radio_streams ORDER BY line_index",
    ).all() as Array<{ stream_id: string; line_index: number; url: string; headers_json: string }>;
    expect(streamRows.map((row) => row.line_index)).toEqual([0, 1]);
    expect(streamRows[0].stream_id).toBe(
      stableRadioStreamId(stationRows[0].station_id, streamRows[0].url),
    );
    expect(streamRows[0].headers_json).toContain("RadioAdminTest/1.0");

    const catalog = await getRadioCatalog(env);
    expect(catalog.stations).toHaveLength(1);
    expect(catalog.stations[0]).toMatchObject({
      id: stationRows[0].station_id,
      sourceId: source.id,
      sourceItemId: "station-news",
      title: "新闻台",
    });
    expect(catalog.stations[0].streams).toHaveLength(2);
    expect(JSON.stringify(catalog)).not.toContain("stream.example");
    expect(JSON.stringify(catalog)).not.toContain("RadioAdminTest");
  });

  it("preserves the old active version on refresh failure, redacts errors, then switches on success", async () => {
    const { db, d1, env } = openDatabase();
    seedUser(db, "admin", "admin");
    const remoteUrl = "https://93.184.216.34/radio.m3u?token=upstream-secret";
    const v1Text = radioM3u("旧版新闻", "https://old.example/live.m3u8");
    const v2Text = radioM3u("新版新闻", "https://new.example/live.m3u8");
    const fetchMock = stubFetchSequence([v1Text, v2Text, v2Text]);

    const source = await importRadioSource(env, {
      name: "远程电台",
      inputKind: "url",
      remoteUrl,
      createdBy: "admin",
    });
    expect(source).toMatchObject({
      inputKind: "url",
      stationCount: 1,
      streamCount: 1,
      canRefresh: true,
      versionCount: 1,
      lastStatus: "ok",
    });
    expect(source).not.toHaveProperty("remoteUrl");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const oldVersionId = source.versionId;
    const oldStationId = stableRadioStationId(source.id, "station-1");
    expect(oldVersionId).toBeTruthy();

    d1.failOnSql = "INSERT INTO radio_streams";
    await expect(refreshRadioSource(env, source.id, "admin")).rejects.toMatchObject({
      status: 502,
      code: "radio_refresh_failed",
    });
    d1.failOnSql = null;

    const failedRow = db.prepare(
      "SELECT active_version_id, last_status, last_error FROM radio_sources WHERE id = ?",
    ).get(source.id) as { active_version_id: string; last_status: string; last_error: string };
    expect(failedRow.active_version_id).toBe(oldVersionId);
    expect(failedRow.last_status).toBe("error");
    expect(failedRow.last_error).toContain("simulated write failure");
    expect(failedRow.last_error).not.toContain("https://");
    expect(failedRow.last_error).not.toContain("token=");
    expect(failedRow.last_error).not.toContain("leak-me");

    const versionCountAfterFailure = db.prepare(
      "SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?",
    ).get(source.id) as { count: number };
    expect(Number(versionCountAfterFailure.count)).toBe(1);
    expect((await getRadioCatalog(env)).stations[0].title).toBe("旧版新闻");

    const refreshed = await refreshRadioSource(env, source.id, "admin");
    expect(refreshed.versionId).not.toBe(oldVersionId);
    expect(refreshed.versionCount).toBe(2);
    expect(refreshed.lastStatus).toBe("ok");
    expect(refreshed.lastError).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const stationVersions = db.prepare(
      "SELECT version_id, station_id FROM radio_stations WHERE version_id IN (?, ?) ORDER BY version_id",
    ).all(oldVersionId, refreshed.versionId) as Array<{ version_id: string; station_id: string }>;
    expect(stationVersions).toHaveLength(2);
    expect(stationVersions.every((row) => row.station_id === oldStationId)).toBe(true);

    const catalog = await getRadioCatalog(env);
    expect(catalog.stations).toHaveLength(1);
    expect(catalog.stations[0].title).toBe("新版新闻");
    expect(catalog.stations[0].streams).toHaveLength(1);
  });

  it("allows toggling built-ins and text sources but rejects refreshing them", async () => {
    const { db, env } = openDatabase();
    const builtinId = "builtin:radio-browser:0.14.0";
    db.prepare(
      `INSERT INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, '内置电台', 'builtin', 'builtin', NULL, 1, 10, NULL, NULL, 1, 1, 'ok', NULL)`,
    ).run(builtinId);

    const toggledOff = await toggleRadioSource(env, builtinId, false);
    expect(toggledOff.enabled).toBe(false);
    const toggledOn = await toggleRadioSource(env, builtinId, { enabled: true });
    expect(toggledOn.enabled).toBe(true);

    const sources = await listRadioAdminSources(env);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      id: builtinId,
      builtin: true,
      canRefresh: false,
    });

    await expect(refreshRadioSource(env, builtinId)).rejects.toMatchObject({
      status: 409,
      code: "radio_refresh_not_supported",
    });

    const textSource = await importRadioSource(env, {
      name: "文本来源",
      inputKind: "text",
      text: radioM3u("文本台", "https://text.example/live.mp3"),
    });
    await expect(refreshRadioSource(env, textSource.id)).rejects.toMatchObject({
      status: 409,
      code: "radio_refresh_not_supported",
    });
  });
});

describe("radio admin routes", () => {
  it("requires admin and CSRF and audits create/update/refresh without leaking URLs", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    seedUser(db, "member", "user");
    await seedSession(db, "admin", "admin-token", "csrf-admin");
    await seedSession(db, "member", "member-token", "csrf-member");

    await expect(callRoute(env, "/api/admin/radio/sources", { token: null })).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
    await expect(
      callRoute(env, "/api/admin/radio/sources", { token: "member-token" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      callRoute(env, "/api/admin/radio/sources", {
        method: "POST",
        token: "member-token",
        csrf: "csrf-member",
        body: { inputKind: "text", text: radioM3u("无权限", "https://private.example/live") },
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    const initial = await callRoute(env, "/api/admin/radio/sources");
    expect(initial.status).toBe(200);
    const initialBody = await readJson<{ sources: Array<Record<string, unknown>> }>(initial);
    expect(initialBody.sources).toHaveLength(3);
    expect(initialBody.sources.every((source) => source.builtin === true && source.canRefresh === false)).toBe(true);

    await expect(
      callRoute(env, "/api/admin/radio/preview", {
        method: "POST",
        csrf: null,
        body: { inputKind: "text", text: M3U_WITH_GROUPS },
      }),
    ).rejects.toMatchObject({ status: 403, code: "csrf_failed" });

    const previewResponse = await callRoute(env, "/api/admin/radio/preview", {
      method: "POST",
      body: { inputKind: "text", text: M3U_WITH_GROUPS, name: "预览" },
    });
    expect(previewResponse.status).toBe(200);
    const preview = await readJson<Record<string, unknown>>(previewResponse);
    expect(preview).toMatchObject({
      format: "m3u",
      stationCount: 1,
      streamCount: 2,
      duplicateCount: 1,
      sample: [{ title: "新闻台", groupName: "新闻", streamCount: 2 }],
    });
    const previewJson = JSON.stringify(preview);
    expect(previewJson).not.toContain("stream.example");
    expect(previewJson).not.toContain("logo.example");
    expect(previewJson).not.toContain("https://");

    const createResponse = await callRoute(env, "/api/admin/radio/sources", {
      method: "POST",
      body: {
        name: "后台文本来源",
        inputKind: "text",
        text: M3U_WITH_GROUPS,
        enabled: true,
        priority: 30,
      },
    });
    expect(createResponse.status).toBe(201);
    const created = await readJson<{ source: Record<string, unknown> }>(createResponse);
    expect(created.source).toMatchObject({
      name: "后台文本来源",
      inputKind: "text",
      enabled: true,
      priority: 30,
      versionCount: 1,
      stationCount: 1,
      streamCount: 2,
      canRefresh: false,
    });
    const sourceId = String(created.source.id);
    expect(JSON.stringify(created)).not.toContain("https://");

    const patchResponse = await callRoute(env, `/api/admin/radio/sources/${sourceId}`, {
      method: "PATCH",
      body: { enabled: false, priority: 55 },
    });
    expect(patchResponse.status).toBe(200);
    const patched = await readJson<{ source: Record<string, unknown> }>(patchResponse);
    expect(patched.source).toMatchObject({ enabled: false, priority: 55 });

    const remoteUrl = "https://93.184.216.34/audit.m3u?token=audit-secret";
    stubFetchSequence([
      radioM3u("远程旧版", "https://remote.example/old.m3u8"),
      radioM3u("远程新版", "https://remote.example/new.m3u8"),
    ]);
    const remoteSource = await importRadioSource(env, {
      name: "后台 URL 来源",
      inputKind: "url",
      remoteUrl,
      createdBy: "admin",
    });
    const refreshResponse = await callRoute(
      env,
      `/api/admin/radio/sources/${encodeURIComponent(remoteSource.id)}/refresh`,
      { method: "POST" },
    );
    expect(refreshResponse.status).toBe(200);
    const refreshed = await readJson<{ source: Record<string, unknown> }>(refreshResponse);
    expect(refreshed.source).toMatchObject({
      id: remoteSource.id,
      versionCount: 2,
      lastStatus: "ok",
      canRefresh: true,
    });
    expect(JSON.stringify(refreshed)).not.toContain("https://");

    const audits = db.prepare(
      "SELECT action, target_id, detail FROM audit_log ORDER BY created_at ASC, rowid ASC",
    ).all() as Array<{ action: string; target_id: string; detail: string | null }>;
    expect(audits.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        "radio_source.create",
        "radio_source.update",
        "radio_source.refresh",
      ]),
    );
    expect(audits.some((row) => row.action === "radio_source.refresh" && row.detail?.includes('"ok":true'))).toBe(true);
    expect(JSON.stringify(audits)).not.toContain("https://");
    expect(JSON.stringify(audits)).not.toContain("audit-secret");
  });

  it("edits metadata, saves a new content version, deletes non-builtin sources, and protects builtins", async () => {
    const { db, env } = openDatabase();
    seedUser(db, "admin", "admin");
    await seedSession(db, "admin", "admin-token", "csrf-admin");

    const builtinId = "builtin:radio-browser:0.14.0";
    db.prepare(
      `INSERT INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, '内置电台', 'builtin', 'builtin', NULL, 1, 10, NULL, NULL, 1, 1, 'ok', NULL)`,
    ).run(builtinId);
    db.prepare(
      `INSERT INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES ('rsrc_url_only', '远程地址来源', 'm3u', 'url', 'https://93.184.216.34/source.m3u', 1, 100, NULL, NULL, 1, 1, 'untested', NULL)`,
    ).run();

    const source = await importRadioSource(env, {
      name: "可管理来源",
      inputKind: "text",
      text: radioM3u("旧内容", "https://stream.example/old.m3u8", "manage-station"),
      createdBy: "admin",
    });
    const oldVersionId = source.versionId;
    const oldStation = db.prepare(
      "SELECT station_id, stream_id FROM radio_stations s JOIN radio_streams r USING (version_id, station_id) WHERE s.version_id = ? LIMIT 1",
    ).get(oldVersionId) as { station_id: string; stream_id: string };
    db.prepare(
      `INSERT INTO radio_health (stream_id, station_id, status, updated_at)
       VALUES (?, ?, 'untested', 1)`,
    ).run(oldStation.stream_id, oldStation.station_id);

    const edited = await callRoute(env, `/api/admin/radio/sources/${source.id}`, {
      method: "PATCH",
      body: { name: "改名来源", priority: 42, enabled: false },
    });
    expect(edited.status).toBe(200);
    const editedBody = await readJson<{ source: Record<string, unknown> }>(edited);
    expect(editedBody.source).toMatchObject({
      name: "改名来源",
      priority: 42,
      enabled: false,
    });

    const newContent = radioM3u(
      "新内容",
      "https://stream.example/new.m3u8?token=content-secret",
      "manage-station",
    );
    const contentResponse = await callRoute(
      env,
      `/api/admin/radio/sources/${source.id}/content`,
      { method: "POST", body: { text: newContent } },
    );
    expect(contentResponse.status).toBe(200);
    const contentBody = await readJson<{ source: Record<string, unknown> }>(contentResponse);
    expect(contentBody.source).toMatchObject({
      id: source.id,
      name: "改名来源",
      versionCount: 2,
      stationCount: 1,
      streamCount: 1,
      priority: 42,
      enabled: false,
    });
    expect(contentBody.source.versionId).not.toBe(oldVersionId);
    expect(JSON.stringify(contentBody)).not.toContain("content-secret");
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?").get(source.id) as { count: number }).count,
    ).toBe(2);

    for (const [id, expectedCode] of [
      [builtinId, "radio_builtin_readonly"],
      ["rsrc_url_only", "radio_url_content_update_unsupported"],
    ] as const) {
      await expect(
        callRoute(env, `/api/admin/radio/sources/${encodeURIComponent(id)}/content`, {
          method: "POST",
          body: { text: newContent },
        }),
      ).rejects.toMatchObject({ status: 409, code: expectedCode });
    }

    stubFetchSequence([radioM3u("新远程台", "https://stream.example/new-remote.m3u8", "remote-new")]);
    const urlResponse = await callRoute(env, "/api/admin/radio/sources/rsrc_url_only/url", {
      method: "POST",
      body: { remoteUrl: "https://93.184.216.34/new-source.m3u" },
    });
    expect(urlResponse.status).toBe(200);
    const urlBody = await readJson<{ source: Record<string, unknown> }>(urlResponse);
    expect(urlBody.source).toMatchObject({
      id: "rsrc_url_only",
      versionCount: 1,
      stationCount: 1,
      streamCount: 1,
      canRefresh: true,
    });
    expect(JSON.stringify(urlBody)).not.toContain("93.184.216.34");
    expect(JSON.stringify(urlBody)).not.toContain("stream.example");
    const urlRow = db.prepare(
      "SELECT remote_url, active_version_id FROM radio_sources WHERE id = 'rsrc_url_only'",
    ).get() as { remote_url: string; active_version_id: string };
    expect(urlRow.remote_url).toBe("https://93.184.216.34/new-source.m3u");
    expect(urlRow.active_version_id).toBe(urlBody.source.versionId);

    for (const [id, expectedCode] of [
      [builtinId, "radio_builtin_readonly"],
      [source.id, "radio_url_update_not_supported"],
    ] as const) {
      await expect(
        callRoute(env, `/api/admin/radio/sources/${encodeURIComponent(id)}/url`, {
          method: "POST",
          body: { remoteUrl: "https://93.184.216.34/another.m3u" },
        }),
      ).rejects.toMatchObject({ status: 409, code: expectedCode });
    }

    const deleteResponse = await callRoute(env, `/api/admin/radio/sources/${source.id}`, {
      method: "DELETE",
    });
    expect(deleteResponse.status).toBe(200);
    const deleted = await readJson<{ deleted: boolean; source: Record<string, unknown> }>(deleteResponse);
    expect(deleted).toMatchObject({ deleted: true, source: { id: source.id, name: "改名来源" } });
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_sources WHERE id = ?").get(source.id) as { count: number }).count,
    ).toBe(0);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_versions WHERE source_id = ?").get(source.id) as { count: number }).count,
    ).toBe(0);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_streams WHERE version_id IN (?, ?)").get(oldVersionId, String(contentBody.source.versionId)) as { count: number }).count,
    ).toBe(0);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM radio_health WHERE stream_id = ?").get(oldStation.stream_id) as { count: number }).count,
    ).toBe(0);

    await expect(
      callRoute(env, `/api/admin/radio/sources/${source.id}`, { method: "DELETE" }),
    ).rejects.toMatchObject({ status: 404, code: "radio_source_not_found" });
    await expect(
      callRoute(env, `/api/admin/radio/sources/${encodeURIComponent(builtinId)}`, { method: "DELETE" }),
    ).rejects.toMatchObject({ status: 409, code: "radio_builtin_readonly" });

    const audits = db.prepare(
      "SELECT action, detail FROM audit_log ORDER BY created_at ASC, rowid ASC",
    ).all() as Array<{ action: string; detail: string | null }>;
    expect(audits.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        "radio_source.update",
        "radio_source.update_content",
        "radio_source.update_url",
        "radio_source.delete",
      ]),
    );
    expect(JSON.stringify(audits)).not.toContain("content-secret");
    expect(JSON.stringify(audits)).not.toContain("https://");
  });
});
