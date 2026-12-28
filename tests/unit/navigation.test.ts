import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createStepHistory, createListPosition } = await import(
  pathToFileURL(resolve("public/assets/navigation.js")).href
) as {
  createStepHistory: (options?: {
    capture?: () => unknown;
    captureDeparture?: (href: string) => unknown;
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
  createListPosition: (root: any, options: {
    anchorSelector: string;
    anchorKey: (node: any) => string;
    focusAttributes: string[];
  }) => {
    capture: () => any;
    prepare: (position: any) => unknown;
    apply: (request: unknown) => boolean;
    destroy: () => void;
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
    dispatchPageHide() {
      win.dispatchEvent(new Event("pagehide"));
    },
    dispatchPersistedPageShow() {
      const event = new Event("pageshow");
      Object.defineProperty(event, "persisted", { value: true });
      win.dispatchEvent(event);
    },
    dispatchKey(key: string) {
      const event = new Event("keydown", { cancelable: true });
      Object.defineProperty(event, "key", { value: key });
      win.dispatchEvent(event);
      return event;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shared step history", () => {
  it("checkpoints the departing audio entry on a native route traversal", async () => {
    const harness = createHarness({ urls: ["/music"] });
    let mounted = { href: "/music", query: "first" };
    const steps = createStepHistory({
      capture: () => mounted,
      captureDeparture: href => href === mounted.href ? mounted : null,
      restore: value => { mounted = value; },
    });
    harness.history.pushState(null, "", "/radio");
    mounted = { href: "/radio", query: "" };
    steps.push();
    mounted.query = "station";
    harness.history.back();
    await flush();
    expect(mounted).toEqual({ href: "/music", query: "first" });
    harness.history.forward();
    await flush();
    expect(mounted).toEqual({ href: "/radio", query: "station" });
    expect(JSON.stringify(harness.history.state)).not.toContain("station");
    steps.destroy();
  });

  it("restores a list anchor and focus only while the viewport is untouched", () => {
    const { win, document } = createHarness();
    const body = {};
    const old = {
      getAttribute: () => "track",
      getBoundingClientRect: () => ({ height: 30, top: 100, bottom: 130 }),
      closest: () => null,
      focus: vi.fn(),
    };
    const root = new EventTarget() as EventTarget & Record<string, any>;
    const doc = Object.assign(document, { defaultView: win, activeElement: old as unknown, body });
    Object.assign(win, { scrollY: 500, innerHeight: 700, scrollTo: vi.fn() });
    Object.assign(root, { ownerDocument: doc, querySelectorAll: () => [old], contains: () => true });
    const position = createListPosition(root, {
      anchorSelector: "[data-focus]", anchorKey: node => node.getAttribute("data-focus"),
      focusAttributes: ["data-focus"],
    });
    const snapshot = position.capture();
    doc.activeElement = body;
    win.scrollY = 0;
    old.getBoundingClientRect = () => ({ height: 30, top: 480, bottom: 510 });
    expect(position.apply(position.prepare(snapshot))).toBe(true);
    expect(win.scrollTo).toHaveBeenCalledWith({ top: 380, left: 0, behavior: "auto" });
    expect(old.focus).toHaveBeenCalledWith({ preventScroll: true });
    const interrupted = position.prepare(snapshot);
    win.dispatchEvent(new Event("wheel"));
    expect(position.apply(interrupted)).toBe(false);
    expect(win.scrollTo).toHaveBeenCalledTimes(1);
    expect(old.focus).toHaveBeenCalledTimes(1);
    position.destroy();
  });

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

  it("starts the latest rapid restore immediately and invalidates older work", async () => {
    createHarness();
    let state: any = { view: "a", delay: 15 };
    let generation = 0;
    const started: string[] = [];
    const committed: string[] = [];
    const history = createStepHistory({
      capture: () => state,
      restore: async snapshot => {
        const ticket = ++generation;
        started.push(snapshot.view);
        await flush(snapshot.delay);
        if (ticket !== generation) return;
        state = snapshot;
        committed.push(snapshot.view);
      },
      backOverlay: () => false,
    });
    state = { view: "b", delay: 30 };
    history.push();
    state = { view: "c", delay: 0 };
    history.push();
    history.back();
    await flush(1);
    history.back();
    await flush(2);
    expect(started).toEqual(["b", "a"]);
    expect(committed).toEqual([]);
    await flush(60);
    expect(state.view).toBe("a");
    expect(committed).toEqual(["a"]);
  });

  it("checkpoints the departing step before back so forward keeps latest progress", async () => {
    const harness = createHarness();
    let state: any = { view: "detail", time: 0 };
    const history = createStepHistory({
      capture: () => state,
      restore: snapshot => { state = snapshot; },
      backOverlay: () => false,
    });
    state = { view: "play", time: 0 };
    history.push();
    state.time = 300;
    harness.history.back();
    await flush();
    expect(state).toEqual({ view: "detail", time: 0 });
    harness.history.forward();
    await flush();
    expect(state).toEqual({ view: "play", time: 300 });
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

  it("routes global BrowserBack and GoBack keys through overlays, history and the privacy gate", async () => {
    const harness = createHarness({ urls: ["/outside", "/vod"], index: 1 });
    let state: any = { view: "list" };
    let overlayOpen = true;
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
    const overlayIndex = harness.history.index;

    const browserBack = harness.dispatchKey("BrowserBack");
    expect(browserBack.defaultPrevented).toBe(true);
    expect(harness.history.index).toBe(overlayIndex);

    const goBack = harness.dispatchKey("GoBack");
    expect(goBack.defaultPrevented).toBe(true);
    await flush();
    expect(harness.history.index).toBe(overlayIndex - 1);
    expect(state.view).toBe("list");

    state = { view: "play" };
    history.push();
    harness.setGateBlocked(true);
    const blocked = harness.dispatchKey("BrowserBack");
    expect(blocked.defaultPrevented).toBe(false);
    expect(harness.history.index).toBe(overlayIndex);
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

  it("checkpoints pagehide and schedules BFCache restores, then removes listeners on destroy", async () => {
    const harness = createHarness();
    let state: any = { view: "list" };
    const restore = vi.fn((snapshot: any) => { state = snapshot; });
    const history = createStepHistory({
      capture: () => state,
      restore,
      backOverlay: () => false,
    });
    state = { view: "play", time: 0 };
    history.push();
    state.time = 77;
    harness.dispatchPageHide();
    harness.dispatchPersistedPageShow();
    await flush();
    expect(restore).toHaveBeenCalledWith({ view: "play", time: 77 });
    expect(state).toEqual({ view: "play", time: 77 });

    history.destroy();
    expect(history.push()).toBe(false);
    expect(history.back()).toBe(false);
    restore.mockClear();
    harness.setIndex(0);
    harness.win.dispatchEvent(new Event("popstate"));
    harness.dispatchRemoteBack();
    harness.dispatchKey("BrowserBack");
    await flush();
    expect(restore).not.toHaveBeenCalled();
  });
});

describe("app navigation wiring", () => {
  const app = readFileSync(resolve("public/assets/app.js"), "utf8");
  const navigation = readFileSync(resolve("public/assets/navigation.js"), "utf8");
  const picker = readFileSync(resolve("public/assets/vod-picker.js"), "utf8");

  it("routes popstate through the shared engine first and snapshots only live memory", () => {
    expect(app).toMatch(/import \{[^}]*\bcreateStepHistory\b[^}]*\} from '\.\/navigation\.js'/);
    expect(app).toContain("stepHistory.handlePopState(event)");
    expect(app).toContain("captureLiveState");
    expect(app).toContain("restoreLiveState");
    expect(app).toContain("steps.replace();");
    expect(app).toContain("steps.push();");
    expect(navigation).toContain("hist.state");
    expect(navigation).toContain("mytv:remote");
    expect(navigation).toContain("samePage: true");
  });

  it("owns global back keys and BFCache restore without duplicate live handlers", () => {
    expect(navigation).toContain("addEventListener('keydown', onKeyDown)");
    expect(navigation).toContain("checkpointCurrent");
    expect(navigation).toContain("addEventListener('pagehide', onPageHide)");
    expect(app).not.toContain("BrowserBack");
    expect(app).not.toContain("GoBack");
    expect(app).not.toContain("window.addEventListener('pageshow'");
  });

  it("exposes closeOverlay from the VOD picker for back handling", () => {
    expect(picker).toContain("function closeOverlay()");
    expect(picker).toMatch(/return\s*\{\s*element, ready, reset, closeOverlay, destroy/);
    expect(app).toContain("registerBack:fn => register('backHub')(() => hubVisible && !stageRoot.hidden && fn())");
    expect(app).toContain("vodNavigation?.backHub?.()");
  });
});
