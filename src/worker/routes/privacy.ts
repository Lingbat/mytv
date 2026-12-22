import type { Env } from "../env";
import type { AuthContext } from "../types";
import {
  assertSameOrigin,
  HttpError,
  json,
  readJson,
  requireMethod,
} from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";
import { verifyPassword } from "../lib/password";
import {
  isPlainObject,
  PASSWORD_MAX_LENGTH,
} from "../lib/auth-admin-validation";
import {
  ALLOWED_IDLE_MINUTES,
  DEFAULT_IDLE_MINUTES,
  PIN_LOCK_MS,
  PIN_MAX_FAILURES,
  PIN_WINDOW_MS,
  computePrivacyExpiry,
  createPrivacyGrantId,
  hashPin,
  isPrivacyIdleMinutes,
  isWeakPrivacyPin,
  isValidPrivacyGrantId,
  isValidPrivacyPin,
  normalizePrivacyIdleMinutes,
  requirePrivateGrant,
  revokeInvalidPrivacyGrant,
  revokePrivacyGrantForSession,
  verifyPin,
  type PrivacyIdleMinutes,
  type PrivacySnapshot,
} from "../lib/privacy";
import {
  PRIVATE_SPACE_BODY_LIMIT,
  PRIVATE_SPACE_META_PATH,
  PRIVATE_SPACE_PATH,
  clearPrivateSpace,
  isPrivateMetadataOptIn,
  readPrivateSpaceState,
  removePrivateSpaceRecord,
  savePrivateSpaceRecord,
  updatePrivateSpaceSettings,
  validatePrivateSpaceFilmQuery,
} from "../lib/private-space";
import { resolveTmdbCredentials } from "../lib/integrations";
import { TmdbUnavailableError, tmdbEnabled, tmdbLookupNoStore, type TmdbMeta } from "../lib/tmdb";
import { one } from "./vod";

export {
  PRIVATE_SPACE_META_PATH,
  PRIVATE_SPACE_PATH,
} from "../lib/private-space";

export {
  ALLOWED_IDLE_MINUTES,
  DEFAULT_IDLE_MINUTES,
  PIN_LOCK_MS,
  PIN_MAX_FAILURES,
  PIN_WINDOW_MS,
  PRIVACY_PIN_LENGTH,
} from "../lib/privacy";

/**
 * 站点级隐私接口（由主路由挂载到 /api/privacy）：
 *   GET  /api/privacy  当前会话状态（requireAuth）
 *   POST /api/privacy  setup | unlock | lock | touch（requireAuth + CSRF）
 *
 * 隐私独立空间接口（0.9.1.3，均要求登录会话与实时 requirePrivateGrant）：
 *   GET  /api/privacy/space       当前账号的独立空间设置与记录
 *   POST /api/privacy/space       收藏、可选同步记录、设置、删除与授权清理
 *   POST /api/privacy/space/meta  仅在账号显式开启后查询当前隐私影片的第三方资料
 *
 * 所有 /api/privacy 成功响应保持 { configured, unlocked, expiresAt, idleMinutes }。
 * expiresAt 为毫秒时间戳；未配置、已上锁或无有效 grant 时恒为 null。
 */

export const PRIVACY_PATH = "/api/privacy";
export const PRIVACY_BODY_LIMIT = 8_192;

type PrivacySettingsRow = {
  pin_hash: string;
  idle_minutes: number;
  pin_version: number;
};

type PrivacySnapshotRow = {
  idle_minutes: number;
  grant_id: string | null;
  expires_at: number | null;
};

type PrivacyAttemptRow = {
  attempts: number;
  window_started_at: number;
  locked_until: number | null;
};

function unconfiguredSnapshot(): PrivacySnapshot {
  return {
    configured: false,
    unlocked: false,
    expiresAt: null,
    idleMinutes: DEFAULT_IDLE_MINUTES,
  };
}

function configuredSnapshot(
  idleMinutes: PrivacyIdleMinutes,
  unlocked: boolean,
  expiresAt: number | null,
): PrivacySnapshot {
  return {
    configured: true,
    unlocked,
    expiresAt: unlocked && typeof expiresAt === "number" ? expiresAt : null,
    idleMinutes,
  };
}

function readBodyObject(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "invalid_request", "请求内容无效");
  }
  return body;
}

function readIdleMinutes(value: unknown): PrivacyIdleMinutes {
  if (value === undefined) return DEFAULT_IDLE_MINUTES;
  if (!isPrivacyIdleMinutes(value)) {
    throw new HttpError(
      400,
      "invalid_idle_minutes",
      "空闲上锁时间只能为 5、15、30 或 60 分钟",
    );
  }
  return value;
}

async function readSettings(env: Env): Promise<PrivacySettingsRow | null> {
  return env.DB.prepare(
    `SELECT pin_hash, idle_minutes, pin_version
       FROM privacy_settings
      WHERE id = 1
      LIMIT 1`,
  ).first<PrivacySettingsRow>();
}

/**
 * 读取当前会话的公开状态；读取前先撤销当前会话中已过期、用户不符或
 * PIN 版本过旧的授权，确保过期后第一次请求就真正落库为 locked。
 */
async function currentSnapshot(env: Env, auth: AuthContext): Promise<PrivacySnapshot> {
  const now = Date.now();
  await revokeInvalidPrivacyGrant(env, auth, now);

  const row = await env.DB.prepare(
    `SELECT s.idle_minutes, g.grant_id, g.expires_at
       FROM privacy_settings s
       LEFT JOIN privacy_grants g
         ON g.session_hash = ?
        AND g.user_id = ?
        AND g.pin_version = s.pin_version
        AND g.expires_at > ?
        AND ? < ?
      WHERE s.id = 1
      LIMIT 1`,
  )
    .bind(auth.sessionHash, auth.user.id, now, now, auth.session.expires_at)
    .first<PrivacySnapshotRow>();

  if (!row) return unconfiguredSnapshot();

  const idleMinutes = normalizePrivacyIdleMinutes(row.idle_minutes);
  if (!isValidPrivacyGrantId(row.grant_id) || row.expires_at === null) {
    return configuredSnapshot(idleMinutes, false, null);
  }

  const sessionExpiresAt = Number(auth.session.expires_at);
  const expiresAt = Math.min(Number(row.expires_at), sessionExpiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return configuredSnapshot(idleMinutes, false, null);
  }

  return configuredSnapshot(idleMinutes, true, expiresAt);
}

async function handleGet(env: Env, auth: AuthContext): Promise<Response> {
  return json(await currentSnapshot(env, auth));
}

function rateLimitedResponse(retryAfterSeconds: number, lockedUntil: number): Response {
  const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
  return json(
    {
      error: {
        code: "too_many_attempts",
        message: `PIN 错误次数过多，请 ${retryAfter} 秒后再试`,
        details: { retryAfter, lockedUntil },
      },
    },
    429,
    { "retry-after": String(retryAfter) },
  );
}

/**
 * 在 PBKDF2 校验前原子预占一次账号级尝试额度。所有会话共享 user_id 行：
 * - 10 分钟窗口内第 1-5 次可进入校验；第 5 次预占即写入 locked_until，
 *   若这次 PIN 正确会立即清计数，否则仍返回 401 且锁已落库；
 * - 锁生效期间的下一次预占把 attempts 增至 6 并直接返回 429，不执行 PBKDF2；
 * - 锁过期或窗口过期后自动从 1 重新计数。
 *
 * 先预占再校验可避免并发的不同会话全部穿过旧的前置检查。
 */
async function claimPrivacyAttempt(
  env: Env,
  userId: string,
  now: number,
): Promise<{ lockedUntil: number | null }> {
  const staleBefore = now - PIN_WINDOW_MS;
  await env.DB.prepare(
    `INSERT INTO privacy_attempts (user_id, attempts, window_started_at, locked_until)
     VALUES (?, 1, ?, NULL)
     ON CONFLICT(user_id) DO UPDATE SET
       attempts = CASE
         WHEN privacy_attempts.locked_until IS NOT NULL AND privacy_attempts.locked_until > ?
           THEN privacy_attempts.attempts + 1
         WHEN privacy_attempts.locked_until IS NOT NULL AND privacy_attempts.locked_until <= ?
           THEN 1
         WHEN privacy_attempts.window_started_at <= ?
           THEN 1
         ELSE privacy_attempts.attempts + 1
       END,
       window_started_at = CASE
         WHEN privacy_attempts.locked_until IS NOT NULL AND privacy_attempts.locked_until > ?
           THEN privacy_attempts.window_started_at
         WHEN privacy_attempts.locked_until IS NOT NULL AND privacy_attempts.locked_until <= ?
           THEN ?
         WHEN privacy_attempts.window_started_at <= ?
           THEN ?
         ELSE privacy_attempts.window_started_at
       END,
       locked_until = CASE
         WHEN privacy_attempts.locked_until IS NOT NULL AND privacy_attempts.locked_until > ?
           THEN privacy_attempts.locked_until
         WHEN privacy_attempts.locked_until IS NOT NULL AND privacy_attempts.locked_until <= ?
           THEN NULL
         WHEN privacy_attempts.window_started_at <= ?
           THEN NULL
         WHEN privacy_attempts.attempts + 1 >= ?
           THEN ?
         ELSE NULL
       END`,
  )
    .bind(
      userId,
      now,
      now,
      now,
      staleBefore,
      now,
      now,
      now,
      staleBefore,
      now,
      now,
      now,
      staleBefore,
      PIN_MAX_FAILURES,
      now + PIN_LOCK_MS,
    )
    .run();

  const row = await env.DB.prepare(
    `SELECT attempts, window_started_at, locked_until
       FROM privacy_attempts
      WHERE user_id = ?
      LIMIT 1`,
  )
    .bind(userId)
    .first<PrivacyAttemptRow>();

  if (!row || row.locked_until === null || row.locked_until === undefined) {
    return { lockedUntil: null };
  }
  const lockedUntil = Number(row.locked_until);
  const attempts = Number(row.attempts);
  const blocked =
    Number.isFinite(lockedUntil) &&
    lockedUntil > now &&
    attempts > PIN_MAX_FAILURES;
  return { lockedUntil: blocked ? lockedUntil : null };
}

async function clearPrivacyAttempts(env: Env, userId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM privacy_attempts WHERE user_id = ?")
    .bind(userId)
    .run();
}

async function handleSetup(
  env: Env,
  auth: AuthContext,
  body: Record<string, unknown>,
): Promise<Response> {
  if (auth.user.role !== "admin") {
    throw new HttpError(403, "forbidden", "需要管理员权限");
  }

  const password = body.password;
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    password.length > PASSWORD_MAX_LENGTH
  ) {
    throw new HttpError(400, "invalid_request", "请输入当前登录密码");
  }

  if (!isValidPrivacyPin(body.pin)) {
    throw new HttpError(400, "invalid_pin", "PIN 必须恰好为 6 位 ASCII 数字");
  }
  if (isWeakPrivacyPin(body.pin)) {
    throw new HttpError(
      400,
      "weak_pin",
      "PIN 过于简单，请使用不易猜测的六位数字",
    );
  }

  const idleMinutes = readIdleMinutes(body.idleMinutes);
  if (!(await verifyPassword(password, auth.user.password_hash))) {
    throw new HttpError(403, "invalid_password", "当前登录密码不正确");
  }

  const now = Date.now();
  const pinHash = await hashPin(body.pin);

  // 先递增 pin_version 使旧授权立即失效，再清理所有会话授权和旧失败计数。
  // 即使删除步骤与并发 unlock 交错，条件 INSERT 也会因版本不符而拒绝旧 PIN。
  await env.DB.prepare(
    `INSERT INTO privacy_settings
       (id, pin_hash, idle_minutes, pin_version, updated_by, updated_at)
     VALUES (1, ?, ?, 1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       pin_hash = excluded.pin_hash,
       idle_minutes = excluded.idle_minutes,
       pin_version = privacy_settings.pin_version + 1,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  )
    .bind(pinHash, idleMinutes, auth.user.id, now)
    .run();
  await env.DB.prepare("DELETE FROM privacy_grants").run();
  await env.DB.prepare("DELETE FROM privacy_attempts").run();

  return json(await currentSnapshot(env, auth));
}

async function handleUnlock(
  env: Env,
  auth: AuthContext,
  body: Record<string, unknown>,
): Promise<Response> {
  if (!isValidPrivacyPin(body.pin)) {
    throw new HttpError(400, "invalid_pin", "PIN 必须恰好为 6 位 ASCII 数字");
  }

  const settings = await readSettings(env);
  if (!settings) {
    throw new HttpError(409, "privacy_not_configured", "请先由管理员设置隐私 PIN");
  }

  const now = Date.now();
  const attempt = await claimPrivacyAttempt(env, auth.user.id, now);
  if (attempt.lockedUntil !== null) {
    return rateLimitedResponse((attempt.lockedUntil - now) / 1000, attempt.lockedUntil);
  }

  if (!(await verifyPin(body.pin, settings.pin_hash))) {
    throw new HttpError(401, "invalid_pin", "PIN 不正确");
  }

  const unlockedAt = Date.now();
  const sessionExpiresAt = Number(auth.session.expires_at);
  if (!Number.isFinite(sessionExpiresAt) || unlockedAt >= sessionExpiresAt) {
    await clearPrivacyAttempts(env, auth.user.id);
    throw new HttpError(401, "unauthorized", "登录会话已过期，请重新登录");
  }

  const idleMinutes = normalizePrivacyIdleMinutes(settings.idle_minutes);
  const expiresAt = computePrivacyExpiry(unlockedAt, idleMinutes, sessionExpiresAt);
  const grantId = createPrivacyGrantId();

  // 条件 INSERT 校验 PIN 版本与哈希都没有变化；同一 session_hash 冲突时
  // 原子替换 grant_id，旧 grant 立即失效，且仍只有一行活动授权。
  const inserted = await env.DB.prepare(
    `INSERT INTO privacy_grants
       (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1
          FROM privacy_settings
         WHERE id = 1
           AND pin_version = ?
           AND pin_hash = ?
      )
     ON CONFLICT(session_hash) DO UPDATE SET
       user_id = excluded.user_id,
       grant_id = excluded.grant_id,
       pin_version = excluded.pin_version,
       created_at = excluded.created_at,
       last_seen_at = excluded.last_seen_at,
       expires_at = excluded.expires_at`,
  )
    .bind(
      auth.sessionHash,
      auth.user.id,
      grantId,
      settings.pin_version,
      unlockedAt,
      unlockedAt,
      expiresAt,
      settings.pin_version,
      settings.pin_hash,
    )
    .run();

  if (Number(inserted.meta?.changes ?? 0) === 0) {
    throw new HttpError(409, "privacy_changed", "隐私 PIN 已变更，请重新解锁");
  }

  await clearPrivacyAttempts(env, auth.user.id);
  return json(await currentSnapshot(env, auth));
}

async function handleLock(env: Env, auth: AuthContext): Promise<Response> {
  await revokePrivacyGrantForSession(env, auth);
  return json(await currentSnapshot(env, auth));
}

async function handleTouch(env: Env, auth: AuthContext): Promise<Response> {
  const now = Date.now();
  await revokeInvalidPrivacyGrant(env, auth, now);

  const settings = await readSettings(env);
  if (!settings) return json(unconfiguredSnapshot());

  const sessionExpiresAt = Number(auth.session.expires_at);
  if (!Number.isFinite(sessionExpiresAt) || now >= sessionExpiresAt) {
    await revokePrivacyGrantForSession(env, auth);
    return json(await currentSnapshot(env, auth));
  }

  const idleMinutes = normalizePrivacyIdleMinutes(settings.idle_minutes);
  const expiresAt = computePrivacyExpiry(now, idleMinutes, sessionExpiresAt);

  // touch 只续期已存在且仍有效的授权，绝不会创建新授权。PIN 版本条件阻止
  // setup 竞态期间旧授权被续期。
  await env.DB.prepare(
    `UPDATE privacy_grants
        SET last_seen_at = ?, expires_at = ?
      WHERE session_hash = ?
        AND user_id = ?
        AND pin_version = ?
        AND expires_at > ?
        AND EXISTS (
          SELECT 1
            FROM privacy_settings s
           WHERE s.id = 1
             AND s.pin_version = privacy_grants.pin_version
        )`,
  )
    .bind(
      now,
      expiresAt,
      auth.sessionHash,
      auth.user.id,
      settings.pin_version,
      now,
    )
    .run();

  return json(await currentSnapshot(env, auth));
}

async function handlePrivateSpace(request: Request, env: Env): Promise<Response> {
  requireMethod(request, ["GET", "POST"]);
  const auth = await requireAuth(request, env);
  if (request.method.toUpperCase() === "GET") {
    await requirePrivateGrant(env, auth);
    return json(await readPrivateSpaceState(env, auth.user.id));
  }

  assertSameOrigin(request);
  await requireCsrf(request, auth);
  await requirePrivateGrant(env, auth);
  const body = readBodyObject(await readJson<unknown>(request, PRIVATE_SPACE_BODY_LIMIT));

  switch (body.action) {
    case "updateSettings":
      return json(await updatePrivateSpaceSettings(env, auth.user.id, body.settings));
    case "favorite":
      return json({
        ok: true,
        item: await savePrivateSpaceRecord(env, auth.user.id, "favorite", body.item),
      });
    case "recordHistory":
      return json({
        ok: true,
        item: await savePrivateSpaceRecord(env, auth.user.id, "history", body.item),
      });
    case "recordProgress":
      return json({
        ok: true,
        item: await savePrivateSpaceRecord(env, auth.user.id, "progress", body.item),
      });
    case "recordSearch":
      return json({
        ok: true,
        item: await savePrivateSpaceRecord(env, auth.user.id, "search", {
          sourceId: body.sourceId,
          query: body.query,
        }),
      });
    case "remove":
      return json({
        ok: true,
        removed: await removePrivateSpaceRecord(env, auth.user.id, body.kind, body.itemId),
      });
    case "clear":
      return json(await clearPrivateSpace(env, auth.user.id, body.scope));
    default:
      throw new HttpError(400, "invalid_action", "隐私空间操作无效");
  }
}

function sanitizedThirdPartyMeta(meta: TmdbMeta) {
  return {
    tmdbId: meta.tmdbId,
    mediaType: meta.mediaType,
    title: meta.title,
    originalTitle: meta.originalTitle,
    overview: meta.overview,
    tagline: meta.tagline,
    rating: meta.rating,
    voteCount: meta.voteCount,
    genres: meta.genres,
    runtime: meta.runtime,
    seasons: meta.seasons,
    episodes: meta.episodes,
    releaseDate: meta.releaseDate,
    countries: meta.countries,
    directors: meta.directors,
    writers: meta.writers,
    cast: meta.cast.map(person => ({ name: person.name, character: person.character })),
  };
}

async function handlePrivateSpaceMeta(request: Request, env: Env): Promise<Response> {
  requireMethod(request, ["POST"]);
  const auth = await requireAuth(request, env);
  assertSameOrigin(request);
  await requireCsrf(request, auth);
  await requirePrivateGrant(env, auth);
  const body = readBodyObject(await readJson<unknown>(request, PRIVATE_SPACE_BODY_LIMIT));
  const { sourceId, filmId } = validatePrivateSpaceFilmQuery(body.sourceId, body.filmId);

  // 第三方资料默认关闭；未显式开启前不访问片源上游或 TMDB。
  if (!(await isPrivateMetadataOptIn(env, auth.user.id))) {
    return json({ enabled: false, matched: false });
  }

  const tmdb = await resolveTmdbCredentials(env);
  if (!tmdbEnabled(tmdb)) return json({ enabled: false, matched: false });

  const film = await one(filmId, env, true);
  if (film.sourceId !== sourceId) {
    throw new HttpError(404, "bad_vod", "影片编号无效或来源不可用");
  }
  let meta: TmdbMeta | null;
  try {
    meta = await tmdbLookupNoStore({ name: film.name, year: film.year, type: film.type }, tmdb);
  } catch (error) {
    if (error instanceof TmdbUnavailableError) {
      return json({ enabled: true, matched: false, unavailable: true });
    }
    throw error;
  }
  if (!meta) return json({ enabled: true, matched: false });
  return json({ enabled: true, matched: true, meta: sanitizedThirdPartyMeta(meta) });
}

/**
 * 未知路径返回 null；已拥有路径的错误方法返回 405。所有 POST 在解析请求
 * 体前先完成登录、同源与 CSRF 校验。GET 只要求登录，不要求 CSRF。
 */
export async function privacyRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  if (pathname === PRIVATE_SPACE_PATH) return handlePrivateSpace(request, env);
  if (pathname === PRIVATE_SPACE_META_PATH) return handlePrivateSpaceMeta(request, env);
  if (pathname !== PRIVACY_PATH) return null;
  requireMethod(request, ["GET", "POST"]);

  const auth = await requireAuth(request, env);
  const method = request.method.toUpperCase();
  if (method === "GET") return handleGet(env, auth);

  assertSameOrigin(request);
  await requireCsrf(request, auth);

  const body = readBodyObject(await readJson<unknown>(request, PRIVACY_BODY_LIMIT));
  switch (body.action) {
    case "setup":
      return handleSetup(env, auth, body);
    case "unlock":
      return handleUnlock(env, auth, body);
    case "lock":
      return handleLock(env, auth);
    case "touch":
      return handleTouch(env, auth);
    default:
      throw new HttpError(400, "invalid_action", "隐私操作无效");
  }
}
