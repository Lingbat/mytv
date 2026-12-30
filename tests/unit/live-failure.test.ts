import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = readFileSync('public/assets/app.js', 'utf8');
const controllerSource = app.slice(
  app.indexOf('function createPlaybackController('),
  app.indexOf('/* ------------------------------- 直播页'),
);

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

class Option {
  constructor(readonly text = '', readonly value = '') {}
}

class FakeSelect {
  options: Option[] = [];
  hidden = false;
  disabled = false;
  value = '';
  dataset: Record<string, string> = {};
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  append(...nodes: Option[]) { this.options.push(...nodes); }
  replaceChildren() { this.options = []; this.value = ''; }
  addEventListener(type: string, fn: (event: unknown) => void) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string) {
    for (const fn of this.listeners.get(type) || []) fn({ target: this });
  }
}

class Video extends EventTarget {
  src = '';
  paused = true;
  ended = false;
  readyState = 0;
  played: string[] = [];

  removeAttribute() { this.src = ''; }
  load() { this.readyState = 0; }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
  play() {
    this.readyState = 3;
    this.paused = false;
    this.played.push(this.src);
    this.dispatchEvent(new Event('playing'));
    return Promise.resolve();
  }
}

function fakeH(tag: string) {
  if (tag === 'select') return new FakeSelect();
  return { tag, children: [] as unknown[], append() {}, replaceChildren() {} };
}

function makeHlsClass() {
  return class FakeHls {
    static instances: FakeHls[] = [];
    static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' };
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    static isSupported() { return true; }
    listeners: Record<string, (event: string, data: unknown) => void> = {};
    destroyed = false;
    constructor() { FakeHls.instances.push(this); }
    on(type: string, fn: (event: string, data: unknown) => void) { this.listeners[type] = fn; }
    attachMedia() {}
    loadSource() {}
    destroy() { this.destroyed = true; }
    emit(type: string, data: unknown) { this.listeners[type]?.(type, data); }
  };
}

interface FixtureOptions {
  hls?: boolean;
}

function fixture(options: FixtureOptions = {}) {
  const video = new Video();
  const stops = vi.fn();
  const requests: Array<{
    body: { channelId: string; lineIndex: number; leaseId?: string };
    grant: (lease?: string, options?: { kind?: string; lineIndex?: number; lineCount?: number; url?: string; expiresAt?: number }) => void;
    fail: (status: number, code?: string, message?: string) => void;
  }> = [];
  const apiRequest = vi.fn((path: string, init: { body: { channelId: string; lineIndex: number; leaseId?: string }; signal?: AbortSignal }) => {
    if (path === '/api/play/stop') {
      stops(init.body.leaseId);
      return Promise.resolve({});
    }
    if (path === '/api/play') {
      return new Promise((resolve, reject) => {
        const body = init.body;
        const index = requests.length;
        requests.push({
          body,
          grant: (lease = 'lease-' + (index + 1), grantOptions = {}) => resolve({
            leaseId: lease,
            url: grantOptions.url ?? ('/p/' + body.channelId + '?line=' + body.lineIndex),
            kind: grantOptions.kind ?? 'progressive',
            lineIndex: grantOptions.lineIndex ?? body.lineIndex ?? 0,
            lineCount: grantOptions.lineCount ?? 1,
            expiresAt: grantOptions.expiresAt ?? 0,
          }),
          fail: (status, code = 'error', message = 'fixture failure') => reject(new ApiError(status, code, message)),
        });
      });
    }
    return Promise.reject(new Error('unexpected path ' + path));
  });
  const windowMock: Record<string, unknown> = {
    location: { origin: 'https://local.test' },
    setTimeout,
    clearTimeout,
  };
  if (options.hls) windowMock.Hls = makeHlsClass();
  const create = new Function(
    'window', 'Option', 'h', 'ApiError', 'apiRequest', 'sendStopKeepalive', 'parseExpiry',
    'channelKeyOf', 'recordHealth', 'rememberSource', 'reportPlaybackStart', 'hlsPolicy',
    controllerSource + '\nreturn createPlaybackController;',
  )(
    windowMock, Option, fakeH, ApiError, apiRequest, stops,
    (value: number) => value,
    (channel: { id: string }) => channel.id,
    vi.fn(), vi.fn(), vi.fn(), () => ({}),
  );
  const status = { textContent: '' };
  const statusRow = {
    dataset: {} as Record<string, string>,
    picker: null as unknown as FakeSelect,
    append(node: FakeSelect) { this.picker = node; },
  };
  const controller = create({
    video,
    sync: { list: () => [], put() {}, remove() {} },
    elements: {
      title: {}, status, statusRow, empty: {}, badge: {}, eyebrow: {}, meta: {},
    },
    onWatched: vi.fn(),
  });
  const select = (channel: Record<string, unknown>, source = 0, manualLine: number | null = null) =>
    controller.playChannel(channel, source, manualLine);
  return {
    controller, select, requests, video, stops, status, statusRow,
    picker: () => statusRow.picker,
    windowMock,
  };
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(0);
}

describe('ordinary live player failure reasons and recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sanitizes /api/play failures and retries a single-line channel through the play control', async () => {
    const f = fixture();
    const channel = { id: 'single', group: 'test', title: '单线路', lineCount: 1 };
    const first = f.select(channel);
    await settle();
    expect(f.requests).toHaveLength(1);
    f.requests[0].fail(500, 'internal_error', 'GET https://secret.example/live?token=SECRET_TOKEN failed');
    await first;
    await settle();

    expect(f.statusRow.dataset.state).toBe('error');
    expect(f.status.textContent).toContain('播放服务暂时不可用');
    expect(f.status.textContent).toContain('点击“播放”重试');
    expect(f.status.textContent).not.toContain('secret.example');
    expect(f.status.textContent).not.toContain('SECRET_TOKEN');
    expect(f.status.textContent).not.toContain('其他线路');
    expect(f.status.textContent).not.toContain('直播源与线路');
    expect(f.picker().disabled).toBe(true);

    expect(f.controller.togglePlay()).toBe('restarted');
    await settle();
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].body).toEqual({ channelId: 'single', lineIndex: 0 });
    f.requests[1].grant('lease-2', { lineIndex: 0, lineCount: 1 });
    await settle();
    expect(f.video.played).toEqual(['/p/single?line=0']);
    expect(f.statusRow.dataset.state).toBe('playing');
    expect(f.status.textContent).toContain('正在播放');
  });

  it('keeps the existing route picker working on failure and recovers on another line', async () => {
    const f = fixture();
    const channel = { id: 'multi', group: 'test', title: '多线路', lineCount: 2 };
    const first = f.select(channel);
    await settle();
    f.requests[0].fail(403, 'proxy_disabled', 'secret https://internal.example?token=ABC');
    await first;
    await settle();

    expect(f.statusRow.dataset.state).toBe('error');
    expect(f.status.textContent).toContain('代理播放已被管理员关闭');
    expect(f.status.textContent).not.toContain('secret');
    expect(f.status.textContent).not.toContain('internal.example');
    expect(f.status.textContent).not.toContain('其他线路');
    expect(f.picker().hidden).toBe(false);
    expect(f.picker().disabled).toBe(false);
    expect(f.picker().options.map(option => option.value)).toEqual(['0:0', '0:1']);

    const picker = f.picker();
    picker.value = '0:1';
    picker.dispatch('change');
    await settle();
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].body).toEqual({ channelId: 'multi', lineIndex: 1 });
    f.requests[1].grant('lease-line-2', { lineIndex: 1, lineCount: 2, url: '/p/multi?line=1' });
    await settle();
    expect(f.video.played).toEqual(['/p/multi?line=1']);
    expect(f.statusRow.dataset.state).toBe('playing');
  });

  it('distinguishes concurrency_limit from general rate limits without suggesting a line switch', async () => {
    const concurrency = fixture();
    const c1 = { id: 'busy', group: 'test', title: '并发', lineCount: 2 };
    const first = concurrency.select(c1);
    await settle();
    concurrency.requests[0].fail(429, 'concurrency_limit', '同时播放数已达上限（secret detail）');
    await first;
    await settle();
    expect(concurrency.status.textContent).toContain('同时播放数已达上限');
    expect(concurrency.status.textContent).toContain('关闭其他正在播放的页面');
    expect(concurrency.status.textContent).not.toContain('secret detail');
    expect(concurrency.status.textContent).not.toContain('其他线路');
    expect(concurrency.status.textContent).not.toContain('直播源与线路');

    const daily = fixture();
    const c2 = { id: 'quota', group: 'test', title: '额度', lineCount: 2 };
    const second = daily.select(c2);
    await settle();
    daily.requests[0].fail(429, 'daily_limit', '今日个人播放请求额度已用完 secret');
    await second;
    await settle();
    expect(daily.status.textContent).toContain('今日播放额度已用完');
    expect(daily.status.textContent).not.toContain('同时播放数');
    expect(daily.status.textContent).not.toContain('其他线路');
    expect(daily.status.textContent).not.toContain('直播源与线路');
  });

  it('keeps single-line 404 guidance off the other-line path', async () => {
    const direct = fixture();
    const firstDirect = direct.select({ id: 'missing', group: 'test', title: '失效', lineCount: 1 });
    await settle();
    direct.requests[0].fail(404, 'http_error', 'secret https://upstream.example/live');
    await firstDirect;
    await settle();
    expect(direct.statusRow.dataset.state).toBe('error');
    expect(direct.status.textContent).toContain('频道或线路不存在');
    expect(direct.status.textContent).toContain('请选择其他频道');
    expect(direct.status.textContent).not.toContain('其他线路');
    expect(direct.status.textContent).not.toContain('直播源与线路');
    expect(direct.status.textContent).not.toContain('upstream.example');

    const unresolved = fixture();
    const firstUnresolved = unresolved.select({ id: 'unresolved', group: 'test', title: '无线路', lineCount: 1 });
    await settle();
    unresolved.requests[0].fail(404, 'line_not_found', 'secret https://upstream.example/live');
    await firstUnresolved;
    await settle();
    await vi.advanceTimersByTimeAsync(800);
    await settle();
    expect(unresolved.requests).toHaveLength(2);
    unresolved.requests[1].fail(404, 'line_not_found', 'secret https://upstream.example/live');
    await settle();
    expect(unresolved.statusRow.dataset.state).toBe('error');
    expect(unresolved.status.textContent).toContain('已尝试 1 条线路');
    expect(unresolved.status.textContent).toContain('点击“播放”重试');
    expect(unresolved.status.textContent).not.toContain('其他线路');
    expect(unresolved.status.textContent).not.toContain('直播源与线路');
    expect(unresolved.status.textContent).not.toContain('upstream.example');
  });

  it('reports no lines without issuing a playback request and hides the route picker', async () => {
    const f = fixture();
    const channel = { id: 'empty', group: 'test', title: '无线路', lineCount: 0 };
    await f.select(channel);
    expect(f.requests).toHaveLength(0);
    expect(f.statusRow.dataset.state).toBe('error');
    expect(f.status.textContent).toContain('目录中没有可用线路');
    expect(f.status.textContent).toContain('请选择其他频道');
    expect(f.status.textContent).not.toContain('其他线路');
    expect(f.picker().hidden).toBe(true);
    expect(f.picker().disabled).toBe(true);
  });

  it('distinguishes unsupported format and does not promise line switching on a single line', async () => {
    const single = fixture();
    const one = single.select({ id: 'one', group: 'test', title: '单线', lineCount: 1 });
    await settle();
    single.requests[0].grant('lease-1', { kind: 'hls', lineCount: 1 });
    await one;
    await settle();
    expect(single.statusRow.dataset.state).toBe('error');
    expect(single.status.textContent).toContain('该频道暂不支持播放');
    expect(single.status.textContent).toContain('当前浏览器无法播放该频道的线路格式');
    expect(single.status.textContent).toContain('请更换浏览器或切换频道');
    expect(single.status.textContent).not.toContain('其他线路');
    expect(single.status.textContent).not.toContain('直播源与线路');

    const multi = fixture();
    const two = multi.select({ id: 'two', group: 'test', title: '多线', lineCount: 2 });
    await settle();
    expect(multi.requests).toHaveLength(1);
    multi.requests[0].grant('lease-a', { kind: 'hls', lineCount: 2 });
    await two;
    await settle();
    expect(multi.requests.map(request => request.body.lineIndex)).toEqual([0, 1]);
    multi.requests[1].grant('lease-b', { kind: 'hls', lineCount: 2, lineIndex: 1 });
    await settle();
    expect(multi.statusRow.dataset.state).toBe('error');
    expect(multi.status.textContent).toContain('当前浏览器无法播放该频道的线路格式');
    expect(multi.status.textContent).toContain('直播源与线路');
    expect(multi.status.textContent).toContain('选择其他线路');
  });

  it('sanitizes video.play failures and recovers through the play control', async () => {
    const f = fixture();
    const originalPlay = f.video.play.bind(f.video);
    let rejectOnce = true;
    f.video.play = () => {
      if (rejectOnce) {
        rejectOnce = false;
        return Promise.reject(new Error('https://secret.example/play?token=PLAY_SECRET'));
      }
      return originalPlay();
    };
    const first = f.select({ id: 'play-fail', group: 'test', title: '播放失败', lineCount: 1 });
    await settle();
    f.requests[0].grant('lease-1', { lineCount: 1 });
    await first;
    await settle();
    expect(f.statusRow.dataset.state).toBe('error');
    expect(f.status.textContent).toContain('无法开始播放');
    expect(f.status.textContent).not.toContain('secret.example');
    expect(f.status.textContent).not.toContain('PLAY_SECRET');

    expect(f.controller.togglePlay()).toBe('played');
    await settle();
    expect(f.statusRow.dataset.state).toBe('playing');
    expect(f.video.played).toEqual(['/p/play-fail?line=0']);
  });

  it('sanitizes renewal failures while retaining the permission category', async () => {
    const f = fixture();
    const first = f.select({ id: 'renew', group: 'test', title: '续期', lineCount: 1 });
    await settle();
    f.requests[0].grant('lease-renew', { lineCount: 1, expiresAt: Date.now() + 70000 });
    await first;
    await settle();
    expect(f.requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10000);
    expect(f.requests).toHaveLength(2);
    f.requests[1].fail(403, 'lease_invalid', 'https://secret.example/lease?token=RENEW_SECRET');
    await settle();

    expect(f.statusRow.dataset.state).toBe('error');
    expect(f.status.textContent).toContain('播放授权续期失败');
    expect(f.status.textContent).toContain('没有播放权限或播放授权已失效');
    expect(f.status.textContent).not.toContain('secret.example');
    expect(f.status.textContent).not.toContain('RENEW_SECRET');
    expect(f.status.textContent).not.toContain('其他线路');
    expect(f.status.textContent).not.toContain('直播源与线路');
  });

  it('preserves the 401 early return for API playback requests', async () => {
    const f = fixture();
    const first = f.select({ id: 'auth', group: 'test', title: '鉴权', lineCount: 1 });
    await settle();
    f.requests[0].fail(401, 'unauthorized', 'secret https://auth.example/token=AUTH_SECRET');
    await first;
    await settle();
    expect(f.statusRow.dataset.state).toBe('loading');
    expect(f.status.textContent).toContain('正在请求播放地址');
    expect(f.status.textContent).not.toContain('auth.example');
    expect(f.status.textContent).not.toContain('AUTH_SECRET');
    expect(f.stops).not.toHaveBeenCalled();
  });

  it('maps HLS permission and rate-limit errors without line switching or concurrency claims', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const forbidden = fixture({ hls: true });
    const firstForbidden = forbidden.select({ id: 'hls-403', group: 'test', title: '权限', lineCount: 2 });
    await settle();
    forbidden.requests[0].grant('lease-a', { kind: 'hls', lineCount: 2 });
    await firstForbidden;
    await settle();
    forbidden.controller.getHls().emit('error', {
      fatal: true, type: 'networkError', details: 'manifestLoadError',
      response: { code: 403, url: 'https://secret.example/private?token=HLS_SECRET' },
    });
    expect(forbidden.statusRow.dataset.state).toBe('error');
    expect(forbidden.status.textContent).toContain('没有播放权限或播放功能受限');
    expect(forbidden.status.textContent).not.toContain('其他线路');
    expect(forbidden.status.textContent).not.toContain('直播源与线路');
    expect(forbidden.status.textContent).not.toContain('secret.example');
    expect(forbidden.status.textContent).not.toContain('HLS_SECRET');

    const limited = fixture({ hls: true });
    const firstLimited = limited.select({ id: 'hls-429', group: 'test', title: '限流', lineCount: 2 });
    await settle();
    limited.requests[0].grant('lease-b', { kind: 'hls', lineCount: 2 });
    await firstLimited;
    await settle();
    limited.controller.getHls().emit('error', {
      fatal: true, type: 'networkError', details: 'manifestLoadError', response: { code: 429 },
    });
    expect(limited.status.textContent).toContain('请求过于频繁');
    expect(limited.status.textContent).not.toContain('同时播放数');
    expect(limited.status.textContent).not.toContain('其他线路');
    expect(limited.status.textContent).not.toContain('直播源与线路');

    const expired = fixture({ hls: true });
    const firstExpired = expired.select({ id: 'hls-401', group: 'test', title: '过期', lineCount: 1 });
    await settle();
    expired.requests[0].grant('lease-c', { kind: 'hls', lineCount: 1 });
    await firstExpired;
    await settle();
    expired.controller.getHls().emit('error', {
      fatal: true, type: 'networkError', details: 'manifestLoadError', response: { code: 401 },
    });
    expect(expired.status.textContent).toContain('播放授权已失效');
    expect(expired.status.textContent).toContain('重新登录或重试');
    expect(expired.status.textContent).not.toContain('其他线路');
    expect(expired.status.textContent).not.toContain('直播源与线路');

    warnings.mockRestore();
  });
});
