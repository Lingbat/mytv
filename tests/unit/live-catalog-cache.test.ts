import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createLiveCatalogCache } = await import(pathToFileURL(resolve("public/assets/live-catalog-cache.js")).href);
const { mergeCatalogs } = await import(pathToFileURL(resolve("public/assets/live-merge.js")).href);

const first = { id: "source-a", name: "来源 A", versionId: "v1", channelCount: 1 };
const second = { id: "source-b", name: "来源 B", versionId: "v2", channelCount: 1 };
const updated = { ...first, versionId: "v3" };
const expiresAt = 1_000_000;
const listed = (...sources: Array<typeof first>) => ({ sources, defaultSourceId: first.id });

function catalog(source = first, title = "CCTV1") {
  const channel = {
    id: source.id + "-" + source.versionId,
    name: title,
    title,
    group: "央视",
    logo: "https://images.example/channel.png",
    lineCount: 2,
    lineKinds: ["hls", "progressive"],
    lineKeys: ["opaque-key-1", "opaque-key-2"],
  };
  return { source, groups: [{ name: "央视", count: 1 }], channels: [channel] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  let clock = 10_000;
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  const makeCache = () => createLiveCatalogCache({ getStorage: () => storage, now: () => clock });
  const cache = makeCache();
  cache.setSession("test-user", expiresAt);
  return { cache, makeCache, values, advance: (ms: number) => { clock += ms; } };
}

describe("authenticated live catalog cache", () => {
  it("reuses sources and versioned catalogs in the same tab and preserves merged line mappings", async () => {
    const { cache, makeCache } = setup();
    const getSources = vi.fn(() => Promise.resolve(listed(first, second)));
    const getFirst = vi.fn(() => Promise.resolve(catalog()));
    const getSecond = vi.fn(() => Promise.resolve(catalog(second)));
    await cache.loadSources(getSources);
    const originals = await Promise.all([
      cache.loadCatalog(first, getFirst), cache.loadCatalog(second, getSecond),
    ]);
    cache.flush();

    const reloaded = makeCache();
    expect(reloaded.getSources()).toBeNull();
    reloaded.setSession("test-user", expiresAt);
    const hitSources = await reloaded.loadSources(getSources);
    expect(hitSources.sources.map((source: typeof first) => source.id)).toEqual([first.id, second.id]);
    const reloadedCatalogs = await Promise.all([
      reloaded.loadCatalog(first, getFirst), reloaded.loadCatalog(second, getSecond),
    ]);
    expect(mergeCatalogs(reloadedCatalogs)).toEqual(mergeCatalogs(originals));
    expect(reloadedCatalogs[0].channels[0].logo).toBe("https://images.example/channel.png");
    expect(getSources).toHaveBeenCalledTimes(1);
    expect(getFirst).toHaveBeenCalledTimes(1);
    expect(getSecond).toHaveBeenCalledTimes(1);
  });

  it("keeps only safe display metadata and separates session and account boundaries", async () => {
    const { cache, makeCache, values } = setup();
    await cache.loadSources(async () => ({
      ...listed(first), cookie: "private-cookie",
      sources: [{ ...first, password: "private-password" }],
    }));
    const data = catalog();
    await cache.loadCatalog(first, async () => ({
      ...data,
      csrfToken: "private-csrf",
      channels: [
        { ...data.channels[0], logo: "https://images.example/channel.png?token=private-art",
          upstreamUrl: "https://upstream.example/live", headers: { authorization: "private-auth" } },
        { ...data.channels[0], logo: "https://name:private-userinfo@images.example/channel.png" },
      ],
    }));
    cache.flush();
    const stored = [...values.values()].join("");
    expect(stored).toContain("opaque-key-1");
    expect(stored).not.toMatch(/private-|upstream\.example/);

    const newSession = makeCache();
    newSession.setSession("test-user", expiresAt + 1);
    expect(newSession.getSources()).toBeNull();
    expect(newSession.getCatalog(first)).toBeNull();
    expect(values.size).toBe(0);
    await cache.loadCatalog(first, async () => data, true);
    cache.flush();

    const otherUser = makeCache();
    otherUser.setSession("other-user", expiresAt);
    expect(otherUser.getCatalog(first)).toBeNull();
    expect(values.size).toBe(0);
  });

  it("shares concurrent calls and prevents superseded results from repopulating storage", async () => {
    const { cache, values } = setup();
    const late = deferred<ReturnType<typeof catalog>>();
    const initial = vi.fn(() => late.promise);
    const old = cache.loadCatalog(first, initial);
    expect(cache.loadCatalog(first, initial)).toBe(old);
    const reload = vi.fn(async () => catalog(first, "新频道"));
    const refreshed = cache.loadCatalog(first, reload, true);
    expect(cache.loadCatalog(first, reload, true)).toBe(refreshed);
    expect(cache.loadCatalog(first, reload)).toBe(refreshed);
    await refreshed;
    late.resolve(catalog(first, "旧频道"));
    await old;
    expect(initial).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(cache.getCatalog(first)?.channels[0].title).toBe("新频道");

    const afterLogout = deferred<ReturnType<typeof catalog>>();
    const pending = cache.loadCatalog(first, () => afterLogout.promise, true);
    cache.clear();
    afterLogout.resolve(catalog(first, "已退出的会话"));
    await pending;
    cache.flush();
    expect(cache.getCatalog(first)).toBeNull();
    expect(values.size).toBe(0);
  });

  it("drops catalogs of disabled and replaced versions and rejects mismatched cache writes", async () => {
    const { cache } = setup();
    await cache.loadSources(async () => listed(first, second));
    await cache.loadCatalog(first, async () => catalog());
    await cache.loadCatalog(second, async () => catalog(second));
    expect(cache.getCatalog(first)).not.toBeNull();
    expect(cache.getCatalog(second)).not.toBeNull();
    const pending = deferred<ReturnType<typeof catalog>>();
    const older = cache.loadCatalog(first, () => pending.promise, true);
    const newSources = deferred<ReturnType<typeof listed>>();
    const refreshing = cache.loadSources(() => newSources.promise, true);
    expect(cache.getSources()).toBeNull();
    expect(cache.loadSources(vi.fn())).toBe(refreshing);
    newSources.resolve(listed(updated));
    await refreshing;
    pending.resolve(catalog());
    await older;
    expect(cache.getCatalog(first)).toBeNull();
    expect(cache.getCatalog(second)).toBeNull();
    await cache.loadCatalog(updated, async () => catalog());
    expect(cache.getCatalog(updated)).toBeNull();
    await cache.loadCatalog(updated, async () => catalog(updated));
    expect(cache.getCatalog(updated)?.source.versionId).toBe(updated.versionId);
    cache.invalidate();
    expect(cache.getSources()).toBeNull();
    expect(cache.getCatalog(updated)).toBeNull();
  });

  it("honors source, catalog and session expiry", async () => {
    const { cache, advance } = setup();
    await cache.loadSources(async () => listed(first));
    await cache.loadCatalog(first, async () => catalog());
    advance(2 * 60_000);
    expect(cache.getSources()).toBeNull();
    expect(cache.getCatalog(first)).not.toBeNull();
    advance(3 * 60_000);
    expect(cache.getCatalog(first)).toBeNull();
    cache.setSession("test-user", 310_010);
    await cache.loadCatalog(first, async () => catalog());
    advance(10);
    expect(cache.getCatalog(first)).toBeNull();
    cache.flush();
  });

  it("keeps oversized catalogs available in memory without exceeding tab storage", async () => {
    const { cache, makeCache, values } = setup();
    const oversized = catalog(first, "大".repeat(800_000));
    await cache.loadSources(async () => listed(first, second));
    await cache.loadCatalog(first, async () => oversized);
    await cache.loadCatalog(second, async () => catalog(second));
    cache.flush();
    expect(cache.getCatalog(first)?.channels[0].title.length).toBe(800_000);
    expect([...values.values()].join("").length).toBeLessThan(1_500_000);
    const reloaded = makeCache();
    reloaded.setSession("test-user", expiresAt);
    expect(Boolean(reloaded.getCatalog(first))).toBe(false);
    expect(reloaded.getCatalog(second)).not.toBeNull();
  });
});
