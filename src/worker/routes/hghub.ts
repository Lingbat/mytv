import { requirePrivateGrant } from "../lib/privacy";
import { derivePrivacyGrantBinding } from "../lib/privacy-binding";
import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";
import { validateSourceUrl } from "../lib/safe-fetch";
import { checkHppHostResolution } from "../lib/hpp-net";

const PREFIX = "/api/hghub/";
const BODY_LIMIT = 4096;
const RESPONSE_LIMIT = 256 * 1024;
const GATEWAY_TIMEOUT_MS = 18_000;
const HANDLE = /^[A-Za-z0-9_-]{16,96}$/;
const PROVIDER = /^[A-Za-z0-9._-]{1,64}$/;
const METHOD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const LIBRARY_KEY = /^[a-f0-9]{64}$/;
const CANDIDATE_TICKET = /^[A-Za-z0-9_-]{32}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
type Operation = { required: readonly string[]; optional: readonly string[] };
const OPS: Record<string, Operation> = {
  providers: { required: [], optional: [] },
  home: { required: ["provider"], optional: ["cursor"] },
  search: { required: ["provider", "query"], optional: ["cursor"] },
  categories: { required: ["provider"], optional: [] },
  list: { required: ["provider", "categoryId"], optional: ["cursor"] },
  section: { required: ["provider", "sectionId"], optional: ["cursor"] },
  detail: { required: ["provider", "id"], optional: [] },
  resolve: { required: ["provider", "mediaId", "playlistId", "episodeId"], optional: ["reason"] },
  observe: {required: ["ticket","host"], optional: []},
  library: { required: [], optional: [] },
  reopen: { required: ["key"], optional: [] },
  health: { required: [], optional: [] },
};
const RESOLVE_422_ERRORS: Record<string, { code: string; message: string }> = {
  host_not_allowed: { code: "hghub_host_not_allowed", message: "视频地址的域名未获允许，无法直连播放" },
  dns_failed: { code: "hghub_dns_failed", message: "视频域名解析失败，请稍后重试或切换线路" },
  unsafe_address: { code: "hghub_unsafe_address", message: "视频地址指向受限网络，已拒绝播放" },
  unsupported: { code: "hghub_unsupported", message: "该资源暂不支持直连，请切换来源" },
};

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badResponse();
  return value as Record<string, unknown>;
}
function badResponse(): HttpError { return new HttpError(502, "hghub_invalid_response", "HGhub 服务返回的数据无效"); }
function badRequest(): HttpError { return new HttpError(400, "invalid_hghub_request", "HGhub 请求参数无效"); }
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !allowed.has(key))) throw badResponse();
}
function requestExactKeys(value: Record<string, unknown>, required: readonly string[]): void {
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !required.includes(key))) throw badRequest();
}
function text(value: unknown, max = 500, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || Array.from(value).length > max || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw badResponse();
  return value;
}
function handle(value: unknown): string {
  if (typeof value !== "string" || !HANDLE.test(value)) throw badResponse();
  return value;
}
function libraryKey(value: unknown): string {
  if (typeof value !== "string" || !LIBRARY_KEY.test(value)) throw badResponse();
  return value;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw badResponse();
  return value;
}
function nextCursor(value: Record<string, unknown>): string | undefined {
  if (value.next === undefined) return undefined;
  return handle(value.next);
}
function metadata(item: Record<string, unknown>) {
  const year = item.year;
  if (year !== undefined && ((typeof year !== "string" && typeof year !== "number") || !/^[0-9]{4}$/.test(String(year)))) throw badResponse();
  return {
    ...(year !== undefined ? { year: String(year) } : {}),
    ...(item.coverTicket !== undefined ? {coverTicket: handle(item.coverTicket)} : {}),
  };
}
function catalogItem(value: unknown) {
  const item = record(value);
  exactKeys(item, ["id", "title"], ["subtitle", "summary", "year", "coverTicket"]);
  const subtitle = item.subtitle === undefined ? undefined : text(item.subtitle, 160, true);
  return { ...metadata(item), ...(item.summary === undefined ? {} : {summary:text(item.summary,120,true)}), id: handle(item.id), title: text(item.title, 160), ...(subtitle ? { subtitle } : {}) };
}
function formatPagedItems(value: Record<string, unknown>, max = 40): Record<string, unknown> {
  exactKeys(value, ["items"], ["next"]);
  const items = array(value.items, max).map(catalogItem);
  const next = nextCursor(value);
  return { items, ...(next === undefined ? {} : { next }) };
}
async function formatResponse(op: string, input: Record<string, unknown>, value: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
  const obj = record(value);
  if (op === "detail" && obj.id !== input.id) throw badResponse();
  if (op === "providers") {
    exactKeys(obj, ["providers"]);
    return { providers: array(obj.providers, 256).map((entry) => {
      const p = record(entry); exactKeys(p, ["id", "name", "version"], ["methods"]);
      const id = text(p.id, 64); if (!PROVIDER.test(id)) throw badResponse();
      let methods: string[] | undefined;
      if (p.methods !== undefined) {
        const rawMethods = array(p.methods, 32);
        methods = rawMethods.map((method) => {
          if (typeof method !== "string" || !METHOD.test(method)) throw badResponse();
          return method;
        });
        if (new Set(methods).size !== methods.length) throw badResponse();
      }
      return { id, name: text(p.name, 120), version: text(p.version, 40), ...(methods === undefined ? {} : { methods }) };
    }) };
  }
  if (op === "observe") {
    exactKeys(obj, ["ok"], ["candidateTicket", "host", "kind"]);
    if (obj.ok !== true) throw badResponse();
    const hasCandidate = obj.candidateTicket !== undefined || obj.host !== undefined || obj.kind !== undefined;
    if (!hasCandidate) return { ok: true };
    if (typeof obj.candidateTicket !== "string" || !CANDIDATE_TICKET.test(obj.candidateTicket)
        || typeof obj.host !== "string" || !HOST.test(obj.host) || obj.kind !== "segment") throw badResponse();
    return { ok: true, candidateTicket: obj.candidateTicket, host: obj.host, kind: "segment" };
  }
  if (op === "health") {
    exactKeys(obj, ["ok", "version"]); if (obj.ok !== true) throw badResponse();
    return { ok: true, version: text(obj.version, 40) };
  }
  if (op === "home") {
    exactKeys(obj, ["items"], ["sections", "next"]);
    const items = array(obj.items, 40).map(catalogItem);
    let total = items.length;
    let sections: Array<{ id: string; title: string; items: Array<{ id: string; title: string; subtitle?: string }>; more: boolean }> | undefined;
    if (obj.sections !== undefined) {
      sections = array(obj.sections, 20).map((entry) => {
        const section = record(entry);
        exactKeys(section, ["id", "title", "items", "more"]);
        const sectionItems = array(section.items, 40).map(catalogItem);
        total += sectionItems.length;
        if (section.more !== true && section.more !== false) throw badResponse();
        return { id: handle(section.id), title: text(section.title, 160), items: sectionItems, more: section.more };
      });
    }
    if (total > 400) throw badResponse();
    const next = nextCursor(obj);
    return { items, ...(sections === undefined ? {} : { sections }), ...(next === undefined ? {} : { next }) };
  }
  if (op === "search" || op === "list" || op === "section") return formatPagedItems(obj);
  if (op === "categories") {
    exactKeys(obj, ["items"]);
    return { items: array(obj.items, 40).map((entry) => {
      const category = record(entry);
      exactKeys(category, ["id", "title"], ["children"]);
      let children: Array<{ id: string; title: string }> | undefined;
      if (category.children !== undefined) {
        children = array(category.children, 40).map((child) => {
          const item = record(child); exactKeys(item, ["id", "title"]);
          return { id: handle(item.id), title: text(item.title, 160) };
        });
      }
      return { id: handle(category.id), title: text(category.title, 160), ...(children === undefined ? {} : { children }) };
    }) };
  }
  if (op === "detail") {
    exactKeys(obj, ["id", "title", "playlists"], ["description", "coverTicket", "year", "libraryKey"]);
    if (obj.id !== input.id) throw badResponse();
    return formatDetail(obj);
  }
  if (op === "reopen") {
    exactKeys(obj, ["id", "provider", "title", "playlists"], ["description", "coverTicket", "year", "libraryKey"]);
    if (typeof obj.provider !== "string" || !PROVIDER.test(obj.provider)) throw badResponse();
    return formatDetail(obj, true);
  }
  if (op === "library") {
    exactKeys(obj, ["items"]);
    return { items: array(obj.items, 1_000).map((raw) => {
      const item = record(raw);
      exactKeys(item, ["key", "provider", "title", "tracking", "updatedAt", "available", "episodeCount"]);
      if (typeof item.provider !== "string" || !PROVIDER.test(item.provider)
          || typeof item.tracking !== "boolean" || typeof item.available !== "boolean"
          || typeof item.updatedAt !== "number" || !Number.isSafeInteger(item.updatedAt) || item.updatedAt < 0
          || typeof item.episodeCount !== "number" || !Number.isSafeInteger(item.episodeCount) || item.episodeCount < 0) throw badResponse();
      return {
        key: libraryKey(item.key), provider: item.provider, title: text(item.title, 160), tracking: item.tracking,
        updatedAt: item.updatedAt, available: item.available, episodeCount: item.episodeCount,
      };
    }) };
  }
  if (op === "resolve") {
    exactKeys(obj, ["mode", "url", "format"], ["frameTicket","observationTicket"]);
    if (obj.mode !== "direct" || (obj.format !== "hls" && obj.format !== "progressive") || typeof obj.url !== "string") throw badResponse();
    let url: URL;
    try { url = validateSourceUrl(obj.url); } catch { throw badResponse(); }
    if (url.protocol !== "https:" || url.port || url.hash) throw badResponse();
    const resolution = await checkHppHostResolution(url.hostname, { signal });
    if (resolution !== "allowed") throw badResponse();
    return { ...(obj.observationTicket===undefined ? {} : {observationTicket:handle(obj.observationTicket)}), mode: "direct", url: url.href, format: obj.format, ...(obj.frameTicket === undefined ? {} : {frameTicket: handle(obj.frameTicket)}) };
  }
  throw badResponse();
}

function formatDetail(obj: Record<string, unknown>, includeProvider = false): Record<string, unknown> {
  const playlists = array(obj.playlists, 20).map((entry) => {
    const playlist = record(entry); exactKeys(playlist, ["id", "label", "episodes"], ["capability"]);
    const capability = playlist.capability;
    if (capability !== undefined && capability !== "direct" && capability !== "external" && capability !== "unknown") throw badResponse();
    return { ...(capability ? { capability } : {}), id: handle(playlist.id), label: text(playlist.label, 64, true), episodes: array(playlist.episodes, 300).map((raw) => {
      const episode = record(raw); exactKeys(episode, ["id", "label"]); return { id: handle(episode.id), label: text(episode.label, 64, true) };
    }) };
  });
  if (obj.libraryKey !== undefined && (typeof obj.libraryKey !== "string" || !LIBRARY_KEY.test(obj.libraryKey))) throw badResponse();
  return {
    ...(includeProvider ? { provider: obj.provider } : {}),
    ...metadata(obj), id: handle(obj.id), title: text(obj.title, 160),
    description: obj.description === undefined ? "" : text(obj.description, 1_500, true), playlists,
    ...(obj.libraryKey === undefined ? {} : { libraryKey: obj.libraryKey }),
  };
}

function validateLibraryBody(body: Record<string, unknown>): void {
  const action = body.action;
  if (action === "list") {
    requestExactKeys(body, ["action"]);
    return;
  }
  if (action === "save") {
    requestExactKeys(body, ["action", "provider", "id", "tracking"]);
    if (typeof body.provider !== "string" || !PROVIDER.test(body.provider)
        || typeof body.id !== "string" || !HANDLE.test(body.id) || typeof body.tracking !== "boolean") throw badRequest();
    return;
  }
  if (action === "remove") {
    requestExactKeys(body, ["action", "key"]);
    if (typeof body.key !== "string" || !LIBRARY_KEY.test(body.key)) throw badRequest();
    return;
  }
  if (action === "track") {
    requestExactKeys(body, ["action", "key", "tracking"]);
    if (typeof body.key !== "string" || !LIBRARY_KEY.test(body.key) || typeof body.tracking !== "boolean") throw badRequest();
    return;
  }
  throw badRequest();
}

function resolveCandidateDetails(value: unknown): { candidateTicket: string; host: string; kind: "entry" } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.candidateTicket !== "string" || !CANDIDATE_TICKET.test(obj.candidateTicket)
      || typeof obj.host !== "string" || !HOST.test(obj.host) || obj.kind !== "entry") return undefined;
  return { candidateTicket: obj.candidateTicket, host: obj.host, kind: "entry" };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") || 0);
  if (length > RESPONSE_LIMIT) {
    await response.body?.cancel().catch(() => {});
    throw badResponse();
  }
  if (!response.body) throw badResponse();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      total += next.value.byteLength; if (total > RESPONSE_LIMIT) { await reader.cancel(); throw badResponse(); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder().decode(BufferlessConcat(chunks, total))); } catch { throw badResponse(); }
}
function BufferlessConcat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

export type HghubPluginStatus = "binding" | "https" | "missing" | "invalid";

type HghubLegacyConfig =
  | { kind: "https"; baseUrl: URL }
  | { kind: "missing" }
  | { kind: "incomplete" }
  | { kind: "invalid_access" }
  | { kind: "invalid_url" };

function readHghubLegacyConfig(env: Env): HghubLegacyConfig {
  const accessClientId = env.HGHUB_ACCESS_CLIENT_ID;
  const accessClientSecret = env.HGHUB_ACCESS_CLIENT_SECRET;
  const hasAccessClientId = typeof accessClientId === "string" && accessClientId.trim().length > 0;
  const hasAccessClientSecret = typeof accessClientSecret === "string" && accessClientSecret.trim().length > 0;
  const accessConfigured = accessClientId !== undefined || accessClientSecret !== undefined;
  if (accessConfigured && (!hasAccessClientId || !hasAccessClientSecret)) {
    return { kind: "invalid_access" };
  }
  const rawUrl = env.HGHUB_URL;
  const token = env.HGHUB_TOKEN;
  if (!rawUrl && !token) {
    return accessConfigured ? { kind: "incomplete" } : { kind: "missing" };
  }
  if (!rawUrl || !token) return { kind: "incomplete" };
  let baseUrl: URL;
  try { baseUrl = validateSourceUrl(rawUrl); } catch { return { kind: "invalid_url" }; }
  if (baseUrl.protocol !== "https:" || baseUrl.search || baseUrl.hash) {
    return { kind: "invalid_url" };
  }
  return { kind: "https", baseUrl };
}

/** Local configuration classification only; never contacts HGhub or plugins. */
export function getHghubPluginStatus(env: Env): HghubPluginStatus {
  if (env.HGHUB_BRIDGE) return "binding";
  const config = readHghubLegacyConfig(env);
  if (config.kind === "https") {
    return typeof env.HGHUB_TOKEN === "string" && env.HGHUB_TOKEN.trim().length > 0
      ? "https"
      : "invalid";
  }
  if (config.kind === "missing") return "missing";
  return "invalid";
}

export async function hghubRoutes(request: Request, env: Env, path: string, fetcher: Fetcher = fetch): Promise<Response | null> {
  if (!path.startsWith(PREFIX)) return null;
  const op = path.slice(PREFIX.length);
  if (!Object.hasOwn(OPS, op)) throw new HttpError(404, "not_found", "接口不存在");
  requireMethod(request, ["POST"]);
  const auth = await requireAuth(request, env);
  await requireCsrf(request, auth);
  const parsed = await readJson<unknown>(request, BODY_LIMIT);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw badRequest();
  const body = parsed as Record<string, unknown>;
  const privateSpace = body.space === "private";
  const spec = OPS[op];
  const allowed = new Set([...spec.required, ...spec.optional]);
  if (privateSpace && op !== "health" && op !== "library" && op !== "reopen") allowed.add("space");
  if (op === "library") {
    if (Object.hasOwn(body, "space")) throw badRequest();
    validateLibraryBody(body);
  } else {
    if (op === "reopen" && (Object.hasOwn(body, "space") || typeof body.key !== "string" || !LIBRARY_KEY.test(body.key))) throw badRequest();
    if (Object.keys(body).some((key) => !allowed.has(key)) || spec.required.some((key) => !Object.hasOwn(body, key))) throw badRequest();
  }
  for (const key of ["provider", "categoryId", "id", "mediaId", "playlistId", "episodeId", "cursor", "sectionId"]) {
    if (Object.hasOwn(body, key)) {
      if (key === "provider") { if (typeof body[key] !== "string" || !PROVIDER.test(body[key])) throw badRequest(); }
      else if (typeof body[key] !== "string" || !HANDLE.test(body[key])) throw badRequest();
    }
  }
  if (op === "observe") {
    if (auth.user.role !== "admin" || !env.HGHUB_BRIDGE) throw new HttpError(403,"forbidden","需要管理员权限");
    if (typeof body.ticket !== "string" || !HANDLE.test(body.ticket) || typeof body.host !== "string"
        || body.host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(body.host)) throw badRequest();
  }
  if (op === "search" && (typeof body.query !== "string" || !body.query.trim() || Array.from(body.query.trim()).length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(body.query))) throw badRequest();
  if (op === "resolve" && body.reason !== undefined && body.reason !== "play" && body.reason !== "refresh") throw badRequest();
  const bridge = env.HGHUB_BRIDGE;
  // Never send private requests over the legacy HTTPS transport.
  const grant = privateSpace ? await requirePrivateGrant(env, auth) : undefined;
  if (privateSpace && !bridge) throw new HttpError(503, "hghub_unavailable", "隐私来源尚未配置");
  let legacyBase: URL | undefined;
  if (!bridge) {
    const config = readHghubLegacyConfig(env);
    if (config.kind === "invalid_access") {
      throw new HttpError(503, "hghub_unavailable", "HGhub Access 服务令牌配置不完整");
    }
    if (config.kind === "missing" || config.kind === "incomplete") {
      if (op === "providers") return json({ providers: [] });
      throw new HttpError(503, "hghub_unavailable", "HGhub 服务尚未配置");
    }
    if (config.kind === "invalid_url") {
      throw new HttpError(503, "hghub_unavailable", "HGhub 服务配置无效");
    }
    legacyBase = config.baseUrl;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (request.signal.aborted) cancel();
  else request.signal.addEventListener("abort", cancel, { once: true });
  const gatewayTimer = setTimeout(() => controller.abort(), GATEWAY_TIMEOUT_MS);
  try {
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json",
      "x-mytv-user": auth.user.id,
    });
    if (grant !== undefined) headers.set("x-mytv-private-binding", await derivePrivacyGrantBinding(env, grant));
    let destination: URL;
    if (bridge) {
      headers.set("x-mytv-catalog","2");
      if (["home", "categories", "detail"].includes(op) && request.headers.get("x-mytv-refresh") === "1") {
        headers.set("x-mytv-refresh", "1");
      }
      if (op === "observe" || (op === "resolve" && auth.user.role === "admin")) {
        headers.set("x-mytv-admin", "1");
        headers.set("x-mytv-observe", "1");
      }
      destination = new URL(`/v1/${op}`, "https://hghub.internal");
    } else {
      destination = new URL(`/v1/${op}`, legacyBase!);
      headers.set("authorization", `Bearer ${env.HGHUB_TOKEN}`);
      const accessClientId = env.HGHUB_ACCESS_CLIENT_ID;
      const accessClientSecret = env.HGHUB_ACCESS_CLIENT_SECRET;
      if (accessClientId && accessClientSecret) {
        headers.set("cf-access-client-id", accessClientId);
        headers.set("cf-access-client-secret", accessClientSecret);
      }
    }
    const init: RequestInit = {
      method: "POST", redirect: "manual", signal: controller.signal,
      headers,
      body: JSON.stringify(op === "resolve" ? { ...body, reason: body.reason ?? "play" } : body),
    };
    // A configured binding is authoritative: any failure propagates without
    // attempting the separately configured legacy public HTTPS origin.
    const upstream = bridge
      ? await bridge.fetch(destination, init)
      : await fetcher(destination, init);
    if (!upstream.ok || upstream.redirected) {
      if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
      if (upstream.status === 429 || upstream.status === 400) {
        await upstream.body?.cancel().catch(() => {});
        if (upstream.status === 429) throw new HttpError(429, "hghub_busy", "来源繁忙，请稍后重试");
        throw new HttpError(400, "hghub_expired", "条目已失效，请重新选择");
      }
      if (upstream.status === 422) {
        if (op !== "resolve") {
          await upstream.body?.cancel().catch(() => {});
          throw new HttpError(422, "hghub_unsupported", "该资源暂不支持直连，请切换来源");
        }
        let upstreamCode: unknown;
        let candidateDetails: { candidateTicket: string; host: string; kind: "entry" } | undefined;
        try {
          const payload = await readBoundedJson(upstream);
          if (payload && typeof payload === "object" && !Array.isArray(payload)) {
            const response = payload as Record<string, unknown>;
            const error = response.error;
            if (error && typeof error === "object" && !Array.isArray(error)) {
              upstreamCode = (error as Record<string, unknown>).code;
            }
            if (auth.user.role === "admin" && bridge && upstreamCode === "host_not_allowed") {
              candidateDetails = resolveCandidateDetails(response);
            }
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw badResponse();
        }
        const mapped = typeof upstreamCode === "string" && Object.hasOwn(RESOLVE_422_ERRORS, upstreamCode)
          ? RESOLVE_422_ERRORS[upstreamCode]
          : undefined;
        throw new HttpError(422, mapped?.code ?? "hghub_unsupported", mapped?.message ?? "该资源暂不支持直连，请切换来源", candidateDetails);
      }
      if (upstream.status === 504) {
        await upstream.body?.cancel().catch(() => {});
        throw new HttpError(504,"hghub_timeout","来源响应超时，请稍后重试或切换来源");
      }
      if (upstream.status === 502 && !upstream.redirected) {
        const failure = await readBoundedJson(upstream).catch(() => null) as {error?:{code?:string}} | null;
        if (failure?.error?.code === "source_failed") {
          const label = ({home:"首页",categories:"分类",list:"列表",section:"分区",search:"搜索",detail:"详情",resolve:"播放地址"} as Record<string,string>)[op];
          throw new HttpError(502,"hghub_source_failed","插件获取"+(label || "内容")+"失败，请切换来源或在后台检测");
        }
      }
      await upstream.body?.cancel().catch(() => {});
      throw new HttpError(502, "hghub_unavailable", "HGhub 服务暂时不可用");
    }
    const result = await readBoundedJson(upstream);
    const formatted = await formatResponse(op, body, result, controller.signal);
    if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
    return json(formatted);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (controller.signal.aborted && !request.signal.aborted) throw new HttpError(504,"hghub_timeout","来源响应超时，请稍后重试或切换来源");
    throw new HttpError(502, "hghub_unavailable", "HGhub 服务暂时不可用");
  } finally {
    clearTimeout(gatewayTimer);
    request.signal.removeEventListener("abort", cancel);
  }
}
