import type { Env } from "../env";
import { HttpError } from "./http";

export type VodSourceLinkStatus = "pending" | "ok" | "failed";

export interface VodSourceLink {
  sourceId: string;
  subscriptionId: string;
  entryKey: string;
  entryIndex: number;
  lastCheckedVersion: number | null;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  lastStatus: VodSourceLinkStatus;
  lastError: string | null;
}

export interface VodSourceLinkResult {
  status: "ok" | "failed";
  version: number | null;
  entryIndex?: number;
  error?: string | null;
  now?: number;
}

type VodSourceLinkRow = {
  source_id: string;
  subscription_id: string;
  entry_key: string;
  entry_index: number;
  last_checked_version: number | null;
  last_checked_at: number | null;
  last_success_at: number | null;
  last_status: string;
  last_error: string | null;
};

const LINK_COLUMNS = `source_id, subscription_id, entry_key, entry_index,
       last_checked_version, last_checked_at, last_success_at,
       last_status, last_error`;

const MAX_LINK_ERROR_LENGTH = 200;

function missingLinksTable(error: unknown): boolean {
  return /no such table:[\s\S]*\bvod_source_links\b/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

/** Keep link errors short, single-line and free of control characters. */
export function safeVodLinkError(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length > MAX_LINK_ERROR_LENGTH
    ? chars.slice(0, MAX_LINK_ERROR_LENGTH).join("")
    : text;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function linkStatus(value: unknown): VodSourceLinkStatus {
  return value === "ok" || value === "failed" ? value : "pending";
}

function toLink(row: VodSourceLinkRow): VodSourceLink {
  return {
    sourceId: row.source_id,
    subscriptionId: row.subscription_id,
    entryKey: row.entry_key,
    entryIndex: numberOrNull(row.entry_index) ?? -1,
    lastCheckedVersion: numberOrNull(row.last_checked_version),
    lastCheckedAt: numberOrNull(row.last_checked_at),
    lastSuccessAt: numberOrNull(row.last_success_at),
    lastStatus: linkStatus(row.last_status),
    lastError: typeof row.last_error === "string" ? row.last_error : null,
  };
}

/** Migration 0022 owns this table; older databases behave as having no links. */
export async function listVodSourceLinks(
  env: Env,
  subscriptionId: string,
): Promise<VodSourceLink[]> {
  try {
    const result = await env.DB.prepare(
      `SELECT ${LINK_COLUMNS}
       FROM vod_source_links
       WHERE subscription_id = ?
       ORDER BY source_id ASC`,
    ).bind(subscriptionId).all<VodSourceLinkRow>();
    return (result.results ?? []).map(toLink);
  } catch (error) {
    if (missingLinksTable(error)) return [];
    throw error;
  }
}

export async function getVodSourceLink(
  env: Env,
  sourceId: string,
): Promise<VodSourceLink | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT ${LINK_COLUMNS}
       FROM vod_source_links WHERE source_id = ? LIMIT 1`,
    ).bind(sourceId).first<VodSourceLinkRow>();
    return row ? toLink(row) : null;
  } catch (error) {
    if (missingLinksTable(error)) return null;
    throw error;
  }
}

export async function markVodSourceLinkResult(
  env: Env,
  sourceId: string,
  result: VodSourceLinkResult,
): Promise<void> {
  if (result.status !== "ok" && result.status !== "failed") {
    throw new HttpError(400, "invalid_vod_link_status", "来源关联状态必须为 ok 或 failed");
  }
  const version = numberOrNull(result.version);
  const now = numberOrNull(result.now) ?? Date.now();
  const error = safeVodLinkError(result.error);
  const entryIndex = typeof result.entryIndex === "number" && Number.isSafeInteger(result.entryIndex)
    ? result.entryIndex
    : null;
  try {
    await env.DB.prepare(
      `UPDATE vod_source_links
       SET last_checked_version = ?,
           last_checked_at = ?,
           last_status = ?,
           last_error = ?,
           last_success_at = CASE WHEN ? = 'ok' THEN ? ELSE last_success_at END,
           entry_index = COALESCE(?, entry_index),
           updated_at = ?
       WHERE source_id = ?`,
    ).bind(
      version,
      now,
      result.status,
      error,
      result.status,
      now,
      entryIndex,
      now,
      sourceId,
    ).run();
  } catch (error) {
    if (missingLinksTable(error)) {
      throw new HttpError(
        503,
        "vod_registry_unavailable",
        "来源关联数据表尚未迁移，请先完成数据库升级",
      );
    }
    throw error;
  }
}
