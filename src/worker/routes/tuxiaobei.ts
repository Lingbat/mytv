import type { Env } from "../env";
import { HttpError, json, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import { safeFetchText } from "../lib/safe-fetch";

export const TUXIAOBEI_PATH = "/api/vod/tuxiaobei";

const SITE = "https://www.tuxiaobei.com";
const MEDIA_HOST = "resource-cdn.tuxiaobei.com";
const USER_AGENT = "MyTV-Tuxiaobei/1.0";
const MAX_QUERY_CHARS = 80;
const MAX_RESULTS = 40;
const MAX_ID_DIGITS = 12;
const MAX_MEDIA_URL_CHARS = 2048;

type ListQuery = { kind: "list"; q: string };
type DetailQuery = { kind: "detail"; id: string };
type ParsedQuery = ListQuery | DetailQuery;
type PageExpectation =
  | { kind: "animate" }
  | { kind: "search"; q: string }
  | { kind: "detail"; id: string };
type UnknownRecord = Record<string, unknown>;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: "\"",
};

function invalidQuery(): HttpError {
  return new HttpError(400, "invalid_tuxiaobei_query", "兔小贝请求参数无效");
}

function invalidResponse(): HttpError {
  return new HttpError(502, "tuxiaobei_invalid_response", "兔小贝页面元信息无效");
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    const key = entity.toLowerCase();
    if (Object.hasOwn(NAMED_ENTITIES, key)) return NAMED_ENTITIES[key];
    if (entity.startsWith("#")) {
      const hex = key.startsWith("#x");
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return "";
      }
      try {
        return String.fromCodePoint(code);
      } catch {
        return "";
      }
    }
    return whole;
  });
}

function cleanText(value: string, maxChars = 120): string {
  const withoutTags = value.replace(/<[^>]*>/g, " ");
  return decodeHtmlEntities(withoutTags)
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function attribute(tag: string, name: string): string | null {
  const pattern = new RegExp(
    "(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'=<>`]+))",
    "i",
  );
  const match = pattern.exec(tag);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

function withoutExecutableMarkup(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ");
}

function parseQuery(request: Request): ParsedQuery {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw invalidQuery();
  }
  const keys = [...url.searchParams.keys()];
  if (keys.length !== new Set(keys).size || keys.some((key) => key !== "q" && key !== "id")) {
    throw invalidQuery();
  }
  const hasQ = url.searchParams.has("q");
  const hasId = url.searchParams.has("id");
  if (hasQ && hasId) throw invalidQuery();
  if (hasId) {
    const id = url.searchParams.get("id") ?? "";
    if (!new RegExp(`^\\d{1,${MAX_ID_DIGITS}}$`).test(id)) throw invalidQuery();
    return { kind: "detail", id };
  }
  const q = (url.searchParams.get("q") ?? "").trim();
  if (
    q === "." ||
    q === ".." ||
    q.length > MAX_QUERY_CHARS ||
    /[\u0000-\u001f\u007f]/.test(q)
  ) {
    throw invalidQuery();
  }
  return { kind: "list", q };
}

function assertPublicFinalPage(url: URL, expected: PageExpectation): void {
  if (
    url.protocol !== "https:" ||
    url.origin !== SITE ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw invalidResponse();
  }
  if (expected.kind === "animate") {
    if (url.pathname !== "/animate") throw invalidResponse();
    return;
  }
  if (expected.kind === "detail") {
    if (url.pathname !== `/play/${expected.id}`) throw invalidResponse();
    return;
  }
  const prefix = "/search/";
  if (!url.pathname.startsWith(prefix)) throw invalidResponse();
  const encoded = url.pathname.slice(prefix.length);
  if (!encoded || encoded.includes("/")) throw invalidResponse();
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    throw invalidResponse();
  }
  if (decoded.normalize("NFC") !== expected.q.normalize("NFC")) throw invalidResponse();
}

async function fetchPublicHtml(url: string, expected: PageExpectation): Promise<string> {
  const fetched = await safeFetchText(url, {
    httpsOnly: true,
    maxRedirects: 1,
    userAgent: USER_AGENT,
    validateUrl: (candidate) => assertPublicFinalPage(candidate, expected),
  });
  const contentType = (fetched.contentType ?? "").split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "text/html" && contentType !== "application/xhtml+xml") {
    throw invalidResponse();
  }
  return fetched.text;
}

function playIdFromHref(href: string): string | null {
  const value = decodeHtmlEntities(href.trim());
  const match = new RegExp(
    `^(?:https:\\/\\/www\\.tuxiaobei\\.com)?\\/play\\/(\\d{1,${MAX_ID_DIGITS}})$`,
  ).exec(value);
  return match ? match[1] : null;
}

function parseList(html: string): Array<{ id: string; name: string }> {
  const markup = withoutExecutableMarkup(html);
  const results: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  for (const match of markup.matchAll(anchors)) {
    if (results.length >= MAX_RESULTS) break;
    const href = attribute(match[1], "href");
    if (!href) continue;
    const id = playIdFromHref(href);
    if (!id || seen.has(id)) continue;
    const titleMatch = /<p\b[^>]*\bclass\s*=\s*(?:"[^"]*\btit\b[^"]*"|'[^']*\btit\b[^']*')[^>]*>([\s\S]*?)<\/p\s*>/i.exec(match[2]);
    if (!titleMatch) continue;
    const name = cleanText(titleMatch[1]);
    if (!name) continue;
    seen.add(id);
    results.push({ id, name });
  }
  return results;
}

function parseJsonLdDocuments(html: string): unknown[] {
  const documents: unknown[] = [];
  const scripts = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let count = 0;
  for (const match of html.matchAll(scripts)) {
    count += 1;
    if (count > 32) break;
    const type = attribute(match[1], "type");
    if (!type || type.split(";", 1)[0]?.trim().toLowerCase() !== "application/ld+json") continue;
    const raw = match[2].trim();
    if (!raw || raw.length > 512 * 1024) continue;
    try {
      documents.push(JSON.parse(raw) as unknown);
    } catch {
      // Ignore malformed metadata blocks; never evaluate script content.
    }
  }
  return documents;
}

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function collectVideoObjects(
  value: unknown,
  output: UnknownRecord[],
  budget: { nodes: number },
  depth = 0,
): void {
  if (
    !value ||
    typeof value !== "object" ||
    depth > 6 ||
    budget.nodes >= 512 ||
    output.length >= 20
  ) {
    return;
  }
  budget.nodes += 1;
  if (Array.isArray(value)) {
    for (const item of value) collectVideoObjects(item, output, budget, depth + 1);
    return;
  }
  const record = value as UnknownRecord;
  if (typeof record.contentUrl === "string") output.push(record);
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === "object") {
      collectVideoObjects(nested, output, budget, depth + 1);
    }
  }
}

function jsonLdTitle(value: unknown): string {
  const record = asRecord(value);
  return record && typeof record.title === "string" ? cleanText(record.title) : "";
}

function htmlPageTitle(html: string): string {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(withoutExecutableMarkup(html));
  if (!title) return "";
  const cleaned = cleanText(title[1]);
  return cleaned.split(/\s*[-_|]\s*/, 1)[0]?.trim() ?? "";
}

function allowedMediaUrl(raw: unknown): string | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_MEDIA_URL_CHARS ||
    raw !== raw.trim()
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== MEDIA_HOST ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  if (!url.pathname.startsWith("/video/")) return null;
  const segments = url.pathname.slice("/video/".length).split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment),
    )
  ) {
    return null;
  }
  const file = segments[segments.length - 1] ?? "";
  if (file.length <= 4 || !/\.mp4$/i.test(file)) return null;
  return url.href;
}

function parseDetail(html: string, id: string): { id: string; name: string; url: string } {
  const documents = parseJsonLdDocuments(html);
  const videos: UnknownRecord[] = [];
  const budget = { nodes: 0 };
  for (const document of documents) collectVideoObjects(document, videos, budget);
  const pageName =
    documents.map(jsonLdTitle).find(Boolean) ||
    htmlPageTitle(html);
  for (const video of videos) {
    const url = allowedMediaUrl(video.contentUrl);
    if (!url) continue;
    const headline = typeof video.headline === "string" ? cleanText(video.headline) : "";
    const name = pageName || headline;
    if (name) return { id, name, url };
  }
  throw invalidResponse();
}

export async function tuxiaobeiRoutes(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  if (path !== TUXIAOBEI_PATH) return null;
  requireMethod(request, ["GET"]);
  await requireAuth(request, env);
  const query = parseQuery(request);

  if (query.kind === "detail") {
    const html = await fetchPublicHtml(`${SITE}/play/${query.id}`, {
      kind: "detail",
      id: query.id,
    });
    return json(parseDetail(html, query.id));
  }

  if (query.q) {
    const html = await fetchPublicHtml(
      `${SITE}/search/${encodeURIComponent(query.q)}`,
      { kind: "search", q: query.q },
    );
    return json({ list: parseList(html), more: false });
  }
  const html = await fetchPublicHtml(`${SITE}/animate`, { kind: "animate" });
  return json({ list: parseList(html), more: false });
}
