#!/usr/bin/env python3
"""Offline live-source admission classifier for MyTV 0.17.1 direct-pilot.

This module is deliberately offline and pure for classification/evaluation. It
never opens network connections, starts Chrome, reads credentials/environment,
or rewrites the existing real-live pilot. Its default admission decision allows
only the already-approved queryless, exact same-Origin HTTPS strategy.

Classification is not authorization. Every non-baseline category is returned
as ``review_required`` or ``deny`` with ``allowed=False``. Redirects are always
blocked by the existing pilot strategy; target classification is recorded only
so later review can define a narrower rule without relaxing the current one.

Outputs never contain raw URLs, hosts, channel labels, parameter names, or
parameter values: only fixed category/reason codes and integer counts.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import re
import sys
import unicodedata
from collections import Counter
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import unquote_to_bytes, urljoin, urlsplit

SCHEMA = "mytv.live-policy.v1"
REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SOURCE = REPO_ROOT / "src/data/default-source.m3u"
MAX_URL_LENGTH = 4096
MAX_DECODE_LAYERS = 3
MAX_REDIRECT_HOPS = 5

CATEGORIES = (
    "none",
    "business_reviewable",
    "short_signature",
    "credential",
    "unknown",
)
CATEGORY_RANK = {
    "none": 0,
    "business_reviewable": 1,
    "unknown": 2,
    "short_signature": 3,
    "credential": 4,
}

ENCODED_QUERY_PATTERN = re.compile(r"%(?:25)*3[fF]")
ENCODED_FRAGMENT_PATTERN = re.compile(r"%(?:25)*23")
VALID_PERCENT_PATTERN = re.compile(r"%[0-9A-Fa-f]{2}")
MALFORMED_PERCENT_PATTERN = re.compile(r"%(?![0-9A-Fa-f]{2})")
PRIVATE_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".home.arpa")
STRICT_HOST_RE = re.compile(r"^[a-z0-9.-]+$")

# Parameter taxonomy is intentionally explicit. Names are normalized with NFKC,
# case-folded, and '-' mapped to '_' before lookup. Names and values are never
# emitted by any public function in this module.
CREDENTIAL_KEYS = frozenset(
    {
        "token",
        "access_token",
        "refresh_token",
        "id_token",
        "auth",
        "authorization",
        "secret",
        "client_secret",
        "password",
        "passwd",
        "pwd",
        "key",
        "api_key",
        "apikey",
        "access_key",
        "secret_key",
        "session",
        "sessionid",
        "session_id",
        "ticket",
        "credential",
        "credentials",
        "cookie",
    }
)
CREDENTIAL_SUFFIXES = ("_token", "_secret", "_password", "_passwd", "_credential", "_cookie")
SHORT_SIGNATURE_KEYS = frozenset(
    {
        "sign",
        "signature",
        "sig",
        "hash",
        "digest",
        "hmac",
        "md5",
        "sha1",
        "sha256",
        "hdnea",
        "auth_key",
        "authkey",
        "ws_secret",
        "wssecret",
        "ws_time",
        "wstime",
        "tx_secret",
        "txsecret",
        "tx_time",
        "txtime",
        "pkey",
        "playkey",
        "play_key",
    }
)
SIGNATURE_PREFIXES = ("sign_", "signature_", "sig_", "x_sign", "x_sig")
EXPIRY_KEYS = frozenset(
    {
        "expires",
        "expire",
        "expiry",
        "expiration",
        "deadline",
        "valid_to",
        "valid_until",
    }
)
AMBIGUOUS_SHORT_KEYS = frozenset({"st", "e", "t", "ts", "timestamp", "time"})
BUSINESS_KEYS = frozenset(
    {
        "channel",
        "ch",
        "id",
        "stream",
        "stream_id",
        "quality",
        "q",
        "definition",
        "def",
        "bitrate",
        "br",
        "format",
        "fmt",
        "type",
        "line",
        "region",
        "geo",
        "lang",
        "language",
        "locale",
        "device",
        "platform",
        "version",
        "v",
        "vid",
        "cid",
        "pid",
        "codec",
        "codecs",
        "audio",
        "output",
        "profile",
        "level",
    }
)
REDIRECT_KEYS = frozenset(
    {
        "url",
        "uri",
        "next",
        "redirect",
        "redirect_uri",
        "return",
        "return_to",
        "callback",
        "target",
        "goto",
    }
)
JWT_LIKE_RE = re.compile(r"^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$")
CREDENTIAL_VALUE_PREFIXES = ("bearer ", "basic ", "ghp_", "gho_", "github_pat_", "akia", "sk-", "xox")
SIGNATURE_VALUE_RE = re.compile(r"^(?:[0-9a-fA-F]{16,}|[A-Za-z0-9_-]{20,})$")


def _percent_decode_once(text: str) -> str:
    return unquote_to_bytes(text).decode("utf-8", "strict")


def _decode_for_inspection(text: str) -> tuple[str, int, bool, bool]:
    """Decode percent layers for inspection only.

    Returns ``(decoded, layers, malformed, excessive)``. A malformed layer stops
    decoding without guessing a partial result.
    """
    current = text
    layers = 0
    malformed = False
    excessive = False
    if "%" in current and not VALID_PERCENT_PATTERN.search(current):
        malformed = True
        return current, layers, malformed, excessive
    while layers < MAX_DECODE_LAYERS and "%" in current:
        if MALFORMED_PERCENT_PATTERN.search(current):
            malformed = True
            break
        try:
            decoded = _percent_decode_once(current)
        except (UnicodeDecodeError, ValueError):
            malformed = True
            break
        if decoded == current:
            break
        current = decoded
        layers += 1
    if layers == MAX_DECODE_LAYERS and VALID_PERCENT_PATTERN.search(current):
        excessive = True
    return current, layers, malformed, excessive


def _normalize_key(key: str) -> tuple[str, bool]:
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in key):
        return "", True
    normalized = unicodedata.normalize("NFKC", key)
    if not normalized or any(ch.isspace() for ch in normalized):
        return "", True
    return normalized.casefold().replace("-", "_"), False


def normalize_origin(url: str) -> str | None:
    """Return a normalized exact HTTPS Origin, or None when unparseable."""
    if not isinstance(url, str) or not url:
        return None
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    host = (parsed.hostname or "").lower()
    if not host:
        return None
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    if port is None or (scheme == "https" and port == 443) or (scheme == "http" and port == 80):
        return f"{scheme}://{host}"
    return f"{scheme}://{host}:{port}"


def _credential_value_marker(value: str) -> bool:
    if not value:
        return False
    lowered = value.strip().lower()
    if JWT_LIKE_RE.fullmatch(value.strip()):
        return True
    return any(lowered.startswith(prefix) for prefix in CREDENTIAL_VALUE_PREFIXES)


def _classify_key(normalized: str) -> tuple[str, str]:
    if normalized in REDIRECT_KEYS:
        return "unknown", "redirect_parameter"
    if normalized in EXPIRY_KEYS:
        return "short_signature", "expiry_parameter"
    if normalized in SHORT_SIGNATURE_KEYS or normalized.startswith(SIGNATURE_PREFIXES):
        return "short_signature", "short_signature_parameter"
    if normalized in CREDENTIAL_KEYS or normalized.endswith(CREDENTIAL_SUFFIXES):
        return "credential", "credential_parameter"
    if normalized in AMBIGUOUS_SHORT_KEYS:
        return "unknown", "ambiguous_short_parameter"
    if normalized in BUSINESS_KEYS:
        return "business_reviewable", "business_parameter"
    return "unknown", "unknown_parameter"


class _QueryAccumulator:
    __slots__ = ("reasons", "param_categories", "seen_keys", "has_marker_unknown")

    def __init__(self) -> None:
        self.reasons: set[str] = set()
        self.param_categories: Counter[str] = Counter()
        self.seen_keys: set[str] = set()
        self.has_marker_unknown = False

    def add_param(self, category: str) -> None:
        self.param_categories[category] += 1

    def overall_category(self) -> str:
        best = "none"
        if self.param_categories:
            best = max(self.param_categories, key=lambda item: CATEGORY_RANK[item])
        if self.has_marker_unknown and CATEGORY_RANK[best] < CATEGORY_RANK["unknown"]:
            return "unknown"
        return best


def _consume_query(query: str, acc: _QueryAccumulator, depth: int = 0) -> None:
    if depth > MAX_DECODE_LAYERS:
        acc.reasons.add("excessive_encoding")
        acc.has_marker_unknown = True
        return
    if query == "":
        acc.reasons.add("empty_query_marker")
        acc.has_marker_unknown = True
        return
    segments = re.split(r"[&;]", query)
    for segment in segments:
        if segment == "":
            acc.reasons.add("empty_query_component")
            acc.has_marker_unknown = True
            continue
        has_equals = "=" in segment
        raw_key, raw_value = segment.split("=", 1) if has_equals else (segment, "")
        if raw_key == "":
            acc.reasons.add("empty_parameter_name")
            acc.add_param("unknown")
            continue

        key_decoded, _, key_malformed, key_excessive = _decode_for_inspection(raw_key)
        value_decoded, _, value_malformed, value_excessive = _decode_for_inspection(raw_value)
        if key_malformed or value_malformed:
            acc.reasons.add("malformed_percent_encoding")
            acc.add_param("unknown")
            continue
        if key_excessive or value_excessive:
            acc.reasons.add("excessive_encoding")
            acc.add_param("unknown")
            continue

        # A delimiter encoded inside a key/value can reveal a second parameter
        # layer (token%3Dsecret, a%26token%3Dx, next%3Ftoken%3Dx). Classify the
        # revealed structure conservatively instead of trusting the outer key.
        reconstructed = key_decoded + ("=" + value_decoded if has_equals else "")
        if any(delimiter in key_decoded for delimiter in "&=?#;"):
            acc.reasons.add("encoded_parameter_delimiter")
            acc.has_marker_unknown = True
            if "?" in reconstructed or "#" in reconstructed:
                acc.reasons.add("nested_query_encoded")
                tail = reconstructed.split("?", 1)[-1].split("#", 1)[0]
                if tail:
                    _consume_query(tail, acc, depth + 1)
            else:
                _consume_query(reconstructed, acc, depth + 1)
            continue

        if "?" in value_decoded or ("&" in value_decoded and "=" in value_decoded):
            acc.reasons.add("nested_query_encoded")
            tail = value_decoded.split("?", 1)[-1].split("#", 1)[0]
            if tail:
                _consume_query(tail, acc, depth + 1)
        if "#" in value_decoded:
            acc.reasons.add("encoded_fragment_delimiter")

        normalized, suspicious = _normalize_key(key_decoded)
        if suspicious:
            acc.reasons.add("suspicious_parameter_name")
            acc.add_param("unknown")
            continue
        if normalized in acc.seen_keys:
            acc.reasons.add("duplicate_parameter_names")
        acc.seen_keys.add(normalized)

        category, reason = _classify_key(normalized)
        acc.reasons.add(reason)
        if value_decoded == "":
            acc.reasons.add("parameter_value_empty")
        if _credential_value_marker(value_decoded):
            acc.reasons.add("opaque_credential_value")
            category = "credential"
        elif (
            normalized in AMBIGUOUS_SHORT_KEYS
            and SIGNATURE_VALUE_RE.fullmatch(value_decoded or "")
        ):
            acc.reasons.add("opaque_signature_value")
        acc.add_param(category)


def _consume_path(path: str, acc: _QueryAccumulator) -> None:
    if not path:
        return
    pre_pattern_query = bool(ENCODED_QUERY_PATTERN.search(path))
    pre_pattern_fragment = bool(ENCODED_FRAGMENT_PATTERN.search(path))
    decoded, _, _, excessive = _decode_for_inspection(path)
    if pre_pattern_query or "?" in decoded:
        acc.reasons.add("encoded_query_delimiter")
        acc.has_marker_unknown = True
        if excessive and "?" not in decoded:
            acc.reasons.add("excessive_encoding")
        if "?" in decoded:
            hidden_query = decoded.split("?", 1)[1].split("#", 1)[0]
            if hidden_query:
                _consume_query(hidden_query, acc)
            else:
                acc.reasons.add("empty_query_marker")
    if pre_pattern_fragment or "#" in decoded:
        acc.reasons.add("encoded_fragment_delimiter")


def classify_url(url: str) -> dict[str, Any]:
    """Classify query/origin-shape facts without returning raw URL material."""
    reasons: set[str] = set()
    flags: dict[str, bool] = {
        "invalid_url": False,
        "https": False,
        "query_marker": False,
        "nonempty_query": False,
        "empty_query_marker": False,
        "encoded_query_delimiter": False,
        "encoded_fragment_delimiter": False,
        "nested_query_encoded": False,
        "encoded_parameter_delimiter": False,
        "malformed_percent_encoding": False,
        "excessive_encoding": False,
        "duplicate_parameter_names": False,
        "parameter_value_empty": False,
        "redirect_parameter": False,
        "credential_parameter": False,
        "short_signature_parameter": False,
        "expiry_parameter": False,
        "business_parameter": False,
        "unknown_parameter": False,
        "ambiguous_short_parameter": False,
        "opaque_credential_value": False,
        "opaque_signature_value": False,
        "suspicious_parameter_name": False,
        "empty_parameter_name": False,
        "empty_query_component": False,
        "userinfo": False,
        "fragment": False,
        "control_or_whitespace": False,
        "backslash": False,
        "invalid_host": False,
        "host_trailing_dot": False,
        "local_or_private_host": False,
        "ip_literal": False,
        "nonstandard_port": False,
        "too_long": False,
    }
    acc = _QueryAccumulator()

    if not isinstance(url, str) or not url or len(url) > MAX_URL_LENGTH:
        flags["invalid_url"] = True
        if isinstance(url, str) and len(url) > MAX_URL_LENGTH:
            flags["too_long"] = True
        acc.reasons.add("invalid_url")
        acc.has_marker_unknown = True
        return _assessment("unknown", acc, flags)

    if url != url.strip() or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url) or any(
        ch.isspace() for ch in url
    ):
        flags["control_or_whitespace"] = True
        acc.reasons.add("url_whitespace_or_control")
    if "\\" in url:
        flags["backslash"] = True
        acc.reasons.add("url_backslash")
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        flags["invalid_url"] = True
        acc.reasons.add("invalid_url")
        acc.has_marker_unknown = True
        return _assessment("unknown", acc, flags)

    scheme = parsed.scheme.lower()
    flags["https"] = scheme == "https"
    if scheme != "https":
        acc.reasons.add("https_required")
        if scheme not in ("http", "https"):
            acc.reasons.add("unsupported_scheme")
    host = (parsed.hostname or "").lower()
    if parsed.username is not None or parsed.password is not None:
        flags["userinfo"] = True
        acc.reasons.add("url_userinfo")
    if "#" in url or parsed.fragment:
        flags["fragment"] = True
        acc.reasons.add("url_fragment")

    if not host or "%" in host or host.startswith(".") or host.endswith(".") or ".." in host:
        flags["invalid_host"] = True
        if host.endswith("."):
            flags["host_trailing_dot"] = True
        acc.reasons.add("invalid_host")
    elif not STRICT_HOST_RE.fullmatch(host):
        # Bracketed IPv6 hosts parse without brackets in hostname.
        try:
            ipaddress.ip_address(host)
            flags["ip_literal"] = True
        except ValueError:
            flags["invalid_host"] = True
            acc.reasons.add("invalid_host")
    else:
        try:
            ipaddress.ip_address(host)
            flags["ip_literal"] = True
        except ValueError:
            pass
        if host == "localhost" or host.endswith(PRIVATE_HOST_SUFFIXES):
            flags["local_or_private_host"] = True
            acc.reasons.add("private_network_target")

    if flags["ip_literal"]:
        try:
            address = ipaddress.ip_address(host)
            if not address.is_global or (
                address.version == 4 and address in ipaddress.ip_network("198.18.0.0/15")
            ):
                flags["local_or_private_host"] = True
                acc.reasons.add("private_network_target")
        except ValueError:
            flags["invalid_host"] = True
            acc.reasons.add("invalid_host")

    if port is not None and not ((scheme == "https" and port == 443) or (scheme == "http" and port == 80)):
        flags["nonstandard_port"] = True

    raw_query = parsed.query
    raw_query_marker = "?" in url.split("#", 1)[0]
    if raw_query_marker:
        flags["query_marker"] = True
        acc.reasons.add("query_present")
    if raw_query:
        flags["nonempty_query"] = True
        _consume_query(raw_query, acc)
    elif raw_query_marker:
        flags["empty_query_marker"] = True
        acc.reasons.add("empty_query_marker")
        acc.has_marker_unknown = True

    _consume_path(parsed.path, acc)

    for reason in acc.reasons:
        if reason in flags:
            flags[reason] = True

    return _assessment(acc.overall_category(), acc, flags)


def _assessment(category: str, acc: _QueryAccumulator, flags: dict[str, bool]) -> dict[str, Any]:
    reasons = set(acc.reasons)
    if category in ("credential", "short_signature", "unknown", "business_reviewable"):
        reasons.add(category)
    param_counts = {name: int(acc.param_categories.get(name, 0)) for name in CATEGORIES}
    return {
        "schema": SCHEMA,
        "category": category,
        "reasons": sorted(reasons),
        "flags": dict(flags),
        "parameter_count": int(sum(acc.param_categories.values())),
        "parameter_categories": param_counts,
    }


def _strict_existing_blockers(assessment: dict[str, Any]) -> list[str]:
    flags = assessment["flags"]
    blockers: list[str] = []
    if flags["invalid_url"] or flags["too_long"]:
        blockers.append("invalid_url")
    if flags["control_or_whitespace"]:
        blockers.append("url_whitespace_or_control")
    if flags["backslash"]:
        blockers.append("url_backslash")
    if not flags["https"]:
        blockers.append("https_required")
    if flags["userinfo"]:
        blockers.append("url_credentials_forbidden")
    if flags["fragment"]:
        blockers.append("url_fragment_forbidden")
    if flags["invalid_host"]:
        blockers.append("invalid_url")
    if flags["local_or_private_host"]:
        blockers.append("private_network_target")
    if flags["query_marker"] or flags["nonempty_query"] or flags["empty_query_marker"]:
        blockers.append("query_blocked_by_existing_policy")
    if flags["encoded_query_delimiter"] or flags["encoded_fragment_delimiter"]:
        blockers.append("encoded_delimiter_blocked_by_existing_policy")
    if flags["malformed_percent_encoding"] or flags["excessive_encoding"]:
        blockers.append("encoding_blocked")
    if flags["nested_query_encoded"] or flags["encoded_parameter_delimiter"]:
        blockers.append("nested_query_blocked")
    return blockers


def _normalize_allowlist(allowed_origins: Iterable[str]) -> set[str]:
    normalized: set[str] = set()
    if isinstance(allowed_origins, str):
        allowed_origins = (allowed_origins,)
    for candidate in allowed_origins or ():
        if not isinstance(candidate, str) or not candidate or "*" in candidate:
            continue
        origin = normalize_origin(candidate)
        if origin is None:
            continue
        try:
            parsed = urlsplit(candidate)
        except ValueError:
            continue
        if parsed.path not in ("", "/") or parsed.query or parsed.fragment or parsed.username or parsed.password:
            continue
        if parsed.scheme.lower() != "https":
            continue
        normalized.add(origin)
    return normalized


def _origin_scope(target_origin: str | None, entry_origin: str | None, allowed: set[str]) -> str:
    if target_origin is None or entry_origin is None:
        return "unknown"
    if target_origin == entry_origin:
        return "same_origin"
    if target_origin in allowed:
        return "cross_origin_allowlisted"
    return "cross_origin_unlisted"


def evaluate_request(
    url: str,
    *,
    entry_url: str | None = None,
    allowed_origins: Iterable[str] = (),
) -> dict[str, Any]:
    """Evaluate one media request under the current default pilot policy.

    Only queryless, exact same-Origin HTTPS requests that pass the existing
    strict target checks return ``allowed=True``. Classifications such as
    business parameters, short signatures, or allowlisted cross-Origin CDNs
    return ``review_required`` with ``allowed=False``.
    """
    assessment = classify_url(url)
    allowed_set = _normalize_allowlist(allowed_origins)
    target_origin = normalize_origin(url) if isinstance(url, str) else None
    entry_origin = normalize_origin(entry_url) if isinstance(entry_url, str) else None
    scope = _origin_scope(target_origin, entry_origin, allowed_set)

    flags = assessment["flags"]
    blockers = _strict_existing_blockers(assessment)
    if not entry_origin:
        blockers.append("entry_origin_required")
    if scope == "cross_origin_unlisted":
        blockers.append("cross_origin_unlisted")
    if scope == "cross_origin_allowlisted":
        blockers.append("cross_origin_requires_review")

    reasons = set(assessment["reasons"]) | set(blockers)
    category = assessment["category"]

    if blockers:
        if category in ("credential", "unknown") or any(
            code
            in (
                "https_required",
                "url_credentials_forbidden",
                "url_fragment_forbidden",
                "private_network_target",
                "invalid_url",
                "url_whitespace_or_control",
                "url_backslash",
                "cross_origin_unlisted",
                "encoding_blocked",
                "encoded_delimiter_blocked_by_existing_policy",
                "nested_query_blocked",
                "entry_origin_required",
            )
            for code in blockers
        ):
            decision = "deny"
        elif category in ("business_reviewable", "short_signature"):
            decision = "review_required"
        elif scope == "cross_origin_allowlisted":
            decision = "review_required"
        elif any(code in ("cross_origin_unlisted", "entry_origin_required") for code in blockers):
            decision = "deny"
        elif category == "unknown":
            decision = "deny"
        else:
            decision = "deny"
        allowed = False
    else:
        allowed = True
        decision = "allow"

    return {
        "schema": SCHEMA,
        "operation": "request",
        "category": category,
        "origin_scope": scope,
        "decision": decision,
        "allowed": allowed,
        "reasons": sorted(reasons),
        "parameter_count": assessment["parameter_count"],
        "parameter_categories": assessment["parameter_categories"],
    }


def _origin_relation(source_url: str, target_url: str) -> str:
    source = normalize_origin(source_url)
    target = normalize_origin(target_url)
    if source is None or target is None:
        return "invalid"
    if source == target:
        return "same_origin"
    source_scheme = urlsplit(source).scheme
    target_scheme = urlsplit(target).scheme
    if source_scheme == "https" and target_scheme == "http":
        return "scheme_downgrade"
    if source_scheme == "http" and target_scheme == "https":
        return "scheme_upgrade"
    return "cross_origin"


def evaluate_redirect(
    source_url: str,
    location: str,
    *,
    entry_url: str,
    allowed_origins: Iterable[str] = (),
) -> dict[str, Any]:
    """Classify one redirect target.

    The existing pilot blocks every redirect, including same-Origin and
    explicit-CDN-allowlisted redirects. This function always returns
    ``allowed=False`` and ``decision='deny'`` while recording a sanitized
    future-review bucket.
    """
    reasons: set[str] = {"redirect_blocked_by_existing_policy"}
    if not isinstance(location, str) or not location or any(
        ord(ch) < 0x20 or ord(ch) == 0x7F for ch in location
    ) or "\\" in location or location != location.strip():
        return {
            "schema": SCHEMA,
            "operation": "redirect",
            "allowed": False,
            "decision": "deny",
            "origin_relation": "invalid",
            "origin_scope": "unknown",
            "category": "unknown",
            "future_review_bucket": "invalid_location",
            "reasons": sorted(reasons | {"invalid_redirect_location"}),
            "target": None,
        }
    try:
        resolved = urljoin(source_url, location)
    except ValueError:
        resolved = ""
    if not resolved:
        return {
            "schema": SCHEMA,
            "operation": "redirect",
            "allowed": False,
            "decision": "deny",
            "origin_relation": "invalid",
            "origin_scope": "unknown",
            "category": "unknown",
            "future_review_bucket": "invalid_location",
            "reasons": sorted(reasons | {"invalid_redirect_location"}),
            "target": None,
        }

    relation = _origin_relation(source_url, resolved)
    target = evaluate_request(resolved, entry_url=entry_url, allowed_origins=allowed_origins)
    reasons |= set(target["reasons"])
    if relation == "scheme_downgrade":
        reasons.add("redirect_scheme_downgrade")
    if relation == "cross_origin":
        if target["origin_scope"] == "cross_origin_allowlisted":
            reasons.add("redirect_cross_origin_allowlisted")
        else:
            reasons.add("redirect_cross_origin_unlisted")
    category = target["category"]
    if relation in ("invalid", "scheme_downgrade"):
        bucket = "invalid_or_downgrade"
    elif category in ("credential", "unknown"):
        bucket = category
    elif target["origin_scope"] == "cross_origin_unlisted":
        bucket = "cross_origin_unlisted"
    elif target["origin_scope"] == "cross_origin_allowlisted":
        bucket = "cross_origin_allowlisted_review"
    elif category == "none" and relation == "same_origin":
        bucket = "same_origin_queryless_review"
    elif category == "none":
        bucket = "same_origin_queryless_review"
    else:
        bucket = f"query_{category}_review"
    return {
        "schema": SCHEMA,
        "operation": "redirect",
        "allowed": False,
        "decision": "deny",
        "origin_relation": relation,
        "origin_scope": target["origin_scope"],
        "category": category,
        "future_review_bucket": bucket,
        "reasons": sorted(reasons),
        "target": target,
    }


def evaluate_redirect_chain(
    start_url: str,
    locations: Iterable[str],
    *,
    entry_url: str | None = None,
    allowed_origins: Iterable[str] = (),
    max_hops: int = MAX_REDIRECT_HOPS,
) -> dict[str, Any]:
    """Classify a multi-hop redirect chain; every hop is denied by default."""
    hops = [locations] if isinstance(locations, str) else list(locations)
    base_entry = entry_url or start_url
    if not hops:
        result = evaluate_request(start_url, entry_url=base_entry, allowed_origins=allowed_origins)
        return {
            "schema": SCHEMA,
            "operation": "redirect_chain",
            "allowed": result["allowed"],
            "decision": result["decision"],
            "hop_count": 0,
            "category": result["category"],
            "origin_scope": result["origin_scope"],
            "reasons": result["reasons"],
            "steps": [],
        }
    current = start_url
    seen: set[str] = {current}
    steps: list[dict[str, Any]] = []
    reasons: set[str] = {"redirect_blocked_by_existing_policy"}
    final: dict[str, Any] | None = None
    terminal = "chain_review"
    for index, location in enumerate(hops):
        if index >= max(0, max_hops):
            reasons.add("redirect_hop_limit_exceeded")
            terminal = "hop_limit"
            break
        step = evaluate_redirect(current, location, entry_url=base_entry, allowed_origins=allowed_origins)
        reasons |= set(step["reasons"])
        final = step
        steps.append(
            {
                "hop": index + 1,
                "origin_relation": step["origin_relation"],
                "origin_scope": step["origin_scope"],
                "category": step["category"],
                "future_review_bucket": step["future_review_bucket"],
                "allowed": False,
                "decision": "deny",
            }
        )
        if step["target"] is None:
            terminal = "invalid"
            break
        try:
            current = urljoin(current, location)
        except ValueError:
            terminal = "invalid"
            break
        if current in seen:
            reasons.add("redirect_loop")
            terminal = "loop"
            break
        seen.add(current)
    if final is None:
        category = "unknown"
        scope = "unknown"
    else:
        category = str(final["category"])
        scope = str(final["origin_scope"])
    return {
        "schema": SCHEMA,
        "operation": "redirect_chain",
        "allowed": False,
        "decision": "deny",
        "hop_count": len(steps),
        "terminal": terminal,
        "category": category,
        "origin_scope": scope,
        "reasons": sorted(reasons),
        "steps": steps,
    }


def _source_inventory_clean_shape(url: str) -> bool:
    """Mirror source_inventory.py's clean_https_no_query screen bucket.

    This is deliberately a different, narrower static-triage definition than
    the existing runtime request policy: it excludes IP literals and
    nonstandard ports even when the request shape is queryless HTTPS.
    """
    if not isinstance(url, str) or not url:
        return False
    query_marker = "?" in url.split("#", 1)[0]
    fragment_marker = "#" in url
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        return False
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower().rstrip(".")
    if not scheme or not host:
        return False
    if scheme != "https":
        return False
    if parsed.username or parsed.password:
        return False
    try:
        ipaddress.ip_address(host)
        return False
    except ValueError:
        pass
    if port is not None and port != 443:
        return False
    if fragment_marker or query_marker:
        return False
    return True


def _parse_m3u_urls(text: str) -> tuple[int, list[str]]:
    entries = 0
    urls: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXTINF:"):
            entries += 1
            continue
        if line.startswith("#"):
            continue
        urls.append(line)
    return entries, urls


def summarize_live_source(path: Path = DEFAULT_SOURCE) -> dict[str, Any]:
    """Return desensitized aggregate counts for an existing M3U live table.

    Only fixed keys and integers are emitted. No URL, host, channel/group label,
    parameter name, parameter value, or third-party text is included.
    """
    text = Path(path).read_text(encoding="utf-8")
    entries, urls = _parse_m3u_urls(text)
    category_counts: Counter[str] = Counter()
    parameter_instances: Counter[str] = Counter()
    flag_counts: Counter[str] = Counter()
    scheme_counts: Counter[str] = Counter()
    origins: set[str] = set()
    existing_policy_candidates = 0
    source_inventory_candidates = 0
    existing_minus_inventory: Counter[str] = Counter()
    inventory_not_existing = 0

    for url in urls:
        assessment = classify_url(url)
        category_counts[assessment["category"]] += 1
        for name, count in assessment["parameter_categories"].items():
            parameter_instances[name] += count
        for name, value in assessment["flags"].items():
            if value:
                flag_counts[name] += 1
        try:
            scheme = urlsplit(url).scheme.lower()
        except ValueError:
            scheme = ""
        scheme_counts[scheme if scheme in ("https", "http") else "other"] += 1
        origin = normalize_origin(url)
        if origin is not None:
            origins.add(origin)
        decision = evaluate_request(url, entry_url=url)
        existing_ok = bool(decision["allowed"])
        inventory_ok = _source_inventory_clean_shape(url)
        if existing_ok:
            existing_policy_candidates += 1
        if inventory_ok:
            source_inventory_candidates += 1
        if existing_ok and not inventory_ok:
            flags = assessment["flags"]
            if flags["ip_literal"] and flags["nonstandard_port"]:
                existing_minus_inventory["ip_literal_and_nonstandard_port"] += 1
            elif flags["ip_literal"]:
                existing_minus_inventory["ip_literal"] += 1
            elif flags["nonstandard_port"]:
                existing_minus_inventory["nonstandard_port"] += 1
            else:
                existing_minus_inventory["other"] += 1
        if inventory_ok and not existing_ok:
            inventory_not_existing += 1

    fixed_categories = {name: int(category_counts.get(name, 0)) for name in CATEGORIES}
    fixed_parameter_categories = {name: int(parameter_instances.get(name, 0)) for name in CATEGORIES}
    return {
        "schema": SCHEMA,
        "mode": "offline_desensitized_summary",
        "authorization": "classification_only_not_authorization",
        "source_table": "src/data/default-source.m3u",
        "entries": int(entries),
        "url_lines": len(urls),
        "schemes": {
            "https": int(scheme_counts.get("https", 0)),
            "http": int(scheme_counts.get("http", 0)),
            "other": int(scheme_counts.get("other", 0)),
        },
        "categories": fixed_categories,
        "parameter_instances": fixed_parameter_categories,
        "flags": dict(sorted(flag_counts.items())),
        "distinct_origin_count": len(origins),
        "source_inventory_clean_shape_candidates": source_inventory_candidates,
        "existing_policy_request_candidates": existing_policy_candidates,
        "existing_policy_minus_source_inventory": {
            name: int(existing_minus_inventory.get(name, 0))
            for name in (
                "ip_literal",
                "nonstandard_port",
                "ip_literal_and_nonstandard_port",
                "other",
            )
        },
        "source_inventory_not_existing_policy": inventory_not_existing,
        "limits": {
            "network_requests": 0,
            "browser_requests": 0,
            "raw_values_emitted": 0,
            "redirect_or_child_manifest_observed": 0,
        },
    }


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Offline desensitized live-source policy summary (no network, no raw values)"
    )
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE, help="existing M3U live table")
    args = parser.parse_args(list(argv) if argv is not None else None)
    if not args.source.is_file():
        print(json.dumps({"error": "source_table_missing"}, ensure_ascii=False))
        return 2
    summary = summarize_live_source(args.source)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
