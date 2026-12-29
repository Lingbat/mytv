import {videoPreloadMode, VIDEO_PRELOAD_MODE_KEY} from './hls-policy.js';
// Add capabilities around the native video controls. No third-party cast SDK,
// uploaded subtitles or media URL exposed to an outside service.
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
function element(tag,text,cls){
  const node=document.createElement(tag);
  if(text)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}
function formatTime(n){
  return [Math.floor(n/3600),Math.floor(n/60)%60,Math.floor(n)%60]
    .map(v=>String(v).padStart(2,'0')).join(':').replace(/^00:/,'');
}

export function asWebVTT(text){
  const clean=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').trim();
  // Accept only timed blocks. Do not copy arbitrary STYLE or REGION blocks.
  const cues=[];
  for(const block of clean.split(/\n[ \t]*\n/)){
    const lines=block.trim().split('\n');
    const index=lines[0]?.includes('-->')?0:1;
    const time=lines[index]?.match(/^((?:\d{2,}:)?[0-5]\d:[0-5]\d)[,.](\d{3})\s+-->\s+((?:\d{2,}:)?[0-5]\d:[0-5]\d)[,.](\d{3})(?:\s+.*)?$/);
    if(!time || lines.length<=index+1)continue;
    cues.push(time[1]+'.'+time[2]+' --> '+time[3]+'.'+time[4]+'\n'+lines.slice(index+1).join('\n'));
  }
  if(!cues.length)throw new Error('请使用 UTF-8 编码的 SRT 或 VTT 字幕');
  return 'WEBVTT\n\n'+cues.join('\n\n')+'\n';
}

// Local subtitle timing is a per-device preference, stored as seconds.
export const SUBTITLE_OFFSET_KEY='mytv.player.subtitleOffsetSeconds';
export const SUBTITLE_OFFSET_STEP=0.5;
export const SUBTITLE_OFFSET_LIMIT=30;

export function clampSubtitleOffset(value){
  const n=Number(value);
  return Number.isFinite(n)?Math.round(clamp(n,-SUBTITLE_OFFSET_LIMIT,SUBTITLE_OFFSET_LIMIT)*1000)/1000:0;
}

// Parse and format the WebVTT timestamp subset produced by asWebVTT. SRT-like
// commas are tolerated here because callers may pass raw subtitle text.
function vttTimeToMs(stamp){
  const m=/^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)[.,](\d{3})$/.exec(stamp);
  if(!m)return NaN;
  return ((Number(m[1]||0)*60+Number(m[2]))*60+Number(m[3]))*1000+Number(m[4]);
}
function vttTime(ms){
  const total=Math.max(0,Math.round(ms));
  const h=Math.floor(total/3600000),m=Math.floor(total/60000)%60,
    s=Math.floor(total/1000)%60,f=total%1000;
  return String(h).padStart(2,'0')+':'+String(m).padStart(2,'0')+':'+
    String(s).padStart(2,'0')+'.'+String(f).padStart(3,'0');
}

/**
 * Shift every WebVTT cue by offsetSeconds. Positive values delay subtitles,
 * negative values show them earlier. Start/end times never go below zero;
 * cues ending at or before zero are dropped, and a header-only VTT is returned
 * when no cue survives. Blocks without a timing line (WEBVTT, NOTE, STYLE,
 * REGION) and cue identifiers/settings are left intact.
 */
export function shiftWebVTT(text,offsetSeconds=0){
  const source=String(text??'').replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
  const seconds=Number(offsetSeconds);
  const offset=Number.isFinite(seconds)?Math.round(seconds*1000):0;
  if(!offset)return source;
  const blocks=[];
  let timed=0,kept=0;
  for(const raw of source.split(/\n[ \t]*\n/)){
    const block=raw.replace(/^\n+|\n+$/g,'');
    if(!block)continue;
    const lines=block.split('\n');
    if(/^(?:WEBVTT|NOTE|STYLE|REGION)(?:[ \t]|$)/.test(lines[0])){blocks.push(block);continue}
    const index=lines[0]?.includes('-->')?0:1;
    const match=/^\s*((?:\d{2,}:)?[0-5]\d:[0-5]\d[.,]\d{3})[ \t]+-->[ \t]+((?:\d{2,}:)?[0-5]\d:[0-5]\d[.,]\d{3})(.*)$/
      .exec(lines[index]??'');
    if(!match){blocks.push(block);continue}
    const start=vttTimeToMs(match[1]),end=vttTimeToMs(match[2]);
    if(!Number.isFinite(start)||!Number.isFinite(end)){blocks.push(block);continue}
    timed++;
    const nextStart=Math.max(0,start+offset),nextEnd=Math.max(0,end+offset);
    if(nextEnd<=nextStart)continue;
    const shifted=lines.slice();
    shifted[index]=vttTime(nextStart)+' --> '+vttTime(nextEnd)+match[3];
    blocks.push(shifted.join('\n'));
    kept++;
  }
  if(!timed)return source;
  if(!kept)return 'WEBVTT\n\n';
  return blocks.join('\n\n')+'\n';
}

/**
 * Build the metadata object passed to MediaMetadata. DOM lookups stay in
 * enhancePlayer; this keeps title/episode/artwork fallback rules unit-testable.
 */
export function mediaSessionInfo({live=false,title='',episode='',pageTitle='',artwork='',href=''}={}){
  const clean=value=>String(value??'').replace(/\s+/g,' ').trim();
  const page=clean(pageTitle);
  let name=clean(title);
  if(!name&&page){
    name=page.replace(/\s*[·|—-]\s*MyTV\b.*$/i,'').trim()||page;
  }
  if(!name)name=live?'MyTV 直播':'MyTV 点播';
  const ep=clean(episode);
  const info={title:name,artist:live?'MyTV 直播':'MyTV 点播'};
  if(!live&&ep&&!name.includes(ep)){info.title=name+' · '+ep;info.album=name}
  const pic=clean(artwork);
  if(pic){
    try{
      const url=/^https?:\/\//i.test(pic)?pic:new URL(pic,href||undefined).href;
      if(/^https?:\/\//i.test(url))info.artwork=[{src:url}];
    }catch{/* Ignore malformed or non-HTTP artwork URLs. */}
  }
  return info;
}

// The last player to start playback owns the single OS media session. Keeping
// this at module scope lets an older/disposed player avoid clearing newer state.
let mediaSessionOwner=null;
let settingsCount=0;

// A deadline may pass while there is no video element, or while HLS loads.
export function consumeSleepPause(state,now=Date.now()){
  if(state.sleepPaused)return true;
  if(!state.pausePending&&!(state.deadline>0&&state.deadline<=now))return false;
  state.sleepPaused=true;
  state.pausePending=false;
  state.deadline=0;
  state.value='0';
  return true;
}

export function enhancePlayer(video,{live=false,getHls=()=>null,timerState={},mediaSession:mediaSessionEnabled=true}={}){
  // Private-space playback is an explicit system-media exclusion boundary.
  // Both the caller option and the DOM marker disable Media Session ownership.
  const allowMediaSession=mediaSessionEnabled!==false&&video?.dataset?.privateMedia!=='1';
  let disposed=false, objectURL, track, loading=0, hintTimer, sleepTimer, gesture;
  let subtitleText='',subtitleOffset=readSubtitleOffset();
  const sessionOwner={};
  let mediaOwner=false,mediaMetadataKey='';
  const mediaActions=[];
  let wakeLock=null,wakePending=false,wakeWanted=false,wakeSeq=0;
  const listen=[];
  function on(target,event,handler,options){
    target.addEventListener(event,handler,options);
    listen.push(()=>target.removeEventListener(event,handler,options));
  }
  const panel=element('div','','mp-panel');
  const bar=element('div','','mp-toolbar');
  const settings=element('div','','mp-settings');
  settings.id='mp-settings-'+ ++settingsCount;
  const controls=element('div','','mp-options');
  const help=element('div','','mp-help');
  const stats=element('div','','mp-stats');
  const message=element('div','','mp-message');
  message.setAttribute('role','status');
  message.hidden=settings.hidden=true;
  const shell=live&&video.closest('.video-shell')||element('div','','mp-screen');
  const wrap=!shell.contains(video);
  if(wrap){video.before(shell);shell.append(video)}
  const anchor=live&&shell.closest('.player-panel')?.querySelector('.player-controls')||shell;
  anchor.after(panel);
  panel.append(bar,settings,message);
  settings.append(controls,stats,help);
  const pad=element('div','','mp-gestures');
  const hud=element('span','','mp-hud');
  pad.hidden=hud.hidden=true;
  shell.append(pad,hud);
  const original={filter:video.style.filter,fit:video.style.objectFit};
  function hint(text){
    clearTimeout(hintTimer);
    hud.hidden=false;hud.textContent=text;
    hintTimer=setTimeout(()=>{hud.hidden=true},1600);
  }
  function warn(text){message.textContent=text;message.hidden=!text}
  function action(label,fn,parent=bar){
    const b=element('button',label);
    b.type='button';b.onclick=fn;parent.append(b);return b;
  }
  function select(label,items,change){
    const field=element('label',label);
    const input=element('select');
    input.setAttribute('aria-label',label);
    input.onchange=()=>change(input.value);
    field.append(input);controls.append(field);
    choices(input,items);return input;
  }
  function choices(input,items,value){
    const sign=JSON.stringify(items);
    if(input.dataset.items!==sign){
      input.dataset.items=sign;
      input.replaceChildren(...items.map(([key,name])=>{
        const o=element('option',name);o.value=key;return o;
      }));
    }
    if(value!==undefined)input.value=String(value);
  }
  const toggle=action('播放设置',()=>{
    setSettingsOpen(settings.hidden);
    update();
  });
  toggle.setAttribute('aria-expanded','false');
  toggle.setAttribute('aria-controls',settings.id);
  function setSettingsOpen(open){
    settings.hidden=!open;
    toggle.setAttribute('aria-expanded',String(open));
  }
  on(panel,'keydown',event=>{
    if(event.defaultPrevented||event.key!=='Escape'||settings.hidden)return;
    event.preventDefault();
    setSettingsOpen(false);
    toggle.focus();
  });
  if(document.pictureInPictureEnabled && video.requestPictureInPicture && !video.disablePictureInPicture){
    const pip=action('画中画',async()=>{
      warn('');
      try {
        if(document.pictureInPictureElement===video)await document.exitPictureInPicture();
        else await video.requestPictureInPicture();
      }catch{warn('请先开始播放，并允许浏览器使用画中画。')}
    });
    on(video,'enterpictureinpicture',()=>pip.textContent='退出画中画');
    on(video,'leavepictureinpicture',()=>pip.textContent='画中画');
  }
  if(!video.disableRemotePlayback && (video.webkitShowPlaybackTargetPicker || video.remote?.prompt)){
    action('投屏',async()=>{
      warn('');
      try{
        if(video.webkitShowPlaybackTargetPicker)video.webkitShowPlaybackTargetPicker();
        else await video.remote.prompt();
      }catch(e){
        if(e.name!=='AbortError')warn('此片源或设备暂不支持浏览器投屏，可尝试系统屏幕镜像。');
      }
    });
  }
  const gestures=action('手势',()=>{
    finish();
    pad.hidden=!pad.hidden;
    gestures.setAttribute('aria-pressed',String(!pad.hidden));
    hint(pad.hidden?'已关闭手势':live?'左侧亮度 · 右侧音量':'上下调节 · 左右快进 · 长按加速');
  });
  gestures.setAttribute('aria-pressed','false');
  const timerText=element('span','','mp-time');
  bar.append(timerText);
  select('画面比例',[['contain','原比例'],['cover','裁切铺满'],['fill','拉伸铺满']],v=>video.style.objectFit=v);
  const preloadMode=select('视频预加载',[
    ['save-data','节省流量'],['balanced','均衡'],['smooth','流畅优先']
  ],value=>{
    try{
      localStorage.setItem(VIDEO_PRELOAD_MODE_KEY,value);
    }catch{
      preloadMode.value=videoPreloadMode();
      warn('未能保存预加载设置，请检查浏览器存储权限。');
      return;
    }
    hint(live?'下次加载 HLS 时应用缓冲设置':value==='save-data'?'已关闭下一集预取':'网络良好时提前准备下一集');
  });
  preloadMode.value=videoPreloadMode();
  preloadMode.title='本机视频通用设置。新缓冲预算在下次加载 HLS 时生效，直播不会预取其他频道。';
  const sleep=select('定时暂停',[
    ['0','关闭'],...(!live?[['end','本集结束']]:[]),
    ...[10,15,30,45,60,90,120].map(n=>[n,n+' 分钟'])
  ],value=>{
    clearTimeout(sleepTimer);timerState.deadline=0;timerState.pausePending=false;delete video.dataset.stopAtEnd;
    if(value==='end')video.dataset.stopAtEnd='1';
    else if(Number(value)){
      timerState.deadline=Date.now()+Number(value)*60000;
      sleepTimer=setTimeout(expire,Number(value)*60000);
    }
    update();
  });
  function expire(){
    if(!timerState.deadline||Date.now()<timerState.deadline)return;
    timerState.deadline=0;sleep.value='0';timerText.textContent='';
    timerState.pausePending=true;
    video.pause();hint('已定时暂停');
  }
  // A provider switch creates a new element. Preserve an active sleep timer
  // without extending its deadline by the time spent finding another source.
  on(video,'play',()=>{timerState.pausePending=false;timerState.sleepPaused=false});
  if(timerState.deadline>0){
    sleep.value=timerState.value;
    if(timerState.deadline<=Date.now())expire();
    else sleepTimer=setTimeout(expire,timerState.deadline-Date.now());
  }else if(!live&&timerState.end){
    video.dataset.stopAtEnd='1';
    sleep.value='end';
  }
  const quality=select('清晰度',[],v=>{
    const h=getHls();
    if(h)h.nextLevel=Number(v);
  });
  const audio=select('音轨',[],v=>{
    const h=getHls();
    if(h?.audioTracks?.length)h.audioTrack=Number(v);
    else if(video.audioTracks)Array.from(video.audioTracks).forEach((t,i)=>{t.enabled=i===Number(v)});
  });
  const captions=select('在线字幕',[],v=>{
    if(track)track.track.mode='disabled';
    const h=getHls();
    if(h)h.subtitleTrack=Number(v);
    else Array.from(video.textTracks||[]).forEach((t,i)=>{t.mode=i===Number(v)?'showing':'disabled'});
  });
  const lum=element('input');
  const lumLabel=element('label','画面亮度');
  Object.assign(lum,{type:'range',min:'30',max:'180',value:'100'});
  lum.setAttribute('aria-label','画面亮度');
  lumLabel.append(lum);controls.append(lumLabel);
  function brightness(value){
    lum.value=String(clamp(Math.round(value),30,180));
    video.style.filter='brightness('+lum.value+'%)';
    hint('亮度 '+lum.value+'%');
  }
  lum.oninput=()=>brightness(Number(lum.value));
  const file=element('input');
  file.type='file';file.accept='.srt,.vtt';file.hidden=true;controls.append(file);
  action('载入本地字幕',()=>file.click(),controls);
  const remove=action('移除字幕',clearTrack,controls);
  remove.hidden=true;
  const offsetField=element('div','','mp-offset');
  offsetField.setAttribute('role','group');
  offsetField.setAttribute('aria-label','本地字幕时间偏移');
  const offsetHead=element('div','','mp-offset-head');
  const offsetValue=element('output','','mp-offset-value');
  offsetValue.setAttribute('aria-live','polite');
  offsetHead.append(element('span','','字幕偏移'),offsetValue);
  const offsetRow=element('div','','mp-offset-row');
  const earlier=action('−0.5s',()=>setSubtitleOffset(subtitleOffset-SUBTITLE_OFFSET_STEP),offsetRow);
  earlier.setAttribute('aria-label','字幕提前 0.5 秒');earlier.title='字幕提前 0.5 秒';
  const resetOffset=action('重置',()=>setSubtitleOffset(0),offsetRow);
  resetOffset.setAttribute('aria-label','重置字幕偏移');resetOffset.title='重置字幕偏移';
  const later=action('+0.5s',()=>setSubtitleOffset(subtitleOffset+SUBTITLE_OFFSET_STEP),offsetRow);
  later.setAttribute('aria-label','字幕延后 0.5 秒');later.title='字幕延后 0.5 秒';
  offsetField.append(offsetHead,offsetRow);
  controls.append(offsetField);
  function paintSubtitleOffset(){
    offsetValue.textContent=subtitleOffset?(subtitleOffset>0?'延后 ':'提前 ')+
      Math.abs(subtitleOffset).toFixed(1)+'s':'不偏移';
    earlier.disabled=subtitleOffset<=-SUBTITLE_OFFSET_LIMIT;
    later.disabled=subtitleOffset>=SUBTITLE_OFFSET_LIMIT;
  }
  function refreshSubtitleTrack(){
    if(!track||!subtitleText)return true;
    let url;
    try{
      url=URL.createObjectURL(new Blob([shiftWebVTT(subtitleText,subtitleOffset)],{type:'text/vtt;charset=utf-8'}));
    }catch{warn('无法更新字幕时间轴，请重新载入字幕。');return false}
    const old=objectURL;objectURL=url;track.src=url;
    if(old)try{URL.revokeObjectURL(old)}catch{}
    return true;
  }
  function setSubtitleOffset(value){
    subtitleOffset=clampSubtitleOffset(value);
    try{localStorage.setItem(SUBTITLE_OFFSET_KEY,String(subtitleOffset))}catch{}
    paintSubtitleOffset();
    refreshSubtitleTrack();
    hint(subtitleOffset?'字幕'+(subtitleOffset>0?'延后 ':'提前 ')+
      Math.abs(subtitleOffset).toFixed(1)+' 秒':'字幕偏移已重置');
  }
  paintSubtitleOffset();
  function clearTrack(){
    loading++;
    track?.remove();track=null;subtitleText='';remove.hidden=true;
    if(objectURL)try{URL.revokeObjectURL(objectURL)}catch{}
    objectURL=null;
  }
  file.onchange=async()=>{
    const item=file.files?.[0];file.value='';
    if(!item)return;
    const id=++loading;
    warn('');
    try {
      if(item.size>2*1024*1024)throw new Error('字幕文件不能超过 2 MB');
      const text=asWebVTT(await item.text());
      if(disposed||id!==loading)return;
      clearTrack();
      const h=getHls();if(h?.subtitleTracks?.length)h.subtitleTrack=-1;
      subtitleText=text;
      track=element('track');
      track.kind='subtitles';track.label='本地字幕';track.srclang='und';track.default=true;
      track.onerror=()=>warn('无法读取字幕，请检查时间轴及文件编码。');
      if(!refreshSubtitleTrack()){track=null;subtitleText='';return}
      video.append(track);track.track.mode='showing';
      remove.hidden=false;hint('已载入本地字幕');
    }catch(e){if(id===loading)warn(e.message||'无法读取字幕')}
  };
  help.textContent='手势开启后，左侧上下滑动调亮度，右侧调音量。'+
    (live?'':'左右滑动预览进度，松手跳转。长按临时加速。')+
    '空格播放或暂停，M 静音，上下键调音量。'+(live?'':'左右键跳转 10 秒。')+
    '本地字幕仅在本机使用，支持 UTF-8 的 SRT 与 VTT。';
  function trackOptions(input,tracks,index,off=false){
    const items=tracks.map((t,i)=>[i,t.name||t.label||t.lang||t.language||'轨道 '+(i+1)]);
    if(off)items.unshift([-1,'关闭']);
    input.parentElement.hidden=!tracks.length;
    choices(input,items,index);
  }
  function readSubtitleOffset(){
    try{return clampSubtitleOffset(localStorage.getItem(SUBTITLE_OFFSET_KEY))}catch{return 0}
  }
  function update(){
    if(disposed)return;
    expire();
    if(mediaOwner)syncMediaMetadata();
    if(!timerState.deadline&&sleep.value!=='end')sleep.value='0';
    if(sleep.value==='end'&&!video.dataset.stopAtEnd)sleep.value='0';
    timerText.textContent=timerState.deadline?formatTime(Math.ceil((timerState.deadline-Date.now())/1000))+' 后暂停':
      video.dataset.stopAtEnd?'本集结束暂停':'';
    if(settings.hidden)return;
    const h=getHls();
    const levels=h?.levels||[];
    quality.parentElement.hidden=levels.length<2;
    const bps=n=>Number.isFinite(n)&&n>0?(n/1e6).toFixed(2)+' Mbps':'';
    choices(quality,[[-1,'自动'],...levels.map((level,i)=>[i,
      [(level.height?level.height+'p':'线路 '+(i+1)),bps(level.bitrate)].filter(Boolean).join(' · ')
    ])],h?.autoLevelEnabled===false?h.manualLevel??h.nextLevel:-1);
    const tracks=Array.from(h?.audioTracks||video.audioTracks||[]);
    trackOptions(audio,tracks,h?h.audioTrack:tracks.findIndex(t=>t.enabled));
    const texts=Array.from(h?.subtitleTracks||video.textTracks||[]);
    if(!h&&track&&texts.includes(track.track))texts.splice(texts.indexOf(track.track),1);
    trackOptions(captions,texts,h?h.subtitleTrack:texts.findIndex(t=>t.mode==='showing'),true);
    const info=[];
    if(video.videoWidth)info.push(video.videoWidth+' × '+video.videoHeight);
    if(bps(levels[h?.currentLevel]?.bitrate))info.push('码率 '+bps(levels[h.currentLevel].bitrate));
    if(h?.bandwidthEstimate && h?.currentLevel>=0)info.push('估算带宽 '+bps(h.bandwidthEstimate));
    let buffer=0;
    const ranges=video.buffered;
    for(let i=0;i<ranges.length;i++){
      if(video.currentTime>=ranges.start(i)&&video.currentTime<=ranges.end(i))buffer=ranges.end(i)-video.currentTime;
    }
    info.push('已缓冲 '+buffer.toFixed(1)+' 秒');
    const frames=video.getVideoPlaybackQuality?.();
    if(frames?.totalVideoFrames)info.push('丢帧 '+frames.droppedVideoFrames+'/'+frames.totalVideoFrames);
    stats.textContent=info.join('　');
  }
  update();
  const poll=setInterval(update,1000);
  on(document,'visibilitychange',()=>{update();syncWakeLock()});
  on(video,'loadedmetadata',update);
  on(video,'playing',()=>{claimMediaSession();syncWakeLock()});
  on(video,'pause',()=>{setMediaPlaybackState('paused');syncWakeLock()});
  on(video,'ended',()=>{clearMediaMetadata();syncWakeLock()});
  on(video,'emptied',()=>{finish();clearTrack();clearMediaMetadata();syncWakeLock()});

  // Media Session: expose the active video to OS/lock-screen controls. Every
  // call is guarded so browsers without the API keep their native controls.
  function mediaSessionApi(){
    if(!allowMediaSession)return null;
    try{return typeof navigator!=='undefined'&&navigator.mediaSession?navigator.mediaSession:null}catch{return null}
  }
  function mediaInfo(){
    let title='',episode='',artwork='';
    try{
      if(live){
        title=video.closest('.player-panel')?.querySelector('#now-playing-title,.now-info h2')?.textContent||'';
      }else{
        title=document.querySelector('.vinfo h1')?.textContent||'';
        episode=document.querySelector('.vepisodes button.selected')?.textContent||'';
        const posters=document.querySelectorAll('.vintro .vposter img');
        const img=posters[posters.length-1];
        artwork=img?.currentSrc||img?.src||'';
      }
    }catch{}
    let pageTitle='',href='';
    try{pageTitle=document.title||''}catch{}
    try{href=location.href}catch{}
    return mediaSessionInfo({live,title,episode,pageTitle,artwork,href});
  }
  function setMediaPlaybackState(state){
    if(!mediaOwner||mediaSessionOwner!==sessionOwner)return;
    try{const session=mediaSessionApi();if(session)session.playbackState=state}catch{}
  }
  function syncMediaMetadata(){
    if(disposed||!mediaOwner||mediaSessionOwner!==sessionOwner)return;
    try{
      const session=mediaSessionApi();if(!session)return;
      const info=mediaInfo(),key=JSON.stringify(info);
      if(key===mediaMetadataKey&&session.metadata)return;
      if(typeof MediaMetadata!=='function')return;
      session.metadata=new MediaMetadata(info);mediaMetadataKey=key;
    }catch{}
  }
  function clearMediaMetadata(){
    if(mediaSessionOwner!==sessionOwner)return;
    mediaOwner=false;mediaMetadataKey='';
    try{
      const session=mediaSessionApi();
      if(session){session.metadata=null;session.playbackState='none'}
    }catch{}
  }
  function mediaSeek(target,fast=false){
    try{
      let start=0,end=NaN;
      const ranges=video.seekable;
      if(ranges?.length){start=ranges.start(0);end=ranges.end(ranges.length-1)}
      else if(Number.isFinite(video.duration))end=video.duration;
      if(!Number.isFinite(end)||end<=start)return;
      const time=clamp(Number(target),start,end);
      if(!Number.isFinite(time))return;
      if(fast&&typeof video.fastSeek==='function')video.fastSeek(time);
      else video.currentTime=time;
    }catch{}
  }
  const mediaOffset=details=>{
    const n=Number(details?.seekOffset);
    return Number.isFinite(n)&&n>0?n:10;
  };
  const mediaHandlers={
    play(){
      try{
        const result=video.play();
        if(result&&typeof result.catch==='function')result.catch(()=>{});
      }catch{}
    },
    pause(){try{video.pause()}catch{}},
    stop(){try{video.pause()}catch{}},
    seekbackward(details){mediaSeek(video.currentTime-mediaOffset(details))},
    seekforward(details){mediaSeek(video.currentTime+mediaOffset(details))},
    seekto(details){
      const time=Number(details?.seekTime);
      if(Number.isFinite(time))mediaSeek(time,!!details?.fastSeek);
    }
  };
  function claimMediaSession(){
    if(disposed)return;
    const session=mediaSessionApi();if(!session)return;
    mediaSessionOwner=sessionOwner;mediaOwner=true;
    for(const [name,handler] of Object.entries(mediaHandlers)){
      if(mediaActions.includes(name))continue;
      try{session.setActionHandler(name,handler);mediaActions.push(name)}catch{}
    }
    syncMediaMetadata();
    setMediaPlaybackState('playing');
  }
  function releaseMediaSession(){
    if(mediaSessionOwner===sessionOwner){
      const session=mediaSessionApi();
      if(session){
        for(const name of mediaActions)try{session.setActionHandler(name,null)}catch{}
        try{session.metadata=null}catch{}
        try{session.playbackState='none'}catch{}
      }
      mediaSessionOwner=null;
    }
    mediaActions.length=0;mediaOwner=false;mediaMetadataKey='';
  }
  // Screen Wake Lock: only held while playback is active and the page visible.
  // Releasing never pauses the video, so background/PiP playback is unaffected.
  function wakeLockApi(){
    try{
      if(typeof isSecureContext==='boolean'&&!isSecureContext)return null;
      const api=typeof navigator!=='undefined'?navigator.wakeLock:null;
      return api&&typeof api.request==='function'?api:null;
    }catch{return null}
  }
  function releaseWakeLock(){
    wakeSeq++;wakePending=false;
    const lock=wakeLock;wakeLock=null;
    if(lock)try{
      const done=lock.release();
      if(done&&typeof done.catch==='function')done.catch(()=>{});
    }catch{}
  }
  function acquireWakeLock(){
    if(disposed||wakeLock||wakePending)return;
    const api=wakeLockApi();if(!api)return;
    const seq=++wakeSeq;
    wakePending=true;
    try{
      const request=api.request('screen');
      Promise.resolve(request).then(lock=>{
        if(seq!==wakeSeq||disposed||!wakeWanted){
          try{
            const done=lock?.release?.();
            if(done&&typeof done.catch==='function')done.catch(()=>{});
          }catch{}
          return;
        }
        wakeLock=lock;
        try{lock.addEventListener?.('release',()=>{if(wakeLock===lock)wakeLock=null})}catch{}
      }).catch(()=>{}).finally(()=>{if(seq===wakeSeq)wakePending=false});
    }catch{wakePending=false}
  }
  function syncWakeLock(){
    let want=false;
    try{
      want=!disposed&&document.visibilityState!=='hidden'&&!video.paused&&!video.ended;
    }catch{want=false}
    wakeWanted=want;
    if(want)acquireWakeLock();else releaseWakeLock();
  }
  function volume(n){
    const target=clamp(n,0,1);
    try{video.volume=target;video.muted=target===0}catch{}
    hint(Math.abs(video.volume-target)>0.03?'请使用设备音量键':'音量 '+Math.round(video.volume*100)+'%');
  }
  function playPause(){
    if(video.paused)video.play().catch(()=>warn('请点击播放器开始播放。'));
    else video.pause();
  }
  function seek(seconds){
    if(!live&&Number.isFinite(video.duration)){
      video.currentTime=clamp(seconds,0,video.duration);hint(formatTime(video.currentTime));
    }
  }
  on(document,'keydown',e=>{
    if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.isComposing||
       e.target?.closest?.('input,textarea,select,button,a,video,[contenteditable],dialog')||
       document.querySelector('dialog[open]') || !video.isConnected || video.closest('[hidden]') ||
       !video.readyState)return;
    switch(e.key.toLowerCase()){
      case ' ': if(!e.repeat)playPause();break;
      case 'm': if(!e.repeat)video.muted=!video.muted;break;
      case 'arrowup': volume(video.volume+0.05);break;
      case 'arrowdown': volume(video.volume-0.05);break;
      case 'arrowleft': if(live)return;seek(video.currentTime-10);break;
      case 'arrowright': if(live)return;seek(video.currentTime+10);break;
      default:return;
    }
    e.preventDefault();
  });
  function finish(e){
    const g=gesture;
    if(!g||e&&e.pointerId!==g.id)return;
    gesture=null;
    clearTimeout(g.timer);
    if(g.fast)video.playbackRate=g.rate;
    if(e?.type==='pointerup'&&!g.fast){
      if(g.seek!==undefined)seek(g.seek);
      else if(!g.axis)playPause();
    }
  }
  on(pad,'pointerdown',e=>{
    if(gesture||e.button!==0||!video.readyState)return;
    const rect=pad.getBoundingClientRect();
    const g=gesture={id:e.pointerId,x:e.clientX,y:e.clientY,w:rect.width,h:rect.height,
      left:e.clientX-rect.left<rect.width/2,time:video.currentTime,vol:video.volume,
      lum:Number(lum.value),rate:video.playbackRate};
    pad.setPointerCapture?.(e.pointerId);
    if(!live&&!video.paused)g.timer=setTimeout(()=>{
      g.fast=true;
      video.playbackRate=clamp(g.rate*2,2,4);
      hint(video.playbackRate+'× 松开恢复');
    },500);
  });
  on(pad,'pointermove',e=>{
    const g=gesture;
    if(!g||e.pointerId!==g.id||g.fast)return;
    const x=e.clientX-g.x,y=g.y-e.clientY;
    if(!g.axis){
      if(Math.hypot(x,y)<9)return;
      clearTimeout(g.timer);
      g.axis=Math.abs(x)>Math.abs(y)?'x':'y';
    }
    if(g.axis==='x'){
      if(live||!Number.isFinite(video.duration))return;
      g.seek=clamp(g.time+x/g.w*Math.min(video.duration,180),0,video.duration);
      hint(formatTime(g.seek)+' / '+formatTime(video.duration));
    }else if(g.left)brightness(g.lum+150*y/g.h);
    else volume(g.vol+y/g.h);
  });
  for(const event of ['pointerup','pointercancel','lostpointercapture'])on(pad,event,finish);
  on(window,'blur',()=>finish());
  on(pad,'contextmenu',e=>e.preventDefault());
  return ()=>{
    if(disposed)return;
    disposed=true;
    listen.forEach(remove=>remove());
    clearInterval(poll);clearTimeout(hintTimer);clearTimeout(sleepTimer);
    timerState.value=sleep.value;
    timerState.end=video.dataset.stopAtEnd==='1';
    wakeWanted=false;releaseWakeLock();releaseMediaSession();
    finish();clearTrack();delete video.dataset.stopAtEnd;
    video.style.filter=original.filter;video.style.objectFit=original.fit;
    panel.remove();pad.remove();hud.remove();
    if(wrap&&shell.contains(video))shell.replaceWith(video);
  };
}
