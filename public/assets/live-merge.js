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

export function mergeCatalogs(catalogs){
  const rows=new Map(),groups=new Map(),ids=new Set();
  for(const data of catalogs){
    for(const ch of data.channels){
      if(!ch?.id||ids.has(ch.id)||!Number.isInteger(ch.lineCount)||ch.lineCount<1)continue;
      ids.add(ch.id);
      const key=keyFor(ch);
      const row=rows.get(key)||{...ch,lineCount:0,variants:[],lineKinds:[]};
      if(!rows.has(key)){
        rows.set(key,row);
        const group=ch.group||'未分组';
        groups.set(group,(groups.get(group)||0)+1);
      }
      row.variants.push({...ch,sourceName:data.source.name,sourceId:data.source.id});
      row.lineCount+=ch.lineCount;
      row.lineKinds.push(...(ch.lineKinds||[]));
    }
  }
  return {source:{name:catalogs.length+' 个直播源'},channels:[...rows.values()],
    groups:Array.from(groups,([name,count])=>({name,count}))};
}

export async function loadMerged(sources,load){
  const results=new Array(sources.length);
  let cursor=0, failure;
  async function worker(){
    while(cursor<sources.length){
      const i=cursor++,src=sources[i];
      try{
        const data=await load(src.id);
        if(data?.source?.id!==src.id||!Array.isArray(data.channels))throw Error('目录不匹配');
        results[i]=data;
      }catch(e){
        if(e.status===401||e.status===403)throw e;
        failure=e;
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(4,sources.length)},worker));
  const valid=results.filter(Boolean);
  if(!valid.length)throw failure||Error('直播目录不可用');
  const merged=mergeCatalogs(valid);
  if(valid.length<sources.length)merged.source.name+='（另有 '+(sources.length-valid.length)+' 个未加载）';
  return merged;
}
