#!/usr/bin/env python3
"""Offline tests for formal_chain.py (127.0.0.1 only; no Chrome, no real media)."""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import io
import json
import urllib.parse
import sys
import tempfile
import threading
import time
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import formal_chain as fc  # noqa: E402
import real_chain as rc  # noqa: E402

ENTRY_URL = "https://media.example/live/cgtn.m3u8"
MEDIA_ORIGIN = "https://media.example"
OTHER_ORIGIN = "https://other.example"
HASH = hashlib.sha256(ENTRY_URL.encode("utf-8")).hexdigest()
SITE_ORIGIN = "http://127.0.0.1:43123"
TRAP_ORIGIN = "http://127.0.0.1:43124"
BUILD_HASH = "1" * 64

FORMAL_HEADERS = (
    "/*\n"
    "  X-Content-Type-Options: nosniff\n"
    "  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; "
    "style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; "
    "media-src 'self' blob: https://media.example https://other.example; "
    "connect-src 'self' https://media.example https://other.example; "
    "worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; "
    "frame-ancestors 'none'\n"
)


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


def make_temp_dist(root: Path) -> Path:
    dist = root / "dist"
    (dist / "assets" / "vendor").mkdir(parents=True)
    (dist / "index.html").write_text(
        '<!doctype html><title>formal</title><script type="module" src="/assets/app.js"></script>',
        encoding="utf-8",
    )
    (dist / "assets" / "app.js").write_text("console.log('compiled-app');\n", encoding="utf-8")
    (dist / "assets" / "direct-pilot.js").write_text("export function installDirectPilot(){}\n", encoding="utf-8")
    (dist / "assets" / "vendor" / "hls.min.js").write_text("window.Hls = window.Hls || {};\n", encoding="utf-8")
    (dist / "_headers").write_text(FORMAL_HEADERS, encoding="utf-8")
    (dist / "_worker.js").write_text("compiled-worker-bundle\n", encoding="utf-8")
    (dist / "sw.js").write_text("service-worker\n", encoding="utf-8")
    (dist / "favicon.svg").write_text("<svg/>", encoding="utf-8")
    (dist / "site.webmanifest").write_text("{}", encoding="utf-8")
    return dist


def good_checks_kwargs():
    playback = rc.evaluate_playback(make_snapshot(), make_ledger(), 8.05, 8.0)
    return {
        "playback": playback,
        "node_counts_ok": True,
        "plans_ok": True,
        "stop_ok": True,
        "plan_stop_lease_match": True,
        "quiet_ok": True,
        "anonymous_plan_ok": True,
        "csrf_missing_ok": True,
        "cross_origin_api_ok": True,
        "post_stop_renew_ok": True,
        "anonymous_media_ok": True,
        "forbidden_media_headers_ok": True,
        "cookie_ok": True,
        "csp_ok": True,
        "legacy_proxy_ok": True,
        "legacy_browser_ok": True,
        "counts_blocked_ok": True,
        "service_worker_blocked": True,
        "compiled_assets_ok": True,
        "config_ok": True,
        "admin_matrix_enabled": True,
        "auth_admin_csrf_ok": True,
        "ui_consent_ok": True,
        "ui_copy_ok": True,
        "ui_play_ok": True,
        "ui_stop_confirmed": True,
        "no_playback_csp_violation": True,
        "negative_leak_free": True,
        "no_page_errors": True,
    }


class RegistrationAndBuildTests(unittest.TestCase):
    def test_registered_items_are_exactly_five_and_exclude_sixth(self):
        items = rc.registered_items()
        self.assertEqual([key for key, _ in items], list(fc.ALLOWED_KEYS))
        self.assertNotIn("sansha_tv", [key for key, _ in items])

    def test_build_hashes_cover_served_static_artifacts(self):
        with tempfile.TemporaryDirectory() as temp:
            dist = make_temp_dist(Path(temp))
            hashes = fc.formal_build_hashes(dist)
            self.assertEqual(set(hashes), set(fc.STATIC_HASH_FILES))
            self.assertTrue(all(len(value) == 64 for value in hashes.values()))
            self.assertEqual(hashes["index.html"], hashlib.sha256((dist / "index.html").read_bytes()).hexdigest())

    def test_build_hashes_fail_when_compiled_artifact_missing(self):
        with tempfile.TemporaryDirectory() as temp:
            dist = make_temp_dist(Path(temp))
            (dist / "_worker.js").unlink()
            with self.assertRaises(rc.ChainRuntimeError) as caught:
                fc.formal_build_hashes(dist)
            self.assertEqual(caught.exception.code, "formal_build_missing")


    def test_artifact_fingerprint_covers_server_migrations_and_every_build_asset(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            dist = make_temp_dist(repo)
            server = repo / "scripts" / "direct-pilot" / "formal_server.mjs"
            server.parent.mkdir(parents=True)
            server.write_text("// formal server\n", encoding="utf-8")
            migrations = repo / "migrations"
            migrations.mkdir()
            (migrations / "0001_init.sql").write_text("CREATE TABLE t(id INTEGER);", encoding="utf-8")
            (migrations / "0019_leases.sql").write_text("CREATE TABLE l(id INTEGER);", encoding="utf-8")
            (dist / "assets" / "extra.js").write_text("export const extra = 1;\n", encoding="utf-8")
            first = fc.artifact_fingerprint(repo, dist)
            self.assertRegex(first["sha256"], r"^[0-9a-f]{64}$")
            self.assertIn("scripts/direct-pilot/formal_server.mjs", first["formalServer"])
            self.assertEqual(set(first["migrations"]), {"migrations/0001_init.sql", "migrations/0019_leases.sql"})
            expected_assets = {p.relative_to(dist).as_posix() for p in dist.rglob("*") if p.is_file()}
            self.assertEqual(set(first["buildAssets"]), expected_assets)
            self.assertEqual(first["counts"]["migrations"], 2)
            (dist / "assets" / "extra.js").write_text("export const extra = 2;\n", encoding="utf-8")
            second = fc.artifact_fingerprint(repo, dist)
            self.assertNotEqual(first["sha256"], second["sha256"])
            (dist / "assets" / "extra.js").write_text("export const extra = 1;\n", encoding="utf-8")
            (migrations / "0019_leases.sql").write_text("CREATE TABLE l(id INTEGER, x INTEGER);", encoding="utf-8")
            third = fc.artifact_fingerprint(repo, dist)
            self.assertNotEqual(first["sha256"], third["sha256"])
            (migrations / "0019_leases.sql").write_text("CREATE TABLE l(id INTEGER);", encoding="utf-8")
            server.write_text("// changed server\n", encoding="utf-8")
            fourth = fc.artifact_fingerprint(repo, dist)
            self.assertNotEqual(first["sha256"], fourth["sha256"])


class CspTests(unittest.TestCase):
    def test_formal_csp_scopes_to_single_origin_and_preserves_formal_directives(self):
        csp = fc.build_formal_csp(FORMAL_HEADERS, MEDIA_ORIGIN)
        self.assertIn(f"media-src 'self' blob: {MEDIA_ORIGIN}", csp)
        self.assertIn(f"connect-src 'self' {MEDIA_ORIGIN}", csp)
        self.assertIn("script-src 'self' 'wasm-unsafe-eval' blob:", csp)
        self.assertIn("style-src 'self' 'unsafe-inline'", csp)
        self.assertIn("worker-src 'self' blob:", csp)
        self.assertNotIn(OTHER_ORIGIN, csp)
        self.assertNotIn("*", csp)
        evaluated = fc.evaluate_formal_csp(csp, csp, MEDIA_ORIGIN, TRAP_ORIGIN)
        self.assertTrue(all(evaluated["checks"].values()))
        self.assertEqual(evaluated["connect_src_roles"], ["media", "self"])

    def test_formal_csp_rejects_missing_origin_wildcard_duplicate_and_unexpected_origin(self):
        missing_media = FORMAL_HEADERS.replace(
            "media-src 'self' blob: https://media.example ", "media-src 'self' blob: "
        )
        with self.assertRaises(rc.ChainRuntimeError) as caught:
            fc.build_formal_csp(missing_media, MEDIA_ORIGIN)
        self.assertEqual(caught.exception.code, "formal_csp_origin_missing")
        missing_connect = FORMAL_HEADERS.replace(
            "connect-src 'self' https://media.example ", "connect-src 'self' "
        )
        with self.assertRaises(rc.ChainRuntimeError) as caught:
            fc.build_formal_csp(missing_connect, MEDIA_ORIGIN)
        self.assertEqual(caught.exception.code, "formal_csp_origin_missing")
        wildcard = FORMAL_HEADERS.replace("connect-src 'self' https://media.example https://other.example", "connect-src 'self' *")
        with self.assertRaises(rc.ChainRuntimeError) as caught:
            fc.build_formal_csp(wildcard, MEDIA_ORIGIN)
        self.assertEqual(caught.exception.code, "formal_csp_wildcard")
        scheme_wildcard = FORMAL_HEADERS.replace(
            "connect-src 'self' https://media.example https://other.example",
            "connect-src 'self' https: https://media.example https://other.example",
        )
        with self.assertRaises(rc.ChainRuntimeError) as caught:
            fc.build_formal_csp(scheme_wildcard, MEDIA_ORIGIN)
        self.assertEqual(caught.exception.code, "formal_csp_wildcard")
        duplicate = FORMAL_HEADERS + "  Content-Security-Policy: default-src 'self'\n"
        with self.assertRaises(rc.ChainRuntimeError) as caught:
            fc.build_formal_csp(duplicate, MEDIA_ORIGIN)
        self.assertEqual(caught.exception.code, "formal_csp_invalid")
        image_origin = FORMAL_HEADERS.replace("img-src 'self' data: https:", "img-src 'self' data: https://other.example")
        with self.assertRaises(rc.ChainRuntimeError) as caught:
            fc.build_formal_csp(image_origin, MEDIA_ORIGIN)
        self.assertEqual(caught.exception.code, "formal_csp_unexpected_origin")

    def test_formal_csp_evaluator_rejects_extra_origin_wildcard_and_trap(self):
        expected = fc.build_formal_csp(FORMAL_HEADERS, MEDIA_ORIGIN)
        extra = expected.replace(f"connect-src 'self' {MEDIA_ORIGIN}", f"connect-src 'self' {MEDIA_ORIGIN} {OTHER_ORIGIN}")
        result = fc.evaluate_formal_csp(extra, expected, MEDIA_ORIGIN, TRAP_ORIGIN)
        self.assertFalse(result["checks"]["exact_header"])
        self.assertFalse(result["checks"]["only_selected_origin"])
        self.assertFalse(result["checks"]["connect_src_exact"])
        wildcard = expected.replace(f"connect-src 'self' {MEDIA_ORIGIN}", "connect-src *")
        self.assertFalse(fc.evaluate_formal_csp(wildcard, expected, MEDIA_ORIGIN, TRAP_ORIGIN)["checks"]["no_wildcard"])
        trap = expected.replace(f"connect-src 'self' {MEDIA_ORIGIN}", f"connect-src 'self' {MEDIA_ORIGIN} {TRAP_ORIGIN}")
        self.assertFalse(fc.evaluate_formal_csp(trap, expected, MEDIA_ORIGIN, TRAP_ORIGIN)["checks"]["no_trap_origin"])


class ClassificationTests(unittest.TestCase):
    def _classify(self, path, method="GET", resource_type="", redirected=False, headers=None):
        return fc.classify_formal_request(
            SITE_ORIGIN + path,
            method,
            headers or {},
            site_origin=SITE_ORIGIN,
            media_origin=MEDIA_ORIGIN,
            resource_type=resource_type,
            redirected=redirected,
        )

    def test_local_compiled_assets_and_all_api_queries_are_allowed(self):
        for path in ("/", "/live", "/admin", "/assets/app.js", "/assets/direct-pilot.js", "/assets/vendor/hls.min.js", "/favicon.svg"):
            self.assertEqual(self._classify(path), ("local_asset", None), path)
        for path, method in (
            ("/api/me", "GET"),
            ("/api/auth/setup-status", "GET"),
            ("/api/admin/pilot-config", "GET"),
            ("/api/admin/pilot-matrix", "GET"),
            ("/api/sync?uid=formal-pilot-admin&after=0", "GET"),
            ("/api/live/catalog?sourceId=src_default", "GET"),
            ("/api/v2/playback/plans", "POST"),
            ("/api/v2/playback/leases/renew", "POST"),
            ("/api/v2/playback/leases/stop", "POST"),
            ("/api/any/business/route?x=1", "PATCH"),
        ):
            self.assertEqual(self._classify(path, method), ("local_api", None), path)

    def test_local_proxy_sw_counts_queries_and_mutations_are_blocked(self):
        cases = (
            ("/p", "GET", "legacy_proxy_blocked"),
            ("/p/anything", "GET", "legacy_proxy_blocked"),
            ("/sw.js", "GET", "sw_blocked"),
            ("/__pilot_counts", "GET", "counts_blocked"),
            ("/api/__pilot_counts", "GET", "counts_blocked"),
            ("/api/other/__pilot_counts", "GET", "counts_blocked"),
            ("/assets/app.js?x=1", "GET", "signed_url_forbidden"),
            ("/assets/app.js%3Fx=1", "GET", "signed_url_forbidden"),
            ("/api/me?x=1", "POST", None),
            ("/assets/app.js", "POST", "static_method_blocked"),
        )
        for path, method, reason in cases:
            cls, got = self._classify(path, method)
            self.assertEqual(cls, "local_api" if reason is None else "local_blocked", path)
            if reason is not None:
                self.assertEqual(got, reason, path)

    def test_selected_media_is_strict_and_third_party_render_is_blocked_separately(self):
        allowed = MEDIA_ORIGIN + "/live/segment.ts"
        self.assertEqual(
            fc.classify_formal_request(allowed, "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN),
            ("media", None),
        )
        for suffix, reason in (("?token=1", "signed_url_forbidden"), ("%3Ftoken=1", "signed_url_forbidden")):
            cls, got = fc.classify_formal_request(
                allowed + suffix, "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            )
            self.assertEqual((cls, got), ("media", reason))
        self.assertEqual(
            fc.classify_formal_request(
                allowed, "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN, redirected=True
            ),
            ("media", "redirect_blocked"),
        )
        self.assertEqual(
            fc.classify_formal_request(
                allowed, "GET", {"cookie": "a=b"}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "credentials_forbidden"),
        )
        self.assertEqual(
            fc.classify_formal_request(
                allowed, "POST", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "method_blocked"),
        )
        self.assertEqual(
            fc.classify_formal_request(
                OTHER_ORIGIN + "/live/segment.ts", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN,
                resource_type="XHR",
            ),
            ("media", "unapproved_origin"),
        )
        self.assertEqual(
            fc.classify_formal_request(
                OTHER_ORIGIN + "/logo.png", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN,
                resource_type="Image",
            ),
            ("third_party_render", "cross_origin_render_blocked"),
        )
        self.assertEqual(
            fc.classify_formal_request(
                "http://media.example/live.m3u8", "GET", {}, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
            ),
            ("media", "unapproved_origin"),
        )
        for headers in (
            {"X-CSRF-Token": "csrf-value"},
            {"Referer": SITE_ORIGIN + "/live"},
            {"Cookie": "mytv_session=value"},
            {"Authorization": "Bearer value"},
        ):
            self.assertEqual(
                fc.classify_formal_request(
                    allowed, "GET", headers, site_origin=SITE_ORIGIN, media_origin=MEDIA_ORIGIN
                ),
                ("media", "credentials_forbidden"),
                headers,
            )
        self.assertEqual(
            fc.classify_formal_request(
                SITE_ORIGIN + "/api/v2/playback/plans",
                "POST",
                {"X-CSRF-Token": "csrf-value", "Referer": SITE_ORIGIN + "/live", "Cookie": "mytv_session=value"},
                site_origin=SITE_ORIGIN,
                media_origin=MEDIA_ORIGIN,
            ),
            ("local_api", None),
        )
        self.assertEqual(
            set(fc._forbidden_media_header_names(
                {"Cookie": "x", "Authorization": "x", "Proxy-Authorization": "x", "X-CSRF-Token": "x", "Referer": "x"}
            )),
            set(fc.FORBIDDEN_MEDIA_HEADERS),
        )


class PlaybackCriteriaTests(unittest.TestCase):
    def test_playback_thresholds_remain_exactly_eight_seconds_and_4_8(self):
        ok = rc.evaluate_playback(make_snapshot(), make_ledger(), 8.05, 8.0)
        self.assertEqual((ok["status"], ok["reason"]), ("ok", "playback_sustained"))
        self.assertEqual(ok["required_window_s"], 4.8)
        self.assertTrue(all(ok["checks"].values()))
        edge = rc.evaluate_playback(make_snapshot(steady_delta_s=4.8, effective_window_s=4.8), make_ledger(), 8.0, 8.0)
        self.assertTrue(edge["checks"]["steady_delta_ge_required"])
        self.assertTrue(edge["checks"]["effective_window_ge_required"])
        low_steady = rc.evaluate_playback(make_snapshot(steady_delta_s=4.79), make_ledger(), 8.05, 8.0)
        self.assertFalse(low_steady["checks"]["steady_delta_ge_required"])
        low_window = rc.evaluate_playback(make_snapshot(effective_window_s=4.79), make_ledger(), 8.05, 8.0)
        self.assertFalse(low_window["checks"]["effective_window_ge_required"])
        self.assertNotEqual(low_window["status"], "ok")

    def test_playback_rejects_no_first_frame_zero_sent_policy_block_and_play_error(self):
        no_frame = rc.evaluate_playback(
            make_snapshot(first_frame=False, effective_window_s=0.0, steady_delta_s=0.0, progress_increments=0),
            make_ledger(),
            8.05,
            8.0,
        )
        self.assertFalse(no_frame["checks"]["first_frame"])
        zero_sent = rc.evaluate_playback(make_snapshot(), make_ledger(sent=0, total=0), 8.05, 8.0)
        self.assertFalse(zero_sent["checks"]["sent_requests_positive"])
        blocked = rc.evaluate_playback(make_snapshot(), make_ledger(blocked=1, policy_blocks={"unapproved_origin": 1}), 8.05, 8.0)
        self.assertEqual(blocked["status"], "policy_blocked")
        failed = rc.evaluate_playback(
            make_snapshot(play_settled=True, play_ok=False, play_error_code="ui_playback_error"),
            make_ledger(),
            8.05,
            8.0,
        )
        self.assertNotEqual(failed["status"], "ok")
        self.assertFalse(failed["checks"]["no_fatal_or_play_error"])

    def test_quiet_window_requires_zero_media_delta_paused_and_stop(self):
        self.assertEqual(rc.quiet_window_delta(make_ledger(sent=5), make_ledger(sent=5)), 0)
        self.assertEqual(rc.evaluate_quiet(make_ledger(sent=5), make_ledger(sent=5), True, True), (0, True))
        self.assertEqual(rc.evaluate_quiet(make_ledger(sent=5), make_ledger(sent=6), True, True), (1, False))
        self.assertEqual(rc.evaluate_quiet(make_ledger(sent=5), make_ledger(sent=5), False, True), (0, False))
        self.assertEqual(rc.evaluate_quiet(make_ledger(sent=5), make_ledger(sent=5), True, False), (0, False))

    def test_node_counts_require_exact_zero_before_and_after(self):
        summary, ok = rc.evaluate_node_counts({"status": "known", "attempts": 0}, {"status": "known", "attempts": 0})
        self.assertTrue(ok)
        self.assertEqual(summary, {"status": "known", "before": 0, "after": 0, "delta": 0})
        _, not_zero = rc.evaluate_node_counts({"status": "known", "attempts": 1}, {"status": "known", "attempts": 1})
        self.assertFalse(not_zero)
        _, unknown = rc.evaluate_node_counts({"status": "unknown", "reason": "x"}, {"status": "known", "attempts": 0})
        self.assertFalse(unknown)

    def test_formal_checks_all_good_and_negative_cases_fail_closed(self):
        kwargs = good_checks_kwargs()
        checks = fc.evaluate_formal_checks(**kwargs)
        self.assertTrue(all(checks.values()))
        mutations = {
            "node_counts_zero": {"node_counts_ok": False},
            "plan_stop_lease_match": {"plan_stop_lease_match": False},
            "stop_quiet": {"quiet_ok": False},
            "anonymous_plan_rejected": {"anonymous_plan_ok": False},
            "csrf_missing_rejected": {"csrf_missing_ok": False},
            "cross_origin_api_rejected": {"cross_origin_api_ok": False},
            "post_stop_renew_rejected": {"post_stop_renew_ok": False},
            "anonymous_media_no_credentials": {"anonymous_media_ok": False},
            "media_forbidden_headers_zero": {"forbidden_media_headers_ok": False},
            "cookie_formal_scope": {"cookie_ok": False},
            "csp_exact": {"csp_ok": False},
            "legacy_proxy_site_410": {"legacy_proxy_ok": False},
            "legacy_proxy_browser_blocked": {"legacy_browser_ok": False},
            "counts_endpoint_blocked": {"counts_blocked_ok": False},
            "service_worker_blocked": {"service_worker_blocked": False},
            "compiled_assets_served": {"compiled_assets_ok": False},
            "formal_config_matches": {"config_ok": False},
            "formal_admin_matrix_enabled": {"admin_matrix_enabled": False},
            "formal_auth_admin_csrf": {"auth_admin_csrf_ok": False},
            "ui_consent_gate": {"ui_consent_ok": False},
            "ui_consent_copy": {"ui_copy_ok": False},
            "ui_playback_state_ok": {"ui_play_ok": False},
            "ui_stop_confirmed": {"ui_stop_confirmed": False},
            "no_playback_csp_violation": {"no_playback_csp_violation": False},
            "negative_responses_leak_free": {"negative_leak_free": False},
            "no_page_errors": {"no_page_errors": False},
        }
        for key, override in mutations.items():
            changed = dict(kwargs)
            changed.update(override)
            self.assertFalse(fc.evaluate_formal_checks(**changed)[key], key)

    def test_merge_playback_state_uses_ui_play_state_without_lowering_threshold(self):
        raw = make_snapshot(play_settled=False, play_ok=False, playing=False, fatal_error=False)
        ui = {"status_state": "playing"}
        merged = fc._merge_playback_state(raw, ui)
        self.assertTrue(merged["playing"])
        self.assertTrue(merged["play_settled"])
        self.assertTrue(merged["play_ok"])
        self.assertFalse(merged["fatal_error"])
        failed = fc._merge_playback_state(raw, {"status_state": "error"})
        self.assertTrue(failed["fatal_error"])
        self.assertEqual(failed["play_error_code"], "ui_playback_error")


class SanitizerAndStartupTests(unittest.TestCase):
    def test_report_sanitizer_allows_build_hashes_but_rejects_secrets(self):
        payload = {"build": {"sha256": {"_worker.js": BUILD_HASH}}, "checks": {"playback_first_frame": True}, "status": "ok"}
        self.assertTrue(fc.formal_report_sanitized(payload, (), {BUILD_HASH}))
        self.assertFalse(fc.formal_report_sanitized(payload, ()))
        for bad in (
            {"detail": "https://media.example/live/cgtn.m3u8"},
            {"detail": "93.184.216.34"},
            {"detail": "a" * 32},
            {"detail": "mytv_session=abc"},
        ):
            self.assertFalse(fc.formal_report_sanitized(bad, (), {BUILD_HASH}))
        self.assertFalse(fc.formal_report_sanitized({"detail": "mytv_session=abc"}, ("mytv_session=abc",), {BUILD_HASH}))

    def test_parse_startup_reuses_real_chain_and_rejects_invalid_lines(self):
        self.assertEqual(
            rc.parse_startup_line('{"port":23456,"cookie":"mytv_session=t","csrf":"c"}\n'),
            (23456, "mytv_session=t", "c"),
        )
        for line in ("", "bad", '{"port":0,"cookie":"a=b","csrf":"c"}', '{"port":1,"cookie":"bad","csrf":"c"}', '{"port":1,"cookie":"a=b","csrf":""}'):
            with self.assertRaises(rc.ChainRuntimeError):
                rc.parse_startup_line(line)

    def test_node_env_contains_only_minimal_system_keys(self):
        env = fc.build_formal_node_env(
            {
                "PATH": "/usr/bin",
                "HOME": "/tmp/home",
                "MYTV_PILOT_REAL_LIVE": "cgtn",
                "MYTV_PILOT_CHANNELS": "live",
                "CLOUDFLARE_API_TOKEN": "secret",
                "AWS_SECRET_ACCESS_KEY": "secret",
                "HTTP_PROXY": "http://127.0.0.1:9999",
            }
        )
        self.assertEqual(env, {"PATH": "/usr/bin", "HOME": "/tmp/home", "NO_COLOR": "1"})


class FakeProcess:
    def __init__(self, stdout_line: str) -> None:
        self.stdout = io.StringIO(stdout_line)
        self.stderr = io.StringIO("")
        self.terminated = False
        self.killed = False

    def poll(self):
        return None if not (self.terminated or self.killed) else 0

    def terminate(self):
        self.terminated = True

    def kill(self):
        self.killed = True

    def wait(self, timeout=None):
        return 0


class NodeBackendTests(unittest.TestCase):
    def test_backend_uses_formal_server_item_argv_and_clean_env(self):
        fake = FakeProcess('{"port":23456,"cookie":"mytv_session=t","csrf":"c"}\n')
        with patch.object(fc.subprocess, "Popen", return_value=fake) as popen, patch.object(
            fc.shutil, "which", return_value="/usr/bin/node"
        ), patch.object(fc, "FORMAL_SERVER_REL", Path("AGENTS.md")):
            backend = fc.FormalNodeBackend(fc.REPO_ROOT, "cgtn")
            backend.start(timeout=2)
            self.assertEqual(backend.port, 23456)
            self.assertEqual(backend.cookie, "mytv_session=t")
            self.assertEqual(backend.csrf, "c")
            args = popen.call_args.args[0]
            kwargs = popen.call_args.kwargs
            self.assertEqual(args, ["/usr/bin/node", "AGENTS.md", "cgtn"])
            self.assertNotIn("MYTV_PILOT_REAL_LIVE", kwargs["env"])
            self.assertNotIn("MYTV_PILOT_CHANNELS", kwargs["env"])
            backend.stop()
            self.assertTrue(fake.terminated)

    def test_backend_invalid_first_line_fails_safely_and_stops(self):
        fake = FakeProcess("not-json\n")
        with patch.object(fc.subprocess, "Popen", return_value=fake), patch.object(
            fc.shutil, "which", return_value="/usr/bin/node"
        ), patch.object(fc, "FORMAL_SERVER_REL", Path("AGENTS.md")):
            with self.assertRaises(rc.ChainRuntimeError) as caught:
                fc.FormalNodeBackend(fc.REPO_ROOT, "cgtn").start(timeout=2)
            self.assertEqual(caught.exception.code, "node_startup_invalid")
            self.assertTrue(fake.terminated)

    def test_backend_missing_node_and_missing_server(self):
        with patch.object(fc.shutil, "which", return_value=None):
            with self.assertRaises(rc.ChainRuntimeError) as caught:
                fc.FormalNodeBackend(fc.REPO_ROOT, "cgtn").start(timeout=1)
            self.assertEqual(caught.exception.code, "node_missing")
        with patch.object(fc.shutil, "which", return_value="/usr/bin/node"), patch.object(
            fc, "FORMAL_SERVER_REL", Path("scripts/direct-pilot/definitely-missing-formal-server.mjs")
        ):
            with self.assertRaises(rc.ChainRuntimeError) as caught:
                fc.FormalNodeBackend(fc.REPO_ROOT, "cgtn").start(timeout=1)
            self.assertEqual(caught.exception.code, "formal_server_missing")

    def test_backend_fetch_counts_reads_only_direct_counter_endpoint(self):
        state = FakeBackendState(sample())
        server = ThreadingHTTPServer(("127.0.0.1", 0), _FakeBackendHandler)
        server.daemon_threads = True
        server.state = state  # type: ignore[attr-defined]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        try:
            backend = fc.FormalNodeBackend(fc.REPO_ROOT, "cgtn")
            backend.port = int(server.server_port)
            self.assertEqual(backend.fetch_counts(), {"status": "known", "attempts": 0})
            state.attempts = 2
            self.assertEqual(backend.fetch_counts(), {"status": "known", "attempts": 2})
        finally:
            server.shutdown()
            server.server_close()


class FakeBackendState:
    def __init__(self, item: rc.Sample) -> None:
        self.item = item
        self.attempts = 0
        self.requests: list[dict] = []
        self.lock = threading.Lock()


class _FakeBackendHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *args):
        return

    def _send(self, status: int, payload: dict, extra_headers: dict[str, str] | None = None) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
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
        state: FakeBackendState = self.server.state  # type: ignore[attr-defined]
        body = self._read_body()
        headers = {name.lower(): value for name, value in self.headers.items()}
        if self.path == "/__pilot_counts":
            self._send(200, {"attempts": state.attempts})
            return
        with state.lock:
            state.requests.append({"method": method, "path": self.path, "headers": headers, "body": body})
        xpo = headers.get("x-pilot-origin")
        origin = headers.get("origin")
        if not xpo:
            self._send(400, {"error": {"code": "invalid_pilot_origin"}})
            return
        if method not in {"GET", "HEAD"} and origin and origin != xpo:
            self._send(403, {"version": 2, "error": {"code": "csrf_invalid", "message": "bad origin"}})
            return
        if self.path == "/api/me":
            if not headers.get("cookie"):
                self._send(401, {"error": {"code": "auth_required"}})
                return
            self._send(
                200,
                {
                    "user": {"id": "formal-pilot-admin", "username": "formal-pilot-admin", "role": "admin"},
                    "csrfToken": "csrf-test-token",
                    "expiresAt": 9999999999999,
                },
            )
            return
        if self.path == "/api/auth/setup-status":
            self._send(200, {"setupRequired": False})
            return
        if self.path == "/api/admin/pilot-config":
            if not headers.get("cookie"):
                self._send(401, {"error": {"code": "auth_required"}})
                return
            self._send(
                200,
                {
                    "adminMatrix": True,
                    "live": {
                        "itemId": state.item.key,
                        "mediaOrigin": state.item.media_origin,
                        "urlSha256": state.item.url_sha256,
                    },
                },
            )
            return
        if self.path == "/api/v2/playback/plans":
            if not headers.get("cookie"):
                self._send(401, {"version": 2, "error": {"code": "auth_required"}})
                return
            if headers.get("x-csrf-token") != "csrf-test-token":
                self._send(403, {"version": 2, "error": {"code": "csrf_invalid"}})
                return
            self._send(
                200,
                {
                    "version": 2,
                    "lease": {"id": "lease-test", "generation": 1},
                    "target": {"url": state.item.entry_url, "mediaOrigins": [state.item.media_origin]},
                },
            )
            return
        if self.path == "/api/v2/playback/leases/stop":
            if not headers.get("cookie"):
                self._send(401, {"version": 2, "error": {"code": "auth_required"}})
                return
            if headers.get("x-csrf-token") != "csrf-test-token":
                self._send(403, {"version": 2, "error": {"code": "csrf_invalid"}})
                return
            self._send(200, {"version": 2, "ok": True})
            return
        if self.path == "/api/v2/playback/leases/renew":
            self._send(403, {"version": 2, "error": {"code": "lease_invalid"}})
            return
        if self.path.startswith("/api/sync"):
            self._send(200, {"ok": True, "queryPresent": "?" in self.path})
            return
        if self.path == "/api/fail-echo":
            self._send(403, {"error": {"code": "oops", "message": headers.get("cookie", "")}})
            return
        if self.path == "/api/cookie-probe":
            self._send(
                200,
                {"ok": True},
                {"Set-Cookie": "mytv_session=rotated; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"},
            )
            return
        self._send(404, {"error": {"code": "not_found"}})

    def do_GET(self):  # noqa: N802
        self._handle("GET")

    def do_HEAD(self):  # noqa: N802
        self._handle("HEAD")

    def do_POST(self):  # noqa: N802
        self._handle("POST")

    def do_PATCH(self):  # noqa: N802
        self._handle("PATCH")


class SiteServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dist = make_temp_dist(Path(self.temp.name))
        self.state = FakeBackendState(sample())
        server = ThreadingHTTPServer(("127.0.0.1", 0), _FakeBackendHandler)
        server.daemon_threads = True
        server.state = self.state  # type: ignore[attr-defined]
        self.fake = server
        self.fake_port = int(server.server_port)
        self.fake_thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.fake_thread.start()
        self.site = fc.FormalSite(
            self.dist,
            ("cgtn", "CGTN"),
            sample(),
            self.fake_port,
            "mytv_session=testtoken",
            "csrf-test-token",
        )
        self.site.start()

    def tearDown(self):
        self.site.stop()
        self.fake.shutdown()
        self.fake.server_close()
        self.temp.cleanup()

    def _api_headers(self, **overrides):
        headers = {
            "Origin": self.site.site_origin,
            "Content-Type": "application/json",
            "Cookie": "mytv_session=testtoken",
            "X-CSRF-Token": "csrf-test-token",
        }
        headers.update(overrides)
        return headers

    def test_compiled_page_assets_csp_and_cookie_scope(self):
        status, headers, body = rc.http_request(self.site.site_origin, "GET", "/live")
        self.assertEqual(status, 200)
        self.assertEqual(body, (self.dist / "index.html").read_bytes())
        self.assertEqual(headers.get("content-security-policy"), self.site.csp)
        self.assertNotIn("set-cookie", headers)
        for path, relative in (
            ("/assets/app.js", "assets/app.js"),
            ("/assets/direct-pilot.js", "assets/direct-pilot.js"),
            ("/assets/vendor/hls.min.js", "assets/vendor/hls.min.js"),
        ):
            status, asset_headers, asset_body = rc.http_request(self.site.site_origin, "GET", path)
            self.assertEqual(status, 200, path)
            self.assertEqual(asset_body, (self.dist / relative).read_bytes())
            self.assertEqual(asset_headers.get("content-security-policy"), self.site.csp)
            self.assertNotIn("set-cookie", asset_headers)
        snapshot = self.site.snapshot()
        self.assertTrue(all(not event["has_cookie"] for event in snapshot["events"]))
        self.assertIn("/assets/app.js", snapshot["served_paths"])
        self.assertIn("/assets/direct-pilot.js", snapshot["served_paths"])
        self.assertIn("/assets/vendor/hls.min.js", snapshot["served_paths"])

    def test_spa_paths_serve_index_and_static_guards_block_traversal_and_queries(self):
        for path in ("/live", "/admin", "/login", "/vod", "/radio", "/music", "/setup"):
            status, _headers, body = rc.http_request(self.site.site_origin, "GET", path)
            self.assertEqual(status, 200, path)
            self.assertEqual(body, (self.dist / "index.html").read_bytes())
        for path in ("/assets/app.js?x=1", "/assets/app.js%3Fx=1", "/%2e%2e/secret.txt", "/_worker.js", "/_headers", "/sw.js"):
            status, _headers, body = rc.http_request(self.site.site_origin, "GET", path)
            self.assertIn(status, {400, 404}, path)
            self.assertNotIn(b"compiled-worker", body)
        status, _headers, _body = rc.http_request(self.site.site_origin, "POST", "/assets/app.js", b"")
        self.assertEqual(status, 405)
        status, headers, body = rc.http_request(self.site.site_origin, "HEAD", "/assets/app.js")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertEqual(headers.get("cache-control"), "no-store")

    def test_legacy_proxy_switch_and_counts_are_blocked_without_backend_contact(self):
        hits_before = len(self.state.requests)
        checks = (
            ("GET", "/p/formal-probe", 410, b"legacy_proxy_disabled"),
            ("GET", "/sw.js", 404, b"not_found"),
            ("GET", "/__pilot_counts", 404, b"not_found"),
            ("GET", "/api/__pilot_counts", 404, b"not_found"),
            ("GET", "/api/other/__pilot_counts", 404, b"not_found"),
        )
        for method, path, expected, needle in checks:
            status, _headers, body = rc.http_request(self.site.site_origin, method, path)
            self.assertEqual(status, expected, path)
            self.assertIn(needle, body, path)
            self.assertNotIn(b"attempts", body, path)
        self.assertEqual(len(self.state.requests), hits_before)

    def test_all_api_methods_and_queries_are_forwarded_with_origin_host_cookie_csrf(self):
        status, _headers, body = rc.http_request(
            self.site.site_origin, "GET", "/api/sync?uid=formal-pilot-admin&after=0", {"Cookie": "mytv_session=testtoken"}
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["queryPresent"])
        request = self.state.requests[-1]
        self.assertEqual(request["path"], "/api/sync?uid=formal-pilot-admin&after=0")
        self.assertEqual(request["headers"].get("x-pilot-origin"), self.site.site_origin)
        self.assertEqual(request["headers"].get("cookie"), "mytv_session=testtoken")
        self.assertEqual(request["headers"].get("host"), self.site.site_host)

        status, _headers, body = rc.http_request(
            self.site.site_origin, "POST", "/api/v2/playback/plans", self._api_headers(), b"{}"
        )
        self.assertEqual(status, 200)
        self.assertIn(b'"lease"', body)
        request = self.state.requests[-1]
        self.assertEqual(request["headers"].get("x-pilot-origin"), self.site.site_origin)
        self.assertEqual(request["headers"].get("origin"), self.site.site_origin)
        self.assertEqual(request["headers"].get("cookie"), "mytv_session=testtoken")
        self.assertEqual(request["headers"].get("x-csrf-token"), "csrf-test-token")
        self.assertEqual(self.site.plan_lease_ref(), {"id": "lease-test", "generation": 1})

    def test_config_auth_plan_stop_capture_is_sanitized_and_matches_lease(self):
        rc.http_request(self.site.site_origin, "GET", "/api/me", {"Cookie": "mytv_session=testtoken"})
        rc.http_request(self.site.site_origin, "GET", "/api/admin/pilot-config", {"Cookie": "mytv_session=testtoken"})
        status, _headers, plan_body = rc.http_request(
            self.site.site_origin, "POST", "/api/v2/playback/plans", self._api_headers(), b"{}"
        )
        self.assertEqual(status, 200)
        self.assertIn(ENTRY_URL.encode("utf-8"), plan_body)
        self.assertNotIn("lease-test".encode("utf-8"), json.dumps(self.site.snapshot()).encode("utf-8"))
        status, _headers, _body = rc.http_request(
            self.site.site_origin,
            "POST",
            "/api/v2/playback/leases/stop",
            self._api_headers(),
            json.dumps({"version": 2, "lease": {"id": "lease-test", "generation": 1}}).encode("utf-8"),
        )
        self.assertEqual(status, 200)
        snapshot = self.site.snapshot()
        self.assertEqual(snapshot["config"], {
            "adminMatrix": True,
            "hasLive": True,
            "itemMatches": True,
            "mediaOriginMatches": True,
            "urlSha256Matches": True,
        })
        self.assertEqual(snapshot["auth"], {
            "hasUser": True,
            "role": "admin",
            "csrfPresent": True,
            "csrfMatches": True,
        })
        self.assertTrue(self.site.plan_stop_match())
        text = json.dumps(snapshot, ensure_ascii=True)
        self.assertNotIn("mytv_session=testtoken", text)
        self.assertNotIn("csrf-test-token", text)
        self.assertNotIn(ENTRY_URL, text)
        self.assertNotIn(MEDIA_ORIGIN, text)

    def test_cross_origin_and_csrf_errors_are_forwarded_and_leak_free(self):
        status, _headers, body = rc.http_request(
            self.site.site_origin, "POST", "/api/v2/playback/plans", self._api_headers(Origin=TRAP_ORIGIN), b"{}"
        )
        self.assertEqual(status, 403)
        summary = rc.negative_response(body, (ENTRY_URL, MEDIA_ORIGIN, "mytv_session=testtoken", "csrf-test-token"))
        self.assertEqual(summary["error_code"], "csrf_invalid")
        self.assertTrue(summary["leak_free"])
        request = self.state.requests[-1]
        self.assertEqual(request["headers"].get("origin"), TRAP_ORIGIN)
        self.assertEqual(request["headers"].get("x-pilot-origin"), self.site.site_origin)
        deadline = time.monotonic() + 1.0
        event = {}
        while time.monotonic() < deadline:
            event = self.site.snapshot()["events"][-1]
            if event.get("route") == "api_plans" and event.get("status") == 403:
                break
            time.sleep(0.01)
        self.assertTrue(event["forwarded"])
        self.assertFalse(event["origin_ok"])

        status, _headers, body = rc.http_request(
            self.site.site_origin, "GET", "/api/fail-echo", {"Cookie": "mytv_session=testtoken"}
        )
        self.assertEqual(status, 403)
        deadline = time.monotonic() + 1.0
        event = {}
        while time.monotonic() < deadline:
            event = self.site.snapshot()["events"][-1]
            if event.get("route") == "api_other" and event.get("status") == 403:
                break
            time.sleep(0.01)
        self.assertFalse(event["leak_free"])

    def test_backend_set_cookie_is_forwarded_unchanged(self):
        status, headers, _body = rc.http_request(self.site.site_origin, "GET", "/api/cookie-probe")
        self.assertEqual(status, 200)
        self.assertEqual(
            headers.get("set-cookie"),
            "mytv_session=rotated; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
        )

    def test_formal_cookie_install_and_scope_match_worker_loopback_behavior(self):
        reported: list[dict] = []
        stored: list[dict] = []

        class FakeContext:
            def add_cookies(self, cookies):
                reported.extend(cookies)
                stored[:] = cookies

            def cookies(self, url=None):
                if url is None:
                    return list(stored)
                parsed = urllib.parse.urlsplit(url)
                if parsed.hostname != "127.0.0.1":
                    return []
                path = parsed.path or "/"
                return [cookie for cookie in stored if path.startswith(cookie["path"])]

        context = FakeContext()
        fc.install_formal_cookie(context, self.site.site_origin, "mytv_session=synthetic-token")
        self.assertEqual(len(reported), 1)
        self.assertEqual(reported[0]["path"], "/")
        self.assertFalse(reported[0]["secure"])
        self.assertTrue(reported[0]["httpOnly"])
        self.assertEqual(reported[0]["sameSite"], "Lax")
        scope = fc.formal_cookie_scope(context, self.site.site_origin, MEDIA_ORIGIN, "mytv_session")
        self.assertTrue(scope["installed_once"])
        self.assertTrue(scope["path_is_root"])
        self.assertTrue(scope["httpOnly"])
        self.assertEqual(scope["sameSite"], "Lax")
        self.assertTrue(scope["sent_to_site_root"])
        self.assertTrue(scope["sent_to_site_api"])
        self.assertTrue(scope["sent_to_site_static"])
        self.assertFalse(scope["sent_to_media"])

    def test_api_oversize_body_is_rejected_without_forwarding(self):
        hits_before = len(self.state.requests)
        parsed = urllib.parse.urlsplit(self.site.site_origin)
        conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=5)
        try:
            conn.putrequest("POST", "/api/v2/playback/plans", skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", self.site.site_host)
            conn.putheader("Origin", self.site.site_origin)
            conn.putheader("Cookie", "mytv_session=testtoken")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(fc.MAX_API_BODY + 1))
            conn.endheaders()
            response = conn.getresponse()
            body = response.read()
        finally:
            conn.close()
        self.assertEqual(response.status, 413)
        self.assertIn(b"payload_too_large", body)
        self.assertEqual(len(self.state.requests), hits_before)


class RunFlowTests(unittest.TestCase):
    def test_formal_chain_source_pins_protocol_and_ui_contract(self):
        source = (Path(__file__).resolve().parent / "formal_chain.py").read_text(encoding="utf-8")
        self.assertIn("scripts/direct-pilot/formal_server.mjs", source)
        self.assertIn("#direct-pilot-consent", source)
        self.assertIn("#direct-pilot-start", source)
        self.assertIn("#direct-pilot-stop", source)
        self.assertIn('service_workers="block"', source)
        self.assertIn("x-pilot-origin", source)
        self.assertIn("build_formal_csp", source)
        self.assertIn("rc.evaluate_playback", source)
        self.assertIn("rc.evaluate_quiet", source)
        self.assertIn("__pilot_counts", source)
        self.assertNotIn("MockPilotApi", source)
        self.assertNotIn("direct-pilot/server.mjs", source)
        self.assertNotIn("page.add_init_script", source)
        self.assertNotIn("_rewrite_cookie_path", source)
        self.assertIn("csp = build_formal_csp((build_root / \"_headers\").read_text", source)
        self.assertIn("artifact_fingerprint(repo_root, repo_root / \"dist\" / \"pages-pilot\")", source)
        self.assertIn("install_formal_cookie(context, site.site_origin, node.cookie)", source)
        self.assertIn("formal_cookie_scope(context, site.site_origin, sample.media_origin, cookie_name)", source)
        self.assertIn("media_forbidden_header_attempts", source)
        self.assertIn("FORBIDDEN_MEDIA_HEADERS", source)
        self.assertIn('"x-csrf-token"', source)
        self.assertIn('"referer"', source)
        self.assertIn("page.wait_for_timeout(550)", source)
        self.assertIn("page.wait_for_timeout(400)", source)
        self.assertIn("page.wait_for_timeout(50)", source)
        quiet = source.index("page.wait_for_timeout(550)")
        freeze = source.index("media_ledger.freeze()", quiet)
        self.assertLess(quiet, freeze)

    def test_run_with_missing_node_returns_five_env_results_in_order(self):
        with patch.object(fc.shutil, "which", return_value=None):
            report = fc.run(fc.REPO_ROOT)
        self.assertEqual(report["summary"]["total"], 5)
        self.assertEqual(report["summary"]["passed"], 0)
        self.assertEqual(report["summary"]["status_counts"], {"environment_unavailable": 5})
        self.assertEqual([item["key"] for item in report["results"]], list(fc.ALLOWED_KEYS))
        self.assertTrue(all(item["reason"] == "node_missing" for item in report["results"]))
        self.assertTrue(fc.formal_report_sanitized(report, ()))

    def test_run_with_missing_formal_server_returns_environment_unavailable(self):
        with patch.object(fc.shutil, "which", return_value="/usr/bin/node"), patch.object(
            fc, "FORMAL_SERVER_REL", Path("scripts/direct-pilot/missing-formal-server.mjs")
        ):
            report = fc.run(fc.REPO_ROOT)
        self.assertEqual(report["summary"]["status_counts"], {"environment_unavailable": 5})
        self.assertTrue(all(item["reason"] == "formal_server_missing" for item in report["results"]))

    def test_run_with_invalid_build_fails_closed(self):
        with patch.object(fc.shutil, "which", return_value="/usr/bin/node"), patch.object(
            fc, "FORMAL_SERVER_REL", Path("AGENTS.md")
        ), patch.object(fc, "artifact_fingerprint", side_effect=RuntimeError("bad")):
            report = fc.run(fc.REPO_ROOT)
        self.assertEqual(report["summary"]["status_counts"], {"environment_unavailable": 5})
        self.assertTrue(all(item["reason"] == "formal_build_invalid" for item in report["results"]))

    def test_run_item_sample_failure_does_not_launch_node(self):
        failure = rc._sample_failure(("cgtn", "CGTN"), "policy_blocked", "preregistration_unavailable")
        with patch.object(fc.rc, "resolve_sample", return_value=(None, failure)), patch.object(
            fc, "FormalNodeBackend"
        ) as node_cls:
            result = fc.run_item(None, fc.REPO_ROOT, ("cgtn", "CGTN"), {})
        self.assertEqual(result, failure)
        node_cls.assert_not_called()

    def _fake_fingerprint(self):
        return {
            "sha256": hashlib.sha256(b"artifact-fingerprint").hexdigest(),
            "formalServer": {"scripts/direct-pilot/formal_server.mjs": "1" * 64},
            "migrations": {"migrations/0001_init.sql": "2" * 64},
            "buildAssets": {"index.html": "3" * 64, "_worker.js": "4" * 64},
            "counts": {"formalServer": 1, "migrations": 1, "buildAssets": 2},
        }

    def test_run_serializes_five_results_and_reports_artifact_fingerprint(self):
        fingerprint = self._fake_fingerprint()
        fake_results = []
        for key, channel in rc.registered_items():
            fake_results.append({
                "key": key, "itemId": key, "channel": channel, "status": "ok",
                "reason": "formal_chain_playback_sustained", "passed": True, "checks": {"sample_eligible": True},
            })
        calls = []
        def fake_run_item(sync_factory, repo_root, item, targets, dist_root):
            calls.append(item)
            return fake_results[len(calls) - 1]
        fake_playwright = types.ModuleType("playwright")
        fake_sync_api = types.ModuleType("playwright.sync_api")
        fake_sync_api.sync_playwright = lambda: None
        with patch.object(fc, "_environment_failure", return_value=(None, fingerprint)), patch.object(
            fc, "artifact_fingerprint", return_value=fingerprint
        ), patch.object(fc.real_live, "_resolve_targets", return_value={}), patch.object(
            fc, "run_item", side_effect=fake_run_item
        ), patch.dict(sys.modules, {"playwright": fake_playwright, "playwright.sync_api": fake_sync_api}):
            report = fc.run(fc.REPO_ROOT)
        self.assertEqual(report["summary"]["total"], 5)
        self.assertEqual(report["summary"]["passed"], 5)
        self.assertTrue(report["summary"]["artifactUnchangedDuringRun"])
        self.assertEqual(report["scope"]["artifactFingerprint"], fingerprint["sha256"])
        self.assertEqual(report["scope"]["artifactFiles"]["formalServer"], fingerprint["formalServer"])
        self.assertEqual(report["scope"]["artifactFiles"]["migrations"], fingerprint["migrations"])
        self.assertEqual(report["scope"]["artifactFiles"]["buildAssets"], fingerprint["buildAssets"])
        self.assertEqual(report["scope"]["artifactCounts"], fingerprint["counts"])
        self.assertTrue(report["scope"]["syntheticSession"])
        self.assertFalse(report["scope"]["onlineLogin"])
        self.assertTrue(report["scope"]["serial"])
        self.assertEqual(report["scope"]["concurrency"], 1)
        self.assertEqual([item[0] for item in calls], list(fc.ALLOWED_KEYS))
        self.assertTrue(fc.formal_report_sanitized(report, (), fc.fingerprint_digest_set(fingerprint)))

    def test_run_rejects_artifact_change_between_items(self):
        fingerprint = self._fake_fingerprint()
        changed = dict(fingerprint)
        changed["sha256"] = "9" * 64
        calls = []
        def fake_run_item(sync_factory, repo_root, item, targets, dist_root):
            calls.append(item)
            return {"key": item[0], "itemId": item[0], "channel": item[1], "status": "ok", "passed": True, "checks": {}}
        fake_playwright = types.ModuleType("playwright")
        fake_sync_api = types.ModuleType("playwright.sync_api")
        fake_sync_api.sync_playwright = lambda: None
        with patch.object(fc, "_environment_failure", return_value=(None, fingerprint)), patch.object(
            fc, "artifact_fingerprint", return_value=changed
        ), patch.object(fc.real_live, "_resolve_targets", return_value={}), patch.object(
            fc, "run_item", side_effect=fake_run_item
        ), patch.dict(sys.modules, {"playwright": fake_playwright, "playwright.sync_api": fake_sync_api}):
            report = fc.run(fc.REPO_ROOT)
        self.assertFalse(report["summary"]["artifactUnchangedDuringRun"])
        self.assertEqual(len(calls), 0)
        self.assertTrue(any(item.get("reason") == "artifact_changed_during_run" for item in report["results"]))

    def test_main_list_contains_only_registered_metadata(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = fc.main(["--list"])
        self.assertEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["itemIds"], list(fc.ALLOWED_KEYS))
        self.assertEqual(payload["seconds"], 8.0)
        self.assertEqual(payload["backend"], "formal_server.mjs")
        self.assertNotIn("cookie", out.getvalue())
        self.assertNotIn("csrf", out.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
