import type { Env } from "../env";
import type { Role, UserRecord } from "../types";
import { toPublicUser } from "../types";
import { writeAudit } from "../lib/audit";
import {
  assertSameOrigin,
  HttpError,
  json,
  readJson,
  requireMethod,
} from "../lib/http";
import { requireAdmin, requireCsrf, revokeUserSessions } from "../lib/session";
import {
  getSettings,
  updateSettings,
  validateSettingsPatch,
  type AppSettings,
} from "../lib/settings";
import { hashPassword } from "../lib/password";
import {
  isPlainObject,
  isUniqueConstraintError,
  readPassword,
  readRole,
  readUsername,
} from "../lib/auth-admin-validation";
import type { AuthContext } from "../types";

/**
 * Admin routes (all require an admin session from D1 on every request; every
 * non-GET also requires the per-session CSRF token):
 *
 *   GET   /api/admin/users
 *   POST  /api/admin/users
 *   PATCH /api/admin/users/:id
 *   POST  /api/admin/users/:id/reset-password
 *   GET   /api/admin/settings
 *   PATCH /api/admin/settings
 *   GET   /api/admin/audit?limit=50
 *
 * Unknown paths return null; wrong methods on an owned path throw 405.
 */

const ADMIN_BODY_LIMIT = 16_384;
const AUDIT_DEFAULT_LIMIT = 50;
const AUDIT_MAX_LIMIT = 200;

type AdminMatch =
  | { kind: "users" }
  | { kind: "user"; id: string }
  | { kind: "reset-password"; id: string }
  | { kind: "settings" }
  | { kind: "audit" };

function decodePathId(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "invalid_path", "请求路径无效");
  }
}

function matchAdminPath(pathname: string): AdminMatch | null {
  if (pathname === "/api/admin/users") return { kind: "users" };
  if (pathname === "/api/admin/settings") return { kind: "settings" };
  if (pathname === "/api/admin/audit") return { kind: "audit" };

  const userPrefix = "/api/admin/users/";
  if (pathname.startsWith(userPrefix)) {
    const rest = pathname.slice(userPrefix.length);
    const parts = rest.split("/");
    if (parts.length === 1 && parts[0] !== "") {
      return { kind: "user", id: decodePathId(parts[0]) };
    }
    if (parts.length === 2 && parts[0] !== "" && parts[1] === "reset-password") {
      return { kind: "reset-password", id: decodePathId(parts[0]) };
    }
  }
  return null;
}

function readBodyObject(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "invalid_request", "请求内容无效");
  }
  return body;
}

function numeric(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/* -------------------------------------------------------------------------- */
/* Users                                                                      */
/* -------------------------------------------------------------------------- */

type UserListRow = UserRecord & { active_sessions: number | null };

async function handleListUsers(env: Env): Promise<Response> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `SELECT u.*,
            (SELECT COUNT(*) FROM sessions s
              WHERE s.user_id = u.id AND s.expires_at > ?) AS active_sessions
       FROM users u
      ORDER BY u.created_at ASC, u.id ASC`,
  )
    .bind(now)
    .all<UserListRow>();
  const users = (result.results ?? []).map((row) => ({
    ...toPublicUser(row),
    activeSessions: numeric(row.active_sessions),
  }));
  return json({ users });
}

async function handleCreateUser(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const body = readBodyObject(await readJson<unknown>(request, ADMIN_BODY_LIMIT));
  const username = readUsername(body.username);
  const password = readPassword(body.password);
  const role: Role = readRole(body.role);

  const duplicate = await env.DB.prepare("SELECT id FROM users WHERE username = ? LIMIT 1")
    .bind(username)
    .first<{ id: string }>();
  if (duplicate) {
    throw new HttpError(409, "username_taken", "用户名已存在");
  }

  const passwordHash = await hashPassword(password);
  const id = crypto.randomUUID();
  const now = Date.now();
  const user: UserRecord = {
    id,
    username,
    password_hash: passwordHash,
    role,
    disabled: 0,
    created_at: now,
    updated_at: now,
    last_login_at: null,
  };

  try {
    await env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, NULL)`,
    )
      .bind(id, username, passwordHash, role, now, now)
      .run();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new HttpError(409, "username_taken", "用户名已存在");
    }
    throw error;
  }

  await writeAudit(env, auth.user.id, "user.create", "user", id, { username, role });
  return json({ user: toPublicUser(user) }, 201);
}

async function handleUpdateUser(
  request: Request,
  env: Env,
  auth: AuthContext,
  id: string,
): Promise<Response> {
  const body = readBodyObject(await readJson<unknown>(request, ADMIN_BODY_LIMIT));

  const hasDisabled = body.disabled !== undefined;
  const hasRole = body.role !== undefined;
  if (!hasDisabled && !hasRole) {
    throw new HttpError(400, "invalid_request", "缺少要更新的字段");
  }

  let disabledInput: boolean | undefined;
  if (hasDisabled) {
    if (typeof body.disabled !== "boolean") {
      throw new HttpError(400, "invalid_disabled", "disabled 必须为布尔值");
    }
    disabledInput = body.disabled;
  }
  let roleInput: Role | undefined;
  if (hasRole) roleInput = readRole(body.role);

  const row = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .bind(id)
    .first<UserRecord>();
  if (!row) throw new HttpError(404, "user_not_found", "用户不存在");

  const wasDisabled = row.disabled !== 0;
  const nextDisabled = disabledInput ?? wasDisabled;
  const nextRole: Role = roleInput ?? row.role;
  const disabledChanged = nextDisabled !== wasDisabled;
  const roleChanged = nextRole !== row.role;

  if (!disabledChanged && !roleChanged) {
    return json({ user: toPublicUser(row) });
  }

  const now = Date.now();
  const nextDisabledInt = nextDisabled ? 1 : 0;

  // The last-enabled-admin guard is part of the UPDATE itself so two
  // concurrent demotions/disable operations cannot both succeed.  `role` and
  // `disabled` in the WHERE clause are the pre-update values.
  const result = await env.DB.prepare(
    `UPDATE users
        SET disabled = ?, role = ?, updated_at = ?
      WHERE id = ?
        AND (
          NOT (role = 'admin' AND disabled = 0)
          OR (? = 0 AND ? = 'admin')
          OR EXISTS (
            SELECT 1 FROM users AS other
             WHERE other.role = 'admin' AND other.disabled = 0 AND other.id <> users.id
          )
        )`,
  )
    .bind(nextDisabledInt, nextRole, now, id, nextDisabledInt, nextRole)
    .run();

  if (numeric(result.meta.changes) === 0) {
    const stillThere = await env.DB.prepare("SELECT id FROM users WHERE id = ? LIMIT 1")
      .bind(id)
      .first<{ id: string }>();
    if (!stillThere) throw new HttpError(404, "user_not_found", "用户不存在");
    throw new HttpError(409, "last_admin", "不能禁用或降级最后一个启用状态的管理员");
  }

  // Disabling, enabling or changing the role invalidates that user's sessions
  // and playback leases immediately.
  await revokeUserSessions(env, id);

  if (disabledChanged) {
    await writeAudit(
      env,
      auth.user.id,
      nextDisabled ? "user.disable" : "user.enable",
      "user",
      id,
      { username: row.username },
    );
  }
  if (roleChanged) {
    await writeAudit(env, auth.user.id, "user.role", "user", id, {
      username: row.username,
      from: row.role,
      to: nextRole,
    });
  }

  const updated = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .bind(id)
    .first<UserRecord>();
  const finalUser: UserRecord = updated ?? {
    ...row,
    disabled: nextDisabledInt,
    role: nextRole,
    updated_at: now,
  };
  return json({ user: toPublicUser(finalUser) });
}

async function handleResetPassword(
  request: Request,
  env: Env,
  auth: AuthContext,
  id: string,
): Promise<Response> {
  const body = readBodyObject(await readJson<unknown>(request, ADMIN_BODY_LIMIT));
  const password = readPassword(body.password);

  const target = await env.DB.prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .bind(id)
    .first<UserRecord>();
  if (!target) throw new HttpError(404, "user_not_found", "用户不存在");

  const passwordHash = await hashPassword(password);
  const now = Date.now();
  await env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
    .bind(passwordHash, now, id)
    .run();

  await revokeUserSessions(env, id);
  await writeAudit(env, auth.user.id, "user.reset_password", "user", id, {
    username: target.username,
  });
  // Never echo the password (or its hash) back.
  return json({ ok: true });
}

/* -------------------------------------------------------------------------- */
/* Settings & usage                                                           */
/* -------------------------------------------------------------------------- */

type GlobalUsageRow = { total: number | null };
type PerUserUsageRow = { userId: string; username: string; requests: number | null };
type LeaseCountRow = { count: number | null };

async function handleGetSettings(env: Env): Promise<Response> {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);

  const settings = await getSettings(env);
  const globalRow = await env.DB.prepare(
    "SELECT COALESCE(SUM(requests), 0) AS total FROM usage_daily WHERE day = ?",
  )
    .bind(day)
    .first<GlobalUsageRow>();
  const perUserRows = await env.DB.prepare(
    `SELECT u.id AS userId, u.username AS username, COALESCE(ud.requests, 0) AS requests
       FROM users u
       LEFT JOIN usage_daily ud ON ud.user_id = u.id AND ud.day = ?
      ORDER BY COALESCE(ud.requests, 0) DESC, u.username ASC, u.id ASC`,
  )
    .bind(day)
    .all<PerUserUsageRow>();
  const leaseRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM playback_leases WHERE expires_at > ?",
  )
    .bind(now)
    .first<LeaseCountRow>();

  const perUser = (perUserRows.results ?? []).map((row) => ({
    userId: row.userId,
    username: row.username,
    requests: numeric(row.requests),
  }));

  return json({
    settings,
    usage: {
      day,
      globalRequests: numeric(globalRow?.total),
      perUser,
      activeLeases: numeric(leaseRow?.count),
    },
  });
}

async function handlePatchSettings(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const body = readBodyObject(await readJson<unknown>(request, ADMIN_BODY_LIMIT));

  // validateSettingsPatch silently ignores a proxyEnabled of the wrong type,
  // so check that field explicitly before applying the shared validator.
  if (
    body.proxyEnabled !== undefined &&
    typeof body.proxyEnabled !== "boolean"
  ) {
    throw new HttpError(400, "invalid_settings", "proxyEnabled 必须为布尔值");
  }

  const patch = validateSettingsPatch(body as Partial<AppSettings>);
  const current = await getSettings(env);
  const merged: AppSettings = { ...current, ...patch };
  // Per-user limit vs global limit is a cross-field rule: validate the whole
  // merged object, not just the patch.
  validateSettingsPatch(merged);

  const settings = await updateSettings(env, patch, auth.user.id);
  await writeAudit(env, auth.user.id, "settings.update", "settings", null, {
    changes: patch,
  });
  return json({ settings });
}

/* -------------------------------------------------------------------------- */
/* Audit log                                                                  */
/* -------------------------------------------------------------------------- */

type AuditRow = {
  id: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: string | null;
  createdAt: number;
};

function parseAuditDetail(value: string | null): unknown {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function readAuditLimit(request: Request): number {
  const raw = new URL(request.url).searchParams.get("limit");
  if (raw === null || raw.trim() === "") return AUDIT_DEFAULT_LIMIT;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new HttpError(400, "invalid_limit", "limit 必须为正整数");
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new HttpError(400, "invalid_limit", "limit 必须为正整数");
  }
  return Math.min(AUDIT_MAX_LIMIT, Math.max(1, parsed));
}

async function handleListAudit(request: Request, env: Env): Promise<Response> {
  const limit = readAuditLimit(request);
  const result = await env.DB.prepare(
    `SELECT a.id AS id, a.actor_id AS actorId, u.username AS actorName,
            a.action AS action, a.target_type AS targetType,
            a.target_id AS targetId, a.detail AS detail,
            a.created_at AS createdAt
       FROM audit_log a
       LEFT JOIN users u ON u.id = a.actor_id
      ORDER BY a.created_at DESC, a.rowid DESC
      LIMIT ?`,
  )
    .bind(limit)
    .all<AuditRow>();

  const entries = (result.results ?? []).map((row) => {
    const entry: {
      id: string;
      actorId: string | null;
      actorName?: string;
      action: string;
      targetType: string | null;
      targetId: string | null;
      detail: unknown;
      createdAt: number;
    } = {
      id: row.id,
      actorId: row.actorId ?? null,
      action: row.action,
      targetType: row.targetType ?? null,
      targetId: row.targetId ?? null,
      detail: parseAuditDetail(row.detail),
      createdAt: row.createdAt,
    };
    if (row.actorName !== null && row.actorName !== undefined) {
      entry.actorName = row.actorName;
    }
    return entry;
  });

  return json({ entries });
}

/* -------------------------------------------------------------------------- */
/* Dispatcher                                                                 */
/* -------------------------------------------------------------------------- */

export async function adminUsersRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const match = matchAdminPath(pathname);
  if (!match) return null;

  const method = request.method.toUpperCase();
  switch (match.kind) {
    case "users":
      requireMethod(request, ["GET", "POST"]);
      break;
    case "user":
      requireMethod(request, ["PATCH"]);
      break;
    case "reset-password":
      requireMethod(request, ["POST"]);
      break;
    case "settings":
      requireMethod(request, ["GET", "PATCH"]);
      break;
    case "audit":
      requireMethod(request, ["GET"]);
      break;
  }

  // Admin role is re-read from D1 on every request; never trust a client role.
  const auth = await requireAdmin(request, env);
  if (method !== "GET") {
    await requireCsrf(request, auth);
    assertSameOrigin(request);
  }

  switch (match.kind) {
    case "users":
      return method === "GET"
        ? handleListUsers(env)
        : handleCreateUser(request, env, auth);
    case "user":
      return handleUpdateUser(request, env, auth, match.id);
    case "reset-password":
      return handleResetPassword(request, env, auth, match.id);
    case "settings":
      return method === "GET"
        ? handleGetSettings(env)
        : handlePatchSettings(request, env, auth);
    case "audit":
      return handleListAudit(request, env);
  }
}
