/*
 * Cross-source VOD aggregation engine (0.9.4).
 *
 * The caller passes only already-authorized, ordinary enabled sources. This
 * module never fetches, discovers, authorizes, or persists sources; the only
 * I/O is the injected `search(source, options)` callback. Health observations
 * live in module memory for this page session only and are never written to
 * storage, cookies, URLs, or the network.
 */

import { mediaKindOf, normalizeExternalIds, yearOfValue } from './vod-library.js';

export const AGGREGATE_MAX_CONCURRENCY = 4;
export const AGGREGATE_MAX_HPP_CONCURRENCY = 2;
export const AGGREGATE_SOURCE_TIMEOUT_MS = 10_000;
export const AGGREGATE_TOTAL_TIMEOUT_MS = 30_000;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value, max = 240) => {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return text.length > max ? text.slice(0, max) : text;
};

function positiveMs(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function positiveInt(value, fallback) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 1 ? number : fallback;
}

function sourceKey(source) {
  return source.kind + ':' + source.id;
}

function sourcePriority(source) {
  const number = Number(source.priority);
  return Number.isFinite(number) ? number : 0;
}

function compactTitle(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function itemTitle(item) {
  return compactTitle(cleanText(item.name ?? item.title ?? item.videoName, 240));
}

function itemYear(item) {
  return yearOfValue(item.year ?? item.releaseDate ?? item.release_date);
}

function itemKind(item) {
  return mediaKindOf(item);
}

function externalIdentity(item) {
  const normalized = normalizeExternalIds(item);
  const tmdb = normalized.tmdbId && normalized.tmdbType
    ? normalized.tmdbType + ':' + normalized.tmdbId
    : '';
  const imdb = normalized.imdbId || '';
  const nested = isObject(item.externalIds)
    ? item.externalIds
    : (isObject(item.external_ids) ? item.external_ids : {});
  const extra = Object.create(null);
  for (const [rawKey, rawValue] of Object.entries(nested)) {
    const key = rawKey.toLowerCase();
    if (key === 'tmdbid' || key === 'tmdb_id' || key === 'imdbid' || key === 'imdb_id') continue;
    if (rawValue === null || rawValue === undefined) continue;
    if (typeof rawValue === 'object') continue;
    const value = cleanText(rawValue, 120);
    if (value) extra[key] = value;
  }
  return { tmdb, imdb, extra };
}

function hasExternalConflict(left, right) {
  if (left.tmdb && right.tmdb && left.tmdb !== right.tmdb) return true;
  if (left.imdb && right.imdb && left.imdb !== right.imdb) return true;
  for (const key of Object.keys(left.extra)) {
    if (right.extra[key] && right.extra[key] !== left.extra[key]) return true;
  }
  return false;
}

/*
 * Module-local, page-session-only source health. The map is intentionally not
 * mirrored to browser storage or any server endpoint.
 */
const healthBySource = new Map();
const MAX_HEALTH_ENTRIES = 256;

function healthFor(key) {
  return healthBySource.get(key) || null;
}

function rememberHealth(key) {
  const value = healthBySource.get(key);
  if (!value) return;
  healthBySource.delete(key);
  healthBySource.set(key, value);
  while (healthBySource.size > MAX_HEALTH_ENTRIES) {
    const oldest = healthBySource.keys().next().value;
    if (oldest === undefined) break;
    healthBySource.delete(oldest);
  }
}

function recordHealth(source, outcome, latencyMs) {
  const key = sourceKey(source);
  const current = healthBySource.get(key) || {
    attempts: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    totalSuccessLatencyMs: 0,
    lastLatencyMs: 0,
  };
  const latency = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
  current.attempts += 1;
  current.lastLatencyMs = latency;
  if (outcome === 'success') {
    current.successes += 1;
    current.consecutiveFailures = 0;
    current.totalSuccessLatencyMs += latency;
  } else {
    current.failures += 1;
    current.consecutiveFailures += 1;
  }
  healthBySource.set(key, current);
  rememberHealth(key);
}

export function resetAggregateHealth() {
  healthBySource.clear();
}

export function getAggregateHealth() {
  const out = {};
  for (const [key, value] of healthBySource) out[key] = { ...value };
  return out;
}

function healthTier(source) {
  const health = healthFor(sourceKey(source));
  if (!health) return 1;
  if (health.consecutiveFailures > 0) return 2;
  if (health.successes > 0) return 0;
  return 1;
}

function healthLatency(source) {
  const health = healthFor(sourceKey(source));
  if (!health || !health.successes) return Number.POSITIVE_INFINITY;
  return health.totalSuccessLatencyMs / health.successes;
}

function compareSources(left, right) {
  const priority = sourcePriority(right.source) - sourcePriority(left.source);
  if (priority !== 0) return priority;
  const tier = healthTier(left.source) - healthTier(right.source);
  if (tier !== 0) return tier;
  const leftHealth = healthFor(sourceKey(left.source));
  const rightHealth = healthFor(sourceKey(right.source));
  if (leftHealth && rightHealth && leftHealth.consecutiveFailures !== rightHealth.consecutiveFailures) {
    return leftHealth.consecutiveFailures - rightHealth.consecutiveFailures;
  }
  const leftLatency = healthLatency(left.source);
  const rightLatency = healthLatency(right.source);
  if (leftLatency !== rightLatency) return leftLatency < rightLatency ? -1 : 1;
  return left.inputIndex - right.inputIndex;
}

function normalizedSources(rawSources) {
  if (!Array.isArray(rawSources)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawSources) {
    if (!isObject(raw)) continue;
    const kind = raw.kind;
    if (kind !== 'vod' && kind !== 'hpp') continue;
    const id = cleanText(raw.id, 240);
    if (!id) continue;
    if (raw.enabled === false || raw.authorized === false || raw.private === true || raw.privateEnabled === true) continue;
    const key = kind + ':' + id;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
}

function sameMetadata(left, right) {
  if (!left.title || !right.title || left.title !== right.title) return false;
  if (!left.year || !right.year || left.year !== right.year) return false;
  if (!left.kind || !right.kind || left.kind !== right.kind) return false;
  return true;
}

function extToken(groupItems) {
  const tokens = new Set();
  for (const entry of groupItems) {
    const ext = externalIdentity(entry.item);
    if (ext.tmdb) tokens.add('tmdb:' + ext.tmdb);
    if (ext.imdb) tokens.add('imdb:' + ext.imdb);
    for (const key of Object.keys(ext.extra).sort()) {
      tokens.add('x:' + key + ':' + ext.extra[key]);
    }
  }
  return [...tokens].sort().join(',');
}

function keyPart(value, max = 180) {
  return encodeURIComponent(cleanText(value, max).replace(/[\uD800-\uDFFF]/gu,'�'));
}

export function groupSuccessfulResults(orderedRecords) {
  const groups = [];
  const buckets = new Map();
  for (const record of orderedRecords) {
    if (record.status !== 'success') continue;
    const currentSourceKey = sourceKey(record.source);
    for (let index = 0; index < record.items.length; index += 1) {
      const item = record.items[index];
      const meta = {
        title: itemTitle(item),
        year: itemYear(item),
        kind: itemKind(item),
      };
      const ext = externalIdentity(item);
      let target = null;
      const bucketKey=JSON.stringify([meta.title,meta.year,meta.kind]);
      const bucket=buckets.get(bucketKey)||[];
      if (meta.title && meta.year && meta.kind) {
        target = bucket.find((group) => group.items.every((entry) => {
          if (sourceKey(entry.source) === currentSourceKey) return false;
          if (!sameMetadata(group.meta, meta)) return false;
          return !hasExternalConflict(externalIdentity(entry.item), ext);
        })) || null;
      }
      if (!target) {
        target = { meta, items: [], sourceKey: currentSourceKey, rootItemId: cleanText(item.id, 240) || '#' + index };
        groups.push(target);
        bucket.push(target);
        buckets.set(bucketKey,bucket);
      }
      target.items.push({ source: record.source, item });
    }
  }

  const baseFor = (group) => {
    const { meta } = group;
    if (meta.title && meta.year && meta.kind) {
      return meta.title.slice(0, 120) + '|' + meta.year + '|' + meta.kind;
    }
    return 'item|' + keyPart(group.sourceKey, 180) + '|' + keyPart(group.rootItemId, 180);
  };
  const baseCounts = new Map();
  for (const group of groups) {
    const base = baseFor(group);
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  const used = new Set();
  return groups.map((group) => {
    const base = baseFor(group);
    // A unique title/year/type group keeps the simplest stable key even when
    // a later source adds an external id. Conflicts and same-source duplicates
    // receive deterministic discriminators so keys remain unique.
    let key = base;
    if ((baseCounts.get(base) || 0) > 1) {
      const ext = extToken(group.items);
      if (ext) key = base + '|' + cleanText(ext, 220);
    }
    if (used.has(key)) {
      const root = keyPart(group.sourceKey, 180) + ':' + keyPart(group.rootItemId, 180);
      let attempt = 1;
      let candidate = key + '|root:' + root;
      while (used.has(candidate)) {
        attempt += 1;
        candidate = key + '|root:' + root + ':' + attempt;
      }
      key = candidate;
    }
    used.add(key);
    return {
      key,
      items: group.items.map((entry) => ({ source: entry.source, item: entry.item })),
    };
  });
}

function asBoolean(value) {
  return value === true;
}

export function startAggregate(options = {}) {
  const opts = isObject(options) ? options : {};
  const { query = '', page = 1, search, onUpdate, signal } = opts;
  if (typeof search !== 'function') throw new TypeError('startAggregate requires a search function');

  const maxConcurrency = Math.min(
    AGGREGATE_MAX_CONCURRENCY,
    positiveInt(opts.maxConcurrency ?? opts.concurrency, AGGREGATE_MAX_CONCURRENCY),
  );
  const maxHppConcurrency = Math.min(
    AGGREGATE_MAX_HPP_CONCURRENCY,
    maxConcurrency,
    positiveInt(opts.maxHppConcurrency ?? opts.maxHpp ?? opts.hppConcurrency, AGGREGATE_MAX_HPP_CONCURRENCY),
  );
  const sourceTimeoutMs = positiveMs(
    opts.sourceTimeoutMs ?? opts.perSourceTimeoutMs ?? opts.sourceTimeout ?? opts.timeoutMs,
    AGGREGATE_SOURCE_TIMEOUT_MS,
  );
  const totalTimeoutMs = positiveMs(
    opts.totalTimeoutMs ?? opts.overallTimeoutMs ?? opts.totalTimeout,
    AGGREGATE_TOTAL_TIMEOUT_MS,
  );
  const update = typeof onUpdate === 'function' ? onUpdate : () => {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  const authorized = normalizedSources(opts.sources);
  let records = authorized.map((source, inputIndex) => ({
    source,
    inputIndex,
    status: 'queued',
    latencyMs: 0,
    more: false,
    items: [],
    controller: null,
    timer: null,
    startedAt: 0,
  }));
  records.sort(compareSources);
  records.forEach((record, index) => { record.rank = index; });

  const total = records.length;
  let finished = 0;
  let done = false;
  let cancelled = false;
  let activeTotal = 0;
  let activeHpp = 0;
  let pumping = false;
  let pumpAgain = false;
  let totalTimer = null;
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });

  let groups=null;
  function snapshot() {
    const results = records.map((record) => ({
      source: record.source,
      status: record.status,
      latencyMs: Math.max(0, Math.round(record.latencyMs)),
      more: record.more === true,
    }));
    return {
      groups: groups ??= groupSuccessfulResults(records),
      results,
      finished,
      total,
      done,
      cancelled,
    };
  }

  function emit() {
    const value = snapshot();
    try { update(value); } catch { /* UI callbacks must not break the aggregation lifecycle. */ }
    return value;
  }

  function removeParentAbort() {
    if (signal && typeof signal.removeEventListener === 'function' && onParentAbort) {
      try { signal.removeEventListener('abort', onParentAbort); } catch { /* ignore */ }
    }
  }

  function finish() {
    if (done) return;
    done = true;
    if (totalTimer !== null) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
    for (const record of records) {
      if (record.timer !== null) {
        clearTimeout(record.timer);
        record.timer = null;
      }
      if (record.controller && !record.controller.signal.aborted) {
        try { record.controller.abort(); } catch { /* ignore */ }
      }
      record.controller = null;
    }
    removeParentAbort();
    finished = total;
    resolveDone(emit());
  }

  function elapsed(record) {
    return record.startedAt ? Math.max(0, now() - record.startedAt) : 0;
  }

  function settleRecord(record, status, payload) {
    if (done || record.status !== 'running') return false;
    if (record.timer !== null) {
      clearTimeout(record.timer);
      record.timer = null;
    }
    record.controller = null;
    activeTotal -= 1;
    if (record.source.kind === 'hpp') activeHpp -= 1;
    record.status = status;
    record.latencyMs = elapsed(record);
    record.more = status === 'success' && asBoolean(payload?.more);
    if (status === 'success') {
      groups=null;
      record.items = Array.isArray(payload.list) ? payload.list.filter((item) => isObject(item)) : [];
      recordHealth(record.source, 'success', record.latencyMs);
    } else if (status === 'error' || status === 'timeout') {
      record.items = [];
      recordHealth(record.source, 'failure', record.latencyMs);
    } else {
      record.items = [];
    }
    finished += 1;
    if (finished >= total) {
      finish();
    } else {
      emit();
      if (!done) pump();
    }
    return true;
  }

  function launch(record) {
    record.status = 'running';
    record.startedAt = now();
    record.latencyMs = 0;
    record.more = false;
    record.items = [];
    activeTotal += 1;
    if (record.source.kind === 'hpp') activeHpp += 1;
    const controller = new AbortController();
    record.controller = controller;
    record.timer = setTimeout(() => {
      record.timer = null;
      if (done || record.status !== 'running') return;
      if (controller && !controller.signal.aborted) {
        try { controller.abort(); } catch { /* ignore */ }
      }
      settleRecord(record, 'timeout', null);
    }, sourceTimeoutMs);
  }

  function invoke(record) {
    if (done || record.status !== 'running' || !record.controller) return;
    let result;
    try {
      result = search(record.source, { query, page, signal: record.controller.signal });
    } catch {
      settleRecord(record, 'error', null);
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        if (done || record.status !== 'running') return;
        if (!isObject(value) || !Array.isArray(value.list)) {
          settleRecord(record, 'error', null);
          return;
        }
        settleRecord(record, 'success', value);
      },
      () => {
        if (done || record.status !== 'running') return;
        settleRecord(record, 'error', null);
      },
    );
  }

  function nextRecord() {
    for (const record of records) {
      if (record.status !== 'queued') continue;
      if (record.source.kind === 'hpp' && activeHpp >= maxHppConcurrency) continue;
      return record;
    }
    return null;
  }

  function pump() {
    if (done) return;
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        const started = [];
        while (!done && activeTotal < maxConcurrency) {
          const record = nextRecord();
          if (!record) break;
          launch(record);
          started.push(record);
        }
        if (done) break;
        if (started.length) emit();
        for (const record of started) {
          if (done) break;
          if (record.status !== 'running') continue;
          invoke(record);
        }
      } while (!done && (pumpAgain || (activeTotal < maxConcurrency && nextRecord() !== null)));
    } finally {
      pumping = false;
    }
  }

  function cancel() {
    if (done) return;
    cancelled = true;
    done = true;
    if (totalTimer !== null) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
    for (const record of records) {
      if (record.timer !== null) {
        clearTimeout(record.timer);
        record.timer = null;
      }
      if (record.status === 'queued' || record.status === 'running') {
        if (record.status === 'running') record.latencyMs = elapsed(record);
        else record.latencyMs = 0;
        record.status = 'cancelled';
        record.more = false;
        record.items = [];
      }
      if (record.controller && !record.controller.signal.aborted) {
        try { record.controller.abort(); } catch { /* ignore */ }
      }
      record.controller = null;
    }
    activeTotal = 0;
    activeHpp = 0;
    removeParentAbort();
    finished = total;
    resolveDone(emit());
  }

  function onParentAbort() {
    cancel();
  }

  const alreadyAborted = Boolean(signal && signal.aborted === true);
  if (signal && typeof signal.addEventListener === 'function' && !alreadyAborted) {
    try { signal.addEventListener('abort', onParentAbort, { once: true }); } catch { signal.addEventListener('abort', onParentAbort); }
  }

  if (alreadyAborted) {
    // Preserve a deterministic queued -> cancelled transition for an already
    // aborted parent signal without invoking any search callback.
    emit();
    cancel();
  } else if (total === 0) {
    finish();
  } else {
    emit();
    if (!done) {
      totalTimer = setTimeout(() => {
        totalTimer = null;
        if (done) return;
        done = true;
        for (const record of records) {
          if (record.timer !== null) {
            clearTimeout(record.timer);
            record.timer = null;
          }
          if (record.status === 'queued' || record.status === 'running') {
            const wasRunning = record.status === 'running';
            if (wasRunning) record.latencyMs = elapsed(record);
            else record.latencyMs = 0;
            record.status = 'timeout';
            record.more = false;
            record.items = [];
            if (wasRunning) recordHealth(record.source, 'failure', record.latencyMs);
          }
          if (record.controller && !record.controller.signal.aborted) {
            try { record.controller.abort(); } catch { /* ignore */ }
          }
          record.controller = null;
        }
        activeTotal = 0;
        activeHpp = 0;
        removeParentAbort();
        finished = total;
        resolveDone(emit());
      }, totalTimeoutMs);
      if (!done) pump();
    }
  }

  return {
    cancel,
    done: donePromise,
  };
}
