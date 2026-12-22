// Receiver credentials live only in this tab, never in URLs or storage.
export function createRemote(h,api,navigate,toast){
  let mode='',token='',code='',paired=false,seq=0,timer,dialog,status,epoch=0,disposed=false;
  const request=(action,data={})=>api('/api/remote',{method:'POST',body:{action,token,...data},redirectOn401:false,keepalive:action==='close'});
  const label=()=>mode==='host'?(paired?'遥控中':'等待配对'):mode==='phone'?'遥控器':'遥控';
  function paint(){
    const b=document.getElementById('nav-remote');
    if(b){b.textContent=label();b.classList.toggle('is-active',!!mode)}
  }
  function stop(notify=true){
    epoch++;clearTimeout(timer);
    if(notify&&token)void request('close').catch(()=>{});
    mode=token=code='';seq=0;paired=false;paint();
    dialog?.remove();dialog=null;
  }
  // Explicit controllability gate: private view state is published by vod.js
  // through DOM attributes. Direct video commands (play/pause/volume/seek) are
  // never applied to a private video or while the private gate is blocked.
  function controllableVideo(){
    const v=document.querySelector('#video-player,main video');
    if(!v)return null;
    try{
      if(document.querySelector?.('[data-mytv-remote-gate="blocked"]'))return null;
      if(document.documentElement?.getAttribute?.('data-mytv-remote-gate')==='blocked')return null;
      if(v.getAttribute?.('data-remote-blocked')==='1'||v.hasAttribute?.('data-remote-blocked'))return null;
      if(v.closest?.('[data-remote-blocked="1"],.vprivate,[data-mytv-remote-gate="blocked"]'))return null;
      return v;
    }catch{return null}
  }
  function dispatch(e){
    if(disposed||mode!=='host'||location.pathname==='/admin')return;
    if(document.documentElement?.getAttribute?.('data-mytv-remote-gate')==='blocked' ||
       document.querySelector?.('[data-mytv-remote-gate="blocked"]'))return;
    const emit=()=>window.dispatchEvent(new CustomEvent('mytv:remote',{detail:e}));
    if(e.action==='channel'&&location.pathname!=='/live'){
      const generation=epoch;
      const ready=()=>{if(epoch===generation)emit()};
      window.addEventListener('mytv:live-ready',ready,{once:true});
      setTimeout(()=>window.removeEventListener('mytv:live-ready',ready),12000);
      navigate('/live');return;
    }
    if(e.action==='vod'&&location.pathname!=='/vod')navigate('/vod');
    if(['vod','channel','prev','next','navigateBack'].includes(e.action))return emit();
    const v=controllableVideo();
    if(!v)return;
    switch(e.action){
      case 'play':v.play().catch(()=>toast('请先在电脑上点击播放'));break;
      case 'pause':v.pause();break;
      case 'volumeUp':case 'volumeDown':
        v.muted=false;v.volume=Math.min(1,Math.max(0,v.volume+(e.action==='volumeUp'?.1:-.1)));break;
      case 'forward':case 'back':
        if(v.seekable.length)v.currentTime=Math.max(v.seekable.start(0),Math.min(v.seekable.end(v.seekable.length-1),v.currentTime+(e.action==='forward'?15:-15)));
    }
  }
  async function poll(generation){
    if(disposed||epoch!==generation)return;
    try{
      const r=await request('poll',{after:seq});
      if(epoch!==generation)return;
      if(r.paired&&!paired){paired=true;code='';paint();if(dialog?.open)render();toast('手机已连接')}
      for(const e of r.events)if(e.seq>seq){seq=e.seq;dispatch(e)}
    }catch(e){
      if(epoch!==generation)return;
      if([401,403].includes(e.status)){stop(false);toast('遥控已断开或配对码已过期');return}
    }
    if(epoch===generation)timer=setTimeout(()=>poll(generation),paired?1600:2500);
  }
  const btn=(label,fn,style='')=>h('button',{type:'button',class:style,on:{click:fn}},label);
  const note=t=>h('p',{},t);
  const hide=()=>{dialog?.remove();dialog=null};
  async function connect(action,value){
    const generation=++epoch;
    status.textContent='正在连接…';
    try{
      const r=await request(action,{code:value});
      if(disposed||epoch!==generation)return;
      token=r.token;code=r.code;mode=action==='open'?'host':'phone';
      paint();if(dialog)render();
      if(mode==='host')void poll(generation);
    }catch(e){if(generation===epoch)status.textContent=e.message}
  }
  let pending=Promise.resolve();
  function send(command,id){
    const generation=epoch;
    pending=pending.then(async()=>{
      if(epoch!==generation)return;
      try{
        await request('send',{command,id});
        if(generation===epoch)status.textContent='已发送 · 请在电脑查看播放状态';
      }catch(e){
        if(generation!==epoch)return;
        if([401,403].includes(e.status)){stop(false);toast('连接已失效，请重新配对')}
        else status.textContent=e.message;
      }
    });
  }
  function render(){
    status=h('p',{role:'status'});
    dialog.replaceChildren(h('div',{class:'rc-title'},h('strong',{},'手机遥控'),btn('收起',hide)));
    if(!mode){
      const pin=h('input',{placeholder:'电脑上的 6 位数字',inputmode:'numeric',maxlength:'6','aria-label':'配对码',autocomplete:'off'});
      const pair=()=>{if(/^\d{6}$/.test(pin.value))connect('pair',pin.value);else status.textContent='请输入 6 位数字'};
      pin.onkeydown=e=>{if(e.key==='Enter')pair()};
      dialog.append(note('两台设备登录同一账号，电脑生成配对码，手机输入即可。'),btn('在这台电脑上生成配对码',()=>connect('open'),'rc-primary'),
        note('新配对会断开原有连接。'),h('div',{class:'rc-row'},pin,btn('连接电脑',pair)),status);
    }else{
      if(mode==='host'){
        if(!paired)dialog.append(h('div',{class:'rc-code'},code),note('3 分钟内在手机的「遥控」中输入此码。'));
        else dialog.append(note('手机已连接。请保留此页面，收起面板后即可观看。'));
        dialog.append(note('连接最长 2 小时。浏览器如限制自动播放，请在电脑上先点击一次播放。'));
      }else{
        const grid=h('div',{class:'rc-grid'});
        for(const [name,cmd] of [['上一台/集','prev'],['播放','play'],['下一台/集','next'],['−15 秒','back'],['暂停','pause'],['+15 秒','forward'],['音量 −','volumeDown'],['音量 +','volumeUp'],['返回上一步','navigateBack']])
          grid.append(btn(name,()=>send(cmd)));
        const input=h('input',{type:'search',placeholder:'输入片名或频道','aria-label':'遥控搜索'});
        const results=h('div',{class:'rc-results'});
        let rev=0;
        async function find(live){
          const q=input.value.trim(),i=++rev;
          if(!q&&!live){status.textContent='请输入片名';return}
          results.replaceChildren();status.textContent='正在查找…';
          try{
            const data=await api(live?'/api/live/catalog':'/api/vod?q='+encodeURIComponent(q));
            if(i!==rev)return;
            const rows=live?data.channels.filter(c=>(c.name+c.title).toLowerCase().includes(q.toLowerCase())):data.list;
            status.textContent=rows.length?'点击下方结果发送到电脑':'没有找到匹配内容';
            for(const r of rows.slice(0,40))results.append(btn(live?r.name:r.name+' '+(r.year||''),()=>send(live?'channel':'vod',r.id)));
          }catch(e){status.textContent=e.message}
        }
        dialog.append(note('已连接 · 控制电脑当前播放'),grid,input,h('div',{class:'rc-row'},btn('找频道',()=>find(true)),btn('搜影片',()=>find(false))),status,results);
        const current=document.querySelector('video[data-vod-id]')?.dataset.vodId;
        if(current)dialog.append(btn('发送当前影片',()=>send('vod',current)));
      }
      dialog.append(btn('断开连接',()=>stop(),'rc-end'));
    }
  }
  function open(){
    if(disposed||dialog?.open)return;
    dialog=h('dialog',{class:'remote-panel','aria-label':'手机遥控'});
    dialog.oncancel=hide;
    document.body.append(dialog);render();dialog.showModal();
  }
  const exit=()=>stop();
  window.addEventListener('pagehide',exit);
  return {label,open,dispose(){disposed=true;stop();window.removeEventListener('pagehide',exit)}};
}
