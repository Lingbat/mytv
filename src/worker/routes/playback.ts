import { auditStatement } from "../lib/audit";
import { extraLiveLines } from "../lib/extra-live";
import {vodRow} from "./vod";
import { resolveRadioPlayback } from "../lib/radio-store";
import { resolveMusicPlayback } from "../lib/music-store";
import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { getSettings } from "../lib/settings";
import {
  assertDailyBudget,
  getDailyUsage,
  LEASE_IDLE_TTL_MS,
} from "../lib/playback-limits";
import { sanitizeUpstreamHeaders } from "../lib/upstream";
import {
  assertPlaybackConfigured,
  createPlaybackToken,
  TOP_TOKEN_TTL_MS,
  type PlaybackResource,
  type PlaybackResourceKind,
} from "../lib/token";

/**
 * Playback routes:
 *   POST /api/play       issue a lease-backed top-level `/p/<token>` URL
 *   POST /api/play/renew renew a live lease without issuing a new media URL
 *   POST /api/play/stop  release one of the current user's leases (idempotent)
 *
 * Unknown paths return null; wrong methods on an owned path throw 405.
 */

interface PlayBody {
  channelId?: unknown;
  lineIndex?: unknown;
  leaseId?: unknown;
  private?: unknown;
  audioType?: unknown;
  itemId?: unknown;
  streamId?: unknown;
}

interface StopBody {
  leaseId?: unknown;
}

interface ChannelLookupRow {
  name: string;
  id: string;
  version_id: string;
  channel_index: number;
  lines_json: string;
  source_type: string;
  source_enabled: number;
  active_version_id: string | null;
}

interface ResolvedLine {
  url: string;
  headers: Record<string, string>;
  kind: PlaybackResourceKind;
}

export const PLAY_BODY_LIMIT = 16_384;
export const PLAYBACK_MAX_LEASE_ID_LENGTH = 128;
const MAX_CHANNEL_ID_LENGTH = 256;
const MAX_LINE_URL_LENGTH = 8192;

export interface ClaimPlaybackLeaseInput {
  userId: string;
  sessionHash: string;
  versionId: string;
  channelIndex: number;
  lineIndex: number;
  suppliedLeaseId: string | null;
  sessionExpiresAt: number;
  maxConcurrent: number;
  now: number;
}

/**
 * Reuse a live lease owned by this user + session when supplied, otherwise
 * atomically enforce the concurrency limit and insert one. Shared by ordinary
 * playback and the HPP controlled player without weakening either path.
 */
export async function claimPlaybackLease(
  env: Env,
  input: ClaimPlaybackLeaseInput,
): Promise<string> {
  const leaseExpiresAt = Math.min(input.now + LEASE_IDLE_TTL_MS, input.sessionExpiresAt);
  if (input.suppliedLeaseId) {
    const reused = await env.DB.prepare(
      `UPDATE playback_leases
       SET version_id = ?, channel_index = ?, line_index = ?,
           last_seen_at = ?, expires_at = ?
       WHERE id = ? AND user_id = ? AND session_hash = ? AND expires_at > ?`,
    )
      .bind(
        input.versionId,
        input.channelIndex,
        input.lineIndex,
        input.now,
        leaseExpiresAt,
        input.suppliedLeaseId,
        input.userId,
        input.sessionHash,
        input.now,
      )
      .run();
    if ((reused.meta.changes ?? 0) > 0) return input.suppliedLeaseId;
  }

  const candidate = crypto.randomUUID();
  // Conditional INSERT: count active leases and insert in one atomic statement
  // so concurrent play calls cannot both exceed maxConcurrent.
  const inserted = await env.DB.prepare(
    `INSERT INTO playback_leases
       (id, user_id, session_hash, version_id, channel_index, line_index,
        created_at, last_seen_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM playback_leases WHERE user_id = ? AND expires_at > ?) < ?`,
  )
    .bind(
      candidate,
      input.userId,
      input.sessionHash,
      input.versionId,
      input.channelIndex,
      input.lineIndex,
      input.now,
      input.now,
      leaseExpiresAt,
      input.userId,
      input.now,
      input.maxConcurrent,
    )
    .run();
  if ((inserted.meta.changes ?? 0) > 0) return candidate;
  throw new HttpError(
    429,
    "concurrency_limit",
    `同时播放数已达上限（${input.maxConcurrent} 路），请关闭其他正在播放的页面后重试`,
  );
}

/** Parse and validate one line from the server-side lines_json column. */
function resolveLine(raw: unknown): ResolvedLine | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const line = raw as Record<string, unknown>;
  if (typeof line.url !== "string" || line.url.length > MAX_LINE_URL_LENGTH) return null;
  const urlText = line.url.trim();
  if (!urlText) return null;
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const kind: PlaybackResourceKind =
    line.kind === "hls" || line.kind === "progressive" ? line.kind : "unknown";
  return {
    url: url.toString(),
    headers: sanitizeUpstreamHeaders(line.headers),
    kind,
  };
}

async function handlePlay(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  await requireCsrf(request, auth);
  // Fail with 503 before creating a lease if the Worker secrets are missing.
  assertPlaybackConfigured(env);

  const body = await readJson<PlayBody>(request, PLAY_BODY_LIMIT);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_request", "请求内容格式不正确");
  }
  const {
    channelId,
    lineIndex: rawLineIndex,
    leaseId: rawLeaseId,
    private: rawPrivate,
    audioType,
    itemId,
    streamId,
  } = body;
  const isAudio = audioType !== undefined;
  if (!isAudio && (
    typeof channelId !== "string" ||
    !channelId ||
    channelId.length > MAX_CHANNEL_ID_LENGTH
  )) {
    throw new HttpError(400, "invalid_channel", "缺少有效的频道标识");
  }
  if (rawPrivate !== undefined && typeof rawPrivate !== "boolean") {
    throw new HttpError(400, "invalid_private", "private 必须为布尔值");
  }
  const privateMode = rawPrivate === true;
  if (privateMode && (isAudio || typeof channelId !== "string" || !channelId.startsWith("vod:"))) {
    throw new HttpError(400, "invalid_private_channel", "只有点播片源可以使用隐私专区");
  }
  const lineIndex = rawLineIndex === undefined || rawLineIndex === null ? 0 : rawLineIndex;
  if (typeof lineIndex !== "number" || !Number.isInteger(lineIndex) || lineIndex < 0) {
    throw new HttpError(400, "invalid_line_index", "线路序号无效");
  }
  let suppliedLeaseId: string | null = null;
  if (rawLeaseId !== undefined && rawLeaseId !== null) {
    if (
      typeof rawLeaseId !== "string" ||
      !rawLeaseId ||
      rawLeaseId.length > PLAYBACK_MAX_LEASE_ID_LENGTH
    ) {
      throw new HttpError(400, "invalid_lease", "播放会话标识无效");
    }
    suppliedLeaseId = rawLeaseId;
  }

  /* --------------------------- 统一音频开播 --------------------------- */
  if (isAudio) {
    if (channelId !== undefined) {
      throw new HttpError(400, "invalid_play_request", "频道与音频标识不能同时提交");
    }
    if (audioType !== "radio" && audioType !== "music") {
      throw new HttpError(400, "unsupported_audio_type", "暂不支持该音频类型");
    }
    if (
      typeof itemId !== "string" || !itemId || itemId.length > MAX_CHANNEL_ID_LENGTH ||
      typeof streamId !== "string" || !streamId || streamId.length > MAX_CHANNEL_ID_LENGTH
    ) {
      throw new HttpError(400, "invalid_audio_item", "缺少有效的电台或线路标识");
    }

    const now = Date.now();
    if (audioType === "music") {
      const [settings, usage] = await Promise.all([
        getSettings(env),
        getDailyUsage(env, auth.user.id, now),
      ]);
      if (!settings.proxyEnabled) {
        throw new HttpError(403, "proxy_disabled", "代理播放已被管理员关闭");
      }
      assertDailyBudget(usage, settings);
      const lookup = await resolveMusicPlayback(env, itemId, streamId, auth.user.id);

      const leaseId = await claimPlaybackLease(env, {
        userId: auth.user.id,
        sessionHash: auth.sessionHash,
        versionId: lookup.versionId,
        channelIndex: lookup.channelIndex,
        lineIndex: lookup.lineIndex,
        suppliedLeaseId,
        sessionExpiresAt: auth.session.expires_at,
        maxConcurrent: settings.maxConcurrent,
        now,
      });
      const signed = await createPlaybackToken(env, {
        userId: auth.user.id,
        sessionHash: auth.sessionHash,
        leaseId,
        versionId: lookup.versionId,
        channelIndex: lookup.channelIndex,
        lineIndex: lookup.lineIndex,
        sessionExpiresAt: auth.session.expires_at,
        ttlMs: TOP_TOKEN_TTL_MS,
        kind: "top",
        resource: lookup.resource,
        now,
      });
      return json({
        leaseId,
        streamId: lookup.streamId,
        lineCount: lookup.lineCount,
        kind: lookup.resource.kind,
        ...(lookup.mime ? { mime: lookup.mime } : {}),
        ...(lookup.codec ? { codec: lookup.codec } : {}),
        url: `/p/${signed.token}`,
        expiresAt: signed.expiresAt,
        leaseExpiresAt: Math.min(now + LEASE_IDLE_TTL_MS, auth.session.expires_at),
      });
    }

    const [settings, usage, lookup] = await Promise.all([
      getSettings(env),
      getDailyUsage(env, auth.user.id, now),
      resolveRadioPlayback(env, itemId, streamId),
    ]);
    if (!settings.proxyEnabled) {
      throw new HttpError(403, "proxy_disabled", "代理播放已被管理员关闭");
    }
    assertDailyBudget(usage, settings);

    const leaseId = await claimPlaybackLease(env, {
      userId: auth.user.id,
      sessionHash: auth.sessionHash,
      versionId: lookup.versionId,
      channelIndex: lookup.channelIndex,
      lineIndex: lookup.lineIndex,
      suppliedLeaseId,
      sessionExpiresAt: auth.session.expires_at,
      maxConcurrent: settings.maxConcurrent,
      now,
    });
    const signed = await createPlaybackToken(env, {
      userId: auth.user.id,
      sessionHash: auth.sessionHash,
      leaseId,
      versionId: lookup.versionId,
      channelIndex: lookup.channelIndex,
      lineIndex: lookup.lineIndex,
      sessionExpiresAt: auth.session.expires_at,
      ttlMs: TOP_TOKEN_TTL_MS,
      kind: "top",
      resource: lookup.resource,
      now,
    });
    return json({
      leaseId,
      lineIndex: lookup.lineIndex,
      lineCount: lookup.lineCount,
      streamId: lookup.streamId,
      kind: lookup.resource.kind,
      url: `/p/${signed.token}`,
      expiresAt: signed.expiresAt,
      // Lease idle TTL is shorter than the token TTL; clients schedule renewal
      // from this value so a long-running stream never loses its lease.
      leaseExpiresAt: Math.min(now + LEASE_IDLE_TTL_MS, auth.session.expires_at),
    });
  }

  // The channel id is the opaque source_channels.id; never trust a URL here.
  // Validate it is live, enabled, and belongs to the source's active version.
  const channelIdText = channelId as string;
  const vod=channelIdText.startsWith("vod:");
  // Verify the live PIN grant before resolving/fetching any private VOD source.
  // vodRow(..., privateMode) then enforces privateEnabled + adult/mixed, so a
  // general source can never obtain a grant-bound token.
  const grantId = privateMode ? await requirePrivateGrant(env, auth) : null;
  const [settings, usage, row] = await Promise.all([
    getSettings(env),
    getDailyUsage(env, auth.user.id, Date.now()),
    vod ? vodRow(channelIdText,env,privateMode) : env.DB.prepare(
    `SELECT
       sc.id, sc.name, sc.version_id, sc.channel_index, sc.lines_json,
       s.type AS source_type, s.enabled AS source_enabled, s.active_version_id
     FROM source_channels sc
     JOIN source_versions sv ON sv.id = sc.version_id
     JOIN sources s ON s.id = sv.source_id
     WHERE sc.id = ? LIMIT 1`,
  )
    .bind(channelIdText)
    .first<ChannelLookupRow>(),
  ]);

  if (!settings.proxyEnabled) {
    throw new HttpError(403, "proxy_disabled", "代理播放已被管理员关闭");
  }

  if (
    !row ||
    row.source_type !== (vod?"vod":"live") ||
    Number(row.source_enabled) !== 1 ||
    row.active_version_id !== row.version_id
  ) {
    throw new HttpError(404, "channel_not_found", "频道不存在或已下线");
  }

  let parsedLines: unknown;
  try {
    parsedLines = JSON.parse(row.lines_json);
  } catch {
    parsedLines = null;
  }
  if (!Array.isArray(parsedLines) || parsedLines.length === 0) {
    throw new HttpError(404, "line_not_found", "该频道暂无可播放线路");
  }
  if (!vod && "name" in row) {
    parsedLines.push(...extraLiveLines(row.version_id, row.name));
  }
  if (lineIndex >= parsedLines.length) {
    throw new HttpError(404, "line_not_found", "所选线路不存在，请切换其他线路");
  }
  const line = resolveLine(parsedLines[lineIndex]);
  if (!line) {
    throw new HttpError(404, "line_unavailable", "所选线路暂不可用，请切换其他线路");
  }

  const now = Date.now();
  // Signing checks the daily budgets read-only; proxy counts real requests.
  assertDailyBudget(usage, settings);

  const leaseId = await claimPlaybackLease(env, {
    userId: auth.user.id,
    sessionHash: auth.sessionHash,
    versionId: row.version_id,
    channelIndex: row.channel_index,
    lineIndex,
    suppliedLeaseId,
    sessionExpiresAt: auth.session.expires_at,
    maxConcurrent: settings.maxConcurrent,
    now,
  });

  const resource: PlaybackResource = {
    url: line.url,
    headers: line.headers,
    kind: line.kind,
  };
  const signed = await createPlaybackToken(env, {
    userId: auth.user.id,
    sessionHash: auth.sessionHash,
    leaseId,
    versionId: row.version_id,
    channelIndex: row.channel_index,
    lineIndex,
    sessionExpiresAt: auth.session.expires_at,
    ttlMs: vod ? 6*TOP_TOKEN_TTL_MS : TOP_TOKEN_TTL_MS,
    kind: "top",
    resource,
    ...(grantId ? { grantId } : {}),
    now,
  });

  return json({
    leaseId,
    lineIndex,
    lineCount: parsedLines.length,
    kind: line.kind,
    url: `/p/${signed.token}`,
    expiresAt: signed.expiresAt,
    leaseExpiresAt: Math.min(now + LEASE_IDLE_TTL_MS, auth.session.expires_at),
  });
}

async function handleRenew(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  await requireCsrf(request, auth);
  const body = await readJson<StopBody>(request, PLAY_BODY_LIMIT);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_request", "请求内容格式不正确");
  }
  const { leaseId } = body;
  if (
    typeof leaseId !== "string" ||
    !leaseId ||
    leaseId.length > PLAYBACK_MAX_LEASE_ID_LENGTH
  ) {
    throw new HttpError(400, "invalid_lease", "播放会话标识无效");
  }
  const now = Date.now();
  const expiresAt = Math.min(now + LEASE_IDLE_TTL_MS, auth.session.expires_at);
  const renewed = await env.DB.prepare(
    `UPDATE playback_leases SET last_seen_at = ?, expires_at = ?
     WHERE id = ? AND user_id = ? AND session_hash = ? AND expires_at > ?`,
  )
    .bind(now, expiresAt, leaseId, auth.user.id, auth.sessionHash, now)
    .run();
  if (Number(renewed.meta?.changes ?? 0) === 0) {
    throw new HttpError(403, "lease_invalid", "播放会话已失效，请重新获取播放地址");
  }
  return json({ leaseId, leaseExpiresAt: expiresAt });
}

async function handleStop(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  await requireCsrf(request, auth);
  const body = await readJson<StopBody>(request, PLAY_BODY_LIMIT);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid_request", "请求内容格式不正确");
  }
  const { leaseId } = body;
  if (
    typeof leaseId !== "string" ||
    !leaseId ||
    leaseId.length > PLAYBACK_MAX_LEASE_ID_LENGTH
  ) {
    throw new HttpError(400, "invalid_lease", "播放会话标识无效");
  }
  // Match renewal ownership. Unknown or other-session IDs are a no-op.
  await env.DB.prepare("DELETE FROM playback_leases WHERE id = ? AND user_id = ? AND session_hash = ?")
    .bind(leaseId, auth.user.id, auth.sessionHash)
    .run();
  return json({ ok: true });
}

export async function playbackRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  if (pathname === "/api/play/started") {
    requireMethod(request, ["POST"]);
    const auth = await requireAuth(request, env);
    await requireCsrf(request, auth);
    const body = await readJson<{ kind?: unknown }>(request, 128);
    const kind = body?.kind;
    if (typeof kind !== "string" || (kind !== "music" && !["live", "vod", "hpp", "hghub", "radio"].includes(kind)) || Object.keys(body).length !== 1) {
      throw new HttpError(400, "invalid_playback_event", "播放类型无效");
    }
    const action = "playback." + kind;
    // Only the authenticated account and a fixed event type are stored.
    await auditStatement(env, auth.user.id, action, "player", null, undefined, {
      sql: "NOT EXISTS (SELECT 1 FROM audit_log WHERE created_at >= ? AND actor_id = ? AND action = ?)",
      params: [Date.now() - 3000, auth.user.id, action],
    }).run();
    return json({ ok: true });
  }
  if (pathname === "/api/play/renew") {
    requireMethod(request, ["POST"]);
    return handleRenew(request, env);
  }
  if (pathname !== "/api/play" && pathname !== "/api/play/stop") return null;
  requireMethod(request, ["POST"]);
  if (pathname === "/api/play/stop") return handleStop(request, env);
  return handlePlay(request, env);
}
