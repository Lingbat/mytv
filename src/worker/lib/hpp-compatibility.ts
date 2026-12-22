import {readHppRuntimeMeta} from "./hpp-meta";
import {HttpError} from "./http";

// The strict parser is the admission authority. Text matches below are hints
// only: even quoted examples and comments can mention a missing capability.
export function inspectHppCompatibility(code: string) {
  const warnings: string[] = [];
  const unsupported = new Set<string>();
  for (const match of code.matchAll(/\bhg\s*\.\s*(storage|cookies|crypto|settings|webview|webView|browser)\b/g)) {
    unsupported.add("hg." + match[1]);
  }
  if (unsupported.size) warnings.push("可能依赖未提供的宿主接口：" + [...unsupported].join("、"));
  if (/["']?\b(?:Origin|Referer|Cookie|Authorization|User-Agent)["']?\s*:/i.test(code)) {
    warnings.push("可能使用受限请求头。API 代理仅接受 Accept 和 Content-Type。");
  }
  try {
    const meta = readHppRuntimeMeta(code);
    if (meta.mature !== false) {
      return {admitted:false,reason:"源码分级不属于普通内容，不可安装。",warnings};
    }
    return {admitted:true, reason:"静态校验通过，尚未验证搜索和播放。",warnings,meta};
  } catch (error) {
    return {admitted:false,reason:error instanceof HttpError ? error.message : "无法完成静态校验。",warnings};
  }
}
