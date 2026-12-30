#!/usr/bin/env python3
"""Offline tests for scripts/direct-pilot/coverage_compare.py.

All tests are local, deterministic and side-effect free.  They do not import
network/browser modules, launch a player, contact a media source, read account
configuration or modify the repository.
"""

from __future__ import annotations

import ast
import contextlib
import io
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import coverage_compare as cc
import matrix  # type: ignore


ROOT = Path(__file__).resolve().parents[2]
W1 = ("2026-12-30T03:00:00Z", "2026-12-30T05:00:00Z")
W2 = ("2026-12-30T05:00:00Z", "2026-12-30T07:00:00Z")


def record(
    record_id: str,
    path: str,
    *,
    source_id: str = "pilot-r1",
    terminal_id: str = "desktop-mse",
    window: tuple[str, str] = W1,
    network: str | None = "net-a",
    start_mode: str | None = "cold",
    outcome: str | None = "passed",
    first_frame: str | None = "present",
    **extra: object,
) -> dict:
    item: dict = {
        "record_id": record_id,
        "path": path,
        "source_id": source_id,
        "terminal_id": terminal_id,
        "window_start": window[0],
        "window_end": window[1],
    }
    if network is not None:
        item["network"] = network
    if start_mode is not None:
        item["start_mode"] = start_mode
    if outcome is not None:
        item["outcome"] = outcome
    if first_frame is not None:
        item["first_frame"] = first_frame
    item.update(extra)
    return item


def packet(*records: dict) -> dict:
    return {"schema": cc.INPUT_SCHEMA, "records": list(records)}


def row_for(report: dict, source_id: str, terminal_id: str) -> dict:
    for row in report["rows"]:
        if row["source_id"] == source_id and row["terminal_id"] == terminal_id:
            return row
    raise AssertionError(f"row missing: {source_id}/{terminal_id}")


class CoverageCompareTest(unittest.TestCase):
    def test_matrix_row_space_is_fixed_40_and_reused(self) -> None:
        self.assertEqual(matrix.FIXED_DENOMINATOR, 40)
        self.assertEqual(len(cc.MATRIX_GROUPS), 40)
        self.assertEqual(len(cc.GROUP_BY_IDS), 40)
        report = cc.synthetic_report()
        self.assertEqual(report["fixed_matrix_denominator"], 40)
        self.assertEqual(len(report["rows"]), 40)
        self.assertEqual(report["key_dimensions"], list(matrix.KEY_DIMENSIONS))
        self.assertEqual(report["network_groups"], ["net-a", "net-b", "net-c"])
        self.assertEqual(report["start_modes"], ["cold", "warm"])
        keys = [row["row_key"] for row in report["rows"]]
        self.assertEqual(len(set(keys)), 40)
        expected = {
            "|".join(
                (
                    source.source_version,
                    source.content_entry,
                    terminal.device_family,
                    terminal.playback_engine,
                )
            )
            for source in matrix.SOURCE_ROWS
            for terminal in matrix.TERMINALS
        }
        self.assertEqual(set(keys), expected)

    def test_current_report_separates_sustained_coverage_and_startup_rate(self) -> None:
        now = datetime(2026, 12, 30, 4, 0, 0, tzinfo=timezone.utc)
        report = cc.current_report(ROOT, now=now, ttl_hours=24.0)
        self.assertEqual(report["validation"], "ok")
        self.assertEqual(report["load_errors"], [])
        self.assertEqual(report["fixed_matrix_denominator"], 40)
        self.assertEqual(len(report["rows"]), 40)
        summary = report["summary"]
        self.assertEqual(
            summary["matrix"]["status_counts"],
            {"passed": 0, "partial": 2, "blocked": 1, "failed": 0, "unknown": 37},
        )
        self.assertEqual(summary["matrix"]["direct"]["sample_covered"], 3)
        self.assertEqual(summary["matrix"]["legacy"]["sampled"], 0)
        self.assertEqual(summary["matrix"]["legacy"]["unknown"], 40)
        self.assertEqual(
            summary["sustained_playback_coverage"],
            {"denominator_rows": 40, "passed_rows": 0, "coverage_pct": 0.0},
        )
        self.assertFalse(summary["first_frame_startup"]["evidence_present"])
        self.assertIsNone(summary["first_frame_startup"]["success_rate_pct"])
        self.assertIn("first_frame_evidence_missing", summary["first_frame_startup"]["reason_codes"])
        self.assertFalse(summary["user_cancellations"]["reported"])
        self.assertIsNone(summary["user_cancellations"]["count"])
        self.assertEqual(summary["row_comparability_counts"]["unknown"], 40)
        self.assertEqual(summary["reason_counts"]["legacy_measurement_missing"], 40)
        self.assertEqual(summary["reason_counts"]["strict_measurement_missing"], 37)
        self.assertEqual(summary["reason_counts"]["comparability_context_missing"], 40)
        self.assertEqual(summary["reason_counts"]["first_frame_evidence_missing"], 40)

        pilot = row_for(report, "pilot-r1", "desktop-mse")
        self.assertEqual(pilot["strict"]["status"], "partial")
        self.assertTrue(pilot["strict"]["measurement_present"])
        self.assertEqual(
            pilot["strict"]["samples"],
            {"fixed": 6, "recorded": 5, "passed": 5, "blocked": 0, "failed": 0, "exited": 0, "unrecorded": 1},
        )
        self.assertEqual(pilot["strict"]["sample_pass_pct_registered"], 83.3)
        self.assertEqual(pilot["strict"]["sample_pass_pct_recorded"], 100.0)
        self.assertFalse(pilot["strict"]["sustained_playback_covered"])
        self.assertIsNone(pilot["strict"]["valid_start_denominator"])
        self.assertIsNone(pilot["strict"]["user_cancelled"])
        self.assertFalse(pilot["strict"]["first_frame_evidence_present"])
        self.assertIsNone(pilot["strict"]["first_frame_startup_success_rate_pct"])
        self.assertEqual(pilot["legacy"]["status"], "unknown")
        self.assertFalse(pilot["legacy"]["measurement_present"])
        self.assertEqual(pilot["comparison"]["comparability"], "unknown")
        self.assertIn("legacy_measurement_missing", pilot["comparison"]["reason_codes"])
        self.assertIn("first_frame_evidence_missing", pilot["comparison"]["reason_codes"])
        self.assertIsNone(pilot["comparison"]["sustained_success_delta_pp"])
        self.assertIsNone(pilot["comparison"]["first_frame_startup_delta_pp"])

        live = row_for(report, "live-public", "desktop-mse")
        self.assertEqual(live["strict"]["status"], "unknown")
        self.assertEqual(live["strict"]["stored_status"], "partial")
        self.assertEqual(live["strict"]["reason_code"], "evidence_time_unknown")
        self.assertFalse(live["strict"]["measurement_present"])
        self.assertFalse(live["strict"]["sustained_playback_covered"])

        serialized = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("evidence", report["rows"][0])
        self.assertNotIn("REAL_CHAIN", serialized)
        self.assertNotIn("REAL_AUDIO", serialized)
        self.assertNotIn("http://", serialized)
        self.assertNotIn("https://", serialized)

    def test_current_report_missing_records_keep_fixed_denominator_unknown(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            report = cc.current_report(
                Path(temporary),
                now=datetime(2026, 12, 30, 4, 0, 0, tzinfo=timezone.utc),
            )
        self.assertEqual(report["fixed_matrix_denominator"], 40)
        self.assertEqual(len(report["rows"]), 40)
        self.assertEqual(report["summary"]["matrix"]["direct"]["unknown"], 40)
        self.assertEqual(report["summary"]["matrix"]["legacy"]["unknown"], 40)
        self.assertEqual(report["summary"]["sustained_playback_coverage"]["passed_rows"], 0)
        self.assertIsNone(report["summary"]["first_frame_startup"]["success_rate_pct"])
        self.assertTrue(report["load_errors"])
        self.assertTrue(all(not row["strict"]["measurement_present"] for row in report["rows"]))

    def test_synthetic_comparison_expected_values(self) -> None:
        report = cc.synthetic_report()
        self.assertEqual(report["validation"], "ok")
        self.assertEqual(report["mode"], "synthetic-comparison")
        self.assertFalse(report["method"]["real_dual_playback"])
        self.assertFalse(report["method"]["real_playback"])
        self.assertEqual(report["dedup"]["input_records"], 20)
        self.assertEqual(report["dedup"]["unique_records"], 19)
        self.assertEqual(report["dedup"]["duplicates_dropped"], 1)
        summary = report["summary"]
        self.assertEqual(
            summary["row_comparability_counts"],
            {"comparable": 2, "partial": 0, "incomparable": 3, "unknown": 35},
        )
        self.assertEqual(
            summary["stratum_comparability_counts"],
            {"comparable": 3, "incomparable": 6, "unknown": 2},
        )
        self.assertEqual(
            summary["sustained_playback_coverage"],
            {
                "denominator_rows": 40,
                "strict": {"covered_rows": 6, "coverage_pct": 15.0},
                "legacy": {"covered_rows": 6, "coverage_pct": 15.0},
            },
        )
        strict = summary["strict"]
        self.assertEqual(strict["recorded_attempts"], 10)
        self.assertEqual(strict["user_cancelled"], 1)
        self.assertEqual(strict["valid_start_denominator"], 9)
        self.assertEqual((strict["passed"], strict["failed"]), (8, 1))
        self.assertEqual(strict["sustained_success_rate_pct"], 88.9)
        self.assertEqual(strict["first_frame_evidence_attempts"], 8)
        self.assertEqual(
            (strict["first_frame_present"], strict["first_frame_absent"], strict["first_frame_unknown"]),
            (7, 1, 1),
        )
        self.assertIsNone(strict["first_frame_startup_success_rate_pct"])
        self.assertEqual(strict["first_frame_startup_bounds_pct"], [77.8, 88.9])
        self.assertEqual(strict["startup_measurement_state"], "partial")

        legacy = summary["legacy"]
        self.assertEqual(legacy["recorded_attempts"], 9)
        self.assertEqual(legacy["user_cancelled"], 1)
        self.assertEqual(legacy["valid_start_denominator"], 8)
        self.assertEqual((legacy["passed"], legacy["failed"]), (7, 1))
        self.assertEqual(legacy["sustained_success_rate_pct"], 87.5)
        self.assertEqual(legacy["first_frame_startup_success_rate_pct"], 75.0)
        self.assertEqual(legacy["startup_measurement_state"], "known")

        pilot = row_for(report, "pilot-r1", "desktop-mse")
        self.assertEqual(pilot["comparison"]["comparability"], "comparable")
        self.assertEqual(pilot["comparison"]["measurement_state"], "known")
        cold = next(item for item in pilot["strata"] if item["start_mode"] == "cold")
        warm = next(item for item in pilot["strata"] if item["start_mode"] == "warm")
        self.assertTrue(all(item["network"] == "net-a" for item in pilot["strata"]))
        self.assertEqual(cold["comparability"], "comparable")
        self.assertEqual(cold["strict"]["recorded_attempts"], 4)
        self.assertEqual(cold["strict"]["user_cancelled"], 1)
        self.assertEqual(cold["strict"]["valid_start_denominator"], 3)
        self.assertEqual(cold["strict"]["sustained_success_rate_pct"], 66.7)
        self.assertEqual(cold["strict"]["first_frame_startup_success_rate_pct"], 66.7)
        self.assertEqual(cold["legacy"]["recorded_attempts"], 3)
        self.assertEqual(cold["legacy"]["user_cancelled"], 1)
        self.assertEqual(cold["legacy"]["valid_start_denominator"], 2)
        self.assertEqual(cold["legacy"]["sustained_success_rate_pct"], 50.0)
        self.assertEqual(cold["legacy"]["first_frame_startup_success_rate_pct"], 0.0)
        self.assertEqual(cold["sustained_success_delta_pp"], 16.7)
        self.assertEqual(cold["first_frame_startup_delta_pp"], 66.7)
        self.assertEqual(warm["sustained_success_delta_pp"], 0.0)
        self.assertEqual(warm["first_frame_startup_delta_pp"], 0.0)
        self.assertEqual(len(pilot["strata"]), 2)

        maccms = row_for(report, "maccms", "desktop-mse")
        maccms_stratum = maccms["strata"][0]
        self.assertEqual(maccms_stratum["comparability"], "comparable")
        self.assertEqual(maccms_stratum["measurement_state"], "partial")
        self.assertEqual(maccms_stratum["strict"]["sustained_success_rate_pct"], 100.0)
        self.assertEqual(maccms_stratum["strict"]["first_frame_evidence_attempts"], 0)
        self.assertIsNone(maccms_stratum["strict"]["first_frame_startup_success_rate_pct"])
        self.assertEqual(maccms_stratum["strict"]["first_frame_startup_bounds_pct"], [0.0, 100.0])
        self.assertIn("first_frame_evidence_missing", maccms_stratum["reason_codes"])
        self.assertEqual(maccms_stratum["sustained_success_delta_pp"], 0.0)
        self.assertIsNone(maccms_stratum["first_frame_startup_delta_pp"])

        radio = row_for(report, "radio-public", "desktop-mse")
        self.assertEqual(radio["comparison"]["comparability"], "incomparable")
        self.assertIn("time_window_mismatch", radio["comparison"]["reason_codes"])
        live = row_for(report, "live-public", "desktop-mse")
        self.assertEqual(live["comparison"]["comparability"], "incomparable")
        self.assertIn("network_mismatch", live["comparison"]["reason_codes"])
        music = row_for(report, "music-lx-mf", "desktop-mse")
        self.assertEqual(music["comparison"]["comparability"], "incomparable")
        self.assertIn("start_mode_mismatch", music["comparison"]["reason_codes"])
        hpp = row_for(report, "hpp", "desktop-mse")
        self.assertEqual(hpp["comparison"]["comparability"], "unknown")
        self.assertIn("network_unknown", hpp["comparison"]["reason_codes"])

    def test_duplicates_dropped_and_conflicting_ids_rejected(self) -> None:
        first = record("dup-001", cc.PATH_STRICT, outcome="passed")
        duplicate_report = cc.evaluate_records(packet(first, dict(first), dict(first)))
        self.assertEqual(duplicate_report["validation"], "ok")
        self.assertEqual(duplicate_report["dedup"]["input_records"], 3)
        self.assertEqual(duplicate_report["dedup"]["unique_records"], 1)
        self.assertEqual(duplicate_report["dedup"]["duplicates_dropped"], 2)
        self.assertEqual(duplicate_report["summary"]["strict"]["valid_start_denominator"], 1)

        conflict = record("dup-001", cc.PATH_STRICT, outcome="failed")
        conflict_report = cc.evaluate_records(packet(first, conflict))
        self.assertEqual(conflict_report["validation"], "rejected")
        self.assertIn("record_id_conflict", conflict_report["violations"])
        self.assertEqual(conflict_report["dedup"]["duplicate_conflicts"], 1)
        self.assertEqual(conflict_report["summary"]["strict"]["valid_start_denominator"], 1)
        row = row_for(conflict_report, "pilot-r1", "desktop-mse")
        self.assertEqual(row["comparison"]["comparability"], "incomparable")
        self.assertIn("record_id_conflict", row["comparison"]["reason_codes"])
        self.assertNotIn("dup-001", json.dumps(conflict_report, ensure_ascii=False))

    def test_user_cancellation_is_separate_and_excluded_from_valid_denominator(self) -> None:
        report = cc.evaluate_records(
            packet(
                record("s-pass", cc.PATH_STRICT, outcome="passed", first_frame="present"),
                record("s-fail", cc.PATH_STRICT, outcome="failed", first_frame="absent"),
                record("s-cancel", cc.PATH_STRICT, outcome="user_cancelled", first_frame="unknown"),
            )
        )
        strict = report["summary"]["strict"]
        self.assertEqual(strict["recorded_attempts"], 3)
        self.assertEqual(strict["user_cancelled"], 1)
        self.assertEqual(strict["valid_start_denominator"], 2)
        self.assertEqual(strict["sustained_success_rate_pct"], 50.0)
        self.assertEqual(strict["first_frame_startup_success_rate_pct"], 50.0)
        self.assertTrue(strict["cancellation_excluded_from_valid_denominator"])

        only_cancel = cc.evaluate_records(
            packet(record("only-cancel", cc.PATH_STRICT, outcome="cancelled", first_frame=None))
        )
        strict = only_cancel["summary"]["strict"]
        self.assertEqual(strict["recorded_attempts"], 1)
        self.assertEqual(strict["user_cancelled"], 1)
        self.assertEqual(strict["valid_start_denominator"], 0)
        self.assertFalse(strict["measurement_present"])
        self.assertIsNone(strict["sustained_success_rate_pct"])
        self.assertIsNone(strict["first_frame_startup_success_rate_pct"])
        self.assertEqual(strict["first_frame_evidence_attempts"], 0)
        self.assertNotIn("first_frame_evidence_missing", json.dumps(only_cancel["rows"][0]["comparison"]))

    def test_first_frame_evidence_is_required_and_never_inferred_from_outcome(self) -> None:
        missing = cc.evaluate_records(
            packet(record("no-frame", cc.PATH_STRICT, outcome="passed", first_frame=None))
        )
        strict = missing["summary"]["strict"]
        self.assertEqual(strict["valid_start_denominator"], 1)
        self.assertEqual(strict["sustained_success_rate_pct"], 100.0)
        self.assertEqual(strict["first_frame_evidence_attempts"], 0)
        self.assertIsNone(strict["first_frame_startup_success_rate_pct"])
        self.assertEqual(strict["first_frame_startup_bounds_pct"], [0.0, 100.0])
        self.assertEqual(strict["startup_measurement_state"], "unknown")

        explicit = cc.evaluate_records(
            packet(
                record("passed-no-frame", cc.PATH_STRICT, outcome="passed", first_frame="absent"),
                record("partial-frame", cc.PATH_STRICT, outcome="partial", first_frame="present"),
                record("failed-frame", cc.PATH_STRICT, outcome="failed", first_frame="absent"),
            )
        )
        strict = explicit["summary"]["strict"]
        self.assertEqual(strict["valid_start_denominator"], 3)
        self.assertEqual(strict["sustained_success_rate_pct"], 33.3)
        self.assertEqual(strict["first_frame_startup_success_rate_pct"], 33.3)
        self.assertEqual(strict["first_frame_present"], 1)
        self.assertEqual(strict["first_frame_absent"], 2)

        differentiated = cc.evaluate_records(
            packet(
                record("sustained-only", cc.PATH_STRICT, outcome="passed", first_frame="absent"),
                record("partial-start", cc.PATH_STRICT, outcome="partial", first_frame="present"),
                record("failed-start", cc.PATH_STRICT, outcome="failed", first_frame="absent"),
            )
        )
        strict = differentiated["summary"]["strict"]
        self.assertEqual(strict["sustained_success_rate_pct"], 33.3)
        self.assertEqual(strict["first_frame_startup_success_rate_pct"], 33.3)
        differing = cc.evaluate_records(
            packet(
                record("sustained-only-a", cc.PATH_STRICT, outcome="passed", first_frame="absent"),
                record("sustained-only-b", cc.PATH_STRICT, outcome="passed", first_frame="absent"),
                record("startup-only", cc.PATH_STRICT, outcome="partial", first_frame="present"),
                record("neither", cc.PATH_STRICT, outcome="failed", first_frame="absent"),
            )
        )
        strict = differing["summary"]["strict"]
        self.assertEqual(strict["sustained_success_rate_pct"], 50.0)
        self.assertEqual(strict["first_frame_startup_success_rate_pct"], 25.0)

    def test_failures_timeouts_unknown_remain_valid_start_denominator(self) -> None:
        outcomes = ("passed", "failed", "blocked", "partial", "timeout", "exited")
        records = [
            record(f"denom-{index}", cc.PATH_STRICT, outcome=outcome, first_frame="present")
            for index, outcome in enumerate(outcomes)
        ]
        report = cc.evaluate_records(packet(*records))
        strict = report["summary"]["strict"]
        self.assertEqual(strict["valid_start_denominator"], 6)
        self.assertEqual(strict["passed"], 1)
        self.assertEqual(strict["failed"], 1)
        self.assertEqual(strict["blocked"], 1)
        self.assertEqual(strict["partial"], 1)
        self.assertEqual(strict["timeout"], 1)
        self.assertEqual(strict["exited"], 1)
        self.assertEqual(strict["sustained_success_rate_pct"], 16.7)
        self.assertTrue(strict["failure_in_denominator"])

        with_unknown = cc.evaluate_records(
            packet(*records, record("denom-unknown", cc.PATH_STRICT, outcome=None, first_frame="present"))
        )
        strict = with_unknown["summary"]["strict"]
        self.assertEqual(strict["valid_start_denominator"], 7)
        self.assertEqual(strict["unknown"], 1)
        self.assertIsNone(strict["sustained_success_rate_pct"])
        self.assertEqual(strict["sustained_success_bounds_pct"], [14.3, 28.6])

        with_cancel = cc.evaluate_records(
            packet(*records, record("denom-cancel", cc.PATH_STRICT, outcome="user_cancelled", first_frame="unknown"))
        )
        strict = with_cancel["summary"]["strict"]
        self.assertEqual(strict["recorded_attempts"], 7)
        self.assertEqual(strict["user_cancelled"], 1)
        self.assertEqual(strict["valid_start_denominator"], 6)
        self.assertEqual(strict["sustained_success_rate_pct"], 16.7)

    def test_network_group_and_start_mode_are_independent_comparability_dimensions(self) -> None:
        comparable = cc.evaluate_records(
            packet(
                record("s1", cc.PATH_STRICT, network="net-a", start_mode="cold"),
                record("l1", cc.PATH_LEGACY, network="net-a", start_mode="cold"),
            )
        )
        self.assertEqual(
            row_for(comparable, "pilot-r1", "desktop-mse")["strata"][0]["comparability"],
            "comparable",
        )

        network_mismatch = cc.evaluate_records(
            packet(
                record("s2", cc.PATH_STRICT, network="net-a", start_mode="cold"),
                record("l2", cc.PATH_LEGACY, network="net-b", start_mode="cold"),
            )
        )
        row = row_for(network_mismatch, "pilot-r1", "desktop-mse")
        self.assertEqual(row["comparison"]["comparability"], "incomparable")
        self.assertIn("network_mismatch", row["comparison"]["reason_codes"])
        self.assertNotIn("start_mode_mismatch", row["comparison"]["reason_codes"])

        start_mismatch = cc.evaluate_records(
            packet(
                record("s3", cc.PATH_STRICT, network="net-a", start_mode="cold"),
                record("l3", cc.PATH_LEGACY, network="net-a", start_mode="warm"),
            )
        )
        row = row_for(start_mismatch, "pilot-r1", "desktop-mse")
        self.assertEqual(row["comparison"]["comparability"], "incomparable")
        self.assertIn("start_mode_mismatch", row["comparison"]["reason_codes"])
        self.assertNotIn("network_mismatch", row["comparison"]["reason_codes"])

        window_mismatch = cc.evaluate_records(
            packet(
                record("s4", cc.PATH_STRICT, window=W1, network="net-a", start_mode="cold"),
                record("l4", cc.PATH_LEGACY, window=W2, network="net-a", start_mode="cold"),
            )
        )
        row = row_for(window_mismatch, "pilot-r1", "desktop-mse")
        self.assertEqual(row["comparison"]["comparability"], "incomparable")
        self.assertIn("time_window_mismatch", row["comparison"]["reason_codes"])

        both_modes = cc.evaluate_records(
            packet(
                record("s-cold", cc.PATH_STRICT, network="net-a", start_mode="cold", outcome="failed", first_frame="absent"),
                record("l-cold", cc.PATH_LEGACY, network="net-a", start_mode="cold", outcome="passed", first_frame="present"),
                record("s-warm", cc.PATH_STRICT, network="net-a", start_mode="warm", outcome="passed", first_frame="present"),
                record("l-warm", cc.PATH_LEGACY, network="net-a", start_mode="warm", outcome="failed", first_frame="absent"),
            )
        )
        row = row_for(both_modes, "pilot-r1", "desktop-mse")
        self.assertEqual(len(row["strata"]), 2)
        by_mode = {item["start_mode"]: item for item in row["strata"]}
        self.assertTrue(all(item["network"] == "net-a" for item in row["strata"]))
        self.assertEqual(by_mode["cold"]["sustained_success_delta_pp"], -100.0)
        self.assertEqual(by_mode["cold"]["first_frame_startup_delta_pp"], -100.0)
        self.assertEqual(by_mode["warm"]["sustained_success_delta_pp"], 100.0)
        self.assertEqual(by_mode["warm"]["first_frame_startup_delta_pp"], 100.0)
        self.assertTrue(all(item["comparability"] == "comparable" for item in row["strata"]))

        missing_network = cc.evaluate_records(
            packet(
                record("s-missing-network", cc.PATH_STRICT, network=None, start_mode="cold"),
                record("l-missing-network", cc.PATH_LEGACY, network=None, start_mode="cold"),
            )
        )
        row = row_for(missing_network, "pilot-r1", "desktop-mse")
        self.assertEqual(row["comparison"]["comparability"], "unknown")
        self.assertIn("network_unknown", row["comparison"]["reason_codes"])

        missing_start = cc.evaluate_records(
            packet(
                record("s-missing-start", cc.PATH_STRICT, network="net-a", start_mode=None),
                record("l-missing-start", cc.PATH_LEGACY, network="net-a", start_mode=None),
            )
        )
        row = row_for(missing_start, "pilot-r1", "desktop-mse")
        self.assertEqual(row["comparison"]["comparability"], "unknown")
        self.assertIn("start_mode_unknown", row["comparison"]["reason_codes"])

        wrong_network = cc.evaluate_records(
            packet(record("bad-network", cc.PATH_STRICT, network="cold", start_mode="cold"))
        )
        self.assertEqual(wrong_network["validation"], "rejected")
        self.assertIn("network_invalid", wrong_network["violations"])
        row = row_for(wrong_network, "pilot-r1", "desktop-mse")
        self.assertIn("network_unknown", row["comparison"]["reason_codes"])

        wrong_start = cc.evaluate_records(
            packet(record("bad-start", cc.PATH_STRICT, network="net-a", start_mode="net-a"))
        )
        self.assertEqual(wrong_start["validation"], "rejected")
        self.assertIn("start_mode_invalid", wrong_start["violations"])
        row = row_for(wrong_start, "pilot-r1", "desktop-mse")
        self.assertIn("start_mode_unknown", row["comparison"]["reason_codes"])

        invalid_window = cc.evaluate_records(
            packet(record("bad-window", cc.PATH_STRICT, window=(W2[1], W2[0])))
        )
        self.assertEqual(invalid_window["validation"], "rejected")
        self.assertIn("time_window_invalid", invalid_window["violations"])

    def test_same_version_dimensions_are_checked_and_mismatch_is_rejected(self) -> None:
        for index, (dimension, wrong_value) in enumerate(
            (
                ("source_version", "other-version"),
                ("content_entry", "vod"),
                ("device_family", "safari-ios"),
                ("playback_engine", "html-media"),
            )
        ):
            mismatched = record(
                f"version-bad-{index}",
                cc.PATH_STRICT,
                outcome="passed",
                **{dimension: wrong_value},
            )
            report = cc.evaluate_records(packet(mismatched))
            self.assertEqual(report["validation"], "rejected")
            self.assertIn(dimension + "_mismatch", report["violations"])
            self.assertEqual(report["dedup"]["invalid_records"], 1)
            row = row_for(report, "pilot-r1", "desktop-mse")
            self.assertEqual(row["comparison"]["comparability"], "incomparable")
            self.assertIn(dimension + "_mismatch", row["comparison"]["reason_codes"])

    def test_redaction_and_dual_playback_claims_are_rejected(self) -> None:
        sensitive = record(
            "secret-record-id-xyz",
            cc.PATH_STRICT,
            location="secret.invalid/path?token=abc123",
            detail="raw third party text",
            headers={"Authorization": "Bearer secret"},
        )
        report = cc.evaluate_records(packet(sensitive))
        self.assertEqual(report["validation"], "rejected")
        self.assertIn("unexpected_record_field", report["violations"])
        self.assertEqual(report["dedup"]["invalid_records"], 1)
        serialized = json.dumps(report, ensure_ascii=False)
        for secret in (
            "secret-record-id-xyz",
            "secret.invalid",
            "abc123",
            "raw third party text",
            "Authorization",
            "Bearer secret",
        ):
            self.assertNotIn(secret, serialized)

        dual = record("dual-claim", cc.PATH_STRICT, dual_playback=True)
        dual_report = cc.evaluate_records(packet(dual))
        self.assertEqual(dual_report["validation"], "rejected")
        self.assertIn("dual_playback_forbidden", dual_report["violations"])
        self.assertFalse(dual_report["method"]["real_dual_playback"])
        self.assertFalse(dual_report["method"]["real_playback"])
        self.assertEqual(dual_report["dedup"]["unique_records"], 0)

        top_dual = {
            "schema": cc.INPUT_SCHEMA,
            "simultaneous_playback": True,
            "records": [],
        }
        top_report = cc.evaluate_records(top_dual)
        self.assertEqual(top_report["validation"], "rejected")
        self.assertIn("dual_playback_forbidden", top_report["violations"])

    def test_no_network_browser_or_media_playback_code_or_docs_urls(self) -> None:
        module_path = Path(cc.__file__)
        source = module_path.read_text("utf-8")
        tree = ast.parse(source)
        imported: list[str] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.append(node.module)
        forbidden = ("socket", "urllib", "http", "requests", "playwright", "selenium", "subprocess")
        for module_name in imported:
            self.assertFalse(module_name.startswith(forbidden), module_name)
        self.assertNotIn("https://", source)
        self.assertNotIn("http://", source)

        doc_path = module_path.with_name("COVERAGE_COMPARE.md")
        self.assertTrue(doc_path.is_file())
        doc = doc_path.read_text("utf-8")
        self.assertNotIn("https://", doc)
        self.assertNotIn("http://", doc)

    def test_cli_current_synthetic_and_input_paths(self) -> None:
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            exit_code = cc.main(["--synthetic-only"])
        self.assertEqual(exit_code, 0)
        synthetic = json.loads(stdout.getvalue())
        self.assertEqual(synthetic["mode"], "synthetic-comparison")
        self.assertIsNone(synthetic["summary"]["strict"]["first_frame_startup_success_rate_pct"])

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            exit_code = cc.main(
                ["--current-only", "--now", "2026-12-30T04:00:00Z", "--ttl-hours", "24"]
            )
        self.assertEqual(exit_code, 0)
        current = json.loads(stdout.getvalue())
        self.assertEqual(current["mode"], "current-matrix")
        self.assertEqual(current["fixed_matrix_denominator"], 40)
        self.assertIsNone(current["summary"]["first_frame_startup"]["success_rate_pct"])

        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            exit_code = cc.main(["--now", "2026-12-30T04:00:00Z"])
        self.assertEqual(exit_code, 0)
        combined = json.loads(stdout.getvalue())
        self.assertIn("current", combined)
        self.assertIn("synthetic", combined)
        self.assertFalse(combined["method"]["real_playback"])
        self.assertFalse(combined["method"]["real_dual_playback"])

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            good = root / "good.json"
            bad = root / "bad.json"
            good.write_text(
                json.dumps(
                    packet(
                        record("cli-s1", cc.PATH_STRICT, outcome="passed", first_frame="present"),
                        record("cli-l1", cc.PATH_LEGACY, outcome="failed", first_frame="absent"),
                    )
                ),
                encoding="utf-8",
            )
            bad.write_text("{not-json", encoding="utf-8")

            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                exit_code = cc.main(["--input", str(good)])
            self.assertEqual(exit_code, 0)
            decoded = json.loads(stdout.getvalue())
            self.assertEqual(decoded["validation"], "ok")
            self.assertEqual(decoded["summary"]["strict"]["valid_start_denominator"], 1)
            self.assertEqual(decoded["summary"]["legacy"]["first_frame_startup_success_rate_pct"], 0.0)

            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                exit_code = cc.main(["--input", str(bad)])
            self.assertEqual(exit_code, 2)
            self.assertEqual(json.loads(stdout.getvalue())["violations"], ["input_invalid_json"])

            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                exit_code = cc.main(["--input", str(root / "missing.json")])
            self.assertEqual(exit_code, 2)
            self.assertEqual(json.loads(stdout.getvalue())["violations"], ["input_unreadable"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
