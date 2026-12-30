#!/usr/bin/env python3
"""Offline tests for real_chain.py (no external network, no Chrome, no real Node)."""

from __future__ import annotations

import hashlib
import io
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import real_chain as rc


ENTRY_URL = "https://media.example/live/cgtn.m3u8"
HASH = hashlib.sha256(ENTRY_URL.encode("utf-8")).hexdigest()
SITE_ORIGIN = "http://127.0.0.1:43123"
MEDIA_ORIGIN = "https://media.example"
TRAP_ORIGIN = "http://127.0.0.1:43124"
HLS_EXISTS = (rc.REPO_ROOT / "node_modules/hls.js/dist/hls.min.js").is_file()


def sample() -> rc.Sample:
    return rc.Sample(
        key="cgtn",
        channel="CGTN",
        entry_url=ENTRY_URL,
        media_origin=MEDIA_ORIGIN,
        url_sha256=HASH,
        host="media.example",
        pinned_ip="93.184.216.34",
        resolver_rules="EXCLUDE 127.0.0.1, MAP media.example 93.184.216.34, MAP * ~NOTFOUND",
    )


def make_snapshot(**overrides):
    value = {
        "ready": True,
        "fatal": None,
        "elapsed_ms": 8000,
        "first_frame": True,
        "first_frame_ms": 600,
        "playing": True,
        "playing_ms": 650,
        "effective_window_s": 7.4,
        "steady_delta_s": 7.2,
        "progress_increments": 72,
        "discontinuities": 0,
        "play_settled": True,
        "play_ok": True,
        "play_error_code": None,
        "stop_settled": True,
        "stop_ok": True,
        "stop_error_code": None,
        "paused": True,
        "ready_state": 4,
        "video_width": 1280,
        "current_time": 7.4,
        "current_src_kind": "blob",
        "media_error_code": None,
        "hls_supported": True,
        "fatal_error": False,
        "csp_violations": [],
        "sample_count": 80,
    }
    value.update(overrides)
    return value


def make_ledger(**overrides):
    value = {
        "total": 5,
        "sent": 5,
        "blocked": 0,
        "by_type": {"manifest": 1, "variant": 1, "segment": 3},
        "preflight": 0,
        "responses": {"2xx": 5, "3xx": 0, "4xx": 0, "5xx": 0, "other": 0},
        "statuses": {"200": 5},
        "failed": 0,
        "failure_codes": {},
        "cors_rejected": 0,
        "policy_blocks": {},
        "local_assets": 0,
        "remote_ip_verified": 5,
    }
    value.update(overrides)
    return value


class RegistrationAndSampleTests(unittest.TestCase):
    def test_registered_items_are_exactly_five_and_exclude_sixth(self):
        items = rc.registered_items()
        self.assertEqual([key for key, _ in items], list(rc.ALLOWED_KEYS))
        self.assertNotIn("sansha_tv", [key for key, _ in items])
        self.assertEqual(
            [channel for _, channel in items],
            ["CGTN", "CGTN Documentary", "浙江卫视", "浙江国际", "之江纪录"],
        )

    def test_sample_derivation_origin_hash_and_config_no_full_url(self):
        targets = {"cgtn": ENTRY_URL}
        with patch.object(rc.real_browser, "_resolve_and_check", return_value=("public", None, "93.184.216.34")):
            resolved, failure = rc.resolve_sample(("cgtn", "CGTN"), targets)
        self.assertIsNone(failure)
        assert resolved is not None
        self.assertEqual(resolved.media_origin, MEDIA_ORIGIN)
        self.assertEqual(resolved.url_sha256, HASH)
        self.assertRegex(resolved.url_sha256, r"^[0-9a-f]{64}$")
        self.assertEqual(
            resolved.resolver_rules,
            "EXCLUDE 127.0.0.1, MAP media.example 93.184.216.34, MAP * ~NOTFOUND",
        )
        config = rc.build_page_config(("cgtn", "CGTN"), "csrf-token", resolved.media_origin, resolved.url_sha256)
        self.assertEqual(set(config.keys()), {"itemId", "csrf", "mediaOrigin", "urlSha256"})
        self.assertNotIn("url", config)
        text = rc.config_js_bytes(config).decode("utf-8")
        self.assertNotIn(ENTRY_URL, text)
        self.assertNotIn("/live/cgtn.m3u8", text)
        self.assertIn("https://media.example", text)
        self.assertIn(HASH, text)

    def test_sample_rejects_missing_query_and_dns_policy(self):
        with patch.object(rc.real_live, "_resolve_targets", return_value={"cgtn": None}):
            _, failure = rc.resolve_sample(("cgtn", "CGTN"), {"cgtn": None})
        self.assertEqual(failure["status"], "policy_blocked")
        self.assertEqual(failure["reason"], "preregistration_unavailable")
        _, failure = rc.resolve_sample(("cgtn", "CGTN"), {"cgtn": "https://media.example/live.m3u8?token=1"})
        self.assertEqual((failure["status"], failure["reason"]), ("policy_blocked", "signed_url_forbidden"))
        for dns_kind, dns_error, status in (
            ("private", "dns_private_ip_blocked", "policy_blocked"),
            ("non_global", "dns_non_global_ip", "policy_blocked"),
            ("virtual", "dns_virtual_ip", "network_untested"),
            ("unavailable", "dns_unavailable", "network_untested"),
        ):
            with patch.object(rc.real_browser, "_resolve_and_check", return_value=(dns_kind, dns_error, None)):
                resolved, failure = rc.resolve_sample(("cgtn", "CGTN"), {"cgtn": ENTRY_URL})
            self.assertIsNone(resolved)
            self.assertEqual((failure["status"], failure["reason"]), (status, dns_error))

    def test_sample_rejects_non_public_pinned_ip(self):
        with patch.object(rc.real_browser, "_resolve_and_check", return_value=("public", None, "10.0.0.1")):
            resolved, failure = rc.resolve_sample(("cgtn", "CGTN"), {"cgtn": ENTRY_URL})
        self.assertIsNone(resolved)
        self.assertEqual((failure["status"], failure["reason"]), ("policy_blocked", "dns_non_public_pinned_ip"))

    def test_build_page_config_validation(self):
        with self.assertRaises(rc.ChainRuntimeError):
            rc.build_page_config(("cgtn", "CGTN"), "csrf", "http://media.example", HASH)
        with self.assertRaises(rc.ChainRuntimeError):
            rc.build_page_config(("cgtn", "CGTN"), "csrf", MEDIA_ORIGIN, "A" * 64)
        with self.assertRaises(rc.ChainRuntimeError):
            rc.build_page_config(("sansha_tv", "三沙卫视"), "csrf", MEDIA_ORIGIN, HASH)
        with self.assertRaises(rc.ChainRuntimeError):
            rc.build_page_config(("cgtn", "CGTN"), "csrf", MEDIA_ORIGIN, "abc")

    def test_csp_is_exact_and_tight(self):
        csp = rc.build_site_csp(SITE_ORIGIN, MEDIA_ORIGIN)
        self.assertIn("default-src 'none'", csp)
        self.assertIn("script-src 'self'", csp)
        self.assertIn(f"connect-src 'self' {MEDIA_ORIGIN}", csp)
        self.assertIn(f"media-src {MEDIA_ORIGIN} blob:", csp)
        self.assertNotIn(f"media-src 'self'", csp)
        self.assertNotIn("*", csp)
        self.assertNotIn(TRAP_ORIGIN, csp)
        self.assertNotIn("unsafe-inline", csp)
        self.assertNotIn("unsafe-eval", csp)
        with self.assertRaises(rc.ChainRuntimeError):
            rc.build_site_csp("https://127.0.0.1:1", MEDIA_ORIGIN)
        with self.assertRaises(rc.ChainRuntimeError):
            rc.build_site_csp(SITE_ORIGIN, "http://media.example")


class ClassificationTests(unittest.TestCase):
    def test_local_static_and_api_allowlist(self):
        for path in (
            "/",
            "/chain.js",
            "/chain-config.js",
            "/scripts/direct-pilot/player.js",
            "/scripts/media-lab/playback-v2-lab.js",
            "/hls.min.js",
            "/chain-redirect-probe",
        ):
            self.assertEqual(
                rc.classify_chain_request(SITE_ORIGIN + path, "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN),
                ("local_asset", None),
            )
        for path in ("/api/v2/playback/plans", "/api/v2/playback/leases/renew", "/api/v2/playback/leases/stop"):
            self.assertEqual(
                rc.classify_chain_request(SITE_ORIGIN + path, "POST", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN),
                ("local_api", None),
            )

    def test_local_denies_proxy_counts_other_methods_and_queries(self):
        for path, method in (
            ("/p/trap", "GET"),
            ("/p", "GET"),
            ("/__pilot_counts", "GET"),
            ("/api/__pilot_counts", "GET"),
            ("/api/other", "POST"),
            ("/api/v2/playback/plans", "GET"),
            ("/chain.js?x=1", "GET"),
            ("/api/v2/playback/plans?x=1", "POST"),
            ("/chain.js%3Fx=1", "GET"),
        ):
            cls, reason = rc.classify_chain_request(
                SITE_ORIGIN + path, method, {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            )
            self.assertEqual(cls, "local_blocked", path)
            self.assertIn(reason, {"local_proxy_blocked", "signed_url_forbidden"})
        self.assertEqual(
            rc.classify_chain_request(
                SITE_ORIGIN + "/chain.js?x=1", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("local_blocked", "signed_url_forbidden"),
        )

    def test_external_media_policy_delegates_to_shared_classifier(self):
        allowed = MEDIA_ORIGIN + "/live/variant.m3u8"
        self.assertEqual(
            rc.classify_chain_request(allowed, "GET", {"origin": SITE_ORIGIN}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN),
            ("media", None),
        )
        self.assertEqual(
            rc.classify_chain_request(
                allowed, "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN, redirected=True
            ),
            ("media", "redirect_blocked"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                "https://other.example/seg.ts", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "unapproved_origin"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                TRAP_ORIGIN + "/forbidden", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "unapproved_origin"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                "http://media.example/seg.ts", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "unapproved_origin"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                allowed, "GET", {"cookie": "a=b"}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "credentials_forbidden"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                allowed, "GET", {"authorization": "Bearer x"}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "credentials_forbidden"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                allowed, "POST", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "method_blocked"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                MEDIA_ORIGIN + "/seg.ts?token=x", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "signed_url_forbidden"),
        )
        self.assertEqual(
            rc.classify_chain_request(
                "https://user:pass@media.example/seg.ts", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "credentials_forbidden"),
        )


class PlaybackEvaluationTests(unittest.TestCase):
    def test_accepts_only_full_eight_second_sustained_playback(self):
        result = rc.evaluate_playback(make_snapshot(), make_ledger(), 8.05, 8.0)
        self.assertEqual((result["status"], result["reason"]), ("ok", "playback_sustained"))
        self.assertTrue(all(result["checks"].values()))
        self.assertEqual(result["required_window_s"], 4.8)

    def test_rejects_steady_or_effective_window_below_4_8(self):
        low_steady = rc.evaluate_playback(make_snapshot(steady_delta_s=4.79), make_ledger(), 8.05, 8.0)
        self.assertNotEqual(low_steady["status"], "ok")
        self.assertFalse(low_steady["checks"]["steady_delta_ge_required"])
        self.assertFalse(low_steady["checks"]["sustained_progress"])
        low_window = rc.evaluate_playback(make_snapshot(effective_window_s=4.79), make_ledger(), 8.05, 8.0)
        self.assertNotEqual(low_window["status"], "ok")
        self.assertFalse(low_window["checks"]["effective_window_ge_required"])

    def test_rejects_zero_sent_or_missing_first_frame(self):
        zero_sent = rc.evaluate_playback(make_snapshot(), make_ledger(sent=0, total=0), 8.05, 8.0)
        self.assertNotEqual(zero_sent["status"], "ok")
        self.assertFalse(zero_sent["checks"]["sent_requests_positive"])
        no_frame = rc.evaluate_playback(
            make_snapshot(first_frame=False, effective_window_s=0.0, steady_delta_s=0.0, progress_increments=0),
            make_ledger(),
            8.05,
            8.0,
        )
        self.assertNotEqual(no_frame["status"], "ok")
        self.assertFalse(no_frame["checks"]["first_frame"])

    def test_rejects_policy_blocks_csp_violation_and_play_error(self):
        blocked = rc.evaluate_playback(
            make_snapshot(),
            make_ledger(blocked=1, policy_blocks={"redirect_blocked": 1}),
            8.05,
            8.0,
        )
        self.assertEqual(blocked["status"], "policy_blocked")
        self.assertEqual(blocked["reason"], "redirect_blocked")
        csp = rc.evaluate_playback(
            make_snapshot(csp_violations=[{"directive": "connect-src", "blockedRole": "loopback_other"}]),
            make_ledger(),
            8.05,
            8.0,
        )
        self.assertEqual(csp["status"], "policy_blocked")
        failed = rc.evaluate_playback(
            make_snapshot(play_ok=False, play_settled=True, play_error_code="manifest_load_error"),
            make_ledger(),
            8.05,
            8.0,
        )
        self.assertNotEqual(failed["status"], "ok")
        self.assertFalse(failed["checks"]["no_fatal_or_play_error"])

    def test_csp_evaluator_flags_wildcards_trap_and_missing_self(self):
        expected = rc.build_site_csp(SITE_ORIGIN, MEDIA_ORIGIN)
        good = rc.evaluate_csp(expected, expected, SITE_ORIGIN, MEDIA_ORIGIN, TRAP_ORIGIN)
        self.assertTrue(all(good["checks"].values()))
        bad_wild = rc.evaluate_csp(
            expected.replace(f"media-src {MEDIA_ORIGIN}", "media-src *"),
            expected,
            SITE_ORIGIN,
            MEDIA_ORIGIN,
            TRAP_ORIGIN,
        )
        self.assertFalse(bad_wild["checks"]["exact_header"])
        self.assertFalse(bad_wild["checks"]["no_wildcard"])
        bad_trap = expected.replace(f"connect-src 'self' {MEDIA_ORIGIN}", f"connect-src 'self' {MEDIA_ORIGIN} {TRAP_ORIGIN}")
        leak = rc.evaluate_csp(bad_trap, expected, SITE_ORIGIN, MEDIA_ORIGIN, TRAP_ORIGIN)
        self.assertFalse(leak["checks"]["no_trap_origin"])
        self.assertFalse(leak["checks"]["connect_src_exact"])


class SanitizerAndStartupTests(unittest.TestCase):
    def test_report_sanitizer_allows_long_check_keys_but_rejects_values(self):
        payload = {
            "checks": {"playback_effective_window_ge_required": True, "anonymous_media_no_credentials": True},
            "status": "ok",
        }
        self.assertTrue(rc.report_sanitized(payload, ()))
        for bad in (
            {"detail": "https://media.example/live.m3u8"},
            {"detail": "93.184.216.34"},
            {"detail": "a" * 32},
            {"detail": "mytv_session=abc"},
        ):
            self.assertFalse(rc.report_sanitized(bad, ()))
        self.assertFalse(rc.report_sanitized({"status": "cgtn_documentary"}, ("cgtn_documentary",)))

    def test_negative_response_detects_leaks_and_flags(self):
        clean = rc.negative_response(b'{"error":{"code":"auth_required"}}', (MEDIA_ORIGIN, "media.example"))
        self.assertEqual(clean["error_code"], "auth_required")
        self.assertTrue(clean["leak_free"])
        self.assertFalse(clean["contains_lease"])
        self.assertFalse(clean["contains_attempts"])
        leaked = rc.negative_response(
            b'{"error":{"code":"bad_origin"},"url":"https://media.example/live.m3u8","lease":{}}',
            (MEDIA_ORIGIN, "media.example"),
        )
        self.assertFalse(leaked["leak_free"])
        self.assertTrue(leaked["contains_lease"])
        self.assertTrue(rc.negative_response(b'{"attempts":0}', ("x",))["contains_attempts"])

    def test_parse_startup_line_validation_and_safe_failures(self):
        port, cookie, csrf = rc.parse_startup_line('{"port":12345,"cookie":"mytv_session=tok","csrf":"c"}')
        self.assertEqual((port, cookie, csrf), (12345, "mytv_session=tok", "c"))
        for line in (
            "",
            "not-json",
            '{"port":true,"cookie":"a=b","csrf":"c"}',
            '{"port":0,"cookie":"a=b","csrf":"c"}',
            '{"port":1,"cookie":"bad","csrf":"c"}',
            '{"port":1,"cookie":"a=b\\n","csrf":"c"}',
            '{"port":1,"cookie":"a=b","csrf":""}',
        ):
            with self.assertRaises(rc.ChainRuntimeError) as caught:
                rc.parse_startup_line(line)
            self.assertNotIn("mytv_session", str(caught.exception))
            self.assertRegex(str(caught.exception), r"^[a-z_]+$")

    def test_node_env_sets_required_values_and_drops_unrelated_secrets(self):
        env = rc.build_node_env(
            "cgtn",
            {
                "PATH": "/bin",
                "HOME": "/tmp/home",
                "MYTV_PILOT_MAX_CONCURRENT": "2",
                "CLOUDFLARE_API_TOKEN": "secret",
                "PILOT_DEBUG": "1",
                "MYTV_PILOT_CHANNELS": "vod",
            },
        )
        self.assertEqual(env["MYTV_PILOT_REAL_LIVE"], "cgtn")
        self.assertEqual(env["MYTV_PILOT_CHANNELS"], "live")
        self.assertNotIn("MYTV_PILOT_MAX_CONCURRENT", env)
        self.assertNotIn("CLOUDFLARE_API_TOKEN", env)
        self.assertNotIn("PILOT_DEBUG", env)
        self.assertEqual(set(env), {"PATH", "HOME", "NO_COLOR", "MYTV_PILOT_REAL_LIVE", "MYTV_PILOT_CHANNELS"})
        with self.assertRaises(rc.ChainRuntimeError):
            rc.build_node_env("sansha_tv", {"PATH": "/bin"})

    def test_normalize_page_snapshot_drops_unknown_sensitive_fields(self):
        raw = make_snapshot()
        raw["currentSrc"] = "https://media.example/live/cgtn.m3u8"
        raw["error"] = {"message": "secret https://media.example"}
        normalized = rc._normalize_page_snapshot(raw)
        text = json.dumps(normalized)
        self.assertNotIn("media.example", text)
        self.assertNotIn("currentSrc", normalized)
        self.assertEqual(set(normalized.keys()), set(rc._normalize_page_snapshot(make_snapshot()).keys()))

    def test_cookie_scope_preserves_same_site_case(self):
        class FakeContext:
            def cookies(self, url):
                if url.endswith("/api/v2/playback/plans"):
                    return [{"name": "sid", "path": "/api/", "httpOnly": True, "sameSite": "Strict"}]
                return []

        summary = rc.cookie_scope(FakeContext(), "http://127.0.0.1:40000", "https://media.example", "sid")
        self.assertTrue(summary["installed_once"])
        self.assertEqual(summary["path"], "/api/")
        self.assertEqual(summary["sameSite"], "Strict")
        self.assertTrue(summary["sent_to_site_api"])
        self.assertFalse(summary["sent_to_site_root"])
        self.assertFalse(summary["sent_to_media"])

    def test_rewrite_cookie_path(self):
        self.assertEqual(
            rc._rewrite_cookie_path("sid=1; Path=/; HttpOnly; SameSite=Strict"),
            "sid=1; Path=/api/; HttpOnly; SameSite=Strict",
        )
        self.assertEqual(
            rc._rewrite_cookie_path("sid=1; Path=/api/; HttpOnly"),
            "sid=1; Path=/api/; HttpOnly",
        )
        self.assertEqual(
            rc._rewrite_cookie_path("sid=1; HttpOnly"),
            "sid=1; HttpOnly; Path=/api/",
        )


class StrictCriteriaRegressionTests(unittest.TestCase):
    def test_quiet_window_uses_full_span_and_rejects_pre_settle_request(self):
        base = {"sent": 3, "total": 3}
        same = {"sent": 3, "total": 3}
        delta, ok = rc.evaluate_quiet(base, same, paused_after=True, stop_ok=True)
        self.assertEqual(delta, 0)
        self.assertTrue(ok)
        # Regression: a request sent in the former wait gap (before the old
        # 550ms settle snapshot) must not be hidden from the quiet check.
        extra_in_gap = {"sent": 4, "total": 4}
        delta, ok = rc.evaluate_quiet(base, extra_in_gap, paused_after=True, stop_ok=True)
        self.assertEqual(delta, 1)
        self.assertFalse(ok)
        self.assertEqual(rc.quiet_window_delta(base, extra_in_gap), 1)
        _, not_paused = rc.evaluate_quiet(base, same, paused_after=False, stop_ok=True)
        _, stop_failed = rc.evaluate_quiet(base, same, paused_after=True, stop_ok=False)
        self.assertFalse(not_paused)
        self.assertFalse(stop_failed)

    def test_node_counts_requires_both_before_and_after_zero(self):
        summary, ok = rc.evaluate_node_counts(
            {"status": "known", "attempts": 0}, {"status": "known", "attempts": 0}
        )
        self.assertTrue(ok)
        self.assertEqual(summary, {"status": "known", "before": 0, "after": 0, "delta": 0})

        # Regression: delta == 0 with nonzero identical readings is not clean.
        summary, ok = rc.evaluate_node_counts(
            {"status": "known", "attempts": 2}, {"status": "known", "attempts": 2}
        )
        self.assertEqual(summary["delta"], 0)
        self.assertEqual((summary["before"], summary["after"]), (2, 2))
        self.assertFalse(ok)

        for before_attempts, after_attempts in ((0, 1), (1, 0), (3, 4)):
            _, ok = rc.evaluate_node_counts(
                {"status": "known", "attempts": before_attempts},
                {"status": "known", "attempts": after_attempts},
            )
            self.assertFalse(ok)

        summary, ok = rc.evaluate_node_counts(
            {"status": "known", "attempts": 0}, {"status": "unknown", "reason": "unavailable"}
        )
        self.assertFalse(ok)
        self.assertEqual(summary["status"], "unknown")
        _, ok = rc.evaluate_node_counts(
            {"status": "unknown", "reason": "unavailable"}, {"status": "known", "attempts": 0}
        )
        self.assertFalse(ok)

    def test_cdp_waits_use_playwright_and_drain_before_freeze(self):
        source = (Path(__file__).resolve().parent / "real_chain.py").read_text(encoding="utf-8")
        self.assertNotIn("time.sleep(", source)
        for needle in (
            "page.wait_for_timeout(550)",
            "page.wait_for_timeout(400)",
            "page.wait_for_timeout(50)",
            "quiet_delta, quiet_ok = evaluate_quiet(",
            "ledger_8s,",
            "ledger_final,",
            "counts_summary, node_counts_ok = evaluate_node_counts(counts_before, counts_after)",
        ):
            self.assertIn(needle, source)
        drain_at = source.index("page.wait_for_timeout(50)")
        freeze_at = source.index("media_ledger.freeze()", drain_at)
        snapshot_at = source.index("ledger_final = media_ledger.snapshot()", freeze_at)
        self.assertLess(drain_at, freeze_at)
        self.assertLess(freeze_at, snapshot_at)


class FakeNodeState:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.server: ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None
        self.port = 0


class _FakeNodeHandler(BaseHTTPRequestHandler):
    def log_message(self, _format: str, *args) -> None:
        return

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> bytes:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        return self.rfile.read(length) if length > 0 else b""

    def _handle(self, method: str) -> None:
        state: FakeNodeState = self.server.state  # type: ignore[attr-defined]
        body = self._read_body()
        headers = {name.lower(): value for name, value in self.headers.items()}
        state.requests.append({"method": method, "path": self.path, "headers": headers, "body": body})
        xpo = headers.get("x-pilot-origin", "")
        origin = headers.get("origin")
        if origin and origin != xpo:
            self._send(403, {"version": 2, "error": {"code": "bad_origin", "message": "bad"}})
            return
        if origin != xpo:
            self._send(403, {"version": 2, "error": {"code": "bad_origin", "message": "bad"}})
            return
        if not headers.get("cookie"):
            self._send(401, {"version": 2, "error": {"code": "auth_required", "message": "login"}})
            return
        if not headers.get("x-csrf-token"):
            self._send(403, {"version": 2, "error": {"code": "csrf_failed", "message": "csrf"}})
            return
        if method == "POST" and self.path == "/api/v2/playback/plans":
            self._send(
                200,
                {
                    "version": 2,
                    "lease": {"id": "lease-abc", "generation": 1},
                    "target": {"url": "https://media.example/live/cgtn.m3u8"},
                },
            )
            return
        if method == "POST" and self.path == "/api/v2/playback/leases/stop":
            self._send(200, {"version": 2, "ok": True})
            return
        if method == "POST" and self.path == "/api/v2/playback/leases/renew":
            self._send(403, {"version": 2, "error": {"code": "lease_invalid", "message": "gone"}})
            return
        self._send(404, {"version": 2, "error": {"code": "not_found", "message": "none"}})

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")


@unittest.skipUnless(HLS_EXISTS, "hls.js not installed")
class SiteServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fake = FakeNodeState()
        server = ThreadingHTTPServer(("127.0.0.1", 0), _FakeNodeHandler)
        server.daemon_threads = True
        server.state = self.fake  # type: ignore[attr-defined]
        self.fake.server = server
        self.fake.port = int(server.server_port)
        self.fake.thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        self.fake.thread.start()
        self.site = rc.ChainSite(
            rc.REPO_ROOT,
            ("cgtn", "CGTN"),
            sample(),
            self.fake.port,
            "mytv_session=testtoken",
            "csrf-test-token",
        )
        self.site.start()

    def tearDown(self) -> None:
        self.site.stop()
        if self.fake.server is not None:
            self.fake.server.shutdown()
            self.fake.server.server_close()

    def _api_headers(self, **overrides):
        headers = {
            "Origin": self.site.site_origin,
            "Content-Type": "application/json",
            "Cookie": "mytv_session=testtoken",
            "X-CSRF-Token": "csrf-test-token",
        }
        headers.update(overrides)
        return headers

    def test_page_csp_config_assets_and_cookie_scope(self):
        status, headers, body = rc.http_request(self.site.site_origin, "GET", "/")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-security-policy"), self.site.csp)
        set_cookie = headers.get("set-cookie", "")
        self.assertIn("Path=/api/", set_cookie)
        self.assertIn("HttpOnly", set_cookie)
        self.assertIn("SameSite=Strict", set_cookie)
        self.assertNotIn("Path=/;", set_cookie)
        self.assertNotIn(b"https://", body)
        for path, route in (
            ("/chain.js", "chain_js"),
            ("/chain-config.js", "chain_config"),
            ("/scripts/direct-pilot/player.js", "player_js"),
            ("/scripts/media-lab/playback-v2-lab.js", "lab_js"),
            ("/hls.min.js", "hls_js"),
        ):
            status, asset_headers, asset_body = rc.http_request(self.site.site_origin, "GET", path)
            self.assertEqual(status, 200, path)
            self.assertEqual(asset_headers.get("content-security-policy"), self.site.csp)
            if route == "chain_config":
                text = asset_body.decode("utf-8")
                self.assertIn("urlSha256", text)
                self.assertNotIn("/live/cgtn.m3u8", text)
                self.assertNotIn(ENTRY_URL, text)
        snapshot = self.site.snapshot()
        routes = set(snapshot["by_route"])
        self.assertTrue({"page", "chain_js", "chain_config", "player_js", "lab_js", "hls_js"} <= routes)
        self.assertTrue(all(not event["has_cookie"] for event in snapshot["events"]))

    def test_plans_forward_preserves_origin_host_and_adds_pilot_origin(self):
        status, _headers, body = rc.http_request(
            self.site.site_origin, "POST", "/api/v2/playback/plans", self._api_headers(), b"{}"
        )
        self.assertEqual(status, 200)
        self.assertIn(b"lease", body)
        request = self.fake.requests[-1]
        self.assertEqual(request["path"], "/api/v2/playback/plans")
        self.assertEqual(request["headers"].get("x-pilot-origin"), self.site.site_origin)
        self.assertEqual(request["headers"].get("origin"), self.site.site_origin)
        self.assertEqual(request["headers"].get("host"), self.site.site_host)
        self.assertEqual(request["headers"].get("cookie"), "mytv_session=testtoken")
        self.assertEqual(request["headers"].get("x-csrf-token"), "csrf-test-token")
        self.assertEqual(self.site.captured_lease_ref(), {"id": "lease-abc", "generation": 1})
        event = [item for item in self.site.snapshot()["events"] if item["route"] == "api_plans"][-1]
        self.assertTrue(event["forwarded"])
        self.assertTrue(event["has_cookie"])
        self.assertTrue(event["has_csrf"])
        self.assertTrue(event["origin_ok"])
        self.assertTrue(event["leak_free"])

    def test_anonymous_csrf_and_cross_origin_rejections(self):
        status, _headers, body = rc.http_request(
            self.site.site_origin,
            "POST",
            "/api/v2/playback/plans",
            {"Origin": self.site.site_origin, "Content-Type": "application/json"},
            b"{}",
        )
        self.assertEqual(status, 401)
        summary = rc.negative_response(body, (MEDIA_ORIGIN, ENTRY_URL, "media.example"))
        self.assertEqual(summary["error_code"], "auth_required")
        self.assertTrue(summary["leak_free"])
        self.assertFalse(summary["contains_lease"])

        status, _headers, body = rc.http_request(
            self.site.site_origin,
            "POST",
            "/api/v2/playback/plans",
            {"Origin": self.site.site_origin, "Content-Type": "application/json", "Cookie": "mytv_session=testtoken"},
            b"{}",
        )
        self.assertEqual(status, 403)
        self.assertEqual(rc.negative_response(body, ("x",))["error_code"], "csrf_failed")

        status, _headers, body = rc.http_request(
            self.site.site_origin,
            "POST",
            "/api/v2/playback/plans",
            self._api_headers(Origin=TRAP_ORIGIN),
            b"{}",
        )
        self.assertEqual(status, 403)
        self.assertEqual(rc.negative_response(body, ("x",))["error_code"], "bad_origin")
        request = self.fake.requests[-1]
        self.assertEqual(request["headers"].get("origin"), TRAP_ORIGIN)
        self.assertEqual(request["headers"].get("x-pilot-origin"), self.site.site_origin)
        events = self.site.snapshot()["events"]
        self.assertFalse(events[-1]["origin_ok"])
        self.assertTrue(events[-1]["forwarded"])

    def test_legacy_proxy_counts_other_api_and_queries_never_forward(self):
        hits = len(self.fake.requests)
        status, _headers, body = rc.http_request(self.site.site_origin, "GET", "/p/chain-legacy-probe")
        self.assertEqual(status, 410)
        self.assertIn(b"legacy_proxy_disabled", body)
        status, _headers, body = rc.http_request(self.site.site_origin, "GET", "/__pilot_counts")
        self.assertEqual(status, 404)
        self.assertNotIn(b"attempts", body)
        status, _headers, _body = rc.http_request(
            self.site.site_origin, "POST", "/api/other", self._api_headers(), b"{}"
        )
        self.assertEqual(status, 404)
        status, _headers, _body = rc.http_request(
            self.site.site_origin, "GET", "/api/v2/playback/plans"
        )
        self.assertEqual(status, 405)
        status, _headers, _body = rc.http_request(
            self.site.site_origin, "POST", "/api/v2/playback/plans?x=1", self._api_headers(), b"{}"
        )
        self.assertEqual(status, 400)
        status, _headers, _body = rc.http_request(
            self.site.site_origin, "POST", "/api/v2/playback/plans%3Fx=1", self._api_headers(), b"{}"
        )
        self.assertEqual(status, 400)
        self.assertEqual(len(self.fake.requests), hits)
        routes = self.site.snapshot()["by_route"]
        self.assertGreaterEqual(routes.get("legacy_proxy", 0), 1)
        self.assertGreaterEqual(routes.get("counts_blocked", 0), 1)
        self.assertGreaterEqual(routes.get("query_blocked", 0), 2)

    def test_redirect_probe_returns_media_origin_redirect(self):
        status, headers, _body = rc.http_request(self.site.site_origin, "GET", "/chain-redirect-probe")
        self.assertEqual(status, 302)
        self.assertEqual(headers.get("location"), MEDIA_ORIGIN + "/")

    def test_site_snapshot_never_contains_secrets_or_urls(self):
        rc.http_request(self.site.site_origin, "GET", "/")
        rc.http_request(self.site.site_origin, "POST", "/api/v2/playback/plans", self._api_headers(), b"{}")
        rc.http_request(self.site.site_origin, "POST", "/api/v2/playback/plans", self._api_headers(), b"{}")
        text = json.dumps(self.site.snapshot(), ensure_ascii=True)
        for secret in ("mytv_session", "testtoken", "csrf-test-token", ENTRY_URL, "media.example", self.site.site_origin):
            self.assertNotIn(secret, text)


class FakeProcess:
    def __init__(self, stdout_line: str) -> None:
        self.stdout = io.StringIO(stdout_line)
        self.stderr = io.StringIO("")
        self.terminated = False
        self.killed = False

    def poll(self) -> int | None:
        return None if not (self.terminated or self.killed) else 0

    def terminate(self) -> None:
        self.terminated = True

    def kill(self) -> None:
        self.killed = True

    def wait(self, timeout: float | None = None) -> int:
        return 0


class NodeBackendTests(unittest.TestCase):
    def test_backend_uses_placeholder_argv_and_required_env(self):
        fake = FakeProcess('{"port":23456,"cookie":"mytv_session=t","csrf":"c"}\n')
        with patch.object(rc.subprocess, "Popen", return_value=fake) as popen, patch.object(
            rc.shutil, "which", return_value="/usr/bin/node"
        ):
            backend = rc.NodeBackend(rc.REPO_ROOT, "cgtn")
            backend.start(timeout=2)
            self.assertEqual(backend.port, 23456)
            self.assertEqual(backend.cookie, "mytv_session=t")
            self.assertEqual(backend.csrf, "c")
            args = popen.call_args.args[0]
            kwargs = popen.call_args.kwargs
            self.assertEqual(args, ["/usr/bin/node", "scripts/direct-pilot/server.mjs", "http://127.0.0.1:9999"])
            self.assertEqual(kwargs["env"]["MYTV_PILOT_REAL_LIVE"], "cgtn")
            self.assertEqual(kwargs["env"]["MYTV_PILOT_CHANNELS"], "live")
            backend.stop()
            self.assertTrue(fake.terminated)

    def test_backend_invalid_first_line_fails_safely_and_stops(self):
        fake = FakeProcess("not-json\n")
        with patch.object(rc.subprocess, "Popen", return_value=fake), patch.object(
            rc.shutil, "which", return_value="/usr/bin/node"
        ):
            backend = rc.NodeBackend(rc.REPO_ROOT, "cgtn")
            with self.assertRaises(rc.ChainRuntimeError) as caught:
                backend.start(timeout=2)
            self.assertEqual(caught.exception.code, "node_startup_invalid")
            self.assertTrue(fake.terminated)

    def test_backend_missing_node_fails_safely(self):
        with patch.object(rc.shutil, "which", return_value=None):
            with self.assertRaises(rc.ChainRuntimeError) as caught:
                rc.NodeBackend(rc.REPO_ROOT, "cgtn").start(timeout=1)
            self.assertEqual(caught.exception.code, "node_missing")


class RunFlowTests(unittest.TestCase):
    def test_run_with_missing_node_returns_five_env_results_in_order(self):
        with patch.object(rc.shutil, "which", return_value=None):
            report = rc.run(rc.REPO_ROOT)
        self.assertEqual(report["summary"]["total"], 5)
        self.assertEqual(report["summary"]["passed"], 0)
        self.assertEqual(report["summary"]["status_counts"], {"environment_unavailable": 5})
        self.assertEqual([item["key"] for item in report["results"]], list(rc.ALLOWED_KEYS))
        self.assertTrue(all(item["reason"] == "node_missing" for item in report["results"]))
        self.assertTrue(rc.report_sanitized(report, ()))

    def test_run_item_returns_sample_failure_without_launching(self):
        failure = rc._sample_failure(("cgtn", "CGTN"), "policy_blocked", "preregistration_unavailable")
        with patch.object(rc, "resolve_sample", return_value=(None, failure)), patch.object(
            rc, "NodeBackend"
        ) as node_cls:
            result = rc.run_item(None, rc.REPO_ROOT, ("cgtn", "CGTN"), {})
        self.assertEqual(result, failure)
        node_cls.assert_not_called()

    def test_scope_is_serial_and_exactly_five(self):
        with patch.object(rc.shutil, "which", return_value=None):
            report = rc.run(rc.REPO_ROOT)
        scope = report["scope"]
        self.assertEqual(scope["providerId"], "pilot")
        self.assertEqual(scope["providerRevision"], "r1")
        self.assertEqual(scope["scope"], "general")
        self.assertEqual(scope["engine"], "mse")
        self.assertEqual(scope["format"], "hls")
        self.assertEqual(scope["channels"], ["live"])
        self.assertEqual(scope["seconds"], 8.0)
        self.assertEqual(scope["min_steady_s"], 4.8)
        self.assertEqual(scope["itemIds"], list(rc.ALLOWED_KEYS))
        self.assertTrue(scope["serial"])
        self.assertEqual(scope["concurrency"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
