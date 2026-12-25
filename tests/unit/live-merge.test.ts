import {it,expect} from 'vitest';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const {mergeCatalogs,loadMerged}=await import(pathToFileURL(resolve('public/assets/live-merge.js')).href);

function channel(
  id:string,
  title:string,
  lineCount:number,
  lineKeys?:string[],
  group='g',
  lineKinds?:string[],
){
  const item:any={
    id,group,name:title,title,logo:'',lineCount,
    lineKinds:lineKinds||Array.from({length:lineCount},()=> 'hls'),
  };
  if(lineKeys!==undefined)item.lineKeys=lineKeys;
  return item;
}

function catalog(id:string, channels:any[], name=id){
  return {source:{id,name,channelCount:channels.length},channels,groups:[]};
}

function titleCatalog(id:string, names:string[]){
  return catalog(id,names.map((title,i)=>channel(id+i,title,i+1,undefined,id)));
}

it('keeps physical identifiers, distinct local stations and CCTV sports variants',()=>{
  const a=titleCatalog('a',['CCTV-1 综合','CCTV5','CCTV5+','新闻','CCTV4欧洲']);
  const b=titleCatalog('b',['CCTV1','CCTV-5 体育','CCTV-5+ 体育赛事','新闻','CCTV4']);
  const merged=mergeCatalogs([a,b,a]);
  expect(merged.channels.map((x:any)=>x.lineCount)).toEqual([2,4,6,4,5,4,5]);
  expect(merged.channels.map((x:any)=>x.rawLineCount)).toEqual([2,4,6,4,5,4,5]);
  expect(merged.channels.map((x:any)=>x.uniqueLineCount)).toEqual([2,4,6,4,5,4,5]);
  expect(merged.channels.map((x:any)=>x.duplicateLineCount)).toEqual([0,0,0,0,0,0,0]);
  expect(merged.channels[0].id).toBe('a0');
  expect(merged.channels[0].variants.map((v:any)=>v.id)).toEqual(['a0','b0']);
  expect(merged.channels[0].variants.map((v:any)=>v.lineKeys.length)).toEqual([1,1]);
  expect(merged.groups).toEqual([{name:'a',count:5},{name:'b',count:2}]);
  expect(merged.source.name).toBe('2 个直播源');
});

it('deduplicates cross-source lineKeys while preserving original variant indices',()=>{
  const a=catalog('a',[channel('a0','新闻',3,['shared','a-1','same-tail'],'news',['hls','progressive','hls'])]);
  const b=catalog('b',[channel('b0','新闻',3,['shared','b-1','same-tail'],'news',['hls','hls','progressive'])]);
  const merged=mergeCatalogs([a,b]);
  expect(merged.channels).toHaveLength(1);
  const row=merged.channels[0];
  expect(row.id).toBe('a0');
  expect(row.rawLineCount).toBe(6);
  expect(row.lineCount).toBe(4);
  expect(row.uniqueLineCount).toBe(4);
  expect(row.duplicateLineCount).toBe(2);
  expect(row.lineKinds).toEqual(['hls','progressive','hls','hls','hls','progressive']);
  expect(row.variants.map((v:any)=>v.id)).toEqual(['a0','b0']);
  expect(row.variants.map((v:any)=>v.lineCount)).toEqual([3,3]);
  expect(row.variants[0].lineKeys).toEqual(['shared','a-1','same-tail']);
  expect(row.variants[1].lineKeys).toEqual(['shared','b-1','same-tail']);
  expect(merged.rawLineCount).toBe(6);
  expect(merged.uniqueLineCount).toBe(4);
  expect(merged.duplicateLineCount).toBe(2);
});

it('reports per-channel raw, unique and duplicate line counts',()=>{
  const a=catalog('a',[
    channel('a0','新闻',2,['u1','u2']),
    channel('a1','财经',2,['f1','f2']),
  ]);
  const b=catalog('b',[
    channel('b0','新闻',2,['u2','u3']),
    channel('b1','财经',1,['f2']),
  ]);
  const merged=mergeCatalogs([a,b]);
  expect(merged.channels.map((x:any)=>[
    x.rawLineCount,x.lineCount,x.uniqueLineCount,x.duplicateLineCount,
  ])).toEqual([[4,3,3,1],[3,2,2,1]]);
  expect({
    rawLineCount:merged.rawLineCount,
    uniqueLineCount:merged.uniqueLineCount,
    duplicateLineCount:merged.duplicateLineCount,
  }).toEqual({rawLineCount:7,uniqueLineCount:5,duplicateLineCount:2});
});

it('counts cross-channel lineKeys once in top-level unique totals',()=>{
  const a=catalog('a',[
    channel('a0','新闻',2,['shared','news-only']),
    channel('a1','财经',1,['shared']),
  ]);
  const b=catalog('b',[
    channel('b0','新闻',1,['shared']),
    channel('b1','财经',2,['shared','finance-only']),
  ]);
  const merged=mergeCatalogs([a,b]);
  expect(merged.channels.map((x:any)=>[
    x.rawLineCount,x.lineCount,x.uniqueLineCount,x.duplicateLineCount,
  ])).toEqual([[3,2,2,1],[3,2,2,1]]);
  expect(merged.rawLineCount).toBe(6);
  expect(merged.uniqueLineCount).toBe(3);
  expect(merged.duplicateLineCount).toBe(3);
});

it('returns globally deduplicated line totals from loadMerged',async()=>{
  const dataA=catalog('a',[
    channel('a0','新闻',2,['shared','news-only']),
    channel('a1','财经',1,['shared']),
  ]);
  const dataB=catalog('b',[
    channel('b0','新闻',1,['shared']),
    channel('b1','财经',2,['shared','finance-only']),
  ]);
  const merged=await loadMerged([
    {id:'a',name:'甲源'},
    {id:'b',name:'乙源'},
  ],async(id:string)=>id==='a'?dataA:dataB);
  expect(merged.channels.map((row:any)=>row.lineCount)).toEqual([2,2]);
  expect(merged.rawLineCount).toBe(6);
  expect(merged.uniqueLineCount).toBe(3);
  expect(merged.duplicateLineCount).toBe(3);
  expect(merged.failedSources).toEqual([]);
  expect(merged.unloadedSourceCount).toBe(0);
});

it('keeps catalogs without lineKeys additive with non-conflicting fallback keys',()=>{
  const a=catalog('a',[channel('a0','新闻',2)]);
  const b=catalog('b',[channel('b0','新闻',1)]);
  const merged=mergeCatalogs([a,b]);
  const row=merged.channels[0];
  expect(row.rawLineCount).toBe(3);
  expect(row.lineCount).toBe(3);
  expect(row.uniqueLineCount).toBe(3);
  expect(row.duplicateLineCount).toBe(0);
  expect(row.variants.map((v:any)=>v.lineCount)).toEqual([2,1]);
  const keys=[...row.variants[0].lineKeys,...row.variants[1].lineKeys];
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(3);
  expect(keys.every((key:string)=>typeof key==='string'&&key.length>0)).toBe(true);
});

it('uses fallback keys when supplied lineKeys do not match lineCount',()=>{
  const a=catalog('a',[channel('a0','新闻',2,['only-one'])]);
  const b=catalog('b',[channel('b0','新闻',2,['only-one','b-line'])]);
  const merged=mergeCatalogs([a,b]);
  const row=merged.channels[0];
  expect(row.rawLineCount).toBe(4);
  expect(row.lineCount).toBe(4);
  expect(row.duplicateLineCount).toBe(0);
  expect(row.variants[0].lineKeys).toHaveLength(2);
  expect(row.variants[0].lineKeys).not.toContain('only-one');
  expect(row.variants[1].lineKeys).toEqual(['only-one','b-line']);
});

it('is idempotent when the same catalogs are merged more than once',()=>{
  const a=catalog('a',[channel('a0','新闻',2,['k1','k2'])]);
  const b=catalog('b',[channel('b0','新闻',2,['k2','k3'])]);
  const once=mergeCatalogs([a,b]);
  const repeated=mergeCatalogs([a,b,a,b]);
  expect(repeated).toEqual(once);
});

it('returns loaded and failed sources while preserving partial catalog data',async()=>{
  const sources=[
    {id:'a',name:'甲源',channelCount:1},
    {id:'b',name:'乙源',channelCount:1},
    {id:'c',name:'丙源',channelCount:1},
  ];
  const dataA=catalog('a',[channel('a0','新闻',2,['shared','a'])],'目录A');
  const dataC=catalog('c',[channel('c0','新闻',1,['shared'])],'目录C');
  const partial=await loadMerged(sources,async(id:string)=>{
    if(id==='b')throw Error('上游超时');
    return id==='a'?dataA:dataC;
  });
  expect(partial.loadedSources).toEqual([
    {id:'a',name:'甲源',channelCount:1},
    {id:'c',name:'丙源',channelCount:1},
  ]);
  expect(partial.failedSources).toEqual([{id:'b',name:'乙源',error:'上游超时'}]);
  expect(partial.unloadedSourceCount).toBe(1);
  expect(partial.source.name).toBe('2 个直播源（另有 1 个未加载）');
  expect(partial.channels).toHaveLength(1);
  expect(partial.channels[0].lineCount).toBe(2);
  expect(partial.channels[0].variants.map((v:any)=>v.id)).toEqual(['a0','c0']);
  expect(partial.rawLineCount).toBe(3);
  expect(partial.uniqueLineCount).toBe(2);
  expect(partial.duplicateLineCount).toBe(1);
});

it('uses a cached catalog for a failed source while keeping it reported as unloaded',async()=>{
  const cached=catalog('b',[channel('b0','新闻',1,['cached'])],'缓存乙源');
  const fresh=catalog('a',[channel('a0','新闻',1,['fresh'])],'甲源');
  const partial=await loadMerged([
    {id:'a',name:'甲源'},
    {id:'b',name:'乙源'},
  ],async(id:string)=>{
    if(id==='b')throw Error('上游失败 {"access_token":"secret"}');
    return fresh;
  },{fallback:(id:string)=>id==='b'?cached:null});
  expect(partial.loadedSources).toEqual([{id:'a',name:'甲源',channelCount:1}]);
  expect(partial.failedSources).toHaveLength(1);
  expect(partial.failedSources[0]).toMatchObject({id:'b',name:'乙源',stale:true});
  expect(partial.failedSources[0].error).not.toContain('secret');
  expect(partial.failedSources[0].error).not.toContain('access_token');
  expect(partial.unloadedSourceCount).toBe(1);
  expect(partial.source.name).toBe('2 个直播源（另有 1 个未加载）');
  expect(partial.channels).toHaveLength(1);
  expect(partial.channels[0].variants.map((v:any)=>v.id)).toEqual(['a0','b0']);
  expect(partial.uniqueLineCount).toBe(2);
});

it('records mismatched catalogs as failed sources instead of merging them',async()=>{
  const partial=await loadMerged([
    {id:'a',name:'甲源'},
    {id:'b',name:'乙源'},
  ],async(_id:string)=>catalog('a',[channel('a0','新闻',1)]));
  expect(partial.loadedSources).toEqual([{id:'a',name:'甲源',channelCount:1}]);
  expect(partial.failedSources).toEqual([{id:'b',name:'乙源',error:'目录不匹配'}]);
  expect(partial.unloadedSourceCount).toBe(1);
  expect(partial.channels).toHaveLength(1);
});

it('throws when every source fails',async()=>{
  await expect(loadMerged([
    {id:'a',name:'甲源'},
    {id:'b',name:'乙源'},
  ],async(id:string)=>{
    throw Error(id==='a'?'甲源失败':'乙源失败');
  })).rejects.toThrow('甲源失败');
});

it('propagates 401 and 403 instead of returning them as failedSources',async()=>{
  for(const status of [401,403]){
    await expect(loadMerged([
      {id:'a',name:'甲源'},
      {id:'b',name:'乙源'},
    ],async(id:string)=>{
      if(id==='b')throw Object.assign(Error('denied'),{status});
      return catalog(id,[channel(id+'0',id,1)]);
    })).rejects.toMatchObject({status,message:'denied'});
  }
});
