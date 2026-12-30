import type { Env } from "../env";
import type { AuthContext } from "../types";
import { writeAudit } from "../lib/audit";
import {
  assertSameOrigin,
  HttpError,
  json,
  readJson,
  requireMethod,
} from "../lib/http";
import { requireAdmin, requireCsrf } from "../lib/session";
import {
  AI_ACTIVE_SETTING,
  TMDB_API_KEY_SETTING,
  TMDB_TOKEN_SETTING,
  deleteIntegrationSetting,
  getAiProvider,
  getIntegrationsStatus,
  hasApiKeyCipher,
  parseProviderCreate,
  parseProviderPatch,
  parseTmdbPatch,
  publicAiProvider,
  readActiveProviderId,
  upsertIntegrationSetting,
  type AiProviderRow,
} from "../lib/integrations";
import {
  encryptIntegrationSecret,
  requireConfigSecret,
} from "../lib/integration-secrets";
import { getMusicResolverPluginStatus } from "../lib/music-store";
import { getHghubPluginStatus } from "./hghub";

/**
 * 管理员集成配置路由（全部要求管理员会话；写操作还要 CSRF + 同源）：
 *
 *   GET    /api/admin/integrations
 *   GET    /api/admin/integrations/plugin-status
 *   PATCH  /api/admin/integrations/tmdb
 *   POST   /api/admin/integrations/ai/providers
 *   PATCH  /api/admin/integrations/ai/providers/:id
 *   DELETE /api/admin/integrations/ai/providers/:id
 *
 * 未知路径返回 null（由上层转 404）；已拥有路径的其它方法抛 405。
 * 响应与审计从不包含 API key、TMDB token/key 或任何密文，只有 hasApiKey 等布尔状态。
 */

const ADMIN_BODY_LIMIT = 32_768;
const MAX_PROVIDER_ID_LENGTH = 200;

type IntegrationMatch =
  | { kind: "status" }
  | { kind: "plugin-status" }
  | { kind: "tmdb" }
  | { kind: "ai-providers" }
  | { kind: "ai-provider"; id: string };

function matchIntegrationPath(pathname: string): IntegrationMatch | null {
  if (pathname === "/api/admin/integrations") return { kind: "status" };
  if (pathname === "/api/admin/integrations/plugin-status") return { kind: "plugin-status" };
  if (pathname === "/api/admin/integrations/tmdb") return { kind: "tmdb" };
  if (pathname === "/api/admin/integrations/ai/providers") return { kind: "ai-providers" };

  const providerPrefix = "/api/admin/integrations/ai/providers/";
  if (pathname.startsWith(providerPrefix)) {
    const rest = pathname.slice(providerPrefix.length);
    if (rest === "" || rest.includes("/")) return null;
    let id: string;
    try {
      id = decodeURIComponent(rest);
    } catch {
      throw new HttpError(400, "invalid_path", "请求路径无效");
    }
    if (id === "" || id.length > MAX_PROVIDER_ID_LENGTH) return null;
    return { kind: "ai-provider", id };
  }
  return null;
}

function hasQuery(request: Request): boolean {
  try {
    return new URL(request.url).search.length > 0 || request.url.includes("?");
  } catch {
    return true;
  }
}

function tmdbSettingKey(field: "readAccessToken" | "apiKey"): string {
  return field === "readAccessToken" ? TMDB_TOKEN_SETTING : TMDB_API_KEY_SETTING;
}

/* -------------------------------------------------------------------------- */
/* TMDB                                                                       */
/* -------------------------------------------------------------------------- */

async function handlePatchTmdb(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const secret = requireConfigSecret(env);
  const patch = parseTmdbPatch(await readJson<unknown>(request, ADMIN_BODY_LIMIT));
  const now = Date.now();
  const setFields: string[] = [];
  const cleared: string[] = [];

  for (const entry of patch.set) {
    // 每次写入都用新随机 IV 重新加密；明文只存在于本次循环的局部变量。
    const cipher = await encryptIntegrationSecret(secret, entry.value);
    await upsertIntegrationSetting(env, tmdbSettingKey(entry.field), cipher, auth.user.id, now);
    setFields.push(entry.field);
  }
  for (const field of patch.clear) {
    await deleteIntegrationSetting(env, tmdbSettingKey(field));
    cleared.push(field);
  }

  if (setFields.length > 0 || cleared.length > 0) {
    // 只记录字段名，不记录值、密文或长度。
    await writeAudit(env, auth.user.id, "integrations.tmdb.update", "integrations", "tmdb", {
      fields: setFields,
      cleared,
    });
  }

  const status = await getIntegrationsStatus(env);
  return json({ ok: true, tmdb: status.tmdb });
}

/* -------------------------------------------------------------------------- */
/* AI providers                                                               */
/* -------------------------------------------------------------------------- */

type AiProviderResponse = {
  provider: ReturnType<typeof publicAiProvider>;
  ai: Awaited<ReturnType<typeof getIntegrationsStatus>>["ai"];
};

async function providerResponse(
  env: Env,
  row: AiProviderRow,
  activeProviderId: string | null,
): Promise<AiProviderResponse> {
  const status = await getIntegrationsStatus(env);
  return { provider: publicAiProvider(row, activeProviderId), ai: status.ai };
}

async function handleCreateProvider(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const secret = requireConfigSecret(env);
  const input = parseProviderCreate(await readJson<unknown>(request, ADMIN_BODY_LIMIT));
  const now = Date.now();
  const id = crypto.randomUUID();
  const cipher =
    input.apiKey === null ? null : await encryptIntegrationSecret(secret, input.apiKey);

  await env.DB.prepare(
    `INSERT INTO ai_providers
       (id, name, base_url, model, api_key_cipher, created_by, created_at, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, input.name, input.baseUrl, input.model, cipher, auth.user.id, now, auth.user.id, now)
    .run();

  // 第一个供应商自动设为 active；若 active 指针悬空（指向已不存在的行）也接管为 active。
  const currentActive = await readActiveProviderId(env);
  let activeId = currentActive;
  let autoActivated = false;
  if (!currentActive) {
    autoActivated = true;
  } else {
    const existing = await getAiProvider(env, currentActive);
    if (!existing) autoActivated = true;
  }
  if (autoActivated) {
    await upsertIntegrationSetting(env, AI_ACTIVE_SETTING, id, auth.user.id, now);
    activeId = id;
  }

  await writeAudit(env, auth.user.id, "integrations.ai.create", "integrations", id, {
    providerId: id,
    name: input.name,
    hasApiKey: input.apiKey !== null,
  });
  if (autoActivated) {
    await writeAudit(env, auth.user.id, "integrations.ai.activate", "integrations", id, {
      providerId: id,
      name: input.name,
      auto: true,
    });
  }

  const row: AiProviderRow = {
    id,
    name: input.name,
    base_url: input.baseUrl,
    model: input.model,
    api_key_cipher: cipher,
    created_by: auth.user.id,
    created_at: now,
    updated_by: auth.user.id,
    updated_at: now,
  };
  const payload = await providerResponse(env, row, activeId);
  return json({ ok: true, ...payload }, 201);
}

async function handleUpdateProvider(
  request: Request,
  env: Env,
  auth: AuthContext,
  id: string,
): Promise<Response> {
  const secret = requireConfigSecret(env);
  const patch = parseProviderPatch(await readJson<unknown>(request, ADMIN_BODY_LIMIT));
  const row = await getAiProvider(env, id);
  if (!row) throw new HttpError(404, "provider_not_found", "AI 供应商不存在");

  const now = Date.now();
  const nextName = patch.name ?? row.name;
  const nextBaseUrl = patch.baseUrl ?? row.base_url;
  const nextModel = patch.model ?? row.model;
  const fields: string[] = [];
  if (patch.name !== undefined && patch.name !== row.name) fields.push("name");
  if (patch.baseUrl !== undefined && patch.baseUrl !== row.base_url) fields.push("baseUrl");
  if (patch.model !== undefined && patch.model !== row.model) fields.push("model");

  let nextCipher: string | null = row.api_key_cipher ?? null;
  if (patch.apiKey?.kind === "set") {
    nextCipher = await encryptIntegrationSecret(secret, patch.apiKey.value);
    fields.push("apiKey");
  } else if (patch.apiKey?.kind === "clear") {
    if (hasApiKeyCipher(row)) fields.push("apiKey");
    nextCipher = null;
  }

  const currentActive = await readActiveProviderId(env);
  let activeChange: "activate" | "deactivate" | null = null;
  let nextActive = currentActive;
  if (patch.active === true && currentActive !== id) {
    activeChange = "activate";
    nextActive = id;
  } else if (patch.active === false && currentActive === id) {
    activeChange = "deactivate";
    nextActive = null;
  }

  if (fields.length > 0) {
    await env.DB.prepare(
      `UPDATE ai_providers
          SET name = ?, base_url = ?, model = ?, api_key_cipher = ?,
              updated_by = ?, updated_at = ?
        WHERE id = ?`,
    )
      .bind(nextName, nextBaseUrl, nextModel, nextCipher, auth.user.id, now, id)
      .run();
  }
  if (activeChange === "activate") {
    await upsertIntegrationSetting(env, AI_ACTIVE_SETTING, id, auth.user.id, now);
  } else if (activeChange === "deactivate") {
    await deleteIntegrationSetting(env, AI_ACTIVE_SETTING);
  }

  if (fields.length > 0) {
    // fields 只含字段名；不含 key、密文或 URL 值。
    await writeAudit(env, auth.user.id, "integrations.ai.update", "integrations", id, {
      providerId: id,
      name: nextName,
      fields,
      hasApiKey: nextCipher !== null && nextCipher !== "",
    });
  }
  if (activeChange === "activate") {
    await writeAudit(env, auth.user.id, "integrations.ai.activate", "integrations", id, {
      providerId: id,
      name: nextName,
    });
  } else if (activeChange === "deactivate") {
    await writeAudit(env, auth.user.id, "integrations.ai.deactivate", "integrations", id, {
      providerId: id,
      name: nextName,
    });
  }

  const updatedRow: AiProviderRow = {
    ...row,
    name: nextName,
    base_url: nextBaseUrl,
    model: nextModel,
    api_key_cipher: nextCipher,
    updated_by: fields.length > 0 ? auth.user.id : row.updated_by,
    updated_at: fields.length > 0 ? now : row.updated_at,
  };
  const payload = await providerResponse(env, updatedRow, nextActive);
  return json({ ok: true, ...payload });
}

async function handleDeleteProvider(
  env: Env,
  auth: AuthContext,
  id: string,
): Promise<Response> {
  // 删除也是写接口：CONFIG_SECRET 未配置/过短时同样返回 503 config_secret_missing。
  requireConfigSecret(env);
  const row = await getAiProvider(env, id);
  if (!row) throw new HttpError(404, "provider_not_found", "AI 供应商不存在");

  const currentActive = await readActiveProviderId(env);
  const wasActive = currentActive === id;
  await env.DB.prepare("DELETE FROM ai_providers WHERE id = ?").bind(id).run();
  if (wasActive) {
    // 不自动选择下一个：active 清空后运行时回退旧 env（若有），否则 AI 不可用。
    await deleteIntegrationSetting(env, AI_ACTIVE_SETTING);
  }

  await writeAudit(env, auth.user.id, "integrations.ai.delete", "integrations", id, {
    providerId: id,
    name: row.name,
    wasActive,
  });

  const status = await getIntegrationsStatus(env);
  return json({ ok: true, ai: status.ai });
}

/* -------------------------------------------------------------------------- */
/* Dispatcher                                                                 */
/* -------------------------------------------------------------------------- */

export async function adminIntegrationsRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const match = matchIntegrationPath(pathname);
  if (!match) return null;

  const method = request.method.toUpperCase();
  switch (match.kind) {
    case "status":
    case "plugin-status":
      requireMethod(request, ["GET"]);
      break;
    case "tmdb":
      requireMethod(request, ["PATCH"]);
      break;
    case "ai-providers":
      requireMethod(request, ["POST"]);
      break;
    case "ai-provider":
      requireMethod(request, ["PATCH", "DELETE"]);
      break;
  }

  // 管理员角色每次从 D1 重新读取；写操作额外要求会话 CSRF 与同源。
  const auth = await requireAdmin(request, env);
  if (method !== "GET") {
    await requireCsrf(request, auth);
    assertSameOrigin(request);
  }
  if (match.kind === "plugin-status" && hasQuery(request)) {
    throw new HttpError(400, "invalid_query", "接口不接受查询参数");
  }

  switch (match.kind) {
    case "status":
      return json(await getIntegrationsStatus(env));
    case "plugin-status":
      return json({
        lx: getMusicResolverPluginStatus(env),
        hghub: getHghubPluginStatus(env),
      });
    case "tmdb":
      return handlePatchTmdb(request, env, auth);
    case "ai-providers":
      return handleCreateProvider(request, env, auth);
    case "ai-provider":
      return method === "PATCH"
        ? handleUpdateProvider(request, env, auth, match.id)
        : handleDeleteProvider(env, auth, match.id);
  }
}
