const text = value => typeof value === 'string' ? value : '';
const label = (value, fallback = '') => text(value).trim() || fallback;
const safeError = error => label(error?.message, '请求失败，请重试。').replace(/https?:\/\/[^\s"'<>]+/gi, '媒体地址');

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
export function mountHgHubPanel(root, { h, apiRequest, privateSpace = false } = {}) {
  if (!root || typeof h !== 'function' || typeof apiRequest !== 'function') throw new TypeError('需要 root、h 和 apiRequest');
  let disposed = false;
  let generation = 0;
  let hls = null;
  let watchdog;
  const clearWatchdog = () => { clearTimeout(watchdog); watchdog = undefined; };
  let cspHandler = null;
  let provider = '';
  let media = null;
  let playlist = null;
  let episode = null;
  let controllers = new Set();
  const activeVideo = () => player.querySelector ? player.querySelector('video') : player.children?.find?.(n => n?.tagName === 'VIDEO');
  const panel = h('details', { class: 'hghub-panel', 'data-hghub-role': 'panel' });
  const summary = h('summary', { class: 'hghub-summary' }, h('strong', {}, 'HGhub 点播'), h('span', { class: 'hghub-status', 'data-hghub-role': 'status', 'aria-live': 'polite' }, '正在检查来源…'));
  const body = h('div', { class: 'hghub-body' });
  const toolbar = h('div', { class: 'hghub-toolbar' });
  const sourceSelect = h('select', { 'aria-label': '点播来源', 'data-hghub-action': 'provider' });
  const homeButton = h('button', { type: 'button', 'data-hghub-action': 'home' }, '首页');
  const categorySelect = h('select', { 'aria-label': '分类', 'data-hghub-action': 'category' });
  const refreshButton = h('button', { type: 'button', 'data-hghub-action': 'refresh' }, '刷新来源');
  toolbar.append(sourceSelect, homeButton, categorySelect, refreshButton);
  const searchForm = h('form', { class: 'hghub-search', 'data-hghub-action': 'search' });
  const query = h('input', { type: 'search', ...(privateSpace ? {autocomplete: 'off', spellcheck: 'false'} : {}), maxlength: '80', placeholder: '搜索点播内容', 'aria-label': '搜索点播内容' });
  searchForm.append(query, h('button', { type: 'submit' }, '搜索'));
  const listing = h('div', { class: 'hghub-list', 'data-hghub-role': 'listing', 'aria-live': 'polite' });
  const detail = h('section', { class: 'hghub-detail', 'data-hghub-role': 'detail', hidden: true });
  const player = h('section', { class: 'hghub-player', 'data-hghub-role': 'player', hidden: true });
  body.append(toolbar, searchForm, listing, detail, player);
  panel.append(summary, body);
  root.replaceChildren(panel);
  const statusNode = summary.querySelector ? summary.querySelector('[data-hghub-role="status"]') : null;
  // Keep references usable by minimal DOM adapters that do not implement querySelector.
  const setStatus = message => {
    const node = statusNode || summary.children?.[1];
    if (node) node.textContent = message;
  };
  const stopPlayer = () => {
    clearWatchdog();
    if (cspHandler && typeof document !== 'undefined') document.removeEventListener('securitypolicyviolation', cspHandler);
    cspHandler = null;
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
    const video = activeVideo();
    if (video) { try { video.pause(); } catch {} video.removeAttribute?.('src'); video.load?.(); }
    player.replaceChildren(); player.hidden = true;
  };
  const cancel = () => {
    generation += 1;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    stopPlayer();
  };
  const request = async (op, payload = {}) => {
    const controller = new AbortController(); controllers.add(controller);
    const body = privateSpace ? { ...payload, space: 'private' } : payload;
    try { return await apiRequest('/api/hghub/' + op, { method: 'POST', body, signal: controller.signal }); }
    finally { controllers.delete(controller); }
  };
  const current = token => !disposed && token === generation;
  const clearListing = () => listing.replaceChildren();
  const showError = (error, retry, allowAddressRefresh = false) => {
    clearListing();
    const msg = safeError(error);
    listing.append(h('p', { class: 'hghub-error', role: 'alert' }, msg), h('button', { type: 'button', 'data-hghub-action': retry }, retry === 'refresh' ? '刷新来源' : '重试'));
    if (allowAddressRefresh) listing.append(h('button', { type: 'button', 'data-hghub-action': 'refresh-play' }, '刷新地址'));
    setStatus(msg);
  };
  const itemsView = (items, token) => {
    clearListing();
    const rows = Array.isArray(items) ? items : [];
    if (!rows.length) { listing.append(h('p', { class: 'hghub-empty' }, '没有找到内容。')); return; }
    for (const item of rows.slice(0, 40)) {
      if (!item || !text(item.id)) continue;
      const button = h('button', { type: 'button', class: 'hghub-item', 'data-hghub-action': 'detail', 'data-id': item.id },
        h('strong', {}, label(item.title, '未命名内容')), item.subtitle ? h('span', {}, text(item.subtitle)) : null);
      listing.append(button);
    }
  };
  const loadItems = async (op, payload = {}) => {
    cancel(); const token = generation; setStatus('正在加载…'); clearListing(); detail.hidden = true; detail.replaceChildren(); media = null; playlist = null; episode = null;
    try { const result = await request(op, { provider, ...payload }); if (!current(token)) return; itemsView(result?.items, token); setStatus(''); }
    catch (error) { if (current(token)) showError(error, 'retry'); }
  };
  const showDetail = async id => {
    cancel(); const token = generation; setStatus('正在加载详情…'); detail.hidden = true; detail.replaceChildren(); media = null; playlist = null; episode = null;
    try {
      const result = await request('detail', { provider, id }); if (!current(token)) return;
      media = result; playlist = null; episode = null; detail.replaceChildren(); detail.hidden = false;
      detail.append(h('h3', {}, label(result?.title, '内容详情')));
      if (text(result?.description)) detail.append(h('p', { class: 'hghub-description' }, result.description));
      const lists = Array.isArray(result?.playlists) ? result.playlists.slice(0, 20) : [];
      let playableCount = 0;
      for (const list of lists) {
        if (!list || !text(list.id)) continue;
        const group = h('section', { class: 'hghub-playlist' }); group.append(h('h4', {}, label(list.label, '选集')));
        if (list.capability === 'external') {
          group.append(h('p', { class: 'hghub-empty' }, '外部平台线路 · 不支持站内直连'));
          detail.append(group);
          continue;
        }
        const episodes = Array.isArray(list.episodes) ? list.episodes.slice(0, 300).filter(ep => ep && text(ep.id)) : [];
        if (!episodes.length) group.append(h('p', { class: 'hghub-empty' }, '此线路暂无剧集'));
        for (const [index, ep] of episodes.entries()) {
          playableCount += 1;
          group.append(h('button', { type: 'button', 'data-hghub-action': 'episode', 'data-list': list.id, 'data-episode': ep.id }, label(ep.label, '第 ' + (index + 1) + ' 集')));
        }
        detail.append(group);
      }
      if (!playableCount) detail.append(h('p', { class: 'hghub-empty' }, '暂无可播放剧集'));
      setStatus('');
    } catch (error) { if (current(token)) showError(error, 'retry'); }
  };
  const play = async (listId, episodeId, reason = 'play', recovered = false) => {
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
      const video = h('video', { controls: true, playsinline: true, preload: 'metadata' });
      const retry = h('button', { type: 'button', 'data-hghub-action': 'retry-play' }, '重试');
      const refresh = h('button', { type: 'button', 'data-hghub-action': 'refresh-play' }, '刷新地址');
      const playerStatus = h('p', { class: 'hghub-player-status', role: 'status' }, '正在连接直连媒体…');
      player.replaceChildren(video, playerStatus, retry, refresh); player.hidden = false;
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
          showError(new Error(stage + '加载超时，已刷新一次，请切换线路或重试。'), 'retry-play', true);
        }, 18000);
      };
      video.addEventListener('waiting', watch);
      video.addEventListener('pause', () => { if (current(token)) clearWatchdog(); });
      video.addEventListener('loadedmetadata', restoreProgress);
      video.addEventListener('playing', () => {
        if (!current(token)) return;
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
      const HlsCtor = globalThis.window?.Hls;
      const useHls = format === 'hls' && HlsCtor?.isSupported?.();
      const resourceOrigins = new Set([parsed.origin]);
      if (typeof document !== 'undefined') {
        cspHandler = event => {
          if (!current(token) || !/^(media|connect|default)-src(?:\s|$)/i.test(text(event?.violatedDirective))) return;
          try {
            const blocked = new URL(text(event?.blockedURI));
            if (!resourceOrigins.has(blocked.origin)) return;
          } catch { return; }
          cspBlocked = true; clearWatchdog(); failed = true;
          playerStatus.textContent = '内容安全策略阻止了播放器加载媒体，请检查站点媒体或连接策略。'; setStatus('播放受站点安全策略限制');
        };
        document.addEventListener('securitypolicyviolation', cspHandler);
      }
      if (useHls) {
        const instance = new HlsCtor(); hls = instance;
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
    } catch (error) { if (current(token)) { stopPlayer(); showError(error, 'retry-play', true); } }
  };
  const onClick = event => {
    const button = event.target?.closest?.('[data-hghub-action]'); if (!button || !panel.contains(button)) return;
    const action = button.getAttribute('data-hghub-action');
    if (action === 'home') void loadItems('home');
    else if (action === 'detail') void showDetail(button.getAttribute('data-id') || '');
    else if (action === 'episode') void play(button.getAttribute('data-list') || '', button.getAttribute('data-episode') || '');
    else if (action === 'retry') void loadItems('home');
    else if (action === 'retry-play') void play(playlist, episode, 'play');
    else if (action === 'refresh') void init(true);
    else if (action === 'refresh-play') void play(playlist, episode, 'refresh');
  };
  const onChange = event => {
    if (event.target === sourceSelect) { provider = sourceSelect.value; void loadSourceView(); }
    else if (event.target === categorySelect) void (categorySelect.value ? loadItems('list', { categoryId: categorySelect.value }) : loadItems('home'));
  };
  const loadSourceView = async () => {
    cancel(); const token = generation; setStatus('正在加载…'); clearListing(); categorySelect.replaceChildren(h('option', { value: '' }, '全部分类'));
    detail.hidden = true; detail.replaceChildren(); media = null; playlist = null; episode = null;
    const selectedProvider = provider;
    void request('categories', { provider: selectedProvider }).then(result => {
      if (!current(token) || provider !== selectedProvider) return;
      for (const item of (Array.isArray(result?.items) ? result.items : []).slice(0, 40)) if (item && text(item.id)) categorySelect.append(h('option', { value: item.id }, label(item.title, '未命名分类')));
    }).catch(() => { /* Categories are optional; keep the all categories option. */ });
    try {
      const homeResult = await request('home', { provider: selectedProvider });
      if (!current(token)) return;
      itemsView(homeResult?.items, token); setStatus('');
    } catch (error) { if (current(token)) showError(error, 'retry'); }
  };
  const onToggle = () => {
    if (!panel.open) { loaded = false; cancel(); setStatus(readyStatus); return; }
    if (!loaded) { loaded = true; void loadSourceView(); }
  };
  const onSubmit = event => { if (event.target !== searchForm) return; event.preventDefault(); const value = query.value.trim(); if (value.length < 1 || value.length > 80) { setStatus('请输入 1–80 个字符'); return; } void loadItems('search', { query: value }); };
  let loaded = false;
  let readyStatus = '';
  panel.addEventListener('click', onClick); panel.addEventListener('change', onChange); panel.addEventListener('toggle', onToggle); searchForm.addEventListener('submit', onSubmit);
  async function init(refresh = false) {
    cancel(); const token = generation; panel.hidden = true; setStatus('正在检查来源…');
    try {
      const result = await request('providers'); if (!current(token)) return;
      const providers = Array.isArray(result?.providers) ? result.providers.filter(p => p && text(p.id) && text(p.name)).slice(0, 40) : [];
      if (!providers.length) {
        panel.hidden = true;
        root.replaceChildren(...(privateSpace ? [h('p', {}, '暂无可用的 HGhub 隐私来源')] : []));
        return;
      }
      panel.hidden = false; sourceSelect.replaceChildren(...providers.map(p => h('option', { value: p.id }, p.name)));
      provider = providers.some(p => p.id === provider) ? provider : providers[0].id; sourceSelect.value = provider;
      readyStatus = '已加载 ' + providers.length + ' 个来源';
      setStatus(readyStatus);
      loaded = false;
      if (panel.open) { loaded = true; await loadSourceView(); }
      if (refresh && current(token)) setStatus('来源已刷新');
    } catch (error) { if (current(token)) { panel.hidden = false; showError(error, 'refresh'); } }
  }
  void init();
  return () => {
    if (disposed) return; disposed = true; cancel();
    panel.removeEventListener('click', onClick); panel.removeEventListener('change', onChange); panel.removeEventListener('toggle', onToggle); searchForm.removeEventListener('submit', onSubmit);
    root.replaceChildren();
  };
}
