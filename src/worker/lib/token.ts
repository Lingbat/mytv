import type { Env } from "../env";
import { base64UrlToBytes, bytesToBase64Url, timingSafeEqual } from "./crypto";
import { HttpError } from "./http";
import { sanitizeUpstreamHeaders } from "./upstream";
import { derivePrivacyGrantBinding } from "./privacy-binding";

/**
 * Playback tokens.
 *
 * Format: `<payload-b64url>.<hmac-sha256-b64url>`.
 * The payload is JSON; its fields are:
 *   v    token format version (1)
 *   uid  user id
 *   sid  session hash (sha256 of the session cookie token)
 *   lid  playback lease id
 *   sv   source version id
 *   ci   channel index inside that version
 *   li   line index inside the channel
 *   k    token kind: "top" (returned by /api/play) or "child" (rewritten HLS URI)
 *   rk   upstream resource kind hint: "hls" | "progressive" | "unknown"
 *   exp  absolute expiry, ms since epoch
 *   pg   optional HMAC-derived privacy grant binding (never the raw grant_id),
 *        checked live against the current grant on every private request
 *   r    AES-GCM encrypted resource (URL, request headers, kind)
 *
 * The upstream URL/headers only appear inside `r`, which is authenticated
 * encryption: clients cannot read or forge them without ENCRYPTION_SECRET.
 */

export type PlaybackResourceKind = "hls" | "progressive" | "unknown";
export type PlaybackTokenKind = "top" | "child";

export interface PlaybackResource {
  /** Absolute http(s) URL of the upstream resource. */
  url: string;
  /** Allowlisted upstream request headers (User-Agent/Referer/Origin/Accept). */
  headers: Record<string, string>;
  /** Advisory kind hint used to decide whether a body is a playlist. */
  kind: PlaybackResourceKind;
  /** Resolver-probed audio/video MIME used to correct upstream response headers. */
  mime?: string;
}

export interface PlaybackTokenPayload {
  v: 1;
  uid: string;
  sid: string;
  lid: string;
  sv: string;
  ci: number;
  li: number;
  k: PlaybackTokenKind;
  rk: PlaybackResourceKind;
  exp: number;
  /** Opaque HMAC binding to the privacy grant; inherited by top/child tokens. */
  pg?: string;
  r: string;
}

export interface CreatePlaybackTokenInput {
  userId: string;
  sessionHash: string;
  leaseId: string;
  versionId: string;
  channelIndex: number;
  lineIndex: number;
  /** Session expiry (ms): tokens are never valid beyond it. */
  sessionExpiresAt: number;
  /** Defaults to 60 minutes for top tokens and 5 minutes for child tokens. */
  ttlMs?: number;
  kind: PlaybackTokenKind;
  resource: PlaybackResource;
  /** Bound to every top/child token for a private playback session. */
  grantId?: string;
  /** @deprecated Compatibility alias for grantId. */
  privacyGrantId?: string;
  /** Injectable clock for tests. */
  now?: number;
}

export interface SignedPlaybackToken {
  token: string;
  expiresAt: number;
}

export interface VerifiedPlaybackToken {
  payload: PlaybackTokenPayload;
  resource: PlaybackResource;
}

export const TOP_TOKEN_TTL_MS = 60 * 60 * 1000;
export const CHILD_TOKEN_TTL_MS = 5 * 60 * 1000;

/** HPP tokens never masquerade as VOD or live source versions. */
export const HPP_PLAYBACK_VERSION_PREFIX = "hpp:";
const HPP_INSTALLATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function hppPlaybackVersionId(installationId: string): string {
  if (typeof installationId !== "string" || !HPP_INSTALLATION_ID_PATTERN.test(installationId)) {
    throw new HttpError(400, "invalid_hpp_installation", "HPP 安装标识无效");
  }
  return HPP_PLAYBACK_VERSION_PREFIX + installationId;
}

/** Return the installation id only for an exact `hpp:<id>` playback version. */
export function parseHppPlaybackVersionId(versionId: string): string | null {
  if (typeof versionId !== "string" || !versionId.startsWith(HPP_PLAYBACK_VERSION_PREFIX)) {
    return null;
  }
  const id = versionId.slice(HPP_PLAYBACK_VERSION_PREFIX.length);
  return HPP_INSTALLATION_ID_PATTERN.test(id) ? id : null;
}

const MAX_TOKEN_LENGTH = 32_000;
const MAX_RESOURCE_URL_LENGTH = 8192;
const MAX_RESOURCE_PLAINTEXT_LENGTH = 12_000;
const MAX_ENCRYPTED_RESOURCE_LENGTH = 24_000;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();

let cachedSigningKey: { secret: string; key: CryptoKey } | null = null;
let cachedEncryptionKey: { secret: string; key: CryptoKey } | null = null;

function invalidToken(): HttpError {
  return new HttpError(403, "invalid_token", "播放凭据无效，请重新获取播放地址");
}

function requireSigningSecret(env: Env): string {
  if (!env.SIGNING_SECRET) {
    throw new HttpError(503, "server_not_configured", "服务端未配置播放签名密钥，请联系管理员");
  }
  return env.SIGNING_SECRET;
}

function requireEncryptionSecret(env: Env): string {
  if (!env.ENCRYPTION_SECRET) {
    throw new HttpError(503, "server_not_configured", "服务端未配置资源加密密钥，请联系管理员");
  }
  return env.ENCRYPTION_SECRET;
}

/** Throw 503 `server_not_configured` unless both playback secrets are present. */
export function assertPlaybackConfigured(env: Env): void {
  requireSigningSecret(env);
  requireEncryptionSecret(env);
}

async function getSigningKey(secret: string): Promise<CryptoKey> {
  if (cachedSigningKey?.secret === secret) return cachedSigningKey.key;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  cachedSigningKey = { secret, key };
  return key;
}

async function getEncryptionKey(secret: string): Promise<CryptoKey> {
  if (cachedEncryptionKey?.secret === secret) return cachedEncryptionKey.key;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`mytv-playback-resource-v1:${secret}`),
  );
  const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  cachedEncryptionKey = { secret, key };
  return key;
}

async function signPayload(payloadPart: string, secret: string): Promise<string> {
  const key = await getSigningKey(secret);
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(payloadPart)),
  );
  return bytesToBase64Url(signature);
}

function normalizeKind(value: unknown): PlaybackResourceKind {
  return value === "hls" || value === "progressive" ? value : "unknown";
}

function normalizeResourceMime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const mime = value.trim().toLowerCase();
  if (
    mime.length > 100
    || !/^(?:audio|video)\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime)
  ) return undefined;
  return mime;
}

function validateResourceUrl(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > MAX_RESOURCE_URL_LENGTH) {
    throw new HttpError(400, "invalid_resource", "上游资源地址无效");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, "invalid_resource", "上游资源地址无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpError(400, "invalid_resource", "上游资源地址无效");
  }
  return url.toString();
}

/**
 * AES-GCM encrypt `{url, headers, kind}` into a single base64url string
 * (`iv || ciphertext || tag`). Only allowlisted request headers are kept.
 */
export async function encryptResource(env: Env, resource: PlaybackResource): Promise<string> {
  const secret = requireEncryptionSecret(env);
  const url = validateResourceUrl(resource?.url);
  const mime = normalizeResourceMime(resource?.mime);
  const plaintext = encoder.encode(
    JSON.stringify({
      url,
      headers: sanitizeUpstreamHeaders(resource.headers),
      kind: normalizeKind(resource.kind),
      ...(mime ? { mime } : {}),
    }),
  );
  if (plaintext.byteLength > MAX_RESOURCE_PLAINTEXT_LENGTH) {
    throw new HttpError(400, "invalid_resource", "上游资源信息过大");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await getEncryptionKey(secret), plaintext),
  );
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return bytesToBase64Url(combined);
}

/** Decrypt and validate a resource produced by `encryptResource`. */
export async function decryptResource(env: Env, encrypted: string): Promise<PlaybackResource> {
  const secret = requireEncryptionSecret(env);
  if (
    typeof encrypted !== "string" ||
    !encrypted ||
    encrypted.length > MAX_ENCRYPTED_RESOURCE_LENGTH
  ) {
    throw invalidToken();
  }
  let combined: Uint8Array;
  try {
    combined = base64UrlToBytes(encrypted);
  } catch {
    throw invalidToken();
  }
  if (combined.length < 12 + 16) throw invalidToken();
  let plaintext: ArrayBuffer;
  try {
    // Copy into fresh ArrayBuffer-backed views: Web Crypto's BufferSource type
    // does not accept the shared-ArrayBuffer-typed slices from the helper.
    const iv = new Uint8Array(combined.subarray(0, 12));
    const ciphertext = new Uint8Array(combined.subarray(12));
    plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      await getEncryptionKey(secret),
      ciphertext,
    );
  } catch {
    throw invalidToken();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw invalidToken();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalidToken();
  const obj = parsed as Record<string, unknown>;
  let url: string;
  try {
    url = validateResourceUrl(obj.url);
  } catch {
    throw invalidToken();
  }
  const mime = normalizeResourceMime(obj.mime);
  return {
    url,
    headers: sanitizeUpstreamHeaders(obj.headers),
    kind: normalizeKind(obj.kind),
    ...(mime ? { mime } : {}),
  };
}

/**
 * Sign a new playback token. Expiry is `min(now + ttl, session.expiresAt)` so
 * a token can never outlive the login session that created it.
 */
export async function createPlaybackToken(
  env: Env,
  input: CreatePlaybackTokenInput,
): Promise<SignedPlaybackToken> {
  const signingSecret = requireSigningSecret(env);
  requireEncryptionSecret(env);
  const now = input.now ?? Date.now();
  const ttlMs = input.ttlMs ?? (input.kind === "top" ? TOP_TOKEN_TTL_MS : CHILD_TOKEN_TTL_MS);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new HttpError(400, "invalid_token_ttl", "播放凭据有效期无效");
  }
  if (!Number.isFinite(input.sessionExpiresAt) || input.sessionExpiresAt <= now) {
    throw new HttpError(401, "session_expired", "登录已过期，请重新登录");
  }
  if (
    input.grantId !== undefined &&
    input.privacyGrantId !== undefined &&
    input.grantId !== input.privacyGrantId
  ) {
    throw new HttpError(400, "invalid_token_input", "播放凭据参数无效");
  }
  const grantId = input.grantId ?? input.privacyGrantId;
  if (
    !input.userId ||
    !input.sessionHash ||
    !input.leaseId ||
    !input.versionId ||
    !Number.isInteger(input.channelIndex) ||
    input.channelIndex < 0 ||
    !Number.isInteger(input.lineIndex) ||
    input.lineIndex < 0 ||
    (input.kind !== "top" && input.kind !== "child") ||
    (grantId !== undefined && (
      typeof grantId !== "string" ||
      !grantId ||
      grantId.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(grantId)
    ))
  ) {
    throw new HttpError(400, "invalid_token_input", "播放凭据参数无效");
  }

  const expiresAt = Math.min(now + ttlMs, input.sessionExpiresAt);
  // Never put the raw grant_id in a client-readable token payload: derive an
  // irreversible binding from it with the server-only signing secret.
  const pg = grantId ? await derivePrivacyGrantBinding(env, grantId) : undefined;
  const r = await encryptResource(env, input.resource);
  const payload: PlaybackTokenPayload = {
    v: 1,
    uid: input.userId,
    sid: input.sessionHash,
    lid: input.leaseId,
    sv: input.versionId,
    ci: input.channelIndex,
    li: input.lineIndex,
    k: input.kind,
    rk: normalizeKind(input.resource?.kind),
    exp: expiresAt,
    ...(pg ? { pg } : {}),
    r,
  };
  const payloadPart = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signaturePart = await signPayload(payloadPart, signingSecret);
  return { token: `${payloadPart}.${signaturePart}`, expiresAt };
}

function parsePayload(value: unknown): PlaybackTokenPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidToken();
  const obj = value as Record<string, unknown>;
  const isNonEmptyString = (v: unknown): v is string =>
    typeof v === "string" && v.length > 0 && v.length <= 512;
  if (obj.v !== 1) throw invalidToken();
  // `pg` is the current field and carries the HMAC-derived grant binding.
  // Accept the earlier signed `pid` spelling as an alias during rollout; child
  // tokens re-minted by the proxy always use `pg`.
  const rawGrantIds = [obj.pg, obj.pid].filter(value => value !== undefined);
  if (rawGrantIds.length > 0) {
    if (rawGrantIds.some(value =>
      !isNonEmptyString(value) ||
      value.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(value)
    )) throw invalidToken();
    if (rawGrantIds.length === 2 && rawGrantIds[0] !== rawGrantIds[1]) {
      throw invalidToken();
    }
  }
  const grantBinding = typeof obj.pg === "string" ? obj.pg : typeof obj.pid === "string" ? obj.pid : undefined;
  if (
    !isNonEmptyString(obj.uid) ||
    !isNonEmptyString(obj.sid) ||
    !isNonEmptyString(obj.lid) ||
    !isNonEmptyString(obj.sv) ||
    !Number.isInteger(obj.ci) ||
    (obj.ci as number) < 0 ||
    !Number.isInteger(obj.li) ||
    (obj.li as number) < 0 ||
    (obj.k !== "top" && obj.k !== "child") ||
    (obj.rk !== "hls" && obj.rk !== "progressive" && obj.rk !== "unknown") ||
    typeof obj.exp !== "number" ||
    !Number.isFinite(obj.exp) ||
    typeof obj.r !== "string" ||
    !obj.r ||
    obj.r.length > MAX_ENCRYPTED_RESOURCE_LENGTH
  ) {
    throw invalidToken();
  }
  return {
    v: 1,
    uid: obj.uid,
    sid: obj.sid,
    lid: obj.lid,
    sv: obj.sv,
    ci: obj.ci as number,
    li: obj.li as number,
    k: obj.k,
    rk: obj.rk,
    exp: obj.exp,
    ...(grantBinding ? { pg: grantBinding } : {}),
    r: obj.r,
  };
}

/**
 * Verify a token's HMAC (timing-safely), format, and expiry, then decrypt its
 * embedded upstream resource.
 *
 * Throws HttpError 503 when either secret is missing, 403 `token_expired`
 * after expiry, and 403 `invalid_token` for malformed/tampered tokens.
 */
export async function verifyPlaybackToken(
  env: Env,
  token: string,
): Promise<VerifiedPlaybackToken> {
  const signingSecret = requireSigningSecret(env);
  requireEncryptionSecret(env);
  if (typeof token !== "string" || !token || token.length > MAX_TOKEN_LENGTH) {
    throw invalidToken();
  }
  const parts = token.split(".");
  if (parts.length !== 2) throw invalidToken();
  const [payloadPart, signaturePart] = parts;
  if (
    !BASE64URL_PATTERN.test(payloadPart) ||
    !BASE64URL_PATTERN.test(signaturePart) ||
    signaturePart.length > 128
  ) {
    throw invalidToken();
  }
  let suppliedSignature: Uint8Array;
  try {
    suppliedSignature = base64UrlToBytes(signaturePart);
  } catch {
    throw invalidToken();
  }
  const expectedSignature = base64UrlToBytes(await signPayload(payloadPart, signingSecret));
  if (
    suppliedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(suppliedSignature, expectedSignature)
  ) {
    throw invalidToken();
  }

  let payloadBytes: Uint8Array;
  let rawPayload: unknown;
  try {
    payloadBytes = base64UrlToBytes(payloadPart);
    rawPayload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes));
  } catch {
    throw invalidToken();
  }
  const payload = parsePayload(rawPayload);
  if (payload.exp <= Date.now()) {
    throw new HttpError(403, "token_expired", "播放地址已过期，请重新获取播放地址");
  }
  const resource = await decryptResource(env, payload.r);
  return { payload, resource };
}
