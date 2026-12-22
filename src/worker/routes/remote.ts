import type {Env} from '../env';
import {requireAuth,requireCsrf} from '../lib/session';
import {json,readJson,requireMethod,HttpError} from '../lib/http';

export async function remoteRoutes(request:Request,env:Env,path:string){
  if(path!=='/api/remote')return null;
  requireMethod(request,['POST']);
  const auth=await requireAuth(request,env);
  await requireCsrf(request,auth);
  const b=await readJson<{action:string,code?:string,token?:string,command?:string,id?:string,after?:number}>(request,1024);
  const invalid=()=>new HttpError(400,'bad_remote','无效的遥控请求');
  const expired=()=>new HttpError(403,'expired','配对码无效或连接已结束，请重新配对');
  if(!b)throw invalid();
  const uid=auth.user.id,sid=auth.sessionHash,now=Date.now(),db=env.DB;
  if(b.action==='open'){
    const token=crypto.randomUUID();
    const code=String(100000+crypto.getRandomValues(new Uint32Array(1))[0]%900000);
    await db.batch([
      db.prepare('DELETE FROM remote_link WHERE uid=? OR expires<=?').bind(uid,now),
      db.prepare('INSERT INTO remote_link(uid,host,owner,code,expires) VALUES (?,?,?,?,?)').bind(uid,token,sid,code,now+180000)
    ]);
    return json({token,code});
  }
  if(b.action==='pair'){
    if(typeof b.code!=='string'||!/^\d{6}$/.test(b.code))throw invalid();
    const token=crypto.randomUUID();
    const r=await db.prepare('UPDATE remote_link SET controller=?,peer=?,code=NULL,expires=? WHERE uid=? AND code=? AND expires>?')
      .bind(token,sid,now+7200000,uid,b.code,now).run();
    if(!r.meta.changes)throw expired();
    return json({token});
  }
  const t=b.token;
  if(!t||typeof t!=='string')throw invalid();
  if(b.action==='close'){
    const r=await db.prepare('DELETE FROM remote_link WHERE uid=? AND ((host=? AND owner=?) OR (controller=? AND peer=?))').bind(uid,t,sid,t,sid).run();
    if(!r.meta.changes)throw expired();
    return json({ok:true});
  }
  if(b.action==='poll'){
    const after=b.after??0;
    if(!Number.isSafeInteger(after)||after<0)throw invalid();
    const rows=await db.prepare(`SELECT l.peer IS NOT NULL AS paired,e.seq,e.action,e.id FROM remote_link l
      LEFT JOIN remote_event e ON e.host=l.host AND e.seq>? AND e.created>?
      WHERE l.uid=? AND l.host=? AND l.owner=? AND l.expires>? ORDER BY e.seq LIMIT 32`)
      .bind(after,now-15000,uid,t,sid,now).all();
    if(!rows.results.length)throw expired();
    return json({paired:!!rows.results[0].paired,events:rows.results.filter(r=>r.seq!=null).map(({seq,action,id})=>({seq,action,id}))});
  }
  if(b.action==='send'){
    const cmd=b.command;
    if(!cmd||!['play','pause','prev','next','volumeUp','volumeDown','forward','back','navigateBack','channel','vod'].includes(cmd))throw invalid();
    const id=(cmd==='channel'||cmd==='vod')?b.id:null;
    if((cmd==='channel'||cmd==='vod')&&(typeof id!=='string'||!(/^[\w.:-]{1,160}$/).test(id)))throw invalid();
    const [,r]=await db.batch([
      db.prepare('DELETE FROM remote_event WHERE host=(SELECT host FROM remote_link WHERE uid=? AND controller=? AND peer=?) AND created<=?').bind(uid,t,sid,now-15000),
      db.prepare('INSERT INTO remote_event(host,action,id,created) SELECT host,?,?,? FROM remote_link WHERE uid=? AND controller=? AND peer=? AND expires>?').bind(cmd,id,now,uid,t,sid,now)
    ]);
    if(!r.meta.changes)throw expired();
    return json({ok:true});
  }
  throw invalid();
}
