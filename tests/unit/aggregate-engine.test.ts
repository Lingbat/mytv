import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const mod: any = await import(pathToFileURL(resolve("public/assets/aggregate-engine.js")).href);
const {
  startAggregate,
  resetAggregateHealth,
  getAggregateHealth,
  AGGREGATE_MAX_CONCURRENCY,
  AGGREGATE_MAX_HPP_CONCURRENCY,
  AGGREGATE_SOURCE_TIMEOUT_MS,
  AGGREGATE_TOTAL_TIMEOUT_MS,
} = mod;

type SourceKind = "vod" | "hpp";
type Source = { id: string; kind: SourceKind; name: string; priority: number; [key: string]: unknown };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function source(id: string, kind: SourceKind = "vod", priority = 0): Source {
  return { id, kind, name: `${kind}-${id}`, priority };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  resetAggregateHealth();
});

describe("aggregate engine capabilities and page-session health", () => {
  it("exports the bounded defaults and does not use browser storage or network APIs", () => {
    expect(AGGREGATE_MAX_CONCURRENCY).toBe(4);
    expect(AGGREGATE_MAX_HPP_CONCURRENCY).toBe(2);
    expect(AGGREGATE_SOURCE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(AGGREGATE_TOTAL_TIMEOUT_MS).toBeGreaterThanOrEqual(AGGREGATE_SOURCE_TIMEOUT_MS);
    const text = readFileSync(resolve("public/assets/aggregate-engine.js"), "utf8");
    expect(text).not.toMatch(/\b(?:localStorage|sessionStorage|indexedDB|XMLHttpRequest|WebSocket)\b/);
    expect(text).not.toMatch(/\bfetch\s*\(/);
    expect(text).not.toMatch(/navigator\.sendBeacon/);
  });

  it("skips disabled, private, duplicate, and unsupported source entries before calling search", async () => {
    const calls: string[] = [];
    const normalized = [
      { ...source("vod-ok", "vod", 2) },
      { ...source("hpp-ok", "hpp", 1) },
      { ...source("off", "vod", 9), enabled: false },
      { ...source("unauthorized", "vod", 9), authorized: false },
      { ...source("private", "vod", 9), private: true },
      { ...source("private-enabled", "vod", 9), privateEnabled: true },
      { ...source("wrong-kind", "live" as any, 9) },
      { ...source("vod-ok", "vod", 10) },
      { ...source("no-id", "vod", 1), id: "" },
    ];
    const handle = startAggregate({
      sources: normalized,
      query: "q",
      page: 1,
      search: (src: Source) => {
        calls.push(`${src.kind}:${src.id}`);
        return Promise.resolve({ list: [], more: false });
      },
    });
    const final = await handle.done;
    expect(calls.sort()).toEqual(["hpp:hpp-ok", "vod:vod-ok"]);
    expect(final.total).toBe(2);
    expect(final.results.map((row: any) => `${row.source.kind}:${row.source.id}`)).toEqual(["vod:vod-ok", "hpp:hpp-ok"]);
  });
});

describe("progressive aggregation and stable ordering", () => {
  it("streams immutable snapshots in priority order and merges compatible items across sources", async () => {
    const sources = [source("a", "vod", 1), source("b", "hpp", 3), source("c", "vod", 2)];
    const pending = new Map<string, Deferred<{ list: any[]; more: boolean }>>();
    const calls: Array<{ source: Source; query: unknown; page: unknown; signal: AbortSignal }> = [];
    const updates: any[] = [];
    const handle = startAggregate({
      sources,
      query: "dune",
      page: 2,
      search: (src: Source, opts: { query: unknown; page: unknown; signal: AbortSignal }) => {
        calls.push({ source: src, ...opts });
        const job = deferred<{ list: any[]; more: boolean }>();
        pending.set(src.id, job);
        return job.promise;
      },
      onUpdate: (update: any) => updates.push(update),
    });

    expect(calls.map((call) => call.source.id)).toEqual(["b", "c", "a"]);
    expect(calls.every((call) => call.query === "dune" && call.page === 2)).toBe(true);
    expect(calls.every((call) => call.signal instanceof AbortSignal && !call.signal.aborted)).toBe(true);
    expect(updates[0].total).toBe(3);
    expect(updates[0].finished).toBe(0);
    expect(updates[0].done).toBe(false);
    expect(updates[0].cancelled).toBe(false);
    expect(updates[0].results.map((row: any) => [row.source.id, row.status, row.more])).toEqual([
      ["b", "queued", false],
      ["c", "queued", false],
      ["a", "queued", false],
    ]);

    pending.get("a")!.resolve({
      list: [
        { id: "a-dune", name: "Dune", year: 2021, type: "movie", pic: "a.jpg" },
        { id: "a-arrival", name: "Arrival", year: 2016, type: "movie" },
      ],
      more: true,
    });
    await flushMicrotasks();
    let current = updates.at(-1);
    expect(current.finished).toBe(1);
    expect(current.results.map((row: any) => row.status)).toEqual(["running", "running", "success"]);
    expect(current.results[2]).toMatchObject({ source: sources[0], status: "success", more: true });
    expect(current.results[2].latencyMs).toBeGreaterThanOrEqual(0);
    expect(current.groups).toHaveLength(2);
    expect(current.done).toBe(false);

    // A lower priority source answered first; the higher priority source must
    // deterministically own the group order and item order once it arrives.
    pending.get("c")!.resolve({
      list: [
        { id: "c-dune", name: "dune!", year: "2021", type: "电影" },
        { id: "c-arrival", name: "Arrival", year: 2016, type: "movie" },
      ],
      more: true,
    });
    await flushMicrotasks();
    pending.get("b")!.resolve({
      list: [
        { id: "b-dune", name: "DUNE", year: 2021, type: "movie" },
        { id: "b-arrival", name: "Arrival", year: 2016, type: "movie" },
      ],
      more: false,
    });
    const final = await handle.done;

    expect(final.done).toBe(true);
    expect(final.cancelled).toBe(false);
    expect(final.finished).toBe(3);
    expect(final.total).toBe(3);
    expect(final.results.map((row: any) => [row.source.id, row.status, row.more])).toEqual([
      ["b", "success", false],
      ["c", "success", true],
      ["a", "success", true],
    ]);
    expect(final.groups).toHaveLength(2);
    expect(final.groups.map((group: any) => group.items.map((entry: any) => entry.item.id))).toEqual([
      ["b-dune", "c-dune", "a-dune"],
      ["b-arrival", "c-arrival", "a-arrival"],
    ]);
    expect(final.groups[0].items.map((entry: any) => entry.source.id)).toEqual(["b", "c", "a"]);
    expect(final.groups[0].items[0].source).toBe(sources[1]);
    expect(final.groups[0].items[0].item.pic).toBeUndefined();
    expect(final.groups[1].items[2].item.pic).toBeUndefined();
    expect(final.groups[0].key).not.toBe(final.groups[1].key);
    // Earlier snapshots were copied rather than mutated by later completions.
    expect(updates[0].results[0].status).toBe("queued");
    expect(updates[0].groups).toEqual([]);
  });

  it("produces identical final grouping and ordering regardless of completion timing", async () => {
    const run = async (resolutionOrder: string[]) => {
      resetAggregateHealth();
      const sources = [source("a", "vod", 1), source("b", "vod", 3), source("c", "vod", 2)];
      const pending = new Map<string, Deferred<{ list: any[]; more: boolean }>>();
      const handle = startAggregate({
        sources,
        query: "",
        page: 1,
        search: (src: Source) => {
          const job = deferred<{ list: any[]; more: boolean }>();
          pending.set(src.id, job);
          return job.promise;
        },
      });
      for (const id of resolutionOrder) {
        pending.get(id)!.resolve({
          list: [
            { id: `${id}-one`, name: "Same Film", year: 2020, type: "movie" },
            { id: `${id}-two`, name: "Second Film", year: 2021, type: "movie" },
          ],
          more: false,
        });
        await flushMicrotasks();
      }
      const final = await handle.done;
      return {
        results: final.results.map((row: any) => [row.source.id, row.status]),
        groups: final.groups.map((group: any) => ({
          key: group.key,
          items: group.items.map((entry: any) => [entry.source.id, entry.item.id]),
        })),
      };
    };

    const first = await run(["a", "b", "c"]);
    const second = await run(["c", "a", "b"]);
    expect(second).toEqual(first);
    expect(first.results.map((row: [string, string]) => row[0])).toEqual(["b", "c", "a"]);
    expect(first.groups.map((group: any) => group.items.map((item: [string, string]) => item[0]))).toEqual([
      ["b", "c", "a"],
      ["b", "c", "a"],
    ]);
  });
});

describe("concurrency limits", () => {
  it("never exceeds four total searches or two concurrent HPP searches", async () => {
    const sources = [
      source("h1", "hpp", 10),
      source("h2", "hpp", 9),
      source("h3", "hpp", 8),
      source("v1", "vod", 7),
      source("v2", "vod", 6),
      source("v3", "vod", 5),
      source("v4", "vod", 4),
    ];
    const pending = new Map<string, { job: Deferred<{ list: any[]; more: boolean }>; kind: SourceKind }>();
    const called: string[] = [];
    let active = 0;
    let activeHpp = 0;
    let maxActive = 0;
    let maxHpp = 0;

    const handle = startAggregate({
      sources,
      query: "x",
      page: 1,
      maxConcurrency: 99,
      maxHppConcurrency: 99,
      search: (src: Source, { signal }: { signal: AbortSignal }) => {
        expect(signal.aborted).toBe(false);
        called.push(src.id);
        active += 1;
        if (src.kind === "hpp") activeHpp += 1;
        maxActive = Math.max(maxActive, active);
        maxHpp = Math.max(maxHpp, activeHpp);
        const job = deferred<{ list: any[]; more: boolean }>();
        pending.set(src.id, { job, kind: src.kind });
        return job.promise;
      },
    });

    expect(called).toEqual(["h1", "h2", "v1", "v2"]);
    expect(active).toBe(4);
    expect(activeHpp).toBe(2);

    const resolveSource = async (id: string) => {
      const entry = pending.get(id)!;
      active -= 1;
      if (entry.kind === "hpp") activeHpp -= 1;
      entry.job.resolve({ list: [{ id, name: `Film ${id}`, year: 2020, type: "movie" }], more: false });
      await flushMicrotasks();
    };

    await resolveSource("v1");
    expect(called).toContain("v3");
    expect(called).not.toContain("h3");
    expect(active).toBe(4);
    expect(activeHpp).toBe(2);

    await resolveSource("h1");
    expect(called).toContain("h3");
    expect(active).toBe(4);
    expect(activeHpp).toBe(2);

    await resolveSource("h2");
    expect(called).toContain("v4");
    for (const id of ["h3", "v2", "v3", "v4"]) {
      if (pending.has(id)) await resolveSource(id);
    }
    const final = await handle.done;

    expect([...called].sort()).toEqual(["h1", "h2", "h3", "v1", "v2", "v3", "v4"]);
    expect(called).toHaveLength(7);
    expect(maxActive).toBe(4);
    expect(maxHpp).toBe(2);
    expect(final.done).toBe(true);
    expect(final.results.every((row: any) => row.status === "success")).toBe(true);
    expect(final.results.map((row: any) => row.source.id)).toEqual(["h1", "h2", "h3", "v1", "v2", "v3", "v4"]);
  });
});

describe("grouping boundaries", () => {
  it("groups by normalized title, year, and type; separates missing metadata, conflicts, and same-source duplicates", async () => {
    const sources = [source("a"), source("b"), source("c"), source("d")];
    const payloads: Record<string, any[]> = {
      a: [
        { id: "a-dune", name: "Dune", year: 2021, type: "电影", tmdbId: 438631 },
        { id: "a-noyear", name: "未知年", year: "", type: "movie", tmdbId: 777 },
        { id: "a-notype", name: "无类型", year: 2022, tmdbId: 888 },
        { id: "a-dup1", name: "重复", year: 2020, type: "movie" },
        { id: "a-dup2", name: "重复", year: 2020, type: "movie" },
        { id: "a-generic", name: "Generic", year: 2020, type: "movie", externalIds: { douban: "1" } },
      ],
      b: [
        { id: "b-dune", name: "DUNE：", year: "2021", type: "movie", tmdbId: 438631 },
        { id: "b-noyear", name: "未知年", year: null, type: "movie", tmdbId: 777 },
        { id: "b-notype", name: "无类型", year: 2022, type: "其他" },
        { id: "b-dup", name: "重复", year: 2020, type: "movie" },
        { id: "b-conflict", name: "Conflict", year: 2020, type: "movie", imdbId: "tt1111111" },
        { id: "b-generic", name: "Generic", year: 2020, type: "movie", externalIds: { douban: "2" } },
      ],
      c: [
        { id: "c-dune-conflict", name: "Dune", year: 2021, type: "movie", tmdbId: 999 },
        { id: "c-conflict", name: "Conflict", year: 2020, type: "movie", imdbId: "tt2222222" },
      ],
      d: [
        { id: "d-conflict", name: "Conflict", year: 2020, type: "movie", imdbId: "tt1111111" },
        { id: "d-generic", name: "Generic", year: 2020, type: "movie", externalIds: { douban: "1" } },
      ],
    };
    const handle = startAggregate({
      sources,
      query: "",
      page: 1,
      search: (src: Source) => Promise.resolve({ list: payloads[src.id], more: false }),
    });
    const final = await handle.done;
    const groups = final.groups;
    const groupOf = (itemId: string) => groups.find((group: any) => group.items.some((entry: any) => entry.item.id === itemId));
    const idsOf = (itemId: string) => groupOf(itemId).items.map((entry: any) => entry.item.id);

    expect(final.results.every((row: any) => row.status === "success")).toBe(true);
    expect(groups.reduce((sum: number, group: any) => sum + group.items.length, 0)).toBe(16);
    expect(new Set(groups.map((group: any) => group.key)).size).toBe(groups.length);
    expect(groups).toHaveLength(12);

    expect(idsOf("a-dune")).toEqual(["a-dune", "b-dune"]);
    expect(groupOf("a-dune").items.map((entry: any) => entry.source.id)).toEqual(["a", "b"]);
    expect(groupOf("a-dune").items[0].source).toBe(sources[0]);
    expect(idsOf("c-dune-conflict")).toEqual(["c-dune-conflict"]);
    expect(groupOf("c-dune-conflict").key).not.toBe(groupOf("a-dune").key);

    expect(idsOf("a-noyear")).toEqual(["a-noyear"]);
    expect(idsOf("b-noyear")).toEqual(["b-noyear"]);
    expect(groupOf("a-noyear").key).not.toBe(groupOf("b-noyear").key);

    expect(idsOf("a-notype")).toEqual(["a-notype"]);
    expect(idsOf("b-notype")).toEqual(["b-notype"]);
    expect(groupOf("a-notype").key).not.toBe(groupOf("b-notype").key);

    expect(idsOf("a-dup1")).toEqual(["a-dup1", "b-dup"]);
    expect(idsOf("a-dup2")).toEqual(["a-dup2"]);
    expect(groupOf("a-dup1").key).not.toBe(groupOf("a-dup2").key);

    expect(idsOf("a-generic")).toEqual(["a-generic", "d-generic"]);
    expect(idsOf("b-generic")).toEqual(["b-generic"]);
    expect(groupOf("a-generic").key).not.toBe(groupOf("b-generic").key);

    expect(idsOf("b-conflict")).toEqual(["b-conflict", "d-conflict"]);
    expect(idsOf("c-conflict")).toEqual(["c-conflict"]);
    expect(groupOf("b-conflict").key).not.toBe(groupOf("c-conflict").key);
  });
});

describe("failure, timeout, and cancellation safety", () => {
  it("reports rejected, malformed, and synchronously throwing searches as errors without treating failure as an empty success", async () => {
    const sources = [source("ok"), source("empty"), source("reject"), source("malformed"), source("throws")];
    const handle = startAggregate({
      sources,
      query: "q",
      page: 1,
      search: (src: Source) => {
        if (src.id === "ok") return Promise.resolve({ list: [{ id: "ok-1", name: "OK Film", year: 2020, type: "movie" }], more: false });
        if (src.id === "empty") return Promise.resolve({ list: [], more: true });
        if (src.id === "reject") return Promise.reject(new Error("upstream failed"));
        if (src.id === "malformed") return Promise.resolve({ list: null, more: false } as any);
        throw new Error("synchronous failure");
      },
    });
    const final = await handle.done;
    const byId = Object.fromEntries(final.results.map((row: any) => [row.source.id, row]));

    expect(final.done).toBe(true);
    expect(final.finished).toBe(5);
    expect(final.total).toBe(5);
    expect(byId.ok.status).toBe("success");
    expect(byId.empty.status).toBe("success");
    expect(byId.empty.more).toBe(true);
    expect(byId.reject.status).toBe("error");
    expect(byId.reject.more).toBe(false);
    expect(byId.malformed.status).toBe("error");
    expect(byId.throws.status).toBe("error");
    expect(final.groups).toHaveLength(1);
    expect(final.groups[0].items.map((entry: any) => entry.item.id)).toEqual(["ok-1"]);
    expect(final.groups[0].items.some((entry: any) => entry.source.id === "empty")).toBe(false);
  });

  it("handles per-source timeout races and ignores late resolve/reject after timeout", async () => {
    vi.useFakeTimers();
    const sources = [source("fast"), source("slow"), source("late-reject")];
    const pending = new Map<string, Deferred<{ list: any[]; more: boolean }>>();
    const signals = new Map<string, AbortSignal>();
    const updates: any[] = [];
    const handle = startAggregate({
      sources,
      query: "race",
      page: 1,
      sourceTimeoutMs: 100,
      totalTimeoutMs: 1000,
      search: (src: Source, { signal }: { signal: AbortSignal }) => {
        signals.set(src.id, signal);
        const job = deferred<{ list: any[]; more: boolean }>();
        pending.set(src.id, job);
        return job.promise;
      },
      onUpdate: (update: any) => updates.push(update),
    });

    await vi.advanceTimersByTimeAsync(99);
    pending.get("fast")!.resolve({ list: [{ id: "fast-1", name: "Fast Film", year: 2020, type: "movie" }], more: false });
    await flushMicrotasks();

    // Resolving just before the deadline must clear the timer and stay success.
    await vi.advanceTimersByTimeAsync(1);
    let current = updates.at(-1);
    expect(current.results.find((row: any) => row.source.id === "fast").status).toBe("success");
    expect(signals.get("fast")!.aborted).toBe(false);

    // The same tick fires the two remaining timers; signals are aborted and
    // late settlements cannot mutate the final state or emit new updates.
    expect(signals.get("slow")!.aborted).toBe(true);
    expect(signals.get("late-reject")!.aborted).toBe(true);
    const finalBeforeLate = await handle.done;
    const statusesBeforeLate = finalBeforeLate.results.map((row: any) => [row.source.id, row.status]);
    expect(statusesBeforeLate).toEqual([
      ["fast", "success"],
      ["slow", "timeout"],
      ["late-reject", "timeout"],
    ]);
    expect(finalBeforeLate.groups).toHaveLength(1);
    expect(finalBeforeLate.groups[0].items.map((entry: any) => entry.item.id)).toEqual(["fast-1"]);
    const updateCount = updates.length;

    pending.get("slow")!.resolve({ list: [{ id: "late-film", name: "Fast Film", year: 2020, type: "movie" }], more: true });
    pending.get("late-reject")!.reject(new Error("late failure"));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);

    expect(updates).toHaveLength(updateCount);
    expect(updates.at(-1).results.map((row: any) => [row.source.id, row.status])).toEqual(statusesBeforeLate);
    expect(updates.at(-1).groups).toHaveLength(1);
    expect(updates.at(-1).done).toBe(true);
  });

  it("enforces overall timeout, aborts active searches, marks queued work timeout, and ignores late results", async () => {
    vi.useFakeTimers();
    const sources = Array.from({ length: 6 }, (_, index) => source(`s${index + 1}`));
    const pending = new Map<string, Deferred<{ list: any[]; more: boolean }>>();
    const signals = new Map<string, AbortSignal>();
    const calls: string[] = [];
    const updates: any[] = [];
    const handle = startAggregate({
      sources,
      query: "",
      page: 1,
      sourceTimeoutMs: 500,
      totalTimeoutMs: 100,
      search: (src: Source, { signal }: { signal: AbortSignal }) => {
        calls.push(src.id);
        signals.set(src.id, signal);
        const job = deferred<{ list: any[]; more: boolean }>();
        pending.set(src.id, job);
        return job.promise;
      },
      onUpdate: (update: any) => updates.push(update),
    });

    expect(calls).toEqual(["s1", "s2", "s3", "s4"]);
    await vi.advanceTimersByTimeAsync(20);
    pending.get("s1")!.resolve({ list: [{ id: "s1-1", name: "One", year: 2020, type: "movie" }], more: false });
    await flushMicrotasks();
    expect(calls).toEqual(["s1", "s2", "s3", "s4", "s5"]);

    await vi.advanceTimersByTimeAsync(80);
    const final = await handle.done;
    expect(calls).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(final.done).toBe(true);
    expect(final.cancelled).toBe(false);
    expect(final.finished).toBe(6);
    expect(final.total).toBe(6);
    expect(final.results.map((row: any) => row.status)).toEqual([
      "success",
      "timeout",
      "timeout",
      "timeout",
      "timeout",
      "timeout",
    ]);
    expect(signals.get("s2")!.aborted).toBe(true);
    expect(signals.get("s3")!.aborted).toBe(true);
    expect(signals.get("s4")!.aborted).toBe(true);
    expect(signals.get("s5")!.aborted).toBe(true);
    expect(signals.has("s6")).toBe(false);
    const queuedRow = final.results[5];
    expect(queuedRow.latencyMs).toBe(0);
    expect(final.groups).toHaveLength(1);

    const updateCount = updates.length;
    pending.get("s2")!.resolve({ list: [{ id: "late-s2", name: "One", year: 2020, type: "movie" }], more: true });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    expect(updates).toHaveLength(updateCount);
    expect(final.results[1].status).toBe("timeout");
    expect(final.groups).toHaveLength(1);
  });

  it("cancels queued and running sources, aborts running signals, and guards late settlements", async () => {
    const sources = Array.from({ length: 5 }, (_, index) => source(`c${index + 1}`));
    const pending = new Map<string, Deferred<{ list: any[]; more: boolean }>>();
    const signals = new Map<string, AbortSignal>();
    const calls: string[] = [];
    const updates: any[] = [];
    const handle = startAggregate({
      sources,
      query: "cancel",
      page: 1,
      search: (src: Source, { signal }: { signal: AbortSignal }) => {
        calls.push(src.id);
        signals.set(src.id, signal);
        const job = deferred<{ list: any[]; more: boolean }>();
        pending.set(src.id, job);
        return job.promise;
      },
      onUpdate: (update: any) => updates.push(update),
    });
    expect(calls).toEqual(["c1", "c2", "c3", "c4"]);

    handle.cancel();
    const final = await handle.done;
    expect(final.done).toBe(true);
    expect(final.cancelled).toBe(true);
    expect(final.finished).toBe(5);
    expect(final.total).toBe(5);
    expect(final.results.map((row: any) => row.status)).toEqual(["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);
    expect(calls).toEqual(["c1", "c2", "c3", "c4"]);
    for (const id of ["c1", "c2", "c3", "c4"]) expect(signals.get(id)!.aborted).toBe(true);
    const updateCount = updates.length;

    handle.cancel();
    expect(updates).toHaveLength(updateCount);
    pending.get("c1")!.resolve({ list: [{ id: "late", name: "Late", year: 2020, type: "movie" }], more: false });
    pending.get("c2")!.reject(new Error("aborted"));
    await flushMicrotasks();
    expect(updates).toHaveLength(updateCount);
    expect(updates.at(-1).results.every((row: any) => row.status === "cancelled")).toBe(true);
    expect(updates.at(-1).groups).toEqual([]);
  });

  it("cancels through the parent AbortSignal and never starts searches for an already aborted signal", async () => {
    const parent = new AbortController();
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    const handle = startAggregate({
      sources: [source("p1"), source("p2")],
      query: "",
      page: 1,
      signal: parent.signal,
      search: (src: Source, { signal }: { signal: AbortSignal }) => {
        calls.push(src.id);
        signals.push(signal);
        return new Promise(() => {});
      },
    });
    expect(calls).toEqual(["p1", "p2"]);
    parent.abort();
    const final = await handle.done;
    expect(final.cancelled).toBe(true);
    expect(final.done).toBe(true);
    expect(final.results.map((row: any) => row.status)).toEqual(["cancelled", "cancelled"]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    parent.abort();
    const search = vi.fn();
    const preAborted = startAggregate({
      sources: [source("x"), source("y")],
      query: "",
      page: 1,
      signal: parent.signal,
      search,
    });
    const finalPre = await preAborted.done;
    expect(search).not.toHaveBeenCalled();
    expect(finalPre.cancelled).toBe(true);
    expect(finalPre.done).toBe(true);
    expect(finalPre.results.map((row: any) => row.status)).toEqual(["cancelled", "cancelled"]);
  });

  it("resolves done immediately for an empty authorized source list", async () => {
    const updates: any[] = [];
    const search = vi.fn();
    const handle = startAggregate({ sources: [], query: "", page: 1, search, onUpdate: (update: any) => updates.push(update) });
    const final = await handle.done;
    expect(search).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(final).toMatchObject({ groups: [], results: [], finished: 0, total: 0, done: true, cancelled: false });
  });
});

describe("page-session health ordering", () => {
  it("deprioritizes failed sources and prefers faster healthy sources within equal priority without persisting", async () => {
    vi.useFakeTimers();
    const firstSources = [source("bad"), source("slow"), source("fast")];
    const pending = new Map<string, Deferred<{ list: any[]; more: boolean }>>();
    const first = startAggregate({
      sources: firstSources,
      query: "",
      page: 1,
      sourceTimeoutMs: 1000,
      totalTimeoutMs: 5000,
      search: (src: Source) => {
        const job = deferred<{ list: any[]; more: boolean }>();
        pending.set(src.id, job);
        return job.promise;
      },
    });

    await vi.advanceTimersByTimeAsync(10);
    pending.get("fast")!.resolve({ list: [], more: false });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10);
    pending.get("slow")!.resolve({ list: [], more: false });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10);
    pending.get("bad")!.reject(new Error("down"));
    await first.done;

    const health = getAggregateHealth();
    expect(health["vod:fast"]).toMatchObject({ attempts: 1, successes: 1, failures: 0, consecutiveFailures: 0 });
    expect(health["vod:bad"]).toMatchObject({ attempts: 1, successes: 0, failures: 1, consecutiveFailures: 1 });

    const calls: string[] = [];
    const secondSources = [source("bad"), source("slow"), source("fast"), source("priority", "vod", 5)];
    const second = startAggregate({
      sources: secondSources,
      query: "",
      page: 1,
      sourceTimeoutMs: 1000,
      totalTimeoutMs: 5000,
      search: (src: Source) => {
        calls.push(src.id);
        return Promise.resolve({ list: [], more: false });
      },
    });
    await second.done;
    expect(calls).toEqual(["priority", "fast", "slow", "bad"]);

    resetAggregateHealth();
    expect(getAggregateHealth()).toEqual({});
    const callsAfterReset: string[] = [];
    const third = startAggregate({
      sources: [source("bad"), source("slow"), source("fast")],
      query: "",
      page: 1,
      search: (src: Source) => {
        callsAfterReset.push(src.id);
        return Promise.resolve({ list: [], more: false });
      },
    });
    await third.done;
    expect(callsAfterReset).toEqual(["bad", "slow", "fast"]);
  });

  it("does not count caller cancellation as source failure", async () => {
    vi.useFakeTimers();
    const pending = new Map<string, Deferred<{ list: any[]; more: boolean }>>();
    const first = startAggregate({
      sources: [source("a"), source("b")],
      query: "",
      page: 1,
      sourceTimeoutMs: 1000,
      totalTimeoutMs: 5000,
      search: (src: Source) => {
        const job = deferred<{ list: any[]; more: boolean }>();
        pending.set(src.id, job);
        return job.promise;
      },
    });
    first.cancel();
    await first.done;
    expect(getAggregateHealth()).toEqual({});

    const calls: string[] = [];
    const second = startAggregate({
      sources: [source("a"), source("b")],
      query: "",
      page: 1,
      search: (src: Source) => {
        calls.push(src.id);
        return Promise.resolve({ list: [], more: false });
      },
    });
    await second.done;
    expect(calls).toEqual(["a", "b"]);
  });
});
