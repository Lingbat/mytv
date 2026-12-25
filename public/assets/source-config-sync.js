/* A/B portable source configuration sync.
 *
 * This view only renders redacted summaries. It never inserts upstream URLs,
 * source contents, request headers, credentials, user data or audit details
 * into the DOM. Export/import stays explicit and admin-authenticated through
 * the shared apiRequest helper (including CSRF headers).
 */

const PACK_FORMAT = 'mytv-source-config';
const PACK_VERSION = 1;
const MAX_PACKAGE_BYTES = 12 * 1024 * 1024;
const MAX_PACKAGE_ITEMS = 50;
const MAX_RENDERED_ITEMS = 200;
const REASON_LABELS = Object.freeze({
  new_source: '目标环境不存在该来源',
  content_changed: '内容与现有版本不同',
  version_sha256_match: '版本摘要一致',
  content_sha256_match: '内容摘要一致',
  duplicate_package_name: '配置包内存在同名来源',
  existing_type_mismatch: '目标环境已有同名但类型不同的来源',
  existing_name_ambiguous: '目标环境存在多个同名来源',
  existing_builtin_source: '内置来源受保护，不能覆盖',
  target_source_missing: '目标来源已变化，请重新预览',
});
const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function rawText(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return fallback;
}

function cleanText(value, fallback = '') {
  const text = rawText(value, '')
    .replace(URL_PATTERN, '[地址已隐藏]')
    .replace(CONTROL_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 180) || fallback;
}

function cleanLongText(value, fallback = '') {
  const text = rawText(value, '')
    .replace(URL_PATTERN, '[地址已隐藏]')
    .replace(CONTROL_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 500) || fallback;
}

function asCount(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
}

function normalizeAction(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (['create', 'created', 'new', 'add', 'added'].includes(raw)) return 'create';
  if (['update', 'updated', 'change', 'changed', 'replace', 'replaced'].includes(raw)) return 'update';
  if (['unchanged', 'skip', 'skipped', 'same', 'noop', 'no_change'].includes(raw)) return 'unchanged';
  if (['conflict', 'conflicted', 'error', 'failed', 'fail', 'blocked', 'rejected'].includes(raw)) return 'conflict';
  return raw === '' ? 'unchanged' : 'conflict';
}

function actionLabel(action) {
  switch (action) {
    case 'create': return '新建';
    case 'update': return '更新';
    case 'unchanged': return '未变化';
    default: return '冲突';
  }
}

function typeLabel(type) {
  return String(type || '').toLowerCase() === 'radio' ? '电台' : '直播';
}

function normalizeType(value) {
  return String(value || '').toLowerCase() === 'radio' ? 'radio' : 'live';
}

function shortDigest(value) {
  const raw = cleanText(value, '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  if (!raw) return '—';
  if (raw.length <= 16) return raw;
  return raw.slice(0, 12) + '…';
}

function normalizeScale(item) {
  const parts = [];
  const stationCount = asCount(item.stationCount, NaN);
  const channelCount = asCount(item.channelCount, NaN);
  const streamCount = asCount(item.streamCount, NaN);
  const urlCount = asCount(item.urlCount, NaN);
  if (Number.isFinite(stationCount)) parts.push(stationCount + ' 个电台');
  if (Number.isFinite(channelCount)) parts.push(channelCount + ' 个频道');
  if (Number.isFinite(streamCount)) parts.push(streamCount + ' 条线路');
  if (Number.isFinite(urlCount)) parts.push(urlCount + ' 个地址');
  return parts.length ? parts.join(' / ') : '—';
}

function normalizeItem(raw, index) {
  const item = isObject(raw) ? raw : {};
  const nestedCounts = isObject(item.counts) ? item.counts : {};
  const action = normalizeAction(item.action ?? item.status ?? item.result ?? item.outcome);
  const type = normalizeType(item.type ?? item.sourceType);
  const merged = { ...nestedCounts, ...item };
  const reasonCode = cleanText(item.reason, '');
  const itemWarnings = Array.isArray(item.warnings)
    ? item.warnings.map(warning => cleanLongText(warning, '')).filter(Boolean)
    : [];
  const messageParts = [];
  if (reasonCode) messageParts.push(REASON_LABELS[reasonCode] || '需重新预览确认');
  if (item.remoteUrlIncluded === true) messageParts.push('包内含远程地址（已隐藏）');
  messageParts.push(...itemWarnings);
  const fallbackMessage = cleanLongText(item.message ?? item.warning ?? item.error ?? '', '');
  if (fallbackMessage) messageParts.push(fallbackMessage);
  const existingDigest = isObject(item.existing) ? item.existing.versionSha256 : '';
  return {
    key: type + ':' + action + ':' + index,
    action,
    actionLabel: actionLabel(action),
    type,
    typeLabel: typeLabel(type),
    name: cleanText(item.name ?? item.sourceName ?? item.title, '未命名来源'),
    format: cleanText(item.format, '—').toUpperCase(),
    digest: shortDigest(item.versionSha256 ?? item.contentSha256 ?? existingDigest ?? item.sha256 ?? ''),
    scale: normalizeScale(merged),
    message: cleanLongText(messageParts.join(' · '), ''),
    warnings: itemWarnings,
  };
}

function firstCount(source, keys, fallback) {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return asCount(source[key], fallback);
  }
  return fallback;
}

export function normalizeSourceConfigPreview(raw) {
  const envelope = isObject(raw) ? raw : {};
  const root = isObject(envelope.preview) ? envelope.preview
    : isObject(envelope.result) ? envelope.result
      : envelope;
  const rawItems = Array.isArray(root.items) ? root.items
    : Array.isArray(root.changes) ? root.changes
      : Array.isArray(root.sources) ? root.sources
        : [];
  const allItems = rawItems.map(normalizeItem);
  const items = allItems.slice(0, MAX_RENDERED_ITEMS);
  const computed = { create: 0, update: 0, unchanged: 0, conflict: 0 };
  for (const item of allItems) computed[item.action] += 1;
  const countSource = isObject(root.summary) ? root.summary
    : isObject(root.counts) ? root.counts
      : root;
  const summary = {
    create: firstCount(countSource, ['create', 'created', 'createCount', 'createdCount', 'new'], computed.create),
    update: firstCount(countSource, ['update', 'updated', 'updateCount', 'updatedCount', 'changed'], computed.update),
    unchanged: firstCount(countSource, ['unchanged', 'skipped', 'same', 'unchangedCount', 'skippedCount'], computed.unchanged),
    conflict: firstCount(countSource, ['conflict', 'conflicts', 'failed', 'rejected', 'conflictCount', 'failedCount'], computed.conflict),
  };
  const warningSource = Array.isArray(root.warnings) ? root.warnings
    : Array.isArray(envelope.warnings) ? envelope.warnings
      : [];
  const warnings = [];
  const seenWarnings = new Set();
  for (const item of allItems) {
    for (const warning of item.warnings) {
      if (seenWarnings.has(warning)) continue;
      seenWarnings.add(warning);
      warnings.push(warning);
    }
  }
  for (const warning of warningSource) {
    const cleaned = cleanLongText(warning, '');
    if (!cleaned || seenWarnings.has(cleaned)) continue;
    seenWarnings.add(cleaned);
    warnings.push(cleaned);
  }
  warnings.splice(20);
  return {
    items,
    itemCount: rawItems.length,
    truncated: rawItems.length > MAX_RENDERED_ITEMS,
    summary,
    warnings,
  };
}

export function parseSourceConfigPackage(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) throw new Error('请粘贴或选择配置包 JSON。');
  let bytes = raw.length * 2;
  try { bytes = new Blob([raw]).size; } catch { /* fall back to UTF-16 estimate */ }
  if (bytes > MAX_PACKAGE_BYTES) throw new Error('配置包超过 12 MiB 限制，请拆分后再试。');
  let pack;
  try { pack = JSON.parse(raw); } catch { throw new Error('配置包不是有效的 JSON。'); }
  if (!isObject(pack)) throw new Error('配置包必须是 JSON 对象。');
  if (pack.format !== PACK_FORMAT) throw new Error('不是 MyTV 来源配置包。');
  if (Number(pack.version) !== PACK_VERSION) throw new Error('仅支持版本 1 的来源配置包。');
  if (!Array.isArray(pack.items)) throw new Error('配置包缺少来源列表。');
  if (pack.items.length > MAX_PACKAGE_ITEMS) throw new Error('配置包最多包含 50 个来源。');
  return pack;
}

export function extractSourceConfigPackage(raw) {
  if (!isObject(raw)) return null;
  if (raw.format === PACK_FORMAT) return raw;
  for (const key of ['pack', 'config', 'bundle', 'export']) {
    if (isObject(raw[key]) && raw[key].format === PACK_FORMAT) return raw[key];
  }
  return null;
}

function downloadPackage(pack, prefix = 'mytv-source-config') {
  const json = JSON.stringify(pack, null, 2) + '\n';
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const stamp = (() => {
    const parsed = Date.parse(String(pack.exportedAt || ''));
    const date = Number.isFinite(parsed) ? new Date(parsed) : new Date();
    try { return date.toISOString().slice(0, 10).replace(/-/g, ''); } catch { return 'export'; }
  })();
  anchor.href = url;
  anchor.download = prefix + '-' + stamp + '.json';
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyText(text) {
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    throw new Error('当前浏览器不支持复制到剪贴板，请使用导出文件。');
  }
  await navigator.clipboard.writeText(text);
}

function makeStatePanel(h, text) {
  return h('p', { class: 'source-sync-empty' }, text);
}

export function mountSourceConfigSync(container, { h, apiRequest, onImported, scope = 'all' } = {}) {
  if (!container || typeof h !== 'function' || typeof apiRequest !== 'function') {
    return () => {};
  }
  let disposed = false;
  let busy = false;
  let currentPack = null;
  let preview = null;
  let previewSource = '';
  let lastExport = null;
  let readingFile = false;
  const radioScope = scope === 'radio';
  const exportPath = radioScope
    ? '/api/admin/source-config/export?type=radio'
    : '/api/admin/source-config/export';
  const exportFilePrefix = radioScope ? 'mytv-radio-config' : 'mytv-source-config';

  const feedback = h('p', {
    class: 'feedback source-sync-feedback',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  });
  const exportButton = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    'data-source-sync-action': 'export',
  }, radioScope ? '导出电台配置' : '导出配置包');
  const copyButton = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    'data-source-sync-action': 'copy',
  }, '复制 JSON');
  const textInput = h('textarea', {
    id: 'source-config-sync-text',
    rows: '6',
    spellcheck: 'false',
    placeholder: radioScope ? '粘贴从另一环境导出的电台配置包 JSON' : '粘贴从另一环境导出的配置包 JSON',
    'aria-label': '配置包 JSON',
  });
  const fileInput = h('input', {
    type: 'file',
    id: 'source-config-sync-file',
    accept: 'application/json,.json',
    'aria-label': '选择配置包文件',
  });
  const previewButton = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    'data-source-sync-action': 'preview',
  }, '预览导入');
  const confirmInput = h('input', {
    type: 'checkbox',
    id: 'source-config-sync-confirm',
    disabled: true,
  });
  const confirmLabel = h('label', {
    class: 'source-sync-confirm',
    for: 'source-config-sync-confirm',
  }, confirmInput, h('span', {}, '我已核对预览，确认将以上变更导入当前环境'));
  const importButton = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    'data-source-sync-action': 'import',
    disabled: true,
  }, '确认导入');
  const previewRoot = h('div', {
    class: 'source-sync-preview',
    'data-source-sync-preview': 'true',
    'aria-live': 'polite',
  });
  const previewSection = h('section', {
    class: 'source-sync-preview-section',
    hidden: true,
  }, previewRoot, confirmLabel, h('div', { class: 'source-sync-submit-row' }, importButton));

  const card = h('section', {
    class: 'card source-config-sync',
    'data-testid': 'source-config-sync',
    'data-source-sync-scope': scope,
    'aria-labelledby': 'source-config-sync-title',
  },
  h('div', { class: 'card-head source-sync-head' },
    h('div', {},
      h('h3', { class: 'card-title', id: 'source-config-sync-title' },
        radioScope ? '电台 A/B 配置同步' : 'A/B 配置同步'),
      h('p', { class: 'section-sub' },
        radioScope
          ? '通过可移植配置包在 A/B 环境之间同步非内置电台源。不包含内置种子、直播源、用户、收藏、历史、缓存、凭据或错误日志。'
          : '通过可移植配置包在 A/B 环境之间同步非内置直播源与电台源。只同步来源配置与版本内容，不包含用户、收藏、历史、缓存、凭据或错误日志。')),
    h('span', { class: 'badge badge-muted' }, '便携配置包')),
  h('div', { class: 'source-sync-export-row' },
    exportButton,
    copyButton,
    h('span', { class: 'field-hint' }, '导出文件包含来源地址或文本内容，请仅交给管理员保管。')),
  h('div', { class: 'source-sync-input-grid' },
    h('label', { class: 'source-sync-field', for: 'source-config-sync-text' },
      h('span', {}, '导入配置包 JSON'),
      textInput),
    h('label', { class: 'source-sync-file-field', for: 'source-config-sync-file' },
      h('span', {}, '或选择本地 JSON 文件'),
      fileInput)),
  h('div', { class: 'source-sync-actions' }, previewButton),
  feedback,
  previewSection);

  container.replaceChildren(card);

  function setFeedback(message, kind = 'info') {
    if (!feedback) return;
    const text = cleanLongText(message, '');
    feedback.hidden = !text;
    feedback.textContent = text;
    feedback.dataset.kind = kind;
  }

  function updateButtons() {
    exportButton.disabled = busy;
    copyButton.disabled = busy;
    previewButton.disabled = busy || readingFile;
    fileInput.disabled = busy || readingFile;
    textInput.disabled = busy || readingFile;
    const canImport = Boolean(
      !busy && currentPack && preview && previewSource === textInput.value
      && confirmInput.checked
      && preview.summary.conflict === 0
      && preview.items.some(item => item.action === 'create' || item.action === 'update'),
    );
    confirmInput.disabled = !preview || busy || preview.summary.conflict > 0
      || !preview.items.some(item => item.action === 'create' || item.action === 'update');
    importButton.disabled = !canImport;
  }

  function invalidatePreview() {
    preview = null;
    currentPack = null;
    previewSource = '';
    confirmInput.checked = false;
    previewSection.hidden = true;
    previewRoot.replaceChildren();
    updateButtons();
  }

  function summaryChip(label, count, kind) {
    return h('span', { class: 'source-sync-chip source-sync-chip-' + kind },
      h('strong', {}, String(count)), ' ', label);
  }

  function renderPreview(result, mode) {
    previewRoot.replaceChildren();
    if (!result) {
      previewSection.hidden = true;
      return;
    }
    previewSection.hidden = false;
    const summary = result.summary;
    previewRoot.append(h('div', { class: 'source-sync-summary' },
      summaryChip('新建', summary.create, 'create'),
      summaryChip('更新', summary.update, 'update'),
      summaryChip('未变化', summary.unchanged, 'unchanged'),
      summaryChip('冲突', summary.conflict, 'conflict')));
    if (result.warnings.length) {
      previewRoot.append(h('ul', { class: 'source-sync-warnings' },
        ...result.warnings.map(warning => h('li', {}, warning))));
    }
    if (!result.items.length) {
      previewRoot.append(makeStatePanel(h, mode === 'import' ? '没有需要导入的来源。' : '配置包中没有来源项。'));
    } else {
      const rows = result.items.map(item => h('tr', { 'data-source-sync-item': item.action },
        h('td', {},
          h('span', { class: 'source-sync-action source-sync-action-' + item.action },
            item.actionLabel)),
        h('td', {}, item.typeLabel),
        h('td', {},
          h('strong', {}, item.name),
          item.message ? h('span', { class: 'source-sync-item-message' }, item.message) : null),
        h('td', {}, item.format || '—'),
        h('td', {}, item.digest),
        h('td', {}, item.scale)));
      previewRoot.append(h('div', { class: 'source-sync-table-wrap' },
        h('table', { class: 'source-sync-table' },
          h('thead', {},
            h('tr', {},
              h('th', {}, '动作'),
              h('th', {}, '类型'),
              h('th', {}, '名称'),
              h('th', {}, '格式'),
              h('th', {}, '现有版本'),
              h('th', {}, '规模'))),
          h('tbody', {}, ...rows))));
      if (result.truncated) {
        previewRoot.append(makeStatePanel(h, '仅显示前 ' + MAX_RENDERED_ITEMS + ' 项，共 ' + result.itemCount + ' 项。'));
      }
    }
    if (mode === 'import' && summary.conflict === 0) {
      confirmLabel.hidden = true;
      importButton.hidden = true;
    } else {
      confirmLabel.hidden = false;
      importButton.hidden = false;
    }
  }

  function assertScope(pack) {
    if (radioScope && pack.items.some(item => !isObject(item) || item.type !== 'radio')) {
      throw new Error('当前入口仅支持电台来源配置包。');
    }
    return pack;
  }

  async function fetchExportPack() {
    const response = await apiRequest(exportPath);
    const pack = extractSourceConfigPackage(response);
    if (!pack || !Array.isArray(pack.items)) {
      throw new Error('服务端未返回有效的来源配置包。');
    }
    return assertScope(pack);
  }

  exportButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    updateButtons();
    setFeedback('正在生成配置包…', 'info');
    try {
      const pack = await fetchExportPack();
      if (disposed) return;
      lastExport = pack;
      downloadPackage(pack, exportFilePrefix);
      if (radioScope) {
        setFeedback('已导出 ' + pack.items.length + ' 个电台来源。', 'success');
      } else {
        const liveCount = pack.items.filter(item => isObject(item) && item.type !== 'radio').length;
        const radioCount = pack.items.filter(item => isObject(item) && item.type === 'radio').length;
        setFeedback('已导出 ' + pack.items.length + ' 个来源（直播 ' + liveCount + '、电台 ' + radioCount + '）。', 'success');
      }
    } catch (error) {
      if (!disposed) setFeedback((error && error.message) || '导出配置包失败，请稍后重试。', 'error');
    } finally {
      busy = false;
      updateButtons();
    }
  });

  copyButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    updateButtons();
    try {
      const pack = lastExport || await fetchExportPack();
      lastExport = pack;
      await copyText(JSON.stringify(pack));
      if (!disposed) setFeedback('已复制当前配置包到剪贴板。', 'success');
    } catch (error) {
      if (!disposed) setFeedback((error && error.message) || '复制配置包失败，请试用导出文件。', 'error');
    } finally {
      busy = false;
      updateButtons();
    }
  });

  textInput.addEventListener('input', () => {
    lastExport = null;
    invalidatePreview();
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    if (readingFile || busy) return;
    readingFile = true;
    updateButtons();
    try {
      if (Number(file.size) > MAX_PACKAGE_BYTES) throw new Error('配置包超过 12 MiB 限制，请拆分后再试。');
      const text = await file.text();
      if (disposed) return;
      textInput.value = String(text || '');
      fileInput.value = '';
      lastExport = null;
      invalidatePreview();
      setFeedback('已读取“' + cleanText(file.name, '配置包') + '”，请预览后再确认导入。', 'info');
    } catch (error) {
      if (!disposed) setFeedback((error && error.message) || '读取配置包失败，请重试。', 'error');
    } finally {
      readingFile = false;
      updateButtons();
    }
  });

  previewButton.addEventListener('click', async () => {
    if (busy) return;
    let pack;
    try {
      pack = assertScope(parseSourceConfigPackage(textInput.value));
    } catch (error) {
      invalidatePreview();
      setFeedback((error && error.message) || '配置包格式错误。', 'error');
      return;
    }
    busy = true;
    updateButtons();
    setFeedback('正在校验配置包并生成预览…', 'info');
    try {
      const response = await apiRequest('/api/admin/source-config/preview', {
        method: 'POST',
        body: { package: pack },
      });
      if (disposed) return;
      currentPack = pack;
      previewSource = textInput.value;
      preview = normalizeSourceConfigPreview(response);
      confirmInput.checked = false;
      renderPreview(preview, 'preview');
      const actionable = preview.summary.create + preview.summary.update;
      if (preview.summary.conflict > 0) {
        setFeedback('预览发现冲突，当前不能导入。请检查来源名称或后端兼容信息。', 'error');
      } else if (actionable === 0) {
        setFeedback('预览完成：没有需要新增或更新的来源。', 'info');
      } else {
        setFeedback('预览完成：新建 ' + preview.summary.create + ' 个，更新 ' + preview.summary.update + ' 个。导入前请勾选确认。', 'success');
      }
    } catch (error) {
      invalidatePreview();
      setFeedback((error && error.message) || '预览配置包失败，请稍后重试。', 'error');
    } finally {
      busy = false;
      updateButtons();
    }
  });

  confirmInput.addEventListener('change', updateButtons);

  importButton.addEventListener('click', async () => {
    if (busy || !currentPack || !preview || previewSource !== textInput.value || !confirmInput.checked) return;
    busy = true;
    updateButtons();
    setFeedback('正在导入配置包…', 'info');
    try {
      const response = await apiRequest('/api/admin/source-config/import', {
        method: 'POST',
        body: { package: currentPack, confirm: true },
      });
      if (disposed) return;
      const result = normalizeSourceConfigPreview(response);
      preview = result;
      confirmInput.checked = false;
      renderPreview(result, 'import');
      if (result.summary.conflict > 0) {
        setFeedback('导入完成，但有 ' + result.summary.conflict + ' 个来源失败。请查看失败项并重试。', 'error');
      } else {
        setFeedback('配置包已导入：新建 ' + result.summary.create + ' 个，更新 ' + result.summary.update + ' 个。', 'success');
      }
      if (typeof onImported === 'function') {
        try { await onImported(result); } catch { /* list refresh is best effort */ }
      }
    } catch (error) {
      if (!disposed) setFeedback((error && error.message) || '导入配置包失败，请稍后重试。', 'error');
    } finally {
      busy = false;
      updateButtons();
    }
  });

  updateButtons();
  return () => {
    disposed = true;
  };
}
