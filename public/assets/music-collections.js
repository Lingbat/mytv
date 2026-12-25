// Personal music collections backed by account sync (0.15.3c).
//
// Only collection metadata and track identifiers are persisted through
// /api/sync (`musicCollection` / `musicCollectionItem`). Full track metadata
// is always resolved on demand from GET /api/music/tracks?ids=..., keeping each
// sync record far below the 8 KiB limit and avoiding stale metadata copies.
//
// This module is intentionally independent from AudioLibrary's default music
// favorites (musicFav / musicRecent / musicQueue) and from the shared,
// admin-managed music_playlists catalog. It never touches browser storage or
// renders DOM.

const COLLECTION_KIND = 'musicCollection';
const ITEM_KIND = 'musicCollectionItem';
const TRACK_ID_PATTERN = /^mu_[0-9a-f]{32}$/;
const MAX_NAME_LENGTH = 60;
const MAX_RECORD_BYTES = 8192;
const TRACK_BATCH_SIZE = 100;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const encoder = new TextEncoder();

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value) {
  try {
    return encoder.encode(JSON.stringify(value)).length;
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

function normalizeItemRecord(raw) {
  if (!isObject(raw)) return null;
  const collectionId = cleanId(raw.collectionId);
  const trackId = typeof raw.trackId === 'string' ? raw.trackId : '';
  if (!collectionId || !TRACK_ID_PATTERN.test(trackId)) return null;
  const providedId = cleanId(raw.id);
  const id = providedId || collectionId + ':' + trackId;
  if (id.length > 512) return null;
  const positionValue = finiteNumber(raw.position);
  const position = positionValue !== null && positionValue >= 0 ? Math.floor(positionValue) : null;
  const addedAtValue = finiteNumber(raw.addedAt);
  const addedAt = addedAtValue !== null && addedAtValue >= 0 ? Math.floor(addedAtValue) : 0;
  return { id, collectionId, trackId, position, addedAt };
}

function sortItems(items) {
  return items.slice().sort((a, b) => {
    const aPos = a.position === null ? Number.MAX_SAFE_INTEGER : a.position;
    const bPos = b.position === null ? Number.MAX_SAFE_INTEGER : b.position;
    if (aPos !== bPos) return aPos - bPos;
    if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
    if (a.trackId === b.trackId) return 0;
    return a.trackId < b.trackId ? -1 : 1;
  });
}

function normalizeKinds(value) {
  if (value instanceof Set) return [...value];
  if (Array.isArray(value)) return value.slice();
  if (typeof value === 'string') return [value];
  return [COLLECTION_KIND, ITEM_KIND];
}

function randomToken() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '');
    }
  } catch { /* fall back to time-based token */ }
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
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
      const record = normalizeCollectionRecord(row);
      if (!record || map.has(record.id)) continue;
      map.set(record.id, record);
    }
    return [...map.values()];
  }

  function readItems() {
    return readKind(ITEM_KIND)
      .map(normalizeItemRecord)
      .filter(Boolean);
  }

  function writeRecord(kind, record) {
    if (!usable() || !isObject(record) || typeof record.id !== 'string' || !record.id) return false;
    if (byteLength(record) > MAX_RECORD_BYTES) return false;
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
    if (!usable() || typeof id !== 'string' || !id) return false;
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
    const kinds = normalizeKinds(changed)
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

  function list() {
    if (!usable()) return [];
    const collections = readCollections();
    if (!collections.length) return [];
    const counts = new Map();
    for (const item of readItems()) {
      if (!counts.has(item.collectionId)) counts.set(item.collectionId, new Set());
      counts.get(item.collectionId).add(item.trackId);
    }
    return collections
      .map(record => ({
        id: record.id,
        name: record.name,
        trackCount: counts.get(record.id)?.size ?? 0,
        updatedAt: record.updatedAt,
      }))
      .sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        if (a.name === b.name) return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
        return a.name < b.name ? -1 : 1;
      });
  }

  function get(id) {
    const collectionId = cleanId(id);
    if (!usable() || !collectionId) return null;
    const collection = readCollections().find(record => record.id === collectionId);
    if (!collection) return null;
    const items = sortItems(readItems().filter(item => item.collectionId === collectionId));
    const trackIds = [];
    const seen = new Set();
    for (const item of items) {
      if (seen.has(item.trackId)) continue;
      seen.add(item.trackId);
      trackIds.push(item.trackId);
    }
    return {
      id: collection.id,
      name: collection.name,
      trackIds,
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
    if (items.some(item => item.trackId === trackId)) return true;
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
    const matches = readItems().filter(item => item.collectionId === collectionId && item.trackId === trackId);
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
      if (byTrack.has(item.trackId)) continue;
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
    reorder,
    resolveTracks,
    subscribe,
    destroy,
  };
}
