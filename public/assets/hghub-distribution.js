const text = value => typeof value === 'string' ? value : '';
const safeLabel = (value, fallback = '') => text(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() || fallback;
const safeError = error => safeLabel(error?.message, '请求失败，请重试。').replace(/https?:\/\/[^\s"'<>]+/gi, '地址');

function publicHttps(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.port || url.hash) return null;
    return url.href;
  } catch {
    return null;
  }
}

function localPluginMap(value) {
  const map = new Map();
  for (const plugin of Array.isArray(value) ? value : []) {
    const id = safeLabel(plugin?.id, '').slice(0, 128);
    const version = safeLabel(plugin?.version, '').slice(0, 80);
    if (id && version) map.set(id, { version, origin: publicHttps(plugin?.origin) });
  }
  return map;
}

function remotePlugin(value) {
  const id = safeLabel(value?.id, '').slice(0, 128);
  const name = safeLabel(value?.name, '').slice(0, 160);
  const version = safeLabel(value?.version, '').slice(0, 80);
  const url = publicHttps(value?.url);
  if (!id || !name || !version || !url) return null;
  return { id, name, version, url };
}

function versionMark(plugin, installed) {
  const current = installed.get(plugin.id);
  if (!current) return '未安装';
  if (current.version === plugin.version) return '当前版本';
  return `版本差异，当前 v${current.version}`;
}

/** Mount the independent HTTPS HGhub distribution checker. */
export function mountDistribution(root, {
  h,
  apiRequest,
  privateSpace = false,
  plugins = [],
  onCode,
  onError,
} = {}) {
  if (!root || typeof h !== 'function' || typeof apiRequest !== 'function') return () => {};
  const reportError = error => {
    const normalized = error instanceof Error ? error : new Error(safeError(error));
    try { onError?.(normalized); } catch {}
    feedback.textContent = safeError(normalized);
    feedback.setAttribute?.('data-hghub-distribution-tone', 'error');
  };
  let disposed = false;
  let sequence = 0;
  let busy = false;
  const controllers = new Set();
  const installed = localPluginMap(plugins);
  let discovered = [];
  let origin = '';

  const panel = h('section', { class: 'hghub-distribution', 'data-hghub-distribution-role': 'panel' });
  const feedback = h('p', { class: 'hghub-distribution-feedback', role: 'status', 'data-hghub-distribution-role': 'feedback' });
  const urlInput = h('input', {
    type: 'url',
    inputmode: 'url',
    autocomplete: 'off',
    placeholder: 'https://example.com/plugin.js',
    'aria-label': '公开 HTTPS 订阅或插件地址',
    'data-hghub-distribution-field': 'url',
  });
  const installedSelect = h('select', { 'aria-label': '已安装订阅', 'data-hghub-distribution-field': 'installed' });
  const checkButton = h('button', { type: 'submit', 'data-hghub-distribution-action': 'check' }, '检查地址');
  const form = h('form', { 'data-hghub-distribution-action': 'form' },
    h('label', {}, '公开 HTTPS 地址', urlInput),
    installedSelect,
    checkButton,
  );
  const result = h('section', { 'data-hghub-distribution-role': 'result', hidden: true });
  const pluginSelect = h('select', { 'aria-label': '远程插件', 'data-hghub-distribution-field': 'plugin' });
  const fetchButton = h('button', { type: 'button', 'data-hghub-distribution-action': 'fetch', disabled: true }, '获取选中插件');
  const selection = h('div', { class: 'hghub-distribution-selection', hidden: true }, pluginSelect, fetchButton);
  panel.append(
    h('h3', {}, '检查 HGhub 订阅或插件'),
    h('p', { class: 'hghub-distribution-hint' }, '只接受公开 HTTPS 地址。选中后核对版本、分级和媒体域名，确认安装时保存订阅地址。'),
    form,
    feedback,
    selection,
    result,
  );
  root.replaceChildren(panel);

  const alive = token => !disposed && token === sequence;
  const cancel = () => {
    sequence++;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    busy = false;
    checkButton.disabled = false;
    fetchButton.disabled = !discovered.length;
  };
  const request = async url => {
    const controller = new AbortController();
    controllers.add(controller);
    try {
      return await apiRequest('/api/admin/hghub/distribution', {
        method: 'POST',
        body: { url, ...(privateSpace ? { space: 'private' } : {}) },
        signal: controller.signal,
      });
    } finally {
      controllers.delete(controller);
    }
  };
  const showCode = (code, expectedId, expectedVersion, source) => {
    if (typeof code !== 'string' || !code) throw new Error('未返回可审核的插件文件。');
    const callback = onCode;
    if (typeof callback !== 'function') throw new Error('无法展示审核摘要。');
    callback({ code, origin: source, expectedId, expectedVersion });
  };
  const renderInstalled = () => {
    installedSelect.replaceChildren(h('option', { value: '' }, '已安装订阅快捷选择'));
    const entries = Array.isArray(plugins) ? plugins : [];
    for (const plugin of entries) {
      const source = publicHttps(plugin?.origin);
      const id = safeLabel(plugin?.id, '未命名插件');
      const version = safeLabel(plugin?.version, '未知');
      if (!source) continue;
      installedSelect.append(h('option', { value: source }, `${id} · v${version}`));
    }
  };
  const renderPlugins = () => {
    pluginSelect.replaceChildren();
    for (const [index, plugin] of discovered.entries()) {
      pluginSelect.append(h('option', { value: String(index) }, `${plugin.name} · v${plugin.version} · ${versionMark(plugin, installed)}`));
    }
    selection.hidden = discovered.length === 0;
    fetchButton.disabled = discovered.length === 0;
    result.hidden = discovered.length === 0;
    result.replaceChildren(discovered.length ? h('p', {}, `发现 ${discovered.length} 个插件，请选择后点击获取。`) : null);
  };
  const begin = () => {
    cancel();
    discovered = [];
    origin = '';
    selection.hidden = true;
    result.hidden = true;
    result.replaceChildren();
    feedback.textContent = '';
    feedback.setAttribute?.('data-hghub-distribution-tone', '');
    const token = sequence;
    const source = publicHttps(urlInput.value);
    if (!source) {
      const error = new Error('请输入公开 HTTPS 地址。');
      reportError(error);
      return;
    }
    origin = source;
    busy = true;
    checkButton.disabled = true;
    feedback.textContent = '正在检查…';
    void request(source).then(response => {
      if (!alive(token)) return;
      if (typeof response?.code === 'string') {
        showCode(response.code, undefined, undefined, origin);
        feedback.textContent = '已获取文件，请核对下方摘要。';
        return;
      }
      const values = Array.isArray(response?.plugins) ? response.plugins.map(remotePlugin).filter(Boolean) : [];
      if (!values.length) throw new Error('地址未返回可审核的插件清单。');
      discovered = values;
      renderPlugins();
      feedback.textContent = '已获取清单，请明确选择插件。';
    }).catch(error => {
      if (alive(token) && error?.name !== 'AbortError') reportError(error);
    }).finally(() => {
      if (alive(token)) { busy = false; checkButton.disabled = false; }
    });
  };
  const fetchSelected = () => {
    if (busy || !discovered.length) return;
    const index = Number(pluginSelect.value);
    const plugin = Number.isInteger(index) ? discovered[index] : null;
    if (!plugin) { reportError(new Error('请选择要获取的插件。')); return; }
    cancel();
    const token = sequence;
    busy = true;
    fetchButton.disabled = true;
    checkButton.disabled = true;
    feedback.textContent = '正在获取选中插件…';
    void request(plugin.url).then(response => {
      if (!alive(token)) return;
      if (typeof response?.code !== 'string') throw new Error('选中地址未返回插件文件。');
      showCode(response.code, plugin.id, plugin.version, origin);
      feedback.textContent = '已获取文件，请核对下方摘要。';
    }).catch(error => {
      if (alive(token) && error?.name !== 'AbortError') reportError(error);
    }).finally(() => {
      if (alive(token)) { busy = false; checkButton.disabled = false; fetchButton.disabled = false; }
    });
  };
  const onSubmit = event => { event.preventDefault(); if (!busy) begin(); };
  const onChange = event => {
    if (event.target === installedSelect && publicHttps(installedSelect.value)) {
      urlInput.value = installedSelect.value;
      feedback.textContent = '已填入已安装订阅地址，请点击检查地址。';
      feedback.setAttribute?.('data-hghub-distribution-tone', '');
    }
  };
  form.addEventListener('submit', onSubmit);
  installedSelect.addEventListener('change', onChange);
  fetchButton.addEventListener('click', fetchSelected);
  renderInstalled();

  return () => {
    if (disposed) return;
    disposed = true;
    cancel();
    form.removeEventListener('submit', onSubmit);
    installedSelect.removeEventListener('change', onChange);
    fetchButton.removeEventListener('click', fetchSelected);
    root.replaceChildren();
  };
}
