// Records are isolated by account and key. Persist each edit before dispatch so a
// refresh, network failure or another tab saving a different item cannot erase it.
const bytes = obj => new TextEncoder().encode(JSON.stringify(obj)).length;
const keyOf = ({kind,id}) => kind + '/' + id;
const isVodKind = kind => typeof kind === 'string' && kind.toLowerCase().startsWith('vod');
// Unified film-library records that only reference general HPP plugins cannot
// contain restricted VOD data. Keep them across a public-source policy reset;
// mixed records (any VOD/source/option reference) keep the existing fail-closed
// quarantine path in sync.js.
const isHppRef = ref => Boolean(ref) && typeof ref === 'object' && !Array.isArray(ref) &&
  ref.sourceType === 'hpp' && typeof ref.sourceId === 'string' &&
  !Object.prototype.hasOwnProperty.call(ref, 'playId') &&
  !Object.prototype.hasOwnProperty.call(ref, 'options');
const isHppOnlyLibraryValue = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 2) return false;
  if (Object.prototype.hasOwnProperty.call(value, 'playId') ||
      Object.prototype.hasOwnProperty.call(value, 'sourceId') ||
      Object.prototype.hasOwnProperty.call(value, 'options')) return false;
  if (value.source !== undefined && !isHppRef(value.source)) return false;
  if (value.lastSource !== undefined && !isHppRef(value.lastSource)) return false;
  const sources = value.sources;
  return Array.isArray(sources) && sources.length > 0 && sources.every(isHppRef);
};
const valid = ({kind,id,value,stamp,quarantined}) =>
  typeof kind === 'string' && /^[A-Za-z][\w-]{0,31}$/.test(kind) &&
  typeof id === 'string' && id.length > 0 && id.length <= 512 && !id.includes('\0') &&
  (value === null || (value && value.id === id && bytes(value) <= 8192)) &&
  typeof stamp === 'string' && /^[01]\d{13}:[a-f0-9]{32}$/.test(stamp) &&
  (quarantined === undefined || typeof quarantined === 'boolean');
// A permanent server rejection means those rows can never be accepted as-is.
const isPermanentRejection = error => Boolean(error) &&
  ((error.status === 403 && error.code === 'private_sync_forbidden') || error.status === 400);

export async function openSync(api, userId, onAccountChanged) {
  if (!userId || typeof userId !== 'string') throw new Error('同步需要登录');
  const prefix = 'mytv.sync.v1.' + encodeURIComponent(userId) + '/';
  const policyKey = 'mytv.sync.policy.v1.' + encodeURIComponent(userId);
  const path = '/api/sync?uid=' + encodeURIComponent(userId);
  const records = new Map(), listeners = new Set();
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
  let cursor = 0, offset = 0, latest = 0, closed = false;
  let writing, pulling, timer, lastPolicy = null;
  try {
    const storedPolicy = localStorage.getItem(policyKey);
    if (typeof storedPolicy === 'string' && storedPolicy) lastPolicy = storedPolicy;
  } catch {}
  function savePolicy(value) {
    if (typeof value !== 'string' || !value || value === lastPolicy) return;
    lastPolicy = value;
    try { localStorage.setItem(policyKey, value); } catch {}
  }
  function handleFailure(error) {
    // A revoked session or changed cookie must not leave another account's
    // cached history on screen. Network errors keep the offline queue intact.
    if (!closed && (error?.status === 401 || error?.status === 409)) {
      const changed = onAccountChanged;
      onAccountChanged = null;
      changed?.(userId);
    }
  }
  const notify = kinds => {
    if (closed || !kinds.size) return;
    for (const cb of listeners) {
      try { cb(kinds); } catch (err) { console.error('同步视图更新失败',err); }
    }
  };
  function store(entry) {
    const key = keyOf(entry);
    records.set(key, entry);
    try {
      const old = JSON.parse(localStorage.getItem(prefix + key));
      if (!old || old.stamp <= entry.stamp || (old.stamp.startsWith('0') && !entry.dirty)) {
        localStorage.setItem(prefix + key, JSON.stringify(entry));
      }
    } catch { /* Storage may be disabled. Keep in-memory edits for upload. */ }
  }
  function restore(key, raw) {
    try {
      const entry = JSON.parse(raw);
      if (!valid(entry) || prefix + keyOf(entry) !== key) return;
      const prev = records.get(keyOf(entry));
      if (prev && prev.stamp >= entry.stamp) {
        if (prev.stamp === entry.stamp) {
          let changed = false;
          if (!entry.dirty) {
            if (prev.dirty) { prev.dirty = false; changed = true; }
            const quarantined = Boolean(entry.quarantined);
            if (Boolean(prev.quarantined) !== quarantined) {
              prev.quarantined = quarantined;
              changed = true;
            }
          } else if (typeof entry.quarantined === 'boolean' && Boolean(prev.quarantined) !== entry.quarantined) {
            prev.quarantined = entry.quarantined;
            changed = true;
          }
          if (changed) notify(new Set([prev.kind]));
        }
        return;
      }
      records.set(keyOf(entry),entry);
      latest = Math.max(latest,Number(entry.stamp.slice(1,14)));
      notify(new Set([entry.kind]));
    } catch { /* Ignore a corrupt local record. */ }
  }
  try {
    for (let i=0; i<localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) restore(key,localStorage.getItem(key));
    }
  } catch {}
  // An upgraded client may have old VOD cache but no policy fingerprint (or a
  // server response with no reset because the restricted rows were already
  // deleted elsewhere). Without a baseline fingerprint we cannot prove that
  // old cache is still authorized, so revoke it and re-pull from cursor 0.
  let hadLocalVod = false;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const kind = key.slice(prefix.length).split('/')[0];
      if (!isVodKind(kind)) continue;
      let entry = null;
      try { entry = JSON.parse(localStorage.getItem(key)); } catch {}
      if (!entry || !isHppOnlyLibraryValue(entry.value)) { hadLocalVod = true; break; }
    }
  } catch {}
  if (lastPolicy === null && hadLocalVod) {
    clearVodCache();
    cursor = 0;
  }
  /**
   * Revoke cached VOD records after the server reports filtered rows or a
   * changed public-source policy. Clean rows are dropped from memory/storage;
   * pending dirty edits are quarantined: kept out of list()/UI so restricted
   * title/poster data is never shown, but still retried until the server
   * accepts or permanently rejects them. Live records are never touched.
   */
  function clearVodCache() {
    const cleared = new Set();
    for (const [key, entry] of [...records]) {
      if (!isVodKind(entry.kind)) continue;
      if (isHppOnlyLibraryValue(entry.value)) continue;
      if (entry.dirty) {
        if (!entry.quarantined) {
          const isolated = {...entry, quarantined: true};
          records.set(key, isolated);
          try { localStorage.setItem(prefix + key, JSON.stringify(isolated)); } catch {}
          cleared.add(entry.kind);
        }
        continue;
      }
      records.delete(key);
      try { localStorage.removeItem(prefix + key); } catch {}
      cleared.add(entry.kind);
    }
    try {
      const orphaned = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const suffix = key.slice(prefix.length);
        const kind = suffix.split('/')[0];
        if (!isVodKind(kind) || records.has(suffix)) continue;
        let raw = null;
        try { raw = JSON.parse(localStorage.getItem(key)); } catch {}
        if (!raw || !isHppOnlyLibraryValue(raw.value)) orphaned.push(key);
      }
      for (const key of orphaned) localStorage.removeItem(key);
    } catch {}
    return cleared;
  }
  function discard(entry) {
    const key = keyOf(entry);
    if (records.get(key) !== entry) return false;
    records.delete(key);
    try { localStorage.removeItem(prefix + key); } catch {}
    notify(new Set([entry.kind]));
    return true;
  }
  function edit(kind,id,value,legacy=false) {
    if (closed || (legacy && records.has(keyOf({kind,id})))) return false;
    const now = Date.now() + offset;
    latest = Math.max(now, Math.min(latest + 1, now + 240000));
    const stamp = (legacy ? '0' : '1') + String(latest).padStart(13,'0') + ':' + nonce;
    const entry = {kind,id,stamp,value,dirty:true};
    if (records.get(keyOf({kind,id}))?.quarantined) entry.quarantined = true;
    if (!valid(entry)) return false;
    store(structuredClone(entry));
    if (!timer) timer = setTimeout(flush,600);
    return true;
  }
  async function pull() {
    const changed = new Set();
    let resyncing = false;
    try {
      while (!closed) {
        const requestedAfter = cursor;
        const result = await api(path + '&after=' + requestedAfter,{redirectOn401:false});
        if (closed || result.uid !== userId || !Array.isArray(result.rows)) return;
        if (Number.isSafeInteger(result.now)) offset = result.now - Date.now();
        const policy = typeof result.policy === 'string' && result.policy ? result.policy : null;
        const policyChanged = policy !== null && lastPolicy !== null && lastPolicy !== policy;
        if ((result.reset === true || policyChanged) && !resyncing) {
          const cleared = clearVodCache();
          for (const kind of cleared) changed.add(kind);
          notify(cleared);
          cursor = 0;
          resyncing = true;
          if (policy !== null) savePolicy(policy);
          // A tail response after a policy change is discarded: re-pull the
          // complete visible snapshot from cursor 0. A response that already
          // started at 0 is the fresh snapshot and can be applied directly.
          if (requestedAfter !== 0) continue;
        } else if (policy !== null) {
          savePolicy(policy);
        }
        for (const {rev,kind,id,stamp,value} of result.rows) {
          if (!Number.isSafeInteger(rev) || rev <= cursor) continue;
          cursor = rev;
          const row = {kind,id,stamp,value};
          if (!valid(row)) continue;
          latest = Math.max(latest,Number(stamp.slice(1,14)));
          const prev = records.get(keyOf(row));
          if (prev?.stamp === stamp && !prev.dirty) continue;
          if (prev && prev.stamp > stamp && !prev.stamp.startsWith('0')) continue;
          store(row);
          changed.add(kind);
        }
        // `cursor` from the server covers hidden rows that were scanned after
        // the last visible row, preventing the same reset on every refresh.
        if (Number.isSafeInteger(result.cursor) && result.cursor > cursor) cursor = result.cursor;
        if (!result.more || !result.rows.length) break;
      }
    } catch (error) { handleFailure(error); }
    finally { notify(changed); }
  }
  function refresh() {
    if (!closed && !pulling) pulling = pull().finally(()=>{pulling = null});
    return pulling || Promise.resolve();
  }
  async function discardPoison(batch) {
    if (batch.length === 1) { discard(batch[0]); return; }
    // Isolate the permanently rejected rows without dropping valid peer edits
    // in the same batch. Both restricted and unknown ids fail with the same
    // 403, so this retry cannot distinguish them.
    for (const entry of batch) {
      if (records.get(keyOf(entry)) !== entry) continue;
      try {
        const reply = await api(path,{method:'POST',body:[entry],redirectOn401:false,keepalive:true});
        if (reply.uid !== userId || reply.accepted?.length !== 1) continue;
        if (reply.accepted[0]) store({...entry,dirty:false,quarantined:false});
        else discard(entry);
      } catch (error) {
        if (isPermanentRejection(error)) discard(entry);
        else throw error;
      }
    }
  }
  async function send() {
    try {
      while (!closed) {
        const batch = [];
        let size = 2;
        for (const row of records.values()) {
          if (!row.dirty) continue;
          size += bytes(row) + 1;
          if (batch.length >= 40 || size > 55000) break;
          batch.push(row);
        }
        if (!batch.length) return;
        let reply;
        try {
          reply = await api(path,{method:'POST',body:batch,redirectOn401:false,keepalive:true});
        } catch (error) {
          if (isPermanentRejection(error)) {
            await discardPoison(batch);
            continue;
          }
          throw error;
        }
        if (reply.uid !== userId || reply.accepted?.length !== batch.length) return;
        let conflict = false;
        batch.forEach((entry,i)=>{
          if (records.get(keyOf(entry)) !== entry) return;
          if (!reply.accepted[i]) conflict = true;
          else store({...entry,dirty:false,quarantined:false});
        });
        if (conflict && !closed) {
          if (pulling) await pulling;
          cursor = 0;
          await refresh();
          if (batch.some(e=>records.get(keyOf(e)) === e)) return;
        }
      }
    } catch (error) { handleFailure(error); }
  }
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!writing && !closed && [...records.values()].some(e=>e.dirty)) writing = send().finally(()=>{writing = null});
    return writing || Promise.resolve();
  }
  function resume() { void refresh(); void flush(); }
  function tick() { if (!document.hidden) resume(); }
  function visibility() { if (document.hidden) void flush(); else resume(); }
  function storage(e) { if (e.key?.startsWith(prefix) && e.newValue) restore(e.key,e.newValue); }
  const events = [['storage',storage],['pagehide',flush],['online',resume],['focus',resume]];
  events.forEach(([name,fn])=>window.addEventListener(name,fn));
  document.addEventListener('visibilitychange',visibility);
  const poll = setInterval(tick,60000);
  function close() {
    if (closed) return;
    void flush();
    closed = true;
    listeners.clear();
    clearInterval(poll);
    events.forEach(([name,fn])=>window.removeEventListener(name,fn));
    document.removeEventListener('visibilitychange',visibility);
  }
  // A slow cloud request must not keep the TV home screen blank.
  await Promise.race([refresh(),new Promise(resolve=>setTimeout(resolve,1700))]);
  void flush();
  return {
    list: kind => closed ? [] : [...records.values()]
      .filter(r=>r.kind===kind && r.value!==null && !r.quarantined)
      .sort((a,b)=>a.stamp<b.stamp?1:-1).map(r=>structuredClone(r.value)),
    put: (kind,value)=>edit(kind,value?.id,value),
    importLegacy: (kind,value)=>edit(kind,value?.id,value,true),
    remove: (kind,id)=>edit(kind,id,null),
    subscribe(fn) { listeners.add(fn); return ()=>listeners.delete(fn); },
    refresh, flush, close,
  };
}
