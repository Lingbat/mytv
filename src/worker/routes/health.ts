import type {Env} from '../env';
import {requireAdmin,requireAuth,requireCsrf} from '../lib/session';
import {json,readJson,requireMethod,HttpError} from '../lib/http';
import {disabledSources} from '../lib/provider-settings';
import {availableDynamic,providers,sources} from './vod';

export async function healthRoutes(request:Request,env:Env,path:string){
  const invalid=()=>new HttpError(400,'bad_request','线路信息无效');
  if(path==='/api/admin/health'){
    const auth=await requireAdmin(request,env);
    requireMethod(request,['GET','PATCH']);
    if(request.method==='PATCH'){
      await requireCsrf(request,auth);
      const body=await readJson<{key:string,enabled:boolean}>(request,1024);
      if(!body||!sources.some(k=>k===body.key)||typeof body.enabled!=='boolean')throw invalid();
      const result=await env.DB.prepare(body.enabled?'DELETE FROM vod_disabled WHERE provider=?':
        'INSERT OR IGNORE INTO vod_disabled(provider) SELECT ? WHERE (SELECT count(*) FROM vod_disabled) < '+(sources.length-1))
        .bind(body.key).run();
      if(!body.enabled&&!result.meta.changes)throw new HttpError(409,'conflict','请至少保留一个可用接口，或刷新列表');
    }
    const disabled=await disabledSources(env);
    const stats=await env.DB.prepare(`SELECT l.kind,coalesce(c.name,l.ref) AS name,l.idx,l.attempts,l.wins,l.total_ms,l.seen
      FROM line_stats l LEFT JOIN source_channels c ON c.id=l.ref WHERE l.kind='vod' OR c.id IS NOT NULL ORDER BY seen DESC LIMIT 500`).all();
    return json({stats:stats.results,providers:sources.map(key=>({key,label:providers[key].label,enabled:!disabled.includes(key)}))});
  }
  if(path!=='/api/health')return null;
  requireMethod(request,['POST']);
  await requireCsrf(request,await requireAuth(request,env));
  const body=await readJson<{kind:string,key:string,ok:boolean,ms:number}>(request,1024);
  if(!body||typeof body.key!=='string'||typeof body.ok!=='boolean'||!Number.isFinite(body.ms))throw invalid();
  let ref=body.key,idx=0;
  if(body.kind==='live'){
    const match=/^(.+):(\d{1,4})$/.exec(ref);
    if(!match)throw invalid();
    ref=match[1];idx=Number(match[2]);
    if(!await env.DB.prepare('SELECT id FROM source_channels WHERE id=? AND line_count+20>?').bind(ref,idx).first())throw invalid();
  }else if(body.kind==='vod'){
    const src=sources.find(k=>k===ref||providers[k].label===ref);
    if(src) ref=providers[src].label;
    else {
      const custom = (await availableDynamic(env)).find(row=>row.id===ref || row.name===ref);
      if(!custom) throw invalid();
      ref=custom.name;
    }
  }else throw invalid();
  await env.DB.prepare(`INSERT INTO line_stats VALUES(?,?,?,1,?,?,?)
    ON CONFLICT(kind,ref,idx) DO UPDATE SET attempts=attempts+1,wins=wins+excluded.wins,total_ms=total_ms+excluded.total_ms,seen=excluded.seen`)
    .bind(body.kind,ref,idx,Number(body.ok),body.ok?Math.round(Math.min(120000,Math.max(0,body.ms))):0,Date.now()).run();
  return json({ok:true});
}
