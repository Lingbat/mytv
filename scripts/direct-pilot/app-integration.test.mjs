import assert from 'node:assert/strict';
import test from 'node:test';
import { mountAppPilot } from './app-integration.js';
import { liveFailureMessage } from './app-live.js';

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    this.bubbles = options.bubbles !== false;
    this.cancelable = options.cancelable !== false;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.immediateStopped = false;
    this.target = null;
    this.currentTarget = null;
    Object.assign(this, options);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
  stopImmediatePropagation() { this.propagationStopped = true; this.immediateStopped = true; }
}

class FakeTarget {
  constructor() { this._listeners = new Map(); }
  addEventListener(type, fn, options = {}) {
    const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push({ fn, capture });
  }
  removeEventListener(type, fn, options = {}) {
    const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const index = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  }
  listenerCount(type) { return (this._listeners.get(type) || []).length; }
  _dispatchLocal(event, phase) {
    const list = this._listeners.get(event.type);
    if (!list) return;
    for (const entry of [...list]) {
      if (event.immediateStopped) break;
      if (phase === 'capture' && !entry.capture) continue;
      if (phase === 'bubble' && entry.capture) continue;
      event.currentTarget = this;
      entry.fn.call(this, event);
    }
  }
}

class FakeMutationObserver {
  static instances = [];
  constructor(callback) {
    this.callback = callback;
    this.target = null;
    this.disconnected = false;
    FakeMutationObserver.instances.push(this);
  }
  observe(target) { this.target = target; }
  disconnect() {
    this.disconnected = true;
    const index = FakeMutationObserver.instances.indexOf(this);
    if (index >= 0) FakeMutationObserver.instances.splice(index, 1);
  }
}

function matchesSelector(node, selector) {
  if (!node || typeof node.getAttribute !== 'function') return false;
  const match = /^([a-zA-Z0-9_-]*)?(?:\.([a-zA-Z0-9_-]+))?(?:\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\])?$/.exec(selector.trim());
  if (!match) return false;
  const [, tag, cls, attr, value] = match;
  if (tag && node.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  if (cls) {
    const classes = (node.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    if (!classes.includes(cls)) return false;
  }
  if (attr) {
    if (!node.hasAttribute(attr)) return false;
    if (value !== undefined && node.getAttribute(attr) !== value) return false;
  }
  return Boolean(tag || cls || attr);
}

class FakeElement extends FakeTarget {
  constructor(ownerDocument, tagName) {
    super();
    this.ownerDocument = ownerDocument;
    this.tagName = String(tagName).toUpperCase();
    this._attrs = new Map();
    this.attributes = [];
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.paused = true;
    this._text = '';
    this.isContentEditable = false;
  }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get parentElement() { return this.parentNode instanceof FakeElement ? this.parentNode : null; }
  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.ownerDocument) return true;
      node = node.parentNode || null;
    }
    return false;
  }
  get textContent() {
    if (this.children.length) return this.children.map((child) => child.textContent).join('');
    return this._text;
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = String(value);
  }
  setAttribute(name, value) {
    const text = String(value);
    this._attrs.set(name, text);
    const existing = this.attributes.find((attr) => attr.name === name);
    if (existing) existing.value = text;
    else this.attributes.push({ name, value: text });
  }
  getAttribute(name) { return this._attrs.has(name) ? this._attrs.get(name) : null; }
  hasAttribute(name) { return this._attrs.has(name); }
  removeAttribute(name) {
    this._attrs.delete(name);
    this.attributes = this.attributes.filter((attr) => attr.name !== name);
  }
  getAttributeNames() { return [...this._attrs.keys()]; }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
    this.ownerDocument._notify();
  }
  appendChild(node) { this.append(node); return node; }
  prepend(...nodes) {
    for (const node of [...nodes].reverse()) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.unshift(node);
    }
    this.ownerDocument._notify();
  }
  insertBefore(node, reference) {
    if (!node) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    this.ownerDocument._notify();
    return node;
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
    this.ownerDocument._notify();
    return node;
  }
  replaceChild(newNode, oldNode) {
    const index = this.children.indexOf(oldNode);
    if (index < 0) return oldNode;
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    oldNode.parentNode = null;
    newNode.parentNode = this;
    this.children.splice(index, 1, newNode);
    this.ownerDocument._notify();
    return oldNode;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
    this.ownerDocument._notify();
  }
  replaceWith(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = parent;
    }
    this.parentNode = null;
    parent.children.splice(index, 1, ...nodes.filter(Boolean));
    this.ownerDocument._notify();
  }
  after(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    let index = parent.children.indexOf(this);
    if (index < 0) return;
    index += 1;
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = parent;
      parent.children.splice(index, 0, node);
      index += 1;
    }
    this.ownerDocument._notify();
  }
  before(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    let index = parent.children.indexOf(this);
    if (index < 0) return;
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = parent;
      parent.children.splice(index, 0, node);
      index += 1;
    }
    this.ownerDocument._notify();
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode || null;
    }
    return false;
  }
  closest(selector) {
    let current = this;
    while (current) {
      if (matchesSelector(current, selector)) return current;
      current = current.parentNode || null;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  dispatchEvent(event) {
    event.target = this;
    const path = [];
    let node = this;
    while (node) {
      path.push(node);
      node = node.parentNode || null;
    }
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const current = path[index];
      if (typeof current._dispatchLocal === 'function') current._dispatchLocal(event, 'capture');
      if (event.propagationStopped) return !event.defaultPrevented;
    }
    this._dispatchLocal(event, 'bubble');
    if (event.propagationStopped) return !event.defaultPrevented;
    for (let index = 1; index < path.length; index += 1) {
      const current = path[index];
      if (typeof current._dispatchLocal === 'function') current._dispatchLocal(event, 'bubble');
      if (event.propagationStopped) break;
    }
    return !event.defaultPrevented;
  }
  click() { this.dispatchEvent(new FakeEvent('click', { bubbles: true })); }
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  load() {}
  canPlayType() { return 'probably'; }
}

class FakeWindow extends FakeTarget {
  constructor(doc) {
    super();
    this.document = doc;
    this.navigator = { onLine: true };
    this.MutationObserver = FakeMutationObserver;
  }
  dispatchEvent(event) {
    event.target = this;
    this._dispatchLocal(event, 'capture');
    if (!event.propagationStopped) this._dispatchLocal(event, 'bubble');
    return !event.defaultPrevented;
  }
}

class FakeDocument extends FakeTarget {
  constructor() {
    super();
    this.body = new FakeElement(this, 'body');
    this.body.parentNode = this;
    this.defaultView = null;
    this.parentNode = null;
    this._notifyScheduled = false;
  }
  get isConnected() { return true; }
  createElement(tagName) { return new FakeElement(this, tagName); }
  getElementById(id) {
    const visit = (node) => {
      if (node.getAttribute && node.getAttribute('id') === id) return node;
      for (const child of node.children || []) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this.body);
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this.body);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  _notify() {
    if (this._notifyScheduled) return;
    this._notifyScheduled = true;
    queueMicrotask(() => {
      this._notifyScheduled = false;
      for (const observer of [...FakeMutationObserver.instances]) {
        if (!observer.disconnected && observer.target) {
          observer.callback([{ type: 'childList', target: observer.target }], observer);
        }
      }
    });
  }
}

const flush = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
};

function createEnvironment() {
  FakeMutationObserver.instances = [];
  const doc = new FakeDocument();
  const win = new FakeWindow(doc);
  doc.defaultView = win;
  doc.parentNode = win;
  return { doc, win };
}

function buildAdminPage(doc) {
  const main = doc.createElement('main');
  main.setAttribute('class', 'page admin-page');
  const head = doc.createElement('section');
  head.setAttribute('class', 'admin-head');
  const title = doc.createElement('h1');
  title.textContent = '管理后台';
  head.append(title);
  const layout = doc.createElement('div');
  layout.setAttribute('class', 'admin-layout');
  const nav = doc.createElement('nav');
  nav.setAttribute('class', 'admin-nav');
  const panel = doc.createElement('section');
  panel.setAttribute('id', 'admin-panel');
  panel.setAttribute('class', 'admin-content');
  layout.append(nav, panel);
  main.append(head, layout);
  doc.body.replaceChildren(main);
  return { main, head, layout, panel };
}

function buildLivePage(doc) {
  const main = doc.createElement('main');
  main.setAttribute('id', 'main-content');
  const list = doc.createElement('div');
  list.setAttribute('id', 'channel-list');
  const channelButton = doc.createElement('button');
  channelButton.setAttribute('data-action', 'play-channel');
  channelButton.setAttribute('data-channel-id', 'ch-1');
  channelButton.textContent = '合成频道';
  list.append(channelButton);
  const panel = doc.createElement('section');
  panel.setAttribute('id', 'player-panel');
  const now = doc.createElement('div');
  now.setAttribute('class', 'now-playing');
  const eyebrow = doc.createElement('p');
  eyebrow.setAttribute('id', 'now-playing-eyebrow');
  eyebrow.textContent = '等待播放';
  const title = doc.createElement('h2');
  title.setAttribute('id', 'now-playing-title');
  title.textContent = '选择一个频道开始观看';
  const meta = doc.createElement('p');
  meta.setAttribute('id', 'now-playing-meta');
  meta.textContent = '频道会从这里开始播放，线路失败时自动尝试下一条。';
  const line = doc.createElement('span');
  line.setAttribute('id', 'now-playing-line');
  line.textContent = '未开始';
  now.append(eyebrow, title, meta, line);
  const shell = doc.createElement('div');
  shell.setAttribute('class', 'video-shell');
  const video = doc.createElement('video');
  video.setAttribute('id', 'video-player');
  video.setAttribute('data-testid', 'video-player');
  video.setAttribute('controls', '');
  video.setAttribute('playsinline', '');
  video.setAttribute('preload', 'metadata');
  video.setAttribute('aria-label', '视频播放器');
  video.paused = true;
  const empty = doc.createElement('div');
  empty.setAttribute('id', 'player-empty');
  empty.hidden = false;
  shell.append(video, empty);
  const controls = doc.createElement('div');
  controls.setAttribute('class', 'player-controls');
  for (const [id, tag] of [['player-play', 'button'], ['player-mute', 'button'], ['player-volume', 'input'], ['player-fullscreen', 'button']]) {
    const element = doc.createElement(tag);
    element.setAttribute('id', id);
    controls.append(element);
  }
  const statusRow = doc.createElement('div');
  statusRow.setAttribute('id', 'player-status-row');
  statusRow.dataset.state = 'idle';
  const status = doc.createElement('p');
  status.setAttribute('id', 'player-status');
  status.textContent = '点击频道开始播放';
  statusRow.append(status);
  const hint = doc.createElement('p');
  hint.setAttribute('class', 'player-hint');
  hint.textContent = '视频经由同源代理播放。';
  panel.append(now, shell, controls, statusRow, hint);
  main.append(list, panel);
  doc.body.replaceChildren(main);
  return { main, list, channelButton, panel, now, eyebrow, title, meta, line, shell, video, empty, controls, statusRow, status, hint };
}

function buildForbiddenPage(doc) {
  const main = doc.createElement('main');
  main.setAttribute('id', 'main-content');
  doc.body.replaceChildren(main);
  return main;
}

test('both flags default off: no DOM changes, no observers, cleanup is a function', async () => {
  const { doc, win } = createEnvironment();
  buildLivePage(doc);
  const cleanup = mountAppPilot({});
  assert.equal(typeof cleanup, 'function');
  await flush();
  assert.equal(doc.getElementById('pilot-live-1'), null);
  assert.equal(doc.getElementById('pilot-matrix-open'), null);
  assert.equal(FakeMutationObserver.instances.length, 0);
  await cleanup();

  const cleanupExplicit = mountAppPilot({ adminMatrix: false, directLive: false, document: doc, window: win });
  await flush();
  assert.equal(doc.getElementById('pilot-live-1'), null);
  assert.equal(doc.getElementById('pilot-matrix-open'), null);
  await cleanupExplicit();
});

test('admin matrix is lazy, receives #admin-panel parent, and SPA route changes clean up listeners', async () => {
  const { doc, win } = createEnvironment();
  const page = buildAdminPage(doc);
  const calls = [];
  let loads = 0;
  const loadMatrixModule = async () => {
    loads += 1;
    return {
      mountAdminMatrix(root) {
        calls.push(['mount', root]);
        return () => { calls.push(['cleanup']); };
      },
    };
  };
  const cleanup = mountAppPilot({
    adminMatrix: true,
    directLive: false,
    loadMatrixModule,
    document: doc,
    window: win,
  });
  const button = doc.getElementById('pilot-matrix-open');
  assert.ok(button);
  assert.equal(loads, 0);
  assert.equal(doc.getElementById('pilot-live-1'), null);

  button.dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(loads, 1);
  assert.deepEqual(calls[0], ['mount', page.layout]);
  assert.equal(calls[0][1], page.panel.parentElement);

  button.dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(loads, 1);

  buildLivePage(doc);
  win.dispatchEvent(new FakeEvent('popstate'));
  await flush();
  assert.deepEqual(calls[1], ['cleanup']);
  assert.equal(doc.getElementById('pilot-matrix-open'), null);

  const second = buildAdminPage(doc);
  win.dispatchEvent(new FakeEvent('popstate'));
  await flush();
  const secondButton = doc.getElementById('pilot-matrix-open');
  assert.ok(secondButton);
  secondButton.dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(loads, 2);
  assert.equal(calls[2][1], second.layout);

  await cleanup();
  assert.equal(calls.filter((entry) => entry[0] === 'cleanup').length, 2);
  assert.equal(win.listenerCount('popstate'), 0);
  assert.equal(win.listenerCount('hashchange'), 0);
});

test('E1 module owns #pilot-matrix-open after mount without duplicate ids', async () => {
  const { doc, win } = createEnvironment();
  const admin = buildAdminPage(doc);
  let opens = 0;
  let cleanups = 0;
  const loadMatrixModule = async () => ({
    mountAdminMatrix(root) {
      const nav = root.querySelector('.admin-nav');
      const entry = doc.createElement('button');
      entry.setAttribute('id', 'pilot-matrix-open');
      entry.setAttribute('class', 'admin-tab pilot-matrix-entry');
      entry.addEventListener('click', () => { opens += 1; });
      nav.append(entry);
      return () => { cleanups += 1; entry.remove(); };
    },
  });
  const cleanup = mountAppPilot({ adminMatrix: true, loadMatrixModule, document: doc, window: win });
  const fallback = doc.getElementById('pilot-matrix-open');
  assert.ok(fallback);
  fallback.dispatchEvent(new FakeEvent('click'));
  await flush();
  const entries = doc.querySelectorAll('[id="pilot-matrix-open"]');
  const native = admin.layout.querySelector('.admin-nav').querySelector('[id="pilot-matrix-open"]');
  assert.equal(entries.length, 1);
  assert.equal(entries[0], native);
  assert.equal(opens, 1);
  assert.equal(fallback.isConnected, false);
  native.dispatchEvent(new FakeEvent('click'));
  assert.equal(opens, 2);
  await cleanup();
  assert.equal(cleanups, 1);
  assert.equal(doc.querySelectorAll('[id="pilot-matrix-open"]').length, 0);
});

test('admin entry stays absent for non-admin pages and late imports do not mount after navigation', async () => {
  const { doc, win } = createEnvironment();
  buildForbiddenPage(doc);
  const cleanupForbidden = mountAppPilot({
    adminMatrix: true,
    loadMatrixModule: async () => ({ mountAdminMatrix() { throw new Error('must not mount'); } }),
    document: doc,
    window: win,
  });
  await flush();
  assert.equal(doc.getElementById('pilot-matrix-open'), null);
  await cleanupForbidden();

  FakeMutationObserver.instances = [];
  const second = createEnvironment();
  buildAdminPage(second.doc);
  let resolveLoader;
  let mounted = 0;
  const cleanup = mountAppPilot({
    adminMatrix: true,
    loadMatrixModule: () => new Promise((resolve) => { resolveLoader = resolve; }),
    document: second.doc,
    window: second.win,
  });
  second.doc.getElementById('pilot-matrix-open').dispatchEvent(new FakeEvent('click'));
  buildLivePage(second.doc);
  second.win.dispatchEvent(new FakeEvent('popstate'));
  await flush();
  resolveLoader({ mountAdminMatrix() { mounted += 1; return () => {}; } });
  await flush();
  assert.equal(mounted, 0);
  await cleanup();
});

test('live pilot enters only on explicit click, isolates original controls/events, switches by stopping lease first, and restores on stop', async () => {
  const { doc, win } = createEnvironment();
  const page = buildLivePage(doc);
  let legacyClicks = 0;
  let legacyKeys = 0;
  let fallbackEvents = 0;
  page.list.addEventListener('click', (event) => {
    if (event.target && event.target.closest('button[data-action="play-channel"]')) legacyClicks += 1;
  });
  win.addEventListener('keydown', (event) => {
    if (event.key === 'q') legacyKeys += 1;
  });
  page.video.addEventListener('error', () => { fallbackEvents += 1; });

  const calls = [];
  const capturedOptions = [];
  let failNext = null;
  const createPlayer = (options) => {
    capturedOptions.push(options);
    return {
      play(itemId) {
        calls.push(['play', itemId]);
        if (failNext) {
          const error = failNext;
          failNext = null;
          return Promise.reject(error);
        }
        return Promise.resolve();
      },
      stop() {
        calls.push(['stop']);
        return Promise.resolve({ released: true });
      },
      seek() {},
    };
  };
  const cleanup = mountAppPilot({
    adminMatrix: false,
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer,
    document: doc,
    window: win,
  });
  await flush();
  for (const id of ['pilot-live-1', 'pilot-live-2', 'pilot-stop', 'pilot-retry', 'pilot-status']) {
    assert.ok(doc.getElementById(id), id);
  }
  assert.equal(capturedOptions.length, 0);
  assert.equal(doc.getElementById('video-player'), page.video);
  assert.equal(doc.getElementById('player-play').disabled, false);
  assert.equal(doc.getElementById('pilot-matrix-open'), null);

  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(capturedOptions.length, 1);
  const options = capturedOptions[0];
  const clone = options.element;
  assert.notEqual(clone, page.video);
  assert.equal(clone.tagName, 'VIDEO');
  assert.equal(clone.getAttribute('id'), 'video-player');
  assert.equal(clone.getAttribute('data-testid'), 'video-player');
  assert.equal(clone.getAttribute('controls'), '');
  assert.equal(doc.getElementById('video-player'), clone);
  assert.equal(page.video.isConnected, false);
  assert.equal(clone.isConnected, true);
  assert.equal(doc.getElementById('player-play').disabled, true);
  assert.equal(doc.getElementById('player-mute').disabled, true);
  assert.equal(doc.getElementById('player-volume').disabled, true);
  assert.equal(doc.getElementById('player-fullscreen').disabled, true);
  assert.equal(doc.getElementById('player-empty').hidden, true);
  assert.deepEqual(options.enabledChannels, ['live']);
  assert.equal(options.csrf, 'csrf-token');
  assert.equal(options.mediaOrigin, 'https://media.example');
  assert.equal(typeof options.Hls, 'function');
  assert.equal(typeof options.onFailure, 'function');
  assert.deepEqual(calls, [['stop'], ['play', 'live-1']]);
  assert.match(doc.getElementById('pilot-status').textContent, /直连播放中：直播 1/);

  page.channelButton.dispatchEvent(new FakeEvent('click', { bubbles: true }));
  doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'q', bubbles: true }));
  clone.dispatchEvent(new FakeEvent('error'));
  assert.equal(legacyClicks, 0);
  assert.equal(legacyKeys, 0);
  assert.equal(fallbackEvents, 0);
  assert.match(doc.getElementById('pilot-status').textContent, /请先点击“停止直连”/);

  calls.length = 0;
  doc.getElementById('pilot-live-2').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.deepEqual(calls, [['stop'], ['play', 'live-2']]);
  assert.match(doc.getElementById('pilot-status').textContent, /直连播放中：直播 2/);

  calls.length = 0;
  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.deepEqual(calls, [['stop']]);
  assert.equal(doc.getElementById('video-player'), page.video);
  assert.equal(page.video.isConnected, true);
  assert.equal(clone.isConnected, false);
  assert.equal(doc.getElementById('player-play').disabled, false);
  assert.equal(doc.getElementById('player-empty').hidden, false);
  assert.match(doc.getElementById('pilot-status').textContent, /已停止直连试点/);
  await cleanup();
  assert.equal(win.listenerCount('offline'), 0);
  assert.equal(win.listenerCount('online'), 0);
});

test('live failures keep strict isolation, offer manual retry, and wire async renew/expiry prompts without auto proxy or replay', async () => {
  const { doc, win } = createEnvironment();
  const page = buildLivePage(doc);
  const calls = [];
  const capturedOptions = [];
  let failNext = null;
  const createPlayer = (options) => {
    capturedOptions.push(options);
    return {
      play(itemId) {
        calls.push(['play', itemId]);
        if (failNext) {
          const error = failNext;
          failNext = null;
          return Promise.reject(error);
        }
        return Promise.resolve();
      },
      stop() {
        calls.push(['stop']);
        return Promise.resolve({ released: true });
      },
      seek() {},
    };
  };
  const cleanup = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer,
    document: doc,
    window: win,
  });
  await flush();

  failNext = Object.assign(new Error('conflict'), { code: 'lease_conflict', phase: 'plan' });
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  const status = doc.getElementById('pilot-status');
  assert.match(status.textContent, /直连播放失败/);
  assert.match(status.textContent, /手动重播/);
  assert.match(status.textContent, /不会自动回退代理/);
  assert.equal(doc.getElementById('player-play').disabled, true);
  assert.notEqual(doc.getElementById('video-player'), page.video);

  calls.length = 0;
  doc.getElementById('pilot-retry').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.deepEqual(calls, [['stop'], ['play', 'live-1']]);
  assert.match(status.textContent, /直连播放中：直播 1/);

  const options = capturedOptions[capturedOptions.length - 1];
  calls.length = 0;
  options.onFailure({ code: 'renew_failed', phase: 'renew' });
  assert.match(status.textContent, /续租失败/);
  assert.match(status.textContent, /手动重播/);
  assert.match(status.textContent, /不会自动回退代理/);
  assert.deepEqual(calls, []);

  calls.length = 0;
  doc.getElementById('pilot-retry').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.ok(calls.some(([name, id]) => name === 'play' && id === 'live-1'));
  assert.match(status.textContent, /直连播放中：直播 1/);

  options.onFailure({ code: 'lease_expired', phase: 'lease' });
  assert.match(status.textContent, /到期/);
  assert.match(status.textContent, /手动重播/);
  calls.length = 0;
  doc.getElementById('pilot-retry').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.ok(calls.some(([name, id]) => name === 'play' && id === 'live-1'));
  assert.match(status.textContent, /直连播放中：直播 1/);

  calls.length = 0;
  win.dispatchEvent(new FakeEvent('offline'));
  await flush();
  assert.deepEqual(calls, [['stop']]);
  assert.match(status.textContent, /离线/);
  assert.match(status.textContent, /手动重播/);
  win.dispatchEvent(new FakeEvent('online'));
  await flush();
  assert.deepEqual(calls, [['stop']]);
  assert.match(status.textContent, /网络已恢复/);
  assert.match(status.textContent, /手动重播/);

  doc.getElementById('pilot-retry').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.deepEqual(calls, [['stop'], ['stop'], ['play', 'live-1']]);
  assert.match(status.textContent, /直连播放中：直播 1/);

  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  const stoppedText = status.textContent;
  options.onFailure({ code: 'renew_failed', phase: 'renew' });
  assert.equal(status.textContent, stoppedText);

  buildAdminPage(doc);
  win.dispatchEvent(new FakeEvent('popstate'));
  await flush();
  await cleanup();
});

test('SPA unmount and outer cleanup stop the active lease and ignore late callbacks', async () => {
  const { doc, win } = createEnvironment();
  const page = buildLivePage(doc);
  const calls = [];
  const capturedOptions = [];
  const createPlayer = (options) => {
    capturedOptions.push(options);
    return {
      play(itemId) { calls.push(['play', itemId]); return Promise.resolve(); },
      stop() { calls.push(['stop']); return Promise.resolve({ released: true }); },
      seek() {},
    };
  };
  const cleanup = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer,
    document: doc,
    window: win,
  });
  await flush();
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(doc.getElementById('video-player').tagName, 'VIDEO');

  buildAdminPage(doc);
  win.dispatchEvent(new FakeEvent('popstate'));
  await flush();
  assert.ok(calls.some(([name]) => name === 'stop'));
  assert.equal(doc.getElementById('pilot-live-1'), null);
  assert.equal(typeof capturedOptions[0].onFailure, 'function');
  capturedOptions[0].onFailure({ code: 'lease_expired', phase: 'lease' });
  await cleanup();

  const fresh = createEnvironment();
  const freshPage = buildLivePage(fresh.doc);
  const restoreCalls = [];
  const cleanup2 = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer: () => ({
      play(itemId) { restoreCalls.push(['play', itemId]); return Promise.resolve(); },
      stop() { restoreCalls.push(['stop']); return Promise.resolve({ released: true }); },
      seek() {},
    }),
    document: fresh.doc,
    window: fresh.win,
  });
  await flush();
  fresh.doc.getElementById('pilot-live-2').dispatchEvent(new FakeEvent('click'));
  await flush();
  const activeClone = fresh.doc.getElementById('video-player');
  assert.notEqual(activeClone, freshPage.video);
  assert.equal(fresh.doc.getElementById('player-play').disabled, true);
  assert.equal(fresh.doc.getElementById('player-empty').hidden, true);
  await cleanup2();
  assert.ok(restoreCalls.some(([name]) => name === 'stop'));
  assert.equal(fresh.doc.getElementById('pilot-live-1'), null);
  assert.equal(fresh.doc.getElementById('pilot-status'), null);
  assert.equal(fresh.doc.getElementById('player-play').disabled, false);
  assert.equal(fresh.doc.getElementById('player-empty').hidden, false);
  assert.equal(fresh.doc.getElementById('video-player'), freshPage.video);
  assert.equal(freshPage.video.isConnected, true);
});

test('live entry refuses an original player with a live source and enters after it is cleared', async () => {
  const { doc, win } = createEnvironment();
  const page = buildLivePage(doc);
  const capturedOptions = [];
  const calls = [];
  const cleanup = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer(options) {
      capturedOptions.push(options);
      return {
        play(itemId) { calls.push(['play', itemId]); return Promise.resolve(); },
        stop() { calls.push(['stop']); return Promise.resolve({ released: true }); },
        seek() {},
      };
    },
    document: doc,
    window: win,
  });
  await flush();
  const status = doc.getElementById('pilot-status');

  page.video.currentSrc = 'blob:https://media.example/legacy-hls';
  page.video.src = 'blob:https://media.example/legacy-hls';
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(capturedOptions.length, 0);
  assert.equal(doc.getElementById('video-player'), page.video);
  assert.equal(page.video.isConnected, true);
  assert.equal(doc.getElementById('player-play').disabled, false);
  assert.match(status.textContent, /先结束原播放/);

  page.video.currentSrc = '';
  page.video.src = '';
  page.video.removeAttribute('src');
  page.video.srcObject = { id: 'legacy-stream' };
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(capturedOptions.length, 0);
  assert.equal(doc.getElementById('video-player'), page.video);
  assert.match(status.textContent, /先结束原播放/);

  page.video.srcObject = null;
  page.video.paused = false;
  page.video.readyState = 2;
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(capturedOptions.length, 0);
  assert.equal(doc.getElementById('video-player'), page.video);
  assert.match(status.textContent, /先结束原播放/);

  page.video.paused = true;
  page.video.readyState = 0;
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(capturedOptions.length, 1);
  assert.notEqual(doc.getElementById('video-player'), page.video);
  assert.equal(doc.getElementById('player-play').disabled, true);
  assert.deepEqual(calls, [['stop'], ['play', 'live-1']]);
  assert.match(status.textContent, /直连播放中：直播 1/);
  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(doc.getElementById('video-player'), page.video);
  await cleanup();
});

test('stop reports released only when reportRelease resolves released true', async () => {
  const { doc, win } = createEnvironment();
  buildLivePage(doc);
  const stopOptions = [];
  let stopResult = { released: false };
  const cleanup = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer: () => ({
      play() { return Promise.resolve(); },
      stop(options) {
        stopOptions.push(options);
        if (stopResult instanceof Error) return Promise.reject(stopResult);
        return Promise.resolve(stopResult);
      },
      seek() {},
    }),
    document: doc,
    window: win,
  });
  await flush();
  const status = doc.getElementById('pilot-status');

  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.deepEqual(stopOptions.at(-1), { reportRelease: true });
  assert.match(status.textContent, /本地停止/);
  assert.match(status.textContent, /服务端未确认/);
  assert.match(status.textContent, /待到期/);
  assert.doesNotMatch(status.textContent, /已释放/);

  stopResult = undefined;
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.match(status.textContent, /服务端未确认/);
  assert.doesNotMatch(status.textContent, /已释放/);

  stopResult = new Error('stop rejected');
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.match(status.textContent, /服务端未确认/);
  assert.doesNotMatch(status.textContent, /已释放/);

  stopResult = { released: true };
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.match(status.textContent, /已停止直连试点/);
  assert.match(status.textContent, /已释放租约/);
  await cleanup();
});

test('removing pilot controls from the same panel restores the original video and controls', async () => {
  const { doc, win } = createEnvironment();
  const page = buildLivePage(doc);
  let stops = 0;
  const cleanup = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer: () => ({
      play() { return Promise.resolve(); },
      stop() { stops += 1; return Promise.resolve({ released: true }); },
      seek() {},
    }),
    document: doc,
    window: win,
  });
  await flush();
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.notEqual(doc.getElementById('video-player'), page.video);
  assert.equal(doc.getElementById('player-play').disabled, true);
  const stopsBeforeRemoval = stops;

  doc.getElementById('pilot-live-controls').remove();
  await flush();
  win.dispatchEvent(new FakeEvent('popstate'));
  await flush();
  assert.equal(stops, stopsBeforeRemoval + 1);
  assert.equal(doc.getElementById('video-player'), page.video);
  assert.equal(doc.getElementById('player-play').disabled, false);
  assert.equal(doc.getElementById('player-empty').hidden, false);
  assert.ok(doc.getElementById('pilot-live-1'));
  assert.ok(doc.getElementById('pilot-status'));
  assert.match(doc.getElementById('pilot-status').textContent, /直连试点未开始/);
  await cleanup();
});

test('pagehide clears pilot state and buttons and pageshow recreates idle controls without replay', async () => {
  const { doc, win } = createEnvironment();
  const page = buildLivePage(doc);
  const calls = [];
  const cleanup = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer: () => ({
      play(itemId) { calls.push(['play', itemId]); return Promise.resolve(); },
      stop() { calls.push(['stop']); return Promise.resolve({ released: true }); },
      seek() {},
    }),
    document: doc,
    window: win,
  });
  await flush();
  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.notEqual(doc.getElementById('video-player'), page.video);
  assert.equal(doc.getElementById('player-play').disabled, true);

  win.dispatchEvent(new FakeEvent('pagehide'));
  await flush();
  assert.ok(calls.some(([name]) => name === 'stop'));
  assert.equal(doc.getElementById('pilot-live-controls'), null);
  assert.equal(doc.getElementById('pilot-live-1'), null);
  assert.equal(doc.getElementById('pilot-status'), null);
  assert.equal(doc.getElementById('video-player'), page.video);
  assert.equal(doc.getElementById('player-play').disabled, false);
  assert.equal(doc.getElementById('player-empty').hidden, false);
  assert.equal(page.title.textContent, '选择一个频道开始观看');
  assert.equal(page.eyebrow.textContent, '等待播放');
  assert.equal(page.statusRow.dataset.state, 'idle');
  assert.equal(page.statusRow.hidden, false);
  assert.equal(page.status.textContent, '点击频道开始播放');
  assert.equal(page.controls.hidden, false);
  assert.equal(page.hint.hidden, false);

  const playsBeforeShow = calls.filter(([name]) => name === 'play').length;
  win.dispatchEvent(new FakeEvent('pageshow'));
  await flush();
  assert.ok(doc.getElementById('pilot-live-1'));
  assert.ok(doc.getElementById('pilot-status'));
  assert.match(doc.getElementById('pilot-status').textContent, /直连试点未开始/);
  assert.equal(calls.filter(([name]) => name === 'play').length, playsBeforeShow);
  assert.equal(doc.getElementById('video-player'), page.video);
  await cleanup();
});

test('direct live syncs now-playing/status UI, hides conflicting controls and hint, wraps buttons, and restores exactly on stop or leave', async () => {
  const { doc, win } = createEnvironment();
  const page = buildLivePage(doc);
  const capturedOptions = [];
  const cleanup = mountAppPilot({
    directLive: true,
    mediaOrigin: 'https://media.example',
    csrf: 'csrf-token',
    Hls: function Hls() {},
    createPlayer(options) {
      capturedOptions.push(options);
      return {
        play() { return Promise.resolve(); },
        stop() { return Promise.resolve({ released: true }); },
        seek() {},
      };
    },
    document: doc,
    window: win,
  });
  await flush();
  const controlsBox = doc.getElementById('pilot-live-controls');
  const actionsRow = doc.querySelector('.pilot-live-actions');
  assert.ok(controlsBox);
  assert.ok(actionsRow);
  assert.match(controlsBox.getAttribute('style') || '', /gap:\s*8px/);
  assert.match(actionsRow.getAttribute('style') || '', /flex-wrap:\s*wrap/);
  assert.match(actionsRow.getAttribute('style') || '', /gap:\s*8px/);
  assert.match(doc.getElementById('pilot-live-1').getAttribute('style') || '', /white-space:\s*nowrap/);

  assert.equal(page.eyebrow.textContent, '等待播放');
  assert.equal(page.title.textContent, '选择一个频道开始观看');
  assert.equal(page.meta.textContent, '频道会从这里开始播放，线路失败时自动尝试下一条。');
  assert.equal(page.line.textContent, '未开始');
  assert.equal(page.statusRow.dataset.state, 'idle');
  assert.equal(page.statusRow.hidden, false);
  assert.equal(page.status.textContent, '点击频道开始播放');
  assert.equal(page.controls.hidden, false);
  assert.equal(page.hint.hidden, false);

  doc.getElementById('pilot-live-1').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(page.eyebrow.textContent, '直连播放中');
  assert.equal(page.title.textContent, '直连直播 1');
  assert.equal(page.meta.textContent, '合成直播 · 本地验证');
  assert.equal(page.line.textContent, '直连');
  assert.equal(page.statusRow.hidden, true);
  assert.equal(page.statusRow.dataset.state, 'idle');
  assert.equal(page.status.textContent, '点击频道开始播放');
  assert.match(doc.getElementById('pilot-status').textContent, /直连播放中：直播 1/);
  assert.equal(page.controls.hidden, true);
  assert.equal(page.hint.hidden, true);

  capturedOptions.at(-1).onFailure({ code: 'renew_failed', phase: 'renew' });
  assert.equal(page.eyebrow.textContent, '直连失败');
  assert.match(page.title.textContent, /直连直播 1/);
  assert.match(page.title.textContent, /直连失败/);
  assert.equal(page.meta.textContent, '合成直播 · 本地验证');
  assert.equal(page.line.textContent, '失败');
  assert.equal(page.statusRow.hidden, true);
  assert.equal(page.statusRow.dataset.state, 'idle');
  assert.equal(page.status.textContent, '点击频道开始播放');
  assert.match(doc.getElementById('pilot-status').textContent, /续租失败/);
  assert.equal(page.controls.hidden, true);
  assert.equal(page.hint.hidden, true);

  doc.getElementById('pilot-retry').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(page.eyebrow.textContent, '直连播放中');
  assert.equal(page.title.textContent, '直连直播 1');
  assert.equal(page.meta.textContent, '合成直播 · 本地验证');
  assert.equal(page.statusRow.hidden, true);
  assert.equal(page.statusRow.dataset.state, 'idle');

  doc.getElementById('pilot-stop').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(page.eyebrow.textContent, '等待播放');
  assert.equal(page.title.textContent, '选择一个频道开始观看');
  assert.equal(page.meta.textContent, '频道会从这里开始播放，线路失败时自动尝试下一条。');
  assert.equal(page.line.textContent, '未开始');
  assert.equal(page.statusRow.dataset.state, 'idle');
  assert.equal(page.statusRow.hidden, false);
  assert.equal(page.status.textContent, '点击频道开始播放');
  assert.equal(page.controls.hidden, false);
  assert.equal(page.hint.hidden, false);
  assert.equal(doc.getElementById('player-play').disabled, false);

  doc.getElementById('pilot-live-2').dispatchEvent(new FakeEvent('click'));
  await flush();
  assert.equal(page.title.textContent, '直连直播 2');
  assert.equal(page.line.textContent, '直连');
  await cleanup();
  assert.equal(page.eyebrow.textContent, '等待播放');
  assert.equal(page.title.textContent, '选择一个频道开始观看');
  assert.equal(page.meta.textContent, '频道会从这里开始播放，线路失败时自动尝试下一条。');
  assert.equal(page.line.textContent, '未开始');
  assert.equal(page.statusRow.dataset.state, 'idle');
  assert.equal(page.statusRow.hidden, false);
  assert.equal(page.status.textContent, '点击频道开始播放');
  assert.equal(page.controls.hidden, false);
  assert.equal(page.hint.hidden, false);
  assert.equal(doc.getElementById('pilot-live-1'), null);
});

test('failure messages cover initial, renew, expiry and never leak raw text', () => {
  assert.equal(liveFailureMessage({ code: 'cancelled' }), '');
  assert.match(liveFailureMessage({ code: 'renew_failed', phase: 'renew' }, { afterStart: true }), /续租失败.*手动重播/);
  assert.match(liveFailureMessage({ code: 'lease_expired', phase: 'lease' }, { afterStart: true }), /到期.*手动重播/);
  assert.match(liveFailureMessage({ code: 'media_unreachable', phase: 'media' }), /媒体直连中断.*不会自动回退代理/);
});
