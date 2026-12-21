import type { Env } from "../env";
import { AI_ENDPOINT, getAiConfig } from "./ai";
import { HttpError } from "./http";
import {
  CONFIG_SECRET_MIN_LENGTH,
  decryptIntegrationSecret,
  getConfigSecret,
} from "./integration-secrets";

/**
 * MyTV 2.5 管理员集成配置（AI 供应商 / TMDB 凭据）的共享逻辑。
 *
 * 数据分布：
 *   - ai_providers 表：id、name、base_url、model、api_key_cipher、created_by/at、updated_by/at。
 *   - settings 表（UPSERT）：tmdb_access_token_cipher / tmdb_api_key_cipher / ai_active_provider_id。
 *
 * 安全约定：
 *   - 明文 key / token 只作为局部变量短暂存在，永不进入响应、审计、日志或错误消息。
 *   - 对外状态只暴露布尔值 hasApiKey/adminReadToken 等；密文同样不返回。
 *   - 管理员配置（哪怕无法解密）优先于旧 env；只有“没有管理员配置”时才回退 env，
 *     避免解密故障时静默用错另一套凭据。DB 查询失败/缺表属于“读不到管理员配置”，
 *     为兼容旧部署与旧测试会安全回退 env。
 *   - 删除/取消激活当前 AI 供应商会清空 active，不自动选择下一个；此时运行时按
 *     “无 active”回退旧 env（若已配置），否则 AI 不可用。
 */

export const TMDB_TOKEN_SETTING = "tmdb_access_token_cipher";
export const TMDB_API_KEY_SETTING = "tmdb_api_key_cipher";
export const AI_ACTIVE_SETTING = "ai_active_provider_id";

export const INTEGRATION_NAME_MAX = 60;
export const INTEGRATION_BASE_URL_MAX = 500;
export const INTEGRATION_MODEL_MAX = 120;
export const INTEGRATION_API_KEY_MAX = 4000;

export type IntegrationSource = "admin" | "env" | "none";
export type ConfiguredSource = "admin" | "env" | "none";

export interface TmdbIntegrationStatus {
  configured: boolean;
  source: IntegrationSource;
  adminReadToken: boolean;
  adminApiKey: boolean;
  envReadToken: boolean;
  envApiKey: boolean;
  /** 存在管理员密文但无法解密（CONFIG_SECRET 缺失/过短/不匹配或数据损坏）。 */
  decryptError: boolean;
}

export interface PublicAiProvider {
  id: string;
  name: string;
  baseUrl: string;
  chatUrl: string;
  model: string;
  hasApiKey: boolean;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AiIntegrationStatus {
  configured: boolean;
  source: IntegrationSource;
  envConfigured: boolean;
  activeProviderId: string | null;
  providers: PublicAiProvider[];
  /** 当前 active 供应商的 key 密文存在但无法解密。 */
  decryptError: boolean;
}

export interface IntegrationsStatus {
  configSecretReady: boolean;
  tmdb: TmdbIntegrationStatus;
  ai: AiIntegrationStatus;
  /** 稳定的机器可读提示码，例如 config_secret_missing、tmdb_admin_decrypt_failed。 */
  warnings: string[];
}

/** 与 tmdb.ts 的函数参数结构兼容（可直接传给 tmdbLookup / createAiTmdbToolkit）。 */
export interface ResolvedTmdbCredentials {
  TMDB_READ_ACCESS_TOKEN?: string;
  TMDB_API_KEY?: string;
  source: ConfiguredSource;
  decryptError: boolean;
}

export interface ResolvedAiConfig {
  apiKey: string;
  model: string;
  endpoint: string;
  providerId?: string;
  source: "admin" | "env";
}

export interface AiProviderRow {
  id: string;
  name: string;
  base_url: string;
  model: string;
  api_key_cipher: string | null;
  created_by: string | null;
  created_at: number;
  updated_by: string | null;
  updated_at: number;
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function charCount(value: string): number {
  return [...value].length;
}

function badRequest(code: string, message: string): HttpError {
  return new HttpError(400, code, message);
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function pushWarning(list: string[], code: string): void {
  if (!list.includes(code)) list.push(code);
}

/* ------------------------------ 字段校验 ------------------------------ */

export function normalizeProviderName(value: unknown): string {
  if (typeof value !== "string") throw badRequest("invalid_name", "供应商名称必须为字符串");
  if (CONTROL_CHARS.test(value)) throw badRequest("invalid_name", "供应商名称不能包含控制字符");
  const text = value.trim();
  const chars = charCount(text);
  if (chars < 1 || chars > INTEGRATION_NAME_MAX) {
    throw badRequest("invalid_name", `供应商名称需为 1–${INTEGRATION_NAME_MAX} 个字符`);
  }
  return text;
}

export function normalizeModel(value: unknown): string {
  if (typeof value !== "string") throw badRequest("invalid_model", "模型名称必须为字符串");
  if (CONTROL_CHARS.test(value)) throw badRequest("invalid_model", "模型名称不能包含控制字符");
  const text = value.trim();
  const chars = charCount(text);
  if (chars < 1 || chars > INTEGRATION_MODEL_MAX) {
    throw badRequest("invalid_model", `模型名称需为 1–${INTEGRATION_MODEL_MAX} 个字符`);
  }
  return text;
}

/**
 * 校验并规范化 AI 供应商 baseUrl：
 *   - 仅 http/https；不能内嵌用户名/密码；
 *   - 拒绝 query（包括只有 "?"）与 hash（包括只有 "#"）；
 *   - 去掉路径末尾的 "/"；根路径规范为 origin（无尾斜杠）。
 */
export function normalizeAiBaseUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw badRequest("invalid_base_url", "baseUrl 必须为 http/https 地址");
  }
  if (CONTROL_CHARS.test(value)) {
    throw badRequest("invalid_base_url", "baseUrl 不能包含控制字符");
  }
  const text = value.trim();
  if (text.length < 1 || text.length > INTEGRATION_BASE_URL_MAX) {
    throw badRequest("invalid_base_url", `baseUrl 需为 1–${INTEGRATION_BASE_URL_MAX} 个字符`);
  }
  if (text.includes("?") || text.includes("#")) {
    throw badRequest("invalid_base_url", "baseUrl 不能包含查询参数或片段");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw badRequest("invalid_base_url", "baseUrl 不是合法的 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw badRequest("invalid_base_url", "baseUrl 仅支持 http 或 https");
  }
  if (url.username !== "" || url.password !== "") {
    throw badRequest("invalid_base_url", "baseUrl 不能包含用户名或密码");
  }
  if (!url.hostname) throw badRequest("invalid_base_url", "baseUrl 缺少主机名");
  const pathname = url.pathname.replace(/\/+$/, "");
  return url.origin + pathname;
}

/**
 * 由已规范化的 baseUrl 推导 OpenAI Chat Completions 兼容地址：
 * pathname 以 /chat/completions 结尾则保持，否则追加 /chat/completions。
 *   https://api.deepseek.com        -> https://api.deepseek.com/chat/completions
 *   https://api.openai.com/v1       -> https://api.openai.com/v1/chat/completions
 *   https://host/v1/chat/completions -> 保持
 */
export function chatUrlFromBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  let pathname = url.pathname.replace(/\/+$/, "");
  if (!pathname.endsWith("/chat/completions")) pathname = `${pathname}/chat/completions`;
  return `${url.origin}${pathname}`;
}

/** 读取一个可选凭据字符串：空字符串/仅空白 -> ""（表示保持原值）；非法抛 400。 */
function readSecretInput(value: unknown, code: string, label: string): string {
  if (typeof value !== "string") {
    throw badRequest(code, `${label} 必须为字符串`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw badRequest(code, `${label} 不能包含控制字符`);
  }
  const text = value.trim();
  if (charCount(text) > INTEGRATION_API_KEY_MAX) {
    throw badRequest(code, `${label} 最多 ${INTEGRATION_API_KEY_MAX} 个字符`);
  }
  return text;
}

export interface TmdbPatchInput {
  set: Array<{ field: "readAccessToken" | "apiKey"; value: string }>;
  clear: Array<"readAccessToken" | "apiKey">;
  touched: boolean;
}

/** 解析 PATCH /api/admin/integrations/tmdb 请求体（纯函数）。未知字段忽略。 */
export function parseTmdbPatch(body: unknown): TmdbPatchInput {
  if (!isRecord(body)) throw badRequest("invalid_request", "请求内容无效");
  const out: TmdbPatchInput = { set: [], clear: [], touched: false };

  const handle = (
    field: "readAccessToken" | "apiKey",
    clearKey: "clearReadAccessToken" | "clearApiKey",
    code: string,
    label: string,
  ): void => {
    let next = "";
    if (body[field] !== undefined) {
      out.touched = true;
      next = readSecretInput(body[field], code, label);
    }
    let clear = false;
    if (body[clearKey] !== undefined) {
      out.touched = true;
      if (typeof body[clearKey] !== "boolean") {
        throw badRequest("invalid_clear_flag", `${clearKey} 必须为布尔值`);
      }
      clear = body[clearKey] === true;
    }
    if (clear && next !== "") {
      throw badRequest("conflicting_update", `不能同时设置和清除 ${field}`);
    }
    if (clear) out.clear.push(field);
    else if (next !== "") out.set.push({ field, value: next });
  };

  handle("readAccessToken", "clearReadAccessToken", "invalid_read_access_token", "readAccessToken");
  handle("apiKey", "clearApiKey", "invalid_tmdb_api_key", "apiKey");
  if (!out.touched) throw badRequest("invalid_request", "缺少要更新的字段");
  return out;
}

export interface ProviderCreateInput {
  name: string;
  baseUrl: string;
  model: string;
  /** null = 不设置 key（允许无鉴权端点）。 */
  apiKey: string | null;
}

export function parseProviderCreate(body: unknown): ProviderCreateInput {
  if (!isRecord(body)) throw badRequest("invalid_request", "请求内容无效");
  const name = normalizeProviderName(body.name);
  const baseUrl = normalizeAiBaseUrl(body.baseUrl);
  const model = normalizeModel(body.model);
  let apiKey: string | null = null;
  if (body.apiKey !== undefined) {
    const key = readSecretInput(body.apiKey, "invalid_api_key", "apiKey");
    if (key !== "") apiKey = key;
  }
  return { name, baseUrl, model, apiKey };
}

export interface ProviderPatchInput {
  name?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: { kind: "set"; value: string } | { kind: "clear" };
  active?: boolean;
  touched: boolean;
}

/** 解析 PATCH /api/admin/integrations/ai/providers/:id 请求体（纯函数）。未知字段忽略。 */
export function parseProviderPatch(body: unknown): ProviderPatchInput {
  if (!isRecord(body)) throw badRequest("invalid_request", "请求内容无效");
  const out: ProviderPatchInput = { touched: false };
  if (body.name !== undefined) {
    out.touched = true;
    out.name = normalizeProviderName(body.name);
  }
  if (body.baseUrl !== undefined) {
    out.touched = true;
    out.baseUrl = normalizeAiBaseUrl(body.baseUrl);
  }
  if (body.model !== undefined) {
    out.touched = true;
    out.model = normalizeModel(body.model);
  }
  let apiKey = "";
  if (body.apiKey !== undefined) {
    out.touched = true;
    apiKey = readSecretInput(body.apiKey, "invalid_api_key", "apiKey");
  }
  let clear = false;
  if (body.clearApiKey !== undefined) {
    out.touched = true;
    if (typeof body.clearApiKey !== "boolean") {
      throw badRequest("invalid_clear_flag", "clearApiKey 必须为布尔值");
    }
    clear = body.clearApiKey === true;
  }
  if (clear && apiKey !== "") {
    throw badRequest("conflicting_update", "不能同时设置和清除 apiKey");
  }
  if (clear) out.apiKey = { kind: "clear" };
  else if (apiKey !== "") out.apiKey = { kind: "set", value: apiKey };
  if (body.active !== undefined) {
    out.touched = true;
    if (typeof body.active !== "boolean") {
      throw badRequest("invalid_active", "active 必须为布尔值");
    }
    out.active = body.active;
  }
  if (!out.touched) throw badRequest("invalid_request", "缺少要更新的字段");
  return out;
}

/* ------------------------------ D1 读写辅助 ------------------------------ */

async function readSettings(env: Env, keys: readonly string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (keys.length === 0) return map;
  const placeholders = keys.map(() => "?").join(",");
  const result = await env.DB.prepare(
    `SELECT key, value FROM settings WHERE key IN (${placeholders})`,
  )
    .bind(...keys)
    .all<{ key: string; value: string }>();
  for (const row of result.results ?? []) {
    if (typeof row?.key === "string" && typeof row.value === "string") map.set(row.key, row.value);
  }
  return map;
}

/** UPSERT 一个 settings 行并记录 updated_by / updated_at（写接口在认证与 CSRF 后调用）。 */
export async function upsertIntegrationSetting(
  env: Env,
  key: string,
  value: string,
  actorId: string | null,
  now: number = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  )
    .bind(key, value, actorId, now)
    .run();
}

export async function deleteIntegrationSetting(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

export async function listAiProviders(env: Env): Promise<AiProviderRow[]> {
  const result = await env.DB.prepare(
    `SELECT id, name, base_url, model, api_key_cipher,
            created_by, created_at, updated_by, updated_at
       FROM ai_providers
      ORDER BY created_at ASC, id ASC`,
  ).all<AiProviderRow>();
  return result.results ?? [];
}

export async function getAiProvider(env: Env, id: string): Promise<AiProviderRow | null> {
  return env.DB.prepare(
    `SELECT id, name, base_url, model, api_key_cipher,
            created_by, created_at, updated_by, updated_at
       FROM ai_providers
      WHERE id = ? LIMIT 1`,
  )
    .bind(id)
    .first<AiProviderRow>();
}

/** 读当前 active 供应商 id；DB 错误向上抛（写接口需要知道真实状态）。 */
export async function readActiveProviderId(env: Env): Promise<string | null> {
  const map = await readSettings(env, [AI_ACTIVE_SETTING]);
  return nonEmpty(map.get(AI_ACTIVE_SETTING)) || null;
}

export function hasApiKeyCipher(row: Pick<AiProviderRow, "api_key_cipher">): boolean {
  return typeof row.api_key_cipher === "string" && row.api_key_cipher.trim() !== "";
}

/** 转成对外可返回的供应商对象；只有 hasApiKey 布尔值，没有 key 或密文。 */
export function publicAiProvider(
  row: AiProviderRow,
  activeProviderId: string | null,
): PublicAiProvider {
  let chatUrl = "";
  try {
    chatUrl = chatUrlFromBaseUrl(normalizeAiBaseUrl(row.base_url));
  } catch {
    chatUrl = "";
  }
  return {
    id: typeof row.id === "string" ? row.id : String(row.id ?? ""),
    name: typeof row.name === "string" ? row.name : "",
    baseUrl: typeof row.base_url === "string" ? row.base_url : "",
    chatUrl,
    model: typeof row.model === "string" ? row.model : "",
    hasApiKey: hasApiKeyCipher(row),
    active: activeProviderId !== null && row.id === activeProviderId,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

/* ------------------------------ 状态与解析 ------------------------------ */

async function buildTmdbStatus(
  env: Env,
  settings: Map<string, string>,
  secret: string | null,
  warnings: string[],
): Promise<TmdbIntegrationStatus> {
  const tokenCipher = nonEmpty(settings.get(TMDB_TOKEN_SETTING));
  const keyCipher = nonEmpty(settings.get(TMDB_API_KEY_SETTING));
  const envReadToken = nonEmpty(env.TMDB_READ_ACCESS_TOKEN) !== "";
  const envApiKey = nonEmpty(env.TMDB_API_KEY) !== "";
  const adminReadToken = tokenCipher !== "";
  const adminApiKey = keyCipher !== "";

  let configured = false;
  let decryptError = false;
  let source: IntegrationSource = "none";

  if (adminReadToken || adminApiKey) {
    source = "admin";
    if (!secret) {
      // 密文存在，但没有可用的 CONFIG_SECRET：无法解密，运行时按未配置处理。
      decryptError = true;
    } else {
      if (tokenCipher) {
        const value = await decryptIntegrationSecret(secret, tokenCipher);
        if (value === null) decryptError = true;
        else configured = true;
      }
      if (keyCipher) {
        const value = await decryptIntegrationSecret(secret, keyCipher);
        if (value === null) decryptError = true;
        else configured = true;
      }
    }
    if (decryptError) pushWarning(warnings, "tmdb_admin_decrypt_failed");
  } else if (envReadToken || envApiKey) {
    source = "env";
    configured = true;
  }

  return {
    configured,
    source,
    adminReadToken,
    adminApiKey,
    envReadToken,
    envApiKey,
    decryptError,
  };
}

/**
 * GET /api/admin/integrations 的完整状态对象。
 * 即使 CONFIG_SECRET 未配置也可调用：只读状态，不解出任何明文。
 */
export async function getIntegrationsStatus(env: Env): Promise<IntegrationsStatus> {
  const secret = getConfigSecret(env);
  const secretReady = secret !== null;
  const warnings: string[] = [];
  if (!secretReady) warnings.push("config_secret_missing");

  const settings = await readSettings(env, [
    TMDB_TOKEN_SETTING,
    TMDB_API_KEY_SETTING,
    AI_ACTIVE_SETTING,
  ]);
  const tmdb = await buildTmdbStatus(env, settings, secret, warnings);

  const envConfigured = getAiConfig(env) !== null;
  const activeProviderId = nonEmpty(settings.get(AI_ACTIVE_SETTING)) || null;

  let rows: AiProviderRow[] | null = null;
  try {
    rows = await listAiProviders(env);
  } catch {
    rows = null;
    pushWarning(warnings, "ai_providers_unavailable");
  }

  let decryptError = false;
  let configured = false;
  let source: IntegrationSource = "none";

  if (activeProviderId) {
    source = "admin";
    const activeRow = rows ? rows.find((row) => row.id === activeProviderId) ?? null : null;
    if (rows && !activeRow) pushWarning(warnings, "ai_active_provider_missing");
    if (activeRow) {
      let valid = true;
      try {
        normalizeAiBaseUrl(activeRow.base_url);
        normalizeModel(activeRow.model);
      } catch {
        valid = false;
      }
      if (!valid) {
        pushWarning(warnings, "ai_active_provider_invalid");
      } else if (!hasApiKeyCipher(activeRow)) {
        // key 可选：无鉴权的本地/自建 API 也是有效配置。
        configured = true;
      } else if (!secret) {
        decryptError = true;
      } else {
        const value = await decryptIntegrationSecret(secret, activeRow.api_key_cipher);
        if (value === null) {
          decryptError = true;
          pushWarning(warnings, "ai_active_decrypt_failed");
        } else {
          configured = true;
        }
      }
    }
  } else if (envConfigured) {
    source = "env";
    configured = true;
  }

  return {
    configSecretReady: secretReady,
    tmdb,
    ai: {
      configured,
      source,
      envConfigured,
      activeProviderId,
      providers: (rows ?? []).map((row) => publicAiProvider(row, activeProviderId)),
      decryptError,
    },
    warnings,
  };
}

function envTmdbCredentials(env: Env): ResolvedTmdbCredentials {
  const token = typeof env.TMDB_READ_ACCESS_TOKEN === "string" ? env.TMDB_READ_ACCESS_TOKEN : "";
  const key = typeof env.TMDB_API_KEY === "string" ? env.TMDB_API_KEY : "";
  const hasAny = token.trim() !== "" || key.trim() !== "";
  return {
    TMDB_READ_ACCESS_TOKEN: token,
    TMDB_API_KEY: key,
    source: hasAny ? "env" : "none",
    decryptError: false,
  };
}

/**
 * 运行时 TMDB 凭据解析：
 *   1. settings 中存在管理员密文 -> 只用管理员配置（解密失败按未配置，不回退 env）；
 *   2. 没有管理员密文 -> 旧 TMDB_READ_ACCESS_TOKEN / TMDB_API_KEY env；
 *   3. DB 查询失败/缺表（读不到 settings）-> 安全回退 env，兼容旧测试与未迁移部署。
 * 返回对象同时兼容 Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">。
 */
export async function resolveTmdbCredentials(env: Env): Promise<ResolvedTmdbCredentials> {
  let settings: Map<string, string>;
  try {
    settings = await readSettings(env, [TMDB_TOKEN_SETTING, TMDB_API_KEY_SETTING]);
  } catch {
    return envTmdbCredentials(env);
  }

  const tokenCipher = nonEmpty(settings.get(TMDB_TOKEN_SETTING));
  const keyCipher = nonEmpty(settings.get(TMDB_API_KEY_SETTING));
  if (!tokenCipher && !keyCipher) return envTmdbCredentials(env);

  const secret = getConfigSecret(env);
  let token = "";
  let key = "";
  let decryptError = false;
  if (!secret) {
    decryptError = true;
  } else {
    if (tokenCipher) {
      const value = await decryptIntegrationSecret(secret, tokenCipher);
      if (value === null) decryptError = true;
      else token = value;
    }
    if (keyCipher) {
      const value = await decryptIntegrationSecret(secret, keyCipher);
      if (value === null) decryptError = true;
      else key = value;
    }
  }
  return {
    TMDB_READ_ACCESS_TOKEN: token,
    TMDB_API_KEY: key,
    source: "admin",
    decryptError,
  };
}

/**
 * 把一条 ai_providers 行解析成可用的 AI 配置；任何校验/解密失败都返回 null
 * （调用方据此按不可用处理，绝不回退旧 env）。
 */
async function resolveProviderRow(env: Env, row: AiProviderRow): Promise<ResolvedAiConfig | null> {
  let baseUrl: string;
  let model: string;
  try {
    baseUrl = normalizeAiBaseUrl(row.base_url);
    model = normalizeModel(row.model);
  } catch {
    return null;
  }
  let apiKey = "";
  if (hasApiKeyCipher(row)) {
    const secret = getConfigSecret(env);
    if (!secret) return null;
    const value = await decryptIntegrationSecret(secret, row.api_key_cipher);
    if (value === null) return null;
    apiKey = value;
  }
  return {
    apiKey,
    model,
    endpoint: chatUrlFromBaseUrl(baseUrl),
    providerId: row.id,
    source: "admin",
  };
}

/**
 * 运行时 AI 配置解析：
 *   1. settings.ai_active_provider_id 存在 -> 只读该供应商；
 *      - 供应商不存在、字段损坏或 key 无法解密 -> null（不可用，不回退 env）；
 *      - key 为空/未设置 -> 合法配置，apiKey 为 ""，调用时省略 Authorization。
 *   2. 没有 active 指针 -> 旧 DEEPSEEK_API_KEY / DEEPSEEK_MODEL（AI_ENDPOINT）；
 *   3. settings 查询失败/缺表 -> 回退旧 env（兼容旧部署与旧测试）。
 */
export async function resolveAiConfig(env: Env): Promise<ResolvedAiConfig | null> {
  let activeId: string | null = null;
  try {
    activeId = await readActiveProviderId(env);
  } catch {
    activeId = null;
  }

  if (activeId) {
    let row: AiProviderRow | null;
    try {
      row = await getAiProvider(env, activeId);
    } catch {
      return null;
    }
    if (!row) return null;
    return resolveProviderRow(env, row);
  }

  const legacy = getAiConfig(env);
  if (!legacy) return null;
  return {
    apiKey: legacy.apiKey,
    model: legacy.model,
    endpoint: AI_ENDPOINT,
    source: "env",
  };
}

export { CONFIG_SECRET_MIN_LENGTH };
