import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = readFileSync('public/assets/app.js', 'utf8');
const controllerSource = app.slice(app.indexOf('function createPlaybackController('),
  app.indexOf('/* ------------------------------- 直播页'));

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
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

function fixture({ holdStop = false } = {}) {
  const video = new Video();
  const stops = vi.fn();
  const requests: Array<{
    body: { channelId: string; lineIndex: number; leaseId?: string };
    grant: (lease: string, expiresAt?: number) => void;
    fail: (status: number) => void;
  }> = [];
  const apiRequest = vi.fn((path, { body, signal }) => {
    if (path === '/api/play/stop') {
      stops(body.leaseId);
      if (holdStop) {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return Promise.resolve({});
    }
    return new Promise((resolve, reject) => requests.push({
      body,
      grant: (lease, expiresAt = 0) => resolve({
        leaseId: lease, url: '/p/' + body.channelId, kind: 'progressive',
        lineIndex: 0, lineCount: 1, expiresAt,
      }),
      fail: status => reject(new ApiError(status, 'invalid_lease', 'fixture failure')),
    }));
  });
  const create = new Function('window', 'Option', 'h', 'ApiError', 'apiRequest',
    'sendStopKeepalive', 'parseExpiry', 'channelKeyOf', 'recordHealth', 'rememberSource',
    'reportPlaybackStart', controllerSource + '\nreturn createPlaybackController;')(
    { location: { origin: 'https://local.test' }, setTimeout, clearTimeout },
    class Option {},
    () => ({ options: [], append() { this.options.push('fixture' as never); }, replaceChildren() { this.options = []; }, addEventListener() {} }),
    ApiError, apiRequest, stops, (value: number) => value, (channel: {id: string}) => channel.id,
    vi.fn(), vi.fn(), vi.fn(),
  );
  const onWatched = vi.fn();
  const status = { textContent: '' };
  const controller = create({
    video, onWatched,
    sync: { list: () => [], put() {}, remove() {} },
    elements: { title: {}, status, statusRow: { append() {}, dataset: {} }, empty: {}, badge: {}, eyebrow: {}, meta: {} },
  });
  const select = (id: string) => controller.playChannel({ id, group: 'test', title: id, lineCount: 1 });
  return { controller, select, requests, video, stops, onWatched, status };
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

describe('live channel grant handoff', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('keeps the outgoing stream and skips superseded grants before they are sent', async () => {
    const { select, requests, video, onWatched } = fixture();
    const first = select('a');
    await flush();
    requests[0].grant('lease-a');
    await first;
    const obsolete = select('b');
    await flush();
    const skipped = select('c');
    const latest = select('d');
    await flush();
    expect(requests.map(request => request.body.channelId)).toEqual(['a', 'b']);
    expect(video.src).toBe('/p/a');
    expect(video.paused).toBe(false);
    video.dispatchEvent(new Event('playing'));
    expect(onWatched).toHaveBeenCalledTimes(1);

    requests[1].grant('lease-a');
    await flush();
    expect(requests[2].body).toEqual({ channelId: 'd', lineIndex: 0, leaseId: 'lease-a' });
    expect(video.src).toBe('/p/a');
    requests[2].grant('lease-a');
    await Promise.all([obsolete, skipped, latest]);
    expect(video.played).toEqual(['/p/a', '/p/d']);
    expect(onWatched.mock.calls.map(([channel]) => channel.id)).toEqual(['a', 'd']);
  });

  it.each(['replacement', 'same'])('unblocks the latest channel at the deadline and handles a late %s lease', async (late) => {
    const { select, requests, video, stops } = fixture();
    const first = select('a');
    await flush();
    requests[0].grant('lease-a');
    await first;
    const expired = select('b');
    await flush();
    const latest = select('d');
    await vi.advanceTimersByTimeAsync(4999);
    expect(requests).toHaveLength(2);
    expect(video.src).toBe('/p/a');
    expect(video.paused).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(requests[2].body).toEqual({ channelId: 'd', lineIndex: 0, leaseId: 'lease-a' });
    requests[2].grant('lease-a');
    await Promise.all([expired, latest]);
    requests[1].grant(late === 'same' ? 'lease-a' : 'late-lease');
    await flush();
    expect(video.played).toEqual(['/p/a', '/p/d']);
    expect(stops.mock.calls).toEqual(late === 'same' ? [] : [['late-lease']]);
  });

  it('reuses an initial late grant for the queued selection', async () => {
    const { select, requests, video, stops } = fixture();
    const first = select('b');
    await flush();
    const latest = select('d');
    requests[0].grant('lease-b');
    await flush();
    expect(requests[1].body.leaseId).toBe('lease-b');
    expect(video.played).toEqual([]);
    requests[1].grant('lease-b');
    await Promise.all([first, latest]);
    expect(video.played).toEqual(['/p/d']);
    expect(stops).not.toHaveBeenCalled();
  });

  it('moves past a stalled lease release after the server rejects reuse', async () => {
    const { select, requests, video, stops } = fixture({ holdStop: true });
    const first = select('a');
    await flush();
    requests[0].grant('lease-a');
    await first;
    const stale = select('b');
    await flush();
    requests[1].fail(409);
    await flush();
    expect(stops).toHaveBeenCalledExactlyOnceWith('lease-a');
    const latest = select('d');
    await vi.advanceTimersByTimeAsync(1200);
    expect(requests[2].body).toEqual({ channelId: 'd', lineIndex: 0 });
    requests[2].grant('lease-d');
    await Promise.all([stale, latest]);
    expect(video.played).toEqual(['/p/a', '/p/d']);
  });

  it('releases a first grant delivered after the slot closes', async () => {
    const { controller, select, requests, stops, video } = fixture();
    const first = select('a');
    await flush();
    controller.dispose();
    requests[0].grant('late-lease');
    await first;
    expect(stops).toHaveBeenCalledExactlyOnceWith('late-lease');
    expect(video.played).toEqual([]);
  });

  it('carries a pause during handoff to the selected channel', async () => {
    const { controller, select, requests, video } = fixture();
    const first = select('a');
    await flush();
    requests[0].grant('lease-a');
    await first;
    const latest = select('b');
    await flush();
    expect(controller.togglePlay()).toBe('paused');
    requests[1].grant('lease-a');
    await latest;
    expect(video.src).toBe('/p/b');
    expect(video.played).toEqual(['/p/a']);
    expect(controller.togglePlay()).toBe('played');
    expect(video.played).toEqual(['/p/a', '/p/b']);
  });

  it('bounds a pending renewal and leaves its active lease available to the newest channel', async () => {
    const { select, requests, stops, video } = fixture();
    const first = select('a');
    await flush();
    requests[0].grant('lease-a', Date.now() + 70000);
    await first;
    await vi.advanceTimersByTimeAsync(10000);
    expect(requests[1].body).toEqual({ channelId: 'a', lineIndex: 0, leaseId: 'lease-a' });
    const latest = select('b');
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests[2].body).toEqual({ channelId: 'b', lineIndex: 0, leaseId: 'lease-a' });
    requests[2].grant('lease-a');
    await latest;
    requests[1].grant('lease-a');
    await flush();
    expect(video.played).toEqual(['/p/a', '/p/b']);
    expect(stops).not.toHaveBeenCalled();
  });
});
