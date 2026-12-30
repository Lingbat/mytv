#!/usr/bin/env python3
"""0.17.2 formal compiled-pilot UI acceptance using installed Chrome.

Serves the already-built ``dist/pages-pilot`` files through Playwright. The
admin matrix mock is generated from a temporary esbuild bundle of the real
``buildDirectMatrixPayload`` and ``readDirectEgressSnapshot`` TS sources; admin
config and v2 plan rejection are explicit same-origin API mocks. Auth/business
APIs reuse ``app_demo.py``'s loopback identity fixture. The legacy
``app-integration.js`` mount is never injected or requested. Every request to
any non-site origin is aborted and recorded; no real media is loaded.
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable

sys.dont_write_bytecode = True

try:  # Supports both script and module execution.
    from . import app_demo, media as media_mod, qa
except ImportError:  # pragma: no cover
    import app_demo  # type: ignore
    import media as media_mod  # type: ignore
    import qa  # type: ignore

REPO_ROOT = Path(__file__).resolve().parents[2]
DIST_ROOT = REPO_ROOT / "dist" / "pages-pilot"
DIRECT_MATRIX_SOURCE = REPO_ROOT / "src" / "worker" / "lib" / "direct-matrix.ts"
DIRECT_EGRESS_SOURCE = REPO_ROOT / "src" / "worker" / "lib" / "direct-egress.ts"
ESBUILD_BIN = REPO_ROOT / "node_modules" / ".bin" / "esbuild"
PILOT_CONFIG_PATH = "/api/admin/pilot-config"
PILOT_MATRIX_PATH = "/api/admin/pilot-matrix"
PLANS_PATH = "/api/v2/playback/plans"
RENEW_PATH = "/api/v2/playback/leases/renew"
STOP_PATH = "/api/v2/playback/leases/stop"
V2_PATHS = frozenset({PLANS_PATH, RENEW_PATH, STOP_PATH})
LEGACY_MOUNT_PATH = app_demo.MOUNT_URL
LEGACY_INTEGRATION_PATH = "/scripts/direct-pilot/app-integration.js"
APP_IMPORT = "import {installDirectPilot} from './direct-pilot.js'; installDirectPilot({getAuth:()=>authState,Hls:window.Hls});"
LIVE_ITEM_ID = "cgtn"
LIVE_MEDIA_ORIGIN = "https://pilot-media.invalid"
LIVE_URL_SHA256 = "0" * 64
FIXTURE_COOKIE = "mytv_formal_fixture=fixture"

def validate_real_matrix_payload(payload: Any) -> None:
    def fail(reason: str) -> None:
        raise RuntimeError("real_matrix_contract:" + reason)

    if not isinstance(payload, dict) or payload.get("view") != "admin":
        fail("view")
    rows = payload.get("rows")
    if payload.get("fixed_denominator") != 40 or not isinstance(rows, list) or len(rows) != 40:
        fail("denominator")
    if len(payload.get("sources") or []) != 8 or len(payload.get("terminals") or []) != 5:
        fail("shape")
    if any(not isinstance(row, dict) or row.get("status") != "unknown" for row in rows):
        fail("unknown_rows")
    keys = ("source_version", "content_entry", "device_family", "playback_engine")
    if any(set((row.get("key_parts") or {}).keys()) != set(keys) for row in rows):
        fail("key_dimensions")
    if any(row.get("row_key") != "|".join(str(row["key_parts"][key]) for key in keys) for row in rows):
        fail("row_key")
    pilot_source = next((item for item in payload["sources"] if isinstance(item, dict) and item.get("id") == "pilot-r1"), None)
    if not pilot_source or pilot_source.get("label") != "v2 直连直播试点":
        fail("pilot_label")
    if pilot_source.get("source_version") != "pilot/r1" or pilot_source.get("content_entry") != "live":
        fail("pilot_key")
    pilot_row = next((row for row in rows if row.get("source_id") == "pilot-r1"), None)
    if not pilot_row or pilot_row["key_parts"]["source_version"] != "pilot/r1" or pilot_row["key_parts"]["content_entry"] != "live":
        fail("pilot_row_key")
    egress = payload.get("egress")
    if not isinstance(egress, dict) or egress.get("schema") != "mytv.direct-egress.v1" or egress.get("scope") != "control-handler-only":
        fail("egress_shape")
    measurement = egress.get("measurement")
    if not isinstance(measurement, dict) or set(measurement) != {"networkLayer", "mediaRequests", "mediaBytes"}:
        fail("egress_measurement")
    if measurement.get("networkLayer") != "not-observed" or measurement.get("mediaRequests") is not None or measurement.get("mediaBytes") is not None:
        fail("egress_unknown_media")
    operations = egress.get("operations")
    if not isinstance(operations, dict) or set(operations) != {"plan", "renew", "stop"}:
        fail("egress_operations")
    if any(not isinstance(counters, dict) or any(value != 0 for value in counters.values()) for counters in operations.values()):
        fail("egress_operation_counters")
    circuit = egress.get("circuit")
    if not isinstance(circuit, dict) or circuit.get("state") != "closed" or circuit.get("threshold") != 5 or circuit.get("cooldownMs") != 30000:
        fail("egress_circuit")


def load_real_matrix_payload() -> dict[str, Any]:
    """Temporarily esbuild the real TS builders; no source or dist files are written."""
    node = shutil.which("node")
    if not node or not ESBUILD_BIN.is_file():
        raise RuntimeError("matrix_source_tool_missing")
    entry = "\n".join([
        f"import {{ buildDirectMatrixPayload }} from {json.dumps(str(DIRECT_MATRIX_SOURCE))};",
        f"import {{ readDirectEgressSnapshot }} from {json.dumps(str(DIRECT_EGRESS_SOURCE))};",
        "process.stdout.write(JSON.stringify({...buildDirectMatrixPayload(), egress: readDirectEgressSnapshot()}));",
    ])
    with tempfile.TemporaryDirectory(prefix="mytv-formal-matrix-") as temp_dir:
        bundle = Path(temp_dir) / "matrix.cjs"
        built = subprocess.run(
            [str(ESBUILD_BIN), "--bundle", "--platform=node", "--format=cjs", "--loader=ts", "--log-level=error", f"--outfile={bundle}"],
            input=entry, text=True, capture_output=True, cwd=REPO_ROOT, timeout=30,
        )
        if built.returncode != 0:
            raise RuntimeError("matrix_source_esbuild_failed:" + built.stderr.strip()[:160])
        ran = subprocess.run([node, str(bundle)], text=True, capture_output=True, cwd=REPO_ROOT, timeout=30)
        if ran.returncode != 0:
            raise RuntimeError("matrix_source_exec_failed:" + ran.stderr.strip()[:160])
        try:
            payload = json.loads(ran.stdout)
        except json.JSONDecodeError as error:
            raise RuntimeError("matrix_source_json_invalid") from error
    validate_real_matrix_payload(payload)
    return payload


def _v2_error(status: int, code: str, message: str) -> dict[str, Any]:
    return {"version": 2, "error": {"code": code, "message": message}}


class MockPilotApi:
    """Explicit same-origin mocks for the pilot admin config, matrix and v2 plan."""

    def __init__(self, scenario: str, role: str, matrix_payload: dict[str, Any]) -> None:
        self.scenario = scenario
        self.role = role
        self.matrix_payload = matrix_payload
        self.config_calls: list[dict[str, Any]] = []
        self.matrix_calls: list[dict[str, Any]] = []
        self.plan_calls: list[dict[str, Any]] = []
        self.renew_calls: list[dict[str, Any]] = []
        self.stop_calls: list[dict[str, Any]] = []

    def live_payload(self) -> dict[str, Any]:
        return {
            "adminMatrix": False,
            "live": {
                "itemId": LIVE_ITEM_ID,
                "mediaOrigin": LIVE_MEDIA_ORIGIN,
                "urlSha256": LIVE_URL_SHA256,
            },
        }

    def handle(self, route: Any, request: Any, method: str, path: str,
               reply_json: Callable[[int, Any, str], None]) -> bool:
        if path == PILOT_CONFIG_PATH:
            if method != "GET":
                self.config_calls.append({"method": method, "status": 405})
                reply_json(405, {"error": {"code": "method_not_allowed", "message": "仅支持 GET"}}, method)
                return True
            if self.scenario == "closed":
                status, payload = 404, {"error": {"code": "not_found", "message": "接口不存在"}}
            elif self.role != "admin":
                status, payload = 403, {"error": {"code": "admin_required", "message": "需要管理员权限"}}
            elif self.scenario == "matrix":
                status, payload = 200, {"adminMatrix": True, "live": None}
            elif self.scenario == "live":
                status, payload = 200, self.live_payload()
            else:
                status, payload = 404, {"error": {"code": "not_found", "message": "接口不存在"}}
            self.config_calls.append({"method": method, "status": status})
            reply_json(status, payload, method)
            return True

        if path == PILOT_MATRIX_PATH:
            if method != "GET":
                self.matrix_calls.append({"method": method, "status": 405})
                reply_json(405, {"error": {"code": "method_not_allowed", "message": "仅支持 GET"}}, method)
                return True
            if self.scenario == "closed":
                status, payload = 404, {"error": {"code": "not_found", "message": "接口不存在"}}
            elif self.role != "admin":
                status, payload = 403, {"error": {"code": "admin_required", "message": "需要管理员权限"}}
            elif self.scenario != "matrix":
                status, payload = 404, {"error": {"code": "not_found", "message": "接口不存在"}}
            else:
                status, payload = 200, self.matrix_payload
            self.matrix_calls.append({"method": method, "status": status})
            reply_json(status, payload, method)
            return True

        if path == PLANS_PATH:
            body: Any = None
            try:
                body = request.post_data_json
            except Exception:
                body = None
            self.plan_calls.append({
                "method": method,
                "hasCsrf": bool(request.headers.get("x-csrf-token")),
                "mediaPolicy": body.get("mediaPolicy") if isinstance(body, dict) else None,
                "itemId": ((body.get("media") or {}).get("itemId") if isinstance(body, dict) else None),
            })
            if method != "POST":
                reply_json(405, _v2_error(405, "method_not_allowed", "仅支持 POST"), method)
            elif self.scenario != "live":
                reply_json(404, _v2_error(404, "not_found", "接口不存在"), method)
            else:
                # Matches the Worker's stop-signal response and the client's no-fallback path.
                reply_json(503, _v2_error(503, "strict_direct_unavailable", "UI 验收模拟：直连停签拒绝"), method)
            return True

        if path == RENEW_PATH:
            self.renew_calls.append({"method": method})
            reply_json(404, _v2_error(404, "not_found", "模拟未启用续租"), method)
            return True

        if path == STOP_PATH:
            self.stop_calls.append({"method": method})
            reply_json(200, {"version": 2, "ok": True}, method)
            return True
        return False


class _IdentityFixture(app_demo.AppFixture):
    """Reuse app_demo's identity/business API handler without its legacy mount HTML."""

    def __init__(self, cluster: media_mod.PilotCluster, role: str) -> None:
        self.cluster = cluster
        self.matrix_app = object()
        self.role = role
        self.identity_id = f"fixture-{role}"
        self.auth = {
            "user": {"id": self.identity_id, "username": self.identity_id, "role": role},
            "csrfToken": app_demo.FIXTURE_CSRF,
            "expiresAt": app_demo.FIXTURE_EXPIRES_AT,
        }
        self.matrix_calls: list[tuple[str, int]] = []
        self.unexpected_api: list[str] = []


class FormalFixture:
    """Serves dist/pages-pilot and reuses app_demo's identity API handler."""

    def __init__(self, cluster: media_mod.PilotCluster, scenario: str, role: str, matrix_payload: dict[str, Any]) -> None:
        self.cluster = cluster
        self.scenario = scenario
        self.role = role
        self.site_origin = cluster.site_origin
        self.mock = MockPilotApi(scenario, role, matrix_payload)
        self.identity = _IdentityFixture(cluster, role)
        self.requested_paths: list[str] = []
        self.blocked_non_loopback: list[str] = []
        self.blocked_non_site: list[str] = []
        self.blocked_proxy: list[str] = []
        self.blocked_legacy: list[str] = []
        self.blocked_websockets: list[str] = []
        self.static_missing: list[str] = []
        self.console: list[dict[str, str]] = []
        self.page_errors: list[str] = []

    @staticmethod
    def _headers(content_type: str) -> dict[str, str]:
        return {
            "Content-Type": content_type,
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
            "Content-Security-Policy": (
                "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                "media-src 'none'; connect-src 'self'; img-src 'self' data:; "
                "font-src 'self' data:; worker-src 'self' blob:; object-src 'none'; "
                "base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
            ),
        }

    def _respond(self, route: Any, status: int, body: bytes, content_type: str, method: str = "GET") -> None:
        route.fulfill(
            status=status,
            headers=self._headers(content_type),
            body=b"" if method == "HEAD" else body,
        )

    def _json(self, route: Any, status: int, payload: Any, method: str = "GET") -> None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self._respond(route, status, body, "application/json; charset=utf-8", method)

    def _static_file(self, path: str) -> Path | None:
        relative = urllib.parse.unquote(path).lstrip("/")
        candidate = (DIST_ROOT / relative).resolve()
        try:
            candidate.relative_to(DIST_ROOT.resolve())
        except ValueError:
            return None
        return candidate if candidate.is_file() else None

    @staticmethod
    def _mime(path: Path) -> str:
        fixed = {
            ".js": "text/javascript; charset=utf-8",
            ".mjs": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".html": "text/html; charset=utf-8",
            ".svg": "image/svg+xml",
            ".json": "application/json; charset=utf-8",
        }
        return fixed.get(path.suffix.lower()) or mimetypes.guess_type(path.name)[0] or "application/octet-stream"

    def route(self, route: Any) -> None:
        request = route.request
        parsed = urllib.parse.urlsplit(request.url)
        path = urllib.parse.unquote(parsed.path or "/")
        method = request.method.upper()
        origin = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
        host = (parsed.hostname or "").lower()
        is_loopback = host in {"127.0.0.1", "localhost", "::1"}
        if origin != self.site_origin:
            if is_loopback:
                self.blocked_non_site.append(path[:160])
            else:
                self.blocked_non_loopback.append(path[:160])
            return route.abort("blockedbyclient")

        self.requested_paths.append(path)
        if path == "/sw.js":
            return self._respond(route, 404, b"", "text/javascript; charset=utf-8", method)
        if path in {LEGACY_MOUNT_PATH, LEGACY_INTEGRATION_PATH}:
            self.blocked_legacy.append(path)
            return self._json(route, 404, {"error": {"code": "legacy_mount_disabled"}}, method)
        if path == "/api/__pilot_counts" or path.startswith("/api/__pilot_counts/") or path.endswith("/__pilot_counts"):
            return self._json(route, 404, {"error": {"code": "not_found"}}, method)
        if path == "/p" or path.startswith("/p/"):
            self.blocked_proxy.append(path[:160])
            return self._json(route, 410, {"error": {"code": "proxy_not_available"}}, method)
        if path.startswith("/api/"):
            if self.mock.handle(route, request, method, path, lambda status, payload, m: self._json(route, status, payload, m)):
                return
            if path in V2_PATHS:
                return self._json(route, 404, _v2_error(404, "not_found", "接口不存在"), method)
            return self.identity._api(route, request, method, path, parsed)
        if method not in {"GET", "HEAD"}:
            return self._json(route, 405, {"error": {"code": "method_not_allowed"}}, method)
        if path in app_demo.SPA_PATHS:
            return self._respond(route, 200, (DIST_ROOT / "index.html").read_bytes(), "text/html; charset=utf-8", method)
        local = self._static_file(path)
        if local is not None:
            return self._respond(route, 200, local.read_bytes(), self._mime(local), method)
        self.static_missing.append(path[:160])
        return self._json(route, 404, {"error": {"code": "not_found"}}, method)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _sanitize(text: Any, cluster: media_mod.PilotCluster) -> str:
    value = str(text)
    for origin, label in (
        (cluster.site_origin, "<site-origin>"),
        (cluster.media_origin, "<media-origin>"),
        (cluster.trap_origin, "<trap-origin>"),
        (LIVE_MEDIA_ORIGIN, "<mock-media-origin>"),
    ):
        if origin:
            value = value.replace(origin, label)
    return value[:300]


def preflight() -> dict[str, str]:
    required = [
        DIST_ROOT / "index.html", DIST_ROOT / "assets" / "app.js",
        DIST_ROOT / "assets" / "direct-pilot.js", DIST_ROOT / "_worker.js",
        DIRECT_MATRIX_SOURCE, DIRECT_EGRESS_SOURCE,
    ]
    missing = [str(path.relative_to(REPO_ROOT)) for path in required if not path.is_file() or path.stat().st_size == 0]
    if missing:
        raise RuntimeError("formal_pilot_dist_missing:" + ",".join(missing))
    index_text = (DIST_ROOT / "index.html").read_text(encoding="utf-8")
    if LEGACY_MOUNT_PATH in index_text or "app-integration.js" in index_text:
        raise RuntimeError("legacy_app_integration_in_dist_index")
    app_text = (DIST_ROOT / "assets" / "app.js").read_text(encoding="utf-8")
    if not app_text.rstrip().endswith(APP_IMPORT):
        raise RuntimeError("formal_direct_pilot_import_missing_at_app_tail")
    if "installDirectPilot" not in (DIST_ROOT / "assets" / "direct-pilot.js").read_text(encoding="utf-8"):
        raise RuntimeError("formal_direct_pilot_bundle_invalid")
    hashes = {
        "index.html": _sha256(DIST_ROOT / "index.html"),
        "assets/app.js": _sha256(DIST_ROOT / "assets" / "app.js"),
        "assets/direct-pilot.js": _sha256(DIST_ROOT / "assets" / "direct-pilot.js"),
        "_worker.js": _sha256(DIST_ROOT / "_worker.js"),
    }
    return hashes


def _wait_until(predicate: Callable[[], bool], label: str, timeout: float = 8.0, page: Any = None) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        if page is not None:
            page.wait_for_timeout(30)
        else:
            time.sleep(0.03)
    raise RuntimeError(f"timeout:{label}")


def _open_page(browser: Any, cluster: media_mod.PilotCluster, scenario: str, role: str,
               matrix_payload: dict[str, Any]) -> tuple[FormalFixture, Any, Any]:
    fixture = FormalFixture(cluster, scenario, role, matrix_payload)
    context = browser.new_context(
        ignore_https_errors=False, service_workers="block",
        viewport={"width": 1280, "height": 900}, permissions=[],
    )
    qa._install_browser_cookie(context, cluster, FIXTURE_COOKIE)
    qa._install_csp_observer(context, cluster)
    context.grant_permissions(["local-network-access"], origin=cluster.site_origin)
    context.route("**/*", fixture.route)
    if hasattr(context, "route_web_socket"):
        def block_websocket(socket: Any) -> None:
            parsed = urllib.parse.urlsplit(socket.url)
            path = parsed.path or "/"
            fixture.blocked_websockets.append(path[:160])
            if (parsed.hostname or "").lower() in {"127.0.0.1", "localhost", "::1"}:
                fixture.blocked_non_site.append(path[:160])
            else:
                fixture.blocked_non_loopback.append(path[:160])
            try:
                socket.close(code=1008, reason="blocked_by_formal_qa")
            except Exception:
                pass
        context.route_web_socket("**/*", block_websocket)
    page = context.new_page()
    page.set_default_timeout(15_000)

    def on_console(message: Any) -> None:
        location = message.location or {}
        url = str(location.get("url") or "")
        path = urllib.parse.urlsplit(url).path if url else ""
        fixture.console.append({
            "type": str(message.type),
            "text": _sanitize(message.text, cluster),
            "path": _sanitize(path, cluster),
        })

    def on_page_error(error: Any) -> None:
        fixture.page_errors.append(_sanitize(error, cluster))

    page.on("console", on_console)
    page.on("pageerror", on_page_error)
    return fixture, context, page


def _is_expected_mock_console(entry: dict[str, str], scenario: str) -> bool:
    text, path = entry.get("text", ""), entry.get("path", "")
    if entry.get("type") != "error" or "Failed to load resource" not in text:
        return False
    if scenario == "closed" and path == PILOT_CONFIG_PATH and "404" in text:
        return True
    if scenario == "ordinary_user" and path in {PILOT_CONFIG_PATH, PILOT_MATRIX_PATH} and "403" in text:
        return True
    if scenario == "live" and path == PLANS_PATH and "503" in text:
        return True
    return False


def _finish_scenario(fixture: FormalFixture, page: Any, label: str) -> dict[str, Any]:
    csp = page.evaluate("() => Array.isArray(window.__cspViolations) ? window.__cspViolations.slice(0, 20) : []")
    sw = app_demo.service_worker_state(page)
    console_errors = [item for item in fixture.console if item["type"] == "error"]
    expected_mock_console = [item for item in console_errors if _is_expected_mock_console(item, fixture.scenario)]
    unexpected_console = [item for item in console_errors if item not in expected_mock_console]
    problems: list[str] = []
    if fixture.identity.unexpected_api:
        problems.append("unexpected_api=" + ",".join(fixture.identity.unexpected_api[:4]))
    if fixture.static_missing:
        problems.append("static_missing=" + ",".join(fixture.static_missing[:4]))
    if fixture.blocked_non_loopback or fixture.blocked_non_site or fixture.blocked_websockets:
        problems.append("blocked_network=" + str(len(fixture.blocked_non_loopback) + len(fixture.blocked_non_site) + len(fixture.blocked_websockets)))
    if fixture.blocked_proxy:
        problems.append("blocked_proxy=" + ",".join(fixture.blocked_proxy[:3]))
    if fixture.blocked_legacy:
        problems.append("blocked_legacy=" + ",".join(fixture.blocked_legacy[:3]))
    if fixture.page_errors:
        problems.append("page_errors=" + "|".join(fixture.page_errors[:2]))
    if unexpected_console:
        problems.append("console_errors=" + json.dumps(unexpected_console[:2], ensure_ascii=False, separators=(",", ":")))
    if csp:
        problems.append("csp_violations=" + json.dumps(csp[:2], ensure_ascii=False, separators=(",", ":")))
    if sw.get("controller") or int(sw.get("registrations") or 0) != 0:
        problems.append("service_worker_active")
    summary = {
        "consoleErrors": len(console_errors),
        "expectedMockHttpConsoleErrors": len(expected_mock_console),
        "unexpectedConsoleErrors": len(unexpected_console),
        "consoleWarnings": sum(1 for item in fixture.console if item["type"] == "warning"),
        "pageErrors": len(fixture.page_errors),
        "cspViolations": len(csp),
        "blockedNonLoopback": len(fixture.blocked_non_loopback),
        "blockedNonSite": len(fixture.blocked_non_site),
        "blockedWebSockets": len(fixture.blocked_websockets),
        "blockedProxy": len(fixture.blocked_proxy),
        "blockedLegacyMount": len(fixture.blocked_legacy),
        "unexpectedApi": len(fixture.identity.unexpected_api),
        "staticMissing": len(fixture.static_missing),
        "serviceWorker": sw,
    }
    if problems:
        raise RuntimeError(f"{label}:" + ";".join(problems))
    return summary


def _goto(page: Any, origin: str, path: str) -> None:
    page.goto(origin + path, wait_until="domcontentloaded")
    app_demo.wait_app_ready(page)


def run(browser: Any, cluster: media_mod.PilotCluster, matrix_payload: dict[str, Any]) -> dict[str, Any]:
    results: dict[str, Any] = {}

    # 1. Default closed: F1 returns 404, client stays silent and preserves the page.
    fixture, context, page = _open_page(browser, cluster, "closed", "admin", matrix_payload)
    try:
        _goto(page, cluster.site_origin, "/live")
        _wait_until(lambda: len(fixture.mock.config_calls) == 1, "closed_config_404", page=page)
        page.wait_for_timeout(200)
        if fixture.mock.config_calls[0]["status"] != 404:
            raise RuntimeError("closed_config_not_404")
        if page.locator("#direct-pilot-controls").count() != 0:
            raise RuntimeError("closed_live_controls_visible")
        if page.locator("#player-panel #video-player").count() != 1:
            raise RuntimeError("closed_original_player_missing")
        page.locator("#nav-admin").click()
        page.wait_for_url("**/admin")
        page.wait_for_selector("#admin-panel", state="visible")
        page.wait_for_timeout(200)
        if page.locator("#pilot-matrix-open").count() != 0 or fixture.mock.matrix_calls:
            raise RuntimeError("closed_matrix_entry_or_call_present")
        results["closed"] = {
            "configStatus": 404, "matrixCalls": len(fixture.mock.matrix_calls),
            "liveControls": 0, "matrixEntry": 0, "planCalls": len(fixture.mock.plan_calls),
            **_finish_scenario(fixture, page, "closed"),
        }
    finally:
        context.close()

    # 2. Ordinary user: no admin probe/UI; mocked admin APIs deny defense-in-depth.
    fixture, context, page = _open_page(browser, cluster, "ordinary_user", "user", matrix_payload)
    try:
        _goto(page, cluster.site_origin, "/live")
        _wait_until(lambda: "/assets/direct-pilot.js" in fixture.requested_paths, "user_direct_pilot_bundle_loaded", page=page)
        page.wait_for_timeout(250)
        if fixture.mock.config_calls or fixture.mock.matrix_calls or fixture.mock.plan_calls:
            raise RuntimeError("ordinary_user_client_probed_pilot_api")
        if page.locator("#direct-pilot-controls").count() != 0 or page.locator("#nav-admin").count() != 0:
            raise RuntimeError("ordinary_user_pilot_ui_visible")
        deny = page.evaluate("""async () => {
          const read = async (path) => {
            const response = await fetch(path, {credentials:'same-origin', cache:'no-store', headers:{Accept:'application/json'}});
            let body = null; try { body = await response.json(); } catch {}
            return {status: response.status, code: body && body.error ? body.error.code : null};
          };
          return {config: await read('/api/admin/pilot-config'), matrix: await read('/api/admin/pilot-matrix')};
        }""")
        if deny["config"]["status"] != 403 or deny["matrix"]["status"] != 403:
            raise RuntimeError("ordinary_user_mock_deny_invalid:" + json.dumps(deny, ensure_ascii=False))
        page.wait_for_timeout(100)
        results["ordinary_user"] = {
            "webUiConfigProbes": 0, "webUiMatrixCalls": 0,
            "mockConfigDeny": deny["config"], "mockMatrixDeny": deny["matrix"],
            "directPilotControls": 0, "adminNav": 0,
            **_finish_scenario(fixture, page, "ordinary_user"),
        }
    finally:
        context.close()

    # 3. Admin matrix: real admin shell mounts the entry, opens it, renders 40 unknown rows.
    fixture, context, page = _open_page(browser, cluster, "matrix", "admin", matrix_payload)
    try:
        _goto(page, cluster.site_origin, "/admin")
        page.wait_for_selector("#admin-panel", state="visible")
        page.wait_for_selector("#pilot-matrix-open", state="visible", timeout=10_000)
        if page.locator("#direct-pilot-controls").count() != 0:
            raise RuntimeError("matrix_scenario_live_controls_visible")
        with page.expect_response(
            lambda response: urllib.parse.urlsplit(response.url).path == PILOT_MATRIX_PATH
            and response.request.method == "GET", timeout=10_000
        ) as response_info:
            page.locator("#pilot-matrix-open").click()
        response = response_info.value
        payload = response.json()
        if response.status != 200 or payload.get("view") != "admin" or payload.get("fixed_denominator") != 40:
            raise RuntimeError(f"admin_matrix_payload_invalid:{response.status}")
        if len(payload.get("rows") or []) != 40 or len(payload.get("sources") or []) != 8 or len(payload.get("terminals") or []) != 5:
            raise RuntimeError("admin_matrix_shape_invalid")
        if any(row.get("status") != "unknown" for row in payload["rows"]):
            raise RuntimeError("admin_matrix_non_unknown_mock")
        if payload.get("egress") != matrix_payload.get("egress"):
            raise RuntimeError("admin_matrix_egress_mock_mismatch")
        page.wait_for_selector("#pilot-matrix-dialog[open]", state="visible")
        page.wait_for_selector("#pilot-matrix-content", state="visible")
        page.wait_for_function("() => document.querySelectorAll('#pilot-matrix-rows tr').length === 40", timeout=8_000)
        dialog_open = page.locator("#pilot-matrix-dialog").evaluate("(el) => el.open === true && !el.hidden && el.getClientRects().length > 0")
        rows = page.locator("#pilot-matrix-rows tr")
        unknown = page.locator('#pilot-matrix-rows tr[data-status="unknown"]')
        count_text = page.locator("#pilot-matrix-count").inner_text()
        unknown_attr = page.locator("#pilot-matrix-count").get_attribute("data-unknown-count")
        error_hidden = page.locator("#pilot-matrix-error-state").evaluate("(el) => el.hidden === true")
        if not dialog_open or rows.count() != 40 or unknown.count() != 40 or unknown_attr != "40" or "其中未知 40 个" not in count_text or not error_hidden:
            raise RuntimeError(f"admin_matrix_dom_invalid:rows={rows.count()},unknown={unknown.count()},attr={unknown_attr}")
        pilot_rows = rows.filter(has_text="v2 直连直播试点")
        expected_pilot_row_key = next(row["row_key"] for row in payload["rows"] if row["source_id"] == "pilot-r1")
        actual_pilot_row_key = pilot_rows.first.get_attribute("data-row-key") if pilot_rows.count() else None
        if pilot_rows.count() != 5 or actual_pilot_row_key != expected_pilot_row_key or len(str(actual_pilot_row_key).split("|")) != 4:
            raise RuntimeError(f"admin_matrix_pilot_label_or_key_invalid:{pilot_rows.count()}:{actual_pilot_row_key}")
        egress = page.locator("#pilot-matrix-egress")
        egress_count = egress.count()
        egress_visible = egress_count == 1 and egress.is_visible()
        egress_state = egress.get_attribute("data-egress-state") if egress_count == 1 else None
        circuit_state = egress.get_attribute("data-circuit-state") if egress_count == 1 else None
        if not egress_visible or egress_state != "ready" or circuit_state != "closed":
            raise RuntimeError(f"admin_matrix_egress_state_invalid:{egress_count}:{egress_state}:{circuit_state}")
        egress_text = egress.inner_text()
        required_egress_text = (
            "控制面观测（单实例）",
            "仅统计当前单个 Worker 实例内存中经过控制面守卫的调用，不跨实例、不持久化，重启后归零",
            "媒体传输层流量未采集，显示为未知",
            "观测范围：仅单实例控制面处理器",
            "网络层媒体流量：未采集",
            "媒体请求：未知（未采集）",
            "媒体字节：未知（未采集）",
        )
        if {text for text in required_egress_text if text not in egress_text} or "媒体请求：0" in egress_text or "媒体字节：0" in egress_text:
            raise RuntimeError("admin_matrix_egress_unknown_media_copy_invalid")
        network_layer_text = egress.locator("[data-egress-network-layer]").inner_text()
        media_requests_text = egress.locator("[data-egress-media-requests]").inner_text()
        media_bytes_text = egress.locator("[data-egress-media-bytes]").inner_text()
        if egress.locator("[data-egress-network-layer]").get_attribute("data-egress-network-layer") != "未采集" or network_layer_text != "网络层媒体流量：未采集":
            raise RuntimeError("admin_matrix_egress_network_layer_invalid")
        if media_requests_text != "媒体请求：未知（未采集）" or media_bytes_text != "媒体字节：未知（未采集）":
            raise RuntimeError("admin_matrix_egress_media_flow_invalid")
        operation_cells_zero = True
        for operation in ("plan", "renew", "stop"):
            cells = [text.strip() for text in egress.locator(f'[data-egress-operation="{operation}"] [data-egress-counter]').all_text_contents()]
            if len(cells) != 6 or any(value != "0" for value in cells):
                operation_cells_zero = False
                break
        if not operation_cells_zero:
            raise RuntimeError("admin_matrix_egress_control_counters_invalid")
        if fixture.mock.matrix_calls != [{"method": "GET", "status": 200}]:
            raise RuntimeError("admin_matrix_mock_call_mismatch")
        results["admin_matrix"] = {
            "dialogOpen": dialog_open, "rows": rows.count(), "unknownRows": unknown.count(),
            "unknownCountAttr": unknown_attr, "httpStatus": response.status,
            "sources": len(payload["sources"]), "terminals": len(payload["terminals"]),
            "pilotLabel": "v2 直连直播试点", "pilotLabelRows": pilot_rows.count(),
            "pilotRowKey": actual_pilot_row_key, "pilotRowKeyDimensions": len(str(actual_pilot_row_key).split("|")),
            "egressInstances": egress_count, "egressVisible": egress_visible,
            "egressState": egress_state, "egressCircuitState": circuit_state,
            "egressNetworkLayer": network_layer_text,
            "egressMediaRequests": media_requests_text, "egressMediaBytes": media_bytes_text,
            "egressControlCountersZero": operation_cells_zero,
            **_finish_scenario(fixture, page, "admin_matrix"),
        }
    finally:
        context.close()

    # 4. Live pilot: consent gate, mocked plan rejection without fallback, SPA leave cleanup.
    fixture, context, page = _open_page(browser, cluster, "live", "admin", matrix_payload)
    try:
        _goto(page, cluster.site_origin, "/live")
        page.wait_for_selector("#direct-pilot-controls", state="visible", timeout=10_000)
        if len(fixture.mock.config_calls) != 1 or fixture.mock.config_calls[0]["status"] != 200:
            raise RuntimeError("live_config_mock_not_loaded")
        if page.locator("#direct-pilot-consent").is_checked():
            raise RuntimeError("live_consent_prechecked")
        if not page.locator("#direct-pilot-start").is_disabled():
            raise RuntimeError("live_start_enabled_before_consent")
        if fixture.mock.plan_calls:
            raise RuntimeError("live_plan_before_consent")
        controls_text = page.locator("#direct-pilot-controls").inner_text()
        if "不会自动回退" not in controls_text or "暴露当前网络 IP 地址" not in controls_text:
            raise RuntimeError("live_consent_text_missing_ip_or_no_fallback")
        page.locator("#direct-pilot-consent").check()
        if page.locator("#direct-pilot-start").is_disabled():
            raise RuntimeError("live_start_disabled_after_consent")
        with page.expect_response(
            lambda response: urllib.parse.urlsplit(response.url).path == PLANS_PATH
            and response.request.method == "POST", timeout=10_000
        ) as plan_info:
            page.locator("#direct-pilot-start").click()
        plan_response = plan_info.value
        plan_body = plan_response.json()
        if plan_response.status != 503 or (plan_body.get("error") or {}).get("code") != "strict_direct_unavailable":
            raise RuntimeError(f"live_plan_mock_invalid:{plan_response.status}")
        page.wait_for_function(
            "() => { const el = document.querySelector('#direct-pilot-status'); return Boolean(el && el.dataset.state === 'error' && el.textContent.includes('不会自动回退代理')); }",
            timeout=8_000,
        )
        status_text = page.locator("#direct-pilot-status").inner_text()
        if "直连播放失败" not in status_text or "不会自动回退代理" not in status_text or "重试直连" not in status_text:
            raise RuntimeError("live_rejection_status_missing_no_fallback")
        if len(fixture.mock.plan_calls) != 1:
            raise RuntimeError(f"live_plan_call_count:{len(fixture.mock.plan_calls)}")
        plan_call = fixture.mock.plan_calls[0]
        if plan_call.get("mediaPolicy") != "strict-direct" or plan_call.get("itemId") != LIVE_ITEM_ID or not plan_call.get("hasCsrf"):
            raise RuntimeError("live_plan_request_invalid:" + json.dumps(plan_call, ensure_ascii=False))
        if page.locator("#direct-pilot-retry").is_disabled():
            raise RuntimeError("live_retry_not_enabled_after_mock_rejection")
        retry_enabled = not page.locator("#direct-pilot-retry").is_disabled()
        # SPA leave: marker survives, pilot controls detach, plan count stays at one.
        page.evaluate("() => { window.__formalQaSpaMarker = 'kept'; }")
        page.locator("#nav-admin").click()
        page.wait_for_url("**/admin")
        page.wait_for_selector("#admin-panel", state="visible")
        _wait_until(lambda: page.locator("#direct-pilot-controls").count() == 0, "spa_pilot_controls_removed", page=page)
        page.wait_for_timeout(200)
        marker = page.evaluate("() => window.__formalQaSpaMarker || null")
        if marker != "kept":
            raise RuntimeError("spa_leave_caused_full_reload")
        if len(fixture.mock.plan_calls) != 1 or fixture.mock.renew_calls:
            raise RuntimeError("spa_leave_changed_plan_or_renew_count")
        if page.locator("#pilot-matrix-open").count() != 0:
            raise RuntimeError("live_scenario_matrix_entry_unexpected")
        results["live_consent_plan_rejected_spa"] = {
            "configAdminMatrix": False, "consentInitiallyChecked": False,
            "startDisabledBeforeConsent": True, "planCallsBeforeConsent": 0,
            "planStatus": plan_response.status, "planErrorCode": (plan_body.get("error") or {}).get("code"),
            "planCallsAfterClick": len(fixture.mock.plan_calls),
            "noFallbackShown": True, "retryEnabled": retry_enabled,
            "spaMarkerKept": marker == "kept", "controlsAfterSpaLeave": 0,
            "planCallsAfterSpaLeave": len(fixture.mock.plan_calls),
            "renewCalls": len(fixture.mock.renew_calls), "stopCalls": len(fixture.mock.stop_calls),
            **_finish_scenario(fixture, page, "live"),
        }
    finally:
        context.close()

    return results


def main() -> int:
    hashes_before = preflight()
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:
        print(f"missing_python_playwright:{type(error).__name__}", file=sys.stderr)
        return 2
    cluster = media_mod.PilotCluster(REPO_ROOT)
    browser = None
    try:
        matrix_payload = load_real_matrix_payload()
        cluster.prepare().start()
        with sync_playwright() as playwright:
            browser, info = app_demo.launch_chrome(playwright, cluster, headless=True)
            results = run(browser, cluster, matrix_payload)
            browser.close()
            browser = None
        hashes_after = {key: _sha256(DIST_ROOT / key) for key in hashes_before}
        if hashes_after != hashes_before:
            raise RuntimeError("dist_pages_pilot_modified_during_qa")
        chrome = {
            "name": info.get("name"), "version": info.get("version"),
            "headless": bool(info.get("headless")), "certificateMode": info.get("certificateMode"),
            "hostResolver": info.get("hostResolver"),
        }
        evidence = {
            "ok": True,
            "evidenceKind": "formal_compiled_ui_with_mocked_admin_api",
            "dist": "dist/pages-pilot",
            "rebuiltByQa": False,
            "realBackend": False,
            "realMediaPlayback": False,
            "legacyMountInjected": False,
            "networkPolicy": "only exact loopback site origin; all other HTTP(S)/WebSocket traffic aborted",
            "apiMocks": [f"GET {PILOT_CONFIG_PATH}", f"GET {PILOT_MATRIX_PATH}", f"POST {PLANS_PATH}"],
            "identityFixture": "scripts/direct-pilot/app_demo.py (loopback identity/business API fixture; legacy mount never injected)",
            "matrixFixtureSource": "temporary esbuild bundle of src/worker/lib/direct-matrix.ts buildDirectMatrixPayload and src/worker/lib/direct-egress.ts readDirectEgressSnapshot",
            "matrixFixture": {
                "pilotLabel": "v2 直连直播试点",
                "rows": len(matrix_payload["rows"]),
                "egressMeasurement": matrix_payload["egress"]["measurement"],
            },
            "chrome": chrome,
            "distSha256": {key: hashes_before[key][:16] for key in hashes_before},
            "distUnchangedDuringRun": True,
            "scenarios": results,
        }
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 0
    except Exception as error:
        print("FAIL: " + _sanitize(f"{type(error).__name__}: {error}", cluster), file=sys.stderr)
        return 1
    finally:
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        cluster.stop()


if __name__ == "__main__":
    raise SystemExit(main())
