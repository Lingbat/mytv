// Experimental, opt-in byte-prefix cache. No player, resolver, or lease is created here.
export function createAudioPreloader(options = {}) {
  const limit = Math.max(1, Math.min(1024 * 1024, Math.floor(options.maxBytes || 128 * 1024)));
  const ttl = Math.max(1, Math.min(300000, Math.floor(options.ttlMs || 30000)));
  const fetcher = options.fetch || globalThis.fetch.bind(globalThis);
  const now = options.now || Date.now;
  const connection = options.connection || (typeof navigator !== 'undefined' && navigator.connection);
  let entry = null;
  let controller = null;
  let generation = 0;
  let timer = null;

  function clear() {
    generation++;
    if (controller) controller.abort();
    controller = null;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    entry = null;
  }

  // Caller supplies an already resolved URL. Radio may only target the selected station.
  async function preload({ kind, id, url, currentStationId, expiresAt } = {}) {
    clear();
    if (!id || !url || !['music', 'radio'].includes(kind)) return null;
    let target;
    try {
      const base = options.origin || globalThis.location.origin;
      target = new URL(url, base);
      if (target.origin !== new URL(base).origin || !target.pathname.startsWith('/p/')) return null;
    } catch { return null; }
    if (kind === 'radio' && id !== currentStationId) return null;
    if (connection && (connection.saveData || /^(slow-2g|2g|3g)$/.test(connection.effectiveType || ''))) return null;
    const expiry = Math.min(now() + ttl, Number.isFinite(expiresAt) ? expiresAt : Infinity);
    if (expiry <= now()) return null;
    const run = generation;
    const abort = new AbortController();
    controller = abort;
    // Expiry also stops an in-flight request, not just an already cached result.
    timer = setTimeout(clear, Math.max(1, expiry - now()));
    let success = false;
    try {
      const response = await fetcher(target.href, { redirect: 'error', headers: { Range: `bytes=0-${limit - 1}` }, signal: abort.signal });
      if (run !== generation || response.status !== 206 || !response.body) {
        if (response.body) await response.body.cancel().catch(() => {});
        return null;
      }
      const range = /^bytes 0-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') || '');
      if (!range || !Number.isSafeInteger(Number(range[1])) || Number(range[1]) >= limit ||
        (range[2] !== '*' && (!Number.isSafeInteger(Number(range[2])) || Number(range[2]) <= Number(range[1])))) {
        await response.body.cancel().catch(() => {});
        return null;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) return null;
          chunks.push(value);
        }
      } finally {
        if (size > limit || run !== generation) await reader.cancel().catch(() => {});
      }
      if (run !== generation || now() >= expiry || size !== Number(range[1]) + 1) return null;
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      entry = { kind, id, bytes, expiresAt: expiry, complete: range[2] !== '*' && size === Number(range[2]), contentType: response.headers.get('content-type') || '' };
      success = true;
      return { ...entry, bytes: bytes.slice() };
    } catch (error) {
      if (abort.signal.aborted) return null;
      throw error;
    } finally {
      if (controller === abort) controller = null;
      if (!success && run === generation) clear();
    }
  }
  function take(kind, id) {
    if (!entry || entry.kind !== kind || entry.id !== id || now() >= entry.expiresAt) { clear(); return null; }
    const result = entry;
    clear();
    return result;
  }
  return { preload, take, clear };
}
