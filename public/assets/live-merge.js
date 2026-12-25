// Preserve real channel IDs and source-local line indices. A merged row is
// only a UI grouping, never a playback grant or a persisted synthetic ID.
const names=['','综合','财经','综艺','国际中文','体育','电影','国防军事','电视剧','纪录','科教','戏曲','社会与法','新闻','少儿','音乐','奥林匹克','农业农村'];
function keyFor(ch){
  const title=String(ch.title||ch.name||'').normalize('NFKC').trim().toUpperCase();
  const compact=title.replace(/[\s_·-]/g,'');
  const m=/^CCTV(1[0-7]|[1-9])(.*)$/.exec(compact);
  if(m && ['',names[+m[1]]].includes(m[2]))return 'cctv:'+m[1];
  if(/^CCTV5\+(体育赛事)?$/.test(compact))return 'cctv:5+';
  if(/^[\u4e00-\u9fff]{2,6}卫视$/.test(compact))return 'sat:'+compact;
  return title ? JSON.stringify([ch.group,title]) : 'id:'+ch.id;
}
function exactLineKeys(ch){
  if(!Array.isArray(ch.lineKeys)||ch.lineKeys.length!==ch.lineCount)return null;
  for(let i=0;i<ch.lineCount;i++){
    if(typeof ch.lineKeys[i]!=='string')return null;
  }
  return ch.lineKeys.slice();
}
function errorMessage(error){
  let raw='';
  if(typeof error==='string')raw=error;
  else if(error&&typeof error.message==='string')raw=error.message;
  else if(error)raw=String(error);
  return raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi,'[地址已隐藏]')
    .replace(/(["']?[a-z0-9_-]*(?:authorization|cookie|token|password|secret|api[_-]?key)[a-z0-9_-]*["']?)\s*[:=]\s*["']?[^\s"',;&}]+/gi,'[敏感信息已隐藏]')
    .replace(/[\u0000-\u001f\u007f]/g,' ')
    .trim()
    .slice(0,240)||'未知错误';
}

export function mergeCatalogs(catalogs){
  const list=Array.isArray(catalogs)?catalogs:[];
  const entries=[],ids=new Set(),explicitKeys=new Set();
  for(const data of list){
    const channels=Array.isArray(data?.channels)?data.channels:[];
    for(const ch of channels){
      if(!ch?.id||ids.has(ch.id)||!Number.isInteger(ch.lineCount)||ch.lineCount<1)continue;
      ids.add(ch.id);
      const supplied=exactLineKeys(ch);
      if(supplied)for(const lineKey of supplied)explicitKeys.add(lineKey);
      entries.push({data,ch,supplied});
    }
  }
  const rows=new Map(),groups=new Map(),rowKeys=new Map(),reservedKeys=new Set(explicitKeys);
  for(const {data,ch,supplied} of entries){
    const key=keyFor(ch);
    let row=rows.get(key);
    if(!row){
      row={...ch,rawLineCount:0,lineCount:0,uniqueLineCount:0,duplicateLineCount:0,variants:[],lineKinds:[]};
      rows.set(key,row);
      rowKeys.set(key,new Set());
      const group=ch.group||'未分组';
      groups.set(group,(groups.get(group)||0)+1);
    }
    const source=data?.source||{};
    let lineKeys=supplied;
    if(!lineKeys){
      lineKeys=[];
      for(let i=0;i<ch.lineCount;i++){
        const base=JSON.stringify(['fallback',source.id??'',ch.id,i]);
        let candidate=base,suffix=0;
        while(reservedKeys.has(candidate))candidate=base+'#'+(++suffix);
        reservedKeys.add(candidate);
        lineKeys.push(candidate);
      }
    }
    row.variants.push({...ch,sourceName:source.name,sourceId:source.id,lineCount:ch.lineCount,lineKeys});
    row.rawLineCount+=ch.lineCount;
    const keys=rowKeys.get(key);
    for(const lineKey of lineKeys)keys.add(lineKey);
    if(Array.isArray(ch.lineKinds))row.lineKinds.push(...ch.lineKinds);
  }
  let rawLineCount=0;
  const allLineKeys=new Set();
  for(const [key,row] of rows){
    const keys=rowKeys.get(key);
    row.uniqueLineCount=keys.size;
    row.lineCount=keys.size;
    row.duplicateLineCount=row.rawLineCount-keys.size;
    row.lineKeys=[...keys];
    rawLineCount+=row.rawLineCount;
    for(const lineKey of keys)allLineKeys.add(lineKey);
  }
  const uniqueLineCount=allLineKeys.size;
  const duplicateLineCount=rawLineCount-uniqueLineCount;
  const sourceCount=new Set(list.map(data=>data?.source?.id??data)).size;
  return {source:{name:sourceCount+' 个直播源'},channels:[...rows.values()],
    groups:Array.from(groups,([name,count])=>({name,count})),
    rawLineCount,uniqueLineCount,duplicateLineCount};
}

export async function loadMerged(sources,load,options={}){
  const list=Array.isArray(sources)?sources:[];
  const results=new Array(list.length),errors=new Array(list.length),stale=new Array(list.length).fill(false);
  let cursor=0,fatal;
  async function worker(){
    while(!fatal&&cursor<list.length){
      const i=cursor++,src=list[i];
      try{
        const data=await load(src.id);
        if(data?.source?.id!==src.id||!Array.isArray(data.channels))throw Error('目录不匹配');
        results[i]=data;
      }catch(e){
        if(e?.status===401||e?.status===403){fatal=e;throw e;}
        errors[i]=e;
        if(typeof options?.fallback==='function'){
          try{
            const cached=await options.fallback(src.id);
            if(cached?.source?.id===src.id&&Array.isArray(cached.channels)){
              results[i]=cached;
              stale[i]=true;
            }
          }catch{ /* fallback is best effort */ }
        }
      }
    }
  }
  if(list.length)await Promise.all(Array.from({length:Math.min(4,list.length)},worker));
  const valid=results.filter(Boolean);
  if(!valid.length)throw errors.find(Boolean)||fatal||Error('直播目录不可用');
  const merged=mergeCatalogs(valid);
  const loadedSources=[],failedSources=[];
  for(let i=0;i<list.length;i++){
    const src=list[i],data=results[i];
    if(data&&!stale[i]){
      const channelCount=data.source&&Number.isInteger(data.source.channelCount)&&data.source.channelCount>=0
        ? data.source.channelCount : data.channels.length;
      loadedSources.push({id:src.id,name:src.name||data.source?.name||src.id,channelCount});
    }else{
      const failure={id:src.id,name:src.name||data?.source?.name||src.id,error:errorMessage(errors[i])};
      if(stale[i])failure.stale=true;
      failedSources.push(failure);
    }
  }
  const unloadedSourceCount=failedSources.length;
  if(unloadedSourceCount>0)merged.source.name+='（另有 '+unloadedSourceCount+' 个未加载）';
  return {...merged,loadedSources,failedSources,unloadedSourceCount};
}
