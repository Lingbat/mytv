import {startAggregate,resetAggregateHealth,groupSuccessfulResults} from './aggregate-engine.js';
import {selectAggregateSources} from './aggregate-settings.js';

const labels={queued:'排队',running:'搜索中',success:'已完成',error:'失败',timeout:'超时',cancelled:'已停止'};
const failed = row=>['timeout','error','cancelled'].includes(row.status);
const identity = entry=>JSON.stringify([entry.source.id,entry.item.id]);
const sourceKey = s=>JSON.stringify([s.id,s.pluginId,s.version,s.apiHost,s.mediaHost]);

// One instance per mounted account. No keywords or results in browser storage.
export function createAggregateView({uid,h,api,poster,open,advance}) {
  let controller=null;
  const cache=new Map();
  function stop(clear=false){
    controller?.abort();
    controller=null;
    if(clear){cache.clear();resetAggregateHealth();}
  }
  const button=(label,click,cls='')=>h('button',{type:'button',class:cls,on:{click}},label);
  async function show(root,{query,page,mode,restore=false,retryIds=null}){
    stop();
    controller=new AbortController();
    const local=controller;
    const {signal}=local;
    const key=JSON.stringify([mode,query,page]);
    const previous=cache.get(key);
    const restart=()=>show(root,{query,page,mode});
    const message=h('p',{class:'vnote',role:'status'},'正在核对可用来源…');
    const stopButton=button('停止搜索',()=>local.abort());
    root.replaceChildren(message,stopButton);
    let directory;
    const deadline=setTimeout(()=>local.abort(),10000);
    try{
      directory=await api('/api/v1/sources',{signal});
      if(directory?.version!==1||!Array.isArray(directory.sources))throw Error();
    }catch{
      if(controller?.signal===signal)root.replaceChildren(h('p',{class:'vnote'},signal.aborted?'搜索已停止':'暂时无法读取来源'),button('重新搜索',restart));
      return;
    }finally{clearTimeout(deadline);}
    if(signal.aborted)return;
    const sources=selectAggregateSources(uid,directory.sources.filter(s=>s?.capabilities?.search===true),mode);
    if(signal.aborted)return;
    if(!sources.length){
      root.replaceChildren(h('p',{class:'vnote'},'当前范围没有可搜索的来源，请打开「管理搜索范围」选择来源。'));
      return;
    }
    const signature=JSON.stringify(sources.map(sourceKey).sort());
    const reuse=previous?.signature===signature;
    if((restore||retryIds)&&!reuse){
      root.replaceChildren(h('p',{class:'vnote'},'来源范围已变化或结果已过期。'),button('重新搜索',restart));
      return;
    }
    const state=reuse&&(restore||retryIds)?previous:{signature,rows:new Map(),order:[]};
    cache.set(key,state);
    if(cache.size>6)cache.delete(cache.keys().next().value);
    const progress=h('progress',{max:sources.length,value:0,'aria-label':'来源搜索进度'});
    const grid=h('div',{class:'vgrid aggregate-grid'});
    const toolbar=h('div',{class:'aggregate-toolbar'},message,stopButton);
    const log=h('div',{class:'aggregate-log'});
    const details=h('details',{class:'aggregate-status'},h('summary',{},'各来源状态'),log);
    const pager=h('div',{class:'vpager'});
    const filters=h('div',{class:'vfilters vactions'});
    const retry=button('重试未完成来源',()=>{
      const ids=[...state.rows.values()].filter(failed).map(r=>r.source.id);
      if(ids.length)void show(root,{query,page,mode,retryIds:ids});
    });
    toolbar.append(retry);
    root.replaceChildren(h('h2',{},'“'+query+'” 的搜索结果'),toolbar,progress,details,filters,grid,pager);
    const cards=new Map();
    const byIdentity=new Map();
    const selected={...state.filters};
    function applyFilters(){
      state.filters={...selected};
      for(const [node,group] of cards)node.hidden=!group.items.some(({item,source})=>
        Object.entries(selected).every(([k,v])=>!v||String(k==='source'?source.name:item[k])===v));
    }
    function paint(done,liveGroups){
      const rows=[...state.rows.values()];
      const successful=rows.filter(r=>r.status==='success');
      const groups=liveGroups||groupSuccessfulResults(successful);
      const finished=rows.filter(r=>!['running','queued'].includes(r.status)).length;
      const incomplete=rows.filter(failed).length;
      const count=successful.length?' · '+groups.length+' 个候选':'';
      message.textContent=finished+' / '+sources.length+' 个来源'+count+(incomplete?' · '+incomplete+' 个未完成':'')+
        (done&&!successful.length?' · 尚未取得有效结果':'');
      progress.value=finished;
      stopButton.hidden=done;
      retry.hidden=!done||!incomplete;
      log.replaceChildren(...rows.map(r=>h('span',{},r.source.name+' · '+labels[r.status]+
        (r.status==='success'?' · '+r.items.length+' 条':'')+(r.latencyMs?' · '+r.latencyMs+' ms':''))));
      const byItem=new Map();
      for(const g of groups)for(const e of g.items)byItem.set(identity(e),g);
      const ordered=new Set(state.order.map(id=>byItem.get(id)).filter(Boolean));
      for(const g of groups)ordered.add(g);
      // Reuse the first visible artwork and DOM button as slower sources
      // arrive. Rebuilding the grid would lose focus and interrupt taps.
      const existing=new Set(state.order);
      state.order=[];
      cards.clear();
      for(const group of ordered){
        const first=group.items.find(entry=>existing.has(identity(entry)))||group.items[0];
        const key=identity(first);
        state.order.push(key);
        const item=first.item;
        let row=byIdentity.get(key);
        if(!row){
          const cover=poster(item);
          const badge=h('small',{});
          cover.append(badge);
          const hint=h('span',{class:'vhint'});
          const card=button([cover,h('strong',{},item.name),hint],()=>{
            const live=cards.get(card);
            if(!live)return;
            open(live.items);
          },'vcard');
          card.dataset.vodKey='agg-'+key;
          row={card,badge,hint};
          byIdentity.set(key,row);
          grid.append(card);
        }
        const multiple=group.items.length>1;
        const hasPlugin=group.items.some(entry=>entry.source.kind==='hpp');
        const pluginOnly=hasPlugin&&group.items.every(entry=>entry.source.kind==='hpp');
        row.badge.hidden=!multiple;
        row.badge.textContent=group.items.length+(pluginOnly?' 个插件':hasPlugin?' 个来源/插件':' 个来源');
        row.hint.textContent=[item.year,item.type,multiple?'查看详情':first.source.name].filter(Boolean).join(' · ');
        cards.set(row.card,group);
      }
      for(const [key,row] of byIdentity){
        if(!cards.has(row.card)){row.card.remove();byIdentity.delete(key);}
      }
      if(done){
        filters.replaceChildren();
        for(const [k,label] of [['year','年份'],['type','类型'],['area','地区'],['source','来源']]){
          const values=new Set(groups.flatMap(g=>g.items.map(({item,source})=>k==='source'?source.name:item[k])).filter(Boolean));
          if(values.size<2){delete selected[k];continue;}
          if(!values.has(selected[k]))delete selected[k];
          const select=h('select',{'aria-label':'全部'+label},h('option',{value:''},'全部'+label),
            ...[...values].sort().map(v=>h('option',{value:v,selected:selected[k]===v},v)));
          select.addEventListener('change',()=>{selected[k]=select.value;applyFilters()});
          filters.append(select);
        }
        pager.replaceChildren();
        if(page>1)pager.append(button('上一页',()=>advance(page-1)));
        if(page>1||rows.some(r=>r.more))pager.append(h('span',{},'第 '+page+' 页'));
        if(page<200&&rows.some(r=>r.more))pager.append(button('下一页',()=>advance(page+1)));
      }
      applyFilters();
    }
    if(restore){
      for(const row of state.rows.values())if(['queued','running'].includes(row.status))row.status='cancelled';
      paint(true);
      return;
    }
    const batch=sources.filter(s=>!retryIds||retryIds.includes(s.id));
    async function search(source,params){
      const allowed=()=>!params.signal.aborted&&selectAggregateSources(uid,[source],mode).length===1;
      if(!allowed())throw Error('来源授权已变化');
      if(source.kind==='hpp'){
        const {searchHppSource}=await import('./hpp-center.js');
        if(!allowed())throw Error('来源授权已变化');
        const data=await searchHppSource(source,{...params,apiRequest:api,allowed,uid});
        const list=data.list.filter(item=>typeof item.id==='string'&&item.id.trim());
        if(data.list.length&&!list.length)throw Error('没有可打开的条目');
        return {...data,list};
      }
      const url='/api/v1/sources/'+encodeURIComponent(source.id)+'/search?'+new URLSearchParams({q:query,page,compact:"1"});
      const data=await api(url,{signal:params.signal});
      if(!Array.isArray(data?.list)||data.partial||data.list.some(v=>!v?.id||!v?.name))throw Error('来源未返回完整结果');
      return data;
    }
    let lastCount=-1;
    const run=startAggregate({query,page,sources:batch,search,signal,onUpdate:snapshot=>{
      if(controller?.signal!==signal)return;
      if(lastCount===snapshot.finished&&!snapshot.done)return;
      lastCount=snapshot.finished;
      for(const r of snapshot.results)state.rows.set(r.source.id,{...r,items:[]});
      for(const g of snapshot.groups)for(const e of g.items)state.rows.get(e.source.id).items.push(e.item);
      paint(snapshot.done,retryIds?null:snapshot.groups);
    }});

    await run.done;
  }
  return {show,stop};
}
