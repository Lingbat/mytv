// Isolated 0.17.1 direct-pilot four-channel coordinator. Production entry
// points never import this module.
import { createAudioChannels } from './audio-channels.js';
import { createPilotPlayer } from './player.js';
import { createVideoChannels } from './video-channels.js';

const CHANNEL_ORDER = Object.freeze(['live', 'vod', 'music', 'radio']);
const PRIVATE_MARK = /(private|secret|adult|restricted|privacy|私密|隐私)/i;
const ITEMS = Object.freeze({
  audio: Object.freeze({ channel: 'audio', kind: 'audio', legacy: true }),
  video: Object.freeze({ channel: 'video', kind: 'video', legacy: true }),
  'live-1': Object.freeze({ channel: 'live', kind: 'video' }),
  'live-2': Object.freeze({ channel: 'live', kind: 'video' }),
  'vod-1': Object.freeze({ channel: 'vod', kind: 'video' }),
  'vod-2': Object.freeze({ channel: 'vod', kind: 'video' }),
  'music-1': Object.freeze({ channel: 'music', kind: 'audio' }),
  'music-2': Object.freeze({ channel: 'music', kind: 'audio' }),
  'radio-1': Object.freeze({ channel: 'radio', kind: 'audio' }),
  'radio-2': Object.freeze({ channel: 'radio', kind: 'audio' }),
});

function pilotError(code, message, extra = null) {
  const error = new Error(message || '直连试点频道操作失败');
  error.name = 'PilotPlayerError';
  error.code = code;
  if (extra && typeof extra === 'object') {
    if (Number.isSafeInteger(extra.status)) error.status = extra.status;
    if (typeof extra.phase === 'string') error.phase = extra.phase;
  }
  return error;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasPrivateMark = (value) => {
  if (typeof value === 'string') return PRIVATE_MARK.test(value);
  if (!isObject(value)) return false;
  if (value.private === true || value.isPrivate === true || value.privateSpace === true ||
      value.visibility === 'private' || value.scope === 'private') return true;
  const rating = value.rating ?? value.ratingGroup ?? value.visibility;
  return typeof rating === 'string' && ['adult', 'mixed', 'private', 'restricted'].includes(rating.toLowerCase());
};
const hasControlChars = (value) => /[\u0000-\u001f\u007f]/.test(value);

function exactHttpsOrigin(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || hasControlChars(value)) return '';
  if (value.trim() !== value) return '';
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.origin === value && !parsed.username && !parsed.password
      ? value
      : '';
  } catch {
    return '';
  }
}

function normalizeEnabledChannels(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw pilotError('invalid_options', 'enabledChannels 必须是数组');
  const enabled = [];
  for (const channel of value) {
    if (typeof channel !== 'string' || !CHANNEL_ORDER.includes(channel)) {
      throw pilotError('invalid_options', 'enabledChannels 包含未知频道');
    }
    if (!enabled.includes(channel)) enabled.push(channel);
  }
  return enabled;
}

function validateMediaElement(element) {
  return Boolean(element) && typeof element === 'object' &&
    typeof element.play === 'function' &&
    typeof element.pause === 'function' &&
    typeof element.addEventListener === 'function' &&
    typeof element.removeEventListener === 'function';
}

function validateOptions(options) {
  if (!isObject(options)) throw pilotError('invalid_options', '缺少频道试点参数');
  const { element, csrf, mediaOrigin, Hls } = options;
  if (!validateMediaElement(element)) throw pilotError('invalid_options', '缺少可用的媒体元素');
  if (typeof csrf !== 'string' || !csrf || csrf.length > 1024 ||
      csrf.includes('\r') || csrf.includes('\n') || csrf.includes('\u0000')) {
    throw pilotError('invalid_options', '缺少有效的 CSRF 令牌');
  }
  if (!exactHttpsOrigin(mediaOrigin)) {
    throw pilotError('invalid_options', 'mediaOrigin 必须是 HTTPS 精确 Origin');
  }
  if (Hls !== undefined && Hls !== null && typeof Hls !== 'function') {
    throw pilotError('invalid_options', 'Hls 必须是可用的 Hls.js 构造函数');
  }
  return normalizeEnabledChannels(options.enabledChannels);
}

function safeNumber(value, fallback = null) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeError(error) {
  const result = {
    name: typeof error?.name === 'string' ? error.name : 'Error',
    code: typeof error?.code === 'string' ? error.code : 'playback_failed',
  };
  if (Number.isSafeInteger(error?.status)) result.status = error.status;
  return result;
}

function readSnapshot(adapter) {
  try {
    const snapshot = typeof adapter?.snapshot === 'function' ? adapter.snapshot() : null;
    return isObject(snapshot) ? snapshot : {};
  } catch {
    return {};
  }
}

// Legacy audio/video stay available without turning on any new channel switch.
function createLegacyChannel({ player, element, itemId, kind }) {
  let run = 0;
  let status = 'idle';
  let error = null;
  let userPaused = false;

  function snapshot() {
    const currentTime = safeNumber(element.currentTime, 0);
    const paused = typeof element.paused === 'boolean' ? element.paused : status !== 'playing';
    return {
      channel: itemId,
      itemId,
      kind,
      status,
      current: { id: itemId },
      currentTime: currentTime < 0 ? 0 : currentTime,
      paused,
      userPaused,
      ...(error ? { errorCode: error.code, error: { ...error } } : {}),
    };
  }

  async function play(requested) {
    if (requested !== itemId) throw pilotError('invalid_item', '旧试点条目不匹配');
    const token = ++run;
    status = 'buffering';
    error = null;
    userPaused = false;
    try {
      await player.play(itemId);
    } catch (failure) {
      if (token === run) {
        status = 'error';
        error = safeError(failure);
      }
      throw failure;
    }
    if (token !== run) return snapshot();
    status = 'playing';
    return snapshot();
  }

  async function stop() {
    const token = ++run;
    error = null;
    userPaused = false;
    try {
      await player.stop();
    } catch (failure) {
      if (token === run) {
        status = 'error';
        error = safeError(failure);
      }
      throw failure;
    }
    if (token === run) status = 'idle';
    return snapshot();
  }

  function seek(seconds) {
    if (!['playing', 'paused', 'buffering'].includes(status)) {
      throw pilotError('not_playing', '当前没有可定位的播放', { phase: 'seek' });
    }
    return player.seek(seconds);
  }

  async function pause() {
    if (!['playing', 'buffering'].includes(status)) return snapshot();
    userPaused = true;
    status = 'paused';
    try {
      await element.pause();
    } catch (failure) {
      status = 'error';
      error = safeError(failure);
      throw failure;
    }
    return snapshot();
  }

  async function resume() {
    if (status !== 'paused') return snapshot();
    userPaused = false;
    status = 'buffering';
    try {
      await element.play();
    } catch (failure) {
      status = 'error';
      error = safeError(failure);
      throw failure;
    }
    status = 'playing';
    return snapshot();
  }

  async function next() {
    return snapshot();
  }

  function detach() {
    run += 1;
    status = 'idle';
    userPaused = false;
    error = null;
    return snapshot();
  }

  return Object.freeze({ play, stop, seek, snapshot, pause, resume, next, detach });
}

export function createChannelPilot(options) {
  const enabledList = validateOptions(options);
  const enabled = new Set(enabledList);
  const element = options.element;

  // The same shared player instance backs both adapters and legacy ids, so a
  // cross-channel switch stays one atomic lease replacement.
  const player = createPilotPlayer(options);
  const adapterOptions = {
    player,
    element,
    csrf: options.csrf,
    mediaOrigin: options.mediaOrigin,
    enabledChannels: enabledList,
  };
  const video = createVideoChannels(adapterOptions);
  const audio = createAudioChannels(adapterOptions);
  const legacy = {
    audio: createLegacyChannel({ player, element, itemId: 'audio', kind: 'audio' }),
    video: createLegacyChannel({ player, element, itemId: 'video', kind: 'video' }),
  };

  let mainRevision = 0;
  let main = null;
  let splitRevision = 0;
  let split = null;
  let splitClosePromise = null;
  let unmountPromise = null;

  function resolveItem(itemId, splitOnly = false) {
    if (hasPrivateMark(itemId)) throw pilotError('private_rejected', '不接受私密试点条目', { phase: 'channel' });
    const spec = typeof itemId === 'string' && Object.prototype.hasOwnProperty.call(ITEMS, itemId)
      ? ITEMS[itemId]
      : null;
    if (!spec) throw pilotError('invalid_item', '不支持的试点条目');
    if (splitOnly && spec.channel !== 'live') {
      throw pilotError('split_live_only', '副屏仅支持直播频道', { phase: 'split' });
    }
    if (spec.channel && CHANNEL_ORDER.includes(spec.channel) && !enabled.has(spec.channel)) {
      throw pilotError('channel_disabled', '试点频道未启用', { phase: 'channel' });
    }
    return spec;
  }

  function adapterFor(itemId, spec) {
    if (spec.legacy) return spec.kind === 'audio' ? legacy.audio : legacy.video;
    return spec.kind === 'audio' ? audio : video;
  }

  function activeMain(action, kind = null) {
    if (!main || main.stopped) {
      throw pilotError('not_playing', '当前没有可执行的播放', { phase: action });
    }
    if (kind && main.kind !== kind) {
      throw pilotError('channel_mismatch', '当前频道不支持该操作', { phase: action });
    }
    if (typeof main.adapter?.[action] !== 'function') {
      throw pilotError('unsupported_action', '当前频道未提供该操作', { phase: action });
    }
    return main;
  }

  function splitSnapshot(entry) {
    if (!entry) return null;
    const currentTime = safeNumber(entry.element?.currentTime, 0);
    return {
      channel: 'live',
      itemId: entry.itemId,
      status: entry.status,
      active: !entry.stopped && entry.status === 'playing',
      paused: typeof entry.element?.paused === 'boolean' ? entry.element.paused : entry.status !== 'playing',
      currentTime: currentTime < 0 ? 0 : currentTime,
      ...(entry.error ? { error: { ...entry.error } } : {}),
    };
  }

  function snapshot() {
    const videoSnapshot = readSnapshot(video);
    const audioSnapshot = readSnapshot(audio);
    const activeSnapshot = main ? readSnapshot(main.adapter) : null;
    const base = activeSnapshot || {};
    const fallbackStatus = main
      ? (main.stopped ? 'stopped' : main.error ? 'error' : main.settled ? 'playing' : 'loading')
      : 'idle';
    return Object.freeze({
      ...base,
      status: typeof base.status === 'string' ? base.status : fallbackStatus,
      channel: main ? main.channel : null,
      kind: main ? main.kind : null,
      itemId: main ? main.itemId : null,
      active: Boolean(main && !main.stopped),
      enabledChannels: Object.freeze([...enabledList]),
      main: activeSnapshot,
      video: videoSnapshot,
      audio: audioSnapshot,
      split: splitSnapshot(split),
    });
  }

  async function closeSplit() {
    splitRevision += 1;
    const closing = split;
    split = null;
    if (!closing) return splitClosePromise || Promise.resolve();
    if (!closing.closePromise) {
      closing.stopped = true;
      closing.status = 'stopped';
      const pending = Promise.resolve()
        .then(() => closing.player.stop())
        .then(() => undefined)
        .finally(() => {
          if (splitClosePromise === pending) splitClosePromise = null;
        });
      closing.closePromise = pending;
      splitClosePromise = pending;
    }
    return closing.closePromise;
  }

  async function play(itemId, playOptions = undefined) {
    if (hasPrivateMark(playOptions)) throw pilotError('private_rejected', '不接受私密试点参数', { phase: 'channel' });
    if (playOptions !== undefined) throw pilotError('invalid_options', '不接受额外播放参数', { phase: 'channel' });
    const spec = resolveItem(itemId);
    const entryAdapter = adapterFor(itemId, spec);
    if (main && !main.stopped && main.adapter !== entryAdapter &&
        typeof main.adapter.detach === 'function') {
      main.adapter.detach();
    }
    const leavingLive = spec.channel !== 'live' && (main?.channel === 'live' || Boolean(split));
    const token = ++mainRevision;
    const entry = {
      token,
      channel: spec.channel,
      kind: spec.kind,
      itemId,
      adapter: entryAdapter,
      stopped: false,
      settled: false,
      error: null,
      stopPromise: null,
    };
    main = entry;

    const closeTask = leavingLive ? closeSplit() : null;
    let result;
    let playError = null;
    try {
      result = await entryAdapter.play(itemId);
    } catch (error) {
      playError = error;
    }
    let closeError = null;
    if (closeTask) {
      try {
        await closeTask;
      } catch (error) {
        closeError = error;
      }
    }
    if (main === entry && !entry.stopped) {
      entry.settled = !playError;
      entry.error = playError ? safeError(playError) : null;
    }
    if (playError) throw playError;
    if (closeError) throw closeError;
    return result;
  }

  async function stop() {
    mainRevision += 1;
    const closingMain = main;
    if (closingMain && !closingMain.stopped) {
      closingMain.stopped = true;
      closingMain.stopPromise = Promise.resolve().then(() => closingMain.adapter.stop()).then(() => undefined);
    }
    const tasks = [closeSplit()];
    if (closingMain?.stopPromise) tasks.push(closingMain.stopPromise);
    const results = await Promise.allSettled(tasks);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    return snapshot();
  }

  function unmount() {
    if (unmountPromise) return unmountPromise;
    try { video.dispose?.(); } catch { /* isolated cleanup */ }
    try { audio.dispose?.(); } catch { /* isolated cleanup */ }
    const stopping = stop();
    unmountPromise = stopping
      .catch(() => snapshot())
      .then(() => snapshot());
    return unmountPromise;
  }

  function seek(seconds) {
    return activeMain('seek').adapter.seek(seconds);
  }

  async function pause() {
    return activeMain('pause', 'audio').adapter.pause();
  }

  async function resume() {
    return activeMain('resume', 'audio').adapter.resume();
  }

  async function next() {
    const entry = activeMain('next', 'audio');
    const result = await entry.adapter.next();
    const nextSnapshot = isObject(result) ? result : readSnapshot(entry.adapter);
    const nextId = typeof nextSnapshot?.current?.id === 'string'
      ? nextSnapshot.current.id
      : nextSnapshot?.itemId;
    const nextSpec = typeof nextId === 'string' && Object.prototype.hasOwnProperty.call(ITEMS, nextId)
      ? ITEMS[nextId]
      : null;
    if (nextSpec && nextSpec.kind === 'audio' &&
        (!nextSpec.channel || !CHANNEL_ORDER.includes(nextSpec.channel) || enabled.has(nextSpec.channel))) {
      entry.channel = nextSpec.channel;
      entry.itemId = nextId;
    }
    return result;
  }

  function previewNext() {
    const entry = activeMain('previewNext', 'video');
    if (entry.channel !== 'vod') {
      throw pilotError('channel_mismatch', '仅点播频道支持预取下一项', { phase: 'previewNext' });
    }
    return entry.adapter.previewNext();
  }

  async function prefetchNext() {
    const entry = activeMain('prefetchNext', 'video');
    if (entry.channel !== 'vod') {
      throw pilotError('channel_mismatch', '仅点播频道支持预取下一项', { phase: 'prefetchNext' });
    }
    return entry.adapter.prefetchNext();
  }

  async function openSplit(extraElement, itemId) {
    const spec = resolveItem(itemId, true);
    if (!validateMediaElement(extraElement)) {
      throw pilotError('invalid_options', '缺少可用的副屏媒体元素', { phase: 'split' });
    }
    if (extraElement === element) {
      throw pilotError('split_same_element', '副屏不能复用主画面元素', { phase: 'split' });
    }
    await closeSplit();
    const token = ++splitRevision;
    const splitPlayer = createPilotPlayer({ ...options, element: extraElement });
    const entry = {
      token,
      itemId,
      element: extraElement,
      player: splitPlayer,
      status: 'loading',
      stopped: false,
      error: null,
      closePromise: null,
    };
    split = entry;
    try {
      await splitPlayer.play(itemId);
    } catch (error) {
      if (split === entry) {
        entry.stopped = true;
        entry.status = 'error';
        entry.error = safeError(error);
        split = null;
      }
      await splitPlayer.stop().catch(() => {});
      throw error;
    }
    if (split !== entry || entry.stopped || token !== splitRevision) {
      entry.stopped = true;
      await splitPlayer.stop().catch(() => {});
      return snapshot();
    }
    entry.status = 'playing';
    return snapshot();
  }

  return Object.freeze({
    play,
    stop,
    seek,
    snapshot,
    previewNext,
    prefetchNext,
    next,
    pause,
    resume,
    openSplit,
    closeSplit,
    unmount,
  });
}

const ITEM_LABELS = Object.freeze({
  audio: '原音频',
  video: '原视频',
  'live-1': '直播 1',
  'live-2': '直播 2',
  'vod-1': '点播 1',
  'vod-2': '点播 2',
  'music-1': '音乐 1',
  'music-2': '音乐 2',
  'radio-1': '电台 1',
  'radio-2': '电台 2',
});

const ERROR_LABELS = Object.freeze({
  channel_disabled: '频道未启用',
  channel_mismatch: '当前频道不支持该操作',
  invalid_item: '不支持的条目',
  invalid_options: '参数无效',
  not_playing: '当前没有播放',
  private_rejected: '私密内容不可用',
  rate_limited: '同时播放名额不足',
  split_live_only: '副屏仅支持直播',
  split_same_element: '副屏不能复用主画面',
  invalid_seek: '定位时间无效',
  not_seekable: '当前内容不支持定位',
});

const PREFETCH_LABELS = Object.freeze({
  aborted: '已取消',
  background: '页面在后台',
  busy: '已有预取进行中',
  channel_disabled: '点播频道未启用',
  disabled: '未启用',
  invalid_options: '参数无效',
  manifest_http_error: '清单请求失败',
  manifest_invalid: '清单无效',
  manifest_too_large: '清单过大',
  manifest_unreachable: '清单不可达',
  not_applicable: '当前没有下一项',
  offline: '当前离线',
  origin_not_allowed: '地址不在允许范围',
  rate_limited: '额度不足',
  redirect_not_allowed: '不允许重定向',
  save_data: '省流模式已开启',
  timeout: '超时',
  weak_network: '当前网络较弱',
});

function itemLabel(itemId) {
  return typeof itemId === 'string' && Object.prototype.hasOwnProperty.call(ITEM_LABELS, itemId)
    ? ITEM_LABELS[itemId]
    : '未知条目';
}

function errorLabel(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_LABELS, code)
    ? ERROR_LABELS[code]
    : '播放操作失败';
}

function prefetchLabel(reason) {
  return typeof reason === 'string' && Object.prototype.hasOwnProperty.call(PREFETCH_LABELS, reason)
    ? PREFETCH_LABELS[reason]
    : '未完成';
}

function elementFromDocument(options, doc) {
  if (validateMediaElement(options?.element)) return options.element;
  if (doc && typeof doc.querySelector === 'function') return doc.querySelector('video');
  return null;
}

function panelNode(doc, tag, attributes = {}, text = '') {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'className') node.className = value;
    else if (typeof node.setAttribute === 'function') node.setAttribute(name, value);
    else node[name] = value;
  }
  if (text) node.textContent = text;
  return node;
}

function applyStyle(node, styles) {
  if (!node) return;
  if (!node.style || typeof node.style !== 'object') node.style = {};
  Object.assign(node.style, styles);
}

function sanitizedState(snapshot) {
  const slot = (value) => ({
    status: typeof value?.status === 'string' ? value.status : 'idle',
    itemId: typeof value?.current?.id === 'string' ? value.current.id : null,
    index: typeof value?.index === 'number' ? value.index : -1,
    currentTime: safeNumber(value?.currentTime, 0),
  });
  return {
    enabledChannels: Array.isArray(snapshot?.enabledChannels) ? [...snapshot.enabledChannels] : [],
    channel: snapshot?.channel ?? null,
    itemId: snapshot?.itemId ?? null,
    status: snapshot?.status ?? 'idle',
    active: Boolean(snapshot?.active),
    video: slot(snapshot?.video),
    audio: slot(snapshot?.audio),
    split: snapshot?.split
      ? { channel: snapshot.split.channel, itemId: snapshot.split.itemId, status: snapshot.split.status }
      : null,
  };
}

function shortStatus(snapshot, override = null) {
  if (override) return override;
  if (!snapshot?.channel) return '未播放';
  const name = itemLabel(snapshot.itemId || snapshot.current?.id);
  if (snapshot.status === 'error') return `播放失败：${name}`;
  if (!snapshot.active) return `已停止：${name}`;
  if (snapshot.status === 'playing') return `播放中：${name}`;
  if (snapshot.status === 'paused') return `已暂停：${name}`;
  if (snapshot.status === 'buffering' || snapshot.status === 'loading') return `加载中：${name}`;
  return `已选择：${name}`;
}

export function mountChannelPilot(options = {}) {
  const doc = globalThis.document;
  const element = elementFromDocument(options, doc);
  if (!validateMediaElement(element)) {
    throw pilotError('invalid_options', '页面缺少可复用的 video 元素');
  }
  const controller = createChannelPilot({ ...options, element });
  if (!doc || typeof doc.createElement !== 'function') return controller;

  const initialSnapshot = controller.snapshot();
  const enabled = Array.isArray(initialSnapshot?.enabledChannels)
    ? initialSnapshot.enabledChannels
    : [];
  const root = panelNode(doc, 'section', {
    className: 'pilot-channel-panel',
    'data-direct-pilot': 'channels',
  });
  applyStyle(root, {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    maxWidth: '100%',
    boxSizing: 'border-box',
    padding: '12px',
  });

  const status = panelNode(doc, 'output', {
    className: 'pilot-status',
    'data-pilot-status': '1',
    'aria-live': 'polite',
  }, '未播放');
  applyStyle(status, { display: 'block', minHeight: '24px', fontWeight: '600' });
  root.appendChild(status);

  function createGroup(key, title) {
    const group = panelNode(doc, 'section', {
      className: 'pilot-group',
      'data-pilot-group': key,
      'aria-label': title,
    });
    applyStyle(group, { display: 'flex', flexDirection: 'column', gap: '6px' });
    const heading = panelNode(doc, 'strong', {}, title);
    const row = panelNode(doc, 'div', { className: 'pilot-actions' });
    applyStyle(row, { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' });
    group.appendChild(heading);
    group.appendChild(row);
    root.appendChild(group);
    return row;
  }

  function addButton(row, label, attributes, onClick) {
    const button = panelNode(doc, 'button', { type: 'button', ...attributes }, label);
    applyStyle(button, {
      minHeight: '44px',
      minWidth: '44px',
      padding: '8px 12px',
      touchAction: 'manipulation',
    });
    button.addEventListener('click', onClick);
    row.appendChild(button);
    return button;
  }

  let splitElement = null;
  let splitRow = null;
  const raw = panelNode(doc, 'pre', { className: 'pilot-raw-status', 'data-pilot-raw-status': '1' }, '{}');
  applyStyle(raw, { margin: '0', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px' });

  function syncSplitVisibility(snapshot) {
    if (!splitElement) return;
    const visible = Boolean(snapshot?.split);
    splitElement.hidden = !visible;
    if (visible) splitElement.removeAttribute('hidden');
    else splitElement.setAttribute('hidden', '');
  }

  function paint(override = null) {
    try {
      const snapshot = controller.snapshot();
      status.textContent = shortStatus(snapshot, override);
      raw.textContent = JSON.stringify(sanitizedState(snapshot), null, 2);
      syncSplitVisibility(snapshot);
    } catch {
      status.textContent = '状态暂不可用';
    }
  }

  async function run(action, ...args) {
    try {
      const result = await action(...args);
      paint();
      return result;
    } catch (error) {
      paint(`操作失败：${errorLabel(error?.code)}`);
      return null;
    }
  }

  const playRow = createGroup('play', '频道播放');
  const itemIds = ['video', 'audio'];
  for (const channel of enabled) itemIds.push(`${channel}-1`, `${channel}-2`);
  for (const itemId of itemIds) {
    addButton(playRow, `播放 ${itemLabel(itemId)}`, { 'data-pilot-play': itemId }, () => run(controller.play, itemId));
  }

  const controlRow = createGroup('control', '播放控制');
  addButton(controlRow, '停止', { 'data-pilot-stop': '1' }, () => run(controller.stop));
  const seekInput = panelNode(doc, 'input', {
    type: 'number',
    min: '0',
    step: '0.1',
    value: '0',
    'aria-label': '定位秒数',
  });
  applyStyle(seekInput, { minHeight: '44px', minWidth: '64px', width: '96px' });
  controlRow.appendChild(seekInput);
  addButton(controlRow, '定位', { 'data-pilot-seek': '1' }, () => run(controller.seek, Number(seekInput.value)));
  addButton(controlRow, '下一项', { 'data-pilot-next': '1' }, () => run(controller.next));
  addButton(controlRow, '暂停', { 'data-pilot-pause': '1' }, () => run(controller.pause));
  addButton(controlRow, '继续', { 'data-pilot-resume': '1' }, () => run(controller.resume));

  const prefetchRow = createGroup('prefetch', '点播预取');
  const previewResult = panelNode(doc, 'output', {
    'data-pilot-preview-result': '1',
    'aria-live': 'polite',
  }, '尚未查看');
  const prefetchResult = panelNode(doc, 'output', {
    'data-pilot-prefetch-result': '1',
    'aria-live': 'polite',
  }, '尚未预取');
  applyStyle(previewResult, { display: 'inline-block' });
  applyStyle(prefetchResult, { display: 'inline-block' });
  addButton(prefetchRow, '查看下一项', { 'data-pilot-preview': '1' }, async () => {
    const result = await run(controller.previewNext);
    if (status.textContent.startsWith('操作失败：')) {
      previewResult.textContent = `无法查看：${status.textContent.slice(5)}`;
    } else if (result?.id) {
      previewResult.textContent = `下一项：${itemLabel(result.id)}`;
    } else {
      previewResult.textContent = '当前没有下一项';
    }
  });
  addButton(prefetchRow, '预取下一项', { 'data-pilot-prefetch': '1' }, async () => {
    const result = await run(controller.prefetchNext);
    if (status.textContent.startsWith('操作失败：')) {
      prefetchResult.textContent = `预取未执行：${status.textContent.slice(5)}`;
    } else if (!result) {
      prefetchResult.textContent = '当前无需预取';
    } else if (result.ok === true) {
      prefetchResult.textContent = `预取完成（${safeNumber(result.bytes, 0)} 字节）`;
    } else {
      prefetchResult.textContent = `预取未完成：${prefetchLabel(result.reason)}`;
    }
  });
  prefetchRow.appendChild(previewResult);
  prefetchRow.appendChild(prefetchResult);

  if (enabled.includes('live')) {
    splitRow = createGroup('split', '直播副屏');
    function ensureSplitElement() {
      if (splitElement) return splitElement;
      splitElement = panelNode(doc, 'video', {
        className: 'pilot-split-media',
        'data-pilot-split-media': '1',
      });
      splitElement.muted = true;
      splitElement.playsInline = true;
      applyStyle(splitElement, {
        width: '100%',
        maxWidth: '320px',
        minHeight: '120px',
        background: '#000',
      });
      splitElement.hidden = true;
      splitElement.setAttribute('hidden', '');
      splitRow.appendChild(splitElement);
      return splitElement;
    }
    for (const itemId of ['live-1', 'live-2']) {
      addButton(splitRow, `副屏 ${itemLabel(itemId)}`, { 'data-pilot-split': itemId }, async () => {
        const target = ensureSplitElement();
        target.hidden = false;
        target.removeAttribute('hidden');
        await run(controller.openSplit, target, itemId);
      });
    }
    addButton(splitRow, '关闭副屏', { 'data-pilot-close-split': '1' }, () => run(controller.closeSplit));
  }

  const details = panelNode(doc, 'details', { 'data-pilot-raw': '1' });
  details.appendChild(panelNode(doc, 'summary', {}, '查看脱敏状态'));
  details.appendChild(raw);
  root.appendChild(details);

  const mountTarget = options.container && typeof options.container.appendChild === 'function'
    ? options.container
    : doc.body;
  if (mountTarget && typeof mountTarget.appendChild === 'function') mountTarget.appendChild(root);

  const panelMediaListeners = [];
  let panelUnmounted = false;
  let unmountPromise = null;

  function removePanel() {
    try {
      if (typeof root.remove === 'function') root.remove();
      else if (root.parentNode && typeof root.parentNode.removeChild === 'function') {
        root.parentNode.removeChild(root);
      }
    } catch {
      /* isolated cleanup */
    }
  }

  function unmount() {
    if (unmountPromise) return unmountPromise;
    panelUnmounted = true;
    for (const [type, listener] of panelMediaListeners) {
      try { element.removeEventListener(type, listener); } catch { /* isolated cleanup */ }
    }
    panelMediaListeners.length = 0;
    removePanel();
    const stopping = typeof controller.unmount === 'function'
      ? controller.unmount()
      : Promise.allSettled([
          typeof controller.closeSplit === 'function' ? controller.closeSplit() : undefined,
          typeof controller.stop === 'function' ? controller.stop() : undefined,
        ]);
    unmountPromise = Promise.resolve(stopping)
      .catch(() => undefined)
      .then(() => controller.snapshot());
    return unmountPromise;
  }

  for (const type of ['playing', 'pause', 'ended', 'error']) {
    if (typeof element.addEventListener === 'function' && typeof element.removeEventListener === 'function') {
      const listener = () => {
        if (!panelUnmounted) paint();
      };
      element.addEventListener(type, listener);
      panelMediaListeners.push([type, listener]);
    }
  }
  paint();
  return Object.freeze({ ...controller, unmount });
}
