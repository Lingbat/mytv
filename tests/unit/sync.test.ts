import { afterEach, beforeEach, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { syncRoutes } from "../../src/worker/routes/sync";
import { sha256Hex } from "../../src/worker/lib/crypto";
import type { Env } from "../../src/worker/env";

let db: DatabaseSync;
const env = {DB: {
  prepare: (sql:string) => ({
    bind: (...args:string[]) => ({
      first: () => db.prepare(sql).get(...args),
      all: () => ({results:db.prepare(sql).all(...args)}),
      run: () => ({meta:db.prepare(sql).run(...args)}),
    })
  }),
  batch: (queries: {run:()=>unknown}[]) => queries.map(q=>q.run()),
}} as unknown as Env;

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of ["0001_init","0002_sync","0002_sync"]) {
    db.exec(readFileSync("migrations/"+file+".sql","utf8"));
  }
  for (const id of ["a","b"]) {
    db.prepare("INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES(?,?,?,0,0)").run(id,id,"test");
    db.prepare("INSERT INTO sessions(token_hash,user_id,csrf_token,created_at,expires_at) VALUES(?,?,?,0,?)")
      .run(await sha256Hex(id),id,"csrf",Date.now()+60000);
  }
});
afterEach(()=>db.close());

async function request(uid:string,body?:unknown,session=uid,csrf="csrf",after=0) {
  const req = new Request("https://test/api/sync?uid="+uid+"&after="+after,{
    method:body?"POST":"GET",headers:{cookie:"mytv_session="+session,"x-csrf-token":csrf},
    body:JSON.stringify(body)
  });
  const result = await syncRoutes(req,env,"/api/sync");
  return result?.json() as Promise<{rows:{rev:number;value:unknown}[];accepted:boolean[]}>;
}
const change = (n:number, value:unknown, legacy=false) => ({
  kind:"vodFav", id:"a:1", stamp:(legacy?"0":"1")+String(n).padStart(13,"0")+":"+"a".repeat(32),value
});
const item = {id:"a:1",name:"示例"};
it("guards reads and mutations against stale account identity and invalid CSRF", async ()=>{
  await expect(request("a",undefined,"missing")).rejects.toMatchObject({status:401});
  await expect(request("a",undefined,"b")).rejects.toMatchObject({status:409});
  await expect(request("a",[change(1,item)],"b")).rejects.toMatchObject({status:409});
  await expect(request("a",[change(1,item)],"a","bad")).rejects.toMatchObject({status:403});
  await request("a",[change(1,item)]);
  expect((await request("b")).rows).toEqual([]);
  expect((await request("a")).rows[0].value).toEqual(item);
});
it("moves edits forward in the change feed, rejects stale replays and prevents legacy resurrection", async ()=>{
  await request("a",[change(1,item,true)]);
  const {rev} = (await request("a")).rows[0];
  const rs = await request("a",[change(2,null),change(1,item),change(3,item,true)]);
  expect(rs.accepted).toEqual([true,false,false]);
  const changes = (await request("a",undefined,"a","csrf",rev)).rows;
  expect(changes).toHaveLength(1);
  expect(changes[0].value).toBeNull();
  expect(changes[0].rev).toBeGreaterThan(rev);
  await request("a",[change(4,item)]);
  expect((await request("a")).rows[0].value).toEqual(item);
  db.exec("DELETE FROM users WHERE id='a'");
  expect(db.prepare("SELECT * FROM account_items").all()).toEqual([]);
});
it("rejects invalid or oversized batches before any data is written", async ()=>{
  for (const body of [[change(1,item),change(2,{id:"other"})],[change(1,{...item,name:"字".repeat(3000)})],
    Array(41).fill(change(1,null)),[change(Date.now()+600000,item)]]) {
    await expect(request("a",body)).rejects.toMatchObject({status:400});
  }
  expect((await request("a")).rows).toEqual([]);
});
it("allows HPP-only unified favourites while rejecting mixed records that reference a restricted VOD source", async () => {
  const stampFor = (n:number) => "1" + String(n).padStart(13, "0") + ":" + "b".repeat(32);
  const hpp = {
    id: "src:hpp:install-1:m1",
    schema: 2,
    workId: "src:hpp:install-1:m1",
    name: "普通插件影片",
    sources: [{ sourceType: "hpp", sourceId: "install-1", itemId: "m1" }],
  };
  const mixed = {
    id: "src:vod:xa:xa-1",
    schema: 2,
    workId: "src:vod:xa:xa-1",
    name: "混合来源影片",
    sources: [{ sourceType: "vod", sourceId: "xa", playId: "xa-1", sourceName: "需隔离来源" }],
  };
  const canonicalOnly = {
    id: "src:vod:xa:xa-2",
    schema: 2,
    workId: "src:vod:xa:xa-2",
    name: "只含规范键的受限影片",
  };
  const accepted = await request("a", [{ kind: "vodFav", id: hpp.id, stamp: stampFor(1), value: hpp }]);
  expect(accepted.accepted).toEqual([true]);
  await expect(
    request("a", [{ kind: "vodFav", id: mixed.id, stamp: stampFor(2), value: mixed }]),
  ).rejects.toMatchObject({ status: 403, code: "private_sync_forbidden" });
  await expect(
    request("a", [{ kind: "vodFav", id: canonicalOnly.id, stamp: stampFor(3), value: canonicalOnly }]),
  ).rejects.toMatchObject({ status: 403, code: "private_sync_forbidden" });
  const rows = (await request("a")).rows.map((row) => row.value);
  expect(rows).toEqual([hpp]);
  expect(db.prepare("SELECT item_id FROM account_items").all()).toEqual([{ item_id: hpp.id }]);
});
