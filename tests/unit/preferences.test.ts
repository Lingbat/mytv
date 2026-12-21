import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  formatPreferences,
  preferencesRoutes,
  validatePreference,
} from "../../src/worker/routes/preferences";
import { sha256Hex } from "../../src/worker/lib/crypto";
import type { Env } from "../../src/worker/env";
// @ts-expect-error Browser helper is served directly, outside the Worker TS build.
import { isValidSourcePreference, loadSourceMemory, preferredLiveLine, preferredVodSource, rememberSource, resetSourceMemory } from "../../public/assets/source-memory.js";

/* ============================ D1 test harness ============================ */

let db: DatabaseSync;

const env = {
  DB: {
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      return {
        bind: (...args: any[]) => ({
          first: () => statement.get(...args),
          all: () => ({ results: statement.all(...args) }),
          run: () => ({ meta: statement.run(...args) }),
        }),
        // D1 allows prepare(sql).all() without bind as well.
        first: () => statement.get(),
        all: () => ({ results: statement.all() }),
        run: () => ({ meta: statement.run() }),
      };
    },
  },
} as unknown as Env;

const sqlFiles = ["0001_init", "0006_preferences"] as const;

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of sqlFiles) db.exec(readFileSync("migrations/" + file + ".sql", "utf8"));
  for (const id of ["a", "b"]) {
    db.prepare("INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES(?,?,?,0,0)")
      .run(id, id, "test");
    db.prepare("INSERT INTO sessions(token_hash,user_id,csrf_token,created_at,expires_at) VALUES(?,?,?,0,?)")
      .run(await sha256Hex(id), id, "csrf", Date.now() + 60000);
  }
});

afterEach(() => db.close());

function preferenceRequest(
  body: unknown,
  opts: { session?: string | null; csrf?: string | null; raw?: string } = {},
): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.session !== null) headers.cookie = "mytv_session=" + (opts.session ?? "a");
  if (opts.csrf !== null) headers["x-csrf-token"] = opts.csrf ?? "csrf";
  return new Request("https://test/api/preferences", {
    method: "POST",
    headers,
    body: opts.raw ?? JSON.stringify(body),
  });
}

async function post(
  body: unknown,
  opts: { session?: string | null; csrf?: string | null; raw?: string } = {},
) {
  return preferencesRoutes(preferenceRequest(body, opts), env, "/api/preferences");
}

async function get(session: string | null = "a", path = "/api/preferences") {
  const headers: Record<string, string> = {};
  if (session) headers.cookie = "mytv_session=" + session;
  const request = new Request("https://test" + path, { headers });
  return preferencesRoutes(request, env, path);
}

async function readAll() {
  const response = await get();
  return (await response!.json()) as { live: Record<string, number>; vod: Record<string, string> };
}

const storedRows = () =>
  db.prepare("SELECT kind,target_key,value,updated_at FROM source_preferences ORDER BY kind,target_key").all() as
    Array<{ kind: string; target_key: string; value: string; updated_at: number }>;

/* ============================ pure validation ============================ */

describe("preference validation and formatting", () => {
  it("accepts live integer indices 0..255 and rejects every other value", () => {
    expect(validatePreference({ kind: "live", key: "央视::新闻", value: 0 }))
      .toEqual({ kind: "live", key: "央视::新闻", value: 0 });
    expect(validatePreference({ kind: "live", key: "央视::新闻", value: 255 }))
      .toEqual({ kind: "live", key: "央视::新闻", value: 255 });
    for (const value of [256, -1, 1.5, "3", true, null, undefined, [2], {}]) {
      expect(validatePreference({ kind: "live", key: "央视::新闻", value }), String(value)).toBeNull();
    }
  });

  it("accepts vod provider labels up to 120 characters and rejects blanks/controls/other types", () => {
    expect(validatePreference({ kind: "vod", key: "film", value: "爱奇资源" }))
      .toEqual({ kind: "vod", key: "film", value: "爱奇资源" });
    expect(validatePreference({ kind: "vod", key: "film", value: "源".repeat(120) })).not.toBeNull();
    for (const value of ["", "   ", "x".repeat(121), "a\u0000b", "a\nb", 3, null, undefined, ["a"]]) {
      expect(validatePreference({ kind: "vod", key: "film", value }), String(value)).toBeNull();
    }
  });

  it("validates keys by Unicode characters, non-blank and without C0/C1 controls", () => {
    expect(validatePreference({ kind: "live", key: "k".repeat(400), value: 1 })).not.toBeNull();
    expect(validatePreference({ kind: "live", key: "剧".repeat(400), value: 1 })).not.toBeNull();
    expect(validatePreference({ kind: "live", key: "剧".repeat(401), value: 1 })).toBeNull();
    expect(validatePreference({ kind: "live", key: "k".repeat(401), value: 1 })).toBeNull();
    for (const key of ["", "   ", "a\u0000b", "a\nb", "a\u007fb", "a\u0085b", null, 3]) {
      expect(validatePreference({ kind: "live", key, value: 1 }), String(key)).toBeNull();
    }
  });

  it("rejects unknown kinds and non-object payloads", () => {
    for (const body of [null, undefined, [], "live", 1, {}, { kind: "tv", key: "k", value: 1 },
      { kind: "LIVE", key: "k", value: 1 }, { key: "k", value: 1 }]) {
      expect(validatePreference(body), JSON.stringify(body)).toBeNull();
    }
  });

  it("formats D1 rows into the stable GET contract and drops corrupt rows", () => {
    expect(formatPreferences([])).toEqual({ live: {}, vod: {} });
    expect(formatPreferences([
      { kind: "live", key: "g::t", value: "3" },
      { kind: "live", key: "too-big", value: "256" },
      { kind: "live", key: "not-int", value: "3.5" },
      { kind: "live", key: "", value: "1" },
      { kind: "vod", key: "film", value: "爱奇资源" },
      { kind: "vod", key: "blank", value: "  " },
      { kind: "vod", key: "long", value: "x".repeat(121) },
      { kind: "other", key: "k", value: "1" },
    ])).toEqual({ live: { "g::t": 3 }, vod: { film: "爱奇资源" } });
  });

  it("treats keys like __proto__ as ordinary data", () => {
    const data = formatPreferences([{ kind: "vod", key: "__proto__", value: "源" }]);
    expect(Object.getPrototypeOf(data.vod)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(data.vod, "__proto__")).toBe(true);
    expect(data.vod["__proto__"]).toBe("源");
  });

  it("is re-entrant and enforces the schema checks at the SQLite layer", () => {
    const sql = readFileSync("migrations/0006_preferences.sql", "utf8");
    db.exec(sql);
    db.exec(sql);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='source_preferences'").get())
      .toMatchObject({ name: "source_preferences" });
    expect(() => db.prepare("INSERT INTO source_preferences VALUES('other','k','v',1)").run()).toThrow();
    expect(() => db.prepare("INSERT INTO source_preferences VALUES('live',?,?,1)").run("k".repeat(401), "1"))
      .toThrow();
    expect(() => db.prepare("INSERT INTO source_preferences VALUES('vod','k',?,1)").run("x".repeat(121)))
      .toThrow();
  });
});

/* ============================== route behavior ============================== */

describe("preferencesRoutes", () => {
  it("handles only the exact path and GET/POST", async () => {
    expect(await preferencesRoutes(new Request("https://test/api/other"), env, "/api/other")).toBeNull();
    expect(await get("a", "/api/preferences/extra")).toBeNull();
    expect(await get("a", "/api/preference")).toBeNull();

    const remove = new Request("https://test/api/preferences", {
      method: "DELETE",
      headers: { cookie: "mytv_session=a" },
    });
    await expect(preferencesRoutes(remove, env, "/api/preferences")).rejects.toMatchObject({ status: 405 });

    const put = preferenceRequest({ kind: "live", key: "g::t", value: 1 });
    const putRequest = new Request("https://test/api/preferences", {
      method: "PUT",
      headers: put.headers,
      body: JSON.stringify({ kind: "live", key: "g::t", value: 1 }),
    });
    await expect(preferencesRoutes(putRequest, env, "/api/preferences")).rejects.toMatchObject({ status: 405 });
  });

  it("requires auth for GET/POST and a valid CSRF token for POST", async () => {
    await expect(get(null)).rejects.toMatchObject({ status: 401 });
    await expect(post({ kind: "live", key: "g::t", value: 1 }, { session: null }))
      .rejects.toMatchObject({ status: 401 });
    await expect(post({ kind: "live", key: "g::t", value: 1 }, { csrf: "wrong" }))
      .rejects.toMatchObject({ status: 403 });
    await expect(post({ kind: "live", key: "g::t", value: 1 }, { csrf: null }))
      .rejects.toMatchObject({ status: 403 });
    expect(storedRows()).toEqual([]);
  });

  it("starts empty, stores both kinds, upserts and shares them across accounts", async () => {
    expect(await readAll()).toEqual({ live: {}, vod: {} });

    const liveKey = "央视频道::新闻";
    const vodKey = JSON.stringify(["示例片", "2020", "movie"]);
    expect(await (await post({ kind: "live", key: liveKey, value: 2 }))!.json()).toEqual({ ok: true });
    expect(await (await post({ kind: "vod", key: vodKey, value: "爱奇资源" }))!.json()).toEqual({ ok: true });
    expect(await (await post({ kind: "live", key: liveKey, value: 5 }))!.json()).toEqual({ ok: true });
    expect(await (await post({ kind: "vod", key: vodKey, value: "百度资源" }))!.json()).toEqual({ ok: true });

    // The table is global: another logged-in account reads the same values.
    expect(await readAll()).toEqual({
      live: { [liveKey]: 5 },
      vod: { [vodKey]: "百度资源" },
    });
    const other = await get("b");
    expect(await other!.json()).toEqual({
      live: { [liveKey]: 5 },
      vod: { [vodKey]: "百度资源" },
    });

    const rows = storedRows();
    expect(rows).toHaveLength(2);
    const liveRow = rows.find((row) => row.kind === "live")!;
    expect(liveRow.target_key).toBe(liveKey);
    expect(liveRow.value).toBe("5"); // stored as text, returned as number
    expect(liveRow.updated_at).toBeGreaterThan(0);
    const vodRow = rows.find((row) => row.kind === "vod")!;
    expect(vodRow.target_key).toBe(vodKey);
    // Storage uses the stable sourceId; GET still returns the source's display label.
    expect(vodRow.value).toBe("bd");
  });

  it("returns 400 for invalid bodies and 413 for bodies over 4 KiB without touching stored values", async () => {
    await post({ kind: "live", key: "g::t", value: 3 });
    await post({ kind: "vod", key: "g::t", value: "爱奇资源" });
    const before = storedRows();

    const invalid: unknown[] = [
      null,
      [],
      "text",
      {},
      { kind: "live", key: "g::t" },
      { kind: "live", key: "g::t", value: 256 },
      { kind: "live", key: "g::t", value: -1 },
      { kind: "live", key: "g::t", value: 1.5 },
      { kind: "live", key: "g::t", value: "3" },
      { kind: "live", key: "", value: 1 },
      { kind: "live", key: "   ", value: 1 },
      { kind: "live", key: "g::t\u0000", value: 1 },
      { kind: "live", key: "k".repeat(401), value: 1 },
      { kind: "vod", key: "g::t", value: "" },
      { kind: "vod", key: "g::t", value: "   " },
      { kind: "vod", key: "g::t", value: "x".repeat(121) },
      { kind: "vod", key: "g::t", value: "a\u0000b" },
      { kind: "vod", key: "g::t", value: 3 },
      { kind: "other", key: "g::t", value: 1 },
    ];
    for (const body of invalid) {
      await expect(post(body), JSON.stringify(body)).rejects.toMatchObject({ status: 400 });
    }
    await expect(post(undefined, { raw: "{" })).rejects.toMatchObject({ status: 400 });
    // A valid-looking body whose JSON exceeds 4096 bytes is stopped by readJson.
    await expect(post({ kind: "vod", key: "g::t", value: "x".repeat(5000) }))
      .rejects.toMatchObject({ status: 413 });

    expect(storedRows()).toEqual(before);
    expect(await readAll()).toEqual({ live: { "g::t": 3 }, vod: { "g::t": "爱奇资源" } });
    // Unknown and restricted source ids/names are indistinguishable (same 403,
    // no write) and never overwrite the existing public preference.
    const unknown = await post({ kind: "vod", key: "g::t", value: "zz" }).catch(error => error);
    const unknownName = await post({ kind: "vod", key: "g::t", value: "不存在的来源" }).catch(error => error);
    expect(unknown).toMatchObject({ status: 403, code: "private_preference_forbidden" });
    expect(unknownName).toMatchObject({ status: 403, code: "private_preference_forbidden" });
    expect(storedRows()).toEqual(before);
  });
});

/* ========================= source-memory frontend helper ========================= */

type MemoryShape = { live?: Record<string, number>; vod?: Record<string, string> };

function memoryApi(initial: MemoryShape = {}) {
  const calls: Array<{ path: string; method: string; body?: unknown; options?: any }> = [];
  const api = vi.fn(async (path: string, options: any = {}) => {
    const method = String(options.method ?? "GET").toUpperCase();
    calls.push({ path, method, body: options.body, options });
    if (method === "GET") return { live: { ...(initial.live ?? {}) }, vod: { ...(initial.vod ?? {}) } };
    return { ok: true };
  });
  return { api, calls };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("source-memory helper", () => {
  beforeEach(() => resetSourceMemory());
  afterEach(() => resetSourceMemory());

  it("loads, caches and exposes global preferences; concurrent loads share one GET", async () => {
    const { api, calls } = memoryApi({ live: { "组::频道": 2 }, vod: { film: "爱奇资源" } });
    const [first, second] = await Promise.all([loadSourceMemory(api), loadSourceMemory(api)]);
    expect(first).toEqual({ live: { "组::频道": 2 }, vod: { film: "爱奇资源" } });
    expect(second).toEqual(first);
    expect(preferredLiveLine("组::频道")).toBe(2);
    expect(preferredVodSource("film")).toBe("爱奇资源");
    expect(preferredLiveLine("missing")).toBeNull();
    expect(preferredVodSource("missing")).toBeNull();
    await loadSourceMemory(api);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: "/api/preferences",
      method: "GET",
      options: { redirectOn401: false },
    });
  });

  it("fails silently with an empty snapshot, cools down and honours explicit refresh", async () => {
    const failed = vi.fn(async () => { throw new Error("offline"); });
    await expect(loadSourceMemory(failed)).resolves.toEqual({ live: {}, vod: {} });
    expect(preferredLiveLine("k")).toBeNull();
    await loadSourceMemory(failed);
    expect(failed).toHaveBeenCalledTimes(1); // cooldown: no request per detail open
    await loadSourceMemory(failed, { refresh: true });
    expect(failed).toHaveBeenCalledTimes(2);
    await expect(loadSourceMemory(failed, { refresh: true })).resolves.toEqual({ live: {}, vod: {} });
  });

  it("does not throw on malformed server payloads", async () => {
    await expect(loadSourceMemory(async () => null)).resolves.toEqual({ live: {}, vod: {} });
    await expect(loadSourceMemory(async () => ({ live: { k: 999, bad: "x" }, vod: { v: "" } }), { refresh: true }))
      .resolves.toEqual({ live: {}, vod: {} });
  });

  it("POSTs only when the cached value changes, optimistically and without duplicate writes", async () => {
    const gate: { release?: () => void } = {};
    const { api, calls } = memoryApi();
    api.mockImplementation((path: string, options: any = {}) => {
      if ((options.method ?? "GET") === "GET") return Promise.resolve({ live: {}, vod: {} });
      const entry = { path, method: "POST", body: options.body, options };
      calls.push(entry);
      return new Promise((resolve) => { gate.release = () => resolve({ ok: true }); });
    });

    await loadSourceMemory(api);
    const saving = rememberSource(api, "live", "组::频道", 3);
    expect(preferredLiveLine("组::频道")).toBe(3); // optimistic, before the POST settles
    await flush();
    const posts = () => calls.filter((call) => call.method === "POST");
    expect(posts()).toHaveLength(1);
    expect(posts()[0].path).toBe("/api/preferences");
    expect(posts()[0].body).toEqual({ kind: "live", key: "组::频道", value: 3 });
    expect(posts()[0].options).toMatchObject({ redirectOn401: false });

    // Same value while the POST is in flight or after it succeeded: no new POST.
    expect(await rememberSource(api, "live", "组::频道", 3)).toBe(false);
    gate.release!();
    expect(await saving).toBe(true);
    expect(await rememberSource(api, "live", "组::频道", 3)).toBe(false);
    expect(posts()).toHaveLength(1);
  });

  it("serialises per-key writes and only sends the newest queued value", async () => {
    const posts: unknown[] = [];
    const api = vi.fn(async (_path: string, options: any = {}) => {
      if ((options.method ?? "GET") === "GET") return { live: {}, vod: {} };
      posts.push(options.body);
      return { ok: true };
    });
    await loadSourceMemory(api);
    const first = rememberSource(api, "vod", "film", "来源A");
    const second = rememberSource(api, "vod", "film", "来源B");
    await Promise.all([first, second]);
    expect(posts).toEqual([{ kind: "vod", key: "film", value: "来源B" }]);
    expect(preferredVodSource("film")).toBe("来源B");
  });

  it("keeps the optimistic value when POST fails, stays silent and skips repeats", async () => {
    const api = vi.fn(async (_path: string, options: any = {}) => {
      if ((options.method ?? "GET") === "GET") return { live: {}, vod: {} };
      throw new Error("network down");
    });
    await loadSourceMemory(api);
    await expect(rememberSource(api, "vod", "film", "来源A")).resolves.toBe(false);
    expect(preferredVodSource("film")).toBe("来源A");
    const posts = () => api.mock.calls.filter((call) => call[1]?.method === "POST");
    expect(posts()).toHaveLength(1);
    await expect(rememberSource(api, "vod", "film", "来源A")).resolves.toBe(false);
    expect(posts()).toHaveLength(1); // value unchanged from local cache
    await expect(rememberSource(api, "vod", "film", "来源B")).resolves.toBe(false);
    expect(posts()).toHaveLength(2);
  });

  it("never POSTs invalid kinds/keys/values", async () => {
    const { api, calls } = memoryApi();
    await loadSourceMemory(api);
    expect(await rememberSource(api, "live", "k", 256)).toBe(false);
    expect(await rememberSource(api, "live", "", 1)).toBe(false);
    expect(await rememberSource(api, "vod", "k", "")).toBe(false);
    expect(await rememberSource(api, "vod", "k", "x".repeat(121))).toBe(false);
    expect(await rememberSource(api, "tv", "k", "v")).toBe(false);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
    expect(isValidSourcePreference("live", "k", 255)).toBe(true);
    expect(isValidSourcePreference("live", "k", 256)).toBe(false);
  });

  it("does not let an in-flight GET overwrite a newer local success", async () => {
    let resolveGet: ((value: MemoryShape) => void) | null = null;
    const api = vi.fn(((_path: string, options: any = {}) => {
      if ((options.method ?? "GET") === "GET") {
        return new Promise((resolve) => { resolveGet = resolve; });
      }
      return Promise.resolve({ ok: true });
    }) as any);
    const loading = loadSourceMemory(api);
    await rememberSource(api, "live", "组::频道", 4);
    resolveGet!({ live: { "组::频道": 1, "组::其它": 2 }, vod: {} });
    const data = await loading;
    expect(preferredLiveLine("组::频道")).toBe(4);
    expect(preferredLiveLine("组::其它")).toBe(2);
    expect(data).toEqual({ live: { "组::频道": 4, "组::其它": 2 }, vod: {} });
  });

  it("resetSourceMemory clears the cache and forces a fresh GET", async () => {
    const { api, calls } = memoryApi({ live: { "组::频道": 2 } });
    await loadSourceMemory(api);
    expect(preferredLiveLine("组::频道")).toBe(2);
    resetSourceMemory();
    expect(preferredLiveLine("组::频道")).toBeNull();
    expect(preferredVodSource("film")).toBeNull();
    await loadSourceMemory(api);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });
});

/* ========================= front-end integration guards ========================= */

describe("front-end integration", () => {
  const app = readFileSync("public/assets/app.js", "utf8");
  const vod = readFileSync("public/assets/vod.js", "utf8");

  it("live playback prefers the remembered line by stable channel key and writes only on playing", () => {
    expect(app).toMatch(/import\s*\{[^}]*loadSourceMemory[^}]*preferredLiveLine[^}]*rememberSource[^}]*\}\s*from\s*['"]\.\/source-memory\.js['"]/);
    expect(app).toContain("getPreferredLine: key => preferredLiveLine(key)");
    expect(app).toContain("getPreferredLine(channelKeyOf(nextChannel))");
    const rememberLine = "void rememberSource(apiRequest, 'live', channelKeyOf(channel), lineIndex);";
    expect(app).toContain(rememberLine);
    // Exactly one call site, inside onPlaying next to noteLine(true); not in
    // failCurrentLine/noteLine/fallback paths.
    expect(app.split("rememberSource(").length - 1).toBe(1);
    const onPlaying = app.slice(app.indexOf("function onPlaying()"), app.indexOf("function onWaiting()"));
    expect(onPlaying).toContain("noteLine(true)");
    expect(onPlaying).toContain(rememberLine);
    expect(onPlaying.indexOf("noteLine(true)")).toBeLessThan(onPlaying.indexOf(rememberLine));
    // Loaded in the background, never awaited before rendering/playing.
    expect(app).toContain("void loadSourceMemory(apiRequest)");
  });

  it("removes the live legacy-import entry and helpers but keeps account favorites/history sync", () => {
    expect(app).not.toContain("导入本机旧收藏");
    expect(app).not.toContain("legacyAvailable");
    expect(app).not.toContain("importLegacy");
    expect(app).not.toContain("loadPrefs");
    // The live favorites/history features themselves are untouched.
    expect(app).toContain("sync.put('liveHistory', {id:lastChannelKey");
    expect(app).toContain("sync.list('liveFav')");
    expect(app).toContain("sync.put('liveFav'");
    expect(app).toContain("sync.put('liveGroup'");
  });

  it("vod prefers the remembered provider by titleKey and writes only after onplaying report(true)", () => {
    expect(vod).toMatch(/import\s*\{[^}]*loadSourceMemory[^}]*preferredVodSource[^}]*rememberSource[^}]*\}\s*from\s*['"]\.\/source-memory\.js['"]/);
    expect(vod).toContain("void loadSourceMemory(api)");
    expect(vod).toContain("const memoryKey=titleKey(item)");
    expect(vod).toContain("const remembered=preferredVodSource(memoryKey)");
    expect(vod).toContain("preferredVodSource(canonicalKey)");
    expect(vod).toContain("const stableSource=sourceIdOf(v)||v.source;");
    expect(vod).toContain("if(ok)void rememberSource(api,'vod',canonicalKey,stableSource);");
    expect(vod.split("rememberSource(").length - 1).toBe(1);
    // Existing health write, sync history/favorite playId logic and the VOD
    // legacy-history migration remain in place.
    expect(vod).toContain("sync.put(L,{id:stableSource,source:v.source,latency,failed:ok?0:Date.now()})");
    expect(vod).toContain("sync.importLegacy(H,row)");
    expect(vod).toContain("fav.playId");
    expect(vod).toContain("prev?.playId");
  });
});
