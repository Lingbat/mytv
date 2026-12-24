import type { Env } from "../env";
import type { UserRecord } from "../types";
import { toPublicUser } from "../types";
import { writeAudit } from "../lib/audit";
import { timingSafeEqualText } from "../lib/crypto";
import {
  assertSameOrigin,
  getClientIp,
  HttpError,
  json,
  readJson,
  requireMethod,
} from "../lib/http";
import {
  clearSessionCookieResponse,
  createSession,
  requireAuth,
  requireCsrf,
  revokeCurrentSession,
  sessionResponseCookie,
} from "../lib/session";
import { hashPassword, verifyPassword } from "../lib/password";
import {
  isPlainObject,
  isUniqueConstraintError,
  readPassword,
  readUsername,
} from "../lib/auth-admin-validation";
import {
  cleanupLoginAttempts,
  clearLoginFailures,
  loginAttemptKey,
  loginLockedForSeconds,
  recordLoginFailure,
} from "../lib/auth-admin-login";

/**
 * Auth routes:
 *   GET  /api/auth/setup-status
 *   POST /api/auth/setup
 *   POST /api/auth/login
 *   POST /api/auth/logout
 *   GET  /api/me
 *
 * Unknown paths return null; wrong methods on an owned path throw 405.
 */

/**
 * A valid 100,000-iteration hash used only to equalize timing for unknown
 * usernames. It must stay at the Workers WebCrypto PBKDF2 limit; higher
 * iteration counts throw at the edge.
 */
const DUMMY_PASSWORD_HASH =
  "pbkdf2_sha256$100000$jf6tZFk8LHwqXCGK8z1G9A$OmGCLdPg57drtaPhCl3xrks5INaFVBEg-jJ_uXFmk3g";

const AUTH_BODY_LIMIT = 8_192;

function readBodyObject(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "invalid_request", "请求内容无效");
  }
  return body;
}

async function countUsers(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM users").first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function handleSetupStatus(request: Request, env: Env): Promise<Response> {
  const count = await countUsers(env);
  return json({ setupRequired: count === 0 });
}

async function handleSetup(request: Request, env: Env): Promise<Response> {
  assertSameOrigin(request);

  // Once initialized the setup endpoint is permanently closed, even if the
  // setup secret was later removed from the environment.
  if ((await countUsers(env)) > 0) {
    throw new HttpError(409, "already_setup", "系统已完成初始化，请直接登录");
  }

  const body = readBodyObject(await readJson<unknown>(request, AUTH_BODY_LIMIT));
  const configuredCode = env.SETUP_CODE;
  if (typeof configuredCode !== "string" || configuredCode.length === 0) {
    throw new HttpError(503, "setup_unavailable", "系统尚未配置初始化码，请联系部署管理员");
  }
  const suppliedCode = typeof body.setupCode === "string" ? body.setupCode : "";
  if (!(await timingSafeEqualText(suppliedCode, configuredCode))) {
    throw new HttpError(403, "invalid_setup_code", "初始化码不正确");
  }

  const username = readUsername(body.username);
  const password = readPassword(body.password);
  // Setup always creates the first administrator; any client-supplied role is ignored.
  const passwordHash = await hashPassword(password);
  const id = crypto.randomUUID();
  const now = Date.now();

  let changes = 0;
  try {
    const inserted = await env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at, last_login_at)
       SELECT ?, ?, ?, 'admin', 0, ?, ?, NULL
        WHERE NOT EXISTS (SELECT 1 FROM users)`,
    )
      .bind(id, username, passwordHash, now, now)
      .run();
    changes = Number(inserted.meta.changes ?? 0);
  } catch (error) {
    // A concurrent setup with the same username can win the unique index.
    if (isUniqueConstraintError(error)) {
      throw new HttpError(409, "already_setup", "系统已完成初始化，请直接登录");
    }
    throw error;
  }
  if (changes === 0) {
    throw new HttpError(409, "already_setup", "系统已完成初始化，请直接登录");
  }

  const user: UserRecord = {
    id,
    username,
    password_hash: passwordHash,
    role: "admin",
    disabled: 0,
    created_at: now,
    updated_at: now,
    last_login_at: null,
  };

  await writeAudit(env, id, "auth.setup", "user", id, { username, role: "admin" });
  const session = await createSession(env, request, id);
  return json(
    { user: toPublicUser(user), csrfToken: session.csrfToken, expiresAt: session.expiresAt },
    201,
    { "set-cookie": sessionResponseCookie(request, session.token) },
  );
}

function rateLimitedResponse(retryAfterSeconds: number): Response {
  const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
  return json(
    {
      error: {
        code: "too_many_attempts",
        message: `登录失败次数过多，请 ${retryAfter} 秒后再试`,
        details: { retryAfter },
      },
    },
    429,
    { "retry-after": String(retryAfter) },
  );
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  assertSameOrigin(request);
  const body = readBodyObject(await readJson<unknown>(request, AUTH_BODY_LIMIT));

  if (typeof body.username !== "string" || typeof body.password !== "string") {
    throw new HttpError(400, "invalid_request", "请输入用户名和密码");
  }
  const username = body.username.trim().normalize("NFC");
  const password = body.password;
  if (username.length === 0 || password.length === 0) {
    throw new HttpError(400, "invalid_request", "请输入用户名和密码");
  }

  const now = Date.now();
  const ip = getClientIp(request);
  const key = await loginAttemptKey(username.toLowerCase(), ip);

  // Drop expired windows so the table does not grow forever.
  await cleanupLoginAttempts(env, now);
  const lockedSeconds = await loginLockedForSeconds(env, key, now);
  if (lockedSeconds !== null) return rateLimitedResponse(lockedSeconds);

  const user = await env.DB.prepare("SELECT * FROM users WHERE username = ? LIMIT 1")
    .bind(username)
    .first<UserRecord>();

  // Always run one PBKDF2 derivation, even for unknown usernames, so response
  // timing does not reveal whether an account exists.
  let passwordOk = false;
  if (user) {
    passwordOk = await verifyPassword(password, user.password_hash);
  } else {
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
  }

  if (!user || !passwordOk) {
    await recordLoginFailure(env, key, Date.now());
    throw new HttpError(401, "invalid_credentials", "用户名或密码错误");
  }

  if (user.disabled !== 0) {
    throw new HttpError(403, "account_disabled", "账号已被禁用，请联系管理员");
  }

  const loginAt = Date.now();
  await env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?")
    .bind(loginAt, user.id)
    .run();
  await clearLoginFailures(env, key);

  const session = await createSession(env, request, user.id);
  await writeAudit(env, user.id, "auth.login", "user", user.id).catch(() => {});
  const publicUser = toPublicUser({ ...user, last_login_at: loginAt });
  return json(
    { user: publicUser, csrfToken: session.csrfToken, expiresAt: session.expiresAt },
    200,
    { "set-cookie": sessionResponseCookie(request, session.token) },
  );
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  assertSameOrigin(request);
  const auth = await requireAuth(request, env);
  await requireCsrf(request, auth);
  await revokeCurrentSession(env, auth);
  await writeAudit(env, auth.user.id, "auth.logout", "user", auth.user.id).catch(() => {});
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookieResponse(request) });
}

async function handleMe(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  return json({
    user: toPublicUser(auth.user),
    csrfToken: auth.session.csrf_token,
    expiresAt: auth.session.expires_at,
  });
}

export async function authRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  switch (pathname) {
    case "/api/auth/setup-status":
      requireMethod(request, ["GET"]);
      return handleSetupStatus(request, env);
    case "/api/auth/setup":
      requireMethod(request, ["POST"]);
      return handleSetup(request, env);
    case "/api/auth/login":
      requireMethod(request, ["POST"]);
      return handleLogin(request, env);
    case "/api/auth/logout":
      requireMethod(request, ["POST"]);
      return handleLogout(request, env);
    case "/api/me":
      requireMethod(request, ["GET"]);
      return handleMe(request, env);
    default:
      return null;
  }
}
