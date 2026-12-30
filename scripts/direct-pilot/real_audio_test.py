#!/usr/bin/env python3
"""Offline tests for the isolated real radio/music validation harness."""

from __future__ import annotations

import ast
import json
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import real_audio as ra  # noqa: E402


def _probe_result(
    kind: str,
    *,
    status: str = "ok",
    reason: str = "playback_sustained",
    first_audio: bool = True,
    first_audio_ms: int | None = 2000,
    first_signal_kind: str | None = None,
    playing: bool = True,
    sustained: bool = True,
    progress: float = 26.5,
    elapsed: float = 30.5,
    duration: float = 30.0,
    effective_window: float | None = None,
    progress_ratio: float | None = None,
    increments: int = 40,
    discontinuities: int = 0,
    local_proxy: int = 0,
    fatal_error: bool = False,
    sent: int = 4,
) -> dict[str, object]:
    if effective_window is None:
        effective_window = max(0.0, duration - ((first_audio_ms or 0) / 1000.0))
    if progress_ratio is None:
        progress_ratio = round(progress / effective_window, 3) if effective_window > 0 else 0.0
    if first_signal_kind is None:
        if kind == "hls" and first_audio:
            first_signal_kind = "hls_audio_proxy"
        elif first_audio:
            first_signal_kind = "audio_progress"
    return {
        "status": status,
        "reason": reason,
        "kind": kind,
        "page_origin_type": "loopback_ephemeral_http",
        "duration_s": duration,
        "elapsed_s": elapsed,
        "first_frame": False,
        "first_frame_ms": None,
        "first_audio": first_audio,
        "first_audio_ms": first_audio_ms,
        "first_signal_kind": first_signal_kind,
        "playing": playing,
        "sustained_progress": sustained,
        "progress_delta_s": progress,
        "effective_window_s": effective_window,
        "min_effective_window_s": min(1.0, max(0.25, duration * 0.25)),
        "progress_ratio": progress_ratio,
        "progress_increments": increments,
        "discontinuities": discontinuities,
        "requests": {
            "total": sent,
            "sent": sent,
            "blocked": 0,
            "preflight": 0,
            "failed": 0,
            "cors_rejected": 0,
            "by_type": {"manifest": 1, "segment": 3},
            "responses": {"2xx": 4, "3xx": 0, "4xx": 0, "5xx": 0, "other": 0},
            "statuses": {"200": 4},
        },
        "policy": {
            "dns": "public",
            "origin_policy": "exact_target_https",
            "exact_origin": True,
            "csp_target_only": True,
            "credentials_forbidden": True,
            "redirects_blocked": 0,
            "private_network_blocked": 0,
            "local_proxy_requests": local_proxy,
            "csp_violations": 0,
            "local_assets": 2,
            "page_policy_blocks": {},
        },
        "media": {
            "ready_state": 4,
            "media_error_code": None,
            "play_rejected": False,
            "hls_supported": True,
            "hls_fatal": None,
            "hls_error_count": 0,
            "hls_has_video": False if kind == "hls" else None,
            "hls_audio_only": kind == "hls",
            "fatal_error": fatal_error,
        },
    }

def _write_catalog_fixture(root: Path, *, override_url: str | None = None) -> None:
    target = root / "src/worker/lib/radio-builtin.ts"
    target.parent.mkdir(parents=True, exist_ok=True)
    objects: list[str] = []
    for index, spec in enumerate(ra.RADIO_SAMPLES):
        protocol = "hls" if spec.kind == "hls" else "progressive"
        url = override_url if override_url is not None and index == 0 else f"https://radio{index + 1}.example.test/stream"
        objects.append(
            "  {\n"
            f'    sourceItemId: "{spec.source_item_id}",\n'
            f'    protocol: "{protocol}",\n'
            f'    url: "{url}",\n'
            "  },"
        )
    target.write_text("const STATIONS = [\n" + "\n".join(objects) + "\n];\n", encoding="utf-8")


class RadioRegistrationTests(unittest.TestCase):
    def test_preregistered_sample_set_is_bounded_and_covers_both_kinds(self) -> None:
        self.assertGreaterEqual(len(ra.RADIO_SAMPLES), 3)
        self.assertLessEqual(len(ra.RADIO_SAMPLES), 5)
        self.assertEqual(len({item.alias for item in ra.RADIO_SAMPLES}), len(ra.RADIO_SAMPLES))
        self.assertEqual(len({item.source_item_id for item in ra.RADIO_SAMPLES}), len(ra.RADIO_SAMPLES))
        self.assertEqual({item.kind for item in ra.RADIO_SAMPLES}, {"hls", "audio"})

    def test_loads_real_server_catalog_without_exposing_addresses(self) -> None:
        resolved = ra.load_radio_samples(REPO_ROOT)
        self.assertEqual(len(resolved), len(ra.RADIO_SAMPLES))
        for item in resolved:
            self.assertEqual(urlsplit_scheme(item.url), "https")
            self.assertTrue(item.url.startswith("https://"))
        public = json.dumps(ra.public_radio_catalog(), ensure_ascii=False)
        self.assertNotIn("https://", public)
        self.assertNotIn("http://", public)
        for item in resolved:
            self.assertNotIn(item.url, public)

    def test_fixture_loader_accepts_only_anonymous_https_and_hides_values(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            _write_catalog_fixture(root)
            resolved = ra.load_radio_samples(root)
            self.assertEqual(len(resolved), len(ra.RADIO_SAMPLES))
            public = json.dumps(ra.public_radio_catalog(), ensure_ascii=False)
            self.assertNotIn(".example.test", public)
            self.assertNotIn("https://", public)

    def test_fixture_loader_rejects_http_without_echoing_address(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            _write_catalog_fixture(root, override_url="http://radio1.example.test/stream")
            with self.assertRaises(ra.HarnessError) as caught:
                ra.load_radio_samples(root)
            message = str(caught.exception)
            self.assertIn(f"radio_sample_url_rejected:{ra.RADIO_SAMPLES[0].alias}:https_required", message)
            self.assertNotIn("http://", message)
            self.assertNotIn("radio1.example.test", message)

    def test_url_qualification_rejects_non_anonymous_or_signed_targets(self) -> None:
        cases = {
            "http://radio.example.test/live": "https_required",
            "https://user:pass@radio.example.test/live": "url_credentials_forbidden",
            "https://radio.example.test:8443/live": "port_not_allowed",
            "https://radio.example.test/live?token=abc": "query_not_allowed",
            "https://radio.example.test/live?format=aac": "query_not_allowed",
            "https://radio.example.test/live?": "query_not_allowed",
            "https://radio.example.test/live": None,
        }
        for url, expected in cases.items():
            with self.subTest(expected=expected):
                qualified, reason = ra.qualify_anonymous_https_url(url)
                self.assertEqual(reason, expected)
                if expected is None:
                    self.assertEqual(qualified, url)
                else:
                    self.assertIsNone(qualified)


def urlsplit_scheme(url: str) -> str:
    from urllib.parse import urlsplit

    return urlsplit(url).scheme


class SanitizerTests(unittest.TestCase):
    def test_whitelist_drops_addresses_headers_bodies_and_unknown_fields(self) -> None:
        raw = {
            "status": "ok",
            "reason": "https://secret.example.test/path",
            "kind": "audio",
            "url": "https://secret.example.test/audio.mp3",
            "host": "secret.example.test",
            "headers": {"Authorization": "Bearer raw"},
            "cookie": "session=raw",
            "body": "third-party raw text",
            "har": {"log": "raw"},
            "first_audio": True,
            "first_audio_ms": 1200,
            "playing": True,
            "sustained_progress": True,
            "duration_s": 30,
            "elapsed_s": 30.4,
            "progress_delta_s": 26.2,
            "requests": {
                "total": 3,
                "by_type": {"audio": 2, "unexpected": 1, "manifest": 1},
                "statuses": {"200": 3},
                "url": "https://secret.example.test/audio.mp3",
            },
            "policy": {"local_proxy_requests": 0, "dns": "public", "raw": "secret"},
            "media": {"ready_state": 4, "hls_fatal": "https://secret.example.test/x"},
            "extra": "https://secret.example.test/extra",
        }
        sanitized = ra.sanitize_probe_result(raw)
        serialized = json.dumps(sanitized, ensure_ascii=False)
        for forbidden in ("https://", "secret.example.test", "Authorization", "session=raw", "third-party raw text", "har"):
            self.assertNotIn(forbidden, serialized)
        self.assertEqual(sanitized["status"], "ok")
        self.assertEqual(sanitized["reason"], "redacted")
        self.assertEqual(sanitized["requests"]["by_type"], {"audio": 2, "manifest": 1})
        self.assertNotIn("extra", sanitized)
        self.assertNotIn("url", sanitized)

    def test_new_shared_interface_fields_and_error_categories_are_preserved(self) -> None:
        raw = _probe_result(
            "hls",
            status="not_playable",
            reason="decode_or_unsupported_media",
            first_audio=False,
            playing=False,
            sustained=False,
            progress=0.0,
            effective_window=0.0,
            progress_ratio=0.0,
            increments=0,
            fatal_error=True,
        )
        raw["media"] = {
            "ready_state": 0,
            "media_error_code": None,
            "play_rejected": False,
            "hls_supported": True,
            "hls_fatal": "manifestLoadError",
            "hls_error_count": 2,
            "hls_has_video": None,
            "hls_audio_only": False,
            "fatal_error": True,
        }
        raw["first_signal_kind"] = None
        raw["policy"] = {
            "dns": "public",
            "origin_policy": "exact_target_https",
            "local_proxy_requests": 0,
            "page_policy_blocks": {"redirect_blocked": 0},
        }
        sanitized = ra.sanitize_probe_result(raw)
        self.assertEqual(sanitized["page_origin_type"], "loopback_ephemeral_http")
        self.assertEqual(sanitized["first_signal_kind"], None)
        self.assertEqual(sanitized["media"]["hls_fatal"], "manifestLoadError")
        self.assertTrue(sanitized["media"]["fatal_error"])
        self.assertEqual(sanitized["policy"]["origin_policy"], "exact_target_https")
        assessment = ra.assess_probe(sanitized, "hls", 30)
        verdict, stage = ra._verdict(sanitized, assessment)
        self.assertEqual(verdict, "not_playable")
        self.assertEqual(ra._outcome_category(sanitized, verdict, stage), "source_incompatible_or_decode")


class AssessmentTests(unittest.TestCase):
    def test_first_audio_proxy_event_is_not_sustained_progress(self) -> None:
        probe = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="partial",
                reason="no_sustained_progress",
                first_audio=True,
                playing=True,
                sustained=False,
                progress=1.2,
                elapsed=30.2,
                effective_window=28.2,
                progress_ratio=0.043,
                increments=1,
            )
        )
        assessment = ra.assess_probe(probe, "audio", 30)
        self.assertTrue(assessment["first_audio_proxy_event"]["observed"])
        self.assertEqual(assessment["first_audio_proxy_event"]["basis"], "direct_first_audio")
        self.assertFalse(assessment["sustained_progress"]["accepted"])
        verdict, stage = ra._verdict(probe, assessment)
        self.assertEqual(verdict, "first_audio_only")
        self.assertEqual(stage, "sustained_progress")

    def test_hls_audio_proxy_and_quantitative_progress_can_pass_separately(self) -> None:
        probe = ra.sanitize_probe_result(
            _probe_result(
                "hls",
                status="ok",
                reason="playback_sustained",
                first_audio=True,
                first_audio_ms=800,
                first_signal_kind="hls_audio_proxy",
                playing=True,
                sustained=True,
                progress=26.0,
                elapsed=30.5,
                effective_window=29.2,
                progress_ratio=0.89,
                increments=45,
            )
        )
        assessment = ra.assess_probe(probe, "hls", 30)
        self.assertTrue(assessment["first_audio_proxy_event"]["observed"])
        self.assertEqual(assessment["first_audio_proxy_event"]["basis"], "hls_audio_proxy_event")
        self.assertTrue(assessment["sustained_progress"]["accepted"])
        verdict, _stage = ra._verdict(probe, assessment)
        self.assertEqual(verdict, "passed")

    def test_playing_without_upstream_sustained_flag_is_only_a_proxy_event(self) -> None:
        probe = ra.sanitize_probe_result(
            _probe_result(
                "hls",
                status="partial",
                reason="playing_without_first_frame",
                first_audio=False,
                first_audio_ms=None,
                playing=True,
                sustained=False,
                progress=25.5,
                elapsed=30.5,
                effective_window=30.0,
                progress_ratio=0.85,
                increments=40,
            )
        )
        assessment = ra.assess_probe(probe, "hls", 30)
        self.assertTrue(assessment["first_audio_proxy_event"]["observed"])
        self.assertFalse(assessment["sustained_progress"]["accepted"])
        self.assertEqual(ra._verdict(probe, assessment)[0], "first_audio_only")

    def test_full_window_and_60_percent_of_total_are_required(self) -> None:
        short_window = ra.sanitize_probe_result(
            _probe_result("audio", progress=10.0, elapsed=12.0, duration=12.0, effective_window=10.0, progress_ratio=1.0)
        )
        self.assertFalse(ra.assess_probe(short_window, "audio", 30)["sustained_progress"]["accepted"])

        below_progress_floor = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="ok",
                progress=17.9,
                elapsed=30.5,
                duration=30.0,
                first_audio_ms=2000,
                effective_window=20.0,
                progress_ratio=0.895,
                increments=20,
                sustained=True,
            )
        )
        assessment = ra.assess_probe(below_progress_floor, "audio", 30)
        self.assertFalse(assessment["sustained_progress"]["accepted"])
        self.assertFalse(assessment["sustained_progress"]["steady_delta_ok"])
        verdict, stage = ra._verdict(below_progress_floor, assessment)
        self.assertEqual(verdict, "criteria_not_met")
        self.assertEqual(ra._outcome_category(below_progress_floor, verdict, stage), "sustained_progress_criteria_not_met")

        steady = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="ok",
                progress=18.0,
                elapsed=30.5,
                duration=30.0,
                first_audio_ms=2000,
                effective_window=25.0,
                progress_ratio=0.72,
                increments=20,
                sustained=True,
            )
        )
        assessment = ra.assess_probe(steady, "audio", 30)
        self.assertTrue(assessment["sustained_progress"]["accepted"])
        verdict, _stage = ra._verdict(steady, assessment)
        self.assertEqual(verdict, "passed")

    def test_last_second_start_fails_even_with_high_ratio_and_upstream_flag(self) -> None:
        probe = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="ok",
                reason="playback_sustained",
                first_audio=True,
                first_audio_ms=29000,
                playing=True,
                sustained=True,
                progress=1.0,
                elapsed=30.5,
                duration=30.0,
                effective_window=1.0,
                progress_ratio=1.0,
                increments=6,
                sent=1,
            )
        )
        assessment = ra.assess_probe(probe, "audio", 30)
        self.assertFalse(assessment["sustained_progress"]["accepted"])
        self.assertFalse(assessment["sustained_progress"]["effective_window_ok"])
        self.assertFalse(assessment["sustained_progress"]["steady_delta_ok"])
        verdict, stage = ra._verdict(probe, assessment)
        self.assertEqual(verdict, "criteria_not_met")
        self.assertEqual(ra._outcome_category(probe, verdict, stage), "sustained_progress_criteria_not_met")

    def test_upstream_sustained_flag_is_recorded_but_not_trusted(self) -> None:
        false_flag_but_valid = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="ok",
                sustained=False,
                progress=20.0,
                effective_window=24.0,
                elapsed=30.4,
                sent=1,
            )
        )
        assessment = ra.assess_probe(false_flag_but_valid, "audio", 30)
        self.assertFalse(assessment["sustained_progress"]["upstream_flag"])
        self.assertTrue(assessment["sustained_progress"]["accepted"])
        self.assertEqual(ra._verdict(false_flag_but_valid, assessment)[0], "passed")

        true_flag_but_short = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="ok",
                sustained=True,
                progress=17.9,
                effective_window=20.0,
                elapsed=30.4,
                sent=1,
            )
        )
        assessment = ra.assess_probe(true_flag_but_short, "audio", 30)
        self.assertTrue(assessment["sustained_progress"]["upstream_flag"])
        self.assertFalse(assessment["sustained_progress"]["accepted"])
        self.assertEqual(ra._verdict(true_flag_but_short, assessment)[0], "criteria_not_met")

    def test_zero_transport_sent_is_rejected_even_with_ok_status_and_progress(self) -> None:
        probe = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="ok",
                progress=25.0,
                effective_window=25.0,
                elapsed=30.5,
                sent=0,
            )
        )
        assessment = ra.assess_probe(probe, "audio", 30)
        self.assertFalse(assessment["transport"]["ok"])
        self.assertFalse(assessment["sustained_progress"]["accepted"])
        verdict, stage = ra._verdict(probe, assessment)
        self.assertEqual(verdict, "transport_not_sent")
        self.assertEqual(ra._outcome_category(probe, verdict, stage), "transport_not_sent")

    def test_policy_block_and_local_proxy_event_are_prioritized(self) -> None:
        blocked = ra.sanitize_probe_result(
            _probe_result(
                "audio",
                status="policy_blocked",
                reason="redirect_blocked",
                progress=26.5,
                effective_window=28.0,
                elapsed=30.5,
                sent=1,
            )
        )
        assessment = ra.assess_probe(blocked, "audio", 30)
        verdict, stage = ra._verdict(blocked, assessment)
        self.assertEqual(verdict, "policy_blocked")
        self.assertEqual(ra._outcome_category(blocked, verdict, stage), "policy_blocked")

        proxied = ra.sanitize_probe_result(
            _probe_result("audio", status="ok", local_proxy=1, progress=26.5, elapsed=30.5)
        )
        assessment = ra.assess_probe(proxied, "audio", 30)
        self.assertEqual(assessment["proxy_requests"]["status"], "observed")
        self.assertEqual(ra._verdict(proxied, assessment)[0], "local_proxy_event_observed")


class ControlTests(unittest.TestCase):
    def test_without_control_records_not_run_and_never_fakes_lx(self) -> None:
        calls: list[tuple[str, str, float]] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append((url, kind, float(kwargs["seconds"])))  # type: ignore[arg-type]
            return _probe_result(kind)

        report = ra.run_live(
            REPO_ROOT,
            seconds=30,
            probe_func=probe,
            control=None,
            load_control_env=False,
        )
        control = report["open_license_control"]
        self.assertFalse(control["requested"])
        self.assertFalse(control["called"])
        self.assertFalse(control["lx_or_musicfree"])
        self.assertEqual(control["verdict"], "not_run")
        self.assertEqual(control["reason"], "no_open_licensed_control_configured")
        self.assertEqual(len(calls), len(ra.RADIO_SAMPLES))
        self.assertIn("open_license_control_not_configured", report["gaps"])

    def test_cc0_control_is_separate_and_redacted(self) -> None:
        calls: list[tuple[str, str, float]] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append((url, kind, float(kwargs["seconds"])))  # type: ignore[arg-type]
            return _probe_result(kind)

        control_url = "https://music-control.example.test/music.wav"
        report = ra.run_live(
            REPO_ROOT,
            seconds=30,
            probe_func=probe,
            control={"url": control_url, "license": "CC0-1.0", "kind": "audio"},
            load_control_env=False,
        )
        control = report["open_license_control"]
        self.assertTrue(control["requested"])
        self.assertTrue(control["called"])
        self.assertFalse(control["lx_or_musicfree"])
        self.assertEqual(control["source_kind"], "open-license-control")
        self.assertEqual(control["license"], "CC0-1.0")
        self.assertEqual(control["verdict"], "passed")
        self.assertEqual(len(calls), len(ra.RADIO_SAMPLES) + 1)
        self.assertEqual(calls[-1][1], "audio")
        self.assertEqual(calls[-1][2], 30.0)
        serialized = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("music-control.example.test", serialized)
        self.assertNotIn(control_url, serialized)

    def test_unapproved_license_or_non_anonymous_url_is_rejected_without_probe(self) -> None:
        cases = [
            ({"url": "https://music-control.example.test/a.wav", "license": "All-Rights-Reserved", "kind": "audio"}, "control_license_not_allowed"),
            ({"url": "http://music-control.example.test/a.wav", "license": "CC0", "kind": "audio"}, "control_url_rejected:https_required"),
            ({"url": "https://music-control.example.test/a.wav?token=x", "license": "CC0", "kind": "audio"}, "control_url_rejected:query_not_allowed"),
        ]
        for control, expected_reason in cases:
            with self.subTest(expected=expected_reason):
                calls: list[str] = []

                def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
                    calls.append(kind)
                    return _probe_result(kind)

                report = ra.run_live(
                    REPO_ROOT,
                    seconds=30,
                    probe_func=probe,
                    control=control,
                    load_control_env=False,
                )
                result = report["open_license_control"]
                self.assertFalse(result["called"])
                self.assertEqual(result["verdict"], "rejected")
                self.assertEqual(result["reason"], expected_reason)
                self.assertEqual(len(calls), len(ra.RADIO_SAMPLES))

    def test_env_loader_normalizes_license_and_keeps_url_private(self) -> None:
        control = ra._load_control_from_env(
            {
                ra.CONTROL_URL_ENV: "https://music-control.example.test/a.wav",
                ra.CONTROL_LICENSE_ENV: "cc0",
                ra.CONTROL_KIND_ENV: "audio",
            }
        )
        self.assertIsNotNone(control)
        assert control is not None
        self.assertEqual(control["license"], "CC0-1.0")
        self.assertEqual(control["kind"], "audio")


class RunLiveIsolationTests(unittest.TestCase):
    def test_run_live_calls_active_pre_registered_samples_with_30_seconds_and_no_address_leak(self) -> None:
        calls: list[tuple[str, str, float]] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append((url, kind, float(kwargs["seconds"])))  # type: ignore[arg-type]
            return _probe_result(kind, progress=24.0, elapsed=30.4)

        report = ra.run_live(
            REPO_ROOT,
            seconds=30,
            probe_func=probe,
            control=None,
            load_control_env=False,
        )
        self.assertEqual(len(calls), len(ra.RADIO_SAMPLES))
        for (_, kind, seconds), spec in zip(calls, ra.RADIO_SAMPLES):
            self.assertEqual(kind, spec.kind)
            self.assertEqual(seconds, 30.0)
        serialized = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("https://", serialized)
        self.assertNotIn("http://", serialized)
        for url, _kind, _seconds in calls:
            self.assertNotIn(url, serialized)
        self.assertFalse(report["resolver_isolation"]["lx_called"])
        self.assertFalse(report["resolver_isolation"]["musicfree_called"])
        self.assertFalse(report["resolver_isolation"]["audio_info_called"])
        self.assertEqual(report["limits"]["production_requests"], 0)
        self.assertEqual(report["limits"]["resolver_requests"], 0)
        self.assertEqual(report["radio_summary"]["preregistered"], len(ra.RADIO_SAMPLES))
        self.assertEqual(report["radio_summary"]["executed"], len(ra.RADIO_SAMPLES))
        self.assertEqual(report["radio_summary"]["by_verdict"], {"passed": len(ra.RADIO_SAMPLES)})

    def test_run_live_with_fake_probe_draws_no_direct_network(self) -> None:
        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            return _probe_result(kind)

        with mock.patch.object(socket, "create_connection", side_effect=AssertionError("network")), mock.patch.object(
            socket, "getaddrinfo", side_effect=AssertionError("dns")
        ):
            report = ra.run_live(
                REPO_ROOT,
                seconds=30,
                probe_func=probe,
                control=None,
                load_control_env=False,
            )
        self.assertEqual(report["radio_summary"]["executed"], len(ra.RADIO_SAMPLES))

    def test_missing_real_browser_is_reported_as_gap_not_pass(self) -> None:
        original = ra._load_real_browser_probe
        try:
            ra._load_real_browser_probe = lambda: (None, "real_browser_missing")
            report = ra.run_live(
                REPO_ROOT,
                seconds=30,
                probe_func=None,
                control=None,
                load_control_env=False,
            )
        finally:
            ra._load_real_browser_probe = original
        self.assertEqual(report["limits"]["real_browser_limitation"], "real_browser_missing")
        self.assertIn("real_browser_missing", report["gaps"])
        self.assertEqual(report["radio_summary"]["executed"], 0)
        self.assertEqual(set(report["radio_summary"]["by_verdict"]), {"unavailable"})
        self.assertNotIn("https://", json.dumps(report, ensure_ascii=False))

    def test_harness_source_has_no_direct_network_or_resolver_client_imports(self) -> None:
        source = Path(ra.__file__).read_text(encoding="utf-8")
        tree = ast.parse(source)
        imports: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imports.add(node.module)
        forbidden_roots = {"http", "socket", "requests", "httpx", "aiohttp", "subprocess"}
        for name in imports:
            root = name.split(".", 1)[0]
            if name == "urllib.request" or name == "urllib.error" or root in forbidden_roots:
                self.fail(f"forbidden network import in harness: {name}")
        self.assertNotIn("/resolve", source)
        self.assertNotIn("/audio-info", source)
        self.assertNotIn("/api/", source)


class ObservedRejudgeTests(unittest.TestCase):
    """Offline re-judgment of the recorded complete 30-second browser run.

    No network or browser is used here.  Historical R1 is excluded from the
    active cohort because its existing server-side address contains a query
    and the tightened anonymous-entry rule rejects every non-empty query.
    """

    @staticmethod
    def _recorded(kind: str, *, status: str, reason: str, **overrides: object) -> dict[str, object]:
        base = _probe_result(
            kind,
            status=status,
            reason=reason,
            first_audio=False,
            first_audio_ms=None,
            playing=False,
            sustained=False,
            progress=0.0,
            elapsed=31.4,
            duration=30.0,
            effective_window=0.0,
            progress_ratio=0.0,
            increments=0,
            sent=1,
        )
        alias_map = {
            "progress": "progress_delta_s",
            "effective_window": "effective_window_s",
            "elapsed": "elapsed_s",
            "increments": "progress_increments",
        }
        for key, value in overrides.items():
            base[alias_map.get(key, key)] = value
        if isinstance(base.get("requests"), dict):
            request_overrides = base["requests"]
            if "sent" in overrides:
                request_overrides["sent"] = overrides["sent"]
        return base

    def test_recorded_r4_passes_strict_independent_criteria(self) -> None:
        recorded = self._recorded(
            "audio",
            status="ok",
            reason="playback_sustained",
            first_audio=True,
            first_audio_ms=5201.0,
            first_signal_kind="audio_progress",
            playing=True,
            sustained=True,
            progress=24.82,
            elapsed=31.651,
            effective_window=24.832,
            progress_ratio=1.0,
            increments=333,
            sent=1,
        )
        sanitized = ra.sanitize_probe_result(recorded)
        assessment = ra.assess_probe(sanitized, "audio", 30)
        self.assertTrue(assessment["transport"]["ok"])
        self.assertTrue(assessment["sustained_progress"]["accepted"])
        verdict, stage = ra._verdict(sanitized, assessment)
        self.assertEqual((verdict, stage), ("passed", None))
        self.assertEqual(ra._outcome_category(sanitized, verdict, stage), "ok")

    def test_recorded_r2_r3_r5_and_control_do_not_pass(self) -> None:
        records = {
            "R2": self._recorded(
                "hls",
                status="policy_blocked",
                reason="unapproved_origin",
                elapsed=31.431,
                requests={"total": 1, "sent": 1, "blocked": 0, "failed": 0, "cors_rejected": 0, "statuses": {"200": 1}},
            ),
            "R3": self._recorded(
                "audio",
                status="policy_blocked",
                reason="redirect_blocked",
                elapsed=31.456,
                requests={"total": 1, "sent": 1, "blocked": 0, "failed": 2, "cors_rejected": 0, "statuses": {}},
            ),
            "R5": self._recorded(
                "audio",
                status="policy_blocked",
                reason="redirect_blocked",
                elapsed=31.491,
                requests={"total": 1, "sent": 1, "blocked": 0, "failed": 2, "cors_rejected": 0, "statuses": {}},
            ),
            "CONTROL": self._recorded(
                "audio",
                status="network_untested",
                reason="timeout_no_response",
                elapsed=31.414,
                requests={"total": 1, "sent": 1, "blocked": 0, "failed": 0, "cors_rejected": 0, "statuses": {}},
            ),
        }
        expected_categories = {
            "R2": "policy_blocked",
            "R3": "policy_blocked",
            "R5": "policy_blocked",
            "CONTROL": "network_unavailable",
        }
        for name, record in records.items():
            with self.subTest(name=name):
                sanitized = ra.sanitize_probe_result(record)
                assessment = ra.assess_probe(sanitized, sanitized["kind"], 30)
                verdict, stage = ra._verdict(sanitized, assessment)
                self.assertNotEqual(verdict, "passed")
                self.assertFalse(assessment["sustained_progress"]["accepted"])
                self.assertEqual(ra._outcome_category(sanitized, verdict, stage), expected_categories[name])

    def test_retired_r1_query_would_be_rejected_before_probe(self) -> None:
        candidate, reason = ra.qualify_anonymous_https_url(
            "https://retired-radio.example.test/live/64k.m3u8?format=aac"
        )
        self.assertIsNone(candidate)
        self.assertEqual(reason, "query_not_allowed")
        aliases = {spec.alias for spec in ra.RADIO_SAMPLES}
        self.assertNotIn("R1", aliases)
        self.assertGreaterEqual(len(aliases), 3)
        self.assertLessEqual(len(aliases), 5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
