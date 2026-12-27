import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { createAudioPreloader }: any = await import(pathToFileURL(resolve('scripts/media-lab/audio-preload.js')).href);

function response(bytes = [1, 2, 3], range = 'bytes 0-2/3') {
  return new Response(new Uint8Array(bytes), { status: 206, headers: { 'content-range': range } });
}

describe('opt-in audio preloader', () => {
  it('bounds requests and returns a single-use copy', async () => {
    const fetch = vi.fn(async (_url: string, _init: any) => response());
    const cache = createAudioPreloader({ origin: 'http://localhost', fetch, maxBytes: 4 });
    const item = await cache.preload({ kind: 'music', id: 'next', url: '/p/song' });
    expect(fetch.mock.calls[0][1].headers.Range).toBe('bytes=0-3');
    item.bytes[0] = 9;
    expect([...cache.take('music', 'next').bytes]).toEqual([1, 2, 3]);
    expect(cache.take('music', 'next')).toBeNull();
  });
  it('does not request other stations or on constrained networks', async () => {
    const fetch = vi.fn();
    const cache = createAudioPreloader({ origin: 'http://localhost', fetch });
    expect(await cache.preload({ kind: 'radio', id: 'other', currentStationId: 'current', url: '/p/radio' })).toBeNull();
    const weak = createAudioPreloader({ origin: 'http://localhost', fetch, connection: { saveData: true } });
    expect(await weak.preload({ kind: 'music', id: 'x', url: '/p/x' })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects ignored or oversized ranges and expires entries', async () => {
    let time = 0;
    const cache = createAudioPreloader({ origin: 'http://localhost', fetch: async () => response(), now: () => time, ttlMs: 10 });
    await cache.preload({ kind: 'music', id: 'x', url: '/p/x' });
    time = 10;
    expect(cache.take('music', 'x')).toBeNull();
    const bad = createAudioPreloader({ origin: 'http://localhost', fetch: async () => new Response('abc'), maxBytes: 2 });
    expect(await bad.preload({ kind: 'music', id: 'x', url: '/p/x' })).toBeNull();
    bad.clear();
  });
  it('aborts an obsolete request on switching', async () => {
    let signal: AbortSignal;
    const fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      signal = init.signal;
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const cache = createAudioPreloader({ origin: 'http://localhost', fetch });
    const pending = cache.preload({ kind: 'music', id: 'a', url: '/p/a' });
    cache.clear();
    expect(await pending).toBeNull();
    expect(signal!.aborted).toBe(true);
  });
  it('rejects outside paths and redirects, and cancels unusable bodies', async () => {
    const cancel = vi.fn(async () => {});
    const fetch = vi.fn(async (_url: string, _init: any) => ({ status: 200, body: { cancel }, headers: new Headers() }));
    const cache = createAudioPreloader({ origin: 'http://localhost', fetch });
    await cache.preload({ kind: 'music', id: 'x', url: 'https://example.com/p/x' });
    await cache.preload({ kind: 'music', id: 'x', url: '/other' });
    expect(fetch).not.toHaveBeenCalled();
    await cache.preload({ kind: 'music', id: 'x', url: '/p/x' });
    expect(fetch.mock.calls[0][1].redirect).toBe('error');
    expect(cancel).toHaveBeenCalledOnce();
    cache.clear();
  });
  it('cancels an invalid content range and releases its expiry timer', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(async () => {});
      const fetch = vi.fn(async () => ({ status: 206, body: { cancel }, headers: new Headers({ 'content-range': 'bytes 1-3/4' }) }));
      const cache = createAudioPreloader({ origin: 'http://localhost', fetch });
      expect(await cache.preload({ kind: 'music', id: 'x', url: '/p/x' })).toBeNull();
      expect(cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('rejects a range whose declared total is too small', async () => {
    const cache = createAudioPreloader({ origin: 'http://localhost', fetch: async () => response([1, 2, 3], 'bytes 0-2/1') });
    expect(await cache.preload({ kind: 'music', id: 'x', url: '/p/x' })).toBeNull();
  });

});
