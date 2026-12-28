import { extraLiveLines } from "./extra-live";
import { liveLineFingerprint, redactSourceError } from "./live-source-analysis";
import type { Env } from "../env";
import type { ParsedPlaylist, SourceRow } from "../types";
import { DEFAULT_SOURCE_M3U } from "../../data/default-source";
import { sha256Hex } from "./crypto";
import { HttpError } from "./http";
import { parsePlaylist } from "./playlist";

export const DEFAULT_SOURCE_ID = "src_default";
export const DEFAULT_SOURCE_VERSION_ID = "ver_default_v1";
export const DEFAULT_SOURCE_NAME = "精选直播源";

/** Number of source_channels INSERT statements per D1 batch. */
const CHANNEL_BATCH_SIZE = 40;
const MAX_ADMIN_VERSIONS = 20;
const MAX_VERSIONS_ENDPOINT = 50;

type LineKind = "hls" | "progressive" | "unknown";

export interface SourceVersionDTO {
  id: string;
  format: string;
  sha256: string;
  channelCount: number;
  urlCount: number;
  createdAt: number;
}

export interface AdminSourceDTO {
  id: string;
  type: "live" | "vod";
  adapter: string;
  name: string;
  inputKind: "builtin" | "url" | "text" | "upload";
  remoteUrl: string | null;
  enabled: boolean;
  priority: number;
  isDefault: boolean;
  versionId: string | null;
  channelCount: number;
  urlCount: number;
  lastStatus: string;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  versions: SourceVersionDTO[];
}

export interface LiveSourceDTO {
  id: string;
  name: string;
  priority: number;
  isDefault: boolean;
  channelCount: number;
  versionId: string | null;
}

export interface LiveSourcesDTO {
  sources: LiveSourceDTO[];
  defaultSourceId: string | null;
}

export interface CatalogChannelDTO {
  id: string;
  group: string;
  name: string;
  title: string;
  logo: string;
  lineCount: number;
  lineKinds: LineKind[];
  lineKeys: string[];
}

export interface LiveCatalogDTO {
  source: { id: string; name: string; versionId: string; channelCount: number };
  groups: Array<{ name: string; count: number }>;
  channels: CatalogChannelDTO[];
}

interface SourceJoinedRow extends SourceRow {
  active_format: string | null;
  active_sha256: string | null;
  active_channel_count: number | null;
  active_url_count: number | null;
}

interface VersionRow {
  id: string;
  source_id: string;
  format: string;
  sha256: string;
  channel_count: number;
  url_count: number;
  created_at: number;
}

interface CatalogChannelRow {
  id: string;
  channel_index: number;
  group_name: string;
  name: string;
  title: string;
  logo: string;
  line_count: number;
  lines_json: string;
}

const SOURCE_SELECT = `SELECT
  s.id, s.type, s.name, s.adapter, s.input_kind, s.remote_url, s.enabled,
  s.priority, s.is_default, s.active_version_id, s.created_by, s.created_at,
  s.updated_at, s.last_status, s.last_error,
  v.format AS active_format, v.sha256 AS active_sha256,
  v.channel_count AS active_channel_count, v.url_count AS active_url_count
FROM sources s
LEFT JOIN source_versions v ON v.id = s.active_version_id`;

function toVersionDto(row: VersionRow): SourceVersionDTO {
  return {
    id: row.id,
    format: row.format,
    sha256: row.sha256,
    channelCount: row.channel_count,
    urlCount: row.url_count,
    createdAt: row.created_at,
  };
}

function toAdminSourceDto(row: SourceJoinedRow, versions: VersionRow[]): AdminSourceDTO {
  return {
    id: row.id,
    type: row.type === "vod" ? "vod" : "live",
    adapter: row.adapter,
    name: row.name,
    inputKind: row.input_kind,
    remoteUrl: row.remote_url,
    enabled: row.enabled === 1,
    priority: row.priority,
    isDefault: row.is_default === 1,
    versionId: row.active_version_id,
    channelCount: row.active_channel_count ?? 0,
    urlCount: row.active_url_count ?? 0,
    lastStatus: row.last_status,
    lastError: redactSourceError(row.last_error),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    versions: versions.map(toVersionDto),
  };
}

/* -------------------------------------------------------------------------- */
/* Default seed                                                               */
/* -------------------------------------------------------------------------- */

interface SeedStateRow {
  source_id: string | null;
  active_version_id: string | null;
  active_version_count: number;
  version_count: number;
  content_count: number;
  expected_channels: number | null;
  actual_channels: number;
}

function channelInsert(
  env: Env,
  versionId: string,
  index: number,
  channel: ParsedPlaylist["channels"][number],
  orIgnore: boolean,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT ${orIgnore ? "OR IGNORE " : ""}INTO source_channels
       (id, version_id, channel_index, source_group, group_name, name, title, logo, line_count, lines_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    `${versionId}:${index}`,
    versionId,
    index,
    channel.sourceGroup,
    channel.groupName,
    channel.name,
    channel.title,
    channel.logo,
    channel.lines.length,
    JSON.stringify(channel.lines),
  );
}

async function seedDefaultSource(env: Env): Promise<void> {
  const parsed = parsePlaylist(DEFAULT_SOURCE_M3U, "default-source.m3u");
  const sha256 = await sha256Hex(DEFAULT_SOURCE_M3U);
  const now = Date.now();
  const adapter = parsed.format;
  await env.DB.batch([
    // Insert with is_default=0 first to avoid a race with a concurrently
    // created default source (the partial unique index would reject the row).
    env.DB.prepare(
      `INSERT OR IGNORE INTO sources
         (id, type, name, adapter, input_kind, remote_url, enabled, priority, is_default,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, 'live', ?, ?, 'builtin', NULL, 1, 0, 0, NULL, NULL, ?, ?, 'ok', NULL)`,
    ).bind(DEFAULT_SOURCE_ID, DEFAULT_SOURCE_NAME, adapter, now, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO source_versions
         (id, source_id, format, sha256, channel_count, url_count, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(
      DEFAULT_SOURCE_VERSION_ID,
      DEFAULT_SOURCE_ID,
      parsed.format,
      sha256,
      parsed.channels.length,
      parsed.urlCount,
      now,
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO source_contents (version_id, content) VALUES (?, ?)",
    ).bind(DEFAULT_SOURCE_VERSION_ID, DEFAULT_SOURCE_M3U),
  ]);
  for (let offset = 0; offset < parsed.channels.length; offset += CHANNEL_BATCH_SIZE) {
    const statements: D1PreparedStatement[] = [];
    const end = Math.min(parsed.channels.length, offset + CHANNEL_BATCH_SIZE);
    for (let index = offset; index < end; index += 1) {
      statements.push(
        channelInsert(env, DEFAULT_SOURCE_VERSION_ID, index, parsed.channels[index], true),
      );
    }
    await env.DB.batch(statements);
  }
  const repairNow = Date.now();
  await env.DB.batch([
    // Repair a missing/broken active pointer without overriding an admin's
    // later choice of a different (existing) active version.
    env.DB.prepare(
      `UPDATE sources
       SET active_version_id = ?, updated_at = ?
       WHERE id = ?
         AND (active_version_id IS NULL
              OR active_version_id NOT IN (SELECT id FROM source_versions WHERE source_id = ?))`,
    ).bind(DEFAULT_SOURCE_VERSION_ID, repairNow, DEFAULT_SOURCE_ID, DEFAULT_SOURCE_ID),
    // Only promote the built-in to default when nothing is default and the
    // built-in is enabled. Never re-enables or renames an admin-modified row.
    env.DB.prepare(
      `UPDATE sources
       SET is_default = 1, updated_at = ?
       WHERE id = ? AND enabled = 1 AND type = 'live' AND is_default = 0
         AND NOT EXISTS (SELECT 1 FROM sources WHERE is_default = 1 AND id <> ?)`,
    ).bind(repairNow, DEFAULT_SOURCE_ID, DEFAULT_SOURCE_ID),
  ]);
}

/**
 * Ensure the built-in default live source exists. Fast path is a single
 * read-only query; heavy parsing/seeding only happens when the seed is
 * absent or incomplete. All seed writes are INSERT OR IGNORE / conditional
 * updates so concurrent first requests and later admin edits are safe.
 */
export async function ensureDefaultSource(env: Env): Promise<void> {
  const state = await env.DB.prepare(
    `SELECT
       (SELECT id FROM sources WHERE id = ?) AS source_id,
       (SELECT active_version_id FROM sources WHERE id = ?) AS active_version_id,
       (SELECT COUNT(*) FROM source_versions v
          WHERE v.id = (SELECT active_version_id FROM sources WHERE id = ?)
            AND v.source_id = ?) AS active_version_count,
       (SELECT COUNT(*) FROM source_versions WHERE id = ? AND source_id = ?) AS version_count,
       (SELECT COUNT(*) FROM source_contents WHERE version_id = ?) AS content_count,
       (SELECT channel_count FROM source_versions WHERE id = ? AND source_id = ?) AS expected_channels,
       (SELECT COUNT(*) FROM source_channels WHERE version_id = ?) AS actual_channels`,
  )
    .bind(
      DEFAULT_SOURCE_ID,
      DEFAULT_SOURCE_ID,
      DEFAULT_SOURCE_ID,
      DEFAULT_SOURCE_ID,
      DEFAULT_SOURCE_VERSION_ID,
      DEFAULT_SOURCE_ID,
      DEFAULT_SOURCE_VERSION_ID,
      DEFAULT_SOURCE_VERSION_ID,
      DEFAULT_SOURCE_ID,
      DEFAULT_SOURCE_VERSION_ID,
    )
    .first<SeedStateRow>();
  if (
    state &&
    state.source_id === DEFAULT_SOURCE_ID &&
    typeof state.active_version_id === "string" &&
    state.active_version_id.length > 0 &&
    state.active_version_count === 1 &&
    state.version_count === 1 &&
    state.content_count === 1 &&
    typeof state.expected_channels === "number" &&
    state.expected_channels > 0 &&
    state.actual_channels === state.expected_channels
  ) {
    return;
  }
  await seedDefaultSource(env);
}

/* -------------------------------------------------------------------------- */
/* Reading / DTOs                                                             */
/* -------------------------------------------------------------------------- */

export async function getSourceRow(env: Env, id: string): Promise<SourceRow | null> {
  return env.DB.prepare(
    `SELECT id, type, name, adapter, input_kind, remote_url, enabled, priority,
            is_default, active_version_id, created_by, created_at, updated_at,
            last_status, last_error
     FROM sources WHERE id = ? LIMIT 1`,
  )
    .bind(id)
    .first<SourceRow>();
}

async function getJoinedSource(env: Env, id: string): Promise<SourceJoinedRow | null> {
  return env.DB.prepare(`${SOURCE_SELECT} WHERE s.id = ? LIMIT 1`).bind(id).first<SourceJoinedRow>();
}

export async function listAdminSources(env: Env): Promise<AdminSourceDTO[]> {
  const [sourcesResult, versionsResult] = await Promise.all([
    env.DB.prepare(
      `${SOURCE_SELECT} ORDER BY s.is_default DESC, s.priority ASC, s.created_at ASC, s.id ASC`,
    ).all<SourceJoinedRow>(),
    env.DB.prepare(
      `SELECT id, source_id, format, sha256, channel_count, url_count, created_at
       FROM source_versions ORDER BY source_id ASC, created_at DESC, rowid DESC`,
    ).all<VersionRow>(),
  ]);
  const versionsBySource = new Map<string, VersionRow[]>();
  for (const version of versionsResult.results ?? []) {
    const list = versionsBySource.get(version.source_id) ?? [];
    if (list.length < MAX_ADMIN_VERSIONS) list.push(version);
    versionsBySource.set(version.source_id, list);
  }
  return (sourcesResult.results ?? []).map((row) =>
    toAdminSourceDto(row, versionsBySource.get(row.id) ?? []),
  );
}

export async function getAdminSource(env: Env, id: string): Promise<AdminSourceDTO | null> {
  const row = await getJoinedSource(env, id);
  if (!row) return null;
  const versions = await env.DB.prepare(
    `SELECT id, source_id, format, sha256, channel_count, url_count, created_at
     FROM source_versions WHERE source_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  )
    .bind(id, MAX_ADMIN_VERSIONS)
    .all<VersionRow>();
  return toAdminSourceDto(row, versions.results ?? []);
}

export async function getSourceVersions(
  env: Env,
  sourceId: string,
): Promise<SourceVersionDTO[]> {
  const versions = await env.DB.prepare(
    `SELECT id, source_id, format, sha256, channel_count, url_count, created_at
     FROM source_versions WHERE source_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  )
    .bind(sourceId, MAX_VERSIONS_ENDPOINT)
    .all<VersionRow>();
  return (versions.results ?? []).map(toVersionDto);
}

export async function getEnabledDefaultSourceId(env: Env): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT id FROM sources WHERE is_default = 1 AND enabled = 1 AND type = 'live' LIMIT 1`,
  ).first<{ id: string }>();
  return row?.id ?? null;
}

export async function getLiveSources(env: Env): Promise<LiveSourcesDTO> {
  const result = await env.DB.prepare(
    `SELECT s.id, s.name, s.priority, s.is_default, s.active_version_id,
            COALESCE(v.channel_count, 0) AS channel_count
     FROM sources s
     LEFT JOIN source_versions v ON v.id = s.active_version_id
     WHERE s.type = 'live' AND s.enabled = 1
     ORDER BY s.is_default DESC, s.priority ASC, s.created_at ASC, s.id ASC`,
  ).all<{
    id: string;
    name: string;
    priority: number;
    is_default: number;
    active_version_id: string | null;
    channel_count: number;
  }>();
  const sources: LiveSourceDTO[] = (result.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    priority: row.priority,
    isDefault: row.is_default === 1,
    channelCount: row.channel_count ?? 0,
    versionId: row.active_version_id,
  }));
  return {
    sources,
    defaultSourceId: sources.find((source) => source.isDefault)?.id ?? null,
  };
}

function lineKindOf(line: unknown): LineKind {
  if (!line || typeof line !== "object" || Array.isArray(line)) return "unknown";
  const kind = (line as { kind?: unknown }).kind;
  return kind === "hls" || kind === "progressive" ? kind : "unknown";
}

function decodeStoredLines(linesJson: string, lineCount: number): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(linesJson);
  } catch {
    parsed = null;
  }
  if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  if (lineCount > 0) return Array.from({ length: lineCount }, () => null);
  return Array.isArray(parsed) ? parsed : [];
}

/**
 * Return the public catalog for the requested source (or the enabled default
 * source when sourceId is omitted). Channel URLs, headers and raw content are
 * never included. Throws HttpError for missing/disabled sources.
 */
export async function getLiveCatalog(
  env: Env,
  sourceId: string | null,
): Promise<LiveCatalogDTO> {
  let row: SourceJoinedRow | null;
  if (sourceId) {
    row = await getJoinedSource(env, sourceId);
    if (!row || row.type !== "live") {
      throw new HttpError(404, "source_not_found", "直播源不存在");
    }
    if (row.enabled !== 1) {
      throw new HttpError(409, "source_disabled", "该直播源已停用");
    }
  } else {
    row = await env.DB.prepare(
      `${SOURCE_SELECT} WHERE s.is_default = 1 AND s.type = 'live' LIMIT 1`,
    ).first<SourceJoinedRow>();
    if (!row) {
      throw new HttpError(404, "no_default_source", "当前没有可用的默认直播源");
    }
    if (row.enabled !== 1) {
      throw new HttpError(409, "source_disabled", "默认直播源已停用，请管理员启用或选择其他直播源");
    }
  }
  if (!row.active_version_id) {
    throw new HttpError(409, "source_version_missing", "该直播源还没有可用版本，请管理员刷新或重新保存");
  }
  const version = await env.DB.prepare(
    `SELECT id, source_id, format, sha256, channel_count, url_count, created_at
     FROM source_versions WHERE id = ? AND source_id = ? LIMIT 1`,
  )
    .bind(row.active_version_id, row.id)
    .first<VersionRow>();
  if (!version) {
    throw new HttpError(409, "source_version_missing", "该直播源的当前版本不可用，请管理员刷新或重新保存");
  }
  const channelRows = await env.DB.prepare(
    `SELECT id, channel_index, group_name, name, title, logo, line_count, lines_json
     FROM source_channels WHERE version_id = ? ORDER BY channel_index ASC`,
  )
    .bind(version.id)
    .all<CatalogChannelRow>();
  const channels: CatalogChannelDTO[] = await Promise.all(
    (channelRows.results ?? []).map(async (channel) => {
      const extra = extraLiveLines(version.id, channel.name);
      // Playback resolves stored lines first and appends extra lines, so the
      // public fingerprints must follow exactly that lineIndex order.
      const lines = [...decodeStoredLines(channel.lines_json, channel.line_count), ...extra];
      const lineKinds = lines.map(lineKindOf);
      const lineKeys = await Promise.all(lines.map((line) => liveLineFingerprint(line)));
      return {
        id: channel.id,
        group: channel.group_name,
        name: channel.name,
        title: channel.title,
        logo: channel.logo,
        lineCount: lines.length,
        lineKinds,
        lineKeys,
      };
    }),
  );
  const groupCounts = new Map<string, number>();
  for (const channel of channels) {
    groupCounts.set(channel.group, (groupCounts.get(channel.group) ?? 0) + 1);
  }
  return {
    source: {
      id: row.id,
      name: row.name,
      versionId: version.id,
      channelCount: version.channel_count,
    },
    groups: [...groupCounts.entries()].map(([name, count]) => ({ name, count })),
    channels,
  };
}

/* -------------------------------------------------------------------------- */
/* Writes                                                                     */
/* -------------------------------------------------------------------------- */

export interface SaveSourceVersionParams {
  sourceId: string;
  content: string;
  parsed?: ParsedPlaylist;
  createdBy?: string | null;
}

/**
 * Insert a new immutable version (snapshot + parsed channels) and make it
 * active. Channel rows are inserted in chunked D1 batches. On failure the
 * half-written version is removed and the previous active version is kept.
 */
export async function saveSourceVersion(
  env: Env,
  params: SaveSourceVersionParams,
): Promise<SourceVersionDTO> {
  const parsed = params.parsed ?? parsePlaylist(params.content);
  const format = parsed.format;
  const sha256 = await sha256Hex(params.content);
  const versionId = `ver_${crypto.randomUUID()}`;
  const now = Date.now();
  let versionInserted = false;
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO source_versions
           (id, source_id, format, sha256, channel_count, url_count, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        versionId,
        params.sourceId,
        format,
        sha256,
        parsed.channels.length,
        parsed.urlCount,
        now,
        params.createdBy ?? null,
      ),
      env.DB.prepare("INSERT INTO source_contents (version_id, content) VALUES (?, ?)").bind(
        versionId,
        params.content,
      ),
    ]);
    versionInserted = true;
    for (let offset = 0; offset < parsed.channels.length; offset += CHANNEL_BATCH_SIZE) {
      const statements: D1PreparedStatement[] = [];
      const end = Math.min(parsed.channels.length, offset + CHANNEL_BATCH_SIZE);
      for (let index = offset; index < end; index += 1) {
        statements.push(channelInsert(env, versionId, index, parsed.channels[index], false));
      }
      await env.DB.batch(statements);
    }
    const updated = await env.DB.prepare(
      `UPDATE sources
       SET active_version_id = ?, adapter = ?, last_status = 'ok', last_error = NULL, updated_at = ?
       WHERE id = ?`,
    )
      .bind(versionId, format, Date.now(), params.sourceId)
      .run();
    if (Number(updated.meta?.changes ?? 0) === 0) {
      throw new HttpError(404, "source_not_found", "直播源不存在或已被移除");
    }
    return {
      id: versionId,
      format,
      sha256,
      channelCount: parsed.channels.length,
      urlCount: parsed.urlCount,
      createdAt: now,
    };
  } catch (error) {
    if (versionInserted) {
      try {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM source_channels WHERE version_id = ?").bind(versionId),
          env.DB.prepare("DELETE FROM source_contents WHERE version_id = ?").bind(versionId),
          env.DB.prepare("DELETE FROM source_versions WHERE id = ?").bind(versionId),
        ]);
      } catch {
        /* best-effort cleanup; the previous active version is untouched */
      }
    }
    throw error;
  }
}

export interface CreateSourceParams {
  name: string;
  inputKind: "url" | "text" | "upload";
  remoteUrl: string | null;
  content: string;
  parsed: ParsedPlaylist;
  enabled: boolean;
  priority: number;
  isDefault: boolean;
  createdBy: string;
}

async function setDefaultExclusive(env: Env, sourceId: string): Promise<void> {
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare(
      "UPDATE sources SET is_default = 0, updated_at = ? WHERE is_default = 1 AND id <> ?",
    ).bind(now, sourceId),
    env.DB.prepare(
      `UPDATE sources SET is_default = 1, updated_at = ?
       WHERE id = ? AND enabled = 1 AND type = 'live'`,
    ).bind(now, sourceId),
  ]);
  if (Number(results[1]?.meta?.changes ?? 0) === 0) {
    // The source may have been disabled concurrently; leave a usable default.
    await env.DB.prepare(
      `UPDATE sources SET is_default = 1, updated_at = ?
       WHERE id = (
         SELECT s2.id FROM sources s2
         WHERE s2.type = 'live' AND s2.enabled = 1
           AND NOT EXISTS (SELECT 1 FROM sources s3
                           WHERE s3.type = 'live' AND s3.enabled = 1 AND s3.is_default = 1)
         ORDER BY s2.priority ASC, s2.created_at ASC, s2.id ASC
         LIMIT 1
       )`,
    )
      .bind(now)
      .run();
    throw new HttpError(409, "default_source_failed", "无法设为默认源：直播源必须处于启用状态");
  }
}

/**
 * Create a live source plus its first version/channel rows. Throws on any
 * failure (best-effort cleanup of the source row via ON DELETE CASCADE).
 */
export async function createSourceWithVersion(
  env: Env,
  params: CreateSourceParams,
): Promise<string> {
  const sourceId = `src_${crypto.randomUUID()}`;
  const now = Date.now();
  try {
    await env.DB.prepare(
      `INSERT INTO sources
         (id, type, name, adapter, input_kind, remote_url, enabled, priority, is_default,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, 'live', ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, 'ok', NULL)`,
    )
      .bind(
        sourceId,
        params.name,
        params.parsed.format,
        params.inputKind,
        params.remoteUrl,
        params.enabled ? 1 : 0,
        params.priority,
        params.createdBy,
        now,
        now,
      )
      .run();
    await saveSourceVersion(env, {
      sourceId,
      content: params.content,
      parsed: params.parsed,
      createdBy: params.createdBy,
    });
    if (params.isDefault) await setDefaultExclusive(env, sourceId);
    return sourceId;
  } catch (error) {
    try {
      await env.DB.prepare("DELETE FROM sources WHERE id = ?").bind(sourceId).run();
    } catch {
      /* ignore cleanup failure */
    }
    throw error;
  }
}

export interface SourcePatchFields {
  name?: string;
  enabled?: boolean;
  priority?: number;
  isDefault?: boolean;
}

export interface SourcePatchOutcome {
  source: AdminSourceDTO;
  metadataChanged: boolean;
  changedFields: string[];
  defaultChanged: boolean;
  previousDefaultId: string | null;
  currentDefaultId: string | null;
}

/** Apply validated metadata/default changes in one ordered D1 batch. */
export async function patchSource(
  env: Env,
  source: SourceRow,
  patch: SourcePatchFields,
): Promise<SourcePatchOutcome> {
  const newName = patch.name ?? source.name;
  const newEnabled = patch.enabled !== undefined ? patch.enabled : source.enabled === 1;
  const newPriority = patch.priority ?? source.priority;
  const changedFields: string[] = [];
  if (newName !== source.name) changedFields.push("name");
  if (newEnabled !== (source.enabled === 1)) changedFields.push("enabled");
  if (newPriority !== source.priority) changedFields.push("priority");
  const metadataChanged = changedFields.length > 0;
  const previousDefaultId = await getEnabledDefaultSourceId(env);
  const now = Date.now();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE sources SET name = ?, enabled = ?, priority = ?, updated_at = ? WHERE id = ?`,
    ).bind(newName, newEnabled ? 1 : 0, newPriority, now, source.id),
  ];
  if (patch.isDefault === true) {
    statements.push(
      env.DB.prepare(
        "UPDATE sources SET is_default = 0, updated_at = ? WHERE is_default = 1 AND id <> ?",
      ).bind(now, source.id),
      env.DB.prepare(
        `UPDATE sources SET is_default = 1, updated_at = ?
         WHERE id = ? AND enabled = 1 AND type = 'live'`,
      ).bind(now, source.id),
    );
  } else {
    statements.push(
      patch.isDefault === false
        ? env.DB.prepare(
            `UPDATE sources SET is_default = 0, updated_at = ?
             WHERE is_default = 1 AND (enabled = 0 OR type <> 'live' OR id = ?)`,
          ).bind(now, source.id)
        : env.DB.prepare(
            `UPDATE sources SET is_default = 0, updated_at = ?
             WHERE is_default = 1 AND (enabled = 0 OR type <> 'live')`,
          ).bind(now),
    );
    statements.push(
      env.DB.prepare(
        `UPDATE sources SET is_default = 1, updated_at = ?
         WHERE id = (
           SELECT s2.id FROM sources s2
           WHERE s2.type = 'live' AND s2.enabled = 1 AND s2.id <> ?
             AND NOT EXISTS (SELECT 1 FROM sources s3
                             WHERE s3.type = 'live' AND s3.enabled = 1 AND s3.is_default = 1)
           ORDER BY s2.priority ASC, s2.created_at ASC, s2.id ASC
           LIMIT 1
         )`,
      ).bind(now, patch.isDefault === false ? source.id : ""),
    );
  }
  await env.DB.batch(statements);
  const currentDefaultId = await getEnabledDefaultSourceId(env);
  if (patch.isDefault === true && currentDefaultId !== source.id) {
    // Extremely unlikely (concurrent disable/delete): try to leave a default.
    await env.DB.prepare(
      `UPDATE sources SET is_default = 1, updated_at = ?
       WHERE id = (
         SELECT s2.id FROM sources s2
         WHERE s2.type = 'live' AND s2.enabled = 1
           AND NOT EXISTS (SELECT 1 FROM sources s3
                           WHERE s3.type = 'live' AND s3.enabled = 1 AND s3.is_default = 1)
         ORDER BY s2.priority ASC, s2.created_at ASC, s2.id ASC
         LIMIT 1
       )`,
    )
      .bind(now)
      .run();
    throw new HttpError(409, "default_source_failed", "无法设为默认源：直播源必须处于启用状态");
  }
  const dto = await getAdminSource(env, source.id);
  if (!dto) throw new HttpError(404, "source_not_found", "直播源不存在");
  return {
    source: dto,
    metadataChanged,
    changedFields,
    defaultChanged: previousDefaultId !== currentDefaultId,
    previousDefaultId,
    currentDefaultId,
  };
}

/** Record a refresh failure without storing upstream error details or URLs. */
export async function markSourceRefreshError(
  env: Env,
  sourceId: string,
  safeMessage: string,
): Promise<void> {
  const message = redactSourceError(safeMessage) || "刷新失败，请稍后重试";
  await env.DB.prepare(
    `UPDATE sources SET last_status = 'error', last_error = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(message, Date.now(), sourceId)
    .run();
}
