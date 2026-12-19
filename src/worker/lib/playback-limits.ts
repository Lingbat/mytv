import type { Env } from "../env";
import { HttpError } from "./http";
import type { AppSettings } from "./settings";

/** Idle lifetime of a playback lease; every valid proxy request extends it. */
export const LEASE_IDLE_TTL_MS = 120_000;

const UNLIMITED = Number.MAX_SAFE_INTEGER;

/** UTC calendar day in YYYY-MM-DD, used as the usage_daily key. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface DailyUsage {
  userRequests: number;
  globalRequests: number;
}

/** Read today's per-user and global request counts in one round trip. */
export async function getDailyUsage(env: Env, userId: string, now: number): Promise<DailyUsage> {
  const day = utcDay(now);
  const row = await env.DB.prepare(
    `SELECT
       COALESCE((SELECT requests FROM usage_daily WHERE day = ? AND user_id = ?), 0) AS user_requests,
       COALESCE((SELECT SUM(requests) FROM usage_daily WHERE day = ?), 0) AS global_requests`,
  )
    .bind(day, userId, day)
    .first<{ user_requests: number; global_requests: number }>();
  return {
    userRequests: Number(row?.user_requests ?? 0),
    globalRequests: Number(row?.global_requests ?? 0),
  };
}

function budgetError(kind: "user" | "global"): HttpError {
  return kind === "user"
    ? new HttpError(429, "daily_limit", "今日个人播放请求额度已用完，请明天再试或联系管理员")
    : new HttpError(429, "daily_limit", "今日全局播放请求额度已用完，请稍后再试或联系管理员");
}

/** Throw a readable 429 when a user or global daily request budget is spent. */
export function assertDailyBudget(usage: DailyUsage, settings: AppSettings): void {
  if (settings.dailyUserLimit > 0 && usage.userRequests >= settings.dailyUserLimit) {
    throw budgetError("user");
  }
  if (settings.dailyGlobalLimit > 0 && usage.globalRequests >= settings.dailyGlobalLimit) {
    throw budgetError("global");
  }
}

/**
 * Check both daily budgets and, if there is room, increment `usage_daily` by
 * one for this user. The conditional UPSERT is a single SQLite statement, so
 * two racing requests cannot both take the last remaining slot: when the
 * budget is full it updates/inserts no row and RETURNING yields nothing.
 */
export async function consumeDailyRequest(
  env: Env,
  userId: string,
  settings: AppSettings,
  now: number,
): Promise<void> {
  const usage = await getDailyUsage(env, userId, now);
  assertDailyBudget(usage, settings);

  const day = utcDay(now);
  const globalLimit = settings.dailyGlobalLimit > 0 ? settings.dailyGlobalLimit : UNLIMITED;
  const userLimit = settings.dailyUserLimit > 0 ? settings.dailyUserLimit : UNLIMITED;
  const row = await env.DB.prepare(
    `INSERT INTO usage_daily (day, user_id, requests)
     SELECT ?, ?, 1
     WHERE (SELECT COALESCE(SUM(requests), 0) FROM usage_daily WHERE day = ?) < ?
       AND COALESCE((SELECT requests FROM usage_daily WHERE day = ? AND user_id = ?), 0) < ?
     ON CONFLICT(day, user_id) DO UPDATE SET requests = usage_daily.requests + 1
     RETURNING requests`,
  )
    .bind(day, userId, day, globalLimit, day, userId, userLimit)
    .first<{ requests: number }>();
  if (!row) {
    // Someone else consumed the remaining budget after our read; re-check to
    // report the more specific message, otherwise report the generic one.
    const latest = await getDailyUsage(env, userId, now);
    if (settings.dailyUserLimit > 0 && latest.userRequests >= settings.dailyUserLimit) {
      throw budgetError("user");
    }
    if (settings.dailyGlobalLimit > 0 && latest.globalRequests >= settings.dailyGlobalLimit) {
      throw budgetError("global");
    }
    throw new HttpError(429, "daily_limit", "今日播放请求额度已达上限，请稍后再试或联系管理员");
  }
}
