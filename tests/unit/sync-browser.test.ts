import {beforeEach, afterEach, expect, it, vi} from "vitest";
// @ts-expect-error Browser module is served directly, outside the Worker TS build.
import {openSync} from "../../public/assets/sync.js";

beforeEach(()=>{
  const values = new Map<string,string>();
  vi.stubGlobal("window",new EventTarget());
  vi.stubGlobal("document",new EventTarget());
  vi.stubGlobal("localStorage",{
    setItem: (k:string,v:string)=>values.set(k,v),
    getItem: (k:string)=>values.get(k)??null,
    removeItem: (k:string)=>values.delete(k),
    get length(){ return values.size; },
    key: (i:number)=>[...values.keys()][i],
  });
});
afterEach(()=>vi.unstubAllGlobals());

it("keeps pending mutations offline, replays under the same account and isolates other users",async()=>{
  let offline = true;
  const batches:unknown[][] = [];
  const api = async (path:string,options:{body?:unknown[]})=>{
    if(offline) throw new Error("offline");
    const uid = new URL(path,"https://test").searchParams.get("uid");
    if(options.body) {
      batches.push(options.body);
      return {uid,accepted:options.body.map(()=>true)};
    }
    return {uid,rows:[]};
  };
  const a = await openSync(api,"a");
  const item = {id:"one",groups:["favorites"]};
  a.put("liveFav",item);
  item.groups.pop();
  a.remove("liveFav","two");
  await a.flush();
  a.close();
  offline = false;
  const b = await openSync(api,"b");
  expect(b.list("liveFav")).toEqual([]);
  b.close();
  expect(batches).toHaveLength(0);
  const back = await openSync(api,"a");
  expect(back.list("liveFav")).toEqual([{id:"one",groups:["favorites"]}]);
  expect(back.importLegacy("liveFav",{id:"two"})).toBe(false);
  await back.flush();
  expect(batches).toHaveLength(1);
  expect(batches[0]).toContainEqual(expect.objectContaining({id:"two",value:null}));
  back.close();
});

it("does not acknowledge a newer edit while an earlier upload is pending",async()=>{
  const gate = gatePromise();
  const sent:number[]=[];
  const api = async (_path:string,{body}:{body?:{value:{time:number}}[]})=>{
    if(!body) return {uid:"a",rows:[]};
    sent.push(body[0].value.time);
    await gate.promise;
    return {uid:"a",accepted:[true]};
  };
  const account = await openSync(api,"a");
  account.put("vodHistory",{id:"item",time:5});
  const first = account.flush();
  account.put("vodHistory",{id:"item",time:35});
  gate.resolve();
  await first;
  expect(sent).toEqual([5,35]);
  account.close();
});

it("reports a changed account once, ignoring responses after close",async()=>{
  const onChange = vi.fn();
  const mismatch = async ()=>{ throw {status:409}; };
  const a = await openSync(mismatch,"a",onChange);
  await a.refresh();
  a.close();
  expect(onChange).toHaveBeenCalledTimes(1);
  const gate = gatePromise();
  let slow = false;
  const b = await openSync(async ()=>{
    if (slow){await gate.promise;throw {status:401};}
    return {uid:"b",rows:[]};
  },"b",onChange);
  slow = true;
  const request = b.refresh();
  b.close();
  gate.resolve();
  await request;
  expect(onChange).toHaveBeenCalledTimes(1);
});

function gatePromise(){
  let resolve!:()=>void;
  const promise = new Promise<void>(r=>{resolve=r});
  return {resolve,promise};
}

function stamp(n:number){
  return "1"+String(n).padStart(13,"0")+":"+"a".repeat(32);
}

it("clears old VOD cache and re-pulls from zero when the server policy changes", async()=>{
  const requests:string[]=[];
  let phase=1;
  const api=async (path:string,options:{body?:unknown[]}={})=>{
    if(options.body)return {uid:"a",accepted:options.body.map(()=>true)};
    requests.push(path);
    if(phase===1){
      return {uid:"a",more:false,policy:"p1",cursor:2,rows:[
        {rev:1,kind:"vodFav",id:"xe-1",stamp:stamp(1),value:{id:"xe-1",name:"旧受限收藏"}},
        {rev:2,kind:"liveFav",id:"live-1",stamp:stamp(2),value:{id:"live-1",groups:[""]}},
      ]};
    }
    if(new URL(path,"https://test").searchParams.get("after")==="0"){
      return {uid:"a",more:false,policy:"p2",cursor:3,rows:[
        {rev:3,kind:"vodFav",id:"iq-1",stamp:stamp(3),value:{id:"iq-1",name:"普通收藏"}},
      ]};
    }
    return {uid:"a",rows:[],more:false,reset:true,policy:"p2",cursor:2};
  };
  const client=await openSync(api,"a");
  expect(client.list("vodFav").map((v:{id:string})=>v.id)).toEqual(["xe-1"]);
  expect(client.list("liveFav").map((v:{id:string})=>v.id)).toEqual(["live-1"]);

  phase=2;
  await client.refresh();
  expect(requests.some(path=>path.includes("after=0"))).toBe(true);
  expect(requests.at(-1)).toContain("after=0");
  expect(client.list("vodFav").map((v:{id:string})=>v.id)).toEqual(["iq-1"]);
  expect(client.list("liveFav").map((v:{id:string})=>v.id)).toEqual(["live-1"]);
  expect(localStorage.getItem("mytv.sync.v1.a/vodFav/xe-1")).toBeNull();
  expect(localStorage.getItem("mytv.sync.v1.a/liveFav/live-1")).not.toBeNull();
  client.close();
});

it("removes permanently rejected dirty rows and keeps later sync flowing", async()=>{
  const posts:Array<Array<{id:string;value:unknown}>>=[];
  const api=async (path:string,options:{body?:Array<{id:string;value:unknown}>}={})=>{
    if(options.body){
      posts.push(options.body);
      if(options.body.some(entry=>entry.id==="xa-1")){
        throw Object.assign(new Error("同步内容包含不可用的点播来源"),{status:403,code:"private_sync_forbidden"});
      }
      return {uid:"a",accepted:options.body.map(()=>true)};
    }
    return {uid:"a",rows:[],more:false,policy:"p1",cursor:0};
  };
  const client=await openSync(api,"a");
  expect(client.put("vodFav",{id:"xa-1",name:"受限收藏"})).toBe(true);
  expect(client.put("vodFav",{id:"iq-1",name:"普通收藏"})).toBe(true);
  await client.flush();
  // The first batch is rejected as a whole; the client isolates each item,
  // drops only the permanently rejected row and keeps the valid one.
  expect(posts.length).toBeGreaterThanOrEqual(2);
  expect(client.list("vodFav").map((v:{id:string})=>v.id)).toEqual(["iq-1"]);
  expect(localStorage.getItem("mytv.sync.v1.a/vodFav/xa-1")).toBeNull();
  expect(localStorage.getItem("mytv.sync.v1.a/vodFav/iq-1")).not.toBeNull();

  // Subsequent ordinary writes are not blocked by the discarded poison.
  expect(client.put("vodFav",{id:"iq-2",name:"普通收藏二"})).toBe(true);
  await client.flush();
  expect(client.list("vodFav").map((v:{id:string})=>v.id).sort()).toEqual(["iq-1","iq-2"]);
  expect(localStorage.getItem("mytv.sync.v1.a/vodFav/iq-2")).not.toBeNull();
  client.close();
});

it("preserves HPP-only library records across a VOD policy reset while revoking legacy VOD cache", async () => {
  const prefix = "mytv.sync.v1.a/";
  const policyKey = "mytv.sync.policy.v1.a";
  const hppId = "src:hpp:install-1:m1";
  const hppValue = {
    id: hppId,
    schema: 2,
    workId: hppId,
    name: "插件收藏",
    sources: [{ sourceType: "hpp", sourceId: "install-1", itemId: "m1" }],
  };
  localStorage.setItem(policyKey, "p1");
  localStorage.setItem(prefix + "vodFav/" + hppId, JSON.stringify({
    kind: "vodFav", id: hppId, stamp: stamp(1), value: hppValue,
  }));
  localStorage.setItem(prefix + "vodFav/iq-1", JSON.stringify({
    kind: "vodFav",
    id: "iq-1",
    stamp: stamp(2),
    value: { id: "iq-1", name: "旧普通收藏", options: [{ id: "iq-1", source: "普通源", sourceId: "iq" }] },
  }));
  let first = true;
  const api = async (path: string, options: { body?: unknown[] } = {}) => {
    if (options.body) return { uid: "a", accepted: options.body.map(() => true) };
    if (first) {
      first = false;
      return { uid: "a", rows: [], more: false, reset: true, policy: "p2", cursor: 2 };
    }
    return { uid: "a", rows: [], more: false, policy: "p2", cursor: 2 };
  };
  const client = await openSync(api, "a");
  expect(client.list("vodFav").map((row: { id: string }) => row.id)).toEqual([hppId]);
  expect(localStorage.getItem(prefix + "vodFav/" + hppId)).not.toBeNull();
  expect(localStorage.getItem(prefix + "vodFav/iq-1")).toBeNull();
  client.close();
});
