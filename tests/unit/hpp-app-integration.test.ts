import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const {hlsPolicy} = await import(new URL("../../public/assets/hls-policy.js", import.meta.url).href);
const appSource = readFileSync("public/assets/app.js", "utf8");
const indexSource = readFileSync("public/index.html", "utf8");
const swSource = readFileSync("public/sw.js", "utf8");

function between(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(start, startMarker).toBeGreaterThanOrEqual(0);
  expect(end, endMarker).toBeGreaterThan(start);
  return source.slice(start, end);
}

function fakeElement(tag: string, attrs: Record<string, unknown> = {}) {
  const node: any = {
    tagName: tag.toUpperCase(),
    children: [] as any[],
    attributes: { ...attrs },
    hidden: false,
    disabled: false,
    paused: false,
    src: "",
    loaded: false,
    removed: false,
    played: 0,
    ...attrs,
    replaceChildren(...items: any[]) { this.children = items.flat(Infinity).filter(Boolean); },
    append(...items: any[]) { this.children.push(...items); },
    removeAttribute(name: string) { if (name === "src") this.src = ""; delete this.attributes[name]; },
    load() { this.loaded = true; },
    pause() { this.paused = true; },
    remove() { this.removed = true; },
    play() { this.played += 1; return Promise.resolve(); },
    _listeners: {} as Record<string, Array<(event: any) => void>>,
    addEventListener(type: string, handler: (event: any) => void) {
      (this._listeners[type] ||= []).push(handler);
    },
    dispatch(type: string) {
      for (const handler of this._listeners[type] || []) {
        handler({ type, target: this, currentTarget: this, preventDefault() {} });
      }
    },
    canPlayType() { return ""; },
  };
  return node;
}

function fakeH(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) {
  const node = fakeElement(tag, attrs || {});
  node.children = children.filter((child) => child !== null && child !== undefined && child !== false);
  return node;
}

function nodeText(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (typeof node.textContent === "string") return node.textContent;
  return (node.children || []).map(nodeText).join("");
}

function nodesByPlayerAction(node: any, action: string): any[] {
  const found: any[] = [];
  const walk = (item: any) => {
    if (!item || typeof item === "string") return;
    if (item["data-hpp-player-action"] === action) found.push(item);
    for (const child of item.children || []) walk(child);
  };
  walk(node);
  return found;
}

describe("HPP app.js 接线与同源播放契约", () => {
  it("apiRequest 透传 signal，AbortError 不触发未授权跳转", async () => {
    const block = between(
      appSource,
      "function abortedRequestError(signal) {",
      "function handleUnauthorized() {",
    );
    let capturedInit: any = null;
    const fetchMock = vi.fn(async (_path: string, init: any) => {
      capturedInit = init;
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    });
    const handleUnauthorized = vi.fn();
    class ApiError extends Error {
      status: number;
      code: string;
      details: unknown;
      constructor(status: number, code: string, message: string, details?: unknown) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
      }
    }
    const context: any = {
      PUBLIC_AUTH_PATHS: new Set(["/api/auth/login", "/api/auth/setup"]),
      authState: { user: { id: "member" }, csrfToken: "csrf-token" },
      STATUS_FALLBACK: {},
      ApiError,
      handleUnauthorized,
      fetch: fetchMock,
      DOMException,
      AbortController,
    };
    runInNewContext(`${block}\nthis.__apiRequest = apiRequest;`, context, { filename: "app-apiRequest.js" });

    const controller = new AbortController();
    controller.abort();
    await expect(context.__apiRequest("/api/hpp/install/play", {
      method: "POST",
      body: { ok: true },
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedInit.credentials).toBe("same-origin");
    expect(capturedInit.signal).toBe(controller.signal);
    expect(capturedInit.headers["X-CSRF-Token"]).toBe("csrf-token");
    expect(handleUnauthorized).not.toHaveBeenCalled();

    // A non-abort network failure keeps the existing ApiError path.
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(context.__apiRequest("/api/hpp", { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: "network_error", status: 0 });
    expect(handleUnauthorized).not.toHaveBeenCalled();
  });

  it("只允许把同源 /p 地址交给视频元素，拒绝上游 URL 与跨源 /p", () => {
    const block = between(
      appSource,
      "const HPP_MEDIA_HEADER_ALLOWLIST = new Set([",
      "function createHppVodPlayer(root, h) {",
    );
    const context: any = {
      window: { location: { origin: "https://mytv.test" } },
      URL,
    };
    runInNewContext(`${block}\nthis.__hpp = { hppSameOriginPlaybackPath, hppPlaybackFormat, hppPlaybackHeaders };`, context, {
      filename: "app-hpp-helpers.js",
    });
    const { hppSameOriginPlaybackPath, hppPlaybackFormat, hppPlaybackHeaders } = context.__hpp;

    expect(hppSameOriginPlaybackPath("/p/abc")).toBe("/p/abc");
    expect(hppSameOriginPlaybackPath("/p/abc?x=1#frag")).toBe("/p/abc?x=1");
    expect(hppSameOriginPlaybackPath("https://mytv.test/p/abc")).toBe("/p/abc");
    expect(hppSameOriginPlaybackPath("https://cdn.example/seg.ts")).toBe("");
    expect(hppSameOriginPlaybackPath("https://evil.example/p/token")).toBe("");
    expect(hppSameOriginPlaybackPath("//cdn.example/p/token")).toBe("");
    expect(hppSameOriginPlaybackPath("/api/play")).toBe("");
    expect(hppSameOriginPlaybackPath("javascript:alert(1)")).toBe("");

    expect(hppPlaybackFormat({ format: "hls", url: "https://cdn.example/x" })).toBe("hls");
    expect(hppPlaybackFormat({ format: "progressive", url: "https://cdn.example/x" })).toBe("progressive");
    expect(hppPlaybackFormat({ format: "dash", url: "https://cdn.example/x.m3u8" })).toBe("");
    expect(hppPlaybackFormat({ url: "https://cdn.example/x.m3u8" })).toBe("hls");
    expect(hppPlaybackFormat({ url: "https://cdn.example/x.mp4" })).toBe("progressive");

    expect(hppPlaybackHeaders({
      headers: {
        Referer: "https://ref.example/",
        "User-Agent": "Test-UA",
        Authorization: "Bearer secret",
        Cookie: "sid=1",
        "X-Custom": "nope",
      },
    })).toEqual({ referer: "https://ref.example/", "user-agent": "Test-UA" });
  });

  it("显式选择媒体流后只 POST 安装 UUID 的 /play，并用同源 /p 驱动 Hls，清理时调用 stop", async () => {
    const block = between(
      appSource,
      "const HPP_MEDIA_HEADER_ALLOWLIST = new Set([",
      "function createPlaybackController(options) {",
    );
    const apiRequest: any = vi.fn(async () => ({
      url: "/p/safe-hls-token",
      leaseId: "lease-hls",
      kind: "hls",
      expiresAt: Date.now() + 60_000,
    }));
    const sendStopKeepalive = vi.fn();
    class FakeHls {
      static instances: FakeHls[] = [];
      static Events = { ERROR: "error", MANIFEST_PARSED: "manifest" };
      source = "";
      destroyed = false;
      attached: any = null;
      constructor(public config: unknown) { FakeHls.instances.push(this); }
      static isSupported() { return true; }
      on() {}
      attachMedia(video: any) { this.attached = video; }
      loadSource(url: string) { this.source = url; }
      destroy() { this.destroyed = true; }
    }
    const windowMock: any = {
      location: { origin: "https://mytv.test" },
      Hls: FakeHls,
    };
    const context: any = {
      window: windowMock,
      hlsPolicy,
      URL,
      AbortController,
      apiRequest,
      sendStopKeepalive,
    };
    runInNewContext(`${block}\nthis.__createHppVodPlayer = createHppVodPlayer;`, context, {
      filename: "app-hpp-player.js",
    });
    FakeHls.instances = [];
    const root = fakeElement("section");
    root.hidden = true;
    const player = context.__createHppVodPlayer(root, fakeH);
    const installId = "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b";
    const upstream = "https://cdn.example/private/video.m3u8?token=SECRET_UPSTREAM";

    await player.play({
      format: "hls",
      label: "1080P",
      url: upstream,
      headers: { Referer: "https://ref.example/", Authorization: "Bearer nope" },
    }, { plugin: { id: installId, pluginId: "meta.id", name: "演示插件" } });

    expect(apiRequest).toHaveBeenCalledWith(
      `/api/hpp/${installId}/play`,
      expect.objectContaining({
        method: "POST",
        signal: expect.any(AbortSignal),
        body: {
          url: upstream,
          format: "hls",
          headers: { referer: "https://ref.example/" },
        },
      }),
    );
    expect(apiRequest.mock.calls[0][0]).not.toContain("meta.id");
    expect(FakeHls.instances).toHaveLength(1);
    expect(FakeHls.instances[0].source).toBe("/p/safe-hls-token");
    expect(FakeHls.instances[0].attached?.src).toBe("");
    expect(nodeText(root)).not.toContain("cdn.example");
    expect(nodeText(root)).not.toContain("SECRET_UPSTREAM");
    expect(FakeHls.instances[0].attached?.src).not.toContain("cdn.example");

    player.destroy();
    expect(FakeHls.instances[0].destroyed).toBe(true);
    expect(apiRequest).toHaveBeenCalledWith("/api/play/stop", {
      method: "POST",
      body: { leaseId: "lease-hls" },
    });

    // A second player accepts an absolute same-origin /p URL for progressive.
    apiRequest.mockReset();
    apiRequest.mockResolvedValueOnce({
      url: "https://mytv.test/p/safe-prog-token?x=1",
      leaseId: "lease-prog",
      kind: "progressive",
    });
    const progRoot = fakeElement("section");
    const progPlayer = context.__createHppVodPlayer(progRoot, fakeH);
    await progPlayer.play({
      format: "progressive",
      label: "720P",
      url: "https://cdn.example/video.mp4",
    }, { plugin: { id: installId, name: "演示插件" } });
    const video = progRoot.children.find((child: any) => child.tagName === "VIDEO");
    expect(video?.src).toBe("/p/safe-prog-token?x=1");
    expect(video?.loaded).toBe(true);
    expect(nodeText(progRoot)).not.toContain("cdn.example");

    // Cross-origin or non-/p responses are rejected before touching the video.
    apiRequest.mockReset();
    apiRequest.mockResolvedValueOnce({
      url: "https://cdn.example/p/not-same-origin",
      leaseId: "lease-bad",
      kind: "progressive",
    });
    apiRequest.mockResolvedValueOnce({ ok: true });
    const badRoot = fakeElement("section");
    const badPlayer = context.__createHppVodPlayer(badRoot, fakeH);
    await expect(badPlayer.play({
      format: "progressive",
      url: "https://cdn.example/video.mp4",
    }, { plugin: { id: installId, name: "演示插件" } })).rejects.toThrow("同源播放地址");
    expect(badRoot.children).toEqual([]);
    expect(apiRequest).toHaveBeenCalledWith("/api/play/stop", {
      method: "POST",
      body: { leaseId: "lease-bad" },
    });

    // Pagehide/destroy keepalive path uses the same stop endpoint helper.
    sendStopKeepalive.mockClear();
    const keepRoot = fakeElement("section");
    apiRequest.mockReset();
    apiRequest.mockResolvedValueOnce({
      url: "/p/keep-token",
      leaseId: "lease-keep",
      kind: "progressive",
    });
    const keepPlayer = context.__createHppVodPlayer(keepRoot, fakeH);
    await keepPlayer.play({
      format: "progressive",
      url: "https://cdn.example/video.mp4",
    }, { plugin: { id: installId, name: "演示插件" } });
    keepPlayer.destroy({ keepalive: true });
    expect(sendStopKeepalive).toHaveBeenCalledWith("lease-keep");
  });

  it("HPP 播放器提供线路、清晰度与重试控件，回调不把上游地址写入 DOM", async () => {
    const block = between(
      appSource,
      "const HPP_MEDIA_HEADER_ALLOWLIST = new Set([",
      "function createPlaybackController(options) {",
    );
    const apiRequest = vi.fn(async () => ({
      url: "/p/safe-control-token",
      leaseId: "lease-controls",
      kind: "progressive",
    }));
    const context: any = {
      window: { location: { origin: "https://mytv.test" } },
      URL,
      AbortController,
      apiRequest,
      sendStopKeepalive: vi.fn(),
    };
    runInNewContext(`${block}\nthis.__createHppVodPlayer = createHppVodPlayer;`, context, {
      filename: "app-hpp-player-controls.js",
    });
    const root = fakeElement("section");
    root.hidden = true;
    const player = context.__createHppVodPlayer(root, fakeH);
    const onSelectStream = vi.fn(async () => true);
    const onSelectLine = vi.fn(async () => true);
    const onRetry = vi.fn(async () => false);
    await player.play({
      format: "progressive",
      label: "1080P",
      url: "https://cdn.example/private.mp4?token=SECRET_UPSTREAM",
    }, {
      plugin: { id: "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b", name: "演示插件" },
      title: "影片详情",
      lineName: "线路乙",
      lineIndex: 1,
      episodeName: "第 1 集",
      lines: [
        { index: 0, name: "线路甲" },
        { index: 1, name: "线路乙" },
      ],
      streams: [
        { index: 0, label: "1080P", height: 1080 },
        { index: 1, label: "720P", height: 720 },
      ],
      streamIndex: 0,
      onSelectStream,
      onSelectLine,
      onRetry,
    });

    const activeVideo = root.children.find((n:any)=>n.tagName==="VIDEO");
    activeVideo.currentTime=32.75;
    const lineButtons = nodesByPlayerAction(root, "line");
    expect(lineButtons).toHaveLength(2);
    expect(lineButtons[1]["aria-pressed"]).toBe("true");
    lineButtons[0].dispatch("click");
    expect(onSelectLine).toHaveBeenCalledWith(0, 32.75);

    const qualityButtons = nodesByPlayerAction(root, "quality");
    expect(qualityButtons).toHaveLength(2);
    expect(qualityButtons[0]["aria-pressed"]).toBe("true");
    qualityButtons[1].dispatch("click");
    expect(onSelectStream).toHaveBeenCalledWith(1, 32.75);

    const retryButton = nodesByPlayerAction(root, "retry")[0];
    expect(retryButton).toBeTruthy();
    retryButton.dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(32.75);
    expect(nodeText(root)).toContain("重试失败");
    expect(retryButton.disabled).toBe(false);

    onRetry.mockResolvedValueOnce(true);
    retryButton.dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(nodeText(root)).toContain("已重新解析");
    expect(nodeText(root)).not.toContain("cdn.example");
    expect(nodeText(root)).not.toContain("SECRET_UPSTREAM");
    player.destroy();
  });

  it("app.js 在 /vod 与管理视频源页动态挂载，且不把上游 URL 写入 DOM", () => {
    expect(appSource).toContain("import('./hpp-center.js')");
    expect(appSource).toContain("mountHppCatalog(hppRoot, {");
    expect(appSource).toMatch(/mountHppAdmin\(hppAdminRoot, \{\s*h, apiRequest, onSummary:/);
    expect(appSource).toContain("onPlay: (selected, context) => { catalog.stopHub?.(); return hppPlayer.play(selected, context); }");
    expect(appSource).toContain("onSessionReset: () => hppPlayer.destroy()");
    expect(appSource).toContain("'/api/hpp/' + encodeURIComponent(currentPluginId) + '/play'");
    expect(appSource).toContain("'/api/play/stop'");
    expect(appSource).toContain("window.addEventListener('pagehide', onHppPageHide)");
    expect(appSource).toContain("window.Hls");
    expect(appSource).not.toMatch(/element\.src\s*=\s*sourceUrl/);
    expect(appSource).not.toMatch(/video\.src\s*=\s*stream\.url/);
    expect(indexSource).toContain('id="hpp-admin-panel"');
    expect(indexSource).toContain('href="/assets/hpp-center.css"');
    for (const asset of [
      "/assets/hpp-center.css",
      "/assets/hpp-center.js",
      "/assets/hpp-client.js",
      "/assets/hpp-worker.js",
    ]) {
      expect(swSource, asset).toContain(`'${asset}'`);
    }
    expect(swSource).toContain("SHELL_CACHE = CACHE_PREFIX + 'v' + PWA_VERSION + '-r46'");
  });

  it("HPP 播放器恢复续播时间并把进度回调交给 app 片库接线", async () => {
    const block = between(
      appSource,
      "const HPP_MEDIA_HEADER_ALLOWLIST = new Set([",
      "function createPlaybackController(options) {",
    );
    const apiRequest: any = vi.fn(async () => ({
      url: "/p/progress-token",
      leaseId: "lease-progress",
      kind: "progressive",
      expiresAt: Date.now() + 60_000,
    }));
    const context: any = {
      window: { location: { origin: "https://mytv.test" } },
      URL,
      AbortController,
      apiRequest,
      sendStopKeepalive: vi.fn(),
    };
    runInNewContext(`${block}\nthis.__createHppVodPlayer = createHppVodPlayer;`, context, {
      filename: "app-hpp-progress.js",
    });
    function eventH(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]) {
      const node: any = fakeH(tag, attrs, ...children);
      if (tag === "video") {
        node.listeners = {};
        node.duration = 0;
        node.currentTime = 0;
        node.ended = false;
        node.addEventListener = (type: string, fn: () => void) => {
          (node.listeners[type] ||= []).push(fn);
        };
      }
      return node;
    }
    const root = fakeElement("section");
    const onProgress = vi.fn();
    const player = context.__createHppVodPlayer(root, eventH, { onProgress });
    const work = { workId: "tmdb:movie:55", name: "收藏影片" };
    const source = { sourceType: "hpp", sourceId: "install", itemId: "m1" };
    await player.play({
      format: "progressive",
      url: "https://media.example/video.mp4",
    }, {
      plugin: { id: "install", name: "演示插件" },
      work,
      source,
      episodeInfo: { index: 0, episodeNumber: 1, label: "第 1 集" },
      resumeTime: 42,
    });
    const video: any = root.children.find((child: any) => child.tagName === "VIDEO");
    expect(video).toBeTruthy();
    video.duration = 100;
    for (const fn of video.listeners.loadedmetadata || []) fn();
    expect(video.currentTime).toBe(42);

    video.currentTime = 50;
    for (const fn of video.listeners.timeupdate || []) fn();
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ work, source }),
      expect.objectContaining({ time: 50, duration: 100, completed: false }),
    );

    video.currentTime = 100;
    video.ended = true;
    for (const fn of video.listeners.ended || []) fn();
    expect(onProgress.mock.calls.at(-1)?.[1]).toMatchObject({ time: 100, duration: 100, completed: true });
    expect(onProgress.mock.calls.at(-1)?.[0].episodeInfo).toMatchObject({ episodeNumber: 1, label: "第 1 集" });

    expect(appSource).toContain("onProgress: (context, progress) => catalog.library?.recordPlayback?.(context, progress)");
    expect(swSource).toContain("'/assets/vod-library.js'");
    player.destroy({ keepalive: true });
  });
});

it("HPP 首帧与卡顿计时可取消，自动连播拒绝已离开的旧播放器", async () => {
  vi.useFakeTimers();
  try {
    const block = between(appSource, "const HPP_MEDIA_HEADER_ALLOWLIST = new Set([", "function createPlaybackController(options) {");
    const apiRequest = vi.fn(async () => ({ url: "/p/fixture", leaseId: "fixture", kind: "progressive" }));
    const vm: any = { window: { location: { origin: "https://mytv.test" } }, URL, AbortController,
      apiRequest, sendStopKeepalive: vi.fn(), setTimeout, clearTimeout };
    runInNewContext(block + "\nthis.create = createHppVodPlayer;", vm);
    const root = fakeElement("section");
    const player = vm.create(root, fakeH);
    const onEnded = vi.fn(async () => false);
    const info = { plugin: { id: "local" }, onEnded };
    const stream = { url: "https://media.example/test.mp4", format: "progressive" };
    await player.play(stream, info);
    const video = root.children.find((node:any) => node.tagName === "VIDEO");
    vi.advanceTimersByTime(15000);
    expect(nodeText(root)).toContain("首帧加载超时");
    video.dispatch("playing");
    video.dispatch("pause");
    vi.advanceTimersByTime(16000);
    expect(nodeText(root)).not.toContain("播放中断");
    video.dispatch("playing");
    video.dispatch("waiting");
    vi.advanceTimersByTime(15000);
    expect(nodeText(root)).toContain("播放中断");
    video.dispatch("ended");
    video.dispatch("ended");
    await Promise.resolve();
    expect(onEnded).toHaveBeenCalledTimes(1);
    video.dispatch("playing");
    video.dispatch("ended");
    player.destroy();
    await Promise.resolve();
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
