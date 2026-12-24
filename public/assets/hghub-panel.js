import {hlsPolicy} from './hls-policy.js';
const text = value => typeof value === 'string' ? value : '';
const label = (value, fallback = '') => text(value).trim() || fallback;
const safeError = error => label(error?.message, '请求失败，请重试。').replace(/https?:\/\/[^\s"'<>]+/gi, '媒体地址');
const LIBRARY_KEY = /^[a-f0-9]{64}$/;
const CANDIDATE_TICKET = /^[A-Za-z0-9_-]{32}$/;
const SAFE_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function candidateDetails(value, fallbackHost = '') {
  const details = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const ticket = text(details.candidateTicket);
  const kind = text(details.kind);
  const host = text(details.host || fallbackHost).toLowerCase();
  if (!CANDIDATE_TICKET.test(ticket) || !['entry', 'segment'].includes(kind) || !SAFE_HOST.test(host)) return null;
  return { candidateTicket: ticket, kind, host };
}

function classifyHlsFailure(data, HlsCtor) {
  const details = text(data?.details).toLowerCase();
  const type = text(data?.type).toLowerCase();
  const mediaErrorType = text(HlsCtor?.ErrorTypes?.MEDIA_ERROR).toLowerCase();
  if ((mediaErrorType && type === mediaErrorType) || /decode|buffer|parsing/.test(details)) return '解码';
  if (/manifest|level/.test(details)) return '清单';
  if (/frag|segment/.test(details)) return '分片';
  return '其他';
}

/** Mount the independent HGhub direct-play catalog panel. */
export function mountHgHubPanel(root, { h, apiRequest, privateSpace = false, stageRoot, onDetailActions, onLibraryBack, registerOpen, registerStop, registerBack, onStart, onPlaying, onProviders, isAdmin = false } = {}) {
  if (!root || typeof h !== 'function' || typeof apiRequest !== 'function') throw new TypeError('需要 root、h 和 apiRequest');
  let disposed = false;
  let generation = 0;
  let hls = null;
  let watchdog;
  const clearWatchdog = () => { clearTimeout(watchdog); watchdog = undefined; };
  let cspHandler = null;
  let provider = '';
  let providerMethods = null;
  let providerCatalog = new Map();
  let privateAggregateEnabled = false;
  let privateAggregateSelected = new Set();
  let privateAggregateSnapshot = null;
  let privateSearchActive = false;
  let detailReturnProvider = '';
  const PRIVATE_SEARCH_TIMEOUT_MS = 12_000;
  const PRIVATE_SEARCH_CONCURRENCY = 3;
  const PRIVATE_SEARCH_SOURCE_LIMIT = 8;
  const externalProviderSelection = !privateSpace && typeof onProviders === 'function';
  let pendingCandidate = null;
  let playableEpisodes = [];
  let currentEpisodePosition = -1;
  let detailActionContainer = null;
  let detailEpisodeControls = null;
  let playlistViews = new Map();
  const nativeMethods = {
    home: 'home.getSections',
    section: 'home.listSection',
    categories: 'catalog.getCategories',
    list: 'catalog.list',
    search: 'search.search',
    detail: 'media.getDetail',
    resolve: 'media.resolvePlayback',
  };
  const supports = method => !providerMethods || providerMethods.has(nativeMethods[method] || method);
  const privateSearchProviders = () => [...providerCatalog.values()].filter(item =>
    Array.isArray(item?.methods) && item.methods.includes('search.search') &&
      item.methods.includes('media.getDetail') && item.methods.includes('media.resolvePlayback'));
  let media = null;
  let playlist = null;
  let episode = null;
  let detailLoading = false;
  let controllers = new Set();
  let browse = null;
  const sectionStates = new Map();
  let frameVideo = null;
  let cancelFrame = null;
  let detailActionsCleanup = null;
  let selectedItem = null;
  let openedFromLibrary = false;
  let savedListScroll = null;
  let savedListItemTop = null;
  let dockObserver = null;
  let autoDockDisabled = false;
  let emptyMessage = null;
  let cspDocument = null;
  const activeVideo = () => frameVideo || (player.querySelector ? player.querySelector('video') : player.children?.find?.(n => n?.tagName === 'VIDEO'));
  const panel = h('details', { class: 'hghub-panel', 'data-hghub-role': 'panel', 'data-provider-mode': externalProviderSelection ? 'external' : 'internal' });
  const summary = h('summary', { class: 'hghub-summary' }, h('strong', {}, 'HGhub 点播'), h('span', { class: 'hghub-status', 'data-hghub-role': 'status', 'aria-live': 'polite' }, '正在检查来源…'));
  const body = h('div', { class: 'hghub-body' });
  const toolbar = h('div', { class: 'hghub-toolbar' });
  const sourceSelect = h('select', { 'aria-label': '点播来源', 'data-hghub-action': 'provider' });
  const homeButton = h('button', { type: 'button', 'data-hghub-action': 'home' }, '首页');
  const categorySelect = h('select', { 'aria-label': '分类', 'data-hghub-action': 'category' });
  const refreshButton = h('button', { type: 'button', 'data-hghub-action': 'refresh' }, '刷新来源');
  toolbar.append(...(externalProviderSelection ? [] : [sourceSelect]), homeButton, categorySelect, refreshButton);
  const searchForm = h('form', { class: 'hghub-search', 'data-hghub-action': 'search' });
  const query = h('input', { type: 'search', ...(privateSpace ? {autocomplete: 'off', spellcheck: 'false'} : {}), maxlength: '80', placeholder: '搜索点播内容', 'aria-label': '搜索点播内容' });
  const searchButton = h('button', { type: 'submit' }, '搜索');
  const privateAggregateToggle = privateSpace ? h('input', { type: 'checkbox', 'data-hghub-action': 'aggregate-toggle' }) : null;
  const privateAggregateSources = privateSpace ? h('fieldset', { class: 'hghub-private-sources', hidden: true }) : null;
  const privateSearchNote = privateSpace ? h('p', { class: 'hghub-private-search-note' },
    '默认只向当前来源发送搜索词。启用多源搜索后，搜索词会发送给下方勾选的来源及 HGhub 服务处理。本次结果只在当前页面内存显示，不写入搜索历史或持久化记录，锁定时清除。') : null;
  const privateAggregateControl = privateSpace ? h('label', { class: 'hghub-private-aggregate-toggle' },
    privateAggregateToggle, h('span', {}, '自愿启用多源搜索')) : null;
  const privateAggregateCancel = privateSpace ? h('button', { type: 'button', hidden: true, 'data-hghub-action': 'cancel-private-search' }, '取消搜索') : null;
  searchForm.append(query, searchButton);
  if (privateSpace) searchForm.append(privateSearchNote, privateAggregateControl, privateAggregateSources, privateAggregateCancel);
  const listing = h('div', { class: 'hghub-list', 'data-hghub-role': 'listing', 'aria-live': 'polite' });
  const detail = h('section', { class: 'hghub-detail', 'data-hghub-role': 'detail', hidden: true });
  const playerAnchor = h('div', { class: 'hghub-player-anchor', 'aria-hidden': 'true' });
  const player = h('section', { class: 'hghub-player', 'data-hghub-role': 'player', hidden: true });
  const preferredStage = !privateSpace && stageRoot && stageRoot !== root && typeof stageRoot.append === 'function' ? stageRoot : null;
  if (preferredStage) body.append(toolbar, searchForm, listing);
  else body.append(toolbar, searchForm, detail, playerAnchor, player, listing);
  panel.append(summary, body);
  root.replaceChildren(panel);
  const statusNode = summary.querySelector ? summary.querySelector('[data-hghub-role="status"]') : null;
  // Keep references usable by minimal DOM adapters that do not implement querySelector.
  const setStatus = message => {
    const node = statusNode || summary.children?.[1];
    if (node) node.textContent = message;
  };
  const detachStageNode = node => {
    if (typeof node?.remove === 'function') node.remove();
    else if (node?.parentNode?.removeChild) node.parentNode.removeChild(node);
    else if (node?.parent?.children) node.parent.children = node.parent.children.filter(child => child !== node);
  };
  const syncStageLayout = () => {
    if (!preferredStage) return;
    const hasDetail = preferredStage.contains?.(detail) && !detail.hidden;
    const hasPlayer = preferredStage.contains?.(player) && !player.hidden;
    const layout = hasDetail && hasPlayer ? 'watch' : hasDetail ? 'detail' : hasPlayer ? 'player' : '';
    if (layout) preferredStage.setAttribute('data-hghub-layout', layout);
    else preferredStage.removeAttribute?.('data-hghub-layout');
  };
  const mountStageContent = () => {
    if (preferredStage) preferredStage.append(detail, playerAnchor, player);
    syncStageLayout();
  };
  const pruneStageContent = ({ keepDetail = false, keepPlayer = false } = {}) => {
    if (!preferredStage) return;
    if (!keepDetail) detachStageNode(detail);
    if (!keepPlayer || player.hidden) {
      detachStageNode(playerAnchor);
      detachStageNode(player);
    } else if (!keepDetail) {
      preferredStage.append(playerAnchor, player);
    }
    syncStageLayout();
  };
  const stopPlayer = () => {
    clearWatchdog();
    cancelFrame?.(); cancelFrame = null;
    if (cspHandler && cspDocument) cspDocument.removeEventListener('securitypolicyviolation', cspHandler);
    cspHandler = null; cspDocument = null;
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
    const video = activeVideo();
    if (video) { try { video.pause(); } catch {} video.removeAttribute?.('src'); video.load?.(); }
    frameVideo = null; player.replaceChildren(); player.hidden = true;
    player.removeAttribute?.('data-docked');
    player.removeAttribute?.('data-compact');
    player.removeAttribute?.('data-pinned');
    if (playerAnchor.style) playerAnchor.style.height = '';
    dockObserver?.disconnect?.(); dockObserver = null;
    autoDockDisabled = false;
    syncStageLayout();
  };
  const cancel = () => {
    generation += 1;
    detailLoading = false;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    stopPlayer();
    clearCandidatePrompt();
  };
  const request = async (op, payload = {}, { timeoutMs = 0, refreshMetadata = false } = {}) => {
    const controller = new AbortController(); controllers.add(controller);
    const body = privateSpace ? { ...payload, space: 'private' } : payload;
    const init = { method: 'POST', body, signal: controller.signal,
      ...(refreshMetadata ? { headers: { 'X-MyTV-Refresh': '1' } } : {}) };
    if (timeoutMs <= 0) {
      try { return await apiRequest('/api/hghub/' + op, init); }
      finally { controllers.delete(controller); }
    }
    let timer;
    let timedOut = false;
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(controller.signal.reason || Object.assign(new Error('请求已取消'), {name: 'AbortError'}));
    controller.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const operation = Promise.resolve().then(() => apiRequest('/api/hghub/' + op, init));
      const pending = [operation, aborted];
      if (timeoutMs > 0) pending.push(new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(Object.assign(new Error('私密搜索超时'), {code: 'private_search_timeout'}));
        }, timeoutMs);
      }));
      return await Promise.race(pending);
    } catch (error) {
      if (timedOut) throw Object.assign(new Error('私密搜索超时'), {code: 'private_search_timeout'});
      throw error;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      controllers.delete(controller);
    }
  };
  const current = token => !disposed && token === generation;
  const clearListing = () => listing.replaceChildren();
  const clearDetailActions = () => {
    try { detailActionsCleanup?.(); } catch { /* Extension cleanup must not break panel teardown. */ }
    detailActionsCleanup = null;
  };
  const clearCandidatePrompt = () => {
    pendingCandidate?.container?.remove?.();
    pendingCandidate = null;
  };
  const renderCandidatePrompt = (candidate, target, retry) => {
    clearCandidatePrompt();
    const typeLabel = candidate.kind === 'entry' ? '播放入口域名' : '媒体分片域名';
    const container = h('div', { class: 'hghub-candidate-approval', role: 'status' },
      h('p', {}, '需要确认 ' + typeLabel + ' ' + candidate.host + '。批准只适用于此主机。'));
    if (isAdmin) container.append(pageButton('approve-candidate', '批准并重试', {
      'data-ticket': candidate.candidateTicket, 'data-kind': candidate.kind,
    }));
    else container.append(h('p', { class: 'hghub-empty' }, '请管理员确认此主机。'));
    target.append(container);
    pendingCandidate = { ...candidate, container, target, retry };
  };
  const approveCandidate = async button => {
    const pending = pendingCandidate;
    if (!pending || button.getAttribute('data-ticket') !== pending.candidateTicket || !isAdmin) return;
    button.disabled = true;
    const token = generation;
    const controller = new AbortController(); controllers.add(controller);
    try {
      const body = {
        action: 'approveCandidate', candidateTicket: pending.candidateTicket, kind: pending.kind,
        ...(privateSpace ? { space: 'private' } : {}),
      };
      const result = await apiRequest('/api/admin/hghub', { method: 'POST', body, signal: controller.signal });
      if (!current(token)) return;
      if (result?.ok !== true) throw new Error('域名批准未完成');
      const retry = pending.retry;
      clearCandidatePrompt();
      setStatus('已批准 ' + pending.host + '，正在重试播放…');
      await retry();
    } catch (error) {
      if (current(token) && error?.name !== 'AbortError') {
        const message = safeError(error);
        pending.container?.append(h('p', { class: 'hghub-error', role: 'alert' }, '批准失败：' + message));
        const retryButton = pending.container?.querySelector?.('[data-hghub-action="approve-candidate"]');
        if (retryButton) retryButton.disabled = false;
        setStatus('域名批准失败');
      }
    } finally { controllers.delete(controller); }
  };
  const scrollIntoView = node => {
    if (!node?.scrollIntoView) return;
    const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    try { node.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' }); } catch { /* Minimal DOM adapters may not implement scrolling. */ }
  };
  const dockPlayer = () => {
    if (disposed || player.hidden || autoDockDisabled || player.getAttribute?.('data-pinned') === 'true') return;
    if (playerAnchor.getBoundingClientRect && playerAnchor.style) {
      const rect = player.getBoundingClientRect ? player.getBoundingClientRect() : playerAnchor.getBoundingClientRect();
      playerAnchor.style.height = Math.max(0, rect.height) + 'px';
    }
    player.setAttribute('data-docked', 'true');
    if (globalThis.matchMedia?.('(max-width: 700px)')?.matches) player.setAttribute('data-compact', 'true');
    else player.removeAttribute?.('data-compact');
  };
  const undockPlayer = ({ returnToPlayer = false, cancelPin = false } = {}) => {
    if (cancelPin) { autoDockDisabled = true; player.setAttribute('data-pinned', 'true'); }
    player.removeAttribute?.('data-docked');
    player.removeAttribute?.('data-compact');
    if (playerAnchor.style) playerAnchor.style.height = '';
    if (returnToPlayer) scrollIntoView(playerAnchor);
  };
  const observePlayerPosition = () => {
    dockObserver?.disconnect?.(); dockObserver = null;
    autoDockDisabled = false;
    player.removeAttribute?.('data-pinned');
    if (typeof globalThis.IntersectionObserver === 'function') {
      dockObserver = new globalThis.IntersectionObserver(entries => {
        const entry = entries?.[0];
        if (entry && !entry.isIntersecting) dockPlayer();
      });
      dockObserver.observe(playerAnchor);
      return;
    }
    const win = globalThis.window;
    if (!win?.addEventListener || !playerAnchor.getBoundingClientRect) return;
    const check = () => {
      const rect = playerAnchor.getBoundingClientRect();
      const height = win.innerHeight || globalThis.document?.documentElement?.clientHeight || 0;
      if (rect.bottom <= 0 || (height && rect.top >= height)) dockPlayer();
    };
    win.addEventListener('scroll', check, { passive: true });
    dockObserver = { disconnect: () => win.removeEventListener('scroll', check) };
    check();
  };
  const showListingState = (message, kind = 'empty') => listing.replaceChildren(h('p', { class: 'hghub-' + kind, role: 'status' }, message));
  const hasAlternativeLine = listId => playableEpisodes.some(item => item.listId !== listId);
  const showError = (error, retry, allowAddressRefresh = false, allowLineSwitch = false) => {
    clearListing();
    const msg = safeError(error);
    listing.append(h('p', { class: 'hghub-error', role: 'alert' }, msg), h('button', { type: 'button', 'data-hghub-action': retry }, retry === 'refresh' ? '刷新来源' : '重试'));
    if (allowAddressRefresh) listing.append(h('button', { type: 'button', 'data-hghub-action': 'refresh-play' }, '刷新地址'));
    if (allowLineSwitch && hasAlternativeLine(playlist)) listing.append(pageButton('switch-line', '切换线路'));
    setStatus(msg);
  };
  const appendItems = (target, items) => {
    const rows = Array.isArray(items) ? items : [];
    for (const item of rows.slice(0, 40)) {
      if (!item || !text(item.id) || target.seen.has(item.id) || target.items.length >= 400) continue;
      target.seen.add(item.id); target.items.push(item);
    }
  };
  const artwork = item => {
    const fallback = h('span', { class: 'hghub-artwork-fallback', role: 'img', 'aria-label': '暂无海报' },
      h('span', { class: 'hghub-artwork-icon', 'aria-hidden': 'true' }, '▧'), h('span', {}, '暂无海报'));
    const ticket = text(item?.coverTicket);
    if (!/^[a-zA-Z0-9_-]{16,96}$/.test(ticket)) return h('span', { class: 'hghub-artwork-frame' }, fallback);
    fallback.hidden = true;
    const image = h('img', { class: 'hghub-artwork', loading: 'lazy', decoding: 'async', alt: label(item?.title, '内容海报'),
      referrerpolicy: 'no-referrer', src: '/api/hghub/cover?ticket=' + ticket + (privateSpace ? '&space=private' : '') });
    image.addEventListener('error', () => { image.hidden = true; fallback.hidden = false; }, { once: true });
    return h('span', { class: 'hghub-artwork-frame' }, image, fallback);
  };
  const sourceBadge = providerId => h('span', { class: 'hghub-source-badge', 'data-hghub-role': 'source-badge' }, label(providerCatalog.get(providerId)?.name, 'HGhub'));
  const itemButton = (item, sourceProvider = provider) => h('button', {
    type: 'button', class: 'hghub-item', 'data-hghub-action': 'detail', 'data-id': item.id, 'data-provider': sourceProvider,
  }, artwork(item), sourceBadge(sourceProvider), h('strong', {}, label(item.title, '未命名内容')),
    item.year || item.subtitle ? h('span', { class: 'hghub-card-meta' }, [item.year, item.subtitle].filter(Boolean).join(' · ')) : null,
    item.summary ? h('span', { class: 'hghub-blurb' }, item.summary) : null);
  const pageButton = (action, textValue, attrs = {}) => h('button', { type: 'button', 'data-hghub-action': action, ...attrs }, textValue);
  const renderPrivateAggregateChoices = () => {
    if (!privateSpace) return;
    const eligible = privateSearchProviders();
    privateAggregateControl.hidden = eligible.length < 2;
    privateAggregateSources.hidden = !privateAggregateEnabled || eligible.length < 2;
    privateAggregateSources.replaceChildren(h('legend', {}, '本次搜索来源（最多 8 个）'));
    for (const source of eligible) {
      const input = h('input', { type: 'checkbox', 'data-hghub-action': 'aggregate-source', 'data-provider': source.id });
      input.checked = privateAggregateSelected.has(source.id);
      privateAggregateSources.append(h('label', { class: 'hghub-private-source-option' }, input, h('span', {}, source.name)));
    }
  };
  const updatePrivateAggregateChoiceLimits = () => {
    if (!privateSpace) return;
    const choices = privateAggregateSources.querySelectorAll?.('[data-hghub-action="aggregate-source"]') || [];
    for (const choice of choices) {
      choice.checked = privateAggregateSelected.has(choice.getAttribute('data-provider'));
      choice.disabled = !choice.checked && privateAggregateSelected.size >= PRIVATE_SEARCH_SOURCE_LIMIT;
    }
  };
  const renderPrivateAggregateGroup = group => {
    if (!group?.node) return;
    const source = providerCatalog.get(group.providerId);
    const status = group.status === 'searching' ? '搜索中…'
      : group.status === 'cancelled' ? '已取消'
        : group.status === 'timeout' ? '搜索超时'
          : group.status === 'error' ? '此来源搜索失败'
            : group.items.length ? '找到 ' + group.items.length + ' 条结果'
              : '没有匹配内容';
    const count = h('span', { class: 'hghub-aggregate-count', 'aria-live': 'polite' }, status);
    const heading = h('div', { class: 'hghub-section-heading' }, h('h3', {}, label(source?.name, '私密来源')), count);
    group.countNode = count;
    group.node.replaceChildren(heading);
    for (const item of group.items) if (item && text(item.id)) group.node.append(itemButton(item, group.providerId));
    if (!group.items.length) group.node.append(h('p', {
      class: group.status === 'error' || group.status === 'timeout' ? 'hghub-error' : 'hghub-empty', role: 'status',
    }, status));
  };
  const renderPrivateAggregateGroups = () => {
    if (!privateAggregateSnapshot) return;
    for (const group of privateAggregateSnapshot.groups) renderPrivateAggregateGroup(group);
  };
  const cancelPrivateSearch = () => {
    if (!privateSearchActive || !privateAggregateSnapshot) return false;
    for (const group of privateAggregateSnapshot.groups) if (group.status === 'searching') group.status = 'cancelled';
    privateSearchActive = false;
    privateAggregateCancel.hidden = true;
    cancel();
    renderPrivateAggregateGroups();
    setStatus('多源搜索已取消');
    return true;
  };
  const searchPrivateAggregate = async (searchTerm, sourceIds) => {
    clearDetailActions();
    cancel();
    const token = generation;
    detail.hidden = true; detail.replaceChildren(); media = null; playlist = null; episode = null;
    sectionStates.clear(); browse = null; pruneStageContent();
    privateAggregateSnapshot = {
      primaryProvider: provider,
      groups: sourceIds.map(providerId => ({ providerId, status: 'searching', items: [], node: h('section', {
        class: 'hghub-section hghub-private-aggregate-source', 'data-provider': providerId,
      }) })),
    };
    listing.replaceChildren(...privateAggregateSnapshot.groups.map(group => group.node));
    renderPrivateAggregateGroups();
    privateSearchActive = true;
    privateAggregateCancel.hidden = false;
    setStatus('正在搜索 ' + sourceIds.length + ' 个私密来源…');
    let nextIndex = 0;
    const worker = async () => {
      while (current(token)) {
        const index = nextIndex++;
        if (index >= privateAggregateSnapshot.groups.length) return;
        const group = privateAggregateSnapshot.groups[index];
        try {
          const result = await request('search', { provider: group.providerId, query: searchTerm }, { timeoutMs: PRIVATE_SEARCH_TIMEOUT_MS });
          if (!current(token)) return;
          group.items = Array.isArray(result?.items) ? result.items.slice(0, 40) : [];
          group.status = 'done';
        } catch (error) {
          if (!current(token)) return;
          group.status = error?.code === 'private_search_timeout' ? 'timeout' : 'error';
        }
        renderPrivateAggregateGroup(group);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PRIVATE_SEARCH_CONCURRENCY, sourceIds.length) }, () => worker()));
    if (!current(token)) return;
    privateSearchActive = false;
    privateAggregateCancel.hidden = true;
    setStatus('多源搜索完成');
  };
  const renderSection = state => {
    state.node.replaceChildren(h('div', { class: 'hghub-section-heading' }, h('h3', {}, state.title)));
    for (const item of state.items) state.node.append(itemButton(item));
    if (state.next) state.node.append(pageButton('section-next', '更多', { 'data-section': state.id }));
  };
  const renderItems = (items, next = null, clear = true) => {
    if (clear) clearListing();
    const rows = Array.isArray(items) ? items : [];
    if (!rows.length && clear) listing.append(h('p', { class: 'hghub-empty' }, '没有找到内容。'));
    for (const item of rows) if (item && text(item.id)) listing.append(itemButton(item));
    if (text(next)) listing.append(pageButton('page-next', '加载更多', { 'data-cursor': next }));
  };
  const pageCursor = (state, result) => {
    state.consumed ||= new Set();
    if (state.next) state.consumed.add(state.next);
    const next = text(result?.next);
    return next && !state.consumed.has(next) && state.items.length < 400 ? next : null;
  };
  const renderHome = (result, append = false) => {
    if (!append) sectionStates.clear();
    clearListing();
    for (const section of (Array.isArray(result?.sections) ? result.sections : []).slice(0,20)) {
      if (!text(section?.id)) continue;
      let state = sectionStates.get(section.id);
      if (!state) {
        if (sectionStates.size >= 100) break;
        state = {
          id: section.id, title: label(section.title, '分区'), items: [], seen: new Set(),
          next: section.more === true && supports('section') ? '__more__' : null,
          node: h('section', { class: 'hghub-section', 'data-section-id': section.id }),
        };
        sectionStates.set(section.id,state);
      }
      appendItems(state,section.items);
      renderSection(state);
    }
    for (const state of sectionStates.values()) listing.append(state.node);
    appendItems(browse,result?.items);
    if (browse.items.length) renderItems(browse.items,null,false);
    browse.next = pageCursor(browse,result);
    if (browse.next) listing.append(pageButton('page-next','加载更多'));
    if (!sectionStates.size && !browse.items.length) listing.append(h('p', { class: 'hghub-empty', role: 'status' }, '没有找到内容。'));
  };
  const loadItems = async (op, payload = {}) => {
    if (!supports(op)) return;
    openedFromLibrary = false;
    privateAggregateSnapshot = null;
    privateSearchActive = false;
    if (privateAggregateCancel) privateAggregateCancel.hidden = true;
    clearDetailActions();
    cancel(); const token = generation; setStatus(op === 'search' ? '正在搜索…' : '正在加载…'); clearListing();
    showListingState(op === 'search' ? '正在搜索…' : '正在加载来源内容…', 'loading'); detail.hidden = true; detail.replaceChildren(); media = null; playlist = null; episode = null; sectionStates.clear();
    pruneStageContent();
    browse = { op, payload: { ...payload }, items: [], seen: new Set(), next: null };
    try {
      const result = await request(op, { provider, ...payload }); if (!current(token)) return;
      if (op === 'home') renderHome(result);
      else { appendItems(browse, result?.items); browse.next = text(result?.next) || null; renderItems(browse.items, browse.next); }
      setStatus('');
    } catch (error) { if (current(token)) showError(error, 'retry'); }
  };
  const loadNextPage = async () => {
    if (!browse?.next || !supports(browse.op)) return;
    openedFromLibrary = false;
    cancel(); const token = generation; setStatus('正在加载更多…');
    listing.append(h('p', { class: 'hghub-loading', role: 'status' }, '正在加载更多…'));
    try {
      const result = await request(browse.op, { provider, ...browse.payload, cursor: browse.next }); if (!current(token)) return;
      if (browse.op === 'home') renderHome(result,true);
      else { appendItems(browse,result?.items); browse.next = pageCursor(browse,result); renderItems(browse.items,browse.next); }
      setStatus('');
    } catch (error) { if (current(token)) showError(error, 'retry'); }
  };
  const loadSectionPage = async sectionId => {
    const state = sectionStates.get(sectionId); if (!state || !supports('section')) return;
    openedFromLibrary = false;
    const cursor = state.next === '__more__' ? undefined : state.next;
    cancel(); const token = generation; setStatus('正在加载分区…');
    state.node.append(h('p', { class: 'hghub-loading', role: 'status' }, '正在加载分区…'));
    try {
      const result = await request('section', { provider, sectionId, ...(cursor ? { cursor } : {}) }); if (!current(token)) return;
      appendItems(state, result?.items); state.next = pageCursor(state,result); renderSection(state);
      setStatus('');
    } catch (error) { if (current(token)) showError(error, 'retry'); }
  };
  const showDetail = async (id, existingResult = null, providerId = provider, { refreshMetadata = false } = {}) => {
    if (providerCatalog.has(providerId)) {
      detailReturnProvider = provider;
      provider = providerId;
      sourceSelect.value = providerId;
      const selectedMeta = providerCatalog.get(providerId);
      providerMethods = Array.isArray(selectedMeta?.methods) ? new Set(selectedMeta.methods.filter(method => typeof method === 'string' && method)) : null;
      if (privateSearchActive && privateAggregateSnapshot) {
        for (const group of privateAggregateSnapshot.groups) {
          if (group.status === 'searching') {
            group.status = 'cancelled';
            if (group.countNode) group.countNode.textContent = '已取消';
          }
        }
        privateSearchActive = false;
        privateAggregateCancel.hidden = true;
      }
    }
    if (!supports('detail')) return;
    clearDetailActions();
    cancel(); const token = generation; detailLoading = true; setStatus('正在加载详情…'); detail.hidden = false;
    detail.replaceChildren(h('p', { class: 'hghub-loading', role: 'status' }, '正在加载详情…')); mountStageContent();
    media = null; playlist = null; episode = null;
    playableEpisodes = []; currentEpisodePosition = -1; detailActionContainer = null; detailEpisodeControls = null; playlistViews = new Map();
    try {
      const result = existingResult || await request('detail', { provider, id }, { refreshMetadata }); if (!current(token)) return;
      detailLoading = false; media = result; playlist = null; episode = null; detail.replaceChildren(); detail.hidden = false; mountStageContent();
      const header = h('div', { class: 'hghub-detail-header' });
      header.append(pageButton('back-list', '返回列表'));
      header.append(pageButton('refresh-detail', '刷新详情'));
      const episodeStatus = h('span', { class: 'hghub-episode-status', 'aria-live': 'polite' }, '请选择剧集');
      const previous = pageButton('episode-prev', '上一集', { disabled: true });
      const next = pageButton('episode-next', '下一集', { disabled: true });
      header.append(previous, episodeStatus, next);
      detail.append(header);
      const poster = artwork(result);
      if (poster) detail.append(poster);
      detail.append(h('h3', {}, label(result?.title, '内容详情')));
      const metadata = h('div', { class: 'hghub-detail-meta' }, sourceBadge(provider));
      if (text(result?.year)) metadata.append(h('span', { class: 'hghub-meta-tag' }, '年份 ' + text(result.year)));
      if (text(result?.subtitle)) metadata.append(h('span', { class: 'hghub-meta-tag' }, text(result.subtitle)));
      detail.append(metadata);
      if (text(result?.description)) detail.append(h('p', { class: 'hghub-description' }, result.description));
      const lists = Array.isArray(result?.playlists) ? result.playlists.slice(0, 20) : [];
      if (!lists.length) detail.append(h('p', { class: 'hghub-empty', role: 'status' }, '暂无可播放线路。'));
      let playableCount = 0;
      let playlistIndex = 0;
      for (const list of lists) {
        if (!list || !text(list.id)) continue;
        const group = h('details', { class: 'hghub-playlist', ...(playlistIndex === 0 ? { open: true } : {}) });
        group.append(h('summary', {}, label(list.label, '选集')));
        playlistIndex += 1;
        if (list.capability === 'external') {
          group.append(h('p', { class: 'hghub-empty' }, '外部平台线路 · 不支持站内直连'));
          detail.append(group);
          continue;
        }
        const episodes = Array.isArray(list.episodes) ? list.episodes.slice(0, 300).filter(ep => ep && text(ep.id)) : [];
        if (!episodes.length) group.append(h('p', { class: 'hghub-empty' }, '此线路暂无剧集'));
        if (episodes.length) {
          const pages = h('div', { class: 'hghub-episode-pages', 'aria-label': '选集分段' });
          const episodeList = h('div', { class: 'hghub-episode-list' });
          const view = { listId: list.id, episodes, pages, episodeList, group, page: 0 };
          const pageCount = Math.ceil(episodes.length / 50);
          const renderPage = page => {
            view.page = Math.max(0, Math.min(pageCount - 1, page));
            pages.replaceChildren();
            for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
              const from = pageIndex * 50 + 1;
              const to = Math.min(episodes.length, from + 49);
              pages.append(pageButton('episode-page', from + '–' + to + ' 集', {
                'data-list': list.id, 'data-page': pageIndex,
                ...(pageIndex === view.page ? { 'aria-current': 'page' } : {}),
              }));
            }
            episodeList.replaceChildren();
            for (const [offset, ep] of episodes.slice(view.page * 50, (view.page + 1) * 50).entries()) {
              const index = view.page * 50 + offset;
              episodeList.append(h('button', {
                type: 'button', class: 'hghub-episode', 'data-hghub-action': 'episode',
                'data-list': list.id, 'data-episode': ep.id,
              }, label(ep.label, '第 ' + (index + 1) + ' 集')));
            }
          };
          view.renderPage = renderPage;
          renderPage(0);
          group.append(pages, episodeList);
          playlistViews.set(list.id, view);
          for (const ep of episodes) {
            playableEpisodes.push({ listId: list.id, episodeId: ep.id, label: label(ep.label, '第 ' + (playableCount + 1) + ' 集') });
            playableCount += 1;
          }
        }
        detail.append(group);
      }
      if (!playableCount) detail.append(h('p', { class: 'hghub-empty' }, '暂无可播放剧集'));
      detailActionContainer = h('div', { class: 'hghub-detail-actions', 'data-hghub-role': 'detail-actions' });
      detail.append(detailActionContainer);
      const updateEpisodeControls = () => {
        episodeStatus.textContent = currentEpisodePosition >= 0
          ? '正在选择 ' + playableEpisodes[currentEpisodePosition].label
          : '请选择剧集';
        previous.disabled = currentEpisodePosition <= 0;
        next.disabled = currentEpisodePosition < 0 || currentEpisodePosition >= playableEpisodes.length - 1;
      };
      detailEpisodeControls = updateEpisodeControls;
      updateEpisodeControls();
      if (typeof onDetailActions === 'function') {
        try {
          const cleanup = onDetailActions(detailActionContainer, { provider, media, open: (listId, episodeId) => play(listId, episodeId) });
          detailActionsCleanup = typeof cleanup === 'function' ? cleanup : null;
        } catch { detailActionsCleanup = null; }
      }
      setStatus('');
      scrollIntoView(detail);
      return result;
    } catch (error) {
      if (current(token)) {
        detailLoading = false; detail.hidden = true; detail.replaceChildren(); pruneStageContent();
        showError(error, 'retry');
      }
      return null;
    }
  };
  const markCurrentEpisode = (listId, episodeId) => {
    const visit = node => {
      for (const child of node?.children || []) {
        if (!child || typeof child.getAttribute !== 'function') continue;
        if (child.getAttribute('data-hghub-action') === 'episode') {
          const active = child.getAttribute('data-list') === listId && child.getAttribute('data-episode') === episodeId;
          if (active) { child.setAttribute('data-current', 'true'); child.setAttribute('aria-current', 'true'); }
          else { child.removeAttribute('data-current'); child.removeAttribute('aria-current'); }
        }
        visit(child);
      }
    };
    visit(detail);
  };
  const play = async (listId, episodeId, reason = 'play', recovered = false, approvedRetry = false) => {
    if (!supports('resolve') || !media) return;
    try { onStart?.(); } catch { /* Host playback arbitration is optional. */ }
    clearCandidatePrompt();
    currentEpisodePosition = playableEpisodes.findIndex(item => item.listId === listId && item.episodeId === episodeId);
    const selectedView = playlistViews.get(listId);
    if (selectedView) {
      selectedView.group.open = true;
      const index = selectedView.episodes.findIndex(item => item.id === episodeId);
      const targetPage = Math.floor(index / 50);
      if (index >= 0 && selectedView.page !== targetPage) selectedView.renderPage(targetPage);
    }
    markCurrentEpisode(listId, episodeId);
    detailEpisodeControls?.();
    const oldVideo = activeVideo();
    const resumeAt = reason === 'refresh' && Number.isFinite(oldVideo?.currentTime) ? Math.max(0, oldVideo.currentTime) : 0;
    cancel(); const token = generation; playlist = listId; episode = episodeId; setStatus('正在解析播放地址…');
    try {
      const result = await request('resolve', { provider, mediaId: media.id, playlistId: listId, episodeId, ...(reason === 'refresh' ? { reason } : {}) });
      if (!current(token)) return;
      const url = text(result?.url); let parsed;
      try { parsed = new URL(url, globalThis.location?.href || 'https://localhost/'); } catch { throw new Error('播放地址无效'); }
      if (parsed.protocol !== 'https:' || (url.startsWith('/') || !/^https:\/\//i.test(url))) throw new Error('仅支持 HTTPS 直连地址');
      const format = result?.format;
      if (result?.mode !== 'direct' || (format !== 'hls' && format !== 'progressive')) throw new Error('播放响应格式不受支持');
      const ticket = result.frameTicket;
      let video;
      let mediaWindow = globalThis.window;
      if (ticket !== undefined) {
        if (!/^[a-zA-Z0-9_-]{16,96}$/.test(ticket)) throw new Error('播放凭证无效');
        const frame = h('iframe', {class:'hghub-media-frame', title:'HGhub 播放器',
          allow:'autoplay; fullscreen; picture-in-picture', allowfullscreen:true, referrerpolicy:'no-referrer'});
        const ready = new Promise((resolve,reject) => {
          const timer = setTimeout(() => reject(new Error('播放页加载超时')),12000);
          cancelFrame = () => { clearTimeout(timer); reject(new Error('已取消')); };
          frame.addEventListener('load', () => {
            clearTimeout(timer);
            const target = frame.contentDocument?.querySelector('video');
            if (!target) reject(new Error('播放凭证已失效，请刷新地址'));
            else resolve(target);
          }, {once:true});
        });
        frame.src = '/api/hghub/frame?ticket=' + ticket + (privateSpace ? '&space=private' : '');
        player.replaceChildren(frame); player.hidden = false; syncStageLayout();
        video = await ready;
        if (!current(token)) return;
        cancelFrame = null; frameVideo = video; mediaWindow = frame.contentWindow;
      } else {
        video = h('video', { controls:true, playsinline:true, preload:'metadata' });
        player.replaceChildren(video);
      }
      const retry = h('button', { type: 'button', 'data-hghub-action': 'retry-play' }, '重试');
      const refresh = h('button', { type: 'button', 'data-hghub-action': 'refresh-play' }, '刷新地址');
      const switchLine = pageButton('switch-line', '切换线路', { hidden: !hasAlternativeLine(listId) });
      const playerStatus = h('p', { class: 'hghub-player-status', role: 'status' }, '正在连接直连媒体…');
      const dockControls = h('div', { class: 'hghub-dock-controls', 'data-hghub-role': 'dock-controls' },
        pageButton('expand-dock', '展开播放器'),
        pageButton('restore-player', '还原播放器'),
        pageButton('cancel-pin', '取消固定'),
        pageButton('close-dock', '关闭小窗'));
      player.append(playerStatus, retry, refresh, switchLine, dockControls); player.hidden = false; syncStageLayout();
      observePlayerPosition();
      let started = false;
      let failed = false;
      let cspBlocked = false;
      let restored = false;
      const restoreProgress = () => {
        if (restored || resumeAt <= 0 || !current(token)) return;
        try { video.currentTime = resumeAt; restored = true; } catch { /* Media may not be seekable yet. */ }
      };
      let stage = format === 'hls' ? '清单' : '媒体';
      const watch = () => {
        if (!current(token) || failed || watchdog !== undefined) return;
        watchdog = setTimeout(() => {
          if (!current(token) || failed) return;
          clearWatchdog();
          if (!recovered) {
            void play(listId, episodeId, 'refresh', true);
            return;
          }
          cancel();
          pruneStageContent({ keepDetail: true });
          showError(new Error(stage + '加载超时，已刷新一次，请切换线路或重试。'), 'retry-play', true, true);
        }, 18000);
      };
      video.addEventListener('waiting', watch);
      video.addEventListener('pause', () => { if (current(token)) clearWatchdog(); });
      video.addEventListener('loadedmetadata', restoreProgress);
      video.addEventListener('playing', () => {
        if (!current(token)) return;
        if (!privateSpace && !started) {
          try { onPlaying?.(); } catch { /* Host notification is optional. */ }
        }
        restoreProgress();
        clearWatchdog();
        started = true; playerStatus.textContent = '正在播放'; setStatus('播放中');
      });
      video.addEventListener('error', () => {
        if (!current(token) || cspBlocked) return;
        clearWatchdog(); failed = true;
        const code = Number(video.error?.code);
        const reason = code === 1 ? '播放请求已中止' : code === 2 ? '媒体网络加载失败' : code === 3 ? '媒体解码失败' : code === 4 ? '媒体格式不受支持' : '媒体播放失败';
        playerStatus.textContent = reason + '，可重试或刷新地址。'; setStatus('播放失败');
      });
      const HlsCtor = mediaWindow?.Hls;
      const useHls = format === 'hls' && HlsCtor?.isSupported?.();
      const resourceOrigins = new Set([parsed.origin]);
      const reported = new Set();
      if (typeof document !== 'undefined') {
        cspHandler = event => {
          if (!current(token) || !/^(media|connect|default)-src(?:\s|$)/i.test(text(event?.violatedDirective))) return;
          try {
            const blocked = new URL(text(event?.blockedURI));
            if (blocked.protocol !== 'https:' || blocked.port || blocked.username || blocked.password) return;
            if (!resourceOrigins.has(blocked.origin) && !frameVideo) return;
            // The managed document contains only the media player. Some browsers
            // report only a cross-origin redirect host, never its full URL.
            if (result.observationTicket && blocked.origin !== parsed.origin &&
                !reported.has(blocked.hostname) && reported.size < 6) {
              reported.add(blocked.hostname);
              void request('observe',{ticket:result.observationTicket,host:blocked.hostname})
                .then(observed => {
                  if (!current(token)) return;
                  const candidate = candidateDetails(observed, blocked.hostname);
                  if (candidate) renderCandidatePrompt(candidate, player, () => play(listId, episodeId, 'play', true, true));
                  playerStatus.textContent='内容安全策略阻止了媒体加载。请核对候选主机后重试。';
                }).catch(()=>{});
            }
          } catch { return; }
          cspBlocked = true; clearWatchdog(); failed = true;
          playerStatus.textContent = '内容安全策略阻止了媒体加载，请核对播放清单、分片或跳转域名。'; setStatus('播放受站点安全策略限制');
        };
        cspDocument = video.ownerDocument || document;
        cspDocument.addEventListener('securitypolicyviolation', cspHandler);
      }
      if (useHls) {
        const instance = new HlsCtor(hlsPolicy()); hls = instance;
        const loadEvents = ['MANIFEST_LOADING', 'LEVEL_LOADING', 'FRAG_LOADING', 'AUDIO_TRACK_LOADING', 'KEY_LOADING'];
        for (const key of loadEvents) {
          const eventName = HlsCtor.Events?.[key];
          if (!eventName) continue;
          instance.on(eventName, (_event, data) => {
            if (!current(token)) return;
            if (key === 'FRAG_LOADING') stage = '分片';
            const resource = text(data?.url) || text(data?.frag?.url) || text(data?.level?.url);
            try { const resourceUrl = new URL(resource); if (resourceUrl.protocol === 'https:') resourceOrigins.add(resourceUrl.origin); } catch { /* Ignore non-URL metadata. */ }
          });
        }
        instance.on(HlsCtor.Events?.ERROR, (_event, data) => {
          if (!current(token) || cspBlocked) return;
          if (data?.response?.code === 403 && /frag/i.test(text(data.details))) {
            clearWatchdog(); failed = true;
            instance.stopLoad?.();
            playerStatus.textContent = '上游拒绝媒体分片（403），请刷新地址或切换线路。';
            setStatus('媒体分片被拒绝');
            return;
          }
          if (!data?.fatal) return;
          clearWatchdog(); failed = true;
          const category = classifyHlsFailure(data, HlsCtor);
          const reasons = { 清单: '播放清单加载失败', 分片: '媒体分片加载失败', 解码: '媒体解码失败', 其他: '媒体播放遇到错误' };
          playerStatus.textContent = reasons[category] + '，可重试或刷新地址。'; setStatus('播放失败：' + category);
        });
        instance.loadSource(parsed.href); instance.attachMedia(video);
      } else {
        if (format === 'hls' && !video.canPlayType?.('application/vnd.apple.mpegurl')) throw new Error('当前浏览器不支持 HLS');
        video.src = parsed.href;
      }
      if (failed || !current(token)) return;
      setStatus('正在连接直连媒体…');
      watch();
      try { await video.play(); } catch (error) {
        if (current(token) && error?.name === 'NotAllowedError') clearWatchdog();
      }
      if (!started && !failed && current(token)) { playerStatus.textContent = '媒体已就绪，等待播放。'; setStatus('等待播放'); }
    } catch (error) {
      if (current(token)) {
        stopPlayer(); showError(error, 'retry-play', true, true);
        pruneStageContent({ keepDetail: true });
        const candidate = candidateDetails(error?.details || error?.error?.details);
        if (candidate) renderCandidatePrompt(candidate, listing, () => play(listId, episodeId, 'play', true, true));
        else if (approvedRetry) setStatus('授权后重试仍未成功，请切换线路或检查媒体源。');
      }
    }
  };
  const returnToList = () => {
    const fromLibrary = openedFromLibrary;
    openedFromLibrary = false;
    if (detailLoading) cancel();
    clearDetailActions(); clearCandidatePrompt(); detail.hidden = true; detail.replaceChildren(); detailActionContainer = null;
    pruneStageContent({ keepPlayer: true });
    if (detailReturnProvider && providerCatalog.has(detailReturnProvider)) {
      provider = detailReturnProvider;
      sourceSelect.value = provider;
      const selectedMeta = providerCatalog.get(provider);
      providerMethods = Array.isArray(selectedMeta?.methods) ? new Set(selectedMeta.methods.filter(method => typeof method === 'string' && method)) : null;
      detailReturnProvider = '';
    }
    if (fromLibrary) {
      try { onLibraryBack?.(); } catch { /* Host navigation must not break panel cleanup. */ }
      return;
    }
    if (savedListScroll !== null && typeof globalThis.window?.scrollTo === 'function') {
      const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      const currentScroll = Number.isFinite(globalThis.window.scrollY) ? globalThis.window.scrollY : savedListScroll;
      const currentItemTop = Number.isFinite(selectedItem?.getBoundingClientRect?.().top) ? selectedItem.getBoundingClientRect().top : savedListItemTop;
      const offsetCorrection = Number.isFinite(currentItemTop) && Number.isFinite(savedListItemTop) ? currentItemTop - savedListItemTop : 0;
      const restoreTop = selectedItem ? currentScroll + offsetCorrection : savedListScroll;
      globalThis.window.scrollTo({ top: Math.max(0, restoreTop), behavior: reduced ? 'auto' : 'smooth' });
    } else if (selectedItem) scrollIntoView(selectedItem);
    try { selectedItem?.focus?.({ preventScroll: true }); } catch { /* Focus is optional for minimal DOM adapters. */ }
  };
  const backOverlay = () => {
    if (disposed) return false;
    if (!player.hidden) {
      cancel();
      pruneStageContent({ keepDetail: true });
      setStatus(readyStatus);
      return true;
    }
    if (!detail.hidden) {
      returnToList();
      return true;
    }
    return false;
  };
  const onClick = event => {
    const button = event.target?.closest?.('[data-hghub-action]');
    if (!button || (!panel.contains(button) && !(preferredStage && preferredStage.contains(button)))) return;
    const action = button.getAttribute('data-hghub-action');
    if (action === 'home') void loadItems('home');
    else if (action === 'page-next') void loadNextPage();
    else if (action === 'section-next') void loadSectionPage(button.getAttribute('data-section') || '');
    else if (action === 'detail') {
      openedFromLibrary = false;
      selectedItem = button;
      savedListScroll = Number.isFinite(globalThis.window?.scrollY) ? globalThis.window.scrollY : null;
      savedListItemTop = Number.isFinite(button.getBoundingClientRect?.().top) ? button.getBoundingClientRect().top : null;
      void showDetail(button.getAttribute('data-id') || '', null, button.getAttribute('data-provider') || provider);
    }
    else if (action === 'episode') void play(button.getAttribute('data-list') || '', button.getAttribute('data-episode') || '');
    else if (action === 'switch-line') {
      const alternative = playableEpisodes.find(item => item.listId !== playlist);
      if (alternative) void play(alternative.listId, alternative.episodeId);
      else scrollIntoView(detail);
    }
    else if (action === 'episode-page') {
      const view = playlistViews.get(button.getAttribute('data-list') || '');
      if (view) { view.renderPage(Number(button.getAttribute('data-page')) || 0); markCurrentEpisode(playlist, episode); }
    }
    else if (action === 'episode-prev' || action === 'episode-next') {
      const index = currentEpisodePosition + (action === 'episode-prev' ? -1 : 1);
      const target = playableEpisodes[index];
      if (target) void play(target.listId, target.episodeId);
    }
    else if (action === 'back-list') returnToList();
    else if (action === 'refresh-detail' && media?.id) void showDetail(media.id, null, provider, { refreshMetadata: true });
    else if (action === 'expand-dock') player.removeAttribute?.('data-compact');
    else if (action === 'restore-player') undockPlayer({ returnToPlayer: true });
    else if (action === 'cancel-pin') undockPlayer({ returnToPlayer: true, cancelPin: true });
    else if (action === 'close-dock') { cancel(); pruneStageContent({ keepDetail: true }); }
    else if (action === 'cancel-private-search') cancelPrivateSearch();
    else if (action === 'approve-candidate') void approveCandidate(button);
    else if (action === 'retry') void (browse ? loadItems(browse.op, browse.payload) : loadItems('home'));
    else if (action === 'retry-play') void play(playlist, episode, 'play');
    else if (action === 'refresh') { initialization = init(true); }
    else if (action === 'refresh-play') void play(playlist, episode, 'refresh');
  };
  const onChange = event => {
    if (event.target === sourceSelect) void selectProvider(sourceSelect.value);
    else if (event.target === categorySelect) void (categorySelect.value ? loadItems('list', { categoryId: categorySelect.value }) : loadItems('home'));
    else if (privateSpace && event.target === privateAggregateToggle) {
      privateAggregateEnabled = privateAggregateToggle.checked === true;
      if (!privateAggregateEnabled) {
        privateAggregateSelected = new Set(provider && privateSearchProviders().some(item => item.id === provider) ? [provider] : []);
      }
      renderPrivateAggregateChoices();
      updatePrivateAggregateChoiceLimits();
    }
    else if (privateSpace && event.target?.getAttribute?.('data-hghub-action') === 'aggregate-source') {
      const providerId = event.target.getAttribute('data-provider');
      if (!providerCatalog.has(providerId) || !privateSearchProviders().some(item => item.id === providerId)) return;
      if (event.target.checked) {
        if (!privateAggregateSelected.has(providerId) && privateAggregateSelected.size >= PRIVATE_SEARCH_SOURCE_LIMIT) {
          event.target.checked = false;
          setStatus('最多选择 8 个私密来源');
          return;
        }
        privateAggregateSelected.add(providerId);
      } else privateAggregateSelected.delete(providerId);
      updatePrivateAggregateChoiceLimits();
    }
  };
  const loadSourceView = async ({ refreshMetadata = false } = {}) => {
    if (privateSpace) {
      privateAggregateSnapshot = null;
      privateSearchActive = false;
      privateAggregateCancel.hidden = true;
    }
    clearDetailActions();
    cancel(); const token = generation; setStatus('正在加载…'); clearListing(); categorySelect.replaceChildren(h('option', { value: '' }, '全部分类'));
    detail.hidden = true; detail.replaceChildren(); media = null; playlist = null; episode = null;
    pruneStageContent();
    browse = null; sectionStates.clear();
    const selectedProvider = provider;
    const selectedMeta = providerCatalog.get(selectedProvider);
    providerMethods = Array.isArray(selectedMeta?.methods) ? new Set(selectedMeta.methods.filter(method => typeof method === 'string' && method)) : null;
    homeButton.hidden = !supports('home');
    categorySelect.hidden = !supports('categories') || !supports('list');
    searchForm.hidden = !supports('search') && !(privateSpace && privateSearchProviders().length >= 2);
    if (supports('categories')) void request('categories', { provider: selectedProvider }, { refreshMetadata }).then(result => {
      if (!current(token) || provider !== selectedProvider) return;
      for (const item of (Array.isArray(result?.items) ? result.items : []).slice(0, 40)) {
        if (!item || !text(item.id)) continue;
        categorySelect.append(h('option', { value: item.id }, label(item.title, '未命名分类')));
        for (const child of (Array.isArray(item.children) ? item.children : []).slice(0, 40)) if (child && text(child.id)) categorySelect.append(h('option', { value: child.id }, '　' + label(child.title, '未命名子分类')));
      }
    }).catch(() => { /* Categories are optional; keep the all categories option. */ });
    if (!supports('home')) {
      if (supports('search')) { setStatus('请输入关键词搜索'); showListingState('请输入关键词搜索。'); }
      else {
        const message = supports('categories') && supports('list') ? '请选择分类。' : '此来源不支持浏览。';
        showListingState(message); setStatus(message);
      }
      return;
    }
    showListingState('正在加载来源内容…', 'loading');
    try {
      browse = { op: 'home', payload: {}, items: [], seen: new Set(), next: null };
      const homeResult = await request('home', { provider: selectedProvider }, { refreshMetadata });
      if (!current(token)) return;
      renderHome(homeResult); setStatus('');
    } catch (error) { if (current(token)) showError(error, 'retry'); }
  };
  const selectProvider = async (providerId, { refreshMetadata = false } = {}) => {
    if (disposed || !providerCatalog.has(providerId)) return false;
    openedFromLibrary = false;
    privateAggregateSnapshot = null;
    privateSearchActive = false;
    if (privateAggregateCancel) privateAggregateCancel.hidden = true;
    provider = providerId;
    sourceSelect.value = providerId;
    if (privateSpace && !privateAggregateEnabled) {
      privateAggregateSelected = new Set(privateSearchProviders().some(item => item.id === providerId) ? [providerId] : []);
      renderPrivateAggregateChoices();
    }
    if (externalProviderSelection) {
      panel.open = true;
      loaded = true;
    }
    await loadSourceView({ refreshMetadata });
    return true;
  };
  const onToggle = () => {
    // Opening <details> queues a toggle before the provider request may finish.
    // Starting a source view here would cancel that request and leave the panel hidden.
    if (panel.hidden || !providerCatalog.has(provider)) return;
    if (!panel.open) {
      openedFromLibrary = false;
      loaded = false; cancel(); clearDetailActions();
      detail.hidden = true; detail.replaceChildren(); detailActionContainer = null;
      clearListing(); browse = null; media = null; playlist = null; episode = null; sectionStates.clear();
      pruneStageContent();
      setStatus(readyStatus); return;
    }
    if (!loaded) { loaded = true; void loadSourceView(); }
  };
  const onSubmit = event => {
    if (event.target !== searchForm) return;
    event.preventDefault();
    const value = query.value.trim();
    if (value.length < 1 || value.length > 80) { setStatus('请输入 1–80 个字符'); return; }
    if (privateSpace && privateAggregateEnabled) {
      const eligible = new Set(privateSearchProviders().map(item => item.id));
      const sources = [...privateAggregateSelected].filter(id => eligible.has(id));
      if (sources.length < 2) { setStatus('多源搜索至少需要勾选两个支持搜索与播放的来源'); return; }
      void searchPrivateAggregate(value, sources);
      return;
    }
    privateAggregateSnapshot = null;
    if (supports('search')) void loadItems('search', { query: value });
  };
  let loaded = false;
  let readyStatus = '';
  let initialization = Promise.resolve();
  panel.addEventListener('click', onClick); preferredStage?.addEventListener('click', onClick);
  panel.addEventListener('change', onChange); panel.addEventListener('toggle', onToggle); searchForm.addEventListener('submit', onSubmit);
  async function init(refresh = false) {
    openedFromLibrary = false;
    const previousProvider = provider;
    if (privateSpace && refresh) {
      query.value = '';
      privateAggregateEnabled = false;
      privateAggregateToggle.checked = false;
      privateAggregateSelected.clear();
      privateAggregateSnapshot = null;
      privateSearchActive = false;
      privateAggregateCancel.hidden = true;
    }
    cancel(); const token = generation; panel.hidden = true; setStatus('正在检查来源…');
    try {
      const result = await request('providers'); if (!current(token)) return;
      const providers = Array.isArray(result?.providers) ? result.providers.filter(p => p && text(p.id) && text(p.name)).slice(0, 256) : [];
      providerCatalog = new Map(providers.map(p => [p.id, p]));
      if (!providers.length) {
        provider = '';
        panel.hidden = true;
        pruneStageContent();
        removeMountedPanel();
        if (externalProviderSelection) {
          try { onProviders([], selectProvider); } catch { /* Host registration must not break panel cleanup. */ }
        }
        if (privateSpace && !emptyMessage) {
          emptyMessage = h('p', {}, '暂无可用的 HGhub 隐私来源');
          root.append(emptyMessage);
        }
        return;
      }
      if (emptyMessage) { emptyMessage.remove?.(); emptyMessage = null; }
      if (!root.contains?.(panel)) root.append(panel);
      panel.hidden = false; sourceSelect.replaceChildren(...providers.map(p => h('option', { value: p.id }, p.name)));
      const retainedProvider = providers.some(p => p.id === previousProvider) ? previousProvider : '';
      provider = retainedProvider || (externalProviderSelection ? '' : providers[0].id);
      sourceSelect.value = provider;
      const selected = providers.find(p => p.id === provider);
      providerMethods = Array.isArray(selected?.methods) ? new Set(selected.methods.filter(method => typeof method === 'string' && method)) : null;
      if (privateSpace) {
        privateAggregateEnabled = false;
        privateAggregateToggle.checked = false;
        privateAggregateSelected = new Set(provider && privateSearchProviders().some(item => item.id === provider) ? [provider] : []);
        renderPrivateAggregateChoices();
      }
      readyStatus = '已加载 ' + providers.length + ' 个来源';
      homeButton.hidden = !provider || !supports('home');
      categorySelect.hidden = !provider || !supports('categories') || !supports('list');
      searchForm.hidden = !provider || (!supports('search') && !(privateSpace && privateSearchProviders().length >= 2));
      setStatus(externalProviderSelection && !provider ? '请选择 HGhub 来源' : readyStatus);
      loaded = false;
      if (externalProviderSelection) {
        let selectionRequested = false;
        let selection = null;
        const select = providerId => {
          selectionRequested = true;
          selection = selectProvider(providerId, { refreshMetadata: refresh });
          return selection;
        };
        try { onProviders(providers.map(({ id, name }) => ({ id, name })), select); }
        catch { /* Host registration must not break independent panel operation. */ }
        if (selectionRequested) await selection;
        else if (refresh && retainedProvider) await selectProvider(retainedProvider, { refreshMetadata: true });
      } else if (panel.open) { loaded = true; await loadSourceView({ refreshMetadata: refresh }); }
      if (refresh && current(token)) setStatus('来源已刷新');
    } catch (error) { if (current(token)) { panel.hidden = false; showError(error, 'refresh'); } }
  }
  function removeMountedPanel() {
    detachStageNode(panel);
  }
  const openSavedMedia = async (providerId, key) => {
    await initialization;
    if (privateSpace || !providerCatalog.has(providerId) || !LIBRARY_KEY.test(key)) throw new Error('片库条目无效或此来源暂不可用');
    openedFromLibrary = true;
    const selected = providerCatalog.get(providerId);
    provider = providerId;
    sourceSelect.value = providerId;
    providerMethods = Array.isArray(selected?.methods) ? new Set(selected.methods.filter(method => typeof method === 'string' && method)) : null;
    homeButton.hidden = !supports('home');
    categorySelect.hidden = !supports('categories') || !supports('list');
    searchForm.hidden = !supports('search');
    selectedItem = null;
    savedListScroll = Number.isFinite(globalThis.window?.scrollY) ? globalThis.window.scrollY : null;
    savedListItemTop = null;
    panel.hidden = false; panel.open = true; loaded = true;
    clearDetailActions(); detail.hidden = true; detail.replaceChildren(); media = null; pruneStageContent();
    cancel(); const token = generation; setStatus('正在重新打开片库条目…');
    try {
      const result = await request('reopen', { key });
      if (!current(token)) throw new Error('片库条目已过期');
      if (result?.provider !== providerId || typeof result?.id !== 'string' || !/^[A-Za-z0-9_-]{16,96}$/.test(result.id)) {
        throw new Error('重新打开的条目与来源不匹配');
      }
      const rendered = await showDetail(result.id, result);
      if (!rendered) throw new Error('内容详情加载失败');
      return rendered;
    } catch (error) {
      if (current(token)) setStatus(safeError(error));
      throw error;
    }
  };
  if (privateSpace) panel.open = true;
  initialization = init();
  let unregisterOpen = null;
  let unregisterStop = null;
  let unregisterBack = null;
  if (typeof registerOpen === 'function') {
    try { const cleanup = registerOpen(openSavedMedia); unregisterOpen = typeof cleanup === 'function' ? cleanup : null; }
    catch { unregisterOpen = null; }
  }
  if (typeof registerStop === 'function') {
    try {
      const cleanup = registerStop(() => { cancel(); pruneStageContent({ keepDetail: true }); setStatus(readyStatus); });
      unregisterStop = typeof cleanup === 'function' ? cleanup : null;
    } catch { unregisterStop = null; }
  }
  if (typeof registerBack === 'function') {
    try {
      const cleanup = registerBack(backOverlay);
      unregisterBack = typeof cleanup === 'function' ? cleanup : null;
    } catch { unregisterBack = null; }
  }
  return () => {
    if (disposed) return; disposed = true; cancel();
    if (privateSpace) {
      query.value = '';
      privateAggregateEnabled = false;
      privateAggregateToggle.checked = false;
      privateAggregateSelected.clear();
      privateAggregateSnapshot = null;
      privateSearchActive = false;
      provider = '';
      providerCatalog.clear();
      sourceSelect.replaceChildren();
      privateAggregateSources.replaceChildren();
      listing.replaceChildren();
      detail.replaceChildren();
    }
    pruneStageContent();
    clearDetailActions();
    try { unregisterOpen?.(); } catch { /* Host cleanup must not prevent panel teardown. */ }
    try { unregisterStop?.(); } catch { /* Host cleanup must not prevent panel teardown. */ }
    try { unregisterBack?.(); } catch { /* Host cleanup must not prevent panel teardown. */ }
    panel.removeEventListener('click', onClick); panel.removeEventListener('change', onChange); panel.removeEventListener('toggle', onToggle); searchForm.removeEventListener('submit', onSubmit);
    preferredStage?.removeEventListener('click', onClick);
    removeMountedPanel();
    emptyMessage?.remove?.(); emptyMessage = null;
  };
}
