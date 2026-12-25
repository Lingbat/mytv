import type { Env } from "../env";
import { writeAudit } from "../lib/audit";
import { HttpError, json, readJson } from "../lib/http";
import {
  deleteRadioSource,
  getRadioAdminSource,
  importRadioSource,
  listRadioAdminSources,
  previewRadioInput,
  refreshRadioSource,
  replaceRadioSourceUrl,
  safeRadioAdminError,
  saveRadioSourceContentVersion,
  toggleRadioSource,
  updateRadioSource,
  type RadioSourceUpdatePatch,
  type RadioWritableInputKind,
} from "../lib/radio-admin-store";
import { requireAdmin, requireCsrf } from "../lib/session";
import { ensureBuiltinMusicRadio, ensureBuiltinRadio } from "../lib/radio-builtin";

const PREFIX = "/api/admin/radio";
/** JSON envelope can be ~2x the text size due to escaping; parser enforces 1 MiB. */
const MAX_BODY_BYTES = 2_500_000;

type RouteKind = "list_create" | "preview" | "item" | "refresh" | "content" | "url";

interface RouteMatch {
  kind: RouteKind;
  id?: string;
  allowed: string[];
}

function matchRoute(pathname: string): RouteMatch | null {
  if (pathname === `${PREFIX}/sources`) {
    return { kind: "list_create", allowed: ["GET", "POST"] };
  }
  if (pathname === `${PREFIX}/preview`) {
    return { kind: "preview", allowed: ["POST"] };
  }
  const match = /^\/api\/admin\/radio\/sources\/([^/]+)(?:\/(refresh|content|url))?$/.exec(pathname);
  if (!match) return null;
  if (match[2] === "refresh") {
    return { kind: "refresh", id: match[1], allowed: ["POST"] };
  }
  if (match[2] === "content") {
    return { kind: "content", id: match[1], allowed: ["POST"] };
  }
  if (match[2] === "url") {
    return { kind: "url", id: match[1], allowed: ["POST"] };
  }
  return { kind: "item", id: match[1], allowed: ["PATCH", "DELETE"] };
}

function decodeSourceId(raw: string): string {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "invalid_source_id", "电台来源 ID 无效");
  }
  if (!id || id.length > 200 || id.includes("/") || id.includes("\u0000")) {
    throw new HttpError(400, "invalid_source_id", "电台来源 ID 无效");
  }
  return id;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  return value as Record<string, unknown>;
}

function parseName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_source_name", "电台来源名称不能为空");
  }
  const name = value.trim();
  if (name.length < 1 || name.length > 80) {
    throw new HttpError(400, "invalid_source_name", "电台来源名称长度需为 1–80 个字符");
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

function parseInputKind(value: unknown): RadioWritableInputKind {
  if (value === "url" || value === "text" || value === "upload") return value;
  throw new HttpError(400, "invalid_input_kind", "inputKind 必须为 url、text 或 upload");
}

function bodyText(body: Record<string, unknown>): unknown {
  return body.text !== undefined ? body.text : body.content;
}

function bodyNameHint(body: Record<string, unknown>): string | undefined {
  if (typeof body.nameHint === "string" && body.nameHint.trim()) return body.nameHint.trim();
  if (typeof body.name === "string" && body.name.trim()) return body.name.trim();
  return undefined;
}

function auditedSummary(source: {
  id: string;
  name: string;
  inputKind: string;
  enabled: boolean;
  priority: number;
  versionId: string | null;
  format: string | null;
  stationCount: number;
  streamCount: number;
}): Record<string, unknown> {
  return {
    name: source.name,
    inputKind: source.inputKind,
    enabled: source.enabled,
    priority: source.priority,
    versionId: source.versionId,
    format: source.format,
    stationCount: source.stationCount,
    streamCount: source.streamCount,
  };
}

async function handlePreview(
  request: Request,
  env: Env,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const inputKind = parseInputKind(body.inputKind);
  const nameHint = bodyNameHint(body);
  const remoteUrl = typeof body.remoteUrl === "string" ? body.remoteUrl : undefined;
  const text = bodyText(body);
  const preview = await previewRadioInput(env, {
    inputKind,
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(typeof text === "string" ? { text } : {}),
    ...(nameHint !== undefined ? { nameHint } : {}),
  });
  return json(preview);
}

async function handleList(env: Env): Promise<Response> {
  await ensureBuiltinRadio(env);
  await ensureBuiltinMusicRadio(env);
  return json({ sources: await listRadioAdminSources(env) });
}

async function handleCreate(
  request: Request,
  env: Env,
  authUserId: string,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const name = parseName(body.name);
  const inputKind = parseInputKind(body.inputKind);
  const enabled = body.enabled === undefined ? true : parseBoolean(body.enabled, "enabled");
  const priority = body.priority === undefined ? 100 : parsePriority(body.priority);
  let remoteUrl: string | undefined;
  let text: string | undefined;
  if (inputKind === "url") {
    if (typeof body.remoteUrl !== "string" || !body.remoteUrl.trim()) {
      throw new HttpError(400, "invalid_source_url", "请填写远程电台源地址");
    }
    remoteUrl = body.remoteUrl.trim();
  } else {
    const rawText = bodyText(body);
    if (typeof rawText !== "string") {
      throw new HttpError(400, "invalid_field", "请提供电台源文本内容");
    }
    text = rawText;
  }

  const source = await importRadioSource(env, {
    name,
    inputKind,
    enabled,
    priority,
    createdBy: authUserId,
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    ...(text !== undefined ? { text } : {}),
  });
  await writeAudit(
    env,
    authUserId,
    "radio_source.create",
    "radio_source",
    source.id,
    auditedSummary(source),
  );
  return json({ source }, 201);
}

async function handlePatch(
  request: Request,
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const patch: RadioSourceUpdatePatch = {};
  if (body.name !== undefined) patch.name = parseName(body.name);
  if (body.enabled !== undefined) patch.enabled = parseBoolean(body.enabled, "enabled");
  if (body.priority !== undefined) patch.priority = parsePriority(body.priority);
  const fields = Object.keys(patch);
  if (fields.length === 0) {
    throw new HttpError(400, "invalid_request", "缺少要更新的字段");
  }

  const source =
    fields.length === 1 && patch.enabled !== undefined
      ? await toggleRadioSource(env, id, patch.enabled)
      : await updateRadioSource(env, id, patch);
  await writeAudit(env, authUserId, "radio_source.update", "radio_source", id, {
    fields,
    ...auditedSummary(source),
  });
  return json({ source });
}

async function handleContentUpdate(
  request: Request,
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  const existing = await getRadioAdminSource(env, id);
  if (!existing) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  if (existing.builtin) {
    throw new HttpError(409, "radio_builtin_readonly", "内置电台来源不可修改内容");
  }
  if (existing.inputKind === "url") {
    throw new HttpError(409, "radio_url_content_update_unsupported", "远程 URL 来源请使用刷新更新内容");
  }
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const text = bodyText(body);
  if (typeof text !== "string" || !text.trim()) {
    throw new HttpError(400, "invalid_field", "请提供新的电台 M3U / TXT 内容");
  }
  const source = await saveRadioSourceContentVersion(env, id, {
    content: text,
    createdBy: authUserId,
  });
  await writeAudit(env, authUserId, "radio_source.update_content", "radio_source", id, {
    ...auditedSummary(source),
    fields: ["content"],
  });
  return json({ source });
}

async function handleDelete(
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  const source = await deleteRadioSource(env, id);
  await writeAudit(env, authUserId, "radio_source.delete", "radio_source", id, {
    ...auditedSummary(source),
    versionCount: source.versionCount,
  });
  return json({ deleted: true, source });
}

async function handleUrlUpdate(
  request: Request,
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  if (typeof body.remoteUrl !== "string" || !body.remoteUrl.trim()) {
    throw new HttpError(400, "invalid_source_url", "请填写新的远程电台源地址");
  }
  let source;
  try {
    source = await replaceRadioSourceUrl(env, id, body.remoteUrl.trim(), authUserId);
  } catch (error) {
    const message = safeRadioAdminError(error, "更换远程地址失败，请稍后重试");
    if (error instanceof HttpError) throw new HttpError(error.status, error.code, message);
    throw new HttpError(502, "radio_url_update_failed", message);
  }
  await writeAudit(env, authUserId, "radio_source.update_url", "radio_source", id, {
    ...auditedSummary(source),
    fields: ["remoteUrl"],
  });
  return json({ source });
}

async function handleRefresh(
  env: Env,
  id: string,
  authUserId: string,
): Promise<Response> {
  try {
    const source = await refreshRadioSource(env, id, authUserId);
    await writeAudit(env, authUserId, "radio_source.refresh", "radio_source", id, {
      ok: true,
      versionId: source.versionId,
      format: source.format,
      stationCount: source.stationCount,
      streamCount: source.streamCount,
    });
    return json({ source });
  } catch (error) {
    const safeMessage = safeRadioAdminError(error, "刷新失败，请稍后重试");
    try {
      await writeAudit(env, authUserId, "radio_source.refresh", "radio_source", id, {
        ok: false,
        error: safeMessage,
      });
    } catch {
      /* audit failure must not hide the refresh error */
    }
    if (error instanceof HttpError) {
      throw new HttpError(error.status, error.code, safeMessage);
    }
    throw new HttpError(502, "radio_refresh_failed", safeMessage);
  }
}

/**
 * Admin radio source management endpoints:
 *   GET   /api/admin/radio/sources
 *   POST  /api/admin/radio/preview
 *   POST  /api/admin/radio/sources
 *   PATCH /api/admin/radio/sources/:id
 *   DELETE /api/admin/radio/sources/:id
 *   POST  /api/admin/radio/sources/:id/content
 *   POST  /api/admin/radio/sources/:id/url
 *   POST  /api/admin/radio/sources/:id/refresh
 *
 * All endpoints require an admin session; mutations also require the
 * session-bound CSRF token. Responses never include upstream URLs or headers.
 */
export async function radioAdminRoutes(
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

  switch (route.kind) {
    case "list_create":
      return method === "GET" ? handleList(env) : handleCreate(request, env, auth.user.id);
    case "preview":
      return handlePreview(request, env);
    case "item": {
      const id = decodeSourceId(route.id ?? "");
      return method === "DELETE"
        ? handleDelete(env, id, auth.user.id)
        : handlePatch(request, env, id, auth.user.id);
    }
    case "content":
      return handleContentUpdate(
        request,
        env,
        decodeSourceId(route.id ?? ""),
        auth.user.id,
      );
    case "url":
      return handleUrlUpdate(
        request,
        env,
        decodeSourceId(route.id ?? ""),
        auth.user.id,
      );
    case "refresh":
      return handleRefresh(env, decodeSourceId(route.id ?? ""), auth.user.id);
  }
}
