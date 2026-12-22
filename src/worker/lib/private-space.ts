import type { Env } from "../env";
import { sha256Hex } from "./crypto";
import { HttpError } from "./http";
import { listDynamic } from "./vod-registry";

/**
 * 0.9.1.3 隐私独立空间。
 *
 * 该模块只操作 private_space_* 专用表，绝不读写 account_items、preferences、
 * AI 配额或普通 VOD 缓存。所有公开函数都要求调用方先完成登录会话与实时
 * requirePrivateGrant 校验，并以服务端 auth.user.id 作为唯一账号边界。
 */

export const PRIVATE_SPACE_PATH = "/api/privacy/space";
export const PRIVATE_SPACE_META_PATH = "/api/privacy/space/meta";
export const PRIVATE_SPACE_BODY_LIMIT = 16_384;

export const PRIVATE_SPACE_RECORD_KINDS = [
  "favorite",
  "history",
  "progress",
  "search",
] as const;
export type PrivateSpaceRecordKind = (typeof PRIVATE_SPACE_RECORD_KINDS)[number];

export const PRIVATE_SPACE_CLEAR_SCOPES = [
  "all",
  "favorite",
  "history",
  "progress",
  "search",
] as const;
export type PrivateSpaceClearScope = (typeof PRIVATE_SPACE_CLEAR_SCOPES)[number];

export interface PrivateSpaceSettings {
  historySync: boolean;
  progressSync: boolean;
  searchSync: boolean;
  metadataOptIn: boolean;
}

export interface PrivateSpaceRecord {
  itemId: string;
  updatedAt: number;
  [key: string]: unknown;
}

export interface PrivateSpaceState {
  settings: PrivateSpaceSettings;
  items: Record<PrivateSpaceRecordKind, PrivateSpaceRecord[]>;
  limits: Record<PrivateSpaceRecordKind, number>;
}

export const PRIVATE_SPACE_LIMITS: Record<PrivateSpaceRecordKind, number> = {
  favorite: 200,
  history: 200,
  progress: 500,
  search: 50,
};

const SORT_FIELDS: Record<PrivateSpaceRecordKind, readonly string[]> = {
  favorite: ["id", "sourceId", "sourceName", "name", "year", "type", "addedAt", "updatedAt"],
  history: [
    "id", "sourceId", "sourceName", "name", "year", "type",
    "episodeIndex", "episodeLabel", "watchedAt", "updatedAt",
  ],
  progress: [
    "id", "sourceId", "sourceName", "name", "episodeIndex", "episodeLabel",
    "time", "duration", "updatedAt",
  ],
  search: ["sourceId", "sourceName", "query", "updatedAt"],
};

const SYNC_SETTING_BY_KIND: Partial<Record<PrivateSpaceRecordKind, keyof PrivateSpaceSettings>> = {
  history: "historySync",
  progress: "progressSync",
  search: "searchSync",
};

const SOURCE_ID_PATTERN = /^[xyz][a-z]$/;
const FILM_ID_PATTERN = /^[xyz][a-z]-\d{1,10}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export function defaultPrivateSpaceSettings(): PrivateSpaceSettings {
  return {
    historySync: false,
    progressSync: false,
    searchSync: false,
    metadataOptIn: false,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isRecordKind(value: unknown): value is PrivateSpaceRecordKind {
  return typeof value === "string" &&
    (PRIVATE_SPACE_RECORD_KINDS as readonly string[]).includes(value);
}

function isClearScope(value: unknown): value is PrivateSpaceClearScope {
  return typeof value === "string" &&
    (PRIVATE_SPACE_CLEAR_SCOPES as readonly string[]).includes(value);
}

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:[\s\S]*\bprivate_space_(?:settings|items)\b/i.test(message);
}

export function isPrivateSpaceMissingError(error: unknown): boolean {
  return isMissingTableError(error);
}

export function privateSpaceUnavailable(): HttpError {
  return new HttpError(
    503,
    "private_space_unavailable",
    "隐私独立空间数据表尚未迁移，请先完成站点升级",
  );
}

async function guardMissingTable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isMissingTableError(error)) throw privateSpaceUnavailable();
    throw error;
  }
}

function cleanText(value: unknown, max: number, required = false): string {
  if (typeof value !== "string") {
    if (required) throw new HttpError(400, "invalid_private_item", "隐私记录文本无效");
    return "";
  }
  const text = value.trim();
  if ((required && !text) || [...text].length > max || CONTROL_CHARACTERS.test(text)) {
    throw new HttpError(400, "invalid_private_item", "隐私记录文本无效");
  }
  return text;
}

function cleanYear(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  const text = String(value).trim();
  if (!/^\d{4}$/.test(text)) return "";
  return text;
}

function cleanInteger(value: unknown, min: number, max: number, fallback = 0): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const integer = Math.trunc(number);
  if (integer < min || integer > max) return fallback;
  return integer;
}

function cleanSeconds(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(Math.round(number), 10_000_000);
}

function normalizeSourceId(value: unknown): string {
  if (typeof value !== "string" || !SOURCE_ID_PATTERN.test(value)) {
    throw new HttpError(400, "invalid_private_item", "隐私片源编号无效");
  }
  return value;
}

function normalizeFilmId(sourceId: string, value: unknown): string {
  if (typeof value !== "string" || !FILM_ID_PATTERN.test(value) || !value.startsWith(sourceId + "-")) {
    throw new HttpError(400, "invalid_private_item", "隐私影片编号无效");
  }
  return value;
}

function settingsFromRow(row: {
  history_sync: number;
  progress_sync: number;
  search_sync: number;
  metadata_opt_in: number;
} | null): PrivateSpaceSettings {
  if (!row) return defaultPrivateSpaceSettings();
  return {
    historySync: Number(row.history_sync) === 1,
    progressSync: Number(row.progress_sync) === 1,
    searchSync: Number(row.search_sync) === 1,
    metadataOptIn: Number(row.metadata_opt_in) === 1,
  };
}

async function readSettingsRow(env: Env, userId: string) {
  return env.DB.prepare(
    `SELECT history_sync, progress_sync, search_sync, metadata_opt_in
       FROM private_space_settings
      WHERE user_id = ?
      LIMIT 1`,
  )
    .bind(userId)
    .first<{
      history_sync: number;
      progress_sync: number;
      search_sync: number;
      metadata_opt_in: number;
    }>();
}

export async function readPrivateSpaceSettings(
  env: Env,
  userId: string,
): Promise<PrivateSpaceSettings> {
  return guardMissingTable(async () => settingsFromRow(await readSettingsRow(env, userId)));
}

export async function isPrivateMetadataOptIn(env: Env, userId: string): Promise<boolean> {
  try {
    const settings = await readPrivateSpaceSettings(env, userId);
    return settings.metadataOptIn === true;
  } catch (error) {
    if (error instanceof HttpError && error.code === "private_space_unavailable") return false;
    throw error;
  }
}

function parseStoredPayload(
  kind: PrivateSpaceRecordKind,
  raw: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const allowed = SORT_FIELDS[kind];
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (parsed[key] !== undefined) out[key] = parsed[key];
  }
  if (kind !== "search") {
    if (typeof out.id !== "string" || typeof out.sourceId !== "string") return null;
  }
  if (kind === "search") {
    if (typeof out.sourceId !== "string" || typeof out.query !== "string") return null;
  }
  return out;
}

export async function readPrivateSpaceState(
  env: Env,
  userId: string,
): Promise<PrivateSpaceState> {
  return guardMissingTable(async () => {
    const [settings, rows] = await Promise.all([
      readSettingsRow(env, userId),
      env.DB.prepare(
        `SELECT i.kind, i.item_id, i.payload, i.updated_at
           FROM private_space_items i
           LEFT JOIN private_space_settings s ON s.user_id = i.user_id
          WHERE i.user_id = ?
            AND (
              i.kind = 'favorite'
              OR (i.kind = 'history' AND COALESCE(s.history_sync, 0) = 1)
              OR (i.kind = 'progress' AND COALESCE(s.progress_sync, 0) = 1)
              OR (i.kind = 'search' AND COALESCE(s.search_sync, 0) = 1)
            )
          ORDER BY i.updated_at DESC, i.rev DESC
          LIMIT 1000`,
      ).bind(userId).all<{
        kind: string;
        item_id: string;
        payload: string;
        updated_at: number;
      }>(),
    ]);

    const items: Record<PrivateSpaceRecordKind, PrivateSpaceRecord[]> = {
      favorite: [],
      history: [],
      progress: [],
      search: [],
    };
    for (const row of rows.results ?? []) {
      if (!isRecordKind(row.kind) || typeof row.item_id !== "string") continue;
      const payload = parseStoredPayload(row.kind, row.payload);
      if (!payload) continue;
      if (items[row.kind].length >= PRIVATE_SPACE_LIMITS[row.kind]) continue;
      items[row.kind].push({
        ...payload,
        itemId: row.item_id,
        updatedAt: Number(payload.updatedAt) || Number(row.updated_at) || 0,
      });
    }
    return {
      settings: settingsFromRow(settings),
      items,
      limits: { ...PRIVATE_SPACE_LIMITS },
    };
  });
}

async function privateSourcesById(env: Env): Promise<Map<string, { id: string; name: string }>> {
  const rows = await listDynamic(env);
  return new Map(
    rows
      .filter(row => row.privateEnabled === true && (row.rating === "adult" || row.rating === "mixed"))
      .map(row => [row.id, { id: row.id, name: row.name }]),
  );
}

async function requirePrivateSource(env: Env, sourceId: string): Promise<{ id: string; name: string }> {
  const source = (await privateSourcesById(env)).get(sourceId);
  if (!source) {
    throw new HttpError(404, "private_source_unavailable", "隐私片源不存在或当前不可用");
  }
  return source;
}

function normalizeFavoritePayload(
  raw: Record<string, unknown>,
  sourceId: string,
  sourceName: string,
  now: number,
): Record<string, unknown> {
  const id = normalizeFilmId(sourceId, raw.id ?? raw.filmId);
  const name = cleanText(raw.name, 160, true);
  const year = cleanYear(raw.year);
  const type = cleanText(raw.type, 40);
  return {
    id,
    sourceId,
    sourceName,
    name,
    year,
    type,
    addedAt: now,
    updatedAt: now,
  };
}

function normalizeHistoryPayload(
  raw: Record<string, unknown>,
  sourceId: string,
  sourceName: string,
  now: number,
): Record<string, unknown> {
  const id = normalizeFilmId(sourceId, raw.id ?? raw.filmId);
  return {
    id,
    sourceId,
    sourceName,
    name: cleanText(raw.name, 160, true),
    year: cleanYear(raw.year),
    type: cleanText(raw.type, 40),
    episodeIndex: cleanInteger(raw.episodeIndex, 0, 9999, 0),
    episodeLabel: cleanText(raw.episodeLabel, 120),
    watchedAt: now,
    updatedAt: now,
  };
}

function normalizeProgressPayload(
  raw: Record<string, unknown>,
  sourceId: string,
  sourceName: string,
  now: number,
): Record<string, unknown> {
  const id = normalizeFilmId(sourceId, raw.id ?? raw.filmId);
  const episodeIndex = cleanInteger(raw.episodeIndex, 0, 9999, 0);
  const duration = cleanSeconds(raw.duration);
  let time = cleanSeconds(raw.time);
  if (duration > 0) time = Math.min(time, duration);
  return {
    id,
    sourceId,
    sourceName,
    name: cleanText(raw.name, 160, true),
    episodeIndex,
    episodeLabel: cleanText(raw.episodeLabel, 120),
    time,
    duration,
    updatedAt: now,
  };
}

function normalizeSearchPayload(
  raw: Record<string, unknown>,
  sourceId: string,
  sourceName: string,
  now: number,
): Record<string, unknown> {
  return {
    sourceId,
    sourceName,
    query: cleanText(raw.query, 50, true),
    updatedAt: now,
  };
}

async function itemIdForRecord(
  kind: PrivateSpaceRecordKind,
  payload: Record<string, unknown>,
): Promise<string> {
  const sourceId = String(payload.sourceId);
  if (kind === "favorite" || kind === "history") {
    return `${sourceId}:${String(payload.id)}`;
  }
  if (kind === "progress") {
    return `${sourceId}:${String(payload.id)}:${Number(payload.episodeIndex)}`;
  }
  const normalized = String(payload.query).normalize("NFKC").trim().toLowerCase();
  const digest = await sha256Hex(`${sourceId}\u0000${normalized}`);
  return `${sourceId}:${digest.slice(0, 40)}`;
}

export async function savePrivateSpaceRecord(
  env: Env,
  userId: string,
  kind: PrivateSpaceRecordKind,
  rawItem: unknown,
): Promise<PrivateSpaceRecord> {
  return guardMissingTable(async () => {
    if (!isRecordKind(kind)) {
      throw new HttpError(400, "invalid_private_kind", "隐私记录类型无效");
    }
    if (!isPlainObject(rawItem)) {
      throw new HttpError(400, "invalid_private_item", "隐私记录内容无效");
    }

    if (kind === "search") {
      const sourceId = normalizeSourceId(rawItem.sourceId);
      const source = await requirePrivateSource(env, sourceId);
      const now = Date.now();
      const payload = normalizeSearchPayload(rawItem, sourceId, source.name, now);
      return await writeRecord(env, userId, kind, payload, now);
    }

    const sourceId = normalizeSourceId(rawItem.sourceId);
    const source = await requirePrivateSource(env, sourceId);
    const now = Date.now();
    let payload: Record<string, unknown>;
    if (kind === "favorite") {
      payload = normalizeFavoritePayload(rawItem, sourceId, source.name, now);
    } else if (kind === "history") {
      payload = normalizeHistoryPayload(rawItem, sourceId, source.name, now);
    } else {
      payload = normalizeProgressPayload(rawItem, sourceId, source.name, now);
    }
    return await writeRecord(env, userId, kind, payload, now);
  });
}

async function writeRecord(
  env: Env,
  userId: string,
  kind: PrivateSpaceRecordKind,
  payload: Record<string, unknown>,
  now: number,
): Promise<PrivateSpaceRecord> {
  const itemId = await itemIdForRecord(kind, payload);
  const serialized = JSON.stringify(payload);
  if (new TextEncoder().encode(serialized).byteLength > 8192) {
    throw new HttpError(400, "invalid_private_item", "隐私记录内容过大");
  }
  const limit = PRIVATE_SPACE_LIMITS[kind];
  const syncSetting = SYNC_SETTING_BY_KIND[kind];
  const syncColumn = kind === "history"
    ? "history_sync"
    : kind === "progress"
      ? "progress_sync"
      : kind === "search"
        ? "search_sync"
        : null;

  // The opt-in check and INSERT are one SQL statement. A concurrent request
  // that turns sync off therefore cannot be followed by a late write from a
  // stale pre-read; either this INSERT commits first and is deleted by the
  // disable batch, or it sees the disabled setting and writes nothing.
  const result = syncColumn
    ? await env.DB.prepare(
      `INSERT INTO private_space_items (user_id, kind, item_id, payload, updated_at)
       SELECT ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM private_space_settings
           WHERE user_id = ? AND ${syncColumn} = 1
        )
          AND (
            (SELECT COUNT(*) FROM private_space_items
              WHERE user_id = ? AND kind = ?
            ) < ?
            OR EXISTS (
              SELECT 1 FROM private_space_items
               WHERE user_id = ? AND kind = ? AND item_id = ?
            )
          )
       ON CONFLICT(user_id, kind, item_id) DO UPDATE SET
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
    ).bind(
      userId, kind, itemId, serialized, now,
      userId,
      userId, kind, limit,
      userId, kind, itemId,
    ).run()
    : await env.DB.prepare(
      `INSERT INTO private_space_items (user_id, kind, item_id, payload, updated_at)
       SELECT ?, ?, ?, ?, ?
        WHERE (
          (SELECT COUNT(*) FROM private_space_items
           WHERE user_id = ? AND kind = ?
        ) < ?
           OR EXISTS (
             SELECT 1 FROM private_space_items
              WHERE user_id = ? AND kind = ? AND item_id = ?
           )
       )
       ON CONFLICT(user_id, kind, item_id) DO UPDATE SET
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
    ).bind(
      userId, kind, itemId, serialized, now,
      userId, kind, limit,
      userId, kind, itemId,
    ).run();

  if (Number(result.meta?.changes ?? 0) === 0) {
    if (syncSetting) {
      const settings = settingsFromRow(await readSettingsRow(env, userId));
      if (!settings[syncSetting]) {
        throw new HttpError(
          409,
          "private_sync_disabled",
          "请先在隐私空间设置中开启该类跨端同步",
        );
      }
    }
    throw new HttpError(409, "private_space_limit", "隐私空间该类记录已达上限，请先清理旧记录");
  }
  return { ...payload, itemId, updatedAt: now };
}

export async function updatePrivateSpaceSettings(
  env: Env,
  userId: string,
  rawPatch: unknown,
): Promise<PrivateSpaceState> {
  return guardMissingTable(async () => {
    if (!isPlainObject(rawPatch)) {
      throw new HttpError(400, "invalid_private_settings", "隐私空间设置无效");
    }
    const allowed: Record<string, keyof PrivateSpaceSettings> = {
      historySync: "historySync",
      progressSync: "progressSync",
      searchSync: "searchSync",
      metadataOptIn: "metadataOptIn",
    };
    const patch: Partial<PrivateSpaceSettings> = {};
    for (const [key, value] of Object.entries(rawPatch)) {
      const target = allowed[key];
      if (!target) {
        throw new HttpError(400, "invalid_private_settings", "隐私空间设置包含未知字段");
      }
      if (typeof value !== "boolean") {
        throw new HttpError(400, "invalid_private_settings", "隐私空间设置只能为布尔值");
      }
      patch[target] = value;
    }
    if (!Object.keys(patch).length) {
      throw new HttpError(400, "invalid_private_settings", "没有需要更新的隐私空间设置");
    }

    const current = settingsFromRow(await readSettingsRow(env, userId));
    const next: PrivateSpaceSettings = { ...current, ...patch };
    const now = Date.now();
    const statements = [
      env.DB.prepare(
        `INSERT INTO private_space_settings
           (user_id, history_sync, progress_sync, search_sync, metadata_opt_in, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           history_sync = excluded.history_sync,
           progress_sync = excluded.progress_sync,
           search_sync = excluded.search_sync,
           metadata_opt_in = excluded.metadata_opt_in,
           updated_at = excluded.updated_at`,
      ).bind(
        userId,
        next.historySync ? 1 : 0,
        next.progressSync ? 1 : 0,
        next.searchSync ? 1 : 0,
        next.metadataOptIn ? 1 : 0,
        now,
      ),
    ];

    // 关闭某类跨端同步时，在同一 D1 batch 中清理该类云端隐私记录，
    // 保证用户关闭后不再保留该类型的隐私内容。
    if (patch.historySync === false) {
      statements.push(
        env.DB.prepare(
          "DELETE FROM private_space_items WHERE user_id = ? AND kind = 'history'",
        ).bind(userId),
      );
    }
    if (patch.progressSync === false) {
      statements.push(
        env.DB.prepare(
          "DELETE FROM private_space_items WHERE user_id = ? AND kind = 'progress'",
        ).bind(userId),
      );
    }
    if (patch.searchSync === false) {
      statements.push(
        env.DB.prepare(
          "DELETE FROM private_space_items WHERE user_id = ? AND kind = 'search'",
        ).bind(userId),
      );
    }
    await env.DB.batch(statements);
    return await readPrivateSpaceState(env, userId);
  });
}

export async function removePrivateSpaceRecord(
  env: Env,
  userId: string,
  kind: unknown,
  itemId: unknown,
): Promise<boolean> {
  return guardMissingTable(async () => {
    if (!isRecordKind(kind)) {
      throw new HttpError(400, "invalid_private_kind", "隐私记录类型无效");
    }
    if (
      typeof itemId !== "string" ||
      itemId.length < 1 ||
      itemId.length > 512 ||
      CONTROL_CHARACTERS.test(itemId)
    ) {
      throw new HttpError(400, "invalid_private_item", "隐私记录编号无效");
    }
    const result = await env.DB.prepare(
      "DELETE FROM private_space_items WHERE user_id = ? AND kind = ? AND item_id = ?",
    ).bind(userId, kind, itemId).run();
    return Number(result.meta?.changes ?? 0) > 0;
  });
}

export async function clearPrivateSpace(
  env: Env,
  userId: string,
  scope: unknown,
): Promise<PrivateSpaceState> {
  return guardMissingTable(async () => {
    if (!isClearScope(scope)) {
      throw new HttpError(400, "invalid_private_clear_scope", "隐私清理范围无效");
    }
    if (scope === "all") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM private_space_items WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM private_space_settings WHERE user_id = ?").bind(userId),
      ]);
    } else {
      await env.DB.prepare(
        "DELETE FROM private_space_items WHERE user_id = ? AND kind = ?",
      ).bind(userId, scope).run();
    }
    return await readPrivateSpaceState(env, userId);
  });
}

/** 轻量校验，供隐私元数据路由先确认参数形状，避免把任意输入交给上游。 */
export function validatePrivateSpaceFilmQuery(
  sourceId: unknown,
  filmId: unknown,
): { sourceId: string; filmId: string } {
  const source = normalizeSourceId(sourceId);
  return { sourceId: source, filmId: normalizeFilmId(source, filmId) };
}
