/* Global MyTV audio dock.
 * The dock is presentation-only: media, reconnects and leases belong to the
 * injected audio session. Every node is created through the supplied `h`.
 */

import { activeLyricIndex, alignLyricLines, parseLrc } from './music-lyrics.js';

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

const MINI_LYRIC_CACHE_LIMIT = 24;
const MINI_LYRIC_RETRY_MS = 30000;
const MINI_PIP_WIDTH = 360;
const MINI_PIP_HEIGHT = 132;
const MINI_PIP_HEIGHT_WITH_LYRICS = 168;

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

function playbackStatusLabel(state, status) {
  return status === 'buffering' && state.resolvingStream === true ? '正在连接…' : STATUS_LABELS[status];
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
  if (stream && String(stream.id || '').trim().toLowerCase() === 'auto') return '自动';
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

const PLAY_MODES = Object.freeze([
  Object.freeze({ key: 'order', shuffle: false, repeat: 'off', glyph: '➡', label: '顺序播放' }),
  Object.freeze({ key: 'all', shuffle: false, repeat: 'all', glyph: '🔁', label: '列表循环' }),
  Object.freeze({ key: 'one', shuffle: false, repeat: 'one', glyph: '🔂', label: '单曲循环' }),
  Object.freeze({ key: 'shuffle', shuffle: true, repeat: 'all', glyph: '🔀', label: '随机播放' }),
]);

function isActivePlaybackStatus(status) {
  const value = normalizeStatus(status);
  return value === 'playing' || value === 'buffering' || value === 'reconnecting';
}

function normalizeRepeatMode(value) {
  return value === 'all' || value === 'one' ? value : 'off';
}

function currentPlayModeIndex(state) {
  if (state && state.shuffle === true) return 3;
  const repeat = normalizeRepeatMode(state && state.repeat);
  if (repeat === 'one') return 2;
  if (repeat === 'all') return 1;
  return 0;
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
.audio-mini-lyric { grid-column: 1 / -1; min-width: 0; margin: 0; padding: 4px 10px; overflow: hidden; border-radius: 8px; background: rgba(255,255,255,.07); color: rgba(232,238,246,.88); font-size: 12px; line-height: 1.4; text-align: center; text-overflow: ellipsis; white-space: nowrap; }
.audio-mini-controls { grid-column: 1 / -1; display: flex; align-items: center; justify-content: center; gap: 6px; }
.audio-mini-btn { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 1px solid rgba(148, 176, 204, .2); border-radius: 8px; background: rgba(255,255,255,.03); color: #e8eef6; font: inherit; cursor: pointer; }
.audio-mini-btn:hover, .audio-mini-btn[aria-pressed="true"] { border-color: #5eead4; color: #5eead4; }
.audio-mini-btn[disabled] { opacity: .42; cursor: not-allowed; }
.audio-mini-btn[data-audio-action="close"] { margin-left: 6px; color: #9eb0c5; }
.audio-mini-player.is-music { border-color: rgba(94, 234, 212, .36); background: linear-gradient(180deg, #112a31 0%, #09131a 100%); }
.audio-mini-player.is-music .audio-mini-title { color: #f1fffc; }
.audio-mini-player.is-music .audio-mini-lyric { background: rgba(94,234,212,.1); color: #d8fff8; }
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

function setSessionVolume(session, value) {
  for (const method of ['setVolume', 'setVolumeLevel', 'changeVolume']) {
    if (session && typeof session[method] === 'function') {
      invokeSession(session, method, value);
      return true;
    }
  }
  return false;
}

function hasActiveVideoPlayback(targetDoc) {
  if (!targetDoc || typeof targetDoc.querySelectorAll !== 'function') return false;
  try {
    const videos = targetDoc.querySelectorAll('video');
    if (!videos) return false;
    for (const video of Array.from(videos)) {
      if (!video || video.isConnected === false) continue;
      if (typeof video.closest === 'function' && video.closest('[hidden]')) continue;
      if (Number(video.readyState) > 0) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Mount the cross-page global audio dock.
 *
 * @param {Element} root Host element that survives page route changes.
 * @param {Function} h Safe element factory: h(tag, attrs, ...children).
 * @param {object} session Audio session exposing subscribe/getState and controls.
 * @param {{expanded?: boolean, getLibrary?: (kind: 'radio'|'music') => object|null, library?: object|null}} [options]
 * @returns {{destroy: () => void}}
 */
export function mountAudioDock(root, h, session, options = {}) {
  if (!root || typeof h !== 'function') return { destroy() {} };

  const dockSequenceNumber = ++dockSequence;
  const detailsId = 'audio-dock-details-' + dockSequenceNumber;
  const barId = 'audio-dock-bar-' + dockSequenceNumber;
  const surfaceId = 'audio-dock-surface-' + dockSequenceNumber;
  const queuePanelId = 'audio-dock-queue-' + dockSequenceNumber;
  const volumePopoverId = 'audio-dock-volume-' + dockSequenceNumber;
  const doc = options && options.document ? options.document : (typeof document !== 'undefined' ? document : null);
  const win = options && options.window
    ? options.window
    : (doc && doc.defaultView ? doc.defaultView : (typeof window !== 'undefined' ? window : null));
  const documentPictureInPicture = options && options.documentPictureInPicture
    ? options.documentPictureInPicture
    : ((win && win.documentPictureInPicture) ||
      (typeof globalThis !== 'undefined' ? globalThis.documentPictureInPicture : null));
  const onOpen = options && typeof options.onOpen === 'function' ? options.onOpen : null;
  const onOpenSongDetail = options && typeof options.onOpenSongDetail === 'function'
    ? options.onOpenSongDetail : null;
  const onLyrics = options && typeof options.onLyrics === 'function' ? options.onLyrics : null;
  const loadLyrics = options && typeof options.loadLyrics === 'function' ? options.loadLyrics : null;
  const getLibrary = options && typeof options.getLibrary === 'function'
    ? options.getLibrary
    : (options && isObject(options.library) ? () => options.library : null);
  let expanded = typeof (options && options.expanded) === 'boolean'
    ? options.expanded
    : false;
  let disposed = false;
  let unsubscribe = null;
  let resolvedRadioLibrary = null;
  let resolvedMusicLibrary = null;
  const librarySubscriptions = new Map();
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
  let progressAvailable = false;
  let volumePinned = false;
  let volumeHovering = false;
  let volumeFocusWithin = false;
  let volumeSuppressFocus = false;
  let volumeHoverCloseTimer = null;
  let stoppedPinned = false;
  let stoppedKeyboard = false;
  let hoveringDock = false;
  let surfaceGuard = false;
  let queueOpen = false;
  let lastQueueRenderKey = '';
  let queueRowButtons = [];
  let focusBeforeDock = null;
  let lastRenderedStatus = '';
  let lyricsOpen = false;
  const miniLyricsCache = new Map();
  const miniLyricsLoading = new Map();
  const miniLyricsRetryAfter = new Map();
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
  const lyricLineText = h('span', { class: 'audio-dock-lyric-text' });
  const lyricLine = h('button', {
    type: 'button',
    class: 'audio-dock-lyric-line',
    'data-audio-lyric-line': 'true',
    'aria-label': '查看完整歌词',
    title: '查看完整歌词',
    hidden: true,
  }, lyricLineText);
  const statusLine = h('div', { class: 'audio-dock-status-line' }, statusDot, statusNode, summaryMeta);
  const info = (onOpen || onOpenSongDetail)
    ? h('button', {
        type: 'button',
        class: 'audio-dock-info audio-dock-open',
        'data-audio-action': 'open',
        'aria-label': '打开音频页面',
        title: '打开音频页面',
      }, titleNode)
    : h('div', { class: 'audio-dock-info' }, titleNode);
  const infoBlock = h('div', { class: 'audio-dock-info-block' }, info, statusLine, lyricLine);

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

  const togglePlayButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-toggle-play',
    'data-audio-action': 'toggle-play',
    'data-active': 'false',
    'aria-label': '播放',
    'aria-pressed': 'false',
    'aria-keyshortcuts': 'Space',
    title: '播放（空格）',
  }, '▶');
  const retryButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn',
    'data-audio-action': 'retry',
    'aria-label': '重试播放',
    title: '重试播放',
    hidden: true,
  }, '↻');
  const switchButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn',
    'data-audio-action': 'switch',
    'aria-controls': detailsId,
    hidden: true,
  }, '⇄');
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
  const lyricsButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-lyrics-btn',
    'data-audio-action': 'lyrics',
    'data-active': 'false',
    'aria-label': '歌词',
    'aria-pressed': 'false',
    title: '歌词',
    hidden: true,
  }, '词');
  const playModeButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-play-mode-btn',
    'data-audio-action': 'play-mode',
    'data-play-mode': 'order',
    'aria-label': '播放模式：顺序播放',
    title: '播放模式：顺序播放（点击切换列表循环）',
    hidden: true,
  }, '➡');
  const queueButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-queue-toggle-btn',
    'data-audio-action': 'queue',
    'aria-label': '播放队列',
    'aria-expanded': 'false',
    'aria-controls': queuePanelId,
    title: '播放队列',
    hidden: true,
  }, '☰');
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
    'aria-label': expanded ? '收起更多控制' : '更多播放控制',
    'aria-expanded': String(expanded),
    'aria-pressed': String(expanded),
    'aria-controls': detailsId,
    title: expanded ? '收起更多控制' : '更多播放控制',
  }, expanded ? '⌃' : '⋯');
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
  const muteButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-mute-btn',
    'data-audio-action': 'mute',
    'data-active': 'false',
    'aria-label': '静音',
    'aria-pressed': 'false',
    title: '静音',
  }, '🔊');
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
  const volumePopover = h('div', {
    class: 'audio-dock-volume-popover',
    id: volumePopoverId,
    'data-audio-volume-popover': 'true',
    role: 'group',
    'aria-label': '音量调节',
    hidden: true,
  }, muteButton, volumeInput);
  const volumeToggleButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-volume-toggle',
    'data-audio-action': 'volume-toggle',
    'aria-label': '调节音量',
    'aria-expanded': 'false',
    'aria-controls': volumePopoverId,
    title: '调节音量',
  }, '🔊');
  const volumeWrap = h('div', {
    class: 'audio-dock-volume-wrap',
    role: 'group',
    'aria-label': '音量控制',
    'data-audio-volume-wrap': 'true',
  }, volumeToggleButton, volumePopover);
  const seekLabel = h('span', { class: 'audio-dock-field-label audio-dock-visually-hidden' }, '进度');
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
    class: 'audio-dock-progress-wrap',
    hidden: true,
  });
  const longPlayButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-long-play-btn',
    'data-audio-action': 'long-play',
    'data-active': 'false',
    'aria-label': '长播：已关闭（点击开启）',
    'aria-pressed': 'false',
    title: '长播：已关闭（点击开启）',
  }, '长播');
  const transportActions = h('div', { class: 'audio-dock-transport' },
    previousButton,
    togglePlayButton,
    retryButton,
    nextButton,
  );
  const secondaryActions = h('div', { class: 'audio-dock-secondary-actions' },
    favoriteButton,
    queueButton,
    switchButton,
    volumeWrap,
    stopButton,
    expandButton,
  );
  const actions = h('div', { class: 'audio-dock-actions' }, transportActions, secondaryActions);
  const advancedActions = h('div', { class: 'audio-dock-advanced-actions' },
    playModeButton,
    longPlayButton,
    lyricsButton,
    miniButton,
  );
  const detailRow = h('div', { class: 'audio-dock-detail-row' },
    streamWrap,
    advancedActions,
  );
  const detailMeta = h('p', { class: 'audio-dock-detail-meta', hidden: true });
  const detailsAttrs = { class: 'audio-dock-details', id: detailsId };
  if (!expanded) detailsAttrs.hidden = true;
  const details = h('div', detailsAttrs, detailRow, detailMeta);

  const queueCount = h('span', { class: 'audio-dock-queue-count' });
  const queueCloseButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn audio-dock-queue-close',
    'data-audio-action': 'queue-close',
    'aria-label': '关闭播放队列',
    title: '关闭播放队列',
  }, '×');
  const queueList = h('div', { class: 'audio-dock-queue-list', role: 'list' });
  const queueEmpty = h('p', { class: 'audio-dock-queue-empty', hidden: true }, '暂无播放队列');
  const queuePanel = h('section', {
    class: 'audio-dock-queue-panel',
    id: queuePanelId,
    role: 'dialog',
    'aria-label': '播放队列',
    hidden: true,
  }, h('div', { class: 'audio-dock-queue-header' },
    h('strong', { class: 'audio-dock-queue-title' }, '播放队列'),
    queueCount,
    queueCloseButton,
  ), queueEmpty, queueList);

  const bar = h('div', { class: 'audio-dock-bar', id: barId }, artwork, infoBlock, actions);
  const dock = h('aside', {
    class: 'audio-dock',
    id: surfaceId,
    'data-audio-dock': 'true',
    'data-audio-kind': 'idle',
    'data-status': 'idle',
    'data-surface': 'full',
    'data-stopped-open': 'false',
    'data-expanded': String(expanded),
    'data-long-play': 'false',
    'aria-label': '全局音频播放器',
    hidden: true,
  }, launcher, progressWrap, bar, details, queuePanel);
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
    volumeHoverCloseTimer = null;
  }

  function applyExpanded() {
    setAttr(dock, 'data-expanded', expanded ? 'true' : 'false');
    setAttr(spacer, 'data-expanded', expanded ? 'true' : 'false');
    setHidden(details, !expanded);
    setAttr(expandButton, 'aria-expanded', expanded ? 'true' : 'false');
    setAttr(expandButton, 'aria-pressed', expanded ? 'true' : 'false');
    const label = expanded ? '收起更多控制' : '更多播放控制';
    setAttr(expandButton, 'aria-label', label);
    setAttr(expandButton, 'title', label);
    setText(expandButton, expanded ? '⌃' : '⋯');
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
      setHidden(progressWrap, !progressAvailable);
      setAttr(launcher, 'aria-expanded', 'false');
      return;
    }
    const open = stoppedPinned || hoveringDock || queueOpen;
    setAttr(dock, 'data-surface', 'stopped');
    setAttr(dock, 'data-stopped-open', open ? 'true' : 'false');
    setHidden(launcher, open);
    setHidden(bar, !open);
    setHidden(details, !open);
    setHidden(progressWrap, !progressAvailable || !open);
    setAttr(launcher, 'aria-expanded', open ? 'true' : 'false');
  }

  function currentLibraryFor(kind) {
    if (kind === 'music') return resolvedMusicLibrary;
    if (kind === 'radio') return resolvedRadioLibrary;
    return null;
  }

  function setLibrarySubscription(kind, library) {
    const existing = librarySubscriptions.get(kind);
    if (existing && existing.library === library) return;
    if (existing && typeof existing.unsubscribe === 'function') {
      try { existing.unsubscribe(); } catch { /* ignore library teardown errors */ }
    }
    librarySubscriptions.delete(kind);
    if (!library || typeof library.subscribe !== 'function') return;
    try {
      const result = library.subscribe(() => {
        if (disposed) return;
        const current = latestState.current;
        if (audioKindOf(current) === kind) updateFavoriteButton(current, library);
      });
      let unsubscribe = null;
      if (typeof result === 'function') unsubscribe = result;
      else if (result && typeof result.unsubscribe === 'function') {
        unsubscribe = () => result.unsubscribe();
      }
      librarySubscriptions.set(kind, { library, unsubscribe });
    } catch { /* library observation is optional */ }
  }

  function resolveLibrary(kind) {
    if (kind !== 'radio' && kind !== 'music') return null;
    const cached = currentLibraryFor(kind);
    if (cached) return cached;
    if (!getLibrary) return null;
    let library = null;
    try { library = getLibrary(kind); } catch { library = null; }
    if (!isObject(library)) return null;
    if (kind === 'music') resolvedMusicLibrary = library;
    else resolvedRadioLibrary = library;
    setLibrarySubscription(kind, library);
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
    const kind = audioKindOf(current);
    const id = asText(current.id);
    return Boolean(
      favoriteFallback &&
      favoriteFallback.kind === kind &&
      favoriteFallback.id === id &&
      favoriteFallback.value
    );
  }

  function updateFavoriteButton(current = latestState.current, library = null) {
    const kind = audioKindOf(current);
    const visible = Boolean(isObject(current)) && (kind === 'music' || kind === 'radio');
    setHidden(favoriteButton, !visible);
    if (!visible) {
      setDisabled(favoriteButton, true);
      setAttr(favoriteButton, 'aria-pressed', 'false');
      setAttr(favoriteButton, 'data-active', 'false');
      setAttr(favoriteButton, 'aria-label', '收藏');
      setAttr(favoriteButton, 'title', '收藏');
      setText(favoriteButton, '♡');
      return;
    }
    const musicMode = kind === 'music';
    const title = asText(current.title ?? current.name, musicMode ? '未命名歌曲' : '未命名电台');
    const available = libraryCanFavorite(library);
    const favorite = available ? currentFavoriteState(library, current) : false;
    const action = musicMode
      ? (favorite ? '取消喜欢 ' : '喜欢 ')
      : (favorite ? '取消收藏电台 ' : '收藏电台 ');
    const hint = musicMode ? '登录并开启同步后可喜欢' : '登录并开启同步后可收藏';
    setDisabled(favoriteButton, !available);
    setAttr(favoriteButton, 'aria-pressed', favorite ? 'true' : 'false');
    setAttr(favoriteButton, 'data-active', favorite ? 'true' : 'false');
    setText(favoriteButton, favorite ? '♥' : '♡');
    if (available) {
      setAttr(favoriteButton, 'aria-label', action + title);
      setAttr(favoriteButton, 'title', action + title);
    } else {
      setAttr(favoriteButton, 'aria-label', action + title + '（' + hint + '）');
      setAttr(favoriteButton, 'title', hint);
    }
  }

  function updateLyricsButton(open) {
    lyricsOpen = Boolean(open);
    for (const button of [lyricsButton, lyricLine]) {
      setAttr(button, 'aria-pressed', lyricsOpen ? 'true' : 'false');
      setAttr(button, 'data-active', lyricsOpen ? 'true' : 'false');
    }
  }

  function parseMiniLyricLines(payload) {
    if (!isObject(payload) || payload.available === false) return [];
    const rawLyric = typeof payload.lyric === 'string' ? payload.lyric : '';
    const rawTranslation = typeof payload.tlyric === 'string' ? payload.tlyric : '';
    if (!rawLyric.trim() && !rawTranslation.trim()) return [];
    const original = parseLrc(rawLyric);
    const translated = parseLrc(rawTranslation);
    const lines = original.length
      ? alignLyricLines(original, translated)
      : translated.map(line => ({ time: line.time, text: line.text, translation: '' }));
    return lines.filter(line => line && line.time !== null && line.time !== undefined && Number.isFinite(Number(line.time)));
  }

  function storeMiniLyrics(trackId, lines) {
    if (!trackId) return;
    if (!miniLyricsCache.has(trackId) && miniLyricsCache.size >= MINI_LYRIC_CACHE_LIMIT) {
      const oldest = miniLyricsCache.keys().next().value;
      if (oldest !== undefined) miniLyricsCache.delete(oldest);
    }
    miniLyricsCache.set(trackId, Array.isArray(lines) ? lines : []);
  }

  function ensureMiniLyrics(trackId) {
    const id = asText(trackId);
    if (!id || !loadLyrics) return;
    if (miniLyricsCache.has(id) || miniLyricsLoading.has(id)) return;
    const retryAfter = miniLyricsRetryAfter.get(id);
    if (retryAfter && retryAfter > Date.now()) return;
    const task = Promise.resolve()
      .then(() => loadLyrics(id))
      .then(payload => {
        if (disposed) return;
        miniLyricsRetryAfter.delete(id);
        storeMiniLyrics(id, parseMiniLyricLines(payload));
      })
      .catch(() => {
        if (disposed) return;
        // Failures are temporary; keep the line hidden but allow a later retry
        // instead of turning a transient lyric outage into a permanent cache miss.
        miniLyricsRetryAfter.set(id, Date.now() + MINI_LYRIC_RETRY_MS);
      })
      .then(() => {
        miniLyricsLoading.delete(id);
        if (!disposed) {
          try { render(latestState); } catch { /* lyric refresh never breaks playback */ }
        }
      });
    miniLyricsLoading.set(id, task);
  }

  function currentMiniLyricLine(state) {
    const current = isObject(state && state.current) ? state.current : null;
    if (!current || audioKindOf(current) !== 'music') return '';
    const trackId = asText(current.id);
    if (!trackId) return '';
    const lines = miniLyricsCache.get(trackId);
    if (!Array.isArray(lines) || lines.length === 0) return '';
    const seconds = finiteNumber(state.currentTime ?? current.currentTime ?? 0);
    if (seconds === null) return '';
    const index = activeLyricIndex(lines, seconds);
    if (index < 0) return '';
    const line = lines[index];
    if (!line) return '';
    return asText(line.text) || asText(line.translation);
  }

  function updateTogglePlayButton(status) {
    const active = isActivePlaybackStatus(status);
    setAttr(togglePlayButton, 'aria-pressed', active ? 'true' : 'false');
    setAttr(togglePlayButton, 'data-active', active ? 'true' : 'false');
    const label = active ? '暂停' : '播放';
    setAttr(togglePlayButton, 'aria-label', label);
    setAttr(togglePlayButton, 'title', label + '（空格）');
    setText(togglePlayButton, active ? 'Ⅱ' : '▶');
  }

  function updatePlayModeButton(state = latestState) {
    const index = currentPlayModeIndex(state);
    const mode = PLAY_MODES[index];
    const nextMode = PLAY_MODES[(index + 1) % PLAY_MODES.length];
    setAttr(playModeButton, 'data-play-mode', mode.key);
    setText(playModeButton, mode.glyph);
    const label = '播放模式：' + mode.label;
    setAttr(playModeButton, 'aria-label', label);
    setAttr(playModeButton, 'title', label + '（点击切换' + nextMode.label + '）');
  }

  function updateLongPlayButton(state = latestState) {
    const active = Boolean(state && state.longPlay === true);
    const supported = Boolean(session && typeof session.setLongPlay === 'function');
    setAttr(dock, 'data-long-play', active ? 'true' : 'false');
    setAttr(longPlayButton, 'data-active', active ? 'true' : 'false');
    setAttr(longPlayButton, 'aria-pressed', active ? 'true' : 'false');
    setDisabled(longPlayButton, !supported);
    if (!supported) {
      const label = '长播不可用（当前会话不支持）';
      setAttr(longPlayButton, 'aria-label', label);
      setAttr(longPlayButton, 'title', label);
      return;
    }
    const label = active ? '长播：已开启（点击关闭）' : '长播：已关闭（点击开启）';
    setAttr(longPlayButton, 'aria-label', label);
    setAttr(longPlayButton, 'title', label);
  }

  function applyAudioMode(kind, current, library = null) {
    const musicMode = kind === 'music';
    setAttr(dock, 'data-audio-kind', kind);
    setClassFlag(dock, 'is-music', musicMode);
    setHidden(stopButton, musicMode);
    setHidden(playModeButton, !musicMode);
    setHidden(lyricsButton, !musicMode);
    if (!musicMode) {
      updateLyricsButton(false);
    }
    const previousLabel = musicMode ? '上一首' : '上一台';
    const nextLabel = musicMode ? '下一首' : '下一台';
    setAttr(previousButton, 'aria-label', previousLabel);
    setAttr(previousButton, 'title', previousLabel);
    setAttr(nextButton, 'aria-label', nextLabel);
    setAttr(nextButton, 'title', nextLabel);
    setText(streamLabel, musicMode ? '音质' : '线路');
    setAttr(streamSelect, 'aria-label', musicMode ? '切换音质' : '切换线路');
    updateFavoriteButton(current, library);
    updatePlayModeButton(latestState);
    updateLongPlayButton(latestState);
  }

  function updateVolumeUi(volume, muted) {
    const safeVolume = clampVolume(volume);
    const percent = Math.round(safeVolume * 100);
    const percentText = percent + '%';
    const mutedState = muted === true;
    setControlValue(volumeInput, safeVolume);
    setAttr(volumeInput, 'aria-valuetext', mutedState ? '已静音' : percentText);
    const silent = mutedState || percent === 0;
    setText(muteButton, silent ? '🔇' : '🔊');
    setAttr(muteButton, 'aria-pressed', mutedState ? 'true' : 'false');
    setAttr(muteButton, 'data-active', mutedState ? 'true' : 'false');
    const muteLabel = mutedState ? '取消静音' : '静音';
    setAttr(muteButton, 'aria-label', muteLabel);
    setAttr(muteButton, 'title', muteLabel);
    const volumeToggleLabel = '调节音量（' + (mutedState ? '已静音' : percentText) + '）';
    setText(volumeToggleButton, silent ? '🔇' : '🔊');
    setAttr(volumeToggleButton, 'aria-label', volumeToggleLabel);
    setAttr(volumeToggleButton, 'title', volumeToggleLabel);
    if (volumeInput.style && typeof volumeInput.style.setProperty === 'function') {
      volumeInput.style.setProperty('--audio-volume', percentText);
      volumeInput.style.setProperty('--vol', percentText);
    }
  }

  function syncVolumePopover() {
    const open = volumePinned || volumeHovering || volumeFocusWithin;
    setHidden(volumePopover, !open);
    setAttr(volumeWrap, 'data-volume-open', open ? 'true' : 'false');
    setAttr(volumeToggleButton, 'aria-expanded', open ? 'true' : 'false');
  }

  function cancelVolumeHoverClose() {
    if (volumeHoverCloseTimer === null) return;
    if (typeof clearTimeout === 'function') clearTimeout(volumeHoverCloseTimer);
    ownedTimers.delete(volumeHoverCloseTimer);
    volumeHoverCloseTimer = null;
  }

  function scheduleVolumeHoverClose() {
    cancelVolumeHoverClose();
    if (typeof setTimeout !== 'function') {
      volumeHovering = false;
      syncVolumePopover();
      return;
    }
    const timer = setTimeout(() => {
      volumeHoverCloseTimer = null;
      ownedTimers.delete(timer);
      if (disposed) return;
      volumeHovering = false;
      syncVolumePopover();
    }, 160);
    volumeHoverCloseTimer = timer;
    ownedTimers.add(timer);
  }

  function escapeShouldFocusVolumeToggle(event) {
    if (volumePinned) return true;
    const active = doc && doc.activeElement;
    if (active && isNodeWithin(volumeWrap, active)) return true;
    const target = event && event.target;
    return Boolean(target && isNodeWithin(volumeWrap, target));
  }

  function focusVolumeToggle() {
    if (typeof volumeToggleButton.focus !== 'function') return;
    volumeSuppressFocus = true;
    try { volumeToggleButton.focus(); } catch { /* focus is best effort */ }
    finally { volumeSuppressFocus = false; }
  }

  function closeVolumePopover(options = {}) {
    cancelVolumeHoverClose();
    volumePinned = false;
    volumeHovering = false;
    volumeFocusWithin = false;
    syncVolumePopover();
    if (options.focusToggle) focusVolumeToggle();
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
    const status = normalizeStatus(state.status);
    if (status === 'idle' || status === 'unsupported') return;
    if (hasActiveVideoPlayback(targetDoc)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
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
    const togglePlay = miniElement(miniDoc, 'button', {
      type: 'button', class: 'audio-mini-btn', 'data-audio-action': 'toggle-play',
      'aria-label': '播放', 'aria-pressed': 'false', 'aria-keyshortcuts': 'Space', title: '播放（空格）',
    }, '▶');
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
    const lyricNode = miniElement(miniDoc, 'p', {
      class: 'audio-mini-lyric',
      'data-audio-mini-lyric': 'true',
      hidden: true,
    }, '');
    const controls = miniElement(miniDoc, 'div', { class: 'audio-mini-controls' },
      previous, togglePlay, stop, next, close);
    root.append(artworkNode, copy, lyricNode, controls);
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
    let lastStatus = '';
    on(previous, 'click', () => invokeSession(session, 'previous'));
    on(togglePlay, 'click', () => {
      if (isActivePlaybackStatus(lastStatus)) invokeSession(session, 'pause');
      else invokeSession(session, 'play');
    });
    on(stop, 'click', () => invokeSession(session, 'stop'));
    on(next, 'click', () => invokeSession(session, 'next'));
    on(close, 'click', () => closeMiniPlayer(kind === 'pip'));
    if (kind === 'pip') {
      on(miniDoc, 'keydown', event => handleSpaceShortcut(event, miniDoc));
    }
    let lastArtworkKey = '';
    let lastPipHeight = MINI_PIP_HEIGHT;

    const update = nextState => {
      const currentState = isObject(nextState) ? nextState : readSessionState(session);
      const current = isObject(currentState && currentState.current) ? currentState.current : null;
      if (!current) return;
      const status = normalizeStatus(currentState.status);
      lastStatus = status;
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
      setText(statusNode, playbackStatusLabel(currentState, status));
      const lyricText = currentMiniLyricLine(currentState);
      setText(lyricNode, lyricText);
      setHidden(lyricNode, !lyricText);
      if (kind === 'pip' && miniWindow && typeof miniWindow.resizeTo === 'function') {
        const targetHeight = lyricText ? MINI_PIP_HEIGHT_WITH_LYRICS : MINI_PIP_HEIGHT;
        if (targetHeight !== lastPipHeight) {
          lastPipHeight = targetHeight;
          try { miniWindow.resizeTo(MINI_PIP_WIDTH, targetHeight); } catch { /* resize is best effort */ }
        }
      }
      const playing = isActivePlaybackStatus(status);
      const playLabel = playing ? '暂停' : '播放';
      setAttr(togglePlay, 'aria-pressed', playing ? 'true' : 'false');
      setAttr(togglePlay, 'aria-label', playLabel);
      setAttr(togglePlay, 'title', playLabel + '（空格）');
      setText(togglePlay, playing ? 'Ⅱ' : '▶');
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
      if (audioKindOf(state.current) === 'music') ensureMiniLyrics(state.current.id);
      if (documentPictureInPicture && typeof documentPictureInPicture.requestWindow === 'function') {
        let miniWindow = null;
        try {
          miniWindow = await documentPictureInPicture.requestWindow({ width: MINI_PIP_WIDTH, height: MINI_PIP_HEIGHT });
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
      closeQueuePanel();
      resetStoppedSurface();
      lastRenderedStatus = '';
      seekDraft = null;
      lastProgressKey = '';
      progressAvailable = false;
      if (progressWrap.children && progressWrap.children.length) {
        replaceChildrenSafe(progressWrap, []);
      }
      setHidden(progressWrap, true);
      setHidden(lyricLine, true);
      setText(lyricLineText, '');
      setAttr(lyricLine, 'aria-label', '查看完整歌词');
      setAttr(lyricLine, 'title', '查看完整歌词');
      closeVolumePopover();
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
    const library = resolveLibrary(audioKind);
    applyAudioMode(audioKind, current, library);
    const status = normalizeStatus(latestState.status);
    updateTogglePlayButton(status);
    if (status === 'idle') {
      if (lastRenderedStatus !== 'idle') {
        resetStoppedSurface();
        closeQueuePanel();
      }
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
    if (onOpen || onOpenSongDetail) {
      const openLabel = audioKind === 'music'
        ? (rawTitle ? '打开 ' + rawTitle : '打开音乐')
        : (rawTitle ? '打开 ' + rawTitle : '打开电台页面');
      setAttr(info, 'aria-label', openLabel);
      setAttr(info, 'title', openLabel);
    }
    setText(statusNode, playbackStatusLabel(latestState, status));
    const showRetry = status === 'error' && typeof session?.retry === 'function';
    const retryFocused = doc?.activeElement === retryButton;
    setHidden(retryButton, !showRetry);
    setHidden(togglePlayButton, showRetry || status === 'unsupported');
    if (!showRetry && retryFocused && status !== 'unsupported') togglePlayButton.focus?.();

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
    setHidden(queueButton, !queue.length || (audioKind !== 'music' && !canNavigateQueue &&
      typeof session?.removeQueueItem !== 'function'));
    if (queue.some(item => audioKindOf(item) !== audioKind)) {
      setAttr(previousButton, 'aria-label', '上一项');
      setAttr(previousButton, 'title', '上一项');
      setAttr(nextButton, 'aria-label', '下一项');
      setAttr(nextButton, 'title', '下一项');
    }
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
    progressAvailable = showProgress;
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
    setHidden(switchButton, !canSwitch);
    const switchLabel = audioKind === 'music' ? '切换音质' : '切换线路';
    setAttr(switchButton, 'aria-label', switchLabel);
    setAttr(switchButton, 'title', switchLabel);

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
      if (doc?.activeElement === streamSelect) {
        const target = showRetry ? retryButton : status === 'unsupported' ? expandButton : togglePlayButton;
        target.focus?.({preventScroll: true});
      }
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
    if (summary) {
      setAttr(summaryMeta, 'title', summary);
      setAttr(summaryMeta, 'aria-label', summary);
    } else {
      removeAttr(summaryMeta, 'title');
      removeAttr(summaryMeta, 'aria-label');
    }
    const detailParts = [];
    if (status === 'unsupported') {
      detailParts.push(canSwitch ? '请切换到受支持的音频格式' : '当前没有其他可选格式');
    }
    else if (status === 'error') {
      detailParts.push(canSwitch
        ? '可重试播放或' + switchLabel
        : audioKind === 'music' ? '当前没有其他可选音质' : '当前没有其他可选线路');
    }
    const detailText = detailParts.join(' · ');
    setText(detailMeta, detailText);
    setHidden(detailMeta, !detailText);

    if (volumeDraft === null) updateVolumeUi(latestState.volume, latestState.muted === true);
    if (audioKind === 'music') ensureMiniLyrics(current.id);
    const lyricText = audioKind === 'music' ? currentMiniLyricLine(latestState) : '';
    setText(lyricLineText, lyricText);
    setHidden(lyricLine, !lyricText);
    if (lyricText) {
      setAttr(lyricLine, 'title', lyricText);
      setAttr(lyricLine, 'aria-label', '查看完整歌词：' + lyricText);
    } else {
      setAttr(lyricLine, 'title', '查看完整歌词');
      setAttr(lyricLine, 'aria-label', '查看完整歌词');
    }
    if (miniPlayer) miniPlayer.update(latestState);
    setAttr(miniButton, 'aria-pressed', miniPlayer ? 'true' : 'false');

    setText(launcherGlyph, firstGlyph(title));
    setText(launcherLabel, title);
    const launcherLabelText = (audioKind === 'music' ? '展开已停止的音乐播放器：' : '展开已停止的音频播放器：') + title;
    setAttr(launcher, 'aria-label', launcherLabelText);
    setAttr(launcher, 'title', launcherLabelText);
    if (queueOpen) renderQueuePanel(latestState);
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

  function renderQueuePanel(state) {
    const queue = Array.isArray(state && state.queue) ? state.queue : [];
    const current = isObject(state && state.current) ? state.current : null;
    let currentIndex = state && Number.isInteger(state.index) ? state.index : -1;
    if (current) {
      if (!(currentIndex >= 0 && currentIndex < queue.length &&
            isObject(queue[currentIndex]) && queue[currentIndex].id === current.id)) {
        currentIndex = queue.findIndex(item => isObject(item) && item.id === current.id);
      }
    }
    const currentId = current ? asText(current.id) : '';
    const status = normalizeStatus(state?.status);
    const renderKey = JSON.stringify([currentId, currentIndex, status === 'idle', queue.map(item =>
      [item?.id, item?.type, item?.title, item?.artist, item?.duration],
    )]);
    if (renderKey === lastQueueRenderKey) return;
    lastQueueRenderKey = renderKey;
    const unit = queue.every(item => item?.type === 'music') ? '首'
      : queue.every(item => item?.type === 'radio') ? '台' : '项';
    setText(queueCount, queue.length ? queue.length + ' ' + unit : '');
    setHidden(queueEmpty, queue.length > 0);
    setHidden(queueList, queue.length === 0);
    queueRowButtons = [];
    const items = queue.map((item, index) => {
      const id = asText(item?.id);
      const radio = item?.type === 'radio';
      const title = asText(item && (item.title ?? item.name), radio ? '未命名电台' : '未命名歌曲');
      const artist = asText(item && item.artist);
      const durationValue = finiteNumber(item && item.duration);
      const metaParts = [];
      if (radio) metaParts.push('电台');
      if (artist) metaParts.push(artist);
      if (durationValue !== null && durationValue > 0) metaParts.push(formatClock(durationValue));
      const active = Boolean(current && isObject(item) && item.id === current.id) || index === currentIndex;
      const button = h('button', {
        type: 'button',
        class: 'audio-dock-queue-item' + (active ? ' is-current' : ''),
        'data-audio-queue-index': String(index),
        'data-audio-queue-id': id,
        'aria-current': active ? 'true' : null,
        'aria-label': (active ? '当前项，播放 ' : '播放 ') + title,
        title: title,
      },
        h('span', { class: 'audio-dock-queue-index', 'aria-hidden': 'true' }, String(index + 1)),
        h('span', { class: 'audio-dock-queue-copy' },
          h('span', { class: 'audio-dock-queue-item-title' }, title),
          metaParts.length
            ? h('span', { class: 'audio-dock-queue-item-meta' }, metaParts.join(' · '))
            : null,
        ),
      );
      if (typeof button.addEventListener === 'function') {
        button.addEventListener('click', () => {
          if (disposed || !isObject(item)) return;
          invokeSession(session, 'playItem', item);
          closeQueuePanel({ restoreFocus: true });
        });
      }
      const controls = [];
      if (!active && index !== currentIndex + 1 && typeof session?.moveQueueItemNext === 'function') {
        const label = '移到当前项之后：' + title;
        const move = h('button', {
          type: 'button',
          class: 'audio-dock-btn audio-dock-queue-edit',
          'data-audio-queue-next': id,
          'aria-label': label,
          title: label,
        }, '↑');
        move.addEventListener('click', () => {
          invokeSession(session, 'moveQueueItemNext', id);
          queueRowButtons.find(row => row.id === id)?.button.focus?.({preventScroll: true});
        });
        controls.push(move);
      }
      if ((!active || status === 'idle') && typeof session?.removeQueueItem === 'function') {
        const label = '移出播放队列：' + title;
        const remove = h('button', {
          type: 'button',
          class: 'audio-dock-btn audio-dock-queue-edit',
          'data-audio-queue-remove': id,
          'aria-label': label,
          title: label,
        }, '×');
        remove.addEventListener('click', () => {
          invokeSession(session, 'removeQueueItem', id);
          const target = queueRowButtons[Math.min(index, queueRowButtons.length - 1)]?.button;
          if (queueOpen) (target ?? queueCloseButton).focus?.({preventScroll: true});
          else if (!latestState.current) {
            if (focusBeforeDock?.isConnected) {
              focusBeforeDock.focus?.({preventScroll: true});
            } else {
              const main = doc?.getElementById?.('main-content');
              if (main && !main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
              main?.focus?.({preventScroll: true});
            }
          }
        });
        controls.push(remove);
      }
      queueRowButtons.push({id, button});
      return h('div', { class: 'audio-dock-queue-row', role: 'listitem' }, button, ...controls);
    });
    replaceChildrenSafe(queueList, items);
  }

  function openQueuePanel() {
    if (disposed) return;
    if (queueButton.hidden) return;
    if (queueOpen) return;
    // Keep the dock within short viewports: the queue and the optional
    // "more" controls are mutually exclusive panels.
    if (expanded) setExpanded(false);
    queueOpen = true;
    renderQueuePanel(latestState);
    setHidden(queuePanel, false);
    setAttr(queueButton, 'aria-expanded', 'true');
    applySurfaceState();
    if (typeof queueCloseButton.focus === 'function') queueCloseButton.focus();
  }

  function closeQueuePanel({ restoreFocus = false } = {}) {
    if (!queueOpen) {
      if (restoreFocus && !queueButton.hidden && typeof queueButton.focus === 'function') {
        queueButton.focus();
      }
      return;
    }
    queueOpen = false;
    setHidden(queuePanel, true);
    setAttr(queueButton, 'aria-expanded', 'false');
    if (isStoppedSurface() && restoreFocus) stoppedPinned = true;
    applySurfaceState();
    if (restoreFocus && typeof queueButton.focus === 'function') queueButton.focus();
  }

  function toggleQueuePanel() {
    if (queueOpen) closeQueuePanel({ restoreFocus: true });
    else openQueuePanel();
  }

  function cyclePlayMode() {
    if (disposed) return;
    const state = readSessionState(session);
    const effective = {
      shuffle: state.shuffle !== undefined ? state.shuffle === true : latestState.shuffle === true,
      repeat: state.repeat !== undefined ? normalizeRepeatMode(state.repeat) : normalizeRepeatMode(latestState.repeat),
    };
    const nextMode = PLAY_MODES[(currentPlayModeIndex(effective) + 1) % PLAY_MODES.length];
    invokeSession(session, 'setShuffle', nextMode.shuffle);
    invokeSession(session, 'setRepeat', nextMode.repeat);
  }

  function toggleLongPlay() {
    if (disposed || !session || typeof session.setLongPlay !== 'function') return;
    const state = readSessionState(session);
    const active = state.longPlay !== undefined
      ? state.longPlay === true
      : latestState.longPlay === true;
    invokeSession(session, 'setLongPlay', !active);
  }

  listen(togglePlayButton, 'click', () => {
    const state = readSessionState(session);
    const status = normalizeStatus(state.status !== undefined ? state.status : latestState.status);
    if (isActivePlaybackStatus(status)) invokeSession(session, 'pause');
    else invokeSession(session, 'play');
  });
  listen(retryButton, 'click', () => invokeSession(session, 'retry'));
  listen(switchButton, 'click', () => {
    if (switchButton.hidden) return;
    setExpanded(true);
    streamSelect.focus?.();
  });
  listen(stopButton, 'click', () => invokeSession(session, 'stop'));
  listen(previousButton, 'click', () => invokeSession(session, 'previous'));
  listen(nextButton, 'click', () => invokeSession(session, 'next'));
  listen(muteButton, 'click', () => {
    if (disposed) return;
    const state = readSessionState(session);
    const muted = state.muted !== undefined ? state.muted === true : latestState.muted === true;
    invokeSession(session, 'setMuted', !muted);
  });
  listen(volumeWrap, 'mouseenter', () => {
    cancelVolumeHoverClose();
    volumeHovering = true;
    syncVolumePopover();
  });
  listen(volumeWrap, 'mouseleave', () => {
    scheduleVolumeHoverClose();
  });
  listen(volumePopover, 'mouseenter', () => {
    cancelVolumeHoverClose();
    volumeHovering = true;
    syncVolumePopover();
  });
  listen(volumeWrap, 'focusin', () => {
    if (volumeSuppressFocus) return;
    cancelVolumeHoverClose();
    volumeFocusWithin = true;
    syncVolumePopover();
  });
  for (const node of [muteButton, volumeToggleButton, volumeInput]) {
    listen(node, 'focus', () => {
      if (volumeSuppressFocus) return;
      volumeFocusWithin = true;
      syncVolumePopover();
    });
  }
  listen(volumeWrap, 'focusout', event => {
    const next = event && event.relatedTarget;
    if (next && isNodeWithin(volumeWrap, next)) return;
    volumeFocusWithin = false;
    syncVolumePopover();
  });
  listen(volumeToggleButton, 'click', event => {
    if (disposed) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    const open = !volumePinned;
    cancelVolumeHoverClose();
    volumePinned = open;
    volumeHovering = false;
    if (open) {
      syncVolumePopover();
      if (typeof volumeInput.focus === 'function') volumeInput.focus();
    } else {
      volumeFocusWithin = false;
      if (typeof volumeInput.blur === 'function') volumeInput.blur();
      syncVolumePopover();
      focusVolumeToggle();
    }
  });
  listen(playModeButton, 'click', cyclePlayMode);
  listen(playModeButton, 'keydown', event => {
    if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
    if (event.defaultPrevented) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    cyclePlayMode();
  });
  listen(longPlayButton, 'click', toggleLongPlay);
  listen(longPlayButton, 'keydown', event => {
    if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
    if (event.defaultPrevented) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    toggleLongPlay();
  });
  listen(queueButton, 'click', toggleQueuePanel);
  listen(queueButton, 'keydown', event => {
    if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
    if (event.defaultPrevented) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    toggleQueuePanel();
  });
  listen(queueCloseButton, 'click', () => closeQueuePanel({ restoreFocus: true }));
  listen(favoriteButton, 'click', () => {
    if (disposed) return;
    const current = latestState.current;
    const kind = audioKindOf(current);
    if (!isObject(current) || (kind !== 'music' && kind !== 'radio')) return;
    const library = resolveLibrary(kind);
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
          favoriteFallback = { kind, id: asText(current.id), value };
        }
        updateFavoriteButton(latestState.current, library);
      }).catch(() => {});
      return;
    }
    if (typeof library.isFavorite !== 'function' && typeof result === 'boolean') {
      favoriteFallback = { kind, id: asText(current.id), value: result };
    }
    updateFavoriteButton(latestState.current, library);
  });
  function toggleDockLyrics() {
    if (disposed) return;
    if (!isObject(latestState.current) || audioKindOf(latestState.current) !== 'music') return;
    if (!onLyrics) return;
    let result;
    try { result = onLyrics(); } catch { result = undefined; }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(value => {
        if (!disposed && typeof value === 'boolean') updateLyricsButton(value);
      }).catch(() => {});
      return;
    }
    if (typeof result === 'boolean') updateLyricsButton(result);
  }
  listen(lyricsButton, 'click', toggleDockLyrics);
  listen(lyricsButton, 'keydown', event => {
    if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
    if (event.defaultPrevented) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    toggleDockLyrics();
  });
  listen(lyricLine, 'click', toggleDockLyrics);
  listen(lyricLine, 'keydown', event => {
    if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
    if (event.defaultPrevented) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    toggleDockLyrics();
  });
  listen(miniButton, 'click', () => { void openMiniPlayer(); });
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', handleDockKeydown);
    disposers.push(() => {
      try { doc.removeEventListener('keydown', handleDockKeydown); } catch { /* ignore */ }
    });
  }
  if (onOpen || onOpenSongDetail) {
    listen(info, 'click', () => {
      try {
        const result = latestState.current?.type === 'music' && onOpenSongDetail
          ? onOpenSongDetail(latestState.current, info)
          : onOpen?.();
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* navigation errors stay outside the dock */ }
    });
  }
  function setExpanded(next) {
    const value = Boolean(next);
    if (value && queueOpen) {
      queueOpen = false;
      setHidden(queuePanel, true);
      setAttr(queueButton, 'aria-expanded', 'false');
    }
    expanded = value;
    applyExpanded();
  }

  function toggleExpanded() {
    setExpanded(!expanded);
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
  listen(volumeInput, 'pointercancel', () => {
    volumeDraft = null;
  });
  listen(volumeInput, 'blur', () => {
    volumeDraft = null;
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
  listen(seekInput, 'pointercancel', () => {
    seekDraft = null;
  });
  listen(seekInput, 'blur', () => {
    seekDraft = null;
  });
  function handleDockKeydown(event) {
    if (event?.defaultPrevented) return;
    if (event && event.key === 'Escape' && (volumePinned || volumeHovering || volumeFocusWithin)) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      closeVolumePopover({ focusToggle: escapeShouldFocusVolumeToggle(event) });
      return;
    }
    if (event && event.key === 'Escape' && queueOpen) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      closeQueuePanel({ restoreFocus: true });
      return;
    }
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
      closeQueuePanel();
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
      if (typeof togglePlayButton.focus === 'function') togglePlayButton.focus();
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
  listen(dock, 'focusin', event => {
    const previous = event.relatedTarget;
    if (previous && !isNodeWithin(dock, previous)) focusBeforeDock = previous;
  });
  if (doc && typeof doc.addEventListener === 'function') {
    const handleOutsidePointer = event => {
      const target = event && event.target;
      if (volumePinned && (!target || !isNodeWithin(volumeWrap, target))) {
        closeVolumePopover();
      }
      if (!isStoppedSurface()) return;
      if (target && isNodeWithin(dock, target)) return;
      if (stoppedPinned || hoveringDock) closeStoppedSurface();
    };
    doc.addEventListener('pointerdown', handleOutsidePointer);
    disposers.push(() => {
      try { doc.removeEventListener('pointerdown', handleOutsidePointer); } catch { /* ignore */ }
    });
  }
  listen(dock, 'keydown', event => {
    if (!event || event.defaultPrevented || event.key !== 'Escape') return;
    if (volumePinned || volumeHovering || volumeFocusWithin) {
      event.preventDefault?.();
      event.stopPropagation?.();
      closeVolumePopover({ focusToggle: escapeShouldFocusVolumeToggle(event) });
      return;
    }
    if (queueOpen) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      closeQueuePanel({ restoreFocus: true });
      return;
    }
    if (isStoppedSurface() && (stoppedPinned || hoveringDock)) {
      event.preventDefault?.();
      closeStoppedSurface({ restoreFocus: true });
      return;
    }
    if (expanded) {
      event.preventDefault?.();
      expanded = false;
      applyExpanded();
      if (typeof expandButton.focus === 'function') expandButton.focus();
    }
  });

  appendNode(root, dock);
  appendNode(root, spacer);
  if (typeof win?.ResizeObserver === 'function' && doc?.documentElement?.style) {
    const pageStyle = doc.documentElement.style;
    const reservedSize = '--audio-dock-reserved-size';
    const observer = new win.ResizeObserver(() => {
      const height = dock.getBoundingClientRect().height;
      const bottom = Number.parseFloat(win.getComputedStyle(dock).bottom) || 0;
      if (height > 0) pageStyle.setProperty(reservedSize, Math.ceil(height + bottom + 8) + 'px');
      else pageStyle.removeProperty(reservedSize);
    });
    observer.observe(dock);
    disposers.push(() => {
      observer.disconnect();
      pageStyle.removeProperty(reservedSize);
    });
  }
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
    for (const subscription of librarySubscriptions.values()) {
      if (subscription && typeof subscription.unsubscribe === 'function') {
        try { subscription.unsubscribe(); } catch { /* ignore teardown errors */ }
      }
    }
    librarySubscriptions.clear();
    resolvedRadioLibrary = null;
    resolvedMusicLibrary = null;
    miniLyricsCache.clear();
    miniLyricsLoading.clear();
    miniLyricsRetryAfter.clear();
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

  return {
    destroy,
    setLyricsOpen(open) {
      updateLyricsButton(open);
    },
    focusLyricsButton() {
      if (disposed) return;
      const targets = details.hidden
        ? [lyricLine, lyricsButton]
        : [lyricsButton, lyricLine];
      for (const target of targets) {
        if (!target || target.hidden || typeof target.focus !== 'function') continue;
        try { target.focus(); } catch { /* focus is best effort */ }
        if (!doc || !doc.activeElement || doc.activeElement === target) return;
      }
    },
    isLyricsOpen() {
      return lyricsOpen;
    },
  };
}
