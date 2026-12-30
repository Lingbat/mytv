import type { AuthContext } from "../types";
import { sha256Hex } from "./crypto";
import {
  PILOT_PROVIDER_ID,
  PILOT_PROVIDER_REVISION,
  PILOT_SCOPE,
  getPilotEntry,
  isPilotChannelEnabled,
  parsePilotChannels,
  type PilotCatalogEntry,
  type PilotChannel,
} from "./pilot-catalog";
import {
  parsePilotRealLiveItemId,
  resolvePilotRealLiveEntry,
  type PilotRealLiveFailure,
  type PilotRealLiveItemId,
} from "./pilot-real-live";
import {
  PlaybackV2Error,
  validateCreatePlanV2,
  validatePlaybackPlanV2,
  type CreatePlanV2,
  type LeaseV2,
  type PlaybackPlanV2,
  type UnsupportedAction,
  type UnsupportedReason,
} from "./playback-v2";

export { PILOT_PROVIDER_ID, PILOT_PROVIDER_REVISION, PILOT_SCOPE } from "./pilot-catalog";
export const PILOT_LEASE_TTL_MS = 120_000;
export const PILOT_RENEW_AFTER_MS = 60_000;
export const PILOT_REPLAY_WINDOW_MS = 120_000;
export const PILOT_REPLAY_CACHE_MAX_ENTRIES = 256;

const PILOT_SESSION_INVALID = "pilot_session_invalid";

export interface PilotLeasePolicy {
  readonly enabledChannels?: readonly string[];
  readonly maxConcurrent?: 1 | 2;
  readonly realLive?: string;
}

interface ResolvedPilotLeasePolicy {
  readonly enabledChannels: readonly PilotChannel[];
  readonly maxConcurrent: 1 | 2;
  readonly realLiveRequested: boolean;
  readonly realLive: PilotRealLiveItemId | null;
}

function resolvePilotLeasePolicy(policy: PilotLeasePolicy = {}): ResolvedPilotLeasePolicy {
  return {
    enabledChannels: parsePilotChannels(policy.enabledChannels),
    maxConcurrent: policy.maxConcurrent === 2 ? 2 : 1,
    realLiveRequested: policy.realLive !== undefined,
    realLive: policy.realLive !== undefined ? parsePilotRealLiveItemId(policy.realLive) : null,
  };
}

export class PilotLeaseError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "PilotLeaseError";
    this.status = status;
    this.code = code;
  }
}

interface ActiveSessionRow {
  user_id: string;
  csrf_token: string;
  expires_at: number;
  disabled: number;
}

interface SessionIdentity {
  userId: string;
  sessionHash: string;
  csrfToken: string | null;
  expiresAt: number;
}

interface LeaseRequestRow {
  session_hash: string;
  request_id: string;
  user_id: string;
  request_fingerprint: string;
  lease_id: string | null;
  generation: number | null;
  plan_id: string;
  issued_at: number;
  replay_until: number;
  created_at: number;
}

interface StoredLeaseRow {
  user_id: string;
  id: string;
  session_hash: string;
  generation: number;
  provider_id: string;
  provider_revision: string;
  scope: string;
  item_id: string;
  engine: string;
  format: string;
  request_id: string;
  request_fingerprint: string;
  plan_id: string;
  issued_at: number;
  created_at: number;
  updated_at: number;
  expires_at: number;
  renew_after: number;
  replay_until: number;
}

interface LeaseBindingRow {
  provider_id: string;
  provider_revision: string;
  scope: string;
  item_id: string;
  engine: string;
  format: string;
}

interface ReplayCacheEntry {
  fingerprint: string;
  leaseId: string | null;
  generation: number | null;
  replayUntil: number;
  plan: PlaybackPlanV2;
}

interface LeaseRef {
  id: string;
  generation: number;
}

interface LeaseWriteInput {
  userId: string;
  sessionHash: string;
  fingerprint: string;
  request: CreatePlanV2;
  media: ResolvedPilotMedia;
  lease: LeaseV2;
  planId: string;
  issuedAt: number;
  replayUntil: number;
}

interface ResolvedPilotMedia extends PilotCatalogEntry {
  readonly source: "synthetic" | "real-live";
  readonly url?: string;
  readonly mediaOrigin?: string;
}

const replayCaches = new WeakMap<object, Map<string, ReplayCacheEntry>>();
const databaseQueues = new WeakMap<object, Promise<void>>();

function fail(status: number, code: string, message: string): never {
  throw new PilotLeaseError(status, code, message);
}

function isSessionInvalidWrite(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(PILOT_SESSION_INVALID);
}

function playbackStatus(code: string, fallback: number): number {
  switch (code) {
    case "unsupported_version":
    case "invalid_request":
    case "invalid_media":
    case "invalid_device":
    case "invalid_choice":
    case "invalid_lease":
    case "https_required":
    case "origin_not_allowed":
    case "provider_credentials_required":
      return 400;
    case "plan_expired":
    case "late_lease":
      return 409;
    case "invalid_context":
    case "provider_mismatch":
    case "invalid_plan":
    case "invalid_kind":
      return fallback >= 500 ? fallback : 500;
    default:
      return fallback;
  }
}

function mapPlaybackError(error: unknown, fallbackStatus = 400): never {
  if (error instanceof PilotLeaseError) throw error;
  if (error instanceof PlaybackV2Error) {
    throw new PilotLeaseError(
      playbackStatus(error.code, fallbackStatus),
      error.code,
      error.message,
    );
  }
  throw new PilotLeaseError(
    500,
    "internal_error",
    error instanceof Error ? error.message : "Pilot lease operation failed",
  );
}

function assertAuthShape(auth: AuthContext): { userId: string; sessionHash: string; csrfToken: string | null } {
  const userId = auth?.user?.id;
  const sessionHash = auth?.sessionHash;
  if (typeof userId !== "string" || !userId || typeof sessionHash !== "string" || !sessionHash) {
    fail(401, "auth_required", "请先登录");
  }
  const csrfToken = typeof auth.session?.csrf_token === "string" && auth.session.csrf_token
    ? auth.session.csrf_token
    : null;
  return { userId, sessionHash, csrfToken };
}

async function requireActiveSession(
  db: D1Database,
  auth: AuthContext,
  now: number,
): Promise<SessionIdentity> {
  const identity = assertAuthShape(auth);
  const row = await db.prepare(
    `SELECT s.user_id, s.csrf_token, s.expires_at, u.disabled
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
      LIMIT 1`,
  )
    .bind(identity.sessionHash)
    .first<ActiveSessionRow>();
  if (
    !row ||
    row.user_id !== identity.userId ||
    Number(row.disabled) !== 0 ||
    Number(row.expires_at) <= now ||
    (identity.csrfToken !== null && row.csrf_token !== identity.csrfToken)
  ) {
    fail(401, "auth_required", "请先登录");
  }
  return {
    ...identity,
    expiresAt: Number(row.expires_at),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function validateLeaseRef(value: unknown): LeaseRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(400, "invalid_lease", "租约标识无效");
  }
  const id = (value as Record<string, unknown>).id;
  const generation = (value as Record<string, unknown>).generation;
  if (
    typeof id !== "string" ||
    !id ||
    id.length > 128 ||
    !Number.isSafeInteger(generation) ||
    (generation as number) < 1
  ) {
    fail(400, "invalid_lease", "租约标识无效");
  }
  return { id, generation: generation as number };
}

function failRealLiveResolution(reason: PilotRealLiveFailure): never {
  switch (reason) {
    case "unknown_item":
      fail(404, "media_not_found", "未找到试点媒体");
    case "revision_mismatch":
    case "source_changed":
      fail(409, "source_changed", "预登记来源校验失败，拒绝使用");
    case "source_unavailable":
      fail(503, "strict_direct_unavailable", "预登记来源当前不可用");
  }
}

function assertPilotMediaHandle(request: CreatePlanV2): void {
  const media = request.media;
  if (media.providerId !== PILOT_PROVIDER_ID) {
    fail(404, "media_not_found", "未找到试点媒体");
  }
  if (media.providerRevision !== PILOT_PROVIDER_REVISION) {
    fail(409, "stale_revision", "来源修订已过期");
  }
  if (media.scope !== PILOT_SCOPE || media.streamId !== undefined) {
    fail(404, "media_not_found", "未找到试点媒体");
  }
}

async function resolveRealLivePilotMedia(
  request: CreatePlanV2,
  policy: ResolvedPilotLeasePolicy,
): Promise<ResolvedPilotMedia> {
  assertPilotMediaHandle(request);
  const media = request.media;
  if (!policy.realLive || media.itemId !== policy.realLive) {
    fail(404, "media_not_found", "未找到试点媒体");
  }
  const resolved = await resolvePilotRealLiveEntry(policy.realLive);
  if (!resolved.ok) failRealLiveResolution(resolved.reason);
  if (!isPilotChannelEnabled(resolved.entry, policy.enabledChannels)) {
    fail(403, "provider_disabled", "该频道未启用");
  }
  return resolved.entry;
}

function resolveSyntheticPilotMedia(
  request: CreatePlanV2,
  enabledChannels: readonly PilotChannel[],
): ResolvedPilotMedia {
  assertPilotMediaHandle(request);
  const media = request.media;
  const entry = getPilotEntry(media.itemId);
  if (!entry) {
    fail(404, "media_not_found", "未找到试点媒体");
  }
  if (!isPilotChannelEnabled(entry, enabledChannels)) {
    fail(403, "provider_disabled", "该频道未启用");
  }
  return { ...entry, source: "synthetic" };
}

function unsupportedReasonFor(
  request: CreatePlanV2,
  media: PilotCatalogEntry,
): UnsupportedReason | null {
  if (request.preferredKind === "official-player") return "official_player_required";
  if (request.preferredKind === "native-direct") return "native_client_required";
  if (request.preferredKind !== undefined && request.preferredKind !== "web-direct") {
    return "strict_direct_unavailable";
  }
  if (request.device.platform !== "web") return "strict_direct_unavailable";
  if (request.device.engine !== media.engine) return "strict_direct_unavailable";
  if (!request.device.formats.includes(media.format)) return "format_unsupported";
  if (!request.device.capabilities.includes("anonymous-cors")) return "cors_unavailable";
  return null;
}

function actionsFor(reason: UnsupportedReason): readonly UnsupportedAction[] {
  switch (reason) {
    case "native_client_required":
      return ["use_native_client"];
    case "official_player_required":
      return ["request_official_player"];
    case "codec_unsupported":
      return ["choose_another_stream", "use_native_client"];
    case "format_unsupported":
      return ["choose_another_stream", "use_native_client"];
    default:
      return ["choose_another_stream"];
  }
}

function unsupportedPlan(
  request: CreatePlanV2,
  issuedAt: number,
  planId: string,
  reason: UnsupportedReason,
): PlaybackPlanV2 {
  return {
    version: 2,
    mediaPolicy: "strict-direct",
    planId,
    requestId: request.requestId,
    providerRevision: PILOT_PROVIDER_REVISION,
    issuedAt,
    kind: "unsupported",
    reason,
    actions: actionsFor(reason),
  };
}

function cloneLease(lease: LeaseV2): LeaseV2 {
  return {
    id: lease.id,
    generation: lease.generation,
    expiresAt: lease.expiresAt,
    renewAfter: lease.renewAfter,
  };
}

function sameLease(left: LeaseV2, right: LeaseV2): boolean {
  return (
    left.id === right.id &&
    left.generation === right.generation &&
    left.expiresAt === right.expiresAt &&
    left.renewAfter === right.renewAfter
  );
}

function clonePlan(plan: PlaybackPlanV2): PlaybackPlanV2 {
  return JSON.parse(JSON.stringify(plan)) as PlaybackPlanV2;
}

function normalizeBuiltPlan(
  built: PlaybackPlanV2,
  request: CreatePlanV2,
  media: ResolvedPilotMedia,
  prospectiveLease: LeaseV2,
  issuedAt: number,
  planId: string,
): { plan: PlaybackPlanV2; usesLease: boolean } {
  let plan: PlaybackPlanV2;
  try {
    plan = validatePlaybackPlanV2(built, { now: issuedAt });
  } catch (error) {
    return mapPlaybackError(error, 502);
  }
  if (
    plan.planId !== planId ||
    plan.requestId !== request.requestId ||
    plan.providerRevision !== PILOT_PROVIDER_REVISION ||
    plan.issuedAt !== issuedAt
  ) {
    fail(502, "invalid_plan", "服务端生成的播放计划与请求不匹配");
  }
  if (plan.kind === "unsupported" || plan.kind === "official-player") {
    return { plan, usesLease: false };
  }
  if (plan.kind !== "web-direct") {
    fail(502, "invalid_plan", "试点媒体只支持 Web 直连");
  }
  if (!sameLease(plan.lease, prospectiveLease)) {
    fail(502, "invalid_plan", "播放计划租约与签发租约不一致");
  }
  if (plan.target.engine !== media.engine || plan.target.format !== media.format) {
    fail(502, "invalid_plan", "播放计划引擎或格式与试点配置不一致");
  }
  if (media.source === "real-live") {
    if (
      !media.url ||
      !media.mediaOrigin ||
      plan.target.url !== media.url ||
      plan.target.mediaOrigins.length !== 1 ||
      plan.target.mediaOrigins[0] !== media.mediaOrigin
    ) {
      fail(502, "invalid_plan", "真实试点播放地址与预登记来源不一致");
    }
  } else {
    const targetPath = new URL(plan.target.url).pathname;
    if (targetPath !== media.path) {
      fail(502, "invalid_plan", "播放地址路径与试点配置不一致");
    }
  }
  return { plan, usesLease: true };
}

function cacheKey(sessionHash: string, requestId: string): string {
  return JSON.stringify([sessionHash, requestId]);
}

function cacheFor(db: D1Database, create: boolean): Map<string, ReplayCacheEntry> | null {
  let cache = replayCaches.get(db);
  if (!cache && create) {
    cache = new Map<string, ReplayCacheEntry>();
    replayCaches.set(db, cache);
  }
  return cache ?? null;
}

function pruneExpiredReplayCache(cache: Map<string, ReplayCacheEntry>, now: number): void {
  for (const [key, entry] of cache) {
    if (entry.replayUntil <= now) cache.delete(key);
  }
}

function touchCachedPlan(cache: Map<string, ReplayCacheEntry>, key: string, entry: ReplayCacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
}

function putCachedPlan(
  db: D1Database,
  sessionHash: string,
  requestId: string,
  entry: ReplayCacheEntry,
  now: number,
): void {
  const cache = cacheFor(db, true)!;
  pruneExpiredReplayCache(cache, now);
  touchCachedPlan(cache, cacheKey(sessionHash, requestId), entry);
  while (cache.size > PILOT_REPLAY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

function removeCachedLease(
  db: D1Database,
  sessionHash: string,
  leaseId: string,
  generation: number,
  now: number,
): void {
  const cache = cacheFor(db, false);
  if (!cache) return;
  pruneExpiredReplayCache(cache, now);
  const sessionPrefix = JSON.stringify([sessionHash]).slice(0, -1);
  for (const [key, entry] of cache) {
    if (
      entry.leaseId === leaseId &&
      entry.generation === generation &&
      key.startsWith(sessionPrefix)
    ) {
      cache.delete(key);
    }
  }
}

async function withDatabaseLock<T>(db: D1Database, work: () => Promise<T>): Promise<T> {
  const previous = databaseQueues.get(db) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  databaseQueues.set(db, tail);
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
  }
}

async function readRequest(
  db: D1Database,
  sessionHash: string,
  requestId: string,
): Promise<LeaseRequestRow | null> {
  return db.prepare(
    `SELECT session_hash, request_id, user_id, request_fingerprint,
            lease_id, generation, plan_id, issued_at, replay_until, created_at
       FROM pilot_lease_requests
      WHERE session_hash = ? AND request_id = ?
      LIMIT 1`,
  )
    .bind(sessionHash, requestId)
    .first<LeaseRequestRow>();
}

async function readLeaseForOwner(
  db: D1Database,
  userId: string,
  leaseId: string,
): Promise<StoredLeaseRow | null> {
  return db.prepare(
    `SELECT user_id, id, session_hash, generation, provider_id, provider_revision, scope,
            item_id, engine, format,
            request_id, request_fingerprint, plan_id, issued_at, created_at,
            updated_at, expires_at, renew_after, replay_until
       FROM pilot_leases
      WHERE user_id = ? AND id = ?
      LIMIT 1`,
  )
    .bind(userId, leaseId)
    .first<StoredLeaseRow>();
}

async function readBoundLease(
  db: D1Database,
  userId: string,
  sessionHash: string,
  leaseId: string,
  generation: number,
): Promise<StoredLeaseRow | null> {
  return db.prepare(
    `SELECT user_id, id, session_hash, generation, provider_id, provider_revision, scope,
            item_id, engine, format,
            request_id, request_fingerprint, plan_id, issued_at, created_at,
            updated_at, expires_at, renew_after, replay_until
       FROM pilot_leases
      WHERE user_id = ? AND session_hash = ? AND id = ? AND generation = ?
      LIMIT 1`,
  )
    .bind(userId, sessionHash, leaseId, generation)
    .first<StoredLeaseRow>();
}

async function pruneLeasesForUser(db: D1Database, userId: string, now: number): Promise<void> {
  await db.prepare(
    `DELETE FROM pilot_leases
      WHERE user_id = ?
        AND (
          expires_at <= ?
          OR NOT EXISTS (
            SELECT 1
              FROM sessions s
              JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = pilot_leases.session_hash
               AND s.user_id = pilot_leases.user_id
               AND u.disabled = 0
               AND s.expires_at > ?
          )
        )`,
  )
    .bind(userId, now, now)
    .run();
}

async function replayPlan(
  db: D1Database,
  auth: AuthContext,
  identity: SessionIdentity,
  fingerprint: string,
  row: LeaseRequestRow,
  now: number,
): Promise<PlaybackPlanV2> {
  if (row.user_id !== identity.userId || row.session_hash !== identity.sessionHash) {
    fail(403, "lease_invalid", "租约已失效，请重新获取播放计划");
  }
  if (row.request_fingerprint !== fingerprint) {
    fail(409, "request_conflict", "同一请求标识对应了不同输入");
  }
  const key = cacheKey(identity.sessionHash, row.request_id);
  const cache = cacheFor(db, false);
  if (cache) pruneExpiredReplayCache(cache, now);
  if (now >= Number(row.replay_until)) {
    cache?.delete(key);
    fail(409, "request_replay_unavailable", "原请求结果已不可重放，请使用新的请求标识");
  }
  if (row.lease_id !== null && row.generation !== null) {
    const current = await readBoundLease(
      db,
      identity.userId,
      identity.sessionHash,
      row.lease_id,
      Number(row.generation),
    );
    if (!current || Number(current.expires_at) <= now) {
      cache?.delete(key);
      fail(409, "request_replay_unavailable", "原请求结果已不可重放，请使用新的请求标识");
    }
  }
  const cached = cache?.get(key);
  if (
    !cached ||
    cached.fingerprint !== fingerprint ||
    cached.replayUntil <= now ||
    cached.plan.planId !== row.plan_id ||
    cached.plan.requestId !== row.request_id ||
    cached.plan.issuedAt !== Number(row.issued_at) ||
    cached.leaseId !== row.lease_id ||
    cached.generation !== row.generation
  ) {
    cache?.delete(key);
    fail(409, "request_replay_unavailable", "原请求结果仅在短期重放窗口内保留");
  }
  if (cache) touchCachedPlan(cache, key, cached);
  return clonePlan(cached.plan);
}

async function finishNonLeasePlan(
  db: D1Database,
  identity: SessionIdentity,
  fingerprint: string,
  requestId: string,
  plan: PlaybackPlanV2,
  issuedAt: number,
  replayUntil: number,
): Promise<PlaybackPlanV2> {
  try {
    const written = await db.prepare(
      `INSERT INTO pilot_lease_requests
         (session_hash, request_id, user_id, request_fingerprint, lease_id, generation,
          plan_id, issued_at, replay_until, created_at)
       SELECT ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1
            FROM sessions s
            JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = ?
             AND s.user_id = ?
             AND u.disabled = 0
             AND s.expires_at > ?
        )`,
    )
      .bind(
        identity.sessionHash,
        requestId,
        identity.userId,
        fingerprint,
        plan.planId,
        issuedAt,
        replayUntil,
        issuedAt,
        identity.sessionHash,
        identity.userId,
        issuedAt,
      )
      .run();
    if (Number(written.meta?.changes ?? 0) === 0) {
      fail(401, "auth_required", "请先登录");
    }
  } catch (error) {
    if (error instanceof PilotLeaseError) throw error;
    if (isSessionInvalidWrite(error)) {
      fail(401, "auth_required", "请先登录");
    }
    const raced = await readRequest(db, identity.sessionHash, requestId);
    if (raced) {
      const auth = {
        user: { id: identity.userId },
        session: { csrf_token: identity.csrfToken ?? "" },
        sessionHash: identity.sessionHash,
      } as AuthContext;
      return replayPlan(db, auth, identity, fingerprint, raced, issuedAt);
    }
    return mapPlaybackError(error, 500);
  }
  putCachedPlan(
    db,
    identity.sessionHash,
    requestId,
    {
      fingerprint,
      leaseId: null,
      generation: null,
      replayUntil,
      plan,
    },
    issuedAt,
  );
  return clonePlan(plan);
}

async function writeNewLease(
  db: D1Database,
  input: LeaseWriteInput,
  maxConcurrent: 1 | 2,
): Promise<StoredLeaseRow | null> {
  return db.prepare(
    `INSERT INTO pilot_leases (
       user_id, id, session_hash, generation, provider_id, provider_revision, scope,
       item_id, engine, format, request_id, request_fingerprint, plan_id, issued_at,
       created_at, updated_at, expires_at, renew_after, replay_until
     )
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (
        SELECT COUNT(*)
          FROM pilot_leases
         WHERE user_id = ? AND expires_at > ?
      ) < ?
     RETURNING user_id, id, session_hash, generation, provider_id, provider_revision, scope,
               item_id, engine, format,
               request_id, request_fingerprint, plan_id, issued_at, created_at,
               updated_at, expires_at, renew_after, replay_until`,
  )
    .bind(
      input.userId,
      input.lease.id,
      input.sessionHash,
      input.lease.generation,
      PILOT_PROVIDER_ID,
      PILOT_PROVIDER_REVISION,
      PILOT_SCOPE,
      input.media.itemId,
      input.media.engine,
      input.media.format,
      input.request.requestId,
      input.fingerprint,
      input.planId,
      input.issuedAt,
      input.issuedAt,
      input.issuedAt,
      input.lease.expiresAt,
      input.lease.renewAfter,
      input.replayUntil,
      input.userId,
      input.issuedAt,
      maxConcurrent,
    )
    .first<StoredLeaseRow>();
}

async function replaceLease(
  db: D1Database,
  input: LeaseWriteInput,
  expected: LeaseRef,
): Promise<StoredLeaseRow | null> {
  const realSourceGuard = input.media.source === "real-live"
    ? `
        AND provider_id = ?
        AND provider_revision = ?
        AND scope = ?
        AND item_id = ?
        AND engine = ?
        AND format = ?`
    : "";
  const realSourceValues = input.media.source === "real-live"
    ? [
        PILOT_PROVIDER_ID,
        PILOT_PROVIDER_REVISION,
        PILOT_SCOPE,
        input.media.itemId,
        input.media.engine,
        input.media.format,
      ]
    : [];
  return db.prepare(
    `UPDATE pilot_leases
        SET generation = ?,
            provider_id = ?,
            provider_revision = ?,
            scope = ?,
            item_id = ?,
            engine = ?,
            format = ?,
            request_id = ?,
            request_fingerprint = ?,
            plan_id = ?,
            issued_at = ?,
            updated_at = ?,
            expires_at = ?,
            renew_after = ?,
            replay_until = ?
      WHERE user_id = ?
        AND session_hash = ?
        AND id = ?
        AND generation = ?
        AND expires_at > ?${realSourceGuard}
      RETURNING user_id, id, session_hash, generation, provider_id, provider_revision, scope,
                item_id, engine, format,
                request_id, request_fingerprint, plan_id, issued_at, created_at,
                updated_at, expires_at, renew_after, replay_until`,
  )
    .bind(
      input.lease.generation,
      PILOT_PROVIDER_ID,
      PILOT_PROVIDER_REVISION,
      PILOT_SCOPE,
      input.media.itemId,
      input.media.engine,
      input.media.format,
      input.request.requestId,
      input.fingerprint,
      input.planId,
      input.issuedAt,
      input.issuedAt,
      input.lease.expiresAt,
      input.lease.renewAfter,
      input.replayUntil,
      input.userId,
      input.sessionHash,
      expected.id,
      expected.generation,
      input.issuedAt,
      ...realSourceValues,
    )
    .first<StoredLeaseRow>();
}

async function recoverLeaseWriteError(
  db: D1Database,
  identity: SessionIdentity,
  fingerprint: string,
  requestId: string,
  now: number,
  error: unknown,
): Promise<PlaybackPlanV2> {
  if (isSessionInvalidWrite(error)) {
    fail(401, "auth_required", "请先登录");
  }
  const raced = await readRequest(db, identity.sessionHash, requestId);
  if (raced) {
    const auth = {
      user: { id: identity.userId },
      session: { csrf_token: identity.csrfToken ?? "" },
      sessionHash: identity.sessionHash,
    } as AuthContext;
    return replayPlan(db, auth, identity, fingerprint, raced, now);
  }
  return mapPlaybackError(error, 500);
}

export async function issue(
  db: D1Database,
  auth: AuthContext,
  body: CreatePlanV2,
  build: (lease: LeaseV2, issuedAt: number, planId: string) => PlaybackPlanV2,
  policy: PilotLeasePolicy = {},
): Promise<PlaybackPlanV2> {
  const resolvedPolicy = resolvePilotLeasePolicy(policy);
  const { maxConcurrent, realLiveRequested, realLive } = resolvedPolicy;
  return withDatabaseLock(db, async () => {
    const issuedAt = Date.now();
    const session = await requireActiveSession(db, auth, issuedAt);

    let request: CreatePlanV2;
    try {
      request = validateCreatePlanV2(body);
    } catch (error) {
      return mapPlaybackError(error, 400);
    }
    const media = realLiveRequested
      ? await resolveRealLivePilotMedia(request, resolvedPolicy)
      : resolveSyntheticPilotMedia(request, resolvedPolicy.enabledChannels);
    const fingerprint = await sha256Hex(canonicalJson(request));

    const existing = await readRequest(db, session.sessionHash, request.requestId);
    if (existing) {
      return replayPlan(db, auth, session, fingerprint, existing, issuedAt);
    }

    const replayUntil = issuedAt + PILOT_REPLAY_WINDOW_MS;
    const unsupported = unsupportedReasonFor(request, media);
    if (unsupported) {
      const plan = unsupportedPlan(request, issuedAt, crypto.randomUUID(), unsupported);
      return finishNonLeasePlan(
        db,
        session,
        fingerprint,
        request.requestId,
        plan,
        issuedAt,
        replayUntil,
      );
    }

    const expiresAt = Math.min(issuedAt + PILOT_LEASE_TTL_MS, session.expiresAt);
    const renewAfter = Math.min(issuedAt + PILOT_RENEW_AFTER_MS, expiresAt - 1);
    const prospectiveLease: LeaseV2 = {
      id: request.replaces?.id ?? crypto.randomUUID(),
      generation: request.replaces ? request.replaces.generation + 1 : 1,
      expiresAt,
      renewAfter,
    };
    const planId = crypto.randomUUID();

    let built: PlaybackPlanV2;
    try {
      built = build(cloneLease(prospectiveLease), issuedAt, planId);
    } catch (error) {
      return mapPlaybackError(error, 502);
    }
    const { plan, usesLease } = normalizeBuiltPlan(
      built,
      request,
      media,
      prospectiveLease,
      issuedAt,
      planId,
    );
    if (!usesLease) {
      return finishNonLeasePlan(
        db,
        session,
        fingerprint,
        request.requestId,
        plan,
        issuedAt,
        replayUntil,
      );
    }

    const writeInput: LeaseWriteInput = {
      userId: session.userId,
      sessionHash: session.sessionHash,
      fingerprint,
      request,
      media,
      lease: prospectiveLease,
      planId,
      issuedAt,
      replayUntil,
    };

    let stored: StoredLeaseRow | null;
    if (request.replaces) {
      try {
        stored = await replaceLease(db, writeInput, request.replaces);
      } catch (error) {
        return recoverLeaseWriteError(
          db,
          session,
          fingerprint,
          request.requestId,
          issuedAt,
          error,
        );
      }
      if (!stored) {
        const raced = await readRequest(db, session.sessionHash, request.requestId);
        if (raced) {
          return replayPlan(db, auth, session, fingerprint, raced, issuedAt);
        }
        const current = await readLeaseForOwner(db, session.userId, request.replaces.id);
        if (current && current.session_hash !== session.sessionHash) {
          fail(403, "lease_invalid", "不能替换其他认证会话的租约");
        }
        if (
          current &&
          realLiveRequested &&
          (!realLive ||
            current.provider_id !== PILOT_PROVIDER_ID ||
            current.provider_revision !== PILOT_PROVIDER_REVISION ||
            current.scope !== PILOT_SCOPE ||
            current.item_id !== realLive ||
            current.engine !== media.engine ||
            current.format !== media.format)
        ) {
          fail(403, "lease_invalid", "不能替换其他来源或合成租约");
        }
        fail(409, "lease_conflict", "租约代次已变化，请刷新当前播放状态");
      }
    } else {
      await pruneLeasesForUser(db, session.userId, issuedAt);
      try {
        stored = await writeNewLease(db, writeInput, maxConcurrent);
      } catch (error) {
        return recoverLeaseWriteError(
          db,
          session,
          fingerprint,
          request.requestId,
          issuedAt,
          error,
        );
      }
      if (!stored) {
        const raced = await readRequest(db, session.sessionHash, request.requestId);
        if (raced) {
          return replayPlan(db, auth, session, fingerprint, raced, issuedAt);
        }
        fail(
          429,
          "concurrency_limit",
          maxConcurrent === 1
            ? "同一账号同时只能持有一个试点播放租约"
            : "同一账号同时最多持有两个试点播放租约",
        );
      }
    }

    if (
      stored.user_id !== session.userId ||
      stored.id !== prospectiveLease.id ||
      stored.session_hash !== session.sessionHash ||
      Number(stored.generation) !== prospectiveLease.generation ||
      stored.provider_id !== PILOT_PROVIDER_ID ||
      stored.provider_revision !== PILOT_PROVIDER_REVISION ||
      stored.scope !== PILOT_SCOPE ||
      stored.item_id !== media.itemId ||
      stored.engine !== media.engine ||
      stored.format !== media.format ||
      Number(stored.expires_at) !== prospectiveLease.expiresAt ||
      Number(stored.renew_after) !== prospectiveLease.renewAfter
    ) {
      fail(500, "internal_error", "租约写入结果不一致");
    }

    putCachedPlan(
      db,
      session.sessionHash,
      request.requestId,
      {
        fingerprint,
        leaseId: prospectiveLease.id,
        generation: prospectiveLease.generation,
        replayUntil,
        plan,
      },
      issuedAt,
    );
    return clonePlan(plan);
  });
}

export async function renew(
  db: D1Database,
  auth: AuthContext,
  ref: { id: string; generation: number },
  policy: PilotLeasePolicy = {},
): Promise<LeaseV2> {
  const { enabledChannels, realLiveRequested, realLive } = resolvePilotLeasePolicy(policy);
  return withDatabaseLock(db, async () => {
    const now = Date.now();
    const session = await requireActiveSession(db, auth, now);
    const leaseRef = validateLeaseRef(ref);
    const binding = await db.prepare(
      `SELECT provider_id, provider_revision, scope, item_id, engine, format
         FROM pilot_leases
        WHERE user_id = ?
          AND session_hash = ?
          AND id = ?
          AND generation = ?
          AND expires_at > ?
        LIMIT 1`,
    )
      .bind(session.userId, session.sessionHash, leaseRef.id, leaseRef.generation, now)
      .first<LeaseBindingRow>();

    if (!binding) {
      const current = await readLeaseForOwner(db, session.userId, leaseRef.id);
      if (current && current.session_hash !== session.sessionHash) {
        fail(403, "lease_invalid", "租约已失效，请重新获取播放计划");
      }
      if (current && Number(current.generation) > leaseRef.generation) {
        fail(409, "lease_conflict", "租约代次已更新，不能续租旧代次");
      }
      fail(403, "lease_invalid", "租约已过期或失效，请重新获取播放计划");
    }

    if (realLiveRequested) {
      if (
        !realLive ||
        binding.provider_id !== PILOT_PROVIDER_ID ||
        binding.provider_revision !== PILOT_PROVIDER_REVISION ||
        binding.scope !== PILOT_SCOPE ||
        binding.item_id !== realLive ||
        binding.engine !== "mse" ||
        binding.format !== "hls"
      ) {
        fail(403, "lease_invalid", "租约来源与当前真实直播试点不匹配");
      }
      const resolved = await resolvePilotRealLiveEntry(realLive);
      if (!resolved.ok) failRealLiveResolution(resolved.reason);
      if (
        resolved.entry.itemId !== binding.item_id ||
        resolved.entry.engine !== binding.engine ||
        resolved.entry.format !== binding.format
      ) {
        fail(403, "lease_invalid", "租约条目绑定无效，请重新获取播放计划");
      }
      if (!isPilotChannelEnabled(resolved.entry, enabledChannels)) {
        fail(403, "provider_disabled", "该频道未启用");
      }
    } else {
      const entry = getPilotEntry(binding.item_id);
      if (
        binding.provider_id !== PILOT_PROVIDER_ID ||
        binding.provider_revision !== PILOT_PROVIDER_REVISION ||
        binding.scope !== PILOT_SCOPE ||
        !entry ||
        binding.engine !== entry.engine ||
        binding.format !== entry.format
      ) {
        fail(403, "lease_invalid", "租约条目绑定无效，请重新获取播放计划");
      }
      if (!isPilotChannelEnabled(entry, enabledChannels)) {
        fail(403, "provider_disabled", "该频道未启用");
      }
    }

    const expiresAt = Math.min(now + PILOT_LEASE_TTL_MS, session.expiresAt);
    const renewAfter = Math.min(now + PILOT_RENEW_AFTER_MS, expiresAt - 1);
    let row: { id: string; generation: number; expires_at: number; renew_after: number } | null;
    try {
      row = await db.prepare(
        `UPDATE pilot_leases
            SET expires_at = ?,
                renew_after = ?,
                updated_at = ?
          WHERE user_id = ?
            AND session_hash = ?
            AND id = ?
            AND generation = ?
            AND expires_at > ?
            AND provider_id = ?
            AND provider_revision = ?
            AND scope = ?
            AND item_id = ?
            AND engine = ?
            AND format = ?
          RETURNING id, generation, expires_at, renew_after`,
      )
        .bind(
          expiresAt,
          renewAfter,
          now,
          session.userId,
          session.sessionHash,
          leaseRef.id,
          leaseRef.generation,
          now,
          binding.provider_id,
          binding.provider_revision,
          binding.scope,
          binding.item_id,
          binding.engine,
          binding.format,
        )
        .first<{ id: string; generation: number; expires_at: number; renew_after: number }>();
    } catch (error) {
      if (isSessionInvalidWrite(error)) {
        fail(401, "auth_required", "请先登录");
      }
      return mapPlaybackError(error, 500);
    }
    if (row) {
      return {
        id: row.id,
        generation: Number(row.generation),
        expiresAt: Number(row.expires_at),
        renewAfter: Number(row.renew_after),
      };
    }

    const current = await readLeaseForOwner(db, session.userId, leaseRef.id);
    if (current && current.session_hash !== session.sessionHash) {
      fail(403, "lease_invalid", "租约已失效，请重新获取播放计划");
    }
    if (current && Number(current.generation) > leaseRef.generation) {
      fail(409, "lease_conflict", "租约代次已更新，不能续租旧代次");
    }
    fail(403, "lease_invalid", "租约已过期或失效，请重新获取播放计划");
  });
}

export async function stop(
  db: D1Database,
  auth: AuthContext,
  ref: { id: string; generation: number },
): Promise<void> {
  return withDatabaseLock(db, async () => {
    const identity = assertAuthShape(auth);
    const leaseRef = validateLeaseRef(ref);
    const now = Date.now();
    const result = await db.prepare(
      `DELETE FROM pilot_leases
        WHERE user_id = ?
          AND session_hash = ?
          AND id = ?
          AND generation = ?`,
    )
      .bind(identity.userId, identity.sessionHash, leaseRef.id, leaseRef.generation)
      .run();
    if (Number(result.meta?.changes ?? 0) > 0) {
      removeCachedLease(db, identity.sessionHash, leaseRef.id, leaseRef.generation, now);
    }
  });
}
