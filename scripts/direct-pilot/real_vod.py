#!/usr/bin/env python3
"""Bounded public-MacCMS metadata and direct-HLS validation for MyTV 0.17.1.

This is an isolated local pilot. It reads the six built-in providers from the
repository at runtime, makes at most one anonymous HTTPS metadata request per
provider (no redirects, JSON only, bounded size), applies only a coarse
initial screen to public metadata, and requires independent explicit
authorization evidence before handing at most three HLS URLs to the
same-directory ``real_browser.probe(url, "hls", seconds=8)`` implementation.

URLs, hostnames, upstream bodies, titles and probe payloads are never written to
disk or included in the sanitized report.
"""

from __future__ import annotations

import argparse
import importlib
import ipaddress
import json
import math
import re
import socket
import ssl
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping
from urllib.parse import urlsplit, urlunsplit

sys.dont_write_bytecode = True

SCHEMA = "mytv.real-vod.v1"
MAX_METADATA_BYTES = 3 * 1024 * 1024
MAX_ROWS = 40
MAX_EPISODES_PER_GROUP = 1000
MAX_PROBES = 3
PROBE_SECONDS = 8
DEFAULT_TIMEOUT_SECONDS = 8.0
DEFAULT_SOURCE_DELAY_SECONDS = 1.0
MAX_URL_LENGTH = 4096
SUSTAINED_FULL_DURATION_RATIO = 0.60

# Mirrors the restricted-content list in src/worker/lib/vod-categories.ts.
_HARD_RESTRICTED_RE = re.compile(
    r"伦理|理论|成人|情色|色情|写真|福利|三级|里番|擦边|两性|受限|限制级|禁片|午夜|18禁|"
    r"(?:^|[^a-z0-9])r18(?:$|[^a-z0-9])|(?:^|[^a-z0-9])av(?:$|[^a-z0-9])|"
    r"private|secret|adult|restricted|privacy|私密|隐私",
    re.IGNORECASE,
)

# Coarse metadata-only initial screen. Matching keywords never establish
# authorization, ownership, copyright status or permission to request media.
_INITIAL_SCREEN_RE = re.compile(
    r"(?:预告|片花|花絮|资讯|新闻|公告|公开课|发布会|开放电影|公有领域|开放版权|开放授权|开源电影)"
    r"|\b(?:trailer|teaser|news|public\s+service|press\s+release|public\s+domain|"
    r"creative\s+commons|cc0|cc[-_ ]?by|open\s+(?:movie|film))\b",
    re.IGNORECASE,
)

_PROVIDER_RE = re.compile(
    r'(?P<key>[a-z]{2})\s*:\s*\{\s*base\s*:\s*"(?P<base>https://[^"]+)"\s*,\s*'
    r'label\s*:\s*"(?P<label>[^"]+)"\s*,\s*media\s*:\s*"(?P<media>[^"]*)"',
    re.DOTALL,
)
_SOURCES_RE = re.compile(
    r"export\s+const\s+sources\s*:\s*Source\[\]\s*=\s*\[(?P<body>[^\]]*)\]",
    re.DOTALL,
)
_MEDIA_MATCH_RE = re.compile(
    r"function\s+mediaMatch\s*\([^)]*\)\s*\{(?P<body>.*?)\n\}",
    re.DOTALL,
)
_MATCH_PART_RE = re.compile(
    r'/(?P<pat>(?:\\.|[^/\\])+)/(?P<flags>[a-z]*)\.test\s*\(\s*hostname\s*\)'
    r'|hostname\s*===\s*"(?P<dq>[^"]+)"'
    r"|hostname\s*===\s*'(?P<sq>[^']+)'"
)
_EXCLUDED_RE = re.compile(
    r"const\s+EXCLUDED_COMPACT_PATTERN\s*=\s*/(?P<pat>(?:\\.|[^/\\])+)/(?P<flags>[a-z]*)",
    re.DOTALL,
)

_AUTH_EVIDENCE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,96}$")

_PROBE_STATUSES = frozenset(
    {
        "ok",
        "partial",
        "policy_blocked",
        "not_playable",
        "network_untested",
        "environment_unavailable",
        "invalid_input",
    }
)
_PROBE_REASONS = frozenset(
    {
        "playback_sustained",
        "no_sustained_progress",
        "insufficient_observation_window",
        "playing_without_first_frame",
        "no_media_requests",
        "timeout_no_playback",
        "timeout_no_response",
        "request_failed",
        "no_http_response",
        "media_network_error",
        "decode_or_unsupported_media",
        "fatal_playback_error",
        "mse_unavailable",
        "http_client_error",
        "origin_unavailable",
        "http_rate_limited",
        "http_not_found",
        "origin_auth_failed",
        "tls_invalid",
        "cors_unavailable",
        "csp_origin_blocked",
        "unapproved_origin",
        "redirect_blocked",
        "credentials_forbidden",
        "private_network_target",
        "local_proxy_blocked",
        "protocol_blocked",
        "method_blocked",
        "invalid_duration",
        "invalid_kind",
        "invalid_url",
        "https_required",
        "url_credentials_forbidden",
        "signed_url_forbidden",
        "dns_virtual_ip",
        "dns_private_ip_blocked",
        "dns_non_global_ip",
        "dns_timeout",
        "dns_unavailable",
        "probe_incomplete",
        "hlsjs_missing",
        "playwright_missing",
        "local_harness_bind_failed",
        "chrome_unavailable",
    }
)
_PROBE_KINDS = frozenset({"hls", "audio", "video", "unknown"})
_PAGE_ORIGIN_TYPES = frozenset({"none", "loopback_ephemeral_http"})
_FIRST_SIGNAL_KINDS = frozenset({"video_frame", "audio_progress", "hls_audio_proxy"})
_POLICY_DNS_VALUES = frozenset(
    {
        "not_checked",
        "public",
        "virtual",
        "private",
        "non_global",
        "unavailable",
        "virtual_ip",
        "private_ip",
    }
)
_ORIGIN_POLICIES = frozenset({"exact_target_https"})
_REQUEST_TYPES = (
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
_RESPONSE_BUCKETS = ("2xx", "3xx", "4xx", "5xx", "other")
_PAGE_POLICY_KEYS = ("redirect_blocked", "loader_invalid_url", "loader_origin_blocked")
_REQUEST_COUNTER_KEYS = (
    "total",
    "sent",
    "blocked",
    "preflight",
    "failed",
    "cors_rejected",
)
_POLICY_COUNTER_KEYS = (
    "redirects_blocked",
    "private_network_blocked",
    "local_proxy_requests",
    "csp_violations",
    "local_assets",
)


class CatalogModelError(RuntimeError):
    """The repository catalog model could not be loaded safely."""


class MetadataRejected(Exception):
    """A metadata request failed a bounded, fail-closed check."""

    def __init__(self, code: str, stage: str = "transport") -> None:
        super().__init__(code)
        self.code = code
        self.stage = stage


@dataclass(frozen=True)
class ProviderSpec:
    key: str
    base: str
    label: str
    media: str


HostMatcher = Callable[[str], bool]


@dataclass(frozen=True)
class CatalogModel:
    sources: tuple[str, ...]
    providers: Mapping[str, ProviderSpec]
    host_matchers: Mapping[str, HostMatcher]
    excluded_pattern: re.Pattern[str]

    def is_excluded_type(self, value: Any) -> bool:
        cleaned = _clean_catalog_text(value)
        if not cleaned:
            return False
        normalized = unicodedata.normalize("NFKC", cleaned).lower()
        if re.search(r"(?:^|\D)18\s*\+\s*(?:$|\D)", normalized):
            return True
        compact = "".join(
            char
            for char in normalized
            if not char.isspace() and unicodedata.category(char)[0] not in {"P", "S"}
        )
        return bool(self.excluded_pattern.search(compact))


def _clean_catalog_text(value: Any) -> str:
    if value is None or isinstance(value, (dict, list, tuple, set)):
        return ""
    text = str(value)
    text = re.sub(r"<[^>]*>|&nbsp;|[\x00-\x1f]", " ", text)
    return " ".join(text.split()).strip()


def _compact_text(value: str) -> str:
    normalized = unicodedata.normalize("NFKC", value).lower()
    return "".join(
        char
        for char in normalized
        if not char.isspace() and unicodedata.category(char)[0] not in {"P", "S"}
    )


def _compile_host_expression(expression: str) -> HostMatcher:
    expression = expression.strip()
    if not expression:
        raise CatalogModelError("empty_media_match_expression")
    checks: list[Callable[[str], bool]] = []
    position = 0
    for match in _MATCH_PART_RE.finditer(expression):
        gap = expression[position : match.start()].strip()
        if gap not in {"", "||"}:
            raise CatalogModelError("unsupported_media_match_expression")
        if match.group("pat") is not None:
            flags_text = match.group("flags") or ""
            if any(flag not in {"i", "m", "s"} for flag in flags_text):
                raise CatalogModelError("unsupported_media_match_flags")
            flags = 0
            if "i" in flags_text:
                flags |= re.IGNORECASE
            if "m" in flags_text:
                flags |= re.MULTILINE
            if "s" in flags_text:
                flags |= re.DOTALL
            try:
                compiled = re.compile(match.group("pat"), flags)
            except re.error as error:
                raise CatalogModelError("invalid_media_match_regex") from error
            checks.append(lambda host, pattern=compiled: bool(pattern.search(host)))
        else:
            expected = (match.group("dq") or match.group("sq") or "").lower()
            if not expected:
                raise CatalogModelError("empty_media_match_host")
            checks.append(lambda host, value=expected: host == value)
        position = match.end()
    if position == 0 or expression[position:].strip():
        raise CatalogModelError("unsupported_media_match_expression")
    return lambda host: any(check(host) for check in checks)


def _validate_provider_base(raw: str) -> None:
    parts = urlsplit(raw)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise CatalogModelError("invalid_builtin_base")
    if parts.query or parts.fragment or parts.port not in {None, 443}:
        raise CatalogModelError("invalid_builtin_base")
    if any(char in raw for char in ("\r", "\n", "\t", " ", "\\")):
        raise CatalogModelError("invalid_builtin_base")


def load_catalog_model(repo_root: Path) -> CatalogModel:
    """Read the six built-ins and catalog media rules from existing TS sources."""
    builtins_path = repo_root / "src/worker/lib/vod-builtins.ts"
    vod_route_path = repo_root / "src/worker/routes/vod.ts"
    categories_path = repo_root / "src/worker/lib/vod-categories.ts"
    try:
        builtins_text = builtins_path.read_text(encoding="utf-8")
        vod_route_text = vod_route_path.read_text(encoding="utf-8")
        categories_text = categories_path.read_text(encoding="utf-8")
    except OSError as error:
        raise CatalogModelError("catalog_sources_unreadable") from error

    providers: dict[str, ProviderSpec] = {}
    for match in _PROVIDER_RE.finditer(builtins_text):
        key = match.group("key")
        base = match.group("base")
        _validate_provider_base(base)
        providers[key] = ProviderSpec(
            key=key,
            base=base,
            label=match.group("label"),
            media=match.group("media").strip().lower(),
        )

    sources_match = _SOURCES_RE.search(builtins_text)
    if not sources_match:
        raise CatalogModelError("builtin_sources_missing")
    sources = tuple(re.findall(r'"([a-z]{2})"', sources_match.group("body")))
    if not sources or len(set(sources)) != len(sources):
        raise CatalogModelError("builtin_sources_invalid")
    if any(source not in providers for source in sources):
        raise CatalogModelError("builtin_provider_missing")
    if len(sources) != 6:
        raise CatalogModelError("builtin_source_count_not_six")

    media_match = _MEDIA_MATCH_RE.search(vod_route_text)
    if not media_match:
        raise CatalogModelError("media_match_function_missing")
    media_match_body = media_match.group("body")
    host_matchers: dict[str, HostMatcher] = {}
    for source in sources:
        special = re.search(
            r'if\s*\(\s*src\s*===\s*"' + re.escape(source) + r'"\s*\)\s*return\s+(.*?);',
            media_match_body,
            re.DOTALL,
        )
        if special:
            host_matchers[source] = _compile_host_expression(special.group(1))
            continue
        media_domain = providers[source].media
        if not media_domain:
            host_matchers[source] = lambda _host: False
        else:
            host_matchers[source] = lambda host, suffix=media_domain: (
                host == suffix or host.endswith("." + suffix)
            )

    excluded_match = _EXCLUDED_RE.search(categories_text)
    if not excluded_match:
        raise CatalogModelError("catalog_exclusion_pattern_missing")
    flags_text = excluded_match.group("flags") or ""
    if any(flag not in {"i", "m", "s"} for flag in flags_text):
        raise CatalogModelError("catalog_exclusion_flags_unsupported")
    flags = 0
    if "i" in flags_text:
        flags |= re.IGNORECASE
    if "m" in flags_text:
        flags |= re.MULTILINE
    if "s" in flags_text:
        flags |= re.DOTALL
    try:
        excluded_pattern = re.compile(excluded_match.group("pat"), flags)
    except re.error as error:
        raise CatalogModelError("catalog_exclusion_pattern_invalid") from error

    return CatalogModel(
        sources=sources,
        providers=providers,
        host_matchers=host_matchers,
        excluded_pattern=excluded_pattern,
    )


def _metadata_endpoint(base: str) -> str:
    _validate_provider_base(base)
    parts = urlsplit(base)
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "ac=detail&pg=1", ""))


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        try:
            fp.close()
        finally:
            raise MetadataRejected("redirect_rejected")


def _verified_opener() -> urllib.request.OpenerDirector:
    context = ssl.create_default_context()
    if context.verify_mode != ssl.CERT_REQUIRED or not context.check_hostname:
        raise MetadataRejected("tls_context_insecure")
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=context),
        _NoRedirectHandler(),
    )


def _is_json_content_type(content_type: str) -> bool:
    mime = content_type.split(";", 1)[0].strip().lower()
    if mime in {"application/json", "text/json"}:
        return True
    return mime.startswith("application/") and mime.endswith("+json")


class _NonFiniteJSONValue(ValueError):
    """Raised for non-standard constants or floats that overflow to infinity."""


def _reject_non_finite_constant(value: str) -> Any:
    raise _NonFiniteJSONValue(value)


def _parse_finite_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise _NonFiniteJSONValue(value)
    return number


def _bounded_json_from_response(
    response: Any,
    request_url: str,
    max_bytes: int,
) -> dict[str, Any]:
    status = getattr(response, "status", None)
    if status != 200:
        raise MetadataRejected(f"http_{status or 0}", "transport")
    final_url = getattr(response, "geturl", lambda: "")()
    if final_url != request_url:
        raise MetadataRejected("redirect_rejected", "transport")
    headers = getattr(response, "headers", None)
    if headers is None:
        raise MetadataRejected("response_headers_missing", "transport")
    content_type = headers.get("Content-Type", "")
    if not _is_json_content_type(content_type):
        raise MetadataRejected("content_type_not_json", "json")

    declared = headers.get("Content-Length")
    if declared is not None:
        try:
            declared_bytes = int(str(declared).strip())
        except (TypeError, ValueError) as error:
            raise MetadataRejected("invalid_content_length", "json") from error
        if declared_bytes < 0:
            raise MetadataRejected("invalid_content_length", "json")
        if declared_bytes > max_bytes:
            raise MetadataRejected("response_too_large", "json")

    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = response.read(min(64 * 1024, max_bytes - total + 1))
        if not chunk:
            break
        if not isinstance(chunk, (bytes, bytearray)):
            raise MetadataRejected("response_not_bytes", "json")
        total += len(chunk)
        if total > max_bytes:
            raise MetadataRejected("response_too_large", "json")
        chunks.append(bytes(chunk))

    raw = b"".join(chunks)
    if raw.lstrip().startswith(b"#EXTM3U"):
        raise MetadataRejected("media_playlist_rejected", "json")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise MetadataRejected("json_not_utf8", "json") from error
    try:
        payload = json.loads(
            text,
            parse_constant=_reject_non_finite_constant,
            parse_float=_parse_finite_float,
        )
    except _NonFiniteJSONValue as error:
        raise MetadataRejected("json_non_finite", "json") from error
    except json.JSONDecodeError as error:
        raise MetadataRejected("json_invalid", "json") from error
    if not isinstance(payload, dict) or not isinstance(payload.get("list"), list):
        raise MetadataRejected("payload_shape_invalid", "payload")
    return payload


def fetch_metadata_json(
    base: str,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = MAX_METADATA_BYTES,
    opener: Any | None = None,
) -> dict[str, Any]:
    """Make one anonymous, non-redirecting, bounded JSON metadata request."""
    request_url = _metadata_endpoint(base)
    request = urllib.request.Request(
        request_url,
        method="GET",
        headers={"Accept": "application/json"},
    )
    active_opener = opener if opener is not None else _verified_opener()
    response: Any | None = None
    try:
        response = active_opener.open(request, timeout=timeout)
        return _bounded_json_from_response(response, request_url, max_bytes)
    except MetadataRejected:
        raise
    except urllib.error.HTTPError as error:
        try:
            error.close()
        except Exception:
            pass
        if 300 <= int(error.code) < 400:
            raise MetadataRejected("redirect_rejected", "transport") from error
        raise MetadataRejected(f"http_{int(error.code)}", "transport") from error
    except urllib.error.URLError as error:
        reason = error.reason
        if isinstance(reason, ssl.SSLCertVerificationError):
            raise MetadataRejected("tls_verification_failed", "transport") from error
        if isinstance(reason, (TimeoutError, socket.timeout)):
            raise MetadataRejected("timeout", "transport") from error
        if isinstance(reason, socket.gaierror):
            raise MetadataRejected("dns_error", "transport") from error
        if isinstance(reason, ConnectionRefusedError):
            raise MetadataRejected("connection_refused", "transport") from error
        if isinstance(reason, ConnectionResetError):
            raise MetadataRejected("connection_reset", "transport") from error
        if isinstance(reason, ssl.SSLError):
            raise MetadataRejected("tls_error", "transport") from error
        raise MetadataRejected("network_error", "transport") from error
    except (TimeoutError, socket.timeout) as error:
        raise MetadataRejected("timeout", "transport") from error
    except socket.gaierror as error:
        raise MetadataRejected("dns_error", "transport") from error
    except ConnectionRefusedError as error:
        raise MetadataRejected("connection_refused", "transport") from error
    except ConnectionResetError as error:
        raise MetadataRejected("connection_reset", "transport") from error
    except ssl.SSLCertVerificationError as error:
        raise MetadataRejected("tls_verification_failed", "transport") from error
    except ssl.SSLError as error:
        raise MetadataRejected("tls_error", "transport") from error
    except OSError as error:
        raise MetadataRejected("network_error", "transport") from error
    finally:
        if response is not None:
            try:
                response.close()
            except Exception:
                pass


def qualify_media_url(
    source: str,
    matcher: HostMatcher,
    raw_url: str,
) -> tuple[str | None, str | None]:
    """Validate a media URL locally without resolving, fetching or proxying it."""
    if not isinstance(raw_url, str):
        return None, "url_not_string"
    value = raw_url.strip()
    if not value or len(value) > MAX_URL_LENGTH:
        return None, "url_length_invalid"
    if any(char in value for char in ("\r", "\n", "\t", " ", "\\")):
        return None, "url_control_character"
    if any(char in value for char in ("?", "#")):
        return None, "query_or_fragment_not_allowed"
    try:
        parts = urlsplit(value)
    except ValueError:
        return None, "url_parse_failed"
    if parts.scheme.lower() != "https":
        return None, "not_https"
    if parts.username is not None or parts.password is not None:
        return None, "credentials_not_allowed"
    hostname = parts.hostname
    if not hostname:
        return None, "host_missing"
    host = hostname.lower()
    if host.endswith(".") or not host.isascii():
        return None, "host_invalid"
    if any(ord(char) < 33 or ord(char) == 127 for char in host):
        return None, "host_invalid"
    try:
        ipaddress.ip_address(host.strip("[]"))
        return None, "ip_literal_not_allowed"
    except ValueError:
        pass
    try:
        port = parts.port
    except ValueError:
        return None, "port_invalid"
    if port not in {None, 443} and not (source == "iq" and port == 65):
        return None, "port_not_allowed"
    if not matcher(host):
        return None, "host_not_registered"
    if not parts.path.lower().endswith(".m3u8"):
        return None, "not_hls_manifest"
    normalized = urlunsplit(("https", parts.netloc, parts.path, "", ""))
    return normalized, None


def _parse_episode_urls(
    source: str,
    matcher: HostMatcher,
    raw_play_url: Any,
    counts: dict[str, Any],
) -> list[str]:
    if not isinstance(raw_play_url, str) or not raw_play_url:
        counts["rejections"]["play_url_missing"] += 1
        return []
    for group in raw_play_url.split("$$$"):
        accepted: list[str] = []
        for entry in group.split("#")[:MAX_EPISODES_PER_GROUP]:
            if not entry.strip():
                continue
            counts["episode_entries_seen"] += 1
            if entry.startswith("https://"):
                # Existing built-in normalization skips unlabeled URLs.
                counts["rejections"]["bare_url_without_label"] += 1
                continue
            split_at = entry.find("$")
            if split_at < 0:
                counts["rejections"]["episode_entry_malformed"] += 1
                continue
            raw_url = entry[split_at + 1 :].strip().replace("&amp;", "&")
            counts["media_urls_seen"] += 1
            qualified, reason = qualify_media_url(source, matcher, raw_url)
            if qualified is not None:
                accepted.append(qualified)
            elif reason:
                counts["rejections"][reason] += 1
        if accepted:
            return accepted
    return []


def _validate_row_id(value: Any) -> bool:
    if isinstance(value, bool) or value is None:
        return False
    return bool(re.fullmatch(r"\d{1,10}", str(value).strip()))


def _row_hard_restricted(row: Mapping[str, Any]) -> bool:
    fields = [row.get("vod_name"), row.get("type_name"), row.get("vod_class"), row.get("vod_tag")]
    combined = _compact_text(" ".join(_clean_catalog_text(value) for value in fields))
    return bool(_HARD_RESTRICTED_RE.search(combined))


def _row_initial_screen(row: Mapping[str, Any]) -> bool:
    """Return a coarse metadata hint only; this is not authorization evidence."""
    fields = [
        row.get("vod_name"),
        row.get("type_name"),
        row.get("vod_class"),
        row.get("vod_tag"),
        row.get("vod_remarks"),
        row.get("vod_blurb"),
    ]
    combined = " ".join(_clean_catalog_text(value)[:400] for value in fields)
    return bool(_INITIAL_SCREEN_RE.search(combined))


def _authorization_is_independent(
    candidate_url: str,
    evidence: Mapping[str, str] | None,
) -> bool:
    """Accept only caller-supplied independent evidence keyed by exact URL."""
    if not isinstance(evidence, Mapping):
        return False
    value = evidence.get(candidate_url)
    if not isinstance(value, str):
        return False
    value = value.strip()
    return bool(_AUTH_EVIDENCE_RE.fullmatch(value)) and "://" not in value


def _empty_funnel() -> dict[str, Any]:
    return {
        "requested": 0,
        "http_ok": 0,
        "json_ok": 0,
        "payload_ok": 0,
        "rows_received": 0,
        "rows_considered": 0,
        "rows_basic_valid": 0,
        "rows_restricted_excluded": 0,
        "rows_catalog_excluded": 0,
        "rows_initial_screen_not_matched": 0,
        "rows_initial_screen": 0,
        "rows_authorization_pending": 0,
        "rows_authorization_verified": 0,
        "rows_probe_eligible": 0,
        "episode_entries_seen": 0,
        "media_urls_seen": 0,
        "media_urls_accepted": 0,
        "initial_screen_candidates": 0,
        "candidates_collected": 0,
        "selected_for_probe": 0,
        "rejections": Counter(),
        "outcome": "not_requested",
    }


def _evaluate_source(
    model: CatalogModel,
    source: str,
    payload: dict[str, Any],
    funnel: dict[str, Any],
    authorization_evidence: Mapping[str, str] | None,
) -> list[str]:
    provider = model.providers[source]
    matcher = model.host_matchers[source]
    rows = payload.get("list", [])
    funnel["rows_received"] = len(rows)
    considered = rows[:MAX_ROWS]
    funnel["rows_considered"] = len(considered)
    candidates: list[str] = []

    for row in considered:
        if not isinstance(row, dict):
            funnel["rejections"]["row_not_object"] += 1
            continue
        name = _clean_catalog_text(row.get("vod_name"))
        if not _validate_row_id(row.get("vod_id")) or not name:
            funnel["rejections"]["row_identity_invalid"] += 1
            continue
        funnel["rows_basic_valid"] += 1
        if _row_hard_restricted(row):
            funnel["rows_restricted_excluded"] += 1
            continue
        if model.is_excluded_type(row.get("type_name")):
            funnel["rows_catalog_excluded"] += 1
            continue
        if not _row_initial_screen(row):
            funnel["rows_initial_screen_not_matched"] += 1
            continue
        funnel["rows_initial_screen"] += 1
        accepted = _parse_episode_urls(source, matcher, row.get("vod_play_url"), funnel)
        if not accepted:
            funnel["rejections"]["row_no_accepted_media_url"] += 1
            continue
        funnel["media_urls_accepted"] += len(accepted)
        funnel["initial_screen_candidates"] += 1
        authorized_url = next(
            (
                candidate
                for candidate in accepted
                if _authorization_is_independent(candidate, authorization_evidence)
            ),
            None,
        )
        if authorized_url is None:
            funnel["rows_authorization_pending"] += 1
            continue
        funnel["rows_authorization_verified"] += 1
        funnel["rows_probe_eligible"] += 1
        # Only an exact URL with independent evidence can reach the browser.
        candidates.append(authorized_url)
    funnel["candidates_collected"] = len(candidates)
    return candidates


def _select_candidates(
    sources: tuple[str, ...],
    candidates_by_source: Mapping[str, list[str]],
    limit: int,
) -> list[tuple[str, str]]:
    """Select at most limit distinct candidates, round-robin across sources."""
    queues = {source: list(candidates_by_source.get(source, [])) for source in sources}
    selected: list[tuple[str, str]] = []
    seen: set[str] = set()
    while len(selected) < limit:
        progressed = False
        for source in sources:
            queue = queues[source]
            while queue:
                candidate = queue.pop(0)
                if candidate in seen:
                    continue
                seen.add(candidate)
                selected.append((source, candidate))
                progressed = True
                break
            if len(selected) >= limit:
                break
        if not progressed:
            break
    return selected


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _probe_nonnegative_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value >= 0 else None


def _probe_nonnegative_number(value: Any, *, maximum: float | None = None) -> int | float | None:
    number = _finite_number(value)
    if number is None or number < 0:
        return None
    if maximum is not None and number > maximum:
        return None
    return value


def _probe_enum(value: Any, allowed: frozenset[str]) -> str | None:
    return value if isinstance(value, str) and value in allowed else None


def _probe_bool(value: Any) -> bool | None:
    return value if isinstance(value, bool) else None


def _sanitize_probe_requests(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    sanitized: dict[str, Any] = {}
    for key in _REQUEST_COUNTER_KEYS:
        number = _probe_nonnegative_int(value.get(key))
        if number is not None:
            sanitized[key] = number
    by_type = value.get("by_type")
    if isinstance(by_type, Mapping):
        safe_by_type: dict[str, int] = {}
        for key in _REQUEST_TYPES:
            number = _probe_nonnegative_int(by_type.get(key))
            if number is not None:
                safe_by_type[key] = number
        if safe_by_type:
            sanitized["by_type"] = safe_by_type
    responses = value.get("responses")
    if isinstance(responses, Mapping):
        safe_responses: dict[str, int] = {}
        for key in _RESPONSE_BUCKETS:
            number = _probe_nonnegative_int(responses.get(key))
            if number is not None:
                safe_responses[key] = number
        if safe_responses:
            sanitized["responses"] = safe_responses
    statuses = value.get("statuses")
    if isinstance(statuses, Mapping):
        safe_statuses: dict[str, int] = {}
        for key, item in statuses.items():
            if not isinstance(key, str) or not re.fullmatch(r"[1-5][0-9]{2}", key):
                continue
            number = _probe_nonnegative_int(item)
            if number is not None and len(safe_statuses) < 20:
                safe_statuses[key] = number
        if safe_statuses:
            sanitized["statuses"] = safe_statuses
    return sanitized


def _sanitize_probe_policy(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    sanitized: dict[str, Any] = {}
    dns = _probe_enum(value.get("dns"), _POLICY_DNS_VALUES)
    if dns is not None:
        sanitized["dns"] = dns
    origin_policy = _probe_enum(value.get("origin_policy"), _ORIGIN_POLICIES)
    if origin_policy is not None:
        sanitized["origin_policy"] = origin_policy
    for key in ("exact_origin", "csp_target_only", "credentials_forbidden"):
        boolean = _probe_bool(value.get(key))
        if boolean is not None:
            sanitized[key] = boolean
    for key in _POLICY_COUNTER_KEYS:
        number = _probe_nonnegative_int(value.get(key))
        if number is not None:
            sanitized[key] = number
    page_blocks = value.get("page_policy_blocks")
    if isinstance(page_blocks, Mapping):
        safe_page_blocks: dict[str, int] = {}
        for key in _PAGE_POLICY_KEYS:
            number = _probe_nonnegative_int(page_blocks.get(key))
            if number is not None:
                safe_page_blocks[key] = number
        if safe_page_blocks:
            sanitized["page_policy_blocks"] = safe_page_blocks
    return sanitized


def _sanitize_probe_media(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    sanitized: dict[str, Any] = {}
    ready_state = _probe_nonnegative_int(value.get("ready_state"))
    if ready_state is not None and ready_state <= 4:
        sanitized["ready_state"] = ready_state
    media_error = value.get("media_error_code")
    if media_error is None:
        sanitized["media_error_code"] = None
    else:
        code = _probe_nonnegative_int(media_error)
        if code is not None and code <= 4:
            sanitized["media_error_code"] = code
        else:
            sanitized["media_error_code"] = 4
    for key in ("play_rejected", "hls_supported", "hls_audio_only", "fatal_error"):
        boolean = _probe_bool(value.get(key))
        if boolean is not None:
            sanitized[key] = boolean
    hls_fatal = value.get("hls_fatal")
    if hls_fatal is None or hls_fatal is False or hls_fatal == "":
        sanitized["hls_fatal"] = None
    else:
        sanitized["hls_fatal"] = "fatal"
    hls_error_count = _probe_nonnegative_int(value.get("hls_error_count"))
    if hls_error_count is not None:
        sanitized["hls_error_count"] = hls_error_count
    hls_has_video = value.get("hls_has_video")
    if hls_has_video is None or isinstance(hls_has_video, bool):
        sanitized["hls_has_video"] = hls_has_video
    return sanitized


def sanitize_probe_result(result: Any) -> dict[str, Any]:
    """Return only fixed probe fields with enum-only string values.

    Free-form text, arbitrary nested keys, lists, cookies, targets, notes and
    unknown enum values are discarded rather than redacted in place.
    """
    if not isinstance(result, Mapping):
        return {"status": "invalid_input"}

    sanitized: dict[str, Any] = {}
    for key, allowed in (
        ("status", _PROBE_STATUSES),
        ("reason", _PROBE_REASONS),
        ("kind", _PROBE_KINDS),
        ("page_origin_type", _PAGE_ORIGIN_TYPES),
    ):
        value = _probe_enum(result.get(key), allowed)
        if value is not None:
            sanitized[key] = value

    signal_kind = result.get("first_signal_kind")
    if signal_kind is None:
        sanitized["first_signal_kind"] = None
    else:
        enum_value = _probe_enum(signal_kind, _FIRST_SIGNAL_KINDS)
        if enum_value is not None:
            sanitized["first_signal_kind"] = enum_value

    for key in ("first_frame", "first_audio", "playing", "sustained_progress"):
        boolean = _probe_bool(result.get(key))
        if boolean is not None:
            sanitized[key] = boolean

    for key in (
        "duration_s",
        "elapsed_s",
        "first_frame_ms",
        "first_audio_ms",
        "progress_delta_s",
        "effective_window_s",
        "min_effective_window_s",
        "progress_ratio",
    ):
        if key in result:
            number = _probe_nonnegative_number(result.get(key))
            if number is not None:
                sanitized[key] = number

    for key in ("progress_increments", "discontinuities"):
        number = _probe_nonnegative_int(result.get(key))
        if number is not None:
            sanitized[key] = number

    for key, serializer in (
        ("requests", _sanitize_probe_requests),
        ("policy", _sanitize_probe_policy),
        ("media", _sanitize_probe_media),
    ):
        nested = serializer(result.get(key))
        if nested is not None:
            sanitized[key] = nested

    return sanitized


def _probe_policy_blocked(result: Mapping[str, Any]) -> bool:
    requests = result.get("requests")
    if isinstance(requests, Mapping):
        blocked = requests.get("blocked")
        if blocked is not None:
            count = _probe_nonnegative_int(blocked)
            if count is None or count > 0:
                return True
    policy = result.get("policy")
    if policy is None:
        return False
    if not isinstance(policy, Mapping):
        return True
    for key in ("exact_origin", "csp_target_only", "credentials_forbidden"):
        value = policy.get(key)
        if value is False:
            return True
        if value is not None and not isinstance(value, bool):
            return True
    if policy.get("dns") in {"private", "private_ip", "virtual", "non_global"}:
        return True
    for key in ("redirects_blocked", "private_network_blocked", "local_proxy_requests", "csp_violations"):
        value = policy.get(key)
        if value is not None:
            count = _probe_nonnegative_int(value)
            if count is None or count > 0:
                return True
    page_blocks = policy.get("page_policy_blocks")
    if page_blocks is not None:
        if not isinstance(page_blocks, Mapping):
            return True
        for value in page_blocks.values():
            count = _probe_nonnegative_int(value)
            if count is None or count > 0:
                return True
    return False


def _probe_fatal(result: Mapping[str, Any]) -> bool:
    media = result.get("media")
    if media is None:
        return False
    if not isinstance(media, Mapping):
        return True
    if media.get("fatal_error") is True or media.get("hls_supported") is False:
        return True
    if media.get("hls_fatal") not in (None, False, ""):
        return True
    if media.get("media_error_code") is not None:
        return True
    return False


def _probe_outcome(result: Mapping[str, Any]) -> str:
    """Classify a strict fixed-schema probe result without overstating success.

    Sustained success requires all of: ``status=ok``, ``requests.sent > 0``,
    ``first_frame=true``, no policy block counters, no fatal media error,
    ``effective_window_s`` and ``progress_delta_s`` each at least 60% of the
    full ``duration_s``, and ``sustained_progress=true``.
    """
    if not isinstance(result, Mapping):
        return "unknown"
    status = result.get("status")
    if status == "policy_blocked":
        return "policy_blocked"
    if status == "not_playable":
        return "failed"
    if status in {"network_untested", "environment_unavailable"}:
        return "untested"
    if status == "invalid_input":
        return "rejected"
    if status == "partial":
        return "partial"
    if status != "ok":
        return "unknown"

    if _probe_policy_blocked(result):
        return "policy_blocked"
    if _probe_fatal(result):
        return "failed"

    requests = result.get("requests")
    sent = _probe_nonnegative_int(requests.get("sent")) if isinstance(requests, Mapping) else None
    if sent is None or sent <= 0:
        return "partial"
    if result.get("first_frame") is not True:
        return "partial"
    if result.get("sustained_progress") is not True:
        return "partial"

    duration = _finite_number(result.get("duration_s"))
    effective_window = _finite_number(result.get("effective_window_s"))
    progress_delta = _finite_number(result.get("progress_delta_s"))
    if duration is None or duration <= 0:
        return "partial"
    if effective_window is None or progress_delta is None:
        return "partial"
    threshold = duration * SUSTAINED_FULL_DURATION_RATIO
    epsilon = 1e-9
    if effective_window + epsilon < threshold or progress_delta + epsilon < threshold:
        return "partial"
    return "passed_sustained"

def _call_probe(
    probe_func: Callable[..., Any] | None,
    raw_url: str,
    *,
    seconds: int,
) -> dict[str, Any]:
    if probe_func is None:
        return {
            "called": False,
            "seconds": seconds,
            "reason": "real_browser_unavailable",
            "result": {
                "ok": False,
                "reason": "real_browser_unavailable",
                "requests_sent": 0,
            },
            "result_outcome": "untested",
        }
    try:
        result = probe_func(raw_url, "hls", seconds=seconds)
    except Exception as error:  # Do not leak exception text, which may contain a URL.
        sanitized = {"ok": False, "reason": "probe_exception", "error_type": type(error).__name__}
        return {
            "called": True,
            "seconds": seconds,
            "result": sanitized,
            "result_outcome": "unknown",
        }
    sanitized = sanitize_probe_result(result)
    return {
        "called": True,
        "seconds": seconds,
        "result": sanitized,
        "result_outcome": _probe_outcome(sanitized),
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


def _validate_control_url(raw_url: str) -> str | None:
    if not isinstance(raw_url, str):
        return None
    value = raw_url.strip()
    if not value or len(value) > MAX_URL_LENGTH:
        return None
    if any(char in value for char in ("\r", "\n", "\t", " ", "\\")):
        return None
    if "?" in value or "#" in value:
        return None
    try:
        parts = urlsplit(value)
    except ValueError:
        return None
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        return None
    if parts.query or parts.fragment:
        return None
    host = parts.hostname.lower()
    if not host.isascii() or host.endswith("."):
        return None
    try:
        ipaddress.ip_address(host.strip("[]"))
        return None
    except ValueError:
        pass
    try:
        port = parts.port
    except ValueError:
        return None
    if port not in {None, 443}:
        return None
    return value


def _aggregate_funnels(funnels: Mapping[str, Mapping[str, Any]]) -> dict[str, Any]:
    numeric_keys = [
        key
        for key, value in _empty_funnel().items()
        if isinstance(value, int) and not isinstance(value, bool)
    ]
    totals: dict[str, Any] = {key: 0 for key in numeric_keys}
    rejections: Counter[str] = Counter()
    for funnel in funnels.values():
        for key in numeric_keys:
            totals[key] += int(funnel.get(key, 0))
        rejections.update(funnel.get("rejections", {}))
    totals["rejections"] = dict(sorted(rejections.items()))
    return totals


def build_dry_run(repo_root: Path) -> dict[str, Any]:
    model = load_catalog_model(repo_root)
    return {
        "schema": SCHEMA,
        "mode": "dry-run",
        "network_requests": 0,
        "probe_calls": 0,
        "builtin_source_count": len(model.sources),
        "builtin_sources": list(model.sources),
        "metadata_requests_planned": len(model.sources),
        "max_metadata_requests_per_source": 1,
        "max_public_probes": MAX_PROBES,
        "probe_seconds": PROBE_SECONDS,
        "metadata_max_bytes": MAX_METADATA_BYTES,
        "policy": {
            "metadata_https_only": True,
            "metadata_redirects": "rejected",
            "metadata_json_only": True,
            "metadata_proxy": "disabled",
            "tls_verification": "required",
            "media_host": "registered_catalog_domains_only",
            "media_https_only": True,
            "media_query_or_fragment": "rejected",
            "direct_media_fetch_in_python": False,
            "persisted_upstream_content": False,
            "browser_probe_authorization": "independent_evidence_required",
            "metadata_keywords_are_authorization": False,
        },
    }


def run_live(
    repo_root: Path,
    *,
    metadata_fetcher: Callable[[ProviderSpec], dict[str, Any]] | None = None,
    probe_func: Callable[..., Any] | None = None,
    official_hls_url: str | None = None,
    authorization_evidence: Mapping[str, str] | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = MAX_METADATA_BYTES,
    source_delay: float = DEFAULT_SOURCE_DELAY_SECONDS,
) -> dict[str, Any]:
    """Run bounded metadata checks, up to three probes and a separate control."""
    model = load_catalog_model(repo_root)
    fetcher = metadata_fetcher or (
        lambda provider: fetch_metadata_json(
            provider.base,
            timeout=timeout,
            max_bytes=max_bytes,
        )
    )
    probe = probe_func
    limitation: str | None = None
    if probe is None:
        probe, limitation = _load_real_browser_probe()

    funnels: dict[str, dict[str, Any]] = {}
    candidates_by_source: dict[str, list[str]] = {}
    for index, source in enumerate(model.sources):
        if index > 0 and source_delay > 0:
            time.sleep(source_delay)
        provider = model.providers[source]
        funnel = _empty_funnel()
        funnel["requested"] = 1
        funnels[source] = funnel
        candidates_by_source[source] = []
        try:
            payload = fetcher(provider)
        except MetadataRejected as error:
            if error.stage == "json":
                funnel["http_ok"] = 1
            elif error.stage == "payload":
                funnel["http_ok"] = 1
                funnel["json_ok"] = 1
            funnel["outcome"] = error.code
            continue
        except Exception:
            funnel["outcome"] = "metadata_exception"
            continue
        funnel["http_ok"] = 1
        funnel["json_ok"] = 1
        funnel["payload_ok"] = 1
        candidates = _evaluate_source(
            model,
            source,
            payload,
            funnel,
            authorization_evidence,
        )
        candidates_by_source[source] = candidates
        if candidates:
            funnel["outcome"] = "authorized_candidate_ready"
        elif funnel["rows_authorization_pending"]:
            funnel["outcome"] = "authorization_pending"
        elif funnel["rows_initial_screen"]:
            funnel["outcome"] = "no_authorized_candidate"
        else:
            funnel["outcome"] = "no_initial_screen_candidate"

    selected = _select_candidates(model.sources, candidates_by_source, MAX_PROBES)
    selected_counts = Counter(source for source, _url in selected)
    for source, count in selected_counts.items():
        funnels[source]["selected_for_probe"] = count

    probes: list[dict[str, Any]] = []
    for ordinal, (source, raw_url) in enumerate(selected, start=1):
        call = _call_probe(probe, raw_url, seconds=PROBE_SECONDS)
        probes.append(
            {
                "ordinal": ordinal,
                "origin": "builtin_maccms_initial_screen_with_independent_evidence",
                "source": source,
                "url_material_saved": False,
                **call,
            }
        )

    control: dict[str, Any] = {
        "separate_from_maccms_funnel": True,
        "requested": bool(official_hls_url),
        "called": False,
        "seconds": PROBE_SECONDS,
        "result": None,
    }
    if official_hls_url:
        validated_control = _validate_control_url(official_hls_url)
        if validated_control is None:
            control["reason"] = "official_hls_url_rejected"
        else:
            call = _call_probe(probe, validated_control, seconds=PROBE_SECONDS)
            control.update(call)

    totals = _aggregate_funnels(funnels)
    totals["sources_with_metadata_payload"] = sum(
        1 for funnel in funnels.values() if funnel["payload_ok"] == 1
    )
    totals["probe_calls"] = sum(1 for item in probes if item["called"])
    totals["official_control_called"] = bool(control.get("called"))

    report: dict[str, Any] = {
        "schema": SCHEMA,
        "mode": "live",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "builtin_source_count": len(model.sources),
        "funnel_by_source": funnels,
        "totals": totals,
        "probes": probes,
        "official_control": control,
        "authorization": {
            "independent_evidence_required_before_browser_probe": True,
            "independent_evidence_supplied_this_run": authorization_evidence is not None,
            "metadata_keywords_are_authorization": False,
            "category_keywords_are_authorization": False,
        },
        "limits": {
            "local_isolated_only": True,
            "production_requests": 0,
            "real_browser_limitation": limitation,
            "license_provenance": "initial_screen_only_requires_independent_authorization",
            "raw_addresses_persisted": False,
            "raw_third_party_content_persisted": False,
            "pre_send_environment_block_outcome": "untested",
            "playing_or_ready_is_sustained_success": False,
        },
        "persisted": {
            "urls": False,
            "hostnames": False,
            "titles": False,
            "metadata_bodies": False,
            "media_bytes": False,
            "har": False,
        },
    }
    for funnel in report["funnel_by_source"].values():
        funnel["rejections"] = dict(sorted(funnel["rejections"].items()))
    return report


def run_control_only(
    official_hls_url: str,
    *,
    probe_func: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Run only the separately authorized official-HLS control probe."""
    probe = probe_func
    limitation: str | None = None
    if probe is None:
        probe, limitation = _load_real_browser_probe()
    control: dict[str, Any] = {
        "separate_from_maccms_funnel": True,
        "requested": True,
        "called": False,
        "seconds": PROBE_SECONDS,
        "result": None,
    }
    validated_control = _validate_control_url(official_hls_url)
    if validated_control is None:
        control["reason"] = "official_hls_url_rejected"
    else:
        control.update(_call_probe(probe, validated_control, seconds=PROBE_SECONDS))
    return {
        "schema": SCHEMA,
        "mode": "control-only",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "metadata_requests": 0,
        "builtin_media_probes": 0,
        "official_control": control,
        "limits": {
            "local_isolated_only": True,
            "production_requests": 0,
            "real_browser_limitation": limitation,
            "raw_addresses_persisted": False,
            "pre_send_environment_block_outcome": "untested",
            "playing_or_ready_is_sustained_success": False,
        },
        "persisted": {
            "urls": False,
            "hostnames": False,
            "titles": False,
            "metadata_bodies": False,
            "media_bytes": False,
            "har": False,
        },
    }

def _sanitized_cli_error(code: str) -> dict[str, Any]:
    return {"schema": SCHEMA, "ok": False, "reason": code, "addresses_saved": False}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.1 bounded real MacCMS VOD pilot")
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--run-live",
        action="store_true",
        help="make at most one public HTTPS metadata request per built-in source",
    )
    mode_group.add_argument(
        "--control-only",
        action="store_true",
        help="probe only the separately authorized official HLS control URL",
    )
    parser.add_argument(
        "--official-hls-url",
        metavar="URL",
        help="official authorized public HLS test URL for the separate control probe",
    )
    parser.add_argument(
        "--source-delay",
        type=float,
        default=DEFAULT_SOURCE_DELAY_SECONDS,
        help="seconds between metadata sources (default: 1.0)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help="metadata socket timeout in seconds (default: 8)",
    )
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=MAX_METADATA_BYTES,
        help="metadata response size limit in bytes (default: 3145728)",
    )
    args = parser.parse_args(argv)
    if args.official_hls_url and not (args.run_live or args.control_only):
        print(json.dumps(_sanitized_cli_error("run_live_or_control_only_required"), ensure_ascii=False))
        return 2
    if args.control_only and not args.official_hls_url:
        print(json.dumps(_sanitized_cli_error("official_hls_url_required"), ensure_ascii=False))
        return 2
    if args.source_delay < 0.5:
        print(json.dumps(_sanitized_cli_error("source_delay_too_low"), ensure_ascii=False))
        return 2
    if args.timeout <= 0 or args.max_bytes <= 0 or args.max_bytes > MAX_METADATA_BYTES:
        print(json.dumps(_sanitized_cli_error("bounds_invalid"), ensure_ascii=False))
        return 2
    repo_root = Path(__file__).resolve().parents[2]
    try:
        if args.control_only:
            report = run_control_only(args.official_hls_url or "")
            print(json.dumps(report, ensure_ascii=False, indent=2))
            if report["limits"].get("real_browser_limitation"):
                return 1
            return 0
        if not args.run_live:
            print(json.dumps(build_dry_run(repo_root), ensure_ascii=False, indent=2))
            return 0
        report = run_live(
            repo_root,
            official_hls_url=args.official_hls_url,
            timeout=args.timeout,
            max_bytes=args.max_bytes,
            source_delay=args.source_delay,
        )
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if report["limits"].get("real_browser_limitation"):
            return 1
        return 0
    except CatalogModelError as error:
        print(json.dumps(_sanitized_cli_error(str(error)), ensure_ascii=False))
        return 2
    except Exception as error:
        print(json.dumps(_sanitized_cli_error(type(error).__name__), ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
