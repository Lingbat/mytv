import { describe, expect, it, vi } from 'vitest';
const baselineModule = '../../public/assets/playback-baseline.js';
const loadBaseline = () => import(baselineModule) as Promise<{
  getPlaybackBaseline: () => any;
  observePlayback: (video: never, kind: string) => () => void;
  resetPlaybackBaseline: () => void;
}>;

describe('page playback baseline used by health UI', () => {
  it('counts startup samples by kind, returns null percentiles when empty, and resets', async () => {
    const { getPlaybackBaseline, observePlayback, resetPlaybackBaseline } = await loadBaseline();
    resetPlaybackBaseline();
    let now = 10;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const listeners = new Map<string, Function>();
    const video = {
      paused: false, ended: false, seeking: false, readyState: 0,
      dataset: {}, getAttribute: () => null, closest: () => null,
      addEventListener: (name: string, fn: Function) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    };
    const stop = observePlayback(video as never, 'vod');
    listeners.get('play')?.();
    now = 110;
    listeners.get('playing')?.();
    const result = getPlaybackBaseline();
    expect(result.startup.successes).toBe(1);
    expect(result.startup.p50Ms).toBe(100);
    expect(result.byKind.vod.startup.p95Ms).toBe(100);
    expect(result.byKind.live.startup.p50Ms).toBeNull();
    stop();
    resetPlaybackBaseline();
    expect(getPlaybackBaseline().startup.attempts).toBe(0);
    vi.restoreAllMocks();
  });
});
