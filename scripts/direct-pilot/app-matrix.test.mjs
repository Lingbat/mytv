import test from 'node:test';
import assert from 'node:assert/strict';
import { mountAdminMatrix } from './app-matrix.js';

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = true;
    this.cancelable = true;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = null;
    this.currentTarget = null;
    this.key = '';
    this.shiftKey = false;
    Object.assign(this, init);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); this.parentNode = null; }
}

function matchesSingle(el, selector) {
  const tokens = selector.match(/([a-zA-Z0-9_-]+|#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g) || [];
  if (!tokens.length) return false;
  for (const token of tokens) {
    if (token.startsWith('#')) { if (el.id !== token.slice(1)) return false; continue; }
    if (token.startsWith('.')) { if (!el.className.split(/\s+/).includes(token.slice(1))) return false; continue; }
    if (token.startsWith('[')) {
      const match = token.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!match) return false;
      if (match[2] === undefined) { if (!el.hasAttribute(match[1])) return false; }
      else if (el.getAttribute(match[1]) !== match[2]) return false;
      continue;
    }
    if (el.tagName !== token.toUpperCase()) return false;
  }
  return true;
}

function matchesSelector(el, selector) {
  return selector.split(',').some((part) => {
    const compounds = part.trim().split(/\s+/);
    if (!matchesSingle(el, compounds[compounds.length - 1])) return false;
    let ancestor = el.parentNode;
    for (let index = compounds.length - 2; index >= 0; index -= 1) {
      while (ancestor && ancestor.nodeType === 1 && !matchesSingle(ancestor, compounds[index])) ancestor = ancestor.parentNode;
      if (!ancestor || ancestor.nodeType !== 1) return false;
      ancestor = ancestor.parentNode;
    }
    return true;
  });
}

class FakeElement {
  constructor(doc, tag) {
    this.nodeType = 1;
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._value = '';
  }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(value) { if (value) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(value) { if (value) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get firstChild() { return this.childNodes[0] || null; }
  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.ownerDocument || node === this.ownerDocument.documentElement) return true;
      node = node.parentNode;
    }
    return false;
  }
  get open() { return this.hasAttribute('open'); }
  set open(value) { if (value) this.setAttribute('open', ''); else this.removeAttribute('open'); }
  get value() { return this._value || this.getAttribute('value') || ''; }
  set value(value) { this._value = String(value); }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (value !== '' && value !== null && value !== undefined) this.appendChild(new FakeText(value));
  }
  setAttribute(name, value) {
    this.attrs.set(String(name), String(value));
  }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  removeAttribute(name) {
    this.attrs.delete(name);
  }
  hasAttribute(name) { return this.attrs.has(name); }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) { this.childNodes.splice(index, 1); child.parentNode = null; }
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  removeEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    let node = this;
    while (node) {
      event.currentTarget = node;
      const list = (node.listeners && node.listeners.get(event.type) ? node.listeners.get(event.type) : []).slice();
      for (const handler of list) {
        handler.call(node, event);
        if (event.propagationStopped) break;
      }
      if (!event.bubbles || event.propagationStopped) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }
  click() { this.dispatchEvent(new FakeEvent('click')); }
  focus() { this.ownerDocument.activeElement = this; }
  showModal() { if (this.open) throw new Error('already open'); this.setAttribute('open', ''); }
  close() {
    if (!this.open) return;
    this.removeAttribute('open');
    this.dispatchEvent(new FakeEvent('close', { bubbles: false }));
  }
  querySelectorAll(selector) {
    const result = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement(this, 'html');
    this.head = new FakeElement(this, 'head');
    this.body = new FakeElement(this, 'body');
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.documentElement.parentNode = this;
    this.head.parentNode = this.documentElement;
    this.body.parentNode = this.documentElement;
    this.activeElement = this.body;
    this.defaultView = null;
  }
  createElement(tag) { return new FakeElement(this, tag); }
  createTextNode(text) { return new FakeText(text); }
}

function createAdminRoot(doc) {
  const page = doc.createElement('div');
  page.className = 'admin-page';
  doc.body.appendChild(page);
  const layout = doc.createElement('div');
  layout.className = 'admin-layout';
  page.appendChild(layout);
  const nav = doc.createElement('nav');
  nav.className = 'admin-nav';
  layout.appendChild(nav);
  const panel = doc.createElement('section');
  panel.setAttribute('id', 'admin-panel');
  layout.appendChild(panel);
  return layout;
}

function row(key, overrides = {}) {
  return {
    row_key: key,
    key_parts: { source_version: 'unregistered', content_entry: 'live', device_family: 'desktop-chrome', playback_engine: 'mse-script-hls' },
    source_id: 'pilot-r1',
    source_label: '本地 v2 pilot 隔离链路',
    terminal_id: 'desktop-mse',
    terminal_label: '桌面 Chrome · MSE/脚本 HLS',
    status: 'unknown',
    stored_status: 'unknown',
    reason_code: 'not_tested',
    reason: '该组合尚无可用采样，无法判断。',
    freshness: 'none',
    actions: [],
    samples: null,
    observed_at: null,
    expires_at: null,
    evidence: [],
    legacy: { status: 'unknown', sampled: false, note: '旧路径无真实采样记录；静态基线不计样本。' },
    ...overrides,
  };
}

function makePayload(overrides = {}) {
  const sources = [
    { id: 'pilot-r1', label: '本地 v2 pilot 隔离链路', source_version: 'pilot/r1', content_entry: 'live' },
    { id: 'live-public', label: '公开预登记直播', source_version: 'unregistered', content_entry: 'live' },
  ];
  const terminals = [
    { id: 'desktop-mse', label: '桌面 Chrome · MSE/脚本 HLS', device_family: 'desktop-chrome', playback_engine: 'mse-script-hls' },
    { id: 'desktop-htmlmedia', label: '桌面 Chrome · HTMLMedia 音频', device_family: 'desktop-chrome', playback_engine: 'html-media' },
  ];
  const rows = [
    row('pilot-r1|live|desktop-chrome|mse-script-hls', {
      status: 'unknown', stored_status: 'passed', reason_code: 'evidence_expired',
      reason: '证据已超过本地示范有效期，当前按未知处理。', freshness: 'expired',
      samples: { fixed: 6, recorded: 5, passed: 5, blocked: 0, failed: 0, exited: 0, unrecorded: 1 },
      observed_at: '2026-12-30T00:00:00Z', expires_at: '2026-12-31T00:00:00Z',
      evidence: [{
        id: 'real_chain.round3', document: 'REAL_CHAIN.md', observed_at: '2026-12-30T00:00:00Z',
        expires_at: '2026-12-31T00:00:00Z', expired: true, time_state: 'expired', time_precision: 'date',
        status: 'partial', reason_code: 'partial_coverage',
        samples: { fixed: 6, recorded: 5, passed: 5, blocked: 0, failed: 0, exited: 0, unrecorded: 1 },
        detail: '固定 6 个样本；未覆盖 1。',
      }],
    }),
    row('pilot-r1|live|desktop-chrome|html-media', {
      terminal_id: 'desktop-htmlmedia', terminal_label: '桌面 Chrome · HTMLMedia 音频',
      key_parts: { source_version: 'pilot/r1', content_entry: 'live', device_family: 'desktop-chrome', playback_engine: 'html-media' },
      status: 'passed', stored_status: 'passed', reason_code: 'all_samples_passed', reason: '固定 2 个样本全部通过。',
      freshness: 'fresh', samples: { fixed: 2, recorded: 2, passed: 2, blocked: 0, failed: 0, exited: 0, unrecorded: 0 },
      observed_at: '2026-12-29T17:33:38Z', expires_at: '2026-12-30T17:33:38Z',
      evidence: [{ document: 'REAL_AUDIO.md', observed_at: '2026-12-29T17:33:38Z', expires_at: '2026-12-30T17:33:38Z', time_state: 'valid', time_precision: 'timestamp', status: 'passed', samples: { fixed: 2, recorded: 2, passed: 2 } }],
    }),
    row('live-public|live|desktop-chrome|mse-script-hls', {
      source_id: 'live-public', source_label: '公开预登记直播',
    }),
    row('live-public|live|desktop-chrome|html-media', {
      source_id: 'live-public', source_label: '公开预登记直播',
      terminal_id: 'desktop-htmlmedia', terminal_label: '桌面 Chrome · HTMLMedia 音频',
      status: 'blocked', stored_status: 'blocked', reason_code: 'policy_blocked', reason: '来源策略阻断。',
      freshness: 'fresh', samples: { fixed: 5, recorded: 5, passed: 0, blocked: 5, failed: 0, exited: 0, unrecorded: 0 },
      observed_at: '2026-12-30T04:00:00Z', expires_at: '2026-12-31T04:00:00Z',
      evidence: [{ document: 'REAL_LIVE.md', observed_at: '2026-12-30T04:00:00Z', expires_at: '2026-12-31T04:00:00Z', time_state: 'valid', time_precision: 'timestamp', status: 'blocked', samples: { fixed: 5, recorded: 5, blocked: 5 } }],
    }),
  ];
  return {
    view: 'admin', generated_at: '2026-12-30T04:00:00Z', key_dimensions: ['source_version', 'content_entry', 'device_family', 'playback_engine'],
    fixed_denominator: 4,
    policy: { ttl_hours: 24, local_demo_only: true, expired_effect: 'unknown', unknown_time_effect: 'unknown', future_time_effect: 'unknown', date_only_semantics: 'utc_start_of_day' },
    sources, terminals,
    summary: {
      fixed_denominator: 4,
      status_counts: { passed: 1, partial: 0, blocked: 1, failed: 0, unknown: 2 },
      direct: { sample_covered: 2, sample_coverage_pct: 50, passed: 1, passed_pct: 25, partial: 0, blocked: 1, failed: 0, unknown: 2, unknown_pct: 50, conclusion_known: 2 },
      legacy: { denominator: 4, sampled: 0, unknown: 4, coverage_pct: 0, unknown_pct: 100 },
    },
    filter: { source: 'all', terminal: 'all', visible_count: 4 },
    rows,
    load_errors: [],
    notes: ['筛选不改变固定总分母。', '证据超过本地 TTL 后自动降级为未知，仅用于本地隔离示范。'],
    ...overrides,
  };
}

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return data; } };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function mount(root, fetchImpl) {
  const calls = [];
  const wrapped = async (url, init) => { calls.push({ url, init }); return fetchImpl(url, init); };
  const cleanup = mountAdminMatrix(root, { fetchImpl: wrapped });
  return { cleanup, calls };
}

function dialogOf(root) { return root.querySelector('#pilot-matrix-dialog'); }
function rowsOf(root) { return dialogOf(root).querySelectorAll('#pilot-matrix-rows tr'); }

test('mounts an admin entry and native dialog without changing the panel, and cleanup is synchronous and idempotent', () => {
  const doc = new FakeDocument();
  const root = createAdminRoot(doc);
  const { cleanup } = mount(root, async () => jsonResponse(makePayload()));
  assert.equal(typeof cleanup, 'function');
  const entry = root.querySelector('#pilot-matrix-open');
  const dialog = dialogOf(root);
  assert.ok(entry);
  assert.equal(entry.tagName, 'BUTTON');
  assert.equal(entry.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(entry.querySelector('.admin-tab-label').textContent, '兼容矩阵');
  assert.ok(dialog);
  assert.equal(dialog.tagName, 'DIALOG');
  assert.match(dialog.className, /\bmodal\b/);
  assert.equal(dialog.open, false);
  assert.ok(root.querySelector('#admin-panel'));
  assert.equal(root.querySelectorAll('#pilot-matrix-open').length, 1);
  assert.equal(mountAdminMatrix(root, { fetchImpl: async () => jsonResponse(makePayload()) }), cleanup);
  assert.equal(root.querySelectorAll('#pilot-matrix-open').length, 1);
  cleanup();
  assert.equal(root.querySelector('#pilot-matrix-open'), null);
  assert.equal(root.querySelector('#pilot-matrix-dialog'), null);
  assert.ok(root.querySelector('#admin-panel'));
  cleanup();
  const remounted = mountAdminMatrix(root, { fetchImpl: async () => jsonResponse(makePayload()) });
  assert.equal(typeof remounted, 'function');
  assert.ok(root.querySelector('#pilot-matrix-open'));
  remounted();
});

test('opens via same-origin GET and renders filters, time, limits, unknown, evidence, and notes', async () => {
  const doc = new FakeDocument();
  const root = createAdminRoot(doc);
  let calls;
  const fetchImpl = async () => jsonResponse(makePayload());
  ({ calls } = mount(root, fetchImpl));
  const entry = root.querySelector('#pilot-matrix-open');
  const dialog = dialogOf(root);
  entry.focus();
  entry.click();
  assert.equal(dialog.open, true);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/admin/pilot-matrix');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.ok(calls[0].init.signal);
  assert.equal(doc.activeElement.id, 'pilot-matrix-title');
  assert.equal(dialog.querySelector('#pilot-matrix-content').hidden, false);
  assert.equal(dialog.querySelector('#pilot-matrix-status').hidden, true);
  assert.equal(dialog.querySelector('#pilot-matrix-error-state').hidden, true);
  const summary = dialog.querySelector('#pilot-matrix-summary').textContent;
  assert.match(summary, /4 个组合/);
  assert.match(summary, /2 \/ 4/);
  assert.match(summary, /50% 固定组合/);
  assert.match(summary, /未知组合/);
  assert.match(summary, /旧路径未知/);
  const meta = dialog.querySelector('#pilot-matrix-meta').textContent;
  assert.match(meta, /证据 TTL 24 小时/);
  assert.match(meta, /仅本地隔离示范/);
  assert.match(meta, /2026-12-30T04:00:00Z/);
  assert.match(meta, /UTC 00:00/);
  assert.equal(rowsOf(root).length, 4);
  const unknownRow = rowsOf(root).find((tr) => tr.getAttribute('data-row-key') === 'pilot-r1|live|desktop-chrome|mse-script-hls');
  assert.equal(unknownRow.getAttribute('data-status'), 'unknown');
  const unknownText = unknownRow.textContent;
  assert.match(unknownText, /未知/);
  assert.match(unknownText, /证据已过期/);
  assert.match(unknownText, /原记录 通过，当前按未知处理/);
  assert.match(unknownText, /固定 6 \/ 已记录 5 \/ 通过 5 \/ 阻断 0 \/ 失败 0 \/ 退出 0 \/ 未覆盖 1/);
  assert.match(unknownText, /记录 2026-12-30T00:00:00Z/);
  assert.match(unknownText, /失效 2026-12-31T00:00:00Z/);
  assert.match(unknownText, /REAL_CHAIN.md/);
  assert.match(unknownText, /仅日期，按 UTC 00:00 保守起算/);
  assert.ok(unknownRow.querySelector('details'));
  assert.match(unknownRow.querySelector('details summary').textContent, /证据明细与失效（1）/);
  assert.match(dialog.querySelector('#pilot-matrix-notes').textContent, /口径与限制/);
  assert.match(dialog.querySelector('#pilot-matrix-notes').textContent, /筛选不改变固定总分母/);

  const sourceSelect = dialog.querySelector('#pilot-matrix-source');
  const terminalSelect = dialog.querySelector('#pilot-matrix-terminal');
  assert.equal(sourceSelect.querySelectorAll('option').length, 3);
  assert.equal(terminalSelect.querySelectorAll('option').length, 3);
  assert.equal(sourceSelect.querySelectorAll('option')[1].textContent, '本地 v2 pilot 隔离链路');
  assert.equal(terminalSelect.querySelectorAll('option')[2].textContent, '桌面 Chrome · HTMLMedia 音频');

  sourceSelect.value = 'pilot-r1';
  sourceSelect.dispatchEvent(new FakeEvent('change'));
  assert.equal(rowsOf(root).length, 2);
  assert.equal(dialog.querySelector('#pilot-matrix-count').getAttribute('data-visible-count'), '2');
  assert.equal(dialog.querySelector('#pilot-matrix-count').getAttribute('data-unknown-count'), '1');
  assert.match(dialog.querySelector('#pilot-matrix-count').textContent, /固定分母 4，筛选不改变总分母/);

  terminalSelect.value = 'desktop-mse';
  terminalSelect.dispatchEvent(new FakeEvent('change'));
  assert.equal(rowsOf(root).length, 1);
  assert.equal(rowsOf(root)[0].getAttribute('data-row-key'), 'pilot-r1|live|desktop-chrome|mse-script-hls');
  assert.match(dialog.querySelector('#pilot-matrix-count').textContent, /当前显示 1 个组合/);

  sourceSelect.value = 'all';
  sourceSelect.dispatchEvent(new FakeEvent('change'));
  terminalSelect.value = 'all';
  terminalSelect.dispatchEvent(new FakeEvent('change'));
  assert.equal(rowsOf(root).length, 4);
});

test('403 rejection hides admin evidence, announces denial, and retry can recover', async () => {
  const doc = new FakeDocument();
  const root = createAdminRoot(doc);
  let attempt = 0;
  mount(root, async () => {
    attempt += 1;
    if (attempt === 1) return jsonResponse({ error: 'admin_required' }, 403);
    return jsonResponse(makePayload());
  });
  const dialog = dialogOf(root);
  root.querySelector('#pilot-matrix-open').click();
  await flush();
  const errorState = dialog.querySelector('#pilot-matrix-error-state');
  const errorText = dialog.querySelector('#pilot-matrix-error-message');
  assert.equal(errorState.hidden, false);
  assert.equal(errorState.getAttribute('data-error-kind'), 'denied');
  assert.equal(errorState.getAttribute('data-error-status'), '403');
  assert.match(errorText.textContent, /需要管理员权限/);
  assert.match(errorText.textContent, /拒绝/);
  assert.equal(dialog.querySelector('#pilot-matrix-content').hidden, true);
  assert.equal(dialog.querySelector('#pilot-matrix-status').hidden, true);
  assert.equal(rowsOf(root).length, 0);
  assert.equal(dialog.querySelector('#pilot-matrix-summary').textContent, '');
  assert.equal(doc.activeElement, errorText);
  assert.equal(dialog.querySelector('#pilot-matrix-retry').hidden, false);
  dialog.querySelector('#pilot-matrix-retry').click();
  await flush();
  assert.equal(errorState.hidden, true);
  assert.equal(dialog.querySelector('#pilot-matrix-content').hidden, false);
  assert.equal(rowsOf(root).length, 4);
});

test('keyboard navigation keeps focus inside the dialog, Escape closes and restores focus', async () => {
  const doc = new FakeDocument();
  const root = createAdminRoot(doc);
  mount(root, async () => jsonResponse(makePayload()));
  const entry = root.querySelector('#pilot-matrix-open');
  const dialog = dialogOf(root);
  entry.focus();
  entry.click();
  await flush();
  assert.equal(doc.activeElement.id, 'pilot-matrix-title');
  const visible = (node) => {
    let current = node;
    while (current && current !== dialog) {
      if (current.hidden) return false;
      if (current.getAttribute('hidden') !== null || current.getAttribute('aria-hidden') === 'true') return false;
      current = current.parentNode;
    }
    return !node.disabled && node.getAttribute('disabled') === null;
  };
  const focusable = dialog.querySelectorAll('button, select, input, textarea, summary, a, [tabindex]')
    .filter((node) => visible(node) && node.getAttribute('tabindex') !== '-1');
  assert.ok(focusable.length >= 3);
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  last.focus();
  const tabEvent = new FakeEvent('keydown', { key: 'Tab' });
  dialog.dispatchEvent(tabEvent);
  assert.equal(tabEvent.defaultPrevented, true);
  assert.equal(doc.activeElement, first);
  first.focus();
  const shiftTab = new FakeEvent('keydown', { key: 'Tab', shiftKey: true });
  dialog.dispatchEvent(shiftTab);
  assert.equal(shiftTab.defaultPrevented, true);
  assert.equal(doc.activeElement, last);
  const escape = new FakeEvent('keydown', { key: 'Escape' });
  dialog.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(dialog.open, false);
  assert.equal(rowsOf(root).length, 0);
  assert.equal(doc.activeElement, entry);
  dialog.querySelector('#pilot-matrix-close');
});

test('closing the dialog or switching filters aborts and ignores late responses', async () => {
  const doc = new FakeDocument();
  const root = createAdminRoot(doc);
  const pending = [];
  const signals = [];
  const { cleanup } = mount(root, (url, init) => {
    const item = deferred();
    pending.push(item);
    signals.push(init.signal);
    return item.promise;
  });
  const entry = root.querySelector('#pilot-matrix-open');
  const dialog = dialogOf(root);
  entry.click();
  await flush();
  assert.equal(pending.length, 1);
  assert.ok(signals[0]);
  assert.equal(signals[0].aborted, false);

  // Close while the first request is pending: abort and ignore a late resolution.
  dialog.querySelector('#pilot-matrix-close').click();
  assert.equal(signals[0].aborted, true);
  pending[0].resolve(jsonResponse(makePayload({ generated_at: '2026-12-30T05:00:00Z' })));
  await flush();
  assert.equal(rowsOf(root).length, 0);
  assert.equal(dialog.open, false);

  // Reopen, let request B succeed, then resolve stale request A.
  entry.click();
  await flush();
  assert.equal(pending.length, 2);
  assert.equal(signals[1].aborted, false);
  pending[1].resolve(jsonResponse(makePayload({ generated_at: '2026-12-30T06:00:00Z' })));
  await flush();
  assert.equal(rowsOf(root).length, 4);
  assert.equal(dialog.querySelector('#pilot-matrix-meta').getAttribute('data-generated-at'), '2026-12-30T06:00:00Z');
  pending[0].resolve(jsonResponse(makePayload({ generated_at: '2026-12-30T07:00:00Z' })));
  await flush();
  assert.equal(dialog.querySelector('#pilot-matrix-meta').getAttribute('data-generated-at'), '2026-12-30T06:00:00Z');
  assert.equal(rowsOf(root).length, 4);
  assert.equal(signals[1].aborted, false);
  // A stale close event from the previous close must not clear a reopened dialog.
  dialog.dispatchEvent(new FakeEvent('close', { bubbles: false }));
  assert.equal(dialog.open, true);
  assert.equal(rowsOf(root).length, 4);

  // Refresh starts a new request; cleanup aborts it and prevents late rendering.
  dialog.querySelector('#pilot-matrix-refresh').click();
  await flush();
  assert.equal(pending.length, 3);
  assert.equal(signals[2].aborted, false);
  cleanup();
  assert.equal(signals[2].aborted, true);
  pending[2].resolve(jsonResponse(makePayload({ generated_at: '2026-12-30T08:00:00Z' })));
  await flush();
  assert.equal(root.querySelector('#pilot-matrix-dialog'), null);
});

test('cleanup aborts pending work and discards late success and failure', async () => {
  const doc = new FakeDocument();
  const root = createAdminRoot(doc);
  const pending = deferred();
  let capturedSignal = null;
  const { cleanup } = mount(root, (url, init) => {
    capturedSignal = init.signal;
    return pending.promise;
  });
  root.querySelector('#pilot-matrix-open').click();
  await flush();
  assert.ok(capturedSignal);
  assert.equal(capturedSignal.aborted, false);
  cleanup();
  assert.equal(capturedSignal.aborted, true);
  assert.equal(root.querySelector('#pilot-matrix-dialog'), null);
  pending.resolve(jsonResponse(makePayload()));
  await flush();
  assert.equal(root.querySelector('#pilot-matrix-dialog'), null);
  assert.equal(root.querySelector('#pilot-matrix-open'), null);

  const doc2 = new FakeDocument();
  const root2 = createAdminRoot(doc2);
  const pending2 = deferred();
  const mounted2 = mount(root2, (url, init) => pending2.promise);
  root2.querySelector('#pilot-matrix-open').click();
  await flush();
  mounted2.cleanup();
  pending2.reject(new Error('late network failure'));
  await flush();
  assert.equal(root2.querySelector('#pilot-matrix-dialog'), null);
});

test('invalid payload and malformed responses are rejected without leaking admin data', async () => {
  for (const response of [
    jsonResponse({ view: 'public', rows: [], sources: [], terminals: [] }),
    { ok: true, status: 200, async json() { throw new Error('bad json'); } },
    jsonResponse({ error: 'server_error' }, 500),
  ]) {
    const doc = new FakeDocument();
    const root = createAdminRoot(doc);
    mount(root, async () => response);
    root.querySelector('#pilot-matrix-open').click();
    await flush();
    const dialog = dialogOf(root);
    assert.equal(dialog.querySelector('#pilot-matrix-content').hidden, true);
    assert.equal(dialog.querySelector('#pilot-matrix-error-state').hidden, false);
    assert.equal(rowsOf(root).length, 0);
  }
});
