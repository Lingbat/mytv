import { describe, expect, it } from "vitest";
import { chinaDay, guideName, parseGuide } from "../../src/worker/routes/epg";

describe("programme guide",()=>{
  it("maps CCTV names, including the sports supplement",()=>{
    expect(guideName("CCTV-1 综合")).toBe("CCTV1");
    expect(guideName("CCTV-5＋")).toBe("CCTV5+");
    expect(guideName("湖南卫视")).toBe("湖南卫视");
    expect(guideName("CCTV-4K")).toBe("CCTV-4K");
  });
  it("uses UTC+8 even before UTC midnight",()=>{
    const date="2026-12-20";
    const midnight=Date.parse("2026-12-19T16:00:00Z");
    expect(chinaDay(midnight)).toBe(date);
    expect(chinaDay(midnight-1)).toBe("2026-12-19");
    expect(parseGuide([
      {title:"精彩节目",start:"00:00",end:"01:00"},
      {title:"无效",start:"01:00",end:"00:01"},
      {title:"晚间",start:"23:00",end:"23:59"},
      {title:"午间",start:"12:00",end:"13:00"},
    ],date)).toEqual([
      {title:"午间",start:midnight+43200000,end:midnight+46800000},
      {title:"晚间",start:midnight+82800000,end:midnight+86400000},
    ]);
  });
  it("accepts only official archive links and matching dates",()=>{
    const item={title:"今日说法",startTime:1797612050,endTime:1797613850,columnBackvideourl:"https://tv.cctv.com/lm/jrsf/videoset/"};
    expect(parseGuide([item],"2026-12-19",true)[0].archive).toBe(item.columnBackvideourl);
    expect(parseGuide([item],"2026-12-20",true)).toEqual([]);
    expect(parseGuide([{...item,columnBackvideourl:"https://example.org/lm/jrsf/videoset/"}],"2026-12-19",true)[0].archive).toBeUndefined();
  });
});
