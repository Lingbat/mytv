// Personal music collections and entity likes backed by account sync (0.15.6c1a).
//
// Collection metadata and collection members are persisted through /api/sync:
// - musicCollection: collection metadata
// - musicCollectionItem: legacy track references or public entity snapshots
// - musicEntityLike: public snapshots for artist / album / playlist likes
//
// Full track metadata is always resolved on demand from GET /api/music/tracks
// so track collection records stay small. Entity snapshots are intentionally
// whitelisted public fields only: no arbitrary URL fields, headers, tokens or
// private meta (artwork is the sole allowed http/https or site-relative image URL).
//
// This module is intentionally independent from AudioLibrary's default music
// favorites (musicFav / musicRecent / musicQueue) and from the shared,
// admin-managed music_playlists catalog. It never touches browser storage or
// renders DOM.

const COLLECTION_KIND = 'musicCollection';
const ITEM_KIND = 'musicCollectionItem';
export const MUSIC_ENTITY_LIKE_KIND = 'musicEntityLike';
export const MUSIC_ENTITY_TYPES = Object.freeze(['artist', 'album', 'playlist']);
const TRACK_ID_PATTERN = /^mu_[0-9a-f]{32}$/;
const MAX_NAME_LENGTH = 60;
const MAX_ENTITY_ID_LENGTH = 200;
const MAX_RECORD_ID_LENGTH = 512;
const MAX_RECORD_BYTES = 8192;
const TRACK_BATCH_SIZE = 100;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f-\u009f]+/g;
const MAX_TITLE_CHARS = 200;
const MAX_TITLE_BYTES = 640;
const MAX_ARTIST_CHARS = 200;
const MAX_ARTIST_BYTES = 640;
const MAX_DESCRIPTION_CHARS = 800;
const MAX_DESCRIPTION_BYTES = 1600;
const MAX_ARTWORK_BYTES = 1024;
const MAX_LABEL_CHARS = 64;
const MAX_LABEL_BYTES = 96;
const encoder = new TextEncoder();

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value) {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? encoder.encode(json).length : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function finiteNumber(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number)
    ? number
    : null;
}

function cleanId(value) {
  if (typeof value !== 'string') return '';
  if (!value || value.length > 200 || CONTROL_CHARS.test(value)) return '';
  return value;
}

/**
 * Normalize a collection name: trim surrounding whitespace, require 1-60
 * characters and reject any ASCII control character anywhere in the input.
 * Returns null when the name is not acceptable.
 */
export function normalizeCollectionName(value) {
  if (typeof value !== 'string') return null;
  if (CONTROL_CHARS.test(value)) return null;
  const name = value.trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH) return null;
  return name;
}

export function isMusicCollectionTrackId(value) {
  return typeof value === 'string' && TRACK_ID_PATTERN.test(value);
}

export function normalizeMusicEntityType(value) {
  if (typeof value !== 'string') return '';
  const type = value.trim().toLowerCase();
  return MUSIC_ENTITY_TYPES.includes(type) ? type : '';
}

export function isMusicEntityType(value) {
  return Boolean(normalizeMusicEntityType(value));
}

function looksLikeUrlId(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return true;
  if (value.includes('://')) return true;
  if (/^(?:https?|ftp|file|data|javascript|vbscript|blob|mailto|tel):/i.test(value)) return true;
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:[/?#]|$)/i.test(value)) return true;
  return false;
}

export function normalizeMusicEntityId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id || Array.from(id).length > MAX_ENTITY_ID_LENGTH || CONTROL_CHARS.test(id)) return '';
  if (looksLikeUrlId(id)) return '';
  return id;
}

export function isMusicEntityId(value) {
  return Boolean(normalizeMusicEntityId(value));
}

function cleanPublicText(value, maxChars, maxBytes, lower = false) {
  if (typeof value !== 'string') return '';
  let text = value.replace(CONTROL_CHARS_GLOBAL, ' ').replace(/\s+/g, ' ').trim();
  if (lower) text = text.toLowerCase();
  let chars = Array.from(text);
  if (chars.length > maxChars) chars = chars.slice(0, maxChars);
  text = chars.join('');
  if (encoder.encode(text).length <= maxBytes) return text;
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encoder.encode(chars.slice(0, mid).join('')).length <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return chars.slice(0, low).join('');
}

function normalizeTrackCount(value) {
  const count = finiteNumber(value);
  if (count === null || count < 0) return null;
  return Math.min(Math.floor(count), Number.MAX_SAFE_INTEGER);
}

function normalizeArtwork(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return '';
  if (CONTROL_CHARS.test(raw) || /\s/.test(raw) || raw.includes('\\')) return null;
  if (encoder.encode(raw).length > MAX_ARTWORK_BYTES) return null;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
          !url.hostname || url.username || url.password) return null;
      return raw;
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  if (raw.startsWith('//') || raw.startsWith('/\\')) return null;
  if (raw.startsWith('../') || raw.split('/').includes('..')) return null;
  if (raw.startsWith('/') || raw.startsWith('./')) return raw;
  if (/^[A-Za-z0-9._~!$&'()*+,;=:@%/?!#-]+$/.test(raw)) return raw;
  return null;
}

function normalizeEntitySnapshotFields(raw, allowAliases) {
  if (!isObject(raw)) return null;
  const rawType = allowAliases ? (raw.entityType ?? raw.type) : raw.entityType;
  const rawId = allowAliases ? (raw.entityId ?? raw.id) : raw.entityId;
  const entityType = normalizeMusicEntityType(rawType);
  const entityId = normalizeMusicEntityId(rawId);
  if (!entityType || !entityId) return null;
  const title = cleanPublicText(raw.title ?? (allowAliases ? raw.name : undefined), MAX_TITLE_CHARS, MAX_TITLE_BYTES);
  if (!title) return null;
  const artist = cleanPublicText(
    raw.artist ?? (allowAliases ? (raw.creator ?? raw.author ?? raw.singer) : undefined),
    MAX_ARTIST_CHARS,
    MAX_ARTIST_BYTES,
  );
  const rawArtwork = raw.artwork !== undefined
    ? raw.artwork
    : (allowAliases ? raw.cover : undefined);
  const artwork = normalizeArtwork(rawArtwork);
  if (artwork === null) return null;
  const description = cleanPublicText(
    raw.description ?? (allowAliases ? (raw.desc ?? raw.intro) : undefined),
    MAX_DESCRIPTION_CHARS,
    MAX_DESCRIPTION_BYTES,
  );
  return {
    entityType,
    entityId,
    title,
    artist,
    artwork,
    description,
    trackCount: normalizeTrackCount(raw.trackCount),
    platform: cleanPublicText(raw.platform, MAX_LABEL_CHARS, MAX_LABEL_BYTES, true),
    protocol: cleanPublicText(raw.protocol, MAX_LABEL_CHARS, MAX_LABEL_BYTES, true),
  };
}

/**
 * Normalize a public artist / album / playlist snapshot from caller input.
 * Unknown fields (including url, headers, token and meta) are intentionally
 * dropped. Returns null when required identity/title or artwork is unsafe.
 */
export function normalizeMusicEntitySnapshot(value) {
  try {
    return normalizeEntitySnapshotFields(value, true);
  } catch {
    return null;
  }
}

function normalizeTimestamp(value) {
  const stamp = finiteNumber(value);
  if (stamp === null || stamp < 0) return 0;
  return Math.min(Math.floor(stamp), Number.MAX_SAFE_INTEGER);
}

function normalizePosition(value) {
  const position = finiteNumber(value);
  if (position === null || position < 0) return null;
  return Math.min(Math.floor(position), Number.MAX_SAFE_INTEGER);
}

function normalizeCollectionRecord(raw) {
  if (!isObject(raw)) return null;
  const id = cleanId(raw.id);
  if (!id) return null;
  const name = normalizeCollectionName(raw.name);
  if (!name) return null;
  const createdAtValue = finiteNumber(raw.createdAt);
  const updatedAtValue = finiteNumber(raw.updatedAt);
  const createdAt = createdAtValue !== null && createdAtValue >= 0 ? Math.floor(createdAtValue) : 0;
  const updatedAt = updatedAtValue !== null && updatedAtValue >= 0
    ? Math.floor(updatedAtValue)
    : createdAt;
  return { id, name, createdAt, updatedAt };
}

function normalizeTrackItemRecord(raw) {
  if (!isObject(raw) || byteLength(raw) > MAX_RECORD_BYTES) return null;
  const collectionId = cleanId(raw.collectionId);
  const trackId = typeof raw.trackId === 'string' ? raw.trackId : '';
  if (!collectionId || !TRACK_ID_PATTERN.test(trackId)) return null;
  const providedId = cleanId(raw.id);
  const id = providedId || collectionId + ':' + trackId;
  if (id.length > MAX_RECORD_ID_LENGTH) return null;
  const record = {
    id,
    collectionId,
    trackId,
    position: normalizePosition(raw.position),
    addedAt: normalizeTimestamp(raw.addedAt),
  };
  if (byteLength(record) > MAX_RECORD_BYTES) return null;
  return { kind: 'track', ...record };
}

function normalizeCollectionEntityRecord(raw) {
  if (!isObject(raw) || byteLength(raw) > MAX_RECORD_BYTES) return null;
  const collectionId = cleanId(raw.collectionId);
  if (!collectionId) return null;
  const snapshot = normalizeEntitySnapshotFields(raw, false);
  if (!snapshot) return null;
  const computedId = collectionId + ':' + snapshot.entityType + ':' + snapshot.entityId;
  const providedId = cleanId(raw.id);
  const id = providedId || computedId;
  if (id.length > MAX_RECORD_ID_LENGTH) return null;
  const record = {
    id,
    collectionId,
    entityType: snapshot.entityType,
    entityId: snapshot.entityId,
    title: snapshot.title,
    artist: snapshot.artist,
    artwork: snapshot.artwork,
    description: snapshot.description,
    trackCount: snapshot.trackCount,
    platform: snapshot.platform,
    protocol: snapshot.protocol,
    position: normalizePosition(raw.position),
    addedAt: normalizeTimestamp(raw.addedAt),
  };
  if (byteLength(record) > MAX_RECORD_BYTES) return null;
  return { kind: 'entity', ...record };
}

function normalizeItemRecord(raw) {
  if (!isObject(raw)) return null;
  try {
    if (Object.prototype.hasOwnProperty.call(raw, 'trackId')) {
      if (raw.entityType !== undefined || raw.entityId !== undefined) return null;
      return normalizeTrackItemRecord(raw);
    }
    if (raw.entityType !== undefined || raw.entityId !== undefined) {
      return normalizeCollectionEntityRecord(raw);
    }
    return null;
  } catch {
    return null;
  }
}

function storedCollectionItem(item) {
  if (item.kind === 'track') {
    return {
      id: item.id,
      collectionId: item.collectionId,
      trackId: item.trackId,
      position: item.position,
      addedAt: item.addedAt,
    };
  }
  return {
    id: item.id,
    collectionId: item.collectionId,
    entityType: item.entityType,
    entityId: item.entityId,
    title: item.title,
    artist: item.artist,
    artwork: item.artwork,
    description: item.description,
    trackCount: item.trackCount,
    platform: item.platform,
    protocol: item.protocol,
    position: item.position,
    addedAt: item.addedAt,
  };
}

function publicEntitySnapshot(item) {
  return {
    entityType: item.entityType,
    entityId: item.entityId,
    title: item.title,
    artist: item.artist,
    artwork: item.artwork,
    description: item.description,
    trackCount: item.trackCount,
    platform: item.platform,
    protocol: item.protocol,
    addedAt: item.addedAt,
  };
}

function sortItems(items) {
  return items.slice().sort((a, b) => {
    const aPos = a.position === null ? Number.MAX_SAFE_INTEGER : a.position;
    const bPos = b.position === null ? Number.MAX_SAFE_INTEGER : b.position;
    if (aPos !== bPos) return aPos - bPos;
    if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
    const aKey = a.kind === 'track' ? 't:' + a.trackId : 'e:' + a.entityType + ':' + a.entityId;
    const bKey = b.kind === 'track' ? 't:' + b.trackId : 'e:' + b.entityType + ':' + b.entityId;
    if (aKey === bKey) return 0;
    return aKey < bKey ? -1 : 1;
  });
}

function normalizeKinds(value, fallbackKinds) {
  if (value instanceof Set) return [...value];
  if (Array.isArray(value)) return value.slice();
  if (typeof value === 'string') return [value];
  return fallbackKinds.slice();
}

function changedKinds(value) {
  if (value instanceof Set) return [...value];
  if (Array.isArray(value)) return value.slice();
  if (typeof value === 'string') return [value];
  return [];
}

function randomToken() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '');
    }
  } catch { /* fall back to time-based token */ }
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

function normalizeEntityLikeRecord(raw) {
  if (!isObject(raw) || byteLength(raw) > MAX_RECORD_BYTES) return null;
  const snapshot = normalizeEntitySnapshotFields(raw, false);
  if (!snapshot) return null;
  const id = cleanId(raw.id);
  const expectedId = snapshot.entityType + ':' + snapshot.entityId;
  if (!id || id.length > MAX_RECORD_ID_LENGTH || id !== expectedId) return null;
  const record = {
    id,
    entityType: snapshot.entityType,
    entityId: snapshot.entityId,
    title: snapshot.title,
    artist: snapshot.artist,
    artwork: snapshot.artwork,
    description: snapshot.description,
    trackCount: snapshot.trackCount,
    platform: snapshot.platform,
    protocol: snapshot.protocol,
    addedAt: normalizeTimestamp(raw.addedAt),
  };
  if (byteLength(record) > MAX_RECORD_BYTES) return null;
  return record;
}

function entityIdentity(value) {
  if (typeof value === 'string') {
    for (const type of MUSIC_ENTITY_TYPES) {
      if (!value.startsWith(type + ':')) continue;
      const entityId = normalizeMusicEntityId(value.slice(type.length + 1));
      if (!entityId) return null;
      return { entityType: type, entityId, id: type + ':' + entityId };
    }
    return null;
  }
  if (!isObject(value)) return null;
  const entityType = normalizeMusicEntityType(value.entityType ?? value.type);
  const entityId = normalizeMusicEntityId(value.entityId ?? value.id);
  if (!entityType || !entityId) return null;
  return { entityType, entityId, id: entityType + ':' + entityId };
}

/**
 * Account-synced likes for public artist / album / playlist snapshots.
 * All reads are defensive: an unavailable or corrupt sync client degrades to
 * empty lists/false instead of breaking the music view.
 */
export function createMusicEntityLikes(options = {}) {
  const opts = isObject(options) ? options : {};
  const rawSync = opts.sync;
  const syncAvailable = Boolean(
    rawSync &&
    typeof rawSync.list === 'function' &&
    typeof rawSync.put === 'function' &&
    typeof rawSync.remove === 'function'
  );
  const sync = syncAvailable ? rawSync : null;

  let destroyed = false;
  let writing = 0;
  let lastTime = 0;
  let unsubscribeSync = null;
  const listeners = new Set();

  function usable() {
    return !destroyed && Boolean(sync);
  }

  function nextTime() {
    const now = Date.now();
    lastTime = Math.max(Number.isFinite(now) ? now : 0, lastTime + 1);
    return lastTime;
  }

  function readLikes() {
    if (!usable()) return [];
    let rows;
    try {
      rows = sync.list(MUSIC_ENTITY_LIKE_KIND);
    } catch {
      return [];
    }
    if (!Array.isArray(rows)) return [];
    const byId = new Map();
    for (const row of rows) {
      let record = null;
      try {
        record = normalizeEntityLikeRecord(row);
      } catch {
        record = null;
      }
      if (!record || byId.has(record.id)) continue;
      byId.set(record.id, record);
    }
    return [...byId.values()];
  }

  function writeRecord(record) {
    if (!usable() || !isObject(record) || typeof record.id !== 'string' || !record.id) return false;
    if (record.id.length > MAX_RECORD_ID_LENGTH || byteLength(record) > MAX_RECORD_BYTES) return false;
    writing += 1;
    try {
      return sync.put(MUSIC_ENTITY_LIKE_KIND, record) !== false;
    } catch {
      return false;
    } finally {
      writing -= 1;
    }
  }

  function removeRecord(id) {
    if (!usable() || typeof id !== 'string' || !id || id.length > MAX_RECORD_ID_LENGTH) return false;
    writing += 1;
    try {
      return sync.remove(MUSIC_ENTITY_LIKE_KIND, id) !== false;
    } catch {
      return false;
    } finally {
      writing -= 1;
    }
  }

  function notify() {
    if (destroyed || !listeners.size) return;
    const event = { kinds: [MUSIC_ENTITY_LIKE_KIND], available: syncAvailable };
    for (const listener of [...listeners]) {
      if (destroyed) break;
      try {
        listener(event);
      } catch { /* a view listener must never break like writes */ }
    }
  }

  function onSyncChange(changed) {
    if (destroyed || writing > 0) return;
    const kinds = changedKinds(changed);
    if (!kinds.includes(MUSIC_ENTITY_LIKE_KIND)) return;
    notify();
  }

  function list(type) {
    if (!usable()) return [];
    let filter = '';
    if (type !== undefined && type !== null && type !== '') {
      filter = normalizeMusicEntityType(type);
      if (!filter) return [];
    }
    return readLikes()
      .filter(record => !filter || record.entityType === filter)
      .sort((a, b) => {
        if (a.addedAt !== b.addedAt) return b.addedAt - a.addedAt;
        return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      });
  }

  function isLiked(value) {
    if (!usable()) return false;
    try {
      const identity = entityIdentity(value);
      if (!identity) return false;
      return readLikes().some(record => record.id === identity.id);
    } catch {
      return false;
    }
  }

  // Returns whether the entity is liked after the operation. An optional
  // boolean desired state makes retries idempotent (true = ensure liked,
  // false = ensure unliked); without it the entity toggles.
  function toggleLike(entity, desired) {
    if (!usable()) return false;
    let snapshot;
    try {
      snapshot = normalizeEntitySnapshotFields(entity, true);
    } catch {
      return false;
    }
    if (!snapshot) return false;
    const id = snapshot.entityType + ':' + snapshot.entityId;
    if (id.length > MAX_RECORD_ID_LENGTH) return false;
    const existing = readLikes().find(record => record.id === id) || null;
    const wantLiked = typeof desired === 'boolean' ? desired : !existing;
    if (wantLiked && existing) return true;
    if (!wantLiked && !existing) return false;
    if (existing) {
      if (!removeRecord(existing.id)) return true;
      notify();
      return false;
    }
    const record = {
      id,
      entityType: snapshot.entityType,
      entityId: snapshot.entityId,
      title: snapshot.title,
      artist: snapshot.artist,
      artwork: snapshot.artwork,
      description: snapshot.description,
      trackCount: snapshot.trackCount,
      platform: snapshot.platform,
      protocol: snapshot.protocol,
      addedAt: nextTime(),
    };
    if (!writeRecord(record)) return false;
    notify();
    return true;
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
      try { unsubscribeSync(); } catch { /* ignore sync cleanup errors */ }
    }
    unsubscribeSync = null;
    listeners.clear();
  }

  if (sync && typeof sync.subscribe === 'function') {
    try {
      unsubscribeSync = sync.subscribe(onSyncChange);
    } catch {
      unsubscribeSync = null;
    }
  }

  return {
    get available() {
      return syncAvailable && !destroyed;
    },
    list,
    isLiked,
    toggleLike,
    subscribe,
    destroy,
  };
}

export function createMusicCollections(options = {}) {
  const opts = isObject(options) ? options : {};
  const rawSync = opts.sync;
  const api = opts.api;
  const syncAvailable = Boolean(
    rawSync &&
    typeof rawSync.list === 'function' &&
    typeof rawSync.put === 'function' &&
    typeof rawSync.remove === 'function'
  );
  const sync = syncAvailable ? rawSync : null;

  let destroyed = false;
  let writing = 0;
  let lastTime = 0;
  let unsubscribeSync = null;
  const listeners = new Set();

  function usable() {
    return !destroyed && Boolean(sync);
  }

  function nextTime() {
    const now = Date.now();
    lastTime = Math.max(Number.isFinite(now) ? now : 0, lastTime + 1);
    return lastTime;
  }

  function readKind(kind) {
    if (!usable()) return [];
    try {
      const rows = sync.list(kind);
      return Array.isArray(rows) ? rows.filter(isObject) : [];
    } catch {
      return [];
    }
  }

  function readCollections() {
    const map = new Map();
    for (const row of readKind(COLLECTION_KIND)) {
      let record = null;
      try {
        record = normalizeCollectionRecord(row);
      } catch {
        record = null;
      }
      if (!record || map.has(record.id)) continue;
      map.set(record.id, record);
    }
    return [...map.values()];
  }

  function readItems() {
    const items = [];
    for (const row of readKind(ITEM_KIND)) {
      const item = normalizeItemRecord(row);
      if (item) items.push(item);
    }
    return items;
  }

  function writeRecord(kind, record) {
    if (!usable() || !isObject(record) || typeof record.id !== 'string' || !record.id) return false;
    if (record.id.length > MAX_RECORD_ID_LENGTH || byteLength(record) > MAX_RECORD_BYTES) return false;
    writing += 1;
    try {
      return sync.put(kind, record) !== false;
    } catch {
      return false;
    } finally {
      writing -= 1;
    }
  }

  function removeRecord(kind, id) {
    if (!usable() || typeof id !== 'string' || !id || id.length > MAX_RECORD_ID_LENGTH) return false;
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
    const changed = [...new Set((Array.isArray(kinds) ? kinds : [kinds])
      .filter(kind => kind === COLLECTION_KIND || kind === ITEM_KIND))];
    if (!changed.length) return;
    const event = { kinds: changed, available: syncAvailable };
    for (const listener of [...listeners]) {
      if (destroyed) break;
      try {
        listener(event);
      } catch { /* a view listener must never break collection writes */ }
    }
  }

  function onSyncChange(changed) {
    if (destroyed || writing > 0) return;
    const kinds = normalizeKinds(changed, [COLLECTION_KIND, ITEM_KIND])
      .filter(kind => kind === COLLECTION_KIND || kind === ITEM_KIND);
    if (!kinds.length) return;
    notify(kinds);
  }

  function newCollectionId(existing) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const id = 'mc_' + randomToken();
      if (!existing.has(id)) return id;
    }
    return 'mc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function sortedCollections() {
    return readCollections().slice().sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      if (a.name === b.name) return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      return a.name < b.name ? -1 : 1;
    });
  }

  function list() {
    if (!usable()) return [];
    const collections = sortedCollections();
    if (!collections.length) return [];
    const trackCounts = new Map();
    const entityCounts = new Map();
    for (const item of readItems()) {
      if (item.kind === 'track') {
        if (!trackCounts.has(item.collectionId)) trackCounts.set(item.collectionId, new Set());
        trackCounts.get(item.collectionId).add(item.trackId);
      } else {
        if (!entityCounts.has(item.collectionId)) entityCounts.set(item.collectionId, new Set());
        entityCounts.get(item.collectionId).add(item.entityType + ':' + item.entityId);
      }
    }
    return collections.map(record => {
      const trackCount = trackCounts.get(record.id)?.size ?? 0;
      const entityCount = entityCounts.get(record.id)?.size ?? 0;
      return {
        id: record.id,
        name: record.name,
        trackCount,
        entityCount,
        itemCount: trackCount + entityCount,
        updatedAt: record.updatedAt,
      };
    });
  }

  function get(id) {
    const collectionId = cleanId(id);
    if (!usable() || !collectionId) return null;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return null;
    const items = sortItems(readItems().filter(item => item.collectionId === collectionId));
    const trackIds = [];
    const seenTracks = new Set();
    const entities = [];
    const seenEntities = new Set();
    for (const item of items) {
      if (item.kind === 'track') {
        if (seenTracks.has(item.trackId)) continue;
        seenTracks.add(item.trackId);
        trackIds.push(item.trackId);
        continue;
      }
      const key = item.entityType + ':' + item.entityId;
      if (seenEntities.has(key)) continue;
      seenEntities.add(key);
      entities.push(publicEntitySnapshot(item));
    }
    return {
      id: collection.id,
      name: collection.name,
      trackIds,
      entities,
      updatedAt: collection.updatedAt,
    };
  }

  function create(name) {
    if (!usable()) return false;
    const cleanName = normalizeCollectionName(name);
    if (!cleanName) return false;
    const existing = new Set(readCollections().map(record => record.id));
    const id = newCollectionId(existing);
    const now = nextTime();
    const record = { id, name: cleanName, createdAt: now, updatedAt: now };
    if (!writeRecord(COLLECTION_KIND, record)) return false;
    notify([COLLECTION_KIND]);
    return { id, name: cleanName, trackIds: [], updatedAt: now };
  }

  function rename(id, name) {
    const collectionId = cleanId(id);
    const cleanName = normalizeCollectionName(name);
    if (!usable() || !collectionId || !cleanName) return false;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return false;
    const record = {
      id: collection.id,
      name: cleanName,
      createdAt: collection.createdAt,
      updatedAt: nextTime(),
    };
    if (!writeRecord(COLLECTION_KIND, record)) return false;
    notify([COLLECTION_KIND]);
    return true;
  }

  function remove(id) {
    const collectionId = cleanId(id);
    if (!usable() || !collectionId) return false;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return false;
    const items = readItems().filter(item => item.collectionId === collectionId);
    for (const item of items) {
      if (!removeRecord(ITEM_KIND, item.id)) return false;
    }
    if (!removeRecord(COLLECTION_KIND, collectionId)) return false;
    notify([COLLECTION_KIND, ITEM_KIND]);
    return true;
  }

  function addTrack(id, trackId) {
    const collectionId = cleanId(id);
    if (!usable() || !collectionId || !isMusicCollectionTrackId(trackId)) return false;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return false;
    const items = readItems().filter(item => item.collectionId === collectionId);
    if (items.some(item => item.kind === 'track' && item.trackId === trackId)) return true;
    let maxPosition = -1;
    for (const item of items) {
      if (item.position !== null && item.position > maxPosition) maxPosition = item.position;
    }
    const now = nextTime();
    const itemRecord = {
      id: collectionId + ':' + trackId,
      collectionId,
      trackId,
      position: maxPosition + 1,
      addedAt: now,
    };
    if (!writeRecord(ITEM_KIND, itemRecord)) return false;
    const updated = {
      id: collection.id,
      name: collection.name,
      createdAt: collection.createdAt,
      updatedAt: now,
    };
    if (!writeRecord(COLLECTION_KIND, updated)) {
      removeRecord(ITEM_KIND, itemRecord.id);
      return false;
    }
    notify([COLLECTION_KIND, ITEM_KIND]);
    return true;
  }

  function removeTrack(id, trackId) {
    const collectionId = cleanId(id);
    if (!usable() || !collectionId || !isMusicCollectionTrackId(trackId)) return false;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return false;
    const matches = readItems().filter(item =>
      item.kind === 'track' && item.collectionId === collectionId && item.trackId === trackId);
    if (!matches.length) return true;
    for (const item of matches) {
      if (!removeRecord(ITEM_KIND, item.id)) return false;
    }
    const updated = {
      id: collection.id,
      name: collection.name,
      createdAt: collection.createdAt,
      updatedAt: nextTime(),
    };
    if (!writeRecord(COLLECTION_KIND, updated)) return false;
    notify([COLLECTION_KIND, ITEM_KIND]);
    return true;
  }

  function addEntity(id, entity) {
    const collectionId = cleanId(id);
    if (!usable() || !collectionId) return false;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return false;
    const snapshot = normalizeMusicEntitySnapshot(entity);
    if (!snapshot) return false;
    const items = readItems().filter(item => item.collectionId === collectionId);
    if (items.some(item =>
      item.kind === 'entity' &&
      item.entityType === snapshot.entityType &&
      item.entityId === snapshot.entityId)) return true;
    const itemId = collectionId + ':' + snapshot.entityType + ':' + snapshot.entityId;
    if (itemId.length > MAX_RECORD_ID_LENGTH) return false;
    let maxPosition = -1;
    for (const item of items) {
      if (item.position !== null && item.position > maxPosition) maxPosition = item.position;
    }
    const now = nextTime();
    const itemRecord = {
      id: itemId,
      collectionId,
      entityType: snapshot.entityType,
      entityId: snapshot.entityId,
      title: snapshot.title,
      artist: snapshot.artist,
      artwork: snapshot.artwork,
      description: snapshot.description,
      trackCount: snapshot.trackCount,
      platform: snapshot.platform,
      protocol: snapshot.protocol,
      position: maxPosition + 1,
      addedAt: now,
    };
    if (!writeRecord(ITEM_KIND, itemRecord)) return false;
    const updated = {
      id: collection.id,
      name: collection.name,
      createdAt: collection.createdAt,
      updatedAt: now,
    };
    if (!writeRecord(COLLECTION_KIND, updated)) {
      removeRecord(ITEM_KIND, itemRecord.id);
      return false;
    }
    notify([COLLECTION_KIND, ITEM_KIND]);
    return true;
  }

  function removeEntity(id, entityType, entityId) {
    const collectionId = cleanId(id);
    const type = normalizeMusicEntityType(entityType);
    const cleanEntityId = normalizeMusicEntityId(entityId);
    if (!usable() || !collectionId || !type || !cleanEntityId) return false;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return false;
    const matches = readItems().filter(item =>
      item.kind === 'entity' &&
      item.collectionId === collectionId &&
      item.entityType === type &&
      item.entityId === cleanEntityId);
    if (!matches.length) return true;
    for (const item of matches) {
      if (!removeRecord(ITEM_KIND, item.id)) return false;
    }
    const updated = {
      id: collection.id,
      name: collection.name,
      createdAt: collection.createdAt,
      updatedAt: nextTime(),
    };
    if (!writeRecord(COLLECTION_KIND, updated)) return false;
    notify([COLLECTION_KIND, ITEM_KIND]);
    return true;
  }

  function reorder(id, trackIds) {
    const collectionId = cleanId(id);
    if (!usable() || !collectionId) return false;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return false;
    const existingItems = sortItems(readItems().filter(item => item.collectionId === collectionId));
    const byTrack = new Map();
    const existingOrder = [];
    for (const item of existingItems) {
      if (item.kind !== 'track' || byTrack.has(item.trackId)) continue;
      byTrack.set(item.trackId, item);
      existingOrder.push(item.trackId);
    }
    const ordered = [];
    const seen = new Set();
    if (Array.isArray(trackIds)) {
      for (const raw of trackIds) {
        if (!isMusicCollectionTrackId(raw) || seen.has(raw) || !byTrack.has(raw)) continue;
        seen.add(raw);
        ordered.push(raw);
      }
    }
    for (const trackId of existingOrder) {
      if (seen.has(trackId)) continue;
      seen.add(trackId);
      ordered.push(trackId);
    }
    let changed = false;
    for (let index = 0; index < ordered.length; index += 1) {
      const item = byTrack.get(ordered[index]);
      if (!item || item.position === index) continue;
      const next = {
        id: item.id,
        collectionId,
        trackId: item.trackId,
        position: index,
        addedAt: item.addedAt,
      };
      if (!writeRecord(ITEM_KIND, next)) return false;
      changed = true;
    }
    if (changed) {
      const updated = {
        id: collection.id,
        name: collection.name,
        createdAt: collection.createdAt,
        updatedAt: nextTime(),
      };
      if (!writeRecord(COLLECTION_KIND, updated)) return false;
      notify([COLLECTION_KIND, ITEM_KIND]);
    }
    return true;
  }

  function aggregate() {
    if (!usable()) return { trackIds: [], entities: [] };
    const collections = readCollections().slice().sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });
    const allItems = readItems();
    const trackIds = [];
    const seenTracks = new Set();
    const entityByKey = new Map();
    for (const collection of collections) {
      const items = sortItems(allItems.filter(item => item.collectionId === collection.id));
      for (const item of items) {
        if (item.kind === 'track') {
          if (seenTracks.has(item.trackId)) continue;
          seenTracks.add(item.trackId);
          trackIds.push(item.trackId);
          continue;
        }
        const key = item.entityType + ':' + item.entityId;
        if (entityByKey.has(key)) continue;
        entityByKey.set(key, publicEntitySnapshot(item));
      }
    }
    const typeOrder = new Map(MUSIC_ENTITY_TYPES.map((type, index) => [type, index]));
    const entities = [...entityByKey.values()].sort((a, b) =>
      (typeOrder.get(a.entityType) ?? 99) - (typeOrder.get(b.entityType) ?? 99));
    return { trackIds, entities };
  }

  async function resolveTracks(trackIds) {
    if (destroyed || typeof api !== 'function') return [];
    const source = Array.isArray(trackIds) ? trackIds : [];
    const unique = [];
    const seen = new Set();
    for (const raw of source) {
      if (!isMusicCollectionTrackId(raw) || seen.has(raw)) continue;
      seen.add(raw);
      unique.push(raw);
    }
    if (!unique.length) return [];
    const output = [];
    for (let offset = 0; offset < unique.length; offset += TRACK_BATCH_SIZE) {
      const batch = unique.slice(offset, offset + TRACK_BATCH_SIZE);
      const payload = await api('/api/music/tracks?ids=' + encodeURIComponent(batch.join(',')));
      const tracks = Array.isArray(payload && payload.tracks) ? payload.tracks.filter(isObject) : [];
      const byId = new Map();
      for (const track of tracks) {
        const trackId = typeof track.id === 'string' ? track.id : '';
        if (trackId && !byId.has(trackId)) byId.set(trackId, track);
      }
      for (const trackId of batch) {
        if (byId.has(trackId)) output.push(byId.get(trackId));
      }
    }
    return output;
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
      try { unsubscribeSync(); } catch { /* ignore sync cleanup errors */ }
    }
    unsubscribeSync = null;
    listeners.clear();
  }

  // Initial subscription is best effort: a missing or hostile sync client
  // leaves the collection service safely unavailable instead of breaking the
  // music page.
  if (sync && typeof sync.subscribe === 'function') {
    try {
      unsubscribeSync = sync.subscribe(onSyncChange);
    } catch {
      unsubscribeSync = null;
    }
  }

  return {
    get available() {
      return syncAvailable && !destroyed;
    },
    list,
    get,
    create,
    rename,
    remove,
    addTrack,
    removeTrack,
    addEntity,
    removeEntity,
    reorder,
    aggregate,
    resolveTracks,
    subscribe,
    destroy,
  };
}
