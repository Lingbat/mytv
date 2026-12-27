from __future__ import print_function

import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from unittest import mock


SCRIPT = os.path.join(os.path.dirname(__file__), "check-sources.py")
SPEC = importlib.util.spec_from_file_location("check_sources", SCRIPT)
check_sources = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check_sources)

TOKEN = "offline-test-token-with-more-than-32-characters"
SECRET_TEXT = "CONFIDENTIAL TITLE https://private.example/video?token=hidden opaque-handle-123456"


class FakeResponse(object):
    def __init__(self, status, value, content_type="application/json"):
        self.status = status
        if isinstance(value, bytes):
            self.body = value
        elif isinstance(value, str):
            self.body = value.encode("utf-8")
        else:
            self.body = json.dumps(value).encode("utf-8")
        self.content_type = content_type

    def read(self, size=-1):
        if size < 0:
            return self.body
        return self.body[:size]

    def getheader(self, name, default=None):
        if name.lower() == "content-type":
            return self.content_type
        return default


class FakeConnection(object):
    handler = None
    calls = []

    def __init__(self, host, port, timeout=None):
        self.host = host
        self.port = port
        self.timeout = timeout
        self.path = None
        self.body = None
        self.headers = None

    def request(self, method, path, body=None, headers=None):
        self.path = path
        self.body = body
        self.headers = headers or {}
        self.method = method
        self.calls.append(self)

    def getresponse(self):
        return type(self).handler(self)

    def close(self):
        pass


class CheckSourcesTests(unittest.TestCase):
    def setUp(self):
        FakeConnection.calls = []

    def run_checker(self, handler, token=TOKEN):
        FakeConnection.handler = handler
        output = io.StringIO()
        environment = {"HGHUB_TOKEN": token}
        with mock.patch.dict(os.environ, environment, clear=True):
            with mock.patch.object(check_sources.http.client, "HTTPConnection", FakeConnection):
                with contextlib.redirect_stdout(output):
                    result = check_sources.main()
        lines = [json.loads(line) for line in output.getvalue().splitlines()]
        return result, lines, output.getvalue()

    def complete_response(self, connection):
        if connection.path == "/v1/providers":
            return FakeResponse(200, {"providers": [
                {"id": "fixture.one", "name": SECRET_TEXT, "version": "1.0.0"},
                {"id": "fixture.two", "name": "Second source", "version": "2.0.0"},
                {"id": "fixture.three", "name": "Third source", "version": "3.0.0"},
            ]})
        if connection.path == "/v1/home":
            return FakeResponse(200, {"items": [{"id": "opaque-home-handle-123456", "title": SECRET_TEXT}]})
        if connection.path == "/v1/detail":
            return FakeResponse(200, {
                "title": SECRET_TEXT,
                "playlists": [{"id": "opaque-playlist-handle-123456", "episodes": [
                    {"id": "opaque-episode-handle-123456", "label": SECRET_TEXT},
                ]}],
            })
        if connection.path == "/v1/resolve":
            return FakeResponse(200, {
                "mode": "direct", "format": "hls",
                "url": "https://media.example/video.m3u8?token=never-log-this",
            })
        raise AssertionError("unexpected fixed API path")

    def test_success_visits_each_source_and_emits_only_sanitized_jsonl(self):
        result, lines, output = self.run_checker(self.complete_response)
        self.assertEqual(result, 0)
        self.assertEqual(lines[-1]["status"], "ok")
        self.assertEqual(lines[-1]["source_count"], 3)
        stages = [line for line in lines if line["type"] == "stage"]
        self.assertEqual([line["stage"] for line in stages].count("providers"), 1)
        for stage_name in ("home", "detail", "resolve"):
            self.assertEqual([line["stage"] for line in stages].count(stage_name), 3)
        for line in stages:
            self.assertIn("duration_ms", line)
            self.assertIn("classification", line)
        self.assertEqual({line["provider_id"] for line in stages if line.get("provider_id")},
                         {"fixture.one", "fixture.two", "fixture.three"})
        for forbidden in (SECRET_TEXT, "opaque-home-handle", "opaque-playlist-handle",
                          "opaque-episode-handle", "never-log-this", "media.example"):
            self.assertNotIn(forbidden, output)
        self.assertEqual(len(FakeConnection.calls), 10)
        for connection in FakeConnection.calls:
            self.assertEqual((connection.host, connection.port), ("127.0.0.1", 17896))
            self.assertEqual(connection.method, "POST")
            self.assertEqual(connection.headers["Authorization"], "Bearer " + TOKEN)
            self.assertEqual(connection.headers["X-MyTV-User"], check_sources.USER_ID)
        self.assertEqual([c.path for c in FakeConnection.calls].count("/v1/resolve"), 3)

    def test_empty_home_is_failure_and_does_not_claim_success(self):
        def handler(connection):
            if connection.path == "/v1/providers":
                return FakeResponse(200, {"providers": [{"id": "fixture.source"}]})
            return FakeResponse(200, {"items": []})

        result, lines, _ = self.run_checker(handler)
        self.assertEqual(result, 1)
        self.assertEqual(lines[-1]["status"], "failed")
        home = [line for line in lines if line.get("stage") == "home"][0]
        self.assertEqual(home["classification"], "empty_data")
        self.assertNotIn("/v1/detail", [call.path for call in FakeConnection.calls])

    def test_detail_without_first_episode_is_failure(self):
        def handler(connection):
            if connection.path == "/v1/providers":
                return FakeResponse(200, {"providers": [{"id": "fixture.source"}]})
            if connection.path == "/v1/home":
                return FakeResponse(200, {"items": [{"id": "opaque-media-handle-123456"}]})
            return FakeResponse(200, {"playlists": [{"id": "opaque-playlist-handle-123456", "episodes": []}]})

        result, lines, _ = self.run_checker(handler)
        self.assertEqual(result, 1)
        detail = [line for line in lines if line.get("stage") == "detail"][0]
        self.assertEqual(detail["classification"], "empty_data")
        self.assertNotIn("/v1/resolve", [call.path for call in FakeConnection.calls])

    def test_invalid_home_handle_is_failed_and_identifies_only_safe_provider_id(self):
        def handler(connection):
            if connection.path == "/v1/providers":
                return FakeResponse(200, {"providers": [{"id": "fixture.source"}]})
            return FakeResponse(200, {"items": [{"id": SECRET_TEXT, "title": SECRET_TEXT}]})

        result, lines, output = self.run_checker(handler)
        self.assertEqual(result, 1)
        detail = [line for line in lines if line.get("stage") == "detail"][0]
        self.assertEqual(detail["classification"], "invalid_response")
        self.assertEqual(detail["provider_index"], 1)
        self.assertEqual(detail["provider_id"], "fixture.source")
        self.assertNotIn(SECRET_TEXT, output)

    def test_only_approved_422_codes_are_reported_and_body_is_never_echoed(self):
        for code in ("host_not_allowed", "dns_failed", "unsafe_address", "unsupported"):
            def handler(connection, safe_code=code):
                if connection.path == "/v1/providers":
                    return FakeResponse(200, {"providers": [{"id": "fixture.source"}]})
                return FakeResponse(422, {
                    "error": {"code": safe_code, "message": SECRET_TEXT},
                    "private": SECRET_TEXT,
                })

            result, lines, output = self.run_checker(handler)
            self.assertEqual(result, 1)
            home = [line for line in lines if line.get("stage") == "home"][0]
            self.assertEqual(home["classification"], code)
            self.assertNotIn(SECRET_TEXT, output)

    def test_unapproved_422_and_other_http_errors_only_report_status_class(self):
        for status in (422, 500):
            def handler(connection, status_code=status):
                if connection.path == "/v1/providers":
                    return FakeResponse(200, {"providers": [{"id": "fixture.source"}]})
                return FakeResponse(status_code, {"error": {"code": "secret-code", "message": SECRET_TEXT}})

            result, lines, output = self.run_checker(handler)
            self.assertEqual(result, 1)
            home = [line for line in lines if line.get("stage") == "home"][0]
            self.assertEqual(home["classification"], "http_status_" + str(status))
            self.assertNotIn("secret-code", output)
            self.assertNotIn(SECRET_TEXT, output)

    def test_timeout_is_classified_without_exception_text(self):
        def handler(connection):
            raise TimeoutError(SECRET_TEXT)

        result, lines, output = self.run_checker(handler)
        self.assertEqual(result, 1)
        self.assertEqual(lines[0]["classification"], "timeout")
        self.assertEqual(lines[-1]["status"], "failed")
        self.assertNotIn(SECRET_TEXT, output)

    def test_oversized_response_fails_without_echoing_body(self):
        def handler(connection):
            return FakeResponse(200, b"x" * (check_sources.RESPONSE_LIMIT + 64))

        result, lines, output = self.run_checker(handler)
        self.assertEqual(result, 1)
        self.assertEqual(lines[0]["classification"], "response_too_large")
        self.assertEqual(lines[-1]["status"], "failed")
        self.assertNotIn("x" * 64, output)

    def test_missing_or_duplicate_file_token_fails_sanitized(self):
        with tempfile.NamedTemporaryFile(mode="w") as stream:
            stream.write("HGHUB_TOKEN=" + TOKEN + "\nHGHUB_TOKEN=another-valid-token-value-000000\n")
            stream.flush()
            output = io.StringIO()
            with mock.patch.dict(os.environ, {}, clear=True):
                with mock.patch.object(check_sources, "TOKEN_FILE", stream.name):
                    with contextlib.redirect_stdout(output):
                        result = check_sources.main()
        self.assertEqual(result, 1)
        self.assertNotIn(TOKEN, output.getvalue())
        self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["classification"], "token_unavailable")


if __name__ == "__main__":
    unittest.main()
