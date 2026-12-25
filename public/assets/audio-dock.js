/* Global MyTV audio dock.
 * The dock is presentation-only: media, reconnects and leases belong to the
 * injected audio session. Every node is created through the supplied `h`.
 */

const STATUS_LABELS = Object.freeze({
  idle: '已停止',
  buffering: '正在缓冲…',
  playing: '正在播放',
  paused: '已暂停',
  reconnecting: '正在重连…',
  error: '播放出错，请稍后重试',
  unsupported: '当前格式不支持',
});

let dockSequence = 0;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function looksLikeState(value) {
  return isObject(value) &&
    ('current' in value || 'status' in value || 'queue' in value ||
     'volume' in value || 'muted' in value);
}

function asText(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text || fallback;
}

function normalizeStatus(value) {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(STATUS_LABELS, status) ? status : 'idle';
}

function clampVolume(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.min(1, Math.max(0, number));
}

function safeArtworkUrl(value) {
  const url = asText(value);
  if (!url) return '';
  if (/^(?:javascript|data|vbscript|file):/i.test(url)) return '';
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('//')) return '';
  return url;
}

function firstGlyph(value) {
  const chars = Array.from(asText(value, '音'));
  return chars[0] || '音';
}

function normalizeStreams(value) {
  if (!Array.isArray(value)) return [];
  const streams = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (typeof item === 'string' && item.trim()) {
      streams.push({ id: item.trim(), label: '' });
      continue;
    }
    if (!isObject(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
    streams.push(item);
  }
  return streams;
}

function formatStreamLabel(stream, index) {
  if (stream && typeof stream.label === 'string' && stream.label.trim()) {
    return stream.label.trim();
  }
  if (stream && typeof stream.name === 'string' && stream.name.trim()) {
    return stream.name.trim();
  }
  const parts = [];
  const codec = stream && typeof stream.codec === 'string' ? stream.codec.trim() : '';
  if (codec) parts.push(codec.toUpperCase());
  const bitrate = stream ? Number(stream.bitrateKbps) : NaN;
  if (Number.isFinite(bitrate) && bitrate > 0) parts.push(Math.round(bitrate) + ' kbps');
  const protocol = stream && typeof stream.protocol === 'string' ? stream.protocol.trim() : '';
  if (protocol) parts.push(protocol);
  return parts.length ? parts.join(' · ') : '线路 ' + (index + 1);
}

function formatStreamMeta(stream) {
  if (!isObject(stream)) return '';
  const parts = [];
  const codec = typeof stream.codec === 'string' ? stream.codec.trim() : '';
  if (codec) parts.push(codec.toUpperCase());
  const bitrate = Number(stream.bitrateKbps);
  if (Number.isFinite(bitrate) && bitrate > 0) parts.push(Math.round(bitrate) + ' kbps');
  const protocol = typeof stream.protocol === 'string' ? stream.protocol.trim() : '';
  if (protocol) parts.push(protocol);
  return parts.join(' · ');
}

function finiteNumber(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number)
    ? number
    : null;
}

function formatClock(value) {
  const total = Math.max(0, Math.floor(Number(value) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const paddedSeconds = String(seconds).padStart(2, '0');
  if (hours > 0) return hours + ':' + String(minutes).padStart(2, '0') + ':' + paddedSeconds;
  return minutes + ':' + paddedSeconds;
}

function isSeekableMusic(current) {
  return Boolean(
    isObject(current) &&
    current.type === 'music' &&
    isObject(current.capabilities) &&
    current.capabilities.seekable === true
  );
}

function audioKindOf(current) {
  if (!isObject(current)) return 'idle';
  return current.type === 'music' ? 'music' : 'radio';
}

const MINI_STYLES = `
:root { color-scheme: dark; }
[hidden] { display: none !important; }
html, body { margin: 0; padding: 0; background: #070d15; color: #e8eef6; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
.audio-mini-player { box-sizing: border-box; display: grid; grid-template-columns: 44px minmax(0, 1fr); gap: 10px; align-items: center; min-height: 118px; padding: 10px 12px; border: 1px solid rgba(148, 176, 204, .28); border-radius: 14px; background: linear-gradient(180deg, #122033 0%, #09111c 100%); }
.audio-mini-artwork { display: grid; place-items: center; width: 44px; height: 44px; overflow: hidden; border: 1px solid rgba(148, 176, 204, .2); border-radius: 11px; background: #152233; color: #5eead4; font-weight: 800; }
.audio-mini-artwork img { width: 100%; height: 100%; object-fit: cover; }
.audio-mini-copy { min-width: 0; display: grid; gap: 3px; }
.audio-mini-title { overflow: hidden; font-size: 14px; font-weight: 700; text-overflow: ellipsis; white-space: nowrap; }
.audio-mini-status { color: #9eb0c5; font-size: 11px; }
.audio-mini-controls { grid-column: 1 / -1; display: flex; align-items: center; justify-content: center; gap: 6px; }
.audio-mini-btn { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 1px solid rgba(148, 176, 204, .2); border-radius: 8px; background: rgba(255,255,255,.03); color: #e8eef6; font: inherit; cursor: pointer; }
.audio-mini-btn:hover, .audio-mini-btn[aria-pressed="true"] { border-color: #5eead4; color: #5eead4; }
.audio-mini-btn[disabled] { opacity: .42; cursor: not-allowed; }
.audio-mini-btn[data-audio-action="close"] { margin-left: 6px; color: #9eb0c5; }
.audio-mini-player.is-music { border-color: rgba(94, 234, 212, .36); background: linear-gradient(180deg, #112a31 0%, #09131a 100%); }
.audio-mini-player.is-music .audio-mini-title { color: #f1fffc; }
`;

function miniElement(doc, tag, attrs, ...children) {
  const node = doc.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'on') {
        for (const [eventName, handler] of Object.entries(value)) {
          if (typeof node.addEventListener === 'function') node.addEventListener(eventName, handler);
        }
      } else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  }
  const append = child => {
    if (child === null || child === undefined || child === false) return;
    if (child && typeof child === 'object' && ('nodeType' in child || typeof child.append === 'function')) node.append(child);
    else if (typeof doc.createTextNode === 'function') node.append(doc.createTextNode(String(child)));
    else node.append(String(child));
  };
  for (const child of children.flat(Infinity)) append(child);
  return node;
}

function selectedStreamId(state, current, streams) {
  const candidates = [
    state.streamId,
    state.currentStreamId,
    state.selectedStreamId,
    isObject(state.stream) ? state.stream.id : '',
    current.streamId,
    current.currentStreamId,
    current.selectedStreamId,
    current.activeStreamId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    if (streams.some(stream => stream.id === candidate)) return candidate;
  }
  return streams[0]?.id || '';
}

function isNodeWithin(container, node) {
  if (!container || !node) return false;
  if (typeof container.contains === 'function') {
    try { return container.contains(node); } catch { /* fall back to parent walk */ }
  }
  let cursor = node;
  while (cursor) {
    if (cursor === container) return true;
    cursor = cursor.parentNode || null;
  }
  return false;
}

function setAttr(node, name, value) {
  if (!node || typeof node.setAttribute !== 'function') return;
  node.setAttribute(name, String(value));
}

function removeAttr(node, name) {
  if (!node) return;
  if (typeof node.removeAttribute === 'function') node.removeAttribute(name);
}

function setHidden(node, hidden) {
  if (!node) return;
  const value = Boolean(hidden);
  try { node.hidden = value; } catch { /* use the attribute below */ }
  if (value) setAttr(node, 'hidden', '');
  else removeAttr(node, 'hidden');
}

function setDisabled(node, disabled) {
  if (!node) return;
  const value = Boolean(disabled);
  try { node.disabled = value; } catch { /* use the attribute below */ }
  if (value) setAttr(node, 'disabled', '');
  else removeAttr(node, 'disabled');
}

function setText(node, value) {
  if (node) node.textContent = value === null || value === undefined ? '' : String(value);
}

function setClassFlag(node, className, enabled) {
  if (!node || !className) return;
  if (node.classList && typeof node.classList.add === 'function' &&
      typeof node.classList.remove === 'function') {
    try {
      if (enabled) node.classList.add(className);
      else node.classList.remove(className);
      return;
    } catch { /* fall through to class metadata */ }
  }
  const raw = node.className !== undefined
    ? node.className
    : (typeof node.getAttribute === 'function' ? node.getAttribute('class') : '') || '';
  const names = String(raw || '').split(/\s+/).filter(Boolean).filter(name => name !== className);
  if (enabled) names.push(className);
  const value = names.join(' ');
  try {
    node.className = value;
  } catch {
    if (typeof node.setAttribute === 'function') node.setAttribute('class', value);
  }
}

function setControlValue(node, value) {
  if (!node) return;
  try { node.value = String(value); } catch { /* fall back to attribute */ }
  if (node.value === undefined) setAttr(node, 'value', value);
}

function replaceChildrenSafe(node, children) {
  if (!node) return;
  if (typeof node.replaceChildren === 'function') {
    node.replaceChildren(...children);
    return;
  }
  setText(node, '');
  if (typeof node.append === 'function') node.append(...children);
  else {
    for (const child of children) {
      if (typeof node.appendChild === 'function') node.appendChild(child);
    }
  }
}

function appendNode(parent, node) {
  if (!parent || !node) return;
  if (typeof parent.append === 'function') parent.append(node);
  else if (typeof parent.appendChild === 'function') parent.appendChild(node);
}

function removeNode(node) {
  if (!node) return;
  if (typeof node.remove === 'function') {
    node.remove();
    return;
  }
  if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
    node.parentNode.removeChild(node);
  }
}

function readSessionState(session, hint) {
  if (isObject(hint) && 'current' in hint) return hint;
  if (session && typeof session.getState === 'function') {
    try {
      const state = session.getState();
      if (looksLikeState(state)) return state;
    } catch { /* the session remains the source of truth */ }
  }
  if (looksLikeState(hint)) return hint;
  return isObject(hint) ? hint : {};
}

function invokeSession(session, method, ...args) {
  if (!session || typeof session[method] !== 'function') return;
  try {
    const result = session[method](...args);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch { /* the session owns playback errors and retry state */ }
}

function startCompact(options) {
  if (options && typeof options.compact === 'boolean') return options.compact;
  if (options && typeof options.smallScreen === 'boolean') return options.smallScreen;
  const view = typeof globalThis !== 'undefined' ? globalThis : null;
  const win = view && view.window ? view.window : null;
  const matchMedia = view && typeof view.matchMedia === 'function'
    ? view.matchMedia.bind(view)
    : win && typeof win.matchMedia === 'function' ? win.matchMedia.bind(win) : null;
  if (matchMedia) {
    try { return Boolean(matchMedia('(max-width: 720px)').matches); } catch { /* fall through */ }
  }
  const width = Number.isFinite(view && view.innerWidth)
    ? view.innerWidth
    : Number.isFinite(win && win.innerWidth) ? win.innerWidth : NaN;
  if (Number.isFinite(width)) return width <= 720;
  // Without viewport information start as the expandable mini bar.
  return true;
}

function setSessionVolume(session, value) {
  for (const method of ['setVolume', 'setVolumeLevel', 'changeVolume']) {
    if (session && typeof session[method] === 'function') {
      invokeSession(session, method, value);
      return true;
    }
  }
  return false;
}

/**
 * Mount the cross-page global audio dock.
 *
 * @param {Element} root Host element that survives page route changes.
 * @param {Function} h Safe element factory: h(tag, attrs, ...children).
 * @param {object} session Audio session exposing subscribe/getState and controls.
 * @param {{expanded?: boolean, getLibrary?: () => object|null, library?: object|null}} [options]
 * @returns {{destroy: () => void}}
 */
export function mountAudioDock(root, h, session, options = {}) {
  if (!root || typeof h !== 'function') return { destroy() {} };

  const dockSequenceNumber = ++dockSequence;
  const detailsId = 'audio-dock-details-' + dockSequenceNumber;
  const barId = 'audio-dock-bar-' + dockSequenceNumber;
  const surfaceId = 'audio-dock-surface-' + dockSequenceNumber;
  const doc = options && options.document ? options.document : (typeof document !== 'undefined' ? document : null);
  const win = options && options.window
    ? options.window
    : (doc && doc.defaultView ? doc.defaultView : (typeof window !== 'undefined' ? window : null));
  const documentPictureInPicture = options && options.documentPictureInPicture
    ? options.documentPictureInPicture
    : ((win && win.documentPictureInPicture) ||
      (typeof globalThis !== 'undefined' ? globalThis.documentPictureInPicture : null));
  const onOpen = options && typeof options.onOpen === 'function' ? options.onOpen : null;
  const getLibrary = options && typeof options.getLibrary === 'function'
    ? options.getLibrary
    : (options && isObject(options.library) ? () => options.library : null);
  let expanded = typeof (options && options.expanded) === 'boolean'
    ? options.expanded
    : !startCompact(options);
  let disposed = false;
  let unsubscribe = null;
  let resolvedMusicLibrary = null;
  let subscribedLibrary = null;
  let unsubscribeLibrary = null;
  let favoriteFallback = null;
  let receivedInitialState = false;
  let lastArtworkKey = '';
  let lastStreamSignature = '';
  let streamOptionNodes = new Map();
  let volumeDraft = null;
  let seekDraft = null;
  let lastProgressKey = '';
  let latestState = {};
  let miniPlayer = null;
  let miniOpening = false;
  let stoppedPinned = false;
  let stoppedKeyboard = false;
  let hoveringDock = false;
  let surfaceGuard = false;
  let lastRenderedStatus = '';
  const disposers = [];
  const ownedTimers = new Set();

  const artwork = h('div', {
    class: 'audio-dock-artwork',
    'data-audio-artwork': 'true',
    'aria-hidden': 'true',
  });
  const titleNode = h('strong', { class: 'audio-dock-title' });
  const statusDot = h('span', { class: 'audio-dock-status-dot', 'aria-hidden': 'true' });
  const statusNode = h('span', {
    class: 'audio-dock-status',
    role: 'status',
    'aria-live': 'polite',
    'aria-atomic': 'true',
  });
  const summaryMeta = h('span', { class: 'audio-dock-meta', hidden: true });
  const infoChildren = [
    titleNode,
    h('div', { class: 'audio-dock-status-line' }, statusDot, statusNode, summaryMeta),
  ];
  const info = onOpen
    ? h('button', {
        type: 'button',
        class: 'audio-dock-info audio-dock-open',
        'data-audio-action': 'open',
        'aria-label': '打开电台页面',
        title: '打开电台页面',
      }, ...infoChildren)
    : h('div', { class: 'audio-dock-info' }, ...infoChildren);

  const launcherGlyph = h('span', {
    class: 'audio-dock-launcher-glyph',
    'aria-hidden': 'true',
  }, '音');
  const launcherLabel = h('span', { class: 'audio-dock-launcher-label' }, '已停止');
  const launcherDot = h('span', { class: 'audio-dock-launcher-dot', 'aria-hidden': 'true' });
  const launcher = h('button', {
    type: 'button',
    class: 'audio-dock-launcher',
    'data-audio-action': 'restore',
    'aria-label': '展开已停止的音频播放器',
    'aria-expanded': 'false',
    'aria-controls': barId + ' ' + detailsId,
    title: '展开已停止的音频播放器',
    hidden: true,
  }, launcherGlyph, launcherLabel, launcherDot);

  const playButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn',
    'data-audio-action': 'play',
    'data-active': 'false',
    'aria-label': '播放',
    'aria-pressed': 'false',
    'aria-keyshortcuts': 'Space',
    title: '播放（空格）',
  }, '▶');
  const pauseButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn',
    'data-audio-action': 'pause',
    'data-active': 'false',
    'aria-label': '暂停',
    'aria-pressed': 'false',
    'aria-keyshortcuts': 'Space',
    title: '暂停（空格）',
  }, 'Ⅱ');
  const stopButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn',
    'data-audio-action': 'stop',
    'aria-label': '停止',
    title: '停止',
  }, '■');
  const previousButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-queue-btn',
    'data-audio-action': 'previous',
    'aria-label': '上一台',
    title: '上一台',
  }, '⏮');
  const nextButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-queue-btn',
    'data-audio-action': 'next',
    'aria-label': '下一台',
    title: '下一台',
  }, '⏭');
  const favoriteButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-favorite-btn',
    'data-audio-action': 'favorite',
    'data-active': 'false',
    'aria-label': '收藏',
    'aria-pressed': 'false',
    title: '收藏',
    hidden: true,
  }, '♡');
  const miniButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-mini-btn',
    'data-audio-action': 'mini',
    'aria-label': '浮动小窗',
    'aria-pressed': 'false',
    title: '浮动小窗',
  }, '⧉');
  const expandButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-expand',
    'data-audio-action': 'expand',
    'aria-label': expanded ? '收起完整控制' : '展开完整控制',
    'aria-expanded': String(expanded),
    'aria-pressed': String(expanded),
    'aria-controls': detailsId,
    title: expanded ? '收起完整控制' : '展开完整控制',
  }, expanded ? '⌄' : '⌃');
  const actions = h('div', { class: 'audio-dock-actions' },
    previousButton,
    playButton,
    pauseButton,
    stopButton,
    nextButton,
    favoriteButton,
    miniButton,
    expandButton,
  );

  const streamSelect = h('select', {
    class: 'audio-dock-select',
    'data-audio-action': 'stream',
    'aria-label': '切换线路',
  });
  const streamLabel = h('span', { class: 'audio-dock-field-label' }, '线路');
  const streamWrap = h('label', { class: 'audio-dock-field audio-dock-stream', hidden: true },
    streamLabel,
    streamSelect,
  );
  const volumeInput = h('input', {
    type: 'range',
    class: 'audio-dock-volume',
    'data-audio-action': 'volume',
    'aria-label': '音量',
    min: '0',
    max: '1',
    step: '0.01',
    value: '1',
  });
  const volumeValue = h('span', { class: 'audio-dock-volume-value', 'aria-hidden': 'true' }, '100%');
  const volumeWrap = h('label', { class: 'audio-dock-field audio-dock-volume-wrap' },
    h('span', { class: 'audio-dock-field-label' }, '音量'),
    volumeInput,
    volumeValue,
  );
  const seekLabel = h('span', { class: 'audio-dock-field-label' }, '进度');
  const seekInput = h('input', {
    type: 'range',
    class: 'audio-dock-progress',
    'data-audio-action': 'seek',
    'aria-label': '播放进度',
    min: '0',
    max: '0',
    step: '1',
    value: '0',
  });
  const seekTime = h('span', {
    class: 'audio-dock-progress-time',
    'aria-hidden': 'true',
  }, '0:00 / 0:00');
  const progressWrap = h('div', {
    class: 'audio-dock-field audio-dock-progress-wrap',
    hidden: true,
  });
  const detailRow = h('div', { class: 'audio-dock-detail-row' }, streamWrap, volumeWrap);
  const detailMeta = h('p', { class: 'audio-dock-detail-meta', hidden: true });
  const detailsAttrs = { class: 'audio-dock-details', id: detailsId };
  if (!expanded) detailsAttrs.hidden = true;
  const details = h('div', detailsAttrs, detailRow, progressWrap, detailMeta);

  const bar = h('div', { class: 'audio-dock-bar', id: barId }, artwork, info, actions);
  const dock = h('aside', {
    class: 'audio-dock',
    id: surfaceId,
    'data-audio-dock': 'true',
    'data-audio-kind': 'idle',
    'data-status': 'idle',
    'data-surface': 'full',
    'data-stopped-open': 'false',
    'data-expanded': String(expanded),
    'aria-label': '全局音频播放器',
    hidden: true,
  }, launcher, bar, details);
  const spacer = h('div', {
    class: 'audio-dock-spacer',
    'data-expanded': String(expanded),
    'aria-hidden': 'true',
    hidden: true,
  });

  function listen(target, type, listener, listenerOptions) {
    if (!target) return;
    if (typeof target.addEventListener === 'function') {
      target.addEventListener(type, listener, listenerOptions);
      disposers.push(() => {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener(type, listener, listenerOptions);
        }
      });
      return;
    }
    const key = 'on' + type;
    const previous = target[key];
    target[key] = listener;
    disposers.push(() => { target[key] = previous; });
  }

  function clearOwnedTimers() {
    for (const id of ownedTimers) {
      if (typeof clearTimeout === 'function') clearTimeout(id);
      if (typeof clearInterval === 'function') clearInterval(id);
    }
    ownedTimers.clear();
  }

  function applyExpanded() {
    setAttr(dock, 'data-expanded', expanded ? 'true' : 'false');
    setAttr(spacer, 'data-expanded', expanded ? 'true' : 'false');
    setHidden(details, !expanded);
    setAttr(expandButton, 'aria-expanded', expanded ? 'true' : 'false');
    setAttr(expandButton, 'aria-pressed', expanded ? 'true' : 'false');
    const label = expanded ? '收起完整控制' : '展开完整控制';
    setAttr(expandButton, 'aria-label', label);
    setAttr(expandButton, 'title', label);
    setText(expandButton, expanded ? '⌄' : '⌃');
    applySurfaceState();
  }

  function isStoppedSurface() {
    return isObject(latestState.current) && normalizeStatus(latestState.status) === 'idle';
  }

  function resetStoppedSurface() {
    stoppedPinned = false;
    stoppedKeyboard = false;
    hoveringDock = false;
  }

  function applySurfaceState() {
    if (!isStoppedSurface()) {
      setAttr(dock, 'data-surface', 'full');
      setAttr(dock, 'data-stopped-open', 'false');
      setHidden(launcher, true);
      setHidden(bar, false);
      setHidden(details, !expanded);
      setAttr(launcher, 'aria-expanded', 'false');
      return;
    }
    const open = stoppedPinned || hoveringDock;
    setAttr(dock, 'data-surface', 'stopped');
    setAttr(dock, 'data-stopped-open', open ? 'true' : 'false');
    setHidden(launcher, open);
    setHidden(bar, !open);
    setHidden(details, !open);
    setAttr(launcher, 'aria-expanded', open ? 'true' : 'false');
  }

  function setLibrarySubscription(library) {
    if (library === subscribedLibrary) return;
    if (typeof unsubscribeLibrary === 'function') {
      try { unsubscribeLibrary(); } catch { /* ignore library teardown errors */ }
    }
    unsubscribeLibrary = null;
    subscribedLibrary = library || null;
    if (!library || typeof library.subscribe !== 'function') return;
    try {
      const result = library.subscribe(() => {
        if (disposed) return;
        updateFavoriteButton(latestState.current, resolvedMusicLibrary);
      });
      if (typeof result === 'function') unsubscribeLibrary = result;
      else if (result && typeof result.unsubscribe === 'function') {
        unsubscribeLibrary = () => result.unsubscribe();
      }
    } catch { /* library observation is optional */ }
  }

  function resolveMusicLibrary() {
    if (resolvedMusicLibrary) return resolvedMusicLibrary;
    if (!getLibrary) return null;
    let library = null;
    try { library = getLibrary(); } catch { library = null; }
    if (!isObject(library)) return null;
    resolvedMusicLibrary = library;
    setLibrarySubscription(library);
    return library;
  }

  function libraryCanFavorite(library) {
    return Boolean(
      library &&
      library.available !== false &&
      typeof library.toggleFavorite === 'function'
    );
  }

  function currentFavoriteState(library, current) {
    if (!current) return false;
    if (library && typeof library.isFavorite === 'function') {
      try { return Boolean(library.isFavorite(current)); } catch { /* fall back below */ }
    }
    const id = asText(current.id);
    return Boolean(favoriteFallback && favoriteFallback.id === id && favoriteFallback.value);
  }

  function updateFavoriteButton(current = latestState.current, library = resolvedMusicLibrary) {
    const musicMode = isObject(current) && current.type === 'music';
    setHidden(favoriteButton, !musicMode);
    if (!musicMode) {
      setDisabled(favoriteButton, true);
      setAttr(favoriteButton, 'aria-pressed', 'false');
      setAttr(favoriteButton, 'data-active', 'false');
      setAttr(favoriteButton, 'aria-label', '收藏');
      setAttr(favoriteButton, 'title', '收藏');
      setText(favoriteButton, '♡');
      return;
    }
    const title = asText(current.title ?? current.name, '未命名歌曲');
    const available = libraryCanFavorite(library);
    const favorite = available ? currentFavoriteState(library, current) : false;
    setDisabled(favoriteButton, !available);
    setAttr(favoriteButton, 'aria-pressed', favorite ? 'true' : 'false');
    setAttr(favoriteButton, 'data-active', favorite ? 'true' : 'false');
    setText(favoriteButton, favorite ? '♥' : '♡');
    if (available) {
      const label = (favorite ? '取消收藏 ' : '收藏 ') + title;
      setAttr(favoriteButton, 'aria-label', label);
      setAttr(favoriteButton, 'title', label);
    } else {
      setAttr(favoriteButton, 'aria-label', '收藏 ' + title + '（登录并开启同步后可收藏）');
      setAttr(favoriteButton, 'title', '登录并开启同步后可收藏');
    }
  }

  function applyAudioMode(kind, current, library = null) {
    const musicMode = kind === 'music';
    setAttr(dock, 'data-audio-kind', kind);
    setClassFlag(dock, 'is-music', musicMode);
    setHidden(stopButton, musicMode);
    const previousLabel = musicMode ? '上一首' : '上一台';
    const nextLabel = musicMode ? '下一首' : '下一台';
    setAttr(previousButton, 'aria-label', previousLabel);
    setAttr(previousButton, 'title', previousLabel);
    setAttr(nextButton, 'aria-label', nextLabel);
    setAttr(nextButton, 'title', nextLabel);
    setText(streamLabel, musicMode ? '音质' : '线路');
    setAttr(streamSelect, 'aria-label', musicMode ? '切换音质' : '切换线路');
    updateFavoriteButton(current, musicMode ? library : null);
  }

  function updateVolumeUi(volume, muted) {
    const percent = Math.round(clampVolume(volume) * 100);
    const percentText = percent + '%';
    setControlValue(volumeInput, clampVolume(volume));
    setAttr(volumeInput, 'aria-valuetext', muted ? '已静音' : percentText);
    setText(volumeValue, muted ? '静音' : percentText);
    if (volumeInput.style && typeof volumeInput.style.setProperty === 'function') {
      volumeInput.style.setProperty('--audio-volume', percentText);
      volumeInput.style.setProperty('--vol', percentText);
    }
  }

  function updateSeekUi(position, duration) {
    const totalValue = finiteNumber(duration);
    const total = totalValue !== null && totalValue > 0 ? totalValue : 0;
    const rawPosition = finiteNumber(position);
    const safePosition = total > 0
      ? Math.min(total, Math.max(0, rawPosition === null ? 0 : rawPosition))
      : 0;
    setAttr(seekInput, 'min', '0');
    setAttr(seekInput, 'max', String(total));
    setAttr(seekInput, 'step', '1');
    setControlValue(seekInput, safePosition);
    const text = formatClock(safePosition) + ' / ' + formatClock(total);
    setAttr(seekInput, 'aria-valuetext', text);
    setText(seekTime, text);
    if (seekInput.style && typeof seekInput.style.setProperty === 'function') {
      const percent = total > 0 ? Math.round((safePosition / total) * 1000) / 10 : 0;
      seekInput.style.setProperty('--audio-progress', percent + '%');
    }
  }

  function isEditableTarget(target) {
    const tag = String(target && target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target && target.isContentEditable === true) return true;
    const editable = target && typeof target.getAttribute === 'function'
      ? target.getAttribute('contenteditable')
      : null;
    return editable === '' || editable === 'true' || editable === 'plaintext-only';
  }

  function isInteractiveTarget(target) {
    const tag = String(target && target.tagName || '').toUpperCase();
    if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || tag === 'OPTION') return true;
    const role = target && typeof target.getAttribute === 'function'
      ? String(target.getAttribute('role') || '').toLowerCase()
      : '';
    return role === 'button' || role === 'link' || role === 'checkbox' || role === 'switch'
      || role === 'menuitem' || role === 'option' || role === 'textbox' || role === 'combobox';
  }

  function handleSpaceShortcut(event, targetDoc = doc) {
    if (disposed || !event || event.defaultPrevented || event.repeat ||
        event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.code !== 'Space' && event.key !== ' ') return;
    if (isEditableTarget(event.target) || isInteractiveTarget(event.target)) return;
    if (targetDoc && typeof targetDoc.querySelector === 'function' && targetDoc.querySelector('dialog[open]')) return;
    const state = readSessionState(session);
    if (!isObject(state.current)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const status = normalizeStatus(state.status);
    if (status === 'playing' || status === 'buffering' || status === 'reconnecting') {
      invokeSession(session, 'pause');
    } else {
      invokeSession(session, 'play');
    }
  }

  function createMiniPlayer({ kind, document: miniDoc, window: miniWindow, state }) {
    if (!miniDoc || typeof miniDoc.createElement !== 'function') return null;
    if (kind === 'pip' && miniDoc.head) {
      const style = miniDoc.createElement('style');
      style.textContent = MINI_STYLES;
      miniDoc.head.append(style);
    }
    const root = miniElement(miniDoc, 'aside', {
      class: 'audio-mini-player ' + (kind === 'inline' ? 'audio-mini-inline' : 'audio-mini-pip'),
      'data-audio-mini-player': kind,
      'data-audio-kind': 'idle',
      role: 'dialog',
      'aria-label': '电台浮动小窗',
      tabindex: '-1',
    });
    const artworkNode = miniElement(miniDoc, 'div', { class: 'audio-mini-artwork', 'aria-hidden': 'true' });
    const titleNode = miniElement(miniDoc, 'strong', { class: 'audio-mini-title' });
    const statusNode = miniElement(miniDoc, 'span', { class: 'audio-mini-status', role: 'status', 'aria-live': 'polite' });
    const copy = miniElement(miniDoc, 'div', { class: 'audio-mini-copy' }, titleNode, statusNode);
    const previous = miniElement(miniDoc, 'button', {
      type: 'button', class: 'audio-mini-btn', 'data-audio-action': 'previous',
      'aria-label': '上一台', title: '上一台',
    }, '⏮');
    const play = miniElement(miniDoc, 'button', {
      type: 'button', class: 'audio-mini-btn', 'data-audio-action': 'play',
      'aria-label': '播放', 'aria-pressed': 'false', 'aria-keyshortcuts': 'Space', title: '播放（空格）',
    }, '▶');
    const pause = miniElement(miniDoc, 'button', {
      type: 'button', class: 'audio-mini-btn', 'data-audio-action': 'pause',
      'aria-label': '暂停', 'aria-pressed': 'false', 'aria-keyshortcuts': 'Space', title: '暂停（空格）',
    }, 'Ⅱ');
    const stop = miniElement(miniDoc, 'button', {
      type: 'button', class: 'audio-mini-btn', 'data-audio-action': 'stop',
      'aria-label': '停止', title: '停止',
    }, '■');
    const next = miniElement(miniDoc, 'button', {
      type: 'button', class: 'audio-mini-btn', 'data-audio-action': 'next',
      'aria-label': '下一台', title: '下一台',
    }, '⏭');
    const close = miniElement(miniDoc, 'button', {
      type: 'button', class: 'audio-mini-btn', 'data-audio-action': 'close',
      'aria-label': '关闭小窗', title: '关闭小窗',
    }, '×');
    const controls = miniElement(miniDoc, 'div', { class: 'audio-mini-controls' },
      previous, play, pause, stop, next, close);
    root.append(artworkNode, copy, controls);
    const container = miniDoc.body || miniDoc.documentElement;
    if (!container || (typeof container.append !== 'function' && typeof container.appendChild !== 'function')) return null;
    if (typeof container.append === 'function') container.append(root);
    else container.appendChild(root);

    const listeners = [];
    const on = (node, type, handler) => {
      if (node && typeof node.addEventListener === 'function') {
        node.addEventListener(type, handler);
        listeners.push([node, type, handler]);
      }
    };
    on(previous, 'click', () => invokeSession(session, 'previous'));
    on(play, 'click', () => invokeSession(session, 'play'));
    on(pause, 'click', () => invokeSession(session, 'pause'));
    on(stop, 'click', () => invokeSession(session, 'stop'));
    on(next, 'click', () => invokeSession(session, 'next'));
    on(close, 'click', () => closeMiniPlayer(kind === 'pip'));
    if (kind === 'pip') {
      on(miniDoc, 'keydown', event => handleSpaceShortcut(event, miniDoc));
    }
    let lastArtworkKey = '';

    const update = nextState => {
      const currentState = isObject(nextState) ? nextState : readSessionState(session);
      const current = isObject(currentState && currentState.current) ? currentState.current : null;
      if (!current) return;
      const status = normalizeStatus(currentState.status);
      const audioKind = audioKindOf(current);
      const musicMode = audioKind === 'music';
      const title = asText(current.title ?? current.name, musicMode ? '未命名歌曲' : '未命名电台');
      setAttr(root, 'data-audio-kind', audioKind);
      setClassFlag(root, 'is-music', musicMode);
      setAttr(root, 'aria-label', musicMode ? '音乐浮动小窗' : '电台浮动小窗');
      const previousLabel = musicMode ? '上一首' : '上一台';
      const nextLabel = musicMode ? '下一首' : '下一台';
      setAttr(previous, 'aria-label', previousLabel);
      setAttr(previous, 'title', previousLabel);
      setAttr(next, 'aria-label', nextLabel);
      setAttr(next, 'title', nextLabel);
      setHidden(stop, musicMode);
      setAttr(root, 'data-status', status);
      setText(titleNode, title);
      setAttr(titleNode, 'title', title);
      setText(statusNode, STATUS_LABELS[status]);
      setAttr(play, 'aria-pressed', status === 'playing' ? 'true' : 'false');
      setAttr(pause, 'aria-pressed', status === 'paused' ? 'true' : 'false');
      const queue = Array.isArray(currentState.queue) ? currentState.queue : [];
      const canNavigate = queue.length > 1;
      setHidden(previous, !canNavigate);
      setHidden(next, !canNavigate);
      setDisabled(previous, !canNavigate);
      setDisabled(next, !canNavigate);
      const artworkUrl = safeArtworkUrl(current.artwork);
      const artworkKey = artworkUrl || ('glyph:' + firstGlyph(title));
      if (artworkKey !== lastArtworkKey) {
        lastArtworkKey = artworkKey;
        if (artworkUrl) {
          const image = miniElement(miniDoc, 'img', { src: artworkUrl, alt: '', draggable: 'false' });
          if (typeof image.addEventListener === 'function') {
            image.addEventListener('error', () => setHidden(image, true), { once: true });
          }
          replaceChildrenSafe(artworkNode, [image]);
        } else {
          replaceChildrenSafe(artworkNode, [miniElement(miniDoc, 'span', {}, firstGlyph(title))]);
        }
      }
    };

    update(state);
    return {
      kind,
      window: miniWindow || null,
      root,
      focus() {
        try {
          if (miniWindow && typeof miniWindow.focus === 'function') miniWindow.focus();
          else if (typeof root.focus === 'function') root.focus();
        } catch { /* focus is best effort */ }
      },
      update,
      destroy({ closeWindow = true } = {}) {
        for (const [node, type, handler] of listeners) {
          try { node.removeEventListener(type, handler); } catch { /* ignore */ }
        }
        if (kind === 'pip' && closeWindow && miniWindow && typeof miniWindow.close === 'function') {
          try { miniWindow.close(); } catch { /* ignore */ }
        }
        if (kind === 'inline') {
          try { root.remove?.(); } catch { /* ignore */ }
        }
      },
    };
  }

  function closeMiniPlayer(closeWindow = true) {
    const current = miniPlayer;
    miniPlayer = null;
    setAttr(miniButton, 'aria-pressed', 'false');
    if (current) current.destroy({ closeWindow });
  }

  async function openMiniPlayer() {
    if (miniPlayer) {
      miniPlayer.focus();
      return;
    }
    if (miniOpening || disposed) return;
    miniOpening = true;
    try {
      const state = readSessionState(session);
      if (!isObject(state.current)) return;
      if (documentPictureInPicture && typeof documentPictureInPicture.requestWindow === 'function') {
        let miniWindow = null;
        try {
          miniWindow = await documentPictureInPicture.requestWindow({ width: 360, height: 132 });
          if (disposed) {
            try { miniWindow?.close?.(); } catch { /* ignore */ }
            return;
          }
          if (miniPlayer) {
            try { miniWindow?.close?.(); } catch { /* ignore */ }
            return;
          }
          const created = createMiniPlayer({
            kind: 'pip',
            document: miniWindow && miniWindow.document,
            window: miniWindow,
            state,
          });
          if (!created) throw new Error('mini_unavailable');
          miniPlayer = created;
          setAttr(miniButton, 'aria-pressed', 'true');
          if (miniWindow && typeof miniWindow.addEventListener === 'function') {
            miniWindow.addEventListener('pagehide', () => {
              if (miniPlayer === created) closeMiniPlayer(false);
            }, { once: true });
          }
          render(state);
          return;
        } catch {
          try { if (miniWindow && typeof miniWindow.close === 'function') miniWindow.close(); } catch { /* ignore */ }
        }
      }
      if (disposed || !doc || typeof doc.createElement !== 'function') return;
      const created = createMiniPlayer({ kind: 'inline', document: doc, window: null, state });
      if (!created) return;
      miniPlayer = created;
      setAttr(miniButton, 'aria-pressed', 'true');
      render(state);
    } finally {
      miniOpening = false;
    }
  }

  function render(state) {
    if (disposed) return;
    latestState = isObject(state) ? state : {};
    const current = latestState.current;
    if (!isObject(current)) {
      resetStoppedSurface();
      lastRenderedStatus = '';
      seekDraft = null;
      lastProgressKey = '';
      if (progressWrap.children && progressWrap.children.length) {
        replaceChildrenSafe(progressWrap, []);
      }
      setHidden(progressWrap, true);
      setHidden(dock, true);
      setHidden(spacer, true);
      setHidden(launcher, true);
      setAttr(dock, 'data-status', 'idle');
      setAttr(dock, 'data-surface', 'full');
      setAttr(dock, 'data-stopped-open', 'false');
      applyAudioMode('idle', null, null);
      if (miniPlayer) closeMiniPlayer();
      return;
    }

    const audioKind = audioKindOf(current);
    const library = audioKind === 'music' ? resolveMusicLibrary() : null;
    applyAudioMode(audioKind, current, library);
    const status = normalizeStatus(latestState.status);
    if (status === 'idle') {
      if (lastRenderedStatus !== 'idle') resetStoppedSurface();
    } else {
      resetStoppedSurface();
    }
    lastRenderedStatus = status;

    setHidden(dock, false);
    setHidden(spacer, status === 'idle');
    const rawTitle = asText(current.title ?? current.name);
    const title = rawTitle || (audioKind === 'music' ? '未命名歌曲' : '未命名电台');
    setAttr(dock, 'data-status', status);
    setText(titleNode, title);
    setAttr(titleNode, 'title', title);
    if (onOpen) {
      const openLabel = audioKind === 'music'
        ? (rawTitle ? '打开 ' + rawTitle : '打开音乐')
        : (rawTitle ? '打开 ' + rawTitle : '打开电台页面');
      setAttr(info, 'aria-label', openLabel);
      setAttr(info, 'title', openLabel);
    }
    setText(statusNode, STATUS_LABELS[status]);

    setAttr(playButton, 'aria-pressed', status === 'playing' ? 'true' : 'false');
    setAttr(playButton, 'data-active', status === 'playing' ? 'true' : 'false');
    setAttr(pauseButton, 'aria-pressed', status === 'paused' ? 'true' : 'false');
    setAttr(pauseButton, 'data-active', status === 'paused' ? 'true' : 'false');

    const artworkUrl = safeArtworkUrl(current.artwork);
    const artworkKey = artworkUrl + '\n' + title;
    if (artworkKey !== lastArtworkKey) {
      lastArtworkKey = artworkKey;
      setAttr(artwork, 'data-has-artwork', artworkUrl ? 'true' : 'false');
      if (artworkUrl) {
        replaceChildrenSafe(artwork, [
          h('img', {
            class: 'audio-dock-artwork-image',
            src: artworkUrl,
            alt: '',
            loading: 'lazy',
            decoding: 'async',
            draggable: 'false',
          }),
        ]);
      } else {
        replaceChildrenSafe(artwork, [
          h('span', { class: 'audio-dock-artwork-fallback' }, firstGlyph(title)),
        ]);
      }
    }

    const queue = Array.isArray(latestState.queue) ? latestState.queue : [];
    const canNavigateQueue = queue.length > 1;
    setHidden(previousButton, !canNavigateQueue);
    setHidden(nextButton, !canNavigateQueue);
    setDisabled(previousButton, !canNavigateQueue);
    setDisabled(nextButton, !canNavigateQueue);

    const durationValue = finiteNumber(latestState.duration ?? current.duration);
    const duration = durationValue !== null && durationValue > 0 ? durationValue : 0;
    const currentTimeValue = finiteNumber(latestState.currentTime ?? current.currentTime ?? 0);
    const currentTime = duration > 0
      ? Math.min(duration, Math.max(0, currentTimeValue === null ? 0 : currentTimeValue))
      : 0;
    const showProgress = isSeekableMusic(current) && duration > 0;
    const progressKey = showProgress ? asText(current.id, 'music') : '';
    if (progressKey !== lastProgressKey) {
      lastProgressKey = progressKey;
      seekDraft = null;
    }
    if (showProgress) {
      if (!progressWrap.children || progressWrap.children.length === 0) {
        replaceChildrenSafe(progressWrap, [seekLabel, seekInput, seekTime]);
      }
      setHidden(progressWrap, false);
      const shownTime = seekDraft === null
        ? currentTime
        : Math.min(duration, Math.max(0, seekDraft));
      updateSeekUi(shownTime, duration);
    } else {
      if (progressWrap.children && progressWrap.children.length) {
        replaceChildrenSafe(progressWrap, []);
      }
      setHidden(progressWrap, true);
      seekDraft = null;
      lastProgressKey = '';
    }

    const streams = normalizeStreams(current.streams);
    const canSwitch = streams.length > 1;
    const activeStreamId = canSwitch ? selectedStreamId(latestState, current, streams) : '';
    setHidden(streamWrap, !canSwitch);

    if (canSwitch) {
      const signature = streams.map((stream, index) =>
        stream.id + '\u0000' + formatStreamLabel(stream, index)).join('\u0001');
      if (signature !== lastStreamSignature) {
        lastStreamSignature = signature;
        const options = streams.map((stream, index) => {
          const attrs = { value: stream.id };
          if (stream.id === activeStreamId) attrs.selected = true;
          return h('option', attrs, formatStreamLabel(stream, index));
        });
        streamOptionNodes = new Map(streams.map((stream, index) => [stream.id, options[index]]));
        replaceChildrenSafe(streamSelect, options);
      }
      for (const [id, option] of streamOptionNodes) {
        const selected = id === activeStreamId;
        try { option.selected = selected; } catch { /* attribute below */ }
        if (selected) setAttr(option, 'selected', '');
        else removeAttr(option, 'selected');
      }
      if (activeStreamId) setControlValue(streamSelect, activeStreamId);
    } else {
      if (lastStreamSignature) {
        lastStreamSignature = '';
        streamOptionNodes = new Map();
        replaceChildrenSafe(streamSelect, []);
      }
    }

    const selectedStream = streams.find(stream => stream.id === activeStreamId);
    const summaryParts = [];
    const streamMeta = formatStreamMeta(selectedStream);
    const artist = asText(current.artist);
    const album = asText(current.album);
    if (audioKind === 'music') {
      if (artist) summaryParts.push(artist);
      if (album) summaryParts.push(album);
      if (streamMeta) summaryParts.push(streamMeta);
    } else {
      if (streamMeta) summaryParts.push(streamMeta);
      if (current.type === 'music' || current.isLive === false) {
        if (artist) summaryParts.push(artist);
        if (album) summaryParts.push(album);
      }
    }
    const summary = summaryParts.join(' · ');
    setText(summaryMeta, summary);
    setHidden(summaryMeta, !summary);
    const detailParts = [];
    if (summary) detailParts.push(summary);
    if (status === 'unsupported') detailParts.push('请切换到受支持的音频格式');
    else if (status === 'error') {
      detailParts.push(audioKind === 'music' ? '可重试播放或切换音质' : '可重试播放或切换线路');
    }
    const detailText = detailParts.join(' · ');
    setText(detailMeta, detailText);
    setHidden(detailMeta, !detailText);

    if (volumeDraft === null) updateVolumeUi(latestState.volume, latestState.muted === true);
    if (miniPlayer) miniPlayer.update(latestState);
    setAttr(miniButton, 'aria-pressed', miniPlayer ? 'true' : 'false');

    setText(launcherGlyph, firstGlyph(title));
    setText(launcherLabel, title);
    const launcherLabelText = (audioKind === 'music' ? '展开已停止的音乐播放器：' : '展开已停止的音频播放器：') + title;
    setAttr(launcher, 'aria-label', launcherLabelText);
    setAttr(launcher, 'title', launcherLabelText);
    applySurfaceState();
  }

  function sendVolume(value, source) {
    const volume = clampVolume(value);
    updateVolumeUi(volume, latestState.muted === true);
    if (source === 'input') {
      volumeDraft = volume;
      setSessionVolume(session, volume);
      return;
    }
    if (volumeDraft === volume) {
      volumeDraft = null;
      return;
    }
    volumeDraft = null;
    setSessionVolume(session, volume);
  }

  function sendSeek(value, source) {
    const durationValue = finiteNumber(latestState.duration ?? latestState.current?.duration);
    if (durationValue === null || durationValue <= 0) return;
    const number = Number(value);
    if (!Number.isFinite(number)) return;
    const next = Math.min(durationValue, Math.max(0, number));
    updateSeekUi(next, durationValue);
    if (source === 'input') {
      seekDraft = next;
      invokeSession(session, 'seek', next);
      return;
    }
    if (seekDraft === next) {
      seekDraft = null;
      return;
    }
    seekDraft = null;
    invokeSession(session, 'seek', next);
  }

  listen(playButton, 'click', () => invokeSession(session, 'play'));
  listen(pauseButton, 'click', () => invokeSession(session, 'pause'));
  listen(stopButton, 'click', () => invokeSession(session, 'stop'));
  listen(previousButton, 'click', () => invokeSession(session, 'previous'));
  listen(nextButton, 'click', () => invokeSession(session, 'next'));
  listen(favoriteButton, 'click', () => {
    if (disposed) return;
    const current = latestState.current;
    if (!isObject(current) || current.type !== 'music') return;
    const library = resolveMusicLibrary();
    if (!libraryCanFavorite(library)) {
      updateFavoriteButton(current, library);
      return;
    }
    let result;
    try { result = library.toggleFavorite(current); } catch { result = undefined; }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(value => {
        if (disposed) return;
        if (typeof library.isFavorite !== 'function' && typeof value === 'boolean') {
          favoriteFallback = { id: asText(current.id), value };
        }
        updateFavoriteButton(latestState.current, library);
      }).catch(() => {});
      return;
    }
    if (typeof library.isFavorite !== 'function' && typeof result === 'boolean') {
      favoriteFallback = { id: asText(current.id), value: result };
    }
    updateFavoriteButton(latestState.current, library);
  });
  listen(miniButton, 'click', () => { void openMiniPlayer(); });
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', handleDockKeydown);
    disposers.push(() => {
      try { doc.removeEventListener('keydown', handleDockKeydown); } catch { /* ignore */ }
    });
  }
  if (onOpen) {
    listen(info, 'click', () => {
      try {
        const result = onOpen();
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* navigation errors stay outside the dock */ }
    });
  }
  function toggleExpanded() {
    expanded = !expanded;
    applyExpanded();
  }
  listen(expandButton, 'click', toggleExpanded);
  listen(expandButton, 'keydown', event => {
    if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    toggleExpanded();
  });
  listen(streamSelect, 'change', event => {
    const value = event && event.target && event.target.value !== undefined
      ? event.target.value
      : streamSelect.value;
    const streamId = asText(value);
    if (!streamId) return;
    const streams = normalizeStreams(latestState.current && latestState.current.streams);
    if (!streams.some(stream => stream.id === streamId)) return;
    invokeSession(session, 'selectStream', streamId);
  });
  listen(volumeInput, 'input', event => {
    const raw = event && event.target && event.target.value !== undefined
      ? event.target.value
      : volumeInput.value;
    sendVolume(raw, 'input');
  });
  listen(volumeInput, 'change', event => {
    const raw = event && event.target && event.target.value !== undefined
      ? event.target.value
      : volumeInput.value;
    sendVolume(raw, 'change');
  });
  listen(seekInput, 'input', event => {
    const raw = event && event.target && event.target.value !== undefined
      ? event.target.value
      : seekInput.value;
    sendSeek(raw, 'input');
  });
  listen(seekInput, 'change', event => {
    const raw = event && event.target && event.target.value !== undefined
      ? event.target.value
      : seekInput.value;
    sendSeek(raw, 'change');
  });
  function handleDockKeydown(event) {
    if (event && event.key === 'Escape' && isStoppedSurface() && (stoppedPinned || hoveringDock)) {
      const focusInside = Boolean(doc && doc.activeElement && isNodeWithin(dock, doc.activeElement));
      closeStoppedSurface({ restoreFocus: focusInside });
      return;
    }
    handleSpaceShortcut(event, doc);
  }

  function closeStoppedSurface(options = {}) {
    if (!isStoppedSurface()) return;
    surfaceGuard = true;
    try {
      stoppedPinned = false;
      stoppedKeyboard = false;
      hoveringDock = false;
      applySurfaceState();
      if (options.restoreFocus && typeof launcher.focus === 'function') launcher.focus();
    } finally {
      surfaceGuard = false;
    }
  }

  function openStoppedSurface(options = {}) {
    if (!isStoppedSurface()) return;
    surfaceGuard = true;
    try {
      stoppedPinned = true;
      stoppedKeyboard = Boolean(options.keyboard);
      applySurfaceState();
      if (typeof playButton.focus === 'function') playButton.focus();
    } finally {
      surfaceGuard = false;
    }
  }

  listen(launcher, 'click', event => {
    if (!isStoppedSurface()) return;
    const open = stoppedPinned || hoveringDock;
    if (open) closeStoppedSurface({ restoreFocus: true });
    else openStoppedSurface({ keyboard: !event || event.detail === 0 });
  });
  function allowsHoverExpansion() {
    if (!win || typeof win.matchMedia !== 'function') return true;
    try { return !win.matchMedia('(hover: none)').matches; } catch { return true; }
  }
  listen(dock, 'mouseenter', () => {
    if (!isStoppedSurface() || hoveringDock || !allowsHoverExpansion()) return;
    hoveringDock = true;
    applySurfaceState();
  });
  listen(dock, 'mouseleave', () => {
    if (!hoveringDock) return;
    hoveringDock = false;
    if (!stoppedPinned) applySurfaceState();
  });
  listen(dock, 'focusout', event => {
    if (surfaceGuard || !isStoppedSurface() || !stoppedPinned || !stoppedKeyboard) return;
    const next = event && event.relatedTarget;
    if (next && isNodeWithin(dock, next)) return;
    closeStoppedSurface();
  });
  if (doc && typeof doc.addEventListener === 'function') {
    const handleOutsidePointer = event => {
      if (!isStoppedSurface()) return;
      const target = event && event.target;
      if (target && isNodeWithin(dock, target)) return;
      if (stoppedPinned || hoveringDock) closeStoppedSurface();
    };
    doc.addEventListener('pointerdown', handleOutsidePointer);
    disposers.push(() => {
      try { doc.removeEventListener('pointerdown', handleOutsidePointer); } catch { /* ignore */ }
    });
  }
  listen(dock, 'keydown', event => {
    if (!event || event.key !== 'Escape') return;
    if (isStoppedSurface() && (stoppedPinned || hoveringDock)) {
      closeStoppedSurface({ restoreFocus: true });
      return;
    }
    if (expanded) {
      expanded = false;
      applyExpanded();
      if (typeof expandButton.focus === 'function') expandButton.focus();
    }
  });

  appendNode(root, dock);
  appendNode(root, spacer);
  applyExpanded();

  if (session && typeof session.subscribe === 'function') {
    try {
      const result = session.subscribe(nextState => {
        if (disposed) return;
        const state = readSessionState(session, nextState);
        receivedInitialState = true;
        render(state);
      });
      if (typeof result === 'function') unsubscribe = result;
      else if (result && typeof result.unsubscribe === 'function') {
        unsubscribe = () => result.unsubscribe();
      }
    } catch { /* getState below remains available */ }
  }
  if (!receivedInitialState && !disposed) render(readSessionState(session));

  function destroy() {
    if (disposed) return;
    disposed = true;
    if (miniPlayer) closeMiniPlayer();
    if (typeof unsubscribeLibrary === 'function') {
      try { unsubscribeLibrary(); } catch { /* ignore teardown errors */ }
    }
    unsubscribeLibrary = null;
    subscribedLibrary = null;
    resolvedMusicLibrary = null;
    if (typeof unsubscribe === 'function') {
      try { unsubscribe(); } catch { /* ignore teardown errors */ }
    }
    unsubscribe = null;
    clearOwnedTimers();
    while (disposers.length) {
      const dispose = disposers.pop();
      try { dispose(); } catch { /* ignore teardown errors */ }
    }
    removeNode(dock);
    removeNode(spacer);
  }

  return { destroy };
}
