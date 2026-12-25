import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const {
  createMusicCollections,
  normalizeCollectionName,
  isMusicCollectionTrackId,
}: any = await import(
  pathToFileURL(resolve("public/assets/music-collections.js")).href
);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function byteLength(value: any) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function createFakeSync() {
  const data = new Map<string, Map<string, any>>();
  const listeners = new Set<(kinds: Set<string>) => void>();
  const table = (kind: string) => {
    if (!data.has(kind)) data.set(kind, new Map());
    return data.get(kind)!;
  };
  const sync: any = {
    data,
    listeners,
    list: vi.fn((kind: string) => [...table(kind).values()].map(clone)),
    put: vi.fn((kind: string, value: any) => {
      if (!value || typeof value.id !== "string" || !value.id || byteLength(value) > 8192) return false;
      table(kind).set(value.id, clone(value));
      return true;
    }),
    remove: vi.fn((kind: string, id: string) => {
      data.get(kind)?.delete(id);
      return true;
    }),
    subscribe: vi.fn((listener: (kinds: Set<string>) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emit(kind: string) {
      const kinds = new Set([kind]);
      for (const listener of [...listeners]) listener(kinds);
    },
    emitMany(kinds: string[]) {
      const set = new Set(kinds);
      for (const listener of [...listeners]) listener(set);
    },
  };
  return sync;
}

function validTrackId(index: number) {
  return "mu_" + index.toString(16).padStart(32, "0");
}

function createApi(source: any[] = []) {
  const byId = new Map(source.map(track => [track.id, track]));
  return vi.fn(async (path: string) => {
    const url = new URL(path, "https://mytv.test");
    if (url.pathname !== "/api/music/tracks") throw new Error("unexpected request " + path);
    const raw = url.searchParams.get("ids") || "";
    const ids = raw ? raw.split(",").filter(Boolean) : [];
    return { tracks: ids.map(id => byId.get(id)).filter(Boolean).map(clone) };
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("music collections service", () => {
  it("sync 不可用或异常时安全降级为空列表/false", async () => {
    const api = createApi();
    const missing = createMusicCollections({ sync: null, api });
    expect(missing.available).toBe(false);
    expect(missing.list()).toEqual([]);
    expect(missing.get("mc_any")).toBeNull();
    expect(missing.create("通勤歌单")).toBe(false);
    expect(missing.rename("mc_any", "新名字")).toBe(false);
    expect(missing.remove("mc_any")).toBe(false);
    expect(missing.addTrack("mc_any", validTrackId(1))).toBe(false);
    expect(missing.removeTrack("mc_any", validTrackId(1))).toBe(false);
    expect(missing.reorder("mc_any", [])).toBe(false);
    expect(await missing.resolveTracks([])).toEqual([]);
    expect(typeof missing.subscribe(() => {})).toBe("function");
    expect(() => missing.destroy()).not.toThrow();
    expect(missing.available).toBe(false);

    const broken = createMusicCollections({
      sync: {
        list: () => { throw new Error("offline"); },
        put: () => { throw new Error("offline"); },
        remove: () => { throw new Error("offline"); },
        subscribe: () => { throw new Error("offline"); },
      },
      api,
    });
    expect(broken.list()).toEqual([]);
    expect(broken.get("mc_any")).toBeNull();
    expect(broken.create("通勤歌单")).toBe(false);
    expect(broken.rename("mc_any", "新名字")).toBe(false);
    expect(broken.remove("mc_any")).toBe(false);
    expect(broken.addTrack("mc_any", validTrackId(1))).toBe(false);
    expect(broken.removeTrack("mc_any", validTrackId(1))).toBe(false);
    expect(broken.reorder("mc_any", [])).toBe(false);
    expect(() => broken.destroy()).not.toThrow();
  });

  it("创建、重命名、列表排序、读取以及名称和 trackId 校验", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));
    const sync = createFakeSync();
    const collections = createMusicCollections({ sync, api: createApi() });

    expect(collections.available).toBe(true);
    expect(collections.list()).toEqual([]);
    expect(normalizeCollectionName("  通勤歌单  ")).toBe("通勤歌单");
    expect(normalizeCollectionName("")).toBeNull();
    expect(normalizeCollectionName("a".repeat(60))).toBe("a".repeat(60));
    expect(normalizeCollectionName("a".repeat(61))).toBeNull();
    expect(normalizeCollectionName("bad\nname")).toBeNull();
    expect(normalizeCollectionName("bad\tname")).toBeNull();
    expect(normalizeCollectionName(123)).toBeNull();
    expect(isMusicCollectionTrackId(validTrackId(1))).toBe(true);
    expect(isMusicCollectionTrackId("mu_track_1")).toBe(false);
    expect(isMusicCollectionTrackId("mu_" + "A".repeat(32))).toBe(false);
    expect(isMusicCollectionTrackId("mu_" + "1".repeat(31))).toBe(false);
    expect(isMusicCollectionTrackId("xx_" + "1".repeat(32))).toBe(false);

    expect(collections.create("   ")).toBe(false);
    expect(collections.create("bad\nname")).toBe(false);
    expect(collections.create("a".repeat(61))).toBe(false);

    const first = collections.create("  通勤歌单  ");
    expect(first).toMatchObject({ name: "通勤歌单", trackIds: [] });
    expect(first.id).toMatch(/^mc_/);
    expect(first.updatedAt).toBe(Date.parse("2026-12-26T00:00:00.000Z"));

    vi.setSystemTime(new Date("2026-12-26T00:00:01.000Z"));
    const second = collections.create("睡前");
    expect(collections.list().map((item: any) => item.id)).toEqual([second.id, first.id]);
    expect(collections.list()[0]).toMatchObject({
      id: second.id,
      name: "睡前",
      trackCount: 0,
      updatedAt: Date.parse("2026-12-26T00:00:01.000Z"),
    });

    expect(collections.rename(first.id, "  上班路上  ")).toBe(true);
    expect(collections.rename(first.id, "")).toBe(false);
    expect(collections.rename(first.id, "a".repeat(61))).toBe(false);
    expect(collections.rename(first.id, "bad\nname")).toBe(false);
    expect(collections.rename("mc_missing", "新名字")).toBe(false);
    const reopened = collections.get(first.id);
    expect(reopened).toMatchObject({ id: first.id, name: "上班路上", trackIds: [] });
    expect(reopened?.updatedAt).toBeGreaterThan(second.updatedAt);
    expect(collections.get(second.id)).toMatchObject({ id: second.id, name: "睡前", trackIds: [] });
    expect(collections.get("mc_missing")).toBeNull();
    expect(collections.list()[0].id).toBe(first.id);

    expect(collections.remove(first.id)).toBe(true);
    expect(collections.get(first.id)).toBeNull();
    expect(collections.remove(first.id)).toBe(false);
    expect(collections.list().map((item: any) => item.id)).toEqual([second.id]);
  });

  it("加入去重、排序、移出、删除级联，并且只持久化标识和位置", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));
    const sync = createFakeSync();
    const collections = createMusicCollections({ sync, api: createApi() });
    const first = collections.create("通勤歌单");
    const second = collections.create("跑步");

    expect(collections.addTrack(first.id, "mu_track_1")).toBe(false);
    expect(collections.addTrack(first.id, "mu_" + "A".repeat(32))).toBe(false);
    expect(collections.addTrack("mc_missing", validTrackId(1))).toBe(false);

    const track1 = validTrackId(1);
    const track2 = validTrackId(2);
    const track3 = validTrackId(3);
    expect(collections.addTrack(first.id, track1)).toBe(true);
    vi.setSystemTime(new Date("2026-12-26T00:00:01.000Z"));
    expect(collections.addTrack(first.id, track2)).toBe(true);
    vi.setSystemTime(new Date("2026-12-26T00:00:02.000Z"));
    expect(collections.addTrack(first.id, track3)).toBe(true);
    expect(collections.get(first.id).trackIds).toEqual([track1, track2, track3]);
    expect(collections.addTrack(second.id, track1)).toBe(true);

    const itemCallsBeforeDuplicate = sync.put.mock.calls.filter(([kind]: any[]) => kind === "musicCollectionItem").length;
    expect(collections.addTrack(first.id, track2)).toBe(true);
    const itemCallsAfterDuplicate = sync.put.mock.calls.filter(([kind]: any[]) => kind === "musicCollectionItem").length;
    expect(itemCallsAfterDuplicate).toBe(itemCallsBeforeDuplicate);
    expect(collections.list().find((item: any) => item.id === first.id).trackCount).toBe(3);

    expect(collections.reorder(first.id, [track3, track1, "mu_" + "f".repeat(32), track3])).toBe(true);
    expect(collections.get(first.id).trackIds).toEqual([track3, track1, track2]);
    const itemsForFirst = [...sync.data.get("musicCollectionItem").values()]
      .filter((item: any) => item.collectionId === first.id)
      .sort((a: any, b: any) => a.position - b.position);
    expect(itemsForFirst.map((item: any) => [item.trackId, item.position])).toEqual([
      [track3, 0],
      [track1, 1],
      [track2, 2],
    ]);
    for (const item of itemsForFirst) {
      expect(Object.keys(item).sort()).toEqual(["addedAt", "collectionId", "id", "position", "trackId"]);
      expect(JSON.stringify(item)).not.toContain("title");
      expect(item.id).toBe(first.id + ":" + item.trackId);
    }

    expect(collections.removeTrack(first.id, track2)).toBe(true);
    expect(collections.get(first.id).trackIds).toEqual([track3, track1]);
    expect(collections.removeTrack(first.id, track2)).toBe(true);
    expect(collections.removeTrack("mc_missing", track1)).toBe(false);

    expect(collections.remove(first.id)).toBe(true);
    expect(collections.get(first.id)).toBeNull();
    expect([...sync.data.get("musicCollection").values()].map((item: any) => item.id)).toEqual([second.id]);
    const remainingItems = [...sync.data.get("musicCollectionItem").values()];
    expect(remainingItems).toHaveLength(1);
    expect(remainingItems[0]).toMatchObject({ collectionId: second.id, trackId: track1 });
    expect(collections.get(second.id).trackIds).toEqual([track1]);
    const cascadeRemovals = sync.remove.mock.calls
      .filter(([kind, id]: any[]) => kind === "musicCollectionItem" && id.startsWith(first.id + ":"))
      .map(([, id]: any[]) => id);
    expect(new Set(cascadeRemovals)).toEqual(new Set([
      first.id + ":" + track1,
      first.id + ":" + track2,
      first.id + ":" + track3,
    ]));
  });

  it("resolveTracks 按 100 个一批请求并保持请求顺序", async () => {
    const source = Array.from({ length: 205 }, (_, index) => ({
      id: validTrackId(index + 1),
      title: "歌曲 " + (index + 1),
    }));
    const byId = new Map(source.map(track => [track.id, track]));
    const calls: string[][] = [];
    const api = vi.fn(async (path: string) => {
      const url = new URL(path, "https://mytv.test");
      const ids = (url.searchParams.get("ids") || "").split(",").filter(Boolean);
      calls.push(ids);
      // Deliberately return each batch in reverse order to prove the service
      // restores the caller's requested order.
      return { tracks: ids.slice().reverse().map(id => byId.get(id)).filter(Boolean) };
    });
    const collections = createMusicCollections({ sync: createFakeSync(), api });
    const requested = source.map(track => track.id);
    const result = await collections.resolveTracks([...requested, requested[0], "mu_track_1", "bad"]);
    expect(calls.map(batch => batch.length)).toEqual([100, 100, 5]);
    expect(calls.flat()).toEqual(requested);
    expect(result.map((track: any) => track.id)).toEqual(requested);
    expect(api).toHaveBeenCalledTimes(3);
    for (const call of api.mock.calls) {
      const url = new URL(call[0], "https://mytv.test");
      expect(url.pathname).toBe("/api/music/tracks");
      expect((url.searchParams.get("ids") || "").split(",").length).toBeLessThanOrEqual(100);
    }

    const emptyApi = createApi(source);
    const empty = createMusicCollections({ sync: createFakeSync(), api: emptyApi });
    expect(await empty.resolveTracks([])).toEqual([]);
    expect(await empty.resolveTracks(["mu_track_1", "bad"])).toEqual([]);
    expect(emptyApi).not.toHaveBeenCalled();
  });

  it("resolveTracks 遇到接口异常时返回可处理的 rejected Promise", async () => {
    const api = vi.fn(async () => {
      throw Object.assign(new Error("tracks unavailable"), { status: 503 });
    });
    const collections = createMusicCollections({ sync: createFakeSync(), api });
    await expect(collections.resolveTracks([validTrackId(1)])).rejects.toThrow("tracks unavailable");
  });

  it("subscribe 只监听 musicCollection/musicCollectionItem，destroy 清理全部订阅", () => {
    const sync = createFakeSync();
    const collections = createMusicCollections({ sync, api: createApi() });
    const events: any[] = [];
    const unsubscribe = collections.subscribe((event: any) => events.push(event));

    sync.emit("musicFav");
    sync.emit("musicRecent");
    expect(events).toHaveLength(0);
    sync.emit("musicCollection");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kinds: ["musicCollection"], available: true });
    sync.emitMany(["musicCollection", "musicCollectionItem", "musicFav"]);
    expect(events).toHaveLength(2);
    expect(events[1].kinds).toEqual(["musicCollection", "musicCollectionItem"]);

    const created = collections.create("通勤歌单");
    expect(events).toHaveLength(3);
    expect(events[2].kinds).toEqual(["musicCollection"]);

    collections.subscribe(() => { throw new Error("view failed"); });
    expect(collections.addTrack(created.id, validTrackId(1))).toBe(true);
    expect(events).toHaveLength(4);

    unsubscribe();
    const countAfterUnsubscribe = events.length;
    sync.emit("musicCollectionItem");
    expect(events).toHaveLength(countAfterUnsubscribe);

    collections.destroy();
    expect(sync.listeners.size).toBe(0);
    expect(collections.available).toBe(false);
    expect(collections.list()).toEqual([]);
    expect(collections.create("销毁后")).toBe(false);
    const afterDestroy = vi.fn();
    expect(typeof collections.subscribe(afterDestroy)).toBe("function");
    sync.emit("musicCollection");
    expect(afterDestroy).not.toHaveBeenCalled();
  });
});
