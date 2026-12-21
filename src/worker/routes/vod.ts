import type { Env } from "../env";
import { HttpError, json, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import { readTextLimited } from "../lib/upstream";

import { disabledSources } from "../lib/provider-settings";

// Subgenre entries are ordered by the UI labels: movie 动作/喜剧/剧情/科幻/爱情/悬疑,
// tv 国产/港剧/韩剧/欧美/台剧/日剧, variety 大陆/港台/日韩/欧美,
// anime 国产/日本/欧美/动画电影, doc 纪录片. 0 means that label is unavailable
// (the API treats t=0 as all categories, as the legacy bd/hn entries already did).
// Any IDs after those label positions are extra provider categories not exposed
// by the current subgenre buttons.
export const providers = {
  iq: { base:"https://iqiyizyapi.com/api.php/provide/vod/", label:"爱奇资源", media:"ly166.com", genres:[[10,11,15,13,12,21],[26,27,28,29,30,31],[34,35,36,37],[1,2,3,5],[24]] },
  ik: { base:"https://ikunzyapi.com/api.php/provide/vod/", label:"iKun", media:"bfikuncdn.com", genres:[[6,7,11,9,8,17],[23,24,25,26,27,28],[31,32,33,34],[35,37,36,22],[20]] },
  md: { base:"https://www.moduzy.com/api.php/provide/vod/", label:"魔都资源", media:"modujx17.com", genres:[[10,11,15,13,12,21],[26,27,28,29,30,31],[34,35,36,37],[1,2,3,5],[24]] },
  bd: { base:"https://api.apibdzy.com/api.php/provide/vod/", label:"百度资源", media:"bdzybf22.com", genres:[[6,7,11,9,8,0],[13,17,15,14,18,16],[25,27,26,28],[29,30,31,39],[20]] },
  hn: { base:"https://www.hongniuzy2.com/api.php/provide/vod/", label:"红牛资源", media:"bfvvs.com", genres:[[5,6,10,8,7,0],[12,13,18,15,16,14],[39,41,40,42],[36,37,38,20],[19]] },
  lz: { base:"https://lzzyapi.com/api.php/provide/vod/", label:"量子资源", media:"", genres:[[6,7,11,9,8,0,10,12],[13,14,15,16,21,22,23,24],[25,26,27,28],[29,30,31,49,32,33,52],[20]] },
  bf: { base:"https://bfzyapi.com/api.php/provide/vod/", label:"暴风资源", media:"", genres:[[21,22,26,24,25,0,23,27],[31,33,34,32,35,36,37,38],[46,47,48,49],[40,41,42,50,43,44,68],[28]] },
  js: { base:"https://www.jszyapi.com/api.php/provide/vod/", label:"极速资源", media:"", genres:[[9,11,14,12,10,35,13,15,34,36,37],[20,4,5,3,28,6,7],[30,32,31,33],[24,25,26,23],[16]] },
  jl: { base:"https://api.juliang.live/api/provide/vod", label:"巨量资源", media:"", genres:[[101,102,106,104,103,107,105,108,109,110,111,112,113,114,117,118,119,120,192,199],[201,202,204,206,203,205,207,208,299],[401,402,404,406,403,405,407,499],[301,302,303,306,304,305,307,399,701],[115,208]] },
};
export type Source = keyof typeof providers;
type Row = Record<string,unknown>;
export const sources:Source[] = ["iq","md","bd","hn","ik","lz","bf","js","jl"];
function mediaMatch(src:Source,hostname:string){
  if(src==="md")return /^(play|bf)\.modujx1[0-7]\.com$/.test(hostname);
  if(src==="hn")return hostname==="hn.bfvvs.com";
  if(src==="bd")return /^(?:ts)?b[23]\.bdzybf22\.com$/.test(hostname);
  if(src==="lz")return /^(?:[a-z0-9-]+\.)?(?:lz-cdn\d+|cdnlz\d+|lzcdnv\d+|lzcdn\d+v\d+|lzcdn\d+|lzv\d+|lzfile\d+|lfthirtytwo)\.com$/.test(hostname)
    || hostname==="svip.ryplay17.com" || hostname==="v.lz15uu.com";
  if(src==="bf")return /^(?:[a-z0-9-]+\.)?(?:bfllvip|ddbbffcdn|rrcdnbf\d+|fengbao\d+|baofeng\d+|bfeng\d+|b8bf|bv+\d+f)\.com$/.test(hostname);
  if(src==="js")return /^(?:[a-z0-9-]+\.)?jisuzyv\.com$/.test(hostname) || hostname==="p.jisuts.com";
  if(src==="jl")return /^(?:jimaoys\d{2}\.com|v\d+\.wsyzyts\.vip|mujizybf\d+\.com|svip\d+\.dibgrt\.com|(?:svip\.)?ryiplay\d+\.com|(?:[a-z0-9-]+\.)?ryplay\d+\.com|(?:v\d+\.)?wujinwsyts\.com|(?:[a-z0-9-]+\.)?(?:ffzy-online\d+|ffzy-play\d+|ffzy-ting|ffzy-bofang|dyttplay\d+|dytt-kan|dytt-tv|dytt-network|dyttzyv|guoluche|360zyx)\.(?:com|vip)|(?:vod\d*\.)?maowushi\.com)$/.test(hostname);
  const host=providers[src].media;
  return hostname===host || hostname.endsWith("."+host);
}
type Health={success:number,failed:number,latency:number,retryAt:number,streak:number};
const stats:Record<string,Health>=Object.fromEntries(sources.map(src=>[src,{success:0,failed:0,latency:0,retryAt:0,streak:0}]));
export const sourceHealth=()=>structuredClone(stats);
function rank(src:Source) {
  const h=stats[src];
  return sources.indexOf(src)*200 + h.streak*800 + h.failed/(1+h.success+h.failed)*1400 + Math.min(1200,h.latency)*0.3;
}
// Never combine different seasons, releases without dates or a film and a series.
export function titleKey(v:{name:string,year:string,type:string,id:string}){
  if(!/^\d{4}$/.test(v.year)||!v.type)return v.id;
  const kind=/综艺/.test(v.type)?"show":/动漫|动画/.test(v.type)?"anime":/纪录|记录/.test(v.type)?"doc":/剧$/.test(v.type)?"tv":/片$|电影/.test(v.type)?"movie":v.type;
  return JSON.stringify([v.name.normalize("NFKC").replace(/\s+/g,"").toLowerCase(),v.year,kind]);
}
const clean = (v:unknown,n=80)=>String(v??"").replace(/<[^>]*>|&nbsp;|[\u0000-\u001f]/g," ").trim().slice(0,n);
const unavailable=()=>new HttpError(502,"vod_unavailable","片源暂时无法访问，请重试或切换来源");
export function episodes(src:Source, raw:unknown) {
  for(const group of String(raw??"").split("$$$")){
    const items=[];
    for (const entry of group.split("#").slice(0,1000)) {
      const split=entry.indexOf("$");
      if(split<0)continue;
      try{
        const u=new URL(entry.slice(split+1).trim());
        if(u.protocol!=="https:" || u.username || u.password ||
          !mediaMatch(src,u.hostname) ||
          (u.port && !(src==="iq" && u.port==="65")) || !/\.m3u8$/i.test(u.pathname))continue;
        items.push({label:clean(entry.slice(0,split),36)||"正片",url:u.href});
      }catch{continue}
    }
    if(items.length)return items;
  }
  return [];
}
function artwork(value:unknown) {
  const url=clean(value,500);
  return /^https:\/\/(?:tu\.iqiyizyimg\.com|ikunpicvrfmn\.com|tu\.ikisfyigdaisasdad\.com|ynztctv\.com|www\.mdzypic\.com|img\.bdzyimg1\.com|hongniuzyimage\.com|(?:[a-z0-9-]+\.)?lzp\d+\.com|(?:[a-z0-9-]+\.)?bfp\d+\.com|(?:[a-z0-9-]+\.)?jisuimage\.com|empimage\.slcache\.com)\/[^\s"'<>\\]+$/i.test(url)?url:"";
}
function trailerLink(value:unknown){
  // Never send an untrusted play URL or raw HLS manifest to an external player.
  const link=clean(value,300);
  return /^https:\/\/(?:www\.youtube\.com\/watch\?v=[\w-]{11}|youtu\.be\/[\w-]{11}|www\.bilibili\.com\/video\/BV[a-z0-9]{10}\/?|movie\.douban\.com\/trailer\/\d+\/?)$/i.test(link)?link:"";
}
function known(v:unknown,n=80){
  const value=clean(v,n);
  return /^(?:暂无|未知|不详|未定|无|null|undefined|N\/A|0|-)$/i.test(value)?"":value;
}
function labels(v:unknown,limit:number){
  return [...new Set(known(v,500).split(/[,，、;；\/|]+/).map(x=>known(x,50)).filter(Boolean))].slice(0,limit);
}
function count(v:unknown){
  const value=Number(v);
  return value>0&&Number.isSafeInteger(value)?value:null;
}
function score(v:unknown){
  const value=Number(v);
  return value>0&&value<=10?Math.round(value*10)/10:null;
}
export function metadata(r:Row,type:string,episodeCount:number){
  const note=known(r.vod_remarks,40), actors=labels(r.vod_actor,18);
  const db=score(r.vod_douban_score);
  const rating=db??score(r.vod_score);
  const total=count(r.vod_total);
  const status=/完结|全集|全\s*\d+\s*[集期]|大结局/.test(note)?"已完结":
    /更新至|连载中/.test(note)?"连载中":
    episodeCount===1&&/片$|电影/.test(type)?"正片":Number(r.vod_isend)===1?"已完结":"";
  return {
    typeId:count(r.type_id),pic:artwork(r.vod_pic),
    backdrop:artwork(r.vod_pic_slide)||artwork(clean(r.vod_pic_screenshot,500).split(/[,$#]/)[0]),
    trailer:trailerLink(r.vod_trailer)||trailerLink(r.vod_trailer_url),
    rating,ratingSource:db?"片源标注豆瓣":rating?"片源评分":"",
    actors,cast:actors.join("、"),director:labels(r.vod_director,5).join("、"),
    genres:labels([known(r.vod_class),known(r.vod_tag),type].join(","),10),
    status,note,year:known(r.vod_year,6),area:known(r.vod_area,40),language:known(r.vod_lang,32),
    total:total&&total>=episodeCount?total:null,weekday:known(r.vod_weekday,40),
    duration:known(r.vod_duration,30),pubdate:known(r.vod_pubdate,40),
    hits:count(r.vod_hits)??0,hitsDay:count(r.vod_hits_day),hitsWeek:count(r.vod_hits_week),hitsMonth:count(r.vod_hits_month),
    updated:Math.max(0,Math.floor((Date.parse(clean(r.vod_time,19).replace(" ","T")+"+08:00")||0)/1000)),
    episodesCount:episodeCount,desc:known(r.vod_content||r.vod_blurb,750)
  };
}
function normalize(src:Source,r:Row){
  const name=clean(r.vod_name), type=clean(r.type_name,20);
  if(!name || !/^\d{1,20}$/.test(String(r.vod_id)) || /伦理|理论|成人|里番|福利|情色|写真|解说|擦边|三级|两性|预告/.test(type))return null;
  const items=episodes(src,r.vod_play_url);
  if(!items.length)return null;
  return {id:src+"-"+r.vod_id,name,type,source:providers[src].label,...metadata(r,type,items.length),items};
}
export type Film=NonNullable<ReturnType<typeof normalize>>;
function summary(v:Film){
  const {items,...info}=v;
  return {...info,options:[option(v)]};
}
function option(v:Film){
  return {id:v.id,source:v.source,episodesCount:v.episodesCount,updated:v.updated};
}
type Card=ReturnType<typeof summary>;
function merge(other:Card,v:Film){
  other.options.push(option(v));
  for(const key of ["pic","backdrop","trailer","director","area","language","pubdate","duration","weekday","desc"] as const)
    other[key] ||= v[key];
  if(!other.rating&&v.rating){other.rating=v.rating;other.ratingSource=v.ratingSource}
  if(!other.actors.length){other.actors=v.actors;other.cast=v.cast}
  other.genres=[...new Set([...other.genres,...v.genres])].slice(0,16);
  if(v.updated>other.updated){
    other.updated=v.updated;
    other.note=v.note||other.note;
    other.status=v.status||other.status;
  }
  other.hits=Math.max(other.hits,v.hits);
  for(const key of ["hitsDay","hitsWeek","hitsMonth"] as const)
    other[key]=Math.max(other[key]??0,v[key]??0)||null;
}
function discover(cards:Card[],p:URLSearchParams){
  const value=(key:string)=>known(p.get(key),50).toLowerCase();
  const sort=value("sort"),area=value("area"),genre=value("genre"),actor=value("actor"),director=value("director");
  const year=value("year"),status=value("status"),min=score(value("minRating"));
  const filtered=cards.filter(v=>
    (!year||v.year===year)&&(!status||v.status===status)&&(!min||(v.rating??0)>=min)&&
    (!area||v.area.toLowerCase().includes(area))&&(!genre||v.genres.some(g=>g.toLowerCase().includes(genre)))&&
    (!actor||v.cast.toLowerCase().includes(actor))&&(!director||v.director.toLowerCase().includes(director)));
  const metric=(v:Card)=>{
    switch(sort){
      case "day":return v.hitsDay??0;
      case "week":return v.hitsWeek??0;
      case "month":return v.hitsMonth??0;
      case "rating":return v.rating??0;
      case "hits":return v.hits;
      case "updated":return v.updated;
      case "year":return Number(v.year)||0;
      default:return 0;
    }
  };
  return !sort?filtered:filtered.sort((a,b)=>metric(b)-metric(a));
}
async function load(src:Source,params:Record<string,string>){
  const u=new URL(providers[src].base);
  u.search=new URLSearchParams({ac:"detail",...params}).toString();
  const start=Date.now(),h=stats[src];
  const kind=params.ids?"detail":"search";
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),params.ids?6500:4200);
  try{
    // js blocks keyword searches from data-centre clients unless they look
    // like a normal browser request; category/detail calls work without it.
    // Keep this override scoped to js; other providers use the default fetch.
    const headers=src==="js"
      ? {accept:"application/json,text/plain,*/*", "user-agent":"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36", referer:"https://www.jszyapi.com/"}
      : undefined;
    const res=await fetch(u,{redirect:"manual",signal:controller.signal,...(headers?{headers}:{})});
    if(!res.ok){console.error("vod_source_http_failure",src,kind,res.status);throw unavailable();}
    const text=await readTextLimited(res,3*1024*1024);
    // Some providers (jl) use 18-digit numeric vod_id values. JSON.parse would
    // round them and make ids unusable, so preserve vod_id digits as strings
    // before parsing. Only the id field is rewritten; all other fields stay
    // the provider's JSON.
    const data=JSON.parse(text.replace(/("vod_id"\s*:\s*)(\d{1,20})(?=\s*[,}])/g,'$1"$2"'));
    if(!Array.isArray(data.list))throw unavailable();
    const rows:Row[]=data.list.slice(0,40);
    const list=rows.filter(r=>r&&typeof r==="object").map(r=>normalize(src,r)).filter(v=>v!==null);
    const ms=Date.now()-start;
    h.latency=h.success?Math.round(h.latency*0.7+ms*0.3):ms;
    h.success++;h.retryAt=0;h.streak=0;
    return {list,pages:Number(data.pagecount)||1};
  }catch(e){
    h.failed++;
    if(++h.streak>=3)h.retryAt=Date.now()+60000;
    // Safe diagnostics: source key, request kind, elapsed and error class only.
    // Never include URLs, response bodies, credentials or user data.
    console.error("vod_source_load_failure",src,kind,Date.now()-start,e instanceof Error?e.name:"unknown");
    throw e;
  }finally{clearTimeout(timer)}
}
// Public metadata only. Never cache playback grants, sessions or provider permissions.
const details=new Map<string,{expires:number,item:Film}>();
export async function one(id:string,env:Env){
  const match=/^([a-z]{2})-(\d{1,20})$/.exec(id);
  if(!match||!sources.includes(match[1] as Source))throw new HttpError(400,"bad_vod","影片编号无效");
  if((await disabledSources(env)).includes(match[1]))throw unavailable();
  const cached=details.get(id);
  if(cached&&cached.expires>Date.now())return cached.item;
  const result=await load(match[1] as Source,{ids:match[2]}).catch(()=>{throw unavailable()});
  const item=result.list.find(x=>x.id===id);
  if(!item)throw unavailable();
  if(item.items.reduce((size,e)=>size+e.url.length,0)<120000){
    if(details.size>=24)details.delete(details.keys().next().value!);
    details.set(id,{item,expires:Date.now()+60000});
  }
  return item;
}
async function related(v:Film){
  if(!v.typeId)return [];
  const src=v.id.split("-")[0] as Source;
  const result=await load(src,{t:String(v.typeId),pg:"1"}).catch(()=>null);
  if(!result)return [];
  const affinity=(other:Film)=>
    other.actors.filter(a=>v.actors.includes(a)).length*4+
    (v.director&&v.director===other.director?5:0)+
    other.genres.filter(g=>v.genres.includes(g)).length*2+
    (v.area&&v.area===other.area?1:0);
  return result.list.filter(x=>x.id!==v.id&&titleKey(v)!==titleKey(x))
    .sort((a,b)=>affinity(b)-affinity(a)||b.updated-a.updated).slice(0,12).map(summary);
}
export async function vodRow(channelId:string,env:Env){
  const id=channelId.slice(4),v=await one(id,env);
  const src=id.split("-")[0] as Source;
  // These three providers' media CDNs reject playback requests that do not
  // look like they came from the provider site. Headers stay server-side
  // (lines_json only), are sanitized by the existing allowlist, and are
  // inherited by child playlist/segment tokens. The referer is never a URL
  // supplied by the upstream playlist.
  const siteOrigin:Partial<Record<Source,string>>={bf:"https://bfzyapi.com",js:"https://www.jszyapi.com",jl:"https://juliang.live"};
  const referer=siteOrigin[src];
  const mediaHeaders=referer?{referer:referer+"/",origin:referer}:undefined;
  return {id,version_id:channelId,active_version_id:channelId,channel_index:0,
    source_type:"vod",source_enabled:1,lines_json:JSON.stringify(v.items.map(x=>({url:x.url,kind:"hls",...(mediaHeaders?{headers:mediaHeaders}:{})})))};
}
export async function vodRoutes(request:Request,env:Env,path:string){
  if(path!=="/api/vod")return null;
  requireMethod(request,["GET"]);
  await requireAuth(request,env);
  const p=new URL(request.url).searchParams,id=p.get("id");
  const seed=p.get("relatedTo");
  if(seed)return json({list:await related(await one(seed,env)),more:false});
  if(id){
    const film=await one(id,env);
    const {items,...detail}=film;
    return json({...detail,episodes:items.map(x=>x.label),related:[]});
  }
  const q=(p.get("q")||"").trim().slice(0,50);
  const cat=Number(p.get("cat")||0),sub=Number(p.get("sub")||0),page=Number(p.get("page")||1);
  if(![cat,sub,page].every(Number.isInteger)||cat<0||cat>4||sub<0||sub>=providers.iq.genres[cat].length||page<1||page>200)
    throw new HttpError(400,"bad_category","分类或页码无效");
  const disabled=await disabledSources(env);
  const active=sources.filter(src=>!disabled.includes(src)&&(q||providers[src].genres[cat][sub])).sort((a,b)=>rank(a)-rank(b));
  const healthy=active.filter(src=>stats[src].retryAt<=Date.now());
  const jobs=(healthy.length?healthy:active).map(src=>load(src,q?{wd:q,pg:String(page)}:{t:String(providers[src].genres[cat][sub]),pg:String(page)}));
  const results=await Promise.allSettled(jobs);
  const good=results.flatMap(r=>r.status==="fulfilled"?[r.value]:[]);
  if(!good.length)throw unavailable();
  const seen=new Map<string,ReturnType<typeof summary>>();
  // Interleave results so the first shelf represents multiple catalogues.
  for(let i=0;i<40;i++)for(const g of good){
    const v=g.list[i];if(!v)continue;
    const k=titleKey(v);
    const other=seen.get(k);
    if(!other)seen.set(k,summary(v));
    else if(!other.options.some(x=>x.id===v.id))merge(other,v);
  }
  return json({list:discover([...seen.values()],p),more:page<200&&good.some(g=>g.pages>page),partial:good.length<active.length});
}

export function vodHost(url:URL){
  return url.protocol==="https:" && !url.username && !url.password && (!url.port||url.port==="65") &&
    ((!url.port && sources.some(src=>mediaMatch(src,url.hostname))) ||
      mediaMatch("iq",url.hostname) || url.hostname==="kkzycdn.com" || url.hostname==="hnts.ymuuy.com");
}

export function tsOffset(b:Uint8Array){
  if (b[0]!==255 || b[1]!==216) return 0;
  for(let n=2;n<Math.min(4096,b.length-376);n++)
    if(b[n]===71&&b[n+188]===71&&b[n+376]===71)return n;
  return 0;
}
