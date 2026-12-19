import type { Env } from "../env";
import { HttpError } from "./http";

export interface AppSettings {
  proxyEnabled: boolean;
  maxConcurrent: number;
  dailyGlobalLimit: number;
  dailyUserLimit: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  proxyEnabled: true,
  maxConcurrent: 2,
  dailyGlobalLimit: 90000,
  dailyUserLimit: 50000,
};

const KEY_MAP: Record<keyof AppSettings, string> = {
  proxyEnabled: "proxy_enabled",
  maxConcurrent: "max_concurrent",
  dailyGlobalLimit: "daily_global_limit",
  dailyUserLimit: "daily_user_limit",
};

export async function getSettings(env: Env): Promise<AppSettings> {
  const result = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('proxy_enabled','max_concurrent','daily_global_limit','daily_user_limit')",
  ).all<{ key: string; value: string }>();
  const raw = new Map((result.results ?? []).map((row) => [row.key, row.value]));
  const settings = { ...DEFAULT_SETTINGS };
  if (raw.has("proxy_enabled")) settings.proxyEnabled = raw.get("proxy_enabled") === "1";
  if (raw.has("max_concurrent")) {
    const n = Number(raw.get("max_concurrent"));
    if (Number.isInteger(n) && n > 0) settings.maxConcurrent = n;
  }
  if (raw.has("daily_global_limit")) {
    const n = Number(raw.get("daily_global_limit"));
    if (Number.isInteger(n) && n > 0) settings.dailyGlobalLimit = n;
  }
  if (raw.has("daily_user_limit")) {
    const n = Number(raw.get("daily_user_limit"));
    if (Number.isInteger(n) && n > 0) settings.dailyUserLimit = n;
  }
  return settings;
}

export function validateSettingsPatch(input: Partial<AppSettings>): Partial<AppSettings> {
  const clean: Partial<AppSettings> = {};
  if (typeof input.proxyEnabled === "boolean") clean.proxyEnabled = input.proxyEnabled;
  if (input.maxConcurrent !== undefined) {
    if (!Number.isInteger(input.maxConcurrent) || input.maxConcurrent < 1 || input.maxConcurrent > 10) {
      throw new HttpError(400, "invalid_settings", "同时播放上限必须为 1–10 的整数");
    }
    clean.maxConcurrent = input.maxConcurrent;
  }
  if (input.dailyGlobalLimit !== undefined) {
    if (!Number.isInteger(input.dailyGlobalLimit) || input.dailyGlobalLimit < 1 || input.dailyGlobalLimit > 100_000_000) {
      throw new HttpError(400, "invalid_settings", "全局日请求上限必须为正整数");
    }
    clean.dailyGlobalLimit = input.dailyGlobalLimit;
  }
  if (input.dailyUserLimit !== undefined) {
    if (!Number.isInteger(input.dailyUserLimit) || input.dailyUserLimit < 1 || input.dailyUserLimit > 100_000_000) {
      throw new HttpError(400, "invalid_settings", "个人日请求上限必须为正整数");
    }
    clean.dailyUserLimit = input.dailyUserLimit;
  }
  if (clean.dailyGlobalLimit !== undefined && clean.dailyUserLimit !== undefined && clean.dailyUserLimit > clean.dailyGlobalLimit) {
    throw new HttpError(400, "invalid_settings", "个人日请求上限不能大于全局日请求上限");
  }
  return clean;
}

export async function updateSettings(
  env: Env,
  patch: Partial<AppSettings>,
  actorId: string,
): Promise<AppSettings> {
  const clean = validateSettingsPatch(patch);
  const now = Date.now();
  for (const [field, value] of Object.entries(clean)) {
    const key = KEY_MAP[field as keyof AppSettings];
    const stored = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
      .bind(key, stored, actorId, now)
      .run();
  }
  return getSettings(env);
}

