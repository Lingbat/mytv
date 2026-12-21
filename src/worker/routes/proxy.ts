import { assertSafeUrl } from "../lib/safe-fetch";
import {mediaPolicy,tsOffset} from "./vod";
import {childPath, proxyGrant} from "../lib/resource-path";
import { eligible, requestMedia } from "../lib/ip-media";
import type { Env } from "../env";
import { HttpError } from "../lib/http";
import { requireAuth } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { getSettings } from "../lib/settings";
import {
  bodyLooksLikePlaylist,
  buildUpstreamHeaders,
  guessMediaContentType,
  isClearlyMediaType,
  readTextLimited,
  sanitizeUpstreamHeaders,
} from "../lib/upstream";
import { rewriteHlsPlaylist } from "../lib/hls";
import { consumeDailyRequest, LEASE_IDLE_TTL_MS } from "../lib/playback-limits";
import {
  CHILD_TOKEN_TTL_MS,
  createPlaybackToken,
  verifyPlaybackToken,
  type PlaybackResourceKind,
} from "../lib/token";

/**
 * Same-origin playback proxy: `GET|HEAD /p/<token>`.
 *
 * The token is the only source of the upstream resource; no URL is accepted
 * from the path/query. HLS playlists are rewritten to fresh child tokens and
 * everything else is streamed straight through without buffering the body.
 */

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;

interface LeaseRow {
  id: string;
  user_id: string;
  session_hash: string;
  expires_at: number;
}

function upstreamUnavailable(): HttpError {
  return new HttpError(502, "upstream_unavailable", "上游线路暂不可用");
}

function invalidPlaylist(message = "上游返回的播放列表无效或为空"): HttpError {
  return new HttpError(502, "invalid_playlist", message);
}

function isClearlyPlaylistUrl(kind: PlaybackResourceKind, url: string): boolean {
  if (kind === "hls") return true;
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

/**
 * Handle a `/p/<token>` request. Throws HttpError for every failure; messages
 * are readable Chinese and never contain an upstream URL.
 */
export async function proxyRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  if (pathname !== "/p" && !pathname.startsWith("/p/")) return null;
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }
  const token = proxyGrant(pathname, request.url);
  if (!token || token.includes("/")) {
    throw new HttpError(404, "not_found", "播放地址不存在");
  }

  // 1. Live cookie session (also rejects disabled users and expired sessions).
  const auth = await requireAuth(request, env);

  // 2. Signed token: HMAC, expiry, and encrypted upstream resource.
  const { payload, resource } = await verifyPlaybackToken(env, token);
  if (pathname.startsWith("/p/media/") &&
      (payload.k !== "child" || pathname !== await childPath(payload.lid,resource.url))) {
    throw new HttpError(403,"resource_mismatch","播放路径无效");
  }
  if (payload.uid !== auth.user.id || payload.sid !== auth.sessionHash) {
    throw new HttpError(
      403,
      "token_mismatch",
      "播放凭据与当前登录状态不匹配，请重新获取播放地址",
    );
  }

  // 3. Lease must exist, belong to this user + session, and be live. Note the
  //    lease may have been repointed to another line/channel since signing
  //    (the SPA reuses one lease for fallback), so the token's sv/ci/li are
  //    informational here; session + lease + expiry still bound its lifetime.
  const now = Date.now();
  const [settings, lease] = await Promise.all([
    getSettings(env),
    env.DB.prepare(
    `SELECT id, user_id, session_hash, expires_at
     FROM playback_leases WHERE id = ? LIMIT 1`,
  )
    .bind(payload.lid)
    .first<LeaseRow>(),
  ]);
  if (
    !lease ||
    lease.user_id !== auth.user.id ||
    lease.session_hash !== auth.sessionHash ||
    Number(lease.expires_at) <= now
  ) {
    throw new HttpError(403, "lease_invalid", "播放会话已失效，请重新获取播放地址");
  }

  // 4. Re-check the live privacy grant on every top-level, child playlist,
  //    segment, key and HEAD request after session/token/lease validation.
  //    Locking, expiry or re-unlocking with a new grant immediately invalidates
  //    the old binding. Ordinary tokens without pg skip this path completely.
  let grantId: string | null = null;
  const privateMode = Boolean(payload.pg);
  if (privateMode) {
    if (!payload.sv.startsWith("vod:")) {
      throw new HttpError(403, "invalid_private_token", "隐私播放凭据无效");
    }
    // Compare the token's HMAC-derived binding against a fresh derivation of
    // the currently valid grant (timing-safe, no raw grant_id in tokens).
    grantId = await requirePrivateGrant(env, auth, payload.pg, { binding: true });
  }

  // 5. Admin proxy switch.
  if (!settings.proxyEnabled) {
    throw new HttpError(403, "proxy_disabled", "代理播放已被管理员关闭");
  }

  // Resolve the source policy before consuming quota or renewing the lease.
  // A private flag/rating change or a general source being disabled therefore
  // invalidates already-issued tokens without touching upstream.
  const vod = payload.sv.startsWith("vod:");
  const sourceKey = vod ? payload.sv.slice(4).split("-")[0] : "live";
  let allowed: ((url: URL) => boolean) | undefined;
  if (vod) {
    try {
      allowed = await mediaPolicy(sourceKey, env, privateMode);
    } catch (error) {
      if (error instanceof HttpError) {
        if (privateMode && error.status >= 400 && error.status < 500) {
          throw new HttpError(403, "private_source_locked", "隐私片源已锁定或不再开放");
        }
        if (!privateMode && [400, 403, 404].includes(error.status)) {
          throw new HttpError(403, "vod_source_locked", "点播片源已停用或不可用");
        }
      }
      throw error;
    }
  }

  // 6. Count and atomically enforce daily per-user + global budgets. Every
  //    valid proxy request (playlist, segment, key, HEAD) counts once.
  await consumeDailyRequest(env, auth.user.id, settings, now);

  // 7. Renew the idle lease on every valid request (never past session expiry).
  const renewedExpiresAt = Math.min(now + LEASE_IDLE_TTL_MS, auth.session.expires_at);
  const renewed = await env.DB.prepare(
    `UPDATE playback_leases SET last_seen_at = ?, expires_at = ?
     WHERE id = ? AND user_id = ? AND session_hash = ? AND expires_at > ?`,
  )
    .bind(now, renewedExpiresAt, payload.lid, auth.user.id, auth.sessionHash, now)
    .run();
  if ((renewed.meta.changes ?? 0) === 0) {
    throw new HttpError(403, "lease_invalid", "播放会话已失效，请重新获取播放地址");
  }

  // 8. Fetch upstream. Range is forwarded only for non-playlist resources so
  //    a partial playlist body can never be mistaken for a full one.
  const rangeHeader = isClearlyPlaylistUrl(resource.kind, resource.url)
    ? null
    : request.headers.get("range");
  const target = new URL(resource.url);

  const headers = buildUpstreamHeaders(resource.headers, rangeHeader);
  let upstream: Response;
  try {
    if (allowed && !allowed(target)) throw upstreamUnavailable();
    if (vod && /^[xyz]/.test(sourceKey)) await assertSafeUrl(target.href, true);
    upstream = await requestMedia(target, method, headers, allowed);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) throw error;
    // Safe diagnostics only: source key, hostname and error class. No token,
    // upstream URL, response body or user data.
    console.error("vod_media_fetch_failure", sourceKey, target.hostname, error instanceof Error ? error.name : "unknown");
    throw upstreamUnavailable();
  }
  if (!upstream.ok) {
    console.error("vod_media_http_failure", sourceKey, target.hostname, upstream.status);
    try {
      await upstream.body?.cancel();
    } catch {
      // Ignore cancellation errors on an error response.
    }
    throw upstreamUnavailable();
  }

  const finalUrlText = upstream.url || resource.url;
  let finalUrl: URL;
  try {
    finalUrl = new URL(finalUrlText);
  } catch {
    finalUrl = new URL(resource.url);
  }
  const contentType = upstream.headers.get("content-type") || "";

  // 8. Decide whether this is an HLS playlist. URL/content-type/kind are the
  //    cheap signals; otherwise peek at a tiny prefix (never the whole body).
  let isPlaylist =
    resource.kind === "hls" ||
    finalUrl.pathname.toLowerCase().endsWith(".m3u8") ||
    contentType.toLowerCase().includes("mpegurl");
  if (
    !isPlaylist &&
    method === "GET" &&
    upstream.body &&
    !isClearlyMediaType(contentType)
  ) {
    isPlaylist = await bodyLooksLikePlaylist(upstream);
  }

  if (isPlaylist) {
    const headers = new Headers();
    headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    headers.set("cache-control", "no-store");
    headers.set("x-content-type-options", "nosniff");
    if (method === "HEAD") {
      // No body to rewrite; report the playlist content type and length-less 200.
      return new Response(null, { status: 200, headers });
    }

    let text: string;
    try {
      text = await readTextLimited(upstream, MAX_PLAYLIST_BYTES);
    } catch {
      throw invalidPlaylist("上游返回的播放列表无效或过大");
    }
    if (!text.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
      throw invalidPlaylist();
    }

    // Keep live playlist refreshes on the same CDN after a load balancer redirect.
    const pin = payload.k === "top" && eligible(target) && eligible(finalUrl) &&
      target.origin !== finalUrl.origin && finalUrl.pathname.endsWith(".m3u8") &&
      /^#EXTINF:/m.test(text);
    if (pin) text = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n" + finalUrl.href + "\n";
    const childHeaders = sanitizeUpstreamHeaders(resource.headers);
    let rewritten: string;
    try {
      rewritten = await rewriteHlsPlaylist(
        text,
        finalUrl.toString(),
        async (resolvedUrl, kindHint) => {
          const child = await createPlaybackToken(env, {
            userId: payload.uid,
            sessionHash: payload.sid,
            leaseId: payload.lid,
            versionId: payload.sv,
            channelIndex: payload.ci,
            lineIndex: payload.li,
            sessionExpiresAt: auth.session.expires_at,
            ttlMs: vod || pin || (payload.k === "top" && kindHint === "hls") ? Math.max(1, payload.exp - Date.now()) : CHILD_TOKEN_TTL_MS,
            kind: "child",
            resource: {
              url: resolvedUrl,
              headers: childHeaders,
              kind: kindHint as PlaybackResourceKind,
            },
            ...(grantId ? { grantId } : {}),
          });
          return (await childPath(payload.lid,resolvedUrl)) + "?t=" + encodeURIComponent(child.token);
        },
      );
    } catch (error) {
      // Missing server secrets (503) and session expiry (401) must stay as-is;
      // a malformed/oversized child URI makes the upstream playlist invalid.
      if (error instanceof HttpError && (error.status === 503 || error.status === 401)) {
        throw error;
      }
      throw invalidPlaylist();
    }
    return new Response(rewritten, { status: 200, headers });
  }

  if(vod && method==="GET" && /\.jpe?g$/i.test(finalUrl.pathname) && upstream.status===200){
    const bytes=new Uint8Array(await upstream.arrayBuffer());
    const skip=tsOffset(bytes);
    if(!skip && bytes[0]!==71) throw upstreamUnavailable();
    return new Response(bytes.subarray(skip),{headers:{"Content-Type":"video/mp2t","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
  }
  // 9. Not a playlist: stream the upstream body untouched. Only a small
  //    allowlist of response headers is exposed; no upstream URL ever is.
  const out = new Headers();
  out.set("content-type", contentType || guessMediaContentType(finalUrl.pathname));
  out.set("cache-control", "no-store");
  out.set("x-content-type-options", "nosniff");
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) out.set("content-range", contentRange);
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (acceptRanges) out.set("accept-ranges", acceptRanges);
  // Content-Length is only safe when the body was not transformed/decoded.
  if (!upstream.headers.get("content-encoding")) {
    const contentLength = upstream.headers.get("content-length");
    if (contentLength && /^\d+$/.test(contentLength)) {
      out.set("content-length", contentLength);
    }
  }
  // HEAD responses never carry a body, regardless of what a (misbehaving)
  // upstream returned for the HEAD request.
  return new Response(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}
