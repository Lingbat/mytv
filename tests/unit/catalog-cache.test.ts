import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createCatalogCache, createSessionCatalogCache, setSessionCatalogScope, resetSessionCatalogScope } = await import(
  pathToFileURL(resolve("public/assets/catalog-cache.js")).href
);

function deferred<T>() {
  let finish!: (value: T) => void;
  const promise = new Promise<T>(resolve => { finish = resolve; });
  return { promise, finish };
}

const projectTitle = ({ title }: { title: string }) => ({ title });

afterEach(() => {
  resetSessionCatalogScope();
  vi.useRealTimers();
});

describe("session catalog cache", () => {
  it("coalesces concurrent reads, bounds entries, isolates snapshots and expires hits", async () => {
    let now = 100;
    const cache = createCatalogCache({ now: () => now, ttlMs: 30, maxEntries: 2 });
    const request = vi.fn(async () => ({ title: "节目", lease: "discarded-fixture" }));
    const get = (key: string) => cache.load(key, request, { project: projectTitle });

    const [value, parallel] = await Promise.all([get("first"), get("first")]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(parallel).toEqual({ title: "节目" });
    value.title = "dirty";
    expect(await get("first")).toEqual({ title: "节目" });
    await get("second");
    expect(cache.get("first")).toEqual({ title: "节目" });
    await get("third");
    expect(cache.get("second")).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(3);
    now += 30;
    expect(cache.get("first")).toBeUndefined();
    await get("first");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("retries errors and rejected projections without storing the original response", async () => {
    const cache = createCatalogCache();
    const request = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue({ partial: true });
    const options = { project: () => undefined };
    await expect(cache.load("key", request, options)).rejects.toThrow("offline");
    await expect(cache.load("key", request, options)).resolves.toEqual({ partial: true });
    await cache.load("key", request, options);
    expect(request).toHaveBeenCalledTimes(3);
    expect(cache.get("key")).toBeUndefined();
  });

  it("refresh forces a new request and ignores a superseded late response", async () => {
    const cache = createCatalogCache();
    const slow = deferred<{ title: string }>();
    const original = vi.fn(() => slow.promise);
    const previous = cache.load("key", original, { project: projectTitle });
    const ignored = expect(previous).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(original).toHaveBeenCalledOnce());
    await cache.load("key", async () => ({ title: "新节目" }), { force: true, project: projectTitle });
    expect(original.mock.calls[0]).toEqual([expect.objectContaining({ aborted: true })]);
    slow.finish({ title: "旧节目" });
    await ignored;
    expect(cache.get("key")).toEqual({ title: "新节目" });
  });

  it("clears account data and late responses on a session change, logout or expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cache = createSessionCatalogCache();
    const request = vi.fn(async () => ({ title: "节目" }));
    const options = { project: projectTitle };
    await cache.load("same", request, options);
    expect(cache.get("same")).toBeUndefined();

    setSessionCatalogScope("alice", Date.now() + 5_000);
    await cache.load("same", request, options);
    await cache.load("same", request, options);
    expect(request).toHaveBeenCalledTimes(2);
    const slow = deferred<{ title: string }>();
    const inFlight = vi.fn(() => slow.promise);
    const previous = cache.load("other", inFlight, options);
    const ignored = expect(previous).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(inFlight).toHaveBeenCalledOnce());

    setSessionCatalogScope("bob", Date.now() + 5_000);
    expect(cache.get("same")).toBeUndefined();
    slow.finish({ title: "Alice" });
    await ignored;
    expect(cache.get("other")).toBeUndefined();
    await cache.load("same", request, options);
    expect(request).toHaveBeenCalledTimes(3);

    vi.setSystemTime(Date.now() + 5_000);
    expect(cache.get("same")).toBeUndefined();
    setSessionCatalogScope("bob", Date.now() + 5_000);
    await cache.load("same", request, options);
    resetSessionCatalogScope();
    expect(cache.get("same")).toBeUndefined();
  });
});
