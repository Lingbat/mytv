import { assertSafeUrl } from "../lib/safe-fetch";
import {mediaPolicy,tsOffset} from "./vod";
import {childPath, proxyGrant} from "../lib/resource-path";
import { eligible, requestMedia } from "../lib/ip-media";
import type { ProxyEgressObserver } from "../lib/ip-media";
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
import { hppMediaPolicy, type HppMediaPolicy } from "../lib/hpp-store";
import { hppUrlMatchesHost } from "../lib/hpp-net";
import { assertRadioPlaybackActive, RADIO_PLAYBACK_VERSION_PREFIX } from "../lib/radio-store";
import {
  MUSIC_PLAYBACK_VERSION_PREFIX,
  parseMusicPlaybackVersionId,
} from "../lib/music-store";
import {
  CHILD_TOKEN_TTL_MS,
  createPlaybackToken,
  HPP_PLAYBACK_VERSION_PREFIX,
  parseHppPlaybackVersionId,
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
const HPP_MEDIA_FETCH_TIMEOUT_MS = 12_000;
const JSON_SNIFF_BYTES = 64 * 1024;

interface LeaseRow {
  id: string;
  user_id: string;
  session_hash: string;
  version_id: string;
  expires_at: number;
}

function upstreamUnavailable(): HttpError {
  return new HttpError(502, "upstream_unavailable", "上游线路暂不可用");
}

function invalidPlaylist(message = "上游返回的播放列表无效或为空"): HttpError {
  return new HttpError(502, "invalid_playlist", message);
}

function hppPlaybackDenied(): HttpError {
  return new HttpError(403, "hpp_playback_not_allowed", "HPP 播放地址不再被当前插件策略允许");
}

function hppRedirectBlocked(): HttpError {
  return new HttpError(502, "hpp_redirect_blocked", "上游媒体返回重定向，已拒绝跟随");
}

async function fetchHppMedia(
  target: URL,
  method: string,
  headers: Headers,
  policy: HppMediaPolicy,
  egress?: ProxyEgressObserver | null,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HPP_MEDIA_FETCH_TIMEOUT_MS);
  try {
    let upstream: Response;
    const hop = egress?.beginHop();
    try {
      upstream = await fetch(target.toString(), {
        method,
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      hop?.complete(null);
      if (controller.signal.aborted) {
        throw new HttpError(504, "hpp_media_timeout", "上游媒体请求超时");
      }
      throw upstreamUnavailable();
    }
    if (hop) {
      if (method === "HEAD") {
        // HEAD has no body to forward; count a normal empty response as zero,
        // and treat any unexpected body as unobserved rather than guessing.
        hop.complete(upstream.body ? null : 0);
      } else {
        upstream = hop.observeResponse(upstream);
      }
    }

    const responseType = (upstream as { type?: string }).type;
    if (
      responseType === "opaqueredirect"
      || upstream.redirected
      || (upstream.status >= 300 && upstream.status < 400)
    ) {
      await upstream.body?.cancel().catch(() => {});
      throw hppRedirectBlocked();
    }

    // redirect:"manual" should make this identical. If a runtime/binding still
    // reports another final URL, re-check that actual URL and reject it.
    const reportedUrl = typeof upstream.url === "string" ? upstream.url : "";
    if (reportedUrl && reportedUrl !== target.href) {
      let actual: URL | null = null;
      try {
        actual = new URL(reportedUrl);
      } catch {
        actual = null;
      }
      let allowed = false;
      if (actual) {
        try {
          allowed = await policy(actual);
        } catch {
          allowed = false;
        }
      }
      await upstream.body?.cancel().catch(() => {});
      if (!allowed) throw hppPlaybackDenied();
      throw hppRedirectBlocked();
    }
    return upstream;
  } finally {
    clearTimeout(timer);
  }
}

async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The upstream body may already be disturbed or closed.
  }
}

function normalizedMediaType(value: string): string {
  return value.split(";")[0].trim().toLowerCase();
}

function isJsonMediaType(value: string): boolean {
  const type = normalizedMediaType(value);
  return type === "application/json" || /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(type);
}

/**
 * Peek at a clone so the caller's stream stays untouched. HLS content-steering
 * and interstitial asset-list files can be served with any content type; their
 * first non-whitespace byte is `{` or `[`. Only a tiny bounded prefix is read.
 */
async function bodyLooksLikeJson(response: Response): Promise<boolean> {
  if (!response.body) return false;
  let clone: Response;
  try {
    clone = response.clone();
  } catch {
    return false;
  }
  const reader = clone.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder("utf-8");
  let head = "";
  let consumed = 0;
  let finished = false;
  try {
    while (consumed < JSON_SNIFF_BYTES) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const take = value.subarray(0, Math.min(value.byteLength, JSON_SNIFF_BYTES - consumed));
      consumed += take.byteLength;
      head += decoder.decode(take, { stream: true });
      const first = head.replace(/^\uFEFF/, "").trimStart()[0];
      if (first) return first === "{" || first === "[";
    }
    head += decoder.decode();
    const first = head.replace(/^\uFEFF/, "").trimStart()[0];
    if (first) return first === "{" || first === "[";
    // A child response that starts with more than the sniff budget of pure
    // whitespace cannot be proven non-JSON; fail closed rather than streaming it.
    return consumed >= JSON_SNIFF_BYTES;
  } catch {
    return false;
  } finally {
    try {
      // Cloned streams in Undici can leave cancel() pending; do not block the
      // response on cleanup of the tee branch used only for this small peek.
      if (!finished) void reader.cancel().catch(() => {});
    } catch {
      // The clone may already be closed.
    }
  }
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
async function proxyRoutesInner(
  request: Request,
  env: Env,
  pathname: string,
  egress?: ProxyEgressObserver | null,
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
    `SELECT id, user_id, session_hash, version_id, expires_at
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
  //    the old pg. Ordinary tokens without pg skip this path completely.
  let grantId: string | null = null;
  const privateMode = Boolean(payload.pg);
  if (privateMode) {
    if (!payload.sv.startsWith("vod:")) {
      throw new HttpError(403, "invalid_private_token", "隐私播放凭据无效");
    }
    grantId = await requirePrivateGrant(env, auth, payload.pg, { binding: true });
  }

  // 5. Admin proxy switch.
  if (!settings.proxyEnabled) {
    throw new HttpError(403, "proxy_disabled", "代理播放已被管理员关闭");
  }

  // Resolve the source policy before consuming quota or renewing the lease.
  // A private flag/rating change or a general source being disabled therefore
  // invalidates already-issued tokens without touching upstream.
  const claimsRadio = payload.sv.startsWith(RADIO_PLAYBACK_VERSION_PREFIX);
  if (claimsRadio) {
    await assertRadioPlaybackActive(env, payload.sv, payload.ci, payload.li);
  }
  const claimsMusic = payload.sv.startsWith(MUSIC_PLAYBACK_VERSION_PREFIX);
  if (claimsMusic) {
    if (
      !parseMusicPlaybackVersionId(payload.sv)
      || payload.ci !== 0
      || payload.li !== 0
      || (payload.k === "top" && payload.rk === "unknown")
    ) {
      throw new HttpError(403, "invalid_music_token", "音乐播放凭据无效");
    }
  }
  const claimsHpp = payload.sv.startsWith(HPP_PLAYBACK_VERSION_PREFIX);
  const parsedHppId = claimsHpp ? parseHppPlaybackVersionId(payload.sv) : null;
  if (claimsHpp && !parsedHppId) {
    throw new HttpError(403, "invalid_hpp_token", "HPP 播放凭据无效");
  }
  const hppId = parsedHppId;
  const vod = !hppId && payload.sv.startsWith("vod:");
  const sourceKey = vod ? payload.sv.slice(4).split("-")[0] : "live";
  let allowed: ((url: URL) => boolean) | undefined;
  let hppPolicy: HppMediaPolicy | null = null;

  if (hppId) {
    // HPP tokens are strictly bound to their own lease version and never fall
    // through to VOD/live media resolution.
    if (
      lease.version_id !== payload.sv
      || payload.ci !== 0
      || payload.li !== 0
      || (payload.k === "top" && payload.rk === "unknown")
    ) {
      throw new HttpError(403, "invalid_hpp_token", "HPP 播放凭据无效");
    }
    const policy = await hppMediaPolicy(env, hppId);
    let permitted = false;
    try {
      permitted = await policy(new URL(resource.url));
    } catch {
      permitted = false;
    }
    if (!permitted) throw hppPlaybackDenied();
    hppPolicy = policy;
  } else {
    if (String(lease.version_id).startsWith(HPP_PLAYBACK_VERSION_PREFIX)) {
      throw new HttpError(403, "lease_invalid", "播放会话已失效，请重新获取播放地址");
    }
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
  if (hppId) {
    if (!hppPolicy) throw hppPlaybackDenied();
    try {
      upstream = await fetchHppMedia(target, method, headers, hppPolicy, egress);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw upstreamUnavailable();
    }
    if (upstream.status !== 200 && upstream.status !== 206) {
      console.error("hpp_media_http_failure", hppId, upstream.status);
      try {
        await upstream.body?.cancel();
      } catch {
        // Ignore cancellation errors on an error response.
      }
      throw upstreamUnavailable();
    }
  } else {
    try {
      if (allowed && !allowed(target)) throw upstreamUnavailable();
      if (vod && /^[xyz]/.test(sourceKey)) await assertSafeUrl(target.href, true);
      upstream = await requestMedia(target, method, headers, allowed, egress);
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
  }

  const finalUrlText = hppId ? target.href : (upstream.url || resource.url);
  let finalUrl: URL;
  try {
    finalUrl = new URL(finalUrlText);
  } catch {
    finalUrl = new URL(resource.url);
  }
  const contentType = upstream.headers.get("content-type") || "";
  // A media grant cannot serve active web documents from the application origin.
  if ((hppId || claimsMusic) && /(?:html|javascript|ecmascript|svg|xml)/i.test(contentType)) {
    await discardResponseBody(upstream);
    throw upstreamUnavailable();
  }
  const jsonMediaType = isJsonMediaType(contentType);
  // Content steering and interstitial asset lists are fetched as JSON by
  // hls.js. They contain second-order URLs (RELOAD-URI, HOST,
  // PER-VARIANT-URIS, ASSETS[].URI) and must never be forwarded through a
  // token proxy. Reject by MIME type, or by a JSON body prefix on any HLS /
  // private manifest subresource (including mislabelled or extensionless URLs).
  // Known playlists go through the bounded #EXTM3U reader below. Cloning
  // their stream for the prefix sniff would pull past the byte cap.
  const sniffJsonBody =
    resource.kind !== "hls" &&
    !finalUrl.pathname.toLowerCase().endsWith(".m3u8") &&
    !contentType.toLowerCase().includes("mpegurl") &&
    !jsonMediaType &&
    method === "GET" &&
    Boolean(upstream.body) &&
    (privateMode || payload.k === "child");
  if (
    jsonMediaType ||
    (sniffJsonBody && (await bodyLooksLikeJson(upstream)))
  ) {
    await discardResponseBody(upstream);
    throw new HttpError(502, "unsupported_hls_json", "上游返回了不支持的关联数据");
  }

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
          if (hppId) {
            let childUrl: URL;
            try {
              childUrl = new URL(resolvedUrl);
            } catch {
              throw new Error("invalid_hpp_child_url");
            }
            if (!hppUrlMatchesHost(childUrl, target.hostname)) {
              throw new Error("hpp_child_host_not_allowed");
            }
          }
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
  out.set("content-type", resource.mime || contentType || guessMediaContentType(finalUrl.pathname));
  if (hppId || claimsMusic) out.set("content-security-policy", "default-src 'none'; sandbox");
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

export async function proxyRoutes(
  request: Request,
  env: Env,
  pathname: string,
  observer?: ProxyEgressObserver,
): Promise<Response | null> {
  if (pathname !== "/p" && !pathname.startsWith("/p/")) return null;
  // Optional observer is injected only by the isolated pilot Worker. The
  // normal Worker passes no observer, so no collector runs on this path.
  const egress = observer ?? null;
  try {
    return await proxyRoutesInner(request, env, pathname, egress);
  } catch (error) {
    // Only record a pre-egress block when no real outbound attempt happened.
    // Upstream 4xx/5xx, redirects and HEAD are accounted for at each fetch hop.
    egress?.blockBeforeEgress();
    throw error;
  }
}
