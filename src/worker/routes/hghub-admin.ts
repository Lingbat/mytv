import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAdmin, requireCsrf } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { derivePrivacyGrantBinding } from "../lib/privacy-binding";
import { writeAudit } from "../lib/audit";

const PATH = "/api/admin/hghub";
const BRIDGE_URL = "https://hghub.internal/v1/manage";
const REQUEST_LIMIT = 3 * 1024 * 1024;
const CODE_LIMIT = 2 * 1024 * 1024;
const RESPONSE_LIMIT = 256 * 1024;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const REVISION_PATTERN = /^[A-Za-z0-9._:-]{0,256}$/;
const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const HOST_PATTERN = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const CANDIDATE_TICKET_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const GRADE_VALUES = new Set(["normal", "missing", "adult"]);
const CACHE_STATS_KEYS = ["enabled", "diskMB", "memoryMB", "coverHours", "hits", "misses", "entries", "bytes", "memoryBytes", "refreshes", "coalesced"] as const;
const CACHE_RETENTION_KEYS = ["searchHours", "homeHours", "detailMinutes"] as const;

type Body = Record<string, unknown>;

function invalidRequest(): HttpError {
  return new HttpError(400, "invalid_hghub_admin_request", "HGhub 管理请求无效");
}

function invalidResponse(): HttpError {
  return new HttpError(502, "hghub_admin_invalid_response", "HGhub 管理服务返回的数据无效");
}

function unavailable(): HttpError {
  return new HttpError(502, "hghub_admin_unavailable", "HGhub 管理服务暂时不可用");
}

function upstreamFailure(status: number): HttpError {
  if (status === 400) return new HttpError(400, "invalid_hghub_admin_request", "HGhub 管理请求无效");
  if (status === 409) return new HttpError(409, "hghub_admin_conflict", "插件版本已变化，请刷新后重试");
  return unavailable();
}

function asRecord(value: unknown): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidResponse();
  return value as Body;
}

function requestRecord(value: unknown): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidRequest();
  return value as Body;
}

function exactKeys(value: Body, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !allowed.has(key))) {
    throw invalidResponse();
  }
}

function requestExactKeys(value: Body, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !allowed.has(key))) {
    throw invalidRequest();
  }
}

function stringValue(value: unknown, max = 256, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0) || value.length > max || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw invalidResponse();
  }
  return value;
}

function requestString(value: unknown, max = 256, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0) || value.length > max || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw invalidRequest();
  }
  return value;
}

function boundedArray(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw invalidResponse();
  return value;
}

function requestArray(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw invalidRequest();
  return value;
}

function mediaHosts(value: unknown, error: () => HttpError, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > 100) throw error();
  const hosts = value.map((host) => {
    if (typeof host !== "string" || !HOST_PATTERN.test(host)) throw error();
    return host;
  });
  if (new Set(hosts.map((host) => host.toLowerCase())).size !== hosts.length) throw error();
  return hosts;
}

function methods(value: unknown): string[] {
  const raw = boundedArray(value, 64);
  const out = raw.map((method) => {
    if (typeof method !== "string" || !METHOD_PATTERN.test(method)) throw invalidResponse();
    return method;
  });
  if (new Set(out).size !== out.length) throw invalidResponse();
  return out;
}

function responseRevision(value: unknown): string {
  const revision = stringValue(value, 256, false);
  if (!REVISION_PATTERN.test(revision)) throw invalidResponse();
  return revision;
}

function responseHostList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) throw invalidResponse();
  const hosts = value.map((host) => {
    if (typeof host !== "string" || !HOST_PATTERN.test(host)) throw invalidResponse();
    return host;
  });
  if (new Set(hosts.map((host) => host.toLowerCase())).size !== hosts.length) throw invalidResponse();
  return hosts;
}

function responseStringList(value: unknown, maxItems: number, maxLength: number): string[] {
  const raw = boundedArray(value, maxItems);
  const out = raw.map((entry) => stringValue(entry, maxLength));
  if (new Set(out).size !== out.length) throw invalidResponse();
  return out;
}

function cacheStatsResponse(value: unknown): Record<string, unknown> {
  const stats = asRecord(value);
  exactKeys(stats, CACHE_STATS_KEYS, CACHE_RETENTION_KEYS);
  if (typeof stats.enabled !== "boolean"
      || !Number.isInteger(stats.diskMB) || Number(stats.diskMB) < 32 || Number(stats.diskMB) > 2048
      || !Number.isInteger(stats.memoryMB) || Number(stats.memoryMB) < 1 || Number(stats.memoryMB) > 64
      || !Number.isInteger(stats.coverHours) || Number(stats.coverHours) < 1 || Number(stats.coverHours) > 168) {
    throw invalidResponse();
  }
  for (const key of ["hits", "misses", "entries", "bytes", "memoryBytes", "refreshes", "coalesced"] as const) {
    if (!Number.isSafeInteger(stats[key]) || Number(stats[key]) < 0) throw invalidResponse();
  }
  for (const [key, minimum, maximum] of [["searchHours", 1, 24], ["homeHours", 1, 24], ["detailMinutes", 5, 1440]] as const) {
    if (Object.hasOwn(stats, key) && (!Number.isInteger(stats[key]) || Number(stats[key]) < minimum || Number(stats[key]) > maximum)) throw invalidResponse();
  }
  return {
    ...Object.fromEntries(CACHE_STATS_KEYS.map((key) => [key, stats[key]])),
    ...Object.fromEntries(CACHE_RETENTION_KEYS.filter((key) => Object.hasOwn(stats, key)).map((key) => [key, stats[key]])),
  };
}

function originAddress(value: unknown, error: () => HttpError): string {
  if (typeof value !== "string" || value.length > 2048 || /[?#\\\s]/.test(value)) throw error();
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) throw error();
    return parsed.href;
  } catch { throw error(); }
}

function responsePlugin(value: unknown): Record<string, unknown> {
  const plugin = asRecord(value);
  exactKeys(plugin, ["id", "name", "version", "enabled", "private", "revision", "methods", "mediaHosts", "canRollback"],["segmentHosts","origin","sourceId","grade","digest","repositories","capabilities","pending","candidates","segmentCandidates","rotatingParent"]);
  const id = stringValue(plugin.id, 64);
  if (!ID_PATTERN.test(id) || typeof plugin.enabled !== "boolean" || typeof plugin.private !== "boolean" || typeof plugin.canRollback !== "boolean") {
    throw invalidResponse();
  }
  let sourceId: string | undefined;
  if (plugin.sourceId !== undefined) {
    sourceId = stringValue(plugin.sourceId, 64);
    if (!ID_PATTERN.test(sourceId)) throw invalidResponse();
  }
  let grade: string | undefined;
  if (plugin.grade !== undefined) {
    grade = stringValue(plugin.grade, 16);
    if (!GRADE_VALUES.has(grade)) throw invalidResponse();
  }
  let digest: string | undefined;
  if (plugin.digest !== undefined) {
    digest = stringValue(plugin.digest, 64);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw invalidResponse();
  }
  if (plugin.pending !== undefined && typeof plugin.pending !== "boolean") throw invalidResponse();
  return {
    id,
    name: stringValue(plugin.name, 160),
    version: stringValue(plugin.version, 80),
    enabled: plugin.enabled,
    private: plugin.private,
    revision: responseRevision(plugin.revision),
    methods: methods(plugin.methods),
    ...(plugin.origin ? {origin:originAddress(plugin.origin,invalidResponse)} : {}),
    mediaHosts: responseHostList(plugin.mediaHosts),
    ...(plugin.segmentHosts === undefined ? {} : {segmentHosts: Array.isArray(plugin.segmentHosts) && !plugin.segmentHosts.length ? [] : responseHostList(plugin.segmentHosts)}),
    ...(sourceId === undefined ? {} : {sourceId}),
    ...(grade === undefined ? {} : {grade}),
    ...(digest === undefined ? {} : {digest}),
    ...(plugin.repositories === undefined ? {} : {repositories: responseStringList(plugin.repositories, 64, 512)}),
    ...(plugin.capabilities === undefined ? {} : {capabilities: responseStringList(plugin.capabilities, 64, 128)}),
    ...(plugin.pending === undefined ? {} : {pending: plugin.pending}),
    ...(plugin.rotatingParent === undefined ? {} : {rotatingParent: responseHostList([plugin.rotatingParent])[0]}),
    ...(plugin.segmentCandidates === undefined ? {} : {segmentCandidates:responseHostList(plugin.segmentCandidates)}),
    ...(plugin.candidates === undefined ? {} : {candidates: responseHostList(plugin.candidates)}),
    canRollback: plugin.canRollback,
  };
}

function filterResponse(action: string, value: unknown, privateSpace: boolean, expectedKind?: string): Record<string, unknown> {
  const obj = asRecord(value);
  if (["cacheStats", "cacheClear", "cacheConfig"].includes(action)) return cacheStatsResponse(obj);
  if (action === "list") {
    exactKeys(obj, ["plugins"]);
    const plugins = boundedArray(obj.plugins, 256).map((plugin) => {
      const filtered = responsePlugin(plugin);
      const grade = filtered.grade;
      if (privateSpace ? (!filtered.private && grade !== "missing") : (filtered.private || grade === "adult" || grade === "missing")) throw invalidResponse();
      return filtered;
    });
    return { plugins };
  }
  if (action === "preview") {
    exactKeys(obj, ["id", "name", "version", "mature", "sha256"]);
    const id = stringValue(obj.id, 64);
    const sha256 = stringValue(obj.sha256, 64);
    if (!ID_PATTERN.test(id) || typeof obj.mature !== "boolean" || !SHA256_PATTERN.test(sha256)) throw invalidResponse();
    return { id, name: stringValue(obj.name, 160), version: stringValue(obj.version, 80), mature: obj.mature, sha256 };
  }
  if (action === "permissions") {
    exactKeys(obj, ["ok"]);
    if (obj.ok !== true) throw invalidResponse();
    return { ok: true };
  }
  if (action === "approveCandidate") {
    exactKeys(obj, ["ok", "kind", "host"]);
    if (obj.ok !== true || (obj.kind !== "entry" && obj.kind !== "segment")
        || (expectedKind !== undefined && obj.kind !== expectedKind)
        || typeof obj.host !== "string" || !HOST_PATTERN.test(obj.host) || obj.host !== obj.host.toLowerCase()) throw invalidResponse();
    return { ok: true, kind: obj.kind, host: obj.host };
  }
  exactKeys(obj, ["ok"]);
  if (obj.ok !== true) throw invalidResponse();
  return { ok: true };
}

function validateRequest(action: unknown, value: unknown): { action: string; body: Body; privateSpace: boolean } {
  if (typeof action !== "string" || !["list", "preview", "install", "permissions", "enable", "disable", "remove", "rollback", "approveCandidate", "cacheStats", "cacheClear", "cacheConfig"].includes(action)) throw invalidRequest();
  const body = asRecord(value);
  if (action === "cacheStats") {
    requestExactKeys(body, ["action"]);
    return { action, body, privateSpace: false };
  }
  if (action === "cacheClear") {
    requestExactKeys(body, ["action"], ["id", "expired"]);
    if (Object.hasOwn(body, "id") && Object.hasOwn(body, "expired")) throw invalidRequest();
    if (Object.hasOwn(body, "id")) {
      const id = requestString(body.id, 64);
      if (!ID_PATTERN.test(id)) throw invalidRequest();
    }
    if (Object.hasOwn(body, "expired") && body.expired !== true) throw invalidRequest();
    return { action, body, privateSpace: false };
  }
  if (action === "cacheConfig") {
    requestExactKeys(body, ["action", "enabled", "diskMB", "memoryMB", "coverHours"], CACHE_RETENTION_KEYS);
    if (typeof body.enabled !== "boolean"
        || !Number.isInteger(body.diskMB) || Number(body.diskMB) < 32 || Number(body.diskMB) > 2048
        || !Number.isInteger(body.memoryMB) || Number(body.memoryMB) < 1 || Number(body.memoryMB) > 64
        || !Number.isInteger(body.coverHours) || Number(body.coverHours) < 1 || Number(body.coverHours) > 168) throw invalidRequest();
    for (const [key, minimum, maximum] of [["searchHours", 1, 24], ["homeHours", 1, 24], ["detailMinutes", 5, 1440]] as const) {
      if (Object.hasOwn(body, key) && (!Number.isInteger(body[key]) || Number(body[key]) < minimum || Number(body[key]) > maximum)) throw invalidRequest();
    }
    return { action, body, privateSpace: false };
  }
  const privateSpace = body.space === "private";
  if (body.space !== undefined && body.space !== "private") throw invalidRequest();
  const optional = privateSpace ? ["space"] : [];
  if (action === "approveCandidate") {
    requestExactKeys(body, ["action", "candidateTicket", "kind"], optional);
    const ticket = requestString(body.candidateTicket, 32);
    if (!CANDIDATE_TICKET_PATTERN.test(ticket) || (body.kind !== "entry" && body.kind !== "segment")) throw invalidRequest();
    return { action, body, privateSpace };
  } else if (action === "list") {
    requestExactKeys(body, ["action"], optional);
  } else if (action === "preview") {
    requestExactKeys(body, ["action", "code"], optional);
  } else if (action === "install") {
    requestExactKeys(body, ["action", "id", "code", "sha256", "rating", "mediaHosts", "revision"], [...optional,"segmentHosts","origin"]);
  } else if (action === "permissions") {
    requestExactKeys(body, ["action", "id", "revision", "mediaHosts"], [...optional, "segmentHosts"]);
  } else {
    requestExactKeys(body, ["action", "id", "revision"], optional);
  }
  if (body.action !== action) throw invalidRequest();
  if (action === "preview" || action === "install") {
    // Plugin source is a text file, not a single-line identifier.
    const code = body.code;
    if (typeof code !== "string" || !code.trim() || code.includes("\0")) throw invalidRequest();
    if (new TextEncoder().encode(code).byteLength > CODE_LIMIT) throw invalidRequest();
  }
  if (action === "preview") return { action, body, privateSpace };
  if (action !== "list") {
    const id = requestString(body.id, 64);
    if (!ID_PATTERN.test(id)) throw invalidRequest();
    const revision = requestString(body.revision, 256, true);
    if (!REVISION_PATTERN.test(revision)) throw invalidRequest();
  }
  if (action === "install" || action === "permissions") {
    const roots = mediaHosts(body.mediaHosts, invalidRequest, true);
    const segments = body.segmentHosts === undefined ? [] : mediaHosts(body.segmentHosts, invalidRequest, true);
    const all = [...roots, ...segments];
    if (all.length > 32 || new Set(all).size !== all.length || all.some(host => host !== host.toLowerCase())) throw invalidRequest();
    if (roots.length === 0 && segments.length !== 0) throw invalidRequest();
  }
  if (action === "install") {
    const sha256 = requestString(body.sha256, 64);
    if (!SHA256_PATTERN.test(sha256)) throw invalidRequest();
    if (body.rating !== "normal" && body.rating !== "adult") throw invalidRequest();
    if (body.origin !== undefined) originAddress(body.origin,invalidRequest);
    if ((privateSpace && body.rating !== "adult") || (!privateSpace && body.rating !== "normal")) throw invalidRequest();
  }
  return { action, body, privateSpace };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") || 0);
  if (length > RESPONSE_LIMIT) {
    await response.body?.cancel().catch(() => {});
    throw invalidResponse();
  }
  if (!response.body) throw invalidResponse();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > RESPONSE_LIMIT) {
        await reader.cancel();
        throw invalidResponse();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalidResponse();
  }
}

export async function hghubAdminRoutes(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== PATH) return null;
  requireMethod(request, ["POST"]);
  const auth = await requireAdmin(request, env);
  await requireCsrf(request, auth);
  const parsed = await readJson<unknown>(request, REQUEST_LIMIT);
  const input = requestRecord(parsed);
  const { action, body, privateSpace } = validateRequest(input.action, input);
  const grant = privateSpace ? await requirePrivateGrant(env, auth) : undefined;
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json",
    "x-mytv-admin": "1",
    "x-mytv-user": auth.user.id,
  });
  if (grant !== undefined) headers.set("x-mytv-private-binding", await derivePrivacyGrantBinding(env, grant));
  if (!env.HGHUB_BRIDGE) throw unavailable();
  let upstream: Response;
  try {
    upstream = await env.HGHUB_BRIDGE.fetch(new URL(BRIDGE_URL), {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify(body),
    });
  } catch {
    throw unavailable();
  }
  if (!upstream.ok || upstream.redirected) {
    await upstream.body?.cancel().catch(() => {});
    if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
    if (upstream.redirected) throw unavailable();
    throw upstreamFailure(upstream.status);
  }
  const formatted = filterResponse(action, await readBoundedJson(upstream), privateSpace, action === "approveCandidate" ? String(body.kind) : undefined);
  if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
  const targetId = privateSpace || action === "list" || action === "preview" || action === "approveCandidate"
    || typeof body.id !== "string" ? null : String(body.id);
  await writeAudit(env, auth.user.id, `hghub.${action}`, "hghub_plugin", targetId, {
    space: privateSpace ? "private" : "normal",
  });
  return json(formatted);
}
