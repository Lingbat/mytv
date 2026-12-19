# v1 Architecture & Implementation Contract

This file is the working contract for the Cloudflare live-TV web app. The
product requirements are in [`handoff/Cloudflare网页版-v1-交接.md`](handoff/Cloudflare网页版-v1-交接.md).

## Runtime

- Cloudflare Pages project (`mytv-live`), advanced mode `_worker.js`: built from
  `src/worker/index.ts` by `scripts/build-pages.mjs`
- Static SPA: `public/index.html` + `public/assets/app.js` + `styles.css` +
  local `hls.js`
- D1 binding: `DB`
- Static-assets binding: `ASSETS`
- Secrets: `SETUP_CODE`, `SIGNING_SECRET`, `ENCRYPTION_SECRET`
- `_worker.js` handles `/api/*` and `/p/*`; every other URL falls back to
  the Pages `ASSETS` binding with SPA fallback. `public/_headers` still applies.
- `wrangler.jsonc` is the Pages project config; the legacy Worker config is
  preserved separately as `wrangler.worker.jsonc`.

No raw upstream URL may be sent to the browser, included in a public channel
list, or placed in `public/`. The default M3U lives in `src/data/` only.

## Shared modules (owned by lead)

- `src/worker/env.ts` — `Env`
- `src/worker/types.ts` — DB/public types and `toPublicUser`
- `src/worker/lib/crypto.ts` — base64url, hashing, HMAC, timing-safe helpers
- `src/worker/lib/http.ts` — JSON/errors, safe JSON body reader, cookies,
  same-origin check
- `src/worker/lib/session.ts` — cookie session lookup, admin guard, CSRF guard,
  session creation/revocation
- `src/worker/lib/settings.ts` — settings defaults/read/validated update
- `src/worker/lib/audit.ts` — `writeAudit(...)` helper
- `migrations/0001_init.sql` — D1 schema

Route modules return `Response | null`; `null` means the pathname is not theirs.
The lead will dispatch in `src/worker/index.ts`.

## API contract

All JSON errors use `{ "error": { "code": "...", "message": "...", "details"?: ... } }`.
State-changing protected APIs require `X-CSRF-Token` equal to the session's
`csrf_token` (the SPA obtains it from `/api/me` or the login/setup response).
Auth is an HttpOnly `mytv_session` cookie and the session row in D1.

### Auth (module `routes/auth.ts`, exported `authRoutes(request, env, pathname)`)

- `GET /api/auth/setup-status` (public) → `{setupRequired: boolean}`
- `POST /api/auth/setup` (public, body `{setupCode, username, password}`) →
  creates first admin only when there are zero users; verifies
  `SETUP_CODE` timing-safely; 503 if secret missing; 409 if already setup;
  sets cookie and returns `{user, csrfToken, expiresAt}`.
- `POST /api/auth/login` (public, `{username, password}`) → validates and
  creates a fresh session; generic 401 on bad credentials; rate-limited with
  429; sets cookie and returns `{user, csrfToken, expiresAt}`.
- `POST /api/auth/logout` (auth + CSRF, no body) → 200 `{ok:true}`, clears
  cookie and revokes that session + its leases.
- `GET /api/me` (auth) → `{user, csrfToken, expiresAt}`.

Use PBKDF2-SHA256 with a random 16-byte salt and **100,000 iterations** —
Cloudflare Workers WebCrypto supports at most 100,000 PBKDF2 iterations. Do not
raise this limit based on local Node/Wrangler results; keep the dummy timing hash
at the same iteration count. A corrupted/higher-iteration stored hash must be
rejected rather than passed to `deriveBits` at the edge.
Store hash format: `pbkdf2_sha256$<iterations>$<salt-b64url>$<hash-b64url>`.
Never log passwords or hashes. Reject empty users, role other than
`admin|user`, passwords shorter than 12 or longer than 128.

### Users/admin (module `routes/admin-users.ts`, exported `adminUsersRoutes(request, env, pathname)`)

- `GET /api/admin/users` → `{users: Array<PublicUser & {activeSessions:number}>}`
- `POST /api/admin/users` body `{username, password, role}` → 201 `{user}`
- `PATCH /api/admin/users/:id` body `{disabled?: boolean, role?: "admin"|"user"}`
  → 200 `{user}`. Reject disabling/demoting the last enabled admin. Any
  disable/role change revokes that user's sessions and leases immediately.
- `POST /api/admin/users/:id/reset-password` body `{password}` → 200
  `{ok:true}`. Revokes all sessions and leases for the target user.
- `GET /api/admin/settings` → `{settings: AppSettings, usage: {day,
  globalRequests, perUser: [{userId, username, requests}], activeLeases}}`
- `PATCH /api/admin/settings` partial `AppSettings` → 200 `{settings}`.
- `GET /api/admin/audit?limit=50` → `{entries: [{id, actorId, actorName?,
  action, targetType, targetId, detail, createdAt}]}`.
- Everything under `/api/admin/*` requires role `admin` from D1 on each
  request, not just a hidden UI.
- Audit actions: `user.create`, `user.disable`, `user.enable`, `user.role`,
  `user.reset_password`, `source.create`, `source.update`,
  `source.refresh`, `source.content`, `source.default`, `settings.update`.
  The sources module writes its own source audit entries.

### Live catalog and sources

Module `routes/live.ts`, exported `liveRoutes(request, env, pathname)`:

- `GET /api/live/sources` (auth) → `{sources:[{id,name,priority,isDefault,
  channelCount,versionId}], defaultSourceId: string|null}`. Only enabled
  live sources; default first then priority asc, createdAt.
- `GET /api/live/catalog?sourceId=` (auth) → default enabled source when
  omitted. Response `{source:{id,name,versionId,channelCount}, groups:[{name,
  count}], channels:[{id,group,name,title,logo,lineCount,lineKinds}]}`.
  `id` is the opaque server-side `source_channels.id`
  (`<versionId>:<channelIndex>`); no URLs/headers may be returned.
  `lineKinds` is an array of `"hls" | "progressive" | "unknown"` hints.
  Before querying, call `ensureDefaultSource(env)` so the built-in 431-channel
  source exists after migrations.

Module `routes/sources.ts`, exported `sourcesRoutes(request, env, pathname)`:

- `GET /api/admin/sources` → admin list with metadata and recent versions:
  `{sources:[{id,type,adapter,name,inputKind,remoteUrl,enabled,priority,
  isDefault,versionId,channelCount,urlCount,lastStatus,lastError,createdAt,
  updatedAt,versions:[{id,format,sha256,channelCount,urlCount,createdAt}]}]}`.
  Do NOT return snapshot text.
- `POST /api/admin/sources/preview` body `{name?, inputKind, remoteUrl?,
  text?}` → validate & parse, return `{format, channelCount, urlCount,
  groups:[{name,count}], warnings, sample:[{group,title,lineCount}]}`.
  No upstream URLs in the response.
- `POST /api/admin/sources` body `{name,type,inputKind,remoteUrl?,text?,
  enabled?,priority?,isDefault?}`. Only `type:"live"` is supported in v1;
  `type:"vod"` must be rejected with 501 and a clear message. For
  `inputKind:"url"`, fetch remote safely; for `text`/`upload`, use text.
  Create source + version + content + channels atomically enough, enforce a
  single default, and return 201 with the admin source DTO.
- `PATCH /api/admin/sources/:id` metadata `{name?,enabled?,priority?,isDefault?}`.
  Priority integer 0..10,000. Enforce one enabled default source; if the
  current default is disabled, promote the next enabled source if any.
  Return updated admin source DTO.
- `POST /api/admin/sources/:id/refresh` (`inputKind:"url"`) re-fetch remote,
  parse, save a new version and make it active.
- `PUT /api/admin/sources/:id/content` body `{text}` replaces text/upload
  source content with a new version.
- Optional helpful: `GET /api/admin/sources/:id/versions` (versions metadata).

Parser module `lib/playlist.ts` (owned by sources agent):

- Accepts UTF-8 M3U/TXT up to 1 MiB (reject larger, empty, HTML/binary/non-text,
  too few channels).
- M3U: groups from `group-title`; names from `tvg-name` or title after the last
  comma; `tvg-logo`; multiple URLs per channel with `#EXTVLCOPT:http-user-agent`
  and `http-referrer` mapped to headers; merge duplicate group+name entries as
  lines. Normalize CRLF/BOM.
- TXT: `group,#genre#` followed by `title,url[,url...]`; group `未知` when
  missing; ignore malformed lines with a warning.
- Keep a reasonable channel limit (e.g. 10,000) and line cap (e.g. 20).
- Line `kind`: `"hls"` for `.m3u8` path, `"progressive"` for common media
  paths, `"unknown"` otherwise. Only HLS is guaranteed by the v1 player.
- `fetch` for import: only http/https; reject localhost, loopback, link-local,
  RFC1918/private IPv4/IPv6, `.local`, `.internal`, IP-literal reserved
  ranges, credentials in URL, and non-standard unsupported schemes. If
  possible resolve hostnames with DNS-over-HTTPS before fetch; follow at most
  3 redirects with the same validation, timeout ≈12s, max 1 MiB.
- The default seed is `src/data/default-source.ts` exported
  `DEFAULT_SOURCE_M3U` (431 channels). `ensureDefaultSource(env)` inserts
  `id:"src_default"`, version e.g. `ver_default_v1`, content + channels once;
  it must not overwrite an admin's later changes.

### Playback & proxy

Modules owned by proxy agent:

- `lib/token.ts`: HMAC-SHA256 signed proxy tokens; AES-GCM encrypt target URLs
  and headers so clients cannot see upstream addresses. Payload includes
  version, user id, session hash, lease id, source version, channel index,
  line index, expiry, and encrypted resource. Base64url; verify HMAC
  timing-safely.
- `routes/playback.ts`: `playbackRoutes(request, env, pathname)`.
  - `POST /api/play` (auth + CSRF) body `{channelId, lineIndex?, leaseId?}`.
    Validate against D1 `source_channels` + enabled live source/current
    version. Enforce proxy switch, settings `maxConcurrent`/daily budgets
    (the proxy increments counters; signing checks them too), and
    update/reuse lease if `leaseId` belongs to this user/session; otherwise
    create a lease if active leases < maxConcurrent. Return
    `{leaseId,lineIndex,lineCount,kind,url,expiresAt}` where `url` is
    same-origin `/p/<token>` and `kind` is the line hint. Do not accept
    arbitrary URLs.
  - `POST /api/play/stop` (auth + CSRF) `{leaseId}` → delete own lease; 200
    `{ok:true}`.
  - Throws `HttpError` 401/403/404/409/429 with readable Chinese messages.
- `routes/proxy.ts`: `proxyRoutes(request, env, pathname)` for `/p/:token`.
  - Verify token signature + expiry + token user == cookie session user.
    Check current session/user not disabled, lease active, proxy enabled.
  - Enforce daily budgets: check/increment `usage_daily` per authenticated
    proxy request. A readable 429 response when exceeded. Token expiry for
    top-level play URLs should be short (suggest 60 min) and for rewritten
    nested resources 5 min. The frontend may renew the top-level URL before
    expiry; logout/disable/password-reset immediately invalidates via session
    and lease checks.
  - Only allow GET/HEAD. Fetch upstream via `fetch`, pass through `Range` and
    set upstream headers from the encrypted resource (UA/Referer etc.), follow
    redirects but use `response.url` as base for relative m3u8 rewriting.
  - If playlist (m3u8 content-type or body starts `#EXTM3U` or URL path
    `.m3u8`), read bounded text, rewrite every URI:
    non-comment URIs, `#EXT-X-KEY:URI=`, `#EXT-X-MAP:URI=`,
    `#EXT-X-MEDIA:URI=`, `#EXT-X-I-FRAME-STREAM-INF:URI=`, and stream
    variant lines. Resolve relative paths against final upstream URL and sign
    each child through `/p/<child-token>`. Keep other tags/comments.
  - If not playlist, stream body straight through (never buffer whole media
    segments), forward `Range`, `Content-Range`, `Content-Type`,
    `Accept-Ranges`, `Content-Length` when safe; add `Cache-Control: no-store`.
  - Never accept a target URL from the query/path other than encrypted signed
    token. Responses should not include upstream URL in headers/body/error.

Secrets:

- `SIGNING_SECRET` (required): HMAC key.
- `ENCRYPTION_SECRET` (required): derive 256-bit AES-GCM key (HKDF/SHA-256);
  never expose.

### Playback lease / anti-abuse defaults

- `settings` defaults: proxyEnabled=true, maxConcurrent=2,
  dailyGlobalLimit=90000, dailyUserLimit=50000.
- lease idle expiry ~120000 ms; each valid proxy request can extend it;
  `play/stop` removes it. On new play with a live leaseId, reuse the slot.
- `usage_daily(day UTC, user_id, requests)` increments per proxy request.
- Disabled user / reset password deletes sessions and leases.

## Frontend contract (public/)

Single-page vanilla JS app with hash-free History API paths:
`/login`, `/setup`, `/live`, `/admin`; static assets fallback to `index.html`.
Use `hls.js` from `assets/vendor/hls.min.js` (global `Hls`).

- On load: `GET /api/auth/setup-status`; if no users show setup form.
  Otherwise `GET /api/me`; 401 → login. `/admin` only for role admin.
- All API calls include same-origin cookie automatically; state-changing calls
  add `X-CSRF-Token` from memory (from login/setup/me response). Never put
  tokens in localStorage. On 401 go to login.
- Live page: enabled sources from `/api/live/sources`; default selected;
  catalog from `/api/live/catalog`; group sidebar/tabs, channel list/grid,
  search by title/name/group; mouse click starts playback.
- Fallback: channel has `lineCount`; try line 0; on hls error/failure call
  `/api/play` for next line. A channel with no playable line shows a clear
  Chinese message. Non-HLS lines should not be presented as supported; native
  `<video>` attempt only for obvious MP4/WebM, otherwise clear error.
- Player controls: play/pause, volume, mute, fullscreen; cleanup Hls instance
  and call `/api/play/stop` on channel switch/unload. Re-sign top-level URL
  before token expiry by re-calling `/api/play` with same leaseId/channel.
- Favorites & preferences in localStorage with namespaced schema version:
  favorite channel keys should survive source version changes (use
  `${group}::${title}`), plus last source, last channel, volume/muted. Show
  note that storage is per browser/profile and not synced Mac↔Windows.
- Admin page: user list/create, enable/disable, change role, reset password;
  source list with channels/status/versions, add via URL/text/file, preview
  before save, enable/disable/default/priority, refresh; settings with proxy
  on/off, max concurrent, daily limits; audit log. `vod` tab/label “点播（即将
 上线）”; type field reserved, v1 only live import.
- CSS: clean dark, responsive, obvious focus states, mouse-first. No external
  CDN requests required. Keep HTML/CSS/JS small and dependency-free.

## Testing/acceptance (lead + QA)

Unit: playlist parser, HLS URI rewriter, token tamper/expiry, SSRF guard,
password hashing, settings validation. Integration: Wrangler local D1 + HTTP
flows (setup/login/admin/users/source import/catalog/play/proxy), admin role
server-enforced, disabled user session revocation, default source 431
channels, signed URL and anti-open-proxy checks, budgets/concurrency.

Deployment: use `wrangler deploy --temporary` if no Cloudflare login exists;
create D1, apply migrations, set secrets, deploy, run live checks, return URL
and claim URL (60-minute window). Never commit secrets.
