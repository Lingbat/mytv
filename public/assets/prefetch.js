/* ==========================================================================
 * MyTV 2.4 · 点播“下一集”真实分片预取
 *
 * 这里是不依赖 window/document 的纯逻辑，可同时在浏览器 ES module 与
 * Node (Vitest) 中直接 import：
 *   - HLS 清单解析（master / media）、相对 URL 解析、分片与字节范围；
 *   - 缓存与 HLS.js loader（命中走内存缓存，未命中回退到 hls.js 自带
 *     的 XHR loader，不影响重试/超时/错误语义）；
 *   - prefetchNextEpisode：复用当前租约申请下一集 top grant，经同源 Proxy
 *     取 master → 选定 variant → media playlist → 初始化分片/密钥/前 N 个
 *     媒体分片。任何一步失败都只返回 {ok:false}，由调用方无感回退。
 *
 * 安全约束（与 Worker 端一致）：
 *   - 只使用 /api/play 签发的同源 /p/... 地址；不直接访问上游 URL；
 *   - 预取必须传入调用方当前持有的 leaseId，返回不同租约视为失败并释放；
 *   - 不主动释放“同一租约”——它是当前正在播放的租约（proxy 只校验
 *     session + lease + expiry，不绑定 line，已有 token 继续可用）。
 * ========================================================================== */

import { videoPreloadMode } from './hls-policy.js';

const DEFAULT_BASE = 'https://mytv.invalid/';
const textDecoder = new TextDecoder('utf-8');

/** 临近结尾多少秒开始预取（与原 fetchDetail 预热阈值一致）。 */
export const PREFETCH_TRIGGER_SECONDS = 30;
/** 预取多少个百分点媒体分片（不含 init/key/playlist）。 */
export const PREFETCH_MAX_SEGMENTS = 2;
/** 一次预取读取的全部字节上限（playlist + init + key + 分片）。 */
export const PREFETCH_MAX_BYTES = 6 * 1024 * 1024;
/** 一次预取的墙钟上限；到点中止并走正常网络路径。 */
export const PREFETCH_MAX_MILLIS = 8000;
/** Stop after warming about ten seconds of media, subject to the two-segment cap. */
export const PREFETCH_TARGET_SECONDS = 10;
/** Require this much continuous stable playback before scheduling a prefetch. */
export const PREFETCH_STABLE_MILLIS = 8000;
const SMOOTH_STABLE_MILLIS = 5000;
/** 单个 playlist 的读取上限（Worker 允许的最大值为 2MB）。 */
export const PREFETCH_PLAYLIST_BYTES = 1024 * 1024;
/**
 * 预取结果的“新鲜度”上限。Worker 的 lease 空闲 TTL 是 120s（每次有效
 * proxy 请求都会续期），这里保守取 90s；过期后调用方丢弃并回退正常流程。
 */
export const PREFETCH_TTL_MS = 90 * 1000;

/* --------------------------- URL / playlist parsing --------------------------- */

/** Resolve a playlist URI against its base; returns '' for unusable input. */
export function resolveUrl(uri, base) {
  if (typeof uri !== 'string') return '';
  const raw = uri.trim();
  if (!raw) return '';
  try {
    return new URL(raw, base || DEFAULT_BASE).href;
  } catch {
    return '';
  }
}

/** Parse an attribute-list (`NAME="value",OTHER=1`) into an upper-cased map. */
export function parseAttributeList(value) {
  const source = String(value || '');
  const out = {};
  let index = 0;
  while (index < source.length) {
    while (index < source.length && (source[index] === ',' || /\s/.test(source[index]))) index++;
    const eq = source.indexOf('=', index);
    if (eq < 0) break;
    const key = source.slice(index, eq).trim().toUpperCase();
    if (!key) break;
    index = eq + 1;
    let val = '';
    if (source[index] === '"') {
      index++;
      const end = source.indexOf('"', index);
      if (end < 0) {
        val = source.slice(index);
        index = source.length;
      } else {
        val = source.slice(index, end);
        index = end + 1;
      }
    } else {
      let next = index;
      while (next < source.length && source[next] !== ',') next++;
      val = source.slice(index, next).trim();
      index = next;
    }
    out[key] = val;
    while (index < source.length && source[index] !== ',') index++;
  }
  return out;
}

function numAttr(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function resolution(value) {
  const match = /^(\d+)\s*x\s*(\d+)$/i.exec(String(value || '').trim());
  if (!match) return { width: 0, height: 0 };
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** `/^\uFEFF?\s*#EXTM3U/` — cheap, bounded check before trusting a playlist. */
export function looksLikePlaylist(value) {
  return /^\uFEFF?\s*#EXTM3U/.test(String(value || '').slice(0, 64));
}

/**
 * Parse an HLS master playlist. Only video variants declared with
 * `#EXT-X-STREAM-INF` are returned; audio/subtitle renditions are left to
 * hls.js (a cache miss simply falls back to the normal network loader).
 */
export function parseMasterPlaylist(text, baseUrl) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next) continue;
      if (next.startsWith('#')) {
        if (next.startsWith('#EXT-X-STREAM-INF:')) break;
        continue;
      }
      uri = next;
      i = j;
      break;
    }
    const url = resolveUrl(uri, baseUrl);
    if (!url) continue;
    const { width, height } = resolution(attrs.RESOLUTION);
    variants.push({
      url,
      bandwidth: numAttr(attrs.BANDWIDTH),
      averageBandwidth: numAttr(attrs['AVERAGE-BANDWIDTH']),
      width,
      height,
      frameRate: numAttr(attrs['FRAME-RATE']),
      codecs: attrs.CODECS || '',
      name: attrs.NAME || '',
    });
  }
  return { variants };
}

/**
 * Parse an HLS media playlist. Handles EXTINF, EXT-X-MAP, EXT-X-KEY,
 * EXT-X-BYTERANGE and EXT-X-ENDLIST; relative URIs resolve against baseUrl.
 * Range offsets are start-inclusive / end-exclusive, matching hls.js' loader
 * context and XhrLoader's `Range: bytes=start-(end-1)` header.
 */
export function parseMediaPlaylist(text, baseUrl) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const segments = [];
  const maps = [];
  const keys = [];
  let isMaster = false;
  let endList = false;
  let targetDuration = 0;
  let mediaSequence = 0;
  let playlistType = '';
  let timelineKnown = true;
  let encrypted = false;
  let currentEncrypted = false;
  let malformed = false;
  let gapNext = false;
  let duration = null;
  let range = null;
  let lastRangeEnd = 0;
  let currentMap = null;
  let currentKeys = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      isMaster = true;
      continue;
    }
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const rawValue = line.slice('#EXTINF:'.length).split(',')[0].trim();
      const value = rawValue ? Number(rawValue) : NaN;
      if (Number.isFinite(value) && value > 0) {
        duration = value;
      } else {
        duration = null;
        timelineKnown = false;
      }
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const parsed = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastRangeEnd);
      if (parsed) range = { rangeStart: parsed.offset, rangeEnd: parsed.offset + parsed.length };
      else { range = null; malformed = true; }
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      const url = resolveUrl(attrs.URI, baseUrl);
      if (url) {
        let rangeStart;
        let rangeEnd;
        if (attrs.BYTERANGE) {
          const parsed = parseByteRange(attrs.BYTERANGE, 0);
          if (parsed) {
            rangeStart = parsed.offset;
            rangeEnd = parsed.offset + parsed.length;
          } else {
            malformed = true;
          }
        }
        currentMap = { url, rangeStart, rangeEnd };
        maps.push(currentMap);
      } else {
        currentMap = null;
        malformed = true;
      }
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      const method = String(attrs.METHOD || '').toUpperCase();
      if (method === 'NONE') {
        currentKeys = [];
        currentEncrypted = false;
      } else {
        encrypted = true;
        currentEncrypted = true;
        if (attrs.URI) {
          const url = resolveUrl(attrs.URI, baseUrl);
          if (url) {
            const key = { url, method: method || 'AES-128', iv: attrs.IV || '', rangeStart: 0, rangeEnd: 0 };
            keys.push(key);
            // A later EXT-X-KEY replaces the active key for following segments.
            currentKeys = [key];
          } else {
            currentKeys = [];
            malformed = true;
          }
        } else {
          currentKeys = [];
          malformed = true;
        }
      }
      continue;
    }
    if (line.startsWith('#EXT-X-GAP')) {
      gapNext = true;
      continue;
    }
    if (line.startsWith('#EXT-X-SKIP:')) {
      timelineKnown = false;
      continue;
    }
    if (line.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = numAttr(line.slice('#EXT-X-TARGETDURATION:'.length));
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = numAttr(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length));
      continue;
    }
    if (line.startsWith('#')) continue;
    if (isMaster) continue;
    if (duration === null) {
      timelineKnown = false;
      range = null;
      gapNext = false;
      continue;
    }
    const url = resolveUrl(line, baseUrl);
    if (!url) {
      duration = null;
      range = null;
      gapNext = false;
      timelineKnown = false;
      malformed = true;
      continue;
    }
    segments.push({
      url,
      duration: Number.isFinite(duration) ? duration : 0,
      rangeStart: range ? range.rangeStart : undefined,
      rangeEnd: range ? range.rangeEnd : undefined,
      map: currentMap,
      keys: currentKeys.slice(),
      encrypted: currentEncrypted,
      gap: gapNext,
      sequence: mediaSequence + segments.length,
    });
    if (range) lastRangeEnd = range.rangeEnd;
    duration = null;
    range = null;
    gapNext = false;
  }
  if (duration !== null || gapNext) timelineKnown = false;
  return {
    isMaster,
    endList,
    targetDuration,
    mediaSequence,
    playlistType,
    timelineKnown,
    encrypted,
    malformed,
    segments,
    maps,
    keys,
  };
}

/** Parse `length[@offset]`; a missing offset continues from lastEnd. */
export function parseByteRange(value, lastEnd = 0) {
  const match = /^(\d+)(?:@(\d+))?$/.exec(String(value || '').trim());
  if (!match) return null;
  const length = Number(match[1]);
  if (!(length > 0)) return null;
  const offset = match[2] !== undefined ? Number(match[2]) : Number(lastEnd) || 0;
  return { length, offset };
}

/** Only same-origin, credential-free `/p/` proxy URLs may be fetched or cached. */
export function isAllowedProxyUrl(url, baseUrl) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const base = new URL(baseUrl || DEFAULT_BASE);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') return false;
    const parsed = new URL(url, base);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.origin === base.origin &&
      !parsed.username && !parsed.password &&
      parsed.pathname.startsWith('/p/') &&
      !/%(?:2e|2f|5c)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** Detect HTML/JSON error documents that servers sometimes return with HTTP 200. */
function looksLikeErrorDocument(contentType, bytes) {
  const type = String(contentType || '');
  if (/^\s*(?:text\/html|application\/xhtml\+xml|application\/json|application\/problem\+json)\b/i.test(type)) {
    return true;
  }
  if (!bytes || !bytes.byteLength) return false;
  const sample = decodeText(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (/^<\?xml\b/.test(sample)) return /<html\b/.test(sample);
  return /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<title\b|<h1\b|<!--)/.test(sample);
}

/** Whether a playlist declares a non-NONE media or session key. */
function declaresEncryptedKey(text) {
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('#EXT-X-KEY:') && !line.startsWith('#EXT-X-SESSION-KEY:')) continue;
    const attrs = parseAttributeList(line.slice(line.indexOf(':') + 1));
    if (String(attrs.METHOD || '').toUpperCase() !== 'NONE') return true;
  }
  return false;
}

function roundSeconds(value) {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * Pick which variant to warm. The cheapest variant keeps the prefetched byte
 * budget small and is the most likely to finish within the time cap; switching
 * pins hls.js' startLevel to this exact variant (by URL match) so its media
 * playlist and first segments are the ones we cached. ABR takes over after
 * the first fragment as usual.
 */
export function chooseVariant(variants) {
  let best = null;
  let bestScore = Infinity;
  for (const variant of Array.isArray(variants) ? variants : []) {
    if (!variant || typeof variant.url !== 'string' || !variant.url) continue;
    const average = Number(variant.averageBandwidth) > 0 ? Number(variant.averageBandwidth) : 0;
    const bandwidth = Number(variant.bandwidth) > 0 ? Number(variant.bandwidth) : average;
    const score = bandwidth > 0 ? bandwidth : Infinity;
    if (!best || score < bestScore) {
      best = variant;
      bestScore = score;
    }
  }
  return best;
}

/** Find the hls.js level index whose URL equals the prefetched media URL. */
export function findLevelIndex(levels, targetUrl, baseUrl) {
  const target = resolveUrl(targetUrl, baseUrl);
  if (!target) return -1;
  const list = Array.isArray(levels) ? levels : [];
  for (let i = 0; i < list.length; i++) {
    const level = list[i];
    if (!level) continue;
    const urls = [];
    if (typeof level.uri === 'string') urls.push(level.uri);
    if (Array.isArray(level.url)) urls.push(...level.url);
    for (const candidate of urls) {
      if (typeof candidate === 'string' && resolveUrl(candidate, baseUrl) === target) return i;
    }
  }
  return -1;
}

/* --------------------------------- decisions -------------------------------- */

/**
 * Pure trigger predicate for the ontimeupdate hook. Only start when the
 * current episode is actually playing and there is a next episode, and never
 * for stopAtEnd / saveData / last episode / a paused or near-ended state.
 */
export function shouldPrefetchNext(state = {}) {
  const { episodeIndex, episodeCount, remaining, paused, stopAtEnd, saveData } = state;
  if (!Number.isInteger(episodeIndex) || episodeIndex < 0) return false;
  if (!Number.isInteger(episodeCount) || episodeIndex + 1 >= episodeCount) return false;
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > PREFETCH_TRIGGER_SECONDS) return false;
  if (paused === true || stopAtEnd === true || saveData === true) return false;
  return true;
}

/** Return the forward portion of the TimeRange containing currentTime. */
export function forwardBufferedSeconds(ranges, currentTime) {
  if (!Number.isFinite(currentTime) || !ranges || !Number.isInteger(ranges.length)) return 0;
  for (let i = 0; i < ranges.length; i++) {
    let start;
    let end;
    try {
      start = Number(ranges.start(i));
      end = Number(ranges.end(i));
    } catch {
      continue;
    }
    if (Number.isFinite(start) && Number.isFinite(end) && start <= currentTime && currentTime < end) {
      return end - currentTime;
    }
  }
  return 0;
}

/** Additional playback-health gates shared by the UI scheduler and unit tests. */
export function canSchedulePrefetch(state = {}) {
  const { bufferAheadSeconds, stableForMs, visible, paused, seeking, waiting, saveData } = state;
  const { enabled, stableMillis } = nextEpisodePrefetchPolicy(state);
  return enabled && Number.isFinite(bufferAheadSeconds) && bufferAheadSeconds >= PREFETCH_TARGET_SECONDS &&
    Number.isFinite(stableForMs) && stableForMs >= stableMillis &&
    visible === true && paused !== true && seeking !== true && waiting !== true && saveData !== true;
}

export function nextEpisodePrefetchPolicy({ preloadMode, connection = globalThis.navigator?.connection, live = false } = {}) {
  const mode = videoPreloadMode(preloadMode);
  const enabled = !live && mode !== 'save-data' && !connection?.saveData &&
    !['slow-2g', '2g'].includes(connection?.effectiveType);
  const constrained = connection?.effectiveType === '3g' || connection?.type === 'cellular';
  return {
    enabled,
    stableMillis: mode === 'smooth' && !constrained ? SMOOTH_STABLE_MILLIS : PREFETCH_STABLE_MILLIS,
    maxSegments: constrained ? 1 : PREFETCH_MAX_SEGMENTS,
    maxBytes: constrained ? 2 * 1024 * 1024 : PREFETCH_MAX_BYTES,
    maxMillis: constrained ? 4000 : PREFETCH_MAX_MILLIS,
  };
}

function cappedLimit(value, cap, min = 1) {
  return Number.isFinite(value) ? Math.max(min, Math.min(Math.floor(value), cap)) : cap;
}

/** Pick no more than maxSegments, stopping once the selected media spans targetSeconds. */
export function selectPrefetchSegments(segments, maxSegments = PREFETCH_MAX_SEGMENTS, targetSeconds = PREFETCH_TARGET_SECONDS) {
  const limit = Math.max(0, Math.min(PREFETCH_MAX_SEGMENTS,
    Number.isFinite(maxSegments) ? Math.floor(maxSegments) : PREFETCH_MAX_SEGMENTS));
  const target = Number.isFinite(targetSeconds) && targetSeconds > 0 ? targetSeconds : PREFETCH_TARGET_SECONDS;
  const selected = [];
  let duration = 0;
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (selected.length >= limit) break;
    selected.push(segment);
    const value = Number(segment?.duration);
    if (Number.isFinite(value) && value > 0) duration += value;
    if (duration >= target) break;
  }
  return selected;
}

/* ---------------------------------- cache ---------------------------------- */

/** Stable cache key: absolute URL plus optional inclusive/exclusive byte range. */
export function prefetchCacheKey(url, rangeStart, rangeEnd, base) {
  const absolute = resolveUrl(url, base);
  if (!absolute) return '';
  const start = Number(rangeStart) || 0;
  const end = Number(rangeEnd) || 0;
  return end > start ? absolute + '|bytes=' + start + '-' + end : absolute;
}

/** In-memory cache of prefetched playlists/segments for exactly one episode. */
export class PrefetchCache {
  constructor() {
    this.entries = new Map();
    this.bytes = 0;
    this.hitCount = 0;
    this.missCount = 0;
    this.cleared = false;
  }

  get size() {
    return this.entries.size;
  }

  get(url, rangeStart, rangeEnd, base) {
    return this.getByKey(prefetchCacheKey(url, rangeStart, rangeEnd, base));
  }

  getByKey(key) {
    if (!key) return null;
    return this.entries.get(key) || null;
  }

  has(key) {
    return this.entries.has(key);
  }

  keys() {
    return [...this.entries.keys()];
  }

  set(key, entry) {
    if (!key || !entry || this.cleared) return false;
    const previous = this.entries.get(key);
    if (previous) this.bytes -= previous.byteLength || 0;
    this.entries.set(key, entry);
    this.bytes += entry.byteLength || 0;
    return true;
  }

  delete(key) {
    const previous = this.entries.get(key);
    if (!previous) return false;
    this.entries.delete(key);
    this.bytes -= previous.byteLength || 0;
    return true;
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
    this.cleared = true;
  }
}

/** Usable = ready for this exact next episode, same lease, not expired. */
export function isPrefetchUsable(prefetch, { episode, leaseId, now = Date.now() } = {}) {
  return Boolean(
    prefetch && prefetch.ok === true && prefetch.cache && prefetch.cache.size > 0 &&
    prefetch.episode === episode && prefetch.leaseId === leaseId &&
    Number.isFinite(prefetch.expiresAt) && prefetch.expiresAt > now + 1000,
  );
}

/* ------------------------------- HLS.js loader ------------------------------ */

function copyBytes(data) {
  if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return data.slice(0);
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  }
  return data;
}

/**
 * Build a loader class for hls.js' config.loader / pLoader / fLoader.
 * Cache hits are delivered asynchronously (like XHR) via onSuccess with a
 * full LoaderStats object and a fresh ArrayBuffer copy (hls.js may transfer
 * the buffer to its demux worker). Any miss, range mismatch, ABR/invalid
 * URL, or cleared cache defers to the original hls.js loader completely.
 * With `strict: true`, cached init/key entries, ranged segments and encrypted
 * segments are also skipped to the default loader.
 */
export function createCacheLoader(Hls, cache, options = {}) {
  const DefaultLoader = options.DefaultLoader || Hls?.DefaultConfig?.loader;
  if (typeof DefaultLoader !== 'function') throw new Error('hls.js default loader unavailable');
  const baseUrl = options.baseUrl || '';
  const defer = options.defer !== false;
  const strict = options.strict === true;
  return class PrefetchCacheLoader extends DefaultLoader {
    constructor(config) {
      super(config);
      this._prefetchTimer = null;
    }

    load(context, config, callbacks) {
      const key = prefetchCacheKey(context?.url, context?.rangeStart, context?.rangeEnd, baseUrl);
      const entry = cache && key ? cache.getByKey(key) : null;
      const unsafeStrictEntry = strict && entry && (
        entry.kind === 'init' || entry.kind === 'key' ||
        entry.encrypted === true || entry.ranged === true ||
        /\|bytes=\d+-\d+$/.test(key)
      );
      if (!entry || unsafeStrictEntry) {
        if (cache) cache.missCount = (cache.missCount || 0) + 1;
        return super.load(context, config, callbacks);
      }
      cache.hitCount = (cache.hitCount || 0) + 1;
      const stats = this.stats;
      this.context = context;
      this.config = config;
      this.callbacks = callbacks;
      const perf = typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
      const loadMs = Number.isFinite(entry.loadMs) && entry.loadMs > 0 ? Math.max(1, entry.loadMs) : 1;
      const start = perf - loadMs;
      stats.loading.start = start;
      stats.loading.first = start + Math.min(loadMs, 1);
      stats.loading.end = perf;
      stats.parsing.start = perf;
      stats.parsing.end = perf;
      stats.loaded = entry.byteLength || 0;
      stats.total = entry.byteLength || 0;
      stats.aborted = false;
      stats.chunkCount = 1;
      stats.bwEstimate = 0;
      const response = {
        url: entry.responseUrl || entry.url || context.url,
        data: entry.kind === 'playlist' ? entry.data : copyBytes(entry.data),
      };
      const deliver = () => {
        this._prefetchTimer = null;
        if (!this.callbacks || stats.aborted) return;
        callbacks.onSuccess(response, stats, context, null);
      };
      if (defer) this._prefetchTimer = setTimeout(deliver, 0);
      else deliver();
    }

    abort() {
      if (this._prefetchTimer !== null) {
        clearTimeout(this._prefetchTimer);
        this._prefetchTimer = null;
      }
      super.abort();
    }

    destroy() {
      if (this._prefetchTimer !== null) {
        clearTimeout(this._prefetchTimer);
        this._prefetchTimer = null;
      }
      super.destroy();
    }
  };
}

/** The complete loader config hls.js needs for playlists, fragments and keys. */
export function createPrefetchLoaders(Hls, cache, options = {}) {
  const Loader = createCacheLoader(Hls, cache, options);
  return { loader: Loader, pLoader: Loader, fLoader: Loader };
}

/* ------------------------------ prefetch runner ----------------------------- */

function codedError(code, status) {
  const error = new Error(code);
  error.code = code;
  if (status) error.status = status;
  return error;
}

function decodeText(bytes) {
  return textDecoder.decode(bytes);
}

function cancelBody(response) {
  try {
    const body = response && response.body;
    if (body && typeof body.cancel === 'function') void body.cancel().catch(() => {});
  } catch {
    // ignore cancellation errors
  }
}

/** Read at most `limit` bytes; cancel the stream immediately when exceeded. */
async function readResponseBytes(response, limit, signal) {
  const header = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length')
    : null;
  if (header && /^\d+$/.test(header) && Number(header) > limit) {
    cancelBody(response);
    throw codedError('BUDGET');
  }
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal?.aborted) throw codedError('ABORT');
        if (!value || !value.byteLength) continue;
        if (total + value.byteLength > limit) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw codedError('BUDGET');
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > limit) throw codedError('BUDGET');
  return new Uint8Array(buffer);
}

/**
 * Prefetch the next episode, or a seek window, through same-origin `/p` URLs.
 *
 * options:
 *   requestGrant   async () => {url, expiresAt, leaseId}  (POST /api/play)
 *   leaseId        the lease the caller currently holds; the grant MUST reuse it
 *   releaseLease   async (leaseId) => void  (only for a brand-new lease)
 *   fetchImpl, baseUrl, signal, now, cache
 *   maxSegments, maxBytes, maxMillis, maxAgeMs, playlistBytes
 *   preloadMode, connection, live (policy inputs for speculative next episodes)
 *   targetSeconds  optional VOD offset; picks the EXTINF segment containing it
 *                  and warms at most the next PREFETCH_MAX_SEGMENTS segments
 *   expectedDuration optional episode duration in seconds for a mismatch guard
 *   strict         optional strict reuse mode; skips ranged/init/encrypted media
 *
 * With neither targetSeconds nor expectedDuration, the original next-episode
 * behaviour is unchanged. Target mode validates the complete EXTINF timeline,
 * VOD end marker, duration tolerance, same-origin `/p/` URLs and response
 * bodies (including HTTP 200 HTML error pages). It returns the warmed window
 * as {startSeconds, endSeconds, duration} where duration is the full episode.
 * A warmed cache is in memory only. Passing the cache from a successful target
 * prefetch lets a later target call reuse already validated entries.
 *
 * Returns {ok:true, grant, leaseId, cache, variantUrl, mediaUrl, segments,
 *          bytes, expiresAt, startedAt, ...} or
 *          {ok:false, reason, grant, cache:null}; target success also includes
 *          startSeconds, endSeconds, duration.
 * Every failure leaves an empty cache; never throws.
 */
export async function prefetchNextEpisode(options = {}) {
  const {
    baseUrl = '',
    requestGrant,
    leaseId,
    releaseLease,
    signal,
    now = () => Date.now(),
    targetSeconds,
    expectedDuration,
    strict = false,
  } = options;
  const hasTarget = targetSeconds !== undefined && targetSeconds !== null;
  const hasExpected = expectedDuration !== undefined && expectedDuration !== null;
  const strictMode = strict === true;
  const speculative = !hasTarget && !hasExpected;
  const policy = speculative ? nextEpisodePrefetchPolicy(options) : null;
  if (options.live || (policy && !policy.enabled)) {
    return { ok: false, reason: 'preload_disabled', grant: null, cache: null };
  }
  const maxSegments = cappedLimit(options.maxSegments, policy?.maxSegments ?? PREFETCH_MAX_SEGMENTS, 0);
  const maxBytes = cappedLimit(options.maxBytes, policy?.maxBytes ?? PREFETCH_MAX_BYTES, 0);
  const maxMillis = cappedLimit(options.maxMillis, policy?.maxMillis ?? PREFETCH_MAX_MILLIS);
  const maxAgeMs = cappedLimit(options.maxAgeMs, PREFETCH_TTL_MS);
  const playlistBytes = cappedLimit(options.playlistBytes, PREFETCH_PLAYLIST_BYTES);
  if (hasTarget && !(typeof targetSeconds === 'number' && Number.isFinite(targetSeconds) && targetSeconds >= 0)) {
    return { ok: false, reason: 'invalid_target', grant: null, cache: null };
  }
  if (hasExpected && !(typeof expectedDuration === 'number' && Number.isFinite(expectedDuration) && expectedDuration > 0)) {
    return { ok: false, reason: 'invalid_expected_duration', grant: null, cache: null };
  }
  const fetchImpl = options.fetchImpl ||
    (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (typeof requestGrant !== 'function' || typeof fetchImpl !== 'function' || typeof AbortController !== 'function') {
    return { ok: false, reason: 'invalid_options', grant: null, cache: null };
  }
  const cache = options.cache instanceof PrefetchCache ? options.cache : new PrefetchCache();
  if (cache.cleared) return { ok: false, reason: 'cache_cleared', grant: null, cache: null };
  const reuse = hasTarget;
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, maxMillis));
  let bytes = 0;
  let grant = null;
  let succeeded = false;
  const startedAt = now();
  const fail = (reason) => ({ ok: false, reason, grant, cache: null });

  const getGrant = async () => {
    let onAbort;
    const cancelled = new Promise((resolve) => {
      onAbort = () => resolve(null);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // Let the grant response arrive even after cancellation so an unexpected
      // new lease can still be released. The caller can stop waiting immediately.
      const requested = Promise.resolve(requestGrant()).then(async (issued) => {
        if (issued?.leaseId && issued.leaseId !== leaseId && typeof releaseLease === 'function') {
          try { await releaseLease(issued.leaseId); } catch { /* best effort */ }
        }
        return issued;
      });
      return await Promise.race([requested, cancelled]);
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
    }
  };

  const chargeCached = (size) => {
    const amount = Number(size);
    if (!Number.isFinite(amount) || amount < 0) throw codedError('FETCH');
    if (amount > maxBytes - bytes) throw codedError('BUDGET');
    bytes += amount;
  };

  const getCachedPlaylist = (url) => {
    if (!isAllowedProxyUrl(url, baseUrl)) return null;
    const key = prefetchCacheKey(url, 0, 0);
    const entry = key ? cache.getByKey(key) : null;
    if (!entry || entry.kind !== 'playlist' || typeof entry.data !== 'string' || !looksLikePlaylist(entry.data)) return null;
    const encodedLength = new TextEncoder().encode(entry.data).byteLength;
    const byteLength = Number.isFinite(entry.byteLength) && entry.byteLength > 0 ? entry.byteLength : encodedLength;
    const candidate = resolveUrl(entry.responseUrl || entry.url || url, baseUrl);
    return {
      text: entry.data,
      byteLength,
      url: isAllowedProxyUrl(candidate, baseUrl) ? candidate : url,
      loadMs: Number.isFinite(entry.loadMs) && entry.loadMs > 0 ? entry.loadMs : 1,
      contentType: entry.contentType || '',
    };
  };

  const getCachedBinary = (url, rangeStart, rangeEnd, kind) => {
    if (!isAllowedProxyUrl(url, baseUrl)) return null;
    const key = prefetchCacheKey(url, rangeStart, rangeEnd);
    const entry = key ? cache.getByKey(key) : null;
    if (!entry || entry.kind !== kind) return null;
    const data = entry.data;
    let view = null;
    if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) view = new Uint8Array(data);
    else if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(data)) view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (!view || !view.byteLength) return null;
    if (looksLikeErrorDocument(entry.contentType || '', view)) return null;
    const candidate = resolveUrl(entry.responseUrl || entry.url || url, baseUrl);
    return {
      key,
      data,
      byteLength: view.byteLength,
      url: isAllowedProxyUrl(candidate, baseUrl) ? candidate : url,
      loadMs: Number.isFinite(entry.loadMs) && entry.loadMs > 0 ? entry.loadMs : 1,
      contentType: entry.contentType || '',
    };
  };

  const get = async (url, { asText = false, limit = 0, rangeStart = 0, rangeEnd = 0 } = {}) => {
    if (controller.signal.aborted) throw codedError('ABORT');
    if (!isAllowedProxyUrl(url, baseUrl)) throw codedError('UNSAFE_URL');
    const remaining = maxBytes - bytes;
    if (remaining <= 0) throw codedError('BUDGET');
    const cap = limit > 0 ? Math.min(limit, remaining) : remaining;
    const headers = {};
    if (rangeEnd > 0) {
      headers.Range = 'bytes=' + Math.max(0, Number(rangeStart) || 0) + '-' + (rangeEnd - 1);
    }
    const requestStarted = now();
    let response;
    try {
      response = await fetchImpl(url, {
        priority: 'low',
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') throw codedError('ABORT');
      throw codedError('FETCH');
    }
    if (controller.signal.aborted) {
      cancelBody(response);
      throw codedError('ABORT');
    }
    const status = Number(response?.status) || 0;
    if (!response || !response.ok || (status !== 200 && status !== 206)) {
      cancelBody(response);
      throw codedError('HTTP', status);
    }
    let body;
    try {
      body = await readResponseBytes(response, cap, controller.signal);
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') throw codedError('ABORT');
      throw error;
    }
    if (controller.signal.aborted) throw codedError('ABORT');
    bytes += body.byteLength;
    const rawResponseUrl = typeof response.url === 'string' && response.url ? response.url : url;
    const responseUrl = resolveUrl(rawResponseUrl, baseUrl);
    if (!responseUrl || !isAllowedProxyUrl(responseUrl, baseUrl)) throw codedError('UNSAFE_URL');
    const contentType = response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('content-type') || '')
      : '';
    if (looksLikeErrorDocument(contentType, body)) throw codedError('INVALID_RESPONSE');
    if (!asText && !body.byteLength) throw codedError('INVALID_RESPONSE');
    return {
      data: body,
      text: asText ? decodeText(body) : null,
      byteLength: body.byteLength,
      url: responseUrl,
      loadMs: Math.max(1, now() - requestStarted),
      status,
      contentType,
    };
  };

  try {
    if (controller.signal.aborted) return fail('aborted');
    grant = await getGrant();
    if (controller.signal.aborted) return fail(timedOut ? 'timeout' : 'aborted');
    if (!grant || typeof grant.url !== 'string' || !grant.url) return fail('grant_failed');
    if (grant.leaseId !== leaseId) return fail('lease_mismatch');

    const topUrl = resolveUrl(grant.url, baseUrl);
    if (!topUrl) return fail('bad_grant_url');
    if (!isAllowedProxyUrl(topUrl, baseUrl)) return fail('unsafe_url');
    let top = reuse ? getCachedPlaylist(topUrl) : null;
    if (top) chargeCached(top.byteLength);
    else top = await get(topUrl, { asText: true, limit: playlistBytes });
    if (!looksLikePlaylist(top.text)) return fail('not_hls');
    if (strictMode && declaresEncryptedKey(top.text)) return fail('unsafe_reuse');
    const topResponseUrl = isAllowedProxyUrl(top.url, baseUrl) ? top.url : topUrl;

    let mediaText = top.text;
    let mediaUrl = topResponseUrl;
    let variantUrl = null;
    cache.set(prefetchCacheKey(topUrl, 0, 0), {
      kind: 'playlist',
      data: top.text,
      url: mediaUrl,
      responseUrl: mediaUrl,
      byteLength: top.byteLength,
      loadMs: top.loadMs,
      contentType: top.contentType || '',
    });
    if (/#EXT-X-STREAM-INF:/.test(top.text)) {
      const master = parseMasterPlaylist(top.text, mediaUrl);
      const variant = chooseVariant(master.variants);
      if (!variant) return fail('no_variant');
      if (!isAllowedProxyUrl(variant.url, baseUrl)) return fail('unsafe_url');
      variantUrl = variant.url;
      let variantResponse = reuse ? getCachedPlaylist(variant.url) : null;
      if (variantResponse) chargeCached(variantResponse.byteLength);
      else variantResponse = await get(variant.url, { asText: true, limit: playlistBytes });
      if (!looksLikePlaylist(variantResponse.text) || /#EXT-X-STREAM-INF:/.test(variantResponse.text)) {
        return fail('bad_media_playlist');
      }
      mediaText = variantResponse.text;
      mediaUrl = isAllowedProxyUrl(variantResponse.url, baseUrl) ? variantResponse.url : variant.url;
      cache.set(prefetchCacheKey(variant.url, 0, 0), {
        kind: 'playlist',
        data: mediaText,
        url: mediaUrl,
        responseUrl: mediaUrl,
        byteLength: variantResponse.byteLength,
        loadMs: variantResponse.loadMs,
        contentType: variantResponse.contentType || '',
      });
    }
    const media = parseMediaPlaylist(mediaText, mediaUrl);
    if (media.isMaster || !media.segments.length || !media.endList) return fail('not_vod_playlist');

    const needsTimeline = hasTarget || hasExpected;
    const bounds = [];
    let totalDuration = 0;
    for (const segment of media.segments) {
      const startSeconds = totalDuration;
      totalDuration += Number(segment.duration);
      bounds.push({ start: startSeconds, end: totalDuration });
    }
    if (needsTimeline) {
      if (media.playlistType && media.playlistType !== 'VOD') return fail('not_vod_playlist');
      if (!media.timelineKnown || !Number.isFinite(totalDuration) || !(totalDuration > 0)) return fail('timeline_unknown');
      if (!bounds.every((item) => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)) {
        return fail('timeline_unknown');
      }
      if (media.malformed && hasTarget) return fail('bad_media_playlist');
    }
    if (hasExpected) {
      const tolerance = Math.max(3, expectedDuration * 0.01);
      if (Math.abs(totalDuration - expectedDuration) > tolerance + 1e-9) return fail('duration_mismatch');
    }
    let targetIndex = 0;
    if (hasTarget) {
      if (targetSeconds >= totalDuration - 1e-9) return fail('target_out_of_range');
      targetIndex = -1;
      for (let i = 0; i < bounds.length; i++) {
        if (targetSeconds + 1e-9 < bounds[i].end) { targetIndex = i; break; }
      }
      if (targetIndex < 0) return fail('target_out_of_range');
    }
    const availableSegments = media.segments.slice(targetIndex, targetIndex + maxSegments);
    const chosenSegments = speculative
      ? selectPrefetchSegments(availableSegments, maxSegments)
      : availableSegments;

    if (strictMode) {
      const risky = chosenSegments.some((segment) =>
        segment.encrypted || (segment.keys && segment.keys.length) || segment.map ||
        segment.rangeStart !== undefined || segment.rangeEnd !== undefined || segment.gap,
      );
      if (risky || media.malformed || declaresEncryptedKey(top.text) ||
        (variantUrl && declaresEncryptedKey(mediaText))) {
        return fail('unsafe_reuse');
      }
    }

    const maps = new Map();
    const keys = new Map();
    for (const segment of chosenSegments) {
      if (segment.map) {
        const key = prefetchCacheKey(segment.map.url, segment.map.rangeStart, segment.map.rangeEnd);
        if (key && !maps.has(key)) maps.set(key, segment.map);
      }
      for (const keyInfo of segment.keys || []) {
        const key = prefetchCacheKey(keyInfo.url, 0, 0);
        if (key && !keys.has(key)) keys.set(key, keyInfo);
      }
    }
    const fetchOptional = async (target, kind) => {
      const key = prefetchCacheKey(target.url, target.rangeStart, target.rangeEnd);
      if (!key) return;
      if (reuse) {
        const cached = getCachedBinary(target.url, target.rangeStart || 0, target.rangeEnd || 0, kind);
        if (cached) {
          chargeCached(cached.byteLength);
          return;
        }
        if (cache.has(key)) cache.delete(key);
      } else if (cache.has(key)) return;
      try {
        const got = await get(target.url, {
          rangeStart: target.rangeStart || 0,
          rangeEnd: target.rangeEnd || 0,
        });
        cache.set(key, {
          kind,
          data: got.data,
          url: got.url || target.url,
          responseUrl: got.url || target.url,
          contentType: got.contentType || '',
          byteLength: got.byteLength,
          loadMs: got.loadMs,
        });
      } catch (error) {
        if (error?.code === 'ABORT') throw error;
        if (hasTarget || strictMode) throw error;
        // A missing init segment/key just means hls.js fetches it normally.
      }
    };
    for (const target of maps.values()) await fetchOptional(target, 'init');
    for (const target of keys.values()) await fetchOptional(target, 'key');

    const fetched = [];
    let lastError = null;
    let lastFetchedIndex = -1;
    for (let index = 0; index < chosenSegments.length; index++) {
      const segment = chosenSegments[index];
      const key = prefetchCacheKey(segment.url, segment.rangeStart, segment.rangeEnd);
      if (!key) {
        if (hasTarget && index === 0) return fail('unsafe_url');
        continue;
      }
      try {
        let got = null;
        if (reuse) {
          const cached = getCachedBinary(segment.url, segment.rangeStart || 0, segment.rangeEnd || 0, 'segment');
          if (cached) {
            chargeCached(cached.byteLength);
            got = {
              data: cached.data,
              url: cached.url,
              byteLength: cached.byteLength,
              loadMs: cached.loadMs,
              status: 200,
              contentType: cached.contentType,
            };
          } else if (cache.has(key)) {
            cache.delete(key);
          }
        }
        if (!got) {
          got = await get(segment.url, {
            rangeStart: segment.rangeStart || 0,
            rangeEnd: segment.rangeEnd || 0,
          });
        }
        if (strictMode && got.status === 206) return fail('unsafe_reuse');
        const segmentUrl = isAllowedProxyUrl(got.url, baseUrl) ? got.url : segment.url;
        cache.set(key, {
          kind: 'segment',
          data: got.data,
          url: segmentUrl,
          responseUrl: segmentUrl,
          contentType: got.contentType || '',
          encrypted: Boolean(segment.encrypted || (segment.keys && segment.keys.length)),
          ranged: segment.rangeStart !== undefined || segment.rangeEnd !== undefined,
          byteLength: got.byteLength,
          loadMs: got.loadMs,
        });
        fetched.push(key);
        lastFetchedIndex = targetIndex + index;
      } catch (error) {
        if (error?.code === 'ABORT') throw error;
        if ((error?.code === 'INVALID_RESPONSE' || error?.code === 'UNSAFE_URL') && (hasTarget || strictMode)) {
          return fail(error.code === 'INVALID_RESPONSE' ? 'invalid_response' : 'unsafe_url');
        }
        lastError = error;
        if (hasTarget && index === 0) return fail(error?.code === 'BUDGET' ? 'budget' : 'target_segment_failed');
        break;
      }
    }
    if (controller.signal.aborted) throw codedError('ABORT');
    if (!fetched.length) {
      return fail(
        timedOut ? 'timeout'
          : lastError?.code === 'BUDGET' ? 'budget'
            : lastError?.code === 'INVALID_RESPONSE' ? 'invalid_response'
              : lastError?.code === 'UNSAFE_URL' ? 'unsafe_url'
                : hasTarget ? 'target_segment_failed' : 'no_segment',
      );
    }
    succeeded = true;
    const grantExpiry = Number(grant.expiresAt);
    const expiresAt = Math.min(
      Number.isFinite(grantExpiry) && grantExpiry > 0 ? grantExpiry : Infinity,
      now() + Math.max(1, maxAgeMs),
    );
    const result = {
      ok: true,
      grant,
      leaseId,
      cache,
      variantUrl,
      mediaUrl,
      segments: fetched,
      bytes,
      expiresAt,
      startedAt,
    };
    if (hasTarget) {
      result.startSeconds = roundSeconds(bounds[targetIndex].start);
      result.endSeconds = roundSeconds(bounds[lastFetchedIndex].end);
      result.duration = roundSeconds(totalDuration);
    }
    return result;
  } catch (error) {
    return fail(
      timedOut ? 'timeout'
        : controller.signal.aborted || error?.code === 'ABORT' ? 'aborted'
          : error?.code === 'BUDGET' ? 'budget'
            : error?.code === 'UNSAFE_URL' ? 'unsafe_url'
              : error?.code === 'INVALID_RESPONSE' ? 'invalid_response'
                : error?.code === 'HTTP' ? 'http_' + (error.status || 0)
                  : 'fetch_failed',
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
    if (!succeeded) cache.clear();
  }
}
