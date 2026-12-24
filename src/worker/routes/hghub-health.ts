import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAdmin, requireCsrf } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { derivePrivacyGrantBinding } from "../lib/privacy-binding";

const PATH = "/api/admin/hghub/health";
const BRIDGE_URL = "https://hghub.internal/v1/diagnose";
const REQUEST_LIMIT = 4096;
const RESPONSE_LIMIT = 64 * 1024;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const REVISION_PATTERN = /^[A-Za-z0-9._:-]{0,256}$/;
const HOST_PATTERN = /^(?=.{1,253}$)(?!.*\.\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}$/;
const STAGES = ["home", "categories", "list", "detail", "resolve", "ready"] as const;
const CODES = ["ok", "timeout", "busy", "empty", "unsupported", "host_not_allowed", "unsafe_address", "dns_failed", "source_failed", "no_home", "stale"] as const;

type Stage = (typeof STAGES)[number];
type Code = (typeof CODES)[number];
type RecordValue = Record<string, unknown>;

function invalidRequest(): HttpError {
  return new HttpError(400, "invalid_hghub_health_request", "HGhub 健康检测请求无效");
}

function invalidResponse(): HttpError {
  return new HttpError(502, "hghub_health_invalid_response", "HGhub 健康检测服务返回的数据无效");
}

function unavailable(): HttpError {
  return new HttpError(502, "hghub_health_unavailable", "HGhub 健康检测服务暂时不可用");
}

function record(value: unknown, error: () => HttpError): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw error();
  return value as RecordValue;
}

function exactKeys(value: RecordValue, required: readonly string[], error: () => HttpError): void {
  const allowed = new Set(required);
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !allowed.has(key))) throw error();
}

function boundedText(value: unknown, max: number, error: () => HttpError, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0) || value.length > max || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw error();
  return value;
}

function requestBody(value: unknown): { body: RecordValue; privateSpace: boolean } {
  const body = record(value, invalidRequest);
  const keys = Object.keys(body);
  if (!Object.hasOwn(body, "id") || !Object.hasOwn(body, "revision") || keys.some((key) => key !== "id" && key !== "revision" && key !== "space")) throw invalidRequest();
  const privateSpace = body.space === "private";
  if (body.space !== undefined && !privateSpace) throw invalidRequest();
  const id = boundedText(body.id, 64, invalidRequest);
  const revision = boundedText(body.revision, 256, invalidRequest, true);
  if (!ID_PATTERN.test(id) || !REVISION_PATTERN.test(revision)) throw invalidRequest();
  return { body, privateSpace };
}

function asStage(value: unknown): Stage {
  if (typeof value !== "string" || !(STAGES as readonly string[]).includes(value)) throw invalidResponse();
  return value as Stage;
}

function asCode(value: unknown): Code {
  if (typeof value !== "string" || !(CODES as readonly string[]).includes(value)) throw invalidResponse();
  return value as Code;
}

function asCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10_000) throw invalidResponse();
  return value;
}

function asElapsed(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 120_000) throw invalidResponse();
  return value;
}

function publicHost(value: unknown): string {
  if (typeof value !== "string" || value !== value.toLowerCase() || !HOST_PATTERN.test(value)) throw invalidResponse();
  return value;
}

function asSteps(value: unknown): Array<{ stage: Stage; ms: number }> {
  if (!Array.isArray(value) || value.length > STAGES.length) throw invalidResponse();
  let previous = -1;
  const seen = new Set<Stage>();
  return value.map((entry) => {
    const step = record(entry, invalidResponse);
    exactKeys(step, ["stage", "ms"], invalidResponse);
    const stage = asStage(step.stage);
    const ms = asElapsed(step.ms);
    const index = STAGES.indexOf(stage);
    if (seen.has(stage) || index <= previous) throw invalidResponse();
    seen.add(stage);
    previous = index;
    return { stage, ms };
  });
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") || 0);
  if (length > RESPONSE_LIMIT) {
    await response.body?.cancel().catch(() => {});
    throw invalidResponse();
  }
  if (!response.body) throw invalidResponse();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > RESPONSE_LIMIT) {
        await reader.cancel();
        throw invalidResponse();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalidResponse();
  }
}

function formatResponse(value: unknown): Record<string, unknown> {
  const result = record(value, invalidResponse);
  exactKeys(result, ["stage", "code", "elapsedMs", "items", "playlists", "steps", "candidates"], invalidResponse);
  const stage = asStage(result.stage);
  const code = asCode(result.code);
  const steps = asSteps(result.steps);
  const candidates = result.candidates;
  if (!Array.isArray(candidates) || candidates.length > 32) throw invalidResponse();
  const hosts = candidates.map(publicHost);
  if (new Set(hosts).size !== hosts.length) throw invalidResponse();
  if (stage === "ready" && (code !== "ok" || !steps.some((step) => step.stage === "resolve"))) throw invalidResponse();
  return {
    stage,
    code,
    elapsedMs: asElapsed(result.elapsedMs),
    items: asCount(result.items),
    playlists: asCount(result.playlists),
    steps,
    candidates: hosts,
  };
}

export async function hghubHealthRoutes(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== PATH) return null;
  requireMethod(request, ["POST"]);
  const auth = await requireAdmin(request, env);
  await requireCsrf(request, auth);
  const parsed = await readJson<unknown>(request, REQUEST_LIMIT);
  const input = requestBody(parsed);
  const grant = input.privateSpace ? await requirePrivateGrant(env, auth) : undefined;
  if (!env.HGHUB_BRIDGE) throw unavailable();
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json",
    "x-mytv-admin": "1",
    "x-mytv-catalog": "2",
    "x-mytv-user": auth.user.id,
  });
  if (grant !== undefined) headers.set("x-mytv-private-binding", await derivePrivacyGrantBinding(env, grant));
  let upstream: Response;
  try {
    upstream = await env.HGHUB_BRIDGE.fetch(new URL(BRIDGE_URL), {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify(input.body),
    });
  } catch {
    throw unavailable();
  }
  if (!upstream.ok || upstream.redirected) {
    await upstream.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const result = formatResponse(await readBoundedJson(upstream));
  if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
  return json(result);
}
