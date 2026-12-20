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

export function enhancePlayer(video,{live=false,getHls=()=>null,timerState={}}={}){
  let disposed=false, deadline=0, objectURL, track, loading=0, hintTimer, sleepTimer, gesture;
  const listen=[];
  function on(target,event,handler,options){
    target.addEventListener(event,handler,options);
    listen.push(()=>target.removeEventListener(event,handler,options));
  }
  const panel=element('div','','mp-panel');
  const bar=element('div','','mp-toolbar');
  const settings=element('div','','mp-settings');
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
    settings.hidden=!settings.hidden;
    toggle.setAttribute('aria-expanded',String(!settings.hidden));
    update();
  });
  toggle.setAttribute('aria-expanded','false');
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
  const sleep=select('定时暂停',[
    ['0','关闭'],...(!live?[['end','本集结束']]:[]),
    ...[10,15,30,45,60,90,120].map(n=>[n,n+' 分钟'])
  ],value=>{
    clearTimeout(sleepTimer);deadline=0;delete video.dataset.stopAtEnd;
    if(value==='end')video.dataset.stopAtEnd='1';
    else if(Number(value)){
      deadline=Date.now()+Number(value)*60000;
      sleepTimer=setTimeout(expire,Number(value)*60000);
    }
    update();
  });
  function expire(){
    if(!deadline||Date.now()<deadline)return;
    deadline=0;sleep.value='0';timerText.textContent='';
    video.pause();hint('已定时暂停');
  }
  // A provider switch creates a new element. Preserve an active sleep timer
  // without extending its deadline by the time spent finding another source.
  if(timerState.deadline>Date.now()){
    deadline=timerState.deadline;
    sleep.value=timerState.value;
    sleepTimer=setTimeout(expire,deadline-Date.now());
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
  function clearTrack(){
    loading++;
    track?.remove();track=null;remove.hidden=true;
    if(objectURL)URL.revokeObjectURL(objectURL);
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
      track=element('track');
      track.kind='subtitles';track.label='本地字幕';track.srclang='und';track.default=true;
      objectURL=URL.createObjectURL(new Blob([text],{type:'text/vtt;charset=utf-8'}));
      track.src=objectURL;
      track.onerror=()=>warn('无法读取字幕，请检查时间轴及文件编码。');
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
  function update(){
    if(disposed)return;
    expire();
    if(sleep.value==='end'&&!video.dataset.stopAtEnd)sleep.value='0';
    timerText.textContent=deadline?formatTime(Math.ceil((deadline-Date.now())/1000))+' 后暂停':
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
  on(document,'visibilitychange',update);
  on(video,'loadedmetadata',update);
  on(video,'emptied',()=>{finish();clearTrack()});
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
    timerState.deadline=deadline;
    timerState.end=video.dataset.stopAtEnd==='1';
    finish();clearTrack();delete video.dataset.stopAtEnd;
    video.style.filter=original.filter;video.style.objectFit=original.fit;
    panel.remove();pad.remove();hud.remove();
    if(wrap&&shell.contains(video))shell.replaceWith(video);
  };
}
