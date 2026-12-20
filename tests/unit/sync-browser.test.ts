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
