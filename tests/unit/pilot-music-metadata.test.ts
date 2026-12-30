import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  MUSIC_METADATA_ENABLED_ENV,
  MUSIC_METADATA_SCHEMA,
  MUSIC_METADATA_TRACK_FIELDS,
  MusicMetadataError,
  SYNTHETIC_MUSIC_CATALOG,
  createMusicMetadataPilot,
  musicMetadataConfigFromEnv,
  stableMusicTrackId,
}: any = await import(
  pathToFileURL(resolve("scripts/direct-pilot/music-metadata.mjs")).href
);

const EXPECTED_TRACK_FIELDS = [
  "id",
  "protocol",
  "platform",
  "trackId",
  "title",
  "artist",
  "album",
  "artwork",
  "durationMs",
  "qualities",
];

function expectedStableId(protocol: string, platform: string, platformTrackId: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([protocol, platform, platformTrackId]), "utf8")
    .digest("hex");
  return `mu_${digest.slice(0, 32)}`;
}

function captureError(run: () => unknown): any {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected operation to reject");
}

function expectReject(
  run: () => unknown,
  status: number,
  code: string,
) {
  const error = captureError(run);
  expect(error).toBeInstanceOf(MusicMetadataError);
  expect(error).toMatchObject({ name: "MusicMetadataError", status, code });
  return error;
}

function enabledPilot(overrides: Record<string, unknown> = {}) {
  return createMusicMetadataPilot({ enabled: true, ...overrides });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pilot music pure metadata isolation", () => {
  it("is disabled by default and only opts in through an explicit boolean or exact env flag", () => {
    const defaultPilot = createMusicMetadataPilot();
    expect(defaultPilot.schema).toBe(MUSIC_METADATA_SCHEMA);
    expect(defaultPilot.enabled).toBe(false);
    expect(musicMetadataConfigFromEnv({})).toEqual({ enabled: false });
    expect(musicMetadataConfigFromEnv({ [MUSIC_METADATA_ENABLED_ENV]: "true" })).toEqual({ enabled: false });
    expect(musicMetadataConfigFromEnv({ [MUSIC_METADATA_ENABLED_ENV]: "0" })).toEqual({ enabled: false });
    expect(musicMetadataConfigFromEnv({ [MUSIC_METADATA_ENABLED_ENV]: "1" })).toEqual({ enabled: true });

    const track = SYNTHETIC_MUSIC_CATALOG[0];
    expectReject(() => defaultPilot.lookup({ trackId: track.id }), 403, "music_metadata_disabled");
    expectReject(() => createMusicMetadataPilot({ enabled: false }).lookup({ trackId: track.id }), 403, "music_metadata_disabled");

    const optedIn = createMusicMetadataPilot(musicMetadataConfigFromEnv({ [MUSIC_METADATA_ENABLED_ENV]: "1" }));
    expect(optedIn.lookup({ trackId: track.id })).toMatchObject({ id: track.id, title: track.title });
  });

  it("reuses the MusicTrackDTO shape with stable mu_ ids and safe synthetic fields only", () => {
    expect(SYNTHETIC_MUSIC_CATALOG).toHaveLength(2);
    expect(MUSIC_METADATA_TRACK_FIELDS).toEqual(EXPECTED_TRACK_FIELDS);

    for (const track of SYNTHETIC_MUSIC_CATALOG) {
      expect(Object.keys(track)).toEqual(EXPECTED_TRACK_FIELDS);
      expect(track.protocol).toMatch(/^(lx|musicfree)$/);
      expect(track.platform).toMatch(/^pilot-/);
      expect(track.trackId).toMatch(/^synthetic-/);
      expect(track.id).toBe(expectedStableId(track.protocol, track.platform, track.trackId));
      expect(stableMusicTrackId(track.protocol, track.platform, track.trackId)).toBe(track.id);
      expect(track.id).toMatch(/^mu_[0-9a-f]{32}$/);
      expect(track.artwork).toBe("");
      expect(Array.isArray(track.qualities)).toBe(true);
    }

    const serialized = JSON.stringify(SYNTHETIC_MUSIC_CATALOG);
    expect(serialized).not.toMatch(/https?:\/\//i);
    expect(serialized).not.toContain("headers");
    expect(serialized).not.toContain("scriptId");
    expect(serialized).not.toContain("musicInfo");

    const pilot = enabledPilot();
    const first = pilot.lookup({ trackId: SYNTHETIC_MUSIC_CATALOG[0].id });
    const second = pilot.lookup({ trackId: SYNTHETIC_MUSIC_CATALOG[0].id });
    expect(first).toEqual(SYNTHETIC_MUSIC_CATALOG[0]);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.qualities)).toBe(true);
  });

  it("rejects malformed requests, forbidden fields, URL-shaped ids and accessors without touching getters", () => {
    const pilot = enabledPilot();
    const track = SYNTHETIC_MUSIC_CATALOG[0];
    const inherited = Object.create({ trackId: track.id });
    const withSymbol = { trackId: track.id, [Symbol("extra")]: "hidden" };
    const withHiddenExtra: Record<string, unknown> = { trackId: track.id };
    Object.defineProperty(withHiddenExtra, "url", {
      value: "https://example.test/track",
      enumerable: false,
    });

    let getterCalls = 0;
    const accessorRequest: Record<string, unknown> = {};
    Object.defineProperty(accessorRequest, "trackId", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return track.id;
      },
    });

    const invalidRequests: unknown[] = [
      null,
      undefined,
      [],
      "track",
      123,
      new Date(),
      inherited,
      {},
      { trackId: "" },
      { trackId: `mu_${"A".repeat(32)}` },
      { trackId: `mu_${"a".repeat(31)}` },
      { trackId: `mu_${"a".repeat(33)}` },
      { trackId: "https://example.test/music/track" },
      { trackId: 42 },
      { trackId: track.id, url: "https://example.test/audio" },
      { trackId: track.id, headers: { "x-internal": "secret" } },
      { trackId: track.id, scriptId: "synthetic-script" },
      { trackId: track.id, musicInfo: { raw: "third-party" } },
      { trackId: track.id, quality: "auto" },
      { trackId: track.id, protocol: "lx" },
      withSymbol,
      withHiddenExtra,
      accessorRequest,
    ];

    for (const request of invalidRequests) {
      expectReject(() => pilot.lookup(request), 400, "invalid_music_metadata_request");
    }
    expect(getterCalls).toBe(0);
    expectReject(() => pilot.lookup({ trackId: `mu_${"f".repeat(32)}` }), 404, "music_track_not_found");
  });

  it("rejects injected executor options and invalid catalogs without executing accessors", () => {
    let optionGetterCalls = 0;
    const optionsWithGetter: Record<string, unknown> = {};
    Object.defineProperty(optionsWithGetter, "fetch", {
      enumerable: true,
      get() {
        optionGetterCalls += 1;
        return vi.fn();
      },
    });

    for (const options of [
      null,
      [],
      { enabled: "true" },
      { enabled: true, fetch: vi.fn() },
      { enabled: true, resolver: {} },
      { enabled: true, executePlugin: vi.fn() },
      { enabled: true, headers: {} },
      { enabled: true, catalog: {} },
      optionsWithGetter,
    ]) {
      expectReject(() => createMusicMetadataPilot(options), 400, "invalid_music_metadata_options");
    }
    expect(optionGetterCalls).toBe(0);

    const base = {
      protocol: "lx",
      platform: "synthetic-test",
      trackId: "synthetic-1",
      title: "合成标题",
      artist: "合成歌手",
      album: "合成专辑",
      durationMs: 1000,
      qualities: ["auto"],
    };
    const id = expectedStableId(base.protocol, base.platform, base.trackId);
    let titleGetterCalls = 0;
    const accessorCatalogRecord: Record<string, unknown> = {
      ...base,
      id,
      artwork: "",
    };
    Object.defineProperty(accessorCatalogRecord, "title", {
      enumerable: true,
      get() {
        titleGetterCalls += 1;
        return "不应执行";
      },
    });

    expectReject(
      () => enabledPilot({ catalog: [{ ...base, id: `mu_${"0".repeat(32)}`, artwork: "" }] }),
      500,
      "invalid_music_metadata_catalog",
    );
    expectReject(
      () => enabledPilot({ catalog: [{ ...base, id, artwork: "" }, { ...base, id, artwork: "" }] }),
      500,
      "invalid_music_metadata_catalog",
    );
    expectReject(
      () => enabledPilot({ catalog: [accessorCatalogRecord] }),
      500,
      "invalid_music_metadata_catalog",
    );
    expect(titleGetterCalls).toBe(0);
  });

  it("filters every non-whitelisted output field and never emits catalog artwork addresses", () => {
    const id = expectedStableId("lx", "synthetic-filter", "synthetic-filter-1");
    let extraGetterCalls = 0;
    const raw: Record<string, unknown> = {
      id,
      protocol: "lx",
      platform: "synthetic-filter",
      trackId: "synthetic-filter-1",
      title: "  合成\u0000标题\n  ",
      artist: "合成歌手",
      album: "合成专辑",
      artwork: "https://example.test/cover.png",
      durationMs: 12345.6,
      qualities: ["HIGH", "high", "pcm", "bad space", "valid_1"],
      url: "https://example.test/audio.mp3",
      headers: { "x-internal": "must-not-leak" },
      scriptId: "script-must-not-leak",
      musicInfo: { raw: "third-party-must-not-leak" },
      meta_json: "{\"secret\":true}",
    };
    Object.defineProperty(raw, "rawUrl", {
      enumerable: true,
      get() {
        extraGetterCalls += 1;
        return "https://example.test/raw.mp3";
      },
    });

    const track = enabledPilot({ catalog: [raw] }).lookup({ trackId: id });
    expect(Object.keys(track)).toEqual(EXPECTED_TRACK_FIELDS);
    expect(track).toEqual({
      id,
      protocol: "lx",
      platform: "synthetic-filter",
      trackId: "synthetic-filter-1",
      title: "合成 标题",
      artist: "合成歌手",
      album: "合成专辑",
      artwork: "",
      durationMs: 12346,
      qualities: ["HIGH", "pcm", "valid_1"],
    });
    expect(extraGetterCalls).toBe(0);
    const serialized = JSON.stringify(track);
    expect(serialized).not.toMatch(/https?:\/\//i);
    expect(serialized).not.toContain("headers");
    expect(serialized).not.toContain("scriptId");
    expect(serialized).not.toContain("musicInfo");
    expect(serialized).not.toContain("third-party");
  });

  it("performs zero network activity during lookups and rejects and contains no resolver path", () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error("network forbidden")));
    vi.stubGlobal("fetch", fetchMock);

    const pilot = enabledPilot();
    const track = SYNTHETIC_MUSIC_CATALOG[0];
    expect(pilot.lookup({ trackId: track.id }).id).toBe(track.id);
    expectReject(() => pilot.lookup({ trackId: "https://example.test/music" }), 400, "invalid_music_metadata_request");
    expectReject(() => pilot.lookup({ trackId: `mu_${"e".repeat(32)}` }), 404, "music_track_not_found");
    expectReject(() => createMusicMetadataPilot().lookup({ trackId: track.id }), 403, "music_metadata_disabled");
    expect(fetchMock).not.toHaveBeenCalled();

    const source = readFileSync(resolve("scripts/direct-pilot/music-metadata.mjs"), "utf8");
    expect(source.match(/^import\s.+$/gm) ?? []).toEqual([
      'import { createHash } from "node:crypto";',
    ]);
    for (const forbidden of [
      "fetch",
      "XMLHttpRequest",
      "WebSocket",
      "node:http",
      "node:https",
      "node:net",
      "node:tls",
      "node:dns",
      "child_process",
      "services/lx-resolver",
      "/resolve",
      "/audio-info",
      "http://",
      "https://",
      "headers",
      "scriptId",
      "musicInfo",
      "plugins",
    ]) {
      expect(source).not.toContain(forbidden);
    }
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/new\s+Function\b/);
  });
});
