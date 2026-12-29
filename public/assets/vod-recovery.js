// One short-lived probe chain per episode. Only already-known ordinary
// catalogue entries are eligible. Never search by title or contact a media
// host directly. A positive result is a transport check, not proof of decode.
import {matchBackupEpisode} from './failover-match.js';
import {prefetchNextEpisode} from './prefetch.js';

const denied = status => [401,402,403,407,429].includes(Number(status));
const messages = {
  duration_mismatch:'时长不一致',timeline_unknown:'时间轴不明确',unsafe_reuse:'不支持此分片格式',
  target_segment_failed:'目标分片不可用',timeout:'超时',invalid_response:'响应不是有效媒体',
  budget:'超出预取上限',not_vod_playlist:'不是完整点播清单',lease_mismatch:'播放会话已变化'
};
export async function probeBackup({film,episode,candidates,time,duration,leaseId,signal,api,notify,
  baseUrl,fetchImpl,tried}){
  if(!leaseId||!Number.isFinite(duration)||duration<=0||!Number.isFinite(time)||time<0||time>=duration)return null;
  const seen=new Set([film.sourceId]);
  const choices=candidates.filter(c=>{
    if(!/^[a-z]{2}-\d{1,10}$/.test(c.id)||tried.has(c.id)||seen.has(c.id.slice(0,2)))return false;
    seen.add(c.id.slice(0,2));return true;
  }).slice(0,2);
  for(const option of choices){
    if(signal.aborted)return null;
    const source=option.id.slice(0,2);
    const abort=new AbortController();
    const cancel=()=>abort.abort();
    const timer=setTimeout(cancel,6500);
    signal.addEventListener('abort',cancel,{once:true});
    let deniedAccess=false;
    const started=Date.now();
    try{
      notify(option,'核对影片和分集');
      const candidate=await api('/api/v1/sources/'+source+'/detail?id='+option.id,{signal:abort.signal});
      if(signal.aborted)return null;
      const index=matchBackupEpisode(film,candidate,episode);
      if(index<0||candidate.id!==option.id||candidate.sourceId!==source){
        notify(option,'无法确认同一集');continue;
      }
      if(abort.signal.aborted)continue;
      notify(option,'检查目标分片');
      const warm=await prefetchNextEpisode({
        baseUrl,leaseId,signal:abort.signal,targetSeconds:time,expectedDuration:duration,
        strict:true,maxSegments:2,maxBytes:6*1024*1024,maxMillis:6000,maxAgeMs:20000,
        requestGrant:async()=>{
          try{
            return await api('/api/play',{method:'POST',signal:abort.signal,
              body:{channelId:'vod:'+option.id,lineIndex:index,leaseId}});
          }catch(e){deniedAccess=denied(e?.status);throw e;}
        },
        releaseLease:id=>api('/api/play/stop',{method:'POST',body:{leaseId:id}}),
        fetchImpl:async(url,init)=>{
          const response=await fetchImpl(url,init);
          if(denied(response.status))deniedAccess=true;
          return response;
        },
      });
      if(signal.aborted||deniedAccess||abort.signal.aborted){
        warm.cache?.clear();
        if(!signal.aborted)notify(option,deniedAccess?'访问受限，已停止':'超时');
        if(deniedAccess||signal.aborted)return null;
        continue;
      }
      if(!warm.ok){
        notify(option,messages[warm.reason]||'检测失败');
        if(warm.reason==='lease_mismatch')return null;
        continue;
      }
      notify(option,'目标分片已预取 · '+(Date.now()-started)+' ms');
      return {warm,candidate,index};
    }catch(error){
      if(signal.aborted)return null;
      notify(option,denied(error?.status)?'访问受限，已停止':abort.signal.aborted?'超时':'详情不可用');
      if(denied(error?.status))return null;
    }finally{
      clearTimeout(timer);
      signal.removeEventListener('abort',cancel);
    }
  }
  return null;
}

// A missing observation is distinct from a failed attempt.
export function sourceHealth(line,now=Date.now()){
  if(!line)return null;
  if(line.failed>now-180000)return 0;
  if(line.failed||!Number.isFinite(line.latency)||line.latency<=0)return null;
  return Math.max(1,Math.round(100/(1+line.latency/4000)));
}

// Backend summaries are computed from persisted line_stats rows. A missing score
// means no sample (or health unavailable), which is distinct from a measured 0.
export function backendHealthScore(source){
  const raw=source&&source.health;
  if(!raw||raw.score===null||raw.score===undefined)return null;
  const score=Number(raw.score);
  if(!Number.isFinite(score))return null;
  return Math.max(0,Math.min(100,Math.round(score)));
}

export function compareHealthScore(left,right){
  const rank=score=>score===null||score===undefined?1:(Number(score)<=0?2:0);
  const lr=rank(left), rr=rank(right);
  if(lr!==rr)return lr-rr;
  if(lr===0&&Number(left)!==Number(right))return Number(right)-Number(left);
  return 0;
}

export function pickPreferredAggregateEntry(entries){
  const list=(Array.isArray(entries)?entries:[]).filter(entry=>entry&&entry.source&&entry.item);
  if(!list.length)return null;
  const vod=list.filter(entry=>entry.source.kind==='vod');
  const pool=vod.length?vod:list.filter(entry=>entry.source.kind==='hpp');
  if(!pool.length)return null;
  return pool
    .map((entry,index)=>({
      entry,
      index,
      health:backendHealthScore(entry.source),
      priority:Number(entry.source.priority)||0,
    }))
    .sort((left,right)=>{
      const healthCompare=compareHealthScore(left.health,right.health);
      if(healthCompare!==0)return healthCompare;
      if(left.priority!==right.priority)return right.priority-left.priority;
      return left.index-right.index;
    })[0].entry;
}

export function bufferSeconds(score,connection){
  if(connection?.saveData||['slow-2g','2g'].includes(connection?.effectiveType))return 12;
  if(score===null)return 24;
  return score<50?36:score>=80?18:24;
}
