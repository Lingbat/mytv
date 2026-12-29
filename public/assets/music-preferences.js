export const DEFAULT_MUSIC_PREFERENCES = Object.freeze({
  defaultQuality: 'super', missingQualityBehavior: 'lower',
  playbackFailureBehavior: 'otherQuality', caseSensitiveSearch: false,
});
const choices = {
  defaultQuality: ['low', 'standard', 'high', 'super'],
  missingQualityBehavior: ['lower', 'higher', 'skip'],
  playbackFailureBehavior: ['switchSource', 'otherQuality', 'next', 'pause'],
};
export function normalizeMusicPreferences(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const result = { ...DEFAULT_MUSIC_PREFERENCES };
  for (const key of Object.keys(choices)) {
    if (choices[key].includes(value[key])) result[key] = value[key];
  }
  result.caseSensitiveSearch = value.caseSensitiveSearch === true;
  return result;
}
export function createMusicPreferences(options = {}) {
  let storage = options.storage;
  if (!Object.prototype.hasOwnProperty.call(options, 'storage')) {
    try { storage = globalThis.localStorage; } catch { /* private browsing */ }
  }
  const key = 'mytv:music-preferences:v1';
  let value = normalizeMusicPreferences(null);
  try { value = normalizeMusicPreferences(JSON.parse(storage?.getItem(key) || 'null')); } catch { /* invalid or inaccessible storage */ }
  const listeners = new Set();
  const get = () => ({ ...value });
  function replace(raw) {
    const next = normalizeMusicPreferences(raw);
    if (JSON.stringify(next) === JSON.stringify(value)) return get();
    value = next;
    try { storage?.setItem(key, JSON.stringify(value)); } catch { /* memory fallback */ }
    for (const listener of [...listeners]) {
      try { listener(get()); } catch { /* independent subscribers */ }
    }
    return get();
  }
  return {
    get, set: patch => replace({ ...value, ...patch }),
    reset: () => replace(DEFAULT_MUSIC_PREFERENCES),
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
export function filterMusicItemsByCase(items, query, caseSensitive = false) {
  const normalize = value => caseSensitive ? String(value ?? '') : String(value ?? '').toLowerCase();
  const needle = normalize(query).trim();
  return (Array.isArray(items) ? items : []).filter(item => !needle ||
    ['title', 'name', 'artist', 'album', 'description'].some(key => normalize(item?.[key]).includes(needle)));
}
// Rank public quality metadata only. Unknown streams are not guessed to be lossless.
export function musicStreamQuality(stream) {
  const id = String(stream?.id || '').toLowerCase();
  const codec = String(stream?.codec || '').toLowerCase();
  const bitrate = Number(stream?.bitrateKbps) || Number(/^(\d+)k$/.exec(id)?.[1]);
  if (/flac|lossless|super|ape|wav|master|hires|hi-res|atmos|\bsq\b/.test(id + ' ' + codec) || bitrate > 320) return 3;
  if (id === 'high' || bitrate > 192) return 2;
  if (id === 'standard' || (bitrate > 64 && bitrate <= 192)) return 1;
  if (id === 'low' || (bitrate > 0 && bitrate <= 64)) return 0;
  return null;
}
/** Returns the selected public stream, or null to skip an unavailable quality.
 * Auto is a fallback only when no concrete quality metadata exists. */
export function selectPreferredMusicStream(streams, preferences = {}) {
  const prefs = normalizeMusicPreferences(preferences);
  const available = Array.isArray(streams) ? streams : [];
  const ranked = available.map(stream => ({ stream, rank: musicStreamQuality(stream) }))
    .filter(entry => entry.rank !== null);
  if (!ranked.length) return available.find(stream => stream.id === 'auto') || null;
  const target = choices.defaultQuality.indexOf(prefs.defaultQuality);
  const exact = ranked.find(entry => entry.rank === target);
  if (exact) return exact.stream;
  if (prefs.missingQualityBehavior === 'skip') return null;
  const direction = prefs.missingQualityBehavior === 'lower' ? -1 : 1;
  return ranked.filter(entry => direction * (entry.rank - target) > 0)
    .sort((a, b) => Math.abs(a.rank - target) - Math.abs(b.rank - target))[0]?.stream || null;
}

function recordingDurationMs(value) {
  if (typeof value?.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs > 0) {
    return value.durationMs;
  }
  if (typeof value?.duration === 'number' && Number.isFinite(value.duration) && value.duration > 0) {
    return value.duration * 1000;
  }
  return null;
}
// Canonical recording identity for both automatic source switching and song
// detail alternatives. Conflicting nonempty albums always reject; otherwise a
// duration match within two seconds is required.
export function isSameMusicRecording(left, right) {
  const normalize = value => typeof value === 'string'
    ? value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : '';
  const title = normalize(left?.title), artist = normalize(left?.artist);
  if (!title || !artist || title !== normalize(right?.title) || artist !== normalize(right?.artist)) return false;
  const leftAlbum = normalize(left?.album), rightAlbum = normalize(right?.album);
  if (leftAlbum && rightAlbum) return leftAlbum === rightAlbum;
  const leftDuration = recordingDurationMs(left), rightDuration = recordingDurationMs(right);
  return leftDuration !== null && rightDuration !== null && Math.abs(leftDuration - rightDuration) <= 2000;
}
