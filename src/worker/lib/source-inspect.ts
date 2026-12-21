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
const CMS_REASON = "MacCMS JSON 候选，尚未验证搜索和播放";
/** Recognize the API path before any network request. XML stays unsupported. */
export function isCmsEndpoint(target: URL): boolean {
  return /\/provide\/vod(?:\/at\/(?:json|xml))?\/?$/i.test(target.pathname);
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

function isXml(url: URL): boolean {
  return /(?:\.xml|\/at\/xml)\/?$/i.test(url.pathname)
    || url.searchParams.get("at")?.toLowerCase() === "xml";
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
  if (section === "sites" || section === "lives") {
    if (row.type === 3 || row.type === "3" || /^(?:csp_|proxy:)|\.(?:js|jar|py)(?:[?#;]|$)/i.test(address)) {
      return unsupported(name, "依赖 Spider 或脚本运行环境");
    }
    if (section === "sites" && !declaredCms && row.type !== 1 && row.type !== "1") {
      return unsupported(name, row.type === 0 || row.type === "0" ? "暂不支持 XML 采集接口" : "暂不支持此站点类型");
    }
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
    case "sites":
      if (isXml(target)) return unsupported(name, "暂不支持 XML 采集接口");
      if (!declaredCms && !isCmsEndpoint(target)) {
        return unsupported(name, "无法确认是直连 MacCMS JSON 接口");
      }
      return { kind: "cms", name, url, reason: CMS_REASON };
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
  if (!sections.length) {
    if (data.type !== "cms") throw invalid("没有识别到支持的订阅结构");
    const entry = inspectEntry("sites", data, base, true);
    return { format: "cms", name: entry.name, entries: [entry], warnings: [] };
  }

  const format = sections.includes("urls") || sections.includes("storeHouse") ? "multi"
    : sections.includes("sites") || sections.includes("lives") ? "tvbox" : "hpp";
  const name = label(data.name, { multi: "多仓订阅", tvbox: "TVBox / 影视仓", hpp: "HGhub 插件清单" }[format]);
  const entries: SourceInspection["entries"] = [];
  const seen = new Set<string>();
  let total = 0;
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
    if (!isCmsEndpoint(target) || isXml(target)) throw invalid("未识别到直连 MacCMS JSON 接口");
    const name = target.hostname;
    return { format: "cms", name, entries: [{ kind: "cms", name, url: target.href, reason: CMS_REASON }], warnings: [] };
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
