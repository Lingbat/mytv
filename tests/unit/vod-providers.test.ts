import {afterEach,it,expect,vi} from "vitest";
import type {Env} from "../../src/worker/env";
import {episodes, titleKey, vodHost, vodRow, vodRoutes,sourceHealth,metadata} from "../../src/worker/routes/vod";
vi.mock("../../src/worker/lib/session",()=>({requireAuth:async()=>({})}));
const env={DB:{prepare:()=>({all:async()=>({results:[{provider:"ik"}]})})}} as unknown as Env;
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
 const onlyMd={DB:{prepare:()=>({all:async()=>({results:["iq","ik","hn","bd",...(disabled?["md"]:[])].map(provider=>({provider}))})})}} as unknown as Env;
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
