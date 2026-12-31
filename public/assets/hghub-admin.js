import { createPinEntry } from './pin-entry.js';
import { mountDistribution } from './hghub-distribution.js';
import { getPrivacySnapshot, unlockPrivacyPin, sendPrivacyLock, broadcastPrivacyLock, subscribePrivacy } from './vod.js';

const asText = (value, fallback = '') => typeof value === 'string' ? value : fallback;
const asVersion = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const errorText = (error, fallback) => asText(error?.message, fallback).replace(/https?:\/\/[^\s"'<>]+/gi, '地址').replace(/\b\d{6}\b/g, 'PIN');

function hostList(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[\n,]+/);
  return [...new Set(values.map(item => String(item).trim().toLowerCase()).filter(Boolean))];
}

function validHosts(value) {
  const hosts = hostList(value);
  if (!hosts.length) return { ok: false, message: '请填写至少一个精确媒体域名。' };
  if (hosts.some(host => host.length > 253 || host.includes('*') || host.includes('/') || host.includes(':') || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host))) {
    return { ok: false, message: '媒体域名必须是精确主机名，不含协议、路径、端口或通配符。' };
  }
  return { ok: true, value: hosts };
}

const capabilityLabels = {
  'home.getSections': '首页', 'home.listSection': '分区', 'catalog.list': '分类浏览',
  'catalog.getCategories': '分类树', 'search.search': '搜索', 'media.getDetail': '详情',
  'media.resolvePlayback': '取流', search: '搜索', browse: '浏览', playback: '取流', detail:'详情', home:'首页', catalog:'分类', endpoints:'端点',
};
const knownCapabilities = ['browse', 'search', 'detail', 'playback'];
const stringList = value => Array.isArray(value) ? [...new Set(value.map(item => String(item).trim()).filter(Boolean))] : [];
function normalizePlugin(plugin, privateMode) {
  const grade = plugin.grade || plugin.rating || (plugin.private ? 'adult' : 'normal');
  const capabilities = stringList(plugin?.capabilities); const methods = stringList(plugin?.methods);
  const supported = new Set([...capabilities,...methods.flatMap(method => ({
    'home.getSections':['home'], 'catalog.list':['catalog'], 'search.search':['search'],
    'media.getDetail':['detail'], 'media.resolvePlayback':['playback']
  })[method] || [])]);
  if (supported.has('home') || supported.has('catalog')) supported.add('browse');
  const capabilityGaps = supported.size ? knownCapabilities.filter(k => !supported.has(k)) : [];
  return { ...plugin, id: asText(plugin?.id), sourceId: asText(plugin?.sourceId), name: asText(plugin?.name), version: asVersion(plugin?.version), revision: asText(plugin?.revision),
    grade, private: Boolean(plugin.private || grade !== 'normal'), mediaHosts: stringList(plugin?.mediaHosts), segmentHosts: stringList(plugin?.segmentHosts),
    repositories: stringList(plugin?.repositories), capabilities, capabilityGaps,
    candidates: hostList(plugin?.candidates).filter(host => validHosts(host).ok), segmentCandidates: hostList(plugin?.segmentCandidates).filter(host => validHosts(host).ok), methods,
    digest: /^[a-f0-9]{64}$/.test(asText(plugin?.digest || plugin?.sha256)) ? asText(plugin.digest || plugin.sha256) : '', pending: Boolean(plugin?.pending),
    duplicateIdSources: stringList(plugin?.duplicateIdSources || plugin?.idSources) };
}

function findDescendant(node, predicate) {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of node.children || []) { const found = child && typeof child === 'object' ? findDescendant(child, predicate) : null; if (found) return found; }
  return null;
}

function canConfirm(root) {
  const view = root?.ownerDocument?.defaultView;
  if (typeof view?.confirm === 'function') return view.confirm.bind(view);
  if (typeof globalThis.confirm === 'function') return globalThis.confirm.bind(globalThis);
  return null;
}

/** Mount the independent HGhub plugin administration panel. */
export function mountHgHubAdmin(root, { h, apiRequest } = {}) {
  if (!root || typeof h !== 'function' || typeof apiRequest !== 'function') return () => {};
  let disposed = false;
  let privateMode = false;
  let plugins = [];
  let preview = null;
  let previewSeq = 0;
  let busy = false;
  let requestSeq = 0;
  let privateAuthorized = false;
  let unlockController = null;
  let unlockInFlight = false;
  const health = new Map();
  const healthControllers = new Map();
  const permissionDrafts = new Map();
  const selectedCandidates = new Set();
  let healthBulk = false;
  let autoRefresh = true;
  let autoRefreshTimer;
  let cacheBusy = false;
  let cacheRequestSeq = 0;
  const alive = () => !disposed && root.isConnected !== false;
  const controllers = new Set();

  const panel = h('section', { class: 'hghub-admin', 'data-hghub-admin-role': 'panel' });
  const heading = h('div', { class: 'hghub-admin-heading' }, h('div', {}, h('h2', {}, 'HGhub 插件管理'), h('p', { class: 'hghub-admin-muted' }, '安装前请完成人工审核，填写的媒体域名必须逐项确认。')));
  const mode = h('div', { class: 'hghub-admin-mode' });
  const normalButton = h('button', { type: 'button', 'data-hghub-admin-action': 'normal' }, '普通目录');
  const privateButton = h('button', { type: 'button', 'data-hghub-admin-action': 'private' }, '私密目录');
  mode.append(normalButton, privateButton); heading.append(mode);
  const guide = h('p', { class: 'hghub-admin-guide', role: 'note' });
  const feedback = h('p', { class: 'hghub-admin-feedback', role: 'status', 'data-hghub-admin-role': 'feedback' });
  const list = h('div', { class: 'hghub-admin-list', 'data-hghub-admin-role': 'list' });
  const pinInput = createPinEntry(h, { inputmode: 'numeric', maxlength: '6', autocomplete: 'off', placeholder: '六位数字 PIN', 'data-hghub-admin-field': 'pin' });
  const unlockButton = h('button', { type: 'button', 'data-hghub-admin-action': 'unlock' }, '解锁私密目录');
  const privateUnlockBox = h('div', { class: 'hghub-admin-unlock', hidden: true }, pinInput, unlockButton);
  pinInput.addEventListener?.('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void unlockPrivate(); } });
  const refresh = h('button', { type: 'button', 'data-hghub-admin-action': 'refresh' }, '刷新');
  const healthAll = h('button', { type: 'button', 'data-hghub-admin-action': 'health-all' }, '检测筛选范围内已启用来源');
  const healthStop = h('button', { type: 'button', 'data-hghub-admin-action': 'health-stop', disabled: true }, '停止检测');
  const autoRefreshInput = h('input', { type: 'checkbox', checked: true, 'data-hghub-admin-field': 'auto-refresh' });
  const autoRefreshLabel = h('label', { class: 'hghub-admin-auto-refresh' }, autoRefreshInput, '每 60 秒刷新候选');
  const fileInput = h('input', { type: 'file', accept: '.js,text/javascript,application/javascript', 'data-hghub-admin-field': 'file' });
  const previewButton = h('button', { type: 'button', 'data-hghub-admin-action': 'preview' }, '预览文件');
  const previewBox = h('section', { class: 'hghub-admin-preview', 'data-hghub-admin-role': 'preview', hidden: true });
  const review = h('input', { type: 'checkbox', 'data-hghub-admin-field': 'review' });
  const rating = h('select', { 'data-hghub-admin-field': 'rating', 'aria-label': '分级' }, h('option', { value: 'normal' }, '普通'), h('option', { value: 'adult' }, '成人'));
  const mediaHosts = h('textarea', { rows: '3', placeholder: 'media.example.com\ncdn.example.com', 'data-hghub-admin-field': 'media-hosts' });
  const segmentHosts = h('textarea', {rows:'2', placeholder:'cdn.example.com', 'data-hghub-admin-field':'segment-hosts'});
  const installButton = h('button', { type: 'button', 'data-hghub-admin-action': 'install', disabled: true }, '确认人工审核并安装');
  const searchInput = h('input', { type: 'search', autocomplete:'off',placeholder: '关键词、插件 ID 或版本', 'data-hghub-admin-field': 'search' });
  const repositoryInput = h('input', { type: 'search', autocomplete:'off',placeholder: '来源仓库', 'data-hghub-admin-field': 'repository' });
  const gradeFilter = h('select', { 'data-hghub-admin-field': 'grade-filter' }, h('option', { value: '' }, '全部分级'), h('option', { value: 'normal' }, '普通'), h('option', { value: 'adult' }, '成人'), h('option', { value: 'missing' }, '未分级'));
  const statusFilter = h('select', { 'data-hghub-admin-field': 'status-filter' }, h('option', { value: '' }, '全部状态'), h('option', { value: 'enabled' }, '已启用'), h('option', { value: 'disabled' }, '已停用'), h('option', { value: 'pending' }, '待验证'));
  const count = h('span',{class:'hghub-admin-muted'});
  const filters = h('div', { class: 'hghub-admin-filters' }, searchInput, repositoryInput, gradeFilter, statusFilter, count);
  const cacheEnabled = h('input', { type: 'checkbox', 'data-hghub-admin-field': 'cache-enabled' });
  const cacheDisk = h('input', { type: 'number', min: '32', max: '2048', step: '1', inputmode: 'numeric', 'data-hghub-admin-field': 'cache-disk' });
  const cacheMemory = h('input', { type: 'number', min: '1', max: '64', step: '1', inputmode: 'numeric', 'data-hghub-admin-field': 'cache-memory' });
  const cacheCoverHours = h('input', { type: 'number', min: '1', max: '168', step: '1', inputmode: 'numeric', 'data-hghub-admin-field': 'cache-cover-hours' });
  const cacheSearchHours = h('input', { type: 'number', min: '1', max: '24', step: '1', inputmode: 'numeric', 'data-hghub-admin-field': 'cache-search-hours' });
  const cacheHomeHours = h('input', { type: 'number', min: '1', max: '24', step: '1', inputmode: 'numeric', 'data-hghub-admin-field': 'cache-home-hours' });
  const cacheDetailMinutes = h('input', { type: 'number', min: '5', max: '1440', step: '1', inputmode: 'numeric', 'data-hghub-admin-field': 'cache-detail-minutes' });
  const cacheRetentionSettings = h('div', { class: 'hghub-admin-cache-retention', hidden: true, 'data-hghub-admin-role': 'cache-retention-settings' },
    h('label', {}, '搜索缓存（小时）', cacheSearchHours),
    h('label', {}, '首页缓存（小时）', cacheHomeHours),
    h('label', {}, '详情缓存（分钟）', cacheDetailMinutes));
  const cachePlugin = h('select', { 'data-hghub-admin-field': 'cache-plugin' }, h('option', { value: '' }, '选择普通插件'));
  const cacheStats = h('dl', { class: 'hghub-cache-metrics', 'data-hghub-admin-role': 'cache-stats' });
  const cacheStatus = h('p', { class: 'hghub-admin-muted', role: 'status', 'data-hghub-admin-role': 'cache-status' }, '统计尚未获取。');
  const cacheStatsButton = h('button', { type: 'button', 'data-hghub-admin-action': 'cache-stats' }, '获取统计');
  const cacheClearExpired = h('button', { type: 'button', 'data-hghub-admin-action': 'cache-clear-expired' }, '清理过期缓存');
  const cacheClearAll = h('button', { type: 'button', 'data-hghub-admin-action': 'cache-clear-all' }, '清理全部缓存');
  const cacheClearPlugin = h('button', { type: 'button', 'data-hghub-admin-action': 'cache-clear-plugin' }, '清理指定插件');
  const cacheSave = h('button', { type: 'button', 'data-hghub-admin-action': 'cache-save' }, '保存缓存设置');
  const cachePanel = h('section', { class: 'hghub-admin-cache', 'data-hghub-admin-role': 'cache-panel' },
    h('div', {}, h('h3', {}, '普通缓存'), h('p', { class: 'hghub-admin-muted' }, '统计仅含普通插件。命中率按服务启动后直接命中与未命中计算，合并请求单列。清理不会删除收藏。')),
    cacheStatus, cacheStatsButton, cacheStats,
    h('div', { class: 'hghub-admin-cache-settings' },
      h('label', { class: 'hghub-admin-check' }, cacheEnabled, '启用普通缓存'),
      h('label', {}, '磁盘限额（MB）', cacheDisk),
      h('label', {}, '内存限额（MB）', cacheMemory),
      h('label', {}, '封面缓存 TTL（小时）', cacheCoverHours),
      cacheSave),
    cacheRetentionSettings,
    h('div', { class: 'hghub-admin-cache-actions' }, cacheClearExpired, cacheClearAll, cachePlugin, cacheClearPlugin));
  const importBox = h('section', { class: 'hghub-admin-import' },
    h('h3', {}, '导入插件'),
    h('p', { class: 'hghub-admin-muted' }, '可以先留空域名，仅浏览目录。尝试播放后，刷新本页，在「管理播放域名」中核对自动发现的入口。'),
    h('div', { class: 'hghub-admin-import-row' }, fileInput, previewButton),
    previewBox,
    h('label', { class: 'hghub-admin-check' }, review, '我已人工审核插件来源、分级和媒体域名。'),
    h('label', {}, '分级 ', rating),
    h('label', { class: 'hghub-admin-hosts' }, '媒体入口域名（每行一个）', mediaHosts),
    h('label', {class:'hghub-admin-hosts'}, '仅用于分片或跳转的域名（可选，勿重复填写入口）', segmentHosts),
    installButton
  );
  const toolbar = h('div', { class: 'hghub-admin-toolbar' }, h('div', {}, h('h3', {}, '插件状态与健康'), h('p', { class: 'hghub-admin-muted' }, '健康检测覆盖目录与线路解析，所有结果均未实播。候选逐项勾选并确认后只进入草稿，保存权限还需再次确认。')), h('div', { class: 'hghub-admin-toolbar-actions' }, autoRefreshLabel, healthAll, healthStop, refresh));
  const distribution = h('div', {});
  let releaseDistribution;
  const resetDistribution = () => {
    releaseDistribution?.();
    releaseDistribution = null;
    if (disposed || (privateMode && !privateAuthorized)) return;
    releaseDistribution = mountDistribution(distribution, {
      h,apiRequest,privateSpace:privateMode,plugins,
      onCode: file => void previewFile(file),
      onError: error => setFeedback(errorText(error,'订阅读取失败。'),true),
    });
  };
  panel.append(heading, guide, privateUnlockBox, distribution, feedback, cachePanel, importBox, toolbar, filters, list);
  root.replaceChildren(panel);

  const setFeedback = (message, error = false) => { feedback.textContent = message; feedback.dataset.hghubAdminTone = error ? 'error' : 'success'; };
  const isAuthorizedSnapshot = snapshot => Boolean(snapshot?.unlocked && Number(snapshot.expiresAt) > Date.now());
  const setMode = () => {
    normalButton.disabled = !privateMode; privateButton.disabled = privateMode;
    rating.value = privateMode ? 'adult' : 'normal'; rating.disabled = privateMode;
    importBox.hidden = toolbar.hidden = filters.hidden = list.hidden = privateMode && !privateAuthorized;
    cachePanel.hidden = privateMode;
    if (privateMode) clearCacheStatsDisplay();
    autoRefreshLabel.hidden = privateMode;
    privateUnlockBox.hidden = !privateMode || privateAuthorized;
    guide.textContent = privateMode
      ? (privateAuthorized ? '私密目录已解锁。Worker 会对每次管理操作实时验证授权，离开或锁定后立即清空私密内容。' : '私密目录需要六位数字 PIN。PIN 只用于本次解锁，不会保存或显示。')
      : '当前为普通目录。私密目录需要主动点击切换并单独输入 PIN。';
  };
  const clearPreview = ({ clearFile = true } = {}) => {
    previewSeq++;
    preview = null; previewBox.replaceChildren(); previewBox.hidden = true; review.checked = false; mediaHosts.value = ''; segmentHosts.value = ''; installButton.disabled = true;
    if (clearFile) fileInput.value = '';
  };
  const abortPrivateWork = () => {
    unlockController?.abort?.(); unlockController = null;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    stopHealthChecks();
    busy = false;
  };
  const clearPrivateState = () => {
    requestSeq++;
    abortPrivateWork();
    clearPreview();
    pinInput.value = '';
    plugins = []; searchInput.value = ''; repositoryInput.value = ''; gradeFilter.value = ''; statusFilter.value = '';
    health.clear();
    permissionDrafts.clear(); selectedCandidates.clear();
    releaseDistribution?.(); releaseDistribution = null;
    renderList({ force: true });
    setMode();
  };
  const request = async (action, body = {}) => {
    if (privateMode && !privateAuthorized) throw new Error('私密目录尚未解锁。');
    const controller = new AbortController(); controllers.add(controller);
    const payload = { action, ...body, ...(privateMode ? { space: 'private' } : {}) };
    try { return await apiRequest('/api/admin/hghub', { method: 'POST', body: payload, signal: controller.signal }); }
    catch (error) {
      if (privateMode && (error?.status === 401 || error?.status === 403)) {
        privateAuthorized = false; clearPrivateState();
      }
      throw error;
    } finally { controllers.delete(controller); }
  };
  const confirmAction = (message, action) => {
    const confirmFn = canConfirm(root);
    if (!confirmFn) { setFeedback('当前环境无法弹出确认框，操作已取消。', true); return false; }
    return confirmFn(message);
  };
  const formatCacheBytes = value => {
    const bytes = Number(value);
    if (!Number.isSafeInteger(bytes) || bytes < 0) return '未知';
    if (bytes < 1024) return bytes + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let amount = bytes; let unit = 'B';
    for (const next of units) { amount /= 1024; unit = next; if (amount < 1024 || next === 'TB') break; }
    return amount.toFixed(amount < 10 && !Number.isInteger(amount) ? 1 : 0) + ' ' + unit + '（' + bytes + ' B）';
  };
  const clearCacheStatsDisplay = () => {
    cacheRequestSeq++;
    cacheStats.replaceChildren();
    cacheStatus.textContent = '统计尚未获取。';
    cacheEnabled.checked = false; cacheDisk.value = ''; cacheMemory.value = ''; cacheCoverHours.value = '';
    cacheRetentionSettings.hidden = true;
    cacheSearchHours.value = ''; cacheHomeHours.value = ''; cacheDetailMinutes.value = '';
  };
  const renderCacheStats = stats => {
    const rows = [
      ['缓存开关', stats.enabled ? '已启用' : '已停用'],
      ['磁盘限额', stats.diskMB + ' MB'], ['内存限额', stats.memoryMB + ' MB'],
      ['封面缓存 TTL', stats.coverHours + ' 小时'], ['命中', String(stats.hits)],
      ['元数据命中率', stats.hits + stats.misses ? (100 * stats.hits / (stats.hits + stats.misses)).toFixed(1) + '%' : '暂无请求'],
      ['未命中', String(stats.misses)], ['条目数', String(stats.entries)],
      ['磁盘占用', formatCacheBytes(stats.bytes)], ['内存占用', formatCacheBytes(stats.memoryBytes)],
      ['刷新次数', String(stats.refreshes)], ['合并请求数', String(stats.coalesced)],
    ];
    cacheStats.replaceChildren(...rows.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value)]));
    cacheEnabled.checked = stats.enabled;
    cacheDisk.value = String(stats.diskMB); cacheMemory.value = String(stats.memoryMB); cacheCoverHours.value = String(stats.coverHours);
    const retentionValues = [stats.searchHours, stats.homeHours, stats.detailMinutes];
    const hasRetentionSettings = Number.isInteger(retentionValues[0]) && retentionValues[0] >= 1 && retentionValues[0] <= 24
      && Number.isInteger(retentionValues[1]) && retentionValues[1] >= 1 && retentionValues[1] <= 24
      && Number.isInteger(retentionValues[2]) && retentionValues[2] >= 5 && retentionValues[2] <= 1440;
    cacheRetentionSettings.hidden = !hasRetentionSettings;
    cacheSearchHours.value = hasRetentionSettings ? String(stats.searchHours) : '';
    cacheHomeHours.value = hasRetentionSettings ? String(stats.homeHours) : '';
    cacheDetailMinutes.value = hasRetentionSettings ? String(stats.detailMinutes) : '';
  };
  const refreshCachePluginOptions = () => {
    const selected = cachePlugin.value;
    cachePlugin.replaceChildren(h('option', { value: '' }, '选择普通插件'), ...plugins
      .filter(plugin => plugin.grade === 'normal' && !plugin.private)
      .map(plugin => h('option', { value: plugin.id }, (plugin.name || plugin.id) + '（' + plugin.id + '）')));
    if (plugins.some(plugin => plugin.id === selected && plugin.grade === 'normal' && !plugin.private)) cachePlugin.value = selected;
  };
  const runCacheAction = async (action, body = {}, { confirmMessage = '', successMessage = '缓存操作完成。' } = {}) => {
    if (privateMode || cacheBusy) return;
    if (confirmMessage && !confirmAction(confirmMessage, action)) return;
    const seq = ++cacheRequestSeq;
    cacheBusy = true;
    for (const button of [cacheStatsButton, cacheClearExpired, cacheClearAll, cacheClearPlugin, cacheSave]) button.disabled = true;
    try {
      const stats = await request(action, body);
      if (!alive() || privateMode || seq !== cacheRequestSeq) return;
      renderCacheStats(stats);
      cacheStatus.textContent = successMessage;
    } catch (error) {
      if (alive() && !privateMode && seq === cacheRequestSeq) cacheStatus.textContent = errorText(error, '缓存操作失败。');
    } finally {
      cacheBusy = false;
      if (alive()) for (const button of [cacheStatsButton, cacheClearExpired, cacheClearAll, cacheClearPlugin, cacheSave]) button.disabled = false;
    }
  };
  const saveCacheConfig = () => {
    const diskMB = Number(cacheDisk.value); const memoryMB = Number(cacheMemory.value); const coverHours = Number(cacheCoverHours.value);
    if (!Number.isInteger(diskMB) || diskMB < 32 || diskMB > 2048
        || !Number.isInteger(memoryMB) || memoryMB < 1 || memoryMB > 64
        || !Number.isInteger(coverHours) || coverHours < 1 || coverHours > 168) {
      cacheStatus.textContent = '请填写有效限额。磁盘 32–2048 MB，内存 1–64 MB，封面 TTL 1–168 小时。';
      return;
    }
    const body = { enabled: Boolean(cacheEnabled.checked), diskMB, memoryMB, coverHours };
    if (!cacheRetentionSettings.hidden) {
      const searchHours = Number(cacheSearchHours.value); const homeHours = Number(cacheHomeHours.value); const detailMinutes = Number(cacheDetailMinutes.value);
      if (!Number.isInteger(searchHours) || searchHours < 1 || searchHours > 24
          || !Number.isInteger(homeHours) || homeHours < 1 || homeHours > 24
          || !Number.isInteger(detailMinutes) || detailMinutes < 5 || detailMinutes > 1440) {
        cacheStatus.textContent = '请填写有效缓存时长。搜索和首页为 1–24 小时，详情为 5–1440 分钟。';
        return;
      }
      Object.assign(body, { searchHours, homeHours, detailMinutes });
    }
    void runCacheAction('cacheConfig', body, {
      confirmMessage: '确认保存普通缓存开关、限额和封面 TTL' + (cacheRetentionSettings.hidden ? '？' : '及搜索、首页、详情缓存时长？'),
      successMessage: '缓存设置已保存。',
    });
  };
  const renderPreview = () => {
    if (!preview) { clearPreview(); return; }
    previewBox.hidden = false; previewBox.replaceChildren(
      h('h4', {}, '人工审核摘要'),
      h('dl', {},
        h('dt', {}, 'ID'), h('dd', {}, preview.id || '未识别'),
        h('dt', {}, '名称'), h('dd', {}, preview.name || '未命名'),
        h('dt', {}, '版本'), h('dd', {}, preview.version || '未识别'),
        h('dt', {}, '分级'), h('dd', {}, preview.mature ? '成人' : '普通'),
        h('dt', {}, 'SHA-256'), h('dd', {}, preview.sha256 || '未返回')
      ),
      h('p', { class: 'hghub-admin-warning' }, '请人工核对插件来源、源码用途、分级和已填写的媒体域名，再勾选确认安装。')
    );
    installButton.disabled = !(preview.id && preview.sha256 && review.checked && (!privateMode || rating.value === 'adult'));
  };
  const visiblePlugins = () => {
    const query = String(searchInput.value || '').trim().toLowerCase(); const repository = String(repositoryInput.value || '').trim().toLowerCase();
    const grade = String(gradeFilter.value || ''); const status = String(statusFilter.value || '');
    return plugins.filter(plugin => {
      const haystack = [plugin.id, plugin.sourceId, plugin.name, plugin.version, ...plugin.repositories, ...plugin.capabilities].join(' ').toLowerCase();
      return (!query || haystack.includes(query)) && (!repository || plugin.repositories.some(item => item.toLowerCase().includes(repository))) && (!grade || plugin.grade === grade)
        && (!status || (status === 'pending' ? plugin.pending : status === 'enabled' ? plugin.enabled : !plugin.enabled));
    });
  };
  const editingPermissions = () => {
    const active = root.ownerDocument?.activeElement;
    return Boolean(active && active.getAttribute?.('data-hghub-permissions-field')) || Boolean(findDescendant(list, node => node?.getAttribute?.('data-hghub-admin-detail-id') && !node.hidden));
  };
  const healthResult = value => {
    const stages = new Set(['home', 'categories', 'list', 'detail', 'resolve', 'ready']);
    const codes = new Set(['ok', 'timeout', 'busy', 'empty', 'unsupported', 'host_not_allowed', 'unsafe_address', 'dns_failed', 'source_failed', 'no_home', 'stale']);
    const hosts = value?.candidates && Array.isArray(value.candidates) ? hostList(value.candidates).filter(host => validHosts(host).ok) : [];
    return {
      stage: stages.has(value?.stage) ? value.stage : 'home',
      code: codes.has(value?.code) ? value.code : 'source_failed',
      elapsedMs: Number.isFinite(Number(value?.elapsedMs)) ? Math.max(0, Number(value.elapsedMs)) : undefined,
      items: (value?.items > 0 || value?.code === 'ok') && Number.isFinite(Number(value?.items)) ? Math.max(0, Number(value.items)) : undefined,
      playlists: (value?.playlists > 0 || value?.code === 'ok') && Number.isFinite(Number(value?.playlists)) ? Math.max(0, Number(value.playlists)) : undefined,
      steps: Array.isArray(value?.steps) ? value.steps.map(step => ({ stage: stages.has(step?.stage) ? step.stage : 'home', ms: Number.isFinite(Number(step?.ms)) ? Math.max(0, Number(step.ms)) : undefined })).filter(step => step.ms !== undefined) : [],
      candidates: hosts,
    };
  };
  const statusText = plugin => plugin.enabled ? '已启用' : '已停用';
  const healthCodeLabels = { ok: '通过', timeout: '超时', busy: '繁忙，稍后重试', empty: '无内容', unsupported: '不支持', host_not_allowed: '主机未允许', unsafe_address: '地址不安全', dns_failed: 'DNS 失败', source_failed: '来源失败', no_home: '无首页', stale: '结果过期' };
  const healthStageLabels = { home: '首页', categories: '分类', list: '列表', detail: '详情', resolve: '线路解析', ready: '线路解析' };
  const healthCodeAdvice = new Map([
    ['timeout', '稍后重试检测，或检查来源响应速度与网络状况。'],
    ['busy', '稍后重试检测。'],
    ['empty', '核对来源是否仍有可用内容，或更换来源版本后重试。'],
    ['unsupported', '确认来源方法与当前检测项是否匹配，或更换兼容版本。'],
    ['host_not_allowed', '核对入口域名是否属于该来源，以及现有精确域名权限是否匹配。'],
    ['unsafe_address', '检查来源解析出的地址是否指向受限网络，并确认来源可信。'],
    ['dns_failed', '检查媒体域名拼写与 DNS 解析配置后重试检测。'],
    ['source_failed', '稍后重试检测，并检查来源服务状态或当前版本。'],
    ['no_home', '确认来源是否仍提供首页分区，或更换来源版本后重试。'],
    ['stale', '重新执行一次健康检测以获取最新结果。'],
  ]);
  const healthRequestAdvice = new Map([
    ['network_error', '网络连接失败，请检查网络后重试。'],
    ['hghub_health_unavailable', '健康检测服务暂时不可用，请稍后重试或检查服务状态。'],
    ['hghub_health_invalid_response', '检测服务返回数据异常，请确认服务版本一致后重试。'],
    ['invalid_hghub_health_request', '健康检测请求无效，请刷新插件列表后重试。'],
    ['unauthorized', '登录状态已失效，请重新登录后重试。'],
    ['forbidden', '需要管理员权限，请确认当前账户后重试。'],
    ['csrf_failed', '页面校验已过期，请刷新页面后重试。'],
    ['privacy_locked', '私密目录已锁定，请重新输入 PIN 解锁后重试。'],
    ['privacy_grant_stale', '私密目录授权已失效，请重新输入 PIN 解锁后重试。'],
  ]);
  const healthPhase = result => ['resolve', 'ready'].includes(result?.stage) ? '线路解析' : '目录检测';
  const healthText = result => {
    if (!result) return '未检测';
    if (result.pending) return '检测中 · 未实播';
    if (result.code === 'request_failed') return '检测请求失败 · 未实播';
    const outcome = healthCodeLabels[result.code] || '检测失败';
    return (result.code === 'ok' ? healthPhase(result) + '完成' : healthPhase(result) + ' · ' + outcome) + ' · 未实播';
  };
  const healthStageText = result => result ? (result.code === 'request_failed' ? '—' : (healthStageLabels[result.stage] || result.stage)) : '—';
  const healthAdvice = result => {
    if (!result || result.pending) return '';
    if (result.code === 'request_failed') return healthRequestAdvice.get(result.issue) || '健康检测请求失败，请稍后重试或刷新页面。';
    return result.code === 'ok' ? '' : (healthCodeAdvice.get(result.code) || '');
  };
  const healthSummary = result => {
    if (!result || result.pending) return result?.pending ? '检测中…' : '—';
    const data = [];
    if (result.items !== undefined) data.push('条目 ' + result.items);
    if (result.playlists !== undefined) data.push('线路 ' + result.playlists);
    if (result.steps.length) data.push('阶段耗时 ' + result.steps.map(step => (healthStageLabels[step.stage] || step.stage) + ' ' + step.ms + ' ms').join('、'));
    return data.join(' · ') || '无数据';
  };
  const stopHealthChecks = () => {
    for (const [id, controller] of healthControllers.entries()) { controller.abort(); health.delete(id); }
    healthControllers.clear(); healthBulk = false; healthStop.disabled = true; healthAll.disabled = false;
    if (alive()) renderList();
  };
  const requestHealth = async plugin => {
    if (!plugin?.enabled || healthControllers.size || (privateMode && !privateAuthorized)) return;
    const controller = new AbortController();
    healthControllers.set(plugin.id, controller); healthStop.disabled = false; healthAll.disabled = true;
    health.set(plugin.id, { pending: true,revision:plugin.revision }); renderList();
    try {
      const result = await apiRequest('/api/admin/hghub/health', { method: 'POST', body: { id: plugin.id, revision: plugin.revision || '', ...(privateMode ? { space: 'private' } : {}) }, signal: controller.signal });
      if (!controller.signal.aborted && alive() && plugins.some(row => row.id===plugin.id && row.revision===plugin.revision)) {
        const normalized = healthResult(result); health.set(plugin.id, {...normalized, revision:plugin.revision});
        if (normalized.candidates.length) plugin.candidates = stringList([...plugin.candidates, ...normalized.candidates]);
      }
    } catch (error) {
      if (!controller.signal.aborted && privateMode && (error?.status===401||error?.status===403)) {
        privateAuthorized=false; clearPrivateState(); return;
      }
      if (!controller.signal.aborted && alive()) {
        const requestCode = error?.code;
        health.set(plugin.id, { revision: plugin.revision, stage: 'request', code: 'request_failed', issue: typeof requestCode === 'string' && healthRequestAdvice.has(requestCode) ? requestCode : 'unknown', elapsedMs: undefined, items: undefined, playlists: undefined, steps: [], candidates: [] });
      }
    } finally {
      if (healthControllers.get(plugin.id)===controller) healthControllers.delete(plugin.id);
      if (!healthControllers.size && !healthBulk) { healthStop.disabled = true; healthAll.disabled = false; }
      if (alive()) renderList();
    }
  };
  const runHealthChecks = async (targets = visiblePlugins().filter(plugin => plugin.enabled)) => {
    if (healthBulk || healthControllers.size || !targets.length || (privateMode && !privateAuthorized)) return;
    healthBulk = true; healthAll.disabled = true; healthStop.disabled = false;
    for (const plugin of targets) {
      if (!healthBulk || !alive()) break;
      await requestHealth(plugin);
    }
    healthBulk = false;
    if (!healthControllers.size) { healthStop.disabled = true; healthAll.disabled = false; }
  };
  const revisionKey = (id, revision) => id + '\u0000' + (revision || '');
  const candidateKey = (id, revision, kind, host) => revisionKey(id, revision) + '\u0000' + kind + '\u0000' + host;
  const permissionDraft = plugin => {
    const draft = permissionDrafts.get(revisionKey(plugin.id, plugin.revision)) || {};
    const mediaField = h('textarea', {
      rows: '2', 'data-hghub-permissions-field': 'media', 'data-id': plugin.id, 'data-revision': plugin.revision || '',
    });
    const segmentField = h('textarea', {
      rows: '2', placeholder: 'cdn.example.com', 'data-hghub-permissions-field': 'segment', 'data-id': plugin.id, 'data-revision': plugin.revision || '',
    });
    mediaField.value = draft.mediaHosts ?? plugin.mediaHosts.join('\n');
    segmentField.value = draft.segmentHosts ?? plugin.segmentHosts.join('\n');
    const candidateGroup = (kind, label, candidates) => candidates.length
      ? h('fieldset', { class: 'hghub-admin-candidate-group' },
        h('legend', {}, label),
        ...candidates.map(host => h('label', { class: 'hghub-admin-candidate' },
          h('input', {
            type: 'checkbox',
            'data-hghub-candidate-kind': kind,
            'data-hghub-candidate-host': host,
            'data-id': plugin.id,
            'data-revision': plugin.revision || '',
            checked: selectedCandidates.has(candidateKey(plugin.id, plugin.revision, kind, host)),
          }), h('span', {}, host))))
      : null;
    const hasCandidates = plugin.candidates.length || plugin.segmentCandidates.length;
    return h('div', { class: 'hghub-admin-permissions' },
      h('label', {}, '入口域名', mediaField),
      h('label', {}, '分片域名（可选）', segmentField),
      hasCandidates ? h('div', { class: 'hghub-admin-candidates' },
        candidateGroup('entry', '入口候选', plugin.candidates),
        candidateGroup('segment', '分片候选', plugin.segmentCandidates),
        h('button', { type: 'button', 'data-hghub-admin-action': 'merge-candidates', 'data-id': plugin.id }, '合并已选候选到草稿')) : null,
      h('button', { type: 'button', 'data-hghub-admin-action': 'permissions', 'data-id': plugin.id }, '保存域名权限'));
  };
  const renderList = ({ force = false } = {}) => {
    if (!force && editingPermissions()) return;
    list.replaceChildren();
    const rows = visiblePlugins().sort((a,b)=>Number(b.enabled)-Number(a.enabled)||a.name.localeCompare(b.name,'zh-CN'));
    count.textContent = '显示 ' + rows.length + ' / ' + plugins.length + ' · 已启用 ' + plugins.filter(p=>p.enabled).length;
    if (!rows.length) { list.append(h('p', { class: 'hghub-admin-muted' }, plugins.length ? '没有符合当前筛选条件的插件。' : '暂无插件。')); return; }
    for (const plugin of rows) {
      const result = health.get(plugin.id);
      const advice = healthAdvice(result);
      const pendingCandidates = plugin.candidates.length + plugin.segmentCandidates.length;
      const detect = h('button', { type: 'button', 'data-hghub-admin-action': 'health', 'data-id': plugin.id, disabled: !plugin.enabled }, result?.pending ? '检测中…' : '检测');
      const healthBadge = h('span', { class: 'hghub-admin-health-status', 'data-health-code': result?.code || '' }, healthText(result));
      const toggleDetails = h('button', {
        type: 'button', 'data-hghub-admin-action': 'manage', 'data-id': plugin.id, 'aria-expanded': 'false',
      }, '技术详情');
      const summary = h('div', { class: 'hghub-admin-plugin-row' },
        h('div', { class: 'hghub-admin-plugin-identity' },
          h('strong', {}, plugin.name || plugin.id),
          h('span', { class: 'hghub-admin-plugin-meta' }, plugin.id + ' · v' + (plugin.version || '未知'))),
        h('div', { class: 'hghub-admin-plugin-status' },
          h('span', { class: 'hghub-admin-badge' }, statusText(plugin)),
          h('span', { class: 'hghub-admin-badge' }, plugin.grade === 'adult' ? '成人' : plugin.grade === 'missing' ? '未分级' : '普通'),
          healthBadge),
        h('div', { class: 'hghub-admin-plugin-health' },
          h('span', {}, result?.pending ? '检测进行中' : healthStageText(result)),
          h('span', {}, result?.elapsedMs !== undefined && !result.pending ? result.elapsedMs + ' ms' : '未实播'),
          h('span', {}, '待核候选 ' + pendingCandidates),
          advice ? h('p', { class: 'hghub-admin-plugin-meta', 'data-hghub-health-advice': '1' }, advice) : null),
        h('div', { class: 'hghub-admin-plugin-actions' },
          detect,
          h('button', { type: 'button', 'data-hghub-admin-action': plugin.enabled ? 'disable' : 'enable', 'data-id': plugin.id }, plugin.enabled ? '停用' : '启用'),
          toggleDetails));
      const technical = h('div', { class: 'hghub-admin-plugin-details' },
        h('div', { class: 'hghub-admin-technical-grid' },
          h('p', { class: 'hghub-admin-plugin-meta' }, '来源 ID：' + (plugin.sourceId || plugin.id)),
          h('p', { class: 'hghub-admin-plugin-meta' }, '修订：' + (plugin.revision || '未提供')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '仓库：' + (plugin.repositories.join('、') || '未提供')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '方法：' + (plugin.methods.join('、') || '未声明')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '能力：' + (plugin.capabilities.map(item => capabilityLabels[item] || item).join('、') || '未声明')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '未识别能力：' + (plugin.capabilityGaps.map(item => capabilityLabels[item] || item).join('、') || '无')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '摘要：' + (plugin.digest || '未提供')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '订阅关联：' + (plugin.origin || '无')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '重复 ID 来源：' + (plugin.duplicateIdSources.join('、') || '无')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '首次启用验证：' + (plugin.pending ? '待验证' : '无待验证标记')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '当前域名：入口 ' + (plugin.mediaHosts.join('、') || '无') + '；分片 ' + (plugin.segmentHosts.join('、') || '无')),
          h('p', { class: 'hghub-admin-plugin-meta' }, '健康详情：' + healthSummary(result)),
          plugin.rotatingParent ? h('p', { class: 'hghub-admin-plugin-meta' }, '动态域名：已审核一级子域 ' + plugin.rotatingParent + '。保存精确权限会关闭动态授权。') : null),
        permissionDraft(plugin),
        h('div', { class: 'hghub-admin-plugin-actions hghub-admin-plugin-secondary-actions' },
          plugin.canRollback ? h('button', { type: 'button', 'data-hghub-admin-action': 'rollback', 'data-id': plugin.id }, '回滚') : null,
          h('button', { type: 'button', 'data-hghub-admin-action': 'remove', 'data-id': plugin.id }, '删除')));
      list.append(h('article', { class: 'hghub-admin-plugin-card', 'data-hghub-admin-plugin-id': plugin.id },
        summary,
        h('section', { class: 'hghub-admin-plugin-detail', 'data-hghub-admin-detail-id': plugin.id, hidden: true }, technical)));
    }
  };
  const unlockPrivate = async () => {
    if (busy || !privateMode) return;
    const pin = String(pinInput.value || '').trim();
    pinInput.value = '';
    if (!/^\d{6}$/.test(pin)) { setFeedback('请输入六位数字 PIN。', true); return; }
    const controller = new AbortController(); unlockController?.abort?.(); unlockController = controller; unlockInFlight = true;
    busy = true; unlockButton.disabled = true; setFeedback('正在解锁私密目录…');
    try {
      const snapshot = await unlockPrivacyPin(apiRequest, pin, {signal: controller.signal});
      if (!alive() || controller.signal.aborted || !privateMode) return;
      privateAuthorized = isAuthorizedSnapshot(snapshot); setMode();
      if (!privateAuthorized) throw new Error('解锁状态无效，请重试。');
      unlockInFlight = false;
      await loadList();
    } catch (error) {
      if (alive() && !controller.signal.aborted) setFeedback(errorText(error, '私密目录解锁失败。'), true);
    } finally {
      if (unlockController === controller) unlockController = null;
      unlockInFlight = false;
      busy = false; pinInput.value = ''; if (alive()) { unlockButton.disabled = false; setMode(); }
    }
  };
  const loadList = async ({ auto = false, force = false } = {}) => {
    if (privateMode && !privateAuthorized) { renderList(); return false; }
    const seq = ++requestSeq; busy = true; refresh.disabled = true; setFeedback('正在刷新…');
    try {
      const result = await request('list'); if (!alive() || seq !== requestSeq) return;
      const nextPlugins = Array.isArray(result?.plugins) ? result.plugins.filter(Boolean).map(plugin => normalizePlugin(plugin, privateMode)).filter(plugin => plugin.id && plugin.private === privateMode && (privateMode || plugin.grade === 'normal')) : [];
      const nextRevisions = new Map(nextPlugins.map(plugin => [plugin.id, plugin.revision || '']));
      const pluginStateChanged = plugins.some(plugin => !nextRevisions.has(plugin.id)
        || nextRevisions.get(plugin.id) !== (plugin.revision || ''));
      if (auto && editingPermissions() && !pluginStateChanged) return;
      for (const key of permissionDrafts.keys()) {
        const [id, revision] = key.split('\u0000');
        if (nextRevisions.get(id) !== revision) permissionDrafts.delete(key);
      }
      for (const key of selectedCandidates) {
        const [id, revision] = key.split('\u0000');
        if (nextRevisions.get(id) !== revision) selectedCandidates.delete(key);
      }
      plugins = nextPlugins;
      refreshCachePluginOptions();
      for (const [id, r] of health) if (!plugins.some(p => p.id === id && p.revision === r.revision)) health.delete(id);
      if (force || !editingPermissions() || pluginStateChanged) renderList({ force: force || pluginStateChanged });
      if (!auto) resetDistribution();
      setFeedback(auto ? '候选域名已刷新。' : '列表已刷新。');
    } catch (error) { if (alive() && seq === requestSeq && !auto) { list.replaceChildren(h('p', { class: 'hghub-admin-error', role: 'alert' }, errorText(error, '无法加载插件列表。'))); setFeedback('刷新失败。', true); } }
    finally { busy = false; if (alive()) refresh.disabled = false; }
  };
  const previewFile = async (remote) => {
    if (busy) return;
    const file = remote ? {name:'subscription.js',text:async()=>remote.code} : fileInput.files?.[0];
    if (!file) { setFeedback('请先选择一个插件文件。', true); return; }
    if (!/\.js$/i.test(file.name || '')) { setFeedback('只支持 .js 插件文件。', true); return; }
    clearPreview({clearFile:false});
    const seq = ++previewSeq; const scope = privateMode; busy = true; previewButton.disabled = true; setFeedback('正在预览…');
    try {
      const code = typeof file.text === 'function' ? await file.text() : '';
      if (!code) throw new Error('无法读取插件文件。');
      const result = await request('preview', { code });
      if (!alive() || seq !== previewSeq || scope !== privateMode) return;
      if (remote?.expectedId && (remote.expectedId !== result.id || remote.expectedVersion !== result.version)) {
        throw new Error('文件标识或版本与订阅清单不一致，已停止导入。');
      }
      const current = plugins.find(p => p.id === result.id);
      mediaHosts.value = current?.mediaHosts.join('\n') || '';
      segmentHosts.value = current?.segmentHosts.join('\n') || '';
      preview = { ...result, code, origin:remote?.origin, revision:current?.revision || '' }; rating.value = privateMode ? 'adult' : (result?.mature ? 'adult' : 'normal'); fileInput.value = ''; renderPreview(); setFeedback('预览完成，请完成人工审核。');
    } catch (error) { if (alive()) { clearPreview(); setFeedback(errorText(error, '插件预览失败。'), true); } }
    finally { busy = false; if (alive()) previewButton.disabled = false; }
  };
  const install = async () => {
    if (!preview || busy) return;
    const hosts = mediaHosts.value.trim() ? validHosts(mediaHosts.value) : { ok: true, value: [] };
    const segments = segmentHosts.value.trim() ? validHosts(segmentHosts.value) : {ok:true,value:[]};
    if (!segments.ok) { setFeedback(segments.message,true); return; }
    if (!review.checked) { setFeedback('请先勾选人工审核确认。', true); return; }
    if (!hosts.ok) { setFeedback(hosts.message, true); return; }
    if (!privateMode && rating.value !== 'normal') { setFeedback('请先进入私密目录并重新预览。',true); return; }
    if (Boolean(preview.mature) !== privateMode) { setFeedback('作者分级与当前目录不一致，请核实来源。',true); return; }
    if (privateMode && rating.value !== 'adult') { setFeedback('私密目录只能安装成人分级插件。', true); return; }
    if (!confirmAction('确认安装此插件吗？安装前请再次核对分级和全部媒体域名。', 'install')) return;
    busy = true; installButton.disabled = true;
    try {
      const current = plugins.find(plugin => plugin.id === preview.id);
      await request('install', { id: preview.id, code: preview.code, sha256: preview.sha256, rating: rating.value === 'adult' ? 'adult' : 'normal', mediaHosts: hosts.value, ...(segments.value.length ? {segmentHosts:segments.value} : {}), revision: preview.revision, ...(preview.origin ? {origin:preview.origin} : {}) });
      clearPreview(); await loadList({force:true}); if (alive()) setFeedback(current?.enabled ? '插件已更新并切换到新版本。' : '插件已安装，默认停用，请手动启用。');
    } catch (error) { if (alive()) setFeedback(errorText(error, '插件安装失败。'), true); }
    finally { busy = false; renderPreview(); }
  };
  const action = async (name, plugin) => {
    if (!plugin || busy) return;
    const label = plugin.name || plugin.id;
    if (!confirmAction(name === 'remove' ? `确认删除插件“${label}”吗？` : name === 'rollback' ? `确认回滚插件“${label}”吗？` : `确认${name === 'enable' ? '启用' : '停用'}插件“${label}”吗？`, name)) return;
    busy = true;
    try { await request(name, { id: plugin.id, revision: plugin.revision || '' }); await loadList({force:true}); if (alive()) setFeedback('操作已完成。'); }
    catch (error) { if (alive()) setFeedback(errorText(error, '插件操作失败。'), true); }
    finally { busy = false; }
  };
  const savePermissions = async plugin => {
    if (!plugin || busy) return;
    const card = findDescendant(list, node => node?.getAttribute?.('data-hghub-admin-detail-id') === plugin.id);
    const media = findDescendant(card, node => node?.getAttribute?.('data-hghub-permissions-field') === 'media');
    const segment = findDescendant(card, node => node?.getAttribute?.('data-hghub-permissions-field') === 'segment');
    const mediaResult = String(media?.value || '').trim() ? validHosts(media.value) : { ok: true, value: [] };
    const segmentResult = String(segment?.value || '').trim() ? validHosts(segment.value) : { ok: true, value: [] };
    if (!mediaResult.ok || !segmentResult.ok) { setFeedback((!mediaResult.ok ? mediaResult : segmentResult).message, true); return; }
    if (!confirmAction((plugin.rotatingParent?'此操作将关闭动态域名授权。':'')+'确认保存“'+plugin.name+'”的精确域名权限？'+(!mediaResult.value.length ? '清空后只能浏览。' : ''),'permissions')) return;
    busy = true;
    try {
      await request('permissions', { id: plugin.id, revision: plugin.revision || '', mediaHosts: mediaResult.value, ...(segmentResult.value.length ? { segmentHosts: segmentResult.value } : {}) });
      permissionDrafts.delete(revisionKey(plugin.id, plugin.revision));
      for (const key of selectedCandidates) if (key.startsWith(revisionKey(plugin.id, plugin.revision) + '\u0000')) selectedCandidates.delete(key);
      await loadList({ force: true }); if (alive()) setFeedback('域名权限已保存。');
    } catch (error) { if (alive()) setFeedback(errorText(error, '域名权限保存失败。'), true); }
    finally { busy = false; }
  };
  const mergeCandidateDraft = plugin => {
    if (!plugin) return;
    const card = findDescendant(list, node => node?.getAttribute?.('data-hghub-admin-detail-id') === plugin.id);
    const media = findDescendant(card, node => node?.getAttribute?.('data-hghub-permissions-field') === 'media');
    const segment = findDescendant(card, node => node?.getAttribute?.('data-hghub-permissions-field') === 'segment');
    if (!media || !segment) return;
    const entryHosts = plugin.candidates.filter(host => selectedCandidates.has(candidateKey(plugin.id, plugin.revision, 'entry', host)));
    const segmentHostsSelected = plugin.segmentCandidates.filter(host => selectedCandidates.has(candidateKey(plugin.id, plugin.revision, 'segment', host)));
    if (!entryHosts.length && !segmentHostsSelected.length) {
      setFeedback('请先逐项勾选入口或分片候选。', true);
      return;
    }
    const counts = [];
    if (entryHosts.length) counts.push(entryHosts.length + ' 个入口');
    if (segmentHostsSelected.length) counts.push(segmentHostsSelected.length + ' 个分片');
    if (!confirmAction('确认将' + counts.join('、') + '候选合并到草稿？此操作不会保存或授权域名。', 'merge-candidates')) return;
    const mergeInto = (current, values) => {
      const raw = String(current || '');
      const known = new Set(raw.split(/[\n,]+/).map(value => value.trim().toLowerCase()).filter(Boolean));
      const additions = values.filter(value => !known.has(value.toLowerCase()));
      return additions.length ? raw + (raw && !/\n$/.test(raw) ? '\n' : '') + additions.join('\n') : raw;
    };
    media.value = mergeInto(media.value, entryHosts);
    segment.value = mergeInto(segment.value, segmentHostsSelected);
    permissionDrafts.set(revisionKey(plugin.id, plugin.revision), { mediaHosts: media.value, segmentHosts: segment.value });
    for (const host of entryHosts) {
      selectedCandidates.delete(candidateKey(plugin.id, plugin.revision, 'entry', host));
      const checkbox = findDescendant(card, node => node?.getAttribute?.('data-hghub-candidate-kind') === 'entry'
        && node?.getAttribute?.('data-hghub-candidate-host') === host);
      if (checkbox) checkbox.checked = false;
    }
    for (const host of segmentHostsSelected) {
      selectedCandidates.delete(candidateKey(plugin.id, plugin.revision, 'segment', host));
      const checkbox = findDescendant(card, node => node?.getAttribute?.('data-hghub-candidate-kind') === 'segment'
        && node?.getAttribute?.('data-hghub-candidate-host') === host);
      if (checkbox) checkbox.checked = false;
    }
    setFeedback('所选候选已合并到草稿。请人工核对后另行确认保存。');
  };
  const onClick = event => {
    const button = event.target?.closest?.('[data-hghub-admin-action]'); if (!button || !panel.contains(button)) return;
    const name = button.getAttribute('data-hghub-admin-action');
    if (name === 'normal' && privateMode) {
      const shouldLock = privateAuthorized;
      privateMode = false; privateAuthorized = false; clearPrivateState();
      if (shouldLock) { void sendPrivacyLock(apiRequest, {keepalive: true}); broadcastPrivacyLock(); }
      scheduleAutoRefresh();
      void loadList();
    }
    else if (name === 'private' && !privateMode) {
      privateMode = true; clearPrivateState();
      privateAuthorized = isAuthorizedSnapshot(getPrivacySnapshot()); setMode();
      scheduleAutoRefresh();
      if (privateAuthorized) void loadList();
    }
    else if (name === 'unlock') void unlockPrivate();
    else if (name === 'refresh') void loadList({force:true});
    else if (name === 'health') void requestHealth(plugins.find(plugin => plugin.id === button.getAttribute('data-id')));
    else if (name === 'health-all') void runHealthChecks();
    else if (name === 'health-stop') stopHealthChecks();
    else if (name === 'cache-stats') void runCacheAction('cacheStats');
    else if (name === 'cache-clear-expired') void runCacheAction('cacheClear', { expired: true }, { confirmMessage: '确认清理所有过期的普通缓存条目？', successMessage: '过期缓存已清理。' });
    else if (name === 'cache-clear-all') void runCacheAction('cacheClear', {}, { confirmMessage: '确认清理全部普通缓存？', successMessage: '普通缓存已全部清理。' });
    else if (name === 'cache-clear-plugin') {
      const id = cachePlugin.value;
      if (!id || !plugins.some(plugin => plugin.id === id && plugin.grade === 'normal' && !plugin.private)) cacheStatus.textContent = '请先选择一个普通插件。';
      else void runCacheAction('cacheClear', { id }, { confirmMessage: '确认清理插件“' + id + '”的普通缓存？', successMessage: '指定插件缓存已清理。' });
    }
    else if (name === 'cache-save') saveCacheConfig();
    else if (name === 'manage') {
      const detail = findDescendant(list, node => node?.getAttribute?.('data-hghub-admin-detail-id') === button.getAttribute('data-id'));
      if (detail) {
        detail.hidden = !detail.hidden;
        button.setAttribute('aria-expanded', String(!detail.hidden));
        button.textContent = detail.hidden ? '技术详情' : '收起详情';
        if (detail.hidden && !editingPermissions()) renderList();
      }
    }
    else if (name === 'preview') void previewFile();
    else if (name === 'install') void install();
    else if (['enable', 'disable', 'remove', 'rollback'].includes(name)) void action(name, plugins.find(plugin => plugin.id === button.getAttribute('data-id')));
    else if (name === 'permissions') void savePermissions(plugins.find(plugin => plugin.id === button.getAttribute('data-id')));
    else if (name === 'merge-candidates') mergeCandidateDraft(plugins.find(plugin => plugin.id === button.getAttribute('data-id')));
  };
  const onChange = event => {
    if (event.target === fileInput) { clearPreview({ clearFile: false }); setFeedback('已选择文件，请点击预览。'); }
    else if (event.target?.getAttribute?.('data-hghub-permissions-field')) {
      const fieldName = event.target.getAttribute('data-hghub-permissions-field');
      const id = event.target.getAttribute('data-id');
      const revision = event.target.getAttribute('data-revision') || '';
      const key = revisionKey(id, revision);
      const previous = permissionDrafts.get(key) || {};
      permissionDrafts.set(key, { ...previous, [fieldName === 'media' ? 'mediaHosts' : 'segmentHosts']: event.target.value });
    }
    else if (event.target?.getAttribute?.('data-hghub-candidate-kind')) {
      const key = candidateKey(
        event.target.getAttribute('data-id'),
        event.target.getAttribute('data-revision') || '',
        event.target.getAttribute('data-hghub-candidate-kind'),
        event.target.getAttribute('data-hghub-candidate-host'));
      if (event.target.checked) selectedCandidates.add(key);
      else selectedCandidates.delete(key);
    }
    else if (event.target === segmentHosts || event.target === review || event.target === mediaHosts || event.target === rating) renderPreview();
    else if (event.target === autoRefreshInput) { autoRefresh = Boolean(autoRefreshInput.checked); scheduleAutoRefresh(); }
    else if ([searchInput, repositoryInput, gradeFilter, statusFilter].includes(event.target)) renderList();
  };
  panel.addEventListener('click', onClick); panel.addEventListener('change', onChange); panel.addEventListener('input', onChange);
  privateAuthorized = isAuthorizedSnapshot(getPrivacySnapshot());
  let expiry;
  const expire = () => {
    if (disposed || !privateMode || !privateAuthorized) return;
    privateAuthorized = false; clearPrivateState();
    void sendPrivacyLock(apiRequest,{keepalive:true}); broadcastPrivacyLock();
  };
  const onStorage = event => {
    if (event.key === 'mytv.privacy.events.v1' && event.newValue && privateMode && privateAuthorized) {
      privateAuthorized = false; clearPrivateState();
    }
  };
  const win = root.ownerDocument?.defaultView;
  win?.addEventListener?.('pagehide',expire);
  win?.addEventListener?.('storage',onStorage);
  const scheduleExpiry = snapshot => {
    clearTimeout(expiry);
    if (isAuthorizedSnapshot(snapshot)) expiry = setTimeout(expire,Math.max(0,snapshot.expiresAt-Date.now()));
  };
  const pageVisible = () => root.ownerDocument?.visibilityState ? root.ownerDocument.visibilityState === 'visible' : true;
  const scheduleAutoRefresh = () => {
    clearInterval(autoRefreshTimer);
    if (!autoRefresh || privateMode || disposed) return;
    const refreshCandidates = () => {
      if (pageVisible() && !busy && !healthControllers.size && !editingPermissions()) void loadList({ auto: true });
    };
    if (typeof win?.setInterval === 'function') autoRefreshTimer = win.setInterval(refreshCandidates, 60000);
    else if (typeof globalThis.setInterval === 'function') autoRefreshTimer = globalThis.setInterval(refreshCandidates, 60000);
  };
  scheduleExpiry(getPrivacySnapshot());
  const unsubscribePrivacy = subscribePrivacy(snapshot => {
    scheduleExpiry(snapshot);
    const nextAuthorized = isAuthorizedSnapshot(snapshot);
    if (!nextAuthorized) {
      const hadPrivateState = privateAuthorized || privateMode;
      privateAuthorized = false;
      if (hadPrivateState) clearPrivateState(); else setMode();
      return;
    }
    const wasAuthorized = privateAuthorized;
    privateAuthorized = true; setMode();
    if (privateMode && !wasAuthorized && !unlockInFlight) void loadList();
  });
  setMode(); renderList(); void loadList();
  scheduleAutoRefresh();
  return () => {
    if (disposed) return; disposed = true; requestSeq++;
    const shouldLock = privateMode && privateAuthorized;
    abortPrivateWork();
    if (shouldLock) { void sendPrivacyLock(apiRequest, {keepalive: true}); broadcastPrivacyLock(); }
    unsubscribePrivacy(); releaseDistribution?.(); clearTimeout(expiry); clearInterval(autoRefreshTimer); stopHealthChecks();
    win?.removeEventListener?.('pagehide',expire);
    win?.removeEventListener?.('storage',onStorage);
    preview = null; plugins = []; root.replaceChildren();
    panel.removeEventListener('click', onClick); panel.removeEventListener('change', onChange); panel.removeEventListener('input', onChange);
  };
}
