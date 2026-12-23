import {it,expect} from 'vitest';
import {inspectHppCompatibility} from '../../src/worker/lib/hpp-compatibility';
it('区分静态准入、运行限制及分级，不回显源码和敏感值',()=>{
  const src=`export const meta={id:'original',name:'原名',version:'1.0.0',protocol:1,mature:false};
    function mapText(value){return value;}
    export default function(hg){return {x(){ return hg.storage.get("PRIVATE_VALUE")},headers:{Referer:'https://example.com/?token=PRIVATE'}};}`;
  const check=inspectHppCompatibility(src);
  expect(check.admitted).toBe(true);
  expect(check.warnings).toHaveLength(2);
  expect(JSON.stringify(check)).not.toContain('PRIVATE');
  for(const text of [src.replace('mature:false','mature:true'),src.replace('mature:false',''),src+'\nexecute();']){
    expect(inspectHppCompatibility(text).admitted).toBe(false);
  }
});

it("只允许缺失分级且其余静态字段有效的样本进入待审核",()=>{
  const source="export const meta={id:'item',name:'名称',version:'1.0.0',protocol:1};export default hg=>({});";
  expect(inspectHppCompatibility(source)).toMatchObject({admitted:false,reviewRequired:true,meta:{id:'item'}});
  for(const value of ["true","null","'false'","1"]){
    const check=inspectHppCompatibility(source.replace("protocol:1","protocol:1,mature:"+value));
    expect(check.admitted).toBe(false);
    expect(check.reviewRequired).not.toBe(true);
  }
});

it('按模块、分级、宿主依赖、网络限制和实际播放分开输出可读诊断与建议',()=>{
  const src=`export const meta={id:'demo.diagnose',name:'诊断示例',version:'1.0.0',protocol:1,mature:false};
    export default function(hg){
      return {
        fetch(){return hg.http.fetch('https://example.com/api')},
        temp(){return hg.storage.get('PRIVATE_STORAGE_VALUE')},
        headers:{Referer:'https://example.com/?token=PRIVATE_TOKEN_VALUE'}
      };
    }`;
  const check=inspectHppCompatibility(src);
  expect(check.admitted).toBe(true);
  expect(check.diagnostics.map(item=>item.stage)).toEqual(['module','rating','host','network','playback']);
  const byStage=Object.fromEntries(check.diagnostics.map(item=>[item.stage,item]));
  expect(byStage.module).toMatchObject({label:'模块',status:'passed'});
  expect(byStage.rating).toMatchObject({label:'分级',status:'passed'});
  expect(byStage.host).toMatchObject({label:'宿主依赖',status:'attention'});
  expect(byStage.host.summary).toContain('hg.storage');
  expect(byStage.host.suggestion).toContain('不作持久会话');
  expect(byStage.network).toMatchObject({label:'网络限制',status:'attention'});
  expect(byStage.network.summary).toContain('Referer');
  expect(byStage.network.suggestion).toContain('扩大网络授权');
  expect(byStage.playback).toMatchObject({label:'实际播放（未验证）',status:'unverified'});
  expect(byStage.playback.summary).toContain('未访问真实上游');
  for(const item of check.diagnostics){
    expect(item.summary).not.toBe('');
    expect(item.suggestion).not.toBe('');
  }
  expect(JSON.stringify(check)).not.toContain('PRIVATE_');
});

it('模块与分级分别判定，并保留旧 API 的准入、原因、警告和 meta 形态',()=>{
  const source="export const meta={id:'item',name:'名称',version:'1.0.0',protocol:1,mature:false};export default hg=>({});";
  const byStage=(check:ReturnType<typeof inspectHppCompatibility>,stage:string)=>check.diagnostics.find(item=>item.stage===stage)!;

  const pending=inspectHppCompatibility(source.replace(',mature:false',''));
  expect(pending).toMatchObject({admitted:false,reviewRequired:true,meta:{id:'item'}});
  expect(byStage(pending,'module').status).toBe('passed');
  expect(byStage(pending,'rating').status).toBe('attention');
  expect(byStage(pending,'playback').status).toBe('unverified');

  const adult=inspectHppCompatibility(source.replace('mature:false','mature:true'));
  expect(adult).toMatchObject({admitted:false,reason:'源码声明成人内容，仅可隔离保存，不可启用。'});
  expect(byStage(adult,'module').status).toBe('passed');
  expect(byStage(adult,'rating').status).toBe('blocked');

  const invalidMature=inspectHppCompatibility(source.replace('mature:false','mature:"false"'));
  expect(invalidMature.admitted).toBe(false);
  expect(byStage(invalidMature,'module').status).toBe('passed');
  expect(byStage(invalidMature,'rating').status).toBe('blocked');

  const brokenModule=inspectHppCompatibility('const topLevel=build();'+source);
  expect(brokenModule.admitted).toBe(false);
  expect(brokenModule.reviewRequired).not.toBe(true);
  expect(byStage(brokenModule,'module').status).toBe('blocked');
  expect(byStage(brokenModule,'module').suggestion).toContain('默认工厂');
  expect(byStage(brokenModule,'rating').status).toBe('passed');
  expect(byStage(brokenModule,'rating').summary).toContain('模块阶段未通过');
});

it('识别缺失宿主能力、受限请求头、默认头与明文 HTTP，并只给出不扩大授权的修复建议',()=>{
  const src=`export const meta={id:'demo.net',name:'网络诊断',version:'1.0.0',protocol:1,mature:false,allowInsecureHttp:true,defaultHeaders:{'User-Agent':'PRIVATE_AGENT_VALUE'}};
    export default function(hg){
      return {
        crypto(){return hg.crypto.digest('SHA-256',new Uint8Array())},
        cookie(){return hg.cookies.set('sid','PRIVATE_COOKIE_VALUE')},
        request(){return hg.http.fetch({url:'http://private.example.test/secret?token=PRIVATE_URL_VALUE',method:'GET',headers:{'User-Agent':'PRIVATE_AGENT_VALUE',Range:'bytes=0-1'}})},
        parsed: hg.html.parse,
        settings: hg.settings.get('region')
      };
    }`;
  const check=inspectHppCompatibility(src);
  const byStage=Object.fromEntries(check.diagnostics.map(item=>[item.stage,item]));
  expect(check.admitted).toBe(true);
  expect(byStage.module.status).toBe('passed');
  expect(byStage.rating.status).toBe('passed');
  expect(byStage.host.status).toBe('attention');
  expect(byStage.host.summary).toContain('hg.crypto');
  expect(byStage.host.summary).toContain('hg.cookies');
  expect(byStage.host.summary).toContain('hg.html');
  expect(byStage.host.summary).toContain('hg.settings');
  expect(byStage.network.status).toBe('attention');
  expect(byStage.network.summary).toContain('User-Agent');
  expect(byStage.network.summary).toContain('Range');
  expect(byStage.network.summary).toContain('defaultHeaders');
  expect(byStage.network.summary).toContain('allowInsecureHttp');
  expect(byStage.network.summary).toContain('http://');
  expect(byStage.network.suggestion).toContain('不要通过扩大网络授权');
  expect(byStage.playback.status).toBe('unverified');
  const serialized=JSON.stringify(check);
  for(const secret of ['PRIVATE_AGENT_VALUE','PRIVATE_COOKIE_VALUE','PRIVATE_URL_VALUE'])expect(serialized).not.toContain(secret);
});

it('无静态冲突时网络阶段通过，但实际播放仍保持未验证',()=>{
  const source="export const meta={id:'clean.net',name:'干净示例',version:'1.0.0',protocol:1,mature:false};export default hg=>hg.http.fetch({url:'https://api.example.com/list',headers:{Accept:'application/json'}});";
  const check=inspectHppCompatibility(source);
  const byStage=Object.fromEntries(check.diagnostics.map(item=>[item.stage,item]));
  expect(byStage.host.status).toBe('passed');
  expect(byStage.host.summary).toContain('hg.http');
  expect(byStage.network.status).toBe('passed');
  expect(byStage.network.summary).toContain('Accept/Content-Type');
  expect(byStage.playback.status).toBe('unverified');
  expect(check.warnings).toEqual([]);
});
