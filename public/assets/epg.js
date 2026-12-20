const kind = 'epgReminder';
const local = new Map();
const east = ms => new Date(ms+28800000).toISOString();
const time = ms => east(ms).slice(11,16);
const dayKey = ms => east(ms).slice(0,10);
const el = (tag,cls,text) => {
  const node = document.createElement(tag);
  node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
function button(text,fn) {
  const b = el('button','epg-btn',text);
  b.type='button';
  b.onclick=fn;
  return b;
}
const upcoming = sync => (sync?.list(kind) || []).filter(p =>
  Number.isSafeInteger(p.start) && p.start > Date.now() &&
  p.start < Date.now()+3*86400000 && typeof p.name==='string' && typeof p.title==='string'
).sort((a,b)=>a.start-b.start);
let stop = null;
export function startReminders(sync) {
  stop?.();
  stop=null;
  if (!sync) return;
  const shown = new Set();
  const alerts = el('aside','epg-alerts');
  alerts.setAttribute('aria-live','polite');
  document.body.append(alerts);
  function check() {
    const now=Date.now();
    for (const p of sync.list(kind)) {
      if (!Number.isSafeInteger(p.start) || p.start < now-600000) {
        sync.remove(kind,p.id);
        continue;
      }
      if (document.hidden || p.start>now+60000 || p.start<now-120000 || shown.has(p.id)) continue;
      shown.add(p.id);
      const note=el('div','epg-toast');
      note.append(el('strong','',p.name+' · '+time(p.start)+' 开播'),el('span','',String(p.title)));
      if (location.pathname==='/live') note.append(button('切换频道',()=>{
        window.dispatchEvent(new CustomEvent('mytv:remote',{detail:{action:'channel',id:p.channelId}}));
        note.remove();
      }));
      note.append(button('知道了',()=>note.remove()));
      alerts.append(note);
      setTimeout(()=>note.remove(),60000);
    }
  }
  check();
  const timer=setInterval(check,15000);
  document.addEventListener('visibilitychange',check);
  stop=()=>{clearInterval(timer);document.removeEventListener('visibilitychange',check);alerts.remove()};
}

export function mountEpg(root,channel,api,sync) {
  if (!root) return ()=>{};
  root.replaceChildren();
  const name=channel?.name || channel?.title;
  if (!name) return ()=>{};
  let disposed=false, day=0, selection=0, date=dayKey(Date.now());
  const guides=new Map();
  const summary=el('div','epg-summary');
  const drawer=el('section','epg-drawer');
  const head=el('div','epg-head');
  const list=el('div','epg-list');
  const foot=el('small','epg-foot');
  const tabs=el('div','epg-tabs');
  const toggle=button('节目单 ▾',()=>{
    drawer.hidden=!drawer.hidden;
    toggle.textContent=drawer.hidden?'节目单 ▾':'收起 ▴';
    toggle.setAttribute('aria-expanded',String(!drawer.hidden));
    if (!drawer.hidden) draw(true);
  });
  toggle.setAttribute('aria-expanded','false');
  drawer.hidden=true;
  head.append(summary,toggle);
  drawer.append(tabs,list,foot);
  root.append(head,drawer);
  const isToday=p=>p.start<=Date.now() && p.end>Date.now();
  const line=(label,title)=> {
    const row = el('div','epg-label');
    const text=el('span','',title);
    text.title=title;
    row.append(el('b','',label),text);
    return row;
  };
  function updateSummary() {
    const g=guides.get(0);
    if (!g) { summary.replaceChildren(line('节目','正在查询…'));return; }
    const current=g.programmes.find(isToday);
    const next=g.programmes.find(p=>p.start>Date.now());
    summary.replaceChildren(line('正在播',current?.title || (g.error?'节目单暂时不可用':'暂无节目信息')));
    if (next) summary.append(line('接下来',time(next.start)+'  '+next.title));
  }
  const labels=['昨天','今天','明天','我的预约'];
  for (const [i,label] of labels.entries()) {
    tabs.append(button(label,()=>{
      day=i-1;
      draw(true);
      if (day!==2 && !guides.has(day)) void load(day);
    }));
  }
  function draw(recenter=false) {
    updateSummary();
    if (drawer.hidden) return;
    const scroll=list.scrollTop;
    Array.from(tabs.children).forEach((tab,i)=>tab.setAttribute('aria-pressed',String(day===i-1)));
    const guide=guides.get(day);
    const reminders=upcoming(sync);
    const saved=new Set(reminders.map(p=>p.id));
    const items=day===2?reminders:guide?.programmes;
    list.replaceChildren();
    foot.textContent=(guide?.source?guide.source+(guide.stale?' · 缓存':'')+' · '+guide.date+' · ':'')+'北京时间 · 保持页面打开，开播前约 1 分钟站内提醒';
    if (!items?.length) {
      list.append(el('p','epg-empty',day===2?'暂无预约':!guide?'正在查询…':guide.error?'节目单暂时不可用':'当天暂无节目信息'));
      if (guide?.error) list.append(button('重新查询',()=>load(day)));
      return;
    }
    let focus;
    for (const p of items) {
      const id=day===2?p.id:channel.id+':'+p.start;
      const row=el('div','epg-row'+(isToday(p)?' is-current':''));
      const when=day===2?east(p.start).slice(5,10)+' '+time(p.start):time(p.start);
      row.append(el('time','',when),el('span','',day===2?p.name+' · '+p.title:p.title));
      if (isToday(p)) row.append(el('b','','正在播'));
      else if (p.start>Date.now() && sync) {
        const subscribed=saved.has(id);
        const b=button(subscribed?'取消预约':'预约',()=>{
          if (subscribed) sync.remove(kind,id);
          else if (p.start>Date.now()) sync.put(kind,{id,channelId:channel.id,name,title:p.title,start:p.start});
          draw();
        });
        b.setAttribute('aria-label',b.textContent+' '+p.title);
        row.append(b);
      } else if (p.archive) {
        const link=el('a','epg-btn','栏目往期');
        link.target='_blank';link.rel='noopener noreferrer';link.href=p.archive;
        row.append(link);
      }
      if (!focus && p.end>Date.now()) focus=row;
      list.append(row);
    }
    list.scrollTop=recenter?(focus?focus.offsetTop:0):scroll;
  }
  async function load(d) {
    const stamp=selection;
    const key=date+':'+d+':'+name;
    const hit=local.get(key);
    try {
      const guide=hit && hit.expiry>Date.now()?hit.guide:
        await api('/api/epg?ch='+encodeURIComponent(name)+'&day='+d);
      if (disposed || stamp!==selection) return;
      if (local.size>=80) local.delete(local.keys().next().value);
      if (guide!==hit?.guide) local.set(key,{guide,expiry:Date.now()+600000});
      guides.set(d,guide);
    } catch {
      if (disposed || stamp!==selection) return;
      guides.set(d,{programmes:[],error:true});
    }
    draw(day===d);
  }
  updateSummary();
  // Rapid channel surfing should not trigger a provider request for each step.
  const start=setTimeout(()=>load(0),420);
  const timer=setInterval(()=>{
    const now=dayKey(Date.now());
    if (date!==now) {date=now;selection++;guides.clear();day=0;void load(0)}
    if (drawer.hidden || !list.contains(document.activeElement)) draw();
    else updateSummary();
  },30000);
  const unsubscribe=sync?.subscribe(kinds=>{if(kinds.has(kind))draw()});
  return ()=>{disposed=true;clearInterval(timer);clearTimeout(start);unsubscribe?.();root.replaceChildren()};
}
