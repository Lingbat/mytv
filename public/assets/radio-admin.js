import { mountSourceConfigSync } from './source-config-sync.js';

// Radio source administration panel.
//
// All DOM is created through the injected `h` helper and text is always
// appended as text nodes. Upstream URLs and request headers stay server-side;
// previews, lists, feedback, and errors only render redacted public data.

const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]*/gi;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;
const DEFAULT_PRIORITY = 100;
const MAX_SAMPLE_ROWS = 20;
const MAX_WARNING_ROWS = 20;

function rawText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value && typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return '';
}

function cleanLabel(value, fallback = '') {
  const cleaned = rawText(value).replace(CONTROL_PATTERN, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
}

function redactUrls(value, fallback = '') {
  const cleaned = rawText(value).replace(CONTROL_PATTERN, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.replace(URL_PATTERN, '地址');
}

function errorText(error, fallback) {
  const raw = error && typeof error === 'object' && 'message' in error ? error.message : error;
  return redactUrls(raw, '') || redactUrls(fallback, '请求失败，请稍后重试。');
}

function numericOrNull(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function formatCount(value) {
  const number = numericOrNull(value);
  if (number === null || number < 0) return '—';
  return String(Math.trunc(number));
}

function formatPriority(value) {
  const number = numericOrNull(value);
  return number === null ? '—' : String(Math.trunc(number));
}

function formatPreviewFormat(value) {
  const raw = cleanLabel(value).toLowerCase();
  if (raw === 'm3u' || raw === 'm3u8') return 'M3U';
  if (raw === 'txt') return 'TXT';
  return redactUrls(cleanLabel(value), '—');
}

function statusInfo(value) {
  const raw = cleanLabel(value).toLowerCase();
  if (!raw || raw === 'untested') return { key: 'untested', label: '未刷新' };
  if (raw === 'ok' || raw === 'success' || raw === 'ready') return { key: 'ok', label: '成功' };
  if (raw === 'error' || raw === 'failed' || raw === 'fail') return { key: 'error', label: '失败' };
  if (raw === 'pending' || raw === 'refreshing') return { key: 'pending', label: '处理中' };
  return { key: 'unknown', label: redactUrls(cleanLabel(value), '未知') };
}

function kindLabel(source) {
  if (source.builtin || source.inputKind === 'builtin') return '内置';
  if (source.inputKind === 'url') return 'URL';
  if (source.inputKind === 'text') return 'text';
  if (source.inputKind === 'upload') return 'upload';
  return redactUrls(source.adapter || source.inputKind, '未知');
}

function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanLabel(raw.id);
  if (!id) return null;
  const adapter = cleanLabel(raw.adapter);
  const inputKind = cleanLabel(raw.inputKind).toLowerCase();
  const builtin = raw.builtin === true || raw.builtin === 1
    || adapter.toLowerCase() === 'builtin' || inputKind === 'builtin';
  return {
    id,
    name: redactUrls(cleanLabel(raw.name), '未命名来源'),
    adapter,
    inputKind,
    enabled: raw.enabled === true || raw.enabled === 1,
    priority: numericOrNull(raw.priority),
    versionCount: numericOrNull(raw.versionCount),
    stationCount: numericOrNull(raw.stationCount),
    lastStatus: cleanLabel(raw.lastStatus),
    lastError: redactUrls(raw.lastError, ''),
    builtin,
    // Built-in seeds are never refreshable even if a payload disagrees.
    canRefresh: (raw.canRefresh === true || raw.canRefresh === 1) && !builtin,
  };
}

function normalizePreview(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const warningsPresent = Array.isArray(value.warnings);
  const samplePresent = Array.isArray(value.sample);
  const warnings = warningsPresent
    ? value.warnings.map(item => redactUrls(item, '')).filter(Boolean)
    : [];
  const sample = samplePresent
    ? value.sample.map(item => {
        if (!item || typeof item !== 'object') {
          return { title: redactUrls(item, '未命名'), streamCount: null };
        }
        return {
          title: redactUrls(item.title, '未命名'),
          streamCount: numericOrNull(item.streamCount),
        };
      })
    : [];
  return {
    format: formatPreviewFormat(value.format),
    stationCount: numericOrNull(value.stationCount),
    streamCount: numericOrNull(value.streamCount),
    duplicateCount: numericOrNull(value.duplicateCount),
    warnings,
    warningCount: warningsPresent ? warnings.length : null,
    sample,
    sampleCount: samplePresent ? sample.length : null,
  };
}

function setHidden(node, hidden) {
  if (!node) return;
  node.hidden = Boolean(hidden);
  if (hidden) node.setAttribute?.('hidden', '');
  else node.removeAttribute?.('hidden');
}

function setDisabled(node, disabled) {
  if (!node) return;
  node.disabled = Boolean(disabled);
  if (disabled) node.setAttribute?.('disabled', '');
  else node.removeAttribute?.('disabled');
}

/**
 * Mount the radio source administration panel.
 * Returns the cleanup function directly (not an object or wrapper).
 */
export function mountRadioAdmin(root, { h, apiRequest } = {}) {
  if (!root || typeof h !== 'function' || typeof apiRequest !== 'function') return () => {};

  let disposed = false;
  let listSeq = 0;
  let previewSeq = 0;
  let listBusy = false;
  let previewBusy = false;
  let createBusy = false;
  let hasLoadedList = false;
  let sources = [];
  let editTarget = null;
  let deleteTarget = null;
  let contentTarget = null;
  let urlTarget = null;
  let editBusy = false;
  let deleteBusy = false;
  let contentPreviewBusy = false;
  let contentSaveBusy = false;
  let urlBusy = false;
  let contentPreview = null;
  let contentPreviewSig = '';
  let syncCleanup = null;
  const pendingSources = new Set();
  const sourceControls = new Map();
  const controllers = new Set();

  const alive = () => !disposed && root.isConnected !== false;

  const panel = h('section', {
    class: 'radio-admin',
    'data-radio-admin-role': 'panel',
    'aria-label': '电台来源管理',
  });

  const heading = h('div', { class: 'radio-admin-heading' },
    h('div', {},
      h('h2', {}, '电台来源'),
      h('p', { class: 'radio-admin-muted' }, '管理电台来源、预览导入、编辑、更新内容、删除，并通过配置包在 A/B 环境间同步。'),
    ),
  );

  const guide = h('section', { class: 'radio-admin-guide', 'aria-label': '电台来源规则' },
    h('h3', {}, '导入与生效规则'),
    h('ul', {},
      h('li', {}, '新来源和刷新内容会先完整验证，验证后才切换版本；验证失败时旧版本继续可用。'),
      h('li', {}, '电台独立存储与解析，不会混入直播列表或点播收藏。'),
      h('li', {}, '上游地址只在服务端保存与请求，页面不展示上游地址、请求头或临时令牌。'),
      h('li', {}, '非内置来源可编辑名称/优先级、更新文本内容或删除；内置种子来源可启停与编辑显示信息，但不可删除或更新内容。'),
    ),
  );

  const nameInput = h('input', {
    type: 'text',
    name: 'name',
    autocomplete: 'off',
    placeholder: '例如：城市电台精选',
    'aria-label': '来源名称',
    'data-radio-admin-field': 'name',
  });

  const inputKindInput = h('select', {
    name: 'inputKind',
    'aria-label': '输入类型',
    'data-radio-admin-field': 'inputKind',
  },
    h('option', { value: 'text' }, '文本（text）'),
    h('option', { value: 'url' }, '远程 URL'),
  );
  inputKindInput.value = 'text';

  const priorityInput = h('input', {
    type: 'number',
    name: 'priority',
    min: '0',
    max: '10000',
    step: '1',
    inputmode: 'numeric',
    value: String(DEFAULT_PRIORITY),
    'aria-label': '优先级',
    'data-radio-admin-field': 'priority',
  });
  priorityInput.value = String(DEFAULT_PRIORITY);

  const enabledInput = h('input', {
    type: 'checkbox',
    name: 'enabled',
    'aria-label': '启用来源',
    'data-radio-admin-field': 'enabled',
  });
  enabledInput.checked = true;

  const textInput = h('textarea', {
    name: 'text',
    rows: '6',
    placeholder: '粘贴 M3U 或 TXT 电台列表内容',
    spellcheck: 'false',
    'aria-label': '文本内容',
    'data-radio-admin-field': 'text',
  });

  const remoteUrlInput = h('input', {
    type: 'url',
    name: 'remoteUrl',
    autocomplete: 'off',
    inputmode: 'url',
    placeholder: '输入 M3U / TXT 的远程地址',
    'aria-label': '远程 URL',
    'data-radio-admin-field': 'remoteUrl',
  });

  const textField = h('label', {
    class: 'radio-admin-field radio-admin-field-wide',
    'data-radio-admin-role': 'text-field',
  }, h('span', {}, '文本内容'), textInput);

  const urlField = h('label', {
    class: 'radio-admin-field radio-admin-field-wide',
    'data-radio-admin-role': 'url-field',
  }, h('span', {}, '远程 URL'), remoteUrlInput);
  setHidden(urlField, true);

  const formGrid = h('div', { class: 'radio-admin-form-grid' },
    h('label', { class: 'radio-admin-field' }, h('span', {}, '来源名称'), nameInput),
    h('label', { class: 'radio-admin-field' }, h('span', {}, '输入类型'), inputKindInput),
    h('label', { class: 'radio-admin-field' }, h('span', {}, '优先级'), priorityInput),
    h('label', { class: 'radio-admin-check' }, enabledInput, h('span', {}, '启用来源')),
    textField,
    urlField,
  );

  const previewButton = h('button', {
    class: 'radio-admin-button',
    type: 'button',
    'data-radio-admin-action': 'preview',
  }, '预览');

  const createButton = h('button', {
    class: 'radio-admin-button radio-admin-button-primary',
    type: 'submit',
    'data-radio-admin-action': 'create',
  }, '提交导入');

  const formFeedback = h('p', {
    class: 'radio-admin-feedback',
    role: 'status',
    'aria-live': 'polite',
    'data-radio-admin-role': 'form-feedback',
    'data-radio-admin-tone': 'neutral',
  });

  const previewBox = h('section', {
    class: 'radio-admin-preview',
    'data-radio-admin-role': 'preview',
    'aria-label': '脱敏预览结果',
    'aria-live': 'polite',
  });
  setHidden(previewBox, true);

  const form = h('form', {
    class: 'radio-admin-import',
    'data-radio-admin-role': 'import-form',
    'aria-label': '导入电台来源',
  },
    h('div', { class: 'radio-admin-section-head' },
      h('h3', {}, '导入新来源'),
      h('p', { class: 'radio-admin-muted' }, '预览只展示脱敏统计，不会写入生效版本。'),
    ),
    formGrid,
    h('p', { class: 'radio-admin-hint' }, '支持 M3U / TXT。远程地址仅由服务端读取，不会出现在预览结果或来源列表中。'),
    h('div', { class: 'radio-admin-actions' }, previewButton, createButton),
    formFeedback,
    previewBox,
  );

  const reloadButton = h('button', {
    class: 'radio-admin-button radio-admin-button-secondary',
    type: 'button',
    'data-radio-admin-action': 'reload',
  }, '重新加载列表');

  const listFeedback = h('p', {
    class: 'radio-admin-feedback',
    role: 'status',
    'aria-live': 'polite',
    'data-radio-admin-role': 'list-feedback',
    'data-radio-admin-tone': 'neutral',
  });

  const list = h('div', {
    class: 'radio-admin-list',
    'data-radio-admin-role': 'list',
    'aria-live': 'polite',
  });
  list.replaceChildren(h('p', { class: 'radio-admin-empty' }, '正在加载电台来源…'));

  const sourcesSection = h('section', {
    class: 'radio-admin-sources',
    'aria-label': '电台来源列表',
  },
    h('div', { class: 'radio-admin-toolbar' },
      h('div', {},
        h('h3', {}, '来源列表'),
        h('p', { class: 'radio-admin-muted' }, '启停立即影响公开目录；仅支持刷新的来源显示刷新按钮。'),
      ),
      reloadButton,
    ),
    listFeedback,
    list,
  );

  const syncRoot = h('div', {
    class: 'radio-admin-sync',
    'data-radio-admin-role': 'source-sync',
  });

  const editNameInput = h('input', {
    type: 'text',
    name: 'editName',
    autocomplete: 'off',
    'aria-label': '编辑来源名称',
    'data-radio-admin-edit-field': 'name',
  });
  const editPriorityInput = h('input', {
    type: 'number',
    name: 'editPriority',
    min: '0',
    max: '10000',
    step: '1',
    inputmode: 'numeric',
    'aria-label': '编辑优先级',
    'data-radio-admin-edit-field': 'priority',
  });
  const editEnabledInput = h('input', {
    type: 'checkbox',
    name: 'editEnabled',
    'aria-label': '编辑启用状态',
    'data-radio-admin-edit-field': 'enabled',
  });
  const editSub = h('p', { class: 'section-sub', id: 'radio-edit-sub' }, '修改名称、优先级和启停状态。');
  const editError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const editCancel = h('button', {
    type: 'button',
    class: 'radio-admin-button radio-admin-button-secondary',
    'data-radio-admin-action': 'edit-cancel',
  }, '取消');
  const editSave = h('button', {
    type: 'submit',
    class: 'radio-admin-button radio-admin-button-primary',
  }, '保存修改');
  const editForm = h('form', {
    class: 'radio-admin-dialog',
    'data-radio-admin-role': 'edit-form',
    autocomplete: 'off',
  },
    h('div', { class: 'modal-head' },
      h('div', {},
        h('h3', { id: 'radio-edit-title' }, '编辑电台来源'),
        editSub)),
    h('div', { class: 'radio-admin-form-grid radio-admin-dialog-grid' },
      h('label', { class: 'radio-admin-field' }, h('span', {}, '来源名称'), editNameInput),
      h('label', { class: 'radio-admin-field' }, h('span', {}, '优先级'), editPriorityInput),
      h('label', { class: 'radio-admin-check' }, editEnabledInput, h('span', {}, '启用来源'))),
    editError,
    h('div', { class: 'modal-actions' }, editCancel, editSave));
  const editDialog = h('dialog', {
    class: 'modal',
    id: 'radio-edit-dialog',
    'aria-labelledby': 'radio-edit-title',
  }, editForm);

  const contentTextarea = h('textarea', {
    rows: '8',
    placeholder: '粘贴新的 M3U / TXT 电台列表内容',
    spellcheck: 'false',
    'aria-label': '新的电台内容',
    'data-radio-admin-edit-field': 'content',
  });
  const contentSub = h('p', { class: 'section-sub', id: 'radio-content-sub' }, '保存后生成新版本，校验失败时旧版本继续生效。');
  const contentError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const contentPreviewBox = h('section', {
    class: 'radio-admin-preview',
    'data-radio-admin-role': 'content-preview',
    'aria-live': 'polite',
  });
  setHidden(contentPreviewBox, true);
  const contentCancel = h('button', {
    type: 'button',
    class: 'radio-admin-button radio-admin-button-secondary',
    'data-radio-admin-action': 'content-cancel',
  }, '取消');
  const contentPreviewButton = h('button', {
    type: 'button',
    class: 'radio-admin-button radio-admin-button-secondary',
    'data-radio-admin-action': 'content-preview',
  }, '预览');
  const contentSaveButton = h('button', {
    type: 'submit',
    class: 'radio-admin-button radio-admin-button-primary',
  }, '保存新版本');
  const contentForm = h('form', {
    class: 'radio-admin-dialog',
    'data-radio-admin-role': 'content-form',
    autocomplete: 'off',
  },
    h('div', { class: 'modal-head' },
      h('div', {},
        h('h3', { id: 'radio-content-title' }, '更新电台内容'),
        contentSub)),
    h('label', { class: 'radio-admin-field radio-admin-field-wide' },
      h('span', {}, '新内容'),
      contentTextarea),
    h('p', { class: 'radio-admin-hint' }, '先预览再保存；页面只展示脱敏统计，不显示上游地址或请求头。'),
    h('div', { class: 'radio-admin-card-actions' }, contentPreviewButton, contentSaveButton),
    contentError,
    contentPreviewBox,
    h('div', { class: 'modal-actions' }, contentCancel));
  const contentDialog = h('dialog', {
    class: 'modal modal-wide',
    id: 'radio-content-dialog',
    'aria-labelledby': 'radio-content-title',
  }, contentForm);

  const urlInput = h('input', {
    type: 'url',
    name: 'newRemoteUrl',
    autocomplete: 'off',
    inputmode: 'url',
    placeholder: '输入新的 HTTPS M3U / TXT 地址',
    'aria-label': '新的远程 URL',
    'data-radio-admin-edit-field': 'remoteUrl',
  });
  const urlMessage = h('p', { class: 'radio-admin-muted' }, '');
  const urlError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const urlCancel = h('button', {
    type: 'button',
    class: 'radio-admin-button radio-admin-button-secondary',
    'data-radio-admin-action': 'url-cancel',
  }, '取消');
  const urlConfirm = h('button', {
    type: 'button',
    class: 'radio-admin-button radio-admin-button-primary',
    'data-radio-admin-action': 'url-confirm',
  }, '验证并更换');
  const urlDialog = h('dialog', {
    class: 'modal',
    id: 'radio-url-dialog',
    'aria-labelledby': 'radio-url-title',
  },
    h('div', { class: 'radio-admin-dialog' },
      h('div', { class: 'modal-head' },
        h('div', {},
          h('h3', { id: 'radio-url-title' }, '更换远程地址'),
          h('p', { class: 'section-sub' }, '服务端先获取并完整校验新地址，成功后切换版本和地址。'))),
      urlMessage,
      h('label', { class: 'radio-admin-field radio-admin-field-wide' },
        h('span', {}, '新的远程 URL'),
        urlInput),
      h('p', { class: 'radio-admin-hint' }, '页面不会回显当前上游地址；失败时旧版本与旧地址保持不变。'),
      urlError,
      h('div', { class: 'modal-actions' }, urlCancel, urlConfirm)));

  const deleteMessage = h('p', { class: 'radio-admin-muted' }, '');
  const deleteError = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const deleteCancel = h('button', {
    type: 'button',
    class: 'radio-admin-button radio-admin-button-secondary',
    'data-radio-admin-action': 'delete-cancel',
  }, '取消');
  const deleteConfirm = h('button', {
    type: 'button',
    class: 'radio-admin-button radio-admin-button-danger',
    'data-radio-admin-action': 'delete-confirm',
  }, '确认删除');
  const deleteDialog = h('dialog', {
    class: 'modal',
    id: 'radio-delete-dialog',
    'aria-labelledby': 'radio-delete-title',
  },
    h('div', { class: 'radio-admin-dialog' },
      h('div', { class: 'modal-head' },
        h('div', {},
          h('h3', { id: 'radio-delete-title' }, '删除电台来源'),
          h('p', { class: 'section-sub' }, '此操作不可撤销。'))),
      deleteMessage,
      deleteError,
      h('div', { class: 'modal-actions' }, deleteCancel, deleteConfirm)));

  panel.append(heading, guide, syncRoot, form, sourcesSection, editDialog, contentDialog, urlDialog, deleteDialog);
  root.replaceChildren(panel);
  if (syncRoot) {
    syncCleanup = mountSourceConfigSync(syncRoot, {
      h,
      apiRequest,
      scope: 'radio',
      onImported: async () => {
        if (!alive()) return;
        await loadSources({
          successMessage: '电台配置包已导入。',
          failurePrefix: '配置包已导入，但刷新列表失败：',
        });
      },
    });
  }

  function setFeedback(node, message, tone = 'neutral') {
    if (!node) return;
    node.textContent = String(message ?? '');
    node.setAttribute?.('data-radio-admin-tone', tone);
  }

  function setDialogError(node, message) {
    if (!node) return;
    node.textContent = message ? String(message) : '';
    setHidden(node, !message);
  }

  function openDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) {
        try { dialog.showModal(); return; } catch { /* fall back to open attribute */ }
      } else {
        return;
      }
    }
    dialog.setAttribute?.('open', '');
  }

  function closeDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) {
      try { dialog.close(); return; } catch { /* fall through */ }
    }
    dialog.removeAttribute?.('open');
  }

  function updateDialogButtons() {
    setDisabled(editSave, editBusy || !editTarget);
    setDisabled(contentPreviewButton, contentPreviewBusy || contentSaveBusy || !contentTarget);
    const contentReady = Boolean(
      contentTarget && contentPreview && contentPreviewSig === String(contentTextarea.value || ''),
    );
    setDisabled(contentSaveButton, contentPreviewBusy || contentSaveBusy || !contentReady);
    setDisabled(deleteConfirm, deleteBusy || !deleteTarget);
    setDisabled(urlConfirm, urlBusy || !urlTarget);
    setDisabled(urlInput, urlBusy || !urlTarget);
  }

  function invalidateContentPreview() {
    contentPreview = null;
    contentPreviewSig = '';
    setHidden(contentPreviewBox, true);
    contentPreviewBox.replaceChildren();
    setDialogError(contentError, '');
    updateDialogButtons();
  }

  function sourceById(id) {
    return sources.find(item => item.id === id) || null;
  }

  function openEditDialog(source) {
    if (!source) return;
    editTarget = source;
    editNameInput.value = source.name;
    editPriorityInput.value = String(source.priority ?? DEFAULT_PRIORITY);
    editEnabledInput.checked = Boolean(source.enabled);
    editSub.textContent = source.builtin
      ? '内置种子来源可编辑名称、优先级和启停状态；不可删除、更新内容或更换地址。'
      : source.inputKind === 'url'
        ? '可修改名称、优先级和启停状态；远程地址请使用“更换地址”单独验证替换。'
        : '修改只影响当前环境，不会改动历史版本或用户收藏。';
    setDialogError(editError, '');
    updateDialogButtons();
    openDialog(editDialog);
    editNameInput.focus?.();
  }

  async function saveEdit() {
    if (!alive() || !editTarget || editBusy) return;
    const source = editTarget;
    const name = cleanLabel(editNameInput.value);
    if (!name) {
      setDialogError(editError, '请输入来源名称。');
      editNameInput.focus?.();
      return;
    }
    const priorityRaw = String(editPriorityInput.value ?? '').trim();
    const priority = priorityRaw === '' ? DEFAULT_PRIORITY : Number(priorityRaw);
    if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
      setDialogError(editError, '优先级必须是 0–10000 的整数。');
      editPriorityInput.focus?.();
      return;
    }
    editBusy = true;
    updateDialogButtons();
    setDialogError(editError, '');
    try {
      await request('/api/admin/radio/sources/' + encodeURIComponent(source.id), {
        method: 'PATCH',
        body: {
          name,
          priority,
          enabled: Boolean(editEnabledInput.checked),
        },
      });
      if (!alive()) return;
      closeDialog(editDialog);
      editTarget = null;
      const loaded = await loadSources({ failurePrefix: '来源已修改，但刷新列表失败：' });
      if (!alive()) return;
      if (loaded) setFeedback(listFeedback, '已更新来源“' + redactUrls(name, '来源') + '”。', 'success');
    } catch (error) {
      if (alive()) setDialogError(editError, '保存失败：' + errorText(error, '请稍后重试。'));
    } finally {
      editBusy = false;
      if (alive()) updateDialogButtons();
    }
  }

  function openContentDialog(source) {
    if (!source || source.builtin || source.inputKind === 'url') return;
    contentTarget = source;
    contentTextarea.value = '';
    contentSub.textContent = '来源：' + source.name + ' · 保存后生成新版本，校验失败时旧版本继续生效。';
    invalidateContentPreview();
    openDialog(contentDialog);
    contentTextarea.focus?.();
  }

  async function previewContent() {
    if (!alive() || !contentTarget || contentPreviewBusy || contentSaveBusy) return;
    const text = String(contentTextarea.value || '');
    if (!text.trim()) {
      setDialogError(contentError, '请粘贴新的电台 M3U / TXT 内容。');
      contentTextarea.focus?.();
      return;
    }
    contentPreviewBusy = true;
    updateDialogButtons();
    setDialogError(contentError, '');
    try {
      const data = await request('/api/admin/radio/preview', {
        method: 'POST',
        body: { inputKind: 'text', text },
      });
      if (!alive() || !contentTarget) return;
      contentPreview = normalizePreview(data);
      contentPreviewSig = text;
      renderPreview(contentPreview, contentPreviewBox);
      setHidden(contentPreviewBox, false);
    } catch (error) {
      if (!alive()) return;
      contentPreview = null;
      contentPreviewSig = '';
      setHidden(contentPreviewBox, true);
      contentPreviewBox.replaceChildren();
      setDialogError(contentError, '预览失败：' + errorText(error, '请检查内容后重试。'));
    } finally {
      contentPreviewBusy = false;
      if (alive()) updateDialogButtons();
    }
  }

  async function saveContent() {
    if (!alive() || !contentTarget || contentSaveBusy || contentPreviewBusy) return;
    const text = String(contentTextarea.value || '');
    if (!contentPreview || contentPreviewSig !== text) {
      setDialogError(contentError, '请先预览当前内容，再保存新版本。');
      return;
    }
    const source = contentTarget;
    contentSaveBusy = true;
    updateDialogButtons();
    setDialogError(contentError, '');
    try {
      await request('/api/admin/radio/sources/' + encodeURIComponent(source.id) + '/content', {
        method: 'POST',
        body: { text },
      });
      if (!alive()) return;
      closeDialog(contentDialog);
      contentTarget = null;
      contentPreview = null;
      contentPreviewSig = '';
      const loaded = await loadSources({ failurePrefix: '内容已保存，但刷新列表失败：' });
      if (!alive()) return;
      if (loaded) setFeedback(listFeedback, '已为来源“' + redactUrls(source.name, '来源') + '”保存新版本。', 'success');
    } catch (error) {
      if (alive()) setDialogError(contentError, '保存失败：' + errorText(error, '请稍后重试。'));
    } finally {
      contentSaveBusy = false;
      if (alive()) updateDialogButtons();
    }
  }

  function openUrlDialog(source) {
    if (!source || source.builtin || source.inputKind !== 'url') return;
    urlTarget = source;
    urlInput.value = '';
    urlMessage.textContent = '来源：“' + source.name +
      '”。输入新的 HTTPS 地址；服务端会先获取并完整校验，成功后才切换版本和地址，失败时旧版本与旧地址保持不变。';
    setDialogError(urlError, '');
    updateDialogButtons();
    openDialog(urlDialog);
    urlInput.focus?.();
  }

  async function replaceUrl() {
    if (!alive() || !urlTarget || urlBusy) return;
    const source = urlTarget;
    const remoteUrl = String(urlInput.value || '').trim();
    if (!remoteUrl) {
      setDialogError(urlError, '请输入新的远程地址。');
      urlInput.focus?.();
      return;
    }
    urlBusy = true;
    updateDialogButtons();
    setDialogError(urlError, '');
    try {
      await request('/api/admin/radio/sources/' + encodeURIComponent(source.id) + '/url', {
        method: 'POST',
        body: { remoteUrl },
      });
      if (!alive()) return;
      closeDialog(urlDialog);
      urlInput.value = '';
      urlTarget = null;
      const loaded = await loadSources({ failurePrefix: '地址已更新，但刷新列表失败：' });
      if (!alive()) return;
      if (loaded) setFeedback(listFeedback, '已更新来源“' + redactUrls(source.name, '来源') + '”的远程地址并生成新版本。', 'success');
    } catch (error) {
      if (alive()) setDialogError(urlError, '更换地址失败：' + errorText(error, '请检查地址后重试。'));
    } finally {
      urlBusy = false;
      if (alive()) updateDialogButtons();
    }
  }

  function openDeleteDialog(source) {
    if (!source || source.builtin) return;
    deleteTarget = source;
    deleteMessage.textContent = '将删除“' + source.name + '”及其全部版本快照（' +
      formatCount(source.stationCount) + ' 个电台、' + formatCount(source.streamCount) +
      ' 条线路）。删除后不可恢复；不影响另一环境、账号收藏或最近收听记录。';
    setDialogError(deleteError, '');
    updateDialogButtons();
    openDialog(deleteDialog);
  }

  async function deleteSource() {
    if (!alive() || !deleteTarget || deleteBusy) return;
    const source = deleteTarget;
    deleteBusy = true;
    updateDialogButtons();
    setDialogError(deleteError, '');
    try {
      await request('/api/admin/radio/sources/' + encodeURIComponent(source.id), {
        method: 'DELETE',
      });
      if (!alive()) return;
      closeDialog(deleteDialog);
      deleteTarget = null;
      const loaded = await loadSources({ failurePrefix: '来源已删除，但刷新列表失败：' });
      if (!alive()) return;
      if (loaded) setFeedback(listFeedback, '已删除来源“' + redactUrls(source.name, '来源') + '”。', 'success');
    } catch (error) {
      if (alive()) setDialogError(deleteError, '删除失败：' + errorText(error, '请稍后重试。'));
    } finally {
      deleteBusy = false;
      if (alive()) updateDialogButtons();
    }
  }

  function syncKindFields() {
    const kind = inputKindInput.value === 'url' ? 'url' : 'text';
    setHidden(textField, kind === 'url');
    setHidden(urlField, kind !== 'url');
  }

  function updateActionButtons() {
    const formBusy = previewBusy || createBusy;
    setDisabled(previewButton, formBusy);
    previewButton.textContent = previewBusy ? '预览中…' : '预览';
    setDisabled(createButton, formBusy);
    createButton.textContent = createBusy ? '导入中…' : '提交导入';
    setDisabled(reloadButton, listBusy);
    updateDialogButtons();
  }

  function invalidatePreview() {
    previewSeq += 1;
    setHidden(previewBox, true);
    previewBox.replaceChildren();
  }

  function inputSignature() {
    return JSON.stringify([
      nameInput.value || '',
      inputKindInput.value === 'url' ? 'url' : 'text',
      textInput.value || '',
      remoteUrlInput.value || '',
    ]);
  }

  function resetImportForm() {
    nameInput.value = '';
    inputKindInput.value = 'text';
    textInput.value = '';
    remoteUrlInput.value = '';
    priorityInput.value = String(DEFAULT_PRIORITY);
    enabledInput.checked = true;
    invalidatePreview();
    setFeedback(formFeedback, '', 'neutral');
    syncKindFields();
  }

  function request(path, options = {}) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) controllers.add(controller);
    const init = { ...options };
    if (controller) init.signal = controller.signal;
    let pending;
    try {
      pending = apiRequest(path, init);
    } catch (error) {
      if (controller) controllers.delete(controller);
      return Promise.reject(error);
    }
    if (!pending || typeof pending.then !== 'function') {
      if (controller) controllers.delete(controller);
      return Promise.resolve(pending);
    }
    // Observe settlement for controller cleanup without adding another async
    // layer to the caller's await chain.
    pending.then(
      () => { if (controller) controllers.delete(controller); },
      () => { if (controller) controllers.delete(controller); },
    );
    return pending;
  }

  function setSourceBusy(id) {
    const controls = sourceControls.get(id);
    if (!controls) return;
    const busy = pendingSources.has(id);
    for (const key of ['toggle', 'refresh', 'edit', 'content', 'url', 'delete']) {
      setDisabled(controls[key], busy);
    }
  }

  function sourceActionId(node) {
    return node?.getAttribute?.('data-radio-admin-source-id')
      || node?.getAttribute?.('data-source-id')
      || '';
  }

  function actionFrom(target) {
    let node = target;
    while (node && node !== panel) {
      const action = node.getAttribute?.('data-radio-admin-action');
      if (action) return { action, node };
      node = node.parentNode || node.parent || null;
    }
    return null;
  }

  function buildSourceCard(source) {
    const status = statusInfo(source.lastStatus);
    const toggle = h('input', {
      type: 'checkbox',
      role: 'switch',
      'aria-label': (source.enabled ? '停用来源：' : '启用来源：') + source.name,
      'aria-checked': String(source.enabled),
      'data-radio-admin-action': 'toggle',
      'data-radio-admin-source-id': source.id,
      'data-source-id': source.id,
    });
    toggle.checked = source.enabled;

    let refreshButton = null;
    if (source.canRefresh) {
      refreshButton = h('button', {
        class: 'radio-admin-button radio-admin-button-secondary',
        type: 'button',
        'aria-label': '刷新来源：' + source.name,
        'data-radio-admin-action': 'refresh',
        'data-radio-admin-source-id': source.id,
        'data-source-id': source.id,
      }, '刷新');
    }

    const editButton = h('button', {
      class: 'radio-admin-button radio-admin-button-secondary',
      type: 'button',
      'aria-label': '编辑来源：' + source.name,
      'data-radio-admin-action': 'edit',
      'data-radio-admin-source-id': source.id,
      'data-source-id': source.id,
    }, '编辑');

    let contentButton = null;
    if (!source.builtin && source.inputKind !== 'url') {
      contentButton = h('button', {
        class: 'radio-admin-button radio-admin-button-secondary',
        type: 'button',
        'aria-label': '更新内容：' + source.name,
        'data-radio-admin-action': 'content',
        'data-radio-admin-source-id': source.id,
        'data-source-id': source.id,
      }, '更新内容');
    }

    let urlButton = null;
    if (!source.builtin && source.inputKind === 'url') {
      urlButton = h('button', {
        class: 'radio-admin-button radio-admin-button-secondary',
        type: 'button',
        'aria-label': '更换远程地址：' + source.name,
        'data-radio-admin-action': 'url',
        'data-radio-admin-source-id': source.id,
        'data-source-id': source.id,
      }, '更换地址');
    }

    let deleteButton = null;
    if (!source.builtin) {
      deleteButton = h('button', {
        class: 'radio-admin-button radio-admin-button-danger',
        type: 'button',
        'aria-label': '删除来源：' + source.name,
        'data-radio-admin-action': 'delete',
        'data-radio-admin-source-id': source.id,
        'data-source-id': source.id,
      }, '删除');
    }

    sourceControls.set(source.id, {
      toggle,
      refresh: refreshButton,
      edit: editButton,
      content: contentButton,
      url: urlButton,
      delete: deleteButton,
    });
    if (pendingSources.has(source.id)) setSourceBusy(source.id);

    const badges = h('div', { class: 'radio-admin-badges' },
      h('span', { class: 'radio-admin-badge' }, kindLabel(source)),
      h('span', {
        class: 'radio-admin-badge radio-admin-badge-status',
        'data-radio-admin-status': status.key,
      }, source.enabled ? '已启用' : '已停用'),
    );

    const stats = h('dl', { class: 'radio-admin-stats' },
      h('div', { class: 'radio-admin-stat' }, h('dt', {}, '台数'), h('dd', {}, formatCount(source.stationCount))),
      h('div', { class: 'radio-admin-stat' }, h('dt', {}, '版本数'), h('dd', {}, formatCount(source.versionCount))),
      h('div', { class: 'radio-admin-stat' }, h('dt', {}, '优先级'), h('dd', {}, formatPriority(source.priority))),
      h('div', { class: 'radio-admin-stat' },
        h('dt', {}, '状态'),
        h('dd', { 'data-radio-admin-status': status.key }, status.label),
      ),
    );

    const children = [
      h('div', { class: 'radio-admin-card-head' },
        h('div', { class: 'radio-admin-card-title' },
          h('h3', {}, source.name),
          badges,
        ),
        h('label', { class: 'radio-admin-switch' },
          toggle,
          h('span', {}, '启用'),
        ),
      ),
      stats,
    ];
    if (source.lastError) {
      children.push(h('p', { class: 'radio-admin-card-error', role: 'note' }, '最近错误：' + source.lastError));
    }
    if (source.builtin) {
      children.push(h('p', { class: 'radio-admin-hint' },
        '内置种子来源可启停和编辑显示信息，但不可删除或更新内容。'));
    }
    const actionButtons = [refreshButton, contentButton, urlButton, editButton, deleteButton].filter(Boolean);
    if (actionButtons.length) {
      children.push(h('div', { class: 'radio-admin-card-actions' }, ...actionButtons));
    }

    return h('article', {
      class: 'radio-admin-card',
      'data-radio-admin-source': source.id,
      'data-radio-admin-source-id': source.id,
    }, ...children);
  }

  function renderSources() {
    sourceControls.clear();
    if (!sources.length) {
      list.replaceChildren(
        h('div', { class: 'radio-admin-empty' },
          h('strong', {}, '还没有电台来源'),
          h('p', {}, '在上方预览并导入 M3U / TXT 内容后会显示在这里。'),
        ),
      );
      return;
    }
    list.replaceChildren(...sources.map(buildSourceCard));
  }

  function renderPreview(preview, target = previewBox) {
    const stats = [
      ['格式', preview.format],
      ['台数', formatCount(preview.stationCount)],
      ['线路数', formatCount(preview.streamCount)],
      ['重复数', formatCount(preview.duplicateCount)],
      ['警告', formatCount(preview.warningCount)],
      ['样例行数', formatCount(preview.sampleCount)],
    ];
    const content = [
      h('div', { class: 'radio-admin-preview-head' },
        h('h4', {}, '脱敏预览结果'),
        h('span', { class: 'radio-admin-badge' }, '不展示上游地址'),
      ),
      h('dl', { class: 'radio-admin-preview-stats' },
        ...stats.map(([label, value]) => h('div', { class: 'radio-admin-stat' },
          h('dt', {}, label),
          h('dd', {}, value),
        )),
      ),
    ];

    if (preview.warningCount === null) {
      content.push(h('p', { class: 'radio-admin-hint' }, '服务端未返回警告信息。'));
    } else if (!preview.warnings.length) {
      content.push(h('p', { class: 'radio-admin-hint' }, '无警告。'));
    } else {
      const warningList = h('ul', { class: 'radio-admin-warnings' });
      for (const warning of preview.warnings.slice(0, MAX_WARNING_ROWS)) {
        warningList.append(h('li', {}, warning));
      }
      content.push(h('div', { class: 'radio-admin-warning-box' },
        h('h5', {}, '警告（' + formatCount(preview.warningCount) + '）'),
        warningList,
      ));
      if (preview.warnings.length > MAX_WARNING_ROWS) {
        content.push(h('p', { class: 'radio-admin-hint' }, '仅显示前 ' + MAX_WARNING_ROWS + ' 条警告。'));
      }
    }

    if (preview.sampleCount === null) {
      content.push(h('p', { class: 'radio-admin-hint' }, '服务端未返回样例信息。'));
    } else if (!preview.sample.length) {
      content.push(h('p', { class: 'radio-admin-hint' }, '没有样例行。'));
    } else {
      const sampleList = h('ul', { class: 'radio-admin-samples' });
      for (const item of preview.sample.slice(0, MAX_SAMPLE_ROWS)) {
        sampleList.append(h('li', {}, item.title + ' · ' + formatCount(item.streamCount) + ' 条线路'));
      }
      content.push(h('div', { class: 'radio-admin-sample-box' },
        h('h5', {}, '样例电台（样例行数：' + formatCount(preview.sampleCount) + '）'),
        sampleList,
      ));
      if (preview.sample.length > MAX_SAMPLE_ROWS) {
        content.push(h('p', { class: 'radio-admin-hint' }, '仅显示前 ' + MAX_SAMPLE_ROWS + ' 行样例。'));
      }
    }

    target.replaceChildren(...content);
    setHidden(target, false);
  }

  function collectPreviewInput() {
    const inputKind = inputKindInput.value === 'url' ? 'url' : 'text';
    const name = cleanLabel(nameInput.value);
    if (inputKind === 'url') {
      const remoteUrl = String(remoteUrlInput.value || '').trim();
      if (!remoteUrl) return { ok: false, message: '请输入远程 M3U / TXT 地址。', field: remoteUrlInput };
      const body = { inputKind: 'url', remoteUrl };
      if (name) body.name = name;
      return { ok: true, body };
    }
    const text = String(textInput.value || '');
    if (!text.trim()) return { ok: false, message: '请粘贴 M3U / TXT 文本内容。', field: textInput };
    const body = { inputKind: 'text', text };
    if (name) body.name = name;
    return { ok: true, body };
  }

  function collectCreateInput() {
    const inputKind = inputKindInput.value === 'url' ? 'url' : 'text';
    const name = cleanLabel(nameInput.value);
    if (!name) return { ok: false, message: '请输入来源名称。', field: nameInput };
    let content = '';
    if (inputKind === 'url') {
      content = String(remoteUrlInput.value || '').trim();
      if (!content) return { ok: false, message: '请输入远程 M3U / TXT 地址。', field: remoteUrlInput };
    } else {
      content = String(textInput.value || '');
      if (!content.trim()) return { ok: false, message: '请粘贴 M3U / TXT 文本内容。', field: textInput };
    }
    const priorityRaw = String(priorityInput.value ?? '').trim();
    const priority = priorityRaw === '' ? DEFAULT_PRIORITY : Number(priorityRaw);
    if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
      return { ok: false, message: '优先级必须是 0–10000 的整数。', field: priorityInput };
    }
    return {
      ok: true,
      name,
      body: {
        name,
        inputKind,
        ...(inputKind === 'url' ? { remoteUrl: content } : { text: content }),
        enabled: Boolean(enabledInput.checked),
        priority,
      },
    };
  }

  async function previewSource() {
    if (!alive() || previewBusy) return;
    const collected = collectPreviewInput();
    if (!collected.ok) {
      setFeedback(formFeedback, collected.message, 'error');
      collected.field?.focus?.();
      return;
    }
    const seq = ++previewSeq;
    const signature = inputSignature();
    previewBusy = true;
    updateActionButtons();
    setFeedback(formFeedback, '正在生成脱敏预览…', 'neutral');
    try {
      const data = await request('/api/admin/radio/preview', {
        method: 'POST',
        body: collected.body,
      });
      if (!alive() || seq !== previewSeq) return;
      if (signature !== inputSignature()) {
        invalidatePreview();
        setFeedback(formFeedback, '输入已更改，请重新预览。', 'neutral');
        return;
      }
      const preview = normalizePreview(data);
      renderPreview(preview);
      setFeedback(formFeedback, '预览完成，请核对脱敏结果后再提交导入。', 'success');
    } catch (error) {
      if (!alive() || seq !== previewSeq) return;
      invalidatePreview();
      setFeedback(formFeedback, '预览失败：' + errorText(error, '请检查输入后重试。'), 'error');
    } finally {
      previewBusy = false;
      if (alive()) updateActionButtons();
    }
  }

  async function createSource() {
    if (!alive() || createBusy) return;
    const collected = collectCreateInput();
    if (!collected.ok) {
      setFeedback(formFeedback, collected.message, 'error');
      collected.field?.focus?.();
      return;
    }
    const createdName = redactUrls(collected.name, '新来源');
    createBusy = true;
    updateActionButtons();
    setFeedback(formFeedback, '正在验证并导入来源…', 'neutral');
    try {
      await request('/api/admin/radio/sources', {
        method: 'POST',
        body: collected.body,
      });
      if (!alive()) return;
      resetImportForm();
      const loaded = await loadSources({ failurePrefix: '来源已导入，但刷新列表失败：' });
      if (!alive()) return;
      setFeedback(formFeedback, '已导入来源“' + createdName + '”。', 'success');
      if (loaded) setFeedback(listFeedback, '', 'neutral');
    } catch (error) {
      if (!alive()) return;
      setFeedback(formFeedback, '导入失败：' + errorText(error, '请检查输入后重试。'), 'error');
    } finally {
      createBusy = false;
      if (alive()) updateActionButtons();
    }
  }

  async function toggleSource(source, input) {
    if (!alive() || pendingSources.has(source.id)) return;
    const checked = Boolean(input.checked);
    const nextEnabled = checked === source.enabled ? !source.enabled : checked;
    pendingSources.add(source.id);
    setSourceBusy(source.id);
    try {
      await request('/api/admin/radio/sources/' + encodeURIComponent(source.id), {
        method: 'PATCH',
        body: { enabled: nextEnabled },
      });
      if (!alive()) return;
      source.enabled = nextEnabled;
      const controls = sourceControls.get(source.id);
      if (controls) {
        controls.toggle.checked = nextEnabled;
        controls.toggle.setAttribute?.('aria-checked', String(nextEnabled));
      }
      const loaded = await loadSources({ failurePrefix: '状态已更新，但刷新列表失败：' });
      if (!alive()) return;
      if (loaded) {
        setFeedback(listFeedback, nextEnabled
          ? '已启用来源“' + source.name + '”。'
          : '已停用来源“' + source.name + '”。', 'success');
      }
    } catch (error) {
      if (!alive()) return;
      const controls = sourceControls.get(source.id);
      if (controls) {
        controls.toggle.checked = source.enabled;
        controls.toggle.setAttribute?.('aria-checked', String(source.enabled));
      }
      setFeedback(listFeedback, '更新来源状态失败：' + errorText(error, '请稍后重试。'), 'error');
    } finally {
      pendingSources.delete(source.id);
      if (alive()) setSourceBusy(source.id);
    }
  }

  async function refreshSource(source) {
    if (!alive() || pendingSources.has(source.id)) return;
    if (!source.canRefresh || source.builtin) return;
    pendingSources.add(source.id);
    setSourceBusy(source.id);
    try {
      await request('/api/admin/radio/sources/' + encodeURIComponent(source.id) + '/refresh', {
        method: 'POST',
      });
      if (!alive()) return;
      const loaded = await loadSources({ failurePrefix: '来源已刷新，但刷新列表失败：' });
      if (!alive()) return;
      if (loaded) {
        setFeedback(listFeedback, '来源“' + source.name + '”已刷新，新版本已通过验证并生效。', 'success');
      }
    } catch (error) {
      if (!alive()) return;
      setFeedback(listFeedback, '刷新来源失败：' + errorText(error, '当前列表保持不变。'), 'error');
    } finally {
      pendingSources.delete(source.id);
      if (alive()) setSourceBusy(source.id);
    }
  }

  async function loadSources({ initial = false, successMessage = '', failurePrefix = '刷新列表失败：' } = {}) {
    if (!alive()) return false;
    const seq = ++listSeq;
    listBusy = true;
    updateActionButtons();
    if (initial && !hasLoadedList) {
      list.replaceChildren(h('p', { class: 'radio-admin-empty' }, '正在加载电台来源…'));
    }
    try {
      const payload = await request('/api/admin/radio/sources');
      if (!alive() || seq !== listSeq) return false;
      if (!payload || !Array.isArray(payload.sources)) {
        throw new Error('来源列表响应格式无效。');
      }
      sources = payload.sources.map(normalizeSource).filter(Boolean);
      hasLoadedList = true;
      renderSources();
      if (successMessage) setFeedback(listFeedback, successMessage, 'success');
      return true;
    } catch (error) {
      if (!alive() || seq !== listSeq) return false;
      const message = errorText(error, '加载电台来源失败。');
      if (!hasLoadedList) {
        setFeedback(listFeedback, '', 'neutral');
        list.replaceChildren(h('p', {
          class: 'radio-admin-empty radio-admin-error',
          role: 'alert',
        }, '无法加载来源列表：' + message));
      } else {
        // Keep the already-rendered list intact when a reload fails.
        setFeedback(listFeedback, failurePrefix + message, 'error');
      }
      return false;
    } finally {
      if (seq === listSeq) listBusy = false;
      if (alive()) updateActionButtons();
    }
  }

  function reloadSources() {
    if (!alive() || listBusy) return;
    setFeedback(listFeedback, '正在刷新来源列表…', 'neutral');
    void loadSources({
      successMessage: '来源列表已更新。',
      failurePrefix: '刷新列表失败：',
    });
  }

  function onClick(event) {
    if (!alive()) return;
    const hit = actionFrom(event?.target);
    if (!hit) return;
    if (hit.action === 'preview') {
      event.preventDefault?.();
      void previewSource();
    } else if (hit.action === 'create') {
      event.preventDefault?.();
      void createSource();
    } else if (hit.action === 'reload') {
      event.preventDefault?.();
      reloadSources();
    } else if (hit.action === 'refresh') {
      event.preventDefault?.();
      const source = sourceById(sourceActionId(hit.node));
      if (source) void refreshSource(source);
    } else if (hit.action === 'edit') {
      event.preventDefault?.();
      const source = sourceById(sourceActionId(hit.node));
      if (source) openEditDialog(source);
    } else if (hit.action === 'content') {
      event.preventDefault?.();
      const source = sourceById(sourceActionId(hit.node));
      if (source) openContentDialog(source);
    } else if (hit.action === 'url') {
      event.preventDefault?.();
      const source = sourceById(sourceActionId(hit.node));
      if (source) openUrlDialog(source);
    } else if (hit.action === 'delete') {
      event.preventDefault?.();
      const source = sourceById(sourceActionId(hit.node));
      if (source) openDeleteDialog(source);
    } else if (hit.action === 'edit-cancel') {
      event.preventDefault?.();
      closeDialog(editDialog);
      editTarget = null;
      updateDialogButtons();
    } else if (hit.action === 'content-cancel') {
      event.preventDefault?.();
      closeDialog(contentDialog);
      contentTarget = null;
      invalidateContentPreview();
    } else if (hit.action === 'content-preview') {
      event.preventDefault?.();
      void previewContent();
    } else if (hit.action === 'url-cancel') {
      event.preventDefault?.();
      closeDialog(urlDialog);
      urlInput.value = '';
      urlTarget = null;
      updateDialogButtons();
    } else if (hit.action === 'url-confirm') {
      event.preventDefault?.();
      void replaceUrl();
    } else if (hit.action === 'delete-cancel') {
      event.preventDefault?.();
      closeDialog(deleteDialog);
      deleteTarget = null;
      updateDialogButtons();
    } else if (hit.action === 'delete-confirm') {
      event.preventDefault?.();
      void deleteSource();
    }
  }

  function onSubmit(event) {
    if (!alive()) return;
    if (event?.target === editForm) {
      event.preventDefault?.();
      void saveEdit();
      return;
    }
    if (event?.target === contentForm) {
      event.preventDefault?.();
      void saveContent();
      return;
    }
    if (event?.target !== form && event?.target !== panel) return;
    event.preventDefault?.();
    void createSource();
  }

  function onChange(event) {
    if (!alive()) return;
    const target = event?.target;
    if (target === inputKindInput) {
      syncKindFields();
      invalidatePreview();
      setFeedback(formFeedback, '', 'neutral');
      return;
    }
    if (target === nameInput || target === textInput || target === remoteUrlInput || target === priorityInput) {
      invalidatePreview();
      setFeedback(formFeedback, '', 'neutral');
      return;
    }
    if (target === editNameInput || target === editPriorityInput || target === editEnabledInput) {
      setDialogError(editError, '');
      return;
    }
    if (target?.getAttribute?.('data-radio-admin-action') === 'toggle') {
      const id = sourceActionId(target);
      const source = sourceById(id);
      if (source) void toggleSource(source, target);
    }
  }

  function onInput(event) {
    if (!alive()) return;
    const target = event?.target;
    if (target === inputKindInput) syncKindFields();
    if (target === nameInput || target === inputKindInput || target === textInput
        || target === remoteUrlInput || target === priorityInput) {
      invalidatePreview();
      setFeedback(formFeedback, '', 'neutral');
    }
    if (target === contentTextarea) invalidateContentPreview();
    if (target === urlInput) setDialogError(urlError, '');
    if (target === editNameInput || target === editPriorityInput) setDialogError(editError, '');
  }

  panel.addEventListener('click', onClick);
  panel.addEventListener('change', onChange);
  panel.addEventListener('input', onInput);
  form.addEventListener('submit', onSubmit);
  editForm.addEventListener('submit', onSubmit);
  contentForm.addEventListener('submit', onSubmit);
  panel.addEventListener('submit', onSubmit);

  syncKindFields();
  updateActionButtons();
  void loadSources({ initial: true });

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    listSeq += 1;
    previewSeq += 1;
    for (const controller of controllers) {
      try { controller.abort(); } catch { /* ignore abort errors */ }
    }
    controllers.clear();
    panel.removeEventListener('click', onClick);
    panel.removeEventListener('change', onChange);
    panel.removeEventListener('input', onInput);
    form.removeEventListener('submit', onSubmit);
    editForm.removeEventListener('submit', onSubmit);
    contentForm.removeEventListener('submit', onSubmit);
    panel.removeEventListener('submit', onSubmit);
    if (typeof syncCleanup === 'function') {
      try { syncCleanup(); } catch { /* ignore cleanup failure */ }
    }
    syncCleanup = null;
    closeDialog(editDialog);
    closeDialog(contentDialog);
    closeDialog(urlDialog);
    closeDialog(deleteDialog);
    sources = [];
    sourceControls.clear();
    pendingSources.clear();
    root.replaceChildren();
  };

  return cleanup;
}
