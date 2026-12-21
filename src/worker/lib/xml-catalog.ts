import { HttpError } from "./http";
import { isSupportedXmlEncodingLabel } from "./text-encoding";
import {
  safeFetchText,
  validateSourceUrl,
  type SafeFetchOptions,
  type SafeFetchResult,
} from "./safe-fetch";

/** Hard limits for MacCMS XML input and extracted catalogue data. */
export const XML_CATALOG_MAX_BYTES = 1024 * 1024;
export const XML_CATALOG_MAX_DEPTH = 64;
export const XML_CATALOG_MAX_NODES = 20_000;
export const XML_CATALOG_MAX_VIDEOS = 500;
export const XML_CATALOG_MAX_CATEGORIES = 500;
export const XML_CATALOG_MAX_PLAY_GROUPS = 64;
export const XML_CATALOG_FETCH_TIMEOUT_MS = 6_000;
export const XML_CATALOG_MAX_COMMENTS = 256;
export const XML_CATALOG_MAX_COMMENT_LENGTH = 8_192;
export const XML_CATALOG_MAX_CDATA_BLOCKS = 512;
export const XML_CATALOG_MAX_CDATA_LENGTH = 262_144;

const XML_CATALOG_MAX_ATTRIBUTES = 32;
const XML_CATALOG_MAX_NAME_LENGTH = 64;
const XML_CATALOG_MAX_ATTRIBUTE_LENGTH = 4096;
const XML_CATALOG_MAX_RAW_FIELD_LENGTH = 262_144;
const XML_CATALOG_MAX_PAGE = 100_000;
const XML_CATALOG_MAX_PAGE_COUNT = 100_000;
const XML_CATALOG_MAX_PAGE_SIZE = 5_000;
const XML_CATALOG_MAX_RECORD_COUNT = 1_000_000_000;
const XML_CATALOG_MAX_PARAM_LENGTH = 512;
const XML_CATALOG_MAX_SEARCH_LENGTH = 80;
const XML_CATALOG_MAX_IDS = 50;
const XML_CATALOG_MAX_COMMENT_TOTAL = 65_536;
const XML_CATALOG_MAX_CDATA_TOTAL = 262_144;

const FIELD_LIMITS = {
  vod_id: 32,
  vod_name: 200,
  type_id: 32,
  type_name: 80,
  vod_pic: 1_000,
  vod_pic_slide: 1_000,
  vod_actor: 1_000,
  vod_director: 500,
  vod_year: 16,
  vod_area: 100,
  vod_lang: 60,
  vod_remarks: 200,
  vod_content: 16_384,
  vod_score: 32,
  vod_douban_score: 32,
  vod_time: 64,
  vod_play_from: 1_024,
  vod_play_url: 131_072,
  category_name: 80,
  catalogue_name: 120,
  play_flag: 64,
} as const;

const WARNING_FIELD_TRUNCATED = "部分字段超过长度上限，已截断";
const WARNING_VIDEOS_TRUNCATED = "影片数量超过 500，已截断";
const WARNING_CATEGORIES_TRUNCATED = "分类数量超过 500，已截断";
const WARNING_PLAY_GROUPS_TRUNCATED = "播放线路数量超过 64，已截断";

const UNSAFE_XML_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const EXTERNAL_REFERENCE_ATTRIBUTES = new Set(["href", "src"]);
const XML_DECLARATION_ATTRIBUTES = new Set(["version", "encoding", "standalone"]);

const SAFE_QUERY_KEYS = new Set([
  "at",
  "format",
  "ac",
  "pg",
  "t",
  "wd",
  "ids",
  "h",
  "by",
  "order",
  "class",
  "year",
  "area",
  "lang",
  "letter",
]);
const SAFE_QUERY_ORDER = [
  "ac",
  "pg",
  "t",
  "wd",
  "ids",
  "h",
  "by",
  "order",
  "class",
  "year",
  "area",
  "lang",
  "letter",
] as const;
const LIST_ACTIONS = new Set(["list", "videolist", "detail"]);

const VIDEO_FIELDS: ReadonlyArray<readonly [keyof typeof FIELD_LIMITS, readonly string[]]> = [
  ["vod_id", ["id", "vod_id"]],
  ["vod_name", ["name", "vod_name"]],
  ["type_id", ["tid", "type_id"]],
  ["type_name", ["type", "type_name"]],
  ["vod_pic", ["pic", "vod_pic"]],
  ["vod_pic_slide", ["pic_slide", "vod_pic_slide"]],
  ["vod_actor", ["actor", "vod_actor"]],
  ["vod_director", ["director", "vod_director"]],
  ["vod_year", ["year", "vod_year"]],
  ["vod_area", ["area", "vod_area"]],
  ["vod_lang", ["lang", "vod_lang"]],
  ["vod_content", ["des", "descr", "vod_content"]],
  ["vod_score", ["score", "vod_score"]],
  ["vod_douban_score", ["douban_score", "vod_douban_score"]],
  ["vod_time", ["last", "vod_time"]],
];

const INVALID_XML_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
const INVALID_PARAM_CHARACTERS = /[\u0000-\u001F\u007F]/;
const INVALID_CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]+/gu;

export type XmlCatalogParams = Record<string, string | number | undefined>;

export interface XmlCatalogCategory {
  id: string;
  name: string;
  parentId: string;
}

export interface XmlCatalogPagination {
  page: number;
  pageCount: number;
  pageSize: number;
  recordCount: number;
}

export interface ParsedXmlCatalogue {
  format: "xml";
  kind: "list" | "detail" | "categories";
  name?: string;
  pagination: XmlCatalogPagination;
  categories: XmlCatalogCategory[];
  videos: Array<Record<string, string>>;
  warnings: string[];
}

export interface XmlCatalogueFetchDeps {
  /** Injectable alternative to the production safeFetchText implementation. */
  safeFetchText?: (url: string, options: SafeFetchOptions) => Promise<SafeFetchResult>;
  /** Bounded to 1..12 seconds; defaults to 6 seconds. */
  timeoutMs?: number;
  /** Bounded to 1..1 MiB; defaults to the full 1 MiB XML limit. */
  maxBytes?: number;
}

interface ParsedXmlNode {
  name: string;
  lower: string;
  attrs: Map<string, string>;
  children: ParsedXmlNode[];
  text: string;
  textTruncated: boolean;
}

interface ParseState {
  warnings: Set<string>;
  nodes: number;
  comments: number;
  commentLength: number;
  cdataBlocks: number;
  cdataLength: number;
}

function invalidCatalogUrl(message = "只接受不含凭据的 HTTPS MacCMS XML 接口地址"): HttpError {
  return new HttpError(400, "invalid_xml_catalog_url", message);
}

function invalidCatalogParams(message = "MacCMS XML 查询参数无效"): HttpError {
  return new HttpError(400, "invalid_xml_catalog_params", message);
}

function xmlError(status: number, code: string, message: string): HttpError {
  return new HttpError(status, code, message);
}

function malformedXml(message = "MacCMS XML 格式错误"): HttpError {
  return xmlError(422, "xml_malformed", message);
}

function invalidXmlEntity(message = "XML 包含不受支持或无效的实体引用"): HttpError {
  return xmlError(422, "xml_entity_rejected", message);
}

function byteLengthExceeds(text: string, limit: number): boolean {
  if (text.length > limit) return true;
  return new TextEncoder().encode(text).byteLength > limit;
}

function skipXmlWhitespace(input: string, start: number): number {
  let pos = start;
  while (pos < input.length) {
    const char = input[pos];
    if (char !== " " && char !== "\t" && char !== "\n" && char !== "\r") break;
    pos += 1;
  }
  return pos;
}

function isXmlWhitespaceOnly(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char !== " " && char !== "\t" && char !== "\n" && char !== "\r") return false;
  }
  return true;
}

function isValidXmlCodePoint(codePoint: number): boolean {
  return codePoint === 0x9
    || codePoint === 0xa
    || codePoint === 0xd
    || (codePoint >= 0x20 && codePoint <= 0xd7ff)
    || (codePoint >= 0xe000 && codePoint <= 0xfffd)
    || (codePoint >= 0x10000 && codePoint <= 0x10ffff);
}

function validateXmlCharacters(value: string): void {
  if (INVALID_XML_CHARACTERS.test(value)) throw malformedXml();
}

/** Decode only XML 1.0 predefined entities and valid numeric character references. */
function decodeXmlEntities(value: string): string {
  if (!value.includes("&")) {
    validateXmlCharacters(value);
    return value;
  }
  let output = "";
  let pos = 0;
  while (pos < value.length) {
    const amp = value.indexOf("&", pos);
    if (amp < 0) {
      const tail = value.slice(pos);
      validateXmlCharacters(tail);
      output += tail;
      break;
    }
    const literal = value.slice(pos, amp);
    validateXmlCharacters(literal);
    output += literal;
    const semicolon = value.indexOf(";", amp + 1);
    if (semicolon < 0 || semicolon - amp > 16) throw invalidXmlEntity();
    const reference = value.slice(amp + 1, semicolon);
    switch (reference) {
      case "amp":
        output += "&";
        break;
      case "lt":
        output += "<";
        break;
      case "gt":
        output += ">";
        break;
      case "quot":
        output += '"';
        break;
      case "apos":
        output += "'";
        break;
      default: {
        let codePoint: number;
        if (/^#x[0-9a-f]{1,8}$/i.test(reference)) {
          codePoint = Number.parseInt(reference.slice(2), 16);
        } else if (/^#[0-9]{1,8}$/.test(reference)) {
          codePoint = Number.parseInt(reference.slice(1), 10);
        } else {
          throw invalidXmlEntity();
        }
        if (!isValidXmlCodePoint(codePoint)) throw invalidXmlEntity();
        output += String.fromCodePoint(codePoint);
      }
    }
    pos = semicolon + 1;
  }
  return output;
}

function isXmlNameStart(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || code === 0x5f;
}

function isXmlNameChar(char: string | undefined): boolean {
  if (!char) return false;
  if (isXmlNameStart(char)) return true;
  const code = char.charCodeAt(0);
  return (code >= 0x30 && code <= 0x39)
    || code === 0x2e
    || code === 0x2d
    || code === 0x3a;
}

function assertSafeMarkupName(name: string, attribute = false): void {
  const local = name.slice(name.lastIndexOf(":") + 1).toLowerCase();
  if (UNSAFE_XML_NAMES.has(local)) {
    throw xmlError(422, "xml_unsafe_name", "XML 包含不安全的标签或属性名");
  }
  if (local === "include") {
    throw xmlError(422, "xml_external_reference", "不允许 XML 外部包含引用");
  }
  if (attribute && EXTERNAL_REFERENCE_ATTRIBUTES.has(local)) {
    throw xmlError(422, "xml_external_reference", "不允许 XML 外部引用属性");
  }
}

function parseXmlName(input: string, start: number): { name: string; pos: number } {
  if (!isXmlNameStart(input[start])) throw malformedXml();
  let pos = start + 1;
  while (pos < input.length && isXmlNameChar(input[pos])) pos += 1;
  if (pos - start > XML_CATALOG_MAX_NAME_LENGTH) {
    throw xmlError(422, "xml_limit_exceeded", "XML 标签或属性名超过长度上限");
  }
  const name = input.slice(start, pos);
  assertSafeMarkupName(name);
  return { name, pos };
}

function parseQuotedValue(
  input: string,
  start: number,
  allowEntities: boolean,
): { value: string; pos: number } {
  const quote = input[start];
  if (quote !== '"' && quote !== "'") throw malformedXml();
  let pos = start + 1;
  while (pos < input.length) {
    const char = input[pos];
    if (char === quote) {
      const raw = input.slice(start + 1, pos);
      validateXmlCharacters(raw);
      if (raw.length > XML_CATALOG_MAX_ATTRIBUTE_LENGTH) {
        throw xmlError(422, "xml_limit_exceeded", "XML 属性值超过长度上限");
      }
      return {
        value: allowEntities ? decodeXmlEntities(raw) : raw,
        pos: pos + 1,
      };
    }
    if (char === "<" || (!allowEntities && char === "&")) throw malformedXml();
    pos += 1;
  }
  throw malformedXml();
}

function validateXmlDeclaration(content: string): void {
  if (!/^xml(?:\s|$)/.test(content)) {
    throw xmlError(422, "xml_processing_instruction_forbidden", "不允许 XML 处理指令");
  }
  if (content.length > 512) {
    throw xmlError(422, "xml_limit_exceeded", "XML 声明超过长度上限");
  }
  const seen = new Map<string, string>();
  let pos = 3;
  while (pos < content.length) {
    const whitespaceStart = pos;
    pos = skipXmlWhitespace(content, pos);
    if (pos === whitespaceStart) throw malformedXml();
    if (pos >= content.length) break;
    const parsedName = parseXmlName(content, pos);
    const name = parsedName.name.toLowerCase();
    if (!XML_DECLARATION_ATTRIBUTES.has(name) || seen.has(name)) throw malformedXml();
    pos = skipXmlWhitespace(content, parsedName.pos);
    if (content[pos] !== "=") throw malformedXml();
    pos = skipXmlWhitespace(content, pos + 1);
    const parsedValue = parseQuotedValue(content, pos, false);
    seen.set(name, parsedValue.value);
    pos = parsedValue.pos;
  }
  const version = seen.get("version");
  if (!version || !/^1\.[01]$/.test(version)) throw malformedXml();
  const encoding = seen.get("encoding");
  if (encoding && !/^[A-Za-z][A-Za-z0-9._-]{0,31}$/.test(encoding)) throw malformedXml();
  if (encoding && !isSupportedXmlEncodingLabel(encoding)) {
    throw xmlError(422, "unsupported_text_encoding", "XML 声明了不支持的文本编码");
  }
  const standalone = seen.get("standalone");
  if (standalone && standalone !== "yes" && standalone !== "no") throw malformedXml();
}

function parseTagAttributes(
  input: string,
  start: number,
): { attrs: Map<string, string>; selfClosing: boolean; pos: number } {
  const attrs = new Map<string, string>();
  let pos = start;
  for (;;) {
    const whitespaceStart = pos;
    pos = skipXmlWhitespace(input, pos);
    const hadWhitespace = pos > whitespaceStart;
    if (pos >= input.length) throw malformedXml();
    if (input[pos] === ">") return { attrs, selfClosing: false, pos: pos + 1 };
    if (input[pos] === "/") {
      if (input[pos + 1] !== ">") throw malformedXml();
      return { attrs, selfClosing: true, pos: pos + 2 };
    }
    if (!hadWhitespace) throw malformedXml();
    if (attrs.size >= XML_CATALOG_MAX_ATTRIBUTES) {
      throw xmlError(422, "xml_limit_exceeded", "XML 标签属性数量超过安全上限");
    }
    const parsedName = parseXmlName(input, pos);
    assertSafeMarkupName(parsedName.name, true);
    if (attrs.has(parsedName.name)) throw malformedXml();
    pos = skipXmlWhitespace(input, parsedName.pos);
    if (input[pos] !== "=") throw malformedXml();
    pos = skipXmlWhitespace(input, pos + 1);
    const parsedValue = parseQuotedValue(input, pos, true);
    attrs.set(parsedName.name, parsedValue.value.replace(/[\t\n\r]/g, " "));
    pos = parsedValue.pos;
  }
}

function appendNodeText(node: ParsedXmlNode, value: string, state: ParseState): void {
  if (!value) return;
  const remaining = XML_CATALOG_MAX_RAW_FIELD_LENGTH - node.text.length;
  if (remaining <= 0) {
    node.textTruncated = true;
    state.warnings.add(WARNING_FIELD_TRUNCATED);
    return;
  }
  if (value.length > remaining) {
    node.text += value.slice(0, remaining);
    node.textTruncated = true;
    state.warnings.add(WARNING_FIELD_TRUNCATED);
  } else {
    node.text += value;
  }
}

function parseXmlTree(input: string, state: ParseState): ParsedXmlNode {
  let pos = 0;
  let root: ParsedXmlNode | null = null;
  let rootClosed = false;
  const stack: ParsedXmlNode[] = [];

  pos = skipXmlWhitespace(input, pos);
  if (input.startsWith("<?", pos)) {
    const end = input.indexOf("?>", pos + 2);
    if (end < 0) throw malformedXml();
    validateXmlDeclaration(input.slice(pos + 2, end));
    pos = end + 2;
  }

  while (pos < input.length) {
    if (stack.length === 0) {
      const next = skipXmlWhitespace(input, pos);
      if (next >= input.length) break;
      pos = next;
    }

    if (input[pos] !== "<") {
      const nextTag = input.indexOf("<", pos);
      const end = nextTag < 0 ? input.length : nextTag;
      const raw = input.slice(pos, end);
      if (stack.length === 0) {
        if (!isXmlWhitespaceOnly(raw)) throw malformedXml("MacCMS XML 根节点外不能包含文本");
      } else {
        validateXmlCharacters(raw);
        if (raw.includes("]]>")) throw malformedXml();
        appendNodeText(stack[stack.length - 1], decodeXmlEntities(raw), state);
      }
      pos = end;
      continue;
    }

    if (input.startsWith("<!--", pos)) {
      const end = input.indexOf("-->", pos + 4);
      if (end < 0) throw malformedXml("XML 注释未闭合");
      const length = end - (pos + 4);
      if (
        state.comments >= XML_CATALOG_MAX_COMMENTS
        || length > XML_CATALOG_MAX_COMMENT_LENGTH
        || state.commentLength + length > XML_CATALOG_MAX_COMMENT_TOTAL
      ) {
        throw xmlError(422, "xml_limit_exceeded", "XML 注释数量或长度超过安全上限");
      }
      state.comments += 1;
      state.commentLength += length;
      const body = input.slice(pos + 4, end);
      if (body.includes("--") || body.endsWith("-")) throw malformedXml();
      validateXmlCharacters(body);
      pos = end + 3;
      continue;
    }

    if (input.startsWith("<![CDATA[", pos)) {
      if (stack.length === 0) throw malformedXml();
      const end = input.indexOf("]]>", pos + 9);
      if (end < 0) throw malformedXml("XML CDATA 未闭合");
      const length = end - (pos + 9);
      if (
        state.cdataBlocks >= XML_CATALOG_MAX_CDATA_BLOCKS
        || length > XML_CATALOG_MAX_CDATA_LENGTH
        || state.cdataLength + length > XML_CATALOG_MAX_CDATA_TOTAL
      ) {
        throw xmlError(422, "xml_limit_exceeded", "XML CDATA 数量或长度超过安全上限");
      }
      state.cdataBlocks += 1;
      state.cdataLength += length;
      const body = input.slice(pos + 9, end);
      validateXmlCharacters(body);
      appendNodeText(stack[stack.length - 1], body, state);
      pos = end + 3;
      continue;
    }

    if (input.startsWith("<?", pos)) {
      throw xmlError(422, "xml_processing_instruction_forbidden", "不允许 XML 处理指令");
    }

    if (input.startsWith("<!", pos)) {
      const declaration = input.slice(pos, pos + 16).toLowerCase();
      if (/^<!doctype(?:\s|\[|>)/.test(declaration)) {
        throw xmlError(422, "xml_doctype_forbidden", "不允许 XML DOCTYPE 声明");
      }
      if (/^<!entity(?:\s|>)/.test(declaration)) {
        throw xmlError(422, "xml_entity_forbidden", "不允许 XML ENTITY 声明");
      }
      throw xmlError(422, "xml_declaration_forbidden", "不允许未支持的 XML 声明");
    }

    if (input.startsWith("</", pos)) {
      if (stack.length === 0) throw malformedXml();
      if (!isXmlNameStart(input[pos + 2])) throw malformedXml();
      const parsedName = parseXmlName(input, pos + 2);
      const afterName = skipXmlWhitespace(input, parsedName.pos);
      if (input[afterName] !== ">") throw malformedXml();
      if (stack[stack.length - 1].name !== parsedName.name) throw malformedXml("XML 标签未正确闭合");
      stack.pop();
      if (stack.length === 0) rootClosed = true;
      pos = afterName + 1;
      continue;
    }

    if (!stack.length && rootClosed) throw malformedXml("XML 只能包含一个根节点");
    if (!isXmlNameStart(input[pos + 1])) throw malformedXml();
    const parsedName = parseXmlName(input, pos + 1);
    const parsedAttributes = parseTagAttributes(input, parsedName.pos);
    state.nodes += 1;
    if (state.nodes > XML_CATALOG_MAX_NODES) {
      throw xmlError(422, "xml_node_limit_exceeded", "XML 节点数量超过安全上限");
    }
    const depth = stack.length + 1;
    if (depth > XML_CATALOG_MAX_DEPTH) {
      throw xmlError(422, "xml_depth_exceeded", "XML 嵌套层级超过安全上限");
    }
    const node: ParsedXmlNode = {
      name: parsedName.name,
      lower: parsedName.name.toLowerCase(),
      attrs: parsedAttributes.attrs,
      children: [],
      text: "",
      textTruncated: false,
    };
    if (stack.length > 0) stack[stack.length - 1].children.push(node);
    else root = node;
    if (!parsedAttributes.selfClosing) stack.push(node);
    else if (stack.length === 0) rootClosed = true;
    pos = parsedAttributes.pos;
  }

  if (stack.length > 0) throw malformedXml("MacCMS XML 标签未闭合");
  if (!root) throw malformedXml("MacCMS XML 缺少根节点");
  return root;
}

function getAttribute(node: ParsedXmlNode, names: readonly string[]): string {
  // Alias priority follows the caller's whitelist order, not XML attr order.
  for (const name of names) {
    const wanted = name.toLowerCase();
    for (const [key, value] of node.attrs) {
      if (key.toLowerCase() === wanted) return value;
    }
  }
  return "";
}

function directChildren(node: ParsedXmlNode, names: readonly string[]): ParsedXmlNode[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return node.children.filter((child) => wanted.has(child.lower));
}

function collectNodeText(
  node: ParsedXmlNode,
  state: ParseState,
  limit = XML_CATALOG_MAX_RAW_FIELD_LENGTH,
): { text: string; truncated: boolean } {
  const localName = node.lower.slice(node.lower.lastIndexOf(":") + 1);
  if (localName === "script" || localName === "style") return { text: "", truncated: false };
  if (node.children.length === 0) {
    if (node.textTruncated) state.warnings.add(WARNING_FIELD_TRUNCATED);
    return {
      text: node.text.slice(0, limit),
      truncated: node.textTruncated || node.text.length > limit,
    };
  }

  const pieces: string[] = [];
  let total = 0;
  let truncated = node.textTruncated;
  const addPiece = (raw: string): void => {
    const piece = raw.trim();
    if (!piece) return;
    const separator = pieces.length > 0 ? 1 : 0;
    const remaining = limit - total - separator;
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    if (piece.length > remaining) {
      pieces.push(piece.slice(0, remaining));
      total += separator + remaining;
      truncated = true;
    } else {
      pieces.push(piece);
      total += separator + piece.length;
    }
  };
  addPiece(node.text);
  for (const child of node.children) {
    if (total >= limit) {
      truncated = true;
      break;
    }
    const nested = collectNodeText(child, state, limit - total);
    if (nested.truncated) truncated = true;
    addPiece(nested.text);
  }
  if (truncated) state.warnings.add(WARNING_FIELD_TRUNCATED);
  return { text: pieces.join(" "), truncated };
}

function truncateCodePoints(value: string, limit: number): { value: string; truncated: boolean } {
  if (value.length <= limit) return { value, truncated: false };
  const points = Array.from(value);
  if (points.length <= limit) return { value, truncated: false };
  return { value: points.slice(0, limit).join(""), truncated: true };
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,8}|#[0-9]{1,8}|amp|lt|gt|quot|apos|nbsp);/gi, (match, raw: string) => {
    const lower = raw.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "nbsp") return " ";
    const codePoint = lower.startsWith("#x")
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10);
    return isValidXmlCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
  });
}

function isAsciiLetterChar(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isHtmlNameChar(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return isAsciiLetterChar(char)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x3a
    || code === 0x2d;
}

function findHtmlTagEnd(value: string, start: number): number {
  let quote = "";
  for (let pos = start; pos < value.length; pos += 1) {
    const char = value[pos];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return pos;
    }
  }
  return -1;
}

function findHtmlClosingTag(value: string, start: number, tagName: string): number {
  let pos = start;
  for (;;) {
    const close = value.indexOf("</", pos);
    if (close < 0) return -1;
    const nameStart = close + 2;
    if (value.slice(nameStart, nameStart + tagName.length).toLowerCase() === tagName) {
      const boundary = value[nameStart + tagName.length];
      if (!boundary || boundary === ">" || boundary === "/" || /\s/.test(boundary)) {
        const end = findHtmlTagEnd(value, nameStart + tagName.length);
        if (end >= 0) return end + 1;
      }
    }
    pos = close + 2;
  }
}

/** Linear-time HTML-to-text stripping without wildcard regex backtracking. */
function stripHtmlMarkup(value: string): string {
  let output = "";
  let pos = 0;
  while (pos < value.length) {
    const lt = value.indexOf("<", pos);
    if (lt < 0) {
      output += value.slice(pos);
      break;
    }
    output += value.slice(pos, lt);
    if (value.startsWith("<!--", lt)) {
      const end = value.indexOf("-->", lt + 4);
      output += " ";
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    const declarationHead = value.slice(lt, lt + 9).toLowerCase();
    if (declarationHead === "<!doctype"
      && (value[lt + 9] === ">" || /\s/.test(value[lt + 9] ?? ""))) {
      const end = value.indexOf(">", lt + 9);
      output += " ";
      if (end < 0) break;
      pos = end + 1;
      continue;
    }
    if (value.startsWith("<?", lt)) {
      const end = value.indexOf("?>", lt + 2);
      output += " ";
      if (end < 0) break;
      pos = end + 2;
      continue;
    }

    const closing = value[lt + 1] === "/";
    const nameStart = lt + (closing ? 2 : 1);
    if (!isAsciiLetterChar(value[nameStart])) {
      output += "<";
      pos = lt + 1;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < value.length && isHtmlNameChar(value[nameEnd])) nameEnd += 1;
    const name = value.slice(nameStart, nameEnd).toLowerCase();
    const localName = name.slice(name.lastIndexOf(":") + 1);
    const end = findHtmlTagEnd(value, nameEnd);
    output += " ";
    if (end < 0) break;
    const selfClosing = value.slice(nameEnd, end).trimEnd().endsWith("/");
    if (!closing && !selfClosing && (localName === "script" || localName === "style")) {
      const closeEnd = findHtmlClosingTag(value, end + 1, localName);
      pos = closeEnd < 0 ? value.length : closeEnd;
    } else {
      pos = end + 1;
    }
  }
  return output;
}

function cleanPlainText(value: string): string {
  const stripped = stripHtmlMarkup(value);
  const decoded = decodeHtmlEntities(stripped);
  return stripHtmlMarkup(decoded)
    .replace(INVALID_CONTROL_OR_FORMAT, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanField(
  raw: string,
  limit: number,
  state: ParseState,
  rawTruncated = false,
): string {
  if (rawTruncated) state.warnings.add(WARNING_FIELD_TRUNCATED);
  const cleaned = cleanPlainText(raw);
  const bounded = truncateCodePoints(cleaned, limit);
  if (bounded.truncated) state.warnings.add(WARNING_FIELD_TRUNCATED);
  return bounded.value;
}

function readVideoField(
  node: ParsedXmlNode,
  names: readonly string[],
  limit: number,
  state: ParseState,
): string {
  for (const name of names) {
    const wanted = name.toLowerCase();
    for (const child of node.children) {
      if (child.lower !== wanted) continue;
      const collected = collectNodeText(child, state);
      const value = cleanField(collected.text, limit, state, collected.truncated);
      if (value) return value;
    }
  }
  const attribute = getAttribute(node, names);
  return attribute ? cleanField(attribute, limit, state) : "";
}

function readAttributeField(
  node: ParsedXmlNode,
  names: readonly string[],
  limit: number,
  state: ParseState,
): string {
  const raw = getAttribute(node, names);
  return raw ? cleanField(raw, limit, state) : "";
}

function readPlayGroups(
  video: ParsedXmlNode,
  state: ParseState,
): Array<{ flag: string; url: string }> {
  const ddNodes: ParsedXmlNode[] = [];
  for (const child of video.children) {
    if (child.lower === "dd") {
      ddNodes.push(child);
    } else if (child.lower === "dl") {
      for (const nested of child.children) {
        if (nested.lower === "dd") ddNodes.push(nested);
      }
    }
  }

  const groups: Array<{ flag: string; url: string }> = [];
  for (const dd of ddNodes) {
    const collected = collectNodeText(dd, state);
    const url = cleanField(collected.text, FIELD_LIMITS.vod_play_url, state, collected.truncated);
    if (!url) continue;
    if (groups.length >= XML_CATALOG_MAX_PLAY_GROUPS) {
      state.warnings.add(WARNING_PLAY_GROUPS_TRUNCATED);
      break;
    }
    const flag = readAttributeField(dd, ["flag"], FIELD_LIMITS.play_flag, state);
    groups.push({ flag, url });
  }
  return groups;
}

function mapVideoNode(
  video: ParsedXmlNode,
  state: ParseState,
): { row: Record<string, string>; detailed: boolean } | null {
  const row: Record<string, string> = {};
  for (const [key, aliases] of VIDEO_FIELDS) {
    const value = readVideoField(video, aliases, FIELD_LIMITS[key], state);
    if (value) row[key] = value;
  }

  const remarks = readVideoField(video, ["note"], FIELD_LIMITS.vod_remarks, state)
    || readVideoField(video, ["state", "vod_remarks"], FIELD_LIMITS.vod_remarks, state);
  if (remarks) row.vod_remarks = remarks;

  const playGroups = readPlayGroups(video, state);
  if (playGroups.length > 0) {
    const boundedUrl = truncateCodePoints(
      playGroups.map((group) => group.url).join("$$$"),
      FIELD_LIMITS.vod_play_url,
    );
    if (boundedUrl.truncated) state.warnings.add(WARNING_FIELD_TRUNCATED);
    row.vod_play_url = boundedUrl.value;
    if (playGroups.some((group) => group.flag)) {
      const boundedFrom = truncateCodePoints(
        playGroups.map((group) => group.flag).join("$$$"),
        FIELD_LIMITS.vod_play_from,
      );
      if (boundedFrom.truncated) state.warnings.add(WARNING_FIELD_TRUNCATED);
      row.vod_play_from = boundedFrom.value;
    }
  }

  if (Object.keys(row).length === 0) return null;
  // Play groups are the structural signal that distinguishes a detail-style
  // row from a compact ac=list entry; metadata alone may appear in both.
  const detailed = playGroups.length > 0;
  return { row, detailed };
}

function positiveId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^[0-9]{1,16}$/.test(trimmed)) return null;
  const digits = trimmed.replace(/^0+/, "");
  if (!digits) return null;
  const numeric = Number(digits);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return null;
  return String(numeric);
}

function readPaginationField(list: ParsedXmlNode, names: readonly string[], state: ParseState): string {
  const attr = getAttribute(list, names);
  if (attr) return attr;
  const children = directChildren(list, names);
  if (children.length === 0) return "";
  return collectNodeText(children[0], state).text;
}

function clampPositiveInteger(
  raw: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = raw.trim();
  if (!value || !/^[0-9]+$/.test(value)) return fallback;
  const digits = value.replace(/^0+/, "") || "0";
  if (digits.length > 18) return max;
  const numeric = Number(digits);
  if (!Number.isSafeInteger(numeric)) return max;
  return Math.min(max, Math.max(min, numeric));
}

function mapCategory(
  node: ParsedXmlNode,
  state: ParseState,
): XmlCatalogCategory | null {
  let idRaw = readAttributeField(node, ["id", "tid", "type_id"], 64, state);
  if (!idRaw) idRaw = readVideoField(node, ["id", "tid", "type_id"], 64, state);
  const id = positiveId(idRaw);
  if (!id) return null;

  let parentRaw = readAttributeField(node, ["pid", "type_pid"], 64, state);
  if (!parentRaw) parentRaw = readVideoField(node, ["pid", "type_pid"], 64, state);
  const parentId = positiveId(parentRaw) ?? "";

  let nameRaw = node.text;
  let nameWasTruncated = node.textTruncated;
  if (!cleanPlainText(nameRaw)) {
    const children = directChildren(node, ["name", "type_name"]);
    if (children.length > 0) {
      const collected = collectNodeText(children[0], state);
      nameRaw = collected.text;
      nameWasTruncated = collected.truncated;
    } else {
      nameRaw = getAttribute(node, ["name", "type_name"]);
      nameWasTruncated = false;
    }
  }
  const name = cleanField(nameRaw, FIELD_LIMITS.category_name, state, nameWasTruncated);
  if (!name) return null;
  return { id, name, parentId };
}

/**
 * Recognize only explicit MacCMS XML endpoints:
 *   /provide/vod/at/xml/ or /provide/vod/?at=xml|format=xml
 * Query parameters, credentials, alternate ports and non-HTTPS URLs are checked.
 */
export function isXmlCatalogUrl(url: URL): boolean {
  try {
    if (!(url instanceof URL)) return false;
    const normalized = new URL(url.href);
    if (normalized.protocol !== "https:" || normalized.username || normalized.password || normalized.port) {
      return false;
    }
    validateSourceUrl(normalized.href);

    const pathname = normalized.pathname;
    let explicitXml = false;
    let basePath: string;
    if (/\/at\/xml\/?$/i.test(pathname)) {
      explicitXml = true;
      const stripped = pathname.replace(/\/at\/xml\/?$/i, "");
      basePath = stripped.endsWith("/") ? stripped : `${stripped}/`;
    } else {
      if (!/\/provide\/vod\/?$/i.test(pathname)) return false;
      basePath = pathname.endsWith("/") ? pathname : `${pathname}/`;
    }
    if (!/\/provide\/vod\/$/i.test(basePath)) return false;

    let hasAtXml = false;
    let hasFormatXml = false;
    const seen = new Set<string>();
    for (const [key, value] of normalized.searchParams) {
      if (!SAFE_QUERY_KEYS.has(key) || seen.has(key)) return false;
      seen.add(key);
      const lower = value.toLowerCase();
      if (key === "at") {
        if (lower !== "xml") return false;
        hasAtXml = true;
      } else if (key === "format") {
        if (lower !== "xml") return false;
        hasFormatXml = true;
      } else {
        normalizeSafeQueryParam(key, value);
      }
    }
    return explicitXml || hasAtXml || hasFormatXml;
  } catch {
    return false;
  }
}

function normalizeSafeQueryParam(key: string, raw: string): string | null {
  if (raw.length > XML_CATALOG_MAX_PARAM_LENGTH || INVALID_PARAM_CHARACTERS.test(raw)) {
    throw invalidCatalogParams();
  }
  const value = raw.trim();
  switch (key) {
    case "ac": {
      const action = value.toLowerCase();
      if (!LIST_ACTIONS.has(action)) throw invalidCatalogParams();
      return action;
    }
    case "pg": {
      if (!/^[0-9]{1,16}$/.test(value)) throw invalidCatalogParams();
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 1 || number > XML_CATALOG_MAX_PAGE) {
        throw invalidCatalogParams();
      }
      return String(number);
    }
    case "t":
    case "h": {
      const maximum = key === "h" ? 8_760 : Number.MAX_SAFE_INTEGER;
      if (!/^[0-9]{1,16}$/.test(value)) throw invalidCatalogParams();
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 1 || number > maximum) throw invalidCatalogParams();
      return String(number);
    }
    case "ids": {
      if (!value) throw invalidCatalogParams();
      const parts = value.split(",");
      if (parts.length > XML_CATALOG_MAX_IDS) throw invalidCatalogParams();
      const ids: string[] = [];
      for (const part of parts) {
        const id = part.trim();
        if (!/^[0-9]{1,16}$/.test(id)) throw invalidCatalogParams();
        const number = Number(id);
        if (!Number.isSafeInteger(number) || number < 1) throw invalidCatalogParams();
        const canonical = String(number);
        if (!ids.includes(canonical)) ids.push(canonical);
      }
      return ids.join(",");
    }
    case "wd":
    case "class":
    case "year":
    case "area":
    case "lang":
    case "letter": {
      if (!value) return null;
      if (key !== "wd" && key !== "class" && key !== "area" && key !== "lang" && key !== "letter"
        && !/^[0-9]{1,16}$/.test(value)) {
        throw invalidCatalogParams();
      }
      if (key === "lang" && !/^[A-Za-z0-9._-]{1,32}$/.test(value)) throw invalidCatalogParams();
      if (key === "letter" && !/^[A-Za-z0-9_-]{1,8}$/.test(value)) throw invalidCatalogParams();
      if (Array.from(value).length > XML_CATALOG_MAX_SEARCH_LENGTH) throw invalidCatalogParams();
      return value;
    }
    case "by": {
      if (!/^[A-Za-z_]{1,24}$/.test(value)) throw invalidCatalogParams();
      return value;
    }
    case "order": {
      const order = value.toLowerCase();
      if (order !== "asc" && order !== "desc") throw invalidCatalogParams();
      return order;
    }
    default:
      throw invalidCatalogParams();
  }
}

interface NormalizedXmlEndpoint {
  url: URL;
  basePath: string;
  explicitXml: boolean;
  markerAt: boolean;
  markerFormat: boolean;
  params: Map<string, string>;
}

function normalizeXmlEndpoint(base: string, requireXmlMarker: boolean): NormalizedXmlEndpoint {
  if (typeof base !== "string") throw invalidCatalogUrl();
  const trimmed = base.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001F\u007F\\]/.test(trimmed)) {
    throw invalidCatalogUrl();
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalidCatalogUrl();
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    throw invalidCatalogUrl();
  }
  validateSourceUrl(url.href);
  url.hash = "";

  const pathname = url.pathname;
  let explicitXml = false;
  let basePath: string;
  if (/\/at\/xml\/?$/i.test(pathname)) {
    explicitXml = true;
    const stripped = pathname.replace(/\/at\/xml\/?$/i, "");
    basePath = stripped.endsWith("/") ? stripped : `${stripped}/`;
  } else if (/\/provide\/vod\/?$/i.test(pathname)) {
    basePath = pathname.endsWith("/") ? pathname : `${pathname}/`;
  } else {
    throw invalidCatalogUrl();
  }
  if (!/\/provide\/vod\/$/i.test(basePath)) throw invalidCatalogUrl();

  let markerAt = false;
  let markerFormat = false;
  const params = new Map<string, string>();
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (!SAFE_QUERY_KEYS.has(key) || seen.has(key)) throw invalidCatalogUrl();
    seen.add(key);
    if (key === "at" || key === "format") {
      if (value.toLowerCase() !== "xml") throw invalidCatalogUrl();
      if (key === "at") markerAt = true;
      else markerFormat = true;
      continue;
    }
    const normalized = normalizeSafeQueryParam(key, value);
    if (normalized !== null) params.set(key, normalized);
  }
  if (requireXmlMarker && !explicitXml && !markerAt && !markerFormat) {
    throw invalidCatalogUrl("MacCMS XML 入口必须使用 /at/xml/ 或 at=xml/format=xml 查询标记");
  }
  return { url, basePath, explicitXml, markerAt, markerFormat, params };
}

/**
 * Build one validated MacCMS XML URL. Only documented catalogue parameters
 * and XML markers are accepted; arbitrary values are never concatenated raw.
 */
export function buildXmlCatalogUrl(base: string, params: XmlCatalogParams): string {
  const normalized = normalizeXmlEndpoint(base, false);
  if (!params || typeof params !== "object" || Array.isArray(params)) throw invalidCatalogParams();

  let markerAt = normalized.markerAt;
  let markerFormat = normalized.markerFormat;
  const query = new Map(normalized.params);
  for (const key of Object.keys(params)) {
    if (!SAFE_QUERY_KEYS.has(key)) throw invalidCatalogParams();
    const value = params[key];
    if (value === undefined) {
      query.delete(key);
      continue;
    }
    if (key === "at" || key === "format") {
      if (typeof value !== "string" || value.toLowerCase() !== "xml") throw invalidCatalogParams();
      if (key === "at") markerAt = true;
      else markerFormat = true;
      continue;
    }
    if (typeof value !== "string" && typeof value !== "number") throw invalidCatalogParams();
    if (typeof value === "number" && !Number.isFinite(value)) throw invalidCatalogParams();
    const normalizedValue = normalizeSafeQueryParam(key, String(value));
    if (normalizedValue === null) query.delete(key);
    else query.set(key, normalizedValue);
  }

  if (!normalized.explicitXml && !markerAt && !markerFormat) {
    throw invalidCatalogUrl("MacCMS XML 入口必须使用 /at/xml/ 或 at=xml/format=xml 查询标记");
  }

  const output = new URL(normalized.url.href);
  output.pathname = normalized.explicitXml ? `${normalized.basePath}at/xml/` : normalized.basePath;
  output.search = "";
  output.hash = "";
  if (!normalized.explicitXml) {
    if (markerAt) output.searchParams.append("at", "xml");
    if (markerFormat) output.searchParams.append("format", "xml");
  }
  for (const key of SAFE_QUERY_ORDER) {
    const value = query.get(key);
    if (value !== undefined) output.searchParams.append(key, value);
  }
  const href = output.href;
  if (!isXmlCatalogUrl(output)) throw invalidCatalogUrl();
  return href;
}

function readCatalogueName(root: ParsedXmlNode, state: ParseState): string {
  const attribute = getAttribute(root, ["name"]);
  if (attribute) return cleanField(attribute, FIELD_LIMITS.catalogue_name, state);
  const direct = directChildren(root, ["name"]);
  if (direct.length > 0) {
    const collected = collectNodeText(direct[0], state);
    const name = cleanField(collected.text, FIELD_LIMITS.catalogue_name, state, collected.truncated);
    if (name) return name;
  }
  const channels = directChildren(root, ["channel"]);
  for (const channel of channels) {
    let channelName = getAttribute(channel, ["name"]);
    if (!channelName) {
      const namedChild = directChildren(channel, ["name"])[0];
      if (namedChild) channelName = collectNodeText(namedChild, state).text;
    }
    const cleaned = cleanField(channelName, FIELD_LIMITS.catalogue_name, state);
    if (cleaned) return cleaned;
  }
  return "";
}

/**
 * Strictly parse one MacCMS RSS/XML document. No DOM, entity expansion, script
 * execution or network activity occurs here; unknown XML elements are ignored.
 */
export function parseMacCmsXml(text: string): ParsedXmlCatalogue {
  if (typeof text !== "string") {
    throw xmlError(422, "invalid_xml_catalog", "请提供 MacCMS XML 文本");
  }
  if (byteLengthExceeds(text, XML_CATALOG_MAX_BYTES)) {
    throw xmlError(413, "xml_too_large", "MacCMS XML 响应超过 1 MiB 限制");
  }
  const input = text.replace(/^\uFEFF/, "");
  const trimmed = input.trimStart();
  if (!trimmed) throw xmlError(422, "empty_xml_catalog", "MacCMS XML 响应为空");
  if (/^(?:<!doctype\s+html\b|<html(?:\s|>)|<head(?:\s|>)|<body(?:\s|>))/i.test(trimmed)) {
    throw xmlError(422, "xml_html_rejected", "上游返回 HTML 网页，不是 MacCMS XML");
  }
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    throw xmlError(422, "xml_json_rejected", "上游返回 JSON，不是 MacCMS XML");
  }
  if (trimmed[0] !== "<") {
    throw xmlError(422, "invalid_xml_catalog", "MacCMS 响应不是 XML 文档");
  }

  const state: ParseState = {
    warnings: new Set<string>(),
    nodes: 0,
    comments: 0,
    commentLength: 0,
    cdataBlocks: 0,
    cdataLength: 0,
  };
  const root = parseXmlTree(input, state);
  if (root.lower !== "rss") {
    throw xmlError(422, "xml_catalog_structure", "MacCMS XML 根节点必须为 rss");
  }

  const containers: ParsedXmlNode[] = [];
  const addContainers = (node: ParsedXmlNode): void => {
    for (const child of node.children) {
      if (child.lower === "list" || child.lower === "class") containers.push(child);
      else if (child.lower === "channel") addContainers(child);
    }
  };
  addContainers(root);
  const listNodes = containers.filter((node) => node.lower === "list");
  const classNodes = containers.filter((node) => node.lower === "class");
  if (listNodes.length === 0 && classNodes.length === 0) {
    throw xmlError(422, "xml_catalog_structure", "MacCMS XML 缺少 list 或 class 结构");
  }

  const catalogueName = readCatalogueName(root, state);

  let pageRaw = "";
  let pageCountRaw = "";
  let pageSizeRaw = "";
  let recordCountRaw = "";
  for (const list of listNodes) {
    if (!pageRaw) pageRaw = readPaginationField(list, ["page"], state);
    if (!pageCountRaw) pageCountRaw = readPaginationField(list, ["pagecount"], state);
    if (!pageSizeRaw) pageSizeRaw = readPaginationField(list, ["pagesize"], state);
    if (!recordCountRaw) recordCountRaw = readPaginationField(list, ["recordcount"], state);
  }
  const pagination: XmlCatalogPagination = {
    page: clampPositiveInteger(pageRaw, 1, 1, XML_CATALOG_MAX_PAGE),
    pageCount: clampPositiveInteger(pageCountRaw, 1, 1, XML_CATALOG_MAX_PAGE_COUNT),
    pageSize: clampPositiveInteger(pageSizeRaw, 20, 1, XML_CATALOG_MAX_PAGE_SIZE),
    recordCount: clampPositiveInteger(recordCountRaw, 0, 0, XML_CATALOG_MAX_RECORD_COUNT),
  };

  const categories: XmlCatalogCategory[] = [];
  const categoryIds = new Set<string>();
  let categoriesTruncated = false;
  for (const classNode of classNodes) {
    for (const ty of directChildren(classNode, ["ty"])) {
      const category = mapCategory(ty, state);
      if (!category || categoryIds.has(category.id)) continue;
      if (categories.length >= XML_CATALOG_MAX_CATEGORIES) {
        categoriesTruncated = true;
        break;
      }
      categoryIds.add(category.id);
      categories.push(category);
    }
    if (categoriesTruncated) break;
  }
  if (categoriesTruncated) state.warnings.add(WARNING_CATEGORIES_TRUNCATED);

  const videos: Array<Record<string, string>> = [];
  let videosTruncated = false;
  let hasDetailedVideo = false;
  for (const list of listNodes) {
    for (const video of directChildren(list, ["video"])) {
      const mapped = mapVideoNode(video, state);
      if (!mapped) continue;
      if (videos.length >= XML_CATALOG_MAX_VIDEOS) {
        videosTruncated = true;
        break;
      }
      videos.push(mapped.row);
      if (mapped.detailed) hasDetailedVideo = true;
    }
    if (videosTruncated) break;
  }
  if (videosTruncated) state.warnings.add(WARNING_VIDEOS_TRUNCATED);

  const kind: ParsedXmlCatalogue["kind"] = videos.length > 0
    ? (hasDetailedVideo ? "detail" : "list")
    : (categories.length > 0 ? "categories" : "list");

  return {
    format: "xml",
    kind,
    ...(catalogueName ? { name: catalogueName } : {}),
    pagination,
    categories,
    videos,
    warnings: [...state.warnings],
  };
}

function boundedTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return XML_CATALOG_FETCH_TIMEOUT_MS;
  return Math.min(12_000, Math.max(1, Math.floor(value)));
}

function boundedBytes(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return XML_CATALOG_MAX_BYTES;
  return Math.min(XML_CATALOG_MAX_BYTES, Math.max(1, Math.floor(value)));
}

/**
 * Validate, safely fetch and parse a MacCMS XML catalogue response. The
 * production path uses safeFetchText with HTTPS-only and zero redirects;
 * tests may inject a same-signature fetcher through deps.
 */
export async function fetchXmlCatalogue(
  base: string,
  params: XmlCatalogParams,
  deps: XmlCatalogueFetchDeps = {},
): Promise<ParsedXmlCatalogue> {
  const url = buildXmlCatalogUrl(base, params);
  const requested = new URL(url);
  validateSourceUrl(requested.href);
  if (!isXmlCatalogUrl(requested)) throw invalidCatalogUrl();

  const timeoutMs = boundedTimeout(deps.timeoutMs);
  const maxBytes = boundedBytes(deps.maxBytes);
  const fetcher = deps.safeFetchText ?? safeFetchText;
  if (typeof fetcher !== "function") {
    throw xmlError(502, "xml_fetch_failed", "获取 MacCMS XML 失败，请稍后重试");
  }

  let result: SafeFetchResult;
  try {
    result = await fetcher(url, {
      httpsOnly: true,
      maxRedirects: 0,
      maxBytes,
      timeoutMs,
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw xmlError(502, "xml_fetch_failed", "获取 MacCMS XML 失败，请稍后重试");
  }
  if (!result || typeof result.text !== "string") {
    throw xmlError(502, "xml_fetch_failed", "MacCMS XML 响应格式无效");
  }
  if (result.finalUrl) {
    let finalUrl: URL;
    try {
      finalUrl = new URL(result.finalUrl, requested);
    } catch {
      throw xmlError(502, "xml_redirect_rejected", "MacCMS XML 跳转未通过安全校验");
    }
    try {
      validateSourceUrl(finalUrl.href);
    } catch {
      throw xmlError(502, "xml_redirect_rejected", "MacCMS XML 跳转未通过安全校验");
    }
    if (!isXmlCatalogUrl(finalUrl)) {
      throw xmlError(502, "xml_redirect_rejected", "MacCMS XML 跳转未通过安全校验");
    }
  }
  if (byteLengthExceeds(result.text, maxBytes)) {
    throw xmlError(413, "xml_too_large", "MacCMS XML 响应超过 1 MiB 限制");
  }
  return parseMacCmsXml(result.text);
}
