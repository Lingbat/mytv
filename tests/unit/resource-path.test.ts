import {expect,it} from "vitest";
import {childPath,proxyGrant} from "../../src/worker/lib/resource-path";
import {rewriteHlsPlaylist} from "../../src/worker/lib/hls";

it("preserves overlapping HLS paths while rotating encrypted grants",async()=>{
  const reload=async (start:number,t:string)=>(await rewriteHlsPlaylist(
    "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:"+start+"\n#EXTINF:8,\n"+start+".ts?key="+t+"\n#EXTINF:8,\n"+(start+1)+".ts?key="+t,
    "https://example.org/live/index.m3u8",async u=>(await childPath("lease",u))+"?t="+t
  )).split("\n").filter(l=>l.startsWith("/p/")).map(l=>new URL(l,"https://site.example"));
  const a=await reload(41,"old"),b=await reload(42,"new");
  expect(a[1].pathname).toBe(b[0].pathname);
  expect(a[0].pathname).not.toBe(b[0].pathname);
  expect(proxyGrant(b[0].pathname,b[0].href)).toBe("new");
  expect(proxyGrant(b[0].pathname,b[0].href+"&t=old")).toBe("");
  expect(proxyGrant(b[0].pathname,b[0].origin+b[0].pathname)).toBe("");
  expect(proxyGrant("/p/legacy",b[0].href)).toBe("legacy");
});
