#!/usr/bin/env python3
"""Local-loopback MyTV 0.17.2 product integration fixture.

Loads the real public/index.html and assets/app.js, mounts app-integration.js
after app.js, mocks only same-origin business APIs, forwards v2 playback to the
real local Node backend, and blocks external traffic, /p/ and service workers.
"""
from __future__ import annotations

import argparse, json, mimetypes, re, signal, sys, time, urllib.parse
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

try:  # pragma: no cover - supports script and module execution
    from . import demo, matrix, media as media_mod, qa, terminal_qa
except ImportError:  # pragma: no cover
    import demo  # type: ignore
    import matrix  # type: ignore
    import media as media_mod  # type: ignore
    import qa  # type: ignore
    import terminal_qa  # type: ignore

REPO_ROOT = Path(__file__).resolve().parents[2]
MOUNT_URL = "/__app_pilot_mount.js"
FIXTURE_CSRF = "fixture"
FIXTURE_EXPIRES_AT = 4102444800000
SPA_PATHS = frozenset({"/", "/index.html", "/live", "/admin", "/login", "/vod", "/radio", "/music"})
V2_PATHS = frozenset(qa.API_PATHS)
LIVE_BUTTONS = ("#pilot-live-1", "#pilot-live-2", "#pilot-stop", "#pilot-retry", "#pilot-status")
REQUIRED_FILES = (
    "public/index.html", "public/assets/app.js", "public/assets/vendor/hls.min.js",
    "scripts/direct-pilot/app-integration.js", "scripts/direct-pilot/player.js",
    "scripts/direct-pilot/matrix.py",
)

MOUNT_BOOTSTRAP = r"""
import { mountAppPilot } from '/scripts/direct-pilot/app-integration.js';
const config = __CONFIG__;
let invoked = false;
function ready() {
  const app = document.getElementById('app');
  return Boolean(app && !app.querySelector('.boot-screen') && app.querySelector('.app-frame, #main-content'));
}
function markError(error) {
  window.__APP_DEMO_MOUNT_ERROR__ = String((error && error.message) || error);
  console.error('app_demo_mount_error', window.__APP_DEMO_MOUNT_ERROR__);
}
function invoke() {
  if (invoked) return;
  if (!ready()) { setTimeout(invoke, 25); return; }
  invoked = true;
  try {
    const result = mountAppPilot({
      adminMatrix: config.adminMatrix, directLive: config.directLive,
      mediaOrigin: config.mediaOrigin, csrf: config.csrf, Hls: window.Hls,
    });
    window.__APP_DEMO_MOUNTED__ = true;
    window.__APP_DEMO_MOUNT__ = result ?? null;
    if (result && typeof result.then === 'function') result.catch(markError);
  } catch (error) { markError(error); }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', invoke, {once: true});
else invoke();
"""

LIVE_SOURCES = {
    "defaultSourceId": "fixture-live",
    "sources": [{"id": "fixture-live", "name": "本地隔离直播源", "channelCount": 2, "versionId": "fixture-r1", "isDefault": True}],
}
LIVE_CATALOG = {
    "source": {"id": "fixture-live", "name": "本地隔离直播源", "versionId": "fixture-r1"},
    "groups": [{"name": "本地隔离", "count": 2}],
    "channels": [
        {"id": f"fixture-live-{i}", "name": f"合成直播 {i}", "title": f"合成直播 {i}", "group": "本地隔离",
         "logo": "", "lineCount": 1, "lineKeys": [f"fixture-line-{i}"], "lineKinds": ["hls"]}
        for i in (1, 2)
    ],
}
EMPTY_APIS = {path: {} for path in (
    "/api/epg", "/api/hpp", "/api/vod/sources", "/api/vod/meta", "/api/vod",
    "/api/hghub/providers", "/api/hghub/library", "/api/v1/sources", "/api/music/recommendations",
    "/api/health", "/api/play/started", "/api/play/stop", "/api/play/renew",
    "/api/admin/sources", "/api/admin/settings",
)}
EMPTY_APIS.update({
    "/api/privacy": {"pinSet": False, "unlocked": True},
    "/api/epg": {"programmes": []}, "/api/hpp": {"plugins": []},
    "/api/vod/sources": {"sources": []}, "/api/v1/sources": {"sources": []},
    "/api/vod/meta": {"enabled": False}, "/api/vod": {"list": [], "categories": [], "more": False},
    "/api/music/recommendations": {"forYou": [], "discover": [], "topLiked": []},
    "/api/admin/settings": {"settings": {}, "usage": {}},
})

DECODE_JS = r"""
() => {
  const v = document.querySelector('#video-player');
  if (!v) return {ok: false, missing: true};
  return {ok: Boolean(!v.paused && v.readyState >= 2 && Number(v.currentTime || 0) >= 0.25 &&
      Number(v.videoWidth || 0) > 0 && !v.error), paused: Boolean(v.paused),
    readyState: Number(v.readyState || 0), currentTime: Number(v.currentTime || 0),
    videoWidth: Number(v.videoWidth || 0), currentSrc: String(v.currentSrc || ''),
    error: v.error ? Number(v.error.code) : null};
}
"""


def missing_files(repo_root: Path) -> list[str]:
    missing = set(qa._missing_dependencies(repo_root))
    missing.update(rel for rel in REQUIRED_FILES if not (repo_root / rel).is_file() or (repo_root / rel).stat().st_size == 0)
    return sorted(missing)


def _mime_for(path: Path) -> str:
    suffix = path.suffix.lower()
    fixed = {".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
             ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8",
             ".svg": "image/svg+xml", ".json": "application/json; charset=utf-8",
             ".webmanifest": "application/manifest+json; charset=utf-8"}
    return fixed.get(suffix) or mimetypes.guess_type(path.name)[0] or "application/octet-stream"


def _path_of(url: str) -> str:
    try:
        return urllib.parse.urlsplit(url).path or "/"
    except ValueError:
        return "/other"


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _inject_mount(html: str) -> str:
    tag = f'<script type="module" src="{MOUNT_URL}"></script>'
    pattern = re.compile(r'<script\s+type=["\']module["\']\s+src=["\']/assets/app\.js["\']\s*></script>')
    if pattern.search(html):
        return pattern.sub(lambda m: m.group(0) + "\n  " + tag, html, count=1)
    if "</head>" not in html:
        raise RuntimeError("public/index.html missing </head>")
    return html.replace("</head>", "  " + tag + "\n</head>", 1)


class AppFixture:
    """Per-context fixed identity and Playwright route handler."""

    def __init__(self, repo_root: Path, cluster: media_mod.PilotCluster, backend: qa.NodeBackend,
                 matrix_app: matrix.MatrixApplication, *, role: str, admin_matrix: bool, direct_live: bool) -> None:
        if role not in ("admin", "user"):
            raise ValueError("role must be admin or user")
        self.repo_root, self.cluster, self.matrix_app = repo_root, cluster, matrix_app
        self.role, self.admin_matrix, self.direct_live = role, bool(admin_matrix), bool(direct_live)
        self.identity_id = f"fixture-{role}"
        self.auth = {"user": {"id": self.identity_id, "username": self.identity_id, "role": role},
                     "csrfToken": FIXTURE_CSRF, "expiresAt": FIXTURE_EXPIRES_AT}
        source = (repo_root / "public/index.html").read_text(encoding="utf-8")
        self.html = _inject_mount(source).encode("utf-8")
        config = {"adminMatrix": self.admin_matrix, "directLive": self.direct_live,
                  "mediaOrigin": cluster.media_origin, "csrf": backend.csrf}
        self.bootstrap = MOUNT_BOOTSTRAP.replace(
            "__CONFIG__", json.dumps(config, ensure_ascii=True, separators=(",", ":"))
        ).encode("utf-8")
        self.matrix_calls: list[tuple[str, int]] = []
        self.blocked_external: list[str] = []
        self.blocked_proxy: list[str] = []
        self.unexpected_api: list[str] = []
        self.static_missing: list[str] = []

    def _headers(self, content_type: str) -> dict[str, str]:
        media = self.cluster.media_origin
        return {
            "Content-Type": content_type, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
            "Content-Security-Policy": (
                "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                f"media-src {media} blob:; connect-src 'self' {media}; img-src 'self' data:; "
                "font-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; "
                "frame-ancestors 'none'; form-action 'self'"
            ),
        }

    def _respond(self, route: Any, status: int, body: bytes, content_type: str, method: str = "GET") -> None:
        route.fulfill(status=status, headers=self._headers(content_type), body=b"" if method == "HEAD" else body)

    def _json(self, route: Any, status: int, payload: Any, method: str = "GET") -> None:
        self._respond(route, status, _json_bytes(payload), "application/json; charset=utf-8", method)

    def _api(self, route: Any, request: Any, method: str, path: str, parsed: urllib.parse.SplitResult) -> None:
        def reply(status: int, payload: Any) -> None:
            self._json(route, status, payload, method)

        if path == "/api/admin/pilot-matrix":
            if method != "GET":
                return reply(405, {"error": {"code": "method_not_allowed", "message": "仅支持 GET"}})
            if self.role != "admin":
                self.matrix_calls.append((self.role, 403))
                return reply(403, {"error": {"code": "admin_required", "message": "需要管理员权限"}})
            self.matrix_calls.append((self.role, 200))
            return reply(200, self.matrix_app.payload("admin"))
        if path == "/api/auth/setup-status":
            return reply(200, {"setupRequired": False})
        if path in ("/api/me", "/api/auth/login"):
            return reply(200, self.auth)
        if path == "/api/auth/logout":
            return reply(200, {"ok": True})
        if path == "/api/sync":
            if method == "GET":
                return reply(200, {"uid": self.identity_id, "rows": [], "cursor": 0, "more": False,
                                   "policy": "fixture-v1", "now": int(time.time() * 1000)})
            try:
                rows = request.post_data_json or []
            except Exception:
                rows = []
            return reply(200, {"uid": self.identity_id, "accepted": [True] * (len(rows) if isinstance(rows, list) else 0)})
        if path == "/api/preferences":
            return reply(200, {"live": {}, "vod": {}} if method == "GET" else {})
        if path == "/api/live/sources":
            return reply(200, LIVE_SOURCES)
        if path == "/api/live/catalog":
            source_id = (urllib.parse.parse_qs(parsed.query).get("sourceId") or [""])[0]
            return reply(200, LIVE_CATALOG) if source_id == "fixture-live" else reply(404, {"error": {"code": "not_found"}})
        if path == "/api/admin/users":
            if self.role != "admin":
                return reply(403, {"error": {"code": "admin_required", "message": "需要管理员权限"}})
            return reply(200, {"users": [
                {"id": self.identity_id, "username": self.identity_id, "role": self.role, "disabled": False,
                 "createdAt": 1, "updatedAt": 1, "lastLoginAt": None, "activeSessions": 1},
                {"id": "fixture-user", "username": "fixture-user", "role": "user", "disabled": False,
                 "createdAt": 1, "updatedAt": 1, "lastLoginAt": None, "activeSessions": 0},
            ]})
        if path in EMPTY_APIS:
            return reply(200, EMPTY_APIS[path])
        self.unexpected_api.append(f"{method} {path}")
        reply(404, {"error": {"code": "unmocked_api", "message": "本地夹具未模拟此接口"}})

    def _local_file(self, path: str) -> Path | None:
        for prefix, base in (("scripts/direct-pilot/", self.repo_root / "scripts/direct-pilot"),
                             ("scripts/media-lab/", self.repo_root / "scripts/media-lab")):
            if path.startswith("/" + prefix):
                candidate = (self.repo_root / path.lstrip("/")).resolve()
                return candidate if candidate.is_relative_to(base.resolve()) and candidate.suffix in {".js", ".mjs"} and candidate.is_file() else None
        candidate = (self.repo_root / "public" / path.lstrip("/")).resolve()
        return candidate if candidate.is_relative_to((self.repo_root / "public").resolve()) and candidate.is_file() else None

    def block_external(self, route: Any) -> None:
        self.blocked_external.append(_path_of(route.request.url)[:160])
        route.abort("blockedbyclient")

    def route(self, route: Any) -> None:
        request = route.request
        parsed = urllib.parse.urlsplit(request.url)
        path, method = parsed.path or "/", request.method.upper()
        if f"{parsed.scheme.lower()}://{parsed.netloc}" != self.cluster.site_origin:
            self.blocked_external.append(path[:160])
            return route.abort("blockedbyclient")
        if path == "/sw.js":
            return self._respond(route, 404, b"", "text/javascript; charset=utf-8", method)
        if path == "/__pilot_counts" or path.startswith("/api/__pilot_counts") or path.endswith("/__pilot_counts"):
            return self._json(route, 404, {"error": "not_found"}, method)
        if path == "/p" or path.startswith("/p/"):
            self.blocked_proxy.append(path)
            return self._json(route, 410, {"error": "proxy_not_available"}, method)
        if path in V2_PATHS:
            return route.continue_()
        if path.startswith("/api/"):
            return self._api(route, request, method, path, parsed)
        if method not in {"GET", "HEAD"}:
            return self._json(route, 405, {"error": "method_not_allowed"}, method)
        if path == MOUNT_URL:
            return self._respond(route, 200, self.bootstrap, "text/javascript; charset=utf-8", method)
        if path in SPA_PATHS:
            return self._respond(route, 200, self.html, "text/html; charset=utf-8", method)
        local = self._local_file(path)
        if local is not None:
            return self._respond(route, 200, local.read_bytes(), _mime_for(local), method)
        self.static_missing.append(path)
        self._json(route, 404, {"error": "not_found"}, method)


def launch_chrome(playwright: Any, cluster: media_mod.PilotCluster, *, headless: bool) -> tuple[Any, dict[str, Any]]:
    """Launch installed Chrome with terminal_qa's exact loopback SPKI pin."""
    args = [*terminal_qa._pinned_browser_args(cluster),
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]
    failures: list[str] = []
    for attempt in terminal_qa._chrome_launch_attempts():
        options: dict[str, Any] = {"headless": headless, "args": args}
        if attempt.get("executable_path"):
            options["executable_path"] = attempt["executable_path"]
        else:
            options["channel"] = "chrome"
        try:
            browser = playwright.chromium.launch(**options)
            return browser, {"name": "Chrome", "source": attempt["source"], "version": browser.version,
                             "headless": headless, "bundledFallback": False,
                             "certificateMode": "loopback_spki_pin", "hostResolver": "loopback_only"}
        except Exception as error:
            failures.append(f"{attempt['source']}:{type(error).__name__}")
    raise RuntimeError("installed_chrome_required:" + ",".join(failures))


def install_context(context: Any, cluster: media_mod.PilotCluster, backend: qa.NodeBackend, fixture: AppFixture) -> None:
    cookie = qa._install_browser_cookie(context, cluster, backend.cookie)
    blocked = not any(cookie.get(key) for key in ("sent_to_media_audio", "sent_to_media_hls", "sent_to_trap"))
    if cookie.get("sent_to_site_api") is not True or not blocked:
        raise RuntimeError("cookie_policy_mismatch")
    qa._install_csp_observer(context, cluster)
    # Chrome 158 requires permission for the isolated site origin to reach the
    # separate loopback media port; CORS/CSP/TLS stay enabled and other origins stay blocked.
    context.grant_permissions(["local-network-access"], origin=cluster.site_origin)
    context.route(f"{cluster.site_origin}/**", fixture.route)
    allowed = f"(?:{re.escape(cluster.site_origin)}|{re.escape(cluster.media_origin)})"
    context.route(re.compile(rf"^(?!{allowed}(?:/|$))(?:https?|wss?)://", re.I), fixture.block_external)


def open_fixture_page(browser: Any, cluster: media_mod.PilotCluster, backend: qa.NodeBackend,
                      matrix_app: matrix.MatrixApplication, *, role: str, admin_matrix: bool, direct_live: bool):
    fixture = AppFixture(REPO_ROOT, cluster, backend, matrix_app,
                         role=role, admin_matrix=admin_matrix, direct_live=direct_live)
    context = browser.new_context(ignore_https_errors=False, service_workers="block",
                                  viewport={"width": 1280, "height": 900}, permissions=[])
    install_context(context, cluster, backend, fixture)
    tracker = qa.BrowserTracker(cluster, qa._make_sanitizer(cluster, backend))
    page = context.new_page()
    page.set_default_timeout(15_000)
    tracker.attach(page)
    return fixture, context, page, tracker


@contextmanager
def scenario(browser: Any, cluster: media_mod.PilotCluster, backend: qa.NodeBackend,
             matrix_app: matrix.MatrixApplication, *, role: str = "admin", admin_matrix: bool = False,
             direct_live: bool = False, path: str = "/live"):
    fixture, context, page, tracker = open_fixture_page(
        browser, cluster, backend, matrix_app, role=role, admin_matrix=admin_matrix, direct_live=direct_live)
    try:
        cluster.reset_ledgers()
        page.goto(cluster.site_origin + path, wait_until="domcontentloaded")
        wait_app_ready(page)
        wait_mounted(page)
        yield fixture, context, page, tracker
    finally:
        context.close()


def wait_app_ready(page: Any) -> None:
    page.wait_for_function(
        "() => { const a = document.getElementById('app'); return Boolean(a && !a.querySelector('.boot-screen') && a.querySelector('.app-frame, #main-content')); }",
        timeout=15_000)


def wait_mounted(page: Any) -> None:
    page.wait_for_function(
        "() => window.__APP_DEMO_MOUNTED__ === true || typeof window.__APP_DEMO_MOUNT_ERROR__ === 'string'",
        timeout=12_000)
    error = page.evaluate("() => window.__APP_DEMO_MOUNT_ERROR__ || null")
    if error:
        raise RuntimeError(f"app_integration_mount_failed:{error}")


def wait_decode(page: Any, timeout: int = 25_000) -> dict[str, Any]:
    try:
        page.wait_for_function(
            "() => { const v = document.querySelector('#video-player'); return Boolean(v && !v.paused && v.readyState >= 2 && Number(v.currentTime || 0) >= 0.25 && Number(v.videoWidth || 0) > 0 && !v.error); }",
            timeout=timeout)
    except Exception as error:
        raise RuntimeError(f"live_decode_timeout:{json.dumps(page.evaluate(DECODE_JS), ensure_ascii=False)}") from error
    state = page.evaluate(DECODE_JS)
    if not state.get("ok"):
        raise RuntimeError(f"live_decode_not_ready:{json.dumps(state, ensure_ascii=False)}")
    return state


def wait_stopped(page: Any, timeout: int = 8_000) -> None:
    page.wait_for_function(
        "() => { const v = document.querySelector('#video-player'); return Boolean(v && (v.paused || !v.currentSrc)); }",
        timeout=timeout)


def wait_media_increment(cluster: media_mod.PilotCluster, mark: int, item_id: str, timeout: float = 12.0) -> dict[str, int]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        delta = cluster.ledger_snapshot("media")[mark:]
        routes = Counter(str(e.get("route")) for e in delta)
        master = any(e.get("route") == "media_live" and e.get("item_id") == item_id and e.get("status") == 200 for e in delta)
        variant = any(e.get("route") == "media_live_variant" and e.get("item_id") == item_id and e.get("status") == 200 for e in delta)
        if master and variant and routes.get("media_segment", 0) >= 1 and routes.get("media_key", 0) >= 1:
            return dict(routes)
        time.sleep(0.1)
    raise RuntimeError(f"live_media_increment_missing:{item_id}")


def assert_quiet_after_stop(page: Any, cluster: media_mod.PilotCluster, before_count: int, label: str) -> None:
    page.wait_for_timeout(650)
    after = len(cluster.ledger_snapshot("media"))
    if after != before_count:
        raise RuntimeError(f"{label}_media_requests_after_stop:{after - before_count}")


def click_expect(page: Any, selector: str, path: str, method: str, timeout: int = 20_000) -> tuple[int, dict[str, Any]]:
    with page.expect_response(lambda r: _path_of(r.url) == path and r.request.method == method, timeout=timeout) as info:
        page.locator(selector).click()
    response = info.value
    try:
        payload = response.json()
    except Exception:
        payload = {}
    return response.status, payload if isinstance(payload, dict) else {}


def service_worker_state(page: Any) -> dict[str, Any]:
    return page.evaluate("""async () => { const sw = navigator.serviceWorker; if (!sw) return {available:false, controller:false, registrations:0};
      const r = await sw.getRegistrations(); return {available:true, controller:Boolean(sw.controller), registrations:r.length}; }""")


def assert_route_isolation(fixture: AppFixture, tracker: qa.BrowserTracker, page: Any, label: str) -> dict[str, Any]:
    summary, csp, sw = tracker.summary(), tracker.csp_violations(page), service_worker_state(page)
    problems: list[str] = []
    if fixture.unexpected_api:
        problems.append("unexpected_api=" + ",".join(fixture.unexpected_api[:5]))
    if fixture.static_missing:
        problems.append("static_missing=" + ",".join(fixture.static_missing[:5]))
    if fixture.blocked_external or summary.get("external_requests") or summary.get("trap_requests"):
        problems.append("external_or_trap_request")
    if fixture.blocked_proxy:
        problems.append("proxy_path_blocked=" + ",".join(fixture.blocked_proxy[:3]))
    if summary.get("page_errors"):
        problems.append("page_errors=" + ",".join(str(e.get("message", ""))[:80] for e in summary["page_errors"][:2]))
    if csp:
        problems.append("csp_violations=" + json.dumps(csp[:2], ensure_ascii=False, separators=(",", ":")))
    if sw.get("controller") or int(sw.get("registrations") or 0) != 0:
        problems.append("service_worker_active")
    if problems:
        raise RuntimeError(f"{label}:" + ";".join(problems))
    return {"page_errors": len(summary.get("page_errors") or []), "console_errors": int(summary.get("console_errors") or 0),
            "console_warnings": int(summary.get("console_warnings") or 0), "external_requests": int(summary.get("external_requests") or 0),
            "media_requests": int(summary.get("media_requests") or 0), "blocked_external": len(fixture.blocked_external),
            "blocked_proxy": len(fixture.blocked_proxy), "service_worker": sw}


def open_admin_matrix(page: Any, fixture: AppFixture) -> dict[str, Any]:
    page.locator("#nav-admin").click()
    page.wait_for_selector("#admin-panel", state="visible", timeout=10_000)
    page.locator("#pilot-matrix-open").wait_for(state="visible", timeout=8_000)
    status, payload = click_expect(page, "#pilot-matrix-open", "/api/admin/pilot-matrix", "GET")
    if status != 200 or payload.get("view") != "admin" or payload.get("fixed_denominator") != 40:
        raise RuntimeError(f"admin_matrix_payload_invalid:{status}")
    if not fixture.matrix_calls or fixture.matrix_calls[-1] != ("admin", 200):
        raise RuntimeError("admin_matrix_route_not_hit")
    rows_payload = payload.get("rows") or []
    expected_rows = len(rows_payload)
    unknown = sum(1 for row in rows_payload if isinstance(row, dict) and row.get("status") == "unknown")
    page.locator("#pilot-matrix-content").wait_for(state="visible", timeout=8_000)
    page.wait_for_function("(n) => document.querySelectorAll('#pilot-matrix-rows tr').length === n", arg=expected_rows, timeout=8_000)
    if page.locator("#pilot-matrix-error-state").is_visible() or page.evaluate(
            "() => document.querySelector('#pilot-matrix-error-state')?.hidden !== true"):
        raise RuntimeError("admin_matrix_error_state_not_hidden")
    rows = page.locator("#pilot-matrix-rows tr")
    if rows.count() != 40 or expected_rows != 40:
        raise RuntimeError(f"admin_matrix_row_count:{rows.count()}/{expected_rows}")
    dom_unknown = page.locator('#pilot-matrix-rows tr[data-status="unknown"]').count()
    count_attr = page.locator("#pilot-matrix-count").get_attribute("data-unknown-count")
    count_text = page.locator("#pilot-matrix-count").inner_text()
    if dom_unknown != unknown or count_attr != str(unknown) or f"其中未知 {unknown} 个" not in count_text:
        raise RuntimeError(f"admin_matrix_unknown_mismatch:dom={dom_unknown},attr={count_attr},expected={unknown}")
    return {"http": status, "rows": rows.count(), "unknown": unknown, "denominator": payload.get("fixed_denominator")}


def live_flow(page: Any, context: Any, cluster: media_mod.PilotCluster, fixture: AppFixture, *,
              full: bool = True, screenshot: str | None = None) -> dict[str, Any]:
    for selector in LIVE_BUTTONS:
        page.locator(selector).wait_for(state="visible", timeout=8_000)

    def accepted_plans() -> int:
        return sum(1 for e in cluster.ledger_snapshot("site") if e.get("route") == "api" and
                   e.get("path") == "/api/v2/playback/plans" and e.get("status") == 200)

    def play_click(selector: str, expected_suffix: str | None = None):
        mark = len(cluster.ledger_snapshot("media"))
        code, plan = click_expect(page, selector, "/api/v2/playback/plans", "POST")
        target = str((plan.get("target") or {}).get("url") or "")
        if code != 200 or (expected_suffix and target != cluster.media_origin + expected_suffix) or target not in (
                cluster.media_origin + "/live-1.m3u8", cluster.media_origin + "/live-2.m3u8"):
            raise RuntimeError(f"plan_invalid:{selector}:{code}")
        item = "live-1" if target.endswith("/live-1.m3u8") else "live-2"
        routes = wait_media_increment(cluster, mark, item)
        decoded = wait_decode(page)
        return item, routes, decoded

    def stop_and_check(label: str) -> None:
        before = len(cluster.ledger_snapshot("media"))
        code, body = click_expect(page, "#pilot-stop", "/api/v2/playback/leases/stop", "POST")
        if code != 200 or body.get("ok") is not True:
            raise RuntimeError(f"{label}_stop_invalid:{code}")
        wait_stopped(page)
        assert_quiet_after_stop(page, cluster, before, label)

    item1, routes1, decoded1 = play_click("#pilot-live-1", "/live-1.m3u8")
    result: dict[str, Any] = {"live1Width": decoded1.get("videoWidth"),
                              "live1Time": round(float(decoded1.get("currentTime") or 0), 2),
                              "live1Routes": routes1}
    if not full:
        stop_and_check("brief")
        return result
    item2, routes2, decoded2 = play_click("#pilot-live-2", "/live-2.m3u8")
    result.update({"live2Width": decoded2.get("videoWidth"), "live2Routes": routes2,
                   "live2Time": round(float(decoded2.get("currentTime") or 0), 2)})
    if screenshot:
        page.screenshot(path=screenshot, full_page=True)

    # Offline while playing: local playback stops, online must not auto replay,
    # and manual retry must request a fresh plan and decode.
    plans_before = accepted_plans()
    context.set_offline(True)
    try:
        page.wait_for_function("() => navigator.onLine === false", timeout=5_000)
        page.wait_for_timeout(650)
        wait_stopped(page)
        offline = page.evaluate(DECODE_JS)
        if offline.get("ok") or not offline.get("paused"):
            raise RuntimeError("offline_did_not_stop_playing")
    finally:
        context.set_offline(False)
    page.wait_for_function("() => navigator.onLine === true", timeout=5_000)
    page.wait_for_timeout(1300)
    if accepted_plans() != plans_before:
        raise RuntimeError("offline_online_auto_replay_detected")
    online = page.evaluate(DECODE_JS)
    if online.get("ok") or not online.get("paused"):
        raise RuntimeError("offline_online_auto_replay_media_active")
    if "手动" not in (page.locator("#pilot-status").inner_text() or ""):
        raise RuntimeError("offline_online_status_missing_manual_hint")

    retry1, retry_routes1, retry_decoded1 = play_click("#pilot-retry")
    result.update({"offlineStoppedPlaying": True, "offlineOnlineAutoReplay": False,
                   "offlineManualRetryItem": retry1, "offlineManualRetryRoutes": retry_routes1,
                   "offlineManualRetryTime": round(float(retry_decoded1.get("currentTime") or 0), 2)})
    stop_and_check("offline-retry")

    retry2, retry_routes2, retry_decoded2 = play_click("#pilot-retry")
    result.update({"retryItem": retry2, "retryRoutes": retry_routes2,
                   "retryTime": round(float(retry_decoded2.get("currentTime") or 0), 2)})
    stop_and_check("retry")

    v2 = [e for e in cluster.ledger_snapshot("site") if e.get("route") == "api" and e.get("path") in V2_PATHS]
    plans = [e for e in v2 if e.get("path") == "/api/v2/playback/plans" and e.get("status") == 200]
    stops = [e for e in v2 if e.get("path") == "/api/v2/playback/leases/stop" and e.get("status") == 200]
    if len(plans) < 4 or len(stops) < 3:
        raise RuntimeError(f"v2_ledger_incomplete:plans={len(plans)},stops={len(stops)}")
    result["v2Plans"], result["v2Stops"] = len(plans), len(stops)
    return result


def smoke_pass(browser: Any, cluster: media_mod.PilotCluster, backend: qa.NodeBackend,
               matrix_app: matrix.MatrixApplication) -> None:
    counts_before = backend.fetch_counts()
    results: dict[str, Any] = {}

    with scenario(browser, cluster, backend, matrix_app, admin_matrix=False, direct_live=False) as (f, ctx, p, t):
        p.wait_for_timeout(300)
        for selector in LIVE_BUTTONS:
            if p.locator(selector).count() != 0:
                raise RuntimeError(f"closed_switch_live_control_present:{selector}")
        p.locator("#nav-admin").click()
        p.wait_for_selector("#admin-panel", state="visible")
        p.wait_for_timeout(200)
        if p.locator("#pilot-matrix-open").count() != 0:
            raise RuntimeError("closed_switch_matrix_button_present")
        if f.matrix_calls or f.blocked_external or f.blocked_proxy or t.summary().get("media_requests"):
            raise RuntimeError("closed_switch_activity_detected")
        results["closed"] = assert_route_isolation(f, t, p, "closed")

    with scenario(browser, cluster, backend, matrix_app, admin_matrix=True, direct_live=False) as (f, ctx, p, t):
        p.wait_for_timeout(250)
        for selector in LIVE_BUTTONS:
            if p.locator(selector).count() != 0:
                raise RuntimeError(f"admin_only_live_control_present:{selector}")
        admin = open_admin_matrix(p, f)
        p.screenshot(path="/private/tmp/mytv-app-demo-admin-matrix.png", full_page=True)
        if p.locator("#pilot-live-1").count() != 0:
            raise RuntimeError("admin_only_live_control_present_after_admin")
        results["admin_matrix"] = {**assert_route_isolation(f, t, p, "admin-matrix"), **admin}

    with scenario(browser, cluster, backend, matrix_app, admin_matrix=False, direct_live=True) as (f, ctx, p, t):
        live = live_flow(p, ctx, cluster, f, screenshot="/private/tmp/mytv-app-demo-live.png")
        p.locator("#nav-admin").click()
        p.wait_for_selector("#admin-panel", state="visible")
        p.wait_for_timeout(200)
        if p.locator("#pilot-matrix-open").count() != 0:
            raise RuntimeError("direct_only_matrix_button_present")
        results["direct_live"] = {**assert_route_isolation(f, t, p, "direct-live"), **live}

    with scenario(browser, cluster, backend, matrix_app, admin_matrix=True, direct_live=True) as (f, ctx, p, t):
        live = live_flow(p, ctx, cluster, f, full=False)
        admin = open_admin_matrix(p, f)
        p.screenshot(path="/private/tmp/mytv-app-demo-both-admin.png", full_page=True)
        results["both"] = {**assert_route_isolation(f, t, p, "both"), **live, **admin}

    with scenario(browser, cluster, backend, matrix_app, role="user", admin_matrix=True, direct_live=False) as (f, ctx, p, t):
        p.wait_for_timeout(200)
        if p.locator("#nav-admin").count() != 0 or p.locator("#pilot-matrix-open").count() != 0:
            raise RuntimeError("user_admin_control_present")
        probe = p.evaluate("""async () => { const r = await fetch('/api/admin/pilot-matrix', {cache:'no-store'});
          let b = null; try { b = await r.json(); } catch {} return {status:r.status, code:b?.error?.code || null}; }""")
        if probe.get("status") != 403 or probe.get("code") != "admin_required":
            raise RuntimeError(f"user_matrix_mock_status_invalid:{probe}")
        p.goto(cluster.site_origin + "/admin", wait_until="domcontentloaded")
        wait_app_ready(p)
        wait_mounted(p)
        p.wait_for_timeout(150)
        if p.locator("#pilot-matrix-open").count() != 0:
            raise RuntimeError("user_forbidden_page_matrix_button_present")
        if f.matrix_calls != [("user", 403)]:
            raise RuntimeError(f"user_matrix_mock_log_invalid:{f.matrix_calls}")
        results["user_403_mock"] = {**assert_route_isolation(f, t, p, "user-403-mock"),
                                    "status": 403, "mock": "fixture_auth"}

    counts_after = backend.fetch_counts()
    if (counts_before.get("status") != "known" or counts_after.get("status") != "known"
            or counts_before.get("attempts") != 0 or counts_after.get("attempts") != 0):
        raise RuntimeError(f"node_outbound_attempts_not_zero:{counts_before}->{counts_after}")
    sanitize = qa._make_sanitizer(cluster, backend)
    print(f"smoke PASS chrome={sanitize(browser.version)} source=installed spki=loopback_pin resolver=loopback_only headless=true")
    wanted = ("external_requests", "blocked_external", "blocked_proxy", "media_requests", "v2Plans", "v2Stops",
              "denominator", "rows", "unknown", "status", "mock", "offlineStoppedPlaying", "offlineOnlineAutoReplay",
              "offlineManualRetryItem", "retryItem")
    for name in ("closed", "admin_matrix", "direct_live", "both", "user_403_mock"):
        item = results[name]
        print(f"  {name}: {json.dumps({k: item[k] for k in wanted if k in item}, ensure_ascii=False, separators=(',', ':'))}")
    print(f"  node_outbound_attempts_before={counts_before['attempts']} after={counts_after['attempts']} status=known")


def run_demo(args: argparse.Namespace) -> int:
    missing = missing_files(REPO_ROOT)
    if missing:
        print("缺少依赖: " + ", ".join(missing), file=sys.stderr)
        return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:
        print(f"缺少 Python Playwright: {type(error).__name__}", file=sys.stderr)
        return 2
    cluster, backend = media_mod.PilotCluster(REPO_ROOT), None
    sanitize = qa._make_sanitizer(cluster, None)
    try:
        cluster.prepare().start()
        backend = demo.DemoBackend(REPO_ROOT, cluster.media_origin, ["live"])
        backend.start(timeout=45.0)
        cluster.configure_node(backend.port, backend.csrf)
        sanitize = qa._make_sanitizer(cluster, backend)
        matrix_app = matrix.MatrixApplication(REPO_ROOT)
        with sync_playwright() as playwright:
            browser, info = launch_chrome(playwright, cluster, headless=bool(args.smoke))
            try:
                if args.smoke:
                    smoke_pass(browser, cluster, backend, matrix_app)
                    return 0
                fixture, context, page, tracker = open_fixture_page(
                    browser, cluster, backend, matrix_app, role=args.role,
                    admin_matrix=args.admin_matrix, direct_live=args.direct_live)
                try:
                    page.goto(cluster.site_origin + "/live", wait_until="domcontentloaded")
                    wait_app_ready(page)
                    wait_mounted(page)
                    print("本地隔离产品集成已就绪 "
                          f"role={args.role} admin-matrix={'on' if args.admin_matrix else 'off'} "
                          f"direct-live={'on' if args.direct_live else 'off'} chrome={sanitize(info['version'])}")
                    print("页面：" + sanitize(cluster.site_origin) + "/live ；仅本机回环，关闭窗口或按 Ctrl+C 结束。")
                    stop, previous = [False], signal.signal(signal.SIGINT, lambda *_: stop.__setitem__(0, True))
                    try:
                        while browser.is_connected() and not page.is_closed() and not stop[0]:
                            page.wait_for_timeout(120)
                    except Exception:
                        pass
                    finally:
                        signal.signal(signal.SIGINT, previous)
                    return 0
                finally:
                    context.close()
            finally:
                browser.close()
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        print("FAIL: " + sanitize(f"{type(error).__name__}: {error}"), file=sys.stderr)
        return 1
    finally:
        if backend is not None:
            backend.stop()
        cluster.stop()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.2 local isolated product integration fixture")
    parser.add_argument("--admin-matrix", action="store_true", help="显式启用管理员兼容矩阵入口（默认关闭）")
    parser.add_argument("--direct-live", action="store_true", help="显式启用直连合成直播入口（默认关闭）")
    parser.add_argument("--smoke", action="store_true", help="真 Chrome 无头联调关闭/单开/双开、mock 403、后台点击与直播链路")
    parser.add_argument("--role", choices=("admin", "user"), default="admin", help="夹具固定身份（默认 admin）")
    args = parser.parse_args(argv)
    return run_demo(args)


if __name__ == "__main__":
    raise SystemExit(main())
