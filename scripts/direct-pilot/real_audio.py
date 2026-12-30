#!/usr/bin/env python3
"""MyTV 0.17.1 A4 isolated real radio/music validation harness.

The harness has three narrow responsibilities:

1. Pre-register public radio samples that already exist as server-side entries
   in ``src/worker/lib/radio-builtin.ts``.  Raw stream addresses stay in that
   existing server-side source and are read into process memory at runtime;
   they never enter this file, stdout, the report, or an exception message.
2. Hand the in-memory address to the shared same-directory
   ``real_browser.probe(url, kind, seconds=30)`` implementation.  No resolver,
   bridge, Worker, plugin host, or production endpoint is called from here.
3. Keep three observations distinct: a first-audio proxy event (``first_audio``
   or a media-element ``playing`` event), zero/observed local-harness proxy
   requests, and quantitative sustained progress over the observation window.
   Acceptance is computed locally: transport ``sent>0``, ``status=="ok"``,
   steady progress >=60% of the 30-second observation and effective window
   >=60% of that observation; the upstream ``sustained_progress`` flag is
   recorded but not trusted.

Only public anonymous HTTPS media with no query string, fragment, or
credentials is eligible.  The script sets no custom headers, cookies,
referrers, or credentials, does not alter Chromium TLS verification, and
performs no direct network request of its own.
"""

from __future__ import annotations

import argparse
import importlib
import ipaddress
import json
import math
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping
from urllib.parse import urlsplit

sys.dont_write_bytecode = True

SCHEMA = "mytv.real-audio.v1"
REPO_ROOT = Path(__file__).resolve().parents[2]
RADIO_BUILTIN_REL = "src/worker/lib/radio-builtin.ts"
PROBE_SECONDS = 30
SUSTAINED_PROGRESS_RATIO = 0.60
MAX_URL_LENGTH = 4096

CONTROL_URL_ENV = "MYTV_REAL_AUDIO_CONTROL_URL"
CONTROL_LICENSE_ENV = "MYTV_REAL_AUDIO_CONTROL_LICENSE"
CONTROL_KIND_ENV = "MYTV_REAL_AUDIO_CONTROL_KIND"

# SPDX-style identifiers/statuses that unambiguously describe a reusable open
# music test track.  The harness requires the operator to supply one of these
# after checking the original file's license metadata.  The address itself is
# supplied only through the environment at run time and is never persisted.
OPEN_LICENSES = {
    "cc0": "CC0-1.0",
    "cc0-1.0": "CC0-1.0",
    "public-domain": "Public-Domain",
    "cc-by-3.0": "CC-BY-3.0",
    "cc-by-4.0": "CC-BY-4.0",
    "cc-by-sa-3.0": "CC-BY-SA-3.0",
    "cc-by-sa-4.0": "CC-BY-SA-4.0",
}

STATUS_VALUES = frozenset(
    {
        "ok",
        "partial",
        "not_playable",
        "policy_blocked",
        "network_untested",
        "environment_unavailable",
        "invalid_input",
        "unknown",
    }
)
INFRA_STATUSES = frozenset({"environment_unavailable", "invalid_input"})
REQUEST_TYPES = (
    "manifest",
    "variant",
    "segment",
    "key",
    "audio",
    "video",
    "subtitle",
    "preflight",
    "other",
)
RESPONSE_BUCKETS = ("2xx", "3xx", "4xx", "5xx", "other")
SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,96}$")
SAFE_REASON_RE = re.compile(r"^[A-Za-z0-9_:-]{1,96}$")
SAFE_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
QUOTED_STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"')


@dataclass(frozen=True)
class RadioSampleSpec:
    """Stable pre-registration entry; deliberately contains no stream URL."""

    alias: str
    source_item_id: str
    kind: str


# Active pre-registration set.  R1 from the earlier draft was retired after the
# anonymous-entry rule was tightened to reject every non-empty query string
# (its existing server-side address contains a query).  The active cohort is a
# bounded four-sample set covering HLS and progressive audio, all without query
# strings in the checked-in server-side catalog.
RADIO_SAMPLES: tuple[RadioSampleSpec, ...] = (
    RadioSampleSpec("R2", "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7002", "hls"),
    RadioSampleSpec("R3", "f3bc042d-938c-4e63-97c9-9e4ce8ed20b4", "audio"),
    RadioSampleSpec("R4", "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8005", "audio"),
    RadioSampleSpec("R5", "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8007", "audio"),
)

@dataclass(frozen=True)
class ResolvedRadioSample:
    spec: RadioSampleSpec
    _url: str = field(repr=False)

    @property
    def url(self) -> str:
        return self._url


class HarnessError(RuntimeError):
    """Sanitized local harness error; never includes a media address."""


def _scan_balanced(text: str, start: int) -> int:
    if start >= len(text) or text[start] != "{":
        raise HarnessError("radio_source_object_invalid")
    depth = 0
    quote: str | None = None
    escaped = False
    index = start
    while index < len(text):
        char = text[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            index += 1
            continue
        if char in ('"', "'", "`"):
            quote = char
            index += 1
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return index
        index += 1
    raise HarnessError("radio_source_object_unterminated")


def _decode_js_string(literal: str) -> str:
    try:
        value = json.loads(literal)
    except json.JSONDecodeError as error:
        raise HarnessError("radio_source_string_invalid") from error
    if not isinstance(value, str):
        raise HarnessError("radio_source_string_invalid")
    return value


def _string_field(block: str, name: str) -> str:
    match = re.search(rf"\b{re.escape(name)}\s*:\s*({QUOTED_STRING_RE.pattern})", block)
    if not match:
        raise HarnessError("radio_source_field_missing")
    return _decode_js_string(match.group(1))


def qualify_anonymous_https_url(raw_url: Any) -> tuple[str | None, str | None]:
    """Validate an anonymous public HTTPS media entry without network access."""
    if not isinstance(raw_url, str):
        return None, "url_not_string"
    value = raw_url.strip()
    if not value or len(value) > MAX_URL_LENGTH or value != raw_url:
        return None, "url_invalid"
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in value):
        return None, "url_control_character"
    if any(char in value for char in (" ", "\t", "\r", "\n", "\\")):
        return None, "url_control_character"
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError:
        return None, "url_invalid"
    if parts.scheme.lower() != "https":
        return None, "https_required"
    if parts.username is not None or parts.password is not None:
        return None, "url_credentials_forbidden"
    if parts.fragment:
        return None, "url_fragment_forbidden"
    host = (parts.hostname or "").lower().rstrip(".")
    if not host or not host.isascii() or "%" in host:
        return None, "host_invalid"
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".home.arpa")):
        return None, "private_target_forbidden"
    try:
        literal = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        literal = None
    if literal is not None:
        return None, "ip_literal_forbidden"
    if port not in {None, 443}:
        return None, "port_not_allowed"
    # Anonymous direct entries must be bare HTTPS paths.  Reject every query
    # (including benign-looking ones and signed keys); fragments were rejected
    # above.  This matches the strict direct-entry policy: no query at all.
    if parts.query or "?" in value.split("#", 1)[0]:
        return None, "query_not_allowed"
    return value, None


def _extract_builtin_entry(text: str, source_item_id: str) -> str:
    matches = list(re.finditer(rf'\bsourceItemId\s*:\s*"{re.escape(source_item_id)}"', text))
    if len(matches) != 1:
        raise HarnessError("radio_sample_registration_mismatch")
    start = text.rfind("{", 0, matches[0].start())
    if start < 0:
        raise HarnessError("radio_source_object_missing")
    end = _scan_balanced(text, start)
    return text[start : end + 1]


def load_radio_samples(repo_root: Path = REPO_ROOT) -> tuple[ResolvedRadioSample, ...]:
    """Resolve the pre-registered entries in memory from the existing catalog."""
    source_path = repo_root / RADIO_BUILTIN_REL
    try:
        text = source_path.read_text(encoding="utf-8")
    except OSError as error:
        raise HarnessError("radio_source_unreadable") from error

    resolved: list[ResolvedRadioSample] = []
    for spec in RADIO_SAMPLES:
        block = _extract_builtin_entry(text, spec.source_item_id)
        protocol = _string_field(block, "protocol")
        raw_url = _string_field(block, "url")
        expected_kind = "hls" if protocol == "hls" else "audio" if protocol == "progressive" else ""
        if not expected_kind or expected_kind != spec.kind:
            raise HarnessError("radio_sample_kind_mismatch")
        qualified, reason = qualify_anonymous_https_url(raw_url)
        if qualified is None:
            raise HarnessError(f"radio_sample_url_rejected:{spec.alias}:{reason}")
        resolved.append(ResolvedRadioSample(spec=spec, _url=qualified))
    return tuple(resolved)


def public_radio_catalog() -> tuple[dict[str, str], ...]:
    """Return the redacted pre-registration table suitable for logs or reports."""
    return tuple(
        {
            "sample_id": spec.alias,
            "source_item_id": spec.source_item_id,
            "kind": spec.kind,
        }
        for spec in RADIO_SAMPLES
    )


def _safe_number(value: Any) -> int | float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    return None


def _safe_nonnegative_int(value: Any) -> int | None:
    number = _safe_number(value)
    if isinstance(number, int) and number >= 0:
        return number
    if isinstance(number, float) and number.is_integer() and number >= 0:
        return int(number)
    return None


def _safe_bool(value: Any) -> bool:
    return value is True


def _safe_reason(value: Any, fallback: str = "redacted") -> str:
    if isinstance(value, str) and SAFE_REASON_RE.fullmatch(value):
        return value
    return fallback


def _safe_status(value: Any) -> str:
    if isinstance(value, str) and value in STATUS_VALUES:
        return value
    return "unknown"


def _safe_dns_value(value: Any) -> str:
    if isinstance(value, str) and SAFE_REASON_RE.fullmatch(value) and "://" not in value:
        return value
    return "unknown"


def _sanitize_requests(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    result: dict[str, Any] = {}
    for key in ("total", "sent", "blocked", "preflight", "failed", "cors_rejected"):
        number = _safe_nonnegative_int(value.get(key))
        if number is not None:
            result[key] = number
    by_type_raw = value.get("by_type")
    if isinstance(by_type_raw, Mapping):
        by_type: dict[str, int] = {}
        for name in REQUEST_TYPES:
            number = _safe_nonnegative_int(by_type_raw.get(name))
            if number is not None:
                by_type[name] = number
        result["by_type"] = by_type
    responses_raw = value.get("responses")
    if isinstance(responses_raw, Mapping):
        responses: dict[str, int] = {}
        for bucket in RESPONSE_BUCKETS:
            number = _safe_nonnegative_int(responses_raw.get(bucket))
            if number is not None:
                responses[bucket] = number
        result["responses"] = responses
    statuses_raw = value.get("statuses")
    if isinstance(statuses_raw, Mapping):
        statuses: dict[str, int] = {}
        for key, item in statuses_raw.items():
            if isinstance(key, str) and re.fullmatch(r"[1-5][0-9]{2}", key):
                number = _safe_nonnegative_int(item)
                if number is not None:
                    statuses[key] = number
        result["statuses"] = statuses
    return result


def _sanitize_policy(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    result: dict[str, Any] = {}
    if "dns" in value:
        result["dns"] = _safe_dns_value(value.get("dns"))
    if "origin_policy" in value:
        raw = value.get("origin_policy")
        result["origin_policy"] = _safe_reason(raw, "unknown") if raw is not None else None
    for key in (
        "exact_origin",
        "csp_target_only",
        "credentials_forbidden",
    ):
        if key in value:
            result[key] = _safe_bool(value.get(key))
    for key in (
        "redirects_blocked",
        "private_network_blocked",
        "local_proxy_requests",
        "csp_violations",
        "local_assets",
    ):
        number = _safe_nonnegative_int(value.get(key))
        if number is not None:
            result[key] = number
    page_blocks = value.get("page_policy_blocks")
    if isinstance(page_blocks, Mapping):
        safe_blocks: dict[str, int] = {}
        for key, item in page_blocks.items():
            if isinstance(key, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,64}", key):
                number = _safe_nonnegative_int(item)
                if number is not None:
                    safe_blocks[key] = number
        result["page_policy_blocks"] = safe_blocks
    return result


def _sanitize_media(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    result: dict[str, Any] = {}
    ready_state = _safe_nonnegative_int(value.get("ready_state"))
    if ready_state is not None:
        result["ready_state"] = ready_state
    if "media_error_code" in value:
        error_code = _safe_number(value.get("media_error_code"))
        result["media_error_code"] = int(error_code) if isinstance(error_code, (int, float)) and error_code >= 0 else None
    for key in ("play_rejected", "hls_supported", "hls_audio_only", "fatal_error"):
        if key in value:
            result[key] = _safe_bool(value.get(key))
    if "hls_has_video" in value:
        raw = value.get("hls_has_video")
        result["hls_has_video"] = raw if isinstance(raw, bool) else None
    if "hls_fatal" in value:
        raw = value.get("hls_fatal")
        result["hls_fatal"] = _safe_reason(raw, "redacted") if isinstance(raw, str) else None
    count = _safe_nonnegative_int(value.get("hls_error_count"))
    if count is not None:
        result["hls_error_count"] = count
    return result


def sanitize_probe_result(result: Any) -> dict[str, Any]:
    """Whitelist-project ``real_browser.probe`` output to an address-free dict."""
    if not isinstance(result, Mapping):
        return {
            "status": "unknown",
            "reason": "probe_result_not_dict",
            "kind": "unknown",
        }
    raw_reason = result.get("reason")
    sanitized: dict[str, Any] = {
        "status": _safe_status(result.get("status")),
        "reason": _safe_reason(raw_reason, "redacted" if raw_reason is not None else "unknown"),
        "kind": result.get("kind") if result.get("kind") in {"hls", "audio", "video"} else "unknown",
    }
    for key in ("first_signal_kind", "page_origin_type"):
        if key in result:
            raw = result.get(key)
            sanitized[key] = _safe_reason(raw, "unknown") if raw is not None else None
    if "duration_s" in result:
        number = _safe_number(result.get("duration_s"))
        if isinstance(number, (int, float)):
            sanitized["duration_s"] = round(float(number), 3)
    if "elapsed_s" in result:
        number = _safe_number(result.get("elapsed_s"))
        if isinstance(number, (int, float)):
            sanitized["elapsed_s"] = round(float(number), 3)
    for key in (
        "first_frame",
        "first_audio",
        "playing",
        "sustained_progress",
    ):
        if key in result:
            sanitized[key] = _safe_bool(result.get(key))
    for key in ("first_frame_ms", "first_audio_ms", "steady_delta_s", "progress_delta_s", "effective_window_s", "min_effective_window_s", "progress_ratio"):
        if key in result:
            number = _safe_number(result.get(key))
            sanitized[key] = round(float(number), 3) if isinstance(number, (int, float)) else None
    for key in ("progress_increments", "discontinuities"):
        if key in result:
            number = _safe_nonnegative_int(result.get(key))
            sanitized[key] = number if number is not None else None
    for key, helper in (
        ("requests", _sanitize_requests),
        ("policy", _sanitize_policy),
        ("media", _sanitize_media),
    ):
        nested = helper(result.get(key))
        if nested is not None:
            sanitized[key] = nested
    return sanitized


def assess_probe(probe: Mapping[str, Any], kind: str, seconds: float = PROBE_SECONDS) -> dict[str, Any]:
    """Separate startup proxy events, transport, and independently checked progress.

    The upstream ``sustained_progress`` flag is recorded for audit only and is
    deliberately not trusted for acceptance.  A sample passes the progress
    gate only when ``status == "ok"``, at least one request was actually sent,
    steady media progress is >=60% of the requested observation window, the
    effective window is >=60% of that window, and the full observation window
    ran without a fatal error.
    """
    first_audio = probe.get("first_audio") is True
    playing = probe.get("playing") is True
    first_frame = probe.get("first_frame") is True
    signal_kind = probe.get("first_signal_kind") if isinstance(probe.get("first_signal_kind"), str) else None
    if signal_kind == "hls_audio_proxy":
        basis = "hls_audio_proxy_event"
        start_observed = True
    elif first_audio:
        basis = "direct_first_audio"
        start_observed = True
    elif playing:
        basis = "media_playing_event_proxy"
        start_observed = True
    elif first_frame:
        basis = "video_frame_only"
        start_observed = False
    else:
        basis = "none"
        start_observed = False

    requests = probe.get("requests") if isinstance(probe.get("requests"), Mapping) else {}
    transport_sent = _safe_nonnegative_int(requests.get("sent")) if isinstance(requests, Mapping) else None
    transport_ok = transport_sent is not None and transport_sent > 0

    policy = probe.get("policy") if isinstance(probe.get("policy"), Mapping) else {}
    local_proxy_raw = policy.get("local_proxy_requests") if isinstance(policy, Mapping) else None
    local_proxy = _safe_nonnegative_int(local_proxy_raw)
    proxy_status = "unknown"
    if local_proxy is not None:
        proxy_status = "zero_observed" if local_proxy == 0 else "observed"

    media = probe.get("media") if isinstance(probe.get("media"), Mapping) else {}
    fatal_error = bool(media.get("fatal_error")) if isinstance(media, Mapping) else False
    hls_audio_only = bool(media.get("hls_audio_only")) if isinstance(media, Mapping) else False

    elapsed = _safe_number(probe.get("elapsed_s"))
    duration = _safe_number(probe.get("duration_s"))
    effective = _safe_number(probe.get("effective_window_s"))
    steady = _safe_number(probe.get("steady_delta_s"))
    if not isinstance(steady, (int, float)):
        steady = _safe_number(probe.get("progress_delta_s"))
    ratio = _safe_number(probe.get("progress_ratio"))
    increments = _safe_nonnegative_int(probe.get("progress_increments"))
    discontinuities = _safe_nonnegative_int(probe.get("discontinuities"))
    upstream_flag = probe.get("sustained_progress") is True

    required_progress = float(seconds) * SUSTAINED_PROGRESS_RATIO
    required_effective = float(seconds) * SUSTAINED_PROGRESS_RATIO
    window_ok = (
        isinstance(elapsed, (int, float))
        and elapsed >= max(0.0, seconds - 1.0)
        and isinstance(duration, (int, float))
        and abs(float(duration) - float(seconds)) <= 0.05
    )
    if ratio is None and isinstance(effective, (int, float)) and effective > 0 and isinstance(steady, (int, float)):
        ratio = round(float(steady) / float(effective), 3)
    steady_ok = isinstance(steady, (int, float)) and steady >= required_progress
    effective_ok = isinstance(effective, (int, float)) and effective >= required_effective
    status_ok = probe.get("status") == "ok"
    accepted = bool(
        status_ok
        and window_ok
        and transport_ok
        and steady_ok
        and effective_ok
        and not fatal_error
    )

    return {
        "first_audio_proxy_event": {
            "observed": start_observed,
            "basis": basis,
            "first_signal_kind": signal_kind,
            "direct_first_audio": first_audio,
            "first_audio_ms": probe.get("first_audio_ms"),
            "playing_event": playing,
            "first_frame_present": first_frame,
            "hls_audio_only": hls_audio_only,
        },
        "transport": {
            "sent": transport_sent,
            "ok": transport_ok,
            "required": "sent>0",
        },
        "proxy_requests": {
            "local_proxy_requests": local_proxy,
            "status": proxy_status,
        },
        "sustained_progress": {
            "accepted": accepted,
            "upstream_flag": upstream_flag,
            "upstream_flag_trusted": False,
            "status_ok": status_ok,
            "window_ok": window_ok,
            "elapsed_s": elapsed,
            "required_elapsed_s": seconds - 1.0,
            "effective_window_s": effective,
            "required_effective_window_s": required_effective,
            "effective_window_ok": effective_ok,
            "steady_delta_s": steady,
            "progress_delta_s": steady,
            "required_steady_delta_s": required_progress,
            "steady_delta_ok": steady_ok,
            "progress_ratio": ratio,
            "progress_increments": increments,
            "discontinuities": discontinuities,
            "fatal_error": fatal_error,
        },
    }


def _verdict(probe: Mapping[str, Any], assessment: Mapping[str, Any]) -> tuple[str, str | None]:
    status = str(probe.get("status") or "unknown")
    reason = str(probe.get("reason") or "unknown")
    if status in INFRA_STATUSES:
        return status, "dependency"
    if status == "policy_blocked":
        return "policy_blocked", "policy"
    if status == "network_untested":
        return "network_untested", "network"
    proxy_info = assessment.get("proxy_requests") or {}
    if isinstance(proxy_info, Mapping) and (proxy_info.get("local_proxy_requests") or 0) > 0:
        return "local_proxy_event_observed", "proxy"
    transport = assessment.get("transport") or {}
    if status == "ok" and isinstance(transport, Mapping) and transport.get("ok") is not True:
        return "transport_not_sent", "transport"
    sustained = assessment.get("sustained_progress") or {}
    accepted = isinstance(sustained, Mapping) and sustained.get("accepted") is True
    if accepted:
        return "passed", None
    first = assessment.get("first_audio_proxy_event") or {}
    observed = isinstance(first, Mapping) and first.get("observed") is True
    if status == "ok":
        return "criteria_not_met", "sustained_progress"
    if observed:
        return "first_audio_only", "sustained_progress"
    if status == "not_playable":
        return "not_playable", reason if SAFE_REASON_RE.fullmatch(reason) else "startup"
    if status == "partial":
        return "partial", reason if SAFE_REASON_RE.fullmatch(reason) else "startup"
    return "no_first_audio", "startup"


def _outcome_category(probe: Mapping[str, Any], verdict: str, failure_stage: str | None) -> str:
    """Map the shared probe status and strict local verdict to an error category."""
    status = str(probe.get("status") or "unknown")
    reason = str(probe.get("reason") or "unknown")
    if verdict == "passed":
        return "ok"
    if failure_stage == "dependency" or status in INFRA_STATUSES or verdict in {"unavailable", "exception"}:
        return "local_environment_or_dependency"
    if status == "policy_blocked" or verdict == "policy_blocked":
        return "policy_blocked"
    if status == "network_untested" or verdict == "network_untested":
        return "network_unavailable"
    if verdict == "local_proxy_event_observed":
        return "local_proxy_event"
    if verdict == "transport_not_sent":
        return "transport_not_sent"
    if status == "not_playable":
        mapping = {
            "cors_unavailable": "source_cors_unavailable",
            "tls_invalid": "source_tls_invalid",
            "origin_auth_failed": "source_auth_required",
            "http_not_found": "source_not_found",
            "http_rate_limited": "source_rate_limited",
            "origin_unavailable": "source_server_error",
            "http_client_error": "source_client_error",
            "decode_or_unsupported_media": "source_incompatible_or_decode",
            "mse_unavailable": "source_incompatible_or_decode",
            "no_media_requests": "no_media_requests",
            "media_network_error": "media_network_error",
            "timeout_no_playback": "timeout_no_playback",
            "fatal_playback_error": "fatal_playback_error",
        }
        return mapping.get(reason, "not_playable")
    if verdict == "criteria_not_met":
        if reason == "insufficient_observation_window":
            return "insufficient_observation_window"
        return "sustained_progress_criteria_not_met"
    if verdict == "first_audio_only":
        if reason == "insufficient_observation_window":
            return "insufficient_observation_window"
        return "started_without_sustained_progress"
    if verdict in {"no_first_audio", "progress_without_start_event"}:
        return "no_first_audio"
    if verdict == "partial":
        return "partial_playback"
    if verdict == "invalid_input":
        return "input_contract"
    return "unknown"

def _call_probe(
    probe_func: Callable[..., Any] | None,
    raw_url: str,
    kind: str,
    *,
    seconds: float,
) -> dict[str, Any]:
    if probe_func is None:
        sanitized = {
            "status": "environment_unavailable",
            "reason": "real_browser_unavailable",
            "kind": kind,
        }
        assessment = assess_probe(sanitized, kind, seconds)
        return {
            "called": False,
            "seconds": seconds,
            "probe_status": sanitized.get("status"),
            "probe_reason": sanitized.get("reason"),
            "probe": sanitized,
            "assessment": assessment,
            "verdict": "unavailable",
            "failure_stage": "dependency",
            "outcome_category": _outcome_category(sanitized, "unavailable", "dependency"),
        }
    try:
        raw = probe_func(raw_url, kind, seconds=seconds)
    except Exception as error:  # Never surface exception text: it may contain a URL.
        sanitized = {
            "status": "environment_unavailable",
            "reason": "probe_exception",
            "kind": kind,
            "error_type": type(error).__name__,
        }
        assessment = assess_probe(sanitized, kind, seconds)
        return {
            "called": True,
            "seconds": seconds,
            "probe_status": sanitized.get("status"),
            "probe_reason": sanitized.get("reason"),
            "probe": sanitized,
            "assessment": assessment,
            "verdict": "exception",
            "failure_stage": "dependency",
            "outcome_category": _outcome_category(sanitized, "exception", "dependency"),
        }
    sanitized = sanitize_probe_result(raw)
    assessment = assess_probe(sanitized, kind, seconds)
    verdict, stage = _verdict(sanitized, assessment)
    return {
        "called": True,
        "seconds": seconds,
        "probe_status": sanitized.get("status"),
        "probe_reason": sanitized.get("reason"),
        "probe": sanitized,
        "assessment": assessment,
        "verdict": verdict,
        "failure_stage": stage,
        "outcome_category": _outcome_category(sanitized, verdict, stage),
    }


def _load_real_browser_probe() -> tuple[Callable[..., Any] | None, str | None]:
    script_dir = str(Path(__file__).resolve().parent)
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    try:
        module = importlib.import_module("real_browser")
    except ImportError:
        return None, "real_browser_missing"
    probe = getattr(module, "probe", None)
    if not callable(probe):
        return None, "real_browser_probe_missing"
    return probe, None


def _resolve_open_license(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    return OPEN_LICENSES.get(raw.strip().lower())


def _load_control_from_env(env: Mapping[str, str] | None = None) -> dict[str, Any] | None:
    source = os.environ if env is None else env
    raw_url = str(source.get(CONTROL_URL_ENV, "")).strip()
    if not raw_url:
        return None
    raw_license = str(source.get(CONTROL_LICENSE_ENV, "")).strip()
    raw_kind = str(source.get(CONTROL_KIND_ENV, "audio")).strip().lower() or "audio"
    return {
        "url": raw_url,
        "license": _resolve_open_license(raw_license),
        "license_raw": raw_license,
        "kind": raw_kind,
    }


def _run_control(
    control: Mapping[str, Any] | None,
    probe_func: Callable[..., Any] | None,
    *,
    seconds: float,
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "control_id": "open-license-music-control",
        "source_kind": "open-license-control",
        "separate_from_radio_funnel": True,
        "lx_or_musicfree": False,
        "resolver_used": False,
        "requested": control is not None,
        "called": False,
        "seconds": seconds,
        "license": None,
        "kind": "audio",
        "verdict": "not_run",
        "reason": "no_open_licensed_control_configured",
        "probe": None,
        "assessment": None,
        "url_material_saved": False,
    }
    if control is None:
        return result

    license_id = _resolve_open_license(control.get("license"))
    if license_id is None:
        result["verdict"] = "rejected"
        result["reason"] = "control_license_not_allowed"
        return result
    result["license"] = license_id

    kind = control.get("kind")
    if kind not in {"hls", "audio"}:
        result["verdict"] = "rejected"
        result["reason"] = "control_kind_not_allowed"
        return result
    result["kind"] = kind

    qualified, reason = qualify_anonymous_https_url(control.get("url"))
    if qualified is None:
        result["verdict"] = "rejected"
        result["reason"] = f"control_url_rejected:{reason}"
        return result

    call = _call_probe(probe_func, qualified, kind, seconds=seconds)
    result.update(call)
    if call.get("verdict") != "passed":
        nested_reason = call.get("probe", {}).get("reason")
        result["reason"] = _safe_reason(nested_reason, "control_probe_failed")
    else:
        result["reason"] = None
    return result


def _iter_strings(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, Mapping):
        strings: list[str] = []
        for key, item in value.items():
            strings.append(str(key))
            strings.extend(_iter_strings(item))
        return strings
    if isinstance(value, list):
        strings = []
        for item in value:
            strings.extend(_iter_strings(item))
        return strings
    return []


def _assert_report_redacted(report: Mapping[str, Any], forbidden_hosts: set[str]) -> None:
    for text in _iter_strings(report):
        if "://" in text:
            raise HarnessError("sanitized_report_address_leak")
        lowered = text.lower()
        for host in forbidden_hosts:
            if host and host in lowered:
                raise HarnessError("sanitized_report_host_leak")
        if re.search(r"\b(?:[a-z0-9-]+\.)+(?:com|cn|net|org|fr|tv|cn)\b", lowered):
            raise HarnessError("sanitized_report_host_leak")


def _known_hosts(
    resolved: tuple[ResolvedRadioSample, ...],
    control_url: str | None,
) -> set[str]:
    hosts: set[str] = set()
    for item in resolved:
        host = urlsplit(item.url).hostname
        if host:
            hosts.add(host.lower())
    if isinstance(control_url, str) and control_url:
        try:
            host = urlsplit(control_url).hostname
        except ValueError:
            host = None
        if host:
            hosts.add(host.lower())
    return hosts


def run_live(
    repo_root: Path = REPO_ROOT,
    *,
    seconds: float = PROBE_SECONDS,
    probe_func: Callable[..., Any] | None = None,
    control: Mapping[str, Any] | None = None,
    load_control_env: bool = True,
) -> dict[str, Any]:
    """Execute the isolated 30-second real-browser validation and report only redacted facts."""
    if seconds != PROBE_SECONDS:
        raise HarnessError("only_30_second_window_allowed")
    resolved = load_radio_samples(repo_root)
    probe = probe_func
    limitation: str | None = None
    if probe is None:
        probe, limitation = _load_real_browser_probe()

    if control is None and load_control_env:
        control = _load_control_from_env()

    radio_results: list[dict[str, Any]] = []
    for item in resolved:
        call = _call_probe(probe, item.url, item.spec.kind, seconds=seconds)
        radio_results.append(
            {
                "sample_id": item.spec.alias,
                "source_item_id": item.spec.source_item_id,
                "origin": "builtin_public_radio",
                "kind": item.spec.kind,
                "url_material_saved": False,
                **call,
            }
        )

    control_result = _run_control(control, probe, seconds=seconds)
    verdict_counts = Counter(str(item.get("verdict") or "unknown") for item in radio_results)
    category_counts = Counter(str(item.get("outcome_category") or "unknown") for item in radio_results)
    radio_summary = {
        "preregistered": len(resolved),
        "executed": sum(1 for item in radio_results if item.get("called")),
        "by_verdict": dict(sorted(verdict_counts.items())),
        "by_outcome_category": dict(sorted(category_counts.items())),
    }

    gaps: list[str] = []
    if limitation:
        gaps.append(limitation)
    if any(
        item.get("probe", {}).get("status") == "invalid_input"
        and item.get("probe", {}).get("reason") == "invalid_duration"
        for item in radio_results
    ):
        gaps.append("real_browser_rejected_30_second_window")
    if control is None:
        gaps.append("open_license_control_not_configured")
    elif control_result.get("verdict") == "not_run":
        gaps.append("open_license_control_not_run")
    elif control_result.get("verdict") != "passed":
        gaps.append("open_license_control_not_passed")
    if any(item.get("verdict") == "network_untested" for item in radio_results):
        gaps.append("network_limited")

    report: dict[str, Any] = {
        "schema": SCHEMA,
        "mode": "live",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "window_seconds": seconds,
        "preregistered_samples": public_radio_catalog(),
        "radio_summary": radio_summary,
        "radio_samples": radio_results,
        "open_license_control": control_result,
        "resolver_isolation": {
            "lx_called": False,
            "musicfree_called": False,
            "audio_info_called": False,
            "production_endpoints_called": False,
            "reason": "existing_resolver_paths_cannot_prove_zero_cloud_media_probing",
        },
        "limits": {
            "local_isolated_only": True,
            "production_requests": 0,
            "resolver_requests": 0,
            "real_browser_limitation": limitation,
            "media_transport": "isolated_real_chrome_direct_anonymous_https",
            "raw_addresses_persisted": False,
            "raw_third_party_content_persisted": False,
        },
        "persisted": {
            "urls": False,
            "hostnames": False,
            "titles": False,
            "bodies": False,
            "har": False,
            "media_bytes": False,
        },
        "gaps": gaps,
    }
    _assert_report_redacted(report, _known_hosts(resolved, control.get("url") if control else None))
    return report


def _sanitized_cli_error(code: str) -> dict[str, Any]:
    return {"schema": SCHEMA, "error": _safe_reason(code, "error")}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV isolated real radio/music browser validation")
    parser.add_argument("--live", action="store_true", help="run the 30-second isolated real-Chrome validation")
    parser.add_argument("--seconds", type=int, default=PROBE_SECONDS, help="fixed at 30 seconds for this pilot")
    args = parser.parse_args(argv)
    if not args.live:
        print(json.dumps(_sanitized_cli_error("live_required"), ensure_ascii=False))
        return 2
    if args.seconds != PROBE_SECONDS:
        print(json.dumps(_sanitized_cli_error("only_30_second_window_allowed"), ensure_ascii=False))
        return 2
    try:
        report = run_live(REPO_ROOT, seconds=PROBE_SECONDS)
    except HarnessError as error:
        print(json.dumps(_sanitized_cli_error(str(error)), ensure_ascii=False))
        return 2
    except Exception as error:  # Do not expose exception text that might carry a target address.
        print(json.dumps({"schema": SCHEMA, "error": "unexpected_error", "error_type": type(error).__name__}, ensure_ascii=False))
        return 2
    print(json.dumps(report, ensure_ascii=False, indent=2))
    limitation = report["limits"].get("real_browser_limitation")
    infrastructure_failed = bool(limitation) or any(
        item.get("verdict") in {"invalid_input", "unavailable", "exception"}
        for item in report["radio_samples"]
    )
    control = report["open_license_control"]
    control_invalid = (
        control.get("verdict") in {"invalid_input", "unavailable", "exception"}
        or (control.get("requested") is True and control.get("called") is False)
    )
    return 2 if infrastructure_failed or control_invalid else 0


if __name__ == "__main__":
    raise SystemExit(main())
