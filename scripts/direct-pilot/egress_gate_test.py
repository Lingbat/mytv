#!/usr/bin/env python3
"""Synthetic offline tests for scripts/direct-pilot/egress_gate.py.

Every test is local and deterministic. No network module is imported, no
browser is launched, and no account or deployment configuration is read.
"""

from __future__ import annotations

import ast
import contextlib
import copy
import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import egress_gate as gate


def cloud_layer(expected_blocked: int = 0) -> dict:
    return {
        "measurement": "complete",
        "media": {"requests": 0, "bytes": 0},
        "blocked": {"expected": expected_blocked, "unexpected": 0},
        "counter_self_test": {"requests": 1, "bytes": 256},
    }


def strict_client_layer() -> dict:
    return {
        "measurement": "complete",
        "media": {"requests": 4, "bytes": 65536},
        "direct": {"requests": 4, "bytes": 65536},
        "origin_observed": {"requests": 4, "bytes": 65536},
        "legacy_proxy": {"requests": 0, "bytes": 0},
        "blocked": {"unexpected": 0},
        "runtime": {
            "real_chrome": True,
            "isolated_profile": True,
            "anonymous": True,
            "public_https_only": True,
            "approved_public_anonymous_https": True,
            "tls_verification": "enabled",
            "custom_headers": False,
            "credentials_or_cookies": False,
            "unapproved_redirects": 0,
        },
    }


def rollback_client_layer() -> dict:
    return {
        "measurement": "complete",
        "media": {"requests": 0, "bytes": 0},
        "legacy_proxy": {"requests": 0, "bytes": 0},
        "automatic_fallback": {"requests": 0, "bytes": 0},
        "strict_plans_issued": 0,
        "user_notice_shown": True,
    }


def base_packet() -> dict:
    return {
        "schema": gate.SCHEMA,
        "strict_window": {
            "window_id": "strict-synthetic-01",
            "environment": "isolated",
            "source_alias": "bilibili",
            "source_revision": "r1",
            "pilot_group": "bilibili-strict",
            "policy": "strict-direct",
            "build_revision": "build-synthetic-1",
            "config_revision": "config-synthetic-1",
            "coverage": {
                "all_outbound_entrypoints_classified": True,
                "window_clock_verified": True,
                "telemetry_redacted": True,
            },
            "playback": {"observed": True, "sustained": True},
            "layers": {
                "worker": cloud_layer(expected_blocked=1),
                "bridge": cloud_layer(),
                "resolver": cloud_layer(),
                "hghub": cloud_layer(),
                "ecs": cloud_layer(),
                "client": strict_client_layer(),
            },
        },
        "legacy_control": {
            "window_id": "legacy-synthetic-01",
            "environment": "isolated",
            "policy": "legacy-proxy",
            "measurement": "complete",
            "media": {"requests": 2, "bytes": 8192},
            "client_received": {"requests": 2, "bytes": 8192},
            "independent_switch_verified": True,
            "auto_fallback_from_strict": False,
            "claimed_strict": False,
        },
        "rollback_drill": {
            "drill_id": "rollback-synthetic-01",
            "environment": "isolated",
            "trigger": "strict_session_violation",
            "measurement": "complete",
            "rollback_target_verified": True,
            "bindings_verified": True,
            "sw_cache_versions_checked": True,
            "deny_path_verified": True,
            "database_restore_performed": False,
            "strict_group_disabled": True,
            "new_strict_plans_issued": 0,
            "automatic_legacy_fallback": {"requests": 0, "bytes": 0},
            "rolled_back_artifact_defaults_to_proxy": True,
            "network_deny_retained": True,
            "network_deny_probe": {"attempts": 2, "blocked_before_egress": 2},
            "user_result": "unavailable",
            "layers": {
                "worker": cloud_layer(expected_blocked=1),
                "bridge": cloud_layer(),
                "resolver": cloud_layer(),
                "hghub": cloud_layer(),
                "ecs": cloud_layer(),
                "client": rollback_client_layer(),
            },
        },
    }


def codes(result: dict, field: str = "reasons") -> set[str]:
    if field == "reasons":
        return set(result["reasons"])
    return {item["code"] for item in result[field]}


class PassPathTests(unittest.TestCase):
    def test_synthetic_packet_passes_and_reports_six_layers(self) -> None:
        result = gate.evaluate_evidence(base_packet())
        self.assertEqual(result["decision"], "pass")
        self.assertEqual(result["reasons"], [])
        self.assertEqual(result["unknowns"], [])
        self.assertEqual(result["violations"], [])
        self.assertEqual(result["strict"]["source_alias"], "bilibili")
        self.assertEqual(
            set(result["strict"]["layers"]),
            {"worker", "bridge", "resolver", "hghub", "ecs", "client"},
        )
        for layer in gate.CLOUD_LAYERS:
            reading = result["strict"]["layers"][layer]
            self.assertTrue(reading["measured"])
            self.assertEqual(reading["media_requests"], 0)
            self.assertEqual(reading["media_bytes"], 0)
        client = result["strict"]["layers"]["client"]
        self.assertEqual(client["media_requests"], 4)
        self.assertEqual(client["media_bytes"], 65536)
        self.assertEqual(client["direct_requests"], 4)
        self.assertEqual(client["origin_observed_requests"], 4)
        self.assertEqual(client["legacy_proxy_requests"], 0)

        legacy = result["legacy_control"]
        self.assertTrue(legacy["measured"])
        self.assertEqual(legacy["media_requests"], 2)
        self.assertEqual(legacy["client_received_bytes"], 8192)
        self.assertTrue(legacy["isolated_from_strict"])
        self.assertTrue(legacy["excluded_from_strict"])

        rollback = result["rollback"]
        self.assertTrue(rollback["measured"])
        self.assertTrue(rollback["strict_group_disabled"])
        self.assertEqual(rollback["new_strict_plans_issued"], 0)
        self.assertTrue(rollback["network_deny_retained"])
        self.assertEqual(rollback["deny_probe_attempts"], 2)
        self.assertEqual(rollback["deny_probe_blocked_before_egress"], 2)
        self.assertFalse(rollback["database_restore_performed"])
        self.assertEqual(rollback["layers"]["worker"]["media_bytes"], 0)
        self.assertEqual(rollback["layers"]["client"]["media_requests"], 0)
        self.assertEqual(rollback["layers"]["client"]["legacy_proxy_requests"], 0)


class MeasurementGateTests(unittest.TestCase):
    def test_each_required_layer_missing_is_unknown_and_rejected(self) -> None:
        for layer in gate.REQUIRED_LAYERS:
            with self.subTest(layer=layer):
                packet = base_packet()
                del packet["strict_window"]["layers"][layer]
                result = gate.evaluate_evidence(packet)
                self.assertEqual(result["decision"], "reject")
                self.assertIn(
                    {"section": "strict", "layer": layer, "code": "measurement_missing"},
                    result["unknowns"],
                )
                reading = result["strict"]["layers"][layer]
                self.assertFalse(reading["measured"])
                self.assertIsNone(reading["media_requests"])
                self.assertIsNone(reading["media_bytes"])

    def test_null_missing_and_partial_measurements_are_not_zero(self) -> None:
        packet = base_packet()
        packet["strict_window"]["layers"]["worker"]["media"]["requests"] = None
        packet["strict_window"]["layers"]["bridge"]["media"].pop("bytes")
        packet["strict_window"]["layers"]["resolver"]["measurement"] = "partial"
        packet["strict_window"]["layers"]["client"]["media"]["bytes"] = None
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("measurement_missing", codes(result, "unknowns"))
        self.assertIn("measurement_incomplete", codes(result, "unknowns"))
        self.assertIsNone(result["strict"]["layers"]["worker"]["media_requests"])
        self.assertIsNone(result["strict"]["layers"]["bridge"]["media_bytes"])
        self.assertFalse(result["strict"]["layers"]["resolver"]["measured"])
        self.assertIsNone(result["strict"]["layers"]["client"]["media_bytes"])

    def test_wrong_count_types_are_unknown_not_numeric(self) -> None:
        for bad_value in (False, True, "0", 0.0):
            with self.subTest(bad_value=bad_value):
                packet = base_packet()
                packet["strict_window"]["layers"]["worker"]["media"]["requests"] = bad_value
                result = gate.evaluate_evidence(packet)
                self.assertEqual(result["decision"], "reject")
                self.assertIn("measurement_invalid", codes(result, "unknowns"))
                self.assertIsNone(result["strict"]["layers"]["worker"]["media_requests"])

    def test_negative_count_is_rejected(self) -> None:
        packet = base_packet()
        packet["strict_window"]["layers"]["ecs"]["media"]["bytes"] = -1
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "strict", "layer": "ecs", "code": "negative_count"},
            result["violations"],
        )

    def test_zero_byte_probe_and_nonzero_bytes_are_both_rejected(self) -> None:
        cases = (
            ("worker", {"requests": 1, "bytes": 0}),
            ("bridge", {"requests": 0, "bytes": 1}),
            ("resolver", {"requests": 1, "bytes": 1}),
            ("hghub", {"requests": 1, "bytes": 0}),
            ("ecs", {"requests": 0, "bytes": 16}),
        )
        for layer, media in cases:
            with self.subTest(layer=layer, media=media):
                packet = base_packet()
                packet["strict_window"]["layers"][layer]["media"] = media
                result = gate.evaluate_evidence(packet)
                self.assertEqual(result["decision"], "reject")
                self.assertIn(
                    {"section": "strict", "layer": layer, "code": "cloud_media_egress"},
                    result["violations"],
                )

    def test_expected_blocked_is_reported_and_unexpected_block_is_rejected(self) -> None:
        packet = base_packet()
        packet["strict_window"]["layers"]["worker"]["blocked"]["expected"] = 3
        passed = gate.evaluate_evidence(packet)
        self.assertEqual(passed["decision"], "pass")
        self.assertEqual(
            passed["strict"]["layers"]["worker"]["expected_blocked_attempts"], 3
        )

        packet = base_packet()
        packet["strict_window"]["layers"]["bridge"]["blocked"]["unexpected"] = 1
        rejected = gate.evaluate_evidence(packet)
        self.assertEqual(rejected["decision"], "reject")
        self.assertIn(
            {"section": "strict", "layer": "bridge", "code": "unexpected_cloud_block"},
            rejected["violations"],
        )

    def test_at_least_one_expected_block_probe_is_required(self) -> None:
        packet = base_packet()
        packet["strict_window"]["layers"]["worker"]["blocked"]["expected"] = 0
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "strict", "layer": None, "code": "blocked_path_not_tested"},
            result["violations"],
        )

    def test_counter_self_test_must_prove_growth_and_be_present(self) -> None:
        packet = base_packet()
        packet["strict_window"]["layers"]["resolver"]["counter_self_test"] = {
            "requests": 0,
            "bytes": 256,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "strict", "layer": "resolver", "code": "counter_growth_unverified"},
            result["violations"],
        )

        packet = base_packet()
        del packet["strict_window"]["layers"]["hghub"]["counter_self_test"]
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "strict", "layer": "hghub", "code": "measurement_missing"},
            result["unknowns"],
        )

    def test_coverage_playback_policy_and_environment_gates(self) -> None:
        cases = (
            (
                lambda p: p["strict_window"]["coverage"].__setitem__(
                    "all_outbound_entrypoints_classified", False
                ),
                "outbound_coverage_unproven",
            ),
            (
                lambda p: p["strict_window"]["coverage"].__setitem__(
                    "window_clock_verified", False
                ),
                "window_clock_unverified",
            ),
            (
                lambda p: p["strict_window"]["coverage"].__setitem__(
                    "telemetry_redacted", False
                ),
                "telemetry_not_redacted",
            ),
            (
                lambda p: p["strict_window"]["playback"].__setitem__("observed", False),
                "playback_not_observed",
            ),
            (
                lambda p: p["strict_window"]["playback"].__setitem__("sustained", False),
                "sustained_playback_unproven",
            ),
            (
                lambda p: p["strict_window"].__setitem__("policy", "legacy-proxy"),
                "policy_not_strict_direct",
            ),
            (
                lambda p: p["strict_window"].__setitem__("environment", "production"),
                "non_isolated_environment",
            ),
            (
                lambda p: p["strict_window"].__setitem__("source_alias", "other"),
                "unsupported_pilot_source",
            ),
        )
        for mutate, expected_code in cases:
            with self.subTest(code=expected_code):
                packet = base_packet()
                mutate(packet)
                result = gate.evaluate_evidence(packet)
                self.assertEqual(result["decision"], "reject")
                self.assertIn(expected_code, codes(result))


class ClientLayerTests(unittest.TestCase):
    def test_client_must_observe_positive_direct_traffic(self) -> None:
        packet = base_packet()
        client = packet["strict_window"]["layers"]["client"]
        client["media"] = {"requests": 0, "bytes": 0}
        client["direct"] = {"requests": 0, "bytes": 0}
        client["origin_observed"] = {"requests": 0, "bytes": 0}
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "strict", "layer": "client", "code": "client_direct_traffic_missing"},
            result["violations"],
        )

    def test_client_direct_and_origin_attribution_must_match(self) -> None:
        packet = base_packet()
        packet["strict_window"]["layers"]["client"]["direct"]["bytes"] = 60000
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("client_not_direct_only", codes(result))

        packet = base_packet()
        packet["strict_window"]["layers"]["client"]["origin_observed"]["requests"] = 3
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("origin_attribution_mismatch", codes(result))

    def test_client_legacy_proxy_and_unexpected_block_rejected(self) -> None:
        packet = base_packet()
        packet["strict_window"]["layers"]["client"]["legacy_proxy"] = {
            "requests": 1,
            "bytes": 0,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("client_legacy_proxy_used", codes(result))

        packet = base_packet()
        packet["strict_window"]["layers"]["client"]["blocked"]["unexpected"] = 1
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("unexpected_client_block", codes(result))

    def test_client_runtime_constraints(self) -> None:
        cases = (
            ("real_chrome", False, "not_real_chrome"),
            ("isolated_profile", False, "profile_not_isolated"),
            ("anonymous", False, "not_anonymous"),
            ("public_https_only", False, "media_not_public_anonymous_https"),
            (
                "approved_public_anonymous_https",
                False,
                "media_not_approved_public_anonymous_https",
            ),
            ("tls_verification", "ignored", "tls_verification_not_enabled"),
            ("custom_headers", True, "custom_headers_present"),
            ("credentials_or_cookies", True, "credentials_or_cookies_present"),
            ("unapproved_redirects", 1, "unapproved_redirect_observed"),
        )
        for field, value, expected_code in cases:
            with self.subTest(field=field):
                packet = base_packet()
                packet["strict_window"]["layers"]["client"]["runtime"][field] = value
                result = gate.evaluate_evidence(packet)
                self.assertEqual(result["decision"], "reject")
                self.assertIn(expected_code, codes(result))

    def test_missing_runtime_measurement_is_unknown(self) -> None:
        packet = base_packet()
        del packet["strict_window"]["layers"]["client"]["runtime"]
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "strict", "layer": "client", "code": "measurement_missing"},
            result["unknowns"],
        )


class LegacyControlTests(unittest.TestCase):
    def test_legacy_control_is_required_and_must_be_exercised(self) -> None:
        packet = base_packet()
        del packet["legacy_control"]
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_control_missing", codes(result, "unknowns"))

        packet = base_packet()
        packet["legacy_control"]["media"] = {"requests": 0, "bytes": 0}
        packet["legacy_control"]["client_received"] = {"requests": 0, "bytes": 0}
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_control_not_exercised", codes(result))

    def test_legacy_control_must_be_isolated_and_not_claimed_strict(self) -> None:
        packet = base_packet()
        packet["legacy_control"]["window_id"] = "strict-synthetic-01"
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_control_not_isolated", codes(result))

        packet = base_packet()
        packet["legacy_control"]["claimed_strict"] = True
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_claimed_as_strict", codes(result))

        packet = base_packet()
        packet["legacy_control"]["auto_fallback_from_strict"] = True
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_auto_fallback", codes(result))

    def test_legacy_control_requires_independent_switch_and_matching_bytes(self) -> None:
        packet = base_packet()
        packet["legacy_control"]["independent_switch_verified"] = False
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_switch_not_verified", codes(result))

        packet = base_packet()
        packet["legacy_control"]["client_received"]["bytes"] = 4096
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_path_mismatch", codes(result))

    def test_legacy_control_policy_and_measurement_are_forced(self) -> None:
        packet = base_packet()
        packet["legacy_control"]["policy"] = "strict-direct"
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("legacy_policy_invalid", codes(result))

        packet = base_packet()
        packet["legacy_control"]["measurement"] = "missing"
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("measurement_incomplete", codes(result, "unknowns"))


class RollbackTests(unittest.TestCase):
    def test_rollback_requires_disable_no_fallback_and_boundary_checks(self) -> None:
        cases = (
            ("strict_group_disabled", False, "strict_group_not_disabled"),
            ("new_strict_plans_issued", 1, "new_strict_plans_after_rollback"),
            ("database_restore_performed", True, "database_restore_out_of_scope"),
            ("rollback_target_verified", False, "rollback_target_unverified"),
            ("bindings_verified", False, "bindings_unverified"),
            ("sw_cache_versions_checked", False, "sw_cache_unverified"),
            ("deny_path_verified", False, "deny_path_unverified"),
        )
        for field, value, expected_code in cases:
            with self.subTest(field=field):
                packet = base_packet()
                packet["rollback_drill"][field] = value
                result = gate.evaluate_evidence(packet)
                self.assertEqual(result["decision"], "reject")
                self.assertIn(expected_code, codes(result))

    def test_rollback_automatic_fallback_is_rejected(self) -> None:
        packet = base_packet()
        packet["rollback_drill"]["automatic_legacy_fallback"] = {
            "requests": 1,
            "bytes": 0,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("automatic_legacy_fallback_observed", codes(result))

    def test_proxy_default_rollback_requires_retained_network_deny(self) -> None:
        packet = base_packet()
        packet["rollback_drill"]["network_deny_retained"] = False
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("proxy_default_rollback_without_network_deny", codes(result))

        packet = base_packet()
        packet["rollback_drill"]["rolled_back_artifact_defaults_to_proxy"] = False
        packet["rollback_drill"]["network_deny_retained"] = False
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("network_deny_released", codes(result))

    def test_rollback_deny_probe_must_block_before_egress(self) -> None:
        packet = base_packet()
        packet["rollback_drill"]["network_deny_probe"] = {
            "attempts": 0,
            "blocked_before_egress": 0,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("deny_probe_missing", codes(result))

        packet = base_packet()
        packet["rollback_drill"]["network_deny_probe"] = {
            "attempts": 2,
            "blocked_before_egress": 1,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("deny_probe_not_blocked", codes(result))

    def test_rollback_layer_measurements_are_required(self) -> None:
        for layer in gate.REQUIRED_LAYERS:
            with self.subTest(layer=layer):
                packet = base_packet()
                del packet["rollback_drill"]["layers"][layer]
                result = gate.evaluate_evidence(packet)
                self.assertEqual(result["decision"], "reject")
                self.assertIn(
                    {"section": "rollback", "layer": layer, "code": "measurement_missing"},
                    result["unknowns"],
                )
                self.assertFalse(result["rollback"]["layers"][layer]["measured"])

    def test_rollback_cloud_and_client_media_are_zero(self) -> None:
        packet = base_packet()
        packet["rollback_drill"]["layers"]["ecs"]["media"]["bytes"] = 1
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "rollback", "layer": "ecs", "code": "cloud_media_egress"},
            result["violations"],
        )

        packet = base_packet()
        packet["rollback_drill"]["layers"]["client"]["media"] = {
            "requests": 1,
            "bytes": 0,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("rollback_client_media_egress", codes(result))

    def test_rollback_client_legacy_and_auto_fallback_are_zero(self) -> None:
        packet = base_packet()
        packet["rollback_drill"]["layers"]["client"]["legacy_proxy"] = {
            "requests": 1,
            "bytes": 0,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("rollback_client_legacy_proxy", codes(result))

        packet = base_packet()
        packet["rollback_drill"]["layers"]["client"]["automatic_fallback"] = {
            "requests": 1,
            "bytes": 0,
        }
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("rollback_client_auto_fallback", codes(result))

    def test_rollback_notice_plans_result_and_trigger(self) -> None:
        packet = base_packet()
        packet["rollback_drill"]["layers"]["client"]["user_notice_shown"] = False
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("rollback_notice_missing", codes(result))

        packet = base_packet()
        packet["rollback_drill"]["layers"]["client"]["strict_plans_issued"] = 1
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("new_strict_plans_after_rollback", codes(result))

        packet = base_packet()
        packet["rollback_drill"]["user_result"] = "auto_legacy"
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("invalid_user_result", codes(result))

        packet = base_packet()
        packet["rollback_drill"]["trigger"] = "unknown"
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("invalid_rollback_trigger", codes(result))

        packet = base_packet()
        del packet["rollback_drill"]
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("rollback_drill_missing", codes(result, "unknowns"))


class SanitizationAndOfflineTests(unittest.TestCase):
    def test_extra_fields_are_rejected_and_never_echoed(self) -> None:
        packet = base_packet()
        packet["headers"] = {"Cookie": "synthetic-secret-marker"}
        packet["strict_window"]["layers"]["worker"]["url"] = "synthetic-address-marker"
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn(
            {"section": "input", "layer": None, "code": "unexpected_field"},
            result["violations"],
        )
        self.assertIn(
            {"section": "strict", "layer": "worker", "code": "unexpected_field"},
            result["violations"],
        )
        rendered = json.dumps(result, ensure_ascii=False)
        self.assertNotIn("synthetic-secret-marker", rendered)
        self.assertNotIn("synthetic-address-marker", rendered)
        self.assertNotIn("Cookie", rendered)

    def test_invalid_metadata_is_not_echoed(self) -> None:
        packet = base_packet()
        marker = "synthetic-private-marker"
        packet["strict_window"]["source_alias"] = marker
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("unsupported_pilot_source", codes(result))
        self.assertNotIn(marker, json.dumps(result, ensure_ascii=False))

    def test_non_object_and_wrong_schema_are_rejected(self) -> None:
        for value in (None, [], "synthetic"):
            with self.subTest(value=value):
                result = gate.evaluate_evidence(value)
                self.assertEqual(result["decision"], "reject")
                self.assertIn("evidence_not_object", codes(result, "unknowns"))

        packet = base_packet()
        packet["schema"] = "mytv.egress-gate.v0"
        result = gate.evaluate_evidence(packet)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("schema_unsupported", codes(result))

    def test_script_and_doc_have_no_network_imports_or_address_literals(self) -> None:
        script_path = Path(gate.__file__).resolve()
        source = script_path.read_text("utf-8")
        tree = ast.parse(source)
        imported: list[str] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.append(node.module)
        forbidden = {
            "aiohttp",
            "ftplib",
            "http",
            "httpx",
            "requests",
            "socket",
            "subprocess",
            "telnetlib",
            "urllib.request",
        }
        for module in imported:
            self.assertNotIn(module, forbidden)
            self.assertFalse(module.startswith("http."))
            self.assertFalse(module.startswith("socket."))
            self.assertFalse(module.startswith("urllib."))
        self.assertIsNone(re.search(r"https?://", source))

        doc_path = script_path.with_name("EGRESS_GATE.md")
        self.assertTrue(doc_path.is_file())
        doc = doc_path.read_text("utf-8")
        self.assertIsNone(re.search(r"https?://", doc))

    def test_cli_exit_codes_and_json_output_are_offline(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            good = root / "good.json"
            bad = root / "bad.json"
            invalid = root / "invalid.json"
            good.write_text(json.dumps(base_packet()), encoding="utf-8")
            rejected = base_packet()
            rejected["strict_window"]["layers"]["worker"]["media"]["requests"] = 1
            bad.write_text(json.dumps(rejected), encoding="utf-8")
            invalid.write_text("{not-json", encoding="utf-8")

            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                exit_code = gate.main(["--evidence", str(good)])
            self.assertEqual(exit_code, 0)
            self.assertEqual(json.loads(stdout.getvalue())["decision"], "pass")

            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                exit_code = gate.main(["--evidence", str(bad)])
            self.assertEqual(exit_code, 1)
            decoded = json.loads(stdout.getvalue())
            self.assertEqual(decoded["decision"], "reject")
            self.assertIn("cloud_media_egress", codes(decoded))

            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                exit_code = gate.main(["--evidence", str(invalid)])
            self.assertEqual(exit_code, 2)
            self.assertEqual(json.loads(stdout.getvalue())["decision"], "error")

            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                exit_code = gate.main(["--evidence", str(root / "missing.json")])
            self.assertEqual(exit_code, 2)
            self.assertEqual(json.loads(stdout.getvalue())["reasons"], ["input_unreadable"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
