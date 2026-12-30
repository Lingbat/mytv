// 0.17.1 local direct-pilot VOD prefetch budget measurement experiment.
// 预算测量实验，不承诺性能；保持生产与默认播放入口隔离。
// Measures one bounded next-episode main-manifest GET. No URL, manifest
// content, or lease is retained after return.

import {
  checkPlanForDevice,
  snapshotCapabilities,
  validatePlaybackPlan,
} from '../media-lab/playback-v2-lab.js';

const PLANS_PATH = '/api/v2/playback/plans';
const STOP_PATH = '/api/v2/playback/leases/stop';
const PROVIDER_ID = 'pilot';
const PROVIDER_REVISION = 'r1';
const SCOPE = 'general';
const CHANNELS = new Set(['live', 'vod', 'music', 'radio']);
const NEXT_ITEM = Object.freeze({ 'vod-1': 'vod-2' });
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MILLIS = 8_000;
const STOP_MILLIS = 3_000;
const WEAK_NETWORKS = new Set(['slow-2g', '2g', '3g']);

const CAPABILITY = snapshotCapabilities({
  scriptHls: true,
  nativeHls: false,
  progressive: false,
  engine: 'mse',
  formats: ['hls'],
  codecs: [],
  capabilities: ['anonymous-cors'],
});

let active = false;
let requestSequence = 0;

class ProbeError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasControlChars = (value) => /[\u0000-\u001f\u007f]/.test(value);
const fail = (reason, bytes = 0) => ({ ok: false, reason, bytes });
const pass = (bytes) => ({ ok: true, bytes });

function safeId(value, max = 256) {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    value.trim() === value && !hasControlChars(value) ? value : '';
}

function exactHttpsOrigin(value) {
  const raw = safeId(value, 512);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.origin === raw &&
      !parsed.username && !parsed.password ? raw : '';
  } catch {
    return '';
  }
}

function validCsrf(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !value.includes('\r') && !value.includes('\n') && !value.includes('\u0000');
}

function unref(timer) {
  try {
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch {
    /* browser timers have no unref */
  }
}

function isAbort(error) {
  return error instanceof ProbeError
    ? error.reason === 'aborted'
    : error?.name === 'AbortError' || error?.reason === 'aborted';
}

function makeRequestId(itemId) {
  requestSequence += 1;
  let token = '';
  try {
    token = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : '';
  } catch {
    token = '';
  }
  if (!token) token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `pilot-prefetch-${itemId}-${requestSequence.toString(36)}-${token}`;
}

function environmentFailure() {
  let document;
  let navigator;
  try { document = globalThis.document; } catch { /* unavailable */ }
  if (document && (document.hidden === true || document.visibilityState === 'hidden')) return 'background';
  try { navigator = globalThis.navigator; } catch { /* unavailable */ }
  if (navigator?.onLine === false) return 'offline';
  let connection;
  try { connection = navigator?.connection; } catch { /* unavailable */ }
  if (connection?.saveData === true) return 'save_data';
  const effectiveType = typeof connection?.effectiveType === 'string'
    ? connection.effectiveType.trim().toLowerCase()
    : '';
  if (WEAK_NETWORKS.has(effectiveType)) return 'weak_network';
  return '';
}

function responseOk(response) {
  if (!response) return false;
  if (typeof response.ok === 'boolean') return response.ok;
  const status = Number(response.status);
  return status >= 200 && status < 300;
}

function safeErrorCode(body) {
  const code = isObject(body) && isObject(body.error) ? body.error.code : '';
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : '';
}

function ownedLease(body, requestId) {
  if (!isObject(body) || body.requestId !== requestId || !isObject(body.lease)) return null;
  const id = safeId(body.lease.id);
  const generation = body.lease.generation;
  if (!id || !Number.isSafeInteger(generation) || generation < 1) return null;
  return Object.freeze({ id, generation });
}

function withAbort(promise, signal) {
  if (signal?.aborted) return Promise.reject(new ProbeError('aborted'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort = null;
    const cleanup = () => {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ProbeError('aborted'));
    };
    if (signal) {
      onAbort = abort;
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) { abort(); return; }
    }
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function raceCancellation(promise, signal, millis) {
  if (signal?.aborted) return Promise.resolve({ type: 'aborted' });
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let onAbort = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    timer = setTimeout(() => finish({ type: 'timeout' }), Math.max(1, millis));
    unref(timer);
    if (signal) {
      onAbort = () => finish({ type: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) finish({ type: 'aborted' });
    }
    Promise.resolve(promise).then(
      (value) => finish({ type: 'done', value }),
      (error) => finish({ type: 'done', value: { error } }),
    );
  });
}

async function postPlan(payload, csrf) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch { /* already aborted */ }
  }, MAX_MILLIS);
  unref(timer);
  try {
    const response = await withAbort(globalThis.fetch(PLANS_PATH, {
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
    }), controller.signal);
    let body = null;
    if (response && typeof response.json === 'function') {
      try {
        body = await withAbort(response.json(), controller.signal);
      } catch (error) {
        if (isAbort(error)) throw error;
      }
    }
    return { response, body };
  } catch (error) {
    return { error };
  } finally {
    clearTimeout(timer);
  }
}

async function stopLease(csrf, lease, released) {
  if (!lease) return;
  const key = `${lease.id}\u0000${lease.generation}`;
  if (released.has(key)) return;
  released.add(key);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch { /* already aborted */ }
  }, STOP_MILLIS);
  unref(timer);
  try {
    const response = await withAbort(globalThis.fetch(STOP_PATH, {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify({ version: 2, lease: { id: lease.id, generation: lease.generation } }),
      signal: controller.signal,
    }), controller.signal);
    if (response && typeof response.text === 'function') {
      try { await withAbort(response.text(), controller.signal); } catch { /* cleanup is best effort */ }
    }
  } catch {
    /* cleanup is best effort; never leak or throw upstream */
  } finally {
    clearTimeout(timer);
  }
}

function cancelBody(response) {
  try {
    const pending = response?.body?.cancel?.();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {
    /* body may already be unusable */
  }
}

async function readManifest(url, signal) {
  let response;
  try {
    response = await withAbort(globalThis.fetch(url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    }), signal);
  } catch (error) {
    if (signal.aborted || isAbort(error)) throw new ProbeError('aborted');
    if (/redirect/i.test(String(error?.message || ''))) throw new ProbeError('redirect_not_allowed');
    throw new ProbeError('manifest_unreachable');
  }
  if (!response || typeof response !== 'object') throw new ProbeError('manifest_invalid');
  if (response.redirected === true || response.type === 'opaqueredirect' ||
      (Number(response.status) >= 300 && Number(response.status) < 400)) {
    cancelBody(response);
    throw new ProbeError('redirect_not_allowed');
  }
  if (response.url && response.url !== url) {
    cancelBody(response);
    throw new ProbeError('redirect_not_allowed');
  }
  if (response.status === 429) {
    cancelBody(response);
    throw new ProbeError('rate_limited');
  }
  if (response.status !== 200) {
    cancelBody(response);
    throw new ProbeError('manifest_http_error');
  }
  const declared = response.headers && typeof response.headers.get === 'function'
    ? Number(response.headers.get('content-length'))
    : NaN;
  if (Number.isFinite(declared) && declared > MAX_MANIFEST_BYTES) {
    cancelBody(response);
    throw new ProbeError('manifest_too_large');
  }

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await withAbort(reader.read(), signal);
        if (done) break;
        total += value && typeof value.byteLength === 'number' ? value.byteLength : 0;
        if (total > MAX_MANIFEST_BYTES) {
          try { await reader.cancel('manifest_too_large'); } catch { /* ignore */ }
          throw new ProbeError('manifest_too_large');
        }
      }
      if (signal.aborted) throw new ProbeError('aborted');
      return total;
    } catch (error) {
      try { await reader.cancel(); } catch { /* ignore */ }
      if (signal.aborted || isAbort(error)) throw new ProbeError('aborted');
      if (error instanceof ProbeError) throw error;
      throw new ProbeError('manifest_unreachable');
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
  }
  if (typeof response.arrayBuffer === 'function') {
    let buffer;
    try {
      buffer = await withAbort(response.arrayBuffer(), signal);
    } catch (error) {
      throw new ProbeError(signal.aborted || isAbort(error) ? 'aborted' : 'manifest_unreachable');
    }
    if (signal.aborted) throw new ProbeError('aborted');
    const total = buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : 0;
    if (total > MAX_MANIFEST_BYTES) throw new ProbeError('manifest_too_large');
    return total;
  }
  if (typeof response.text === 'function') {
    let text;
    try {
      text = await withAbort(response.text(), signal);
    } catch (error) {
      throw new ProbeError(signal.aborted || isAbort(error) ? 'aborted' : 'manifest_unreachable');
    }
    if (signal.aborted) throw new ProbeError('aborted');
    const total = new TextEncoder().encode(String(text ?? '')).byteLength;
    if (total > MAX_MANIFEST_BYTES) throw new ProbeError('manifest_too_large');
    return total;
  }
  return 0;
}

async function runPrefetch({ nextItemId, csrf, origin, signal }) {
  const startedAt = Date.now();
  const requestId = makeRequestId(nextItemId);
  const released = new Set();
  let lease = null;
  let mediaController = null;
  let mediaTimer = null;
  let cancelled = false;
  let timedOut = false;
  const onAbort = () => {
    cancelled = true;
    try { mediaController?.abort(); } catch { /* already aborted */ }
  };

  try {
    const payload = {
      version: 2,
      mediaPolicy: 'strict-direct',
      requestId,
      media: {
        providerId: PROVIDER_ID,
        providerRevision: PROVIDER_REVISION,
        itemId: nextItemId,
        scope: SCOPE,
      },
      device: CAPABILITY.device,
    };
    const planWork = postPlan(payload, csrf);
    const raced = await raceCancellation(planWork, signal, MAX_MILLIS);
    if (raced.type !== 'done') {
      // Let a late response settle its own lease; only our requestId is eligible.
      void planWork.then(async (result) => {
        if (!responseOk(result?.response)) return;
        const late = ownedLease(result.body, requestId);
        if (late) await stopLease(csrf, late, released);
      }).catch(() => {});
      return fail(raced.type === 'timeout' ? 'timeout' : 'aborted');
    }

    const planResult = raced.value;
    if (planResult?.error) return fail(isAbort(planResult.error) ? 'timeout' : 'control_unreachable');
    const response = planResult?.response;
    const body = planResult?.body;
    if (!response) return fail('control_unreachable');
    if (response.status === 429) return fail('rate_limited');
    if (!responseOk(response)) return fail(safeErrorCode(body) || 'control_http_error');
    if (signal?.aborted) {
      const own = ownedLease(body, requestId);
      if (own) await stopLease(csrf, own, released);
      return fail('aborted');
    }

    lease = ownedLease(body, requestId);
    const checked = validatePlaybackPlan(body, { now: Date.now() });
    if (!checked.ok) return fail(checked.reason || 'invalid_plan');
    const plan = checked.plan;
    if (plan.requestId !== requestId) {
      lease = null;
      return fail('plan_binding_mismatch');
    }
    if (plan.kind === 'unsupported') return fail(plan.reason || 'unsupported');
    if (plan.kind !== 'web-direct') return fail('plan_kind_not_allowed');
    if (plan.providerRevision !== PROVIDER_REVISION) return fail('plan_binding_mismatch');
    if (plan.target.engine !== 'mse' || plan.target.format !== 'hls') return fail('plan_binding_mismatch');

    const expectedUrl = `${origin}/${nextItemId}.m3u8`;
    let target;
    try { target = new URL(plan.target.url); } catch { return fail('plan_binding_mismatch'); }
    if (plan.target.url !== expectedUrl || target.href !== expectedUrl ||
        target.origin !== origin || target.pathname !== `/${nextItemId}.m3u8` ||
        target.search || target.hash || target.username || target.password) {
      return fail(target.origin !== origin ? 'origin_not_allowed' : 'plan_binding_mismatch');
    }
    if (!Array.isArray(plan.target.mediaOrigins) || plan.target.mediaOrigins.length !== 1 ||
        plan.target.mediaOrigins[0] !== origin) {
      return fail('origin_not_allowed');
    }
    const matched = checkPlanForDevice(plan, CAPABILITY);
    if (!matched.ok || !matched.playable) return fail(matched.reason || 'format_unsupported');
    if (!lease) return fail('invalid_lease');
    const fresh = validatePlaybackPlan(body, { now: Date.now() });
    if (!fresh.ok) return fail(fresh.reason || 'invalid_plan');

    const remaining = startedAt + MAX_MILLIS - Date.now();
    if (remaining <= 0) return fail('timeout');
    if (signal?.aborted) return fail('aborted');
    mediaController = new AbortController();
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    mediaTimer = setTimeout(() => {
      timedOut = true;
      try { mediaController.abort(); } catch { /* already aborted */ }
    }, Math.max(1, remaining));
    unref(mediaTimer);

    let bytes = 0;
    try {
      bytes = await readManifest(expectedUrl, mediaController.signal);
    } catch (error) {
      if (timedOut) return fail('timeout');
      if (cancelled || signal?.aborted) return fail('aborted');
      return fail(error instanceof ProbeError ? error.reason : 'manifest_unreachable');
    } finally {
      clearTimeout(mediaTimer);
      mediaTimer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (timedOut) return fail('timeout');
    if (cancelled || signal?.aborted) return fail('aborted');
    return pass(bytes);
  } catch {
    return fail('internal_error');
  } finally {
    if (mediaTimer !== null) clearTimeout(mediaTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (lease) await stopLease(csrf, lease, released);
  }
}

/**
 * Experimental, opt-in budget measurement for the single vod-1 -> vod-2 step.
 * Returns {ok, reason?, bytes}; never exposes a media URL or manifest content.
 */
export async function prefetchNext(options) {
  if (!isObject(options) || options.enabled !== true) return fail('disabled');
  const { currentItemId, enabledChannels, csrf, mediaOrigin, signal } = options;
  if (enabledChannels !== undefined && (!Array.isArray(enabledChannels) ||
      enabledChannels.some((channel) => typeof channel !== 'string' || !CHANNELS.has(channel)))) {
    return fail('invalid_options');
  }
  if (!enabledChannels?.includes('vod')) return fail('channel_disabled');
  const nextItemId = typeof currentItemId === 'string' && Object.prototype.hasOwnProperty.call(NEXT_ITEM, currentItemId)
    ? NEXT_ITEM[currentItemId]
    : '';
  if (!nextItemId) return fail('not_applicable');
  const envReason = environmentFailure();
  if (envReason) return fail(envReason);
  if (!validCsrf(csrf)) return fail('invalid_options');
  const origin = exactHttpsOrigin(mediaOrigin);
  if (!origin) return fail('invalid_options');
  if (signal !== undefined && (!signal || typeof signal !== 'object' ||
      typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')) {
    return fail('invalid_options');
  }
  if (signal?.aborted) return fail('aborted');
  if (typeof globalThis.fetch !== 'function' || typeof globalThis.AbortController !== 'function') {
    return fail('unavailable');
  }
  if (active) return fail('busy');

  active = true;
  try {
    return await runPrefetch({ nextItemId, csrf, origin, signal });
  } finally {
    active = false;
  }
}
