import type { Role } from "../types";
import { HttpError } from "./http";

/**
 * Input validation shared by the auth and admin-user routes.  Keeping this in
 * one place makes sure setup, login and admin user creation agree on what a
 * valid account looks like.
 */

export const USERNAME_MAX_LENGTH = 64;
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** Loose object check: JSON object, not null and not an array. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize and validate a username.  The stored form is trimmed and NFC
 * normalized; whitespace and control characters are rejected.  The users table
 * uses COLLATE NOCASE, so ASCII case differences are treated as the same name
 * by D1.
 */
export function readUsername(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_username", "用户名不能为空");
  }
  const username = value.trim().normalize("NFC");
  if (username.length === 0) {
    throw new HttpError(400, "invalid_username", "用户名不能为空");
  }
  if ([...username].length > USERNAME_MAX_LENGTH) {
    throw new HttpError(
      400,
      "invalid_username",
      `用户名不能超过 ${USERNAME_MAX_LENGTH} 个字符`,
    );
  }
  if (/[\s\u0000-\u001f\u007f]/u.test(username)) {
    throw new HttpError(400, "invalid_username", "用户名不能包含空白或控制字符");
  }
  return username;
}

/** Validate a new password.  Passwords are never trimmed. */
export function readPassword(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_password", "密码不能为空");
  }
  if (value.length < PASSWORD_MIN_LENGTH) {
    throw new HttpError(
      400,
      "invalid_password",
      `密码长度至少为 ${PASSWORD_MIN_LENGTH} 个字符`,
    );
  }
  if (value.length > PASSWORD_MAX_LENGTH) {
    throw new HttpError(
      400,
      "invalid_password",
      `密码长度不能超过 ${PASSWORD_MAX_LENGTH} 个字符`,
    );
  }
  return value;
}

/** Validate a role, optionally falling back when the field was omitted. */
export function readRole(value: unknown, fallback?: Role): Role {
  if (value === undefined && fallback !== undefined) return fallback;
  if (value === "admin" || value === "user") return value;
  throw new HttpError(400, "invalid_role", "角色必须为 admin 或 user");
}

/** True for SQLite/D1 unique-constraint violations (compared case-insensitively). */
export function isUniqueConstraintError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : String(error);
  return /unique constraint failed/i.test(message) || /constraint.*unique/i.test(message);
}
