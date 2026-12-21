import { HttpError } from "./http";
import { parseMacCmsXml } from "./xml-catalog";

type CmsRow = Record<string, unknown>;

export interface CmsPayload {
  list: CmsRow[];
  pagecount?: number;
  class?: unknown[];
}

const MAX_CMS_BYTES = 1024 * 1024;
const MAX_CLONE_DEPTH = 32;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function invalidCms(message = "MacCMS 数据格式不正确"): HttpError {
  return new HttpError(422, "invalid_cms", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function assertSize(text: string): void {
  if (typeof text !== "string") throw invalidCms("请提供 MacCMS 文本");
  if (text.length > MAX_CMS_BYTES || new TextEncoder().encode(text).byteLength > MAX_CMS_BYTES) {
    throw new HttpError(413, "cms_too_large", "MacCMS 响应超过 1 MiB 限制");
  }
}

function asPagecount(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function cloneSafe(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (depth >= MAX_CLONE_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => cloneSafe(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const output: CmsRow = {};
  for (const key of Object.keys(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const cloned = cloneSafe(value[key], depth + 1);
    if (cloned !== undefined) output[key] = cloned;
  }
  return output;
}

function parseJson(input: string): CmsPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw invalidCms("MacCMS JSON 格式错误");
  }
  if (!isRecord(parsed)) throw invalidCms("MacCMS JSON 顶层必须是对象");
  if (parsed.list !== undefined && !Array.isArray(parsed.list)) {
    throw invalidCms("MacCMS JSON 的 list 必须是数组");
  }
  const classRows = Array.isArray(parsed.class)
    ? parsed.class.map((item) => cloneSafe(item)).filter((item) => item !== undefined)
    : undefined;
  if (parsed.list === undefined && classRows === undefined) {
    throw invalidCms("MacCMS JSON 缺少影片列表或分类列表");
  }
  const list: CmsRow[] = [];
  if (Array.isArray(parsed.list)) {
    for (const item of parsed.list) {
      if (!isRecord(item)) continue;
      const cloned = cloneSafe(item);
      if (isRecord(cloned)) list.push(cloned);
    }
  }
  const pagecount = asPagecount(parsed.pagecount);
  return {
    list,
    ...(pagecount !== undefined ? { pagecount } : {}),
    ...(classRows !== undefined ? { class: classRows } : {}),
  };
}

/**
 * XML detection and playback share the single bounded strict parser in
 * xml-catalog.ts. This keeps root-node, entity and dl/dd semantics identical
 * and avoids a second regex-based pre-scan that could backtrack on hostile
 * comment/CDATA input.
 */
function parseXml(input: string): CmsPayload {
  const parsed = parseMacCmsXml(input);
  const list: CmsRow[] = parsed.videos.map((video) => ({ ...video }));
  const classRows = parsed.categories.length
    ? parsed.categories.map((category) => ({
      type_id: category.id,
      type_name: category.name,
      ...(category.parentId ? { type_pid: category.parentId } : {}),
    }))
    : undefined;
  const includePageCount = parsed.pagination.pageCount !== 1 || list.length > 0;
  return {
    list,
    ...(includePageCount ? { pagecount: parsed.pagination.pageCount } : {}),
    ...(classRows !== undefined ? { class: classRows } : {}),
  };
}

/** Parse one MacCMS JSON or XML response without fetching entities or executing code. */
export function parseCms(text: string): CmsPayload {
  assertSize(text);
  const input = text.replace(/^\uFEFF/, "").trim();
  if (!input) throw invalidCms("MacCMS 响应为空");
  if (input.startsWith("{")) return parseJson(input);
  if (input.startsWith("<")) return parseXml(input);
  throw invalidCms("MacCMS 响应既不是 JSON 也不是 XML");
}
