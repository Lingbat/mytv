// Isolated 0.17.1 direct-pilot browser module. Kept under scripts/ so the
// production build and default playback paths never import it.

import {
  UNSUPPORTED_REASONS,
  checkPlanForDevice,
  snapshotCapabilities,
  validatePlaybackPlan,
} from '../media-lab/playback-v2-lab.js';

const PROVIDER_ID = 'pilot';
const PROVIDER_REVISION = 'r1';
const SCOPE = 'general';

const API = Object.freeze({
  plans: '/api/v2/playback/plans',
  renew: '/api/v2/playback/leases/renew',
  stop: '/api/v2/playback/leases/stop',
});

const WAV_MIME_TYPES = Object.freeze(['audio/wav', 'audio/wave', 'audio/x-wav']);
const CHANNEL_NAMES = Object.freeze(['live', 'vod', 'music', 'radio']);
const REAL_LIVE_ITEM_IDS = Object.freeze([
  'cgtn',
  'cgtn_documentary',
  'zhejiang_tv',
  'zhejiang_intl',
  'zhijiang_doc',
]);
const REAL_LIVE_ITEM_SET = new Set(REAL_LIVE_ITEM_IDS);
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const ENCODED_QUERY_PATTERN = /%(?:25)*3[fF]/;
const MAX_MEDIA_URL_LENGTH = 4096;
const LOADER_TIMEOUT_MS = 10_000;

function hlsTarget(itemId, channel, path = `/${itemId}.m3u8`) {
  return Object.freeze({
    itemId,
    channel,
    path,
    engine: 'mse',
    format: 'hls',
    mimeTypes: Object.freeze([]),
  });
}

function wavTarget(itemId, channel, path = `/${itemId}.wav`) {
  return Object.freeze({
    itemId,
    channel,
    path,
    engine: 'html-media',
    format: 'progressive',
    mimeTypes: WAV_MIME_TYPES,
  });
}

const TARGETS = Object.freeze({
  audio: wavTarget('audio', null, '/tone.wav'),
  video: hlsTarget('video', null, '/master.m3u8'),
  'live-1': hlsTarget('live-1', 'live'),
  'live-2': hlsTarget('live-2', 'live'),
  'vod-1': hlsTarget('vod-1', 'vod'),
  'vod-2': hlsTarget('vod-2', 'vod'),
  'music-1': wavTarget('music-1', 'music'),
  'music-2': wavTarget('music-2', 'music'),
  'radio-1': wavTarget('radio-1', 'radio'),
  'radio-2': wavTarget('radio-2', 'radio'),
});

const REAL_LIVE_TARGETS = Object.freeze(Object.fromEntries(REAL_LIVE_ITEM_IDS.map((itemId) => [
  itemId,
  Object.freeze({
    itemId,
    channel: 'live',
    path: null,
    engine: 'mse',
    format: 'hls',
    mimeTypes: Object.freeze([]),
    real: true,
  }),
])));

const REQUEST_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 3_000;
const MAX_TIMER_MS = 2_147_483_647;
const KNOWN_FAILURE_CODES = new Set([
  // Player-local renewal, lease, control and media failures.
  'control_bad_response',
  'control_http_error',
  'control_unreachable',
  'decode_failed',
  'invalid_renewal',
  'issuer_expired',
  'lease_expired',
  'lease_mismatch',
  'media_unreachable',
  'origin_auth_failed',
  'playback_failed',
  'renew_failed',
  'timeout',
  // v2 contract and pilot control-plane error codes.
  'auth_required',
  'concurrency_limit',
  'csrf_failed',
  'csrf_invalid',
  'internal_error',
  'invalid_lease',
  'invalid_plan',
  'invalid_request',
  'late_lease',
  'lease_conflict',
  'lease_invalid',
  'media_not_found',
  'method_not_allowed',
  'not_found',
  'pilot_config_invalid',
  'plan_expired',
  'private_locked',
  'provider_bad_response',
  'provider_credentials_required',
  'provider_disabled',
  'provider_mismatch',
  'provider_timeout',
  'provider_unavailable',
  'rate_limited',
  'request_conflict',
  'request_replay_unavailable',
  'source_changed',
  'stale_revision',
  'strict_direct_unavailable',
  'unauthorized',
  'unsupported_version',
]);
const FAILURE_PHASES = Object.freeze(['plan', 'renew', 'lease', 'media', 'start', 'control']);

const PLAN_MESSAGES = Object.freeze({
  plan_expired: '播放计划已过期',
  lease_expired: '播放租约已过期',
  issuer_expired: '来源凭据已过期',
  unknown_version: '不支持的播放计划版本',
  unsupported_media_policy: '不支持的媒体策略',
  invalid_plan: '播放计划无效',
  invalid_target: '媒体目标无效',
  origin_not_allowed: UNSUPPORTED_REASONS.origin_not_allowed,
  https_required: UNSUPPORTED_REASONS.https_required,
});

let requestSequence = 0;

function pilotError(code, message, extra = null) {
  const error = new Error(message || '直连试点播放失败');
  error.name = 'PilotPlayerError';
  error.code = code;
  if (extra && typeof extra === 'object') {
    if (Number.isSafeInteger(extra.status)) error.status = extra.status;
    if (typeof extra.phase === 'string') error.phase = extra.phase;
    if (typeof extra.reason === 'string') error.reason = extra.reason;
    if (Array.isArray(extra.actions)) error.actions = Object.freeze([...extra.actions]);
  }
  return error;
}

function sanitizeFailure(error) {
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  const rawPhase = typeof error?.phase === 'string' ? error.phase : '';
  const code = KNOWN_FAILURE_CODES.has(rawCode) ? rawCode : 'playback_failed';
  const phase = FAILURE_PHASES.includes(rawPhase) ? rawPhase : 'control';
  return Object.freeze({ code, phase });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function safeId(value, max = 256) {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    value.trim() === value && !hasControlChars(value) ? value : '';
}

function exactHttpsOrigin(value) {
  const raw = safeId(value, 512);
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== raw || parsed.username || parsed.password) return '';
  return raw;
}

function normalizeRealLive(value) {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw pilotError('invalid_options', 'realLive 参数必须是对象');
  for (const key of Object.keys(value)) {
    if (key !== 'itemId' && key !== 'urlSha256') {
      throw pilotError('invalid_options', 'realLive 包含不允许的字段');
    }
  }
  if (typeof value.itemId !== 'string' || !REAL_LIVE_ITEM_SET.has(value.itemId)) {
    throw pilotError('invalid_options', 'realLive.itemId 不在预登记范围内');
  }
  if (typeof value.urlSha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.urlSha256)) {
    throw pilotError('invalid_options', 'realLive.urlSha256 必须是 64 位小写十六进制 SHA-256');
  }
  return Object.freeze({ itemId: value.itemId, urlSha256: value.urlSha256 });
}

function hasForbiddenQuery(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  let current = raw;
  for (let layer = 0; layer < 5; layer += 1) {
    if (current.includes('?') || ENCODED_QUERY_PATTERN.test(current)) return true;
    const decoded = current.replace(/%([0-9a-fA-F]{2})/g, (_match, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16)));
    if (decoded === current) return false;
    current = decoded;
  }
  return true;
}

function hasUrlUserinfo(raw) {
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw);
  const authority = schemeMatch
    ? schemeMatch[1]
    : (raw.startsWith('//') ? raw.slice(2).split(/[/?#]/, 1)[0] : '');
  return authority.includes('@');
}

/**
 * Validate a real, anonymous, queryless HTTPS media URL against the exact
 * configured media origin. Relative URLs are accepted only for HLS child
 * resources and are resolved against the configured origin, never page origin.
 */
function validateRealMediaUrl(rawUrl, origin, { absolute = false, phase = 'media' } = {}) {
  const raw = typeof rawUrl === 'string' ? rawUrl : '';
  if (!raw || raw.length > MAX_MEDIA_URL_LENGTH || raw.trim() !== raw ||
      hasControlChars(raw) || raw.includes('\\') || raw.includes('#')) {
    throw pilotError('invalid_url', '媒体地址无效', { phase });
  }
  if (hasForbiddenQuery(raw)) {
    throw pilotError('signed_url_forbidden', '媒体地址不得携带查询参数', { phase });
  }
  let parsed;
  try {
    parsed = absolute ? new URL(raw) : new URL(raw, `${origin}/`);
  } catch {
    throw pilotError('invalid_url', '媒体地址无效', { phase });
  }
  if (parsed.username || parsed.password || hasUrlUserinfo(raw) || hasUrlUserinfo(parsed.href)) {
    throw pilotError('url_credentials_forbidden', '媒体地址不得包含凭据', { phase });
  }
  if (hasForbiddenQuery(parsed.href) || parsed.search !== '') {
    throw pilotError('signed_url_forbidden', '媒体地址不得携带查询参数', { phase });
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
    throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase });
  }
  if (parsed.hash) {
    throw pilotError('invalid_url', '媒体地址不得包含片段', { phase });
  }
  if (absolute && parsed.href !== raw) {
    throw pilotError('invalid_url', '媒体地址必须为规范化绝对 HTTPS 地址', { phase });
  }
  return { raw, href: parsed.href, origin: parsed.origin };
}

function createLoaderStats() {
  const now = typeof globalThis.performance?.now === 'function'
    ? globalThis.performance.now()
    : Date.now();
  return {
    aborted: false,
    loaded: 0,
    total: 0,
    retry: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: now, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

function resetLoaderStats(stats) {
  const now = typeof globalThis.performance?.now === 'function'
    ? globalThis.performance.now()
    : Date.now();
  stats.aborted = false;
  stats.loaded = 0;
  stats.total = 0;
  stats.retry = 0;
  stats.chunkCount = 0;
  stats.bwEstimate = 0;
  stats.loading.start = now;
  stats.loading.first = 0;
  stats.loading.end = 0;
  stats.parsing.start = 0;
  stats.parsing.end = 0;
  stats.buffering.start = 0;
  stats.buffering.first = 0;
  stats.buffering.end = 0;
}

function loaderTimeoutMs(config) {
  const candidate = Number(
    config?.timeout ??
    config?.loadPolicy?.default?.maxTimeToFirstByteMs ??
    config?.loadPolicy?.default?.maxLoadTimeMs,
  );
  if (!Number.isFinite(candidate) || candidate <= 0) return LOADER_TIMEOUT_MS;
  return Math.min(15_000, Math.max(500, candidate));
}

function createRestrictedHlsLoader(origin, isAttemptCurrent) {
  return class RestrictedHlsLoader {
    constructor() {
      this.stats = createLoaderStats();
      this.context = null;
      this.callbacks = null;
      this.controller = null;
      this.timer = null;
      this.response = null;
      this.settled = true;
      this.aborted = false;
      this.destroyed = false;
      this.abortNotified = false;
      this.requestId = 0;
    }

    getResponseHeader() {
      return null;
    }

    getCacheAge() {
      return null;
    }

    isActive() {
      return !this.destroyed && !this.aborted && !this.settled && isAttemptCurrent();
    }

    clearTimer() {
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    }

    abortController() {
      const controller = this.controller;
      this.controller = null;
      if (controller) {
        try { controller.abort(); } catch { /* isolated cleanup */ }
      }
    }

    clearRequest(notify) {
      this.clearTimer();
      const wasActive = !this.settled && !this.destroyed;
      if (wasActive) this.aborted = true;
      this.abortController();
      if (wasActive) this.stats.aborted = true;
      if (notify && wasActive && !this.abortNotified && typeof this.callbacks?.onAbort === 'function') {
        this.abortNotified = true;
        try { this.callbacks.onAbort(this.stats, this.context, null); } catch { /* isolated callback */ }
      }
    }

    fail(code, text) {
      if (!this.isActive()) return;
      this.settled = true;
      this.clearTimer();
      this.controller = null;
      try {
        this.callbacks?.onError({ code, text }, this.context, null, this.stats);
      } catch { /* isolated callback */ }
    }

    load(context, config, callbacks) {
      this.clearRequest(false);
      const requestId = ++this.requestId;
      this.settled = false;
      this.aborted = false;
      this.destroyed = false;
      this.abortNotified = false;
      this.response = null;
      this.context = context;
      this.callbacks = callbacks;
      resetLoaderStats(this.stats);
      const stats = this.stats;
      const isCurrentRequest = () => this.requestId === requestId && this.isActive();

      if (!isCurrentRequest()) {
        this.settled = true;
        stats.aborted = true;
        return;
      }

      let target;
      try {
        target = validateRealMediaUrl(context?.url, origin, { phase: 'media' });
      } catch (error) {
        this.fail(0, error?.code || 'policy_blocked');
        return;
      }

      const AbortControllerImpl = globalThis.AbortController;
      if (typeof globalThis.fetch !== 'function' || typeof AbortControllerImpl !== 'function') {
        this.fail(0, 'fetch_unavailable');
        return;
      }

      const headers = {};
      const rangeStart = Number.isFinite(context?.rangeStart) ? context.rangeStart : 0;
      if (Number.isFinite(context?.rangeEnd) && context.rangeEnd > rangeStart) {
        headers.Range = `bytes=${rangeStart}-${context.rangeEnd - 1}`;
      }

      let controller;
      try {
        controller = new AbortControllerImpl();
      } catch {
        this.fail(0, 'fetch_unavailable');
        return;
      }
      this.controller = controller;

      let timedOut = false;
      const finishTimeout = () => {
        if (!isCurrentRequest()) return;
        this.settled = true;
        this.clearTimer();
        this.controller = null;
        try { callbacks.onTimeout(stats, context, null); } catch { /* isolated callback */ }
      };
      this.timer = setTimeout(() => {
        if (!isCurrentRequest()) return;
        timedOut = true;
        try { controller.abort(); } catch { /* isolated timeout */ }
        finishTimeout();
      }, loaderTimeoutMs(config));

      let fetchPromise;
      try {
        const init = {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        };
        if (headers.Range) init.headers = headers;
        fetchPromise = globalThis.fetch(target.href, init);
      } catch {
        this.fail(0, 'fetch_failed');
        return;
      }

      Promise.resolve(fetchPromise).then(async (response) => {
        if (!isCurrentRequest()) return;
        if (timedOut) {
          finishTimeout();
          return;
        }
        this.response = response;
        if (!response || response.type === 'opaqueredirect' || response.redirected === true ||
            (Number.isFinite(response.status) && response.status >= 300 && response.status < 400)) {
          throw pilotError('redirect_blocked', '媒体请求不得重定向', { phase: 'media' });
        }
        if (typeof response.url === 'string' && response.url.length > 0) {
          validateRealMediaUrl(response.url, origin, { phase: 'media' });
        }
        if (!response.ok || !Number.isFinite(response.status) ||
            response.status < 200 || response.status >= 300) {
          const status = Number.isFinite(response.status) ? response.status : 0;
          const error = new Error('http_error');
          error.httpStatus = status;
          throw error;
        }
        stats.loading.first = typeof globalThis.performance?.now === 'function'
          ? globalThis.performance.now()
          : Date.now();
        const data = context?.responseType === 'arraybuffer'
          ? await response.arrayBuffer()
          : await response.text();
        if (!isCurrentRequest()) return;
        if (timedOut) {
          finishTimeout();
          return;
        }
        this.clearTimer();
        this.controller = null;
        stats.loading.end = typeof globalThis.performance?.now === 'function'
          ? globalThis.performance.now()
          : Date.now();
        stats.loaded = data && typeof data.byteLength === 'number' ? data.byteLength : (data ? data.length : 0);
        stats.total = stats.loaded;
        stats.chunkCount = 1;
        this.settled = true;
        try {
          callbacks.onSuccess({
            url: target.href,
            data,
            code: response.status,
          }, stats, context, response);
        } catch { /* isolated callback */ }
      }).catch((error) => {
        if (!isCurrentRequest()) return;
        if (timedOut) {
          finishTimeout();
          return;
        }
        if (error?.name === 'PilotPlayerError') {
          this.fail(0, error.code || 'policy_blocked');
          return;
        }
        if (Number.isFinite(error?.httpStatus)) {
          this.fail(error.httpStatus, `http_${error.httpStatus}`);
          return;
        }
        this.fail(0, 'fetch_failed');
      });
    }

    abort() {
      this.clearRequest(true);
    }

    destroy() {
      this.clearRequest(false);
      this.destroyed = true;
      this.callbacks = null;
      this.context = null;
    }
  };
}

function normalizeEnabledChannels(value) {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) throw pilotError('invalid_options', 'enabledChannels 必须是数组');
  const enabled = new Set();
  for (const channel of value) {
    if (typeof channel !== 'string' || !CHANNEL_NAMES.includes(channel)) {
      throw pilotError('invalid_options', 'enabledChannels 包含未知频道');
    }
    enabled.add(channel);
  }
  return enabled;
}

function validateOptions(options) {
  if (!isObject(options)) throw pilotError('invalid_options', '缺少试点播放器参数');
  const { element, csrf, mediaOrigin, Hls, enabledChannels, realLive, onFailure } = options;
  if (!element || typeof element !== 'object' ||
      typeof element.play !== 'function' ||
      typeof element.pause !== 'function' ||
      typeof element.addEventListener !== 'function' ||
      typeof element.removeEventListener !== 'function') {
    throw pilotError('invalid_options', '缺少可用的媒体元素');
  }
  if (typeof csrf !== 'string' || csrf.length === 0 || csrf.length > 1024 ||
      csrf.includes('\r') || csrf.includes('\n') || csrf.includes('\u0000')) {
    throw pilotError('invalid_options', '缺少有效的 CSRF 令牌');
  }
  const origin = exactHttpsOrigin(mediaOrigin);
  if (!origin) throw pilotError('invalid_options', 'mediaOrigin 必须是 HTTPS 精确 Origin');
  if (Hls !== undefined && Hls !== null && typeof Hls !== 'function') {
    throw pilotError('invalid_options', 'Hls 必须是可用的 Hls.js 构造函数');
  }
  if (onFailure !== undefined && onFailure !== null && typeof onFailure !== 'function') {
    throw pilotError('invalid_options', 'onFailure 必须是函数');
  }
  const real = normalizeRealLive(realLive);
  return {
    element,
    csrf,
    mediaOrigin: origin,
    Hls: Hls ?? null,
    enabledChannels: normalizeEnabledChannels(enabledChannels),
    realLive: real,
    onFailure: typeof onFailure === 'function' ? onFailure : null,
  };
}

function resolveItem(itemId, enabledChannels, realLive) {
  if (realLive) {
    if (itemId !== realLive.itemId) {
      throw pilotError('invalid_item', '真实模式仅允许播放所选预登记条目');
    }
    if (!enabledChannels.has('live')) {
      throw pilotError('channel_disabled', '试点频道未启用', { phase: 'channel' });
    }
    return REAL_LIVE_TARGETS[realLive.itemId];
  }
  const spec = typeof itemId === 'string' && Object.prototype.hasOwnProperty.call(TARGETS, itemId)
    ? TARGETS[itemId]
    : null;
  if (!spec) throw pilotError('invalid_item', '不支持的试点项目');
  if (spec.channel && !enabledChannels.has(spec.channel)) {
    throw pilotError('channel_disabled', '试点频道未启用', { phase: 'channel' });
  }
  return spec;
}

function supportsWav(element, spec = TARGETS.audio) {
  if (typeof element.canPlayType !== 'function') return true;
  try {
    return spec.mimeTypes.some((mime) => Boolean(element.canPlayType(mime)));
  } catch {
    return false;
  }
}

function snapshotForItem(spec, element, Hls) {
  try {
    if (spec.engine === 'html-media') {
      if (!supportsWav(element, spec)) {
        throw pilotError('format_unsupported', UNSUPPORTED_REASONS.format_unsupported);
      }
      return snapshotCapabilities({
        mediaElement: element,
        engine: 'html-media',
        formats: ['progressive'],
        codecs: [],
        capabilities: ['anonymous-cors'],
        nativeHls: false,
        scriptHls: false,
        progressive: true,
      });
    }

    if (typeof Hls !== 'function' || typeof Hls.isSupported !== 'function') {
      throw pilotError('format_unsupported', UNSUPPORTED_REASONS.format_unsupported);
    }
    let hlsSupported = false;
    try {
      hlsSupported = Boolean(Hls.isSupported());
    } catch {
      hlsSupported = false;
    }
    if (!hlsSupported) {
      throw pilotError('format_unsupported', UNSUPPORTED_REASONS.format_unsupported);
    }
    const capability = snapshotCapabilities({
      mediaElement: element,
      engine: 'mse',
      formats: ['hls'],
      codecs: [],
      capabilities: ['anonymous-cors'],
      scriptHls: Hls,
      nativeHls: false,
      progressive: false,
    });
    if (!capability.hls.script) {
      throw pilotError('format_unsupported', UNSUPPORTED_REASONS.format_unsupported);
    }
    return capability;
  } catch (error) {
    if (error?.name === 'PilotPlayerError') throw error;
    throw pilotError('invalid_device', '无法获取终端播放能力');
  }
}

function newRequestId(itemId) {
  requestSequence += 1;
  let token = '';
  try {
    token = typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : '';
  } catch {
    token = '';
  }
  if (!token) {
    token = `${Date.now().toString(36)}-${requestSequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  return `pilot-${itemId}-${token}`;
}

function createPlanRequest(itemId, requestId, device, replaces = null) {
  const request = {
    version: 2,
    mediaPolicy: 'strict-direct',
    requestId,
    media: {
      providerId: PROVIDER_ID,
      providerRevision: PROVIDER_REVISION,
      itemId,
      scope: SCOPE,
    },
    device,
  };
  if (replaces) {
    request.replaces = {
      id: replaces.id,
      generation: replaces.generation,
    };
  }
  return request;
}

function extractLease(value) {
  if (!isObject(value) || value.version !== 2) return null;
  if (value.kind !== 'web-direct' && value.kind !== 'native-direct') return null;
  if (!isObject(value.lease)) return null;
  const id = safeId(value.lease.id);
  const generation = value.lease.generation;
  if (!id || !Number.isSafeInteger(generation) || generation < 1) return null;
  return Object.freeze({ id, generation });
}

function copyLease(lease) {
  return Object.freeze({
    id: lease.id,
    generation: lease.generation,
    expiresAt: lease.expiresAt,
    renewAfter: lease.renewAfter,
  });
}

function planMessage(code) {
  return PLAN_MESSAGES[code] || UNSUPPORTED_REASONS[code] || '直连播放计划不可用';
}

function safeControlErrorCode(body) {
  if (!isObject(body) || body.version !== 2 || !isObject(body.error)) return '';
  const code = body.error.code;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : '';
}

function httpFailure(response, body, phase = 'control') {
  const status = typeof response?.status === 'number' ? response.status : undefined;
  const apiCode = safeControlErrorCode(body);
  return pilotError(apiCode || 'control_http_error', '同源 v2 控制面请求失败', { status, phase });
}

function confirmedStop(body) {
  return isObject(body) && body.version === 2 && body.ok === true;
}

function mapElementError(mediaError) {
  const code = isObject(mediaError) ? mediaError.code : 0;
  if (code === 3) return 'decode_failed';
  return 'media_unreachable';
}

function mapPlayRejection(error, phase = 'media') {
  const name = typeof error?.name === 'string' ? error.name : '';
  if (name === 'AbortError') return pilotError('cancelled', '播放已取消', { phase });
  return pilotError('playback_failed', '媒体播放启动失败', { phase });
}

function mapHlsError(data) {
  const status = data?.response?.code ?? data?.networkDetails?.status ?? 0;
  if (status === 401 || status === 403) return 'origin_auth_failed';
  const type = typeof data?.type === 'string' ? data.type : '';
  const details = typeof data?.details === 'string' ? data.details : '';
  if (type === 'mediaError' || /decode|pars/i.test(details)) return 'decode_failed';
  return 'media_unreachable';
}

async function webCryptoSha256Hex(value) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle || typeof subtle.digest !== 'function' || typeof TextEncoder !== 'function') {
    throw pilotError('crypto_unavailable', '当前环境不支持 WebCrypto SHA-256', { phase: 'plan' });
  }
  let digest;
  try {
    const bytes = new TextEncoder().encode(value);
    digest = await subtle.digest('SHA-256', bytes);
  } catch {
    throw pilotError('crypto_unavailable', '无法校验预登记媒体地址摘要', { phase: 'plan' });
  }
  const view = new Uint8Array(digest);
  let hex = '';
  for (let index = 0; index < view.length; index += 1) {
    hex += view[index].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Create the isolated 0.17.1 direct-pilot player.
 *
 * @param {{
 *   element: HTMLMediaElement,
 *   csrf: string,
 *   mediaOrigin: string,
 *   Hls?: Function | null,
 *   enabledChannels?: readonly string[],
 *   realLive?: { itemId: string, urlSha256: string } | null,
 *   onFailure?: (failure: { code: string, phase: string }) => void
 * }} options
 * @returns {{
 *   play: (itemId: string) => Promise<void>,
 *   stop: (options?: { reportRelease?: boolean }) => Promise<void | { released: boolean }>,
 *   seek: (seconds: number) => void
 * }}
 */
export function createPilotPlayer(options) {
  const { element, csrf, mediaOrigin, Hls, enabledChannels, realLive, onFailure } = validateOptions(options);

  let generation = 0;
  let active = null;
  // Last lease this player owns or is about to replace. Rapid play calls are
  // serialized so each replacement builds on the generation the server issued.
  let latestLeaseRef = null;
  let planTail = Promise.resolve();

  function sameLeaseRef(left, right) {
    return Boolean(left && right && left.id === right.id && left.generation === right.generation);
  }

  function leaseRefOf(lease) {
    if (!lease) return null;
    const id = safeId(lease.id);
    const gen = lease.generation;
    if (!id || !Number.isSafeInteger(gen) || gen < 1) return null;
    return Object.freeze({ id, generation: gen });
  }

  function isCurrent(attempt) {
    return Boolean(attempt) && active === attempt && attempt.run === generation &&
      !attempt.stopped && !attempt.terminal;
  }

  function clearTimer(attempt, key) {
    const timer = attempt.timers[key];
    if (timer !== null) {
      clearTimeout(timer);
      attempt.timers[key] = null;
    }
  }

  function clearLeaseTimers(attempt) {
    clearTimer(attempt, 'renew');
    clearTimer(attempt, 'expire');
  }

  function scheduleAt(attempt, key, dueAt, callback) {
    clearTimer(attempt, key);
    const arm = () => {
      if (!isCurrent(attempt)) return;
      const remaining = dueAt - Date.now();
      if (remaining <= 0) {
        attempt.timers[key] = null;
        callback();
        return;
      }
      const wait = Math.min(remaining, MAX_TIMER_MS);
      attempt.timers[key] = setTimeout(() => {
        attempt.timers[key] = null;
        if (remaining > MAX_TIMER_MS) arm();
        else callback();
      }, wait);
    };
    arm();
  }

  function leaseDeadline(attempt) {
    let at = attempt.lease.expiresAt;
    let reason = 'lease_expired';
    const issuerExpiresAt = attempt.plan?.target?.issuerExpiresAt;
    if (Number.isSafeInteger(issuerExpiresAt) && issuerExpiresAt <= at) {
      at = issuerExpiresAt;
      reason = 'issuer_expired';
    }
    return { at, reason };
  }

  function settlePending(attempt, error = null) {
    if (!attempt.pending || attempt.pending.settled) return;
    attempt.pending.settled = true;
    if (error) attempt.pending.reject(error);
    else attempt.pending.resolve();
  }

  function abortControllers(attempt) {
    for (const controller of Array.from(attempt.controllers)) {
      try {
        controller.abort();
      } catch {
        // Cleanup is best-effort; the attempt is already terminal.
      }
    }
    attempt.controllers.clear();
  }

  function detachMediaListeners(attempt) {
    const listeners = attempt.mediaListeners;
    if (!listeners) return;
    attempt.mediaListeners = null;
    try { element.removeEventListener('playing', listeners.playing); } catch { /* ignore */ }
    try { element.removeEventListener('error', listeners.error); } catch { /* ignore */ }
    if (listeners.ended) {
      try { element.removeEventListener('ended', listeners.ended); } catch { /* ignore */ }
    }
  }

  function destroyHls(attempt) {
    const instance = attempt.hls;
    attempt.hls = null;
    if (!instance) return;
    try { instance.destroy(); } catch { /* isolated cleanup */ }
  }

  function cleanupMedia(attempt) {
    if (!attempt.mediaAttached) return;
    attempt.mediaAttached = false;
    destroyHls(attempt);
    try { element.pause(); } catch { /* ignore */ }
    try {
      if (typeof element.removeAttribute === 'function') element.removeAttribute('src');
      else element.src = '';
    } catch {
      try { element.src = ''; } catch { /* ignore */ }
    }
    try {
      if (typeof element.load === 'function') element.load();
    } catch { /* ignore */ }
  }

  function releaseLease(attempt, leaseRef, reason = 'stopped') {
    if (!attempt || !leaseRef) return Promise.resolve(false);
    const id = safeId(leaseRef.id);
    const gen = leaseRef.generation;
    if (!id || !Number.isSafeInteger(gen) || gen < 1) return Promise.resolve(false);
    if (attempt !== active && active && !active.stopped) {
      const heldByActive = sameLeaseRef(active.lease, leaseRef) ||
        (!active.replacementApplied && sameLeaseRef(active.replacesFrom, leaseRef));
      if (heldByActive) return Promise.resolve(false);
    }
    const key = `${id}\u0000${gen}`;
    const existing = attempt.released.get(key);
    if (existing) return existing;
    if (sameLeaseRef(latestLeaseRef, { id, generation: gen })) latestLeaseRef = null;

    const payload = { version: 2, lease: { id, generation: gen } };
    let request;
    try {
      request = postControl(API.stop, payload, {
        timeoutMs: STOP_TIMEOUT_MS,
        phase: 'stop',
      });
    } catch {
      request = Promise.reject(pilotError('control_unreachable', '同源 v2 控制面不可达', { phase: 'stop' }));
    }
    const pending = request
      .then(({ body }) => confirmedStop(body), () => false)
      .catch(() => false);
    attempt.released.set(key, pending);
    return pending;
  }

  function releasePromiseFor(attempt) {
    if (!attempt || attempt.released.size === 0) return Promise.resolve();
    return Promise.all(Array.from(attempt.released.values())).then(() => undefined, () => undefined);
  }

  function releaseOutcomeFor(attempt) {
    if (!attempt || attempt.released.size === 0) return Promise.resolve({ released: false });
    return Promise.all(Array.from(attempt.released.values()))
      .then((results) => ({ released: results.length > 0 && results.every(Boolean) }))
      .catch(() => ({ released: false }));
  }

  function currentReleasePromise(attempt) {
    return releasePromiseFor(attempt);
  }

  function emitFailure(attempt, error, wasCurrent) {
    if (typeof onFailure !== 'function' || !attempt || !wasCurrent) return;
    if (!attempt.playing || attempt.failureEmitted) return;
    const code = typeof error?.code === 'string' ? error.code : '';
    if (code === 'cancelled' || code === 'ended') return;
    attempt.failureEmitted = true;
    const payload = sanitizeFailure(error);
    try {
      const pending = onFailure(payload);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch {
      // A consumer callback failure must not affect cleanup or lease release.
    }
  }

  function terminateAttempt(attempt, error, { notifyFailure = true } = {}) {
    if (!attempt || attempt.terminal) return currentReleasePromise(attempt);
    const wasCurrent = active === attempt && attempt.run === generation;
    attempt.terminal = true;
    attempt.stopped = true;
    if (active === attempt) active = null;
    clearTimer(attempt, 'start');
    clearLeaseTimers(attempt);
    abortControllers(attempt);
    detachMediaListeners(attempt);
    cleanupMedia(attempt);
    if (attempt.lease) releaseLease(attempt, attempt.lease, error.code);
    if (attempt.replacesFrom && !attempt.replacementApplied) {
      releaseLease(attempt, attempt.replacesFrom, error.code);
    }
    settlePending(attempt, error);
    if (notifyFailure) emitFailure(attempt, error, wasCurrent);
    return currentReleasePromise(attempt);
  }

  function abandonAttemptForReplacement(attempt, error) {
    if (!attempt || attempt.terminal) return;
    attempt.terminal = true;
    attempt.stopped = true;
    if (active === attempt) active = null;
    clearTimer(attempt, 'start');
    clearLeaseTimers(attempt);
    abortControllers(attempt);
    detachMediaListeners(attempt);
    cleanupMedia(attempt);
    // latestLeaseRef hands the lease to the queued replacement. Clearing the
    // attempt's own refs prevents late catches from releasing that generation.
    attempt.lease = null;
    attempt.replacesFrom = null;
    settlePending(attempt, error);
  }

  function handlePlaying(attempt) {
    if (!isCurrent(attempt) || attempt.playing || !attempt.plan ||
        !attempt.mediaAttached || !attempt.playRequested) return;
    if (attempt.lease && Date.now() >= leaseDeadline(attempt).at) {
      const deadline = leaseDeadline(attempt);
      terminateAttempt(attempt, pilotError(deadline.reason, planMessage(deadline.reason), { phase: 'lease' }));
      return;
    }
    attempt.playing = true;
    clearTimer(attempt, 'start');
    if (attempt.mediaListeners) {
      const onEnded = () => handleEnded(attempt);
      attempt.mediaListeners.ended = onEnded;
      element.addEventListener('ended', onEnded);
    }
    settlePending(attempt);
  }

  function handleEnded(attempt) {
    if (!isCurrent(attempt) || !attempt.playing || !attempt.plan || !attempt.mediaAttached) return;
    terminateAttempt(attempt, pilotError('ended', '媒体已自然结束', { phase: 'ended' }), { notifyFailure: false });
  }

  function handleMediaError(attempt) {
    if (!isCurrent(attempt) || !attempt.plan || !attempt.mediaAttached) return;
    const code = mapElementError(element.error);
    terminateAttempt(attempt, pilotError(code, '媒体直连播放失败', { phase: 'media' }));
  }

  function attachMediaListeners(attempt) {
    if (attempt.mediaListeners) return;
    const onPlaying = () => handlePlaying(attempt);
    const onError = () => handleMediaError(attempt);
    attempt.mediaListeners = { playing: onPlaying, error: onError, ended: null };
    element.addEventListener('playing', onPlaying);
    element.addEventListener('error', onError);
  }

  function postControl(path, payload, optionsForRequest = {}) {
    const {
      attempt = null,
      timeoutMs = REQUEST_TIMEOUT_MS,
      onLateBody = null,
      phase = 'control',
      abortWithAttempt = true,
    } = optionsForRequest;

    return new Promise((resolve, reject) => {
      const AbortControllerImpl = globalThis.AbortController;
      if (typeof globalThis.fetch !== 'function' || typeof AbortControllerImpl !== 'function') {
        reject(pilotError('control_unreachable', '同源 v2 控制面不可用', { phase }));
        return;
      }

      const controller = new AbortControllerImpl();
      if (attempt && abortWithAttempt) attempt.controllers.add(controller);
      let done = false;
      let timedOut = false;
      let timer = null;

      const finish = (settle, value) => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        if (attempt) attempt.controllers.delete(controller);
        settle(value);
      };

      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch { /* ignore */ }
        finish(reject, pilotError('timeout', '同源 v2 控制面请求超时', { phase }));
      }, timeoutMs);

      let fetchPromise;
      try {
        fetchPromise = globalThis.fetch(path, {
          method: 'POST',
          mode: 'same-origin',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrf,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch {
        finish(reject, pilotError('control_unreachable', '同源 v2 控制面不可达', { phase }));
        return;
      }

      Promise.resolve(fetchPromise).then(async (response) => {
        let body = null;
        let parseFailed = false;
        try {
          if (response && typeof response.json === 'function') body = await response.json();
          else parseFailed = true;
        } catch {
          parseFailed = true;
        }

        const late = done || timedOut || !response ||
          (attempt !== null && !isCurrent(attempt));
        if (late) {
          if (!parseFailed && typeof onLateBody === 'function') {
            try { await onLateBody(body); } catch { /* control plane cleanup is best-effort */ }
          }
          if (!done) {
            finish(reject, attempt?.stopped
              ? pilotError('cancelled', '播放已取消', { phase })
              : pilotError('timeout', '同源 v2 控制面请求超时', { phase }));
          }
          return;
        }

        if (parseFailed) {
          finish(reject, response.ok
            ? pilotError('control_bad_response', '同源 v2 控制面响应无效', { phase })
            : httpFailure(response, null, phase));
          return;
        }
        if (!response.ok) {
          finish(reject, httpFailure(response, body, phase));
          return;
        }
        finish(resolve, { status: response.status, body });
      }, () => {
        if (done) return;
        if (timedOut) finish(reject, pilotError('timeout', '同源 v2 控制面请求超时', { phase }));
        else if (attempt?.stopped) finish(reject, pilotError('cancelled', '播放已取消', { phase }));
        else finish(reject, pilotError('control_unreachable', '同源 v2 控制面不可达', { phase }));
      });
    });
  }

  async function settleLatePlan(attempt, body) {
    const lease = extractLease(body);
    if (!lease) return;
    const handoff = !attempt.planBarrierReleased && active && active !== attempt &&
      !active.stopped && !active.terminal && active.run > attempt.run && !active.planDispatched;
    if (handoff) {
      latestLeaseRef = lease;
      return;
    }
    if (!attempt.lease) attempt.lease = lease;
    await releaseLease(attempt, lease, 'late');
  }

  function verifyPlanBinding(attempt, plan) {
    if (plan.requestId !== attempt.requestId) {
      throw pilotError('plan_binding_mismatch', '播放计划与当前请求不匹配', { phase: 'plan' });
    }
    if (plan.providerRevision !== PROVIDER_REVISION) {
      throw pilotError('plan_binding_mismatch', '播放计划来源修订不匹配', { phase: 'plan' });
    }
    if (plan.kind !== 'web-direct') {
      throw pilotError('plan_kind_not_allowed', '试点仅允许 web-direct 计划', { phase: 'plan' });
    }
    if (plan.target.engine !== attempt.spec.engine || plan.target.format !== attempt.spec.format) {
      throw pilotError('plan_binding_mismatch', '播放计划引擎或格式不匹配', { phase: 'plan' });
    }

    if (attempt.spec.real) {
      validateRealMediaUrl(plan.target.url, mediaOrigin, { absolute: true, phase: 'plan' });
      if (!Array.isArray(plan.target.mediaOrigins) ||
          plan.target.mediaOrigins.length !== 1 ||
          plan.target.mediaOrigins[0] !== mediaOrigin) {
        throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase: 'plan' });
      }
      return;
    }

    let parsed;
    try {
      parsed = new URL(plan.target.url);
    } catch {
      throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase: 'plan' });
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== mediaOrigin || parsed.username || parsed.password) {
      throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase: 'plan' });
    }

    const expectedUrl = mediaOrigin + attempt.spec.path;
    if (plan.target.url !== expectedUrl || parsed.href !== expectedUrl) {
      throw pilotError('plan_binding_mismatch', '播放计划媒体地址与试点项目不匹配', { phase: 'plan' });
    }
    if (!Array.isArray(plan.target.mediaOrigins) ||
        plan.target.mediaOrigins.length !== 1 ||
        plan.target.mediaOrigins[0] !== mediaOrigin) {
      throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase: 'plan' });
    }
  }

  async function verifyRealLiveHash(attempt, plan) {
    if (!attempt.spec.real || !realLive) return;
    const actual = await webCryptoSha256Hex(plan.target.url);
    if (!isCurrent(attempt)) return;
    if (actual !== realLive.urlSha256) {
      throw pilotError('plan_binding_mismatch', '真实直播媒体地址与预登记摘要不匹配', {
        phase: 'plan',
        reason: 'url_sha256_mismatch',
      });
    }
  }

  function applyPlan(attempt, rawPlan) {
    const checked = validatePlaybackPlan(rawPlan, { now: Date.now() });
    if (!checked.ok) {
      const lease = extractLease(rawPlan);
      if (lease) {
        attempt.lease = lease;
        releaseLease(attempt, lease, 'rejected');
      }
      throw pilotError(checked.reason || 'invalid_plan', planMessage(checked.reason), { phase: 'plan' });
    }

    const plan = checked.plan;
    if (plan.kind === 'unsupported') {
      throw pilotError(plan.reason, planMessage(plan.reason), {
        phase: 'plan',
        actions: plan.actions,
      });
    }
    if (plan.lease) attempt.lease = copyLease(plan.lease);
    if (attempt.replacesFrom) {
      if (!plan.lease) {
        throw pilotError('invalid_lease', '替换计划缺少租约', { phase: 'plan' });
      }
      if (plan.lease.id !== attempt.replacesFrom.id) {
        throw pilotError('invalid_lease', '替换租约必须保持相同 ID', { phase: 'plan' });
      }
      if (plan.lease.generation !== attempt.replacesFrom.generation + 1) {
        throw pilotError('late_lease', '替换租约代次必须为上一代加一', { phase: 'plan' });
      }
      attempt.replacementApplied = true;
    }
    if (plan.kind !== 'web-direct') {
      throw pilotError('plan_kind_not_allowed', '试点仅允许 web-direct 计划', { phase: 'plan' });
    }

    verifyPlanBinding(attempt, plan);

    const match = checkPlanForDevice(plan, attempt.capability);
    if (!match.ok) {
      throw pilotError(match.reason, planMessage(match.reason), { phase: 'plan' });
    }

    const freshAgain = validatePlaybackPlan(rawPlan, { now: Date.now() });
    if (!freshAgain.ok) {
      throw pilotError(freshAgain.reason || 'invalid_plan', planMessage(freshAgain.reason), { phase: 'plan' });
    }

    attempt.plan = plan;
    attempt.lease = copyLease(plan.lease);
    return plan;
  }

  function setupXhr(xhr, rawUrl) {
    if (xhr && typeof xhr === 'object') {
      try { xhr.withCredentials = false; } catch { /* ignore */ }
    }
    if (typeof rawUrl !== 'string' || !rawUrl) {
      throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase: 'media' });
    }
    let parsed;
    try {
      parsed = new URL(rawUrl, mediaOrigin);
    } catch {
      throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase: 'media' });
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== mediaOrigin || parsed.username || parsed.password) {
      throw pilotError('origin_not_allowed', UNSUPPORTED_REASONS.origin_not_allowed, { phase: 'media' });
    }
  }

  function setupRealXhr(xhr, rawUrl) {
    if (xhr && typeof xhr === 'object') {
      try { xhr.withCredentials = false; } catch { /* ignore */ }
    }
    validateRealMediaUrl(rawUrl, mediaOrigin, { phase: 'media' });
  }

  function startProgressive(attempt, url) {
    attempt.mediaAttached = true;
    try {
      element.crossOrigin = 'anonymous';
      element.src = url;
      if (typeof element.load === 'function') element.load();
    } catch {
      throw pilotError('playback_failed', '渐进媒体直连加载失败', { phase: 'media' });
    }

    attempt.playRequested = true;
    let playing;
    try {
      playing = element.play();
    } catch (error) {
      throw mapPlayRejection(error);
    }
    if (playing && typeof playing.then === 'function') {
      playing.catch((error) => {
        if (isCurrent(attempt) && !attempt.playing) {
          terminateAttempt(attempt, mapPlayRejection(error));
        }
      });
    }
  }

  function handleManifestParsed(attempt) {
    if (!isCurrent(attempt) || attempt.playRequested) return;
    if (attempt.lease && Date.now() >= leaseDeadline(attempt).at) {
      const deadline = leaseDeadline(attempt);
      terminateAttempt(attempt, pilotError(deadline.reason, planMessage(deadline.reason), { phase: 'lease' }));
      return;
    }
    attempt.playRequested = true;
    let playing;
    try {
      playing = element.play();
    } catch (error) {
      terminateAttempt(attempt, mapPlayRejection(error));
      return;
    }
    if (playing && typeof playing.then === 'function') {
      playing.catch((error) => {
        if (isCurrent(attempt) && !attempt.playing) {
          terminateAttempt(attempt, mapPlayRejection(error));
        }
      });
    }
  }

  function handleHlsError(attempt, data) {
    if (!isCurrent(attempt) || data?.fatal !== true) return;
    const code = mapHlsError(data);
    terminateAttempt(attempt, pilotError(code, 'HLS 直连播放失败', { phase: 'media' }));
  }

  function startHls(attempt, url) {
    attempt.mediaAttached = true;
    let instance;
    try {
      element.crossOrigin = 'anonymous';
      if (attempt.spec.real) {
        const RestrictedLoader = createRestrictedHlsLoader(mediaOrigin, () => isCurrent(attempt));
        instance = new Hls({
          enableWorker: false,
          autoStartLoad: true,
          testBandwidth: false,
          startLevel: 0,
          loader: RestrictedLoader,
          pLoader: RestrictedLoader,
          fLoader: RestrictedLoader,
          xhrSetup: (xhr, requestUrl) => setupRealXhr(xhr, requestUrl),
          manifestLoadingTimeOut: 6000,
          manifestLoadingMaxRetry: 0,
          levelLoadingTimeOut: 6000,
          levelLoadingMaxRetry: 0,
          fragLoadingTimeOut: 6000,
          fragLoadingMaxRetry: 0,
          maxBufferLength: 10,
          backBufferLength: 0,
          lowLatencyMode: false,
        });
      } else {
        instance = new Hls({
          xhrSetup: (xhr, requestUrl) => setupXhr(xhr, requestUrl),
        });
      }
    } catch {
      throw pilotError('hls_unavailable', 'Hls.js 初始化失败', { phase: 'media' });
    }
    attempt.hls = instance;
    if (typeof instance.on !== 'function' || typeof instance.attachMedia !== 'function' ||
        typeof instance.loadSource !== 'function' || typeof instance.destroy !== 'function') {
      throw pilotError('hls_unavailable', '注入的 Hls.js 接口不完整', { phase: 'media' });
    }

    const hlsEvents = Hls.Events && typeof Hls.Events === 'object' ? Hls.Events : {};
    const errorEvent = typeof hlsEvents.ERROR === 'string' ? hlsEvents.ERROR : 'hlsError';
    const parsedEvent = typeof hlsEvents.MANIFEST_PARSED === 'string'
      ? hlsEvents.MANIFEST_PARSED
      : 'hlsManifestParsed';

    try {
      instance.on(errorEvent, (_event, data) => handleHlsError(attempt, data));
      instance.on(parsedEvent, () => handleManifestParsed(attempt));
      instance.attachMedia(element);
      instance.loadSource(url);
    } catch {
      throw pilotError('hls_unavailable', 'Hls.js 启动失败', { phase: 'media' });
    }
  }

  async function renewLease(attempt) {
    if (!isCurrent(attempt) || !attempt.lease || !attempt.plan || attempt.renewing) return;
    const now = Date.now();
    const deadline = leaseDeadline(attempt);
    if (now >= deadline.at) {
      terminateAttempt(attempt, pilotError(deadline.reason, planMessage(deadline.reason), { phase: 'lease' }));
      return;
    }

    const currentLease = attempt.lease;
    attempt.renewing = true;
    try {
      const { body } = await postControl(API.renew, {
        version: 2,
        lease: { id: currentLease.id, generation: currentLease.generation },
      }, {
        attempt,
        timeoutMs: REQUEST_TIMEOUT_MS,
        phase: 'renew',
      });
      if (!isCurrent(attempt)) return;

      const lease = isObject(body) ? body.lease : null;
      if (!isObject(body) || body.version !== 2 || !isObject(lease)) {
        throw pilotError('invalid_renewal', '租约续期响应无效', { phase: 'renew' });
      }
      if (safeId(lease.id) !== currentLease.id || lease.generation !== currentLease.generation) {
        throw pilotError('lease_mismatch', '租约续期绑定不匹配', { phase: 'renew' });
      }
      const renewedAt = Date.now();
      if (!Number.isSafeInteger(lease.expiresAt) || !Number.isSafeInteger(lease.renewAfter) ||
          lease.expiresAt <= renewedAt || lease.renewAfter >= lease.expiresAt ||
          lease.renewAfter <= renewedAt ||
          lease.expiresAt < currentLease.expiresAt ||
          lease.renewAfter < currentLease.renewAfter) {
        throw pilotError('invalid_renewal', '租约续期时间窗口无效', { phase: 'renew' });
      }
      const issuerExpiresAt = attempt.plan.target.issuerExpiresAt;
      if (Number.isSafeInteger(issuerExpiresAt) && lease.expiresAt > issuerExpiresAt) {
        throw pilotError('issuer_expired', '租约续期不能越过来源有效期', { phase: 'renew' });
      }

      attempt.lease = copyLease(lease);
      scheduleLease(attempt);
    } catch (error) {
      if (!isCurrent(attempt)) return;
      const failure = error?.name === 'PilotPlayerError'
        ? error
        : pilotError('renew_failed', '租约续期失败', { phase: 'renew' });
      terminateAttempt(attempt, failure);
    } finally {
      attempt.renewing = false;
    }
  }

  function scheduleLease(attempt) {
    clearLeaseTimers(attempt);
    if (!isCurrent(attempt) || !attempt.lease || !attempt.plan) return;

    const now = Date.now();
    const deadline = leaseDeadline(attempt);
    if (now >= deadline.at) {
      terminateAttempt(attempt, pilotError(deadline.reason, planMessage(deadline.reason), { phase: 'lease' }));
      return;
    }

    scheduleAt(attempt, 'expire', deadline.at, () => {
      if (!isCurrent(attempt)) return;
      const currentDeadline = leaseDeadline(attempt);
      if (Date.now() >= currentDeadline.at) {
        terminateAttempt(attempt, pilotError(currentDeadline.reason, planMessage(currentDeadline.reason), { phase: 'lease' }));
      } else {
        scheduleLease(attempt);
      }
    });

    if (attempt.lease.renewAfter < deadline.at) {
      scheduleAt(attempt, 'renew', attempt.lease.renewAfter, () => {
        if (isCurrent(attempt)) void renewLease(attempt);
      });
    }
  }

  async function runAttempt(attempt, previousPlan) {
    try {
      await previousPlan;
      if (!isCurrent(attempt)) return;

      attempt.replacesFrom = leaseRefOf(latestLeaseRef);
      attempt.planDispatched = true;
      const requestBody = createPlanRequest(
        attempt.itemId,
        attempt.requestId,
        attempt.capability.device,
        attempt.replacesFrom,
      );

      try {
        const result = await postControl(API.plans, requestBody, {
          attempt,
          timeoutMs: REQUEST_TIMEOUT_MS,
          phase: 'plan',
          onLateBody: (body) => settleLatePlan(attempt, body),
          abortWithAttempt: false,
        });
        if (!isCurrent(attempt)) {
          await settleLatePlan(attempt, result.body);
          return;
        }

        const plan = applyPlan(attempt, result.body);
        if (!isCurrent(attempt)) return;

        const leaseRef = leaseRefOf(plan.lease);
        if (leaseRef) latestLeaseRef = leaseRef;

        if (attempt.spec.real) {
          await verifyRealLiveHash(attempt, plan);
          if (!isCurrent(attempt)) return;
        }

        scheduleLease(attempt);
        if (!isCurrent(attempt)) return;

        if (attempt.spec.engine === 'html-media') startProgressive(attempt, plan.target.url);
        else startHls(attempt, plan.target.url);
      } catch (error) {
        if (!isCurrent(attempt)) return;
        const failure = error?.name === 'PilotPlayerError'
          ? error
          : pilotError('playback_failed', '直连试点播放失败', { phase: 'plan' });
        terminateAttempt(attempt, failure);
      }
    } finally {
      attempt.planBarrierReleased = true;
      attempt.releasePlan();
    }
  }

  function play(itemId) {
    let spec;
    let capability;
    try {
      spec = resolveItem(itemId, enabledChannels, realLive);
      capability = snapshotForItem(spec, element, Hls);
    } catch (error) {
      return Promise.reject(error);
    }

    const previous = active;
    if (previous) {
      abandonAttemptForReplacement(previous, pilotError('cancelled', '播放已由新请求取代', { phase: 'replace' }));
    }

    const attempt = {
      run: ++generation,
      itemId: spec.itemId,
      spec,
      capability,
      requestId: newRequestId(spec.itemId),
      plan: null,
      lease: null,
      replacesFrom: null,
      replacementApplied: false,
      planDispatched: false,
      planBarrierReleased: false,
      releasePlan: () => {},
      stopped: false,
      terminal: false,
      playing: false,
      playRequested: false,
      renewing: false,
      mediaAttached: false,
      mediaListeners: null,
      hls: null,
      controllers: new Set(),
      timers: { start: null, renew: null, expire: null },
      released: new Map(),
      pending: null,
      failureEmitted: false,
    };
    active = attempt;

    let resolvePlay;
    let rejectPlay;
    const promise = new Promise((resolve, reject) => {
      resolvePlay = resolve;
      rejectPlay = reject;
    });
    attempt.pending = { resolve: resolvePlay, reject: rejectPlay, settled: false };

    let releasePlan;
    const planBarrier = new Promise((resolve) => { releasePlan = resolve; });
    attempt.releasePlan = releasePlan;
    const previousPlan = planTail;
    planTail = planBarrier;

    attachMediaListeners(attempt);
    attempt.timers.start = setTimeout(() => {
      if (!isCurrent(attempt)) return;
      attempt.timers.start = null;
      terminateAttempt(attempt, pilotError('timeout', '等待媒体进入 playing 超时', { phase: 'start' }));
    }, START_TIMEOUT_MS);

    void runAttempt(attempt, previousPlan);
    return promise;
  }

  function stop(options) {
    const reportRelease = isObject(options) && options.reportRelease === true;
    const previous = active;
    if (!previous) return Promise.resolve(reportRelease ? { released: false } : undefined);
    terminateAttempt(previous, pilotError('cancelled', '播放已取消', { phase: 'stop' }), { notifyFailure: false });
    if (!reportRelease) return currentReleasePromise(previous);
    return releaseOutcomeFor(previous);
  }

  function seek(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      throw pilotError('invalid_seek', '定位时间必须是非负有限秒数', { phase: 'seek' });
    }
    const attempt = active;
    if (!attempt || !attempt.plan || attempt.stopped) {
      throw pilotError('not_playing', '当前没有可定位的播放', { phase: 'seek' });
    }
    if (attempt.lease) {
      const deadline = leaseDeadline(attempt);
      if (Date.now() >= deadline.at) {
        const failure = pilotError(deadline.reason, planMessage(deadline.reason), { phase: 'lease' });
        terminateAttempt(attempt, failure);
        throw failure;
      }
    }
    try {
      element.currentTime = seconds;
    } catch {
      throw pilotError('seek_failed', '媒体定位失败', { phase: 'seek' });
    }
  }

  return Object.freeze({ play, stop, seek });
}
