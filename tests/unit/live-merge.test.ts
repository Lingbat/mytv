import {it,expect} from 'vitest';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const {mergeCatalogs,loadMerged}=await import(pathToFileURL(resolve('public/assets/live-merge.js')).href);
function catalog(id:string, names:string[]){
  return {source:{id,name:id},channels:names.map((title,i)=>({title,id:id+i,group:id,lineCount:i+1}))};
}
it('keeps physical identifiers, distinct local stations and CCTV sports variants',()=>{
  const a=catalog('a',['CCTV-1 综合','CCTV5','CCTV5+','新闻','CCTV4欧洲']);
  const b=catalog('b',['CCTV1','CCTV-5 体育','CCTV-5+ 体育赛事','新闻','CCTV4']);
  const merged=mergeCatalogs([a,b,a]);
  expect(merged.channels.map((x:any)=>x.lineCount)).toEqual([2,4,6,4,5,4,5]);
  expect(merged.channels[0].variants.map((v:any)=>v.id)).toEqual(['a0','b0']);
  expect(merged.groups).toEqual([{name:'a',count:5},{name:'b',count:2}]);
});
it('isolates stale catalogs but propagates denied access',async()=>{
  const sources=[{id:'a'},{id:'b'}];
  const partial=await loadMerged(sources,async(id:string)=>catalog('a',[id]));
  expect(partial.channels).toHaveLength(1);
  await expect(loadMerged(sources,async(id:string)=>{
    if(id==='b')throw Object.assign(Error('denied'),{status:403});
    return catalog(id,[id]);
  })).rejects.toThrow('denied');
});
