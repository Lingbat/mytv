#!/usr/bin/env python3
"""Unit tests for the bounded, isolated MacCMS real-VOD pilot."""

from __future__ import annotations

import io
import json
import re
import ssl
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.dont_write_bytecode = True

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import real_vod as rv  # noqa: E402

SYNTHETIC_SOURCES = ("aa", "bb", "cc", "dd", "ee", "ff")


def _write_fixture(root: Path) -> None:
    worker = root / "src/worker"
    (worker / "lib").mkdir(parents=True)
    (worker / "routes").mkdir(parents=True)
    providers = {
        "aa": ("api.aa.example", "A", "cdn.aa.example"),
        "bb": ("api.bb.example", "B", "cdn.bb.example"),
        "cc": ("api.cc.example", "C", "unused.cc.example"),
        "dd": ("api.dd.example", "D", "unused.dd.example"),
        "ee": ("api.ee.example", "E", "cdn.ee.example"),
        "ff": ("api.ff.example", "F", ""),
    }
    rows = []
    for key in SYNTHETIC_SOURCES:
        host, label, media = providers[key]
        rows.append(
            f'  {key}: {{ base:"https://{host}/api.php/provide/vod/", '
            f'label:"{label}", media:"{media}", genres:[] }},'
        )
    (worker / "lib/vod-builtins.ts").write_text(
        "export const providers = {\n" + "\n".join(rows) + "\n};\n"
        'export const sources:Source[] = ["aa","bb","cc","dd","ee","ff"];\n',
        encoding="utf-8",
    )
    (worker / "routes/vod.ts").write_text(
        "function mediaMatch(src:Catalogue,hostname:string){\n"
        '  if(src==="cc")return /^(?:play|bf)\\.cc\\d{1,2}\\.example$/.test(hostname);\n'
        '  if(src==="dd")return hostname==="dd-media.example";\n'
        '  const host=providers[src].media;\n'
        '  return hostname===host || hostname.endsWith("."+host);\n'
        "}\n"
        "type Health={success:number};\n",
        encoding="utf-8",
    )
    (worker / "lib/vod-categories.ts").write_text(
        "const EXCLUDED_COMPACT_PATTERN =\n"
        "  /伦理|理论|成人|情色|色情|写真|福利|三级|里番|解说|预告|private/i;\n",
        encoding="utf-8",
    )


def _valid_probe_payload() -> dict[str, object]:
    return {
        "status": "ok",
        "reason": "playback_sustained",
        "kind": "hls",
        "page_origin_type": "loopback_ephemeral_http",
        "duration_s": 8.0,
        "elapsed_s": 8.1,
        "first_frame": True,
        "first_frame_ms": 850.0,
        "first_audio": False,
        "first_audio_ms": None,
        "first_signal_kind": "video_frame",
        "playing": True,
        "sustained_progress": True,
        "progress_delta_s": 4.8,
        "effective_window_s": 4.8,
        "min_effective_window_s": 1.0,
        "progress_ratio": 1.0,
        "progress_increments": 10,
        "discontinuities": 0,
        "requests": {
            "total": 4,
            "sent": 4,
            "blocked": 0,
            "preflight": 0,
            "failed": 0,
            "cors_rejected": 0,
            "by_type": {"manifest": 1, "segment": 3},
            "responses": {"2xx": 4},
            "statuses": {"200": 4},
        },
        "policy": {
            "dns": "public",
            "origin_policy": "exact_target_https",
            "exact_origin": True,
            "csp_target_only": True,
            "credentials_forbidden": True,
            "redirects_blocked": 0,
            "private_network_blocked": 0,
            "local_proxy_requests": 0,
            "csp_violations": 0,
            "local_assets": 2,
            "page_policy_blocks": {},
        },
        "media": {
            "ready_state": 4,
            "media_error_code": None,
            "play_rejected": False,
            "hls_supported": True,
            "hls_fatal": None,
            "hls_error_count": 0,
            "hls_has_video": True,
            "hls_audio_only": False,
            "fatal_error": False,
        },
    }


def _iter_string_values(value: object) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        strings: list[str] = []
        for item in value.values():
            strings.extend(_iter_string_values(item))
        return strings
    if isinstance(value, list):
        strings = []
        for item in value:
            strings.extend(_iter_string_values(item))
        return strings
    return []


class FakeHeaders:
    def __init__(self, values: dict[str, str]) -> None:
        self._values = {key.lower(): value for key, value in values.items()}

    def get(self, key: str, default: str | None = None) -> str | None:
        return self._values.get(key.lower(), default)


class FakeResponse:
    def __init__(
        self,
        body: bytes,
        *,
        status: int = 200,
        final_url: str | None = None,
        content_type: str = "application/json; charset=utf-8",
        content_length: str | None = None,
    ) -> None:
        self._body = io.BytesIO(body)
        self.status = status
        self._final_url = final_url
        headers = {"Content-Type": content_type}
        if content_length is not None:
            headers["Content-Length"] = content_length
        self.headers = FakeHeaders(headers)
        self.closed = False

    def geturl(self) -> str:
        return self._final_url or ""

    def read(self, size: int = -1) -> bytes:
        return self._body.read(size)

    def close(self) -> None:
        self.closed = True


class FakeOpener:
    def __init__(self, response: object) -> None:
        self.response = response
        self.requests: list[urllib.request.Request] = []
        self.timeouts: list[float] = []

    def open(self, request: urllib.request.Request, timeout: float = 0) -> object:
        self.requests.append(request)
        self.timeouts.append(timeout)
        if isinstance(self.response, BaseException):
            raise self.response
        if isinstance(self.response, type) and issubclass(self.response, BaseException):
            raise self.response(request.full_url)
        return self.response


class CatalogModelTests(unittest.TestCase):
    def test_loads_real_repo_model_without_network(self) -> None:
        model = rv.load_catalog_model(REPO_ROOT)
        self.assertEqual(len(model.sources), 6)
        self.assertEqual(len(set(model.sources)), 6)
        for source in model.sources:
            self.assertIn(source, model.providers)
            self.assertTrue(model.providers[source].base.startswith("https://"))
            self.assertTrue(callable(model.host_matchers[source]))

    def test_loads_synthetic_special_and_suffix_matchers(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            _write_fixture(root)
            model = rv.load_catalog_model(root)
        self.assertEqual(model.sources, SYNTHETIC_SOURCES)
        self.assertTrue(model.host_matchers["aa"]("cdn.aa.example"))
        self.assertTrue(model.host_matchers["aa"]("edge.cdn.aa.example"))
        self.assertFalse(model.host_matchers["aa"]("evil-cdn.aa.example"))
        self.assertFalse(model.host_matchers["aa"]("cdn.aa.example.evil"))
        self.assertTrue(model.host_matchers["cc"]("play.cc12.example"))
        self.assertTrue(model.host_matchers["cc"]("bf.cc99.example"))
        self.assertFalse(model.host_matchers["cc"]("play.cc123.example"))
        self.assertTrue(model.host_matchers["dd"]("dd-media.example"))
        self.assertFalse(model.host_matchers["dd"]("x.dd-media.example"))
        self.assertFalse(model.host_matchers["ff"]("anything.example"))
        self.assertTrue(model.is_excluded_type("伦理片"))
        self.assertTrue(model.is_excluded_type("预告"))
        self.assertFalse(model.is_excluded_type("动作片"))


class MetadataFetchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.base = "https://api.aa.example/api.php/provide/vod/"
        self.endpoint = self.base + "?ac=detail&pg=1"

    def test_request_is_anonymous_and_bounded_json(self) -> None:
        payload = {"list": [{"vod_id": 1, "vod_name": "x"}], "pagecount": 1}
        response = FakeResponse(
            json.dumps(payload).encode("utf-8"),
            final_url=self.endpoint,
            content_length=str(len(json.dumps(payload))),
        )
        opener = FakeOpener(response)
        result = rv.fetch_metadata_json(self.base, opener=opener, timeout=3.0, max_bytes=1024)
        self.assertEqual(result, payload)
        self.assertEqual(len(opener.requests), 1)
        self.assertEqual(opener.timeouts, [3.0])
        request = opener.requests[0]
        self.assertEqual(request.full_url, self.endpoint)
        self.assertEqual(request.get_method(), "GET")
        headers = {key.lower(): value for key, value in request.header_items()}
        self.assertEqual(headers.get("accept"), "application/json")
        for forbidden in ("cookie", "authorization", "referer", "origin", "range"):
            self.assertNotIn(forbidden, headers)
        self.assertTrue(response.closed)

    def test_redirect_status_is_rejected_without_following(self) -> None:
        opener = FakeOpener(
            urllib.error.HTTPError(
                self.endpoint,
                302,
                "Found",
                None,
                io.BytesIO(b""),
            )
        )
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=opener)
        self.assertEqual(caught.exception.code, "redirect_rejected")

    def test_changed_final_url_is_rejected(self) -> None:
        response = FakeResponse(
            b'{"list":[]}',
            final_url="https://other.aa.example/api.php/provide/vod/?ac=detail&pg=1",
        )
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=FakeOpener(response))
        self.assertEqual(caught.exception.code, "redirect_rejected")
        self.assertTrue(response.closed)

    def test_non_json_content_type_is_rejected(self) -> None:
        response = FakeResponse(b'{"list":[]}', final_url=self.endpoint, content_type="video/mp2t")
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=FakeOpener(response))
        self.assertEqual(caught.exception.code, "content_type_not_json")
        self.assertEqual(caught.exception.stage, "json")

    def test_declared_and_streamed_oversize_are_rejected(self) -> None:
        declared = FakeResponse(
            b"{}",
            final_url=self.endpoint,
            content_length="999999",
        )
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=FakeOpener(declared), max_bytes=32)
        self.assertEqual(caught.exception.code, "response_too_large")

        streamed = FakeResponse(b'{"list":["' + b"x" * 80 + b'"]}', final_url=self.endpoint)
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=FakeOpener(streamed), max_bytes=32)
        self.assertEqual(caught.exception.code, "response_too_large")
        self.assertTrue(streamed.closed)

    def test_playlist_bytes_in_json_response_are_rejected(self) -> None:
        response = FakeResponse(b"#EXTM3U\n#EXT-X-VERSION:3\n", final_url=self.endpoint)
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=FakeOpener(response))
        self.assertEqual(caught.exception.code, "media_playlist_rejected")

    def test_invalid_json_and_payload_shape_are_distinct(self) -> None:
        bad_json = FakeResponse(b"not json", final_url=self.endpoint)
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=FakeOpener(bad_json))
        self.assertEqual((caught.exception.code, caught.exception.stage), ("json_invalid", "json"))

        bad_shape = FakeResponse(b'{"class":[]}', final_url=self.endpoint)
        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=FakeOpener(bad_shape))
        self.assertEqual((caught.exception.code, caught.exception.stage), ("payload_shape_invalid", "payload"))

    def test_non_finite_json_values_are_rejected(self) -> None:
        cases = (
            ("literal_nan", b'{"list":[],"value":NaN}'),
            ("literal_infinity", b'{"list":[],"value":Infinity}'),
            ("literal_negative_infinity", b'{"list":[],"value":-Infinity}'),
            ("overflow_float", b'{"list":[],"value":1e999}'),
            ("overflow_negative_float", b'{"list":[],"value":-1e999}'),
            ("nested_nan", b'{"list":[{"vod_id":1,"ratio":NaN}]}'),
            ("nested_overflow", b'{"list":[{"vod_id":1,"ratio":{"value":1e999}}]}'),
            ("top_level_nan", b"NaN"),
            ("top_level_overflow", b"1e999"),
        )
        for name, body in cases:
            with self.subTest(name=name):
                response = FakeResponse(body, final_url=self.endpoint)
                with self.assertRaises(rv.MetadataRejected) as caught:
                    rv.fetch_metadata_json(self.base, opener=FakeOpener(response))
                self.assertEqual(
                    (caught.exception.code, caught.exception.stage),
                    ("json_non_finite", "json"),
                )
                self.assertTrue(response.closed)

    def test_finite_json_numbers_remain_accepted(self) -> None:
        body = (
            b'{"list":[],"max":1.7976931348623157e308,'
            b'"small":1e-999,"int":9007199254740993,"neg":-1.5}'
        )
        response = FakeResponse(body, final_url=self.endpoint)
        payload = rv.fetch_metadata_json(self.base, opener=FakeOpener(response))
        self.assertEqual(payload["list"], [])
        self.assertEqual(payload["max"], 1.7976931348623157e308)
        self.assertEqual(payload["small"], 0.0)
        self.assertEqual(payload["int"], 9007199254740993)
        self.assertEqual(payload["neg"], -1.5)
        self.assertTrue(response.closed)

    def test_non_finite_json_keeps_real_mime_gate(self) -> None:
        for name, body in (
            ("nan", b'{"list":[],"value":NaN}'),
            ("infinity", b'{"list":[],"value":Infinity}'),
            ("negative_infinity", b'{"list":[],"value":-Infinity}'),
            ("overflow_float", b'{"list":[],"value":1e999}'),
        ):
            with self.subTest(name=name):
                response = FakeResponse(
                    body,
                    final_url=self.endpoint,
                    content_type="text/html; charset=utf-8",
                )
                with self.assertRaises(rv.MetadataRejected) as caught:
                    rv.fetch_metadata_json(self.base, opener=FakeOpener(response))
                self.assertEqual(
                    (caught.exception.code, caught.exception.stage),
                    ("content_type_not_json", "json"),
                )
                self.assertTrue(response.closed)

    def test_transport_errors_have_distinct_sanitized_codes(self) -> None:
        import socket

        class DnsFailOpener(FakeOpener):
            def open(self, request: urllib.request.Request, timeout: float = 0) -> object:
                raise urllib.error.URLError(socket.gaierror(-2, "x"))

        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=DnsFailOpener(None))
        self.assertEqual(caught.exception.code, "dns_error")

        class RefusedOpener(FakeOpener):
            def open(self, request: urllib.request.Request, timeout: float = 0) -> object:
                raise urllib.error.URLError(ConnectionRefusedError("x"))

        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=RefusedOpener(None))
        self.assertEqual(caught.exception.code, "connection_refused")

        class GenericFailOpener(FakeOpener):
            def open(self, request: urllib.request.Request, timeout: float = 0) -> object:
                raise urllib.error.URLError(OSError("x"))

        with self.assertRaises(rv.MetadataRejected) as caught:
            rv.fetch_metadata_json(self.base, opener=GenericFailOpener(None))
        self.assertEqual(caught.exception.code, "network_error")

    def test_default_opener_disables_proxy_and_verifies_tls(self) -> None:
        opener = rv._verified_opener()
        proxy_handlers = [h for h in opener.handlers if isinstance(h, urllib.request.ProxyHandler)]
        https_handlers = [h for h in opener.handlers if isinstance(h, urllib.request.HTTPSHandler)]
        self.assertEqual(proxy_handlers, [])
        self.assertEqual(len(https_handlers), 1)
        context = https_handlers[0]._context
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)


class MediaQualificationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.matcher = lambda host: host == "cdn.aa.example" or host.endswith(".cdn.aa.example")

    def test_accepts_only_https_registered_unsigned_hls(self) -> None:
        accepted, reason = rv.qualify_media_url(
            "aa", self.matcher, "https://edge.cdn.aa.example/path/master.m3u8"
        )
        self.assertIsNone(reason)
        self.assertEqual(accepted, "https://edge.cdn.aa.example/path/master.m3u8")

        cases = {
            "http://edge.cdn.aa.example/a.m3u8": "not_https",
            "https://user:pass@cdn.aa.example/a.m3u8": "credentials_not_allowed",
            "https://cdn.aa.example:444/a.m3u8": "port_not_allowed",
            "https://evil-cdn.aa.example/a.m3u8": "host_not_registered",
            "https://cdn.aa.example/a.mp4": "not_hls_manifest",
            "https://cdn.aa.example/a.m3u8?sign=abc": "query_or_fragment_not_allowed",
            "https://cdn.aa.example/a.m3u8?quality=high": "query_or_fragment_not_allowed",
            "https://cdn.aa.example/a.m3u8?": "query_or_fragment_not_allowed",
            "https://cdn.aa.example/a.m3u8#frag": "query_or_fragment_not_allowed",
            "https://127.0.0.1/a.m3u8": "ip_literal_not_allowed",
            "https://cdn.aa.example/a m3u8": "url_control_character",
        }
        for url, expected in cases.items():
            with self.subTest(url=url):
                candidate, reason = rv.qualify_media_url("aa", self.matcher, url)
                self.assertIsNone(candidate)
                self.assertEqual(reason, expected)

    def test_existing_iq_port_exception_is_source_scoped(self) -> None:
        candidate, reason = rv.qualify_media_url(
            "iq", self.matcher, "https://cdn.aa.example:65/live/master.m3u8"
        )
        self.assertEqual(candidate, "https://cdn.aa.example:65/live/master.m3u8")
        self.assertIsNone(reason)
        candidate, reason = rv.qualify_media_url(
            "aa", self.matcher, "https://cdn.aa.example:65/live/master.m3u8"
        )
        self.assertIsNone(candidate)
        self.assertEqual(reason, "port_not_allowed")

    def test_episode_parser_uses_first_group_with_accepted_url(self) -> None:
        counts = rv._empty_funnel()
        play = (
            "bad$https://wrong.example/a.m3u8#"
            "正片$https://cdn.aa.example/a.m3u8?sign=x#"
            "HD$https://cdn.aa.example/good.m3u8#"
        )
        urls = rv._parse_episode_urls("aa", self.matcher, play, counts)
        self.assertEqual(urls, ["https://cdn.aa.example/good.m3u8"])
        self.assertEqual(counts["episode_entries_seen"], 3)
        self.assertEqual(counts["media_urls_seen"], 3)
        self.assertEqual(counts["rejections"]["host_not_registered"], 1)
        self.assertEqual(counts["rejections"]["query_or_fragment_not_allowed"], 1)

        bare_counts = rv._empty_funnel()
        bare = rv._parse_episode_urls(
            "aa",
            self.matcher,
            "https://cdn.aa.example/bare.m3u8",
            bare_counts,
        )
        self.assertEqual(bare, [])
        self.assertEqual(bare_counts["rejections"]["bare_url_without_label"], 1)


class SanitizerTests(unittest.TestCase):
    def test_probe_result_keeps_only_fixed_fields_and_enum_values(self) -> None:
        raw = _valid_probe_payload()
        raw.update(
            {
                "cookies": [{"name": "sid", "value": "secret-cookie"}],
                "targets": {"url": "https://secret.example/a.m3u8", "host": "secret.example"},
                "note": "freeform note must be dropped",
                "freeform": "任意文本不得保留",
                "url": "https://secret.example/a.m3u8",
                "host": "secret.example",
                "title": "third-party title",
                "headers": {"cookie": "sid=secret", "referer": "https://secret.example/x"},
                "nested": {"final_url": "https://secret.example/final", "body": "raw body"},
                "list": ["https://secret.example/a", "safe_token"],
            }
        )
        raw["requests"] = {
            **raw["requests"],  # type: ignore[dict-item]
            "cookies": "sid=secret",
            "targets": ["https://secret.example"],
            "note": "freeform",
            "by_type": {"manifest": 1, "secret_token": 2},
            "statuses": {"200": 4, "secret": 1},
        }
        raw["policy"] = {
            **raw["policy"],  # type: ignore[dict-item]
            "cookies": "sid=secret",
            "targets": {"url": "https://secret.example"},
            "note": "freeform",
            "page_policy_blocks": {"redirect_blocked": 0, "secret_event": 1},
        }
        raw["media"] = {
            **raw["media"],  # type: ignore[dict-item]
            "cookies": "sid=secret",
            "targets": "https://secret.example",
            "note": "freeform",
        }
        sanitized = rv.sanitize_probe_result(raw)
        serialized = json.dumps(sanitized, ensure_ascii=False)
        self.assertEqual(sanitized["status"], "ok")
        self.assertEqual(sanitized["reason"], "playback_sustained")
        self.assertEqual(sanitized["requests"]["sent"], 4)
        self.assertEqual(sanitized["requests"]["by_type"], {"manifest": 1})
        self.assertEqual(sanitized["requests"]["statuses"], {"200": 4})
        self.assertEqual(sanitized["policy"]["page_policy_blocks"], {"redirect_blocked": 0})
        self.assertNotIn("cookies", serialized)
        self.assertNotIn("targets", serialized)
        self.assertNotIn("note", serialized)
        self.assertNotIn("freeform", serialized)
        self.assertNotIn("headers", serialized)
        self.assertNotIn("secret", serialized)
        self.assertNotIn("third-party", serialized)
        self.assertNotIn("https://", serialized)
        self.assertNotIn("任意文本", serialized)
        allowed_strings = (
            rv._PROBE_STATUSES
            | rv._PROBE_REASONS
            | rv._PROBE_KINDS
            | rv._PAGE_ORIGIN_TYPES
            | rv._FIRST_SIGNAL_KINDS
            | rv._POLICY_DNS_VALUES
            | rv._ORIGIN_POLICIES
            | frozenset({"fatal"})
        )
        for text in _iter_string_values(sanitized):
            self.assertIn(text, allowed_strings)
        self.assertEqual(rv._probe_outcome(sanitized), "passed_sustained")

    def test_probe_result_discards_arbitrary_text_and_unknown_enums(self) -> None:
        raw = _valid_probe_payload()
        raw.update(
            {
                "reason": "arbitrary freeform reason with https://secret.example",
                "kind": "real-chrome custom runner",
                "page_origin_type": "https://secret.example/page",
                "first_signal_kind": "custom signal text",
                "note": "third party note",
                "targets": {"url": "https://secret.example"},
            }
        )
        raw["media"] = {**raw["media"], "hls_fatal": "secret-manifest-detail https://secret.example"}  # type: ignore[dict-item]
        sanitized = rv.sanitize_probe_result(raw)
        serialized = json.dumps(sanitized, ensure_ascii=False)
        self.assertEqual(sanitized["status"], "ok")
        self.assertNotIn("reason", sanitized)
        self.assertNotIn("kind", sanitized)
        self.assertNotIn("page_origin_type", sanitized)
        self.assertNotIn("first_signal_kind", sanitized)
        self.assertEqual(sanitized["media"]["hls_fatal"], "fatal")
        self.assertNotIn("secret", serialized)
        self.assertNotIn("arbitrary", serialized)
        self.assertNotIn("third party", serialized)
        self.assertEqual(rv._probe_outcome(sanitized), "failed")

        for invalid in (None, "freeform string", ["https://secret.example"], 42):
            with self.subTest(invalid=invalid):
                sanitized_invalid = rv.sanitize_probe_result(invalid)
                self.assertEqual(sanitized_invalid, {"status": "invalid_input"})
                self.assertEqual(rv._probe_outcome(sanitized_invalid), "rejected")


class ProbeOutcomeTests(unittest.TestCase):
    def test_strict_success_requires_all_conditions(self) -> None:
        self.assertEqual(
            rv._probe_outcome(rv.sanitize_probe_result(_valid_probe_payload())),
            "passed_sustained",
        )
        # Original control-2 numbers re-evaluated offline: 7.164/7.087 against 8 s.
        original_control = _valid_probe_payload()
        original_control.update(
            {
                "progress_delta_s": 7.087,
                "effective_window_s": 7.164,
                "progress_ratio": 0.989,
                "progress_increments": 97,
            }
        )
        original_control["requests"] = {**original_control["requests"], "sent": 58, "failed": 2}  # type: ignore[dict-item]
        self.assertEqual(rv._probe_outcome(original_control), "passed_sustained")

    def test_status_taxonomy_is_preserved_without_false_pass(self) -> None:
        for status, expected in (
            ("partial", "partial"),
            ("policy_blocked", "policy_blocked"),
            ("not_playable", "failed"),
            ("network_untested", "untested"),
            ("environment_unavailable", "untested"),
            ("invalid_input", "rejected"),
            ("unknown_status", "unknown"),
        ):
            with self.subTest(status=status):
                payload = _valid_probe_payload()
                payload["status"] = status
                self.assertEqual(rv._probe_outcome(payload), expected)

    def test_status_ok_requires_positive_sent_and_first_frame(self) -> None:
        zero_sent = _valid_probe_payload()
        zero_sent["requests"] = {**zero_sent["requests"], "sent": 0}  # type: ignore[dict-item]
        self.assertEqual(rv._probe_outcome(zero_sent), "partial")

        missing_requests = _valid_probe_payload()
        missing_requests.pop("requests")
        self.assertEqual(rv._probe_outcome(missing_requests), "partial")

        no_frame = _valid_probe_payload()
        no_frame["first_frame"] = False
        self.assertEqual(rv._probe_outcome(no_frame), "partial")

        audio_only = _valid_probe_payload()
        audio_only["first_frame"] = False
        audio_only["first_audio"] = True
        self.assertEqual(rv._probe_outcome(audio_only), "partial")

    def test_status_ok_requires_no_policy_blocks(self) -> None:
        cases = (
            ("requests.blocked", lambda payload: payload["requests"].__setitem__("blocked", 1)),  # type: ignore[union-attr]
            ("exact_origin_false", lambda payload: payload["policy"].__setitem__("exact_origin", False)),  # type: ignore[union-attr]
            ("dns_private", lambda payload: payload["policy"].__setitem__("dns", "private_ip")),  # type: ignore[union-attr]
            ("redirects_blocked", lambda payload: payload["policy"].__setitem__("redirects_blocked", 1)),  # type: ignore[union-attr]
            ("private_network_blocked", lambda payload: payload["policy"].__setitem__("private_network_blocked", 1)),  # type: ignore[union-attr]
            ("local_proxy_requests", lambda payload: payload["policy"].__setitem__("local_proxy_requests", 1)),  # type: ignore[union-attr]
            ("csp_violations", lambda payload: payload["policy"].__setitem__("csp_violations", 1)),  # type: ignore[union-attr]
            ("page_policy_blocks", lambda payload: payload["policy"].__setitem__("page_policy_blocks", {"redirect_blocked": 1})),  # type: ignore[union-attr]
        )
        for label, mutate in cases:
            with self.subTest(case=label):
                payload = _valid_probe_payload()
                mutate(payload)
                self.assertEqual(rv._probe_outcome(payload), "policy_blocked")

    def test_status_ok_requires_no_fatal_media_error(self) -> None:
        cases = (
            ("fatal_error", "fatal_error", True),
            ("hls_fatal", "hls_fatal", "fatal"),
            ("media_error_code", "media_error_code", 3),
            ("hls_supported", "hls_supported", False),
        )
        for label, key, value in cases:
            with self.subTest(case=label):
                payload = _valid_probe_payload()
                payload["media"][key] = value  # type: ignore[index]
                self.assertEqual(rv._probe_outcome(payload), "failed")

    def test_status_ok_requires_sixty_percent_of_full_duration(self) -> None:
        # Exactly 60% of 8 s passes for both effective window and steady progress.
        boundary = _valid_probe_payload()
        boundary.update({"effective_window_s": 4.8, "progress_delta_s": 4.8})
        self.assertEqual(rv._probe_outcome(boundary), "passed_sustained")

        for key in ("effective_window_s", "progress_delta_s"):
            with self.subTest(short=key):
                payload = _valid_probe_payload()
                payload[key] = 4.79
                self.assertEqual(rv._probe_outcome(payload), "partial")

        for key in ("duration_s", "effective_window_s", "progress_delta_s"):
            with self.subTest(missing=key):
                payload = _valid_probe_payload()
                payload.pop(key)
                self.assertEqual(rv._probe_outcome(payload), "partial")

        not_sustained = _valid_probe_payload()
        not_sustained["sustained_progress"] = False
        self.assertEqual(rv._probe_outcome(not_sustained), "partial")

        longer = _valid_probe_payload()
        longer.update(
            {"duration_s": 10.0, "effective_window_s": 6.0, "progress_delta_s": 6.0}
        )
        self.assertEqual(rv._probe_outcome(longer), "passed_sustained")
        longer["progress_delta_s"] = 5.99
        self.assertEqual(rv._probe_outcome(longer), "partial")

    def test_legacy_loose_fields_no_longer_pass(self) -> None:
        legacy_cases = (
            {"ok": True, "playing": True, "ready": True},
            {"ok": True, "status": "playing"},
            {"ok": True, "status": "ready"},
            {"ok": True, "playing": True, "progress_seconds": 1.0},
            {"sustained_playback": True},
            {"ok": True, "samples": [{"current_time": 0.0}, {"current_time": 2.0}]},
            {
                "status": "ok",
                "playing": True,
                "sustained_progress": True,
                "requests": {"sent": 4},
            },
        )
        for raw in legacy_cases:
            with self.subTest(raw=raw):
                self.assertNotEqual(rv._probe_outcome(rv.sanitize_probe_result(raw)), "passed_sustained")

        def explode(*_args: object, **_kwargs: object) -> dict[str, object]:
            raise RuntimeError("https://secret.example/should-not-leak")

        call = rv._call_probe(explode, "https://secret.example/x.m3u8", seconds=8)
        self.assertEqual(call["result_outcome"], "unknown")
        self.assertNotIn("secret.example", json.dumps(call, ensure_ascii=False))


class LiveFlowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.repo = Path(self.temp.name)
        _write_fixture(self.repo)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def _row(
        self,
        index: int,
        *,
        name: str,
        type_name: str = "动作片",
        url: str = "https://cdn.aa.example/v/a.m3u8#正片$https://cdn.aa.example/v/a.m3u8",
    ) -> dict[str, object]:
        return {
            "vod_id": index,
            "vod_name": name,
            "type_name": type_name,
            "vod_class": "",
            "vod_tag": "",
            "vod_remarks": "",
            "vod_play_url": url,
        }

    def _payload(self, source: str, rows: list[dict[str, object]]) -> dict[str, object]:
        return {"pagecount": 1, "list": rows}

    def _url_for(self, source: str, index: int) -> str:
        if source == "cc":
            host = "play.cc12.example"
        elif source == "dd":
            host = "dd-media.example"
        else:
            host = f"cdn.{source}.example"
        return f"https://{host}/v/{index}.m3u8"

    def _play(self, source: str, index: int) -> str:
        url = self._url_for(source, index)
        return f"正片${url}"

    def test_funnel_cap_and_separate_control_probe(self) -> None:
        calls: list[tuple[str, str, dict[str, object]]] = []
        metadata_calls: list[str] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append((url, kind, dict(kwargs)))
            return {
                "status": "ok",
                "reason": "playback_sustained",
                "kind": "hls",
                "duration_s": 8.0,
                "elapsed_s": 8.1,
                "first_frame": True,
                "playing": True,
                "sustained_progress": True,
                "progress_delta_s": 4.8,
                "effective_window_s": 4.8,
                "requests": {
                    "total": 4,
                    "sent": 4,
                    "blocked": 0,
                    "responses": {"2xx": 4},
                },
                "policy": {
                    "redirects_blocked": 0,
                    "private_network_blocked": 0,
                    "local_proxy_requests": 0,
                    "csp_violations": 0,
                    "page_policy_blocks": {},
                },
                "media": {
                    "fatal_error": False,
                    "hls_fatal": None,
                    "media_error_code": None,
                },
                "url": url,
                "title": "raw-title",
                "headers": {"cookie": "secret"},
                "cookies": ["sid=secret"],
                "targets": ["https://secret.example"],
                "note": "freeform note",
            }

        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            metadata_calls.append(provider.key)
            rows = [
                self._row(1, name="restricted", type_name="成人片", url=self._play(provider.key, 1)),
                self._row(2, name="policy", type_name="预告", url=self._play(provider.key, 2)),
                self._row(3, name="ordinary movie", type_name="动作片", url=self._play(provider.key, 3)),
                self._row(
                    4,
                    name="公开资讯发布",
                    type_name="资讯",
                    url=self._play(provider.key, 4),
                ),
                self._row(
                    5,
                    name="Open movie trailer",
                    type_name="电影",
                    url=self._play(provider.key, 5),
                ),
                self._row(
                    6,
                    name="公开资讯签名地址",
                    type_name="资讯",
                    url=f"https://{self._url_for(provider.key, 6).split('://', 1)[1]}?sign=abc",
                ),
            ]
            return self._payload(provider.key, rows)

        control = "https://official.example.test/hls/control.m3u8"
        authorization_evidence = {
            self._url_for(source, index): f"external_ref_{source}_{index}"
            for source in SYNTHETIC_SOURCES
            for index in (4, 5)
        }
        report = rv.run_live(
            self.repo,
            metadata_fetcher=fetcher,
            probe_func=probe,
            official_hls_url=control,
            authorization_evidence=authorization_evidence,
            source_delay=0,
        )
        self.assertEqual(metadata_calls, list(SYNTHETIC_SOURCES))
        self.assertEqual(len(calls), 4)
        self.assertEqual(calls[0][1], "hls")
        self.assertEqual(calls[0][2], {"seconds": 8})
        self.assertEqual(calls[-1], (control, "hls", {"seconds": 8}))
        self.assertEqual(report["totals"]["requested"], 6)
        self.assertEqual(report["totals"]["rows_received"], 36)
        self.assertEqual(report["totals"]["rows_restricted_excluded"], 6)
        self.assertEqual(report["totals"]["rows_catalog_excluded"], 6)
        self.assertEqual(report["totals"]["rows_initial_screen_not_matched"], 6)
        self.assertEqual(report["totals"]["rows_initial_screen"], 18)
        self.assertEqual(report["totals"]["media_urls_accepted"], 10)
        self.assertEqual(report["totals"]["initial_screen_candidates"], 10)
        self.assertEqual(report["totals"]["rows_authorization_pending"], 0)
        self.assertEqual(report["totals"]["rows_authorization_verified"], 10)
        self.assertEqual(report["totals"]["rows_probe_eligible"], 10)
        self.assertEqual(report["totals"]["candidates_collected"], 10)
        self.assertEqual(report["totals"]["selected_for_probe"], 3)
        self.assertEqual(report["totals"]["probe_calls"], 3)
        self.assertEqual(len(report["probes"]), 3)
        self.assertEqual([item["source"] for item in report["probes"]], ["aa", "bb", "cc"])
        for item in report["probes"]:
            self.assertNotIn("https://", json.dumps(item, ensure_ascii=False))
            self.assertEqual(item["result_outcome"], "passed_sustained")
            self.assertEqual(item["result"]["status"], "ok")
            self.assertTrue(item["result"]["sustained_progress"])
            self.assertEqual(item["result"]["requests"]["sent"], 4)
            self.assertNotIn("url", item["result"])
            self.assertNotIn("title", item["result"])
        self.assertTrue(report["official_control"]["separate_from_maccms_funnel"])
        self.assertTrue(report["official_control"]["called"])
        self.assertEqual(report["official_control"]["result_outcome"], "passed_sustained")
        serialized = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("https://", serialized)
        self.assertNotIn(".example", serialized)
        self.assertNotIn("raw-title", serialized)
        self.assertNotIn("公开资讯", serialized)
        self.assertNotIn("external_ref", serialized)
        self.assertFalse(report["authorization"]["metadata_keywords_are_authorization"])
        self.assertFalse(report["authorization"]["category_keywords_are_authorization"])
        self.assertTrue(report["authorization"]["independent_evidence_required_before_browser_probe"])

    def test_no_qualified_candidates_records_zero_maccms_probes(self) -> None:
        calls: list[str] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append(kind)
            return {
                "status": "partial",
                "reason": "playing_without_first_frame",
                "playing": True,
                "sustained_progress": False,
                "requests": {"sent": 2},
            }

        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            return self._payload(
                provider.key,
                [
                    self._row(
                        1,
                        name="ordinary film",
                        type_name="动作片",
                        url=self._play(provider.key, 1),
                    )
                ],
            )

        control = "https://official.example.test/control.m3u8"
        report = rv.run_live(
            self.repo,
            metadata_fetcher=fetcher,
            probe_func=probe,
            official_hls_url=control,
            source_delay=0,
        )
        self.assertEqual(calls, ["hls"])
        self.assertEqual(report["totals"]["candidates_collected"], 0)
        self.assertEqual(report["totals"]["selected_for_probe"], 0)
        self.assertEqual(report["totals"]["probe_calls"], 0)
        self.assertEqual(report["probes"], [])
        self.assertTrue(report["official_control"]["called"])
        for source in SYNTHETIC_SOURCES:
            self.assertEqual(report["funnel_by_source"][source]["outcome"], "no_initial_screen_candidate")

    def test_initial_screen_keywords_never_authorize_browser_probe(self) -> None:
        calls: list[str] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append(kind)
            raise AssertionError("metadata keyword screen must not authorize a probe")

        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            return self._payload(
                provider.key,
                [
                    self._row(
                        1,
                        name="公开资讯开放电影预告",
                        type_name="资讯",
                        url=self._play(provider.key, 1),
                    )
                ],
            )

        report = rv.run_live(
            self.repo,
            metadata_fetcher=fetcher,
            probe_func=probe,
            source_delay=0,
        )
        self.assertEqual(calls, [])
        self.assertEqual(report["totals"]["rows_initial_screen"], 6)
        self.assertEqual(report["totals"]["rows_authorization_pending"], 5)
        self.assertEqual(report["totals"]["rows_authorization_verified"], 0)
        self.assertEqual(report["totals"]["candidates_collected"], 0)
        self.assertEqual(report["totals"]["probe_calls"], 0)
        self.assertEqual(report["probes"], [])
        for source in SYNTHETIC_SOURCES[:5]:
            self.assertEqual(
                report["funnel_by_source"][source]["outcome"],
                "authorization_pending",
            )
        self.assertEqual(
            report["funnel_by_source"]["ff"]["outcome"],
            "no_authorized_candidate",
        )
        self.assertFalse(report["authorization"]["metadata_keywords_are_authorization"])
        self.assertFalse(report["authorization"]["category_keywords_are_authorization"])
        self.assertNotIn("https://", json.dumps(report, ensure_ascii=False))

    def test_invalid_authorization_evidence_is_still_pending(self) -> None:
        calls: list[str] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append(kind)
            return {"ok": True}

        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            return self._payload(
                provider.key,
                [
                    self._row(
                        1,
                        name="公开资讯",
                        type_name="资讯",
                        url=self._play(provider.key, 1),
                    )
                ],
            )

        evidence = {
            self._url_for(source, 1): "https://not-an-evidence-token.example"
            for source in SYNTHETIC_SOURCES
        }
        report = rv.run_live(
            self.repo,
            metadata_fetcher=fetcher,
            probe_func=probe,
            authorization_evidence=evidence,
            source_delay=0,
        )
        self.assertEqual(calls, [])
        self.assertEqual(report["totals"]["rows_authorization_pending"], 5)
        self.assertEqual(report["totals"]["candidates_collected"], 0)

    def test_environment_block_before_egress_is_untested(self) -> None:
        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            return {
                "status": "environment_unavailable",
                "reason": "local_harness_bind_failed",
                "requests": {"total": 0, "sent": 0, "blocked": 0},
            }

        control = "https://official.example.test/control.m3u8"
        report = rv.run_live(
            self.repo,
            metadata_fetcher=lambda provider: self._payload(provider.key, []),
            probe_func=probe,
            official_hls_url=control,
            source_delay=0,
        )
        self.assertEqual(report["official_control"]["result_outcome"], "untested")

    def test_metadata_failure_is_not_retried_and_other_sources_continue(self) -> None:
        calls: list[str] = []

        def fetcher(provider: rv.ProviderSpec) -> dict[str, object]:
            calls.append(provider.key)
            if provider.key in {"aa", "cc"}:
                raise rv.MetadataRejected("redirect_rejected")
            if provider.key == "bb":
                raise rv.MetadataRejected("json_invalid", "json")
            return self._payload(provider.key, [])

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            raise AssertionError("no candidate should be probed")

        report = rv.run_live(
            self.repo,
            metadata_fetcher=fetcher,
            probe_func=probe,
            source_delay=0,
        )
        self.assertEqual(calls, list(SYNTHETIC_SOURCES))
        self.assertEqual(report["funnel_by_source"]["aa"]["outcome"], "redirect_rejected")
        self.assertEqual(report["funnel_by_source"]["aa"]["requested"], 1)
        self.assertEqual(report["funnel_by_source"]["bb"]["http_ok"], 1)
        self.assertEqual(report["funnel_by_source"]["bb"]["json_ok"], 0)
        self.assertEqual(report["funnel_by_source"]["bb"]["outcome"], "json_invalid")
        self.assertEqual(report["totals"]["requested"], 6)
        self.assertEqual(report["totals"]["probe_calls"], 0)
        self.assertFalse(report["official_control"]["called"])

    def test_missing_real_browser_is_reported_without_url_leak(self) -> None:
        original = rv._load_real_browser_probe
        try:
            rv._load_real_browser_probe = lambda: (None, "real_browser_missing")
            report = rv.run_live(
                self.repo,
                metadata_fetcher=lambda provider: self._payload(provider.key, []),
                official_hls_url="https://official.example.test/control.m3u8",
                source_delay=0,
            )
        finally:
            rv._load_real_browser_probe = original
        self.assertEqual(report["limits"]["real_browser_limitation"], "real_browser_missing")
        self.assertFalse(report["official_control"]["called"])
        self.assertEqual(report["official_control"]["reason"], "real_browser_unavailable")
        self.assertEqual(report["official_control"]["result_outcome"], "untested")
        self.assertNotIn(".example", json.dumps(report, ensure_ascii=False))

    def test_control_only_never_requests_metadata(self) -> None:
        calls: list[tuple[str, str, dict[str, object]]] = []

        def probe(url: str, kind: str, **kwargs: object) -> dict[str, object]:
            calls.append((url, kind, dict(kwargs)))
            return {
                "status": "partial",
                "reason": "no_sustained_progress",
                "playing": True,
                "sustained_progress": False,
                "requests": {"sent": 2, "blocked": 0},
            }

        control = "https://official.example.test/control.m3u8"
        report = rv.run_control_only(control, probe_func=probe)
        self.assertEqual(calls, [(control, "hls", {"seconds": 8})])
        self.assertEqual(report["metadata_requests"], 0)
        self.assertEqual(report["builtin_media_probes"], 0)
        self.assertEqual(report["official_control"]["result_outcome"], "partial")
        self.assertNotIn(".example", json.dumps(report, ensure_ascii=False))

    def test_control_url_rejects_credentials_query_signature_and_fragment(self) -> None:
        self.assertIsNone(rv._validate_control_url("https://u:p@official.example.test/a.m3u8"))
        self.assertIsNone(rv._validate_control_url("https://official.example.test/a.m3u8?token=x"))
        self.assertIsNone(rv._validate_control_url("https://official.example.test/a.m3u8?quality=high"))
        self.assertIsNone(rv._validate_control_url("https://official.example.test/a.m3u8?"))
        self.assertIsNone(rv._validate_control_url("https://official.example.test/a.m3u8#x"))
        self.assertEqual(
            rv._validate_control_url("https://official.example.test/a.m3u8"),
            "https://official.example.test/a.m3u8",
        )

    def test_dry_run_makes_no_requests_and_contains_no_addresses(self) -> None:
        report = rv.build_dry_run(self.repo)
        serialized = json.dumps(report, ensure_ascii=False)
        self.assertEqual(report["network_requests"], 0)
        self.assertEqual(report["probe_calls"], 0)
        self.assertEqual(report["builtin_sources"], list(SYNTHETIC_SOURCES))
        self.assertNotIn("https://", serialized)
        self.assertNotIn(".example", serialized)
        self.assertFalse(report["policy"]["metadata_keywords_are_authorization"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
