#!/usr/bin/env python3
"""Offline unit tests for synthetic MacCMS metadata MIME compatibility diagnosis."""

from __future__ import annotations

import ast
import contextlib
import io
import json
import socket
import sys
import unittest
import urllib.request
from pathlib import Path

sys.dont_write_bytecode = True

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import metadata_compat as mc  # noqa: E402
import real_vod as rv  # noqa: E402


def _results_by_id(report: dict[str, object]) -> dict[str, dict[str, object]]:
    results = report["results"]
    assert isinstance(results, list)
    return {item["case_id"]: item for item in results}


def _forbid_network(*args: object, **kwargs: object) -> object:
    del args, kwargs
    raise AssertionError("real network or browser probe is forbidden in offline tests")


class OfflineMatrixTests(unittest.TestCase):
    def test_offline_report_is_sanitized_and_zero_network(self) -> None:
        originals = {
            "getaddrinfo": socket.getaddrinfo,
            "create_connection": socket.create_connection,
            "urlopen": urllib.request.urlopen,
            "verified_opener": rv._verified_opener,
            "load_probe": rv._load_real_browser_probe,
        }
        try:
            socket.getaddrinfo = _forbid_network  # type: ignore[assignment]
            socket.create_connection = _forbid_network  # type: ignore[assignment]
            urllib.request.urlopen = _forbid_network  # type: ignore[assignment]
            rv._verified_opener = _forbid_network  # type: ignore[assignment]
            rv._load_real_browser_probe = _forbid_network  # type: ignore[assignment]
            report = mc.build_offline_report()
        finally:
            socket.getaddrinfo = originals["getaddrinfo"]  # type: ignore[assignment]
            socket.create_connection = originals["create_connection"]  # type: ignore[assignment]
            urllib.request.urlopen = originals["urlopen"]  # type: ignore[assignment]
            rv._verified_opener = originals["verified_opener"]  # type: ignore[assignment]
            rv._load_real_browser_probe = originals["load_probe"]  # type: ignore[assignment]

        self.assertEqual(report["schema"], mc.SCHEMA)
        self.assertEqual(report["mode"], "offline-synthetic")
        self.assertEqual(report["network_requests"], 0)
        self.assertEqual(report["real_vod_in_memory_checks"], len(mc._SYNTHETIC_CASES))
        self.assertFalse(report["policy"]["real_admission_relaxed"])
        self.assertFalse(report["policy"]["live_mode_available"])
        self.assertFalse(report["policy"]["media_requests_allowed"])
        self.assertEqual(report["limits"]["production_requests"], 0)
        self.assertEqual(report["limits"]["real_upstream_requests"], 0)
        self.assertEqual(report["limits"]["media_requests"], 0)
        self.assertEqual(report["limits"]["browser_probe_calls"], 0)
        self.assertFalse(report["limits"]["real_source_attribution"])
        self.assertEqual(
            report["limits"]["conclusion_about_real_content_type_not_json"],
            "not_inferred",
        )
        self.assertTrue(all(value is False for value in report["persisted"].values()))

        summary = report["summary"]
        self.assertEqual(summary["cases_total"], len(mc._SYNTHETIC_CASES))
        self.assertEqual(summary["diagnosis_counts"]["strict_json_json_mime"], 3)
        self.assertEqual(summary["strict_json_wrong_mime_diagnosed"], 5)
        self.assertEqual(summary["html_rejected"], 3)
        self.assertEqual(summary["non_finite_json_diagnosed"], 5)
        self.assertEqual(summary["diagnosis_counts"]["json_non_finite"], 4)
        self.assertEqual(summary["diagnosis_counts"]["non_finite_json_wrong_mime"], 1)
        self.assertEqual(summary["admitted_by_real_vod"], 3)
        self.assertEqual(summary["not_admitted_by_real_vod"], len(mc._SYNTHETIC_CASES) - 3)
        self.assertTrue(report["policy"]["real_vod_non_finite_json_rejected"])

        gate = report["candidate_gate"]
        self.assertTrue(gate["synthetic_only"])
        self.assertFalse(gate["authorization_evidence_supplied"])
        self.assertEqual(gate["rows_received"], 1)
        self.assertEqual(gate["rows_initial_screen"], 1)
        self.assertEqual(gate["initial_screen_candidates"], 1)
        self.assertEqual(gate["rows_authorization_pending"], 1)
        self.assertEqual(gate["candidates_returned"], 0)
        self.assertEqual(gate["selected_for_probe"], 0)
        self.assertEqual(gate["media_probe_calls"], 0)
        self.assertEqual(gate["network_requests"], 0)

        for result in report["results"]:
            self.assertTrue(result["diagnostic_only"])
            self.assertFalse(result["real_admission_relaxed"])
            self.assertEqual(result["media_probe_calls"], 0)
            self.assertEqual(result["network_requests"], 0)
            self.assertEqual(result["real_vod"]["in_memory_opener_calls"], 1)
            self.assertTrue(result["real_vod"]["response_closed"])

        serialized = json.dumps(report, ensure_ascii=False)
        for forbidden in (
            "://",
            ".example",
            "公开课示例",
            "cdn.aa.example",
            "master.m3u8",
            "<!DOCTYPE",
            "<html",
            "not metadata",
            "service unavailable",
        ):
            self.assertNotIn(forbidden, serialized)

    def test_strict_json_with_json_mime_is_admitted_by_real_vod(self) -> None:
        report = mc.build_offline_report()
        by_id = _results_by_id(report)
        for case_id in (
            "strict_json_application_json",
            "strict_json_text_json",
            "strict_json_vendor_json",
        ):
            with self.subTest(case_id=case_id):
                result = by_id[case_id]
                self.assertEqual(result["mime_category"], "json")
                self.assertTrue(result["json_mime_accepted_by_real_vod"])
                self.assertTrue(result["strict_json"])
                self.assertTrue(result["maccms_list_shape"])
                self.assertFalse(result["html_detected"])
                self.assertTrue(result["admitted_by_real_vod"])
                self.assertTrue(result["real_vod"]["admitted"])
                self.assertEqual(result["real_vod"]["code"], "metadata_ok")
                self.assertEqual(result["real_vod"]["stage"], "payload")
                self.assertEqual(result["diagnosis"], "strict_json_json_mime")
                self.assertFalse(result["real_admission_relaxed"])

    def test_strict_json_with_wrong_mime_is_diagnosed_but_not_admitted(self) -> None:
        report = mc.build_offline_report()
        by_id = _results_by_id(report)
        cases = {
            "strict_json_text_html_wrong_mime": "html",
            "strict_json_plain_wrong_mime": "plain",
            "strict_json_octet_wrong_mime": "octet",
            "strict_json_x_json_wrong_mime": "other",
            "strict_json_missing_mime": "missing",
        }
        for case_id, expected_mime in cases.items():
            with self.subTest(case_id=case_id):
                result = by_id[case_id]
                self.assertEqual(result["mime_category"], expected_mime)
                self.assertFalse(result["json_mime_accepted_by_real_vod"])
                self.assertTrue(result["strict_json"])
                self.assertTrue(result["maccms_list_shape"])
                self.assertFalse(result["html_detected"])
                self.assertFalse(result["admitted_by_real_vod"])
                self.assertFalse(result["real_vod"]["admitted"])
                self.assertEqual(result["real_vod"]["code"], "content_type_not_json")
                self.assertEqual(result["real_vod"]["stage"], "json")
                self.assertEqual(result["diagnosis"], "strict_json_wrong_mime")
                self.assertTrue(result["diagnostic_only"])
                self.assertFalse(result["real_admission_relaxed"])

    def test_strict_json_wrong_mime_bad_shape_is_distinct(self) -> None:
        report = mc.build_offline_report()
        result = _results_by_id(report)["strict_json_wrong_mime_bad_shape"]
        self.assertEqual(result["mime_category"], "html")
        self.assertTrue(result["strict_json"])
        self.assertFalse(result["maccms_list_shape"])
        self.assertFalse(result["html_detected"])
        self.assertFalse(result["admitted_by_real_vod"])
        self.assertEqual(result["real_vod"]["code"], "content_type_not_json")
        self.assertEqual(result["diagnosis"], "strict_json_wrong_mime_shape_invalid")
        self.assertFalse(result["real_admission_relaxed"])

    def test_html_is_rejected_under_html_and_json_mime(self) -> None:
        report = mc.build_offline_report()
        by_id = _results_by_id(report)
        expected_real_codes = {
            "html_document_html_mime": "content_type_not_json",
            "html_document_json_mime": "json_invalid",
            "html_embedded_json_html_mime": "content_type_not_json",
        }
        for case_id, expected_real_code in expected_real_codes.items():
            with self.subTest(case_id=case_id):
                result = by_id[case_id]
                self.assertTrue(result["html_detected"])
                self.assertFalse(result["strict_json"])
                self.assertFalse(result["maccms_list_shape"])
                self.assertEqual(result["body_kind"], "html")
                self.assertFalse(result["admitted_by_real_vod"])
                self.assertFalse(result["real_vod"]["admitted"])
                self.assertEqual(result["real_vod"]["code"], expected_real_code)
                self.assertEqual(result["diagnosis"], "html_rejected")
                self.assertFalse(result["real_admission_relaxed"])

    def test_plain_text_xml_playlist_invalid_and_oversize_remain_rejected(self) -> None:
        report = mc.build_offline_report()
        by_id = _results_by_id(report)

        plain = by_id["plain_text_wrong_mime"]
        self.assertEqual(plain["body_kind"], "text")
        self.assertFalse(plain["strict_json"])
        self.assertFalse(plain["admitted_by_real_vod"])
        self.assertEqual(plain["diagnosis"], "non_json_wrong_mime")

        xml = by_id["xml_markup_wrong_mime"]
        self.assertEqual(xml["body_kind"], "markup")
        self.assertFalse(xml["html_detected"])
        self.assertFalse(xml["strict_json"])
        self.assertFalse(xml["admitted_by_real_vod"])
        self.assertEqual(xml["diagnosis"], "non_json_wrong_mime")

        playlist = by_id["playlist_json_mime"]
        self.assertEqual(playlist["body_kind"], "playlist")
        self.assertEqual(playlist["real_vod"]["code"], "media_playlist_rejected")
        self.assertEqual(playlist["diagnosis"], "media_playlist_rejected")
        self.assertFalse(playlist["admitted_by_real_vod"])

        invalid = by_id["invalid_json_json_mime"]
        self.assertEqual(invalid["real_vod"]["code"], "json_invalid")
        self.assertEqual(invalid["diagnosis"], "json_invalid")
        self.assertFalse(invalid["admitted_by_real_vod"])

        trailing = by_id["trailing_data_json_mime"]
        self.assertEqual(trailing["real_vod"]["code"], "json_invalid")
        self.assertEqual(trailing["diagnosis"], "json_invalid")
        self.assertFalse(trailing["admitted_by_real_vod"])

        oversize = by_id["oversize_json_mime"]
        self.assertFalse(oversize["size_within_limit"])
        self.assertEqual(oversize["body_kind"], "oversize")
        self.assertEqual(oversize["real_vod"]["code"], "response_too_large")
        self.assertEqual(oversize["diagnosis"], "response_too_large")
        self.assertFalse(oversize["admitted_by_real_vod"])

    def test_non_finite_json_values_are_rejected_and_bom_is_accepted(self) -> None:
        report = mc.build_offline_report()
        by_id = _results_by_id(report)
        for case_id in (
            "nan_json_mime",
            "infinity_json_mime",
            "negative_infinity_json_mime",
            "overflow_float_json_mime",
        ):
            with self.subTest(case_id=case_id):
                result = by_id[case_id]
                self.assertEqual(result["body_kind"], "non_finite_json")
                self.assertFalse(result["strict_json"])
                self.assertFalse(result["maccms_list_shape"])
                self.assertFalse(result["admitted_by_real_vod"])
                self.assertFalse(result["real_vod"]["admitted"])
                self.assertEqual(result["real_vod"]["code"], "json_non_finite")
                self.assertEqual(result["real_vod"]["stage"], "json")
                self.assertEqual(result["diagnosis"], "json_non_finite")
                self.assertFalse(result["real_admission_relaxed"])

        wrong_mime = by_id["overflow_float_text_html_wrong_mime"]
        self.assertEqual(wrong_mime["body_kind"], "non_finite_json")
        self.assertFalse(wrong_mime["strict_json"])
        self.assertFalse(wrong_mime["admitted_by_real_vod"])
        self.assertEqual(wrong_mime["real_vod"]["code"], "content_type_not_json")
        self.assertEqual(wrong_mime["real_vod"]["stage"], "json")
        self.assertEqual(wrong_mime["diagnosis"], "non_finite_json_wrong_mime")
        self.assertFalse(wrong_mime["real_admission_relaxed"])

        for literal in (b"NaN", b"Infinity", b"-Infinity", b"1e999", b"-1e999"):
            with self.subTest(literal=literal):
                body = b'{"list":[],"ratio":' + literal + b"}"
                rejected = mc.evaluate_metadata_response(
                    body,
                    "application/json",
                    case_id="non_finite_json_mime",
                )
                self.assertEqual(rejected["body_kind"], "non_finite_json")
                self.assertFalse(rejected["strict_json"])
                self.assertFalse(rejected["admitted_by_real_vod"])
                self.assertEqual(rejected["real_vod"]["code"], "json_non_finite")
                self.assertEqual(rejected["diagnosis"], "json_non_finite")

                wrong_mime_entry = mc.evaluate_metadata_response(
                    body,
                    "text/html",
                    case_id="non_finite_wrong_mime",
                )
                self.assertEqual(wrong_mime_entry["body_kind"], "non_finite_json")
                self.assertFalse(wrong_mime_entry["admitted_by_real_vod"])
                self.assertEqual(wrong_mime_entry["real_vod"]["code"], "content_type_not_json")
                self.assertEqual(wrong_mime_entry["diagnosis"], "non_finite_json_wrong_mime")

        nested = mc.evaluate_metadata_response(
            b'{"pagecount":1,"list":[{"vod_id":"1001","ratio":[1e999]}]}',
            "application/json",
            case_id="nested_non_finite_json_mime",
        )
        self.assertEqual(nested["body_kind"], "non_finite_json")
        self.assertFalse(nested["admitted_by_real_vod"])
        self.assertEqual(nested["real_vod"]["code"], "json_non_finite")

        finite = mc.evaluate_metadata_response(
            b'{"pagecount":1,"list":[],"max":1.7976931348623157e308,"small":1e-999}',
            "application/json",
            case_id="finite_json_mime",
        )
        self.assertTrue(finite["strict_json"])
        self.assertTrue(finite["admitted_by_real_vod"])
        self.assertEqual(finite["diagnosis"], "strict_json_json_mime")

        bom_json = b"\xef\xbb\xbf" + mc._SYNTHETIC_PAYLOAD_JSON
        admitted = mc.evaluate_metadata_response(
            bom_json,
            "application/json",
            case_id="bom_json_mime",
        )
        self.assertTrue(admitted["strict_json"])
        self.assertTrue(admitted["admitted_by_real_vod"])
        self.assertEqual(admitted["diagnosis"], "strict_json_json_mime")

        bom_wrong_mime = mc.evaluate_metadata_response(
            bom_json,
            "text/html",
            case_id="bom_wrong_mime",
        )
        self.assertTrue(bom_wrong_mime["strict_json"])
        self.assertFalse(bom_wrong_mime["admitted_by_real_vod"])
        self.assertEqual(bom_wrong_mime["diagnosis"], "strict_json_wrong_mime")


class RealAdmissionUnchangedTests(unittest.TestCase):
    def test_real_vod_mime_gate_and_function_identity_are_unchanged(self) -> None:
        original_is_json = rv._is_json_content_type
        original_fetch = rv.fetch_metadata_json
        original_bounded = rv._bounded_json_from_response

        mc.build_offline_report()

        self.assertIs(rv._is_json_content_type, original_is_json)
        self.assertIs(rv.fetch_metadata_json, original_fetch)
        self.assertIs(rv._bounded_json_from_response, original_bounded)

        accepted = (
            "application/json",
            "application/json; charset=utf-8",
            "text/json",
            "APPLICATION/JSON",
            "application/vnd.maccms+json",
            "application/problem+json; charset=utf-8",
        )
        rejected = (
            "text/html",
            "text/x-json",
            "application/octet-stream",
            "",
            "text/plain",
            "application/xml",
            "video/mp2t",
        )
        for value in accepted:
            self.assertTrue(rv._is_json_content_type(value), value)
        for value in rejected:
            self.assertFalse(rv._is_json_content_type(value), value)

        endpoint = rv._metadata_endpoint(mc._SYNTHETIC_METADATA_BASE)
        response = mc._SyntheticResponse(
            mc._SYNTHETIC_PAYLOAD_JSON,
            final_url=endpoint,
            content_type="text/html; charset=utf-8",
        )
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(
                mc._SYNTHETIC_METADATA_BASE,
                opener=mc._SyntheticOpener(response),
            )
        self.assertEqual((caught.exception.code, caught.exception.stage), ("content_type_not_json", "json"))
        self.assertTrue(response.closed)

        non_finite = mc._SyntheticResponse(
            b'{"list":[],"ratio":1e999}',
            final_url=endpoint,
            content_type="application/json",
        )
        with self.assertRaises(rv.MetadataRejected) as caught_non_finite:
            rv.fetch_metadata_json(
                mc._SYNTHETIC_METADATA_BASE,
                opener=mc._SyntheticOpener(non_finite),
            )
        self.assertEqual(
            (caught_non_finite.exception.code, caught_non_finite.exception.stage),
            ("json_non_finite", "json"),
        )
        self.assertTrue(non_finite.closed)

    def test_candidate_gate_requires_authorization_and_never_probes(self) -> None:
        gate = mc.evaluate_candidate_gate()
        self.assertEqual(gate["rows_initial_screen"], 1)
        self.assertEqual(gate["initial_screen_candidates"], 1)
        self.assertEqual(gate["rows_authorization_pending"], 1)
        self.assertEqual(gate["candidates_returned"], 0)
        self.assertEqual(gate["selected_for_probe"], 0)
        self.assertEqual(gate["media_probe_calls"], 0)

        model = mc._synthetic_catalog_model()
        funnel = rv._empty_funnel()
        candidates = rv._evaluate_source(
            model,
            "aa",
            dict(mc._SYNTHETIC_PAYLOAD),
            funnel,
            None,
        )
        self.assertEqual(candidates, [])
        self.assertEqual(funnel["rows_authorization_pending"], 1)
        self.assertEqual(funnel["rows_probe_eligible"], 0)

        evidence_funnel = rv._empty_funnel()
        synthetic_url = "https://cdn.aa.example/hls/master.m3u8"
        verified = rv._evaluate_source(
            model,
            "aa",
            dict(mc._SYNTHETIC_PAYLOAD),
            evidence_funnel,
            {synthetic_url: "independent-evidence-1"},
        )
        self.assertEqual(verified, [synthetic_url])
        self.assertEqual(evidence_funnel["rows_authorization_verified"], 1)
        self.assertEqual(evidence_funnel["rows_probe_eligible"], 1)

    def test_response_closed_and_body_never_returned(self) -> None:
        marker = "PRIVATE_SYNTHETIC_MARKER"
        payload = json.dumps(
            {"pagecount": 1, "list": [], "marker": marker},
            ensure_ascii=False,
        ).encode("utf-8")
        result = mc.evaluate_metadata_response(
            payload,
            "text/html",
            case_id="marker_json_wrong_mime",
        )
        serialized = json.dumps(result, ensure_ascii=False)
        self.assertNotIn(marker, serialized)
        self.assertTrue(result["real_vod"]["response_closed"])
        self.assertEqual(result["diagnosis"], "strict_json_wrong_mime")

        html = f"<!DOCTYPE html><html><body>{marker}</body></html>".encode("utf-8")
        html_result = mc.evaluate_metadata_response(
            html,
            "application/json",
            case_id="marker_html_json_mime",
        )
        html_serialized = json.dumps(html_result, ensure_ascii=False)
        self.assertNotIn(marker, html_serialized)
        self.assertTrue(html_result["real_vod"]["response_closed"])
        self.assertEqual(html_result["diagnosis"], "html_rejected")


class CliAndSourceTests(unittest.TestCase):
    def test_cli_is_offline_and_rejects_live_or_url_flags(self) -> None:
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            status = mc.main([])
        self.assertEqual(status, 0)
        report = json.loads(stdout.getvalue())
        self.assertEqual(report["schema"], mc.SCHEMA)
        self.assertEqual(report["mode"], "offline-synthetic")
        self.assertEqual(report["network_requests"], 0)
        serialized = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("://", serialized)
        self.assertNotIn(".example", serialized)

        compact_stdout = io.StringIO()
        with contextlib.redirect_stdout(compact_stdout):
            compact_status = mc.main(["--compact"])
        self.assertEqual(compact_status, 0)
        compact_text = compact_stdout.getvalue().strip()
        self.assertNotIn("\n", compact_text)
        self.assertEqual(json.loads(compact_text)["network_requests"], 0)

        for flag_args in (
            ["--run-live"],
            ["--url", "https://api.aa.example/api.php/provide/vod/"],
            ["--proxy", "http://proxy.invalid.example:1"],
        ):
            with self.subTest(flags=flag_args):
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    with self.assertRaises(SystemExit) as caught:
                        mc.main(flag_args)
                self.assertEqual(caught.exception.code, 2)
                self.assertEqual(stderr.getvalue().strip() != "", True)

    def test_module_imports_and_source_stay_offline(self) -> None:
        source_path = SCRIPT_DIR / "metadata_compat.py"
        source = source_path.read_text(encoding="utf-8")
        tree = ast.parse(source)
        imports: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imports.add(alias.name)
            elif isinstance(node, ast.ImportFrom):
                if node.module:
                    imports.add(node.module)
        self.assertEqual(
            imports,
            {
                "__future__",
                "argparse",
                "io",
                "json",
                "math",
                "collections",
                "datetime",
                "pathlib",
                "re",
                "sys",
                "typing",
                "real_vod",
            },
        )
        self.assertIn("import real_vod as rv", source)
        self.assertIn("rv.fetch_metadata_json", source)
        self.assertIn("rv._is_json_content_type", source)
        self.assertNotIn("--run-live", source)
        for forbidden in (
            "urllib.request",
            "urlopen",
            "build_opener",
            "import socket",
            "import ssl",
            "http.client",
            "real_browser",
            "subprocess",
        ):
            self.assertNotIn(forbidden, source)
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                self.assertNotIn(node.func.id, {"eval", "exec", "compile", "__import__"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
