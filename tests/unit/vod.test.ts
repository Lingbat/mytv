import {it,expect} from "vitest";
import {episodes,tsOffset,vodHost} from "../../src/worker/routes/vod";
it("accepts ordered HLS episodes from configured hosts only",()=>{
 const a="https://play.ly166.com:65/video/1.m3u8";
 expect(episodes("iq","链接$https://invalid.org/$$$第一集$"+a+"#第二集$"+a+"?v=2").map(x=>x.label)).toEqual(["第一集","第二集"]);
 expect(episodes("ik","电影$"+a)).toEqual([]);
 for(const url of ["http://play.ly166.com/x","https://localhost","https://ly166.com.example.com","https://user@ly166.com","https://ly166.com:9999"])expect(vodHost(new URL(url))).toBe(false);
});
it("detects TS synchronization after a JPEG header",()=>{
 const b=new Uint8Array(650);b.set([255,216]);b[75]=b[263]=71;
 expect(tsOffset(b)).toBe(0);b[451]=71;expect(tsOffset(b)).toBe(75);
});
