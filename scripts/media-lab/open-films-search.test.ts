import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as runtimeCore from "../../src/hpp/runtime-core";
import { createOpenFilmsSearch } from "./open-films-search";

const PINNED_COMMIT = "c753cec98a18a59796b38710f291729dee4032d9";
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const source100 = execFileSync(
  "git",
  ["show", `${PINNED_COMMIT}:public/plugins/open-films.js`],
  { cwd: repoRoot, encoding: "utf8" },
);
const source101 = readFileSync(
  new URL("../../public/plugins/open-films.js", import.meta.url),
  "utf8",
);

type SearchPage = {
  items: Array<{ id: string; title: string }>;
  more: boolean;
};

const ALL_FILMS = [
  { id: "big-buck-bunny", title: "大雄兔 / Big Buck Bunny" },
  { id: "sintel", title: "辛特尔 / Sintel" },
  { id: "tears-of-steel", title: "钢铁之泪 / Tears of Steel" },
  { id: "cosmos-laundromat", title: "宇宙洗衣店：第一循环 / Cosmos Laundromat: First Cycle" },
];
const COMMON_KEYWORD = "开放电影";
const QUERIES = [
  { keyword: COMMON_KEYWORD, page: 1 },
  { keyword: COMMON_KEYWORD, page: 2 },
  { keyword: "Bunny", page: 1 },
];

function expectNoUrlLeak(page: SearchPage) {
  expect(Object.keys(page).sort()).toEqual(["items", "more"]);
  for (const item of page.items) {
    expect(Object.keys(item).sort()).toEqual(["id", "title"]);
  }
  expect(JSON.stringify(page)).not.toMatch(
    /https?:\/\/|video\.blender\.org|\.mp4\b|\/object-storage\//i,
  );
}

function executedSources(calls: ReadonlyArray<readonly unknown[]>): string[] {
  return calls.map(call => String(call[0]));
}

describe("open-films local search experiment", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(() => {
      throw new Error("unexpected network request");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads pinned 1.0.0 and current 1.0.1 sources", () => {
    expect(source100).toContain('version: "1.0.0"');
    expect(source101).toContain('version: "1.0.1"');
    expect(source100).not.toBe(source101);
  });

  it("starts on 1.0.0 and paginates Bunny and a common keyword by 2", async () => {
    const runHppSpy = vi.spyOn(runtimeCore, "runHpp");
    const search = createOpenFilmsSearch({
      "1.0.0": source100,
      "1.0.1": source101,
    });
    expect(search.version()).toBe("1.0.0");

    const bunny = await search.search({ keyword: "Bunny", page: 1 });
    expect(bunny).toEqual({
      items: [{ id: "big-buck-bunny", title: "大雄兔 / Big Buck Bunny" }],
      more: false,
    });
    expectNoUrlLeak(bunny);
    expect(runHppSpy).toHaveBeenCalled();
    expect(executedSources(runHppSpy.mock.calls).every(code => code === source100)).toBe(true);

    const page1 = await search.search({ keyword: COMMON_KEYWORD, page: 1 });
    expect(page1).toEqual({ items: ALL_FILMS.slice(0, 2), more: true });
    expectNoUrlLeak(page1);

    const page2 = await search.search({ keyword: COMMON_KEYWORD, page: 2 });
    expect(page2).toEqual({ items: ALL_FILMS.slice(2), more: false });
    expectNoUrlLeak(page2);

    const page3 = await search.search({ keyword: COMMON_KEYWORD, page: 3 });
    expect(page3).toEqual({ items: [], more: false });

    const bunnyPage2 = await search.search({ keyword: "Bunny", page: 2 });
    expect(bunnyPage2).toEqual({ items: [], more: false });
    expect(executedSources(runHppSpy.mock.calls).every(code => code === source100)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("executes 1.0.1 after upgrade and 1.0.0 after rollback with identical results", async () => {
    const runHppSpy = vi.spyOn(runtimeCore, "runHpp");
    const search = createOpenFilmsSearch({
      "1.0.0": source100,
      "1.0.1": source101,
    });
    const before = await Promise.all(QUERIES.map(query => search.search(query)));
    for (const page of before) expectNoUrlLeak(page);

    await search.activate("1.0.1");
    expect(search.version()).toBe("1.0.1");
    runHppSpy.mockClear();
    const upgraded = await Promise.all(QUERIES.map(query => search.search(query)));
    expect(upgraded).toEqual(before);
    for (const page of upgraded) expectNoUrlLeak(page);
    expect(upgraded[0]).toEqual({ items: ALL_FILMS.slice(0, 2), more: true });
    expect(upgraded[1]).toEqual({ items: ALL_FILMS.slice(2), more: false });
    expect(upgraded[2]).toEqual({
      items: [{ id: "big-buck-bunny", title: "大雄兔 / Big Buck Bunny" }],
      more: false,
    });
    expect(runHppSpy).toHaveBeenCalled();
    expect(executedSources(runHppSpy.mock.calls).every(code => code === source101)).toBe(true);

    search.rollback();
    expect(search.version()).toBe("1.0.0");
    runHppSpy.mockClear();
    const rolledBack = await Promise.all(QUERIES.map(query => search.search(query)));
    expect(rolledBack).toEqual(before);
    for (const page of rolledBack) expectNoUrlLeak(page);
    expect(runHppSpy).toHaveBeenCalled();
    expect(executedSources(runHppSpy.mock.calls).every(code => code === source100)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("cancels a pending activation on rollback and keeps 1.0.0 searchable", async () => {
    const search = createOpenFilmsSearch({
      "1.0.0": source100,
      "1.0.1": source101,
    });

    const pending = search.activate("1.0.1");
    search.rollback();
    await expect(pending).rejects.toThrow();
    expect(search.version()).toBe("1.0.0");
    expect(await search.search({ keyword: "Bunny", page: 1 })).toEqual({
      items: [{ id: "big-buck-bunny", title: "大雄兔 / Big Buck Bunny" }],
      more: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects modified candidates and unknown versions without executing them", async () => {
    const runHppSpy = vi.spyOn(runtimeCore, "runHpp");
    const tampered101 = source101.replace("大雄兔", "篡改影片");
    expect(tampered101).not.toBe(source101);
    const search = createOpenFilmsSearch({
      "1.0.0": source100,
      "1.0.1": tampered101,
    });
    const baseline = await search.search({ keyword: COMMON_KEYWORD, page: 1 });

    runHppSpy.mockClear();
    await expect(search.activate("1.0.1")).rejects.toThrow();
    expect(executedSources(runHppSpy.mock.calls)).not.toContain(tampered101);
    expect(search.version()).toBe("1.0.0");
    runHppSpy.mockClear();
    expect(await search.search({ keyword: COMMON_KEYWORD, page: 1 })).toEqual(baseline);
    expect(runHppSpy).toHaveBeenCalled();
    expect(executedSources(runHppSpy.mock.calls).every(code => code === source100)).toBe(true);

    runHppSpy.mockClear();
    await expect(search.activate("9.9.9")).rejects.toThrow();
    expect(runHppSpy).not.toHaveBeenCalled();
    expect(search.version()).toBe("1.0.0");
    runHppSpy.mockClear();
    expect(await search.search({ keyword: "Bunny", page: 1 })).toEqual({
      items: [{ id: "big-buck-bunny", title: "大雄兔 / Big Buck Bunny" }],
      more: false,
    });
    expect(runHppSpy).toHaveBeenCalled();
    expect(executedSources(runHppSpy.mock.calls).every(code => code === source100)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
