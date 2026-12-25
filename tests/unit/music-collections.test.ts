import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const {
  createMusicCollections,
  createMusicEntityLikes,
  MUSIC_ENTITY_LIKE_KIND,
  normalizeCollectionName,
  isMusicCollectionTrackId,
  normalizeMusicEntityType,
  isMusicEntityId,
  normalizeMusicEntitySnapshot,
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

function makeEntity(overrides: any = {}) {
  return {
    entityType: "artist",
    entityId: "artist-1",
    title: "周杰伦",
    artist: "周杰伦",
    artwork: "https://img.example/artist.jpg",
    description: "华语流行歌手",
    trackCount: 42,
    platform: "qishui",
    protocol: "musicfree",
    ...overrides,
  };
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

  it("收藏夹兼容旧曲目与实体成员，按位置读取且旧记录字段形状不变", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T01:00:00.000Z"));
    const sync = createFakeSync();
    const collections = createMusicCollections({ sync, api: createApi() });
    const first = collections.create("混合收藏");
    vi.setSystemTime(new Date("2026-12-26T01:00:01.000Z"));
    const second = collections.create("私人收藏");
    const track1 = validTrackId(1);
    const track2 = validTrackId(2);

    vi.setSystemTime(new Date("2026-12-26T01:00:02.000Z"));
    expect(collections.addTrack(first.id, track1)).toBe(true);
    vi.setSystemTime(new Date("2026-12-26T01:00:03.000Z"));
    expect(collections.addEntity(first.id, makeEntity())).toBe(true);
    vi.setSystemTime(new Date("2026-12-26T01:00:04.000Z"));
    expect(collections.addTrack(first.id, track2)).toBe(true);
    vi.setSystemTime(new Date("2026-12-26T01:00:05.000Z"));
    expect(collections.addEntity(first.id, makeEntity({
      entityType: "album",
      entityId: "album-1",
      title: "叶惠美",
      artwork: "/assets/album.jpg",
      trackCount: 11,
    }))).toBe(true);

    const itemPutsBeforeDuplicate = sync.put.mock.calls
      .filter(([kind]: any[]) => kind === "musicCollectionItem").length;
    expect(collections.addEntity(first.id, makeEntity())).toBe(true);
    const itemPutsAfterDuplicate = sync.put.mock.calls
      .filter(([kind]: any[]) => kind === "musicCollectionItem").length;
    expect(itemPutsAfterDuplicate).toBe(itemPutsBeforeDuplicate);

    const detail = collections.get(first.id);
    expect(detail.trackIds).toEqual([track1, track2]);
    expect(detail.entities).toEqual([
      {
        entityType: "artist",
        entityId: "artist-1",
        title: "周杰伦",
        artist: "周杰伦",
        artwork: "https://img.example/artist.jpg",
        description: "华语流行歌手",
        trackCount: 42,
        platform: "qishui",
        protocol: "musicfree",
        addedAt: Date.parse("2026-12-26T01:00:03.000Z"),
      },
      {
        entityType: "album",
        entityId: "album-1",
        title: "叶惠美",
        artist: "周杰伦",
        artwork: "/assets/album.jpg",
        description: "华语流行歌手",
        trackCount: 11,
        platform: "qishui",
        protocol: "musicfree",
        addedAt: Date.parse("2026-12-26T01:00:05.000Z"),
      },
    ]);
    expect(detail.trackIds).not.toContain("artist-1");
    expect(detail.trackIds).not.toContain("album-1");
    expect(collections.list().find((item: any) => item.id === first.id)).toMatchObject({
      trackCount: 2,
      entityCount: 2,
      itemCount: 4,
    });

    const storedItems = [...sync.data.get("musicCollectionItem").values()]
      .filter((item: any) => item.collectionId === first.id)
      .sort((a: any, b: any) => a.position - b.position);
    const storedTracks = storedItems.filter((item: any) => item.trackId);
    const storedEntities = storedItems.filter((item: any) => item.entityType);
    for (const item of storedTracks) {
      expect(Object.keys(item).sort()).toEqual(["addedAt", "collectionId", "id", "position", "trackId"]);
    }
    expect(storedEntities).toHaveLength(2);
    expect(storedEntities[0].id).toBe(first.id + ":artist:artist-1");
    for (const item of storedEntities) {
      expect(Object.keys(item).sort()).toEqual([
        "addedAt", "artist", "artwork", "collectionId", "description", "entityId",
        "entityType", "id", "platform", "position", "protocol", "title", "trackCount",
      ]);
    }

    const privateEntity = makeEntity({
      entityType: "playlist",
      entityId: "playlist-private-1",
      title: "私密字段测试",
      url: "https://secret.example/private-stream",
      headers: { Authorization: "Bearer tok-secret" },
      token: "tok-secret",
      meta: { private: "meta-secret" },
      scriptId: "script-secret",
      streamUrl: "https://stream.secret/private",
    });
    expect(collections.addEntity(second.id, privateEntity)).toBe(true);
    const storedPrivate = [...sync.data.get("musicCollectionItem").values()]
      .find((item: any) => item.collectionId === second.id && item.entityId === "playlist-private-1");
    const privateJson = JSON.stringify(storedPrivate);
    for (const forbidden of [
      "secret.example", "tok-secret", "meta-secret", "script-secret",
      "stream.secret", "headers", "token", "meta", "scriptId", "streamUrl", "url\":",
    ]) {
      expect(privateJson).not.toContain(forbidden);
    }

    expect(collections.addEntity(first.id, makeEntity({ entityType: "track" }))).toBe(false);
    expect(collections.addEntity(first.id, makeEntity({ entityId: "https://evil.example/id" }))).toBe(false);
    expect(collections.addEntity(first.id, makeEntity({ title: "   " }))).toBe(false);
    expect(collections.addEntity(first.id, makeEntity({
      entityType: "album", entityId: "album-bad", artwork: "javascript:alert(1)",
    }))).toBe(false);
    expect(collections.addEntity("mc_missing", makeEntity({ entityId: "artist-missing" }))).toBe(false);

    const huge = makeEntity({
      entityType: "album",
      entityId: "album-huge",
      title: "标题".repeat(400),
      artist: "作者".repeat(400),
      description: "简介".repeat(1200),
      artwork: "https://img.example/" + "a".repeat(700),
      platform: "P".repeat(200),
      protocol: "Q".repeat(200),
    });
    expect(collections.addEntity(second.id, huge)).toBe(true);
    const hugeStored = [...sync.data.get("musicCollectionItem").values()]
      .find((item: any) => item.collectionId === second.id && item.entityId === "album-huge");
    expect(byteLength(hugeStored)).toBeLessThanOrEqual(8192);
    expect(Array.from(hugeStored.title).length).toBeLessThanOrEqual(200);
    expect(Array.from(hugeStored.description).length).toBeLessThanOrEqual(800);
  });

  it("实体移出、曲目重排隔离与收藏夹删除级联清理两类成员", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T02:00:00.000Z"));
    const sync = createFakeSync();
    const collections = createMusicCollections({ sync, api: createApi() });
    const first = collections.create("通勤");
    vi.setSystemTime(new Date("2026-12-26T02:00:01.000Z"));
    const second = collections.create("跑步");
    const track1 = validTrackId(1);
    const track2 = validTrackId(2);
    const track3 = validTrackId(3);

    expect(collections.addTrack(first.id, track1)).toBe(true);
    expect(collections.addEntity(first.id, makeEntity())).toBe(true);
    expect(collections.addTrack(first.id, track2)).toBe(true);
    expect(collections.addEntity(first.id, makeEntity({
      entityType: "playlist",
      entityId: "playlist-1",
      title: "跑步歌单",
    }))).toBe(true);
    expect(collections.reorder(first.id, [track2, track1])).toBe(true);
    expect(collections.get(first.id).trackIds).toEqual([track2, track1]);
    expect(collections.get(first.id).entities.map((item: any) => item.entityId)).toEqual([
      "artist-1", "playlist-1",
    ]);

    expect(collections.removeEntity(first.id, "artist", "artist-1")).toBe(true);
    expect(sync.remove).toHaveBeenCalledWith("musicCollectionItem", first.id + ":artist:artist-1");
    expect(collections.get(first.id).entities.map((item: any) => item.entityId)).toEqual(["playlist-1"]);
    const removalsAfterFirst = sync.remove.mock.calls.length;
    expect(collections.removeEntity(first.id, "artist", "artist-1")).toBe(true);
    expect(sync.remove.mock.calls.length).toBe(removalsAfterFirst);
    expect(collections.removeEntity(first.id, "track", "artist-1")).toBe(false);
    expect(collections.removeEntity(first.id, "artist", "https://evil.example/id")).toBe(false);
    expect(collections.removeEntity("mc_missing", "artist", "artist-1")).toBe(false);

    expect(collections.addTrack(second.id, track3)).toBe(true);
    expect(collections.addEntity(second.id, makeEntity({
      entityType: "album",
      entityId: "album-keep",
      title: "保留专辑",
    }))).toBe(true);
    const removeCallsBeforeCascade = sync.remove.mock.calls.length;
    expect(collections.remove(first.id)).toBe(true);

    const cascadeIds = sync.remove.mock.calls.slice(removeCallsBeforeCascade)
      .filter(([kind, id]: any[]) => kind === "musicCollectionItem" && String(id).startsWith(first.id + ":"))
      .map(([, id]: any[]) => id);
    expect(new Set(cascadeIds)).toEqual(new Set([
      first.id + ":" + track1,
      first.id + ":" + track2,
      first.id + ":playlist:playlist-1",
    ]));
    const remaining = collections.get(second.id);
    expect(remaining.trackIds).toEqual([track3]);
    expect(remaining.entities.map((item: any) => item.entityId)).toEqual(["album-keep"]);
  });

  it("aggregate 跨收藏夹去重，并按实体类型汇总排序", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T03:00:00.000Z"));
    const sync = createFakeSync();
    const collections = createMusicCollections({ sync, api: createApi() });
    const first = collections.create("收藏夹一");
    vi.setSystemTime(new Date("2026-12-26T03:00:01.000Z"));
    const second = collections.create("收藏夹二");
    const track1 = validTrackId(1);
    const track2 = validTrackId(2);
    const track3 = validTrackId(3);

    expect(collections.addTrack(first.id, track1)).toBe(true);
    expect(collections.addTrack(first.id, track2)).toBe(true);
    expect(collections.addEntity(first.id, makeEntity({
      entityType: "album", entityId: "album-b", title: "专辑 B",
    }))).toBe(true);
    expect(collections.addEntity(first.id, makeEntity({
      entityType: "artist", entityId: "artist-a", title: "歌手 A",
    }))).toBe(true);
    expect(collections.addTrack(second.id, track2)).toBe(true);
    expect(collections.addTrack(second.id, track3)).toBe(true);
    expect(collections.addEntity(second.id, makeEntity({
      entityType: "artist", entityId: "artist-a", title: "歌手 A 重复",
    }))).toBe(true);
    expect(collections.addEntity(second.id, makeEntity({
      entityType: "playlist", entityId: "playlist-c", title: "歌单 C",
    }))).toBe(true);

    const aggregate = collections.aggregate();
    expect(aggregate.trackIds).toEqual([track1, track2, track3]);
    expect(aggregate.entities.map((item: any) => item.entityType)).toEqual([
      "artist", "album", "playlist",
    ]);
    expect(aggregate.entities.map((item: any) => item.entityId)).toEqual([
      "artist-a", "album-b", "playlist-c",
    ]);
    expect(aggregate.entities.find((item: any) => item.entityId === "artist-a").title).toBe("歌手 A");
    expect(JSON.stringify(aggregate.trackIds)).not.toContain("artist-a");
    expect(collections.aggregate()).toEqual(collections.aggregate());
  });

});


describe("music entity likes", () => {
  it("sync 不可用、异常或记录损坏时安全降级为空/false 且不抛出", () => {
    const missing = createMusicEntityLikes({ sync: null });
    expect(missing.available).toBe(false);
    expect(missing.list()).toEqual([]);
    expect(missing.isLiked(makeEntity())).toBe(false);
    expect(missing.toggleLike(makeEntity())).toBe(false);
    expect(typeof missing.subscribe(() => {})).toBe("function");
    expect(() => missing.destroy()).not.toThrow();
    expect(missing.available).toBe(false);

    const broken = createMusicEntityLikes({
      sync: {
        list: () => { throw new Error("offline"); },
        put: () => { throw new Error("offline"); },
        remove: () => { throw new Error("offline"); },
        subscribe: () => { throw new Error("offline"); },
      },
    });
    expect(broken.list()).toEqual([]);
    expect(broken.isLiked(makeEntity())).toBe(false);
    expect(broken.toggleLike(makeEntity())).toBe(false);
    expect(typeof broken.subscribe(() => {})).toBe("function");
    expect(() => broken.destroy()).not.toThrow();

    const sync = createFakeSync();
    const likes = createMusicEntityLikes({ sync });
    const valid = {
      id: "artist:artist-1",
      ...makeEntity(),
      addedAt: 1,
    };
    sync.data.set(MUSIC_ENTITY_LIKE_KIND, new Map<string, any>([
      ["bad-type", { ...valid, id: "track:artist-1", entityType: "track" }],
      ["bad-id", { ...valid, id: "artist:https://evil.example" }],
      ["bad-art", { ...valid, artwork: "javascript:alert(1)" }],
      ["bad-shape", { ...valid, id: "wrong-id" }],
      ["oversized", { ...valid, description: "x".repeat(9000) }],
      ["primitive", "not-an-object"],
    ]));
    sync.data.set("musicFav", new Map([["other", { id: "other", type: "music" }]]));
    expect(likes.list()).toEqual([]);
    expect(likes.isLiked({ entityType: "artist", entityId: "artist-1" })).toBe(false);
    expect(likes.toggleLike({ ...valid, artwork: "data:image/png;base64,abc" })).toBe(false);
  });

  it("实体喜欢加入、重复、取消、过滤、隐私清洗与同步 kind", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T04:00:00.000Z"));
    const sync = createFakeSync();
    const likes = createMusicEntityLikes({ sync });
    const artist = makeEntity({
      url: "https://secret.example/private",
      headers: { Authorization: "Bearer secret-token" },
      token: "secret-token",
      meta: { secret: "private-meta" },
      scriptId: "private-script",
    });

    expect(likes.available).toBe(true);
    expect(likes.toggleLike(artist)).toBe(true);
    expect(likes.isLiked({ entityType: "artist", entityId: "artist-1" })).toBe(true);
    expect(likes.isLiked("artist:artist-1")).toBe(true);
    const firstRecord = [...sync.data.get(MUSIC_ENTITY_LIKE_KIND)!.values()][0];
    expect(firstRecord).toEqual({
      id: "artist:artist-1",
      entityType: "artist",
      entityId: "artist-1",
      title: "周杰伦",
      artist: "周杰伦",
      artwork: "https://img.example/artist.jpg",
      description: "华语流行歌手",
      trackCount: 42,
      platform: "qishui",
      protocol: "musicfree",
      addedAt: Date.parse("2026-12-26T04:00:00.000Z"),
    });
    expect(Object.keys(firstRecord).sort()).toEqual([
      "addedAt", "artist", "artwork", "description", "entityId", "entityType",
      "id", "platform", "protocol", "title", "trackCount",
    ]);
    expect(JSON.stringify(firstRecord)).not.toMatch(/secret|headers|token|meta|scriptId|url":/);
    expect(sync.put.mock.calls.every(([kind]: any[]) => kind === MUSIC_ENTITY_LIKE_KIND)).toBe(true);

    vi.setSystemTime(new Date("2026-12-26T04:00:01.000Z"));
    expect(likes.toggleLike(makeEntity({
      entityType: "album", entityId: "album-1", title: "叶惠美",
    }))).toBe(true);
    vi.setSystemTime(new Date("2026-12-26T04:00:02.000Z"));
    expect(likes.toggleLike(makeEntity({
      entityType: "playlist", entityId: "playlist-1", title: "精选",
    }))).toBe(true);

    expect(likes.list().map((item: any) => item.entityType)).toEqual(["playlist", "album", "artist"]);
    expect(likes.list("album").map((item: any) => item.entityId)).toEqual(["album-1"]);
    expect(likes.list("track")).toEqual([]);

    const putsBeforeIdempotent = sync.put.mock.calls.length;
    expect(likes.toggleLike(artist, true)).toBe(true);
    expect(sync.put.mock.calls.length).toBe(putsBeforeIdempotent);
    expect(likes.toggleLike(artist, false)).toBe(false);
    expect(sync.remove).toHaveBeenCalledWith(MUSIC_ENTITY_LIKE_KIND, "artist:artist-1");
    expect(likes.isLiked({ entityType: "artist", entityId: "artist-1" })).toBe(false);

    expect(likes.toggleLike(artist)).toBe(true);
    expect(likes.toggleLike(artist)).toBe(false);
    expect(likes.toggleLike(artist)).toBe(true);
    const artistRows = [...sync.data.get(MUSIC_ENTITY_LIKE_KIND)!.values()]
      .filter((item: any) => item.id === "artist:artist-1");
    expect(artistRows).toHaveLength(1);
  });

  it("实体 ID、类型、标题、artwork、文本截断和 8 KiB 上限校验", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T05:00:00.000Z"));
    const sync = createFakeSync();
    const likes = createMusicEntityLikes({ sync });

    expect(normalizeMusicEntityType("Artist")).toBe("artist");
    expect(normalizeMusicEntityType("track")).toBe("");
    expect(isMusicEntityId("artist-1")).toBe(true);
    expect(isMusicEntityId("https://evil.example/id")).toBe(false);
    expect(normalizeMusicEntitySnapshot(makeEntity({ artwork: "/assets/cover.jpg" }))).not.toBeNull();

    for (const bad of [
      makeEntity({ entityType: "track", entityId: "track-1" }),
      makeEntity({ entityId: "" }),
      makeEntity({ entityId: "a".repeat(201) }),
      makeEntity({ entityId: "bad\nid" }),
      makeEntity({ entityId: "https://evil.example/id" }),
      makeEntity({ entityId: "//evil.example/id" }),
      makeEntity({ entityId: "javascript:alert(1)" }),
      makeEntity({ title: "   " }),
      makeEntity({ artwork: "javascript:alert(1)" }),
      makeEntity({ artwork: "data:image/png;base64,abc" }),
      makeEntity({ artwork: "//evil.example/cover.jpg" }),
      makeEntity({ artwork: "ftp://evil.example/cover.jpg" }),
      makeEntity({ artwork: "http://user:pass@example.com/cover.jpg" }),
    ]) {
      expect(likes.toggleLike(bad)).toBe(false);
    }
    expect(sync.put).not.toHaveBeenCalled();

    expect(likes.toggleLike(makeEntity({ entityId: "artist-relative", artwork: "/assets/a.jpg" }))).toBe(true);
    expect(likes.toggleLike(makeEntity({ entityId: "artist-relative-2", artwork: "assets/b.jpg" }))).toBe(true);
    expect(likes.toggleLike(makeEntity({ entityId: "artist-relative-3", artwork: "cover.jpg?v=2" }))).toBe(true);

    const huge = makeEntity({
      entityType: "playlist",
      entityId: "playlist-huge",
      title: "标题".repeat(400),
      artist: "作者".repeat(400),
      description: "简介".repeat(1200),
      artwork: "https://img.example/" + "a".repeat(700),
      platform: "P".repeat(200),
      protocol: "Q".repeat(200),
    });
    expect(likes.toggleLike(huge)).toBe(true);
    const stored = [...sync.data.get(MUSIC_ENTITY_LIKE_KIND)!.values()]
      .find((item: any) => item.entityId === "playlist-huge");
    expect(byteLength(stored)).toBeLessThanOrEqual(8192);
    expect(Array.from(stored.title).length).toBeLessThanOrEqual(200);
    expect(Array.from(stored.artist).length).toBeLessThanOrEqual(200);
    expect(Array.from(stored.description).length).toBeLessThanOrEqual(800);
    expect(stored.platform.length).toBeLessThanOrEqual(64);
    expect(stored.protocol.length).toBeLessThanOrEqual(64);
  });

  it("只订阅 musicEntityLike，destroy 清理 sync 订阅和监听", () => {
    const sync = createFakeSync();
    const likes = createMusicEntityLikes({ sync });
    const events: any[] = [];
    const unsubscribe = likes.subscribe((event: any) => events.push(event));

    sync.emit("musicFav");
    sync.emit("musicCollectionItem");
    expect(events).toHaveLength(0);

    sync.emitMany(["musicFav", MUSIC_ENTITY_LIKE_KIND]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kinds: [MUSIC_ENTITY_LIKE_KIND], available: true });

    likes.subscribe(() => { throw new Error("view failed"); });
    expect(likes.toggleLike(makeEntity())).toBe(true);
    expect(events).toHaveLength(2);

    unsubscribe();
    const afterUnsubscribe = events.length;
    sync.emit(MUSIC_ENTITY_LIKE_KIND);
    expect(events).toHaveLength(afterUnsubscribe);

    likes.destroy();
    expect(sync.listeners.size).toBe(0);
    expect(likes.available).toBe(false);
    expect(likes.list()).toEqual([]);
    expect(likes.isLiked(makeEntity())).toBe(false);
    expect(likes.toggleLike(makeEntity())).toBe(false);
    const afterDestroy = vi.fn();
    expect(typeof likes.subscribe(afterDestroy)).toBe("function");
    sync.emit(MUSIC_ENTITY_LIKE_KIND);
    expect(afterDestroy).not.toHaveBeenCalled();
  });
});
