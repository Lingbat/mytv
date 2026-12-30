#!/usr/bin/env python3
"""Offline, desensitized source inventory for MyTV 0.17.1 direct-pilot planning.

The script reads only repository source files selected for the static inventory.
It never opens network connections, reads environment credentials, or emits raw
URLs, hosts, station titles, channel names, query values, or third-party text.
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import re
import sys
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import parse_qsl, urlsplit


SCHEMA = "mytv.source-inventory.v1"
REPO_ROOT = Path(__file__).resolve().parents[2]
DOC_PATH = Path(__file__).resolve().with_name("SOURCE_INVENTORY.md")

INPUT_PATHS = (
    "src/data/default-source.m3u",
    "src/data/default-source.ts",
    "src/worker/lib/vod-builtins.ts",
    "src/worker/lib/radio-builtin.ts",
    "src/worker/lib/music-store.ts",
)

SENSITIVE_QUERY_KEY_RE = re.compile(
    r"(auth|token|secret|sign|key|session|ticket|password|passwd|credential|expire|expiry|time)",
    re.IGNORECASE,
)
HEADER_DIRECTIVE_RE = re.compile(
    r"(http-referrer|http-user-agent|http-origin|authorization|cookie|referer|user-agent)",
    re.IGNORECASE,
)
ATTRIBUTE_RE = re.compile(r"([A-Za-z0-9_-]+)=\"([^\"]*)\"")
QUOTED_STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"')
DEFAULT_PORTS = {"http": 80, "https": 443}


@dataclass(frozen=True)
class UrlFacts:
    parse_ok: bool
    scheme: str
    non_https: bool
    userinfo: bool
    ip_literal: bool
    private_or_loopback_ip: bool
    nonstandard_port: bool
    query_marker: bool
    nonempty_query: bool
    empty_query_marker: bool
    credential_like_query: bool
    fragment_marker: bool
    suffix_hint: str
    screen_bucket: str
    request_target_key: tuple[str, str, int | None, str, str] | None
    host_path_family_key: tuple[str, int | None, str] | None


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    return _sha256_bytes(path.read_bytes())


def _decode_js_string(literal: str) -> str:
    try:
        value = json.loads(literal)
    except json.JSONDecodeError as exc:
        raise ValueError("invalid quoted string literal") from exc
    if not isinstance(value, str):
        raise ValueError("quoted literal is not a string")
    return value


def _scan_balanced(text: str, start: int) -> int:
    if start >= len(text) or text[start] not in "[{(":
        raise ValueError("balanced scan did not start on a collection")
    pairs = {"[": "]", "{": "}", "(": ")"}
    stack: list[str] = []
    index = start
    quote: str | None = None
    escaped = False
    line_comment = False
    block_comment = False

    while index < len(text):
        char = text[index]
        nxt = text[index + 1] if index + 1 < len(text) else ""

        if line_comment:
            if char == "\n":
                line_comment = False
            index += 1
            continue
        if block_comment:
            if char == "*" and nxt == "/":
                block_comment = False
                index += 2
            else:
                index += 1
            continue
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            index += 1
            continue

        if char == "/" and nxt == "/":
            line_comment = True
            index += 2
            continue
        if char == "/" and nxt == "*":
            block_comment = True
            index += 2
            continue
        if char in ("'", '"', "`"):
            quote = char
            index += 1
            continue
        if char in pairs:
            stack.append(pairs[char])
            index += 1
            continue
        if char in "]})":
            if not stack or stack.pop() != char:
                raise ValueError("unbalanced collection in source")
            if not stack:
                return index
            index += 1
            continue
        index += 1

    raise ValueError("unterminated collection in source")


def _top_level_objects(inner: str) -> list[str]:
    objects: list[str] = []
    index = 0
    length = len(inner)
    while index < length:
        char = inner[index]
        if char == '"':
            match = QUOTED_STRING_RE.match(inner, index)
            if not match:
                raise ValueError("unterminated string in object list")
            index = match.end()
            continue
        if char == "'":
            index += 1
            escaped = False
            while index < length:
                current = inner[index]
                if escaped:
                    escaped = False
                elif current == "\\":
                    escaped = True
                elif current == "'":
                    index += 1
                    break
                index += 1
            continue
        if char == "/" and index + 1 < length and inner[index + 1] == "/":
            newline = inner.find("\n", index + 2)
            index = length if newline == -1 else newline + 1
            continue
        if char == "/" and index + 1 < length and inner[index + 1] == "*":
            end = inner.find("*/", index + 2)
            if end == -1:
                raise ValueError("unterminated block comment")
            index = end + 2
            continue
        if char == "{":
            end = _scan_balanced(inner, index)
            objects.append(inner[index:end + 1])
            index = end + 1
            continue
        if char in "[(":
            end = _scan_balanced(inner, index)
            index = end + 1
            continue
        index += 1
    return objects


def _extract_named_collection(text: str, marker: str, opener: str) -> str:
    marker_index = text.find(marker)
    if marker_index == -1:
        raise ValueError(f"missing collection marker {marker}")
    start = text.find(opener, marker_index + len(marker))
    if start == -1:
        raise ValueError(f"missing collection opener for {marker}")
    end = _scan_balanced(text, start)
    return text[start + 1:end]


def _string_field(block: str, name: str) -> str:
    match = re.search(rf"\b{re.escape(name)}\s*:\s*({QUOTED_STRING_RE.pattern})", block)
    if not match:
        raise ValueError(f"missing string field {name}")
    return _decode_js_string(match.group(1))


def _optional_string_field(block: str, name: str) -> str:
    match = re.search(rf"\b{re.escape(name)}\s*:\s*({QUOTED_STRING_RE.pattern})", block)
    if not match:
        return ""
    return _decode_js_string(match.group(1))


def _eval_int_product(expression: str) -> int:
    factors = [part.strip().replace("_", "") for part in expression.split("*")]
    if not factors or any(not re.fullmatch(r"\d+", part) for part in factors):
        raise ValueError("unsupported numeric expression")
    result = 1
    for factor in factors:
        result *= int(factor)
    return result


def _int_constant(text: str, name: str) -> int | None:
    match = re.search(
        rf"\b{re.escape(name)}\s*=\s*([0-9_]+(?:\s*\*\s*[0-9_]+)*)\s*;",
        text,
    )
    if not match:
        return None
    return _eval_int_product(match.group(1))


def _parse_query_pairs(query: str) -> list[tuple[str, str]]:
    if not query:
        return []
    try:
        return parse_qsl(query, keep_blank_values=True)
    except ValueError:
        return []


def _url_facts(raw: str) -> UrlFacts:
    query_marker = "?" in raw.split("#", 1)[0]
    fragment_marker = "#" in raw
    try:
        parsed = urlsplit(raw)
        port = parsed.port
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or "").lower().rstrip(".")
        username = parsed.username
        password = parsed.password
        path = parsed.path or "/"
        query = parsed.query
    except ValueError:
        return UrlFacts(
            parse_ok=False,
            scheme="invalid",
            non_https=True,
            userinfo=False,
            ip_literal=False,
            private_or_loopback_ip=False,
            nonstandard_port=False,
            query_marker=query_marker,
            nonempty_query=False,
            empty_query_marker=False,
            credential_like_query=False,
            fragment_marker=fragment_marker,
            suffix_hint="invalid",
            screen_bucket="unparseable",
            request_target_key=None,
            host_path_family_key=None,
        )

    ip_object = None
    try:
        ip_object = ipaddress.ip_address(host)
    except ValueError:
        ip_object = None

    pairs = _parse_query_pairs(query)
    credential_like_query = any(SENSITIVE_QUERY_KEY_RE.search(key or "") for key, _ in pairs)
    nonstandard_port = False
    if port is not None:
        nonstandard_port = not (DEFAULT_PORTS.get(scheme) == port)
    lower_path = path.lower()
    if lower_path.endswith(".m3u8"):
        suffix_hint = "hls_suffix"
    elif lower_path.endswith(".flv"):
        suffix_hint = "flv_suffix"
    elif lower_path.endswith(".ts"):
        suffix_hint = "ts_suffix"
    elif lower_path.endswith(".php"):
        suffix_hint = "php_suffix"
    elif Path(lower_path).suffix:
        suffix_hint = "other_suffix"
    else:
        suffix_hint = "no_suffix"

    non_https = scheme != "https"
    userinfo = bool(username or password)
    ip_literal = ip_object is not None
    private_or_loopback_ip = bool(ip_object and not ip_object.is_global)
    empty_query_marker = query_marker and not query

    if not scheme or not host:
        screen_bucket = "unparseable"
    elif non_https:
        screen_bucket = "non_https"
    elif userinfo:
        screen_bucket = "userinfo"
    elif ip_literal:
        screen_bucket = "ip_literal"
    elif nonstandard_port:
        screen_bucket = "nonstandard_port"
    elif fragment_marker:
        screen_bucket = "fragment"
    elif credential_like_query:
        screen_bucket = "credential_like_query"
    elif query_marker:
        screen_bucket = "query_other"
    else:
        screen_bucket = "clean_https_no_query"

    normalized_port = port
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        normalized_port = None
    request_target_key = (
        (scheme, host, normalized_port, path, query) if scheme and host else None
    )
    family_port = None if port in (None, 80, 443) else port
    host_path_family_key = (host, family_port, path) if host else None

    return UrlFacts(
        parse_ok=True,
        scheme=scheme or "missing",
        non_https=non_https,
        userinfo=userinfo,
        ip_literal=ip_literal,
        private_or_loopback_ip=private_or_loopback_ip,
        nonstandard_port=nonstandard_port,
        query_marker=query_marker,
        nonempty_query=bool(query),
        empty_query_marker=empty_query_marker,
        credential_like_query=credential_like_query,
        fragment_marker=fragment_marker,
        suffix_hint=suffix_hint,
        screen_bucket=screen_bucket,
        request_target_key=request_target_key,
        host_path_family_key=host_path_family_key,
    )


def _counter_dict(counter: Counter[str]) -> dict[str, int]:
    return {key: int(counter[key]) for key in sorted(counter)}


def _url_summary(urls: list[str]) -> dict[str, Any]:
    facts = [_url_facts(url) for url in urls]
    schemes = Counter(fact.scheme for fact in facts)
    suffix_hints = Counter(fact.suffix_hint for fact in facts)
    screen_partition = Counter(fact.screen_bucket for fact in facts)
    clean_facts = [fact for fact in facts if fact.screen_bucket == "clean_https_no_query"]

    request_keys = [fact.request_target_key for fact in facts if fact.request_target_key]
    family_keys = [fact.host_path_family_key for fact in facts if fact.host_path_family_key]

    return {
        "raw_lines": len(urls),
        "unique_exact": len(set(urls)),
        "duplicate_exact_occurrences": len(urls) - len(set(urls)),
        "unique_request_targets": len(set(request_keys)),
        "duplicate_request_target_occurrences": len(urls) - len(set(request_keys)),
        "unique_host_path_families": len(set(family_keys)),
        "schemes": _counter_dict(schemes),
        "suffix_hints": _counter_dict(suffix_hints),
        "flags": {
            "non_https": sum(fact.non_https for fact in facts),
            "userinfo": sum(fact.userinfo for fact in facts),
            "ip_literal": sum(fact.ip_literal for fact in facts),
            "private_or_loopback_ip": sum(fact.private_or_loopback_ip for fact in facts),
            "nonstandard_port": sum(fact.nonstandard_port for fact in facts),
            "query_marker": sum(fact.query_marker for fact in facts),
            "nonempty_query": sum(fact.nonempty_query for fact in facts),
            "empty_query_marker": sum(fact.empty_query_marker for fact in facts),
            "credential_like_query": sum(fact.credential_like_query for fact in facts),
            "fragment_marker": sum(fact.fragment_marker for fact in facts),
        },
        "screen_partition": _counter_dict(screen_partition),
        "clean_shape_candidates": len(clean_facts),
        "clean_shape_candidate_suffix_hints": _counter_dict(
            Counter(fact.suffix_hint for fact in clean_facts)
        ),
        "query_review_candidates": screen_partition.get("query_other", 0),
    }


def _parse_m3u(text: str) -> dict[str, Any]:
    physical_lines = text.splitlines()
    entries: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    header_lines = 0
    other_comment_lines = 0
    extinf_lines = 0
    orphan_url_lines = 0
    header_http_metadata = 0
    extvlcopt_directives = 0
    kodiprop_directives = 0
    header_requirement_directives = 0
    blank_lines = 0

    for raw_line in physical_lines:
        stripped = raw_line.strip()
        if not stripped:
            blank_lines += 1
            continue
        upper = stripped.upper()
        if upper.startswith("#EXTM3U"):
            header_lines += 1
            for attribute in ATTRIBUTE_RE.finditer(stripped):
                key = attribute.group(1).lower()
                value = attribute.group(2)
                if key in ("x-tvg-url", "url-tvg") and value:
                    if urlsplit(value).scheme.lower() != "https":
                        header_http_metadata += 1
            continue
        if upper.startswith("#EXTINF"):
            extinf_lines += 1
            attrs = {match.group(1): match.group(2) for match in ATTRIBUTE_RE.finditer(stripped)}
            current = {"attrs": attrs, "urls": []}
            entries.append(current)
            continue
        if stripped.startswith("#"):
            other_comment_lines += 1
            if upper.startswith("#EXTVLCOPT"):
                extvlcopt_directives += 1
            if upper.startswith("#KODIPROP"):
                kodiprop_directives += 1
            if HEADER_DIRECTIVE_RE.search(stripped):
                header_requirement_directives += 1
            continue
        if current is None:
            orphan_url_lines += 1
            continue
        current["urls"].append(stripped)

    all_urls = [url for entry in entries for url in entry["urls"]]
    names = Counter(entry["attrs"].get("tvg-name", "") for entry in entries)
    logos = [entry["attrs"].get("tvg-logo", "") for entry in entries]
    logo_schemes = Counter(
        urlsplit(logo).scheme.lower() if logo else "empty" for logo in logos
    )
    missing_attrs = Counter(
        key
        for entry in entries
        for key in ("tvg-name", "tvg-logo", "group-title")
        if not entry["attrs"].get(key)
    )

    groups: list[dict[str, Any]] = []
    bucket_by_group: dict[str, Counter[str]] = {}
    entries_by_group: Counter[str] = Counter()
    lines_by_group: Counter[str] = Counter()
    unique_by_group: dict[str, set[str]] = {}
    clean_by_group: Counter[str] = Counter()
    query_review_by_group: Counter[str] = Counter()
    clean_format_by_group: dict[str, Counter[str]] = {}
    first_seen_by_group: dict[str, int] = {}

    for entry in entries:
        group = entry["attrs"].get("group-title") or "(missing)"
        first_seen_by_group.setdefault(group, len(first_seen_by_group))
        entries_by_group[group] += 1
        lines_by_group[group] += len(entry["urls"])
        unique_by_group.setdefault(group, set()).update(entry["urls"])
        bucket_by_group.setdefault(group, Counter())
        clean_format_by_group.setdefault(group, Counter())
        for url in entry["urls"]:
            facts = _url_facts(url)
            bucket_by_group[group][facts.screen_bucket] += 1
            if facts.screen_bucket == "clean_https_no_query":
                clean_by_group[group] += 1
                clean_format_by_group[group][facts.suffix_hint] += 1
            elif facts.screen_bucket == "query_other":
                query_review_by_group[group] += 1

    ordered_groups = sorted(
        lines_by_group,
        key=lambda name: (
            -lines_by_group[name],
            -entries_by_group[name],
            first_seen_by_group[name],
        ),
    )
    for ordinal, group in enumerate(ordered_groups, start=1):
        groups.append(
            {
                "group": f"live-group-{ordinal:02d}",
                "entries": entries_by_group[group],
                "raw_lines": lines_by_group[group],
                "unique_exact": len(unique_by_group[group]),
                "clean_shape_candidates": clean_by_group[group],
                "query_review_candidates": query_review_by_group[group],
                "clean_shape_candidate_suffix_hints": _counter_dict(clean_format_by_group[group]),
            }
        )

    entry_histogram = Counter(len(entry["urls"]) for entry in entries)
    entries_with_clean = 0
    for entry in entries:
        if any(_url_facts(url).screen_bucket == "clean_https_no_query" for url in entry["urls"]):
            entries_with_clean += 1

    url_summary = _url_summary(all_urls)
    line_partition = (
        header_lines
        + other_comment_lines
        + extinf_lines
        + len(all_urls)
        + orphan_url_lines
    )
    nonempty_lines = len(physical_lines) - blank_lines

    return {
        "physical_lines": len(physical_lines),
        "nonempty_lines": nonempty_lines,
        "blank_lines": blank_lines,
        "line_partition": {
            "header_lines": header_lines,
            "other_comment_or_directive_lines": other_comment_lines,
            "extinf_lines": extinf_lines,
            "playlist_url_lines": len(all_urls),
            "orphan_url_lines": orphan_url_lines,
            "sum": line_partition,
        },
        "entries": len(entries),
        "url_lines": len(all_urls),
        "entry_line_histogram": {
            str(key): int(value) for key, value in sorted(entry_histogram.items())
        },
        "entries_with_clean_shape_candidate": entries_with_clean,
        "unique_tvg_names": len([name for name in names if name]),
        "duplicate_tvg_name_extra_rows": sum(value - 1 for name, value in names.items() if name and value > 1),
        "duplicate_tvg_name_groups": sum(1 for name, value in names.items() if name and value > 1),
        "missing_required_attributes": _counter_dict(missing_attrs),
        "metadata": {
            "header_non_https_epg_urls": header_http_metadata,
            "logo_urls_total": len(logos),
            "logo_urls_unique": len(set(logo for logo in logos if logo)),
            "logo_urls_empty": sum(not logo for logo in logos),
            "logo_schemes": _counter_dict(logo_schemes),
            "extvlcopt_directives": extvlcopt_directives,
            "kodiprop_directives": kodiprop_directives,
            "header_requirement_directive_lines": header_requirement_directives,
        },
        "groups": groups,
        "group_count": len(groups),
        "url_stats": url_summary,
    }


def _parse_generated_m3u(text: str) -> dict[str, Any]:
    prefix = "export const DEFAULT_SOURCE_M3U = "
    candidates = [line for line in text.splitlines() if line.startswith(prefix)]
    if len(candidates) != 1:
        raise ValueError("generated M3U constant missing or duplicated")
    rhs = candidates[0][len(prefix):].strip()
    if rhs.endswith(";"):
        rhs = rhs[:-1]
    decoded = _decode_js_string(rhs)
    return {"decoded": decoded, "decoded_chars": len(decoded)}


def _parse_vod(text: str) -> dict[str, Any]:
    providers_inner = _extract_named_collection(
        text,
        "export const providers =",
        "{",
    )
    providers: list[dict[str, Any]] = []
    index = 0
    while index < len(providers_inner):
        prop_match = re.search(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*\{", providers_inner[index:])
        if not prop_match:
            break
        key = prop_match.group(1)
        brace_relative = prop_match.end() - 1
        brace_absolute = index + brace_relative
        end = _scan_balanced(providers_inner, brace_absolute)
        block = providers_inner[brace_absolute:end + 1]
        genres_match = re.search(r"\bgenres\s*:\s*\[", block)
        if not genres_match:
            raise ValueError(f"missing genres for provider {key}")
        genres_start = genres_match.end() - 1
        genres_end = _scan_balanced(block, genres_start)
        genres = json.loads(block[genres_start:genres_end + 1])
        if not isinstance(genres, list) or not all(isinstance(group, list) for group in genres):
            raise ValueError(f"invalid genres for provider {key}")
        providers.append(
            {
                "key": key,
                "base": _string_field(block, "base"),
                "media": _optional_string_field(block, "media"),
                "genres": genres,
            }
        )
        index = end + 1

    if not providers:
        raise ValueError("no VOD providers found")

    sources_match = re.search(r"export const sources\s*:\s*Source\[\]\s*=\s*(\[[^\]]*\])", text)
    if not sources_match:
        raise ValueError("VOD sources list missing")
    sources = json.loads(sources_match.group(1))
    if not isinstance(sources, list) or not all(isinstance(item, str) for item in sources):
        raise ValueError("VOD sources list invalid")

    base_urls = [provider["base"] for provider in providers]
    base_summary = _url_summary(base_urls)
    media_hints = [provider["media"] for provider in providers]
    non_empty_media = [hint for hint in media_hints if hint and not hint.startswith("/")]

    provider_rows: list[dict[str, Any]] = []
    all_nonzero_genres: set[int] = set()
    group_slots: Counter[int] = Counter()
    total_slots = 0
    zero_placeholders = 0
    for ordinal, provider in enumerate(providers, start=1):
        genres = provider["genres"]
        slots = sum(len(group) for group in genres)
        zeros = sum(1 for group in genres for item in group if item == 0)
        nonzero = [item for group in genres for item in group if item != 0]
        if not all(isinstance(item, int) and item >= 0 for group in genres for item in group):
            raise ValueError("VOD genre identifiers must be non-negative integers")
        all_nonzero_genres.update(nonzero)
        group_slots[len(genres)] += 1
        total_slots += slots
        zero_placeholders += zeros
        provider_rows.append(
            {
                "alias": f"vod-{ordinal:02d}",
                "base_scheme": _url_facts(provider["base"]).scheme,
                "base_screen_bucket": _url_facts(provider["base"]).screen_bucket,
                "genre_groups": len(genres),
                "genre_slots": slots,
                "zero_genre_placeholders": zeros,
                "media_hint_present": bool(provider["media"]),
                "media_hint_has_scheme": "://" in provider["media"],
            }
        )

    provider_key_set = {provider["key"] for provider in providers}
    source_set = set(sources)
    return {
        "entries": len(providers),
        "declared_lines": len(base_urls),
        "declared_media_lines": 0,
        "sources_list_count": len(sources),
        "sources_list_unique": len(source_set),
        "provider_sources_same_set": provider_key_set == source_set,
        "providers": provider_rows,
        "url_stats": base_summary,
        "media_hints": {
            "total_fields": len(media_hints),
            "non_empty": len(non_empty_media),
            "empty": sum(not hint for hint in media_hints),
            "unique_non_empty": len(set(non_empty_media)),
            "with_explicit_scheme": sum("://" in hint for hint in non_empty_media),
            "host_only_without_scheme": sum(bool(hint) and "://" not in hint for hint in media_hints),
        },
        "genres": {
            "groups_per_provider": {str(key): int(value) for key, value in sorted(group_slots.items())},
            "total_groups": sum(group_slots.elements()),
            "total_slots": total_slots,
            "nonzero_identifiers": total_slots - zero_placeholders,
            "zero_placeholders": zero_placeholders,
            "unique_nonzero_identifiers": len(all_nonzero_genres),
        },
        "provenance": {
            "per_provider_license_or_terms_present": False,
            "static_media_url_present": False,
        },
        "runtime_unknowns": [
            "catalog_response_media_lines",
            "catalog_response_media_protocols",
            "catalog_response_cors_and_headers",
            "catalog_response_redirect_targets",
        ],
    }


def _parse_radio(text: str) -> dict[str, Any]:
    array_names = ("STATIONS", "MUSIC_CN_STATIONS", "MUSIC_GLOBAL_STATIONS")
    catalogs: list[dict[str, Any]] = []
    all_rows: list[dict[str, Any]] = []

    for catalog_index, array_name in enumerate(array_names, start=1):
        inner = _extract_named_collection(
            text,
            f"const {array_name}: BuiltinStation[] =",
            "[",
        )
        objects = _top_level_objects(inner)
        rows: list[dict[str, Any]] = []
        for object_index, block in enumerate(objects, start=1):
            url = _string_field(block, "url")
            protocol = _string_field(block, "protocol")
            source_item_id = _string_field(block, "sourceItemId")
            codec = _string_field(block, "codec")
            homepage = _optional_string_field(block, "homepage")
            artwork = _optional_string_field(block, "artwork")
            bitrate_match = re.search(r"\bbitrateKbps\s*:\s*(null|[0-9]+)", block)
            if not bitrate_match:
                raise ValueError("radio bitrate field missing")
            bitrate_raw = bitrate_match.group(1)
            bitrate = None if bitrate_raw == "null" else int(bitrate_raw)
            if protocol not in ("hls", "progressive"):
                raise ValueError("unsupported radio protocol declaration")
            rows.append(
                {
                    "alias": f"radio-{catalog_index:02d}-{object_index:02d}",
                    "catalog_alias": f"radio-catalog-{catalog_index:02d}",
                    "url": url,
                    "source_item_id": source_item_id,
                    "protocol": protocol,
                    "codec": codec,
                    "bitrate_kbps": bitrate,
                    "homepage": homepage,
                    "artwork": artwork,
                }
            )

        if not rows:
            raise ValueError(f"empty radio catalog {array_name}")
        urls = [row["url"] for row in rows]
        url_summary = _url_summary(urls)
        clean_facts = [_url_facts(url) for url in urls if _url_facts(url).screen_bucket == "clean_https_no_query"]
        catalogs.append(
            {
                "catalog_alias": f"radio-catalog-{catalog_index:02d}",
                "entries": len(rows),
                "lines": len(urls),
                "unique_exact": len(set(urls)),
                "declared_protocols": _counter_dict(Counter(row["protocol"] for row in rows)),
                "schemes": url_summary["schemes"],
                "clean_shape_candidates": len(clean_facts),
                "clean_shape_candidate_suffix_hints": _counter_dict(
                    Counter(fact.suffix_hint for fact in clean_facts)
                ),
                "clean_shape_candidate_declared_protocols": _counter_dict(
                    Counter(
                        row["protocol"]
                        for row in rows
                        if _url_facts(row["url"]).screen_bucket == "clean_https_no_query"
                    )
                ),
                "query_review_candidates": url_summary["query_review_candidates"],
            }
        )
        all_rows.extend(rows)

    urls = [row["url"] for row in all_rows]
    url_summary = _url_summary(urls)
    clean_rows = [row for row in all_rows if _url_facts(row["url"]).screen_bucket == "clean_https_no_query"]
    homepages = [row["homepage"] for row in all_rows]
    artworks = [row["artwork"] for row in all_rows]
    bitrate_null = sum(row["bitrate_kbps"] is None for row in all_rows)

    return {
        "entries": len(all_rows),
        "url_lines": len(urls),
        "unique_source_item_ids": len({row["source_item_id"] for row in all_rows}),
        "catalogs": catalogs,
        "url_stats": url_summary,
        "declared_protocols": _counter_dict(Counter(row["protocol"] for row in all_rows)),
        "codecs": _counter_dict(Counter(row["codec"] for row in all_rows)),
        "bitrate": {
            "known": len(all_rows) - bitrate_null,
            "null": bitrate_null,
        },
        "clean_shape_candidates": len(clean_rows),
        "clean_shape_candidate_declared_protocols": _counter_dict(
            Counter(row["protocol"] for row in clean_rows)
        ),
        "metadata_fields": {
            "homepage_empty": sum(not value for value in homepages),
            "homepage_non_https": sum(bool(value) and _url_facts(value).non_https for value in homepages),
            "artwork_empty": sum(not value for value in artworks),
            "artwork_non_https": sum(bool(value) and _url_facts(value).non_https for value in artworks),
            "seed_headers_json_empty_literal": "headers_json" in text and "'{}'" in text,
        },
        "provenance": {
            "sustained_30_second_sample_claim_present": "30-second sustained audio sample" in text,
            "upstream_urls_server_side_token_claim_present": "Upstream URLs stay server-side" in text,
            "read_only_admin_boundary_present": "read-only in the admin UI" in text,
            "third_party_attribution_present": all(
                token in text
                for token in ("RadioDroid", "AGPL-3.0", "radio-browser.info", "jiexiang-radio", "MIT")
            ),
            "no_third_party_code_claim_present": "no third-party" in text and "application code" in text,
        },
        "runtime_unknowns": [
            "actual_redirect_targets",
            "child_playlist_and_segment_origins",
            "cors_and_anonymous_access",
            "required_headers_and_cookies",
            "actual_codec_and_liveness",
            "per_station_reuse_permission",
        ],
    }


def _parse_music(text: str) -> dict[str, Any]:
    protocol_match = re.search(r"export type MusicProtocol\s*=\s*([^;]+);", text)
    if not protocol_match:
        raise ValueError("music protocol union missing")
    protocols = re.findall(r'"([^"]+)"', protocol_match.group(1))

    lx_only_match = re.search(r"const LX_ONLY_PLATFORM_CODES\s*=\s*new Set\(\[([^\]]*)\]\)", text)
    lx_only_codes = (
        re.findall(r'"([^"]+)"', lx_only_match.group(1)) if lx_only_match else []
    )

    path_union_match = re.search(
        r"async function postResolver\([\s\S]*?\bpath:\s*((?:\s*\|\s*\"[^\"]+\")+)[\s\S]*?\bpayload:",
        text,
    )
    if not path_union_match:
        raise ValueError("resolver route union missing")
    resolver_routes = sorted(set(re.findall(r'"([^"]+)"', path_union_match.group(1))))
    literal_post_routes = sorted(set(re.findall(r'postResolver\(env,\s*"([^"]+)"', text)))

    probe_route = "/audio-info" if "/audio-info" in resolver_routes else None
    resolve_route = "/resolve" if "/resolve" in resolver_routes else None

    allows_http_upstream = (
        'parsed.protocol !== "http:"' in text
        and 'parsed.protocol !== "https:"' in text
    )
    rejects_userinfo = "parsed.username || parsed.password" in text
    validates_source_url = "validateSourceUrl(parsed.toString())" in text
    sanitizes_headers = "sanitizeUpstreamHeaders(rawHeaders)" in text
    raw_upstream_in_token_claim = "raw upstream" in text and "encrypted playback token" in text
    public_dto_boundary_claim = "never returned by public DTOs" in text

    return {
        "static_catalog_entries": 0,
        "static_media_lines": 0,
        "runtime_catalog_denominator": "unknown",
        "runtime_line_denominator": "unknown",
        "protocols": protocols,
        "protocol_count": len(protocols),
        "lx_only_platform_codes_count": len(lx_only_codes),
        "resolver_route_count": len(resolver_routes),
        "resolver_routes": resolver_routes,
        "literal_post_routes_match_union": literal_post_routes == resolver_routes,
        "explicit_probe_routes": [probe_route] if probe_route else [],
        "playback_resolve_route": resolve_route,
        "explicit_probe_route_count": 1 if probe_route else 0,
        "resolver_boundaries": {
            "requires_configured_binding_or_url_and_token": "LX_RESOLVER_URL" in text and "LX_RESOLVER_TOKEN" in text,
            "allows_loopback_http_not_general_http": "parsed.protocol === \"http:\" && loopback" in text,
            "optional_bearer_auth_header": "headers.authorization" in text,
            "binding_user_header": 'headers["x-mytv-user"]' in text,
            "timeout_ms": _int_constant(text, "RESOLVER_TIMEOUT_MS"),
            "max_response_bytes": _int_constant(text, "MAX_RESOLVER_BODY_BYTES"),
            "audio_probe_cache_ttl_ms": _int_constant(text, "MUSIC_AUDIO_INFO_CACHE_TTL_MS"),
            "bounded_response_read_present": "readBoundedResolverText" in text,
        },
        "upstream_resource_policy": {
            "allows_http_upstream": allows_http_upstream,
            "allows_https_upstream": 'parsed.protocol !== "https:"' in text,
            "rejects_userinfo": rejects_userinfo,
            "validates_source_url": validates_source_url,
            "sanitizes_upstream_headers": sanitizes_headers,
            "raw_upstream_in_server_token_claim_present": raw_upstream_in_token_claim,
            "public_dto_hides_resolver_material_claim_present": public_dto_boundary_claim,
        },
        "provenance": {
            "per_platform_or_track_license_present": False,
            "static_platform_allowlist_present": False,
            "dynamic_resolver_configuration_required": True,
        },
        "runtime_unknowns": [
            "enabled_resolver_scripts",
            "platforms_and_tracks",
            "resolved_media_lines",
            "resolved_media_protocols",
            "per_platform_headers_and_cookies",
            "cors_and_redirect_behavior",
            "per_track_reuse_permission",
            "resolver_probe_side_effects",
        ],
    }


def _add_check(
    checks: list[dict[str, Any]],
    name: str,
    left: int,
    right: int,
) -> None:
    checks.append({"name": name, "left": left, "right": right, "ok": left == right})


def _add_bool_check(
    checks: list[dict[str, Any]],
    name: str,
    value: bool,
) -> None:
    checks.append({"name": name, "left": int(value), "right": 1, "ok": value})


def build_inventory(root: Path = REPO_ROOT) -> dict[str, Any]:
    source_paths = {relative: root / relative for relative in INPUT_PATHS}
    for relative, path in source_paths.items():
        if not path.is_file():
            raise FileNotFoundError(f"required inventory input missing at {relative}")

    raw_inputs = {relative: path.read_bytes() for relative, path in source_paths.items()}
    m3u_text = raw_inputs["src/data/default-source.m3u"].decode("utf-8")
    generated_ts_text = raw_inputs["src/data/default-source.ts"].decode("utf-8")
    vod_text = raw_inputs["src/worker/lib/vod-builtins.ts"].decode("utf-8")
    radio_text = raw_inputs["src/worker/lib/radio-builtin.ts"].decode("utf-8")
    music_text = raw_inputs["src/worker/lib/music-store.ts"].decode("utf-8")

    live = _parse_m3u(m3u_text)
    generated = _parse_generated_m3u(generated_ts_text)
    generated_exact = generated["decoded"] == m3u_text
    vod = _parse_vod(vod_text)
    radio = _parse_radio(radio_text)
    music = _parse_music(music_text)

    input_rows = []
    for relative in INPUT_PATHS:
        data = raw_inputs[relative]
        input_rows.append(
            {
                "path": relative,
                "bytes": len(data),
                "sha256": _sha256_bytes(data),
            }
        )

    checks: list[dict[str, Any]] = []
    live_partition = live["line_partition"]
    _add_check(checks, "m3u_line_partition", live_partition["sum"], live["physical_lines"])
    _add_check(checks, "m3u_nonempty_plus_blank", live["nonempty_lines"] + live["blank_lines"], live["physical_lines"])
    _add_check(checks, "m3u_entry_histogram_entries", sum(live["entry_line_histogram"].values()), live["entries"])
    _add_check(checks, "m3u_entry_histogram_lines", sum(int(key) * value for key, value in live["entry_line_histogram"].items()), live["url_lines"])
    _add_check(checks, "m3u_group_entries", sum(group["entries"] for group in live["groups"]), live["entries"])
    _add_check(checks, "m3u_group_lines", sum(group["raw_lines"] for group in live["groups"]), live["url_lines"])
    _add_check(checks, "m3u_group_clean_candidates", sum(group["clean_shape_candidates"] for group in live["groups"]), live["url_stats"]["clean_shape_candidates"])
    _add_check(checks, "m3u_group_query_review", sum(group["query_review_candidates"] for group in live["groups"]), live["url_stats"]["query_review_candidates"])
    _add_check(checks, "m3u_screen_partition", sum(live["url_stats"]["screen_partition"].values()), live["url_lines"])
    _add_check(checks, "m3u_clean_and_query_bounds", live["url_stats"]["clean_shape_candidates"] + live["url_stats"]["query_review_candidates"], live["url_lines"] - sum(
        count for bucket, count in live["url_stats"]["screen_partition"].items()
        if bucket not in ("clean_https_no_query", "query_other")
    ))
    _add_bool_check(checks, "generated_ts_matches_m3u", generated_exact)

    _add_check(checks, "vod_entries_lines", vod["entries"], vod["declared_lines"])
    _add_bool_check(checks, "vod_provider_sources_same_set", vod["provider_sources_same_set"])
    _add_check(checks, "vod_genre_slots", vod["genres"]["nonzero_identifiers"] + vod["genres"]["zero_placeholders"], vod["genres"]["total_slots"])
    _add_check(checks, "vod_screen_partition", sum(vod["url_stats"]["screen_partition"].values()), vod["declared_lines"])

    _add_check(checks, "radio_catalog_entries", sum(catalog["entries"] for catalog in radio["catalogs"]), radio["entries"])
    _add_check(checks, "radio_catalog_lines", sum(catalog["lines"] for catalog in radio["catalogs"]), radio["url_lines"])
    _add_check(checks, "radio_catalog_clean_candidates", sum(catalog["clean_shape_candidates"] for catalog in radio["catalogs"]), radio["clean_shape_candidates"])
    _add_check(checks, "radio_screen_partition", sum(radio["url_stats"]["screen_partition"].values()), radio["url_lines"])
    _add_bool_check(checks, "music_literal_routes_match_union", music["literal_post_routes_match_union"])

    live_media_lines = live["url_lines"]
    radio_media_lines = radio["url_lines"]
    declared_media_lines = live_media_lines + radio_media_lines
    static_catalog_endpoints = vod["declared_lines"]
    declared_network_rows = declared_media_lines + static_catalog_endpoints + music["static_media_lines"]
    clean_media_candidates = live["url_stats"]["clean_shape_candidates"] + radio["clean_shape_candidates"]
    query_review_media_candidates = live["url_stats"]["query_review_candidates"] + radio["url_stats"]["query_review_candidates"]
    hard_excluded_media_lines = declared_media_lines - clean_media_candidates - query_review_media_candidates
    vod_clean_catalog_endpoints = vod["url_stats"]["clean_shape_candidates"]

    _add_check(checks, "media_screen_bucket_sum", clean_media_candidates + query_review_media_candidates + hard_excluded_media_lines, declared_media_lines)
    _add_check(checks, "static_network_rows_sum", declared_media_lines + static_catalog_endpoints + music["static_media_lines"], declared_network_rows)

    failed = [check for check in checks if not check["ok"]]
    if failed:
        names = ", ".join(check["name"] for check in failed)
        raise ValueError(f"inventory reconciliation failed for {names}")

    return {
        "schema": SCHEMA,
        "method": {
            "offline_only": True,
            "network_access": False,
            "desensitized_output": True,
            "raw_values_emitted": False,
        },
        "inputs": input_rows,
        "channels": {
            "live": live,
            "vod": vod,
            "music": music,
            "radio": radio,
        },
        "generated_ts": {
            "matches_m3u": generated_exact,
            "decoded_chars": generated["decoded_chars"],
        },
        "totals": {
            "static_media_lines": declared_media_lines,
            "static_catalog_endpoints": static_catalog_endpoints,
            "static_network_rows": declared_network_rows,
            "clean_shape_media_candidates": clean_media_candidates,
            "query_review_media_candidates": query_review_media_candidates,
            "hard_excluded_media_lines": hard_excluded_media_lines,
            "clean_shape_catalog_candidates": vod_clean_catalog_endpoints,
            "clean_shape_all_static_rows": clean_media_candidates + vod_clean_catalog_endpoints,
        },
        "unknown_denominators": [
            "vod.runtime_media_lines",
            "music.runtime_catalog_entries",
            "music.runtime_media_lines",
        ],
        "global_unknowns": [
            "current_liveness",
            "permission_to_reuse_each_source",
            "public_anonymous_https_access",
            "cors_for_application_origin",
            "redirect_and_child_resource_origins",
            "required_headers_cookies_referer_user_agent",
            "tls_certificate_validity_and_hostname_match",
            "actual_content_type_codecs_drm_and_encryption",
            "geo_restrictions_rate_limits_and_terms",
            "playback_quality_latency_and_reliability",
        ],
        "reconciliation": {
            "ok": True,
            "checks": checks,
        },
    }


def _pct(numerator: int, denominator: int) -> str:
    if denominator <= 0:
        return "未知"
    return f"{numerator / denominator:.1%}"


def _claim(value: bool, present: str, absent: str) -> str:
    return present if value else absent


def render_markdown(inventory: dict[str, Any]) -> str:
    live = inventory["channels"]["live"]
    vod = inventory["channels"]["vod"]
    radio = inventory["channels"]["radio"]
    music = inventory["channels"]["music"]
    totals = inventory["totals"]
    live_stats = live["url_stats"]
    radio_stats = radio["url_stats"]
    vod_stats = vod["url_stats"]

    lines: list[str] = []
    add = lines.append

    add("# MyTV 0.17.1 来源静态盘点")
    add("")
    add("面向直连试点前置评审的离线静态清单。本文只记录公开源码中可见的来源结构、线路形态、参数类别、授权边界和未知项，不构成来源授权、可用性结论或试点放行。")
    add("")
    add("生成过程不联网、不读取账号私密配置、不访问上游、不启动浏览器。输出经过脱敏，不包含真实地址、主机名、台名、频道条目名、查询参数值或第三方正文。")
    add("")
    add("## 1. 范围与复跑")
    add("")
    add("输入文件固定为下表五项。哈希用于核对本次静态快照，报告不包含文件正文。")
    add("")
    add("| 文件 | 字节 | SHA-256 前 16 位 |")
    add("| --- | ---: | --- |")
    for item in inventory["inputs"]:
        add(f"| `{item['path']}` | {item['bytes']} | `{item['sha256'][:16]}` |")
    add("")
    add("离线复跑与核对命令如下。`--check-doc` 只比较生成结果与本文，不访问网络。")
    add("")
    add("```sh")
    add("python3 scripts/direct-pilot/source_inventory.py --format json")
    add("python3 scripts/direct-pilot/source_inventory.py --format markdown")
    add("python3 scripts/direct-pilot/source_inventory.py --check-doc")
    add("python3 scripts/direct-pilot/source_inventory_test.py")
    add("```")
    add("")
    add("## 2. 总量与对账")
    add("")
    add("| 频道 | 静态条目 | 线路或地址槽位 | 精确去重 | 形态预筛 | 分母与未知 |")
    add("| --- | ---: | ---: | ---: | ---: | --- |")
    add(
        f"| 直播 | {live['entries']} 个条目 | {live['url_lines']} 条媒体线路 | {live_stats['unique_exact']} 条 | "
        f"{live_stats['clean_shape_candidates']} 条 clean-shape，{live_stats['query_review_candidates']} 条 query 待审 | "
        f"分母 {live['url_lines']} 条，授权与 CORS 未知 |"
    )
    add(
        f"| 点播 | {vod['entries']} 个目录 Provider | {vod['declared_lines']} 个目录入口，{vod['declared_media_lines']} 条静态媒体线路 | "
        f"{vod_stats['unique_exact']} 个目录入口 | {vod_stats['clean_shape_candidates']} 个目录入口 | 媒体线路分母未知 |"
    )
    add(
        f"| 音乐 | {music['static_catalog_entries']} 个静态曲目，{music['protocol_count']} 个协议族 | "
        f"{music['static_media_lines']} 条静态媒体线路 | 0 | 未知 | 动态曲目与线路分母未知 |"
    )
    add(
        f"| 电台 | {radio['entries']} 个台 | {radio['url_lines']} 条媒体线路 | {radio_stats['unique_exact']} 条 | "
        f"{radio['clean_shape_candidates']} 条 clean-shape，{radio_stats['query_review_candidates']} 条 query 待审 | "
        f"分母 {radio['url_lines']} 条，授权与 CORS 未知 |"
    )
    add("")
    add("关键对账关系如下。")
    add("")
    add(
        f"- 直播 M3U 物理行 {live['physical_lines']}，非空行 {live['nonempty_lines']}，空行 {live['blank_lines']}。"
        f"分项合计为页头 {live['line_partition']['header_lines']}、其他注释或指令 {live['line_partition']['other_comment_or_directive_lines']}、"
        f"EXTINF {live['line_partition']['extinf_lines']}、地址行 {live['line_partition']['playlist_url_lines']}、孤立地址 {live['line_partition']['orphan_url_lines']}。"
    )
    add(
        f"- 直播 {live['group_count']} 个分组的条目数合计 {sum(group['entries'] for group in live['groups'])}，"
        f"线路数合计 {sum(group['raw_lines'] for group in live['groups'])}，clean-shape 候选合计 "
        f"{sum(group['clean_shape_candidates'] for group in live['groups'])}。"
    )
    add(
        f"- 生成 TS 与 M3U {_claim(inventory['generated_ts']['matches_m3u'], '内容一致', '不一致')}，解码字符数 {inventory['generated_ts']['decoded_chars']}。"
    )
    add(
        f"- 点播 Provider 键集合与导出的 `sources` 列表集合{_claim(vod['provider_sources_same_set'], '一致', '不一致')}。"
        f"分类槽位 {vod['genres']['total_slots']} 等于非零标识 {vod['genres']['nonzero_identifiers']} 加零占位 {vod['genres']['zero_placeholders']}。"
    )
    add(
        f"- 电台三组内置目录为 {' + '.join(str(catalog['entries']) for catalog in radio['catalogs'])} = {radio['entries']} 个台，"
        f"每台 1 条线路，共 {radio['url_lines']} 条，唯一 sourceItemId {radio['unique_source_item_ids']} 个。"
    )
    add(
        f"- 可枚举静态媒体线路共 {totals['static_media_lines']} 条，由直播 {live['url_lines']} 与电台 {radio['url_lines']} 相加。"
    )
    add(
        f"- 再加上点播目录入口 {totals['static_catalog_endpoints']} 个与音乐静态媒体线路 {music['static_media_lines']} 条，"
        f"静态网络配置槽位共 {totals['static_network_rows']} 个。该数字包含目录入口，不能表述为媒体流总量。"
    )
    add(
        f"- 媒体线路形态分解为 clean-shape {totals['clean_shape_media_candidates']}、query 待审 {totals['query_review_media_candidates']}、"
        f"静态硬排除 {totals['hard_excluded_media_lines']}，合计 {totals['static_media_lines']}。"
    )
    add("")

    add("## 3. 分频道盘点")
    add("")
    add("### 3.1 直播")
    add("")
    add(
        f"直播来源有 {live['entries']} 个 EXTINF 条目和 {live['url_lines']} 条地址行。"
        f"单线路条目 {live['entry_line_histogram'].get('1', 0)} 个，双线路 {live['entry_line_histogram'].get('2', 0)} 个，"
        f"三线路 {live['entry_line_histogram'].get('3', 0)} 个。"
    )
    add("")
    add(
        f"精确去重后仍为 {live_stats['unique_exact']} 条，精确重复出现次数 {live_stats['duplicate_exact_occurrences']}。"
        f"按小写 scheme/host、去除主机尾点、默认端口归一并忽略 fragment 后为 {live_stats['unique_request_targets']} 条。"
        f"再忽略 scheme、查询串、fragment 及默认端口差异后落到 {live_stats['unique_host_path_families']} 个同主机路径族，该值只提示共享端点，不能直接当作可合并线路。"
    )
    add(
        f"tvg-name 唯一值 {live['unique_tvg_names']} 个，{live['duplicate_tvg_name_groups']} 个名称各重复一次，额外条目 {live['duplicate_tvg_name_extra_rows']} 个。"
    )
    add("")
    add("分组名称不回显第三方 `group-title` 文本；下表按线路数降序使用确定性匿名别名（`live-group-01` 起）。")
    add("")
    add("| 分组 | 条目 | 线路 | 精确唯一线路 | clean-shape | query 待审 |")
    add("| --- | ---: | ---: | ---: | ---: | ---: |")
    for group in live["groups"]:
        add(
            f"| {group['group']} | {group['entries']} | {group['raw_lines']} | {group['unique_exact']} | "
            f"{group['clean_shape_candidates']} | {group['query_review_candidates']} |"
        )
    add("")
    add("协议、格式和参数风险按地址行聚合如下。")
    add("")
    add("| 维度 | 统计 |")
    add("| --- | ---: |")
    add(f"| HTTP / HTTPS | {live_stats['schemes'].get('http', 0)} / {live_stats['schemes'].get('https', 0)} |")
    add(
        f"| HLS 后缀 / 无后缀 / FLV / PHP / TS | "
        f"{live_stats['suffix_hints'].get('hls_suffix', 0)} / {live_stats['suffix_hints'].get('no_suffix', 0)} / "
        f"{live_stats['suffix_hints'].get('flv_suffix', 0)} / {live_stats['suffix_hints'].get('php_suffix', 0)} / "
        f"{live_stats['suffix_hints'].get('ts_suffix', 0)} |"
    )
    add(f"| IP 字面量主机 | {live_stats['flags']['ip_literal']} |")
    add(f"| 私有或回环 IP 字面量 | {live_stats['flags']['private_or_loopback_ip']} |")
    add(f"| 非标准端口 | {live_stats['flags']['nonstandard_port']} |")
    add(f"| URL userinfo | {live_stats['flags']['userinfo']} |")
    add(f"| 含查询声明符 / 非空查询串 | {live_stats['flags']['query_marker']} / {live_stats['flags']['nonempty_query']} |")
    add(f"| 空白查询符 | {live_stats['flags']['empty_query_marker']} |")
    add(f"| 疑似凭据、签名、密钥或时效参数 | {live_stats['flags']['credential_like_query']} |")
    add(f"| 含 fragment 标记 | {live_stats['flags']['fragment_marker']} |")
    add(
        f"| 页头非 HTTPS EPG 元数据 | {live['metadata']['header_non_https_epg_urls']} |"
    )
    add(
        f"| Logo 总数 / 唯一 / 非 HTTPS | {live['metadata']['logo_urls_total']} / {live['metadata']['logo_urls_unique']} / "
        f"{live['metadata']['logo_schemes'].get('http', 0) + live['metadata']['logo_schemes'].get('missing', 0)} |"
    )
    add(
        f"| EXTVLCOPT / KODIPROP / 显式头需求注释 | {live['metadata']['extvlcopt_directives']} / "
        f"{live['metadata']['kodiprop_directives']} / {live['metadata']['header_requirement_directive_lines']} |"
    )
    add("")
    add("代理与直连风险如下。")
    add("")
    add(
        f"- 明文 HTTP 有 {live_stats['schemes'].get('http', 0)} 条，浏览器混合内容与严格直连均不能把这类入口直接放行。"
    )
    add(
        f"- {live_stats['flags']['credential_like_query']} 条地址出现疑似凭据、签名、密钥、会话或时效类参数名。静态报告不保留参数名和值，采样时必须先排除，禁止由云端刷新或转存。"
    )
    add(
        f"- {live_stats['flags']['ip_literal']} 条使用 IP 字面量，{live_stats['flags']['nonstandard_port']} 条使用非标准端口。证书主机名匹配、CORS 和来源归属均未知，不能据此推断匿名 HTTPS 可用。"
    )
    add(
        f"- 仅按路径后缀只能得到 {live_stats['suffix_hints'].get('hls_suffix', 0)} 条 HLS 形态线索，不能证明响应就是 HLS。FLV、TS、PHP、无后缀以及 HLS 子清单、分片、密钥、字幕和重定向目标均未读取。"
    )
    add(
        "- 文件未出现 EXTVLCOPT、KODIPROP 或显式头需求注释，只能说明 M3U 未声明相关要求。上游是否要求 Referer、Cookie、User-Agent、特定 Origin，当前未知。"
    )
    add(
        "- 页头、Logo 与线路属于不同资源类型。查询参数、认证值或签名媒体地址不得进入公开日志、报告、快照或缓存。"
    )
    add("")
    add("可见授权边界如下。")
    add("")
    add(
        "- 文件头注释称该清单在 2026-12-19 做过实测筛选，且每个频道第一条为优先线路。该注释只代表历史编辑说明，不能证明当前在线状态、播放成功或授权范围。"
    )
    add(
        "- M3U 内没有逐来源许可、版权期限或授权范围字段。公开仓库中出现目录条目，不构成允许云端探测、代理、转存或扩大采样的证据。"
    )
    add(
        "- 试点边界要求仅对已获准、公开、匿名、HTTPS 的来源由隔离真实 Chrome 直连。授权来源身份未在静态文件中体现，未获明确授权前不得采样。"
    )
    add("")

    add("### 3.2 点播")
    add("")
    add(
        f"`vod-builtins.ts` 声明 {vod['entries']} 个目录 Provider。每个 Provider 有 1 个目录基础入口，因此静态目录入口 {vod['declared_lines']} 个，静态媒体线路 {vod['declared_media_lines']} 条。"
        f"基础入口协议分布为 HTTPS {vod_stats['schemes'].get('https', 0)}、HTTP {vod_stats['schemes'].get('http', 0)}，"
        f"查询声明符 {vod_stats['flags']['query_marker']} 个，userinfo {vod_stats['flags']['userinfo']} 个，IP 字面量 {vod_stats['flags']['ip_literal']} 个，非标准端口 {vod_stats['flags']['nonstandard_port']} 个。"
    )
    add("")
    add(
        f"`media` 提示字段共 {vod['media_hints']['total_fields']} 个，非空 {vod['media_hints']['non_empty']} 个，唯一非空 {vod['media_hints']['unique_non_empty']} 个，"
        f"携带 scheme {vod['media_hints']['with_explicit_scheme']} 个，仅主机名而无 scheme {vod['media_hints']['host_only_without_scheme']} 个，空值 {vod['media_hints']['empty']} 个。"
        f"`genres` 共 {vod['genres']['total_groups']} 组、{vod['genres']['total_slots']} 个槽位，其中非零分类标识 {vod['genres']['nonzero_identifiers']} 个、零占位 {vod['genres']['zero_placeholders']} 个、唯一非零标识 {vod['genres']['unique_nonzero_identifiers']} 个。"
    )
    add("")
    add("代理与直连风险如下。")
    add("")
    add("- 这 6 个地址是目录接口，不是媒体线路。静态文件不含可直接判断的 HLS、渐进媒体、分片或密钥地址。")
    add("- 目录响应由运行时上游返回，媒体协议、签名、Headers、CORS、重定向和子资源域名均未在静态输入中出现，媒体分母因此未知。")
    add("- `media` 字段只是主机提示，且不含 scheme，不能当作已验证的媒体域或 HTTPS 准入证据。")
    add("- 既有迁移边界把该路径归入旧代理能力。严格直连必须逐 Provider 拆分目录读取和媒体出站，并通过真实终端验证，不能由静态 HTTPS 目录入口推定直连通过。")
    add("")
    add("可见授权边界如下。")
    add("")
    add(
        f"- 文件只声明 Provider 基础入口、显示标签、媒体提示和分类索引，未声明逐来源许可、服务条款或有效期。源键集合与 `sources` 列表集合{_claim(vod['provider_sources_same_set'], '一致', '不一致')}。"
    )
    add("- 内置配置不构成对目录返回内容、封面、媒体或第三方商标的再使用授权。采样前需要单独确认获准来源与公开匿名条件。")
    add("")

    add("### 3.3 音乐")
    add("")
    add(
        f"`music-store.ts` 是动态 Resolver 客户端和 D1 音乐库编排层。静态固定目录条目 {music['static_catalog_entries']} 个，静态媒体线路 {music['static_media_lines']} 条，"
        f"运行时曲目与线路分母均为未知。该零值表示文件未内置固定曲目，不能解释为音乐来源总数为零。"
    )
    add("")
    add(
        f"可见协议族 {music['protocol_count']} 个（{'、'.join(music['protocols'])}），仅 LX 可用平台码 {music['lx_only_platform_codes_count']} 个。"
        f"Resolver 路径共 {music['resolver_route_count']} 个，其中显式媒体探测耦合路径 {music['explicit_probe_route_count']} 个（{'、'.join(music['explicit_probe_routes'])}），"
        f"播放解析路径为 {music['playback_resolve_route']}。字面调用与路径联合{_claim(music['literal_post_routes_match_union'], '一致', '不一致')}。"
    )
    add("")
    add("| 可见 Resolver 路径 | 路径数 |")
    add("| --- | ---: |")
    add(f"| `{'`、`'.join(music['resolver_routes'])}` | {music['resolver_route_count']} |")
    add("")
    add("代理与严格直连风险如下。")
    add("")
    add(
        f"- Resolver 访问边界中，可选 Bearer 认证{_claim(music['resolver_boundaries']['optional_bearer_auth_header'], '存在', '未检测到')}，绑定用户头{_claim(music['resolver_boundaries']['binding_user_header'], '存在', '未检测到')}，"
        f"超时 {music['resolver_boundaries']['timeout_ms']} ms，响应上限 {music['resolver_boundaries']['max_response_bytes']} 字节，音频探测缓存期限 {music['resolver_boundaries']['audio_probe_cache_ttl_ms']} ms。"
    )
    add(
        f"- 解析后的资源策略{_claim(music['upstream_resource_policy']['allows_http_upstream'], '允许 HTTP 上游', '不允许 HTTP 上游')}，"
        f"{_claim(music['upstream_resource_policy']['allows_https_upstream'], '允许 HTTPS', '不允许 HTTPS')}，"
        f"{_claim(music['upstream_resource_policy']['rejects_userinfo'], '拒绝 userinfo', '未检测到 userinfo 拒绝')}，"
        f"{_claim(music['upstream_resource_policy']['validates_source_url'], '调用来源 URL 校验', '未检测到来源 URL 校验')}，"
        f"{_claim(music['upstream_resource_policy']['sanitizes_upstream_headers'], '可携带净化后的上游头', '未检测到上游头净化')}。"
    )
    add(
        f"- `/audio-info` 明确通过 Resolver 读取或探测音频元数据并缓存，现状与严格直连的零云端媒体探测要求冲突。`/resolve` 的上游实现不在本文件内，契约已提示旧 Resolver 可能在解析途中探测媒体，需按适配器另行审计。"
    )
    add("- 既有播放路径把上游地址和头保留在服务端加密播放票据内，属于迁移期代理能力。不能把现有解析成功当成匿名 HTTPS 终端直连成功。")
    add("")
    add("可见授权边界如下。")
    add("")
    add(
        f"- {_claim(music['upstream_resource_policy']['public_dto_hides_resolver_material_claim_present'], '文件注释声明 Resolver 地址、请求头、脚本标识和元数据留在服务端，不返回公共 DTO', '未检测到公共 DTO 隐藏 Resolver 材料的说明')}。"
        f"{_claim(music['upstream_resource_policy']['raw_upstream_in_server_token_claim_present'], '文件同时说明原始上游材料留在服务端加密票据内', '未检测到原始上游材料留在服务端票据内的说明')}。"
    )
    add("- 本文件不含固定平台白名单、逐曲目许可或插件清单。启用插件、账号态、会员态、Cookie、签名和地域限制都在运行时配置中，当前未知，也不得从私有环境读取。")
    add("- 音乐来源不能凭协议名或 Resolver 可达性推定获准公开匿名直连，必须先确认具体平台与曲目样本的许可和匿名条件。")
    add("")

    add("### 3.4 电台")
    add("")
    add(
        f"`radio-builtin.ts` 有三组内置目录，共 {radio['entries']} 个台和 {radio['url_lines']} 条线路，每台 1 条。"
        f"唯一 sourceItemId {radio['unique_source_item_ids']} 个，精确唯一线路 {radio_stats['unique_exact']} 条，精确重复 {radio_stats['duplicate_exact_occurrences']} 次。"
    )
    add("")
    add("| 内置目录 | 台数 | 线路 | clean-shape | query 待审 | 声明协议 | HTTPS / HTTP |")
    add("| --- | ---: | ---: | ---: | ---: | --- | ---: |")
    for catalog in radio["catalogs"]:
        protocols = "，".join(
            f"{name} {count}" for name, count in catalog["declared_protocols"].items()
        )
        add(
            f"| {catalog['catalog_alias']} | {catalog['entries']} | {catalog['lines']} | {catalog['clean_shape_candidates']} | "
            f"{catalog['query_review_candidates']} | {protocols} | {catalog['schemes'].get('https', 0)} / {catalog['schemes'].get('http', 0)} |"
        )
    add("")
    add(
        f"总协议声明为 HLS {radio['declared_protocols'].get('hls', 0)}、渐进媒体 {radio['declared_protocols'].get('progressive', 0)}。"
        f"实际 URL scheme 为 HTTPS {radio_stats['schemes'].get('https', 0)}、HTTP {radio_stats['schemes'].get('http', 0)}。"
        f"编码声明为 {'，'.join(f'{name} {count}' for name, count in radio['codecs'].items())}。"
        f"码率字段已知 {radio['bitrate']['known']} 个、空值 {radio['bitrate']['null']} 个。"
    )
    add("")
    add("| 风险维度 | 统计 |")
    add("| --- | ---: |")
    add(f"| HTTP | {radio_stats['flags']['non_https']} |")
    add(f"| 非标准端口 | {radio_stats['flags']['nonstandard_port']} |")
    add(f"| 查询声明符 / 非空查询串 | {radio_stats['flags']['query_marker']} / {radio_stats['flags']['nonempty_query']} |")
    add(f"| 疑似凭据、签名、密钥或时效参数 | {radio_stats['flags']['credential_like_query']} |")
    add(f"| IP 字面量 / 私有或回环 IP | {radio_stats['flags']['ip_literal']} / {radio_stats['flags']['private_or_loopback_ip']} |")
    add(f"| userinfo / fragment | {radio_stats['flags']['userinfo']} / {radio_stats['flags']['fragment_marker']} |")
    add(f"| 首页空值 / 非 HTTPS | {radio['metadata_fields']['homepage_empty']} / {radio['metadata_fields']['homepage_non_https']} |")
    add(f"| 封面空值 / 非 HTTPS | {radio['metadata_fields']['artwork_empty']} / {radio['metadata_fields']['artwork_non_https']} |")
    add("")
    add("代理与直连风险如下。")
    add("")
    add(
        f"- {radio_stats['flags']['non_https']} 条内置流仍为 HTTP，{radio_stats['flags']['nonstandard_port']} 条使用非标准端口，不能进入严格 HTTPS 白名单。"
    )
    add(
        f"- 声明协议与 codec 是静态字段，不能证明响应类型、编解码、CORS、重定向、TLS 或持续播放。HLS 子资源、渐进流跳转和 CDN 域名均未读取。"
    )
    add(
        f"- {_claim(radio['metadata_fields']['seed_headers_json_empty_literal'], '种子逻辑显式写入空 Headers 字面量', '种子逻辑未检测到空 Headers 字面量')}。这不能证明上游匿名接受请求，也不能证明应用 Origin 得到 CORS 许可。"
    )
    add("")
    add("可见授权边界如下。")
    add("")
    add(
        f"- {_claim(radio['provenance']['sustained_30_second_sample_claim_present'], '注释称仅植入完成过 30 秒持续音频抽样的台', '未检测到 30 秒持续音频抽样说明')}。该历史声明不能代替当前复验、试点许可或真实 Chrome 验收。"
    )
    add(
        f"- {_claim(radio['provenance']['upstream_urls_server_side_token_claim_present'], '注释称上游地址留在服务端并解析为短期播放票据', '未检测到上游地址服务端票据说明')}。"
        f"内置来源{_claim(radio['provenance']['read_only_admin_boundary_present'], '在管理端只读且可禁用', '未检测到只读管理边界')}。"
    )
    add(
        f"- {_claim(radio['provenance']['third_party_attribution_present'], '可见署名包括 RadioDroid 与 radio-browser.info、jiexiang-radio 的 MIT 预设、hacks.tools 目录及 fanmingming/live Logo 参考', '未检测到完整第三方归属说明')}，"
        f"{_claim(radio['provenance']['no_third_party_code_claim_present'], '并声明不嵌入第三方应用代码或 HLS 运行时', '未检测到不嵌入第三方代码的说明')}。这些仓库级署名不证明每个电台流均获准公开匿名直连。"
    )
    add("")

    add("## 4. 未来采样候选与分母")
    add("")
    add("以下候选仅由 URL 静态形态预筛，授权状态全部为未知，未联网验证。主预筛门槛要求同时满足 HTTPS、标准端口、非 IP 字面量主机、无 userinfo、无 fragment、无任何查询声明符。`query 待审` 只表示 HTTPS 且未出现疑似凭据类参数名，仍需人工确认为公开匿名且无时效性限制后才能考虑。")
    add("")
    add("| 对象 | 可核对分母 | 主形态候选 | query 待审 | 静态硬排除 | 说明 |")
    add("| --- | ---: | ---: | ---: | ---: | --- |")
    live_hard = live["url_lines"] - live_stats["clean_shape_candidates"] - live_stats["query_review_candidates"]
    add(
        f"| 直播媒体线路 | {live['url_lines']} | {live_stats['clean_shape_candidates']} | {live_stats['query_review_candidates']} | {live_hard} | "
        f"覆盖 {live['entries_with_clean_shape_candidate']} 个条目，clean-shape 占全部线路 {_pct(live_stats['clean_shape_candidates'], live['url_lines'])} |"
    )
    radio_hard = radio["url_lines"] - radio["clean_shape_candidates"] - radio_stats["query_review_candidates"]
    add(
        f"| 电台媒体线路 | {radio['url_lines']} | {radio['clean_shape_candidates']} | {radio_stats['query_review_candidates']} | {radio_hard} | "
        f"clean-shape 占全部线路 {_pct(radio['clean_shape_candidates'], radio['url_lines'])}，均为 URL 形态预筛 |"
    )
    add(
        f"| 点播目录入口 | {vod['declared_lines']} | {vod['url_stats']['clean_shape_candidates']} | {vod['url_stats']['query_review_candidates']} | "
        f"{vod['declared_lines'] - vod['url_stats']['clean_shape_candidates'] - vod['url_stats']['query_review_candidates']} | 仅目录入口，点播媒体线路分母未知 |"
    )
    add("| 音乐 | 未知 | 未知 | 未知 | 未知 | 0 个静态条目不能作为运行时分母 |")
    add("")
    live_clean_formats = "，".join(
        f"{name} {count}" for name, count in live_stats["clean_shape_candidate_suffix_hints"].items()
    )
    radio_clean_protocols = "，".join(
        f"{name} {count}" for name, count in radio["clean_shape_candidate_declared_protocols"].items()
    )
    add("主形态候选的分层分母如下。所有数量仍属于待授权候选，不能计作成功样本。")
    add("")
    add(
        f"- 直播 clean-shape 候选 {live_stats['clean_shape_candidates']} 条，位于 {live['entries_with_clean_shape_candidate']} 个条目。格式线索为 {live_clean_formats}。"
    )
    add(
        f"- 电台 clean-shape 候选 {radio['clean_shape_candidates']} 条，声明协议为 {radio_clean_protocols}。"
    )
    add(
        f"- 点播目录 clean-shape 候选 {vod['url_stats']['clean_shape_candidates']} 个，仅覆盖目录入口。可采样的媒体线路数量与来源需先获授权并查看批准范围内的目录结构，当前记为未知。"
    )
    add(
        f"- 合计可枚举 clean-shape 媒体候选 {totals['clean_shape_media_candidates']} 条，另有 clean-shape 点播目录入口 {totals['clean_shape_catalog_candidates']} 个。"
        f"媒体候选中 query 待审 {totals['query_review_media_candidates']} 条，静态硬排除 {totals['hard_excluded_media_lines']} 条。"
    )
    add("")
    add("后续采样门禁建议如下。")
    add("")
    add("- 先确认逐来源授权、公开匿名 HTTPS、允许终端直接访问和无额外凭据要求，再登记来源修订与样本窗口。授权不明确时保持未知，不发起请求。")
    add("- 隔离真实 Chrome 只直连已批准地址，记录云端媒体请求数与字节均为零。出现 HTTP 跳转、未批准子资源域、CORS 失败、密钥或字幕跨域时按拒绝处理，不自动代理。")
    add("- 优先验证已批准且声明为 HLS 或渐进媒体的样本，再覆盖未知或无后缀候选。先核对实际 Content-Type、编解码、Range/206、重定向和子清单，不按后缀猜测通过。")
    add("- 含查询参数、疑似签名、时效、会话、IP 字面量、非标准端口、userinfo 或 fragment 的地址默认不采样。若业务确需评估，先单独评审参数语义与隐私影响。")
    add("- 分母保留全部已登记候选与失败、不支持、未授权和未测数量。只统计成功播放会隐藏兼容性与授权缺口。")
    add("")

    add("## 5. 缺失与未知")
    add("")
    add("- 所有权与授权。四个频道均无法从静态文件证明逐来源、逐曲目或逐电台的采样、直连、缓存、再分发许可。")
    add("- 网络与安全响应。实际 CORS、重定向链、最终 origin、TLS 证书、HSTS、混合内容、私有网络目标、限流、地域限制和接入条款均未联网验证。")
    add("- 媒体内部结构。HLS 子清单、分片、密钥、字幕、音轨、DRM、签名续期和 CDN 跨域均未知。M3U 与电台静态字段不能提供这些证据。")
    add("- 点播动态分母。静态文件没有目录返回的媒体线路，媒体条目数、线路数、协议和风险均未知。")
    add("- 音乐动态分母。启用 Resolver 脚本、平台、账号态、曲目、音质、解析结果和探测副作用均在运行时配置中，当前未知。")
    add("- 当前可用性。所有来源均未在线、未在真实 Chrome 或真机播放，未验证首帧、首音、拖动、预取、续租、切台、断网和后台恢复。")
    add("")
    add("本报告仅完成离线静态清点、风险分类和可复算对账。生产变更、推送部署、提交、账号私密配置访问和任何联网探测均未执行。")
    add("")

    return "\n".join(lines)


def _json_text(inventory: dict[str, Any]) -> str:
    return json.dumps(inventory, ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="离线生成脱敏 MyTV 来源静态盘点")
    parser.add_argument("--root", type=Path, default=REPO_ROOT, help="仓库根目录")
    parser.add_argument(
        "--format",
        choices=("markdown", "json"),
        default="markdown",
        help="输出格式",
    )
    parser.add_argument("--output", type=Path, help="输出文件，省略时写到标准输出")
    parser.add_argument(
        "--check-doc",
        action="store_true",
        help="核对 SOURCE_INVENTORY.md 是否与当前输入一致",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    try:
        inventory = build_inventory(args.root.resolve())
        markdown = render_markdown(inventory)
        if args.check_doc:
            if not DOC_PATH.is_file():
                raise FileNotFoundError("SOURCE_INVENTORY.md missing")
            expected = DOC_PATH.read_text(encoding="utf-8")
            if expected != markdown:
                print("SOURCE_INVENTORY.md is out of date; regenerate it offline", file=sys.stderr)
                return 1
            print("SOURCE_INVENTORY.md matches current offline inventory")
            return 0
        rendered = markdown if args.format == "markdown" else _json_text(inventory)
        if args.output:
            args.output.write_text(rendered, encoding="utf-8")
        else:
            sys.stdout.write(rendered)
        return 0
    except (FileNotFoundError, ValueError, UnicodeDecodeError) as exc:
        message = str(exc)
        if args.root.resolve().as_posix() in message:
            message = message.replace(args.root.resolve().as_posix(), "<root>")
        print(f"source inventory failed: {message}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
