/* Account-level audio library shared by radio and future music.
 *
 * All persisted records are public, stable AudioItem metadata only. Playback
 * URLs, request headers and short-lived playback credentials never enter sync.
 * The library is intentionally independent from playback: AudioSession remains
 * the sole owner of the media element, leases and queue transitions.
 */

import { normalizeAudioItem } from './audio-session.js';

export const AUDIO_LIBRARY_KINDS = Object.freeze({
  favorite: 'radioFav',
  recent: 'radioRecent',
  queue: 'radioQueue',
});

export const MUSIC_AUDIO_LIBRARY_KINDS = Object.freeze({
  favorite: 'musicFav',
  recent: 'musicRecent',
  queue: 'musicQueue',
});

const KINDS = AUDIO_LIBRARY_KINDS;
const KNOWN_TYPES = new Set(['radio', 'music']);
const MAX_RECORD_BYTES = 8192;
// Leave room for per-kind envelope fields (addedAt/playedAt/position/active).
const SAFE_ITEM_BYTES = 8000;
const DEFAULT_MAX_RECENT = 30;
const DEFAULT_MAX_QUEUE = 50;
const MAX_STREAMS = 24;
const MAX_META_ITEMS = 8;
const MAX_META_TEXT = 80;
const MAX_ID_LENGTH = 512;
const encoder = new TextEncoder();

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function normalizeKinds(value) {
  const source = Array.isArray(value)
    ? { favorite: value[0], recent: value[1], queue: value[2] }
    : (isObject(value) ? value : {});
  const result = {};
  for (const key of ['favorite', 'recent', 'queue']) {
    const raw = cleanText(source[key], 64);
    result[key] = raw || KINDS[key];
  }
  return Object.freeze(result);
}

function normalizeTypes(value) {
  const source = typeof value === 'string'
    ? [value]
    : (Array.isArray(value) ? value : []);
  const result = [];
  for (const raw of source) {
    const type = cleanText(raw, 16).toLowerCase();
    if (!KNOWN_TYPES.has(type) || result.includes(type)) continue;
    result.push(type);
  }
  return Object.freeze(result.length ? result : ['radio']);
}

function byteLength(value) {
  try {
    return encoder.encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function cleanText(value, max = Number.POSITIVE_INFINITY) {
  let text = '';
  if (typeof value === 'string') {
    text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    text = String(value);
  }
  if (!text) return '';
  return Number.isFinite(max) && max >= 0 ? text.slice(0, max) : text;
}

// Public identifiers such as "builtin:news" are fine; URLs and credential-like
// schemes are not. This is deliberately narrower than a general URI parser.
function looksLikeUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return false;
  if (text.startsWith('/') || /^\.{1,2}\//.test(text)) return true;
  if (/^(?:data|blob|javascript|vbscript|file):/i.test(text)) return true;
  if (/^(?:https?|ftp|ws|wss):/i.test(text)) return true;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
}

function safeIdentifier(value, max) {
  const text = cleanText(value, max);
  if (!text || looksLikeUrl(text)) return '';
  return text;
}

function safeDisplayText(value) {
  const text = cleanText(value, MAX_META_TEXT);
  if (!text || looksLikeUrl(text)) return '';
  return text;
}

function safeMetadataText(value) {
  const text = cleanText(value);
  if (!text || looksLikeUrl(text)) return '';
  return text;
}

function safeToken(value, max) {
  const text = cleanText(value, max);
  if (!text || looksLikeUrl(text) || !/^[a-z0-9+._/-]+$/i.test(text)) return '';
  return text;
}

function safeDisplayList(value) {
  const values = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []);
  const output = [];
  const seen = new Set();
  for (const raw of values) {
    const text = safeDisplayText(raw);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(text);
    if (output.length >= MAX_META_ITEMS) break;
  }
  return output;
}

function metadataInput(input, key) {
  const sources = [
    input,
    isObject(input?.metadata) ? input.metadata : null,
    isObject(input?.meta) ? input.meta : null,
  ];
  for (const source of sources) {
    if (source && Object.prototype.hasOwnProperty.call(source, key)) return source[key];
  }
  return undefined;
}

function cloneSafeItem(item) {
  return {
    ...item,
    capabilities: { ...item.capabilities },
    streams: item.streams.map(stream => ({ ...stream })),
    languages: [...item.languages],
    genres: [...item.genres],
    tags: [...item.tags],
  };
}

function fitItemToBudget(item, budget) {
  const candidate = cloneSafeItem(item);
  const fits = () => byteLength(candidate) <= budget;
  if (fits()) return candidate;

  if (candidate.streams.length > 8) candidate.streams = candidate.streams.slice(0, 8);
  if (fits()) return candidate;

  for (const key of ['tags', 'genres', 'languages']) {
    while (!fits() && candidate[key].length) candidate[key].pop();
  }
  while (!fits() && candidate.streams.length > 1) candidate.streams.pop();
  if (!fits()) {
    for (const key of ['album', 'artist', 'sourceItemId', 'sourceId', 'title']) {
      let text = candidate[key];
      while (!fits() && text.length > 16) {
        text = text.slice(0, Math.max(16, Math.floor(text.length * 0.7)));
        candidate[key] = text;
      }
      if (fits()) break;
    }
  }
  while (!fits() && candidate.streams.length) candidate.streams.pop();
  return fits() ? candidate : null;
}

/**
 * Convert an arbitrary audio/catalog object into the only shape persisted to
 * sync. The stable identifiers, public playback metadata and bounded display
 * metadata are kept; URLs, headers, tokens and transient credentials are not.
 */
export function safeItem(input, byteBudget = SAFE_ITEM_BYTES) {
  const normalized = normalizeAudioItem(input);
  if (!normalized) return null;

  const id = cleanText(normalized.id);
  if (!id || id.length > MAX_ID_LENGTH || id.includes('\0') || looksLikeUrl(id)) return null;

  const streams = [];
  const seenStreams = new Set();
  for (const raw of normalized.streams) {
    const streamId = cleanText(raw.id, 128);
    if (!streamId || seenStreams.has(streamId) || looksLikeUrl(streamId)) continue;
    seenStreams.add(streamId);
    streams.push({
      id: streamId,
      codec: safeToken(raw.codec, 32),
      bitrateKbps: Number.isFinite(raw.bitrateKbps) && raw.bitrateKbps >= 0 ? raw.bitrateKbps : null,
      protocol: safeToken(raw.protocol, 24),
      hls: raw.hls === true,
    });
    if (streams.length >= MAX_STREAMS) break;
  }

  const item = {
    id,
    type: normalized.type === 'music' ? 'music' : 'radio',
    title: cleanText(normalized.title),
    sourceId: safeIdentifier(normalized.sourceId, MAX_ID_LENGTH),
    sourceItemId: safeIdentifier(normalized.sourceItemId, MAX_ID_LENGTH),
    isLive: normalized.isLive === true,
    capabilities: {
      seekable: normalized.capabilities?.seekable === true,
      hasLyrics: normalized.capabilities?.hasLyrics === true,
      hasQualityOptions: normalized.capabilities?.hasQualityOptions === true,
      hasAlternativeStreams: normalized.capabilities?.hasAlternativeStreams === true,
    },
    // Artwork is a URL. The catalog can rehydrate it by stable id when loaded,
    // but it must never be written into account sync storage.
    artwork: '',
    artist: safeMetadataText(normalized.artist),
    album: safeMetadataText(normalized.album),
    duration: Number.isFinite(normalized.duration) && normalized.duration >= 0 ? normalized.duration : null,
    streams,
    countryCode: safeDisplayText(metadataInput(input, 'countryCode')),
    countryName: safeDisplayText(metadataInput(input, 'countryName')),
    region: safeDisplayText(metadataInput(input, 'region')),
    city: safeDisplayText(metadataInput(input, 'city')),
    languages: safeDisplayList(metadataInput(input, 'languages')),
    genres: safeDisplayList(metadataInput(input, 'genres')),
    frequency: safeDisplayText(metadataInput(input, 'frequency')),
    tags: safeDisplayList(metadataInput(input, 'tags')),
  };

  const budget = Number.isFinite(byteBudget) && byteBudget > 0
    ? Math.min(SAFE_ITEM_BYTES, Math.floor(byteBudget))
    : SAFE_ITEM_BYTES;
  return fitItemToBudget(item, budget);
}

function normalizeLimit(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function makeClock(clock) {
  let floor = -1;
  const read = () => {
    try {
      const raw = typeof clock === 'function'
        ? clock()
        : (clock && typeof clock.now === 'function' ? clock.now() : Date.now());
      const number = Number(raw);
      return Number.isFinite(number) && number >= 0 ? Math.floor(number) : Date.now();
    } catch {
      return Date.now();
    }
  };
  return {
    next() {
      const current = read();
      floor = Math.max(current, floor + 1);
      return floor;
    },
    observe(value) {
      const number = Number(value);
      if (Number.isFinite(number) && number >= 0 && number > floor) floor = Math.floor(number);
    },
  };
}

function recordTime(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : -1;
}

function normalizeFavorite(raw) {
  const item = safeItem(raw);
  if (!item) return null;
  const addedAt = recordTime(raw?.addedAt ?? raw?.savedAt);
  return { ...item, addedAt };
}

function normalizeRecent(raw) {
  const item = safeItem(raw);
  if (!item) return null;
  const playedAt = recordTime(raw?.playedAt ?? raw?.at);
  return { ...item, playedAt };
}

function queueSignature(items, index) {
  const ids = Array.isArray(items)
    ? items.map(item => (isObject(item) ? cleanText(item.id) : '')).filter(Boolean)
    : [];
  return JSON.stringify([ids, Number.isInteger(index) ? index : -1]);
}

function selectQueueWindow(items, activeIndex, limit) {
  if (!Array.isArray(items) || !items.length || limit <= 0) return { items: [], index: -1 };
  const center = Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < items.length
    ? activeIndex
    : 0;
  if (items.length <= limit) return { items: items.slice(), index: center };
  const start = Math.max(0, Math.min(center - Math.floor(limit / 2), items.length - limit));
  return { items: items.slice(start, start + limit), index: center - start };
}

function normalizeQueueInput(items, index) {
  const source = Array.isArray(items) ? items : [];
  const requested = Number(index);
  const rawActiveId = Number.isInteger(requested) && requested >= 0 && requested < source.length
    ? cleanText(isObject(source[requested]) ? source[requested].id : '')
    : '';
  const unique = [];
  const seen = new Set();
  for (const raw of source) {
    const item = safeItem(raw);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  if (!unique.length) return { items: [], index: -1 };
  let activeIndex = rawActiveId ? unique.findIndex(item => item.id === rawActiveId) : -1;
  if (activeIndex < 0) {
    activeIndex = Number.isInteger(requested) && requested >= 0
      ? Math.min(requested, unique.length - 1)
      : 0;
  }
  return { items: unique, index: activeIndex };
}

/**
 * @param {object} options
 * @param {object|null} [options.sync] openSync client: list/put/remove/subscribe
 * @param {object|null} [options.session] AudioSession: getState/subscribe/setQueue
 * @param {{favorite?: string, recent?: string, queue?: string}|string[]} [options.kinds]
 *   Optional sync kind namespace; defaults to radioFav/radioRecent/radioQueue.
 * @param {string|string[]} [options.types]
 *   Optional allowed item types; defaults to ['radio'].
 * @param {() => number} [options.clock]
 * @param {number} [options.maxRecent]
 * @param {number} [options.maxQueue]
 */
export function createAudioLibrary(options = {}) {
  const opts = isObject(options) ? options : {};
  const kindMap = normalizeKinds(opts.kinds);
  const allowedTypes = new Set(normalizeTypes(opts.types));
  const knownKinds = new Set(Object.values(kindMap));
  const rawSync = opts.sync;
  const session = opts.session;
  const syncAvailable = Boolean(
    rawSync &&
    typeof rawSync.list === 'function' &&
    typeof rawSync.put === 'function' &&
    typeof rawSync.remove === 'function'
  );
  const sync = syncAvailable ? rawSync : null;
  const maxRecent = normalizeLimit(opts.maxRecent, DEFAULT_MAX_RECENT);
  const maxQueue = normalizeLimit(opts.maxQueue, DEFAULT_MAX_QUEUE);
  const clock = makeClock(opts.clock);

  let destroyed = false;
  let writing = 0;
  let unsubscribeSync = null;
  let unsubscribeSession = null;
  let favoriteRecords = new Map();
  let recentRecords = new Map();
  let queueRecords = [];
  let queueIndex = -1;
  let lastSessionStatus = 'idle';
  let lastSessionQueueSignature = queueSignature([], -1);
  let lastSessionQueueOwned = false;
  const listeners = new Set();

  function isAllowedItem(item) {
    return isObject(item) && allowedTypes.has(item.type);
  }

  function readSyncList(kind) {
    if (!sync || destroyed) return [];
    try {
      const rows = sync.list(kind);
      return Array.isArray(rows) ? rows.filter(isObject) : [];
    } catch {
      return [];
    }
  }

  function putRecord(kind, value) {
    if (!sync || destroyed || !isObject(value)) return false;
    if (!isAllowedItem(value)) return false;
    if (typeof value.id !== 'string' || !value.id || value.id.length > MAX_ID_LENGTH) return false;
    if (byteLength(value) > MAX_RECORD_BYTES) return false;
    writing += 1;
    try {
      return sync.put(kind, value) !== false;
    } catch {
      return false;
    } finally {
      writing -= 1;
    }
  }

  function removeRecord(kind, id) {
    if (!sync || destroyed || typeof id !== 'string' || !id) return false;
    writing += 1;
    try {
      return sync.remove(kind, id) !== false;
    } catch {
      return false;
    } finally {
      writing -= 1;
    }
  }

  function notify(kinds) {
    if (destroyed || !listeners.size) return;
    const event = {
      kinds: [...new Set((Array.isArray(kinds) ? kinds : [kinds]).filter(kind => knownKinds.has(kind)))],
      available: syncAvailable,
    };
    for (const listener of [...listeners]) {
      if (destroyed) break;
      try {
        listener(event);
      } catch {
        /* a view listener must never break library writes */
      }
    }
  }

  function loadFavorites() {
    const next = new Map();
    for (const raw of readSyncList(kindMap.favorite)) {
      const record = normalizeFavorite(raw);
      if (!record || !isAllowedItem(record)) continue;
      clock.observe(record.addedAt);
      const previous = next.get(record.id);
      if (!previous || record.addedAt > previous.addedAt) next.set(record.id, record);
    }
    favoriteRecords = next;
  }

  function loadRecent() {
    const next = new Map();
    for (const raw of readSyncList(kindMap.recent)) {
      const record = normalizeRecent(raw);
      if (!record || !isAllowedItem(record)) continue;
      clock.observe(record.playedAt);
      const previous = next.get(record.id);
      if (!previous || record.playedAt > previous.playedAt) next.set(record.id, record);
    }
    recentRecords = next;
  }

  function loadQueue() {
    const rows = readSyncList(kindMap.queue);
    const parsed = [];
    for (let order = 0; order < rows.length; order += 1) {
      const raw = rows[order];
      const item = safeItem(raw);
      if (!item || !isAllowedItem(item)) continue;
      const requestedPosition = Number(raw?.position);
      const position = Number.isInteger(requestedPosition) && requestedPosition >= 0
        ? requestedPosition
        : order;
      const duplicate = parsed.findIndex(entry => entry.item.id === item.id);
      const entry = { item, position, active: raw?.active === true, order };
      if (duplicate < 0) parsed.push(entry);
      else if (position < parsed[duplicate].position) parsed[duplicate] = entry;
    }
    parsed.sort((a, b) => a.position - b.position || a.order - b.order);
    let activeIndex = parsed.findIndex(entry => entry.active);
    if (activeIndex < 0 && parsed.length) activeIndex = 0;
    const windowed = selectQueueWindow(parsed.map(entry => entry.item), activeIndex, maxQueue);
    queueRecords = windowed.items.map((item, index) => ({
      ...cloneSafeItem(item),
      position: index,
      active: index === windowed.index,
    }));
    queueIndex = windowed.index;
  }

  function reloadKind(kind) {
    if (kind === kindMap.favorite) loadFavorites();
    else if (kind === kindMap.recent) loadRecent();
    else if (kind === kindMap.queue) loadQueue();
  }

  function onSyncChange(changed) {
    if (destroyed || writing > 0) return;
    let kinds;
    if (changed instanceof Set) kinds = [...changed];
    else if (Array.isArray(changed)) kinds = changed;
    else if (typeof changed === 'string') kinds = [changed];
    else kinds = [...knownKinds];
    const relevant = kinds.filter(kind => knownKinds.has(kind));
    if (!relevant.length) return;
    for (const kind of relevant) reloadKind(kind);
    notify(relevant);
  }

  function readSessionState(value) {
    if (isObject(value)) return value;
    if (!session || typeof session.getState !== 'function') return null;
    try {
      const state = session.getState();
      return isObject(state) ? state : null;
    } catch {
      return null;
    }
  }

  function currentQueueSignature() {
    return queueSignature(queueRecords, queueIndex);
  }

  function prepareQueueForTypes(items, index) {
    const normalized = normalizeQueueInput(items, index);
    if (!normalized.items.length) return { items: [], index: -1 };
    const activeId = normalized.index >= 0 && normalized.index < normalized.items.length
      ? normalized.items[normalized.index].id
      : '';
    const itemsForType = normalized.items.filter(isAllowedItem);
    if (!itemsForType.length) return { items: [], index: -1 };
    let activeIndex = activeId ? itemsForType.findIndex(item => item.id === activeId) : -1;
    if (activeIndex < 0) activeIndex = 0;
    return { items: itemsForType, index: activeIndex };
  }

  function savePreparedQueue(prepared) {
    if (!sync || destroyed || !prepared.items.length) return false;
    const windowed = selectQueueWindow(prepared.items, prepared.index, maxQueue);
    const nextRecords = windowed.items.map((item, position) => ({
      ...cloneSafeItem(item),
      position,
      active: position === windowed.index,
    }));
    const nextSignature = queueSignature(nextRecords, windowed.index);
    if (nextSignature === currentQueueSignature()) return true;

    for (const record of nextRecords) {
      if (byteLength(record) > MAX_RECORD_BYTES) return false;
    }
    for (const record of nextRecords) {
      if (!putRecord(kindMap.queue, record)) return false;
    }

    const nextIds = new Set(nextRecords.map(record => record.id));
    const previousIds = queueRecords.map(record => record.id);
    for (const id of previousIds) {
      if (!nextIds.has(id)) removeRecord(kindMap.queue, id);
    }

    queueRecords = nextRecords;
    queueIndex = windowed.index;
    notify([kindMap.queue]);
    return true;
  }

  function clearSavedQueue() {
    if (!sync || destroyed) return false;
    const changed = queueRecords.length > 0;
    const previousIds = queueRecords.map(record => record.id);
    for (const id of previousIds) removeRecord(kindMap.queue, id);
    queueRecords = [];
    queueIndex = -1;
    if (changed) notify([kindMap.queue]);
    return true;
  }

  function onSessionState(value, change) {
    if (destroyed) return;
    const state = readSessionState(value);
    if (!state) return;

    const status = typeof state.status === 'string' ? state.status : lastSessionStatus;
    if (status === 'playing' && lastSessionStatus !== 'playing') {
      const queue = Array.isArray(state.queue) ? state.queue : [];
      const index = Number.isInteger(state.index) ? state.index : -1;
      const current = isObject(state.current)
        ? state.current
        : (index >= 0 && index < queue.length ? queue[index] : null);
      const item = current ? safeItem(current) : null;
      if (item && isAllowedItem(item)) recordRecent(item);
    }
    lastSessionStatus = status;

    const queue = Array.isArray(state.queue) ? state.queue : [];
    const index = Number.isInteger(state.index) ? state.index : -1;
    const signature = queueSignature(queue, index);
    if (signature === lastSessionQueueSignature) return;
    lastSessionQueueSignature = signature;
    if (!sync) return;

    if (!queue.length) {
      if (lastSessionQueueOwned) {
        lastSessionQueueOwned = false;
        clearSavedQueue();
      }
      return;
    }

    const prepared = prepareQueueForTypes(queue, index);
    if (!prepared.items.length) {
      if (lastSessionQueueOwned && change === 'queue-edit') clearSavedQueue();
      lastSessionQueueOwned = false;
      return;
    }
    lastSessionQueueOwned = true;
    savePreparedQueue(prepared);
  }

  function getFavorites() {
    if (destroyed) return [];
    return [...favoriteRecords.values()]
      .sort((a, b) => (b.addedAt ?? -1) - (a.addedAt ?? -1))
      .map(record => safeItem(record))
      .filter(item => item && isAllowedItem(item));
  }

  function isFavorite(value) {
    if (destroyed) return false;
    let id = '';
    if (typeof value === 'string') {
      id = cleanText(value);
    } else if (isObject(value)) {
      const type = value.type === 'music' ? 'music' : 'radio';
      if (!allowedTypes.has(type)) return false;
      id = cleanText(value.id);
    }
    return Boolean(id && favoriteRecords.has(id));
  }

  function toggleFavorite(value) {
    if (destroyed || !sync) return false;
    const item = safeItem(value);
    if (!item || !isAllowedItem(item)) return false;
    if (favoriteRecords.has(item.id)) {
      if (!removeRecord(kindMap.favorite, item.id)) return true;
      favoriteRecords.delete(item.id);
      notify([kindMap.favorite]);
      return false;
    }
    const record = { ...cloneSafeItem(item), addedAt: clock.next() };
    if (!putRecord(kindMap.favorite, record)) return false;
    favoriteRecords.set(item.id, record);
    notify([kindMap.favorite]);
    return true;
  }

  function getRecent() {
    if (destroyed || maxRecent <= 0) return [];
    return [...recentRecords.values()]
      .sort((a, b) => (b.playedAt ?? -1) - (a.playedAt ?? -1))
      .slice(0, maxRecent)
      .map(record => safeItem(record))
      .filter(item => item && isAllowedItem(item));
  }

  function recordRecent(value) {
    if (destroyed || !sync || maxRecent <= 0) return false;
    const item = safeItem(value);
    if (!item || !isAllowedItem(item)) return false;
    const record = { ...cloneSafeItem(item), playedAt: clock.next() };
    if (!putRecord(kindMap.recent, record)) return false;
    recentRecords.set(item.id, record);

    const ordered = [...recentRecords.values()]
      .sort((a, b) => (b.playedAt ?? -1) - (a.playedAt ?? -1));
    for (const stale of ordered.slice(maxRecent)) {
      if (stale.id === record.id) continue;
      removeRecord(kindMap.recent, stale.id);
      recentRecords.delete(stale.id);
    }
    notify([kindMap.recent]);
    return true;
  }

  function getQueue() {
    if (destroyed) return [];
    return queueRecords
      .map(record => safeItem(record))
      .filter(item => item && isAllowedItem(item));
  }

  function getQueueIndex() {
    if (destroyed || !queueRecords.length) return -1;
    return Math.max(0, Math.min(queueIndex, queueRecords.length - 1));
  }

  function getQueueState() {
    return { items: getQueue(), index: getQueueIndex() };
  }

  async function restoreQueue() {
    if (destroyed || !session || typeof session.setQueue !== 'function') return false;
    const items = getQueue();
    if (!items.length) return false;
    const index = getQueueIndex();
    try {
      const result = session.setQueue(items, index, { autoplay: false });
      lastSessionQueueSignature = queueSignature(items, index);
      lastSessionQueueOwned = true;
      if (result && typeof result.then === 'function') await result;
      return true;
    } catch {
      return false;
    }
  }

  function subscribe(listener) {
    if (destroyed || typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (typeof unsubscribeSync === 'function') {
      try { unsubscribeSync(); } catch { /* ignore */ }
    }
    if (typeof unsubscribeSession === 'function') {
      try { unsubscribeSession(); } catch { /* ignore */ }
    }
    unsubscribeSync = null;
    unsubscribeSession = null;
    listeners.clear();
    favoriteRecords = new Map();
    recentRecords = new Map();
    queueRecords = [];
    queueIndex = -1;
  }

  // Initial reads are best-effort: a missing or broken sync client leaves the
  // library safely empty and unavailable instead of breaking audio playback.
  if (sync) {
    try {
      loadFavorites();
      loadRecent();
      loadQueue();
      if (typeof sync.subscribe === 'function') {
        unsubscribeSync = sync.subscribe(onSyncChange);
      }
    } catch {
      /* keep the in-memory state empty */
    }
  }

  if (session) {
    const initial = readSessionState();
    if (initial) {
      if (typeof initial.status === 'string') lastSessionStatus = initial.status;
      const initialQueue = Array.isArray(initial.queue) ? initial.queue : [];
      const initialIndex = Number.isInteger(initial.index) ? initial.index : -1;
      lastSessionQueueSignature = queueSignature(initialQueue, initialIndex);
      lastSessionQueueOwned = initialQueue.length > 0
        && prepareQueueForTypes(initialQueue, initialIndex).items.length > 0;
    }
    if (typeof session.subscribe === 'function') {
      try {
        unsubscribeSession = session.subscribe(onSessionState);
      } catch {
        /* session observation is optional */
      }
    }
  }

  return {
    available: syncAvailable,
    getFavorites,
    isFavorite,
    toggleFavorite,
    getRecent,
    recordRecent,
    getQueue,
    getQueueIndex,
    getQueueState,
    restoreQueue,
    subscribe,
    destroy,
  };
}
