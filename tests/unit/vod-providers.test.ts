import {afterEach,it,expect,vi} from "vitest";
import type {Env} from "../../src/worker/env";
import {episodes, titleKey, vodHost, vodRow, vodRoutes,sourceHealth,metadata,providers,sources} from "../../src/worker/routes/vod";
vi.mock("../../src/worker/lib/session",()=>({requireAuth:async()=>({})}));
const NEW_SOURCES=["lz"] as const;
const withDisabled=(disabled:string[])=>({DB:{prepare:()=>({all:async()=>({results:disabled.map(provider=>({provider}))})})}}) as unknown as Env;
// These tests cover the five legacy providers; the new source is explicitly
// disabled so its default-enabled behaviour does not add fetch calls.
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

it("declares an explicit base, label and genre map for the new provider",()=>{
  expect(sources).toEqual(["iq","md","bd","hn","ik","lz"]);
  expect(Object.fromEntries(Object.entries(providers).map(([key,p])=>[key,p.base]))).toEqual({
    iq:"https://iqiyizyapi.com/api.php/provide/vod/",
    ik:"https://ikunzyapi.com/api.php/provide/vod/",
    md:"https://www.moduzy.com/api.php/provide/vod/",
    bd:"https://api.apibdzy.com/api.php/provide/vod/",
    hn:"https://www.hongniuzy2.com/api.php/provide/vod/",
    lz:"https://lzzyapi.com/api.php/provide/vod/",
  });
  expect(Object.values(providers).some(p=>"host" in p)).toBe(false);
  expect(providers.lz.label).toBe("量子资源");
  // Subgenre indices follow the UI label order used by the legacy providers,
  // not type_id order; missing labels use 0 and the remaining IDs are appended.
  expect(providers.iq.genres.slice(0,4)).toEqual([[10,11,15,13,12,21],[26,27,28,29,30,31],[34,35,36,37],[1,2,3,5]]);
  expect(providers.lz.genres).toEqual([[6,7,11,9,8,0,10,12],[13,14,15,16,21,22,23,24],[25,26,27,28],[29,30,31,49,32,33,52],[20]]);
  expect([...providers.lz.genres[0]].sort((a,b)=>a-b)).toEqual([0,6,7,8,9,10,11,12]);
  // Adult, commentary, trailer and short-drama categories stay out.
  for(const id of [34,35,36,37,38,39,40,45,46,47,48,50,51])expect(providers.lz.genres.flat()).not.toContain(id);
});

it("loads the new source from its explicit base, normalizes search rows and keeps it enabled by default",async()=>{
  const fetchMock=vi.fn(async(input:RequestInfo|URL)=>{
    const u=new URL(String(input));
    if(u.hostname!=="lzzyapi.com")throw Error("unexpected source "+u.hostname);
    return Response.json({pagecount:5,list:[
      {vod_id:101,vod_name:"量子测试片",type_name:"科幻片",vod_year:"2023",vod_pic:"https://p.lzp261211.com/a.jpg",vod_play_url:"正片$https://v.lzcdn31.com/a/index.m3u8",vod_remarks:"HD"},
      {vod_id:999,vod_name:"不应出现",type_name:"伦理片",vod_year:"2023",vod_pic:"",vod_play_url:"正片$https://v.lzcdn31.com/a/index.m3u8"},
    ]});
  });
  vi.stubGlobal("fetch",fetchMock);
  const onlyNew=withDisabled(["iq","ik","md","bd","hn"]);
  // Only the five legacy providers have a vod_disabled row here: the new
  // source must be active by default.
  const response=await vodRoutes(new Request("https://example.com/api/vod?q="+encodeURIComponent("流浪地球2")+"&page=2"),onlyNew,"/api/vod");
  const data=await response!.json() as {list:{id:string;source:string;pic:string;options:{id:string}[];episodesCount:number}[],partial:boolean,more:boolean};
  expect(data.partial).toBe(false);
  expect(data.more).toBe(true);
  expect(data.list.map(v=>v.id)).toEqual(["lz-101"]);
  const [card]=data.list;
  expect(card.source).toBe("量子资源");
  expect(card.pic).toBe("https://p.lzp261211.com/a.jpg");
  expect(card.options.map(o=>o.id)).toEqual(["lz-101"]);
  expect(card.episodesCount).toBe(1);
  expect(JSON.stringify(data)).not.toContain(".m3u8");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const search=new URLSearchParams({ac:"detail",wd:"流浪地球2",pg:"2"}).toString();
  expect(new URL(String(fetchMock.mock.calls[0][0])).href).toBe("https://lzzyapi.com/api.php/provide/vod/?"+search);
  fetchMock.mockClear();
  const detail=await (await vodRoutes(new Request("https://example.com/api/vod?id=lz-101"),onlyNew,"/api/vod"))!.json() as {id:string;episodes:string[]};
  expect(detail).toMatchObject({id:"lz-101",episodes:["正片"]});
  const detailUrl=new URL(String(fetchMock.mock.calls[0][0]));
  expect(detailUrl.searchParams.get("ac")).toBe("detail");
  expect(detailUrl.searchParams.get("ids")).toBe("101");
});

it("allows only anchored lz media CDN families",()=>{
  const allowed=["v.lzcdn31.com","hd.lz-cdn18.com","vip.lz-cdn14.com","vip.lzcdn10.com","vip.lzv22.com","v1.cdnlz1.com","v.lzv22.com","v.lzfile26.com","lzcdn33v1.com","lzcdnv8.com","v.lfthirtytwo.com","svip.ryplay17.com","v.lz15uu.com"];
  const rejected=["lzcdn31.com.evil.com","evil-lzcdn31.com","v.lzcdn31.com.evil.com","cdnlz30.com.cn","lz-cdn14.net","lzzyapi.com","p.lzp261211.com"];
  for(const host of allowed){
    const url="https://"+host+"/1.m3u8";
    expect(episodes("lz","正片$"+url)).toEqual([{label:"正片",url}]);
    expect(vodHost(new URL("https://"+host+"/1.ts"))).toBe(true);
  }
  for(const host of rejected){
    expect(episodes("lz","正片$https://"+host+"/1.m3u8")).toEqual([]);
    expect(vodHost(new URL("https://"+host+"/1.ts"))).toBe(false);
  }
  // Only https, no custom ports, and no other provider's play hosts.
  expect(episodes("lz","正片$http://v.lzcdn31.com/1.m3u8")).toEqual([]);
  expect(episodes("lz","正片$https://v.lzcdn31.com:65/1.m3u8")).toEqual([]);
  expect(vodHost(new URL("https://v.lzcdn31.com:65/1.ts"))).toBe(false);
  expect(episodes("lz","正片$https://play.ly166.com/1.m3u8")).toEqual([]);
  expect(episodes("md","正片$https://v.lzcdn31.com/1.m3u8")).toEqual([]);
});

it("allows only the new artwork host family over https",()=>{
  for(const host of ["p.lzp261211.com","lzp261211.com"]){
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
    "https://p.lzp261211.com/a b.jpg",
    "https://p.lzp261211.com/",
  ])expect(metadata({vod_pic:url},"电影",1).pic).toBe("");
});

it("maps generic category requests to the new source's t and page",async()=>{
  const fetchMock=vi.fn(async(input:RequestInfo|URL)=>{
    const u=new URL(String(input));
    if(u.hostname!=="lzzyapi.com")throw Error("unexpected source "+u.hostname);
    const t=Number(u.searchParams.get("t"));
    return Response.json({pagecount:8,list:[{vod_id:t,vod_name:"片"+t,type_name:"动作片",vod_year:"2024",
      vod_play_url:"正片$https://v.lzcdn31.com/"+t+"/index.m3u8"}]});
  });
  vi.stubGlobal("fetch",fetchMock);
  const onlyNew=withDisabled(["iq","ik","md","bd","hn"]);
  const request=async(cat:number,sub:number,page:number)=>{
    fetchMock.mockClear();
    const response=await vodRoutes(new Request(`https://example.com/api/vod?cat=${cat}&sub=${sub}&page=${page}`),onlyNew,"/api/vod");
    const data=await response!.json() as {list:unknown[]};
    expect(data.list).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const u=new URL(String(fetchMock.mock.calls[0][0]));
    expect(u.hostname).toBe("lzzyapi.com");
    expect(u.searchParams.get("ac")).toBe("detail");
    expect(u.searchParams.get("t")).toBe(String(providers.lz.genres[cat][sub]));
    expect(u.searchParams.get("pg")).toBe(String(page));
    expect(u.searchParams.get("wd")).toBeNull();
  };
  for(let cat=0;cat<5;cat++)
    for(let sub=0;sub<providers.iq.genres[cat].length;sub++){
      // lz has no 悬疑 category (0); it is skipped when no other source can serve it.
      if(!providers.lz.genres[cat][sub])continue;
      await request(cat,sub,cat+sub+2);
    }
});
