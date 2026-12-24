import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAdmin, requireCsrf } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { safeFetchText } from "../lib/safe-fetch";

const PATH = "/api/admin/hghub/distribution";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_CODE_BYTES = 2 * 1024 * 1024;
const MAX_ITEMS = 500;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

type Body = Record<string, unknown>;

function invalidRequest(): HttpError {
  return new HttpError(400, "invalid_hghub_distribution_request", "HGhub 分发预览请求无效");
}

function invalidDocument(): HttpError {
  return new HttpError(422, "invalid_hghub_distribution_document", "远程分发文档格式无效");
}

function unavailable(): HttpError {
  return new HttpError(502, "hghub_distribution_unavailable", "远程分发文档暂时不可用");
}

function asRecord(value: unknown): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidDocument();
  return value as Body;
}

function exactRequest(value: Body): { url: string; privateSpace: boolean } {
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "url" && key !== "space") || !Object.hasOwn(value, "url")) throw invalidRequest();
  const privateSpace = value.space === "private";
  if (value.space !== undefined && !privateSpace) throw invalidRequest();
  if (typeof value.url !== "string" || value.url.length === 0 || value.url.length > 2048 || /[\u0000-\u001f\u007f-\u009f]/.test(value.url)) {
    throw invalidRequest();
  }
  let target: URL;
  try {
    target = new URL(value.url);
  } catch {
    throw invalidRequest();
  }
  if (target.protocol !== "https:" || target.port || target.username || target.password || target.search || target.hash) throw invalidRequest();
  return { url: target.href, privateSpace };
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw invalidDocument();
  return value;
}

function pluginUrl(value: unknown, baseUrl: string): string {
  const raw = text(value, 2048);
  let resolved: URL;
  try {
    resolved = new URL(raw, baseUrl);
  } catch {
    throw invalidDocument();
  }
  if (resolved.protocol !== "https:" || resolved.port || resolved.username || resolved.password || resolved.search || resolved.hash) throw invalidDocument();
  return resolved.href;
}

function parseManifest(value: unknown, baseUrl: string, byteLength: number): { plugins: Array<{ id: string; name: string; version: string; url: string }> } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value as string);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, "plugins")) return null;
  if (byteLength > MAX_MANIFEST_BYTES) throw invalidDocument();
  const root = asRecord(parsed);
  if (!Array.isArray(root.plugins) || root.plugins.length > MAX_ITEMS) throw invalidDocument();
  const plugins = root.plugins.map((entry) => {
    const item = asRecord(entry);
    if (!Object.hasOwn(item, "id") || !Object.hasOwn(item, "name") || !Object.hasOwn(item, "version") || !Object.hasOwn(item, "url")) throw invalidDocument();
    const id = text(item.id, 128);
    if (!ID_PATTERN.test(id)) throw invalidDocument();
    return { id, name: text(item.name, 200), version: text(item.version, 100), url: pluginUrl(item.url, baseUrl) };
  });
  return { plugins };
}

export async function hghubDistributionRoutes(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== PATH) return null;
  requireMethod(request, ["POST"]);
  const auth = await requireAdmin(request, env);
  await requireCsrf(request, auth);
  if (!env.HGHUB_BRIDGE) throw unavailable();
  const parsed = await readJson<unknown>(request, 8192);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalidRequest();
  const input = exactRequest(parsed as Body);
  const grant = input.privateSpace ? await requirePrivateGrant(env, auth) : undefined;
  let fetched;
  try {
    fetched = await safeFetchText(input.url, { httpsOnly: true, maxBytes: MAX_CODE_BYTES, timeoutMs: 12_000 });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw unavailable();
  }
  if (fetched.encoding !== "utf-8") throw invalidDocument();
  const byteLength = new TextEncoder().encode(fetched.text).byteLength;
  if (byteLength > MAX_CODE_BYTES) throw invalidDocument();
  const baseUrl = fetched.finalUrl || input.url;
  const manifest = parseManifest(fetched.text, baseUrl, byteLength);
  const result = manifest ?? { code: fetched.text };
  if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
  return json(result, 200, { "cache-control": "no-store" });
}
