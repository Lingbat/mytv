import { inspectHppCompatibility } from "./hpp-compatibility";
import type { Env } from "../env";
import { auditStatement, writeAudit } from "./audit";
import { base64UrlToBytes, bytesToBase64Url } from "./crypto";
import { HttpError } from "./http";
import { readHppMeta } from "./hpp-meta";
import { MAX_FETCH_BYTES, safeFetchBytes, safeFetchText } from "./safe-fetch";
import {
  inspectionUrl,
  inspectSource,
  isCmsEndpoint,
  normalizeSourceCapability,
  validateSubscriptionConfigUrl,
  type SourceInspection,
} from "./source-inspect";
import {
  decodeImageTailConfig,
  findSubscriptionPresetByUrl,
  inspectSubscriptionPresetUrl,
  isFatCatPortalHtml,
  isImagePayload,
  parseFatCatPortal,
} from "./subscription-presets";
import { decodeRemoteText } from "./text-encoding";
import { checkVod, type VodCheckResult } from "./vod-check";

export const MAX_SUBSCRIPTION_VERSIONS = 10;
export const MAX_SUBSCRIPTION_CHECKS = 5;
export const MAX_SUBSCRIPTION_NAME = 80;
export const MAX_SUBSCRIPTION_KEYWORD = 80;
export const DEFAULT_SUBSCRIPTION_PAGE_SIZE = 25;
export const MAX_SUBSCRIPTION_PAGE_SIZE = 100;
export const SUBSCRIPTION_FORMATS = [
  "cms",
  "multi",
  "tvbox",
  "hpp",
  "m3u",
  "txt",
] as const;

export type SubscriptionFormat = (typeof SUBSCRIPTION_FORMATS)[number];
export type SubscriptionInputKind = "url" | "text";
export type SubscriptionCheckStatus = "ok" | "warning" | "failed";

export interface SubscriptionSummary {
  id: string;
  name: string;
  version: number;
  count: number;
  format: SubscriptionFormat;
  remote: boolean;
  updatedAt: number;
}

export interface SubscriptionVersion {
  version: number;
  createdAt: number;
}

export interface SubscriptionDetail {
  name: string;
  version: number;
  expectedVersion: number;
  versions: SubscriptionVersion[];
  inspection: SourceInspection;
}

export interface ListSubscriptionsOptions {
  limit?: number;
  cursor?: string | null;
}

export interface SubscriptionPage {
  subscriptions: SubscriptionSummary[];
  nextCursor: string | null;
}

export interface SubscriptionCheckResult {
  verificationLevel?: "L4" | "L5" | "L6";
  name: string;
  status: SubscriptionCheckStatus;
  message: string;
}

export interface RemoteInspection {
  remoteUrl: string;
  inspection: SourceInspection;
}

interface SubscriptionRow {
  id: string;
  name: string;
  input_kind: SubscriptionInputKind;
  remote_url: string | null;
  format: SubscriptionFormat;
  current_version: number;
  revision: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

interface VersionRow {
  version: number;
  format: SubscriptionFormat;
  entry_count: number;
  inspection_json: string;
  created_at: number;
}

function subscriptionNotFound(): HttpError {
  return new HttpError(404, "subscription_not_found", "订阅不存在或已被移除");
}

function subscriptionConflict(): HttpError {
  return new HttpError(409, "subscription_conflict", "订阅已被其他操作更新，请刷新后重试");
}

function numberValue(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function asSummary(row: {
  id: string;
  name: string;
  current_version: number;
  entry_count: number;
  format: string;
  input_kind: string;
  updated_at: number;
}): SubscriptionSummary {
  if (!SUBSCRIPTION_FORMATS.includes(row.format as SubscriptionFormat)) {
    throw new HttpError(500, "subscription_corrupt", "订阅记录格式异常，请重新保存");
  }
  return {
    id: row.id,
    name: row.name,
    version: numberValue(row.current_version),
    count: numberValue(row.entry_count),
    format: row.format as SubscriptionFormat,
    remote: row.input_kind === "url",
    updatedAt: numberValue(row.updated_at),
  };
}

function normalizeSnapshotEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const raw = entry as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(raw, "capability")) return entry;
  const { capability: rawCapability, ...rest } = raw;
  const capability = normalizeSourceCapability(rawCapability);
  return capability ? { ...rest, capability } : rest;
}

function parseSnapshot(raw: string): SourceInspection {
  try {
    const parsed = JSON.parse(raw) as Partial<SourceInspection> | null;
    if (
      !parsed
      || typeof parsed !== "object"
      || typeof parsed.name !== "string"
      || !Array.isArray(parsed.entries)
      || !Array.isArray(parsed.warnings)
      || !SUBSCRIPTION_FORMATS.includes(parsed.format as SubscriptionFormat)
    ) {
      throw new Error("invalid snapshot");
    }
    return {
      ...parsed,
      entries: parsed.entries.map(normalizeSnapshotEntry),
    } as SourceInspection;
  } catch {
    throw new HttpError(500, "subscription_corrupt", "订阅快照无法读取，请重新保存或回滚");
  }
}

function changes(result: D1Result<unknown> | undefined): number {
  return Number(result?.meta?.changes ?? 0);
}

interface SubscriptionCursor {
  updatedAt: number;
  id: string;
}

const cursorEncoder = new TextEncoder();
const cursorDecoder = new TextDecoder("utf-8", { fatal: true });

function encodeSubscriptionCursor(updatedAt: number, id: string): string {
  return bytesToBase64Url(cursorEncoder.encode(JSON.stringify({ v: 1, u: updatedAt, i: id })));
}

function decodeSubscriptionCursor(raw: string | null | undefined): SubscriptionCursor | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new HttpError(400, "invalid_subscription_cursor", "订阅分页游标无效");
  }
  try {
    const parsed = JSON.parse(cursorDecoder.decode(base64UrlToBytes(raw))) as Record<string, unknown>;
    if (
      !parsed
      || parsed.v !== 1
      || typeof parsed.u !== "number"
      || !Number.isSafeInteger(parsed.u)
      || parsed.u < 0
      || typeof parsed.i !== "string"
      || !parsed.i
      || parsed.i.length > 100
      || /[\u0000-\u001f\u007f/]/.test(parsed.i)
    ) {
      throw new Error("invalid cursor");
    }
    return { updatedAt: parsed.u, id: parsed.i };
  } catch {
    throw new HttpError(400, "invalid_subscription_cursor", "订阅分页游标无效");
  }
}

async function readSubscriptionRow(env: Env, id: string): Promise<SubscriptionRow | null> {
  return env.DB.prepare(
    `SELECT id, name, input_kind, remote_url, format, current_version,
            revision, created_by, created_at, updated_at
     FROM subscriptions
     WHERE id = ?`,
  )
    .bind(id)
    .first<SubscriptionRow>();
}

async function readVersionRow(
  env: Env,
  id: string,
  version: number,
): Promise<VersionRow | null> {
  return env.DB.prepare(
    `SELECT version, format, entry_count, inspection_json, created_at
     FROM subscription_versions
     WHERE subscription_id = ? AND version = ?`,
  )
    .bind(id, version)
    .first<VersionRow>();
}

async function readSummary(env: Env, id: string): Promise<SubscriptionSummary | null> {
  const row = await env.DB.prepare(
    `SELECT s.id, s.name, s.current_version, s.format, s.input_kind, s.updated_at,
            v.entry_count
     FROM subscriptions s
     JOIN subscription_versions v
       ON v.subscription_id = s.id AND v.version = s.current_version
     WHERE s.id = ?`,
  )
    .bind(id)
    .first<{
      id: string;
      name: string;
      current_version: number;
      entry_count: number;
      format: string;
      input_kind: string;
      updated_at: number;
    }>();
  return row ? asSummary(row) : null;
}

async function readSummaryByIdempotencyKey(
  env: Env,
  createdBy: string | null,
  idempotencyKey: string,
): Promise<SubscriptionSummary | null> {
  const select = `SELECT s.id, s.name, s.current_version, s.format, s.input_kind, s.updated_at,
                         v.entry_count
                  FROM subscriptions s
                  JOIN subscription_versions v
                    ON v.subscription_id = s.id AND v.version = s.current_version
                  WHERE `;
  const query = createdBy === null
    ? env.DB.prepare(select + "s.created_by IS NULL AND s.idempotency_key = ?").bind(idempotencyKey)
    : env.DB.prepare(select + "s.created_by = ? AND s.idempotency_key = ?").bind(createdBy, idempotencyKey);
  const row = await query.first<{
    id: string;
    name: string;
    current_version: number;
    entry_count: number;
    format: string;
    input_kind: string;
    updated_at: number;
  }>();
  return row ? asSummary(row) : null;
}

/* -------------------------------------------------------------------------- */
/* Remote loading                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Resolve and inspect one remote subscription level. GitHub blob pages are
 * mapped to Raw before fetching. Public HTTP(S) config reads are allowed and
 * every redirect is revalidated for SSRF and the config-only HTTP policy;
 * child subscriptions, CMS endpoints and HPP scripts are never recursively
 * fetched or executed.
 */
export async function inspectRemoteSubscription(rawUrl: string): Promise<RemoteInspection> {
  const original = validateSubscriptionConfigUrl(rawUrl);
  const target = inspectionUrl(original);

  // Fixed entries are recognized by host+port+path so create-with-URL and
  // refresh reuse the dedicated parser. Matching only selects the parser:
  // fetch the exact target URL and never rewrite its protocol or path.
  const preset = findSubscriptionPresetByUrl(target.href) ?? findSubscriptionPresetByUrl(original.href);
  if (preset) return inspectSubscriptionPresetUrl(preset, target.href);

  if (isCmsEndpoint(target)) {
    return { remoteUrl: target.href, inspection: inspectSource(target.href) };
  }

  const fetched = await safeFetchBytes(target.href, {
    maxBytes: MAX_FETCH_BYTES,
    validateUrl: (url) => {
      validateSubscriptionConfigUrl(url.href);
    },
  });
  const finalUrl = fetched.finalUrl ?? target.href;
  let inspection: SourceInspection;
  if (isImagePayload(fetched.bytes, fetched.contentType)) {
    // Covers image-tail configs such as the FatCat backup entry when that URL
    // is opened directly (and never fetches its children automatically).
    inspection = inspectSource(decodeImageTailConfig(fetched.bytes), finalUrl);
  } else {
    const decoded = decodeRemoteText(fetched.bytes, fetched.contentType);
    // Some FatCat “主用一/主用二” aliases return the same HTML portal rather
    // than a config document. Reuse the static portal parser so direct URL
    // analysis shows its entries without recursively fetching any child URL.
    inspection = isFatCatPortalHtml(decoded.text)
      ? parseFatCatPortal(decoded.text, finalUrl)
      : inspectSource(decoded.text, finalUrl);
  }
  if (target.href !== original.href) {
    inspection.rawUrl = target.href;
    inspection.warnings.unshift("已将 GitHub 文件页面转换为 Raw 原文地址");
  }
  return { remoteUrl: target.href, inspection };
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

export interface CreateSubscriptionParams {
  name: string;
  inputKind: SubscriptionInputKind;
  remoteUrl: string | null;
  inspection: SourceInspection;
  createdBy: string | null;
  /** Optional caller-supplied key; retries by the same creator return the first row. */
  idempotencyKey?: string | null;
}

/** Create a subscription, version 1 and its audit record in one D1 batch. */
export async function createSubscription(
  env: Env,
  params: CreateSubscriptionParams,
): Promise<SubscriptionSummary> {
  const idempotencyKey = params.idempotencyKey ?? null;
  if (idempotencyKey !== null) {
    const existing = await readSummaryByIdempotencyKey(env, params.createdBy, idempotencyKey);
    if (existing) return existing;
  }
  const id = `sub_${crypto.randomUUID()}`;
  const now = Date.now();
  const snapshot = JSON.stringify(params.inspection);
  let results: D1Result<unknown>[];
  try {
    results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO subscriptions
           (id, name, input_kind, remote_url, format, current_version, revision,
            created_by, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`,
      ).bind(
        id,
        params.name,
        params.inputKind,
        params.inputKind === "url" ? params.remoteUrl : null,
        params.inspection.format,
        params.createdBy,
        idempotencyKey,
        now,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO subscription_versions
           (subscription_id, version, format, entry_count, inspection_json,
            created_by, created_at)
         VALUES (?, 1, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        params.inspection.format,
        params.inspection.entries.length,
        snapshot,
        params.createdBy,
        now,
      ),
      auditStatement(env, params.createdBy, "subscription.create", "subscription", id, {
        name: params.name,
        inputKind: params.inputKind,
        format: params.inspection.format,
        count: params.inspection.entries.length,
        version: 1,
      }),
    ]);
  } catch (error) {
    if (idempotencyKey !== null) {
      const existing = await readSummaryByIdempotencyKey(env, params.createdBy, idempotencyKey);
      if (existing) return existing;
    }
    throw error;
  }
  if (changes(results[0]) !== 1 || changes(results[1]) !== 1) {
    throw new HttpError(500, "subscription_create_failed", "订阅保存失败，请稍后重试");
  }
  const summary = await readSummary(env, id);
  if (!summary) {
    throw new HttpError(500, "subscription_create_failed", "订阅保存后无法读取，请刷新后重试");
  }
  return summary;
}

export async function listSubscriptions(
  env: Env,
  options: ListSubscriptionsOptions = {},
): Promise<SubscriptionPage> {
  const limit = options.limit ?? DEFAULT_SUBSCRIPTION_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SUBSCRIPTION_PAGE_SIZE) {
    throw new HttpError(
      400,
      "invalid_subscription_limit",
      `分页大小需为 1–${MAX_SUBSCRIPTION_PAGE_SIZE} 的整数`,
    );
  }
  const cursor = decodeSubscriptionCursor(options.cursor);
  const select = `SELECT s.id, s.name, s.current_version, s.format, s.input_kind, s.updated_at,
                         v.entry_count
                  FROM subscriptions s
                  JOIN subscription_versions v
                    ON v.subscription_id = s.id AND v.version = s.current_version`;
  const order = " ORDER BY s.updated_at DESC, s.id ASC LIMIT ?";
  type Row = {
    id: string;
    name: string;
    current_version: number;
    entry_count: number;
    format: string;
    input_kind: string;
    updated_at: number;
  };
  const result = cursor
    ? await env.DB.prepare(
      select + " WHERE (s.updated_at < ? OR (s.updated_at = ? AND s.id > ?))" + order,
    ).bind(cursor.updatedAt, cursor.updatedAt, cursor.id, limit + 1).all<Row>()
    : await env.DB.prepare(select + order).bind(limit + 1).all<Row>();
  const all = result.results ?? [];
  const hasMore = all.length > limit;
  const visible = hasMore ? all.slice(0, limit) : all;
  const last = visible[visible.length - 1];
  return {
    subscriptions: visible.map(asSummary),
    nextCursor: hasMore && last
      ? encodeSubscriptionCursor(numberValue(last.updated_at), last.id)
      : null,
  };
}

export async function getSubscription(
  env: Env,
  id: string,
): Promise<SubscriptionDetail | null> {
  const row = await readSubscriptionRow(env, id);
  if (!row) return null;
  const versions = await env.DB.prepare(
    `SELECT version, created_at
     FROM subscription_versions
     WHERE subscription_id = ?
     ORDER BY version DESC
     LIMIT ?`,
  )
    .bind(id, MAX_SUBSCRIPTION_VERSIONS)
    .all<{ version: number; created_at: number }>();
  const current = await readVersionRow(env, id, row.current_version);
  if (!current) {
    throw new HttpError(500, "subscription_corrupt", "订阅当前版本缺失，请重新保存");
  }
  return {
    name: row.name,
    version: numberValue(row.current_version),
    expectedVersion: numberValue(row.current_version),
    versions: (versions.results ?? []).map((item) => ({
      version: numberValue(item.version),
      createdAt: numberValue(item.created_at),
    })),
    inspection: parseSnapshot(current.inspection_json),
  };
}

/**
 * Append one immutable snapshot. The insert and parent revision update are
 * conditional in the same D1 batch, so concurrent writers cannot overwrite
 * each other. Older versions beyond the 10-version cap are pruned only after
 * the guarded update identifies the winning writer.
 */
async function appendVersion(
  env: Env,
  row: SubscriptionRow,
  snapshot: string,
  format: SubscriptionFormat,
  entryCount: number,
  options: {
    expectedVersion?: number;
    createdBy: string | null;
    audit: { action: string; detail: (nextVersion: number) => unknown };
  },
): Promise<number> {
  if (
    options.expectedVersion !== undefined
    && options.expectedVersion !== numberValue(row.current_version)
  ) {
    throw subscriptionConflict();
  }
  const now = Date.now();
  const nextVersion = numberValue(row.current_version) + 1;
  const cutoff = nextVersion - MAX_SUBSCRIPTION_VERSIONS;
  const expectedRevision = numberValue(row.revision) + 1;
  const auditDetail = options.audit.detail(nextVersion);
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO subscription_versions
         (subscription_id, version, format, entry_count, inspection_json,
          created_by, created_at)
       SELECT id, current_version + 1, ?, ?, ?, ?, ?
       FROM subscriptions
       WHERE id = ? AND revision = ?`,
    ).bind(
      format,
      entryCount,
      snapshot,
      options.createdBy,
      now,
      row.id,
      row.revision,
    ),
    env.DB.prepare(
      `UPDATE subscriptions
       SET current_version = current_version + 1, revision = revision + 1,
           format = ?, updated_at = ?
       WHERE id = ? AND revision = ?`,
    ).bind(format, now, row.id, row.revision),
    auditStatement(
      env,
      options.createdBy,
      options.audit.action,
      "subscription",
      row.id,
      auditDetail,
      {
        sql: "EXISTS (SELECT 1 FROM subscriptions WHERE id = ? AND revision = ?)",
        params: [row.id, expectedRevision],
      },
    ),
    env.DB.prepare(
      `DELETE FROM subscription_versions
       WHERE subscription_id = ? AND version <= ?
         AND EXISTS (
           SELECT 1 FROM subscriptions WHERE id = ? AND revision = ?
         )`,
    ).bind(row.id, cutoff, row.id, expectedRevision),
  ]);
  if (changes(results[0]) !== 1 || changes(results[1]) !== 1) {
    throw subscriptionConflict();
  }
  return nextVersion;
}

export interface MutableSubscriptionOptions {
  expectedVersion?: number;
  createdBy: string | null;
}

/** Refresh one URL-backed subscription and append a new immutable version. */
export async function refreshSubscription(
  env: Env,
  id: string,
  options: MutableSubscriptionOptions,
): Promise<{ summary: SubscriptionSummary; inspection: SourceInspection }> {
  const row = await readSubscriptionRow(env, id);
  if (!row) throw subscriptionNotFound();
  if (row.input_kind !== "url" || !row.remote_url) {
    throw new HttpError(409, "refresh_not_supported", "仅远程 URL 类型的订阅支持刷新");
  }
  if (
    options.expectedVersion !== undefined
    && options.expectedVersion !== numberValue(row.current_version)
  ) {
    throw subscriptionConflict();
  }

  let loaded: RemoteInspection;
  try {
    loaded = await inspectRemoteSubscription(row.remote_url);
  } catch (error) {
    if (error instanceof HttpError) {
      await bestEffortAudit(env, options.createdBy, "subscription.refresh", id, {
        ok: false,
        error: safeErrorMessage(error),
      });
      throw error;
    }
    await bestEffortAudit(env, options.createdBy, "subscription.refresh", id, {
      ok: false,
      error: "刷新失败，请稍后重试",
    });
    throw new HttpError(502, "subscription_refresh_failed", "刷新失败，请稍后重试");
  }

  const snapshot = JSON.stringify(loaded.inspection);
  await appendVersion(
    env,
    row,
    snapshot,
    loaded.inspection.format,
    loaded.inspection.entries.length,
    {
      ...options,
      audit: {
        action: "subscription.refresh",
        detail: (version) => ({
          ok: true,
          version,
          format: loaded.inspection.format,
          count: loaded.inspection.entries.length,
        }),
      },
    },
  );
  const summary = await readSummary(env, id);
  if (!summary) throw subscriptionNotFound();
  return { summary, inspection: loaded.inspection };
}

/** Roll back by appending a copy of an older snapshot as a new version. */
export async function rollbackSubscription(
  env: Env,
  id: string,
  targetVersion: number,
  options: MutableSubscriptionOptions,
): Promise<SubscriptionSummary> {
  const row = await readSubscriptionRow(env, id);
  if (!row) throw subscriptionNotFound();
  const currentVersion = numberValue(row.current_version);
  if (!Number.isInteger(targetVersion) || targetVersion < 1) {
    throw new HttpError(400, "invalid_rollback_version", "回滚版本必须是有效的历史版本号");
  }
  if (targetVersion >= currentVersion) {
    throw new HttpError(400, "invalid_rollback_version", "请选择早于当前版本的历史记录");
  }
  const target = await readVersionRow(env, id, targetVersion);
  if (!target) {
    throw new HttpError(404, "subscription_version_not_found", "目标历史版本不存在或已超过保留范围");
  }
  await appendVersion(
    env,
    row,
    target.inspection_json,
    target.format,
    numberValue(target.entry_count),
    {
      ...options,
      audit: {
        action: "subscription.rollback",
        detail: (version) => ({
          from: currentVersion,
          target: targetVersion,
          version,
        }),
      },
    },
  );
  const summary = await readSummary(env, id);
  if (!summary) throw subscriptionNotFound();
  return summary;
}

export interface DeletedSubscription {
  name: string;
  lastVersion: number;
}

/** Delete the subscription and every snapshot even if a snapshot is corrupt. */
export async function deleteSubscription(
  env: Env,
  id: string,
  actorId: string | null = null,
): Promise<DeletedSubscription | null> {
  const row = await readSubscriptionRow(env, id);
  if (!row) return null;
  const lastVersion = numberValue(row.current_version);
  const results = await env.DB.batch([
    auditStatement(
      env,
      actorId,
      "subscription.delete",
      "subscription",
      id,
      { name: row.name, lastVersion },
      { sql: "EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)", params: [id] },
    ),
    env.DB.prepare("DELETE FROM subscription_versions WHERE subscription_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscriptions WHERE id = ?").bind(id),
  ]);
  if (changes(results[2]) <= 0) return null;
  return { name: row.name, lastVersion };
}

/* -------------------------------------------------------------------------- */
/* Explicit, bounded health checks                                            */
/* -------------------------------------------------------------------------- */

function safeErrorMessage(error: unknown): string {
  const message = error instanceof HttpError ? error.message : "检查失败，请稍后重试";
  return message
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[地址已隐藏]")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, 240);
}

function summarizeVodCheck(name: string, result: VodCheckResult): SubscriptionCheckResult {
  const steps = result.steps ?? [];
  const failed = steps.find((step) => !step.ok);
  const apiSteps = steps.slice(0, 2);
  const apiPassed = apiSteps.length === 2 && apiSteps.every((step) => step.ok);

  if (!apiPassed) {
    return {
      name,
      status: "failed",
      message: safeErrorMessage(new HttpError(502, "check_failed", failed?.message || "CMS 接口检测失败")),
    };
  }
  if (failed) {
    const hostHint = result.suggestedHost && steps[2]?.ok
      ? `建议媒体主机 ${result.suggestedHost}，`
      : "";
    return {
      name,
      status: "warning",
      message: `搜索与详情接口通过；${hostHint}${safeErrorMessage(new HttpError(502, "check_failed", failed.message))}；尚未验证播放`,
    };
  }
  return {
    name,
    status: "ok",
    message: result.suggestedHost
      ? `搜索与详情接口通过；建议媒体主机 ${result.suggestedHost}，尚未验证 HLS 与播放`
      : "搜索与详情接口通过；尚未验证媒体主机与播放",
  };
}

async function checkCmsEntry(
  name: string,
  url: string,
  keyword: string,
): Promise<SubscriptionCheckResult> {
  try {
    const result = await checkVod({ url, mediaHost: "", keyword });
    const summary = summarizeVodCheck(name, result);
    // The API-only check never confirms a browser decode, even on HTTP 206.
    const [search, detail, address] = result.steps;
    if (search?.ok) {
      summary.verificationLevel = !detail?.ok ? "L4" : address?.ok ? "L6" : "L5";
    }
    return summary;
  } catch (error) {
    return { name, status: "failed", message: safeErrorMessage(error) };
  }
}

function snapshotPluginVersion(entry: SourceInspection["entries"][number]): string | null {
  const match = /插件版本\s+([^，。]+)/.exec(entry.reason);
  const version = match?.[1]?.trim() ?? "";
  return version && version !== "未知" ? version : null;
}

async function checkHppEntry(
  name: string,
  expected: SourceInspection["entries"][number],
): Promise<SubscriptionCheckResult> {
  if (!expected.url) {
    return {
      name,
      status: "warning",
      message: "已保存静态声明，但没有可复核的远程地址；未执行插件",
    };
  }
  try {
    const fetched = await safeFetchText(expected.url, { httpsOnly: true });
    const meta = readHppMeta(fetched.text);
    if (!meta) {
      return { name, status: "failed", message: "返回内容不是可静态识别的 HGhub 插件声明" };
    }
    if (expected.id && meta.id !== expected.id) {
      return { name, status: "warning", message: "插件 ID 与已保存快照不一致；未执行插件" };
    }
    const expectedVersion = snapshotPluginVersion(expected);
    if (expectedVersion && meta.version !== expectedVersion) {
      return {
        name,
        status: "warning",
        message: `插件版本由 ${expectedVersion} 变为 ${meta.version}；未执行插件`,
      };
    }
    if(expected.mature===true)return {name,status:"failed",message:"清单标记成人内容，不能作为普通插件安装。"};
    const check = inspectHppCompatibility(fetched.text);
    return {
      name,
      status: check.reviewRequired ? "warning" : !check.admitted ? "failed" : check.warnings.length ? "warning" : "ok",
      message: [check.reason,...check.warnings,"未执行插件"].join(" "),
    };
  } catch (error) {
    return { name, status: "failed", message: safeErrorMessage(error) };
  }
}

/**
 * Check at most five entries explicitly selected by the administrator from
 * the current immutable snapshot. CMS entries use checkVod with an empty
 * mediaHost (API only). HPP entries perform one static metadata read. No
 * endpoint, script, or sub-subscription is recursively fetched.
 */
export async function checkSelectedSubscriptionEntries(
  env: Env,
  id: string,
  indices: number[],
  keyword: string,
): Promise<SubscriptionCheckResult[]> {
  const detail = await getSubscription(env, id);
  if (!detail) throw subscriptionNotFound();
  const selected = indices.map((index) => {
    if (!Number.isInteger(index) || index < 0 || index >= detail.inspection.entries.length) {
      throw new HttpError(400, "invalid_check_index", "检测条目索引无效");
    }
    const entry = detail.inspection.entries[index];
    if (entry.kind !== "cms" && entry.kind !== "hpp") {
      const label = entry.capability?.label;
      throw new HttpError(
        400,
        "unsupported_check_entry",
        label
          ? `仅支持检测 CMS 或 HPP 条目；${label} 条目需要外部运行器，不会在检测接口执行`
          : "仅支持检测 CMS 或 HPP 条目；外部运行器条目不会在检测接口执行",
      );
    }
    return entry;
  });
  if (selected.some((entry) => entry.kind === "cms") && !keyword) {
    throw new HttpError(400, "invalid_keyword", "检测 CMS 条目需要填写影片关键词");
  }
  const results: SubscriptionCheckResult[] = [];
  for (const entry of selected) {
    if (entry.kind === "cms") {
      results.push(await checkCmsEntry(entry.name, entry.url, keyword));
    } else {
      results.push(await checkHppEntry(entry.name, entry));
    }
  }
  return results;
}

async function bestEffortAudit(
  env: Env,
  actorId: string | null,
  action: string,
  id: string,
  detail: unknown,
): Promise<void> {
  try {
    await writeAudit(env, actorId, action, "subscription", id, detail);
  } catch {
    /* audit failure must not hide the original operation result */
  }
}
