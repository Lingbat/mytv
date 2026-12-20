import {describe,it,expect} from "vitest";
// @ts-expect-error Browser module is served directly, outside the Worker TS build.
import {mergeCandidates,todayUpdates,weeklyHot,topRated,shanghaiDay,latestWatched,becauseYouWatched,guessYouLike} from "../../public/assets/vod.js";

type Film = Record<string, any>;
const film=(id:string,extra:Film={}):Film=>({
  id,name:"影片 "+id,year:"2024",type:"电影",area:"",genres:[],actors:[],director:"",
  rating:0,hits:0,hitsWeek:0,updated:0,options:[{id,source:"测试源"}],...extra,
});

describe("候选池合并",()=>{
  it("跨分类合并同名同年同类型的影片，并合并播放源和统计",()=>{
    const a=film("iq-1",{name:"流浪地球",year:"2019",genres:["科幻"],actors:["吴京"],rating:7.9,hits:100,hitsWeek:10,updated:100});
    const b=film("md-2",{name:" 流浪 地球 ",year:"2019",genres:["灾难"],actors:["屈楚萧"],director:"郭帆",rating:8.4,hits:500,hitsWeek:30,updated:200});
    const merged=mergeCandidates([a,b]);
    expect(merged).toHaveLength(1);
    expect(merged[0].options.map((o:Film)=>o.id)).toEqual(["iq-1","md-2"]);
    expect(merged[0]).toMatchObject({id:"iq-1",rating:7.9,hits:500,hitsWeek:30,updated:200,director:"郭帆"});
    expect(merged[0].genres).toEqual(expect.arrayContaining(["科幻","灾难"]));
    expect(merged[0].actors).toEqual(expect.arrayContaining(["吴京","屈楚萧"]));
    // Merging the pool never edits the category data used by the shelves.
    expect(a.options).toHaveLength(1);
    expect(b.options).toHaveLength(1);
  });

  it("不会合并不同年份、不同种类、缺少年份的条目，但共享播放源 id 时会合并",()=>{
    const distinct=[
      film("a1",{name:"同名",year:"2023",type:"电影"}),
      film("a2",{name:"同名",year:"2024",type:"电影"}),
      film("a3",{name:"同名",year:"2024",type:"电视剧"}),
    ];
    expect(mergeCandidates(distinct)).toHaveLength(3);
    expect(mergeCandidates([
      film("iq-7",{name:"无年份",year:"",type:"电影"}),
      film("md-7",{name:"无年份",year:"",type:"电影"}),
    ])).toHaveLength(2);
    const linked=mergeCandidates([
      film("iq-8",{name:"联动",year:"",type:"电影"}),
      film("md-8",{name:"联动",year:"",type:"电影",options:[{id:"iq-8",source:"爱奇资源"},{id:"md-8",source:"魔都资源"}]}),
    ]);
    expect(linked).toHaveLength(1);
    expect(linked[0].options.map((o:Film)=>o.id)).toEqual(["iq-8","md-8"]);
  });

  it("忽略空值、缺片名或缺 id 的条目，空输入返回空数组",()=>{
    expect(mergeCandidates([])).toEqual([]);
    expect(mergeCandidates([null,{id:"x"},{name:"无 id"},film("ok",{name:"有效"})])).toHaveLength(1);
  });
});

describe("今日更新",()=>{
  const now=Date.parse("2026-03-01T16:30:00Z"); // 上海时间 2026-03-02 00:30
  const at=(id:string,iso:string)=>film(id,{updated:Date.parse(iso)/1000});
  it("按 Asia/Shanghai 的今日边界筛选，而不是 UTC 或本机时区",()=>{
    expect(shanghaiDay(now)).toBe("2026-03-02");
    expect(shanghaiDay(Date.parse("2026-03-01T15:59:59Z"))).toBe("2026-03-01");
    expect(shanghaiDay(Date.parse("2026-03-01T16:00:00Z"))).toBe("2026-03-02");
    const dayStart=at("start","2026-03-01T16:00:00Z"); // 上海 00:00:00
    const dayEnd=at("end","2026-03-02T15:59:59Z"); // 上海 23:59:59
    const before=at("before","2026-03-01T15:59:59Z"); // 上海昨天 23:59:59
    const after=at("after","2026-03-02T16:00:00Z"); // 上海明天 00:00:00
    const unknown=film("unknown",{updated:0});
    const rows=todayUpdates([before,dayStart,after,dayEnd,unknown],now);
    expect(rows.map((v:Film)=>v.id)).toEqual(["end","start"]);
  });

  it("按 updated 降序并最多返回 6 条，空输入没有栏目",()=>{
    const rows=Array.from({length:8},(_,i)=>at("item"+i,`2026-03-02T0${i}:00:00Z`)); // 上海 08:00..15:00
    expect(todayUpdates(rows,now).map((v:Film)=>v.id)).toEqual(["item7","item6","item5","item4","item3","item2"]);
    expect(todayUpdates([],now)).toEqual([]);
    expect(todayUpdates([at("old","2026-02-28T08:00:00Z")],now)).toEqual([]);
  });
});

describe("本周热门与高分精选",()=>{
  it("本周热门要求 hitsWeek>0，先按 hitsWeek 再按 hits 降序并限制 6 条",()=>{
    const rows=[
      film("a",{hitsWeek:100,hits:5}),
      film("b",{hitsWeek:200,hits:1}),
      film("c",{hitsWeek:100,hits:50}),
      film("d",{hitsWeek:0,hits:9999}),
      film("e",{hitsWeek:null as any,hits:1}),
    ];
    expect(weeklyHot(rows).map((v:Film)=>v.id)).toEqual(["b","c","a"]);
    expect(weeklyHot(rows,2).map((v:Film)=>v.id)).toEqual(["b","c"]);
    const many=Array.from({length:8},(_,i)=>film("hot"+i,{hitsWeek:i+1}));
    expect(weeklyHot(many).map((v:Film)=>v.id)).toEqual(["hot7","hot6","hot5","hot4","hot3","hot2"]);
    expect(weeklyHot([])).toEqual([]);
  });

  it("高分精选按 rating 再按 hits 排序，8 分整包含在内，最多 6 条",()=>{
    const rows=[
      film("a",{rating:8.0,hits:1}),
      film("b",{rating:9.2,hits:1}),
      film("c",{rating:8.0,hits:10}),
      film("d",{rating:7.9,hits:100}),
      film("e",{rating:0,hits:100}),
      film("f",{rating:undefined,hits:100}),
    ];
    expect(topRated(rows).map((v:Film)=>v.id)).toEqual(["b","c","a","d"]);
    expect(topRated(rows,2).map((v:Film)=>v.id)).toEqual(["b","c"]);
    const many=Array.from({length:8},(_,i)=>film("rated"+i,{rating:8+(i/10),hits:i}));
    expect(topRated(many).map((v:Film)=>v.id)).toEqual(["rated7","rated6","rated5","rated4","rated3","rated2"]);
  });

  it("高分不足 6 条时降级到其余正分影片，没有评分时隐藏",()=>{
    const rows=[film("low",{rating:7.2,hits:1}),film("lower",{rating:6.1,hits:5}),film("none",{rating:0})];
    expect(topRated(rows).map((v:Film)=>v.id)).toEqual(["low","lower"]);
    expect(topRated([film("zero",{rating:0}),film("missing",{rating:undefined})])).toEqual([]);
    expect(topRated([])).toEqual([]);
  });
});

describe("因为你看过",()=>{
  const seed=film("iq-seed",{
    name:"流浪地球",year:"2019",type:"电影",area:"大陆",
    genres:["科幻","冒险"],actors:["吴京","屈楚萧"],director:"郭帆",
  });
  const candidates=[
    film("same-name",{name:" 流浪 地球 ",type:"电视剧",year:"2025",genres:["科幻"]}),
    film("iq-seed",{name:"另一个片名",type:"电影",genres:["科幻"]}),
    film("shared-option",{name:"第三个片名",options:[{id:"iq-seed",source:"爱奇资源"},{id:"shared-option",source:"测试源"}]}),
    film("director",{name:"导演片",type:"纪录片",area:"欧美",genres:["纪录"],actors:["别人"],director:"郭帆"}),
    film("actor",{name:"演员片",type:"纪录片",area:"欧美",genres:["纪录"],actors:["吴京"],director:"别人"}),
    film("type",{name:"类型片",type:"电影",area:"欧美",genres:["喜剧"],actors:["甲"],director:"别人"}),
    film("genre",{name:"题材片",type:"纪录片",area:"欧美",genres:["科幻"],actors:["甲"],director:"别人"}),
    film("area",{name:"地区片",type:"纪录片",area:"大陆",genres:["喜剧"],actors:["甲"],director:"别人"}),
    film("multi",{name:"叠加片",type:"纪录片",area:"欧美",genres:["科幻"],actors:["吴京"],director:"别人"}),
    film("unrelated",{name:"无关片",type:"综艺",area:"日韩",genres:["真人秀"],actors:["乙"],director:"某某"}),
  ];

  it("排除同名、同 id 和共享播放源的影片，只返回正亲和度条目",()=>{
    const rows=becauseYouWatched(candidates,seed);
    const ids=rows.map((v:Film)=>v.id);
    expect(ids).not.toContain("same-name");
    expect(ids).not.toContain("iq-seed");
    expect(ids).not.toContain("shared-option");
    expect(ids).not.toContain("unrelated");
    // 叠加(题材2+演员4)=6 > 导演5 > 演员4 > 类型3 > 题材2 > 地区1
    expect(ids).toEqual(["multi","director","actor","type","genre","area"]);
  });

  it("从最近观看历史中跳过没有片名的记录，最多返回 6 条",()=>{
    const history=[
      {id:"empty",name:"   ",options:[{id:"empty",source:"测试源"}]},
      {id:"recent",name:"最近看过",type:"动画",area:"日本",genres:["奇幻"],actors:["甲"],director:"乙",options:[{id:"recent",source:"测试源"}]},
      {id:"older",name:"更早看过",type:"纪录片",options:[{id:"older",source:"测试源"}]},
    ];
    expect(latestWatched(history)?.id).toBe("recent");
    expect(latestWatched([{id:"x",name:""}])).toBeNull();
    const pool=[
      film("type-only",{name:"动画新片",type:"动画"}),
      film("genre-only",{name:"奇幻新片",type:"纪录片",genres:["奇幻"]}),
      film("actor-only",{name:"演员新片",type:"纪录片",actors:["甲"]}),
      film("director-only",{name:"导演新片",type:"纪录片",director:"乙"}),
      film("area-only",{name:"地区新片",type:"纪录片",area:"日本"}),
      film("all",{name:"相似新片",type:"动画",area:"日本",genres:["奇幻"],actors:["甲"],director:"乙"}),
    ];
    expect(becauseYouWatched(pool,history).map((v:Film)=>v.id)).toEqual(["all","director-only","actor-only","type-only","genre-only","area-only"]);
    const many=Array.from({length:9},(_,i)=>film("many"+i,{name:"候选"+i,type:"动画"}));
    expect(becauseYouWatched(many,history)).toHaveLength(6);
  });

  it("没有历史、片名或匹配时返回空数组",()=>{
    expect(becauseYouWatched([],seed)).toEqual([]);
    expect(becauseYouWatched(candidates,null)).toEqual([]);
    expect(becauseYouWatched(candidates,[])).toEqual([]);
    expect(becauseYouWatched(candidates,{id:"blank",name:"  "})).toEqual([]);
    expect(becauseYouWatched([film("other",{name:"无关",type:"综艺",genres:["真人秀"],area:"日韩"})],seed)).toEqual([]);
  });
});

describe("猜你喜欢",()=>{
  const prior=[
    {id:"watched",name:"看过的片",type:"电视剧",area:"大陆",genres:["悬疑"],actors:["甲"],options:[{id:"watched",source:"测试源"}]},
    {id:"favorite",name:"收藏的片",type:"动画",area:"日本",genres:["奇幻"],actors:["乙"],options:[{id:"favorite",source:"测试源"}]},
  ];
  const candidates=[
    film("watched",{name:"完全不同的名字",type:"电视剧",area:"大陆",genres:["悬疑"],actors:["甲"]}),
    film("same-name",{name:" 看过 的片",type:"电视剧",area:"大陆",genres:["悬疑"],actors:["甲"]}),
    film("shared-option",{name:"另一个片名",options:[{id:"favorite",source:"测试源"},{id:"shared-option",source:"测试源"}]}),
    film("all",{name:"全匹配",type:"电视剧",area:"大陆",genres:["悬疑"],actors:["甲"]}),
    film("actor",{name:"演员匹配",type:"电影",area:"欧美",genres:["喜剧"],actors:["甲"]}),
    film("genre",{name:"题材匹配",type:"电影",area:"欧美",genres:["悬疑"],actors:["丙"]}),
    film("type",{name:"类型匹配",type:"电视剧",area:"欧美",genres:["喜剧"],actors:["丙"]}),
    film("area",{name:"地区匹配",type:"电影",area:"大陆",genres:["喜剧"],actors:["丙"]}),
    film("none",{name:"无关片",type:"综艺",area:"日韩",genres:["真人秀"],actors:["丁"]}),
  ];

  it("保留观看+收藏的类型/地区/题材/演员亲和度，并排除已看、收藏和同名条目",()=>{
    const ids=guessYouLike(candidates,prior).map((v:Film)=>v.id);
    expect(ids).not.toContain("watched");
    expect(ids).not.toContain("same-name");
    expect(ids).not.toContain("shared-option");
    expect(ids).not.toContain("none");
    // 全匹配 10 > 类型 4 > 题材 3 > 演员 2 > 地区 1
    expect(ids).toEqual(["all","type","genre","actor","area"]);
  });

  it("多部历史/收藏按最近程度衰减，次数可配置且默认最多 6 条",()=>{
    const decay=[
      {id:"first",name:"第一部",type:"电影",options:[{id:"first",source:"测试源"}]},
      {id:"second",name:"第二部",type:"纪录片",options:[{id:"second",source:"测试源"}]},
    ];
    const pool=[
      film("from-first",{name:"像第一部",type:"电影"}),
      film("from-second",{name:"像第二部",type:"纪录片"}),
    ];
    expect(guessYouLike(pool,decay).map((v:Film)=>v.id)).toEqual(["from-first","from-second"]);
    expect(guessYouLike(pool,decay,1).map((v:Film)=>v.id)).toEqual(["from-first"]);
    const many=Array.from({length:9},(_,i)=>film("many"+i,{name:"候选"+i,type:"电视剧"}));
    expect(guessYouLike(many,prior)).toHaveLength(6);
    expect(guessYouLike(many,prior,Infinity)).toHaveLength(9);
    const repeated=[film("dup-a",{name:"重复片",type:"电视剧"}),film("dup-b",{name:"重复 片",type:"电视剧"})];
    expect(guessYouLike(repeated,prior).map((v:Film)=>v.id)).toEqual(["dup-a"]);
  });

  it("空输入或没有亲和度时返回空数组",()=>{
    expect(guessYouLike([],prior)).toEqual([]);
    expect(guessYouLike(candidates,[])).toEqual([]);
    expect(guessYouLike(candidates,null)).toEqual([]);
    expect(guessYouLike([film("other",{name:"无关",type:"综艺",area:"日韩",genres:["真人秀"],actors:["丁"]})],prior)).toEqual([]);
  });
});
