import { inspectHppCompatibility } from "../lib/hpp-compatibility";
import type { Env } from "../env";
import type { AuthContext } from "../types";
import {
  assertSameOrigin,
  HttpError,
  json,
  readJson,
  requireMethod,
} from "../lib/http";
import { requireAdmin, requireAuth, requireCsrf } from "../lib/session";
import { inspectionUrl } from "../lib/source-inspect";
import { safeFetchText, validateSourceUrl } from "../lib/safe-fetch";
import {
  HPP_HTTP_TIMEOUT_MS,
  MAX_HPP_CODE_BYTES,
  MAX_HPP_RESPONSE_BYTES,
  configureHppPlugin, upgradeHppPlugin,
  consumeHppRequestBudget,
  getAdminHppPlugin,
  getEnabledHppPlugin,
  hppNotFound,
  installHppPlugin, runtimeSourceFor,
  listEnabledHppPlugins,
  listHppPlugins,
  setHppPluginEnabled,
  setHppPluginRating,
  uninstallHppPlugin,
} from "../lib/hpp-store";
import { checkHppHostResolution, hppUrlMatchesHost } from "../lib/hpp-net";
import { UPSTREAM_HEADER_ALLOWLIST } from "../lib/upstream";
import {
  assertDailyBudget,
  getDailyUsage,
} from "../lib/playback-limits";
import { getSettings } from "../lib/settings";
import {
  assertPlaybackConfigured,
  createPlaybackToken,
  hppPlaybackVersionId,
  TOP_TOKEN_TTL_MS,
} from "../lib/token";
import {
  claimPlaybackLease,
  PLAYBACK_MAX_LEASE_ID_LENGTH,
} from "./playback";

// 供主控直接通过路由模块导入媒体策略（真正的实现在 hpp-store.ts）。
export { hppMediaPolicy } from "../lib/hpp-store";

/**
 * MyTV 0.9.0 HPP 插件中心 API。
 *
 * 管理端（管理员身份；所有非 GET 都校验会话 CSRF + 同源）：
 *   GET    /api/admin/hpp                 列出全部已安装插件元数据（不含 code）
 *   POST   /api/admin/hpp/preview         仅经 inspectionUrl + safeFetchText 读取单个 .js 文本
 *   POST   /api/admin/hpp                 静态校验并安装普通插件（默认 enabled=false）
 *   POST   /api/admin/hpp/:id/upgrade    仅停用时更新同一 ID 的更高版本
 *   GET    /api/admin/hpp/:id             插件详情（原始名称、revision，不含 code）
 *   PATCH  /api/admin/hpp/:id             配置显示名/主机，或旧接口启用/停用
 *   DELETE /api/admin/hpp/:id             卸载
 *
 * 登录用户端（每次访问都重新读取 D1）：
 *   GET    /api/hpp                       仅列出 enabled 插件元数据（不含 code）
 *   GET    /api/hpp/:id                   仅对 enabled 插件返回 {code}
 *   POST   /api/hpp/:id/http             受限 HTTPS API 代理（GET/HEAD/POST、精确 apiHost、443）
 *   POST   /api/hpp/:id/play              签发受控同源 `/p/<token>` HPP 播放地址
 *
 * 所有错误响应由上层 handleError 统一输出；本模块的消息绝不包含上游正文或带凭据 URL。
 */

const PREVIEW_BODY_LIMIT = 16 * 1024;
const ACTION_BODY_LIMIT = 16 * 1024;
// hpp-client 会在 JSON 中携带 ≤256 KiB 的 UTF-8 请求体；转义后外层 JSON 需更宽。
const HTTP_PROXY_BODY_LIMIT = 2 * 1024 * 1024;
const HPP_HTTP_MAX_BODY_BYTES = 256 * 1024;
const HPP_HTTP_MAX_HEADERS = 16;
const HPP_HTTP_MAX_HEADER_VALUE_LENGTH = 1024;
const HPP_PLAY_BODY_LIMIT = 128 * 1024;
const HPP_PLAY_MAX_HEADERS = 16;
const HPP_PLAY_MAX_HEADER_VALUE_LENGTH = 4096;
// JSON 转义可能让 256 KiB UTF-8 代码的原始请求体变大；解析后再按 UTF-8 字节严格限制。
const INSTALL_BODY_LIMIT = 2 * 1024 * 1024;
const MAX_INSTALL_ID_LENGTH = 128;
const HPP_USER_AGENT = "MyTV-HPP/0.9";
const MAX_SAFE_HEADER_VALUE_LENGTH = 200;
const CONFIGURE_BODY_FIELDS = new Set([
  "action",
  "revision",
  "displayName",
  "apiHost",
  "mediaHost",
  "confirmedHosts",
]);
const LEGACY_PATCH_BODY_FIELDS = new Set(["enabled","revision"]);

type HppRouteMatch =
  | { kind: "admin-list" }
  | { kind: "admin-preview" }
  | { kind: "admin-upgrade"; id: string }
  | { kind: "admin-item"; id: string }
  | { kind: "user-list" }
  | { kind: "user-item"; id: string }
  | { kind: "user-http"; id: string }
  | { kind: "user-play"; id: string };

function normalizedPath(pathname: string): string {
  if (pathname.length > 1) {
    const trimmed = pathname.replace(/\/+$/, "");
    return trimmed || "/";
  }
  return pathname;
}

function decodePathId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "invalid_path", "请求路径无效");
  }
}

function matchHppPath(pathname: string): HppRouteMatch | null {
  const path = normalizedPath(pathname);
  if (path === "/api/admin/hpp") return { kind: "admin-list" };
  if (path === "/api/admin/hpp/preview") return { kind: "admin-preview" };

  const adminPrefix = "/api/admin/hpp/";
  if (path.startsWith(adminPrefix)) {
    const rest = path.slice(adminPrefix.length);
    const upgrade = /^([^/]+)\/upgrade$/.exec(rest);
    if (upgrade) return {kind:"admin-upgrade",id:decodePathId(upgrade[1])};
    if (!rest || rest.includes("/")) return null;
    return { kind: "admin-item", id: decodePathId(rest) };
  }

  if (path === "/api/hpp") return { kind: "user-list" };

  const userPrefix = "/api/hpp/";
  if (path.startsWith(userPrefix)) {
    const rest = path.slice(userPrefix.length);
    if (!rest) return null;
    const parts = rest.split("/");
    if (parts.length === 1 && parts[0]) {
      return { kind: "user-item", id: decodePathId(parts[0]) };
    }
    if (parts.length === 2 && parts[0] && parts[1] === "http") {
      return { kind: "user-http", id: decodePathId(parts[0]) };
    }
    if (parts.length === 2 && parts[0] && parts[1] === "play") {
      return { kind: "user-play", id: decodePathId(parts[0]) };
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  return value as Record<string, unknown>;
}

function validInstallId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_INSTALL_ID_LENGTH;
}

function rejectUnexpectedFields(body: Record<string, unknown>, allowed: Set<string>): void {
  const unexpected = Object.keys(body).filter((key) => !allowed.has(key));
  if (unexpected.length > 0) {
    throw new HttpError(400, "invalid_body", `请求包含不支持的字段：${unexpected.join("、")}`);
  }
}

/* -------------------------------------------------------------------------- */
/* 管理员：预览单个 .js 插件文本                                                */
/* -------------------------------------------------------------------------- */

async function handleAdminPreview(request: Request): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, PREVIEW_BODY_LIMIT));
  if (typeof body.url !== "string") {
    throw new HttpError(400, "invalid_hpp_url", "请填写 HTTPS 插件文件地址");
  }
  const raw = body.url.trim();
  if (!raw || raw.length > 4096 || /[\u0000-\u0020\u007f-\u009f\\]/.test(raw)) {
    throw new HttpError(400, "invalid_hpp_url", "插件地址无效");
  }

  let original: URL;
  try {
    original = validateSourceUrl(raw);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_hpp_url", "插件地址无效");
  }
  if (original.protocol !== "https:") {
    throw new HttpError(400, "invalid_hpp_url", "插件地址只支持 HTTPS");
  }

  // GitHub 文件页面先转成 Raw 原文地址；之后只允许读取单个 .js 文件。
  const target = inspectionUrl(original);
  if (target.protocol !== "https:" || target.username || target.password) {
    throw new HttpError(400, "invalid_hpp_url", "插件地址只支持不含凭据的 HTTPS 地址");
  }
  if (!target.pathname.toLowerCase().endsWith(".js")) {
    throw new HttpError(400, "invalid_hpp_url", "只支持读取单个 .js HPP 插件文件");
  }

  try {
    // 只经 safeFetchText 读取：HTTPS、SSRF 校验、manual 重定向验证、流式字节上限。
    const fetched = await safeFetchText(target.href, {
      httpsOnly: true,
      maxBytes: MAX_HPP_CODE_BYTES,
    });
    return json({ code: fetched.text, compatibility: inspectHppCompatibility(fetched.text) });
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) {
      throw new HttpError(413, "hpp_code_too_large", "HPP 插件代码超过 256 KiB 限制");
    }
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* 管理员：安装、启停、卸载                                                      */
/* -------------------------------------------------------------------------- */

async function handleAdminInstall(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, INSTALL_BODY_LIMIT));
  // 只取契约字段；客户端附带的 enabled/meta/headers 等一律忽略，默认 enabled=false。
  const plugin = await installHppPlugin(
    env,
    {
      code: body.code,
      displayName: body.displayName,
      reviewedRating:body.reviewedRating,
      apiHost: body.apiHost,
      mediaHost: body.mediaHost,
      confirmedGeneral: body.confirmedGeneral,
    },
    auth.user.id,
  );
  return json({ plugin }, 201);
}

async function handleAdminPatch(
  request: Request,
  env: Env,
  id: string,
  auth: AuthContext,
): Promise<Response> {
  if (!validInstallId(id)) throw hppNotFound();
  const body = asRecord(await readJson<unknown>(request, ACTION_BODY_LIMIT));
  if (Object.prototype.hasOwnProperty.call(body, "action")) {
    if (body.action === "rating") {
      rejectUnexpectedFields(body, new Set(["action", "revision", "reviewedRating"]));
      if (typeof body.reviewedRating !== "string") throw new HttpError(400, "invalid_hpp_rating", "插件分级无效");
      if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) throw new HttpError(400, "invalid_hpp_revision", "插件修订号无效");
      const plugin = await setHppPluginRating(env, id, body.reviewedRating as "general" | "mixed" | "adult" | "pending", auth.user.id, body.revision as number);
      if (!plugin) throw hppNotFound();
      return json({ plugin });
    }
    if (body.action !== "configure") {
      throw new HttpError(400, "invalid_action", "action 仅支持 configure");
    }
    rejectUnexpectedFields(body, CONFIGURE_BODY_FIELDS);
    const plugin = await configureHppPlugin(
      env,
      id,
      {
        revision: body.revision,
        displayName: body.displayName,
        apiHost: body.apiHost,
        mediaHost: body.mediaHost,
        confirmedHosts: body.confirmedHosts,
      },
      auth.user.id,
    );
    if (!plugin) throw hppNotFound();
    return json({ plugin });
  }
  rejectUnexpectedFields(body, LEGACY_PATCH_BODY_FIELDS);
  if (typeof body.enabled !== "boolean") {
    throw new HttpError(400, "invalid_enabled", "enabled 必须为布尔值");
  }
  if(body.revision!==undefined && (typeof body.revision!=="number" || !Number.isSafeInteger(body.revision) || body.revision<0)){
    throw new HttpError(400,"invalid_hpp_revision","插件修订号无效");
  }
  const plugin = await setHppPluginEnabled(env, id, body.enabled, auth.user.id,body.revision as number|undefined);
  if (!plugin) throw hppNotFound();
  return json({ plugin });
}

async function handleAdminDelete(
  env: Env,
  id: string,
  auth: AuthContext,
): Promise<Response> {
  if (!validInstallId(id)) throw hppNotFound();
  const removed = await uninstallHppPlugin(env, id, auth.user.id);
  if (!removed) throw hppNotFound();
  return json({ ok: true });
}

/* -------------------------------------------------------------------------- */
/* 登录用户：受限 HTTPS API 代理                                                 */
/* -------------------------------------------------------------------------- */

function parseRequestUrl(raw: unknown, apiHost: string): URL {
  if (typeof raw !== "string") {
    throw new HttpError(400, "invalid_hpp_request_url", "请填写 HTTPS API 地址");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u0020\u007f-\u009f\\]/.test(trimmed)) {
    throw new HttpError(400, "invalid_hpp_request_url", "API 地址无效");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "invalid_hpp_request_url", "API 地址无效");
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "invalid_hpp_request_url", "插件 API 仅支持 HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "invalid_hpp_request_url", "插件 API 地址不能包含凭据");
  }
  if (parsed.port !== "") {
    throw new HttpError(400, "invalid_hpp_request_url", "插件 API 仅支持 HTTPS 默认端口");
  }
  // 同步复用既有 URL 守卫：再次拒绝本机/内网/保留地址与异常形式。
  try {
    validateSourceUrl(parsed.href);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_hpp_request_url", "API 地址无效");
  }
  if (!apiHost || parsed.hostname.toLowerCase() !== apiHost) {
    throw new HttpError(403, "hpp_host_not_allowed", "请求地址不在插件允许的 API 主机范围内");
  }
  return parsed;
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 取消响应体失败不影响固定错误返回。
  }
}

function safeResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  const contentType = headers.get("content-type");
  if (contentType) {
    const cleaned = contentType
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .trim()
      .slice(0, MAX_SAFE_HEADER_VALUE_LENGTH);
    if (cleaned) out["content-type"] = cleaned;
  }
  return out;
}

/**
 * 流式读取响应体：先看 content-length，再逐块累计；一旦超过 maxBytes 立即
 * cancel 并抛 413，绝不把超限内容整体读入内存。同时响应 AbortSignal 超时。
 */
async function readResponseBytesBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  let rejectAbort: ((error: Error) => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  // 防止 abort 发生在两次 read 之间时产生未处理的 rejection。
  void abortPromise.catch(() => {});

  const onAbort = () => {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // ignore
    }
    rejectAbort?.(new Error("aborted"));
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new HttpError(413, "hpp_response_too_large", "插件 API 响应超过 2 MiB 限制");
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal.aborted) {
      throw new HttpError(504, "hpp_http_timeout", "插件 API 请求超时");
    }
    throw new HttpError(502, "hpp_http_failed", "读取插件 API 响应失败");
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const HPP_HTTP_ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);
const HPP_HTTP_ALLOWED_HEADERS = new Set(["accept", "content-type"]);
const HPP_HTTP_ALLOWED_KEYS = new Set(["url", "method", "headers", "body", "responseType"]);
const HPP_PLAY_ALLOWED_KEYS = new Set(["url", "format", "headers", "leaseId"]);
const HPP_PLAY_ALLOWED_HEADERS = new Set(UPSTREAM_HEADER_ALLOWLIST);
const HPP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HPP_PLAY_URL_MAX_LENGTH = 8192;
const hppTextEncoder = new TextEncoder();
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function rejectUnknownKeys(
  body: Record<string, unknown>,
  allowed: Set<string>,
  code: string,
  message: string,
): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new HttpError(400, code, message);
  }
}

function normalizeHppRequestHeaders(
  raw: unknown,
  allowed: Set<string>,
  maxHeaders: number,
  maxValueLength: number,
  codePrefix: "hpp_http" | "hpp_play",
): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, `${codePrefix}_invalid_header`, "请求头格式无效");
  }
  const entries = Object.entries(raw);
  if (entries.length > maxHeaders) {
    throw new HttpError(400, `${codePrefix}_too_many_headers`, "请求头数量过多");
  }
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [rawName, rawValue] of entries) {
    if (
      typeof rawName !== "string"
      || rawName.length === 0
      || rawName.length > 64
      || !HPP_HEADER_NAME_PATTERN.test(rawName)
    ) {
      throw new HttpError(400, `${codePrefix}_invalid_header`, "请求头名称无效");
    }
    const name = rawName.toLowerCase();
    if (!allowed.has(name)) {
      throw new HttpError(400, `${codePrefix}_header_not_allowed`, "请求头不在允许范围内");
    }
    if (seen.has(name)) {
      throw new HttpError(400, `${codePrefix}_duplicate_header`, "请求头重复");
    }
    if (
      typeof rawValue !== "string"
      || rawValue.length > maxValueLength
      || /[\r\n\0]/.test(rawValue)
    ) {
      throw new HttpError(400, `${codePrefix}_invalid_header`, "请求头内容无效");
    }
    seen.add(name);
    out[name] = rawValue;
  }
  return out;
}

function bytesToStrictBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const blockBytes = 3 * 4096;
  for (let offset = 0; offset < bytes.length; offset += blockBytes) {
    const end = Math.min(bytes.length, offset + blockBytes);
    let part = "";
    let index = offset;
    for (; index + 2 < end; index += 3) {
      const value = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
      part += BASE64_ALPHABET[(value >>> 18) & 63]
        + BASE64_ALPHABET[(value >>> 12) & 63]
        + BASE64_ALPHABET[(value >>> 6) & 63]
        + BASE64_ALPHABET[value & 63];
    }
    const remaining = end - index;
    if (remaining === 1) {
      const value = bytes[index];
      part += BASE64_ALPHABET[value >>> 2]
        + BASE64_ALPHABET[(value & 3) << 4]
        + "==";
    } else if (remaining === 2) {
      const value = (bytes[index] << 8) | bytes[index + 1];
      part += BASE64_ALPHABET[value >>> 10]
        + BASE64_ALPHABET[(value >>> 4) & 63]
        + BASE64_ALPHABET[(value & 15) << 2]
        + "=";
    }
    parts.push(part);
  }
  return parts.join("");
}

function decodeStrictUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(502, "hpp_invalid_response", "插件 API 返回了无效文本");
  }
}

interface ParsedHppHttpRequest {
  target: URL;
  method: "GET" | "HEAD" | "POST";
  requestHeaders: Record<string, string>;
  requestBody: string | undefined;
  responseType: "json" | "text" | "arrayBuffer";
}

function parseHppHttpRequest(
  body: Record<string, unknown>,
  apiHost: string,
): ParsedHppHttpRequest {
  rejectUnknownKeys(body, HPP_HTTP_ALLOWED_KEYS, "invalid_hpp_http_request", "插件 API 请求格式无效");
  if (typeof body.method !== "string" || !body.method.trim()) {
    throw new HttpError(400, "invalid_hpp_http_method", "HTTP 方法无效");
  }
  const method = body.method.trim().toUpperCase();
  if (!HPP_HTTP_ALLOWED_METHODS.has(method)) {
    throw new HttpError(400, "invalid_hpp_http_method", "HTTP 方法仅支持 GET、HEAD 或 POST");
  }
  const responseType = body.responseType;
  if (responseType !== "json" && responseType !== "text" && responseType !== "arrayBuffer") {
    throw new HttpError(400, "invalid_response_type", "responseType 仅支持 json、text 或 arrayBuffer");
  }
  const requestHeaders = normalizeHppRequestHeaders(
    body.headers,
    HPP_HTTP_ALLOWED_HEADERS,
    HPP_HTTP_MAX_HEADERS,
    HPP_HTTP_MAX_HEADER_VALUE_LENGTH,
    "hpp_http",
  );

  let requestBody: string | undefined;
  if (method === "POST") {
    if (body.body !== undefined && body.body !== null) {
      if (typeof body.body !== "string") {
        throw new HttpError(400, "invalid_hpp_request_body", "POST 请求体必须为 UTF-8 文本");
      }
      if (hppTextEncoder.encode(body.body).byteLength > HPP_HTTP_MAX_BODY_BYTES) {
        throw new HttpError(413, "hpp_request_too_large", "POST 请求体超过 256 KiB 限制");
      }
      requestBody = body.body;
    }
  } else if (body.body !== undefined && body.body !== null) {
    throw new HttpError(400, "hpp_body_not_allowed", "只有 POST 请求可以携带请求体");
  }

  return {
    target: parseRequestUrl(body.url, apiHost),
    method: method as ParsedHppHttpRequest["method"],
    requestHeaders,
    requestBody,
    responseType,
  };
}

function inferHppPlayFormat(url: URL): "hls" | "progressive" | null {
  const path = url.pathname.toLowerCase();
  if (path.endsWith(".m3u8") || path.endsWith(".m3u")) return "hls";
  if (/\.(?:mp4|m4v|webm|mov|mkv|flv|mp3|m4a|aac|ogg|oga)$/.test(path)) return "progressive";
  return null;
}

interface ParsedHppPlayRequest {
  target: URL;
  format: "hls" | "progressive";
  headers: Record<string, string>;
  suppliedLeaseId: string | null;
}

function parseHppPlayRequest(
  body: Record<string, unknown>,
  mediaHost: string,
): ParsedHppPlayRequest {
  rejectUnknownKeys(body, HPP_PLAY_ALLOWED_KEYS, "invalid_hpp_play_request", "播放请求格式无效");
  if (typeof body.url !== "string") {
    throw new HttpError(400, "invalid_hpp_play_url", "播放地址无效");
  }
  const rawUrl = body.url;
  if (
    !rawUrl
    || rawUrl.length > HPP_PLAY_URL_MAX_LENGTH
    || /[\u0000-\u0020\u007f-\u009f\\]/.test(rawUrl)
  ) {
    throw new HttpError(400, "invalid_hpp_play_url", "播放地址无效");
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new HttpError(400, "invalid_hpp_play_url", "播放地址无效");
  }
  if (
    target.protocol !== "https:"
    || target.username
    || target.password
    || target.port !== ""
  ) {
    throw new HttpError(400, "invalid_hpp_play_url", "播放地址只支持无凭据的 HTTPS 默认端口");
  }
  target.hash = "";
  try {
    validateSourceUrl(target.href);
  } catch {
    throw new HttpError(403, "hpp_host_not_allowed", "媒体地址不在插件允许的公网媒体主机范围内");
  }
  if (!mediaHost || !hppUrlMatchesHost(target, mediaHost)) {
    throw new HttpError(403, "hpp_host_not_allowed", "媒体地址不在插件允许的媒体主机范围内");
  }

  let format: "hls" | "progressive";
  if (body.format === undefined || body.format === null) {
    const inferred = inferHppPlayFormat(target);
    if (!inferred) {
      throw new HttpError(400, "invalid_hpp_media_format", "无法从地址推断媒体格式，请指定 hls 或 progressive");
    }
    format = inferred;
  } else {
    if (body.format !== "hls" && body.format !== "progressive") {
      throw new HttpError(400, "invalid_hpp_media_format", "媒体格式仅支持 hls 或 progressive");
    }
    format = body.format;
  }

  const headers = normalizeHppRequestHeaders(
    body.headers,
    HPP_PLAY_ALLOWED_HEADERS,
    HPP_PLAY_MAX_HEADERS,
    HPP_PLAY_MAX_HEADER_VALUE_LENGTH,
    "hpp_play",
  );
  let suppliedLeaseId: string | null = null;
  if (body.leaseId !== undefined && body.leaseId !== null) {
    if (
      typeof body.leaseId !== "string"
      || !body.leaseId
      || body.leaseId.length > PLAYBACK_MAX_LEASE_ID_LENGTH
    ) {
      throw new HttpError(400, "invalid_lease", "播放会话标识无效");
    }
    suppliedLeaseId = body.leaseId;
  }
  return { target, format, headers, suppliedLeaseId };
}

async function handleUserHttp(
  request: Request,
  env: Env,
  id: string,
  userId: string,
): Promise<Response> {
  if (!validInstallId(id)) throw hppNotFound();

  // 每次请求都重新读取 D1；停用/未知统一 404，旧授权不能继续使用。
  const plugin = await getEnabledHppPlugin(env, id);
  if (!plugin) throw hppNotFound();

  const body = asRecord(await readJson<unknown>(request, HTTP_PROXY_BODY_LIMIT));
  const parsed = parseHppHttpRequest(body, plugin.apiHost);
  const { target, method, requestHeaders, requestBody, responseType } = parsed;

  // 服务端预算先于 DNS 和任何上游请求消耗；超限固定 429，不产生出站流量。
  await consumeHppRequestBudget(env, userId, plugin.id);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HPP_HTTP_TIMEOUT_MS);
  try {
    const resolution = await checkHppHostResolution(target.hostname, { signal: controller.signal });
    if (resolution !== "allowed") {
      if (controller.signal.aborted) {
        throw new HttpError(504, "hpp_http_timeout", "插件 API 请求超时");
      }
      if (resolution === "blocked") {
        throw new HttpError(403, "hpp_host_not_allowed", "请求地址解析到本机、内网或保留网络，已拒绝访问");
      }
      throw new HttpError(502, "hpp_dns_unavailable", "插件 API 主机解析失败，已拒绝请求");
    }

    const upstreamHeaders: Record<string, string> = {
      accept: requestHeaders.accept ?? (
        responseType === "json"
          ? "application/json"
          : responseType === "arrayBuffer"
            ? "application/octet-stream, */*;q=0.5"
            : "text/plain, */*;q=0.5"
      ),
      "accept-encoding": "identity",
      "user-agent": HPP_USER_AGENT,
    };
    if (requestHeaders["content-type"] !== undefined) {
      upstreamHeaders["content-type"] = requestHeaders["content-type"];
    }

    const init: RequestInit = {
      method,
      headers: upstreamHeaders,
      redirect: "manual",
      signal: controller.signal,
    };
    if (requestBody !== undefined) init.body = requestBody;

    let response: Response;
    try {
      response = await fetch(target.toString(), init);
    } catch {
      if (controller.signal.aborted) {
        throw new HttpError(504, "hpp_http_timeout", "插件 API 请求超时");
      }
      throw new HttpError(502, "hpp_http_failed", "插件 API 请求失败");
    }

    const responseTypeName = (response as { type?: string }).type;
    if (
      responseTypeName === "opaqueredirect"
      || response.redirected
      || (response.status >= 300 && response.status < 400)
    ) {
      await cancelResponseBody(response);
      throw new HttpError(502, "hpp_redirect_blocked", "插件 API 返回重定向，已拒绝跟随");
    }
    if (response.status !== 200) {
      await cancelResponseBody(response);
      throw new HttpError(502, "hpp_http_failed", "插件 API 响应异常");
    }

    const declaredLength = response.headers.get("content-length");
    if (declaredLength && /^\s*\d+\s*$/.test(declaredLength)) {
      const length = Number(declaredLength.trim());
      if (Number.isFinite(length) && length > MAX_HPP_RESPONSE_BYTES) {
        await cancelResponseBody(response);
        throw new HttpError(413, "hpp_response_too_large", "插件 API 响应超过 2 MiB 限制");
      }
    }

    const bytes = await readResponseBytesBounded(response, MAX_HPP_RESPONSE_BYTES, controller.signal);
    const headers = safeResponseHeaders(response.headers);
    if (responseType === "arrayBuffer") {
      return json({
        status: 200,
        ok: true,
        bodyBase64: bytesToStrictBase64(bytes),
        headers,
      });
    }

    const text = decodeStrictUtf8(bytes);
    let data: unknown;
    if (responseType === "json") {
      if (text.length === 0) {
        data = null;
      } else {
        try {
          data = JSON.parse(text);
        } catch {
          throw new HttpError(502, "hpp_invalid_response", "插件 API 返回了无效 JSON");
        }
      }
    } else {
      data = text;
    }

    return json({
      status: 200,
      ok: true,
      data,
      headers,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function handleUserPlay(
  request: Request,
  env: Env,
  id: string,
  auth: AuthContext,
): Promise<Response> {
  if (!validInstallId(id)) throw hppNotFound();

  // 先确认插件仍处于启用状态；未知与停用统一固定 404。
  const plugin = await getEnabledHppPlugin(env, id);
  if (!plugin) throw hppNotFound();
  assertPlaybackConfigured(env);

  const body = asRecord(await readJson<unknown>(request, HPP_PLAY_BODY_LIMIT));
  const parsed = parseHppPlayRequest(body, plugin.mediaHost);
  const [settings, usage] = await Promise.all([
    getSettings(env),
    getDailyUsage(env, auth.user.id, Date.now()),
  ]);
  if (!settings.proxyEnabled) {
    throw new HttpError(403, "proxy_disabled", "代理播放已被管理员关闭");
  }
  assertDailyBudget(usage, settings);

  // Distinguish a temporary DNS outage from a policy denial. Never grant
  // a lease without a positive public answer and a fresh installation check.
  const resolution = await checkHppHostResolution(parsed.target.hostname, { signal: request.signal });
  if (resolution === "unavailable") {
    throw new HttpError(502, "hpp_dns_unavailable", "媒体主机解析暂时不可用，请稍后重试");
  }
  const current = await getEnabledHppPlugin(env, id);
  if (!current) throw hppNotFound();
  if (resolution !== "allowed" || !current.mediaHost || !hppUrlMatchesHost(parsed.target, current.mediaHost)) {
    throw new HttpError(403, "hpp_host_not_allowed", "媒体地址不在插件允许的公网媒体主机范围内");
  }

  const now = Date.now();
  const versionId = hppPlaybackVersionId(id);
  const leaseId = await claimPlaybackLease(env, {
    userId: auth.user.id,
    sessionHash: auth.sessionHash,
    versionId,
    channelIndex: 0,
    lineIndex: 0,
    suppliedLeaseId: parsed.suppliedLeaseId,
    sessionExpiresAt: auth.session.expires_at,
    maxConcurrent: settings.maxConcurrent,
    now,
  });

  const signed = await createPlaybackToken(env, {
    userId: auth.user.id,
    sessionHash: auth.sessionHash,
    leaseId,
    versionId,
    channelIndex: 0,
    lineIndex: 0,
    sessionExpiresAt: auth.session.expires_at,
    ttlMs: TOP_TOKEN_TTL_MS,
    kind: "top",
    resource: {
      url: parsed.target.href,
      headers: parsed.headers,
      kind: parsed.format,
    },
    now,
  });

  return json({
    leaseId,
    kind: parsed.format,
    url: `/p/${signed.token}`,
    expiresAt: signed.expiresAt,
  });
}

/* -------------------------------------------------------------------------- */
/* 路由分发                                                                     */
/* -------------------------------------------------------------------------- */

export async function hppRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const match = matchHppPath(pathname);
  if (!match) return null;

  const method = request.method.toUpperCase();
  switch (match.kind) {
    case "admin-list": {
      requireMethod(request, ["GET", "POST"]);
      const auth = await requireAdmin(request, env);
      if (method === "GET") {
        return json({ plugins: await listHppPlugins(env) });
      }
      await requireCsrf(request, auth);
      assertSameOrigin(request);
      return handleAdminInstall(request, env, auth);
    }
    case "admin-preview": {
      requireMethod(request, ["POST"]);
      const auth = await requireAdmin(request, env);
      await requireCsrf(request, auth);
      assertSameOrigin(request);
      return handleAdminPreview(request);
    }
    case "admin-upgrade": {
      requireMethod(request, ["POST"]);
      const auth = await requireAdmin(request, env);
      await requireCsrf(request, auth);
      assertSameOrigin(request);
      if (!validInstallId(match.id)) throw hppNotFound();
      const body = asRecord(await readJson<unknown>(request, INSTALL_BODY_LIMIT));
      rejectUnexpectedFields(body,new Set(["revision","code","confirmedGeneral","reviewedRating"]));
      return json({plugin:await upgradeHppPlugin(env,match.id,body,auth.user.id)});
    }
    case "admin-item": {
      requireMethod(request, ["GET", "PATCH", "DELETE"]);
      const auth = await requireAdmin(request, env);
      if (method === "GET") {
        if (!validInstallId(match.id)) throw hppNotFound();
        const plugin = await getAdminHppPlugin(env, match.id);
        if (!plugin) throw hppNotFound();
        return json({ plugin });
      }
      await requireCsrf(request, auth);
      assertSameOrigin(request);
      if (method === "PATCH") return handleAdminPatch(request, env, match.id, auth);
      return handleAdminDelete(env, match.id, auth);
    }
    case "user-list": {
      requireMethod(request, ["GET"]);
      await requireAuth(request, env);
      return json({ plugins: await listEnabledHppPlugins(env) });
    }
    case "user-item": {
      requireMethod(request, ["GET"]);
      await requireAuth(request, env);
      if (!validInstallId(match.id)) throw hppNotFound();
      const plugin = await getEnabledHppPlugin(env, match.id);
      if (!plugin) throw hppNotFound();
      return json({ code: await runtimeSourceFor(env,plugin) });
    }
    case "user-http": {
      requireMethod(request, ["POST"]);
      const auth = await requireAuth(request, env);
      await requireCsrf(request, auth);
      assertSameOrigin(request);
      return handleUserHttp(request, env, match.id, auth.user.id);
    }
    case "user-play": {
      requireMethod(request, ["POST"]);
      const auth = await requireAuth(request, env);
      await requireCsrf(request, auth);
      assertSameOrigin(request);
      return handleUserPlay(request, env, match.id, auth);
    }
  }
}
