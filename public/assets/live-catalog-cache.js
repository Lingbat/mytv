const STORAGE_KEY = 'mytv:live-catalog:v1';
const SOURCES_KEY = 'sources';
const SOURCE_TTL = 2 * 60 * 1000;
const CATALOG_TTL = 5 * 60 * 1000;
const MAX_CATALOGS = 16;
// Account for the UTF-16 backing of sessionStorage and leave room for other keys.
const MAX_STORAGE_CHARS = 1_500_000;
const MAX_MEMORY_CHARS = 6_000_000;

const string = value => typeof value === 'string' ? value : '';
const number = value => Number.isInteger(value) ? value : 0;
const rows = value => Array.isArray(value) ? value : [];
const catalogKey = source => JSON.stringify([source.id, source.versionId]);

function sourceMetadata(source) {
  return {
    id: string(source?.id),
    name: string(source?.name),
    versionId: string(source?.versionId) || null,
    channelCount: number(source?.channelCount),
  };
}

function cleanSources(data) {
  if (!Array.isArray(data?.sources)) throw new Error('直播源列表无效');
  return {
    sources: data.sources.map(source => ({
      ...sourceMetadata(source),
      priority: number(source?.priority),
      isDefault: source?.isDefault === true,
    })).filter(source => source.id),
    defaultSourceId: string(data.defaultSourceId) || null,
  };
}

function staticLogo(value) {
  const logo = string(value).trim();
  if (!logo || logo.length > 2048 || /[?#]/.test(logo)) return '';
  try {
    const url = new URL(logo, 'https://mytv.invalid/');
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
        /\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i.test(url.pathname)) return logo;
  } catch { /* malformed remote image */ }
  return '';
}

function cleanCatalog(data) {
  // Retain public static artwork while excluding URLs with credentials or signatures.
  return {
    source: sourceMetadata(data.source),
    groups: rows(data.groups).map(group => ({name: string(group?.name), count: number(group?.count)})),
    channels: data.channels.map(channel => ({
      id: string(channel?.id),
      group: string(channel?.group),
      name: string(channel?.name),
      title: string(channel?.title),
      logo: staticLogo(channel?.logo),
      lineCount: number(channel?.lineCount),
      lineKinds: rows(channel?.lineKinds).map(string),
      lineKeys: Array.isArray(channel?.lineKeys) && channel.lineKeys.every(key => typeof key === 'string')
        ? channel.lineKeys.slice() : undefined,
    })),
  };
}

export function createLiveCatalogCache({getStorage, now = Date.now} = {}) {
  const entries = new Map();
  const pending = new Map();
  let scope = null;
  let knownCatalogs = null;
  let writeTimer = null;

  function clearStorage() {
    try { getStorage?.()?.removeItem(STORAGE_KEY); } catch { /* storage is optional */ }
  }

  function reset() {
    clearTimeout(writeTimer);
    writeTimer = null;
    entries.clear();
    pending.clear();
    knownCatalogs = null;
    clearStorage();
  }

  function clear() {
    scope = null;
    reset();
  }

  function active() {
    return scope !== null && scope.expiresAt > now();
  }

  function isFresh(entry) {
    return active() && Number.isFinite(entry?.until) && entry.until > now();
  }

  function trimEntries() {
    for (const [key, entry] of entries) {
      if (!isFresh(entry)) entries.delete(key);
    }
    let size = [...entries.values()].reduce((total, entry) => total + entry.raw.length, 0);
    for (const [key, entry] of entries) {
      if (entries.size <= MAX_CATALOGS + Number(entries.has(SOURCES_KEY)) && size <= MAX_MEMORY_CHARS) break;
      if (key === SOURCES_KEY && entries.size > 1) continue;
      entries.delete(key);
      size -= entry.raw.length;
    }
  }

  function flush() {
    clearTimeout(writeTimer);
    writeTimer = null;
    if (!scope) return;
    trimEntries();
    if (!active() || !entries.size) {
      clearStorage();
      return;
    }
    try {
      const prefix = '{"scope":' + JSON.stringify(scope) + ',"entries":[';
      let remaining = MAX_STORAGE_CHARS - prefix.length - 2;
      const saved = [];
      const list = [entries.get(SOURCES_KEY), ...[...entries].reverse()
        .filter(([key]) => key !== SOURCES_KEY).map(([, entry]) => entry)];
      for (const entry of list) {
        if (!entry || entry.raw.length >= remaining) continue;
        saved.push(entry.raw);
        remaining -= entry.raw.length + 1;
      }
      if (saved.length) getStorage?.()?.setItem(STORAGE_KEY, prefix + saved.join(',') + ']}');
      else clearStorage();
    } catch {
      // The in-memory catalog still works when storage is disabled or full.
      clearStorage();
    }
  }

  function scheduleWrite() {
    if (writeTimer === null) writeTimer = setTimeout(flush, 60);
  }

  function remember(key, data, until) {
    const raw = JSON.stringify([key, {until, data}]);
    entries.delete(key);
    if (raw.length < MAX_MEMORY_CHARS) entries.set(key, {until, data, raw});
    trimEntries();
    scheduleWrite();
  }

  function setSession(userId, expiresAt) {
    if (typeof userId !== 'string' || !userId || !Number.isFinite(expiresAt) || expiresAt <= now()) {
      clear();
      return;
    }
    if (scope?.userId === userId && scope.expiresAt === expiresAt) return;
    clearTimeout(writeTimer);
    writeTimer = null;
    entries.clear();
    pending.clear();
    knownCatalogs = null;
    // The server's fixed expiry scopes entries to an authenticated login without
    // using the cookie, CSRF token or their derivatives as cache data.
    scope = {userId, expiresAt};
    try {
      const raw = getStorage?.()?.getItem(STORAGE_KEY);
      if (!raw) return;
      if (raw.length > MAX_STORAGE_CHARS) {
        clearStorage();
        return;
      }
      const saved = JSON.parse(raw);
      if (saved?.scope?.userId !== userId || saved.scope.expiresAt !== expiresAt || !Array.isArray(saved.entries)) {
        clearStorage();
        return;
      }
      for (const [key, entry] of saved.entries) {
        if (typeof key !== 'string' || !isFresh(entry)) continue;
        if (key === SOURCES_KEY) {
          entries.set(key, {until: entry.until, data: cleanSources(entry.data)});
        } else if (entry.data?.source?.versionId && Array.isArray(entry.data.channels) &&
            key === catalogKey(entry.data.source)) {
          entries.set(key, {until: entry.until, data: cleanCatalog(entry.data)});
        }
      }
      for (const [key, entry] of entries) {
        entry.raw = JSON.stringify([key, {until: entry.until, data: entry.data}]);
      }
      const savedSources = entries.get(SOURCES_KEY)?.data;
      if (savedSources) pruneCatalogs(savedSources.sources);
    } catch {
      entries.clear();
      clearStorage();
    }
  }

  function peek(key) {
    const entry = entries.get(key);
    if (isFresh(entry)) return entry.data;
    entries.delete(key);
    return null;
  }

  function pruneCatalogs(sources) {
    knownCatalogs = new Set(sources.filter(source => source.versionId).map(catalogKey));
    for (const key of new Set([...entries.keys(), ...pending.keys()])) {
      if (key !== SOURCES_KEY && !knownCatalogs.has(key)) {
        entries.delete(key);
        pending.delete(key);
      }
    }
  }

  function forget(key) {
    if (entries.delete(key)) scheduleWrite();
  }

  function load(key, request, {force, ttl, metadata, onError}) {
    if (!active()) return Promise.resolve().then(request);
    const current = pending.get(key);
    if (current && (!force || current.force)) return current.promise;
    const hit = !force && peek(key);
    if (hit) return Promise.resolve(hit);

    const entry = {force};
    entry.promise = Promise.resolve().then(request).then(data => {
      if (pending.get(key) !== entry || !active()) return data;
      const clean = metadata(data);
      if (clean) remember(key, clean, Math.min(scope.expiresAt, now() + ttl));
      return data;
    }, err => {
      if (pending.get(key) === entry) onError?.(err);
      throw err;
    }).finally(() => {
      if (pending.get(key) === entry) pending.delete(key);
    });
    pending.set(key, entry);
    return entry.promise;
  }

  return {
    setSession,
    clear,
    invalidate: reset,
    flush,
    getSources: () => pending.get(SOURCES_KEY)?.force ? null : peek(SOURCES_KEY),
    getCatalog: source => source?.versionId ? peek(catalogKey(source)) : null,
    loadSources(request, force = false) {
      return load(SOURCES_KEY, async () => cleanSources(await request()), {
        force, ttl: SOURCE_TTL,
        metadata(data) {
          pruneCatalogs(data.sources);
          return data;
        },
        onError(err) {
          if (err?.status === 403) reset();
        },
      });
    },
    loadCatalog(source, request, force = false) {
      if (!source.versionId) return Promise.resolve().then(request);
      const key = catalogKey(source);
      if (knownCatalogs && !knownCatalogs.has(key)) return Promise.resolve().then(request);
      return load(key, request, {
        force, ttl: CATALOG_TTL,
        metadata(data) {
          if (data?.source?.id === source.id && data.source.versionId === source.versionId &&
              Array.isArray(data.channels)) return cleanCatalog(data);
          forget(key);
          forget(SOURCES_KEY);
          return null;
        },
        onError(err) {
          if ([403, 404, 409].includes(err?.status)) {
            forget(key);
            forget(SOURCES_KEY);
          }
        },
      });
    },
  };
}
