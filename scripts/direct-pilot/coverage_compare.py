#!/usr/bin/env python3
"""Offline strict-direct versus legacy-proxy coverage comparison.

This module is intentionally offline and side-effect free.  It never opens a
network connection, launches a browser, reads account configuration, or runs
real playback (including dual playback).  It reuses the fixed four-dimensional
8 x 5 = 40 row space from :mod:`matrix` and compares only sanitized, previously
recorded observations.

Comparability requires the same matrix row (source version, content entry,
device family and playback engine), the same explicit time window, the same
fixed desensitized network group and the same ``start_mode``.  Network group
and start mode are independent dimensions.  Cold and warm starts are never
pooled and neither are different network groups.

Duplicate record identifiers are dropped and conflicting reuse rejects that
row.  User cancellations are reported separately and excluded from the valid
start denominator.  Sustained playback coverage is reported separately from
first-frame startup success.  Missing first-frame evidence leaves startup rate
unknown and is never inferred from a sustained playback outcome.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

try:  # pragma: no cover - supports both script and package execution
    from . import matrix
except ImportError:  # pragma: no cover
    import matrix  # type: ignore


SCHEMA = "mytv.coverage-compare.v1"
INPUT_SCHEMA = "mytv.coverage-compare.input.v1"
REPO_ROOT = Path(__file__).resolve().parents[2]

PATH_STRICT = "strict-direct"
PATH_LEGACY = "legacy-proxy"
PATHS = (PATH_STRICT, PATH_LEGACY)

# Fixed desensitized network-group labels.  Raw SSIDs, addresses, carriers,
# hostnames and other network identifiers are outside the input contract.
NETWORK_GROUPS = ("net-a", "net-b", "net-c")
START_MODES = ("cold", "warm")
OUTCOMES = (
    "passed",
    "partial",
    "blocked",
    "failed",
    "timeout",
    "exited",
    "user_cancelled",
    "unknown",
)
FIRST_FRAME_STATES = ("present", "absent", "unknown")
KNOWN_OUTCOMES = ("passed", "partial", "blocked", "failed", "timeout", "exited")
COMPARABILITY_STATES = ("comparable", "partial", "incomparable", "unknown")
MEASUREMENT_STATES = ("known", "partial", "unknown")

SAMPLE_KEYS = (
    "fixed",
    "recorded",
    "passed",
    "blocked",
    "failed",
    "exited",
    "unrecorded",
)
RECORD_KEYS = frozenset(
    {
        "record_id",
        "path",
        "source_id",
        "terminal_id",
        "source_version",
        "content_entry",
        "device_family",
        "playback_engine",
        "window_start",
        "window_end",
        "network",
        "start_mode",
        "outcome",
        "first_frame",
    }
)
PACKET_KEYS = frozenset({"schema", "records"})
DIMENSION_KEYS = tuple(matrix.KEY_DIMENSIONS)

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
TIMESTAMP_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$"
)
MAX_INPUT_BYTES = 2_000_000

METHOD = {
    "offline_only": True,
    "network_access": False,
    "real_playback": False,
    "real_dual_playback": False,
    "desensitized_output": True,
    "raw_values_emitted": False,
}

DENOMINATOR_POLICY = {
    "valid_start_denominator": "unique valid attempts excluding user_cancelled",
    "user_cancelled": "reported separately and excluded from valid start denominator",
    "includes_failed": True,
    "includes_blocked": True,
    "includes_partial": True,
    "includes_timeout": True,
    "includes_exited": True,
    "includes_unknown": True,
    "missing_measurement": "unknown",
    "rate_with_unknown": "unknown",
    "failure_in_denominator": True,
    "sustained_playback_coverage": "matrix rows with passed sustained outcome / fixed 40 rows",
    "first_frame_startup_success_rate": "first_frame present / valid start denominator",
    "first_frame_missing": "unknown and never inferred from sustained outcome",
    "comparison_granularity": "row+time_window+network+start_mode",
    "cross_window_pooled": False,
    "cross_network_pooled": False,
    "cross_start_mode_pooled": False,
}


def _method() -> dict[str, Any]:
    return dict(METHOD)


def _build_matrix_groups() -> tuple[list[dict[str, Any]], dict[tuple[str, str], dict[str, Any]]]:
    groups: list[dict[str, Any]] = []
    by_ids: dict[tuple[str, str], dict[str, Any]] = {}
    for source in matrix.SOURCE_ROWS:
        for terminal in matrix.TERMINALS:
            key_parts = {
                "source_version": source.source_version,
                "content_entry": source.content_entry,
                "device_family": terminal.device_family,
                "playback_engine": terminal.playback_engine,
            }
            row_key = "|".join(str(key_parts[name]) for name in matrix.KEY_DIMENSIONS)
            group = {
                "row_key": row_key,
                "key_parts": key_parts,
                "source_id": source.id,
                "terminal_id": terminal.id,
            }
            groups.append(group)
            by_ids[(source.id, terminal.id)] = group
    if len(groups) != matrix.FIXED_DENOMINATOR or len(by_ids) != matrix.FIXED_DENOMINATOR:
        raise RuntimeError("matrix_row_space_invalid")
    return groups, by_ids


MATRIX_GROUPS, GROUP_BY_IDS = _build_matrix_groups()


def _pct(numerator: int, denominator: int) -> float | None:
    if denominator <= 0:
        return None
    return round(100.0 * numerator / denominator, 1)


def _parse_timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or not TIMESTAMP_RE.fullmatch(value):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(timezone.utc)


def _iso_utc(value: datetime) -> str:
    value = value.astimezone(timezone.utc)
    if value.microsecond:
        return value.isoformat(timespec="microseconds").replace("+00:00", "Z")
    return value.isoformat(timespec="seconds").replace("+00:00", "Z")


def _forbidden_dual_key(key: str) -> bool:
    normalized = re.sub(r"[^a-z0-9]+", "_", key.lower()).strip("_")
    return (
        normalized in {"dual_play", "dual_playback", "parallel_playback", "simultaneous_playback"}
        or ("dual" in normalized and ("play" in normalized or "lease" in normalized))
        or ("simultaneous" in normalized and ("play" in normalized or "stream" in normalized))
    )


def _empty_path_summary() -> dict[str, Any]:
    return {
        "recorded_attempts": 0,
        "user_cancelled": 0,
        "valid_start_denominator": 0,
        "measurement_present": False,
        "passed": 0,
        "partial": 0,
        "blocked": 0,
        "failed": 0,
        "timeout": 0,
        "exited": 0,
        "unknown": 0,
        "sustained_success_rate_pct": None,
        "sustained_success_bounds_pct": None,
        "sustained_measurement_state": "unknown",
        "first_frame_present": 0,
        "first_frame_absent": 0,
        "first_frame_unknown": 0,
        "first_frame_evidence_attempts": 0,
        "first_frame_startup_success_rate_pct": None,
        "first_frame_startup_bounds_pct": None,
        "startup_measurement_state": "unknown",
        "failure_in_denominator": True,
        "cancellation_excluded_from_valid_denominator": True,
    }


def _path_summary(records: list[dict[str, Any]]) -> dict[str, Any]:
    summary = _empty_path_summary()
    total = len(records)
    cancelled = sum(1 for record in records if record["outcome"] == "user_cancelled")
    valid_records = [record for record in records if record["outcome"] != "user_cancelled"]
    valid = len(valid_records)
    summary["recorded_attempts"] = total
    summary["user_cancelled"] = cancelled
    summary["valid_start_denominator"] = valid
    if valid == 0:
        return summary

    outcome_counts = Counter(record["outcome"] for record in valid_records)
    first_counts = Counter(record["first_frame"] for record in valid_records)
    passed = outcome_counts.get("passed", 0)
    unknown = outcome_counts.get("unknown", 0)
    present = first_counts.get("present", 0)
    absent = first_counts.get("absent", 0)
    first_unknown = first_counts.get("unknown", 0)
    evidence_attempts = present + absent

    known_outcome_count = sum(outcome_counts.get(key, 0) for key in KNOWN_OUTCOMES)
    if unknown == 0:
        sustained_state = "known"
    elif known_outcome_count > 0:
        sustained_state = "partial"
    else:
        sustained_state = "unknown"

    if evidence_attempts == 0:
        startup_state = "unknown"
    elif first_unknown == 0:
        startup_state = "known"
    else:
        startup_state = "partial"

    summary.update(
        {
            "measurement_present": True,
            "passed": passed,
            "partial": outcome_counts.get("partial", 0),
            "blocked": outcome_counts.get("blocked", 0),
            "failed": outcome_counts.get("failed", 0),
            "timeout": outcome_counts.get("timeout", 0),
            "exited": outcome_counts.get("exited", 0),
            "unknown": unknown,
            "sustained_success_rate_pct": _pct(passed, valid) if unknown == 0 else None,
            "sustained_success_bounds_pct": [
                _pct(passed, valid),
                _pct(passed + unknown, valid),
            ],
            "sustained_measurement_state": sustained_state,
            "first_frame_present": present,
            "first_frame_absent": absent,
            "first_frame_unknown": first_unknown,
            "first_frame_evidence_attempts": evidence_attempts,
            "first_frame_startup_success_rate_pct": (
                _pct(present, valid) if first_unknown == 0 else None
            ),
            "first_frame_startup_bounds_pct": [
                _pct(present, valid),
                _pct(present + first_unknown, valid),
            ],
            "startup_measurement_state": startup_state,
        }
    )
    return summary


def _pair_measurement_state(first: str, second: str) -> str:
    if first == "known" and second == "known":
        return "known"
    if first == "unknown" and second == "unknown":
        return "unknown"
    return "partial"


def _combined_measurement_state(strict: dict[str, Any], legacy: dict[str, Any]) -> str:
    if not strict["measurement_present"] or not legacy["measurement_present"]:
        return "unknown"
    states = (
        strict["sustained_measurement_state"],
        legacy["sustained_measurement_state"],
        strict["startup_measurement_state"],
        legacy["startup_measurement_state"],
    )
    if all(state == "known" for state in states):
        return "known"
    if all(state == "unknown" for state in states):
        return "unknown"
    return "partial"


def _sustained_delta(strict: dict[str, Any], legacy: dict[str, Any]) -> float | None:
    if strict["sustained_success_rate_pct"] is None or legacy["sustained_success_rate_pct"] is None:
        return None
    strict_total = strict["valid_start_denominator"]
    legacy_total = legacy["valid_start_denominator"]
    if not strict_total or not legacy_total:
        return None
    raw = 100.0 * (strict["passed"] / strict_total - legacy["passed"] / legacy_total)
    return round(raw, 1)


def _startup_delta(strict: dict[str, Any], legacy: dict[str, Any]) -> float | None:
    if (
        strict["first_frame_startup_success_rate_pct"] is None
        or legacy["first_frame_startup_success_rate_pct"] is None
    ):
        return None
    strict_total = strict["valid_start_denominator"]
    legacy_total = legacy["valid_start_denominator"]
    if not strict_total or not legacy_total:
        return None
    raw = 100.0 * (
        strict["first_frame_present"] / strict_total
        - legacy["first_frame_present"] / legacy_total
    )
    return round(raw, 1)


def _normalize_condition(
    raw: dict[str, Any], violations: set[str]
) -> tuple[tuple[str, str] | None, str | None, str | None, set[str]]:
    reasons: set[str] = set()
    has_start = raw.get("window_start") is not None
    has_end = raw.get("window_end") is not None
    if not has_start and not has_end:
        window = None
        reasons.add("time_window_unknown")
    elif not has_start or not has_end:
        window = None
        reasons.add("time_window_unknown")
        violations.add("time_window_invalid")
    else:
        start = _parse_timestamp(raw.get("window_start"))
        end = _parse_timestamp(raw.get("window_end"))
        if start is None or end is None or end <= start:
            window = None
            reasons.add("time_window_unknown")
            violations.add("time_window_invalid")
        else:
            window = (_iso_utc(start), _iso_utc(end))

    network_raw = raw.get("network")
    if network_raw is None:
        network = None
        reasons.add("network_unknown")
    elif network_raw in NETWORK_GROUPS:
        network = network_raw
    else:
        network = None
        reasons.add("network_unknown")
        violations.add("network_invalid")

    start_mode_raw = raw.get("start_mode")
    if start_mode_raw is None:
        start_mode = None
        reasons.add("start_mode_unknown")
    elif start_mode_raw in START_MODES:
        start_mode = start_mode_raw
    else:
        start_mode = None
        reasons.add("start_mode_unknown")
        violations.add("start_mode_invalid")
    return window, network, start_mode, reasons


def _normalize_outcome(raw: dict[str, Any], violations: set[str]) -> tuple[str, set[str]]:
    if "outcome" not in raw or raw.get("outcome") is None:
        return "unknown", {"outcome_missing"}
    outcome = raw.get("outcome")
    if outcome == "cancelled":
        outcome = "user_cancelled"
    if outcome in OUTCOMES:
        return outcome, set()
    violations.add("outcome_invalid")
    return "unknown", {"outcome_invalid"}


def _normalize_first_frame(raw: dict[str, Any], violations: set[str]) -> tuple[str, set[str]]:
    if "first_frame" not in raw or raw.get("first_frame") is None:
        return "unknown", {"first_frame_evidence_missing"}
    state = raw.get("first_frame")
    if state in FIRST_FRAME_STATES:
        if state == "unknown":
            return state, {"first_frame_evidence_missing"}
        return state, set()
    violations.add("first_frame_invalid")
    return "unknown", {"first_frame_invalid", "first_frame_evidence_missing"}


def _packet_records(packet: Any, violations: set[str]) -> list[Any]:
    if isinstance(packet, list):
        return packet
    if not isinstance(packet, dict):
        violations.add("packet_not_object")
        return []
    for key in packet:
        if not isinstance(key, str):
            violations.add("unexpected_packet_field")
        elif _forbidden_dual_key(key):
            violations.add("dual_playback_forbidden")
        elif key not in PACKET_KEYS:
            violations.add("unexpected_packet_field")
    if packet.get("schema") is None:
        violations.add("schema_missing")
    elif packet.get("schema") != INPUT_SCHEMA:
        violations.add("schema_unsupported")
    records = packet.get("records")
    if records is None:
        violations.add("records_missing")
        return []
    if not isinstance(records, list):
        violations.add("records_invalid")
        return []
    return records


def evaluate_records(packet: Any) -> dict[str, Any]:
    """Evaluate sanitized offline observations without network or playback.

    ``packet`` may be a list of records or an object with ``schema`` and
    ``records``.  Only fixed field names, fixed reason codes, normalized time
    windows, fixed network-group/start-mode labels and numeric counters are
    emitted.  Input identifiers and arbitrary text are never echoed.
    """
    violations: set[str] = set()
    raw_records = _packet_records(packet, violations)
    input_count = len(raw_records)
    invalid_records = 0
    duplicates_dropped = 0
    duplicate_conflicts = 0
    seen: dict[str, tuple[dict[str, Any], tuple[Any, ...]]] = {}
    unique_records: list[dict[str, Any]] = []
    row_issues: dict[tuple[str, str], set[str]] = {}

    for raw in raw_records:
        if not isinstance(raw, dict):
            invalid_records += 1
            violations.add("record_not_object")
            continue
        if any(isinstance(key, str) and _forbidden_dual_key(key) for key in raw):
            invalid_records += 1
            violations.add("dual_playback_forbidden")
            continue
        if any(not isinstance(key, str) or key not in RECORD_KEYS for key in raw):
            invalid_records += 1
            violations.add("unexpected_record_field")
            continue

        record_id = raw.get("record_id")
        if not isinstance(record_id, str) or not SAFE_ID_RE.fullmatch(record_id):
            invalid_records += 1
            violations.add("record_id_invalid")
            continue

        path = raw.get("path")
        if path not in PATHS:
            invalid_records += 1
            violations.add("path_invalid")
            continue

        source_id = raw.get("source_id")
        terminal_id = raw.get("terminal_id")
        if not isinstance(source_id, str) or not isinstance(terminal_id, str):
            invalid_records += 1
            violations.add("matrix_row_invalid")
            continue
        group = GROUP_BY_IDS.get((source_id, terminal_id))
        if group is None:
            invalid_records += 1
            violations.add("matrix_row_invalid")
            continue

        row_pair = (source_id, terminal_id)
        dimension_mismatch = False
        for dimension in DIMENSION_KEYS:
            if dimension in raw and raw[dimension] != group["key_parts"][dimension]:
                code = dimension + "_mismatch"
                violations.add(code)
                row_issues.setdefault(row_pair, set()).add(code)
                dimension_mismatch = True
        if dimension_mismatch:
            invalid_records += 1
            continue

        window, network, start_mode, condition_reasons = _normalize_condition(raw, violations)
        outcome, outcome_reasons = _normalize_outcome(raw, violations)
        first_frame, first_frame_reasons = _normalize_first_frame(raw, violations)
        canonical = (
            path,
            source_id,
            terminal_id,
            window,
            network,
            start_mode,
            outcome,
            first_frame,
        )
        internal = {
            "path": path,
            "source_id": source_id,
            "terminal_id": terminal_id,
            "row_key": group["row_key"],
            "window": window,
            "network": network,
            "start_mode": start_mode,
            "outcome": outcome,
            "first_frame": first_frame,
            "reasons": condition_reasons
            | outcome_reasons
            | (first_frame_reasons if outcome != "user_cancelled" else set()),
        }

        if record_id in seen:
            prior_internal, prior_canonical = seen[record_id]
            if canonical == prior_canonical:
                duplicates_dropped += 1
                continue
            duplicate_conflicts += 1
            violations.add("record_id_conflict")
            prior_pair = (prior_internal["source_id"], prior_internal["terminal_id"])
            row_issues.setdefault(prior_pair, set()).add("record_id_conflict")
            row_issues.setdefault(row_pair, set()).add("record_id_conflict")
            continue

        seen[record_id] = (internal, canonical)
        unique_records.append(internal)

    records_by_pair: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for record in unique_records:
        pair = (record["source_id"], record["terminal_id"])
        records_by_pair.setdefault(pair, []).append(record)

    rows: list[dict[str, Any]] = []
    row_comparability_counts: Counter[str] = Counter()
    row_measurement_counts: Counter[str] = Counter()
    stratum_counts: Counter[str] = Counter()
    rows_without_any_measurement = 0
    rows_with_unknown_outcome = 0
    rows_without_first_frame_evidence = 0
    strict_covered_rows = 0
    legacy_covered_rows = 0

    for group in MATRIX_GROUPS:
        pair = (group["source_id"], group["terminal_id"])
        records = records_by_pair.get(pair, [])
        strict_records = [record for record in records if record["path"] == PATH_STRICT]
        legacy_records = [record for record in records if record["path"] == PATH_LEGACY]
        strict_summary = _path_summary(strict_records)
        legacy_summary = _path_summary(legacy_records)
        if strict_summary["passed"] > 0:
            strict_covered_rows += 1
        if legacy_summary["passed"] > 0:
            legacy_covered_rows += 1

        grouped: dict[
            tuple[tuple[str, str] | None, str | None, str | None], list[dict[str, Any]]
        ] = {}
        for record in records:
            grouped.setdefault((record["window"], record["network"], record["start_mode"]), []).append(record)

        strata: list[dict[str, Any]] = []
        for (window, network, start_mode), stratum_records in grouped.items():
            stratum_strict = [item for item in stratum_records if item["path"] == PATH_STRICT]
            stratum_legacy = [item for item in stratum_records if item["path"] == PATH_LEGACY]
            strict_bucket = _path_summary(stratum_strict)
            legacy_bucket = _path_summary(stratum_legacy)
            reasons: set[str] = set()
            for item in stratum_records:
                reasons.update(item["reasons"])
            if not strict_bucket["measurement_present"]:
                reasons.add("strict_measurement_missing")
            if not legacy_bucket["measurement_present"]:
                reasons.add("legacy_measurement_missing")
            if window is None:
                reasons.add("time_window_unknown")
            if network is None:
                reasons.add("network_unknown")
            if start_mode is None:
                reasons.add("start_mode_unknown")
            comparability = (
                "comparable"
                if strict_bucket["measurement_present"]
                and legacy_bucket["measurement_present"]
                and window is not None
                and network is not None
                and start_mode is not None
                else "unknown"
            )
            strata.append(
                {
                    "window_start": window[0] if window else None,
                    "window_end": window[1] if window else None,
                    "network": network,
                    "start_mode": start_mode,
                    "strict": strict_bucket,
                    "legacy": legacy_bucket,
                    "comparability": comparability,
                    "measurement_state": _combined_measurement_state(
                        strict_bucket, legacy_bucket
                    ),
                    "sustained_measurement_state": (
                        "unknown"
                        if not strict_bucket["measurement_present"]
                        or not legacy_bucket["measurement_present"]
                        else _pair_measurement_state(
                            strict_bucket["sustained_measurement_state"],
                            legacy_bucket["sustained_measurement_state"],
                        )
                    ),
                    "startup_measurement_state": (
                        "unknown"
                        if not strict_bucket["measurement_present"]
                        or not legacy_bucket["measurement_present"]
                        else _pair_measurement_state(
                            strict_bucket["startup_measurement_state"],
                            legacy_bucket["startup_measurement_state"],
                        )
                    ),
                    "reason_codes": sorted(reasons),
                    "sustained_success_delta_pp": None,
                    "first_frame_startup_delta_pp": None,
                    "_key": (window, network, start_mode),
                }
            )

        complete_conditions = {
            stratum["_key"]
            for stratum in strata
            if stratum["_key"][0] is not None
            and stratum["_key"][1] is not None
            and stratum["_key"][2] is not None
        }
        strict_conditions = {
            stratum["_key"]
            for stratum in strata
            if stratum["strict"]["measurement_present"]
            and stratum["_key"] in complete_conditions
        }
        legacy_conditions = {
            stratum["_key"]
            for stratum in strata
            if stratum["legacy"]["measurement_present"]
            and stratum["_key"] in complete_conditions
        }
        for stratum in strata:
            has_strict = stratum["strict"]["measurement_present"]
            has_legacy = stratum["legacy"]["measurement_present"]
            if has_strict == has_legacy:
                continue
            window, network, start_mode = stratum["_key"]
            if window is None or network is None or start_mode is None:
                continue
            other = legacy_conditions if has_strict else strict_conditions
            if not other:
                continue
            added: set[str] = set()
            for other_window, other_network, other_start_mode in other:
                if other_window == window:
                    if other_network != network:
                        added.add("network_mismatch")
                    if other_start_mode != start_mode:
                        added.add("start_mode_mismatch")
                elif other_network == network and other_start_mode == start_mode:
                    added.add("time_window_mismatch")
            if added:
                stratum["reason_codes"] = sorted(set(stratum["reason_codes"]) | added)
                stratum["comparability"] = "incomparable"

        strata.sort(
            key=lambda item: (
                item["window_start"] or "",
                item["window_end"] or "",
                item["network"] or "",
                item["start_mode"] or "",
            )
        )
        for stratum in strata:
            stratum_counts[stratum["comparability"]] += 1
            if stratum["comparability"] == "comparable":
                stratum["sustained_success_delta_pp"] = _sustained_delta(
                    stratum["strict"], stratum["legacy"]
                )
                stratum["first_frame_startup_delta_pp"] = _startup_delta(
                    stratum["strict"], stratum["legacy"]
                )
            stratum.pop("_key", None)

        row_reason_codes: set[str] = set(row_issues.get(pair, set()))
        for stratum in strata:
            row_reason_codes.update(stratum["reason_codes"])
        if not strata and not row_reason_codes:
            row_reason_codes.update(
                {"strict_measurement_missing", "legacy_measurement_missing"}
            )

        if not strata:
            row_comparability = (
                "incomparable"
                if any(code.endswith("_mismatch") or code == "record_id_conflict" for code in row_reason_codes)
                else "unknown"
            )
            row_measurement_state = "unknown"
        else:
            states = [stratum["comparability"] for stratum in strata]
            if all(state == "comparable" for state in states):
                row_comparability = "comparable"
            elif any(state == "comparable" for state in states):
                row_comparability = "partial"
            elif any(state == "incomparable" for state in states):
                row_comparability = "incomparable"
            else:
                row_comparability = "unknown"
            measurement_states = [stratum["measurement_state"] for stratum in strata]
            if all(state == "known" for state in measurement_states):
                row_measurement_state = "known"
            elif all(state == "unknown" for state in measurement_states):
                row_measurement_state = "unknown"
            else:
                row_measurement_state = "partial"
            if row_issues.get(pair):
                if row_comparability == "comparable":
                    row_comparability = "partial"
                elif row_comparability == "unknown":
                    row_comparability = "incomparable"

        row_comparability_counts[row_comparability] += 1
        row_measurement_counts[row_measurement_state] += 1
        if not strict_summary["measurement_present"] and not legacy_summary["measurement_present"]:
            rows_without_any_measurement += 1
        if strict_summary["unknown"] or legacy_summary["unknown"]:
            rows_with_unknown_outcome += 1
        if (
            strict_summary["first_frame_evidence_attempts"] < strict_summary["valid_start_denominator"]
            or legacy_summary["first_frame_evidence_attempts"] < legacy_summary["valid_start_denominator"]
        ):
            rows_without_first_frame_evidence += 1

        rows.append(
            {
                "row_key": group["row_key"],
                "key_parts": dict(group["key_parts"]),
                "source_id": group["source_id"],
                "terminal_id": group["terminal_id"],
                "strict": strict_summary,
                "legacy": legacy_summary,
                "strata": strata,
                "comparison": {
                    "comparability": row_comparability,
                    "measurement_state": row_measurement_state,
                    "reason_codes": sorted(row_reason_codes),
                    "comparable_strata": sum(
                        1 for item in strata if item["comparability"] == "comparable"
                    ),
                    "incomparable_strata": sum(
                        1 for item in strata if item["comparability"] == "incomparable"
                    ),
                    "unknown_strata": sum(
                        1 for item in strata if item["comparability"] == "unknown"
                    ),
                },
            }
        )

    all_strict = [item for item in unique_records if item["path"] == PATH_STRICT]
    all_legacy = [item for item in unique_records if item["path"] == PATH_LEGACY]
    return {
        "schema": SCHEMA,
        "mode": "offline-records",
        "evidence_kind": "offline-input",
        "method": _method(),
        "validation": "ok" if not violations else "rejected",
        "violations": sorted(violations),
        "key_dimensions": list(matrix.KEY_DIMENSIONS),
        "paths": {"strict": PATH_STRICT, "legacy": PATH_LEGACY},
        "network_groups": list(NETWORK_GROUPS),
        "start_modes": list(START_MODES),
        "fixed_matrix_denominator": matrix.FIXED_DENOMINATOR,
        "dedup": {
            "input_records": input_count,
            "unique_records": len(unique_records),
            "duplicates_dropped": duplicates_dropped,
            "duplicate_conflicts": duplicate_conflicts,
            "invalid_records": invalid_records,
        },
        "summary": {
            "fixed_matrix_denominator": matrix.FIXED_DENOMINATOR,
            "row_comparability_counts": {
                state: row_comparability_counts.get(state, 0)
                for state in COMPARABILITY_STATES
            },
            "row_measurement_counts": {
                state: row_measurement_counts.get(state, 0)
                for state in MEASUREMENT_STATES
            },
            "stratum_comparability_counts": {
                state: stratum_counts.get(state, 0)
                for state in ("comparable", "incomparable", "unknown")
            },
            "sustained_playback_coverage": {
                "denominator_rows": matrix.FIXED_DENOMINATOR,
                "strict": {
                    "covered_rows": strict_covered_rows,
                    "coverage_pct": _pct(strict_covered_rows, matrix.FIXED_DENOMINATOR),
                },
                "legacy": {
                    "covered_rows": legacy_covered_rows,
                    "coverage_pct": _pct(legacy_covered_rows, matrix.FIXED_DENOMINATOR),
                },
            },
            "rows_without_any_measurement": rows_without_any_measurement,
            "rows_with_unknown_outcome": rows_with_unknown_outcome,
            "rows_without_full_first_frame_evidence": rows_without_first_frame_evidence,
            "strict": _path_summary(all_strict),
            "legacy": _path_summary(all_legacy),
            "denominator_policy": dict(DENOMINATOR_POLICY),
        },
        "rows": rows,
    }


def _safe_samples(samples: Any) -> dict[str, Any] | None:
    if not isinstance(samples, dict):
        return None
    return {key: samples.get(key) for key in SAMPLE_KEYS}


def current_report(
    repo_root: Path = REPO_ROOT,
    *,
    now: datetime | None = None,
    ttl_hours: float = 24.0,
) -> dict[str, Any]:
    """Build a desensitized report from the current local matrix records."""
    app = matrix.MatrixApplication(Path(repo_root), now=now, ttl_hours=ttl_hours)
    payload = app.payload("admin")
    rows: list[dict[str, Any]] = []
    reason_counts: Counter[str] = Counter()
    comparability_counts: Counter[str] = Counter()
    measurement_counts: Counter[str] = Counter()

    for row in payload["rows"]:
        samples = _safe_samples(row.get("samples"))
        recorded = (samples or {}).get("recorded") or 0
        fixed = (samples or {}).get("fixed") or 0
        passed = (samples or {}).get("passed") or 0
        measurement_present = row["status"] != "unknown" and recorded > 0
        strict = {
            "measurement_present": measurement_present,
            "status": row["status"],
            "stored_status": row["stored_status"],
            "freshness": row["freshness"],
            "reason_code": row["reason_code"],
            "observed_at": row.get("observed_at"),
            "expires_at": row.get("expires_at"),
            "samples": samples,
            "valid_start_denominator": None,
            "user_cancelled": None,
            "user_cancelled_reported": False,
            "sample_pass_pct_registered": (
                _pct(passed, fixed) if measurement_present and fixed > 0 else None
            ),
            "sample_pass_pct_recorded": (
                _pct(passed, recorded) if measurement_present and recorded > 0 else None
            ),
            "sustained_playback_covered": row["status"] == "passed",
            "first_frame_evidence_present": False,
            "first_frame_startup_success_rate_pct": None,
            "failure_in_denominator": True,
        }
        legacy_meta = row.get("legacy") or {}
        legacy = {
            "measurement_present": bool(legacy_meta.get("sampled")),
            "status": legacy_meta.get("status", "unknown"),
            "sampled": bool(legacy_meta.get("sampled")),
            "valid_start_denominator": None,
            "user_cancelled": None,
            "user_cancelled_reported": False,
            "sustained_playback_covered": False,
            "first_frame_evidence_present": False,
            "first_frame_startup_success_rate_pct": None,
        }
        reasons = {
            "legacy_measurement_missing",
            "comparability_context_missing",
            "first_frame_evidence_missing",
        }
        if not measurement_present:
            reasons.add("strict_measurement_missing")
        for code in reasons:
            reason_counts[code] += 1
        comparability = "unknown"
        measurement_state = "unknown"
        comparability_counts[comparability] += 1
        measurement_counts[measurement_state] += 1
        rows.append(
            {
                "row_key": row["row_key"],
                "key_parts": dict(row["key_parts"]),
                "source_id": row["source_id"],
                "terminal_id": row["terminal_id"],
                "strict": strict,
                "legacy": legacy,
                "comparison": {
                    "comparability": comparability,
                    "measurement_state": measurement_state,
                    "reason_codes": sorted(reasons),
                    "sustained_success_delta_pp": None,
                    "first_frame_startup_delta_pp": None,
                },
            }
        )

    matrix_summary = matrix.summarize_rows(payload["rows"])
    passed_rows = matrix_summary["status_counts"]["passed"]
    return {
        "schema": SCHEMA,
        "mode": "current-matrix",
        "evidence_kind": "current-local",
        "method": _method(),
        "validation": "ok" if not app.load_errors else "partial",
        "load_errors": list(app.load_errors),
        "generated_at": payload["generated_at"],
        "policy": dict(payload["policy"]),
        "key_dimensions": list(payload["key_dimensions"]),
        "paths": {"strict": PATH_STRICT, "legacy": PATH_LEGACY},
        "network_groups": list(NETWORK_GROUPS),
        "start_modes": list(START_MODES),
        "fixed_matrix_denominator": payload["fixed_denominator"],
        "summary": {
            "fixed_matrix_denominator": payload["fixed_denominator"],
            "matrix": matrix_summary,
            "sustained_playback_coverage": {
                "denominator_rows": payload["fixed_denominator"],
                "passed_rows": passed_rows,
                "coverage_pct": _pct(passed_rows, payload["fixed_denominator"]),
            },
            "first_frame_startup": {
                "evidence_present": False,
                "success_rate_pct": None,
                "reason_codes": ["first_frame_evidence_missing"],
            },
            "user_cancellations": {
                "reported": False,
                "count": None,
            },
            "row_comparability_counts": {
                state: comparability_counts.get(state, 0)
                for state in COMPARABILITY_STATES
            },
            "row_measurement_counts": {
                state: measurement_counts.get(state, 0)
                for state in MEASUREMENT_STATES
            },
            "reason_counts": dict(sorted(reason_counts.items())),
            "denominator_policy": dict(DENOMINATOR_POLICY),
        },
        "rows": rows,
    }


def _synthetic_packet() -> dict[str, Any]:
    window_1 = ("2026-12-30T03:00:00Z", "2026-12-30T05:00:00Z")
    window_2 = ("2026-12-30T05:00:00Z", "2026-12-30T07:00:00Z")
    window_3 = ("2026-12-30T07:00:00Z", "2026-12-30T09:00:00Z")

    def record(
        record_id: str,
        path: str,
        source_id: str,
        terminal_id: str,
        window: tuple[str, str],
        network: str | None,
        start_mode: str | None,
        outcome: str | None,
        first_frame: str | None = "present",
    ) -> dict[str, Any]:
        item: dict[str, Any] = {
            "record_id": record_id,
            "path": path,
            "source_id": source_id,
            "terminal_id": terminal_id,
            "window_start": window[0],
            "window_end": window[1],
            "outcome": outcome,
            "first_frame": first_frame,
        }
        if network is not None:
            item["network"] = network
        if start_mode is not None:
            item["start_mode"] = start_mode
        if outcome is None:
            item.pop("outcome")
        if first_frame is None:
            item.pop("first_frame")
        return item

    pilot_cold_passed = record(
        "syn-pilot-s2",
        PATH_STRICT,
        "pilot-r1",
        "desktop-mse",
        window_1,
        "net-a",
        "cold",
        "passed",
        "present",
    )
    records = [
        record("syn-pilot-s1", PATH_STRICT, "pilot-r1", "desktop-mse", window_1, "net-a", "cold", "passed", "present"),
        pilot_cold_passed,
        record("syn-pilot-s3", PATH_STRICT, "pilot-r1", "desktop-mse", window_1, "net-a", "cold", "failed", "absent"),
        dict(pilot_cold_passed),
        record("syn-pilot-s4", PATH_STRICT, "pilot-r1", "desktop-mse", window_1, "net-a", "cold", "user_cancelled", "unknown"),
        record("syn-pilot-l1", PATH_LEGACY, "pilot-r1", "desktop-mse", window_1, "net-a", "cold", "passed", "absent"),
        record("syn-pilot-l2", PATH_LEGACY, "pilot-r1", "desktop-mse", window_1, "net-a", "cold", "failed", "absent"),
        record("syn-pilot-l3", PATH_LEGACY, "pilot-r1", "desktop-mse", window_1, "net-a", "cold", "user_cancelled", "unknown"),
        record("syn-pilot-s5", PATH_STRICT, "pilot-r1", "desktop-mse", window_1, "net-a", "warm", "passed", "present"),
        record("syn-pilot-l4", PATH_LEGACY, "pilot-r1", "desktop-mse", window_1, "net-a", "warm", "passed", "present"),
        record("syn-maccms-s1", PATH_STRICT, "maccms", "desktop-mse", window_1, "net-a", "cold", "passed", "unknown"),
        record("syn-maccms-l1", PATH_LEGACY, "maccms", "desktop-mse", window_1, "net-a", "cold", "passed", "present"),
        record("syn-radio-s1", PATH_STRICT, "radio-public", "desktop-mse", window_2, "net-a", "cold", "passed", "present"),
        record("syn-radio-l1", PATH_LEGACY, "radio-public", "desktop-mse", window_3, "net-a", "cold", "passed", "present"),
        record("syn-live-s1", PATH_STRICT, "live-public", "desktop-mse", window_1, "net-a", "cold", "passed", "present"),
        record("syn-live-l1", PATH_LEGACY, "live-public", "desktop-mse", window_1, "net-b", "cold", "passed", "present"),
        record("syn-music-s1", PATH_STRICT, "music-lx-mf", "desktop-mse", window_1, "net-a", "cold", "passed", "present"),
        record("syn-music-l1", PATH_LEGACY, "music-lx-mf", "desktop-mse", window_1, "net-a", "warm", "passed", "present"),
        record("syn-hpp-s1", PATH_STRICT, "hpp", "desktop-mse", window_1, "net-a", "cold", "passed", "present"),
        record("syn-hpp-l1", PATH_LEGACY, "hpp", "desktop-mse", window_1, None, "cold", "passed", "present"),
    ]
    return {"schema": INPUT_SCHEMA, "records": records}


def synthetic_report() -> dict[str, Any]:
    """Return a deterministic sanitized comparison fixture with no playback."""
    report = evaluate_records(_synthetic_packet())
    report["mode"] = "synthetic-comparison"
    report["evidence_kind"] = "synthetic"
    return report


def build_report(
    repo_root: Path = REPO_ROOT,
    *,
    now: datetime | None = None,
    ttl_hours: float = 24.0,
) -> dict[str, Any]:
    """Return both current local records and the synthetic comparison."""
    return {
        "schema": SCHEMA,
        "method": _method(),
        "current": current_report(repo_root, now=now, ttl_hours=ttl_hours),
        "synthetic": synthetic_report(),
    }


def _error_report(code: str) -> dict[str, Any]:
    return {
        "schema": SCHEMA,
        "mode": "input-error",
        "evidence_kind": "offline-input",
        "method": _method(),
        "validation": "rejected",
        "violations": [code],
    }


def _load_packet(path: str) -> Any:
    if path == "-":
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    else:
        with Path(path).open("rb") as handle:
            raw = handle.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        raise ValueError("input_too_large")
    return json.loads(raw.decode("utf-8"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Offline MyTV 0.17.2 strict-direct versus legacy-proxy coverage comparison"
    )
    parser.add_argument("--repo-root", type=Path, default=REPO_ROOT)
    parser.add_argument("--ttl-hours", type=float, default=24.0)
    parser.add_argument(
        "--now",
        help="fixed ISO timestamp with timezone for deterministic current matrix output",
    )
    exclusive = parser.add_mutually_exclusive_group()
    exclusive.add_argument("--synthetic-only", action="store_true")
    exclusive.add_argument("--current-only", action="store_true")
    exclusive.add_argument("--input", metavar="PATH", help="sanitized offline comparison packet, or -")
    args = parser.parse_args(argv)
    if args.ttl_hours < 0:
        parser.error("--ttl-hours must be non-negative")
    fixed_now = None
    if args.now is not None:
        fixed_now = _parse_timestamp(args.now)
        if fixed_now is None:
            parser.error("--now must be an ISO timestamp with timezone")

    if args.input is not None:
        try:
            packet = _load_packet(args.input)
        except (OSError, UnicodeError):
            print(json.dumps(_error_report("input_unreadable"), ensure_ascii=False, indent=2))
            return 2
        except (json.JSONDecodeError, ValueError) as exc:
            code = str(exc) if str(exc) == "input_too_large" else "input_invalid_json"
            print(json.dumps(_error_report(code), ensure_ascii=False, indent=2))
            return 2
        output = evaluate_records(packet)
    elif args.synthetic_only:
        output = synthetic_report()
    elif args.current_only:
        output = current_report(args.repo_root, now=fixed_now, ttl_hours=args.ttl_hours)
    else:
        output = build_report(args.repo_root, now=fixed_now, ttl_hours=args.ttl_hours)
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
