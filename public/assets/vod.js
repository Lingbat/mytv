import {hlsPolicy} from './hls-policy.js';
import {normalizeDirectGrant} from './direct-media.js';
import {mountHgHubPanel} from './hghub-panel.js';
import {probeBackup,sourceHealth,bufferSeconds,backendHealthScore,compareHealthScore,pickPreferredAggregateEntry} from './vod-recovery.js';
import {canRecoverMedia} from './failover-match.js';
import {observePlayback} from './playback-baseline.js';
import {createAggregateView} from './aggregate-view.js';
import {FAVORITE_SOURCES} from './aggregate-settings.js';
import {createVodPicker,createCategoryPicker} from './vod-picker.js';
import {captureScrollAnchor,createStepHistory,scrollAnchorDelta,trackViewportInteraction} from './navigation.js';
import {enhancePlayer,consumeSleepPause} from './player.js';
import {recordHealth} from './health.js';
import {loadSourceMemory, preferredVodSource, rememberSource} from './source-memory.js';
import {shouldPrefetchNext, canSchedulePrefetch, forwardBufferedSeconds, nextEpisodePrefetchPolicy, prefetchNextEpisode, createPrefetchLoaders, isPrefetchUsable, findLevelIndex, PREFETCH_MAX_SEGMENTS, PREFETCH_MAX_BYTES, PREFETCH_MAX_MILLIS} from './prefetch.js';
import {createPeopleView} from './people.js';
import {createVodLibrary,sameWork,workIdFor,vodSourceRef} from './vod-library.js';
import {createPinEntry} from './pin-entry.js';
import {bindPrivacyLockLifecycle, createPrivacyAutoLockPreference} from './privacy-auto-lock.js';
import {createHghubLibraryClient, mountHghubLibraryActions} from './hghub-library.js';
import {createSessionCatalogCache} from './catalog-cache.js';
const genres = ['电影','电视剧','综艺','动漫','纪录片'];
const subgenres = [['动作','喜剧','剧情','科幻','爱情','悬疑'],['国产','港剧','韩剧','欧美','台剧','日剧'],['大陆','港台','日韩','欧美'],['国产','日本','欧美','动画电影'],['纪录片']];
const tabs = ['推荐',...genres,'榜单','追剧','收藏','历史'];
const clock = t => [Math.floor(t/3600),Math.floor(t/60)%60,Math.floor(t)%60].map(n=>String(n).padStart(2,'0')).join(':').replace(/^00:/,'');
const H='vodHistory',F='vodFav',G='vodGroup',Q='vodSearch',L='vodLine';
const text=x=>typeof x==='string';
const TUXIAOBEI_SOURCE='tuxiaobei';
const TUXIAOBEI_ORIGIN='https://resource-cdn.tuxiaobei.com';
const DIRECT_MEDIA_ERROR='当前来源为浏览器直连，媒体 CORS、HTTPS、格式或网络不支持；不会自动回退代理';
const DIRECT_GRANT_ERROR='当前来源为浏览器直连，播放凭据无效；不会自动回退代理';
const DIRECT_RENEW_INTERVAL_MS=45000;
const tuxiaobeiEnabled=()=>typeof document!=='undefined'&&document.documentElement?.dataset?.tuxiaobei==='1';
const tuxiaobeiDirectUrl=value=>{
  if(!text(value))return '';
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.origin!==TUXIAOBEI_ORIGIN||url.username||url.password||
      url.port||url.search||url.hash||!url.pathname.startsWith('/video/'))return '';
    const segments=url.pathname.slice('/video/'.length).split('/');
    if(!segments.length||segments.some(segment=>!segment||segment==='.'||segment==='..'||
      !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment)))return '';
    const file=segments[segments.length-1]||'';
    if(file.length<=4||!/\.mp4$/i.test(file))return '';
    return url.href;
  }catch{return ''}
};
const sourceIdOf=value=>{
  if(value&&text(value.sourceId)&&value.sourceId)return value.sourceId;
  const id=text(value)?value:(value&&typeof value==='object'?value.id:'');
  if(!text(id))return '';
  const cut=id.indexOf('-');
  const head=cut>0?id.slice(0,cut):id;
  return /^[a-z]{2}$/.test(head)?head:'';
};
const valid=v=>v&&text(v.id)&&text(v.name)&&Array.isArray(v.options)&&v.options.length&&v.options.every(o=>text(o?.id)&&text(o.source));
const title=name=>name.normalize('NFKC').replace(/\s+/g,'').toLowerCase();
const same=(a,b)=>sameWork(a,b);
const merge=(...options)=>Array.from(new Map(options.flat().map(o=>[o.id,o])).values()).slice(0,16);

// TMDB artwork is loaded through our same-origin proxy: some networks reset
// connections to image.tmdb.org, and session cookies must not go there. The
// DTO keeps absolute TMDB URLs; only the <img src> is rewritten after the same
// strict image-path check the Worker proxy applies.
export function tmdbArtworkUrl(value){
  const match=text(value)&&/^https:\/\/image\.tmdb\.org\/t\/p\/(w185|w300|w500|w780|w1280)\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:jpe?g|png|webp))$/i.exec(value);
  if(!match)return '';
  return '/api/vod/image?'+new URLSearchParams({size:match[1].toLowerCase(),file:match[2]}).toString();
}

const vodLists=createSessionCatalogCache({maxEntries:32});
const vodMetadata=createSessionCatalogCache({maxEntries:32});
const vodCardText=['id','sourceId','name','type','source','ratingSource','cast','director','status','note','year','area','language','weekday','duration','pubdate','desc'];
const vodCardNumbers=['typeId','rating','total','hits','hitsDay','hitsWeek','hitsMonth','updated','episodesCount'];
const tmdbText=['imdbId','mediaType','title','originalTitle','overview','tagline','releaseDate','originalLanguage'];
const tmdbNumbers=['tmdbId','rating','voteCount','runtime','seasons','episodes'];
const publicVodArt=/^https:\/\/(?:tu\.iqiyizyimg\.com|ikunpicvrfmn\.com|tu\.ikisfyigdaisasdad\.com|ynztctv\.com|www\.mdzypic\.com|img\.bdzyimg1\.com|hongniuzyimage\.com|(?:[a-z0-9-]+\.)?lzp\d+\.com)\/[\w./%-]+\.(?:jpe?g|png|webp|gif|avif)$/i;
const plainCatalogText=value=>text(value)&&value.length<=2_000&&!/\b(?:https?|ftp|rtmp|magnet|data):/i.test(value);

function catalogFields(row, strings, numbers=[], labels=[]){
  const result={};
  for(const key of strings)if(plainCatalogText(row?.[key]))result[key]=row[key];
  for(const key of numbers)if(Number.isFinite(row?.[key])||row?.[key]===null)result[key]=row[key];
  for(const key of labels)if(Array.isArray(row?.[key]))result[key]=row[key].filter(plainCatalogText);
  return result;
}

export function projectVodCatalog(data){
  if(!Array.isArray(data?.list)||typeof data.more!=='boolean'||data.partial||data.listingUnavailable)return;
  const list=[];
  for(const entry of data.list){
    if(!valid(entry)||!plainCatalogText(entry.id)||!plainCatalogText(entry.name))return;
    // A query, signature, proxy token or unrecognised poster must keep using
    // the normal response. Only public image paths are reusable.
    if(entry.pic&&(!text(entry.pic)||!publicVodArt.test(entry.pic)))return;
    const options=entry.options.map(option=>catalogFields(option,['id','sourceId','source'],['episodesCount','updated']));
    if(options.some(option=>!option.id||!text(option.source)))return;
    list.push({...catalogFields(entry,vodCardText,vodCardNumbers,['genres','actors']),pic:entry.pic||'',options});
  }
  const result={list,more:data.more,partial:false};
  if(Array.isArray(data.categories)){
    const categories=data.categories.map(category=>catalogFields(category,['id','name','parentId']));
    if(categories.some(category=>!category.id||!category.name))return;
    result.categories=categories;
  }
  return result;
}

export function projectVodMetadata(data){
  const meta=data?.meta;
  if(data?.enabled!==true||data.matched!==true||!['movie','tv'].includes(meta?.mediaType)||!Number.isSafeInteger(meta.tmdbId))return;
  const image=value=>tmdbArtworkUrl(value)?value:'';
  const videoId=trailerVideoId(meta.trailer?.url);
  return {enabled:true,matched:true,meta:{
    ...catalogFields(meta,tmdbText,tmdbNumbers,['genres','countries','directors','writers']),
    poster:image(meta.poster),backdrop:image(meta.backdrop),
    cast:Array.isArray(meta.cast)?meta.cast.map(person=>({...catalogFields(person,['name','character']),profile:image(person?.profile)})):[],
    similar:Array.isArray(meta.similar)?meta.similar.map(item=>({...catalogFields(item,['title','originalTitle','mediaType','year','overview'],['tmdbId','rating']),poster:image(item?.poster)})):[],
    trailer:videoId?{...catalogFields(meta.trailer,['name']),videoId}:null,
  }};
}

function trailerVideoId(url){
  return text(url)?/^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/.exec(url)?.[1]:undefined;
}

export function readVodCatalogShelf(cache,url,request,{onCached}={}){
  // A warm category can paint immediately. Its discovery sections consume
  // only the new response, even when the old category is still within TTL.
  if(onCached){
    const cached=cache.get(url);
    if(cached!==undefined)onCached(cached);
  }
  return cache.load(url,request,{fresh:Boolean(onCached),project:projectVodCatalog});
}

function summary(v,options){
  const {id,name,pic,year,type,area,note,updated}=v;
  const normalizedOptions=options.map(({id,source,sourceId})=>({id,source,sourceId:sourceIdOf({id,sourceId})}));
  return {id,workId:workIdFor(v,normalizedOptions[0]?vodSourceRef(normalizedOptions[0]):undefined),sourceId:sourceIdOf(v),name,pic,year,type,area,note,updated,rating:v.rating,ratingSource:v.ratingSource,genres:v.genres?.slice(0,6),actors:v.actors?.slice(0,6),status:v.status,weekday:v.weekday,externalIds:v.externalIds,ratings:v.ratings,options:normalizedOptions,playId:id};
}

const FILTER_KEYS=['type','genres','year','area','status','source','actors','director','minimum','sort'];
const FOCUS_DATA_KEYS=['vodId','vodTab','vodSource','vodEpisode','vodPager','vodAction','vodFilter','vodKey'];

function snapshotItem(item){
  if(!item||typeof item!=='object'||!text(item.id)||!text(item.name))return null;
  const options=(Array.isArray(item.options)?item.options:[])
    .filter(o=>o&&text(o.id)&&text(o.source))
    .slice(0,16)
    .map(o=>({id:o.id,source:o.source,sourceId:sourceIdOf(o)}));
  const plugins=(Array.isArray(item.plugins)?item.plugins:[])
    .filter(p=>p&&text(p.sourceId)&&text(p.itemId))
    .slice(0,16)
    .map(p=>({
      sourceId:String(p.sourceId).slice(0,160),
      pluginId:text(p.pluginId)?String(p.pluginId).slice(0,128):'',
      itemId:String(p.itemId).slice(0,160),
    }));
  return {
    id:item.id,playId:text(item.playId)?item.playId:item.id,sourceId:sourceIdOf(item),name:item.name,
    pic:text(item.pic)?item.pic:'',year:text(item.year)?item.year:'',type:text(item.type)?item.type:'',
    area:text(item.area)?item.area:'',note:text(item.note)?item.note:'',updated:Number(item.updated)||0,
    rating:Number(item.rating)||0,ratingSource:text(item.ratingSource)?item.ratingSource:'',
    status:text(item.status)?item.status:'',weekday:text(item.weekday)?item.weekday:'',
    genres:Array.isArray(item.genres)?item.genres.filter(text).slice(0,6):[],
    actors:Array.isArray(item.actors)?item.actors.filter(text).slice(0,6):[],
    cast:text(item.cast)?item.cast:'',director:text(item.director)?item.director:'',
    desc:text(item.desc)?item.desc.slice(0,4000):'',language:text(item.language)?item.language:'',
    duration:text(item.duration)?item.duration:'',pubdate:text(item.pubdate)?item.pubdate:'',
    options:options.length?options:[{id:item.id,source:text(item.source)?item.source:'',sourceId:sourceIdOf(item)}],
    plugins,
  };
}

function snapshotFilter(value){
  const out={};
  if(!value||typeof value!=='object')return out;
  for(const key of FILTER_KEYS){
    const raw=value[key];
    if(typeof raw==='string')out[key]=raw.slice(0,120);
    else if(typeof raw==='number'&&Number.isFinite(raw))out[key]=raw;
  }
  return out;
}

function captureFocus(node){
  if(!node||typeof node!=='object')return null;
  const tag=typeof node.tagName==='string'?node.tagName.toLowerCase():'';
  if(!tag||tag==='body')return null;
  const info={tag};
  const ds=node.dataset||{};
  for(const key of FOCUS_DATA_KEYS)if(text(ds[key])&&ds[key]){info[key]=ds[key];break;}
  const aria=node.getAttribute?.('aria-label');
  if(text(aria)&&aria)info.ariaLabel=aria.slice(0,80);
  if(!FOCUS_DATA_KEYS.some(key=>text(info[key]))&&!info.ariaLabel){
    const title=node.getAttribute?.('title');
    if(text(title)&&title)info.title=title.slice(0,120);
    else {
      const content=typeof node.textContent==='string'?node.textContent.replace(/\s+/g,' ').trim().slice(0,50):'';
      if(content)info.text=content;
    }
  }
  return info;
}

function findFocusTarget(rootEl,info){
  if(!rootEl||!info||typeof info!=='object'||typeof rootEl.querySelectorAll!=='function')return null;
  const nodes=rootEl.querySelectorAll('button,input,select,a');
  for(const node of nodes){
    if(text(info.tag)&&typeof node.tagName==='string'&&node.tagName.toLowerCase()!==info.tag)continue;
    let ok=true;
    for(const key of FOCUS_DATA_KEYS){
      if(text(info[key])&&String(node.dataset?.[key]??'')!==info[key])ok=false;
    }
    if(!ok)continue;
    if(text(info.ariaLabel)&&node.getAttribute?.('aria-label')!==info.ariaLabel)continue;
    if(text(info.title)&&node.getAttribute?.('title')!==info.title)continue;
    if(text(info.text)&&String(node.textContent||'').replace(/\s+/g,' ').trim()!==info.text)continue;
    return node;
  }
  return null;
}

/* --------------------------------------------------------------------------
 * Discovery algorithms. These are pure (no DOM, window or sync access) so the
 * same code can run in the page and in unit tests.
 * ------------------------------------------------------------------------ */
const num=v=>Number.isFinite(Number(v))?Number(v):0;
const lower=x=>text(x)?x.trim().normalize('NFKC').toLowerCase():'';
const cleanList=v=>Array.isArray(v)?v.filter(x=>text(x)&&x.trim()):[];
const labelList=v=>{
  const rows=Array.isArray(v)?v:text(v)?String(v).split(/[、,，/|;；]+/):[];
  return [...new Set(rows.map(lower).filter(Boolean))];
};
const namesOf=v=>labelList(v);
let dayFormat;
export function shanghaiDay(ms){
  if(!Number.isFinite(ms))return '';
  dayFormat||=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
  const parts=dayFormat.formatToParts(new Date(ms));
  const part=type=>parts.find(p=>p.type===type)?.value||'';
  return part('year')+'-'+part('month')+'-'+part('day');
}
const idsOf=v=>{
  const ids=new Set();
  if(text(v?.id))ids.add(v.id);
  if(text(v?.playId))ids.add(v.playId);
  if(Array.isArray(v?.options))for(const o of v.options)if(text(o?.id))ids.add(o.id);
  return ids;
};
// Same title, year and kind; never merge different seasons/remakes/types.
export function titleKey(v){
  if(!v||!text(v.name)||!v.name.trim())return text(v?.id)?v.id:'';
  if(!/^\d{4}$/.test(text(v.year)?v.year:'')||!text(v.type)||!v.type.trim())return text(v.id)?v.id:'';
  const kind=/综艺/.test(v.type)?"show":/动漫|动画/.test(v.type)?"anime":/纪录|记录/.test(v.type)?"doc":/剧$/.test(v.type)?"tv":/片$|电影/.test(v.type)?"movie":v.type;
  return JSON.stringify([title(v.name),v.year.trim(),kind]);
}
const sameFilm=(a,b)=>{
  if(!a||!b)return false;
  const left=idsOf(a),right=idsOf(b);
  for(const id of left)if(right.has(id))return true;
  const na=text(a.name)&&a.name.trim()?title(a.name):'',nb=text(b.name)&&b.name.trim()?title(b.name):'';
  return !!na&&na===nb;
};
const joinLabels=(left,right)=>{
  const rows=[...(Array.isArray(left)?left:text(left)?String(left).split(/[、,，/|;；]+/):[]),
    ...(Array.isArray(right)?right:text(right)?String(right).split(/[、,，/|;；]+/):[])];
  const seen=new Set(),out=[];
  for(const name of rows){
    const key=lower(name);
    if(!key||seen.has(key))continue;
    seen.add(key);out.push(name.trim());
  }
  return out.join('、');
};
function mergeCard(a,b){
  const options=[...(Array.isArray(a.options)?a.options:[])];
  for(const o of Array.isArray(b.options)?b.options:[])if(o&&text(o.id)&&!options.some(x=>x.id===o.id))options.push(o);
  a.options=options.slice(0,16);
  for(const key of ['pic','backdrop','trailer','area','language','pubdate','duration','weekday','desc','type','year','note','status'])if(!a[key]&&b[key])a[key]=b[key];
  if(!(num(a.rating)>0)&&num(b.rating)>0){a.rating=b.rating;a.ratingSource=b.ratingSource}
  a.genres=[...new Set([...cleanList(a.genres),...cleanList(b.genres)])].slice(0,16);
  a.actors=[...new Set([...cleanList(a.actors),...cleanList(b.actors)])].slice(0,18);
  a.director=joinLabels(a.director,b.director);
  a.cast=joinLabels(a.cast,b.cast);
  if(num(b.updated)>num(a.updated)){a.updated=b.updated;if(b.note)a.note=b.note;if(b.status)a.status=b.status}
  for(const key of ['hits','hitsDay','hitsWeek','hitsMonth'])a[key]=Math.max(num(a[key]),num(b[key]));
}
// Merge cards from several category pages. Titles that the backend already
// merged keep one option per source; cards sharing a source id always merge.
export function mergeCandidates(items){
  const merged=new Map(),byOption=new Map();
  const register=(key,item)=>{
    for(const id of idsOf(item))if(!byOption.has(id))byOption.set(id,key);
  };
  for(const raw of Array.isArray(items)?items:[]){
    if(!raw||!text(raw.id)||!text(raw.name))continue;
    let key=titleKey(raw);
    if(!merged.has(key)){
      for(const id of idsOf(raw)){
        const found=byOption.get(id);
        if(found&&merged.has(found)){key=found;break}
      }
    }
    const item={...raw,options:(Array.isArray(raw.options)?raw.options:[]).filter(o=>o&&text(o.id)).map(o=>({...o}))};
    const current=merged.get(key);
    if(!current)merged.set(key,item);
    else mergeCard(current,item);
    register(key,current||item);
  }
  return [...merged.values()];
}
// Updated timestamps are seconds; `now` is milliseconds (Date.now()).
export function todayUpdates(pool,now=Date.now(),limit=6){
  const day=shanghaiDay(now);
  if(!day)return [];
  return (Array.isArray(pool)?pool:[]).filter(v=>v&&num(v.updated)>0&&shanghaiDay(num(v.updated)*1000)===day)
    .sort((a,b)=>num(b.updated)-num(a.updated)).slice(0,limit);
}
export function weeklyHot(pool,limit=6){
  return (Array.isArray(pool)?pool:[]).filter(v=>v&&num(v.hitsWeek)>0)
    .sort((a,b)=>num(b.hitsWeek)-num(a.hitsWeek)||num(b.hits)-num(a.hits)||num(b.updated)-num(a.updated)).slice(0,limit);
}
// Prefer ratings >= 8; when fewer than `limit` clear the bar, fill the remaining
// slots with the best other positive ratings (still ordered by rating then hits).
export function topRated(pool,limit=6){
  return (Array.isArray(pool)?pool:[]).filter(v=>v&&num(v.rating)>0)
    .sort((a,b)=>num(b.rating)-num(a.rating)||num(b.hits)-num(a.hits)||num(b.updated)-num(a.updated)).slice(0,limit);
}
export function latestWatched(rows){
  return (Array.isArray(rows)?rows:[]).find(v=>v&&text(v.name)&&v.name.trim())||null;
}
// Affinity: type 3, each shared genre 2, each shared actor 4, shared director 5,
// same area 1. Same-name or same-release candidates are never recommended.
export function becauseYouWatched(pool,seedOrHistory,limit=6){
  const seed=Array.isArray(seedOrHistory)?latestWatched(seedOrHistory):seedOrHistory;
  if(!seed||!text(seed.name)||!seed.name.trim())return [];
  const seedIds=idsOf(seed),seedName=title(seed.name),seedType=lower(seed.type),seedArea=lower(seed.area);
  const seedGenres=namesOf(seed.genres),seedActors=namesOf(seed.actors),seedDirectors=namesOf(seed.director);
  const seen=new Set(),ranked=[];
  for(const v of Array.isArray(pool)?pool:[]){
    if(!v||!text(v.id)||!text(v.name))continue;
    if([...idsOf(v)].some(id=>seedIds.has(id)))continue;
    if(title(v.name)===seedName)continue;
    const key=titleKey(v);
    if(seen.has(key))continue;
    let score=0;
    if(seedType&&lower(v.type)===seedType)score+=3;
    score+=namesOf(v.genres).filter(g=>seedGenres.includes(g)).length*2;
    score+=namesOf(v.actors).filter(a=>seedActors.includes(a)).length*4;
    score+=namesOf(v.director).filter(d=>seedDirectors.includes(d)).length*5;
    if(seedArea&&lower(v.area)===seedArea)score+=1;
    if(!(score>0))continue;
    seen.add(key);ranked.push([v,score]);
  }
  ranked.sort((a,b)=>b[1]-a[1]||num(b[0].hits)-num(a[0].hits)||num(b[0].updated)-num(a[0].updated));
  return ranked.slice(0,limit).map(row=>row[0]);
}
// The original "猜你喜欢" affinity (type 4 / area 1 / genres 3 / actors 2 per
// previous film, decaying with its recency), with seen titles excluded.
export function guessYouLike(pool,prior,limit=6){
  const rows=Array.isArray(prior)?prior.filter(v=>v&&typeof v==='object'):[];
  if(!rows.length)return [];
  const seen=new Set(),ranked=[];
  for(const v of Array.isArray(pool)?pool:[]){
    if(!v||!text(v.id)||!text(v.name))continue;
    if(rows.some(p=>sameFilm(v,p)))continue;
    const key=titleKey(v);
    if(seen.has(key))continue;
    const type=lower(v.type),area=lower(v.area),genres=namesOf(v.genres),actors=namesOf(v.actors);
    let score=0;
    rows.forEach((p,i)=>{
      let n=0;
      if(p.type&&type===lower(p.type))n+=4;
      if(p.area&&area===lower(p.area))n+=1;
      if(namesOf(p.genres).some(g=>genres.includes(g)))n+=3;
      if(namesOf(p.actors).some(a=>actors.includes(a)))n+=2;
      score+=n/(1+i/10);
    });
    if(!(score>0))continue;
    seen.add(key);ranked.push([v,score]);
  }
  ranked.sort((a,b)=>b[1]-a[1]||num(b[0].hits)-num(a[0].hits)||num(b[0].updated)-num(a[0].updated));
  return ranked.slice(0,limit).map(row=>row[0]);
}
export const PRIVACY_IDLE_OPTIONS = [5, 15, 30, 60];
export const PRIVACY_DEFAULT_IDLE_MINUTES = 15;

const EVENT_STORAGE_KEY = 'mytv.privacy.events.v1';
const BROADCAST_CHANNEL = 'mytv-privacy-v1';
const TOUCH_INTERVAL_MS = 15000;
const PIN_PATTERN = /^\d{6}$/;

let sharedState = {
  pinSet: false,
  unlocked: false,
  expiresAt: 0,
  remainingMs: 0,
  idleMinutes: PRIVACY_DEFAULT_IDLE_MINUTES,
  loaded: false,
};
const sharedListeners = new Set();

function rawStatusObject(raw) {
  if (!raw || typeof raw !== 'object') return {};
  if (raw.privacy && typeof raw.privacy === 'object' && !Array.isArray(raw.privacy)) return raw.privacy;
  if (raw.status && typeof raw.status === 'object' && !Array.isArray(raw.status)) return raw.status;
  return raw;
}

function asTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function durationFromFields(source) {
  if (!source || typeof source !== 'object') return 0;
  const msFields = [source.remainingMs, source.remaining_ms, source.ttlMs];
  for (const value of msFields) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const secondFields = [
    source.remainingSeconds, source.remaining_seconds, source.ttlSeconds,
    source.expiresIn, source.expires_in,
  ];
  for (const value of secondFields) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n * 1000;
  }
  return 0;
}

function hasDurationField(source) {
  if (!source || typeof source !== 'object') return false;
  return [
    source.remainingMs, source.remaining_ms, source.ttlMs,
    source.remainingSeconds, source.remaining_seconds, source.ttlSeconds,
    source.expiresIn, source.expires_in,
  ].some(value => value !== undefined && value !== null && value !== '');
}

function idleMinutesFrom(source) {
  const raw = Number(source && (source.idleMinutes ?? source.idleTimeoutMinutes ?? source.autoLockMinutes));
  return PRIVACY_IDLE_OPTIONS.includes(raw) ? raw : PRIVACY_DEFAULT_IDLE_MINUTES;
}

/** Normalize the public /api/privacy status shape without retaining secrets. */
export function normalizePrivacyStatus(raw, now = Date.now()) {
  const source = rawStatusObject(raw);
  const unlockedRaw = source.unlocked ?? source.privateUnlocked ?? source.isUnlocked;
  let unlocked = unlockedRaw === true;
  const pinRaw = source.pinSet ?? source.hasPin ?? source.pinConfigured ?? source.requiresPin ??
    source.configured ?? source.isSet;
  let pinSet = pinRaw === true || (pinRaw !== false && unlocked);
  if (raw && typeof raw === 'object' && raw.pinSet === true) pinSet = true;
  if (unlockedRaw === undefined && pinSet && (source.locked === false || source.isLocked === false)) {
    unlocked = true;
  }

  const idleMinutes = idleMinutesFrom(source);
  const rawExpiresAt = source.expiresAt ?? source.expires_at ?? source.unlockExpiresAt ??
    source.privateExpiresAt ?? source.validUntil ?? source.expires;
  let expiresAt = asTimestamp(rawExpiresAt);
  const durationMs = durationFromFields(source);
  if (!expiresAt && durationMs > 0) expiresAt = now + durationMs;
  if (unlocked && !expiresAt && hasDurationField(source) && durationMs <= 0) unlocked = false;
  if (unlocked && !expiresAt) expiresAt = now + idleMinutes * 60000;
  if (expiresAt && now >= expiresAt) unlocked = false;
  if (unlocked) pinSet = true;

  return {
    pinSet,
    unlocked,
    expiresAt: unlocked ? expiresAt : 0,
    remainingMs: unlocked ? Math.max(0, expiresAt - now) : 0,
    idleMinutes,
    loaded: true,
  };
}

export function isPrivacyStatusValid(status, now = Date.now()) {
  return Boolean(status && status.pinSet && status.unlocked && Number(status.expiresAt) > now);
}

export function formatPrivacyRemaining(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  const pad = value => String(value).padStart(2, '0');
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export function getPrivacySnapshot() {
  const next = {...sharedState};
  if (next.unlocked && !(next.expiresAt > Date.now())) {
    next.unlocked = false;
    next.expiresAt = 0;
    next.remainingMs = 0;
  }
  return next;
}

export function subscribePrivacy(listener) {
  if (typeof listener !== 'function') return () => {};
  sharedListeners.add(listener);
  return () => sharedListeners.delete(listener);
}

function publishSharedStatus(status) {
  sharedState = {
    pinSet: Boolean(status.pinSet),
    unlocked: Boolean(status.unlocked && status.expiresAt > Date.now()),
    expiresAt: status.unlocked ? Number(status.expiresAt) || 0 : 0,
    remainingMs: status.unlocked ? Math.max(0, (Number(status.expiresAt) || 0) - Date.now()) : 0,
    idleMinutes: PRIVACY_IDLE_OPTIONS.includes(Number(status.idleMinutes))
      ? Number(status.idleMinutes) : PRIVACY_DEFAULT_IDLE_MINUTES,
    loaded: status.loaded !== false,
  };
  const snapshot = getPrivacySnapshot();
  for (const listener of [...sharedListeners]) {
    try { listener(snapshot); } catch { /* A view listener must not break privacy state. */ }
  }
}

/** Drop local unlock state after a forbidden or cross-tab lock, without sending a request. */
export function clearPrivacyAccess() {
  publishSharedStatus({...getPrivacySnapshot(), unlocked: false, expiresAt: 0, remainingMs: 0, loaded: true});
}

export function broadcastPrivacyLock() {
  if (typeof window === 'undefined') return;
  const payload = {type: 'lock', at: Date.now(), id: eventNonce()};
  try {
    const BroadcastChannelImpl = window.BroadcastChannel || globalThis.BroadcastChannel;
    if (typeof BroadcastChannelImpl === 'function') {
      const channel = new BroadcastChannelImpl(BROADCAST_CHANNEL);
      try { channel.postMessage?.(payload); } catch { /* best effort */ }
      try { channel.close?.(); } catch { /* ignore */ }
    }
  } catch { /* BroadcastChannel may be unavailable or disabled. */ }
  try {
    const storage = window.localStorage;
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(EVENT_STORAGE_KEY, JSON.stringify(payload));
      if (typeof storage.removeItem === 'function') storage.removeItem(EVENT_STORAGE_KEY);
    }
  } catch { /* Storage may be disabled; broadcast carries no sensitive data. */ }
}

export function validatePrivacyPin(pin) {
  return typeof pin === 'string' && PIN_PATTERN.test(pin);
}

export async function unlockPrivacyPin(api, pin, options = {}) {
  if (!validatePrivacyPin(pin)) throw new Error('PIN 必须为六位数字。');
  if (options.signal && options.signal.aborted) {
    throw Object.assign(new Error('unlock aborted'), {name: 'AbortError'});
  }
  const init = {method: 'POST', body: {action: 'unlock', pin}, redirectOn401: false};
  if (options.signal) init.signal = options.signal;
  let data;
  try {
    data = await api('/api/privacy', init);
  } catch (err) {
    if (err && err.status === 401) {
      throw Object.assign(new Error((err && err.message) || 'PIN 不正确，或当前无法解锁。'), {
        status: 403,
        cause: err,
      });
    }
    throw err;
  }
  if (options.signal && options.signal.aborted) {
    throw Object.assign(new Error('unlock aborted'), {name: 'AbortError'});
  }
  const now = Date.now();
  const source = rawStatusObject(data);
  const hasExplicitUnlock = typeof source.unlocked === 'boolean' || typeof data?.unlocked === 'boolean';
  let next = normalizePrivacyStatus(data, now);
  if (!hasExplicitUnlock) {
    next = {
      ...next,
      pinSet: true,
      unlocked: true,
      expiresAt: now + (next.remainingMs || next.idleMinutes * 60000),
      remainingMs: next.remainingMs || next.idleMinutes * 60000,
      loaded: true,
    };
  }
  if (!isPrivacyStatusValid(next, now)) throw new Error('解锁状态无效，请重试。');
  publishSharedStatus(next);
  return getPrivacySnapshot();
}

export async function setupPrivacyPin(api, {password, pin, idleMinutes} = {}) {
  if (typeof password !== 'string' || !password) throw new Error('请输入当前登录密码。');
  if (!validatePrivacyPin(pin)) throw new Error('PIN 必须为六位数字。');
  const idle = Number(idleMinutes);
  if (!PRIVACY_IDLE_OPTIONS.includes(idle)) throw new Error('空闲时长只能选择 5、15、30 或 60 分钟。');
  try {
    await api('/api/privacy', {
      method: 'POST',
      body: {action: 'setup', password, pin, idleMinutes: idle},
      redirectOn401: false,
    });
  } catch (err) {
    if (err && err.status === 401) {
      throw Object.assign(new Error((err && err.message) || '当前登录密码不正确，或当前无法设置隐私 PIN。'), {
        status: 403,
        cause: err,
      });
    }
    throw err;
  }
  publishSharedStatus({
    pinSet: true,
    unlocked: false,
    expiresAt: 0,
    remainingMs: 0,
    idleMinutes: idle,
    loaded: true,
  });
  broadcastPrivacyLock();
  return getPrivacySnapshot();
}

export function sendPrivacyLock(api, {keepalive = false} = {}) {
  clearPrivacyAccess();
  try {
    return Promise.resolve(api('/api/privacy', {
      method: 'POST',
      body: {action: 'lock'},
      keepalive: Boolean(keepalive),
      redirectOn401: false,
    })).then(() => true).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

function eventNonce() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch { /* fall through to a non-sensitive event marker */ }
  return String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
}

function publishLockSignal(win, channel) {
  const payload = {type: 'lock', at: Date.now(), id: eventNonce()};
  try { channel?.postMessage?.(payload); } catch { /* Cross-tab notification is best effort. */ }
  try {
    const storage = win && win.localStorage;
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(EVENT_STORAGE_KEY, JSON.stringify(payload));
      if (typeof storage.removeItem === 'function') storage.removeItem(EVENT_STORAGE_KEY);
    }
  } catch { /* Storage may be disabled; never retain sensitive data here. */ }
}

function isLockPayload(value) {
  if (!value || typeof value !== 'object') return false;
  return value.type === 'lock';
}

function safeRemove(node) {
  try { node?.remove?.(); } catch { /* ignore detached element */ }
}

function clip(value, limit = 160) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function normalizedPrivateSources(payload) {
  const raw = Array.isArray(payload) ? payload
    : (payload && typeof payload === 'object' && Array.isArray(payload.sources) ? payload.sources : []);
  const seen = new Set();
  const rows = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;
    if (item.privateEnabled === false) continue;
    if (item.rating === 'unknown' || item.rating === 'general') continue;
    seen.add(id);
    rows.push({
      id,
      name: clip(item.name, 80) || id,
      rating: typeof item.rating === 'string' ? item.rating : '',
      privateEnabled: item.privateEnabled === true || item.privateEnabled === undefined,
    });
  }
  return rows;
}

function normalizedPrivateList(payload) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const list = Array.isArray(src.list) ? src.list.filter(item => item && typeof item === 'object' &&
    typeof item.id === 'string' && item.id.trim() && typeof item.name === 'string') : [];
  const categories = Array.isArray(src.categories) ? src.categories.filter(item =>
    item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) : [];
  return {
    list,
    categories: categories.map(item => ({
      id: item.id,
      name: clip(item.name, 80) || item.id,
    })),
    more: src.more === true,
    partial: src.partial === true,
    listingUnavailable: src.listingUnavailable === true,
  };
}

/**
 * Mount the VOD privacy entry, unlock UI and the isolated single-source zone.
 * The module never uses normal VOD history/favorites/search/sync/remote/health/TMDB/prefetch.
 */
export function mountPrivateVod(options = {}) {
  const {root, container, toggleContainer = null, h, api, normalNodes = []} = options;
  if (!root || typeof root.append !== 'function') throw new TypeError('mountPrivateVod 需要点播页容器');
  if (!container || typeof container.append !== 'function') throw new TypeError('mountPrivateVod 需要隐私入口容器');
  const toggleHost = toggleContainer || container;
  if (!toggleHost || typeof toggleHost.append !== 'function') throw new TypeError('mountPrivateVod 需要隐私开关容器');
  if (typeof h !== 'function') throw new TypeError('mountPrivateVod 需要 DOM 创建函数');
  if (typeof api !== 'function') throw new TypeError('mountPrivateVod 需要请求接口');

  const doc = options.documentRef || (typeof document !== 'undefined' ? document : null);
  const win = options.windowRef || (typeof window !== 'undefined' ? window : doc?.defaultView || null);
  let preferenceStorage = null;
  try { preferenceStorage = win?.localStorage || null; } catch { /* storage may be blocked by browser policy */ }
  const autoLockPreference = createPrivacyAutoLockPreference(preferenceStorage, options.userId);
  const enhance = typeof options.enhancePlayerImpl === 'function' ? options.enhancePlayerImpl : enhancePlayer;
  const onEnterPrivate = typeof options.onEnterPrivate === 'function' ? options.onEnterPrivate : null;
  const onLeavePrivate = typeof options.onLeavePrivate === 'function' ? options.onLeavePrivate : null;
  const onLocked = typeof options.onLocked === 'function' ? options.onLocked : null;
  const stopHub = typeof options.stopHub === 'function' ? options.stopHub : null;
  const BroadcastChannelImpl = options.BroadcastChannelImpl ||
    (typeof globalThis.BroadcastChannel === 'function' ? globalThis.BroadcastChannel : null);

  let destroyed = false;
  let state = normalizePrivacyStatus(null);
  let stateLoaded = false;
  let statusError = '';
  let dialogEl = null;
  let dialogFocusEl = null;
  let pinInputEl = null;
  let expiryTimer = null;
  let statusEpoch = 0;
  let statusController = null;
  let unlockController = null;
  let generation = 0;
  let privateController = null;
  let progressController = null;
  let touchController = null;
  let touchInFlight = false;
  let lastTouchAt = 0;
  let privateActive = false;
  let normalSavedHidden = null;
  let channel = null;
  let channelHandler = null;
  const lifecycleCleanups = [];

  let selectedSource = '';
  let privateSources = [];
  let category = '';
  let query = '';
  let page = 1;
  let listData = null;
  let detailData = null;
  let sourceSelect = null;
  let searchInput = null;
  let messageEl = null;
  let contentEl = null;
  let zoneTitleEl = null;
  let activeVideo = null;
  let activeStatusEl = null;
  let activeEnhancerDispose = null;
  let activeHls = null;
  let lease = null;
  let playSequence = 0;
  let mediaListenerCleanups = [];
  const privateImages = new Set();

  // 0.9.1.3 private-space state lives only inside this mount and is cleared on lock.
  const PRIVATE_SPACE_PATH = '/api/privacy/space';
  const PRIVATE_SPACE_META_PATH = '/api/privacy/space/meta';
  let spaceSettings = defaultPrivateSpaceSettings();
  let spaceLoaded = false;
  let spaceLoadFailed = false;
  let spaceLoading = null;
  let spacePanel = 'browse';
  let spaceFavorites = [];
  let spaceHistory = [];
  let spaceProgress = [];
  let spaceSearches = [];
  let incognito = false;
  let spaceTabsEl = null;
  let favoriteButtonEl = null;
  let thirdPartyMetaEl = null;
  let thirdPartyMetaData = null;
  let thirdPartyMetaToken = 0;
  let detailFavorite = false;
  let detailReturnPanel = 'browse';
  let pendingResume = null;
  let activePlaybackMeta = null;
  let lastProgressSaveAt = 0;
  let suppressPrivateWrites = false;

  const entryButton = h('button', {
    type: 'button',
    class: 'vprivacy-entry',
    role: 'switch',
    'aria-checked': 'false',
    'aria-label': '隐私模式',
    'aria-controls': 'vprivacy-zone',
    'aria-describedby': 'vprivacy-status',
    'aria-busy': 'true',
    title: '正在读取隐私状态…',
    on: {click: () => togglePrivacy()},
  },
  h('span', {class: 'vprivacy-switch-icon', 'aria-hidden': 'true'},
    h('span', {class: 'vprivacy-switch-shackle'})),
  h('span', {class: 'vprivacy-entry-label'}, '隐私'),
  h('span', {class: 'vprivacy-switch-track', 'aria-hidden': 'true'},
    h('span', {class: 'vprivacy-switch-knob'})));
  const statusText = h('span', {
    id: 'vprivacy-status',
    class: 'vprivacy-status',
    role: 'status',
    'aria-live': 'polite',
  }, '正在读取隐私状态…');
  const bar = h('div', {class: 'vprivacy-switch'}, entryButton, statusText);
  const zone = h('section', {
    id: 'vprivacy-zone',
    class: 'vprivate',
    'aria-label': '隐私专区',
    hidden: true,
  });

  if (toggleHost === container) {
    container.append(bar, zone);
  } else {
    toggleHost.append(bar);
    container.append(zone);
  }

  function isAuthorized(now = Date.now()) {
    return isPrivacyStatusValid(state, now);
  }

  function defaultPrivateSpaceSettings() {
    return {historySync: false, progressSync: false, searchSync: false, metadataOptIn: false};
  }

  function normalizedSpaceSettings(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
      historySync: source.historySync === true,
      progressSync: source.progressSync === true,
      searchSync: source.searchSync === true,
      metadataOptIn: source.metadataOptIn === true,
    };
  }

  function normalizedSpaceRecord(raw, kind) {
    if (!raw || typeof raw !== 'object' || !text(raw.itemId) || !raw.itemId) return null;
    const updatedAt = Number(raw.updatedAt) || 0;
    if (kind === 'search') {
      if (!text(raw.sourceId) || !text(raw.query)) return null;
      return {
        itemId: clip(raw.itemId, 512),
        sourceId: raw.sourceId,
        sourceName: text(raw.sourceName) ? clip(raw.sourceName, 80) : '',
        query: clip(raw.query, 80),
        updatedAt,
      };
    }
    if (!text(raw.id) || !text(raw.sourceId) || !raw.id || !raw.sourceId) return null;
    const out = {
      itemId: clip(raw.itemId, 512),
      id: raw.id,
      sourceId: raw.sourceId,
      sourceName: text(raw.sourceName) ? clip(raw.sourceName, 80) : '',
      name: text(raw.name) && raw.name.trim() ? clip(raw.name, 160) : '隐私影片',
      year: text(raw.year) ? clip(raw.year, 8) : '',
      type: text(raw.type) ? clip(raw.type, 40) : '',
      updatedAt,
    };
    if (kind === 'favorite') {
      out.addedAt = Number(raw.addedAt) || updatedAt;
    } else if (kind === 'history' || kind === 'progress') {
      const episode = Number(raw.episodeIndex);
      out.episodeIndex = Number.isInteger(episode) && episode >= 0 ? episode : 0;
      out.episodeLabel = text(raw.episodeLabel) ? clip(raw.episodeLabel, 120) : '';
      if (kind === 'history') out.watchedAt = Number(raw.watchedAt) || updatedAt;
      else {
        out.time = Number.isFinite(Number(raw.time)) ? Math.max(0, Number(raw.time)) : 0;
        out.duration = Number.isFinite(Number(raw.duration)) ? Math.max(0, Number(raw.duration)) : 0;
      }
    }
    return out;
  }

  function normalizedSpaceList(raw, kind) {
    if (!Array.isArray(raw)) return [];
    const limit = kind === 'progress' ? 500 : (kind === 'search' ? 50 : 200);
    return raw.map(item => normalizedSpaceRecord(item, kind)).filter(Boolean).slice(0, limit);
  }

  function applySpaceState(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const items = source.items && typeof source.items === 'object' ? source.items : {};
    spaceSettings = normalizedSpaceSettings(source.settings);
    spaceFavorites = normalizedSpaceList(items.favorite, 'favorite');
    spaceHistory = normalizedSpaceList(items.history, 'history');
    spaceProgress = normalizedSpaceList(items.progress, 'progress');
    spaceSearches = normalizedSpaceList(items.search, 'search');
    spaceLoaded = true;
    spaceLoadFailed = false;
  }

  function resetPrivateSpaceMemory() {
    try { progressController?.abort?.(); } catch { /* ignore stale progress abort */ }
    progressController = null;
    spaceSettings = defaultPrivateSpaceSettings();
    spaceLoaded = false;
    spaceLoadFailed = false;
    spaceLoading = null;
    spacePanel = 'browse';
    spaceFavorites = [];
    spaceHistory = [];
    spaceProgress = [];
    spaceSearches = [];
    incognito = false;
    spaceTabsEl = null;
    favoriteButtonEl = null;
    thirdPartyMetaEl = null;
    thirdPartyMetaData = null;
    thirdPartyMetaToken += 1;
    detailFavorite = false;
    detailReturnPanel = 'browse';
    pendingResume = null;
    activePlaybackMeta = null;
    lastProgressSaveAt = 0;
    suppressPrivateWrites = false;
  }

  function clearSystemMediaSession() {
    try {
      const nav = (win && win.navigator) || (typeof navigator !== 'undefined' ? navigator : null);
      const session = nav && nav.mediaSession;
      if (!session) return;
      for (const action of ['play', 'pause', 'stop', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack']) {
        try { session.setActionHandler(action, null); } catch { /* ignore unsupported action */ }
      }
      try { session.metadata = null; } catch { /* ignore unavailable metadata setter */ }
      try { session.playbackState = 'none'; } catch { /* ignore */ }
    } catch { /* system media integration is best-effort isolation */ }
  }

  function privateSpaceErrorText(err, fallback) {
    if (err && err.code === 'private_space_unavailable') {
      return '隐私独立空间数据表尚未迁移，请先完成站点升级。';
    }
    if (err && err.code === 'private_sync_disabled') {
      return '该类型尚未开启跨端同步。';
    }
    return (err && err.message) || fallback;
  }

  function upsertSpaceItem(list, item, limit) {
    if (!item) return;
    const index = list.findIndex(row => row && row.itemId === item.itemId);
    if (index >= 0) list.splice(index, 1);
    list.unshift(item);
    if (list.length > limit) list.length = limit;
  }

  function loadSpaceState(gen, {force = false, silent = false} = {}) {
    if (destroyed || !privateActive || gen !== generation || !isAuthorized()) return Promise.resolve(false);
    if (spaceLoaded && !force) return Promise.resolve(true);
    if (spaceLoadFailed && !force) return Promise.resolve(false);
    if (spaceLoading) return spaceLoading;
    let task;
    task = (async () => {
      try {
        const raw = await privateRequest(PRIVATE_SPACE_PATH, {method: 'GET'}, gen);
        if (destroyed || !privateActive || gen !== generation || !isAuthorized()) return false;
        applySpaceState(raw);
        renderSpaceBar();
        return true;
      } catch (err) {
        if (err && err.stale) return false;
        spaceLoadFailed = true;
        if (!silent) setMessage(privateSpaceErrorText(err, '隐私独立空间暂时不可用。'));
        return false;
      } finally {
        if (spaceLoading === task) spaceLoading = null;
      }
    })();
    spaceLoading = task;
    return task;
  }

  function renderSpaceBar() {
    if (!spaceTabsEl) return;
    const buttonFor = (label, panel) => h('button', {
      type: 'button',
      class: 'vprivate-space-tab' + (spacePanel === panel ? ' is-active' : ''),
      'aria-pressed': String(spacePanel === panel),
      on: {click: () => switchSpacePanel(panel)},
    }, label);
    const anySync = spaceSettings.historySync || spaceSettings.progressSync || spaceSettings.searchSync;
    spaceTabsEl.replaceChildren(
      buttonFor('浏览', 'browse'),
      buttonFor('收藏', 'favorites'),
      buttonFor('记录', 'activity'),
      buttonFor('设置', 'settings'),
      h('button', {
        type: 'button',
        class: 'vprivate-incognito-btn' + (incognito ? ' is-active' : ''),
        'aria-pressed': String(incognito),
        title: incognito ? '无痕模式已开启：本次不保存隐私记录' : '开启无痕模式：本次不保存隐私记录',
        on: {click: () => toggleIncognito()},
      }, incognito ? '无痕：开' : '无痕'),
      h('span', {class: 'vprivate-space-meta'},
        incognito ? '不保存本次记录' : (anySync ? '跨端同步已按选项开启' : '同步默认关闭')),
    );
  }

  function toggleIncognito() {
    if (!privateActive) return;
    incognito = !incognito;
    if (incognito && thirdPartyMetaEl) {
      thirdPartyMetaEl.hidden = true;
      thirdPartyMetaEl.replaceChildren();
    }
    renderSpaceBar();
    if (!detailData) {
      if (spacePanel === 'favorites') renderFavoritesPanel(generation);
      else if (spacePanel === 'activity') renderActivityPanel(generation);
      else if (spacePanel === 'settings') renderSettingsPanel(generation);
    }
    setMessage(incognito
      ? '无痕模式已开启：本次收藏、历史、进度、搜索与第三方资料均不保存。'
      : '无痕模式已关闭。');
  }

  function renderFavoritesPanel(gen) {
    if (!contentEl || gen !== generation) return;
    const nodes = [
      h('div', {class: 'vprivate-panel-head'},
        h('h3', {}, '隐私收藏'),
        h('span', {class: 'field-hint'}, incognito ? '无痕模式下不会新增收藏' : '仅当前账号与解锁会话可见')),
    ];
    if (incognito) nodes.push(h('p', {class: 'vnote'}, '无痕模式已开启：查看现有收藏不会写入历史或进度。'));
    if (!spaceFavorites.length) {
      nodes.push(h('p', {class: 'vnote'}, '暂无隐私收藏。在隐私影片详情中点击“☆ 收藏”即可主动保存。'));
    } else {
      nodes.push(h('div', {class: 'vgrid vprivate-grid'}, ...spaceFavorites.map(item => {
        const available = privateSources.some(row => row.id === item.sourceId);
        const meta = [item.sourceName, item.year, item.type, available ? '' : '片源暂不可用'].filter(Boolean).join(' · ');
        return h('button', {
          type: 'button',
          class: 'vcard vprivate-card vprivate-favorite-card',
          title: clip(item.name, 120),
          on: {click: () => openPrivateFilm(item, 'favorites')},
        },
          h('div', {class: 'vposter'}, h('span', {'aria-hidden': 'true'}, '隐私收藏')),
          h('strong', {}, clip(item.name, 120)),
          h('span', {class: 'vhint'}, meta || '隐私片源'));
      })));
    }
    contentEl.replaceChildren(...nodes);
  }

  function renderActivityPanel(gen) {
    if (!contentEl || gen !== generation) return;
    const nodes = [
      h('div', {class: 'vprivate-panel-head'},
        h('h3', {}, '隐私历史与搜索'),
        h('span', {class: 'field-hint'}, incognito ? '无痕模式：本次不写入' : '仅显示已开启跨端同步的记录')),
    ];
    if (!spaceSettings.historySync && !spaceSettings.progressSync && !spaceSettings.searchSync) {
      nodes.push(
        h('p', {class: 'vnote'}, '历史、进度和搜索跨端同步默认关闭。只有显式开启后才会写入独立空间并跨设备同步。'),
        h('button', {type: 'button', class: 'btn btn-soft btn-sm', on: {click: () => switchSpacePanel('settings')}}, '打开同步设置'),
      );
      contentEl.replaceChildren(...nodes);
      return;
    }

    if (spaceSettings.historySync) {
      const section = h('section', {class: 'vprivate-record-section'}, h('h4', {}, '观看历史'));
      if (!spaceHistory.length) section.append(h('p', {class: 'vnote'}, '暂无隐私历史。'));
      else section.append(h('div', {class: 'vprivate-record-list'}, ...spaceHistory.map(item =>
        h('button', {
          type: 'button',
          class: 'vprivate-record',
          title: clip(item.name, 120),
          on: {click: () => openPrivateFilm(item, 'activity')},
        },
        h('strong', {}, clip(item.name, 120)),
        h('span', {class: 'vhint'}, [item.sourceName, item.episodeLabel].filter(Boolean).join(' · ') || '隐私影片')))));
      nodes.push(section);
    }

    if (spaceSettings.progressSync) {
      const section = h('section', {class: 'vprivate-record-section'}, h('h4', {}, '续播进度'));
      if (!spaceProgress.length) section.append(h('p', {class: 'vnote'}, '暂无隐私进度。'));
      else section.append(h('div', {class: 'vprivate-record-list'}, ...spaceProgress.map(item => {
        const total = item.duration > 0 ? ' / ' + clock(item.duration) : '';
        return h('button', {
          type: 'button',
          class: 'vprivate-record',
          title: clip(item.name, 120),
          on: {click: () => openPrivateFilm(item, 'activity', {episodeIndex: item.episodeIndex, time: item.time})},
        },
        h('strong', {}, clip(item.name, 120)),
        h('span', {class: 'vhint'}, [item.episodeLabel, clock(item.time) + total].filter(Boolean).join(' · ')));
      })));
      nodes.push(section);
    }

    if (spaceSettings.searchSync) {
      const section = h('section', {class: 'vprivate-record-section'}, h('h4', {}, '最近搜索'));
      if (!spaceSearches.length) section.append(h('p', {class: 'vnote'}, '暂无隐私搜索。'));
      else section.append(h('div', {class: 'vprivate-record-list'}, ...spaceSearches.map(item =>
        h('div', {class: 'vprivate-record-row'},
          h('button', {
            type: 'button',
            class: 'vprivate-record',
            title: clip(item.query, 80),
            on: {click: () => runPrivateSearch(item.sourceId, item.query)},
          }, '“' + clip(item.query, 80) + '”', h('span', {class: 'vhint'}, item.sourceName || '隐私片源')),
          h('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            'aria-label': '移除搜索 ' + clip(item.query, 60),
            on: {click: () => {
              if (incognito) { setMessage('无痕模式已开启，本次不会修改隐私记录。'); return; }
              void removeSpaceItem('search', item.itemId, gen);
            }},
          }, '移除')))));
      nodes.push(section);
    }
    nodes.push(h('p', {class: 'field-hint'}, '未开启的类型不会写入云端；关闭同步会同时清除对应类型的隐私记录。'));
    contentEl.replaceChildren(...nodes);
  }

  function renderSettingsPanel(gen) {
    if (!contentEl || gen !== generation) return;
    const row = (key, label, description) => {
      const input = h('input', {type: 'checkbox', 'aria-label': label});
      input.checked = Boolean(spaceSettings[key]);
      input.addEventListener('change', () => {
        if (!privateActive || gen !== generation) return;
        void saveSpaceSettings({[key]: Boolean(input.checked)}, gen);
      });
      return h('label', {class: 'vprivate-setting-row'}, input,
        h('span', {class: 'vprivate-setting-copy'}, h('strong', {}, label), h('small', {}, description)));
    };
    const clearButton = (scope, label) => h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      on: {click: () => void clearPrivateSpaceRecords(scope, gen)},
    }, label);
    const autoLockInput = h('input', {type: 'checkbox', 'aria-label': '切换窗口或标签页时自动锁定'});
    autoLockInput.checked = autoLockPreference.get();
    autoLockInput.addEventListener('change', () => {
      if (!privateActive || gen !== generation) return;
      const saved = autoLockPreference.set(Boolean(autoLockInput.checked));
      setMessage(saved
        ? '自动锁定偏好已保存在当前账号的此设备。'
        : '此页面已应用设置，但浏览器未能保存设备偏好。');
    });
    const autoLockRow = h('label', {class: 'vprivate-setting-row'}, autoLockInput,
      h('span', {class: 'vprivate-setting-copy'},
        h('strong', {}, '切换窗口或标签页时自动锁定'),
        h('small', {}, '仅保存在当前账号的此设备。关闭后，窗口失焦或临时切到后台不会自动锁定；离开页面、手动锁定、授权到期和其他标签页撤销仍会锁定。此设置不会延长 PIN 授权时间。')));
    contentEl.replaceChildren(
      h('div', {class: 'vprivate-panel-head'},
        h('h3', {}, '隐私空间设置'),
        h('span', {class: 'field-hint'}, '隐私记录默认不同步；仅当前账号解锁后可修改')),
      h('div', {class: 'vprivate-settings'},
        autoLockRow,
        row('historySync', '历史记录跨端同步', '显式开启后，在当前账号的其他设备解锁后可查看；关闭会清除云端历史。'),
        row('progressSync', '播放进度跨端同步', '显式开启后同步各集进度与续播时间；关闭会清除云端进度。'),
        row('searchSync', '搜索记录跨端同步', '显式开启后同步当前隐私片源内的搜索词；关闭会清除云端搜索。'),
        row('metadataOptIn', '第三方影片资料（TMDB）', '默认关闭。开启后仅在隐私详情中按当前影片标题查询文本资料，失败回退片源资料。')),
      h('div', {class: 'vprivate-clear'},
        h('h4', {}, '授权清理'),
        h('p', {class: 'field-hint'}, '只清理当前账号的隐私独立空间，不影响普通收藏、历史、搜索或同步。'),
        h('div', {class: 'vprivate-clear-actions'},
          clearButton('favorite', '清除收藏'),
          clearButton('history', '清除历史'),
          clearButton('progress', '清除进度'),
          clearButton('search', '清除搜索'),
          clearButton('all', '清除全部隐私记录'))),
    );
  }

  function renderSpacePanel(panel, gen) {
    if (!privateActive || gen !== generation) return;
    if (panel === 'favorites') renderFavoritesPanel(gen);
    else if (panel === 'activity') renderActivityPanel(gen);
    else if (panel === 'settings') renderSettingsPanel(gen);
  }

  async function openSpacePanel(panel, gen) {
    const ok = await loadSpaceState(gen, {force: true, silent: false});
    if (destroyed || !privateActive || gen !== generation || spacePanel !== panel || !contentEl) return;
    if (!ok) {
      contentEl.replaceChildren(
        h('p', {class: 'vnote', role: 'status'}, '隐私独立空间暂时不可用，请稍后重试。'),
        h('button', {type: 'button', class: 'btn btn-soft btn-sm', on: {click: () => {
          if (gen === generation) void openSpacePanel(panel, gen);
        }}}, '重试'),
      );
      return;
    }
    renderSpacePanel(panel, gen);
  }

  function switchSpacePanel(panel) {
    if (destroyed || !privateActive) return;
    if (!isAuthorized()) {
      lock({notify: false, broadcast: true, reason: 'idle'});
      return;
    }
    void savePrivateProgress(true);
    stopMedia({keepEnhancer: false, removeVideo: true, release: true});
    detailData = null;
    spacePanel = panel;
    renderSpaceBar();
    if (!contentEl) return;
    if (panel === 'browse') {
      const gen = rotatePrivateContext();
      if (selectedSource) void loadList(gen);
      else if (privateSources.length) contentEl.replaceChildren(h('p', {class: 'vnote'}, '请选择隐私片源；隐私收藏与同步设置可在上方单独打开。'));
      else contentEl.replaceChildren();
      return;
    }
    const gen = rotatePrivateContext();
    contentEl.replaceChildren(h('p', {class: 'vnote', role: 'status'}, '正在读取隐私独立空间…'));
    void openSpacePanel(panel, gen);
  }

  async function saveSpaceSettings(patch, gen) {
    if (destroyed || !privateActive || gen !== generation) return;
    const previous = {...spaceSettings};
    spaceSettings = {...spaceSettings, ...patch};
    renderSpaceBar();
    try {
      const raw = await privateRequest(PRIVATE_SPACE_PATH, {
        method: 'POST',
        body: {action: 'updateSettings', settings: patch},
      }, gen);
      if (destroyed || !privateActive || gen !== generation) return;
      applySpaceState(raw);
      renderSpaceBar();
      if (spacePanel === 'settings') renderSettingsPanel(gen);
      else if (spacePanel === 'activity') renderActivityPanel(gen);
      else if (spacePanel === 'favorites') renderFavoritesPanel(gen);
      setMessage('隐私空间设置已保存。');
    } catch (err) {
      if (err && err.stale) return;
      spaceSettings = previous;
      renderSpaceBar();
      if (spacePanel === 'settings') renderSettingsPanel(gen);
      setMessage(privateSpaceErrorText(err, '隐私空间设置保存失败。'));
    }
  }

  async function clearPrivateSpaceRecords(scope, gen) {
    if (destroyed || !privateActive || gen !== generation) return;
    const labels = {favorite: '收藏', history: '历史', progress: '进度', search: '搜索', all: '全部隐私记录'};
    const promptText = '确定清除当前账号的隐私' + (labels[scope] || '记录') + '？此操作不影响普通点播数据。';
    let confirmed = true;
    try {
      if (win && typeof win.confirm === 'function') confirmed = win.confirm(promptText);
    } catch { confirmed = true; }
    if (!confirmed) return;
    try {
      const raw = await privateRequest(PRIVATE_SPACE_PATH, {
        method: 'POST',
        body: {action: 'clear', scope},
      }, gen);
      if (destroyed || !privateActive || gen !== generation) return;
      applySpaceState(raw);
      renderSpaceBar();
      if (spacePanel === 'settings') renderSettingsPanel(gen);
      else if (spacePanel === 'activity') renderActivityPanel(gen);
      else if (spacePanel === 'favorites') renderFavoritesPanel(gen);
      setMessage('已清理当前账号的隐私' + (labels[scope] || '记录') + '。');
    } catch (err) {
      if (err && err.stale) return;
      setMessage(privateSpaceErrorText(err, '隐私记录清理失败。'));
    }
  }

  async function removeSpaceItem(kind, itemId, gen) {
    if (destroyed || !privateActive || gen !== generation) return false;
    if (incognito) {
      setMessage('无痕模式已开启，本次不会修改隐私记录。');
      return false;
    }
    try {
      const raw = await privateRequest(PRIVATE_SPACE_PATH, {
        method: 'POST',
        body: {action: 'remove', kind, itemId},
      }, gen);
      if (destroyed || !privateActive || gen !== generation) return false;
      if (kind === 'favorite') spaceFavorites = spaceFavorites.filter(row => row.itemId !== itemId);
      else if (kind === 'history') spaceHistory = spaceHistory.filter(row => row.itemId !== itemId);
      else if (kind === 'progress') spaceProgress = spaceProgress.filter(row => row.itemId !== itemId);
      else if (kind === 'search') spaceSearches = spaceSearches.filter(row => row.itemId !== itemId);
      if (spacePanel === 'activity') renderActivityPanel(gen);
      else if (spacePanel === 'favorites') renderFavoritesPanel(gen);
      setMessage(raw && raw.removed ? '已移除隐私记录。' : '记录已不存在。');
      return true;
    } catch (err) {
      if (err && err.stale) return false;
      setMessage(privateSpaceErrorText(err, '隐私记录移除失败。'));
      return false;
    }
  }

  function syncFavoriteButton() {
    if (!favoriteButtonEl) return;
    favoriteButtonEl.textContent = detailFavorite ? '★ 已收藏' : '☆ 收藏';
    favoriteButtonEl.setAttribute('aria-pressed', String(detailFavorite));
  }

  async function toggleCurrentFavorite() {
    if (destroyed || !privateActive || !detailData || !selectedSource || !isAuthorized()) return;
    if (incognito) {
      setMessage('无痕模式已开启，本次不会保存收藏。');
      return;
    }
    const gen = generation;
    if (!spaceLoaded) {
      const ok = await loadSpaceState(gen, {force: spaceLoadFailed, silent: false});
      if (!ok || destroyed || !privateActive || gen !== generation) return;
    }
    const sourceId = selectedSource;
    const data = detailData;
    const year = text(data.year) ? data.year : (data.year ? String(data.year) : '');
    const existing = spaceFavorites.find(row => row.sourceId === sourceId && row.id === data.id);
    try {
      if (existing) {
        const raw = await privateRequest(PRIVATE_SPACE_PATH, {
          method: 'POST',
          body: {action: 'remove', kind: 'favorite', itemId: existing.itemId},
        }, gen);
        if (destroyed || !privateActive || gen !== generation || detailData !== data) return;
        spaceFavorites = spaceFavorites.filter(row => row.itemId !== existing.itemId);
        detailFavorite = false;
        syncFavoriteButton();
        setMessage(raw && raw.removed ? '已取消隐私收藏。' : '隐私收藏已不存在。');
      } else {
        const raw = await privateRequest(PRIVATE_SPACE_PATH, {
          method: 'POST',
          body: {
            action: 'favorite',
            item: {
              id: data.id,
              sourceId,
              name: data.name,
              year,
              type: data.type || '',
            },
          },
        }, gen);
        if (destroyed || !privateActive || gen !== generation || detailData !== data) return;
        const saved = normalizedSpaceRecord(raw && raw.item, 'favorite');
        if (saved) upsertSpaceItem(spaceFavorites, saved, 200);
        detailFavorite = true;
        syncFavoriteButton();
        setMessage('已加入隐私收藏。');
      }
    } catch (err) {
      if (err && err.stale) return;
      setMessage(privateSpaceErrorText(err, '隐私收藏操作失败。'));
    }
  }

  function openPrivateFilm(item, returnPanel = 'browse', resume = null) {
    if (!privateActive || !item || !text(item.id) || !text(item.sourceId)) return;
    if (!privateSources.some(row => row.id === item.sourceId)) {
      setMessage('对应隐私片源当前不可用，私有记录已保留。');
      return;
    }
    void savePrivateProgress(true);
    selectedSource = item.sourceId;
    if (sourceSelect) sourceSelect.value = selectedSource;
    detailReturnPanel = returnPanel;
    void openDetail({
      id: item.id,
      sourceId: item.sourceId,
      name: item.name,
      year: item.year,
      type: item.type,
    }, {returnPanel, resume});
  }

  function runPrivateSearch(sourceId, searchText) {
    if (!privateActive || !text(sourceId) || !text(searchText)) return;
    if (!privateSources.some(row => row.id === sourceId)) {
      setMessage('对应隐私片源当前不可用。');
      return;
    }
    void savePrivateProgress(true);
    selectedSource = sourceId;
    if (sourceSelect) sourceSelect.value = selectedSource;
    spacePanel = 'browse';
    renderSpaceBar();
    query = clip(searchText.trim(), 50);
    category = '';
    page = 1;
    listData = null;
    detailData = null;
    if (searchInput) searchInput.value = query;
    stopMedia({keepEnhancer: false, removeVideo: true, release: true});
    const gen = rotatePrivateContext();
    void loadList(gen);
  }

  async function maybeRecordSearch(sourceId, searchText, gen) {
    if (incognito || suppressPrivateWrites || !privateActive || !searchText) return;
    const ready = await loadSpaceState(gen, {silent: true});
    if (!ready || destroyed || !privateActive || gen !== generation || incognito || !spaceSettings.searchSync) return;
    try {
      const raw = await privateRequest(PRIVATE_SPACE_PATH, {
        method: 'POST',
        body: {action: 'recordSearch', sourceId, query: searchText},
      }, gen);
      if (destroyed || !privateActive || gen !== generation) return;
      const saved = normalizedSpaceRecord(raw && raw.item, 'search');
      if (saved) upsertSpaceItem(spaceSearches, saved, 50);
    } catch (err) {
      if (err && err.stale) return;
    }
  }

  async function maybeRecordHistory(meta, gen) {
    if (incognito || suppressPrivateWrites || !privateActive || !meta) return;
    const ready = await loadSpaceState(gen, {silent: true});
    if (!ready || destroyed || !privateActive || gen !== generation || incognito || !spaceSettings.historySync) return;
    try {
      const raw = await privateRequest(PRIVATE_SPACE_PATH, {
        method: 'POST',
        body: {action: 'recordHistory', item: meta},
      }, gen);
      if (destroyed || !privateActive || gen !== generation) return;
      const saved = normalizedSpaceRecord(raw && raw.item, 'history');
      if (saved) upsertSpaceItem(spaceHistory, saved, 200);
    } catch (err) {
      if (err && err.stale) return;
    }
  }

  function savePrivateProgress(force = false) {
    if (suppressPrivateWrites || incognito || !privateActive || !isAuthorized() || !activeVideo || !activePlaybackMeta) {
      return Promise.resolve(false);
    }
    const gen = generation;
    const now = Date.now();
    if (!force && now - lastProgressSaveAt < 10000) return Promise.resolve(false);
    const time = Number(activeVideo.currentTime);
    if (!Number.isFinite(time) || time <= 0) return Promise.resolve(false);
    const duration = Number(activeVideo.duration);
    const meta = {
      id: activePlaybackMeta.id,
      sourceId: activePlaybackMeta.sourceId,
      name: activePlaybackMeta.name,
      year: activePlaybackMeta.year || '',
      type: activePlaybackMeta.type || '',
      episodeIndex: activePlaybackMeta.episodeIndex,
      episodeLabel: activePlaybackMeta.episodeLabel || '',
      time: Math.round(time),
      duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    };
    return (async () => {
      let progressEnabled = spaceSettings.progressSync;
      if (!spaceLoaded) {
        try {
          const state = await privateProgressRequest(PRIVATE_SPACE_PATH, {method: 'GET'});
          if (destroyed || !privateActive || incognito || suppressPrivateWrites) return false;
          const loadedSettings = normalizedSpaceSettings(state && state.settings);
          progressEnabled = loadedSettings.progressSync;
          if (gen === generation && !spaceLoaded) {
            applySpaceState(state);
            renderSpaceBar();
          }
        } catch (err) {
          if (err && err.stale) return false;
          return false;
        }
      }
      if (destroyed || !privateActive || incognito ||
          suppressPrivateWrites || !progressEnabled) return false;
      lastProgressSaveAt = now;
      try {
        const raw = await privateProgressRequest(PRIVATE_SPACE_PATH, {
          method: 'POST',
          body: {action: 'recordProgress', item: meta},
        });
        if (destroyed || !privateActive) return false;
        const saved = normalizedSpaceRecord(raw && raw.item, 'progress');
        if (saved && gen === generation) upsertSpaceItem(spaceProgress, saved, 500);
        return true;
      } catch (err) {
        if (err && err.stale) return false;
        return false;
      }
    })();
  }

  function paintThirdPartyMeta(raw) {
    if (!thirdPartyMetaEl) return;
    const meta = raw && typeof raw === 'object' && raw.meta && typeof raw.meta === 'object' ? raw.meta : null;
    if (!raw || raw.enabled !== true || raw.matched !== true || !meta) {
      thirdPartyMetaEl.hidden = true;
      thirdPartyMetaEl.replaceChildren();
      return;
    }
    const strings = value => Array.isArray(value) ? value.filter(text).map(value => clip(value, 100)) : [];
    const nodes = [h('h3', {}, '第三方资料（已授权）')];
    const title = clip(meta.title || '', 160);
    const original = clip(meta.originalTitle || '', 160);
    if (title || original) nodes.push(h('p', {class: 'vprivate-thirdparty-title'},
      title || original, original && original !== title ? ' · ' + original : ''));
    const facts = [];
    if (Number.isFinite(Number(meta.rating)) && Number(meta.rating) > 0) facts.push('评分 ' + Number(meta.rating).toFixed(1));
    if (text(meta.releaseDate)) facts.push(meta.releaseDate);
    const genres = strings(meta.genres);
    if (genres.length) facts.push(genres.join(' / '));
    if (Number(meta.runtime) > 0) facts.push(Number(meta.runtime) + ' 分钟');
    if (Number(meta.seasons) > 0) facts.push(Number(meta.seasons) + ' 季');
    if (Number(meta.episodes) > 0) facts.push(Number(meta.episodes) + ' 集');
    if (facts.length) nodes.push(h('p', {class: 'vprivate-thirdparty-facts'}, facts.join(' · ')));
    if (text(meta.tagline) && meta.tagline.trim()) nodes.push(h('p', {class: 'vprivate-thirdparty-tagline'}, '“' + clip(meta.tagline, 200) + '”'));
    if (text(meta.overview) && meta.overview.trim()) nodes.push(h('p', {class: 'vprivate-thirdparty-overview'}, clip(meta.overview, 1200)));
    const directors = strings(meta.directors);
    const writers = strings(meta.writers);
    if (directors.length) nodes.push(h('p', {}, '导演：' + directors.join('、')));
    if (writers.length) nodes.push(h('p', {}, '编剧：' + writers.join('、')));
    if (Array.isArray(meta.cast)) {
      const cast = meta.cast.filter(person => person && text(person.name)).slice(0, 12)
        .map(person => clip(person.name, 80) + (text(person.character) && person.character.trim() ? '（' + clip(person.character, 80) + '）' : ''));
      if (cast.length) nodes.push(h('p', {}, '演员：' + cast.join('、')));
    }
    nodes.push(h('p', {class: 'vprivate-thirdparty-credit'}, '资料来自 TMDB；本产品使用 TMDB API，但未获 TMDB 认可或认证。'));
    thirdPartyMetaEl.replaceChildren(...nodes);
    thirdPartyMetaEl.hidden = false;
  }

  async function maybeLoadThirdPartyMeta(data, gen) {
    if (incognito || !privateActive || gen !== generation || !data) return;
    const ready = await loadSpaceState(gen, {silent: true});
    if (!ready || destroyed || !privateActive || gen !== generation || incognito ||
        !spaceSettings.metadataOptIn || detailData !== data) return;
    const token = ++thirdPartyMetaToken;
    const sourceId = selectedSource;
    try {
      const raw = await privateRequest(PRIVATE_SPACE_META_PATH, {
        method: 'POST',
        body: {sourceId, filmId: String(data.id)},
      }, gen);
      if (destroyed || !privateActive || gen !== generation || token !== thirdPartyMetaToken ||
          incognito || !spaceSettings.metadataOptIn || detailData !== data || thirdPartyMetaData !== data) return;
      paintThirdPartyMeta(raw);
    } catch (err) {
      if (err && err.stale) return;
      if (thirdPartyMetaData === data) paintThirdPartyMeta(null);
    }
  }

  function updateStatusText() {
    let message = '';
    if (!stateLoaded) {
      message = statusError ? '隐私状态暂不可用' : '正在读取隐私状态…';
    } else if (!state.pinSet) {
      message = '未设置 PIN · 已锁定';
    } else if (isAuthorized()) {
      message = privateActive
        ? '已设置 PIN · 隐私模式已开启 · 剩余 ' + formatPrivacyRemaining(state.expiresAt - Date.now())
        : '已设置 PIN · 授权已解锁 · 点击进入隐私专区';
    } else {
      message = state.unlocked ? '已设置 PIN · 已锁定 · 授权已到期' : '已设置 PIN · 已锁定';
    }
    statusText.textContent = message;
    updateEntryState();
  }

  function updateEntryTitle() {
    if (!stateLoaded) {
      entryButton.title = statusError ? '隐私状态暂不可用，点击重试' : '正在读取隐私状态…';
    } else if (!state.pinSet) {
      entryButton.title = '尚未设置隐私 PIN';
    } else if (privateActive && isAuthorized()) {
      entryButton.title = '关闭隐私模式并立即锁定 · 剩余 ' + formatPrivacyRemaining(state.expiresAt - Date.now());
    } else if (isAuthorized()) {
      entryButton.title = '进入隐私专区';
    } else {
      entryButton.title = '开启隐私模式';
    }
  }

  function updateEntryState() {
    entryButton.setAttribute('aria-checked', String(privateActive));
    if (stateLoaded) entryButton.removeAttribute('aria-busy');
    else entryButton.setAttribute('aria-busy', 'true');
    updateEntryTitle();
  }

  function updateExpiryTimer() {
    if (expiryTimer !== null) {
      clearInterval(expiryTimer);
      expiryTimer = null;
    }
    if (!isAuthorized() || destroyed) return;
    expiryTimer = setInterval(() => {
      if (destroyed) return;
      if (!isAuthorized()) {
        lock({notify: false, broadcast: true, reason: 'idle'});
        return;
      }
      updateEntryTitle();
    }, 1000);
  }

  function errorNode() {
    return h('p', {class: 'form-error vprivacy-error', role: 'alert', hidden: true});
  }

  function showPanelError(node, text) {
    if (!node) return;
    node.textContent = text || '';
    node.hidden = !text;
  }

  function setRemoteGate() {
    try {
      // Only the private view is remote-blocked. Locked private DOM is removed
      // by clearPrivateDom(); an ordinary /vod player stays controllable even
      // when a PIN is configured and currently locked.
      const blocked = privateActive;
      if (blocked) {
        root.dataset.mytvRemoteGate = 'blocked';
        zone.dataset.remoteBlocked = '1';
      } else {
        delete root.dataset.mytvRemoteGate;
        delete zone.dataset.remoteBlocked;
      }
    } catch { /* DOM attributes are a best-effort gate; the video marker still applies. */ }
  }

  function focusDialogPrimary() {
    if (!dialogEl || !dialogEl.open || !dialogFocusEl) return;
    try { dialogFocusEl.focus?.({preventScroll: true}); } catch { /* ignore focus failures */ }
  }

  function closeDialog({restoreFocus = false, abortUnlock = true} = {}) {
    if (abortUnlock && unlockController) {
      try { unlockController.abort?.(); } catch { /* ignore abort failure */ }
      unlockController = null;
    }
    if (pinInputEl) {
      try { pinInputEl.value = ''; } catch { /* ignore detached input */ }
    }
    const current = dialogEl;
    dialogEl = null;
    dialogFocusEl = null;
    pinInputEl = null;
    if (current) {
      try { if (current.open) current.close?.(); } catch { /* ignore close failure */ }
      safeRemove(current);
    }
    if (restoreFocus && !destroyed) {
      try { entryButton.focus?.({preventScroll: true}); } catch { /* ignore focus failures */ }
    }
  }

  function focusableDialogNodes() {
    if (!dialogEl || typeof dialogEl.querySelectorAll !== 'function') return [];
    let nodes = [];
    try { nodes = Array.from(dialogEl.querySelectorAll('button, input')); } catch { return []; }
    return nodes.filter(node => !node.disabled && !node.hidden);
  }

  function handleDialogKeydown(event) {
    if (!dialogEl || !event) return;
    if (event.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      closeDialog({restoreFocus: true});
      return;
    }
    if (event.key !== 'Tab') return;
    const nodes = focusableDialogNodes();
    if (!nodes.length) return;
    const active = doc && doc.activeElement;
    const index = nodes.indexOf(active);
    if (event.shiftKey) {
      if (index <= 0) {
        event.preventDefault?.();
        nodes[nodes.length - 1].focus?.();
      }
    } else if (index < 0 || index === nodes.length - 1) {
      event.preventDefault?.();
      nodes[0].focus?.();
    }
  }

  function dialogCloseButton() {
    return h('button', {
      type: 'button',
      class: 'vprivacy-dialog-close',
      'aria-label': '关闭隐私解锁弹窗',
      on: {click: () => closeDialog({restoreFocus: true})},
    }, '×');
  }

  function renderDialogContent() {
    if (!dialogEl) return;
    dialogFocusEl = null;
    pinInputEl = null;

    if (!stateLoaded) {
      const retry = statusError
        ? h('button', {
            type: 'button', class: 'btn btn-soft btn-sm',
            on: {click: () => void refreshStatus()},
          }, '重试')
        : null;
      const cancel = h('button', {
        type: 'button', class: 'btn btn-ghost btn-sm',
        on: {click: () => closeDialog({restoreFocus: true})},
      }, statusError ? '关闭' : '取消');
      dialogEl.replaceChildren(
        h('div', {class: 'vprivacy-dialog-form'},
          h('div', {class: 'vprivacy-dialog-head'},
            h('div', {},
              h('h2', {id: 'vprivacy-dialog-title'}, '隐私专区'),
              h('p', {id: 'vprivacy-dialog-hint', class: 'field-hint'},
                statusError ? '暂时无法读取隐私状态：' + statusError : '正在读取隐私状态…')),
            dialogCloseButton()),
          h('div', {class: 'vprivacy-dialog-actions'}, retry, cancel)));
      dialogFocusEl = retry || cancel;
      if (dialogEl.open) focusDialogPrimary();
      return;
    }

    if (!state.pinSet) {
      const close = h('button', {
        type: 'button', class: 'btn btn-primary btn-sm',
        on: {click: () => closeDialog({restoreFocus: true})},
      }, '知道了');
      dialogEl.replaceChildren(
        h('div', {class: 'vprivacy-dialog-form'},
          h('div', {class: 'vprivacy-dialog-head'},
            h('div', {},
              h('h2', {id: 'vprivacy-dialog-title'}, '尚未设置隐私 PIN'),
              h('p', {id: 'vprivacy-dialog-hint', class: 'field-hint'},
                '请管理员在来源管理 → 点播源 → 内容与隐私中设置六位 PIN。')),
            dialogCloseButton()),
          h('div', {class: 'vprivacy-dialog-actions'}, close)));
      dialogFocusEl = close;
      if (dialogEl.open) focusDialogPrimary();
      return;
    }

    if (isAuthorized()) {
      const cancel = h('button', {
        type: 'button', class: 'btn btn-ghost btn-sm',
        on: {click: () => closeDialog({restoreFocus: true})},
      }, '取消');
      const enter = h('button', {
        type: 'button', class: 'btn btn-primary btn-sm',
        on: {click: () => {
          closeDialog({restoreFocus: false, abortUnlock: false});
          renderBar();
          enterPrivate();
        }},
      }, '进入隐私专区');
      const lockNow = h('button', {
        type: 'button', class: 'btn btn-soft btn-sm',
        on: {click: () => lock({notify: true, broadcast: true, reason: 'manual'})},
      }, '立即锁定');
      dialogEl.replaceChildren(
        h('div', {class: 'vprivacy-dialog-form'},
          h('div', {class: 'vprivacy-dialog-head'},
            h('div', {},
              h('h2', {id: 'vprivacy-dialog-title'}, '隐私专区已解锁'),
              h('p', {id: 'vprivacy-dialog-hint', class: 'field-hint'},
                '隐私授权仍然有效，可以进入隔离专区；离开、切到后台或空闲到期会自动锁定。')),
            dialogCloseButton()),
          h('div', {class: 'vprivacy-dialog-actions'}, cancel, lockNow, enter)));
      dialogFocusEl = enter;
      if (dialogEl.open) focusDialogPrimary();
      return;
    }

    const pinInput = createPinEntry(h, {
      class: 'vprivacy-pin',
      enterkeyhint: 'done',
      'aria-label': '六位内容与隐私 PIN',
      'aria-describedby': 'vprivacy-dialog-hint vprivacy-dialog-error',
      placeholder: '输入六位 PIN',
      on: {input: () => {
        pinInput.removeAttribute('aria-invalid');
        showPanelError(error, '');
      }},
    });
    pinInputEl = pinInput;
    const unlockButton = h('button', {
      type: 'submit', class: 'btn btn-primary btn-sm',
    }, '解锁');
    const cancelButton = h('button', {
      type: 'button', class: 'btn btn-ghost btn-sm',
      on: {click: () => closeDialog({restoreFocus: true})},
    }, '取消');
    const error = errorNode();
    error.id = 'vprivacy-dialog-error';
    const form = h('form', {
      class: 'vprivacy-dialog-form',
      autocomplete: 'off',
      novalidate: true,
      on: {
        submit: event => {
          event.preventDefault();
          void handleUnlock(pinInput, unlockButton, error);
        },
      },
    },
    h('div', {class: 'vprivacy-dialog-head'},
      h('div', {},
        h('h2', {id: 'vprivacy-dialog-title'}, '开启隐私模式'),
        h('p', {id: 'vprivacy-dialog-hint', class: 'field-hint'},
          '输入六位 PIN 后才会渲染隐私专区；PIN 仅用于本次请求，不会保存到浏览器存储。')),
      dialogCloseButton()),
    h('label', {class: 'vprivacy-dialog-field'},
      h('span', {}, '六位 PIN'),
      pinInput),
    error,
    h('div', {class: 'vprivacy-dialog-actions'}, cancelButton, unlockButton));
    dialogEl.replaceChildren(form);
    dialogFocusEl = pinInput;
    if (dialogEl.open) focusDialogPrimary();
  }

  function openDialog() {
    if (destroyed) return;
    if (dialogEl) {
      renderDialogContent();
      focusDialogPrimary();
      return;
    }
    const modal = h('dialog', {
      class: 'modal vprivacy-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'vprivacy-dialog-title',
      'aria-describedby': 'vprivacy-dialog-hint',
      on: {
        cancel: event => {
          event.preventDefault?.();
          closeDialog({restoreFocus: true});
        },
        keydown: handleDialogKeydown,
      },
    });
    dialogEl = modal;
    root.append(modal);
    renderDialogContent();
    try {
      if (typeof modal.showModal === 'function') modal.showModal();
      else modal.setAttribute('open', '');
    } catch {
      modal.setAttribute('open', '');
    }
    focusDialogPrimary();
    if (!stateLoaded && !statusController) void refreshStatus();
  }

  function togglePrivacy() {
    if (destroyed) return;
    if (privateActive) {
      closeDialog({restoreFocus: false});
      lock({notify: true, broadcast: true, reason: 'manual'});
      return;
    }
    if (isAuthorized()) {
      closeDialog({restoreFocus: false, abortUnlock: false});
      renderBar();
      enterPrivate();
      return;
    }
    openDialog();
  }

  function renderBar() {
    updateStatusText();
    setRemoteGate();
    if (dialogEl) renderDialogContent();
  }

  async function handleUnlock(pinInput, unlockButton, error) {
    const pin = typeof pinInput.value === 'string' ? pinInput.value.trim() : '';
    showPanelError(error, '');
    if (!validatePrivacyPin(pin)) {
      pinInput.setAttribute('aria-invalid', 'true');
      showPanelError(error, '请输入六位数字 PIN。');
      pinInput.value = '';
      try { pinInput.focus?.(); } catch { /* ignore */ }
      return;
    }
    pinInput.removeAttribute('aria-invalid');
    pinInput.disabled = true;
    unlockButton.disabled = true;
    unlockButton.textContent = '解锁中…';
    const expectedGeneration = generation;
    const controller = new AbortController();
    unlockController?.abort?.();
    unlockController = controller;
    try {
      const next = await unlockPrivacyPin(api, pin, {signal: controller.signal});
      pinInput.value = '';
      if (destroyed || controller.signal.aborted || expectedGeneration !== generation) return;
      state = {...state, ...next, loaded: true};
      stateLoaded = true;
      statusError = '';
      lastTouchAt = Date.now();
      updateExpiryTimer();
      if (isAuthorized()) {
        closeDialog({restoreFocus: false, abortUnlock: false});
        renderBar();
        enterPrivate();
      } else {
        pinInput.disabled = false;
        unlockButton.disabled = false;
        unlockButton.textContent = '解锁';
        pinInput.setAttribute('aria-invalid', 'true');
        showPanelError(error, '解锁状态无效，请重试。');
        try { pinInput.focus?.(); } catch { /* ignore */ }
      }
    } catch (err) {
      pinInput.value = '';
      if (destroyed || controller.signal.aborted) return;
      pinInput.setAttribute('aria-invalid', 'true');
      showPanelError(error, (err && (err.status === 401 || err.status === 403))
        ? 'PIN 不正确，或当前无法解锁。'
        : ((err && err.message) || '解锁失败，请稍后重试。'));
      pinInput.disabled = false;
      unlockButton.disabled = false;
      unlockButton.textContent = '解锁';
      try { pinInput.focus?.(); } catch { /* ignore */ }
    } finally {
      if (unlockController === controller) unlockController = null;
    }
  }

  async function refreshStatus() {
    if (destroyed) return null;
    const epoch = ++statusEpoch;
    statusController?.abort?.();
    const controller = new AbortController();
    statusController = controller;
    try {
      const raw = await api('/api/privacy', {
        redirectOn401: false,
        signal: controller.signal,
      });
      if (destroyed || epoch !== statusEpoch || controller.signal.aborted) return null;
      let pageHidden = false;
      try { pageHidden = Boolean(doc && (doc.hidden || doc.visibilityState === 'hidden')); } catch { /* ignore */ }
      if (pageHidden && autoLockPreference.get()) {
        lock({notify: true, broadcast: true, reason: 'visibility'});
        return null;
      }
      const next = normalizePrivacyStatus(raw, Date.now());
      state = {...state, ...next, loaded: true};
      stateLoaded = true;
      statusError = '';
      publishSharedStatus(state);
      updateExpiryTimer();
      if (!isAuthorized() && privateActive) {
        lock({notify: false, broadcast: true, reason: 'status'});
      } else {
        renderBar();
      }
      return getPrivacySnapshot();
    } catch (err) {
      if (destroyed || epoch !== statusEpoch || controller.signal.aborted) return null;
      if (err && err.status === 403) {
        statusError = '隐私状态读取被拒绝';
        lock({notify: false, broadcast: true, reason: 'forbidden'});
      } else if (!stateLoaded) {
        statusError = (err && err.message) || '请求失败';
        renderBar();
      }
      return null;
    } finally {
      if (statusController === controller) statusController = null;
    }
  }

  function rotatePrivateContext() {
    generation += 1;
    privateController?.abort?.();
    privateController = new AbortController();
    return generation;
  }

  function privateRequest(path, init, expectedGeneration) {
    if (destroyed || !privateActive || expectedGeneration !== generation || !isAuthorized() ||
        !privateController || privateController.signal.aborted) {
      return Promise.reject(Object.assign(new Error('stale privacy request'), {stale: true}));
    }
    const signal = init.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([privateController.signal, init.signal])
      : privateController.signal;
    return Promise.resolve()
      .then(() => {
        if (destroyed || !privateActive || expectedGeneration !== generation || signal.aborted || !isAuthorized()) {
          throw Object.assign(new Error('stale privacy request'), {stale: true});
        }
        return api(path, {...init, signal, redirectOn401: false});
      })
      .then(data => {
        if (destroyed || !privateActive || expectedGeneration !== generation || signal.aborted || !isAuthorized()) {
          throw Object.assign(new Error('stale privacy response'), {stale: true});
        }
        return data;
      })
      .catch(err => {
        if (err && (err.status === 403 || err.status === 401)) {
          if (!destroyed && (expectedGeneration === generation || privateActive)) {
            lock({notify: false, broadcast: true, reason: err.status === 403 ? 'forbidden' : 'unauthorized'});
          }
          throw Object.assign(new Error('privacy authorization expired'), {stale: true, status: err.status});
        }
        throw err;
      });
  }

  // Progress saves can outlive a page-step rotation inside the same unlocked
  // private session. They use their own abort boundary so navigation does not
  // cancel the final save; lock/clear still aborts it immediately.
  function privateProgressRequest(path, init) {
    if (destroyed || !privateActive || !isAuthorized()) {
      return Promise.reject(Object.assign(new Error('stale privacy request'), {stale: true}));
    }
    progressController?.abort?.();
    const controller = new AbortController();
    progressController = controller;
    return Promise.resolve()
      .then(() => {
        if (destroyed || !privateActive || controller.signal.aborted || !isAuthorized()) {
          throw Object.assign(new Error('stale privacy request'), {stale: true});
        }
        return api(path, {...init, signal: controller.signal, redirectOn401: false});
      })
      .then(data => {
        if (destroyed || !privateActive || controller.signal.aborted || !isAuthorized()) {
          throw Object.assign(new Error('stale privacy response'), {stale: true});
        }
        return data;
      })
      .catch(err => {
        if (err && (err.status === 403 || err.status === 401)) {
          if (!destroyed) lock({notify: false, broadcast: true, reason: err.status === 403 ? 'forbidden' : 'unauthorized'});
          throw Object.assign(new Error('privacy authorization expired'), {stale: true, status: err.status});
        }
        throw err;
      })
      .finally(() => {
        if (progressController === controller) progressController = null;
      });
  }

  function canTouchState() {
    return !destroyed && isAuthorized() && (state.unlocked || privateActive);
  }

  async function touch() {
    if (!canTouchState()) return false;
    const now = Date.now();
    if (touchInFlight || now - lastTouchAt < TOUCH_INTERVAL_MS) return false;
    lastTouchAt = now;
    touchInFlight = true;
    touchController?.abort?.();
    const controller = new AbortController();
    touchController = controller;
    const expectedGeneration = generation;
    try {
      const raw = await api('/api/privacy', {
        method: 'POST',
        body: {action: 'touch'},
        signal: controller.signal,
        redirectOn401: false,
      });
      if (destroyed || controller.signal.aborted || expectedGeneration !== generation && privateActive) return false;
      if (!isAuthorized()) return false;
      const source = rawStatusObject(raw);
      const hasStatus = typeof source.unlocked === 'boolean' || asTimestamp(source.expiresAt) > 0 ||
        durationFromFields(source) > 0;
      if (hasStatus) {
        const next = normalizePrivacyStatus(raw, Date.now());
        if (!next.unlocked) {
          lock({notify: false, broadcast: true, reason: 'idle'});
          return false;
        }
        state = {...state, ...next, pinSet: true, loaded: true};
      } else {
        state.expiresAt = Date.now() + state.idleMinutes * 60000;
        state.remainingMs = state.expiresAt - Date.now();
      }
      publishSharedStatus(state);
      updateExpiryTimer();
      updateStatusText();
      return true;
    } catch (err) {
      if (!destroyed && err && err.status === 403 && expectedGeneration === generation) {
        lock({notify: false, broadcast: true, reason: 'forbidden'});
      }
      return false;
    } finally {
      if (touchController === controller) touchController = null;
      touchInFlight = false;
    }
  }

  function rememberNormalVisibility(hide) {
    if (hide) {
      if (normalSavedHidden) return;
      normalSavedHidden = normalNodes.filter(Boolean).map(node => [node, Boolean(node.hidden)]);
      for (const [node] of normalSavedHidden) node.hidden = true;
    } else if (normalSavedHidden) {
      for (const [node, wasHidden] of normalSavedHidden) node.hidden = wasHidden;
      normalSavedHidden = null;
    }
  }

  function removeMediaListeners() {
    for (const cleanup of mediaListenerCleanups) {
      try { cleanup(); } catch { /* ignore */ }
    }
    mediaListenerCleanups = [];
  }

  function releaseLease(keepalive = false) {
    const id = lease;
    lease = null;
    if (!id) return;
    try {
      Promise.resolve(api('/api/play/stop', {
        method: 'POST',
        body: {leaseId: id},
        keepalive: Boolean(keepalive),
        redirectOn401: false,
      })).catch(() => {});
    } catch { /* ignore cleanup failures */ }
  }

  function stopMedia({keepEnhancer = false, removeVideo = false, release = false, keepalive = false} = {}) {
    playSequence += 1;
    removeMediaListeners();
    try { activeHls?.destroy?.(); } catch { /* ignore */ }
    activeHls = null;
    activePlaybackMeta = null;
    const video = activeVideo;
    if (video) {
      try { video.pause?.(); } catch { /* ignore */ }
      try { video.removeAttribute?.('src'); } catch { /* ignore */ }
      try { video.load?.(); } catch { /* ignore */ }
    }
    if (!keepEnhancer && activeEnhancerDispose) {
      try { activeEnhancerDispose(); } catch { /* ignore */ }
      activeEnhancerDispose = null;
    }
    if (removeVideo) {
      safeRemove(video);
      activeVideo = null;
      activeStatusEl = null;
    }
    if (release) releaseLease(keepalive);
  }

  let releasePrivateHub = null;
  let privateHubRoot = null;
  let privateHubBack = null;

  function clearPrivateDom() {
    releasePrivateHub?.();
    releasePrivateHub = null;
    privateHubRoot = null;
    privateHubBack = null;
    suppressPrivateWrites = true;
    stopMedia({keepEnhancer: false, removeVideo: true, release: false});
    clearSystemMediaSession();
    try {
      for (const img of zone.querySelectorAll?.('img') || []) {
        img.removeAttribute?.('src');
      }
    } catch { /* ignore detached image cleanup */ }
    for (const img of privateImages) {
      try { img.removeAttribute?.('src'); } catch { /* ignore detached image */ }
    }
    privateImages.clear();
    zone.replaceChildren();
    zone.hidden = true;
    selectedSource = '';
    privateSources = [];
    category = '';
    query = '';
    page = 1;
    listData = null;
    detailData = null;
    sourceSelect = null;
    searchInput = null;
    messageEl = null;
    contentEl = null;
    zoneTitleEl = null;
    resetPrivateSpaceMemory();
    clearSystemMediaSession();
  }

  function lock(opts = {}) {
    const {notify = false, broadcast = false, reason = 'manual', forceNotify = false, skipCallbacks = false} = opts;
    const now = Date.now();
    const wasUnlocked = state.unlocked && state.expiresAt > now;
    const wasPrivate = privateActive;
    const wasActive = wasUnlocked || wasPrivate;
    const keepalive = reason === 'blur' || reason === 'pagehide' || reason === 'beforeunload' ||
      reason === 'visibility' || reason === 'destroy';

    if (statusController) {
      statusEpoch += 1;
      try { statusController.abort?.(); } catch { /* ignore */ }
      statusController = null;
    }
    if (unlockController) {
      try { unlockController.abort?.(); } catch { /* ignore */ }
      unlockController = null;
    }
    closeDialog({restoreFocus: false, abortUnlock: false});
    if (touchController) {
      try { touchController.abort?.(); } catch { /* ignore */ }
      touchController = null;
    }
    generation += 1;
    if (privateController) {
      try { privateController.abort?.(); } catch { /* ignore */ }
      privateController = null;
    }
    if (expiryTimer !== null) {
      clearInterval(expiryTimer);
      expiryTimer = null;
    }
    touchInFlight = false;
    lastTouchAt = 0;

    clearPrivateDom();
    releaseLease(keepalive);
    rememberNormalVisibility(false);
    privateActive = false;
    state = {
      ...state,
      unlocked: false,
      expiresAt: 0,
      remainingMs: 0,
      loaded: true,
    };
    publishSharedStatus(state);
    renderBar();

    if (notify && (forceNotify || wasActive || reason === 'manual')) {
      sendPrivacyLock(api, {keepalive});
    }
    if (broadcast && (forceNotify || wasActive)) {
      publishLockSignal(win, channel);
    }
    if (!skipCallbacks && wasActive) {
      try { onLocked?.({reason, wasPrivate, wasUnlocked}); } catch { /* ignore */ }
      if (wasPrivate) {
        try { onLeavePrivate?.(); } catch { /* ignore */ }
      }
    }
    return wasActive;
  }

  function setMessage(text) {
    if (messageEl) messageEl.textContent = text || '';
  }

  function privatePosterUrl(item) {
    const pic = typeof item.pic === 'string' ? item.pic : '';
    if (!pic || /[\u0000-\u0020\u007f]/.test(pic)) return '';
    // Private /api/vod returns a server-signed opaque proxy URL. The browser
    // never mints proxy URLs or accepts a raw third-party image address; a
    // legacy/mocked HTTPS URL is suppressed instead of being assigned to <img>.
    if (!pic.startsWith('/api/vod/image/private?')) return '';
    try {
      const parsed = new URL(pic, 'https://mytv.invalid');
      const keys = [...parsed.searchParams.keys()];
      if (parsed.origin !== 'https://mytv.invalid' ||
          parsed.pathname !== '/api/vod/image/private' ||
          parsed.hash ||
          keys.length !== 1 || keys[0] !== 'token' ||
          parsed.searchParams.getAll('token').length !== 1 ||
          !parsed.searchParams.get('token')) return '';
      return parsed.pathname + parsed.search;
    } catch { return ''; }
  }

  function posterNode(item) {
    const cover = h('div', {class: 'vposter'},
      h('span', {'aria-hidden': 'true'}, clip(item.name, 80) || '影片'));
    const src = privatePosterUrl(item);
    if (src) {
      const img = h('img', {
        src,
        alt: '',
        loading: 'lazy',
        referrerpolicy: 'no-referrer',
        on: {error: () => { privateImages.delete(img); img.remove(); }},
      });
      privateImages.add(img);
      cover.append(img);
    }
    return cover;
  }

  function buildZoneSkeleton(gen) {
    void gen;
    sourceSelect = h('select', {
      class: 'vod-picker-select vprivate-source-select',
      'aria-label': '选择隐私片源',
      disabled: true,
      on: {
        change: () => {
          if (!privateActive) return;
          selectedSource = typeof sourceSelect.value === 'string' ? sourceSelect.value : '';
          if (!privateSources.some(row => row.id === selectedSource)) selectedSource = '';
          category = '';
          query = '';
          if (searchInput) searchInput.value = '';
          page = 1;
          listData = null;
          detailData = null;
          spacePanel = 'browse';
          renderSpaceBar();
          void savePrivateProgress(true);
          stopMedia({keepEnhancer: false, removeVideo: true, release: true});
          const nextGen = rotatePrivateContext();
          if (selectedSource) void loadList(nextGen);
          else if (contentEl) contentEl.replaceChildren();
        },
      },
    }, h('option', {value: ''}, '请选择隐私片源'));

    searchInput = h('input', {
      type: 'search',
      class: 'vprivate-search-input',
      maxlength: 50,
      placeholder: '仅在当前选中来源内搜索',
      'aria-label': '在隐私片源内搜索片名',
      autocomplete: 'off',
    });
    const searchButton = h('button', {type: 'submit', class: 'btn btn-soft btn-sm'}, '搜索');
    const searchForm = h('form', {
      class: 'vprivate-search',
      role: 'search',
      on: {
        submit: event => {
          event.preventDefault();
          if (!privateActive) return;
          if (!selectedSource) {
            setMessage('请先选择一个隐私片源。');
            return;
          }
          query = typeof searchInput.value === 'string' ? searchInput.value.trim() : '';
          category = '';
          page = 1;
          listData = null;
          detailData = null;
          spacePanel = 'browse';
          renderSpaceBar();
          void savePrivateProgress(true);
          stopMedia({keepEnhancer: false, removeVideo: true, release: true});
          const nextGen = rotatePrivateContext();
          void loadList(nextGen);
          if (query) void maybeRecordSearch(selectedSource, query, nextGen);
        },
      },
    }, searchInput, searchButton);

    const refreshButton = h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      on: {
        click: () => {
          if (!privateActive) return;
          void savePrivateProgress(true);
          stopMedia({keepEnhancer: false, removeVideo: true, release: true});
          selectedSource = '';
          privateSources = [];
          category = '';
          query = '';
          page = 1;
          listData = null;
          detailData = null;
          spacePanel = 'browse';
          renderSpaceBar();
          const nextGen = rotatePrivateContext();
          if (sourceSelect) {
            sourceSelect.replaceChildren(h('option', {value: ''}, '请选择隐私片源'));
            sourceSelect.value = '';
            sourceSelect.disabled = true;
          }
          if (searchInput) searchInput.value = '';
          if (contentEl) contentEl.replaceChildren();
          void loadSources(nextGen);
        },
      },
    }, '刷新片源');

    messageEl = h('p', {class: 'vprivate-status', role: 'status', 'aria-live': 'polite'}, '正在加载隐私片源…');
    contentEl = h('div', {class: 'vprivate-content'});
    spaceTabsEl = h('div', {class: 'vprivate-space-bar', role: 'group', 'aria-label': '隐私独立空间功能'});
    zoneTitleEl = h('h2', {tabindex: '-1'}, '隐私专区');
    zone.replaceChildren(
      h('div', {class: 'vprivate-head'},
        h('div', {},
          zoneTitleEl,
          h('p', {class: 'field-hint'}, '隐私目录默认按单一来源浏览。HGhub 搜索默认只发给当前来源；你可自愿勾选多个支持搜索与播放的私密来源。多源搜索词会发送给所选来源及 HGhub 服务处理，结果仅暂存在当前页面内存，不写入搜索历史或持久化记录；锁定时清除。独立收藏与同步默认与普通数据隔离。'))),
      spaceTabsEl,
      h('div', {class: 'vprivate-source'},
        h('label', {class: 'vod-picker-field'},
          h('span', {class: 'vod-picker-label'}, '隐私片源'),
          sourceSelect),
        searchForm,
        refreshButton),
      messageEl,
      contentEl,
    );
    renderSpaceBar();
  }

  async function loadSources(gen) {
    if (!privateActive || gen !== generation) return;
    setMessage('正在加载隐私片源…');
    try {
      const payload = await privateRequest('/api/vod/sources?private=1', {method: 'GET'}, gen);
      if (destroyed || !privateActive || gen !== generation || !sourceSelect) return;
      privateSources = normalizedPrivateSources(payload);
      const legacyControls = zone.querySelector('.vprivate-source');
      if (legacyControls) legacyControls.hidden = !privateSources.length;
      const options = privateSources.length ? [h('option', {value: ''}, '请选择隐私片源')] : [];
      for (const row of privateSources) {
        options.push(h('option', {value: row.id}, row.name));
      }
      sourceSelect.replaceChildren(...options);
      sourceSelect.value = '';
      sourceSelect.disabled = privateSources.length === 0;
      renderSpaceBar();
      if (spacePanel === 'favorites' && spaceLoaded) renderFavoritesPanel(gen);
      if (!privateSources.length) {
        if (spacePanel === 'browse') {
          setMessage('');
          contentEl?.replaceChildren();
        }
        return;
      }
      if (spacePanel === 'browse') {
        setMessage('请选择隐私片源；受限内容不会进入普通点播列表或记忆。');
      }
    } catch (err) {
      if (err && err.stale) return;
      if (destroyed || !privateActive || gen !== generation) return;
      setMessage((err && err.message) || '隐私片源加载失败，请稍后重试。');
    }
  }

  function detailButton(item) {
    const card = h('button', {
      type: 'button',
      class: 'vcard vprivate-card',
      title: clip(item.name, 120),
      on: {click: () => void openDetail(item)},
    },
      posterNode(item),
      h('strong', {}, clip(item.name, 120)),
      h('span', {class: 'vhint'}, [item.year, item.type].filter(Boolean).join(' · ') || '隐私片源'));
    return card;
  }

  function categoryControl(data, gen) {
    if (!data.categories.length) {
      return h('div', {class: 'vprivate-toolbar'},
        h('span', {class: 'field-hint'}, query ? '当前为搜索模式' : '当前片源未提供分类，可使用站内搜索。'));
    }
    const select = h('select', {
      class: 'vod-picker-select',
      'aria-label': '选择当前隐私片源分类',
      on: {
        change: () => {
          if (!privateActive || gen !== generation) return;
          category = typeof select.value === 'string' ? select.value : '';
          query = '';
          if (searchInput) searchInput.value = '';
          page = 1;
          listData = null;
          const nextGen = rotatePrivateContext();
          void loadList(nextGen);
        },
      },
    }, h('option', {value: ''}, '全部分类'),
    ...data.categories.map(row => h('option', {value: row.id}, row.name)));
    select.value = category;
    return h('div', {class: 'vprivate-toolbar'},
      h('label', {class: 'vod-picker-field'},
        h('span', {class: 'vod-picker-label'}, '分类'),
        select),
      h('span', {class: 'field-hint'}, '仅当前来源'));
  }

  async function loadList(gen) {
    if (!privateActive || gen !== generation) return;
    if (!selectedSource) {
      setMessage('请先选择一个隐私片源。');
      return;
    }
    const requestedSource = selectedSource;
    const requestedPage = page;
    const requestedQuery = query;
    const requestedCategory = category;
    if (contentEl) contentEl.replaceChildren();
    setMessage('正在加载当前隐私片源…');
    const params = new URLSearchParams({private: '1', source: requestedSource, page: String(requestedPage)});
    if (requestedQuery) params.set('q', requestedQuery);
    else if (requestedCategory) params.set('category', requestedCategory);
    try {
      const payload = await privateRequest('/api/vod?' + params.toString(), {method: 'GET'}, gen);
      if (destroyed || !privateActive || gen !== generation || requestedSource !== selectedSource || !contentEl) return;
      const data = normalizedPrivateList(payload);
      listData = data;
      const nodes = [];
      if (data.partial) nodes.push(h('p', {class: 'vnote'}, '隐私片源部分数据暂不可用。'));
      if (data.listingUnavailable) {
        nodes.push(h('p', {class: 'vnote'}, '当前分类暂时不可用，请切换分类或搜索。'),
          h('button', {type: 'button', class: 'btn btn-soft btn-sm', on: {click: () => {
            const nextGen = rotatePrivateContext();
            void loadList(nextGen);
          }}}, '重试'));
      } else {
        nodes.push(categoryControl(data, gen));
        if (requestedQuery) nodes.push(h('h2', {}, '“' + requestedQuery + '”的当前片源搜索结果'));
        nodes.push(h('p', {class: 'vnote'}, '当前片源共返回 ' + data.list.length + ' 部 · 第 ' + requestedPage + ' 页'));
        if (data.list.length) {
          nodes.push(h('div', {class: 'vgrid vprivate-grid'}, ...data.list.map(detailButton)));
        } else {
          nodes.push(h('p', {class: 'vnote'}, '当前隐私片源没有匹配影片，请尝试其他关键词或分类。'));
        }
        const pagerChildren = [];
        if (requestedPage > 1) {
          pagerChildren.push(h('button', {type: 'button', on: {click: () => {
            page = Math.max(1, requestedPage - 1);
            const nextGen = rotatePrivateContext();
            void loadList(nextGen);
          }}}, '‹ 上一页'));
        }
        pagerChildren.push(h('span', {}, '第 ' + requestedPage + ' 页'));
        if (data.more) {
          pagerChildren.push(h('button', {type: 'button', on: {click: () => {
            page = requestedPage + 1;
            const nextGen = rotatePrivateContext();
            void loadList(nextGen);
          }}}, '下一页 ›'));
        }
        nodes.push(h('div', {class: 'vpager'}, ...pagerChildren));
      }
      setMessage('隐私专区 · 仅显示当前片源');
      contentEl.replaceChildren(...nodes);
    } catch (err) {
      if (err && err.stale) return;
      if (destroyed || !privateActive || gen !== generation) return;
      setMessage((err && err.message) || '当前隐私片源暂时不可用，请稍后重试。');
    }
  }

  async function openDetail(item, opts = {}) {
    if (!privateActive || !selectedSource || !item || typeof item.id !== 'string') return;
    const requestedSource = selectedSource;
    detailReturnPanel = text(opts && opts.returnPanel) ? opts.returnPanel : 'browse';
    pendingResume = opts && opts.resume && typeof opts.resume === 'object' ? opts.resume : null;
    stopMedia({keepEnhancer: false, removeVideo: true, release: true});
    detailData = null;
    listData = null;
    const gen = rotatePrivateContext();
    if (contentEl) contentEl.replaceChildren(h('p', {class: 'vnote'}, '正在获取影片详情…'));
    setMessage('正在获取当前来源的影片详情…');
    const params = new URLSearchParams({private: '1', source: requestedSource, id: item.id});
    try {
      const payload = await privateRequest('/api/vod?' + params.toString(), {method: 'GET'}, gen);
      if (destroyed || !privateActive || gen !== generation || requestedSource !== selectedSource || !contentEl) return;
      renderDetail(payload, item, gen);
      setMessage('隐私专区 · 当前仅浏览一个来源');
    } catch (err) {
      if (err && err.stale) return;
      if (destroyed || !privateActive || gen !== generation) return;
      setMessage((err && err.message) || '影片详情暂时不可用。');
      const target = detailReturnPanel;
      const back = h('button', {type: 'button', class: 'vback', on: {click: () => {
        const nextGen = rotatePrivateContext();
        if (target === 'favorites' || target === 'activity') {
          spacePanel = target;
          renderSpaceBar();
          if (contentEl) contentEl.replaceChildren(h('p', {class: 'vnote'}, '正在读取隐私独立空间…'));
          void openSpacePanel(target, nextGen);
        } else {
          spacePanel = 'browse';
          renderSpaceBar();
          void loadList(nextGen);
        }
      }}}, target === 'favorites' ? '‹ 返回隐私收藏' : (target === 'activity' ? '‹ 返回隐私记录' : '‹ 返回当前片源列表'));
      contentEl.replaceChildren(back);
    }
  }

  function mediaActivity() {
    if (activeVideo && !activeVideo.paused) void touch();
  }

  function bindMediaActivity(video) {
    const add = (event, handler) => {
      if (typeof video.addEventListener !== 'function') return;
      video.addEventListener(event, handler);
      mediaListenerCleanups.push(() => video.removeEventListener?.(event, handler));
    };
    add('play', () => clearSystemMediaSession());
    add('playing', () => {
      clearSystemMediaSession();
      mediaActivity();
      void savePrivateProgress(false);
    });
    add('timeupdate', () => {
      mediaActivity();
      void savePrivateProgress(false);
    });
    add('pause', () => {
      clearSystemMediaSession();
      void savePrivateProgress(true);
    });
    add('ended', () => {
      clearSystemMediaSession();
      void savePrivateProgress(true);
    });
    add('emptied', () => clearSystemMediaSession());
  }

  function handlePlaybackFailure(code) {
    clearSystemMediaSession();
    if (Number(code) === 403) {
      lock({notify: false, broadcast: true, reason: 'forbidden'});
      return;
    }
    if (activeStatusEl) activeStatusEl.textContent = '播放失败，请重试或切换其他影片。';
  }

  function renderDetail(payload, fallback, gen) {
    const data = payload && typeof payload === 'object' ? {...payload} : {};
    if (typeof data.id !== 'string' || !data.id) data.id = fallback.id;
    if (typeof data.name !== 'string' || !data.name) data.name = fallback.name;
    if (!text(data.sourceId) || !data.sourceId) data.sourceId = selectedSource;
    data.episodes = Array.isArray(data.episodes)
      ? data.episodes.filter(episode => typeof episode === 'string' && episode.trim()) : [];
    detailData = data;
    detailFavorite = spaceFavorites.some(row => row.sourceId === (data.sourceId || selectedSource) && row.id === data.id);
    const initialResume = pendingResume;
    pendingResume = null;

    const backLabel = detailReturnPanel === 'favorites'
      ? '‹ 返回隐私收藏'
      : (detailReturnPanel === 'activity' ? '‹ 返回隐私记录' : '‹ 返回当前片源列表');
    const back = h('button', {
      type: 'button', class: 'vback',
      on: {click: () => {
        if (!privateActive) return;
        void savePrivateProgress(true);
        stopMedia({keepEnhancer: false, removeVideo: true, release: true});
        detailData = null;
        favoriteButtonEl = null;
        thirdPartyMetaEl = null;
        thirdPartyMetaData = null;
        const target = detailReturnPanel;
        if (target === 'favorites' || target === 'activity') {
          spacePanel = target;
          renderSpaceBar();
          const nextGen = rotatePrivateContext();
          if (contentEl) contentEl.replaceChildren(h('p', {class: 'vnote', role: 'status'}, '正在读取隐私独立空间…'));
          void openSpacePanel(target, nextGen);
        } else {
          spacePanel = 'browse';
          renderSpaceBar();
          const nextGen = rotatePrivateContext();
          void loadList(nextGen);
        }
      }},
    }, backLabel);

    const metaTags = [data.year, data.area, data.language, data.type, ...(Array.isArray(data.genres) ? data.genres : [])]
      .filter(Boolean).slice(0, 12);
    favoriteButtonEl = h('button', {
      type: 'button',
      class: 'btn btn-soft btn-sm vprivate-favorite-btn',
      'aria-pressed': String(detailFavorite),
      on: {click: () => void toggleCurrentFavorite()},
    }, detailFavorite ? '★ 已收藏' : '☆ 收藏');
    const normalizedYear = text(data.year) ? data.year : (data.year ? String(data.year) : '');
    const intro = h('div', {class: 'vintro vprivate-intro'},
      posterNode(data),
      h('div', {class: 'vinfo'},
        h('h1', {}, clip(data.name, 160)),
        metaTags.length ? h('div', {class: 'vtags'}, ...metaTags.map(tag => h('span', {}, clip(String(tag), 80)))) : null,
        h('p', {class: 'vsynopsis'}, clip(data.desc, 1200) || '暂无简介。'),
        h('p', {class: 'field-hint'}, '本详情仅来自当前所选隐私片源；独立收藏与同步默认隔离，第三方资料默认关闭。'),
        h('div', {class: 'vprivate-actions'}, favoriteButtonEl)));

    const video = h('video', {controls: true, playsinline: true, preload: 'metadata'});
    video.dataset.privateMedia = '1';
    video.dataset.remoteBlocked = '1';
    video.setAttribute('data-remote-blocked', '1');
    video.disableRemotePlayback = true;
    video.disablePictureInPicture = true;
    try {
      video.setAttribute('disableremoteplayback', '');
      video.setAttribute('disablepictureinpicture', '');
    } catch { /* ignore attribute support */ }
    activeVideo = video;
    const status = h('p', {class: 'vnote', role: 'status'}, '选择剧集开始播放');
    activeStatusEl = status;
    const stage = h('div', {class: 'vstage vprivate-stage', hidden: true}, video, status);
    const episodes = h('div', {class: 'vepisodes vprivate-episodes'});
    data.episodes.forEach((label, index) => {
      episodes.append(h('button', {
        type: 'button',
        on: {click: () => void startPlayback(index)},
      }, clip(label, 120)));
    });
    const episodeBlock = h('section', {class: 'vprivate-episodes-wrap'},
      h('div', {class: 'vtitle'}, h('h2', {}, '选集'),
        h('span', {class: 'field-hint'}, '共 ' + data.episodes.length + ' 集')),
      episodes);
    thirdPartyMetaEl = h('section', {class: 'vprivate-thirdparty', hidden: true});
    thirdPartyMetaData = data;

    contentEl.replaceChildren(back, intro, thirdPartyMetaEl, stage, episodeBlock);
    activeEnhancerDispose = enhance(video, {
      live: false,
      getHls: () => activeHls,
      timerState: {},
      mediaSession: false,
    }) || null;

    if (!incognito) {
      void loadSpaceState(gen, {silent: true}).then(ok => {
        if (!ok || destroyed || !privateActive || gen !== generation || detailData !== data || incognito) return;
        detailFavorite = spaceFavorites.some(row => row.sourceId === (data.sourceId || selectedSource) && row.id === data.id);
        syncFavoriteButton();
        if (spaceSettings.metadataOptIn) void maybeLoadThirdPartyMeta(data, gen);
      });
    }

    async function startPlayback(index, resumeAt = null) {
      if (destroyed || !privateActive || gen !== generation || !isAuthorized() || detailData !== data) return;
      const episodeCount = data.episodes.length;
      if (!Number.isInteger(index) || index < 0 || index >= episodeCount) return;
      const resumeSeconds = Number(resumeAt);
      const startAt = Number.isFinite(resumeSeconds) && resumeSeconds > 0 ? resumeSeconds : 0;
      try { stopHub?.(); } catch { /* Hub playback stop is best-effort. */ }
      try { privateHubRoot?.querySelector?.('[data-hghub-action="close-dock"]')?.click?.(); } catch { /* Ignore detached Hub controls. */ }
      void savePrivateProgress(true);
      stopMedia({keepEnhancer: true, removeVideo: false, release: false});
      const token = ++playSequence;
      stage.hidden = false;
      status.textContent = '正在申请隐私播放地址…';
      const body = {private: true, channelId: 'vod:' + String(data.id), lineIndex: index};
      if (lease) body.leaseId = lease;
      try {
        const grant = await privateRequest('/api/play', {method: 'POST', body}, gen);
        if (destroyed || !privateActive || gen !== generation || token !== playSequence ||
            !isAuthorized() || detailData !== data) return;
        if (grant && typeof grant.leaseId === 'string' && grant.leaseId) lease = grant.leaseId;
        const url = grant && typeof grant.url === 'string' ? grant.url : '';
        if (!url.startsWith('/p/')) {
          status.textContent = '服务端未返回受保护的 /p/ 播放地址。';
          return;
        }
        const videoEl = activeVideo;
        if (!videoEl) return;
        activePlaybackMeta = {
          id: data.id,
          sourceId: data.sourceId || selectedSource,
          name: data.name,
          year: normalizedYear,
          type: data.type || '',
          episodeIndex: index,
          episodeLabel: data.episodes[index] || '',
        };
        lastProgressSaveAt = 0;
        bindMediaActivity(videoEl);
        const applyResume = () => {
          if (startAt <= 0) return;
          try { videoEl.currentTime = startAt; } catch { /* ignore media seek failure */ }
        };
        const HlsImpl = win && win.Hls;
        if (HlsImpl && typeof HlsImpl.isSupported === 'function' && HlsImpl.isSupported()) {
          const inst = new HlsImpl(hlsPolicy());
          activeHls = inst;
          const events = HlsImpl.Events || {};
          if (typeof inst.on === 'function') {
            inst.on(events.ERROR || 'hlsError', (_, detail) => {
              if (!detail || !detail.fatal) return;
              if (destroyed || gen !== generation || token !== playSequence) return;
              handlePlaybackFailure(detail.response && detail.response.code);
            });
            inst.on(events.MANIFEST_PARSED || 'hlsManifestParsed', () => {
              if (destroyed || gen !== generation || token !== playSequence || !isAuthorized()) return;
              applyResume();
              Promise.resolve().then(() => videoEl.play?.()).catch(() => {
                if (activeStatusEl) activeStatusEl.textContent = '点击播放器开始播放。';
              });
            });
          }
          inst.attachMedia?.(videoEl);
          inst.loadSource?.(url);
        } else {
          if (startAt > 0) {
            const onLoaded = () => {
              applyResume();
              try { videoEl.removeEventListener?.('loadedmetadata', onLoaded); } catch { /* ignore */ }
            };
            if (typeof videoEl.addEventListener === 'function') {
              videoEl.addEventListener('loadedmetadata', onLoaded);
              mediaListenerCleanups.push(() => videoEl.removeEventListener?.('loadedmetadata', onLoaded));
            }
            if (Number(videoEl.readyState) >= 1) applyResume();
          }
          videoEl.src = url;
          try { videoEl.load?.(); } catch { /* ignore */ }
          Promise.resolve().then(() => videoEl.play?.()).catch(() => {
            if (activeStatusEl) activeStatusEl.textContent = '点击播放器开始播放。';
          });
        }
        if (typeof status.textContent === 'string') status.textContent = '正在播放 · ' + clip(data.name, 80);
        void touch();
        void maybeRecordHistory(activePlaybackMeta, gen);
        void savePrivateProgress(true);
      } catch (err) {
        if (err && (err.stale || err.status === 403)) return;
        if (destroyed || gen !== generation || token !== playSequence) return;
        status.textContent = (err && err.message) || '无法获取播放地址，请稍后重试。';
      }
    }

    if (initialResume && Number.isInteger(Number(initialResume.episodeIndex))) {
      const resumeIndex = Number(initialResume.episodeIndex);
      if (resumeIndex >= 0 && resumeIndex < data.episodes.length) {
        void startPlayback(resumeIndex, Number(initialResume.time) || 0);
      }
    }
  }

  function enterPrivate() {
    if (destroyed) return false;
    if (!isAuthorized()) {
      if (privateActive) lock({notify: false, broadcast: true, reason: 'idle'});
      else renderBar();
      return false;
    }
    resetPrivateSpaceMemory();
    suppressPrivateWrites = false;
    stopMedia({keepEnhancer: false, removeVideo: true, release: true});
    privateActive = true;
    rememberNormalVisibility(true);
    zone.hidden = false;
    zone.replaceChildren();
    const gen = rotatePrivateContext();
    buildZoneSkeleton(gen);
    const privateHub = h('section', {class: 'hghub-entry'});
    privateHubRoot = privateHub;
    releasePrivateHub = mountHgHubPanel(privateHub, {
      h, privateSpace: true, isAdmin:options.isAdmin === true,
      apiRequest: (path, init) => privateRequest(path, init, generation),
      registerBack: fn => {
        privateHubBack = fn;
        return () => { if (privateHubBack === fn) privateHubBack = null; };
      },
      onStart: () => stopMedia({keepEnhancer: true, removeVideo: false, release: false}),
    });
    zone.append(privateHub);
    renderBar();
    setRemoteGate();
    try { onEnterPrivate?.(); } catch { /* ignore */ }
    void loadSources(gen);
    try { zoneTitleEl?.focus?.({preventScroll: true}); } catch { /* ignore focus failures */ }
    return true;
  }

  function exitPrivate({lockSession = true, reason = 'leave'} = {}) {
    if (lockSession) {
      lock({notify: true, broadcast: true, reason, forceNotify: true});
      return;
    }
    generation += 1;
    privateController?.abort?.();
    privateController = null;
    closeDialog({restoreFocus: false, abortUnlock: false});
    clearPrivateDom();
    releaseLease(false);
    rememberNormalVisibility(false);
    privateActive = false;
    renderBar();
    setRemoteGate();
    try { onLeavePrivate?.(); } catch { /* ignore */ }
  }

  function onActivity() {
    if (canTouchState()) void touch();
  }

  function listen(target, type, handler, opts) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, opts);
    lifecycleCleanups.push(() => {
      try { target.removeEventListener?.(type, handler, opts); } catch { /* ignore */ }
    });
  }

  const onStorage = event => {
    if (!event) return;
    if (autoLockPreference.key && event.key === autoLockPreference.key) {
      autoLockPreference.sync(event.newValue);
      return;
    }
    if (event.key !== EVENT_STORAGE_KEY || !event.newValue) return;
    try {
      if (isLockPayload(JSON.parse(event.newValue))) {
        lock({notify: false, broadcast: false, reason: 'storage'});
      }
    } catch { /* ignore malformed non-sensitive marker */ }
  };

  lifecycleCleanups.push(bindPrivacyLockLifecycle({
    doc,
    win,
    isAutoLockEnabled: () => autoLockPreference.get(),
    lock: reason => lock({notify: true, broadcast: true, reason}),
  }));
  listen(win, 'storage', onStorage);
  listen(root, 'pointerdown', onActivity, {passive: true});
  listen(root, 'keydown', onActivity);
  listen(root, 'input', onActivity);
  listen(win, 'scroll', onActivity, {passive: true, capture: true});

  if (BroadcastChannelImpl) {
    try {
      channel = new BroadcastChannelImpl(BROADCAST_CHANNEL);
      channelHandler = event => {
        if (isLockPayload(event && event.data)) {
          lock({notify: false, broadcast: false, reason: 'broadcast'});
        }
      };
      if (typeof channel.addEventListener === 'function') {
        channel.addEventListener('message', channelHandler);
        lifecycleCleanups.push(() => {
          try { channel.removeEventListener?.('message', channelHandler); } catch { /* ignore */ }
          try { channel.close?.(); } catch { /* ignore */ }
          channel = null;
        });
      } else {
        channel.onmessage = channelHandler;
        lifecycleCleanups.push(() => {
          channel.onmessage = null;
          try { channel.close?.(); } catch { /* ignore */ }
          channel = null;
        });
      }
    } catch { channel = null; }
  }

  const unsubscribeShared = subscribePrivacy(next => {
    if (destroyed) return;
    if (!next.unlocked) {
      if (state.unlocked || privateActive) {
        lock({notify: false, broadcast: false, reason: 'shared'});
      }
      return;
    }
    state = {...state, ...next, loaded: true};
    stateLoaded = true;
    statusError = '';
    updateExpiryTimer();
    renderBar();
  });

  renderBar();
  void refreshStatus();

  function destroy() {
    if (destroyed) return;
    lock({notify: true, broadcast: true, reason: 'destroy', skipCallbacks: true});
    destroyed = true;
    unsubscribeShared();
    for (const cleanup of lifecycleCleanups.splice(0)) {
      try { cleanup(); } catch { /* ignore */ }
    }
    if (statusController) {
      try { statusController.abort?.(); } catch { /* ignore */ }
      statusController = null;
    }
    if (unlockController) {
      try { unlockController.abort?.(); } catch { /* ignore */ }
      unlockController = null;
    }
    if (touchController) {
      try { touchController.abort?.(); } catch { /* ignore */ }
      touchController = null;
    }
    try {
      delete root.dataset.mytvRemoteGate;
      delete zone.dataset.remoteBlocked;
    } catch { /* ignore */ }
    safeRemove(bar);
    safeRemove(zone);
  }

  return {
    bar,
    zone,
    entry: entryButton,
    handleHubBack: () => {
      if (typeof privateHubBack !== 'function') return false;
      try { return privateHubBack() === true; } catch { return false; }
    },
    get dialog() { return dialogEl; },
    refresh: refreshStatus,
    enter: enterPrivate,
    exit: exitPrivate,
    lock,
    touch,
    destroy,
    isActive: () => privateActive,
    isUnlocked: () => isAuthorized(),
    getState: () => ({...state}),
  };
}

export function mountVod(root,h,api,uid,sync,catalog={}){
  const timerState={};
  const vodLibrary=catalog.library||createVodLibrary({sync});
  catalog.library=vodLibrary;
  const hgLibraryClient=createHghubLibraryClient(api);
  // Global playback preferences are optional; load in the background so a slow
  // or failed request never delays the VOD page or playback.
  void loadSourceMemory(api);
  const key='mytv.vod.history.v1.'+uid;
  try{
    const old=JSON.parse(localStorage.getItem(key)||'[]');
    if(Array.isArray(old)&&old.length&&!localStorage.getItem(key+'.migrated')){
      for(const row of old.slice(0,60).reverse())if(valid(row))sync.importLegacy(H,row);
      localStorage.setItem(key+'.migrated','1');
    }
  }catch{}
  function history(trim=false){
    if(trim)vodLibrary.pruneHistory(60);
    return vodLibrary.history();
  }
  history(true);
  const favorites=()=>vodLibrary.favorites();
  const groups=()=>sync.list(G).filter(g=>text(g.name));
  const searches=()=>sync.list(Q).filter(r=>text(r.name));
  let active='推荐',sub=0,page=1,query='',seq=0,playing=0,lease=null,player=null,save=null,closed=false,cleanupPlayback=null;
  let tuxiaobeiAbort=null,tuxiaobeiDetailAbort=null,tuxiaobeiListSeq=0,tuxiaobeiDetailSeq=0,tuxiaobeiVideo=null;
  // Next-episode prefetch state. `prefetch` only ever holds a completed result
  // for the episode after the one currently playing; `playingCache` is the
  // cache bound to the live hls.js instance and is released on the next play.
  let prefetch=null,prefetchAbort=null,prefetchTask=0,playingCache=null;
  let group='',sort='added',batch=false,inDetail=false,dialog=null;
  let filter={},rankKey='hits',followView='all',detachPlayer=null,changeEpisode=null;
  let privateView=null,detailContext=null,catalogSource='',stepHistory=null,hubActive=false,hubUiState=null;
  let restoreEpoch=0,restoringNavigation=false,hubLibraryReturn=null;
  let lastListSnapshot=null,lastListFocus=null,pendingListSnapshot=null;
  const viewportController=new AbortController();
  const viewportRevision=trackViewportInteraction(window,viewportController.signal);
  const chosen=new Set(),checked=new Set();
  let hgLibraryItems=[],hgLibraryLoaded=false,hgLibraryLoading=false,hgLibraryError='',hgLibraryTask=null,hgLibraryController=null;
  const box=(cls,...kids)=>h('div',{class:cls},kids);
  const button=(label,fn,cls='',dataset=null)=>h('button',{type:'button',class:cls,...(dataset?{dataset}:{}),on:{click:fn}},label);
  const note=text=>h('p',{class:'vnote',role:'status'},text);
  const sourceDirectory=new Map();
  let sourceDirectoryPromise=null;
  function loadSourceDirectory(){
    if(!sourceDirectoryPromise){
      sourceDirectoryPromise=Promise.resolve()
        .then(()=>api('/api/v1/sources'))
        .then(data=>{
          if(Array.isArray(data?.sources)){
            for(const source of data.sources)if(text(source?.id))sourceDirectory.set(source.id,source);
          }
          return sourceDirectory;
        })
        .catch(()=>sourceDirectory);
    }
    return sourceDirectoryPromise;
  }
  function rememberDirectorySources(entries){
    for(const entry of Array.isArray(entries)?entries:[]){
      const source=entry?.source;
      if(!source||!text(source.id))continue;
      sourceDirectory.set(source.id,{...(sourceDirectory.get(source.id)||{}),...source});
    }
  }
  function normalizeGroupOptions(entries){
    const options=[];
    for(const entry of Array.isArray(entries)?entries:[]){
      if(entry?.source?.kind!=='vod'||!text(entry.item?.id))continue;
      const own=Array.isArray(entry.item.options)&&entry.item.options.length
        ?entry.item.options
        :[{id:entry.item.id,source:text(entry.source.name)?entry.source.name:'片源',sourceId:entry.source.id}];
      for(const option of own){
        if(!option||!text(option.id))continue;
        options.push({...option,sourceId:sourceIdOf(option)||entry.source.id,source:text(option.source)?option.source:(text(entry.source.name)?entry.source.name:'片源')});
      }
    }
    return merge(options);
  }
  function normalizePluginEntries(entries){
    const output=[],seen=new Set();
    for(const entry of Array.isArray(entries)?entries:[]){
      const source=entry?.source,item=entry?.item;
      if(!source||source.kind!=='hpp'||!text(source.id)||!text(item?.id))continue;
      const key=source.id+'\0'+item.id;
      if(seen.has(key))continue;
      seen.add(key);
      const installId=text(source.pluginId)?source.pluginId:source.id.replace(/^hpp:/,'');
      output.push({
        source:{id:source.id,kind:'hpp',name:text(source.name)?source.name:'HPP 插件',pluginId:installId,priority:Number(source.priority)||0},
        item:{id:item.id,name:text(item.name)?item.name:'',year:text(item.year)?item.year:'',type:text(item.type)?item.type:'',pic:text(item.pic)?item.pic:''},
      });
    }
    return output;
  }
  function pluginSnapshots(entries){
    return normalizePluginEntries(entries).map(({source,item})=>({
      sourceId:source.id,pluginId:source.pluginId,itemId:item.id,
    }));
  }
  function pluginEntriesFromSnapshots(values,fallbackName=''){
    const entries=[];
    for(const row of Array.isArray(values)?values:[]){
      if(!row||!text(row.sourceId)||!text(row.itemId))continue;
      const source=sourceDirectory.get(row.sourceId)||{
        id:row.sourceId,kind:'hpp',name:'HPP 插件',
        pluginId:text(row.pluginId)?row.pluginId:row.sourceId.replace(/^hpp:/,''),priority:0,
      };
      entries.push({source,item:{id:row.itemId,name:fallbackName,year:'',type:'',pic:''}});
    }
    return normalizePluginEntries(entries);
  }
  void loadSourceDirectory();
  function acceptHgLibraryItems(items){
    hgLibraryItems=items;
    hgLibraryLoaded=true;
    hgLibraryLoading=false;
    hgLibraryError='';
    if(!closed&&!catalog.active&&!inDetail&&(active==='收藏'||active==='追剧'))void render();
  }
  function refreshHgLibrary({paint=true}={}){
    if(hgLibraryTask)return hgLibraryTask;
    hgLibraryLoading=true;
    hgLibraryError='';
    if(paint&&!closed&&!catalog.active&&!inDetail&&(active==='收藏'||active==='追剧'))void render();
    hgLibraryController=new AbortController();
    const controller=hgLibraryController;
    const task=hgLibraryClient.list({signal:controller.signal}).then(items=>{
      if(closed||controller.signal.aborted)return null;
      acceptHgLibraryItems(items);
      return items;
    }).catch(error=>{
      if(closed||controller.signal.aborted)return null;
      hgLibraryLoading=false;
      hgLibraryError='HGhub 收藏暂时无法读取。';
      if(!catalog.active&&!inDetail&&(active==='收藏'||active==='追剧'))void render();
      return null;
    }).finally(()=>{
      if(hgLibraryTask===task)hgLibraryTask=null;
      if(hgLibraryController===controller)hgLibraryController=null;
    });
    hgLibraryTask=task;
    return task;
  }
  const hgActionsHook=(container,{provider,media}={})=>mountHghubLibraryActions(container,{
    provider,media,client:hgLibraryClient,h,onItems:acceptHgLibraryItems,
  });
  catalog.hgActions=hgActionsHook;
  void refreshHgLibrary();
  const search=h('input',{type:'search',placeholder:'搜索片名、剧名',maxlength:50,'aria-label':'搜索片名'});
  let scope='',category='';
  let aggregateMode='',candidateKey='',candidateSerial=0;
  const candidateSets=new Map();
  function otherSources(){
    const entries=candidateSets.get(candidateKey);
    return entries?button('切换来源 · '+entries.length,()=>chooseCandidate(entries),'',{vodAction:'switchCandidate'}):null;
  }
  function invalidateCandidates(){
    candidateSets.clear();candidateKey='';
    if(dialog?.classList?.contains('aggregate-choice')){dialog.close();dialog.remove();dialog=null;}
  }
  const aggregate=createAggregateView({uid,h,api,poster,open:openAggregateGroup,
    advance:n=>go('搜索',0,n)});
  const picker=createVodPicker(h,api,changeSource,{uid,onSettingsChange(){
    aggregate.stop(true);invalidateCandidates();
    if(closed||privateView?.isActive()||scope||catalog.active||inDetail||active!=='搜索'){
      if(!closed&&!privateView?.isActive())paintNav();
      return;
    }
    ++seq;
    body.replaceChildren(note('搜索范围已更新，请重新搜索。'),button('重新搜索',()=>go('搜索')));
  }});
  function chooseCandidate(entries){
    if(privateView?.isActive()||closed)return;
    const close=()=>{dialog?.close();dialog?.remove();dialog=null;};
    dialog=h('dialog',{class:'vpick aggregate-choice','aria-label':'选择播放来源',
      on:{cancel:e=>{e.preventDefault();close()}}},
      h('h2',{},entries[0].item.name),note('以下为同名、同年、同类型候选，请确认来源。不会自动合并收藏。'),
      entries.map(entry=>button([h('strong',{},entry.source.name),
        h('span',{},[entry.item.name,entry.item.year,entry.item.note].filter(Boolean).join(' · '))],
        ()=>{close();openCandidate(entry,entries)},'aggregate-choice-row')),button('取消',close));
    root.append(dialog);dialog.showModal();
  }
  function openAggregateGroup(entries){
    if(closed||privateView?.isActive())return;
    const list=(Array.isArray(entries)?entries:[]).filter(entry=>entry?.source&&entry?.item);
    const primary=pickPreferredAggregateEntry(list);
    if(primary)openCandidate(primary,list);
  }
  function openCandidate({source,item},entries=null){
    if(closed||privateView?.isActive())return;
    rememberList();
    aggregate.stop();
    const aggregateGroup=Array.isArray(entries)&&entries.length>0;
    let key='';
    if(entries){
      key='set-'+(++candidateSerial);
      candidateSets.set(key,entries);
      rememberDirectorySources(entries);
      if(candidateSets.size>12)candidateSets.delete(candidateSets.keys().next().value);
    }
    if(!aggregateGroup)picker.restoreSelection(source.id);
    else picker.restoreSelection(aggregateMode||'');
    if(source.kind==='hpp'){
      return changeSource(source.id,null,false,{pluginId:source.id.slice(4),itemId:item.id,name:item.name,query,page,key});
    }
    interruptRestore();stepHistory.replace();
    candidateKey=key;
    if(catalog.active){
      catalog.active=false;catalogSource='';catalog.choose('');catalog.update();
      body.hidden=false;
      if(peopleView.elements?.entry)peopleView.elements.entry.hidden=false;
    }
    if(aggregateGroup){scope='';category='';}
    else {scope=source.id;category='';aggregateMode='';}
    paintNav();
    const pending=detail(item,false,window.scrollY,null,new Set(),item.id);
    stepHistory.push();
    return pending;
  }
  catalog.invalidateResults=()=>{aggregate.stop(true);invalidateCandidates();paintNav();};
  catalog.uid=uid;
  catalog.setPlugins=picker.setPlugins;
  const previousSetHubProviders=catalog.setHubProviders;
  const setPickerHubProviders=(providers,select)=>{
    const selectHub=id=>{
      showHub(true);
      return typeof select==='function'?select(id):undefined;
    };
    picker.setHubProviders(providers,typeof select==='function'?selectHub:null);
    if(typeof previousSetHubProviders==='function')return previousSetHubProviders.call(catalog,providers,selectHub);
  };
  catalog.setHubProviders=setPickerHubProviders;
  const previousReturnToLibrary=catalog.returnToLibrary;
  function showHub(visible,{restoreUi=true}={}){
    const next=Boolean(visible);
    if(next&&!hubActive){
      hubActive=true;
      hubUiState={
        form:form.hidden,recent:recent.hidden,body:body.hidden,
        peopleEntry:peopleView.elements?.entry?.hidden,peoplePanel:peopleView.elements?.panel?.hidden,
      };
      aggregate.stop(true);invalidateCandidates();interruptRestore();
      listingController.abort();listingController=new AbortController();seq++;
      stop();
      if(catalog.active){
        catalog.active=false;catalogSource='';catalog.choose?.('');catalog.update?.();
      }
      form.hidden=true;recent.hidden=true;body.hidden=true;
      if(peopleView.elements?.entry)peopleView.elements.entry.hidden=true;
      if(peopleView.elements?.panel)peopleView.elements.panel.hidden=true;
      try{search.blur?.();}catch{}
    }else if(!next&&hubActive){
      try{catalog.stopHub?.();}catch{}
      const previous=hubUiState;
      hubActive=false;hubUiState=null;
      if(previous&&restoreUi){
        form.hidden=previous.form;recent.hidden=previous.recent;body.hidden=previous.body;
        if(peopleView.elements?.entry)peopleView.elements.entry.hidden=Boolean(previous.peopleEntry);
        if(peopleView.elements?.panel)peopleView.elements.panel.hidden=Boolean(previous.peoplePanel);
      }
    }
    try{catalog.showHub?.(next);}catch{}
  }
  function clearHubProviders(){
    hubLibraryReturn=null;
    setPickerHubProviders([],null);
    showHub(false);
  }
  function returnToLibrary(){
    const snapshot=hubLibraryReturn;
    if(!snapshot)return false;
    hubLibraryReturn=null;
    showHub(false);
    picker.restoreSelection(snapshot.source);
    active=snapshot.active;sub=snapshot.sub;page=snapshot.page;
    paintNav();
    try{window.scrollTo(0,snapshot.scrollY);}catch{}
    return true;
  }
  catalog.returnToLibrary=returnToLibrary;
  catalog.setQuery=value=>{if(catalog.active&&!privateView?.isActive())search.value=value;};
  let listingController=new AbortController();

  function interruptRestore(){
    restoreEpoch++;
    restoringNavigation=false;
    pendingListSnapshot=null;
  }

  function scrollSnapshot(){
    const y=Number(typeof window!=='undefined'?window.scrollY:0);
    return Number.isFinite(y)?Math.max(0,Math.round(y)):0;
  }

  function activeFocusSnapshot(){
    try{
      const doc=root.ownerDocument||(typeof document!=='undefined'?document:null);
      return root.contains(doc?.activeElement) ? captureFocus(doc.activeElement) : null;
    }catch{return null;}
  }

  function currentSnapshot(){
    let plugin=null;
    if(catalog.active&&typeof catalog.capturePlugin==='function'){
      try{plugin=catalog.capturePlugin()||null;}catch{plugin=null;}
    }
    const view=catalog.active?'plugin':(detailContext?.mode==='play'?'play':(detailContext?'detail':'list'));
    const detail=detailContext?{
      item:snapshotItem(detailContext.item),
      sourceId:text(detailContext.source)?detailContext.source:'',
      episodeIndex:Number.isInteger(detailContext.episodeIndex)?detailContext.episodeIndex:-1,
      episodeLabel:text(detailContext.episodeLabel)?detailContext.episodeLabel:'',
      time:Number.isFinite(detailContext.time)?Math.max(0,detailContext.time):0,
    }:null;
    return {
      version:1,view,active,sub,page,aggregateMode,candidateKey,query:catalog.active?(plugin?.query||''):query,scope,category,
      filter:snapshotFilter(filter),rankKey,followView,group,sort,
      catalogActive:Boolean(catalog.active),catalogSource,plugin,detail,
      scrollY:scrollSnapshot(),focus:activeFocusSnapshot(),
      anchor:view==='list' ? captureScrollAnchor(vodRows(),vodRowKey,0,window.innerHeight) : null,
    };
  }

  const vodRows=()=>body.querySelectorAll('button[data-vod-id],button[data-vod-key]');
  const vodRowKey=row=>row.dataset.vodId||row.dataset.vodKey;
  function captureList(){
    if(privateView?.isActive())return null;
    if(pendingListSnapshot)return pendingListSnapshot;
    if(inDetail||catalog.active||hubActive)return lastListSnapshot;
    const snapshot=currentSnapshot();
    return {...snapshot,focus:snapshot.focus||lastListFocus};
  }
  function rememberList(){
    if(!inDetail&&!catalog.active&&!hubActive)lastListSnapshot=captureList();
  }

  function syncCurrentSnapshot(){
    if(restoringNavigation||closed||privateView?.isActive())return;
    stepHistory?.replace();
  }

  function backOverlay(){
    try{
      const doc=root.ownerDocument||(typeof document!=='undefined'?document:null);
      const fullscreen=doc?.fullscreenElement||doc?.webkitFullscreenElement;
      if(fullscreen){
        try{doc.exitFullscreen?.();}catch{}
        try{doc.webkitExitFullscreen?.();}catch{}
        return true;
      }
      if(picker.closeOverlay?.())return true;
      const currentDialog=dialog;
      if(currentDialog&&currentDialog.open){
        try{currentDialog.dispatchEvent(new Event('cancel',{cancelable:true}));}catch{}
        if(currentDialog.open){try{currentDialog.close?.();}catch{};try{currentDialog.remove?.();}catch{};if(dialog===currentDialog)dialog=null;}
        return true;
      }
      const privateDialog=privateView?.dialog;
      if(privateDialog&&privateDialog.open){
        try{privateDialog.dispatchEvent(new Event('cancel',{cancelable:true}));}catch{}
        return true;
      }
      if(privateView?.handleHubBack?.())return true;
      if(peopleView?.isOpen?.()){
        const peopleState=peopleView.getState?.();
        if(peopleState?.mode==='detail'&&typeof peopleView.goBack==='function'){
          peopleView.goBack();
          return true;
        }
        peopleView.close?.({restoreFocus:true,restoreScroll:true});
        return true;
      }
      const video=root.querySelector?.('video');
      if(video?.webkitDisplayingFullscreen){
        try{video.webkitExitFullscreen?.();}catch{}
        return true;
      }
      const settings=root.querySelector?.('.mp-settings');
      if(settings&&!settings.hidden){
        settings.hidden=true;
        try{
          const buttons=Array.from(root.querySelectorAll('button'));
          const toggle=buttons.find(item=>String(item.textContent||'').trim()==='播放设置');
          toggle?.setAttribute?.('aria-expanded','false');
        }catch{}
        return true;
      }
      if(!recent.hidden){
        recent.hidden=true;
        try{search.blur?.();}catch{}
        return true;
      }
    }catch{}
    return false;
  }
  function changeSource(next,libraryRecord=null,resume=false,candidate=null){
    if(privateView?.isActive())return Promise.resolve();
    rememberList();
    hubLibraryReturn=null;
    showHub(false);
    const target=text(next)?next:'';
    interruptRestore();
    stepHistory?.replace();
    aggregate.stop();
    candidateKey=candidate?.key||'';
    aggregateMode=target===FAVORITE_SOURCES?target:'';
    listingController.abort();
    listingController=new AbortController();
    if(catalog.active || target.startsWith('hpp:')){
      stop();seq++;inDetail=false;detailContext=null;recent.hidden=true;search.value='';
      catalog.active=target.startsWith('hpp:');
      catalogSource=catalog.active?target:'';
      scope='';category='';
      body.hidden=catalog.active;
      if(peopleView.elements?.entry)peopleView.elements.entry.hidden=catalog.active;
      catalog.update?.();
      const pluginId=catalog.active?target.slice(4):'';
      if(!libraryRecord&&!candidate)catalog.choose?.(pluginId);
      if(catalog.active){
        paintNav();
        stepHistory?.push();
        if(libraryRecord||candidate){
          const selected=catalogSource;
          const open=async()=>{
            await catalog.ready;
            if(closed||privateView?.isActive()||catalogSource!==selected)return;
            if(candidate){
              search.value=candidate.query;
              await catalog.openAggregateResult?.(candidate);
            }else await catalog.openRecord?.(libraryRecord,{resume,pluginId});
            if(catalogSource===selected)syncCurrentSnapshot();
          };
          return open();
        }
        return Promise.resolve();
      }
    }
    scope=aggregateMode?'':target;category='';catalogSource='';
    const pending=go(search.value.trim()?'搜索':'推荐',0,1,{}, {record:false});
    stepHistory?.push();
    return pending;
  }
  function selectAllSources(){
    if(privateView?.isActive())return Promise.resolve();
    if(typeof picker.restoreSelection==='function')picker.restoreSelection('');
    else picker.reset();
    return changeSource('');
  }
  function resetScope(){
    aggregateMode='';scope='';category='';catalogSource='';
    if(typeof picker.restoreSelection==='function')picker.restoreSelection('');
    else picker.reset();
  }
  const form=h('form',{class:'vsearch',on:{submit:e=>{e.preventDefault();if(catalog.active){catalog.search(search.value);return}go(search.value.trim()?'搜索':'推荐')}}},search,h('button',{type:'submit'},'搜索'));
  const nav=box('vtabs'),body=box('vbody'),recent=box('vrecent');
  function showRecent(){
    const rows=searches();
    recent.hidden=!rows.length;
    recent.replaceChildren(h('strong',{},'搜索历史'),...rows.map(r=>box('vterm',
      button(r.name,()=>{search.value=r.name;go('搜索')}),
      h('button',{type:'button','aria-label':'移除搜索 '+r.name,on:{click:()=>{sync.remove(Q,r.id);showRecent()}}},'×'))),
      button('清空搜索',()=>{if(confirm('清空当前账号的搜索历史？')){rows.forEach(r=>sync.remove(Q,r.id));showRecent()}}));
  }
  recent.hidden=true;
  search.onfocus=()=>{if(!catalog.active)showRecent()};
  search.oninput=()=>{
    if(catalog.active&&!privateView?.isActive()&&!search.value.trim()&&catalog.capturePlugin?.()?.query){
      void catalog.search('');
    }
  };
  root.addEventListener('focusout',e=>{if(!form.contains(e.relatedTarget)&&!recent.contains(e.relatedTarget))recent.hidden=true});
  form.addEventListener('keydown',closeRecentOnEscape);
  recent.addEventListener('keydown',closeRecentOnEscape);
  function closeRecentOnEscape(event){
    if(event.defaultPrevented||event.key!=='Escape'||recent.hidden)return;
    // Focus fires the search-history opener. Hide the history after returning focus.
    search.focus();
    recent.hidden=true;
    event.preventDefault();
  }
  root.addEventListener('focusin',e=>{
    if(!inDetail&&!catalog.active&&!privateView?.isActive())lastListFocus=captureFocus(e.target);
  },{signal:viewportController.signal});
  const privacyHost=box('vprivate-host');
  root.append(box('vhead',h('h1',{},'点播'),form),recent,picker.element,nav,privacyHost,body);
  // 演员检索是独立面板：只接管 .vhead/.vtabs/.vbody 的显隐，不调用 render()，
  // 所以关闭后原来的推荐/搜索/详情（含播放与预取）仍保持原样。
  const peopleView=createPeopleView({
    root,
    api,
    getSearchInput:()=>search,
    goSearch:()=>go('搜索'),
    onOpen:()=>{recent.hidden=true;picker.element.hidden=true;search.blur()},
    onClose:()=>{picker.element.hidden=false},
  });
  privateView=mountPrivateVod({
    isAdmin:catalog.isAdmin,
    root,
    container:privacyHost,
    toggleContainer:nav,
    h,
    api,
    userId:uid,
    stopHub:()=>catalog.stopHub?.(),
    normalNodes:[form,recent,picker.element,body,peopleView.elements?.entry,peopleView.elements?.panel].filter(Boolean),
    onEnterPrivate:()=>{
      hubLibraryReturn=null;
      showHub(false,{restoreUi:false});
      aggregate.stop(true);invalidateCandidates();
      if(dialog){dialog.close();dialog.remove();dialog=null;}
      picker.closeOverlay?.();
      if(!scope&&active==='搜索'){query=search.value='';active='推荐';page=1;}
      interruptRestore();
      stepHistory?.reset();
      if(catalog.active){
        if(typeof picker.restoreSelection==='function')picker.restoreSelection('');
        else picker.reset();
        scope=category=query=search.value='';
        catalogSource='';
        active='推荐';page=1;sub=0;
        catalog.active=false;
        catalog.choose('');
        catalog.update();
      }
      recent.hidden=true;
      peopleView.close({restoreFocus:false,restoreScroll:false});
      stop();
      body.replaceChildren();
      listingController.abort();
      listingController=new AbortController();
      inDetail=false;
      detailContext=null;
      seq++;
      paintNav();
    },
    onLeavePrivate:()=>{clearHubProviders();if(!closed){
      body.hidden=false;
      if(peopleView.elements?.entry)peopleView.elements.entry.hidden=false;
      inDetail=false;detailContext=null;
      const token=++restoreEpoch;
      void Promise.resolve(render()).then(()=>{
        if(!closed&&token===restoreEpoch&&!privateView?.isActive()){
          try{stepHistory?.replace();}catch{}
        }
      });
    }},
    onLocked:()=>{
      clearHubProviders();
      interruptRestore();
      stepHistory?.reset();
      detailContext=null;
      stop();
    },
  });
  catalog.capture=()=>privateView?.isActive()?null:currentSnapshot();
  catalog.captureList=captureList;
  catalog.restore=restoreNavigation;
  catalog.backOverlay=backOverlay;
  stepHistory=catalog.steps||createStepHistory({capture:catalog.capture,restore:restoreNavigation,backOverlay});
  catalog.back=()=>stepHistory.back({samePage:true});
  catalog.refreshStep=syncCurrentSnapshot;
  catalog.beforeStep=()=>{
    if(closed||privateView?.isActive()||restoringNavigation)return false;
    interruptRestore();
    stepHistory?.replace();
    return true;
  };
  catalog.afterStep=()=>{
    if(closed||privateView?.isActive()||restoringNavigation||!catalog.active)return false;
    return stepHistory?.push()||false;
  };
  // Drop any completed or in-flight prefetch. The prefetch uses the playing
  // lease, so it must never release that lease here (proxy keeps existing
  // tokens valid even when the lease row is re-pointed).
  function disposePrefetch(){
    prefetchTask++;
    prefetchAbort?.abort();prefetchAbort=null;
    const old=prefetch;prefetch=null;
    old?.cache?.clear?.();
  }
  // Consume a ready prefetch for this exact episode/lease, or discard it.
  function takePrefetch(episode,allow){
    prefetchTask++;
    prefetchAbort?.abort();prefetchAbort=null;
    const old=prefetch;prefetch=null;
    if(old&&allow&&isPrefetchUsable(old,{episode,leaseId:lease,now:Date.now()}))return old;
    old?.cache?.clear?.();
    return null;
  }
  function destroyTuxiaobeiMedia(){
    tuxiaobeiDetailSeq++;
    tuxiaobeiDetailAbort?.abort();
    tuxiaobeiDetailAbort=null;
    const video=tuxiaobeiVideo;
    tuxiaobeiVideo=null;
    if(video){
      try{video.pause()}catch{}
      try{video.removeAttribute('src')}catch{}
      try{video.load()}catch{}
    }
  }
  function destroyTuxiaobei(){
    tuxiaobeiListSeq++;
    tuxiaobeiAbort?.abort();
    tuxiaobeiAbort=null;
    destroyTuxiaobeiMedia();
  }
  async function openTuxiaobei(item,id,stage){
    if(closed||privateView?.isActive()||id!==seq||scope!==TUXIAOBEI_SOURCE||
      !item||!/^\d+$/.test(String(item.id||'')))return;
    destroyTuxiaobeiMedia();
    const request=++tuxiaobeiDetailSeq;
    const controller=new AbortController();
    tuxiaobeiDetailAbort=controller;
    const fallbackName=text(item.name)&&item.name.trim()?item.name.trim().slice(0,160):'兔小贝影片';
    stage.hidden=false;
    stage.replaceChildren(note('正在解析 '+fallbackName+'…'));
    try{stage.scrollIntoView?.({block:'start'})}catch{}
    try{
      const data=await api('/api/vod/tuxiaobei?id='+encodeURIComponent(String(item.id)),{signal:controller.signal});
      if(closed||privateView?.isActive()||id!==seq||scope!==TUXIAOBEI_SOURCE||
        request!==tuxiaobeiDetailSeq||controller.signal.aborted)return;
      const url=tuxiaobeiDirectUrl(data?.url);
      if(!url){
        stage.replaceChildren(note('播放地址不符合兔小贝 HTTPS MP4 直连限制。'),
          button('重试',()=>{void openTuxiaobei(item,id,stage)}));
        return;
      }
      const name=text(data?.name)&&data.name.trim()?data.name.trim().slice(0,160):fallbackName;
      const video=h('video',{controls:true,playsinline:true,preload:'metadata'});
      video.dataset.tuxiaobeiId=String(item.id);
      const tip=note('正在直连兔小贝媒体…');
      video.onloadedmetadata=()=>{tip.textContent='媒体已就绪，点击播放。'};
      video.onplaying=()=>{tip.textContent='正在播放 · '+name};
      video.onerror=()=>{tip.textContent='视频加载失败，请重试或切换影片。'};
      tuxiaobeiVideo=video;
      stage.replaceChildren(h('h2',{},name),video,tip);
      try{stage.scrollIntoView?.({block:'start'})}catch{}
      video.src=url;
      try{const started=video.play();if(started&&typeof started.catch==='function')started.catch(()=>{})}catch{}
    }catch{
      if(closed||privateView?.isActive()||id!==seq||scope!==TUXIAOBEI_SOURCE||
        request!==tuxiaobeiDetailSeq||controller.signal.aborted)return;
      stage.replaceChildren(note('兔小贝影片暂时无法加载，请重试。'),
        button('重试',()=>{void openTuxiaobei(item,id,stage)}));
    }
  }
  function renderTuxiaobei(id){
    if(closed||id!==seq||scope!==TUXIAOBEI_SOURCE)return Promise.resolve();
    destroyTuxiaobeiMedia();
    tuxiaobeiAbort?.abort();
    const controller=new AbortController();
    tuxiaobeiAbort=controller;
    const request=++tuxiaobeiListSeq;
    const q=query.trim();
    const title=h('h2',{},q?'“'+q+'” 的搜索结果':'兔小贝推荐');
    const info=note('正在加载兔小贝内容…');
    const grid=box('vgrid');
    const stage=box('vstage');
    stage.hidden=true;
    let retryButton=null;
    const section=box('vsection',box('vtitle',title,button('刷新',()=>{
      if(!closed&&id===seq&&scope===TUXIAOBEI_SOURCE)void renderTuxiaobei(id);
    })),info,stage,grid);
    body.replaceChildren(section);
    const current=()=>!closed&&id===seq&&request===tuxiaobeiListSeq&&
      scope===TUXIAOBEI_SOURCE&&!controller.signal.aborted&&!privateView?.isActive();
    const fail=message=>{
      if(!current())return;
      info.setAttribute('role','alert');
      info.textContent=message;
      grid.replaceChildren();
      retryButton?.remove();
      retryButton=button('重试',()=>{if(current())void renderTuxiaobei(id)},'vprimary');
      section.append(retryButton);
    };
    return Promise.resolve().then(()=>api('/api/vod/tuxiaobei?q='+encodeURIComponent(q),{signal:controller.signal})).then(data=>{
      if(!current())return;
      if(!data||!Array.isArray(data.list))throw new Error('invalid');
      const rows=[],seen=new Set();
      for(const raw of data.list){
        if(!raw||typeof raw!=='object')continue;
        const rawId=String(raw.id??''),name=text(raw.name)?raw.name.trim():'';
        if(!/^\d{1,12}$/.test(rawId)||!name||seen.has(rawId))continue;
        seen.add(rawId);
        rows.push({id:rawId,name:name.slice(0,160)});
      }
      grid.replaceChildren(...rows.map(item=>button([
        poster({name:item.name}),
        h('strong',{},item.name),
        h('span',{class:'vhint'},'兔小贝 · TVBox'),
      ],()=>{void openTuxiaobei(item,id,stage)},'vcard',{vodId:'tuxiaobei-'+item.id})));
      info.removeAttribute('role');
      info.textContent=rows.length?'共 '+rows.length+' 部':'没有找到内容，换个关键词试试。';
      retryButton?.remove();retryButton=null;
    }).catch(()=>fail('兔小贝内容暂时无法加载，请重试。'));
  }
  function stop({keepalive=false,keepPlayer=false,keepLease=false}={}){
    aggregate.stop();
    destroyTuxiaobei();
    ++playing;cleanupPlayback?.();cleanupPlayback=null;
    if(!keepPlayer){detachPlayer?.();detachPlayer=null}
    changeEpisode=null;
    save?.();save=null;
    player?.destroy();player=null;
    disposePrefetch();playingCache?.clear();playingCache=null;
    const v=body.querySelector('video');
    if(v){v.pause();v.removeAttribute('src');v.load()}
    if(lease&&!keepLease){
      const id=lease;lease=null;
      return api('/api/play/stop',{method:'POST',body:{leaseId:id},...(keepalive?{keepalive:true}:{})}).catch(()=>{});
    }
    return Promise.resolve();
  }
  const stopVodForHubHook=()=>stop();
  catalog.stopVodForHub=stopVodForHubHook;
  function go(tab,index=0,pg=1,nextFilter={},options={}){
    if(privateView?.isActive())return Promise.resolve();
    hubLibraryReturn=null;
    showHub(false);
    const record=options.record!==false;
    if(record){
      interruptRestore();
      stepHistory?.replace();
    }
    candidateKey='';
    if(options.scope!==undefined)scope=options.scope;
    if(options.category!==undefined)category=options.category;
    if(scope && tab==='推荐')tab='片源首页';
    filter=nextFilter;
    active=tab;sub=index;page=pg;batch=false;chosen.clear();recent.hidden=true;
    if(!scope&&(active==='收藏'||active==='追剧')){
      checked.clear();
      void refreshHgLibrary({paint:false});
    }
    if(tab!=='搜索')search.value='';
    query=search.value.trim();
    if(query&&pg===1){
      sync.put(Q,{id:searches().find(x=>x.name===query)?.id||crypto.randomUUID(),name:query});
      searches().slice(20).forEach(r=>sync.remove(Q,r.id));
    }
    const pending=render();
    window.scrollTo(0,0);
    if(record)stepHistory?.push();
    return pending;
  }
  function openDetailFromList(item,resume=false){
    if(privateView?.isActive())return Promise.resolve();
    rememberList();
    interruptRestore();
    stepHistory?.replace();
    const pending=detail(item,resume);
    stepHistory?.push();
    return pending;
  }
  function poster(v){
    const p=box('vposter',h('span',{'aria-hidden':'true'},v.name));
    if(v.pic && /^https:\/\//.test(v.pic)){
      const img=h('img',{src:v.pic,alt:'',loading:'lazy',referrerpolicy:'no-referrer'});
      img.onerror=()=>img.remove();p.append(img);
    }
    return p;
  }
  function primaryVodRef(v){
    const fromSources=Array.isArray(v?.sources)?v.sources.find(ref=>ref?.sourceType==='vod'&&(ref.playId||ref.itemId)):null;
    if(fromSources)return fromSources;
    if(Array.isArray(v?.options)&&v.options.length){const ref=vodSourceRef(v.options[0]);if(ref)return ref;}
    if(text(v?.playId))return vodSourceRef({playId:v.playId,sourceId:v.sourceId,source:v.source});
    return null;
  }
  function openLibraryRecord(v,resume=false){
    if(!v||!Array.isArray(v.sources))return openDetailFromList(v,resume);
    const hppRefs=v.sources.filter(ref=>ref?.sourceType==='hpp');
    const hppAvailable=hppRefs.find(ref=>!catalog.pluginIds||catalog.pluginIds.has(ref.sourceId));
    const vodRef=primaryVodRef(v);
    const last=v.lastSource&&typeof v.lastSource==='object'?v.lastSource:null;
    const openHpp=ref=>{
      picker.restoreSelection('hpp:'+ref.sourceId);
      return changeSource('hpp:'+ref.sourceId,v,resume);
    };
    if(last?.sourceType==='hpp'&&hppAvailable)return openHpp(hppAvailable);
    if(last?.sourceType==='hpp'&&!hppAvailable&&vodRef)return openDetailFromList(v,resume);
    if(last?.sourceType==='vod'&&vodRef)return openDetailFromList(v,resume);
    if(hppAvailable&&!vodRef)return openHpp(hppAvailable);
    if(vodRef)return openDetailFromList(v,resume);
    const hppAny=hppRefs[0];
    if(hppAny)return openHpp(hppAny);
    if(text(v.name)){search.value=v.name;go('搜索');return}
    render();
  }
  function card(v,rank=0,hist=false,fav=false){
    const p=poster(v);
    if(rank)p.append(h('b',{class:'vnum'},String(rank).padStart(2,'0')));
    if(v.note)p.append(h('small',{},v.note));
    if(fav&&v.fresh)p.append(h('b',{class:'vnew'},'有更新'));
    const record=hist?v:fav&&history().find(r=>same(v,r));
    if(record)p.append(h('progress',{max:record.duration||1,value:record.completed?record.duration:record.time||0}));
    if(v.rating>0&&!rank)p.append(h('span',{class:'vrating'},'★ '+Number(v.rating).toFixed(1)));
    const rankText=!rank?'':rankKey==='updated'?ymd(v.updated*1000)+' 更新':rankKey==='rating'?(v.ratingSource||'评分')+' '+Number(v.rating).toFixed(1):Number(v[rankKey]).toLocaleString()+' 次播放';
    const hint=record?(record.completed?'已看完 · '+record.label:record.label+' · '+clock(record.time)+' / '+clock(record.duration)):rank?rankText:[v.year,v.type].filter(Boolean).join(' · ');
    const b=button([p,h('strong',{},v.name),h('span',{class:'vhint'},hint)],()=>{
      if(!fav||!batch)return openLibraryRecord(v,hist);
      if(chosen.has(v.id))chosen.delete(v.id);else chosen.add(v.id);
      b.setAttribute('aria-pressed',String(chosen.has(v.id)));
      body.querySelector('.vcount').textContent='已选 '+chosen.size+' 部';
    },'vcard',{vodId:String(v.playId||v.id||'')});
    if(fav&&batch)b.setAttribute('aria-pressed',String(chosen.has(v.id)));
    b.title=v.name;
    if(!hist)return b;
    const del=button('×',()=>{vodLibrary.removeHistory(v);render()},'vdelete');
    del.setAttribute('aria-label','移除 '+v.name);
    return box('vrecord',b,del);
  }
  function hgLibraryCard(item){
    let busy=false;
    const status=h('span',{class:'vhint hg-library-card-status',role:'status','aria-live':'polite'},
      item.available?'':'此来源暂不可用');
    const open=button([poster({name:item.title}),h('strong',{},item.title),
      h('span',{class:'vhint'},item.episodeCount+' 集')],async()=>{
      if(busy||!item.available)return;
      busy=true;open.disabled=true;status.textContent='正在打开…';
      try{
        if(typeof catalog.hgReopen!=='function')throw new Error('HGhub 收藏打开功能尚未接线');
        hubLibraryReturn={source:picker.getSelection(),active,sub,page,scrollY:scrollSnapshot()};
        picker.restoreSelection('hub:'+item.provider);
        showHub(true);
        await catalog.hgReopen(item.provider,item.key);
      }catch(error){
        returnToLibrary();
        status.textContent=error?.message==='HGhub 收藏打开功能尚未接线'
          ?error.message:'暂时无法打开，请稍后重试。';
      }finally{busy=false;open.disabled=!item.available;}
    },'vcard',{hgLibraryKey:item.key});
    open.disabled=!item.available;
    open.title=item.available?'打开 '+item.title:'来源暂不可用';
    const follow=button(item.tracking?'停止追剧':'加入追剧',async()=>{
      if(busy)return;
      busy=true;follow.disabled=remove.disabled=true;status.textContent='正在保存…';
      try{acceptHgLibraryItems(await hgLibraryClient.track(item.key,!item.tracking));}
      catch{status.textContent='操作失败，请稍后重试。';}
      finally{busy=false;follow.disabled=remove.disabled=false;}
    },'hg-library-action');
    const remove=button('取消收藏',async()=>{
      if(busy)return;
      busy=true;follow.disabled=remove.disabled=true;status.textContent='正在保存…';
      try{acceptHgLibraryItems(await hgLibraryClient.remove(item.key));}
      catch{status.textContent='操作失败，请稍后重试。';}
      finally{busy=false;follow.disabled=remove.disabled=false;}
    },'hg-library-action');
    return box('vrecord hg-library-card',open,box('hg-library-actions',follow,remove),status);
  }
  function hgLibrarySection(title,items){
    const refresh=button(hgLibraryLoading?'正在刷新…':'刷新 HGhub',()=>{void refreshHgLibrary()});
    refresh.disabled=hgLibraryLoading;
    const section=box('vsection hg-library-section',box('vtitle',h('h2',{},title+' · '+items.length),refresh));
    if(title==='HGhub 追剧')section.append(note('独立显示普通 HGhub 追剧记录，不受上方普通点播筛选影响。'));
    if(hgLibraryLoading)section.append(note(hgLibraryLoaded?'正在刷新 HGhub 收藏…':'正在读取 HGhub 收藏…'));
    if(hgLibraryError)section.append(note(hgLibraryError),button('重试',()=>{void refreshHgLibrary()}));
    if(items.length)section.append(box('vgrid',items.map(hgLibraryCard)));
    else if(!hgLibraryLoading&&!hgLibraryError)section.append(note('这里还没有 HGhub 记录。'));
    return section;
  }
  function historySection(limit){
    const list=history().slice(0,limit);
    return box('vsection',box('vtitle',h('h2',{},limit===6?'继续观看':'观看历史'),
      limit===6?button('全部历史 ›',()=>go('历史')):button('清空历史',()=>{
        if(list.length && confirm('清空当前账号在所有设备上的点播历史？')){vodLibrary.clearHistory();render()}
      })),list.length?box('vgrid',list.map(v=>card(v,0,true))):note('播放后，可在这里接着看。'));
  }
  function editGroup(g){
    const name=prompt(g?'重命名分组':'新建收藏分组',g?.name||'')?.trim();
    if(!name)return;
    if(name.length>24||['全部收藏','默认收藏'].includes(name)||groups().some(x=>x.id!==g?.id&&x.name===name)){
      alert('请输入 24 字以内且不重复的分组名');return;
    }
    const id=g?.id||crypto.randomUUID();
    sync.put(G,{id,name});return id;
  }
  function pick(rows,done,mode='收藏到'){
    const initial=rows[0],existing=favorites().find(x=>same(initial,x));
    const ids=new Set(mode==='收藏到'?existing?.groups||[]:[]);
    const options=box('vgroups');
    function draw(){
      options.replaceChildren(...[{id:'',name:'默认收藏'},...groups()].map(g=>{
        const input=h('input',{type:'checkbox',checked:ids.has(g.id),on:{change:()=>{
          if(input.checked)ids.add(g.id);else ids.delete(g.id);
        }}});
        return h('label',{},input,g.name);
      }));
    }
    draw();
    const close=()=>{dialog.close();dialog.remove();dialog=null};
    dialog=h('dialog',{class:'vpick','aria-label':mode,on:{cancel:e=>{e.preventDefault();close()}}},
      h('h2',{},mode),note(rows.length===1?initial.name:'已选 '+rows.length+' 部'),options,note('未勾选分组时加入默认收藏。'),
      button('＋ 新建分组',()=>{const id=editGroup();if(id){ids.add(id);draw()}}),
      box('vactions',mode==='收藏到'&&existing&&button('取消收藏',()=>{vodLibrary.removeFavorite(existing);close();done()}),
        button('取消',close),button('确定',()=>{
          for(const row of rows){
            const prev=mode==='收藏到'?existing:row;
            const target=prev||{...row,added:Date.now()};
            const next=mode==='添加到分组'?new Set([...target.groups,...ids]):ids;
            if(vodLibrary.saveFavorite(target,{groups:next.size?[...next]:[''],added:target.added||Date.now()})===false){alert('未能保存，请减少分组数量再试。');return}
          }
          close();done();
        },'selected')));
    root.append(dialog);dialog.showModal();
  }
  function library(){
    const all=favorites(),gs=groups(),g=gs.find(x=>x.id===group);
    if(!g&&group!=='default')group='';
    const list=all.filter(v=>!group||(g?v.groups.includes(group):v.groups.includes('')||!gs.some(x=>v.groups.includes(x.id))));
    const showHgLibrary=!group||group==='default';
    const hgItems=showHgLibrary?hgLibraryItems:[];
    if(sort==='name')list.sort((a,b)=>a.name.localeCompare(b.name,'zh'));
    if(sort==='updated')list.sort((a,b)=>(b.updated||0)-(a.updated||0));
    const reset=()=>{batch=false;chosen.clear();render()};
    const withSelected=fn=>{const rows=list.filter(v=>chosen.has(v.id));if(rows.length)fn(rows);else alert('请先选择影片')};
    const order=h('select',{'aria-label':'收藏排序',on:{change:()=>{sort=order.value;render()}}},
      [['added','收藏时间'],['updated','更新时间'],['name','影片名称']].map(([value,label])=>h('option',{value,selected:sort===value},label)));
    body.append(box('vtitle',h('h2',{},'我的收藏 · '+(list.length+(hgLibraryLoaded?hgItems.length:0))),button('＋ 新建分组',()=>{const id=editGroup();if(id){group=id;reset()}})),
      box('vsubs',[{id:'',name:'全部收藏'},{id:'default',name:'默认收藏'},...gs].map(x=>button(x.name,()=>{group=x.id;reset()},group===x.id?'selected':''))),
      box('vactions',order,g&&button('重命名',()=>{if(editGroup(g))render()}),
        g&&button('删除分组',()=>{
          if(!confirm('删除分组「'+g.name+'」？其中的影片仍会保留在收藏里。'))return;
          sync.remove(G,g.id);
          for(const v of all.filter(x=>x.groups.includes(g.id))){
            const rest=v.groups.filter(x=>x!==g.id);vodLibrary.saveFavorite(v,{groups:rest.length?rest:['']});
          }
          group='';reset();
        }),button(batch?'完成':'批量管理',()=>{batch=!batch;chosen.clear();render()},batch?'selected':''),
        button('检查更新',()=>{checked.clear();render()})));
    if(batch)body.append(box('vactions',h('strong',{class:'vcount'},'已选 '+chosen.size+' 部'),
      button('全选',()=>{list.forEach(x=>chosen.add(x.id));render()}),
      button('添加到分组',()=>withSelected(rows=>pick(rows,reset,'添加到分组'))),
      button('移动到',()=>withSelected(rows=>pick(rows,reset,'移动到'))),
      button('取消收藏',()=>withSelected(rows=>{if(confirm('取消收藏所选的 '+rows.length+' 部影片？')){rows.forEach(x=>vodLibrary.removeFavorite(x));reset()}}))));
    if(list.length)body.append(box('vgrid',list.map(v=>card(v,0,false,true))));
    else if(!showHgLibrary||(!hgLibraryLoading&&!hgLibraryError&&!hgItems.length))body.append(note('这里还没有影片。进入影片详情，点击「☆ 收藏」即可加入。'));
    if(showHgLibrary)body.append(hgLibrarySection('HGhub 收藏',hgItems));
    if(!batch)checkUpdates(list,seq);
  }
  async function checkUpdates(list,id){
    const queue=list.filter(v=>!checked.has(v.id)).slice(0,20);
    if(!queue.length)return;
    const info=note('正在检查收藏更新…');body.querySelector('.vgrid').before(info);
    let failed=0,changed=false;
    async function worker(){
      while(queue.length&&id===seq){
        const old=queue.shift();
        try{
          const playId=primaryVodRef(old)?.playId||old.playId;
          if(!playId){checked.add(old.id);continue;}
          const latest=await fetchDetail(playId);
          if(id!==seq)return;
          checked.add(old.id);
          const v=favorites().find(r=>r.id===old.id);
          if(!v||title(v.name)!==title(latest.name)||primaryVodRef(v)?.playId!==latest.id)continue;
          const count=latest.episodes.length;
          if(count>v.count||latest.note!==v.note||latest.updated!==v.updated){
            vodLibrary.saveFavorite({...v,note:latest.note,updated:latest.updated,count,fresh:v.fresh||count>v.count});
            changed=true;
          }
        }catch{if(id===seq){checked.add(old.id);failed++;}}
      }
    }
    await Promise.all([worker(),worker()]);
    if(id!==seq)return;
    if(changed){render();return}
    info.textContent=failed?'部分片源暂不可用，请稍后重试。':'本批检查完成';
    if(list.some(v=>!checked.has(v.id)))info.append(button('继续检查',()=>{info.remove();checkUpdates(list,id)}));
  }
  function load(cat,idx=0,pg=1,q='',onCached){
    let params;
    if(scope){
      params=new URLSearchParams({source:scope,page:pg});
      if(q)params.set('q',q);
      else if(category)params.set('category',category);
    }else{
      params=new URLSearchParams({cat,sub:idx,page:pg,q});
    }
    const url='/api/vod?'+params;
    const {signal}=listingController;
    if(q)return api(url,{signal});
    return readVodCatalogShelf(vodLists,url,sharedSignal=>api(url,{signal:sharedSignal||signal}),{onCached});
  }
  function refreshCatalog(){
    vodLists.clear();
    vodMetadata.clear();
    return render();
  }
  const ymd=ms=>new Date(ms).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
  function followed(){
    return favorites().filter(v=>v.tracking??(v.count>1));
  }
  function followCenter(id){
    const rows=followed(), watched=history(),hgRows=hgLibraryItems.filter(item=>item.tracking);
    const counts=rows.filter(x=>x.fresh).length;
    const newItems=rows.filter(x=>x.fresh);
    const stamps=Array.from({length:7},(_,i)=>Date.now()-(6-i)*86400000);
    const visibleOn=ms=>rows.filter(v=>v.updated>0&&ymd(v.updated*1000)===ymd(ms));
    const head=box('vtitle',h('h2',{},'追剧中心 · '+(rows.length+(hgLibraryLoaded?hgRows.length:0))),
      button('检查更新',()=>{checked.clear();render()}));
    const week=box('vweek',stamps.map((ms,i)=>{
      const day=ymd(ms),total=visibleOn(ms).length;
      const label=new Date(ms).toLocaleDateString('zh-CN',{weekday:'short',timeZone:'Asia/Shanghai'});
      return button([h('span',{},i===6?'今天':label),h('strong',{},day.slice(5).replace('-','/')),h('small',{},total?total+' 部':'—')],
        ()=>{followView=followView===day?'all':day;render()},followView===day?'selected':'');
    }));
    const grid=box('vgrid');
    const latest=rows.filter(v=>{const r=watched.find(w=>same(w,v));return r&&r.completed&&r.ep===v.count-1&&!v.fresh});
    const filtered=followView==='all'?rows:followView==='fresh'?newItems:followView==='done'?latest:
      rows.filter(v=>v.updated>0&&ymd(v.updated*1000)===followView);
    filtered.sort((a,b)=>Number(!!b.fresh)-Number(!!a.fresh)||(b.updated||0)-(a.updated||0));
    for(const v of filtered){
      const rec=watched.find(r=>same(r,v));
      const label=rec?rec.completed&&rec.ep+1<v.count?'继续下一集':rec.completed?'重看本集':'继续观看':'开始观看';
      grid.append(box('vfollow',card(v,0,false,true),button(label,()=>openLibraryRecord(v,true)),
        button('不再追剧',()=>{vodLibrary.setTracking(v,false);render()})));
    }
    body.append(head,box('vcalendar',h('strong',{},'更新日历'),note('按片源最近一次更新显示，日期为北京时间。'),week),
      box('vsubs',[['all','全部追剧'],['fresh','有更新 · '+counts],['done','已追平']].map(([key,label])=>
        button(label,()=>{followView=key;render()},key===followView?'selected':''))),grid);
    if(!filtered.length&&!hgRows.length)body.append(note(rows.length?'此筛选下没有影片。':'收藏多集影片后会自动追剧，也可以在影片详情中开启追剧。'));
    else if(!filtered.length&&followView!=='all')body.append(note('当前筛选下没有普通点播记录；HGhub 追剧在下方单独显示。'));
    body.append(hgLibrarySection('HGhub 追剧',hgRows));
    checkUpdates(rows,id);
  }

  function paintDiscovery(id,slot,pool){
    if(seq!==id)return;
    const rows=mergeCandidates(pool),children=[];
    const following=followed().slice().sort((a,b)=>Number(!!b.fresh)-Number(!!a.fresh)||
      (Number(b.updated)||0)-(Number(a.updated)||0)).slice(0,6);
    if(following.length)children.push(box('vsection',box('vtitle',h('h2',{},'我的追剧'),button('全部追剧 ›',()=>go('追剧'))),
      box('vgrid',following.map(v=>card(v,0,false,true)))));
    const add=(label,list,extra)=>list.length&&children.push(box('vsection',box('vtitle',h('h2',{},label),extra),box('vgrid',list.map(v=>card(v)))));
    add('今日更新',todayUpdates(rows));
    add('本周热门',weeklyHot(rows));
    add('高分精选',topRated(rows));
    const seed=latestWatched(history());
    if(seed){
      const related=becauseYouWatched(rows,seed);
      if(related.length)children.push(box('vsection',box('vtitle',h('h2',{},'因为你看过《'+seed.name.trim()+'》')),
        box('vgrid',related.map(v=>card(v)))));
    }
    const prior=[...history().slice(0,20),...favorites().slice(0,20)];
    const ranked=guessYouLike(rows,prior,Infinity);
    if(ranked.length){
      let start=0;
      const grid=box('vgrid');
      function fill(){
        grid.replaceChildren(...ranked.slice(start,start+6).map(v=>card(v)));
        start=(start+6)%ranked.length;
      }
      fill();
      children.push(box('vsection',box('vtitle',h('h2',{},'猜你喜欢'),ranked.length>6&&button('换一批',fill)),
        note('根据你的观看和收藏，优先推荐相近题材、地区和演员的影片。'),grid));
    }
    slot.replaceChildren(...children);
  }

  const orders={hitsDay:'日榜',hits:'热播榜',rating:'口碑榜',updated:'新鲜榜',hitsWeek:'周榜',hitsMonth:'月榜'};
  function shelves(id,rank){
    const personal=box('vpersonal vdiscover'),pool=[];
    if(rank){
      body.append(box('vsubs',Object.entries(orders).map(([key,label])=>button(label,()=>{rankKey=key;render()},rankKey===key?'selected':''))),
        note('榜单按各分类本次载入的片源数据排序，缺少对应数据的影片不参与排名。'));
    }else{
      body.append(personal);
      paintDiscovery(id,personal,pool);
    }
    let pending=genres.length;
    const jobs=genres.map(async (g,i)=>{
      const idx=i===0?2:0;
      const row=box('vsection',box('vtitle',h('h2',{},rank?g+orders[rankKey]:g),
        button('更多 ›',()=>{go(g,idx,1,rank?{sort:rankKey}:{});})),note('正在加载…'));
      body.append(row);
      let painted=false;
      const paint=data=>{
        if(seq!==id)return;
        const ordered=rank?data.list.filter(v=>v[rankKey]>0).sort((a,b)=>b[rankKey]-a[rankKey]):data.list;
        row.lastChild.replaceWith(ordered.length?box('vgrid',ordered.slice(0,6).map((v,n)=>card(v,rank?n+1:0))):note(rank?'此分类暂无可用榜单数据':'暂无可用影片'));
        painted=true;
      };
      try{
        const data=await load(i,idx,1,'',rank?undefined:paint);
        if(seq!==id)return;
        if(!painted)paint(data);
        if(!rank){
          pool.push(...data.list);
          paintDiscovery(id,personal,pool);
        }
      }catch{
        if(seq!==id||painted)return;
        row.lastChild.replaceWith(button('暂时无法加载，点击重试',refreshCatalog));
      }
      finally{if(!--pending&&!rank&&seq===id)paintDiscovery(id,personal,pool)}
    });
    return Promise.all(jobs);
  }
  function resultList(container,data){
    const list=data.list,options=box('vactions vfilters'),grid=box('vgrid'),info=note('');
    const fields={type:'类型',genres:'题材',year:'年份',area:'地区',status:'状态',source:'片源',actors:'演员',director:'导演'};
    const read=(v,key)=>key==='source'?v.options.map(o=>o.source):Array.isArray(v[key])?v[key]:v[key]?[String(v[key])]:[];
    function refresh(){
      const rows=list.filter(v=>(!filter.minimum||v.rating>=Number(filter.minimum))&&Object.keys(fields).every(k=>!filter[k]||read(v,k).includes(filter[k])));
      if(filter.sort)rows.sort((a,b)=>(Number(b[filter.sort])||0)-(Number(a[filter.sort])||0));
      info.textContent='本页 '+rows.length+' / '+list.length+' 部'+(data.partial?' · 部分来源暂不可用':'');
      grid.replaceChildren(...rows.map(v=>card(v)));
      if(!rows.length)grid.append(note(list.length?'没有匹配的影片，试试重置筛选或翻页。':'没有找到可播放的条目，请尝试其他关键词或分类。'));
    }
    function select(k,label,values){
      const element=h('select',{'aria-label':label,dataset:{vodFilter:k},on:{change:()=>{
        interruptRestore();
        stepHistory?.replace();
        filter[k]=element.value;
        refresh();
        stepHistory?.push();
      }}},h('option',{value:''},label),values.map(([value,name])=>h('option',{value,selected:filter[k]===value},name)));
      options.append(element);
    }
    for(const [key,label] of Object.entries(fields)){
      const values=[...new Set([...list.flatMap(v=>read(v,key)),filter[key]].filter(Boolean))].sort((a,b)=>String(a).localeCompare(String(b),'zh'));
      if(key==='year')values.reverse();
      if(values.length>1||filter[key])select(key,'全部'+label,values.map(v=>[v,v]));
    }
    if(list.some(v=>v.rating>0)||filter.minimum)select('minimum','全部评分',['6','7','8','9'].map(x=>[x,x+' 分及以上']));
    select('sort','综合排序',Object.entries({...orders,year:'上映年份'}));
    options.append(button('重置筛选',()=>{
      interruptRestore();
      stepHistory?.replace();
      filter={};
      resultList(container,data);
      stepHistory?.push();
    }));
    const advance=n=>go(active,sub,n,filter);
    container.replaceChildren(options,info,grid,box('vpager',page>1&&button('‹ 上一页',()=>advance(page-1),'',{vodPager:'prev'}),h('span',{},'第 '+page+' 页'),data.more&&button('下一页 ›',()=>advance(page+1),'',{vodPager:'next'})));
    refresh();
  }

  function paintNav(){
    const focusedTab=nav.contains(document.activeElement)?document.activeElement.dataset?.vodTab:'';
    function tabButton(label,activate){
      const current=active===label;
      const tab=button(label,activate,current?'selected':'',{vodTab:label});
      if(current)tab.setAttribute('aria-current','true');
      return tab;
    }
    function restoreTabFocus(){
      if(!focusedTab)return;
      Array.from(nav.querySelectorAll('[data-vod-tab]'))
        .find(tab=>tab.dataset.vodTab===focusedTab)?.focus({preventScroll:true});
    }
    if(privateView?.isActive()){
      nav.classList.add('is-private');
      nav.replaceChildren(privateView.bar);
      return;
    }
    nav.classList.remove('is-private');
    if(catalog.active){
      nav.replaceChildren(...[button('返回',()=>catalog.back()),otherSources(),button('全部来源',()=>selectAllSources(),'',{vodAction:'allSources'}),privateView?.bar].filter(Boolean));
      return;
    }
    if(scope){
      const items=[tabButton('片源首页',()=>go('片源首页',0,1,{}, {category:''})),
        button('返回',()=>catalog.back()),button('全部来源',()=>selectAllSources(),'',{vodAction:'allSources'}),
        button('刷新目录',refreshCatalog,'',{vodAction:'refreshCatalog'})];
      if(candidateSets.has(candidateKey))items.splice(1,0,otherSources());
      if(privateView?.bar)items.push(privateView.bar);
      nav.replaceChildren(...items);
      restoreTabFocus();
      return;
    }
    const items=[];
    for(const t of tabs){
      if(t==='收藏'&&privateView?.bar)items.push(privateView.bar);
      items.push(tabButton(t,()=>go(t)));
    }
    if(!aggregateMode&&['推荐','榜单',...genres].includes(active))items.push(button('刷新目录',refreshCatalog,'',{vodAction:'refreshCatalog'}));
    nav.replaceChildren(...items);
    restoreTabFocus();
  }

  function render(){
    if(catalog.active)return Promise.resolve();
    stop();inDetail=false;detailContext=null;const id=++seq;
    paintNav();
    if(scope===TUXIAOBEI_SOURCE){
      if(!tuxiaobeiEnabled()){
        scope='';category='';query='';search.value='';active='推荐';
        if(typeof picker.restoreSelection==='function')picker.restoreSelection('');
        else picker.reset();
        return render();
      }
      return renderTuxiaobei(id);
    }
    if(scope){
      const slot=box('vsection',note('正在加载所选片源…'));
      body.replaceChildren(slot);
      return load(0,0,page,query).then(data=>{
        if(seq!==id)return;
        if(query)slot.before(h('h2',{},'“'+query+'” 的站内搜索结果'));
        else {
          slot.before(createCategoryPicker(h,data.categories,category,value=>{
            go('片源首页',0,1,{}, {category:value});
          }));
          if(!data.categories?.length){slot.remove();return}
          if(data.listingUnavailable){
            slot.replaceChildren(note('本页加载失败，可以切换分类或重试。'),button('重试',refreshCatalog));
            return;
          }
        }
        resultList(slot,data);
      }).catch(()=>{
        if(seq!==id)return;
        slot.replaceChildren(note('当前片源暂时不可用，请重试、搜索片名或切换片源。'),button('重新加载',refreshCatalog));
      });
    }
    body.replaceChildren();
    if(active==='搜索'&&query){
      const slot=box('vsection aggregate-search');
      body.append(slot);
      return aggregate.show(slot,{query,page,mode:aggregateMode,restore:restoringNavigation});
    }
    if(aggregateMode&&active==='推荐'){
      body.append(note('使用顶部搜索框查找常用来源中的影片。可在「管理搜索范围」中设置常用来源。'));
      return Promise.resolve();
    }
    if(active==='追剧'){followCenter(id);return Promise.resolve()}
    if(active==='收藏'){library();return Promise.resolve()}
    if(active==='历史'){body.append(historySection(Infinity));return Promise.resolve()}
    if(active==='推荐'||active==='榜单'){
      const rank=active==='榜单';
      if(!rank && history().length)body.append(historySection(6));
      if(!rank && favorites().length)body.append(box('vsection',box('vtitle',h('h2',{},'我的收藏'),button('全部收藏 ›',()=>go('收藏'))),box('vgrid',favorites().slice(0,6).map(v=>card(v,0,false,true)))));
      return shelves(id,rank);
    }
    const cat=genres.indexOf(active);
    if(cat>=0)body.append(box('vsubs',subgenres[cat].map((t,i)=>button(t,()=>go(active,i),i===sub?'selected':''))));
    else body.append(h('h2',{},'“'+query+'” 的搜索结果'));
    const list=box('vsection',note('正在汇总片源…'));body.append(list);
    return load(Math.max(cat,0),sub,page,query).then(data=>{
      if(seq!==id)return;
      resultList(list,data);
    }).catch(()=>{if(seq===id)list.replaceChildren(button('加载失败，点击重试',refreshCatalog));});
  }
  function applyViewport(snapshot){
    try{
      const delta=scrollAnchorDelta(vodRows(),vodRowKey,snapshot?.anchor);
      const y=Number(snapshot?.scrollY);
      const targetY=delta===null ? y : window.scrollY+delta;
      if(Number.isFinite(targetY)&&typeof window.scrollTo==='function')window.scrollTo(0,Math.max(0,targetY));
      const target=findFocusTarget(root,snapshot?.focus);
      if(target&&typeof target.focus==='function'){
        try{target.focus({preventScroll:true});}catch{target.focus();}
      }
    }catch{}
  }

  async function restoreNavigation(snapshot){
    if(closed||privateView?.isActive()||!snapshot||typeof snapshot!=='object')return;
    const token=++restoreEpoch;
    const viewport=viewportRevision();
    restoringNavigation=true;
    pendingListSnapshot=snapshot.view==='list' ? snapshot : null;
    const stale=()=>closed||token!==restoreEpoch||privateView?.isActive();
    const restoreViewport=()=>{
      if(!stale()&&viewport===viewportRevision())applyViewport(snapshot);
    };
    try{
      listingController.abort();
      listingController=new AbortController();
      stop();seq++;
      recent.hidden=true;
      if(dialog){
        if(picker.closeOverlay?.())return true;
      const currentDialog=dialog;dialog=null;
        try{if(currentDialog.open)currentDialog.close?.();}catch{}
        try{currentDialog.remove?.();}catch{}
      }
      peopleView.close?.({restoreFocus:false,restoreScroll:false});

      const nextActive=[...tabs,'搜索','片源首页'].includes(snapshot.active)?snapshot.active:'推荐';
      const nextSub=Number.isInteger(snapshot.sub)&&snapshot.sub>=0&&snapshot.sub<32?snapshot.sub:0;
      const nextPage=Number.isInteger(snapshot.page)&&snapshot.page>=1?Math.min(snapshot.page,100000):1;
      const nextQuery=text(snapshot.query)?snapshot.query.slice(0,50):'';
      const nextScope=text(snapshot.scope)?snapshot.scope.slice(0,160):'';
      const nextCategory=text(snapshot.category)?snapshot.category.slice(0,160):'';
      active=nextActive;sub=nextSub;page=nextPage;query=nextQuery;
      candidateKey=candidateSets.has(snapshot.candidateKey)?snapshot.candidateKey:'';
      aggregateMode=snapshot.aggregateMode===FAVORITE_SOURCES?FAVORITE_SOURCES:'';
      scope=nextScope;category=nextCategory;
      filter=snapshotFilter(snapshot.filter);
      rankKey=['hitsDay','hits','rating','updated','hitsWeek','hitsMonth'].includes(snapshot.rankKey)?snapshot.rankKey:'hits';
      followView=text(snapshot.followView)?snapshot.followView.slice(0,32):'all';
      group=text(snapshot.group)?snapshot.group.slice(0,160):'';
      sort=['added','updated','name'].includes(snapshot.sort)?snapshot.sort:'added';
      batch=false;chosen.clear();inDetail=false;detailContext=null;recent.hidden=true;
      search.value=query;

      const wasCatalog=Boolean(catalog.active);
      const nextCatalogSource=text(snapshot.catalogSource)?snapshot.catalogSource:'';
      const useCatalog=snapshot.catalogActive===true&&nextCatalogSource.startsWith('hpp:')&&nextCatalogSource.length>4;
      if(useCatalog){
        scope='';category='';catalog.active=true;catalogSource=nextCatalogSource;
        body.hidden=true;
        if(peopleView.elements?.entry)peopleView.elements.entry.hidden=true;
        if(typeof picker.restoreSelection==='function')picker.restoreSelection(catalogSource);
        catalog.update?.();
        paintNav();
        if(snapshot.plugin!=null&&typeof catalog.restorePlugin==='function'){
          try{await catalog.restorePlugin(snapshot.plugin);}catch{}
        }else if(typeof catalog.choose==='function'){
          catalog.choose(catalogSource.slice(4));
        }
        restoreViewport();
        return;
      }

      catalog.active=false;catalogSource='';
      body.hidden=false;
      if(peopleView.elements?.entry)peopleView.elements.entry.hidden=false;
      if(typeof picker.restoreSelection==='function'){
        if(!picker.restoreSelection(scope||aggregateMode)&&scope){
          scope='';category='';
          if(active==='片源首页')active='推荐';
          picker.restoreSelection(aggregateMode);
        }
      }
      else if(!scope)picker.reset();
      catalog.update?.();
      if(wasCatalog&&typeof catalog.choose==='function')catalog.choose('');
      const detailSnapshot=snapshot.detail;
      if((snapshot.view==='detail'||snapshot.view==='play')&&detailSnapshot&&detailSnapshot.item&&
          text(detailSnapshot.item.id)&&text(detailSnapshot.item.name)){
        paintNav();
        const restorePlay=snapshot.view==='play'?{
          episodeIndex:Number.isInteger(detailSnapshot.episodeIndex)?detailSnapshot.episodeIndex:-1,
          episodeLabel:text(detailSnapshot.episodeLabel)?detailSnapshot.episodeLabel:'',
          time:Number.isFinite(detailSnapshot.time)?Math.max(0,detailSnapshot.time):0,
        }:null;
        const pending=detail(
          detailSnapshot.item,false,0,null,new Set(),
          text(detailSnapshot.sourceId)?detailSnapshot.sourceId:'',
          restorePlay,
        );
        await pending;
        restoreViewport();
        return;
      }

      if(!scope&&(active==='收藏'||active==='追剧')){
        checked.clear();
        void refreshHgLibrary({paint:false});
      }
      const restoredScope=scope;
      let sourceRemoved=false;
      if(restoredScope){
        void picker.ready.then(()=>{
          if(stale()||scope!==restoredScope||picker.element.dataset.state!=='ready'||picker.getSelection()===restoredScope)return;
          sourceRemoved=true;
          scope='';category='';page=1;sub=0;filter={};
          active=query?'搜索':'推荐';
          void render();
        });
      }
      const pending=render();
      await pending;
      if(!sourceRemoved)restoreViewport();
    }finally{
      if(token===restoreEpoch){
        restoringNavigation=false;
        pendingListSnapshot=null;
      }
    }
  }
  const scopeParam=()=>scope?'&source='+encodeURIComponent(scope):'';
  const fetchDetail=id=>api('/api/vod?id='+encodeURIComponent(id)+scopeParam());
  // TMDB is an optional supplement: only official TMDB image paths and a
  // YouTube trailer URL are ever used as links. Everything is added to a
  // separate section, leaving the provider's own metadata untouched.
  function paintTmdb(meta,tmdb,intro){
    if(!meta||typeof meta!=='object'||(meta.mediaType!=='movie'&&meta.mediaType!=='tv'))return;
    const movie=meta.mediaType==='movie';
    const txt=(v,n=200)=>text(v)?v.trim().slice(0,n):'';
    const names=v=>Array.isArray(v)?v.filter(text).map(x=>x.trim()).filter(Boolean):[];
    const picture=tmdbArtworkUrl;
    const tmdbId=Number(meta.tmdbId);
    const nodes=[];
    const tmdbLinks=[];
    if(Number.isSafeInteger(tmdbId)&&tmdbId>0)tmdbLinks.push(h('a',{href:'https://www.themoviedb.org/'+(movie?'movie':'tv')+'/'+tmdbId,target:'_blank',rel:'noopener noreferrer',referrerpolicy:'no-referrer'},'在 TMDB 查看 ↗'));
    if(/^tt\d{7,10}$/.test(text(meta.imdbId)?meta.imdbId:''))tmdbLinks.push(h('a',{href:'https://www.imdb.com/title/'+meta.imdbId,target:'_blank',rel:'noopener noreferrer',referrerpolicy:'no-referrer'},'IMDb 条目 ↗'));
    nodes.push(box('vtmdbhead',h('h2',{},'TMDB 资料'),...tmdbLinks));
    const titleRow=box('vtmdbtitle');
    if(txt(meta.title))titleRow.append(h('strong',{},txt(meta.title)));
    if(txt(meta.originalTitle)&&txt(meta.originalTitle)!==txt(meta.title))titleRow.append(h('span',{},txt(meta.originalTitle)));
    if(titleRow.childNodes.length)nodes.push(titleRow);
    const metaRow=box('vtmdbmeta');
    const rating=Number(meta.rating);
    if(Number.isFinite(rating)&&rating>0&&rating<=10)metaRow.append(h('strong',{class:'vtmdbscore'},'TMDB '+rating.toFixed(1)));
    for(const genre of names(meta.genres).slice(0,10))metaRow.append(h('span',{class:'vtmdbgenre'},genre));
    const facts=[];
    if(movie&&Number(meta.runtime)>0)facts.push(Number(meta.runtime)+' 分钟');
    if(!movie){
      if(Number(meta.seasons)>0)facts.push(Number(meta.seasons)+' 季');
      if(Number(meta.episodes)>0)facts.push(Number(meta.episodes)+' 集');
    }
    if(facts.length)metaRow.append(h('span',{},facts.join(' · ')));
    if(/^\d{4}-\d{2}-\d{2}$/.test(txt(meta.releaseDate,20)))metaRow.append(h('span',{},txt(meta.releaseDate,20)));
    const countries=names(meta.countries).slice(0,6);
    if(countries.length)metaRow.append(h('span',{},countries.join(' / ')));
    if(metaRow.childNodes.length)nodes.push(metaRow);
    if(txt(meta.tagline))nodes.push(h('p',{class:'vtmdbtagline'},'“'+txt(meta.tagline)+'”'));
    if(txt(meta.overview,1600))nodes.push(h('p',{class:'vtmdboverview'},txt(meta.overview,1600)));
    const people=box('vtmdbpeople');
    const directors=names(meta.directors),writers=names(meta.writers);
    if(directors.length)people.append(h('p',{},h('b',{},'导演'),directors.join('、')));
    if(writers.length)people.append(h('p',{},h('b',{},'编剧'),writers.join('、')));
    if(people.childNodes.length)nodes.push(people);
    const trailer=meta.trailer;
    const trailerId=trailerVideoId(trailer?.url)||(/^[A-Za-z0-9_-]{11}$/.test(trailer?.videoId)?trailer.videoId:'');
    if(trailerId){
      nodes.push(box('vtmdblinks',h('a',{href:'https://www.youtube.com/watch?v='+trailerId,target:'_blank',rel:'noopener noreferrer',referrerpolicy:'no-referrer'},
        '▶ 观看预告片'+(text(trailer.name)&&trailer.name.trim()?' · '+txt(trailer.name,80):''))));
    }
    const cast=Array.isArray(meta.cast)?meta.cast.filter(person=>person&&text(person.name)).slice(0,12):[];
    if(cast.length){
      const list=h('ul',{class:'vtmdbcast'});
      for(const person of cast){
        const face=box('vtmdbface',h('span',{'aria-hidden':'true'},person.name.trim().slice(0,1)));
        const profile=picture(person.profile);
        if(profile){
          const img=h('img',{src:profile,alt:'',loading:'lazy',referrerpolicy:'no-referrer'});
          img.onerror=()=>img.remove();face.append(img);
        }
        list.append(h('li',{},face,h('strong',{},txt(person.name,80)),h('small',{},txt(person.character,100)||'演员')));
      }
      nodes.push(h('h3',{},'演职员'),list);
    }
    const similar=Array.isArray(meta.similar)?meta.similar.filter(item=>item&&text(item.title)).slice(0,8):[];
    if(similar.length){
      const grid=box('vtmdbgrid');
      for(const item of similar){
        const name=txt(item.title,120);
        const cover=h('div',{class:'vposter'},h('span',{'aria-hidden':'true'},name));
        const pic=picture(item.poster);
        if(pic){
          const img=h('img',{src:pic,alt:'',loading:'lazy',referrerpolicy:'no-referrer'});
          img.onerror=()=>img.remove();cover.append(img);
        }
        const sub=[/^\d{4}$/.test(text(item.year)?item.year:'')?item.year:'',item.mediaType==='tv'?'剧集':item.mediaType==='movie'?'电影':''].filter(Boolean).join(' · ');
        const card=button([cover,h('strong',{},name),h('span',{class:'vhint'},sub),
          text(item.overview)&&h('span',{class:'vtmdbdesc'},txt(item.overview,160))],()=>{search.value=name;go('搜索')},'vtmdbsim');
        card.title='站内搜索：'+name;
        grid.append(card);
      }
      nodes.push(h('h3',{},'相似作品'),note('点击片名会在站内搜索，仅作为找片建议。'),grid);
    }
    nodes.push(h('p',{class:'vtmdbcredit'},'资料来自 TMDB；本产品使用 TMDB API，但未获 TMDB 认可或认证。'));
    // Upgrade artwork only after the response arrives; provider images stay
    // underneath as the fallback if a TMDB image fails to load.
    const backdrop=picture(meta.backdrop);
    if(backdrop){
      const img=h('img',{class:'vbackdrop vtmdbbackdrop',src:backdrop,alt:'',referrerpolicy:'no-referrer'});
      img.onerror=()=>img.remove();
      const old=intro.querySelector('img.vbackdrop');
      if(old)old.after(img);else intro.prepend(img);
    }
    const tmdbPoster=picture(meta.poster);
    const posterBox=intro.querySelector('.vposter');
    if(tmdbPoster&&posterBox){
      const img=h('img',{src:tmdbPoster,alt:'',loading:'lazy',referrerpolicy:'no-referrer'});
      img.onerror=()=>img.remove();posterBox.append(img);
    }
    tmdb.replaceChildren(...nodes);tmdb.hidden=false;
    peopleView.enhanceCast(tmdb);
  }
  async function detail(item,resume=false,offset=window.scrollY,fallback=null,tried=new Set(),forced='',restorePlay=null,handoff=null){
    listingController.abort();listingController=new AbortController();
    stop({keepLease:!!handoff});inDetail=true;const id=++seq;
    // An explicit new title starts independently of an expired sleep timer.
    if(!fallback&&!handoff&&!restorePlay&&!tried.size){
      timerState.sleepPaused=false;
      timerState.pausePending=false;
      if(timerState.deadline<=Date.now())timerState.deadline=0;
    }
    detailContext={
      mode:restorePlay?'play':'detail',
      item:snapshotItem(item),
      source:text(forced)?forced:((Array.isArray(item?.options)&&item.options.find(o=>o&&text(o.id))?.id)||item?.id||''),
      episodeIndex:restorePlay&&Number.isInteger(restorePlay.episodeIndex)?restorePlay.episodeIndex:-1,
      episodeLabel:restorePlay&&text(restorePlay.episodeLabel)?restorePlay.episodeLabel:'',
      time:restorePlay&&Number.isFinite(restorePlay.time)?Math.max(0,restorePlay.time):0,
    };
    window.scrollTo(0,0);
    const back=button('‹ 返回'+active,()=>{
      if(stepHistory?.back())return;
      const pending=render();
      const token=seq;
      const viewport=viewportRevision();
      void Promise.resolve(pending).then(()=>{
        if(closed||token!==seq||viewport!==viewportRevision())return;
        applyViewport(lastListSnapshot||{scrollY:offset});
        stepHistory?.replace();
      });
    },'vback',{vodAction:'back'});
    let prev=history().find(x=>same(item,x));
    let fav=favorites().find(x=>same(item,x));
    const groupEntries=candidateSets.get(candidateKey)||[];
    rememberDirectorySources(groupEntries);
    const groupVodOptions=normalizeGroupOptions(groupEntries);
    const restoredPlugins=pluginEntriesFromSnapshots(item?.plugins);
    const groupPlugins=normalizePluginEntries(groupEntries.filter(entry=>entry?.source?.kind==='hpp'));
    const pluginEntries=handoff?.plugins?.length
      ?normalizePluginEntries(handoff.plugins)
      :groupPlugins.length?groupPlugins:restoredPlugins;
    for(const entry of pluginEntries){
      sourceDirectory.set(entry.source.id,{...(sourceDirectory.get(entry.source.id)||{}),...entry.source});
    }
    const pluginSnapshotList=pluginSnapshots(pluginEntries);
    const storedOptions=merge(item.options||[],groupVodOptions,fav?.options||[],prev?.options||[]);
    let options=scope ? storedOptions.filter(o=>o.id.startsWith(scope+'-')) : storedOptions;
    const directory=loadSourceDirectory();
    body.replaceChildren(back,note('正在获取选集…'));
    // A single candidate has no source ranking to wait for.
    if(!forced&&tried.size===0&&options.length>1){
      await Promise.race([
        Promise.all([loadSourceMemory(api),directory]),
        new Promise(resolve=>setTimeout(resolve,350)),
      ]);
      if(id!==seq||closed)return;
    }
    const pref=sync.list(L);
    const memoryKey=titleKey(item);
    const remembered=preferredVodSource(memoryKey);
    const observedAt=Date.now();
    function descriptorFor(option){
      const id=sourceIdOf(option);
      return sourceDirectory.get(id)||null;
    }
    function healthInfo(option){
      const descriptor=descriptorFor(option);
      const backend=descriptor?.health??null;
      const score=backendHealthScore(descriptor);
      if(score!==null)return {score,origin:'backend',details:backend};
      const line=pref.find(l=>l.id===sourceIdOf(option)||l.id===option.source);
      const local=sourceHealth(line,observedAt);
      if(local!==null)return {score:local,origin:'local',details:backend};
      return {score:null,origin:'none',details:backend};
    }
    function compareOptions(a,b){
      const ah=healthInfo(a),bh=healthInfo(b);
      const health=compareHealthScore(ah.score,bh.score);
      if(health!==0)return health;
      const ap=Number(descriptorFor(a)?.priority)||0;
      const bp=Number(descriptorFor(b)?.priority)||0;
      if(ap!==bp)return bp-ap;
      const arem=Boolean(remembered&&(sourceIdOf(a)===remembered||a.source===remembered));
      const brem=Boolean(remembered&&(sourceIdOf(b)===remembered||b.source===remembered));
      if(arem!==brem)return arem?-1:1;
      if(a.id===prev?.playId&&b.id!==prev?.playId)return -1;
      if(b.id===prev?.playId&&a.id!==prev?.playId)return 1;
      if(a.id===fav?.playId&&b.id!==fav?.playId)return -1;
      if(b.id===fav?.playId&&a.id!==fav?.playId)return 1;
      const al=pref.find(l=>l.id===sourceIdOf(a)||l.id===a.source)?.latency||4000;
      const bl=pref.find(l=>l.id===sourceIdOf(b)||l.id===b.source)?.latency||4000;
      return al-bl;
    }
    options.sort(compareOptions);
    const source=forced||options.find(o=>!tried.has(o.id))?.id||item.id;
    tried.add(source);
    detailContext={...(detailContext||{}),source};
    let position=null;
    const retryDetail=()=>{interruptRestore();void detail(item,resume,offset,null,new Set(),source,restorePlay);};
    const searchAll=()=>{
      interruptRestore();
      stepHistory?.replace();
      resetScope();
      search.value=item.name;
      go('搜索',0,1,{}, {record:false});
      stepHistory?.push();
    };
    const searchSame=()=>{
      interruptRestore();
      stepHistory?.replace();
      search.value=item.name;
      go('搜索',0,1,{}, {record:false});
      stepHistory?.push();
    };
    async function alternate(position){
      if(id!==seq)return;
      if(scope){
        body.replaceChildren(back,note('当前片源无法播放，已保留你的片源选择。'),
          button('重新加载',retryDetail),button('在全部片源搜索',searchAll));
        return;
      }
      let next=options.find(o=>!tried.has(o.id));
      if(!next&&!tried.has('search')){
        tried.add('search');
        if(id!==seq)return;
        body.append(note('正在查找其他片源…'));
        try{
          const data=await load(0,0,1,item.name);
          if(id!==seq)return;
          const matches=data.list.filter(x=>title(x.name)===title(item.name)&&x.year&&x.year===item.year&&(!item.type||item.type===x.type));
          if(matches.length===1){
            options=merge(options,matches[0].options);next=options.find(o=>!tried.has(o.id));
          }
        }catch{}
      }
      if(id!==seq)return;
      if(next&&tried.size<=7)return detail({...item,options,plugins:pluginSnapshotList},resume,offset,position,tried,next.id,restorePlay);
      body.replaceChildren(back,note('暂时无法播放，请重试或搜索同名影片。'),
        button('重新加载',retryDetail),button('搜索同名影片',searchSame));
    }
    let v;
    try{
      v=handoff?.candidate||await fetchDetail(source);
      if(title(v.name)!==title(item.name)||(v.year&&item.year&&v.year!==item.year))throw Error('片源信息变更');
    }catch{if(id===seq)void alternate(fallback);return}
    if(id!==seq)return;
    // `item` may lack year/type (titleKey then falls back to its id) while the
    // fetched record carries the canonical key. If that key remembers another
    // provider, switch to it once before showing or playing this title.
    const canonicalKey=titleKey(v);
    if(!forced&&canonicalKey!==memoryKey){
      const wanted=preferredVodSource(canonicalKey);
      const target=wanted&&wanted!==v.source?options.find(o=>(sourceIdOf(o)===wanted||o.source===wanted)&&!tried.has(o.id)):null;
      if(target)return detail({...item,options,plugins:pluginSnapshotList},resume,offset,fallback,tried,target.id,restorePlay);
    }
    let data={...summary(v,scope?storedOptions:options),count:v.episodes.length,plugins:pluginSnapshotList};
    if(id===seq){
      detailContext={
        ...(detailContext||{}),
        mode:detailContext?.mode==='play'?'play':'detail',
        item:snapshotItem({...item,...data}),
        source,
        episodeIndex:detailContext?.episodeIndex??-1,
        episodeLabel:detailContext?.episodeLabel||'',
        time:detailContext?.time||0,
      };
      syncCurrentSnapshot();
    }
    if(!prev)prev=history().find(x=>same(v,x));
    fav=favorites().find(x=>same(v,x)||same(item,x));
    if(fav&&(fav.fresh||fav.playId!==v.id||fav.count!==data.count||fav.options.length!==data.options.length)){
      vodLibrary.saveFavorite({...fav,...data,fresh:false});
    }
    const star=button('',()=>pick([data],()=>{paintStar();paintFollow()}),'vstar');
    function paintStar(){
      const on=Boolean(vodLibrary.findFavorite(data));
      star.textContent=on?'★ 已收藏':'☆ 收藏';
      star.setAttribute('aria-pressed',String(on));
    }
    paintStar();
    const matchEpisode=label=>{
      const exact=v.episodes.indexOf(label);
      if(exact>=0)return exact;
      const number=s=>/^第?0*(\d+)[集期]?$/.exec(s)?.[1];
      const n=number(label);return n?v.episodes.findIndex(e=>number(e)===n):-1;
    };
    let idx=prev?matchEpisode(prev.label):-1;
    const nextUnseen=prev?.completed&&idx>=0&&idx+1<v.episodes.length;
    if(nextUnseen)idx++;
    const from=nextUnseen||idx<0?0:prev.time;
    const video=h('video',{controls:true,playsinline:true,preload:'metadata'});
    video.dataset.vodId=v.id;
    const status=note('选择剧集开始播放'),episodes=box('vepisodes');
    const start=button(idx>=0?'▶  继续观看 · '+v.episodes[idx]+'  '+clock(from):'▶  立即播放',()=>play(Math.max(0,idx),from),'vprimary',{vodAction:'start'});
    const follow=button('',()=>{
      const latest=vodLibrary.findFavorite(data);
      const tracking=!(latest?.tracking??(latest?.count>1));
      vodLibrary.setTracking(data,tracking);
      paintStar();paintFollow();
    });
    function paintFollow(){
      const row=vodLibrary.findFavorite(data);
      const tracking=row?.tracking??(row?.count>1);
      follow.textContent=tracking?'✓ 已追剧':'＋ 追剧';
      follow.title=tracking?'停止追剧并保留收藏':'追剧并加入收藏';
      follow.setAttribute('aria-pressed',String(tracking));
    }
    paintFollow();
    const tags=[v.year,v.area,v.language,v.type,...(v.genres||[]),v.duration,v.status,v.weekday,v.note];
    const synopsis=h('p',{class:'vsynopsis'},v.desc||'暂无简介。');
    const expand=button('展开简介',()=>{
      const expanded=synopsis.classList.toggle('expanded');
      expand.textContent=expanded?'收起简介':'展开简介';
    });
    const infos=box('vinfo',box('vmeta',v.rating>0&&h('strong',{},'★ '+Number(v.rating).toFixed(1)+' '+(v.ratingSource||'片源评分')),
      v.updated&&h('span',{},ymd(v.updated*1000)+' 更新')),
      h('h1',{},v.name),box('vtags',[...new Set(tags.filter(Boolean))].map(t=>h('span',{},t))),
      v.director&&h('p',{},'导演　'+v.director),v.cast&&h('p',{},'主演　'+v.cast),
      v.pubdate&&h('p',{},'首播　'+v.pubdate),synopsis,v.desc?.length>100&&expand,
      box('vactions',start,v.trailer&&/^https:\/\//.test(v.trailer)&&h('a',{href:v.trailer,target:'_blank',rel:'noopener noreferrer',referrerpolicy:'no-referrer'},'观看预告 ↗')));
    const intro=box('vintro',poster(v),infos);
    if(v.backdrop&&/^https:\/\//.test(v.backdrop))intro.prepend(h('img',{class:'vbackdrop',src:v.backdrop,alt:'',referrerpolicy:'no-referrer'}));
    const tmdb=box('vtmdb');tmdb.hidden=true;
    const bindTargets=vodLibrary.suggestBindTargets(data);
    const bindBar=bindTargets.length?box('vactions vbind',h('span',{},'发现已有同名同年记录（自动保持分离）'),
      ...bindTargets.map(target=>button('绑定到《'+target.name+'》的已有记录',()=>{
        const bound=vodLibrary.bindSource(target,{...v,externalIds:data.externalIds,ratings:data.ratings},vodSourceRef({playId:v.id,sourceId:sourceIdOf(v),source:v.source}));
        if(!bound)return;
        data={...data,workId:bound.workId,externalIds:bound.externalIds,ratings:bound.ratings};
        fav=vodLibrary.findFavorite(data);
        paintStar();paintFollow();bindBar.remove();
      }))):null;
    const rates=[0.5,0.75,1,1.25,1.5,1.75,2];
    const savedRate=sync.list('vodRate').find(x=>x.id==='speed')?.rate;
    const speed=h('select',{'aria-label':'播放倍速',on:{change:()=>{
      video.defaultPlaybackRate=video.playbackRate=Number(speed.value);
      sync.put('vodRate',{id:'speed',rate:video.playbackRate});
    }}},rates.map(rate=>h('option',{value:rate,selected:rate===(rates.includes(savedRate)?savedRate:1)},rate+'×')));
    const skipId=data.workId||data.id;
    const skip=sync.list('vodSkip').find(row=>row.id===skipId||options.some(o=>o.id===row.id))||{id:skipId,head:0,tail:0};
    const seconds=n=>Math.max(0,Math.min(600,Math.round(Number(n)||0)));
    function skipField(label,key){
      const field=h('input',{type:'number',min:0,max:600,step:1,value:seconds(skip[key]),on:{change:()=>{
        skip[key]=seconds(field.value);field.value=skip[key];sync.put('vodSkip',skip);
      }}});
      return h('label',{},label,field,'秒');
    }
    let retryPlayback=null;
    const retry=button('重试本集',()=>{
      const target=retryPlayback;
      if(!target)return;
      retryPlayback=null;retry.disabled=true;retry.hidden=true;retryBar.hidden=true;
      void play(target.episode,target.time,false,false,'replace');
    },'vprimary',{vodAction:'retry'});
    retry.hidden=true;
    const retryBar=box('vactions verror',retry);retryBar.hidden=true;
    // One unified playback-source panel replaces both the old top source strip
    // and the separate collapsed backup list. Backend health drives ordering;
    // HPP plugins remain visible as manual choices in the same panel.
    const switchCount=Number(handoff?.switchCount)||0;
    const knownSources=handoff?.sources||merge(
      ...(scope?[]:[options]),
      ...groupEntries.filter(e=>e.source?.kind==='vod').map(e=>normalizeGroupOptions([e])));
    const backups=knownSources.filter(o=>sourceIdOf(o)!==sourceIdOf(v)&&/^[a-z]{2}-\d{1,10}$/.test(o.id));
    backups.sort(compareOptions);
    const canWarm=backups.length>0&&window.Hls?.isSupported?.()===true;
    const healthOf=option=>healthInfo(option).score;
    const auto=h('input',{type:'checkbox','aria-label':'自动换源'});
    auto.checked=true;
    const probeLog=box('vrecovery-log');probeLog.hidden=true;
    const probeRows=new Map();
    function showProbe(option,message){
      if(!probeRows.has(option.id)){
        const row=h('p',{});probeRows.set(option.id,row);probeLog.append(row);
      }
      probeRows.get(option.id).textContent=(option.source||sourceIdOf(option))+' · '+message;
      probeLog.hidden=false;
    }
    const sourceList=box('vsource-list');
    const playbackChoices=[
      ...options.map(option=>({kind:'vod',option,info:healthInfo(option),priority:Number(descriptorFor(option)?.priority)||0})),
      ...pluginEntries.map(entry=>({kind:'hpp',entry,info:{score:null,origin:'none',details:null},priority:Number(entry.source.priority)||0})),
    ];
    playbackChoices.sort((left,right)=>{
      const ah=left.kind==='vod'?left.info.score:null;
      const bh=right.kind==='vod'?right.info.score:null;
      const health=compareHealthScore(ah,bh);
      if(health!==0)return health;
      if(left.priority!==right.priority)return right.priority-left.priority;
      return 0;
    });
    for(const choice of playbackChoices){
      if(choice.kind==='hpp'){
        const entry=choice.entry;
        const selectPlugin=()=>{
          const entriesForOpen=groupEntries.length?groupEntries:pluginEntries;
          if(entriesForOpen.length)openCandidate(entry,entriesForOpen);
        };
        sourceList.append(box('vsource-item',
          button(entry.source.name,selectPlugin,'',{vodSource:entry.source.id,vodSourceKind:'hpp'}),
          h('span',{class:'vsource-kind'},'插件'),
          h('span',{class:'vsource-health'},'手动打开')));
        continue;
      }
      const option=choice.option;
      const info=choice.info;
      const selected=option.id===v.id;
      const healthText=info.score===null
        ?(info.details===null?'健康数据暂不可用':'暂无样本')
        :info.score<=0?'近期失败':(info.origin==='backend'?'健康度 ':'本页健康度 ')+info.score+'/100';
      const selectSource=()=>{
        if(option.id===v.id)return;
        interruptRestore();
        stepHistory?.replace();
        void detail({...item,options,plugins:pluginSnapshotList},false,offset,position?.()||null,new Set(),option.id);
        stepHistory?.push();
      };
      const optionButton=button(option.source,selectSource,selected?'selected':'',{vodSource:option.id,vodSourceKind:'vod'});
      const descriptor=descriptorFor(option);
      const backend=descriptor?.health;
      optionButton.title=backend&&Number(backend.attempts)>0
        ?backend.wins+'/'+backend.attempts+' 次成功'+(backend.avgFirstFrameMs!==null?' · 平均首帧 '+Math.round(backend.avgFirstFrameMs)+' ms':'')
        :'暂无健康样本';
      sourceList.append(box('vsource-item'+(selected?' selected':''),
        optionButton,
        h('span',{class:'vsource-kind'},'片源'),
        h('span',{class:'vsource-health'},healthText)));
    }
    const recovery=box('vrecovery',
      box('vrecovery-head',
        h('label',{class:'vauto'},auto,' 自动换源'),
        h('span',{class:'vsource-hint'},'按后台线路健康度自动选择；故障时可自动或手工换源')),
      h('span',{class:'vsource-label'},'播放来源'),
      sourceList,
      probeLog);
    const diagnosis=box('vrecovery-log');

    let transferred=handoff?.warm||null;
    let directPlayback=false;
    const stage=box('vstage',video,status,box('vactions',speed,
      v.episodes.length>1&&skipField('跳过片头','head'),v.episodes.length>1&&skipField('跳过片尾','tail')),diagnosis,retryBar);
    stage.hidden=true;
    v.episodes.forEach((t,n)=>episodes.append(button(t,()=>play(n,0),'',{vodEpisode:String(n)})));
    body.replaceChildren(...[back,bindBar,intro,stage,recovery,box('vtitle vepisodehead',h('h2',{},'选集'),star,(v.episodes.length>1||v.status==='连载中')&&follow,note('共 '+v.episodes.length+' 集')),episodes,tmdb].filter(Boolean));
    // Silent, non-blocking enrichment. `id` is this detail view's sequence;
    // switching film/source or leaving the page increments seq and invalidates
    // this response. redirectOn401 is off so a failed meta call can never
    // disrupt the already rendered details or navigation.
    const metaUrl='/api/vod/meta?id='+encodeURIComponent(v.id);
    vodMetadata.load(metaUrl,signal=>api(metaUrl,{redirectOn401:false,signal}),{project:projectVodMetadata}).then(r=>{
      if(id!==seq||closed||!inDetail||!tmdb.isConnected)return;
      if(!r||r.enabled!==true||r.matched!==true||!r.meta)return;
      paintTmdb(r.meta,tmdb,intro);
      const enriched=vodLibrary.applyMetadata(data,r.meta);
      if(enriched?.workId)data={...data,workId:enriched.workId,externalIds:enriched.externalIds,ratings:enriched.ratings};
      paintStar();paintFollow();
    }).catch(()=>{});
    const endMeasurement=observePlayback(video,'vod');
    const detachEnhanced=enhancePlayer(video,{live:false,getHls:()=>player,timerState});
    detachPlayer=()=>{endMeasurement();detachEnhanced?.()};
    changeEpisode=step=>{
      const target=Number(video.dataset.episode??Math.max(0,idx))+step;
      if(target>=0&&target<v.episodes.length)play(target,0);
    };
    if(!fallback&&!resume)api('/api/vod?relatedTo='+encodeURIComponent(v.id)+scopeParam()).then(r=>{
      if(id!==seq||!r.list?.length)return;
      const related=r.list.filter(x=>valid(x)&&!same(data,x)).slice(0,6);
      if(related.length)body.append(box('vsection',box('vtitle',h('h2',{},'相关推荐')),box('vgrid',related.map(x=>card(x)))));
    }).catch(()=>{});

    const midplayRetryAt=new Map();
    let activeAttempt=null;
    async function play(n,time,switched=false,renewed=false,historyMode='push'){
      const requestKey=v.id+'\0'+n;
      if(!renewed&&!switched&&activeAttempt&&activeAttempt.detailId===id&&activeAttempt.token===playing&&activeAttempt.key===requestKey)return;
      try { catalog.stopHub?.(); } catch { /* Hub playback stop is best-effort. */ }
      const wasPlaying=detailContext?.mode==='play';
      const canRecord=!restoringNavigation;
      if(canRecord&&historyMode==='push'&&!wasPlaying){
        interruptRestore();
        stepHistory?.replace();
      }
      detailContext={
        ...(detailContext&&detailContext.item?detailContext:{item:snapshotItem({...item,...data}),source}),
        mode:'play',episodeIndex:n,episodeLabel:v.episodes[n],
        time:Number.isFinite(Number(time))?Math.max(0,Number(time)):0,
      };
      if(canRecord){
        if(historyMode==='push'){
          if(wasPlaying)stepHistory?.replace();
          else stepHistory?.push();
        }else if(historyMode==='replace'){
          stepHistory?.replace();
        }
      }
      const token=++playing,started=Date.now();
      directPlayback=false;
      cleanupPlayback?.();cleanupPlayback=null;
      const attempt={detailId:id,token,key:requestKey};
      activeAttempt=attempt;
      video.dataset.episode=String(n);
      retryPlayback=null;retry.disabled=false;retry.hidden=true;retryBar.hidden=true;
      // Only the immediately following episode on the same lease may reuse a
      // prefetch: a manual pick, source fallback or 403 renewal clears it.
      const warm=transferred||takePrefetch(n,!switched&&!renewed);
      transferred=null;
      let direct=null;
      if(!renewed&&!switched)tried=new Set([source]);
      save?.();save=null;player?.destroy();player=null;
      playingCache?.clear();playingCache=null;
      video.pause();video.removeAttribute('src');video.load();
      stage.hidden=false;intro.hidden=true;
      status.textContent='正在加载 '+v.name+' · '+v.episodes[n]+'…';
      Array.from(episodes.children).forEach((b,i)=>{
        b.classList.toggle('selected',i===n);
        if(i===n)b.setAttribute('aria-current','true');
        else b.removeAttribute('aria-current');
      });
      const current=()=>token===playing&&seq===id&&!closed;
      diagnosis.replaceChildren();
      const bufferTarget=hlsPolicy({target:bufferSeconds(healthOf(v),navigator.connection)}).maxBufferLength;
      let stalls=0,waitingSince=null;
      const diagnose=reason=>{
        diagnosis.textContent='播放诊断 · '+clock(watchedTime)+' · '+reason+' · 卡顿 '+stalls+' 次 · 缓冲目标 '+bufferTarget+' 秒';
      };
      let handled=false,startup=null,stallTimer=null,reported=false,mediaReady=false,pausedByUser=false;
      let prefetchStableSince=0,prefetchAttempted=false,prefetchWaiting=false;
      let networkRetry=null, retriedStartup=false;
      let watchedTime=Number.isFinite(Number(time))?Math.max(0,Number(time)):0;
      let directRenewTimer=null;
      const clearDirectRenew=()=>{
        if(directRenewTimer!==null){clearTimeout(directRenewTimer);directRenewTimer=null}
      };
      const scheduleDirectRenew=()=>{
        clearDirectRenew();
        if(!directPlayback||handled||!lease||!current())return;
        const expectedLease=lease;
        directRenewTimer=setTimeout(()=>{
          directRenewTimer=null;
          if(!current()||directPlayback!==true||handled||lease!==expectedLease)return;
          // api() is apiRequest, which attaches the session CSRF token to this POST.
          Promise.resolve().then(()=>api('/api/play/renew',{
            method:'POST',redirectOn401:false,body:{leaseId:expectedLease},
          })).then(()=>{
            if(current()&&!handled&&directPlayback&&lease===expectedLease)scheduleDirectRenew();
          }).catch(e=>{
            if(!current()||handled||!directPlayback||lease!==expectedLease)return;
            if(e?.status===403||e?.code==='lease_invalid'){
              failure(403,'direct',DIRECT_GRANT_ERROR);
              return;
            }
            // Ordinary network/5xx failures stay silent and retry on the next 45s tick.
            scheduleDirectRenew();
          });
        },DIRECT_RENEW_INTERVAL_MS);
      };
      const clearTimers=()=>{
        if(networkRetry!==null){clearTimeout(networkRetry);networkRetry=null}
        if(startup!==null){clearTimeout(startup);startup=null}
        if(stallTimer!==null){clearTimeout(stallTimer);stallTimer=null}
      };
      const clearHandlers=()=>{
        video.onloadedmetadata=null;video.ontimeupdate=null;video.onpause=null;video.onplay=null;
        video.onplaying=null;video.onwaiting=null;video.onstalled=null;video.onended=null;video.onerror=null;
      };
      const interruptPrefetchScheduling=()=>{
        prefetchStableSince=0;
        if(prefetchAbort){
          prefetchTask++;
          prefetchAbort.abort();prefetchAbort=null;
          prefetchAttempted=false;
        }
      };
      const onPrefetchVisibility=()=>{
        if(document.hidden){interruptPrefetchScheduling();return}
        if(!video.paused&&video.readyState>=3)prefetchStableSince=Date.now();
      };
      const connection=window.navigator?.connection;
      let preloadBudget=nextEpisodePrefetchPolicy({connection});
      const onPrefetchConnectionChange=()=>{
        const policy=nextEpisodePrefetchPolicy({connection});
        if(!policy.enabled||policy.maxBytes<preloadBudget.maxBytes){
          interruptPrefetchScheduling();
          onPrefetchVisibility();
        }
        preloadBudget=policy;
      };
      document.addEventListener('visibilitychange',onPrefetchVisibility);
      connection?.addEventListener?.('change',onPrefetchConnectionChange);
      let probe=null,probeTimer=null,probeCount=0;
      let failedSegment=null;
      let restricted=false;
      const canTry=()=>current()&&!directPlayback&&!restricted&&canWarm&&auto.checked&&lease&&!closed&&!document.hidden&&
        !privateView?.isActive()&&!catalog.active&&!video.ended&&!video.seeking&&
        !window.navigator?.connection?.saveData&&Number.isFinite(video.duration)&&video.duration>0&&
        switchCount<2&&backups.some(o=>!tried.has(o.id));
      function discardProbe(){
        clearTimeout(probeTimer);probeTimer=null;
        const old=probe;probe=null;
        old?.controller.abort();
        old?.ready?.warm.cache.clear();
      }
      function prepareBackup(){
        if(probe)return probe.promise;
        if(!canTry()||probeCount>=2)return Promise.resolve(null);
        probeCount++;
        disposePrefetch();
        const target=Math.max(watchedTime,failedSegment||0);
        const slot={controller:new AbortController(),target};
        probe=slot;
        slot.promise=probeBackup({film:v,episode:n,candidates:backups,time:target,duration:video.duration,
          leaseId:lease,signal:slot.controller.signal,api,tried,baseUrl:location.href,
          fetchImpl:(url,init)=>fetch(url,init),
          notify:(o,m)=>{if(probe===slot&&current())showProbe(o,clock(target)+' · '+m);}
        }).then(result=>{
          if(probe!==slot||!current()){result?.warm.cache.clear();return null;}
          slot.ready=result;
          return result;
        }).catch(()=>null);
        return slot.promise;
      }
      function scheduleProbe(){
        if(directPlayback||!reported||handled||probeTimer!==null||probe||!canTry()||video.paused)return;
        const before=video.currentTime;
        probeTimer=setTimeout(()=>{
          probeTimer=null;
          if(current()&&!handled&&!video.paused&&Math.abs(video.currentTime-before)<0.25){
            status.textContent='正在检查备用来源…';
            void prepareBackup();
          }
        },2500);
      }
      auto.onchange=()=>{
        if(!auto.checked)discardProbe();
        else if(video.readyState<3)scheduleProbe();
      };
      video.onseeking=()=>{interruptPrefetchScheduling();if(!handled){discardProbe();failedSegment=null;}};
      video.onseeked=()=>{
        if(!video.paused&&!document.hidden&&video.readyState>=3)prefetchStableSince=Date.now();
      };
      cleanupPlayback=()=>{
        clearDirectRenew();
        interruptPrefetchScheduling();
        document.removeEventListener('visibilitychange',onPrefetchVisibility);
        connection?.removeEventListener?.('change',onPrefetchConnectionChange);
        discardProbe();auto.onchange=null;video.onseeking=null;video.onseeked=null;
        clearTimers();clearHandlers();if(activeAttempt===attempt)activeAttempt=null;
      };
      position=()=>({label:v.episodes[n],time:watchedTime,single:v.episodes.length===1});
      changeEpisode=step=>{
        const target=n+step;
        if(target>=0&&target<v.episodes.length)play(target,0);
      };
      const report=ok=>{
        if(reported&&ok)return;
        const latency=Date.now()-started;
        if(!reported)recordHealth('vod',v.source,ok,latency);
        reported=true;
        const stableSource=sourceIdOf(v)||v.source;
        sync.put(L,{id:stableSource,source:v.source,latency,failed:ok?0:Date.now()});
        // Only onPlaying's report(true) records the globally remembered source;
        // failures/fallbacks keep the previous value until a provider succeeds.
        if(ok)void rememberSource(api,'vod',canonicalKey,stableSource);
      };
      const showFailure=(reason='error',message='')=>{
        if(!current())return;
        if(mediaReady&&Number(video.currentTime)>0.25)watchedTime=Number(video.currentTime);
        diagnose(reason==='stall'?'持续卡顿':reason==='decode'?'解码失败':reason==='segment'?'分片失败':reason==='forbidden'?'授权失败':reason==='direct'?'直连失败':'播放失败');
        const at=position();
        if(detailContext&&detailContext.mode==='play')detailContext.time=at.time;
        syncCurrentSnapshot();
        position=()=>({label:v.episodes[n],time:at.time,single:v.episodes.length===1});
        report(false);
        stop({keepPlayer:true});
        retryPlayback={episode:n,time:at.time};
        retry.dataset.vodEpisode=String(n);
        retry.disabled=false;retry.hidden=false;retryBar.hidden=false;
        const label=directPlayback?(message||DIRECT_MEDIA_ERROR):reason==='forbidden'?'播放授权失败':reason==='startup'?'首帧加载超时（'+startupStage+'）':reason==='stall'?'播放长时间卡顿':message||({network:'媒体网络请求失败',decode:'媒体解码失败',segment:'媒体分片加载失败'}[reason]||'当前片源播放失败');
        status.textContent=label+(at.time>=0.5?'，已保留 '+clock(at.time)+' 进度':'')+'，请重试本集。';
      };
      const retryKey=v.id+'\0'+n;
      const retryCurrentOnStall=()=>{
        if(!auto.checked||!mediaReady||!Number.isFinite(video.duration)||video.duration<=0)return false;
        const last=midplayRetryAt.get(retryKey)||0;
        if(Date.now()-last<30000)return false;
        midplayRetryAt.set(retryKey,Date.now());
        if(Number.isFinite(video.currentTime)&&video.currentTime>0.25)watchedTime=Number(video.currentTime);
        const at=watchedTime;
        status.textContent='播放卡顿，正在保留 '+clock(at)+' 进度并重连当前来源…';
        const release=stop({keepPlayer:true});
        Promise.resolve(release).catch(()=>{}).then(()=>{
          if(seq===id&&!closed)void play(n,at,switched,false,'replace');
        });
        return true;
      };
      async function recover(reason,message){
        if(directPlayback){showFailure(reason,reason==='direct'?(message||DIRECT_GRANT_ERROR):DIRECT_MEDIA_ERROR);return}
        const expectedLease=lease;
        const at=watchedTime;
        status.textContent='当前线路中断，正在核对备用来源和故障分片…';
        let result=await prepareBackup();
        if(!current())return;
        if(!canTry()||!result||expectedLease!==lease||
           !isPrefetchUsable({...result.warm,episode:result.index},{episode:result.index,leaseId:lease})||
           Math.max(at,failedSegment||0)>=result.warm.endSeconds){
          discardProbe();
          if(reason==='stall'&&retryCurrentOnStall())return;
          showFailure(reason,message);return;
        }
        const {candidate,index}=result;
        probe=null; // transfer ownership of the warm bytes to the new player
        report(false);
        tried.add(candidate.id);
        if(scope){
          scope=candidate.sourceId;picker.restoreSelection(scope);paintNav();
        }
        await detail({...candidate,options:scope?[{id:candidate.id,source:candidate.source}]:options,plugins:pluginSnapshotList},false,window.scrollY,null,tried,candidate.id,null,
          {candidate,index,time:at,warm:result.warm,sources:knownSources,plugins:pluginEntries,switchCount:switchCount+1});
      }
      const failure=(code=0,reason='error',message='')=>{
        if(!current()||handled)return;
        handled=true;clearTimers();clearDirectRenew();
        if(directPlayback){
          showFailure(reason,reason==='direct'?(message||DIRECT_GRANT_ERROR):DIRECT_MEDIA_ERROR);
          return;
        }
        if(code===403&&!renewed){
          if(mediaReady&&Number(video.currentTime)>0.25)watchedTime=Number(video.currentTime);
          void play(n,watchedTime,switched,true,'none');
          return;
        }
        if(canTry()&&canRecoverMedia({status:code,reason:reason==='stall'?'timeout':reason})){
          void recover(reason,message).catch(()=>{
            if(!current())return;
            if(reason==='stall'&&retryCurrentOnStall())return;
            showFailure(reason,message);
          });
          return;
        }
        if(reason==='stall'&&retryCurrentOnStall())return;
        showFailure(reason,message);
      };
      // Only completed media milestones buy extra time. Repeated waiting
      // events and a preset currentTime do not demonstrate playback.
      let startupSince=null, startupDeadline=0, startupStage='媒体数据';
      const scheduleStartup=(stage='')=>{
        if(!current()||handled||reported||pausedByUser)return;
        const now=Date.now();
        if(startupSince===null){
          startupSince=now;
          startupDeadline=now+18000;
        }
        if(stage){
          startupStage=stage;
          startupDeadline=Math.min(startupSince+30000,Math.max(startupDeadline,now+12000));
        }else if(startup!==null)return;
        if(startup!==null)clearTimeout(startup);
        startup=setTimeout(()=>{
          startup=null;
          if(current()&&!handled&&!reported&&!pausedByUser)failure(0,'startup');
        },Math.max(0,startupDeadline-now));
      };
      const scheduleStall=()=>{
        if(!current()||handled||!reported||video.paused||stallTimer!==null)return;
        const at=Number(video.currentTime)||0;
        stallTimer=setTimeout(()=>{
          stallTimer=null;
          if(!current()||handled||video.paused||video.ended)return;
          const progress=Math.abs((Number(video.currentTime)||0)-at);
          if(progress<0.25)failure(0,'stall');
          else if(video.readyState<3)scheduleStall();
        },15000);
      };
      try{
        if(warm){playingCache=warm.cache}
        let grant=warm?warm.grant:null;
        if(!grant){
          try{
            grant=await api('/api/play',{method:'POST',body:{channelId:'vod:'+v.id,lineIndex:n,leaseId:lease}});
          }catch(e){
            if(!current())return;
            if(e?.code==='strict_direct_unavailable'){
              directPlayback=true;
              failure(403,'direct',text(e?.message)?e.message:DIRECT_GRANT_ERROR);
              return;
            }
            failure(0,e?.status===403?'forbidden':'error',text(e?.message)?e.message:'');
            return;
          }
        }
        if(!current()){
          if(grant.leaseId!==lease)api('/api/play/stop',{method:'POST',body:{leaseId:grant.leaseId}}).catch(()=>{});
          return;
        }
        lease=grant.leaseId;
        if(grant&&grant.mode==='direct'){
          directPlayback=true;
          direct=normalizeDirectGrant(grant);
          if(!direct){failure(0,'direct',DIRECT_GRANT_ERROR);return}
          scheduleDirectRenew();
        }
        let last=0,lastTime=-1,lastEnded=false;
        save=()=>{
          const at=Number(video.currentTime)||0;
          if(!Number.isFinite(video.duration)||!video.duration||at<0.5)return;
          if(video.currentTime===lastTime&&video.ended===lastEnded)return;
          lastTime=video.currentTime;lastEnded=video.ended;
          watchedTime=at;
          if(detailContext&&detailContext.mode==='play')detailContext.time=video.ended?0:at;
          vodLibrary.recordHistory({
            work:{...v,externalIds:data.externalIds,ratings:data.ratings},
            source:vodSourceRef({playId:v.id,sourceId:sourceIdOf(v),source:v.source}),
            episode:{index:n,label:v.episodes[n]},
            time:video.currentTime,duration:video.duration,completed:video.ended,
            options,at:Date.now(),
          });
          last=Date.now();
        };
        video.defaultPlaybackRate=video.playbackRate=Number(speed.value);
        video.onloadedmetadata=()=>{
          if(!current())return;
          scheduleStartup('已读取媒体信息，等待起播');
          mediaReady=true;
          const head=v.episodes.length>1?seconds(skip.head):0;
          if(!time&&head&&head<video.duration/2){video.currentTime=head;watchedTime=head}
          else if(time&&!player){video.currentTime=time;watchedTime=time}
        };
        video.ontimeupdate=()=>{
          if(!current())return;
          if(Number.isFinite(video.currentTime)){watchedTime=video.currentTime;if(detailContext&&detailContext.mode==='play')detailContext.time=video.currentTime||0}
          const tail=seconds(skip.tail);
          const remaining=video.duration-video.currentTime-(tail<video.duration/2?tail:0);
          if(!directPlayback&&!probe&&!handled&&n+1<v.episodes.length){
            if(prefetch&&!isPrefetchUsable(prefetch,{episode:n+1,leaseId:lease,now:Date.now()})){disposePrefetch();prefetchAttempted=false}
            const healthyFor=prefetchStableSince ? Date.now()-prefetchStableSince : 0;
            const scheduleReady=canSchedulePrefetch({
              bufferAheadSeconds:forwardBufferedSeconds(video.buffered,Number(video.currentTime)||0),
              stableForMs:healthyFor,visible:!document.hidden,paused:video.paused,seeking:video.seeking,
              waiting:prefetchWaiting,saveData:!!window.navigator?.connection?.saveData,
            });
            if(prefetchAbort&&(!scheduleReady||video.dataset.stopAtEnd==='1'))interruptPrefetchScheduling();
            if(!directPlayback&&!prefetch&&!prefetchAbort&&!prefetchAttempted&&scheduleReady&&shouldPrefetchNext({episodeIndex:n,episodeCount:v.episodes.length,remaining,
              paused:video.paused,stopAtEnd:video.dataset.stopAtEnd==='1',saveData:!!window.navigator?.connection?.saveData})){
              prefetchAttempted=true;startPrefetch(n+1);
            }
          }
          if(video.dataset.stopAtEnd!=='1'&&n+1<v.episodes.length&&tail&&tail<video.duration/2&&video.currentTime>=video.duration-tail&&!video.paused){
            play(n+1,0,false,false,'replace');return;
          }
          if(Date.now()-last>30000)save?.();
        };
        video.onpause=()=>{
          if(!current())return;
          interruptPrefetchScheduling();
          pausedByUser=true;startupSince=null;clearTimers();if(!handled)discardProbe();
          if(mediaReady&&Number.isFinite(video.currentTime))watchedTime=video.currentTime;
          save?.();void sync.flush();
        };
        video.onplay=()=>{
          if(!current()||handled)return;
          prefetchWaiting=false;
          pausedByUser=false;
          if(mediaReady&&Number(video.currentTime)>0.25)watchedTime=Number(video.currentTime);
          if(!reported)scheduleStartup();else if(video.readyState<3)scheduleStall();
        };
        let startReported=false;
        video.onplaying=()=>{
          if(!current())return;
          if(handled)return;
          prefetchWaiting=false;prefetchStableSince=Date.now();
          discardProbe();failedSegment=null;
          pausedByUser=false;clearTimers();mediaReady=true;
          if(Number(video.currentTime)>0.25)watchedTime=Number(video.currentTime);
          if(waitingSince!==null){
            if(Date.now()-waitingSince>=1000){stalls++;diagnose('已恢复')}
            waitingSince=null;
          }
          report(true);
          if(!startReported){startReported=true;catalog.reportVodStart?.();}
          status.textContent=(switched?'已自动换源 · ':'')+'正在播放 · '+v.name+' · '+v.episodes[n];
        };
        video.onended=()=>{
          if(!current())return;
          if(activeAttempt===attempt)activeAttempt=null;
          clearTimers();save?.();
          if(video.dataset.stopAtEnd==='1'){delete video.dataset.stopAtEnd;return}
          if(n+1<v.episodes.length)play(n+1,0,false,false,'replace');
        };
        const waiting=()=>{
          if(!current())return;
          prefetchWaiting=true;interruptPrefetchScheduling();
          if(handled||video.paused)return;
          if(mediaReady&&Number(video.currentTime)>0.25)watchedTime=Number(video.currentTime);
          if(!reported)scheduleStartup();else {if(!video.seeking&&video.readyState<3)waitingSince??=Date.now();scheduleStall();if(!directPlayback)scheduleProbe();}
        };
        video.onwaiting=waiting;video.onstalled=waiting;
        video.onerror=()=>failure(0,video.error?.code===3?'decode':video.error?.code===2?'network':'error');
        const run=()=>{
          if(!current())return;
          let attempt;
          if(consumeSleepPause(timerState)){
            pausedByUser=true;startupSince=null;clearTimers();
            status.textContent='已定时暂停，点击播放器继续播放';
            return;
          }
          try{attempt=video.play()}catch(e){failure(0,'error',text(e?.message)?e.message:'');return}
          if(attempt&&typeof attempt.catch==='function')attempt.catch(e=>{
            if(!current())return;
            if(e?.name==='NotAllowedError'){pausedByUser=true;startupSince=null;clearTimers();status.textContent='点击播放器开始播放'}
            else if(e?.name!=='AbortError')failure(0,'error',text(e?.message)?e.message:'');
          });
        };
        scheduleStartup();
        const mediaUrl=directPlayback?(direct?direct.url:''):(warm?warm.grant.url:grant.url);
        if(directPlayback&&direct?.kind==='progressive'){
          video.src=direct.url;run();
        }else if(window.Hls?.isSupported()){
          const Hls=window.Hls;
          const config={startPosition:time||0,...hlsPolicy({target:bufferTarget,warm:Boolean(warm)})};
          if(warm&&!directPlayback){
            const loaders=createPrefetchLoaders(Hls,warm.cache,{baseUrl:location.href,strict:switched});
            config.loader=loaders.loader;config.pLoader=loaders.pLoader;config.fLoader=loaders.fLoader;
            // hls.js would auto-load the first level as soon as the manifest is
            // parsed; wait so we can pin startLevel to the prefetched variant.
            config.autoStartLoad=false;
          }
          startupStage='等待播放清单';
          const inst=player=new Hls(config);
          if(Hls.Events.FRAG_LOADED)inst.on(Hls.Events.FRAG_LOADED,(_,data)=>{
            if(data?.frag?.type==='main')scheduleStartup('分片已下载，等待起播');
          });
          inst.on(window.Hls.Events.ERROR,(_,d)=>{
            if(!current()||handled||!d)return;
            const code=Number(d.response?.code||d.networkDetails?.status||0);
            const segment=/^frag/.test(d.details||'');
            const reason=segment?'segment':d.type==='networkError'?'network':d.type==='mediaError'?'decode':'error';
            if(segment&&Number.isFinite(d.frag?.start))failedSegment=d.frag.start;
            if([401,402,403,407,429].includes(code))restricted=true;
            if(!canRecoverMedia({status:code,reason}))discardProbe();
            if(d.fatal){
              if(directPlayback){failure(0,'direct',DIRECT_MEDIA_ERROR);return}
              const part=segment?'媒体分片':/^manifest/.test(d.details||'')?'播放清单':/^level/.test(d.details||'')?'线路清单':reason==='decode'?'媒体解码':'媒体';
              const hint=part+'加载失败'+(Number.isInteger(code)&&code>=100&&code<600?'（HTTP '+code+'）':'');
              const transient=d.type==='networkError' && [0,408,500,502,503,504].includes(code)
                && /^(manifest|level|frag)Load(Error|TimeOut)$/.test(d.details||'');
              if(transient&&!restricted&&!reported&&!pausedByUser&&!warm&&!document.hidden&&!directPlayback){
                if(networkRetry!==null)return;
                if(!retriedStartup){
                  retriedStartup=true;
                  status.textContent=hint+'，正在重试本集…';
                  networkRetry=setTimeout(()=>{
                    networkRetry=null;
                    if(!current()||handled||reported||pausedByUser||player!==inst)return;
                    try{inst.loadSource(mediaUrl)}catch{failure(code,reason,hint)}
                  },800);
                  return;
                }
              }
              failure(code,reason,hint);
            }
            else if(!directPlayback&&segment&&canRecoverMedia({status:code,reason}))scheduleProbe();
          });
          inst.on(window.Hls.Events.MANIFEST_PARSED,(_,data)=>{
            if(!current()||handled)return;
            scheduleStartup('清单已解析，等待媒体分片');
            if(warm&&!directPlayback){
              const level=findLevelIndex(data?.levels,warm.variantUrl||warm.mediaUrl,location.href);
              if(level>=0)inst.startLevel=level;
              if(current())inst.startLoad(time||0);
            }
            run();
          });
          inst.attachMedia(video);inst.loadSource(mediaUrl);
        }else{
          video.src=mediaUrl;run();
        }
      }catch(e){
        if(!current())return;
        failure(0,'error',text(e?.message)?e.message:'');
      }
    }
    // Warm the next episode with real bytes: POST /api/play reuses the active
    // lease (no second concurrency slot; existing tokens stay valid), then fetch
    // master → cheapest variant → media playlist → init/key → first segments
    // through the same-origin /p proxy. Silent on every failure.
    function startPrefetch(episode){
      if(directPlayback)return;
      const task=++prefetchTask,controller=new AbortController();
      prefetchAbort?.abort();prefetchAbort=controller;
      const expectedLease=lease;
      prefetchNextEpisode({
        baseUrl:location.href,
        // Keep the response available to release any replacement lease even if this prefetch is cancelled.
        requestGrant:()=>api('/api/play',{method:'POST',redirectOn401:false,body:{channelId:'vod:'+v.id,lineIndex:episode,leaseId:expectedLease}}),
        leaseId:expectedLease,
        releaseLease:id=>api('/api/play/stop',{method:'POST',redirectOn401:false,body:{leaseId:id}}).catch(()=>{}),
        signal:controller.signal,
        fetchImpl:(url,init)=>fetch(url,init),
        maxSegments:PREFETCH_MAX_SEGMENTS,
        maxBytes:PREFETCH_MAX_BYTES,
        maxMillis:PREFETCH_MAX_MILLIS,
      }).then(result=>{
        if(prefetchAbort===controller)prefetchAbort=null;
        if(!result.ok||task!==prefetchTask||seq!==id||closed||lease!==expectedLease){result.cache?.clear?.();return}
        prefetch={...result,episode,leaseId:expectedLease,expiresAt:result.expiresAt};
      }).catch(()=>{if(prefetchAbort===controller)prefetchAbort=null});
    }
    if(handoff){
      await play(handoff.index,handoff.time,true,false,'replace');
    }else if(fallback){
      const match=matchEpisode(fallback.label);
      if(match>=0 || (fallback.single && v.episodes.length===1))play(Math.max(0,match),fallback.time,true,false,'replace');
      else episodes.before(note('来源已切换，集数标记不同，请重新选集。'));
    }else if(resume)play(Math.max(0,idx),from,false,false,'replace');
    else if(restorePlay&&v.episodes.length){
      let restoreIndex=matchEpisode(restorePlay.episodeLabel||'');
      if(restoreIndex<0)restoreIndex=Math.max(0,Math.min(v.episodes.length-1,Number(restorePlay.episodeIndex)||0));
      play(restoreIndex,Number(restorePlay.time)||0,false,false,'replace');
    }
  }
  async function remote(e){
    const command=e.detail;
    if(!command||closed||catalog.active||privateView?.isActive())return;
    if(command.action==='next'||command.action==='prev'){
      changeEpisode?.(command.action==='next'?1:-1);
      return;
    }
    if(command.action!=='vod'||!text(command.id)||!/^[a-z0-9_]+-\d{1,10}$/i.test(command.id))return;
    if(scope&&!command.id.startsWith(scope+'-'))return;
    if(dialog){dialog.close();dialog.remove();dialog=null}
    rememberList();
    interruptRestore();
    stepHistory?.replace();
    stop();const id=++seq;inDetail=true;detailContext=null;
    body.replaceChildren(note('正在接收影片…'));
    try{
      const video=await fetchDetail(command.id);
      if(seq===id){
        const pending=detail({...video,options:[{id:video.id,source:video.source}]},true,0,null,new Set(),video.id);
        stepHistory?.push();
        await pending;
      }
    }catch{if(seq===id)body.replaceChildren(note('暂时无法打开这部影片。'),button('返回',render))}
  }
  window.addEventListener('mytv:remote',remote);
  const onHide=()=>{if(privateView?.isActive())return;save?.();void sync.flush()};
  const onPageHide=event=>{
    if(privateView?.isActive())return;
    save?.();
    void sync.flush();
    stop({keepalive:true});
  };
  const unsubscribe=sync.subscribe(kinds=>{
    if(privateView?.isActive()||catalog.active||scope||inDetail||batch||dialog||restoringNavigation)return;
    if(['推荐','收藏','追剧','历史'].includes(active)&&[H,F,G].some(k=>kinds.has(k)))render();
  });
  const visibility=()=>{if(document.hidden)onHide()};
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('mytv:save',onHide);
  window.addEventListener('pagehide',onPageHide);
  if(!catalog.deferInitialRender)render();
  return ()=>{
    if(closed)return;
    if(hubActive)showHub(false);
    closed=true;
    viewportController.abort();
    window.removeEventListener('mytv:remote',remote);
    document.removeEventListener('visibilitychange',visibility);
    window.removeEventListener('mytv:save',onHide);
    window.removeEventListener('pagehide',onPageHide);
    unsubscribe();
    hgLibraryController?.abort();hgLibraryController=null;hgLibraryTask=null;
    if(catalog.hgActions===hgActionsHook)delete catalog.hgActions;
    if(catalog.stopVodForHub===stopVodForHubHook)delete catalog.stopVodForHub;
    if(catalog.setHubProviders===setPickerHubProviders){
      if(previousSetHubProviders===undefined)delete catalog.setHubProviders;
      else catalog.setHubProviders=previousSetHubProviders;
    }
    if(catalog.returnToLibrary===returnToLibrary){
      if(previousReturnToLibrary===undefined)delete catalog.returnToLibrary;
      else catalog.returnToLibrary=previousReturnToLibrary;
    }
    aggregate.stop(true);interruptRestore();
    if(!catalog.steps)stepHistory?.destroy();
    listingController.abort();privateView?.destroy();privateView=null;seq++;stop();picker.destroy();peopleView.destroy();void sync.flush();
  };
}
