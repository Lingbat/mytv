import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const {
  FAVORITE_SOURCES,
  aggregateConsentMatches,
  aggregateStorageKey,
  revokeAggregateSettings,
  saveAggregateSettings,
  selectAggregateSources,
  subscribeAggregateSettings,
} = await import(pathToFileURL(resolve("public/assets/aggregate-settings.js")).href);

class MemoryStorage {
  private rows = new Map<string, string>();

  get length() {
    return this.rows.size;
  }

  key(index: number) {
    return [...this.rows.keys()][index] ?? null;
  }

  getItem(key: string) {
    return this.rows.has(key) ? this.rows.get(key)! : null;
  }

  setItem(key: string, value: unknown) {
    this.rows.set(key, String(value));
  }

  removeItem(key: string) {
    this.rows.delete(key);
  }

  clear() {
    this.rows.clear();
  }
}

function installStorage() {
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

function eventWith(name: string, props: Record<string, unknown>) {
  const event = new Event(name);
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(event, key, { value, configurable: true });
  }
  return event;
}

const normalSources = [
  { id: "a", kind: "vod", name: "来源 A" },
  { id: "b", kind: "vod", name: "来源 B" },
  { id: "hpp:install-1", kind: "hpp", name: "插件一", pluginId: "demo.one", version: "1.0.0", apiHost: "api.example", mediaHost: "media.example" },
];

beforeEach(() => {
  installStorage();
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "window");
});

describe("聚合搜索范围配置", () => {
  it("普通来源默认参与并按输入顺序返回，HPP 默认不选", () => {
    const result = selectAggregateSources("u-default", normalSources, "");
    expect(result).toEqual([
      { id: "a", kind: "vod", name: "来源 A", priority: 0, aggregateEnabled: true },
      { id: "b", kind: "vod", name: "来源 B", priority: 0, aggregateEnabled: true },
    ]);
    expect(selectAggregateSources("u-default", normalSources, FAVORITE_SOURCES)).toEqual([]);
  });

  it("普通来源健康摘要只随内存目录返回，不写入本地聚合配置", () => {
    const sources = [{
      id: "a",
      kind: "vod",
      name: "来源 A",
      health: { score: 88, attempts: 5, wins: 5, failures: 0, successRate: 1, avgFirstFrameMs: 500, lastSeenAt: 123 },
    }];
    const result = selectAggregateSources("u-health", sources, "");
    expect(result[0].health).toMatchObject({ score: 88, attempts: 5, wins: 5, avgFirstFrameMs: 500 });
    expect(globalThis.localStorage.getItem(aggregateStorageKey("u-health"))).toBeNull();
  });

  it("配置按 uid 分开保存，常用与参与聚合独立，优先级数字越大越先", () => {
    saveAggregateSettings("u1", {
      version: 1,
      sources: {
        a: { favorite: true, aggregateEnabled: false, priority: 7 },
        b: { favorite: false, aggregateEnabled: true, priority: 3 },
      },
    });
    saveAggregateSettings("u2", {
      version: 1,
      sources: {
        a: { favorite: false, aggregateEnabled: true, priority: 99 },
      },
    });

    expect(aggregateStorageKey("u1")).not.toBe(aggregateStorageKey("u2"));
    expect(selectAggregateSources("u1", normalSources, "").map((row: any) => row.id)).toEqual(["b"]);
    const favorites = selectAggregateSources("u1", normalSources, FAVORITE_SOURCES);
    expect(favorites.map((row: any) => row.id)).toEqual(["a"]);
    expect(favorites[0]).toMatchObject({ priority: 7, aggregateEnabled: true });
    expect(selectAggregateSources("u2", normalSources, "").map((row: any) => row.id)).toEqual(["a", "b"]);

    saveAggregateSettings("u1", {
      version: 1,
      sources: {
        a: { favorite: true, aggregateEnabled: true, priority: 2 },
        b: { favorite: true, aggregateEnabled: true, priority: 10 },
      },
    });
    expect(selectAggregateSources("u1", normalSources, "").map((row: any) => row.id)).toEqual(["b", "a"]);
  });

  it("HPP 同意绑定安装 ID、版本与主机，任何变化或撤销都回到不选", () => {
    const plugin = normalSources[2];
    const valid = { version: plugin.version, apiHost: plugin.apiHost, mediaHost: plugin.mediaHost };
    expect(aggregateConsentMatches(valid, plugin)).toBe(true);
    saveAggregateSettings("u-hpp", {
      version: 1,
      sources: {
        [plugin.id]: { favorite: true, aggregateEnabled: true, priority: 5, consent: valid },
      },
    });

    expect(selectAggregateSources("u-hpp", normalSources, "").map((row: any) => row.id)).toEqual([plugin.id, "a", "b"]);
    expect(selectAggregateSources("u-hpp", normalSources, FAVORITE_SOURCES).map((row: any) => row.id)).toEqual([plugin.id]);

    expect(selectAggregateSources("u-hpp", [{ ...plugin, version: "2.0.0" }], "")).toEqual([]);
    expect(selectAggregateSources("u-hpp", [plugin], "")).toEqual([]);
    expect(selectAggregateSources("u-hpp", [{ ...plugin, apiHost: "other.example" }], "")).toEqual([]);
    expect(selectAggregateSources("u-hpp", [{ ...plugin, mediaHost: "other-media.example" }], "")).toEqual([]);
    expect(selectAggregateSources("u-hpp", [{ ...plugin, id: "hpp:install-2" }], "")).toEqual([]);

    saveAggregateSettings("u-hpp", {
      version: 1,
      sources: {
        [plugin.id]: { favorite: true, aggregateEnabled: false, priority: 5, consent: valid },
      },
    });
    expect(selectAggregateSources("u-hpp", normalSources, "").map((row: any) => row.id)).toEqual(["a", "b"]);
    expect(selectAggregateSources("u-hpp", normalSources, FAVORITE_SOURCES).map((row: any) => row.id)).toEqual([plugin.id]);

    expect(revokeAggregateSettings("u-hpp", plugin.id)).toBe(true);
    expect(selectAggregateSources("u-hpp", normalSources, FAVORITE_SOURCES)).toEqual([]);
  });

  it("只接受已启用的普通来源与合法 HPP，不接入私密或未知类型，损坏配置按未配置处理", () => {
    const sources = [
      ...normalSources,
      { id: "disabled", kind: "vod", name: "停用", enabled: false },
      { id: "private", kind: "vod", name: "私密", rating: "private" },
      { id: "adult", kind: "vod", name: "成人", adult: true },
      { id: "mystery", kind: "live", name: "未知" },
      { id: "hpp:", kind: "hpp", name: "坏插件", version: "1", apiHost: "api.example" },
    ];
    expect(selectAggregateSources("u-safe", sources, "").map((row: any) => row.id)).toEqual(["a", "b"]);

    const storage = installStorage();
    storage.setItem(aggregateStorageKey("u-bad"), JSON.stringify({
      version: 1,
      sources: {
        "hpp:install-1": { aggregateEnabled: true, consent: { version: "1.0.0", apiHost: "api.example" } },
      },
    }));
    expect(selectAggregateSources("u-bad", normalSources, "").map((row: any) => row.id)).toEqual(["a", "b"]);
    storage.setItem(aggregateStorageKey("u-broken"), "{not-json");
    expect(selectAggregateSources("u-broken", normalSources, "").map((row: any) => row.id)).toEqual(["a", "b"]);
    expect(selectAggregateSources("u-bad", normalSources, "unsupported")).toEqual([]);
  });

  it("配置保存与跨标签撤销都会触发订阅回调，取消订阅后停止触发", () => {
    const win = new EventTarget();
    Reflect.set(globalThis, "window", win);
    const listener = vi.fn();
    const unsubscribe = subscribeAggregateSettings("u-tab", listener);

    saveAggregateSettings("u-tab", { version: 1, sources: { a: { favorite: true } } });
    expect(listener).toHaveBeenCalledTimes(1);

    win.dispatchEvent(eventWith("storage", { key: aggregateStorageKey("u-tab"), newValue: null }));
    expect(listener).toHaveBeenCalledTimes(2);

    win.dispatchEvent(eventWith("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(3);

    win.dispatchEvent(eventWith("storage", { key: aggregateStorageKey("other"), newValue: "{}" }));
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    saveAggregateSettings("u-tab", { version: 1, sources: { a: { favorite: false } } });
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
