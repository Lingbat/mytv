import type { Env } from "../env";
import { bytesToBase64Url, base64UrlToBytes } from "./crypto";
import { HttpError } from "./http";

/**
 * 管理员集成凭据（AI API key / TMDB token / TMDB API key）的静态加密。
 *
 * - 只使用 CONFIG_SECRET；与播放 token 的 ENCRYPTION_SECRET 完全独立。
 * - 密钥 = SHA-256("mytv-integration-secret-v1:" + CONFIG_SECRET.trim())，
 *   与 token.ts 使用的 "mytv-playback-resource-v1:" 域不同：即使两个环境变量
 *   被误配成同一个值，任一域的密文也不能用另一域的密钥解开。
 * - 每次加密使用新的 12 字节随机 IV；密文格式为 "v1:" + base64url(iv || ciphertext+tag)，
 *   版本前缀与 AAD 绑定，便于以后轮换算法。
 * - 解密失败（错误密钥、被篡改、未知版本、格式损坏）一律返回 null，绝不抛异常、
 *   绝不把密文或底层错误写进日志/响应。调用方按“未配置”处理。
 * - 本模块不读写 D1，也不对外返回明文；明文只存在于调用方的内存局部变量中。
 */

export const CONFIG_SECRET_MIN_LENGTH = 24;
export const INTEGRATION_CIPHER_VERSION = "v1";
/** 仅用于派生密钥的域分隔字符串（不是密钥）。 */
export const INTEGRATION_SECRET_DOMAIN = "mytv-integration-secret-v1:";

const CIPHER_PREFIX = `${INTEGRATION_CIPHER_VERSION}:`;
const AAD = new TextEncoder().encode("mytv-integration-secret-v1");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 与调用方写入校验的上限一致；读取时用于拒绝异常大的密文/明文。 */
export const INTEGRATION_SECRET_MAX_CHARS = 4000;
const MAX_CIPHER_TEXT_LENGTH = 32_768;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const BASE64URL_BODY = /^[A-Za-z0-9_-]+$/;

/** 返回 trim 后达到最小长度的 CONFIG_SECRET，否则 null（不区分“缺失”和“过短”）。 */
export function getConfigSecret(env: Pick<Env, "CONFIG_SECRET">): string | null {
  const raw = typeof env.CONFIG_SECRET === "string" ? env.CONFIG_SECRET.trim() : "";
  return raw.length >= CONFIG_SECRET_MIN_LENGTH ? raw : null;
}

export function isConfigSecretReady(env: Pick<Env, "CONFIG_SECRET">): boolean {
  return getConfigSecret(env) !== null;
}

/** 写接口需要 CONFIG_SECRET；缺失/过短时返回 503 与中文配置指引。 */
export function requireConfigSecret(env: Pick<Env, "CONFIG_SECRET">): string {
  const secret = getConfigSecret(env);
  if (!secret) {
    throw new HttpError(
      503,
      "config_secret_missing",
      `管理员集成配置需要环境变量 CONFIG_SECRET（至少 ${CONFIG_SECRET_MIN_LENGTH} 个字符）。请在 Cloudflare Pages 项目设置中添加 CONFIG_SECRET 后重新部署；本地开发请写入 .dev.vars。不要把密钥提交到仓库。`,
    );
  }
  return secret;
}

async function integrationKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(INTEGRATION_SECRET_DOMAIN + secret),
  );
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * 用 CONFIG_SECRET 派生出的 AES-GCM 密钥加密一个凭据。调用方需自行保证
 * plaintext 非空且已通过长度/控制字符校验。每次调用生成新的随机 IV。
 */
export async function encryptIntegrationSecret(
  secret: string,
  plaintext: string,
): Promise<string> {
  if (secret.length < CONFIG_SECRET_MIN_LENGTH) {
    throw new Error("integration secret unavailable");
  }
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: AAD },
      await integrationKey(secret),
      encoder.encode(plaintext),
    ),
  );
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return CIPHER_PREFIX + bytesToBase64Url(combined);
}

/** 解密一个 v1 密文；任何失败都返回 null（不抛错、不泄漏密文）。 */
export async function decryptIntegrationSecret(
  secret: string,
  stored: unknown,
): Promise<string | null> {
  if (secret.length < CONFIG_SECRET_MIN_LENGTH) return null;
  if (typeof stored !== "string" || stored.length > MAX_CIPHER_TEXT_LENGTH) return null;
  if (!stored.startsWith(CIPHER_PREFIX)) return null;
  const body = stored.slice(CIPHER_PREFIX.length);
  if (body.length < IV_BYTES + TAG_BYTES || !BASE64URL_BODY.test(body)) return null;

  let combined: Uint8Array;
  try {
    combined = base64UrlToBytes(body);
  } catch {
    return null;
  }
  if (combined.length < IV_BYTES + TAG_BYTES) return null;

  let plaintext: ArrayBuffer;
  try {
    const iv = new Uint8Array(combined.subarray(0, IV_BYTES));
    const ciphertext = new Uint8Array(combined.subarray(IV_BYTES));
    plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: AAD },
      await integrationKey(secret),
      ciphertext,
    );
  } catch {
    return null;
  }

  let text: string;
  try {
    text = decoder.decode(plaintext);
  } catch {
    return null;
  }
  // 写入校验保证明文为 1..4000 字符；空值/超限视为损坏，不当作可用凭据。
  if (text.length < 1 || text.length > INTEGRATION_SECRET_MAX_CHARS) return null;
  return text;
}
