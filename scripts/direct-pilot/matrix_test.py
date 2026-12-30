#!/usr/bin/env python3
"""Offline and loopback-browser tests for the isolated 0.17.2 matrix."""
from __future__ import annotations

import http.client
import json
import os
import secrets
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.dont_write_bytecode = True

try:  # pragma: no cover - supports script and module execution
    from . import matrix
except ImportError:  # pragma: no cover
    import matrix  # type: ignore

ROOT = Path(__file__).resolve().parents[2]
ADMIN_ONLY_KEYS = {"evidence", "observed_at", "expires_at", "stored_status", "samples", "legacy", "load_errors"}
EVIDENCE_NOW = datetime(2026, 12, 30, 4, 0, tzinfo=timezone.utc)
EVIDENCE_DOCUMENTS = (
    "docs/architecture/real-source-review.md",
    "scripts/direct-pilot/REAL_LIVE.md",
    "scripts/direct-pilot/REAL_CHAIN.md",
    "scripts/direct-pilot/REAL_AUDIO.md",
)


def copy_evidence_repo(root: Path, *, omit: set[str] | None = None, replace: dict[str, str] | None = None) -> Path:
    for relative in EVIDENCE_DOCUMENTS:
        if relative in (omit or set()):
            continue
        destination = root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        if replace and relative in replace:
            destination.write_text(replace[relative], encoding="utf-8")
        else:
            shutil.copy2(ROOT / relative, destination)
    return root


def fresh_clock() -> datetime:
    return EVIDENCE_NOW


def row_by(rows: list[dict], source_id: str, terminal_id: str) -> dict:
    return next(row for row in rows if row["source_id"] == source_id and row["terminal_id"] == terminal_id)


class MatrixDataTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.now = fresh_clock()
        cls.evidence, cls.errors = matrix.load_matrix_evidence(ROOT)

    def payload(self, *, view: str = "admin", source: str = "all", terminal: str = "all", ttl_hours: float = 24.0) -> dict:
        return matrix.build_payload(
            self.evidence,
            self.errors,
            view=view,
            now=self.now,
            ttl=timedelta(hours=ttl_hours),
            source=source,
            terminal=terminal,
        )

    def test_four_dimensional_keys_and_fixed_denominator(self) -> None:
        payload = self.payload()
        self.assertEqual(self.errors, [])
        self.assertEqual(payload["fixed_denominator"], 40)
        self.assertEqual(payload["key_dimensions"], ["source_version", "content_entry", "device_family", "playback_engine"])
        rows = payload["rows"]
        self.assertEqual(len(rows), 40)
        self.assertEqual(len({row["row_key"] for row in rows}), 40)
        for row in rows:
            self.assertEqual(set(row["key_parts"]), set(payload["key_dimensions"]))
            self.assertEqual(row["row_key"], "|".join(row["key_parts"][key] for key in payload["key_dimensions"]))
            self.assertEqual(row["legacy"]["status"], "unknown")
            self.assertFalse(row["legacy"]["sampled"])

    def test_real_chain_single_round_is_not_group_pass(self) -> None:
        rows = self.payload()["rows"]
        pilot = row_by(rows, "pilot-r1", "desktop-mse")
        self.assertEqual(pilot["status"], "partial")
        self.assertEqual(pilot["samples"]["fixed"], 6)
        self.assertEqual(pilot["samples"]["recorded"], 5)
        self.assertEqual(pilot["samples"]["passed"], 5)
        self.assertEqual(pilot["samples"]["unrecorded"], 1)
        self.assertEqual(pilot["reason_code"], "partial_coverage")
        self.assertIn("REAL_CHAIN", pilot["evidence"][0]["document"])
        self.assertEqual(pilot["observed_at"], "2026-12-30T00:00:00Z")
        self.assertEqual(pilot["evidence"][0]["time_precision"], "date")

        live = row_by(rows, "live-public", "desktop-mse")
        self.assertEqual(live["status"], "unknown")
        self.assertEqual(live["stored_status"], "partial")
        self.assertEqual(live["reason_code"], "evidence_time_unknown")
        self.assertIsNone(live["observed_at"])

    def test_radio_denominator_and_audio_entries(self) -> None:
        rows = self.payload()["rows"]
        hls = row_by(rows, "radio-public", "desktop-mse")
        progressive = row_by(rows, "radio-public", "desktop-htmlmedia")
        self.assertEqual(hls["status"], "blocked")
        self.assertEqual((hls["samples"]["fixed"], hls["samples"]["recorded"], hls["samples"]["exited"]), (2, 1, 1))
        self.assertEqual(hls["observed_at"], "2026-12-29T17:33:38Z")
        self.assertEqual(hls["evidence"][0]["time_precision"], "timestamp")
        self.assertEqual(progressive["status"], "partial")
        self.assertEqual((progressive["samples"]["fixed"], progressive["samples"]["passed"], progressive["samples"]["blocked"]), (3, 1, 2))
        self.assertEqual(hls["samples"]["fixed"] + progressive["samples"]["fixed"], 5)

    def test_denominators_unknown_and_legacy(self) -> None:
        summary = self.payload()["summary"]
        self.assertEqual(summary["status_counts"], {"passed": 0, "partial": 2, "blocked": 1, "failed": 0, "unknown": 37})
        self.assertEqual(summary["direct"]["sample_covered"], 3)
        self.assertEqual(summary["direct"]["passed"], 0)
        self.assertEqual(summary["direct"]["conclusion_known"], 3)
        self.assertEqual(summary["direct"]["unknown"], 37)
        self.assertEqual(summary["legacy"]["sampled"], 0)
        self.assertEqual(summary["legacy"]["unknown"], 40)
        self.assertEqual(summary["legacy"]["denominator"], 40)
        maccms = row_by(self.payload()["rows"], "maccms", "desktop-mse")
        self.assertEqual(maccms["status"], "unknown")
        self.assertEqual(maccms["reason_code"], "maccms_no_media")

    def test_expiry_downgrades_to_unknown_and_preserves_admin_origin(self) -> None:
        payload = self.payload(view="admin", ttl_hours=0.0)
        self.assertEqual(payload["summary"]["direct"]["unknown"], 40)
        self.assertEqual(payload["summary"]["direct"]["sample_covered"], 0)
        self.assertEqual(payload["summary"]["legacy"]["unknown"], 40)
        for row in payload["rows"]:
            self.assertEqual(row["status"], "unknown")
        pilot = row_by(payload["rows"], "pilot-r1", "desktop-mse")
        self.assertEqual(pilot["stored_status"], "partial")
        self.assertEqual(pilot["reason_code"], "evidence_expired")
        self.assertTrue(pilot["evidence"][0]["expired"])
        self.assertIsNotNone(pilot["expires_at"])

    def test_filters_keep_fixed_denominator(self) -> None:
        payload = self.payload(view="admin", source="pilot-r1", terminal="desktop-mse")
        self.assertEqual(payload["fixed_denominator"], 40)
        self.assertEqual(payload["filter"]["visible_count"], 1)
        self.assertEqual(len(payload["rows"]), 1)
        self.assertEqual(payload["summary"]["direct"]["sample_covered"], 3)
        with self.assertRaises(ValueError):
            self.payload(source="not-a-source")

    def test_public_payload_omits_admin_details(self) -> None:
        public = self.payload(view="public")
        raw = json.dumps(public, ensure_ascii=False)
        for forbidden in ("observed_at", "expires_at", "stored_status", "real_chain.round3", "load_errors"):
            self.assertNotIn(forbidden, raw)
        self.assertNotIn("load_errors", public)
        for row in public["rows"]:
            self.assertFalse(ADMIN_ONLY_KEYS.intersection(row))
            if row["status"] != "passed":
                self.assertEqual([item["id"] for item in row["actions"]], ["refresh", "reset", "terminal", "support"])

    def test_missing_records_never_create_fake_pass(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            evidence, errors = matrix.load_matrix_evidence(Path(temp_dir))
            payload = matrix.build_payload(
                evidence,
                errors,
                view="admin",
                now=datetime(2026, 12, 30, tzinfo=timezone.utc),
                ttl=timedelta(hours=24),
            )
            self.assertEqual(len(errors), 4)
            self.assertEqual(payload["summary"]["status_counts"]["passed"], 0)
            self.assertEqual(payload["summary"]["direct"]["unknown"], 40)
            self.assertTrue(payload["load_errors"])

    def test_future_evidence_time_is_unknown(self) -> None:
        payload = matrix.build_payload(
            self.evidence,
            self.errors,
            view="admin",
            now=datetime(2026, 12, 29, 23, 0, tzinfo=timezone.utc),
            ttl=timedelta(hours=24),
        )
        pilot = row_by(payload["rows"], "pilot-r1", "desktop-mse")
        self.assertEqual(pilot["status"], "unknown")
        self.assertEqual(pilot["stored_status"], "partial")
        self.assertEqual(pilot["reason_code"], "evidence_time_future")
        self.assertEqual(pilot["freshness"], "future")
        radio = row_by(payload["rows"], "radio-public", "desktop-htmlmedia")
        self.assertEqual(radio["status"], "partial")

    def test_touch_does_not_renew_explicit_evidence_time(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = copy_evidence_repo(Path(temp_dir))
            before_evidence, before_errors = matrix.load_matrix_evidence(root)
            before = matrix.build_payload(
                before_evidence, before_errors, view="admin", now=self.now, ttl=timedelta(hours=24)
            )
            untouched_time = datetime(2099, 1, 1, tzinfo=timezone.utc).timestamp()
            for relative in EVIDENCE_DOCUMENTS:
                os.utime(root / relative, (untouched_time, untouched_time))
            after_evidence, after_errors = matrix.load_matrix_evidence(root)
            after = matrix.build_payload(
                after_evidence, after_errors, view="admin", now=self.now, ttl=timedelta(hours=24)
            )
            self.assertEqual(before["summary"], after["summary"])
            for old_row, new_row in zip(before["rows"], after["rows"]):
                self.assertEqual(
                    (old_row["status"], old_row["observed_at"], old_row["expires_at"]),
                    (new_row["status"], new_row["observed_at"], new_row["expires_at"]),
                )
            pilot = row_by(after["rows"], "pilot-r1", "desktop-mse")
            self.assertEqual(pilot["observed_at"], "2026-12-30T00:00:00Z")
            self.assertEqual(pilot["expires_at"], "2026-12-31T00:00:00Z")

    def test_missing_real_live_keeps_pilot_denominator_six(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = copy_evidence_repo(Path(temp_dir), omit={"scripts/direct-pilot/REAL_LIVE.md"})
            evidence, errors = matrix.load_matrix_evidence(root)
            payload = matrix.build_payload(
                evidence, errors, view="admin", now=self.now, ttl=timedelta(hours=24)
            )
            self.assertIn("real_live:document_missing", errors)
            pilot = row_by(payload["rows"], "pilot-r1", "desktop-mse")
            self.assertEqual(pilot["status"], "partial")
            self.assertEqual(pilot["samples"]["fixed"], 6)
            self.assertEqual(pilot["samples"]["recorded"], 5)
            self.assertEqual(pilot["samples"]["passed"], 5)
            self.assertEqual(pilot["samples"]["unrecorded"], 1)
            self.assertEqual(payload["summary"]["status_counts"]["passed"], 0)

    def test_corrupt_real_live_keeps_pilot_denominator_six(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = copy_evidence_repo(
                Path(temp_dir),
                replace={"scripts/direct-pilot/REAL_LIVE.md": "# broken evidence\n| only | one |\n| --- | --- |\n"},
            )
            evidence, errors = matrix.load_matrix_evidence(root)
            payload = matrix.build_payload(
                evidence, errors, view="admin", now=self.now, ttl=timedelta(hours=24)
            )
            self.assertTrue(any(error.startswith("real_live:") for error in errors))
            pilot = row_by(payload["rows"], "pilot-r1", "desktop-mse")
            self.assertEqual(pilot["status"], "partial")
            self.assertEqual(pilot["samples"]["fixed"], 6)
            self.assertEqual(pilot["samples"]["unrecorded"], 1)
            self.assertEqual(payload["summary"]["status_counts"]["passed"], 0)

    def test_corrupt_real_chain_stays_unknown(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = copy_evidence_repo(
                Path(temp_dir),
                replace={"scripts/direct-pilot/REAL_CHAIN.md": "# broken evidence\n"},
            )
            evidence, errors = matrix.load_matrix_evidence(root)
            payload = matrix.build_payload(
                evidence, errors, view="admin", now=self.now, ttl=timedelta(hours=24)
            )
            self.assertTrue(any(error.startswith("real_chain:") for error in errors))
            pilot = row_by(payload["rows"], "pilot-r1", "desktop-mse")
            self.assertEqual(pilot["status"], "unknown")
            self.assertNotEqual(pilot["status"], "passed")
            self.assertEqual(payload["summary"]["status_counts"]["passed"], 0)

    def test_audio_passed_reason_does_not_say_group_failed(self) -> None:
        passed_item = {
            "fixed": 2,
            "recorded": 2,
            "passed": 2,
            "blocked": 0,
            "failed": 0,
            "exited": 0,
            "unrecorded": 0,
        }
        passed_text = matrix._audio_user_reason("hls", passed_item, "passed")
        self.assertEqual(passed_text, "固定 2 个HLS样本全部通过。")
        self.assertNotIn("未整体通过", passed_text)
        partial_text = matrix._audio_user_reason(
            "progressive",
            {"fixed": 3, "passed": 1, "blocked": 2, "failed": 0, "exited": 0, "unrecorded": 0},
            "partial",
        )
        self.assertIn("1 个通过、2 个被策略阻断", partial_text)
        self.assertIn("该组未整体通过", partial_text)


class LoopbackClient:
    def __init__(self, port: int) -> None:
        self.port = port
        self.origin = f"http://127.0.0.1:{port}"
        self.cookie = ""
        self.csrf = ""

    def request(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        *,
        origin: str | None = None,
        get_csrf: bool = True,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers: dict[str, str] = {}
        if self.cookie:
            headers["Cookie"] = self.cookie
        payload = None
        if body is not None:
            payload = json.dumps(body, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Origin"] = origin or self.origin
            if get_csrf:
                headers["X-Matrix-CSRF"] = self.csrf
        try:
            conn.request(method, path, body=payload, headers=headers)
            response = conn.getresponse()
            data = response.read()
            response_headers = {key.lower(): value for key, value in response.getheaders()}
            cookie_header = response_headers.get("set-cookie")
            if cookie_header:
                self.cookie = cookie_header.split(";", 1)[0]
            try:
                parsed = json.loads(data.decode("utf-8"))
                if isinstance(parsed, dict) and isinstance(parsed.get("csrf"), str):
                    self.csrf = parsed["csrf"]
            except Exception:
                pass
            return response.status, response_headers, data
        finally:
            conn.close()


class MatrixHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.admin_token = secrets.token_urlsafe(18)
        self.server = matrix.MatrixServer(
            ROOT,
            admin_token=self.admin_token,
            now=fresh_clock(),
            ttl_hours=24,
        ).start_in_thread()

    def tearDown(self) -> None:
        self.server.stop()

    def test_permissions_public_isolation_filters_and_headers(self) -> None:
        client = LoopbackClient(self.server.port)
        status, first_headers, _body = client.request("GET", "/api/public/matrix")
        self.assertEqual(status, 401)
        self.assertIn("httponly", first_headers.get("set-cookie", "").lower())
        self.assertIn("samesite=strict", first_headers.get("set-cookie", "").lower())

        status, headers, body = client.request("GET", "/api/session")
        self.assertEqual(status, 200)
        self.assertIn("role", json.loads(body))

        status, _headers, _body = client.request("POST", "/api/session", {"role": "user"}, origin="http://example.invalid")
        self.assertEqual(status, 403)
        status, _headers, body = client.request("POST", "/api/session", {"role": "user"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["role"], "user")

        status, headers, body = client.request("GET", "/api/public/matrix?source=pilot-r1&terminal=desktop-mse")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("cache-control"), "no-store")
        self.assertNotIn("access-control-allow-origin", headers)
        public = json.loads(body)
        self.assertEqual(public["fixed_denominator"], 40)
        self.assertEqual(public["filter"]["visible_count"], 1)
        self.assertEqual(public["rows"][0]["status"], "partial")
        self.assertNotIn(b"observed_at", body)
        self.assertNotIn(b"evidence", body)

        status, _headers, _body = client.request("GET", "/api/public/matrix?source=evil")
        self.assertEqual(status, 400)
        status, _headers, _body = client.request("GET", "/api/admin/matrix")
        self.assertEqual(status, 403)
        status, _headers, body = client.request("GET", "/admin")
        self.assertEqual(status, 403)
        self.assertNotIn("证据明细与失效".encode("utf-8"), body)

        status, _headers, _body = client.request("POST", "/api/session/logout", {})
        self.assertEqual(status, 200)
        status, _headers, _body = client.request("POST", "/api/session", {"role": "admin", "token": "wrong"})
        self.assertEqual(status, 403)
        status, _headers, body = client.request("POST", "/api/session", {"role": "admin", "token": self.admin_token})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["role"], "admin")
        status, _headers, body = client.request("GET", "/api/admin/matrix")
        self.assertEqual(status, 200)
        admin = json.loads(body)
        self.assertIn("evidence", admin["rows"][0])
        self.assertIn("expires_at", admin["rows"][0])
        status, _headers, body = client.request("GET", "/admin")
        self.assertEqual(status, 200)
        self.assertIn("证据明细与失效".encode("utf-8"), body)

        status, headers, _body = client.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("script-src 'nonce-", headers.get("content-security-policy", ""))
        self.assertEqual(headers.get("cross-origin-resource-policy"), "same-origin")


class MatrixBrowserTests(unittest.TestCase):
    def test_keyboard_narrow_permissions_and_isolation(self) -> None:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError as exc:  # pragma: no cover
            self.skipTest(f"playwright missing: {exc}")

        admin_token = secrets.token_urlsafe(16)
        server = matrix.MatrixServer(
            ROOT,
            admin_token=admin_token,
            now=fresh_clock(),
            ttl_hours=24,
        ).start_in_thread()
        base = server.base_url
        page_requests: list[str] = []
        external_requests: list[str] = []
        page_errors: list[str] = []
        try:
            with sync_playwright() as playwright:
                browser = launch_loopback_browser(playwright)
                context = browser.new_context(
                    viewport={"width": 1100, "height": 760},
                    service_workers="block",
                    ignore_https_errors=False,
                )

                def route_request(route) -> None:  # type: ignore[no-untyped-def]
                    url = route.request.url
                    if url.startswith(base + "/"):
                        route.continue_()
                    else:
                        external_requests.append(url)
                        route.abort()

                context.route("**/*", route_request)
                page = context.new_page()
                page.set_default_timeout(10_000)
                page.on("request", lambda request: page_requests.append(request.url))
                page.on("pageerror", lambda error: page_errors.append(str(error)))

                response = page.goto(base + "/", wait_until="networkidle")
                self.assertEqual(response.status if response else None, 200)
                self.assertEqual(context.request.get(base + "/api/public/matrix").status, 401)
                self.assertTrue(page.locator("#login-panel").is_visible())
                self.assertNotIn("证据明细与失效", page.locator("#user-app").inner_html())

                tab_to(page, "[data-login-user]")
                page.keyboard.press("Enter")
                page.wait_for_selector("#user-app:not([hidden]) [data-matrix-row]", timeout=10_000)
                self.assertEqual(page.locator("#matrix-rows [data-matrix-row]").count(), 40)
                self.assertIn("固定分母", page.locator("#summary-grid").inner_text())
                self.assertIn("40 个组合", page.locator("#summary-grid").inner_text())
                public_raw = context.request.get(base + "/api/public/matrix").text()
                for forbidden in ("observed_at", "expires_at", "stored_status", "real_chain.round3", "load_errors"):
                    self.assertNotIn(forbidden, public_raw)
                self.assertEqual(context.request.get(base + "/api/admin/matrix").status, 403)
                admin_denied = page.goto(base + "/admin", wait_until="domcontentloaded")
                self.assertEqual(admin_denied.status if admin_denied else None, 403)
                self.assertNotIn("证据明细与失效", page.locator("body").inner_text())

                page.goto(base + "/", wait_until="networkidle")
                page.wait_for_selector("#user-app:not([hidden]) [data-matrix-row]")
                self.assertEqual(page.locator("#matrix-rows [data-matrix-row]").count(), 40)

                tab_to(page, '#filter-source [data-filter-value="pilot-r1"]')
                with page.expect_response(lambda response: "/api/public/matrix" in response.url and "source=pilot-r1" in response.url):
                    page.keyboard.press("Enter")
                page.wait_for_function("() => document.querySelectorAll('#matrix-rows [data-matrix-row]').length === 5")
                self.assertEqual(page.locator('#filter-source [data-filter-value="pilot-r1"]').get_attribute("aria-pressed"), "true")

                partial_row = page.locator('[data-matrix-row][data-status="partial"] [data-help-key]')
                self.assertEqual(partial_row.count(), 1)
                tab_to(page, '[data-matrix-row][data-status="partial"] [data-help-key]')
                page.keyboard.press("Enter")
                page.wait_for_selector("#fallback-panel:not([hidden])")
                self.assertEqual(page.evaluate("document.activeElement && document.activeElement.id"), "fallback-title")
                fallback_text = page.locator("#fallback-panel").inner_text()
                self.assertIn("已测 5 条中 5 条通过", fallback_text)
                self.assertIn("仍有 1 条未覆盖", fallback_text)
                self.assertEqual(page.locator("[data-fallback-action]").count(), 4)
                tab_to(page, '[data-fallback-action="support"]')
                page.keyboard.press("Enter")
                page.wait_for_selector("#fallback-support:not([hidden])")
                self.assertIn("不会自动回退旧代理", page.locator("#fallback-support").inner_text())
                tab_to(page, "[data-fallback-close]")
                page.keyboard.press("Enter")
                page.wait_for_selector("#fallback-panel[hidden]", state="attached")
                self.assertEqual(page.evaluate("document.activeElement && document.activeElement.dataset.helpKey !== undefined"), True)

                for width, height in ((360, 740), (320, 568)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(100)
                    layout = layout_probe(page)
                    self.assertLessEqual(layout["documentWidth"], width + 1, layout)
                    self.assertLessEqual(layout["bodyWidth"], width + 1, layout)
                    self.assertEqual(layout["offenders"], [], layout)

                tab_to(page, "[data-logout]")
                page.keyboard.press("Enter")
                page.wait_for_selector("#login-panel:not([hidden])")
                tab_to(page, "[data-admin-token]")
                page.fill("[data-admin-token]", "definitely-wrong-local-token")
                tab_to(page, "[data-login-admin-submit]")
                page.keyboard.press("Enter")
                page.wait_for_function("() => document.querySelector('#login-error').textContent.includes('口令无效')")
                tab_to(page, "[data-admin-token]")
                page.fill("[data-admin-token]", admin_token)
                page.keyboard.press("Enter")
                page.wait_for_url(base + "/admin")
                page.wait_for_selector("#admin-rows tr")
                self.assertEqual(page.locator("#admin-rows tr[data-matrix-row]").count(), 40)
                self.assertIn("证据明细与失效", page.locator("#admin-rows").inner_text())
                self.assertTrue(page.locator("#load-warning").is_hidden())

                page.set_viewport_size({"width": 360, "height": 740})
                tab_to(page, '#admin-filter-source [data-filter-value="pilot-r1"]')
                with page.expect_response(lambda response: "/api/admin/matrix" in response.url and "source=pilot-r1" in response.url):
                    page.keyboard.press("Enter")
                page.wait_for_function("() => document.querySelectorAll('#admin-rows tr[data-matrix-row]').length === 5")
                tab_to(page, "#admin-rows details summary")
                page.keyboard.press("Enter")
                page.wait_for_function("() => document.querySelector('#admin-rows details').open === true")
                for width, height in ((360, 740), (320, 568)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(100)
                    layout = layout_probe(page, include_table_wrap=True)
                    self.assertLessEqual(layout["documentWidth"], width + 1, layout)
                    self.assertLessEqual(layout["bodyWidth"], width + 1, layout)
                    self.assertEqual(layout["offenders"], [], layout)
                    self.assertFalse(layout["tableWrapOverflow"], layout)

                self.assertEqual(external_requests, [])
                self.assertEqual(page_errors, [])
                self.assertTrue(page_requests)
                self.assertTrue(all(url.startswith(base + "/") for url in page_requests))
                self.assertFalse(any("/p/" in url or ".m3u8" in url for url in page_requests))
                for resource in (context, browser):
                    resource.close()
        finally:
            server.stop()


def tab_to(page, selector: str, max_tabs: int = 24) -> None:
    for _ in range(max_tabs):
        active = page.evaluate(
            "(selector) => { const el = document.activeElement; return Boolean(el && el.matches(selector)); }",
            selector,
        )
        if active:
            return
        page.keyboard.press("Tab")
    raise AssertionError(f"keyboard focus did not reach {selector}")


def layout_probe(page, *, include_table_wrap: bool = False) -> dict:
    return page.evaluate(
        r"""(includeTableWrap) => {
          const vw = window.innerWidth;
          const selectors = 'button, select, input, summary, a.skip';
          const offenders = [];
          for (const element of document.querySelectorAll(selectors)) {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) continue;
            if (rect.left < -1 || rect.right > vw + 1) {
              offenders.push({tag: element.tagName, text: (element.textContent || '').trim().slice(0, 30), left: Math.round(rect.left), right: Math.round(rect.right)});
            }
          }
          let tableWrapOverflow = false;
          if (includeTableWrap) {
            const wrap = document.querySelector('.table-wrap');
            if (wrap && wrap.scrollWidth > wrap.clientWidth + 1) tableWrapOverflow = true;
          }
          return {
            viewport: vw,
            documentWidth: document.documentElement.scrollWidth,
            bodyWidth: document.body.scrollWidth,
            offenders,
            tableWrapOverflow,
          };
        }""",
        include_table_wrap,
    )


def launch_loopback_browser(playwright):
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        shutil.which("google-chrome") or "",
        shutil.which("chromium") or "",
    ]
    args = [
        "--no-proxy-server",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-sync",
        "--metrics-recording-only",
        "--no-first-run",
    ]
    failures: list[str] = []
    for executable in candidates:
        if not executable or not Path(executable).is_file():
            continue
        try:
            return playwright.chromium.launch(headless=True, executable_path=executable, args=args)
        except Exception as exc:  # pragma: no cover - depends on host browser installation
            failures.append(f"{Path(executable).name}:{type(exc).__name__}")
    try:
        return playwright.chromium.launch(headless=True, channel="chrome", args=args)
    except Exception as exc:  # pragma: no cover
        failures.append(f"channel-chrome:{type(exc).__name__}")
    raise RuntimeError("browser_launch_failed:" + ",".join(failures))


def main() -> int:
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    print(f"matrix_test: run={result.testsRun} failures={len(result.failures)} errors={len(result.errors)} skipped={len(result.skipped)}")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
