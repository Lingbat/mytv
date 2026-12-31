import {getAggregateHealth} from './aggregate-engine.js';
import {
  FAVORITE_SOURCES,
  aggregateConsentForSource,
  aggregateConsentMatches,
  loadAggregateSettings,
  normalizeAggregatePriority,
  saveAggregateSettings,
  revokeAggregateSettings, selectAggregateSources,
  subscribeAggregateSettings,
} from './aggregate-settings.js';

/* --------------------------------------------------------------------------
 * VOD pickers.
 *
 * Both components render with the page's DOM helper so labels supplied by a
 * source are always inserted as text or attributes, never as HTML. The source
 * picker owns its asynchronous lifecycle; the category picker is synchronous
 * and can be rebuilt whenever the selected source or its categories change.
 * ------------------------------------------------------------------------ */

const ALL_SOURCES = '';
const ALL_CATEGORIES = '';
const TUXIAOBEI_SOURCE = 'tuxiaobei';
const TUXIAOBEI_NAME = '兔小贝（TVBox）';
const SOURCE_GROUPS = [
  { builtin: true, label: '内置片源' },
  { builtin: false, label: '自定义片源' },
];
let pickerSequence = 0;

function tuxiaobeiEnabled() {
  return typeof document !== 'undefined'
    && document.documentElement?.dataset?.tuxiaobei === '1';
}

function cleanLabel(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const label = value.trim();
  return label || fallback;
}

function cleanText(value, limit = 160) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().slice(0, limit);
}

function searchText(value) {
  return typeof value === 'string' ? value.trim().normalize('NFKC').toLocaleLowerCase() : '';
}

function normalizeCapabilities(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const key of ['search', 'categories', 'filters']) {
    const raw = value[key];
    if (typeof raw === 'boolean') result[key] = raw;
    else if (typeof raw === 'string' && raw.trim()) result[key] = raw.trim().slice(0, 80);
  }
  return Object.keys(result).length ? result : null;
}

function nodeContains(parent, node) {
  if (!parent || !node) return false;
  if (typeof parent.contains === 'function') return parent.contains(node);
  let current = node;
  while (current) {
    if (current === parent) return true;
    current = current.parentNode || null;
  }
  return false;
}

function normalizeSources(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.sources)) {
    throw new Error('片源列表格式异常');
  }
  const seen = new Set();
  const rows = [];
  for (const raw of payload.sources) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.id !== 'string' || !raw.id.trim() || seen.has(raw.id)) continue;
    seen.add(raw.id);
    rows.push({
      id: raw.id,
      name: cleanLabel(raw.name, raw.id),
      builtin: raw.builtin === true,
      adapter: cleanText(raw.adapter, 60),
      capabilities: normalizeCapabilities(raw.capabilities),
    });
  }
  return rows;
}

function normalizeCategories(categories) {
  if (!Array.isArray(categories)) return [];
  const seen = new Set();
  const rows = [];
  for (const raw of categories) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.id !== 'string' || !raw.id.trim() || seen.has(raw.id)) continue;
    seen.add(raw.id);
    rows.push({
      id: raw.id,
      name: cleanLabel(raw.name, raw.id),
      parentId: typeof raw.parentId === 'string' ? raw.parentId : '',
    });
  }
  return rows;
}

/**
 * Create the independent VOD source picker.
 *
 * @param {(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) => any} h
 * @param {(path: string, options?: Record<string, unknown>) => Promise<any>} api
 * @param {(id: string) => void} [onChange]
 * @param {{uid?: string | number, onSettingsChange?: () => void}} [options]
 * @returns {{element: any, reset: () => void, closeOverlay: () => boolean, destroy: () => void, setPlugins: (list: any, retryLoad?: () => void) => void, restoreSelection: (id: string) => boolean}}
 */
export function createVodPicker(h, api, onChange, options = {}) {
  let destroyed = false;
  let loading = false;
  let loadSequence = 0;
  let selected = ALL_SOURCES;
  let pendingSelection = '', rowsResolved = false;
  let rows = [];
  let known = new Set();
  const pickerId = ++pickerSequence;
  const popoverId = 'vod-source-info-' + pickerId;
  const settingsOptions = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const uid = typeof settingsOptions.uid === 'string' || (typeof settingsOptions.uid === 'number' && Number.isFinite(settingsOptions.uid))
    ? String(settingsOptions.uid).trim()
    : '';
  const onSettingsChange = typeof settingsOptions.onSettingsChange === 'function' ? settingsOptions.onSettingsChange : null;
  const hasSettings = Boolean(uid);
  const allSourcesLabel = hasSettings ? '全部来源' : '全部片源';

  const status = h('span', {
    class: 'vod-picker-status',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  });
  const retry = h('button', {
    class: 'vod-picker-retry',
    type: 'button',
    hidden: true,
    on: { click: () => { void load(); } },
  }, '重试');
  const scopeHint = h('small', {class: 'vod-picker-scope', 'aria-live': 'polite'}, '搜索范围：普通来源聚合');
  const select = h('select', {
    class: 'vod-picker-select',
    'aria-label': '选择点播片源',
    on: { change: handleSelection },
  },
    h('option', { value: ALL_SOURCES, selected: true }, allSourcesLabel),
    ...(hasSettings ? [h('option', { value: FAVORITE_SOURCES }, '我的常用来源')] : []));
  const manageButton = hasSettings ? h('button', {
    type: 'button',
    class: 'vod-picker-manage',
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    on: { click: () => openSettings() },
  }, '管理搜索范围') : null;

  const element = h('div', {
    class: 'vod-picker vod-source-picker',
    dataset: { state: 'loading' },
  },
    h('div', { class: 'vod-picker-field' },
      h('span', { class: 'vod-picker-label' }, hasSettings ? '来源' : '片源'),
      select,
      ...(manageButton ? [manageButton] : [])),
    scopeHint,
    status,
    retry);

  // Keep the native picker as a fallback for standalone consumers.
  let plugins = [], hubProviders = [], hubSelect = null, trigger, menu, menuSearch, reload, currentInfoButton, popover;
  let currentEntry = null, chooseButtons = [], infoButtons = [];
  let activeInfo = null, pinnedInfoKey = '';
  let outsideDocument = null, resizeView = null;
  let settingsPanel = null, settingsDraft = null;
  let unsubscribeSettings = null;

  function focusNode(node) {
    if (node && typeof node.focus === 'function') node.focus();
  }

  function normalizePlugins(list) {
    const result = [];
    const seen = new Set();
    if (!Array.isArray(list)) return result;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const rawId = raw.id === null || raw.id === undefined ? '' : String(raw.id).trim();
      if (!rawId || rawId === 'hpp:') continue;
      const id = rawId.startsWith('hpp:') ? rawId : 'hpp:' + rawId;
      if (seen.has(id)) continue;
      seen.add(id);
      result.push({
        id,
        name: cleanLabel(raw.name, rawId),
        pluginId: cleanText(raw.pluginId, 120),
        version: cleanText(raw.version, 80),
        apiHost: cleanText(raw.apiHost, 253),
        mediaHost: cleanText(raw.mediaHost, 253),
      });
    }
    return result;
  }

  function normalizeHubProviders(list) {
    const result = [];
    const seen = new Set();
    if (!Array.isArray(list)) return result;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const rawId = cleanText(raw.id, 160).replace(/^hub:/, '');
      if (!rawId || seen.has(rawId)) continue;
      seen.add(rawId);
      result.push({id: 'hub:' + rawId, name: cleanLabel(raw.name, 'HGhub 来源')});
    }
    return result;
  }

  function showFavoritesEntry() {
    return hasSettings || selected === FAVORITE_SOURCES;
  }

  function buildEntries() {
    const list = [{ key: 'all', id: ALL_SOURCES, name: allSourcesLabel, kind: 'all' }];
    if (showFavoritesEntry()) {
      list.push({ key: 'favorites', id: FAVORITE_SOURCES, name: '我的常用来源', kind: 'favorites' });
    }
    for (const group of SOURCE_GROUPS) {
      for (const row of rows.filter(item => item.builtin === group.builtin)) {
        list.push({
          key: 'source:' + row.id,
          id: row.id,
          name: row.name,
          kind: 'source',
          groupLabel: group.label,
          row,
        });
      }
    }
    for (const plugin of plugins) {
      list.push({
        key: plugin.id,
        id: plugin.id,
        name: plugin.name,
        kind: 'plugin',
        plugin,
      });
    }
    for (const provider of hubProviders) {
      list.push({
        key: provider.id,
        id: provider.id,
        name: provider.name,
        kind: 'hub',
        provider,
      });
    }
    return list;
  }

  function entryScope(entry) {
    if (!entry) return '普通来源聚合';
    if (entry.kind === 'plugin') return 'HPP 插件';
    if (entry.kind === 'hub') return 'HGhub 来源';
    if (entry.kind === 'source') return '单一普通片源';
    if (entry.kind === 'favorites') return '我的常用来源';
    return '普通来源聚合';
  }

  function entryMetadata(entry) {
    const details = [];
    if (entry.kind === 'all') {
      return {
        summary: hasSettings ? '按搜索范围设置聚合已启用的普通片源' : '聚合普通片源，不调用插件',
        details,
      };
    }
    if (entry.kind === 'favorites') {
      return { summary: '聚合标记为常用的来源', details };
    }
    if (entry.kind === 'hub') return { summary: 'HGhub 片源', details };
    const kind=entry.kind==='source'?'vod':'hpp';
    const health=getAggregateHealth()[kind+':'+entry.id];
    if(health){
      details.push(['本页搜索',health.successes+' / '+health.attempts+' 次成功']);
      if(health.successes)details.push(['平均耗时',Math.round(health.totalSuccessLatencyMs/health.successes)+' ms']);
    }
    if (entry.kind === 'source') {
      if (entry.row.adapter) details.push(['适配器', entry.row.adapter]);
      if (entry.row.capabilities) {
        const parts = Object.entries(entry.row.capabilities)
          .map(([key, value]) => key + '=' + String(value));
        if (parts.length) details.push(['能力', parts.join(' · ')]);
      }
      return { summary: entry.groupLabel + ' · ' + entry.row.id, details };
    }
    if (entry.plugin.pluginId) details.push(['插件 ID', entry.plugin.pluginId]);
    if (entry.plugin.version) details.push(['版本', entry.plugin.version]);
    if (entry.plugin.apiHost) details.push(['API 主机', entry.plugin.apiHost]);
    if (entry.plugin.mediaHost) details.push(['媒体主机', entry.plugin.mediaHost]);
    return { summary: 'HPP 1 · 普通 · 已启用', details };
  }

  function renderInfo(entry) {
    const { summary, details } = entryMetadata(entry);
    const content = [h('strong', { class: 'source-info-title' }, entry.name)];
    if (summary) content.push(h('p', { class: 'source-info-summary' }, summary));
    if (details.length) {
      content.push(h('dl', { class: 'source-info-list' },
        ...details.map(([label, value]) => h('div', { class: 'source-info-row' },
          h('dt', {}, label),
          h('dd', {}, value)))));
    }
    popover.replaceChildren(...content);
  }

  function syncInfoButtons() {
    if (!popover) return;
    const openKey = !popover.hidden && activeInfo ? activeInfo.key : '';
    for (const button of [currentInfoButton, ...infoButtons]) {
      if (!button) continue;
      button.setAttribute('aria-expanded', String(Boolean(openKey) && button.dataset.infoKey === openKey));
    }
  }

  function positionInfo() {
    if (!popover || popover.hidden || !activeInfo || !activeInfo.anchor) return;
    const anchor = activeInfo.anchor;
    if (typeof anchor.getBoundingClientRect !== 'function') return;
    const doc = element.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const view = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    const vw = Number(view && view.innerWidth) || Number(doc && doc.documentElement && doc.documentElement.clientWidth) || 0;
    const vh = Number(view && view.innerHeight) || Number(doc && doc.documentElement && doc.documentElement.clientHeight) || 0;
    if (!vw || !vh) return;
    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = menu && !menu.hidden && typeof menu.getBoundingClientRect === 'function'
      ? menu.getBoundingClientRect()
      : null;
    const box = typeof popover.getBoundingClientRect === 'function'
      ? popover.getBoundingClientRect()
      : { width: 0, height: 0 };
    const margin = 12;
    const gap = 10;
    const popWidth = Math.min(box.width || 320, Math.max(0, vw - margin * 2));
    const popHeight = box.height || 0;
    const sideLeft = (menuRect ? menuRect.right : anchorRect.right) + gap;
    const sideRight = (menuRect ? menuRect.left : anchorRect.left) - popWidth - gap;
    const fitsRight = sideLeft + popWidth <= vw - margin;
    const fitsLeft = sideRight >= margin;
    let left = margin;
    let top = margin;

    if (vw >= 600 && (fitsRight || fitsLeft)) {
      left = fitsRight ? sideLeft : sideRight;
      top = menuRect ? Math.max(menuRect.top, anchorRect.top) : anchorRect.top;
    } else if (menuRect) {
      left = anchorRect.right - popWidth;
      left = Math.min(Math.max(margin, left), Math.max(margin, vw - popWidth - margin));
      top = menuRect.bottom + 8;
      if (popHeight && top + popHeight > vh - margin) top = menuRect.top - popHeight - 8;
      if (top < margin) top = Math.max(margin, vh - popHeight - margin);
    } else {
      left = anchorRect.right + gap;
      if (left + popWidth > vw - margin) left = anchorRect.left - popWidth - gap;
      if (left < margin) left = Math.min(Math.max(margin, anchorRect.left), Math.max(margin, vw - popWidth - margin));
      top = anchorRect.bottom + 8;
      if (popHeight && top + popHeight > vh - margin) top = anchorRect.top - popHeight - 8;
      if (top < margin) top = margin;
    }

    left = Math.min(Math.max(margin, left), Math.max(margin, vw - popWidth - margin));
    if (popHeight) top = Math.min(Math.max(margin, top), Math.max(margin, vh - popHeight - margin));
    if (popover.style) {
      popover.style.left = Math.round(left) + 'px';
      popover.style.top = Math.round(top) + 'px';
    }
  }

  function showInfo(entry, anchor) {
    if (destroyed || !popover || !entry) return;
    activeInfo = { key: entry.key, anchor };
    renderInfo(entry);
    popover.hidden = false;
    syncInfoButtons();
    positionInfo();
  }

  function closeInfo() {
    if (!popover) return;
    pinnedInfoKey = '';
    activeInfo = null;
    popover.hidden = true;
    syncInfoButtons();
  }

  function previewInfo(entry, anchor) {
    if (destroyed || !entry || pinnedInfoKey) return;
    showInfo(entry, anchor);
  }

  function hidePreviewInfo(entry) {
    if (pinnedInfoKey) return;
    if (!activeInfo || (entry && activeInfo.key !== entry.key)) return;
    closeInfo();
  }

  function toggleInfoPin(entry, anchor) {
    if (destroyed || !entry) return;
    if (pinnedInfoKey === entry.key && activeInfo && activeInfo.key === entry.key) {
      closeInfo();
      return;
    }
    pinnedInfoKey = entry.key;
    showInfo(entry, anchor);
  }

  function closeMenu() {
    if (!menu || !trigger) return;
    menu.hidden = true;
    if (menuSearch) {
      menuSearch.hidden = true;
      menuSearch.value = '';
    }
    element.dataset.menuOpen = 'false';
    trigger.setAttribute('aria-expanded', 'false');
    renderMenu();
  }

  function toggle(open) {
    if (!menu || !trigger) return;
    if (!open) {
      closeInfo();
      closeMenu();
      return;
    }
    if (activeInfo) closeInfo();
    menu.hidden = false;
    if (menuSearch) menuSearch.hidden = false;
    element.dataset.menuOpen = 'true';
    trigger.setAttribute('aria-expanded', 'true');
  }

  function handleOutsidePointer(event) {
    if (destroyed || nodeContains(element, event && event.target)) return;
    closeInfo();
    closeMenu();
  }

  function closeOverlay() {
    if (destroyed) return false;
    if (settingsPanel && !settingsPanel.hidden) {
      closeSettings();
      return true;
    }
    const menuOpen = Boolean(menu && !menu.hidden);
    const infoOpen = Boolean(popover && !popover.hidden);
    if (!menuOpen && !infoOpen) return false;
    closeInfo();
    if (menuOpen) {
      closeMenu();
      focusNode(trigger);
    }
    return true;
  }

  function selectEntry(entry) {
    if (destroyed || !entry) return;
    toggle(false);
    focusNode(trigger);
    if (selected === entry.id && !['plugin', 'hub', 'favorites'].includes(entry.kind)) return;
    pendingSelection = '';
    selected = entry.id;
    select.value = entry.id;
    draw();
    if (entry.kind === 'hub') {
      try { hubSelect?.(entry.provider.id.slice(4)); } catch { /* The host owns provider selection errors. */ }
    } else if (typeof onChange === 'function') onChange(entry.id);
  }

  function enhance() {
    const field = select.parentNode;
    if (!field || trigger) return;
    select.hidden = true;
    trigger = h('button', {
      type: 'button',
      class: 'vod-picker-select',
      'aria-expanded': 'false',
      on: { click: () => toggle(menu.hidden) },
    });
    menu = h('div', { class: 'source-menu', hidden: true });
    menuSearch = h('input', {
      type: 'search',
      class: 'vod-picker-search',
      placeholder: '搜索普通片源、HPP、HGhub',
      'aria-label': '搜索片源和插件',
      autocomplete: 'off',
      hidden: true,
      on: { input: renderMenu },
    });
    currentInfoButton = h('button', {
      type: 'button',
      class: 'vod-source-info-trigger vod-source-info-current',
      'aria-label': '当前片源信息',
      'aria-controls': popoverId,
      'aria-expanded': 'false',
      on: {
        click: () => { if (currentEntry) toggleInfoPin(currentEntry, currentInfoButton); },
        mouseenter: () => { if (currentEntry) previewInfo(currentEntry, currentInfoButton); },
        mouseleave: () => { if (currentEntry) hidePreviewInfo(currentEntry); },
        focusin: () => { if (currentEntry) previewInfo(currentEntry, currentInfoButton); },
        focusout: event => {
          if (!nodeContains(currentInfoButton, event && event.relatedTarget)) {
            hidePreviewInfo(currentEntry);
          }
        },
      },
    }, 'ⓘ');
    popover = h('div', {
      class: 'source-info source-info-popover',
      id: popoverId,
      role: 'tooltip',
      hidden: true,
    });
    field.replaceWith(h('div', { class: 'vod-picker-field' },
      h('span', { class: 'vod-picker-label' }, hasSettings ? '来源' : '片源'),
      trigger,
      currentInfoButton,
      ...(manageButton ? [manageButton] : []),
      menuSearch,
      menu,
      popover));

    element.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        if (settingsPanel && !settingsPanel.hidden) {
          event.preventDefault();
          closeSettings();
          return;
        }
        const menuOpen = menu && !menu.hidden;
        if (activeInfo || menuOpen) {
          event.preventDefault();
          closeInfo();
          if (menuOpen) {
            closeMenu();
            focusNode(trigger);
          }
        }
        return;
      }
      if(settingsPanel && !settingsPanel.hidden)return;
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      toggle(true);
      const buttons = chooseButtons;
      if (!buttons.length) return;
      const index = buttons.indexOf(event.target);
      const nextIndex = index < 0
        ? (step > 0 ? 0 : buttons.length - 1)
        : (index + step + buttons.length) % buttons.length;
      focusNode(buttons[nextIndex]);
    });
    element.addEventListener('focusout', event => {
      if (nodeContains(element, event && event.relatedTarget)) return;
      hidePreviewInfo();
      closeMenu();
    });

    const doc = element.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('pointerdown', handleOutsidePointer, true);
      outsideDocument = doc;
    }
    const view = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    if (view && typeof view.addEventListener === 'function') {
      view.addEventListener('resize', positionInfo);
      view.addEventListener('scroll', positionInfo, true);
      resizeView = view;
    }
    draw();
  }

  function renderMenu() {
    if (!menu) return;
    closeInfo();
    const entries = buildEntries();
    const needle = searchText(menuSearch?.value || '');
    const matches = entries.filter(entry => {
      if (!needle) return true;
      return [entry.name, entry.id, entryScope(entry), entry.groupLabel || '', entry.provider?.id || '']
        .some(value => searchText(value).includes(needle));
    });
    chooseButtons = [];
    infoButtons = [];
    const nodes = [];
    function optionFor(entry) {
      let infoButton;
      const chooseButton = h('button', {
        type: 'button',
        'aria-pressed': String(selected === entry.id),
        on: { click: () => selectEntry(entry) },
      }, entry.name);
      infoButton = h('button', {
        type: 'button',
        class: 'source-info-trigger',
        'aria-label': entry.name + ' 的信息',
        'aria-controls': popoverId,
        'aria-expanded': 'false',
        dataset: { infoKey: entry.key },
        on: {
          click: event => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            toggleInfoPin(entry, infoButton);
          },
        },
      }, 'ⓘ');
      chooseButtons.push(chooseButton);
      infoButtons.push(infoButton);
      let option;
      option = h('div', {
        class: 'source-option',
        on: {
          mouseenter: () => previewInfo(entry, infoButton),
          mouseleave: () => hidePreviewInfo(entry),
          focusin: () => previewInfo(entry, infoButton),
          focusout: event => {
            if (!nodeContains(option, event && event.relatedTarget)) hidePreviewInfo(entry);
          },
        },
      }, chooseButton, infoButton);
      return option;
    }

    const allEntry = matches.find(entry => entry.kind === 'all');
    if (allEntry) nodes.push(optionFor(allEntry));
    const favoriteEntry = matches.find(entry => entry.kind === 'favorites');
    if (favoriteEntry) nodes.push(optionFor(favoriteEntry));
    for (const group of SOURCE_GROUPS) {
      const list = matches.filter(entry => entry.kind === 'source' && entry.row.builtin === group.builtin);
      if (list.length) nodes.push(h('strong', {}, group.label));
      for (const entry of list) nodes.push(optionFor(entry));
    }
    const pluginEntries = matches.filter(entry => entry.kind === 'plugin');
    if (pluginEntries.length) nodes.push(h('strong', {}, hasSettings?'扩展来源':'HPP 插件'));
    for (const entry of pluginEntries) nodes.push(optionFor(entry));
    const hubEntries = matches.filter(entry => entry.kind === 'hub');
    if (hubEntries.length) nodes.push(h('strong', {}, 'HGhub 来源'));
    for (const entry of hubEntries) nodes.push(optionFor(entry));
    if (!nodes.length) nodes.push(h('p', {class: 'vod-picker-empty'}, '没有匹配的来源。'));
    if (reload) nodes.push(h('button', { type: 'button', class: 'vod-picker-retry', on: { click: reload } }, '插件列表加载失败，重试'));
    menu.replaceChildren(...nodes);
    syncInfoButtons();
  }

  function draw() {
    if (!trigger) return;
    closeInfo();
    const entries = buildEntries();
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    currentEntry = byId.get(selected) || null;
    trigger.textContent = (currentEntry ? currentEntry.name : cleanLabel(selected, allSourcesLabel)) + ' ▾';
    scopeHint.textContent = '搜索范围：' + entryScope(currentEntry);

    if (currentEntry) {
      currentInfoButton.hidden = false;
      currentInfoButton.disabled = false;
      currentInfoButton.dataset.infoKey = currentEntry.key;
      currentInfoButton.setAttribute('aria-label', '当前片源 ' + currentEntry.name + ' 的信息');
    } else {
      currentInfoButton.hidden = true;
      currentInfoButton.disabled = true;
      currentInfoButton.dataset.infoKey = '';
      currentInfoButton.setAttribute('aria-label', '当前片源信息');
    }
    renderMenu();
  }

  function currentSettingsSources() {
    const sources = rows
      .filter(row => row.id !== TUXIAOBEI_SOURCE)
      .map(row => ({ id: row.id, kind: 'vod', name: row.name }));
    for (const plugin of plugins) {
      sources.push({
        id: plugin.id,
        kind: 'hpp',
        name: plugin.name,
        pluginId: plugin.pluginId,
        version: plugin.version,
        apiHost: plugin.apiHost,
        mediaHost: plugin.mediaHost,
      });
    }
    return sources;
  }

  function buildSettingsDraft() {
    const config = loadAggregateSettings(uid);
    const draft = new Map();
    for (const source of currentSettingsSources()) {
      const stored = config.sources[source.id] || null;
      if (source.kind === 'vod') {
        draft.set(source.id, {
          favorite: Boolean(stored && stored.favorite === true),
          aggregateEnabled: stored && typeof stored.aggregateEnabled === 'boolean'
            ? stored.aggregateEnabled
            : true,
          priority: normalizeAggregatePriority(stored && stored.priority),
          consent: false,
          staleConsent: false,
        });
      } else {
        const consentValid = Boolean(stored && aggregateConsentMatches(stored.consent, source));
        draft.set(source.id, {
          favorite: Boolean(stored && stored.favorite === true),
          aggregateEnabled: Boolean(stored && stored.aggregateEnabled === true),
          priority: normalizeAggregatePriority(stored && stored.priority),
          consent: consentValid,
          staleConsent: Boolean(stored?.expired || (stored?.consent && !consentValid)),
        });
      }
    }
    return draft;
  }

  function checkboxControl(source, field, labelText, checked, onChange) {
    const input = h('input', {
      type: 'checkbox',
      dataset: { aggregateSource: source.id, aggregateField: field },
      on: { change: onChange },
    });
    input.checked = Boolean(checked);
    return {
      input,
      label: h('label', { class: 'aggregate-settings-check' }, input, h('span', {}, labelText)),
    };
  }

  function renderSettingsRow(source) {
    const state = settingsDraft && settingsDraft.get(source.id);
    if (!state) return h('div', { class: 'aggregate-settings-row', hidden: true });
    const favoriteControl = checkboxControl(source, 'favorite', '设为常用', state.favorite, () => {
      state.favorite = favoriteControl.input.checked === true;
    });
    const aggregateControl = checkboxControl(source, 'aggregateEnabled', '参与聚合', state.aggregateEnabled, () => {
      state.aggregateEnabled = aggregateControl.input.checked === true;
    });
    const priorityInput = h('input', {
      class: 'aggregate-settings-priority-input',
      type: 'number',
      step: '1',
      inputmode: 'numeric',
      'aria-label': source.name + ' 优先级',
      dataset: { aggregateSource: source.id, aggregateField: 'priority' },
      on: {
        input: () => {
          const number = Number(priorityInput.value);
          state.priority = normalizeAggregatePriority(Number.isFinite(number) ? number : 0);
        },
        change: () => {
          const number = Number(priorityInput.value);
          state.priority = normalizeAggregatePriority(Number.isFinite(number) ? number : 0);
        },
      },
    });
    priorityInput.value = String(state.priority);

    const metaParts = [];
    if (source.kind === 'hpp') {
      if (source.pluginId) metaParts.push('插件 ID：' + source.pluginId);
      if (source.version) metaParts.push('版本：' + source.version);
      if (source.apiHost) metaParts.push('API 主机：' + source.apiHost);
      if (source.mediaHost) metaParts.push('媒体主机：' + source.mediaHost);
    }
    const sourceHead = h('div', { class: 'aggregate-settings-source' },
      h('strong', {}, source.name),
      h('span', { class: 'aggregate-settings-id' },
        (source.kind === 'hpp' ? 'HPP 插件' : '普通片源') + ' · ' + source.id));
    if (metaParts.length) {
      sourceHead.append(h('p', { class: 'aggregate-settings-meta' }, metaParts.join(' · ')));
    }

    const controls = h('div', { class: 'aggregate-settings-controls' },
      favoriteControl.label,
      aggregateControl.label,
      h('label', { class: 'aggregate-settings-priority' },
        h('span', {}, '优先级'),
        priorityInput));
    const rowChildren = [sourceHead, controls];

    if (source.kind === 'hpp') {
      const consent = checkboxControl(source, 'consent', '', state.consent, () => {
        state.consent = consent.input.checked === true;
        if (!state.consent) {
          state.aggregateEnabled = false;
          state.favorite = false;
          favoriteControl.input.checked = false;
          aggregateControl.input.checked = false;
        } else {
          state.staleConsent = false;
        }
      });
      const consentWrapper = h('div', { class: 'aggregate-settings-consent-row' },
        h('label', { class: 'aggregate-settings-consent' },
          consent.input,
          h('span', {}, '我已知晓：第三方插件将收到搜索词，并同意按当前安装 ID、版本和主机发送查询。')));
      if (state.staleConsent) {
        consentWrapper.append(h('p', { class: 'aggregate-settings-warning' },
          '插件版本或主机已变化，原授权已失效，需要重新勾选并保存。'));
      }
      const revoke = h('button', {
        type: 'button',
        class: 'aggregate-settings-revoke',
        dataset: { aggregateSource: source.id, aggregateAction: 'revoke' },
        on: {
          click: () => {
            if(revokeAggregateSettings(uid,source.id))return;
            state.consent = false;
            state.aggregateEnabled = false;
            state.staleConsent = false;
            consent.input.checked = false;
            aggregateControl.input.checked = false;
            consentWrapper.replaceChildren(
              h('label', { class: 'aggregate-settings-consent' },
                consent.input,
                h('span', {}, '我已知晓：第三方插件将收到搜索词，并同意按当前安装 ID、版本和主机发送查询。')));
          },
        },
      }, '撤销授权');
      consentWrapper.append(revoke);
      rowChildren.push(consentWrapper);
    }

    return h('div', {
      class: 'aggregate-settings-row' + (source.kind === 'hpp' ? ' is-hpp' : ''),
      dataset: { aggregateSource: source.id },
    }, ...rowChildren);
  }

  function ensureSettingsPanel() {
    if (settingsPanel) return settingsPanel;
    settingsPanel = h('div', {
      class: 'vod-aggregate-settings',
      id: 'vod-aggregate-settings-' + pickerId,
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'vod-aggregate-settings-title-' + pickerId,
      tabindex: '-1',
      hidden: true,
      on: {
        click: event => {
          if (event && event.target === settingsPanel) closeSettings();
        },
        keydown: event => {
          if(event?.key==='Tab'){
            const nodes=Array.from(settingsPanel.querySelectorAll('button:not(:disabled),input:not(:disabled)'));
            const first=nodes[0],last=nodes[nodes.length-1];
            if(first && (event.target===settingsPanel || (event.shiftKey?event.target===first:event.target===last))){
              event.preventDefault();
              focusNode(event.shiftKey?last:first);
            }
          }
          if (event && event.key === 'Escape') {
            event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
            closeSettings();
          }
        },
      },
    });
    element.append(settingsPanel);
    return settingsPanel;
  }

  function renderSettingsPanel() {
    if (!settingsPanel || !settingsDraft) return;
    const sources = currentSettingsSources();
    const rowNodes = sources.map(source => renderSettingsRow(source));
    const card = h('div', { class: 'aggregate-settings-card' },
      h('div', { class: 'aggregate-settings-head' },
        h('div', {},
          h('h3', { id: 'vod-aggregate-settings-title-' + pickerId }, '管理搜索范围'),
          h('p', {}, '选择“全部来源”和“我的常用来源”使用的片源。常用与参与聚合互不影响。')),
        h('button', {
          type: 'button',
          class: 'aggregate-settings-close',
          'aria-label': '关闭搜索范围设置',
          on: { click: () => closeSettings() },
        }, '×')),
      rowNodes.length
        ? h('div', { class: 'aggregate-settings-list' }, ...rowNodes)
        : h('p', { class: 'aggregate-settings-empty' }, '暂无可管理的来源。'),
      h('div', { class: 'aggregate-settings-foot' },
        h('span', { class: 'aggregate-settings-note' }, '参与搜索需点击保存确认。撤销授权立即生效。'),
        h('div', { class: 'aggregate-settings-actions' },
          h('button', {
            type: 'button',
            class: 'aggregate-settings-cancel',
            dataset: { aggregateAction: 'cancel' },
            on: { click: () => closeSettings() },
          }, '取消'),
          h('button', {
            type: 'button',
            class: 'aggregate-settings-save',
            dataset: { aggregateAction: 'save' },
            on: { click: () => { saveSettingsFromPanel(); } },
          }, '保存'))));
    settingsPanel.replaceChildren(card);
  }

  function openSettings() {
    if (destroyed || !hasSettings) return;
    closeInfo();
    closeMenu();
    const panel = ensureSettingsPanel();
    settingsDraft = buildSettingsDraft();
    renderSettingsPanel();
    panel.hidden = false;
    if (manageButton) manageButton.setAttribute('aria-expanded', 'true');
    focusNode(panel);
  }

  function closeSettings() {
    if (!settingsPanel || settingsPanel.hidden) return false;
    settingsPanel.hidden = true;
    settingsDraft = null;
    if (manageButton) {
      manageButton.setAttribute('aria-expanded', 'false');
      focusNode(manageButton);
    }
    return true;
  }

  function saveSettingsFromPanel() {
    if (destroyed || !hasSettings || !settingsDraft) return false;
    const existing = loadAggregateSettings(uid);
    const nextSources = {};
    for (const [id, record] of Object.entries(existing.sources)) {
      nextSources[id] = { ...record };
    }
    for (const source of currentSettingsSources()) {
      const state = settingsDraft.get(source.id);
      if (!state) continue;
      if (source.kind === 'vod') {
        nextSources[source.id] = {
          favorite: state.favorite === true,
          aggregateEnabled: state.aggregateEnabled !== false,
          priority: normalizeAggregatePriority(state.priority),
        };
      } else {
        const consent = state.consent ? aggregateConsentForSource(source) : null;
        if (!consent && (state.favorite || state.aggregateEnabled)) {
          const warning=settingsPanel?.querySelector?.('.aggregate-settings-note');
          if(warning)warning.textContent='请确认「'+source.name+'」接收搜索词，或取消该来源的常用及聚合选项。';
          const target=Array.from(settingsPanel?.querySelectorAll?.('input[data-aggregate-field="consent"]')||[])
            .find(n=>n.dataset.aggregateSource===source.id);
          focusNode(target);
          return false;
        }
        nextSources[source.id] = {
          favorite: state.favorite === true,
          aggregateEnabled: Boolean(consent) && state.aggregateEnabled === true,
          priority: normalizeAggregatePriority(state.priority),
          consent,
        };
      }
    }
    const changed = saveAggregateSettings(uid, {
      version: 1,
      sources: nextSources,
    });
    if (settingsPanel && !settingsPanel.hidden) closeSettings();
    return changed;
  }

  function setPlugins(list, retryLoad) {
    if (destroyed) return;
    reload = typeof retryLoad === 'function' ? retryLoad : null;
    if(settingsPanel&&!settingsPanel.hidden)closeSettings();
    plugins = normalizePlugins(list);
    if(hasSettings)selectAggregateSources(uid,currentSettingsSources(),'');
    enhance();
    renderOptions();
  }

  function setHubProviders(list, onSelect) {
    if (destroyed) return;
    const next = normalizeHubProviders(list);
    hubProviders = next;
    hubSelect = typeof onSelect === 'function' ? onSelect : null;
    const ids = new Set(hubProviders.map(provider => provider.id));
    if (ids.has(pendingSelection)) {
      selected = pendingSelection;
      pendingSelection = '';
    }
    if (!hubProviders.length && pendingSelection.startsWith('hub:')) pendingSelection = '';
    if (selected.startsWith('hub:') && !ids.has(selected)) selected = ALL_SOURCES;
    enhance();
    renderOptions();
  }

  function showStatus(message = '', error = false) {
    status.textContent = message;
    status.hidden = !message;
    status.className = 'vod-picker-status' + (error ? ' is-error' : '');
    status.setAttribute('role', error ? 'alert' : 'status');
  }

  function setBusy(busy) {
    element.dataset.state = busy ? 'loading' : element.dataset.state;
    select.setAttribute('aria-busy', String(busy));
    retry.disabled = busy;
  }

  function renderOptions() {
    const knownHub = hubProviders.some(provider => provider.id === selected);
    if (selected && selected !== FAVORITE_SOURCES && !selected.startsWith('hpp:') && !knownHub && !known.has(selected)) {
      selected = ALL_SOURCES;
    }
    const options = [
      h('option', { value: ALL_SOURCES, selected: selected === ALL_SOURCES }, allSourcesLabel),
    ];
    if (showFavoritesEntry()) {
      options.push(h('option', {
        value: FAVORITE_SOURCES,
        selected: selected === FAVORITE_SOURCES,
      }, '我的常用来源'));
    }
    for (const group of SOURCE_GROUPS) {
      const items = rows.filter(row => row.builtin === group.builtin);
      if (!items.length) continue;
      options.push(h('optgroup', { label: group.label },
        ...items.map(row => h('option', {
          value: row.id,
          selected: row.id === selected,
        }, row.name))));
    }
    if (plugins.length) options.push(h('optgroup', {label: 'HPP 插件'},
      ...plugins.map(plugin => h('option', {value: plugin.id, selected: plugin.id === selected}, plugin.name))));
    if (hubProviders.length) options.push(h('optgroup', {label: 'HGhub 来源'},
      ...hubProviders.map(provider => h('option', {value: provider.id, selected: provider.id === selected}, provider.name))));
    select.replaceChildren(...options);
    select.value = selected;
    draw();
  }

  function handleSelection() {
    if (destroyed) return;
    const raw = typeof select.value === 'string' ? select.value : ALL_SOURCES;
    const knownPlugin = plugins.some(plugin => plugin.id === raw);
    const knownHub = hubProviders.some(provider => provider.id === raw);
    selected = raw === ALL_SOURCES || raw === FAVORITE_SOURCES || known.has(raw) || knownPlugin || knownHub ? raw : ALL_SOURCES;
    if (select.value !== selected) select.value = selected;
    const hub = hubProviders.find(provider => provider.id === selected);
    if (hub) {
      try { hubSelect?.(hub.id.slice(4)); } catch { /* The host owns provider selection errors. */ }
    } else if (typeof onChange === 'function') onChange(selected);
  }

  async function load() {
    if (destroyed || loading) return;
    loading = true;
    const sequence = ++loadSequence;
    element.dataset.state = 'loading';
    setBusy(true);
    retry.hidden = true;
    showStatus('正在加载片源…');
    try {
      if (typeof api !== 'function') throw new Error('缺少请求接口');
      const payload = await api('/api/vod/sources');
      if (destroyed || sequence !== loadSequence) return;
      const nextRows = normalizeSources(payload).filter(row => row.id !== TUXIAOBEI_SOURCE);
      if (tuxiaobeiEnabled()) {
        nextRows.push({
          id: TUXIAOBEI_SOURCE,
          name: TUXIAOBEI_NAME,
          builtin: false,
          adapter: 'TVBox',
          capabilities: null,
        });
      }
      rows = nextRows;
      known = new Set(rows.map(row => row.id));
      rowsResolved = true;
      if (known.has(pendingSelection)) {
        selected = pendingSelection;
        pendingSelection = '';
      } else if (pendingSelection && !pendingSelection.startsWith('hub:')) {
        pendingSelection = '';
      }

      renderOptions();
      element.dataset.state = 'ready';
      setBusy(false);
      retry.hidden = true;
      showStatus('');
    } catch {
      if (destroyed || sequence !== loadSequence) return;
      element.dataset.state = 'error';
      setBusy(false);
      retry.hidden = false;
      showStatus('片源列表暂时无法加载，仍可使用' + allSourcesLabel + '。', true);
    } finally {
      if (sequence === loadSequence) loading = false;
    }
  }

  function restoreSelection(value) {
    if (destroyed) return false;
    const id = typeof value === 'string' ? value : '';
    if (id === 'hpp:') return false;
    if (id === FAVORITE_SOURCES) {
      pendingSelection = '';
      selected = id;
      renderOptions();
      return true;
    }
    if (id.startsWith('hub:')) {
      if (!hubProviders.some(provider => provider.id === id)) {
        if (!rowsResolved) {
          pendingSelection = id;
          return true;
        }
        pendingSelection = '';
        return false;
      }
      pendingSelection = '';
      selected = id;
      select.value = id;
      draw();
      return true;
    }
    if (id && !id.startsWith('hpp:') && !known.has(id)) {
      if (rowsResolved) return false;
      pendingSelection = id;
      return true;
    }
    pendingSelection = '';
    selected = id;
    select.value = id;
    draw();
    return true;
  }

  function reset() {
    pendingSelection = '';
    if (destroyed) return;
    selected = ALL_SOURCES;
    renderOptions();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    loading = false;
    loadSequence++;
    if (unsubscribeSettings) {
      unsubscribeSettings();
      unsubscribeSettings = null;
    }
    if (settingsPanel) settingsPanel.hidden = true;
    if (outsideDocument) {
      outsideDocument.removeEventListener('pointerdown', handleOutsidePointer, true);
      outsideDocument = null;
    }
    if (resizeView) {
      resizeView.removeEventListener('resize', positionInfo);
      resizeView.removeEventListener('scroll', positionInfo, true);
      resizeView = null;
    }
    closeInfo();
    if (menu) menu.hidden = true;
    hubProviders = [];
    hubSelect = null;
    if (trigger) {
      trigger.disabled = true;
      trigger.setAttribute('aria-expanded', 'false');
    }
    if (currentInfoButton) currentInfoButton.disabled = true;
    if (manageButton) manageButton.disabled = true;
    select.disabled = true;
    select.setAttribute('aria-busy', 'false');
    retry.disabled = true;
    retry.hidden = true;
    element.dataset.state = 'destroyed';
    showStatus('');
  }

  const ready = load();
  if (hasSettings) {
    unsubscribeSettings = subscribeAggregateSettings(uid, () => {
      if (destroyed) return;
      if (settingsPanel && !settingsPanel.hidden) closeSettings();
      if (trigger) draw();
      if (onSettingsChange) {
        try { onSettingsChange(); } catch { /* The caller owns query cleanup. */ }
      }
    });
  }
  return {
    element, ready, reset, closeOverlay, destroy, setPlugins, setHubProviders, restoreSelection,
    getSelection: () => destroyed ? ALL_SOURCES : selected,
  };
}

/**
 * Create a native, grouped category selector for one VOD source.
 * Empty category lists return a short hint instead of an unusable select.
 *
 * @param {(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) => any} h
 * @param {Array<{id: string, name: string, parentId?: string}>} categories
 * @param {string} selected
 * @param {(id: string) => void} [onChange]
 * @returns {any}
 */
export function createCategoryPicker(h, categories, selected, onChange) {
  const rows = normalizeCategories(categories);
  if (!rows.length) {
    return h('div', {
      class: 'vod-picker vod-category-picker is-empty',
      role: 'status',
    }, h('span', { class: 'vod-picker-hint' }, '当前片源未提供分类，请使用搜索查找影片。'));
  }

  const byId = new Map(rows.map(row => [row.id, row]));
  for (const row of rows) {
    const parentId = row.parentId;
    row.parentId = parentId && parentId !== row.id && byId.has(parentId) ? parentId : '';
  }

  const children = new Map();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = children.get(row.parentId);
    if (list) list.push(row);
    else children.set(row.parentId, [row]);
  }

  const known = new Set(rows.map(row => row.id));
  const active = typeof selected === 'string' && known.has(selected) ? selected : ALL_CATEGORIES;
  const visited = new Set();
  const nodes = [];

  function optionFor(row, depth) {
    const label = depth > 1 ? '　'.repeat(depth - 1) + row.name : row.name;
    return h('option', {
      value: row.id,
      selected: row.id === active,
      dataset: { parentId: row.parentId, depth: String(depth) },
      ...(depth > 1 ? { 'aria-label': row.name } : {}),
    }, label);
  }

  function addDescendants(row, depth, target) {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    target.push(optionFor(row, depth));
    for (const child of children.get(row.id) || []) {
      addDescendants(child, depth + 1, target);
    }
  }

  function addRoot(row) {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    const rootChildren = (children.get(row.id) || []).filter(child => !visited.has(child.id));
    if (!rootChildren.length) {
      nodes.push(optionFor(row, 0));
      return;
    }
    const groupOptions = [optionFor(row, 0)];
    for (const child of rootChildren) addDescendants(child, 1, groupOptions);
    nodes.push(h('optgroup', { label: row.name }, ...groupOptions));
  }

  for (const row of rows) if (!row.parentId) addRoot(row);
  // A malformed cycle has no root. Promote its first node so every valid
  // category still appears exactly once and cannot loop forever.
  for (const row of rows) if (!visited.has(row.id)) addRoot(row);

  const select = h('select', {
    class: 'vod-picker-select',
    'aria-label': '选择片源分类',
    on: {
      change: () => {
        const raw = typeof select.value === 'string' ? select.value : ALL_CATEGORIES;
        const next = raw === ALL_CATEGORIES || known.has(raw) ? raw : ALL_CATEGORIES;
        if (select.value !== next) select.value = next;
        if (typeof onChange === 'function') onChange(next);
      },
    },
  }, h('option', { value: ALL_CATEGORIES, selected: active === ALL_CATEGORIES }, '全部分类'), ...nodes);
  select.value = active;

  return h('div', { class: 'vod-picker vod-category-picker' },
    h('label', { class: 'vod-picker-field' },
      h('span', { class: 'vod-picker-label' }, '分类'),
      select));
}
