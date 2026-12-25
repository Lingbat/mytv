import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

const { createAudioLibrary, safeItem, AUDIO_LIBRARY_KINDS }: any = await import(
  pathToFileURL(resolve("public/assets/audio-library.js")).href
);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function byteLength(value: any) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function radio(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    type: "radio",
    title: `城市电台 ${id}`,
    sourceId: "builtin:test",
    sourceItemId: `native-${id}`,
    isLive: true,
    capabilities: {
      seekable: false,
      hasLyrics: false,
      hasQualityOptions: false,
      hasAlternativeStreams: true,
    },
    artwork: "",
    artist: "",
    album: "",
    duration: null,
    streams: [
      { id: `str_${id}`, codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false },
    ],
    countryCode: "CN",
    countryName: "中国",
    region: "华东",
    city: "上海",
    languages: ["中文"],
    genres: ["新闻"],
    frequency: "99.0 MHz",
    tags: ["城市"],
    ...overrides,
  };
}

function createFakeSync() {
  const data = new Map<string, Map<string, any>>();
  const listeners = new Set<(kinds: Set<string>) => void>();
  const table = (kind: string) => {
    if (!data.has(kind)) data.set(kind, new Map());
    return data.get(kind)!;
  };
  const api: any = {
    data,
    listeners,
    list: vi.fn((kind: string) => {
      const rows = [...(data.get(kind)?.values() ?? [])].reverse();
      return rows.map(clone);
    }),
    put: vi.fn((kind: string, value: any) => {
      if (!value || typeof value.id !== "string" || !value.id || byteLength(value) > 8192) return false;
      const rows = table(kind);
      if (rows.has(value.id)) rows.delete(value.id);
      rows.set(value.id, clone(value));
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
  };
  return api;
}

function createFakeSession(initial: Record<string, any> = {}) {
  let state: any = {
    status: "idle",
    current: null,
    queue: [],
    index: -1,
    volume: 1,
    muted: false,
    ...initial,
  };
  const listeners = new Set<(state: any) => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener(clone(state));
  };
  const api: any = {
    listeners,
    setQueue: vi.fn(async (items: any[], index: number, _options: any = {}) => {
      state.queue = Array.isArray(items) ? clone(items) : [];
      state.index = Number.isInteger(index) && state.queue.length
        ? Math.min(Math.max(0, index), state.queue.length - 1)
        : (state.queue.length ? 0 : -1);
      state.current = state.index >= 0 ? clone(state.queue[state.index]) : null;
      state.status = "idle";
      emit();
    }),
    getState: vi.fn(() => clone(state)),
    subscribe: vi.fn((listener: (state: any) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emit(patch: Record<string, any> = {}) {
      state = { ...state, ...patch };
      emit();
    },
    close() {
      state = { ...state, status: "idle", current: null, queue: [], index: -1 };
      emit();
    },
  };
  return api;
}

describe("audio-library", () => {
  it("safeItem 保留公开字段和受限展示元数据，且不写入 URL/headers/token", () => {
    const input = radio("rst_safe", {
      artwork: "https://img.example/secret-cover.png",
      url: "https://cdn.example/live?token=SECRET_TOKEN",
      streamUrl: "https://cdn.example/second",
      headers: { Authorization: "Bearer HEADER_SECRET" },
      token: "SECRET_TOKEN",
      leaseId: "lease-SECRET",
      countryCode: "C".repeat(120),
      countryName: "国".repeat(120),
      region: "华东地区",
      city: "上海",
      frequency: "FM 99.0 MHz",
      languages: ["中文", "English", "中文", ...Array.from({ length: 12 }, (_, index) => `语言-${index}-${"x".repeat(120)}`)],
      genres: Array.from({ length: 12 }, (_, index) => `类型-${index}-${"y".repeat(120)}`),
      tags: Array.from({ length: 12 }, (_, index) => `标签-${index}-${"z".repeat(120)}`),
      streams: [
        {
          id: "str_public",
          codec: "mp3",
          bitrateKbps: 128,
          protocol: "progressive",
          hls: false,
          url: "https://cdn.example/stream?token=SECRET_TOKEN",
          headers: { "X-Token": "HEADER_SECRET" },
          token: "SECRET_TOKEN",
        },
        {
          id: "https://cdn.example/not-an-id",
          codec: "aac",
          protocol: "hls",
        },
      ],
    });

    const item = safeItem(input);
    expect(item).not.toBeNull();
    expect(item.id).toBe("rst_safe");
    expect(item.type).toBe("radio");
    expect(item.title).toBe("城市电台 rst_safe");
    expect(item.sourceId).toBe("builtin:test");
    expect(item.sourceItemId).toBe("native-rst_safe");
    expect(item.isLive).toBe(true);
    expect(item.capabilities).toEqual(input.capabilities);
    expect(item.artist).toBe("");
    expect(item.album).toBe("");
    expect(item.duration).toBeNull();
    expect(item.streams).toHaveLength(1);
    expect(item.streams[0]).toEqual({
      id: "str_public",
      codec: "mp3",
      bitrateKbps: 128,
      protocol: "progressive",
      hls: false,
    });
    expect(item.artwork).toBe("");
    expect(item.countryCode).toHaveLength(80);
    expect(item.countryName).toHaveLength(80);
    expect(item.region).toBe("华东地区");
    expect(item.city).toBe("上海");
    expect(item.frequency).toBe("FM 99.0 MHz");
    for (const key of ["languages", "genres", "tags"]) {
      expect(item[key].length).toBeLessThanOrEqual(8);
      expect(item[key].length).toBeGreaterThan(0);
      for (const entry of item[key]) expect(entry.length).toBeLessThanOrEqual(80);
    }
    expect(item.languages.slice(0, 2)).toEqual(["中文", "English"]);
    expect(item.languages[2]).toMatch(/^语言-0-/);
    expect(byteLength(item)).toBeLessThanOrEqual(8192);

    const serialized = JSON.stringify(item);
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("SECRET_TOKEN");
    expect(serialized).not.toContain("HEADER_SECRET");
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("headers");
    expect(serialized).not.toContain("token");
    expect(serialized).not.toContain("leaseId");
  });

  it("收藏支持增删、按最近添加排序，并保持每条 sync 记录的 id 与字节约束", () => {
    let now = 1000;
    const sync = createFakeSync();
    const library = createAudioLibrary({ sync, clock: () => now });
    const a = radio("rst_a");
    const b = radio("rst_b", { countryName: "日本", languages: ["日本語"] });
    const c = radio("rst_c");

    expect(library.available).toBe(true);
    expect(library.getFavorites()).toEqual([]);
    expect(library.isFavorite(a)).toBe(false);

    expect(library.toggleFavorite(a)).toBe(true);
    now = 2000;
    expect(library.toggleFavorite(b)).toBe(true);
    now = 3000;
    expect(library.toggleFavorite(c)).toBe(true);

    expect(library.getFavorites().map((item: any) => item.id)).toEqual(["rst_c", "rst_b", "rst_a"]);
    expect(library.isFavorite("rst_b")).toBe(true);
    expect(library.getFavorites()[1].countryName).toBe("日本");
    expect(library.getFavorites()[1].languages).toEqual(["日本語"]);
    const reloaded = createAudioLibrary({ sync });
    expect(reloaded.getFavorites()[1].countryName).toBe("日本");
    expect(reloaded.getFavorites()[1].languages).toEqual(["日本語"]);

    const favorites = sync.data.get(AUDIO_LIBRARY_KINDS.favorite);
    expect(favorites.size).toBe(3);
    for (const [id, record] of favorites) {
      expect(record.id).toBe(id);
      expect(byteLength(record)).toBeLessThanOrEqual(8192);
    }

    expect(library.toggleFavorite(b)).toBe(false);
    expect(library.isFavorite(b)).toBe(false);
    expect(library.getFavorites().map((item: any) => item.id)).toEqual(["rst_c", "rst_a"]);
    expect(favorites.has("rst_b")).toBe(false);

    now = 4000;
    expect(library.toggleFavorite(b)).toBe(true);
    expect(library.getFavorites().map((item: any) => item.id)).toEqual(["rst_b", "rst_c", "rst_a"]);
  });

  it("最近收听只在真实 status=playing 转换时记录，不把点击或 buffering 当成已播", () => {
    let now = 10;
    const sync = createFakeSync();
    const session = createFakeSession();
    const library = createAudioLibrary({ sync, session, clock: () => (now += 10) });
    const a = radio("rst_a");
    const b = radio("rst_b");
    const putRecent = () => sync.put.mock.calls.filter(([kind]: any[]) => kind === AUDIO_LIBRARY_KINDS.recent).length;

    // 点击/准备播放：current 已切换但还只是 buffering。
    session.emit({ status: "buffering", current: a, queue: [a], index: 0 });
    expect(library.getRecent()).toEqual([]);
    expect(putRecent()).toBe(0);

    // 真正进入 playing 才记录。
    session.emit({ status: "playing" });
    expect(library.getRecent().map((item: any) => item.id)).toEqual(["rst_a"]);
    expect(putRecent()).toBe(1);

    // 首次播放后再次收到 playing（例如音量变化）不能重复写入。
    session.emit({ status: "playing", volume: 0.5 });
    expect(putRecent()).toBe(1);

    // 暂停后重新真正开播，是同一条记录的更新而不是重复条目。
    session.emit({ status: "paused" });
    session.emit({ status: "playing" });
    expect(library.getRecent().map((item: any) => item.id)).toEqual(["rst_a"]);
    expect(sync.data.get(AUDIO_LIBRARY_KINDS.recent).size).toBe(1);
    expect(putRecent()).toBe(2);

    // 只切到 b 但没有进入 playing，不算听过。
    session.emit({ status: "buffering", current: b, queue: [a, b], index: 1 });
    session.emit({ status: "paused" });
    expect(library.getRecent().map((item: any) => item.id)).toEqual(["rst_a"]);
    expect(putRecent()).toBe(2);

    session.emit({ status: "playing" });
    expect(library.getRecent().map((item: any) => item.id)).toEqual(["rst_b", "rst_a"]);
    expect(putRecent()).toBe(3);
  });

  it("最近收听遵守 maxRecent，重复播放会置顶并淘汰最旧记录", () => {
    let now = 100;
    const sync = createFakeSync();
    const library = createAudioLibrary({ sync, maxRecent: 2, clock: () => (now += 100) });
    const a = radio("rst_a");
    const b = radio("rst_b");
    const c = radio("rst_c");

    expect(library.recordRecent(a)).toBe(true);
    expect(library.recordRecent(b)).toBe(true);
    expect(library.recordRecent(c)).toBe(true);

    expect(library.getRecent().map((item: any) => item.id)).toEqual(["rst_c", "rst_b"]);
    expect([...sync.data.get(AUDIO_LIBRARY_KINDS.recent).keys()].sort()).toEqual(["rst_b", "rst_c"]);

    expect(library.recordRecent(b)).toBe(true);
    expect(library.getRecent().map((item: any) => item.id)).toEqual(["rst_b", "rst_c"]);
    expect([...sync.data.get(AUDIO_LIBRARY_KINDS.recent).keys()].sort()).toEqual(["rst_b", "rst_c"]);
  });

  it("队列随 session 状态保存，可通过 setQueue(..., {autoplay:false}) 恢复并限制长度", async () => {
    const sync = createFakeSync();
    const session = createFakeSession();
    const library = createAudioLibrary({ sync, session, maxQueue: 3 });
    const items = ["rst_a", "rst_b", "rst_c", "rst_d", "rst_e"].map(id => radio(id));

    session.emit({ status: "idle", queue: items, index: 3, current: items[3] });

    expect(library.getQueue().map((item: any) => item.id)).toEqual(["rst_c", "rst_d", "rst_e"]);
    expect(library.getQueueIndex()).toBe(1);
    const saved = [...(sync.data.get(AUDIO_LIBRARY_KINDS.queue)?.values() ?? [])];
    expect(saved).toHaveLength(3);
    expect(saved.filter((record: any) => record.active).map((record: any) => record.id)).toEqual(["rst_d"]);
    for (const record of saved) {
      expect(record.id).toBeDefined();
      expect(byteLength(record)).toBeLessThanOrEqual(8192);
      expect(record.position).toBeGreaterThanOrEqual(0);
    }

    const restoredSession = createFakeSession();
    const restoredLibrary = createAudioLibrary({ sync, session: restoredSession, maxQueue: 3 });
    expect(await restoredLibrary.restoreQueue()).toBe(true);
    expect(restoredSession.setQueue).toHaveBeenCalledTimes(1);
    expect(restoredSession.setQueue).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: "rst_c" }),
        expect.objectContaining({ id: "rst_d" }),
        expect.objectContaining({ id: "rst_e" }),
      ]),
      1,
      { autoplay: false },
    );
    expect(restoredSession.setQueue.mock.calls[0][0].map((item: any) => item.id)).toEqual(["rst_c", "rst_d", "rst_e"]);
    expect(restoredSession.getState().status).toBe("idle");

    // 清空 session 队列时同步清理已保存的队列记录。
    session.emit({ status: "idle", queue: [], index: -1, current: null });
    expect(library.getQueue()).toEqual([]);
    expect(sync.data.get(AUDIO_LIBRARY_KINDS.queue)?.size ?? 0).toBe(0);
  });

  it("队列和收藏的单条记录在超大输入下仍不超过 8192 字节且不含敏感字段", () => {
    const sync = createFakeSync();
    const session = createFakeSession();
    const library = createAudioLibrary({ sync, session, maxQueue: 10 });
    const huge = radio("rst_huge", {
      title: "超长标题".repeat(400),
      artwork: "https://img.example/cover.png",
      headers: { Authorization: "Bearer SECRET" },
      token: "SECRET",
      languages: Array.from({ length: 20 }, (_, index) => `language-${index}-${"x".repeat(200)}`),
      genres: Array.from({ length: 20 }, (_, index) => `genre-${index}-${"y".repeat(200)}`),
      tags: Array.from({ length: 20 }, (_, index) => `tag-${index}-${"z".repeat(200)}`),
      streams: Array.from({ length: 80 }, (_, index) => ({
        id: `stream-${index}-${"a".repeat(120)}`,
        codec: "aac",
        bitrateKbps: 128,
        protocol: "hls",
        hls: true,
        url: `https://cdn.example/stream-${index}?token=SECRET`,
        headers: { Authorization: "Bearer SECRET" },
      })),
    });

    expect(library.toggleFavorite(huge)).toBe(true);
    expect(library.recordRecent(huge)).toBe(true);
    session.emit({ status: "idle", queue: [huge, radio("rst_small")], index: 0, current: huge });

    const records = [
      ...(sync.data.get(AUDIO_LIBRARY_KINDS.favorite)?.values() ?? []),
      ...(sync.data.get(AUDIO_LIBRARY_KINDS.recent)?.values() ?? []),
      ...(sync.data.get(AUDIO_LIBRARY_KINDS.queue)?.values() ?? []),
    ];
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(record.id).toBeTruthy();
      expect(byteLength(record)).toBeLessThanOrEqual(8192);
      const text = JSON.stringify(record);
      expect(text).not.toContain("https://");
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain("headers");
      expect(text).not.toContain("token");
    }
    expect(library.getQueue().map((item: any) => item.id)).toEqual(["rst_huge", "rst_small"]);
  });

  it("sync 为空或接口异常时安全降级", async () => {
    const session = createFakeSession();
    const library = createAudioLibrary({ sync: null, session });
    expect(library.available).toBe(false);
    expect(library.getFavorites()).toEqual([]);
    expect(library.getRecent()).toEqual([]);
    expect(library.getQueue()).toEqual([]);
    expect(library.isFavorite("rst_a")).toBe(false);
    expect(library.toggleFavorite(radio("rst_a"))).toBe(false);
    expect(library.recordRecent(radio("rst_a"))).toBe(false);
    expect(await library.restoreQueue()).toBe(false);

    expect(() => session.emit({
      status: "playing",
      current: radio("rst_a"),
      queue: [radio("rst_a")],
      index: 0,
    })).not.toThrow();
    expect(library.getRecent()).toEqual([]);
    expect(library.getQueue()).toEqual([]);
    expect(() => library.destroy()).not.toThrow();

    const brokenSync = {
      list: vi.fn(() => { throw new Error("sync offline"); }),
      put: vi.fn(() => { throw new Error("sync offline"); }),
      remove: vi.fn(() => { throw new Error("sync offline"); }),
      subscribe: vi.fn(() => { throw new Error("sync offline"); }),
    };
    const degraded = createAudioLibrary({ sync: brokenSync, session: createFakeSession() });
    expect(degraded.getFavorites()).toEqual([]);
    expect(degraded.getRecent()).toEqual([]);
    expect(degraded.getQueue()).toEqual([]);
    expect(degraded.toggleFavorite(radio("rst_a"))).toBe(false);
    expect(degraded.recordRecent(radio("rst_a"))).toBe(false);
    expect(() => degraded.destroy()).not.toThrow();
  });

  it("subscribe 通知收藏、最近与队列变化，destroy 清理所有订阅且不再写入", () => {
    const sync = createFakeSync();
    const session = createFakeSession();
    const library = createAudioLibrary({ sync, session });
    const events: any[] = [];
    const unsubscribe = library.subscribe((event: any) => events.push(event));

    expect(library.toggleFavorite(radio("rst_a"))).toBe(true);
    expect(events.at(-1).kinds).toContain(AUDIO_LIBRARY_KINDS.favorite);

    session.emit({ status: "playing", current: radio("rst_a"), queue: [radio("rst_a")], index: 0 });
    expect(events.some(event => event.kinds.includes(AUDIO_LIBRARY_KINDS.recent))).toBe(true);
    expect(events.some(event => event.kinds.includes(AUDIO_LIBRARY_KINDS.queue))).toBe(true);

    const countBeforeExternal = events.length;
    sync.emit(AUDIO_LIBRARY_KINDS.favorite);
    expect(events.length).toBe(countBeforeExternal + 1);
    expect(events.at(-1).kinds).toContain(AUDIO_LIBRARY_KINDS.favorite);

    unsubscribe();
    const countAfterUnsubscribe = events.length;
    library.toggleFavorite(radio("rst_unsub"));
    expect(events.length).toBe(countAfterUnsubscribe);

    const goodListener = vi.fn();
    library.subscribe(() => { throw new Error("view failed"); });
    const removeGood = library.subscribe(goodListener);
    expect(library.toggleFavorite(radio("rst_good"))).toBe(true);
    expect(goodListener).toHaveBeenCalledTimes(1);

    const putsBeforeDestroy = sync.put.mock.calls.length;
    const eventsBeforeDestroy = events.length;
    removeGood();
    library.destroy();

    expect(sync.listeners.size).toBe(0);
    expect(session.listeners.size).toBe(0);
    sync.emit(AUDIO_LIBRARY_KINDS.favorite);
    session.emit({ status: "playing", current: radio("rst_c"), queue: [radio("rst_c")], index: 0 });
    expect(events.length).toBe(eventsBeforeDestroy);
    expect(sync.put.mock.calls.length).toBe(putsBeforeDestroy);
    expect(library.toggleFavorite(radio("rst_d"))).toBe(false);
    expect(library.subscribe(() => {})).toEqual(expect.any(Function));
  });
});
