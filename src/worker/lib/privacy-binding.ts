import type { Env } from "../env";
import { bytesToBase64Url, hmacSha256 } from "./crypto";
import { HttpError } from "./http";

/**
 * Derives the opaque playback binding stored in private playback tokens.
 *
 * `pg` must never carry the raw privacy_grants.grant_id: tokens are readable by
 * the browser and may end up in DevTools, Resource Timing or access logs. The
 * HMAC is one-way under SIGNING_SECRET, while the database keeps the original
 * grant_id for server-side comparisons.
 */
const PRIVACY_GRANT_BINDING_DOMAIN = "mytv-private-grant-binding-v1:";
export const PRIVACY_GRANT_BINDING_LENGTH = 43;
const PRIVACY_GRANT_BINDING_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isPrivacyGrantBinding(value: unknown): value is string {
  return typeof value === "string" && PRIVACY_GRANT_BINDING_PATTERN.test(value);
}

export async function derivePrivacyGrantBinding(
  env: Pick<Env, "SIGNING_SECRET">,
  grantId: string,
): Promise<string> {
  if (!env.SIGNING_SECRET) {
    throw new HttpError(503, "server_not_configured", "服务端未配置播放签名密钥，请联系管理员");
  }
  if (typeof grantId !== "string" || !grantId) {
    throw new HttpError(400, "invalid_token_input", "播放凭据参数无效");
  }
  const mac = await hmacSha256(env.SIGNING_SECRET, PRIVACY_GRANT_BINDING_DOMAIN + grantId);
  return bytesToBase64Url(mac);
}
