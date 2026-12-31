import type { Env } from "../env";
import type { AuthContext } from "../types";
import { writeAudit } from "../lib/audit";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAdmin, requireCsrf } from "../lib/session";
import { inspectSource } from "../lib/source-inspect";
import {
  getSubscriptionPreset,
  inspectSubscriptionPreset,
  listSubscriptionPresets,
} from "../lib/subscription-presets";
import {
  checkSelectedSubscriptionEntries,
  createSubscription,
  deleteSubscription,
  getSubscription,
  inspectRemoteSubscription,
  listSubscriptions,
  DEFAULT_SUBSCRIPTION_PAGE_SIZE,
  MAX_SUBSCRIPTION_CHECKS,
  MAX_SUBSCRIPTION_KEYWORD,
  MAX_SUBSCRIPTION_PAGE_SIZE,
  MAX_SUBSCRIPTION_NAME,
  rollbackSubscription,
  type MutableSubscriptionOptions,
  type SubscriptionDetail,
  type SubscriptionInputKind,
} from "../lib/subscriptions";
import {
  refreshSubscriptionAndSources,
  runDailySubscriptionRefresh,
} from "../lib/vod-refresh";

const PREFIX = "/api/admin/subscriptions";
const MAX_CREATE_BODY_BYTES = 2_500_000;
const MAX_ACTION_BODY_BYTES = 32_768;

type RouteMatch =
  | { kind: "list"; allowed: string[] }
  | { kind: "presets"; allowed: string[] }
  | { kind: "refreshDue"; allowed: string[] }
  | { kind: "item"; id: string; allowed: string[] }
  | { kind: "refresh"; id: string; allowed: string[] }
  | { kind: "rollback"; id: string; allowed: string[] }
  | { kind: "check"; id: string; allowed: string[] };

function matchRoute(pathname: string): RouteMatch | null {
  if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return null;
  const rest = pathname.slice(PREFIX.length);
  if (rest === "") return { kind: "list", allowed: ["GET", "POST"] };
  if (rest === "/presets") return { kind: "presets", allowed: ["GET"] };
  if (rest === "/refresh-due") return { kind: "refreshDue", allowed: ["POST"] };
  const match = /^\/([^/]+)(?:\/(refresh|rollback|check))?$/.exec(rest);
  if (!match) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "invalid_subscription_id", "订阅 ID 无效");
  }
  if (!id || id.length > 100 || /[\u0000-\u001f\u007f/]/.test(id)) {
    throw new HttpError(400, "invalid_subscription_id", "订阅 ID 无效");
  }
  const action = match[2];
  if (!action) return { kind: "item", id, allowed: ["GET", "DELETE"] };
  if (action === "refresh") return { kind: "refresh", id, allowed: ["POST"] };
  if (action === "rollback") return { kind: "rollback", id, allowed: ["POST"] };
  return { kind: "check", id, allowed: ["POST"] };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  return value as Record<string, unknown>;
}

function parseName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_subscription_name", "订阅名称不能为空");
  }
  const name = value.trim();
  if (!name || name.length > MAX_SUBSCRIPTION_NAME) {
    throw new HttpError(
      400,
      "invalid_subscription_name",
      `订阅名称长度需为 1–${MAX_SUBSCRIPTION_NAME} 个字符`,
    );
  }
  return name;
}

function parseInputKind(value: unknown): SubscriptionInputKind | "preset" {
  if (value !== "url" && value !== "text" && value !== "preset") {
    throw new HttpError(400, "invalid_input_kind", "inputKind 必须为 url、text 或 preset");
  }
  return value;
}

function parsePresetKey(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "invalid_preset_key", "请选择固定入口");
  }
  return value.trim();
}

function parseOptionalExpectedVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new HttpError(400, "invalid_expected_version", "expectedVersion 必须是正整数");
  }
  return value;
}

function parseOptionalIdempotencyKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string"
    || value.length < 1
    || value.length > 128
    || !/^[A-Za-z0-9._:-]+$/.test(value)
  ) {
    throw new HttpError(
      400,
      "invalid_idempotency_key",
      "idempotencyKey 需为 1–128 位 ASCII 字母、数字或 . _ : -",
    );
  }
  return value;
}

function parseListLimit(value: string | null): number {
  if (value === null || value === "") return DEFAULT_SUBSCRIPTION_PAGE_SIZE;
  if (!/^[0-9]{1,3}$/.test(value)) {
    throw new HttpError(400, "invalid_subscription_limit", `分页大小需为 1–${MAX_SUBSCRIPTION_PAGE_SIZE} 的整数`);
  }
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SUBSCRIPTION_PAGE_SIZE) {
    throw new HttpError(400, "invalid_subscription_limit", `分页大小需为 1–${MAX_SUBSCRIPTION_PAGE_SIZE} 的整数`);
  }
  return limit;
}

function parseRollbackVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new HttpError(400, "invalid_rollback_version", "回滚版本必须是有效的历史版本号");
  }
  return value;
}

function parseKeyword(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_keyword", "keyword 必须是字符串");
  }
  const keyword = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(keyword) || keyword.length > MAX_SUBSCRIPTION_KEYWORD) {
    throw new HttpError(400, "invalid_keyword", `关键词长度不能超过 ${MAX_SUBSCRIPTION_KEYWORD} 个字符`);
  }
  return keyword;
}

function parseIntArray(value: unknown): number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SUBSCRIPTION_CHECKS) {
    throw new HttpError(400, "invalid_check_indices", `请选择 1–${MAX_SUBSCRIPTION_CHECKS} 个条目进行检测`);
  }
  const indices = value.map((item) => {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0) {
      throw new HttpError(400, "invalid_check_indices", "检测条目索引无效");
    }
    return item;
  });
  if (new Set(indices).size !== indices.length) {
    throw new HttpError(400, "invalid_check_indices", "检测条目不能重复选择");
  }
  return indices;
}

/** Refresh accepts an empty body as well as `{ expectedVersion? }`. */
async function readOptionalObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > maxBytes) {
    throw new HttpError(413, "payload_too_large", "提交内容过大");
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new HttpError(413, "payload_too_large", "提交内容过大");
  }
  if (buffer.byteLength === 0) return {};
  try {
    return asRecord(JSON.parse(new TextDecoder().decode(buffer)));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_json", "请求内容不是合法 JSON");
  }
}

async function handleCreate(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_CREATE_BODY_BYTES));
  const inputKind = parseInputKind(body.inputKind);
  const idempotencyKey = parseOptionalIdempotencyKey(body.idempotencyKey);

  let name: string;
  let remoteUrl: string | null = null;
  let inspection: SubscriptionDetail["inspection"];
  let storedInputKind: SubscriptionInputKind;
  if (inputKind === "preset") {
    const presetKey = parsePresetKey(body.presetKey);
    const preset = getSubscriptionPreset(presetKey);
    if (!preset) {
      throw new HttpError(400, "invalid_preset_key", "固定入口不存在");
    }
    name = body.name === undefined ? preset.name : parseName(body.name);
    const loaded = await inspectSubscriptionPreset(preset);
    remoteUrl = preset.url;
    inspection = loaded.inspection;
    storedInputKind = "url";
  } else if (inputKind === "url") {
    name = parseName(body.name);
    if (typeof body.remoteUrl !== "string" || !body.remoteUrl.trim()) {
      throw new HttpError(400, "invalid_subscription_url", "请填写远程订阅地址");
    }
    const loaded = await inspectRemoteSubscription(body.remoteUrl.trim());
    remoteUrl = loaded.remoteUrl;
    inspection = loaded.inspection;
    storedInputKind = "url";
  } else {
    name = parseName(body.name);
    if (typeof body.text !== "string") {
      throw new HttpError(400, "invalid_field", "请提供订阅文本内容");
    }
    inspection = inspectSource(body.text);
    storedInputKind = "text";
  }

  const subscription = await createSubscription(env, {
    name,
    inputKind: storedInputKind,
    remoteUrl,
    inspection,
    createdBy: auth.user.id,
    idempotencyKey,
  });
  return json({ subscription }, 201);
}

async function handleRefresh(
  request: Request,
  env: Env,
  id: string,
  auth: AuthContext,
): Promise<Response> {
  const body = await readOptionalObject(request, MAX_ACTION_BODY_BYTES);
  const options: MutableSubscriptionOptions = {
    expectedVersion: parseOptionalExpectedVersion(body.expectedVersion),
    createdBy: auth.user.id,
  };
  const result = await refreshSubscriptionAndSources(env, id, options);
  return json({
    subscription: result.summary,
    inspection: result.inspection,
    sources: result.sources,
  });
}

async function handleRollback(
  request: Request,
  env: Env,
  id: string,
  auth: AuthContext,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_ACTION_BODY_BYTES));
  const targetVersion = parseRollbackVersion(body.version);
  const subscription = await rollbackSubscription(env, id, targetVersion, {
    expectedVersion: parseOptionalExpectedVersion(body.expectedVersion),
    createdBy: auth.user.id,
  });
  return json({ subscription });
}

async function handleDelete(
  request: Request,
  env: Env,
  id: string,
  auth: AuthContext,
): Promise<Response> {
  // DELETE has no required body. The storage helper reads only the header
  // before removing all versions, so even a corrupt snapshot can be deleted.
  const deleted = await deleteSubscription(env, id, auth.user.id);
  if (!deleted) {
    throw new HttpError(404, "subscription_not_found", "订阅不存在或已被移除");
  }
  return json({ ok: true });
}

async function handleCheck(
  request: Request,
  env: Env,
  id: string,
  auth: AuthContext,
): Promise<Response> {
  const body = asRecord(await readJson<unknown>(request, MAX_ACTION_BODY_BYTES));
  const indices = parseIntArray(body.indices);
  const keyword = parseKeyword(body.keyword);
  const results = await checkSelectedSubscriptionEntries(env, id, indices, keyword);
  await writeAudit(env, auth.user.id, "subscription.check", "subscription", id, {
    indices,
    results: results.map((result) => ({ name: result.name, status: result.status })),
  });
  return json({ results });
}

/**
 * 管理员订阅管理路由：
 *
 *   GET    /api/admin/subscriptions
 *   GET    /api/admin/subscriptions/presets
 *   POST   /api/admin/subscriptions/refresh-due
 *   POST   /api/admin/subscriptions
 *   GET    /api/admin/subscriptions/:id
 *   POST   /api/admin/subscriptions/:id/refresh
 *   POST   /api/admin/subscriptions/:id/rollback
 *   DELETE /api/admin/subscriptions/:id
 *   POST   /api/admin/subscriptions/:id/check
 *
 * 全部要求管理员会话；写操作同时要求会话绑定的 CSRF token。未知路径返回
 * null，由主路由转为 404。只保存解析快照，不保存插件正文或原始文本。
 */
export async function subscriptionsRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const match = matchRoute(pathname);
  if (!match) return null;
  const method = request.method.toUpperCase();
  requireMethod(request, match.allowed);

  const auth = await requireAdmin(request, env);
  if (method !== "GET") await requireCsrf(request, auth);

  if (match.kind === "presets") {
    return json({ presets: listSubscriptionPresets() });
  }
  if (match.kind === "refreshDue") {
    return json(await runDailySubscriptionRefresh(env, { actorId: auth.user.id }));
  }

  if (match.kind === "list") {
    if (method === "GET") {
      const url = new URL(request.url);
      const page = await listSubscriptions(env, {
        limit: parseListLimit(url.searchParams.get("limit")),
        cursor: url.searchParams.get("cursor"),
      });
      return json({
        subscriptions: page.subscriptions,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        presets: listSubscriptionPresets(),
      });
    }
    return handleCreate(request, env, auth);
  }

  if (match.kind === "item") {
    if (method === "GET") {
      const detail = await getSubscription(env, match.id);
      if (!detail) throw new HttpError(404, "subscription_not_found", "订阅不存在或已被移除");
      return json(detail);
    }
    return handleDelete(request, env, match.id, auth);
  }
  if (match.kind === "refresh") return handleRefresh(request, env, match.id, auth);
  if (match.kind === "rollback") return handleRollback(request, env, match.id, auth);
  return handleCheck(request, env, match.id, auth);
}
