import {readHppRuntimeMeta,readHppReviewMeta} from "./hpp-meta";
import {HttpError} from "./http";

// Only this projection is sent to the isolated runtime. Keep upstream bytes
// unchanged for audit and require a fresh review on every version update.
export function reviewedRuntimeSource(code:string) {
  const m=readHppReviewMeta(code);
  if(m.mature!==undefined)throw new HttpError(422,"hpp_review_not_applicable","仅分级缺失时可使用人工复核。");
  const out=code.slice(0,m.metaInsertOffset)+"mature:false,"+code.slice(m.metaInsertOffset);
  const checked=readHppRuntimeMeta(out);
  if(checked.id!==m.id||checked.version!==m.version||checked.mature!==false)
    throw new HttpError(422,"hpp_review_invalid","分级复核失败。");
  return out;
}

// Text matches are hints only; comments and examples can mention APIs too.
export function inspectHppCompatibility(code:string) {
  const warnings:string[]=[];
  const unsupported=new Set<string>();
  for(const m of code.matchAll(/\bhg\s*\.\s*(cookies|crypto|webview|webView|browser|env)\b/g))
    unsupported.add("hg."+m[1]);
  if(unsupported.size)warnings.push("可能依赖未提供的宿主接口："+[...unsupported].join("、"));
  if (/\bhg\s*\.\s*storage\b/.test(code))warnings.push("插件临时存储仅在本次插件实例内有效，不能跨设备或重启保留。");
  if (/["']?\b(?:Origin|Referer|Cookie|Authorization|User-Agent)["']?\s*:/i.test(code))
    warnings.push("可能使用受限请求头。API 代理仅接受 Accept 和 Content-Type。");
  try {
    const {id,name,version,protocol,mature}=readHppReviewMeta(code);
    const meta={id,name,version,protocol,mature};
    if(mature===true)return {admitted:false,reason:"源码分级不属于普通内容，不可安装。",warnings};
    if(mature===undefined){
      reviewedRuntimeSource(code);
      return {admitted:false,reviewRequired:true,reason:"未分级。确认来源、实际内容和使用授权后才能按普通内容安装。",warnings,meta};
    }
    return {admitted:true,reason:"静态校验通过，尚未验证搜索和播放。",warnings,meta};
  } catch(error){
    return {admitted:false,reason:error instanceof HttpError?error.message:"无法完成静态校验。",warnings};
  }
}
