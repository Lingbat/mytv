// Live-source governance display components.
//
// Every node is built through the injected `h` helper and dynamic text is
// appended as text only. Upstream URLs and request headers are never rendered.

const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const SECRET_PATTERN = /(["']?[a-z0-9_-]*(?:authorization|cookie|token|password|secret|api[_-]?key)[a-z0-9_-]*["']?)\s*[:=]\s*["']?[^\s"',;&}]+/gi;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;
const CONTRIBUTIONS_PATH = '/api/admin/sources/contributions';
const MAX_DUPLICATE_CHANNELS = 8;

function rawText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value && typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return '';
}

function redactUrls(value, fallback = '') {
  const cleaned = rawText(value).replace(CONTROL_PATTERN, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.replace(URL_PATTERN, '地址').replace(SECRET_PATTERN, '[敏感信息已隐藏]');
}

function safeLabel(value, fallback = '—') {
  const cleaned = redactUrls(value, '').replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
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

function formatPair(left, right) {
  return formatCount(left) + ' / ' + formatCount(right);
}

function formatPercent(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '—';
  let raw;
  let explicitPercent = false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '—';
    explicitPercent = trimmed.endsWith('%');
    raw = Number(explicitPercent ? trimmed.slice(0, -1).trim() : trimmed);
  } else {
    raw = Number(value);
  }
  if (!Number.isFinite(raw) || raw < 0) return '—';
  const percent = explicitPercent ? raw : (raw <= 1 ? raw * 100 : raw);
  if (percent > 100) return '—';
  const rounded = Math.round(percent * 100) / 100;
  return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '')) + '%';
}

function errorText(error, fallback) {
  const raw = error && typeof error === 'object' && 'message' in error ? error.message : error;
  return redactUrls(raw, '') || redactUrls(fallback, '') || '请求失败，请稍后重试。';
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

function baselineMetric(h, baselineSourceCount) {
  return h('p', {
    class: 'live-source-insights-baseline',
    'data-live-source-insights-metric': 'baselineSourceCount',
  }, '基线来源：' + formatCount(baselineSourceCount));
}

function insightMetric(h, key, label, value) {
  return h('div', {
    class: 'live-source-insights-metric',
    'data-live-source-insights-metric': key,
  },
    h('dt', {}, label),
    h('dd', {}, value),
  );
}

function duplicateChannelItem(h, raw, index) {
  const item = raw && typeof raw === 'object' ? raw : {};
  return h('li', {
    class: 'live-source-insights-duplicate',
    'data-live-source-insights-role': 'duplicate-channel',
    'data-index': String(index),
  },
    h('div', { class: 'live-source-insights-duplicate-head' },
      h('strong', { class: 'live-source-insights-duplicate-group' }, safeLabel(item.groupName)),
      h('span', { class: 'live-source-insights-duplicate-title' }, safeLabel(item.title)),
    ),
    h('dl', { class: 'live-source-insights-duplicate-stats' },
      h('div', {},
        h('dt', {}, '线路总数'),
        h('dd', {}, formatCount(item.lineCount)),
      ),
      h('div', {},
        h('dt', {}, '独立线路'),
        h('dd', {}, formatCount(item.uniqueLineCount)),
      ),
      h('div', {},
        h('dt', {}, '与现有来源重复'),
        h('dd', {}, formatCount(item.existingUniqueLineCount)),
      ),
    ),
  );
}

/**
 * Render a self-contained incremental source analysis block.
 * Missing fields stay visibly unknown ("—") rather than being coerced to zero.
 */
export function renderIncrementalAnalysis(h, analysis) {
  if (typeof h !== 'function') return null;
  const value = analysis && typeof analysis === 'object' ? analysis : {};
  const metrics = [
    insightMetric(h, 'original', '原始频道/线路', formatPair(value.channelCount, value.urlCount)),
    insightMetric(h, 'matchedChannelCount', '匹配频道', formatCount(value.matchedChannelCount)),
    insightMetric(h, 'newChannelCount', '实际新增频道', formatCount(value.newChannelCount)),
    insightMetric(h, 'internalDuplicateUrlCount', '内部重复地址', formatCount(value.internalDuplicateUrlCount)),
    insightMetric(h, 'existingDuplicateUrlCount', '与现有来源重复地址', formatCount(value.existingDuplicateUrlCount)),
    insightMetric(h, 'newUniqueUrlCount', '实际新增独立地址', formatCount(value.newUniqueUrlCount)),
    insightMetric(h, 'resourceDuplicateRate', '重复率', formatPercent(value.resourceDuplicateRate)),
  ];

  const section = h('section', {
    class: 'live-source-insights',
    'data-live-source-insights-role': 'incremental-analysis',
    'aria-label': '直播源增量分析',
  },
    h('div', { class: 'live-source-insights-head' },
      h('div', {},
        h('h3', {}, '增量分析'),
        h('p', { class: 'live-source-insights-hint' }, '统计基于配置指纹，不代表线路已实播可用。'),
      ),
      baselineMetric(h, value.baselineSourceCount),
    ),
    h('dl', {
      class: 'live-source-insights-metrics',
      'data-live-source-insights-role': 'metrics',
    }, ...metrics),
  );

  if (value.highDuplication === true) {
    section.append(h('div', {
      class: 'live-source-insights-warning',
      role: 'alert',
      'data-live-source-insights-role': 'warning',
    },
      h('strong', {}, '高重复警告'),
      h('span', {}, '重复率偏高，该来源可能无法带来足够的新增独立地址，请先复核后再决定是否导入。'),
    ));
  }

  const duplicates = Array.isArray(value.duplicateChannels) ? value.duplicateChannels : null;
  const duplicateContent = [
    h('div', { class: 'live-source-insights-section-head' },
      h('h4', {}, '重复频道样例'),
      h('span', { class: 'live-source-insights-badge' }, '最多 8 项'),
    ),
  ];

  if (duplicates === null) {
    duplicateContent.push(h('p', {
      class: 'live-source-insights-empty',
      'data-live-source-insights-role': 'duplicate-empty',
    }, '—'));
  } else if (!duplicates.length) {
    duplicateContent.push(h('p', {
      class: 'live-source-insights-empty',
      'data-live-source-insights-role': 'duplicate-empty',
    }, '无重复频道样例。'));
  } else {
    const shown = duplicates.slice(0, MAX_DUPLICATE_CHANNELS);
    duplicateContent.push(h('ul', {
      class: 'live-source-insights-duplicates',
      'data-live-source-insights-role': 'duplicate-list',
    }, ...shown.map((item, index) => duplicateChannelItem(h, item, index))));
    if (duplicates.length > MAX_DUPLICATE_CHANNELS) {
      duplicateContent.push(h('p', {
        class: 'live-source-insights-hint',
        'data-live-source-insights-role': 'duplicate-overflow',
      }, '仅展示前 ' + MAX_DUPLICATE_CHANNELS + ' 项，共 ' + formatCount(duplicates.length) + ' 项。'));
    }
  }

  section.append(h('section', {
    class: 'live-source-insights-duplicate-section',
    'aria-label': '重复频道样例',
  }, ...duplicateContent));

  return section;
}

function normalizeEnabled(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return null;
}

function normalizeContributionSource(raw, index) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const id = rawText(source.id).replace(CONTROL_PATTERN, '').trim();
  return {
    id,
    index,
    name: safeLabel(source.name),
    enabled: normalizeEnabled(source.enabled),
    channelCount: source.channelCount,
    urlCount: source.urlCount,
    uniqueChannelCount: source.uniqueChannelCount,
    uniqueLineCount: source.uniqueLineCount,
    duplicateRate: source.duplicateRate,
  };
}

const SUMMARY_METRICS = [
  ['sourceCount', '来源总数'],
  ['enabledSourceCount', '启用来源'],
  ['channelCount', '启用频道'],
  ['rawLineCount', '原始线路'],
  ['uniqueLineCount', '独立线路'],
  ['duplicateLineCount', '重复线路'],
];

function summaryItems(h, summary) {
  const value = summary && typeof summary === 'object' ? summary : {};
  return SUMMARY_METRICS.map(([key, label]) => h('div', {
    class: 'source-contributions-summary-item',
    'data-source-contributions-summary': key,
  },
    h('dt', {}, label),
    h('dd', {}, formatCount(value[key])),
  ));
}

function enabledLabel(value) {
  if (value === true) return '已启用';
  if (value === false) return '已停用';
  return '—';
}

function enabledState(value) {
  if (value === true) return 'enabled';
  if (value === false) return 'disabled';
  return 'missing';
}

function contributionCell(h, label, field, value) {
  return h('td', {
    'data-label': label,
    'data-source-contributions-field': field,
  }, value);
}

function contributionRow(h, source) {
  return h('tr', {
    class: 'source-contributions-row',
    'data-source-contributions-source-id': source.id || null,
    'data-source-contributions-index': String(source.index),
  },
    contributionCell(h, '名称', 'name', h('span', {
      class: 'source-contributions-source-name',
    }, source.name)),
    contributionCell(h, '启停', 'enabled', h('span', {
      class: 'source-contributions-status',
      'data-state': enabledState(source.enabled),
    }, enabledLabel(source.enabled))),
    contributionCell(h, '原始频道', 'channelCount', formatCount(source.channelCount)),
    contributionCell(h, '原始线路', 'urlCount', formatCount(source.urlCount)),
    contributionCell(h, '独有频道', 'uniqueChannelCount', formatCount(source.uniqueChannelCount)),
    contributionCell(h, '独有地址', 'uniqueLineCount', formatCount(source.uniqueLineCount)),
    contributionCell(h, '重复率', 'duplicateRate', formatPercent(source.duplicateRate)),
  );
}

/**
 * Mount the source-contributions admin panel and return its cleanup function.
 */
export function mountSourceContributions(root, { h, apiRequest } = {}) {
  if (!root || typeof h !== 'function' || typeof apiRequest !== 'function') return () => {};

  let disposed = false;
  let loading = false;
  let hasData = false;
  let requestSeq = 0;
  const controllers = new Set();
  const alive = () => !disposed;

  const refreshButton = h('button', {
    class: 'source-contributions-refresh',
    type: 'button',
    'data-source-contributions-action': 'refresh',
    'aria-label': '刷新来源贡献',
  }, '刷新');

  const feedbackNode = h('p', {
    class: 'source-contributions-feedback',
    'data-source-contributions-role': 'feedback',
    'data-tone': 'neutral',
    role: 'status',
    'aria-live': 'polite',
  });

  const summaryNode = h('dl', {
    class: 'source-contributions-summary',
    'data-source-contributions-role': 'summary',
    'aria-label': '来源贡献汇总',
  }, ...summaryItems(h, null));
  setHidden(summaryNode, true);

  const rowsNode = h('tbody', {
    'data-source-contributions-role': 'rows',
  });

  const table = h('table', {
    class: 'source-contributions-table',
    'aria-label': '直播来源贡献明细',
  },
    h('thead', {},
      h('tr', {},
        h('th', { scope: 'col' }, '名称'),
        h('th', { scope: 'col' }, '启停'),
        h('th', { scope: 'col' }, '原始频道'),
        h('th', { scope: 'col' }, '原始线路'),
        h('th', { scope: 'col' }, '独有频道'),
        h('th', { scope: 'col' }, '独有地址'),
        h('th', { scope: 'col' }, '重复率'),
      ),
    ),
    rowsNode,
  );

  const tableWrap = h('div', {
    class: 'source-contributions-table-wrap',
    'data-source-contributions-role': 'table',
  }, table);
  setHidden(tableWrap, true);

  const stateNode = h('div', {
    class: 'source-contributions-state',
    'data-source-contributions-role': 'state',
    'data-tone': 'loading',
    role: 'status',
    'aria-live': 'polite',
  }, '正在加载来源贡献…');

  const panel = h('section', {
    class: 'source-contributions',
    'data-source-contributions-role': 'panel',
    'aria-label': '直播来源贡献',
  },
    h('div', { class: 'source-contributions-head' },
      h('div', {},
        h('h2', {}, '来源贡献'),
        h('p', { class: 'source-contributions-hint' }, '汇总与独有度比较当前启用来源；停用行的独有数表示重新启用后的潜在增量。配置指纹不代表线路已实播可用。'),
      ),
      refreshButton,
    ),
    summaryNode,
    feedbackNode,
    stateNode,
    tableWrap,
  );

  root.replaceChildren(panel);

  function setFeedback(message, tone = 'neutral') {
    if (!feedbackNode) return;
    feedbackNode.textContent = String(message ?? '');
    feedbackNode.setAttribute?.('data-tone', tone);
    feedbackNode.setAttribute?.('role', tone === 'error' ? 'alert' : 'status');
  }

  function setState(message, tone = 'neutral') {
    if (!stateNode) return;
    stateNode.textContent = String(message ?? '');
    stateNode.setAttribute?.('data-tone', tone);
    stateNode.setAttribute?.('role', tone === 'error' ? 'alert' : 'status');
    setHidden(stateNode, false);
  }

  function updateRefreshState() {
    setDisabled(refreshButton, loading);
    if (loading) refreshButton.setAttribute?.('aria-busy', 'true');
    else refreshButton.removeAttribute?.('aria-busy');
  }

  function renderSummary(summary) {
    summaryNode.replaceChildren(...summaryItems(h, summary));
  }

  function renderRows(sources) {
    rowsNode.replaceChildren(...sources.map(source => contributionRow(h, source)));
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
      throw error;
    }
    if (!pending || typeof pending.then !== 'function') {
      if (controller) controllers.delete(controller);
      return Promise.resolve(pending);
    }
    pending.then(
      () => { if (controller) controllers.delete(controller); },
      () => { if (controller) controllers.delete(controller); },
    );
    return pending;
  }

  async function load({ initial = false } = {}) {
    if (!alive() || loading) return;
    loading = true;
    const seq = ++requestSeq;
    updateRefreshState();

    if (!hasData) {
      setFeedback('', 'neutral');
      setHidden(summaryNode, true);
      setHidden(tableWrap, true);
      setState('正在加载来源贡献…', 'loading');
    } else {
      setFeedback('正在刷新来源贡献…', 'neutral');
    }

    try {
      const payload = await request(CONTRIBUTIONS_PATH, { method: 'GET' });
      if (!alive() || seq !== requestSeq) return;
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.sources)) {
        throw new Error('来源贡献响应格式无效。');
      }

      const summary = payload.summary && typeof payload.summary === 'object' ? payload.summary : {};
      const sources = payload.sources.map((item, index) => normalizeContributionSource(item, index));
      renderSummary(summary);
      renderRows(sources);
      hasData = true;
      setHidden(summaryNode, false);

      if (sources.length) {
        setHidden(tableWrap, false);
        setHidden(stateNode, true);
      } else {
        setHidden(tableWrap, true);
        setState('暂无直播来源贡献数据。', 'empty');
      }

      if (initial) setFeedback('', 'neutral');
      else setFeedback('来源贡献已更新。', 'success');
    } catch (error) {
      if (!alive() || seq !== requestSeq) return;
      const message = errorText(error, '加载来源贡献失败，请稍后重试。');
      if (hasData) {
        // Leave the already-rendered summary and table untouched on refresh errors.
        setFeedback('刷新来源贡献失败：' + message + ' 当前数据保持不变。', 'error');
      } else {
        setFeedback('', 'neutral');
        setHidden(summaryNode, true);
        setHidden(tableWrap, true);
        setState('加载来源贡献失败：' + message, 'error');
      }
    } finally {
      if (seq === requestSeq) loading = false;
      if (alive()) updateRefreshState();
    }
  }

  function onClick(event) {
    event?.preventDefault?.();
    if (!alive() || loading) return;
    void load({ initial: false });
  }

  refreshButton.addEventListener('click', onClick);
  updateRefreshState();
  void load({ initial: true });

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    requestSeq += 1;
    for (const controller of controllers) {
      try { controller.abort(); } catch { /* ignore abort errors */ }
    }
    controllers.clear();
    refreshButton.removeEventListener('click', onClick);
    root.replaceChildren();
  };

  return cleanup;
}
