#!/usr/bin/env python3
"""Offline Bilibili strict-direct pilot evidence gate and rollback drill.

This module is intentionally offline and side-effect free. It never opens a
network connection, launches Chrome, reads credentials or environment files,
or executes a rollback. It evaluates a fixed, desensitized evidence document
and emits only fixed reason codes, booleans and integer counters.

The gate treats missing measurements as unknown and rejects them. It never
coerces a missing count to zero. Cloud-side media egress is expected to be zero
at Worker, Bridge, Resolver, HGhub and ECS; the client must show positive direct
media traffic with matching origin attribution and no legacy proxy use.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any, Iterable

SCHEMA = "mytv.egress-gate.v1"

CLOUD_LAYERS = ("worker", "bridge", "resolver", "hghub", "ecs")
CLIENT_LAYER = "client"
REQUIRED_LAYERS = CLOUD_LAYERS + (CLIENT_LAYER,)

SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")

STRICT_SOURCE_ALIASES = frozenset({"bilibili"})
ROLLBACK_TRIGGERS = frozenset(
    {
        "strict_session_violation",
        "operator_stop",
        "service_regression",
    }
)
ROLLBACK_USER_RESULTS = frozenset({"unavailable", "approved_alternative"})

PACKET_KEYS = frozenset({"schema", "strict_window", "legacy_control", "rollback_drill"})
STRICT_WINDOW_KEYS = frozenset(
    {
        "window_id",
        "environment",
        "source_alias",
        "source_revision",
        "pilot_group",
        "policy",
        "build_revision",
        "config_revision",
        "coverage",
        "playback",
        "layers",
    }
)
COVERAGE_KEYS = frozenset(
    {
        "all_outbound_entrypoints_classified",
        "window_clock_verified",
        "telemetry_redacted",
    }
)
PLAYBACK_KEYS = frozenset({"observed", "sustained"})
CLOUD_LAYER_KEYS = frozenset({"measurement", "media", "blocked", "counter_self_test"})
CLIENT_LAYER_KEYS = frozenset(
    {
        "measurement",
        "media",
        "direct",
        "origin_observed",
        "legacy_proxy",
        "blocked",
        "runtime",
    }
)
COUNTER_PAIR_KEYS = frozenset({"requests", "bytes"})
CLOUD_BLOCKED_KEYS = frozenset({"expected", "unexpected"})
CLIENT_BLOCKED_KEYS = frozenset({"unexpected"})
RUNTIME_KEYS = frozenset(
    {
        "real_chrome",
        "isolated_profile",
        "anonymous",
        "public_https_only",
        "approved_public_anonymous_https",
        "tls_verification",
        "custom_headers",
        "credentials_or_cookies",
        "unapproved_redirects",
    }
)
LEGACY_CONTROL_KEYS = frozenset(
    {
        "window_id",
        "environment",
        "policy",
        "measurement",
        "media",
        "client_received",
        "independent_switch_verified",
        "auto_fallback_from_strict",
        "claimed_strict",
    }
)
ROLLBACK_KEYS = frozenset(
    {
        "drill_id",
        "environment",
        "trigger",
        "measurement",
        "rollback_target_verified",
        "bindings_verified",
        "sw_cache_versions_checked",
        "deny_path_verified",
        "database_restore_performed",
        "strict_group_disabled",
        "new_strict_plans_issued",
        "automatic_legacy_fallback",
        "rolled_back_artifact_defaults_to_proxy",
        "network_deny_retained",
        "network_deny_probe",
        "user_result",
        "layers",
    }
)
DENY_PROBE_KEYS = frozenset({"attempts", "blocked_before_egress"})
ROLLBACK_CLIENT_KEYS = frozenset(
    {
        "measurement",
        "media",
        "legacy_proxy",
        "automatic_fallback",
        "strict_plans_issued",
        "user_notice_shown",
    }
)


class _Findings:
    """Collect fixed, desensitized findings without retaining raw input text."""

    def __init__(self) -> None:
        self.unknowns: set[tuple[str, str, str]] = set()
        self.violations: set[tuple[str, str, str]] = set()

    def unknown(self, section: str, layer: str | None, code: str) -> None:
        self.unknowns.add((section, layer or "", code))

    def violation(self, section: str, layer: str | None, code: str) -> None:
        self.violations.add((section, layer or "", code))


def _is_safe_token(value: Any) -> bool:
    return isinstance(value, str) and SAFE_TOKEN_RE.fullmatch(value) is not None


def _check_object(
    value: Any,
    allowed_keys: frozenset[str],
    section: str,
    layer: str | None,
    findings: _Findings,
) -> bool:
    if not isinstance(value, dict):
        findings.unknown(section, layer, "measurement_invalid")
        return False
    if set(value) - allowed_keys:
        findings.violation(section, layer, "unexpected_field")
    return True


def _read_int(
    obj: dict[str, Any],
    key: str,
    section: str,
    layer: str | None,
    findings: _Findings,
) -> int | None:
    value = obj.get(key)
    if value is None:
        findings.unknown(section, layer, "measurement_missing")
        return None
    if type(value) is not int:
        findings.unknown(section, layer, "measurement_invalid")
        return None
    if value < 0:
        findings.violation(section, layer, "negative_count")
        return None
    return value


def _read_bool_value(
    obj: dict[str, Any],
    key: str,
    section: str,
    layer: str | None,
    findings: _Findings,
) -> bool | None:
    value = obj.get(key)
    if value is None:
        findings.unknown(section, layer, "measurement_missing")
        return None
    if type(value) is not bool:
        findings.unknown(section, layer, "measurement_invalid")
        return None
    return value


def _read_required_bool(
    obj: dict[str, Any],
    key: str,
    required: bool,
    violation_code: str,
    section: str,
    layer: str | None,
    findings: _Findings,
) -> bool | None:
    value = _read_bool_value(obj, key, section, layer, findings)
    if value is not None and value is not required:
        findings.violation(section, layer, violation_code)
    return value


def _read_token(
    obj: dict[str, Any],
    key: str,
    section: str,
    layer: str | None,
    findings: _Findings,
    *,
    missing_code: str = "metadata_missing",
    invalid_code: str = "invalid_metadata",
) -> str | None:
    value = obj.get(key)
    if value is None:
        findings.unknown(section, layer, missing_code)
        return None
    if not _is_safe_token(value):
        findings.violation(section, layer, invalid_code)
        return None
    return value


def _read_enum(
    obj: dict[str, Any],
    key: str,
    allowed: frozenset[str],
    invalid_code: str,
    section: str,
    layer: str | None,
    findings: _Findings,
    *,
    missing_code: str = "measurement_missing",
) -> str | None:
    value = obj.get(key)
    if value is None:
        findings.unknown(section, layer, missing_code)
        return None
    if not isinstance(value, str) or value not in allowed:
        findings.violation(section, layer, invalid_code)
        return None
    return value


def _child_object(
    parent: dict[str, Any],
    key: str,
    allowed_keys: frozenset[str],
    section: str,
    layer: str | None,
    findings: _Findings,
) -> dict[str, Any] | None:
    value = parent.get(key)
    if value is None:
        findings.unknown(section, layer, "measurement_missing")
        return None
    if not isinstance(value, dict):
        findings.unknown(section, layer, "measurement_invalid")
        return None
    if set(value) - allowed_keys:
        findings.violation(section, layer, "unexpected_field")
    return value


def _read_pair(
    parent: dict[str, Any],
    key: str,
    section: str,
    layer: str | None,
    findings: _Findings,
) -> tuple[int | None, int | None]:
    pair = _child_object(parent, key, COUNTER_PAIR_KEYS, section, layer, findings)
    if pair is None:
        return None, None
    requests = _read_int(pair, "requests", section, layer, findings)
    byte_count = _read_int(pair, "bytes", section, layer, findings)
    return requests, byte_count


def _measurement_complete(
    obj: dict[str, Any],
    section: str,
    layer: str | None,
    findings: _Findings,
) -> bool:
    value = obj.get("measurement")
    if value is None:
        findings.unknown(section, layer, "measurement_missing")
        return False
    if not isinstance(value, str):
        findings.unknown(section, layer, "measurement_invalid")
        return False
    if value != "complete":
        findings.unknown(section, layer, "measurement_incomplete")
        return False
    return True


def _empty_cloud_summary() -> dict[str, Any]:
    return {
        "measured": False,
        "media_requests": None,
        "media_bytes": None,
        "expected_blocked_attempts": None,
        "unexpected_blocked_attempts": None,
        "counter_self_test_requests": None,
        "counter_self_test_bytes": None,
    }


def _check_cloud_layer(
    raw: Any,
    section: str,
    layer: str,
    findings: _Findings,
) -> dict[str, Any]:
    summary = _empty_cloud_summary()
    if raw is None:
        findings.unknown(section, layer, "measurement_missing")
        return summary
    if not _check_object(raw, CLOUD_LAYER_KEYS, section, layer, findings):
        return summary
    if not _measurement_complete(raw, section, layer, findings):
        return summary

    summary["measured"] = True
    media_requests, media_bytes = _read_pair(raw, "media", section, layer, findings)
    summary["media_requests"] = media_requests
    summary["media_bytes"] = media_bytes
    if media_requests is not None and media_bytes is not None:
        if media_requests != 0 or media_bytes != 0:
            findings.violation(section, layer, "cloud_media_egress")

    blocked = _child_object(raw, "blocked", CLOUD_BLOCKED_KEYS, section, layer, findings)
    if blocked is not None:
        expected = _read_int(blocked, "expected", section, layer, findings)
        unexpected = _read_int(blocked, "unexpected", section, layer, findings)
        summary["expected_blocked_attempts"] = expected
        summary["unexpected_blocked_attempts"] = unexpected
        if unexpected is not None and unexpected != 0:
            findings.violation(section, layer, "unexpected_cloud_block")

    self_test_requests, self_test_bytes = _read_pair(
        raw,
        "counter_self_test",
        section,
        layer,
        findings,
    )
    summary["counter_self_test_requests"] = self_test_requests
    summary["counter_self_test_bytes"] = self_test_bytes
    if self_test_requests is not None and self_test_bytes is not None:
        if self_test_requests <= 0 or self_test_bytes <= 0:
            findings.violation(section, layer, "counter_growth_unverified")
    return summary


def _empty_client_summary() -> dict[str, Any]:
    return {
        "measured": False,
        "media_requests": None,
        "media_bytes": None,
        "direct_requests": None,
        "direct_bytes": None,
        "origin_observed_requests": None,
        "origin_observed_bytes": None,
        "legacy_proxy_requests": None,
        "legacy_proxy_bytes": None,
        "unexpected_blocked_attempts": None,
    }


def _check_runtime(raw: dict[str, Any], findings: _Findings) -> None:
    runtime = _child_object(raw, "runtime", RUNTIME_KEYS, "strict", CLIENT_LAYER, findings)
    if runtime is None:
        return
    _read_required_bool(
        runtime, "real_chrome", True, "not_real_chrome", "strict", CLIENT_LAYER, findings
    )
    _read_required_bool(
        runtime,
        "isolated_profile",
        True,
        "profile_not_isolated",
        "strict",
        CLIENT_LAYER,
        findings,
    )
    _read_required_bool(
        runtime, "anonymous", True, "not_anonymous", "strict", CLIENT_LAYER, findings
    )
    _read_required_bool(
        runtime,
        "public_https_only",
        True,
        "media_not_public_anonymous_https",
        "strict",
        CLIENT_LAYER,
        findings,
    )
    _read_required_bool(
        runtime,
        "approved_public_anonymous_https",
        True,
        "media_not_approved_public_anonymous_https",
        "strict",
        CLIENT_LAYER,
        findings,
    )
    tls = runtime.get("tls_verification")
    if tls is None:
        findings.unknown("strict", CLIENT_LAYER, "measurement_missing")
    elif not isinstance(tls, str):
        findings.unknown("strict", CLIENT_LAYER, "measurement_invalid")
    elif tls != "enabled":
        findings.violation("strict", CLIENT_LAYER, "tls_verification_not_enabled")
    _read_required_bool(
        runtime,
        "custom_headers",
        False,
        "custom_headers_present",
        "strict",
        CLIENT_LAYER,
        findings,
    )
    _read_required_bool(
        runtime,
        "credentials_or_cookies",
        False,
        "credentials_or_cookies_present",
        "strict",
        CLIENT_LAYER,
        findings,
    )
    redirects = _read_int(runtime, "unapproved_redirects", "strict", CLIENT_LAYER, findings)
    if redirects is not None and redirects != 0:
        findings.violation("strict", CLIENT_LAYER, "unapproved_redirect_observed")


def _check_client_layer(raw: Any, findings: _Findings) -> dict[str, Any]:
    summary = _empty_client_summary()
    if raw is None:
        findings.unknown("strict", CLIENT_LAYER, "measurement_missing")
        return summary
    if not _check_object(raw, CLIENT_LAYER_KEYS, "strict", CLIENT_LAYER, findings):
        return summary
    if not _measurement_complete(raw, "strict", CLIENT_LAYER, findings):
        return summary

    summary["measured"] = True
    media_requests, media_bytes = _read_pair(raw, "media", "strict", CLIENT_LAYER, findings)
    direct_requests, direct_bytes = _read_pair(raw, "direct", "strict", CLIENT_LAYER, findings)
    origin_requests, origin_bytes = _read_pair(
        raw, "origin_observed", "strict", CLIENT_LAYER, findings
    )
    legacy_requests, legacy_bytes = _read_pair(
        raw, "legacy_proxy", "strict", CLIENT_LAYER, findings
    )

    summary["media_requests"] = media_requests
    summary["media_bytes"] = media_bytes
    summary["direct_requests"] = direct_requests
    summary["direct_bytes"] = direct_bytes
    summary["origin_observed_requests"] = origin_requests
    summary["origin_observed_bytes"] = origin_bytes
    summary["legacy_proxy_requests"] = legacy_requests
    summary["legacy_proxy_bytes"] = legacy_bytes

    if media_requests is not None and media_bytes is not None:
        if media_requests <= 0 or media_bytes <= 0:
            findings.violation("strict", CLIENT_LAYER, "client_direct_traffic_missing")

    if (
        media_requests is not None
        and media_bytes is not None
        and direct_requests is not None
        and direct_bytes is not None
    ):
        if direct_requests != media_requests or direct_bytes != media_bytes:
            findings.violation("strict", CLIENT_LAYER, "client_not_direct_only")

    if (
        media_requests is not None
        and media_bytes is not None
        and origin_requests is not None
        and origin_bytes is not None
    ):
        if origin_requests != media_requests or origin_bytes != media_bytes:
            findings.violation("strict", CLIENT_LAYER, "origin_attribution_mismatch")

    if legacy_requests is not None and legacy_bytes is not None:
        if legacy_requests != 0 or legacy_bytes != 0:
            findings.violation("strict", CLIENT_LAYER, "client_legacy_proxy_used")

    blocked = _child_object(raw, "blocked", CLIENT_BLOCKED_KEYS, "strict", CLIENT_LAYER, findings)
    if blocked is not None:
        unexpected = _read_int(blocked, "unexpected", "strict", CLIENT_LAYER, findings)
        summary["unexpected_blocked_attempts"] = unexpected
        if unexpected is not None and unexpected != 0:
            findings.violation("strict", CLIENT_LAYER, "unexpected_client_block")

    _check_runtime(raw, findings)
    return summary


def _strict_layers(raw: dict[str, Any], findings: _Findings) -> dict[str, Any]:
    layers = raw.get("layers")
    output: dict[str, Any] = {
        layer: (_empty_client_summary() if layer == CLIENT_LAYER else _empty_cloud_summary())
        for layer in REQUIRED_LAYERS
    }
    if not isinstance(layers, dict):
        if layers is None:
            findings.unknown("strict", None, "measurement_missing")
        else:
            findings.unknown("strict", None, "measurement_invalid")
        return output

    extra = set(layers) - set(REQUIRED_LAYERS)
    if extra:
        findings.violation("strict", None, "unclassified_egress_layer")

    for layer in CLOUD_LAYERS:
        output[layer] = _check_cloud_layer(layers.get(layer), "strict", layer, findings)
    output[CLIENT_LAYER] = _check_client_layer(layers.get(CLIENT_LAYER), findings)

    expected_values = [
        output[layer]["expected_blocked_attempts"] for layer in CLOUD_LAYERS
    ]
    if all(value is not None for value in expected_values):
        if sum(value for value in expected_values if value is not None) <= 0:
            findings.violation("strict", None, "blocked_path_not_tested")
    return output


def _check_strict_window(raw: Any, findings: _Findings) -> tuple[dict[str, Any], str | None]:
    summary: dict[str, Any] = {
        "window_recorded": False,
        "source_alias": None,
        "layers": {
            layer: (
                _empty_client_summary() if layer == CLIENT_LAYER else _empty_cloud_summary()
            )
            for layer in REQUIRED_LAYERS
        },
    }
    if raw is None:
        findings.unknown("strict", None, "strict_window_missing")
        return summary, None
    if not _check_object(raw, STRICT_WINDOW_KEYS, "strict", None, findings):
        return summary, None

    window_id = _read_token(
        raw,
        "window_id",
        "strict",
        None,
        findings,
        missing_code="metadata_missing",
        invalid_code="invalid_window_id",
    )
    environment = _read_enum(
        raw,
        "environment",
        frozenset({"isolated"}),
        "non_isolated_environment",
        "strict",
        None,
        findings,
        missing_code="metadata_missing",
    )
    alias = _read_enum(
        raw,
        "source_alias",
        STRICT_SOURCE_ALIASES,
        "unsupported_pilot_source",
        "strict",
        None,
        findings,
        missing_code="metadata_missing",
    )
    _read_token(raw, "source_revision", "strict", None, findings)
    _read_token(raw, "pilot_group", "strict", None, findings)
    _read_enum(
        raw,
        "policy",
        frozenset({"strict-direct"}),
        "policy_not_strict_direct",
        "strict",
        None,
        findings,
        missing_code="metadata_missing",
    )
    build_revision = _read_token(raw, "build_revision", "strict", None, findings)
    config_revision = _read_token(raw, "config_revision", "strict", None, findings)
    summary["window_recorded"] = bool(
        window_id and environment == "isolated" and build_revision and config_revision
    )
    summary["source_alias"] = alias

    coverage = _child_object(raw, "coverage", COVERAGE_KEYS, "strict", None, findings)
    if coverage is not None:
        _read_required_bool(
            coverage,
            "all_outbound_entrypoints_classified",
            True,
            "outbound_coverage_unproven",
            "strict",
            None,
            findings,
        )
        _read_required_bool(
            coverage,
            "window_clock_verified",
            True,
            "window_clock_unverified",
            "strict",
            None,
            findings,
        )
        _read_required_bool(
            coverage,
            "telemetry_redacted",
            True,
            "telemetry_not_redacted",
            "strict",
            None,
            findings,
        )

    playback = _child_object(raw, "playback", PLAYBACK_KEYS, "strict", None, findings)
    if playback is not None:
        _read_required_bool(
            playback,
            "observed",
            True,
            "playback_not_observed",
            "strict",
            None,
            findings,
        )
        _read_required_bool(
            playback,
            "sustained",
            True,
            "sustained_playback_unproven",
            "strict",
            None,
            findings,
        )

    summary["layers"] = _strict_layers(raw, findings)
    return summary, window_id


def _empty_legacy_summary() -> dict[str, Any]:
    return {
        "measured": False,
        "media_requests": None,
        "media_bytes": None,
        "client_received_requests": None,
        "client_received_bytes": None,
        "isolated_from_strict": None,
        "excluded_from_strict": None,
    }


def _check_legacy_control(
    raw: Any,
    strict_window_id: str | None,
    findings: _Findings,
) -> dict[str, Any]:
    summary = _empty_legacy_summary()
    if raw is None:
        findings.unknown("legacy_control", None, "legacy_control_missing")
        return summary
    if not _check_object(raw, LEGACY_CONTROL_KEYS, "legacy_control", None, findings):
        return summary

    window_id = _read_token(
        raw,
        "window_id",
        "legacy_control",
        None,
        findings,
        invalid_code="invalid_window_id",
    )
    isolated = window_id is not None and (
        strict_window_id is None or window_id != strict_window_id
    )
    if window_id is not None and strict_window_id is not None and window_id == strict_window_id:
        findings.violation("legacy_control", None, "legacy_control_not_isolated")
        isolated = False

    _read_enum(
        raw,
        "environment",
        frozenset({"isolated"}),
        "non_isolated_environment",
        "legacy_control",
        None,
        findings,
        missing_code="metadata_missing",
    )
    policy = _read_enum(
        raw,
        "policy",
        frozenset({"legacy-proxy"}),
        "legacy_policy_invalid",
        "legacy_control",
        None,
        findings,
        missing_code="metadata_missing",
    )
    summary["measured"] = _measurement_complete(raw, "legacy_control", None, findings)

    media_requests, media_bytes = _read_pair(
        raw, "media", "legacy_control", None, findings
    )
    received_requests, received_bytes = _read_pair(
        raw, "client_received", "legacy_control", None, findings
    )
    summary["media_requests"] = media_requests
    summary["media_bytes"] = media_bytes
    summary["client_received_requests"] = received_requests
    summary["client_received_bytes"] = received_bytes

    if media_requests is not None and media_bytes is not None:
        if media_requests <= 0 or media_bytes <= 0:
            findings.violation("legacy_control", None, "legacy_control_not_exercised")
    if (
        media_requests is not None
        and media_bytes is not None
        and received_requests is not None
        and received_bytes is not None
    ):
        if received_requests != media_requests or received_bytes != media_bytes:
            findings.violation("legacy_control", None, "legacy_path_mismatch")

    _read_required_bool(
        raw,
        "independent_switch_verified",
        True,
        "legacy_switch_not_verified",
        "legacy_control",
        None,
        findings,
    )
    auto_fallback = _read_required_bool(
        raw,
        "auto_fallback_from_strict",
        False,
        "legacy_auto_fallback",
        "legacy_control",
        None,
        findings,
    )
    claimed_strict = _read_required_bool(
        raw,
        "claimed_strict",
        False,
        "legacy_claimed_as_strict",
        "legacy_control",
        None,
        findings,
    )
    summary["isolated_from_strict"] = isolated if window_id is not None else None
    if policy is not None and auto_fallback is not None and claimed_strict is not None:
        summary["excluded_from_strict"] = bool(
            policy == "legacy-proxy" and isolated and not auto_fallback and not claimed_strict
        )
    return summary


def _empty_rollback_client_summary() -> dict[str, Any]:
    return {
        "measured": False,
        "media_requests": None,
        "media_bytes": None,
        "legacy_proxy_requests": None,
        "legacy_proxy_bytes": None,
        "automatic_fallback_requests": None,
        "automatic_fallback_bytes": None,
        "strict_plans_issued": None,
        "user_notice_shown": None,
    }


def _empty_rollback_summary() -> dict[str, Any]:
    return {
        "measured": False,
        "strict_group_disabled": None,
        "new_strict_plans_issued": None,
        "automatic_legacy_fallback_requests": None,
        "automatic_legacy_fallback_bytes": None,
        "rolled_back_artifact_defaults_to_proxy": None,
        "network_deny_retained": None,
        "deny_probe_attempts": None,
        "deny_probe_blocked_before_egress": None,
        "database_restore_performed": None,
        "layers": {
            layer: (
                _empty_rollback_client_summary()
                if layer == CLIENT_LAYER
                else _empty_cloud_summary()
            )
            for layer in REQUIRED_LAYERS
        },
    }


def _check_rollback_client_layer(raw: Any, findings: _Findings) -> dict[str, Any]:
    summary = _empty_rollback_client_summary()
    if raw is None:
        findings.unknown("rollback", CLIENT_LAYER, "measurement_missing")
        return summary
    if not _check_object(
        raw, ROLLBACK_CLIENT_KEYS, "rollback", CLIENT_LAYER, findings
    ):
        return summary
    if not _measurement_complete(raw, "rollback", CLIENT_LAYER, findings):
        return summary

    summary["measured"] = True
    media_requests, media_bytes = _read_pair(raw, "media", "rollback", CLIENT_LAYER, findings)
    legacy_requests, legacy_bytes = _read_pair(
        raw, "legacy_proxy", "rollback", CLIENT_LAYER, findings
    )
    fallback_requests, fallback_bytes = _read_pair(
        raw, "automatic_fallback", "rollback", CLIENT_LAYER, findings
    )
    summary["media_requests"] = media_requests
    summary["media_bytes"] = media_bytes
    summary["legacy_proxy_requests"] = legacy_requests
    summary["legacy_proxy_bytes"] = legacy_bytes
    summary["automatic_fallback_requests"] = fallback_requests
    summary["automatic_fallback_bytes"] = fallback_bytes

    if media_requests is not None and media_bytes is not None:
        if media_requests != 0 or media_bytes != 0:
            findings.violation("rollback", CLIENT_LAYER, "rollback_client_media_egress")
    if legacy_requests is not None and legacy_bytes is not None:
        if legacy_requests != 0 or legacy_bytes != 0:
            findings.violation("rollback", CLIENT_LAYER, "rollback_client_legacy_proxy")
    if fallback_requests is not None and fallback_bytes is not None:
        if fallback_requests != 0 or fallback_bytes != 0:
            findings.violation("rollback", CLIENT_LAYER, "rollback_client_auto_fallback")

    strict_plans = _read_int(
        raw, "strict_plans_issued", "rollback", CLIENT_LAYER, findings
    )
    summary["strict_plans_issued"] = strict_plans
    if strict_plans is not None and strict_plans != 0:
        findings.violation("rollback", CLIENT_LAYER, "new_strict_plans_after_rollback")
    notice = _read_required_bool(
        raw,
        "user_notice_shown",
        True,
        "rollback_notice_missing",
        "rollback",
        CLIENT_LAYER,
        findings,
    )
    summary["user_notice_shown"] = notice
    return summary


def _check_rollback_layers(raw: dict[str, Any], findings: _Findings) -> dict[str, Any]:
    layers = raw.get("layers")
    output: dict[str, Any] = {
        layer: (
            _empty_rollback_client_summary()
            if layer == CLIENT_LAYER
            else _empty_cloud_summary()
        )
        for layer in REQUIRED_LAYERS
    }
    if not isinstance(layers, dict):
        if layers is None:
            findings.unknown("rollback", None, "measurement_missing")
        else:
            findings.unknown("rollback", None, "measurement_invalid")
        return output

    extra = set(layers) - set(REQUIRED_LAYERS)
    if extra:
        findings.violation("rollback", None, "unclassified_egress_layer")

    for layer in CLOUD_LAYERS:
        output[layer] = _check_cloud_layer(layers.get(layer), "rollback", layer, findings)
    output[CLIENT_LAYER] = _check_rollback_client_layer(layers.get(CLIENT_LAYER), findings)
    return output


def _check_rollback_drill(raw: Any, findings: _Findings) -> dict[str, Any]:
    summary = _empty_rollback_summary()
    if raw is None:
        findings.unknown("rollback", None, "rollback_drill_missing")
        return summary
    if not _check_object(raw, ROLLBACK_KEYS, "rollback", None, findings):
        return summary

    _read_token(
        raw,
        "drill_id",
        "rollback",
        None,
        findings,
        invalid_code="invalid_drill_id",
    )
    _read_enum(
        raw,
        "environment",
        frozenset({"isolated"}),
        "non_isolated_environment",
        "rollback",
        None,
        findings,
        missing_code="metadata_missing",
    )
    _read_enum(
        raw,
        "trigger",
        ROLLBACK_TRIGGERS,
        "invalid_rollback_trigger",
        "rollback",
        None,
        findings,
        missing_code="metadata_missing",
    )
    summary["measured"] = _measurement_complete(raw, "rollback", None, findings)

    _read_required_bool(
        raw,
        "rollback_target_verified",
        True,
        "rollback_target_unverified",
        "rollback",
        None,
        findings,
    )
    _read_required_bool(
        raw,
        "bindings_verified",
        True,
        "bindings_unverified",
        "rollback",
        None,
        findings,
    )
    _read_required_bool(
        raw,
        "sw_cache_versions_checked",
        True,
        "sw_cache_unverified",
        "rollback",
        None,
        findings,
    )
    _read_required_bool(
        raw,
        "deny_path_verified",
        True,
        "deny_path_unverified",
        "rollback",
        None,
        findings,
    )
    database_restore = _read_bool_value(
        raw, "database_restore_performed", "rollback", None, findings
    )
    summary["database_restore_performed"] = database_restore
    if database_restore is True:
        findings.violation("rollback", None, "database_restore_out_of_scope")

    disabled = _read_bool_value(
        raw, "strict_group_disabled", "rollback", None, findings
    )
    summary["strict_group_disabled"] = disabled
    if disabled is False:
        findings.violation("rollback", None, "strict_group_not_disabled")

    new_plans = _read_int(raw, "new_strict_plans_issued", "rollback", None, findings)
    summary["new_strict_plans_issued"] = new_plans
    if new_plans is not None and new_plans != 0:
        findings.violation("rollback", None, "new_strict_plans_after_rollback")

    fallback_requests, fallback_bytes = _read_pair(
        raw, "automatic_legacy_fallback", "rollback", None, findings
    )
    summary["automatic_legacy_fallback_requests"] = fallback_requests
    summary["automatic_legacy_fallback_bytes"] = fallback_bytes
    if fallback_requests is not None and fallback_bytes is not None:
        if fallback_requests != 0 or fallback_bytes != 0:
            findings.violation("rollback", None, "automatic_legacy_fallback_observed")

    defaults_to_proxy = _read_bool_value(
        raw,
        "rolled_back_artifact_defaults_to_proxy",
        "rollback",
        None,
        findings,
    )
    deny_retained = _read_bool_value(
        raw, "network_deny_retained", "rollback", None, findings
    )
    summary["rolled_back_artifact_defaults_to_proxy"] = defaults_to_proxy
    summary["network_deny_retained"] = deny_retained
    if deny_retained is False:
        if defaults_to_proxy is True:
            findings.violation(
                "rollback", None, "proxy_default_rollback_without_network_deny"
            )
        else:
            findings.violation("rollback", None, "network_deny_released")

    probe = _child_object(
        raw, "network_deny_probe", DENY_PROBE_KEYS, "rollback", None, findings
    )
    if probe is not None:
        attempts = _read_int(probe, "attempts", "rollback", None, findings)
        blocked = _read_int(
            probe, "blocked_before_egress", "rollback", None, findings
        )
        summary["deny_probe_attempts"] = attempts
        summary["deny_probe_blocked_before_egress"] = blocked
        if attempts is not None and attempts <= 0:
            findings.violation("rollback", None, "deny_probe_missing")
        if attempts is not None and blocked is not None and blocked != attempts:
            findings.violation("rollback", None, "deny_probe_not_blocked")

    _read_enum(
        raw,
        "user_result",
        ROLLBACK_USER_RESULTS,
        "invalid_user_result",
        "rollback",
        None,
        findings,
        missing_code="metadata_missing",
    )
    summary["layers"] = _check_rollback_layers(raw, findings)
    return summary


def _sorted_findings(items: set[tuple[str, str, str]]) -> list[dict[str, Any]]:
    return [
        {"section": section, "layer": layer or None, "code": code}
        for section, layer, code in sorted(items)
    ]


def evaluate_evidence(packet: Any) -> dict[str, Any]:
    """Evaluate one synthetic or desensitized evidence packet offline.

    The return value contains only fixed field names, fixed enum values,
    booleans and integer counters (or ``None`` when a measurement is missing).
    Raw input strings and unexpected field names are never echoed.
    """
    findings = _Findings()
    strict_summary: dict[str, Any] = {
        "window_recorded": False,
        "source_alias": None,
        "layers": {
            layer: (_empty_client_summary() if layer == CLIENT_LAYER else _empty_cloud_summary())
            for layer in REQUIRED_LAYERS
        },
    }
    legacy_summary = _empty_legacy_summary()
    rollback_summary = _empty_rollback_summary()

    if not isinstance(packet, dict):
        findings.unknown("input", None, "evidence_not_object")
    else:
        if set(packet) - PACKET_KEYS:
            findings.violation("input", None, "unexpected_field")
        if packet.get("schema") != SCHEMA:
            if packet.get("schema") is None:
                findings.unknown("input", None, "schema_missing")
            else:
                findings.violation("input", None, "schema_unsupported")

        strict_summary, strict_window_id = _check_strict_window(
            packet.get("strict_window"), findings
        )
        legacy_summary = _check_legacy_control(
            packet.get("legacy_control"), strict_window_id, findings
        )
        rollback_summary = _check_rollback_drill(
            packet.get("rollback_drill"), findings
        )

    unknown_list = _sorted_findings(findings.unknowns)
    violation_list = _sorted_findings(findings.violations)
    reasons = sorted(
        {item[2] for item in findings.unknowns | findings.violations}
    )
    decision = "pass" if not unknown_list and not violation_list else "reject"

    return {
        "schema": SCHEMA,
        "decision": decision,
        "reasons": reasons,
        "unknowns": unknown_list,
        "violations": violation_list,
        "strict": strict_summary,
        "legacy_control": legacy_summary,
        "rollback": rollback_summary,
    }


def _load_evidence(path: str) -> Any:
    if path == "-":
        return json.load(sys.stdin)
    with Path(path).open("r", encoding="utf-8") as handle:
        return json.load(handle)


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Offline MyTV Bilibili strict-direct pilot evidence gate "
            "(no network, no browser, no rollback execution)"
        )
    )
    parser.add_argument(
        "--evidence",
        required=True,
        help="fixed-schema desensitized evidence JSON path, or - for stdin",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    try:
        packet = _load_evidence(args.evidence)
    except (OSError, UnicodeError, json.JSONDecodeError):
        print(
            json.dumps(
                {
                    "schema": SCHEMA,
                    "decision": "error",
                    "reasons": ["input_unreadable"],
                },
                ensure_ascii=False,
                sort_keys=True,
            )
        )
        return 2

    result = evaluate_evidence(packet)
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0 if result["decision"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
