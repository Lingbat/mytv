import {expect,it,vi} from 'vitest';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const {probeBackup}=await import(pathToFileURL(resolve('public/assets/vod-recovery.js')).href);
const film={id:'iq-1',sourceId:'iq',name:'样片',year:'2026',type:'电影',episodes:['正片']};
function setup(){
  return {film,episode:0,candidates:['iq-2','yt-2','yt-3','xa-4','xb-5'].map(id=>({id})),
    time:2,duration:4,leaseId:'fixture',signal:new AbortController().signal,
    tried:new Set(),notify:vi.fn(),fetchImpl:vi.fn(),baseUrl:'https://example.org/vod'};
}
it.each([401,402,403,407,429])('stops on grant denial %i',async status=>{
  const args=setup();
  const api=vi.fn().mockResolvedValueOnce({...film,id:'yt-2',sourceId:'yt'}).mockRejectedValueOnce({status});
  expect(await probeBackup({...args,api})).toBeNull();
  expect(api).toHaveBeenCalledTimes(2);
  expect(api.mock.calls[1][1].body.leaseId).toBe('fixture');
  expect(args.fetchImpl).not.toHaveBeenCalled();
});
it('bounds distinct probes and rejects unmatched episodes',async()=>{
  const api=vi.fn().mockResolvedValue({...film,id:'yt-2',sourceId:'yt',episodes:['预告']});
  expect(await probeBackup({...setup(),api})).toBeNull();
  expect(api.mock.calls.map(c=>c[0])).toEqual(['/api/v1/sources/yt/detail?id=yt-2','/api/v1/sources/xa/detail?id=xa-4']);
});
it('cancels before grant even if detail ignores abort',async()=>{
  const controller=new AbortController();
  const api=vi.fn(async()=>{controller.abort();return {...film,id:'yt-2',sourceId:'yt'}});
  expect(await probeBackup({...setup(),signal:controller.signal,api})).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});
it('distinguishes unknown, failed, slow and fast observations',async()=>{
  const {sourceHealth,bufferSeconds}=await import(pathToFileURL(resolve('public/assets/vod-recovery.js')).href);
  expect(sourceHealth(undefined)).toBeNull();
  expect(sourceHealth({failed:Date.now()})).toBe(0);
  expect(sourceHealth({failed:Date.now()-190000,latency:123})).toBeNull();
  expect(bufferSeconds(sourceHealth({latency:1000}))).toBe(18);
  expect(bufferSeconds(sourceHealth({latency:8000}))).toBe(36);
  expect(bufferSeconds(null)).toBe(24);
  expect(bufferSeconds(0,{saveData:true})).toBe(12);
});
