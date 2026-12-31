import { readHppMeta } from "./hpp-meta";
import { HttpError } from "./http";
import { providerOperations, type Provider, type ProviderCapability, type ProviderHost } from "./media-contract";
import { MAX_PLAYLIST_BYTES, parsePlaylist } from "./playlist";
import { validateSourceUrl } from "./safe-fetch";

type Row = Record<string, unknown>;
type Section = "urls" | "storeHouse" | "sites" | "lives" | "plugins";
type Kind = "cms" | "live" | "subscription" | "hpp" | "unsupported";
export type SourceCapabilityRuntime =
  | "maccms"
  | "hpp"
  | "live"
  | "subscription"
  | "tvbox-js"
  | "tvbox-type4"
  | "tvbox-jar"
  | "tvbox-python"
  | "tvbox-proxy"
  | "tvbox-spider"
  | "unknown";
export type SourceCapabilityHost = ProviderHost;
export type SourceCapability = ProviderCapability<SourceCapabilityRuntime>;
export interface SourceInspectionPreset {
  key: string;
  group: string;
  name: string;
  parser: string;
}
export interface SourceInspection {
  format: "cms" | "multi" | "tvbox" | "hpp" | "m3u" | "txt";
  name: string;
  /** This document was parsed. Its referenced sources were not checked. */
  verificationLevel?: "L2";
  entries: Array<{
    kind: Kind; name: string; url: string; reason: string;
    id?: string; enabled?: boolean; mature?: boolean;
    capability?: SourceCapability;
    manualConfirmation?: boolean;
  }>;
  singlePlugin?: boolean;
  rawUrl?: string;
  /** Fixed-entry metadata when this snapshot came from a built-in preset. */
  preset?: SourceInspectionPreset;
  warnings: string[];
}

export interface SourceInspectOptions {
  /** `strict` disables JSONC comment/trailing-comma tolerance for a preset. */
  jsonMode?: "jsonc" | "strict";
  /**
   * Repair literal LF/CR/TAB characters inside JSON string literals before
   * parsing. This tolerance is deliberately opt-in for xiaohezi-4k only.
   */
  repairRawStringControls?: boolean;
}

const CAPABILITY_RUNTIMES = new Set<SourceCapabilityRuntime>([
  "maccms", "hpp", "live", "subscription", "tvbox-js", "tvbox-type4",
  "tvbox-jar", "tvbox-python", "tvbox-proxy", "tvbox-spider", "unknown",
]);
const CAPABILITY_HOSTS = new Set<SourceCapabilityHost>(["mytv", "hpp-worker", "external", "none"]);

/** Normalize capability metadata retained in subscription snapshots. */
export function normalizeSourceCapability(value: unknown): SourceCapability | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Row;
  const runtime = raw.runtime;
  const host = raw.host;
  if (
    typeof runtime !== "string"
    || !CAPABILITY_RUNTIMES.has(runtime as SourceCapabilityRuntime)
    || typeof raw.label !== "string"
    || typeof raw.supported !== "boolean"
    || typeof host !== "string"
    || !CAPABILITY_HOSTS.has(host as SourceCapabilityHost)
  ) {
    return undefined;
  }
  const label = raw.label.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  if (!label) return undefined;
  const capability: SourceCapability = {
    runtime: runtime as SourceCapabilityRuntime,
    label,
    supported: raw.supported,
    host: host as SourceCapabilityHost,
    operations: raw.supported ? providerOperations(runtime) : [],
  };
  if (typeof raw.blocker === "string") {
    const blocker = raw.blocker.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 500);
    if (blocker) capability.blocker = blocker;
  }
  return capability;
}

function supportedCapability(
  runtime: Extract<SourceCapabilityRuntime, Provider>,
  label: string,
  host: Extract<SourceCapabilityHost, "mytv" | "hpp-worker">,
): SourceCapability {
  return { runtime, label, supported: true, host, operations: providerOperations(runtime) };
}

function blockedCapability(
  runtime: SourceCapabilityRuntime,
  label: string,
  blocker: string,
): SourceCapability {
  return { runtime, label, supported: false, host: "external", operations: [], blocker };
}

const MAX_ENTRIES = 500;
const SECTIONS: Section[] = ["urls", "storeHouse", "sites", "lives", "plugins"];
const CMS_JSON_REASON = "MacCMS JSON 候选，尚未验证搜索和播放";
const CMS_XML_REASON = "MacCMS XML 候选，尚未验证搜索和播放";
const CMS_PATH = /^(.*\/provide\/vod)(?:\/at\/(json|xml))?\/?$/i;

export interface CmsEndpoint {
  url: URL;
  format: "json" | "xml";
}

function cmsPathInfo(pathname: string): { base: string; explicit: "json" | "xml" | null } | null {
  const match = CMS_PATH.exec(pathname);
  if (!match) return null;
  const explicit = match[2]?.toLowerCase();
  return {
    base: match[1],
    explicit: explicit === "xml" || explicit === "json" ? explicit : null,
  };
}

/**
 * Canonicalize a MacCMS JSON/XML endpoint to exactly the form accepted by
 * normalizeCatalogUrl(): HTTPS default port, no credentials, and no query
 * string. `at=xml` / `format=xml` select the explicit /at/xml/ path; all other
 * query parameters are intentionally dropped instead of leaking into the form.
 * Non-default ports or conflicting format markers are not fillable.
 */
export function resolveCmsEndpoint(target: URL): CmsEndpoint | null {
  const url = new URL(target.href);
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const pathInfo = cmsPathInfo(url.pathname);
  if (!pathInfo) return null;
  const markers = new Set<"json" | "xml">();
  for (const key of ["at", "format"]) {
    for (const raw of url.searchParams.getAll(key)) {
      const value = raw.toLowerCase();
      if (value !== "json" && value !== "xml") return null;
      markers.add(value);
    }
  }
  if (markers.size > 1) return null;
  const queryFormat = markers.size === 1 ? [...markers][0] : null;
  if (pathInfo.explicit && queryFormat && pathInfo.explicit !== queryFormat) return null;
  const format = queryFormat ?? pathInfo.explicit ?? "json";
  url.pathname = format === "xml" ? `${pathInfo.base}/at/xml/` : `${pathInfo.base}/`;
  url.search = "";
  url.hash = "";
  return { url, format };
}

/** Recognize a supported MacCMS API path before any network request. */
export function isCmsEndpoint(target: URL): boolean {
  return resolveCmsEndpoint(target) !== null;
}

function invalid(message: string): HttpError {
  return new HttpError(422, "invalid_subscription", message);
}

function record(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

function label(value: unknown, fallback: string): string {
  return typeof value === "string"
    ? value.slice(0, 80).replace(/[\u0000-\u001f\u007f]/g, "").trim() || fallback
    : fallback;
}

function parseUrlValue(value: string, base?: URL): URL {
  const candidate = value.trim();
  if (!candidate || candidate.length > 4096 || /[\u0000-\u001f\\]/.test(candidate)) {
    throw invalid("地址无效");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate, base);
  } catch {
    throw invalid("地址无效，相对路径需要有效的 HTTP(S) 订阅配置地址");
  }
  return validateSourceUrl(parsed.href);
}

/**
 * Validate one public subscription-config URL. HTTP is allowed only for
 * reading config documents; HTTP MacCMS API URLs remain outside this policy.
 */
function configUrl(value: string, base?: URL): URL {
  const url = parseUrlValue(value, base);
  if (url.protocol === "http:" && cmsPathInfo(url.pathname)) {
    throw invalid("HTTP 仅支持读取订阅配置，HTTP MacCMS 点播接口仍不支持；请改用 HTTPS");
  }
  url.hash = "";
  return url;
}

function httpsUrl(value: string, base?: URL): URL {
  const url = parseUrlValue(value, base);
  if (url.protocol !== "https:") {
    throw invalid("站点、直播、插件和 MacCMS 接口仅支持 HTTPS（HTTP 仅用于读取订阅配置）");
  }
  url.hash = "";
  return url;
}

/** Validate an administrator-supplied HTTP(S) subscription config URL. */
export function validateSubscriptionConfigUrl(raw: string): URL {
  return configUrl(raw);
}

/** Resolve public GitHub file pages only. Never forward page queries or fragments. */
export function inspectionUrl(target: URL): URL {
  if (target.origin !== "https://github.com") return target;
  const match = /^\/([\w.-]+)\/([\w.-]+)\/blob\/([^/]+\/.+)$/.exec(target.pathname);
  if (!match) {
    throw invalid("请打开 GitHub 中的具体文件，复制文件页面或 Raw 地址");
  }
  return httpsUrl(`https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}`);
}

function flags(row: Row) {
  const id = label(row.id, "");
  return {
    ...(id ? { id } : {}),
    ...(typeof row.enabled === "boolean" ? { enabled: row.enabled } : {}),
    ...(typeof row.mature === "boolean" ? { mature: row.mature } : {}),
  };
}

function looksLikeXmlRequest(target: URL): boolean {
  return /\.xml\/?$/i.test(target.pathname)
    || /\/at\/xml\/?$/i.test(target.pathname)
    || ["at", "format"].some(key =>
      target.searchParams.getAll(key).some(value => value.toLowerCase() === "xml"));
}

type AddressDependency = "js" | "jar" | "python" | "wrapped" | null;

function addressDependency(address: string): AddressDependency {
  const unwrapped = address.replace(/;md5;.*$/i, "").trim();
  if (/\.(?:js|mjs|cjs)(?:[?#;]|$)/i.test(unwrapped)) return "js";
  if (/\.jar(?:[?#;]|$)/i.test(unwrapped)) return "jar";
  if (/\.py(?:[?#;]|$)/i.test(unwrapped)) return "python";
  if (/;md5;/i.test(address)) return "wrapped";
  return null;
}

function dependencyDetail(address: string): string | null {
  const dependency = addressDependency(address);
  if (dependency === "js") return "地址以 .js/.mjs/.cjs 结尾，可能是 JavaScript 脚本依赖";
  if (dependency === "jar") return "地址以 .jar 结尾，可能与 JAR 类 Spider 有关";
  if (dependency === "python") return "地址以 .py 结尾，可能是 Python 脚本依赖";
  if (dependency === "wrapped") {
    return "地址带有 ;md5; 包装或伪装后缀，可能是 TVBox/影视仓远程依赖包";
  }
  return null;
}

interface SpiderContext {
  runtime: "tvbox-js" | "tvbox-jar" | "tvbox-python" | "tvbox-spider";
  label: string;
  detail: string;
  blocker: string;
}

const TVBOX_JS_BLOCKER = "当前 MyTV 的隔离代码宿主只支持 HPP 1 单文件插件，未提供 TVBox JS Spider 的 rule、req、pdfh 等宿主接口，不能直接运行该 Spider。";
const TVBOX_TYPE4_BLOCKER = "当前 MyTV 宿主未实现 TVBox Type 4 远程 Spider 协议，不能运行该入口。";
const TVBOX_JAR_BLOCKER = "当前 MyTV 宿主未提供 Java/JAR 运行器，不能运行该依赖。";
const TVBOX_PYTHON_BLOCKER = "当前 MyTV 宿主未提供 Python 运行器，不能运行该依赖。";
const TVBOX_SPIDER_BLOCKER = "当前 MyTV 宿主未提供对应的 TVBox Spider 运行器，不能运行该依赖。";
const TVBOX_PROXY_BLOCKER = "proxy: 直播地址需要外部代理或协议解析器，当前宿主未连接。";

function identifySpider(address: string): SpiderContext {
  const dependency = addressDependency(address);
  if (dependency === "js") {
    return {
      runtime: "tvbox-js",
      label: "TVBox JS Spider",
      detail: "顶层 spider 指向 JavaScript (.js) 文件",
      blocker: TVBOX_JS_BLOCKER,
    };
  }
  if (dependency === "jar") {
    return {
      runtime: "tvbox-jar",
      label: "TVBox JAR Spider",
      detail: "顶层 spider 指向 JAR (.jar) 依赖",
      blocker: TVBOX_JAR_BLOCKER,
    };
  }
  if (dependency === "python") {
    return {
      runtime: "tvbox-python",
      label: "TVBox Python Spider",
      detail: "顶层 spider 指向 Python (.py) 依赖",
      blocker: TVBOX_PYTHON_BLOCKER,
    };
  }
  return {
    runtime: "tvbox-spider",
    label: "TVBox Spider",
    detail: dependency === "wrapped"
      ? "顶层 spider 带 ;md5; 包装，不能仅凭包装后缀确认具体运行时"
      : "顶层 spider 声明了共享 Spider/脚本依赖，具体运行时需由兼容运行器确认",
    blocker: TVBOX_SPIDER_BLOCKER,
  };
}

function explicitHttpsCmsEndpoint(address: string): CmsEndpoint | null {
  if (!/^https:\/\//i.test(address)) return null;
  try {
    return resolveCmsEndpoint(httpsUrl(address));
  } catch (error) {
    if (error instanceof HttpError) return null;
    throw error;
  }
}

function dependencyReason(
  row: Row,
  address: string,
  section: Section,
  spider: SpiderContext | null,
): { reason: string; capability: SourceCapability } | null {
  if (section !== "sites" && section !== "lives") return null;
  const type = row.type;
  const type3 = type === 3 || type === "3";
  const type4 = type === 4 || type === "4";
  const cspEntry = /^csp_/i.test(address);
  const proxyEntry = /^proxy:/i.test(address);
  const dependency = addressDependency(address);
  if (!type3 && !type4 && !cspEntry && !proxyEntry && !dependency) return null;

  // Type 4 is only usable here when it explicitly points at an HTTPS endpoint
  // accepted by the existing MacCMS validator. Everything else remains blocked.
  if (type4 && section === "sites" && explicitHttpsCmsEndpoint(address)) return null;

  if (proxyEntry) {
    return {
      reason: `需要外部运行器：proxy: 直播地址需要外部代理或协议解析器；仅做静态识别，未连接或执行。`,
      capability: blockedCapability("tvbox-proxy", "直播代理 / 协议解析器", TVBOX_PROXY_BLOCKER),
    };
  }

  const detail = dependencyDetail(address);
  const suffix = "仅做静态识别，未下载或执行外部代码。";

  if (type4) {
    const evidence = ["type: 4 声明为远程 Spider/站点类型"];
    let jsLike = dependency === "js";
    if (cspEntry) {
      evidence.push("使用 csp_ Spider 入口");
      if (spider) evidence.push(spider.detail);
      if (spider?.runtime === "tvbox-js") jsLike = true;
    } else if (dependency === "js") {
      evidence.push(`${detail}，但不能仅凭扩展名确认具体运行时`);
    } else if (detail) {
      evidence.push(`${detail}，但不能仅凭扩展名或包装后缀确认具体运行时`);
    } else if (spider?.runtime === "tvbox-js" && !/^https?:/i.test(address)) {
      jsLike = true;
      evidence.push("并引用顶层 JavaScript Spider 入口");
    }
    if (!cspEntry && spider?.runtime === "tvbox-jar") evidence.push("且顶层 spider 为 JAR 依赖");
    if (!cspEntry && spider?.runtime === "tvbox-python") evidence.push("且顶层 spider 为 Python 依赖");
    const blocker = jsLike
      ? `${TVBOX_TYPE4_BLOCKER} 该入口具有 TVBox JS Spider 特征，但仍不符合 HPP 1 单文件插件声明契约。`
      : TVBOX_TYPE4_BLOCKER;
    return {
      reason: `需要外部运行器：${evidence.join("，")}。${blocker}${suffix}`,
      capability: blockedCapability("tvbox-type4", "TVBox Type 4", blocker),
    };
  }

  // Only the entry point basename is evidence. Never expose or follow ext,
  // signed query strings or the parent subscription's fallback JAR.
  const entryFile = address.split(/[?#;]/, 1)[0].split("/").pop() || "";
  const drpy = /^drpy([23])?(?:[.-]min)?\.(?:mjs|js|cjs)$/i.exec(entryFile);
  if (section === "sites" && type3 && drpy) {
    const engine = drpy[1] ? "DRPY " + drpy[1] : "DRPY";
    const blocker = "需要独立的 JS 规则宿主，当前未启用。";
    return {
      reason: "需要外部运行器：" + engine + " 入口特征。仅识别文件名，未加载规则。",
      capability: blockedCapability("tvbox-js", engine + " 候选", blocker),
    };
  }

  if (type3 || cspEntry) {
    let runtime: SourceCapability["runtime"] = "tvbox-spider";
    let label = "TVBox Spider";
    let blocker = TVBOX_SPIDER_BLOCKER;
    if (dependency === "js") {
      runtime = "tvbox-js";
      label = "TVBox JS Spider";
      blocker = TVBOX_JS_BLOCKER;
    } else if (dependency === "jar") {
      runtime = "tvbox-jar";
      label = "TVBox JAR Spider";
      blocker = TVBOX_JAR_BLOCKER;
    } else if (dependency === "python") {
      runtime = "tvbox-python";
      label = "TVBox Python Spider";
      blocker = TVBOX_PYTHON_BLOCKER;
    } else if (cspEntry && spider) {
      runtime = spider.runtime;
      label = spider.label;
      blocker = spider.blocker;
    } else if (type3 && spider) {
      runtime = spider.runtime;
      label = spider.label;
      blocker = spider.blocker;
    }

    const evidence: string[] = [];
    if (type3) evidence.push("type: 3 声明为 Spider/脚本站点");
    if (cspEntry) evidence.push("csp_ 是 Spider 入口标识");
    if (cspEntry && spider) evidence.push(spider.detail);
    if (detail) evidence.push(`${detail}，但不能仅凭扩展名或包装后缀确认具体运行时`);
    if (!evidence.length) evidence.push("声明了 TVBox Spider 依赖");
    if (runtime === "tvbox-js" && !detail && !cspEntry && type3) {
      evidence.push("顶层声明使用 TVBox JS Spider");
    }
    return {
      reason: `需要外部运行器：${evidence.join("，")}。${blocker}${suffix}`,
      capability: blockedCapability(runtime, label, blocker),
    };
  }

  if (dependency) {
    const observed = detail
      ? `${detail}，但不能仅凭扩展名或包装后缀确认具体运行时`
      : "具体运行时需由兼容运行器确认";
    let runtime: SourceCapability["runtime"] = "tvbox-spider";
    let label = "外部依赖";
    let blocker = TVBOX_SPIDER_BLOCKER;
    if (dependency === "js") {
      runtime = "tvbox-js";
      label = "外部 JavaScript";
      blocker = "当前地址仅凭 .js 扩展名不能确认是 HPP 1 插件还是 TVBox JS Spider；主页面不会直接执行外部 JavaScript。";
    } else if (dependency === "jar") {
      runtime = "tvbox-jar";
      label = "JAR 依赖";
      blocker = TVBOX_JAR_BLOCKER;
    } else if (dependency === "python") {
      runtime = "tvbox-python";
      label = "Python 依赖";
      blocker = TVBOX_PYTHON_BLOCKER;
    }
    return {
      reason: `需要外部运行器：${observed}。${blocker}${suffix}`,
      capability: blockedCapability(runtime, label, blocker),
    };
  }

  return null;
}

function spiderDependencyReason(address: string): { reason: string; capability: SourceCapability } {
  const context = identifySpider(address);
  const observed = dependencyDetail(address);
  const detail = observed
    ? `${context.detail}，${observed}，但不能仅凭扩展名或包装后缀确认具体运行时`
    : context.detail;
  return {
    reason: `需要外部运行器：顶层 spider 声明了共享 Spider/脚本依赖，${detail}。${context.blocker}仅做静态识别，未下载或执行外部代码。`,
    capability: blockedCapability(context.runtime, context.label, context.blocker),
  };
}

function unsupported(name: string, reason: string, capability?: SourceCapability) {
  return {
    kind: "unsupported" as const,
    name,
    url: "",
    reason,
    ...(capability ? { capability } : {}),
  };
}

function inspectEntry(
  section: Section,
  item: unknown,
  base?: URL,
  declaredCms = false,
  spider: SpiderContext | null = null,
): SourceInspection["entries"][number] {
  const row = record(item);
  const name = label(row.name ?? row.sourceName ?? row.key ?? row.id, "未命名来源");
  const raw = section === "sites" ? row.api
    : typeof item === "string" ? item : row.url ?? row.sourceUrl;
  const address = typeof raw === "string" ? raw.trim() : "";
  const dependency = dependencyReason(row, address, section, spider);
  if (dependency) return unsupported(name, dependency.reason, dependency.capability);
  if (section === "sites" && !declaredCms && row.type !== 1 && row.type !== "1"
    && row.type !== 0 && row.type !== "0" && row.type !== 4 && row.type !== "4") {
    return unsupported(name, "暂不支持此站点类型");
  }
  const version = label(row.version, "");
  const hppStatus = version ? `插件版本 ${version}，仅识别 HPP 清单，未执行插件` : "仅识别 HPP 清单，未执行插件";
  function unavailable(reason: string) {
    return unsupported(name, section === "plugins" ? `${hppStatus}。${reason}` : reason);
  }
  if (!address || address.startsWith("#")) return unavailable("缺少直接地址");
  let target: URL;
  try {
    target = section === "urls" || section === "storeHouse"
      ? configUrl(address, base)
      : httpsUrl(address, base);
    if (section === "plugins") target = inspectionUrl(target);
  } catch (error) {
    if (error instanceof HttpError) return unavailable(error.message);
    throw error;
  }
  const url = target.href;
  switch (section) {
    case "urls":
    case "storeHouse":
      return {
        kind: "subscription", name, url, reason: "子订阅，需单独分析",
        capability: supportedCapability("subscription", "子订阅", "mytv"),
      };
    case "plugins":
      return {
        kind: "hpp", name, url, reason: hppStatus, ...flags(row),
        capability: supportedCapability("hpp", "HPP 1", "hpp-worker"),
      };
    case "lives":
      return {
        kind: "live", name, url, reason: "直播列表候选，需预览频道",
        capability: supportedCapability("live", "M3U/TXT 直播", "mytv"),
      };
    case "sites": {
      const endpoint = resolveCmsEndpoint(target);
      if (row.type === 0 || row.type === "0") {
        if (!endpoint || endpoint.format !== "xml") {
          return unsupported(name, "Type 0 站点需提供显式 XML 接口：/provide/vod/at/xml/、?at=xml 或 ?format=xml");
        }
      }
      if (endpoint) {
        const viaType4 = row.type === 4 || row.type === "4";
        const formatName = endpoint.format === "xml" ? "XML" : "JSON";
        return {
          kind: "cms",
          name,
          url: endpoint.url.href,
          ...(viaType4 ? { manualConfirmation: true } : {}),
          reason: viaType4
            ? `Type 4 声明的 MacCMS ${formatName} 候选，已按现有接口规则校验，尚未验证搜索和播放`
            : endpoint.format === "xml" ? CMS_XML_REASON : CMS_JSON_REASON,
          capability: supportedCapability("maccms", "MacCMS", "mytv"),
        };
      }
      if (target.port) {
        return unsupported(name, "点播接口仅支持 HTTPS 默认端口，当前地址不能填入点播表单");
      }
      if (looksLikeXmlRequest(target)) {
        return unsupported(name, "XML 接口仅支持 HTTPS 默认端口及 /provide/vod/at/xml/、at=xml 或 format=xml，且查询参数会被移除");
      }
      if (declaredCms) {
        return unsupported(name, "已声明 CMS，但地址不符合可保存表单规则：需为 HTTPS 默认端口及 /provide/vod/ 路径");
      }
      return unsupported(name, "无法确认是直连 MacCMS JSON 或 XML 接口");
    }
  }
}

function stripJsoncComments(input: string): string | null {
  let output = "";
  let index = input.charCodeAt(0) === 0xfeff ? 1 : 0;
  let inString = false;
  let escaped = false;
  while (index < input.length) {
    const ch = input[index];
    const next = input[index + 1];
    if (inString) {
      output += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      // Keep a separator so adjacent tokens cannot accidentally merge.
      index += 2;
      while (index < input.length && input[index] !== "\n" && input[index] !== "\r") index += 1;
      output += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      let closed = false;
      while (index < input.length) {
        if (input[index] === "*" && input[index + 1] === "/") {
          index += 2;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) return null;
      output += " ";
      continue;
    }
    output += ch;
    index += 1;
  }
  return output;
}

function repairJsonStringControls(input: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index];
    if (!inString) {
      output += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      // A raw control character after a backslash still indicates a broken
      // JSON escape; turn it into the matching escape suffix.
      if (ch === "\n") output += "n";
      else if (ch === "\r") output += "r";
      else if (ch === "\t") output += "t";
      else output += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      output += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      output += ch;
      inString = false;
      continue;
    }
    if (ch === "\n") output += "\\n";
    else if (ch === "\r") output += "\\r";
    else if (ch === "\t") output += "\\t";
    else output += ch;
  }
  return output;
}

function stripJsonTrailingCommas(input: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index];
    if (inString) {
      output += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      continue;
    }
    if (ch === ",") {
      let next = index + 1;
      while (next < input.length && /\s/.test(input[next])) next += 1;
      if (input[next] === "}" || input[next] === "]") continue;
    }
    output += ch;
  }
  return output;
}

function normalizeJsonc(input: string, repairRawStringControls = false): string | null {
  const withoutComments = stripJsoncComments(input);
  if (withoutComments === null) return null;
  const withoutTrailingCommas = stripJsonTrailingCommas(withoutComments);
  // Comment quotes are already gone at this point. Repair raw controls only
  // after the string-aware comment/trailing-comma passes so a quote in a
  // // or /* */ comment cannot flip the string scanner for later lines.
  return repairRawStringControls
    ? repairJsonStringControls(withoutTrailingCommas)
    : withoutTrailingCommas;
}

function inspectJson(text: string, base?: URL, strict = false): SourceInspection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid(strict
      ? "严格 JSON 格式错误，请检查内容"
      : "订阅 JSON 格式错误，请检查注释、引号或逗号是否有效");
  }
  let data = record(parsed);
  if (Array.isArray(parsed)) {
    if (parsed.length > MAX_ENTRIES) throw invalid("订阅条目超过 500 条，请拆分后再试");
    if (!parsed.some(item => {
      const { id, file } = record(item);
      return typeof id === "string" && !!id.trim() && typeof file === "string" && /\.js$/i.test(file);
    })) throw invalid("没有识别到支持的订阅结构");
    data = {
      name: "HGhub 插件索引",
      plugins: parsed.map(item => {
        const row = record(item);
        const file = typeof row.file === "string" && /\.js$/i.test(row.file) ? row.file : "";
        return { ...flags(row), name: row.name, version: row.version, url: file };
      }),
    };
  }
  const sections = SECTIONS.filter(key => Array.isArray(data[key]));
  const spider = typeof data.spider === "string" ? data.spider.trim() : "";
  const spiderContext = spider ? identifySpider(spider) : null;
  const spiderEntry = spider
    ? {
      kind: "unsupported" as const,
      name: "Spider 运行器",
      url: "",
      ...spiderDependencyReason(spider),
    }
    : null;
  if (!sections.length) {
    if (data.type !== "cms") {
      if (spiderEntry) {
        return {
          format: "tvbox",
          name: label(data.name, "TVBox / 影视仓"),
          verificationLevel: "L2",
          entries: [spiderEntry],
          warnings: [],
        };
      }
      throw invalid("没有识别到支持的订阅结构");
    }
    const entry = inspectEntry("sites", data, base, true);
    return { format: "cms", name: entry.name, verificationLevel: "L2", entries: [entry], warnings: [] };
  }

  const format = sections.includes("urls") || sections.includes("storeHouse") ? "multi"
    : sections.includes("sites") || sections.includes("lives") ? "tvbox" : "hpp";
  const name = label(data.name, { multi: "多仓订阅", tvbox: "TVBox / 影视仓", hpp: "HGhub 插件清单" }[format]);
  const entries: SourceInspection["entries"] = [];
  if (format === "tvbox" && spiderEntry) entries.push(spiderEntry);
  const seen = new Set<string>();
  let total = entries.length;
  let duplicates = 0;
  for (const section of sections) {
    const items = data[section] as unknown[];
    total += items.length;
    if (total > MAX_ENTRIES) throw invalid(`订阅条目超过 ${MAX_ENTRIES} 条，请拆分后再试`);
    for (const item of items) {
      const entry = inspectEntry(section, item, base, false, spiderContext);
      if (entry.url) {
        const key = entry.kind + ":" + entry.url;
        if (seen.has(key)) {
          duplicates++;
          continue;
        }
        seen.add(key);
      }
      entries.push(entry);
    }
  }
  if (!entries.length) throw invalid("订阅没有任何条目");
  const warnings = duplicates ? [`已忽略 ${duplicates} 个重复地址`] : [];
  return { format, name, verificationLevel: "L2", entries, warnings };
}

const TVBOX_JS_RULE_ASSIGNMENT = /(?:^|[;\r\n}])\s*(?:(?:var|let|const)\s+)?(?:(?:globalThis|window|self)\.)?rule\s*=\s*\{|(?:^|[;\r\n}])\s*(?:export\s+default|module\.exports\s*=)\s*\{/;
const TVBOX_JS_RULE_FIELD = /(?:^|[{,\s])["']?(?:title|host|url|searchUrl|class_parse|class_name|class_url|一级|二级|三级|搜索|推荐|lazy|play_parse|filterable|searchable)["']?\s*:/;
const TVBOX_JS_TITLE = /(?:^|[{,\s])["']?title["']?\s*:\s*(?:"([^"\\\r\n]{1,160})"|'([^'\\\r\n]{1,160})'|`([^`$\\\r\n]{1,160})`)/;
const MAX_STATIC_RULE_STRINGS = 4096;

interface StaticRuleField {
  key: string;
  value: string;
}

function skipJsStringRaw(input: string, pos: number, limit: number): number {
  const quote = input[pos];
  let index = pos + 1;
  while (index < limit) {
    const ch = input[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === quote) return index + 1;
    if (ch === "\n" || ch === "\r") return index + 1;
    index++;
  }
  return limit;
}

function skipTemplateRaw(input: string, pos: number, limit: number): number {
  let index = pos + 1;
  while (index < limit) {
    if (input[index] === "\\") index += 2;
    else if (input[index] === "`") return index + 1;
    else index++;
  }
  return limit;
}

function skipJsTrivia(input: string, pos: number, limit: number): number {
  let index = pos;
  while (index < limit) {
    const ch = input[index];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v"
      || ch === "\u00a0" || ch === "\ufeff") {
      index++;
      continue;
    }
    if (ch === "/" && input[index + 1] === "/") {
      index += 2;
      while (index < limit && input[index] !== "\n" && input[index] !== "\r") index++;
      continue;
    }
    if (ch === "/" && input[index + 1] === "*") {
      index += 2;
      while (index < limit && !(input[index] === "*" && input[index + 1] === "/")) index++;
      if (index < limit) index += 2;
      continue;
    }
    break;
  }
  return index;
}

function readStaticJsString(
  input: string,
  pos: number,
  limit: number,
): { value: string; next: number } | null {
  const quote = input[pos];
  if (quote !== "'" && quote !== '"') return null;
  let value = "";
  for (let index = pos + 1; index < limit; index++) {
    const ch = input[index];
    if (ch === quote) return { value, next: index + 1 };
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\") {
      if (index + 1 >= limit) return null;
      const escaped = input[++index];
      // Only decode inert punctuation/backslashes. Unknown escapes are skipped
      // rather than interpreted as code or a computed value.
      if (escaped === "\\" || escaped === "/" || escaped === "'" || escaped === '"') value += escaped;
      else return null;
    } else {
      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) return null;
      value += ch;
    }
    if (value.length > 4096) return null;
  }
  return null;
}

function findStaticRuleRange(input: string): { start: number; end: number } | null {
  const match = TVBOX_JS_RULE_ASSIGNMENT.exec(input);
  if (!match) return null;
  const start = match.index + match[0].lastIndexOf("{");
  if (start < 0) return null;
  let depth = 0;
  for (let index = start; index < input.length; index++) {
    const ch = input[index];
    if (ch === "'" || ch === '"') {
      index = skipJsStringRaw(input, index, input.length) - 1;
      continue;
    }
    if (ch === "`") {
      index = skipTemplateRaw(input, index, input.length) - 1;
      continue;
    }
    if (ch === "/" && input[index + 1] === "/") {
      index += 2;
      while (index < input.length && input[index] !== "\n" && input[index] !== "\r") index++;
      continue;
    }
    if (ch === "/" && input[index + 1] === "*") {
      index += 2;
      while (index < input.length && !(input[index] === "*" && input[index + 1] === "/")) index++;
      if (index < input.length) index++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { start, end: index };
    }
  }
  return null;
}

function isJsNameCode(code: number): boolean {
  return code === 36 || code === 95 || code > 127
    || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function scanStaticRule(
  input: string,
  start: number,
  end: number,
): { strings: string[]; fields: StaticRuleField[] } {
  const strings: string[] = [];
  const fields: StaticRuleField[] = [];
  const remember = (value: string) => {
    if (strings.length < MAX_STATIC_RULE_STRINGS) strings.push(value);
  };
  const rememberField = (key: string, value: string) => {
    if (fields.length < MAX_STATIC_RULE_STRINGS) fields.push({ key, value });
  };

  let pos = start + 1;
  while (pos < end) {
    pos = skipJsTrivia(input, pos, end);
    if (pos >= end) break;
    const ch = input[pos];

    if (ch === "'" || ch === '"') {
      const literal = readStaticJsString(input, pos, end);
      if (!literal) {
        pos = skipJsStringRaw(input, pos, end);
        continue;
      }
      remember(literal.value);
      const after = skipJsTrivia(input, literal.next, end);
      if (input[after] !== ":") {
        pos = literal.next;
        continue;
      }
      const valueStart = skipJsTrivia(input, after + 1, end);
      if (valueStart < end && (input[valueStart] === "'" || input[valueStart] === '"')) {
        const value = readStaticJsString(input, valueStart, end);
        if (value) {
          const afterValue = skipJsTrivia(input, value.next, end);
          if (afterValue >= end || input[afterValue] === "," || input[afterValue] === "}") {
            remember(value.value);
            rememberField(literal.value, value.value);
            pos = value.next;
            continue;
          }
        }
      }
      pos = after + 1;
      continue;
    }

    if (ch === "`") {
      pos = skipTemplateRaw(input, pos, end);
      continue;
    }

    const code = ch.charCodeAt(0);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95 || code > 127) {
      let nameEnd = pos + 1;
      while (nameEnd < end && isJsNameCode(input.charCodeAt(nameEnd))) nameEnd++;
      const key = input.slice(pos, nameEnd);
      const colon = skipJsTrivia(input, nameEnd, end);
      if (input[colon] === ":") {
        const valueStart = skipJsTrivia(input, colon + 1, end);
        if (valueStart < end && (input[valueStart] === "'" || input[valueStart] === '"')) {
          const value = readStaticJsString(input, valueStart, end);
          if (value) {
            const afterValue = skipJsTrivia(input, value.next, end);
            if (afterValue >= end || input[afterValue] === "," || input[afterValue] === "}") {
              remember(value.value);
              rememberField(key, value.value);
              pos = value.next;
              continue;
            }
          }
        }
      }
      pos = nameEnd;
      continue;
    }
    pos++;
  }
  return { strings, fields };
}

function staticTvBoxCmsEndpoints(
  input: string,
  range: { start: number; end: number },
): CmsEndpoint[] {
  const { strings, fields } = scanStaticRule(input, range.start, range.end);
  const bases: URL[] = [];
  for (const field of fields) {
    if (field.key.toLowerCase() !== "host" || !/^https:\/\//i.test(field.value)) continue;
    try {
      bases.push(httpsUrl(field.value));
    } catch {
      /* Invalid static bases are ignored by the same validation as direct URLs. */
    }
  }

  const endpoints = new Map<string, CmsEndpoint>();
  const consider = (raw: string, base?: URL) => {
    if (!raw || raw.length > 4096 || /[\u0000-\u001f\u007f\\]/.test(raw)) return;
    let target: URL;
    try {
      if (/^https?:\/\//i.test(raw)) {
        if (!/^https:\/\//i.test(raw)) return;
        target = httpsUrl(raw);
      } else if (base && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
        target = httpsUrl(raw, base);
      } else {
        return;
      }
    } catch {
      return;
    }
    const endpoint = resolveCmsEndpoint(target);
    if (!endpoint) return;
    endpoints.set(endpoint.url.href, endpoint);
  };

  for (const field of fields) {
    if (/^https?:\/\//i.test(field.value)) consider(field.value);
    else for (const base of bases) consider(field.value, base);
  }
  for (const value of strings) consider(value);
  return [...endpoints.values()].slice(0, MAX_ENTRIES - 1);
}

/**
 * Recognize the common TVBox JS Spider declaration shape without evaluating
 * JavaScript. Static CMS strings are reported only as manually confirmed
 * candidates; no JavaScript expression is evaluated.
 */
function inspectTvBoxJsDocument(input: string): SourceInspection | null {
  const range = findStaticRuleRange(input);
  if (!range) return null;
  const ruleText = input.slice(range.start, range.end + 1);
  if (!TVBOX_JS_RULE_FIELD.test(ruleText)) return null;
  const titleMatch = TVBOX_JS_TITLE.exec(ruleText);
  const name = label(titleMatch?.[1] ?? titleMatch?.[2] ?? titleMatch?.[3], "TVBox JS Spider");
  const blocker = `${TVBOX_JS_BLOCKER} 主页面和管理预览不会执行该脚本。`;
  const cmsCandidates = staticTvBoxCmsEndpoints(input, range);
  const cmsEntries: SourceInspection["entries"] = cmsCandidates.map((endpoint, index) => {
    const formatName = endpoint.format === "xml" ? "XML" : "JSON";
    return {
      kind: "cms",
      name: `静态 CMS 候选 ${index + 1}`,
      url: endpoint.url.href,
      reason: `TVBox JS rule 静态声明的 MacCMS ${formatName} 地址，未执行脚本；须手动确认后再检测`,
      capability: supportedCapability("maccms", "MacCMS", "mytv"),
      manualConfirmation: true,
    };
  });
  return {
    format: "tvbox",
    name: "TVBox JS Spider",
    verificationLevel: "L2",
    entries: [{
      kind: "unsupported",
      name,
      url: "",
      reason: `需要外部运行器：已静态识别为 TVBox JS Spider 的 rule 声明。${blocker}仅做静态识别，未下载或执行外部代码。`,
      capability: blockedCapability("tvbox-js", "TVBox JS Spider", blocker),
    }, ...cmsEntries],
    warnings: [cmsEntries.length
      ? `静态提取到 ${cmsEntries.length} 个 MacCMS 候选，须手动确认后检测；主页面不会执行外部代码`
      : "单个 TVBox JS Spider 仅展示静态能力与阻塞原因，主页面不会执行外部代码"],
  };
}

/** Inspect one document only. No network, script execution, or persistence. */
export function inspectSource(
  text: string,
  baseUrl?: string,
  options: SourceInspectOptions = {},
): SourceInspection {
  if (typeof text !== "string") throw invalid("请提供订阅内容");
  if (text.length > MAX_PLAYLIST_BYTES || new TextEncoder().encode(text).byteLength > MAX_PLAYLIST_BYTES) {
    throw new HttpError(413, "subscription_too_large", "订阅内容超过 1 MiB 限制");
  }
  const input = text.trim();
  if (!input) throw invalid("请提供订阅内容");
  const base = baseUrl === undefined ? undefined : configUrl(baseUrl.trim());
  if (options.jsonMode === "strict") {
    if (input.startsWith("{") || (input.startsWith("[") && input.endsWith("]"))) {
      return inspectJson(input, base, true);
    }
  } else {
    const jsonc = normalizeJsonc(input, options.repairRawStringControls === true);
    if (jsonc !== null) {
      const candidate = jsonc.trim();
      if (candidate.startsWith("{") || (candidate.startsWith("[") && candidate.endsWith("]"))) {
        return inspectJson(candidate, base);
      }
    } else if (input.startsWith("{") || (input.startsWith("[") && input.endsWith("]"))) {
      throw invalid("订阅 JSON 注释未闭合，请检查内容");
    }
  }
  if (/^https?:\/\//i.test(input) && !/[\r\n]/.test(input)) {
    const target = configUrl(input);
    const endpoint = resolveCmsEndpoint(target);
    if (!endpoint) {
      throw invalid("未识别到可保存的 MacCMS JSON 或 XML 接口（MacCMS 仍仅支持 HTTPS 默认端口与 /provide/vod/ 路径；HTTP 地址可作为远程订阅 URL 读取）");
    }
    const name = target.hostname;
    return {
      format: "cms",
      name,
      entries: [{
        kind: "cms",
        name,
        url: endpoint.url.href,
        reason: endpoint.format === "xml" ? CMS_XML_REASON : CMS_JSON_REASON,
        capability: supportedCapability("maccms", "MacCMS", "mytv"),
      }],
      warnings: [],
    };
  }

  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(input)) {
    throw invalid("获取到的是 HTML 网页，请提供文件原文或 GitHub 文件地址");
  }
  if (/^\s*(?:export\s+default|module\.exports\s*=)\s*\{/.test(input)
      && !/export\s+const\s+meta\b/.test(input)) {
    const rule = inspectTvBoxJsDocument(input);
    if (rule) return rule;
  }
  const meta = /export|import|module\s*\.|definePlugin/.test(input) ? readHppMeta(input) : null;
  if (meta) {
    const name = label(meta.name, "HGhub 插件");
    return {
      format: "hpp", singlePlugin: true, name, verificationLevel: "L2", warnings: [],
      entries: [{
        kind: "hpp", name, url: base?.href ?? "", ...flags(meta),
        reason: `插件版本 ${label(meta.version, "未知")}，仅读取声明，未执行插件`,
        capability: supportedCapability("hpp", "HPP 1", "hpp-worker"),
      }],
    };
  }
  const tvboxJs = inspectTvBoxJsDocument(input);
  if (tvboxJs) return tvboxJs;
  if ((base && /\.[cm]?js$/i.test(base.pathname)) || /^(?:export|import)\s/.test(input)) {
    throw invalid("未识别到 HGhub 插件静态 meta 声明或 TVBox JS Spider rule 声明，请检查文件或提供清单");
  }
  // Describe the entire playlist once; media URLs stay out of the preview.
  if (/^#EXT-X-(?:TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|I-FRAME-STREAM-INF):/im.test(input)) {
    throw invalid("这是单条 HLS 流，请在 M3U 或 TXT 频道表中引用它的地址");
  }
  const { format, channels, urlCount, warnings } = parsePlaylist(input);
  let other = 0;
  for (const channel of channels) {
    for (const line of channel.lines) {
      if (/^https?:/i.test(line.url)) validateSourceUrl(line.url);
      else other++;
    }
  }
  if (other) warnings.push("另有 " + other + " 条非 HTTP(S) 线路，未计入候选线路数");
  const name = `${format.toUpperCase()} 直播列表`;
  const reason = `${channels.length} 个频道，${urlCount - other} 条线路，尚未验证播放`;
  return {
    format,
    name,
    verificationLevel: "L2",
    entries: [{
      kind: "live", name, url: base?.href ?? "", reason,
      capability: supportedCapability("live", "M3U/TXT 直播", "mytv"),
    }],
    warnings,
  };
}
