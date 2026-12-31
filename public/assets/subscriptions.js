const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_NAME_LENGTH = 80;
const MAX_KEYWORD_LENGTH = 80;
const MAX_CHECKS = 5;
const MAX_MEDIA_HOSTS = 4;
const PAGE_SIZE = 25;

const FORMAT_LABELS = {
  cms: 'MacCMS',
  multi: '多仓',
  tvbox: 'TVBox / 影视仓',
  hpp: 'HGhub',
  m3u: 'M3U',
  txt: 'TXT',
};

const KIND_LABELS = {
  cms: '点播候选',
  live: '直播列表',
  subscription: '子订阅',
  hpp: 'HPP 清单项',
  unsupported: '暂不支持',
};

const CHECK_STATUS = {
  ok: ['检测通过', 'badge-muted'],
  warning: ['需注意', 'badge-muted'],
  failed: ['失败', 'is-off'],
};

const cardTokens = new WeakMap();

function findByDomId(root, id) {
  return root && typeof root.querySelector === 'function' ? root.querySelector('#' + id) : null;
}

function stringValue(input) {
  return input && typeof input.value === 'string' ? input.value : '';
}

function errorText(error, fallback) {
  if (error && typeof error.message === 'string' && error.message.trim()) {
    return safeSourceText(error.message);
  }
  return fallback;
}

export function safeSourceText(value) {
  return typeof value === 'string' ? value
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[地址已隐藏]')
    .replace(/(["']?[a-z0-9_-]*(?:authorization|cookie|password|token|api[_-]?key|secret|signature)[a-z0-9_-]*["']?)\s*[:=]\s*[^\r\n，；]+/gi, '[敏感信息已隐藏]')
    .trim() : '';
}

function byteLength(value) {
  return new TextEncoder().encode(value).length;
}

function subscriptionInputPayload(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error('请先在“订阅分析”中填写订阅地址或粘贴内容。');
  if (byteLength(text) > MAX_INPUT_BYTES) {
    throw new Error('订阅内容超过 1 MiB，请拆分后再保存。');
  }
  if (/^https?:\/\//i.test(text) && !/[\r\n]/.test(text)) {
    return { inputKind: 'url', remoteUrl: text };
  }
  return { inputKind: 'text', text };
}

const MEDIA_HOST_NAME = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MEDIA_HOST_IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function parseMediaHostsInput(value) {
  const raw = String(value || '').trim();
  if (!raw) return { hosts: [], error: '请填写媒体主机。' };
  const parts = raw.split(/[\s,，]+/).map(part => part.trim()).filter(Boolean);
  if (!parts.length) return { hosts: [], error: '请填写媒体主机。' };
  const hosts = [];
  for (const part of parts) {
    const host = part.toLowerCase().replace(/\.$/, '').replace(/:443$/, '');
    if (!host || host.includes('*') || /[\/@?#\\[\]\s:]/.test(host)
        || (!MEDIA_HOST_NAME.test(host) && !MEDIA_HOST_IPV4.test(host))) {
      return {
        hosts: [],
        error: '媒体主机格式无效，请填写精确域名或公网 IPv4，用逗号或空格分隔。',
      };
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length > MAX_MEDIA_HOSTS) {
    return { hosts: [], error: '媒体主机最多填写 ' + MAX_MEDIA_HOSTS + ' 个。' };
  }
  return { hosts, error: '' };
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizeSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.id !== 'string' || !value.id) {
    return null;
  }
  const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim() : '未命名订阅';
  return {
    id: value.id,
    name,
    version: finiteNumber(value.version, 1),
    count: finiteNumber(value.count, 0),
    format: typeof value.format === 'string' ? value.format : '',
    remote: value.remote === true,
    updatedAt: finiteNumber(value.updatedAt, 0),
  };
}

export function normalizeCapability(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.label !== 'string' || !value.label.trim() || typeof value.supported !== 'boolean') return null;
  const capability = {
    runtime: typeof value.runtime === 'string' ? value.runtime.slice(0, 40) : 'unknown',
    label: safeSourceText(value.label).slice(0, 80),
    supported: value.supported,
    host: typeof value.host === 'string' ? value.host.slice(0, 40) : 'none',
  };
  if (typeof value.blocker === 'string' && value.blocker.trim()) {
    capability.blocker = safeSourceText(value.blocker).slice(0, 500);
  }
  return capability;
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const normalized = {
    kind: typeof entry.kind === 'string' ? entry.kind : 'unsupported',
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : '未命名条目',
    url: typeof entry.url === 'string' ? entry.url : '',
    reason: typeof entry.reason === 'string' ? entry.reason : '',
  };
  if (typeof entry.id === 'string' && entry.id) normalized.id = entry.id;
  if (typeof entry.enabled === 'boolean') normalized.enabled = entry.enabled;
  if (typeof entry.mature === 'boolean') normalized.mature = entry.mature;
  if (typeof entry.version === 'string' && entry.version.trim()) {
    normalized.version = entry.version.trim();
  } else if (typeof entry.version === 'number' && Number.isFinite(entry.version)) {
    normalized.version = String(entry.version);
  }
  const capability = normalizeCapability(entry.capability);
  if (capability) normalized.capability = capability;
  if (entry.manualConfirmation === true) normalized.manualConfirmation = true;
  return normalized;
}

const PRESET_STRING_FIELDS = ['key', 'group', 'name', 'parser'];

export function normalizePreset(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const preset = {};
  for (const field of PRESET_STRING_FIELDS) {
    if (typeof value[field] !== 'string') continue;
    const text = safeSourceText(value[field]);
    if (text) preset[field] = text;
  }
  return Object.keys(preset).length ? preset : null;
}

function normalizePresetOption(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const key = typeof value.key === 'string' ? value.key.trim() : '';
  const name = typeof value.name === 'string' ? safeSourceText(value.name) : '';
  if (!key || !name) return null;
  return {
    key,
    group: typeof value.group === 'string' ? safeSourceText(value.group) : '',
    name,
    description: typeof value.description === 'string' ? safeSourceText(value.description) : '',
  };
}

function normalizeInspection(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const inspection = {
    format: typeof source.format === 'string' ? source.format : '',
    name: typeof source.name === 'string' && source.name.trim() ? source.name : '订阅快照',
    entries: Array.isArray(source.entries)
      ? source.entries.map(normalizeEntry).filter(Boolean)
      : [],
    warnings: Array.isArray(source.warnings)
      ? source.warnings.filter(item => typeof item === 'string')
      : [],
    rawUrl: typeof source.rawUrl === 'string' ? source.rawUrl : '',
    singlePlugin: source.singlePlugin === true,
  };
  const preset = normalizePreset(source.preset);
  if (preset) inspection.preset = preset;
  return inspection;
}

function normalizeDetail(value, summary) {
  if (!value || typeof value !== 'object' || !value.inspection || typeof value.inspection !== 'object') {
    throw new Error('订阅快照响应格式不正确。');
  }
  const version = finiteNumber(value.version, summary.version);
  const expectedVersion = value.expectedVersion === undefined
    ? version
    : finiteNumber(value.expectedVersion, -1);
  if (!Number.isInteger(version) || version < 1 || expectedVersion !== version) {
    throw new Error('订阅快照版本响应不一致，请刷新后重试。');
  }
  // Use the server's exact retained set: do not synthesize old rows locally,
  // otherwise rollback buttons can point at versions the server already pruned.
  const versions = Array.isArray(value.versions)
    ? value.versions
      .filter(item => item && typeof item === 'object')
      .map(item => ({
        version: finiteNumber(item.version, 0),
        createdAt: finiteNumber(item.createdAt, 0),
      }))
      .filter(item => item.version > 0 && item.version <= version)
      .sort((left, right) => right.version - left.version)
      .slice(0, 10)
    : [];
  if (!versions.some(item => item.version === version)) {
    versions.unshift({ version, createdAt: summary.updatedAt });
    if (versions.length > 10) versions.length = 10;
  }
  return {
    name: typeof value.name === 'string' && value.name.trim() ? value.name : summary.name,
    version,
    expectedVersion,
    versions,
    inspection: normalizeInspection(value.inspection),
  };
}

export function formatLabel(format) {
  return Object.hasOwn(FORMAT_LABELS, format) ? FORMAT_LABELS[format] : '未知格式';
}

export function hostOf(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return /^(https?):$/.test(url.protocol) ? url.hostname : '';
  } catch {
    return '';
  }
}

function isHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function formatTime(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '时间未知';
  const date = new Date(number);
  if (Number.isNaN(date.getTime())) return '时间未知';
  try {
    return date.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return date.toISOString();
  }
}

function dependencyNote(entry) {
  const capability = entry.capability;
  if (capability && capability.supported === false) {
    const blocker = capability.blocker || '当前宿主没有可用运行器，仅保留只读声明。';
    const dependency = capability.host === 'external' ? '需要外部运行器，当前宿主不可运行' : '当前不可用';
    return '依赖说明：' + capability.label + ' ' + dependency + '。阻塞原因：' + blocker;
  }
  if (entry.kind === 'cms') {
    if (entry.manualConfirmation === true) {
      if (entry.reason?.startsWith('Type 4')) return '依赖说明：Type 4 声明的 MacCMS 候选，须手动确认检测，不支持专用 Spider 协议。';
      return '依赖说明：TVBox JS rule 静态提取的 MacCMS 候选；未执行脚本，须手动勾选并确认后再检测。';
    }
    return '依赖说明：MacCMS JSON/XML 搜索与详情接口；检测时须填写关键词，媒体主机与 HLS 播放仍需人工确认。';
  }
  if (entry.kind === 'live') {
    return '依赖说明：M3U/TXT 或直播列表来源；填入后仍需预览并确认保存，不会自动启用。';
  }
  if (entry.kind === 'hpp') {
    return '依赖说明：HGhub / HPP 插件运行环境；只读快照不执行插件脚本，也不会自动安装。';
  }
  if (entry.kind === 'subscription') {
    return '依赖说明：子订阅需要单独展开分析，本快照不会递归拉取。';
  }
  if (typeof entry.reason === 'string' && entry.reason.includes('需要外部运行器')) {
    return '依赖说明：需要外部运行器；仅保留只读声明，不下载或执行外部代码。';
  }
  return '依赖说明：该条目依赖扩展格式或脚本环境，当前仅保留只读声明。';
}

export function sourceCategory(entry) {
  if (entry.capability?.supported === false || !Object.hasOwn(KIND_LABELS, entry.kind) || entry.kind === 'unsupported') {
    if (entry.capability?.host === 'external'
        || (typeof entry.reason === 'string' && entry.reason.includes('需要外部运行器'))) return 'external';
    return 'unsupported';
  }
  return entry.kind;
}

export const SOURCE_KIND_LABELS = { ...KIND_LABELS, external: '需要外部运行器' };

const NEXT_STEPS = new Map([
  ['cms', '确认接口后检测搜索、详情和播放；识别不代表可播。'],
  ['live', '先预览频道和线路，再确认保存。'],
  ['subscription', '打开子订阅，逐仓分析。'],
  ['hpp', '先核对静态声明和版本。'],
  ['tvbox-js', '需要兼容的 JS 规则宿主；或向来源提供方索取标准接口。'],
  ['tvbox-jar', '需确认 JAR 的 JVM 或 Android 依赖并适配；或索取标准接口。'],
  ['tvbox-python', '需要兼容的 Python 运行器；或索取标准接口。'],
  ['tvbox-type4', '需适配 Type 4 协议；或索取标准接口。'],
  ['tvbox-proxy', '需适配代理协议；或索取直连直播列表。'],
  ['tvbox-spider', '运行时未知，需确认依赖及宿主接口；或索取标准接口。'],
]);

export function sourceNextStep(entry) {
  const category = sourceCategory(entry);
  const key = category === 'external' ? entry.capability?.runtime : category;
  return '下一步：' + (NEXT_STEPS.get(key) || '请向来源提供方确认格式或索取标准接口。');
}

export function sourceState(entry) {
  switch (sourceCategory(entry)) {
    case 'external': return '当前宿主不可运行';
    case 'unsupported': return '当前不可用';
    case 'subscription': return '待展开';
    default: return '待核验';
  }
}

function checkableEntry(entry) {
  const category = sourceCategory(entry);
  return category === 'cms' || category === 'hpp';
}

function pluginVersion(entry) {
  if (entry && typeof entry.version === 'string' && entry.version.trim()) return entry.version.trim();
  const match = /插件版本\s+([^，。,]+)/.exec(String(entry && entry.reason ? entry.reason : ''));
  const version = match && match[1] ? match[1].trim() : '';
  return version && version !== '未知' ? version : '';
}

function makeIdempotencyKey() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID().replace(/-/g, '');
    }
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // Fall through to a non-cryptographic uniqueness token for old runtimes.
  }
  return 'retry-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

function safePreventDefault(event) {
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
}

function setAttribute(node, name, value) {
  if (node && typeof node.setAttribute === 'function') node.setAttribute(name, String(value));
}

function removeAttribute(node, name) {
  if (node && typeof node.removeAttribute === 'function') node.removeAttribute(name);
}

function createButton(h, label, className, attrs, click) {
  const options = { type: 'button', class: className, ...(attrs || {}), on: { click } };
  const button = h('button', options, label);
  if (attrs && attrs.disabled === true) button.disabled = true;
  return button;
}

function fillLiveFallback(root, candidate = {}) {
  const form = findByDomId(root, 'source-add-form');
  const name = findByDomId(root, 'source-name');
  const url = findByDomId(root, 'source-url');
  const text = findByDomId(root, 'source-text');
  if (![form, name, url, text].every(Boolean)) {
    return '当前页面模板不支持直播源表单，请刷新后重试。';
  }
  name.value = String(candidate.name || '').slice(0, MAX_NAME_LENGTH);
  if (candidate.url) {
    url.value = String(candidate.url);
    text.value = '';
  } else {
    url.value = '';
    text.value = String(candidate.text || '');
  }
  if (typeof form.dispatchEvent === 'function' && typeof Event !== 'undefined') {
    form.dispatchEvent(new Event('input'));
  }
  if (typeof form.scrollIntoView === 'function') form.scrollIntoView({ block: 'center' });
  if (typeof name.focus === 'function') name.focus({ preventScroll: true });
  return '';
}

function confirmAction(root, message) {
  const documentView = root && root.ownerDocument && root.ownerDocument.defaultView;
  if (documentView && typeof documentView.confirm === 'function') {
    return documentView.confirm(message);
  }
  if (root && root.defaultView && typeof root.defaultView.confirm === 'function') {
    return root.defaultView.confirm(message);
  }
  if (typeof globalThis !== 'undefined' && typeof globalThis.confirm === 'function') {
    return globalThis.confirm(message);
  }
  if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
    return window.confirm(message);
  }
  return null;
}

function placeCardAfterPanel(panel, card, root) {
  if (typeof panel.insertAdjacentElement === 'function') {
    panel.insertAdjacentElement('afterend', card);
    return true;
  }
  if (typeof panel.after === 'function') {
    panel.after(card);
    return true;
  }
  if (panel.parentNode && typeof panel.parentNode.insertBefore === 'function') {
    panel.parentNode.insertBefore(card, panel.nextSibling || null);
    return true;
  }
  if (root && typeof root.appendChild === 'function') {
    root.appendChild(card);
    return true;
  }
  if (root && typeof root.append === 'function') {
    root.append(card);
    return true;
  }
  return false;
}

const CHECK_LEVELS = new Map([
  ['L4', 'L4 搜索通过'], ['L5', 'L5 详情通过'], ['L6', 'L6 已提取候选地址'],
]);

function renderCheckResults(h, container, results) {
  const rows = Array.isArray(results)
    ? results
      .filter(item => item && typeof item === 'object')
      .map(item => {
        const status = Object.hasOwn(CHECK_STATUS, item.status) ? item.status : 'failed';
        const meta = CHECK_STATUS[status];
        const level = CHECK_LEVELS.get(item.verificationLevel);
        const next = status === 'failed'
          ? '核对反馈中的接口或声明，修正后重新检测。'
          : status === 'warning'
            ? '按反馈核对上游变化或缺失步骤，再重新检测。'
            : '可在已配置的来源中继续验证实际播放。';
        return h('div', { class: 'inspection-row subscription-check-result' },
          h('span', { class: 'badge ' + meta[1] }, level ? meta[0] + ' · ' + level : meta[0]),
          h('div', { class: 'inspection-info' },
            h('strong', {}, safeSourceText(item.name) || '未命名条目'),
            h('p', { class: 'field-hint' }, safeSourceText(item.message) || '未提供检测详情。'),
            h('p', { class: 'field-hint' }, '下一步：' + next)));
      })
    : [];
  if (!rows.length) {
    container.replaceChildren();
    container.hidden = true;
    return;
  }
  container.replaceChildren(
    h('div', { class: 'preview-block' },
      h('h5', {}, '检测结果'),
      ...rows,
      h('p', { class: 'field-hint' }, '检测结果仅覆盖所选条目；未验证实际播放，也不会执行插件脚本。')),
  );
  container.hidden = false;
}

/**
 * Mount the saved subscription manager below the existing source inspector.
 * No request is issued when an older page template lacks its required anchors.
 */
export function mountSubscriptions(root, options = {}) {
  const h = options && options.h;
  const apiRequest = options && options.apiRequest;
  if (!root || typeof root.querySelector !== 'function' || typeof h !== 'function' || typeof apiRequest !== 'function') {
    return;
  }

  let panel = null;
  let inspectInput = null;
  let existingCard = null;
  try {
    panel = root.querySelector('#inspect-panel');
    inspectInput = root.querySelector('#inspect-input');
    if (!panel || !inspectInput) return;
    existingCard = root.querySelector('#subscription-panel');
  } catch {
    return;
  }

  const fillLive = typeof options.fillLive === 'function'
    ? options.fillLive
    : candidate => fillLiveFallback(root, candidate);
  const fillPlugin = typeof options.fillPlugin === 'function' ? options.fillPlugin : null;

  let card = existingCard;
  if (!card) {
    card = h('section', {
      id: 'subscription-panel',
      class: 'card add-source-card subscription-card',
      'data-testid': 'subscription-panel',
      'aria-labelledby': 'subscription-title',
    });
  }
  const placed = placeCardAfterPanel(panel, card, root);
  if (!placed && !existingCard) return;
  if (typeof card.hidden === 'boolean') card.hidden = false;

  const mountToken = (cardTokens.get(card) || 0) + 1;
  cardTokens.set(card, mountToken);
  const current = () => cardTokens.get(card) === mountToken
    && root.isConnected !== false
    && (typeof card.isConnected !== 'boolean' || card.isConnected);

  let items = [];
  let listLoading = false;
  let loadingMore = false;
  let listLoadFailed = false;
  let listSeq = 0;
  let nextCursor = '';
  let presets = [];
  let presetBusyKey = '';
  let presetButtonState = [];
  let saving = false;
  let detailId = '';
  let detail = null;
  let detailLoadingId = '';
  let detailRequestVersion = 0;
  let detailSeq = 0;
  let actionKey = '';
  let checkBusy = false;
  const importBusyKeys = new Set();
  let pendingSaveKey = '';
  let pendingSaveFingerprint = '';
  const originalInputs = new Map();

  const nameInput = h('input', {
    id: 'subscription-name',
    name: 'name',
    type: 'text',
    maxlength: String(MAX_NAME_LENGTH),
    placeholder: '例如：常用仓库',
    autocomplete: 'off',
  });
  const saveButton = h('button', {
    id: 'subscription-save',
    class: 'btn btn-primary',
    type: 'submit',
    on: {
      click: event => {
        safePreventDefault(event);
        void saveSubscription();
      },
    },
  }, '保存当前订阅');
  const saveForm = h('form', {
    id: 'subscription-save-form',
    novalidate: true,
    autocomplete: 'off',
    on: {
      submit: event => {
        safePreventDefault(event);
        void saveSubscription();
      },
    },
  },
    h('div', { class: 'field' },
      h('label', { for: 'subscription-name' }, '订阅名称'),
      nameInput,
      h('p', { class: 'field-hint' }, '保存时会读取上方“订阅分析”的当前地址或内容，并记录为不可变快照。')),
    h('div', { class: 'form-actions' }, saveButton));

  const listRefreshButton = h('button', {
    id: 'subscription-list-refresh',
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    on: { click: () => { if (!listLoading) void loadSubscriptions(); } },
  }, '刷新列表');
  const listElement = h('div', {
    id: 'subscription-list',
    class: 'vod-source-list subscription-list',
    'aria-live': 'polite',
  });
  const loadMoreButton = h('button', {
    id: 'subscription-load-more',
    class: 'btn btn-soft btn-sm',
    type: 'button',
    on: { click: () => { if (!loadingMore && !listLoading) void loadMoreSubscriptions(); } },
  }, '加载更多');
  loadMoreButton.hidden = true;
  const errorElement = h('p', {
    id: 'subscription-error',
    class: 'form-error',
    role: 'alert',
    'aria-live': 'assertive',
  });
  const noticeElement = h('p', {
    id: 'subscription-feedback',
    class: 'field-hint',
    role: 'status',
    'aria-live': 'polite',
  });
  errorElement.hidden = true;
  noticeElement.hidden = true;

  const header = h('div', { class: 'card-head' },
    h('div', {},
      h('h3', { class: 'card-title', id: 'subscription-title' }, '订阅快照与检测'),
      h('p', { class: 'section-sub' }, '保存当前分析输入为命名快照，展开查看历史版本；每次仅可检测 1–5 个 CMS/HPP 条目，不执行插件脚本。')),
    h('span', { class: 'badge badge-muted' }, '版本快照'));
  const listHead = h('div', { class: 'vod-source-list-head' },
    h('h4', {}, '已保存的订阅'),
    listRefreshButton);
  const listSection = h('div', { class: 'vod-source-manager' }, listHead, listElement, loadMoreButton);
  const presetSection = h('div', {
    id: 'subscription-presets',
    class: 'vod-source-manager subscription-presets',
    hidden: true,
  });

  card.replaceChildren(header, saveForm, errorElement, noticeElement, presetSection, listSection);

  function setError(text = '') {
    errorElement.textContent = text;
    errorElement.hidden = !text;
    if (text) {
      noticeElement.textContent = '';
      noticeElement.hidden = true;
    }
  }

  function setNotice(text = '') {
    noticeElement.textContent = text;
    noticeElement.hidden = !text;
    if (text) {
      errorElement.textContent = '';
      errorElement.hidden = true;
    }
  }

  function clearMessages() {
    errorElement.textContent = '';
    errorElement.hidden = true;
    noticeElement.textContent = '';
    noticeElement.hidden = true;
  }

  function supersedeListLoad() {
    listSeq += 1;
    listLoading = false;
    loadingMore = false;
    listLoadFailed = false;
    listRefreshButton.disabled = false;
    loadMoreButton.disabled = false;
    removeAttribute(listElement, 'aria-busy');
  }

  function replaceItem(next) {
    const index = items.findIndex(item => item.id === next.id);
    if (index >= 0) items[index] = next;
    else items.unshift(next);
  }

  function renderPresets() {
    presetButtonState = [];
    if (!presets.length) {
      presetSection.hidden = true;
      presetSection.replaceChildren();
      return;
    }
    presetSection.hidden = false;
    const rows = presets.map(preset => {
      const busy = presetBusyKey === preset.key;
      const button = createButton(
        h,
        busy ? '接入中…' : preset.name,
        'btn btn-soft btn-sm subscription-preset-button',
        {
          title: preset.description || undefined,
          'data-preset-key': preset.key,
        },
        () => { void connectPreset(preset); },
      );
      presetButtonState.push({ preset, button });
      return h('div', {
        class: 'subscription-preset-item',
        'data-preset-group': preset.group || '',
      },
        button,
        preset.group ? h('span', { class: 'badge badge-muted' }, preset.group) : null,
        preset.description ? h('p', { class: 'field-hint' }, preset.description) : null);
    });
    presetSection.replaceChildren(
      h('div', { class: 'vod-source-list-head' },
        h('div', {},
          h('h4', {}, '固定订阅入口'),
          h('p', { class: 'field-hint' }, '一键接入后读取配置快照；只读取配置、不执行插件脚本，HTTP 媒体仍不支持。'))),
      h('div', { id: 'subscription-preset-list', class: 'subscription-preset-list' }, ...rows));
    syncPresetButtons();
  }

  function syncPresetButtons() {
    for (const item of presetButtonState) {
      const busy = presetBusyKey === item.preset.key;
      item.button.disabled = Boolean(presetBusyKey);
      item.button.textContent = busy ? '接入中…' : item.preset.name;
    }
  }

  function liveCandidate(summary, inspection, entry) {
    const rawPlaylist = inspection.format === 'm3u' || inspection.format === 'txt';
    const saved = originalInputs.get(summary.id) || '';
    const savedIsSingleUrl = /^https?:\/\//i.test(saved) && !/[\r\n]/.test(saved);
    const currentValue = String(stringValue(inspectInput) || '').trim();
    const currentIsSingleUrl = /^https?:\/\//i.test(currentValue) && !/[\r\n]/.test(currentValue);
    const url = rawPlaylist
      ? (inspection.rawUrl || (savedIsSingleUrl ? saved : '') || entry.url)
      : entry.url;
    const text = url ? '' : (saved || (!currentIsSingleUrl ? currentValue : ''));
    return { name: entry.name, url, text };
  }

  async function invokeFill(callback, args, successMessage, failureLabel) {
    clearMessages();
    try {
      const issue = await callback(args);
      if (!current()) return;
      if (typeof issue === 'string' && issue.trim()) setError(issue.trim());
      else setNotice(successMessage);
    } catch (error) {
      if (current()) setError(failureLabel + '：' + errorText(error, '请稍后重试。'));
    }
  }

  async function importVodSource(summary, entry, index, mediaHostInput, button) {
    const key = summary.id + ':' + index;
    if (importBusyKeys.has(key)) return;
    const parsedHosts = parseMediaHostsInput(stringValue(mediaHostInput));
    if (parsedHosts.error) {
      setError('导入点播源失败：' + parsedHosts.error);
      return;
    }
    clearMessages();
    importBusyKeys.add(key);
    if (button) {
      button.disabled = true;
      button.textContent = '导入中…';
    }
    try {
      const response = await apiRequest('/api/admin/vod-sources/import', {
        method: 'POST',
        body: {
          subscriptionId: summary.id,
          entryIndex: index,
          mediaHosts: parsedHosts.hosts,
          name: entry.name,
        },
      });
      if (!current()) return;
      const source = response && response.source;
      if (!source || typeof source !== 'object' || Array.isArray(source)
          || typeof source.id !== 'string' || !source.id.trim()
          || typeof source.name !== 'string' || !source.name.trim()) {
        throw new Error('导入结果响应格式不正确。');
      }
      setNotice('已导入点播源‘' + safeSourceText(source.name) + '’，可在点播页来源中选择（浏览器直连）；当前已打开页面需刷新后才能使用新增直连媒体白名单。');
    } catch (error) {
      if (current()) setError('导入点播源失败：' + errorText(error, '请稍后重试。'));
    } finally {
      importBusyKeys.delete(key);
      if (button) {
        button.disabled = false;
        button.textContent = '导入为点播源';
      }
    }
  }

  function renderEntry(summary, inspection, entry, index, detailState) {
    const category = sourceCategory(entry);
    const displayName = safeSourceText(entry.name);
    const checkable = checkableEntry(entry);
    let checkbox = null;
    if (checkable) {
      checkbox = h('input', {
        type: 'checkbox',
        'data-entry-index': String(index),
        'aria-label': '选择检测 ' + displayName,
        on: {
          change: () => {
            if (checkBusy) {
              checkbox.checked = detailState.selected.has(index);
              return;
            }
            if (checkbox.checked) {
              if (detailState.selected.size >= MAX_CHECKS) {
                checkbox.checked = false;
                setError('每次最多勾选 5 个 CMS/HPP 条目。');
                return;
              }
              detailState.selected.add(index);
            } else {
              detailState.selected.delete(index);
            }
            clearMessages();
            detailState.results = [];
            renderCheckResults(h, detailState.resultsElement, detailState.results);
            detailState.syncCheckControls();
          },
        },
      });
      checkbox.checked = detailState.selected.has(index);
      checkbox.disabled = !checkbox.checked && detailState.selected.size >= MAX_CHECKS;
      detailState.checkboxes.push({ checkbox, index });
    }

    const details = [safeSourceText(entry.id), hostOf(entry.url), safeSourceText(entry.reason)].filter(Boolean).join(' · ');
    const flags = [h('span', { class: 'badge ' + (['external', 'unsupported'].includes(category) ? 'is-off' : 'badge-muted') }, sourceState(entry))];
    if (entry.capability) {
      flags.push(h('span', { class: 'badge badge-muted' }, entry.capability.label));
    }
    if (entry.manualConfirmation === true) {
      flags.push(h('span', { class: 'badge badge-muted' }, '需手动确认检测'));
    }
    if (entry.mature === true) flags.push(h('span', { class: 'badge is-off' }, '成人标记'));
    if (typeof entry.enabled === 'boolean') {
      flags.push(h('span', { class: 'badge ' + (entry.enabled ? 'is-on' : 'is-off') },
        entry.enabled ? '仓库已启用' : '仓库已停用'));
    }
    const infoChildren = [h('strong', {}, displayName)];
    if (details) infoChildren.push(h('p', { class: 'field-hint' }, details));
    infoChildren.push(h('p', { class: 'field-hint subscription-dependency' }, dependencyNote(entry)));
    infoChildren.push(h('p', { class: 'field-hint' }, sourceNextStep(entry)));
    if (flags.length) infoChildren.push(h('div', { class: 'preview-chips' }, ...flags));
    if (entry.kind === 'cms' && isHttpsUrl(entry.url)) {
      const hostInput = h('input', {
        type: 'text',
        name: 'mediaHosts',
        placeholder: 'cdn.example.com, cdn2.example.com',
        autocomplete: 'off',
        'data-entry-index': String(index),
        'data-import-media-host': 'true',
        'aria-label': '媒体主机（最多 4 个）：' + displayName,
      });
      let importButton;
      importButton = createButton(
        h,
        '导入为点播源',
        'btn btn-soft btn-sm',
        {
          'data-entry-index': String(index),
          'data-import-vod-source': 'true',
          'aria-label': '导入为点播源：' + displayName,
        },
        () => { void importVodSource(summary, entry, index, hostInput, importButton); },
      );
      const importForm = h('form', {
        class: 'subscription-import-form',
        novalidate: true,
        autocomplete: 'off',
        'data-entry-index': String(index),
        on: {
          submit: event => {
            safePreventDefault(event);
            void importVodSource(summary, entry, index, hostInput, importButton);
          },
        },
      }, hostInput, importButton);
      infoChildren.push(h('div', {
        class: 'subscription-import',
        'data-entry-index': String(index),
      },
        h('p', { class: 'field-hint' }, '最多填写 4 个媒体域名，用逗号或空格分隔，例如 cdn.example.com, cdn2.example.com；仅 HTTPS，导入后浏览器直连，不走 /p/ 代理'),
        importForm));
    }
    const info = h('div', { class: 'inspection-info' }, ...infoChildren);
    const rowChildren = [];
    if (checkbox) rowChildren.push(checkbox);
    rowChildren.push(h('span', { class: 'chip' }, SOURCE_KIND_LABELS[category]), info);

    if (category === 'subscription' && typeof options.inspectSaved === 'function'
        && /^https?:\/\/[^\s]+$/i.test(entry.url)) {
      rowChildren.push(createButton(h, '分析此仓', 'btn btn-soft btn-sm',
        { 'aria-label': '分析此仓：' + displayName }, () => options.inspectSaved(entry.url)));
    } else if (category === 'live') {
      rowChildren.push(createButton(h, '填入直播表单', 'btn btn-soft btn-sm', {}, () => {
        const candidate = liveCandidate(summary, inspection, entry);
        if (!candidate.url && !candidate.text) {
          setError('快照未保存原始直播文本，请在“订阅分析”中保留原文后重试。');
          return;
        }
        void invokeFill(
          fillLive,
          candidate,
          '已填入直播表单“' + displayName + '”，请预览并手动确认保存。',
          '填入直播表单失败');
      }));
    } else if (category === 'hpp' && entry.mature !== true && fillPlugin) {
      rowChildren.push(createButton(
        h,
        '填入插件表单',
        'btn btn-soft btn-sm',
        { title: '插件入口', 'aria-label': '插件入口：' + displayName },
        () => {
          void invokeFill(
            fillPlugin,
            {
              name: entry.name,
              url: entry.url,
              id: entry.id || '',
              version: pluginVersion(entry),
            },
            '已打开插件入口“' + displayName + '”。',
            '打开插件入口失败');
        }));
    }
    return h('div', { class: 'inspection-row subscription-entry', 'data-entry-index': String(index) }, ...rowChildren);
  }

  function buildDetail(summary, detailState) {
    const data = detailState.data;
    const inspection = data.inspection;
    const entries = inspection.entries;
    const eligibleCount = entries.filter(checkableEntry).length;
    const blockedCount = entries.filter(entry => entry.capability?.supported === false
      || sourceCategory(entry) === 'external').length;
    const checkboxes = [];
    const keywordInput = h('input', {
      id: 'subscription-check-keyword',
      type: 'search',
      maxlength: String(MAX_KEYWORD_LENGTH),
      placeholder: '影片关键词（检测 CMS 时必填）',
      autocomplete: 'off',
      on: { input: () => { detailState.keyword = stringValue(keywordInput); } },
    });
    keywordInput.value = detailState.keyword || '';
    const selectionCount = h('span', { class: 'field-hint' }, '已选择 0/5 个 CMS/HPP 条目');
    const checkButton = createButton(
      h,
      '检测选中条目',
      'btn btn-primary btn-sm',
      { id: 'subscription-check-submit', type: 'submit' },
      event => {
        safePreventDefault(event);
        void runCheck();
      },
    );
    const resultsElement = detailState.resultsElement;
    detailState.checkboxes = checkboxes;
    detailState.syncCheckControls = syncCheckControls;

    function syncCheckControls() {
      const count = detailState.selected.size;
      for (const item of checkboxes) {
        const selected = detailState.selected.has(item.index);
        item.checkbox.checked = selected;
        item.checkbox.disabled = checkBusy || (!selected && count >= MAX_CHECKS);
      }
      keywordInput.disabled = checkBusy;
      selectionCount.textContent = checkBusy
        ? '正在检测，请稍候…'
        : '已选择 ' + count + '/' + MAX_CHECKS + ' 个 CMS/HPP 条目';
      checkButton.textContent = checkBusy ? '检测中…' : '检测选中条目';
      checkButton.disabled = checkBusy || eligibleCount === 0;
    }

    async function runCheck() {
      if (checkBusy) return;
      if (!current() || detail !== detailState) return;
      clearMessages();
      const count = detailState.selected.size;
      if (count < 1 || count > MAX_CHECKS) {
        setError('请先勾选 1–5 个 CMS 或 HPP 条目。');
        return;
      }
      const keyword = String(stringValue(keywordInput) || '').trim();
      if (keyword.length > MAX_KEYWORD_LENGTH) {
        setError('关键词不能超过 80 个字符。');
        return;
      }
      const indices = [...detailState.selected].sort((left, right) => left - right);
      const hasCms = indices.some(index => entries[index] && entries[index].kind === 'cms');
      if (hasCms && !keyword) {
        setError('检测 CMS 条目需要填写影片关键词。');
        return;
      }
      checkBusy = true;
      detailState.syncCheckControls();
      try {
        const response = await apiRequest(
          '/api/admin/subscriptions/' + encodeURIComponent(summary.id) + '/check',
          { method: 'POST', body: { indices, keyword } },
        );
        if (!current() || detail !== detailState) return;
        if (!response || !Array.isArray(response.results)) {
          throw new Error('检测结果响应格式不正确。');
        }
        detailState.keyword = keyword;
        detailState.results = response.results;
        renderCheckResults(h, resultsElement, detailState.results);
        setNotice('已完成 ' + detailState.results.length + ' 个条目的检测。');
      } catch (error) {
        if (current() && detail === detailState) {
          setError('检测失败：' + errorText(error, '请稍后重试。'));
        }
      } finally {
        checkBusy = false;
        if (current() && detail === detailState) detailState.syncCheckControls();
      }
    }

    const checkForm = h('form', {
      id: 'subscription-check-form',
      novalidate: true,
      autocomplete: 'off',
      on: {
        submit: event => {
          safePreventDefault(event);
          void runCheck();
        },
      },
    },
      h('div', { class: 'form-grid-2' },
        h('div', { class: 'field' },
          h('label', { for: 'subscription-check-keyword' }, '检测关键词'),
          keywordInput,
          h('p', { class: 'field-hint' }, 'CMS 检测必须填写关键词；HPP 仅做只读静态检查。')),
        h('div', { class: 'field' }, selectionCount)),
      h('div', { class: 'form-actions' }, checkButton));

    const versions = Array.isArray(data.versions) ? data.versions : [];
    const versionRows = versions.map(version => {
      const currentVersion = version.version === data.version;
      const parts = [h('span', { class: 'version-meta' },
        'v' + version.version + ' · ' + formatTime(version.createdAt))];
      if (currentVersion) {
        parts.push(h('span', { class: 'badge is-on' }, '当前版本'));
      } else if (version.version < data.version) {
        const key = 'rollback:' + summary.id + ':' + version.version;
        const button = createButton(
          h,
          actionKey === key ? '回滚中…' : '回滚到 v' + version.version,
          'btn btn-ghost btn-sm',
          { disabled: Boolean(actionKey), 'aria-label': '回滚到 v' + version.version },
          () => { void rollbackSubscription(summary, version.version); },
        );
        parts.push(button);
      }
      return h('li', {}, ...parts);
    });

    const entryRows = entries.map((entry, index) => renderEntry(summary, inspection, entry, index, detailState));
    const entriesElement = entryRows.length
      ? h('div', { class: 'inspection-rows subscription-entries' }, ...entryRows)
      : h('p', { class: 'field-hint' }, '当前快照没有可展示的条目。');

    const warnings = inspection.warnings.map(warning => h('p', { class: 'field-hint' }, safeSourceText(warning)));
    const presetBadge = inspection.preset && inspection.preset.name
      ? h('span', { class: 'badge badge-muted' }, '固定入口 · ' + safeSourceText(inspection.preset.name))
      : null;
    const detailElement = h('div', {
      class: 'subscription-detail',
      'data-detail-for': summary.id,
      style: 'flex:1 1 100%; min-width:0; display:grid; gap:12px;',
    },
      h('div', { class: 'preview-head' },
        h('h4', { class: 'preview-title' }, safeSourceText(data.name) + ' · 快照 v' + data.version),
        presetBadge,
        h('span', { class: 'badge badge-muted' }, formatLabel(inspection.format || summary.format))),
      h('p', { class: 'field-hint' },
        '共 ' + entries.length + ' 个条目' + (eligibleCount ? '，其中 ' + eligibleCount + ' 个可检测。' : '。')
        + (blockedCount ? ' 另有 ' + blockedCount + ' 个条目运行受阻，仅展示能力与阻塞原因，不执行外部代码。' : '')
        + ' 快照只保存解析结果，不保存插件正文或原始文本。'),
      ...warnings,
      h('div', { class: 'preview-block' },
        h('h5', {}, '历史版本'),
        h('ul', { class: 'versions-list' }, ...versionRows),
        h('p', { class: 'field-hint' }, '回滚会复制历史快照为新版本，不会覆盖旧记录。')),
      h('div', { class: 'preview-block' },
        h('h5', {}, '快照条目'),
        entriesElement),
      h('div', { class: 'preview-block subscription-check-panel' },
        h('h5', {}, '条目检测（1–5 个）'),
        eligibleCount
          ? checkForm
          : h('p', { class: 'field-hint' }, '当前快照没有可检测的 CMS 或 HPP 条目。'),
        resultsElement));
    syncCheckControls();
    return detailElement;
  }

  function renderItem(summary) {
    const expanded = detailId === summary.id && Boolean(detail);
    const loadingDetail = detailLoadingId === summary.id;
    const refreshKey = 'refresh:' + summary.id;
    const deleteKey = 'delete:' + summary.id;
    const badges = h('div', { class: 'preview-chips' },
      h('span', { class: 'badge badge-muted' }, formatLabel(summary.format)),
      h('span', { class: 'badge badge-muted' }, summary.remote ? '远程 URL' : '文本快照'),
      h('span', { class: 'badge badge-muted' }, 'v' + summary.version),
      h('span', { class: 'badge badge-muted' }, summary.count + ' 条'));
    const info = h('div', { class: 'vod-source-info subscription-info' },
      h('strong', {}, safeSourceText(summary.name)),
      h('p', { class: 'field-hint' }, '更新于 ' + formatTime(summary.updatedAt)),
      badges);
    const expandButton = createButton(
      h,
      loadingDetail ? '读取中…' : (expanded ? '收起快照' : '展开快照'),
      'btn btn-soft btn-sm',
      { disabled: loadingDetail || Boolean(detailLoadingId) || Boolean(actionKey) },
      () => { void toggleDetail(summary); },
    );
    const refreshButton = createButton(
      h,
      actionKey === refreshKey ? '刷新中…' : '手动刷新',
      'btn btn-ghost btn-sm',
      {
        disabled: summary.remote !== true || Boolean(actionKey) || Boolean(detailLoadingId),
        title: summary.remote === true ? '重新读取远程地址并生成新版本' : '仅远程 URL 类型的订阅支持手动刷新',
      },
      () => { void refreshSubscription(summary); },
    );
    const deleteButton = createButton(
      h,
      actionKey === deleteKey ? '删除中…' : '删除',
      'btn btn-ghost btn-sm',
      { disabled: Boolean(actionKey) || Boolean(detailLoadingId) },
      () => { void deleteSubscription(summary); },
    );
    const actions = h('div', { class: 'vod-source-actions subscription-actions' },
      expandButton, refreshButton, deleteButton);
    const row = h('article', {
      class: 'vod-source-item subscription-item',
      'data-subscription-id': summary.id,
    }, info, actions);
    if (expanded) row.append(buildDetail(summary, detail));
    return row;
  }

  function renderList() {
    if (!listLoading) {
      const message = listLoadFailed ? '读取失败，可在快照中重试'
        : '已读取 ' + items.length + ' 个快照' + (nextCursor ? ' · 还有更多' : '');
      options.onSummary?.(message);
    }
    loadMoreButton.hidden = !nextCursor || !items.length;
    loadMoreButton.disabled = listLoading || loadingMore;
    loadMoreButton.textContent = loadingMore ? '加载中…' : '加载更多';
    if (!items.length) {
      const hint = listLoading
        ? '正在加载订阅列表…'
        : listLoadFailed
          ? '暂时无法加载订阅列表。'
          : '还没有保存的订阅。请填写上方订阅地址或内容，输入名称并保存。';
      const children = [h('p', { class: 'field-hint' }, hint)];
      if (!listLoading && listLoadFailed) {
        children.push(createButton(h, '重试加载', 'btn btn-soft btn-sm', {}, () => { void loadSubscriptions(); }));
      }
      listElement.replaceChildren(...children);
      return;
    }
    listElement.replaceChildren(...items.map(renderItem));
  }

  async function loadSubscriptions() {
    if (listLoading || loadingMore) return;
    const seq = ++listSeq;
    listLoading = true;
    listLoadFailed = false;
    clearMessages();
    listRefreshButton.disabled = true;
    loadMoreButton.disabled = true;
    setAttribute(listElement, 'aria-busy', 'true');
    if (!items.length) renderList();
    try {
      const response = await apiRequest('/api/admin/subscriptions');
      if (!current() || seq !== listSeq) return;
      if (!response || !Array.isArray(response.subscriptions)) {
        throw new Error('订阅列表响应格式不正确。');
      }
      const next = response.subscriptions.map(normalizeSummary).filter(Boolean);
      items = next;
      nextCursor = typeof response.nextCursor === 'string' ? response.nextCursor : '';
      presets = Array.isArray(response.presets)
        ? response.presets.map(normalizePresetOption).filter(Boolean)
        : [];
      renderPresets();
      const matchingDetail = detail ? items.find(item => item.id === detail.id) : null;
      const matchingLoading = detailLoadingId
        ? items.find(item => item.id === detailLoadingId)
        : null;
      if (detail && (!matchingDetail || matchingDetail.version !== detail.data.version)) {
        detailSeq += 1;
        detail = null;
        detailId = '';
        detailLoadingId = '';
        detailRequestVersion = 0;
        checkBusy = false;
      } else if (detailLoadingId && (
        !matchingLoading || matchingLoading.version !== detailRequestVersion
      )) {
        detailSeq += 1;
        detailLoadingId = '';
        detailRequestVersion = 0;
      }
    } catch (error) {
      if (!current() || seq !== listSeq) return;
      listLoadFailed = true;
      setError('加载订阅列表失败：' + errorText(error, '请稍后重试。'));
    } finally {
      if (current() && seq === listSeq) {
        listLoading = false;
        listRefreshButton.disabled = false;
        removeAttribute(listElement, 'aria-busy');
        renderList();
      }
    }
  }

  async function loadMoreSubscriptions() {
    if (!nextCursor || listLoading || loadingMore) return;
    const seq = ++listSeq;
    const cursor = nextCursor;
    loadingMore = true;
    listRefreshButton.disabled = true;
    renderList();
    try {
      const response = await apiRequest(
        '/api/admin/subscriptions?limit=' + PAGE_SIZE + '&cursor=' + encodeURIComponent(cursor),
      );
      if (!current() || seq !== listSeq) return;
      if (!response || !Array.isArray(response.subscriptions)) {
        throw new Error('订阅列表响应格式不正确。');
      }
      const existing = new Set(items.map(item => item.id));
      const more = response.subscriptions.map(normalizeSummary).filter(Boolean)
        .filter(item => !existing.has(item.id));
      items = [...items, ...more];
      nextCursor = typeof response.nextCursor === 'string' ? response.nextCursor : '';
    } catch (error) {
      if (current() && seq === listSeq) {
        setError('加载更多订阅失败：' + errorText(error, '请稍后重试。'));
      }
    } finally {
      if (current() && seq === listSeq) {
        loadingMore = false;
        listRefreshButton.disabled = false;
        renderList();
      }
    }
  }

  async function saveSubscription() {
    if (saving) return;
    clearMessages();
    const name = String(stringValue(nameInput) || '').trim();
    if (!name) {
      setError('请填写订阅名称。');
      return;
    }
    if (name.length > MAX_NAME_LENGTH) {
      setError('订阅名称不能超过 80 个字符。');
      return;
    }
    let payload;
    let original;
    try {
      original = String(stringValue(inspectInput) || '').trim();
      payload = subscriptionInputPayload(original);
    } catch (error) {
      setError(errorText(error, '请检查订阅地址或内容。'));
      return;
    }

    const fingerprint = original + '\n' + name + '\n' + payload.inputKind;
    if (!pendingSaveKey || pendingSaveFingerprint !== fingerprint) {
      pendingSaveKey = makeIdempotencyKey();
      pendingSaveFingerprint = fingerprint;
    }
    saving = true;
    saveButton.disabled = true;
    saveButton.textContent = '保存中…';
    try {
      const response = await apiRequest('/api/admin/subscriptions', {
        method: 'POST',
        body: { name, ...payload, idempotencyKey: pendingSaveKey },
      });
      if (!current()) return;
      const created = normalizeSummary(response && response.subscription);
      if (!created) throw new Error('保存结果响应格式不正确。');
      supersedeListLoad();
      items = [created, ...items.filter(item => item.id !== created.id)];
      originalInputs.set(created.id, original);
      pendingSaveKey = '';
      pendingSaveFingerprint = '';
      nameInput.value = '';
      renderList();
      setNotice('已保存订阅“' + safeSourceText(created.name) + '”（v' + created.version + '）。');
    } catch (error) {
      if (current()) setError('保存订阅失败：' + errorText(error, '请稍后重试。'));
    } finally {
      if (current()) {
        saving = false;
        saveButton.disabled = false;
        saveButton.textContent = '保存当前订阅';
      }
    }
  }

  async function connectPreset(preset) {
    if (presetBusyKey) return;
    const name = String(preset && preset.name || '').trim();
    const key = String(preset && preset.key || '').trim();
    if (!name) {
      setError('接入固定入口失败：固定入口名称不能为空。');
      return;
    }
    if (!key) {
      setError('接入固定入口失败：固定入口标识不能为空。');
      return;
    }
    clearMessages();
    presetBusyKey = key;
    syncPresetButtons();
    try {
      const response = await apiRequest('/api/admin/subscriptions', {
        method: 'POST',
        body: {
          name,
          inputKind: 'preset',
          presetKey: key,
          idempotencyKey: 'preset:' + key,
        },
      });
      if (!current()) return;
      const rawSummary = response && response.subscription;
      if (!rawSummary || typeof rawSummary !== 'object' || Array.isArray(rawSummary)) {
        throw new Error('接入结果响应格式不正确。');
      }
      if (typeof rawSummary.name !== 'string' || !rawSummary.name.trim()) {
        throw new Error('接入结果缺少有效的订阅名称。');
      }
      const created = normalizeSummary(rawSummary);
      if (!created) throw new Error('接入结果响应格式不正确。');
      supersedeListLoad();
      replaceItem(created);
      detailSeq += 1;
      detailId = '';
      detail = null;
      detailLoadingId = '';
      detailRequestVersion = 0;
      checkBusy = false;
      renderList();
      await toggleDetail(created);
      if (!current()) return;
      if (!errorElement.hidden) {
        setError('接入固定入口失败：' + (errorElement.textContent || '无法读取订阅快照。'));
        return;
      }
      if (detailId !== created.id || !detail) {
        setError('接入固定入口失败：未能展开最新解析快照，请刷新后重试。');
        return;
      }
      setNotice('已接入固定入口“' + safeSourceText(created.name) + '”，并展开解析快照。');
    } catch (error) {
      if (current()) setError('接入固定入口失败：' + errorText(error, '请稍后重试。'));
    } finally {
      if (current()) {
        presetBusyKey = '';
        syncPresetButtons();
      }
    }
  }

  async function toggleDetail(summary) {
    if (checkBusy) {
      setError('请等待当前检测完成后再切换快照。');
      return;
    }
    if (detailId === summary.id && detail) {
      detailSeq += 1;
      detailId = '';
      detail = null;
      detailLoadingId = '';
      detailRequestVersion = 0;
      checkBusy = false;
      clearMessages();
      renderList();
      return;
    }
    if (detailLoadingId) {
      if (detailLoadingId !== summary.id) setError('正在读取另一个订阅快照，请稍候。');
      return;
    }
    clearMessages();
    const requestSeq = ++detailSeq;
    detailLoadingId = summary.id;
    detailRequestVersion = summary.version;
    renderList();
    try {
      const response = await apiRequest('/api/admin/subscriptions/' + encodeURIComponent(summary.id));
      if (!current() || requestSeq !== detailSeq || detailLoadingId !== summary.id) return;
      const latestSummary = items.find(item => item.id === summary.id);
      if (!latestSummary) return;
      const data = normalizeDetail(response, latestSummary);
      // A list refresh may have observed a newer version while this detail
      // request was in flight; ignore the stale snapshot instead of rendering it.
      if (data.version < latestSummary.version) return;
      detailId = summary.id;
      detail = {
        id: summary.id,
        data,
        selected: new Set(),
        keyword: '',
        results: [],
        resultsElement: h('div', {
          id: 'subscription-check-results',
          class: 'subscription-check-results',
          'aria-live': 'polite',
        }),
        checkboxes: [],
        syncCheckControls: () => {},
      };
      detail.resultsElement.hidden = true;
      checkBusy = false;
    } catch (error) {
      if (current() && requestSeq === detailSeq && detailLoadingId === summary.id) {
        setError('读取订阅快照失败：' + errorText(error, '请稍后重试。'));
      }
    } finally {
      if (current() && requestSeq === detailSeq && detailLoadingId === summary.id) {
        detailLoadingId = '';
        detailRequestVersion = 0;
        renderList();
      }
    }
  }

  async function refreshSubscription(summary) {
    if (actionKey) return;
    if (detailLoadingId) {
      setError('请等待快照读取完成后再刷新订阅。');
      return;
    }
    if (checkBusy) {
      setError('请等待当前检测完成后再刷新订阅。');
      return;
    }
    if (summary.remote !== true) {
      setError('仅远程 URL 类型的订阅支持手动刷新。');
      return;
    }
    clearMessages();
    const wasExpanded = detailId === summary.id && Boolean(detail);
    const expectedVersion = wasExpanded && detail
      ? detail.data.expectedVersion
      : summary.version;
    const key = 'refresh:' + summary.id;
    actionKey = key;
    detailSeq += 1;
    renderList();
    try {
      const response = await apiRequest(
        '/api/admin/subscriptions/' + encodeURIComponent(summary.id) + '/refresh',
        { method: 'POST', body: { expectedVersion } },
      );
      if (!current()) return;
      const next = normalizeSummary(response && response.subscription);
      if (!next) throw new Error('刷新结果响应格式不正确。');
      if (next.version <= expectedVersion) throw new Error('刷新响应未生成新版本，请重试。');
      supersedeListLoad();
      replaceItem(next);
      // Never synthesize history locally. Drop the old detail, then re-read the
      // server's exact retained version set before re-rendering the expanded row.
      if (wasExpanded || detailId === summary.id || detailLoadingId === summary.id) {
        detailId = '';
        detail = null;
        detailLoadingId = '';
        detailRequestVersion = 0;
        checkBusy = false;
      }
      if (wasExpanded) await toggleDetail(next);
      if (!errorElement.hidden) return;
      setNotice('已手动刷新“' + safeSourceText(next.name) + '”，生成 v' + next.version + '。');
    } catch (error) {
      if (current()) setError('刷新订阅失败：' + errorText(error, '请稍后重试。'));
    } finally {
      if (current()) {
        actionKey = '';
        renderList();
      }
    }
  }

  async function rollbackSubscription(summary, targetVersion) {
    if (actionKey) return;
    if (detailLoadingId) {
      setError('请等待快照读取完成后再回滚订阅。');
      return;
    }
    if (checkBusy) {
      setError('请等待当前检测完成后再回滚订阅。');
      return;
    }
    clearMessages();
    const key = 'rollback:' + summary.id + ':' + targetVersion;
    actionKey = key;
    renderList();
    try {
      const response = await apiRequest(
        '/api/admin/subscriptions/' + encodeURIComponent(summary.id) + '/rollback',
        { method: 'POST', body: { version: targetVersion, expectedVersion: summary.version } },
      );
      if (!current()) return;
      const next = normalizeSummary(response && response.subscription);
      if (!next) throw new Error('回滚结果响应格式不正确。');
      supersedeListLoad();
      replaceItem(next);
      if (detailId === summary.id) {
        detailSeq += 1;
        detailId = '';
        detail = null;
        detailLoadingId = '';
        detailRequestVersion = 0;
        checkBusy = false;
      }
      setNotice('已将“' + safeSourceText(next.name) + '”回滚到 v' + targetVersion + '，并生成新版本 v' + next.version + '。');
    } catch (error) {
      if (current()) setError('回滚订阅失败：' + errorText(error, '请稍后重试。'));
    } finally {
      if (current()) {
        actionKey = '';
        renderList();
      }
    }
  }

  async function deleteSubscription(summary) {
    if (actionKey) return;
    if (detailLoadingId) {
      setError('请等待快照读取完成后再删除订阅。');
      return;
    }
    if (checkBusy) {
      setError('请等待当前检测完成后再删除订阅。');
      return;
    }
    let confirmed = false;
    try {
      confirmed = confirmAction(
        root,
        '确定删除订阅“' + safeSourceText(summary.name) + '”及其全部历史版本？此操作不可恢复。',
      );
    } catch (error) {
      setError('无法显示删除确认框：' + errorText(error, '请稍后重试。'));
      return;
    }
    if (confirmed === null) {
      setError('当前环境无法显示删除确认框，未执行删除。');
      return;
    }
    if (!confirmed) return;
    clearMessages();
    const key = 'delete:' + summary.id;
    actionKey = key;
    renderList();
    try {
      const response = await apiRequest(
        '/api/admin/subscriptions/' + encodeURIComponent(summary.id),
        { method: 'DELETE' },
      );
      if (!current()) return;
      if (!response || response.ok !== true) throw new Error('删除结果响应格式不正确。');
      supersedeListLoad();
      items = items.filter(item => item.id !== summary.id);
      originalInputs.delete(summary.id);
      if (detailId === summary.id) {
        detailSeq += 1;
        detailId = '';
        detail = null;
      }
      detailSeq += 1;
      detailLoadingId = '';
      detailRequestVersion = 0;
      setNotice('已删除订阅“' + safeSourceText(summary.name) + '”。');
    } catch (error) {
      if (current()) setError('删除订阅失败：' + errorText(error, '请稍后重试。'));
    } finally {
      if (current()) {
        actionKey = '';
        renderList();
      }
    }
  }

  void loadSubscriptions();
}
