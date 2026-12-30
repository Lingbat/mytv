#!/usr/bin/env python3
"""Offline determination tests for real_browser.py (no network, no Chrome)."""

from __future__ import annotations

import ipaddress
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

# Works both as ``python3 scripts/direct-pilot/real_browser_test.py`` and
# ``python3 -m unittest scripts/direct-pilot/real_browser_test.py`` from repo root.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import real_browser as rb


def snapshot(**overrides):
    value = {
        "first_frame": False,
        "first_audio": False,
        "playing": False,
        "effective_window_s": 0.0,
        "steady_delta_s": 0.0,
        "progress_increments": 0,
        "discontinuities": 0,
        "fatal_error": False,
        "media_error_code": None,
        "hls_supported": True,
        "hls_fatal": None,
        "policy_events": {},
        "csp_violations": 0,
    }
    value.update(overrides)
    return value


def ledger(**overrides):
    value = {
        "total": 1,
        "sent": 1,
        "blocked": 0,
        "by_type": {},
        "preflight": 0,
        "responses": {"2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, "other": 0},
        "statuses": {},
        "failed": 0,
        "failure_codes": {},
        "cors_rejected": 0,
        "policy_blocks": {},
        "local_assets": 0,
        "remote_ip_verified": 0,
    }
    value.update(overrides)
    return value


class TargetValidationTests(unittest.TestCase):
    def test_https_and_signed_url_policy(self):
        ok, error = rb._parse_target("https://media.example/live.m3u8")
        self.assertIsNone(error)
        self.assertEqual(ok["origin"], "https://media.example")
        self.assertEqual(rb._parse_target("http://media.example/live.m3u8")[1], "https_required")
        self.assertEqual(rb._parse_target("https://u:p@media.example/live.m3u8")[1], "url_credentials_forbidden")
        self.assertEqual(rb._parse_target("https://media.example/live.m3u8?token=secret")[1], "signed_url_forbidden")
        self.assertEqual(rb._parse_target("https://media.example/live.m3u8?foo=1")[1], "signed_url_forbidden")
        self.assertEqual(rb._parse_target("https://media.example/live.m3u8?token")[1], "signed_url_forbidden")
        self.assertEqual(rb._parse_target("https://media.example/live.m3u8?")[1], "signed_url_forbidden")
        self.assertEqual(
            rb._parse_target("https://media.example/live.m3u8?%74oken=secret")[1],
            "signed_url_forbidden",
        )
        self.assertEqual(
            rb._parse_target("https://media.example/live.m3u8?token%3Dsecret")[1],
            "signed_url_forbidden",
        )
        self.assertEqual(
            rb._parse_target("https://media.example/live.m3u8%3Ftoken=secret")[1],
            "signed_url_forbidden",
        )
        self.assertEqual(
            rb._parse_target("https://media.example/live.m3u8%253Ftoken=secret")[1],
            "signed_url_forbidden",
        )
        self.assertEqual(rb._parse_target("https://localhost/live.m3u8")[1], "private_network_target")
        self.assertEqual(rb._parse_target("https://media.example./live.m3u8")[1], "invalid_url")

    def test_virtual_private_non_global_and_unknown_dns_fail_closed(self):
        with patch("real_browser.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("198.18.0.2", 443))]):
            self.assertEqual(rb._resolve_and_check("media.example", 443), ("virtual", "dns_virtual_ip", None))
        with patch("real_browser.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("10.0.0.5", 443))]):
            self.assertEqual(rb._resolve_and_check("media.example", 443), ("private", "dns_private_ip_blocked", None))
        with patch("real_browser.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("100.64.0.1", 443))]):
            self.assertEqual(rb._resolve_and_check("media.example", 443), ("non_global", "dns_non_global_ip", None))
        with patch("real_browser.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("not-an-ip", 443))]):
            self.assertEqual(rb._resolve_and_check("media.example", 443), ("unknown", "dns_unknown_address", None))
        mixed = [(2, 1, 6, "", ("93.184.216.34", 443)), (2, 1, 6, "", ("10.0.0.5", 443))]
        with patch("real_browser.socket.getaddrinfo", return_value=mixed):
            self.assertEqual(rb._resolve_and_check("media.example", 443), ("private", "dns_private_ip_blocked", None))
        with patch("real_browser.socket.getaddrinfo", side_effect=OSError("dns down")):
            self.assertEqual(rb._resolve_and_check("media.example", 443), (None, "dns_unavailable", None))
        with patch("real_browser.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]):
            self.assertEqual(rb._resolve_and_check("media.example", 443), ("public", None, "93.184.216.34"))
        second_public = str(ipaddress.ip_address("93.184.216.34") + 1)
        both = [(2, 1, 6, "", (second_public, 443)), (2, 1, 6, "", ("93.184.216.34", 443))]
        with patch("real_browser.socket.getaddrinfo", return_value=both):
            self.assertEqual(rb._resolve_and_check("media.example", 443), ("public", None, "93.184.216.34"))

    def test_host_resolver_rules_pin_public_ip_and_close_other_hosts(self):
        rules = rb._host_resolver_rules("media.example", "93.184.216.34")
        self.assertEqual(rules, "EXCLUDE 127.0.0.1, MAP media.example 93.184.216.34, MAP * ~NOTFOUND")

    def test_probe_query_rejected_before_dns_or_chrome(self):
        for bad in (
            "https://media.example/live.m3u8?token=secret",
            "https://media.example/live.m3u8?foo=1",
            "https://media.example/live.m3u8?%74oken=secret",
            "https://media.example/live.m3u8?token%3Dsecret",
            "https://media.example/live.m3u8%3Ftoken=secret",
        ):
            with patch("real_browser._resolve_and_check") as resolve, patch("real_browser._run_probe") as run:
                result = rb.probe(bad, "hls", 8)
                self.assertEqual((result["status"], result["reason"]), ("policy_blocked", "signed_url_forbidden"))
                resolve.assert_not_called()
                run.assert_not_called()

    def test_probe_literal_private_and_duration_boundary(self):
        result = rb.probe("https://127.0.0.1/live.m3u8", "hls", 1)
        self.assertEqual((result["status"], result["reason"]), ("policy_blocked", "dns_private_ip_blocked"))
        with patch(
            "real_browser._resolve_and_check",
            return_value=("public", None, "93.184.216.34"),
        ) as resolve, patch(
            "real_browser._run_probe",
            side_effect=lambda url, kind, secs, origin, pinned: rb._base_result(kind, secs, "ok", "mocked"),
        ) as run:
            result = rb.probe("https://media.example/live.m3u8", "hls", 30)
            self.assertEqual(result["duration_s"], 30.0)
            self.assertEqual(run.call_args.args[2], 30.0)
            self.assertEqual(run.call_args.args[4], "93.184.216.34")
            self.assertEqual(resolve.call_count, 1)
            too_long = rb.probe("https://media.example/live.m3u8", "hls", 30.01)
            self.assertEqual((too_long["status"], too_long["reason"]), ("invalid_input", "invalid_duration"))
            self.assertEqual(run.call_count, 1)
        with patch(
            "real_browser._resolve_and_check",
            return_value=("private", "dns_private_ip_blocked", None),
        ), patch("real_browser._run_probe") as run:
            blocked = rb.probe("https://media.example/live.m3u8", "hls", 8)
            self.assertEqual((blocked["status"], blocked["reason"]), ("policy_blocked", "dns_private_ip_blocked"))
            run.assert_not_called()


class FakeCDP:
    def __init__(self):
        self.sent = []
        self.handlers = {}

    def send(self, method, params=None):
        self.sent.append((method, params or {}))

    def on(self, event, handler):
        self.handlers[event] = handler


class FakePage:
    def __init__(self):
        self.cdp = FakeCDP()

    def goto(self, *_args, **_kwargs):
        return None

    def evaluate(self, script, _arg=None):
        if script.startswith("(cfg)"):
            return None
        return snapshot()

    def wait_for_timeout(self, _milliseconds):
        return None


class FakeBrowser:
    def __init__(self, launch_args):
        self.launch_args = launch_args
        self.context_kwargs = None

    def new_context(self, **kwargs):
        self.context_kwargs = kwargs
        context = types.SimpleNamespace()
        page = FakePage()
        context.new_page = lambda: page
        context.new_cdp_session = lambda _page: page.cdp
        context.close = lambda: None
        return context

    def close(self):
        return None


class FakeChromium:
    def __init__(self, captured):
        self.captured = captured

    def launch(self, **kwargs):
        self.captured["launch"] = kwargs
        return FakeBrowser(kwargs)


class FakeSyncPlaywright:
    def __init__(self, captured):
        self.chromium = FakeChromium(captured)

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False


class FakeHarness:
    def __init__(self, *_args, **_kwargs):
        self.origin = "http://127.0.0.1:12345"
        self.started = False

    def start(self):
        self.started = True

    def stop(self):
        return None


class LaunchHardeningTests(unittest.TestCase):
    def test_run_probe_pins_chrome_without_disabling_certificate_checks(self):
        captured = {}
        fake_sync_api = types.ModuleType("playwright.sync_api")
        fake_sync_api.sync_playwright = lambda: FakeSyncPlaywright(captured)
        fake_playwright = types.ModuleType("playwright")
        fake_playwright.sync_api = fake_sync_api
        with patch.dict(
            sys.modules,
            {"playwright": fake_playwright, "playwright.sync_api": fake_sync_api},
        ), patch.object(rb, "_LocalHarness", FakeHarness), patch.object(
            rb, "_chrome_executable", return_value=None
        ):
            result = rb._run_probe(
                "https://media.example/live.m3u8",
                "hls",
                1.0,
                "https://media.example",
                "93.184.216.34",
            )
        self.assertEqual(result["status"], "not_playable")
        args = captured["launch"]["args"]
        self.assertIn(
            "--host-resolver-rules=EXCLUDE 127.0.0.1, MAP media.example 93.184.216.34, MAP * ~NOTFOUND",
            args,
        )
        self.assertIn("--no-proxy-server", args)
        self.assertIn("--dns-prefetch-disable", args)
        self.assertFalse(any("ignore-certificate-errors" in arg for arg in args))
        self.assertFalse(captured["launch"].get("ignore_https_errors", False))

    def test_run_probe_rejects_non_public_pinned_ip_before_launch(self):
        with patch.object(rb, "_LocalHarness") as harness:
            result = rb._run_probe(
                "https://media.example/live.m3u8",
                "hls",
                1.0,
                "https://media.example",
                "10.0.0.5",
            )
        self.assertEqual((result["status"], result["reason"]), ("policy_blocked", "dns_non_public_pinned_ip"))
        harness.assert_not_called()


class SustainedDeterminationTests(unittest.TestCase):
    def test_sixty_percent_of_whole_observation_boundary_and_no_zero_fallback(self):
        at_boundary = snapshot(
            first_frame=True,
            effective_window_s=4.8,
            steady_delta_s=4.8,
            progress_increments=10,
        )
        self.assertTrue(rb._sustained_progress(at_boundary, 8.0))
        self.assertEqual(rb._decide_status(at_boundary, ledger(), 8.0, 8.0), ("ok", "playback_sustained"))

        below = snapshot(
            first_frame=True,
            effective_window_s=4.79,
            steady_delta_s=4.79,
            progress_increments=10,
        )
        self.assertFalse(rb._sustained_progress(below, 8.0))
        self.assertEqual(
            rb._decide_status(below, ledger(), 8.0, 8.0),
            ("partial", "insufficient_observation_window"),
        )

        full_window_but_low_delta = snapshot(
            first_frame=True,
            effective_window_s=8.0,
            steady_delta_s=4.79,
            progress_increments=10,
        )
        self.assertFalse(rb._sustained_progress(full_window_but_low_delta, 8.0))
        self.assertEqual(
            rb._decide_status(full_window_but_low_delta, ledger(), 8.0, 8.0),
            ("partial", "no_sustained_progress"),
        )

        zero_steady = snapshot(
            first_frame=True,
            effective_window_s=8.0,
            steady_delta_s=0.0,
            progress_delta_s=8.0,
            progress_increments=20,
        )
        self.assertFalse(rb._sustained_progress(zero_steady, 8.0))
        self.assertEqual(rb._decide_status(zero_steady, ledger(), 8.0, 8.0), ("partial", "no_sustained_progress"))

    def test_thirty_second_last_second_playback_is_rejected(self):
        last_second = snapshot(
            first_frame=True,
            effective_window_s=1.0,
            steady_delta_s=1.0,
            progress_increments=10,
        )
        self.assertFalse(rb._sustained_progress(last_second, 30.0))
        self.assertEqual(
            rb._decide_status(last_second, ledger(), 30.0, 30.0),
            ("partial", "insufficient_observation_window"),
        )

        late_start = snapshot(
            first_frame=True,
            effective_window_s=17.99,
            steady_delta_s=17.99,
            progress_increments=100,
        )
        self.assertFalse(rb._sustained_progress(late_start, 30.0))
        self.assertEqual(
            rb._decide_status(late_start, ledger(), 30.0, 30.0),
            ("partial", "insufficient_observation_window"),
        )

        good_window_stalled = snapshot(
            first_frame=True,
            effective_window_s=29.0,
            steady_delta_s=1.0,
            progress_increments=10,
        )
        self.assertFalse(rb._sustained_progress(good_window_stalled, 30.0))
        self.assertEqual(
            rb._decide_status(good_window_stalled, ledger(), 30.0, 30.0),
            ("partial", "no_sustained_progress"),
        )

        boundary = snapshot(
            first_frame=True,
            effective_window_s=18.0,
            steady_delta_s=18.0,
            progress_increments=100,
        )
        self.assertTrue(rb._sustained_progress(boundary, 30.0))
        self.assertEqual(rb._decide_status(boundary, ledger(), 30.0, 30.0), ("ok", "playback_sustained"))

    def test_sent_requests_must_be_positive_for_ok(self):
        good = snapshot(
            first_frame=True,
            effective_window_s=8.0,
            steady_delta_s=8.0,
            progress_increments=20,
        )
        self.assertEqual(
            rb._decide_status(good, ledger(total=0, sent=0), 8.0, 8.0),
            ("partial", "no_sent_requests"),
        )
        self.assertEqual(
            rb._decide_status(good, ledger(total=5, sent=0), 8.0, 8.0),
            ("partial", "no_sent_requests"),
        )
        self.assertEqual(rb._decide_status(good, ledger(total=1, sent=1), 8.0, 8.0), ("ok", "playback_sustained"))

    def test_fatal_error_and_late_first_frame_are_partial_or_failed(self):
        fatal = snapshot(
            first_frame=True,
            effective_window_s=8.0,
            steady_delta_s=7.0,
            progress_increments=20,
            fatal_error=True,
            hls_fatal="bufferAppendError",
        )
        self.assertFalse(rb._sustained_progress(fatal, 8.0))
        self.assertEqual(rb._decide_status(fatal, ledger(), 8.0, 8.0), ("not_playable", "decode_or_unsupported_media"))

        hls_fatal_only = snapshot(
            first_frame=True,
            effective_window_s=8.0,
            steady_delta_s=7.0,
            progress_increments=20,
            fatal_error=False,
            hls_fatal="bufferAppendError",
        )
        self.assertFalse(rb._sustained_progress(hls_fatal_only, 8.0))
        self.assertEqual(
            rb._decide_status(hls_fatal_only, ledger(), 8.0, 8.0),
            ("not_playable", "decode_or_unsupported_media"),
        )

        late = snapshot(
            first_frame=True,
            effective_window_s=0.6,
            steady_delta_s=0.6,
            progress_increments=6,
        )
        self.assertFalse(rb._sustained_progress(late, 8.0))
        self.assertEqual(
            rb._decide_status(late, ledger(), 8.0, 8.0),
            ("partial", "insufficient_observation_window"),
        )

    def test_seek_jumps_and_video_audio_proxy_rules(self):
        seek = snapshot(
            first_frame=True,
            effective_window_s=8.0,
            steady_delta_s=0.2,
            progress_increments=2,
            discontinuities=3,
        )
        self.assertEqual(rb._decide_status(seek, ledger(), 8.0, 8.0), ("partial", "no_sustained_progress"))

        hls_audio = snapshot(
            first_audio=True,
            effective_window_s=8.0,
            steady_delta_s=5.0,
            progress_increments=20,
        )
        self.assertEqual(rb._decide_status(hls_audio, ledger(), 8.0, 8.0), ("ok", "playback_sustained"))

        video_without_frame = snapshot(playing=True, effective_window_s=8.0)
        self.assertEqual(
            rb._decide_status(video_without_frame, ledger(), 8.0, 8.0),
            ("partial", "playing_without_first_frame"),
        )


class CDPRequestPolicyTests(unittest.TestCase):
    def classify(self, url, *, method="GET", headers=None, redirected=False):
        return rb._classify_cdp_request(
            url,
            method,
            headers or {},
            target_origin="https://media.example",
            local_origin="http://127.0.0.1:12345",
            redirected=redirected,
        )

    def test_media_query_forms_are_rejected(self):
        self.assertEqual(self.classify("https://media.example/live.m3u8"), ("media", None))
        for url, reason in (
            ("https://media.example/variant.m3u8?foo=1", "signed_url_forbidden"),
            ("https://media.example/seg.ts?token", "signed_url_forbidden"),
            ("https://media.example/seg.ts?%74oken=secret", "signed_url_forbidden"),
            ("https://media.example/seg.ts?token%3Dsecret", "signed_url_forbidden"),
            ("https://media.example/seg%3Ftoken=secret.ts", "signed_url_forbidden"),
            ("https://media.example/seg%253Ftoken=secret.ts", "signed_url_forbidden"),
        ):
            self.assertEqual(self.classify(url), ("media", reason))

    def test_local_harness_and_external_policy_boundaries(self):
        self.assertEqual(self.classify("http://127.0.0.1:12345/probe.js"), ("local_asset", None))
        self.assertEqual(
            self.classify("http://127.0.0.1:12345/probe.js?x=1"),
            ("local_blocked", "signed_url_forbidden"),
        )
        self.assertEqual(
            self.classify("http://127.0.0.1:12345/proxy/seg.ts"),
            ("local_blocked", "local_proxy_blocked"),
        )
        self.assertEqual(
            self.classify("https://media.example/live.m3u8", redirected=True),
            ("media", "redirect_blocked"),
        )
        self.assertEqual(
            self.classify("https://media.example/live.m3u8", headers={"Authorization": "Bearer x"}),
            ("media", "credentials_forbidden"),
        )
        self.assertEqual(
            self.classify("https://user:pass@media.example/live.m3u8"),
            ("media", "credentials_forbidden"),
        )
        self.assertEqual(
            self.classify("https://other.example/live.m3u8"),
            ("media", "unapproved_origin"),
        )
        self.assertEqual(
            self.classify("https://media.example/live.m3u8", method="POST"),
            ("media", "method_blocked"),
        )


class StatusClassificationTests(unittest.TestCase):
    def test_policy_and_network_failures_are_distinct(self):
        redirect = ledger(policy_blocks={"redirect_blocked": 1})
        self.assertEqual(rb._decide_status(snapshot(), redirect, 8.0, 8.0), ("policy_blocked", "redirect_blocked"))

        query_block = ledger(policy_blocks={"signed_url_forbidden": 1})
        self.assertEqual(
            rb._decide_status(snapshot(), query_block, 8.0, 8.0),
            ("policy_blocked", "signed_url_forbidden"),
        )

        pin_mismatch = ledger(policy_blocks={"pinned_ip_mismatch": 1})
        self.assertEqual(
            rb._decide_status(snapshot(), pin_mismatch, 8.0, 8.0),
            ("policy_blocked", "pinned_ip_mismatch"),
        )

        page_origin = snapshot(policy_events={"loader_origin_blocked": 1})
        self.assertEqual(rb._decide_status(page_origin, ledger(), 8.0, 8.0), ("policy_blocked", "unapproved_origin"))

        page_query = snapshot(policy_events={"signed_url_forbidden": 1})
        self.assertEqual(
            rb._decide_status(page_query, ledger(), 8.0, 8.0),
            ("policy_blocked", "signed_url_forbidden"),
        )

        cors = ledger(cors_rejected=1)
        self.assertEqual(rb._decide_status(snapshot(), cors, 8.0, 8.0), ("not_playable", "cors_unavailable"))

        tls = ledger(failure_codes={"ERR_CERT_AUTHORITY_INVALID": 1})
        self.assertEqual(rb._decide_status(snapshot(), tls, 8.0, 8.0), ("not_playable", "tls_invalid"))

        auth = ledger(statuses={"403": 1}, responses={"2xx": 0, "3xx": 0, "4xx": 1, "5xx": 0, "other": 0})
        self.assertEqual(rb._decide_status(snapshot(), auth, 8.0, 8.0), ("not_playable", "origin_auth_failed"))

        no_response = ledger(total=1, failed=1, failure_codes={"ERR_CONNECTION_REFUSED": 1})
        self.assertEqual(
            rb._decide_status(snapshot(), no_response, 8.0, 8.0),
            ("network_untested", "timeout_no_response"),
        )

    def test_uniform_result_fields_and_origin_type(self):
        result = rb._base_result("hls", 8.0, "network_untested", "dns_unavailable")
        for key in (
            "status",
            "reason",
            "duration_s",
            "progress_delta_s",
            "effective_window_s",
            "progress_ratio",
            "first_frame",
            "first_audio",
            "playing",
            "requests",
            "page_origin_type",
        ):
            self.assertIn(key, result)
        self.assertEqual(result["page_origin_type"], "none")
        self.assertEqual(result["min_effective_window_s"], 4.8)
        for key in (
            "dns_pinned",
            "signed_url_forbidden_blocks",
            "pinned_ip_verified",
            "pinned_ip_mismatch",
        ):
            self.assertIn(key, result["policy"])
        thirty = rb._base_result("hls", 30.0, "network_untested", "dns_unavailable")
        self.assertEqual(thirty["min_effective_window_s"], 18.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
