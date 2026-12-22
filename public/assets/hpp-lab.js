// Fixed first-party fixture only. No supplied plugin, account or application
// network transport can enter this isolated diagnostic.
const fixture = `
export const meta={id:'mytv.lab',name:'本地诊断',version:'1.0.0',protocol:1,mature:false,
 settings:[{key:'size',label:'条数',type:'number',default:2,min:1,max:5}]};
const title = n => '样片'+n;
export default hg => ({
 search:{async search(){
   const response=await hg.http.fetch({url:'https://api.example.test/search',responseType:'json'});
   const name=title(response.data.number+hg.settings.get('size'));
   await hg.storage.set('lastName',name,{ttlSec:60});
   return {items:[{id:'test',title:name,type:'movie'}],next:null};
 }},
 media:{
   async getDetail({id}){
     const name=await hg.storage.get('lastName');
     return {id,title:name,playlists:[{id:'main',label:'线路',episodes:[{id:'one',index:1,title:'第一集'}]}]};
   },
   async resolvePlayback(){return {streams:[{url:'https://media.example.test/sample.m3u8',format:'hls'}]};}
 }
});`;

export async function runHostLab(signal, report){
  const {createHppClient}=await import('./hpp-client.js');
  if(signal.aborted)return;
  let calls=0;
  const client=createHppClient({
    workerUrl:'/assets/hpp-worker.js',pluginId:'mytv-lab',allowedApiHost:'api.example.test',
    settings:{size:3},
    apiRequest:async(path,options)=>{
      if(path!=='/api/hpp/mytv-lab/http'||options.body.url!=='https://api.example.test/search')throw Error();
      calls++;
      return {status:200,headers:{},data:{number:1}};
    },
  });
  const run={signal,timeoutMs:6000};
  async function check(label,task) {
    if(signal.aborted)return;
    report(label,'检查中');
    if(!await task())throw Error();
    if(!signal.aborted)report(label,'通过');
  }
  try{
    await check('隔离运行器与模块加载',async()=> (await client.probe(fixture,run)).meta.id==='mytv.lab');
    await check('模拟请求、设置与搜索',async()=>{
      const result=await client.search(fixture,{query:'样片'},run);
      return calls===1 && result.items[0]?.title==='样片4';
    });
    await check('临时存储、详情与选集',async()=>{
      const detail=await client.getDetail(fixture,{id:'test'},run);
      return detail.title==='样片4'&&detail.playlists[0].episodes[0].id==='one';
    });
    await check('模拟播放解析',async()=>{
      const data=await client.resolvePlayback(fixture,{mediaId:'test',episodeId:'one'},run);
      return data.streams[0]?.format==='hls';
    });
  } finally {client.dispose();}
}
