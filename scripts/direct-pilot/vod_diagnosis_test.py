#!/usr/bin/env python3
"""Offline tests for the bounded VOD transport-failure diagnosis."""

from __future__ import annotations

import contextlib
import errno
import io
import json
import socket
import ssl
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path

sys.dont_write_bytecode = True

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import real_vod as rv  # noqa: E402
import vod_diagnosis as vd  # noqa: E402


def _write_fixture(root: Path) -> None:
    worker = root / "src/worker"
    (worker / "lib").mkdir(parents=True)
    (worker / "routes").mkdir(parents=True)
    provider_lines = []
    for key in ("iq", "ik", "md", "bd", "hn", "lz"):
        provider_lines.append(
            f'  {key}: {{ base:"https://api.{key}.example/api.php/provide/vod/", '
            f'label:"synthetic-{key}", media:"{key}.media.example", genres:[[1]] }},'
        )
    providers = "export const providers = {\n" + "\n".join(provider_lines) + "\n};\n"
    providers += (
        'export type Source = keyof typeof providers;\n'
        'export const sources:Source[] = ["iq","md","bd","hn","ik","lz"];\n'
    )
    (worker / "lib/vod-builtins.ts").write_text(providers, encoding="utf-8")
    (worker / "routes/vod.ts").write_text(
        "function mediaMatch(src:Catalogue,hostname:string){\n"
        "  const host=providers[src].media;\n"
        '  return hostname===host || hostname.endsWith("."+host);\n'
        "}\n",
        encoding="utf-8",
    )
    (worker / "lib/vod-categories.ts").write_text(
        "const EXCLUDED_COMPACT_PATTERN =\n"
        "  /预告|private/i;\n",
        encoding="utf-8",
    )


def _payload_for(key: str, *, initial_screen: bool = True) -> dict[str, object]:
    name = "公开课示例" if initial_screen else "普通目录条目"
    media_url = f"https://cdn.{key}.media.example/hls/master.m3u8"
    return {
        "pagecount": 1,
        "list": [
            {
                "vod_id": "1001",
                "vod_name": name,
                "type_name": "纪录片",
                "vod_play_url": f"正片${media_url}",
            }
        ],
    }


def _rejected(code: str, *, stage: str = "transport", cause: BaseException | None = None) -> rv.MetadataRejected:
    error = rv.MetadataRejected(code, stage)
    if cause is not None:
        error.__cause__ = cause
        error.__suppress_context__ = True
    return error


class DryRunAndCliTests(unittest.TestCase):
    def test_dry_run_is_offline_and_closed_to_fixed_targets(self) -> None:
        report = vd.build_dry_run(REPO_ROOT)
        self.assertEqual(report["mode"], "dry-run")
        self.assertEqual(report["network_requests"], 0)
        self.assertEqual(tuple(report["scope"]["target_sources"]), vd.TARGET_SOURCES)
        self.assertEqual(
            tuple(report["scope"]["first_round_http_403_not_retried"]),
            ("bd", "lz"),
        )
        self.assertTrue(
            set(report["scope"]["target_sources"]).isdisjoint(
                report["scope"]["first_round_http_403_not_retried"]
            )
        )
        self.assertEqual(report["metadata_requests_planned"], 4)
        self.assertFalse(report["policy"]["first_round_403_retries_allowed"])
        self.assertFalse(report["policy"]["automatic_media_call_on_candidate"])
        self.assertFalse(report["policy"]["metadata_proxy"] == "enabled")
        self.assertEqual(report["policy"]["metadata_proxy"], "disabled")
        for excluded in ("bd", "lz"):
            self.assertNotIn(excluded, report["results"])
        serialized = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("://", serialized)

    def test_worker_local_comparison_is_read_only_and_not_cloudflare_equivalent(self) -> None:
        comparison = vd.worker_local_comparison()
        self.assertEqual(comparison["basis"], "read_only_source_comparison_not_runtime_measurement")
        self.assertFalse(comparison["local_equals_cloudflare"])
        self.assertFalse(comparison["user_agent_spoofed"])
        self.assertFalse(comparison["remote_mytv_or_cloud_config_accessed"])
        self.assertEqual(comparison["same"]["metadata_query"], "ac=detail&pg=1")
        self.assertEqual(comparison["same"]["response_limit_bytes"], rv.MAX_METADATA_BYTES)
        self.assertEqual(comparison["different"]["timeout_ms"]["worker_search"], 4200)
        self.assertEqual(comparison["different"]["timeout_ms"]["worker_detail"], 6500)

    def test_cli_default_is_zero_network_and_sanitized(self) -> None:
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = vd.main([])
        self.assertEqual(code, 0)
        report = json.loads(output.getvalue())
        self.assertEqual(report["mode"], "dry-run")
        self.assertEqual(report["network_requests"], 0)
        self.assertNotIn("://", output.getvalue())

    def test_cli_rejects_source_or_url_override(self) -> None:
        cases = (
            ["--source", "bd"],
            ["--run-live", "--source", "bd"],
            ["--url", "https://example.invalid/metadata"],
            ["--run-live", "--url", "https://example.invalid/metadata"],
        )
        for argv in cases:
            with self.subTest(argv=argv):
                stderr = io.StringIO()
                stdout = io.StringIO()
                with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(stdout):
                    with self.assertRaises(SystemExit) as caught:
                        vd.main(argv)
                self.assertEqual(caught.exception.code, 2)
                self.assertEqual(stdout.getvalue(), "")

    def test_cli_rejects_out_of_bounds_network_controls(self) -> None:
        cases = (
            ["--source-delay", "0.1"],
            ["--timeout", "0"],
            ["--timeout", "31"],
            ["--max-bytes", "0"],
            ["--max-bytes", str(vd.MAX_METADATA_BYTES + 1)],
        )
        for argv in cases:
            with self.subTest(argv=argv):
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    code = vd.main(argv)
                self.assertEqual(code, 2)
                payload = json.loads(output.getvalue())
                self.assertFalse(payload["ok"])
                self.assertEqual(payload["network_requests"], 0)


class LiveSelectionTests(unittest.TestCase):
    def test_live_calls_only_four_targets_once_and_skips_first_round_403(self) -> None:
        calls: list[str] = []
        sleeps: list[float] = []

        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            calls.append(provider.key)
            raise _rejected(
                "dns_error",
                cause=socket.gaierror(socket.EAI_NONAME, "sanitized fixture failure"),
            )

        report = vd.run_live(
            REPO_ROOT,
            fetcher=fetcher,
            source_delay=1.1,
            sleep_func=sleeps.append,
        )
        self.assertEqual(calls, list(vd.TARGET_SOURCES))
        self.assertEqual(report["totals"]["requests_sent"], 4)
        self.assertEqual(report["totals"]["retries"], 0)
        self.assertEqual(len(sleeps), 3)
        for source in ("bd", "lz"):
            self.assertNotIn(source, calls)
            self.assertNotIn(source, report["results"])
        for source in vd.TARGET_SOURCES:
            result = report["results"][source]
            self.assertEqual(result["requested"], 1)
            self.assertEqual(result["category"], "dns")
            self.assertEqual(result["media_requests"], 0)
            self.assertEqual(result["browser_probe_calls"], 0)
            self.assertIsNone(result["funnel"])

    def test_success_counts_catalog_candidates_without_any_media_call(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            _write_fixture(root)
            calls: list[str] = []

            def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
                calls.append(provider.key)
                return _payload_for(provider.key, initial_screen=True)

            report = vd.run_live(root, fetcher=fetcher, source_delay=0)
            self.assertEqual(calls, list(vd.TARGET_SOURCES))
            self.assertEqual(report["totals"]["metadata_payloads"]["sources_with_payload"], 4)
            self.assertEqual(report["totals"]["metadata_payloads"]["rows_received"], 4)
            self.assertEqual(report["totals"]["metadata_payloads"]["rows_initial_screen"], 4)
            self.assertEqual(report["totals"]["metadata_payloads"]["initial_screen_candidates"], 4)
            self.assertEqual(report["totals"]["metadata_payloads"]["rows_authorization_pending"], 4)
            self.assertEqual(report["totals"]["media_requests"], 0)
            self.assertEqual(report["totals"]["browser_probe_calls"], 0)
            self.assertFalse(hasattr(vd, "real_browser"))
            for source in vd.TARGET_SOURCES:
                result = report["results"][source]
                self.assertEqual(result["outcome"], "candidates_observed_no_media")
                self.assertEqual(result["funnel"]["selected_for_probe"], 0)
                self.assertEqual(result["funnel"]["rows_authorization_verified"], 0)
                self.assertEqual(result["funnel"]["initial_screen_candidates"], 1)
                self.assertEqual(result["media_requests"], 0)
                self.assertEqual(result["browser_probe_calls"], 0)
            serialized = json.dumps(report, ensure_ascii=False)
            self.assertNotIn("https://", serialized)
            self.assertNotIn(".example", serialized)
            self.assertNotIn("master.m3u8", serialized)

    def test_valid_payload_without_initial_screen_hit_is_metadata_ok(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            _write_fixture(root)
            report = vd.run_live(
                root,
                fetcher=lambda provider: _payload_for(provider.key, initial_screen=False),
                source_delay=0,
            )
            self.assertEqual(report["totals"]["metadata_payloads"]["sources_with_payload"], 4)
            self.assertEqual(report["totals"]["metadata_payloads"]["rows_received"], 4)
            self.assertEqual(report["totals"]["metadata_payloads"]["initial_screen_candidates"], 0)
            for result in report["results"].values():
                self.assertEqual(result["outcome"], "metadata_ok_no_candidate")
                self.assertEqual(result["funnel"]["rows_initial_screen"], 0)
                self.assertEqual(result["funnel"]["initial_screen_candidates"], 0)

    def test_metadata_failures_are_not_reported_as_zero_content(self) -> None:
        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            raise _rejected(
                "connection_reset",
                cause=ConnectionResetError(errno.ECONNRESET, "sanitized reset"),
            )

        report = vd.run_live(REPO_ROOT, fetcher=fetcher, source_delay=0)
        metadata = report["totals"]["metadata_payloads"]
        self.assertEqual(metadata["sources_with_payload"], 0)
        self.assertIsNone(metadata["rows_received"])
        self.assertIsNone(metadata["rows_initial_screen"])
        self.assertIsNone(metadata["initial_screen_candidates"])
        self.assertIsNone(metadata["rows_authorization_pending"])
        self.assertEqual(report["totals"]["sources_without_observed_metadata"], 4)
        for result in report["results"].values():
            self.assertEqual(result["outcome"], "tcp_connection_reset")
            self.assertIsNone(result["funnel"])


class FailureClassificationTests(unittest.TestCase):
    def test_dns_codes_are_distinguished(self) -> None:
        cases = (
            (socket.EAI_NONAME, "dns_name_not_found"),
            (socket.EAI_AGAIN, "dns_temporary_failure"),
        )
        for code_value, expected in cases:
            with self.subTest(code_value=code_value):
                error = _rejected(
                    "dns_error",
                    cause=socket.gaierror(code_value, "https://secret.invalid"),
                )
                evidence = vd.classify_failure(error, elapsed_ms=17)
                self.assertEqual(evidence["category"], "dns")
                self.assertEqual(evidence["stage"], "dns")
                self.assertEqual(evidence["code"], expected)
                self.assertEqual(evidence["os_errno"], code_value)
                self.assertEqual(evidence["attempts"], 1)
                self.assertNotIn("secret.invalid", json.dumps(evidence))

    def test_tcp_codes_are_distinguished(self) -> None:
        cases = (
            ("connection_refused", ConnectionRefusedError(errno.ECONNREFUSED, "x"), "tcp_connection_refused"),
            ("connection_reset", ConnectionResetError(errno.ECONNRESET, "x"), "tcp_connection_reset"),
            ("timeout", TimeoutError("x"), "tcp_timeout"),
            ("network_error", OSError(errno.ENETUNREACH, "x"), "tcp_network_unreachable"),
        )
        for raw_code, cause, expected in cases:
            with self.subTest(raw_code=raw_code, expected=expected):
                evidence = vd.classify_failure(_rejected(raw_code, cause=cause), elapsed_ms=12)
                self.assertEqual(evidence["category"], "tcp")
                self.assertEqual(evidence["stage"], "tcp")
                self.assertEqual(evidence["code"], expected)

    def test_tls_codes_are_distinguished(self) -> None:
        cert = vd.classify_failure(
            _rejected("tls_verification_failed", cause=ssl.SSLCertVerificationError("x")),
            elapsed_ms=5,
        )
        handshake = vd.classify_failure(
            _rejected("tls_error", cause=ssl.SSLError(1, "handshake")),
            elapsed_ms=6,
        )
        self.assertEqual(cert["category"], "tls")
        self.assertEqual(cert["code"], "tls_certificate_verification_failed")
        self.assertEqual(handshake["category"], "tls")
        self.assertEqual(handshake["code"], "tls_handshake_or_protocol_failed")

    def test_http_codes_preserve_status_without_following_redirects(self) -> None:
        http_403 = _rejected(
            "http_403",
            cause=urllib.error.HTTPError("https://secret.invalid", 403, "Forbidden", None, None),
        )
        evidence = vd.classify_failure(http_403, elapsed_ms=20)
        self.assertEqual(evidence["category"], "http")
        self.assertEqual(evidence["stage"], "http")
        self.assertEqual(evidence["code"], "http_403")
        self.assertEqual(evidence["http_status"], 403)
        self.assertEqual(evidence["exception_type"], "HTTPError")
        self.assertNotIn("secret.invalid", json.dumps(evidence))

        redirect = vd.classify_failure(_rejected("redirect_rejected"), elapsed_ms=10)
        self.assertEqual(redirect["category"], "http")
        self.assertEqual(redirect["code"], "redirect_rejected")
        self.assertIsNone(redirect["http_status"])

    def test_json_and_payload_failures_map_to_json_category(self) -> None:
        cases = (
            ("content_type_not_json", "json", "json", "content_type_not_json"),
            ("json_invalid", "json", "json", "json_invalid"),
            ("payload_shape_invalid", "payload", "payload", "payload_shape_invalid"),
        )
        for raw_code, raw_stage, expected_stage, expected_code in cases:
            with self.subTest(raw_code=raw_code):
                error = _rejected(raw_code, stage=raw_stage)
                evidence = vd.classify_failure(error, elapsed_ms=8)
                self.assertEqual(evidence["category"], "json")
                self.assertEqual(evidence["stage"], expected_stage)
                self.assertEqual(evidence["code"], expected_code)
                self.assertIsNone(evidence["http_status"])

    def test_unexpected_exception_messages_are_not_persisted(self) -> None:
        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            raise ValueError("sensitive https://leak.invalid/host")

        report = vd.run_live(REPO_ROOT, fetcher=fetcher, source_delay=0)
        serialized = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("sensitive", serialized)
        self.assertNotIn("leak.invalid", serialized)
        for result in report["results"].values():
            self.assertEqual(result["category"], "runtime")
            self.assertEqual(result["code"], "unexpected_exception")
            self.assertEqual(result["evidence"]["exception_type"], "ValueError")
            self.assertEqual(result["media_requests"], 0)
            self.assertEqual(result["browser_probe_calls"], 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
