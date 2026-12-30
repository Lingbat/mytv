// MyTV 0.17.2 — admin compatibility matrix mounted into the real admin shell.
// Reads same-origin GET /api/admin/pilot-matrix and renders the matrix.py admin
// payload plus the optional control-plane egress snapshot when present.

const ENDPOINT = '/api/admin/pilot-matrix';
const DIALOG_ID = 'pilot-matrix-dialog';
const STYLE_ID = 'pilot-matrix-style';
const mountedRoots = new WeakMap();

const STATUS_LABELS = { passed: '通过', partial: '部分覆盖', blocked: '阻断', failed: '失败', unknown: '未知' };
const FRESH_LABELS = {
  fresh: '证据有效', expired: '证据已过期', untimed: '时间未知', future: '时间在未来',
  untested: '未测', none: '无记录',
};
const TIME_LABELS = {
  valid: '有效', expired: '已过期，按未知', untimed: '无可靠时间，按未知', future: '时间在未来，按未知',
};
const PRECISION_LABELS = {
  date: '（仅日期，按 UTC 00:00 保守起算）', timestamp: '（文档明确时间）', unknown: '（时间未知）',
};
const FAILURE_TEXT = {
  unauthorized: '会话已失效，请重新登录管理员账号后重试。',
  denied: '需要管理员权限，已拒绝读取兼容矩阵。',
  invalid: '管理员兼容矩阵响应格式无效，已停止展示。',
  network: '无法读取管理员兼容矩阵，请稍后重试。',
};

const MATRIX_STYLE = `
.pilot-matrix-dialog{width:min(96vw,1180px);max-width:calc(100vw - 16px);max-height:calc(100dvh - 24px)}
.pilot-matrix-shell{display:grid;gap:14px;min-width:0;padding:18px 20px 20px}
.pilot-matrix-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.pilot-matrix-head h2{margin:0;font-size:1.18rem;line-height:1.35}
.pilot-matrix-head .section-sub{margin-top:4px;max-width:78ch}
.pilot-matrix-meta{margin:0;color:var(--text-muted);font-size:.78rem;line-height:1.6;overflow-wrap:anywhere}
.pilot-matrix-key{margin:4px 0 0;color:var(--text-faint);font-family:var(--font-mono);font-size:.72rem;line-height:1.5;overflow-wrap:anywhere}
.pilot-matrix-muted{color:var(--text-faint);font-size:.74rem;line-height:1.5;overflow-wrap:anywhere}
.pilot-matrix-downgrade{margin-top:4px;color:var(--amber);font-size:.73rem;line-height:1.45;overflow-wrap:anywhere}
.pilot-matrix-evidence{margin:8px 0 0;padding-left:18px;display:grid;gap:8px;overflow-wrap:anywhere}
.pilot-matrix-evidence li{min-width:0;overflow-wrap:anywhere}
.pilot-matrix-notes{margin:0;padding-left:18px;display:grid;gap:4px;color:var(--text-muted);font-size:.78rem;line-height:1.55;overflow-wrap:anywhere}
.pilot-matrix-notes-card{padding:12px 14px;border:1px solid var(--border);border-radius:12px;background:rgba(4,9,15,.22)}
.pilot-matrix-notes-title{margin:0 0 6px;font-size:.8rem;color:var(--text)}
.pilot-matrix-dialog .usage-sub{overflow-wrap:anywhere}
.pilot-matrix-dialog .badge[data-status="partial"]{color:#fcd34d;border-color:rgba(251,191,36,.3);background:rgba(251,191,36,.08)}
.pilot-matrix-dialog .audit-table td{vertical-align:top}
.pilot-matrix-dialog .audit-table td>*{min-width:0;max-width:100%}
.pilot-matrix-dialog .modal-actions{margin-top:0}
.pilot-matrix-egress-note{margin:4px 0 0;color:var(--text-faint);font-size:.74rem;line-height:1.5;overflow-wrap:anywhere}
.pilot-matrix-egress-grid{display:flex;flex-wrap:wrap;gap:6px 16px;margin:8px 0 0;padding:0;list-style:none;color:var(--text-muted);font-size:.76rem;line-height:1.5;overflow-wrap:anywhere}
.pilot-matrix-egress-table{margin:8px 0 0;font-size:.76rem}
@media (max-width:600px){
  .pilot-matrix-dialog{width:calc(100vw - 12px);max-width:calc(100vw - 12px);max-height:calc(100dvh - 12px)}
  .pilot-matrix-shell{padding:12px;gap:10px}
  .pilot-matrix-head h2{font-size:1.04rem}
  .pilot-matrix-dialog .audit-table td{grid-template-columns:minmax(54px,.3fr) minmax(0,1fr)}
}
`;

const EGRESS_SCHEMA = 'mytv.direct-egress.v1';
const EGRESS_SCOPE = 'control-handler-only';
const EGRESS_CIRCUIT_LABELS = { closed: '闭合（正常）', open: '已打开（熔断）', half_open: '半开（等待探测）' };
const EGRESS_OPERATION_LABELS = { plan: '签发计划', renew: '续租', stop: '停止租约' };
const EGRESS_OPERATION_KEYS = ['plan', 'renew', 'stop'];
const EGRESS_COUNTERS = [
  ['requests', '请求'],
  ['allowed', '放行'],
  ['completed', '完成'],
  ['failed', '失败'],
  ['killBlocked', '紧急停签拦截'],
  ['circuitBlocked', '熔断拦截'],
];
const EGRESS_GUARD_COUNTERS = [
  ['killBlocked', '紧急停签拦截'],
  ['circuitBlocked', '熔断拦截'],
  ['serverFailures', '5xx 响应'],
  ['exceptions', '异常'],
  ['circuitOpened', '熔断打开'],
  ['circuitProbes', '半开探测'],
];

function str(value, fallback = '—') {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return fallback;
}

function num(value, fallback = '—') {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback;
}

function pct(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value}%` : '—';
}

function finiteNumText(value, fallback = '未知') {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback;
}

function timestampText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value} ms` : '无';
}

function mediaFlowText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '未知（未采集）';
}

function isEgressSnapshot(value) {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value) &&
    value.schema === EGRESS_SCHEMA &&
    value.scope === EGRESS_SCOPE &&
    value.measurement && typeof value.measurement === 'object' && !Array.isArray(value.measurement) &&
    value.operations && typeof value.operations === 'object' && !Array.isArray(value.operations) &&
    value.guard && typeof value.guard === 'object' && !Array.isArray(value.guard) &&
    value.circuit && typeof value.circuit === 'object' && !Array.isArray(value.circuit),
  );
}

function statusLabel(value) {
  return STATUS_LABELS[value] || '未知';
}

function freshLabel(value) {
  return FRESH_LABELS[value] || '未知';
}

function sampleText(samples) {
  if (!samples || typeof samples !== 'object') return '无样本记录';
  const fields = [
    ['fixed', '固定'], ['recorded', '已记录'], ['passed', '通过'], ['blocked', '阻断'],
    ['failed', '失败'], ['exited', '退出'], ['unrecorded', '未覆盖'],
  ];
  const parts = [];
  for (const [key, label] of fields) {
    if (typeof samples[key] === 'number' && Number.isFinite(samples[key])) parts.push(`${label} ${samples[key]}`);
  }
  return parts.length ? parts.join(' / ') : '无样本记录';
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function make(doc, tag, attrs, ...children) {
  const node = doc.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = String(value);
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'on') {
        for (const [eventName, handler] of Object.entries(value)) node.addEventListener(eventName, handler);
      } else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) { child.forEach(append); return; }
    node.appendChild(child && typeof child === 'object' ? child : doc.createTextNode(String(child)));
  };
  children.forEach(append);
  return node;
}

function isAdminPayload(data) {
  return Boolean(
    data && typeof data === 'object' &&
    data.view === 'admin' &&
    Array.isArray(data.rows) && Array.isArray(data.sources) && Array.isArray(data.terminals),
  );
}

export function mountAdminMatrix(root, options = {}) {
  if (!root || typeof root.querySelector !== 'function') return () => {};
  if (!root.querySelector('#admin-panel')) return () => {};
  if (mountedRoots.has(root)) return mountedRoots.get(root);

  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') return () => {};

  let cleaned = false;
  let dialogOpen = false;
  let controller = null;
  let requestToken = 0;
  let currentPayload = null;
  let sourceFilter = 'all';
  let terminalFilter = 'all';
  let opener = null;

  const fetchImpl = () => {
    if (typeof options.fetchImpl === 'function') return options.fetchImpl;
    const viewFetch = root.ownerDocument && root.ownerDocument.defaultView && root.ownerDocument.defaultView.fetch;
    if (typeof viewFetch === 'function') return viewFetch.bind(root.ownerDocument.defaultView);
    if (typeof globalThis.fetch === 'function') return globalThis.fetch.bind(globalThis);
    return null;
  };

  // Admin entry: reuse the existing admin-nav / admin-tab styles.
  const entry = make(doc, 'button', {
    type: 'button', id: 'pilot-matrix-open', class: 'admin-tab pilot-matrix-entry',
    'data-testid': 'pilot-matrix-open', 'aria-haspopup': 'dialog', 'aria-controls': DIALOG_ID,
    title: '查看来源与终端兼容矩阵',
  },
    make(doc, 'span', { class: 'admin-tab-icon', 'aria-hidden': 'true', text: '矩' }),
    make(doc, 'span', { class: 'admin-tab-text' },
      make(doc, 'span', { class: 'admin-tab-label', text: '兼容矩阵' }),
      make(doc, 'span', { class: 'admin-tab-desc', text: '来源 / 终端限制与证据' })));
  const entryHost = root.querySelector('.admin-nav') || root;
  entryHost.appendChild(entry);

  // Native dialog shell. Existing modal/card/table/badge/feedback classes carry the theme.
  const title = make(doc, 'h2', { id: 'pilot-matrix-title', tabindex: '-1', text: '兼容矩阵' });
  const statusBox = make(doc, 'p', { id: 'pilot-matrix-status', class: 'feedback is-info', role: 'status', 'aria-live': 'polite', text: '正在读取管理员兼容矩阵…' });
  const errorMessage = make(doc, 'p', { id: 'pilot-matrix-error-message', class: 'feedback is-error', role: 'alert', tabindex: '-1' });
  const retryButton = make(doc, 'button', { type: 'button', id: 'pilot-matrix-retry', class: 'btn btn-soft', text: '重试' });
  const errorState = make(doc, 'div', { id: 'pilot-matrix-error-state', hidden: true },
    errorMessage,
    make(doc, 'div', { class: 'modal-actions' }, retryButton,
      make(doc, 'button', { type: 'button', class: 'btn btn-ghost', text: '关闭', on: { click: () => closeDialog(true) } })));

  const summaryBox = make(doc, 'div', { id: 'pilot-matrix-summary', class: 'usage-top', 'aria-label': '固定分母与覆盖摘要' });
  const metaBox = make(doc, 'p', { id: 'pilot-matrix-meta', class: 'pilot-matrix-meta' });
  const warningBox = make(doc, 'p', { id: 'pilot-matrix-warning', class: 'feedback is-error', role: 'status', hidden: true });
  const sourceSelect = make(doc, 'select', { id: 'pilot-matrix-source', name: 'source' });
  const terminalSelect = make(doc, 'select', { id: 'pilot-matrix-terminal', name: 'terminal' });
  const refreshButton = make(doc, 'button', { type: 'button', id: 'pilot-matrix-refresh', class: 'btn btn-soft', text: '刷新状态' });
  const filters = make(doc, 'div', { class: 'form-grid', role: 'group', 'aria-label': '矩阵筛选' },
    make(doc, 'label', { class: 'audit-filter-field', for: 'pilot-matrix-source' },
      make(doc, 'span', { text: '来源（来源版本 / 内容入口）' }), sourceSelect),
    make(doc, 'label', { class: 'audit-filter-field', for: 'pilot-matrix-terminal' },
      make(doc, 'span', { text: '终端（设备族 / 播放内核）' }), terminalSelect),
    make(doc, 'div', { class: 'audit-filter-actions' }, refreshButton));
  const countBox = make(doc, 'p', { id: 'pilot-matrix-count', class: 'pilot-matrix-meta', role: 'status', 'aria-live': 'polite' });
  const rowsBody = make(doc, 'tbody', { id: 'pilot-matrix-rows' });
  const table = make(doc, 'table', { class: 'data-table audit-table', 'aria-label': '兼容矩阵明细' },
    make(doc, 'thead', null,
      make(doc, 'tr', null,
        make(doc, 'th', { scope: 'col', text: '四维行键' }),
        make(doc, 'th', { scope: 'col', text: '状态' }),
        make(doc, 'th', { scope: 'col', text: '原因' }),
        make(doc, 'th', { scope: 'col', text: '样本限制' }),
        make(doc, 'th', { scope: 'col', text: '证据时间 / 失效' }),
        make(doc, 'th', { scope: 'col', text: '管理员详情' }))),
    rowsBody);
  const tableWrap = make(doc, 'div', { class: 'table-scroll' }, table);
  const notesBox = make(doc, 'div', { id: 'pilot-matrix-notes' });
  const egressBox = make(doc, 'section', { id: 'pilot-matrix-egress', class: 'pilot-matrix-notes-card pilot-matrix-egress', 'aria-label': '控制面观测', hidden: true });
  const contentBox = make(doc, 'div', { id: 'pilot-matrix-content', hidden: true },
    summaryBox, metaBox, warningBox, filters, countBox, tableWrap, egressBox, notesBox);
  const closeButton = make(doc, 'button', { type: 'button', id: 'pilot-matrix-close', class: 'btn btn-ghost btn-sm', 'aria-label': '关闭兼容矩阵', text: '关闭' });
  const styleNode = make(doc, 'style', { id: STYLE_ID, text: MATRIX_STYLE });
  const dialog = make(doc, 'dialog', {
    id: DIALOG_ID, class: 'modal modal-wide pilot-matrix-dialog',
    'aria-labelledby': 'pilot-matrix-title', 'aria-describedby': 'pilot-matrix-desc',
  },
    styleNode,
    make(doc, 'div', { class: 'pilot-matrix-shell' },
      make(doc, 'div', { class: 'modal-head pilot-matrix-head' },
        make(doc, 'div', null,
          make(doc, 'p', { class: 'eyebrow', text: 'ADMIN · 0.17.2' }),
          title,
          make(doc, 'p', { id: 'pilot-matrix-desc', class: 'section-sub', text: '仅管理员可见：按来源与终端查看样本限制、最近结果和失效时间；过期、无时间或未来时间一律按未知处理。' })),
        closeButton),
      statusBox, contentBox, errorState));
  root.appendChild(dialog);

  function isCurrent(token, ctrl) {
    if (cleaned || token !== requestToken || (ctrl && ctrl.signal.aborted === true)) return false;
    if (root.isConnected === false || dialog.isConnected === false) return false;
    return true;
  }

  function abortRequest() {
    requestToken += 1;
    const active = controller;
    controller = null;
    if (active && typeof active.abort === 'function') {
      try { active.abort(); } catch { /* ignore abort errors */ }
    }
  }

  function clearRenderedData() {
    currentPayload = null;
    clearNode(summaryBox);
    clearNode(rowsBody);
    clearNode(egressBox);
    clearNode(notesBox);
    egressBox.hidden = true;
    egressBox.removeAttribute('data-egress-state');
    egressBox.removeAttribute('data-circuit-state');
    metaBox.textContent = '';
    metaBox.removeAttribute('data-generated-at');
    warningBox.textContent = '';
    warningBox.hidden = true;
    countBox.textContent = '';
    countBox.removeAttribute('data-visible-count');
    countBox.removeAttribute('data-unknown-count');
    errorState.hidden = true;
    errorState.removeAttribute('data-error-kind');
    errorState.removeAttribute('data-error-status');
  }

  function showLoading() {
    clearRenderedData();
    contentBox.hidden = true;
    statusBox.hidden = false;
    statusBox.className = 'feedback is-info';
    statusBox.textContent = '正在读取管理员兼容矩阵…';
  }

  function showFailure(kind, status) {
    clearRenderedData();
    contentBox.hidden = true;
    statusBox.hidden = true;
    errorState.hidden = false;
    errorState.setAttribute('data-error-kind', kind);
    if (status) errorState.setAttribute('data-error-status', String(status));
    errorMessage.textContent = FAILURE_TEXT[kind] || `读取管理员兼容矩阵失败（HTTP ${status || '未知'}）。`;
    retryButton.hidden = false;
    try { if (dialog.open && typeof errorMessage.focus === 'function') errorMessage.focus(); } catch { /* ignore focus failures */ }
  }

  function addMetric(metric, label, value, note) {
    summaryBox.appendChild(make(doc, 'div', { class: 'usage-stat', 'data-metric': metric },
      make(doc, 'span', { class: 'usage-label', text: label }),
      make(doc, 'strong', { class: 'usage-value', text: value }),
      make(doc, 'span', { class: 'usage-sub', text: note })));
  }

  function renderSummary(data, denominator) {
    const s = data.summary && typeof data.summary === 'object' ? data.summary : {};
    const d = s.direct && typeof s.direct === 'object' ? s.direct : {};
    const l = s.legacy && typeof s.legacy === 'object' ? s.legacy : {};
    addMetric('fixed', '固定分母', `${denominator} 个组合`, '来源版本 × 内容入口 × 设备族 × 播放内核');
    addMetric('coverage', '直连采样覆盖', `${num(d.sample_covered)} / ${denominator}`, `${pct(d.sample_coverage_pct)} 固定组合`);
    addMetric('passed', '直连全组通过', `${num(d.passed)} / ${denominator}`, `${num(d.partial)} 部分覆盖 · ${num(d.blocked)} 阻断`);
    addMetric('unknown', '未知组合', `${num(d.unknown)} / ${denominator}`, `${pct(d.unknown_pct)} 固定组合`);
    addMetric('known', '直连已有结论', `${num(d.conclusion_known)} / ${denominator}`, '非未知的组合');
    const legacyDenominator = num(l.denominator, String(denominator));
    addMetric('legacy-coverage', '旧路径采样', `${num(l.sampled)} / ${legacyDenominator}`, `${pct(l.coverage_pct)} 覆盖`);
    addMetric('legacy-unknown', '旧路径未知', `${num(l.unknown)} / ${legacyDenominator}`, `${pct(l.unknown_pct)} 固定组合`);
  }

  function renderMeta(data) {
    const policy = data.policy && typeof data.policy === 'object' ? data.policy : {};
    const bits = [`生成时间 ${str(data.generated_at, '未知')}`];
    if (typeof policy.ttl_hours === 'number' && Number.isFinite(policy.ttl_hours)) {
      bits.push(`证据 TTL ${policy.ttl_hours} 小时`);
    }
    if (policy.local_demo_only === true) bits.push('非生产样本，不计入生产统计');
    bits.push('过期、无时间或未来时间一律按未知处理');
    if (policy.date_only_semantics === 'utc_start_of_day') bits.push('仅日期按 UTC 00:00 保守起算');
    metaBox.textContent = `${bits.join('；')}。`;
    if (typeof data.generated_at === 'string') metaBox.setAttribute('data-generated-at', data.generated_at);
  }

  function setSelectOptions(select, allLabel, items) {
    clearNode(select);
    select.appendChild(make(doc, 'option', { value: 'all', text: allLabel }));
    for (const item of items) {
      if (!item || typeof item !== 'object' || item.id === null || item.id === undefined) continue;
      select.appendChild(make(doc, 'option', { value: String(item.id), text: str(item.label, String(item.id)) }));
    }
  }

  function hasOption(select, value) {
    if (value === 'all') return true;
    return Array.from(select.querySelectorAll('option')).some((option) => option.value === value);
  }

  function renderFilters(data) {
    setSelectOptions(sourceSelect, '全部来源', data.sources);
    setSelectOptions(terminalSelect, '全部终端', data.terminals);
    if (!hasOption(sourceSelect, sourceFilter)) sourceFilter = 'all';
    if (!hasOption(terminalSelect, terminalFilter)) terminalFilter = 'all';
    sourceSelect.value = sourceFilter;
    terminalSelect.value = terminalFilter;
  }

  function renderWarning(errors) {
    if (Array.isArray(errors) && errors.length) {
      warningBox.textContent = `部分证据读取失败，相关组合保持未知：${errors.join('、')}`;
      warningBox.hidden = false;
    } else {
      warningBox.textContent = '';
      warningBox.hidden = true;
    }
  }

  function renderNotes(notes) {
    clearNode(notesBox);
    const list = Array.isArray(notes) ? notes.filter((item) => typeof item === 'string' && item.trim()) : [];
    if (!list.length) { notesBox.hidden = true; return; }
    notesBox.hidden = false;
    const ul = make(doc, 'ul', { class: 'pilot-matrix-notes' });
    for (const note of list) ul.appendChild(make(doc, 'li', { text: note }));
    notesBox.appendChild(make(doc, 'section', { class: 'pilot-matrix-notes-card', 'aria-label': '口径与限制' },
      make(doc, 'h3', { class: 'pilot-matrix-notes-title', text: '口径与限制' }), ul));
  }

  function buildEvidence(row) {
    const evidence = Array.isArray(row.evidence) ? row.evidence : [];
    const list = make(doc, 'ul', { class: 'pilot-matrix-evidence' });
    for (const item of evidence) {
      if (!item || typeof item !== 'object') continue;
      const precision = PRECISION_LABELS[item.time_precision] || PRECISION_LABELS.unknown;
      const timeLine = item.observed_at
        ? `记录 ${str(item.observed_at)}${precision} / 失效 ${str(item.expires_at, '无')}`
        : `无可靠证据时间${precision}`;
      const li = make(doc, 'li', null,
        make(doc, 'div', null,
          make(doc, 'strong', { text: str(item.document, '未知文档') }),
          doc.createTextNode(' — '),
          make(doc, 'span', { text: TIME_LABELS[item.time_state] || '时间未知，按未知' })),
        make(doc, 'div', { text: timeLine }),
        make(doc, 'div', { text: `原状态 ${statusLabel(item.status)}；${sampleText(item.samples)}` }));
      if (item.detail) li.appendChild(make(doc, 'div', { class: 'pilot-matrix-muted', text: String(item.detail) }));
      list.appendChild(li);
    }
    if (!evidence.length) list.appendChild(make(doc, 'li', { text: '尚无可核对记录。' }));
    const legacyNote = row.legacy && typeof row.legacy === 'object' && row.legacy.note
      ? String(row.legacy.note) : '旧路径无真实采样记录；静态基线不计样本。';
    list.appendChild(make(doc, 'li', { class: 'pilot-matrix-muted', text: `旧路径：${legacyNote}` }));
    return make(doc, 'details', { class: 'audit-full pilot-matrix-details' },
      make(doc, 'summary', { text: `证据明细与失效（${evidence.length}）` }), list);
  }

  function buildRow(row, denominator) {
    const status = typeof row.status === 'string' ? row.status : 'unknown';
    const freshness = typeof row.freshness === 'string' ? row.freshness : 'untested';
    const keyParts = row.key_parts && typeof row.key_parts === 'object' ? row.key_parts : {};
    const statusBadge = make(doc, 'span', {
      class: `badge ${status === 'passed' ? 'is-on' : (status === 'blocked' || status === 'failed') ? 'is-off' : status === 'unknown' ? 'badge-muted' : ''}`.trim(),
      'data-status': status, text: statusLabel(status),
    });
    const freshBadge = make(doc, 'span', {
      class: `badge ${freshness === 'fresh' ? 'is-on' : freshness === 'expired' ? 'is-off' : 'badge-muted'}`,
      'data-fresh': freshness, text: freshLabel(freshness),
    });
    const statusCell = make(doc, 'td', { 'data-label': '状态' }, statusBadge, doc.createTextNode(' '), freshBadge);
    if (row.stored_status && row.stored_status !== status) {
      statusCell.appendChild(make(doc, 'div', {
        class: 'pilot-matrix-downgrade',
        text: `原记录 ${statusLabel(row.stored_status)}，当前按${statusLabel(status)}处理`,
      }));
    }
    const tr = make(doc, 'tr', { 'data-row-key': str(row.row_key, ''), 'data-status': status },
      make(doc, 'td', { 'data-label': '四维行键' },
        make(doc, 'strong', { text: `${str(row.source_label ?? row.source_id, '未登记来源')} · ${str(row.terminal_label ?? row.terminal_id, '未登记终端')}` }),
        make(doc, 'div', { class: 'pilot-matrix-key', text: str(row.row_key) }),
        make(doc, 'div', { class: 'pilot-matrix-muted', text: `来源版本 ${str(keyParts.source_version)} / 入口 ${str(keyParts.content_entry)} / 设备族 ${str(keyParts.device_family)} / 内核 ${str(keyParts.playback_engine)}` })),
      statusCell,
      make(doc, 'td', { 'data-label': '原因' },
        make(doc, 'div', { text: str(row.reason) }),
        make(doc, 'small', { class: 'pilot-matrix-muted', text: str(row.reason_code) })),
      make(doc, 'td', { 'data-label': '样本限制' },
        make(doc, 'div', { text: sampleText(row.samples) }),
        make(doc, 'div', { class: 'pilot-matrix-muted', text: `固定分母 ${denominator}` })),
      make(doc, 'td', { 'data-label': '证据时间 / 失效' },
        make(doc, 'div', { text: row.observed_at ? `记录 ${str(row.observed_at)}` : '无可靠记录时间' }),
        make(doc, 'div', { class: 'pilot-matrix-muted', text: row.expires_at ? `失效 ${str(row.expires_at)}` : '失效 无' })),
      make(doc, 'td', { 'data-label': '管理员详情' }, buildEvidence(row)));
    return tr;
  }

  function renderRows() {
    if (!currentPayload) return;
    const rows = currentPayload.rows.filter((row) => {
      if (!row || typeof row !== 'object') return false;
      if (sourceFilter !== 'all' && row.source_id !== sourceFilter) return false;
      if (terminalFilter !== 'all' && row.terminal_id !== terminalFilter) return false;
      return true;
    });
    const denominator = typeof currentPayload.fixed_denominator === 'number'
      ? currentPayload.fixed_denominator : currentPayload.rows.length;
    clearNode(rowsBody);
    if (!rows.length) {
      rowsBody.appendChild(make(doc, 'tr', null,
        make(doc, 'td', { colspan: '6', 'data-label': '结果', text: '当前筛选没有匹配的组合。' })));
    } else {
      for (const row of rows) rowsBody.appendChild(buildRow(row, denominator));
    }
    const unknown = rows.filter((row) => row && row.status === 'unknown').length;
    countBox.textContent = `当前显示 ${rows.length} 个组合（其中未知 ${unknown} 个）；固定分母 ${denominator}，筛选不改变总分母。`;
    countBox.setAttribute('data-visible-count', String(rows.length));
    countBox.setAttribute('data-unknown-count', String(unknown));
  }

  function egressScopeText(scope) {
    return scope === EGRESS_SCOPE ? '仅单实例控制面处理器' : '未识别';
  }

  function networkLayerText(value) {
    return value === 'not-observed' ? '未采集' : '未识别';
  }

  function renderEgress(egress) {
    clearNode(egressBox);
    egressBox.removeAttribute('data-egress-state');
    egressBox.removeAttribute('data-circuit-state');
    if (egress === undefined || egress === null) {
      egressBox.hidden = true;
      return;
    }
    egressBox.hidden = false;
    if (!isEgressSnapshot(egress)) {
      egressBox.setAttribute('data-egress-state', 'invalid');
      egressBox.appendChild(make(doc, 'h3', { class: 'pilot-matrix-notes-title', text: '控制面观测' }));
      egressBox.appendChild(make(doc, 'p', { class: 'pilot-matrix-muted', text: '观测数据格式无法识别，未展示详情。' }));
      return;
    }
    const measurement = egress.measurement;
    const operations = egress.operations;
    const guard = egress.guard;
    const circuit = egress.circuit;
    const circuitState = typeof circuit.state === 'string' &&
      Object.prototype.hasOwnProperty.call(EGRESS_CIRCUIT_LABELS, circuit.state)
      ? circuit.state : 'unrecognized';
    egressBox.setAttribute('data-egress-state', 'ready');
    egressBox.setAttribute('data-circuit-state', circuitState);
    egressBox.appendChild(make(doc, 'h3', { class: 'pilot-matrix-notes-title', text: '控制面观测（单实例）' }));
    egressBox.appendChild(make(doc, 'p', {
      class: 'pilot-matrix-egress-note',
      text: '仅统计当前单个 Worker 实例内存中经过控制面守卫的调用，不跨实例、不持久化，重启后归零；不代表网络层或其他组件。媒体传输层流量未采集，显示为未知。',
    }));
    const overview = make(doc, 'ul', { class: 'pilot-matrix-egress-grid' },
      make(doc, 'li', { 'data-egress-scope': '1' }, `观测范围：${egressScopeText(egress.scope)}`),
      make(doc, 'li', { 'data-egress-circuit': circuitState }, `熔断状态：${EGRESS_CIRCUIT_LABELS[circuitState] || '未识别'}`),
      make(doc, 'li', null, `连续失败：${finiteNumText(circuit.consecutiveFailures)} / 阈值 ${finiteNumText(circuit.threshold)}`),
      make(doc, 'li', null, `冷却时间：${finiteNumText(circuit.cooldownMs)} ms`),
      make(doc, 'li', null, `熔断打开于：${timestampText(circuit.openedAt)}`),
      make(doc, 'li', null, `下次可探测：${timestampText(circuit.retryAt)}`),
      make(doc, 'li', { 'data-egress-network-layer': networkLayerText(measurement.networkLayer) }, `网络层媒体流量：${networkLayerText(measurement.networkLayer)}`),
      make(doc, 'li', { 'data-egress-media-requests': '1' }, `媒体请求：${mediaFlowText(measurement.mediaRequests)}`),
      make(doc, 'li', { 'data-egress-media-bytes': '1' }, `媒体字节：${mediaFlowText(measurement.mediaBytes)}`));
    egressBox.appendChild(overview);
    const opTable = make(doc, 'table', {
      class: 'data-table audit-table pilot-matrix-egress-table',
      'aria-label': '控制面操作计数（单实例）',
    },
      make(doc, 'thead', null, make(doc, 'tr', null,
        make(doc, 'th', { scope: 'col', text: '控制面操作' }),
        ...EGRESS_COUNTERS.map(([, label]) => make(doc, 'th', { scope: 'col', text: label })))),
      make(doc, 'tbody', null, ...EGRESS_OPERATION_KEYS.map((operation) => {
        const counters = operations[operation] && typeof operations[operation] === 'object'
          ? operations[operation] : {};
        return make(doc, 'tr', { 'data-egress-operation': operation },
          make(doc, 'td', { text: EGRESS_OPERATION_LABELS[operation] }),
          ...EGRESS_COUNTERS.map(([key]) => make(doc, 'td', {
            'data-egress-counter': key,
            text: finiteNumText(counters[key]),
          })));
      })));
    egressBox.appendChild(opTable);
    const guardList = make(doc, 'ul', { class: 'pilot-matrix-egress-grid' },
      ...EGRESS_GUARD_COUNTERS.map(([key, label]) =>
        make(doc, 'li', { 'data-egress-guard': key }, `${label}：${finiteNumText(guard[key])}`)));
    egressBox.appendChild(guardList);
  }

  function renderPayload(data) {
    currentPayload = data;
    statusBox.hidden = true;
    errorState.hidden = true;
    contentBox.hidden = false;
    const denominator = typeof data.fixed_denominator === 'number' ? data.fixed_denominator : data.rows.length;
    renderSummary(data, denominator);
    renderMeta(data);
    renderWarning(data.load_errors);
    renderEgress(data.egress);
    renderFilters(data);
    renderNotes(data.notes);
    renderRows();
  }

  function loadMatrix() {
    if (cleaned) return;
    abortRequest();
    const token = requestToken;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    controller = ctrl;
    showLoading();
    const fetcher = fetchImpl();
    if (!fetcher) { if (isCurrent(token, ctrl)) showFailure('network'); return; }
    let pending;
    try {
      const init = { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } };
      if (ctrl) init.signal = ctrl.signal;
      pending = fetcher(ENDPOINT, init);
    } catch {
      if (isCurrent(token, ctrl)) showFailure('network');
      return;
    }
    Promise.resolve(pending).then(async (response) => {
      if (!isCurrent(token, ctrl)) return;
      if (!response) { showFailure('network'); return; }
      const status = typeof response.status === 'number' ? response.status : 0;
      if (status === 401) { if (isCurrent(token, ctrl)) showFailure('unauthorized', status); return; }
      if (status === 403) { if (isCurrent(token, ctrl)) showFailure('denied', status); return; }
      const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
      if (!ok) { if (isCurrent(token, ctrl)) showFailure('http', status); return; }
      let data;
      try { data = await response.json(); } catch {
        if (isCurrent(token, ctrl)) showFailure('invalid');
        return;
      }
      if (!isCurrent(token, ctrl)) return;
      if (!isAdminPayload(data)) { showFailure('invalid'); return; }
      renderPayload(data);
    }).catch((error) => {
      if (!isCurrent(token, ctrl)) return;
      if (error && (error.name === 'AbortError' || error.code === 20)) return;
      showFailure('network');
    }).finally(() => {
      if (controller === ctrl) controller = null;
    });
  }

  function isNodeHidden(node) {
    let current = node;
    while (current && current !== dialog) {
      if (current.hidden === true) return true;
      if (typeof current.getAttribute === 'function' &&
          (current.getAttribute('hidden') !== null || current.getAttribute('aria-hidden') === 'true')) return true;
      current = current.parentNode;
    }
    return false;
  }

  function getFocusable() {
    if (typeof dialog.querySelectorAll !== 'function') return [];
    return Array.from(dialog.querySelectorAll('button, select, input, textarea, summary, a, [tabindex]'))
      .filter((node) => {
        if (!node || isNodeHidden(node) || node.disabled === true) return false;
        if (node.getAttribute('disabled') !== null || node.getAttribute('tabindex') === '-1') return false;
        if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false;
        return true;
      });
  }

  function trapTab(event) {
    if (!event || event.key !== 'Tab') return;
    const list = getFocusable();
    if (!list.length) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      try { title.focus(); } catch { /* ignore focus failures */ }
      return;
    }
    const index = list.indexOf(doc.activeElement);
    if (event.shiftKey) {
      if (index <= 0) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        try { list[list.length - 1].focus(); } catch { /* ignore focus failures */ }
      }
    } else if (index === -1 || index === list.length - 1) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      try { list[0].focus(); } catch { /* ignore focus failures */ }
    }
  }

  function restoreFocus() {
    const target = opener && opener.isConnected !== false ? opener : entry;
    if (target && target.isConnected !== false && typeof target.focus === 'function') {
      try { target.focus(); } catch { /* ignore focus failures */ }
    }
  }

  function closeDialog(restore = true) {
    const wasOpen = dialogOpen || dialog.open === true;
    dialogOpen = false;
    abortRequest();
    if (dialog.open === true) {
      if (typeof dialog.close === 'function') {
        try { dialog.close(); } catch { dialog.removeAttribute('open'); }
      } else {
        dialog.removeAttribute('open');
      }
    } else if (typeof dialog.hasAttribute === 'function' && dialog.hasAttribute('open')) {
      dialog.removeAttribute('open');
    }
    clearRenderedData();
    statusBox.hidden = true;
    if (restore && wasOpen) restoreFocus();
  }

  function openDialog() {
    if (cleaned) return;
    if (dialogOpen || dialog.open === true) { try { title.focus(); } catch { /* ignore */ } return; }
    const active = doc.activeElement;
    opener = active && active !== doc.body && active !== doc.documentElement ? active : entry;
    dialogOpen = true;
    if (typeof dialog.showModal === 'function') {
      try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); }
    } else {
      dialog.setAttribute('open', '');
    }
    try { title.focus(); } catch { /* ignore focus failures */ }
    loadMatrix();
  }

  function handleNativeClose() {
    // A close event may be queued asynchronously after a programmatic close;
    // if the dialog has already been reopened, that stale event must not clear it.
    if (cleaned || !dialogOpen || dialog.open === true) return;
    dialogOpen = false;
    abortRequest();
    clearRenderedData();
    statusBox.hidden = true;
    restoreFocus();
  }

  entry.addEventListener('click', openDialog);
  closeButton.addEventListener('click', () => closeDialog(true));
  retryButton.addEventListener('click', loadMatrix);
  refreshButton.addEventListener('click', loadMatrix);
  sourceSelect.addEventListener('change', () => { sourceFilter = sourceSelect.value || 'all'; renderRows(); });
  terminalSelect.addEventListener('change', () => { terminalFilter = terminalSelect.value || 'all'; renderRows(); });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) closeDialog(true); });
  dialog.addEventListener('cancel', (event) => {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    closeDialog(true);
  });
  dialog.addEventListener('close', handleNativeClose);
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      closeDialog(true);
      return;
    }
    trapTab(event);
  });

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    dialogOpen = false;
    abortRequest();
    if (dialog.open === true && typeof dialog.close === 'function') {
      try { dialog.close(); } catch { /* ignore close failures */ }
    }
    clearRenderedData();
    if (mountedRoots.get(root) === cleanup) mountedRoots.delete(root);
    if (typeof entry.remove === 'function') entry.remove();
    if (typeof dialog.remove === 'function') dialog.remove();
  }

  mountedRoots.set(root, cleanup);
  return cleanup;
}
