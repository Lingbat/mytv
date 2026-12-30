#!/usr/bin/env python3
"""Offline synthetic MacCMS metadata MIME compatibility diagnosis for MyTV 0.17.2.

This local-only tool reuses ``real_vod.py`` admission checks through an
in-memory synthetic opener.  It never opens a socket, proxy, browser or media
path, has no live mode and never relaxes ``real_vod`` admission.  It exists to
distinguish strict JSON bodies served with a non-JSON MIME from real HTML
documents using synthetic fixtures only.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

sys.dont_write_bytecode = True

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import real_vod as rv  # noqa: E402

SCHEMA = "mytv.metadata-compat.v1"

# Reserved .example address used only by the in-memory opener so that the real
# real_vod URL validation, MIME gate and bounded reader execute unchanged.
_SYNTHETIC_METADATA_BASE = "https://api.aa.example/api.php/provide/vod/"
_SAFE_CASE_ID_RE = re.compile(r"^[a-z0-9_]{1,64}$")
_HTTP_STATUS_CODE_RE = re.compile(r"^http_[1-5][0-9]{2}$")
_JSON_START_CHARS = frozenset('{"[-0123456789tfn')


class _NonFiniteJSONValue(ValueError):
    """Raised for non-standard constants or floats that overflow to infinity."""


def _reject_non_finite_constant(value: str) -> Any:
    raise _NonFiniteJSONValue(value)


def _parse_finite_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise _NonFiniteJSONValue(value)
    return number


class _FakeHeaders:
    def __init__(self, values: Mapping[str, str]) -> None:
        self._values = {key.lower(): value for key, value in values.items()}

    def get(self, key: str, default: str | None = None) -> str | None:
        return self._values.get(key.lower(), default)


class _SyntheticResponse:
    """In-memory urllib-like response; never backs a socket or file."""

    def __init__(
        self,
        body: bytes,
        *,
        final_url: str,
        status: int = 200,
        content_type: str | None = "application/json",
        content_length: str | None = None,
    ) -> None:
        self._body = io.BytesIO(body)
        self.status = status
        self._final_url = final_url
        headers: dict[str, str] = {}
        if content_type is not None:
            headers["Content-Type"] = content_type
        if content_length is not None:
            headers["Content-Length"] = content_length
        self.headers = _FakeHeaders(headers)
        self.closed = False

    def geturl(self) -> str:
        return self._final_url

    def read(self, size: int = -1) -> bytes:
        return self._body.read(size)

    def close(self) -> None:
        self.closed = True


class _SyntheticOpener:
    """In-memory opener handed to real_vod.fetch_metadata_json."""

    def __init__(self, response: _SyntheticResponse) -> None:
        self.response = response
        self.requests: list[Any] = []

    def open(self, request: Any, timeout: float = 0) -> _SyntheticResponse:
        del timeout
        self.requests.append(request)
        return self.response


def _safe_case_id(value: Any) -> str:
    text = str(value).strip().lower() if value is not None else ""
    return text if _SAFE_CASE_ID_RE.fullmatch(text) else "synthetic_case"


def _mime_category(content_type: Any) -> str:
    """Map a Content-Type header to a small, non-sensitive enum."""
    raw = content_type.strip() if isinstance(content_type, str) else ""
    if not raw:
        return "missing"
    if rv._is_json_content_type(raw):
        return "json"
    base = raw.split(";", 1)[0].strip().lower()
    if base in {"text/html", "application/xhtml+xml"} or base.endswith("+html"):
        return "html"
    if base == "text/plain":
        return "plain"
    if base == "application/octet-stream":
        return "octet"
    if base in {"application/xml", "text/xml"} or base.endswith("+xml"):
        return "xml"
    if base in {"application/javascript", "text/javascript", "application/x-javascript"}:
        return "javascript"
    if base.startswith("video/"):
        return "video"
    if base.startswith("audio/"):
        return "audio"
    return "other"


def _looks_like_html(lower_text: str) -> bool:
    for token in (
        "<!doctype html",
        "<html",
        "<head",
        "<body",
        "<script",
        "<style",
        "<meta",
        "<title",
        "<link",
        "<iframe",
        "<main",
        "<div",
        "<span",
        "<form",
        "<h1",
        "<!--",
    ):
        if token in lower_text:
            return True
    return False


def _inspect_body(raw: bytes, mime_category: str, max_bytes: int) -> dict[str, Any]:
    """Classify response bytes locally without reading any external resource."""
    info: dict[str, Any] = {
        "body_kind": "empty",
        "utf8": False,
        "strict_json": False,
        "maccms_list_shape": False,
        "html_detected": False,
        "size_within_limit": len(raw) <= max_bytes,
    }
    if len(raw) > max_bytes:
        info["body_kind"] = "oversize"
        prefix = raw[:4096].lstrip(b"\xef\xbb\xbf \t\r\n").decode("utf-8", "ignore").lower()
        if prefix.startswith("<") and _looks_like_html(prefix):
            info["html_detected"] = True
        return info

    if raw.lstrip().startswith(b"#EXTM3U"):
        info["body_kind"] = "playlist"
        return info

    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        info["body_kind"] = "invalid_utf8"
        return info
    info["utf8"] = True

    stripped = text.lstrip("\ufeff \t\r\n")
    if not stripped:
        info["body_kind"] = "empty"
        return info
    if stripped.startswith("<"):
        lower = stripped[:4096].lower()
        html_detected = _looks_like_html(lower)
        if mime_category == "html" and "<" in lower:
            html_detected = True
        info["html_detected"] = html_detected
        info["body_kind"] = "html" if html_detected else "markup"
        return info
    if mime_category == "html" and _looks_like_html(stripped[:4096].lower()):
        info["html_detected"] = True
        info["body_kind"] = "html"
        return info

    try:
        parsed = json.loads(
            text,
            parse_constant=_reject_non_finite_constant,
            parse_float=_parse_finite_float,
        )
    except _NonFiniteJSONValue:
        info["body_kind"] = "non_finite_json"
        return info
    except json.JSONDecodeError:
        info["body_kind"] = "json_invalid" if stripped[:1] in _JSON_START_CHARS else "text"
        return info

    info["strict_json"] = True
    if isinstance(parsed, dict) and isinstance(parsed.get("list"), list):
        info["body_kind"] = "strict_json_maccms"
        info["maccms_list_shape"] = True
    else:
        info["body_kind"] = "strict_json_other"
    return info


def _admit_with_real_vod(
    raw: bytes,
    content_type: str | None,
    *,
    status: int,
    final_url: str | None,
    content_length: str | None,
    max_bytes: int,
) -> dict[str, Any]:
    """Run the unmodified real_vod bounded JSON admission via an in-memory opener."""
    endpoint = rv._metadata_endpoint(_SYNTHETIC_METADATA_BASE)
    response = _SyntheticResponse(
        raw,
        final_url=final_url if final_url is not None else endpoint,
        status=status,
        content_type=content_type,
        content_length=content_length,
    )
    opener = _SyntheticOpener(response)
    try:
        rv.fetch_metadata_json(
            _SYNTHETIC_METADATA_BASE,
            opener=opener,
            timeout=1.0,
            max_bytes=max_bytes,
        )
        result: dict[str, Any] = {
            "admitted": True,
            "code": "metadata_ok",
            "stage": "payload",
        }
    except rv.MetadataRejected as error:
        result = {
            "admitted": False,
            "code": str(error.code),
            "stage": str(error.stage),
        }
    except Exception as error:  # Do not leak arbitrary exception text.
        result = {
            "admitted": False,
            "code": "unexpected_exception",
            "stage": "runtime",
            "exception_type": type(error).__name__,
        }
    result["in_memory_opener_calls"] = len(opener.requests)
    result["response_closed"] = bool(response.closed)
    result["network_requests"] = 0
    return result


def _diagnose(
    body: Mapping[str, Any],
    real: Mapping[str, Any],
) -> str:
    if not body["size_within_limit"]:
        return "response_too_large"
    if body["html_detected"]:
        return "html_rejected"
    if real["admitted"]:
        if body["strict_json"] and body["maccms_list_shape"]:
            return "strict_json_json_mime"
        if not body["strict_json"]:
            return "real_admission_strictness_mismatch"
        return "json_mime_admitted_other"

    code = real["code"]
    if body["body_kind"] == "playlist":
        return "media_playlist_rejected"
    if code == "content_type_not_json":
        if body["strict_json"] and body["maccms_list_shape"]:
            return "strict_json_wrong_mime"
        if body["strict_json"]:
            return "strict_json_wrong_mime_shape_invalid"
        if body["body_kind"] == "non_finite_json":
            return "non_finite_json_wrong_mime"
        if body["body_kind"] == "json_invalid":
            return "json_invalid_wrong_mime"
        if body["body_kind"] == "invalid_utf8":
            return "json_not_utf8_wrong_mime"
        if body["body_kind"] == "empty":
            return "empty_body_wrong_mime"
        return "non_json_wrong_mime"
    if code == "redirect_rejected":
        return "redirect_rejected"
    if code == "json_non_finite":
        return "json_non_finite"
    if code == "json_invalid":
        return "json_invalid"
    if code == "json_not_utf8":
        return "json_not_utf8"
    if code == "payload_shape_invalid":
        return "payload_shape_invalid"
    if code == "media_playlist_rejected":
        return "media_playlist_rejected"
    if code == "response_too_large":
        return "response_too_large"
    if isinstance(code, str) and _HTTP_STATUS_CODE_RE.fullmatch(code):
        return "http_error"
    return "real_vod_rejected"


def evaluate_metadata_response(
    body: bytes | str,
    content_type: str | None = "",
    *,
    status: int = 200,
    final_url: str | None = None,
    content_length: str | None = None,
    max_bytes: int = rv.MAX_METADATA_BYTES,
    case_id: str | None = None,
) -> dict[str, Any]:
    """Diagnose one synthetic response; never admits or fetches real media."""
    if isinstance(body, str):
        raw = body.encode("utf-8")
    elif isinstance(body, (bytes, bytearray)):
        raw = bytes(body)
    else:
        raise ValueError("invalid_synthetic_body")
    if not isinstance(max_bytes, int) or isinstance(max_bytes, bool) or max_bytes <= 0:
        raise ValueError("invalid_max_bytes")

    mime_category = _mime_category(content_type)
    body_info = _inspect_body(raw, mime_category, max_bytes)
    real = _admit_with_real_vod(
        raw,
        content_type,
        status=status,
        final_url=final_url,
        content_length=content_length,
        max_bytes=max_bytes,
    )
    json_mime_ok = isinstance(content_type, str) and rv._is_json_content_type(content_type)
    diagnosis = _diagnose(body_info, real)
    return {
        "case_id": _safe_case_id(case_id),
        "mime_category": mime_category,
        "json_mime_accepted_by_real_vod": json_mime_ok,
        "body_kind": body_info["body_kind"],
        "strict_json": body_info["strict_json"],
        "maccms_list_shape": body_info["maccms_list_shape"],
        "html_detected": body_info["html_detected"],
        "size_within_limit": body_info["size_within_limit"],
        "real_vod": {
            "admitted": real["admitted"],
            "code": real["code"],
            "stage": real["stage"],
            "in_memory_opener_calls": real["in_memory_opener_calls"],
            "response_closed": real["response_closed"],
        },
        "diagnosis": diagnosis,
        "admitted_by_real_vod": real["admitted"],
        "diagnostic_only": True,
        "real_admission_relaxed": False,
        "media_probe_calls": 0,
        "network_requests": 0,
    }


_SYNTHETIC_PAYLOAD: dict[str, Any] = {
    "pagecount": 1,
    "list": [
        {
            "vod_id": "1001",
            "vod_name": "公开课示例",
            "type_name": "纪录片",
            "vod_play_url": "正片$https://cdn.aa.example/hls/master.m3u8",
        }
    ],
}
_SYNTHETIC_PAYLOAD_JSON = json.dumps(_SYNTHETIC_PAYLOAD, ensure_ascii=False).encode("utf-8")
_SYNTHETIC_PAYLOAD_BAD_SHAPE = b'{"pagecount":1,"class":[]}'
_SYNTHETIC_HTML = (
    b"<!DOCTYPE html><html><head><title>synthetic</title></head>"
    b"<body>not metadata</body></html>"
)
_SYNTHETIC_HTML_WITH_JSON = (
    b'<script>window.__SYNTHETIC__ = {"pagecount":1,"list":[]};</script>'
)
_SYNTHETIC_PLAYLIST = b"#EXTM3U\n#EXT-X-VERSION:3\n"
_SYNTHETIC_INVALID_JSON = b'{"pagecount":1,"list":[}'
_SYNTHETIC_TRAILING_JSON = b'{"pagecount":1,"list":[]} trailing'
_SYNTHETIC_XML = b'<?xml version="1.0"?><rss><item/></rss>'
_SYNTHETIC_OVERSIZE_JSON = _SYNTHETIC_PAYLOAD_JSON + b" " * 64

_SYNTHETIC_CASES: tuple[dict[str, Any], ...] = (
    {
        "case_id": "strict_json_application_json",
        "content_type": "application/json; charset=utf-8",
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_text_json",
        "content_type": "text/json",
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_vendor_json",
        "content_type": "application/vnd.maccms+json",
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_text_html_wrong_mime",
        "content_type": "text/html; charset=utf-8",
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_plain_wrong_mime",
        "content_type": "text/plain; charset=utf-8",
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_octet_wrong_mime",
        "content_type": "application/octet-stream",
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_x_json_wrong_mime",
        "content_type": "text/x-json",
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_missing_mime",
        "content_type": None,
        "body": _SYNTHETIC_PAYLOAD_JSON,
    },
    {
        "case_id": "strict_json_wrong_mime_bad_shape",
        "content_type": "text/html",
        "body": _SYNTHETIC_PAYLOAD_BAD_SHAPE,
    },
    {
        "case_id": "html_document_html_mime",
        "content_type": "text/html; charset=utf-8",
        "body": _SYNTHETIC_HTML,
    },
    {
        "case_id": "html_document_json_mime",
        "content_type": "application/json",
        "body": _SYNTHETIC_HTML,
    },
    {
        "case_id": "html_embedded_json_html_mime",
        "content_type": "text/html",
        "body": _SYNTHETIC_HTML_WITH_JSON,
    },
    {
        "case_id": "playlist_json_mime",
        "content_type": "application/json",
        "body": _SYNTHETIC_PLAYLIST,
    },
    {
        "case_id": "invalid_json_json_mime",
        "content_type": "application/json",
        "body": _SYNTHETIC_INVALID_JSON,
    },
    {
        "case_id": "trailing_data_json_mime",
        "content_type": "application/json",
        "body": _SYNTHETIC_TRAILING_JSON,
    },
    {
        "case_id": "nan_json_mime",
        "content_type": "application/json",
        "body": b'{"pagecount":1,"list":[],"ratio":NaN}',
    },
    {
        "case_id": "infinity_json_mime",
        "content_type": "application/json",
        "body": b'{"pagecount":1,"list":[],"ratio":Infinity}',
    },
    {
        "case_id": "negative_infinity_json_mime",
        "content_type": "application/json",
        "body": b'{"pagecount":1,"list":[],"ratio":-Infinity}',
    },
    {
        "case_id": "overflow_float_json_mime",
        "content_type": "application/json",
        "body": b'{"pagecount":1,"list":[],"ratio":1e999}',
    },
    {
        "case_id": "overflow_float_text_html_wrong_mime",
        "content_type": "text/html; charset=utf-8",
        "body": b'{"pagecount":1,"list":[],"ratio":1e999}',
    },
    {
        "case_id": "plain_text_wrong_mime",
        "content_type": "text/plain",
        "body": b"service unavailable",
    },
    {
        "case_id": "xml_markup_wrong_mime",
        "content_type": "application/xml",
        "body": _SYNTHETIC_XML,
    },
    {
        "case_id": "oversize_json_mime",
        "content_type": "application/json",
        "body": _SYNTHETIC_OVERSIZE_JSON,
        "max_bytes": 32,
    },
)


def _synthetic_catalog_model() -> rv.CatalogModel:
    provider = rv.ProviderSpec(
        key="aa",
        base=_SYNTHETIC_METADATA_BASE,
        label="Synthetic A",
        media="cdn.aa.example",
    )
    excluded_pattern = re.compile(r"预告|private", re.IGNORECASE)

    def matcher(host: str) -> bool:
        return host == "cdn.aa.example" or host.endswith(".cdn.aa.example")

    return rv.CatalogModel(
        sources=("aa",),
        providers={"aa": provider},
        host_matchers={"aa": matcher},
        excluded_pattern=excluded_pattern,
    )


def evaluate_candidate_gate(payload: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Reuse real_vod candidate filtering with no authorization and no media path."""
    model = _synthetic_catalog_model()
    active_payload = _SYNTHETIC_PAYLOAD if payload is None else payload
    funnel = rv._empty_funnel()
    funnel["requested"] = 1
    funnel["http_ok"] = 1
    funnel["json_ok"] = 1
    funnel["payload_ok"] = 1
    candidates = rv._evaluate_source(model, "aa", dict(active_payload), funnel, None)
    return {
        "synthetic_only": True,
        "authorization_evidence_supplied": False,
        "rows_received": int(funnel["rows_received"]),
        "rows_initial_screen": int(funnel["rows_initial_screen"]),
        "initial_screen_candidates": int(funnel["initial_screen_candidates"]),
        "rows_authorization_pending": int(funnel["rows_authorization_pending"]),
        "candidates_returned": len(candidates),
        "selected_for_probe": 0,
        "media_probe_calls": 0,
        "network_requests": 0,
    }


def build_offline_report() -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    for case in _SYNTHETIC_CASES:
        results.append(
            evaluate_metadata_response(
                case["body"],
                case.get("content_type", ""),
                status=int(case.get("status", 200)),
                final_url=case.get("final_url"),
                content_length=case.get("content_length"),
                max_bytes=int(case.get("max_bytes", rv.MAX_METADATA_BYTES)),
                case_id=case["case_id"],
            )
        )
    diagnosis_counts = Counter(item["diagnosis"] for item in results)
    admitted = sum(1 for item in results if item["admitted_by_real_vod"])
    return {
        "schema": SCHEMA,
        "mode": "offline-synthetic",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "network_requests": 0,
        "real_vod_in_memory_checks": len(results),
        "policy": {
            "offline_synthetic_only": True,
            "live_mode_available": False,
            "real_vod_json_mime_gate_unchanged": True,
            "real_vod_media_admission_unchanged": True,
            "real_vod_non_finite_json_rejected": True,
            "real_admission_relaxed": False,
            "metadata_proxy_enabled": False,
            "browser_probe_available": False,
            "media_requests_allowed": False,
            "candidate_keywords_are_authorization": False,
        },
        "summary": {
            "cases_total": len(results),
            "admitted_by_real_vod": admitted,
            "not_admitted_by_real_vod": len(results) - admitted,
            "strict_json_wrong_mime_diagnosed": diagnosis_counts.get("strict_json_wrong_mime", 0),
            "html_rejected": diagnosis_counts.get("html_rejected", 0),
            "non_finite_json_diagnosed": diagnosis_counts.get("json_non_finite", 0)
            + diagnosis_counts.get("non_finite_json_wrong_mime", 0),
            "diagnosis_counts": dict(sorted(diagnosis_counts.items())),
        },
        "candidate_gate": evaluate_candidate_gate(),
        "results": results,
        "limits": {
            "local_isolated_only": True,
            "production_requests": 0,
            "real_upstream_requests": 0,
            "media_requests": 0,
            "browser_probe_calls": 0,
            "real_source_attribution": False,
            "conclusion_about_real_content_type_not_json": "not_inferred",
        },
        "persisted": {
            "urls": False,
            "hostnames": False,
            "request_headers": False,
            "response_headers": False,
            "metadata_bodies": False,
            "titles": False,
            "media_bytes": False,
            "har": False,
            "credentials": False,
        },
    }


def _sanitized_cli_error(reason: str) -> dict[str, Any]:
    safe_reason = reason if _SAFE_CASE_ID_RE.fullmatch(reason) else "invalid_cli_request"
    return {
        "schema": SCHEMA,
        "ok": False,
        "reason": safe_reason,
        "addresses_saved": False,
        "network_requests": 0,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="MyTV 0.17.2 offline synthetic MacCMS metadata MIME compatibility diagnosis"
    )
    parser.add_argument(
        "--compact",
        action="store_true",
        help="emit compact single-line JSON instead of indented JSON",
    )
    args = parser.parse_args(argv)
    try:
        report = build_offline_report()
    except Exception:
        print(json.dumps(_sanitized_cli_error("unexpected_runtime_error"), ensure_ascii=False))
        return 2
    print(json.dumps(report, ensure_ascii=False, indent=None if args.compact else 2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
