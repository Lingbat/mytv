const sessionCaches = new Set();
let sessionScope = null;

export function clearSessionCatalogCaches() {
  for (const cache of sessionCaches) cache.clear();
}

export function resetSessionCatalogScope() {
  sessionScope = null;
  clearSessionCatalogCaches();
}

export function setSessionCatalogScope(userId, expiresAt) {
  if (typeof userId !== 'string' || !userId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    resetSessionCatalogScope();
    return;
  }
  if (sessionScope?.userId === userId && sessionScope.expiresAt === expiresAt) return;
  clearSessionCatalogCaches();
  sessionScope = {userId, expiresAt};
}

export function createSessionCatalogCache(options) {
  const cache = createCatalogCache({...options, active: () => sessionScope !== null && sessionScope.expiresAt > Date.now()});
  sessionCaches.add(cache);
  return cache;
}

export function createCatalogCache({
  ttlMs = 60_000, maxEntries = 64, maxEntryChars = 180_000, maxInFlight = 64,
  now = Date.now, active = () => true,
} = {}) {
  const entries = new Map();
  const pending = new Map();

  function invalidate(key) {
    entries.delete(key);
    const task = pending.get(key);
    pending.delete(key);
    task?.controller.abort();
  }

  function clear() {
    entries.clear();
    for (const task of pending.values()) task.controller.abort();
    pending.clear();
  }

  function isActive() {
    if (active()) return true;
    clear();
    return false;
  }

  function get(key) {
    if (!isActive()) return undefined;
    const entry = entries.get(key);
    if (!entry) return undefined;
    entries.delete(key);
    if (entry.expiresAt <= now()) return undefined;
    entries.set(key, entry);
    return JSON.parse(entry.json);
  }

  async function load(key, request, {force = false, fresh = false, project} = {}) {
    if (!isActive()) return request();
    if (force) invalidate(key);
    if (!fresh) {
      const found = get(key);
      if (found !== undefined) return found;
    }
    const previous = pending.get(key);
    if (previous) return previous.promise;

    if (pending.size >= maxInFlight) {
      const oldest = pending.keys().next().value;
      pending.get(oldest)?.controller.abort();
      pending.delete(oldest);
    }
    const controller = new AbortController();
    const {signal} = controller;
    const task = {controller, promise: null};
    task.promise = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const value = await request(signal);
      signal.throwIfAborted();
      if (!isActive()) signal.throwIfAborted();
      const projected = project?.(value);
      entries.delete(key);
      if (projected === undefined) return value;
      const json = JSON.stringify(projected);
      if (json !== undefined && json.length <= maxEntryChars && maxEntries > 0 && ttlMs > 0) {
        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
        entries.set(key, {json, expiresAt: now() + ttlMs});
      }
      return projected;
    }).finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
    pending.set(key, task);
    return task.promise;
  }

  return {get, load, invalidate, clear, isActive};
}
