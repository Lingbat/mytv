const LIBRARY_PATH = '/api/hghub/library';
const REOPEN_PATH = '/api/hghub/reopen';
const KEY_PATTERN = /^[0-9a-f]{64}$/;

export function isHghubLibraryKey(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

export function normalizeHghubLibraryItems(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
    throw new Error('HGhub 收藏响应格式无效');
  }
  const keys = new Set();
  return payload.items.map(item => {
    if (!item || typeof item !== 'object' || !isHghubLibraryKey(item.key) ||
        typeof item.provider !== 'string' || !item.provider.trim() ||
        typeof item.title !== 'string' || !item.title.trim() ||
        typeof item.tracking !== 'boolean' || typeof item.updatedAt !== 'number' ||
        !Number.isFinite(item.updatedAt) || item.updatedAt < 0 ||
        typeof item.available !== 'boolean' || !Number.isInteger(item.episodeCount) || item.episodeCount < 0 ||
        keys.has(item.key)) {
      throw new Error('HGhub 收藏响应格式无效');
    }
    keys.add(item.key);
    return {
      key: item.key,
      provider: item.provider,
      title: item.title,
      tracking: item.tracking,
      updatedAt: item.updatedAt,
      available: item.available,
      episodeCount: item.episodeCount,
    };
  });
}

function requireKey(key) {
  if (!isHghubLibraryKey(key)) throw new TypeError('HGhub 收藏标识无效');
}

export function createHghubLibraryClient(apiRequest) {
  if (typeof apiRequest !== 'function') throw new TypeError('需要 apiRequest');
  let items = [];
  let loaded = false;
  let listTask = null;
  let writeTail = Promise.resolve();
  let revision = 0;

  const requestItems = async (body, signal) => {
    const result = await apiRequest(LIBRARY_PATH, {method: 'POST', body, ...(signal ? {signal} : {})});
    return normalizeHghubLibraryItems(result);
  };

  function list({signal} = {}) {
    if (listTask) return listTask;
    const task = (async () => {
      await writeTail;
      const startRevision = revision;
      const next = await requestItems({action: 'list'}, signal);
      if (signal?.aborted) return items;
      if (revision === startRevision) {
        items = next;
        loaded = true;
      }
      return items;
    })();
    const wrapped = task.finally(() => { if (listTask === wrapped) listTask = null; });
    listTask = wrapped;
    return wrapped;
  }

  function ensureLoaded(options) {
    return loaded ? Promise.resolve(items) : list(options);
  }

  function mutate(body) {
    const task = writeTail.then(async () => {
      const next = await requestItems(body);
      items = next;
      loaded = true;
      revision += 1;
      return items;
    });
    writeTail = task.then(() => undefined, () => undefined);
    return task;
  }

  function save(provider, id, tracking = false) {
    if (typeof provider !== 'string' || !provider.trim() || typeof id !== 'string' || !id.trim() ||
        typeof tracking !== 'boolean') throw new TypeError('HGhub 收藏内容无效');
    return mutate({action: 'save', provider, id, tracking});
  }

  function remove(key) {
    requireKey(key);
    return mutate({action: 'remove', key});
  }

  function track(key, tracking) {
    requireKey(key);
    if (typeof tracking !== 'boolean') throw new TypeError('追剧状态无效');
    return mutate({action: 'track', key, tracking});
  }

  async function reopen(key, {signal} = {}) {
    requireKey(key);
    const result = await apiRequest(REOPEN_PATH, {
      method: 'POST', body: {key}, ...(signal ? {signal} : {}),
    });
    if (!result || typeof result !== 'object' || typeof result.id !== 'string' || !result.id.trim() ||
        typeof result.provider !== 'string' || !result.provider.trim()) {
      throw new Error('HGhub 内容暂时无法打开');
    }
    return result;
  }

  return {
    get items() { return items; },
    get loaded() { return loaded; },
    list,
    ensureLoaded,
    save,
    remove,
    track,
    reopen,
  };
}

function matchingItem(client, provider, media, knownKey) {
  const key = knownKey || (isHghubLibraryKey(media?.libraryKey) ? media.libraryKey : '');
  if (key) return client.items.find(item => item.key === key && item.provider === provider) || null;
  const matches = client.items.filter(item => item.provider === provider && item.title === media?.title);
  return matches.length === 1 ? matches[0] : null;
}

export function mountHghubLibraryActions(container, {provider, media, client, h, onItems} = {}) {
  if (!container || typeof container.replaceChildren !== 'function' || typeof h !== 'function' ||
      !client || typeof provider !== 'string' || !provider.trim() ||
      typeof media?.id !== 'string' || !media.id.trim()) return () => {};

  let active = true;
  let busy = true;
  let knownKey = isHghubLibraryKey(media.libraryKey) ? media.libraryKey : '';
  let message = '正在读取收藏状态…';
  const favorite = h('button', {type: 'button', 'data-hghub-library-action': 'favorite'});
  const tracking = h('button', {type: 'button', 'data-hghub-library-action': 'tracking'});
  const status = h('span', {class: 'hg-library-status', role: 'status', 'aria-live': 'polite'});

  function draw() {
    if (!active) return;
    const saved = matchingItem(client, provider, media, knownKey);
    favorite.textContent = saved ? '取消收藏' : '☆ 收藏';
    favorite.disabled = busy;
    favorite.setAttribute('aria-pressed', String(Boolean(saved)));
    tracking.textContent = saved?.tracking ? '✓ 已追剧' : '＋ 追剧';
    tracking.disabled = busy;
    tracking.setAttribute('aria-pressed', String(Boolean(saved?.tracking)));
    status.textContent = message;
    container.replaceChildren(favorite, tracking, status);
  }

  function identifyNewItem(previousKeys, next) {
    if (isHghubLibraryKey(media.libraryKey)) return media.libraryKey;
    const added = next.filter(item => item.provider === provider && item.title === media.title && !previousKeys.has(item.key));
    if (added.length === 1) return added[0].key;
    const matches = next.filter(item => item.provider === provider && item.title === media.title);
    return matches.length === 1 ? matches[0].key : '';
  }

  async function change(action) {
    if (!active || busy) return;
    busy = true;
    message = '正在保存…';
    draw();
    try {
      const existing = matchingItem(client, provider, media, knownKey);
      const previousKeys = new Set(client.items.map(item => item.key));
      let next;
      if (action === 'favorite') {
        next = existing
          ? await client.remove(existing.key)
          : await client.save(provider, media.id, false);
        if (!existing) knownKey = identifyNewItem(previousKeys, next);
        else if (knownKey === existing.key) knownKey = '';
        message = existing ? '已取消收藏' : '已加入收藏';
      } else if (existing) {
        next = await client.track(existing.key, !existing.tracking);
        message = existing.tracking ? '已停止追剧' : '已加入追剧';
      } else {
        next = await client.save(provider, media.id, true);
        knownKey = identifyNewItem(previousKeys, next);
        message = '已收藏并加入追剧';
      }
      try { onItems?.(next); } catch { /* UI refresh must not invalidate a saved change. */ }
    } catch {
      message = '操作失败，请稍后重试。';
    } finally {
      busy = false;
      draw();
    }
  }

  const onFavorite = () => { void change('favorite'); };
  const onTracking = () => { void change('tracking'); };
  favorite.addEventListener('click', onFavorite);
  tracking.addEventListener('click', onTracking);
  draw();
  void client.ensureLoaded().then(() => {
    if (!active) return;
    busy = false;
    message = '';
    try { onItems?.(client.items); } catch { /* Ignore host refresh errors. */ }
    draw();
  }).catch(() => {
    if (!active) return;
    busy = false;
    message = '收藏状态暂不可用，仍可尝试操作。';
    draw();
  });

  return () => {
    if (!active) return;
    active = false;
    favorite.removeEventListener('click', onFavorite);
    tracking.removeEventListener('click', onTracking);
    container.replaceChildren();
  };
}
