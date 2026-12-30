#!/usr/bin/env python3
"""Fail-closed metadata diagnosis for the four first-round transport failures.

This local-only tool reuses ``real_vod.py`` and targets only the built-in VOD
sources that failed at the transport layer in the first REAL_VOD run:
``iq``, ``md``, ``hn`` and ``ik``.  Sources that returned HTTP 403 in the first
run (``bd`` and ``lz``) are never selected or retried.

The default mode is an offline dry run.  ``--run-live`` performs at most one
anonymous HTTPS metadata GET per target, sequentially, with environment proxies
disabled, redirects rejected, normal TLS certificate verification enabled, and
no media or browser probe path.  Output is sanitized: URLs, hostnames, headers,
response bodies, media bytes and HAR content are never persisted.
"""

from __future__ import annotations

import argparse
import errno as errno_module
import json
import re
import socket
import ssl
import sys
import time
import urllib.error
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

sys.dont_write_bytecode = True

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import real_vod as rv  # noqa: E402

SCHEMA = "mytv.vod-diagnosis.v1"

# Fixed from REAL_VOD.md: these were the four transport-layer failures.
TARGET_SOURCES: tuple[str, ...] = ("iq", "md", "hn", "ik")
# Fixed from REAL_VOD.md: first-round HTTP 403 responses must not be retried.
FIRST_ROUND_HTTP_403_SOURCES: tuple[str, ...] = ("bd", "lz")

DEFAULT_SOURCE_DELAY_SECONDS = 1.2
MIN_SOURCE_DELAY_SECONDS = 0.5
MAX_SOURCE_DELAY_SECONDS = 30.0
DEFAULT_TIMEOUT_SECONDS = rv.DEFAULT_TIMEOUT_SECONDS
MAX_TIMEOUT_SECONDS = 30.0
MAX_METADATA_BYTES = rv.MAX_METADATA_BYTES

_SAFE_TOKEN_RE = re.compile(r"^[a-z0-9_]{1,64}$")
_SAFE_TYPE_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_HTTP_STATUS_RE = re.compile(r"^http_([1-5][0-9]{2})$")

_CATEGORIES = ("dns", "tcp", "tls", "http", "json", "ok", "runtime", "unknown")
_STAGES = {"dns", "tcp", "tls", "http", "json", "payload", "runtime", "unknown"}

_DNS_ERRNO_CODES: dict[int, str] = {}
for _name, _code in (
    ("EAI_NONAME", "dns_name_not_found"),
    ("EAI_NODATA", "dns_name_not_found"),
    ("EAI_AGAIN", "dns_temporary_failure"),
    ("EAI_FAIL", "dns_resolver_failure"),
    ("EAI_FAMILY", "dns_family_unsupported"),
    ("EAI_SERVICE", "dns_service_unsupported"),
):
    _value = getattr(socket, _name, None)
    if isinstance(_value, int):
        _DNS_ERRNO_CODES[_value] = _code

_TCP_ERRNO_CODES: dict[int, str] = {}
for _name, _code in (
    ("ECONNREFUSED", "tcp_connection_refused"),
    ("ECONNRESET", "tcp_connection_reset"),
    ("ETIMEDOUT", "tcp_timeout"),
    ("ENETUNREACH", "tcp_network_unreachable"),
    ("EHOSTUNREACH", "tcp_host_unreachable"),
    ("EPIPE", "tcp_connection_reset"),
):
    _value = getattr(errno_module, _name, None)
    if isinstance(_value, int):
        _TCP_ERRNO_CODES[_value] = _code


def _safe_token(value: Any, fallback: str) -> str:
    text = str(value).strip().lower() if value is not None else ""
    return text if _SAFE_TOKEN_RE.fullmatch(text) else fallback


def _safe_type_name(error: BaseException) -> str:
    name = type(error).__name__
    return name if _SAFE_TYPE_RE.fullmatch(name) else "Exception"


def _iter_exception_chain(error: BaseException) -> list[BaseException]:
    chain: list[BaseException] = []
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        chain.append(current)
        reason = getattr(current, "reason", None)
        if isinstance(reason, BaseException):
            current = reason
            continue
        cause = getattr(current, "__cause__", None)
        if isinstance(cause, BaseException):
            current = cause
            continue
        context = getattr(current, "__context__", None)
        if isinstance(context, BaseException) and not getattr(current, "__suppress_context__", False):
            current = context
            continue
        break
    return chain


def _underlying_exception(chain: list[BaseException]) -> BaseException | None:
    for item in chain:
        if isinstance(item, rv.MetadataRejected):
            continue
        if isinstance(item, urllib.error.URLError) and not isinstance(item, urllib.error.HTTPError):
            continue
        return item
    return chain[-1] if chain else None


def _extract_os_errno(chain: list[BaseException]) -> int | None:
    for item in chain:
        if not isinstance(item, OSError):
            continue
        value = getattr(item, "errno", None)
        if isinstance(value, int) and not isinstance(value, bool) and -4096 <= value <= 4096:
            return value
    return None


def _classify_tcp(raw_code: str, os_errno: int | None) -> str:
    if os_errno in _TCP_ERRNO_CODES:
        return _TCP_ERRNO_CODES[os_errno]
    if raw_code == "connection_refused":
        return "tcp_connection_refused"
    if raw_code == "connection_reset":
        return "tcp_connection_reset"
    if raw_code == "timeout":
        return "tcp_timeout"
    return "tcp_error"


def _classify_dns(os_errno: int | None) -> str:
    if os_errno in _DNS_ERRNO_CODES:
        return _DNS_ERRNO_CODES[os_errno]
    return "dns_resolution_failed"


def classify_failure(error: rv.MetadataRejected, *, elapsed_ms: int) -> dict[str, Any]:
    """Map a bounded real_vod failure to a sanitized DNS/TCP/TLS/HTTP/JSON record."""
    reported_code = _safe_token(getattr(error, "code", None), "unclassified_failure")
    reported_stage = _safe_token(getattr(error, "stage", None), "unknown")
    chain = _iter_exception_chain(error)
    underlying = _underlying_exception(chain)
    os_errno = _extract_os_errno(chain)
    exception_type = _safe_type_name(underlying or error)
    http_status: int | None = None

    status_match = _HTTP_STATUS_RE.fullmatch(reported_code)
    if status_match:
        category = "http"
        stage = "http"
        code = reported_code
        http_status = int(status_match.group(1))
    elif reported_code == "redirect_rejected":
        category = "http"
        stage = "http"
        code = "redirect_rejected"
        for item in chain:
            if isinstance(item, urllib.error.HTTPError) and 300 <= int(item.code) < 400:
                http_status = int(item.code)
                break
    elif reported_code in {"tls_verification_failed", "tls_context_insecure"}:
        category = "tls"
        stage = "tls"
        code = "tls_certificate_verification_failed"
    elif reported_code in {"tls_error", "ssl_error"}:
        category = "tls"
        stage = "tls"
        code = "tls_handshake_or_protocol_failed"
    elif reported_code == "dns_error" or isinstance(underlying, socket.gaierror):
        category = "dns"
        stage = "dns"
        code = _classify_dns(os_errno)
    elif reported_code in {
        "connection_refused",
        "connection_reset",
        "timeout",
        "network_error",
    } or isinstance(
        underlying,
        (
            ConnectionRefusedError,
            ConnectionResetError,
            TimeoutError,
            socket.timeout,
        ),
    ):
        category = "tcp"
        stage = "tcp"
        code = _classify_tcp(reported_code, os_errno)
    elif reported_code in {
        "content_type_not_json",
        "invalid_content_length",
        "response_too_large",
        "response_not_bytes",
        "media_playlist_rejected",
        "json_not_utf8",
        "json_invalid",
        "payload_shape_invalid",
    } or reported_stage in {"json", "payload"}:
        category = "json"
        stage = reported_stage if reported_stage in {"json", "payload"} else "json"
        code = reported_code
    elif reported_code in {"response_headers_missing", "http_error"}:
        category = "http"
        stage = "http"
        code = reported_code
    else:
        category = "unknown"
        stage = reported_stage if reported_stage in _STAGES else "unknown"
        code = reported_code

    evidence: dict[str, Any] = {
        "attempts": 1,
        "elapsed_ms": max(0, int(elapsed_ms)),
        "category": category,
        "stage": stage,
        "code": code,
        "reported_code": reported_code,
        "http_status": http_status,
        "os_errno": os_errno,
        "exception_type": exception_type,
    }
    return evidence


def _unexpected_failure(error: BaseException, *, elapsed_ms: int) -> dict[str, Any]:
    chain = _iter_exception_chain(error)
    underlying = _underlying_exception(chain)
    evidence: dict[str, Any] = {
        "attempts": 1,
        "elapsed_ms": max(0, int(elapsed_ms)),
        "category": "runtime",
        "stage": "runtime",
        "code": "unexpected_exception",
        "reported_code": "unexpected_exception",
        "http_status": None,
        "os_errno": _extract_os_errno(chain),
        "exception_type": _safe_type_name(underlying or error),
    }
    return evidence


def _funnel_snapshot(funnel: Mapping[str, Any]) -> dict[str, Any]:
    snapshot: dict[str, Any] = {}
    for key, value in funnel.items():
        if isinstance(value, Counter):
            snapshot[key] = dict(sorted(value.items()))
        elif isinstance(value, (int, bool, str)):
            snapshot[key] = value
    return snapshot


def validate_targets(model: rv.CatalogModel) -> None:
    if tuple(TARGET_SOURCES) != tuple(source for source in model.sources if source in TARGET_SOURCES):
        raise rv.CatalogModelError("diagnosis_targets_out_of_catalog_order")
    if any(source not in model.sources for source in TARGET_SOURCES):
        raise rv.CatalogModelError("diagnosis_target_missing")
    if set(TARGET_SOURCES) & set(FIRST_ROUND_HTTP_403_SOURCES):
        raise rv.CatalogModelError("diagnosis_target_overlaps_first_round_403")
    if any(source not in model.sources for source in FIRST_ROUND_HTTP_403_SOURCES):
        raise rv.CatalogModelError("first_round_403_source_missing")


def worker_local_comparison() -> dict[str, Any]:
    """Static, read-only comparison; it performs no remote or cloud inspection."""
    return {
        "basis": "read_only_source_comparison_not_runtime_measurement",
        "worker_source": "src/worker/routes/vod.ts",
        "local_source": "scripts/direct-pilot/real_vod.py",
        "same": {
            "builtin_https_base": True,
            "metadata_query": "ac=detail&pg=1",
            "http_method": "GET",
            "redirects_followed": False,
            "response_limit_bytes": rv.MAX_METADATA_BYTES,
            "requires_list_array": True,
        },
        "different": {
            "egress_network_stack": "local_host_vs_cloudflare_worker_untested_equivalence",
            "explicit_accept_header": "local_application_json_vs_worker_source_omits_header",
            "content_type_gate": "local_requires_json_mime_vs_worker_parses_without_mime_gate",
            "proxy_control": "local_disables_env_proxies_vs_worker_runtime_managed",
            "tls_control": "local_system_trust_verification_vs_worker_runtime_managed",
            "timeout_ms": {
                "worker_search": 4200,
                "worker_detail": 6500,
                "local_default": int(DEFAULT_TIMEOUT_SECONDS * 1000),
            },
            "runtime_default_headers": "not_captured_or_assumed",
        },
        "user_agent_spoofed": False,
        "wire_headers_persisted": False,
        "local_equals_cloudflare": False,
        "remote_mytv_or_cloud_config_accessed": False,
    }


def _base_scope(source_count: int) -> dict[str, Any]:
    return {
        "local_isolated_only": True,
        "builtin_source_count": source_count,
        "target_sources": list(TARGET_SOURCES),
        "first_round_http_403_not_retried": list(FIRST_ROUND_HTTP_403_SOURCES),
        "target_selection_closed": True,
        "max_requests_per_target": 1,
        "retries": 0,
        "media_allowed": False,
        "browser_probe_allowed": False,
    }


def _base_policy() -> dict[str, Any]:
    return {
        "metadata_https_only": True,
        "metadata_anonymous": True,
        "metadata_proxy": "disabled",
        "metadata_redirects": "rejected",
        "metadata_tls_verification": "system_default_required",
        "metadata_user_agent_spoofing": False,
        "metadata_json_only": True,
        "metadata_max_bytes": MAX_METADATA_BYTES,
        "first_round_403_retries_allowed": False,
        "media_requests_allowed": False,
        "browser_probes_allowed": False,
        "automatic_media_call_on_candidate": False,
        "remote_mytv_access": False,
        "cloud_config_access": False,
    }


def _base_limits() -> dict[str, Any]:
    return {
        "local_isolated_only": True,
        "production_requests": 0,
        "remote_mytv_requests": 0,
        "cloud_config_reads": 0,
        "media_requests": 0,
        "browser_probe_calls": 0,
        "local_network_result_equals_cloudflare": False,
        "failed_source_means_no_content": False,
        "candidate_keywords_are_authorization": False,
    }


def _base_persisted() -> dict[str, bool]:
    return {
        "urls": False,
        "hostnames": False,
        "request_headers": False,
        "response_headers": False,
        "metadata_bodies": False,
        "titles": False,
        "media_bytes": False,
        "har": False,
        "credentials": False,
    }


def build_dry_run(repo_root: Path) -> dict[str, Any]:
    model = rv.load_catalog_model(repo_root)
    validate_targets(model)
    results: dict[str, Any] = {}
    for source in TARGET_SOURCES:
        results[source] = {
            "selected": True,
            "requested": 0,
            "outcome": "not_requested",
            "category": None,
            "code": None,
            "stage": None,
            "evidence": None,
            "funnel": None,
            "media_requests": 0,
            "browser_probe_calls": 0,
        }
    return {
        "schema": SCHEMA,
        "mode": "dry-run",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "network_requests": 0,
        "metadata_requests_planned": len(TARGET_SOURCES),
        "scope": _base_scope(len(model.sources)),
        "policy": _base_policy(),
        "worker_vs_local": worker_local_comparison(),
        "results": results,
        "totals": {
            "requests_sent": 0,
            "sources_queried": 0,
            "sources_with_metadata_payload": 0,
            "media_requests": 0,
            "browser_probe_calls": 0,
        },
        "limits": _base_limits(),
        "persisted": _base_persisted(),
    }


def _aggregate_results(results: Mapping[str, Mapping[str, Any]]) -> dict[str, Any]:
    category_counts: Counter[str] = Counter()
    code_counts: Counter[str] = Counter()
    payload_count = 0
    observed_rows = 0
    observed_initial_screen = 0
    observed_candidates = 0
    observed_auth_pending = 0
    requested = 0

    for result in results.values():
        requested += int(result.get("requested", 0))
        category = result.get("category")
        code = result.get("code")
        if isinstance(category, str):
            category_counts[category] += 1
        if isinstance(code, str):
            code_counts[code] += 1
        funnel = result.get("funnel")
        if isinstance(funnel, Mapping):
            payload_count += 1
            observed_rows += int(funnel.get("rows_received", 0))
            observed_initial_screen += int(funnel.get("rows_initial_screen", 0))
            observed_candidates += int(funnel.get("initial_screen_candidates", 0))
            observed_auth_pending += int(funnel.get("rows_authorization_pending", 0))

    observed_summary: dict[str, Any] = {
        "sources_with_payload": payload_count,
    }
    if payload_count:
        observed_summary.update(
            {
                "rows_received": observed_rows,
                "rows_initial_screen": observed_initial_screen,
                "initial_screen_candidates": observed_candidates,
                "rows_authorization_pending": observed_auth_pending,
            }
        )
    else:
        observed_summary.update(
            {
                "rows_received": None,
                "rows_initial_screen": None,
                "initial_screen_candidates": None,
                "rows_authorization_pending": None,
            }
        )

    return {
        "requests_sent": requested,
        "sources_queried": requested,
        "by_category": {key: category_counts.get(key, 0) for key in _CATEGORIES},
        "by_code": dict(sorted(code_counts.items())),
        "metadata_payloads": observed_summary,
        "sources_without_observed_metadata": len(TARGET_SOURCES) - payload_count,
        "media_requests": 0,
        "browser_probe_calls": 0,
        "retries": 0,
    }


def run_live(
    repo_root: Path,
    *,
    fetcher: Callable[[rv.ProviderSpec], dict[str, Any]] | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = MAX_METADATA_BYTES,
    source_delay: float = DEFAULT_SOURCE_DELAY_SECONDS,
    sleep_func: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Query the fixed four targets once each and never touch media."""
    model = rv.load_catalog_model(repo_root)
    validate_targets(model)

    active_fetcher = fetcher or (
        lambda provider: rv.fetch_metadata_json(
            provider.base,
            timeout=timeout,
            max_bytes=max_bytes,
        )
    )

    results: dict[str, Any] = {}
    for index, source in enumerate(TARGET_SOURCES):
        if index > 0 and source_delay > 0:
            sleep_func(source_delay)
        provider = model.providers[source]
        started = time.monotonic()
        try:
            payload = active_fetcher(provider)
        except rv.MetadataRejected as error:
            elapsed_ms = round((time.monotonic() - started) * 1000)
            evidence = classify_failure(error, elapsed_ms=elapsed_ms)
            results[source] = {
                "selected": True,
                "requested": 1,
                "outcome": evidence["code"],
                "category": evidence["category"],
                "code": evidence["code"],
                "stage": evidence["stage"],
                "evidence": evidence,
                "funnel": None,
                "media_requests": 0,
                "browser_probe_calls": 0,
            }
            continue
        except Exception as error:
            elapsed_ms = round((time.monotonic() - started) * 1000)
            evidence = _unexpected_failure(error, elapsed_ms=elapsed_ms)
            results[source] = {
                "selected": True,
                "requested": 1,
                "outcome": "unexpected_exception",
                "category": "runtime",
                "code": "unexpected_exception",
                "stage": "runtime",
                "evidence": evidence,
                "funnel": None,
                "media_requests": 0,
                "browser_probe_calls": 0,
            }
            continue

        elapsed_ms = round((time.monotonic() - started) * 1000)
        funnel = rv._empty_funnel()
        funnel["requested"] = 1
        funnel["http_ok"] = 1
        funnel["json_ok"] = 1
        funnel["payload_ok"] = 1
        # Independent authorization evidence is deliberately absent.  The
        # helper parses only in-memory metadata and filters local URL syntax;
        # it does not fetch media.  Its returned URL list is discarded.
        rv._evaluate_source(model, source, payload, funnel, None)
        has_candidate_observation = (
            int(funnel.get("rows_initial_screen", 0)) > 0
            or int(funnel.get("initial_screen_candidates", 0)) > 0
        )
        outcome = "candidates_observed_no_media" if has_candidate_observation else "metadata_ok_no_candidate"
        funnel["outcome"] = outcome
        funnel["selected_for_probe"] = 0
        evidence = {
            "attempts": 1,
            "elapsed_ms": max(0, int(elapsed_ms)),
            "category": "ok",
            "stage": "payload",
            "code": "metadata_ok",
            "reported_code": "metadata_ok",
            "http_status": 200,
            "os_errno": None,
            "exception_type": None,
        }
        results[source] = {
            "selected": True,
            "requested": 1,
            "outcome": outcome,
            "category": "ok",
            "code": "metadata_ok",
            "stage": "payload",
            "evidence": evidence,
            "funnel": _funnel_snapshot(funnel),
            "media_requests": 0,
            "browser_probe_calls": 0,
        }

    totals = _aggregate_results(results)
    return {
        "schema": SCHEMA,
        "mode": "live",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "network_requests": totals["requests_sent"],
        "metadata_requests_planned": len(TARGET_SOURCES),
        "scope": _base_scope(len(model.sources)),
        "policy": _base_policy(),
        "worker_vs_local": worker_local_comparison(),
        "results": results,
        "totals": totals,
        "limits": _base_limits(),
        "persisted": _base_persisted(),
    }


def _sanitized_cli_error(reason: str) -> dict[str, Any]:
    return {
        "schema": SCHEMA,
        "ok": False,
        "reason": _safe_token(reason, "invalid_cli_request"),
        "addresses_saved": False,
        "network_requests": 0,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="MyTV 0.17.1 isolated VOD metadata diagnosis (fixed four targets only)"
    )
    parser.add_argument(
        "--run-live",
        action="store_true",
        help="make at most one anonymous HTTPS metadata request for each fixed target",
    )
    parser.add_argument(
        "--source-delay",
        type=float,
        default=DEFAULT_SOURCE_DELAY_SECONDS,
        help="seconds between fixed target requests (default: 1.2)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help="socket timeout in seconds (default: 8)",
    )
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=MAX_METADATA_BYTES,
        help="metadata response byte limit (default: 3145728)",
    )
    args = parser.parse_args(argv)

    if not (MIN_SOURCE_DELAY_SECONDS <= args.source_delay <= MAX_SOURCE_DELAY_SECONDS):
        print(json.dumps(_sanitized_cli_error("source_delay_out_of_bounds"), ensure_ascii=False))
        return 2
    if not (0 < args.timeout <= MAX_TIMEOUT_SECONDS):
        print(json.dumps(_sanitized_cli_error("timeout_out_of_bounds"), ensure_ascii=False))
        return 2
    if not (0 < args.max_bytes <= MAX_METADATA_BYTES):
        print(json.dumps(_sanitized_cli_error("max_bytes_out_of_bounds"), ensure_ascii=False))
        return 2

    repo_root = Path(__file__).resolve().parents[2]
    try:
        if args.run_live:
            report = run_live(
                repo_root,
                timeout=args.timeout,
                max_bytes=args.max_bytes,
                source_delay=args.source_delay,
            )
        else:
            report = build_dry_run(repo_root)
    except rv.CatalogModelError as error:
        print(json.dumps(_sanitized_cli_error(str(error)), ensure_ascii=False))
        return 2

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
