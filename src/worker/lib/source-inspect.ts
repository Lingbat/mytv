import { readHppMeta } from "./hpp-meta";
import { HttpError } from "./http";
import { MAX_PLAYLIST_BYTES, parsePlaylist } from "./playlist";
import { validateSourceUrl } from "./safe-fetch";

type Row = Record<string, unknown>;
type Section = "urls" | "storeHouse" | "sites" | "lives" | "plugins";
type Kind = "cms" | "live" | "subscription" | "hpp" | "unsupported";
export interface SourceInspection {
  format: "cms" | "multi" | "tvbox" | "hpp" | "m3u" | "txt";
  name: string;
  entries: Array<{
    kind: Kind; name: string; url: string; reason: string;
    id?: string; enabled?: boolean; mature?: boolean;
  }>;
  singlePlugin?: boolean;
  rawUrl?: string;
  warnings: string[];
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

function httpsUrl(value: string, base?: URL): URL {
  if (!value || value.length > 4096 || /[\u0000-\u001f\\]/.test(value)) {
    throw invalid("地址无效");
  }
  let parsed: URL;
  try {
    parsed = new URL(value, base);
  } catch {
    throw invalid("地址无效，相对路径需要 HTTPS 订阅地址");
  }
  const url = validateSourceUrl(parsed.href);
  if (url.protocol !== "https:") throw invalid("只接受 HTTPS 订阅和接口地址");
  url.hash = "";
  return url;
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

function dependencyDetail(address: string): string | null {
  const lower = address.toLowerCase();
  if (/;md5;/i.test(address)) {
    return "地址带有 ;md5; 包装或伪装后缀，可能是 TVBox/影视仓远程依赖包";
  }
  if (/\.(?:js|mjs|cjs)(?:[?#;]|$)/i.test(lower)) {
    return "地址以 .js/.mjs/.cjs 结尾，可能是 JavaScript 脚本依赖";
  }
  if (/\.jar(?:[?#;]|$)/i.test(lower)) {
    return "地址以 .jar 结尾，可能与 JAR 类 Spider 有关";
  }
  if (/\.py(?:[?#;]|$)/i.test(lower)) {
    return "地址以 .py 结尾，可能是 Python 脚本依赖";
  }
  return null;
}

function dependencyReason(row: Row, address: string, section: Section): string | null {
  if (section !== "sites" && section !== "lives") return null;
  const type = row.type;
  const spiderType = type === 3 || type === "3" || type === 4 || type === "4";
  const cspEntry = /^csp_/i.test(address);
  const proxyEntry = /^proxy:/i.test(address);
  const detail = dependencyDetail(address);
  if (!spiderType && !cspEntry && !proxyEntry && !detail) return null;
  if (proxyEntry) {
    return "需要外部运行器：proxy: 直播地址需要外部代理或协议解析器；仅做静态识别，未连接或执行。";
  }
  if (spiderType || cspEntry) {
    const declared = type === 4 || type === "4"
      ? "type: 4 声明为远程 Spider/站点类型"
      : type === 3 || type === "3"
        ? "type: 3 声明为 Spider/脚本站点"
        : "";
    const source = declared && cspEntry
      ? `${declared}，且使用 csp_ 入口`
      : declared || "csp_ 是 Spider 入口标识";
    const observed = detail
      ? `${detail}，但不能仅凭扩展名或包装后缀确认具体运行时`
      : "具体运行时需由兼容运行器确认";
    return `需要外部运行器：${source}，${observed}；仅做静态识别，未下载或执行外部代码。`;
  }
  if (detail) {
    return `需要外部运行器：${detail}，但不能仅凭扩展名或包装后缀确认具体运行时；仅做静态识别，未下载或执行外部代码。`;
  }
  return null;
}

function spiderDependencyReason(address: string): string {
  const observed = dependencyDetail(address);
  const detail = observed
    ? `${observed}，但不能仅凭扩展名或包装后缀确认具体运行时`
    : "具体运行时需由兼容运行器确认";
  return `需要外部运行器：顶层 spider 声明了共享 Spider/脚本依赖，${detail}；仅做静态识别，未下载或执行外部代码。`;
}

function unsupported(name: string, reason: string) {
  return { kind: "unsupported" as const, name, url: "", reason };
}

function inspectEntry(section: Section, item: unknown, base?: URL, declaredCms = false): SourceInspection["entries"][number] {
  const row = record(item);
  const name = label(row.name ?? row.sourceName ?? row.key ?? row.id, "未命名来源");
  const raw = section === "sites" ? row.api
    : typeof item === "string" ? item : row.url ?? row.sourceUrl;
  const address = typeof raw === "string" ? raw.trim() : "";
  const dependency = dependencyReason(row, address, section);
  if (dependency) return unsupported(name, dependency);
  if (section === "sites" && !declaredCms && row.type !== 1 && row.type !== "1"
    && row.type !== 0 && row.type !== "0") {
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
    target = httpsUrl(address, base);
    if (section === "plugins") target = inspectionUrl(target);
  } catch (error) {
    if (error instanceof HttpError) return unavailable(error.message);
    throw error;
  }
  const url = target.href;
  switch (section) {
    case "urls":
    case "storeHouse":
      return { kind: "subscription", name, url, reason: "子订阅，需单独分析" };
    case "plugins":
      return { kind: "hpp", name, url, reason: hppStatus, ...flags(row) };
    case "lives":
      return { kind: "live", name, url, reason: "直播列表候选，需预览频道" };
    case "sites": {
      const endpoint = resolveCmsEndpoint(target);
      if (row.type === 0 || row.type === "0") {
        if (!endpoint || endpoint.format !== "xml") {
          return unsupported(name, "Type 0 站点需提供显式 XML 接口：/provide/vod/at/xml/、?at=xml 或 ?format=xml");
        }
      }
      if (endpoint) {
        return {
          kind: "cms",
          name,
          url: endpoint.url.href,
          reason: endpoint.format === "xml" ? CMS_XML_REASON : CMS_JSON_REASON,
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

function inspectJson(text: string, base?: URL): SourceInspection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("订阅 JSON 格式错误，请检查内容");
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
  const spiderEntry = spider
    ? { kind: "unsupported" as const, name: "Spider 运行器", url: "", reason: spiderDependencyReason(spider) }
    : null;
  if (!sections.length) {
    if (data.type !== "cms") {
      if (spiderEntry) {
        return {
          format: "tvbox",
          name: label(data.name, "TVBox / 影视仓"),
          entries: [spiderEntry],
          warnings: [],
        };
      }
      throw invalid("没有识别到支持的订阅结构");
    }
    const entry = inspectEntry("sites", data, base, true);
    return { format: "cms", name: entry.name, entries: [entry], warnings: [] };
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
      const entry = inspectEntry(section, item, base);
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
  return { format, name, entries, warnings };
}

/** Inspect one document only. No network, script execution, or persistence. */
export function inspectSource(text: string, baseUrl?: string): SourceInspection {
  if (typeof text !== "string") throw invalid("请提供订阅内容");
  if (text.length > MAX_PLAYLIST_BYTES || new TextEncoder().encode(text).byteLength > MAX_PLAYLIST_BYTES) {
    throw new HttpError(413, "subscription_too_large", "订阅内容超过 1 MiB 限制");
  }
  const input = text.trim();
  if (!input) throw invalid("请提供订阅内容");
  const base = baseUrl === undefined ? undefined : httpsUrl(baseUrl.trim());
  if (input.startsWith("{") || (input.startsWith("[") && input.endsWith("]"))) return inspectJson(input, base);
  if (/^https?:\/\//i.test(input) && !/[\r\n]/.test(input)) {
    const target = httpsUrl(input);
    const endpoint = resolveCmsEndpoint(target);
    if (!endpoint) throw invalid("未识别到可保存的 MacCMS JSON 或 XML 接口（仅支持 HTTPS 默认端口与 /provide/vod/ 路径）");
    const name = target.hostname;
    return {
      format: "cms",
      name,
      entries: [{
        kind: "cms",
        name,
        url: endpoint.url.href,
        reason: endpoint.format === "xml" ? CMS_XML_REASON : CMS_JSON_REASON,
      }],
      warnings: [],
    };
  }

  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(input)) {
    throw invalid("获取到的是 HTML 网页，请提供文件原文或 GitHub 文件地址");
  }
  const meta = /export|import|module\s*\.|definePlugin/.test(input) ? readHppMeta(input) : null;
  if (meta) {
    const name = label(meta.name, "HGhub 插件");
    return {
      format: "hpp", singlePlugin: true, name, warnings: [],
      entries: [{ kind: "hpp", name, url: base?.href ?? "", ...flags(meta),
        reason: `插件版本 ${label(meta.version, "未知")}，仅读取声明，未执行插件` }],
    };
  }
  if ((base && /\.[cm]?js$/i.test(base.pathname)) || /^(?:export|import)\s/.test(input)) {
    throw invalid("未识别到 HGhub 插件的静态 meta 声明，请检查文件或提供插件清单");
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
  return { format, name, entries: [{ kind: "live", name, url: base?.href ?? "", reason }], warnings };
}
