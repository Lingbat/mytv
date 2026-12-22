import {readHppMeta,readHppReviewMeta,readHppRuntimeMeta} from "./hpp-meta";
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

export type HppCompatibilityStage = "module"|"rating"|"host"|"network"|"playback";
export type HppCompatibilityStageStatus = "passed"|"attention"|"blocked"|"unverified";
export type HppCompatibilityDiagnostic = {
  stage: HppCompatibilityStage;
  label: string;
  status: HppCompatibilityStageStatus;
  summary: string;
  suggestion: string;
};

export type HppCompatibilityReport = {
  admitted: boolean;
  reviewRequired?: true;
  reason: string;
  warnings: string[];
  meta?: {id:string;name:string;version:string;protocol:1;mature?:boolean};
  diagnostics: HppCompatibilityDiagnostic[];
};

const HOST_API_NOTES: Record<string,{availability:"available"|"limited";note:string}> = {
  http: {availability:"available",note:"仅提供受预算与请求头限制的 hg.http.fetch"},
  html: {availability:"limited",note:"仅提供只读、受限子集的 hg.html.parse，复杂选择器与实际页面未验证"},
  codec: {availability:"available",note:"提供有界 hg.codec 编解码"},
  endpoint: {availability:"limited",note:"只读线路入口，未接入动态多站点探测，不保证已有选中线路"},
  settings: {availability:"limited",note:"只读取 meta 声明的非凭据基础设置"},
  storage: {availability:"limited",note:"仅当前插件客户端实例内临时有效，不跨重载、设备或跨端同步"},
  log: {availability:"available",note:"无副作用日志输出"},
  PluginError: {availability:"available",note:"结构化插件错误"},
};

const RESTRICTED_HEADER_NAMES=new Map<string,string>([
  ["origin","Origin"],
  ["referer","Referer"],
  ["cookie","Cookie"],
  ["authorization","Authorization"],
  ["proxy-authorization","Proxy-Authorization"],
  ["x-api-key","X-Api-Key"],
  ["user-agent","User-Agent"],
  ["range","Range"],
  ["x-requested-with","X-Requested-With"],
  ["accept-language","Accept-Language"],
]);
const RESTRICTED_HEADER_PATTERN=/["']?\b(origin|referer|cookie|authorization|proxy-authorization|x-api-key|user-agent|range|x-requested-with|accept-language)\b["']?\s*:/gi;

function formatNames(names:string[],limit=12):string {
  const sorted=[...new Set(names)].sort();
  return sorted.slice(0,limit).join("、")+(sorted.length>limit?` 等 ${sorted.length} 项`:"");
}

function hostDiagnostic(code:string):HppCompatibilityDiagnostic {
  const refs=[...new Set(Array.from(code.matchAll(/\bhg\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g),m=>m[1]))].sort();
  const missing=refs.filter(name=>!Object.prototype.hasOwnProperty.call(HOST_API_NOTES,name));
  const limited=refs.filter(name=>HOST_API_NOTES[name]?.availability==="limited");
  const available=refs.filter(name=>HOST_API_NOTES[name]?.availability==="available");
  const summaries:string[]=[];
  if(missing.length)summaries.push("文本线索可能依赖当前未提供或受限的宿主接口："+formatNames(missing.map(name=>"hg."+name))+"。静态扫描不会执行插件，也不改变授权。");
  if(limited.length)summaries.push("可能使用受限接口："+limited.map(name=>"hg."+name+"（"+HOST_API_NOTES[name].note+"）").join("；")+"。");
  if(!missing.length&&!limited.length&&available.length)
    summaries.push("文本线索涉及已提供接口："+formatNames(available.map(name=>"hg."+name))+"；仍需在隔离运行环境中验证实际调用。");
  if(!refs.length)summaries.push("未发现 hg.* 宿主接口引用；别名、动态访问或字符串拼接可能漏报。");
  const suggestion=missing.length
    ? "改为现有宿主接口或由上游移除缺失依赖；未提供的 cookies、crypto、WebView、浏览器或环境能力不能靠扩大网络授权或默认授权 HPP 补足，需要单独能力设计与安全审查。"
    : limited.length
      ? "按受限边界使用这些接口（storage 不作持久会话，settings 不填凭据，endpoint 不可假定已有线路）；真实调用仍需授权后验证。"
      : "保持最小宿主依赖；安装启用后在隔离运行环境中验证真实调用，静态文本扫描不能证明运行成功。";
  return {
    stage:"host",
    label:"宿主依赖",
    status:missing.length||limited.length?"attention":"passed",
    summary:summaries.join(" "),
    suggestion,
  };
}

function networkDiagnostic(code:string):HppCompatibilityDiagnostic {
  const restricted=new Set<string>();
  for(const match of code.matchAll(RESTRICTED_HEADER_PATTERN)){
    const key=match[1].toLowerCase();
    restricted.add(RESTRICTED_HEADER_NAMES.get(key)||match[1]);
  }
  const issues:string[]=[];
  if(restricted.size)issues.push("文本线索可能传入受限请求头："+formatNames([...restricted])+"；当前 API 代理仅允许 Accept、Content-Type");
  if(/["']?\bdefaultHeaders\b["']?\s*:/.test(code))issues.push("检测到 meta.defaultHeaders；宿主只校验该声明，不会自动将其合并进请求");
  if(/["']?\ballowInsecureHttp\b["']?\s*:\s*true\b/.test(code))issues.push("检测到 allowInsecureHttp: true；当前 API 与播放代理仍强制 HTTPS");
  if(/["'`]http:\/\//i.test(code))issues.push("源码含 http:// 文本线索；当前 API 与播放代理仅接受 HTTPS");
  const status=issues.length?"attention":"passed";
  const summary=issues.length
    ? issues.join("。")+"。"
    : "静态未发现明显的受限请求头或明文 HTTP 冲突。当前插件 API 仍只允许 HTTPS、精确授权主机、GET/HEAD/POST、Accept/Content-Type，且只接受状态 200。";
  const suggestion=issues.length
    ? "移除白名单外请求头和明文地址，使用获授权的 HTTPS 主机；不要通过扩大网络授权、接入私密来源或绕过代理限制来修复。"
    : "真实上游仍可能出现 403、WAF、限流、重定向、跨域媒体或超时；需在明确授权后验证，不能靠扩大网络授权解决。";
  return {stage:"network",label:"网络限制",status,summary,suggestion};
}

function playbackDiagnostic():HppCompatibilityDiagnostic {
  return {
    stage:"playback",
    label:"实际播放（未验证）",
    status:"unverified",
    summary:"静态预览未访问真实上游、未执行插件，也未验证搜索、详情、播放地址解析、代理 403、媒体分片或首帧播放。",
    suggestion:"安装并手动启用后，仅在授权范围内进行真实上游播放验收；静态通过不等于可播放。",
  };
}

function passedModuleStage():HppCompatibilityDiagnostic {
  return {
    stage:"module",
    label:"模块",
    status:"passed",
    summary:"严格静态模块检查通过：仅使用受限静态声明、字面量 meta 与默认工厂结构（未加载执行）。",
    suggestion:"保持模块加载无顶层副作用；实际加载与运行仍以隔离运行器验证为准。",
  };
}

function moduleSuggestion(message:string):string {
  if(message.includes("超过 256 KiB"))return "将插件精简到 256 KiB 以内（含运行副本），不要通过放宽大小限制解决。";
  if(message.includes("meta.id"))return "将 meta.id 改为 1–64 位小写字母数字、点、下划线或连字符，并以字母数字开头；升级时保留已有 ID。";
  if(message.includes("meta.name"))return "填写 1–160 个字符的非空名称，去掉首尾空白和控制字符。";
  if(message.includes("meta.version"))return "将 meta.version 改为三段数字 semver（如 1.0.0）。";
  if(message.includes("protocol"))return "将 meta.protocol 显式声明为数字 1。";
  if(message.includes("模块结构")||message.includes("meta 声明")||message.includes("默认"))return "将动态执行、可变声明和额外导出移入默认工厂或静态常量/辅助函数，保持模块加载无顶层副作用；不要在预览中执行脚本。";
  return "按受限静态模块契约修正声明后重新预览；不要通过执行脚本或放宽运行期检查绕过。";
}

function failedModuleStage(error:unknown):HppCompatibilityDiagnostic {
  const message=error instanceof HttpError?error.message:"无法完成静态校验。";
  return {stage:"module",label:"模块",status:"blocked",summary:message,suggestion:moduleSuggestion(message)};
}

function fallbackRatingStage(code:string):HppCompatibilityDiagnostic {
  try {
    const simple=readHppMeta(code);
    if(!simple)return {
      stage:"rating",label:"分级",status:"blocked",
      summary:"缺少可静态识别的 meta，无法确认普通内容分级。",
      suggestion:"补齐 meta 与模块声明后再复核来源、实际内容和使用授权。",
    };
    if(simple.mature===true)return {
      stage:"rating",label:"分级",status:"blocked",
      summary:"源码声明 mature: true，属于成人内容；当前仅处理普通来源。",
      suggestion:"保持普通内容与成人内容隔离，不通过改写分级绕过限制；成人能力需要单独授权和隔离设计。",
    };
    if(simple.mature===false)return {
      stage:"rating",label:"分级",status:"passed",
      summary:"源码可静态识别为 mature: false，但模块阶段未通过，当前仍不可安装。",
      suggestion:"先修复模块与声明问题，再重新预览并确认来源、内容和使用授权。",
    };
    return {
      stage:"rating",label:"分级",status:"attention",
      summary:"可静态识别的 meta 未声明 mature，尚待管理员复核；模块未通过前不可安装。",
      suggestion:"先修复模块，再由管理员核实来源、实际内容和使用授权后复核普通分级。",
    };
  } catch {
    return {
      stage:"rating",label:"分级",status:"blocked",
      summary:"meta 无法完整静态读取，不能确认普通内容分级。",
      suggestion:"补齐合法 meta 后再复核；不要用猜测或改写分级替代人工审核。",
    };
  }
}

/**
 * Static compatibility report. `admitted`, `reason`, `warnings` and `meta`
 * retain the original API; `diagnostics` adds five readable, independent
 * stages and suggestions. No plugin code is executed and no network request
 * is made here, so actual playback always remains unverified.
 *
 * Text matches are hints only; comments and examples can mention APIs too.
 */
export function inspectHppCompatibility(code:string):HppCompatibilityReport {
  const warnings:string[]=[];
  const unsupported=new Set<string>();
  for(const m of code.matchAll(/\bhg\s*\.\s*(cookies|crypto|webview|webView|browser|env)\b/g))
    unsupported.add("hg."+m[1]);
  if(unsupported.size)warnings.push("可能依赖未提供的宿主接口："+[...unsupported].join("、"));
  if (/\bhg\s*\.\s*storage\b/.test(code))warnings.push("插件临时存储仅在本次插件实例内有效，不能跨设备或重启保留。");
  if (/["']?\b(?:Origin|Referer|Cookie|Authorization|User-Agent)["']?\s*:/i.test(code))
    warnings.push("可能使用受限请求头。API 代理仅接受 Accept 和 Content-Type。");
  const finish=(base:{admitted:boolean;reviewRequired?:true;reason:string;meta?:{id:string;name:string;version:string;protocol:1;mature?:boolean}},moduleStage:HppCompatibilityDiagnostic,ratingStage:HppCompatibilityDiagnostic):HppCompatibilityReport=>({
    ...base,
    warnings,
    diagnostics:[moduleStage,ratingStage,hostDiagnostic(code),networkDiagnostic(code),playbackDiagnostic()],
  });
  let moduleStage:HppCompatibilityDiagnostic;
  let ratingStage:HppCompatibilityDiagnostic;
  try {
    const {id,name,version,protocol,mature}=readHppReviewMeta(code);
    const meta={id,name,version,protocol,mature};
    moduleStage=passedModuleStage();
    if(mature===true){
      ratingStage={
        stage:"rating",label:"分级",status:"blocked",
        summary:"源码明确声明 mature: true，属于成人内容，不能作为普通插件安装。",
        suggestion:"仅普通内容可进入当前安装流程；不要通过改写分级绕过限制，成人能力需要独立隔离与授权设计。",
      };
      return finish({admitted:false,reason:"源码分级不属于普通内容，不可安装。",meta},moduleStage,ratingStage);
    }
    if(mature===undefined){
      ratingStage={
        stage:"rating",label:"分级",status:"attention",
        summary:"未分级：只缺 mature 声明且其余声明合规，修改仍只发生在待审核运行副本中。",
        suggestion:"核实来源、实际内容和使用授权后，由管理员逐项复核为普通内容并再次确认；版本更新需重新复核。",
      };
      reviewedRuntimeSource(code);
      return finish({admitted:false,reviewRequired:true,reason:"未分级。确认来源、实际内容和使用授权后才能按普通内容安装。",meta},moduleStage,ratingStage);
    }
    ratingStage={
      stage:"rating",label:"分级",status:"passed",
      summary:"源码明确声明 mature: false，普通内容静态分级通过。",
      suggestion:"仍须由管理员确认来源、实际内容和使用授权；版本更新不继承本次结论。",
    };
    return finish({admitted:true,reason:"静态校验通过，尚未验证搜索和播放。",meta},moduleStage,ratingStage);
  } catch(error){
    const reason=error instanceof HttpError?error.message:"无法完成静态校验。";
    if(reason==="HPP meta.mature 必须是布尔值"){
      moduleStage=passedModuleStage();
      ratingStage={
        stage:"rating",label:"分级",status:"blocked",
        summary:"meta.mature 存在但不是布尔值，无法确认普通内容分级。",
        suggestion:"由上游显式改为布尔值 false 或 true；不要用字符串、空值或改写成人标记绕过分级。",
      };
    }else{
      moduleStage=failedModuleStage(error);
      ratingStage=fallbackRatingStage(code);
    }
    return finish({admitted:false,reason},moduleStage,ratingStage);
  }
}
