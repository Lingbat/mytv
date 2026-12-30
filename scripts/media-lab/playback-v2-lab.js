// Offline PlaybackPlan v2 lab. Kept under scripts/ so production builds never
// publish or load it. No network, media element, proxy fallback, or storage.

export const UNSUPPORTED_REASONS = Object.freeze({
  strict_direct_unavailable: '此来源无法在不探测或中转媒体的情况下直连',
  format_unsupported: '当前终端不支持此媒体格式',
  codec_unsupported: '当前终端不支持所需的编解码器',
  cors_unavailable: '来源未提供浏览器直连所需的跨域许可',
  https_required: '直连媒体必须使用 HTTPS',
  origin_not_allowed: '媒体地址不在本计划允许的来源中',
  provider_credentials_required: '此来源需要私有凭据，无法匿名直连',
  transform_required: '此来源需要地址改写或媒体变换',
  official_player_required: '此内容只能通过已审核的官方播放器打开',
  native_client_required: '此内容需要在具备原生播放能力的客户端打开',
  private_revocation_unavailable: '此私密来源无法保证立即撤销',
});

export const UNSUPPORTED_ACTIONS = Object.freeze({
  choose_another_stream: '选择其他线路',
  request_official_player: '申请官方播放器入口',
  use_native_client: '在原生客户端打开',
  refresh_catalog: '刷新目录',
});

const KINDS = new Set(['web-direct', 'native-direct', 'official-player']);
const REASONS = new Set(Object.keys(UNSUPPORTED_REASONS));
const ACTIONS = new Set(Object.keys(UNSUPPORTED_ACTIONS));
const FORMATS = new Set(['hls', 'progressive']);
const ENGINES = new Set(['html-media', 'mse', 'native-player']);
const CAPABILITY_NAMES = new Set(['anonymous-cors', 'user-gesture-launch']);
const UNSAFE_TARGET_FIELDS = ['headers', 'header', 'cookie', 'cookies', 'authorization', 'credentials', 'referer'];

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

export const CONTRACT_EXAMPLES = deepFreeze({
  webDirectPlan: {
    version: 2, mediaPolicy: 'strict-direct', planId: 'plan-example-1', requestId: 'req-example-1',
    providerRevision: 'rev-7', issuedAt: 1893456000000, kind: 'web-direct', startBefore: 1893456060000,
    lease: { id: 'lease-example-1', generation: 1, expiresAt: 1893456120000, renewAfter: 1893456060000 },
    target: {
      engine: 'mse', url: 'https://media.example/live/index.m3u8', format: 'hls',
      mediaOrigins: ['https://media.example', 'https://segments.example'], issuerExpiresAt: 1893456300000,
    },
  },
  officialPlayerPlan: {
    version: 2, mediaPolicy: 'strict-direct', planId: 'plan-example-official-1', requestId: 'req-example-1',
    providerRevision: 'rev-7', issuedAt: 1893456000000, kind: 'official-player', startBefore: 1893456060000,
    launch: { url: 'https://official.example/watch/event-33', requiresUserGesture: true },
  },
  unsupportedPlan: {
    version: 2, mediaPolicy: 'strict-direct', planId: 'plan-example-unsupported-1', requestId: 'req-example-1',
    providerRevision: 'rev-7', issuedAt: 1893456000000, kind: 'unsupported',
    reason: 'codec_unsupported', actions: ['choose_another_stream', 'use_native_client'],
  },
});

class ContractError extends Error {
  constructor(code, field) {
    super(code);
    this.code = code;
    this.field = field || null;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const fail = (code, field) => { throw new ContractError(code, field); };
const safeInt = (value) => Number.isSafeInteger(value) && value >= 0;

function text(value, max = 256) {
  return typeof value === 'string' && value && value.length <= max &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) ? value : '';
}

function requireId(value, field) {
  const id = text(value);
  if (!id) fail('invalid_plan', field);
  return id;
}

function requireTime(value, field) {
  if (!safeInt(value)) fail('invalid_plan', field);
  return value;
}

function uniqueList(value, allowed, field) {
  if (!Array.isArray(value)) fail('invalid_device', field);
  const seen = new Set();
  const out = value.map((raw) => {
    const item = text(raw, 128);
    if (!item || !allowed.has(item) || seen.has(item)) fail('invalid_device', field);
    seen.add(item);
    return item;
  });
  return Object.freeze(out);
}

function codecList(value, field = 'codecs') {
  if (!Array.isArray(value)) fail('invalid_plan', field);
  const seen = new Set();
  return Object.freeze(value.map((raw) => {
    const item = text(raw, 128);
    if (!item || seen.has(item)) fail('invalid_plan', field);
    seen.add(item);
    return item;
  }));
}

function rejectFields(value, fields, code, field) {
  if (isObject(value) && fields.some((key) => hasOwn(value, key))) fail(code, field);
}

const OFFICIAL_SECRET_PARAM = /(token|session|ticket|sig|signature|auth|key|handle)/i;

function containsNestedAddress(value) {
  let candidate = String(value).trim();
  for (let depth = 0; depth < 3; depth += 1) {
    if (!candidate) return false;
    const normalized = candidate.replace(/\\/g, '/');
    if (normalized.includes('//') || /^[a-z][a-z0-9+.-]*:/i.test(normalized)) return true;
    let decoded;
    try { decoded = decodeURIComponent(candidate); } catch { return false; }
    if (decoded === candidate) return false;
    candidate = decoded.trim();
  }
  const normalized = candidate.replace(/\\/g, '/');
  return normalized.includes('//') || /^[a-z][a-z0-9+.-]*:/i.test(normalized);
}

function officialUrlIsSafe(value) {
  if (typeof value !== 'string' || value.includes('#')) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return false;
  if (containsNestedAddress(url.pathname)) return false;
  for (const [key, param] of url.searchParams) {
    if (OFFICIAL_SECRET_PARAM.test(key) || containsNestedAddress(param)) return false;
  }
  return true;
}

function httpsUrl(value, field) {
  const raw = text(value, 4096);
  if (!raw) fail('invalid_target', field);
  let url;
  try { url = new URL(raw); } catch { fail('invalid_target', field); }
  if (url.protocol !== 'https:') fail('https_required', field);
  if (url.username || url.password) fail('invalid_target', field);
  return url;
}

function exactOrigin(value, field) {
  const raw = text(value, 512);
  let url;
  try { url = new URL(raw); } catch { fail('invalid_target', field); }
  if (!raw || url.protocol !== 'https:' || url.origin !== raw || url.username || url.password) {
    fail('invalid_target', field);
  }
  return raw;
}

function normalizeDevice(value) {
  if (!isObject(value)) fail('invalid_device', 'device');
  if (value.version !== 1) fail('unknown_device_version', 'device.version');
  if (value.platform !== 'web' && value.platform !== 'native') fail('invalid_device', 'device.platform');
  if (!ENGINES.has(value.engine)) fail('invalid_device', 'device.engine');
  if ((value.platform === 'web') === (value.engine === 'native-player')) fail('invalid_device', 'device.engine');
  return deepFreeze({
    version: 1,
    platform: value.platform,
    engine: value.engine,
    formats: uniqueList(value.formats, FORMATS, 'device.formats'),
    codecs: (() => { try { return codecList(value.codecs, 'device.codecs'); } catch { fail('invalid_device', 'device.codecs'); } })(),
    capabilities: uniqueList(value.capabilities, CAPABILITY_NAMES, 'device.capabilities'),
  });
}

function attempt(task) {
  try { return { ok: true, value: task() }; }
  catch (error) {
    if (error instanceof ContractError) return { ok: false, reason: error.code, field: error.field };
    throw error;
  }
}

function safeProbe(probe, ...args) {
  try { return probe(...args); } catch { return ''; }
}

/** Capture DeviceCapabilitiesV1 on demand, keeping native and script HLS separate. */
export function snapshotCapabilities(options = {}) {
  const input = isObject(options) ? options : {};
  const platform = input.platform === undefined ? 'web' : input.platform;
  if (platform !== 'web' && platform !== 'native') fail('invalid_device', 'platform');

  let mediaElement = hasOwn(input, 'mediaElement') ? input.mediaElement : null;
  if (!hasOwn(input, 'mediaElement') && globalThis.document?.createElement) {
    try { mediaElement = globalThis.document.createElement('video'); } catch { /* unavailable */ }
  }
  const canPlay = (mime) => typeof input.canPlayType === 'function'
    ? safeProbe(input.canPlayType, mime)
    : mediaElement?.canPlayType ? safeProbe((type) => mediaElement.canPlayType(type), mime) : '';

  let nativeHls = false;
  let scriptHls = false;
  let formats = [];
  if (platform === 'native') {
    const player = isObject(input.nativePlayer) ? input.nativePlayer : {};
    formats = uniqueList(input.formats ?? player.formats ?? [], FORMATS, 'formats');
    nativeHls = formats.includes('hls');
  } else {
    nativeHls = typeof input.nativeHls === 'boolean'
      ? input.nativeHls
      : Boolean(canPlay('application/vnd.apple.mpegurl') || canPlay('application/x-mpegURL'));
    const probe = input.scriptHls ?? globalThis.Hls;
    scriptHls = typeof input.scriptHls === 'boolean'
      ? input.scriptHls
      : Boolean(probe && typeof probe.isSupported === 'function' && safeProbe(() => probe.isSupported()));
    const progressive = typeof input.progressive === 'boolean'
      ? input.progressive
      : ['video/mp4', 'video/webm', 'audio/mp4', 'audio/mpeg'].some((mime) => Boolean(canPlay(mime)));
    formats = input.formats !== undefined
      ? uniqueList(input.formats, FORMATS, 'formats')
      : [...(nativeHls || scriptHls ? ['hls'] : []), ...(progressive ? ['progressive'] : [])];
  }

  const source = platform === 'native' && isObject(input.nativePlayer) ? input.nativePlayer : {};
  const codecs = (() => { try { return codecList(input.codecs ?? source.codecs ?? [], 'codecs'); } catch { fail('invalid_device', 'codecs'); } })();
  const capabilities = uniqueList(input.capabilities ?? [], CAPABILITY_NAMES, 'capabilities');
  const mse = typeof input.mse === 'boolean' ? input.mse
    : typeof (hasOwn(input, 'MediaSource') ? input.MediaSource : globalThis.MediaSource) === 'function';
  const preferNative = input.preferNativeHls === true || input.hlsPreference === 'native';
  const strategy = !formats.includes('hls') ? 'none'
    : preferNative && nativeHls ? 'native'
      : scriptHls ? 'script' : nativeHls ? 'native' : 'none';
  let engine = input.engine;
  if (engine !== undefined && !ENGINES.has(engine)) fail('invalid_device', 'engine');
  if (platform === 'native') {
    if (engine !== undefined && engine !== 'native-player') fail('invalid_device', 'engine');
    engine = 'native-player';
  } else if (!engine) {
    engine = strategy === 'script' || (mse && input.preferMse === true) ? 'mse' : 'html-media';
  } else if (engine === 'native-player') {
    fail('invalid_device', 'engine');
  }

  const device = normalizeDevice({
    version: 1, platform, engine, formats, codecs, capabilities,
  });
  return deepFreeze({
    device,
    hls: {
      native: nativeHls,
      script: scriptHls,
      strategy: platform === 'native' && nativeHls ? 'native' : strategy,
    },
  });
}

function parseTarget(value, kind, issuedAt) {
  if (!isObject(value)) fail('invalid_target', 'target');
  rejectFields(value, UNSAFE_TARGET_FIELDS, 'invalid_target', 'target');
  if (!ENGINES.has(value.engine)) fail('invalid_target', 'target.engine');
  if (kind === 'native-direct' ? value.engine !== 'native-player'
    : value.engine === 'native-player') fail('invalid_target', 'target.engine');
  if (!FORMATS.has(value.format)) fail('invalid_target', 'target.format');
  const url = httpsUrl(value.url, 'target.url');
  if (!Array.isArray(value.mediaOrigins) || !value.mediaOrigins.length) fail('invalid_target', 'target.mediaOrigins');
  const seen = new Set();
  const origins = value.mediaOrigins.map((raw, index) => {
    const origin = exactOrigin(raw, `target.mediaOrigins[${index}]`);
    if (seen.has(origin)) fail('invalid_target', 'target.mediaOrigins');
    seen.add(origin);
    return origin;
  });
  if (!seen.has(url.origin)) fail('origin_not_allowed', 'target.mediaOrigins');
  const target = { engine: value.engine, url: text(value.url, 4096), format: value.format, mediaOrigins: Object.freeze(origins) };
  if (value.mime !== undefined) {
    const mime = text(value.mime, 128);
    if (!mime) fail('invalid_target', 'target.mime');
    target.mime = mime;
  }
  if (value.codecs !== undefined) target.codecs = codecList(value.codecs, 'target.codecs');
  if (value.issuerExpiresAt !== undefined) {
    const expires = requireTime(value.issuerExpiresAt, 'target.issuerExpiresAt');
    if (expires <= issuedAt) fail('invalid_target', 'target.issuerExpiresAt');
    target.issuerExpiresAt = expires;
  }
  return deepFreeze(target);
}

function parsePlan(value) {
  if (!isObject(value)) fail('invalid_plan');
  if (value.version !== 2) fail('unknown_version', 'version');
  if (value.mediaPolicy !== 'strict-direct') fail('unsupported_media_policy', 'mediaPolicy');
  if (!KINDS.has(value.kind) && value.kind !== 'unsupported') fail('unknown_kind', 'kind');
  const base = {
    version: 2, mediaPolicy: 'strict-direct',
    planId: requireId(value.planId, 'planId'), requestId: requireId(value.requestId, 'requestId'),
    providerRevision: requireId(value.providerRevision, 'providerRevision'),
    issuedAt: requireTime(value.issuedAt, 'issuedAt'), kind: value.kind,
  };

  if (KINDS.has(value.kind) && value.kind !== 'official-player') {
    for (const field of ['launch', 'reason', 'actions']) if (hasOwn(value, field)) fail('invalid_plan', field);
    const startBefore = requireTime(value.startBefore, 'startBefore');
    if (startBefore <= base.issuedAt) fail('invalid_plan', 'startBefore');
    if (!isObject(value.lease)) fail('invalid_plan', 'lease');
    const lease = {
      id: requireId(value.lease.id, 'lease.id'),
      generation: Number.isSafeInteger(value.lease.generation) && value.lease.generation >= 1 ? value.lease.generation : fail('invalid_plan', 'lease.generation'),
      expiresAt: requireTime(value.lease.expiresAt, 'lease.expiresAt'),
      renewAfter: requireTime(value.lease.renewAfter, 'lease.renewAfter'),
    };
    if (lease.expiresAt <= base.issuedAt || lease.renewAfter < base.issuedAt || lease.renewAfter > lease.expiresAt || startBefore > lease.expiresAt) {
      fail('invalid_plan', 'lease');
    }
    const target = parseTarget(value.target, value.kind, base.issuedAt);
    if (target.issuerExpiresAt !== undefined && startBefore > target.issuerExpiresAt) fail('invalid_plan', 'startBefore');
    return { ...base, startBefore, lease: Object.freeze(lease), target };
  }

  if (value.kind === 'official-player') {
    for (const field of ['lease', 'target', 'reason', 'actions']) if (hasOwn(value, field)) fail('invalid_plan', field);
    const startBefore = requireTime(value.startBefore, 'startBefore');
    if (startBefore <= base.issuedAt) fail('invalid_plan', 'startBefore');
    if (!isObject(value.launch) || value.launch.requiresUserGesture !== true) fail('invalid_plan', 'launch');
    httpsUrl(value.launch.url, 'launch.url');
    if (!officialUrlIsSafe(value.launch.url)) fail('origin_not_allowed', 'launch.url');
    return { ...base, startBefore, launch: { url: text(value.launch.url, 4096), requiresUserGesture: true } };
  }

  for (const field of ['startBefore', 'lease', 'target', 'launch']) if (hasOwn(value, field)) fail('invalid_plan', field);
  if (!REASONS.has(value.reason)) fail('unknown_reason', 'reason');
  if (!Array.isArray(value.actions)) fail('invalid_plan', 'actions');
  const seen = new Set();
  const actions = value.actions.map((raw, index) => {
    if (!ACTIONS.has(raw) || seen.has(raw)) fail('unknown_action', `actions[${index}]`);
    seen.add(raw);
    return raw;
  });
  return { ...base, reason: value.reason, actions: Object.freeze(actions) };
}

function fresh(plan, now) {
  if (plan.kind === 'web-direct' || plan.kind === 'native-direct') {
    if (now >= plan.lease.expiresAt) fail('lease_expired', 'lease.expiresAt');
    if (plan.target.issuerExpiresAt !== undefined && now >= plan.target.issuerExpiresAt) fail('issuer_expired', 'target.issuerExpiresAt');
  }
  if (plan.kind !== 'unsupported' && now >= plan.startBefore) fail('plan_expired', 'startBefore');
}

/** Validate a PlaybackPlan v2 response and freshness against a fixed or current clock. */
export function validatePlaybackPlan(value, options = {}) {
  const now = options && options.now !== undefined ? options.now : Date.now();
  const outcome = attempt(() => {
    if (!safeInt(now)) fail('invalid_clock');
    const plan = deepFreeze(parsePlan(value));
    fresh(plan, now);
    return plan;
  });
  return outcome.ok ? deepFreeze({ ok: true, plan: outcome.value }) : deepFreeze(outcome);
}

function asCapabilities(value) {
  if (isObject(value) && isObject(value.device)) return value;
  if (isObject(value) && value.version === 1) {
    const device = normalizeDevice(value);
    const native = device.formats.includes('hls') && (device.engine === 'native-player' || (device.platform === 'web' && device.engine === 'html-media'));
    const script = device.formats.includes('hls') && device.platform === 'web' && device.engine === 'mse';
    return deepFreeze({ device, hls: { native, script, strategy: script ? 'script' : native ? 'native' : 'none' } });
  }
  return snapshotCapabilities(value);
}

function pathFor(engine, format) {
  return engine === 'mse' ? (format === 'hls' ? 'script-hls' : 'mse-progressive')
    : format === 'hls' ? 'native-hls' : 'native-progressive';
}

/** Verify a validated plan against the local engine, formats, and codecs. */
export function checkPlanForDevice(plan, capability) {
  const snapshot = asCapabilities(capability);
  const { device, hls } = snapshot;
  if (plan.kind === 'unsupported') return deepFreeze({ ok: true, playable: false, path: null });
  if (plan.kind === 'official-player') return deepFreeze({ ok: true, playable: false, path: null, requiresUserGesture: true });
  if (plan.kind === 'web-direct') {
    if (device.platform !== 'web' || device.engine !== plan.target.engine) {
      return deepFreeze({ ok: false, reason: device.platform !== 'web' ? 'device_mismatch' : 'engine_mismatch' });
    }
  } else if (device.platform !== 'native' || device.engine !== 'native-player') {
    return deepFreeze({ ok: false, reason: 'native_client_required' });
  }
  if (!device.formats.includes(plan.target.format)) return deepFreeze({ ok: false, reason: 'format_unsupported' });
  if (plan.kind === 'web-direct' && plan.target.format === 'hls' && ((plan.target.engine === 'html-media' && !hls.native) || (plan.target.engine === 'mse' && !hls.script))) {
    return deepFreeze({ ok: false, reason: 'format_unsupported' });
  }
  if (plan.target.codecs?.length) {
    const available = new Set(device.codecs.map((codec) => codec.toLowerCase()));
    if (!device.codecs.length || !plan.target.codecs.every((codec) => available.has(codec.toLowerCase()))) {
      return deepFreeze({ ok: false, reason: 'codec_unsupported' });
    }
  }
  return deepFreeze({ ok: true, playable: true, path: pathFor(plan.target.engine, plan.target.format) });
}

const DIAGNOSTIC_RESULTS = new Set(['success', 'unsupported', 'rejected', 'cancelled', 'expired', 'stopped', 'recovered', 'failed', 'unknown']);
const DIAGNOSTIC_BRANCHES = new Set(['web-direct', 'native-direct', 'official-player', 'unsupported', 'none', 'unknown']);
const DIAGNOSTIC_PROTOCOLS = new Set(['hls', 'progressive', 'none', 'unknown']);

function diagnosticRecord(value) {
  const source = isObject(value) ? value : {};
  const duration = Number.isFinite(source.durationMs) && source.durationMs >= 0 ? source.durationMs : NaN;
  const bucket = !Number.isFinite(duration) ? 'unknown'
    : duration < 100 ? '0-99ms' : duration < 500 ? '100-499ms' : duration < 2000 ? '500-1999ms' : '2000ms+';
  const deviceType = source.platform === 'native' && source.engine === 'native-player' ? 'native-player'
    : source.platform === 'web' && source.engine === 'html-media' ? 'web-html-media'
      : source.platform === 'web' && source.engine === 'mse' ? 'web-mse' : 'unknown';
  return deepFreeze({
    result: DIAGNOSTIC_RESULTS.has(source.result) ? source.result : 'unknown',
    branch: DIAGNOSTIC_BRANCHES.has(source.branch) ? source.branch : 'unknown',
    protocol: DIAGNOSTIC_PROTOCOLS.has(source.protocol) ? source.protocol : 'unknown',
    durationBucket: bucket,
    deviceType,
  });
}

/** Optional in-memory diagnostics; disabled by default and rebuilt from an allowlist. */
export function createSanitizedDiagnostics(options = {}) {
  const input = isObject(options) ? options : {};
  const enabled = input.enabled === true;
  const now = typeof input.now === 'function' ? input.now : () => Date.now();
  const retentionMs = Number.isFinite(input.retentionMs) && input.retentionMs > 0 ? Math.min(Math.floor(input.retentionMs), 86_400_000) : 300_000;
  const limit = Number.isFinite(input.limit) && input.limit > 0 ? Math.min(Math.floor(input.limit), 500) : 100;
  const entries = [];
  const prune = () => { const at = now(); while (entries.length && entries[0].expiresAt <= at) entries.shift(); };
  return Object.freeze({
    enabled,
    record(value) {
      if (!enabled) return null;
      const record = diagnosticRecord(value);
      prune();
      entries.push({ value: record, expiresAt: now() + retentionMs });
      while (entries.length > limit) entries.shift();
      if (typeof input.sink === 'function') { try { input.sink(record); } catch { /* isolated */ } }
      return record;
    },
    list() { if (!enabled) return []; prune(); return entries.map((entry) => entry.value); },
    clear() { entries.length = 0; },
  });
}

const emptyState = () => ({
  phase: 'idle', kind: null, engine: null, format: null, path: null, reason: null,
  actions: Object.freeze([]), message: null, requiresUserGesture: false,
  needsReacquire: false, foreground: true, generation: 0,
});

function callEngine(engine, context) {
  if (typeof engine === 'function') return engine(context);
  if (isObject(engine) && typeof engine.load === 'function') return engine.load(context);
  return Promise.resolve({ synthetic: true });
}

function stopHandle(handle, reason) {
  if (!isObject(handle)) return;
  for (const method of ['stop', 'destroy']) {
    if (typeof handle[method] === 'function') { try { handle[method](reason); } catch { /* isolated */ } }
  }
}

/** Offline synthetic adapter with injected engines, generation checks, and focus restore. */
export function createSyntheticPlayerAdapter(options = {}) {
  const input = isObject(options) ? options : {};
  const capabilities = input.capabilitySnapshot !== undefined
    ? asCapabilities(input.capabilitySnapshot)
    : input.device !== undefined ? asCapabilities(input.device)
      : snapshotCapabilities(input.environment ?? input);
  const { device } = capabilities;
  const engines = isObject(input.engines) ? input.engines : {};
  const clock = typeof input.now === 'function' ? input.now : () => Date.now();
  const trigger = hasOwn(input, 'trigger') ? input.trigger : null;
  const restoreOnExit = input.restoreFocusOnExit !== false;
  const releaseLease = typeof input.releaseLease === 'function' ? input.releaseLease : null;
  const diagnostics = input.diagnostics?.record
    ? input.diagnostics
    : createSanitizedDiagnostics(input.diagnostics === true ? { enabled: true, now: clock }
      : isObject(input.diagnostics) ? { ...input.diagnostics, now: clock }
        : { enabled: false, now: clock });

  let state = deepFreeze(emptyState());
  let generation = 0;
  let active = null;

  function emit(patch) {
    state = deepFreeze({ ...state, ...patch, generation });
    return state;
  }

  function restoreFocus(target) {
    for (const candidate of [target, trigger]) {
      if (!candidate || candidate.isConnected === false || typeof candidate.focus !== 'function') continue;
      try { candidate.focus({ preventScroll: true }); return true; } catch { /* try fallback */ }
    }
    return false;
  }

  function report(result, plan, engine, startedAt) {
    diagnostics.record({
      result, branch: plan?.kind ?? 'none', protocol: plan?.target?.format ?? 'none',
      platform: device.platform, engine: engine ?? plan?.target?.engine ?? device.engine,
      durationMs: startedAt === undefined ? undefined : Math.max(0, clock() - startedAt),
    });
  }

  function release(attempt, reason) {
    if (!attempt?.plan?.lease || attempt.released || !releaseLease) return;
    attempt.released = true;
    try {
      const pending = releaseLease({ id: attempt.plan.lease.id, generation: attempt.plan.lease.generation }, reason);
      if (pending?.catch) pending.catch(() => {});
    } catch { /* control plane owns cleanup */ }
  }

  function clearActive(reason) {
    const previous = active;
    active = null;
    if (previous) {
      stopHandle(previous.handle, reason);
      release(previous, reason);
    }
    return previous;
  }

  async function load(rawPlan, loadOptions = {}) {
    const opts = isObject(loadOptions) ? loadOptions : {};
    generation += 1;
    const run = generation;
    clearActive('replaced');

    const checked = validatePlaybackPlan(rawPlan, { now: opts.now ?? clock() });
    if (!checked.ok) {
      emit({
        phase: 'rejected', kind: null, engine: null, format: null, path: null,
        reason: checked.reason, message: checked.reason, actions: Object.freeze([]),
        requiresUserGesture: false, needsReacquire: false, foreground: true,
      });
      report('rejected', null, null);
      if (restoreOnExit) restoreFocus(opts.trigger);
      return deepFreeze({ accepted: false, playable: false, reason: checked.reason, state });
    }
    const plan = checked.plan;
    const match = checkPlanForDevice(plan, capabilities);
    if (!match.ok) {
      emit({
        phase: 'rejected', kind: plan.kind, engine: null, format: null, path: null,
        reason: match.reason, message: UNSUPPORTED_REASONS[match.reason] || match.reason,
        actions: Object.freeze([]), requiresUserGesture: false, needsReacquire: false, foreground: true,
      });
      report('rejected', plan, null);
      if (plan.lease) release({ plan, released: false }, 'rejected');
      if (restoreOnExit) restoreFocus(opts.trigger);
      return deepFreeze({ accepted: false, playable: false, reason: match.reason, state });
    }
    if (plan.kind === 'unsupported') {
      emit({
        phase: 'unsupported', kind: 'unsupported', reason: plan.reason,
        actions: plan.actions.map((id) => Object.freeze({ id, label: UNSUPPORTED_ACTIONS[id] })),
        message: UNSUPPORTED_REASONS[plan.reason],
      });
      report('unsupported', plan, null);
      if (restoreOnExit) restoreFocus(opts.trigger);
      return deepFreeze({ accepted: true, playable: false, state });
    }
    if (plan.kind === 'official-player') {
      emit({ phase: 'official-player', kind: plan.kind, requiresUserGesture: true });
      report('success', plan, null);
      return deepFreeze({ accepted: true, playable: false, requiresUserGesture: true, state });
    }

    const attempt = { plan, run, trigger: opts.trigger || null, startedAt: clock(), released: false, handle: null };
    active = attempt;
    emit({
      phase: 'loading', kind: plan.kind, engine: plan.target.engine,
      format: plan.target.format, foreground: true,
    });

    let handle;
    try {
      handle = await callEngine(engines[plan.target.engine], {
        engine: plan.target.engine, format: plan.target.format, url: plan.target.url,
        mediaOrigins: plan.target.mediaOrigins, generation: run,
      });
    } catch {
      if (run !== generation || active !== attempt) return deepFreeze({ accepted: false, stale: true, reason: 'cancelled', state });
      active = null;
      release(attempt, 'load_failed');
      emit({ phase: 'failed', kind: plan.kind, engine: null, format: null, path: null, reason: 'load_failed', message: '合成播放器加载失败' });
      report('failed', plan, null, attempt.startedAt);
      if (restoreOnExit) restoreFocus(attempt.trigger);
      return deepFreeze({ accepted: false, reason: 'load_failed', state });
    }
    if (run !== generation || active !== attempt) {
      stopHandle(handle, 'late');
      release(attempt, 'late');
      report('cancelled', plan, plan.target.engine, attempt.startedAt);
      return deepFreeze({ accepted: false, stale: true, reason: 'cancelled', state });
    }

    const current = validatePlaybackPlan(plan, { now: clock() });
    if (!current.ok) {
      active = null;
      stopHandle(handle, 'expired');
      release(attempt, 'expired');
      emit({
        phase: 'expired', kind: plan.kind, engine: null, format: null, path: null,
        reason: current.reason, message: current.reason, needsReacquire: true, foreground: true,
      });
      report('expired', plan, plan.target.engine, attempt.startedAt);
      if (restoreOnExit) restoreFocus(attempt.trigger);
      return deepFreeze({ accepted: false, reason: current.reason, state });
    }

    attempt.handle = handle;
    const path = match.path || pathFor(plan.target.engine, plan.target.format);
    emit({ phase: 'ready', kind: plan.kind, engine: plan.target.engine, format: plan.target.format, path, foreground: true });
    report('success', plan, plan.target.engine, attempt.startedAt);
    return deepFreeze({ accepted: true, playable: true, path, state });
  }

  function stop(stopOptions = {}) {
    const opts = isObject(stopOptions) ? stopOptions : {};
    generation += 1;
    const previous = clearActive(opts.reason || 'stopped');
    emit({ phase: 'stopped', kind: previous?.plan.kind ?? state.kind, engine: null, format: null, path: null, reason: null, foreground: true });
    report('stopped', previous?.plan, null, previous?.startedAt);
    if (opts.restoreFocus !== false && restoreOnExit) restoreFocus(opts.trigger || previous?.trigger);
    return state;
  }

  async function resumeAfterForeground(resumeOptions = {}) {
    const opts = isObject(resumeOptions) ? resumeOptions : {};
    const now = opts.now ?? clock();
    const attempt = active;
    if (!attempt) return emit({ foreground: true });
    const current = validatePlaybackPlan(attempt.plan, { now });
    if (!current.ok) {
      generation += 1;
      active = null;
      stopHandle(attempt.handle, 'expired');
      release(attempt, 'expired');
      emit({
        phase: 'expired', kind: attempt.plan.kind, engine: null, format: null, path: null,
        reason: current.reason, message: current.reason, needsReacquire: true, foreground: true,
      });
      report('expired', attempt.plan, attempt.plan.target.engine, attempt.startedAt);
      if (opts.restoreFocus !== false && restoreOnExit) restoreFocus(attempt.trigger);
      return state;
    }
    const resume = attempt.handle?.resume || attempt.handle?.play;
    if (typeof resume === 'function') {
      try {
        await resume.call(attempt.handle);
      } catch {
        if (generation === attempt.run && active === attempt) {
          generation += 1;
          active = null;
          stopHandle(attempt.handle, 'resume_failed');
          release(attempt, 'resume_failed');
          emit({
            phase: 'failed', kind: attempt.plan.kind, engine: null, format: null, path: null,
            reason: 'resume_failed', message: '恢复前台播放失败', needsReacquire: true, foreground: true,
          });
          report('failed', attempt.plan, attempt.plan.target.engine, attempt.startedAt);
          if (restoreOnExit) restoreFocus(opts.trigger || attempt.trigger);
        }
        return state;
      }
      if (generation !== attempt.run || active !== attempt) return state;
    }
    emit({ foreground: true });
    report('recovered', attempt.plan, attempt.plan.target.engine, attempt.startedAt);
    if (opts.restoreFocus === true) restoreFocus(opts.trigger || attempt.trigger);
    return state;
  }

  function setForeground(visible, foregroundOptions = {}) {
    if (!visible) {
      if (active?.handle?.pause) { try { active.handle.pause(); } catch { /* isolated */ } }
      return emit({ foreground: false });
    }
    return resumeAfterForeground(isObject(foregroundOptions) ? foregroundOptions : {});
  }

  return Object.freeze({
    capabilities,
    getState: () => state,
    load, stop, setForeground, resumeAfterForeground, restoreFocus,
  });
}
