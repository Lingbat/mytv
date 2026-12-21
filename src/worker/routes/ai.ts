import type { Env } from "../env";
import {
  AI_ANSWER_TIMEOUT_MS,
  AI_LIMITS,
  AI_SCOPE_TIMEOUT_MS,
  AiUpstreamError,
  aiDay,
  createAiTmdbToolkit,
  generateAiReply,
  getAiConfig,
  loadAiUserData,
  parseAiChatInput,
  recordAiTokenUsage,
  reserveAiQuota,
  secondsUntilNextAiDay,
  type AiFetch,
  type AiScopeCategory,
  type AiSourceEntry,
  type AiTmdbToolkit,
  type AiTokenUsage,
  type AiToolTraceEntry,
} from "../lib/ai";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";

/**
 * POST /api/ai/chat
 *
 * 请求：{ message: string, history?: {role:"user"|"assistant",content:string}[],
 *         context?: { route?: string, filmId?: string } }
 * 响应：{ reply, allowed, category, remaining, usage:{promptTokens,completionTokens},
 *         tools?: {name,ok}[], sources?: {name:"TMDB",tool}[] }
 * 错误统一为 { error: { code, message, details? } }，消息为中文、不含密钥或上游原文。
 */

const AI_REQUEST_MAX_BYTES = 64_000;

export interface AiRouteDeps {
  fetchImpl?: AiFetch;
  now?: () => number;
  scopeTimeoutMs?: number;
  answerTimeoutMs?: number;
  toolTimeoutMs?: number;
  /** 测试可注入的 TMDB 工具集合；undefined 时按 env 凭据自动创建。 */
  tmdbTools?: AiTmdbToolkit | null;
  tmdbFetch?: typeof fetch;
  tmdbTimeoutMs?: number;
}

function upstreamHttpError(error: AiUpstreamError): HttpError {
  switch (error.kind) {
    case "timeout":
      return new HttpError(504, "ai_timeout", "AI 助手响应超时，请稍后重试");
    case "busy":
      return new HttpError(503, "ai_busy", "AI 助手当前较忙，请稍后重试");
    case "config":
      return new HttpError(503, "ai_unavailable", "AI 助手暂时不可用，请稍后重试");
    case "empty":
      return new HttpError(502, "ai_empty_reply", "AI 助手暂时没有生成有效回答，请稍后重试");
    default:
      return new HttpError(502, "ai_upstream_error", "AI 助手暂时无法回答，请稍后重试");
  }
}

/** 供单元测试注入 fetch/时钟/超时；生产路由只传 request、env、pathname。 */
export async function handleAiChat(
  request: Request,
  env: Env,
  deps: AiRouteDeps = {},
): Promise<Response> {
  const auth = await requireAuth(request, env);
  await requireCsrf(request, auth);

  const body = await readJson<unknown>(request, AI_REQUEST_MAX_BYTES);
  const input = parseAiChatInput(body);

  const config = getAiConfig(env);
  if (!config) {
    throw new HttpError(503, "ai_unavailable", "AI 助手尚未配置，请联系管理员");
  }

  const nowMs = (deps.now ?? Date.now)();
  const day = aiDay(nowMs);
  // 在调用模型之前原子预占；拒绝、格式错误和上游失败都保留这一次计数。
  const quota = await reserveAiQuota(env.DB, {
    day,
    userId: auth.user.id,
    userLimit: AI_LIMITS.userPerDay,
    globalLimit: AI_LIMITS.globalPerDay,
  });
  if (!quota.reserved) {
    const scope = quota.scope ?? "user";
    const message =
      scope === "user"
        ? `今日你的 AI 助手使用次数已达上限（${AI_LIMITS.userPerDay} 次），请明天再试`
        : "今日 AI 助手总使用次数已达上限，请明天再试";
    return json(
      {
        error: {
          code: "ai_daily_limit",
          message,
          details: {
            scope,
            remaining: 0,
            userLimit: AI_LIMITS.userPerDay,
            globalLimit: AI_LIMITS.globalPerDay,
          },
        },
      },
      429,
      { "retry-after": String(secondsUntilNextAiDay(nowMs)) },
    );
  }
  const remaining = Math.max(0, AI_LIMITS.userPerDay - quota.used);

  // 只按会话中的 auth.user.id 读取当前用户自己的数据。
  const userData = await loadAiUserData(env.DB, auth.user.id);

  // 仅当配置了 TMDB 凭据时启用工具；无凭据/未配置时保持普通回答。
  const tmdbTools =
    deps.tmdbTools !== undefined
      ? deps.tmdbTools
      : createAiTmdbToolkit(env, {
          fetch: deps.tmdbFetch,
          timeoutMs: deps.tmdbTimeoutMs,
        });

  let result;
  try {
    result = await generateAiReply({
      apiKey: config.apiKey,
      model: config.model,
      input,
      userData,
      tmdbTools,
      deps: {
        fetchImpl: deps.fetchImpl,
        scopeTimeoutMs: deps.scopeTimeoutMs ?? AI_SCOPE_TIMEOUT_MS,
        answerTimeoutMs: deps.answerTimeoutMs ?? AI_ANSWER_TIMEOUT_MS,
        toolTimeoutMs: deps.toolTimeoutMs,
        now: deps.now,
      },
    });
  } catch (error) {
    if (error instanceof AiUpstreamError) throw upstreamHttpError(error);
    throw error;
  }

  // token 统计是尽力而为：请求已预占，回答已生成，不因统计写入失败而吞掉回答。
  try {
    await recordAiTokenUsage(env.DB, { day, userId: auth.user.id, usage: result.usage });
  } catch {
    // 不记录任何聊天内容、密钥或上游错误原文。
  }

  const payload: {
    reply: string;
    allowed: boolean;
    category: AiScopeCategory;
    remaining: number;
    usage: AiTokenUsage;
    tools?: AiToolTraceEntry[];
    sources?: AiSourceEntry[];
  } = {
    reply: result.reply,
    allowed: result.allowed,
    category: result.category,
    remaining,
    usage: {
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
    },
  };
  if (result.tools && result.tools.length > 0) payload.tools = result.tools;
  if (result.sources && result.sources.length > 0) payload.sources = result.sources;
  return json(payload);
}

export async function aiRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  if (pathname !== "/api/ai/chat") return null;
  requireMethod(request, ["POST"]);
  return handleAiChat(request, env);
}
