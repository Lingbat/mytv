import type { Env } from "../env";
import type { ParsedPlaylist, SourceRow } from "../types";
import { writeAudit } from "../lib/audit";
import { HttpError, json, readJson } from "../lib/http";
import { analyzeLivePlaylist, getLiveSourceContributions } from "../lib/live-source-analysis";
import { countGroups, parsePlaylist } from "../lib/playlist";
import { safeFetchText, validateSourceUrl } from "../lib/safe-fetch";
import { requireAdmin, requireCsrf } from "../lib/session";
import { inspectSource } from "../lib/source-inspect";
import { inspectSubscriptionPreset } from "../lib/subscription-presets";
import { inspectRemoteSubscription } from "../lib/subscriptions";
import {
  createSourceWithVersion,
  ensureDefaultSource,
  getAdminSource,
  getEnabledDefaultSourceId,
  getSourceRow,
  getSourceVersions,
  listAdminSources,
  markSourceRefreshError,
  patchSource,
  saveSourceVersion,
  type SourcePatchFields,
} from "../lib/source-store";

const PREFIX = "/api/admin/sources";
/** JSON envelope can be ~2x the text size due to escaping; parser enforces 1 MiB. */
const MAX_BODY_BYTES = 2_500_000;
const SAMPLE_SIZE = 10;

type RouteKind = "list" | "preview" | "inspect" | "contributions" | "item" | "refresh" | "content" | "versions";

interface RouteMatch {
  kind: RouteKind;
  id?: string;
  allowed: string[];
}

function matchRoute(pathname: string): RouteMatch | null {
  if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return null;
  const rest = pathname.slice(PREFIX.length);
  if (rest === "") return { kind: "list", allowed: ["GET", "POST"] };
  if (rest === "/inspect") return { kind: "inspect", allowed: ["POST"] };
  if (rest === "/preview") return { kind: "preview", allowed: ["POST"] };
  // Static route must be matched before the generic /:id route.
  if (rest === "/contributions") return { kind: "contributions", allowed: ["GET"] };
  const match = /^\/([^/]+)(?:\/(refresh|content|versions))?$/.exec(rest);
  if (!match) return null;
  const id = match[1];
  const sub = match[2];
  if (!sub) return { kind: "item", id, allowed: ["PATCH"] };
  if (sub === "refresh") return { kind: "refresh", id, allowed: ["POST"] };
  if (sub === "content") return { kind: "content", id, allowed: ["PUT"] };
  return { kind: "versions", id, allowed: ["GET"] };
}

function decodeSourceId(raw: string): string {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "invalid_source_id", "直播源 ID 无效");
  }
  if (!id || id.length > 200 || id.includes("/")) {
    throw new HttpError(400, "invalid_source_id", "直播源 ID 无效");
  }
  return id;
}

function parseOptionalExcludeSourceId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_source_id", "排除的直播源 ID 无效");
  }
  return decodeSourceId(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  return value as Record<string, unknown>;
}

function parseName(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "invalid_source_name", "直播源名称不能为空");
  const name = value.trim();
  if (name.length < 1 || name.length > 80) {
    throw new HttpError(400, "invalid_source_name", "直播源名称长度需为 1–80 个字符");
  }
  return name;
}

function parseBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new HttpError(400, "invalid_field", `${field} 必须为布尔值`);
  }
  return value;
}

function parsePriority(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new HttpError(400, "invalid_priority", "优先级必须为 0–10000 的整数");
  }
  return value;
}

function parseInputKind(value: unknown): "url" | "text" | "upload" {
  if (value !== "url" && value !== "text" && value !== "upload") {
    throw new HttpError(400, "invalid_input_kind", "inputKind 必须为 url、text 或 upload");
  }
  return value;
}

function parseRemoteUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "invalid_source_url", "请填写远程源地址");
  }
  const remoteUrl = value.trim();
  // Synchronous scheme/credential/IP check gives an early readable error.
  validateSourceUrl(remoteUrl);
  return remoteUrl;
}

function fileNameHintFromUrl(url: string): string | undefined {
  try {
    const path = new URL(url).pathname;
    const segment = path.split("/").filter(Boolean).pop();
    return segment || undefined;
  } catch {
    return undefined;
  }
}

interface LoadedPlaylist {
  content: string;
  parsed: ParsedPlaylist;
}

async function loadPlaylistForUrl(remoteUrl: string, nameHint?: string): Promise<LoadedPlaylist> {
  const fetched = await safeFetchText(remoteUrl);
  const parsed = parsePlaylist(fetched.text, fileNameHintFromUrl(remoteUrl) ?? nameHint);
  return { content: fetched.text, parsed };
}

function loadPlaylistForText(text: unknown, nameHint?: string): LoadedPlaylist {
  if (typeof text !== "string") {
    throw new HttpError(400, "invalid_field", "请提供直播源文本内容");
  }
  const parsed = parsePlaylist(text, nameHint);
  return { content: text, parsed };
}

function safeStoredError(message: string): string {
  const cleaned = message
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[地址已隐藏]")
    .slice(0, 400)
    .trim();
  return cleaned || "刷新失败，请稍后重试";
}

async function loadLiveSourceForWrite(env: Env, id: string): Promise<SourceRow> {
  const row = await getSourceRow(env, id);
  if (!row) throw new HttpError(404, "source_not_found", "直播源不存在");
  if (row.type !== "live") {
    throw new HttpError(409, "unsupported_source_type", "v1 仅支持管理直播源");
  }
  return row;
}

/* -------------------------------------------------------------------------- */
/* Handlers                                                                   */
/* -------------------------------------------------------------------------- */

/** Inspect one administrator-selected document. Never follow child entries. */
async function handleInspect(request: Request): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  if (body.inputKind === "preset") {
    if (typeof body.presetKey !== "string" || !body.presetKey.trim()) {
      throw new HttpError(400, "invalid_preset_key", "请选择固定入口");
    }
    const loaded = await inspectSubscriptionPreset(body.presetKey.trim());
    return json(loaded.inspection);
  }
  if (body.inputKind === "text" && typeof body.text === "string") {
    return json(inspectSource(body.text));
  }
  if (body.inputKind !== "url" || typeof body.remoteUrl !== "string") {
    throw new HttpError(400, "invalid_field", "请提供订阅网址或文本");
  }
  const loaded = await inspectRemoteSubscription(body.remoteUrl);
  return json(loaded.inspection);
}

async function handlePreview(request: Request, env: Env): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const inputKind = parseInputKind(body.inputKind);
  const excludeSourceId = parseOptionalExcludeSourceId(body.excludeSourceId);
  const nameHint = typeof body.name === "string" ? body.name : undefined;
  let loaded: LoadedPlaylist;
  if (inputKind === "url") {
    loaded = await loadPlaylistForUrl(parseRemoteUrl(body.remoteUrl), nameHint);
  } else {
    loaded = loadPlaylistForText(body.text, nameHint);
  }
  const { parsed } = loaded;
  const incremental = await analyzeLivePlaylist(env, parsed, { excludeSourceId });
  return json({
    format: parsed.format,
    channelCount: parsed.channels.length,
    urlCount: parsed.urlCount,
    groups: countGroups(parsed.channels),
    warnings: parsed.warnings,
    sample: parsed.channels.slice(0, SAMPLE_SIZE).map((channel) => ({
      group: channel.groupName,
      title: channel.title,
      lineCount: channel.lines.length,
    })),
    incremental,
  });
}

async function handleList(env: Env): Promise<Response> {
  return json({ sources: await listAdminSources(env) });
}

async function handleCreate(
  request: Request,
  env: Env,
  authUserId: string,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const rawType = body.type;
  if (rawType === "vod") {
    throw new HttpError(501, "unsupported_source_type", "点播（vod）类型在 v1 暂不支持，目前仅支持直播源");
  }
  if (rawType !== undefined && rawType !== "live") {
    throw new HttpError(400, "invalid_source_type", "仅支持 live 类型直播源");
  }
  const inputKind = parseInputKind(body.inputKind);
  const name = parseName(body.name);
  const enabled = body.enabled === undefined ? true : parseBoolean(body.enabled, "enabled");
  const priority = body.priority === undefined ? 100 : parsePriority(body.priority);
  const isDefault = body.isDefault === undefined ? false : parseBoolean(body.isDefault, "isDefault");
  if (isDefault && !enabled) {
    throw new HttpError(400, "invalid_default", "默认源必须处于启用状态");
  }
  let remoteUrl: string | null = null;
  let loaded: LoadedPlaylist;
  if (inputKind === "url") {
    remoteUrl = parseRemoteUrl(body.remoteUrl);
    loaded = await loadPlaylistForUrl(remoteUrl, name);
  } else {
    loaded = loadPlaylistForText(body.text, name);
  }
  const incremental = await analyzeLivePlaylist(env, loaded.parsed);
  const previousDefaultId = isDefault ? await getEnabledDefaultSourceId(env) : null;
  const sourceId = await createSourceWithVersion(env, {
    name,
    inputKind,
    remoteUrl,
    content: loaded.content,
    parsed: loaded.parsed,
    enabled,
    priority,
    isDefault,
    createdBy: authUserId,
  });
  const source = await getAdminSource(env, sourceId);
  if (!source) throw new HttpError(500, "source_create_failed", "直播源创建后无法读取，请刷新后重试");
  await writeAudit(env, authUserId, "source.create", "source", sourceId, {
    name,
    type: "live",
    inputKind,
    priority,
    enabled,
    isDefault,
    format: loaded.parsed.format,
    channelCount: loaded.parsed.channels.length,
    urlCount: loaded.parsed.urlCount,
    newChannelCount: incremental.newChannelCount,
    newUniqueUrlCount: incremental.newUniqueUrlCount,
    resourceDuplicateRate: incremental.resourceDuplicateRate,
    versionId: source.versionId,
  });
  if (isDefault) {
    const currentDefaultId = await getEnabledDefaultSourceId(env);
    if (currentDefaultId === sourceId) {
      await writeAudit(env, authUserId, "source.default", "source", sourceId, {
        from: previousDefaultId,
        to: sourceId,
        via: "source.create",
      });
    }
  }
  return json({ source }, 201);
}

async function handlePatch(
  request: Request,
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  const row = await loadLiveSourceForWrite(env, id);
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  if (body.type !== undefined && body.type !== row.type) {
    throw new HttpError(400, "invalid_source_type", "不支持修改直播源类型（v1 仅支持 live）");
  }
  const patch: SourcePatchFields = {};
  if (body.name !== undefined) patch.name = parseName(body.name);
  if (body.enabled !== undefined) patch.enabled = parseBoolean(body.enabled, "enabled");
  if (body.priority !== undefined) patch.priority = parsePriority(body.priority);
  if (body.isDefault !== undefined) patch.isDefault = parseBoolean(body.isDefault, "isDefault");
  const effectiveEnabled = patch.enabled !== undefined ? patch.enabled : row.enabled === 1;
  if (patch.isDefault === true && !effectiveEnabled) {
    throw new HttpError(400, "invalid_default", "默认源必须处于启用状态");
  }
  const outcome = await patchSource(env, row, patch);
  if (outcome.metadataChanged) {
    await writeAudit(env, authUserId, "source.update", "source", id, {
      fields: outcome.changedFields,
      name: outcome.source.name,
      enabled: outcome.source.enabled,
      priority: outcome.source.priority,
    });
  }
  if (outcome.defaultChanged) {
    await writeAudit(
      env,
      authUserId,
      "source.default",
      "source",
      outcome.currentDefaultId ?? id,
      {
        from: outcome.previousDefaultId,
        to: outcome.currentDefaultId,
        triggeredBy: id,
      },
    );
  }
  return json({ source: outcome.source });
}

async function handleRefresh(
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  const row = await loadLiveSourceForWrite(env, id);
  if (row.input_kind !== "url") {
    throw new HttpError(409, "refresh_not_supported", "仅远程 URL 类型的直播源支持刷新");
  }
  const remoteUrl = (row.remote_url ?? "").trim();
  if (!remoteUrl) {
    throw new HttpError(409, "refresh_not_supported", "该直播源没有保存远程地址，无法刷新");
  }
  let version: { id: string; format: string; channelCount: number; urlCount: number };
  try {
    const fetched = await safeFetchText(remoteUrl);
    const parsed = parsePlaylist(fetched.text, fileNameHintFromUrl(remoteUrl));
    version = await saveSourceVersion(env, {
      sourceId: row.id,
      content: fetched.text,
      parsed,
      createdBy: authUserId,
    });
  } catch (error) {
    const message = safeStoredError(
      error instanceof HttpError ? error.message : "刷新失败，请稍后重试",
    );
    try {
      await markSourceRefreshError(env, row.id, message);
    } catch {
      /* keep the original refresh error */
    }
    try {
      await writeAudit(env, authUserId, "source.refresh", "source", row.id, {
        ok: false,
        error: message,
      });
    } catch {
      /* audit failure must not hide the refresh error */
    }
    throw new HttpError(502, "source_refresh_failed", message);
  }
  await writeAudit(env, authUserId, "source.refresh", "source", row.id, {
    ok: true,
    versionId: version.id,
    format: version.format,
    channelCount: version.channelCount,
    urlCount: version.urlCount,
  });
  const source = await getAdminSource(env, row.id);
  if (!source) throw new HttpError(404, "source_not_found", "直播源不存在或已被移除");
  return json({ source });
}

async function handleContent(
  request: Request,
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  const row = await loadLiveSourceForWrite(env, id);
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  if (typeof body.text !== "string") {
    throw new HttpError(400, "invalid_field", "请提供直播源文本内容");
  }
  const parsed = parsePlaylist(body.text, row.name);
  const version = await saveSourceVersion(env, {
    sourceId: row.id,
    content: body.text,
    parsed,
    createdBy: authUserId,
  });
  await writeAudit(env, authUserId, "source.content", "source", row.id, {
    versionId: version.id,
    format: version.format,
    channelCount: version.channelCount,
    urlCount: version.urlCount,
  });
  const source = await getAdminSource(env, row.id);
  if (!source) throw new HttpError(404, "source_not_found", "直播源不存在或已被移除");
  return json({ source });
}

async function handleVersions(env: Env, id: string): Promise<Response> {
  const row = await getSourceRow(env, id);
  if (!row) throw new HttpError(404, "source_not_found", "直播源不存在");
  return json({ sourceId: id, versions: await getSourceVersions(env, id) });
}

async function handleContributions(env: Env): Promise<Response> {
  return json(await getLiveSourceContributions(env));
}

/**
 * Admin source management endpoints. All of them require an admin session;
 * every non-GET request also requires the session CSRF token.
 */
export async function sourcesRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const route = matchRoute(pathname);
  if (!route) return null;
  const method = request.method.toUpperCase();
  if (!route.allowed.includes(method)) {
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }
  const auth = await requireAdmin(request, env);
  if (method !== "GET") await requireCsrf(request, auth);
  if (route.kind === "inspect") return handleInspect(request);
  await ensureDefaultSource(env);
  const id = route.id === undefined ? "" : decodeSourceId(route.id);
  switch (route.kind) {
    case "list":
      return method === "GET" ? handleList(env) : handleCreate(request, env, auth.user.id);
    case "preview":
      return handlePreview(request, env);
    case "contributions":
      return handleContributions(env);
    case "item":
      return handlePatch(request, env, id, auth.user.id);
    case "refresh":
      return handleRefresh(env, id, auth.user.id);
    case "content":
      return handleContent(request, env, id, auth.user.id);
    case "versions":
      return handleVersions(env, id);
  }
}
