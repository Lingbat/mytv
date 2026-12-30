// Local-only 0.17.2 live product integration for the loopback direct-pilot
// fixture. Never imported by public/ or production builds.

import { createPilotPlayer } from './player.js';

const LIVE_ITEMS = Object.freeze(['live-1', 'live-2']);
const ITEM_LABELS = Object.freeze({ 'live-1': '直播 1', 'live-2': '直播 2' });
const ORIGINAL_CONTROL_IDS = Object.freeze([
  'player-play',
  'player-mute',
  'player-volume',
  'player-fullscreen',
]);
const LIVE_SHORTCUT_PATTERN = /^(?:[0-9]|[qQ+\-=])$/;
const ORIGINAL_UI_IDS = Object.freeze([
  'now-playing-eyebrow',
  'now-playing-title',
  'now-playing-meta',
  'now-playing-line',
  'player-status',
  'player-status-row',
]);
const ACTIVE_STATUS = '直连播放中';
const DIRECT_LIVE_META = '合成直播 · 本地验证';
const NO_PROXY_TAIL = '不会自动回退代理；请点击“重试直连”手动重播。';

function labelFor(itemId) {
  return ITEM_LABELS[itemId] || '直连直播';
}

function safeText(value) {
  return typeof value === 'string' ? value : '';
}

function describeFailure(detail = {}) {
  const code = safeText(detail.code);
  const phase = safeText(detail.phase);
  if (code === 'ended' || phase === 'ended') return '直播已结束';
  if (code === 'issuer_expired') return phase === 'lease' ? '来源凭据已过期，播放租约到期' : '来源凭据已过期';
  if (code === 'lease_expired' || code === 'plan_expired') return '播放租约已到期';
  if (code === 'renew_failed' || code === 'invalid_renewal' || code === 'lease_mismatch' || phase === 'renew') {
    return '播放授权续租失败';
  }
  if (phase === 'lease') return '播放租约已到期';
  if (code === 'media_unreachable' || code === 'decode_failed' || code === 'origin_auth_failed' || phase === 'media') {
    return '媒体直连中断';
  }
  if (code === 'origin_not_allowed' || code === 'https_required') {
    return '媒体来源不符合匿名 HTTPS 直连限制';
  }
  if (code === 'format_unsupported' || code === 'invalid_device' || code === 'invalid_options') {
    return '当前终端或配置不支持直连试点';
  }
  if (code === 'channel_disabled' || code === 'invalid_item') return '直连试点频道未启用';
  if (code === 'lease_conflict' || code === 'concurrency_limit' || code === 'late_lease' || code === 'invalid_lease') {
    return '直连租约冲突或并发受限';
  }
  if (code === 'timeout' || code === 'control_unreachable' || code === 'control_http_error' || code === 'control_bad_response') {
    return '同源控制面暂不可用';
  }
  return '直连播放失败';
}

export function liveFailureMessage(detail = {}, { afterStart = false } = {}) {
  const code = safeText(detail.code);
  if (code === 'cancelled') return '';
  const reason = describeFailure(detail);
  const prefix = afterStart ? '直连播放已停止：' : '直连播放失败：';
  return prefix + reason + '。' + NO_PROXY_TAIL;
}

function createNode(doc, tag, attributes = {}, text = '') {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    node.setAttribute(key, value === true ? '' : String(value));
  }
  if (text) node.textContent = text;
  return node;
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

function copyVideoAttributes(source, target) {
  const skip = new Set(['src']);
  if (source && source.attributes && typeof source.attributes.length === 'number') {
    for (let index = 0; index < source.attributes.length; index += 1) {
      const attr = source.attributes[index];
      if (!attr || skip.has(attr.name)) continue;
      try { target.setAttribute(attr.name, attr.value); } catch { /* best effort */ }
    }
  } else if (source && typeof source.getAttributeNames === 'function') {
    for (const name of source.getAttributeNames()) {
      if (skip.has(name)) continue;
      try { target.setAttribute(name, source.getAttribute(name)); } catch { /* best effort */ }
    }
  }
  if (!target.getAttribute('id')) target.setAttribute('id', 'video-player');
  if (target.getAttribute('controls') === null) target.setAttribute('controls', '');
}

function isOfflineNavigator(win) {
  return Boolean(win && win.navigator && win.navigator.onLine === false);
}

export function mountLivePilot(options = {}) {
  const doc = options.document || globalThis.document || null;
  const win = options.window || (doc && doc.defaultView) || globalThis.window || null;
  if (!doc) return function cleanup() { return Promise.resolve(); };

  const createPlayer = typeof options.createPlayer === 'function'
    ? options.createPlayer
    : createPilotPlayer;
  const mediaOrigin = options.mediaOrigin;
  const csrf = options.csrf;
  const Hls = options.Hls;

  let disposed = false;
  let cleaned = false;
  let reconciling = false;
  let ui = null;
  let observer = null;
  let activePlayer = null;
  let activeSessionId = 0;
  let sessionCounter = 0;
  let originalVideo = null;
  let cloneVideo = null;
  let savedControls = [];
  let savedEmpty = null;
  let savedPlayerUi = null;
  let isolationListeners = [];
  let pilotMode = false;
  let opSeq = 0;
  let lastItemId = null;
  let activeItemId = null;
  let offline = false;
  let pageHidden = false;
  let stopTail = Promise.resolve();

  function queueStop(player, options) {
    const run = stopTail.then(
      () => stopPlayer(player, options),
      () => stopPlayer(player, options),
    );
    stopTail = run.then(() => undefined, () => undefined);
    return run;
  }

  function syncOriginalPlayerUi(text, state = 'idle') {
    const label = '直连' + labelFor(activeItemId || lastItemId);
    const normalized = state || 'idle';
    const eyebrow = doc.getElementById('now-playing-eyebrow');
    const title = doc.getElementById('now-playing-title');
    const meta = doc.getElementById('now-playing-meta');
    const line = doc.getElementById('now-playing-line');
    const row = doc.getElementById('player-status-row');
    if (eyebrow) {
      eyebrow.textContent = normalized === 'playing' ? '直连播放中'
        : normalized === 'loading' ? '直连试点'
        : normalized === 'error' ? '直连失败'
        : normalized === 'offline' ? '直连离线'
        : normalized === 'paused' ? '直连待重播'
        : '直连试点';
    }
    if (title) {
      title.textContent = normalized === 'error' ? label + ' · 直连失败'
        : normalized === 'offline' ? label + ' · 离线'
        : normalized === 'paused' ? label + ' · 待重播'
        : label;
    }
    if (meta) meta.textContent = DIRECT_LIVE_META;
    if (line) {
      line.textContent = normalized === 'playing' ? '直连'
        : normalized === 'loading' ? '连接中'
        : normalized === 'error' || normalized === 'offline' ? '失败'
        : normalized === 'paused' ? '待重播'
        : '直连';
    }
    if (row) {
      try { row.hidden = true; } catch { /* ignore */ }
    }
  }

  function setStatus(text, state = 'idle') {
    if (ui && ui.status) {
      ui.status.textContent = text;
      if (ui.status.dataset) ui.status.dataset.state = state;
    }
    if (pilotMode) syncOriginalPlayerUi(text, state);
  }

  function updatePressed(itemId) {
    if (!ui) return;
    for (const [id, button] of Object.entries(ui.buttons)) {
      try { button.setAttribute('aria-pressed', id === itemId ? 'true' : 'false'); } catch { /* ignore */ }
    }
  }

  function removeUi(target) {
    const controls = target && target.controls;
    if (!controls) return;
    if (typeof controls.remove === 'function') {
      try { controls.remove(); return; } catch { /* fall through */ }
    }
    if (controls.parentNode) {
      try { controls.parentNode.removeChild(controls); } catch { /* ignore */ }
    }
  }

  function createUi(panel) {
    const controls = createNode(doc, 'section', {
      id: 'pilot-live-controls',
      class: 'pilot-live-controls',
      style: 'display:flex;flex-direction:column;gap:8px;padding:8px 0;min-width:0;',
      'aria-label': '直连直播试点',
      'data-direct-pilot': 'live',
    });
    const row = createNode(doc, 'div', {
      class: 'pilot-live-actions',
      style: 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;min-width:0;',
    });
    const buttonStyle = 'margin:0;white-space:nowrap;';
    const buttons = {};
    for (const itemId of LIVE_ITEMS) {
      const suffix = itemId.endsWith('2') ? '2' : '1';
      const button = createNode(doc, 'button', {
        type: 'button',
        id: 'pilot-live-' + suffix,
        class: 'btn btn-soft btn-sm',
        style: buttonStyle,
        'data-pilot-live': itemId,
      }, '直连' + labelFor(itemId));
      button.addEventListener('click', () => { void startLive(itemId); });
      buttons[itemId] = button;
      row.append(button);
    }
    const stopButton = createNode(doc, 'button', {
      type: 'button',
      id: 'pilot-stop',
      class: 'btn btn-soft btn-sm',
      style: buttonStyle,
    }, '停止直连');
    stopButton.addEventListener('click', () => { void stopPilot(); });
    const retryButton = createNode(doc, 'button', {
      type: 'button',
      id: 'pilot-retry',
      class: 'btn btn-soft btn-sm',
      style: buttonStyle,
    }, '重试直连');
    retryButton.addEventListener('click', () => { void retryPilot(); });
    row.append(stopButton, retryButton);

    const status = createNode(doc, 'output', {
      id: 'pilot-status',
      class: 'pilot-status',
      style: 'display:block;margin:0;line-height:1.5;overflow-wrap:anywhere;',
      role: 'status',
      'aria-live': 'polite',
      'data-pilot-status': '1',
    }, '直连试点未开始（点击“直连直播 1/2”显式进入，不会自动代理）');
    controls.append(row, status);

    const anchor = (panel.querySelector && panel.querySelector('.player-controls')) ||
      (panel.querySelector && panel.querySelector('.video-shell'));
    if (anchor && typeof anchor.after === 'function') anchor.after(controls);
    else panel.append(controls);

    ui = { panel, controls, status, buttons, stopButton, retryButton };
    updatePressed(activeItemId);
    return ui;
  }

  function findPanel() {
    return doc.getElementById('player-panel') || null;
  }

  function removeIsolationListeners() {
    for (const entry of isolationListeners) {
      try { entry.target.removeEventListener(entry.type, entry.handler, entry.capture); } catch { /* ignore */ }
    }
    isolationListeners = [];
  }

  function originalScopes() {
    const scopes = [];
    if (ui && ui.panel) scopes.push(ui.panel);
    scopes.push(doc);
    return scopes;
  }

  function findOriginalElement(selector) {
    for (const scope of originalScopes()) {
      if (scope && typeof scope.querySelector === 'function') {
        const found = scope.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  function captureOriginalPlayerUi() {
    const state = { fields: [], controls: null, hint: null };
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
    const controls = findOriginalElement('.player-controls');
    if (controls) state.controls = { el: controls, hidden: Boolean(controls.hidden) };
    const hint = findOriginalElement('.player-hint');
    if (hint) state.hint = { el: hint, hidden: Boolean(hint.hidden) };
    return state;
  }

  function hideConflictingOriginalUi() {
    const controls = findOriginalElement('.player-controls');
    if (controls) {
      try { controls.hidden = true; } catch { /* ignore */ }
    }
    const hint = findOriginalElement('.player-hint');
    if (hint) {
      try { hint.hidden = true; } catch { /* ignore */ }
    }
    const row = doc.getElementById('player-status-row');
    if (row) {
      try { row.hidden = true; } catch { /* ignore */ }
    }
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
    if (state.controls && state.controls.el) {
      try { state.controls.el.hidden = state.controls.hidden; } catch { /* ignore */ }
    }
    if (state.hint && state.hint.el) {
      try { state.hint.el.hidden = state.hint.hidden; } catch { /* ignore */ }
    }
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
    if (clone && clone !== original) {
      try { if (typeof clone.pause === 'function') clone.pause(); } catch { /* ignore */ }
      try { if (typeof clone.removeAttribute === 'function') clone.removeAttribute('src'); } catch { /* ignore */ }
      try { if (typeof clone.load === 'function') clone.load(); } catch { /* ignore */ }
    }
    for (const entry of savedControls) {
      try { entry.el.disabled = entry.disabled; } catch { /* ignore */ }
    }
    if (savedEmpty && savedEmpty.el) {
      try { savedEmpty.el.hidden = savedEmpty.hidden; } catch { /* ignore */ }
    }
    restoreOriginalPlayerUi();
  }

  function teardownSession({ restore = false, reportRelease = false } = {}) {
    opSeq += 1;
    activeSessionId += 1;
    activeItemId = null;
    const player = activePlayer;
    activePlayer = null;
    const pending = queueStop(player, reportRelease ? { reportRelease: true } : undefined);
    removeIsolationListeners();
    if (restore) restoreOriginalVideo();
    originalVideo = null;
    cloneVideo = null;
    savedControls = [];
    savedEmpty = null;
    savedPlayerUi = null;
    pilotMode = false;
    return pending;
  }

  function reconcile() {
    if (disposed || reconciling || pageHidden) return;
    reconciling = true;
    try {
      const panel = findPanel();
      if (!panel) {
        if (pilotMode || ui) teardownSession({ restore: false });
        if (ui) {
          removeUi(ui);
          ui = null;
        }
        return;
      }
      if (ui && (ui.panel !== panel || !ui.controls || !ui.controls.isConnected)) {
        teardownSession({ restore: ui.panel === panel });
        removeUi(ui);
        ui = null;
      }
      if (!ui) {
        createUi(panel);
        if (offline) setStatus('网络已离线；恢复后需手动选择直连直播。', 'offline');
      }
    } finally {
      reconciling = false;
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

  function isolateEmptyOverlay() {
    const el = doc.getElementById('player-empty');
    if (!el) return null;
    const saved = { el, hidden: Boolean(el.hidden) };
    try { el.hidden = true; } catch { /* ignore */ }
    return saved;
  }

  function onIsolationClick(event) {
    if (!pilotMode || !event) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const button = target.closest('button[data-action="play-channel"]');
    if (!button) return;
    const list = doc.getElementById('channel-list');
    if (list && typeof list.contains === 'function' && !list.contains(button)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    else if (typeof event.stopPropagation === 'function') event.stopPropagation();
    setStatus('直连试点中，请先点击“停止直连”退出后再切换普通频道。', 'paused');
  }

  function onIsolationKeydown(event) {
    if (!pilotMode || !event) return;
    if (event.defaultPrevented) return;
    const key = safeText(event.key);
    if (!LIVE_SHORTCUT_PATTERN.test(key)) return;
    const target = event.target;
    const tag = target && typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tag))) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    else if (typeof event.stopPropagation === 'function') event.stopPropagation();
  }

  function onIsolationRemote(event) {
    if (!pilotMode || !event) return;
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    else if (typeof event.stopPropagation === 'function') event.stopPropagation();
  }

  function installIsolationListeners() {
    const add = (target, type, handler, capture) => {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, capture);
      isolationListeners.push({ target, type, handler, capture });
    };
    add(doc, 'click', onIsolationClick, true);
    add(win, 'keydown', onIsolationKeydown, true);
    add(win, 'mytv:remote', onIsolationRemote, true);
  }

  function originalPlaybackBusy(video) {
    if (!video) return false;
    const currentSrc = typeof video.currentSrc === 'string' ? video.currentSrc.trim() : '';
    const srcProp = typeof video.src === 'string' ? video.src.trim() : '';
    const srcAttr = typeof video.getAttribute === 'function' ? (video.getAttribute('src') || '').trim() : '';
    const hasSrcObject = video.srcObject !== null && video.srcObject !== undefined;
    const playing = video.paused === false && video.ended !== true;
    const readyState = typeof video.readyState === 'number' ? video.readyState : 0;
    return Boolean(currentSrc || srcProp || srcAttr || hasSrcObject || playing || readyState > 0);
  }

  function ensurePilotIsolation() {
    if (pilotMode) return true;
    if (disposed) return false;
    const original = doc.getElementById('video-player');
    if (!original) {
      setStatus('页面缺少可复用的视频播放器，无法进入直连试点。', 'error');
      return false;
    }
    if (originalPlaybackBusy(original)) {
      setStatus('原播放器仍在播放或持有媒体源，请先结束原播放后再进入直连试点。', 'paused');
      return false;
    }
    const clone = doc.createElement('video');
    copyVideoAttributes(original, clone);
    const sessionId = ++sessionCounter;
    let player;
    try {
      player = createPlayer({
        element: clone,
        csrf,
        mediaOrigin,
        Hls,
        enabledChannels: ['live'],
        onFailure: (detail) => handleAsyncFailure(sessionId, detail),
      });
    } catch (error) {
      setStatus(liveFailureMessage({
        code: error && error.code ? error.code : 'invalid_options',
        phase: error && error.phase ? error.phase : 'plan',
      }, { afterStart: false }), 'error');
      return false;
    }
    if (!player || typeof player.play !== 'function' || typeof player.stop !== 'function') {
      setStatus('直连播放器初始化失败，不会自动回退代理；请点击“重试直连”手动重播。', 'error');
      return false;
    }
    try {
      if (original.paused !== true && typeof original.pause === 'function') original.pause();
    } catch { /* ignore */ }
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
    savedEmpty = isolateEmptyOverlay();
    hideConflictingOriginalUi();
    installIsolationListeners();
    updatePressed(null);
    return true;
  }

  function handleAsyncFailure(sessionId, detail) {
    if (disposed || sessionId !== activeSessionId || !pilotMode || !activePlayer) return;
    if (!activeItemId) return;
    const code = safeText(detail && detail.code);
    if (code === 'cancelled') return;
    const phase = safeText(detail && detail.phase);
    activeItemId = null;
    opSeq += 1;
    updatePressed(null);
    setStatus(liveFailureMessage({ code, phase }, { afterStart: true }), 'error');
  }

  async function startLive(itemId) {
    if (disposed || !LIVE_ITEMS.includes(itemId)) return;
    lastItemId = itemId;
    if (!ensurePilotIsolation()) return;
    const seq = ++opSeq;
    activeItemId = null;
    updatePressed(null);
    if (offline || isOfflineNavigator(win)) {
      setStatus('网络已离线，直连无法开始；恢复后请点击“重试直连”手动重播。', 'offline');
      return;
    }
    setStatus('正在申请直连租约并连接：' + labelFor(itemId) + '…', 'loading');
    const player = activePlayer;
    if (!player) return;
    await queueStop(player);
    if (disposed || seq !== opSeq || player !== activePlayer) return;
    try {
      await player.play(itemId);
      if (disposed || seq !== opSeq || player !== activePlayer) return;
      activeItemId = itemId;
      updatePressed(itemId);
      setStatus(ACTIVE_STATUS + '：' + labelFor(itemId) + '（严格直连，不回退代理）', 'playing');
    } catch (error) {
      if (disposed || seq !== opSeq || player !== activePlayer) return;
      activeItemId = null;
      updatePressed(null);
      const code = safeText(error && error.code);
      if (code === 'cancelled') return;
      setStatus(liveFailureMessage({
        code,
        phase: safeText(error && error.phase),
      }, { afterStart: false }), 'error');
    }
  }

  async function stopPilot() {
    const hadPilot = pilotMode;
    if (!hadPilot) {
      updatePressed(null);
      setStatus('当前没有进行中的直连试点。', 'idle');
      return;
    }
    const pending = teardownSession({ restore: true, reportRelease: true });
    updatePressed(null);
    setStatus('正在停止直连试点并确认租约释放…', 'loading');
    const result = await pending;
    if (disposed || !ui) return;
    if (result && result.released === true) {
      setStatus('已停止直连试点，已释放租约并恢复原播放器。', 'idle');
    } else {
      setStatus('已本地停止直连试点并恢复原播放器；服务端未确认释放租约，待到期自动收敛。', 'paused');
    }
  }

  async function retryPilot() {
    if (disposed) return;
    if (offline || isOfflineNavigator(win)) {
      setStatus('网络仍离线，恢复后请点击“重试直连”手动重播。', 'offline');
      return;
    }
    if (!lastItemId) {
      setStatus('请先选择“直连直播 1”或“直连直播 2”。', 'idle');
      return;
    }
    await startLive(lastItemId);
  }

  function onOffline() {
    if (disposed) return;
    offline = true;
    if (!pilotMode) {
      if (ui) setStatus('网络已离线；恢复后需手动选择直连直播。', 'offline');
      return;
    }
    opSeq += 1;
    activeItemId = null;
    updatePressed(null);
    const player = activePlayer;
    if (player) void queueStop(player);
    setStatus('网络已离线，直连已停止；恢复后请点击“重试直连”手动重播，不会自动重连或回退代理。', 'offline');
  }

  function onOnline() {
    if (disposed) return;
    const wasOffline = offline;
    offline = false;
    if (!wasOffline) return;
    if (pilotMode && !activeItemId) {
      setStatus('网络已恢复，请点击“重试直连”手动重播，不会自动重连或回退代理。', 'paused');
    } else if (ui && !pilotMode) {
      setStatus('网络已恢复，可手动选择直连直播。', 'idle');
    }
  }

  function onPageHide() {
    if (disposed) return;
    pageHidden = true;
    const pending = teardownSession({ restore: true });
    if (ui) {
      removeUi(ui);
      ui = null;
    }
    lastItemId = null;
    activeItemId = null;
    offline = false;
    void pending;
  }

  function onPageShow() {
    if (disposed) return;
    pageHidden = false;
    reconcile();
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
  addWinListener('popstate', reconcile);
  addWinListener('hashchange', reconcile);

  reconcile();

  const Observer = (win && win.MutationObserver) || globalThis.MutationObserver;
  if (typeof Observer === 'function') {
    const target = doc.body || doc.documentElement || doc;
    if (target) {
      try {
        observer = new Observer(() => reconcile());
        observer.observe(target, { childList: true, subtree: true });
      } catch {
        observer = null;
      }
    }
  }

  function cleanup() {
    if (cleaned) return Promise.resolve();
    cleaned = true;
    disposed = true;
    if (observer) {
      try { observer.disconnect(); } catch { /* ignore */ }
      observer = null;
    }
    for (const entry of winListeners) {
      try { if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener(entry.type, entry.handler);
      } } catch { /* ignore */ }
    }
    winListeners.length = 0;
    const pending = teardownSession({ restore: true });
    if (ui) {
      removeUi(ui);
      ui = null;
    }
    return pending;
  }

  return cleanup;
}
