import {afterEach,it,expect,vi} from "vitest";
import type {Env} from "../../src/worker/env";
import {episodes, titleKey, vodHost, vodRow, vodRoutes,sourceHealth,metadata,providers,sources} from "../../src/worker/routes/vod";
vi.mock("../../src/worker/lib/session",()=>({requireAuth:async()=>({})}));
const NEW_SOURCES=["lz","bf","js","jl"] as const;
const withDisabled=(disabled:string[])=>({DB:{prepare:()=>({all:async()=>({results:disabled.map(provider=>({provider}))})})}}) as unknown as Env;
// These tests cover the five legacy providers; the four new ones must be
// explicitly disabled so their default-enabled behaviour does not add fetch calls.
const env=withDisabled(["ik",...NEW_SOURCES]);
afterEach(()=>vi.unstubAllGlobals());

it("does not rematch a movie to another year, season or a show sharing the same title",()=>{
 const a={id:"iq-3",name:"红 旗",type:"动作片",year:"2020"};
 expect(titleKey(a)).toBe(titleKey({...a,id:"md-3",name:"红旗",type:"剧情片"}));
 for(const patch of [{year:"2021"},{year:""},{name:"红旗 第二季"},{type:"国产剧"}])
   expect(titleKey(a)).not.toBe(titleKey({...a,...patch}));
});
it("keeps segment domains separate from catalogue-injected manifest hosts",()=>{
 for(const host of ["kkzycdn.com:65","hnts.ymuuy.com:65","bf.modujx17.com","tsb3.bdzybf22.com"])
   expect(vodHost(new URL("https://"+host+"/1.ts"))).toBe(true);
 expect(episodes("hn","正片$https://hnts.ymuuy.com:65/1.m3u8")).toEqual([]);
 for(const host of ["foo.modujx17.com","kkzycdn.com.attacker.com","tsb3.bdzybf22.com:1234","bad.hn.bfvvs.com"])
   expect(vodHost(new URL("https://"+host+"/1.ts"))).toBe(false);
});
it("retains healthy catalogues, aggregates by title and skips a disabled source even on fresh play grants",async()=>{
 const fetch=vi.fn(async(u:URL)=>{
   const host=({"www.moduzy.com":"play.modujx17.com","api.apibdzy.com":"b3.bdzybf22.com","www.hongniuzy2.com":"hn.bfvvs.com"} as Record<string,string>)[u.hostname];
   if(!host)throw Error("bad source");
   return Response.json({list:[{vod_name:"红旗",type_name:"动作片",vod_year:2020,vod_id:1,vod_play_url:"正片$https://"+host+"/index.m3u8"}]});
 });
 vi.stubGlobal("fetch",fetch);
 const r=await vodRoutes(new Request("https://example.com/api/vod?q=test"),env,"/api/vod");
 const data=await r!.json() as {list:{options:{id:string}[]}[],partial:boolean};
 expect(data.partial).toBe(true);
 expect(data.list).toHaveLength(1);
 expect(data.list[0].options.map(o=>o.id).sort()).toEqual(["bd-1","hn-1","md-1"]);
 expect(JSON.stringify(data)).not.toContain(".m3u8");
 expect(sourceHealth().iq.failed).toBeGreaterThan(0);
 await expect(vodRow("vod:ik-123",env)).rejects.toThrow();
 expect(fetch).toHaveBeenCalledTimes(4);
});

it("keeps missing or invalid metadata unknown, sanitizes casts and only exposes trusted artwork",()=>{
 const data=metadata({vod_actor:"张三,张三，李四 / 暂无",vod_director:"暂无",
   vod_pic_slide:"https://evil.example/a.jpg",vod_trailer:"javascript:alert(1)",
   vod_douban_score:"0.0",vod_score:13,vod_hits_week:-1,
   vod_class:"剧情,科幻",vod_tag:"科幻,动作",vod_remarks:"更新至05集",vod_total:14},"国产剧",5);
 expect(data).toMatchObject({actors:["张三","李四"],director:"",rating:null,ratingSource:"",
   hitsWeek:null,backdrop:"",trailer:"",genres:["剧情","科幻","动作","国产剧"],total:14,status:"连载中"});
 const rich=metadata({vod_douban_score:"8.5",vod_score:"6",vod_pic_slide:"https://www.mdzypic.com/a.jpg",
   vod_remarks:"全12集",vod_hits_week:155,vod_trailer:"https://movie.douban.com/trailer/1234/"},"港剧",12);
 expect(rich).toMatchObject({rating:8.5,ratingSource:"片源标注豆瓣",backdrop:"https://www.mdzypic.com/a.jpg",
   status:"已完结",hitsWeek:155,trailer:"https://movie.douban.com/trailer/1234/"});
});

it("filters and ranks a page and warms metadata without caching permissions or leaking manifests",async()=>{
  let disabled=false;
  const onlyMd={DB:{prepare:()=>({all:async()=>({results:["iq","ik","hn","bd",...NEW_SOURCES,...(disabled?["md"]:[])].map(provider=>({provider}))})})}} as unknown as Env;
 const films=[1,2,3,4].map(i=>({type_id:26,vod_name:"片名"+i,vod_actor:i===3?"周三":"张三",
   type_name:"国产剧",vod_area:"中国大陆",vod_year:2020,vod_id:i,vod_douban_score:5+i,
   vod_director:"李四",vod_class:"奇幻",vod_remarks:"已完结",vod_play_url:"第一集$https://play.modujx17.com/"+i+".m3u8"}));
 const fetch=vi.fn(async()=>Response.json({list:films}));
 vi.stubGlobal("fetch",fetch);
 const request=async(query:string)=>{
   const r=await vodRoutes(new Request("https://example.com/api/vod?"+query),onlyMd,"/api/vod");
   const data=await r!.json() as {list:{id:string}[],episodes:string[]};
   expect(JSON.stringify(data)).not.toContain(".m3u8");
   return data;
 };
 const page=await request("cat=1&year=2020&status=已完结&area=大陆&genre=奇幻&minRating=7&actor=张三&director=李四&sort=rating");
 expect(page.list.map(v=>v.id)).toEqual(["md-4","md-2"]);
 expect((await request("id=md-1")).episodes).toEqual(["第一集"]);
 expect((await vodRow("vod:md-1",onlyMd)).lines_json).toContain("1.m3u8");
 expect(fetch).toHaveBeenCalledTimes(2);
 const related=(await request("relatedTo=md-1")).list.map(v=>v.id);
 expect(related).toEqual(["md-2","md-4","md-3"]);
 disabled=true;
  await expect(vodRow("vod:md-1",onlyMd)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("declares explicit bases, labels and genre maps for the four new providers",()=>{
  expect(sources).toEqual(["iq","md","bd","hn","ik","lz","bf","js","jl"]);
  expect(Object.fromEntries(Object.entries(providers).map(([key,p])=>[key,p.base]))).toEqual({
    iq:"https://iqiyizyapi.com/api.php/provide/vod/",
    ik:"https://ikunzyapi.com/api.php/provide/vod/",
    md:"https://www.moduzy.com/api.php/provide/vod/",
    bd:"https://api.apibdzy.com/api.php/provide/vod/",
    hn:"https://www.hongniuzy2.com/api.php/provide/vod/",
    lz:"https://lzzyapi.com/api.php/provide/vod/",
    bf:"https://bfzyapi.com/api.php/provide/vod/",
    js:"https://www.jszyapi.com/api.php/provide/vod/",
    jl:"https://api.juliang.live/api/provide/vod",
  });
  expect(Object.values(providers).some(p=>"host" in p)).toBe(false);
  expect([providers.lz.label,providers.bf.label,providers.js.label,providers.jl.label])
    .toEqual(["量子资源","暴风资源","极速资源","巨量资源"]);
  // Subgenre indices follow the UI label order used by the legacy providers,
  // not type_id order; missing labels use 0 and the remaining IDs are appended.
  expect(providers.iq.genres.slice(0,4)).toEqual([[10,11,15,13,12,21],[26,27,28,29,30,31],[34,35,36,37],[1,2,3,5]]);
  expect(providers.lz.genres).toEqual([[6,7,11,9,8,0,10,12],[13,14,15,16,21,22,23,24],[25,26,27,28],[29,30,31,49,32,33,52],[20]]);
  expect(providers.bf.genres).toEqual([[21,22,26,24,25,0,23,27],[31,33,34,32,35,36,37,38],[46,47,48,49],[40,41,42,50,43,44,68],[28]]);
  expect(providers.js.genres).toEqual([[9,11,14,12,10,35,13,15,34,36,37],[20,4,5,3,28,6,7],[30,32,31,33],[24,25,26,23],[16]]);
  expect(providers.jl.genres).toEqual([[101,102,106,104,103,107,105,108,109,110,111,112,113,114,117,118,119,120,192,199],[201,202,204,206,203,205,207,208,299],[401,402,404,406,403,405,407,499],[301,302,303,306,304,305,307,399,701],[115,208]]);
  // Every suggested provider category is still present exactly once per group
  // (apart from the intentionally shared jl doc t=208).
  expect([...providers.lz.genres[0]].sort((a,b)=>a-b)).toEqual([0,6,7,8,9,10,11,12]);
  expect(new Set(providers.bf.genres[3])).toEqual(new Set([40,41,42,43,44,50,68]));
  expect(new Set(providers.js.genres[0])).toEqual(new Set([9,10,11,12,13,14,15,34,35,36,37]));
  for(const id of [29,51,52,58,59,60])expect(providers.bf.genres.flat()).not.toContain(id);
  expect(providers.bf.genres.flat()).toContain(68);
  for(const id of [8,29,38,39])expect(providers.js.genres.flat()).not.toContain(id);
  for(const id of [121,122,190,191])expect(providers.jl.genres.flat()).not.toContain(id);
});

it("loads the new sources from their bases, normalizes search rows and keeps new sources enabled by default",async()=>{
  const catalogue={
    "lzzyapi.com":{id:101,name:"量子测试片",pic:"https://p.lzp261211.com/a.jpg",play:"https://v.lzcdn31.com/a/index.m3u8"},
    "bfzyapi.com":{id:102,name:"暴风测试片",pic:"https://p.bfp261211.com/a.jpg",play:"https://s1.bfllvip.com/a/index.m3u8"},
    "www.jszyapi.com":{id:103,name:"极速测试片",pic:"https://img.jisuimage.com/a.jpg",play:"https://vv.jisuzyv.com/a/index.m3u8"},
    "api.juliang.live":{id:104,name:"巨量测试片",pic:"https://empimage.slcache.com/a.jpg",play:"https://jimaoys96.com/a/index.m3u8"},
  } as const;
  const fetchMock=vi.fn(async(input:RequestInfo|URL)=>{
    const u=new URL(String(input));
    const row=catalogue[u.hostname as keyof typeof catalogue];
    if(!row)throw Error("unexpected source "+u.hostname);
    const list:Record<string,unknown>[]=[
      {vod_id:row.id,vod_name:row.name,type_name:"科幻片",vod_year:"2023",vod_pic:row.pic,vod_play_url:"正片$"+row.play,vod_remarks:"HD"},
    ];
    if(u.hostname==="lzzyapi.com")
      list.push({vod_id:999,vod_name:"不应出现",type_name:"伦理片",vod_year:"2023",vod_pic:"",vod_play_url:"正片$"+row.play});
    return Response.json({pagecount:5,list});
  });
  vi.stubGlobal("fetch",fetchMock);
  // Only the five legacy providers have a vod_disabled row here: the new
  // four must be active by default.
  const response=await vodRoutes(new Request("https://example.com/api/vod?q="+encodeURIComponent("流浪地球2")+"&page=2"),
    withDisabled(["iq","ik","md","bd","hn"]),"/api/vod");
  const data=await response!.json() as {list:{id:string;source:string;pic:string;options:{id:string}[];episodesCount:number}[],partial:boolean,more:boolean};
  expect(data.partial).toBe(false);
  expect(data.more).toBe(true);
  expect(data.list.map(v=>v.id).sort()).toEqual(["bf-102","jl-104","js-103","lz-101"]);
  const byId=Object.fromEntries(data.list.map(v=>[v.id,v]));
  expect(byId["lz-101"].source).toBe("量子资源");
  expect(byId["bf-102"].source).toBe("暴风资源");
  expect(byId["js-103"].source).toBe("极速资源");
  expect(byId["jl-104"].source).toBe("巨量资源");
  expect(byId["lz-101"].pic).toBe("https://p.lzp261211.com/a.jpg");
  expect(byId["bf-102"].pic).toBe("https://p.bfp261211.com/a.jpg");
  expect(byId["js-103"].pic).toBe("https://img.jisuimage.com/a.jpg");
  expect(byId["jl-104"].pic).toBe("https://empimage.slcache.com/a.jpg");
  expect(data.list.every(v=>v.options.length===1&&v.episodesCount===1)).toBe(true);
  expect(JSON.stringify(data)).not.toContain(".m3u8");
  expect(fetchMock).toHaveBeenCalledTimes(4);
  const urls=fetchMock.mock.calls.map(([input])=>new URL(String(input)));
  const byHost=Object.fromEntries(urls.map(u=>[u.hostname,u]));
  const search=new URLSearchParams({ac:"detail",wd:"流浪地球2",pg:"2"}).toString();
  expect(byHost["lzzyapi.com"].href).toBe("https://lzzyapi.com/api.php/provide/vod/?"+search);
  expect(byHost["bfzyapi.com"].href).toBe("https://bfzyapi.com/api.php/provide/vod/?"+search);
  expect(byHost["www.jszyapi.com"].href).toBe("https://www.jszyapi.com/api.php/provide/vod/?"+search);
  expect(byHost["api.juliang.live"].href).toBe("https://api.juliang.live/api/provide/vod?"+search);
});

it("allows only anchored media CDN families for the new providers",()=>{
  const allowed:Record<(typeof NEW_SOURCES)[number],string[]>={
    lz:["v.lzcdn31.com","hd.lz-cdn18.com","vip.lz-cdn14.com","vip.lzcdn10.com","vip.lzv22.com","v1.cdnlz1.com","v.lzv22.com","v.lzfile26.com","lzcdn33v1.com","lzcdnv8.com","v.lfthirtytwo.com","svip.ryplay17.com","v.lz15uu.com"],
    bf:["s1.bfllvip.com","c1.ddbbffcdn.com","c1.rrcdnbf4.com","v.fengbao8.com","fengbao13.com","v.baofeng9.com","bfeng11.com","p.b8bf.com","p.bvvvvvvv7f.com","p.bvvvvvvvvv1f.com"],
    js:["vv.jisuzyv.com","p.jisuts.com"],
    jl:["jimaoys88.com","jimaoys96.com","vod.guoluche.com","v13.wsyzyts.vip","v15.wsyzyts.vip","mujizybf00.com","mujizybf02.com","play.dyttzyv.com","vod.ffzy-bofang.com","svip17.dibgrt.com","svip20.dibgrt.com","svip.ryiplay20.com","svip.ryplay15.com","cdn7.ryplay7.com","vip.dytt-network.com","vip.dytt-tv.com","super.ffzy-online6.com","vip.ffzy-online1.com","vip.ffzy-play2.com","setup.ffzy-ting.com","svip.dyttplay1.com","vip.dytt-kan.com","v4.wujinwsyts.com","v11.wujinwsyts.com","vod.360zyx.vip","vod1.maowushi.com"],
  };
  const rejected:Record<(typeof NEW_SOURCES)[number],string[]>={
    lz:["lzcdn31.com.evil.com","evil-lzcdn31.com","v.lzcdn31.com.evil.com","cdnlz30.com.cn","lz-cdn14.net","lzzyapi.com","p.lzp261211.com"],
    bf:["s1.bfllvip.com.evil.com","evil-bfllvip.com","c1.rrcdnbf4.com.evil.com","fengbao8.com.evil.com","evil-baofeng9.com","b8bf.com.evil.com","bvvvvvvv7f.com.evil.com","p.bfp261211.com"],
    js:["vv.jisuzyv.com.evil.com","evil-jisuzyv.com","p.jisuts.com.evil.com","evil.p.jisuts.com","img.jisuimage.com"],
    jl:["evil-jimaoys96.com","jimaoys96.com.evil.com","jimaoys9.com","jimaoys100.com","evil.v15.wsyzyts.vip","v15.wsyzyts.vip.evil.com","vod.guoluche.com.evil.com","evil.vod.guoluche.com","p.lzp261211.com","juliang.live","cdn7.ryplay7.com.evil.com","evil-ryplay7.com","ffzy-ting.com.evil.com","evil-ffzy-ting.com","vip.ffzy-online1.com.evil.com","ffzy-online1.com.evil.com","vip.dytt-tv.com.evil.com","dytt-tv.com.evil.com","evil-dytt-tv.com","vip.ffzy-play2.com.evil.com","ffzy-play2.com.evil.com","svip.dyttplay1.com.evil.com","vip.dytt-kan.com.evil.com","vod.360zyx.vip.evil.com","evil-360zyx.vip","vod1.maowushi.com.evil.com","evil-maowushi.com"],
  };
  for(const src of NEW_SOURCES){
    for(const host of allowed[src]){
      const url="https://"+host+"/1.m3u8";
      expect(episodes(src,"正片$"+url)).toEqual([{label:"正片",url}]);
      expect(vodHost(new URL("https://"+host+"/1.ts"))).toBe(true);
    }
    for(const host of rejected[src]){
      expect(episodes(src,"正片$https://"+host+"/1.m3u8")).toEqual([]);
      expect(vodHost(new URL("https://"+host+"/1.ts"))).toBe(false);
    }
    expect(episodes(src,"正片$http://v.lzcdn31.com/1.m3u8")).toEqual([]);
  }
  // A source must not inherit another provider's play hosts.
  expect(episodes("lz","正片$https://play.ly166.com/1.m3u8")).toEqual([]);
  expect(episodes("bf","正片$https://jimaoys96.com/1.m3u8")).toEqual([]);
  // jl lists an extensionless HTML player after its HLS group; keep choosing
  // the playable jimaoys group and never admit the HTML host as media.
  expect(episodes("jl","第1集$https://jimaoys84.com/public/playback/x/smart.m3u8$$$第1集$https://juliang.live/s/x"))
    .toEqual([{label:"第1集",url:"https://jimaoys84.com/public/playback/x/smart.m3u8"}]);
});

it("allows only the new artwork host families over https",()=>{
  for(const host of ["p.lzp261211.com","p.bfp261211.com","img.jisuimage.com","empimage.slcache.com"]){
    const url="https://"+host+"/upload/a.jpg?x=1";
    expect(metadata({vod_pic:url,vod_pic_slide:url},"电影",1)).toMatchObject({pic:url,backdrop:url});
  }
  for(const url of [
    "https://image.tmdb.org/t/p/w500/a.jpg",
    "https://img2.doubanio.com/a.jpg",
    "http://p.lzp261211.com/a.jpg",
    "https://p.lzp261211.com.evil.com/a.jpg",
    "https://evil.com/p.lzp261211.com/a.jpg",
    "https://evil-lzp261211.com/a.jpg",
    "https://p.bfp261211.com/a b.jpg",
    "https://img.jisuimage.com/",
  ])expect(metadata({vod_pic:url},"电影",1).pic).toBe("");
});

it("maps generic category requests to each new source's t and page",async()=>{
  const catalogue={
    "lzzyapi.com":{src:"lz",media:"v.lzcdn31.com"},
    "bfzyapi.com":{src:"bf",media:"s3.bfllvip.com"},
    "www.jszyapi.com":{src:"js",media:"vv.jisuzyv.com"},
    "api.juliang.live":{src:"jl",media:"jimaoys96.com"},
  } as const;
  const fetchMock=vi.fn(async(input:RequestInfo|URL)=>{
    const u=new URL(String(input));
    const site=catalogue[u.hostname as keyof typeof catalogue];
    if(!site)throw Error("unexpected source "+u.hostname);
    const t=Number(u.searchParams.get("t"));
    return Response.json({pagecount:8,list:[{vod_id:t,vod_name:"片"+t,type_name:"动作片",vod_year:"2024",
      vod_play_url:"正片$https://"+site.media+"/"+t+"/index.m3u8"}]});
  });
  vi.stubGlobal("fetch",fetchMock);
  const onlyNew=withDisabled(["iq","ik","md","bd","hn"]);
  const request=async(cat:number,sub:number,page:number)=>{
    fetchMock.mockClear();
    const response=await vodRoutes(new Request(`https://example.com/api/vod?cat=${cat}&sub=${sub}&page=${page}`),onlyNew,"/api/vod");
    const data=await response!.json() as {list:unknown[]};
    expect(data.list.length).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const seen=new Set<string>();
    for(const [input] of fetchMock.mock.calls){
      const u=new URL(String(input));
      const site=catalogue[u.hostname as keyof typeof catalogue];
      expect(site).toBeTruthy();
      expect(seen.has(site.src)).toBe(false);
      seen.add(site.src);
      expect(u.searchParams.get("ac")).toBe("detail");
      expect(u.searchParams.get("t")).toBe(String(providers[site.src].genres[cat][sub]));
      expect(u.searchParams.get("pg")).toBe(String(page));
      expect(u.searchParams.get("wd")).toBeNull();
    }
    expect([...seen].sort()).toEqual(["bf","jl","js","lz"]);
  };
  for(let cat=0;cat<5;cat++)await request(cat,0,cat+2);
  await request(0,1,7);
  await request(4,0,8);
});

it("preserves 18-digit 巨量资源 film ids through search, detail and play rows",async()=>{
  // jl returns numeric vod_id values larger than Number.MAX_SAFE_INTEGER.
  // The provider response must keep the exact digits as a string.
  const raw='{"pagecount":1,"list":[{"vod_id":630909289799614468,"vod_name":"长ID影片","type_name":"动作片","vod_year":"2024","vod_play_url":"正片$https://jimaoys96.com/public/playback/abc/smart.m3u8"}]}';
  const fetchMock=vi.fn(async(input:RequestInfo|URL)=>{
    const u=new URL(String(input));
    if(u.hostname!=="api.juliang.live")throw Error("unexpected source "+u.hostname);
    return new Response(raw,{headers:{"content-type":"application/json"}});
  });
  vi.stubGlobal("fetch",fetchMock);
  const onlyJl=withDisabled(["iq","ik","md","bd","hn","lz","bf","js"]);
  const response=await vodRoutes(new Request("https://example.com/api/vod?q=长ID"),onlyJl,"/api/vod");
  const data=await response!.json() as {list:{id:string;options:{id:string}[]}[]};
  expect(data.list[0].id).toBe("jl-630909289799614468");
  expect(data.list[0].options[0].id).toBe("jl-630909289799614468");
  const row=await vodRow("vod:jl-630909289799614468",onlyJl);
  expect(row.lines_json).toContain("https://jimaoys96.com/public/playback/abc/smart.m3u8");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
