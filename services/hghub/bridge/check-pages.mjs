// Run after building this repository's Pages output. No network traffic.
import assert from "node:assert/strict";
import pages from "../../../dist/pages/_worker.js";
import bridge from "./worker.mjs";
const key = "offline".repeat(7);
const DB = { prepare(sql) {
  assert.match(sql, /FROM sessions/);
  return {bind(){return this}, async first(){
    return {user_id:"qa",csrf_token:"fixture",disabled:0,expires_at:Date.now()+60000};
  }};
}};
let calls=0;
const HGHUB_VPC = {async fetch(url, init) {
  calls++;
  assert.equal(String(url),"http://localhost:17896/v1/providers");
  const h = new Headers(init.headers);
  assert.equal(h.get("authorization"),"Bearer "+key);
  assert.equal(h.get("x-mytv-user"),"qa");
  assert.equal(h.get("cookie"),null);
  return Response.json({providers:[{id:"qa",name:"QA",version:"1.0.0"}]});
}};
const HGHUB_BRIDGE = {fetch(url, init) {
  assert.equal(new Headers(init.headers).has("authorization"),false);
  return bridge.fetch(new Request(url,init),{HGHUB_TOKEN:key,HGHUB_VPC});
}};
const req=new Request("https://mytv.invalid/api/hghub/providers",{method:"POST",body:"{}",headers:{cookie:"mytv_session=test","x-csrf-token":"fixture","content-type":"application/json",origin:"https://mytv.invalid","x-mytv-user":"fake"}});
const res=await pages.fetch(req,{DB,HGHUB_BRIDGE});
assert.equal(res.status,200);
assert.equal((await res.json()).providers[0].id,"qa");
assert.equal(calls,1);
console.log("PASS Pages → bridge → mock VPC");

// Use the real Pages grant checks and bridge, with only D1 and the VPC stubbed.
let activeGrant = null;
let revokeInFlight = false;
const bindings = [];
const privateDB = { prepare(sql) {
  if (/FROM sessions/.test(sql)) return DB.prepare(sql);
  assert.match(sql, /privacy_grants/);
  return {
    bind(){return this},
    async first(){return activeGrant && {grant_id:activeGrant,pin_version:1,expires_at:Date.now()+50000,idle_minutes:15}},
    async run(){return {meta:{changes:activeGrant ? 1 : 0}}},
  };
}};
const privateEnv = {
  DB:privateDB, SIGNING_SECRET:key,
  HGHUB_BRIDGE:{fetch(url,init){
    return bridge.fetch(new Request(url,init),{HGHUB_TOKEN:key,HGHUB_VPC:{async fetch(_,options){
      const binding = new Headers(options.headers).get("x-mytv-private-binding");
      assert.match(binding,/^[a-zA-Z0-9_-]{43}$/);
      assert.notEqual(binding,activeGrant);
      bindings.push(binding);
      if(revokeInFlight) activeGrant=null;
      return Response.json({providers:[{id:"private",name:"Private fixture",version:"1.0.0"}]});
    }}});
  }},
};
const lookup = () => pages.fetch(new Request(req.url,{method:"POST",headers:req.headers,body:JSON.stringify({space:"private"})}),privateEnv);
assert.equal((await lookup()).status,403);
assert.equal(bindings.length,0);
activeGrant="a".repeat(43);
const granted = await lookup();
assert.equal(granted.status,200);
assert.equal(granted.headers.get("cache-control"),"no-store");
assert.equal((await granted.json()).providers[0].id,"private");
revokeInFlight=true;
const revoked = await lookup();
assert.equal(revoked.status,403);
assert.ok(!(await revoked.text()).includes("Private fixture"));
assert.equal((await lookup()).status,403);
assert.equal(bindings.length,2);
activeGrant="b".repeat(43);
revokeInFlight=false;
assert.equal((await lookup()).status,200);
assert.notEqual(bindings[0],bindings[2]);
console.log("PASS private grant lock, in-flight revoke and re-unlock");
