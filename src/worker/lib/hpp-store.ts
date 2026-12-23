import {sha256Hex} from "./crypto";
import {reviewedRuntimeSource} from "./hpp-compatibility";
import {readHppReviewMeta} from "./hpp-meta";
import type { Env } from "../env";
import { HttpError } from "./http";
import {
  HPP_PLUGIN_ID_PATTERN,
  HPP_SEMVER3_PATTERN,
  MAX_HPP_PLUGIN_ID_CHARS,
  MAX_HPP_PLUGIN_NAME_CHARS,
  MAX_HPP_PLUGIN_VERSION_CHARS,
  MAX_HPP_RUNTIME_CODE_BYTES,
  readHppRuntimeMeta,
  type HppRuntimeMeta,
} from "./hpp-meta";
import { isHppPublicDestination } from "./hpp-net";
import { validateSourceUrl } from "./safe-fetch";

/** HPP 插件代码的严格 UTF-8 字节上限（与 migration 0011 的 CHECK 一致）。 */
export const MAX_HPP_CODE_BYTES = MAX_HPP_RUNTIME_CODE_BYTES;
/** 同时启用的 HPP 插件上限。 */
export const MAX_ENABLED_HPP_PLUGINS = 12;
/** 受限 API 代理单次响应的字节上限。 */
export const MAX_HPP_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 受限 API 代理的整体超时时间。 */
export const HPP_HTTP_TIMEOUT_MS = 12_000;
/** 每用户/每插件固定窗口请求预算。 */
export const HPP_RATE_WINDOW_MS = 60_000;
export const HPP_RATE_MAX_REQUESTS = 60;

const MAX_HOST_INPUT_LENGTH = 260;
const MAX_HOST_LENGTH = 253;

export interface HppPluginSummary {
  id: string;
  pluginId: string;
  name: string;
  version: string;
  enabled: boolean;
  apiHost: string;
  mediaHost: string;
}

/** 登录用户可见的启用插件元数据：不包含代码，也不暴露启用开关。 */
export interface HppPluginPublic {
  id: string;
  pluginId: string;
  name: string;
  version: string;
  apiHost: string;
  mediaHost: string;
}

export interface HppPluginRecord extends HppPluginSummary {
  code: string;
}

/** 管理员详情：额外返回代码中的原始名称与乐观锁 revision，不回传代码。 */
export interface HppAdminPlugin extends HppPluginSummary {
  originalName: string;
  revision: number;
  reviewedRating: HppRating;
  originalMature: boolean | null;
}

export type HppRating = "general" | "mixed" | "adult" | "pending";

export interface HppInstallInput {
  displayName?: unknown;
  reviewedRating?: unknown;
  code: unknown;
  apiHost: unknown;
  mediaHost: unknown;
  confirmedGeneral: unknown;
}

export interface ValidatedHppInstall {
  meta: HppRuntimeMeta;
  code: string;
  apiHost: string;
  mediaHost: string;
}

export interface HppConfigureInput {
  revision: unknown;
  displayName: unknown;
  apiHost: unknown;
  mediaHost: unknown;
  confirmedHosts: unknown;
}

/** Returned media checker always performs fail-closed DNS validation and must be awaited. */
export type HppMediaPolicy = (url: URL, signal?: AbortSignal) => Promise<boolean>;

type HppPluginRow = {
  id: string;
  plugin_id: string;
  name: string;
  version: string;
  api_host: string;
  media_host: string;
  enabled: number;
  code?: string;
  updated_at?: number;
};

type HppAdminPluginRow = HppPluginRow & {
  code: string;
  updated_at: number;
  revision: number;
  reviewed_rating: string | null;
};

const LIST_COLUMNS = "id, plugin_id, name, version, api_host, media_host, enabled";
const FULL_COLUMNS = `${LIST_COLUMNS}, code, updated_at`;
const ADMIN_DETAIL_SELECT = `SELECT ${FULL_COLUMNS},
  (SELECT COUNT(*) FROM audit_log
    WHERE target_type = 'hpp_plugin' AND target_id = hpp_plugins.id) AS revision,
  (SELECT json_extract(detail, '$.reviewedRating') FROM audit_log
    WHERE target_type='hpp_plugin' AND target_id=hpp_plugins.id AND json_valid(detail)
      AND action IN ('hpp.rating','hpp.install','hpp.upgrade') ORDER BY rowid DESC LIMIT 1) AS reviewed_rating
  FROM hpp_plugins WHERE id = ? LIMIT 1`;
const HPP_MISSING_TABLE = /no such table:[\s\S]*\b(?:hpp_plugins|hpp_rate_limits|audit_log)\b/i;
const HPP_DISPLAY_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const PUBLIC_SUFFIXES = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "or.jp",
  "com.br", "com.tw", "com.hk", "com.sg",
]);
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const DNS_NAME = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** 固定 404，供管理员未找到以及普通用户停用/未知统一使用，避免状态探测。 */
export function hppNotFound(): HttpError {
  return new HttpError(404, "hpp_not_found", "HPP 插件不存在");
}

function storageUnavailable(): HttpError {
  return new HttpError(503, "hpp_storage_unavailable", "HPP 插件存储暂不可用，操作未提交，请稍后重试");
}

/** Fixed 429 response for the per-user/per-plugin server-side request budget. */
export function hppRateLimited(): HttpError {
  return new HttpError(429, "hpp_rate_limited", "HPP 请求过于频繁，请稍后再试");
}

function isMissingHppTable(error: unknown): boolean {
  return HPP_MISSING_TABLE.test(error instanceof Error ? error.message : String(error));
}

function invalidHost(field: "apiHost" | "mediaHost", message: string): HttpError {
  return new HttpError(
    400,
    field === "apiHost" ? "invalid_hpp_api_host" : "invalid_hpp_media_host",
    message,
  );
}

/**
 * 将管理员提交的主机名规范化为精确 HTTPS 主机名（小写、无尾点、无端口、无路径）。
 * 空字符串合法；通配符、凭据、非 443 端口、路径、查询串、本机/内网地址全部拒绝。
 * 允许输入显式 :443 与尾点，规范化后只保存主机名。
 */
export function normalizeHppHost(value: unknown, field: "apiHost" | "mediaHost"): string {
  if (typeof value !== "string") {
    throw invalidHost(
      field,
      field === "apiHost"
        ? "apiHost 必须为 HTTPS 主机名或空字符串"
        : "mediaHost 必须为 HTTPS 主机名或空字符串",
    );
  }
  const raw = value.trim().toLowerCase();
  if (!raw) return "";
  if (
    raw.length > MAX_HOST_INPUT_LENGTH
    || /[\u0000-\u0020\u007f-\u009f/@?#\\*,[\]%]/.test(raw)
    || raw.includes("://")
  ) {
    throw invalidHost(field, "主机名只填写一个精确域名或公网 IPv4，不带通配符、端口或路径");
  }
  // 只容忍显式 HTTPS 默认端口 :443；其余冒号（含 IPv6、其他端口）一律拒绝。
  if (raw.includes(":")) {
    if (!raw.endsWith(":443") || raw.slice(0, -4).includes(":")) {
      throw invalidHost(field, "主机名只支持 HTTPS 默认端口，不得填写其他端口");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(`https://${raw}`);
  } catch {
    throw invalidHost(field, "主机名格式无效");
  }
  if (
    parsed.username
    || parsed.password
    || parsed.port
    || parsed.pathname !== "/"
    || parsed.search
    || parsed.hash
  ) {
    throw invalidHost(field, "主机名只填写一个精确域名或公网 IPv4，不带通配符、端口或路径");
  }
  let host = parsed.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.endsWith(".") || host.length > MAX_HOST_LENGTH || host.includes(":") || host.includes("[")) {
    throw invalidHost(field, "主机名格式无效");
  }

  if (IPV4.test(host)) {
    let checked: URL;
    try {
      checked = validateSourceUrl(`https://${host}/`);
    } catch {
      throw invalidHost(field, "主机名不能指向本机、内网或保留地址");
    }
    if (checked.hostname.toLowerCase() !== host) {
      throw invalidHost(field, "主机名格式无效");
    }
    return host;
  }

  if (
    PUBLIC_SUFFIXES.has(host)
    || !DNS_NAME.test(host)
    || host.split(".").some((label) => label.length > 63)
  ) {
    throw invalidHost(field, "主机名需填写具体的公网域名");
  }
  try {
    const checked = validateSourceUrl(`https://${host}/`);
    if (checked.hostname.toLowerCase() !== host) throw new Error("host mismatch");
  } catch {
    throw invalidHost(field, "主机名不能指向本机、内网或保留地址");
  }
  return host;
}

/**
 * 安装前的完整静态模块准入。只接受纯声明结构（字面量 meta + 默认函数）、
 * 严格 meta 字段，以及明确声明 mature: false 的普通（非成人）插件。
 */
export function validateHppInstallInput(input: HppInstallInput, allowAdult = false): ValidatedHppInstall {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  if (input.confirmedGeneral !== true) {
    throw new HttpError(400, "hpp_confirmation_required", "安装 HPP 插件前必须确认其为普通（非成人）插件");
  }
  if (typeof input.code !== "string") {
    throw new HttpError(400, "invalid_hpp_code", "插件代码必须为文本");
  }
  if (new TextEncoder().encode(input.code).byteLength > MAX_HPP_CODE_BYTES) {
    throw new HttpError(413, "hpp_code_too_large", "HPP 插件代码超过 256 KiB 限制");
  }
  const meta = readHppRuntimeMeta(input.reviewedRating === "general" ? reviewedRuntimeSource(input.code) : input.code);
  if (meta.mature !== false && !(allowAdult && meta.mature === true)) {
    throw new HttpError(422, "hpp_plugin_not_general", "仅允许保存明确声明 mature 的 HPP 插件");
  }
  if (
    meta.id.length > MAX_HPP_PLUGIN_ID_CHARS
    || !HPP_PLUGIN_ID_PATTERN.test(meta.id)
    || [...meta.name].length > MAX_HPP_PLUGIN_NAME_CHARS
    || meta.version.length > MAX_HPP_PLUGIN_VERSION_CHARS
    || !HPP_SEMVER3_PATTERN.test(meta.version)
  ) {
    throw new HttpError(422, "invalid_hpp_meta", "HPP 插件 meta 不符合运行时契约");
  }

  return {
    meta,
    code: input.code,
    apiHost: normalizeHppHost(input.apiHost, "apiHost"),
    mediaHost: normalizeHppHost(input.mediaHost, "mediaHost"),
  };
}

function toSummary(row: HppPluginRow): HppPluginSummary {
  return {
    id: row.id,
    pluginId: row.plugin_id,
    name: row.name,
    version: row.version,
    enabled: Number(row.enabled) === 1,
    apiHost: row.api_host,
    mediaHost: row.media_host,
  };
}

function toPublic(row: HppPluginRow): HppPluginPublic {
  return {
    id: row.id,
    pluginId: row.plugin_id,
    name: row.name,
    version: row.version,
    apiHost: row.api_host,
    mediaHost: row.media_host,
  };
}

function toRecord(row: HppPluginRow): HppPluginRecord {
  return {
    ...toSummary(row),
    code: typeof row.code === "string" ? row.code : "",
  };
}

function pickSummary(plugin: HppPluginSummary): HppPluginSummary {
  return {
    id: plugin.id,
    pluginId: plugin.pluginId,
    name: plugin.name,
    version: plugin.version,
    enabled: plugin.enabled,
    apiHost: plugin.apiHost,
    mediaHost: plugin.mediaHost,
  };
}

function toAdminPlugin(row: HppAdminPluginRow): HppAdminPlugin {
  const meta = readHppReviewMeta(row.code);
  // Before local ratings, only declared general plugins could be installed without a review.
  const rating = row.reviewed_rating ?? (meta.mature === false ? "general" : "pending");
  return {
    ...toSummary(row),
    originalName: meta.name,
    revision: Number(row.revision),
    reviewedRating: rating === "general" || rating === "mixed" || rating === "adult" ? rating : "pending",
    originalMature: meta.mature ?? null,
  };
}

function normalizeHppDisplayName(value: unknown): string | null {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_hpp_display_name", "displayName 必须为字符串");
  }
  if (HPP_DISPLAY_CONTROL_CHARS.test(value)) {
    throw new HttpError(400, "invalid_hpp_display_name", "displayName 不能包含控制字符");
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if ([...trimmed].length > MAX_HPP_PLUGIN_NAME_CHARS) {
    throw new HttpError(400, "invalid_hpp_display_name", `displayName 最多 ${MAX_HPP_PLUGIN_NAME_CHARS} 个字符`);
  }
  return trimmed;
}

async function readAdminPluginRow(env: Env, id: string): Promise<HppAdminPluginRow | null> {
  try {
    return await env.DB.prepare(ADMIN_DETAIL_SELECT).bind(id).first<HppAdminPluginRow>();
  } catch (error) {
    if (isMissingHppTable(error)) return null;
    throw error;
  }
}

function auditValues(
  actorId: string | null,
  action: string,
  targetId: string,
  detail: unknown,
  createdAt: number,
): unknown[] {
  return [
    crypto.randomUUID(),
    actorId,
    action,
    "hpp_plugin",
    targetId,
    JSON.stringify(detail),
    createdAt,
  ];
}

function prepareAudit(
  env: Env,
  actorId: string | null,
  action: string,
  targetId: string,
  detail: unknown,
  createdAt: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(...auditValues(actorId, action, targetId, detail, createdAt));
}

function prepareConditionalAudit(
  env: Env,
  actorId: string | null,
  action: string,
  targetId: string,
  detail: unknown,
  createdAt: number,
  conditionSql: string,
  conditionBindings: unknown[],
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?
     WHERE ${conditionSql}`,
  ).bind(...auditValues(actorId, action, targetId, detail, createdAt), ...conditionBindings);
}

/** 管理员列表：包含停用插件，不读取/不返回代码字段。 */
export async function listHppPlugins(env: Env): Promise<HppPluginSummary[]> {
  try {
    const result = await env.DB.prepare(
      `SELECT ${LIST_COLUMNS},
         (SELECT coalesce(json_extract(detail,'$.reviewedRating'),'general') FROM audit_log
           WHERE target_type='hpp_plugin' AND target_id=hpp_plugins.id AND json_valid(detail)
             AND action IN ('hpp.install','hpp.upgrade','hpp.rating') ORDER BY rowid DESC LIMIT 1) AS reviewedRating,
         (SELECT count(*) FROM audit_log WHERE target_type='hpp_plugin' AND target_id=hpp_plugins.id) AS revision,
         (SELECT json_extract(detail,'$.originalName') FROM audit_log
           WHERE target_type='hpp_plugin' AND target_id=hpp_plugins.id
             AND action IN ('hpp.install','hpp.configure','hpp.upgrade') AND json_valid(detail)
           ORDER BY rowid DESC LIMIT 1) AS originalName
         FROM hpp_plugins ORDER BY created_at ASC, id ASC`,
    ).all<HppPluginRow & {revision:number;originalName:string|null;reviewedRating:string|null}>();
    return (result.results ?? []).map(row=>({...toSummary(row),revision:row.revision,
      reviewedRating: row.reviewedRating === "general" || row.reviewedRating === "mixed" || row.reviewedRating === "adult" || row.reviewedRating === "pending" ? row.reviewedRating : "pending",
      originalName:row.originalName||row.name}));
  } catch (error) {
    if (isMissingHppTable(error)) return [];
    throw error;
  }
}

/** 登录用户列表：只返回 enabled = 1 的插件元数据，不读取代码字段。 */
export async function listEnabledHppPlugins(env: Env): Promise<HppPluginPublic[]> {
  try {
    const result = await env.DB.prepare(
      `SELECT ${LIST_COLUMNS} FROM hpp_plugins WHERE enabled = 1 ORDER BY created_at ASC, id ASC`,
    ).all<HppPluginRow>();
    return (result.results ?? []).map(toPublic);
  } catch (error) {
    if (isMissingHppTable(error)) return [];
    throw error;
  }
}

/** 查询任意插件（含代码），供管理员判断存在性；路由响应不得直接回传代码。 */
export async function getHppPlugin(env: Env, id: string): Promise<HppPluginRecord | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT ${FULL_COLUMNS} FROM hpp_plugins WHERE id = ? LIMIT 1`,
    ).bind(id).first<HppPluginRow>();
    return row ? toRecord(row) : null;
  } catch (error) {
    if (isMissingHppTable(error)) return null;
    throw error;
  }
}

/** 管理员详情：不返回代码，原始名称从当前版本代码的 meta 声明读取。 */
export async function getAdminHppPlugin(env: Env, id: string): Promise<HppAdminPlugin | null> {
  const row = await readAdminPluginRow(env, id);
  return row ? toAdminPlugin(row) : null;
}

/** 每次调用都直接查询 D1，只返回仍处于启用状态的插件（含代码）。 */
export async function getEnabledHppPlugin(env: Env, id: string): Promise<HppPluginRecord | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT ${FULL_COLUMNS} FROM hpp_plugins WHERE id = ? AND enabled = 1 LIMIT 1`,
    ).bind(id).first<HppPluginRow>();
    return row ? toRecord(row) : null;
  } catch (error) {
    if (isMissingHppTable(error)) return null;
    throw error;
  }
}

/**
 * 原子消耗一次每用户/每插件固定 60 秒窗口预算。单条 UPSERT 在 SQLite/D1 内
 * 完成窗口切换、比较和自增；并发请求不会同时拿走最后一个名额。
 */
export async function consumeHppRequestBudget(
  env: Env,
  userId: string,
  pluginInstallId: string,
  now = Date.now(),
): Promise<{ requests: number; windowStartedAt: number }> {
  const staleBefore = now - HPP_RATE_WINDOW_MS;
  let row: { requests: number; window_started_at: number } | null;
  try {
    row = await env.DB.prepare(
      `INSERT INTO hpp_rate_limits (user_id, plugin_id, window_started_at, requests)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(user_id, plugin_id) DO UPDATE SET
         requests = CASE
           WHEN hpp_rate_limits.window_started_at <= ? THEN 1
           ELSE hpp_rate_limits.requests + 1
         END,
         window_started_at = CASE
           WHEN hpp_rate_limits.window_started_at <= ? THEN ?
           ELSE hpp_rate_limits.window_started_at
         END
       WHERE hpp_rate_limits.window_started_at <= ? OR hpp_rate_limits.requests < ?
       RETURNING requests, window_started_at`,
    ).bind(
      userId,
      pluginInstallId,
      now,
      staleBefore,
      staleBefore,
      now,
      staleBefore,
      HPP_RATE_MAX_REQUESTS,
    ).first<{ requests: number; window_started_at: number }>();
  } catch (error) {
    if (isMissingHppTable(error)) throw storageUnavailable();
    throw storageUnavailable();
  }
  if (!row) throw hppRateLimited();
  return {
    requests: Number(row.requests),
    windowStartedAt: Number(row.window_started_at),
  };
}

/**
 * 安装一个 HPP 插件。插件 INSERT 与 audit_log INSERT 置于同一 D1 batch；
 * 任一语句失败都会原子回滚，route 不会在审计失败后返回假成功。
 */
export async function installHppPlugin(
  env: Env,
  input: HppInstallInput,
  actorId: string | null,
): Promise<HppPluginSummary> {
  const validated = validateHppInstallInput(input, true);
  const pluginId = validated.meta.id;
  const id = crypto.randomUUID();
  const now = Date.now();
  const summary: HppPluginSummary = {
    id,
    pluginId,
    name: normalizeHppDisplayName(input.displayName ?? "") ?? validated.meta.name,
    version: validated.meta.version,
    enabled: false,
    apiHost: validated.apiHost,
    mediaHost: validated.mediaHost,
  };

  try {
    const insert = env.DB.prepare(
      `INSERT INTO hpp_plugins
         (id, plugin_id, name, version, api_host, media_host, code, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).bind(
      id,
      pluginId,
      summary.name,
      validated.meta.version,
      validated.apiHost,
      validated.mediaHost,
      validated.code,
      actorId,
      now,
      now,
    );
    const audit = prepareAudit(env, actorId, "hpp.install", id, {
      reviewedRating: validated.meta.mature === true ? "adult" : "general",
      ...(input.reviewedRating==="general"?{reviewedSource:await sha256Hex(validated.code)}:{}),
      originalName: validated.meta.name,
      pluginId: summary.pluginId,
      version: summary.version,
      apiHost: summary.apiHost,
      mediaHost: summary.mediaHost,
      enabled: false,
    }, now);
    await env.DB.batch([insert, audit]);
    return summary;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/unique/i.test(message)) {
      try {
        const existing = await env.DB.prepare(
          "SELECT id FROM hpp_plugins WHERE plugin_id = ? COLLATE NOCASE LIMIT 1",
        ).bind(pluginId).first<{ id: string }>();
        if (existing) {
          throw new HttpError(409, "hpp_plugin_exists", "该 HPP 插件已安装");
        }
      } catch (lookupError) {
        if (lookupError instanceof HttpError) throw lookupError;
      }
      if (/hpp_plugins|plugin_id/i.test(message)) {
        throw new HttpError(409, "hpp_install_conflict", "安装冲突，请重试");
      }
    }
    throw storageUnavailable();
  }
}

/**
 * 更新启停。条件更新与 conditional audit 位于同一 D1 batch：启用时数据库内
 * 原子检查“最多 12 个已启用”；更新未命中则条件审计也不会写入。
 */
export async function setHppPluginEnabled(
  env: Env,
  id: string,
  enabled: boolean,
  actorId: string | null = null,
  revision?:number,
): Promise<HppPluginSummary | null> {
  const current = await getAdminHppPlugin(env, id);
  if (!current) return null;
  if (enabled && (current.reviewedRating !== "general" || current.originalMature === true)) {
    throw new HttpError(409, "hpp_rating_restricted", "受限或待审分级的插件不能启用；成人声明不可降级");
  }
  const conflict = () => new HttpError(409,"hpp_configure_conflict","插件配置已更新，请刷新列表核对后再操作");
  if(revision !== undefined && revision !== current.revision)throw conflict();
  const now = Date.now();

  try {
    if (current.enabled === enabled) {
      // 幂等请求不改状态，但审计仍需成功才返回成功。
      const audit = prepareAudit(env, actorId, "hpp.update", id, {
        pluginId: current.pluginId,
        enabled: current.enabled,
      }, now);
      await env.DB.batch([audit]);
      return pickSummary(current);
    }

    const capacity = enabled ? ' AND (SELECT COUNT(*) FROM hpp_plugins WHERE enabled = 1) < ?' : '';
    const state = enabled ? 1 : 0;
    const update=env.DB.prepare(`UPDATE hpp_plugins SET enabled=?,updated_at=?
      WHERE id=? AND enabled=? AND (SELECT count(*) FROM audit_log
        WHERE target_type='hpp_plugin' AND target_id=?)=?${capacity}`)
      .bind(state,now,id,1-state,id,current.revision,...(enabled?[MAX_ENABLED_HPP_PLUGINS]:[]));
    const audit=prepareConditionalAudit(env,actorId,"hpp.update",id,{pluginId:current.pluginId,enabled},now,
      `EXISTS (SELECT 1 FROM hpp_plugins WHERE id=? AND enabled=? AND updated_at=?)
       AND (SELECT count(*) FROM audit_log WHERE target_type='hpp_plugin' AND target_id=?)=?`,
      [id,state,now,id,current.revision]);
    const results=await env.DB.batch([update,audit]);
    if(results.some(r=>r.meta.changes!==1)){
      const latest=await getAdminHppPlugin(env,id);
      if(!latest)return null;
      if(latest.revision!==current.revision||!enabled)throw conflict();
      throw new HttpError(409,"hpp_enabled_limit",`最多同时启用 ${MAX_ENABLED_HPP_PLUGINS} 个 HPP 插件`);
    }
    return { ...pickSummary(current), enabled };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw storageUnavailable();
  }
}

export async function setHppPluginRating(env: Env, id: string, rating: HppRating, actorId: string, revision: number): Promise<HppAdminPlugin | null> {
  if (!["general", "mixed", "adult", "pending"].includes(rating)) throw new HttpError(400, "invalid_hpp_rating", "插件分级无效");
  const current = await getAdminHppPlugin(env, id);
  if (!current) return null;
  if (revision !== current.revision) throw new HttpError(409, "hpp_configure_conflict", "插件状态已变化，请刷新后重试");
  if (current.originalMature === true && rating !== "adult") throw new HttpError(409, "hpp_rating_declaration_locked", "插件原始成人声明不可降级");
  const restricted = rating !== "general";
  const now = Date.now();
  const update = env.DB.prepare(`UPDATE hpp_plugins SET enabled=CASE WHEN ? THEN 0 ELSE enabled END, updated_at=?
    WHERE id=?
      AND (SELECT COUNT(*) FROM audit_log WHERE target_type='hpp_plugin' AND target_id=hpp_plugins.id)=?`)
    .bind(restricted ? 1 : 0, now, id, revision);
  const audit = prepareConditionalAudit(env, actorId, "hpp.rating", id, { reviewedRating: rating, revision, enabled: restricted ? false : current.enabled }, now,
    `EXISTS (SELECT 1 FROM hpp_plugins WHERE id=? AND updated_at=?) AND (SELECT COUNT(*) FROM audit_log WHERE target_type='hpp_plugin' AND target_id=?)=?`,
    [id, now, id, revision]);
  try {
    const result = await env.DB.batch([update, audit]);
    if (result.some(x => x.meta.changes !== 1)) throw new HttpError(409, "hpp_configure_conflict", "插件状态已变化，请刷新后重试");
    return getAdminHppPlugin(env, id);
  } catch (error) { if (error instanceof HttpError) throw error; throw storageUnavailable(); }
}

/**
 * 管理员配置显示名与精确主机范围。`revision` 使用该插件现有审计记录数作为
 * 无迁移乐观锁；更新、条件审计和主机变更前的停用检查在同一 D1 batch 提交。
 * 修改任一主机前插件必须已停用且显式确认，保存后仍保持停用；仅改显示名不会
 * 改变启停状态。代码、协议、分级、版本和标识均不在可更新字段内。
 */
export async function configureHppPlugin(
  env: Env,
  id: string,
  input: HppConfigureInput,
  actorId: string | null = null,
): Promise<HppAdminPlugin | null> {
  if (
    typeof input.revision !== "number"
    || !Number.isSafeInteger(input.revision)
    || input.revision < 0
  ) {
    throw new HttpError(400, "invalid_hpp_revision", "revision 必须为非负整数");
  }
  if (typeof input.confirmedHosts !== "boolean") {
    throw new HttpError(400, "invalid_hpp_confirmed_hosts", "confirmedHosts 必须为布尔值");
  }
  const customName = normalizeHppDisplayName(input.displayName);
  const nextApiHost = normalizeHppHost(input.apiHost, "apiHost");
  const nextMediaHost = normalizeHppHost(input.mediaHost, "mediaHost");

  const current = await readAdminPluginRow(env, id);
  if (!current) return null;
  const expectedRevision = input.revision;
  if (expectedRevision !== Number(current.revision)) {
    throw new HttpError(409, "hpp_configure_conflict", "插件状态已变化，请刷新后重试");
  }
  const originalName = readHppReviewMeta(current.code).name;
  const nextName = customName ?? originalName;
  const hostChanged = nextApiHost !== current.api_host || nextMediaHost !== current.media_host;
  if (hostChanged && Number(current.enabled) === 1) {
    throw new HttpError(409, "hpp_plugin_enabled", "修改主机前必须先停用插件");
  }
  if (hostChanged && input.confirmedHosts !== true) {
    throw new HttpError(400, "hpp_host_confirmation_required", "修改主机前必须显式确认新的主机范围");
  }

  const currentEnabled = Number(current.enabled) === 1 ? 1 : 0;
  const nextEnabled = hostChanged ? 0 : currentEnabled;
  const now = Date.now();
  const newUpdatedAt = Math.max(now, Number(current.updated_at) + 1);
  const changedFields: string[] = [];
  if (nextName !== current.name) changedFields.push("displayName");
  if (nextApiHost !== current.api_host) changedFields.push("apiHost");
  if (nextMediaHost !== current.media_host) changedFields.push("mediaHost");

  try {
    const update = env.DB.prepare(
      `UPDATE hpp_plugins
          SET name = ?, api_host = ?, media_host = ?, enabled = ?, updated_at = ?
        WHERE id = ? AND updated_at = ? AND enabled = ?
          AND (SELECT COUNT(*) FROM audit_log
                WHERE target_type = 'hpp_plugin' AND target_id = hpp_plugins.id) = ?`,
    ).bind(
      nextName,
      nextApiHost,
      nextMediaHost,
      nextEnabled,
      newUpdatedAt,
      id,
      Number(current.updated_at),
      currentEnabled,
      expectedRevision,
    );
    const audit = prepareConditionalAudit(
      env,
      actorId,
      "hpp.configure",
      id,
      {
        pluginId: current.plugin_id,
        originalName,
        revision: expectedRevision,
        hostChanged,
        confirmedHosts: input.confirmedHosts === true,
        changedFields,
        enabled: nextEnabled === 1,
        before: {
          name: current.name,
          apiHost: current.api_host,
          mediaHost: current.media_host,
          enabled: currentEnabled === 1,
        },
        after: {
          name: nextName,
          apiHost: nextApiHost,
          mediaHost: nextMediaHost,
          enabled: nextEnabled === 1,
        },
      },
      now,
      `EXISTS (
         SELECT 1 FROM hpp_plugins
          WHERE id = ? AND updated_at = ? AND name = ? AND api_host = ? AND media_host = ? AND enabled = ?
       )
       AND (SELECT COUNT(*) FROM audit_log
              WHERE target_type = 'hpp_plugin' AND target_id = ?) = ?`,
      [
        id,
        newUpdatedAt,
        nextName,
        nextApiHost,
        nextMediaHost,
        nextEnabled,
        id,
        expectedRevision,
      ],
    );

    const results = await env.DB.batch([update, audit]);
    if (
      (results[0]?.meta.changes ?? 0) !== 1
      || (results[1]?.meta.changes ?? 0) !== 1
    ) {
      const latest = await readAdminPluginRow(env, id);
      if (!latest) return null;
      if (hostChanged && Number(latest.enabled) === 1) {
        throw new HttpError(409, "hpp_plugin_enabled", "修改主机前必须先停用插件");
      }
      throw new HttpError(409, "hpp_configure_conflict", "插件状态已变化，请刷新后重试");
    }
    const updated = await readAdminPluginRow(env, id);
    return updated ? toAdminPlugin(updated) : null;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw storageUnavailable();
  }
}

/**
 * 卸载插件。条件审计与 DELETE 位于同一 D1 batch；审计或删除失败都会回滚，
 * 不会出现“插件已删但审计缺失”或“审计成功但插件未删”。
 */
export async function uninstallHppPlugin(
  env: Env,
  id: string,
  actorId: string | null = null,
): Promise<HppPluginSummary | null> {
  const current = await getHppPlugin(env, id);
  if (!current) return null;
  const now = Date.now();
  try {
    const audit = prepareConditionalAudit(
      env,
      actorId,
      "hpp.uninstall",
      id,
      { pluginId: current.pluginId },
      now,
      "EXISTS (SELECT 1 FROM hpp_plugins WHERE id = ?)",
      [id],
    );
    const remove = env.DB.prepare("DELETE FROM hpp_plugins WHERE id = ?").bind(id);
    const results = await env.DB.batch([audit, remove]);
    if ((results[1]?.meta.changes ?? 0) === 0) return null;
    return pickSummary(current);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw storageUnavailable();
  }
}

/**
 * 为播放代理生成媒体主机策略。每次调用都会重新读取 D1，并只对仍启用的插件
 * 返回匹配函数；空 mediaHost、停用或未知插件一律返回恒 false。
 * 返回的异步检查器执行 HTTPS + 默认 443 + 无凭据 + 精确主机匹配，并且每次
 * 出站判断都 fail-closed 检查 DoH；任何超时、非 200、无答案或私网答案均为 false。
 */
export async function hppMediaPolicy(
  env: Env,
  id: string,
): Promise<HppMediaPolicy> {
  const plugin = await getEnabledHppPlugin(env, id);
  if (!plugin || !plugin.mediaHost) return async () => false;
  const mediaHost = plugin.mediaHost.toLowerCase();
  return (url: URL, signal?: AbortSignal) =>
    isHppPublicDestination(url, mediaHost, { signal });
}

/** Upgrade only an explicitly stopped installation. Host permissions cannot
 * be changed here. The original code and the metadata are replaced together. */
export async function upgradeHppPlugin(
  env: Env, id: string, body: Record<string,unknown>, actorId: string,
): Promise<HppAdminPlugin> {
  const row = await readAdminPluginRow(env,id);
  if (!row) throw hppNotFound();
  const stale = () => new HttpError(409,"hpp_upgrade_conflict","插件状态已变化，请重新预览。");
  if (row.enabled) throw new HttpError(409,"hpp_plugin_enabled","请先停用插件，再重新预览并更新。");
  if (body.revision !== Number(row.revision)) throw stale();
  const {meta,code} = validateHppInstallInput({
    code:body.code, confirmedGeneral:body.confirmedGeneral, reviewedRating:body.reviewedRating, apiHost:row.api_host, mediaHost:row.media_host,
  });
  if (meta.id !== row.plugin_id) throw new HttpError(422,"hpp_identity_changed","更新文件的插件 ID 与已安装插件不一致。");
  const before=row.version.split(".");
  const after=meta.version.split(".");
  const i=before.findIndex((part,n)=>part!==after[n]);
  if (i<0 || BigInt(after[i])<=BigInt(before[i])) {
    throw new HttpError(409,"hpp_version_not_newer","仅支持更新到更高版本。");
  }
  const previous=readHppReviewMeta(row.code);
  if(previous.mature===true)throw new HttpError(409,"hpp_rating_declaration_locked","成人声明插件不能通过升级改为普通插件");
  const oldName=previous.name;
  const name=row.name===oldName?meta.name:row.name;
  const now=Math.max(Date.now(),Number(row.updated_at)+1);
  const condition=`EXISTS (SELECT 1 FROM hpp_plugins WHERE id=? AND enabled=0 AND updated_at=? AND version=?)
    AND (SELECT COUNT(*) FROM audit_log WHERE target_type='hpp_plugin' AND target_id=?)=?`;
  const audit=prepareConditionalAudit(env,actorId,"hpp.upgrade",id,
    {pluginId:meta.id,originalName:meta.name,from:row.version,to:meta.version,reviewedRating:row.reviewed_rating??"general",
     ...(body.reviewedRating==="general"?{reviewedSource:await sha256Hex(code)}:{})},now,condition,
    [id,now,meta.version,id,body.revision]);
  const change=env.DB.prepare(`UPDATE hpp_plugins SET code=?,name=?,version=?,updated_at=?
    WHERE id=? AND enabled=0 AND updated_at=? AND version=? AND
    (SELECT COUNT(*) FROM audit_log WHERE target_type='hpp_plugin' AND target_id=?)=?`)
    .bind(code,name,meta.version,now,id,row.updated_at,row.version,id,Number(row.revision));
  const result=await env.DB.batch([change,audit]).catch(()=>{throw storageUnavailable();});
  if(result.some(r=>r.meta.changes!==1))throw stale();
  const updated=await getAdminHppPlugin(env,id);
  if(!updated)throw hppNotFound();
  return updated;
}

// No authorization is inferred from an absent field. Match the latest
// installation/upgrade record to the exact source and installation.
export async function runtimeSourceFor(env:Env,plugin:HppPluginRecord):Promise<string>{
  const meta=readHppReviewMeta(plugin.code);
  if(meta.id!==plugin.pluginId || meta.version!==plugin.version || meta.mature===true)throw hppNotFound();
  if(meta.mature===false)return plugin.code;
  const audit=await env.DB.prepare(
    "SELECT detail FROM audit_log WHERE target_type='hpp_plugin' AND target_id=? AND action IN ('hpp.install','hpp.upgrade') AND actor_id IS NOT NULL ORDER BY rowid DESC LIMIT 1"
  ).bind(plugin.id).first<{detail:string}>();
  if(!audit)throw hppNotFound();
  const proof=JSON.parse(audit.detail);
  if(proof.reviewedRating!=="general" || proof.reviewedSource!==await sha256Hex(plugin.code))throw hppNotFound();
  return reviewedRuntimeSource(plugin.code);
}
