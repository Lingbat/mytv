#!/usr/bin/env node
/**
 * End-to-end smoke test against a running Wrangler dev server or a deployed
 * Worker. Requires a FRESH database with zero users (setupRequired=true).
 *
 *   SMOKE_BASE_URL=http://127.0.0.1:8787 \
 *   SMOKE_SETUP_CODE=... node scripts/smoke-test.mjs
 *
 * If SMOKE_SETUP_CODE is omitted, SETUP_CODE is read from .dev.vars.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const base = (process.env.SMOKE_BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");

async function loadSetupCode() {
  if (process.env.SMOKE_SETUP_CODE) return process.env.SMOKE_SETUP_CODE;
  const text = await readFile(new URL(".dev.vars", root), "utf8");
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("SETUP_CODE=")) return line.slice("SETUP_CODE=".length).trim();
  }
  throw new Error("SETUP_CODE missing from environment and .dev.vars");
}

const setupCode = await loadSetupCode();
const adminUsername = "smoke_admin";
const adminPassword =
  process.env.SMOKE_ADMIN_PASSWORD || `Smoke-${randomBytes(12).toString("base64url")}!`;
const viewerUsername = "smoke_viewer";
const viewerPassword = `Viewer-${randomBytes(12).toString("base64url")}!`;
const viewer2Username = "smoke_viewer2";
const viewer2Password = `Viewer2-${randomBytes(12).toString("base64url")}!`;
const newViewer2Password = `Viewer2b-${randomBytes(12).toString("base64url")}!`;

let cookies = new Map();
let csrfToken = "";
let user = null;
let stepNo = 0;

function log(message) {
  stepNo += 1;
  console.log(`[${String(stepNo).padStart(2, "0")}] ${message}`);
}

function rememberCookies(response) {
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")]
        : [];
  for (const cookie of setCookies) {
    const first = cookie.split(";", 1)[0];
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    const name = first.slice(0, idx);
    const value = first.slice(idx + 1);
    if (value === "") cookies.delete(name);
    else cookies.set(name, value);
  }
}

function cookieHeader() {
  return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function api(method, path, body, opts = {}) {
  const headers = new Headers(opts.headers || {});
  const useAuth = opts.auth !== false;
  const useCsrf = opts.csrf !== false && !["GET", "HEAD"].includes(method);
  if (useAuth && cookies.size) headers.set("cookie", cookieHeader());
  if (useCsrf && csrfToken) headers.set("x-csrf-token", csrfToken);
  if (body !== undefined) headers.set("content-type", "application/json");
  // Simulate the browser origin check for mutating calls.
  if (!["GET", "HEAD"].includes(method) && opts.origin !== false) {
    headers.set("origin", base);
  }
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  rememberCookies(response);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { response, data, text };
}

async function expectStatus(result, status, label) {
  assert.equal(
    result.response.status,
    status,
    `${label}: expected ${status}, got ${result.response.status}: ${result.text.slice(0, 300)}`,
  );
}

async function login(username, password) {
  const result = await api("POST", "/api/auth/login", { username, password }, { csrf: false });
  rememberCookies(result.response);
  return result;
}

async function proxyFetch(pathOrUrl, extraHeaders = {}, includeAuth = true) {
  const headers = new Headers(extraHeaders);
  if (includeAuth) headers.set("cookie", cookieHeader());
  return fetch(pathOrUrl.startsWith("http") ? pathOrUrl : `${base}${pathOrUrl}`, {
    headers,
    redirect: "manual",
  });
}

function absolutize(url) {
  return new URL(url, `${base}/`).toString();
}

// ---------------------------------------------------------------------------
log(`base URL ${base}`);
const statusBefore = await api("GET", "/api/auth/setup-status", undefined, { auth: false });
await expectStatus(statusBefore, 200, "setup-status");
assert.equal(statusBefore.data.setupRequired, true, "Smoke test requires a fresh database");
await expectStatus(await api("GET", "/api/me", undefined, { auth: false, csrf: false }), 401, "unauthenticated me");
await expectStatus(await api("GET", "/api/live/sources", undefined, { auth: false, csrf: false }), 401, "unauthenticated catalog");

log("setup first administrator");
const setup = await api(
  "POST",
  "/api/auth/setup",
  { setupCode, username: adminUsername, password: adminPassword },
  { csrf: false, auth: false },
);
await expectStatus(setup, 201, "setup");
assert.equal(setup.data.user.role, "admin");
assert.ok(setup.data.csrfToken);
csrfToken = setup.data.csrfToken;
user = setup.data.user;

log("setup cannot run twice / bad password fails");
await expectStatus(
  await api("POST", "/api/auth/setup", { setupCode, username: "another_admin", password: adminPassword }, { csrf: false, auth: false }),
  409,
  "duplicate setup",
);
await expectStatus(
  await api("POST", "/api/auth/login", { username: adminUsername, password: "definitely-not-the-password" }, { csrf: false, auth: false }),
  401,
  "wrong password",
);
const me = await api("GET", "/api/me");
await expectStatus(me, 200, "authenticated me");
assert.equal(me.data.user.id, user.id);

log("admin role guard and default seed");
const sources = await api("GET", "/api/admin/sources");
await expectStatus(sources, 200, "admin sources");
const defaultSource = sources.data.sources.find((s) => s.id === "src_default");
assert.ok(defaultSource, "src_default source exists");
assert.equal(defaultSource.channelCount, 431);
assert.equal(defaultSource.urlCount, 578);
assert.equal(defaultSource.isDefault, true);
assert.ok(defaultSource.versions.length >= 1);
assert.ok(!JSON.stringify(sources.data).includes("shangyan-livod") , "admin source list leaks upstream URL");

const liveSources = await api("GET", "/api/live/sources");
await expectStatus(liveSources, 200, "live sources");
assert.equal(liveSources.data.defaultSourceId, "src_default");

const catalog = await api("GET", "/api/live/catalog");
await expectStatus(catalog, 200, "live catalog");
assert.equal(catalog.data.source.id, "src_default");
assert.equal(catalog.data.channels.length, 431);
assert.equal(catalog.data.groups.reduce((n, g) => n + g.count, 0), 431);
assert.ok(!JSON.stringify(catalog.data).includes("shangyan-livod"), "catalog leaks upstream URL");
assert.ok(!JSON.stringify(catalog.data).includes("lines_json"), "catalog leaks server fields");
const cctv1 = catalog.data.channels.find((c) => c.title.startsWith("CCTV-1 ") || c.title === "CCTV-1");
assert.ok(cctv1, "CCTV-1 present in default seed");
assert.ok(Array.isArray(cctv1.lineKinds) && cctv1.lineKinds.length === cctv1.lineCount);
assert.ok(cctv1.lineKinds.includes("hls"), "CCTV-1 has an HLS line");
const hlsIndex = cctv1.lineKinds.indexOf("hls");

log("CSRF and signed playback");
await expectStatus(await api("POST", "/api/play", { channelId: cctv1.id, lineIndex: hlsIndex }, { csrf: false }), 403, "CSRF required");
const play = await api("POST", "/api/play", { channelId: cctv1.id, lineIndex: hlsIndex });
await expectStatus(play, 200, "play");
assert.ok(play.data.url.startsWith("/p/"));
assert.equal(play.data.lineIndex, hlsIndex);
assert.equal(typeof play.data.expiresAt, "number");
const leaseId = play.data.leaseId;
let playlistPath = play.data.url;

log("signed URL rejects missing session and tampering");
await expectStatus({ response: await proxyFetch(playlistPath, {}, false), text: "" }, 401, "proxy without cookie");
const signatureStart = playlistPath.lastIndexOf(".") + 1;
const signature = playlistPath.slice(signatureStart);
// Flip a character with six significant bits; changing only the final
// base64url padding bits may decode to the same bytes and not be a tamper.
const tamperedSignature = (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
const tampered = playlistPath.slice(0, signatureStart) + tamperedSignature;
assert.notEqual(tampered, playlistPath);
const tamperedResp = await proxyFetch(tampered);
assert.ok([400, 403].includes(tamperedResp.status), `tampered token status ${tamperedResp.status}`);

log("proxy playlist and follow child playlist to media bytes");
let currentPath = playlistPath;
let finalIsPlaylist = false;
let finalContentType = "";
for (let depth = 0; depth < 5; depth += 1) {
  const response = await proxyFetch(currentPath);
  assert.equal(response.status, 200, `proxy depth ${depth}`);
  finalContentType = response.headers.get("content-type") || "";
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const startText = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 64)));
  const isPlaylist = finalContentType.includes("mpegurl") || startText.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
  if (!isPlaylist) {
    assert.ok(bytes.length > 0, "media bytes should not be empty");
    finalIsPlaylist = false;
    break;
  }
  finalIsPlaylist = true;
  const text = new TextDecoder().decode(bytes);
  const uris = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  assert.ok(uris.length > 0, "playlist should contain resource URIs");
  for (const uri of uris) {
    assert.ok(uri.startsWith("/p/"), `playlist URI should be proxied, got ${uri.slice(0, 80)}`);
    assert.ok(!uri.includes("shangyan-livod"), "playlist leaked upstream host");
  }
  assert.ok(!text.includes("shangyan-livod"), "playlist leaked upstream host");
  assert.ok(text.includes("URI=") || uris.length > 0);
  currentPath = uris[0];
  if (depth === 4) throw new Error("too many nested HLS playlists");
}
assert.ok(finalContentType, "proxy returned a content type");
log(`media reached through proxy; final content-type=${finalContentType}; playlist_depth_final=${finalIsPlaylist}`);

async function verifyChannelThroughProxy(title) {
  const channel = catalog.data.channels.find((c) => c.title === title);
  assert.ok(channel, `${title} present in default seed`);
  const candidates = channel.lineKinds
    .map((kind, index) => ({ kind, index }))
    .filter(({ kind }) => kind === "hls" || kind === "unknown")
    .sort((a, b) => Number(b.kind === "hls") - Number(a.kind === "hls"))
    .map(({ index }) => index);
  assert.ok(candidates.length > 0, `${title} has at least one candidate line`);

  let lastReason = "no candidate";
  for (const lineIndex of candidates) {
    const played = await api("POST", "/api/play", {
      channelId: channel.id,
      lineIndex,
      leaseId,
    });
    if (played.response.status !== 200) {
      lastReason = `line ${lineIndex + 1}: play ${played.response.status}`;
      continue;
    }
    let path = played.data.url;
    let finalType = "";
    let reached = false;
    let failed = false;
    for (let depth = 0; depth < 5; depth += 1) {
      const response = await proxyFetch(path);
      if (response.status !== 200) {
        await response.arrayBuffer().catch(() => {});
        lastReason = `line ${lineIndex + 1}: proxy ${response.status}`;
        failed = true;
        break;
      }
      const contentType = response.headers.get("content-type") || "";
      const bytes = new Uint8Array(await response.arrayBuffer());
      const start = new TextDecoder()
        .decode(bytes.subarray(0, Math.min(bytes.length, 64)))
        .replace(/^\uFEFF/, "")
        .trimStart();
      const isPlaylist =
        contentType.includes("mpegurl") || start.startsWith("#EXTM3U");
      if (!isPlaylist) {
        assert.ok(bytes.length > 0, `${title} media bytes should not be empty`);
        finalType = contentType;
        reached = true;
        break;
      }
      const lines = new TextDecoder()
        .decode(bytes)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#"));
      assert.ok(lines.length > 0, `${title} playlist should contain resource URIs`);
      for (const uri of lines) {
        assert.ok(uri.startsWith("/p/"), `${title} playlist URI must be proxied`);
      }
      path = lines[0];
    }
    if (reached) {
      log(
        `verified ${title} through Worker proxy (line ${lineIndex + 1}/${channel.lineCount}, final content-type=${finalType})`,
      );
      return;
    }
    if (!failed) lastReason = `line ${lineIndex + 1}: too many nested playlists`;
  }
  throw new Error(`${title} is not playable through any candidate line (${lastReason})`);
}

// These channels use the same upstream family as CCTV-1 and are reachable from
// both a local Wrangler runtime and the Cloudflare edge in our live check.
// Geo-sensitive channels such as 湖南卫视/海南卫视 may return 502 from some
// Cloudflare egress locations even though they work on local networks.
for (const title of ["CCTV-5 体育", "CCTV-13 新闻", "CCTV-4 中文国际"]) {
  await verifyChannelThroughProxy(title);
}

log("play lease reuse, concurrency limit and stop");
const playReuse = await api("POST", "/api/play", { channelId: cctv1.id, lineIndex: hlsIndex, leaseId });
await expectStatus(playReuse, 200, "reuse lease");
assert.equal(playReuse.data.leaseId, leaseId);

let settingsNow = await api("GET", "/api/admin/settings");
await expectStatus(settingsNow, 200, "get settings");
const originalSettings = settingsNow.data.settings;
assert.ok(settingsNow.data.usage.globalRequests > 0, "proxy usage was counted");
await expectStatus(
  await api("PATCH", "/api/admin/settings", { maxConcurrent: 1 }),
  200,
  "set maxConcurrent=1",
);
const overLimit = await api("POST", "/api/play", { channelId: cctv1.id, lineIndex: hlsIndex });
await expectStatus(overLimit, 429, "concurrency limit");
assert.equal(overLimit.data.error.code, "concurrency_limit");
await expectStatus(await api("PATCH", "/api/admin/settings", { maxConcurrent: originalSettings.maxConcurrent, dailyUserLimit: 1 }), 200, "set daily limit");
const overBudget = await api("POST", "/api/play", { channelId: cctv1.id, lineIndex: hlsIndex, leaseId });
await expectStatus(overBudget, 429, "daily budget");
assert.equal(overBudget.data.error.code, "daily_limit");
await expectStatus(await api("PATCH", "/api/admin/settings", originalSettings), 200, "restore settings");
await expectStatus(await api("POST", "/api/play/stop", { leaseId }), 200, "stop lease");

log("proxy off switch");
await expectStatus(await api("PATCH", "/api/admin/settings", { proxyEnabled: false }), 200, "disable proxy");
await expectStatus(await api("POST", "/api/play", { channelId: cctv1.id, lineIndex: hlsIndex }), 403, "proxy disabled");
await expectStatus(await api("PATCH", "/api/admin/settings", { proxyEnabled: true }), 200, "enable proxy");

log("user CRUD, role guard and session revocation");
const createViewer = await api("POST", "/api/admin/users", { username: viewerUsername, password: viewerPassword, role: "user" });
await expectStatus(createViewer, 201, "create viewer");
const viewerId = createViewer.data.user.id;
const createViewer2 = await api("POST", "/api/admin/users", { username: viewer2Username, password: viewer2Password, role: "user" });
await expectStatus(createViewer2, 201, "create viewer2");
const viewer2Id = createViewer2.data.user.id;

// Keep admin cookies separate.
const adminCookies = new Map(cookies);
const adminCsrf = csrfToken;
const adminUser = user;

log("regular user cannot use admin APIs");
const viewerLogin = await login(viewerUsername, viewerPassword);
await expectStatus(viewerLogin, 200, "viewer login");
csrfToken = viewerLogin.data.csrfToken;
user = viewerLogin.data.user;
const viewerCookies = new Map(cookies);
const viewerCsrf = csrfToken;
await expectStatus(await api("GET", "/api/admin/users"), 403, "viewer admin guard");
await expectStatus(await api("GET", "/api/live/sources"), 200, "viewer live api");
await expectStatus(await api("POST", "/api/play", { channelId: "https://evil.example/x.m3u8" }), 404, "play rejects arbitrary url");
const viewerLease = await api("POST", "/api/play", { channelId: cctv1.id, lineIndex: hlsIndex });
await expectStatus(viewerLease, 200, "viewer play");

// Back to admin, disable viewer: the existing session must stop immediately.
cookies = new Map(adminCookies);
csrfToken = adminCsrf;
user = adminUser;
await expectStatus(await api("PATCH", `/api/admin/users/${viewerId}`, { disabled: true }), 200, "disable viewer");
cookies = new Map(viewerCookies);
csrfToken = viewerCsrf;
const staleViewerResponse = await api("GET", "/api/me");
await expectStatus(staleViewerResponse, 401, "viewer revoked after disable");

// viewer2: reset password; old sessions and old password stop working.
const viewer2Login = await login(viewer2Username, viewer2Password);
await expectStatus(viewer2Login, 200, "viewer2 login");
const viewer2Cookies = new Map(cookies);
const viewer2Csrf = viewer2Login.data.csrfToken;
// restore admin cookies after login overwrote them
cookies = new Map(adminCookies);
csrfToken = adminCsrf;
user = adminUser;
const reset = await api("POST", `/api/admin/users/${viewer2Id}/reset-password`, { password: newViewer2Password });
await expectStatus(reset, 200, "reset password");
cookies = new Map(viewer2Cookies);
csrfToken = viewer2Csrf;
await expectStatus(await api("GET", "/api/me"), 401, "viewer2 session revoked after reset");
cookies = new Map();
csrfToken = "";
const oldPasswordLogin = await login(viewer2Username, viewer2Password);
await expectStatus(oldPasswordLogin, 401, "old password rejected");
const newPasswordLogin = await login(viewer2Username, newViewer2Password);
await expectStatus(newPasswordLogin, 200, "new password accepted");

// Back to admin for source and audit tests.
cookies = new Map(adminCookies);
csrfToken = adminCsrf;
user = adminUser;

log("source preview, add, enable/default, disable");
const testM3u = [
  "#EXTM3U",
  '#EXTINF:-1 tvg-name="Smoke Test Channel" group-title="Smoke",Smoke Test Channel',
  "https://example.com/smoke-test.m3u8",
  "",
].join("\n");
const preview = await api("POST", "/api/admin/sources/preview", {
  name: "Smoke Test Source",
  inputKind: "text",
  text: testM3u,
});
await expectStatus(preview, 200, "source preview");
assert.equal(preview.data.channelCount, 1);
assert.equal(preview.data.urlCount, 1);
const createdSource = await api("POST", "/api/admin/sources", {
  name: "Smoke Test Source",
  type: "live",
  inputKind: "text",
  text: testM3u,
  enabled: true,
  priority: 500,
});
await expectStatus(createdSource, 201, "create source");
const createdSourceId = createdSource.data.source.id;
assert.ok(createdSourceId);
assert.ok(!JSON.stringify(createdSource.data).includes("smoke-test.m3u8"), "source DTO leaks URL");
assert.equal(createdSource.data.source.channelCount, 1);
await expectStatus(await api("PATCH", `/api/admin/sources/${createdSourceId}`, { isDefault: true }), 200, "set source default");
const sourcesAfterDefault = await api("GET", "/api/live/sources");
assert.equal(sourcesAfterDefault.data.defaultSourceId, createdSourceId);
assert.equal(sourcesAfterDefault.data.sources.length, 2);
await expectStatus(await api("PATCH", "/api/admin/sources/src_default", { isDefault: true }), 200, "restore default source");
await expectStatus(await api("PATCH", `/api/admin/sources/${createdSourceId}`, { enabled: false }), 200, "disable test source");
const sourcesAfterDisable = await api("GET", "/api/live/sources");
assert.equal(sourcesAfterDisable.data.sources.length, 1);

log("settings, usage, audit and logout");
const settingsGood = await api("GET", "/api/admin/settings");
await expectStatus(settingsGood, 200, "settings final");
assert.equal(settingsGood.data.settings.maxConcurrent, originalSettings.maxConcurrent);
const audit = await api("GET", "/api/admin/audit?limit=50");
await expectStatus(audit, 200, "audit");
assert.ok(audit.data.entries.length > 0);
await expectStatus(await api("POST", "/api/auth/logout"), 200, "logout");
await expectStatus(await api("GET", "/api/me"), 401, "me after logout");

log("all smoke checks passed");
console.log(`Summary: default seed 431 channels / 578 lines; admin=${adminUsername}; viewer=${viewerUsername}; source=${createdSourceId}`);
