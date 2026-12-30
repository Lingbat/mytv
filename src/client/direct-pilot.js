// Formal 0.17.2 direct-pilot client. Default builds never import this module.

import { mountAdminMatrix } from '../../scripts/direct-pilot/app-matrix.js';
import { createPilotPlayer } from '../../scripts/direct-pilot/player.js';
import {
  PILOT_CONFIG_ENDPOINT,
  directFailureMessage,
  isOfflineNavigator,
  parsePilotAuth,
  parsePilotConfig,
} from './direct-pilot-state.js';

const ORIGINAL_CONTROL_IDS = Object.freeze([
  'player-play',
  'player-mute',
  'player-volume',
  'player-fullscreen',
]);
const ORIGINAL_UI_IDS = Object.freeze([
  'now-playing-eyebrow',
  'now-playing-title',
  'now-playing-meta',
  'now-playing-line',
  'player-status',
  'player-status-row',
]);
const ISOLATED_SELECTORS = Object.freeze([
  '.player-controls',
  '.player-hint',
  '#player-status-row',
  '.mp-panel',
  '.live-tune',
  '.live-dvr',
]);
const LIVE_SHORTCUT_PATTERN = /^(?:[0-9]|[qQ+\-=])$/;

function safeText(value) {
  return typeof value === 'string' ? value : '';
}

function createNode(doc, tag, attributes = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    node.setAttribute(key, value === true ? '' : String(value));
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      for (const item of child) append(item);
      return;
    }
    node.append(child && typeof child === 'object' ? child : doc.createTextNode(String(child)));
  };
  for (const child of children) append(child);
  return node;
}

function removeNode(node) {
  if (!node) return;
  if (typeof node.remove === 'function') {
    try { node.remove(); return; } catch { /* fall back to parent removal */ }
  }
  if (node.parentNode) {
    try { node.parentNode.removeChild(node); } catch { /* ignore cleanup errors */ }
  }
}

function copyVideoAttributes(source, target) {
  const skip = new Set(['src', 'autoplay']);
  if (source && source.attributes && typeof source.attributes.length === 'number') {
    for (let index = 0; index < source.attributes.length; index += 1) {
      const attr = source.attributes[index];
      if (!attr || skip.has(String(attr.name).toLowerCase())) continue;
      try { target.setAttribute(attr.name, attr.value); } catch { /* best effort */ }
    }
  } else if (source && typeof source.getAttributeNames === 'function') {
    for (const name of source.getAttributeNames()) {
      if (skip.has(String(name).toLowerCase())) continue;
      try { target.setAttribute(name, source.getAttribute(name)); } catch { /* best effort */ }
    }
  }
  if (!target.getAttribute('id')) target.setAttribute('id', 'video-player');
  if (target.getAttribute('controls') === null) target.setAttribute('controls', '');
}

function videoHasMedia(video) {
  if (!video) return false;
  const currentSrc = typeof video.currentSrc === 'string' ? video.currentSrc.trim() : '';
  const srcProp = typeof video.src === 'string' ? video.src.trim() : '';
  const srcAttr = typeof video.getAttribute === 'function' ? safeText(video.getAttribute('src')).trim() : '';
  const hasSrcObject = video.srcObject !== null && video.srcObject !== undefined;
  const playing = video.paused === false && video.ended !== true;
  const readyState = typeof video.readyState === 'number' ? video.readyState : 0;
  let hasSourceChild = false;
  if (typeof video.querySelector === 'function') {
    try { hasSourceChild = Boolean(video.querySelector('source')); } catch { hasSourceChild = false; }
  }
  return Boolean(currentSrc || srcProp || srcAttr || hasSrcObject || playing ||
    readyState > 0 || hasSourceChild);
}

function clearCloneVideo(video) {
  if (!video) return;
  try { if (typeof video.pause === 'function') video.pause(); } catch { /* ignore */ }
  try { if (typeof video.removeAttribute === 'function') video.removeAttribute('src'); } catch { /* ignore */ }
  try { if (typeof video.load === 'function') video.load(); } catch { /* ignore */ }
}

function stopPlayer(player, options) {
  if (!player || typeof player.stop !== 'function') return Promise.resolve({ released: false });
  try {
    const result = options === undefined ? player.stop() : player.stop(options);
    return Promise.resolve(result).then(
      (value) => (value && typeof value === 'object' ? value : { released: false }),
      () => ({ released: false }),
    );
  } catch {
    return Promise.resolve({ released: false });
  }
}

function blockEvent(event) {
  if (typeof event.preventDefault === 'function') event.preventDefault();
  if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
  else if (typeof event.stopPropagation === 'function') event.stopPropagation();
}

/**
 * Install the admin-only 0.17.2 direct-pilot controls into the existing app shell.
 * All network reads happen only after an authenticated admin session is observed.
 */
export function installDirectPilot(options = {}) {
  const config = options && typeof options === 'object' ? options : {};
  const doc = config.document || globalThis.document || null;
  if (!doc) return function noopCleanup() { return Promise.resolve(); };
  const win = config.window || doc.defaultView || globalThis.window || null;
  const getAuth = typeof config.getAuth === 'function' ? config.getAuth : () => null;
  const Hls = config.Hls;
  const createPlayer = typeof config.createPlayer === 'function' ? config.createPlayer : createPilotPlayer;
  const mountMatrix = typeof config.mountMatrix === 'function' ? config.mountMatrix : mountAdminMatrix;
  const fetchImpl = typeof config.fetchImpl === 'function' ? config.fetchImpl : null;

  let disposed = false;
  let cleaned = false;
  let reconciling = false;
  let reconcileQueued = false;
  let observer = null;
  let pageHidden = false;
  let offline = isOfflineNavigator(win);
  let sessionKey = null;
  let configPhase = 'idle';
  let pilotConfig = null;
  let configController = null;
  let configGeneration = 0;

  let matrixCleanup = null;
  let matrixRoot = null;

  let ui = null;
  let pilotMode = false;
  let activePlayer = null;
  let activeSessionId = 0;
  let playerCounter = 0;
  let operationBusy = false;
  let stopping = false;
  let playing = false;
  let canRetry = false;
  let consent = false;
  let opSeq = 0;
  let stopTail = Promise.resolve();

  let originalVideo = null;
  let cloneVideo = null;
  let savedControls = [];
  let savedPanels = [];
  let savedEmpty = null;
  let savedPlayerUi = null;
  let isolationListeners = [];

  function resolveFetch() {
    if (fetchImpl) return fetchImpl;
    if (win && typeof win.fetch === 'function') {
      try { return win.fetch.bind(win); } catch { return win.fetch; }
    }
    if (typeof globalThis.fetch === 'function') return globalThis.fetch.bind(globalThis);
    return null;
  }

  function queueStop(player, stopOptions) {
    const run = stopTail.then(
      () => stopPlayer(player, stopOptions),
      () => stopPlayer(player, stopOptions),
    );
    stopTail = run.then(() => undefined, () => undefined);
    return run;
  }

  function readAuth() {
    try {
      return parsePilotAuth(getAuth());
    } catch {
      return null;
    }
  }

  function currentSession() {
    if (disposed || pageHidden) return null;
    const auth = readAuth();
    if (!auth || auth.key !== sessionKey || configPhase !== 'ready') return null;
    return auth;
  }

  function setStatus(text, state = 'idle') {
    if (ui && ui.status) {
      ui.status.textContent = text;
      if (ui.status.dataset) ui.status.dataset.state = state;
    }
    if (pilotMode) syncOriginalPlayerUi(state);
  }

  function syncOriginalPlayerUi(state = 'idle') {
    const eyebrow = doc.getElementById('now-playing-eyebrow');
    const title = doc.getElementById('now-playing-title');
    const meta = doc.getElementById('now-playing-meta');
    const line = doc.getElementById('now-playing-line');
    const normalized = state || 'idle';
    if (eyebrow) {
      eyebrow.textContent = normalized === 'playing' ? '直连播放中'
        : normalized === 'loading' ? '直连试点'
        : normalized === 'error' ? '直连失败'
        : normalized === 'offline' ? '直连离线'
        : normalized === 'paused' ? '直连待重播'
        : '直连试点';
    }
    if (title) {
      title.textContent = normalized === 'error' ? '直连直播 · 播放失败'
        : normalized === 'offline' ? '直连直播 · 离线'
        : normalized === 'paused' ? '直连直播 · 待重播'
        : '直连直播';
    }
    if (meta) meta.textContent = '直连试点 · 仅管理员 · 不回退代理';
    if (line) {
      line.textContent = normalized === 'playing' ? '直连'
        : normalized === 'loading' ? '连接中'
        : normalized === 'error' || normalized === 'offline' ? '失败'
        : normalized === 'paused' ? '待重播'
        : '直连';
    }
  }

  function updateControls() {
    if (!ui) return;
    const hasLive = Boolean(sessionKey && configPhase === 'ready' && pilotConfig && pilotConfig.live);
    ui.consent.disabled = pilotMode || operationBusy || stopping;
    ui.startButton.disabled = !hasLive || !consent || offline || pilotMode || operationBusy || stopping;
    ui.stopButton.disabled = !pilotMode || stopping;
    ui.retryButton.disabled = !hasLive || !canRetry || !consent || offline || operationBusy || stopping;
    try {
      ui.startButton.setAttribute('aria-busy', operationBusy ? 'true' : 'false');
    } catch { /* optional accessibility state */ }
  }

  function findAdminRoot() {
    const panel = doc.getElementById('admin-panel');
    if (!panel) return null;
    return panel.parentElement || panel;
  }

  function cleanupMatrix() {
    const fn = matrixCleanup;
    matrixCleanup = null;
    matrixRoot = null;
    if (typeof fn !== 'function') return;
    try {
      const pending = fn();
      if (pending && typeof pending.then === 'function') pending.catch(() => undefined);
    } catch { /* cleanup must not block navigation */ }
  }

  function syncMatrix() {
    const root = sessionKey && pilotConfig && pilotConfig.adminMatrix === true ? findAdminRoot() : null;
    if (!root) {
      cleanupMatrix();
      return;
    }
    if (matrixCleanup && matrixRoot === root && root.isConnected !== false) return;
    cleanupMatrix();
    try {
      const cleanup = mountMatrix(root);
      if (typeof cleanup === 'function') {
        matrixCleanup = cleanup;
        matrixRoot = root;
      }
    } catch {
      cleanupMatrix();
    }
  }

  function removeLiveUi() {
    if (!ui) return;
    removeNode(ui.controls);
    ui = null;
  }

  function captureOriginalPlayerUi() {
    const state = { fields: [] };
    for (const id of ORIGINAL_UI_IDS) {
      const el = doc.getElementById(id);
      if (!el) continue;
      const entry = { el, text: el.textContent, hidden: Boolean(el.hidden) };
      if (id === 'player-status-row') {
        entry.hasRowState = Boolean(el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, 'state'));
        entry.rowState = entry.hasRowState ? el.dataset.state : undefined;
      }
      state.fields.push(entry);
    }
    return state;
  }

  function restoreOriginalPlayerUi() {
    const state = savedPlayerUi;
    savedPlayerUi = null;
    if (!state) return;
    for (const entry of state.fields) {
      try { entry.el.textContent = entry.text; } catch { /* ignore */ }
      try { entry.el.hidden = entry.hidden; } catch { /* ignore */ }
      if (entry.hasRowState) {
        if (entry.el.dataset) entry.el.dataset.state = entry.rowState;
      } else if (entry.el.dataset) {
        try { delete entry.el.dataset.state; } catch { /* ignore */ }
      }
    }
  }

  function isolateOriginalControls() {
    const saved = [];
    for (const id of ORIGINAL_CONTROL_IDS) {
      const el = doc.getElementById(id);
      if (!el) continue;
      saved.push({ el, disabled: Boolean(el.disabled) });
      try { el.disabled = true; } catch { /* ignore */ }
    }
    return saved;
  }

  function isolateOriginalPanels() {
    const seen = new Set();
    const saved = [];
    const scopes = [doc.getElementById('player-panel'), doc].filter(Boolean);
    for (const selector of ISOLATED_SELECTORS) {
      for (const scope of scopes) {
        if (typeof scope.querySelector !== 'function') continue;
        let el = null;
        try { el = scope.querySelector(selector); } catch { el = null; }
        if (!el || seen.has(el)) continue;
        seen.add(el);
        saved.push({ el, hidden: Boolean(el.hidden) });
        try { el.hidden = true; } catch { /* ignore */ }
      }
    }
    return saved;
  }

  function isolateEmptyOverlay() {
    const el = doc.getElementById('player-empty');
    if (!el) return null;
    const saved = { el, hidden: Boolean(el.hidden) };
    try { el.hidden = true; } catch { /* ignore */ }
    return saved;
  }

  function restoreOriginalVideo() {
    const original = originalVideo;
    const clone = cloneVideo;
    if (original && clone && clone.parentNode) {
      try {
        if (typeof clone.replaceWith === 'function') clone.replaceWith(original);
        else clone.parentNode.replaceChild(original, clone);
      } catch { /* ignore */ }
    }
    if (clone && clone !== original) clearCloneVideo(clone);
    for (const entry of savedControls) {
      try { entry.el.disabled = entry.disabled; } catch { /* ignore */ }
    }
    for (const entry of savedPanels) {
      try { entry.el.hidden = entry.hidden; } catch { /* ignore */ }
    }
    if (savedEmpty && savedEmpty.el) {
      try { savedEmpty.el.hidden = savedEmpty.hidden; } catch { /* ignore */ }
    }
    restoreOriginalPlayerUi();
  }

  function removeIsolationListeners() {
    for (const entry of isolationListeners) {
      try {
        entry.target.removeEventListener(entry.type, entry.handler, entry.capture);
      } catch { /* ignore */ }
    }
    isolationListeners = [];
  }

  function installIsolationListeners() {
    const add = (target, type, handler) => {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, true);
      isolationListeners.push({ target, type, handler, capture: true });
    };
    add(doc, 'click', onIsolationClick);
    add(win, 'keydown', onIsolationKeydown);
    add(win, 'mytv:remote', onIsolationRemote);
  }

  function onIsolationClick(event) {
    if (!pilotMode || !event) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('#direct-pilot-controls')) return;
    const playButton = target.closest('button[data-action="play-channel"]');
    const list = doc.getElementById('channel-list');
    const channelPlay = playButton && (!list || typeof list.contains !== 'function' || list.contains(playButton));
    const isolatedArea = target.closest('.live-tune') || target.closest('.live-dvr') ||
      target.closest('.mp-panel') || target.closest('.player-controls') || target.closest('.live-mini');
    if (!channelPlay && !isolatedArea) return;
    blockEvent(event);
    setStatus('直连试点进行中，请先点击“停止直连”退出后再操作普通播放器。', 'paused');
  }

  function onIsolationKeydown(event) {
    if (!pilotMode || !event || event.defaultPrevented) return;
    const key = safeText(event.key);
    if (!LIVE_SHORTCUT_PATTERN.test(key)) return;
    const target = event.target;
    const tag = target && typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tag))) return;
    blockEvent(event);
  }

  function onIsolationRemote(event) {
    if (!pilotMode || !event) return;
    blockEvent(event);
  }

  function teardownDirect({ restore = false, reportRelease = false } = {}) {
    activeSessionId += 1;
    const player = activePlayer;
    activePlayer = null;
    pilotMode = false;
    operationBusy = false;
    playing = false;
    const pending = queueStop(player, reportRelease ? { reportRelease: true } : undefined);
    removeIsolationListeners();
    if (restore) restoreOriginalVideo();
    originalVideo = null;
    cloneVideo = null;
    savedControls = [];
    savedPanels = [];
    savedEmpty = null;
    savedPlayerUi = null;
    updateControls();
    return pending;
  }

  function ensurePilotIsolation() {
    if (pilotMode) return true;
    if (disposed || !ui) return false;
    const auth = currentSession();
    const live = pilotConfig && pilotConfig.live;
    if (!auth || !live) {
      scheduleReconcile();
      return false;
    }
    const original = doc.getElementById('video-player');
    if (!original) {
      setStatus('页面缺少可复用的视频播放器，无法进入直连试点。', 'error');
      return false;
    }
    const videos = typeof doc.querySelectorAll === 'function' ? Array.from(doc.querySelectorAll('video')) : [original];
    if (videos.some((video) => video !== original && videoHasMedia(video)) || videoHasMedia(original)) {
      setStatus('原播放器仍在播放或持有媒体源，请先结束原播放后再进入直连试点（不会与旧流同时播放）。', 'paused');
      return false;
    }
    const clone = doc.createElement('video');
    copyVideoAttributes(original, clone);
    const sessionId = ++playerCounter;
    let player;
    try {
      player = createPlayer({
        element: clone,
        csrf: auth.csrf,
        mediaOrigin: live.mediaOrigin,
        Hls,
        enabledChannels: ['live'],
        realLive: { itemId: live.itemId, urlSha256: live.urlSha256 },
        onFailure: (detail) => handleAsyncFailure(sessionId, detail),
      });
    } catch (error) {
      setStatus(directFailureMessage({
        code: error && error.code ? error.code : 'invalid_options',
        phase: error && error.phase ? error.phase : 'plan',
      }), 'error');
      return false;
    }
    if (!player || typeof player.play !== 'function' || typeof player.stop !== 'function') {
      setStatus('直连播放器初始化失败，不会自动回退代理；请点击“重试直连”手动重播。', 'error');
      return false;
    }
    try {
      if (original.paused !== true && typeof original.pause === 'function') original.pause();
    } catch { /* ignore */ }
    clone.addEventListener('ended', () => handleDirectEnded(sessionId));
    const parent = original.parentNode;
    if (!parent) {
      setStatus('页面视频节点不可用，无法进入直连试点。', 'error');
      return false;
    }
    const previousUi = captureOriginalPlayerUi();
    try {
      if (typeof original.replaceWith === 'function') original.replaceWith(clone);
      else parent.replaceChild(clone, original);
    } catch {
      setStatus('无法隔离原视频播放器，未启用任何代理回退。', 'error');
      return false;
    }
    originalVideo = original;
    cloneVideo = clone;
    activePlayer = player;
    activeSessionId = sessionId;
    pilotMode = true;
    savedPlayerUi = previousUi;
    savedControls = isolateOriginalControls();
    savedPanels = isolateOriginalPanels();
    savedEmpty = isolateEmptyOverlay();
    installIsolationListeners();
    syncOriginalPlayerUi('idle');
    updateControls();
    return true;
  }

  function handleDirectEnded(sessionId) {
    if (disposed || sessionId !== activeSessionId || !pilotMode || !activePlayer || !ui) return;
    opSeq += 1;
    operationBusy = false;
    playing = false;
    canRetry = true;
    setStatus('直连直播已结束。不会自动回退代理；请点击“重试直连”手动重播。', 'paused');
    updateControls();
  }

  function handleAsyncFailure(sessionId, detail) {
    if (disposed || sessionId !== activeSessionId || !pilotMode || !activePlayer || !ui) return;
    const code = safeText(detail && detail.code);
    if (code === 'cancelled') return;
    const afterStart = playing;
    opSeq += 1;
    operationBusy = false;
    playing = false;
    canRetry = true;
    setStatus(directFailureMessage({
      code,
      phase: safeText(detail && detail.phase),
    }, { afterStart }), 'error');
    updateControls();
  }

  function createLiveUi(panel, live) {
    const controls = createNode(doc, 'section', {
      id: 'direct-pilot-controls',
      class: 'direct-pilot-controls',
      style: 'display:flex;flex-direction:column;gap:8px;padding:8px 0;min-width:0;',
      'aria-label': '直连直播试点',
      'data-direct-pilot': 'live',
    });
    const head = createNode(doc, 'div', {
      style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;min-width:0;',
    },
      createNode(doc, 'strong', { style: 'font-size:.86rem;' }, '直连直播试点（仅管理员）'),
      createNode(doc, 'span', {
        id: 'direct-pilot-origin',
        class: 'direct-pilot-origin',
        style: 'font-family:var(--font-mono);font-size:.74rem;color:var(--text-muted);overflow-wrap:anywhere;',
      }, '来源 ' + live.mediaOrigin + ' · 条目 ' + live.itemId));
    const consentInput = createNode(doc, 'input', {
      type: 'checkbox',
      id: 'direct-pilot-consent',
      'data-direct-pilot-consent': '1',
      autocomplete: 'off',
    });
    const consentText = createNode(doc, 'span', {
      style: 'line-height:1.5;overflow-wrap:anywhere;font-size:.8rem;',
    }, '我已知晓：播放时浏览器将直接访问 ' + live.mediaOrigin +
      '，向该来源暴露当前网络 IP 地址；直连不会经 MyTV 代理，失败也不会自动回退。');
    const consentLabel = createNode(doc, 'label', {
      for: 'direct-pilot-consent',
      style: 'display:flex;gap:8px;align-items:flex-start;min-width:0;cursor:pointer;',
    }, consentInput, consentText);
    const buttonStyle = 'margin:0;white-space:nowrap;';
    const startButton = createNode(doc, 'button', {
      type: 'button',
      id: 'direct-pilot-start',
      class: 'btn btn-soft btn-sm',
      style: buttonStyle,
      'data-direct-pilot-action': 'start',
    }, '开始直连');
    const stopButton = createNode(doc, 'button', {
      type: 'button',
      id: 'direct-pilot-stop',
      class: 'btn btn-soft btn-sm',
      style: buttonStyle,
      'data-direct-pilot-action': 'stop',
    }, '停止直连');
    const retryButton = createNode(doc, 'button', {
      type: 'button',
      id: 'direct-pilot-retry',
      class: 'btn btn-soft btn-sm',
      style: buttonStyle,
      'data-direct-pilot-action': 'retry',
    }, '重试直连');
    const actions = createNode(doc, 'div', {
      style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;min-width:0;',
    }, startButton, stopButton, retryButton);
    const status = createNode(doc, 'output', {
      id: 'direct-pilot-status',
      class: 'direct-pilot-status',
      style: 'display:block;margin:0;line-height:1.5;overflow-wrap:anywhere;font-size:.8rem;',
      role: 'status',
      'aria-live': 'polite',
      'data-direct-pilot-status': '1',
    });
    controls.append(head, consentLabel, actions, status);

    const anchor = (panel.querySelector && panel.querySelector('.player-controls')) ||
      (panel.querySelector && panel.querySelector('.video-shell'));
    if (anchor && typeof anchor.after === 'function') anchor.after(controls);
    else panel.append(controls);

    ui = {
      panel,
      controls,
      consent: consentInput,
      startButton,
      stopButton,
      retryButton,
      status,
      itemId: live.itemId,
      mediaOrigin: live.mediaOrigin,
    };
    consent = false;
    operationBusy = false;
    stopping = false;
    playing = false;
    canRetry = false;
    consentInput.checked = false;
    consentInput.addEventListener('change', () => {
      consent = Boolean(consentInput.checked);
      updateControls();
    });
    startButton.addEventListener('click', () => { void startPilot(); });
    stopButton.addEventListener('click', () => { void stopPilot(); });
    retryButton.addEventListener('click', () => { void startPilot(); });
    if (offline) {
      setStatus('网络已离线，无法开始直连；恢复后需重新勾选同意并手动重试。', 'offline');
    } else {
      setStatus('直连试点已就绪。请阅读并勾选同意项，再点击“开始直连”；不会自动探测或回退旧代理。', 'idle');
    }
    updateControls();
    return ui;
  }

  function syncLive() {
    const panel = doc.getElementById('player-panel');
    const live = sessionKey && pilotConfig ? pilotConfig.live : null;
    if (!sessionKey || !live || !panel) {
      if (pilotMode || activePlayer) {
        opSeq += 1;
        teardownDirect({ restore: false, reportRelease: true });
      }
      removeLiveUi();
      return;
    }
    if (ui && (ui.panel !== panel || !ui.controls.isConnected ||
        ui.itemId !== live.itemId || ui.mediaOrigin !== live.mediaOrigin)) {
      if (pilotMode || activePlayer) {
        opSeq += 1;
        teardownDirect({ restore: ui.panel === panel, reportRelease: true });
      }
      removeLiveUi();
    }
    if (!ui) createLiveUi(panel, live);
  }

  function scheduleReconcile() {
    if (disposed || reconcileQueued) return;
    reconcileQueued = true;
    const run = () => {
      reconcileQueued = false;
      reconcile();
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else Promise.resolve().then(run);
  }

  function cancelConfigRequest() {
    configGeneration += 1;
    const controller = configController;
    configController = null;
    if (controller && typeof controller.abort === 'function') {
      try { controller.abort(); } catch { /* ignore abort errors */ }
    }
  }

  function applySession(auth) {
    cancelConfigRequest();
    opSeq += 1;
    operationBusy = false;
    stopping = false;
    playing = false;
    canRetry = false;
    consent = false;
    teardownDirect({ restore: true, reportRelease: true });
    cleanupMatrix();
    removeLiveUi();
    sessionKey = auth ? auth.key : null;
    pilotConfig = null;
    configPhase = auth ? 'loading' : 'idle';
    if (auth) void loadConfig(auth);
  }

  function markConfigBlocked(auth) {
    if (disposed || !auth || sessionKey !== auth.key) return;
    pilotConfig = null;
    configPhase = 'blocked';
    scheduleReconcile();
  }

  async function loadConfig(auth) {
    const gen = ++configGeneration;
    const fetcher = resolveFetch();
    if (!fetcher) {
      markConfigBlocked(auth);
      return;
    }
    let controller = null;
    try {
      if (typeof globalThis.AbortController === 'function') controller = new globalThis.AbortController();
    } catch { controller = null; }
    configController = controller;
    let pending;
    try {
      const init = {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { Accept: 'application/json' },
      };
      if (controller) init.signal = controller.signal;
      pending = fetcher(PILOT_CONFIG_ENDPOINT, init);
    } catch {
      if (gen === configGeneration) markConfigBlocked(auth);
      return;
    }
    try {
      const response = await pending;
      if (disposed || gen !== configGeneration || sessionKey !== auth.key) return;
      if (!response) {
        markConfigBlocked(auth);
        return;
      }
      const status = typeof response.status === 'number' ? response.status : 0;
      if (status === 404) {
        pilotConfig = Object.freeze({ adminMatrix: false, live: null });
        configPhase = 'ready';
        scheduleReconcile();
        return;
      }
      if (status === 401 || status === 403) {
        markConfigBlocked(auth);
        return;
      }
      const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
      if (!ok || typeof response.json !== 'function') {
        markConfigBlocked(auth);
        return;
      }
      let data;
      try { data = await response.json(); } catch {
        markConfigBlocked(auth);
        return;
      }
      if (disposed || gen !== configGeneration || sessionKey !== auth.key) return;
      const parsed = parsePilotConfig(data);
      if (!parsed) {
        markConfigBlocked(auth);
        return;
      }
      pilotConfig = parsed;
      configPhase = 'ready';
      scheduleReconcile();
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.code === 20)) return;
      if (gen !== configGeneration || disposed || sessionKey !== auth.key) return;
      markConfigBlocked(auth);
    } finally {
      if (configController === controller) configController = null;
    }
  }

  async function startPilot() {
    if (disposed || !ui || operationBusy || stopping) return;
    if (offline || isOfflineNavigator(win)) {
      offline = true;
      consent = false;
      if (ui) ui.consent.checked = false;
      setStatus('网络已离线，无法开始直连；恢复后需重新勾选同意并手动重试。', 'offline');
      updateControls();
      return;
    }
    if (!consent) {
      setStatus('请先勾选同意向媒体来源暴露当前网络 IP 地址后再开始直连。', 'idle');
      updateControls();
      return;
    }
    const auth = currentSession();
    if (!auth || !pilotConfig || !pilotConfig.live || !ui.controls.isConnected) {
      scheduleReconcile();
      return;
    }
    if (!ensurePilotIsolation()) {
      updateControls();
      return;
    }
    const player = activePlayer;
    if (!player) {
      updateControls();
      return;
    }
    const seq = ++opSeq;
    operationBusy = true;
    canRetry = false;
    setStatus('正在申请直连租约并连接：' + ui.itemId + '…', 'loading');
    updateControls();
    try {
      await queueStop(player);
      if (disposed || seq !== opSeq || !pilotMode || player !== activePlayer || !ui) return;
      if (!currentSession()) {
        scheduleReconcile();
        return;
      }
      await player.play(ui.itemId);
      if (disposed || seq !== opSeq || !pilotMode || player !== activePlayer || !ui) return;
      operationBusy = false;
      playing = true;
      canRetry = false;
      setStatus('直连播放中：' + ui.itemId + '（严格直连，不回退代理）。', 'playing');
      updateControls();
    } catch (error) {
      if (disposed || seq !== opSeq || !pilotMode || player !== activePlayer || !ui) return;
      const code = safeText(error && error.code);
      if (code === 'cancelled') {
        operationBusy = false;
        updateControls();
        return;
      }
      operationBusy = false;
      playing = false;
      canRetry = true;
      setStatus(directFailureMessage({
        code,
        phase: safeText(error && error.phase),
      }), 'error');
      updateControls();
    }
  }

  async function stopPilot() {
    if (disposed || !ui) return;
    if (!pilotMode && !activePlayer) {
      setStatus('当前没有进行中的直连播放。', 'idle');
      return;
    }
    if (stopping) return;
    const seq = ++opSeq;
    const pending = teardownDirect({ restore: true, reportRelease: true });
    playing = false;
    operationBusy = false;
    canRetry = false;
    stopping = true;
    consent = false;
    if (ui) ui.consent.checked = false;
    setStatus('正在停止直连并确认释放租约…', 'loading');
    updateControls();
    const result = await pending;
    if (disposed || seq !== opSeq || !ui) return;
    stopping = false;
    if (result && result.released === true) {
      setStatus('已停止直连，已确认释放租约并恢复原播放器。', 'idle');
    } else {
      setStatus('已在本地停止直连并恢复原播放器；服务端未确认释放租约，将在租约到期后自动收敛（不会自动回退代理）。', 'paused');
    }
    updateControls();
  }

  function onOffline() {
    if (disposed) return;
    offline = true;
    if (!ui) return;
    consent = false;
    if (ui) ui.consent.checked = false;
    if (pilotMode || activePlayer) {
      opSeq += 1;
      operationBusy = false;
      stopping = false;
      playing = false;
      canRetry = true;
      teardownDirect({ restore: true, reportRelease: true });
      setStatus('网络已离线，直连已停止；恢复后不会自动重连或回退代理，请重新勾选同意后手动重试。', 'offline');
    } else {
      setStatus('网络已离线，无法开始直连；恢复后需重新勾选同意并手动重试。', 'offline');
    }
    updateControls();
  }

  function onOnline() {
    if (disposed) return;
    const wasOffline = offline;
    offline = false;
    if (!wasOffline || !ui) return;
    if (canRetry) {
      setStatus('网络已恢复，请重新勾选同意后手动重试；不会自动重连或回退代理。', 'paused');
    } else {
      setStatus('网络已恢复，请勾选同意后手动开始直连。', 'idle');
    }
    updateControls();
  }

  function onPageHide() {
    if (disposed) return;
    pageHidden = true;
    opSeq += 1;
    consent = false;
    operationBusy = false;
    stopping = false;
    playing = false;
    canRetry = false;
    teardownDirect({ restore: true, reportRelease: true });
    removeLiveUi();
    cleanupMatrix();
  }

  function onPageShow() {
    if (disposed) return;
    pageHidden = false;
    scheduleReconcile();
  }

  function reconcile() {
    if (disposed || reconciling || pageHidden) return;
    reconciling = true;
    try {
      const auth = readAuth();
      const nextKey = auth ? auth.key : null;
      if (nextKey !== sessionKey) applySession(auth);
      if (!sessionKey || configPhase !== 'ready' || !pilotConfig) {
        cleanupMatrix();
        if (pilotMode || activePlayer) {
          opSeq += 1;
          teardownDirect({ restore: true, reportRelease: true });
        }
        removeLiveUi();
        return;
      }
      syncMatrix();
      syncLive();
    } finally {
      reconciling = false;
    }
  }

  const winListeners = [];
  function addWinListener(type, handler) {
    if (!win || typeof win.addEventListener !== 'function') return;
    win.addEventListener(type, handler);
    winListeners.push({ type, handler });
  }
  addWinListener('offline', onOffline);
  addWinListener('online', onOnline);
  addWinListener('pagehide', onPageHide);
  addWinListener('pageshow', onPageShow);
  addWinListener('popstate', scheduleReconcile);
  addWinListener('hashchange', scheduleReconcile);
  addWinListener('mytv:live-ready', scheduleReconcile);

  const Observer = (win && win.MutationObserver) || globalThis.MutationObserver;
  if (typeof Observer === 'function') {
    const target = doc.body || doc.documentElement || doc;
    if (target) {
      try {
        observer = new Observer(() => scheduleReconcile());
        observer.observe(target, { childList: true, subtree: true });
      } catch {
        observer = null;
      }
    }
  }

  reconcile();

  function cleanup() {
    if (cleaned) return Promise.resolve();
    cleaned = true;
    disposed = true;
    cancelConfigRequest();
    if (observer) {
      try { observer.disconnect(); } catch { /* ignore */ }
      observer = null;
    }
    for (const entry of winListeners) {
      try {
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener(entry.type, entry.handler);
        }
      } catch { /* ignore */ }
    }
    winListeners.length = 0;
    opSeq += 1;
    const pending = teardownDirect({ restore: true, reportRelease: true });
    removeLiveUi();
    cleanupMatrix();
    return Promise.resolve(pending).then(() => undefined, () => undefined);
  }

  return cleanup;
}
