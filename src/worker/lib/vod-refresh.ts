import type { Env } from "../env";
import { writeAudit } from "./audit";
import { HttpError } from "./http";
import type { SourceInspection } from "./source-inspect";
import {
  refreshSubscription,
  type MutableSubscriptionOptions,
  type SubscriptionDetail,
  type SubscriptionSummary,
} from "./subscriptions";
import { discoverVodMediaHosts } from "./vod-host-discovery";
import {
  listVodSourceLinks,
  markVodSourceLinkResult,
  safeVodLinkError,
} from "./vod-links";
import {
  catalogUrlKey,
  getDynamic,
  normalizeCatalogUrl,
  replaceDynamicMediaHosts,
} from "./vod-registry";

export interface SubscriptionSourceSyncItem {
  sourceId: string;
  status: "ok" | "updated" | "failed";
  hostCount?: number;
  error?: string;
}

export interface SubscriptionSourceSyncResult {
  checked: number;
  updated: number;
  failed: number;
  items: SubscriptionSourceSyncItem[];
  error?: string;
}

export interface DailyRefreshResult {
  day: string;
  processed: number;
  skipped: number;
  ok: number;
  partial: number;
  failed: number;
  items: Array<{
    subscriptionId: string;
    status: "ok" | "partial" | "failed" | "skipped";
    version?: number | null;
    sourcesChecked: number;
    sourcesUpdated: number;
    sourcesFailed: number;
  }>;
}

const ENTRY_MISSING_ERROR = "订阅条目已不存在";
const SOURCE_MISSING_ERROR = "关联的点播源不存在";
const SOURCE_SYNC_ERROR = "来源同步失败，请稍后重试";
const REFRESH_ERROR = "订阅刷新失败，请稍后重试";
const PARTIAL_SOURCE_ERROR = "部分来源同步失败";

function redactedErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : "";
  const redacted = raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[地址已隐藏]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[地址已隐藏]")
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, "[地址已隐藏]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  return safeVodLinkError(redacted) ?? fallback;
}

function missingRefreshRunsTable(error: unknown): boolean {
  return /no such table:[\s\S]*\bsubscription_refresh_runs\b/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

async function bestEffortAudit(
  env: Env,
  actorId: string | null,
  action: string,
  targetType: string,
  targetId: string,
  detail: unknown,
): Promise<void> {
  try {
    await writeAudit(env, actorId, action, targetType, targetId, detail);
  } catch {
    /* audit failure must not hide the source sync result */
  }
}

function sameHosts(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((host, index) => host === right[index]);
}

/**
 * Reconcile imported dynamic VOD sources with a freshly validated subscription
 * snapshot. Every new host list is fully discovered and normalized before the
 * atomic registry replacement; any failure leaves the previous whitelist intact.
 */
export async function syncSubscriptionSources(
  env: Env,
  subscriptionId: string,
  version: number,
  inspection: SourceInspection,
  options: { actorId?: string | null; now?: number } = {},
): Promise<SubscriptionSourceSyncResult> {
  const actorId = options.actorId ?? null;
  const now = options.now ?? Date.now();
  const links = await listVodSourceLinks(env, subscriptionId);
  const cmsEntries = new Map<string, { entry: SourceInspection["entries"][number]; index: number }>();

  for (let index = 0; index < inspection.entries.length; index += 1) {
    const entry = inspection.entries[index];
    if (entry.kind !== "cms") continue;
    try {
      const key = catalogUrlKey(normalizeCatalogUrl(entry.url));
      if (!cmsEntries.has(key)) cmsEntries.set(key, { entry, index });
    } catch {
      // A malformed historical snapshot entry cannot be matched safely.
    }
  }

  const result: SubscriptionSourceSyncResult = {
    checked: 0,
    updated: 0,
    failed: 0,
    items: [],
  };

  for (const link of links) {
    result.checked += 1;
    const matched = cmsEntries.get(link.entryKey);
    if (!matched) {
      try {
        await markVodSourceLinkResult(env, link.sourceId, {
          status: "failed",
          version,
          error: ENTRY_MISSING_ERROR,
          now,
        });
      } catch {
        /* keep processing other links; the failed item is still reported */
      }
      result.failed += 1;
      result.items.push({
        sourceId: link.sourceId,
        status: "failed",
        error: ENTRY_MISSING_ERROR,
      });
      await bestEffortAudit(
        env,
        actorId,
        "vod_source.sync",
        "vod_source",
        link.sourceId,
        { ok: false, subscriptionId, version, reason: "entry_missing" },
      );
      continue;
    }

    try {
      const current = await getDynamic(env, link.sourceId);
      if (!current) {
        throw new HttpError(404, "vod_source_not_found", SOURCE_MISSING_ERROR);
      }
      const discovery = await discoverVodMediaHosts({ url: matched.entry.url });
      const hosts = discovery.mediaHosts;
      const changed = !sameHosts(current.mediaHosts, hosts);
      if (changed) {
        await replaceDynamicMediaHosts(env, link.sourceId, hosts, {
          actorId,
          action: "vod_source.sync_hosts",
          detail: source => ({
            sourceId: source.id,
            subscriptionId,
            version,
            hostCount: source.mediaHosts.length,
            changed: true,
          }),
        });
      }
      await markVodSourceLinkResult(env, link.sourceId, {
        status: "ok",
        version,
        entryIndex: matched.index,
        error: null,
        now,
      });
      if (changed) result.updated += 1;
      result.items.push({
        sourceId: link.sourceId,
        status: changed ? "updated" : "ok",
        hostCount: hosts.length,
      });
      await bestEffortAudit(
        env,
        actorId,
        "vod_source.sync",
        "vod_source",
        link.sourceId,
        {
          ok: true,
          subscriptionId,
          version,
          entryIndex: matched.index,
          changed,
          hostCount: hosts.length,
        },
      );
    } catch (error) {
      const message = redactedErrorMessage(error, SOURCE_SYNC_ERROR);
      try {
        await markVodSourceLinkResult(env, link.sourceId, {
          status: "failed",
          version,
          entryIndex: matched.index,
          error: message,
          now,
        });
      } catch {
        /* keep processing other links; the failed item is still reported */
      }
      result.failed += 1;
      result.items.push({
        sourceId: link.sourceId,
        status: "failed",
        error: message,
      });
      await bestEffortAudit(
        env,
        actorId,
        "vod_source.sync",
        "vod_source",
        link.sourceId,
        {
          ok: false,
          subscriptionId,
          version,
          entryIndex: matched.index,
          error: message,
        },
      );
    }
  }

  return result;
}

/**
 * Refresh the subscription snapshot first, then reconcile any linked sources.
 * A successful snapshot refresh is never reported as failed only because the
 * derived source sync layer failed unexpectedly.
 */
export async function refreshSubscriptionAndSources(
  env: Env,
  id: string,
  options: MutableSubscriptionOptions,
): Promise<{
  summary: SubscriptionSummary;
  inspection: SubscriptionDetail["inspection"];
  sources: SubscriptionSourceSyncResult;
}> {
  const refreshed = await refreshSubscription(env, id, options);
  let sources: SubscriptionSourceSyncResult;
  try {
    sources = await syncSubscriptionSources(
      env,
      id,
      refreshed.summary.version,
      refreshed.inspection,
      { actorId: options.createdBy },
    );
  } catch {
    sources = {
      checked: 0,
      updated: 0,
      failed: 1,
      items: [],
      error: SOURCE_SYNC_ERROR,
    };
  }
  return { ...refreshed, sources };
}

/**
 * Run the idempotent UTC-daily refresh for URL-backed subscriptions. A unique
 * (subscription_id, run_day) placeholder claims each day's work before any
 * network access, so duplicate invocations skip instead of double-incrementing.
 */
export async function runDailySubscriptionRefresh(
  env: Env,
  options: { now?: number; actorId?: string | null } = {},
): Promise<DailyRefreshResult> {
  const now = options.now ?? Date.now();
  const actorId = options.actorId ?? null;
  const day = new Date(now).toISOString().slice(0, 10);
  const result: DailyRefreshResult = {
    day,
    processed: 0,
    skipped: 0,
    ok: 0,
    partial: 0,
    failed: 0,
    items: [],
  };

  const rows = await env.DB.prepare(
    `SELECT id FROM subscriptions
      WHERE input_kind = 'url' AND remote_url IS NOT NULL
      ORDER BY updated_at ASC, id ASC
      LIMIT 100`,
  ).all<{ id: string }>();

  for (const row of rows.results ?? []) {
    let claimed: D1Result<unknown>;
    try {
      claimed = await env.DB.prepare(
        `INSERT OR IGNORE INTO subscription_refresh_runs
           (subscription_id, run_day, status, started_at, finished_at)
         VALUES (?, ?, 'running', ?, ?)`,
      ).bind(row.id, day, now, now).run();
    } catch (error) {
      if (missingRefreshRunsTable(error)) {
        throw new HttpError(
          503,
          "vod_registry_unavailable",
          "每日刷新数据表尚未迁移，请先完成数据库升级",
        );
      }
      throw error;
    }

    if (Number(claimed.meta?.changes ?? 0) === 0) {
      result.skipped += 1;
      result.items.push({
        subscriptionId: row.id,
        status: "skipped",
        version: null,
        sourcesChecked: 0,
        sourcesUpdated: 0,
        sourcesFailed: 0,
      });
      continue;
    }

    result.processed += 1;
    let status: "ok" | "partial" | "failed";
    let version: number | null = null;
    let sourcesChecked = 0;
    let sourcesUpdated = 0;
    let sourcesFailed = 0;
    let runError: string | null = null;

    try {
      const refreshed = await refreshSubscriptionAndSources(env, row.id, { createdBy: actorId });
      version = refreshed.summary.version;
      sourcesChecked = refreshed.sources.checked;
      sourcesUpdated = refreshed.sources.updated;
      sourcesFailed = refreshed.sources.failed;
      status = refreshed.sources.failed === 0 && !refreshed.sources.error ? "ok" : "partial";
      if (status === "partial") {
        runError = refreshed.sources.error ?? PARTIAL_SOURCE_ERROR;
      }
    } catch (error) {
      status = "failed";
      runError = redactedErrorMessage(error, REFRESH_ERROR);
    }

    await env.DB.prepare(
      `UPDATE subscription_refresh_runs
       SET status = ?, version = ?, sources_checked = ?, sources_updated = ?,
           sources_failed = ?, error = ?, finished_at = ?
       WHERE subscription_id = ? AND run_day = ?`,
    ).bind(
      status,
      version,
      sourcesChecked,
      sourcesUpdated,
      sourcesFailed,
      runError,
      now,
      row.id,
      day,
    ).run();

    if (status === "ok") result.ok += 1;
    else if (status === "partial") result.partial += 1;
    else result.failed += 1;

    result.items.push({
      subscriptionId: row.id,
      status,
      version,
      sourcesChecked,
      sourcesUpdated,
      sourcesFailed,
    });

    await bestEffortAudit(
      env,
      actorId,
      "subscription.daily_refresh",
      "subscription",
      row.id,
      {
        day,
        status,
        version,
        sourcesChecked,
        sourcesUpdated,
        sourcesFailed,
        ...(status === "failed" ? { ok: false } : {}),
      },
    );
  }

  return result;
}
