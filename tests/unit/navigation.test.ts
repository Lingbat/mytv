import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createStepHistory } = await import(
  pathToFileURL(resolve("public/assets/navigation.js")).href
) as {
  createStepHistory: (options?: {
    capture?: () => unknown;
    restore?: (snapshot: any) => unknown;
    backOverlay?: () => boolean;
  }) => {
    push: (url?: string) => boolean;
    replace: (url?: string) => boolean;
    back: (options?: { samePage?: boolean }) => boolean;
    destroy: () => void;
    reset: () => boolean;
    handlePopState: (event?: Event) => boolean;
  };
};

const flush = (ms = 0) => new Promise<void>(resolvePromise => setTimeout(resolvePromise, ms));

function createHarness(options: { urls?: string[]; index?: number } = {}) {
  const win = new EventTarget() as EventTarget & Record<string, any>;
  const urls = options.urls || ["/live"];
  let index = options.index ?? urls.length - 1;
  let gateBlocked = false;

  const location = {
    pathname: "/",
    search: "",
    hash: "",
    href: "https://mytv.test/",
  };

  const entries = urls.map(url => ({ url, state: null as any }));
  function syncLocation() {
    const url = new URL(entries[index].url, "https://mytv.test/");
    location.pathname = url.pathname;
    location.search = url.search;
    location.hash = url.hash;
    location.href = url.href;
  }
  syncLocation();

  const history = {
    get state() { return entries[index].state; },
    get length() { return entries.length; },
    get index() { return index; },
    pushState(state: any, _title: string, url?: string) {
      const next = url || entries[index].url;
      entries.splice(index + 1);
      entries.push({ url: next, state });
      index = entries.length - 1;
      syncLocation();
    },
    replaceState(state: any, _title: string, url?: string) {
      if (url) entries[index].url = url;
      entries[index].state = state;
      syncLocation();
    },
    back() {
      if (index <= 0) return;
      index -= 1;
      syncLocation();
      win.dispatchEvent(new Event("popstate"));
    },
    forward() {
      if (index >= entries.length - 1) return;
      index += 1;
      syncLocation();
      win.dispatchEvent(new Event("popstate"));
    },
  };

  const document = {
    documentElement: {
      getAttribute: (name: string) => name === "data-mytv-remote-gate" && gateBlocked ? "blocked" : null,
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  win.history = history;
  win.location = location;
  win.document = document;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", document);

  return {
    win,
    history,
    location,
    document,
    entries,
    setGateBlocked(blocked: boolean) { gateBlocked = blocked; },
    setIndex(next: number) {
      index = Math.max(0, Math.min(entries.length - 1, next));
      syncLocation();
    },
    dispatchRemoteBack() {
      const event = new Event("mytv:remote");
      Object.defineProperty(event, "detail", { value: { action: "navigateBack" } });
      win.dispatchEvent(event);
    },
    dispatchPersistedPageShow() {
      const event = new Event("pageshow");
      Object.defineProperty(event, "persisted", { value: true });
      win.dispatchEvent(event);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shared step history", () => {
  it("stores only opaque markers and restores snapshots on back and forward", async () => {
    const harness = createHarness({ urls: ["/outside", "/live"], index: 1 });
    let state: any = { view: "list", token: "private-pin-123456" };
    const restore = vi.fn((snapshot: any) => { state = snapshot; });
    const history = createStepHistory({
      capture: () => state,
      restore,
      backOverlay: () => false,
    });

    const initialMarker = harness.history.state;
    expect(Object.keys(initialMarker)).toEqual(["__mytvStep"]);
    expect(typeof initialMarker.__mytvStep).toBe("string");
    expect(JSON.stringify(initialMarker)).not.toContain("private-pin-123456");
    expect(JSON.stringify(initialMarker)).not.toContain("/live");

    state = { view: "play", media: "mytv-media-secret" };
    expect(history.push()).toBe(true);
    expect(harness.history.length).toBe(3);
    expect(JSON.stringify(harness.history.state)).not.toContain("mytv-media-secret");

    expect(history.back()).toBe(true);
    await flush();
    expect(state).toEqual({ view: "list", token: "private-pin-123456" });
    expect(restore).toHaveBeenCalledTimes(1);
    // The entry before the engine baseline is outside the controlled trail.
    expect(history.back()).toBe(false);
    expect(harness.history.index).toBe(1);

    harness.history.forward();
    await flush();
    expect(state).toEqual({ view: "play", media: "mytv-media-secret" });
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it("checkpoints pre-operation state with replace and deduplicates identical pushes", async () => {
    const harness = createHarness();
    let state: any = { view: "list", scroll: 0 };
    const history = createStepHistory({
      capture: () => state,
      restore: snapshot => { state = snapshot; },
      backOverlay: () => false,
    });

    expect(history.push()).toBe(false);
    expect(harness.history.length).toBe(1);

    state = { view: "list", scroll: 180 };
    expect(history.replace()).toBe(true);
    expect(harness.history.length).toBe(1);
    state = { view: "play" };
    expect(history.push()).toBe(true);
    expect(history.push()).toBe(false);
    expect(harness.history.length).toBe(2);

    history.back();
    await flush();
    expect(state).toEqual({ view: "list", scroll: 180 });
  });

  it("clones captured objects so later mutation cannot rewrite earlier snapshots", async () => {
    const harness = createHarness();
    const shared = { view: "list", scroll: 10 };
    const history = createStepHistory({
      capture: () => shared,
      restore: snapshot => { shared.view = snapshot.view; shared.scroll = snapshot.scroll; },
      backOverlay: () => false,
    });
    shared.view = "play";
    history.push();
    shared.view = "other";
    history.back();
    await flush();
    expect(shared).toEqual({ view: "list", scroll: 10 });
  });

  it("gives overlays and fullscreen priority before consuming browser history", () => {
    const harness = createHarness();
    let overlayOpen = true;
    let state = { view: "list" };
    const history = createStepHistory({
      capture: () => state,
      restore: snapshot => { state = snapshot; },
      backOverlay: () => {
        if (!overlayOpen) return false;
        overlayOpen = false;
        return true;
      },
    });
    state = { view: "play" };
    history.push();
    const index = harness.history.index;
    expect(history.back()).toBe(true);
    expect(overlayOpen).toBe(false);
    expect(harness.history.index).toBe(index);
    expect(history.back()).toBe(true);
    expect(harness.history.index).toBe(index - 1);
  });

  it("serializes rapid asynchronous restores so the latest step wins", async () => {
    createHarness();
    let state: any = { view: "a", delay: 0 };
    const restored: string[] = [];
    const history = createStepHistory({
      capture: () => state,
      restore: async snapshot => {
        await flush(snapshot.delay);
        state = snapshot;
        restored.push(snapshot.view);
      },
      backOverlay: () => false,
    });
    state = { view: "b", delay: 30 };
    history.push();
    state = { view: "c", delay: 0 };
    history.push();
    history.back();
    history.back();
    await flush(70);
    expect(state.view).toBe("a");
    expect(restored).toEqual(["b", "a"]);
  });

  it("reset clears memory and unknown stale entries never restore old snapshots", async () => {
    const harness = createHarness();
    let state: any = { view: "list" };
    const restore = vi.fn((snapshot: any) => { state = snapshot; });
    const history = createStepHistory({
      capture: () => state,
      restore,
      backOverlay: () => false,
    });
    state = { view: "play" };
    history.push();
    const beforeReset = harness.history.state;
    expect(history.reset()).toBe(true);
    expect(harness.history.state).not.toEqual(beforeReset);
    expect(history.back()).toBe(false);

    restore.mockClear();
    harness.history.back();
    await flush();
    expect(restore).not.toHaveBeenCalled();
    expect(state.view).toBe("play");
  });

  it("handles navigateBack only inside the current page and ignores private views", async () => {
    const harness = createHarness();
    let state: any = { view: "list" };
    const history = createStepHistory({
      capture: () => state,
      restore: snapshot => { state = snapshot; },
      backOverlay: () => false,
    });
    state = { view: "play" };
    history.push();
    harness.setGateBlocked(true);
    harness.dispatchRemoteBack();
    expect(harness.history.index).toBe(1);
    harness.setGateBlocked(false);
    harness.dispatchRemoteBack();
    await flush();
    expect(harness.history.index).toBe(0);
    expect(state.view).toBe("list");

    // A previous managed entry on another route must not be crossed by remote back.
    state = { view: "other-route" };
    history.push("/vod");
    expect(harness.history.index).toBe(1);
    harness.dispatchRemoteBack();
    expect(harness.history.index).toBe(1);
  });

  it("reconciles BFCache restores and removes listeners on destroy", async () => {
    const harness = createHarness();
    let state = { view: "list" };
    const restore = vi.fn((snapshot: any) => { state = snapshot; });
    const history = createStepHistory({
      capture: () => state,
      restore,
      backOverlay: () => false,
    });
    state = { view: "play" };
    history.push();
    harness.setIndex(0);
    harness.dispatchPersistedPageShow();
    await flush();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(state.view).toBe("list");
    expect(history.back()).toBe(false);

    history.destroy();
    expect(history.push()).toBe(false);
    expect(history.back()).toBe(false);
    restore.mockClear();
    harness.setIndex(1);
    harness.win.dispatchEvent(new Event("popstate"));
    harness.dispatchRemoteBack();
    await flush();
    expect(restore).not.toHaveBeenCalled();
  });
});

describe("app navigation wiring", () => {
  const app = readFileSync(resolve("public/assets/app.js"), "utf8");
  const navigation = readFileSync(resolve("public/assets/navigation.js"), "utf8");

  it("routes popstate through the shared engine first and snapshots only live memory", () => {
    expect(app).toContain("import {createStepHistory} from './navigation.js'");
    expect(app).toContain("stepHistory.handlePopState(event)");
    expect(app).toContain("captureLiveState");
    expect(app).toContain("restoreLiveState");
    expect(app).toContain("steps.replace();");
    expect(app).toContain("steps.push();");
    expect(navigation).toContain("hist.state");
    expect(navigation).toContain("mytv:remote");
    expect(navigation).toContain("samePage: true");
  });
});
