/* --------------------------------------------------------------------------
 * Aggregate source settings for VOD search scopes.
 *
 * Configuration is local to one account (uid). Ordinary VOD sources take part
 * in aggregation by default; HPP plugins are excluded until the user saves an
 * explicit consent bound to their installed source ID, version and hosts.
 * This module never performs network requests by itself.
 * ------------------------------------------------------------------------ */

export const AGGREGATE_SETTINGS_VERSION = 1;
export const AGGREGATE_SETTINGS_PREFIX = 'mytv.vod.aggregate.v1.';
export const FAVORITE_SOURCES = '@favorites';

const ALL_SOURCES = '';
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const memoryStore = new Map();
const memoryOnly = new Set();
const subscribers = new Map();
const boundTargets = new Map();

function normalizeUid(uid) {
  const raw = typeof uid === 'number' && Number.isFinite(uid) ? String(uid) : uid;
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  return value && value.length <= 512 && !value.includes('\0') ? value : '';
}

function textValue(value, limit = 160) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().slice(0, limit);
}

function hostValue(value) {
  let host = textValue(value, 253).toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

export function normalizeAggregatePriority(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(-1000000, Math.min(1000000, number));
}

function emptySettings() {
  return { version: AGGREGATE_SETTINGS_VERSION, sources: {} };
}

export function aggregateStorageKey(uid) {
  const id = normalizeUid(uid);
  return id ? AGGREGATE_SETTINGS_PREFIX + encodeURIComponent(id) : '';
}

function sourceEligible(raw) {
  if (raw.enabled === false || raw.disabled === true) return false;
  if (raw.mature === true || raw.private === true || raw.privateEnabled === true || raw.adult === true) return false;
  const rating = typeof raw.rating === 'string' ? raw.rating.trim().toLowerCase() : '';
  return !rating || rating === 'general';
}

function normalizeVodHealth(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const optionalNumber = (value, max = Number.MAX_SAFE_INTEGER) => {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(max, number)) : null;
  };
  const score = raw.score === null || raw.score === undefined || !Number.isFinite(Number(raw.score))
    ? null
    : Math.max(0, Math.min(100, Math.round(Number(raw.score))));
  return {
    attempts: Math.floor(optionalNumber(raw.attempts) ?? 0),
    wins: Math.floor(optionalNumber(raw.wins) ?? 0),
    failures: Math.floor(optionalNumber(raw.failures) ?? 0),
    successRate: optionalNumber(raw.successRate, 1),
    avgFirstFrameMs: optionalNumber(raw.avgFirstFrameMs),
    score,
    lastSeenAt: optionalNumber(raw.lastSeenAt),
  };
}

export function normalizeAggregateSource(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !sourceEligible(raw)) return null;
  const id = textValue(raw.id, 512);
  if (!id || id === FAVORITE_SOURCES || id === '@' || UNSAFE_KEYS.has(id)) return null;
  const name = textValue(raw.name, 160) || id;
  if (raw.kind === 'vod') {
    if (id.startsWith('hpp:')) return null;
    const health = normalizeVodHealth(raw.health);
    return health ? { id, kind: 'vod', name, health } : { id, kind: 'vod', name };
  }
  if (raw.kind === 'hpp') {
    if (!id.startsWith('hpp:') || id.length <= 4) return null;
    return {
      id,
      kind: 'hpp',
      name,
      pluginId: textValue(raw.pluginId, 120),
      version: textValue(raw.version, 80),
      apiHost: hostValue(raw.apiHost),
      mediaHost: hostValue(raw.mediaHost),
    };
  }
  return null;
}

export function normalizeAggregateSources(sources) {
  if (!Array.isArray(sources)) return [];
  const seen = new Set();
  const rows = [];
  for (const raw of sources) {
    const source = normalizeAggregateSource(raw);
    if (!source || seen.has(source.id)) continue;
    seen.add(source.id);
    rows.push(source);
  }
  return rows;
}

export function aggregateConsentForSource(source) {
  if (!source || source.kind !== 'hpp') return null;
  const version = textValue(source.version, 80);
  const apiHost = hostValue(source.apiHost);
  const mediaHost = hostValue(source.mediaHost);
  if (!version || typeof source.apiHost !== "string") return null;
  return { version, apiHost, mediaHost };
}

export function aggregateConsentMatches(consent, source) {
  const expected = aggregateConsentForSource(source);
  if (!expected || !consent || typeof consent !== 'object' || Array.isArray(consent)) return false;
  return textValue(consent.version, 80) === expected.version &&
    hostValue(consent.apiHost) === expected.apiHost &&
    hostValue(consent.mediaHost) === expected.mediaHost;
}

function normalizeConsent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = textValue(raw.version, 80);
  const apiHost = hostValue(raw.apiHost);
  const mediaHost = hostValue(raw.mediaHost);
  if (!version || typeof raw.apiHost !== "string") return null;
  return { version, apiHost, mediaHost };
}

function normalizeSettings(raw) {
  let input = raw;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return emptySettings(); }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return emptySettings();
  if (input.version !== undefined && Number(input.version) !== AGGREGATE_SETTINGS_VERSION) {
    return emptySettings();
  }
  if (!input.sources || typeof input.sources !== 'object' || Array.isArray(input.sources)) {
    return emptySettings();
  }
  const settings = emptySettings();
  for (const [id, rawRecord] of Object.entries(input.sources)) {
    if (!id || id.length > 512 || id === FAVORITE_SOURCES || UNSAFE_KEYS.has(id)) continue;
    if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) continue;
    const record = {
      favorite: rawRecord.favorite === true,
      priority: normalizeAggregatePriority(rawRecord.priority),
    };
    if (typeof rawRecord.aggregateEnabled === 'boolean') {
      record.aggregateEnabled = rawRecord.aggregateEnabled;
    }
    const consent = normalizeConsent(rawRecord.consent);
    if (consent) record.consent = consent;
    else if(rawRecord.expired===true)record.expired=true;
    settings.sources[id] = record;
  }
  return settings;
}

function findStorage() {
  try {
    const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : null;
    if (storage && typeof storage.getItem === 'function' &&
        typeof storage.setItem === 'function' && typeof storage.removeItem === 'function') {
      return storage;
    }
  } catch { /* Storage can be blocked by browser privacy settings. */ }
  return null;
}

function readRaw(key) {
  const storage = findStorage();
  if (storage && !memoryOnly.has(key)) {
    try { return storage.getItem(key); } catch { /* fall back to memory below */ }
  }
  return memoryStore.has(key) ? memoryStore.get(key) : null;
}

function writeRaw(key, value) {
  const storage = findStorage();
  if (storage) {
    try {
      storage.setItem(key, value);
      memoryOnly.delete(key);
      memoryStore.delete(key);
      return true;
    } catch { /* keep an in-memory fallback for this page */ }
  }
  memoryStore.set(key, value);
  memoryOnly.add(key);
  return true;
}

function removeRaw(key) {
  const storage = findStorage();
  if (storage) {
    try {
      storage.removeItem(key);
      memoryOnly.delete(key);
      memoryStore.delete(key);
      return;
    } catch { /* fall back to clearing memory below */ }
  }
  memoryStore.delete(key);
  memoryOnly.delete(key);
}

export function loadAggregateSettings(uid) {
  const key = aggregateStorageKey(uid);
  if (!key) return emptySettings();
  return normalizeSettings(readRaw(key));
}

function notify(uid, reason) {
  const listeners = subscribers.get(uid);
  if (!listeners || !listeners.size) return;
  for (const listener of [...listeners]) {
    try { listener({ uid, reason }); } catch { /* A UI listener must not break storage updates. */ }
  }
}

export function saveAggregateSettings(uid, settings) {
  const key = aggregateStorageKey(uid);
  if (!key) return false;
  const normalized = normalizeSettings(settings);
  const serialized = JSON.stringify(normalized);
  if (readRaw(key) === serialized) return false;
  writeRaw(key, serialized);
  notify(normalizeUid(uid), 'save');
  return true;
}

export function revokeAggregateSettings(uid, sourceId) {
  const id = normalizeUid(uid);
  const key = aggregateStorageKey(id);
  if (!key) return false;
  const narrowed = typeof sourceId === 'string' ? sourceId.trim() : '';
  if (narrowed) {
    const current = loadAggregateSettings(id);
    if (!Object.prototype.hasOwnProperty.call(current.sources, narrowed)) return false;
    delete current.sources[narrowed];
    return saveAggregateSettings(id, current);
  }
  if (readRaw(key) === null) return false;
  removeRaw(key);
  notify(id, 'revoke');
  return true;
}

export function clearAggregateSettings(uid) {
  return revokeAggregateSettings(uid);
}

/**
 * Return the enabled sources selected for one aggregate search scope.
 * The result is ordered by priority (higher first) and carries priority and
 * aggregateEnabled:true for callers building a search request.
 *
 * @param {string} uid
 * @param {Array<Record<string, unknown>>} sources
 * @param {'' | '@favorites'} [mode]
 */
export function selectAggregateSources(uid, sources, mode = ALL_SOURCES) {
  const selectedMode = mode === undefined || mode === null ? ALL_SOURCES : mode;
  if (selectedMode !== ALL_SOURCES && selectedMode !== FAVORITE_SOURCES) return [];
  const settings = loadAggregateSettings(uid);
  const rows = normalizeAggregateSources(sources);
  const matches = [];
  let expired=false;
  rows.forEach((source, index) => {
    const record = settings.sources[source.id] || null;
    let selected = false;
    if (source.kind === 'vod') {
      const participates = record && typeof record.aggregateEnabled === 'boolean'
        ? record.aggregateEnabled
        : true;
      selected = selectedMode === FAVORITE_SOURCES
        ? Boolean(record && record.favorite === true)
        : participates;
    } else {
      const consent = Boolean(record && aggregateConsentMatches(record.consent, source));
      if(!consent && record?.consent){
        delete record.consent;
        record.expired=true;
        record.aggregateEnabled=false;
        expired=true;
      }
      if (consent) {
        selected = selectedMode === FAVORITE_SOURCES
          ? record.favorite === true
          : record.aggregateEnabled === true;
      }
    }
    if (!selected) return;
    matches.push({
      source,
      index,
      priority: normalizeAggregatePriority(record && record.priority),
    });
  });
  if(expired)saveAggregateSettings(uid,settings);
  matches.sort((left, right) => right.priority - left.priority || left.index - right.index);
  return matches.map(({ source, priority }) => ({
    ...source,
    priority,
    aggregateEnabled: true,
  }));
}

function handleStorageEvent(event) {
  if (!event || typeof event !== 'object') return;
  const cleared = event.key === null;
  const key = typeof event.key === 'string' ? event.key : '';
  if (!cleared && !key) return;
  for (const uid of [...subscribers.keys()]) {
    const expected = aggregateStorageKey(uid);
    if (!expected || (!cleared && key !== expected)) continue;
    if (memoryOnly.has(expected)) {
      if (typeof event.newValue === 'string') memoryStore.set(expected, event.newValue);
      else memoryStore.delete(expected);
    }
    notify(uid, cleared ? 'clear' : 'storage');
  }
}

function handleRevokeEvent(event) {
  const uid = normalizeUid(event && event.detail && event.detail.uid);
  if (uid) {
    if (subscribers.has(uid)) notify(uid, 'revoke');
    return;
  }
  for (const subscribedUid of [...subscribers.keys()]) notify(subscribedUid, 'revoke');
}

function syncBoundTargets() {
  if (boundTargets.size) return;
  const candidates = [];
  if (typeof globalThis !== 'undefined') {
    if (globalThis.window) candidates.push(globalThis.window);
    if (globalThis.document && globalThis.document.defaultView) candidates.push(globalThis.document.defaultView);
    candidates.push(globalThis);
  }
  const seen = new Set();
  for (const target of candidates) {
    if (!target || seen.has(target) || typeof target.addEventListener !== 'function' ||
        typeof target.removeEventListener !== 'function') continue;
    seen.add(target);
    target.addEventListener('storage', handleStorageEvent);
    target.addEventListener('mytv:aggregate-settings-revoke', handleRevokeEvent);
    boundTargets.set(target, true);
  }
}

function releaseBoundTargets() {
  if (subscribers.size) return;
  for (const target of [...boundTargets.keys()]) {
    try {
      target.removeEventListener('storage', handleStorageEvent);
      target.removeEventListener('mytv:aggregate-settings-revoke', handleRevokeEvent);
    } catch { /* ignore detached test/window targets */ }
  }
  boundTargets.clear();
}

export function subscribeAggregateSettings(uid, listener) {
  const id = normalizeUid(uid);
  if (!id || typeof listener !== 'function') return () => {};
  let listeners = subscribers.get(id);
  if (!listeners) {
    listeners = new Set();
    subscribers.set(id, listeners);
  }
  listeners.add(listener);
  syncBoundTargets();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = subscribers.get(id);
    if (!current) return;
    current.delete(listener);
    if (!current.size) subscribers.delete(id);
    releaseBoundTargets();
  };
}
