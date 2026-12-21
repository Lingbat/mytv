import type { Env } from "../env";
import { requireAdmin, requireCsrf } from "../lib/session";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { normalizeCandidate, normalizeCatalogUrl } from "../lib/vod-registry";
import { checkVod } from "../lib/vod-check";

export async function vodDiagnostics(request: Request, env: Env, path: string) {
  if (path !== "/api/admin/vod-sources/check") return null;
  requireMethod(request, ["POST"]);
  await requireCsrf(request, await requireAdmin(request, env));
  const parsed = await readJson<unknown>(request, 8192);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  const body = parsed as Record<string, unknown>;
  const keyword = typeof body.keyword === "string" ? body.keyword.trim() : "";
  if (!keyword || keyword.length > 50 || /[\x00-\x1f]/.test(keyword)) {
    throw new HttpError(400, "invalid_keyword", "请输入 1 到 50 个字符的检测关键词");
  }
  const discover = body.mediaHost === undefined || body.mediaHost === "";
  // Without explicit approval only inspect catalogue metadata. No media request.
  const candidate = discover
    ? { url: normalizeCatalogUrl(body.url), mediaHost: "" }
    : normalizeCandidate(body);
  return json(await checkVod({ ...candidate, keyword }));
}
