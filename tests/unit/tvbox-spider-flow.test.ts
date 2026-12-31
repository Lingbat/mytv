// Fixed synthetic TVBox-shaped JS fixture executed only in local QuickJS.
// Not a drpy2 engine or a general host: no loader, network, credentials, or real media.
import quickJsVariant from "@jitl/quickjs-singlefile-browser-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTvboxProvider } from "../../src/worker/lib/tvbox-spider";

const FIXTURE_SOURCE = String.raw`
(() => {
  "use strict";
  if (typeof fetch !== "undefined" || typeof process !== "undefined") {
    throw new Error("unexpected host access");
  }
  const CATALOG = [
    { id: "vod-101", name: "星港信号" },
    { id: "vod-102", name: "星港回声" },
  ];
  const MEDIA = {
    mainParser: "https://media.invalid/line-a/1-parser.m3u8",
    mainDirect: "https://media.invalid/line-a/2-direct.m3u8",
    backupDirect: "https://media.invalid/line-b/2-direct.m3u8",
  };
  const LINES = [
    { flag: "主线", rows: [["第1集", MEDIA.mainParser], ["第2集", MEDIA.mainDirect]] },
    { flag: "备用线", rows: [["第1集", "https://media.invalid/line-b/1-direct.m3u8"], ["第2集", MEDIA.backupDirect]] },
  ];
  const PLAY_FROM = LINES.map(line => line.flag).join("$$$");
  const PLAY_URL = LINES.map(line => line.rows.map(row => row[0] + "$" + row[1]).join("#")).join("$$$");
  const direct = url => JSON.stringify({ parse: 0, jx: 0, playUrl: "", url, header: {} });

  function itemOf(id) {
    const text = String(id);
    return CATALOG.find(item => text.endsWith(item.id)) || null;
  }

  return {
    search(keyword, page) {
      if (typeof keyword !== "string" || !Number.isInteger(page) || page < 1) {
        throw new Error("invalid search input");
      }
      const matches = CATALOG.filter(item => keyword.trim() && item.name.includes(keyword.trim()));
      const start = page - 1;
      return JSON.stringify({
        page,
        pagecount: Math.max(1, matches.length),
        limit: 1,
        total: matches.length,
        list: matches.slice(start, start + 1).map(item => ({
          vod_id: item.id,
          vod_name: item.name,
          vod_pic: "https://media.invalid/poster/" + item.id + ".jpg",
        })),
      });
    },
    detail(id) {
      const item = itemOf(id);
      if (!item) return JSON.stringify({ list: [] });
      return JSON.stringify({
        list: [{ vod_id: item.id, vod_name: item.name, vod_play_from: PLAY_FROM, vod_play_url: PLAY_URL }],
      });
    },
    play(flag, id) {
      if (flag === "主线" && id === MEDIA.mainParser) {
        return JSON.stringify({ parse: 1, jx: 0, playUrl: "", url: MEDIA.mainParser, header: {} });
      }
      if (flag === "主线" && id === MEDIA.mainDirect) return direct(MEDIA.mainDirect);
      if (flag === "备用线" && id === MEDIA.backupDirect) return direct(MEDIA.backupDirect);
      if (flag === "备用线" && id === "https://media.invalid/line-b/1-direct.m3u8") {
        return direct(id);
      }
      return JSON.stringify({
        parse: 1,
        jx: 0,
        playUrl: "",
        url: "https://media.invalid/fallback.m3u8",
        header: {},
      });
    },
  };
})()
`;

type FixtureOperation = "search" | "detail" | "play";
let wasmPromise: Promise<QuickJSWASMModule> | undefined;

function fixtureFailure(vm: QuickJSContext, handle: QuickJSHandle): Error {
  try {
    const detail = vm.dump(handle) as { message?: unknown } | null;
    return new Error(String(detail?.message ?? detail ?? "fixture failure"));
  } finally {
    handle.dispose();
  }
}

async function runFixedGuest(
  operation: FixtureOperation,
  args: ReadonlyArray<string | number>,
): Promise<string> {
  wasmPromise ??= newQuickJSWASMModuleFromVariant(quickJsVariant);
  const wasm = await wasmPromise;
  const runtime = wasm.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = performance.now() + 500;
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  const vm = runtime.newContext();
  try {
    const boot = vm.evalCode(FIXTURE_SOURCE, "synthetic-tvbox-fixture.js");
    if (boot.error) throw fixtureFailure(vm, boot.error);
    try {
      const fn = vm.getProp(boot.value, operation);
      const argHandles = args.map(arg => (
        typeof arg === "number" ? vm.newNumber(arg) : vm.newString(arg)
      ));
      try {
        const called = vm.callFunction(fn, vm.undefined, ...argHandles);
        if (called.error) throw fixtureFailure(vm, called.error);
        try {
          return vm.getString(called.value);
        } finally {
          called.value.dispose();
        }
      } finally {
        argHandles.forEach(handle => handle.dispose());
        fn.dispose();
      }
    } finally {
      boot.value.dispose();
    }
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

async function createFixtureProvider() {
  const spider = {
    async search(keyword: string, page: number): Promise<string> {
      return runFixedGuest("search", [keyword, page]);
    },
    async detail(id: string): Promise<string> {
      return runFixedGuest("detail", [id]);
    },
    async play(flag: string, id: string): Promise<string> {
      return runFixedGuest("play", [flag, id]);
    },
  };
  return createTvboxProvider({ id: "demo", name: "示例", searchable: 1 }, spider);
}

function stubNetworkGuard() {
  const guard = vi.fn(() => {
    throw new Error("network is disabled in fixture");
  });
  vi.stubGlobal("fetch", guard);
  return guard;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TVBox-shaped QuickJS fixture to MyTV provider flow", () => {
  it("maps search and multi-line detail results without exposing media addresses", async () => {
    const fetchGuard = stubNetworkGuard();
    const provider = await createFixtureProvider();

    const searched = await provider.search({ keyword: "星港", page: 1 });
    expect(searched).toEqual({
      list: [{
        id: expect.any(String),
        name: "星港信号",
        sourceId: "demo",
        source: "示例",
      }],
      more: true,
    });
    expect(JSON.stringify(searched)).not.toContain("media.invalid");

    const listed = searched.list[0];
    const detail = await provider.detail(listed.id);
    expect(detail).toEqual({
      id: listed.id,
      name: "星港信号",
      lines: [
        {
          label: "主线",
          episodes: [
            { id: expect.any(String), label: "第1集" },
            { id: expect.any(String), label: "第2集" },
          ],
        },
        {
          label: "备用线",
          episodes: [
            { id: expect.any(String), label: "第1集" },
            { id: expect.any(String), label: "第2集" },
          ],
        },
      ],
    });
    const episodeIds = detail.lines.flatMap(line => line.episodes.map(episode => episode.id));
    expect(new Set(episodeIds).size).toBe(4);
    expect(JSON.stringify(detail)).not.toContain("media.invalid");
    expect(fetchGuard).not.toHaveBeenCalled();
  });

  it("uses the selected line and episode, rejects parse=1, and keeps play results address-free", async () => {
    const fetchGuard = stubNetworkGuard();
    const provider = await createFixtureProvider();
    const searched = await provider.search({ keyword: "星港", page: 1 });
    const detail = await provider.detail(searched.list[0].id);

    const parserRejected = await provider.play(detail.lines[0].episodes[0].id);
    expect(parserRejected).toEqual({ status: "needs_parser" });
    expect(JSON.stringify(parserRejected)).not.toContain("media.invalid");

    const directCandidate = await provider.play(detail.lines[1].episodes[1].id);
    expect(directCandidate).toEqual({ status: "direct_candidate" });
    expect(JSON.stringify(directCandidate)).not.toContain("media.invalid");
    expect(fetchGuard).not.toHaveBeenCalled();
  });
});
