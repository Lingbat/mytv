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
const SOURCE_GROUPS = [
  { builtin: true, label: '内置片源' },
  { builtin: false, label: '自定义片源' },
];

function cleanLabel(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const label = value.trim();
  return label || fallback;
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
 * @returns {{element: any, reset: () => void, destroy: () => void}}
 */
export function createVodPicker(h, api, onChange) {
  let destroyed = false;
  let loading = false;
  let loadSequence = 0;
  let selected = ALL_SOURCES;
  let rows = [];
  let known = new Set();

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
  const select = h('select', {
    class: 'vod-picker-select',
    'aria-label': '选择点播片源',
    on: { change: handleSelection },
  }, h('option', { value: ALL_SOURCES, selected: true }, '全部片源'));

  const element = h('div', {
    class: 'vod-picker vod-source-picker',
    dataset: { state: 'loading' },
  },
    h('label', { class: 'vod-picker-field' },
      h('span', { class: 'vod-picker-label' }, '片源'),
      select),
    status,
    retry);

  // Keep the native picker as a fallback for standalone consumers.
  let plugins = [], trigger, menu, reload;
  function enhance() {
    const field = select.parentNode;
    if (!field || trigger) return;
    select.hidden = true;
    trigger = h('button',{type:'button',class:'vod-picker-select','aria-expanded':'false',
      on:{click:()=>toggle(menu.hidden)}});
    menu = h('div',{class:'source-menu',hidden:true});
    field.replaceWith(h('div',{class:'vod-picker-field'},'片源',trigger,menu));
    element.addEventListener('keydown',event=>{
      if(event.key==='Escape'){toggle(false);trigger.focus();return;}
      const step = {ArrowDown:1,ArrowUp:-1}[event.key];
      if(!step)return;
      event.preventDefault();
      toggle(true);
      const buttons=[...menu.querySelectorAll('.source-option button:first-child')];
      const index=buttons.indexOf(event.target);
      buttons[index<0?(step>0?0:buttons.length-1):(index+step+buttons.length)%buttons.length]?.focus();
    });
    element.addEventListener('focusout',event=>{
      if(!element.contains(event.relatedTarget)) toggle(false);
    });
    draw();
  }
  function toggle(open){
    menu.hidden=!open;
    trigger.setAttribute('aria-expanded',String(open));
  }
  function draw(){
    if(!trigger)return;
    const entries=[];
    function add(id,name,info){
      if(selected===id) trigger.textContent=name+' ▾';
      const choose=h('button',{type:'button','aria-pressed':String(id===selected),on:{click:()=>{
        toggle(false);trigger.focus();
        if(selected===id && !id.startsWith('hpp:'))return;
        selected=id;
        select.value=id;
        draw();
        onChange(id);
      }}},name);
      const hint=h('span',{class:'source-info'},info);
      const more=h('button',{type:'button','aria-label':name+' 的信息',on:{click:()=>more.focus()}},'ⓘ');
      entries.push(h('div',{class:'source-option'},choose,more,hint));
    }
    add('','全部片源','聚合普通片源，不调用插件');
    for(const group of SOURCE_GROUPS){
      const list=rows.filter(r=>r.builtin===group.builtin);
      if(list.length) entries.push(h('strong',{},group.label));
      for(const r of list)add(r.id,r.name,group.label+' · '+r.id);
    }
    if(plugins.length) entries.push(h('strong',{},'HPP 插件'));
    for(const p of plugins)add('hpp:'+p.id,p.name,'HPP 1 · 普通 · 已启用 · '+p.pluginId+' · v'+p.version);
    if(reload) entries.push(h('button',{type:'button',class:'vod-picker-retry',on:{click:reload}},'插件列表加载失败，重试'));
    menu.replaceChildren(...entries);
  }
  function setPlugins(list,retryLoad){
    if(destroyed)return;
    reload=retryLoad;
    plugins=list;
    enhance();
    draw();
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
    if (selected && !selected.startsWith('hpp:') && !known.has(selected)) selected = ALL_SOURCES;
    const options = [
      h('option', { value: ALL_SOURCES, selected: selected === ALL_SOURCES }, '全部片源'),
    ];
    for (const group of SOURCE_GROUPS) {
      const items = rows.filter(row => row.builtin === group.builtin);
      if (!items.length) continue;
      options.push(h('optgroup', { label: group.label },
        ...items.map(row => h('option', {
          value: row.id,
          selected: row.id === selected,
        }, row.name))));
    }
    select.replaceChildren(...options);
    select.value = selected;
    draw();
  }

  function handleSelection() {
    if (destroyed) return;
    const raw = typeof select.value === 'string' ? select.value : ALL_SOURCES;
    selected = raw === ALL_SOURCES || known.has(raw) ? raw : ALL_SOURCES;
    if (select.value !== selected) select.value = selected;
    if (typeof onChange === 'function') onChange(selected);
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
      const nextRows = normalizeSources(payload);
      rows = nextRows;
      known = new Set(rows.map(row => row.id));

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
      showStatus('片源列表暂时无法加载，仍可使用全部片源。', true);
    } finally {
      if (sequence === loadSequence) loading = false;
    }
  }

  function reset() {
    if (destroyed) return;
    selected = ALL_SOURCES;
    renderOptions();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    loading = false;
    loadSequence++;
    select.disabled = true;
    select.setAttribute('aria-busy', 'false');
    retry.disabled = true;
    retry.hidden = true;
    element.dataset.state = 'destroyed';
    showStatus('');
  }

  void load();
  return { element, reset, destroy, setPlugins };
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
