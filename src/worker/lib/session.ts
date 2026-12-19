import type { Env } from "../env";
import type { AuthContext, SessionRecord, UserRecord } from "../types";
import {
  clearSessionCookie,
  getClientIp,
  getCookie,
  HttpError,
  sessionCookie,
} from "./http";
import { randomToken, sha256Hex, timingSafeEqualText } from "./crypto";

export const SESSION_COOKIE = "mytv_session";
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type SessionUserRow = {
  session_hash: string;
  user_id: string;
  csrf_token: string;
  session_created_at: number;
  expires_at: number;
  user_agent: string | null;
  ip: string | null;
  username: string;
  password_hash: string;
  role: "admin" | "user";
  disabled: number;
  user_created_at: number;
  user_updated_at: number;
  last_login_at: number | null;
};

export async function authenticate(request: Request, env: Env): Promise<AuthContext | null> {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const sessionHash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT
       s.token_hash AS session_hash,
       s.user_id, s.csrf_token, s.created_at AS session_created_at,
       s.expires_at, s.user_agent, s.ip,
       u.username, u.password_hash, u.role, u.disabled,
       u.created_at AS user_created_at, u.updated_at AS user_updated_at,
       u.last_login_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? LIMIT 1`,
  )
    .bind(sessionHash)
    .first<SessionUserRow>();
  if (!row) return null;
  if (row.expires_at <= now || row.disabled !== 0) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(sessionHash).run();
    return null;
  }
  const user: UserRecord = {
    id: row.user_id,
    username: row.username,
    password_hash: row.password_hash,
    role: row.role,
    disabled: row.disabled,
    created_at: row.user_created_at,
    updated_at: row.user_updated_at,
    last_login_at: row.last_login_at,
  };
  const session: SessionRecord = {
    token_hash: row.session_hash,
    user_id: row.user_id,
    csrf_token: row.csrf_token,
    created_at: row.session_created_at,
    expires_at: row.expires_at,
    user_agent: row.user_agent,
    ip: row.ip,
  };
  return { user, session, sessionHash };
}

export async function requireAuth(request: Request, env: Env): Promise<AuthContext> {
  const auth = await authenticate(request, env);
  if (!auth) throw new HttpError(401, "unauthorized", "请先登录");
  return auth;
}

export async function requireAdmin(request: Request, env: Env): Promise<AuthContext> {
  const auth = await requireAuth(request, env);
  if (auth.user.role !== "admin") {
    throw new HttpError(403, "forbidden", "需要管理员权限");
  }
  return auth;
}

export async function requireCsrf(request: Request, auth: AuthContext): Promise<void> {
  const supplied = request.headers.get("x-csrf-token") || "";
  if (!supplied || !(await timingSafeEqualText(supplied, auth.session.csrf_token))) {
    throw new HttpError(403, "csrf_failed", "CSRF 校验失败，请刷新页面后重试");
  }
}

export async function createSession(
  env: Env,
  request: Request,
  userId: string,
): Promise<{ token: string; csrfToken: string; expiresAt: number; sessionHash: string }> {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const sessionHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      sessionHash,
      userId,
      csrfToken,
      now,
      expiresAt,
      request.headers.get("user-agent")?.slice(0, 300) || null,
      getClientIp(request),
    )
    .run();
  return { token, csrfToken, expiresAt, sessionHash };
}

export function sessionResponseCookie(request: Request, token: string): string {
  return sessionCookie(request, token, Math.floor(SESSION_TTL_MS / 1000));
}

export async function revokeUserSessions(env: Env, userId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
  await env.DB.prepare("DELETE FROM playback_leases WHERE user_id = ?").bind(userId).run();
}

export async function revokeCurrentSession(env: Env, auth: AuthContext): Promise<void> {
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
    .bind(auth.sessionHash)
    .run();
  await env.DB.prepare("DELETE FROM playback_leases WHERE session_hash = ?")
    .bind(auth.sessionHash)
    .run();
}

export function clearSessionCookieResponse(request: Request): string {
  return clearSessionCookie(request);
}
