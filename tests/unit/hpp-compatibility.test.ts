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
