import {it,expect} from "vitest";
import {eligible,parseMedia} from "../../src/worker/lib/ip-media";
import {bodyLooksLikePlaylist} from "../../src/worker/lib/upstream";

it("limits backup connections to bundled IPv4 origins",()=>{
  expect(eligible(new URL("http://38.75.136.137:98/test"))).toBe(true);
  for(const url of ["http://127.0.0.1","http://38.75.136.137:99","http://example.com","http://user@38.75.136.137:98/"])
    expect(eligible(new URL(url))).toBe(false);
});
function stream(...parts:string[]){
  return new ReadableStream<Uint8Array>({start(c){
    for(const p of parts)c.enqueue(new TextEncoder().encode(p));
    c.close();
  }});
}
it("streams split headers, ranges and body",async()=>{
  const res=await parseMedia(stream("HTTP/1.1 206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 0-3/8\r","\n\r\nab","cd"),false);
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe("bytes 0-3/8");
  expect(await res.text()).toBe("abcd");
});
it("rejects unsupported responses and truncated media",async()=>{
  for(const status of ["302 Found","403 Forbidden","200 OK\r\nTransfer-Encoding: chunked"])
    await expect(parseMedia(stream("HTTP/1.0 "+status+"\r\n\r\n"),false)).rejects.toThrow();
  const r=await parseMedia(stream("HTTP/1.0 200 OK\r\nContent-Length: 9\r\n\r\ntiny"),false);
  await expect(r.text()).rejects.toThrow();
});
it("sniffs a playlist without waiting for the other tee branch", async()=>{
  const res=new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode("#EXTM3U"));}}));
  expect(await bodyLooksLikePlaylist(res)).toBe(true);
  await res.body?.cancel();
},1000);
