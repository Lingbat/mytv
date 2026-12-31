import { readCategories, isExcludedType } from "../lib/vod-categories";
import type { Env } from "../env";
import { HttpError, json, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { derivePrivacyGrantBinding } from "../lib/privacy-binding";
import { readTextLimited } from "../lib/upstream";
import { parseCms } from "../lib/cms-format";

import { disabledSources } from "../lib/provider-settings";

import { providers, sources, type Source } from "../lib/vod-builtins";
import { builtinSourceKeyForCatalogUrl, getDynamic, listDynamic, type DynamicSource } from "../lib/vod-registry";
import {
  createProviderSearchDescriptor,
  runProviderSearch,
  type ProviderSearchContract,
  type ProviderSearchInput,
} from "../lib/provider-search";
import { assertSafeUrl } from "../lib/safe-fetch";
import {
  PRIVATE_IMAGE_PATH,
  fetchPrivateImage,
  privateImageProxyUrl,
  validatePrivateImageRequest,
} from "../lib/private-image";
export { providers, sources, type Source };

type Catalogue = Source | DynamicSource;
type Row = Record<string,unknown>;

export async function availableDynamic(env: Env) {
  return (await listDynamic(env)).filter(row => row.enabled && row.rating === "general");
}

export async function availablePrivateDynamic(env: Env) {
  return (await listDynamic(env)).filter(row =>
    row.privateEnabled === true && (row.rating === "adult" || row.rating === "mixed"));
}

/** Built-in IDs explicitly upgraded by an enabled strict-direct dynamic source. */
function overriddenBuiltins(custom: readonly DynamicSource[]): Set<string> {
  const overridden = new Set<string>();
  for (const source of custom) {
    const key = builtinSourceKeyForCatalogUrl(source.url);
    if (key) overridden.add(key);
  }
  return overridden;
}

// Resolve permissions per request, including already issued media grants.
async function resolveCatalogue(
  key: string,
  env: Env,
  privateMode = false,
): Promise<Catalogue> {
  if (sources.includes(key as Source)) {
    if (privateMode) throw new HttpError(400, "bad_vod", "影片编号无效或来源不可用");
    if ((await disabledSources(env)).includes(key)) throw unavailable();
    return key as Source;
  }
  if (/^[xyz][a-z]$/.test(key)) {
    const source = await getDynamic(env, key);
    if (privateMode && source?.privateEnabled === true &&
        (source.rating === "adult" || source.rating === "mixed")) {
      return source;
    }
    if (!privateMode && source?.enabled && source.rating === "general") return source;
    // Syntactically valid dynamic IDs share one hidden response whether the row
    // is missing, disabled, restricted, or private-only. This prevents ordinary
    // browsing from probing which private or restricted sources exist.
    throw new HttpError(404, "bad_vod", "影片编号无效或来源不可用");
  }
  throw new HttpError(400, "bad_vod", "影片编号无效或来源不可用");
}

export async function mediaPolicy(key: string, env: Env, privateMode = false) {
  const source = await resolveCatalogue(key, env, privateMode);
  if (typeof source === "string") return vodHost;
  if (source.playbackMode === "strict-direct") {
    throw new HttpError(403, "strict_direct_unavailable", "该来源仅支持浏览器直连播放，不能经代理访问");
  }
  const hosts = Array.isArray(source.mediaHosts) && source.mediaHosts.length
    ? source.mediaHosts
    : [source.mediaHost];
  return (u: URL) => u.protocol === "https:" && !u.username && !u.password &&
    !u.port && hosts.some(host => host.toLowerCase() === u.hostname.toLowerCase());
}

function mediaMatch(src:Catalogue,hostname:string){
  if(typeof src!=="string"){
    const hosts = Array.isArray(src.mediaHosts) && src.mediaHosts.length
      ? src.mediaHosts
      : [src.mediaHost];
    return hosts.some(host => host.toLowerCase() === hostname.toLowerCase());
  }
  if(src==="md")return /^(play|bf)\.modujx1[0-7]\.com$/.test(hostname);
  if(src==="hn")return hostname==="hn.bfvvs.com";
  if(src==="bd")return /^(?:ts)?b[23]\.bdzybf22\.com$/.test(hostname);
  if(src==="lz")return /^(?:[a-z0-9-]+\.)?(?:lz-cdn\d+|cdnlz\d+|lzcdnv\d+|lzcdn\d+v\d+|lzcdn\d+|lzv\d+|lzfile\d+|lfthirtytwo)\.com$/.test(hostname)
    || hostname==="svip.ryplay17.com" || hostname==="v.lz15uu.com";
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
export function episodes(src:Catalogue, raw:unknown) {
  for(const group of String(raw??"").split("$$$")){
    const items=[];
    for (const entry of group.split("#").slice(0,1000)) {
      const split=entry.startsWith("https://") ? -1 : entry.indexOf("$");
      if(split<0 && typeof src==="string")continue;
      try{
        const u=new URL(entry.slice(split+1).trim().replace(/&amp;/gi, "&"));
        const kind=/\.m3u8$/i.test(u.pathname)
          ? "hls"
          : typeof src!=="string" && src.playbackMode==="strict-direct" && /\.mp4$/i.test(u.pathname)
            ? "progressive"
            : null;
        if(u.protocol!=="https:" || u.username || u.password ||
          !mediaMatch(src,u.hostname) ||
          (u.port && !(src==="iq" && u.port==="65")) || !kind)continue;
        const item={label:split<0 ? "正片" : clean(entry.slice(0,split),36)||"正片",url:u.href};
        // Built-in providers keep their historical two-field item shape.
        // Dynamic entries carry an explicit kind for playback selection.
        items.push(typeof src==="string" ? item : {...item,kind});
      }catch{continue}
    }
    if(items.length)return items;
  }
  return [];
}
function artwork(value:unknown) {
  const url=clean(value,500);
  return /^https:\/\/(?:tu\.iqiyizyimg\.com|ikunpicvrfmn\.com|tu\.ikisfyigdaisasdad\.com|ynztctv\.com|www\.mdzypic\.com|img\.bdzyimg1\.com|hongniuzyimage\.com|(?:[a-z0-9-]+\.)?lzp\d+\.com)\/[^\s"'<>\\]+$/i.test(url)?url:"";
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
function normalize(src:Catalogue,r:Row){
  const name=clean(r.vod_name), type=clean(r.type_name,20);
  const privateSource = typeof src !== "string" && src.privateEnabled === true;
  if(!name || !/^\d{1,10}$/.test(String(r.vod_id)) || (!privateSource && isExcludedType(r.type_name)))return null;
  const items=episodes(src,r.vod_play_url);
  if(!items.length)return null;
  const key = typeof src === "string" ? src : src.id;
  const source = typeof src === "string" ? providers[src].label : src.name;
  return {id:key+"-"+r.vod_id,sourceId:key,name,type,source,...metadata(r,type,items.length),items};
}
export type Film=NonNullable<ReturnType<typeof normalize>>;
/**
 * Private artwork must never be loaded from the third-party CDN by the browser:
 * rewrite it to the same-origin, grant-checked, no-store proxy. Ordinary
 * browsing keeps the original artwork URLs unchanged.
 */
async function rewritePrivateArtwork<T extends {id:string;pic?:string;backdrop?:string}>(
  env: Env,
  item: T,
  sourceId: string,
  grantBinding: string,
): Promise<T> {
  const pic = typeof item.pic === "string" && item.pic
    ? await privateImageProxyUrl(env, {sourceId, filmId: item.id, kind: "pic", url: item.pic, grantBinding})
    : item.pic;
  const backdrop = typeof item.backdrop === "string" && item.backdrop
    ? await privateImageProxyUrl(env, {sourceId, filmId: item.id, kind: "backdrop", url: item.backdrop, grantBinding})
    : item.backdrop;
  return {...item, pic, backdrop};
}
function privateArtworkSourceId(source:Catalogue):string{
  return typeof source==="string" ? "" : source.id;
}
function summary(v:Film){
  const {items,...info}=v;
  return {...info,options:[option(v)]};
}
function option(v:Film){
  return {id:v.id,sourceId:v.sourceId,source:v.source,episodesCount:v.episodesCount,updated:v.updated};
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
async function load(src:Catalogue,params:Record<string,string>){
  const key = typeof src === "string" ? src : src.id;
  const u=new URL(typeof src === "string" ? providers[src].base : src.url);
  u.search=new URLSearchParams({ac:"detail",...params}).toString();
  const start=Date.now(),h=stats[key] ??= {success:0,failed:0,latency:0,retryAt:0,streak:0};
  const kind=params.ids?"detail":"search";
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),params.ids?6500:4200);
  try{
    if (typeof src !== "string") await assertSafeUrl(u.href, true);
    const res=await fetch(u,{redirect:"manual",signal:controller.signal});
    if(!res.ok){console.error("vod_source_http_failure",key,kind,res.status);throw unavailable();}
    const text=await readTextLimited(res,3*1024*1024);
    const leading=text.replace(/^\uFEFF/,"").trimStart();
    // Explicit XML CMS endpoints use the bounded strict parser. JSON keeps the
    // historical 3 MiB response boundary and JSON.parse behavior.
    const data=leading.startsWith("<")?parseCms(text):JSON.parse(text);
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
    console.error("vod_source_load_failure",key,kind,Date.now()-start,e instanceof Error?e.name:"unknown");
    throw e;
  }finally{clearTimeout(timer)}
}
const MACCMS_SEARCH_DESCRIPTOR = createProviderSearchDescriptor("maccms", "maccms", "maccms-search-v1");
function searchMacCms(source:Catalogue,input:ProviderSearchInput){
  const provider:ProviderSearchContract<Awaited<ReturnType<typeof load>>>={
    descriptor:MACCMS_SEARCH_DESCRIPTOR,
    configuration:"configured",
    search:({keyword,page})=>load(source,{wd:keyword,pg:String(page)}),
  };
  return runProviderSearch(provider,input);
}
// Public metadata only. Never cache playback grants, sessions or provider permissions.
const details=new Map<string,{expires:number,item:Film}>();
export async function one(id:string,env:Env,privateMode=false){
  const match=/^([a-z]{2})-(\d{1,10})$/.exec(id);
  if(!match)throw new HttpError(400,"bad_vod","影片编号无效");
  const source = await resolveCatalogue(match[1], env, privateMode);
  const cached=typeof source === "string" ? details.get(id) : undefined;
  if(cached&&cached.expires>Date.now())return cached.item;
  const result=await load(source,{ids:match[2]}).catch(()=>{throw unavailable()});
  const item=result.list.find(x=>x.id===id);
  if(!item)throw unavailable();
  if(typeof source === "string" && item.items.reduce((size,e)=>size+e.url.length,0)<120000){
    if(details.size>=24)details.delete(details.keys().next().value!);
    details.set(id,{item,expires:Date.now()+60000});
  }
  return item;
}
async function related(v:Film,env:Env,privateMode=false){
  if(!v.typeId)return [];
  const src=await resolveCatalogue(v.id.split("-")[0],env,privateMode);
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
export async function vodRow(channelId:string,env:Env,privateMode=false){
  const id=channelId.slice(4),v=await one(id,env,privateMode);
  const dynamic=/^[xyz][a-z]$/.test(v.sourceId) ? await getDynamic(env,v.sourceId) : null;
  const mediaHosts=dynamic?.mediaHosts??[];
  return {id,version_id:channelId,active_version_id:channelId,channel_index:0,
    source_type:"vod",source_enabled:1,playback_mode:dynamic?.playbackMode??"legacy-proxy",
    media_host:mediaHosts[0]??dynamic?.mediaHost??null,
    media_hosts:mediaHosts,
    lines_json:JSON.stringify(v.items.map(x=>({url:x.url,kind:"kind" in x ? x.kind : "hls"})))};
}
// The client receives stable IDs and capabilities only. API addresses and
// media policy stay on the server, and every lookup resolves permissions anew.
async function sourceDirectory(env: Env, privateMode = false) {
  const capabilities = { search: true, categories: "discover", filters: "page" };
  if (privateMode) {
    const custom = await availablePrivateDynamic(env);
    return json({
      sources: custom.map(({id, name, playbackMode}) => ({
        id,
        name,
        builtin: false,
        private: true,
        playbackMode,
        adapter: "maccms",
        capabilities,
      })),
    });
  }
  const [disabled, custom] = await Promise.all([disabledSources(env), availableDynamic(env)]);
  const overridden = overriddenBuiltins(custom);
  const entries = [
    ...sources
      .filter(id => !disabled.includes(id) && !overridden.has(id))
      .map(id => ({id, name: providers[id].label, builtin: true})),
    ...custom.map(({id, name, playbackMode}) => ({id, name, builtin: false, playbackMode})),
  ];
  return json({sources: entries.map(row => ({...row, adapter: "maccms", capabilities}))});
}

async function browseSource(env: Env, source: Catalogue, params: URLSearchParams, privateMode = false, privateGrantBinding = "") {
  const category = params.get("category") || "";
  const keyword = (params.get("q") || "").trim().slice(0, 50);
  const page = Number(params.get("page") ?? 1);
  const badCategory = () => new HttpError(400, "bad_category", "该片源的分类或页码无效");
  if (!Number.isInteger(page) || page < 1 || page > 200 ||
      (category && (keyword || !/^[1-9]\d{0,15}$/.test(category)))) throw badCategory();

  const base = typeof source === "string" ? providers[source].base : source.url;
  // Search remains available when a catalogue only implements ac=detail.
  const categories = keyword && !privateMode && params.get("compact")==="1" ? [] : await readCategories(base, privateMode).catch(() => {
    if (keyword) return [];
    throw unavailable();
  });
  const allowed = new Set(categories.map(row => row.id));
  if (category && !allowed.has(category)) throw badCategory();
  if (!keyword && !categories.length) return json({categories, list: [], more: false, partial: false});
  const query: Record<string, string> = { pg: String(page) };
  if (keyword) query.wd = keyword;
  else if (category) query.t = category;
  const result = await (keyword && !privateMode ? searchMacCms(source, { keyword, page }) : load(source, query)).catch(() => null);
  if (!result) {
    if (keyword) throw unavailable();
    // Keep other categories usable if only the selected listing fails.
    return json({categories, list: [], more: false, partial: true, listingUnavailable: true});
  }
  const sourceId = privateArtworkSourceId(source);
  const cards = await Promise.all(
    result.list
      .filter(film => (keyword && (!categories.length || film.typeId === null)) || allowed.has(String(film.typeId)))
      .map(summary)
      .map(async card => privateMode
        ? rewritePrivateArtwork(env, card, sourceId, privateGrantBinding)
        : card),
  );
  return json({categories, list: discover(cards, params), more: page < 200 && page < result.pages, partial: false});
}

function parsePrivateFlag(params: URLSearchParams): boolean {
  if (!params.has("private")) return false;
  if (params.getAll("private").length !== 1) {
    throw new HttpError(400, "bad_private", "隐私专区参数无效");
  }
  const value = params.get("private");
  if (value === "1") return true;
  if (value === "0") return false;
  throw new HttpError(400, "bad_private", "隐私专区参数无效");
}

export async function vodRoutes(request:Request,env:Env,path:string){
  if(path!=="/api/vod" && path!=="/api/vod/sources" && path!==PRIVATE_IMAGE_PATH)return null;
  requireMethod(request,["GET"]);
  const auth=await requireAuth(request,env);
  const p=new URL(request.url).searchParams;
  if(path===PRIVATE_IMAGE_PATH) {
    // The grant check happens before token/source validation so locked
    // users learn nothing about private sources or artwork URLs.
    const grantId=await requirePrivateGrant(env,auth);
    const grantBinding=await derivePrivacyGrantBinding(env,grantId);
    const target=await validatePrivateImageRequest(env,p,grantBinding,async (sourceId:string)=>{
      try{
        const resolved=await resolveCatalogue(sourceId,env,true);
        return typeof resolved!=="string";
      }catch{return false}
    });
    return fetchPrivateImage(target);
  }
  const privateMode=parsePrivateFlag(p);
  let privateGrantBinding="";
  if(path==="/api/vod/sources") {
    if(privateMode) await requirePrivateGrant(env,auth);
    return sourceDirectory(env, privateMode);
  }
  if(privateMode) {
    const grantId=await requirePrivateGrant(env,auth);
    privateGrantBinding=await derivePrivacyGrantBinding(env,grantId);
    if(!p.has("source")) {
      throw new HttpError(400,"private_source_required","隐私专区只支持指定来源浏览、搜索和详情");
    }
  }
  const id=p.get("id");
  const seed=p.get("relatedTo");
  if (p.has("source")) {
    const key = p.get("source") || "";
    const keyPattern = privateMode ? /^[xyz][a-z]$/ : /^[a-z]{2}$/;
    if (!keyPattern.test(key) || p.getAll("source").length !== 1 ||
        [id, seed].some(value => value !== null && !value.startsWith(key + "-"))) {
      throw new HttpError(400, "bad_vod", "片源与影片编号不一致");
    }
    if (!id && !seed) return browseSource(env, await resolveCatalogue(key, env, privateMode), p, privateMode, privateGrantBinding);
  } else if (p.has("category")) {
    throw new HttpError(400, "bad_category", "请先选择片源");
  }
  if(seed){
    const film=await one(seed,env,privateMode);
    const list=await related(film,env,privateMode);
    const sourceId=privateMode ? film.sourceId : "";
    const cards=privateMode
      ? await Promise.all(list.map(card=>rewritePrivateArtwork(env,card,sourceId,privateGrantBinding)))
      : list;
    return json({list:cards,more:false});
  }
  if(id){
    const film=await one(id,env,privateMode);
    const {items,...detail}=film;
    const payload=privateMode
      ? await rewritePrivateArtwork(env,detail,detail.sourceId,privateGrantBinding)
      : detail;
    return json({...payload,episodes:items.map(x=>x.label),related:[]});
  }
  const q=(p.get("q")||"").trim().slice(0,50);
  const cat=Number(p.get("cat")||0),sub=Number(p.get("sub")||0),page=Number(p.get("page")||1);
  if(![cat,sub,page].every(Number.isInteger)||cat<0||cat>4||sub<0||sub>=providers.iq.genres[cat].length||page<1||page>200)
    throw new HttpError(400,"bad_category","分类或页码无效");
  const [disabled, dynamicAll] = await Promise.all([disabledSources(env), availableDynamic(env)]);
  const overridden = overriddenBuiltins(dynamicAll);
  const active=sources.filter(src=>!disabled.includes(src)&&!overridden.has(src)&&(q||providers[src].genres[cat][sub])).sort((a,b)=>rank(a)-rank(b));
  const dynamic = q ? dynamicAll : [];
  const healthy=active.filter(src=>stats[src].retryAt<=Date.now());
  const jobs = (healthy.length ? healthy : active).map(src => () =>
    q ? searchMacCms(src, {keyword:q, page}) : load(src, {t:String(providers[src].genres[cat][sub]), pg:String(page)}));
  const healthyDynamic = dynamic.filter(source => (stats[source.id]?.retryAt ?? 0) <= Date.now());
  for (const source of (healthyDynamic.length ? healthyDynamic : dynamic)) {
    jobs.push(() => searchMacCms(source, {keyword:q, page}));
  }
  // Start each upstream timeout only once a slot is available. Preserve ranking
  // even when the upstream responses arrive in a different order.
  let cursor = 0;
  const results: Array<Awaited<ReturnType<typeof load>> | null> = [];
  async function drain() {
    while (cursor < jobs.length) {
      const index = cursor++;
      results[index] = await jobs[index]().catch(() => null);
    }
  }
  await Promise.all(Array.from({length: Math.min(6, jobs.length)}, drain));
  const good = results.filter(result => result !== null);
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
  return json({list:discover([...seen.values()],p),more:page<200&&good.some(g=>g.pages>page),partial:good.length<active.length+dynamic.length});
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
