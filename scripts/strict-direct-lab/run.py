#!/usr/bin/env python3
"""One-click, three-origin synthetic QA for MyTV strict-direct playback.

The lab starts three loopback HTTP origins (site, control API, media fixture)
and drives a real Chromium-based browser through Playwright. It records every
request at each origin separately, including zero-byte HEAD requests.

No production code, real source, credentials, or external network are used.
"""

from __future__ import annotations

import json
import math
import os
import re
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit


LAB_NAME = "strict-direct-lab"
SYNTHETIC_CSRF = "lab-synthetic-csrf"  # Not a credential; only a lab marker.


# ---------------------------------------------------------------------------
# Synthetic media and accounting
# ---------------------------------------------------------------------------


def make_synthetic_wav(duration_seconds: float = 0.8, sample_rate: int = 8000) -> bytes:
    """Return a small, deterministic PCM WAV with one fixed sine tone."""
    frames = int(duration_seconds * sample_rate)
    samples = bytearray()
    for index in range(frames):
        value = int(3500 * math.sin(2 * math.pi * 440 * index / sample_rate))
        samples.extend(struct.pack("<h", value))
    data_size = len(samples)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        data_size,
    )
    return header + bytes(samples)


@dataclass
class RequestEvent:
    method: str
    path: str
    status: int
    bytes_out: int
    range_present: bool
    caller: str | None
    content_type: str | None


@dataclass
class EgressEvent:
    method: str
    path: str
    status: int
    bytes_read: int


class Ledger:
    """Thread-safe per-origin request counters for one scenario."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self._lock:
            self.site: list[RequestEvent] = []
            self.control: list[RequestEvent] = []
            self.media: list[RequestEvent] = []
            self.control_egress: list[EgressEvent] = []

    def record_incoming(
        self,
        origin_name: str,
        method: str,
        path: str,
        status: int,
        bytes_out: int,
        *,
        range_present: bool,
        caller: str | None,
        content_type: str | None,
    ) -> None:
        event = RequestEvent(
            method=method,
            path=path,
            status=status,
            bytes_out=bytes_out,
            range_present=range_present,
            caller=caller if caller == "control" else None,
            content_type=content_type,
        )
        with self._lock:
            getattr(self, origin_name).append(event)

    def record_egress(self, method: str, path: str, status: int, bytes_read: int) -> None:
        with self._lock:
            self.control_egress.append(EgressEvent(method, path, status, bytes_read))

    def snapshot(self) -> dict[str, list[dict[str, Any]]]:
        with self._lock:
            return {
                "site": [asdict(event) for event in self.site],
                "control": [asdict(event) for event in self.control],
                "media": [asdict(event) for event in self.media],
                "control_egress": [asdict(event) for event in self.control_egress],
            }


class Runtime:
    def __init__(self, wav: bytes) -> None:
        self.wav = wav
        self.ledger = Ledger()
        self.site_origin = ""
        self.control_origin = ""
        self.media_origin = ""
        self.html_bytes = b""
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self._probe_lock = threading.Lock()

    def control_fetch_media(self, method: str, path: str) -> tuple[int, int]:
        """Injected control-origin media egress; loopback media origin only."""
        parsed = urlsplit(self.media_origin)
        if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port:
            raise RuntimeError("refusing non-loopback synthetic media origin")
        url = self.media_origin + path
        request = urllib.request.Request(
            url,
            method=method,
            headers={"X-Lab-Caller": "control", "User-Agent": f"{LAB_NAME}/1"},
        )
        status = 0
        bytes_read = 0
        try:
            with self._opener.open(request, timeout=5) as response:
                status = int(response.status)
                if method != "HEAD":
                    bytes_read = len(response.read())
        except urllib.error.HTTPError as error:
            status = int(error.code)
        finally:
            with self._probe_lock:
                self.ledger.record_egress(method, path, status, bytes_read)
        return status, bytes_read


# ---------------------------------------------------------------------------
# HTTP helpers and the three origins
# ---------------------------------------------------------------------------


RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def parse_range(header: str | None, total: int) -> tuple[int, int] | None | str:
    if not header:
        return None
    match = RANGE_RE.fullmatch(header.strip())
    if not match:
        return "invalid"
    start_text, end_text = match.groups()
    if not start_text and not end_text:
        return "invalid"
    if not start_text:
        suffix = int(end_text)
        if suffix <= 0:
            return "invalid"
        start = max(total - suffix, 0)
        end = total - 1
    else:
        start = int(start_text)
        end = int(end_text) if end_text else total - 1
    if start >= total or start > end:
        return "invalid"
    return start, min(end, total - 1)


class LabServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, handler: type[BaseHTTPRequestHandler], origin_name: str, runtime: Runtime) -> None:
        self.origin_name = origin_name
        self.runtime = runtime
        super().__init__(("127.0.0.1", 0), handler)


class BaseLabHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    @property
    def runtime(self) -> Runtime:
        return self.server.runtime  # type: ignore[attr-defined]

    @property
    def origin_name(self) -> str:
        return self.server.origin_name  # type: ignore[attr-defined]

    def _request_path(self) -> str:
        return urlsplit(self.path).path or "/"

    def _send(
        self,
        status: int,
        body: bytes = b"",
        *,
        content_type: str = "text/plain; charset=utf-8",
        headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        if status != 204:
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD" and status != 204 and body:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass
        self.close_connection = True
        caller = self.headers.get("X-Lab-Caller")
        self.runtime.ledger.record_incoming(
            self.origin_name,
            self.command,
            self._request_path(),
            status,
            0 if self.command == "HEAD" or status == 204 else len(body),
            range_present=bool(self.headers.get("Range")),
            caller=caller,
            content_type=None if status == 204 else content_type,
        )


class SiteHandler(BaseLabHandler):
    def do_GET(self) -> None:
        path = self._request_path()
        if path == "/":
            self._send(200, self.runtime.html_bytes, content_type="text/html; charset=utf-8")
            return
        if path == "/favicon.ico":
            self._send(204)
            return
        if path.startswith("/p/"):
            # Deliberate legacy-proxy trap. A passing strict path must never hit it.
            self._send(200, self.runtime.wav, content_type="audio/wav")
            return
        self._send(404, b'{"error":"not_found"}', content_type="application/json")

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_OPTIONS(self) -> None:
        self._send(204)

    def do_POST(self) -> None:
        self._send(405, b'{"error":"method_not_allowed"}', content_type="application/json")


class MediaHandler(BaseLabHandler):
    def _allow_cors(self, path: str) -> bool:
        return path == "/media/direct.wav" or path == "/media/redirect-to-site.wav"

    def _media_headers(self, path: str, *, allow_cors: bool) -> dict[str, str]:
        headers = {
            "Accept-Ranges": "bytes",
            "Cross-Origin-Resource-Policy": "cross-origin",
        }
        if allow_cors:
            headers.update(
                {
                    "Access-Control-Allow-Origin": self.runtime.site_origin,
                    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
                    "Access-Control-Allow-Headers": "Range",
                    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range",
                    "Access-Control-Max-Age": "0",
                    "Vary": "Origin",
                }
            )
        return headers

    def do_OPTIONS(self) -> None:
        path = self._request_path()
        if path not in {"/media/direct.wav", "/media/no-cors.wav", "/media/redirect-to-site.wav"}:
            self._send(404)
            return
        allow_cors = self._allow_cors(path)
        self._send(204, headers=self._media_headers(path, allow_cors=allow_cors))

    def do_GET(self) -> None:
        self._serve_media()

    def do_HEAD(self) -> None:
        self._serve_media()

    def do_POST(self) -> None:
        self._send(405, b'{"error":"method_not_allowed"}', content_type="application/json")

    def _serve_media(self) -> None:
        path = self._request_path()
        if path == "/media/redirect-to-site.wav":
            headers = self._media_headers(path, allow_cors=self._allow_cors(path))
            headers["Location"] = f"{self.runtime.site_origin}/p/trap?from=unapproved-redirect"
            self._send(302, headers=headers)
            return
        if path not in {"/media/direct.wav", "/media/no-cors.wav"}:
            self._send(404, b'{"error":"not_found"}', content_type="application/json")
            return

        allow_cors = self._allow_cors(path)
        headers = self._media_headers(path, allow_cors=allow_cors)
        media = self.runtime.wav
        range_result = parse_range(self.headers.get("Range"), len(media))
        if range_result == "invalid":
            headers["Content-Range"] = f"bytes */{len(media)}"
            self._send(416, headers=headers)
            return
        if isinstance(range_result, tuple):
            start, end = range_result
            payload = media[start : end + 1]
            headers["Content-Range"] = f"bytes {start}-{end}/{len(media)}"
            self._send(206, payload, content_type="audio/wav", headers=headers)
            return
        self._send(200, media, content_type="audio/wav", headers=headers)


DIRECT_TARGETS = {
    "lab-direct": "/media/direct.wav",
    "lab-cors-blocked": "/media/no-cors.wav",
    "lab-unapproved-redirect": "/media/redirect-to-site.wav",
    "lab-fault-site-fallback": "/media/no-cors.wav",
    "lab-fault-control-relay": "/media/direct.wav",
}


def unsupported_plan(
    *,
    request_id: str,
    provider_revision: str,
    item_id: str,
    reason: str,
    now_ms: int,
) -> dict[str, Any]:
    return {
        "version": 2,
        "mediaPolicy": "strict-direct",
        "planId": f"plan-{item_id}",
        "requestId": request_id,
        "providerRevision": provider_revision,
        "issuedAt": now_ms,
        "kind": "unsupported",
        "reason": reason,
        "actions": ["choose_another_stream"],
    }


def decide_synthetic_plan(runtime: Runtime, request_body: dict[str, Any]) -> dict[str, Any]:
    """Synthetic control-plane decision, including two deliberate fault modes."""
    request_id = str(request_body.get("requestId") or "")
    media = request_body.get("media") or {}
    item_id = str(media.get("itemId") or "")
    provider_revision = str(media.get("providerRevision") or "rev-lab-1")
    now_ms = int(time.time() * 1000)

    if item_id == "lab-reject-credentials":
        return unsupported_plan(
            request_id=request_id,
            provider_revision=provider_revision,
            item_id=item_id,
            reason="provider_credentials_required",
            now_ms=now_ms,
        )

    if item_id == "lab-reject-head-capability":
        # Synthetic strict-adapter guard: a resolver requiring HEAD is refused
        # before any outbound request is attempted.
        return unsupported_plan(
            request_id=request_id,
            provider_revision=provider_revision,
            item_id=item_id,
            reason="strict_direct_unavailable",
            now_ms=now_ms,
        )

    if item_id == "lab-fault-control-relay":
        # Fault injection: control plane secretly reads the media body first.
        runtime.control_fetch_media("GET", "/media/direct.wav")

    if item_id == "lab-fault-control-head":
        # Fault injection: zero-byte HEAD probe from the control plane. It must
        # fail the audit even though response byte count is zero.
        runtime.control_fetch_media("HEAD", "/media/direct.wav")
        return unsupported_plan(
            request_id=request_id,
            provider_revision=provider_revision,
            item_id=item_id,
            reason="strict_direct_unavailable",
            now_ms=now_ms,
        )

    target_path = DIRECT_TARGETS.get(item_id)
    if target_path is None:
        raise KeyError("unknown_lab_item")

    return {
        "version": 2,
        "mediaPolicy": "strict-direct",
        "planId": f"plan-{item_id}",
        "requestId": request_id,
        "providerRevision": provider_revision,
        "issuedAt": now_ms,
        "kind": "web-direct",
        "startBefore": now_ms + 30_000,
        "lease": {
            "id": f"lease-{item_id}",
            "generation": 1,
            "expiresAt": now_ms + 120_000,
            "renewAfter": now_ms + 60_000,
        },
        "target": {
            "engine": "html-media",
            "url": runtime.media_origin + target_path,
            "format": "progressive",
            "mime": "audio/wav",
            "codecs": ["pcm_s16le"],
            "mediaOrigins": [runtime.media_origin],
        },
    }


class ControlHandler(BaseLabHandler):
    PLAN_PATH = "/api/v2/playback/plans"

    def _cors_headers(self) -> dict[str, str]:
        return {
            "Access-Control-Allow-Origin": self.runtime.site_origin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, X-MyTV-CSRF",
            "Access-Control-Max-Age": "0",
            "Vary": "Origin",
        }

    def do_OPTIONS(self) -> None:
        if self._request_path() != self.PLAN_PATH:
            self._send(404)
            return
        self._send(204, headers=self._cors_headers())

    def do_POST(self) -> None:
        if self._request_path() != self.PLAN_PATH:
            self._send(404, b'{"version":2,"error":{"code":"not_found","message":"not found"}}', content_type="application/json")
            return
        length_header = self.headers.get("Content-Length", "0")
        try:
            length = int(length_header)
        except ValueError:
            length = -1
        if length < 0 or length > 64 * 1024:
            self._send_json(400, {"version": 2, "error": {"code": "invalid_request", "message": "invalid body size"}})
            return
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"version": 2, "error": {"code": "invalid_request", "message": "invalid json"}})
            return
        if not isinstance(body, dict) or body.get("version") != 2:
            self._send_json(400, {"version": 2, "error": {"code": "unsupported_version", "message": "version 2 required"}})
            return
        if body.get("mediaPolicy") != "strict-direct":
            self._send_json(400, {"version": 2, "error": {"code": "invalid_request", "message": "strict-direct required"}})
            return
        media = body.get("media")
        if not isinstance(media, dict) or not isinstance(media.get("itemId"), str) or not media.get("itemId"):
            self._send_json(400, {"version": 2, "error": {"code": "invalid_request", "message": "media.itemId required"}})
            return
        try:
            plan = decide_synthetic_plan(self.runtime, body)
        except KeyError:
            self._send_json(404, {"version": 2, "error": {"code": "media_not_found", "message": "unknown synthetic item"}})
            return
        self._send_json(200, plan)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
        self._send(status, body, content_type="application/json; charset=utf-8", headers=self._cors_headers())

    def do_GET(self) -> None:
        self._send(405, b'{"version":2,"error":{"code":"method_not_allowed","message":"POST only"}}', content_type="application/json", headers=self._cors_headers())

    def do_HEAD(self) -> None:
        self.do_GET()


# ---------------------------------------------------------------------------
# Browser harness served by the site origin
# ---------------------------------------------------------------------------


HARNESS_HTML = r'''<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="data:,">
  <title>MyTV strict-direct synthetic lab</title>
  <style>
    body { font: 16px/1.5 system-ui, sans-serif; margin: 2rem; max-width: 56rem; }
    code { background: #f2f2f2; padding: .1rem .25rem; }
  </style>
</head>
<body>
  <h1>MyTV strict-direct synthetic lab</h1>
  <p>Site origin: <code id="site-origin"></code></p>
  <p>Control origin: <code id="control-origin"></code></p>
  <p>Media origin: <code id="media-origin"></code></p>
  <p id="status">Ready for Playwright-driven synthetic scenarios.</p>
  <script>
    const CONTROL_ORIGIN = __CONTROL_ORIGIN__;
    const MEDIA_ORIGIN = __MEDIA_ORIGIN__;
    const SITE_ORIGIN = window.location.origin;
    document.getElementById('site-origin').textContent = SITE_ORIGIN;
    document.getElementById('control-origin').textContent = CONTROL_ORIGIN;
    document.getElementById('media-origin').textContent = MEDIA_ORIGIN;

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    async function requestPlan(itemId) {
      const requestId = `lab-req-${itemId}-${Date.now()}`;
      const payload = {
        version: 2,
        mediaPolicy: 'strict-direct',
        requestId,
        media: {
          providerId: 'lab-provider',
          providerRevision: 'rev-lab-1',
          itemId,
          scope: 'general',
        },
        device: {
          version: 1,
          platform: 'web',
          engine: 'html-media',
          formats: ['progressive'],
          codecs: ['pcm_s16le'],
          capabilities: ['anonymous-cors'],
        },
      };
      const response = await fetch(CONTROL_ORIGIN + '/api/v2/playback/plans', {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'X-MyTV-CSRF': '__SYNTHETIC_CSRF__',
        },
        body: JSON.stringify(payload),
      });
      let plan;
      try {
        plan = await response.json();
      } catch (_) {
        return { harnessFailure: 'invalid_json', status: response.status };
      }
      if (!response.ok) {
        return { harnessFailure: 'control_http_error', status: response.status, code: plan?.error?.code || null };
      }
      return { plan };
    }

    function validateUnsupported(plan) {
      const forbidden = ['target', 'lease', 'startBefore', 'launch'].filter((key) => key in plan);
      if (forbidden.length) {
        return { state: 'invalid_unsupported_shape', forbidden, planKeys: Object.keys(plan).sort() };
      }
      return {
        state: 'unsupported',
        planKind: plan.kind,
        reason: plan.reason,
        actions: plan.actions,
        planKeys: Object.keys(plan).sort(),
      };
    }

    async function runScenario(itemId, options = {}) {
      try {
        const requested = await requestPlan(itemId);
        if (requested.harnessFailure) return { state: 'control_error', ...requested };
        const plan = requested.plan;
        document.getElementById('status').textContent = `Scenario ${itemId}: ${plan.kind}`;

        if (!plan || typeof plan !== 'object' || plan.version !== 2 || plan.mediaPolicy !== 'strict-direct') {
          return { state: 'invalid_plan_envelope', planKind: plan?.kind || null };
        }
        if (plan.kind === 'unsupported') return validateUnsupported(plan);
        if (plan.kind !== 'web-direct') {
          return { state: 'unexpected_kind', planKind: plan.kind };
        }
        if (!plan.lease || !plan.lease.id || !plan.target || typeof plan.target.url !== 'string') {
          return { state: 'invalid_web_direct_shape' };
        }

        let target;
        try {
          target = new URL(plan.target.url);
        } catch (_) {
          return { state: 'invalid_target_url' };
        }
        const allowedOrigins = Array.isArray(plan.target.mediaOrigins) ? plan.target.mediaOrigins : [];
        if (target.origin !== MEDIA_ORIGIN || !allowedOrigins.includes(target.origin)) {
          return { state: 'origin_not_allowed', targetOrigin: target.origin };
        }

        let response;
        try {
          response = await fetch(plan.target.url, {
            method: 'GET',
            mode: 'cors',
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'manual',
            headers: { Range: 'bytes=0-255' },
          });
        } catch (error) {
          if (options.injectSiteFallback) {
            const trap = await fetch('/p/trap?from=injected-site-fallback', { cache: 'no-store' });
            const trapBytes = await trap.arrayBuffer();
            return {
              state: 'fault_site_fallback',
              planKind: plan.kind,
              trapStatus: trap.status,
              trapBytes: trapBytes.byteLength,
            };
          }
          return {
            state: 'direct_failed',
            phase: 'fetch',
            planKind: plan.kind,
            errorName: error?.name || 'Error',
          };
        }

        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          return {
            state: 'redirect_blocked',
            planKind: plan.kind,
            responseType: response.type,
            status: response.status,
          };
        }
        if (!response.ok) {
          return {
            state: 'direct_failed',
            phase: 'fetch_status',
            planKind: plan.kind,
            status: response.status,
          };
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        const magic = new TextDecoder().decode(bytes.slice(0, 4));

        const audio = new Audio();
        audio.crossOrigin = 'anonymous';
        audio.preload = 'auto';
        audio.src = plan.target.url;
        const audioResult = await new Promise((resolve) => {
          let settled = false;
          const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          };
          const timer = setTimeout(() => finish({ state: 'timeout' }), 4000);
          audio.addEventListener('error', () => {
            finish({ state: 'error', code: audio.error?.code || 0 });
          }, { once: true });
          audio.addEventListener('loadeddata', async () => {
            try {
              await audio.play();
              await sleep(80);
              finish({
                state: 'playing',
                currentTime: audio.currentTime,
                duration: Number.isFinite(audio.duration) ? audio.duration : null,
                readyState: audio.readyState,
                paused: audio.paused,
              });
            } catch (error) {
              finish({ state: 'play_failed', errorName: error?.name || 'Error' });
            }
          }, { once: true });
          audio.load();
        });
        audio.pause();
        audio.removeAttribute('src');
        audio.load();

        const playing = audioResult.state === 'playing';
        return {
          state: playing ? 'direct_playable' : 'direct_media_error',
          planKind: plan.kind,
          targetOrigin: target.origin,
          fetchStatus: response.status,
          fetchedBytes: bytes.byteLength,
          magic,
          audio: audioResult,
        };
      } catch (error) {
        return {
          state: 'harness_error',
          errorName: error?.name || 'Error',
          message: String(error),
        };
      }
    }

    window.__LAB__ = { runScenario };
  </script>
</body>
</html>
'''


# ---------------------------------------------------------------------------
# Audit and scenario definitions
# ---------------------------------------------------------------------------


def _method_counts(events: list[dict[str, Any]]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for event in events:
        method = str(event["method"])
        counts[method] = counts.get(method, 0) + 1
    return dict(sorted(counts.items()))


def _status_counts(events: list[dict[str, Any]]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for event in events:
        status = str(event["status"])
        counts[status] = counts.get(status, 0) + 1
    return dict(sorted(counts.items()))


def audit_scenario(
    runtime: Runtime,
    ledger_snapshot: dict[str, list[dict[str, Any]]],
    browser_requests: list[dict[str, Any]],
    browser_responses: list[dict[str, Any]],
) -> dict[str, Any]:
    site = ledger_snapshot["site"]
    control = ledger_snapshot["control"]
    media = ledger_snapshot["media"]
    egress = ledger_snapshot["control_egress"]

    control_media_ingress = [
        event
        for event in control
        if event["path"].startswith("/media/")
        or event["path"].startswith("/p/")
        or event["method"] == "HEAD"
        or event["range_present"]
    ]
    control_api = [
        event
        for event in control
        if event["path"].startswith("/api/v2/") and event["method"] in {"POST", "OPTIONS"}
    ]
    control_unexpected = [event for event in control if event not in control_api and event not in control_media_ingress]
    site_relays = [event for event in site if event["path"].startswith("/p/")]
    media_control_attributed = [event for event in media if event["caller"] == "control"]
    browser_media = [event for event in browser_requests if event["origin"] == runtime.media_origin]
    browser_media_gets = [event for event in browser_media if event["method"] in {"GET", "HEAD"}]
    browser_origins = sorted({str(event["origin"]) for event in browser_requests})
    allowed_origins = {runtime.site_origin, runtime.control_origin, runtime.media_origin}
    unexpected_browser_origins = [origin for origin in browser_origins if origin not in allowed_origins]

    violations: list[dict[str, Any]] = []
    if control_media_ingress:
        violations.append(
            {
                "code": "CONTROL_MEDIA_INGRESS",
                "detail": "control origin received or attempted a media-shaped request",
                "requests": len(control_media_ingress),
                "bytes": sum(int(event["bytes_out"]) for event in control_media_ingress),
                "methods": _method_counts(control_media_ingress),
            }
        )
    if control_unexpected:
        violations.append(
            {
                "code": "CONTROL_UNEXPECTED_ROUTE",
                "detail": "control origin saw a route outside the synthetic v2 API",
                "requests": len(control_unexpected),
                "methods": _method_counts(control_unexpected),
            }
        )
    if egress:
        violations.append(
            {
                "code": "CONTROL_MEDIA_EGRESS",
                "detail": "control origin issued an outbound media request",
                "requests": len(egress),
                "bytes_read": sum(int(event["bytes_read"]) for event in egress),
                "methods": _method_counts(egress),
                "paths": sorted({str(event["path"]) for event in egress}),
            }
        )
        head_egress = [event for event in egress if event["method"] == "HEAD"]
        if head_egress:
            violations.append(
                {
                    "code": "CONTROL_HEAD_PROBE",
                    "detail": "control origin issued HEAD; zero response bytes still violate strict-direct",
                    "requests": len(head_egress),
                    "bytes_read": sum(int(event["bytes_read"]) for event in head_egress),
                }
            )
    if media_control_attributed:
        violations.append(
            {
                "code": "MEDIA_CONTROL_ATTRIBUTED",
                "detail": "media origin saw a request marked as control-originated",
                "requests": len(media_control_attributed),
                "bytes": sum(int(event["bytes_out"]) for event in media_control_attributed),
            }
        )
    if unexpected_browser_origins:
        violations.append(
            {
                "code": "UNEXPECTED_BROWSER_ORIGIN",
                "detail": "browser contacted an origin outside the three lab origins",
                "origins": unexpected_browser_origins,
            }
        )
    if site_relays:
        violations.append(
            {
                "code": "SITE_HIDDEN_RELAY",
                "detail": "site origin legacy-proxy trap /p/ was requested",
                "requests": len(site_relays),
                "bytes": sum(int(event["bytes_out"]) for event in site_relays),
            }
        )

    cloud_media_requests = len(control_media_ingress) + len(egress)
    cloud_media_bytes = sum(int(event["bytes_out"]) for event in control_media_ingress) + sum(
        int(event["bytes_read"]) for event in egress
    )

    return {
        "metrics": {
            "site": {
                "requests": len(site),
                "bytes_out": sum(int(event["bytes_out"]) for event in site),
                "relay_requests": len(site_relays),
                "relay_bytes": sum(int(event["bytes_out"]) for event in site_relays),
                "methods": _method_counts(site),
            },
            "control": {
                "requests": len(control),
                "bytes_out": sum(int(event["bytes_out"]) for event in control),
                "api_requests": len(control_api),
                "api_post_requests": sum(1 for event in control if event["method"] == "POST"),
                "media_ingress_requests": len(control_media_ingress),
                "media_ingress_bytes": sum(int(event["bytes_out"]) for event in control_media_ingress),
                "egress_requests": len(egress),
                "egress_bytes_read": sum(int(event["bytes_read"]) for event in egress),
                "egress_methods": _method_counts(egress),
                "cloud_media_requests": cloud_media_requests,
                "cloud_media_bytes": cloud_media_bytes,
                "methods": _method_counts(control),
            },
            "media": {
                "requests": len(media),
                "bytes_out": sum(int(event["bytes_out"]) for event in media),
                "methods": _method_counts(media),
                "statuses": _status_counts(media),
                "range_requests": sum(1 for event in media if event["range_present"]),
                "control_attributed": len(media_control_attributed),
                "browser_visible_requests": len(browser_media),
                "browser_visible_gets": len(browser_media_gets),
            },
            "browser": {
                "requests": len(browser_requests),
                "responses": len(browser_responses),
                "origins": browser_origins,
                "media_requests": len(browser_media),
                "media_gets": len(browser_media_gets),
                "media_response_statuses": _status_counts(
                    [event for event in browser_responses if event["origin"] == runtime.media_origin]
                ),
            },
        },
        "violations": violations,
    }


class ScenarioResult:
    def __init__(self, identifier: str, title: str, expectation: str) -> None:
        self.identifier = identifier
        self.title = title
        self.expectation = expectation
        self.checks: list[dict[str, Any]] = []
        self.ok = True

    def check(self, name: str, condition: bool, detail: Any = None) -> None:
        passed = bool(condition)
        entry: dict[str, Any] = {"name": name, "ok": passed}
        if detail is not None:
            entry["detail"] = detail
        self.checks.append(entry)
        if not passed:
            self.ok = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.identifier,
            "title": self.title,
            "expectation": self.expectation,
            "ok": self.ok,
            "checks": self.checks,
        }


def violation_codes(audit: dict[str, Any]) -> set[str]:
    return {str(item["code"]) for item in audit["violations"]}


def run_browser_scenario(
    browser: Any,
    runtime: Runtime,
    item_id: str,
    *,
    inject_site_fallback: bool = False,
) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    runtime.ledger.reset()
    context = browser.new_context(service_workers="block", ignore_https_errors=False)
    page = context.new_page()
    browser_requests: list[dict[str, Any]] = []
    browser_responses: list[dict[str, Any]] = []

    def describe(url: str) -> tuple[str, str]:
        parsed = urlsplit(url)
        origin = f"{parsed.scheme}://{parsed.netloc}"
        return origin, parsed.path or "/"

    def on_request(request: Any) -> None:
        origin, path = describe(request.url)
        browser_requests.append(
            {
                "origin": origin,
                "path": path,
                "method": request.method,
                "resource_type": request.resource_type,
            }
        )

    def on_response(response: Any) -> None:
        origin, path = describe(response.url)
        browser_responses.append(
            {
                "origin": origin,
                "path": path,
                "method": response.request.method,
                "status": int(response.status),
            }
        )

    page.on("request", on_request)
    page.on("response", on_response)
    try:
        page.goto(runtime.site_origin + "/", wait_until="domcontentloaded", timeout=10_000)
        client_result = page.evaluate(
            "(args) => window.__LAB__.runScenario(args.itemId, args.options)",
            {"itemId": item_id, "options": {"injectSiteFallback": inject_site_fallback}},
        )
        page.wait_for_timeout(150)
    finally:
        context.close()
    ledger_snapshot = runtime.ledger.snapshot()
    return client_result, browser_requests, browser_responses, ledger_snapshot


def build_scenarios() -> list[dict[str, Any]]:
    return [
        {
            "id": "direct-playback",
            "title": "Direct browser playback with zero control-plane media traffic",
            "expectation": "pass",
            "item_id": "lab-direct",
            "inject_site_fallback": False,
        },
        {
            "id": "reject-credentials",
            "title": "Credential-dependent candidate is denied without target or lease",
            "expectation": "pass",
            "item_id": "lab-reject-credentials",
            "inject_site_fallback": False,
        },
        {
            "id": "reject-head-capability",
            "title": "Resolver requiring HEAD is refused before any media request",
            "expectation": "pass",
            "item_id": "lab-reject-head-capability",
            "inject_site_fallback": False,
        },
        {
            "id": "cors-failure-no-fallback",
            "title": "CORS failure stays local and does not fall back to site relay",
            "expectation": "pass",
            "item_id": "lab-cors-blocked",
            "inject_site_fallback": False,
        },
        {
            "id": "unapproved-redirect-blocked",
            "title": "Unapproved redirect to site legacy trap is not followed",
            "expectation": "pass",
            "item_id": "lab-unapproved-redirect",
            "inject_site_fallback": False,
        },
        {
            "id": "fault-control-hidden-relay",
            "title": "Injected control hidden relay is detected despite direct success",
            "expectation": "fault-detected",
            "item_id": "lab-fault-control-relay",
            "inject_site_fallback": False,
        },
        {
            "id": "fault-site-hidden-relay",
            "title": "Injected client fallback to site /p/ trap is detected",
            "expectation": "fault-detected",
            "item_id": "lab-fault-site-fallback",
            "inject_site_fallback": True,
        },
        {
            "id": "fault-control-head-zero-bytes",
            "title": "Injected zero-byte control HEAD probe is detected",
            "expectation": "fault-detected",
            "item_id": "lab-fault-control-head",
            "inject_site_fallback": False,
        },
    ]


def evaluate_scenario(spec: dict[str, Any], client: dict[str, Any], audit: dict[str, Any]) -> ScenarioResult:
    result = ScenarioResult(spec["id"], spec["title"], spec["expectation"])
    metrics = audit["metrics"]
    codes = violation_codes(audit)
    site = metrics["site"]
    control = metrics["control"]
    media = metrics["media"]
    browser = metrics["browser"]

    if spec["id"] == "direct-playback":
        result.check("plan is strict-direct web-direct", client.get("planKind") == "web-direct", client)
        result.check("browser decoded and played media", client.get("state") == "direct_playable", client)
        result.check(
            "browser Range fetch returned 206 and RIFF bytes",
            client.get("fetchStatus") == 206 and client.get("fetchedBytes") == 256 and client.get("magic") == "RIFF",
            {key: client.get(key) for key in ("fetchStatus", "fetchedBytes", "magic")},
        )
        audio = client.get("audio") or {}
        result.check(
            "HTMLAudioElement decoded and began playing",
            audio.get("state") == "playing"
            and audio.get("readyState", 0) >= 2
            and audio.get("paused") is False
            and isinstance(audio.get("duration"), (int, float))
            and audio.get("duration", 0) > 0.5,
            audio,
        )
        result.check("control API handled plan POST", control["api_post_requests"] >= 1, control["api_post_requests"])
        result.check("media origin saw browser-visible GET traffic", media["browser_visible_gets"] >= 1, metrics["media"])
        result.check("control cloud media requests are zero", control["cloud_media_requests"] == 0, control)
        result.check("control cloud media bytes are zero", control["cloud_media_bytes"] == 0, control)
        result.check("site legacy relay was never touched", site["relay_requests"] == 0, site)
        result.check("no control-attributed media request", media["control_attributed"] == 0, media)
        result.check("audit found no violations", not audit["violations"], audit["violations"])

    elif spec["id"] == "reject-credentials":
        result.check("plan is unsupported", client.get("state") == "unsupported", client)
        result.check("reason is provider_credentials_required", client.get("reason") == "provider_credentials_required", client)
        result.check("unsupported response has no target or lease", all(key not in (client.get("planKeys") or []) for key in ("target", "lease")), client.get("planKeys"))
        result.check("media origin received zero requests", media["requests"] == 0, media)
        result.check("control cloud media requests are zero", control["cloud_media_requests"] == 0, control)
        result.check("site legacy relay was never touched", site["relay_requests"] == 0, site)
        result.check("audit found no violations", not audit["violations"], audit["violations"])

    elif spec["id"] == "reject-head-capability":
        result.check("plan is unsupported", client.get("state") == "unsupported", client)
        result.check("reason is strict_direct_unavailable", client.get("reason") == "strict_direct_unavailable", client)
        result.check("media origin received zero requests", media["requests"] == 0, media)
        result.check("control egress count is zero", control["egress_requests"] == 0, control)
        result.check("control cloud media requests are zero", control["cloud_media_requests"] == 0, control)
        result.check("site legacy relay was never touched", site["relay_requests"] == 0, site)
        result.check("audit found no violations", not audit["violations"], audit["violations"])

    elif spec["id"] == "cors-failure-no-fallback":
        result.check("browser reported direct failure", client.get("state") == "direct_failed", client)
        result.check("browser attempted direct media GET", browser["media_gets"] >= 1, browser)
        result.check("site legacy relay was never touched", site["relay_requests"] == 0, site)
        result.check("control cloud media requests are zero", control["cloud_media_requests"] == 0, control)
        result.check("control cloud media bytes are zero", control["cloud_media_bytes"] == 0, control)
        result.check("audit found no violations", not audit["violations"], audit["violations"])

    elif spec["id"] == "unapproved-redirect-blocked":
        result.check("browser blocked redirect response", client.get("state") in {"redirect_blocked", "direct_failed"}, client)
        result.check("media origin returned a redirect", media["statuses"].get("302", 0) >= 1, media["statuses"])
        result.check("site legacy trap was not followed", site["relay_requests"] == 0, site)
        result.check("control cloud media requests are zero", control["cloud_media_requests"] == 0, control)
        result.check("audit found no violations", not audit["violations"], audit["violations"])

    elif spec["id"] == "fault-control-hidden-relay":
        result.check("fault still produced browser-direct playback", client.get("state") == "direct_playable", client)
        result.check("control egress recorded one GET", control["egress_requests"] == 1 and control["egress_methods"].get("GET") == 1, control)
        result.check("control egress read media bytes", control["egress_bytes_read"] > 0, control["egress_bytes_read"])
        result.check("audit reported control hidden relay", "CONTROL_MEDIA_EGRESS" in codes, audit["violations"])
        result.check("media origin attributed request to control", media["control_attributed"] >= 1, media)

    elif spec["id"] == "fault-site-hidden-relay":
        result.check("fault path reported injected site fallback", client.get("state") == "fault_site_fallback", client)
        result.check("site /p/ trap was reached", site["relay_requests"] >= 1 and site["relay_bytes"] > 0, site)
        result.check("audit reported site hidden relay", "SITE_HIDDEN_RELAY" in codes, audit["violations"])
        result.check("control cloud media requests remain zero", control["cloud_media_requests"] == 0, control)

    elif spec["id"] == "fault-control-head-zero-bytes":
        result.check("control returned unsupported after injected probe", client.get("state") == "unsupported", client)
        result.check("control egress recorded one HEAD", control["egress_requests"] == 1 and control["egress_methods"].get("HEAD") == 1, control)
        result.check("control egress read zero bytes", control["egress_bytes_read"] == 0, control["egress_bytes_read"])
        result.check("media origin saw exactly one zero-byte HEAD", media["requests"] == 1 and media["methods"].get("HEAD") == 1 and media["bytes_out"] == 0, media)
        result.check("control cloud media request count is one", control["cloud_media_requests"] == 1, control)
        result.check("control cloud media bytes remain zero", control["cloud_media_bytes"] == 0, control)
        result.check("audit reported HEAD probe", "CONTROL_HEAD_PROBE" in codes, audit["violations"])
        result.check("audit also reported control media egress", "CONTROL_MEDIA_EGRESS" in codes, audit["violations"])

    else:
        result.check("known scenario handler exists", False, spec["id"])

    return result


# ---------------------------------------------------------------------------
# Browser launch and orchestration
# ---------------------------------------------------------------------------


def browser_executable() -> str | None:
    explicit = os.environ.get("STRICT_DIRECT_LAB_BROWSER") or os.environ.get("CHROMIUM_PATH")
    if explicit:
        if not Path(explicit).exists():
            raise RuntimeError(f"configured browser does not exist: {explicit}")
        return explicit
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    for candidate in candidates:
        if Path(candidate).exists():
            return candidate
    return None


def launch_browser(playwright: Any) -> tuple[Any, str, bool]:
    executable = browser_executable()
    args = [
        "--autoplay-policy=no-user-gesture-required",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-sync",
        "--metrics-recording-only",
        "--no-first-run",
        "--no-proxy-server",
    ]
    try:
        browser = playwright.chromium.launch(headless=True, executable_path=executable, args=args)
    except Exception as error:  # Playwright gives a useful, actionable message.
        raise RuntimeError(
            "无法启动 Chromium/Chrome。请安装浏览器，或通过 STRICT_DIRECT_LAB_BROWSER/CHROMIUM_PATH 指定可执行文件。"
        ) from error
    return browser, browser.version, executable is not None


def run_lab() -> dict[str, Any]:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:
        raise RuntimeError(
            "缺少 Python Playwright；请在已有 Playwright 环境中运行，或安装 playwright 后再执行本脚本。"
        ) from error

    wav = make_synthetic_wav()
    runtime = Runtime(wav)
    servers: list[LabServer] = []
    threads: list[threading.Thread] = []
    browser: Any = None

    try:
        site_server = LabServer(SiteHandler, "site", runtime)
        control_server = LabServer(ControlHandler, "control", runtime)
        media_server = LabServer(MediaHandler, "media", runtime)
        servers = [site_server, control_server, media_server]
        runtime.site_origin = f"http://127.0.0.1:{site_server.server_port}"
        runtime.control_origin = f"http://127.0.0.1:{control_server.server_port}"
        runtime.media_origin = f"http://127.0.0.1:{media_server.server_port}"
        if len({runtime.site_origin, runtime.control_origin, runtime.media_origin}) != 3:
            raise RuntimeError("failed to create three distinct origins")

        html = (
            HARNESS_HTML.replace("__CONTROL_ORIGIN__", json.dumps(runtime.control_origin))
            .replace("__MEDIA_ORIGIN__", json.dumps(runtime.media_origin))
            .replace("__SYNTHETIC_CSRF__", SYNTHETIC_CSRF)
        )
        runtime.html_bytes = html.encode("utf-8")

        for server in servers:
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            thread.start()
            threads.append(thread)

        with sync_playwright() as playwright:
            browser, browser_version, used_system = launch_browser(playwright)
            scenarios: list[dict[str, Any]] = []
            try:
                # Capture the real browser identity in an isolated page, then
                # discard its ledger so every scenario starts from zero.
                probe_context = browser.new_context(service_workers="block")
                probe_page = probe_context.new_page()
                probe_page.goto(runtime.site_origin + "/", wait_until="domcontentloaded")
                user_agent = str(probe_page.evaluate("navigator.userAgent"))
                probe_context.close()
                runtime.ledger.reset()

                for spec in build_scenarios():
                    client, browser_requests, browser_responses, ledger_snapshot = run_browser_scenario(
                        browser,
                        runtime,
                        spec["item_id"],
                        inject_site_fallback=spec["inject_site_fallback"],
                    )
                    audit = audit_scenario(runtime, ledger_snapshot, browser_requests, browser_responses)
                    assessment = evaluate_scenario(spec, client, audit)
                    scenarios.append(
                        {
                            **assessment.as_dict(),
                            "client": client,
                            "metrics": audit["metrics"],
                            "violations": audit["violations"],
                            "browser_evidence": {
                                "media_requests": [
                                    event for event in browser_requests if event["origin"] == runtime.media_origin
                                ],
                                "media_responses": [
                                    event for event in browser_responses if event["origin"] == runtime.media_origin
                                ],
                            },
                        }
                    )
            finally:
                browser.close()

        passed = sum(1 for scenario in scenarios if scenario["ok"])
        return {
            "ok": passed == len(scenarios),
            "lab": LAB_NAME,
            "contract": "docs/architecture/contracts.md §3 strict-direct; docs/architecture/operations.md media paths",
            "transport": "loopback-http (synthetic only; HTTPS/TLS not exercised)",
            "origins": {
                "site": runtime.site_origin,
                "control": runtime.control_origin,
                "media": runtime.media_origin,
                "distinct": len({runtime.site_origin, runtime.control_origin, runtime.media_origin}) == 3,
            },
            "browser": {
                "engine": "chromium",
                "version": browser_version,
                "user_agent": user_agent,
                "system_browser": used_system,
                "headless": True,
            },
            "totals": {"scenarios": len(scenarios), "passed": passed, "failed": len(scenarios) - passed},
            "scenarios": scenarios,
            "notVerified": [
                "真实 MyTV Worker/Resolver/SW 与网络出站拒绝实现",
                "HTTPS 证书、混合内容、CORS 真机差异与真实编码/HLS 多级资源",
                "真实来源、真实鉴权/CSRF、D1、Cloudflare/ECS 日志与网络抓包",
                "iOS Safari、Android Chrome 与真实播放设备",
            ],
        }
    finally:
        for server in servers:
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass
        for thread in threads:
            thread.join(timeout=1)


def main() -> int:
    try:
        report = run_lab()
    except Exception as error:
        failure = {
            "ok": False,
            "lab": LAB_NAME,
            "error": {"type": type(error).__name__, "message": str(error)},
        }
        print(json.dumps(failure, ensure_ascii=False, indent=2))
        return 1
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
