// Records are isolated by account and key. Persist each edit before dispatch so a
// refresh, network failure or another tab saving a different item cannot erase it.
const bytes = obj => new TextEncoder().encode(JSON.stringify(obj)).length;
const keyOf = ({kind,id}) => kind + '/' + id;
const valid = ({kind,id,value,stamp}) =>
  typeof kind === 'string' && /^[A-Za-z][\w-]{0,31}$/.test(kind) &&
  typeof id === 'string' && id.length > 0 && id.length <= 512 && !id.includes('\0') &&
  (value === null || (value && value.id === id && bytes(value) <= 8192)) &&
  typeof stamp === 'string' && /^[01]\d{13}:[a-f0-9]{32}$/.test(stamp);

export async function openSync(api, userId, onAccountChanged) {
  if (!userId || typeof userId !== 'string') throw new Error('同步需要登录');
  const prefix = 'mytv.sync.v1.' + encodeURIComponent(userId) + '/';
  const path = '/api/sync?uid=' + encodeURIComponent(userId);
  const records = new Map(), listeners = new Set();
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
  let cursor = 0, offset = 0, latest = 0, closed = false;
  let writing, pulling, timer;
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
        if (prev.stamp === entry.stamp && !entry.dirty) prev.dirty = false;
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
  function edit(kind,id,value,legacy=false) {
    if (closed || (legacy && records.has(keyOf({kind,id})))) return false;
    const now = Date.now() + offset;
    latest = Math.max(now, Math.min(latest + 1, now + 240000));
    const stamp = (legacy ? '0' : '1') + String(latest).padStart(13,'0') + ':' + nonce;
    const entry = {kind,id,stamp,value,dirty:true};
    if (!valid(entry)) return false;
    store(structuredClone(entry));
    if (!timer) timer = setTimeout(flush,600);
    return true;
  }
  async function pull() {
    const changed = new Set();
    try {
      do {
        const result = await api(path + '&after=' + cursor,{redirectOn401:false});
        if (closed || result.uid !== userId || !Array.isArray(result.rows)) return;
        if (Number.isSafeInteger(result.now)) offset = result.now - Date.now();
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
        if (!result.more || !result.rows.length) break;
      } while (!closed);
    } catch (error) { handleFailure(error); }
    finally { notify(changed); }
  }
  function refresh() {
    if (!closed && !pulling) pulling = pull().finally(()=>{pulling = null});
    return pulling || Promise.resolve();
  }
  async function send() {
    try {
      do {
        const batch = [];
        let size = 2;
        for (const row of records.values()) {
          if (!row.dirty) continue;
          size += bytes(row) + 1;
          if (batch.length >= 40 || size > 55000) break;
          batch.push(row);
        }
        if (!batch.length) return;
        const reply = await api(path,{method:'POST',body:batch,redirectOn401:false,keepalive:true});
        if (reply.uid !== userId || reply.accepted?.length !== batch.length) return;
        let conflict = false;
        batch.forEach((entry,i)=>{
          if (records.get(keyOf(entry)) !== entry) return;
          if (!reply.accepted[i]) conflict = true;
          else store({...entry,dirty:false});
        });
        if (conflict && !closed) {
          if (pulling) await pulling;
          cursor = 0;
          await refresh();
          if (batch.some(e=>records.get(keyOf(e)) === e)) return;
        }
      } while (!closed);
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
    list: kind => closed ? [] : [...records.values()].filter(r=>r.kind===kind && r.value!==null)
      .sort((a,b)=>a.stamp<b.stamp?1:-1).map(r=>structuredClone(r.value)),
    put: (kind,value)=>edit(kind,value?.id,value),
    importLegacy: (kind,value)=>edit(kind,value?.id,value,true),
    remove: (kind,id)=>edit(kind,id,null),
    subscribe(fn) { listeners.add(fn); return ()=>listeners.delete(fn); },
    refresh, flush, close,
  };
}
