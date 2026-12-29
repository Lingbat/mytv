// In-memory step history for browser navigation inside the SPA.
// Browser entries only carry an opaque token; snapshots never leave memory.

export function trackViewportInteraction(view, signal, accepts = () => true) {
  let revision = 0;
  const mark = event => { if (accepts(event)) revision++; };
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
    view.addEventListener(type, mark, {capture:true, passive:true, signal});
  }
  return () => revision;
}

export function captureScrollAnchor(items, keyOf, top = 0, bottom = Infinity) {
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    const rect = item.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > top && rect.top < bottom) {
      return {key, offset: rect.top - top};
    }
  }
  return null;
}

export function scrollAnchorDelta(items, keyOf, anchor, top = 0) {
  if (!anchor || typeof anchor.key !== 'string' || !Number.isFinite(anchor.offset)) return null;
  for (const item of items) {
    if (keyOf(item) !== anchor.key) continue;
    const rect = item.getBoundingClientRect();
    if (rect.height > 0) return rect.top - top - anchor.offset;
  }
  return null;
}

export function createListPosition(root, {anchorSelector, anchorKey, focusAttributes}) {
  const doc = root.ownerDocument ?? globalThis.document;
  const win = doc?.defaultView ?? globalThis.window;
  const controller = new AbortController();
  const readInteraction = win?.addEventListener
    ? trackViewportInteraction(win, controller.signal, event =>
      event.type !== 'pointerdown' || !event.target?.closest?.('a[data-link]'))
    : () => 0;
  let pending = null;
  let lastFocus;

  const anchorItems = () => Array.from(root.querySelectorAll?.(anchorSelector) ?? []);
  const viewportTop = () => Math.max(0, doc?.querySelector?.('.topbar')?.getBoundingClientRect?.().bottom || 0);

  function focusOf(node) {
    for (const attribute of focusAttributes) {
      const key = node?.getAttribute?.(attribute);
      if (key !== null && key !== undefined) return {attribute, key};
    }
  }

  root.addEventListener?.('focusin', event => {
    lastFocus = focusOf(event.target);
  }, {signal: controller.signal});

  function capture() {
    if (pending && isCurrent(pending)) return pending.position;
    const scrollY = Math.max(0, Number(win?.scrollY) || 0);
    const scrollTop = Math.max(0, Number(root.scrollTop) || 0);
    const anchor = captureScrollAnchor(anchorItems(), anchorKey, viewportTop(), win?.innerHeight);
    const active = doc?.activeElement;
    const focus = active && root.contains?.(active) ? focusOf(active) : lastFocus;
    return {scrollY, scrollTop, ...(anchor ? {anchor} : {}), ...(focus ? {focus} : {})};
  }

  function prepare(position) {
    pending = position ? {position, interaction: readInteraction()} : null;
    return pending;
  }

  function isCurrent(request) {
    return Boolean(request && request === pending && request.interaction === readInteraction() && !controller.signal.aborted);
  }

  function apply(request) {
    if (!isCurrent(request)) return false;
    const {scrollY, scrollTop, anchor, focus} = request.position;
    pending = null;
    root.scrollTop = Math.max(0, Number(scrollTop) || 0);
    const delta = scrollAnchorDelta(anchorItems(), anchorKey, anchor, viewportTop());
    const top = delta === null ? Math.max(0, Number(scrollY) || 0) : Math.max(0, (Number(win?.scrollY) || 0) + delta);
    win?.scrollTo?.({top, left: 0, behavior: 'auto'});
    if (focusAttributes.includes(focus?.attribute) && typeof focus.key === 'string') {
      const active = doc?.activeElement;
      if (!active || active === doc.body || active === doc.documentElement) {
        const candidates = root.querySelectorAll?.('[' + focus.attribute + ']') ?? [];
        const target = Array.from(candidates).find(node =>
          node.getAttribute(focus.attribute) === focus.key && !node.closest?.('[hidden]') &&
          !node.disabled && (node.getClientRects?.().length ?? 1) > 0);
        target?.focus?.({preventScroll: true});
      }
    }
    return true;
  }

  return {capture, prepare, isCurrent, apply, destroy: () => controller.abort()};
}

const MARKER_KEY = '__mytvStep';

let tokenSequence = 0;

function nextToken() {
  try {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
      return cryptoApi.randomUUID();
    }
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      cryptoApi.getRandomValues(bytes);
      return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* use fallback below */ }
  tokenSequence += 1;
  return 's' + tokenSequence.toString(36) + Math.random().toString(36).slice(2, 12);
}

function markerFor(id) {
  return {[MARKER_KEY]: id};
}

function markerToken(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return '';
  const keys = Object.keys(state);
  if (keys.length !== 1 || keys[0] !== MARKER_KEY) return '';
  return typeof state[MARKER_KEY] === 'string' ? state[MARKER_KEY] : '';
}

function cloneSnapshot(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(cloneSnapshot(item, seen));
    return out;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [key, entry] of value) out.set(cloneSnapshot(key, seen), cloneSnapshot(entry, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const item of value) out.add(cloneSnapshot(item, seen));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out = {};
    seen.set(value, out);
    for (const key of Object.keys(value)) out[key] = cloneSnapshot(value[key], seen);
    return out;
  }
  return value;
}

function sameSnapshot(left, right, seen = new WeakMap()) {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  const previous = seen.get(left);
  if (previous === right) return true;
  seen.set(left, right);
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!sameSnapshot(left[i], right[i], seen)) return false;
    }
    return true;
  }
  if (left instanceof Map || right instanceof Map) {
    if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false;
    for (const [key, value] of left) {
      if (!right.has(key) || !sameSnapshot(value, right.get(key), seen)) return false;
    }
    return true;
  }
  if (left instanceof Set || right instanceof Set) {
    if (!(left instanceof Set) || !(right instanceof Set) || left.size !== right.size) return false;
    for (const value of left) {
      if (!right.has(value)) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!sameSnapshot(left[key], right[key], seen)) return false;
  }
  return true;
}

function pageKey(href, base) {
  const raw = typeof href === 'string' && href ? href : '/';
  try {
    const url = new URL(raw, base || 'http://mytv.local/');
    return url.origin + url.pathname;
  } catch {
    return String(raw).split(/[?#]/, 1)[0];
  }
}

function privacyBlocked(doc) {
  if (!doc) return false;
  try {
    if (doc.documentElement?.getAttribute?.('data-mytv-remote-gate') === 'blocked') return true;
    if (typeof doc.querySelector === 'function' &&
        (doc.querySelector('[data-mytv-remote-gate="blocked"]') ||
         doc.querySelector('.vprivate:not([hidden])'))) return true;
  } catch { /* treat DOM inspection failures as not blocked */ }
  return false;
}

/**
 * Create an in-memory step history backed by opaque browser history markers.
 *
 * @param {{
 *   capture?: () => unknown,
 *   captureDeparture?: (href: string) => unknown,
 *   restore?: (snapshot: unknown) => unknown | Promise<unknown>,
 *   backOverlay?: () => boolean
 * }} options
 */
export function createStepHistory(options = {}) {
  const capture = typeof options.capture === 'function' ? options.capture : () => null;
  const captureDeparture = typeof options.captureDeparture === 'function' ? options.captureDeparture : () => null;
  const restore = typeof options.restore === 'function' ? options.restore : () => undefined;
  const backOverlay = typeof options.backOverlay === 'function' ? options.backOverlay : () => false;

  const win = (typeof globalThis !== 'undefined' && globalThis.window) ||
    (typeof globalThis !== 'undefined' ? globalThis : {});
  const hist = (win && win.history) ||
    (typeof globalThis !== 'undefined' && globalThis.history ? globalThis.history : null);
  const loc = (win && win.location) ||
    (typeof globalThis !== 'undefined' && globalThis.location ? globalThis.location : null);
  const doc = (win && win.document) ||
    (typeof globalThis !== 'undefined' && globalThis.document ? globalThis.document : null);

  function currentUrl() {
    if (!loc) return '/';
    if (typeof loc.pathname === 'string') {
      const path = loc.pathname || '/';
      const search = typeof loc.search === 'string' ? loc.search : '';
      const hash = typeof loc.hash === 'string' ? loc.hash : '';
      return path + search + hash;
    }
    if (typeof loc.href === 'string') return loc.href;
    return '/';
  }

  function baseUrl() {
    if (loc && typeof loc.href === 'string') return loc.href;
    return 'http://mytv.local' + currentUrl();
  }

  function resolveUrl(value) {
    if (typeof value !== 'string' || !value) return currentUrl();
    try {
      const parsed = new URL(value, baseUrl());
      const here = new URL(baseUrl());
      if (parsed.origin !== here.origin) return '';
      return parsed.pathname + parsed.search + parsed.hash;
    } catch {
      return value.startsWith('/') && !value.startsWith('//') ? value : '';
    }
  }

  function replaceState(state, url) {
    if (!hist || typeof hist.replaceState !== 'function') return false;
    try {
      hist.replaceState(state, '', url || currentUrl());
      return true;
    } catch {
      return false;
    }
  }

  function pushState(state, url) {
    if (!hist || typeof hist.pushState !== 'function') return false;
    try {
      hist.pushState(state, '', url || currentUrl());
      return true;
    } catch {
      return false;
    }
  }

  function captureNow() {
    try {
      return cloneSnapshot(capture());
    } catch {
      return null;
    }
  }

  let destroyed = false;
  let lastUrl = currentUrl();
  let entries = [];
  let index = -1;
  const snapshots = new Map();
  const handledPopEvents = new WeakMap();
  const restoreQueue = [];
  let restoreRunning = false;
  let restoreRunId = 0;
  let lastRestoreError = null;

  function makeEntry(snapshot, href) {
    return {id: nextToken(), snapshot, href: href || currentUrl()};
  }

  function clearForwardAfter(keepIndex) {
    if (keepIndex + 1 >= entries.length) return;
    for (const entry of entries.slice(keepIndex + 1)) snapshots.delete(entry.id);
    entries = entries.slice(0, keepIndex + 1);
  }

  function installBaseline(snapshot) {
    const entry = makeEntry(snapshot, currentUrl());
    entries = [entry];
    index = 0;
    snapshots.clear();
    if (snapshot !== null && snapshot !== undefined) snapshots.set(entry.id, snapshot);
    replaceState(markerFor(entry.id), entry.href);
    lastUrl = entry.href;
    restoreQueue.length = 0;
    restoreRunId += 1;
    restoreRunning = false;
    return entry;
  }

  function rebaselineFromHistory() {
    restoreRunId += 1;
    restoreRunning = false;
    restoreQueue.length = 0;
    const entry = makeEntry(null, currentUrl());
    entries = [entry];
    index = 0;
    snapshots.clear();
    replaceState(markerFor(entry.id), entry.href);
    lastUrl = entry.href;
    return entry;
  }

  function checkpointCurrent(expectedHref, read = capture) {
    if (destroyed || restoreRunning) return false;
    const current = entries[index];
    if (!current) return false;
    if (expectedHref !== undefined && current.href !== expectedHref) return false;
    let snapshot;
    try {
      snapshot = cloneSnapshot(read());
    } catch {
      return false;
    }
    if (snapshot && typeof snapshot === 'object' && typeof snapshot.href === 'string' &&
        snapshot.href !== current.href) {
      return false;
    }
    current.snapshot = snapshot;
    if (snapshot === null || snapshot === undefined) snapshots.delete(current.id);
    else snapshots.set(current.id, snapshot);
    return true;
  }

  function scheduleRestore(snapshot) {
    // A newer history traversal supersedes earlier work immediately. The
    // restore callback owns async cancellation, so starting it at once lets
    // VOD/HPP invalidate stale requests before they can render or autoplay.
    restoreQueue.length = 0;
    restoreQueue.push(snapshot);
    restoreRunning = true;
    const runId = ++restoreRunId;
    Promise.resolve().then(async () => {
      while (restoreQueue.length && runId === restoreRunId && !destroyed) {
        const next = restoreQueue.shift();
        try {
          await restore(next);
        } catch (error) {
          if (runId === restoreRunId) lastRestoreError = error;
        }
      }
      if (runId === restoreRunId) restoreRunning = false;
    });
  }

  function handlePopState(event) {
    if (destroyed) return false;
    if (event && handledPopEvents.has(event)) return handledPopEvents.get(event);
    const remember = value => {
      if (event) handledPopEvents.set(event, value);
      return value;
    };

    const token = markerToken(hist ? hist.state : null);
    const targetIndex = token ? entries.findIndex(entry => entry.id === token) : -1;
    if (token && targetIndex >= 0 && snapshots.has(token)) {
      const current = entries[index];
      const target = entries[targetIndex];
      // Native back/forward has already changed location here. Only refresh
      // the departing entry when the traversal stays on the same document
      // step, otherwise capture() sees the target URL and would cross-write.
      if (current && target && targetIndex !== index && current.href === target.href) {
        checkpointCurrent(target.href);
      } else if (current && target && targetIndex !== index) {
        // Opt-in views can capture the still-mounted route using the old URL.
        try {
          const departing = captureDeparture(current.href);
          if (departing) checkpointCurrent(current.href, () => departing);
        } catch { /* keep the existing entry if a view cannot capture */ }
      }
      let overlayHandled = false;
      try {
        overlayHandled = Boolean(backOverlay());
      } catch { /* ignore overlay errors */ }
      if (overlayHandled && targetIndex < index) {
        const stay = entries[index];
        if (stay && pushState(markerFor(stay.id), stay.href)) {
          lastUrl = stay.href;
          clearForwardAfter(index);
          return remember(true);
        }
      }
      index = targetIndex;
      lastUrl = currentUrl();
      scheduleRestore(snapshots.get(token));
      return remember(true);
    }

    rebaselineFromHistory();
    return remember(false);
  }

  function push(url) {
    if (destroyed) return false;
    const explicit = typeof url === 'string' && url;
    const resolved = explicit ? resolveUrl(url) : currentUrl();
    if (!resolved) return false;
    const snapshot = captureNow();
    const href = resolved;
    const sameLocationAsEngine = href === lastUrl;
    const current = entries[index];
    if (sameLocationAsEngine && current && sameSnapshot(snapshot, current.snapshot)) {
      return false;
    }

    const entry = makeEntry(snapshot, href);
    const browserUrl = currentUrl();
    if (href !== browserUrl) {
      if (!pushState(markerFor(entry.id), href)) return false;
    } else if (href !== lastUrl) {
      // The caller already navigated to a new browser entry; mark that entry.
      if (!replaceState(markerFor(entry.id), href)) return false;
    } else {
      if (!pushState(markerFor(entry.id), browserUrl)) return false;
    }

    clearForwardAfter(index);
    entries.push(entry);
    index = entries.length - 1;
    snapshots.set(entry.id, snapshot);
    lastUrl = href;
    return true;
  }

  function replace(url) {
    if (destroyed) return false;
    const explicit = typeof url === 'string' && url;
    const href = explicit ? resolveUrl(url) : currentUrl();
    if (!href) return false;
    const snapshot = captureNow();
    const current = entries[index];
    if (!current) {
      const entry = makeEntry(snapshot, href);
      entries = [entry];
      index = 0;
      snapshots.clear();
      if (snapshot !== null && snapshot !== undefined) snapshots.set(entry.id, snapshot);
      if (!replaceState(markerFor(entry.id), href)) return false;
      lastUrl = href;
      return true;
    }

    if (href !== lastUrl) {
      // history.replaceState changed the current URL/entry underneath us.
      snapshots.delete(current.id);
      const entry = makeEntry(snapshot, href);
      entries[index] = entry;
      if (snapshot !== null && snapshot !== undefined) snapshots.set(entry.id, snapshot);
      if (!replaceState(markerFor(entry.id), href)) return false;
      lastUrl = href;
      return true;
    }

    current.snapshot = snapshot;
    current.href = href;
    if (snapshot === null || snapshot === undefined) snapshots.delete(current.id);
    else snapshots.set(current.id, snapshot);
    if (!replaceState(markerFor(current.id), href)) return false;
    lastUrl = href;
    return true;
  }

  function back(commandOptions = {}) {
    if (destroyed) return false;
    // Programmatic/keyboard/remote back runs while the current document is
    // still intact, so this captures progress, scroll and typed input first.
    checkpointCurrent(currentUrl());
    let overlayHandled = false;
    try {
      overlayHandled = Boolean(backOverlay());
    } catch { /* ignore overlay errors */ }
    if (overlayHandled) return true;
    if (index <= 0) return false;
    if (commandOptions && commandOptions.samePage) {
      const current = entries[index];
      const previous = entries[index - 1];
      if (!current || !previous || pageKey(current.href, baseUrl()) !== pageKey(previous.href, baseUrl())) {
        return false;
      }
    }
    if (!hist || typeof hist.back !== 'function') return false;
    try {
      hist.back();
      return true;
    } catch {
      return false;
    }
  }

  function reset() {
    if (destroyed) return false;
    restoreRunId += 1;
    restoreRunning = false;
    restoreQueue.length = 0;
    const entry = makeEntry(null, currentUrl());
    entries = [entry];
    index = 0;
    snapshots.clear();
    const ok = replaceState(markerFor(entry.id), entry.href);
    lastUrl = entry.href;
    return ok;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    restoreRunId += 1;
    restoreRunning = false;
    restoreQueue.length = 0;
    snapshots.clear();
    entries = [];
    index = -1;
    if (typeof win.removeEventListener === 'function') {
      win.removeEventListener('popstate', handlePopState);
      win.removeEventListener('pageshow', onPageShow);
      win.removeEventListener('pagehide', onPageHide);
      win.removeEventListener('mytv:remote', onRemoteEvent);
      win.removeEventListener('keydown', onKeyDown);
    }
  }

  function onPageHide() {
    if (destroyed) return;
    checkpointCurrent(currentUrl());
  }

  function onPageShow(event) {
    if (destroyed || !event || !event.persisted) return;
    const token = markerToken(hist ? hist.state : null);
    const found = token ? entries.findIndex(entry => entry.id === token) : -1;
    if (found >= 0 && snapshots.has(token)) {
      index = found;
      lastUrl = currentUrl();
      scheduleRestore(snapshots.get(token));
      return;
    }
    rebaselineFromHistory();
  }

  function onRemoteEvent(event) {
    if (destroyed) return;
    const action = event && event.detail && event.detail.action;
    if (action !== 'navigateBack') return;
    if (privacyBlocked(doc)) return;
    back({samePage: true});
  }

  function onKeyDown(event) {
    if (destroyed || !event) return;
    if (event.key !== 'BrowserBack' && event.key !== 'GoBack') return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (privacyBlocked(doc)) return;
    if (back() && typeof event.preventDefault === 'function') event.preventDefault();
  }

  installBaseline(captureNow());
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('popstate', handlePopState);
    win.addEventListener('pageshow', onPageShow);
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('mytv:remote', onRemoteEvent);
    win.addEventListener('keydown', onKeyDown);
  }

  return {
    push,
    replace,
    back,
    destroy,
    reset,
    // app.js calls this first so route rendering only runs for unhandled entries.
    handlePopState,
    getLastRestoreError: () => lastRestoreError,
  };
}
