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
 * @param {{expanded?: boolean}} [options]
 * @returns {{destroy: () => void}}
 */
export function mountAudioDock(root, h, session, options = {}) {
  if (!root || typeof h !== 'function') return { destroy() {} };

  const detailsId = 'audio-dock-details-' + (++dockSequence);
  const onOpen = options && typeof options.onOpen === 'function' ? options.onOpen : null;
  let expanded = typeof (options && options.expanded) === 'boolean'
    ? options.expanded
    : !startCompact(options);
  let disposed = false;
  let unsubscribe = null;
  let receivedInitialState = false;
  let lastArtworkKey = '';
  let lastStreamSignature = '';
  let streamOptionNodes = new Map();
  let volumeDraft = null;
  let latestState = {};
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

  const playButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn',
    'data-audio-action': 'play',
    'data-active': 'false',
    'aria-label': '播放',
    'aria-pressed': 'false',
    title: '播放',
  }, '▶');
  const pauseButton = h('button', {
    type: 'button',
    class: 'audio-dock-btn',
    'data-audio-action': 'pause',
    'data-active': 'false',
    'aria-label': '暂停',
    'aria-pressed': 'false',
    title: '暂停',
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
  const queueControls = h('div', {
    class: 'audio-dock-queue-controls',
    'data-audio-queue-controls': 'true',
    'aria-label': '播放队列',
    hidden: true,
  }, previousButton, h('span', { class: 'audio-dock-queue-label' }, '队列'), nextButton);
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
    playButton,
    pauseButton,
    stopButton,
    expandButton,
  );

  const streamSelect = h('select', {
    class: 'audio-dock-select',
    'data-audio-action': 'stream',
    'aria-label': '切换线路',
  });
  const streamWrap = h('label', { class: 'audio-dock-field audio-dock-stream', hidden: true },
    h('span', { class: 'audio-dock-field-label' }, '线路'),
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
  const detailRow = h('div', { class: 'audio-dock-detail-row' }, streamWrap, volumeWrap);
  const detailMeta = h('p', { class: 'audio-dock-detail-meta', hidden: true });
  const detailsAttrs = { class: 'audio-dock-details', id: detailsId };
  if (!expanded) detailsAttrs.hidden = true;
  const details = h('div', detailsAttrs, detailRow, queueControls, detailMeta);

  const bar = h('div', { class: 'audio-dock-bar' }, artwork, info, actions);
  const dock = h('aside', {
    class: 'audio-dock',
    'data-audio-dock': 'true',
    'data-status': 'idle',
    'data-expanded': String(expanded),
    'aria-label': '全局音频播放器',
    hidden: true,
  }, bar, details);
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

  function render(state) {
    if (disposed) return;
    latestState = isObject(state) ? state : {};
    const current = latestState.current;
    if (!isObject(current)) {
      setHidden(dock, true);
      setHidden(spacer, true);
      setAttr(dock, 'data-status', 'idle');
      return;
    }

    setHidden(dock, false);
    setHidden(spacer, false);

    const status = normalizeStatus(latestState.status);
    const title = asText(current.title ?? current.name, '未命名电台');
    setAttr(dock, 'data-status', status);
    setText(titleNode, title);
    setAttr(titleNode, 'title', title);
    if (onOpen) {
      const openLabel = '打开 ' + title;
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
    setHidden(queueControls, !canNavigateQueue);
    setDisabled(previousButton, !canNavigateQueue);
    setDisabled(nextButton, !canNavigateQueue);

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
    if (streamMeta) summaryParts.push(streamMeta);
    if (current.type === 'music' || current.isLive === false) {
      const artist = asText(current.artist);
      const album = asText(current.album);
      if (artist) summaryParts.push(artist);
      if (album) summaryParts.push(album);
    }
    const summary = summaryParts.join(' · ');
    setText(summaryMeta, summary);
    setHidden(summaryMeta, !summary);
    const detailParts = [];
    if (summary) detailParts.push(summary);
    if (status === 'unsupported') detailParts.push('请切换到受支持的音频格式');
    else if (status === 'error') detailParts.push('可重试播放或切换线路');
    const detailText = detailParts.join(' · ');
    setText(detailMeta, detailText);
    setHidden(detailMeta, !detailText);

    if (volumeDraft === null) updateVolumeUi(latestState.volume, latestState.muted === true);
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

  listen(playButton, 'click', () => invokeSession(session, 'play'));
  listen(pauseButton, 'click', () => invokeSession(session, 'pause'));
  listen(stopButton, 'click', () => invokeSession(session, 'stop'));
  listen(previousButton, 'click', () => invokeSession(session, 'previous'));
  listen(nextButton, 'click', () => invokeSession(session, 'next'));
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
  listen(dock, 'keydown', event => {
    if (expanded && event && event.key === 'Escape') {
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
