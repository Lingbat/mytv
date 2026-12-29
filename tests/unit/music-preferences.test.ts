import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
const { DEFAULT_MUSIC_PREFERENCES, normalizeMusicPreferences, createMusicPreferences, filterMusicItemsByCase, selectPreferredMusicStream, isSameMusicRecording }: any = await import(pathToFileURL(resolve('public/assets/music-preferences.js')).href);
describe('music preferences', () => {
  it('normalizes and persists only allowed settings and isolates subscriptions', () => {
    expect(normalizeMusicPreferences({ defaultQuality: 'bad', caseSensitiveSearch: 'true', token: 'discard' })).toEqual(DEFAULT_MUSIC_PREFERENCES);
    const data = new Map();
    const storage = { getItem: (k: string) => data.get(k), setItem: (k: string, v: string) => data.set(k, v) };
    const prefs = createMusicPreferences({ storage });
    const listener = vi.fn();
    const off = prefs.subscribe(listener);
    prefs.subscribe(() => { throw Error(); });
    prefs.set({ defaultQuality: 'high', url: 'discard' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(createMusicPreferences({ storage }).get().defaultQuality).toBe('high');
    expect([...data.values()][0]).not.toContain('discard');
    const snapshot = prefs.get(); snapshot.defaultQuality = 'low';
    expect(prefs.get().defaultQuality).toBe('high');
    off(); prefs.reset(); expect(listener).toHaveBeenCalledTimes(1);
    expect(prefs.get()).toEqual(DEFAULT_MUSIC_PREFERENCES);
  });
  it('works with broken or unavailable storage', () => {
    const prefs = createMusicPreferences({ storage: { getItem() { throw Error(); }, setItem() { throw Error(); } } });
    expect(prefs.set({ defaultQuality: 'low' }).defaultQuality).toBe('low');
  });
  it('filters all text fields with optional case sensitivity', () => {
    const items = [{ title: 'Hello' }, { artist: 'HELLO' }, { description: 'hello' }, { name: 'no' }];
    expect(filterMusicItemsByCase(items, 'hello', false)).toHaveLength(3);
    expect(filterMusicItemsByCase(items, 'hello', true)).toEqual([items[2]]);
  });
  it('selects exact, lower, higher, skip and auto qualities', () => {
    const streams = [{ id: '64k', bitrateKbps: 64 }, { id: '192k', bitrateKbps: 192 }, { id: '320k', bitrateKbps: 320 }, { id: 'flac' }];
    for (const [index, quality] of ['low', 'standard', 'high', 'super'].entries()) expect(selectPreferredMusicStream(streams, { defaultQuality: quality })).toBe(streams[index]);
    expect(selectPreferredMusicStream([streams[0], streams[2]], {}).id).toBe('320k');
    expect(selectPreferredMusicStream([streams[0], streams[2]], { defaultQuality: 'standard', missingQualityBehavior: 'higher' }).id).toBe('320k');
    expect(selectPreferredMusicStream([streams[0]], { defaultQuality: 'standard', missingQualityBehavior: 'skip' })).toBeNull();
    expect(selectPreferredMusicStream([{ id: 'auto' }], { defaultQuality: 'standard', missingQualityBehavior: 'skip' }).id).toBe('auto');
    expect(selectPreferredMusicStream([streams[2]], { defaultQuality: 'standard', missingQualityBehavior: 'lower' })).toBeNull();
    expect(selectPreferredMusicStream([streams[2]], { defaultQuality: 'super', missingQualityBehavior: 'lower' })).toBe(streams[2]);
    expect(selectPreferredMusicStream([{ id: 'master' }, { id: '128k' }], { defaultQuality: 'super', missingQualityBehavior: 'lower' }).id).toBe('master');
  });
});

describe('alternate recording evidence', () => {
  const original = { title: 'Song', artist: 'Artist', album: 'Album', duration: 200 };
  it('requires exact normalized title and artist even with other matching evidence', () => {
    expect(isSameMusicRecording(original, { ...original, title: ' Song ', artist: 'ARTIST' })).toBe(true);
    expect(isSameMusicRecording(original, { ...original, title: 'Song (Live)' })).toBe(false);
    expect(isSameMusicRecording(original, { ...original, artist: 'Other' })).toBe(false);
    expect(isSameMusicRecording({ title: '', artist: '' }, { title: '', artist: '' })).toBe(false);
  });
  it('requires a shared album or duration within two seconds and rejects conflicting albums', () => {
    expect(isSameMusicRecording(original, { ...original, album: ' ALBUM ', duration: null })).toBe(true);
    expect(isSameMusicRecording(original, { ...original, album: '', duration: 201.999 })).toBe(true);
    expect(isSameMusicRecording(original, { ...original, album: '', duration: 202 })).toBe(true);
    expect(isSameMusicRecording(original, { ...original, album: '', duration: 202.001 })).toBe(false);
    expect(isSameMusicRecording(original, { ...original, album: 'Live album', duration: 200 })).toBe(false);
    expect(isSameMusicRecording(original, { ...original, durationMs: 200000 })).toBe(true);
  });
  it.each([0, -1, null, undefined, NaN, Infinity, '200'])('rejects missing album and invalid duration %s', duration => {
    expect(isSameMusicRecording({ ...original, album: '', duration }, { ...original, album: '' })).toBe(false);
    expect(isSameMusicRecording({ ...original, album: '' }, { ...original, album: '', duration })).toBe(false);
  });
});
