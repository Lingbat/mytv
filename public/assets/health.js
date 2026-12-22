import { getPlaybackBaseline, resetPlaybackBaseline } from './playback-baseline.js';

let api;
export function initHealth(request) { api=request; }
export function recordHealth(kind,key,ok,ms) {
  if(api && key) void api('/api/health',{method:'POST',body:{kind,key,ok,ms:Number(ms)||0},redirectOn401:false}).catch(()=>{});
}
export function renderHealth(panel,h){
  const box=h('section',{class:'panel',style:'padding:20px;min-width:0'});
  panel.replaceChildren(box);
  const button=(label,fn)=>h('button',{class:'btn btn-secondary',type:'button',on:{click:fn}},label);
  const info=t=>h('p',{style:'opacity:.78;font-size:14px'},t);
  async function load(change){
    box.replaceChildren(info('正在读取线路统计…'));
    try{
      const data=await api('/api/admin/health',change?{method:'PATCH',body:change}:{});
      box.replaceChildren(h('h2',{},'点播接口'),info('关闭后将停止使用此接口搜索和发起新的播放。至少保留一个接口。'));
      for(const p of data.providers){
        box.append(h('div',{style:'display:flex;align-items:center;gap:12px;margin:10px 0'},
          h('strong',{style:'flex:1'},p.label),p.enabled?'已启用':'已关闭',
          button(p.enabled?'停用':'启用',()=>load({key:p.key,enabled:!p.enabled}))));
      }
      const rows=h('div',{}),search=h('input',{type:'search',placeholder:'筛选频道或接口','aria-label':'筛选频道或接口',style:'max-width:100%'});
      box.append(h('h2',{},'线路健康'),info('按实际播放结果累计，显示最近使用的 500 条线路。首帧耗时只统计成功播放，不记录观看账号或影片。'),search,button('刷新',()=>load()),rows);
      const local=h('section',{style:'border-top:1px solid #8884;margin-top:20px;padding-top:12px'});
      box.append(local);
      const metric=(label,value)=>h('span',{style:'margin-right:16px'},label+'：'+value);
      const showLocal=()=>{
        const snapshot=getPlaybackBaseline();
        const ms=value=>value===null?'—':(value/1000).toFixed(2)+' 秒';
        const summary=(label,s)=>h('div',{style:'margin:8px 0'},h('strong',{},label),h('div',{},
          metric('样本量',s.startup.successes+' 次成功 / '+s.startup.attempts+' 次尝试'),
          metric('起播 P50',ms(s.startup.p50Ms)),metric('起播 P95',ms(s.startup.p95Ms)),
          metric('卡顿',s.stalls.count+' 次，恢复 '+s.stalls.recovered+' 次'),
          metric('故障恢复',s.recoveries.failures+' 次')));
        local.replaceChildren(h('h2',{},'本页播放统计'),info('仅当前页面会话内存；仅统计普通已启用来源的播放观察，刷新或离开页面后清空。'),summary('全部',snapshot),...['vod','hpp','live'].map(k=>summary(k.toUpperCase(),snapshot.byKind[k])),button('重置本页统计',()=>{resetPlaybackBaseline();showLocal()}));
      };
      showLocal();
      const draw=()=>{
        const entries=data.stats.filter(s=>s.name.toLowerCase().includes(search.value.toLowerCase().trim()));
        rows.replaceChildren();
        if(!entries.length)rows.append(info('暂无匹配的播放数据'));
        for(const s of entries)rows.append(h('div',{style:'border-bottom:1px solid #8884;padding:12px 0'},
          h('strong',{},s.kind==='live'?s.name+' · 线路 '+(s.idx+1):'点播 · '+s.name),
          info('成功率 '+Math.round(s.wins/s.attempts*100)+'%（'+s.wins+'/'+s.attempts+'） · 平均首帧 '+(s.wins?(s.total_ms/s.wins/1000).toFixed(1)+' 秒':'—')+' · '+new Date(s.seen).toLocaleString('zh-CN'))));
      };
      search.oninput=draw;draw();
    }catch(e){box.replaceChildren(info(e.message),button('重新读取',()=>load()))}
  }
  void load();
}
